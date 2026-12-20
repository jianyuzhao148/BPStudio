//! Shared UI-agnostic host runtime coordinator used by both the Tauri desktop host
//! (`src-tauri`) and the local HTTP/SSE debug bridge (`bp-cli::serve`).
//!
//! Centralizes run concurrency limits, active run cancellation, concurrent `PendingPauses`
//! routing (including optional trigger-source reviewer racing), trigger watcher lifecycle
//! counting & idle queue draining, finished-run status formatting, and tab-scoped
//! runtime output file allowlists for safe cross-directory whitebox preview.

use crate::engine::{CancelToken, ExecError, PauseHandler, PauseRequest, ResumeDecision, RunResult};
use crate::trigger_watch::{IsBusyCallback, TriggerReviewer, TriggerWatchHandle, WatchStatusSnapshot};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use tokio::sync::{oneshot, Mutex};

pub const MAX_GLOBAL_CONCURRENT_RUNS: usize = 16;
const MAX_RUNTIME_OUTPUT_FILES_PER_TAB: usize = 512;

pub type PendingPauses = Arc<Mutex<HashMap<String, oneshot::Sender<ResumeDecision>>>>;

pub struct ActiveRunHandle {
    pub tab_id: String,
    pub cancel: CancelToken,
    pub pending_pauses: PendingPauses,
}

#[derive(Default)]
pub struct HostRuntime {
    runs: Arc<Mutex<HashMap<String, ActiveRunHandle>>>,
    run_count: Arc<AtomicUsize>,
    watchers: Arc<Mutex<HashMap<String, Arc<TriggerWatchHandle>>>>,
    watcher_count: Arc<AtomicUsize>,
    runtime_outputs: RwLock<HashMap<String, VecDeque<PathBuf>>>,
}

impl HostRuntime {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn active_run_count(&self) -> usize {
        self.run_count.load(Ordering::SeqCst)
    }

    pub fn active_watcher_count(&self) -> usize {
        self.watcher_count.load(Ordering::SeqCst)
    }

    pub fn is_globally_busy(&self) -> bool {
        self.active_run_count() >= MAX_GLOBAL_CONCURRENT_RUNS
    }

    pub fn is_busy_callback(self: &Arc<Self>) -> IsBusyCallback {
        let this = Arc::clone(self);
        Arc::new(move || this.is_globally_busy())
    }

    /// Reserves a global run slot and registers cancellation & pause routing for `run_id`.
    pub async fn begin_run(
        &self,
        run_id: String,
        tab_id: String,
    ) -> Result<(CancelToken, PendingPauses), String> {
        loop {
            let cur = self.run_count.load(Ordering::SeqCst);
            if cur >= MAX_GLOBAL_CONCURRENT_RUNS {
                return Err(format!(
                    "同时运行的蓝图实例已达上限 ({})",
                    MAX_GLOBAL_CONCURRENT_RUNS
                ));
            }
            if self
                .run_count
                .compare_exchange_weak(cur, cur + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                break;
            }
        }
        let cancel = CancelToken::new();
        let pending_pauses: PendingPauses = Arc::new(Mutex::new(HashMap::new()));
        let mut guard = self.runs.lock().await;
        if let Some(prev) = guard.insert(
            run_id,
            ActiveRunHandle {
                tab_id,
                cancel: cancel.clone(),
                pending_pauses: pending_pauses.clone(),
            },
        ) {
            prev.cancel.cancel();
            self.dec_run_count();
        }
        Ok((cancel, pending_pauses))
    }

    /// Releases the run slot and wakes all active trigger watchers to drain deferred queues.
    pub async fn finish_run(&self, run_id: &str) {
        let removed = {
            let mut guard = self.runs.lock().await;
            guard.remove(run_id).is_some()
        };
        if removed {
            self.dec_run_count();
        }
        self.notify_all_watchers_idle().await;
    }

    pub async fn stop_run(&self, run_id: &str) -> bool {
        let tok = {
            let guard = self.runs.lock().await;
            guard.get(run_id).map(|h| h.cancel.clone())
        };
        if let Some(cancel) = tok {
            cancel.cancel();
            true
        } else {
            false
        }
    }

    pub async fn cancel_all_runs(&self) {
        let tokens: Vec<CancelToken> = {
            let guard = self.runs.lock().await;
            guard.values().map(|h| h.cancel.clone()).collect()
        };
        for tok in tokens {
            tok.cancel();
        }
    }

    pub async fn has_active_run_for_tab(&self, tab_id: &str) -> bool {
        let guard = self.runs.lock().await;
        guard.values().any(|h| h.tab_id == tab_id)
    }

    pub async fn resume_pause(&self, run_id: &str, decision: ResumeDecision) -> bool {
        let slot = {
            let guard = self.runs.lock().await;
            guard.get(run_id).map(|h| h.pending_pauses.clone())
        };
        let Some(pending) = slot else {
            return false;
        };
        let tx = pending.lock().await.remove(&decision.pause_id);
        tx.map(|sender| sender.send(decision).is_ok()).unwrap_or(false)
    }

    pub async fn install_watcher(&self, tab_id: String, handle: Arc<TriggerWatchHandle>) {
        let prev = {
            let mut guard = self.watchers.lock().await;
            let prev = guard.insert(tab_id, handle);
            self.watcher_count.store(guard.len(), Ordering::SeqCst);
            prev
        };
        if let Some(old) = prev {
            old.stop().await;
        }
    }

    pub async fn stop_watcher(&self, tab_id: &str) -> Option<WatchStatusSnapshot> {
        let removed = {
            let mut guard = self.watchers.lock().await;
            let r = guard.remove(tab_id);
            self.watcher_count.store(guard.len(), Ordering::SeqCst);
            r
        };
        match removed {
            Some(handle) => Some(handle.stop().await),
            None => None,
        }
    }

    pub async fn stop_all_watchers(&self) -> Vec<String> {
        let handles: Vec<(String, Arc<TriggerWatchHandle>)> = {
            let mut guard = self.watchers.lock().await;
            let drained = guard.drain().collect();
            self.watcher_count.store(0, Ordering::SeqCst);
            drained
        };
        let mut stopped = Vec::with_capacity(handles.len());
        for (tab_id, handle) in handles {
            handle.stop().await;
            stopped.push(tab_id);
        }
        stopped
    }

    pub async fn notify_all_watchers_idle(&self) {
        let handles: Vec<Arc<TriggerWatchHandle>> = {
            let guard = self.watchers.lock().await;
            guard.values().cloned().collect()
        };
        for handle in handles {
            handle.notify_idle().await;
        }
    }

    /// Scans a blueprint runtime event for emitted image/file outputs and authorizes those
    /// canonical existing paths for safe whitebox preview on `tab_id`.
    pub fn record_event_outputs(&self, tab_id: &str, evt: &Value, workspace: Option<&Path>) {
        if tab_id.is_empty() {
            return;
        }
        let kind = evt.get("type").and_then(Value::as_str).unwrap_or("");
        if kind != "node" {
            return;
        }
        let mut raw_paths = Vec::new();
        if let Some(outputs) = evt.pointer("/state/outputs") {
            collect_media_paths(outputs, &mut raw_paths, 0);
        }
        if let Some(preview) = evt.pointer("/state/outputPreview") {
            collect_media_paths(preview, &mut raw_paths, 0);
        }
        if raw_paths.is_empty() {
            return;
        }
        let mut resolved = Vec::new();
        let mut seen = HashSet::new();
        for raw in raw_paths {
            let candidate = Path::new(&raw);
            let joined = if candidate.is_absolute() {
                candidate.to_path_buf()
            } else if let Some(ws) = workspace {
                ws.join(candidate)
            } else {
                continue;
            };
            if let Ok(canon) = std::fs::canonicalize(&joined) {
                if canon.is_file() && seen.insert(canon.clone()) {
                    resolved.push(canon);
                }
            }
        }
        if resolved.is_empty() {
            return;
        }
        let mut guard = self.runtime_outputs.write().unwrap();
        let bucket = guard.entry(tab_id.to_string()).or_default();
        for path in resolved {
            if let Some(pos) = bucket.iter().position(|p| p == &path) {
                bucket.remove(pos);
            }
            bucket.push_back(path);
            while bucket.len() > MAX_RUNTIME_OUTPUT_FILES_PER_TAB {
                bucket.pop_front();
            }
        }
    }

    pub fn runtime_output_files(&self, tab_id: &str) -> Vec<PathBuf> {
        self.runtime_outputs
            .read()
            .unwrap()
            .get(tab_id)
            .map(|q| q.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn clear_tab_outputs(&self, tab_id: &str) {
        self.runtime_outputs.write().unwrap().remove(tab_id);
    }

    fn dec_run_count(&self) {
        let mut cur = self.run_count.load(Ordering::SeqCst);
        while cur > 0 {
            match self.run_count.compare_exchange_weak(
                cur,
                cur - 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => break,
                Err(next) => cur = next,
            }
        }
    }
}

/// Builds a shared pause handler supporting concurrent pauses (keyed by `pause_id`) and
/// optional trigger-source review racing (e.g. Telegram/webhook reply vs local UI).
pub fn make_pause_handler(
    pending_pauses: PendingPauses,
    review_source: Option<Arc<(TriggerReviewer, Value)>>,
) -> PauseHandler {
    Arc::new(move |req: PauseRequest| {
        let slot = pending_pauses.clone();
        let source = review_source.clone();
        Box::pin(async move {
            let (tx, rx) = oneshot::channel::<ResumeDecision>();
            slot.lock().await.insert(req.pause_id.clone(), tx);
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
    })
}

/// Formats a consistent `(phase, message)` pair for completed, stopped, or failed blueprint runs.
pub fn format_run_finish(
    outcome: &Result<RunResult, ExecError>,
    single_mode: Option<&str>,
    is_demo: bool,
) -> (&'static str, String) {
    match outcome {
        Ok(res) => {
            let msg = if single_mode == Some("from") {
                if !res.failures.is_empty() {
                    format!("从此节点运行完成 · {} 个节点走了失败分支", res.failures.len())
                } else {
                    "从此节点运行完成".to_string()
                }
            } else if single_mode.is_some() {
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
        Err(ExecError::Cancelled) => ("stopped", "运行已停止".to_string()),
        Err(err) => ("failed", err.message()),
    }
}

fn collect_media_paths(value: &Value, out: &mut Vec<String>, depth: usize) {
    if depth > 4 || out.len() >= 32 {
        return;
    }
    match value {
        Value::Object(map) => {
            let kind = map.get("kind").and_then(Value::as_str).unwrap_or("");
            if matches!(kind, "image" | "file") {
                if let Some(p) = map.get("path").and_then(Value::as_str) {
                    let trimmed = p.trim();
                    if !trimmed.is_empty() {
                        out.push(trimmed.to_string());
                    }
                }
            }
            for key in ["path", "file", "filePath", "imagePath"] {
                if let Some(p) = map.get(key).and_then(Value::as_str) {
                    let trimmed = p.trim();
                    if !trimmed.is_empty()
                        && (Path::new(trimmed).is_absolute()
                            || trimmed.contains('/')
                            || trimmed.contains('\\'))
                    {
                        out.push(trimmed.to_string());
                    }
                }
            }
            for v in map.values() {
                if matches!(v, Value::Object(_) | Value::Array(_)) {
                    collect_media_paths(v, out, depth + 1);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr.iter().take(32) {
                collect_media_paths(item, out, depth + 1);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn host_runtime_tracks_concurrency_pauses_and_runtime_outputs() {
        let rt = HostRuntime::new();
        let (_c1, p1) = rt.begin_run("r1".into(), "tab-1".into()).await.unwrap();
        assert_eq!(rt.active_run_count(), 1);
        assert!(rt.has_active_run_for_tab("tab-1").await);

        let handler = make_pause_handler(p1, None);
        let pause_task = tokio::spawn(async move {
            handler(PauseRequest {
                pause_id: "p-1".into(),
                node_id: "n1".into(),
                ..Default::default()
            })
            .await
        });
        tokio::task::yield_now().await;
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        assert!(
            rt.resume_pause(
                "r1",
                ResumeDecision {
                    pause_id: "p-1".into(),
                    action: "resume".into(),
                    ..Default::default()
                }
            )
            .await
        );
        let dec = pause_task.await.unwrap().unwrap();
        assert_eq!(dec.action, "resume");

        // Record emitted cross-dir image output
        let dir = std::env::temp_dir().join(format!("bp-host-rt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let img = dir.join("out.png");
        std::fs::write(&img, b"png").unwrap();
        rt.record_event_outputs(
            "tab-1",
            &json!({
                "type": "node",
                "state": { "outputs": { "image": { "kind": "image", "path": img } } }
            }),
            None,
        );
        assert_eq!(rt.runtime_output_files("tab-1").len(), 1);
        rt.clear_tab_outputs("tab-1");
        assert!(rt.runtime_output_files("tab-1").is_empty());

        rt.finish_run("r1").await;
        assert_eq!(rt.active_run_count(), 0);
        assert!(!rt.has_active_run_for_tab("tab-1").await);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
