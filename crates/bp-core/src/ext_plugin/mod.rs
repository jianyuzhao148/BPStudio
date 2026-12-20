//! Language-agnostic out-of-process external plugin host: bidirectional NDJSON JSON-RPC 2.0 over stdio.
//!
//! Any language (Rust, Python, Go, Node.js, C#, ...) can implement a BP Studio external plugin by
//! placing a `manifest.json` (v2) in a plugin directory and speaking the protocol documented in
//! `docs/PLUGINS.md`. Reference SDKs live in `crates/bp-core/plugin-sdk/` (Node.js runner for the
//! `definePlugin` API, Python helper module).
//!
//! Host -> plugin requests: `plugin.manifest`, `plugin.execute`, `plugin.inspect`, `plugin.probe`,
//! `plugin.matchFile`, `plugin.triggerStart`, `plugin.triggerReview`, `plugin.shutdown`;
//! notifications: `plugin.cancel`, `plugin.triggerStop`, `plugin.reviewClose`.
//! Plugin -> host notifications: `log`, `step`, `trace`, `trigger.fire`, `trigger.status`, `trigger.log`;
//! requests: `host.readText`, `host.readBinary`, `host.writeText`, `host.writeBinary`, `host.listDir`,
//! `host.saveArtifact`, `host.exec`, `host.http`, `host.runWorker`.
//!
//! Hard contract & security boundaries enforced by Rust `bp-core`:
//! - Strict `manifest.json` v2 validation (ID pattern, SemVer, `sdkVersion`, `targets`, `permissions`)
//! - Reserved core namespace protection (plugins cannot shadow `flow.*`, `ai.*`, `system.*`, etc.)
//! - Entry/command path traversal & symlink escape prevention
//! - Separate OS process with a scrubbed environment (`filter_child_env`)
//! - Every host service is gated by declared `permissions` (`fs`, `network`, `exec`, `ai`, `ui`, `review`).
//!   Files use blueprint-relative or absolute paths. Permissions are not an OS sandbox.

use crate::engine::{
    sanitize_output_preview, CancelToken, CoreRegistry, ExecError, NodeContext, NodeExecutor,
    NodeOutcome,
};
use crate::security::filter_child_env;
use crate::types::NodeSpec;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot, Mutex};
use uuid::Uuid;


mod host_rpc;
mod manifest;

pub use host_rpc::{decode_bytes, encode_bytes};
pub use manifest::*;
use host_rpc::serve_host_request;

/// Live verification: static checks + actually spawns the plugin, performs the `plugin.manifest`
/// handshake and validates every advertised node against the namespace contract.
pub async fn verify_plugin_dir_live(dir: &Path) -> PluginVerifyReport {
    let mut report = verify_plugin_dir(dir);
    if !report.ok {
        return report;
    }
    match StdioPluginProcess::spawn_from_dir(dir).await {
        Ok(proc) => {
            let count = proc.manifest.nodes.len();
            if count == 0 {
                report
                    .warnings
                    .push("插件握手成功，但没有声明任何节点".to_string());
            }
            report.node_count = Some(count);
            proc.shutdown().await;
        }
        Err(e) => {
            report.ok = false;
            report.errors.push(format!("插件进程握手失败：{}", e));
        }
    }
    report
}


// ============================================================================
// Runtime plugin manifest (returned by the `plugin.manifest` handshake)
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalPluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub namespace: Option<String>,
    pub group: String,
    pub description: String,
    pub permissions: Vec<String>,
    /// Normalized node specs registered into the core registry.
    pub nodes: Vec<NodeSpec>,
    /// Raw JSON node declarations (full UI metadata: fields, summary, glyph, fileImport, ...).
    pub raw_nodes: Vec<Value>,
    /// Custom wire types `{ id, slug, label, color }`.
    pub types: Vec<Value>,
    /// Declarative settings form `[{ id, label, type, editor, secret, default }]`.
    pub settings: Vec<Value>,
    /// Connectivity probes `[{ id, label }]`.
    pub probes: Vec<Value>,
    /// Custom trigger driver kinds implemented by this plugin.
    pub triggers: Vec<String>,
}

/// Converts a raw plugin node declaration into a core `NodeSpec` (UI metadata hydrated via catalog rules).
pub fn normalize_plugin_node(raw: &Value, plugin_id: &str, group: &str) -> Result<NodeSpec, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "插件节点声明必须是 JSON 对象".to_string())?;
    let id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "插件节点缺少 id".to_string())?
        .to_string();
    let mut stripped = obj.clone();
    for k in ["fields", "audit", "trigger", "script", "summary", "fileImport", "steps", "group"] {
        stripped.remove(k);
    }
    let mut spec: NodeSpec = serde_json::from_value(Value::Object(stripped))
        .map_err(|e| format!("插件节点 {} 声明无效：{}", id, e))?;
    if spec.execution_requirements.iter().any(|r| r.capability.trim().is_empty()) {
        return Err(format!("插件节点 {id} 声明了空的执行能力"));
    }
    if spec.label.trim().is_empty() {
        spec.label = id.clone();
    }
    let mut tmp = CoreRegistry::new();
    tmp.specs.insert(id.clone(), spec);
    let mut entry = obj.clone();
    entry.insert("pluginId".into(), json!(plugin_id));
    let mut reg_map = Map::new();
    reg_map.insert(id.clone(), Value::Object(entry));
    tmp.hydrate_metadata_from_catalog(&json!({ "registry": reg_map }));
    let mut spec = tmp
        .specs
        .remove(&id)
        .ok_or_else(|| "插件节点规范化失败".to_string())?;
    if spec.group.is_none() {
        spec.group = Some(group.to_string());
    }
    if spec.style.is_none() {
        spec.style = Some(if spec.trigger { "trigger" } else { "agent" }.to_string());
    }
    spec.plugin_id = Some(plugin_id.to_string());
    Ok(spec)
}

fn parse_runtime_manifest(raw: &Value) -> Result<ExternalPluginManifest, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "外部插件 manifest 必须是 JSON 对象".to_string())?;
    let s = |k: &str| obj.get(k).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let arr = |k: &str| obj.get(k).and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let id = s("id");
    if id.is_empty() {
        return Err("外部插件 manifest 缺少 id".to_string());
    }
    let name = if s("name").is_empty() { id.clone() } else { s("name") };
    let group = if s("group").is_empty() {
        format!("插件 · {}", name)
    } else {
        s("group")
    };
    let raw_nodes = arr("nodes");
    let mut nodes = Vec::new();
    for rn in &raw_nodes {
        nodes.push(normalize_plugin_node(rn, &id, &group)?);
    }
    let triggers: Vec<String> = match obj.get("triggers") {
        Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(|x| x.to_string())).collect(),
        Some(Value::Object(m)) => m.keys().cloned().collect(),
        _ => Vec::new(),
    };
    Ok(ExternalPluginManifest {
        id,
        name,
        version: if s("version").is_empty() { "0.0.0".into() } else { s("version") },
        namespace: obj
            .get("namespace")
            .and_then(|v| v.as_str())
            .filter(|x| !x.trim().is_empty())
            .map(|x| x.to_string()),
        group,
        description: s("description"),
        permissions: arr("permissions")
            .iter()
            .filter_map(|v| v.as_str().map(|x| x.to_string()))
            .collect(),
        nodes,
        raw_nodes,
        types: arr("types"),
        settings: arr("settings"),
        probes: arr("probes"),
        triggers,
    })
}

// ============================================================================
// Bidirectional JSON-RPC 2.0 transport
// ============================================================================

/// Each plugin owns a distinct worker namespace.
pub fn worker_capability(plugin_id: &str) -> String {
    format!("web:{plugin_id}")
}

/// Live notification streamed by the plugin during `plugin.execute`.
#[derive(Debug, Clone)]
pub enum ExecNotification {
    Log { message: String, level: String },
    Step { step_id: String, phase: String, detail: Option<String> },
    Trace(Value),
}

/// Host-side capability scope for a single plugin node execution.
#[derive(Clone)]
pub struct ExecServices {
    pub workspace: Option<PathBuf>,
    pub imported_files: Vec<PathBuf>,
    pub demo: bool,
    pub env_allowlist: Vec<String>,
    pub artifact_group: String,
    pub cancel: CancelToken,
    worker_service: Option<crate::engine::ExecutionService>,
    notif: mpsc::UnboundedSender<ExecNotification>,
}

/// Callbacks wired from a plugin trigger driver into the core trigger scheduler.
#[derive(Clone)]
pub struct TriggerSinks {
    pub fire: Arc<dyn Fn(Value) + Send + Sync>,
    pub status: Arc<dyn Fn(Value) + Send + Sync>,
    pub log: Arc<dyn Fn(String, String) + Send + Sync>,
}

type PendingMap = HashMap<u64, oneshot::Sender<Result<Value, String>>>;

pub(super) struct PluginShared {
    pub(super) label: std::sync::RwLock<String>,
    pub(super) stdin: Mutex<ChildStdin>,
    pub(super) child: std::sync::Mutex<Option<Child>>,
    pub(super) pending: std::sync::Mutex<PendingMap>,
    pub(super) execs: std::sync::Mutex<HashMap<String, ExecServices>>,
    pub(super) watches: std::sync::Mutex<HashMap<String, TriggerSinks>>,
    pub(super) permissions: std::sync::RwLock<HashSet<String>>,
    pub(super) alive: AtomicBool,
    pub(super) next_id: AtomicU64,
    pub(super) stderr_tail: std::sync::Mutex<VecDeque<String>>,
}

impl PluginShared {
    fn kill_child_sync(&self) {
        if let Ok(mut g) = self.child.lock() {
            if let Some(mut c) = g.take() {
                let _ = c.start_kill();
            }
        }
    }

    pub(super) fn has_perm(&self, p: &str) -> bool {
        self.permissions.read().map(|g| g.contains(p)).unwrap_or(false)
    }

    fn stderr_hint(&self) -> String {
        let g = self.stderr_tail.lock().map(|g| g.iter().cloned().collect::<Vec<_>>()).unwrap_or_default();
        let joined = g.join("\n");
        if joined.trim().is_empty() {
            String::new()
        } else {
            format!("：{}", joined.chars().rev().take(600).collect::<String>().chars().rev().collect::<String>())
        }
    }

    async fn write_message(&self, msg: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(msg).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut g = self.stdin.lock().await;
        g.write_all(line.as_bytes())
            .await
            .map_err(|e| format!("向插件发送消息失败：{}", e))?;
        g.flush().await.map_err(|e| format!("刷新插件 stdin 失败：{}", e))
    }

    async fn notify(&self, method: &str, params: Value) {
        let _ = self
            .write_message(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
            .await;
    }

    async fn request(&self, method: &str, params: Value, timeout: Option<Duration>) -> Result<Value, String> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(format!("外部插件进程已退出{}", self.stderr_hint()));
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if let Err(e) = self
            .write_message(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await
        {
            self.pending.lock().unwrap().remove(&id);
            return Err(e);
        }
        let res = match timeout {
            Some(d) => match tokio::time::timeout(d, rx).await {
                Ok(r) => r,
                Err(_) => {
                    self.pending.lock().unwrap().remove(&id);
                    return Err(format!("外部插件调用 {} 超时 ({} ms)", method, d.as_millis()));
                }
            },
            None => rx.await,
        };
        res.unwrap_or_else(|_| Err(format!("外部插件进程已提前退出{}", self.stderr_hint())))
    }

    fn fail_all_pending(&self) {
        let hint = self.stderr_hint();
        let drained: Vec<_> = self.pending.lock().unwrap().drain().collect();
        for (_, tx) in drained {
            let _ = tx.send(Err(format!("外部插件进程已提前退出{}", hint)));
        }
    }

    fn handle_notification(&self, method: &str, params: &Value) {
        let exec_id = params.get("execId").and_then(|v| v.as_str()).unwrap_or("");
        let watch_id = params.get("watchId").and_then(|v| v.as_str()).unwrap_or("");
        let s = |k: &str| params.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        match method {
            "log" | "step" | "trace" => {
                let svc = self.execs.lock().unwrap().get(exec_id).cloned();
                if let Some(svc) = svc {
                    let n = match method {
                        "log" => ExecNotification::Log {
                            message: s("message"),
                            level: if s("level").is_empty() { "info".into() } else { s("level") },
                        },
                        "step" => ExecNotification::Step {
                            step_id: s("stepId"),
                            phase: s("phase"),
                            detail: params.get("detail").and_then(|v| v.as_str()).map(|x| x.to_string()),
                        },
                        _ => ExecNotification::Trace(params.get("entry").cloned().unwrap_or(Value::Null)),
                    };
                    let _ = svc.notif.send(n);
                }
            }
            "trigger.fire" | "trigger.status" | "trigger.log" => {
                let sinks = self.watches.lock().unwrap().get(watch_id).cloned();
                if let Some(sinks) = sinks {
                    match method {
                        "trigger.fire" => (sinks.fire)(params.get("payload").cloned().unwrap_or_else(|| json!({}))),
                        "trigger.status" => (sinks.status)(params.get("patch").cloned().unwrap_or_else(|| json!({}))),
                        _ => (sinks.log)(s("message"), if s("level").is_empty() { "info".into() } else { s("level") }),
                    }
                }
            }
            _ => {}
        }
    }
}

fn spawn_reader(shared: Arc<PluginShared>, stdout: ChildStdout) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let method = msg.get("method").and_then(|v| v.as_str()).map(|s| s.to_string());
            let id = msg.get("id").cloned();
            match (method, id) {
                (Some(m), Some(id)) if !id.is_null() => {
                    // Plugin -> host service request
                    let sh = Arc::clone(&shared);
                    let params = msg.get("params").cloned().unwrap_or(Value::Null);
                    tokio::spawn(async move {
                        let res = serve_host_request(&sh, &m, &params).await;
                        let reply = match res {
                            Ok(v) => json!({ "jsonrpc": "2.0", "id": id, "result": v }),
                            Err(e) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": e } }),
                        };
                        let _ = sh.write_message(&reply).await;
                    });
                }
                (Some(m), _) => {
                    let params = msg.get("params").cloned().unwrap_or(Value::Null);
                    shared.handle_notification(&m, &params);
                }
                (None, Some(id)) => {
                    let Some(num) = id.as_u64() else { continue };
                    let tx = shared.pending.lock().unwrap().remove(&num);
                    if let Some(tx) = tx {
                        if let Some(err) = msg.get("error").filter(|v| !v.is_null()) {
                            let m = err
                                .get("message")
                                .and_then(|v| v.as_str())
                                .unwrap_or("外部插件返回未知错误")
                                .to_string();
                            let _ = tx.send(Err(m));
                        } else {
                            let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                        }
                    }
                }
                _ => {}
            }
        }
        shared.alive.store(false, Ordering::SeqCst);
        shared.fail_all_pending();
    });
}

fn spawn_stderr_collector(shared: Arc<PluginShared>, stderr: ChildStderr) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if let Ok(mut g) = shared.stderr_tail.lock() {
                        g.push_back(line.trim_end().to_string());
                        while g.len() > 20 {
                            g.pop_front();
                        }
                    }
                }
            }
        }
    });
}


// ============================================================================
// Plugin process handle
// ============================================================================

pub struct StdioPluginProcess {
    pub manifest: ExternalPluginManifest,
    root: Option<PathBuf>,
    pub permissions: HashSet<String>,
    timeout_ms: u64,
    shared: Arc<PluginShared>,
    plugin_config: std::sync::RwLock<Map<String, Value>>,
}

impl Drop for StdioPluginProcess {
    fn drop(&mut self) {
        self.shared.kill_child_sync();
    }
}

impl StdioPluginProcess {
    /// Loads `manifest.json` v2 from `plugin_dir`, validates contract & security, and spawns the plugin process.
    pub async fn spawn_from_dir(plugin_dir: &Path) -> Result<Arc<Self>, String> {
        let report = verify_plugin_dir(plugin_dir);
        if !report.ok {
            return Err(format!("插件校验失败：{}", report.errors.join("；")));
        }
        let mf = report.manifest.ok_or_else(|| "插件 manifest 缺失".to_string())?;
        let launch = resolve_plugin_launch(plugin_dir, &mf)?;
        Self::spawn(launch).await
    }

    /// Spawns a plugin subprocess (any language) with a scrubbed environment and performs the
    /// `plugin.manifest` handshake, enforcing namespace isolation.
    pub async fn spawn(launch: ExternalPluginLaunch) -> Result<Arc<Self>, String> {
        let host_env: HashMap<String, String> = std::env::vars().collect();
        let mut safe_env = filter_child_env(&host_env, &launch.env_allowlist);
        safe_env.insert("BP_STUDIO_PLUGIN_PROTOCOL".into(), "1".into());

        let mut cmd = Command::new(&launch.command);
        cmd.args(&launch.args)
            .env_clear()
            .envs(&safe_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(dir) = &launch.cwd {
            cmd.current_dir(dir);
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动外部插件进程「{}」：{}", launch.command, e))?;
        let stdin = child.stdin.take().ok_or_else(|| "无法打开外部插件标准输入".to_string())?;
        let stdout = child.stdout.take().ok_or_else(|| "无法打开外部插件标准输出".to_string())?;
        let stderr = child.stderr.take();

        let declared: HashSet<String> = launch
            .permissions
            .iter()
            .filter(|p| PLUGIN_PERMISSIONS.contains(&p.as_str()))
            .cloned()
            .collect();
        let shared = Arc::new(PluginShared {
            label: std::sync::RwLock::new(launch.plugin_id.clone().unwrap_or_else(|| launch.command.clone())),
            stdin: Mutex::new(stdin),
            child: std::sync::Mutex::new(Some(child)),
            pending: std::sync::Mutex::new(HashMap::new()),
            execs: std::sync::Mutex::new(HashMap::new()),
            watches: std::sync::Mutex::new(HashMap::new()),
            permissions: std::sync::RwLock::new(declared.clone()),
            alive: AtomicBool::new(true),
            next_id: AtomicU64::new(1),
            stderr_tail: std::sync::Mutex::new(VecDeque::new()),
        });
        struct SpawnKillGuard(Option<Arc<PluginShared>>);
        impl Drop for SpawnKillGuard {
            fn drop(&mut self) {
                if let Some(shared) = self.0.take() {
                    shared.kill_child_sync();
                }
            }
        }
        let mut kill_guard = SpawnKillGuard(Some(Arc::clone(&shared)));
        spawn_reader(Arc::clone(&shared), stdout);
        if let Some(se) = stderr {
            spawn_stderr_collector(Arc::clone(&shared), se);
        }

        let timeout_ms = launch.timeout_ms.clamp(500, 300_000);
        let raw_manifest = shared
            .request(
                "plugin.manifest",
                json!({ "sdkVersion": SDK_VERSION, "engineVersion": ENGINE_VERSION, "protocol": 1 }),
                Some(Duration::from_millis(timeout_ms)),
            )
            .await?;
        let manifest = parse_runtime_manifest(&raw_manifest)?;
        if let Some(ref pid) = launch.plugin_id {
            if &manifest.id != pid {
                return Err(format!("外部插件握手 id「{}」与 manifest.json 声明的「{}」不一致", manifest.id, pid));
            }
        }

        let effective_ns = launch
            .expected_namespace
            .clone()
            .or_else(|| manifest.namespace.clone())
            .unwrap_or_default();
        if !effective_ns.is_empty() && is_reserved_namespace(&effective_ns) {
            return Err(format!("外部插件命名空间「{}」占用了核心保留前缀", effective_ns));
        }
        if let Err(errs) = validate_plugin_node_specs(&manifest.nodes, &effective_ns) {
            return Err(errs.join("；"));
        }
        for t in &manifest.types {
            if let Some(tid) = t.get("id").and_then(|v| v.as_str()) {
                if !effective_ns.is_empty() && !tid.starts_with(&format!("{}.", effective_ns)) {
                    return Err(format!("外部插件类型「{}」必须以命名空间「{}.」为前缀", tid, effective_ns));
                }
            }
        }

        // Effective permissions: the validated disk manifest is authoritative. Programmatic launches
        // without a disk manifest (tests / embedding) fall back to the handshake declaration.
        let mut perm_set = if launch.plugin_id.is_some() || !declared.is_empty() {
            declared
        } else {
            manifest
                .permissions
                .iter()
                .filter(|p| PLUGIN_PERMISSIONS.contains(&p.as_str()))
                .cloned()
                .collect()
        };
        perm_set.retain(|p| PLUGIN_PERMISSIONS.contains(&p.as_str()));
        *shared.permissions.write().unwrap() = perm_set.clone();
        *shared.label.write().unwrap() = manifest.name.clone();

        let mut manifest = manifest;
        for spec in &mut manifest.nodes {
            spec.plugin_id = Some(manifest.id.clone());
            if !perm_set.contains("ui") || !perm_set.contains("fs") {
                spec.web_preview = None;
            }
            if spec.audit_tier.is_none() {
                spec.audit_tier = Some(
                    if perm_set.contains("exec") || perm_set.contains("fs") || perm_set.contains("network") {
                        "side-effect".to_string()
                    } else if perm_set.contains("ai") {
                        "cost".to_string()
                    } else {
                        "unknown".to_string()
                    },
                );
            }
        }

        let own = worker_capability(&manifest.id);
        for req in manifest.nodes.iter().flat_map(|n| &n.execution_requirements) {
            if req.capability.starts_with("web:") && (req.capability != own || !perm_set.contains("ui")) {
                return Err(format!("插件 {} 仅可通过 ui 权限声明自身的 {own}", manifest.id));
            }
        }
        let defaults = settings_defaults(&manifest.settings);
        kill_guard.0 = None;
        Ok(Arc::new(Self {
            manifest,
            root: launch.cwd,
            permissions: perm_set,
            timeout_ms,
            shared,
            plugin_config: std::sync::RwLock::new(defaults),
        }))
    }

    /// Only the two packaged entry points of an enabled UI extension are readable.
    pub async fn web_bundle(&self, entry: &str) -> Result<String, String> {
        if !self.has_permission("ui") || !matches!(entry, "preview" | "worker") {
            return Err("插件界面入口未授权".into());
        }
        let root = self.root.as_ref().ok_or("插件目录缺失")?;
        let file = root.join("web-dist").join(format!("{entry}.js"));
        let real = tokio::fs::canonicalize(&file).await.map_err(|_| format!("插件 {} 未安装 {entry} 模块", self.manifest.id))?;
        if real != file || !real.starts_with(root) {
            return Err("插件界面入口路径无效".into());
        }
        tokio::fs::read_to_string(real).await.map_err(|e| e.to_string())
    }

    pub fn has_permission(&self, perm: &str) -> bool {
        self.permissions.contains(perm)
    }

    pub fn is_alive(&self) -> bool {
        self.shared.alive.load(Ordering::SeqCst)
    }

    /// Updates the saved plugin configuration (merged over declared `settings` defaults).
    pub fn set_plugin_config(&self, saved: &Map<String, Value>) {
        let mut cfg = settings_defaults(&self.manifest.settings);
        for (k, v) in saved {
            cfg.insert(k.clone(), v.clone());
        }
        *self.plugin_config.write().unwrap() = cfg;
    }

    pub fn plugin_config(&self) -> Map<String, Value> {
        self.plugin_config.read().unwrap().clone()
    }

    /// Raw request (bounded by the handshake timeout).
    pub async fn rpc_call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.shared
            .request(method, params, Some(Duration::from_millis(self.timeout_ms)))
            .await
    }

    /// Optional read-only / bindable subgraph inspection (`plugin.inspect`).
    pub async fn inspect_node(&self, type_id: &str, config: &Value) -> Result<Value, String> {
        self.rpc_call("plugin.inspect", json!({ "typeId": type_id, "config": config })).await
    }

    /// Connectivity test probe (`plugin.probe`). Saved plugin config is merged over `settings` overrides.
    pub async fn run_probe(&self, probe_id: &str, settings: &Value) -> Result<Value, String> {
        let mut cfg = self.plugin_config();
        if let Some(o) = settings.as_object() {
            for (k, v) in o {
                cfg.insert(k.clone(), v.clone());
            }
        }
        self.rpc_call("plugin.probe", json!({ "probeId": probe_id, "settings": cfg })).await
    }

    /// Asks the plugin whether a dropped JSON file should become one of its nodes (`fileImport.matchJson`).
    pub async fn match_json_file(&self, type_id: &str, filename: &str, json_value: &Value) -> Option<Value> {
        let res = self
            .rpc_call(
                "plugin.matchFile",
                json!({ "typeId": type_id, "filename": filename, "json": json_value }),
            )
            .await
            .ok()?;
        if res.is_null() {
            None
        } else {
            Some(res)
        }
    }

    /// A review is bound to the originating watch, never a plugin named by the Agent.
    pub(crate) async fn trigger_review(
        &self,
        watch_id: &str,
        payload: &Value,
        req: &crate::engine::PauseRequest,
    ) -> Result<crate::engine::ResumeDecision, String> {
        if !req.allow_trigger_reply || !self.has_permission("review")
            || !self.shared.watches.lock().unwrap().contains_key(watch_id) {
            return Err("当前监听未授权交互核查".into());
        }
        struct Close(Arc<PluginShared>, String);
        impl Drop for Close {
            fn drop(&mut self) {
                let shared = self.0.clone();
                let pause = self.1.clone();
                tokio::spawn(async move {
                    shared.notify("plugin.reviewClose", json!({"pauseId":pause})).await;
                });
            }
        }
        let _close = Close(self.shared.clone(), req.pause_id.clone());
        let result = self.shared.request(
            "plugin.triggerReview",
            json!({"watchId":watch_id, "payload":payload, "request":req}),
            Some(Duration::from_secs(620)),
        ).await?;
        if !self.shared.watches.lock().unwrap().contains_key(watch_id) {
            return Ok(crate::engine::ResumeDecision {
                pause_id: req.pause_id.clone(),
                action: "reject".into(),
                ..Default::default()
            });
        }
        let mut decision: crate::engine::ResumeDecision =
            serde_json::from_value(result).map_err(|_| "核查答复格式无效")?;
        if decision.pause_id != req.pause_id || !matches!(decision.action.as_str(),"resume" | "reject") {
            return Err("核查答复不匹配".into());
        }
        decision.step_over = false;
        if !req.editable { decision.override_value = None; }
        Ok(decision)
    }

    /// Starts a plugin-implemented custom trigger driver.
    #[allow(clippy::too_many_arguments)]
    pub async fn start_trigger(
        &self,
        watch_id: &str,
        kind: &str,
        node_id: &str,
        type_id: &str,
        label: &str,
        config: &Map<String, Value>,
        workspace: Option<&Path>,
        sinks: TriggerSinks,
    ) -> Result<(), String> {
        self.shared.watches.lock().unwrap().insert(watch_id.to_string(), sinks);
        let res = self
            .rpc_call(
                "plugin.triggerStart",
                json!({
                    "watchId": watch_id,
                    "kind": kind,
                    "nodeId": node_id,
                    "typeId": type_id,
                    "label": label,
                    "config": config,
                    "pluginConfig": self.plugin_config(),
                    "workspace": workspace.map(|p| p.to_string_lossy().to_string()),
                }),
            )
            .await;
        if res.is_err() {
            self.shared.watches.lock().unwrap().remove(watch_id);
        }
        res.map(|_| ())
    }

    pub async fn stop_trigger(&self, watch_id: &str) {
        self.shared.watches.lock().unwrap().remove(watch_id);
        self.shared
            .notify("plugin.triggerStop", json!({ "watchId": watch_id }))
            .await;
    }

    pub fn advertises_node(&self, type_id: &str) -> bool {
        self.manifest.nodes.iter().any(|n| n.id == type_id)
    }

    pub async fn shutdown(&self) {
        if self.is_alive() {
            let _ = self
                .shared
                .request("plugin.shutdown", json!({}), Some(Duration::from_millis(1500)))
                .await;
        }
        let child = self.shared.child.lock().ok().and_then(|mut g| g.take());
        if let Some(mut c) = child {
            let _ = tokio::time::timeout(Duration::from_millis(800), c.wait()).await;
            let _ = c.kill().await;
        }
    }

    /// Registers every validated node advertised by this external plugin directly into `CoreRegistry`.
    pub fn register_into(self: &Arc<Self>, registry: &mut CoreRegistry) {
        for t in &self.manifest.types {
            if let Some(tid) = t.get("id").and_then(|v| v.as_str()) {
                registry.register_type(tid);
            }
        }
        for spec in &self.manifest.nodes {
            let exec = Arc::new(ExternalPluginNodeExecutor {
                plugin: self.clone(),
                type_id: spec.id.clone(),
                is_pure: spec.mode == crate::types::NodeMode::Pure,
            });
            registry.register(spec.clone(), exec);
        }
    }

    /// Full UI catalog entries for this plugin (raw declarations + plugin provenance).
    pub fn catalog_entries(&self) -> Vec<(String, Value)> {
        self.manifest
            .raw_nodes
            .iter()
            .filter_map(|raw| {
                let mut obj = raw.as_object()?.clone();
                let id = obj.get("id")?.as_str()?.to_string();
                obj.insert("pluginId".into(), json!(self.manifest.id));
                obj.insert("pluginSource".into(), json!("external"));
                if let Some(spec) = self.manifest.nodes.iter().find(|n| n.id == id) {
                    if !obj.contains_key("audit") {
                        if let Some(ref t) = spec.audit_tier {
                            obj.insert("audit".into(), json!({ "tier": t, "label": spec.audit_label.clone().unwrap_or_else(|| t.clone()) }));
                        }
                    }
                    obj.entry("group".to_string()).or_insert_with(|| json!(self.manifest.group));
                    obj.entry("version".to_string()).or_insert_with(|| json!(spec.version));
                    obj.entry("mode".to_string()).or_insert_with(|| json!("action"));
                    obj.entry("inputs".to_string()).or_insert_with(|| json!([]));
                    obj.entry("outputs".to_string()).or_insert_with(|| json!([]));
                    obj.entry("fields".to_string()).or_insert_with(|| json!([]));
                    obj.entry("defaults".to_string()).or_insert_with(|| json!({}));
                }
                Some((id, Value::Object(obj)))
            })
            .collect()
    }

    /// Merges this plugin's nodes, wire types, category and provenance into a UI catalog value.
    pub fn merge_into_catalog(&self, catalog: &mut Value) {
        let entries = self.catalog_entries();
        if let Some(reg) = catalog.get_mut("registry").and_then(|v| v.as_object_mut()) {
            for (id, entry) in &entries {
                reg.insert(id.clone(), entry.clone());
            }
        }
        if let Some(wt) = catalog.get_mut("wireTypes").and_then(|v| v.as_object_mut()) {
            for t in &self.manifest.types {
                if let Some(tid) = t.get("id").and_then(|v| v.as_str()) {
                    let slug = t.get("slug").and_then(|v| v.as_str()).unwrap_or(tid);
                    let label = t.get("label").and_then(|v| v.as_str()).unwrap_or(tid);
                    let color = t.get("color").and_then(|v| v.as_str()).unwrap_or("#9aa4b2");
                    wt.insert(tid.to_string(), json!([slug, label, color]));
                }
            }
        }
        if !entries.is_empty() {
            let visible: Vec<Value> = entries
                .iter()
                .filter(|(_, e)| e.get("hidden").and_then(|v| v.as_bool()) != Some(true))
                .map(|(id, _)| json!(id))
                .collect();
            if let Some(cats) = catalog.get_mut("categories").and_then(|v| v.as_array_mut()) {
                cats.push(json!([self.manifest.group, visible]));
            }
        }
        if let Some(plugs) = catalog.get_mut("plugins").and_then(|v| v.as_array_mut()) {
            plugs.push(json!({
                "id": self.manifest.id,
                "name": self.manifest.name,
                "version": self.manifest.version,
                "source": "external",
                "namespace": self.manifest.namespace,
                "permissions": self.manifest.permissions,
            }));
        }
    }
}

fn settings_defaults(settings: &[Value]) -> Map<String, Value> {
    let mut m = Map::new();
    for f in settings {
        if let (Some(id), Some(d)) = (f.get("id").and_then(|v| v.as_str()), f.get("default")) {
            m.insert(id.to_string(), d.clone());
        }
    }
    m
}

fn artifact_group_for(doc_name: &str) -> String {
    let label: String = doc_name
        .chars()
        .map(|c| if ".<>:\"/\\|?*".contains(c) || c.is_control() { '_' } else { c })
        .take(40)
        .collect::<String>()
        .trim()
        .to_string();
    let label = if label.is_empty() { "蓝图".to_string() } else { label };
    let digest = crate::crypto::sha256_hex(doc_name);
    format!("{}-{}", label, &digest[..12])
}

struct ExternalPluginNodeExecutor {
    plugin: Arc<StdioPluginProcess>,
    type_id: String,
    is_pure: bool,
}

#[async_trait]
impl NodeExecutor for ExternalPluginNodeExecutor {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let mut inputs = Map::new();
        let port_ids: Vec<String> = ctx
            .indexed
            .ports
            .inputs
            .iter()
            .filter(|p| p.port_type != "Exec")
            .map(|p| p.id.clone())
            .collect();
        for pid in port_ids {
            if let Some(v) = ctx.read_input(&pid).await? {
                inputs.insert(pid, v);
            }
        }
        let fs_like = self.plugin.has_permission("fs") || self.plugin.has_permission("exec");
        let workspace_val = if fs_like {
            ctx.workspace_path()
                .map(|p| Value::String(p.to_string_lossy().to_string()))
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let exec_id = Uuid::new_v4().to_string();
        let (tx, mut rx) = mpsc::unbounded_channel::<ExecNotification>();
        let cancel = ctx.cancel_token();
        self.plugin.shared.execs.lock().unwrap().insert(
            exec_id.clone(),
            ExecServices {
                workspace: ctx.workspace_path(),
                imported_files: ctx.imported_files().to_vec(),
                demo: ctx.is_demo(),
                env_allowlist: ctx.exec_env_allowlist().to_vec(),
                artifact_group: artifact_group_for(ctx.document_name()),
                cancel: cancel.clone(),
                worker_service: {
                    let key = worker_capability(&self.plugin.manifest.id);
                    ctx.indexed.spec.execution_requirements.iter()
                        .find(|r| r.capability == key && !(r.skip_in_demo && ctx.is_demo()))
                        .and_then(|_| ctx.registry_arc().services.get(&key).cloned())
                },
                notif: tx,
            },
        );
        let mut perms: Vec<&String> = self.plugin.permissions.iter().collect();
        perms.sort();
        let is_trigger = ctx.indexed.spec.trigger;
        let trigger_val = if is_trigger {
            ctx.trigger_payload()
                .map(|p| json!({ "nodeId": ctx.indexed.node.id, "payload": p }))
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let params = json!({
            "execId": exec_id,
            "typeId": self.type_id,
            "nodeId": ctx.indexed.node.id,
            "nodeName": ctx.indexed.node.name,
            "config": ctx.indexed.node.config,
            "custom": ctx.indexed.node.custom,
            "inputs": inputs,
            "workspace": workspace_val,
            "permissions": perms,
            "demo": ctx.is_demo(),
            "pluginConfig": self.plugin.plugin_config(),
            "runId": ctx.run_id(),
            "activationId": ctx.activation_id,
            "document": { "name": ctx.document_name(), "demo": ctx.is_demo() },
            "trigger": trigger_val,
        });

        let ws_before = if fs_like { ctx.snapshot_workspace() } else { None };
        let shared = Arc::clone(&self.plugin.shared);
        struct ExecGuard {
            shared: Arc<PluginShared>,
            exec_id: String,
            completed: bool,
        }
        impl Drop for ExecGuard {
            fn drop(&mut self) {
                if let Ok(mut g) = self.shared.execs.lock() {
                    g.remove(&self.exec_id);
                }
                if !self.completed {
                    if let Ok(handle) = tokio::runtime::Handle::try_current() {
                        let shared = Arc::clone(&self.shared);
                        let exec_id = self.exec_id.clone();
                        handle.spawn(async move {
                            shared.notify("plugin.cancel", json!({ "execId": exec_id })).await;
                        });
                    }
                }
            }
        }
        let mut exec_guard = ExecGuard {
            shared: Arc::clone(&shared),
            exec_id: exec_id.clone(),
            completed: false,
        };
        let fut = shared.request("plugin.execute", params, None);
        tokio::pin!(fut);
        let outcome: Result<Value, ExecError> = loop {
            tokio::select! {
                res = &mut fut => break res.map_err(ExecError::Runtime),
                Some(n) = rx.recv() => apply_exec_notification(ctx, n),
                _ = cancel.cancelled() => {
                    shared.notify("plugin.cancel", json!({ "execId": exec_id })).await;
                    break Err(ExecError::Cancelled);
                }
            }
        };
        exec_guard.completed = true;
        drop(exec_guard);
        while let Ok(n) = rx.try_recv() {
            apply_exec_notification(ctx, n);
        }
        ctx.emit_workspace_diff(ws_before);
        let res = outcome?;

        if let Some(logs) = res.get("logs").and_then(|v| v.as_array()) {
            for entry in logs {
                if let Some(s) = entry.as_str() {
                    ctx.log(s, "info");
                }
            }
        }
        if let Some(traces) = res.get("traces").and_then(|v| v.as_array()) {
            for t in traces.iter().take(40) {
                apply_exec_notification(ctx, ExecNotification::Trace(t.clone()));
            }
        }

        let outputs = res
            .get("outputs")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        for k in outputs.keys() {
            let declared = ctx
                .indexed
                .ports
                .outputs
                .iter()
                .any(|p| &p.id == k && p.port_type != "Exec");
            if !declared {
                return Err(ExecError::Runtime(format!("未声明的数据输出：{}", k)));
            }
        }
        let preview = if self.plugin.has_permission("ui") {
            res.get("preview").and_then(sanitize_output_preview)
        } else {
            None
        };
        if self.is_pure {
            return Ok(NodeOutcome::pure(outputs).with_preview(preview));
        }
        let next = res
            .get("next")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| Some("done".to_string()));
        Ok(NodeOutcome { outputs, next, preview })
    }
}

fn apply_exec_notification(ctx: &mut NodeContext<'_>, n: ExecNotification) {
    match n {
        ExecNotification::Log { message, level } => ctx.log(&message, &level),
        ExecNotification::Step { step_id, phase, detail } => match phase.as_str() {
            "running" => {
                ctx.begin_step(&step_id);
                if let Some(d) = detail {
                    ctx.set_step_detail(&step_id, d);
                }
            }
            "detail" => {
                if let Some(d) = detail {
                    ctx.set_step_detail(&step_id, d);
                }
            }
            "completed" => ctx.finish_step(&step_id, detail),
            _ => {}
        },
        ExecNotification::Trace(t) => {
            let kind = t.get("kind").and_then(|v| v.as_str()).unwrap_or("info");
            let title = t.get("title").and_then(|v| v.as_str()).unwrap_or("插件步骤");
            let status = t.get("status").and_then(|v| v.as_str());
            let summary = t.get("summary").and_then(|v| v.as_str());
            let detail = t.get("detail").or_else(|| t.get("text")).and_then(|v| v.as_str());
            ctx.trace(kind, title, status, summary, detail, t.get("data").cloned());
        }
    }
}

