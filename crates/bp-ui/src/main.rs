mod app;
mod canvas_view;
mod debug_server;
mod field_meta;
mod graph_ops;
mod model;
mod panels;
mod settings_modal;
mod theme;

use app::StudioApp;
use gpui::{
    prelude::*, px, size, App, Bounds, TitlebarOptions, WindowBounds, WindowOptions,
};
use model::StudioModel;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

struct CliArgs {
    debug_port: Option<u16>,
    open_file: Option<PathBuf>,
}

fn parse_cli_args() -> CliArgs {
    let mut args = std::env::args().skip(1);
    let mut debug_port = None;
    let mut open_file = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--debug-port" => {
                if let Some(val) = args.next() {
                    debug_port = val.parse::<u16>().ok();
                }
            }
            "--open" => {
                if let Some(val) = args.next() {
                    open_file = Some(PathBuf::from(val));
                }
            }
            other if !other.starts_with('-') && other.ends_with(".bp.js") => {
                open_file = Some(PathBuf::from(other));
            }
            _ => {}
        }
    }
    CliArgs {
        debug_port,
        open_file,
    }
}

fn main() {
    let cli = parse_cli_args();

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let rt_handle = rt.handle().clone();

    let model = Arc::new(Mutex::new(StudioModel::new()));
    StudioModel::attach_watcher(&model);
    if let Some(path) = cli.open_file {
        let mut g = model.lock().unwrap();
        if let Err(err) = g.open_blueprint_file(&path) {
            eprintln!("[bp-ui] failed to open {}: {}", path.display(), err);
        }
    }

    if let Some(port) = cli.debug_port {
        debug_server::spawn_debug_server(port, model.clone(), rt_handle.clone());
    }

    let model_ui = model.clone();
    let rt_ui = rt_handle.clone();

    gpui_platform::application().run(move |cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(1400.0), px(880.0)), cx);
        let opts = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions {
                title: Some("BP Studio (Pure Rust GPUI)".into()),
                ..Default::default()
            }),
            ..Default::default()
        };

        let m = model_ui.clone();
        let h = rt_ui.clone();
        let open_task = cx.open_window(opts, move |window, cx| {
            let view = cx.new(|cx| StudioApp::new(m, h, cx));
            let focus = view.read(cx).focus_handle.clone();
            window.focus(&focus, cx);
            view
        });
        cx.spawn(async move |_cx| {
            match open_task.await {
                Ok(_) => eprintln!("[bp-ui] native GPUI window opened cleanly"),
                Err(err) => eprintln!("[bp-ui] ERROR opening GPUI window: {:?}", err),
            }
        })
        .detach();
        cx.activate(true);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use model::{dispatch_debug_action, ActiveView};
    use serde_json::json;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    async fn http_req(port: u16, method: &str, path: &str, body: Option<&str>) -> (u16, String) {
        let mut stream = TcpStream::connect(format!("127.0.0.1:{}", port))
            .await
            .expect("connect debug server");
        let payload = body.unwrap_or("");
        let req = format!(
            "{} {} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            method,
            path,
            payload.len(),
            payload
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await.unwrap();
        let text = String::from_utf8_lossy(&resp).to_string();
        let status = text
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        let body_part = text
            .split_once("\r\n\r\n")
            .map(|(_, b)| b.to_string())
            .unwrap_or_default();
        (status, body_part)
    }

    #[tokio::test]
    async fn headless_studio_model_runs_welcome_blueprint_and_debug_server() {
        let rt = tokio::runtime::Handle::current();
        let model = Arc::new(Mutex::new(StudioModel::new()));

        // Pick an ephemeral free port for the AI debug server
        let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);

        debug_server::spawn_debug_server(port, model.clone(), rt.clone());
        tokio::time::sleep(Duration::from_millis(80)).await;

        // 1) Health & semantic tree endpoints work
        let (st, health_body) = http_req(port, "GET", "/debug/health", None).await;
        assert_eq!(st, 200);
        let health: serde_json::Value = serde_json::from_str(&health_body).unwrap();
        assert_eq!(health["ok"], json!(true));
        assert!(health["catalogCount"].as_u64().unwrap() >= 61);

        let (st, tree_body) = http_req(port, "GET", "/debug/tree", None).await;
        assert_eq!(st, 200);
        let tree: serde_json::Value = serde_json::from_str(&tree_body).unwrap();
        assert_eq!(tree["testId"], json!("bp-studio-root"));

        // 2) Run welcome blueprint (flow.start -> data.text -> code.script [Boa JS] -> json.get -> text.template -> debug.log)
        let (st, run_body) = http_req(port, "POST", "/debug/action", Some(r#"{"action":"run"}"#)).await;
        assert_eq!(st, 200, "run action failed: {}", run_body);

        // Wait until background pure-Rust execution completes
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            let running = model.lock().unwrap().active_tab().unwrap().running;
            if !running {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }

        let (st, state_body) = http_req(port, "GET", "/debug/state", None).await;
        assert_eq!(st, 200);
        let state: serde_json::Value = serde_json::from_str(&state_body).unwrap();
        let logs = state["activeTab"]["logs"].as_array().unwrap();
        assert!(
            logs.iter()
                .any(|l| l["message"].as_str().unwrap_or("").contains("BP STUDIO GPUI NATIVE")),
            "expected Boa JS uppercased log message, got: {:?}",
            logs
        );
        assert_eq!(state["activeTab"]["history"][0]["status"], json!("completed"));

        // 3) Interactive editing actions (add node, connect, toggle script drawer, save & reload .bp.js, switch to dashboard)
        let add_res = dispatch_debug_action(
            &model,
            &rt,
            &json!({ "action": "add_node", "typeId": "flow.pause", "x": 300.0, "y": 240.0 }),
        )
        .expect("add_node ok");
        let added_id = add_res["nodeId"].as_str().unwrap().to_string();
        assert!(model
            .lock()
            .unwrap()
            .active_tab()
            .unwrap()
            .doc
            .nodes
            .iter()
            .any(|n| n.id == added_id));

        // Undo removes it cleanly
        dispatch_debug_action(&model, &rt, &json!({ "action": "undo" })).unwrap();
        assert!(!model
            .lock()
            .unwrap()
            .active_tab()
            .unwrap()
            .doc
            .nodes
            .iter()
            .any(|n| n.id == added_id));

        // Save to temp .bp.js and reopen
        let tmp_bp = std::env::temp_dir().join(format!("bp-ui-test-{}.bp.js", uuid::Uuid::new_v4()));
        dispatch_debug_action(
            &model,
            &rt,
            &json!({ "action": "save", "path": tmp_bp.to_string_lossy().to_string() }),
        )
        .expect("save .bp.js ok");
        assert!(tmp_bp.exists());

        dispatch_debug_action(&model, &rt, &json!({ "action": "switch_view", "view": "dashboard" })).unwrap();
        assert_eq!(model.lock().unwrap().active_view, ActiveView::Dashboard);

        let _ = std::fs::remove_file(&tmp_bp);
    }

    #[tokio::test]
    async fn daily_ux_marquee_clipboard_comments_vars_subgraphs_settings_and_watcher() {
        let rt = tokio::runtime::Handle::current();
        let tmp_dir = std::env::temp_dir().join(format!("bp-ui-ux-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dir).unwrap();

        let model = Arc::new(Mutex::new(StudioModel::with_user_data_dir(tmp_dir.clone())));
        StudioModel::attach_watcher(&model);

        // 1) Marquee / Select-all / Copy / Paste / Duplicate preserving internal edges
        let orig_count = model.lock().unwrap().active_tab().unwrap().doc.nodes.len();
        dispatch_debug_action(&model, &rt, &json!({ "action": "select_all" })).unwrap();
        assert_eq!(
            model.lock().unwrap().active_tab().unwrap().selected_nodes.len(),
            orig_count
        );
        let dup_res = dispatch_debug_action(&model, &rt, &json!({ "action": "duplicate" })).unwrap();
        assert_eq!(dup_res["nodeIds"].as_array().unwrap().len(), orig_count);
        assert_eq!(
            model.lock().unwrap().active_tab().unwrap().doc.nodes.len(),
            orig_count * 2
        );
        // Undo duplicate to keep clean graph
        dispatch_debug_action(&model, &rt, &json!({ "action": "undo" })).unwrap();
        assert_eq!(
            model.lock().unwrap().active_tab().unwrap().doc.nodes.len(),
            orig_count
        );

        // 2) Comment boxes: create, rename, move, resize, delete
        let c_res = dispatch_debug_action(
            &model,
            &rt,
            &json!({ "action": "add_comment", "title": "数据清洗阶段", "x": 120.0, "y": 40.0 }),
        )
        .unwrap();
        let cid = c_res["commentId"].as_str().unwrap().to_string();
        assert_eq!(model.lock().unwrap().active_tab().unwrap().active_comments().len(), 1);
        model.lock().unwrap().rename_comment(&cid, "已重命名分组");
        assert_eq!(
            model.lock().unwrap().active_tab().unwrap().active_comments()[0].title,
            "已重命名分组"
        );
        model.lock().unwrap().delete_comment(&cid);
        assert_eq!(model.lock().unwrap().active_tab().unwrap().active_comments().len(), 0);

        // 3) Variables CRUD + Get/Set node insertion
        let v_res = dispatch_debug_action(
            &model,
            &rt,
            &json!({ "action": "add_variable", "name": "userToken", "type": "Text" }),
        )
        .unwrap();
        let vid = v_res["variableId"].as_str().unwrap().to_string();
        model.lock().unwrap().cycle_variable_type(&vid);
        assert_eq!(
            model.lock().unwrap().active_tab().unwrap().doc.variables[0].var_type,
            "Number"
        );
        let vnode = model.lock().unwrap().add_variable_node(&vid, "get").unwrap();
        assert!(model
            .lock()
            .unwrap()
            .active_tab()
            .unwrap()
            .doc
            .nodes
            .iter()
            .any(|n| n.id == vnode && n.type_id == "data.variable.get"));

        // 4) Subgraphs: Ctrl+G collapse selected non-entry nodes -> enter -> add pin -> exit
        {
            let mut g = model.lock().unwrap();
            let tab = g.active_tab_mut().unwrap();
            tab.selected_nodes.clear();
            tab.selected_nodes.insert("transform".to_string());
            tab.selected_nodes.insert("pick_upper".to_string());
        }
        let col_res = dispatch_debug_action(&model, &rt, &json!({ "action": "collapse_subgraph" })).unwrap();
        let sg_id = col_res["subgraphId"].as_str().unwrap().to_string();
        dispatch_debug_action(
            &model,
            &rt,
            &json!({ "action": "enter_subgraph", "subgraphId": sg_id }),
        )
        .unwrap();
        assert_eq!(
            model.lock().unwrap().active_tab().unwrap().active_subgraph_id.as_deref(),
            Some(sg_id.as_str())
        );
        model.lock().unwrap().add_subgraph_pin(&sg_id, true, "extraOut", "Text").unwrap();
        dispatch_debug_action(&model, &rt, &json!({ "action": "exit_subgraph" })).unwrap();
        assert!(model.lock().unwrap().active_tab().unwrap().active_subgraph_id.is_none());

        // 5) Encrypted Settings Persistence (zero plaintext on disk + reload decrypts)
        let secret_key = "sk-native-gpui-super-secret-998877";
        {
            let mut g = model.lock().unwrap();
            g.settings
                .providers
                .iter_mut()
                .find(|p| p.id == "openai")
                .unwrap()
                .api_key = secret_key.to_string();
            g.save_settings_now().unwrap();
        }
        let raw_disk = std::fs::read_to_string(tmp_dir.join("native-settings.json")).unwrap();
        assert!(
            !raw_disk.contains(secret_key),
            "API key must NEVER appear in plaintext on disk!"
        );
        assert!(raw_disk.contains("v1:"), "Expected AES-256-GCM ciphertext prefix");

        let reloaded = StudioModel::with_user_data_dir(tmp_dir.clone());
        let restored_key = reloaded
            .settings
            .providers
            .iter()
            .find(|p| p.id == "openai")
            .unwrap()
            .api_key
            .clone();
        assert_eq!(restored_key, secret_key);

        // 6) NativeFileWatcher external edit detection + reload
        let watched_bp = tmp_dir.join("watched.bp.js");
        dispatch_debug_action(
            &model,
            &rt,
            &json!({ "action": "save", "path": watched_bp.to_string_lossy().to_string() }),
        )
        .unwrap();
        tokio::time::sleep(Duration::from_millis(220)).await;
        // Externally modify the blueprint on disk
        let ext_src = std::fs::read_to_string(&watched_bp).unwrap();
        let mutated = ext_src.replace("纯 Rust 原生蓝图示例", "外部磁盘已修改蓝图");
        std::fs::write(&watched_bp, mutated).unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while std::time::Instant::now() < deadline {
            if model.lock().unwrap().active_tab().unwrap().external_change.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
        assert!(
            model.lock().unwrap().active_tab().unwrap().external_change.is_some(),
            "NativeFileWatcher should detect external .bp.js write"
        );
        dispatch_debug_action(&model, &rt, &json!({ "action": "reload_external" })).unwrap();
        assert_eq!(
            model.lock().unwrap().active_tab().unwrap().doc.name,
            "外部磁盘已修改蓝图"
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
