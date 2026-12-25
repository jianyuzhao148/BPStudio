use super::NodeContext;
use crate::external::CallChain;
use crate::types::{BlueprintDoc, NodeSpec};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;
use uuid::Uuid;

pub const MAX_TRACE_EVENTS: usize = 200;
pub const MAX_TRACE_TEXT: usize = 16_384;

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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PauseRequest {
    /// Set only by explicit workflow reviews, never by command/security checks.
    #[serde(skip)]
    pub allow_trigger_reply: bool,
    /// Set only by explicit `flow.pause` nodes (never by security/command/breakpoint checks).
    #[serde(skip)]
    pub is_workflow_pause: bool,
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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<Value>,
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
    #[serde(default)]
    pub answer: Option<String>,
    #[serde(default)]
    pub answers: Option<Value>,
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
    pub preview: Option<Value>,
}

impl NodeOutcome {
    pub fn action(outputs: Map<String, Value>, next: Option<&str>) -> Self {
        Self {
            outputs,
            next: next.map(|s| s.to_string()),
            preview: None,
        }
    }

    pub fn done(outputs: Map<String, Value>) -> Self {
        Self::action(outputs, Some("done"))
    }

    pub fn pure(outputs: Map<String, Value>) -> Self {
        Self {
            outputs,
            next: None,
            preview: None,
        }
    }

    pub fn with_preview(mut self, preview: Option<Value>) -> Self {
        self.preview = preview;
        self
    }
}

#[derive(Debug, Clone)]
pub struct ParallelOutcome {
    pub ok: bool,
    pub errors: Vec<(String, String)>,
    pub results: Vec<(String, Value)>,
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

pub(super) struct ScopeData {
    pub(super) parent: Option<Arc<Mutex<ScopeData>>>,
    pub(super) loop_path: Vec<Value>,
    pub(super) loop_state: Option<LoopStateBox>,
    pub(super) result_slot: Option<Arc<Mutex<Option<Value>>>>,
    pub(super) caught_error: String,
    pub(super) outputs: HashMap<String, Map<String, Value>>,
    pub(super) pure_cache: HashMap<String, (u64, Map<String, Value>)>,
}

impl ScopeData {
    pub(super) fn root() -> Arc<Mutex<Self>> {
        Arc::new(Mutex::new(Self {
            parent: None,
            loop_path: Vec::new(),
            loop_state: None,
            result_slot: None,
            caught_error: String::new(),
            outputs: HashMap::new(),
            pure_cache: HashMap::new(),
        }))
    }

    pub(super) fn child_with_result(
        parent: Arc<Mutex<Self>>,
        loop_path: Vec<Value>,
        loop_state: Option<LoopStateBox>,
        result_slot: Option<Arc<Mutex<Option<Value>>>>,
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
            result_slot,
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
    pub auth_mode: String, // "api-key" | "codex-cli" | "antigravity-cli" | "claude-cli" | "cli"
    #[serde(default)]
    pub cli_path: String,
    #[serde(default)]
    pub sandbox: String, // "read-only" | "workspace-write"
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillConfig {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub content: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub transport: String, // "http" | "stdio"
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub auth_token: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default, rename = "defaultToolsApprovalMode")]
    pub default_tools_approval_mode: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiAgentProfile {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub system_prompt: String,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub mcp_servers: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeRunOptions {
    pub node_id: String,
    #[serde(default)]
    pub mode: String, // "single" | "from"
    #[serde(default)]
    pub subgraph_id: Option<String>,
    #[serde(default)]
    pub snapshot: Option<Value>,
    #[serde(default)]
    pub only_indices: Option<Vec<usize>>,
}

/// Supplied by the host, sampled once per Agent turn. The first path is the caller.
pub type RecentBlueprintSource = Arc<dyn Fn() -> (Option<PathBuf>, Vec<PathBuf>) + Send + Sync>;

pub struct RunOptions {
    pub recent_blueprints: Option<RecentBlueprintSource>,
    pub run_id: String,
    pub workspace: Option<PathBuf>,
    pub imported_files: Vec<PathBuf>,
    pub demo: bool,
    pub trigger_node_id: Option<String>,
    pub trigger_payload: Option<Value>,
    pub entry_subgraph: Option<String>,
    pub node_run: Option<NodeRunOptions>,
    pub pinned_outputs: HashMap<String, Value>,
    pub workflow_inputs: Map<String, Value>,
    pub exec_env_allowlist: Vec<String>,
    pub ai_providers: HashMap<String, AiProviderConfig>,
    pub ai_agents: HashMap<String, AiAgentProfile>,
    pub ai_skills: HashMap<String, SkillConfig>,
    pub ai_mcp_servers: HashMap<String, McpServerConfig>,
    pub call_id: Option<String>,
    pub depth: usize,
    pub active_blueprints: HashSet<PathBuf>,
    pub cancel: CancelToken,
    pub on_event: EventSink,
    pub pause_handler: Option<PauseHandler>,
}

impl RunOptions {
    /// Seed cycle detection with the actual caller, without consuming a call level.
    pub fn for_file(file: Option<&std::path::Path>) -> Self {
        Self {
            active_blueprints: CallChain::root(file).active,
            ..Self::default()
        }
    }
}

impl Default for RunOptions {
    fn default() -> Self {
        Self {
            recent_blueprints: None,
            run_id: Uuid::new_v4().to_string(),
            workspace: None,
            imported_files: Vec::new(),
            demo: false,
            trigger_node_id: None,
            trigger_payload: None,
            entry_subgraph: None,
            node_run: None,
            pinned_outputs: HashMap::new(),
            workflow_inputs: Map::new(),
            exec_env_allowlist: Vec::new(),
            ai_providers: HashMap::new(),
            ai_agents: HashMap::new(),
            ai_skills: HashMap::new(),
            ai_mcp_servers: HashMap::new(),
            call_id: None,
            depth: 0,
            active_blueprints: HashSet::new(),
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


/// Host-supplied execution service. Providers may be headless or desktop-backed.
pub type ExecutionService = Arc<
    dyn Fn(Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> + Send + Sync,
>;

#[derive(Clone)]
pub struct CoreRegistry {
    pub services: HashMap<String, ExecutionService>,
    pub specs: HashMap<String, NodeSpec>,
    pub executors: HashMap<String, Arc<dyn NodeExecutor>>,
    pub custom_types: HashSet<String>,
}

impl CoreRegistry {
    pub fn new() -> Self {
        Self {
            services: HashMap::new(),
            specs: HashMap::new(),
            executors: HashMap::new(),
            custom_types: HashSet::new(),
        }
    }

    pub fn register(&mut self, spec: NodeSpec, executor: Arc<dyn NodeExecutor>) {
        let id = spec.id.clone();
        self.specs.insert(id.clone(), spec);
        self.executors.insert(id, executor);
    }

    pub fn register_type(&mut self, id: impl Into<String>) {
        let tid = id.into();
        if !tid.trim().is_empty() {
            self.custom_types.insert(tid);
        }
    }

    /// Returns true if every node in the document (including subgraphs) has a native Rust executor.
    pub fn can_execute_natively(&self, doc: &BlueprintDoc) -> bool {
        let check = |nodes: &[crate::types::NodeInstance]| {
            nodes.iter().all(|n| self.executors.contains_key(&n.type_id))
        };
        check(&doc.nodes) && doc.subgraphs.iter().all(|sg| check(&sg.nodes))
    }

    /// Hydrates `NodeSpec` metadata (`audit`, `audit.byConfig`, `fields` required rules, `defaults`,
    /// `width`, `style`, `color`) from a canonical catalog JSON so Rust diagnostics & previews stay
    /// 100% aligned with the single-source built-in catalog without drift.
    pub fn hydrate_metadata_from_catalog(&mut self, catalog: &Value) {
        if let Some(types) = catalog.get("types").and_then(|v| v.as_array()) {
            for t in types {
                if let Some(tid) = t.get("id").and_then(|v| v.as_str()) {
                    if !crate::ports::has_builtin_type(tid) {
                        self.register_type(tid);
                    }
                }
            }
        }
        let Some(reg_map) = catalog.get("registry").and_then(|v| v.as_object()) else {
            return;
        };
        for (id, entry) in reg_map {
            let Some(spec) = self.specs.get_mut(id) else {
                continue;
            };
            let Some(obj) = entry.as_object() else {
                continue;
            };
            if let Some(w) = obj.get("width").and_then(|v| v.as_f64()) {
                spec.width = Some(w);
            }
            if let Some(s) = obj.get("style").and_then(|v| v.as_str()) {
                spec.style = Some(s.to_string());
            }
            if let Some(c) = obj.get("color").and_then(|v| v.as_str()) {
                if !c.is_empty() {
                    spec.color = Some(c.to_string());
                }
            }
            if let Some(di) = obj.get("dynamicInputs").and_then(|v| v.as_bool()) {
                spec.dynamic_inputs = di;
            }
            if let Some(do_flag) = obj.get("dynamicOutputs").and_then(|v| v.as_bool()) {
                spec.dynamic_outputs = do_flag;
            }
            if let Some(audit) = obj.get("audit").and_then(|v| v.as_object()) {
                if let Some(t) = audit.get("tier").and_then(|v| v.as_str()) {
                    spec.audit_tier = Some(t.to_string());
                }
                if let Some(l) = audit.get("label").and_then(|v| v.as_str()) {
                    spec.audit_label = Some(l.to_string());
                }
                if let Some(by_cfg) = audit.get("byConfig").and_then(|v| v.as_object()) {
                    if let Some(field_name) = by_cfg.get("field").and_then(|v| v.as_str()) {
                        let mut map = HashMap::new();
                        if let Some(m) = by_cfg.get("map").and_then(|v| v.as_object()) {
                            for (k, v) in m {
                                if let Some(ov) = v.as_object() {
                                    map.insert(
                                        k.clone(),
                                        crate::types::AuditOverrideSpec {
                                            tier: ov
                                                .get("tier")
                                                .and_then(|x| x.as_str())
                                                .map(|s| s.to_string()),
                                            label: ov
                                                .get("label")
                                                .and_then(|x| x.as_str())
                                                .map(|s| s.to_string()),
                                        },
                                    );
                                }
                            }
                        }
                        spec.audit_by_config = Some(crate::types::AuditByConfigSpec {
                            field: field_name.to_string(),
                            map,
                        });
                    }
                }
            }
            if let Some(defs) = obj.get("defaults").and_then(|v| v.as_object()) {
                for (k, v) in defs {
                    spec.defaults.entry(k.clone()).or_insert_with(|| v.clone());
                }
            }
            if let Some(fields_arr) = obj.get("fields").and_then(|v| v.as_array()) {
                let mut parsed_fields = Vec::new();
                for f in fields_arr {
                    let Some(fo) = f.as_object() else { continue };
                    let Some(fid) = fo.get("id").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let flabel = fo
                        .get("label")
                        .and_then(|v| v.as_str())
                        .unwrap_or(fid)
                        .to_string();
                    let req = match fo.get("required") {
                        Some(Value::String(msg)) => Some(crate::types::FieldRequiredSpec {
                            severity: None,
                            code: None,
                            message: Some(msg.clone()),
                            allow_wire: true,
                        }),
                        Some(Value::Bool(true)) => Some(crate::types::FieldRequiredSpec {
                            severity: None,
                            code: None,
                            message: None,
                            allow_wire: true,
                        }),
                        Some(Value::Object(ro)) => Some(crate::types::FieldRequiredSpec {
                            severity: ro
                                .get("severity")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string()),
                            code: ro
                                .get("code")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string()),
                            message: ro
                                .get("message")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string()),
                            allow_wire: ro
                                .get("allowWire")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(true),
                        }),
                        _ => None,
                    };
                    let (when_key, when_values) = match fo.get("when").and_then(|v| v.as_array()) {
                        Some(arr) if arr.len() >= 2 => {
                            let wk = arr[0].as_str().map(|s| s.to_string());
                            let wv = if let Some(list) = arr[1].as_array() {
                                list.clone()
                            } else {
                                vec![arr[1].clone()]
                            };
                            (wk, wv)
                        }
                        _ => (None, Vec::new()),
                    };
                    parsed_fields.push(crate::types::FieldSpec {
                        id: fid.to_string(),
                        label: flabel,
                        required: req,
                        when_key,
                        when_values,
                    });
                }
                if !parsed_fields.is_empty() {
                    spec.fields = parsed_fields;
                }
            }
            if let Some(script) = obj.get("script").and_then(|v| v.as_object()) {
                if let Some(a) = script.get("alias").and_then(|v| v.as_str()) {
                    spec.script_alias = Some(a.to_string());
                }
                if let Some(arr) = script.get("aliases").and_then(|v| v.as_array()) {
                    spec.script_aliases = arr
                        .iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect();
                }
                if let Some(d) = script.get("defaultOutput").and_then(|v| v.as_str()) {
                    spec.script_default_output = Some(d.to_string());
                }
                if let Some(pa) = script.get("paramAliases").and_then(|v| v.as_object()) {
                    spec.script_param_aliases = pa
                        .iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                        .collect();
                }
            }
            match obj.get("trigger") {
                Some(Value::Object(t)) => {
                    spec.trigger = true;
                    if let Some(k) = t.get("kind").and_then(|v| v.as_str()) {
                        spec.trigger_kind = Some(k.to_string());
                    }
                }
                Some(Value::Bool(b)) => spec.trigger = *b,
                _ => {}
            }
            if obj.get("entry").and_then(|v| v.as_bool()) == Some(true) {
                spec.entry = true;
            }
            if let Some(fi) = obj.get("fileImport").filter(|v| v.is_object()) {
                spec.file_import = Some(fi.clone());
            }
            if let Some(pid) = obj.get("pluginId").and_then(|v| v.as_str()) {
                spec.plugin_id = Some(pid.to_string());
            }
            if let Some(sf) = obj.pointer_field_summary() {
                spec.summary_field = Some(sf);
            }
            if let Some(g) = obj.get("glyph").and_then(|v| v.as_str()) {
                spec.glyph = Some(g.to_string());
            }
            if spec.steps.is_empty() {
                if let Some(arr) = obj.get("steps").and_then(|v| v.as_array()) {
                    spec.steps = arr
                        .iter()
                        .filter_map(|s| {
                            let id = s.get("id")?.as_str()?;
                            let label = s.get("label").and_then(|v| v.as_str()).unwrap_or(id);
                            Some(crate::types::StepSpec::new(id, label))
                        })
                        .collect();
                }
            }
        }
    }

    /// Resolves a `bp.<method>` script alias declared by any registered node (builtin or external plugin).
    pub fn resolve_script_alias(&self, method: &str) -> Option<String> {
        resolve_alias_in_specs(&self.specs, method)
    }
}

/// Looks up a node type whose `script.alias` / `script.aliases` declares `method`.
pub fn resolve_alias_in_specs(
    specs: &HashMap<String, crate::types::NodeSpec>,
    method: &str,
) -> Option<String> {
    let mut hits: Vec<&String> = specs
        .iter()
        .filter(|(_, s)| {
            s.script_alias.as_deref() == Some(method) || s.script_aliases.iter().any(|a| a == method)
        })
        .map(|(id, _)| id)
        .collect();
    hits.sort();
    hits.first().map(|s| s.to_string())
}

trait SummaryFieldExt {
    fn pointer_field_summary(&self) -> Option<String>;
}

impl SummaryFieldExt for Map<String, Value> {
    fn pointer_field_summary(&self) -> Option<String> {
        self.get("summary")
            .and_then(|v| v.get("field"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
    }
}

impl Default for CoreRegistry {
    fn default() -> Self {
        Self::new()
    }
}

