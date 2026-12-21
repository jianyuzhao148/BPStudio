mod commands;
mod documents;
mod editor;
mod frame_worker;
mod live_sync;
mod media;
mod native_ui;
mod plugins;
mod settings;
mod state;

use crate::live_sync::{configured_sync_port, NativeLiveSync};
use crate::media::handle_bpmedia_request;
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

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    if let Some(state) = app.try_state::<AppState>() {
        state.window_visible.store(true, Ordering::SeqCst);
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
            let master_key_hex = load_or_create_master_key_hex(&user_data_dir);
            let live_sync = Arc::new(NativeLiveSync::new(None));

            let state = AppState::new(
                user_data_dir,
                master_key_hex,
                live_sync.clone(),
            );
            state
                .documents
                .attach_watcher(handle.clone(), state.plugins.clone());
            state.live_sync.start(
                handle.clone(),
                state.runtime.clone(),
                configured_sync_port(),
            );
            let plugins_boot = state.plugins.clone();
            plugins_boot.attach_app(handle.clone());
            app.manage(state);
            tauri::async_runtime::spawn(async move {
                plugins_boot.initialize().await;
            });

            let _ = setup_tray(&handle);
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Destroyed if window.label() == frame_worker::LABEL => {
                if let Some(state) = window.app_handle().try_state::<AppState>() {
                    state.plugins.frame_worker.disconnect();
                }
            }
            _ if window.label() != "main" => {}
            WindowEvent::Destroyed => {
                if let Some(worker) = window.app_handle().get_webview_window(frame_worker::LABEL) {
                    let _ = worker.destroy();
                }
            }
            WindowEvent::Focused(focused) => {
                if *focused {
                    if let Some(state) = window.app_handle().try_state::<AppState>() {
                        state.window_visible.store(true, Ordering::SeqCst);
                        let docs = state.documents.clone();
                        let plugins = state.plugins.clone();
                        let sync = state.live_sync.clone();
                        let app_handle = window.app_handle().clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = sync.refresh_external(Some(&app_handle)).await;
                            let reg = plugins.registry().await;
                            docs.check_all_and_emit(&app_handle, &reg).await;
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
                    let watchers = state.total_active_watchers();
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
                    let plugins = state.plugins.clone();
                    let runtime = state.runtime.clone();
                    let sync = state.live_sync.clone();
                    tauri::async_runtime::block_on(async move {
                        runtime.cancel_all_runs().await;
                        runtime.stop_all_watchers().await;
                        sync.dispose().await;
                        plugins.shutdown_all().await;
                    });
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::bp_rpc,
            frame_worker::bp_register_frames,
            frame_worker::bp_finish_frame,
            commands::bp_read_media_preview,
            commands::bp_read_binary_preview,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::documents::NativeDocuments;
    use crate::settings::{builtin_catalog, inspect_embedded_subgraph, NativeServiceSettings};
    use bp_core::builtins::create_builtin_registry;
    use bp_core::crypto::load_or_create_master_key_hex;
    use uuid::Uuid;

    // Opt-in because this starts a real WebView2 event loop and runs local plugin code.
    #[cfg(windows)]
    #[test]
    #[ignore = "set BP_TEST_PLUGIN_DIR to a trusted directory containing a web worker plugin"]
    fn desktop_plugin_workers_register_on_startup_and_rescan() {
        let directory = std::env::var("BP_TEST_PLUGIN_DIR").expect("set BP_TEST_PLUGIN_DIR");
        assert!(std::env::var_os("BP_STUDIO_PLUGIN_DIRS").is_none());
        let dir = std::env::temp_dir().join(format!("bp-worker-{}", Uuid::new_v4()));
        let state = AppState::new(dir.clone(), None, Arc::new(NativeLiveSync::new(None)));
        tauri::async_runtime::block_on(state.settings.save_patch(&json!({
            "plugins": { "directory": directory, "allowExternal": true }
        }))).unwrap();
        let mut context = tauri::generate_context!();
        context.config_mut().app.windows.clear();
        let (tx, rx) = std::sync::mpsc::channel();
        let app = tauri::Builder::default()
            .any_thread()
            .invoke_handler(tauri::generate_handler![
                frame_worker::bp_register_frames,
                frame_worker::bp_finish_frame,
            ])
            .setup(move |app| {
                let handle = app.handle().clone();
                let plugins = state.plugins.clone();
                plugins.attach_app(handle.clone());
                app.manage(state);
                tauri::async_runtime::spawn(async move {
                    for scan in 0..2 {
                        if scan > 0 {
                            plugins.reload().await;
                        }
                        let registry = plugins.registry().await;
                        let keys: Vec<_> = registry.services.keys().cloned().collect();
                        let status = plugins.status().await;
                        tx.send((keys, status)).unwrap();
                    }
                    plugins.shutdown_all().await;
                    handle.exit(0);
                });
                Ok(())
            })
            .build(context)
            .unwrap();
        app.run_return(|_, _| {});
        for _ in 0..2 {
            let (keys, status) = rx.try_recv().unwrap();
            println!("plugins: {}, services: {keys:?}", status["external"].as_array().unwrap().len());
            assert_eq!(status["errors"], json!([]));
            assert!(keys.iter().any(|key| key.starts_with("web:")));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn native_settings_bpta1_roundtrip_and_redaction_match_contract() {
        let dir = std::env::temp_dir().join(format!("bp-tauri-settings-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let key = load_or_create_master_key_hex(&dir);
        let store = NativeServiceSettings::new(dir.clone(), key);

        let catalog = builtin_catalog();
        assert!(catalog.get("registry").and_then(|v| v.as_object()).map(|m| m.len()).unwrap_or(0) >= 60);
        assert!(catalog.get("wireTypes").and_then(|v| v.as_object()).is_some());

        let pub_after = store
            .save_patch(&json!({
                "providers": {
                    "deepseek": {
                        "apiKey": "sk-tauri-rust-secret-123",
                        "model": "deepseek-reasoner"
                    }
                },
                "mcpServers": [
                    {
                        "id": "mcp-1",
                        "name": "Local MCP",
                        "transport": "http",
                        "url": "http://127.0.0.1:9999",
                        "authToken": "tok-super-secret",
                        "headers": { "Authorization": "Bearer hdr-secret", "X-Normal": "plain-ok" }
                    }
                ],
                "security": {
                    "allowedExecEnvVars": ["MY_SAFE_ENV"]
                }
            }))
            .await
            .expect("save_patch ok");

        // Public UI snapshot MUST NOT leak raw secrets
        let pub_text = serde_json::to_string(&pub_after).unwrap();
        assert!(!pub_text.contains("sk-tauri-rust-secret-123"));
        assert!(!pub_text.contains("tok-super-secret"));
        assert!(!pub_text.contains("hdr-secret"));
        assert_eq!(pub_after.pointer("/providers/deepseek/hasApiKey"), Some(&json!(true)));
        assert_eq!(pub_after.pointer("/mcpServers/0/hasAuthToken"), Some(&json!(true)));
        assert_eq!(
            pub_after.pointer("/mcpServers/0/headers/Authorization"),
            Some(&json!("__BP_MASKED_SECRET__"))
        );
        assert_eq!(
            pub_after.pointer("/mcpServers/0/headers/X-Normal"),
            Some(&json!("plain-ok"))
        );

        // Disk file MUST NOT contain plaintext secrets
        let disk_raw = std::fs::read_to_string(dir.join("service-settings.json")).unwrap();
        assert!(!disk_raw.contains("sk-tauri-rust-secret-123"));
        assert!(!disk_raw.contains("tok-super-secret"));
        assert!(disk_raw.contains("enc:"));

        // Subsequent patch sending masked placeholder MUST preserve original secret
        let _ = store
            .save_patch(&json!({
                "mcpServers": [
                    {
                        "id": "mcp-1",
                        "name": "Local MCP Renamed",
                        "transport": "http",
                        "url": "http://127.0.0.1:9999",
                        "args": "-y \"@scope/mcp server\" .",
                        "headers": { "Authorization": "__BP_MASKED_SECRET__", "X-Normal": "plain-ok" }
                    }
                ]
            }))
            .await
            .expect("second patch ok");
        // Third patch omitting `headers` MUST preserve previously stored headers & normalize string args
        let pub_third = store
            .save_patch(&json!({
                "mcpServers": [
                    {
                        "id": "mcp-1",
                        "name": "Local MCP Kept",
                        "transport": "http",
                        "url": "http://127.0.0.1:9999",
                        "args": "-y \"@scope/mcp server\" ."
                    }
                ]
            }))
            .await
            .expect("third patch ok");
        assert_eq!(
            pub_third.pointer("/mcpServers/0/args"),
            Some(&json!(["-y", "@scope/mcp server", "."]))
        );
        assert_eq!(
            pub_third.pointer("/mcpServers/0/headers/Authorization"),
            Some(&json!("__BP_MASKED_SECRET__"))
        );
        let rt = store.runtime();
        assert_eq!(rt.ai_providers["deepseek"].api_key, "sk-tauri-rust-secret-123");
        assert_eq!(rt.ai_providers["deepseek"].default_model, "deepseek-reasoner");
        assert_eq!(rt.allowed_exec_env_vars, vec!["MY_SAFE_ENV".to_string()]);
        assert_eq!(rt.ai_mcp_servers["mcp-1"].args, vec!["-y", "@scope/mcp server", "."]);
        assert_eq!(
            rt.ai_mcp_servers["mcp-1"].headers.get("Authorization").map(String::as_str),
            Some("Bearer hdr-secret")
        );

        let status = store.builtin_plugin_status(&rt);
        assert_eq!(status.get("platform"), Some(&json!("desktop")));
        assert_eq!(status.pointer("/policy/allowExternal"), Some(&json!(false)));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn native_documents_open_recent_sync_ack_and_subgraph_inspect_work() {
        let dir = std::env::temp_dir().join(format!("bp-tauri-docs-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let bp_file = dir.join("hello.bp");
        std::fs::write(
            &bp_file,
            "workflow(\"Hello Native\", () => {\n  bp.log({ message: \"hi\" })\n})\n",
        )
        .unwrap();

        let reg = create_builtin_registry();
        let docs = NativeDocuments::new(&dir);
        let tab_id = Uuid::new_v4().to_string();

        let opened = docs
            .open_path(&tab_id, &bp_file, &reg)
            .await
            .expect("open_path ok");
        assert_eq!(opened.get("tabId"), Some(&json!(tab_id)));
        assert_eq!(opened.pointer("/doc/name"), Some(&json!("Hello Native")));
        assert!(docs.location(&tab_id).and_then(|l| l.file).is_some());

        let recents = docs.recent_files(&reg).await;
        assert_eq!(recents.as_array().map(|a| a.len()), Some(1));
        assert_eq!(recents.pointer("/0/preview/name"), Some(&json!("Hello Native")));

        // Modify file externally -> sync_tab_files detects "modified"
        std::fs::write(
            &bp_file,
            "workflow(\"Hello Edited\", () => {\n  bp.log({ message: \"updated\" })\n})\n",
        )
        .unwrap();
        let sync_events = docs.sync_tab_files(Some(&vec![tab_id.clone()]), &reg).await;
        assert_eq!(sync_events.pointer("/0/kind"), Some(&json!("modified")));
        assert_eq!(sync_events.pointer("/0/doc/name"), Some(&json!("Hello Edited")));
        let digest = sync_events
            .pointer("/0/digest")
            .and_then(|v| v.as_str())
            .unwrap()
            .to_string();
        let rev = sync_events.pointer("/0/revision").and_then(|v| v.as_u64());
        assert!(docs.acknowledge_tab_sync(&tab_id, &digest, rev).await);
        // After acknowledgement, sync_tab_files produces no pending diff
        let sync_after = docs.sync_tab_files(Some(&vec![tab_id.clone()]), &reg).await;
        assert_eq!(sync_after.as_array().map(|a| a.len()), Some(0));

        // Embedded subgraph inspection
        let sg_view = inspect_embedded_subgraph(
            "sg-1",
            Some(&json!([{
                "id": "sg-1",
                "name": "Inner Flow",
                "inputs": [],
                "outputs": [],
                "nodes": [
                    { "id": "in1", "typeId": "subgraph.input", "version": 1, "x": 0, "y": 0, "config": {} },
                    { "id": "out1", "typeId": "subgraph.output", "version": 1, "x": 240, "y": 0, "config": {} }
                ],
                "edges": [
                    { "from": { "nodeId": "in1", "pinId": "done" }, "to": { "nodeId": "out1", "pinId": "in" } }
                ],
                "variables": [],
                "comments": []
            }])),
            &reg,
        )
        .expect("subgraph inspect ok");
        assert_eq!(sg_view.get("title"), Some(&json!("Inner Flow")));
        assert_eq!(sg_view.get("nodes").and_then(|v| v.as_array()).map(|a| a.len()), Some(2));

        docs.forget(&tab_id).await.unwrap();
        assert!(docs.location(&tab_id).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn native_live_sync_http_bridge_cors_and_remote_stop_match_protocol() {
        use crate::live_sync::NativeLiveSync;
        use bp_core::types::{resolve_audit_tier, NodeInstance};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpStream;

        // Verify real generated builtin-catalog.json hydrates dynamic audit tiers cleanly
        let mut reg = create_builtin_registry();
        reg.hydrate_metadata_from_catalog(&builtin_catalog());
        let py_node: NodeInstance = serde_json::from_value(json!({
            "id": "p1", "typeId": "code.script", "version": 1, "x": 0, "y": 0,
            "config": { "language": "python", "code": "RESULT = 1" }
        }))
        .unwrap();
        let js_node: NodeInstance = serde_json::from_value(json!({
            "id": "j1", "typeId": "code.script", "version": 1, "x": 0, "y": 0,
            "config": { "language": "javascript", "code": "return 1" }
        }))
        .unwrap();
        assert_eq!(
            resolve_audit_tier(&py_node, reg.specs.get("code.script")),
            "side-effect"
        );
        assert_eq!(
            resolve_audit_tier(&js_node, reg.specs.get("code.script")),
            "pure"
        );
        let ai_node: NodeInstance = serde_json::from_value(json!({
            "id": "a1", "typeId": "ai.agent", "version": 1, "x": 0, "y": 0, "config": {}
        }))
        .unwrap();
        assert_eq!(
            resolve_audit_tier(&ai_node, reg.specs.get("ai.agent")),
            "cost"
        );

        // Verify NativeLiveSync disk store + HTTP bridge + localhost CORS + stop signals
        let dir = std::env::temp_dir().join(format!("bp-tauri-livesync-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let sync = Arc::new(NativeLiveSync::with_options(
            dir.clone(),
            "desktop-origin-1".to_string(),
            22_000,
            4_000,
        ));
        let addr = sync
            .start_http_server("127.0.0.1:0")
            .await
            .expect("bind ephemeral live-sync port");

        sync.upsert(
            json!({
                "id": "run:desk-1",
                "kind": "running",
                "runId": "desk-1",
                "name": "Desktop Run",
                "phase": "running",
                "progress": 42
            }),
            true,
        )
        .await
        .expect("desktop upsert");

        async fn send_raw_http(addr: std::net::SocketAddr, req: &str) -> String {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            stream.write_all(req.as_bytes()).await.unwrap();
            let mut out = Vec::new();
            stream.read_to_end(&mut out).await.unwrap();
            String::from_utf8_lossy(&out).into_owned()
        }

        // 1) Non-localhost Origin is rejected with 403
        let evil_resp = send_raw_http(
            addr,
            "GET /api/live-tasks HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\n\r\n",
        )
        .await;
        assert!(evil_resp.starts_with("HTTP/1.1 403"));

        // 2) Localhost Web client upserts its own task via POST /api/live-tasks/upsert
        let web_body = json!({
            "task": {
                "id": "run:web-1",
                "kind": "running",
                "source": "web",
                "originId": "web-origin-1",
                "runId": "web-1",
                "name": "Web Dashboard Run",
                "phase": "running"
            }
        })
        .to_string();
        let upsert_req = format!(
            "POST /api/live-tasks/upsert HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://127.0.0.1:4173\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            web_body.len(),
            web_body
        );
        let upsert_resp = send_raw_http(addr, &upsert_req).await;
        assert!(upsert_resp.starts_with("HTTP/1.1 200"));
        assert!(upsert_resp.contains("Access-Control-Allow-Origin: http://127.0.0.1:4173"));

        // 3) Desktop's list_external() sees web-1 but excludes its own desk-1
        let ext = sync.list_external().await;
        assert_eq!(ext.len(), 1);
        assert_eq!(ext[0].get("id"), Some(&json!("run:web-1")));

        // 4) Desktop requests remote stop of web-1; web-origin-1 receives it on next GET poll
        assert!(sync.request_stop("run:web-1").await);
        let poll_resp = send_raw_http(
            addr,
            "GET /api/live-tasks?originId=web-origin-1 HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://localhost:4173\r\n\r\n",
        )
        .await;
        assert!(poll_resp.starts_with("HTTP/1.1 200"));
        let (_, body_part) = poll_resp.split_once("\r\n\r\n").unwrap();
        let parsed: serde_json::Value = serde_json::from_str(body_part).unwrap();
        assert_eq!(parsed.get("ok"), Some(&json!(true)));
        assert_eq!(parsed.pointer("/tasks/0/id"), Some(&json!("run:desk-1")));
        assert_eq!(parsed.pointer("/stopIds/0"), Some(&json!("run:web-1")));

        // 5) dispose() removes owned desktop task file
        sync.dispose().await;
        let remaining = sync.list(None, true).await;
        assert!(remaining.iter().all(|t| t.get("id") != Some(&json!("run:desk-1"))));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tauri_bridge_js_rpc_methods_match_commands_rs_100_percent() {
        let manifest_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let root = manifest_dir.parent().unwrap();
        let bridge_js = std::fs::read_to_string(root.join("tauri/bridge.js"))
            .expect("read tauri/bridge.js");
        let commands_rs = std::fs::read_to_string(manifest_dir.join("src/commands.rs"))
            .expect("read src-tauri/src/commands.rs");

        // Extract every `rpc("<method>"` call from tauri/bridge.js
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
        assert!(
            rpc_methods.len() >= 30,
            "expected at least 30 rpc() calls in tauri/bridge.js, found {}",
            rpc_methods.len()
        );

        let mut missing = Vec::new();
        for method in &rpc_methods {
            let needle = format!("\"{}\"", method);
            if !commands_rs.contains(&needle) {
                missing.push(method.clone());
            }
        }
        assert!(
            missing.is_empty(),
            "tauri/bridge.js invokes RPC methods missing in src-tauri/src/commands.rs: {:?}",
            missing
        );
        assert!(!bridge_js.contains("bp_register_frames"));
        let worker = std::fs::read_to_string(root.join("tauri/frame-bridge.js")).unwrap();
        assert!(worker.contains("bp_register_frames") && worker.contains("bp_finish_frame"));
    }
}
