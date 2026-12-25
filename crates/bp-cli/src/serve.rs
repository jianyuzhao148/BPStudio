//! Pure-Rust local HTTP + SSE UI Debug Bridge (`bp serve`).
//!
//! Serves `tauri-dist/` on `127.0.0.1:<port>` and bridges the full `window.blueprint` RPC &
//! event contract directly to `bp-core` so AI Agents, Playwright, or any browser can inspect,
//! interact with, screenshot, and run end-to-end UI tests against the real Rust backend without
//! needing Tauri WebView2 or any Node.js runtime.

use crate::runner::{default_user_data_dir, load_cli_registry, load_runtime_settings_default};
use bp_core::ai_http::{list_provider_models_http, probe_provider_http};
use bp_core::catalog::settings_presets_ref;
use bp_core::cli_runners::probe_cli_provider;
use bp_core::compiler::{compile_document, CompileOptions};
use bp_core::crypto::sha256_hex;
use bp_core::diagnostics::diagnose_document_with_source;
use bp_core::editor::{ConnectionChange, EditorGraph};
use bp_core::engine::{run_blueprint, CoreRegistry, NodeRunOptions, ResumeDecision, RunOptions};
use bp_core::ext_plugin::StdioPluginProcess;
use bp_core::host_runtime::{format_run_finish, make_pause_handler, HostRuntime};
use bp_core::layout::NodeSize;
use bp_core::live_tasks::{is_localhost_origin, LiveTaskStore};
use bp_core::ports::{infer_type_bindings, resolve_ports};
use bp_core::replay_spill::ReplaySpillStore;
use bp_core::script::{
    compile_blueprint_script, decompile_blueprint_to_script, decompile_blueprint_with_map,
};
use bp_core::security::{
    binary_mime_for_ext, media_mime_for_ext, resolve_authorized_preview_path, WorkspaceAccess,
};
use bp_core::storage::{atomic_write_string, NativeStores};
use bp_core::trigger_watch::{can_watch_natively, TriggerStateStore, TriggerWatchHandle, TriggerWatchOptions};
use bp_core::types::{BlueprintDoc, PinRef, SubgraphDef};
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, oneshot, watch, Mutex};
use uuid::Uuid;

const MAX_HTTP_BODY_BYTES: usize = 32 * 1024 * 1024;
const MAX_MEDIA_BYTES: u64 = 10 * 1024 * 1024;
const MAX_BINARY_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct ServeOptions {
    pub port: u16,
    pub dist_dir: Option<PathBuf>,
    pub user_data_dir: Option<PathBuf>,
    pub ephemeral: bool,
    pub open_file: Option<PathBuf>,
    pub plugin_dirs: Vec<PathBuf>,
    pub include_default_plugins: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TabLoc {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    digest: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    imported_files: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditorReq {
    doc: BlueprintDoc,
    subgraph_id: Option<String>,
    snapshot_file: Option<PathBuf>,
    tab_id: Option<String>,
    #[serde(default)]
    changes: Vec<ConnectionChange>,
    origin: Option<PinRef>,
    side: Option<String>,
    #[serde(default)]
    selected_ids: HashSet<String>,
    #[serde(default)]
    sizes: HashMap<String, NodeSize>,
    name: Option<String>,
}

struct ServerState {
    dist_dir: PathBuf,
    user_data_dir: PathBuf,
    ephemeral: bool,
    plugin_dirs: Vec<PathBuf>,
    include_default_plugins: bool,
    registry: RwLock<Arc<CoreRegistry>>,
    catalog: RwLock<Value>,
    loaded_plugins: RwLock<Vec<String>>,
    scanned_plugin_dirs: RwLock<Vec<PathBuf>>,
    plugin_errors: RwLock<Vec<String>>,
    ext_processes: Mutex<Vec<Arc<StdioPluginProcess>>>,
    stores: NativeStores,
    replay_spill: Arc<ReplaySpillStore>,
    trigger_state: Arc<TriggerStateStore>,
    locations: RwLock<HashMap<String, TabLoc>>,
    recent_files: RwLock<Vec<String>>,
    runtime: Arc<HostRuntime>,
    events_tx: broadcast::Sender<(String, Value)>,
}

impl ServerState {
    fn emit(&self, event_name: &str, payload: Value) {
        let _ = self.events_tx.send((event_name.to_string(), payload));
    }

    fn access_for_tab(&self, tab_id: &str) -> WorkspaceAccess {
        let loc = self.locations.read().unwrap().get(tab_id).cloned();
        WorkspaceAccess {
            workspace: loc.as_ref().and_then(|l| l.workspace.as_deref()).map(PathBuf::from),
            imported_files: loc
                .map(|l| l.imported_files.iter().map(PathBuf::from).collect())
                .unwrap_or_default(),
            runtime_output_files: self.runtime.runtime_output_files(tab_id),
            artifact_root: None,
        }
    }

    fn public_settings_json(&self) -> Value {
        let presets = settings_presets_ref();
        let def = presets.get("defaultSettings").cloned().unwrap_or_else(|| json!({}));
        let presets_map = presets.get("providerPresets").and_then(|v| v.as_object());
        let rt = load_runtime_settings_default();
        let mut ui_providers = Map::new();
        if let Some(def_provs) = def.get("providers").and_then(|v| v.as_object()) {
            for (id, entry_val) in def_provs {
                let preset = presets_map.and_then(|m| m.get(id)).and_then(|v| v.as_object());
                let rt_cfg = rt.ai_providers.get(id);
                let has_key = rt_cfg.map(|c| !c.api_key.trim().is_empty()).unwrap_or(false);
                let mut ui_entry = Map::new();
                ui_entry.insert("id".into(), Value::String(id.clone()));
                ui_entry.insert(
                    "label".into(),
                    Value::String(
                        preset
                            .and_then(|p| p.get("label"))
                            .and_then(|v| v.as_str())
                            .unwrap_or(id.as_str())
                            .to_string(),
                    ),
                );
                ui_entry.insert(
                    "endpoint".into(),
                    Value::String(
                        rt_cfg
                            .map(|c| c.base_url.clone())
                            .or_else(|| entry_val.get("endpoint").and_then(|v| v.as_str()).map(|s| s.to_string()))
                            .unwrap_or_default(),
                    ),
                );
                ui_entry.insert(
                    "model".into(),
                    Value::String(
                        rt_cfg
                            .map(|c| c.default_model.clone())
                            .or_else(|| entry_val.get("model").and_then(|v| v.as_str()).map(|s| s.to_string()))
                            .unwrap_or_default(),
                    ),
                );
                ui_entry.insert(
                    "defaultModel".into(),
                    preset
                        .and_then(|p| p.get("model"))
                        .cloned()
                        .unwrap_or_else(|| Value::String(String::new())),
                );
                ui_entry.insert(
                    "models".into(),
                    preset.and_then(|p| p.get("models")).cloned().unwrap_or_else(|| json!([])),
                );
                ui_entry.insert("hasApiKey".into(), Value::Bool(has_key));
                ui_entry.insert("hasEnvApiKey".into(), Value::Bool(false));
                if let Some(cli_auth) = preset.and_then(|p| p.get("cliAuth")).filter(|v| !v.is_null()) {
                    ui_entry.insert(
                        "authMode".into(),
                        Value::String(
                            rt_cfg
                                .map(|c| c.auth_mode.clone())
                                .filter(|s| !s.is_empty())
                                .unwrap_or_else(|| "api-key".to_string()),
                        ),
                    );
                    ui_entry.insert("cliAuth".into(), cli_auth.clone());
                    ui_entry.insert(
                        "cliModels".into(),
                        preset.and_then(|p| p.get("cliModels")).cloned().unwrap_or_else(|| json!([])),
                    );
                }
                ui_providers.insert(id.clone(), Value::Object(ui_entry));
            }
        }
        json!({
            "providers": ui_providers,
            "agents": def.get("agents").cloned().unwrap_or_else(|| json!([])),
            "skills": [],
            "mcpServers": [],
            "plugins": {
                "allowExternal": rt.allow_external_plugins,
                "trustedIds": rt.trusted_plugin_ids,
                "disabledIds": rt.disabled_plugin_ids,
            },
            "pluginConfigs": {},
            "pluginConfigSecrets": {},
            "security": {
                "allowedExecEnvVars": rt.allowed_exec_env_vars,
            },
        })
    }

    fn plugin_status_json(&self) -> Value {
        let loaded = self.loaded_plugins.read().unwrap().clone();
        let errs = self.plugin_errors.read().unwrap().clone();
        let rt = load_runtime_settings_default();
        let external: Vec<Value> = loaded
            .iter()
            .map(|id| {
                json!({
                    "id": id,
                    "name": id,
                    "status": "loaded",
                    "source": "external",
                })
            })
            .collect();
        let err_objs: Vec<Value> = errs
            .iter()
            .map(|m| json!({ "dir": "", "pluginId": "", "message": m }))
            .collect();
        json!({
            "platform": "web",
            "pluginDirs": *self.scanned_plugin_dirs.read().unwrap(),
            "sdkVersion": "0.2.0",
            "policy": {
                "allowExternal": rt.allow_external_plugins,
                "trustedIds": rt.trusted_plugin_ids,
                "disabledIds": rt.disabled_plugin_ids,
            },
            "external": external,
            "errors": err_objs,
        })
    }

    async fn reload_plugins(&self) -> Value {
        {
            let procs: Vec<Arc<StdioPluginProcess>> =
                self.ext_processes.lock().await.drain(..).collect();
            for p in procs {
                p.shutdown().await;
            }
        }
        let loaded =
            load_cli_registry(&self.plugin_dirs, self.include_default_plugins, true).await;
        *self.registry.write().unwrap() = Arc::new(loaded.registry);
        *self.catalog.write().unwrap() = loaded.catalog.clone();
        *self.loaded_plugins.write().unwrap() = loaded.loaded_plugin_ids;
        *self.scanned_plugin_dirs.write().unwrap() = loaded.plugin_dirs;
        *self.plugin_errors.write().unwrap() = loaded.plugin_errors;
        *self.ext_processes.lock().await = loaded.ext_processes;
        json!({
            "status": self.plugin_status_json(),
            "catalog": self.catalog.read().unwrap().clone(),
        })
    }

    async fn shutdown(&self) {
        self.runtime.cancel_all_runs().await;
        self.runtime.stop_all_watchers().await;
        {
            let procs: Vec<Arc<StdioPluginProcess>> =
                self.ext_processes.lock().await.drain(..).collect();
            for p in procs {
                p.shutdown().await;
            }
        }
        if self.ephemeral {
            let _ = std::fs::remove_dir_all(&self.user_data_dir);
        }
    }
}

fn find_dist_dir(explicit: Option<PathBuf>) -> Result<(PathBuf, PathBuf), String> {
    if let Some(dir) = explicit {
        if dir.join("index.html").is_file() {
            let root = dir.parent().map(Path::to_path_buf).unwrap_or_else(|| dir.clone());
            return Ok((dir, root));
        }
        return Err(format!(
            "指定的前端目录 {} 缺少 index.html（请先运行 node scripts/build-tauri.cjs）",
            dir.display()
        ));
    }
    let mut candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("tauri-dist"));
        if let Some(p) = cwd.parent() {
            candidates.push(p.join("tauri-dist"));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..4 {
            if let Some(dir) = cur {
                candidates.push(dir.join("tauri-dist"));
                cur = dir.parent();
            }
        }
    }
    if let Some(root) = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().and_then(Path::parent) {
        candidates.push(root.join("tauri-dist"));
    }
    for cand in candidates {
        if cand.join("index.html").is_file() {
            let root = cand.parent().map(Path::to_path_buf).unwrap_or_else(|| cand.clone());
            return Ok((cand, root));
        }
    }
    Err("找不到 tauri-dist/index.html；请先运行 `node scripts/build-tauri.cjs` 或通过 --dist <目录> 指定前端产物目录".to_string())
}

fn mime_for_static_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") | Some("cjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn inspect_subgraph_local(
    sg_id: &str,
    subgraphs_val: Option<&Value>,
    registry: &CoreRegistry,
) -> Option<Value> {
    let arr = subgraphs_val?.as_array()?;
    let subgraphs: Vec<SubgraphDef> = arr
        .iter()
        .filter_map(|s| serde_json::from_value::<SubgraphDef>(s.clone()).ok())
        .collect();
    let graph = subgraphs.iter().find(|s| s.id == sg_id)?;
    let bindings = infer_type_bindings(
        &graph.nodes,
        &graph.edges,
        &graph.variables,
        &subgraphs,
        &registry.specs,
        Some(graph),
        None,
    );
    let vars_by_id: HashMap<&str, &bp_core::types::VariableDef> = graph
        .variables
        .iter()
        .map(|v| (v.id.as_str(), v))
        .collect();
    let sgs_by_id: HashMap<&str, &SubgraphDef> =
        subgraphs.iter().map(|s| (s.id.as_str(), s)).collect();
    let fallback_spec = bp_core::types::NodeSpec::default();
    let mut output_types: HashMap<(String, String), String> = HashMap::new();
    let mut view_nodes = Vec::new();
    for (idx, n) in graph.nodes.iter().enumerate() {
        let spec = registry.specs.get(&n.type_id);
        let var_def = n
            .config
            .get("variableId")
            .and_then(|v| v.as_str())
            .and_then(|vid| vars_by_id.get(vid).copied());
        let target_sg = if spec.and_then(|s| s.subgraph_role.as_deref()) == Some("call") {
            n.config
                .get("subgraphId")
                .and_then(|v| v.as_str())
                .and_then(|sid| sgs_by_id.get(sid).copied())
        } else {
            Some(graph)
        };
        let ports = resolve_ports(
            n,
            spec.unwrap_or(&fallback_spec),
            var_def,
            bindings.get(&n.id).map(|s| s.as_str()),
            target_sg,
            None,
        );
        for p in &ports.outputs {
            output_types.insert((n.id.clone(), p.id.clone()), p.port_type.clone());
        }
        let pin_view = |p: &bp_core::types::PortSpec| {
            json!({
                "id": p.id,
                "name": if p.label.is_empty() { &p.id } else { &p.label },
                "suggestedType": p.port_type,
            })
        };
        view_nodes.push(json!({
            "id": n.id,
            "title": n.name.as_deref().filter(|s| !s.is_empty()).or_else(|| spec.map(|s| s.label.as_str())).unwrap_or(&n.type_id),
            "classType": n.type_id,
            "x": if n.x.is_finite() { n.x } else { ((idx % 4) * 220) as f64 },
            "y": if n.y.is_finite() { n.y } else { ((idx / 4) * 130) as f64 },
            "inputs": ports.inputs.iter().map(pin_view).collect::<Vec<_>>(),
            "outputs": ports.outputs.iter().map(pin_view).collect::<Vec<_>>(),
            "parameters": [],
        }));
    }
    let edges: Vec<Value> = graph
        .edges
        .iter()
        .map(|e| {
            let ty = output_types
                .get(&(e.from.node_id.clone(), e.from.pin_id.clone()))
                .cloned();
            json!({
                "from": e.from.node_id,
                "to": e.to.node_id,
                "fromPin": e.from.pin_id,
                "toPin": e.to.pin_id,
                "type": ty,
            })
        })
        .collect();
    Some(json!({
        "format": "blueprint",
        "bindable": false,
        "title": graph.name,
        "nodes": view_nodes,
        "edges": edges,
    }))
}

async fn launch_debug_run(
    state: &Arc<ServerState>,
    params: &Value,
    done_tx: Option<oneshot::Sender<()>>,
    fired_event: Option<Value>,
) -> Result<bool, String> {
    let doc_val = params.get("doc").ok_or("缺少蓝图文档 doc")?;
    let doc: BlueprintDoc = serde_json::from_value(doc_val.clone())
        .map_err(|e| format!("蓝图文档格式无效：{}", e))?;
    let run_id = params
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or("运行 ID 无效")?
        .to_string();
    let tab_id = params
        .get("tabId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let reg = state.registry.read().unwrap().clone();
    let settings_rt = load_runtime_settings_default();
    let mut node_run: Option<NodeRunOptions> = params
        .get("singleNode")
        .filter(|v| v.is_object())
        .and_then(|v| serde_json::from_value::<NodeRunOptions>(v.clone()).ok());
    if let Some(ref mut nr) = node_run {
        if let Some(snap) = nr.snapshot.take() {
            nr.snapshot = Some(state.replay_spill.hydrate_snapshot(snap).await?);
        }
    }
    let raw_pinned: HashMap<String, Value> = params
        .get("pinnedOutputs")
        .and_then(|v| v.as_object())
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    let pinned_outputs = state.replay_spill.hydrate_pinned_outputs(raw_pinned).await?;
    let trigger_val = params.get("trigger").filter(|v| v.is_object());
    let trigger_node_id = trigger_val
        .and_then(|t| t.get("nodeId"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let trigger_payload = trigger_val.and_then(|t| t.get("payload")).cloned();
    let loc = state.locations.read().unwrap().get(&tab_id).cloned();
    let workspace = loc
        .as_ref()
        .and_then(|l| l.workspace.as_deref())
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok());
    let imported_files: Vec<PathBuf> = loc.as_ref()
        .map(|l| l.imported_files.iter().map(PathBuf::from).collect())
        .unwrap_or_default();
    let (cancel, pending_pauses) = state
        .runtime
        .begin_run(run_id.clone(), tab_id.clone())
        .await?;
    let single_mode_label = node_run.as_ref().map(|nr| nr.mode.clone());
    let state_ev = Arc::clone(state);
    let tab_ev = tab_id.clone();
    let ws_ev = workspace.clone();
    let spill_ev = state.replay_spill.clone();
    let on_event = Arc::new(move |evt: Value| {
        state_ev
            .runtime
            .record_event_outputs(&tab_ev, &evt, ws_ev.as_deref());
        let deflated = spill_ev.deflate_event(evt);
        state_ev.emit("blueprint:event", deflated);
    });
    let pause_handler = make_pause_handler(pending_pauses, None);
    if let Some(ev) = fired_event {
        state.emit("blueprint:trigger", ev);
    }
    let state_task = Arc::clone(state);
    let run_id_task = run_id.clone();
    let is_demo = doc.demo == Some(true);
    tokio::spawn(async move {
        let outcome = run_blueprint(
            &doc,
            reg,
            RunOptions {
                run_id: run_id_task.clone(),
                workspace,
                imported_files,
                demo: is_demo,
                trigger_node_id,
                trigger_payload,
                node_run,
                pinned_outputs,
                exec_env_allowlist: settings_rt.allowed_exec_env_vars,
                ai_providers: settings_rt.ai_providers,
                ai_agents: settings_rt.ai_agents,
                ai_skills: settings_rt.ai_skills,
                ai_mcp_servers: settings_rt.ai_mcp_servers,
                cancel,
                on_event,
                pause_handler: Some(pause_handler),
                ..RunOptions::for_file(loc.as_ref().and_then(|l| l.file.as_deref()).map(Path::new))
            },
        )
        .await;
        state_task.runtime.finish_run(&run_id_task).await;
        let (phase, message) =
            format_run_finish(&outcome, single_mode_label.as_deref(), is_demo);
        state_task.emit(
            "blueprint:event",
            json!({
                "type": "finished",
                "runId": run_id_task,
                "phase": phase,
                "message": message,
                "engine": "bp-core-rust",
            }),
        );
        if let Some(tx) = done_tx {
            let _ = tx.send(());
        }
    });
    Ok(true)
}

async fn handle_rpc(state: &Arc<ServerState>, method: &str, params: Value) -> Result<Value, String> {
    match method {
        "catalog" => Ok(state.catalog.read().unwrap().clone()),
        "plugins" => Ok(state.plugin_status_json()),
        "reload-plugins" => Ok(state.reload_plugins().await),
        "update-plugin-policy" => Err("Web 调试模式不支持修改扩展信任策略，请在桌面端设置".to_string()),
        "pick-plugin-dir" | "open-plugin-dir" => Err("请在桌面端选择或打开插件目录".into()),
        "settings" => Ok(state.public_settings_json()),
        "save-settings" => Err("Web 调试模式不支持修改本机服务配置，请在桌面端设置".to_string()),
        "inspect-node" => {
            let type_id = params.get("typeId").and_then(|v| v.as_str()).unwrap_or("");
            if type_id == "flow.subgraph" {
                let sg_id = params
                    .pointer("/config/subgraphId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let reg = state.registry.read().unwrap().clone();
                return Ok(
                    inspect_subgraph_local(sg_id, params.pointer("/context/subgraphs"), &reg)
                        .unwrap_or(Value::Null),
                );
            }
            let cfg = params.get("config").cloned().unwrap_or_else(|| json!({}));
            let procs = state.ext_processes.lock().await.clone();
            for p in procs {
                if p.manifest.nodes.iter().any(|n| n.id == type_id) {
                    if let Ok(v) = p.inspect_node(type_id, &cfg).await {
                        if !v.is_null() {
                            return Ok(v);
                        }
                    }
                }
            }
            Ok(Value::Null)
        }
        "probe-service" => {
            let kind = params.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            let id = params.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if kind == "provider" {
                let rt = load_runtime_settings_default();
                if let Some(cfg) = rt.ai_providers.get(id) {
                    let auth = cfg.auth_mode.to_ascii_lowercase();
                    if auth == "cli" || auth.ends_with("-cli") {
                        return Ok(probe_cli_provider(id, &cfg.cli_path).await);
                    }
                    return Ok(probe_provider_http(cfg).await);
                }
            }
            Ok(json!({ "ok": false, "message": format!("调试桥暂不支持探测 {}:{}", kind, id) }))
        }
        "list-models" => {
            let provider_id = params.get("providerId").and_then(|v| v.as_str()).unwrap_or("");
            let rt = load_runtime_settings_default();
            if let Some(cfg) = rt.ai_providers.get(provider_id) {
                let lower = cfg.auth_mode.to_ascii_lowercase();
                if !(lower == "cli" || lower.ends_with("-cli")) {
                    if let Ok(models) = list_provider_models_http(cfg).await {
                        return Ok(json!({ "ok": true, "models": models, "source": "api-rust" }));
                    }
                }
            }
            let models = settings_presets_ref()
                .pointer(&format!("/providerPresets/{}/models", provider_id))
                .cloned()
                .unwrap_or_else(|| json!([]));
            Ok(json!({ "ok": true, "models": models, "source": "preset-rust" }))
        }
        "login-provider" => Ok(json!({ "ok": false, "message": "请在终端或桌面端执行登录" })),
        "plugin-preview" => {
            let id = params["pluginId"].as_str().ok_or("缺少插件 ID")?;
            let proc = state.ext_processes.lock().await.iter()
                .find(|p| p.manifest.id == id).cloned().ok_or("插件未启用")?;
            Ok(Value::String(proc.web_bundle("preview").await?))
        }
        "evolution" => {
            let action = params["request"]["action"].as_str().unwrap_or("");
            if action == "autoOptions" {
                return Ok(json!(bp_core::evolution::bootstrap::choices(&load_runtime_settings_default())));
            }
            let file = params["tabId"].as_str()
                .and_then(|id| state.locations.read().unwrap().get(id)?.file.clone());
            if action == "auto" || params["request"]["fullResearcher"] == true {
                let registry = state.registry.read().unwrap().clone();
                let mut researcher = match file.as_deref() {
                    Some(seed) => bp_core::evolution::ResearcherRuntime::new(
                        Path::new(seed), registry, load_runtime_settings_default(),
                    )?,
                    None if action == "auto" => bp_core::evolution::ResearcherRuntime::in_workspace(
                        state.user_data_dir.join("workspaces").join("rsi"), registry, load_runtime_settings_default(),
                    ),
                    None => return Err("请先保存蓝图".into()),
                };
                if action == "auto" {
                    researcher.observer = bp_observer::available();
                }
                let sender = Arc::clone(state);
                return researcher.rpc(file.as_deref().unwrap_or(""), &params, &state.runtime, Arc::new(move |event| {
                    sender.emit("blueprint:event", event);
                })).await;
            }
            bp_core::evolution::rpc(file.as_deref().ok_or("请先保存蓝图")?, &params, load_runtime_settings_default).await
        }
        "graph-ports" | "plan-connections" | "compatible-pins" | "layout-graph" | "collapse-subgraph" => {
            let req: EditorReq = serde_json::from_value(params)
                .map_err(|e| format!("画布请求无效：{}", e))?;
            let reg = state.registry.read().unwrap().clone();
            let graph = EditorGraph::new(&req.doc, req.subgraph_id.as_deref(), &reg.specs)?;
            let loc = req
                .tab_id
                .as_deref()
                .and_then(|id| state.locations.read().unwrap().get(id).cloned());
            let dir = loc.as_ref().and_then(|l| l.workspace.as_deref()).map(Path::new);
            let file = loc.as_ref().and_then(|l| l.file.as_deref()).map(Path::new);
            let out = match method {
                "graph-ports" => serde_json::to_value(
                    graph.ports_for_view(dir, file, req.snapshot_file.as_deref()),
                ),
                "plan-connections" => serde_json::to_value(graph.plan_connections(req.changes)?),
                "compatible-pins" => {
                    let origin = req.origin.as_ref().ok_or("缺少引脚引用")?;
                    let side = req.side.as_deref().ok_or("缺少引脚方向")?;
                    serde_json::to_value(graph.compatible_pins(origin, side)?)
                }
                "layout-graph" => serde_json::to_value(graph.layout(&req.selected_ids, &req.sizes)),
                "collapse-subgraph" => serde_json::to_value(
                    graph.collapse_subgraph(&req.selected_ids, req.name.as_deref())?,
                ),
                _ => unreachable!(),
            };
            out.map_err(|e| e.to_string())
        }
        "validate" => {
            let doc_val = params.get("doc").ok_or("缺少 doc")?;
            let doc: BlueprintDoc = serde_json::from_value(doc_val.clone())
                .map_err(|e| format!("蓝图文档格式无效：{}", e))?;
            let reg = state.registry.read().unwrap().clone();
            let compiled = compile_document(
                &doc,
                &reg.specs,
                CompileOptions {
                    allow_missing_plugins: true,
                    active_subgraph: None,
                    extra_types: Some(&reg.custom_types),
                },
            )?;
            serde_json::to_value(compiled.doc).map_err(|e| e.to_string())
        }
        "diagnose" => {
            let doc_val = params.get("doc").ok_or("缺少 doc")?;
            let doc: BlueprintDoc = serde_json::from_value(doc_val.clone())
                .map_err(|e| format!("蓝图文档格式无效：{}", e))?;
            let reg = state.registry.read().unwrap().clone();
            let loc = params.get("tabId").and_then(Value::as_str)
                .and_then(|id| state.locations.read().unwrap().get(id).cloned());
            let dir = loc.as_ref().and_then(|l| l.workspace.as_deref()).map(Path::new);
            let file = loc.as_ref().and_then(|l| l.file.as_deref()).map(Path::new);
            let issues = diagnose_document_with_source(&doc, &reg.specs, dir, file);
            serde_json::to_value(issues).map_err(|e| e.to_string())
        }
        "format-script" => {
            let doc_val = params.get("doc").ok_or("缺少 doc")?;
            let doc: BlueprintDoc = serde_json::from_value(doc_val.clone())
                .map_err(|e| format!("蓝图文档格式无效：{}", e))?;
            let reg = state.registry.read().unwrap().clone();
            let include_meta = params
                .pointer("/options/includeMeta")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let with_map = params
                .pointer("/options/withMap")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if with_map {
                let out = decompile_blueprint_with_map(&doc, &reg.specs, include_meta);
                return serde_json::to_value(out).map_err(|e| e.to_string());
            }
            Ok(Value::String(decompile_blueprint_to_script(
                &doc,
                &reg.specs,
                include_meta,
            )))
        }
        "locations" => {
            let g = state.locations.read().unwrap();
            let arr: Vec<Value> = g.iter().map(|(id, loc)| json!([id, loc])).collect();
            Ok(Value::Array(arr))
        }
        "open-blueprint-path" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let file_path = params.get("filePath").and_then(|v| v.as_str()).unwrap_or("");
            let fallback_doc = params.get("fallbackDoc").cloned();
            let source_tab_id = params.get("sourceTabId").and_then(|v| v.as_str());
            let mut target = PathBuf::from(file_path);
            if !target.is_absolute() {
                if let Some(src_tid) = source_tab_id {
                    if let Some(ws) = state
                        .locations
                        .read()
                        .unwrap()
                        .get(src_tid)
                        .and_then(|l| l.workspace.clone())
                    {
                        target = PathBuf::from(ws).join(&target);
                    }
                } else if let Ok(cwd) = std::env::current_dir() {
                    target = cwd.join(&target);
                }
            }
            crate::runner::require_blueprint_path(&target)?;
            match tokio::fs::read_to_string(&target).await {
                Ok(raw) => {
                    let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
                    let reg = state.registry.read().unwrap().clone();
                    let doc = compile_blueprint_script(cleaned, &reg.specs, true)?;
                    let full = std::fs::canonicalize(&target).unwrap_or(target);
                    let full_str = full.to_string_lossy().to_string();
                    let ws_str = full.parent().map(|p| p.to_string_lossy().to_string());
                    let digest = sha256_hex(&raw);
                    if !tab_id.is_empty() {
                        state.locations.write().unwrap().insert(
                            tab_id.to_string(),
                            TabLoc {
                                file: Some(full_str.clone()),
                                workspace: ws_str.clone(),
                                digest: Some(digest.clone()),
                                imported_files: Vec::new(),
                            },
                        );
                    }
                    {
                        let mut rec = state.recent_files.write().unwrap();
                        rec.retain(|p| p != &full_str);
                        rec.insert(0, full_str.clone());
                        rec.truncate(10);
                    }
                    Ok(json!({
                        "tabId": tab_id,
                        "doc": doc,
                        "file": full_str,
                        "workspace": ws_str,
                        "digest": digest,
                        "importedFiles": [],
                    }))
                }
                Err(_) if fallback_doc.is_some() => Ok(json!({
                    "file": target.to_string_lossy(),
                    "workspace": target.parent().map(|p| p.to_string_lossy().to_string()),
                    "doc": fallback_doc.unwrap(),
                })),
                Err(e) => Err(format!("无法打开蓝图 {}：{}", target.display(), e)),
            }
        }
        "recent-files" => {
            let list = state.recent_files.read().unwrap().clone();
            let arr: Vec<Value> = list
                .iter()
                .map(|p| {
                    let name = Path::new(p)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or(p);
                    let detail = Path::new(p)
                        .parent()
                        .map(|d| d.to_string_lossy().to_string())
                        .unwrap_or_else(|| p.clone());
                    json!({ "id": p, "file": p, "name": name, "detail": detail })
                })
                .collect();
            Ok(Value::Array(arr))
        }
        "open-recent" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let id = params.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if id.is_empty() {
                return Ok(Value::Null);
            }
            Box::pin(handle_rpc(
                state,
                "open-blueprint-path",
                json!({ "tabId": tab_id, "filePath": id }),
            ))
            .await
        }
        "save" => {
            if params.get("saveAs").and_then(|v| v.as_bool()) == Some(true) {
                return Err("Web 调试模式不支持原生另存为对话框，请使用桌面端另存为".to_string());
            }
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let doc_val = params.get("doc").ok_or("缺少 doc")?;
            let parsed: BlueprintDoc = serde_json::from_value(doc_val.clone())
                .map_err(|e| format!("蓝图格式无效：{}", e))?;
            let reg = state.registry.read().unwrap().clone();
            let compiled = compile_document(
                &parsed,
                &reg.specs,
                CompileOptions {
                    allow_missing_plugins: true,
                    active_subgraph: None,
                    extra_types: Some(&reg.custom_types),
                },
            )?;
            let existing = state.locations.read().unwrap().get(tab_id).cloned();
            let Some(file_str) = existing.and_then(|l| l.file) else {
                return Err("Web 调试模式不支持原生另存为对话框，请先通过 openBlueprintPath 绑定文件路径".to_string());
            };
            let target = PathBuf::from(&file_str);
            let script = decompile_blueprint_to_script(&compiled.doc, &reg.specs, true);
            atomic_write_string(&target, &script, ".bp-serve-save-").await?;
            let digest = sha256_hex(&script);
            if let Some(loc) = state.locations.write().unwrap().get_mut(tab_id) {
                loc.digest = Some(digest.clone());
            }
            Ok(json!({
                "file": file_str,
                "workspace": target.parent().map(|p| p.to_string_lossy().to_string()),
                "digest": digest,
                "doc": compiled.doc,
            }))
        }
        "reload-tab" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let file = state
                .locations
                .read()
                .unwrap()
                .get(tab_id)
                .and_then(|l| l.file.clone());
            let Some(file_path) = file else {
                return Ok(json!({
                    "ok": false,
                    "kind": "unbound",
                    "message": "当前蓝图尚未绑定磁盘文件",
                }));
            };
            if !Path::new(&file_path).exists() {
                return Ok(json!({
                    "ok": false,
                    "kind": "missing",
                    "file": file_path,
                    "message": "磁盘上的蓝图文件不存在或已被删除",
                }));
            }
            match Box::pin(handle_rpc(
                state,
                "open-blueprint-path",
                json!({ "tabId": tab_id, "filePath": file_path }),
            ))
            .await
            {
                Ok(Value::Object(mut map)) => {
                    map.insert("ok".to_string(), Value::Bool(true));
                    Ok(Value::Object(map))
                }
                Ok(_) => Ok(json!({
                    "ok": false,
                    "kind": "error",
                    "file": file_path,
                    "message": "重新加载蓝图返回格式异常",
                })),
                Err(message) => Ok(json!({
                    "ok": false,
                    "kind": "error",
                    "file": file_path,
                    "message": message,
                })),
            }
        }
        "sync-tab-files" => Ok(json!([])),
        "acknowledge-tab-sync" => Ok(Value::Bool(true)),
        "open" | "file" | "pick-json" | "pick-import-files" | "reveal-tab-file" => {
            Ok(Value::Null)
        }
        "import-files" => Ok(Value::Null),
        "forget" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            if state.runtime.has_active_run_for_tab(tab_id).await {
                return Err("请先停止此蓝图的运行".to_string());
            }
            let _ = state.runtime.stop_watcher(tab_id).await;
            state.runtime.clear_tab_outputs(tab_id);
            state.locations.write().unwrap().remove(tab_id);
            Ok(Value::Null)
        }
        "live-tasks" => {
            let store = LiveTaskStore::new("web", None, None);
            let tasks = store.list_external().await;
            Ok(Value::Array(tasks))
        }
        "stop-live-task" => {
            let task_id = params
                .get("taskId")
                .or_else(|| params.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let store = LiveTaskStore::new("web", None, None);
            Ok(Value::Bool(store.request_remote_stop(task_id).await))
        }
        "run" => Ok(Value::Bool(launch_debug_run(state, &params, None, None).await?)),
        "stop" => {
            if let Some(run_id) = params.get("id").and_then(|v| v.as_str()) {
                if !state.runtime.stop_run(run_id).await {
                    state.emit(
                        "blueprint:event",
                        json!({
                            "runId": run_id,
                            "type": "finished",
                            "phase": "stopped",
                            "message": "运行已停止",
                        }),
                    );
                }
            }
            Ok(Value::Bool(true))
        }
        "resume" => {
            if let Some(run_id) = params.get("id").and_then(|v| v.as_str()) {
                if let Some(dec_val) = params.get("decision") {
                    if let Ok(decision) =
                        serde_json::from_value::<ResumeDecision>(dec_val.clone())
                    {
                        state.runtime.resume_pause(run_id, decision).await;
                    }
                }
            }
            Ok(Value::Bool(true))
        }
        "start-watch" => {
            let doc_val = params.get("doc").ok_or("缺少蓝图文档 doc")?;
            let doc: BlueprintDoc = serde_json::from_value(doc_val.clone())
                .map_err(|e| format!("蓝图文档格式无效：{}", e))?;
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let reg = state.registry.read().unwrap().clone();
            if !can_watch_natively(&doc, &reg.specs) {
                return Err("当前蓝图不含可监听的触发器节点".to_string());
            }
            let _ = state.runtime.stop_watcher(&tab_id).await;
            let plugin_triggers = state.ext_processes.lock().await.clone();
            let settings_rt = load_runtime_settings_default();
            let loc = state.locations.read().unwrap().get(&tab_id).cloned();
            let workspace = loc.and_then(|l| l.workspace).map(PathBuf::from);
            let st_status = Arc::clone(state);
            let tid_status = tab_id.clone();
            let on_status = Arc::new(move |snap: bp_core::trigger_watch::WatchStatusSnapshot| {
                st_status.emit(
                    "blueprint:trigger",
                    json!({ "type": "status", "tabId": tid_status, "status": snap }),
                );
            });
            let st_log = Arc::clone(state);
            let tid_log = tab_id.clone();
            let on_log = Arc::new(move |message: String, level: String| {
                st_log.emit(
                    "blueprint:trigger",
                    json!({ "type": "log", "tabId": tid_log, "message": message, "level": level }),
                );
            });
            let st_fire = Arc::clone(state);
            let tid_fire = tab_id.clone();
            let doc_fire = doc_val.clone();
            let on_fire = Arc::new(move |ev: bp_core::trigger_watch::TriggerFireEvent| {
                let st_c = Arc::clone(&st_fire);
                let tid_c = tid_fire.clone();
                let doc_c = doc_fire.clone();
                Box::pin(async move {
                    let fired_ev = json!({
                        "type": "fired",
                        "tabId": tid_c,
                        "runId": ev.run_id,
                        "nodeId": ev.node_id,
                        "label": ev.label,
                        "kind": ev.kind,
                        "firedAt": ev.fired_at,
                        "summary": ev.summary,
                    });
                    let (done_tx, done_rx) = oneshot::channel::<()>();
                    let launched = launch_debug_run(
                        &st_c,
                        &json!({
                            "id": ev.run_id,
                            "tabId": tid_c,
                            "doc": doc_c,
                            "trigger": { "nodeId": ev.node_id, "payload": ev.payload }
                        }),
                        Some(done_tx),
                        Some(fired_ev),
                    )
                    .await
                    .unwrap_or(false);
                    if launched {
                        let _ = done_rx.await;
                    }
                }) as bp_core::trigger_watch::FireFuture
            });
            let handle = TriggerWatchHandle::start(
                &doc,
                &reg.specs,
                TriggerWatchOptions {
                    watch_key: tab_id.clone(),
                    workspace,
                    allowed_env_vars: settings_rt.allowed_exec_env_vars,
                    state_store: Some(state.trigger_state.clone()),
                    on_fire,
                    on_status,
                    on_log,
                    is_busy: state.runtime.is_busy_callback(),
                    plugin_triggers,
                    ..Default::default()
                },
            )
            .await?;
            let snap = handle.status().await;
            state.runtime.install_watcher(tab_id, Arc::new(handle)).await;
            serde_json::to_value(snap).map_err(|e| e.to_string())
        }
        "stop-watch" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            if let Some(snap) = state.runtime.stop_watcher(tab_id).await {
                return serde_json::to_value(snap).map_err(|e| e.to_string());
            }
            Ok(json!({ "watching": false, "triggers": [] }))
        }
        other => Err(format!("未知 RPC 方法：{}", other)),
    }
}

struct RawHttpRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request(stream: &mut TcpStream) -> Option<RawHttpRequest> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
    };
    let head = std::str::from_utf8(&buf[..header_end]).ok()?;
    let mut lines = head.split("\r\n");
    let first = lines.next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let content_len: usize = headers
        .get("content-length")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if content_len > MAX_HTTP_BODY_BYTES {
        return None;
    }
    let mut body = buf[header_end + 4..].to_vec();
    while body.len() < content_len {
        let need = (content_len - body.len()).min(64 * 1024);
        let mut chunk = vec![0u8; need];
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_len);
    Some(RawHttpRequest {
        method,
        target,
        headers,
        body,
    })
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
    extra_headers: &[(&str, &str)],
) {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n",
        status,
        reason,
        content_type,
        body.len()
    );
    for (k, v) in extra_headers {
        head.push_str(&format!("{}: {}\r\n", k, v));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

fn parse_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return percent_decode_str(v).decode_utf8().ok().map(|s| s.into_owned());
            }
        }
    }
    None
}

async fn handle_sse(mut stream: TcpStream, state: Arc<ServerState>) {
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nX-Accel-Buffering: no\r\n\r\n: connected\n\n";
    if stream.write_all(head.as_bytes()).await.is_err() {
        return;
    }
    let _ = stream.flush().await;
    let mut rx = state.events_tx.subscribe();
    let mut keepalive = tokio::time::interval(std::time::Duration::from_secs(15));
    loop {
        tokio::select! {
            _ = keepalive.tick() => {
                if stream.write_all(b": ping\n\n").await.is_err() {
                    break;
                }
                let _ = stream.flush().await;
            }
            msg = rx.recv() => {
                match msg {
                    Ok((event_name, payload)) => {
                        let frame = json!({ "event": event_name, "payload": payload });
                        if let Ok(line) = serde_json::to_string(&frame) {
                            let chunk = format!("data: {}\n\n", line);
                            if stream.write_all(chunk.as_bytes()).await.is_err() {
                                break;
                            }
                            let _ = stream.flush().await;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    }
}

async fn handle_connection(mut stream: TcpStream, state: Arc<ServerState>, bound_port: u16) {
    let Some(req) = read_http_request(&mut stream).await else {
        return;
    };
    if let Some(origin) = req.headers.get("origin") {
        if !origin.is_empty() && !is_localhost_origin(origin) {
            write_http_response(
                &mut stream,
                403,
                "Forbidden",
                "application/json; charset=utf-8",
                br#"{"ok":false,"error":"forbidden origin"}"#,
                &[],
            )
            .await;
            return;
        }
    }

    let (path, query) = req
        .target
        .split_once('?')
        .unwrap_or((req.target.as_str(), ""));

    if req.method == "GET" && path == "/api/events" {
        handle_sse(stream, state).await;
        return;
    }

    if req.method == "GET" && path == "/api/health" {
        let body = serde_json::to_vec(&json!({
            "ok": true,
            "engine": "bp-core-rust",
            "mode": "web-debug-bridge",
            "port": bound_port,
            "distDir": state.dist_dir.to_string_lossy(),
            "ephemeral": state.ephemeral,
            "loadedPlugins": state.loaded_plugins.read().unwrap().clone(),
        }))
        .unwrap_or_default();
        write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", &body, &[]).await;
        return;
    }

    if req.method == "POST" && path == "/api/bp-rpc" {
        let parsed: Result<Value, _> = serde_json::from_slice(&req.body);
        let resp = match parsed {
            Ok(v) => {
                let method = v.get("method").and_then(|m| m.as_str()).unwrap_or("");
                let params = v.get("params").cloned().unwrap_or_else(|| json!({}));
                match handle_rpc(&state, method, params).await {
                    Ok(result) => json!({ "ok": true, "result": result }),
                    Err(err) => json!({ "ok": false, "error": err }),
                }
            }
            Err(e) => json!({ "ok": false, "error": format!("JSON 解析失败：{}", e) }),
        };
        let body = serde_json::to_vec(&resp).unwrap_or_default();
        write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", &body, &[]).await;
        return;
    }

    if req.method == "POST" && path == "/api/media-url" {
        let v: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
        let tab_id = v.get("tabId").and_then(|x| x.as_str()).unwrap_or("");
        let file_path = v.get("filePath").and_then(|x| x.as_str()).unwrap_or("");
        let access = state.access_for_tab(tab_id);
        let url_val = resolve_authorized_preview_path(file_path, &access, MAX_MEDIA_BYTES, false)
            .and_then(|resolved| {
                let ext = resolved.extension()?.to_str()?.to_ascii_lowercase();
                media_mime_for_ext(&ext)?;
                let enc_tab = utf8_percent_encode(tab_id, NON_ALPHANUMERIC).to_string();
                let enc_path = utf8_percent_encode(file_path, NON_ALPHANUMERIC).to_string();
                Some(Value::String(format!("/api/media/{}?p={}", enc_tab, enc_path)))
            })
            .unwrap_or(Value::Null);
        let body = serde_json::to_vec(&json!({ "ok": true, "result": url_val })).unwrap_or_default();
        write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", &body, &[]).await;
        return;
    }

    if req.method == "GET" && path.starts_with("/api/media/") {
        let tab_raw = &path["/api/media/".len()..];
        let tab_id = percent_decode_str(tab_raw)
            .decode_utf8()
            .map(|s| s.into_owned())
            .unwrap_or_default();
        let file_path = parse_query_param(query, "p").unwrap_or_default();
        let access = state.access_for_tab(&tab_id);
        if let Some(resolved) =
            resolve_authorized_preview_path(&file_path, &access, MAX_MEDIA_BYTES, false)
        {
            if let Some(ext) = resolved
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
            {
                if let Some(mime) = media_mime_for_ext(&ext) {
                    if let Ok(bytes) = tokio::fs::read(&resolved).await {
                        write_http_response(&mut stream, 200, "OK", mime, &bytes, &[]).await;
                        return;
                    }
                }
            }
        }
        write_http_response(&mut stream, 404, "Not Found", "text/plain", b"not found", &[]).await;
        return;
    }

    if req.method == "GET" && path == "/api/binary-preview" {
        let tab_id = parse_query_param(query, "tabId").unwrap_or_default();
        let file_path = parse_query_param(query, "p").unwrap_or_default();
        let access = state.access_for_tab(&tab_id);
        let mut framed = Vec::new();
        if let Some(resolved) =
            resolve_authorized_preview_path(&file_path, &access, MAX_BINARY_BYTES, true)
        {
            if let Some(ext) = resolved
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
            {
                let plugin_id = parse_query_param(query, "pluginId").unwrap_or_default();
                let reg = state.registry.read().unwrap().clone();
                if let Some(mime) = binary_mime_for_ext(&ext, &plugin_id, &reg.specs) {
                    if let Ok(bytes) = tokio::fs::read(&resolved).await {
                        let name = resolved
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("asset");
                        let header = json!({ "name": name, "ext": ext, "mime": mime }).to_string();
                        let hb = header.as_bytes();
                        framed.extend_from_slice(&(hb.len() as u32).to_le_bytes());
                        framed.extend_from_slice(hb);
                        framed.extend_from_slice(&bytes);
                    }
                }
            }
        }
        write_http_response(
            &mut stream,
            200,
            "OK",
            "application/octet-stream",
            &framed,
            &[],
        )
        .await;
        return;
    }

    // Store & window endpoints mirroring Tauri invoke commands
    if path == "/api/store/drafts" {
        if req.method == "GET" {
            let v = state.stores.load_drafts().await;
            let body = serde_json::to_vec(&json!({ "ok": true, "result": v })).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", &body, &[]).await;
            return;
        }
        if req.method == "POST" {
            let payload: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
            let res = state.stores.save_drafts(payload).await;
            let body = match res {
                Ok(b) => serde_json::to_vec(&json!({ "ok": true, "result": b })),
                Err(e) => serde_json::to_vec(&json!({ "ok": false, "error": e })),
            }
            .unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", &body, &[]).await;
            return;
        }
    }
    if path == "/api/store/run-history" {
        if req.method == "GET" {
            let v = state.stores.run_history().await;
            let body = serde_json::to_vec(&json!({ "ok": true, "result": v })).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", &body, &[]).await;
            return;
        }
        if req.method == "POST" {
            let entry: Value = serde_json::from_slice(&req.body).unwrap_or(Value::Null);
            let v = state.stores.record_run(entry).await;
            let body = serde_json::to_vec(&json!({ "ok": true, "result": v })).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", &body, &[]).await;
            return;
        }
    }
    if path == "/api/store/run-cache" {
        if req.method == "GET" {
            let key = parse_query_param(query, "key").unwrap_or_default();
            let v = state.stores.load_run_cache(&key).await;
            let body = serde_json::to_vec(&json!({ "ok": true, "result": v })).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", &body, &[]).await;
            return;
        }
        if req.method == "POST" {
            let req_v: Value = serde_json::from_slice(&req.body).unwrap_or_else(|_| json!({}));
            let key = req_v.get("cacheKey").and_then(|v| v.as_str()).unwrap_or("");
            let payload = req_v.get("payload").cloned().unwrap_or(Value::Null);
            let b = state.stores.save_run_cache(key, payload).await;
            let body = serde_json::to_vec(&json!({ "ok": true, "result": b })).unwrap_or_default();
            write_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", &body, &[]).await;
            return;
        }
    }
    if req.method == "POST" && path.starts_with("/api/window/") {
        write_http_response(
            &mut stream,
            200,
            "OK",
            "application/json; charset=utf-8",
            br#"{"ok":true,"result":null}"#,
            &[],
        )
        .await;
        return;
    }

    // Static asset serving from `tauri-dist/`
    if req.method == "GET" {
        let rel = if path == "/" || path.is_empty() {
            "index.html"
        } else {
            path.trim_start_matches('/')
        };
        let invalid_rel = rel.contains('\\')
            || rel.contains('\0')
            || Path::new(rel).components().any(|c| {
                matches!(
                    c,
                    std::path::Component::Prefix(_)
                        | std::path::Component::RootDir
                        | std::path::Component::ParentDir
                )
            });
        if invalid_rel {
            write_http_response(&mut stream, 403, "Forbidden", "text/plain", b"forbidden", &[]).await;
            return;
        }
        let target = state.dist_dir.join(rel);
        if let (Ok(canon_dist), Ok(canon_target)) = (
            tokio::fs::canonicalize(&state.dist_dir).await,
            tokio::fs::canonicalize(&target).await,
        ) {
            if !bp_core::security::is_inside_dir(&canon_dist, &canon_target) {
                write_http_response(&mut stream, 403, "Forbidden", "text/plain", b"forbidden", &[]).await;
                return;
            }
            if let Ok(bytes) = tokio::fs::read(&canon_target).await {
                let mime = mime_for_static_path(&canon_target);
                write_http_response(&mut stream, 200, "OK", mime, &bytes, &[]).await;
                return;
            }
        }
    }

    write_http_response(&mut stream, 404, "Not Found", "text/plain", b"not found", &[]).await;
}

pub async fn start_debug_server(
    opts: ServeOptions,
) -> Result<(SocketAddr, watch::Sender<bool>, tokio::task::JoinHandle<()>), String> {
    if opts.ephemeral && opts.user_data_dir.is_some() {
        return Err("--ephemeral 与 --user-data 不能同时使用".to_string());
    }

    let (dist_dir, _) = find_dist_dir(opts.dist_dir)?;
    let user_data_dir = if let Some(d) = opts.user_data_dir {
        d
    } else if opts.ephemeral {
        std::env::temp_dir().join(format!("bp-serve-{}", Uuid::new_v4()))
    } else {
        default_user_data_dir()
            .unwrap_or_else(|| std::env::temp_dir().join(format!("bp-serve-{}", Uuid::new_v4())))
    };
    let _ = std::fs::create_dir_all(&user_data_dir);

    let loaded = load_cli_registry(&opts.plugin_dirs, opts.include_default_plugins, true).await;
    let stores = NativeStores::new(&user_data_dir);
    let replay_spill = Arc::new(ReplaySpillStore::new(user_data_dir.join("replay-spill")));
    let trigger_state = Arc::new(TriggerStateStore::new(user_data_dir.join("trigger-state.json")));
    let (events_tx, _) = broadcast::channel(512);

    let state = Arc::new(ServerState {
        dist_dir,
        user_data_dir,
        ephemeral: opts.ephemeral,
        plugin_dirs: opts.plugin_dirs,
        include_default_plugins: opts.include_default_plugins,
        registry: RwLock::new(Arc::new(loaded.registry)),
        catalog: RwLock::new(loaded.catalog),
        loaded_plugins: RwLock::new(loaded.loaded_plugin_ids),
        scanned_plugin_dirs: RwLock::new(loaded.plugin_dirs),
        plugin_errors: RwLock::new(loaded.plugin_errors),
        ext_processes: Mutex::new(loaded.ext_processes),
        stores,
        replay_spill,
        trigger_state,
        locations: RwLock::new(HashMap::new()),
        recent_files: RwLock::new(Vec::new()),
        runtime: HostRuntime::new(),
        events_tx,
    });

    if let Some(open_path) = opts.open_file {
        let open_res: Result<(), String> = async {
            crate::runner::require_blueprint_path(&open_path)?;
            let raw = tokio::fs::read_to_string(&open_path)
                .await
                .map_err(|e| format!("无法读取 --open 蓝图 {}：{}", open_path.display(), e))?;
            let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
            let reg = state.registry.read().unwrap().clone();
            let doc = compile_blueprint_script(cleaned, &reg.specs, true)?;
            let full = std::fs::canonicalize(&open_path).unwrap_or(open_path);
            let full_str = full.to_string_lossy().to_string();
            let ws_str = full.parent().map(|p| p.to_string_lossy().to_string());
            let digest = sha256_hex(&raw);
            let tab_id = Uuid::new_v4().to_string();
            state.locations.write().unwrap().insert(
                tab_id.clone(),
                TabLoc {
                    file: Some(full_str.clone()),
                    workspace: ws_str,
                    digest: Some(digest),
                    imported_files: Vec::new(),
                },
            );
            state.recent_files.write().unwrap().push(full_str);
            let audit_mode = doc.locked == Some(true);
            let _ = state
                .stores
                .save_drafts(json!({
                    "activeId": tab_id,
                    "tabs": [{
                        "id": tab_id,
                        "graph": doc,
                        "dirty": false,
                        "auditMode": audit_mode,
                    }]
                }))
                .await;
            Ok(())
        }
        .await;
        if let Err(err) = open_res {
            state.shutdown().await;
            return Err(err);
        }
    }

    let listener = match TcpListener::bind(("127.0.0.1", opts.port)).await {
        Ok(l) => l,
        Err(e) => {
            state.shutdown().await;
            return Err(format!("无法监听 127.0.0.1:{}：{}", opts.port, e));
        }
    };
    let addr = match listener.local_addr() {
        Ok(a) => a,
        Err(e) => {
            state.shutdown().await;
            return Err(format!("无法读取监听地址：{}", e));
        }
    };
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        break;
                    }
                }
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    let st = Arc::clone(&state);
                    let port = addr.port();
                    tokio::spawn(async move {
                        handle_connection(stream, st, port).await;
                    });
                }
            }
        }
        state.shutdown().await;
    });

    Ok((addr, shutdown_tx, handle))
}

pub async fn run_web_debug_server(opts: ServeOptions) -> Result<i32, String> {
    let (addr, shutdown_tx, handle) = start_debug_server(opts).await?;
    println!("BP Studio Web Debug URL: http://127.0.0.1:{}", addr.port());
    eprintln!(
        "[bp serve] 已启动纯 Rust 本地 UI 调试桥：http://127.0.0.1:{}（按 Ctrl+C 停止）",
        addr.port()
    );
    #[cfg(unix)]
    {
        let mut sigterm =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                match sigterm.as_mut() {
                    Some(s) => { s.recv().await; }
                    None => std::future::pending::<()>().await,
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
    eprintln!("\n[bp serve] 正在关闭本地 UI 调试桥…");
    let _ = shutdown_tx.send(true);
    let _ = tokio::time::timeout(std::time::Duration::from_secs(3), handle).await;
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn web_debug_rejects_readonly_settings_and_policy_writes() {
        let tmp = std::env::temp_dir().join(format!("bp-serve-ro-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let loaded = load_cli_registry(&[], false, true).await;
        let (events_tx, _) = broadcast::channel(16);
        let state = Arc::new(ServerState {
            dist_dir: tmp.clone(),
            user_data_dir: tmp.clone(),
            ephemeral: true,
            plugin_dirs: Vec::new(),
            include_default_plugins: false,
            registry: RwLock::new(Arc::new(loaded.registry)),
            catalog: RwLock::new(loaded.catalog),
            loaded_plugins: RwLock::new(loaded.loaded_plugin_ids),
            scanned_plugin_dirs: RwLock::new(loaded.plugin_dirs),
            plugin_errors: RwLock::new(loaded.plugin_errors),
            ext_processes: Mutex::new(loaded.ext_processes),
            stores: NativeStores::new(&tmp),
            replay_spill: Arc::new(ReplaySpillStore::new(tmp.join("replay-spill"))),
            trigger_state: Arc::new(TriggerStateStore::new(tmp.join("trigger-state.json"))),
            locations: RwLock::new(HashMap::new()),
            recent_files: RwLock::new(Vec::new()),
            runtime: HostRuntime::new(),
            events_tx,
        });

        let settings_err = handle_rpc(&state, "save-settings", json!({}))
            .await
            .expect_err("save-settings must report read-only error in web debug mode");
        assert!(settings_err.contains("桌面端"), "{settings_err}");

        let policy_err = handle_rpc(&state, "update-plugin-policy", json!({}))
            .await
            .expect_err("update-plugin-policy must report read-only error in web debug mode");
        assert!(policy_err.contains("桌面端"), "{policy_err}");
        let status = handle_rpc(&state, "plugins", json!({})).await.unwrap();
        assert_eq!(status["platform"], "web");
        assert_eq!(status["pluginDirs"], json!([]));
        for method in ["pick-plugin-dir", "open-plugin-dir"] {
            assert!(handle_rpc(&state, method, json!({})).await.unwrap_err().contains("桌面端"));
        }

        state.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn tauri_bridge_js_rpc_methods_match_serve_rs_100_percent() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let bridge_js = std::fs::read_to_string(root.join("tauri/bridge.js"))
            .expect("read tauri/bridge.js");
        let serve_rs = std::fs::read_to_string(root.join("crates/bp-cli/src/serve.rs"))
            .expect("read crates/bp-cli/src/serve.rs");

        let mut rpc_methods = std::collections::BTreeSet::new();
        let mut cursor = bridge_js.as_str();
        while let Some(idx) = cursor.find("rpc(\"") {
            let rest = &cursor[idx + 5..];
            if let Some(end) = rest.find('"') {
                let name = &rest[..end];
                if !name.is_empty() {
                    rpc_methods.insert(name.to_string());
                }
                cursor = &rest[end + 1..];
            } else {
                break;
            }
        }
        assert!(rpc_methods.len() >= 30);
        let missing: Vec<String> = rpc_methods
            .into_iter()
            .filter(|m| !serve_rs.contains(&format!("\"{m}\"")))
            .collect();
        assert!(
            missing.is_empty(),
            "tauri/bridge.js invokes RPC methods missing in crates/bp-cli/src/serve.rs: {:?}",
            missing
        );
    }
}
