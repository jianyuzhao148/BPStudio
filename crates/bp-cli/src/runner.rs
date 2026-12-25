use bp_core::catalog::{builtin_catalog_value, create_hydrated_builtin_registry};
use bp_core::crypto::load_or_create_master_key_hex;
use bp_core::diagnostics::diagnose_document_with_source;
use bp_core::engine::{
    run_blueprint, CancelToken, CoreRegistry, NodeRunOptions, PauseHandler,
    PauseRequest, ResumeDecision, RunOptions,
};
use bp_core::ext_plugin::{discover_plugin_dirs, StdioPluginProcess};
use bp_core::layout::apply_auto_layout;
use bp_core::script::{
    compile_blueprint_script, decompile_blueprint_with_map, patch_blueprint_meta,
};
use bp_core::storage::{atomic_write_string, load_service_settings_runtime, ServiceSettingsRuntime};
use bp_core::types::BlueprintDoc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Instant;
use uuid::Uuid;

pub fn resolve_abs_path(input: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(input);
    if p.is_absolute() {
        Ok(p)
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(p))
            .map_err(|e| format!("无法解析当前工作目录：{}", e))
    }
}

pub fn default_user_data_dir() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("BP_STUDIO_USER_DATA") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    let pick_dir = |base: PathBuf, names: &[&str]| -> PathBuf {
        for name in names {
            let candidate = base.join(name);
            if candidate.join("service-settings.json").exists()
                || candidate.join("plugins").is_dir()
            {
                return candidate;
            }
        }
        base.join(names[0])
    };
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            let base = PathBuf::from(home).join("Library/Application Support");
            return Some(pick_dir(
                base,
                &["BP Studio", "Blueprint Studio", "com.bpstudio.app"],
            ));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let base = PathBuf::from(appdata);
            return Some(pick_dir(
                base,
                &["BP Studio", "Blueprint Studio", "com.bpstudio.app"],
            ));
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            if !xdg.trim().is_empty() {
                let base = PathBuf::from(xdg);
                for name in ["BP Studio", "Blueprint Studio", "com.bpstudio.app"] {
                    let cand = base.join(name);
                    if cand.join("service-settings.json").exists() || cand.join("plugins").is_dir() {
                        return Some(cand);
                    }
                }
            }
        }
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            if !xdg.trim().is_empty() {
                return Some(pick_dir(
                    PathBuf::from(xdg),
                    &["BP Studio", "Blueprint Studio", "com.bpstudio.app"],
                ));
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let cfg_base = PathBuf::from(&home).join(".config");
            for name in ["BP Studio", "Blueprint Studio", "com.bpstudio.app"] {
                let cand = cfg_base.join(name);
                if cand.join("service-settings.json").exists() || cand.join("plugins").is_dir() {
                    return Some(cand);
                }
            }
            let data_base = PathBuf::from(home).join(".local/share");
            return Some(pick_dir(
                data_base,
                &["BP Studio", "Blueprint Studio", "com.bpstudio.app"],
            ));
        }
    }
    None
}

pub fn load_runtime_settings_default() -> ServiceSettingsRuntime {
    if let Some(dir) = default_user_data_dir() {
        let key = if dir.join("service-settings.json").exists() {
            load_or_create_master_key_hex(&dir)
        } else {
            None
        };
        load_service_settings_runtime(&dir, key.as_deref())
    } else {
        load_service_settings_runtime(Path::new(""), None)
    }
}

pub fn apply_provider_auth_overrides(
    settings: &mut ServiceSettingsRuntime,
    overrides: &[String],
    codex_cli: bool,
    antigravity_cli: bool,
) -> Result<(), String> {
    if codex_cli || std::env::var("CODEX_AUTH_MODE").ok().as_deref() == Some("codex-cli") {
        settings.override_auth("codex", "codex-cli");
    }
    if antigravity_cli
        || std::env::var("GEMINI_AUTH_MODE").ok().as_deref() == Some("antigravity-cli")
    {
        settings.override_auth("gemini", "antigravity-cli");
    }
    for raw in overrides {
        let trimmed = raw.trim();
        let Some((pid, mode)) = trimmed.split_once('=') else {
            return Err(
                "--provider-auth 格式应为 <providerId>=<authMode>（例如 codex=api-key）"
                    .to_string(),
            );
        };
        let pid = pid.trim();
        let mode = mode.trim();
        if pid.is_empty() || mode.is_empty() {
            return Err(
                "--provider-auth 格式应为 <providerId>=<authMode>（例如 codex=api-key）"
                    .to_string(),
            );
        }
        settings.override_auth(pid, mode);
    }
    Ok(())
}

pub struct LoadedCliRegistry {
    pub registry: CoreRegistry,
    pub catalog: Value,
    pub ext_processes: Vec<Arc<StdioPluginProcess>>,
    pub plugin_errors: Vec<String>,
    pub loaded_plugin_ids: Vec<String>,
    pub plugin_dirs: Vec<PathBuf>,
}

impl LoadedCliRegistry {
    pub async fn shutdown_plugins(&self) {
        for proc in &self.ext_processes {
            proc.shutdown().await;
        }
    }
}

pub async fn load_cli_registry(
    explicit_plugin_dirs: &[PathBuf],
    include_default_plugins: bool,
    quiet_warnings: bool,
) -> LoadedCliRegistry {
    let settings = load_runtime_settings_default();
    let plugin_configs = &settings.plugin_configs;
    let mut registry = create_hydrated_builtin_registry();
    let mut catalog: Value = builtin_catalog_value();
    let mut ext_processes = Vec::new();
    let mut plugin_errors = Vec::new();
    let mut loaded_ids: HashSet<String> = HashSet::new();
    let mut loaded_plugin_ids = Vec::new();

    let mut seen_dirs: HashSet<PathBuf> = HashSet::new();
    let mut plugin_dirs = Vec::new();

    // 1. Explicitly provided plugin dirs (--plugin-dir / BP_STUDIO_PLUGIN_DIRS): trusted directly.
    if !explicit_plugin_dirs.is_empty() {
        for d in explicit_plugin_dirs {
            let key = std::fs::canonicalize(d).unwrap_or_else(|_| d.clone());
            if seen_dirs.insert(key) {
                plugin_dirs.push(d.clone());
            }
        }
        let (discovered, disc_errs) = discover_plugin_dirs(&plugin_dirs, "cli");
        for err in disc_errs {
            if !quiet_warnings {
                eprintln!("[插件告警] {}", err);
            }
            plugin_errors.push(err);
        }
        for entry in discovered {
            if !loaded_ids.insert(entry.manifest.id.clone()) {
                continue;
            }
            match StdioPluginProcess::spawn(entry.launch).await {
                Ok(proc) => {
                    proc.set_plugin_config(
                        &plugin_configs
                            .get(&proc.manifest.id)
                            .cloned()
                            .unwrap_or_default(),
                    );
                    proc.register_into(&mut registry);
                    proc.merge_into_catalog(&mut catalog);
                    loaded_plugin_ids.push(proc.manifest.id.clone());
                    ext_processes.push(proc);
                }
                Err(err) => {
                    let msg = format!("{}：{}", entry.manifest.id, err);
                    if !quiet_warnings {
                        eprintln!("[插件告警] {}", msg);
                    }
                    plugin_errors.push(msg);
                }
            }
        }
    }

    // 2. The editor's primary plugin directory always respects desktop trust policy.
    let env_disabled = std::env::var("BP_STUDIO_NO_DEFAULT_PLUGINS")
        .ok()
        .map(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"))
        .unwrap_or(false);
    if include_default_plugins && !env_disabled {
        if let Some(default_dir) = default_user_data_dir().map(|d| settings.primary_plugin_dir(&d)) {
            if default_dir.is_dir() {
                let key = std::fs::canonicalize(&default_dir).unwrap_or_else(|_| default_dir.clone());
                if seen_dirs.insert(key) {
                    plugin_dirs.push(default_dir.clone());
                    let trusted: HashSet<String> =
                        settings.trusted_plugin_ids.iter().cloned().collect();
                    let disabled: HashSet<String> =
                        settings.disabled_plugin_ids.iter().cloned().collect();
                    let (discovered, disc_errs) = discover_plugin_dirs(&[default_dir], "cli");
                    for err in disc_errs {
                        if !quiet_warnings {
                            eprintln!("[插件告警] {}", err);
                        }
                        plugin_errors.push(err);
                    }
                    for entry in discovered {
                        let pid = &entry.manifest.id;
                        if disabled.contains(pid) {
                            continue;
                        }
                        if !settings.allow_external_plugins && !trusted.contains(pid) {
                            continue;
                        }
                        if !loaded_ids.insert(pid.clone()) {
                            continue;
                        }
                        match StdioPluginProcess::spawn(entry.launch).await {
                            Ok(proc) => {
                                proc.set_plugin_config(
                                    &plugin_configs
                                        .get(&proc.manifest.id)
                                        .cloned()
                                        .unwrap_or_default(),
                                );
                                proc.register_into(&mut registry);
                                proc.merge_into_catalog(&mut catalog);
                                loaded_plugin_ids.push(proc.manifest.id.clone());
                                ext_processes.push(proc);
                            }
                            Err(err) => {
                                let msg = format!("{}：{}", entry.manifest.id, err);
                                if !quiet_warnings {
                                    eprintln!("[插件告警] {}", msg);
                                }
                                plugin_errors.push(msg);
                            }
                        }
                    }
                }
            }
        }
    }

    LoadedCliRegistry {
        registry,
        catalog,
        ext_processes,
        plugin_errors,
        loaded_plugin_ids,
        plugin_dirs,
    }
}

pub fn require_blueprint_path(path: &Path) -> Result<(), String> {
    if !bp_core::is_blueprint_path(path) {
        return Err(format!("只支持 .bp 蓝图文件：{}", path.display()));
    }
    if let Ok(canon) = std::fs::canonicalize(path) {
        if !bp_core::is_blueprint_path(&canon) {
            return Err(format!("只支持 .bp 蓝图文件：{}", path.display()));
        }
    }
    Ok(())
}

pub async fn read_bp_script_file(file: &str) -> Result<(PathBuf, String), String> {
    let resolved = resolve_abs_path(file)?;
    require_blueprint_path(&resolved)?;
    let raw = tokio::fs::read_to_string(&resolved)
        .await
        .map_err(|e| format!("无法读取蓝图文件 {}：{}", resolved.display(), e))?;
    let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(&raw).to_string();
    Ok((resolved, cleaned))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PausePolicy {
    #[default]
    Interactive,
    Approve,
    Reject,
    Fail,
}

impl PausePolicy {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "interactive" => Ok(Self::Interactive),
            "approve" | "resume" | "pass" => Ok(Self::Approve),
            "reject" | "deny" => Ok(Self::Reject),
            "fail" | "error" | "none" => Ok(Self::Fail),
            other => Err(format!(
                "无效的 --pause-policy 值「{}」，可选值：interactive | approve | reject | fail",
                other
            )),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PauseTraceEntry {
    pub pause_id: String,
    pub node_id: String,
    pub node_label: String,
    pub reason: String,
    pub title: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub note: String,
    pub decision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeTraceEntry {
    pub node_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subgraph_id: Option<String>,
    pub phase: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outputs: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_preview: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogTraceEntry {
    pub level: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunTraceSnapshot {
    pub duration_ms: u64,
    pub nodes: Vec<NodeTraceEntry>,
    pub completed_node_ids: Vec<String>,
    pub failed_node_ids: Vec<String>,
    pub pinned_node_ids: Vec<String>,
    pub pauses: Vec<PauseTraceEntry>,
    pub logs: Vec<LogTraceEntry>,
}

#[derive(Default)]
struct TraceState {
    nodes: Vec<NodeTraceEntry>,
    node_index: HashMap<String, usize>,
    completed_ids: Vec<String>,
    completed_set: HashSet<String>,
    failed_ids: Vec<String>,
    failed_set: HashSet<String>,
    pinned_ids: Vec<String>,
    pinned_set: HashSet<String>,
    pauses: Vec<PauseTraceEntry>,
    logs: Vec<LogTraceEntry>,
}

#[derive(Clone, Default)]
pub struct RunTraceCollector {
    inner: Arc<StdMutex<TraceState>>,
    primary_subgraph_id: Option<String>,
}

impl RunTraceCollector {
    pub fn with_primary_subgraph(primary_subgraph_id: Option<String>) -> Self {
        Self {
            inner: Arc::new(StdMutex::new(TraceState::default())),
            primary_subgraph_id,
        }
    }

    pub fn record_event(&self, ev: &Value) {
        let kind = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let mut g = self.inner.lock().unwrap();
        match kind {
            "log" => {
                let msg = ev
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if !msg.is_empty() {
                    g.logs.push(LogTraceEntry {
                        level: ev
                            .get("level")
                            .and_then(|v| v.as_str())
                            .unwrap_or("info")
                            .to_string(),
                        node_id: ev
                            .get("nodeId")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                        message: msg,
                    });
                }
            }
            "node" => {
                let Some(nid) = ev.get("nodeId").and_then(|v| v.as_str()) else {
                    return;
                };
                let sg = ev
                    .get("subgraphId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string());
                let phase = ev
                    .pointer("/state/phase")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let pinned = ev
                    .pointer("/state/pinnedHit")
                    .and_then(|v| v.as_bool())
                    .or_else(|| ev.pointer("/state/pinned").and_then(|v| v.as_bool()))
                    .unwrap_or(false);
                let duration_ms = ev
                    .pointer("/state/durationMs")
                    .and_then(|v| v.as_u64())
                    .or_else(|| {
                        ev.pointer("/state/elapsed")
                            .and_then(|v| v.as_f64())
                            .map(|f| f.round().max(0.0) as u64)
                    });
                let output = ev
                    .pointer("/state/output")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string());
                let outputs = ev
                    .pointer("/state/outputs")
                    .filter(|v| v.is_object())
                    .cloned();
                let output_preview = ev
                    .pointer("/state/outputPreview")
                    .filter(|v| !v.is_null())
                    .cloned();
                let error = ev
                    .pointer("/state/error")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string());

                let key = match &sg {
                    Some(s) => format!("{}:{}", s, nid),
                    None => nid.to_string(),
                };
                if let Some(&idx) = g.node_index.get(&key) {
                    let entry = &mut g.nodes[idx];
                    entry.phase = phase.clone();
                    if pinned {
                        entry.pinned = true;
                    }
                    if duration_ms.is_some() {
                        entry.duration_ms = duration_ms;
                    }
                    if output.is_some() {
                        entry.output = output;
                    }
                    if outputs.is_some() {
                        entry.outputs = outputs;
                    }
                    if output_preview.is_some() {
                        entry.output_preview = output_preview;
                    }
                    if error.is_some() {
                        entry.error = error;
                    }
                } else {
                    let idx = g.nodes.len();
                    g.node_index.insert(key.clone(), idx);
                    g.nodes.push(NodeTraceEntry {
                        node_id: nid.to_string(),
                        subgraph_id: sg.clone(),
                        phase: phase.clone(),
                        pinned,
                        duration_ms,
                        output,
                        outputs,
                        output_preview,
                        error,
                    });
                }

                let is_primary = match (&sg, &self.primary_subgraph_id) {
                    (None, None) => true,
                    (Some(s), Some(target)) => s == target,
                    _ => false,
                };
                if is_primary {
                    if phase == "completed" && g.completed_set.insert(nid.to_string()) {
                        g.completed_ids.push(nid.to_string());
                    }
                    if phase == "failed" && g.failed_set.insert(nid.to_string()) {
                        g.failed_ids.push(nid.to_string());
                    }
                    if pinned && g.pinned_set.insert(nid.to_string()) {
                        g.pinned_ids.push(nid.to_string());
                    }
                }
            }
            _ => {}
        }
    }

    pub fn record_pause(&self, entry: PauseTraceEntry) {
        let mut g = self.inner.lock().unwrap();
        g.pauses.push(entry);
    }

    pub fn snapshot(&self, duration_ms: u64) -> RunTraceSnapshot {
        let g = self.inner.lock().unwrap();
        RunTraceSnapshot {
            duration_ms,
            nodes: g.nodes.clone(),
            completed_node_ids: g.completed_ids.clone(),
            failed_node_ids: g.failed_ids.clone(),
            pinned_node_ids: g.pinned_ids.clone(),
            pauses: g.pauses.clone(),
            logs: g.logs.clone(),
        }
    }
}

pub fn create_pause_handler(
    policy: PausePolicy,
    pause_comment: Option<String>,
    pause_answer: Option<String>,
    collector: Option<RunTraceCollector>,
) -> Option<PauseHandler> {
    match policy {
        PausePolicy::Fail => None,
        PausePolicy::Approve | PausePolicy::Reject => {
            let approve = policy == PausePolicy::Approve;
            Some(Arc::new(move |req: PauseRequest| {
                let comment = pause_comment.clone();
                let answer = pause_answer.clone();
                let collector_c = collector.clone();
                Box::pin(async move {
                    let action = if approve { "resume" } else { "reject" };
                    let (final_answer, final_answers) = if approve && req.reason == "question" {
                        let ans_text = answer.clone().unwrap_or_else(|| {
                            req.questions
                                .first()
                                .and_then(|q| q.get("options"))
                                .and_then(|o| o.as_array())
                                .and_then(|a| a.first())
                                .and_then(|v| v.as_str())
                                .unwrap_or("继续执行")
                                .to_string()
                        });
                        let structured: Vec<Value> = req
                            .questions
                            .iter()
                            .map(|q| {
                                let q_id = q.get("id").and_then(|v| v.as_str()).unwrap_or("");
                                json!({
                                    "id": q_id,
                                    "selected": [],
                                    "text": ans_text,
                                })
                            })
                            .collect();
                        (Some(ans_text), Some(Value::Array(structured)))
                    } else {
                        (answer.clone(), None)
                    };

                    if let Some(col) = collector_c {
                        col.record_pause(PauseTraceEntry {
                            pause_id: req.pause_id.clone(),
                            node_id: req.node_id.clone(),
                            node_label: req.node_label.clone(),
                            reason: req.reason.clone(),
                            title: req.title.clone(),
                            note: req.note.clone(),
                            decision: action.to_string(),
                            comment: comment.clone(),
                            answer: final_answer.clone(),
                        });
                    }
                    Ok(ResumeDecision {
                        pause_id: req.pause_id,
                        action: action.to_string(),
                        comment: comment.unwrap_or_default(),
                        answer: final_answer,
                        answers: final_answers,
                        ..Default::default()
                    })
                })
            }))
        }
        PausePolicy::Interactive => create_interactive_tty_pause_handler(collector),
    }
}

fn create_interactive_tty_pause_handler(
    collector: Option<RunTraceCollector>,
) -> Option<PauseHandler> {
    if !io::stdin().is_terminal() {
        return None;
    }
    Some(Arc::new(move |req: PauseRequest| {
        let collector_c = collector.clone();
        Box::pin(async move {
            tokio::task::spawn_blocking(move || {
                let mut stdout = io::stdout();
                let stdin = io::stdin();
                let mut line = String::new();
                if req.reason == "question" && !req.questions.is_empty() {
                    let _ = writeln!(stdout, "\n[Agent 提问] {}", req.title);
                    if !req.note.is_empty() {
                        let _ = writeln!(stdout, "说明：{}", req.note);
                    }
                    let mut answers = Vec::new();
                    for (idx, q) in req.questions.iter().enumerate() {
                        let q_text = q.get("question").and_then(|v| v.as_str()).unwrap_or("");
                        let q_id = q.get("id").and_then(|v| v.as_str()).unwrap_or("");
                        let _ = writeln!(stdout, "\n{}. {}", idx + 1, q_text);
                        let opts: Vec<String> = q
                            .get("options")
                            .and_then(|v| v.as_array())
                            .map(|a| {
                                a.iter()
                                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                                    .collect()
                            })
                            .unwrap_or_default();
                        for (oi, opt) in opts.iter().enumerate() {
                            let _ = writeln!(stdout, "  [{}] {}", oi + 1, opt);
                        }
                        let _ = write!(stdout, "输入编号或回答（skip 跳过）> ");
                        let _ = stdout.flush();
                        line.clear();
                        if stdin.lock().read_line(&mut line).is_err() {
                            return Err("读取终端输入失败".to_string());
                        }
                        let text = line.trim().to_string();
                        if text.eq_ignore_ascii_case("skip") {
                            if let Some(col) = collector_c {
                                col.record_pause(PauseTraceEntry {
                                    pause_id: req.pause_id.clone(),
                                    node_id: req.node_id.clone(),
                                    node_label: req.node_label.clone(),
                                    reason: req.reason.clone(),
                                    title: req.title.clone(),
                                    note: req.note.clone(),
                                    decision: "reject".to_string(),
                                    comment: None,
                                    answer: None,
                                });
                            }
                            return Ok(ResumeDecision {
                                pause_id: req.pause_id,
                                action: "reject".to_string(),
                                ..Default::default()
                            });
                        }
                        let mut selected = Vec::new();
                        let mut custom_text = text.clone();
                        if !opts.is_empty()
                            && !text.is_empty()
                            && text
                                .chars()
                                .all(|c| c.is_ascii_digit() || c == ',' || c.is_whitespace())
                        {
                            for tok in text.split(|c: char| c == ',' || c.is_whitespace()) {
                                if let Ok(n) = tok.parse::<usize>() {
                                    if n >= 1 && n <= opts.len() {
                                        selected.push(opts[n - 1].clone());
                                    }
                                }
                            }
                            if !selected.is_empty() {
                                custom_text.clear();
                            }
                        }
                        answers.push(json!({ "id": q_id, "selected": selected, "text": custom_text }));
                    }
                    let combined = answers
                        .iter()
                        .map(|a| {
                            let sel: Vec<&str> = a
                                .get("selected")
                                .and_then(|v| v.as_array())
                                .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect())
                                .unwrap_or_default();
                            let txt = a.get("text").and_then(|v| v.as_str()).unwrap_or("");
                            if !sel.is_empty() && !txt.is_empty() {
                                format!("{} · {}", sel.join("、"), txt)
                            } else if !sel.is_empty() {
                                sel.join("、")
                            } else {
                                txt.to_string()
                            }
                        })
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join("\n");
                    if let Some(col) = collector_c {
                        col.record_pause(PauseTraceEntry {
                            pause_id: req.pause_id.clone(),
                            node_id: req.node_id.clone(),
                            node_label: req.node_label.clone(),
                            reason: req.reason.clone(),
                            title: req.title.clone(),
                            note: req.note.clone(),
                            decision: "resume".to_string(),
                            comment: None,
                            answer: Some(combined.clone()),
                        });
                    }
                    return Ok(ResumeDecision {
                        pause_id: req.pause_id,
                        action: "resume".to_string(),
                        answer: Some(combined),
                        answers: Some(Value::Array(answers)),
                        ..Default::default()
                    });
                }
                let _ = writeln!(stdout, "\n[中断核查] {}", req.title);
                if !req.note.is_empty() {
                    let _ = writeln!(stdout, "说明：{}", req.note);
                }
                if !req.data_preview.is_empty() {
                    let _ = writeln!(stdout, "数据：{}", req.data_preview);
                }
                if req.has_reject_branch {
                    let _ = write!(stdout, "按 Enter 通过并继续，输入 r 驳回 > ");
                } else {
                    let _ = write!(stdout, "按 Enter 继续执行 > ");
                }
                let _ = stdout.flush();
                line.clear();
                if stdin.lock().read_line(&mut line).is_err() {
                    return Err("读取终端输入失败".to_string());
                }
                let action = if line.trim().eq_ignore_ascii_case("r") {
                    "reject"
                } else {
                    "resume"
                };
                if let Some(col) = collector_c {
                    col.record_pause(PauseTraceEntry {
                        pause_id: req.pause_id.clone(),
                        node_id: req.node_id.clone(),
                        node_label: req.node_label.clone(),
                        reason: req.reason.clone(),
                        title: req.title.clone(),
                        note: req.note.clone(),
                        decision: action.to_string(),
                        comment: None,
                        answer: None,
                    });
                }
                Ok(ResumeDecision {
                    pause_id: req.pause_id,
                    action: action.to_string(),
                    ..Default::default()
                })
            })
            .await
            .map_err(|e| e.to_string())?
        })
    }))
}

/// Normalizes user/AI-supplied `--pin` or MCP `pins` entries into `bp-core::engine`'s
/// `{ typeId, outputs, next? }` pinned output map.
///
/// Supports:
/// - Shorthand outputs object: `{ "ai": { "text": "ok", "json": { "pass": true } } }`
/// - Full engine envelope: `{ "ai": { "typeId": "ai.agent", "outputs": { "text": "ok" }, "next": "done" } }`
/// - Scalar shorthand (auto-mapped to `script_default_output` or first non-Exec output pin)
/// - Subgraph scope keys: `"sgId:nodeId"`, `"sgId/nodeId"`, or `"sgId\0nodeId"`
pub fn resolve_subgraph_id(doc: &BlueprintDoc, target: &str) -> Result<String, String> {
    let trimmed = target.trim();
    if let Some(sg) = doc
        .subgraphs
        .iter()
        .find(|s| s.id == trimmed)
        .or_else(|| doc.subgraphs.iter().find(|s| s.name == trimmed))
    {
        return Ok(sg.id.clone());
    }
    let avail: Vec<String> = doc
        .subgraphs
        .iter()
        .map(|s| {
            if s.name.is_empty() || s.name == s.id {
                s.id.clone()
            } else {
                format!("{} ({})", s.id, s.name)
            }
        })
        .collect();
    if avail.is_empty() {
        Err(format!("找不到子蓝图「{}」：当前蓝图未定义任何子蓝图", trimmed))
    } else {
        Err(format!(
            "找不到子蓝图「{}」；可用子蓝图：{}",
            trimmed,
            avail.join(", ")
        ))
    }
}

pub fn normalize_pinned_outputs(
    raw_pins: &HashMap<String, Value>,
    doc: &BlueprintDoc,
    registry: &CoreRegistry,
    default_subgraph_id: Option<&str>,
) -> Result<HashMap<String, Value>, String> {
    let mut main_types: HashMap<&str, &str> = HashMap::new();
    for n in &doc.nodes {
        main_types.insert(n.id.as_str(), n.type_id.as_str());
    }
    let mut sg_types: HashMap<(&str, &str), &str> = HashMap::new();
    let mut sg_ids: HashSet<&str> = HashSet::new();
    for sg in &doc.subgraphs {
        sg_ids.insert(sg.id.as_str());
        for n in &sg.nodes {
            sg_types.insert((sg.id.as_str(), n.id.as_str()), n.type_id.as_str());
        }
    }

    let mut out = HashMap::new();
    for (raw_key, raw_val) in raw_pins {
        let (scope_key, actual_type_id) = if let Some((sg, nid)) = raw_key.split_once('\0') {
            let ty = sg_types
                .get(&(sg, nid))
                .copied()
                .ok_or_else(|| format!("找不到要锁定输出的节点：{}:{}", sg, nid))?;
            (format!("{}\0{}", sg, nid), ty)
        } else if let Some((sg, nid)) = raw_key
            .split_once(':')
            .or_else(|| raw_key.split_once('/'))
            .filter(|(sg, _)| sg_ids.contains(sg))
        {
            let ty = sg_types
                .get(&(sg, nid))
                .copied()
                .ok_or_else(|| format!("找不到子图 {} 内的节点：{}", sg, nid))?;
            (format!("{}\0{}", sg, nid), ty)
        } else if let Some(def_sg) = default_subgraph_id {
            if let Some(&ty) = sg_types.get(&(def_sg, raw_key.as_str())) {
                (format!("{}\0{}", def_sg, raw_key), ty)
            } else if let Some(&ty) = main_types.get(raw_key.as_str()) {
                (raw_key.clone(), ty)
            } else {
                return Err(format!("找不到要锁定输出的节点：{}（子图 {}）", raw_key, def_sg));
            }
        } else {
            let ty = main_types
                .get(raw_key.as_str())
                .copied()
                .ok_or_else(|| format!("找不到要锁定输出的节点：{}", raw_key))?;
            (raw_key.clone(), ty)
        };

        let normalized = match raw_val {
            Value::Object(obj)
                if obj.get("outputs").and_then(|v| v.as_object()).is_some()
                    && obj.keys().all(|k| {
                        matches!(
                            k.as_str(),
                            "typeId" | "outputs" | "next" | "outputPreview" | "pinnedAt" | "label"
                        )
                    }) =>
            {
                let mut env = obj.clone();
                env.entry("typeId".to_string())
                    .or_insert_with(|| Value::String(actual_type_id.to_string()));
                Value::Object(env)
            }
            Value::Object(obj) => json!({
                "typeId": actual_type_id,
                "outputs": Value::Object(obj.clone()),
            }),
            other => {
                let default_pin = registry.specs.get(actual_type_id).and_then(|spec| {
                    spec.script_default_output.clone().or_else(|| {
                        spec.outputs
                            .iter()
                            .find(|p| p.port_type != "Exec")
                            .map(|p| p.id.clone())
                    })
                });
                let Some(pin_id) = default_pin else {
                    return Err(format!(
                        "节点 {} ({}) 没有可自动映射的默认数据输出引脚，请使用 JSON 对象形式指定引脚名",
                        raw_key, actual_type_id
                    ));
                };
                let mut outs = Map::new();
                outs.insert(pin_id, other.clone());
                json!({
                    "typeId": actual_type_id,
                    "outputs": Value::Object(outs),
                })
            }
        };
        out.insert(scope_key, normalized);
    }
    Ok(out)
}

#[derive(Debug, Clone)]
pub struct BlueprintSourceInput {
    pub file: Option<PathBuf>,
    pub source: String,
}

impl BlueprintSourceInput {
    pub async fn load(file: Option<&str>, inline_source: Option<&str>) -> Result<Self, String> {
        if let Some(src) = inline_source {
            let cleaned = src.strip_prefix('\u{feff}').unwrap_or(src).to_string();
            let f = match file {
                Some(p) if !p.trim().is_empty() => {
                    let resolved = resolve_abs_path(p)?;
                    require_blueprint_path(&resolved)?;
                    Some(resolved)
                }
                _ => None,
            };
            return Ok(Self {
                file: f,
                source: cleaned,
            });
        }
        let Some(f) = file.filter(|s| !s.trim().is_empty()) else {
            return Err("必须提供蓝图文件路径 file 或内联源码 source".to_string());
        };
        let (resolved, cleaned) = read_bp_script_file(f).await?;
        Ok(Self {
            file: Some(resolved),
            source: cleaned,
        })
    }
}

#[derive(Debug, Clone)]
pub struct ExecuteBlueprintParams {
    pub input: BlueprintSourceInput,
    pub entry: Option<String>,
    pub entry_fn: Option<String>,
    pub workflow_inputs: Map<String, Value>,
    pub demo: bool,
    pub only_node: Option<String>,
    pub from_node: Option<String>,
    pub subgraph_id: Option<String>,
    pub pins: HashMap<String, Value>,
    pub pause_policy: PausePolicy,
    pub pause_comment: Option<String>,
    pub pause_answer: Option<String>,
    pub provider_auth: Vec<String>,
    pub codex_cli: bool,
    pub antigravity_cli: bool,
    pub plugin_dirs: Vec<PathBuf>,
    pub include_default_plugins: bool,
    pub include_trace: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteBlueprintReport {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    pub workspace: String,
    pub workflow_outputs: Map<String, Value>,
    pub failures: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub engine: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace: Option<RunTraceSnapshot>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub loaded_plugins: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub plugin_errors: Vec<String>,
}

pub async fn execute_blueprint_headless(
    params: ExecuteBlueprintParams,
) -> Result<ExecuteBlueprintReport, String> {
    let mut settings = load_runtime_settings_default();
    apply_provider_auth_overrides(
        &mut settings,
        &params.provider_auth,
        params.codex_cli,
        params.antigravity_cli,
    )?;

    let workspace = params.input.file.as_deref().and_then(Path::parent)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    let loaded = load_cli_registry(&params.plugin_dirs, params.include_default_plugins, true).await;
    let doc = match compile_blueprint_script(&params.input.source, &loaded.registry.specs, false) {
        Ok(d) => d,
        Err(e) => {
            loaded.shutdown_plugins().await;
            return Err(e);
        }
    };

    let resolved_entry_fn = match params.entry_fn.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(target) => {
            if params.only_node.is_some() || params.from_node.is_some() || params.entry.is_some() {
                loaded.shutdown_plugins().await;
                return Err("fn (--fn) 不能与 entry / onlyNode / fromNode 同时指定".to_string());
            }
            match resolve_subgraph_id(&doc, target) {
                Ok(id) => Some(id),
                Err(e) => {
                    loaded.shutdown_plugins().await;
                    return Err(e);
                }
            }
        }
        None => None,
    };

    let pin_scope = resolved_entry_fn
        .as_deref()
        .or(params.subgraph_id.as_deref());
    let pinned_outputs = match normalize_pinned_outputs(&params.pins, &doc, &loaded.registry, pin_scope) {
        Ok(p) => p,
        Err(e) => {
            loaded.shutdown_plugins().await;
            return Err(e);
        }
    };

    let node_run = if let Some(ref nid) = params.only_node {
        Some(NodeRunOptions {
            node_id: nid.clone(),
            mode: "single".to_string(),
            subgraph_id: params.subgraph_id.clone(),
            snapshot: None,
            only_indices: None,
        })
    } else if let Some(ref nid) = params.from_node {
        Some(NodeRunOptions {
            node_id: nid.clone(),
            mode: "from".to_string(),
            subgraph_id: params.subgraph_id.clone(),
            snapshot: None,
            only_indices: None,
        })
    } else {
        None
    };

    let collector = RunTraceCollector::with_primary_subgraph(resolved_entry_fn.clone());
    let collector_ev = collector.clone();
    let on_event = Arc::new(move |ev: Value| {
        collector_ev.record_event(&ev);
    });
    let pause_handler = create_pause_handler(
        params.pause_policy,
        params.pause_comment,
        params.pause_answer,
        Some(collector.clone()),
    );

    let LoadedCliRegistry {
        registry,
        ext_processes,
        plugin_errors,
        loaded_plugin_ids,
        ..
    } = loaded;

    let started = Instant::now();
    let outcome = run_blueprint(
        &doc,
        Arc::new(registry),
        RunOptions {
            run_id: Uuid::new_v4().to_string(),
            workspace: Some(workspace.clone()),
            demo: params.demo,
            trigger_node_id: params.entry,
            entry_subgraph: resolved_entry_fn,
            node_run,
            pinned_outputs,
            workflow_inputs: params.workflow_inputs,
            exec_env_allowlist: settings.allowed_exec_env_vars,
            ai_providers: settings.ai_providers,
            ai_agents: settings.ai_agents,
            ai_skills: settings.ai_skills,
            ai_mcp_servers: settings.ai_mcp_servers,
            cancel: CancelToken::new(),
            on_event,
            pause_handler,
            ..RunOptions::for_file(params.input.file.as_deref())
        },
    )
    .await;
    let duration_ms = started.elapsed().as_millis() as u64;

    for proc in &ext_processes {
        proc.shutdown().await;
    }

    let trace = if params.include_trace {
        Some(collector.snapshot(duration_ms))
    } else {
        None
    };
    let file_str = params
        .input
        .file
        .as_ref()
        .map(|p| p.to_string_lossy().to_string());
    let ws_str = workspace.to_string_lossy().to_string();

    match outcome {
        Ok(res) => Ok(ExecuteBlueprintReport {
            ok: true,
            file: file_str,
            workspace: ws_str,
            workflow_outputs: res.workflow_outputs,
            failures: res.failures,
            error: None,
            engine: "bp-core-rust".to_string(),
            trace,
            loaded_plugins: loaded_plugin_ids,
            plugin_errors,
        }),
        Err(err) => Ok(ExecuteBlueprintReport {
            ok: false,
            file: file_str,
            workspace: ws_str,
            workflow_outputs: Map::new(),
            failures: Vec::new(),
            error: Some(err.message()),
            engine: "bp-core-rust".to_string(),
            trace,
            loaded_plugins: loaded_plugin_ids,
            plugin_errors,
        }),
    }
}

pub async fn diagnose_blueprint_input(
    input: &BlueprintSourceInput,
    strict: bool,
    plugin_dirs: &[PathBuf],
    include_default_plugins: bool,
) -> Value {
    let loaded = load_cli_registry(plugin_dirs, include_default_plugins, true).await;
    let file_str = input
        .file
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| "<inline>".to_string());
    let result = match compile_blueprint_script(&input.source, &loaded.registry.specs, true) {
        Err(err) => json!({
            "ok": false,
            "file": file_str,
            "strict": strict,
            "summary": { "errors": 1, "warnings": 0, "total": 1 },
            "loadedPlugins": loaded.loaded_plugin_ids,
            "pluginErrors": loaded.plugin_errors,
            "issues": [{
                "severity": "error",
                "code": "script-compile-error",
                "message": err,
            }],
        }),
        Ok(doc) => {
            let file = input.file.as_deref();
            let issues = diagnose_document_with_source(&doc, &loaded.registry.specs, file.and_then(|p| p.parent()), file);
            let errors = issues.iter().filter(|i| i.severity == "error").count();
            let warnings = issues.iter().filter(|i| i.severity == "warn").count();
            let ok = errors == 0 && (!strict || warnings == 0);
            json!({
                "ok": ok,
                "file": file_str,
                "strict": strict,
                "summary": { "errors": errors, "warnings": warnings, "total": issues.len() },
                "loadedPlugins": loaded.loaded_plugin_ids,
                "pluginErrors": loaded.plugin_errors,
                "issues": issues,
            })
        }
    };
    loaded.shutdown_plugins().await;
    result
}

pub async fn layout_blueprint_file(
    file: &str,
    write_back: bool,
    plugin_dirs: &[PathBuf],
    include_default_plugins: bool,
) -> Result<(Value, String), String> {
    let (resolved, cleaned) = read_bp_script_file(file).await?;
    let loaded = load_cli_registry(plugin_dirs, include_default_plugins, true).await;
    let compile_res = compile_blueprint_script(&cleaned, &loaded.registry.specs, true);
    if compile_res.is_err() {
        loaded.shutdown_plugins().await;
    }
    let mut doc: BlueprintDoc = compile_res?;
    apply_auto_layout(&mut doc.nodes, &doc.edges, &loaded.registry.specs);
    let mut sg_stats = Vec::new();
    for sg in &mut doc.subgraphs {
        apply_auto_layout(&mut sg.nodes, &sg.edges, &loaded.registry.specs);
        sg_stats.push(json!({ "id": sg.id, "nodes": sg.nodes.len() }));
    }
    loaded.shutdown_plugins().await;
    let stats = json!({
        "mainNodes": doc.nodes.len(),
        "subgraphs": sg_stats,
    });
    let serialized = patch_blueprint_meta(&cleaned, &doc);
    if write_back {
        atomic_write_string(&resolved, &serialized, ".bp-layout-").await?;
    }
    let payload = json!({
        "ok": true,
        "file": resolved.to_string_lossy(),
        "written": write_back,
        "stats": stats,
    });
    Ok((payload, serialized))
}

pub async fn inspect_blueprint_input(
    input: &BlueprintSourceInput,
    include_script: bool,
    plugin_dirs: &[PathBuf],
    include_default_plugins: bool,
) -> Result<Value, String> {
    let loaded = load_cli_registry(plugin_dirs, include_default_plugins, true).await;
    let compile_res = compile_blueprint_script(&input.source, &loaded.registry.specs, true);
    if compile_res.is_err() {
        loaded.shutdown_plugins().await;
    }
    let doc = compile_res?;
    let doc_dir = input.file.as_deref().and_then(|p| p.parent());
    let issues = diagnose_document_with_source(&doc, &loaded.registry.specs, doc_dir, input.file.as_deref());
    let errors = issues.iter().filter(|i| i.severity == "error").count();
    let warnings = issues.iter().filter(|i| i.severity == "warn").count();

    let audits = bp_core::audit::analyze_with_source(&doc, &doc.nodes, &loaded.registry.specs, doc_dir, input.file.as_deref());
    let audit_counts = bp_core::audit::summarize(&doc.nodes, &audits).risk_counts;
    let mut entries = Vec::new();
    let mut nodes_out = Vec::new();
    for n in &doc.nodes {
        let spec = loaded.registry.specs.get(&n.type_id);
        let audit = &audits[&n.id];
        if spec.map(|s| s.entry).unwrap_or(false) {
            entries.push(json!({
                "id": n.id,
                "typeId": n.type_id,
                "name": n.name.clone().unwrap_or_default(),
            }));
        }
        nodes_out.push(json!({
            "id": n.id,
            "typeId": n.type_id,
            "name": n.name.clone().unwrap_or_default(),
            "auditTier": audit.tier,
            "auditTiers": audit.tiers,
            "auditSources": audit.sources,
            "breakpoint": n.breakpoint == Some(true),
            "x": n.x,
            "y": n.y,
        }));
    }

    let subgraphs_out: Vec<Value> = doc
        .subgraphs
        .iter()
        .map(|sg| {
            json!({
                "id": sg.id,
                "name": sg.name,
                "description": sg.description,
                "inputs": sg.inputs,
                "outputs": sg.outputs,
                "nodeCount": sg.nodes.len(),
                "edgeCount": sg.edges.len(),
            })
        })
        .collect();

    let formatted = if include_script {
        Some((
            decompile_blueprint_with_map(&doc, &loaded.registry.specs, false),
            bp_core::script::decompile_blueprint_to_ts(&doc, &loaded.registry.specs, false),
        ))
    } else {
        None
    };

    let opaque_exec_nodes: Vec<Value> = issues
        .iter()
        .filter(|i| {
            matches!(
                i.code.as_deref(),
                Some(
                    "exec-wraps-agent-cli"
                        | "exec-blackbox-shell"
                        | "exec-blackbox-script"
                        | "script-blackbox-granularity"
                )
            )
        })
        .map(|i| {
            json!({
                "nodeId": i.node_id,
                "subgraphId": i.subgraph_id,
                "code": i.code,
                "severity": i.severity,
                "message": i.message,
            })
        })
        .collect();
    let auto_pure_nodes = doc
        .nodes
        .iter()
        .chain(doc.subgraphs.iter().flat_map(|sg| sg.nodes.iter()))
        .filter(|n| {
            n.type_id == "code.script"
                && (n.config.get("_autoPure").and_then(Value::as_bool) == Some(true)
                    || n.id.starts_with("pure_")
                    || n.name.as_deref().is_some_and(|nm| nm.starts_with("纯计算")))
        })
        .count();

    loaded.shutdown_plugins().await;

    let mut out = json!({
        "ok": errors == 0,
        "file": input.file.as_ref().map(|p| p.to_string_lossy().to_string()),
        "name": doc.name,
        "description": doc.description,
        "locked": doc.locked == Some(true),
        "demo": doc.demo == Some(true),
        "inputs": doc.inputs,
        "outputs": doc.outputs,
        "entries": entries,
        "auditSummary": audit_counts,
        "whiteboxSummary": {
            "opaqueExecNodes": opaque_exec_nodes,
            "hasOpaqueEscapeHatch": !opaque_exec_nodes.is_empty(),
            "autoPureNodes": auto_pure_nodes,
        },
        "nodeCount": doc.nodes.len(),
        "edgeCount": doc.edges.len(),
        "nodes": nodes_out,
        "subgraphs": subgraphs_out,
        "plugins": doc.plugins,
        "diagnostics": {
            "errors": errors,
            "warnings": warnings,
            "issues": issues,
        },
        "loadedPlugins": loaded.loaded_plugin_ids,
        "pluginErrors": loaded.plugin_errors,
    });
    if let Some((fmt, ts_script)) = formatted {
        if let Some(obj) = out.as_object_mut() {
            obj.insert("formattedScript".into(), Value::String(fmt.script));
            obj.insert("formattedScriptTs".into(), Value::String(ts_script));
            obj.insert(
                "lineMap".into(),
                serde_json::to_value(fmt.line_map).unwrap_or(Value::Null),
            );
        }
    }
    Ok(out)
}

// ============================================================================
// Declarative Blueprint Test Runner (`bp test` & `bp_test` MCP tool)
// ============================================================================

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCaseExpect {
    #[serde(default)]
    pub ok: Option<bool>,
    #[serde(default)]
    pub outputs: Option<Map<String, Value>>,
    #[serde(default)]
    pub outputs_contain: Option<Map<String, Value>>,
    #[serde(default)]
    pub nodes_completed: Vec<String>,
    #[serde(default)]
    pub nodes_failed: Vec<String>,
    #[serde(default)]
    pub nodes_not_executed: Vec<String>,
    #[serde(default)]
    pub pauses_at: Vec<String>,
    #[serde(default)]
    pub error_contains: Option<String>,
    #[serde(default)]
    pub max_failures: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlueprintTestCase {
    pub name: String,
    #[serde(default)]
    pub entry: Option<String>,
    #[serde(default, rename = "fn")]
    pub fn_name: Option<String>,
    #[serde(default)]
    pub inputs: Map<String, Value>,
    #[serde(default)]
    pub demo: bool,
    #[serde(default)]
    pub only_node: Option<String>,
    #[serde(default)]
    pub from_node: Option<String>,
    #[serde(default)]
    pub subgraph_id: Option<String>,
    #[serde(default)]
    pub pins: HashMap<String, Value>,
    #[serde(default)]
    pub pause_policy: Option<String>,
    #[serde(default)]
    pub pause_comment: Option<String>,
    #[serde(default)]
    pub pause_answer: Option<String>,
    #[serde(default)]
    pub expect: TestCaseExpect,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlueprintTestSpec {
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub plugin_dirs: Vec<String>,
    #[serde(default)]
    pub cases: Vec<BlueprintTestCase>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCaseResult {
    pub name: String,
    pub passed: bool,
    pub duration_ms: u64,
    pub assertion_errors: Vec<String>,
    pub run: ExecuteBlueprintReport,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestSuiteResult {
    pub ok: bool,
    pub total: usize,
    pub passed: usize,
    pub failed: usize,
    pub results: Vec<TestCaseResult>,
}

pub async fn run_blueprint_test_suite(
    spec: BlueprintTestSpec,
    base_dir: Option<&Path>,
    extra_plugin_dirs: &[PathBuf],
    include_default_plugins: bool,
    provider_auth: &[String],
) -> Result<TestSuiteResult, String> {
    if spec.cases.is_empty() {
        return Err("测试规范缺少 cases 数组或为空".to_string());
    }
    let resolve_rel = |raw: &str| -> Result<PathBuf, String> {
        let p = PathBuf::from(raw);
        if p.is_absolute() {
            Ok(p)
        } else if let Some(base) = base_dir {
            Ok(base.join(p))
        } else {
            resolve_abs_path(raw)
        }
    };

    let resolved_file = match spec.file.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(f) => {
            let resolved = resolve_rel(f)?;
            require_blueprint_path(&resolved)?;
            Some(resolved)
        }
        None => None,
    };
    let input = if let Some(ref src) = spec.source {
        BlueprintSourceInput {
            file: resolved_file.clone(),
            source: src.strip_prefix('\u{feff}').unwrap_or(src).to_string(),
        }
    } else if let Some(ref f) = resolved_file {
        let raw = tokio::fs::read_to_string(f)
            .await
            .map_err(|e| format!("无法读取测试蓝图 {}：{}", f.display(), e))?;
        BlueprintSourceInput {
            file: Some(f.clone()),
            source: raw.strip_prefix('\u{feff}').unwrap_or(&raw).to_string(),
        }
    } else {
        return Err("测试规范必须指定 file 或 source".to_string());
    };


    let mut plugin_dirs: Vec<PathBuf> = extra_plugin_dirs.to_vec();
    for raw in &spec.plugin_dirs {
        if !raw.trim().is_empty() {
            plugin_dirs.push(resolve_rel(raw.trim())?);
        }
    }

    let mut results = Vec::new();
    for case in spec.cases {
        let pause_policy = match case.pause_policy.as_deref() {
            Some(p) => PausePolicy::parse(p)?,
            None => PausePolicy::Fail,
        };
        let started = Instant::now();
        let report = execute_blueprint_headless(ExecuteBlueprintParams {
            input: input.clone(),
            entry: case.entry.clone(),
            entry_fn: case.fn_name.clone(),
            workflow_inputs: case.inputs.clone(),
            demo: case.demo,
            only_node: case.only_node.clone(),
            from_node: case.from_node.clone(),
            subgraph_id: case.subgraph_id.clone(),
            pins: case.pins.clone(),
            pause_policy,
            pause_comment: case.pause_comment.clone(),
            pause_answer: case.pause_answer.clone(),
            provider_auth: provider_auth.to_vec(),
            codex_cli: false,
            antigravity_cli: false,
            plugin_dirs: plugin_dirs.clone(),
            include_default_plugins,
            include_trace: true,
        })
        .await?;
        let duration_ms = started.elapsed().as_millis() as u64;

        let mut errs = Vec::new();
        let expected_ok = case.expect.ok.unwrap_or(true);
        if report.ok != expected_ok {
            errs.push(format!(
                "期望 ok={}，实际 ok={}{}",
                expected_ok,
                report.ok,
                report
                    .error
                    .as_deref()
                    .map(|e| format!("（error: {}）", e))
                    .unwrap_or_default()
            ));
        }
        if let Some(ref needle) = case.expect.error_contains {
            let actual_err = report.error.as_deref().unwrap_or("");
            if !actual_err.contains(needle.as_str()) {
                errs.push(format!(
                    "期望错误信息包含「{}」，实际为「{}」",
                    needle, actual_err
                ));
            }
        }
        if let Some(max_f) = case.expect.max_failures {
            if report.failures.len() > max_f {
                errs.push(format!(
                    "期望失败分支数 <= {}，实际为 {}",
                    max_f,
                    report.failures.len()
                ));
            }
        }
        errs.extend(bp_core::test_outputs::check(
            &report.workflow_outputs,
            case.expect.outputs.as_ref(),
            case.expect.outputs_contain.as_ref(),
        ));
        if let Some(ref trace) = report.trace {
            let completed: HashSet<&str> = trace
                .completed_node_ids
                .iter()
                .map(String::as_str)
                .collect();
            let failed: HashSet<&str> = trace.failed_node_ids.iter().map(String::as_str).collect();
            let executed: HashSet<&str> = trace
                .nodes
                .iter()
                .filter(|n| {
                    if case.fn_name.is_some() {
                        n.subgraph_id.is_some()
                    } else {
                        n.subgraph_id.is_none()
                    }
                })
                .map(|n| n.node_id.as_str())
                .collect();
            let paused: HashSet<&str> = trace.pauses.iter().map(|p| p.node_id.as_str()).collect();

            for nid in &case.expect.nodes_completed {
                if !completed.contains(nid.as_str()) {
                    errs.push(format!("期望节点「{}」执行完成，但未完成", nid));
                }
            }
            for nid in &case.expect.nodes_failed {
                if !failed.contains(nid.as_str()) {
                    errs.push(format!("期望节点「{}」失败，但未进入 failed 状态", nid));
                }
            }
            for nid in &case.expect.nodes_not_executed {
                if executed.contains(nid.as_str()) {
                    errs.push(format!("期望节点「{}」不被执行，但实际被执行了", nid));
                }
            }
            for nid in &case.expect.pauses_at {
                if !paused.contains(nid.as_str()) {
                    errs.push(format!("期望流程在节点「{}」处触发暂停，但未触发", nid));
                }
            }
        }

        let passed = errs.is_empty();
        results.push(TestCaseResult {
            name: case.name,
            passed,
            duration_ms,
            assertion_errors: errs,
            run: report,
        });
    }

    let total = results.len();
    let passed = results.iter().filter(|r| r.passed).count();
    let failed = total - passed;
    Ok(TestSuiteResult {
        ok: failed == 0,
        total,
        passed,
        failed,
        results,
    })
}
