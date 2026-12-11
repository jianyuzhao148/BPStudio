use crate::settings::NativeServiceSettings;
use bp_core::catalog::{builtin_catalog_value, create_hydrated_builtin_registry};
use bp_core::engine::CoreRegistry;
use bp_core::ext_plugin::{discover_plugin_dirs, HostUiHandler, StdioPluginProcess};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::{oneshot, RwLock};
use uuid::Uuid;

struct LoadedPluginsState {
    registry: Arc<CoreRegistry>,
    catalog: Value,
    status: Value,
    processes: HashMap<String, Arc<StdioPluginProcess>>,
    node_owner: HashMap<String, String>,
}

/// Pending WebView render requests (`host.renderModel3dFrames` -> renderer -> `resolve-render-model3d`).
#[derive(Default)]
pub struct RenderBridge {
    pending: std::sync::Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
}

impl RenderBridge {
    pub fn resolve(&self, request_id: &str, response: &Value) -> bool {
        let Some(tx) = self.pending.lock().unwrap().remove(request_id) else {
            return false;
        };
        let res = if response.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            Ok(response.get("result").cloned().unwrap_or(Value::Null))
        } else {
            Err(response
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("3D 离屏渲染失败")
                .to_string())
        };
        let _ = tx.send(res);
        true
    }

    pub fn handler(self: &Arc<Self>, app: AppHandle) -> HostUiHandler {
        let bridge = Arc::clone(self);
        Arc::new(move |method: String, payload: Value| {
            let bridge = Arc::clone(&bridge);
            let app = app.clone();
            Box::pin(async move {
                if method != "renderModel3d" {
                    return Err(format!("宿主界面不支持：{}", method));
                }
                let request_id = Uuid::new_v4().to_string();
                let (tx, rx) = oneshot::channel();
                bridge.pending.lock().unwrap().insert(request_id.clone(), tx);
                app.emit(
                    "blueprint:render-model3d",
                    json!({ "requestId": request_id, "payload": payload }),
                )
                .map_err(|e| format!("无法派发 3D 渲染请求：{}", e))?;
                match tokio::time::timeout(Duration::from_secs(1800), rx).await {
                    Ok(Ok(r)) => r,
                    Ok(Err(_)) => Err("3D 渲染请求已取消".to_string()),
                    Err(_) => {
                        bridge.pending.lock().unwrap().remove(&request_id);
                        Err("3D 离屏渲染超时".to_string())
                    }
                }
            })
        })
    }
}

/// Pure-Rust language-agnostic external plugin manager for Tauri v2.
pub struct NativePluginManager {
    inner: RwLock<LoadedPluginsState>,
    ui_handler: std::sync::RwLock<Option<HostUiHandler>>,
    pub render_bridge: Arc<RenderBridge>,
}

impl NativePluginManager {
    pub fn new(settings: &NativeServiceSettings) -> Self {
        Self {
            inner: RwLock::new(LoadedPluginsState {
                registry: Arc::new(create_hydrated_builtin_registry()),
                catalog: builtin_catalog_value(),
                status: settings.builtin_plugin_status(),
                processes: HashMap::new(),
                node_owner: HashMap::new(),
            }),
            ui_handler: std::sync::RwLock::new(None),
            render_bridge: Arc::new(RenderBridge::default()),
        }
    }

    pub fn attach_app(&self, app: AppHandle) {
        *self.ui_handler.write().unwrap() = Some(self.render_bridge.handler(app));
    }

    pub async fn registry(&self) -> Arc<CoreRegistry> {
        self.inner.read().await.registry.clone()
    }

    pub async fn catalog(&self) -> Value {
        self.inner.read().await.catalog.clone()
    }

    pub async fn status(&self) -> Value {
        self.inner.read().await.status.clone()
    }

    /// Live plugin processes (for custom trigger drivers).
    pub async fn processes(&self) -> Vec<Arc<StdioPluginProcess>> {
        self.inner.read().await.processes.values().cloned().collect()
    }

    pub async fn inspect_external_node(&self, type_id: &str, config: &Value) -> Option<Value> {
        let proc = {
            let g = self.inner.read().await;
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
            let g = self.inner.read().await;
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
            let g = self.inner.read().await;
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
        let g = self.inner.read().await;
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
    pub async fn reload(&self, settings: &NativeServiceSettings) -> Value {
        self.shutdown_all().await;

        let rt = settings.runtime();
        let trusted: HashSet<String> = rt.trusted_plugin_ids.iter().cloned().collect();
        let disabled: HashSet<String> = rt.disabled_plugin_ids.iter().cloned().collect();
        let dirs: Vec<PathBuf> = settings.plugin_dirs().into_iter().map(PathBuf::from).collect();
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
        let ui_handler = self.ui_handler.read().unwrap().clone();

        for item in discovered {
            let pid = item.manifest.id.clone();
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
                    proc.set_ui_handler(ui_handler.clone());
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

        let mut status = settings.builtin_plugin_status();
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
