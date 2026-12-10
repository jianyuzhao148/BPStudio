use crate::state::{AppState, TabLocation};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};
use uuid::Uuid;

struct ProcessHandle {
    child: Child,
    stdin: ChildStdin,
}

pub struct RuntimeBridge {
    app_root: PathBuf,
    user_data_dir: PathBuf,
    master_key_hex: Option<String>,
    app_handle: Mutex<Option<AppHandle>>,
    process: Mutex<Option<ProcessHandle>>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>,
    start_lock: Mutex<()>,
}

impl RuntimeBridge {
    pub fn new(app_root: PathBuf, user_data_dir: PathBuf, master_key_hex: Option<String>) -> Self {
        Self {
            app_root,
            user_data_dir,
            master_key_hex,
            app_handle: Mutex::new(None),
            process: Mutex::new(None),
            pending: Arc::new(Mutex::new(HashMap::new())),
            start_lock: Mutex::new(()),
        }
    }

    pub async fn attach_app(&self, handle: AppHandle) {
        let mut guard = self.app_handle.lock().await;
        *guard = Some(handle);
    }

    async fn write_frame(&self, frame: &Value) -> Result<(), String> {
        let line = serde_json::to_string(frame).map_err(|e| e.to_string())? + "\n";
        let mut guard = self.process.lock().await;
        let proc_handle = guard
            .as_mut()
            .ok_or_else(|| "运行时进程未启动".to_string())?;
        proc_handle
            .stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("写入运行时管道失败：{}", e))?;
        proc_handle
            .stdin
            .flush()
            .await
            .map_err(|e| format!("刷新运行时管道失败：{}", e))?;
        Ok(())
    }

    pub async fn ensure_started(self: &Arc<Self>) -> Result<(), String> {
        if self.process.lock().await.is_some() {
            return Ok(());
        }
        let _start_guard = self.start_lock.lock().await;
        if self.process.lock().await.is_some() {
            return Ok(());
        }

        let script = self.app_root.join("tauri").join("runtime-host.cjs");
        if !script.is_file() {
            return Err(format!("找不到共享运行时入口：{}", script.display()));
        }

        let node_bin = std::env::var("BP_STUDIO_NODE_BIN").unwrap_or_else(|_| "node".to_string());
        let mut cmd = Command::new(&node_bin);
        cmd.arg(&script)
            .current_dir(&self.app_root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true);

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动共享运行时失败（{}）：{}", node_bin, e))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法获取运行时 stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法获取运行时 stdout".to_string())?;

        {
            let mut guard = self.process.lock().await;
            *guard = Some(ProcessHandle { child, stdin });
        }

        let this = Arc::clone(self);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(msg) = serde_json::from_str::<Value>(trimmed) {
                    this.handle_incoming(msg).await;
                }
            }
            // Runtime exited: fail all pending calls and reset handle so next call can restart cleanly.
            {
                let mut guard = this.process.lock().await;
                *guard = None;
            }
            let mut pending = this.pending.lock().await;
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("共享运行时进程已退出".to_string()));
            }
        });

        // Initialize the shared runtime host with userData & DPAPI-sealed master key over stdin.
        let init_params = json!({
            "userDataDir": self.user_data_dir.to_string_lossy(),
            "masterKeyHex": self.master_key_hex,
        });
        let _ = self.call_raw("init", init_params).await?;
        Ok(())
    }

    async fn call_raw(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock().await;
            pending.insert(id.clone(), tx);
        }
        let frame = json!({
            "kind": "req",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(err) = self.write_frame(&frame).await {
            self.pending.lock().await.remove(&id);
            return Err(err);
        }
        rx.await
            .map_err(|_| format!("运行时调用被中断：{}", method))?
    }

    pub async fn call(self: &Arc<Self>, method: &str, params: Value) -> Result<Value, String> {
        self.ensure_started().await?;
        self.call_raw(method, params).await
    }

    pub async fn notify_window_visibility(self: &Arc<Self>, visible: bool) {
        if self.process.lock().await.is_some() {
            let _ = self
                .call_raw("window-visibility", json!({ "visible": visible }))
                .await;
        }
    }

    pub async fn shutdown(&self) {
        if self.process.lock().await.is_some() {
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(4),
                self.call_raw("shutdown", json!({})),
            )
            .await;
        }
        let mut guard = self.process.lock().await;
        if let Some(mut handle) = guard.take() {
            let _ = handle.child.kill().await;
        }
    }

    async fn handle_incoming(self: &Arc<Self>, msg: Value) {
        let kind = msg.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "res" => {
                if let Some(id) = msg.get("id").and_then(|v| v.as_str()) {
                    if let Some(tx) = self.pending.lock().await.remove(id) {
                        let ok = msg.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                        if ok {
                            let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                        } else {
                            let err = msg
                                .get("error")
                                .and_then(|v| v.as_str())
                                .unwrap_or("运行时调用失败")
                                .to_string();
                            let _ = tx.send(Err(err));
                        }
                    }
                }
            }
            "evt" => {
                let event_name = msg.get("event").and_then(|v| v.as_str()).unwrap_or("");
                let payload = msg.get("payload").cloned().unwrap_or(Value::Null);
                self.dispatch_event(event_name, payload).await;
            }
            "host-req" => {
                let id = msg
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let method = msg
                    .get("method")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let params = msg.get("params").cloned().unwrap_or(Value::Null);
                let this = Arc::clone(self);
                tokio::spawn(async move {
                    let result = this.handle_host_request(&method, params).await;
                    let reply = match result {
                        Ok(val) => json!({ "kind": "host-res", "id": id, "ok": true, "result": val }),
                        Err(err) => json!({ "kind": "host-res", "id": id, "ok": false, "error": err }),
                    };
                    let _ = this.write_frame(&reply).await;
                });
            }
            _ => {}
        }
    }

    async fn dispatch_event(&self, event_name: &str, payload: Value) {
        let handle = self.app_handle.lock().await.clone();
        let Some(app) = handle else { return };

        if event_name == "runtime:counts" {
            let state = app.state::<AppState>();
            if let Some(runs) = payload.get("runs").and_then(|v| v.as_u64()) {
                state.active_runs.store(runs as usize, Ordering::SeqCst);
            }
            if let Some(watchers) = payload.get("watchers").and_then(|v| v.as_u64()) {
                state
                    .active_watchers
                    .store(watchers as usize, Ordering::SeqCst);
            }
            return;
        }

        if event_name == "runtime:locations" {
            if let Ok(items) = serde_json::from_value::<Vec<TabLocation>>(payload) {
                let state = app.state::<AppState>();
                state.update_locations(items);
            }
            return;
        }

        if event_name == "runtime:ready" {
            return;
        }

        let _ = app.emit(event_name, payload);
    }

    async fn handle_host_request(&self, method: &str, params: Value) -> Result<Value, String> {
        let app = self
            .app_handle
            .lock()
            .await
            .clone()
            .ok_or_else(|| "应用窗口尚未就绪".to_string())?;

        match method {
            "dialog:open" => open_native_dialog(&app, &params).await,
            "dialog:save" => save_native_dialog(&app, &params).await,
            "shell:show-item" => {
                let target = params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少路径参数".to_string())?;
                reveal_in_file_manager(Path::new(target))?;
                Ok(json!({ "ok": true }))
            }
            "shell:open-path" => {
                let target = params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少目录参数".to_string())?;
                open_in_file_manager(Path::new(target))?;
                Ok(json!({ "ok": true, "path": target }))
            }
            "notify" => {
                let title = params
                    .get("title")
                    .and_then(|v| v.as_str())
                    .unwrap_or("BP Studio");
                let body = params.get("body").and_then(|v| v.as_str()).unwrap_or("");
                let _ = app.notification().builder().title(title).body(body).show();
                Ok(json!({ "ok": true }))
            }
            _ => Err(format!("未知宿主回调方法：{}", method)),
        }
    }
}

fn apply_filters<'a, R: tauri::Runtime>(
    mut builder: tauri_plugin_dialog::FileDialogBuilder<R>,
    params: &'a Value,
) -> tauri_plugin_dialog::FileDialogBuilder<R> {
    if let Some(title) = params.get("title").and_then(|v| v.as_str()) {
        if !title.trim().is_empty() {
            builder = builder.set_title(title);
        }
    }
    if let Some(default_path) = params.get("defaultPath").and_then(|v| v.as_str()) {
        if !default_path.trim().is_empty() {
            let p = Path::new(default_path);
            if p.is_dir() {
                builder = builder.set_directory(p);
            } else {
                if let Some(parent) = p.parent() {
                    if !parent.as_os_str().is_empty() && parent.is_dir() {
                        builder = builder.set_directory(parent);
                    }
                }
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    builder = builder.set_file_name(name);
                }
            }
        }
    }
    if let Some(filters) = params.get("filters").and_then(|v| v.as_array()) {
        for f in filters {
            let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("Files");
            let exts: Vec<&str> = f
                .get("extensions")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect())
                .unwrap_or_default();
            if !exts.is_empty() {
                builder = builder.add_filter(name, &exts);
            }
        }
    }
    builder
}

async fn open_native_dialog(app: &AppHandle, params: &Value) -> Result<Value, String> {
    let props: Vec<&str> = params
        .get("properties")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect())
        .unwrap_or_default();
    let is_dir = props.contains(&"openDirectory");
    let is_multi = props.contains(&"multiSelections");

    let builder = apply_filters(app.dialog().file(), params);
    let (tx, rx) = oneshot::channel::<Vec<String>>();

    if is_dir {
        builder.pick_folder(move |folder| {
            let out = folder
                .and_then(|fp| fp.into_path().ok())
                .map(|p| vec![p.to_string_lossy().into_owned()])
                .unwrap_or_default();
            let _ = tx.send(out);
        });
    } else if is_multi {
        builder.pick_files(move |files| {
            let out = files
                .unwrap_or_default()
                .into_iter()
                .filter_map(|fp| fp.into_path().ok())
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            let _ = tx.send(out);
        });
    } else {
        builder.pick_file(move |file| {
            let out = file
                .and_then(|fp| fp.into_path().ok())
                .map(|p| vec![p.to_string_lossy().into_owned()])
                .unwrap_or_default();
            let _ = tx.send(out);
        });
    }

    let paths = rx.await.unwrap_or_default();
    Ok(json!({
        "canceled": paths.is_empty(),
        "filePaths": paths,
    }))
}

async fn save_native_dialog(app: &AppHandle, params: &Value) -> Result<Value, String> {
    let builder = apply_filters(app.dialog().file(), params);
    let (tx, rx) = oneshot::channel::<Option<String>>();

    builder.save_file(move |file| {
        let out = file
            .and_then(|fp| fp.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned());
        let _ = tx.send(out);
    });

    let file_path = rx.await.unwrap_or(None);
    Ok(json!({
        "canceled": file_path.is_none(),
        "filePath": file_path,
    }))
}

pub fn reveal_in_file_manager(target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", target.display()))
            .spawn()
            .map_err(|e| format!("无法打开资源管理器：{}", e))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(target)
            .spawn()
            .map_err(|e| format!("无法打开 Finder：{}", e))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = target.parent().unwrap_or(target);
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("无法打开文件管理器：{}", e))?;
        Ok(())
    }
}

pub fn open_in_file_manager(target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(target)
            .spawn()
            .map_err(|e| format!("无法打开目录：{}", e))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("无法打开目录：{}", e))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("无法打开目录：{}", e))?;
        Ok(())
    }
}
