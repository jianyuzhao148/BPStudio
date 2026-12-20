use crate::media::{build_media_preview_url, read_binary_preview_framed};
use crate::native_ui::{launch_cli_login, open_in_file_manager};
use crate::settings::{inspect_embedded_subgraph, preset_models_for_provider};
use crate::state::{AppState, NativeRunHandle};
use bp_core::ai_http::{list_provider_models_http, probe_provider_http};
use bp_core::cli_runners::probe_cli_provider;
use bp_core::compiler::{compile_document, CompileOptions};
use bp_core::diagnostics::diagnose_document_with_source;
use bp_core::engine::{
    run_blueprint, CancelToken, NodeRunOptions, PauseRequest, ResumeDecision, RunOptions,
};
use bp_core::script::{decompile_blueprint_to_script, decompile_blueprint_with_map};
use bp_core::trigger_watch::{can_watch_natively, TriggerWatchHandle, TriggerWatchOptions};
use bp_core::types::BlueprintDoc;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::{oneshot, Mutex};

const MAX_GLOBAL_CONCURRENT_RUNS: usize = 16;

async fn launch_native_rust_run(
    app: &AppHandle,
    state: &AppState,
    params: &Value,
    on_complete: Option<oneshot::Sender<()>>,
    reviewer: Option<bp_core::trigger_watch::TriggerReviewer>,
    fired_event: Option<Value>,
) -> Result<bool, String> {
    let Some(doc_val) = params.get("doc") else {
        return Err("缺少蓝图文档 doc".to_string());
    };
    let doc: BlueprintDoc =
        serde_json::from_value(doc_val.clone()).map_err(|e| format!("蓝图文档格式无效：{}", e))?;

    let settings_rt = state.settings.runtime();
    let registry = state.plugins.registry().await;

    let mut node_run: Option<NodeRunOptions> = params
        .get("singleNode")
        .filter(|v| v.is_object())
        .and_then(|v| serde_json::from_value::<NodeRunOptions>(v.clone()).ok());
    if let Some(ref mut nr) = node_run {
        if let Some(snap) = nr.snapshot.take() {
            nr.snapshot = Some(state.replay_spill.hydrate_snapshot(snap).await?);
        }
    }
    let single_mode_label = node_run.as_ref().map(|nr| nr.mode.clone());

    let trigger_val = params.get("trigger").filter(|v| v.is_object());
    let trigger_node_id = trigger_val
        .and_then(|t| t.get("nodeId"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let trigger_payload = trigger_val.and_then(|t| t.get("payload")).cloned();

    let run_id = params
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "运行 ID 无效".to_string())?
        .to_string();
    let tab_id = params
        .get("tabId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    if state.stopping_for_exit.load(Ordering::SeqCst) {
        return Err("Studio 正在退出".to_string());
    }
    if state.total_active_runs() >= MAX_GLOBAL_CONCURRENT_RUNS {
        return Err(format!(
            "同时运行的蓝图实例已达上限 ({})",
            MAX_GLOBAL_CONCURRENT_RUNS
        ));
    }

    let raw_pinned: HashMap<String, Value> = params
        .get("pinnedOutputs")
        .and_then(|v| v.as_object())
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    let pinned_outputs = state.replay_spill.hydrate_pinned_outputs(raw_pinned).await?;

    let loc = state.get_location(&tab_id);
    let workspace = loc
        .as_ref()
        .and_then(|l| l.workspace.as_deref())
        .map(PathBuf::from);
    let imported_files: Vec<PathBuf> = loc
        .as_ref()
        .map(|l| l.imported_files.iter().map(PathBuf::from).collect())
        .unwrap_or_default();

    let cancel = CancelToken::new();
    let pending_pauses: crate::state::PendingPauses = Arc::new(Mutex::new(HashMap::new()));

    {
        let mut guard = state.native_runs.lock().await;
        guard.insert(
            run_id.clone(),
            NativeRunHandle {
                tab_id: tab_id.clone(),
                cancel: cancel.clone(),
                pending_pauses: pending_pauses.clone(),
            },
        );
    }
    state.native_run_count.fetch_add(1, Ordering::SeqCst);

    let file_str = loc.as_ref().and_then(|l| l.file.clone()).unwrap_or_default();
    let ws_str = loc
        .as_ref()
        .and_then(|l| l.workspace.clone())
        .unwrap_or_default();
    let summary_str = if single_mode_label.as_deref() == Some("from") {
        "从此节点重跑"
    } else if single_mode_label.is_some() {
        "单节点运行"
    } else {
        ""
    };
    state
        .live_sync
        .publish_run_start(
            &run_id,
            &tab_id,
            &doc,
            &registry,
            &file_str,
            &ws_str,
            summary_str,
        )
        .await;

    let app_for_events = app.clone();
    let app_for_task = app.clone();
    let native_runs = state.native_runs.clone();
    let live_sync_for_events = state.live_sync.clone();
    let live_sync_for_task = state.live_sync.clone();
    let spill_for_events = state.replay_spill.clone();
    let run_id_for_events = run_id.clone();
    let run_id_task = run_id.clone();
    let is_demo = doc.demo == Some(true);

    let on_event = Arc::new(move |evt: Value| {
        let ev_type = evt.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if matches!(ev_type, "node" | "paused" | "resumed") {
            let sync = live_sync_for_events.clone();
            let rid = run_id_for_events.clone();
            let evt_copy = evt.clone();
            tauri::async_runtime::spawn(async move {
                sync.publish_run_event(&rid, &evt_copy).await;
            });
        }
        if ev_type == "paused" {
            let visible = app_for_events
                .try_state::<AppState>()
                .map(|st| st.window_visible.load(Ordering::SeqCst))
                .unwrap_or(true);
            if !visible {
                let title = if evt.get("reason").and_then(|v| v.as_str()) == Some("question") {
                    "BP Studio · Agent 等待你的回复"
                } else {
                    "BP Studio · 等待人工核查"
                };
                let body = evt
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("点击返回 BP Studio 查看详情");
                let _ = app_for_events
                    .notification()
                    .builder()
                    .title(title)
                    .body(body)
                    .show();
            }
        }
        let deflated = spill_for_events.deflate_event(evt);
        let _ = app_for_events.emit("blueprint:event", deflated);
    });

    let review_source = reviewer.and_then(|r| trigger_payload.clone().map(|p| Arc::new((r, p))));
    let pause_slot = pending_pauses.clone();
    let pause_handler = Arc::new(move |req: PauseRequest| {
        let slot = pause_slot.clone();
        let source = review_source.clone();
        Box::pin(async move {
            let (tx, rx) = oneshot::channel::<ResumeDecision>();
            {
                let mut g = slot.lock().await;
                g.insert(req.pause_id.clone(), tx);
            }
            let local = async { rx.await.map_err(|_| "运行已停止".to_string()) };
            let out = if let Some(source) = source.filter(|_| req.allow_trigger_reply) {
                let (reviewer, payload) = source.as_ref();
                tokio::pin!(local);
                let mut won = None;
                tokio::select! {
                    biased;
                    result = &mut local => won = Some(result),
                    result = reviewer.review(payload, &req) => {
                        if let Ok(decision) = result {
                            let mut guard = slot.lock().await;
                            if guard.remove(&req.pause_id).is_some() {
                                won = Some(Ok(decision));
                            }
                        }
                    }
                }
                match won {
                    Some(r) => r,
                    None => local.await,
                }
            } else {
                local.await
            };
            slot.lock().await.remove(&req.pause_id);
            out
        })
            as std::pin::Pin<
                Box<dyn std::future::Future<Output = Result<ResumeDecision, String>> + Send>,
            >
    });

    if let Some(ev) = fired_event {
        let _ = app.emit("blueprint:trigger", ev);
    }

    let documents = state.documents.clone();
    let caller = loc.and_then(|l| l.file).map(PathBuf::from);
    let run_defaults = RunOptions::for_file(caller.as_deref());
    tauri::async_runtime::spawn(async move {
        let outcome = run_blueprint(
            &doc,
            registry,
            RunOptions {
                recent_blueprints: Some(Arc::new(move || (caller.clone(), documents.recent_paths()))),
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
                cancel: cancel.clone(),
                on_event,
                pause_handler: Some(pause_handler),
                ..run_defaults
            },
        )
        .await;

        live_sync_for_task.publish_run_end(&run_id_task).await;
        {
            let mut g = native_runs.lock().await;
            g.remove(&run_id_task);
        }
        if let Some(st) = app_for_task.try_state::<AppState>() {
            st.native_run_count.fetch_sub(1, Ordering::SeqCst);
            let watchers: Vec<_> = st.native_watchers.lock().await.values().cloned().collect();
            for watcher in watchers {
                watcher.notify_idle().await;
            }
        }

        let (phase, message) = match outcome {
            Ok(res) => {
                let msg = if single_mode_label.as_deref() == Some("from") {
                    if !res.failures.is_empty() {
                        format!(
                            "从此节点运行完成 · {} 个节点走了失败分支",
                            res.failures.len()
                        )
                    } else {
                        "从此节点运行完成".to_string()
                    }
                } else if single_mode_label.is_some() {
                    "单节点运行完成".to_string()
                } else if !res.failures.is_empty() {
                    format!("流程结束 · {} 个节点走了失败分支", res.failures.len())
                } else if is_demo {
                    "演示完成 · 原生 Rust 引擎".to_string()
                } else {
                    "流程完成".to_string()
                };
                ("completed", msg)
            }
            Err(bp_core::engine::ExecError::Cancelled) => ("stopped", "运行已停止".to_string()),
            Err(err) => ("failed", err.message()),
        };

        let _ = app_for_task.emit(
            "blueprint:event",
            json!({
                "type": "finished",
                "runId": run_id_task,
                "phase": phase,
                "message": message,
                "engine": "bp-core-rust",
            }),
        );
        if let Some(tx) = on_complete {
            let _ = tx.send(());
        }
    });

    Ok(true)
}

#[tauri::command]
pub async fn bp_rpc(
    app: AppHandle,
    state: State<'_, AppState>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    match method.as_str() {
        // 1. Catalog, Plugins & Settings (100% pure Rust)
        "catalog" => Ok(state.plugins.catalog().await),
        "plugins" => Ok(state.plugins.status().await),
        "plugin-preview" => {
            let id = params["pluginId"].as_str().ok_or("缺少插件 ID")?;
            Ok(Value::String(state.plugins.preview_bundle(id).await?))
        }
        "reload-plugins" => Ok(state.plugins.reload().await),
        "update-plugin-policy" => {
            let patch = params.get("patch").cloned().unwrap_or_else(|| json!({}));
            let _ = state
                .settings
                .save_patch(&json!({ "plugins": patch }))
                .await?;
            Ok(state.plugins.reload().await)
        }
        "open-plugin-dir" => {
            let dir = state.settings.primary_plugin_dir();
            tokio::fs::create_dir_all(&dir)
                .await
                .map_err(|e| format!("无法创建插件目录：{}", e))?;
            open_in_file_manager(&dir)?;
            Ok(json!({ "ok": true, "path": dir.to_string_lossy() }))
        }
        "settings" => Ok(state.settings.get_public()),
        "save-settings" => {
            let patch = params.get("patch").cloned().unwrap_or_else(|| json!({}));
            let saved = state.settings.save_patch(&patch).await?;
            if patch.get("pluginConfigs").is_some() {
                state.plugins.apply_plugin_configs(&state.settings).await;
            }
            Ok(saved)
        }
        "inspect-node" => {
            let type_id = params.get("typeId").and_then(|v| v.as_str()).unwrap_or("");
            if type_id == "flow.subgraph" {
                let sg_id = params
                    .pointer("/config/subgraphId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let subgraphs = params.pointer("/context/subgraphs");
                let reg = state.plugins.registry().await;
                return Ok(inspect_embedded_subgraph(sg_id, subgraphs, &reg).unwrap_or(Value::Null));
            }
            let cfg = params.get("config").cloned().unwrap_or_else(|| json!({}));
            Ok(state
                .plugins
                .inspect_external_node(type_id, &cfg)
                .await
                .unwrap_or(Value::Null))
        }

        // 2. Service Probes, Model Listing & CLI Login (100% pure Rust)
        "probe-service" => {
            let kind = params.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            let id = params.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if kind == "provider" {
                let rt = state.settings.runtime();
                if let Some(cfg) = rt.ai_providers.get(id) {
                    let auth = cfg.auth_mode.to_ascii_lowercase();
                    if auth == "cli" || auth.ends_with("-cli") {
                        return Ok(probe_cli_provider(id, &cfg.cli_path).await);
                    }
                    return Ok(probe_provider_http(cfg).await);
                }
                return Ok(json!({ "ok": false, "message": format!("未找到模型服务：{}", id) }));
            }
            if kind == "mcp" {
                let rt = state.settings.runtime();
                let Some(mcfg) = rt.ai_mcp_servers.get(id).cloned() else {
                    return Ok(json!({ "ok": false, "message": format!("未找到 MCP 服务：{}", id) }));
                };
                let started = std::time::Instant::now();
                let cancel = CancelToken::new();
                match bp_core::agent_tools::McpClient::connect(
                    mcfg,
                    &rt.allowed_exec_env_vars,
                    None,
                    &cancel,
                )
                .await
                {
                    Ok(client) => match client.list_tools(&cancel).await {
                        Ok(tools) => Ok(json!({
                            "ok": true,
                            "latencyMs": started.elapsed().as_millis() as u64,
                            "message": format!("连接成功，发现 {} 个 MCP 工具", tools.len()),
                        })),
                        Err(e) => Ok(json!({ "ok": false, "message": e })),
                    },
                    Err(e) => Ok(json!({ "ok": false, "message": e })),
                }
            } else if kind == "plugin" {
                let (plugin_id, probe_id) = id.split_once(':').unwrap_or((id, "default"));
                state.plugins.apply_plugin_configs(&state.settings).await;
                match state
                    .plugins
                    .probe_external_plugin(plugin_id, probe_id, &json!({}))
                    .await
                {
                    Ok(v) => Ok(v),
                    Err(e) => Ok(json!({ "ok": false, "message": e })),
                }
            } else {
                Ok(json!({ "ok": false, "message": format!("未知探测类型：{}", kind) }))
            }
        }
        "list-models" => {
            let provider_id = params
                .get("providerId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let req_auth = params
                .get("authMode")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let rt = state.settings.runtime();
            if let Some(cfg) = rt.ai_providers.get(provider_id) {
                let eff_auth = if req_auth.is_empty() {
                    cfg.auth_mode.as_str()
                } else {
                    req_auth
                };
                let lower = eff_auth.to_ascii_lowercase();
                if lower == "cli" || lower.ends_with("-cli") {
                    let models = preset_models_for_provider(provider_id);
                    return Ok(json!({
                        "ok": true,
                        "models": models,
                        "source": "preset-rust",
                        "message": "已加载 CLI 预设模型列表",
                    }));
                }
                return match list_provider_models_http(cfg).await {
                    Ok(models) => {
                        let count = models.len();
                        Ok(json!({
                            "ok": true,
                            "models": models,
                            "source": "api-rust",
                            "message": format!("已从服务端获取 {} 个可用模型（Rust 原生）", count),
                        }))
                    }
                    Err(msg) => Ok(json!({
                        "ok": false,
                        "models": [],
                        "source": "none",
                        "message": msg,
                    })),
                };
            }
            Ok(json!({ "ok": false, "models": [], "message": "未找到对应模型服务配置" }))
        }
        "login-provider" => {
            let provider_id = params
                .get("providerId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let rt = state.settings.runtime();
            let cli_path = rt
                .ai_providers
                .get(provider_id)
                .map(|p| p.cli_path.as_str())
                .unwrap_or("");
            Ok(launch_cli_login(provider_id, cli_path).await)
        }

        // 3. Cross-Platform Live Tasks Bridge (100% pure Rust)
        "live-tasks" => {
            let tasks = state.live_sync.refresh_external(Some(&app)).await;
            Ok(Value::Array(tasks))
        }
        "stop-live-task" => {
            let task_id = params
                .get("taskId")
                .or_else(|| params.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            Ok(Value::Bool(state.live_sync.request_stop(task_id).await))
        }

        // 4. Documents, Locations, Recent Files, Dialogs & File Import (100% pure Rust)
        "locations" => Ok(state.documents.list_locations_json()),
        "open" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let reg = state.plugins.registry().await;
            state.documents.open_dialog_and_load(&app, tab_id, &reg).await
        }
        "open-blueprint-path" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let file_path = params
                .get("filePath")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let fallback_doc = params.get("fallbackDoc").cloned();
            let source_tab_id = params.get("sourceTabId").and_then(|v| v.as_str());
            let mut target = PathBuf::from(file_path);
            if !target.is_absolute() {
                if let Some(src_tid) = source_tab_id {
                    if let Some(ws) = state.get_location(src_tid).and_then(|l| l.workspace) {
                        target = PathBuf::from(ws).join(&target);
                    }
                }
            }
            let reg = state.plugins.registry().await;
            if !bp_core::is_blueprint_path(&target) {
                return Err(format!("只支持 .bp 蓝图文件：{}", target.display()));
            }
            if let Ok(canon) = std::fs::canonicalize(&target) {
                if !bp_core::is_blueprint_path(&canon) {
                    return Err(format!("只支持 .bp 蓝图文件：{}", target.display()));
                }
            }
            match state.documents.open_path(tab_id, &target, &reg).await {
                Ok(v) => Ok(v),
                Err(_) if fallback_doc.is_some() => Ok(json!({
                    "file": target.to_string_lossy(),
                    "workspace": target.parent().map(|p| p.to_string_lossy().to_string()),
                    "doc": fallback_doc.unwrap(),
                })),
                Err(e) => Err(e),
            }
        }
        "recent-files" => {
            let reg = state.plugins.registry().await;
            Ok(state.documents.recent_files(&reg).await)
        }
        "open-recent" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let id = params.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let reg = state.plugins.registry().await;
            state.documents.open_recent(tab_id, id, &reg).await
        }
        "save" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let doc_val = params.get("doc").cloned().unwrap_or(Value::Null);
            let save_as = params
                .get("saveAs")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let force = params
                .pointer("/options/force")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let reg = state.plugins.registry().await;
            state
                .documents
                .save(&app, tab_id, &doc_val, save_as, force, &reg)
                .await
        }
        "reload-tab" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let reg = state.plugins.registry().await;
            state.documents.reload(tab_id, &reg).await
        }
        "sync-tab-files" => {
            let ids: Option<Vec<String>> = params
                .get("tabIds")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                });
            let reg = state.plugins.registry().await;
            Ok(state.documents.sync_tab_files(ids.as_ref(), &reg).await)
        }
        "acknowledge-tab-sync" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let digest = params
                .get("diskDigest")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let rev = params.get("revision").and_then(|v| v.as_u64());
            Ok(Value::Bool(
                state
                    .documents
                    .acknowledge_tab_sync(tab_id, digest, rev)
                    .await,
            ))
        }
        "reveal-tab-file" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            state.documents.reveal_tab_file(tab_id)
        }
        "file" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let registry = state.plugins.registry().await;
            state.documents.pick_input_file(&app, tab_id, &registry).await
        }
        "pick-json" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let title = params.get("title").and_then(|v| v.as_str());
            state.documents.pick_json(&app, tab_id, title).await
        }
        "import-files" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let files = params
                .get("files")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let target = params.pointer("/options/target").cloned();
            import_files_with_plugins(&state, tab_id, &files, target.as_ref()).await
        }
        "pick-import-files" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            match state.documents.pick_import_paths(&app, tab_id).await? {
                Some(files) => import_files_with_plugins(&state, tab_id, &files, None).await,
                None => Ok(Value::Null),
            }
        }
        "forget" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            if state.has_native_tab_run(tab_id).await {
                return Err("请先停止此蓝图的运行".to_string());
            }
            let stopped_watcher = {
                let mut wg = state.native_watchers.lock().await;
                wg.remove(tab_id)
            };
            if let Some(w) = stopped_watcher {
                state.native_watcher_count.fetch_sub(1, Ordering::SeqCst);
                w.stop().await;
                state.live_sync.publish_watch_stopped(tab_id).await;
            }
            state.documents.forget(tab_id).await?;
            Ok(Value::Null)
        }

        // 5. Native Rust Background Trigger Watcher (100% pure Rust)
        "start-watch" => {
            let Some(doc_val) = params.get("doc") else {
                return Err("缺少蓝图文档 doc".to_string());
            };
            let doc: BlueprintDoc = serde_json::from_value(doc_val.clone())
                .map_err(|e| format!("蓝图文档格式无效：{}", e))?;
            let reg = state.plugins.registry().await;
            if !can_watch_natively(&doc, &reg.specs) {
                return Err("当前蓝图不含可监听的触发器节点，或使用了未启用扩展提供的触发器".to_string());
            }
            let plugin_triggers = state.plugins.processes().await;
            if state.stopping_for_exit.load(Ordering::SeqCst) {
                return Err("Studio 正在退出".to_string());
            }
            let tab_id = params
                .get("tabId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if let Some(prev) = state.native_watchers.lock().await.remove(&tab_id) {
                state.native_watcher_count.fetch_sub(1, Ordering::SeqCst);
                prev.stop().await;
            }
            let compiled = compile_document(
                &doc,
                &reg.specs,
                CompileOptions {
                    allow_missing_plugins: false,
                    active_subgraph: None,
                    extra_types: Some(&reg.custom_types),
                },
            )?;
            let settings_rt = state.settings.runtime();
            let loc = state.get_location(&tab_id);
            let file_str = loc.as_ref().and_then(|l| l.file.clone()).unwrap_or_default();
            let workspace_str = loc
                .as_ref()
                .and_then(|l| l.workspace.clone())
                .unwrap_or_default();
            let workspace = loc
                .as_ref()
                .and_then(|l| l.workspace.as_deref())
                .map(PathBuf::from);
            let watch_key = if !file_str.is_empty() {
                file_str.clone()
            } else {
                tab_id.clone()
            };
            state
                .live_sync
                .publish_watch_start(&tab_id, &compiled.doc, &reg, &file_str, &workspace_str)
                .await;

            let app_status = app.clone();
            let tab_status = tab_id.clone();
            let sync_status = state.live_sync.clone();
            let on_status = Arc::new(move |snap: bp_core::trigger_watch::WatchStatusSnapshot| {
                let sync = sync_status.clone();
                let tid = tab_status.clone();
                let snap_c = snap.clone();
                tauri::async_runtime::spawn(async move {
                    sync.publish_watch_status(&tid, &snap_c).await;
                });
                let _ = app_status.emit(
                    "blueprint:trigger",
                    json!({
                        "type": "status",
                        "tabId": tab_status,
                        "status": snap,
                    }),
                );
            });

            let app_log = app.clone();
            let tab_log = tab_id.clone();
            let on_log = Arc::new(move |message: String, level: String| {
                let _ = app_log.emit(
                    "blueprint:trigger",
                    json!({
                        "type": "log",
                        "tabId": tab_log,
                        "message": message,
                        "level": level,
                    }),
                );
            });

            let app_busy = app.clone();
            let is_busy = Arc::new(move || {
                app_busy
                    .try_state::<AppState>()
                    .map(|st| st.total_active_runs() >= MAX_GLOBAL_CONCURRENT_RUNS)
                    .unwrap_or(false)
            });

            let app_fire = app.clone();
            let tab_fire = tab_id.clone();
            let doc_fire = doc_val.clone();
            let doc_name_fire = compiled.doc.name.clone();
            let on_fire = Arc::new(move |event: bp_core::trigger_watch::TriggerFireEvent| {
                let app_c = app_fire.clone();
                let tab_c = tab_fire.clone();
                let doc_c = doc_fire.clone();
                let doc_name_c = doc_name_fire.clone();
                Box::pin(async move {
                    let Some(st) = app_c.try_state::<AppState>() else {
                        return;
                    };
                    if st.stopping_for_exit.load(Ordering::SeqCst) {
                        return;
                    }
                    let run_params = json!({
                        "id": event.run_id,
                        "tabId": tab_c,
                        "doc": doc_c,
                        "trigger": {
                            "nodeId": event.node_id,
                            "payload": event.payload,
                        },
                    });
                    let (done_tx, done_rx) = oneshot::channel::<()>();
                    let fired_ev = json!({
                        "type": "fired",
                        "tabId": tab_c,
                        "runId": event.run_id,
                        "nodeId": event.node_id,
                        "label": event.label,
                        "kind": event.kind,
                        "firedAt": event.fired_at,
                        "summary": event.summary,
                    });
                    let launched = launch_native_rust_run(
                        &app_c,
                        &st,
                        &run_params,
                        Some(done_tx),
                        event.reviewer,
                        Some(fired_ev),
                    )
                    .await
                    .unwrap_or(false);
                    if launched && !st.window_visible.load(Ordering::SeqCst) {
                        let title = format!(
                            "BP Studio 自动触发 · {}",
                            if doc_name_c.is_empty() { "蓝图" } else { &doc_name_c }
                        );
                        let body = if event.summary.is_empty() {
                            event.label.clone()
                        } else {
                            format!("{} · {}", event.label, event.summary)
                        };
                        let _ = app_c.notification().builder().title(title).body(body).show();
                    }
                    if launched {
                        let _ = done_rx.await;
                    }
                }) as bp_core::trigger_watch::FireFuture
            });

            match TriggerWatchHandle::start(
                &compiled.doc,
                &reg.specs,
                TriggerWatchOptions {
                    watch_key,
                    workspace,
                    allowed_env_vars: settings_rt.allowed_exec_env_vars,
                    state_store: Some(state.trigger_state.clone()),
                    on_fire,
                    on_status,
                    on_log,
                    is_busy,
                    plugin_triggers,
                    ..Default::default()
                },
            )
            .await
            {
                Ok(handle) => {
                    let snap = handle.status().await;
                    let arc_handle = Arc::new(handle);
                    state.native_watchers.lock().await.insert(tab_id, arc_handle);
                    state.native_watcher_count.fetch_add(1, Ordering::SeqCst);
                    serde_json::to_value(snap).map_err(|e| e.to_string())
                }
                Err(e) => {
                    state.live_sync.publish_watch_stopped(&tab_id).await;
                    Err(e)
                }
            }
        }
        "stop-watch" => {
            let tab_id = params.get("tabId").and_then(|v| v.as_str()).unwrap_or("");
            let removed = state.native_watchers.lock().await.remove(tab_id);
            if let Some(handle) = removed {
                state.native_watcher_count.fetch_sub(1, Ordering::SeqCst);
                let snap = handle.stop().await;
                state.live_sync.publish_watch_stopped(tab_id).await;
                return serde_json::to_value(snap).map_err(|e| e.to_string());
            }
            Ok(json!({ "watching": false, "triggers": [] }))
        }

        "graph-ports" | "plan-connections" | "compatible-pins" | "layout-graph" => {
            let registry = state.plugins.registry().await;
            let loc = params
                .get("tabId")
                .and_then(Value::as_str)
                .and_then(|id| state.get_location(id));
            let dir = loc.as_ref().and_then(|l| l.workspace.as_deref()).map(Path::new);
            let file = loc.as_ref().and_then(|l| l.file.as_deref()).map(Path::new);
            crate::editor::run_at(&method, params, &registry, dir, file)
        }
        // 6. Compiler, Diagnostics & Lossless .bp Decompiler (100% pure Rust)
        "validate" => {
            let doc_val = params.get("doc").ok_or_else(|| "缺少 doc".to_string())?;
            let doc: BlueprintDoc = serde_json::from_value(doc_val.clone())
                .map_err(|e| format!("蓝图文档格式无效：{}", e))?;
            let reg = state.plugins.registry().await;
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
            let doc_val = params.get("doc").ok_or_else(|| "缺少 doc".to_string())?;
            let doc: BlueprintDoc = serde_json::from_value(doc_val.clone())
                .map_err(|e| format!("蓝图文档格式无效：{}", e))?;
            let reg = state.plugins.registry().await;
            let loc = params.get("tabId").and_then(Value::as_str)
                .and_then(|id| state.get_location(id));
            let dir = loc.as_ref().and_then(|l| l.workspace.as_deref()).map(Path::new);
            let file = loc.as_ref().and_then(|l| l.file.as_deref()).map(Path::new);
            let issues = diagnose_document_with_source(&doc, &reg.specs, dir, file);
            serde_json::to_value(issues).map_err(|e| e.to_string())
        }
        "format-script" => {
            let doc_val = params.get("doc").ok_or_else(|| "缺少 doc".to_string())?;
            let doc: BlueprintDoc = serde_json::from_value(doc_val.clone())
                .map_err(|e| format!("蓝图文档格式无效：{}", e))?;
            let reg = state.plugins.registry().await;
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

        // 7. Execution Engine: Run / Stop / Resume (100% pure Rust)
        "run" => {
            launch_native_rust_run(&app, &state, &params, None, None, None).await?;
            Ok(Value::Bool(true))
        }
        "stop" => {
            if let Some(run_id) = params.get("id").and_then(|v| v.as_str()) {
                let native = {
                    let guard = state.native_runs.lock().await;
                    guard.get(run_id).map(|h| h.cancel.clone())
                };
                if let Some(token) = native {
                    token.cancel();
                    return Ok(Value::Bool(true));
                }
                let _ = app.emit(
                    "blueprint:event",
                    json!({
                        "runId": run_id,
                        "type": "finished",
                        "phase": "stopped",
                        "message": "运行已停止",
                    }),
                );
            }
            Ok(Value::Bool(true))
        }
        "resume" => {
            if let Some(run_id) = params.get("id").and_then(|v| v.as_str()) {
                let slot = {
                    let guard = state.native_runs.lock().await;
                    guard.get(run_id).map(|h| h.pending_pauses.clone())
                };
                if let Some(pending) = slot {
                    if let Some(dec_val) = params.get("decision") {
                        if let Ok(decision) =
                            serde_json::from_value::<ResumeDecision>(dec_val.clone())
                        {
                            if let Some(tx) = pending.lock().await.remove(&decision.pause_id) {
                                let _ = tx.send(decision);
                            }
                        }
                    }
                }
            }
            Ok(Value::Bool(true))
        }
        other => Err(format!("未知 RPC 方法：{}", other)),
    }
}

async fn import_files_with_plugins(
    state: &AppState,
    tab_id: &str,
    files: &[Value],
    target: Option<&Value>,
) -> Result<Value, String> {
    let mut json_matches: HashMap<String, Value> = HashMap::new();
    let only_type = target.and_then(|t| t.get("typeId")).and_then(|v| v.as_str());
    for f in files {
        let Some(path) = f.get("filename").or_else(|| f.get("path")).and_then(|v| v.as_str()) else {
            continue;
        };
        if !path.to_ascii_lowercase().ends_with(".json") {
            continue;
        }
        let Ok(meta) = tokio::fs::metadata(path).await else { continue };
        if meta.len() > 16 * 1024 * 1024 {
            continue;
        }
        let Ok(text) = tokio::fs::read_to_string(path).await else { continue };
        let Ok(parsed) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) else {
            continue;
        };
        let hit = match only_type {
            Some(t) => match state.plugins.match_json_file(path, &parsed, Some(t)).await {
                Some(h) => Some(h),
                None => state.plugins.match_json_file(path, &parsed, None).await,
            },
            None => state.plugins.match_json_file(path, &parsed, None).await,
        };
        if let Some(h) = hit {
            json_matches.insert(path.to_string(), h);
        }
    }
    let reg = state.plugins.registry().await;
    state
        .documents
        .import_files(tab_id, files, &reg, &json_matches, target)
        .await
}

#[tauri::command]
pub async fn bp_read_media_preview(
    state: State<'_, AppState>,
    tab_id: String,
    file_path: String,
) -> Result<Option<String>, String> {
    Ok(build_media_preview_url(&state, &tab_id, &file_path))
}

#[tauri::command]
pub async fn bp_read_binary_preview(
    state: State<'_, AppState>,
    tab_id: String,
    file_path: String,
    plugin_id: String,
) -> Result<tauri::ipc::Response, String> {
    let registry = state.plugins.registry().await;
    let bytes = read_binary_preview_framed(&state, &tab_id, &file_path, &plugin_id, &registry);
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn bp_load_drafts(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(state.stores.load_drafts().await)
}

#[tauri::command]
pub async fn bp_save_drafts(state: State<'_, AppState>, payload: Value) -> Result<bool, String> {
    state.stores.save_drafts(payload).await
}

#[tauri::command]
pub async fn bp_run_history(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    Ok(state.stores.run_history().await)
}

#[tauri::command]
pub async fn bp_record_run(state: State<'_, AppState>, entry: Value) -> Result<Vec<Value>, String> {
    Ok(state.stores.record_run(entry).await)
}

#[tauri::command]
pub async fn bp_load_run_cache(
    state: State<'_, AppState>,
    cache_key: String,
) -> Result<Value, String> {
    Ok(state.stores.load_run_cache(&cache_key).await)
}

#[tauri::command]
pub async fn bp_save_run_cache(
    state: State<'_, AppState>,
    cache_key: String,
    payload: Value,
) -> Result<bool, String> {
    Ok(state.stores.save_run_cache(&cache_key, payload).await)
}

#[tauri::command]
pub fn bp_set_dirty(state: State<'_, AppState>, dirty: bool) {
    state.dirty.store(dirty, Ordering::SeqCst);
}

#[tauri::command]
pub fn bp_hide_to_tray(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    let state = app.state::<AppState>();
    state.window_visible.store(false, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub async fn bp_allow_close(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if state.stopping_for_exit.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    state.cancel_all_native_runs().await;
    state.stop_all_native_watchers().await;
    state.live_sync.dispose().await;
    state.plugins.shutdown_all().await;
    state.closing_confirmed.store(true, Ordering::SeqCst);
    state.stopping_for_exit.store(false, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.destroy();
    } else {
        app.exit(0);
    }
    Ok(())
}
