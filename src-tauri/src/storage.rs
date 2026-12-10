use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::fs;
use tokio::sync::Mutex;
use uuid::Uuid;

const MAX_RUN_HISTORY: usize = 30;
const MAX_CACHE_BLUEPRINTS: usize = 20;
const MAX_CACHE_BYTES: usize = 8 * 1024 * 1024;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn cache_key_hash(cache_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(cache_key.as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest.chars().take(24).collect()
}

pub async fn atomic_write_string(target: &Path, content: &str, prefix: &str) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("无法创建目录 {}: {}", parent.display(), e))?;
    }
    let tmp_name = format!("{}{}-{}.tmp", prefix, std::process::id(), Uuid::new_v4());
    let tmp_path = target
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);
    fs::write(&tmp_path, content.as_bytes())
        .await
        .map_err(|e| format!("无法写入临时文件 {}: {}", tmp_path.display(), e))?;
    if let Err(err) = fs::rename(&tmp_path, target).await {
        // On Windows, rename fails if target already exists; remove then rename.
        let _ = fs::remove_file(target).await;
        if let Err(err2) = fs::rename(&tmp_path, target).await {
            let _ = fs::remove_file(&tmp_path).await;
            return Err(format!(
                "无法原子替换 {}: {} / {}",
                target.display(),
                err,
                err2
            ));
        }
    }
    Ok(())
}

pub struct NativeStores {
    drafts_file: PathBuf,
    run_history_file: PathBuf,
    run_cache_dir: PathBuf,
    drafts_lock: Mutex<()>,
    history_lock: Mutex<()>,
    cache_lock: Mutex<()>,
}

impl NativeStores {
    pub fn new(user_data_dir: &Path) -> Self {
        Self {
            drafts_file: user_data_dir.join("session-drafts.json"),
            run_history_file: user_data_dir.join("run-history.json"),
            run_cache_dir: user_data_dir.join("run-caches"),
            drafts_lock: Mutex::new(()),
            history_lock: Mutex::new(()),
            cache_lock: Mutex::new(()),
        }
    }

    pub async fn load_drafts(&self) -> Value {
        match fs::read_to_string(&self.drafts_file).await {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(v) if v.is_object() => v,
                _ => Value::Null,
            },
            Err(_) => Value::Null,
        }
    }

    pub async fn save_drafts(&self, payload: Value) -> Result<bool, String> {
        let valid = payload
            .as_object()
            .and_then(|o| o.get("tabs"))
            .map(|t| t.is_array())
            .unwrap_or(false);
        if !valid {
            return Err("会话草稿格式无效".to_string());
        }
        let text = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        let _guard = self.drafts_lock.lock().await;
        atomic_write_string(&self.drafts_file, &text, ".drafts-").await?;
        Ok(true)
    }

    pub async fn run_history(&self) -> Vec<Value> {
        match fs::read_to_string(&self.run_history_file).await {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(Value::Array(arr)) => arr.into_iter().take(MAX_RUN_HISTORY).collect(),
                _ => Vec::new(),
            },
            Err(_) => Vec::new(),
        }
    }

    pub async fn record_run(&self, entry: Value) -> Vec<Value> {
        let _guard = self.history_lock.lock().await;
        let mut entries = self.run_history().await;
        if !entry.is_object() {
            return entries;
        }
        let run_id = entry
            .get("runId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        if let Some(ref rid) = run_id {
            entries.retain(|item| item.get("runId").and_then(|v| v.as_str()) != Some(rid.as_str()));
        }
        entries.insert(0, entry);
        entries.truncate(MAX_RUN_HISTORY);
        if let Ok(text) = serde_json::to_string_pretty(&entries) {
            let _ = atomic_write_string(&self.run_history_file, &text, ".runs-").await;
        }
        entries
    }

    pub async fn load_run_cache(&self, cache_key: &str) -> Value {
        let trimmed = cache_key.trim();
        if trimmed.is_empty() {
            return Value::Null;
        }
        let file = self
            .run_cache_dir
            .join(format!("{}.json", cache_key_hash(trimmed)));
        match fs::read_to_string(&file).await {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(v) if v.is_object() => v,
                _ => Value::Null,
            },
            Err(_) => Value::Null,
        }
    }

    pub async fn save_run_cache(&self, cache_key: &str, payload: Value) -> bool {
        let trimmed = cache_key.trim();
        if trimmed.is_empty() || !payload.is_object() {
            return false;
        }
        let _guard = self.cache_lock.lock().await;
        let hash = cache_key_hash(trimmed);
        let updated_at = now_ms();
        let pins = payload
            .get("pins")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let node_runs = payload
            .get("nodeRuns")
            .filter(|v| v.is_array())
            .cloned()
            .unwrap_or_else(|| json!([]));
        let mut replay_history: Vec<Value> = payload
            .get("replayHistory")
            .and_then(|v| v.as_array())
            .map(|arr| {
                let start = arr.len().saturating_sub(40);
                arr[start..].to_vec()
            })
            .unwrap_or_default();

        let serialize = |rh: &[Value]| -> Option<String> {
            let rec = json!({
                "version": 1,
                "key": trimmed,
                "updatedAt": updated_at,
                "pins": pins,
                "nodeRuns": node_runs,
                "replayHistory": rh,
            });
            serde_json::to_string(&rec).ok()
        };

        let mut serialized = match serialize(&replay_history) {
            Some(s) => s,
            None => return false,
        };
        if serialized.len() > MAX_CACHE_BYTES {
            let start = replay_history.len().saturating_sub(10);
            replay_history = replay_history[start..].to_vec();
            serialized = match serialize(&replay_history) {
                Some(s) => s,
                None => return false,
            };
        }
        if serialized.len() > MAX_CACHE_BYTES {
            replay_history.clear();
            serialized = match serialize(&replay_history) {
                Some(s) => s,
                None => return false,
            };
        }
        if serialized.len() > MAX_CACHE_BYTES {
            return false;
        }

        let target = self.run_cache_dir.join(format!("{}.json", hash));
        if atomic_write_string(&target, &serialized, ".runcache-")
            .await
            .is_err()
        {
            return false;
        }

        let index_file = self.run_cache_dir.join("index.json");
        let mut current: Vec<Value> = match fs::read_to_string(&index_file).await {
            Ok(raw) => serde_json::from_str::<Vec<Value>>(&raw).unwrap_or_default(),
            Err(_) => Vec::new(),
        };
        current.retain(|item| item.get("hash").and_then(|v| v.as_str()) != Some(hash.as_str()));
        current.insert(
            0,
            json!({ "hash": hash, "key": trimmed, "updatedAt": updated_at }),
        );
        let evicted: Vec<Value> = if current.len() > MAX_CACHE_BLUEPRINTS {
            current.split_off(MAX_CACHE_BLUEPRINTS)
        } else {
            Vec::new()
        };
        if let Ok(idx_text) = serde_json::to_string_pretty(&current) {
            let _ = atomic_write_string(&index_file, &idx_text, ".runcache-").await;
        }
        for item in evicted {
            if let Some(h) = item.get("hash").and_then(|v| v.as_str()) {
                let _ = fs::remove_file(self.run_cache_dir.join(format!("{}.json", h))).await;
            }
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::load_or_create_master_key_hex;
    use crate::media::{is_inside_dir, resolve_authorized_preview_path};
    use crate::state::TabLocation;

    #[tokio::test]
    async fn native_stores_roundtrip_drafts_history_and_cache() {
        let dir = std::env::temp_dir().join(format!("bp-tauri-store-test-{}", Uuid::new_v4()));
        let stores = NativeStores::new(&dir);

        assert!(stores.load_drafts().await.is_null());
        assert!(stores.save_drafts(json!({ "tabs": [{ "id": "t1" }] })).await.unwrap());
        let loaded = stores.load_drafts().await;
        assert_eq!(loaded["tabs"][0]["id"], "t1");

        let hist = stores.record_run(json!({ "runId": "r1", "phase": "completed" })).await;
        assert_eq!(hist.len(), 1);
        let hist2 = stores.record_run(json!({ "runId": "r1", "phase": "failed" })).await;
        assert_eq!(hist2.len(), 1);
        assert_eq!(hist2[0]["phase"], "failed");

        assert!(stores
            .save_run_cache(
                "file:demo.bp.js",
                json!({ "pins": { "n1": { "outputs": { "a": 1 } } }, "nodeRuns": [], "replayHistory": [] })
            )
            .await);
        let cache = stores.load_run_cache("file:demo.bp.js").await;
        assert_eq!(cache["pins"]["n1"]["outputs"]["a"], 1);

        let key1 = load_or_create_master_key_hex(&dir).expect("master key created");
        assert_eq!(key1.len(), 64);
        let key2 = load_or_create_master_key_hex(&dir).expect("master key reloaded");
        assert_eq!(key1, key2);

        let _ = fs::remove_dir_all(&dir).await;
    }

    #[test]
    fn media_security_boundary_blocks_escape_and_allows_workspace() {
        let dir = std::env::temp_dir().join(format!("bp-tauri-media-test-{}", Uuid::new_v4()));
        let ws = dir.join("ws");
        let outside = dir.join("outside");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let inside_img = ws.join("ok.png");
        let outside_img = outside.join("secret.png");
        std::fs::write(&inside_img, b"PNG").unwrap();
        std::fs::write(&outside_img, b"SECRET").unwrap();

        assert!(is_inside_dir(&ws, &inside_img));
        assert!(!is_inside_dir(&ws, &outside_img));

        let loc = TabLocation {
            tab_id: "t1".to_string(),
            file: None,
            workspace: Some(ws.to_string_lossy().into_owned()),
            imported_files: vec![],
        };
        assert!(resolve_authorized_preview_path("ok.png", Some(&loc), 1024 * 1024, false).is_some());
        assert!(
            resolve_authorized_preview_path("../outside/secret.png", Some(&loc), 1024 * 1024, false)
                .is_none()
        );
        assert!(resolve_authorized_preview_path(
            &outside_img.to_string_lossy(),
            Some(&loc),
            1024 * 1024,
            false
        )
        .is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
