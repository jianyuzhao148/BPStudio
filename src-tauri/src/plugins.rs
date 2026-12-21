use crate::settings::NativeServiceSettings;
use bp_core::catalog::{builtin_catalog_value, create_hydrated_builtin_registry};
use bp_core::engine::CoreRegistry;
use crate::frame_worker::FrameWorker;
use bp_core::ext_plugin::{discover_plugin_dirs, worker_capability, StdioPluginProcess};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tauri::AppHandle;
use tokio::sync::{Mutex, OnceCell, RwLock, RwLockReadGuard};

struct LoadedPluginsState {
    registry: Arc<CoreRegistry>,
    catalog: Value,
    status: Value,
    processes: HashMap<String, Arc<StdioPluginProcess>>,
    node_owner: HashMap<String, String>,
}

/// Pure-Rust language-agnostic external plugin manager for Tauri v2.
pub struct NativePluginManager {
    settings: Arc<NativeServiceSettings>,
    initialized: OnceCell<()>,
    reload_lock: Mutex<()>,
    inner: RwLock<LoadedPluginsState>,
    pub frame_worker: Arc<FrameWorker>,
}

impl NativePluginManager {
    pub fn new(settings: Arc<NativeServiceSettings>) -> Self {
        Self {
            inner: RwLock::new(LoadedPluginsState {
                registry: Arc::new(create_hydrated_builtin_registry()),
                catalog: builtin_catalog_value(),
                status: settings.builtin_plugin_status(&settings.runtime()),
                processes: HashMap::new(),
                node_owner: HashMap::new(),
            }),
            settings,
            initialized: OnceCell::new(),
            reload_lock: Mutex::new(()),
            frame_worker: Arc::new(FrameWorker::default()),
        }
    }

    pub fn attach_app(&self, app: AppHandle) {
        self.frame_worker.attach(app);
    }

    // Startup and the first renderer request may race. Both must observe the
    // same completed scan, including any errors from individual plugins.
    pub async fn initialize(&self) {
        self.initialized.get_or_init(|| async {
            self.scan().await;
        }).await;
    }

    async fn loaded(&self) -> RwLockReadGuard<'_, LoadedPluginsState> {
        self.initialize().await;
        self.inner.read().await
    }

    pub async fn registry(&self) -> Arc<CoreRegistry> {
        let mut registry = self.loaded().await.registry.clone();
        // A closed worker must not pass the next run's preflight.
        if !registry.services.is_empty() && !self.frame_worker.connected() {
            Arc::make_mut(&mut registry).services.retain(|k, _| !k.starts_with("web:"));
        }
        registry
    }

    pub async fn preview_bundle(&self, id: &str) -> Result<String, String> {
        let proc = self.loaded().await.processes.get(id).cloned().ok_or("插件未启用")?;
        proc.web_bundle("preview").await
    }

    pub async fn catalog(&self) -> Value {
        self.loaded().await.catalog.clone()
    }

    pub async fn status(&self) -> Value {
        self.loaded().await.status.clone()
    }

    /// Live plugin processes (for custom trigger drivers).
    pub async fn processes(&self) -> Vec<Arc<StdioPluginProcess>> {
        self.loaded().await.processes.values().cloned().collect()
    }

    pub async fn inspect_external_node(&self, type_id: &str, config: &Value) -> Option<Value> {
        let proc = {
            let g = self.loaded().await;
            let pid = g.node_owner.get(type_id)?;
            g.processes.get(pid)?.clone()
        };
        proc.inspect_node(type_id, config).await.ok().filter(|v| !v.is_null())
    }

    pub async fn probe_external_plugin(
        &self,
        plugin_id: &str,
        probe_id: &str,
        settings: &Value,
    ) -> Result<Value, String> {
        let proc = {
            let g = self.loaded().await;
            g.processes
                .get(plugin_id)
                .cloned()
                .ok_or_else(|| format!("未找到已启用的外部扩展：{}", plugin_id))?
        };
        proc.run_probe(probe_id, settings).await
    }

    /// Asks every plugin node declaring `fileImport.matchJson` whether a JSON file belongs to it.
    pub async fn match_json_file(&self, filename: &str, json_value: &Value, only_type: Option<&str>) -> Option<Value> {
        let candidates: Vec<(String, Arc<StdioPluginProcess>)> = {
            let g = self.loaded().await;
            g.registry
                .specs
                .values()
                .filter(|s| {
                    s.file_import
                        .as_ref()
                        .and_then(|f| f.get("matchJson"))
                        .map(|v| v.as_bool() == Some(true))
                        .unwrap_or(false)
                })
                .filter(|s| only_type.map(|t| t == s.id).unwrap_or(true))
                .filter_map(|s| {
                    let pid = g.node_owner.get(&s.id)?;
                    Some((s.id.clone(), g.processes.get(pid)?.clone()))
                })
                .collect()
        };
        let base = std::path::Path::new(filename)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(filename)
            .to_string();
        for (type_id, proc) in candidates {
            if let Some(hit) = proc.match_json_file(&type_id, &base, json_value).await {
                return Some(hit);
            }
        }
        None
    }

    /// Pushes saved plugin configs (secrets decrypted) into running plugin processes.
    pub async fn apply_plugin_configs(&self, settings: &NativeServiceSettings) {
        let cfgs = settings.runtime().plugin_configs;
        let g = self.loaded().await;
        for (pid, proc) in &g.processes {
            proc.set_plugin_config(&cfgs.get(pid).cloned().unwrap_or_default());
        }
    }

    pub async fn shutdown_all(&self) {
        let procs: Vec<Arc<StdioPluginProcess>> = {
            let mut g = self.inner.write().await;
            g.node_owner.clear();
            g.processes.drain().map(|(_, p)| p).collect()
        };
        for proc in procs {
            proc.shutdown().await;
        }
    }

    /// Rescans plugin directories, validates `manifest.json` v2, applies the trust policy, spawns
    /// trusted plugins (any language) and rebuilds the live `CoreRegistry` + merged UI catalog.
    pub async fn reload(&self) -> Value {
        self.initialize().await;
        let _guard = self.reload_lock.lock().await;
        self.scan().await
    }

    async fn scan(&self) -> Value {
        let settings = &self.settings;
        self.shutdown_all().await;
        self.frame_worker.reset().await;

        let rt = settings.runtime();
        let trusted: HashSet<String> = rt.trusted_plugin_ids.iter().cloned().collect();
        let disabled: HashSet<String> = rt.disabled_plugin_ids.iter().cloned().collect();
        let dirs = settings.plugin_dirs(&rt);
        let (discovered, disc_errors) = discover_plugin_dirs(&dirs, "desktop");

        let mut next_reg = create_hydrated_builtin_registry();
        let mut next_catalog = builtin_catalog_value();
        let mut next_procs: HashMap<String, Arc<StdioPluginProcess>> = HashMap::new();
        let mut next_owner: HashMap<String, String> = HashMap::new();
        let mut external_entries: Vec<Value> = Vec::new();
        let mut errors_out: Vec<Value> = disc_errors
            .into_iter()
            .map(|msg| json!({ "dir": "", "pluginId": "", "message": msg }))
            .collect();

        if let Some(dir) = &rt.plugin_directory {
            if let Err(err) = std::fs::read_dir(dir) {
                errors_out.push(json!({ "dir": dir, "message": format!("插件目录不可用，请重新选择（{}）", err) }));
            }
        }
        let mut seen_ids = HashSet::new();
        for item in discovered {
            let pid = item.manifest.id.clone();
            if !seen_ids.insert(pid.clone()) {
                errors_out.push(json!({
                    "pluginId": pid,
                    "message": format!("已发现相同 ID 的插件，跳过 {}", item.dir.display()),
                }));
                continue;
            }
            let base_entry = |status: &str, err: &str, extra: Value| {
                let mut v = json!({
                    "id": item.manifest.id,
                    "name": item.manifest.name,
                    "version": item.manifest.version,
                    "namespace": item.manifest.namespace,
                    "description": item.manifest.description,
                    "permissions": item.manifest.permissions,
                    "targets": item.manifest.targets,
                    "repository": item.manifest.repository,
                    "dir": item.dir.to_string_lossy(),
                    "status": status,
                    "error": err,
                    "warnings": item.warnings,
                    "source": "external",
                });
                if let (Some(dst), Some(src)) = (v.as_object_mut(), extra.as_object()) {
                    for (k, val) in src {
                        dst.insert(k.clone(), val.clone());
                    }
                }
                v
            };

            if disabled.contains(&pid) {
                external_entries.push(base_entry("disabled", "", json!({})));
                continue;
            }
            if !rt.allow_external_plugins && !trusted.contains(&pid) {
                external_entries.push(base_entry("untrusted", "", json!({})));
                continue;
            }

            match StdioPluginProcess::spawn(item.launch.clone()).await {
                Ok(proc) => {
                    proc.set_plugin_config(&rt.plugin_configs.get(&pid).cloned().unwrap_or_default());
                    proc.register_into(&mut next_reg);
                    proc.merge_into_catalog(&mut next_catalog);
                    let node_ids: Vec<String> = proc.manifest.nodes.iter().map(|n| n.id.clone()).collect();
                    for nid in &node_ids {
                        next_owner.insert(nid.clone(), pid.clone());
                    }
                    external_entries.push(base_entry(
                        "loaded",
                        "",
                        json!({
                            "nodeIds": node_ids,
                            "nodeCount": node_ids.len(),
                            "settings": proc.manifest.settings,
                            "probes": proc.manifest.probes,
                            "triggers": proc.manifest.triggers,
                        }),
                    ));
                    next_procs.insert(pid.clone(), proc);
                }
                Err(err) => {
                    errors_out.push(json!({
                        "dir": item.dir.to_string_lossy(),
                        "pluginId": pid,
                        "message": err,
                    }));
                    external_entries.push(base_entry("error", &err, json!({})));
                }
            }
        }

        for (id, proc) in &next_procs {
            let key = worker_capability(id);
            if !proc.manifest.nodes.iter().any(|node| node.execution_requirements.iter().any(|r| r.capability == key)) {
                continue;
            }
            let service = async {
                let bundle = proc.web_bundle("worker").await?;
                self.frame_worker.install(id, bundle).await
            }.await;
            match service {
                Ok(service) => { next_reg.services.insert(key, service); }
                Err(message) => errors_out.push(json!({"pluginId":id,"message":message,"capability":key})),
            }
        }

        let mut status = settings.builtin_plugin_status(&rt);
        if let Some(obj) = status.as_object_mut() {
            obj.insert("external".into(), Value::Array(external_entries));
            obj.insert("errors".into(), Value::Array(errors_out.clone()));
        }
        if let Some(obj) = next_catalog.as_object_mut() {
            obj.insert("pluginErrors".into(), Value::Array(errors_out));
        }

        let ret = json!({ "status": status.clone(), "catalog": next_catalog.clone() });
        let mut g = self.inner.write().await;
        *g = LoadedPluginsState {
            registry: Arc::new(next_reg),
            catalog: next_catalog,
            status,
            processes: next_procs,
            node_owner: next_owner,
        };
        ret
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn plugin_directory_can_be_switched_persisted_and_reset_without_changing_trust() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let custom = root.join("外部 plugins");
        let plugin = custom.join("sample");
        std::fs::create_dir_all(&plugin).unwrap();
        let manifest = plugin.join("manifest.json");
        std::fs::write(&manifest, json!({
            "manifestVersion": 2, "id": "directory-test", "namespace": "dirtest",
            "name": "Test", "version": "1.0.0", "entry": "index.cjs",
            "targets": ["desktop"], "permissions": [],
        }).to_string()).unwrap();
        std::fs::write(plugin.join("index.cjs"), "").unwrap();
        let settings = Arc::new(NativeServiceSettings::new(root.clone(), None));
        let manager = NativePluginManager::new(settings.clone());
        let default_dir = root.join("plugins");
        assert_eq!(manager.status().await["pluginDirs"][0], json!(default_dir));
        settings.save_patch(&json!({
            "plugins": { "directory": format!(" \"{}\" ", custom.display()) }
        })).await.unwrap();
        let status = manager.reload().await["status"].clone();
        assert_eq!(status["pluginDirs"][0], json!(custom));
        assert_eq!(status["external"][0]["id"], "directory-test");
        assert_eq!(status["external"][0]["status"], "untrusted");
        assert_eq!(settings.plugin_dir_to_open().await.unwrap(), custom);
        assert!(!default_dir.exists());

        for invalid in [json!("relative"), json!(manifest), json!(root.join("missing")), json!(42)] {
            assert!(settings.save_patch(&json!({ "plugins": { "directory": invalid } })).await.is_err());
            assert_eq!(settings.runtime().plugin_directory.as_ref(), Some(&custom));
        }
        settings.save_patch(&json!({ "plugins": { "disabledIds": ["directory-test"] } })).await.unwrap();
        let restored = Arc::new(NativeServiceSettings::new(root.clone(), None));
        let reopened = NativePluginManager::new(restored.clone());
        let status = reopened.status().await;
        assert_eq!(status["policy"]["directory"], json!(custom));
        assert_eq!(status["external"][0]["status"], "disabled");
        restored.save_patch(&json!({ "plugins": { "directory": plugin } })).await.unwrap();
        assert_eq!(reopened.reload().await["status"]["external"][0]["status"], "disabled");
        std::fs::remove_dir_all(&plugin).unwrap();
        assert!(reopened.reload().await["status"]["errors"].to_string().contains("插件目录不可用"));
        assert!(restored.plugin_dir_to_open().await.is_err());
        assert!(!plugin.exists());
        restored.save_patch(&json!({ "plugins": { "directory": "" } })).await.unwrap();
        let status = reopened.reload().await["status"].clone();
        assert_eq!(status["pluginDirs"][0], json!(default_dir));
        assert_eq!(status["policy"]["disabledIds"], json!(["directory-test"]));
        assert_eq!(restored.plugin_dir_to_open().await.unwrap(), default_dir);
        assert!(default_dir.is_dir());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn first_catalog_waits_for_scan_and_manual_reload_still_refreshes() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let plugin = dir.join("plugins").join("broken-startup-fixture");
        std::fs::create_dir_all(&plugin).unwrap();
        let manifest = plugin.join("manifest.json");
        std::fs::write(&manifest, "{").unwrap();
        let settings = Arc::new(NativeServiceSettings::new(dir.clone(), None));
        let manager = NativePluginManager::new(settings);
        let (catalog, _, status, registry) = tokio::join!(
            manager.catalog(),
            manager.initialize(),
            manager.status(),
            manager.registry()
        );
        assert!(catalog["pluginErrors"].to_string().contains("broken-startup-fixture"));
        assert_eq!(catalog["pluginErrors"], status["errors"]);
        assert!(!registry.specs.is_empty());

        std::fs::remove_file(manifest).unwrap();
        manager.initialize().await;
        assert!(Arc::ptr_eq(&registry, &manager.registry().await));
        let refreshed = manager.reload().await;
        assert!(!refreshed["catalog"]["pluginErrors"].to_string().contains("broken-startup-fixture"));
        assert_eq!(manager.catalog().await, refreshed["catalog"]);
        manager.shutdown_all().await;
        std::fs::remove_dir_all(dir).unwrap();
    }
}
