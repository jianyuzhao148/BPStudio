//! Desktop implementation of the optional frame service, isolated from the editor.
use crate::state::AppState;
use bp_core::engine::ExecutionService;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tauri::{
    ipc::Channel, AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tokio::sync::{oneshot, Notify};

pub const LABEL: &str = "frame-worker";

#[derive(Default)]
pub struct FrameWorker {
    app: OnceLock<AppHandle>,
    channel: Mutex<Option<Channel<Value>>>,
    ready: Notify,
    pending: Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
    startup: tokio::sync::Mutex<()>,
}

// Cleanup also runs when a cancelled blueprint drops its in-flight future.
struct Request<'a>(&'a FrameWorker, String);
impl Drop for Request<'_> {
    fn drop(&mut self) {
        self.0.pending.lock().unwrap().remove(&self.1);
    }
}

impl FrameWorker {
    pub fn attach(&self, app: AppHandle) {
        let _ = self.app.set(app);
    }

    pub fn connected(&self) -> bool {
        self.channel.lock().unwrap().is_some()
    }

    pub fn disconnect(&self) {
        self.channel.lock().unwrap().take();
        self.pending.lock().unwrap().clear();
    }

    pub async fn reset(&self) {
        if self.connected() {
            let _ = tokio::time::timeout(Duration::from_secs(3), self.dispatch(json!({"op":"reset"}))).await;
        }
    }

    pub async fn install(self: &Arc<Self>, id: &str, bundle: String) -> Result<ExecutionService, String> {
        let _guard = self.startup.lock().await;
        let app = self.app.get().ok_or("桌面宿主未初始化")?;
        if app.get_webview_window(LABEL).is_none() {
            self.channel.lock().unwrap().take();
            WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("frame-worker.html".into()))
                .visible(false)
                .focused(false)
                .skip_taskbar(true)
                .build()
                .map_err(|e| format!("无法启动离屏服务：{e}"))?;
        }
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let ready = self.ready.notified();
                if self.connected() {
                    break;
                }
                ready.await;
            }
        })
        .await
        .map_err(|_| "离屏服务未就绪")?;
        tokio::time::timeout(Duration::from_secs(15), self.dispatch(json!({
            "op":"install","id":id,"source":bundle
        }))).await.map_err(|_|"插件计算模块加载超时")??;
        let id = id.to_owned();
        let worker = self.clone();
        Ok(Arc::new(move |payload| {
            let worker = worker.clone();
            let id = id.clone();
            Box::pin(async move { worker.dispatch(json!({"op":"run","id":id,"data":payload})).await })
        }))
    }

    async fn dispatch(&self, payload: Value) -> Result<Value, String> {
        let request = Request(self, uuid::Uuid::new_v4().to_string());
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(request.1.clone(), tx);
        let channel = self
            .channel
            .lock()
            .unwrap()
            .clone()
            .ok_or("离屏服务不可用")?;
        channel
            .send(json!({"requestId":request.1,"payload":payload}))
            .map_err(|e| e.to_string())?;
        tokio::time::timeout(Duration::from_secs(1800), rx)
            .await
            .map_err(|_| "离屏任务超时")?
            .map_err(|_| "离屏任务取消")?
    }
}

#[tauri::command]
pub fn bp_register_frames(
    window: WebviewWindow,
    state: State<'_, AppState>,
    tasks: Channel<Value>,
) -> Result<(), String> {
    if window.label() != LABEL {
        return Err("仅离屏服务可注册".into());
    }
    let worker = &state.plugins.frame_worker;
    *worker.channel.lock().unwrap() = Some(tasks);
    worker.ready.notify_one();
    Ok(())
}

#[tauri::command]
pub fn bp_finish_frame(
    window: WebviewWindow,
    state: State<'_, AppState>,
    request_id: String,
    response: Value,
) -> bool {
    if window.label() != LABEL {
        return false;
    }
    let Some(tx) = state
        .plugins
        .frame_worker
        .pending
        .lock()
        .unwrap()
        .remove(&request_id)
    else {
        return false;
    };
    let result = if response["ok"] == true {
        Ok(response["result"].clone())
    } else {
        Err(response["error"]
            .as_str()
            .unwrap_or("离屏任务失败")
            .to_owned())
    };
    tx.send(result).is_ok()
}
