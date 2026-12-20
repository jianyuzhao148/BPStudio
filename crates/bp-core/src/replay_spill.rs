use crate::storage::atomic_write_string;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;
use uuid::Uuid;

pub const DEFAULT_THRESHOLD_BYTES: usize = 4_096;
pub const DEFAULT_MAX_FILES: usize = 1_200;
pub const DEFAULT_MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;

pub fn is_valid_spill_id(id: &str) -> bool {
    (8..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub fn is_spill_marker(value: &Value, expected_kind: &str) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    obj.get("__bpSpill").and_then(|v| v.as_str()) == Some(expected_kind)
        && obj
            .get("id")
            .and_then(|v| v.as_str())
            .map(is_valid_spill_id)
            .unwrap_or(false)
}

pub struct ReplaySpillStore {
    dir: PathBuf,
    threshold_bytes: usize,
    max_files: usize,
    max_total_bytes: u64,
    pending_writes: Arc<Mutex<HashMap<String, String>>>,
    write_count: AtomicUsize,
}

impl ReplaySpillStore {
    pub fn new(dir: impl AsRef<Path>) -> Self {
        Self::with_limits(
            dir,
            DEFAULT_THRESHOLD_BYTES,
            DEFAULT_MAX_FILES,
            DEFAULT_MAX_TOTAL_BYTES,
        )
    }

    pub fn with_limits(
        dir: impl AsRef<Path>,
        threshold_bytes: usize,
        max_files: usize,
        max_total_bytes: u64,
    ) -> Self {
        Self {
            dir: dir.as_ref().to_path_buf(),
            threshold_bytes,
            max_files,
            max_total_bytes,
            pending_writes: Arc::new(Mutex::new(HashMap::new())),
            write_count: AtomicUsize::new(0),
        }
    }

    fn file_path_for(&self, id: &str) -> Result<PathBuf, String> {
        if !is_valid_spill_id(id) {
            return Err(format!("无效的溢出存储键：{}", id));
        }
        Ok(self.dir.join(format!("{}.json", id)))
    }

    fn spill_value_sync(&self, prefix: &str, value: &Value) -> Option<(String, usize)> {
        let serialized = serde_json::to_string(value).ok()?;
        let bytes = serialized.len();
        if bytes < self.threshold_bytes {
            return None;
        }
        let id = format!("{}-{}", prefix, Uuid::new_v4());
        let target = self.file_path_for(&id).ok()?;
        if let Ok(mut g) = self.pending_writes.lock() {
            g.insert(id.clone(), serialized.clone());
        }
        let pending_writes = Arc::clone(&self.pending_writes);
        let id_for_cleanup = id.clone();
        let dir = self.dir.clone();
        let pid = std::process::id();
        let count = self.write_count.fetch_add(1, Ordering::SeqCst) + 1;
        let should_prune = count.is_multiple_of(64);
        let max_files = self.max_files;
        let max_total = self.max_total_bytes;

        // Write synchronously to temp + rename via std::fs in a fast blocking thread if Tokio exists,
        // or directly if called outside async runtime.
        let write_fn = move || {
            let _ = std::fs::create_dir_all(&dir);
            let tmp = target.with_file_name(format!(
                "{}.{}.tmp",
                target.file_name().and_then(|n| n.to_str()).unwrap_or("spill"),
                pid
            ));
            if std::fs::write(&tmp, serialized.as_bytes()).is_ok()
                && std::fs::rename(&tmp, &target).is_err()
            {
                let _ = std::fs::remove_file(&target);
                if std::fs::rename(&tmp, &target).is_err() {
                    let _ = std::fs::remove_file(&tmp);
                }
            }
            if let Ok(mut g) = pending_writes.lock() {
                g.remove(&id_for_cleanup);
            }
            if should_prune {
                prune_dir_sync(&dir, max_files, max_total);
            }
        };

        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::task::spawn_blocking(write_fn);
        } else {
            write_fn();
        }
        Some((id, bytes))
    }

    /// Deflates oversized `replaySnapshot` or `replay-output` events synchronously before IPC emit.
    /// Compatible bit-for-bit with `host/replay-spill.cjs`.
    pub fn deflate_event(&self, event: Value) -> Value {
        let Some(mut obj) = event.as_object().cloned() else {
            return event;
        };
        let ev_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if ev_type == "replay-output" {
            if let Some(rec) = obj.get("record").and_then(|v| v.as_object()) {
                let rec_val = Value::Object(rec.clone());
                if let Some((id, bytes)) = self.spill_value_sync("out", &rec_val) {
                    obj.insert(
                        "record".to_string(),
                        json!({
                            "__bpSpill": "output",
                            "id": id,
                            "nodeId": rec.get("nodeId").cloned().unwrap_or(Value::Null),
                            "typeId": rec.get("typeId").cloned().unwrap_or(Value::Null),
                            "version": rec.get("version").cloned().unwrap_or(json!(1)),
                            "bytes": bytes,
                        }),
                    );
                    return Value::Object(obj);
                }
            }
            return Value::Object(obj);
        }

        if ev_type == "node" {
            if let Some(mut state) = obj.get("state").and_then(|v| v.as_object()).cloned() {
                if let Some(snap) = state.get("replaySnapshot").and_then(|v| v.as_object()) {
                    let heavy = json!({
                        "inputs": snap.get("inputs").cloned().unwrap_or(Value::Null),
                        "variables": snap.get("variables").cloned().unwrap_or(Value::Null),
                        "outputValues": snap.get("outputValues").cloned().unwrap_or(Value::Null),
                    });
                    if let Some((id, bytes)) = self.spill_value_sync("snap", &heavy) {
                        let mut next_snap = snap.clone();
                        next_snap.insert("__bpSpillSnapshot".to_string(), Value::String(id.clone()));
                        next_snap.insert("__bpSpillBytes".to_string(), json!(bytes));
                        next_snap.remove("inputs");
                        next_snap.remove("variables");
                        if let Some(ov) = snap.get("outputValues").and_then(|v| v.as_object()) {
                            let keys: Vec<Value> = ov.keys().cloned().map(Value::String).collect();
                            if keys.is_empty() {
                                next_snap.insert("outputValues".to_string(), Value::Object(Map::new()));
                            } else {
                                next_snap.insert(
                                    "outputValues".to_string(),
                                    json!({
                                        "__bpSpill": "values",
                                        "id": id,
                                        "keys": keys,
                                    }),
                                );
                            }
                        }
                        state.insert("replaySnapshot".to_string(), Value::Object(next_snap));
                        obj.insert("state".to_string(), Value::Object(state));
                        return Value::Object(obj);
                    }
                }
            }
        }
        Value::Object(obj)
    }

    pub async fn read_payload(&self, id: &str) -> Result<Value, String> {
        if !is_valid_spill_id(id) {
            return Err(format!("无效的溢出存储键：{}", id));
        }
        if let Ok(g) = self.pending_writes.lock() {
            if let Some(raw) = g.get(id) {
                return serde_json::from_str(raw).map_err(|e| e.to_string());
            }
        }
        let target = self.file_path_for(id)?;
        match tokio::fs::read_to_string(&target).await {
            Ok(raw) => serde_json::from_str(&raw).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                Err("白盒重放缓存已过期或被清理，请重新运行此蓝图".to_string())
            }
            Err(e) => Err(format!("读取溢出缓存失败：{}", e)),
        }
    }

    pub async fn write_payload(&self, id: &str, value: &Value) -> Result<(), String> {
        let target = self.file_path_for(id)?;
        let raw = serde_json::to_string(value).map_err(|e| e.to_string())?;
        atomic_write_string(&target, &raw, ".spill-").await
    }

    pub async fn hydrate_snapshot(&self, snapshot: Value) -> Result<Value, String> {
        let Some(mut obj) = snapshot.as_object().cloned() else {
            return Ok(snapshot);
        };
        if let Some(spill_id) = obj
            .get("__bpSpillSnapshot")
            .and_then(|v| v.as_str())
            .filter(|id| is_valid_spill_id(id))
            .map(|s| s.to_string())
        {
            let heavy = self.read_payload(&spill_id).await?;
            if let Some(hobj) = heavy.as_object() {
                if let Some(v) = hobj.get("inputs").filter(|v| !v.is_null()) {
                    obj.insert("inputs".to_string(), v.clone());
                }
                if let Some(v) = hobj.get("variables").filter(|v| !v.is_null()) {
                    obj.insert("variables".to_string(), v.clone());
                }
                if let Some(v) = hobj.get("outputValues").filter(|v| !v.is_null()) {
                    obj.insert("outputValues".to_string(), v.clone());
                }
            }
            obj.remove("__bpSpillSnapshot");
            obj.remove("__bpSpillBytes");
        }
        if let Some(ov) = obj.get("outputValues") {
            if is_spill_marker(ov, "values") {
                if let Some(id) = ov.get("id").and_then(|v| v.as_str()) {
                    let heavy = self.read_payload(id).await?;
                    let resolved = heavy
                        .get("outputValues")
                        .cloned()
                        .unwrap_or_else(|| Value::Object(Map::new()));
                    obj.insert("outputValues".to_string(), resolved);
                }
            }
        }
        if let Some(mut cont) = obj.get("continuation").and_then(|v| v.as_object()).cloned() {
            if let Some(outs) = cont.get("outputs").and_then(|v| v.as_array()).cloned() {
                let mut resolved_outs = Vec::with_capacity(outs.len());
                for item in outs {
                    if is_spill_marker(&item, "output") {
                        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                            resolved_outs.push(self.read_payload(id).await?);
                            continue;
                        }
                    }
                    resolved_outs.push(item);
                }
                cont.insert("outputs".to_string(), Value::Array(resolved_outs));
                obj.insert("continuation".to_string(), Value::Object(cont));
            }
        }
        Ok(Value::Object(obj))
    }

    pub async fn hydrate_pinned_outputs(
        &self,
        pinned: HashMap<String, Value>,
    ) -> Result<HashMap<String, Value>, String> {
        let mut out = HashMap::with_capacity(pinned.len());
        for (k, entry) in pinned {
            if let Some(mut obj) = entry.as_object().cloned() {
                if let Some(outputs) = obj.get("outputs") {
                    if is_spill_marker(outputs, "values") {
                        if let Some(id) = outputs.get("id").and_then(|v| v.as_str()) {
                            let heavy = self.read_payload(id).await?;
                            let vals = heavy
                                .get("outputValues")
                                .cloned()
                                .unwrap_or_else(|| Value::Object(Map::new()));
                            obj.insert("outputs".to_string(), vals);
                            out.insert(k, Value::Object(obj));
                            continue;
                        }
                    }
                }
            }
            out.insert(k, entry);
        }
        Ok(out)
    }

    pub async fn prune(&self) {
        let dir = self.dir.clone();
        let max_files = self.max_files;
        let max_total = self.max_total_bytes;
        let _ = tokio::task::spawn_blocking(move || prune_dir_sync(&dir, max_files, max_total)).await;
    }
}

fn prune_dir_sync(dir: &Path, max_files: usize, max_total_bytes: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(PathBuf, u64, u128)> = Vec::new();
    let mut total_bytes: u64 = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".json") || name.starts_with('.') {
            continue;
        }
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let size = meta.len();
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        total_bytes = total_bytes.saturating_add(size);
        files.push((path, size, mtime));
    }
    if files.len() <= max_files && total_bytes <= max_total_bytes {
        return;
    }
    files.sort_by_key(|(_, _, mt)| *mt);
    let mut remaining = files.len();
    for (path, size, _) in files {
        if remaining <= max_files && total_bytes <= max_total_bytes {
            break;
        }
        let _ = std::fs::remove_file(&path);
        remaining -= 1;
        total_bytes = total_bytes.saturating_sub(size);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn spill_removes_pending_write_entry_after_disk_flush() {
        let dir = std::env::temp_dir().join(format!("bp-spill-leak-{}", Uuid::new_v4()));
        let store = ReplaySpillStore::with_limits(&dir, 32, 16, 1024 * 1024);
        let payload = json!({ "big": "x".repeat(256) });
        let (id, _) = store.spill_value_sync("out", &payload).expect("spilled");

        for _ in 0..50 {
            if store.pending_writes.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(
            store.pending_writes.lock().unwrap().is_empty(),
            "pending_writes should be cleared after background write completes"
        );
        let loaded = store.read_payload(&id).await.expect("read from disk");
        assert_eq!(loaded, payload);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
