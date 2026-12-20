use bp_core::live_tasks::summarize_blueprint_preview_with_source;
use bp_core::audit::{SOURCE_LENGTH, SOURCE_LIMIT};
use crate::state::NativeRunHandle;
use bp_core::engine::CoreRegistry;
use bp_core::live_tasks::{
    default_live_tasks_dir, is_localhost_origin, is_valid_task_id, now_epoch_ms,
    task_heartbeat, task_is_stale,
    task_file_base, DEFAULT_LIVE_SYNC_PORT, LIVE_TASK_HEARTBEAT_MS, LIVE_TASK_STALE_MS,
};
use bp_core::storage::atomic_write_string;
use bp_core::trigger_watch::{TriggerNodeStatus, TriggerWatchHandle, WatchStatusSnapshot};
use bp_core::types::BlueprintDoc;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

const MAX_LIVE_TASK_BODY_BYTES: usize = 128 * 1024;

pub fn configured_sync_port() -> Option<u16> {
    if let Ok(raw) = std::env::var("BP_STUDIO_SYNC_PORT") {
        let trimmed = raw.trim();
        if trimmed == "0" {
            return None;
        }
        if let Ok(port) = trimmed.parse::<u16>() {
            return if port > 0 { Some(port) } else { None };
        }
    }
    Some(DEFAULT_LIVE_SYNC_PORT)
}

fn clamp_text(raw: &str, max_len: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() > max_len {
        trimmed.chars().take(max_len).collect()
    } else {
        trimmed.to_string()
    }
}

fn value_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn is_hex_color(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(|b| b.is_ascii_hexdigit())
}

fn sanitize_preview(raw: Option<&Value>) -> Value {
    let Some(obj) = raw.and_then(|v| v.as_object()) else {
        return Value::Null;
    };
    let nodes: Vec<Value> = obj
        .get("nodes")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(64)
                .filter_map(|v| v.as_object())
                .map(|n| {
                    let mut m = Map::new();
                    m.insert("id".into(), Value::String(clamp_text(&value_str(n.get("id")), 80)));
                    m.insert(
                        "x".into(),
                        json!(n.get("x").and_then(|v| v.as_f64()).map(|f| f.round() as i64).unwrap_or(0)),
                    );
                    m.insert(
                        "y".into(),
                        json!(n.get("y").and_then(|v| v.as_f64()).map(|f| f.round() as i64).unwrap_or(0)),
                    );
                    let w = n
                        .get("w")
                        .and_then(|v| v.as_f64())
                        .map(|f| (f.round() as i64).clamp(20, 800))
                        .unwrap_or(200);
                    let h = n
                        .get("h")
                        .and_then(|v| v.as_f64())
                        .map(|f| (f.round() as i64).clamp(20, 800))
                        .unwrap_or(84);
                    m.insert("w".into(), json!(w));
                    m.insert("h".into(), json!(h));
                    let style = clamp_text(&value_str(n.get("style")), 32);
                    m.insert(
                        "style".into(),
                        Value::String(if style.is_empty() { "data".into() } else { style }),
                    );
                    if let Some(c) = n.get("color").and_then(|v| v.as_str()) {
                        if is_hex_color(c) {
                            m.insert("color".into(), Value::String(c.to_string()));
                        }
                    }
                    if let Some(tk) = n.get("triggerKind").and_then(|v| v.as_str()) {
                        let c = clamp_text(tk, 40);
                        if !c.is_empty() {
                            m.insert("triggerKind".into(), Value::String(c));
                        }
                    }
                    Value::Object(m)
                })
                .collect()
        })
        .unwrap_or_default();

    let edges: Vec<Value> = obj
        .get("edges")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(128)
                .filter_map(|v| v.as_object())
                .map(|e| {
                    json!({
                        "from": clamp_text(&value_str(e.get("from")), 80),
                        "to": clamp_text(&value_str(e.get("to")), 80),
                        "exec": e.get("exec").and_then(|v| v.as_bool()) == Some(true),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let mut sources = Map::new();
    for tier in ["side-effect", "cost", "gate", "unknown"] {
        if let Some(values) = obj.get("riskSources").and_then(|s| s.get(tier)).and_then(Value::as_array) {
            let paths: Vec<_> = values.iter().take(SOURCE_LIMIT + 1)
                .filter_map(Value::as_str)
                .map(|s| clamp_text(s, SOURCE_LENGTH))
                .filter(|s| !s.is_empty())
                .collect();
            sources.insert(tier.into(), json!(paths));
        }
    }
    let rc = obj.get("riskCounts").and_then(|v| v.as_object());
    let rc_val = |k: &str| {
        rc.and_then(|m| m.get(k))
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
    };
    let node_count = obj
        .get("nodeCount")
        .and_then(|v| v.as_u64())
        .unwrap_or(nodes.len() as u64);

    // A legacy or partial summary cannot establish that any node is pure.
    let complete = ["sideEffect", "cost", "gate", "pure", "unknown"].iter().all(|key| {
        rc.and_then(|m| m.get(*key)).and_then(Value::as_u64).is_some_and(|n| n <= node_count)
    });
    json!({
        "name": clamp_text(&value_str(obj.get("name")), 120),
        "locked": obj.get("locked").and_then(|v| v.as_bool()) == Some(true),
        "demo": obj.get("demo").and_then(|v| v.as_bool()) == Some(true),
        "nodeCount": node_count,
        "riskCounts": {
            "sideEffect": rc_val("sideEffect"),
            "cost": rc_val("cost"),
            "gate": rc_val("gate"),
            "pure": if complete { rc_val("pure") } else { 0 },
            "unknown": if complete { rc_val("unknown") } else { node_count },
        },
        "riskSources": sources,
        "nodes": nodes,
        "edges": edges,
    })
}

pub fn sanitize_live_task(raw: &Value, now: u64) -> Option<Value> {
    let obj = raw.as_object()?;
    let id = clamp_text(&value_str(obj.get("id")), 120);
    if !is_valid_task_id(&id) {
        return None;
    }
    let kind = obj.get("kind").and_then(|v| v.as_str())?;
    if !matches!(kind, "running" | "watching" | "scheduled") {
        return None;
    }
    let source = obj.get("source").and_then(|v| v.as_str())?;
    if !matches!(source, "desktop" | "cli" | "web") {
        return None;
    }
    let origin_id = clamp_text(&value_str(obj.get("originId")), 80);
    if origin_id.is_empty() {
        return None;
    }
    let started_at = obj.get("startedAt").and_then(|v| v.as_u64()).unwrap_or(now);
    let heartbeat_at = task_heartbeat(raw);
    let updated_at = obj.get("updatedAt").and_then(Value::as_u64).unwrap_or(heartbeat_at);
    let progress = obj
        .get("progress")
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite())
        .map(|f| (f.round() as i64).clamp(0, 100) as u64);
    let active_node_ids: Vec<Value> = obj
        .get("activeNodeIds")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(64)
                .map(|v| clamp_text(&value_str(Some(v)), 80))
                .filter(|s| !s.is_empty())
                .map(Value::String)
                .collect()
        })
        .unwrap_or_default();
    let pid = obj
        .get("pid")
        .and_then(|v| v.as_u64())
        .filter(|p| *p > 0 && *p <= u32::MAX as u64);
    let raw_name = clamp_text(&value_str(obj.get("name")), 120);
    let name = if raw_name.is_empty() {
        "未命名蓝图".to_string()
    } else {
        raw_name
    };
    let default_phase = if kind == "running" {
        "running"
    } else {
        "watching"
    };
    let raw_phase = clamp_text(&value_str(obj.get("phase")), 24);
    let phase = if raw_phase.is_empty() {
        default_phase.to_string()
    } else {
        raw_phase
    };
    let node_count = obj.get("nodeCount").and_then(|v| v.as_u64()).unwrap_or(0);

    let mut out = Map::new();
    out.insert("version".into(), json!(1));
    out.insert("id".into(), Value::String(id));
    out.insert("kind".into(), Value::String(kind.to_string()));
    out.insert("source".into(), Value::String(source.to_string()));
    out.insert("originId".into(), Value::String(origin_id));
    if let Some(p) = pid {
        out.insert("pid".into(), json!(p));
    }
    out.insert(
        "runId".into(),
        Value::String(clamp_text(&value_str(obj.get("runId")), 80)),
    );
    out.insert(
        "tabId".into(),
        Value::String(clamp_text(&value_str(obj.get("tabId")), 80)),
    );
    out.insert("name".into(), Value::String(name));
    out.insert(
        "file".into(),
        Value::String(clamp_text(&value_str(obj.get("file")), 500)),
    );
    out.insert(
        "workspace".into(),
        Value::String(clamp_text(&value_str(obj.get("workspace")), 500)),
    );
    out.insert(
        "summary".into(),
        Value::String(clamp_text(&value_str(obj.get("summary")), 160)),
    );
    out.insert(
        "statusText".into(),
        Value::String(clamp_text(&value_str(obj.get("statusText")), 240)),
    );
    out.insert(
        "metaRight".into(),
        Value::String(clamp_text(&value_str(obj.get("metaRight")), 80)),
    );
    out.insert("phase".into(), Value::String(phase));
    if let Some(prog) = progress {
        out.insert("progress".into(), json!(prog));
    }
    out.insert("nodeCount".into(), json!(node_count));
    out.insert(
        "locked".into(),
        Value::Bool(obj.get("locked").and_then(|v| v.as_bool()) == Some(true)),
    );
    out.insert("startedAt".into(), json!(started_at));
    out.insert("updatedAt".into(), json!(updated_at));
    out.insert("heartbeatAt".into(), json!(heartbeat_at));
    out.insert("preview".into(), sanitize_preview(obj.get("preview")));
    out.insert("activeNodeIds".into(), Value::Array(active_node_ids));
    out.insert(
        "canStop".into(),
        Value::Bool(obj.get("canStop").and_then(|v| v.as_bool()) != Some(false)),
    );
    Some(Value::Object(out))
}

struct RunSyncMeta {
    id: String,
    run_id: String,
    tab_id: String,
    name: String,
    file: String,
    workspace: String,
    summary: String,
    preview: Value,
    node_count: u64,
    locked: bool,
    runnable_total: usize,
    started_at: u64,
    completed_set: HashSet<String>,
    active_map: HashMap<String, String>,
    node_labels: HashMap<String, String>,
    status_text: String,
    phase: String,
    progress: u64,
    last_push_at: u64,
}

struct WatchSyncMeta {
    tab_id: String,
    name: String,
    file: String,
    workspace: String,
    locked: bool,
    preview: Value,
    node_count: u64,
    started_at: u64,
}

fn format_trigger_meta(
    list: &[&TriggerNodeStatus],
    default_idle: &str,
    plural_label: &str,
    verb: &str,
) -> String {
    let fires: u64 = list.iter().map(|t| t.fire_count).sum();
    let active: usize = list.iter().map(|t| t.active_count).sum();
    let pending: usize = list.iter().map(|t| t.pending_count).sum();
    if active > 0 || pending > 0 {
        let cap = if list.len() == 1 && list[0].max_concurrency > 1 {
            format!("/{}", list[0].max_concurrency)
        } else {
            String::new()
        };
        let pend = if pending > 0 {
            format!(" · 排队 {}", pending)
        } else {
            String::new()
        };
        return format!("并发 {}{}{}", active, cap, pend);
    }
    if fires > 0 {
        format!("{} {} 次", verb, fires)
    } else if list.len() > 1 {
        format!("{}{}", list.len(), plural_label)
    } else {
        default_idle.to_string()
    }
}

fn task_preview(doc: &BlueprintDoc, registry: &CoreRegistry, file: &str, workspace: &str) -> Value {
    let dir = if workspace.is_empty() {
        Path::new(file).parent().filter(|p| !p.as_os_str().is_empty())
    } else {
        Some(Path::new(workspace))
    };
    summarize_blueprint_preview_with_source(doc, &registry.specs, dir, Some(Path::new(file)))
}

pub struct NativeLiveSync {
    dir: PathBuf,
    origin_id: String,
    pid: u32,
    stale_ms: u64,
    heartbeat_ms: u64,
    owned_tasks: Mutex<HashMap<String, Value>>,
    run_meta: Mutex<HashMap<String, RunSyncMeta>>,
    watch_meta: Mutex<HashMap<String, WatchSyncMeta>>,
    last_heartbeat_at: Mutex<u64>,
    last_external_sig: Mutex<String>,
    disposed: AtomicBool,
    shutdown_tx: Mutex<Option<watch::Sender<bool>>>,
}

impl NativeLiveSync {
    pub fn new(dir: Option<PathBuf>) -> Self {
        Self::with_options(
            dir.unwrap_or_else(default_live_tasks_dir),
            Uuid::new_v4().to_string(),
            LIVE_TASK_STALE_MS,
            LIVE_TASK_HEARTBEAT_MS,
        )
    }

    pub fn with_options(dir: PathBuf, origin_id: String, stale_ms: u64, heartbeat_ms: u64) -> Self {
        Self {
            dir,
            origin_id,
            pid: std::process::id(),
            stale_ms,
            heartbeat_ms,
            owned_tasks: Mutex::new(HashMap::new()),
            run_meta: Mutex::new(HashMap::new()),
            watch_meta: Mutex::new(HashMap::new()),
            last_heartbeat_at: Mutex::new(0),
            last_external_sig: Mutex::new(String::new()),
            disposed: AtomicBool::new(false),
            shutdown_tx: Mutex::new(None),
        }
    }

    #[allow(dead_code)]
    pub fn origin_id(&self) -> &str {
        &self.origin_id
    }

    fn task_path(&self, id: &str) -> Option<PathBuf> {
        Some(self.dir.join(format!("{}.json", task_file_base(id)?)))
    }

    fn stop_path(&self, id: &str) -> Option<PathBuf> {
        Some(self.dir.join(format!("{}.stop", task_file_base(id)?)))
    }

    async fn write_entry(&self, entry: &Value) {
        let Some(id) = entry.get("id").and_then(|v| v.as_str()) else {
            return;
        };
        let Some(target) = self.task_path(id) else {
            return;
        };
        if let Ok(text) = serde_json::to_string(entry) {
            let _ = atomic_write_string(&target, &text, ".livetask-").await;
        }
    }

    pub async fn upsert(&self, raw: Value, own: bool) -> Option<Value> {
        let now = now_epoch_ms();
        let mut merged = raw.as_object().cloned().unwrap_or_default();
        merged
            .entry("source".to_string())
            .or_insert_with(|| Value::String("desktop".to_string()));
        merged
            .entry("originId".to_string())
            .or_insert_with(|| Value::String(self.origin_id.clone()));
        if own && self.pid > 0 {
            merged.insert("pid".to_string(), json!(self.pid));
        }
        merged.insert("updatedAt".to_string(), json!(now));
        merged.insert("heartbeatAt".to_string(), json!(now));

        let entry = sanitize_live_task(&Value::Object(merged), now)?;
        let mut owned = self.owned_tasks.lock().await;
        if self.disposed.load(Ordering::SeqCst) {
            return None;
        }
        if own {
            if let Some(id) = entry.get("id").and_then(|v| v.as_str()) {
                owned.insert(id.to_string(), entry.clone());
            }
        }
        self.write_entry(&entry).await;
        Some(entry)
    }

    pub async fn remove(&self, id: &str) -> bool {
        if !is_valid_task_id(id) {
            return false;
        }
        let mut owned = self.owned_tasks.lock().await;
        owned.remove(id);
        if let Some(tp) = self.task_path(id) {
            let _ = tokio::fs::remove_file(tp).await;
        }
        if let Some(sp) = self.stop_path(id) {
            let _ = tokio::fs::remove_file(sp).await;
        }
        true
    }

    pub async fn request_stop(&self, id: &str) -> bool {
        let Some(sp) = self.stop_path(id) else {
            return false;
        };
        let payload = json!({ "id": id, "requestedAt": now_epoch_ms() });
        let Ok(text) = serde_json::to_string(&payload) else {
            return false;
        };
        atomic_write_string(&sp, &text, ".livestop-").await.is_ok()
    }

    pub async fn consume_stop(&self, id: &str) -> bool {
        let Some(sp) = self.stop_path(id) else {
            return false;
        };
        if tokio::fs::metadata(&sp).await.is_ok() {
            let _ = tokio::fs::remove_file(&sp).await;
            return true;
        }
        false
    }

    pub async fn list(&self, exclude_origin_id: Option<&str>, include_all: bool) -> Vec<Value> {
        let now = now_epoch_ms();
        let Ok(mut entries) = tokio::fs::read_dir(&self.dir).await else {
            return Vec::new();
        };
        let mut items: Vec<Value> = Vec::new();
        while let Ok(Some(de)) = entries.next_entry().await {
            let name = de.file_name().to_string_lossy().into_owned();
            if !name.ends_with(".json") || name.starts_with('.') {
                continue;
            }
            let full = de.path();
            let Ok(raw_text) = tokio::fs::read_to_string(&full).await else {
                continue;
            };
            let Ok(parsed) = serde_json::from_str::<Value>(&raw_text) else {
                continue;
            };
            let Some(entry) = sanitize_live_task(&parsed, now) else {
                let _ = tokio::fs::remove_file(&full).await;
                continue;
            };
            if task_is_stale(&entry, now, self.stale_ms) {
                let _ = tokio::fs::remove_file(&full).await;
                let stop_file = full.with_extension("stop");
                let _ = tokio::fs::remove_file(&stop_file).await;
                continue;
            }
            if !include_all {
                if let Some(ex) = exclude_origin_id {
                    if !ex.is_empty()
                        && entry.get("originId").and_then(|v| v.as_str()) == Some(ex)
                    {
                        continue;
                    }
                }
            }
            items.push(entry);
        }
        items.sort_by(|a, b| {
            let sa = a.get("startedAt").and_then(|v| v.as_u64()).unwrap_or(0);
            let sb = b.get("startedAt").and_then(|v| v.as_u64()).unwrap_or(0);
            sb.cmp(&sa)
        });
        items
    }

    pub async fn poll_stops_for_origin(&self, target_origin_id: &str) -> Vec<String> {
        let all = self.list(None, true).await;
        let mut stopped = Vec::new();
        for entry in all {
            if entry.get("originId").and_then(|v| v.as_str()) != Some(target_origin_id) {
                continue;
            }
            if let Some(id) = entry.get("id").and_then(|v| v.as_str()) {
                if self.consume_stop(id).await {
                    stopped.push(id.to_string());
                }
            }
        }
        stopped
    }

    pub async fn list_external(&self) -> Vec<Value> {
        self.list(Some(&self.origin_id), false).await
    }

    pub async fn refresh_external(&self, app: Option<&AppHandle>) -> Vec<Value> {
        if self.disposed.load(Ordering::SeqCst) {
            return Vec::new();
        }
        let list = self.list_external().await;
        let sig = list
            .iter()
            .map(|item| {
                let active = item
                    .get("activeNodeIds")
                    .and_then(|v| v.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str())
                            .collect::<Vec<_>>()
                            .join(",")
                    })
                    .unwrap_or_default();
                format!(
                    "{}|{}|{}|{}|{}|{}|{}",
                    item.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                    item.get("kind").and_then(|v| v.as_str()).unwrap_or(""),
                    item.get("phase").and_then(|v| v.as_str()).unwrap_or(""),
                    item.get("statusText").and_then(|v| v.as_str()).unwrap_or(""),
                    item.get("metaRight").and_then(|v| v.as_str()).unwrap_or(""),
                    item.get("progress")
                        .and_then(|v| v.as_u64())
                        .map(|n| n.to_string())
                        .unwrap_or_default(),
                    active,
                )
            })
            .collect::<Vec<_>>()
            .join(";");

        let changed = {
            let mut prev = self.last_external_sig.lock().await;
            if *prev != sig {
                *prev = sig;
                true
            } else {
                false
            }
        };
        if changed {
            if let Some(handle) = app {
                let _ = handle.emit("blueprint:live-tasks", Value::Array(list.clone()));
            }
        }
        list
    }

    async fn tick_owned(
        &self,
        app: &AppHandle,
        native_runs: &Arc<Mutex<HashMap<String, NativeRunHandle>>>,
        native_watchers: &Arc<Mutex<HashMap<String, Arc<TriggerWatchHandle>>>>,
    ) {
        if self.disposed.load(Ordering::SeqCst) {
            return;
        }
        let snapshot: Vec<(String, Value)> = {
            let g = self.owned_tasks.lock().await;
            if g.is_empty() {
                return;
            }
            g.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
        };
        let now = now_epoch_ms();
        let should_hb = {
            let last = *self.last_heartbeat_at.lock().await;
            now.saturating_sub(last) >= self.heartbeat_ms.max(500)
        };
        for (id, entry) in snapshot {
            if self.consume_stop(&id).await {
                let kind = entry.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                if kind == "running" {
                    if let Some(run_id) = entry
                        .get("runId")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        let cancel_tok = {
                            let runs = native_runs.lock().await;
                            runs.get(run_id).map(|h| h.cancel.clone())
                        };
                        if let Some(tok) = cancel_tok {
                            tok.cancel();
                        }
                    }
                } else if matches!(kind, "watching" | "scheduled") {
                    if let Some(tab_id) = entry
                        .get("tabId")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                    {
                        let watcher = {
                            let mut wg = native_watchers.lock().await;
                            wg.remove(tab_id)
                        };
                        if let Some(w) = watcher {
                            if let Some(st) = app.try_state::<crate::state::AppState>() {
                                let mut cur = st.native_watcher_count.load(Ordering::SeqCst);
                                while cur > 0 {
                                    match st.native_watcher_count.compare_exchange_weak(
                                        cur,
                                        cur - 1,
                                        Ordering::SeqCst,
                                        Ordering::SeqCst,
                                    ) {
                                        Ok(_) => break,
                                        Err(next) => cur = next,
                                    }
                                }
                            }
                            w.stop().await;
                            self.publish_watch_stopped(tab_id).await;
                        }
                    }
                }
                continue;
            }
            if should_hb {
                // Refresh the current record under the same lock as removal.
                let mut owned = self.owned_tasks.lock().await;
                if let Some(current) = owned.get_mut(&id) {
                    current["heartbeatAt"] = json!(now_epoch_ms());
                    self.write_entry(current).await;
                }
            }
        }
        if should_hb {
            *self.last_heartbeat_at.lock().await = now;
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn publish_run_start(
        &self,
        run_id: &str,
        tab_id: &str,
        doc: &BlueprintDoc,
        registry: &CoreRegistry,
        file: &str,
        workspace: &str,
        summary: &str,
    ) {
        if self.disposed.load(Ordering::SeqCst) || run_id.is_empty() {
            return;
        }
        let preview = task_preview(doc, registry, file, workspace);
        let node_count = preview
            .get("nodeCount")
            .and_then(|v| v.as_u64())
            .unwrap_or(doc.nodes.len() as u64);
        let runnable_total = doc
            .nodes
            .iter()
            .filter(|n| {
                !registry
                    .specs
                    .get(&n.type_id)
                    .map(|s| s.entry)
                    .unwrap_or(false)
            })
            .count()
            .max(1);
        let mut node_labels = HashMap::new();
        for n in &doc.nodes {
            let lbl = n
                .name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| registry.specs.get(&n.type_id).map(|s| s.label.as_str()))
                .unwrap_or(&n.id);
            node_labels.insert(n.id.clone(), lbl.to_string());
        }
        let name = if !doc.name.trim().is_empty() {
            doc.name.clone()
        } else if !file.is_empty() {
            bp_core::strip_blueprint_ext(
                file.rsplit(['/', '\\'])
                    .next()
                    .unwrap_or("未命名蓝图"),
            )
            .to_string()
        } else {
            "未命名蓝图".to_string()
        };
        let status_text = if !summary.is_empty() {
            format!("执行中 · {}", summary)
        } else {
            "正在执行…".to_string()
        };
        let started_at = now_epoch_ms();
        let task_id = format!("run:{}", run_id);
        let payload = json!({
            "id": task_id,
            "kind": "running",
            "runId": run_id,
            "tabId": tab_id,
            "name": name,
            "file": file,
            "workspace": workspace,
            "summary": summary,
            "statusText": status_text,
            "phase": "running",
            "progress": 8,
            "nodeCount": node_count,
            "locked": doc.locked == Some(true),
            "startedAt": started_at,
            "preview": preview,
            "activeNodeIds": [],
        });

        let meta = RunSyncMeta {
            id: task_id,
            run_id: run_id.to_string(),
            tab_id: tab_id.to_string(),
            name,
            file: file.to_string(),
            workspace: workspace.to_string(),
            summary: summary.to_string(),
            preview,
            node_count,
            locked: doc.locked == Some(true),
            runnable_total,
            started_at,
            completed_set: HashSet::new(),
            active_map: HashMap::new(),
            node_labels,
            status_text,
            phase: "running".to_string(),
            progress: 8,
            last_push_at: started_at,
        };
        let mut runs = self.run_meta.lock().await;
        runs.insert(run_id.to_string(), meta);
        let _ = self.upsert(payload, true).await;
    }

    pub async fn publish_run_event(&self, run_id: &str, message: &Value) {
        if self.disposed.load(Ordering::SeqCst) {
            return;
        }
        if message
            .get("callId")
            .and_then(|v| v.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false)
        {
            return;
        }
        let ev_type = message.get("type").and_then(|v| v.as_str()).unwrap_or("");
        // Keep progress writes ordered with publish_run_end.
        let mut guard = self.run_meta.lock().await;
        let maybe_payload = {
            let Some(meta) = guard.get_mut(run_id) else {
                return;
            };
            let mut force = false;
            let mut touched = false;
            if ev_type == "node"
                && message
                    .get("subgraphId")
                    .and_then(|v| v.as_str())
                    .map(|s| s.is_empty())
                    .unwrap_or(true)
            {
                let node_id = message
                    .get("nodeId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let label = meta
                    .node_labels
                    .get(node_id)
                    .cloned()
                    .unwrap_or_else(|| node_id.to_string());
                let phase = message
                    .pointer("/state/phase")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if phase == "completed" {
                    meta.completed_set.insert(node_id.to_string());
                    meta.active_map.remove(node_id);
                    force = true;
                } else if phase == "running" || phase == "paused" {
                    let active_idx = message
                        .pointer("/state/active")
                        .and_then(|v| v.as_i64())
                        .unwrap_or(-1);
                    let step_lbl = if active_idx >= 0 {
                        message
                            .pointer(&format!("/state/steps/{}/label", active_idx))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                    } else {
                        ""
                    };
                    let desc = if step_lbl.is_empty() {
                        label
                    } else {
                        format!("{} · {}", label, step_lbl)
                    };
                    meta.active_map.insert(node_id.to_string(), desc);
                } else if phase == "failed" {
                    meta.active_map.remove(node_id);
                    force = true;
                }
                if meta.phase != "paused" {
                    if let Some(first_active) = meta.active_map.values().next() {
                        meta.status_text = format!("执行中 · {}", first_active);
                    } else if !meta.summary.is_empty() {
                        meta.status_text = format!("执行中 · {}", meta.summary);
                    } else {
                        meta.status_text = "正在执行…".to_string();
                    }
                }
                let ratio = (meta.completed_set.len() as f64
                    + if meta.active_map.is_empty() { 0.0 } else { 0.35 })
                    / (meta.runnable_total as f64);
                meta.progress = ((ratio * 100.0).round() as i64).clamp(8, 96) as u64;
                touched = true;
            } else if ev_type == "paused" {
                meta.phase = "paused".to_string();
                let prefix = if message.get("reason").and_then(|v| v.as_str()) == Some("question") {
                    "等待回复提问 · "
                } else {
                    "等待人工核查 · "
                };
                let title = message.get("title").and_then(|v| v.as_str()).unwrap_or("");
                meta.status_text = format!("{}{}", prefix, title);
                force = true;
                touched = true;
            } else if ev_type == "resumed" {
                meta.phase = "running".to_string();
                if let Some(first_active) = meta.active_map.values().next() {
                    meta.status_text = format!("执行中 · {}", first_active);
                } else {
                    meta.status_text = "正在执行…".to_string();
                }
                force = true;
                touched = true;
            }

            if !touched {
                None
            } else {
                let now = now_epoch_ms();
                if !force && now.saturating_sub(meta.last_push_at) < 250 {
                    None
                } else {
                    meta.last_push_at = now;
                    let active_ids: Vec<Value> = meta
                        .active_map
                        .keys()
                        .cloned()
                        .map(Value::String)
                        .collect();
                    Some(json!({
                        "id": meta.id,
                        "kind": "running",
                        "runId": meta.run_id,
                        "tabId": meta.tab_id,
                        "name": meta.name,
                        "file": meta.file,
                        "workspace": meta.workspace,
                        "summary": meta.summary,
                        "statusText": meta.status_text,
                        "phase": meta.phase,
                        "progress": meta.progress,
                        "nodeCount": meta.node_count,
                        "locked": meta.locked,
                        "startedAt": meta.started_at,
                        "preview": meta.preview,
                        "activeNodeIds": active_ids,
                    }))
                }
            }
        };

        if let Some(payload) = maybe_payload {
            let _ = self.upsert(payload, true).await;
        }
    }

    pub async fn publish_run_end(&self, run_id: &str) {
        let id = {
            let mut g = self.run_meta.lock().await;
            g.remove(run_id)
                .map(|m| m.id)
                .unwrap_or_else(|| format!("run:{}", run_id))
        };
        let _ = self.remove(&id).await;
    }

    pub async fn publish_watch_start(
        &self,
        tab_id: &str,
        doc: &BlueprintDoc,
        registry: &CoreRegistry,
        file: &str,
        workspace: &str,
    ) {
        if tab_id.is_empty() || self.disposed.load(Ordering::SeqCst) {
            return;
        }
        let preview = task_preview(doc, registry, file, workspace);
        let node_count = preview
            .get("nodeCount")
            .and_then(|v| v.as_u64())
            .unwrap_or(doc.nodes.len() as u64);
        let name = if !doc.name.trim().is_empty() {
            doc.name.clone()
        } else if !file.is_empty() {
            bp_core::strip_blueprint_ext(
                file.rsplit(['/', '\\'])
                    .next()
                    .unwrap_or("未命名蓝图"),
            )
            .to_string()
        } else {
            "未命名蓝图".to_string()
        };
        let mut g = self.watch_meta.lock().await;
        g.insert(
            tab_id.to_string(),
            WatchSyncMeta {
                tab_id: tab_id.to_string(),
                name,
                file: file.to_string(),
                workspace: workspace.to_string(),
                locked: doc.locked == Some(true),
                preview,
                node_count,
                started_at: now_epoch_ms(),
            },
        );
    }

    pub async fn publish_watch_status(&self, tab_id: &str, status: &WatchStatusSnapshot) {
        if !status.watching {
            self.publish_watch_stopped(tab_id).await;
            return;
        }
        let g = self.watch_meta.lock().await;
        let meta = {
            let Some(m) = g.get(tab_id) else {
                return;
            };
            (
                m.tab_id.clone(),
                m.name.clone(),
                m.file.clone(),
                m.workspace.clone(),
                m.locked,
                m.preview.clone(),
                m.node_count,
                m.started_at,
            )
        };
        let event_trigs: Vec<&TriggerNodeStatus> = status
            .triggers
            .iter()
            .filter(|t| t.kind != "schedule" && t.state != "idle")
            .collect();
        let sched_trigs: Vec<&TriggerNodeStatus> = status
            .triggers
            .iter()
            .filter(|t| t.kind == "schedule" && t.state != "idle")
            .collect();

        if let Some(primary) = event_trigs.first() {
            let status_text = if primary.detail.is_empty() {
                format!("{} · 监听中", primary.label)
            } else {
                primary.detail.clone()
            };
            let active_ids: Vec<Value> = event_trigs
                .iter()
                .map(|t| Value::String(t.node_id.clone()))
                .collect();
            let _ = self
                .upsert(
                    json!({
                        "id": format!("watch:{}", meta.0),
                        "kind": "watching",
                        "tabId": meta.0,
                        "name": meta.1,
                        "file": meta.2,
                        "workspace": meta.3,
                        "statusText": status_text,
                        "metaRight": format_trigger_meta(&event_trigs, "监听待命", " 个监听器", "累计触发"),
                        "phase": "watching",
                        "nodeCount": meta.6,
                        "locked": meta.4,
                        "startedAt": meta.7,
                        "preview": meta.5,
                        "activeNodeIds": active_ids,
                    }),
                    true,
                )
                .await;
        } else {
            let _ = self.remove(&format!("watch:{}", tab_id)).await;
        }

        if let Some(primary) = sched_trigs.first() {
            let status_text = if primary.detail.is_empty() {
                format!("{} · 定时中", primary.label)
            } else {
                primary.detail.clone()
            };
            let active_ids: Vec<Value> = sched_trigs
                .iter()
                .map(|t| Value::String(t.node_id.clone()))
                .collect();
            let _ = self
                .upsert(
                    json!({
                        "id": format!("sched:{}", meta.0),
                        "kind": "scheduled",
                        "tabId": meta.0,
                        "name": meta.1,
                        "file": meta.2,
                        "workspace": meta.3,
                        "statusText": status_text,
                        "metaRight": format_trigger_meta(&sched_trigs, "等待触发", " 个定时任务", "已运行"),
                        "phase": "watching",
                        "nodeCount": meta.6,
                        "locked": meta.4,
                        "startedAt": meta.7,
                        "preview": meta.5,
                        "activeNodeIds": active_ids,
                    }),
                    true,
                )
                .await;
        } else {
            let _ = self.remove(&format!("sched:{}", tab_id)).await;
        }
    }

    pub async fn publish_watch_stopped(&self, tab_id: &str) {
        let mut watches = self.watch_meta.lock().await;
        watches.remove(tab_id);
        let _ = self.remove(&format!("watch:{}", tab_id)).await;
        let _ = self.remove(&format!("sched:{}", tab_id)).await;
    }

    pub async fn start_http_server(self: &Arc<Self>, bind_addr: &str) -> Result<SocketAddr, String> {
        let listener = TcpListener::bind(bind_addr)
            .await
            .map_err(|e| format!("无法监听 live-sync 地址 {}：{}", bind_addr, e))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("无法获取监听端口：{}", e))?;
        let mut rx = {
            let mut tx_slot = self.shutdown_tx.lock().await;
            if let Some(ref tx) = *tx_slot {
                tx.subscribe()
            } else {
                let (tx, rx) = watch::channel(false);
                *tx_slot = Some(tx);
                rx
            }
        };
        let this = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = rx.changed() => {
                        if changed.is_err() || *rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { continue };
                        let sync = Arc::clone(&this);
                        tokio::spawn(async move {
                            let _ = handle_http_connection(sync, stream).await;
                        });
                    }
                }
            }
        });
        Ok(local_addr)
    }

    pub fn start(
        self: &Arc<Self>,
        app: AppHandle,
        native_runs: Arc<Mutex<HashMap<String, NativeRunHandle>>>,
        native_watchers: Arc<Mutex<HashMap<String, Arc<TriggerWatchHandle>>>>,
        sync_port: Option<u16>,
    ) {
        let this = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut rx = {
                let mut tx_slot = this.shutdown_tx.lock().await;
                if let Some(ref tx) = *tx_slot {
                    tx.subscribe()
                } else {
                    let (tx, rx) = watch::channel(false);
                    *tx_slot = Some(tx);
                    rx
                }
            };

            if let Some(port) = sync_port {
                let _ = this.start_http_server(&format!("127.0.0.1:{}", port)).await;
            }

            let _ = this.refresh_external(Some(&app)).await;
            let mut interval = tokio::time::interval(Duration::from_millis(1200));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    changed = rx.changed() => {
                        if changed.is_err() || *rx.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        if this.disposed.load(Ordering::SeqCst) {
                            break;
                        }
                        this.tick_owned(&app, &native_runs, &native_watchers).await;
                        let _ = this.refresh_external(Some(&app)).await;
                    }
                }
            }
        });
    }

    pub async fn dispose(&self) {
        self.disposed.store(true, Ordering::SeqCst);
        if let Some(tx) = self.shutdown_tx.lock().await.take() {
            let _ = tx.send(true);
        }
        self.run_meta.lock().await.clear();
        self.watch_meta.lock().await.clear();
        let ids: Vec<String> = {
            let mut g = self.owned_tasks.lock().await;
            g.drain().map(|(k, _)| k).collect()
        };
        for id in ids {
            if let Some(tp) = self.task_path(&id) {
                let _ = tokio::fs::remove_file(tp).await;
            }
            if let Some(sp) = self.stop_path(&id) {
                let _ = tokio::fs::remove_file(sp).await;
            }
        }
    }
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    cors_origin: Option<&str>,
    body: Option<&[u8]>,
) -> std::io::Result<()> {
    let mut header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\n",
        status, reason
    );
    if let Some(origin) = cors_origin {
        header.push_str(&format!(
            "Access-Control-Allow-Origin: {}\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nVary: Origin\r\n",
            origin
        ));
    }
    let payload = body.unwrap_or(&[]);
    header.push_str(&format!("Content-Length: {}\r\n\r\n", payload.len()));
    stream.write_all(header.as_bytes()).await?;
    if !payload.is_empty() {
        stream.write_all(payload).await?;
    }
    stream.flush().await
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4)
}

fn parse_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let Some((k, v)) = pair.split_once('=') else {
            continue;
        };
        if k == key {
            return Some(
                percent_encoding::percent_decode_str(v)
                    .decode_utf8_lossy()
                    .into_owned(),
            );
        }
    }
    None
}

async fn handle_http_connection(
    sync: Arc<NativeLiveSync>,
    mut stream: TcpStream,
) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let n = match tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk)).await {
            Ok(Ok(0)) | Err(_) => return Ok(()),
            Ok(Ok(n)) => n,
            Ok(Err(_)) => return Ok(()),
        };
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_header_end(&buf) {
            break pos;
        }
        if buf.len() > 16_384 {
            let body = r#"{"ok":false,"error":"请求头过大"}"#.as_bytes();
            return write_http_response(&mut stream, 431, "Request Header Fields Too Large", None, Some(body)).await;
        }
    };

    let header_str = String::from_utf8_lossy(&buf[..header_end]);
    let mut lines = header_str.split("\r\n");
    let req_line = lines.next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");

    let mut origin = String::new();
    let mut content_length: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            if key.eq_ignore_ascii_case("origin") {
                origin = val.to_string();
            } else if key.eq_ignore_ascii_case("content-length") {
                content_length = val.parse::<usize>().unwrap_or(0);
            }
        }
    }

    let (path, query) = raw_target.split_once('?').unwrap_or((raw_target, ""));
    if !path.starts_with("/api/live-tasks") {
        return write_http_response(&mut stream, 404, "Not Found", None, Some(br#"{"ok":false}"#)).await;
    }

    let cors_origin = if !origin.is_empty() {
        if is_localhost_origin(&origin) {
            Some(origin.as_str())
        } else {
            let body = serde_json::to_vec(&json!({ "ok": false, "error": "仅允许本机回环来源访问" }))
                .unwrap_or_default();
            return write_http_response(&mut stream, 403, "Forbidden", None, Some(&body)).await;
        }
    } else {
        None
    };

    if method == "OPTIONS" {
        return write_http_response(&mut stream, 204, "No Content", cors_origin, None).await;
    }

    if content_length > MAX_LIVE_TASK_BODY_BYTES {
        let body = serde_json::to_vec(&json!({ "ok": false, "error": "请求体超出大小限制" }))
            .unwrap_or_default();
        return write_http_response(&mut stream, 400, "Bad Request", cors_origin, Some(&body)).await;
    }

    let mut body_bytes = buf[header_end..].to_vec();
    while body_bytes.len() < content_length {
        let n = match tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk)).await {
            Ok(Ok(0)) | Err(_) => break,
            Ok(Ok(n)) => n,
            Ok(Err(_)) => break,
        };
        body_bytes.extend_from_slice(&chunk[..n]);
        if body_bytes.len() > MAX_LIVE_TASK_BODY_BYTES {
            let body = serde_json::to_vec(&json!({ "ok": false, "error": "请求体超出大小限制" }))
                .unwrap_or_default();
            return write_http_response(&mut stream, 400, "Bad Request", cors_origin, Some(&body)).await;
        }
    }
    if body_bytes.len() > content_length && content_length > 0 {
        body_bytes.truncate(content_length);
    }

    match (method, path) {
        ("GET", "/api/live-tasks") => {
            let caller_origin = parse_query_param(query, "originId").unwrap_or_default();
            let ex = if caller_origin.is_empty() {
                None
            } else {
                Some(caller_origin.as_str())
            };
            let tasks = sync.list(ex, false).await;
            let stop_ids = if caller_origin.is_empty() {
                Vec::new()
            } else {
                sync.poll_stops_for_origin(&caller_origin).await
            };
            let payload = serde_json::to_vec(&json!({
                "ok": true,
                "tasks": tasks,
                "stopIds": stop_ids,
            }))
            .unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", cors_origin, Some(&payload)).await
        }
        ("POST", "/api/live-tasks/upsert") => {
            let parsed: Value = if body_bytes.is_empty() {
                json!({})
            } else {
                match serde_json::from_slice(&body_bytes) {
                    Ok(v) => v,
                    Err(_) => {
                        let body = serde_json::to_vec(&json!({ "ok": false, "error": "JSON 请求体无效" }))
                            .unwrap_or_default();
                        return write_http_response(&mut stream, 400, "Bad Request", cors_origin, Some(&body)).await;
                    }
                }
            };
            let list: Vec<Value> = if let Some(arr) = parsed.get("tasks").and_then(|v| v.as_array()) {
                arr.iter().take(32).cloned().collect()
            } else if let Some(single) = parsed.get("task") {
                vec![single.clone()]
            } else {
                vec![parsed]
            };
            let mut count = 0usize;
            for item in list {
                if sync.upsert(item, false).await.is_some() {
                    count += 1;
                }
            }
            let payload = serde_json::to_vec(&json!({ "ok": true, "count": count })).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", cors_origin, Some(&payload)).await
        }
        ("POST", "/api/live-tasks/remove") => {
            let parsed: Value = if body_bytes.is_empty() {
                json!({})
            } else {
                serde_json::from_slice(&body_bytes).unwrap_or_else(|_| json!({}))
            };
            let ids: Vec<String> = if let Some(arr) = parsed.get("ids").and_then(|v| v.as_array()) {
                arr.iter()
                    .take(64)
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect()
            } else if let Some(id) = parsed.get("id").and_then(|v| v.as_str()) {
                vec![id.to_string()]
            } else {
                Vec::new()
            };
            for id in ids {
                let _ = sync.remove(&id).await;
            }
            let payload = serde_json::to_vec(&json!({ "ok": true })).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", cors_origin, Some(&payload)).await
        }
        ("POST", "/api/live-tasks/stop") => {
            let parsed: Value = if body_bytes.is_empty() {
                json!({})
            } else {
                serde_json::from_slice(&body_bytes).unwrap_or_else(|_| json!({}))
            };
            let id = parsed
                .get("id")
                .or_else(|| parsed.get("taskId"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let ok = if id.is_empty() {
                false
            } else {
                sync.request_stop(id).await
            };
            let payload = serde_json::to_vec(&json!({ "ok": ok })).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", cors_origin, Some(&payload)).await
        }
        _ => write_http_response(&mut stream, 404, "Not Found", cors_origin, Some(br#"{"ok":false}"#)).await,
    }
}

#[cfg(test)]
mod live_task_tests {
    use super::*;

    #[tokio::test]
    async fn desktop_prunes_legacy_cli_without_renewing_stale_entries() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let sync = NativeLiveSync::new(Some(dir.clone()));
        let mut record = json!({
            "id":"run:legacy", "source":"cli", "originId":"old-cli", "kind":"running",
            "updatedAt":now_epoch_ms(), "pid":std::process::id()
        });
        sync.write_entry(&record).await;
        let tasks = sync.list_external().await;
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0]["heartbeatAt"], record["updatedAt"]);
        assert!(sync.request_stop("run:legacy").await);
        record["updatedAt"] = json!(1);
        sync.write_entry(&record).await;
        assert!(sync.list_external().await.is_empty());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        record.as_object_mut().unwrap().remove("updatedAt");
        sync.write_entry(&record).await;
        assert!(sync.list_external().await.is_empty());
        std::fs::remove_dir(dir).unwrap();
    }
}

#[cfg(test)]
mod audit_tests {
    use super::*;
    use bp_core::catalog::create_hydrated_builtin_registry;

    #[tokio::test]
    async fn run_and_watch_follow_relative_calls_like_the_canvas() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir_all(dir.join("nested")).unwrap();
        std::fs::write(dir.join("nested/child.bp"), r#"export default workflow("Child", (bp) => {
            bp.pause("Review", {note:"check"})
            bp.agent("AI", {prompt:"hello"})
        })"#).unwrap();
        let registry = create_hydrated_builtin_registry();
        let doc = bp_core::script::compile_blueprint_script(
            r#"export default workflow("Parent", (bp) => {
                bp.callBlueprint("Child", {path:"nested/child.bp"})
            })"#, &registry.specs, false,
        ).unwrap();
        let file = dir.join("parent.bp");
        let ports = crate::editor::run_at(
            "graph-ports", json!({"doc":doc}), &registry, Some(&dir), Some(&file),
        ).unwrap();
        let replay = crate::editor::run_at(
            "graph-ports", json!({"doc":doc, "snapshotFile":file}),
            &registry, dir.parent(), Some(&dir.join("nested/child.bp")),
        ).unwrap();
        assert_eq!(replay["auditSummary"], ports["auditSummary"]);
        assert_eq!(replay["auditDependsOnFiles"], true);
        let sync = NativeLiveSync::new(Some(dir.join("tasks")));
        sync.publish_run_start("r", "t", &doc, &registry, file.to_str().unwrap(), "", "").await;
        sync.publish_watch_start("t", &doc, &registry, "", dir.to_str().unwrap()).await;
        let run = sync.run_meta.lock().await;
        let watch = sync.watch_meta.lock().await;
        for preview in [&run["r"].preview, &watch["t"].preview] {
            assert_eq!(preview["riskCounts"]["gate"], 1);
            assert_eq!(preview["riskCounts"]["cost"], 1);
            for key in ["riskCounts", "riskSources"] {
                assert_eq!(preview[key], ports["auditSummary"][key]);
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn canvas_recent_files_and_synced_tasks_agree_beyond_thumbnail_limit() {
        let registry = create_hydrated_builtin_registry();
        let mut nodes: Vec<_> = (0..64)
            .map(|i| json!({"id":format!("add{i}"),"typeId":"data.add"}))
            .collect();
        nodes.push(json!({"id":"root","typeId":"flow.subgraph","config":{"subgraphId":"a"}}));
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion":1,"name":"Audit","nodes":nodes,"edges":[],
            "subgraphs":[
                {"id":"a","name":"A","edges":[],"nodes":[
                    {"id":"nested","typeId":"flow.subgraph","config":{"subgraphId":"b"}}]},
                {"id":"b","name":"B","edges":[],"nodes":[
                    {"id":"ai","typeId":"ai.agent"},{"id":"ai2","typeId":"ai.agent"},
                    {"id":"check","typeId":"flow.pause"},
                    {"id":"write","typeId":"code.script","config":{"language":"python"}},
                    {"id":"lost","typeId":"missing.plugin"}]},
                {"id":"unused","name":"Unused","edges":[],"nodes":[{"id":"other","typeId":"ai.agent"}]}
            ]
        })).unwrap();
        let ports = crate::editor::run("graph-ports", json!({"doc":doc}), &registry).unwrap();
        let preview = task_preview(&doc, &registry, "", "");
        assert_eq!(preview["nodes"].as_array().unwrap().len(), 64);
        assert_eq!(preview["riskCounts"], json!({"pure":64,"unknown":1,"sideEffect":1,"cost":1,"gate":1}));
        assert_eq!(preview["riskSources"]["cost"], json!(["root → b / ai","root → b / ai2"]));
        assert_eq!(preview["riskSources"]["unknown"], json!(["root → b / lost"]));
        let task = json!({"id":"task","kind":"running","source":"cli","originId":"test","preview":preview});
        let synced = sanitize_live_task(&task, 1).unwrap();
        for key in ["riskCounts", "riskSources"] {
            assert_eq!(ports["auditSummary"][key], preview[key]);
            assert_eq!(synced["preview"][key], preview[key]);
        }
    }

    #[test]
    fn incomplete_counts_and_untrusted_sources_are_handled_conservatively() {
        let preview = sanitize_preview(Some(&json!({
            "nodeCount":3, "riskCounts":{"gate":1},
            "riskSources":{"cost":vec!["x".repeat(400);100],"gate":[null,{}, " check "],"extra":["bad"]}
        })));
        assert_eq!(preview["riskCounts"]["unknown"], 3);
        assert_eq!(preview["riskCounts"]["gate"], 1);
        let sources = &preview["riskSources"];
        assert_eq!(sources["gate"], json!(["check"]));
        assert!(sources.get("extra").is_none());
        assert_eq!(sources["cost"].as_array().unwrap().len(), SOURCE_LIMIT + 1);
        assert_eq!(sources["cost"][0].as_str().unwrap().len(), SOURCE_LENGTH);
    }
}
