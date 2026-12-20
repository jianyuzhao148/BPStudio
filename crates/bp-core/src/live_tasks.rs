//! UI-agnostic cross-process live-task registry (`~/.bpstudio/live-tasks`),
//! bit-for-bit compatible with `sdk/live-tasks.cjs` & `host/live-tasks.cjs`.
//! Shared by both `src-tauri` (Desktop) and `bp-cli` (CLI).

use crate::crypto::sha256_hex;
use crate::storage::atomic_write_string;
use crate::types::{BlueprintDoc, NodeSpec};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;
use uuid::Uuid;

pub const DEFAULT_LIVE_SYNC_PORT: u16 = 45195;
pub const LIVE_TASK_HEARTBEAT_MS: u64 = 4_000;
pub const LIVE_TASK_STALE_MS: u64 = 22_000;

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn default_live_tasks_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("BP_STUDIO_LIVE_TASKS_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    #[cfg(windows)]
    {
        let base = std::env::var("LOCALAPPDATA")
            .or_else(|_| std::env::var("APPDATA"))
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_else(|_| ".".to_string());
        return PathBuf::from(base).join("BPStudio").join("live-tasks");
    }
    #[cfg(not(windows))]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home).join(".bpstudio").join("live-tasks")
    }
}

pub fn is_valid_task_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 120
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b':' || b == b'_' || b == b'-')
}

pub fn task_file_base(task_id: &str) -> Option<String> {
    if !is_valid_task_id(task_id) {
        return None;
    }
    let hex = sha256_hex(task_id);
    Some(hex[..28].to_string())
}

pub fn is_localhost_origin(origin: &str) -> bool {
    let lower = origin.trim().to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("http://") {
        r
    } else if let Some(r) = lower.strip_prefix("https://") {
        r
    } else {
        return false;
    };
    let rest = rest.trim_end_matches('/');
    if rest == "localhost" || rest == "127.0.0.1" {
        return true;
    }
    if let Some(port) = rest
        .strip_prefix("localhost:")
        .or_else(|| rest.strip_prefix("127.0.0.1:"))
    {
        return !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

#[cfg(unix)]
pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 || pid > i32::MAX as u32 {
        return false;
    }
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let rc = unsafe { kill(pid as i32, 0) };
    if rc == 0 {
        return true;
    }
    std::io::Error::last_os_error().kind() == std::io::ErrorKind::PermissionDenied
}

#[cfg(windows)]
pub fn is_pid_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, WAIT_OBJECT_0,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };
    if pid == 0 {
        return false;
    }
    // SAFETY: wait non-blockingly on our own handle and close it exactly once.
    // Access denied or an indeterminate wait leaves expiry to the heartbeat.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return GetLastError() != ERROR_INVALID_PARAMETER;
        }
        let result = WaitForSingleObject(handle, 0);
        CloseHandle(handle);
        result != WAIT_OBJECT_0
    }
}

#[cfg(not(any(unix, windows)))]
pub fn is_pid_alive(pid: u32) -> bool {
    pid > 0
}

/// Older CLI records used updatedAt as their only heartbeat. Reading a file
/// must never extend its lifetime.
pub fn task_heartbeat(record: &Value) -> u64 {
    record.get("heartbeatAt").and_then(Value::as_u64)
        .or_else(|| record.get("updatedAt").and_then(Value::as_u64))
        .unwrap_or(0)
}

pub fn task_is_stale(record: &Value, now: u64, stale_ms: u64) -> bool {
    let heartbeat = task_heartbeat(record);
    if heartbeat == 0 || heartbeat.abs_diff(now) > stale_ms {
        return true;
    }
    record["source"] != "web" && record.get("pid").and_then(Value::as_u64)
        .and_then(|pid| u32::try_from(pid).ok())
        .is_some_and(|pid| pid != 0 && !is_pid_alive(pid))
}

fn clamp_text(raw: &str, max_len: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() > max_len {
        trimmed.chars().take(max_len).collect()
    } else {
        trimmed.to_string()
    }
}

/// Generates a compact preview graph for Dashboard cards (`summarizeBlueprintPreview`).
pub fn summarize_blueprint_preview(doc: &BlueprintDoc, specs: &HashMap<String, NodeSpec>) -> Value {
    summarize_blueprint_preview_at(doc, specs, None)
}

/// Directory-aware variant that also resolves static `flow.call-blueprint` risk propagation.
pub fn summarize_blueprint_preview_at(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    dir: Option<&Path>,
) -> Value {
    summarize_blueprint_preview_with_source(doc, specs, dir, None)
}

pub fn summarize_blueprint_preview_with_source(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    dir: Option<&Path>,
    file: Option<&Path>,
) -> Value {
    let mut trigger_kinds = HashSet::new();
    let audits = crate::audit::analyze_with_source(doc, &doc.nodes, specs, dir, file);
    let summary = crate::audit::summarize(&doc.nodes, &audits);
    let mut nodes_out = Vec::new();
    let mut kept_ids = HashSet::new();
    let mut node_specs_by_id: HashMap<&str, Option<&NodeSpec>> = HashMap::new();

    for node in &doc.nodes {
        let spec = specs.get(&node.type_id);
        node_specs_by_id.insert(node.id.as_str(), spec);
        let trigger_kind = spec.filter(|s| s.trigger)
            .map(|s| s.trigger_kind.as_deref().unwrap_or("custom"));
        if let Some(tk) = trigger_kind {
            trigger_kinds.insert(tk.to_string());
        }
        let audit = &audits[&node.id];
        if nodes_out.len() < 64 {
            let in_count = spec.map(|s| s.inputs.len()).unwrap_or(0)
                + node.custom.len()
                + usize::from(spec.and_then(|s| s.variable_access.as_deref()) == Some("set"));
            let out_count = spec.map(|s| s.outputs.len()).unwrap_or(0)
                + node.custom_outputs.len()
                + usize::from(spec.and_then(|s| s.variable_access.as_deref()).is_some());
            let pin_rows = in_count.max(out_count).max(1);
            let h = 58 + pin_rows * 26;
            kept_ids.insert(node.id.clone());
            nodes_out.push(json!({
                "id": node.id,
                "x": node.x.round() as i64,
                "y": node.y.round() as i64,
                "w": spec.and_then(|s| s.width).unwrap_or(200.0).round() as i64,
                "h": h,
                "style": spec.and_then(|s| s.style.as_deref()).unwrap_or(if spec.is_some() { "data" } else { "missing" }),
                "auditTier": audit.tier,
                "auditTiers": audit.tiers,
                "tier": audit.tier,
                "color": spec.and_then(|s| s.color.as_deref()),
                "label": clamp_text(node.name.as_deref().filter(|s| !s.trim().is_empty())
                    .or_else(|| spec.map(|s| s.label.as_str())).unwrap_or(&node.id), 32),
                "triggerKind": trigger_kind,
            }));
        }
    }

    let mut edges_out = Vec::new();
    for edge in &doc.edges {
        if edges_out.len() >= 128 {
            break;
        }
        if !kept_ids.contains(&edge.from.node_id) || !kept_ids.contains(&edge.to.node_id) {
            continue;
        }
        let is_exec = node_specs_by_id
            .get(edge.from.node_id.as_str())
            .and_then(|s| *s)
            .and_then(|s| s.outputs.iter().find(|p| p.id == edge.from.pin_id))
            .map(|p| p.port_type == "Exec")
            .unwrap_or(false);
        edges_out.push(json!({
            "from": edge.from.node_id,
            "to": edge.to.node_id,
            "exec": is_exec,
        }));
    }

    let mut tk_list: Vec<String> = trigger_kinds.into_iter().collect();
    tk_list.sort();

    json!({
        "name": doc.name,
        "locked": doc.locked == Some(true),
        "demo": doc.demo == Some(true),
        "nodeCount": doc.nodes.len(),
        "triggerKinds": tk_list,
        "riskCounts": summary.risk_counts,
        "riskSources": summary.risk_sources,
        "nodes": nodes_out,
        "edges": edges_out,
    })
}

pub fn source_label(source: &str) -> &'static str {
    match source {
        "desktop" => "桌面端",
        "web" => "Web 版",
        "cli" => "CLI",
        _ => "其他端",
    }
}

/// Shared cross-process `~/.bpstudio/live-tasks` store.
#[derive(Clone)]
pub struct LiveTaskStore {
    dir: PathBuf,
    origin_id: String,
    source: String,
    // Serialize file mutations with ownership changes, including the final unlink.
    owned: Arc<Mutex<HashMap<String, Value>>>,
    closed: Arc<std::sync::atomic::AtomicBool>,
}

impl LiveTaskStore {
    pub fn new(source: &str, origin_id: Option<String>, dir: Option<PathBuf>) -> Self {
        let oid = origin_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("{}-{}", source, Uuid::new_v4()));
        Self {
            dir: dir.unwrap_or_else(default_live_tasks_dir),
            origin_id: oid,
            source: source.to_string(),
            owned: Arc::new(Mutex::new(HashMap::new())),
            closed: Arc::default(),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn origin_id(&self) -> &str {
        &self.origin_id
    }

    pub async fn upsert(&self, task_id: &str, mut record: Value) {
        let Some(base) = task_file_base(task_id) else {
            return;
        };
        let mut owned = self.owned.lock().await;
        if self.closed.load(std::sync::atomic::Ordering::Acquire) {
            return;
        }
        let now = now_epoch_ms();
        if let Some(obj) = record.as_object_mut() {
            obj.insert("id".into(), Value::String(task_id.to_string()));
            obj.insert("originId".into(), Value::String(self.origin_id.clone()));
            obj.insert("source".into(), Value::String(self.source.clone()));
            obj.insert("sourceLabel".into(), Value::String(source_label(&self.source).to_string()));
            obj.insert("pid".into(), json!(std::process::id()));
            obj.insert("updatedAt".into(), json!(now));
            obj.insert("heartbeatAt".into(), json!(now));
            if !obj.contains_key("startedAt") {
                obj.insert("startedAt".into(), json!(now));
            }
        }
        owned.insert(task_id.to_string(), record.clone());
        let target = self.dir.join(format!("{}.json", base));
        if let Ok(serialized) = serde_json::to_string(&record) {
            let _ = atomic_write_string(&target, &serialized, ".live-").await;
        }
    }

    pub async fn remove(&self, task_id: &str) {
        let mut owned = self.owned.lock().await;
        owned.remove(task_id);
        if let Some(base) = task_file_base(task_id) {
            let _ = tokio::fs::remove_file(self.dir.join(format!("{}.json", base))).await;
            let _ = tokio::fs::remove_file(self.dir.join(format!("{}.stop", base))).await;
        }
    }

    pub async fn heartbeat_owned(&self) {
        let mut owned = self.owned.lock().await;
        let now = now_epoch_ms();
        for (task_id, rec) in owned.iter_mut() {
            if let Some(obj) = rec.as_object_mut() {
                obj.insert("updatedAt".into(), json!(now));
                obj.insert("heartbeatAt".into(), json!(now));
            }
            if let Some(base) = task_file_base(task_id) {
                let target = self.dir.join(format!("{}.json", base));
                if let Ok(serialized) = serde_json::to_string(rec) {
                    let _ = atomic_write_string(&target, &serialized, ".live-").await;
                }
            }
        }
    }

    /// Checks for remote `.stop` trigger files matching any owned task, deletes them, and returns matching records.
    pub async fn poll_stop_requests(&self) -> Vec<(String, Value)> {
        let snapshot: Vec<(String, Value)> = {
            let g = self.owned.lock().await;
            g.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
        };
        let mut stopped = Vec::new();
        for (task_id, rec) in snapshot {
            if let Some(base) = task_file_base(&task_id) {
                let stop_path = self.dir.join(format!("{}.stop", base));
                if tokio::fs::metadata(&stop_path).await.is_ok() {
                    let _ = tokio::fs::remove_file(&stop_path).await;
                    stopped.push((task_id, rec));
                }
            }
        }
        stopped
    }

    /// Scans the live-tasks directory for active tasks from OTHER origins and prunes stale/dead entries.
    pub async fn list_external(&self) -> Vec<Value> {
        let mut out = Vec::new();
        let Ok(mut rd) = tokio::fs::read_dir(&self.dir).await else {
            return out;
        };
        let now = now_epoch_ms();
        let mut seen = HashSet::new();
        while let Ok(Some(entry)) = rd.next_entry().await {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = tokio::fs::read_to_string(&path).await else {
                continue;
            };
            let Ok(val) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let Some(obj) = val.as_object() else {
                continue;
            };
            let id = obj.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if !is_valid_task_id(id) || !seen.insert(id.to_string()) {
                continue;
            }
            let origin = obj.get("originId").and_then(|v| v.as_str()).unwrap_or("");
            if origin == self.origin_id {
                continue;
            }
            if task_is_stale(&val, now, LIVE_TASK_STALE_MS) {
                let _ = tokio::fs::remove_file(&path).await;
                if let Some(base) = task_file_base(id) {
                    let _ = tokio::fs::remove_file(self.dir.join(format!("{}.stop", base))).await;
                }
                continue;
            }
            out.push(val);
        }
        out
    }

    /// Writes a `.stop` signal file so the owning process cancels the specified task.
    pub async fn request_remote_stop(&self, task_id: &str) -> bool {
        let Some(base) = task_file_base(task_id) else {
            return false;
        };
        let task_path = self.dir.join(format!("{}.json", base));
        if tokio::fs::metadata(&task_path).await.is_err() {
            return false;
        }
        let stop_path = self.dir.join(format!("{}.stop", base));
        let payload = json!({
            "id": task_id,
            "requestedAt": now_epoch_ms(),
            "requestedBy": self.origin_id,
        });
        atomic_write_string(&stop_path, &payload.to_string(), ".stop-")
            .await
            .is_ok()
    }

    /// Reject late callbacks from all clones before removing the final records.
    pub async fn shutdown(&self) {
        self.closed.store(true, std::sync::atomic::Ordering::Release);
        self.clear_owned().await;
    }

    pub async fn clear_owned(&self) {
        let mut owned = self.owned.lock().await;
        for (task_id, _) in owned.drain() {
            if let Some(base) = task_file_base(&task_id) {
                let _ = tokio::fs::remove_file(self.dir.join(format!("{}.json", base))).await;
                let _ = tokio::fs::remove_file(self.dir.join(format!("{}.stop", base))).await;
            }
        }
    }
}

/// Builds a lightweight run status record for CLI / headless live-task reporting.
#[allow(clippy::too_many_arguments)]
pub fn build_cli_run_record(
    run_id: &str,
    name: &str,
    file: &str,
    workspace: &str,
    status_text: &str,
    phase: &str,
    progress: u64,
    preview: &Value,
    active_node_ids: &[String],
    locked: bool,
    started_at: u64,
) -> Value {
    let mut m = Map::new();
    m.insert("id".into(), json!(format!("run:{}", run_id)));
    m.insert("kind".into(), json!("running"));
    m.insert("runId".into(), json!(run_id));
    m.insert("name".into(), json!(clamp_text(name, 120)));
    m.insert("file".into(), json!(file));
    m.insert("workspace".into(), json!(workspace));
    m.insert("statusText".into(), json!(clamp_text(status_text, 160)));
    m.insert("phase".into(), json!(phase));
    m.insert("progress".into(), json!(progress.min(100)));
    m.insert(
        "nodeCount".into(),
        preview
            .get("nodeCount")
            .cloned()
            .unwrap_or_else(|| json!(0)),
    );
    m.insert("locked".into(), json!(locked));
    m.insert("startedAt".into(), json!(started_at));
    m.insert("preview".into(), preview.clone());
    m.insert("activeNodeIds".into(), json!(active_node_ids));
    Value::Object(m)
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;

    #[test]
    fn live_task_expiry_uses_persisted_times() {
        assert!(task_is_stale(&json!({}), 100, 20));
        assert!(task_is_stale(&json!({"updatedAt": 79}), 100, 20));
        assert!(!task_is_stale(&json!({"updatedAt": 80}), 100, 20));
        assert!(!task_is_stale(&json!({"updatedAt": 1, "heartbeatAt": 98}), 100, 20));
        assert!(task_is_stale(&json!({"heartbeatAt": 99999}), 100, 20));
        assert!(is_pid_alive(std::process::id()));
    }

    #[cfg(windows)]
    #[test]
    fn live_task_detects_exited_process_even_with_fresh_heartbeat() {
        use std::os::windows::process::CommandExt;
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "exit 0"]).creation_flags(0x08000000).spawn().unwrap();
        child.wait().unwrap();
        let mut record = json!({"pid": child.id(), "source":"cli", "heartbeatAt":100});
        assert!(task_is_stale(&record, 100, 20));
        record["source"] = json!("web");
        assert!(!task_is_stale(&record, 100, 20));
    }

    #[tokio::test]
    async fn live_task_shutdown_blocks_late_progress_and_heartbeats() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let store = LiveTaskStore::new("cli", None, Some(dir.clone()));
        let observer = LiveTaskStore::new("web", None, Some(dir.clone()));
        let id = "run:one";
        let late = store.clone();
        store.upsert(id, json!({"kind":"running"})).await;
        let first = observer.list_external().await.remove(0);
        assert_eq!(first["heartbeatAt"], first["updatedAt"]);
        assert!(first["heartbeatAt"].is_u64());
        assert!(observer.request_remote_stop(id).await);
        tokio::join!(store.heartbeat_owned(), store.shutdown());
        late.upsert(id, json!({"kind":"running"})).await;
        late.heartbeat_owned().await;
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        std::fs::remove_dir(dir).unwrap();
    }
}
