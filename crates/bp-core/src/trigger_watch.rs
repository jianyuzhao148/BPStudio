use crate::cron::parse_cron;
use crate::ext_plugin::{StdioPluginProcess, TriggerSinks};
use crate::security::{filter_child_env, resolve_workspace_io_path};
use crate::storage::atomic_write_string;
use crate::types::{BlueprintDoc, NodeInstance, NodeSpec};
use chrono::{Datelike, Local, Timelike, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerNodeStatus {
    pub node_id: String,
    pub type_id: String,
    pub kind: String,
    pub label: String,
    pub state: String,
    pub detail: String,
    pub last_check_at: Option<String>,
    pub last_fire_at: Option<String>,
    pub fire_count: u64,
    pub active_count: usize,
    pub pending_count: usize,
    pub concurrency_mode: String,
    pub max_concurrency: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchStatusSnapshot {
    pub watching: bool,
    pub triggers: Vec<TriggerNodeStatus>,
}

#[derive(Debug, Clone)]
pub struct TriggerFireEvent {
    pub reviewer: Option<TriggerReviewer>,
    pub run_id: String,
    pub node_id: String,
    pub type_id: String,
    pub kind: String,
    pub label: String,
    pub fired_at: String,
    pub summary: String,
    pub payload: Value,
    pub group_key: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TriggerReviewer {
    process: std::sync::Weak<StdioPluginProcess>,
    watch_id: String,
}

impl TriggerReviewer {
    pub async fn review(&self, payload: &Value, request: &crate::engine::PauseRequest)
        -> Result<crate::engine::ResumeDecision, String> {
        let process = self.process.upgrade().ok_or("触发器已退出")?;
        process.trigger_review(&self.watch_id, payload, request).await
    }
}

pub type FireFuture = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;
pub type OnFireCallback = Arc<dyn Fn(TriggerFireEvent) -> FireFuture + Send + Sync>;
pub type OnStatusCallback = Arc<dyn Fn(WatchStatusSnapshot) + Send + Sync>;
pub type OnLogCallback = Arc<dyn Fn(String, String) + Send + Sync>;
pub type IsBusyCallback = Arc<dyn Fn() -> bool + Send + Sync>;

pub struct TriggerStateStore {
    file: PathBuf,
    data: Mutex<Map<String, Value>>,
    loaded: tokio::sync::OnceCell<()>,
}

impl TriggerStateStore {
    pub fn new(file: impl AsRef<Path>) -> Self {
        Self {
            file: file.as_ref().to_path_buf(),
            data: Mutex::new(Map::new()),
            loaded: tokio::sync::OnceCell::new(),
        }
    }

    pub async fn load(&self) {
        self.loaded
            .get_or_init(|| async {
                if let Ok(raw) = tokio::fs::read_to_string(&self.file).await {
                    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) {
                        let mut g = self.data.lock().await;
                        for (k, v) in map {
                            g.entry(k).or_insert(v);
                        }
                    }
                }
            })
            .await;
    }

    pub async fn get(&self, key: &str) -> Option<Value> {
        self.load().await;
        self.data.lock().await.get(key).cloned()
    }

    pub async fn set(&self, key: &str, value: Value) {
        self.load().await;
        let snapshot = {
            let mut g = self.data.lock().await;
            g.insert(key.to_string(), value);
            serde_json::to_string_pretty(&Value::Object(g.clone())).unwrap_or_else(|_| "{}".into())
        };
        let _ = atomic_write_string(&self.file, &snapshot, ".trigger-state-").await;
    }
}

pub fn can_watch_natively(doc: &BlueprintDoc, specs: &HashMap<String, NodeSpec>) -> bool {
    let mut count = 0usize;
    for n in &doc.nodes {
        let is_trig = specs.get(&n.type_id).map(|s| s.trigger).unwrap_or(false)
            || n.type_id.starts_with("trigger.");
        if is_trig {
            count += 1;
            let plugin_driven = specs
                .get(&n.type_id)
                .map(|s| s.plugin_id.is_some() && s.trigger_kind.is_some())
                .unwrap_or(false);
            if !plugin_driven && !matches!(n.type_id.as_str(), "trigger.cron" | "trigger.git") {
                return false;
            }
        }
    }
    count > 0
}

fn describe_schedule(cfg: &Map<String, Value>) -> String {
    let mode = cfg.get("mode").and_then(|v| v.as_str()).unwrap_or("interval");
    if mode == "cron" {
        let expr = cfg
            .get("cron")
            .or_else(|| cfg.get("expression"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        return format!("Cron: {}", expr);
    }
    let sec = cfg
        .get("intervalSec")
        .and_then(|v| v.as_u64())
        .unwrap_or(300)
        .max(5);
    if sec.is_multiple_of(3600) {
        format!("每 {} 小时", sec / 3600)
    } else if sec.is_multiple_of(60) {
        format!("每 {} 分钟", sec / 60)
    } else {
        format!("每 {} 秒", sec)
    }
}

struct TriggerSlot {
    label: String,
    concurrency_mode: String,
    max_concurrency: usize,
    active_count: usize,
    active_keys: HashSet<String>,
    pending: VecDeque<TriggerFireEvent>,
    status: TriggerNodeStatus,
}

struct WatchInner {
    watching: AtomicBool,
    slots: Mutex<HashMap<String, TriggerSlot>>,
    slot_order: Vec<String>,
    on_fire: OnFireCallback,
    on_status: OnStatusCallback,
    on_log: OnLogCallback,
    is_busy: IsBusyCallback,
}

impl WatchInner {
    async fn snapshot(&self) -> WatchStatusSnapshot {
        let watching = self.watching.load(Ordering::SeqCst);
        let guard = self.slots.lock().await;
        let triggers = self
            .slot_order
            .iter()
            .filter_map(|id| guard.get(id).map(|s| s.status.clone()))
            .collect();
        WatchStatusSnapshot { watching, triggers }
    }

    async fn emit_status(&self) {
        let snap = self.snapshot().await;
        (self.on_status)(snap);
    }

    async fn update_slot_status(
        &self,
        node_id: &str,
        state: Option<&str>,
        detail: Option<String>,
        touch_check: bool,
    ) {
        {
            let mut g = self.slots.lock().await;
            if let Some(slot) = g.get_mut(node_id) {
                if let Some(st) = state {
                    slot.status.state = st.to_string();
                }
                if let Some(d) = detail {
                    slot.status.detail = d;
                }
                if touch_check {
                    slot.status.last_check_at = Some(Utc::now().to_rfc3339());
                }
                slot.status.active_count = slot.active_count;
                slot.status.pending_count = slot.pending.len();
            }
        }
        self.emit_status().await;
    }

    fn enqueue_fire(self: &Arc<Self>, node_id: String, event: TriggerFireEvent) {
        let this = Arc::clone(self);
        tokio::spawn(async move {
            this.handle_fire(&node_id, event).await;
        });
    }

    async fn handle_fire(self: &Arc<Self>, node_id: &str, event: TriggerFireEvent) {
        if !self.watching.load(Ordering::SeqCst) {
            return;
        }
        let mut to_launch: Option<(TriggerFireEvent, Option<String>)> = None;
        let mut skipped_msg: Option<String> = None;

        {
            let mut g = self.slots.lock().await;
            let Some(slot) = g.get_mut(node_id) else {
                return;
            };
            let global_busy = (self.is_busy)();
            let key_busy = slot.concurrency_mode == "keyed"
                && event
                    .group_key
                    .as_deref()
                    .map(|k| slot.active_keys.contains(k))
                    .unwrap_or(false);
            let slot_busy = slot.active_count >= slot.max_concurrency;

            if !global_busy && !slot_busy && !key_busy {
                slot.active_count += 1;
                if slot.concurrency_mode == "keyed" {
                    if let Some(ref k) = event.group_key {
                        slot.active_keys.insert(k.clone());
                    }
                }
                slot.status.fire_count += 1;
                slot.status.last_fire_at = Some(event.fired_at.clone());
                slot.status.state = "running".to_string();
                slot.status.active_count = slot.active_count;
                slot.status.pending_count = slot.pending.len();
                let gk = event.group_key.clone();
                to_launch = Some((event, gk));
            } else if slot.concurrency_mode == "skip" {
                skipped_msg = Some(format!(
                    "触发器「{}」当前繁忙（模式 skip），已跳过本次触发",
                    slot.label
                ));
            } else {
                if slot.concurrency_mode == "queue" {
                    slot.pending.clear(); // coalesce latest for queue triggers
                } else if slot.pending.len() >= 200 {
                    slot.pending.pop_front();
                }
                slot.pending.push_back(event);
                slot.status.pending_count = slot.pending.len();
            }
        }

        if let Some(msg) = skipped_msg {
            (self.on_log)(msg, "warn".to_string());
        }
        self.emit_status().await;

        if let Some((ev, gk)) = to_launch {
            self.spawn_run_and_drain(node_id.to_string(), ev, gk);
        }
    }

    fn spawn_run_and_drain(
        self: &Arc<Self>,
        node_id: String,
        event: TriggerFireEvent,
        group_key: Option<String>,
    ) {
        let this = Arc::clone(self);
        tokio::spawn(async move {
            (this.on_fire)(event).await;
            {
                let mut g = this.slots.lock().await;
                if let Some(slot) = g.get_mut(&node_id) {
                    slot.active_count = slot.active_count.saturating_sub(1);
                    if let Some(ref k) = group_key {
                        slot.active_keys.remove(k);
                    }
                    slot.status.active_count = slot.active_count;
                    slot.status.pending_count = slot.pending.len();
                    if slot.active_count == 0 {
                        slot.status.state = if this.watching.load(Ordering::SeqCst) {
                            "watching".to_string()
                        } else {
                            "idle".to_string()
                        };
                    }
                }
            }
            this.drain_pending().await;
            this.emit_status().await;
        });
    }

    async fn drain_pending(self: &Arc<Self>) {
        if !self.watching.load(Ordering::SeqCst) || (self.is_busy)() {
            return;
        }
        let mut to_launch: Vec<(String, TriggerFireEvent, Option<String>)> = Vec::new();
        {
            let mut g = self.slots.lock().await;
            for node_id in &self.slot_order {
                if !self.watching.load(Ordering::SeqCst) || (self.is_busy)() {
                    break;
                }
                let Some(slot) = g.get_mut(node_id) else {
                    continue;
                };
                while self.watching.load(Ordering::SeqCst)
                    && !(self.is_busy)()
                    && slot.active_count < slot.max_concurrency
                {
                    let picked = if slot.concurrency_mode == "keyed" {
                        slot.pending
                            .iter()
                            .position(|item| {
                                item.group_key
                                    .as_deref()
                                    .map(|k| !slot.active_keys.contains(k))
                                    .unwrap_or(true)
                            })
                            .and_then(|pos| slot.pending.remove(pos))
                    } else {
                        slot.pending.pop_front()
                    };
                    let Some(ev) = picked else {
                        break;
                    };
                    slot.active_count += 1;
                    if slot.concurrency_mode == "keyed" {
                        if let Some(ref k) = ev.group_key {
                            slot.active_keys.insert(k.clone());
                        }
                    }
                    slot.status.fire_count += 1;
                    slot.status.last_fire_at = Some(ev.fired_at.clone());
                    slot.status.state = "running".to_string();
                    slot.status.active_count = slot.active_count;
                    slot.status.pending_count = slot.pending.len();
                    let next_gk = ev.group_key.clone();
                    to_launch.push((node_id.clone(), ev, next_gk));
                }
            }
        }
        if !to_launch.is_empty() {
            self.emit_status().await;
            for (nid, ev, gk) in to_launch {
                self.spawn_run_and_drain(nid, ev, gk);
            }
        }
    }
}

pub struct TriggerWatchOptions {
    pub watch_key: String,
    pub workspace: Option<PathBuf>,
    pub allowed_env_vars: Vec<String>,
    pub state_store: Option<Arc<TriggerStateStore>>,
    pub on_fire: OnFireCallback,
    pub on_status: OnStatusCallback,
    pub on_log: OnLogCallback,
    pub is_busy: IsBusyCallback,
    pub min_interval_ms: u64,
    pub min_git_interval_ms: u64,
    pub cron_poll_ms: u64,
    /// Loaded external plugin processes that may implement custom trigger drivers.
    pub plugin_triggers: Vec<Arc<StdioPluginProcess>>,
}

impl Default for TriggerWatchOptions {
    fn default() -> Self {
        Self {
            watch_key: "default".to_string(),
            workspace: None,
            allowed_env_vars: Vec::new(),
            state_store: None,
            on_fire: Arc::new(|_| Box::pin(async {})),
            on_status: Arc::new(|_| {}),
            on_log: Arc::new(|_, _| {}),
            is_busy: Arc::new(|| false),
            min_interval_ms: 5_000,
            min_git_interval_ms: 10_000,
            cron_poll_ms: 10_000,
            plugin_triggers: Vec::new(),
        }
    }
}

pub struct TriggerWatchHandle {
    inner: Arc<WatchInner>,
    stop_tx: Mutex<Option<watch::Sender<bool>>>,
    plugin_watches: Mutex<Vec<(Arc<StdioPluginProcess>, String)>>,
}

impl TriggerWatchHandle {
    pub async fn start(
        doc: &BlueprintDoc,
        specs: &HashMap<String, NodeSpec>,
        opts: TriggerWatchOptions,
    ) -> Result<Self, String> {
        let mut slots = HashMap::new();
        let mut slot_order = Vec::new();
        let mut trigger_nodes: Vec<(&NodeInstance, Map<String, Value>, String, String)> = Vec::new();

        for node in &doc.nodes {
            let spec = specs.get(&node.type_id);
            let is_trig = spec.map(|s| s.trigger).unwrap_or(false)
                || node.type_id.starts_with("trigger.");
            if !is_trig {
                continue;
            }
            let is_builtin = matches!(node.type_id.as_str(), "trigger.cron" | "trigger.git");
            if !is_builtin {
                let driver_kind = spec.and_then(|s| s.trigger_kind.clone());
                let has_plugin = opts.plugin_triggers.iter().any(|p| {
                    p.advertises_node(&node.type_id)
                        && driver_kind
                            .as_ref()
                            .map(|k| p.manifest.triggers.iter().any(|t| t == k))
                            .unwrap_or(false)
                });
                if !has_plugin {
                    return Err(format!(
                        "触发器「{}」没有可用的驱动（请确认对应外部扩展已信任并启用）",
                        node.type_id
                    ));
                }
            }
            let kind = if node.type_id == "trigger.cron" {
                "schedule".to_string()
            } else if node.type_id == "trigger.git" {
                "git".to_string()
            } else {
                spec.and_then(|s| s.trigger_kind.clone()).unwrap_or_else(|| "custom".to_string())
            };
            let label = node
                .name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| spec.map(|s| s.label.as_str()))
                .unwrap_or(&node.id)
                .to_string();
            let mut cfg = spec.map(|s| s.defaults.clone()).unwrap_or_default();
            for (k, v) in &node.config {
                cfg.insert(k.clone(), v.clone());
            }
            if node.type_id == "trigger.cron"
                && cfg.get("mode").and_then(|v| v.as_str()) == Some("cron")
            {
                let expr = cfg
                    .get("cron")
                    .or_else(|| cfg.get("expression"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                parse_cron(expr)?;
            }
            let mode = cfg
                .get("concurrencyMode")
                .and_then(|v| v.as_str())
                .filter(|m| matches!(*m, "queue" | "parallel" | "keyed" | "skip"))
                .unwrap_or("queue")
                .to_string();
            let max_c = if mode == "queue" {
                1
            } else {
                cfg.get("maxConcurrency")
                    .and_then(|v| v.as_u64())
                    .map(|n| (n as usize).clamp(1, 16))
                    .unwrap_or(if mode == "skip" { 1 } else { 4 })
            };
            let detail = if kind == "schedule" {
                format!("定时监听中 · {}", describe_schedule(&cfg))
            } else if kind == "git" {
                "Git 监听中".to_string()
            } else {
                format!("{} · 监听中", label)
            };
            let status = TriggerNodeStatus {
                node_id: node.id.clone(),
                type_id: node.type_id.clone(),
                kind: kind.clone(),
                label: label.clone(),
                state: "watching".to_string(),
                detail,
                last_check_at: None,
                last_fire_at: None,
                fire_count: 0,
                active_count: 0,
                pending_count: 0,
                concurrency_mode: mode.clone(),
                max_concurrency: max_c,
            };
            slot_order.push(node.id.clone());
            slots.insert(
                node.id.clone(),
                TriggerSlot {
                    label: label.clone(),
                    concurrency_mode: mode,
                    max_concurrency: max_c,
                    active_count: 0,
                    active_keys: HashSet::new(),
                    pending: VecDeque::new(),
                    status,
                },
            );
            trigger_nodes.push((node, cfg, kind, label));
        }

        if trigger_nodes.is_empty() {
            return Err("当前蓝图没有可监听的触发器节点".to_string());
        }

        let inner = Arc::new(WatchInner {
            watching: AtomicBool::new(true),
            slots: Mutex::new(slots),
            slot_order,
            on_fire: opts.on_fire,
            on_status: opts.on_status,
            on_log: opts.on_log,
            is_busy: opts.is_busy,
        });

        let (stop_tx, stop_rx) = watch::channel(false);

        let mut plugin_nodes: Vec<(&NodeInstance, Map<String, Value>, String, String)> = Vec::new();
        for (node, cfg, kind, label) in trigger_nodes {
            let node_id = node.id.clone();
            let type_id = node.type_id.clone();
            if type_id == "trigger.cron" {
                spawn_schedule_driver(
                    Arc::clone(&inner),
                    stop_rx.clone(),
                    node_id,
                    type_id,
                    kind,
                    label,
                    cfg,
                    opts.min_interval_ms,
                    opts.cron_poll_ms,
                );
            } else if type_id == "trigger.git" {
                spawn_git_driver(
                    Arc::clone(&inner),
                    stop_rx.clone(),
                    node_id,
                    type_id,
                    kind,
                    label,
                    cfg,
                    opts.watch_key.clone(),
                    opts.workspace.clone(),
                    opts.allowed_env_vars.clone(),
                    opts.state_store.clone(),
                    opts.min_git_interval_ms,
                );
            } else {
                plugin_nodes.push((node, cfg, kind, label));
            }
        }

        let mut plugin_watches = Vec::new();
        for (node, cfg, kind, label) in plugin_nodes {
            let Some(proc) = opts
                .plugin_triggers
                .iter()
                .find(|p| p.advertises_node(&node.type_id))
                .cloned()
            else {
                continue;
            };
            let watch_id = Uuid::new_v4().to_string();
            let group_field = specs
                .get(&node.type_id)
                .and_then(|_| cfg.get("groupKeyField").and_then(|v| v.as_str()).map(|s| s.to_string()))
                .unwrap_or_else(|| "groupKey".to_string());
            let reviewer = (node.config.get("triggerReview") == Some(&Value::Bool(true))
                && proc.has_permission("review")).then(|| TriggerReviewer {
                    process: Arc::downgrade(&proc),
                    watch_id: watch_id.clone(),
                });
            let fire_inner = Arc::clone(&inner);
            let (n_id, t_id, k_c, l_c) = (node.id.clone(), node.type_id.clone(), kind.clone(), label.clone());
            let fire = Arc::new(move |payload: Value| {
                let fired_at = Utc::now().to_rfc3339();
                let summary = payload
                    .get("summary")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
                    .unwrap_or_default();
                let group_key = payload
                    .get(&group_field)
                    .and_then(|v| match v {
                        Value::String(s) if !s.is_empty() => Some(s.clone()),
                        Value::Number(n) => Some(n.to_string()),
                        _ => None,
                    });
                fire_inner.enqueue_fire(
                    n_id.clone(),
                    TriggerFireEvent {
                        reviewer: reviewer.clone(),
                        run_id: Uuid::new_v4().to_string(),
                        node_id: n_id.clone(),
                        type_id: t_id.clone(),
                        kind: k_c.clone(),
                        label: l_c.clone(),
                        fired_at,
                        summary,
                        payload,
                        group_key,
                    },
                );
            }) as Arc<dyn Fn(Value) + Send + Sync>;
            let status_inner = Arc::clone(&inner);
            let s_id = node.id.clone();
            let status = Arc::new(move |patch: Value| {
                let inner = Arc::clone(&status_inner);
                let nid = s_id.clone();
                tokio::spawn(async move {
                    let state = patch.get("state").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let detail = patch
                        .get("detail")
                        .or_else(|| patch.get("error"))
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    inner.update_slot_status(&nid, state.as_deref(), detail, true).await;
                });
            }) as Arc<dyn Fn(Value) + Send + Sync>;
            let log_inner = Arc::clone(&inner);
            let log_label = label.clone();
            let log = Arc::new(move |message: String, level: String| {
                (log_inner.on_log)(format!("[{}] {}", log_label, message), level);
            }) as Arc<dyn Fn(String, String) + Send + Sync>;
            match proc
                .start_trigger(
                    &watch_id,
                    &kind,
                    &node.id,
                    &node.type_id,
                    &label,
                    &cfg,
                    opts.workspace.as_deref(),
                    TriggerSinks { fire, status, log },
                )
                .await
            {
                Ok(()) => plugin_watches.push((proc, watch_id)),
                Err(e) => {
                    inner
                        .update_slot_status(&node.id, Some("error"), Some(format!("触发器启动失败：{}", e)), false)
                        .await;
                }
            }
        }

        inner.emit_status().await;
        Ok(Self {
            inner,
            stop_tx: Mutex::new(Some(stop_tx)),
            plugin_watches: Mutex::new(plugin_watches),
        })
    }

    pub async fn status(&self) -> WatchStatusSnapshot {
        self.inner.snapshot().await
    }

    /// Re-checks queued trigger events that were previously deferred while `is_busy()` was true.
    pub async fn notify_idle(&self) {
        self.inner.drain_pending().await;
    }

    pub async fn stop(&self) -> WatchStatusSnapshot {
        self.inner.watching.store(false, Ordering::SeqCst);
        if let Some(tx) = self.stop_tx.lock().await.take() {
            let _ = tx.send(true);
        }
        let watches: Vec<_> = self.plugin_watches.lock().await.drain(..).collect();
        for (proc, watch_id) in watches {
            proc.stop_trigger(&watch_id).await;
        }
        {
            let mut g = self.inner.slots.lock().await;
            for slot in g.values_mut() {
                slot.pending.clear();
                slot.status.pending_count = 0;
                slot.status.state = "idle".to_string();
                slot.status.detail = "已停止监听".to_string();
            }
        }
        let snap = self.inner.snapshot().await;
        (self.inner.on_status)(snap.clone());
        snap
    }
}

#[allow(clippy::too_many_arguments)]
fn spawn_schedule_driver(
    inner: Arc<WatchInner>,
    mut stop_rx: watch::Receiver<bool>,
    node_id: String,
    type_id: String,
    kind: String,
    label: String,
    cfg: Map<String, Value>,
    min_interval_ms: u64,
    cron_poll_ms: u64,
) {
    tokio::spawn(async move {
        let mode = cfg
            .get("mode")
            .and_then(|v| v.as_str())
            .unwrap_or("interval")
            .to_string();
        let sched_desc = describe_schedule(&cfg);
        let run_immediately = cfg
            .get("runImmediately")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let mut tick_count: u64 = 0;

        let make_event = |tick: u64| {
            let fired_at = Utc::now().to_rfc3339();
            let summary = format!("{} · 第 {} 次触发", sched_desc, tick);
            TriggerFireEvent {
                reviewer: None,
                run_id: Uuid::new_v4().to_string(),
                node_id: node_id.clone(),
                type_id: type_id.clone(),
                kind: kind.clone(),
                label: label.clone(),
                fired_at: fired_at.clone(),
                summary: summary.clone(),
                payload: json!({
                    "source": "schedule",
                    "schedule": sched_desc,
                    "tick": tick,
                    "firedAt": fired_at,
                    "summary": summary,
                }),
                group_key: None,
            }
        };

        if run_immediately {
            tick_count += 1;
            inner.enqueue_fire(node_id.clone(), make_event(tick_count));
        }

        if mode == "cron" {
            let expr = cfg
                .get("cron")
                .or_else(|| cfg.get("expression"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let Ok(parsed) = parse_cron(&expr) else {
                inner
                    .update_slot_status(&node_id, Some("error"), Some(format!("Cron 无效：{}", expr)), true)
                    .await;
                return;
            };
            let mut last_minute_key = String::new();
            let mut ticker = tokio::time::interval(Duration::from_millis(cron_poll_ms.max(250)));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    changed = stop_rx.changed() => {
                        if changed.is_err() || *stop_rx.borrow() { break; }
                    }
                    _ = ticker.tick() => {
                        if !inner.watching.load(Ordering::SeqCst) { break; }
                        let now = Local::now();
                        let mkey = format!(
                            "{:04}-{:02}-{:02} {:02}:{:02}",
                            now.year(),
                            now.month(),
                            now.day(),
                            now.hour(),
                            now.minute()
                        );
                        inner.update_slot_status(&node_id, None, None, true).await;
                        if mkey != last_minute_key
                            && parsed.matches(
                                now.minute(),
                                now.hour(),
                                now.day(),
                                now.month(),
                                now.weekday().num_days_from_sunday(),
                            )
                        {
                            last_minute_key = mkey;
                            tick_count += 1;
                            inner.enqueue_fire(node_id.clone(), make_event(tick_count));
                        }
                    }
                }
            }
        } else {
            let interval_ms = cfg
                .get("intervalSec")
                .and_then(|v| v.as_u64())
                .map(|s| s.saturating_mul(1000))
                .unwrap_or(300_000)
                .max(min_interval_ms.max(50));
            let mut ticker = tokio::time::interval(Duration::from_millis(interval_ms));
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            ticker.tick().await; // consume immediate 0-ms first tick
            loop {
                tokio::select! {
                    changed = stop_rx.changed() => {
                        if changed.is_err() || *stop_rx.borrow() { break; }
                    }
                    _ = ticker.tick() => {
                        if !inner.watching.load(Ordering::SeqCst) { break; }
                        inner.update_slot_status(&node_id, None, None, true).await;
                        tick_count += 1;
                        inner.enqueue_fire(node_id.clone(), make_event(tick_count));
                    }
                }
            }
        }
    });
}

async fn run_git_cmd(
    cwd: &Path,
    args: &[&str],
    allowlist: &[String],
    timeout_ms: u64,
) -> Result<String, String> {
    let host_env: HashMap<String, String> = std::env::vars().collect();
    let safe_env = filter_child_env(&host_env, allowlist);
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(&safe_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = tokio::time::timeout(Duration::from_millis(timeout_ms), cmd.output())
        .await
        .map_err(|_| "git 命令超时".to_string())?
        .map_err(|e| format!("无法执行 git：{}", e))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("git 退出码 {:?}", out.status.code())
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[allow(clippy::too_many_arguments)]
fn spawn_git_driver(
    inner: Arc<WatchInner>,
    mut stop_rx: watch::Receiver<bool>,
    node_id: String,
    type_id: String,
    kind: String,
    label: String,
    cfg: Map<String, Value>,
    watch_key: String,
    workspace: Option<PathBuf>,
    allowed_env_vars: Vec<String>,
    state_store: Option<Arc<TriggerStateStore>>,
    min_git_interval_ms: u64,
) {
    tokio::spawn(async move {
        let repo_dir_raw = cfg
            .get("repoDir")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(".");
        let repo_path = match resolve_workspace_io_path(
            repo_dir_raw,
            workspace.as_deref(),
            &[],
            false,
        ) {
            Ok(p) => p,
            Err(e) => {
                inner
                    .update_slot_status(&node_id, Some("error"), Some(e), true)
                    .await;
                return;
            }
        };
        let watch_mode = cfg
            .get("watchMode")
            .and_then(|v| v.as_str())
            .unwrap_or("remote")
            .to_string();
        let cfg_branch = cfg
            .get("branch")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let poll_ms = cfg
            .get("pollSec")
            .or_else(|| cfg.get("intervalSec"))
            .and_then(|v| v.as_u64())
            .map(|s| s.saturating_mul(1000))
            .unwrap_or(30_000)
            .max(min_git_interval_ms.max(200));
        let state_key = format!("git:{}:{}", watch_key, node_id);
        let mut last_head = if let Some(ref store) = state_store {
            store
                .get(&state_key)
                .await
                .and_then(|v| v.as_str().map(|s| s.to_string()))
                .unwrap_or_default()
        } else {
            String::new()
        };

        let mut ticker = tokio::time::interval(Duration::from_millis(poll_ms));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

        loop {
            tokio::select! {
                changed = stop_rx.changed() => {
                    if changed.is_err() || *stop_rx.borrow() { break; }
                }
                _ = ticker.tick() => {
                    if !inner.watching.load(Ordering::SeqCst) { break; }
                    let current_branch = if cfg_branch.is_empty() {
                        run_git_cmd(&repo_path, &["rev-parse", "--abbrev-ref", "HEAD"], &allowed_env_vars, 8_000)
                            .await
                            .map(|s| s.trim().to_string())
                            .unwrap_or_else(|_| "HEAD".to_string())
                    } else {
                        cfg_branch.clone()
                    };
                    let target_ref = if watch_mode == "remote" {
                        let (remote, br) = match current_branch.split_once('/') {
                            Some((r, b)) if !r.is_empty() && !b.is_empty() => (r.to_string(), b.to_string()),
                            _ => ("origin".to_string(), current_branch.clone()),
                        };
                        let _ = run_git_cmd(&repo_path, &["fetch", &remote, &br], &allowed_env_vars, 20_000).await;
                        format!("{}/{}", remote, br)
                    } else {
                        current_branch.clone()
                    };
                    let head = match run_git_cmd(&repo_path, &["rev-parse", "--verify", &target_ref], &allowed_env_vars, 8_000).await {
                        Ok(h) => h.trim().to_string(),
                        Err(e) => {
                            inner.update_slot_status(&node_id, Some("error"), Some(format!("Git 轮询失败：{}", e)), true).await;
                            continue;
                        }
                    };
                    if last_head.is_empty() {
                        last_head = head.clone();
                        if let Some(ref store) = state_store {
                            store.set(&state_key, Value::String(head.clone())).await;
                        }
                        let short: String = head.chars().take(7).collect();
                        inner
                            .update_slot_status(
                                &node_id,
                                Some("watching"),
                                Some(format!("Git 监听中 · {} @ {}", target_ref, short)),
                                true,
                            )
                            .await;
                        continue;
                    }
                    if head == last_head {
                        inner.update_slot_status(&node_id, None, None, true).await;
                        continue;
                    }
                    let before = last_head.clone();
                    last_head = head.clone();
                    if let Some(ref store) = state_store {
                        store.set(&state_key, Value::String(head.clone())).await;
                    }
                    let range = format!("{}..{}", before, head);
                    let commits_raw = run_git_cmd(
                        &repo_path,
                        &["log", "--format=%H%x1f%s", &range],
                        &allowed_env_vars,
                        10_000,
                    )
                    .await
                    .unwrap_or_default();
                    let commits: Vec<Value> = commits_raw
                        .lines()
                        .filter_map(|line| {
                            let (cid, subj) = line.split_once('\u{1f}')?;
                            Some(json!({ "id": cid.trim(), "subject": subj.trim() }))
                        })
                        .collect();
                    let files_raw = run_git_cmd(
                        &repo_path,
                        &["-c", "core.quotepath=false", "diff", "--name-status", &range],
                        &allowed_env_vars,
                        10_000,
                    )
                    .await
                    .unwrap_or_default();
                    let files: Vec<Value> = files_raw
                        .lines()
                        .filter_map(|line| {
                            let mut parts = line.split('\t');
                            let st = parts.next()?.trim();
                            let p = parts.next_back()?.trim();
                            Some(json!({ "status": st, "path": p }))
                        })
                        .collect();
                    let diff_text = run_git_cmd(
                        &repo_path,
                        &["-c", "core.quotepath=false", "diff", "--unified=2", &range],
                        &allowed_env_vars,
                        15_000,
                    )
                    .await
                    .unwrap_or_default();
                    let clipped_diff: String = diff_text.chars().take(16_384).collect();
                    let fired_at = Utc::now().to_rfc3339();
                    let summary = format!(
                        "{} 新增 {} 个提交 · {} 个文件变更",
                        target_ref,
                        commits.len(),
                        files.len()
                    );
                    let short: String = head.chars().take(7).collect();
                    inner
                        .update_slot_status(
                            &node_id,
                            Some("watching"),
                            Some(format!("Git 监听中 · {} @ {}", target_ref, short)),
                            true,
                        )
                        .await;
                    inner.enqueue_fire(
                        node_id.clone(),
                        TriggerFireEvent {
                            reviewer: None,
                            run_id: Uuid::new_v4().to_string(),
                            node_id: node_id.clone(),
                            type_id: type_id.clone(),
                            kind: kind.clone(),
                            label: label.clone(),
                            fired_at: fired_at.clone(),
                            summary: summary.clone(),
                            payload: json!({
                                "source": "git",
                                "branch": target_ref,
                                "before": before,
                                "after": head,
                                "head": head,
                                "commits": commits,
                                "files": files,
                                "diff": clipped_diff,
                                "summary": summary,
                                "firedAt": fired_at,
                            }),
                            group_key: None,
                        },
                    );
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::create_hydrated_builtin_registry;
    use crate::script::compile_blueprint_script;
    use std::sync::atomic::AtomicUsize;

    #[tokio::test]
    async fn notify_idle_drains_events_deferred_while_busy() {
        let reg = create_hydrated_builtin_registry();
        let doc = compile_blueprint_script(
            r#"export default workflow("Idle Drain", { noStart: true }, (bp) => {
  bp.onCron("定时", { id: "cron_1", mode: "interval", intervalSec: 3600, concurrencyMode: "queue" }, (ev) => {
    bp.log("日志", { value: ev.summary })
  })
})"#,
            &reg.specs,
            false,
        )
        .unwrap();
        let busy = Arc::new(AtomicBool::new(true));
        let busy_cb = Arc::clone(&busy);
        let fired = Arc::new(AtomicUsize::new(0));
        let fired_cb = Arc::clone(&fired);
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let done_slot = Arc::new(Mutex::new(Some(done_tx)));

        let handle = TriggerWatchHandle::start(
            &doc,
            &reg.specs,
            TriggerWatchOptions {
                watch_key: "test-idle-drain".to_string(),
                is_busy: Arc::new(move || busy_cb.load(Ordering::SeqCst)),
                on_fire: Arc::new(move |_ev| {
                    let f = Arc::clone(&fired_cb);
                    let ds = Arc::clone(&done_slot);
                    Box::pin(async move {
                        f.fetch_add(1, Ordering::SeqCst);
                        if let Some(tx) = ds.lock().await.take() {
                            let _ = tx.send(());
                        }
                    })
                }),
                ..Default::default()
            },
        )
        .await
        .unwrap();

        handle
            .inner
            .handle_fire(
                "cron_1",
                TriggerFireEvent {
                    reviewer: None,
                    run_id: Uuid::new_v4().to_string(),
                    node_id: "cron_1".to_string(),
                    type_id: "trigger.cron".to_string(),
                    kind: "schedule".to_string(),
                    label: "定时".to_string(),
                    fired_at: Utc::now().to_rfc3339(),
                    summary: "deferred".to_string(),
                    payload: json!({}),
                    group_key: None,
                },
            )
            .await;

        assert_eq!(fired.load(Ordering::SeqCst), 0, "must defer while busy");
        let snap = handle.status().await;
        assert_eq!(snap.triggers[0].pending_count, 1);

        busy.store(false, Ordering::SeqCst);
        handle.notify_idle().await;
        tokio::time::timeout(Duration::from_secs(2), done_rx)
            .await
            .expect("notify_idle must drain deferred trigger promptly")
            .unwrap();
        assert_eq!(fired.load(Ordering::SeqCst), 1);

        handle.stop().await;
    }
}
