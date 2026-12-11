use bp_core::catalog::{builtin_catalog_value, create_hydrated_builtin_registry};
use bp_core::crypto::load_or_create_master_key_hex;
use bp_core::diagnostics::diagnose_document;
use bp_core::engine::{
    run_blueprint, AiProviderConfig, CancelToken, CoreRegistry, PauseRequest, ResumeDecision,
    RunOptions,
};
use bp_core::ext_plugin::{
    discover_plugin_dirs, verify_plugin_dir, verify_plugin_dir_live, StdioPluginProcess,
};
use bp_core::layout::apply_auto_layout;
use bp_core::live_tasks::{
    build_cli_run_record, now_epoch_ms, summarize_blueprint_preview, LiveTaskStore,
    LIVE_TASK_HEARTBEAT_MS,
};
use bp_core::script::{compile_blueprint_script, patch_blueprint_meta};
use bp_core::storage::{atomic_write_string, load_service_settings_runtime, ServiceSettingsRuntime};
use bp_core::trigger_watch::{
    can_watch_natively, TriggerFireEvent, TriggerStateStore, TriggerWatchHandle,
    TriggerWatchOptions, WatchStatusSnapshot,
};
use bp_core::types::BlueprintDoc;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use uuid::Uuid;

const USAGE: &str = "\
BP Studio 纯 Rust CLI (bp-core) 用法：
  bp <蓝图.bp.js> [--workspace <目录>] [--entry <入口节点ID>] [--input <k>=<v>] [--inputs <json|@file>] [--provider-auth <id>=<mode>] [--plugin-dir <目录>] [--demo] [--json]
  bp run <蓝图.bp.js> [--workspace <目录>] [--entry <入口节点ID>] [--input <k>=<v>] [--inputs <json|@file>] [--provider-auth <id>=<mode>] [--plugin-dir <目录>] [--demo] [--json]
  bp watch <蓝图.bp.js> [--workspace <目录>] [--state-file <状态文件>] [--max-concurrency <N>] [--provider-auth <id>=<mode>] [--plugin-dir <目录>] [--demo]
  bp catalog [--json] [--group <分组>] [--node <typeId,...>] [--plugin-dir <目录>]
  bp diagnose <蓝图.bp.js> [--json] [--strict] [--plugin-dir <目录>]
  bp layout <蓝图.bp.js> [--write|-w] [--json] [--plugin-dir <目录>]
  bp verify-plugin <插件目录...> [--json] [--static]";

struct ParsedArgs {
    flags: HashSet<String>,
    values: HashMap<String, Vec<String>>,
    positional: Vec<String>,
}

fn parse_flag_args(args: &[String], value_flags: &[&str]) -> Result<ParsedArgs, String> {
    let vf: HashSet<&str> = value_flags.iter().copied().collect();
    let mut flags = HashSet::new();
    let mut values: HashMap<String, Vec<String>> = HashMap::new();
    let mut positional = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            positional.extend_from_slice(&args[i + 1..]);
            break;
        }
        if arg.starts_with("--") {
            if let Some((k, v)) = arg.split_once('=') {
                values.entry(k.to_string()).or_default().push(v.to_string());
            } else if vf.contains(arg.as_str()) {
                i += 1;
                if i >= args.len() {
                    return Err(format!("参数缺少值：{}", arg));
                }
                values
                    .entry(arg.clone())
                    .or_default()
                    .push(args[i].clone());
            } else {
                flags.insert(arg.clone());
            }
        } else if arg.starts_with('-') && arg.len() > 1 {
            if vf.contains(arg.as_str()) {
                i += 1;
                if i >= args.len() {
                    return Err(format!("参数缺少值：{}", arg));
                }
                values
                    .entry(arg.clone())
                    .or_default()
                    .push(args[i].clone());
            } else {
                flags.insert(arg.clone());
            }
        } else {
            positional.push(arg.clone());
        }
        i += 1;
    }
    Ok(ParsedArgs {
        flags,
        values,
        positional,
    })
}

fn collect_plugin_dirs(parsed: &ParsedArgs) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(list) = parsed.values.get("--plugin-dir") {
        for raw in list {
            let t = raw.trim();
            if !t.is_empty() {
                if let Ok(p) = resolve_abs_path(t) {
                    dirs.push(p);
                }
            }
        }
    }
    if let Ok(env_dirs) = std::env::var("BP_STUDIO_PLUGIN_DIRS") {
        for part in std::env::split_paths(&env_dirs) {
            if !part.as_os_str().is_empty() {
                dirs.push(part);
            }
        }
    }
    let mut seen = HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));
    dirs
}

struct LoadedCliRegistry {
    registry: CoreRegistry,
    catalog: Value,
    ext_processes: Vec<Arc<StdioPluginProcess>>,
    plugin_errors: Vec<String>,
}

impl LoadedCliRegistry {
    async fn shutdown_plugins(&self) {
        for proc in &self.ext_processes {
            proc.shutdown().await;
        }
    }
}

async fn load_cli_registry(plugin_dirs: &[PathBuf], quiet_warnings: bool) -> LoadedCliRegistry {
    let plugin_configs = load_plugin_configs();
    let mut registry = create_hydrated_builtin_registry();
    let mut catalog: Value = builtin_catalog_value();

    let mut ext_processes = Vec::new();
    let mut plugin_errors = Vec::new();

    if !plugin_dirs.is_empty() {
        let (discovered, disc_errs) = discover_plugin_dirs(plugin_dirs, "cli");
        for err in disc_errs {
            if !quiet_warnings {
                eprintln!("[插件告警] {}", err);
            }
            plugin_errors.push(err);
        }
        for entry in discovered {
            match StdioPluginProcess::spawn(entry.launch).await {
                Ok(proc) => {
                    proc.set_plugin_config(
                        &plugin_configs.get(&proc.manifest.id).cloned().unwrap_or_default(),
                    );
                    proc.register_into(&mut registry);
                    proc.merge_into_catalog(&mut catalog);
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

    LoadedCliRegistry {
        registry,
        catalog,
        ext_processes,
        plugin_errors,
    }
}

fn resolve_abs_path(input: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(input);
    if p.is_absolute() {
        Ok(p)
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(p))
            .map_err(|e| format!("无法解析当前工作目录：{}", e))
    }
}

fn default_user_data_dir() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("BP_STUDIO_USER_DATA") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            let base = PathBuf::from(home).join("Library/Application Support");
            for name in ["com.bpstudio.app", "BP Studio"] {
                let candidate = base.join(name);
                if candidate.join("service-settings.json").exists() {
                    return Some(candidate);
                }
            }
            return Some(base.join("com.bpstudio.app"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            let base = PathBuf::from(appdata);
            for name in ["com.bpstudio.app", "BP Studio"] {
                let candidate = base.join(name);
                if candidate.join("service-settings.json").exists() {
                    return Some(candidate);
                }
            }
            return Some(base.join("com.bpstudio.app"));
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            if !xdg.trim().is_empty() {
                return Some(PathBuf::from(xdg).join("com.bpstudio.app"));
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let base = PathBuf::from(home).join(".local/share");
            for name in ["com.bpstudio.app", "BP Studio"] {
                let candidate = base.join(name);
                if candidate.join("service-settings.json").exists() {
                    return Some(candidate);
                }
            }
            return Some(base.join("com.bpstudio.app"));
        }
    }
    None
}

fn load_plugin_configs() -> HashMap<String, Map<String, Value>> {
    let Some(dir) = default_user_data_dir() else {
        return HashMap::new();
    };
    if !dir.join("service-settings.json").exists() {
        return HashMap::new();
    }
    let key = load_or_create_master_key_hex(&dir);
    load_service_settings_runtime(&dir, key.as_deref()).plugin_configs
}

fn load_cli_settings(parsed: &ParsedArgs) -> Result<ServiceSettingsRuntime, String> {
    let mut settings = if let Some(dir) = default_user_data_dir() {
        let key = if dir.join("service-settings.json").exists() {
            load_or_create_master_key_hex(&dir)
        } else {
            None
        };
        load_service_settings_runtime(&dir, key.as_deref())
    } else {
        load_service_settings_runtime(Path::new(""), None)
    };

    // Apply --codex-cli, --antigravity-cli, env vars, and --provider-auth <id>=<mode>
    let mut apply_auth = |provider_id: &str, auth_mode: &str| {
        settings
            .ai_providers
            .entry(provider_id.to_string())
            .and_modify(|cfg| cfg.auth_mode = auth_mode.to_string())
            .or_insert_with(|| AiProviderConfig {
                kind: match provider_id {
                    "gemini" => "gemini",
                    "anthropic" => "anthropic",
                    _ => "openai",
                }
                .to_string(),
                base_url: String::new(),
                api_key: String::new(),
                default_model: String::new(),
                auth_mode: auth_mode.to_string(),
                cli_path: String::new(),
            });
    };

    if parsed.flags.contains("--codex-cli")
        || std::env::var("CODEX_AUTH_MODE").ok().as_deref() == Some("codex-cli")
    {
        apply_auth("codex", "codex-cli");
    }
    if parsed.flags.contains("--antigravity-cli")
        || std::env::var("GEMINI_AUTH_MODE").ok().as_deref() == Some("antigravity-cli")
    {
        apply_auth("gemini", "antigravity-cli");
    }
    if let Some(entries) = parsed.values.get("--provider-auth") {
        for raw in entries {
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
            apply_auth(pid, mode);
        }
    }
    Ok(settings)
}

fn parse_workflow_inputs(parsed: &ParsedArgs) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    if let Some(bulk_list) = parsed.values.get("--inputs") {
        for raw in bulk_list {
            let text = if let Some(path_str) = raw.strip_prefix('@') {
                let p = resolve_abs_path(path_str)?;
                std::fs::read_to_string(&p)
                    .map_err(|e| format!("无法读取 --inputs 文件 {}：{}", p.display(), e))?
            } else {
                raw.clone()
            };
            let val: Value = serde_json::from_str(&text)
                .map_err(|e| format!("--inputs 必须是合法 JSON 对象：{}", e))?;
            let Some(obj) = val.as_object() else {
                return Err("--inputs 顶层必须是 JSON 对象".to_string());
            };
            for (k, v) in obj {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    if let Some(kv_list) = parsed.values.get("--input") {
        for raw in kv_list {
            let Some((k, v_raw)) = raw.split_once('=') else {
                return Err(format!("--input 格式应为 <key>=<value>：{}", raw));
            };
            let key = k.trim();
            if key.is_empty() {
                return Err(format!("--input 键名不能为空：{}", raw));
            }
            let val = serde_json::from_str::<Value>(v_raw)
                .unwrap_or_else(|_| Value::String(v_raw.to_string()));
            out.insert(key.to_string(), val);
        }
    }
    Ok(out)
}

fn build_catalog_payload(
    base: &Value,
    group: &str,
    node_ids: &[String],
    plugin_errors: &[String],
) -> Result<Value, String> {
    let mut group_by_node: HashMap<String, String> = HashMap::new();
    let categories_raw = base
        .get("categories")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    for entry in &categories_raw {
        if let Some(pair) = entry.as_array() {
            if let (Some(gname), Some(ids)) = (
                pair.first().and_then(|v| v.as_str()),
                pair.get(1).and_then(|v| v.as_array()),
            ) {
                for id in ids.iter().filter_map(|v| v.as_str()) {
                    group_by_node.insert(id.to_string(), gname.to_string());
                }
            }
        }
    }

    let wanted_nodes: HashSet<String> = node_ids
        .iter()
        .flat_map(|s| s.split(','))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let group_filter = group.trim().to_lowercase();

    let reg_obj = base
        .get("registry")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    let mut nodes = Map::new();
    for (id, manifest) in &reg_obj {
        let Some(m) = manifest.as_object() else {
            continue;
        };
        let node_group = group_by_node.get(id).cloned().unwrap_or_default();
        if !wanted_nodes.is_empty() && !wanted_nodes.contains(id) {
            continue;
        }
        if !group_filter.is_empty() && !node_group.to_lowercase().contains(&group_filter) {
            continue;
        }
        let mut item = Map::new();
        item.insert("id".into(), m.get("id").cloned().unwrap_or_else(|| json!(id)));
        item.insert("label".into(), m.get("label").cloned().unwrap_or_else(|| json!(id)));
        item.insert("group".into(), json!(node_group));
        item.insert("mode".into(), m.get("mode").cloned().unwrap_or_else(|| json!("action")));
        item.insert("version".into(), m.get("version").cloned().unwrap_or_else(|| json!(1)));
        for flag in ["entry", "hidden", "dynamicInputs", "editableWhenLocked"] {
            if m.get(flag).and_then(|v| v.as_bool()) == Some(true) {
                item.insert(flag.into(), Value::Bool(true));
            }
        }
        for copy_key in [
            "variableAccess",
            "subgraphRole",
            "trigger",
            "audit",
            "pluginId",
            "pluginSource",
        ] {
            if let Some(v) = m.get(copy_key).filter(|v| !v.is_null()) {
                item.insert(copy_key.into(), v.clone());
            }
        }
        if let Some(script) = m.get("script").and_then(|v| v.as_object()) {
            if let Some(alias) = script.get("alias").and_then(|v| v.as_str()) {
                item.insert("scriptAlias".into(), json!(format!("bp.{}", alias)));
            }
            if let Some(aliases) = script.get("aliases").and_then(|v| v.as_array()) {
                let prefixed: Vec<Value> = aliases
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(|a| json!(format!("bp.{}", a)))
                    .collect();
                if !prefixed.is_empty() {
                    item.insert("scriptAliases".into(), Value::Array(prefixed));
                }
            }
            if let Some(def_out) = script.get("defaultOutput").and_then(|v| v.as_str()) {
                item.insert("scriptDefaultOutput".into(), json!(def_out));
            }
            if let Some(pa) = script.get("paramAliases").and_then(|v| v.as_object()) {
                if !pa.is_empty() {
                    item.insert("scriptParamAliases".into(), Value::Object(pa.clone()));
                }
            }
            if let Some(ap) = script.get("aliasPresets").and_then(|v| v.as_object()) {
                if !ap.is_empty() {
                    item.insert("scriptAliasPresets".into(), Value::Object(ap.clone()));
                }
            }
        }
        item.insert("inputs".into(), m.get("inputs").cloned().unwrap_or_else(|| json!([])));
        item.insert("outputs".into(), m.get("outputs").cloned().unwrap_or_else(|| json!([])));
        item.insert("defaults".into(), m.get("defaults").cloned().unwrap_or_else(|| json!({})));
        item.insert("fields".into(), m.get("fields").cloned().unwrap_or_else(|| json!([])));
        nodes.insert(id.clone(), Value::Object(item));
    }

    if !wanted_nodes.is_empty() {
        let mut missing: Vec<String> = wanted_nodes
            .iter()
            .filter(|id| !nodes.contains_key(*id))
            .cloned()
            .collect();
        missing.sort();
        if !missing.is_empty() {
            return Err(format!("未找到节点定义：{}", missing.join(", ")));
        }
    }

    let mut wire_types = Map::new();
    if let Some(wt) = base.get("wireTypes").and_then(|v| v.as_object()) {
        for (id, arr) in wt {
            if let Some(a) = arr.as_array() {
                wire_types.insert(
                    id.clone(),
                    json!({
                        "slug": a.first().and_then(|v| v.as_str()).unwrap_or(""),
                        "label": a.get(1).and_then(|v| v.as_str()).unwrap_or(""),
                    }),
                );
            }
        }
    }

    let mut categories = Vec::new();
    for entry in &categories_raw {
        if let Some(pair) = entry.as_array() {
            if let (Some(gname), Some(ids)) = (
                pair.first().and_then(|v| v.as_str()),
                pair.get(1).and_then(|v| v.as_array()),
            ) {
                let kept: Vec<Value> = ids
                    .iter()
                    .filter(|v| v.as_str().map(|s| nodes.contains_key(s)).unwrap_or(false))
                    .cloned()
                    .collect();
                if !kept.is_empty() {
                    categories.push(json!([gname, kept]));
                }
            }
        }
    }

    Ok(json!({
        "sdkVersion": base.get("sdkVersion").cloned().unwrap_or_else(|| json!("0.2.0")),
        "wireTypes": wire_types,
        "variableTypes": base.get("variableTypes").cloned().unwrap_or_else(|| json!({})),
        "categories": categories,
        "nodes": nodes,
        "plugins": base.get("plugins").cloned().unwrap_or_else(|| json!([])),
        "pluginErrors": plugin_errors,
    }))
}

fn format_pins(pins: Option<&Vec<Value>>) -> String {
    let Some(list) = pins else {
        return "(无)".to_string();
    };
    if list.is_empty() {
        return "(无)".to_string();
    }
    list.iter()
        .map(|p| {
            let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let ty = p.get("type").and_then(|v| v.as_str()).unwrap_or("Any");
            let mul = if p.get("multiple").and_then(|v| v.as_bool()) == Some(true) {
                "*"
            } else {
                ""
            };
            format!("{}:{}{}", id, ty, mul)
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn format_catalog_text(payload: &Value) -> String {
    let mut lines = Vec::new();
    let sdk_ver = payload
        .get("sdkVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("0.2.0");
    let nodes_map = payload
        .get("nodes")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let wire_keys: Vec<&str> = payload
        .get("wireTypes")
        .and_then(|v| v.as_object())
        .map(|m| m.keys().map(|s| s.as_str()).collect())
        .unwrap_or_default();
    lines.push(format!(
        "BP Studio 节点目录 (SDK v{} · 共 {} 个节点)",
        sdk_ver,
        nodes_map.len()
    ));
    lines.push(format!("可用类型：{}", wire_keys.join(", ")));

    let mut emitted = HashSet::new();
    let emit_node = |lines: &mut Vec<String>, node: &Map<String, Value>| {
        let id = node.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let label = node.get("label").and_then(|v| v.as_str()).unwrap_or(id);
        let mut tags = vec![node
            .get("mode")
            .and_then(|v| v.as_str())
            .unwrap_or("action")
            .to_string()];
        if let Some(tier) = node
            .get("audit")
            .and_then(|v| v.get("tier"))
            .and_then(|v| v.as_str())
        {
            tags.push(tier.to_string());
        }
        if node.get("entry").and_then(|v| v.as_bool()) == Some(true) {
            tags.push("entry".to_string());
        }
        if node.get("dynamicInputs").and_then(|v| v.as_bool()) == Some(true) {
            tags.push("dynamicInputs".to_string());
        }
        if node.get("hidden").and_then(|v| v.as_bool()) == Some(true) {
            tags.push("internal".to_string());
        }
        let mut aliases = Vec::new();
        if let Some(a) = node.get("scriptAlias").and_then(|v| v.as_str()) {
            aliases.push(a.to_string());
        }
        if let Some(arr) = node.get("scriptAliases").and_then(|v| v.as_array()) {
            for a in arr.iter().filter_map(|v| v.as_str()) {
                aliases.push(a.to_string());
            }
        }
        let alias_note = if aliases.is_empty() {
            String::new()
        } else {
            format!(" · {}", aliases.join(" / "))
        };
        lines.push(format!(
            "  {} ({}{}) [{}]",
            id,
            label,
            alias_note,
            tags.join(", ")
        ));
        lines.push(format!(
            "    in : {}",
            format_pins(node.get("inputs").and_then(|v| v.as_array()))
        ));
        let def_out = node
            .get("scriptDefaultOutput")
            .and_then(|v| v.as_str())
            .map(|d| format!(" (default: {})", d))
            .unwrap_or_default();
        lines.push(format!(
            "    out: {}{}",
            format_pins(node.get("outputs").and_then(|v| v.as_array())),
            def_out
        ));
        if let Some(pa) = node.get("scriptParamAliases").and_then(|v| v.as_object()) {
            let pairs: Vec<String> = pa
                .iter()
                .filter_map(|(k, v)| v.as_str().map(|s| format!("{}->{}", k, s)))
                .collect();
            if !pairs.is_empty() {
                lines.push(format!("    paramAliases: {}", pairs.join(", ")));
            }
        }
    };

    if let Some(cats) = payload.get("categories").and_then(|v| v.as_array()) {
        for cat in cats {
            if let Some(pair) = cat.as_array() {
                let gname = pair.first().and_then(|v| v.as_str()).unwrap_or("其他");
                let Some(ids) = pair.get(1).and_then(|v| v.as_array()) else {
                    continue;
                };
                lines.push(String::new());
                lines.push(format!("[{}]", gname));
                for id in ids.iter().filter_map(|v| v.as_str()) {
                    if let Some(node) = nodes_map.get(id).and_then(|v| v.as_object()) {
                        emitted.insert(id.to_string());
                        emit_node(&mut lines, node);
                    }
                }
            }
        }
    }
    let leftovers: Vec<&Map<String, Value>> = nodes_map
        .iter()
        .filter(|(k, _)| !emitted.contains(*k))
        .filter_map(|(_, v)| v.as_object())
        .collect();
    if !leftovers.is_empty() {
        lines.push(String::new());
        lines.push("[其他]".to_string());
        for node in leftovers {
            emit_node(&mut lines, node);
        }
    }
    format!("{}\n", lines.join("\n"))
}

async fn cmd_verify_plugin(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &[])?;
    let as_json = parsed.flags.contains("--json");
    if parsed.positional.is_empty() {
        return Err("用法：bp verify-plugin <插件目录...> [--json]".to_string());
    }
    let mut results = Vec::new();
    for raw in &parsed.positional {
        let dir = resolve_abs_path(raw)?;
        if parsed.flags.contains("--static") {
            results.push(verify_plugin_dir(&dir));
        } else {
            results.push(verify_plugin_dir_live(&dir).await);
        }
    }
    let ok = results.iter().all(|r| r.ok);
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({ "ok": ok, "results": results }))
                .unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        for res in &results {
            let title = match &res.manifest {
                Some(m) => format!("{} ({} v{})", m.name, m.id, m.version),
                None => res.plugin_dir.clone(),
            };
            let nodes = res
                .node_count
                .map(|n| format!(" · 握手成功，{} 个节点", n))
                .unwrap_or_default();
            println!("{} {}{}", if res.ok { "[PASS]" } else { "[FAIL]" }, title, nodes);
            for w in &res.warnings {
                println!("  [WARN] {}", w);
            }
            for e in &res.errors {
                println!("  [ERR]  {}", e);
            }
        }
    }
    Ok(if ok { 0 } else { 1 })
}

async fn cmd_catalog(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &["--group", "--node", "--plugin-dir"])?;
    let as_json = parsed.flags.contains("--json");
    let group = parsed
        .values
        .get("--group")
        .and_then(|v| v.first())
        .map(|s| s.as_str())
        .unwrap_or("");
    let node_ids = parsed.values.get("--node").cloned().unwrap_or_default();
    let plugin_dirs = collect_plugin_dirs(&parsed);
    let loaded = load_cli_registry(&plugin_dirs, as_json).await;
    let payload = build_catalog_payload(&loaded.catalog, group, &node_ids, &loaded.plugin_errors);
    loaded.shutdown_plugins().await;
    let payload = payload?;
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        print!("{}", format_catalog_text(&payload));
    }
    Ok(0)
}

async fn read_bp_script_file(file: &str) -> Result<(PathBuf, String), String> {
    let resolved = resolve_abs_path(file)?;
    let raw = tokio::fs::read_to_string(&resolved)
        .await
        .map_err(|e| format!("无法读取蓝图文件 {}：{}", resolved.display(), e))?;
    let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(&raw).to_string();
    Ok((resolved, cleaned))
}

async fn cmd_diagnose(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &["--plugin-dir"])?;
    let Some(file) = parsed.positional.first() else {
        return Err("用法：bp diagnose <蓝图.bp.js> [--json] [--strict] [--plugin-dir <目录>]".to_string());
    };
    let as_json = parsed.flags.contains("--json");
    let strict = parsed.flags.contains("--strict");
    let (resolved, cleaned) = read_bp_script_file(file).await?;
    let plugin_dirs = collect_plugin_dirs(&parsed);
    let loaded = load_cli_registry(&plugin_dirs, as_json).await;

    let result = match compile_blueprint_script(&cleaned, &loaded.registry.specs, true) {
        Err(err) => json!({
            "ok": false,
            "file": resolved.to_string_lossy(),
            "strict": strict,
            "summary": { "errors": 1, "warnings": 0, "total": 1 },
            "pluginErrors": loaded.plugin_errors,
            "issues": [{
                "severity": "error",
                "code": "script-compile-error",
                "message": err,
            }],
        }),
        Ok(doc) => {
            let issues = diagnose_document(&doc, &loaded.registry.specs);
            let errors = issues.iter().filter(|i| i.severity == "error").count();
            let warnings = issues.iter().filter(|i| i.severity == "warn").count();
            let ok = errors == 0 && (!strict || warnings == 0);
            json!({
                "ok": ok,
                "file": resolved.to_string_lossy(),
                "strict": strict,
                "summary": { "errors": errors, "warnings": warnings, "total": issues.len() },
                "pluginErrors": loaded.plugin_errors,
                "issues": issues,
            })
        }
    };
    loaded.shutdown_plugins().await;

    let ok = result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        let status = if ok { "[PASS]" } else { "[FAIL]" };
        let errors = result.pointer("/summary/errors").and_then(|v| v.as_u64()).unwrap_or(0);
        let warnings = result.pointer("/summary/warnings").and_then(|v| v.as_u64()).unwrap_or(0);
        println!(
            "{} {} (errors: {}, warnings: {}{})",
            status,
            resolved.display(),
            errors,
            warnings,
            if strict { ", strict" } else { "" }
        );
        if let Some(issues) = result.get("issues").and_then(|v| v.as_array()) {
            for issue in issues {
                let sev = issue.get("severity").and_then(|v| v.as_str()).unwrap_or("error");
                let tag = if sev == "error" { "ERR " } else { "WARN" };
                let mut loc_parts = Vec::new();
                if let Some(sg) = issue.get("subgraphId").and_then(|v| v.as_str()) {
                    if !sg.is_empty() {
                        loc_parts.push(format!("subgraph={}", sg));
                    }
                }
                if let Some(nid) = issue.get("nodeId").and_then(|v| v.as_str()) {
                    if !nid.is_empty() {
                        loc_parts.push(format!("node={}", nid));
                    }
                }
                let loc = if loc_parts.is_empty() {
                    String::new()
                } else {
                    format!("({}) ", loc_parts.join(" "))
                };
                let msg = issue.get("message").and_then(|v| v.as_str()).unwrap_or("");
                println!("  [{}] {}{}", tag, loc, msg);
            }
        }
    }
    Ok(if ok { 0 } else { 1 })
}

async fn cmd_layout(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &["--plugin-dir"])?;
    let Some(file) = parsed.positional.first() else {
        return Err("用法：bp layout <蓝图.bp.js> [--write|-w] [--json] [--plugin-dir <目录>]".to_string());
    };
    let write_back = parsed.flags.contains("--write") || parsed.flags.contains("-w");
    let as_json = parsed.flags.contains("--json");
    let (resolved, cleaned) = read_bp_script_file(file).await?;
    let plugin_dirs = collect_plugin_dirs(&parsed);
    let loaded = load_cli_registry(&plugin_dirs, !write_back || as_json).await;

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
        if as_json {
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "ok": true,
                    "file": resolved.to_string_lossy(),
                    "written": true,
                    "stats": stats,
                }))
                .unwrap_or_else(|_| "{}".to_string())
            );
        } else {
            let sg_note = if doc.subgraphs.is_empty() {
                String::new()
            } else {
                format!("，含 {} 个子蓝图", doc.subgraphs.len())
            };
            println!(
                "[OK] 已自动排版并原子写回：{}（主图 {} 个节点{}）",
                resolved.display(),
                doc.nodes.len(),
                sg_note
            );
        }
    } else if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "ok": true,
                "file": resolved.to_string_lossy(),
                "written": false,
                "stats": stats,
                "doc": doc,
            }))
            .unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        print!("{}", serialized);
    }
    Ok(0)
}

fn create_cli_pause_handler() -> Option<bp_core::engine::PauseHandler> {
    if !io::stdin().is_terminal() {
        return None;
    }
    Some(Arc::new(|req: PauseRequest| {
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

async fn cmd_run(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(
        args,
        &[
            "--workspace",
            "--entry",
            "--plugin-dir",
            "--provider-auth",
            "--input",
            "--inputs",
        ],
    )?;
    let Some(file) = parsed.positional.first() else {
        return Err(
            "用法：bp run <蓝图.bp.js> [--workspace <目录>] [--entry <入口节点ID>] [--input <k>=<v>] [--demo] [--json]"
                .to_string(),
        );
    };
    let as_json = parsed.flags.contains("--json");
    let demo = parsed.flags.contains("--demo");
    let entry_id = parsed
        .values
        .get("--entry")
        .and_then(|v| v.first())
        .cloned();
    let workflow_inputs = parse_workflow_inputs(&parsed)?;
    let settings = load_cli_settings(&parsed)?;
    let (resolved, cleaned) = read_bp_script_file(file).await?;
    let workspace = match parsed.values.get("--workspace").and_then(|v| v.first()) {
        Some(w) => resolve_abs_path(w)?,
        None => resolved
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(".")),
    };

    let plugin_dirs = collect_plugin_dirs(&parsed);
    let loaded = load_cli_registry(&plugin_dirs, as_json).await;
    let doc = match compile_blueprint_script(&cleaned, &loaded.registry.specs, false) {
        Ok(d) => d,
        Err(e) => {
            loaded.shutdown_plugins().await;
            return Err(e);
        }
    };

    let run_id = Uuid::new_v4().to_string();
    let task_id = format!("run:{}", run_id);
    let live_store = LiveTaskStore::new("cli", None, None);
    let preview = summarize_blueprint_preview(&doc, &loaded.registry.specs);
    let doc_name = if doc.name.trim().is_empty() {
        resolved
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("CLI 蓝图")
            .to_string()
    } else {
        doc.name.clone()
    };
    let file_str = resolved.to_string_lossy().to_string();
    let ws_str = workspace.to_string_lossy().to_string();
    let started_at = now_epoch_ms();
    let locked = doc.locked == Some(true);
    let runnable_total = doc
        .nodes
        .iter()
        .filter(|n| {
            !loaded
                .registry
                .specs
                .get(&n.type_id)
                .map(|s| s.entry)
                .unwrap_or(false)
        })
        .count()
        .max(1);

    let initial_rec = build_cli_run_record(
        &run_id,
        &doc_name,
        &file_str,
        &ws_str,
        "CLI 执行中…",
        "running",
        8,
        &preview,
        &[],
        locked,
        started_at,
    );
    live_store.upsert(&task_id, initial_rec).await;

    let cancel = CancelToken::new();
    let cancel_sig = cancel.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            cancel_sig.cancel();
        }
    });

    // Background heartbeat & remote `.stop` listener so Desktop/Web Dashboard can stop CLI runs
    let live_bg = live_store.clone();
    let cancel_bg = cancel.clone();
    let bg_handle = tokio::spawn(async move {
        let mut hb = tokio::time::interval(Duration::from_millis(LIVE_TASK_HEARTBEAT_MS));
        let mut poll = tokio::time::interval(Duration::from_millis(400));
        loop {
            tokio::select! {
                _ = hb.tick() => { live_bg.heartbeat_owned().await; }
                _ = poll.tick() => {
                    let stops = live_bg.poll_stop_requests().await;
                    if !stops.is_empty() {
                        cancel_bg.cancel();
                        break;
                    }
                }
            }
        }
    });

    let completed_nodes = Arc::new(std::sync::Mutex::new(HashSet::<String>::new()));
    let active_nodes = Arc::new(std::sync::Mutex::new(HashSet::<String>::new()));
    let quiet = as_json;
    let live_ev = live_store.clone();
    let task_id_ev = task_id.clone();
    let run_id_ev = run_id.clone();
    let doc_name_ev = doc_name.clone();
    let file_ev = file_str.clone();
    let ws_ev = ws_str.clone();
    let preview_ev = preview.clone();
    let completed_c = completed_nodes.clone();
    let active_c = active_nodes.clone();

    let on_event = Arc::new(move |ev: Value| {
        let kind = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "log" => {
                if !quiet {
                    let level = ev.get("level").and_then(|v| v.as_str()).unwrap_or("info");
                    let msg = ev.get("message").and_then(|v| v.as_str()).unwrap_or("");
                    if !msg.is_empty() {
                        eprintln!("[{}] {}", level, msg);
                    }
                }
            }
            "node" => {
                let nid = ev.get("nodeId").and_then(|v| v.as_str()).unwrap_or("");
                let phase = ev.pointer("/state/phase").and_then(|v| v.as_str()).unwrap_or("");
                if !quiet && matches!(phase, "completed" | "failed") {
                    let preview_txt = ev
                        .pointer("/state/output")
                        .and_then(|v| v.as_str())
                        .or_else(|| ev.pointer("/state/error").and_then(|v| v.as_str()))
                        .unwrap_or("");
                    if preview_txt.is_empty() {
                        eprintln!("[node:{}] {}", nid, phase);
                    } else {
                        eprintln!("[node:{}] {} · {}", nid, phase, preview_txt);
                    }
                }
                if ev.get("subgraphId").is_none() && !nid.is_empty() {
                    let mut done = completed_c.lock().unwrap();
                    let mut act = active_c.lock().unwrap();
                    match phase {
                        "completed" => {
                            done.insert(nid.to_string());
                            act.remove(nid);
                        }
                        "running" | "paused" => {
                            act.insert(nid.to_string());
                        }
                        "failed" => {
                            act.remove(nid);
                        }
                        _ => {}
                    }
                    let act_vec: Vec<String> = act.iter().cloned().collect();
                    let prog = ((((done.len() as f64)
                        + if act_vec.is_empty() { 0.0 } else { 0.35 })
                        / (runnable_total as f64))
                        * 100.0)
                        .round()
                        .clamp(8.0, 96.0) as u64;
                    let rec = build_cli_run_record(
                        &run_id_ev,
                        &doc_name_ev,
                        &file_ev,
                        &ws_ev,
                        &format!("执行中 · {}", nid),
                        if phase == "paused" { "paused" } else { "running" },
                        prog,
                        &preview_ev,
                        &act_vec,
                        locked,
                        started_at,
                    );
                    let store = live_ev.clone();
                    let tid = task_id_ev.clone();
                    tokio::spawn(async move {
                        store.upsert(&tid, rec).await;
                    });
                }
            }
            _ => {}
        }
    });

    let LoadedCliRegistry {
        registry,
        ext_processes,
        ..
    } = loaded;

    let outcome = run_blueprint(
        &doc,
        Arc::new(registry),
        RunOptions {
            run_id: run_id.clone(),
            workspace: Some(workspace.clone()),
            demo,
            trigger_node_id: entry_id,
            workflow_inputs,
            exec_env_allowlist: settings.allowed_exec_env_vars,
            ai_providers: settings.ai_providers,
            ai_agents: settings.ai_agents,
            ai_skills: settings.ai_skills,
            ai_mcp_servers: settings.ai_mcp_servers,
            cancel,
            on_event,
            pause_handler: create_cli_pause_handler(),
            ..Default::default()
        },
    )
    .await;

    bg_handle.abort();
    live_store.clear_owned().await;
    for proc in &ext_processes {
        proc.shutdown().await;
    }

    match outcome {
        Ok(res) => {
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "ok": true,
                        "file": resolved.to_string_lossy(),
                        "workspace": workspace.to_string_lossy(),
                        "workflowOutputs": res.workflow_outputs,
                        "failures": res.failures,
                        "engine": "bp-core-rust",
                    }))
                    .unwrap_or_else(|_| "{}".to_string())
                );
            } else {
                if !res.workflow_outputs.is_empty() {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&res.workflow_outputs)
                            .unwrap_or_else(|_| "{}".to_string())
                    );
                }
                if !res.failures.is_empty() {
                    eprintln!("[WARN] 流程结束，{} 个节点走了失败分支", res.failures.len());
                } else {
                    eprintln!("[OK] 流程执行完成 (bp-core-rust)");
                }
            }
            Ok(0)
        }
        Err(err) => {
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "ok": false,
                        "file": resolved.to_string_lossy(),
                        "workspace": workspace.to_string_lossy(),
                        "error": err.message(),
                        "engine": "bp-core-rust",
                    }))
                    .unwrap_or_else(|_| "{}".to_string())
                );
            } else {
                eprintln!("[FAIL] {}", err.message());
            }
            Ok(1)
        }
    }
}

async fn cmd_watch(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(
        args,
        &[
            "--workspace",
            "--state-file",
            "--max-concurrency",
            "--plugin-dir",
            "--provider-auth",
        ],
    )?;
    let Some(file) = parsed.positional.first() else {
        return Err(
            "用法：bp watch <蓝图.bp.js> [--workspace <目录>] [--state-file <状态文件>] [--max-concurrency <N>]"
                .to_string(),
        );
    };
    let demo = parsed.flags.contains("--demo");
    let settings = load_cli_settings(&parsed)?;
    let (resolved, cleaned) = read_bp_script_file(file).await?;
    let workspace = match parsed.values.get("--workspace").and_then(|v| v.first()) {
        Some(w) => resolve_abs_path(w)?,
        None => resolved
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from(".")),
    };
    let state_file = match parsed.values.get("--state-file").and_then(|v| v.first()) {
        Some(sf) => resolve_abs_path(sf)?,
        None => workspace.join(".bpstudio-trigger-state.json"),
    };
    let max_global: usize = parsed
        .values
        .get("--max-concurrency")
        .and_then(|v| v.first())
        .and_then(|s| s.parse::<usize>().ok())
        .map(|n| n.clamp(1, 16))
        .unwrap_or(16);

    let plugin_dirs = collect_plugin_dirs(&parsed);
    let loaded = load_cli_registry(&plugin_dirs, false).await;
    let doc = match compile_blueprint_script(&cleaned, &loaded.registry.specs, false) {
        Ok(d) => d,
        Err(e) => {
            loaded.shutdown_plugins().await;
            return Err(e);
        }
    };
    if !can_watch_natively(&doc, &loaded.registry.specs) {
        loaded.shutdown_plugins().await;
        return Err("当前蓝图不含可监听的触发器节点，或触发器所需扩展未通过 --plugin-dir 加载".to_string());
    }

    let LoadedCliRegistry {
        registry,
        ext_processes,
        ..
    } = loaded;
    let plugin_triggers = ext_processes.clone();
    let registry_arc = Arc::new(registry);
    let doc_arc = Arc::new(doc);
    let active_count = Arc::new(AtomicUsize::new(0));
    let active_cancels: Arc<Mutex<HashMap<String, CancelToken>>> =
        Arc::new(Mutex::new(HashMap::new()));

    let live_store = LiveTaskStore::new("cli", None, None);
    let watch_key_id = Uuid::new_v4().to_string();
    let watch_preview = summarize_blueprint_preview(&doc_arc, &registry_arc.specs);
    let watch_started_at = now_epoch_ms();
    let watch_name = if doc_arc.name.trim().is_empty() {
        resolved
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("CLI 监听")
            .to_string()
    } else {
        doc_arc.name.clone()
    };
    let file_str = resolved.to_string_lossy().to_string();
    let ws_str = workspace.to_string_lossy().to_string();
    let locked = doc_arc.locked == Some(true);

    let busy_counter = active_count.clone();
    let is_busy = Arc::new(move || busy_counter.load(Ordering::SeqCst) >= max_global);

    let live_status = live_store.clone();
    let wkey_s = watch_key_id.clone();
    let wname_s = watch_name.clone();
    let fstr_s = file_str.clone();
    let wstr_s = ws_str.clone();
    let prev_s = watch_preview.clone();
    let on_status = Arc::new(move |snap: WatchStatusSnapshot| {
        let store = live_status.clone();
        let wkey = wkey_s.clone();
        let wname = wname_s.clone();
        let fstr = fstr_s.clone();
        let wstr = wstr_s.clone();
        let prev = prev_s.clone();
        tokio::spawn(async move {
            let watch_id = format!("watch:{}", wkey);
            let sched_id = format!("sched:{}", wkey);
            if !snap.watching {
                store.remove(&watch_id).await;
                store.remove(&sched_id).await;
                return;
            }
            let event_trigs: Vec<_> = snap
                .triggers
                .iter()
                .filter(|t| t.kind != "schedule" && t.state != "idle")
                .collect();
            if let Some(first) = event_trigs.first() {
                store
                    .upsert(
                        &watch_id,
                        json!({
                            "kind": "watching",
                            "name": wname,
                            "file": fstr,
                            "workspace": wstr,
                            "statusText": if first.detail.is_empty() { format!("{} · 监听中", first.label) } else { first.detail.clone() },
                            "phase": "watching",
                            "progress": 100,
                            "nodeCount": prev.get("nodeCount").cloned().unwrap_or(json!(0)),
                            "locked": locked,
                            "startedAt": watch_started_at,
                            "preview": prev,
                        }),
                    )
                    .await;
            } else {
                store.remove(&watch_id).await;
            }
            let sched_trigs: Vec<_> = snap
                .triggers
                .iter()
                .filter(|t| t.kind == "schedule" && t.state != "idle")
                .collect();
            if let Some(first) = sched_trigs.first() {
                store
                    .upsert(
                        &sched_id,
                        json!({
                            "kind": "scheduled",
                            "name": wname,
                            "file": fstr,
                            "workspace": wstr,
                            "statusText": if first.detail.is_empty() { format!("{} · 定时中", first.label) } else { first.detail.clone() },
                            "phase": "scheduled",
                            "progress": 100,
                            "nodeCount": prev.get("nodeCount").cloned().unwrap_or(json!(0)),
                            "locked": locked,
                            "startedAt": watch_started_at,
                            "preview": prev,
                        }),
                    )
                    .await;
            } else {
                store.remove(&sched_id).await;
            }
        });
    });

    let reg_fire = registry_arc.clone();
    let doc_fire = doc_arc.clone();
    let ws_fire = workspace.clone();
    let env_allow = settings.allowed_exec_env_vars.clone();
    let ai_prov = settings.ai_providers.clone();
    let ai_ag = settings.ai_agents.clone();
    let active_c = active_count.clone();
    let cancels_c = active_cancels.clone();
    let live_fire = live_store.clone();
    let wname_f = watch_name.clone();
    let fstr_f = file_str.clone();
    let wstr_f = ws_str.clone();
    let prev_f = watch_preview.clone();

    let on_fire = Arc::new(move |ev: TriggerFireEvent| {
        let reg = reg_fire.clone();
        let doc = doc_fire.clone();
        let ws = ws_fire.clone();
        let allow = env_allow.clone();
        let prov = ai_prov.clone();
        let ag = ai_ag.clone();
        let counter = active_c.clone();
        let cancels = cancels_c.clone();
        let store = live_fire.clone();
        let wname = wname_f.clone();
        let fstr = fstr_f.clone();
        let wstr = wstr_f.clone();
        let prev = prev_f.clone();
        Box::pin(async move {
            eprintln!(
                "[trigger] {} 触发 ({}) · run={}",
                ev.label,
                if ev.summary.is_empty() { &ev.kind } else { &ev.summary },
                ev.run_id
            );
            let cancel = CancelToken::new();
            counter.fetch_add(1, Ordering::SeqCst);
            cancels
                .lock()
                .await
                .insert(ev.run_id.clone(), cancel.clone());
            let run_task_id = format!("run:{}", ev.run_id);
            store
                .upsert(
                    &run_task_id,
                    build_cli_run_record(
                        &ev.run_id,
                        &wname,
                        &fstr,
                        &wstr,
                        &format!("触发执行 · {}", ev.label),
                        "running",
                        12,
                        &prev,
                        &[],
                        locked,
                        now_epoch_ms(),
                    ),
                )
                .await;
            let run_id_for_log = ev.run_id.clone();
            let outcome = run_blueprint(
                &doc,
                reg,
                RunOptions {
                    run_id: ev.run_id.clone(),
                    workspace: Some(ws),
                    demo,
                    trigger_node_id: Some(ev.node_id),
                    trigger_payload: Some(ev.payload),
                    exec_env_allowlist: allow,
                    ai_providers: prov,
                    ai_agents: ag,
                    cancel,
                    on_event: Arc::new(move |e| {
                        if e.get("type").and_then(|v| v.as_str()) == Some("log") {
                            let lvl = e.get("level").and_then(|v| v.as_str()).unwrap_or("info");
                            let msg = e.get("message").and_then(|v| v.as_str()).unwrap_or("");
                            if !msg.is_empty() {
                                eprintln!("[run:{}][{}] {}", run_id_for_log, lvl, msg);
                            }
                        }
                    }),
                    ..Default::default()
                },
            )
            .await;
            store.remove(&run_task_id).await;
            cancels.lock().await.remove(&ev.run_id);
            counter.fetch_sub(1, Ordering::SeqCst);
            match outcome {
                Ok(res) => eprintln!(
                    "[run:{}] 完成（失败分支: {}）",
                    ev.run_id,
                    res.failures.len()
                ),
                Err(err) => eprintln!("[run:{}] 失败：{}", ev.run_id, err.message()),
            }
        }) as bp_core::trigger_watch::FireFuture
    });

    let on_log = Arc::new(|msg: String, lvl: String| {
        eprintln!("[watch:{}] {}", lvl, msg);
    });

    let handle = TriggerWatchHandle::start(
        &doc_arc,
        &registry_arc.specs,
        TriggerWatchOptions {
            watch_key: file_str.clone(),
            workspace: Some(workspace.clone()),
            allowed_env_vars: settings.allowed_exec_env_vars,
            state_store: Some(Arc::new(TriggerStateStore::new(state_file))),
            on_fire,
            on_status,
            on_log,
            is_busy,
            plugin_triggers,
            ..Default::default()
        },
    )
    .await?;

    let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let live_bg = live_store.clone();
    let cancels_bg = active_cancels.clone();
    let bg_handle = tokio::spawn(async move {
        let mut hb = tokio::time::interval(Duration::from_millis(LIVE_TASK_HEARTBEAT_MS));
        let mut poll = tokio::time::interval(Duration::from_millis(400));
        let mut shutdown_tx = Some(shutdown_tx);
        loop {
            tokio::select! {
                _ = hb.tick() => { live_bg.heartbeat_owned().await; }
                _ = poll.tick() => {
                    for (_tid, rec) in live_bg.poll_stop_requests().await {
                        let kind = rec.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        if kind == "running" {
                            if let Some(rid) = rec.get("runId").and_then(|v| v.as_str()) {
                                if let Some(tok) = cancels_bg.lock().await.get(rid) {
                                    tok.cancel();
                                }
                            }
                        } else if matches!(kind, "watching" | "scheduled") {
                            if let Some(tx) = shutdown_tx.take() {
                                let _ = tx.send(());
                            }
                            return;
                        }
                    }
                }
            }
        }
    });

    eprintln!(
        "[watch] 已开始监听 {}（按 Ctrl+C 或通过看板远程停止）",
        resolved.display()
    );
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            eprintln!("\n[watch] 收到退出信号，正在停止监听与活动运行…");
        }
        _ = &mut shutdown_rx => {
            eprintln!("\n[watch] 收到看板远程停止指令，正在停止监听与活动运行…");
        }
    }
    bg_handle.abort();
    let _ = handle.stop().await;
    for tok in active_cancels.lock().await.values() {
        tok.cancel();
    }
    live_store.clear_owned().await;
    for proc in &ext_processes {
        proc.shutdown().await;
    }
    Ok(0)
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = args.first().map(|s| s.as_str()) else {
        println!("{}", USAGE);
        return ExitCode::SUCCESS;
    };

    let res = match cmd {
        "-h" | "--help" | "help" => {
            println!("{}", USAGE);
            Ok(0)
        }
        "verify-plugin" => cmd_verify_plugin(&args[1..]).await,
        "catalog" => cmd_catalog(&args[1..]).await,
        "diagnose" => cmd_diagnose(&args[1..]).await,
        "layout" => cmd_layout(&args[1..]).await,
        "run" => cmd_run(&args[1..]).await,
        "watch" => cmd_watch(&args[1..]).await,
        _ => cmd_run(&args).await,
    };

    match res {
        Ok(0) => ExitCode::SUCCESS,
        Ok(code) => ExitCode::from((code.clamp(1, 255)) as u8),
        Err(err) => {
            eprintln!("错误：{}", err);
            ExitCode::FAILURE
        }
    }
}
