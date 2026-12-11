use crate::native_ui::{
    open_in_file_manager, open_native_dialog, reveal_in_file_manager, save_native_dialog,
};
use crate::plugins::NativePluginManager;
use crate::state::TabLocation;
use bp_core::compiler::{compile_document, CompileOptions};
use bp_core::crypto::sha256_hex;
use bp_core::engine::CoreRegistry;
use bp_core::script::{compile_blueprint_script, decompile_blueprint_to_script};
use bp_core::storage::atomic_write_string;
use bp_core::types::{BlueprintDoc, NodeSpec};
use bp_core::watcher::NativeFileWatcher;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex as AsyncMutex;

const RECENT_LIMIT: usize = 10;

fn is_valid_tab_id(id: &str) -> bool {
    id.len() == 36
        && id
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == '-')
}

fn path_key(file: &str) -> String {
    #[cfg(windows)]
    {
        file.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        file.to_string()
    }
}

fn ensure_blueprint_ext(basename: &str) -> String {
    let clean = if basename.trim().is_empty() {
        "蓝图.bp.js"
    } else {
        basename.trim()
    };
    if clean.to_ascii_lowercase().ends_with(".bp.js") {
        clean.to_string()
    } else if let Some(stem) = clean.strip_suffix(".js").or_else(|| clean.strip_suffix(".JS")) {
        format!("{}.bp.js", stem)
    } else {
        format!("{}.bp.js", clean)
    }
}

fn strip_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

fn mtime_ms(meta: &std::fs::Metadata) -> Option<f64> {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
}

fn canonicalize_lossy(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredLocationEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub imported_files: Vec<String>,
}

#[derive(Debug, Clone, Default)]
struct TabWatchState {
    file_key: String,
    last_notified_key: Option<String>,
    revision: u64,
    accepted_revision: u64,
}

#[derive(Default)]
struct DocumentsInner {
    locations: HashMap<String, StoredLocationEntry>,
    recent: Vec<String>,
    pending_writes: HashMap<String, HashSet<String>>,
    watch_states: HashMap<String, TabWatchState>,
}

pub struct NativeDocuments {
    file: PathBuf,
    inner: RwLock<DocumentsInner>,
    write_lock: AsyncMutex<()>,
    watcher: Mutex<Option<NativeFileWatcher>>,
}

impl NativeDocuments {
    pub fn new(user_data_dir: &Path) -> Self {
        let file = user_data_dir.join("blueprint-locations.json");
        let docs = Self {
            file,
            inner: RwLock::new(DocumentsInner::default()),
            write_lock: AsyncMutex::new(()),
            watcher: Mutex::new(None),
        };
        docs.restore_sync();
        docs
    }

    pub fn restore_sync(&self) {
        let Ok(raw) = std::fs::read_to_string(&self.file) else {
            return;
        };
        let Ok(saved) = serde_json::from_str::<Value>(&raw) else {
            return;
        };
        let mut inner = self.inner.write().unwrap();
        inner.locations.clear();
        if let Some(arr) = saved.get("locations").and_then(|v| v.as_array()) {
            for pair in arr {
                let Some(items) = pair.as_array() else { continue };
                if items.len() < 2 {
                    continue;
                }
                let Some(id) = items[0].as_str() else { continue };
                if !is_valid_tab_id(id) {
                    continue;
                }
                if let Ok(entry) = serde_json::from_value::<StoredLocationEntry>(items[1].clone()) {
                    let file_ok = entry
                        .file
                        .as_deref()
                        .map(|f| Path::new(f).is_absolute())
                        .unwrap_or(true);
                    let ws_ok = entry
                        .workspace
                        .as_deref()
                        .map(|w| Path::new(w).is_absolute())
                        .unwrap_or(true);
                    if file_ok && ws_ok {
                        inner.locations.insert(id.to_string(), entry);
                    }
                }
            }
        }
        inner.recent.clear();
        if let Some(arr) = saved.get("recent").and_then(|v| v.as_array()) {
            let mut seen = HashSet::new();
            for item in arr {
                if let Some(s) = item.as_str() {
                    if Path::new(s).is_absolute() && seen.insert(path_key(s)) {
                        inner.recent.push(s.to_string());
                        if inner.recent.len() >= RECENT_LIMIT {
                            break;
                        }
                    }
                }
            }
        }
    }

    pub fn attach_watcher(
        self: &Arc<Self>,
        app: AppHandle,
        plugins: Arc<NativePluginManager>,
    ) {
        let docs = Arc::clone(self);
        let app_cb = app.clone();
        if let Ok(w) = NativeFileWatcher::new(Arc::new(move |evt: bp_core::watcher::FileChangeEvent| {
            let tid = evt.tab_id;
            let docs_task = Arc::clone(&docs);
            let app_task = app_cb.clone();
            let plugins_task = Arc::clone(&plugins);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(160)).await;
                let reg_task = plugins_task.registry().await;
                if let Some(event) = docs_task.inspect_tab(&tid, &reg_task, false).await {
                    let _ = app_task.emit("blueprint:document-change", event);
                }
            });
        })) {
            *self.watcher.lock().unwrap() = Some(w);
            self.sync_watchers();
        }
    }

    fn sync_watchers(&self) {
        let entries: Vec<(String, PathBuf, Option<String>)> = {
            let g = self.inner.read().unwrap();
            g.locations
                .iter()
                .filter_map(|(tid, e)| {
                    e.file
                        .as_deref()
                        .map(|f| (tid.clone(), PathBuf::from(f), e.digest.clone()))
                })
                .collect()
        };
        if let Ok(wg) = self.watcher.lock() {
            if let Some(ref w) = *wg {
                for (tid, f, dig) in entries {
                    let _ = w.watch_tab(&tid, &f, dig);
                }
            }
        }
    }

    async fn persist(&self) {
        let payload = {
            let g = self.inner.read().unwrap();
            let locs: Vec<Value> = g
                .locations
                .iter()
                .map(|(k, v)| json!([k, v]))
                .collect();
            json!({
                "locations": locs,
                "recent": g.recent,
            })
        };
        if let Ok(text) = serde_json::to_string(&payload) {
            let _guard = self.write_lock.lock().await;
            let _ = atomic_write_string(&self.file, &text, ".blueprint-").await;
        }
    }

    pub fn location(&self, tab_id: &str) -> Option<TabLocation> {
        let g = self.inner.read().unwrap();
        g.locations.get(tab_id).map(|e| TabLocation {
            tab_id: tab_id.to_string(),
            file: e.file.clone(),
            workspace: e.workspace.clone(),
            imported_files: e.imported_files.clone(),
        })
    }

    pub fn list_locations_json(&self) -> Value {
        let g = self.inner.read().unwrap();
        let arr: Vec<Value> = g
            .locations
            .iter()
            .map(|(id, entry)| json!([id, entry]))
            .collect();
        Value::Array(arr)
    }

    fn tab_for_file(inner: &DocumentsInner, file: &str, except: &str) -> Option<String> {
        let target = path_key(file);
        inner.locations.iter().find_map(|(id, e)| {
            if id != except {
                if let Some(ref f) = e.file {
                    if path_key(f) == target {
                        return Some(id.clone());
                    }
                }
            }
            None
        })
    }

    fn remember_recent(inner: &mut DocumentsInner, file: &str) {
        let key = path_key(file);
        inner.recent.retain(|item| path_key(item) != key);
        inner.recent.insert(0, file.to_string());
        inner.recent.truncate(RECENT_LIMIT);
    }

    fn compile_script_text(text: &str, registry: &CoreRegistry) -> Result<BlueprintDoc, String> {
        let parsed = compile_blueprint_script(strip_bom(text), &registry.specs, true)?;
        let compiled = compile_document(
            &parsed,
            &registry.specs,
            CompileOptions {
                allow_missing_plugins: true,
                active_subgraph: None,
                extra_types: Some(&registry.custom_types),
            },
        )?;
        Ok(compiled.doc)
    }

    pub async fn recent_files(&self, registry: &CoreRegistry) -> Value {
        let snapshot: Vec<String> = {
            let g = self.inner.read().unwrap();
            g.recent.clone()
        };
        let mut kept = Vec::new();
        for filename in snapshot {
            let p = Path::new(&filename);
            if let Ok(real) = std::fs::canonicalize(p) {
                let real_str = real.to_string_lossy().into_owned();
                if path_key(&real_str) == path_key(&filename) && real.is_file() {
                    kept.push(real_str);
                }
            }
        }
        let changed = {
            let mut g = self.inner.write().unwrap();
            if g.recent.len() != kept.len() {
                g.recent = kept.clone();
                true
            } else {
                false
            }
        };
        if changed {
            self.persist().await;
        }

        let mut items = Vec::with_capacity(kept.len());
        for filename in kept {
            let p = Path::new(&filename);
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&filename)
                .to_string();
            let meta = std::fs::metadata(p).ok();
            let updated_at = meta.as_ref().and_then(mtime_ms);
            let preview = if meta.as_ref().map(|m| m.len() <= 4 * 1024 * 1024).unwrap_or(false) {
                std::fs::read_to_string(p)
                    .ok()
                    .and_then(|txt| compile_blueprint_script(strip_bom(&txt), &registry.specs, true).ok())
                    .map(|doc| summarize_blueprint_preview(&doc, &registry.specs))
            } else {
                None
            };
            items.push(json!({
                "id": path_key(&filename),
                "name": name,
                "detail": filename,
                "updatedAt": updated_at,
                "preview": preview,
            }));
        }
        Value::Array(items)
    }

    pub async fn open_dialog_and_load(
        &self,
        app: &AppHandle,
        tab_id: &str,
        registry: &CoreRegistry,
    ) -> Result<Value, String> {
        if !is_valid_tab_id(tab_id) {
            return Err("标签 ID 无效".to_string());
        }
        let res = open_native_dialog(
            app,
            &json!({
                "title": "打开蓝图",
                "properties": ["openFile"],
                "filters": [{ "name": "BP Studio 蓝图 (.bp.js)", "extensions": ["js"] }],
            }),
        )
        .await?;
        if res.get("canceled").and_then(|v| v.as_bool()).unwrap_or(true) {
            return Ok(Value::Null);
        }
        let Some(path) = res
            .get("filePaths")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_str())
        else {
            return Ok(Value::Null);
        };
        self.open_path(tab_id, Path::new(path), registry).await
    }

    pub async fn open_recent(
        &self,
        tab_id: &str,
        recent_id: &str,
        registry: &CoreRegistry,
    ) -> Result<Value, String> {
        if !is_valid_tab_id(tab_id) {
            return Err("标签 ID 无效".to_string());
        }
        let found = {
            let g = self.inner.read().unwrap();
            g.recent
                .iter()
                .find(|entry| path_key(entry) == recent_id)
                .cloned()
        };
        let Some(filename) = found else {
            return Err("此蓝图不在最近文件列表中".to_string());
        };
        let p = Path::new(&filename);
        if p.is_file() {
            return self.open_path(tab_id, p, registry).await;
        }
        {
            let mut g = self.inner.write().unwrap();
            g.recent.retain(|e| path_key(e) != recent_id);
        }
        self.persist().await;
        Err("找不到此蓝图，文件可能已移动或删除".to_string())
    }

    pub async fn open_path(
        &self,
        tab_id: &str,
        filename: &Path,
        registry: &CoreRegistry,
    ) -> Result<Value, String> {
        if !is_valid_tab_id(tab_id) {
            return Err("标签 ID 无效".to_string());
        }
        let full = std::fs::canonicalize(filename)
            .map_err(|e| format!("无法访问文件 {}：{}", filename.display(), e))?;
        let full_str = full.to_string_lossy().into_owned();
        let data = tokio::fs::read_to_string(&full)
            .await
            .map_err(|e| format!("无法读取蓝图文件：{}", e))?;
        let doc = Self::compile_script_text(&data, registry)?;
        let disk_digest = sha256_hex(&data);

        let existing_resp = {
            let mut g = self.inner.write().unwrap();
            Self::remember_recent(&mut g, &full_str);
            if let Some(prev_id) = Self::tab_for_file(&g, &full_str, tab_id) {
                let prev = g.locations.get(&prev_id).cloned().unwrap_or_default();
                let ext_mod = prev.digest.as_deref() != Some(disk_digest.as_str());
                Some(json!({
                    "tabId": prev_id,
                    "doc": doc,
                    "file": prev.file,
                    "workspace": prev.workspace,
                    "digest": prev.digest,
                    "importedFiles": prev.imported_files,
                    "diskDigest": disk_digest,
                    "externallyModified": ext_mod,
                    "alreadyOpen": true,
                }))
            } else {
                let workspace = full
                    .parent()
                    .map(|p| p.to_string_lossy().into_owned());
                let entry = StoredLocationEntry {
                    file: Some(full_str.clone()),
                    workspace: workspace.clone(),
                    digest: Some(disk_digest.clone()),
                    imported_files: Vec::new(),
                };
                g.locations.insert(tab_id.to_string(), entry);
                g.watch_states.insert(
                    tab_id.to_string(),
                    TabWatchState {
                        file_key: path_key(&full_str),
                        last_notified_key: None,
                        revision: 0,
                        accepted_revision: 0,
                    },
                );
                None
            }
        };

        self.persist().await;
        self.sync_watchers();

        if let Some(resp) = existing_resp {
            return Ok(resp);
        }

        let ws = full.parent().map(|p| p.to_string_lossy().into_owned());
        Ok(json!({
            "tabId": tab_id,
            "doc": doc,
            "file": full_str,
            "workspace": ws,
            "digest": disk_digest,
        }))
    }

    pub async fn save(
        &self,
        app: &AppHandle,
        tab_id: &str,
        raw_doc: &Value,
        save_as: bool,
        force: bool,
        registry: &CoreRegistry,
    ) -> Result<Value, String> {
        if !is_valid_tab_id(tab_id) {
            return Err("标签 ID 无效".to_string());
        }
        let parsed: BlueprintDoc =
            serde_json::from_value(raw_doc.clone()).map_err(|e| format!("蓝图格式无效：{}", e))?;
        let compiled = compile_document(
            &parsed,
            &registry.specs,
            CompileOptions {
                allow_missing_plugins: true,
                active_subgraph: None,
                extra_types: Some(&registry.custom_types),
            },
        )?;
        let doc = compiled.doc;

        let entry = {
            let g = self.inner.read().unwrap();
            g.locations.get(tab_id).cloned().unwrap_or_default()
        };

        let target: PathBuf = if save_as || entry.file.is_none() {
            let safe_name: String = if doc.name.trim().is_empty() {
                "蓝图".to_string()
            } else {
                doc.name
                    .chars()
                    .map(|c| {
                        if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                            '_'
                        } else {
                            c
                        }
                    })
                    .collect()
            };
            let default_path = entry
                .file
                .clone()
                .unwrap_or_else(|| format!("{}.bp.js", safe_name));
            let res = save_native_dialog(
                app,
                &json!({
                    "title": if save_as { "另存为" } else { "保存蓝图" },
                    "defaultPath": default_path,
                    "filters": [{ "name": "BP Studio 蓝图 (.bp.js)", "extensions": ["js"] }],
                }),
            )
            .await?;
            if res.get("canceled").and_then(|v| v.as_bool()).unwrap_or(true) {
                return Ok(Value::Null);
            }
            let Some(chosen) = res.get("filePath").and_then(|v| v.as_str()) else {
                return Ok(Value::Null);
            };
            let chosen_path = Path::new(chosen);
            let parent = chosen_path.parent().unwrap_or_else(|| Path::new("."));
            let real_parent = canonicalize_lossy(parent);
            let base = chosen_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("蓝图.bp.js");
            let candidate = real_parent.join(ensure_blueprint_ext(base));
            let final_path = std::fs::canonicalize(&candidate).unwrap_or(candidate);
            let final_str = final_path.to_string_lossy().into_owned();
            {
                let g = self.inner.read().unwrap();
                if Self::tab_for_file(&g, &final_str, tab_id).is_some() {
                    return Err("该文件已在另一个标签打开".to_string());
                }
            }
            final_path
        } else {
            let existing_path = PathBuf::from(entry.file.as_deref().unwrap());
            if let Some(ref prev_digest) = entry.digest {
                if !force {
                    let current = tokio::fs::read_to_string(&existing_path).await.ok();
                    let matches = current
                        .as_deref()
                        .map(|t| sha256_hex(t) == *prev_digest)
                        .unwrap_or(false);
                    if !matches {
                        return Err("文件已在外部改动，请另存为或重新打开".to_string());
                    }
                }
            }
            existing_path
        };

        let target_str = target.to_string_lossy().into_owned();
        let script_text = decompile_blueprint_to_script(&doc, &registry.specs, true);
        let next_digest = sha256_hex(&script_text);
        let key = path_key(&target_str);

        {
            let mut g = self.inner.write().unwrap();
            g.pending_writes
                .entry(key.clone())
                .or_default()
                .insert(next_digest.clone());
        }

        let write_res = atomic_write_string(&target, &script_text, ".blueprint-").await;

        let next_entry = {
            let mut g = self.inner.write().unwrap();
            if let Some(bucket) = g.pending_writes.get_mut(&key) {
                bucket.remove(&next_digest);
                if bucket.is_empty() {
                    g.pending_writes.remove(&key);
                }
            }
            write_res?;
            let current = g.locations.get(tab_id).cloned().unwrap_or_default();
            let ws = entry
                .workspace
                .clone()
                .or_else(|| target.parent().map(|p| p.to_string_lossy().into_owned()));
            let updated = StoredLocationEntry {
                file: Some(target_str.clone()),
                workspace: ws,
                digest: Some(next_digest.clone()),
                imported_files: current.imported_files,
            };
            g.locations.insert(tab_id.to_string(), updated.clone());
            if entry.file.as_deref().map(path_key).as_deref() != Some(key.as_str()) {
                Self::remember_recent(&mut g, &target_str);
            }
            let st = g.watch_states.entry(tab_id.to_string()).or_default();
            st.file_key = key;
            st.last_notified_key = None;
            st.accepted_revision = st.revision;
            updated
        };

        self.persist().await;
        self.sync_watchers();

        Ok(json!({
            "file": next_entry.file,
            "workspace": next_entry.workspace,
            "digest": next_entry.digest,
            "importedFiles": next_entry.imported_files,
            "doc": doc,
        }))
    }

    pub async fn reload(&self, tab_id: &str, registry: &CoreRegistry) -> Result<Value, String> {
        if !is_valid_tab_id(tab_id) {
            return Err("标签 ID 无效".to_string());
        }
        let entry = {
            let g = self.inner.read().unwrap();
            g.locations.get(tab_id).cloned().unwrap_or_default()
        };
        let Some(ref file) = entry.file else {
            return Ok(json!({
                "ok": false,
                "kind": "no-file",
                "message": "该蓝图尚未保存为本地文件",
            }));
        };
        let p = Path::new(file);
        if !p.is_file() {
            return Ok(json!({
                "ok": false,
                "kind": "missing",
                "file": file,
                "message": "找不到本地蓝图文件，文件可能已被移动或删除",
            }));
        }
        let text = match tokio::fs::read_to_string(p).await {
            Ok(t) => t,
            Err(e) => {
                return Ok(json!({
                    "ok": false,
                    "kind": "error",
                    "file": file,
                    "message": e.to_string(),
                }));
            }
        };
        let doc = match Self::compile_script_text(&text, registry) {
            Ok(d) => d,
            Err(err) => {
                return Ok(json!({
                    "ok": false,
                    "kind": "error",
                    "file": file,
                    "message": err,
                }));
            }
        };
        let disk_digest = sha256_hex(&text);
        let next_entry = {
            let mut g = self.inner.write().unwrap();
            let ws = entry
                .workspace
                .clone()
                .or_else(|| p.parent().map(|d| d.to_string_lossy().into_owned()));
            let next = StoredLocationEntry {
                file: Some(file.clone()),
                workspace: ws,
                digest: Some(disk_digest.clone()),
                imported_files: entry.imported_files.clone(),
            };
            g.locations.insert(tab_id.to_string(), next.clone());
            if let Some(st) = g.watch_states.get_mut(tab_id) {
                st.last_notified_key = None;
                st.accepted_revision = st.revision;
            }
            next
        };
        self.persist().await;
        Ok(json!({
            "ok": true,
            "tabId": tab_id,
            "doc": doc,
            "file": next_entry.file,
            "workspace": next_entry.workspace,
            "digest": next_entry.digest,
            "importedFiles": next_entry.imported_files,
        }))
    }

    pub async fn choose_workspace(&self, app: &AppHandle, tab_id: &str) -> Result<Value, String> {
        if !is_valid_tab_id(tab_id) {
            return Err("标签 ID 无效".to_string());
        }
        let current_ws = {
            let g = self.inner.read().unwrap();
            g.locations.get(tab_id).and_then(|e| e.workspace.clone())
        };
        let res = open_native_dialog(
            app,
            &json!({
                "title": "选择工作目录",
                "properties": ["openDirectory"],
                "defaultPath": current_ws,
            }),
        )
        .await?;
        if res.get("canceled").and_then(|v| v.as_bool()).unwrap_or(true) {
            return Ok(Value::Null);
        }
        let Some(chosen) = res
            .get("filePaths")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_str())
        else {
            return Ok(Value::Null);
        };
        let full = canonicalize_lossy(Path::new(chosen))
            .to_string_lossy()
            .into_owned();
        {
            let mut g = self.inner.write().unwrap();
            let entry = g.locations.entry(tab_id.to_string()).or_default();
            entry.workspace = Some(full.clone());
        }
        self.persist().await;
        Ok(Value::String(full))
    }

    pub async fn pick_input_file(&self, app: &AppHandle, tab_id: &str) -> Result<Value, String> {
        if !is_valid_tab_id(tab_id) {
            return Err("标签 ID 无效".to_string());
        }
        let current_ws = {
            let g = self.inner.read().unwrap();
            g.locations.get(tab_id).and_then(|e| e.workspace.clone())
        };
        let res = open_native_dialog(
            app,
            &json!({
                "title": "选择输入文件",
                "properties": ["openFile"],
                "defaultPath": current_ws,
            }),
        )
        .await?;
        if res.get("canceled").and_then(|v| v.as_bool()).unwrap_or(true) {
            return Ok(Value::Null);
        }
        let Some(chosen) = res
            .get("filePaths")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_str())
        else {
            return Ok(Value::Null);
        };
        let registered = self.register_file(tab_id, Path::new(chosen)).await?;
        Ok(Value::String(registered))
    }

    pub async fn register_file(&self, tab_id: &str, filename: &Path) -> Result<String, String> {
        if !is_valid_tab_id(tab_id) {
            return Err("标签 ID 无效".to_string());
        }
        let full = std::fs::canonicalize(filename)
            .map_err(|e| format!("无法访问文件：{}", e))?;
        if !full.is_file() {
            return Err("请选择一个文件".to_string());
        }
        let full_str = full.to_string_lossy().into_owned();
        let companions = collect_atlas_companions(&full);
        let changed = {
            let mut g = self.inner.write().unwrap();
            let entry = g.locations.entry(tab_id.to_string()).or_default();
            let mut existing: HashSet<String> = entry.imported_files.iter().cloned().collect();
            let mut added = false;
            for item in std::iter::once(full_str.clone()).chain(companions) {
                if existing.insert(item.clone()) {
                    entry.imported_files.push(item);
                    added = true;
                }
            }
            added
        };
        if changed {
            self.persist().await;
        }
        Ok(full_str)
    }

    pub async fn pick_json(&self, app: &AppHandle, tab_id: &str, title: Option<&str>) -> Result<Value, String> {
        let current_ws = if is_valid_tab_id(tab_id) {
            let g = self.inner.read().unwrap();
            g.locations.get(tab_id).and_then(|e| e.workspace.clone())
        } else {
            None
        };
        let res = open_native_dialog(
            app,
            &json!({
                "title": title.filter(|s| !s.trim().is_empty()).unwrap_or("导入 JSON 文件"),
                "properties": ["openFile"],
                "defaultPath": current_ws,
                "filters": [{ "name": "JSON", "extensions": ["json"] }],
            }),
        )
        .await?;
        if res.get("canceled").and_then(|v| v.as_bool()).unwrap_or(true) {
            return Ok(Value::Null);
        }
        let Some(chosen) = res
            .get("filePaths")
            .and_then(|v| v.as_array())
            .and_then(|a| a.first())
            .and_then(|v| v.as_str())
        else {
            return Ok(Value::Null);
        };
        let text = tokio::fs::read_to_string(chosen)
            .await
            .map_err(|e| format!("无法读取 JSON 文件：{}", e))?;
        let data: Value =
            serde_json::from_str(strip_bom(&text)).map_err(|e| format!("JSON 解析失败：{}", e))?;
        let name = Path::new(chosen)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("data")
            .to_string();
        Ok(json!({ "name": name, "data": data }))
    }

    pub fn reveal_tab_file(&self, tab_id: &str) -> Result<Value, String> {
        if !is_valid_tab_id(tab_id) {
            return Err("标签 ID 无效".to_string());
        }
        let entry = {
            let g = self.inner.read().unwrap();
            g.locations.get(tab_id).cloned().unwrap_or_default()
        };
        if let Some(ref f) = entry.file {
            let p = Path::new(f);
            if p.is_file() {
                reveal_in_file_manager(p)?;
                return Ok(json!({ "ok": true, "kind": "file", "path": f }));
            }
        }
        for dir_opt in [
            entry.workspace.clone(),
            entry
                .file
                .as_deref()
                .and_then(|f| Path::new(f).parent())
                .map(|p| p.to_string_lossy().into_owned()),
        ] {
            if let Some(dir) = dir_opt {
                let p = Path::new(&dir);
                if p.is_dir() {
                    open_in_file_manager(p)?;
                    return Ok(json!({ "ok": true, "kind": "directory", "path": dir }));
                }
            }
        }
        Ok(json!({
            "ok": false,
            "message": if entry.file.is_some() {
                "找不到对应的本地文件或目录，文件可能已被移动或删除"
            } else {
                "该蓝图尚未保存为本地文件，请先保存后再在文件管理器中打开"
            },
        }))
    }

    pub async fn forget(&self, tab_id: &str) -> Result<(), String> {
        if !is_valid_tab_id(tab_id) {
            return Err("标签 ID 无效".to_string());
        }
        let removed = {
            let mut g = self.inner.write().unwrap();
            g.watch_states.remove(tab_id);
            g.locations.remove(tab_id).is_some()
        };
        if removed {
            if let Ok(wg) = self.watcher.lock() {
                if let Some(ref w) = *wg {
                    w.unwatch_tab(tab_id);
                }
            }
            self.persist().await;
            self.sync_watchers();
        }
        Ok(())
    }

    pub async fn inspect_tab(
        &self,
        tab_id: &str,
        registry: &CoreRegistry,
        initial: bool,
    ) -> Option<Value> {
        let entry = {
            let g = self.inner.read().unwrap();
            g.locations.get(tab_id).cloned()
        }?;
        let file = entry.file.clone()?;
        let p = Path::new(&file);
        let key = path_key(&file);

        let meta = match tokio::fs::metadata(p).await {
            Ok(m) if m.is_file() => m,
            _ => {
                let mut g = self.inner.write().unwrap();
                let st = g.watch_states.entry(tab_id.to_string()).or_default();
                st.file_key = key;
                if st.last_notified_key.as_deref() == Some("deleted") && !initial {
                    return None;
                }
                st.last_notified_key = Some("deleted".to_string());
                st.revision += 1;
                return Some(json!({
                    "tabId": tab_id,
                    "kind": "deleted",
                    "file": file,
                    "revision": st.revision,
                    "initial": initial,
                }));
            }
        };

        let text = match tokio::fs::read_to_string(p).await {
            Ok(t) => t,
            Err(e) => {
                let mut g = self.inner.write().unwrap();
                let st = g.watch_states.entry(tab_id.to_string()).or_default();
                st.file_key = key;
                let msg = e.to_string();
                let nkey = format!("error:{}", msg);
                if st.last_notified_key.as_deref() == Some(nkey.as_str()) && !initial {
                    return None;
                }
                st.last_notified_key = Some(nkey);
                st.revision += 1;
                return Some(json!({
                    "tabId": tab_id,
                    "kind": "error",
                    "file": file,
                    "message": msg,
                    "revision": st.revision,
                    "initial": initial,
                }));
            }
        };

        let disk_digest = sha256_hex(&text);
        let is_pending = {
            let g = self.inner.read().unwrap();
            g.pending_writes
                .get(&key)
                .map(|s| s.contains(&disk_digest))
                .unwrap_or(false)
        };
        if is_pending || entry.digest.as_deref() == Some(disk_digest.as_str()) {
            let mut g = self.inner.write().unwrap();
            let st = g.watch_states.entry(tab_id.to_string()).or_default();
            st.file_key = key;
            if st.last_notified_key.is_some() {
                st.last_notified_key = None;
                st.revision += 1;
                return Some(json!({
                    "tabId": tab_id,
                    "kind": "reverted",
                    "file": file,
                    "digest": disk_digest,
                    "revision": st.revision,
                    "initial": initial,
                }));
            }
            return None;
        }

        let mt = mtime_ms(&meta);
        match Self::compile_script_text(&text, registry) {
            Ok(doc) => {
                let mut g = self.inner.write().unwrap();
                let st = g.watch_states.entry(tab_id.to_string()).or_default();
                st.file_key = key;
                let nkey = format!("modified:{}", disk_digest);
                if st.last_notified_key.as_deref() == Some(nkey.as_str()) && !initial {
                    return None;
                }
                st.last_notified_key = Some(nkey);
                st.revision += 1;
                let ws = entry
                    .workspace
                    .clone()
                    .or_else(|| p.parent().map(|d| d.to_string_lossy().into_owned()));
                Some(json!({
                    "tabId": tab_id,
                    "kind": "modified",
                    "file": file,
                    "workspace": ws,
                    "doc": doc,
                    "digest": disk_digest,
                    "mtimeMs": mt,
                    "hadBaseline": entry.digest.is_some(),
                    "revision": st.revision,
                    "initial": initial,
                }))
            }
            Err(err) => {
                let mut g = self.inner.write().unwrap();
                let st = g.watch_states.entry(tab_id.to_string()).or_default();
                st.file_key = key;
                let nkey = format!("error:{}", disk_digest);
                if st.last_notified_key.as_deref() == Some(nkey.as_str()) && !initial {
                    return None;
                }
                st.last_notified_key = Some(nkey);
                st.revision += 1;
                Some(json!({
                    "tabId": tab_id,
                    "kind": "error",
                    "file": file,
                    "message": err,
                    "revision": st.revision,
                    "initial": initial,
                }))
            }
        }
    }

    pub async fn sync_tab_files(
        &self,
        tab_ids: Option<&Vec<String>>,
        registry: &CoreRegistry,
    ) -> Value {
        self.sync_watchers();
        let targets: Vec<String> = {
            let g = self.inner.read().unwrap();
            match tab_ids {
                Some(list) => list
                    .iter()
                    .filter(|id| g.locations.get(*id).and_then(|e| e.file.as_ref()).is_some())
                    .cloned()
                    .collect(),
                None => g
                    .locations
                    .iter()
                    .filter_map(|(id, e)| e.file.as_ref().map(|_| id.clone()))
                    .collect(),
            }
        };
        let mut events = Vec::new();
        for tid in targets {
            if let Some(evt) = self.inspect_tab(&tid, registry, true).await {
                events.push(evt);
            }
        }
        Value::Array(events)
    }

    pub async fn check_all_and_emit(&self, app: &AppHandle, registry: &CoreRegistry) {
        self.sync_watchers();
        let targets: Vec<String> = {
            let g = self.inner.read().unwrap();
            g.locations
                .iter()
                .filter_map(|(id, e)| e.file.as_ref().map(|_| id.clone()))
                .collect()
        };
        for tid in targets {
            if let Some(evt) = self.inspect_tab(&tid, registry, false).await {
                let _ = app.emit("blueprint:document-change", evt);
            }
        }
    }

    pub async fn acknowledge_tab_sync(
        &self,
        tab_id: &str,
        disk_digest: &str,
        revision: Option<u64>,
    ) -> bool {
        if !is_valid_tab_id(tab_id) || disk_digest.is_empty() {
            return false;
        }
        let changed = {
            let mut g = self.inner.write().unwrap();
            if let Some(rev) = revision {
                let st = g.watch_states.entry(tab_id.to_string()).or_default();
                if rev < st.accepted_revision {
                    return false;
                }
                st.accepted_revision = rev;
            }
            let Some(entry) = g.locations.get_mut(tab_id) else {
                return false;
            };
            if entry.file.is_none() {
                return false;
            }
            let updated = entry.digest.as_deref() != Some(disk_digest);
            entry.digest = Some(disk_digest.to_string());
            if let Some(st) = g.watch_states.get_mut(tab_id) {
                if st.last_notified_key.as_deref() == Some(&format!("modified:{}", disk_digest)) {
                    st.last_notified_key = None;
                }
            }
            updated
        };
        if changed {
            if let Ok(wg) = self.watcher.lock() {
                if let Some(ref w) = *wg {
                    w.acknowledge_digest(tab_id, disk_digest);
                }
            }
            self.persist().await;
        }
        true
    }

    /// Imports dropped / picked files: `.bp.js` opens as projects; other files become nodes according to
    /// every registered node's `fileImport` rule (builtin and external plugins), including plugin
    /// `matchJson` matchers (pre-resolved into `json_matches`) and drop-onto-node `targetUpdate`.
    pub async fn import_files(
        &self,
        tab_id: &str,
        files: &[Value],
        registry: &CoreRegistry,
        json_matches: &HashMap<String, Value>,
        target: Option<&Value>,
    ) -> Result<Value, String> {
        let mut projects = Vec::new();
        let mut nodes = Vec::new();
        let mut errors = Vec::new();
        let mut target_update = Value::Null;
        let ws_opt = self.location(tab_id).and_then(|l| l.workspace);

        // Extension -> (typeId, field); builtin nodes win over plugins for the same extension.
        let mut specs: Vec<&bp_core::types::NodeSpec> = registry.specs.values().collect();
        specs.sort_by(|x, y| (x.plugin_id.is_some(), &x.id).cmp(&(y.plugin_id.is_some(), &y.id)));
        let mut ext_rules: HashMap<String, (String, String)> = HashMap::new();
        let mut fallback: Option<(String, String)> = None;
        for spec in &specs {
            let Some(rule) = spec.file_import.as_ref() else { continue };
            let field = rule.get("field").and_then(|v| v.as_str()).unwrap_or("path").to_string();
            if rule.get("fallback").and_then(|v| v.as_bool()) == Some(true) && fallback.is_none() {
                fallback = Some((spec.id.clone(), field.clone()));
            }
            for e in rule.get("extensions").and_then(|v| v.as_array()).cloned().unwrap_or_default() {
                if let Some(ext) = e.as_str() {
                    let key = ext.trim().trim_start_matches('.').to_ascii_lowercase();
                    if !key.is_empty() {
                        ext_rules.entry(key).or_insert_with(|| (spec.id.clone(), field.clone()));
                    }
                }
            }
        }
        let target_type = target.and_then(|t| t.get("typeId")).and_then(|v| v.as_str());
        let excluded: HashSet<String> = target
            .and_then(|t| t.get("excludedFields"))
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
            .unwrap_or_default();
        let target_rule = target_type
            .and_then(|tid| registry.specs.get(tid))
            .and_then(|s| s.file_import.clone());

        for (index, item) in files.iter().enumerate() {
            let full_str = item
                .get("filename")
                .or_else(|| item.get("path"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            if full_str.is_empty() {
                continue;
            }
            let p = Path::new(full_str);
            let lower = full_str.to_ascii_lowercase();
            let stem = p
                .file_name()
                .and_then(|s| s.to_str())
                .map(|n| n.split('.').next().unwrap_or(n).to_string())
                .unwrap_or_else(|| "文件".to_string());

            if lower.ends_with(".bp.js") {
                match self.open_path(tab_id, p, registry).await {
                    Ok(opened) => projects.push(opened),
                    Err(e) => errors.push(format!("{}：{}", full_str, e)),
                }
                continue;
            }

            let mut to_register = vec![full_str.to_string()];
            to_register.extend(collect_atlas_companions(p));
            {
                let mut g = self.inner.write().unwrap();
                let entry = g.locations.entry(tab_id.to_string()).or_default();
                for reg_path in to_register {
                    if !entry.imported_files.iter().any(|x| x == &reg_path) {
                        entry.imported_files.push(reg_path);
                    }
                }
            }

            let display_path = ws_opt
                .as_deref()
                .and_then(|ws| {
                    let ws_p = std::fs::canonicalize(ws).unwrap_or_else(|_| PathBuf::from(ws));
                    let file_p = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
                    file_p
                        .strip_prefix(&ws_p)
                        .ok()
                        .map(|rel| rel.to_string_lossy().replace('\\', "/"))
                })
                .unwrap_or_else(|| full_str.to_string());
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();

            // Drop onto an existing node: update its import field instead of creating a node.
            if index == 0 && target_update.is_null() {
                if let (Some(tid), Some(rule)) = (target_type, target_rule.as_ref()) {
                    let json_hit = json_matches.get(full_str).filter(|m| m.get("typeId").and_then(|v| v.as_str()) == Some(tid));
                    if let Some(hit) = json_hit {
                        target_update = json!({
                            "config": hit.get("config").cloned().unwrap_or_else(|| json!({})),
                            "name": hit.get("name").cloned().unwrap_or(Value::Null),
                        });
                        continue;
                    }
                    let field = rule.get("field").and_then(|v| v.as_str()).unwrap_or("");
                    let ext_ok = rule
                        .get("extensions")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().any(|x| x.as_str().map(|s| s.trim_start_matches('.').eq_ignore_ascii_case(&ext)).unwrap_or(false)))
                        .unwrap_or(false)
                        || rule.get("fallback").and_then(|v| v.as_bool()) == Some(true);
                    if !field.is_empty() && !excluded.contains(field) && ext_ok {
                        let mut cfg = serde_json::Map::new();
                        cfg.insert(field.to_string(), Value::String(display_path.clone()));
                        target_update = json!({ "config": cfg });
                        continue;
                    }
                }
            }

            if let Some(hit) = json_matches.get(full_str) {
                nodes.push(json!({
                    "typeId": hit.get("typeId").cloned().unwrap_or(Value::Null),
                    "config": hit.get("config").cloned().unwrap_or_else(|| json!({})),
                    "name": hit.get("name").cloned().unwrap_or_else(|| json!(stem)),
                }));
                continue;
            }
            let rule = ext_rules.get(&ext).cloned().or_else(|| fallback.clone());
            let Some((type_id, field_key)) = rule else {
                errors.push(format!("{}：没有节点可以导入该类型的文件", full_str));
                continue;
            };
            let mut cfg = serde_json::Map::new();
            cfg.insert(field_key, Value::String(display_path));
            nodes.push(json!({ "typeId": type_id, "config": cfg, "name": stem }));
        }

        self.persist().await;
        Ok(json!({
            "projects": projects,
            "nodes": nodes,
            "errors": errors,
            "targetUpdate": target_update,
        }))
    }

    /// Shows the native multi-file picker and returns `[{ filename }]` (None when cancelled).
    pub async fn pick_import_paths(&self, app: &AppHandle, tab_id: &str) -> Result<Option<Vec<Value>>, String> {
        let default_path = self.location(tab_id).and_then(|l| l.workspace);
        let mut params = json!({
            "title": "导入文件到画布",
            "properties": ["openFile", "multiSelections"],
        });
        if let Some(dp) = default_path {
            params["defaultPath"] = Value::String(dp);
        }
        let picked = open_native_dialog(app, &params).await?;
        if picked.get("canceled").and_then(|v| v.as_bool()) == Some(true) {
            return Ok(None);
        }
        let paths: Vec<Value> = picked
            .get("filePaths")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| json!({ "filename": s }))).collect())
            .unwrap_or_default();
        Ok(if paths.is_empty() { None } else { Some(paths) })
    }
}

fn collect_atlas_companions(full: &Path) -> Vec<String> {
    let ext = full
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| format!(".{}", s.to_ascii_lowercase()))
        .unwrap_or_default();
    if !matches!(ext.as_str(), ".skel" | ".json" | ".atlas" | ".txt") {
        return Vec::new();
    }
    let Some(dir) = full.parent() else {
        return Vec::new();
    };
    let Ok(real_dir) = std::fs::canonicalize(dir) else {
        return Vec::new();
    };
    let full_str = full.to_string_lossy().into_owned();
    let stem_raw = full
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let stem = stem_raw
        .strip_suffix(".atlas")
        .or_else(|| stem_raw.strip_suffix(".ATLAS"))
        .unwrap_or(stem_raw);
    let is_atlas = ext == ".atlas" || full_str.to_ascii_lowercase().ends_with(".atlas.txt");
    let candidates: Vec<PathBuf> = if is_atlas {
        vec![full.to_path_buf()]
    } else {
        vec![
            real_dir.join(format!("{}.atlas", stem)),
            real_dir.join(format!("{}.atlas.txt", stem)),
        ]
    };
    let mut companions = Vec::new();
    let mut atlas_file: Option<PathBuf> = None;
    for cand in candidates {
        if let Ok(real) = std::fs::canonicalize(&cand) {
            if real.starts_with(&real_dir) && real.is_file() {
                if real != full {
                    companions.push(real.to_string_lossy().into_owned());
                }
                atlas_file = Some(real);
                break;
            }
        }
    }
    let Some(atlas_path) = atlas_file else {
        return companions;
    };
    let Ok(raw) = std::fs::read_to_string(&atlas_path) else {
        return companions;
    };
    if raw.is_empty() || raw.len() > 4 * 1024 * 1024 {
        return companions;
    }
    let mut seen: HashSet<String> = std::iter::once(full_str)
        .chain(companions.iter().cloned())
        .collect();
    for line in raw.lines() {
        let t = line.trim();
        if t.is_empty() || t.contains(':') {
            continue;
        }
        let lower = t.to_ascii_lowercase();
        if !(lower.ends_with(".png")
            || lower.ends_with(".webp")
            || lower.ends_with(".jpg")
            || lower.ends_with(".jpeg"))
        {
            continue;
        }
        if let Some(base) = Path::new(t).file_name() {
            let cand = real_dir.join(base);
            if let Ok(real) = std::fs::canonicalize(&cand) {
                let s = real.to_string_lossy().into_owned();
                if real.starts_with(&real_dir) && real.is_file() && seen.insert(s.clone()) {
                    companions.push(s);
                }
            }
        }
    }
    companions
}

pub(crate) fn summarize_blueprint_preview(doc: &BlueprintDoc, specs: &HashMap<String, NodeSpec>) -> Value {
    let mut trigger_kinds = HashSet::new();
    let mut side_effect = 0usize;
    let mut cost = 0usize;
    let mut gate = 0usize;
    let mut nodes_out = Vec::new();
    let mut kept_ids = HashSet::new();
    let mut node_specs_by_id: HashMap<&str, Option<&NodeSpec>> = HashMap::new();

    for node in &doc.nodes {
        let spec = specs.get(&node.type_id);
        node_specs_by_id.insert(node.id.as_str(), spec);
        let trigger_kind = if spec.map(|s| s.trigger).unwrap_or(false) {
            if node.type_id.contains("git") {
                Some("git")
            } else if node.type_id.contains("cron") {
                Some("cron")
            } else {
                Some("custom")
            }
        } else {
            None
        };
        if let Some(tk) = trigger_kind {
            trigger_kinds.insert(tk.to_string());
        }
        let audit_tier = bp_core::types::resolve_audit_tier(node, spec);
        match audit_tier.as_str() {
            "side-effect" => side_effect += 1,
            "cost" => cost += 1,
            "gate" => gate += 1,
            _ => {}
        }
        if nodes_out.len() < 64 {
            let in_count = spec.map(|s| s.inputs.len()).unwrap_or(0)
                + node.custom.len()
                + usize::from(spec.and_then(|s| s.variable_access.as_deref()) == Some("set"));
            let out_count = spec.map(|s| s.outputs.len()).unwrap_or(0)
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
                "auditTier": audit_tier,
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
        "riskCounts": {
            "sideEffect": side_effect,
            "cost": cost,
            "gate": gate,
        },
        "nodes": nodes_out,
        "edges": edges_out,
    })
}

#[allow(dead_code)]
fn _keep_system_time_used() -> SystemTime {
    SystemTime::now()
}
