use crate::media::{build_media_preview_url, read_binary_preview_framed, read_mocap_asset_bytes};
use crate::state::{AppState, NativeRunHandle};
use bp_core::ai_http::can_ai_node_run_natively;
use bp_core::compiler::{compile_document, CompileOptions};
use bp_core::diagnostics::diagnose_document;
use bp_core::engine::{run_blueprint, CancelToken, PauseRequest, ResumeDecision, RunOptions};
use bp_core::script::{decompile_blueprint_to_script, decompile_blueprint_with_map};
use bp_core::types::BlueprintDoc;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{oneshot, Mutex};

const MAX_GLOBAL_CONCURRENT_RUNS: usize = 16;

fn doc_fully_native_for_execution(
    state: &AppState,
    doc: &BlueprintDoc,
    providers: &HashMap<String, bp_core::engine::AiProviderConfig>,
) -> bool {
    if !state.core_registry.can_execute_natively(doc) {
        return false;
    }
    let ai_ok = |nodes: &[bp_core::types::NodeInstance]| {
        nodes.iter().all(|n| {
            if n.type_id == "ai.agent" {
                doc.demo == Some(true) || can_ai_node_run_natively(n, providers)
            } else {
                true
            }
        })
    };
    ai_ok(&doc.nodes) && doc.subgraphs.iter().all(|sg| ai_ok(&sg.nodes))
}

async fn try_launch_native_rust_run(
    app: &AppHandle,
    state: &AppState,
    params: &Value,
) -> Result<bool, String> {
    // Only take the pure-Rust fast-path for standard full runs with zero unported nodes.
    let has_single_node = params
        .get("singleNode")
        .map(|v| !v.is_null())
        .unwrap_or(false);
    let has_trigger = params
        .get("trigger")
        .map(|v| !v.is_null())
        .unwrap_or(false);
    if has_single_node || has_trigger {
        return Ok(false);
    }

    let Some(doc_val) = params.get("doc") else {
        return Ok(false);
    };
    let Ok(doc) = serde_json::from_value::<BlueprintDoc>(doc_val.clone()) else {
        return Ok(false);
    };
    let ai_providers = HashMap::new();
    if !doc_fully_native_for_execution(state, &doc, &ai_providers) {
        return Ok(false);
    }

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

    let pinned_outputs: HashMap<String, Value> = params
        .get("pinnedOutputs")
        .and_then(|v| v.as_object())
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();

    let loc = state.get_location(&tab_id);
    let workspace = loc.as_ref().and_then(|l| l.workspace.as_deref()).map(PathBuf::from);
    let imported_files = loc
        .as_ref()
        .map(|l| l.imported_files.iter().map(PathBuf::from).collect())
        .unwrap_or_default();

    let cancel = CancelToken::new();
    let pending_pause: Arc<Mutex<Option<(String, oneshot::Sender<ResumeDecision>)>>> =
        Arc::new(Mutex::new(None));

    {
        let mut guard = state.native_runs.lock().await;
        if guard.contains_key(&run_id) {
            return Err("运行 ID 已存在".to_string());
        }
        guard.insert(
            run_id.clone(),
            NativeRunHandle {
                cancel: cancel.clone(),
                pending_pause: pending_pause.clone(),
            },
        );
    }
    state.native_run_count.fetch_add(1, Ordering::SeqCst);

    let app_for_task = app.clone();
    let registry = state.core_registry.clone();
    let native_runs = state.native_runs.clone();
    let run_id_task = run_id.clone();
    let is_demo = doc.demo == Some(true);

    let app_for_events = app.clone();
    let on_event = Arc::new(move |evt: Value| {
        let _ = app_for_events.emit("blueprint:event", evt);
    });

    let pause_slot = pending_pause.clone();
    let pause_handler = Arc::new(move |req: PauseRequest| {
        let slot = pause_slot.clone();
        Box::pin(async move {
            let (tx, rx) = oneshot::channel::<ResumeDecision>();
            {
                let mut g = slot.lock().await;
                *g = Some((req.pause_id.clone(), tx));
            }
            rx.await.map_err(|_| "运行已停止".to_string())
        })
            as std::pin::Pin<
                Box<dyn std::future::Future<Output = Result<ResumeDecision, String>> + Send>,
            >
    });

    tauri::async_runtime::spawn(async move {
        let outcome = run_blueprint(
            &doc,
            registry,
            RunOptions {
                run_id: run_id_task.clone(),
                workspace,
                imported_files,
                demo: is_demo,
                pinned_outputs,
                cancel: cancel.clone(),
                on_event,
                pause_handler: Some(pause_handler),
                ..Default::default()
            },
        )
        .await;

        {
            let mut g = native_runs.lock().await;
            g.remove(&run_id_task);
        }
        if let Some(st) = app_for_task.try_state::<AppState>() {
            st.native_run_count.fetch_sub(1, Ordering::SeqCst);
        }

        let (phase, message) = match outcome {
            Ok(res) => {
                let msg = if !res.failures.is_empty() {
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
    // Pure-Rust fast-paths for validate / diagnose / format-script when document only uses native bp-core nodes
    if method == "validate" {
        if let Some(doc_val) = params.get("doc") {
            if let Ok(doc) = serde_json::from_value::<BlueprintDoc>(doc_val.clone()) {
                if state.core_registry.can_execute_natively(&doc) {
                    let compiled = compile_document(
                        &doc,
                        &state.core_registry.specs,
                        CompileOptions {
                            allow_missing_plugins: true,
                            active_subgraph: None,
                        },
                    )?;
                    return serde_json::to_value(compiled.doc).map_err(|e| e.to_string());
                }
            }
        }
    }

    if method == "diagnose" {
        if let Some(doc_val) = params.get("doc") {
            if let Ok(doc) = serde_json::from_value::<BlueprintDoc>(doc_val.clone()) {
                if state.core_registry.can_execute_natively(&doc) {
                    let issues = diagnose_document(&doc, &state.core_registry.specs);
                    return serde_json::to_value(issues).map_err(|e| e.to_string());
                }
            }
        }
    }

    if method == "format-script" {
        if let Some(doc_val) = params.get("doc") {
            if let Ok(doc) = serde_json::from_value::<BlueprintDoc>(doc_val.clone()) {
                if state.core_registry.can_execute_natively(&doc) {
                    let include_meta = params
                        .pointer("/options/includeMeta")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let with_map = params
                        .pointer("/options/withMap")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    if with_map {
                        let out = decompile_blueprint_with_map(
                            &doc,
                            &state.core_registry.specs,
                            include_meta,
                        );
                        return serde_json::to_value(out).map_err(|e| e.to_string());
                    }
                    let text = decompile_blueprint_to_script(
                        &doc,
                        &state.core_registry.specs,
                        include_meta,
                    );
                    return Ok(Value::String(text));
                }
            }
        }
    }

    if method == "run" && try_launch_native_rust_run(&app, &state, &params).await? {
        return Ok(Value::Bool(true));
    }

    if method == "stop" {
        if let Some(run_id) = params.get("id").and_then(|v| v.as_str()) {
            let native = {
                let guard = state.native_runs.lock().await;
                guard.get(run_id).map(|h| h.cancel.clone())
            };
            if let Some(token) = native {
                token.cancel();
                return Ok(Value::Bool(true));
            }
        }
    }

    if method == "resume" {
        if let Some(run_id) = params.get("id").and_then(|v| v.as_str()) {
            let slot = {
                let guard = state.native_runs.lock().await;
                guard.get(run_id).map(|h| h.pending_pause.clone())
            };
            if let Some(pending) = slot {
                if let Some(dec_val) = params.get("decision") {
                    if let Ok(decision) = serde_json::from_value::<ResumeDecision>(dec_val.clone())
                    {
                        let mut g = pending.lock().await;
                        if let Some((pid, tx)) = g.take() {
                            if pid == decision.pause_id {
                                let _ = tx.send(decision);
                            } else {
                                *g = Some((pid, tx));
                            }
                        }
                    }
                }
                return Ok(Value::Bool(true));
            }
        }
    }

    state.runtime.call(&method, params).await
}

#[tauri::command]
pub async fn bp_read_media_preview(
    state: State<'_, AppState>,
    tab_id: String,
    file_path: String,
) -> Result<Option<String>, String> {
    state.runtime.ensure_started().await?;
    Ok(build_media_preview_url(&state, &tab_id, &file_path))
}

#[tauri::command]
pub async fn bp_read_binary_preview(
    state: State<'_, AppState>,
    tab_id: String,
    file_path: String,
) -> Result<tauri::ipc::Response, String> {
    state.runtime.ensure_started().await?;
    let bytes = read_binary_preview_framed(&state, &tab_id, &file_path);
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn bp_read_mocap_asset(
    state: State<'_, AppState>,
    filename: String,
) -> Result<tauri::ipc::Response, String> {
    let bytes = read_mocap_asset_bytes(&state, &filename)?;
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
    let runtime = state.runtime.clone();
    tauri::async_runtime::spawn(async move {
        runtime.notify_window_visibility(false).await;
    });
    Ok(())
}

#[tauri::command]
pub async fn bp_allow_close(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if state.stopping_for_exit.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    state.cancel_all_native_runs().await;
    let _ = state.runtime.call("stop-all", json!({})).await;
    state.runtime.shutdown().await;
    state.closing_confirmed.store(true, Ordering::SeqCst);
    state.stopping_for_exit.store(false, Ordering::SeqCst);
    app.exit(0);
    Ok(())
}
