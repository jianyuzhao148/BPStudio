use crate::compiler::{compile_document, resolve_entry_node, CompileOptions, CompiledDocument, IndexedNode};
use crate::security::resolve_workspace_io_path;
use crate::storage::atomic_write_string;
use crate::types::{ref_key, BlueprintDoc, NodeMode, NodeSpec, PinRef, SubgraphDef};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use uuid::Uuid;

const MAX_EXEC_STEPS: usize = 10_000;
const MAX_SUBGRAPH_DEPTH: usize = 16;

#[derive(Debug, Clone)]
pub enum ExecError {
    LoopBreak,
    Cancelled,
    Runtime(String),
}

impl ExecError {
    pub fn message(&self) -> String {
        match self {
            ExecError::LoopBreak => "循环已中断".to_string(),
            ExecError::Cancelled => "运行已停止".to_string(),
            ExecError::Runtime(msg) => msg.clone(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct CancelToken {
    flag: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    pub fn check(&self) -> Result<(), ExecError> {
        if self.is_cancelled() {
            Err(ExecError::Cancelled)
        } else {
            Ok(())
        }
    }

    pub async fn cancelled(&self) {
        if self.is_cancelled() {
            return;
        }
        let notified = self.notify.notified();
        if self.is_cancelled() {
            return;
        }
        notified.await;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PauseRequest {
    pub pause_id: String,
    pub run_id: String,
    pub node_id: String,
    pub node_label: String,
    pub activation_id: String,
    pub loop_path: Vec<Value>,
    pub reason: String,
    pub title: String,
    pub note: String,
    pub data: Value,
    pub data_type: Option<String>,
    pub data_preview: String,
    pub editable: bool,
    pub has_reject_branch: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subgraph_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeDecision {
    pub pause_id: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub comment: String,
    #[serde(default)]
    pub step_over: bool,
    #[serde(default)]
    pub override_value: Option<Value>,
}

pub type EventSink = Arc<dyn Fn(Value) + Send + Sync>;
pub type PauseHandler = Arc<
    dyn Fn(PauseRequest) -> Pin<Box<dyn Future<Output = Result<ResumeDecision, String>> + Send>>
        + Send
        + Sync,
>;

#[derive(Debug, Clone, Default)]
pub struct NodeOutcome {
    pub outputs: Map<String, Value>,
    pub next: Option<String>,
}

impl NodeOutcome {
    pub fn action(outputs: Map<String, Value>, next: Option<&str>) -> Self {
        Self {
            outputs,
            next: next.map(|s| s.to_string()),
        }
    }

    pub fn done(outputs: Map<String, Value>) -> Self {
        Self::action(outputs, Some("done"))
    }

    pub fn pure(outputs: Map<String, Value>) -> Self {
        Self { outputs, next: None }
    }
}

#[derive(Debug, Clone)]
pub struct ParallelOutcome {
    pub ok: bool,
    pub errors: Vec<(String, String)>,
}

#[derive(Debug, Clone)]
pub struct RunResult {
    pub run_id: String,
    pub failures: Vec<Value>,
    pub workflow_outputs: Map<String, Value>,
}

#[derive(Debug, Clone)]
pub struct LoopStateBox {
    pub inner: Arc<Mutex<(bool, Value)>>,
}

impl LoopStateBox {
    pub fn new(tracks: bool, initial: Value) -> Self {
        Self {
            inner: Arc::new(Mutex::new((tracks, initial))),
        }
    }

    pub fn tracks(&self) -> bool {
        self.inner.lock().map(|g| g.0).unwrap_or(false)
    }

    pub fn get(&self) -> Value {
        self.inner
            .lock()
            .map(|g| g.1.clone())
            .unwrap_or(Value::Null)
    }

    pub fn set(&self, val: Value) {
        if let Ok(mut g) = self.inner.lock() {
            g.0 = true;
            g.1 = val;
        }
    }
}

struct ScopeData {
    parent: Option<Arc<Mutex<ScopeData>>>,
    loop_path: Vec<Value>,
    loop_state: Option<LoopStateBox>,
    caught_error: String,
    outputs: HashMap<String, Map<String, Value>>,
    pure_cache: HashMap<String, (u64, Map<String, Value>)>,
}

impl ScopeData {
    fn root() -> Arc<Mutex<Self>> {
        Arc::new(Mutex::new(Self {
            parent: None,
            loop_path: Vec::new(),
            loop_state: None,
            caught_error: String::new(),
            outputs: HashMap::new(),
            pure_cache: HashMap::new(),
        }))
    }

    fn child(
        parent: Arc<Mutex<Self>>,
        loop_path: Vec<Value>,
        loop_state: Option<LoopStateBox>,
    ) -> Arc<Mutex<Self>> {
        let inherited_state = loop_state.or_else(|| parent.lock().ok().and_then(|g| g.loop_state.clone()));
        let inherited_err = parent
            .lock()
            .map(|g| g.caught_error.clone())
            .unwrap_or_default();
        Arc::new(Mutex::new(Self {
            parent: Some(parent),
            loop_path,
            loop_state: inherited_state,
            caught_error: inherited_err,
            outputs: HashMap::new(),
            pure_cache: HashMap::new(),
        }))
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderConfig {
    pub kind: String, // "openai" | "gemini" | "anthropic"
    pub base_url: String,
    pub api_key: String,
    pub default_model: String,
    #[serde(default)]
    pub auth_mode: String, // "api-key" | "cli"
}

pub struct RunOptions {
    pub run_id: String,
    pub workspace: Option<PathBuf>,
    pub imported_files: Vec<PathBuf>,
    pub demo: bool,
    pub trigger_node_id: Option<String>,
    pub trigger_payload: Option<Value>,
    pub pinned_outputs: HashMap<String, Value>,
    pub workflow_inputs: Map<String, Value>,
    pub exec_env_allowlist: Vec<String>,
    pub ai_providers: HashMap<String, AiProviderConfig>,
    pub cancel: CancelToken,
    pub on_event: EventSink,
    pub pause_handler: Option<PauseHandler>,
}

impl Default for RunOptions {
    fn default() -> Self {
        Self {
            run_id: Uuid::new_v4().to_string(),
            workspace: None,
            imported_files: Vec::new(),
            demo: false,
            trigger_node_id: None,
            trigger_payload: None,
            pinned_outputs: HashMap::new(),
            workflow_inputs: Map::new(),
            exec_env_allowlist: Vec::new(),
            ai_providers: HashMap::new(),
            cancel: CancelToken::new(),
            on_event: Arc::new(|_| {}),
            pause_handler: None,
        }
    }
}

#[async_trait]
pub trait NodeExecutor: Send + Sync {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError>;
}

pub struct CoreRegistry {
    pub specs: HashMap<String, NodeSpec>,
    pub executors: HashMap<String, Arc<dyn NodeExecutor>>,
}

impl CoreRegistry {
    pub fn new() -> Self {
        Self {
            specs: HashMap::new(),
            executors: HashMap::new(),
        }
    }

    pub fn register(&mut self, spec: NodeSpec, executor: Arc<dyn NodeExecutor>) {
        let id = spec.id.clone();
        self.specs.insert(id.clone(), spec);
        self.executors.insert(id, executor);
    }

    /// Returns true if every node in the document (including subgraphs) has a native Rust executor.
    pub fn can_execute_natively(&self, doc: &BlueprintDoc) -> bool {
        let check = |nodes: &[crate::types::NodeInstance]| {
            nodes.iter().all(|n| self.executors.contains_key(&n.type_id))
        };
        check(&doc.nodes) && doc.subgraphs.iter().all(|sg| check(&sg.nodes))
    }
}

impl Default for CoreRegistry {
    fn default() -> Self {
        Self::new()
    }
}

pub fn preview_value(val: &Value) -> String {
    match val {
        Value::Null => "null".to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.chars().count() > 48 {
                let head: String = trimmed.chars().take(48).collect();
                format!("{}…", head)
            } else {
                trimmed.to_string()
            }
        }
        Value::Array(arr) => format!("[{} 项]", arr.len()),
        Value::Object(map) => {
            if let Some(kind) = map.get("kind").and_then(|v| v.as_str()) {
                if let Some(p) = map.get("path").and_then(|v| v.as_str()) {
                    return format!("{}: {}", kind, p);
                }
            }
            format!("{{{} 字段}}", map.len())
        }
    }
}

struct SharedRunState {
    run_id: String,
    depth: usize,
    subgraph_id: Option<String>,
    root_doc: BlueprintDoc,
    compiled: CompiledDocument,
    registry: Arc<CoreRegistry>,
    workspace: Option<PathBuf>,
    imported_files: Vec<PathBuf>,
    demo: bool,
    trigger_payload: Option<Value>,
    exec_env_allowlist: Vec<String>,
    ai_providers: HashMap<String, AiProviderConfig>,
    pinned_outputs: HashMap<String, Value>,
    workflow_inputs: Map<String, Value>,
    workflow_outputs: Mutex<Map<String, Value>>,
    subgraph_inputs: Map<String, Value>,
    subgraph_outputs: Mutex<Map<String, Value>>,
    variables: Mutex<HashMap<String, Value>>,
    var_revision: AtomicU64,
    sequence: AtomicU64,
    steps_counter: AtomicUsize,
    step_pause_pending: AtomicBool,
    visits: Mutex<HashMap<String, usize>>,
    failures: Mutex<Vec<Value>>,
    cancel: CancelToken,
    on_event: EventSink,
    pause_handler: Option<PauseHandler>,
}

impl SharedRunState {
    fn emit(&self, mut payload: Map<String, Value>) {
        let seq = self.sequence.fetch_add(1, Ordering::SeqCst) + 1;
        payload.insert("runId".to_string(), Value::String(self.run_id.clone()));
        payload.insert("sequence".to_string(), json!(seq));
        if let Some(ref sg_id) = self.subgraph_id {
            payload
                .entry("subgraphId".to_string())
                .or_insert_with(|| Value::String(sg_id.clone()));
        }
        (self.on_event)(Value::Object(payload));
    }

    fn emit_log(&self, node_id: Option<&str>, activation_id: Option<&str>, level: &str, msg: &str) {
        let mut m = Map::new();
        m.insert("type".to_string(), Value::String("log".to_string()));
        if let Some(nid) = node_id {
            m.insert("nodeId".to_string(), Value::String(nid.to_string()));
        }
        if let Some(aid) = activation_id {
            m.insert("activationId".to_string(), Value::String(aid.to_string()));
        }
        m.insert("level".to_string(), Value::String(level.to_string()));
        m.insert("message".to_string(), Value::String(msg.to_string()));
        self.emit(m);
    }

    fn emit_edge(
        &self,
        kind: &str,
        from: &PinRef,
        to: &PinRef,
        preview: Option<String>,
        loop_path: &[Value],
    ) {
        let mut m = Map::new();
        m.insert("type".to_string(), Value::String("edge".to_string()));
        m.insert("kind".to_string(), Value::String(kind.to_string()));
        m.insert("from".to_string(), serde_json::to_value(from).unwrap_or(Value::Null));
        m.insert("to".to_string(), serde_json::to_value(to).unwrap_or(Value::Null));
        if let Some(p) = preview {
            m.insert("preview".to_string(), Value::String(p));
        }
        m.insert("loopPath".to_string(), Value::Array(loop_path.to_vec()));
        self.emit(m);
    }

    fn emit_node_state(
        &self,
        node_id: &str,
        activation_id: &str,
        loop_path: &[Value],
        state: Value,
    ) {
        let mut m = Map::new();
        m.insert("type".to_string(), Value::String("node".to_string()));
        m.insert("nodeId".to_string(), Value::String(node_id.to_string()));
        m.insert("activationId".to_string(), Value::String(activation_id.to_string()));
        m.insert("loopPath".to_string(), Value::Array(loop_path.to_vec()));
        m.insert("state".to_string(), state);
        self.emit(m);
    }

    fn resolve_pinned(&self, indexed: &IndexedNode) -> Option<(Map<String, Value>, Option<String>)> {
        if indexed.spec.entry
            || indexed.spec.mode == NodeMode::Control
            || indexed.spec.subgraph_role.is_some()
        {
            return None;
        }
        let scope_key = match &self.subgraph_id {
            Some(sg) => format!("{}\0{}", sg, indexed.node.id),
            None => indexed.node.id.clone(),
        };
        let entry = self.pinned_outputs.get(&scope_key)?.as_object()?;
        if entry.get("typeId").and_then(|v| v.as_str()) != Some(indexed.node.type_id.as_str()) {
            return None;
        }
        let outputs = entry.get("outputs")?.as_object()?.clone();
        let next = entry
            .get("next")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        Some((outputs, next))
    }
}

pub struct NodeContext<'a> {
    shared: Arc<SharedRunState>,
    pub indexed: &'a IndexedNode,
    frame: Arc<Mutex<ScopeData>>,
    active_exec: HashSet<String>,
    pub activation_id: String,
    step_states: Vec<Map<String, Value>>,
    active_step: i64,
    complete_steps: usize,
    visit: usize,
}

impl<'a> NodeContext<'a> {
    pub fn document_name(&self) -> &str {
        &self.shared.root_doc.name
    }

    pub fn document(&self) -> &BlueprintDoc {
        &self.shared.root_doc
    }

    pub fn active_subgraph(&self) -> Option<&SubgraphDef> {
        self.shared
            .subgraph_id
            .as_deref()
            .and_then(|id| self.shared.compiled.subgraphs.get(id))
    }

    pub fn config_value(&self, key: &str) -> Option<Value> {
        self.indexed
            .node
            .config
            .get(key)
            .cloned()
            .or_else(|| self.indexed.spec.defaults.get(key).cloned())
    }

    pub fn is_demo(&self) -> bool {
        self.shared.demo
    }

    pub fn cancel_token(&self) -> CancelToken {
        self.shared.cancel.clone()
    }

    pub fn workspace_path(&self) -> Option<PathBuf> {
        self.shared.workspace.clone()
    }

    pub fn exec_env_allowlist(&self) -> &[String] {
        &self.shared.exec_env_allowlist
    }

    pub fn ai_provider(&self, id: &str) -> Option<&AiProviderConfig> {
        self.shared.ai_providers.get(id)
    }

    pub fn has_output_edge(&self, pin_id: &str) -> bool {
        let key = ref_key(&self.indexed.node.id, pin_id);
        self.shared
            .compiled
            .output_edges
            .get(&key)
            .map(|v| !v.is_empty())
            .unwrap_or(false)
    }

    pub fn port_type(&self, side: &str, pin_id: &str) -> Option<String> {
        let list = if side == "in" {
            &self.indexed.ports.inputs
        } else {
            &self.indexed.ports.outputs
        };
        list.iter()
            .find(|p| p.id == pin_id)
            .map(|p| p.port_type.clone())
    }

    pub fn log(&self, message: &str, level: &str) {
        self.shared
            .emit_log(Some(&self.indexed.node.id), Some(&self.activation_id), level, message);
    }

    pub fn get_variable(&self, var_id: &str) -> Result<Value, ExecError> {
        let guard = self.shared.variables.lock().unwrap();
        guard
            .get(var_id)
            .cloned()
            .ok_or_else(|| ExecError::Runtime(format!("找不到变量：{}", var_id)))
    }

    pub fn set_variable(&self, var_id: &str, val: Value) -> Result<(), ExecError> {
        let mut guard = self.shared.variables.lock().unwrap();
        if !guard.contains_key(var_id) {
            return Err(ExecError::Runtime(format!("找不到变量：{}", var_id)));
        }
        guard.insert(var_id.to_string(), val);
        self.shared.var_revision.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    pub fn set_loop_state(&self, val: Value) -> Result<(), ExecError> {
        let state_box = self
            .frame
            .lock()
            .ok()
            .and_then(|g| g.loop_state.clone())
            .ok_or_else(|| ExecError::Runtime("「更新循环状态」只能在循环体内执行".to_string()))?;
        state_box.set(val);
        self.shared.var_revision.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    pub fn get_caught_error(&self) -> String {
        self.frame
            .lock()
            .map(|g| g.caught_error.clone())
            .unwrap_or_default()
    }

    pub fn workflow_inputs(&self) -> Map<String, Value> {
        self.shared.workflow_inputs.clone()
    }

    pub fn set_workflow_outputs(&self, outputs: Map<String, Value>) {
        if let Ok(mut g) = self.shared.workflow_outputs.lock() {
            *g = outputs;
        }
    }

    pub fn subgraph_inputs(&self) -> Map<String, Value> {
        self.shared.subgraph_inputs.clone()
    }

    pub fn set_subgraph_outputs(&self, outputs: Map<String, Value>) {
        if let Ok(mut g) = self.shared.subgraph_outputs.lock() {
            *g = outputs;
        }
    }

    fn emit_progress(&self, phase: &str) {
        let loop_path = self
            .frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        self.shared.emit_node_state(
            &self.indexed.node.id,
            &self.activation_id,
            &loop_path,
            json!({
                "phase": phase,
                "active": self.active_step,
                "complete": self.complete_steps,
                "visit": self.visit,
                "steps": self.step_states,
            }),
        );
    }

    pub fn begin_step(&mut self, step_id: &str) {
        if let Some(pos) = self
            .step_states
            .iter()
            .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(step_id))
        {
            self.active_step = pos as i64;
            self.step_states[pos].insert("phase".to_string(), Value::String("running".to_string()));
            self.emit_progress("running");
        }
    }

    pub fn finish_step(&mut self, step_id: &str, detail: Option<String>) {
        if let Some(pos) = self
            .step_states
            .iter()
            .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(step_id))
        {
            self.step_states[pos].insert("phase".to_string(), Value::String("completed".to_string()));
            if let Some(d) = detail {
                self.step_states[pos].insert("detail".to_string(), Value::String(d));
            }
            self.complete_steps = self
                .step_states
                .iter()
                .filter(|s| s.get("phase").and_then(|v| v.as_str()) == Some("completed"))
                .count();
            self.emit_progress("running");
        }
    }

    pub async fn sleep(&self, ms: u64) -> Result<(), ExecError> {
        self.shared.cancel.check()?;
        if ms == 0 {
            return Ok(());
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(ms)) => Ok(()),
            _ = self.shared.cancel.cancelled() => Err(ExecError::Cancelled),
        }
    }

    pub async fn read_input(&self, pin_id: &str) -> Result<Option<Value>, ExecError> {
        self.shared.cancel.check()?;
        let port = self
            .indexed
            .ports
            .inputs
            .iter()
            .find(|p| p.id == pin_id && p.port_type != "Exec")
            .ok_or_else(|| {
                ExecError::Runtime(format!("缺少数据输入：{}.{}", self.indexed.spec.label, pin_id))
            })?;

        let key = ref_key(&self.indexed.node.id, pin_id);
        let sources = self
            .shared
            .compiled
            .input_edges
            .get(&key)
            .cloned()
            .unwrap_or_default();

        if port.multiple.unwrap_or(false) {
            let mut vals = Vec::new();
            for src in sources {
                if let Some(v) = self.read_from_source(&src, pin_id).await? {
                    vals.push(v);
                }
            }
            return Ok(Some(Value::Array(vals)));
        }

        if let Some(src) = sources.first() {
            return self.read_from_source(src, pin_id).await;
        }

        Ok(self.config_value(pin_id))
    }

    async fn read_from_source(
        &self,
        source: &PinRef,
        target_pin_id: &str,
    ) -> Result<Option<Value>, ExecError> {
        let producer = self
            .shared
            .compiled
            .nodes
            .get(&source.node_id)
            .ok_or_else(|| ExecError::Runtime(format!("找不到上游节点：{}", source.node_id)))?;

        let value = if producer.spec.mode == NodeMode::Pure {
            let rev = self.shared.var_revision.load(Ordering::SeqCst);
            let cached = self.frame.lock().ok().and_then(|g| {
                g.pure_cache
                    .get(&source.node_id)
                    .filter(|(r, _)| *r == rev)
                    .map(|(_, out)| out.clone())
            });
            let outputs = if let Some(out) = cached {
                out
            } else {
                let res = activate_node(
                    self.shared.clone(),
                    source.node_id.clone(),
                    self.frame.clone(),
                    HashSet::new(),
                    self.active_exec.clone(),
                )
                .await?;
                if let Ok(mut g) = self.frame.lock() {
                    g.pure_cache
                        .insert(source.node_id.clone(), (rev, res.outputs.clone()));
                }
                res.outputs
            };
            outputs.get(&source.pin_id).cloned()
        } else {
            let mut cursor = Some(self.frame.clone());
            let mut found = None;
            while let Some(scope_arc) = cursor {
                let (hit, next_parent) = {
                    let g = scope_arc.lock().unwrap();
                    let h = g
                        .outputs
                        .get(&source.node_id)
                        .and_then(|m| m.get(&source.pin_id).cloned());
                    (h, g.parent.clone())
                };
                if hit.is_some() {
                    found = hit;
                    break;
                }
                cursor = next_parent;
            }
            found
        };

        if let Some(ref val) = value {
            let loop_path = self
                .frame
                .lock()
                .map(|g| g.loop_path.clone())
                .unwrap_or_default();
            self.shared.emit_edge(
                "data",
                source,
                &PinRef {
                    node_id: self.indexed.node.id.clone(),
                    pin_id: target_pin_id.to_string(),
                },
                Some(preview_value(val)),
                &loop_path,
            );
        }
        Ok(value)
    }

    pub async fn dispatch_branch(&self, exit_pin: &str) -> Result<(), ExecError> {
        follow_exit(
            self.shared.clone(),
            self.indexed.node.id.clone(),
            exit_pin.to_string(),
            self.frame.clone(),
            self.active_exec.clone(),
        )
        .await
    }

    pub async fn run_loop_iteration(
        &self,
        exit_pin: &str,
        index: i64,
        iter_outputs: Map<String, Value>,
        state_box: LoopStateBox,
    ) -> Result<bool, ExecError> {
        self.shared.cancel.check()?;
        let mut lp = self
            .frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        lp.push(json!({ "nodeId": self.indexed.node.id, "index": index }));
        let child = ScopeData::child(self.frame.clone(), lp, Some(state_box));
        child
            .lock()
            .unwrap()
            .outputs
            .insert(self.indexed.node.id.clone(), iter_outputs);

        match follow_exit(
            self.shared.clone(),
            self.indexed.node.id.clone(),
            exit_pin.to_string(),
            child,
            self.active_exec.clone(),
        )
        .await
        {
            Ok(()) => Ok(true),
            Err(ExecError::LoopBreak) => Ok(false),
            Err(e) => Err(e),
        }
    }

    pub async fn run_parallel(
        &self,
        exits: Vec<String>,
        fail_fast: bool,
    ) -> Result<ParallelOutcome, ExecError> {
        let mut handles = Vec::new();
        for exit in exits {
            let shared = self.shared.clone();
            let node_id = self.indexed.node.id.clone();
            let lp = self
                .frame
                .lock()
                .map(|g| g.loop_path.clone())
                .unwrap_or_default();
            let child = ScopeData::child(self.frame.clone(), lp, None);
            let active = self.active_exec.clone();
            handles.push(tokio::spawn(async move {
                let res = follow_exit(shared, node_id, exit.clone(), child, active).await;
                (exit, res)
            }));
        }

        let mut errors = Vec::new();
        for h in handles {
            match h.await {
                Ok((_, Ok(()))) => {}
                Ok((_, Err(ExecError::Cancelled))) => return Err(ExecError::Cancelled),
                Ok((exit, Err(e))) => {
                    errors.push((exit, e.message()));
                    if fail_fast {
                        return Ok(ParallelOutcome { ok: false, errors });
                    }
                }
                Err(join_err) => {
                    errors.push(("parallel".to_string(), join_err.to_string()));
                    if fail_fast {
                        return Ok(ParallelOutcome { ok: false, errors });
                    }
                }
            }
        }
        Ok(ParallelOutcome {
            ok: errors.is_empty(),
            errors,
        })
    }

    pub async fn try_branch(
        &self,
        exit_pin: &str,
        attempt: i64,
        iter_outputs: Map<String, Value>,
    ) -> Result<Result<(), String>, ExecError> {
        self.shared.cancel.check()?;
        let mut lp = self
            .frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        lp.push(json!({ "nodeId": self.indexed.node.id, "index": attempt }));
        let child = ScopeData::child(self.frame.clone(), lp, None);
        child
            .lock()
            .unwrap()
            .outputs
            .insert(self.indexed.node.id.clone(), iter_outputs);

        match follow_exit(
            self.shared.clone(),
            self.indexed.node.id.clone(),
            exit_pin.to_string(),
            child,
            self.active_exec.clone(),
        )
        .await
        {
            Ok(()) => Ok(Ok(())),
            Err(ExecError::Cancelled) => Err(ExecError::Cancelled),
            Err(ExecError::LoopBreak) => Err(ExecError::LoopBreak),
            Err(ExecError::Runtime(msg)) => Ok(Err(msg)),
        }
    }

    pub async fn run_subgraph(
        &self,
        subgraph_id: &str,
        inputs: Map<String, Value>,
    ) -> Result<Map<String, Value>, ExecError> {
        if self.shared.depth >= MAX_SUBGRAPH_DEPTH {
            return Err(ExecError::Runtime("子蓝图嵌套层级超过上限 (16)".to_string()));
        }
        let sg = self
            .shared
            .compiled
            .subgraphs
            .get(subgraph_id)
            .cloned()
            .ok_or_else(|| ExecError::Runtime(format!("找不到子蓝图：{}", subgraph_id)))?;
        let compiled_sg = compile_document(
            &self.shared.root_doc,
            &self.shared.registry.specs,
            CompileOptions {
                allow_missing_plugins: false,
                active_subgraph: Some(&sg),
            },
        )
        .map_err(ExecError::Runtime)?;

        let mut vars = HashMap::new();
        for (id, v) in &compiled_sg.variables {
            vars.insert(id.clone(), v.default_value.clone());
        }

        let sg_shared = Arc::new(SharedRunState {
            run_id: self.shared.run_id.clone(),
            depth: self.shared.depth + 1,
            subgraph_id: Some(sg.id.clone()),
            root_doc: self.shared.root_doc.clone(),
            compiled: compiled_sg,
            registry: self.shared.registry.clone(),
            workspace: self.shared.workspace.clone(),
            imported_files: self.shared.imported_files.clone(),
            demo: self.shared.demo,
            trigger_payload: self.shared.trigger_payload.clone(),
            exec_env_allowlist: self.shared.exec_env_allowlist.clone(),
            ai_providers: self.shared.ai_providers.clone(),
            pinned_outputs: self.shared.pinned_outputs.clone(),
            workflow_inputs: Map::new(),
            workflow_outputs: Mutex::new(Map::new()),
            subgraph_inputs: inputs,
            subgraph_outputs: Mutex::new(Map::new()),
            variables: Mutex::new(vars),
            var_revision: AtomicU64::new(0),
            sequence: AtomicU64::new(self.shared.sequence.load(Ordering::SeqCst)),
            steps_counter: AtomicUsize::new(0),
            step_pause_pending: AtomicBool::new(false),
            visits: Mutex::new(HashMap::new()),
            failures: Mutex::new(Vec::new()),
            cancel: self.shared.cancel.clone(),
            on_event: self.shared.on_event.clone(),
            pause_handler: self.shared.pause_handler.clone(),
        });

        let entry = resolve_entry_node(&sg_shared.compiled, true, None)
            .map_err(ExecError::Runtime)?
            .node
            .id
            .clone();
        let root_scope = ScopeData::root();
        execute_node(sg_shared.clone(), entry, root_scope, HashSet::new()).await?;
        let out = sg_shared.subgraph_outputs.lock().unwrap().clone();
        Ok(out)
    }

    pub async fn pause(&mut self, mut req: PauseRequest) -> Result<ResumeDecision, ExecError> {
        self.shared.cancel.check()?;
        let handler = self.shared.pause_handler.clone().ok_or_else(|| {
            ExecError::Runtime(format!(
                "流程在「{}」处触发中断，但当前运行环境不支持人工恢复",
                req.node_label
            ))
        })?;
        req.subgraph_id = self.shared.subgraph_id.clone();

        self.emit_progress("paused");
        let mut paused_evt = serde_json::to_value(&req)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        paused_evt.insert("type".to_string(), Value::String("paused".to_string()));
        self.shared.emit(paused_evt);
        self.log(&format!("已中断，等待人工核查 · {}", req.title), "info");

        let decision = tokio::select! {
            res = handler(req.clone()) => res.map_err(ExecError::Runtime)?,
            _ = self.shared.cancel.cancelled() => return Err(ExecError::Cancelled),
        };

        let action = if decision.action == "reject" {
            "reject"
        } else {
            "resume"
        };
        let step_over = action == "resume" && decision.step_over;
        self.shared
            .step_pause_pending
            .store(step_over, Ordering::SeqCst);

        let mut resumed_evt = Map::new();
        resumed_evt.insert("type".to_string(), Value::String("resumed".to_string()));
        resumed_evt.insert("pauseId".to_string(), Value::String(req.pause_id));
        resumed_evt.insert("nodeId".to_string(), Value::String(req.node_id));
        resumed_evt.insert("activationId".to_string(), Value::String(req.activation_id));
        resumed_evt.insert("action".to_string(), Value::String(action.to_string()));
        resumed_evt.insert("comment".to_string(), Value::String(decision.comment.clone()));
        resumed_evt.insert("stepOver".to_string(), Value::Bool(step_over));
        self.shared.emit(resumed_evt);
        self.emit_progress("running");

        Ok(decision)
    }

    pub async fn read_workspace_text(&self, file_path: &str) -> Result<String, ExecError> {
        if self.shared.demo {
            return Ok(format!("[演示读取 {}]", file_path));
        }
        let target = resolve_workspace_io_path(
            file_path,
            self.shared.workspace.as_deref(),
            &self.shared.imported_files,
            false,
        )
        .map_err(ExecError::Runtime)?;
        tokio::fs::read_to_string(&target)
            .await
            .map_err(|e| ExecError::Runtime(format!("读取文件失败：{}", e)))
    }

    pub async fn write_workspace_text(&self, file_path: &str, text: &str) -> Result<(), ExecError> {
        if self.shared.demo {
            return Ok(());
        }
        let target = resolve_workspace_io_path(
            file_path,
            self.shared.workspace.as_deref(),
            &self.shared.imported_files,
            true,
        )
        .map_err(ExecError::Runtime)?;
        atomic_write_string(&target, text, ".bpwrite-")
            .await
            .map_err(ExecError::Runtime)
    }

    pub fn imported_files(&self) -> &[PathBuf] {
        &self.shared.imported_files
    }

    pub fn trigger_payload(&self) -> Option<&Value> {
        self.shared.trigger_payload.as_ref()
    }

    pub fn resolve_workspace_path(
        &self,
        file_path: &str,
        for_write: bool,
    ) -> Result<PathBuf, ExecError> {
        resolve_workspace_io_path(
            file_path,
            self.shared.workspace.as_deref(),
            &self.shared.imported_files,
            for_write,
        )
        .map_err(ExecError::Runtime)
    }

    pub async fn read_workspace_bytes(&self, file_path: &str) -> Result<Vec<u8>, ExecError> {
        let target = self.resolve_workspace_path(file_path, false)?;
        tokio::fs::read(&target)
            .await
            .map_err(|e| ExecError::Runtime(format!("读取文件失败：{}", e)))
    }

    pub async fn write_workspace_bytes(
        &self,
        file_path: &str,
        bytes: &[u8],
    ) -> Result<(), ExecError> {
        if self.shared.demo {
            return Ok(());
        }
        let target = self.resolve_workspace_path(file_path, true)?;
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| ExecError::Runtime(format!("创建目录失败：{}", e)))?;
        }
        let tmp = target.with_file_name(format!(
            ".bpwrite-{}-{}",
            Uuid::new_v4(),
            target
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
        ));
        tokio::fs::write(&tmp, bytes)
            .await
            .map_err(|e| ExecError::Runtime(format!("写入临时文件失败：{}", e)))?;
        if let Err(err) = tokio::fs::rename(&tmp, &target).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(ExecError::Runtime(format!("保存文件失败：{}", err)));
        }
        Ok(())
    }
}

fn activate_node(
    shared: Arc<SharedRunState>,
    node_id: String,
    frame: Arc<Mutex<ScopeData>>,
    mut pure_stack: HashSet<String>,
    active_exec: HashSet<String>,
) -> Pin<Box<dyn Future<Output = Result<NodeOutcome, ExecError>> + Send>> {
    Box::pin(async move {
        shared.cancel.check()?;
        let indexed = shared
            .compiled
            .nodes
            .get(&node_id)
            .ok_or_else(|| ExecError::Runtime(format!("找不到节点：{}", node_id)))?
            .clone();

        if indexed.spec.mode == NodeMode::Pure && !pure_stack.insert(node_id.clone()) {
            return Err(ExecError::Runtime(format!("检测到纯节点循环依赖：{}", node_id)));
        }

        let activation_id = Uuid::new_v4().to_string();
        let visit = {
            let mut v = shared.visits.lock().unwrap();
            let count = v.entry(node_id.clone()).or_insert(0);
            *count += 1;
            *count
        };
        let loop_path = frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        let started = Instant::now();

        // Check pinned output short-circuit
        if let Some((pinned_vals, pinned_next)) = shared.resolve_pinned(&indexed) {
            let previews: Map<String, Value> = pinned_vals
                .iter()
                .map(|(k, v)| (k.clone(), Value::String(preview_value(v))))
                .collect();
            let steps: Vec<Value> = indexed
                .spec
                .steps
                .iter()
                .map(|s| json!({ "id": s.id, "label": s.label, "phase": "completed", "detail": "已使用锁定缓存" }))
                .collect();
            shared.emit_node_state(
                &node_id,
                &activation_id,
                &loop_path,
                json!({
                    "phase": "completed",
                    "active": steps.len() as i64 - 1,
                    "complete": steps.len(),
                    "visit": visit,
                    "steps": steps,
                    "outputs": previews,
                    "elapsed": started.elapsed().as_secs_f64() * 1000.0,
                }),
            );
            return Ok(NodeOutcome {
                outputs: pinned_vals,
                next: pinned_next.or_else(|| {
                    if indexed.spec.mode == NodeMode::Pure {
                        None
                    } else {
                        Some("done".to_string())
                    }
                }),
            });
        }

        let executor = shared
            .registry
            .executors
            .get(&indexed.node.type_id)
            .cloned()
            .ok_or_else(|| {
                ExecError::Runtime(format!("节点缺少原生执行器：{}", indexed.node.type_id))
            })?;

        let step_states: Vec<Map<String, Value>> = indexed
            .spec
            .steps
            .iter()
            .map(|s| {
                let mut m = Map::new();
                m.insert("id".to_string(), Value::String(s.id.clone()));
                m.insert("label".to_string(), Value::String(s.label.clone()));
                m.insert("phase".to_string(), Value::String("idle".to_string()));
                m
            })
            .collect();

        let mut ctx = NodeContext {
            shared: shared.clone(),
            indexed: &indexed,
            frame: frame.clone(),
            active_exec,
            activation_id: activation_id.clone(),
            step_states,
            active_step: -1,
            complete_steps: 0,
            visit,
        };
        ctx.emit_progress("running");

        let outcome = executor.run(&mut ctx).await;
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;

        match outcome {
            Ok(res) => {
                let previews: Map<String, Value> = res
                    .outputs
                    .iter()
                    .map(|(k, v)| (k.clone(), Value::String(preview_value(v))))
                    .collect();
                let mut state = json!({
                    "phase": "completed",
                    "active": ctx.active_step,
                    "complete": ctx.complete_steps,
                    "visit": ctx.visit,
                    "steps": ctx.step_states,
                    "elapsed": elapsed_ms,
                });
                if !previews.is_empty() {
                    state["outputs"] = Value::Object(previews);
                }
                if !res.outputs.is_empty() {
                    state["replaySnapshot"] = json!({
                        "nodeId": node_id,
                        "outputValues": res.outputs,
                        "outputNext": res.next,
                    });
                }
                shared.emit_node_state(&node_id, &activation_id, &loop_path, state);
                Ok(res)
            }
            Err(err) => {
                let phase = match &err {
                    ExecError::LoopBreak => "completed",
                    ExecError::Cancelled => "stopped",
                    ExecError::Runtime(_) => "failed",
                };
                if phase == "failed" {
                    shared.failures.lock().unwrap().push(json!({
                        "nodeId": node_id,
                        "activationId": activation_id,
                        "message": err.message(),
                    }));
                }
                let mut state = json!({
                    "phase": phase,
                    "active": ctx.active_step,
                    "complete": ctx.complete_steps,
                    "visit": ctx.visit,
                    "steps": ctx.step_states,
                    "elapsed": elapsed_ms,
                });
                if phase == "failed" {
                    state["error"] = Value::String(err.message());
                }
                shared.emit_node_state(&node_id, &activation_id, &loop_path, state);
                Err(err)
            }
        }
    })
}

fn follow_exit(
    shared: Arc<SharedRunState>,
    from_node_id: String,
    exit_pin: String,
    frame: Arc<Mutex<ScopeData>>,
    active: HashSet<String>,
) -> Pin<Box<dyn Future<Output = Result<(), ExecError>> + Send>> {
    Box::pin(async move {
        shared.cancel.check()?;
        let key = ref_key(&from_node_id, &exit_pin);
        let targets = shared
            .compiled
            .output_edges
            .get(&key)
            .cloned()
            .unwrap_or_default();
        let loop_path = frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        for target in targets {
            shared.emit_edge(
                "exec",
                &PinRef {
                    node_id: from_node_id.clone(),
                    pin_id: exit_pin.clone(),
                },
                &target,
                None,
                &loop_path,
            );
            execute_node(shared.clone(), target.node_id, frame.clone(), active.clone()).await?;
        }
        Ok(())
    })
}

fn execute_node(
    shared: Arc<SharedRunState>,
    node_id: String,
    frame: Arc<Mutex<ScopeData>>,
    active: HashSet<String>,
) -> Pin<Box<dyn Future<Output = Result<(), ExecError>> + Send>> {
    Box::pin(async move {
        shared.cancel.check()?;
        let step_num = shared.steps_counter.fetch_add(1, Ordering::SeqCst) + 1;
        if active.contains(&node_id) || step_num > MAX_EXEC_STEPS {
            return Err(ExecError::Runtime(
                "检测到执行线循环或超过本次执行步数上限".to_string(),
            ));
        }
        let mut current = active;
        current.insert(node_id.clone());

        let indexed = shared
            .compiled
            .nodes
            .get(&node_id)
            .ok_or_else(|| ExecError::Runtime(format!("找不到节点：{}", node_id)))?
            .clone();

        // Breakpoint / Step-Over pre-execution suspension
        let is_bp = indexed.node.breakpoint == Some(true);
        let is_step = shared.step_pause_pending.swap(false, Ordering::SeqCst);
        if !indexed.spec.entry && (is_bp || is_step) {
            if let Some(handler) = shared.pause_handler.clone() {
                let pre_act = Uuid::new_v4().to_string();
                let label = indexed
                    .node
                    .name
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(&indexed.spec.label)
                    .to_string();
                let lp = frame
                    .lock()
                    .map(|g| g.loop_path.clone())
                    .unwrap_or_default();
                let req = PauseRequest {
                    pause_id: Uuid::new_v4().to_string(),
                    run_id: shared.run_id.clone(),
                    node_id: node_id.clone(),
                    node_label: label.clone(),
                    activation_id: pre_act.clone(),
                    loop_path: lp.clone(),
                    reason: if is_bp { "breakpoint" } else { "step" }.to_string(),
                    title: format!("{} · {}", if is_bp { "节点断点" } else { "单步中断" }, label),
                    note: format!("执行即将进入「{}」，请确认后恢复执行。", label),
                    data: Value::Null,
                    data_type: None,
                    data_preview: String::new(),
                    editable: false,
                    has_reject_branch: false,
                    subgraph_id: shared.subgraph_id.clone(),
                };
                let mut paused_evt = serde_json::to_value(&req)
                    .ok()
                    .and_then(|v| v.as_object().cloned())
                    .unwrap_or_default();
                paused_evt.insert("type".to_string(), Value::String("paused".to_string()));
                shared.emit(paused_evt);
                let decision = tokio::select! {
                    res = handler(req.clone()) => res.map_err(ExecError::Runtime)?,
                    _ = shared.cancel.cancelled() => return Err(ExecError::Cancelled),
                };
                if decision.step_over {
                    shared.step_pause_pending.store(true, Ordering::SeqCst);
                }
                let mut resumed_evt = Map::new();
                resumed_evt.insert("type".to_string(), Value::String("resumed".to_string()));
                resumed_evt.insert("pauseId".to_string(), Value::String(req.pause_id));
                resumed_evt.insert("nodeId".to_string(), Value::String(node_id.clone()));
                resumed_evt.insert("activationId".to_string(), Value::String(pre_act));
                resumed_evt.insert("action".to_string(), Value::String("resume".to_string()));
                shared.emit(resumed_evt);
            }
        }

        let res = match activate_node(
            shared.clone(),
            node_id.clone(),
            frame.clone(),
            HashSet::new(),
            current.clone(),
        )
        .await
        {
            Ok(outcome) => outcome,
            Err(ExecError::Runtime(msg)) => {
                let has_failed = shared
                    .compiled
                    .output_edges
                    .get(&ref_key(&node_id, "failed"))
                    .map(|v| !v.is_empty())
                    .unwrap_or(false);
                if !has_failed {
                    return Err(ExecError::Runtime(msg));
                }
                shared.emit_log(
                    Some(&node_id),
                    None,
                    "error",
                    &format!("{}。转入失败分支", msg),
                );
                let mut outputs = Map::new();
                if indexed
                    .ports
                    .outputs
                    .iter()
                    .any(|p| p.id == "error" && p.port_type == "Text")
                {
                    outputs.insert("error".to_string(), Value::String(msg.clone()));
                }
                if let Ok(mut g) = frame.lock() {
                    g.caught_error = msg;
                }
                NodeOutcome {
                    outputs,
                    next: Some("failed".to_string()),
                }
            }
            Err(other) => return Err(other),
        };

        {
            let mut g = frame.lock().unwrap();
            g.outputs.insert(node_id.clone(), res.outputs);
            g.pure_cache.clear();
        }

        if let Some(next_pin) = res.next {
            follow_exit(shared, node_id, next_pin, frame, current).await?;
        }
        Ok(())
    })
}

pub async fn run_blueprint(
    doc: &BlueprintDoc,
    registry: Arc<CoreRegistry>,
    options: RunOptions,
) -> Result<RunResult, ExecError> {
    let compiled = compile_document(
        doc,
        &registry.specs,
        CompileOptions {
            allow_missing_plugins: false,
            active_subgraph: None,
        },
    )
    .map_err(ExecError::Runtime)?;

    let entry_id = resolve_entry_node(&compiled, false, options.trigger_node_id.as_deref())
        .map_err(ExecError::Runtime)?
        .node
        .id
        .clone();

    let mut vars = HashMap::new();
    for (id, v) in &compiled.variables {
        vars.insert(id.clone(), v.default_value.clone());
    }

    let shared = Arc::new(SharedRunState {
        run_id: options.run_id.clone(),
        depth: 0,
        subgraph_id: None,
        root_doc: compiled.doc.clone(),
        compiled,
        registry,
        workspace: options.workspace,
        imported_files: options.imported_files,
        demo: options.demo,
        trigger_payload: options.trigger_payload,
        exec_env_allowlist: options.exec_env_allowlist,
        ai_providers: options.ai_providers,
        pinned_outputs: options.pinned_outputs,
        workflow_inputs: options.workflow_inputs,
        workflow_outputs: Mutex::new(Map::new()),
        subgraph_inputs: Map::new(),
        subgraph_outputs: Mutex::new(Map::new()),
        variables: Mutex::new(vars),
        var_revision: AtomicU64::new(0),
        sequence: AtomicU64::new(0),
        steps_counter: AtomicUsize::new(0),
        step_pause_pending: AtomicBool::new(false),
        visits: Mutex::new(HashMap::new()),
        failures: Mutex::new(Vec::new()),
        cancel: options.cancel,
        on_event: options.on_event,
        pause_handler: options.pause_handler,
    });

    let root = ScopeData::root();
    execute_node(shared.clone(), entry_id, root, HashSet::new()).await?;

    let failures = shared.failures.lock().unwrap().clone();
    let workflow_outputs = shared.workflow_outputs.lock().unwrap().clone();
    Ok(RunResult {
        run_id: options.run_id,
        failures,
        workflow_outputs,
    })
}
