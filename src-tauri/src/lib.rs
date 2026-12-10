mod commands;
mod media;
mod runtime;
mod state;

use crate::media::handle_bpmedia_request;
use crate::runtime::RuntimeBridge;
use crate::state::AppState;
use bp_core::crypto::load_or_create_master_key_hex;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};

fn resolve_user_data_dir(app: &AppHandle) -> PathBuf {
    if let Ok(custom) = std::env::var("BP_STUDIO_USER_DATA") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    if let Ok(config_root) = app.path().config_dir() {
        let primary = config_root.join("BP Studio");
        let legacy = config_root.join("Blueprint Studio");
        if !primary.exists() && legacy.is_dir() {
            return legacy;
        }
        return primary;
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("bpstudio-data"))
}

fn resolve_app_root_dir(app: &AppHandle) -> PathBuf {
    if let Ok(custom) = std::env::var("BP_STUDIO_APP_ROOT") {
        let p = PathBuf::from(custom);
        if p.join("tauri").join("runtime-host.cjs").is_file() {
            return p;
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.to_path_buf());
            if let Some(grand) = parent.parent() {
                candidates.push(grand.to_path_buf());
                if let Some(great) = grand.parent() {
                    candidates.push(great.to_path_buf());
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.clone());
        if let Some(parent) = cwd.parent() {
            candidates.push(parent.to_path_buf());
        }
    }
    let manifest_parent = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.to_path_buf());
    if let Some(p) = manifest_parent {
        candidates.push(p);
    }

    for dir in &candidates {
        if dir.join("tauri").join("runtime-host.cjs").is_file() {
            return dir.clone();
        }
    }
    candidates
        .into_iter()
        .next()
        .unwrap_or_else(|| PathBuf::from("."))
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    if let Some(state) = app.try_state::<AppState>() {
        let rt = state.runtime.clone();
        tauri::async_runtime::spawn(async move {
            rt.notify_window_visibility(true).await;
        });
    }
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "打开 BP Studio", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 BP Studio", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .tooltip("BP Studio")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "quit" => {
                show_main_window(app);
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.close();
                } else {
                    app.exit(0);
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let _ = builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .register_uri_scheme_protocol("bpmedia", |ctx, request| {
            let app = ctx.app_handle();
            if let Some(state) = app.try_state::<AppState>() {
                handle_bpmedia_request(&state, request.uri())
            } else {
                tauri::http::Response::builder()
                    .status(503)
                    .body(Vec::new())
                    .unwrap()
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let user_data_dir = resolve_user_data_dir(&handle);
            let app_root_dir = resolve_app_root_dir(&handle);
            let master_key_hex = load_or_create_master_key_hex(&user_data_dir);
            let runtime = Arc::new(RuntimeBridge::new(
                app_root_dir.clone(),
                user_data_dir.clone(),
                master_key_hex,
            ));

            let state = AppState::new(user_data_dir, app_root_dir, runtime.clone());
            app.manage(state);

            let rt_attach = runtime.clone();
            let handle_for_rt = handle.clone();
            tauri::async_runtime::spawn(async move {
                rt_attach.attach_app(handle_for_rt).await;
                let _ = rt_attach.ensure_started().await;
            });

            let _ = setup_tray(&handle);
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Focused(focused) => {
                if *focused {
                    if let Some(state) = window.app_handle().try_state::<AppState>() {
                        let rt = state.runtime.clone();
                        tauri::async_runtime::spawn(async move {
                            rt.notify_window_visibility(true).await;
                        });
                    }
                }
            }
            WindowEvent::CloseRequested { api, .. } => {
                let app = window.app_handle();
                if let Some(state) = app.try_state::<AppState>() {
                    if state.closing_confirmed.load(Ordering::SeqCst) {
                        return;
                    }
                    let dirty = state.dirty.load(Ordering::SeqCst);
                    let runs = state.total_active_runs();
                    let watchers = state.active_watchers.load(Ordering::SeqCst);
                    let stopping = state.stopping_for_exit.load(Ordering::SeqCst);
                    if dirty || runs > 0 || watchers > 0 || stopping {
                        api.prevent_close();
                        if !stopping {
                            show_main_window(app);
                            let _ = app.emit(
                                "blueprint:before-close",
                                json!({ "runs": runs, "watchers": watchers }),
                            );
                        }
                        return;
                    }
                    let rt = state.runtime.clone();
                    let native_runs = state.native_runs.clone();
                    tauri::async_runtime::block_on(async move {
                        {
                            let guard = native_runs.lock().await;
                            for handle in guard.values() {
                                handle.cancel.cancel();
                            }
                        }
                        rt.shutdown().await;
                    });
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::bp_rpc,
            commands::bp_read_media_preview,
            commands::bp_read_binary_preview,
            commands::bp_read_mocap_asset,
            commands::bp_load_drafts,
            commands::bp_save_drafts,
            commands::bp_run_history,
            commands::bp_record_run,
            commands::bp_load_run_cache,
            commands::bp_save_run_cache,
            commands::bp_set_dirty,
            commands::bp_allow_close,
            commands::bp_hide_to_tray,
        ])
        .run(tauri::generate_context!())
        .expect("error while running BP Studio (Tauri v2)");
}
