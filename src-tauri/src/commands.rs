use crate::media::{build_media_preview_url, read_binary_preview_framed, read_mocap_asset_bytes};
use crate::state::AppState;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use tauri::{AppHandle, Manager, State};

#[tauri::command]
pub async fn bp_rpc(
    state: State<'_, AppState>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    state.runtime.call(&method, params).await
}

#[tauri::command]
pub async fn bp_read_media_preview(
    state: State<'_, AppState>,
    tab_id: String,
    file_path: String,
) -> Result<Option<String>, String> {
    // Ensure locations have been restored if invoked early.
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
    let _ = state.runtime.call("stop-all", json!({})).await;
    state.runtime.shutdown().await;
    state.closing_confirmed.store(true, Ordering::SeqCst);
    state.stopping_for_exit.store(false, Ordering::SeqCst);
    app.exit(0);
    Ok(())
}
