use crate::compiler::{compile_document, resolve_entry_node, CompileOptions, CompiledDocument, IndexedNode};
use crate::external::CallChain;
use crate::security::resolve_workspace_io_path;
use crate::storage::atomic_write_string;
use crate::types::{ref_key, BlueprintDoc, NodeMode, NodeSpec, PinRef, SubgraphDef};
use crate::workspace_diff::{
    capture_workspace_snapshot, diff_workspace_snapshot, workspace_diff_to_trace_data,
    WorkspaceSnapshot,
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::Notify;
use uuid::Uuid;

const MAX_EXEC_STEPS: usize = 10_000;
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
    pub auth_mode: String, // "api-key" | "codex-cli" | "antigravity-cli" | "cli"
    #[serde(default)]
    pub cli_path: String,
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

mod preflight;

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

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn trim_trace_text(raw: &str, limit: usize) -> (String, bool, usize) {
    let total = raw.chars().count();
    if total <= limit {
        return (raw.to_string(), false, total);
    }
    let head: String = raw.chars().take(limit).collect();
    (
        format!("{}\n… [已截断，共 {} 字符]", head, total),
        true,
        total,
    )
}

pub fn sanitize_trace_data(value: &Value, depth: usize) -> Value {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
        Value::String(s) => Value::String(trim_trace_text(s, MAX_TRACE_TEXT).0),
        _ if depth >= 5 => {
            let s = serde_json::to_string(value).unwrap_or_default();
            Value::String(trim_trace_text(&s, 256).0)
        }
        Value::Array(arr) => {
            let cap = 60;
            let mut out: Vec<Value> = arr
                .iter()
                .take(cap)
                .map(|item| sanitize_trace_data(item, depth + 1))
                .collect();
            if arr.len() > cap {
                out.push(Value::String(format!("… 共 {} 项", arr.len())));
            }
            Value::Array(out)
        }
        Value::Object(map) => {
            let cap = 50;
            let mut out = Map::new();
            for (k, v) in map.iter().take(cap) {
                out.insert(k.clone(), sanitize_trace_data(v, depth + 1));
            }
            if map.len() > cap {
                out.insert(
                    "…".to_string(),
                    Value::String(format!("省略其余 {} 个字段", map.len() - cap)),
                );
            }
            Value::Object(out)
        }
    }
}

pub fn format_output_detail(value: &Value) -> Value {
    match value {
        Value::String(s) => {
            let (text, truncated, total_length) = trim_trace_text(s, MAX_TRACE_TEXT);
            json!({
                "kind": "text",
                "text": text,
                "truncated": truncated,
                "totalLength": total_length,
            })
        }
        _ => {
            let raw = serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string());
            let (text, truncated, total_length) = trim_trace_text(&raw, MAX_TRACE_TEXT);
            json!({
                "kind": "json",
                "text": text,
                "truncated": truncated,
                "totalLength": total_length,
            })
        }
    }
}

fn collect_preview_images(outputs: &Map<String, Value>) -> Vec<String> {
    let mut imgs = Vec::new();
    let mut seen = HashSet::new();
    for val in outputs.values() {
        let items: Vec<&Value> = match val {
            Value::Array(arr) => arr.iter().take(3).collect(),
            other => vec![other],
        };
        for item in items {
            if imgs.len() >= 3 {
                return imgs;
            }
            if item.get("kind").and_then(|v| v.as_str()) == Some("image") {
                if let Some(p) = item.get("path").and_then(|v| v.as_str()) {
                    if !p.is_empty() && seen.insert(p.to_string()) {
                        imgs.push(p.to_string());
                    }
                }
            }
        }
    }
    imgs
}

pub fn sanitize_output_preview(raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let kind = obj.get("kind").and_then(|v| v.as_str())?;
    let title: String = obj
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(80)
        .collect();
    match kind {
        "sandbox-html" => {
            let html = obj.get("html").and_then(|v| v.as_str()).unwrap_or("");
            if html.is_empty() || html.len() > 128 * 1024 {
                return None;
            }
            let height = obj
                .get("height")
                .and_then(|v| v.as_f64())
                .map(|h| (h.round() as i64).clamp(60, 520))
                .unwrap_or(160);
            Some(json!({
                "kind": "sandbox-html",
                "title": title,
                "html": html,
                "height": height,
            }))
        }
        "kv" => {
            let arr = obj.get("items").and_then(|v| v.as_array())?;
            let items: Vec<Value> = arr
                .iter()
                .take(24)
                .filter_map(|item| {
                    let m = item.as_object()?;
                    let lbl = m.get("label")?;
                    let lbl_s: String = match lbl {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    }
                    .chars()
                    .take(60)
                    .collect();
                    let val_s: String = match m.get("value") {
                        None | Some(Value::Null) => String::new(),
                        Some(Value::String(s)) => s.clone(),
                        Some(other) => other.to_string(),
                    }
                    .chars()
                    .take(240)
                    .collect();
                    Some(json!({ "label": lbl_s, "value": val_s }))
                })
                .collect();
            if items.is_empty() {
                return None;
            }
            Some(json!({ "kind": "kv", "title": title, "items": items }))
        }
        "table" => {
            let cols: Vec<String> = obj
                .get("columns")
                .and_then(|v| v.as_array())?
                .iter()
                .take(12)
                .map(|c| match c {
                    Value::String(s) => s.chars().take(40).collect(),
                    other => other.to_string().chars().take(40).collect(),
                })
                .collect();
            if cols.is_empty() {
                return None;
            }
            let raw_rows = obj.get("rows").and_then(|v| v.as_array())?;
            let rows: Vec<Value> = raw_rows
                .iter()
                .take(40)
                .map(|row| {
                    let cells: Vec<Value> = if let Some(arr) = row.as_array() {
                        arr.iter()
                            .take(cols.len())
                            .map(|cell| {
                                let s = match cell {
                                    Value::Null => String::new(),
                                    Value::String(st) => st.clone(),
                                    other => other.to_string(),
                                };
                                Value::String(s.chars().take(120).collect())
                            })
                            .collect()
                    } else if let Some(rmap) = row.as_object() {
                        cols.iter()
                            .map(|col| {
                                let s = match rmap.get(col) {
                                    None | Some(Value::Null) => String::new(),
                                    Some(Value::String(st)) => st.clone(),
                                    Some(other) => other.to_string(),
                                };
                                Value::String(s.chars().take(120).collect())
                            })
                            .collect()
                    } else {
                        Vec::new()
                    };
                    Value::Array(cells)
                })
                .collect();
            Some(json!({ "kind": "table", "title": title, "columns": cols, "rows": rows }))
        }
        kind if crate::types::is_valid_id(kind) => Some(sanitize_trace_data(raw, 0)),
        _ => None,
    }
}

struct SharedRunState {
    recent_blueprints: Option<RecentBlueprintSource>,
    run_id: String,
    calls: CallChain,
    subgraph_depth: usize,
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
    ai_agents: HashMap<String, AiAgentProfile>,
    ai_skills: HashMap<String, SkillConfig>,
    ai_mcp_servers: HashMap<String, McpServerConfig>,
    call_id: Option<String>,
    replay_target_id: Option<String>,
    replay_inputs: HashMap<String, Vec<Value>>,
    replay_filter: Option<HashSet<usize>>,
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
        if let Some(ref cid) = self.call_id {
            payload
                .entry("callId".to_string())
                .or_insert_with(|| Value::String(cid.clone()));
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

    fn emit_node_trace(
        &self,
        node_id: &str,
        activation_id: &str,
        loop_path: &[Value],
        entry: Value,
    ) {
        let mut m = Map::new();
        m.insert("type".to_string(), Value::String("node-trace".to_string()));
        m.insert("nodeId".to_string(), Value::String(node_id.to_string()));
        m.insert(
            "activationId".to_string(),
            Value::String(activation_id.to_string()),
        );
        m.insert("loopPath".to_string(), Value::Array(loop_path.to_vec()));
        m.insert("entry".to_string(), entry);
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
        let entry = self.pin_for(self.subgraph_id.as_deref(), indexed)?;
        let outputs = entry.get("outputs")?.as_object()?.clone();
        let next = entry.get("next").and_then(Value::as_str).map(str::to_owned);
        Some((outputs, next))
    }

    fn pin_for(&self, scope: Option<&str>, indexed: &IndexedNode) -> Option<&Map<String, Value>> {
        if indexed.spec.entry
            || indexed.spec.mode == NodeMode::Control
            || indexed.spec.subgraph_role.is_some()
        {
            return None;
        }
        let scope_key = match scope {
            Some(sg) => format!("{}\0{}", sg, indexed.node.id),
            None => indexed.node.id.clone(),
        };
        let entry = self.pinned_outputs.get(&scope_key)?.as_object()?;
        if entry.get("typeId").and_then(|v| v.as_str()) != Some(indexed.node.type_id.as_str()) {
            return None;
        }
        entry.get("outputs")?.as_object()?;
        Some(entry)
    }
}

pub struct NodeContext<'a> {
    shared: Arc<SharedRunState>,
    pub indexed: &'a IndexedNode,
    frame: Arc<Mutex<ScopeData>>,
    pure_stack: HashSet<String>,
    active_exec: HashSet<String>,
    pub activation_id: String,
    started: Instant,
    trace_seq: AtomicUsize,
    captured_inputs: Mutex<HashMap<String, Vec<Value>>>,
    pub(crate) blueprint_targets: Vec<(PathBuf, BlueprintDoc)>,
    pub(crate) review_submitted: bool,
    pub(crate) result_image: Option<Value>,
    batch_failures: Mutex<Option<Vec<usize>>>,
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

    pub fn ai_agent(&self, id: &str) -> Option<&AiAgentProfile> {
        self.shared.ai_agents.get(id)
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

    pub fn trace(
        &self,
        kind: &str,
        title: &str,
        status: Option<&str>,
        summary: Option<&str>,
        detail: Option<&str>,
        data: Option<Value>,
    ) {
        self.trace_with_turn(kind, title, status, None, summary, detail, data);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn trace_with_turn(
        &self,
        kind: &str,
        title: &str,
        status: Option<&str>,
        turn: Option<u64>,
        summary: Option<&str>,
        detail: Option<&str>,
        data: Option<Value>,
    ) {
        let prev = self.trace_seq.load(Ordering::SeqCst);
        if prev >= MAX_TRACE_EVENTS {
            return;
        }
        let seq = self.trace_seq.fetch_add(1, Ordering::SeqCst) + 1;
        if seq > MAX_TRACE_EVENTS {
            return;
        }
        let norm_kind = match kind {
            "input" | "turn" | "reasoning" | "tool" | "message" | "file" | "output" | "error"
            | "info" => kind,
            _ => "info",
        };
        let mut entry = Map::new();
        entry.insert(
            "id".to_string(),
            Value::String(format!("{}-t{}", self.activation_id, seq)),
        );
        entry.insert("seq".to_string(), json!(seq));
        entry.insert("ts".to_string(), json!(now_epoch_ms()));
        entry.insert(
            "elapsedMs".to_string(),
            json!(self.started.elapsed().as_millis() as u64),
        );
        entry.insert("kind".to_string(), Value::String(norm_kind.to_string()));
        let clipped_title: String = title.chars().take(160).collect();
        entry.insert("title".to_string(), Value::String(clipped_title));
        if let Some(st) = status {
            if matches!(st, "running" | "completed" | "failed") {
                entry.insert("status".to_string(), Value::String(st.to_string()));
            }
        }
        if let Some(t) = turn {
            entry.insert("turn".to_string(), json!(t));
        }
        if let Some(sum) = summary {
            if !sum.is_empty() {
                let clipped_sum: String = sum.chars().take(320).collect();
                entry.insert("summary".to_string(), Value::String(clipped_sum));
            }
        }
        if let Some(det) = detail {
            if !det.is_empty() {
                let (trimmed, _, _) = trim_trace_text(det, MAX_TRACE_TEXT);
                entry.insert("detail".to_string(), Value::String(trimmed));
            }
        }
        if let Some(d) = data {
            entry.insert("data".to_string(), sanitize_trace_data(&d, 0));
        }
        let loop_path = self
            .frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        self.shared.emit_node_trace(
            &self.indexed.node.id,
            &self.activation_id,
            &loop_path,
            Value::Object(entry),
        );
    }

    pub fn trace_count(&self) -> usize {
        self.trace_seq.load(Ordering::SeqCst).min(MAX_TRACE_EVENTS)
    }

    pub fn replay_filter(&self) -> Option<HashSet<usize>> {
        if self.shared.replay_target_id.as_deref() == Some(self.indexed.node.id.as_str()) {
            self.shared.replay_filter.clone()
        } else {
            None
        }
    }

    pub fn set_batch_failures(&self, failed_indices: Vec<usize>) {
        if let Ok(mut g) = self.batch_failures.lock() {
            if failed_indices.is_empty() {
                *g = None;
            } else {
                *g = Some(failed_indices);
            }
        }
    }

    pub fn report_step(&mut self, detail: String) {
        if self.active_step >= 0 {
            let idx = self.active_step as usize;
            if let Some(st) = self.step_states.get_mut(idx) {
                st.insert("detail".to_string(), Value::String(detail));
                self.emit_progress("running");
            }
        }
    }

    pub async fn run_foreach_batch(
        &mut self,
        exit_pin: &str,
        work_items: Vec<(usize, Value)>,
        concurrency: usize,
        continue_on_error: bool,
        state_box: LoopStateBox,
        is_filtered: bool,
    ) -> Result<Vec<(usize, Value, String)>, ExecError> {
        self.shared.cancel.check()?;
        let total = work_items.len();
        if total == 0 {
            self.report_step("无需处理的项目".to_string());
            return Ok(Vec::new());
        }
        let workers = concurrency.clamp(1, 16).min(total);
        let work = Arc::new(work_items);
        let cursor = Arc::new(AtomicUsize::new(0));
        let finished = Arc::new(AtomicUsize::new(0));
        let broke = Arc::new(AtomicBool::new(false));
        let batch_cancel = CancelToken::new();
        let fatal_error: Arc<Mutex<Option<ExecError>>> = Arc::new(Mutex::new(None));
        let failures: Arc<Mutex<Vec<(usize, Value, String)>>> = Arc::new(Mutex::new(Vec::new()));

        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            let shared = self.shared.clone();
            let frame = self.frame.clone();
            let active_exec = self.active_exec.clone();
            let node_id = self.indexed.node.id.clone();
            let activation_id = self.activation_id.clone();
            let exit_pin_s = exit_pin.to_string();
            let work_c = work.clone();
            let cursor_c = cursor.clone();
            let finished_c = finished.clone();
            let broke_c = broke.clone();
            let batch_cancel_c = batch_cancel.clone();
            let fatal_c = fatal_error.clone();
            let failures_c = failures.clone();
            let state_c = state_box.clone();

            handles.push(tokio::spawn(async move {
                loop {
                    if shared.cancel.is_cancelled()
                        || batch_cancel_c.is_cancelled()
                        || broke_c.load(Ordering::SeqCst)
                    {
                        break;
                    }
                    let pos = cursor_c.fetch_add(1, Ordering::SeqCst);
                    if pos >= work_c.len() {
                        break;
                    }
                    let (idx, ref item) = work_c[pos];
                    let mut iter_out = Map::new();
                    iter_out.insert("item".to_string(), item.clone());
                    iter_out.insert("index".to_string(), json!(idx));
                    if state_c.tracks() {
                        iter_out.insert("state".to_string(), state_c.get());
                    }
                    let mut lp = frame
                        .lock()
                        .map(|g| g.loop_path.clone())
                        .unwrap_or_default();
                    lp.push(json!({ "nodeId": node_id, "index": idx }));
                    let child = ScopeData::child(frame.clone(), lp.clone(), Some(state_c.clone()));
                    child
                        .lock()
                        .unwrap()
                        .outputs
                        .insert(node_id.clone(), iter_out);

                    let res = tokio::select! {
                        r = follow_exit(
                            shared.clone(),
                            node_id.clone(),
                            exit_pin_s.clone(),
                            child,
                            active_exec.clone(),
                        ) => r,
                        _ = batch_cancel_c.cancelled() => Err(ExecError::Cancelled),
                    };
                    finished_c.fetch_add(1, Ordering::SeqCst);
                    match res {
                        Ok(()) => {}
                        Err(ExecError::LoopBreak) => {
                            broke_c.store(true, Ordering::SeqCst);
                            break;
                        }
                        Err(ExecError::Cancelled) => {
                            break;
                        }
                        Err(ExecError::Runtime(msg)) => {
                            if continue_on_error {
                                shared.emit_log(
                                    Some(&node_id),
                                    Some(&activation_id),
                                    "warn",
                                    &format!("ForEach 第 {} 项失败（已隔离继续）：{}", idx + 1, msg),
                                );
                                shared.emit_node_trace(
                                    &node_id,
                                    &activation_id,
                                    &lp,
                                    json!({
                                        "id": format!("{}-err-{}", activation_id, idx),
                                        "seq": idx + 1,
                                        "ts": now_epoch_ms(),
                                        "elapsedMs": 0,
                                        "kind": "error",
                                        "status": "failed",
                                        "title": format!("第 {} 项失败", idx + 1),
                                        "summary": msg.chars().take(120).collect::<String>(),
                                        "detail": trim_trace_text(&msg, MAX_TRACE_TEXT).0,
                                        "data": { "index": idx },
                                    }),
                                );
                                if let Ok(mut fg) = failures_c.lock() {
                                    fg.push((idx, item.clone(), msg));
                                }
                            } else {
                                if let Ok(mut fe) = fatal_c.lock() {
                                    if fe.is_none() {
                                        *fe = Some(ExecError::Runtime(msg));
                                    }
                                }
                                batch_cancel_c.cancel();
                                break;
                            }
                        }
                    }
                }
            }));
        }

        for h in handles {
            let _ = h.await;
        }
        self.shared.cancel.check()?;
        if let Ok(mut fe) = fatal_error.lock() {
            if let Some(err) = fe.take() {
                return Err(err);
            }
        }
        let mut out = failures
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        out.sort_by_key(|(idx, _, _)| *idx);
        let done_count = finished.load(Ordering::SeqCst);
        let mut msg = format!(
            "{}{} / {} 项",
            if is_filtered { "仅重跑失败项 · " } else { "" },
            done_count,
            total
        );
        if workers > 1 {
            msg.push_str(&format!(" · {} 并发", workers));
        }
        if !out.is_empty() {
            msg.push_str(&format!(" · 失败 {}", out.len()));
        }
        self.report_step(msg);
        Ok(out)
    }

    pub fn snapshot_workspace(&self) -> Option<WorkspaceSnapshot> {
        self.snapshot_dir(self.shared.workspace.as_deref())
    }

    pub fn snapshot_dir(&self, dir: Option<&std::path::Path>) -> Option<WorkspaceSnapshot> {
        if self.shared.demo {
            return None;
        }
        let ws = dir?;
        Some(capture_workspace_snapshot(ws))
    }

    pub fn emit_workspace_diff(&self, before: Option<WorkspaceSnapshot>) {
        let Some(snap) = before else {
            return;
        };
        if let WorkspaceSnapshot::Skipped { reason } = &snap {
            self.trace(
                "info",
                "跳过工作区变更追踪",
                Some("completed"),
                Some(reason),
                None,
                None,
            );
            return;
        }
        let Some(diff) = diff_workspace_snapshot(&snap) else {
            return;
        };
        let title = format!("工作区文件变更 ({})", diff.changes.len());
        let detail_opt = if diff.diff_text.is_empty() {
            None
        } else {
            Some(diff.diff_text.as_str())
        };
        self.trace(
            "file",
            &title,
            Some("completed"),
            Some(&diff.summary),
            detail_opt,
            Some(workspace_diff_to_trace_data(&diff)),
        );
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

    pub fn ai_skills(&self) -> &HashMap<String, SkillConfig> {
        &self.shared.ai_skills
    }

    pub fn ai_mcp_servers(&self) -> &HashMap<String, McpServerConfig> {
        &self.shared.ai_mcp_servers
    }

    pub fn ai_providers_map(&self) -> &HashMap<String, AiProviderConfig> {
        &self.shared.ai_providers
    }

    pub fn ai_agents_map(&self) -> &HashMap<String, AiAgentProfile> {
        &self.shared.ai_agents
    }

    pub fn has_pause_handler(&self) -> bool {
        self.shared.pause_handler.is_some()
    }

    pub fn pause_handler(&self) -> Option<PauseHandler> {
        self.shared.pause_handler.clone()
    }

    pub fn registry_arc(&self) -> Arc<CoreRegistry> {
        self.shared.registry.clone()
    }

    pub fn on_event_sink(&self) -> EventSink {
        self.shared.on_event.clone()
    }

    pub fn emit_raw_event(&self, payload: Map<String, Value>) {
        self.shared.emit(payload);
    }

    pub fn run_id(&self) -> &str {
        &self.shared.run_id
    }

    pub(crate) fn recent_source(&self) -> Option<RecentBlueprintSource> {
        self.shared.recent_blueprints.clone()
    }

    pub fn depth(&self) -> usize {
        self.shared.calls.depth
    }

    pub(crate) fn call_chain(&self) -> &CallChain {
        &self.shared.calls
    }

    pub fn call_id(&self) -> Option<&str> {
        self.shared.call_id.as_deref()
    }

    pub fn subgraph_id(&self) -> Option<&str> {
        self.shared.subgraph_id.as_deref()
    }

    pub fn active_blueprints(&self) -> &HashSet<PathBuf> {
        &self.shared.calls.active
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

    pub fn set_step_detail(&mut self, step_id: &str, detail: String) {
        if let Some(pos) = self
            .step_states
            .iter()
            .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(step_id))
        {
            self.step_states[pos].insert("detail".to_string(), Value::String(detail));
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

    pub(crate) async fn write_target(&self) -> Result<String, ExecError> {
        self.resolved_file_target().await.map(|(raw, _)| raw)
    }

    /// Keep the configured spelling for node output pins. Directory operations
    /// must use the resolved path, including cancellation of missing components.
    pub(crate) async fn resolved_file_target(&self) -> Result<(String, PathBuf), ExecError> {
        let key = crate::file_targets::input(&self.indexed.node.type_id)
            .ok_or_else(|| ExecError::Runtime("未声明文件操作目标".into()))?;
        let value = self.read_input(key).await?;
        let raw = crate::file_targets::parse(value.as_ref())
            .map_err(|message| ExecError::Runtime(message.into()))?;
        let resolved = crate::file_targets::resolve(
            &self.indexed.node.type_id, raw, self.shared.workspace.as_deref(),
        ).map_err(ExecError::Runtime)?;
        Ok((raw.to_owned(), resolved))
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

        if self.shared.replay_target_id.as_deref() == Some(self.indexed.node.id.as_str()) {
            if let Some(cached_vals) = self.shared.replay_inputs.get(pin_id) {
                if let Ok(mut g) = self.captured_inputs.lock() {
                    g.insert(pin_id.to_string(), cached_vals.clone());
                }
                if port.multiple.unwrap_or(false) {
                    return Ok(Some(Value::Array(cached_vals.clone())));
                }
                return Ok(cached_vals.first().cloned());
            }
        }

        if port.multiple.unwrap_or(false) {
            let mut vals = Vec::new();
            for src in &sources {
                if let Some(v) = self.read_from_source(src, pin_id).await? {
                    vals.push(v);
                }
            }
            if !sources.is_empty() {
                if let Ok(mut g) = self.captured_inputs.lock() {
                    g.insert(pin_id.to_string(), vals.clone());
                }
            }
            return Ok(Some(Value::Array(vals)));
        }

        if let Some(src) = sources.first() {
            let val = self.read_from_source(src, pin_id).await?;
            if let Some(ref v) = val {
                if let Ok(mut g) = self.captured_inputs.lock() {
                    g.insert(pin_id.to_string(), vec![v.clone()]);
                }
            }
            return Ok(val);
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
                    self.pure_stack.clone(),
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
        let mut set = tokio::task::JoinSet::new();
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
            set.spawn(async move {
                let res = follow_exit(shared, node_id, exit.clone(), child, active).await;
                (exit, res)
            });
        }

        let mut errors = Vec::new();
        while let Some(joined) = set.join_next().await {
            match joined {
                Ok((_, Ok(()))) => {}
                Ok((_, Err(ExecError::Cancelled))) => {
                    set.abort_all();
                    return Err(ExecError::Cancelled);
                }
                Ok((exit, Err(e))) => {
                    errors.push((exit, e.message()));
                    if fail_fast {
                        set.abort_all();
                        return Ok(ParallelOutcome { ok: false, errors });
                    }
                }
                Err(join_err) => {
                    errors.push(("parallel".to_string(), join_err.to_string()));
                    if fail_fast {
                        set.abort_all();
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
        let subgraph_depth = crate::subgraphs::next_depth(self.shared.subgraph_depth)
            .map_err(ExecError::Runtime)?;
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
                extra_types: Some(&self.shared.registry.custom_types),
            },
        )
        .map_err(ExecError::Runtime)?;

        let mut vars = HashMap::new();
        for (id, v) in &compiled_sg.variables {
            vars.insert(id.clone(), v.default_value.clone());
        }

        let sg_shared = Arc::new(SharedRunState {
            run_id: self.shared.run_id.clone(),
            recent_blueprints: self.shared.recent_blueprints.clone(),
            calls: self.shared.calls.clone(),
            subgraph_depth,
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
            ai_agents: self.shared.ai_agents.clone(),
            ai_skills: self.shared.ai_skills.clone(),
            ai_mcp_servers: self.shared.ai_mcp_servers.clone(),
            call_id: self.shared.call_id.clone(),
            replay_target_id: None,
            replay_inputs: HashMap::new(),
            replay_filter: None,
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
        sg_shared.preflight(&entry, false)?;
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
        if req.run_id.is_empty() {
            req.run_id = self.shared.run_id.clone();
        }
        if req.loop_path.is_empty() {
            req.loop_path = self
                .frame
                .lock()
                .map(|g| g.loop_path.clone())
                .unwrap_or_default();
        }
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
        let existed = target.exists();
        atomic_write_string(&target, text, ".bpwrite-")
            .await
            .map_err(ExecError::Runtime)?;
        let rel = self
            .shared
            .workspace
            .as_deref()
            .and_then(|ws| {
                let canon_ws = std::fs::canonicalize(ws).unwrap_or_else(|_| ws.to_path_buf());
                target.strip_prefix(&canon_ws).ok().or_else(|| target.strip_prefix(ws).ok())
            })
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| file_path.replace('\\', "/"));
        let kind = if existed { "update" } else { "create" };
        self.trace(
            "file",
            &format!("{}文件 · {}", if existed { "更新" } else { "写入" }, rel),
            Some("completed"),
            Some(&format!("{} 字符", text.chars().count())),
            None,
            Some(json!({
                "mode": "write",
                "changes": [{ "kind": kind, "path": rel }],
                "totalChanges": 1,
            })),
        );
        Ok(())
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
        let existed = target.exists();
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
        if let Err(first_err) = tokio::fs::rename(&tmp, &target).await {
            let _ = tokio::fs::remove_file(&target).await;
            if let Err(second_err) = tokio::fs::rename(&tmp, &target).await {
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(ExecError::Runtime(format!(
                    "保存文件失败：{}（重试：{}）",
                    first_err, second_err
                )));
            }
        }
        let rel = self
            .shared
            .workspace
            .as_deref()
            .and_then(|ws| {
                let canon_ws = std::fs::canonicalize(ws).unwrap_or_else(|_| ws.to_path_buf());
                target.strip_prefix(&canon_ws).ok().or_else(|| target.strip_prefix(ws).ok())
            })
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| file_path.replace('\\', "/"));
        let kind = if existed { "update" } else { "create" };
        self.trace(
            "file",
            &format!("{}文件 · {}", if existed { "更新" } else { "写入" }, rel),
            Some("completed"),
            Some(&format!("{} 字节", bytes.len())),
            None,
            Some(json!({
                "mode": "write",
                "changes": [{ "kind": kind, "path": rel }],
                "totalChanges": 1,
            })),
        );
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
            let details: Map<String, Value> = pinned_vals
                .iter()
                .map(|(k, v)| (k.clone(), format_output_detail(v)))
                .collect();
            let images = collect_preview_images(&pinned_vals);
            shared.emit_node_trace(
                &node_id,
                &activation_id,
                &loop_path,
                json!({
                    "id": format!("{}-t1", activation_id),
                    "seq": 1,
                    "ts": now_epoch_ms(),
                    "elapsedMs": started.elapsed().as_millis() as u64,
                    "kind": "info",
                    "title": "命中锁定缓存 (Pin)",
                    "status": "completed",
                    "summary": "已跳过实际执行，直接复用锁定输出",
                }),
            );
            let steps: Vec<Value> = indexed
                .spec
                .steps
                .iter()
                .map(|s| json!({ "id": s.id, "label": s.label, "phase": "completed", "detail": "已使用锁定缓存" }))
                .collect();
            let mut state = json!({
                "phase": "completed",
                "active": steps.len() as i64 - 1,
                "complete": steps.len(),
                "visit": visit,
                "steps": steps,
                "outputs": previews,
                "outputDetails": details,
                "pinnedHit": true,
                "traceCount": 1,
                "elapsed": started.elapsed().as_secs_f64() * 1000.0,
            });
            if !images.is_empty() {
                state["outputImages"] = json!(images);
            }
            shared.emit_node_state(&node_id, &activation_id, &loop_path, state);
            return Ok(NodeOutcome {
                outputs: pinned_vals,
                next: pinned_next.or_else(|| {
                    if indexed.spec.mode == NodeMode::Pure {
                        None
                    } else {
                        Some("done".to_string())
                    }
                }),
                preview: None,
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
            pure_stack,
            active_exec,
            activation_id: activation_id.clone(),
            started,
            trace_seq: AtomicUsize::new(0),
            captured_inputs: Mutex::new(HashMap::new()),
            blueprint_targets: Vec::new(),
            review_submitted: false,
            result_image: None,
            batch_failures: Mutex::new(None),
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
                let details: Map<String, Value> = res
                    .outputs
                    .iter()
                    .map(|(k, v)| (k.clone(), format_output_detail(v)))
                    .collect();
                let images = collect_preview_images(&res.outputs);
                let mut output_preview = res
                    .preview
                    .as_ref()
                    .and_then(sanitize_output_preview);
                if output_preview.is_none() {
                    for val in res.outputs.values() {
                        if let Some(obj) = val.as_object() {
                            if obj.get("kind").and_then(|v| v.as_str()) == Some("preview") {
                                let mut normalized = obj.clone();
                                if let Some(fk) = obj
                                    .get("format")
                                    .or_else(|| obj.get("previewKind"))
                                    .cloned()
                                {
                                    normalized.insert("kind".to_string(), fk);
                                }
                                if let Some(san) = sanitize_output_preview(&Value::Object(normalized)) {
                                    output_preview = Some(san);
                                    break;
                                }
                            }
                        }
                    }
                }
                let batch_failures = ctx
                    .batch_failures
                    .lock()
                    .ok()
                    .and_then(|g| g.clone());
                let trace_count = ctx.trace_count();
                let mut state = json!({
                    "phase": "completed",
                    "active": ctx.active_step,
                    "complete": ctx.complete_steps,
                    "visit": ctx.visit,
                    "steps": ctx.step_states,
                    "elapsed": elapsed_ms,
                    "traceCount": trace_count,
                });
                if !previews.is_empty() {
                    state["outputs"] = Value::Object(previews);
                    state["outputDetails"] = Value::Object(details);
                }
                if !images.is_empty() {
                    state["outputImages"] = json!(images);
                }
                if let Some(op) = output_preview {
                    state["outputPreview"] = op;
                }
                if let Some(failed_indices) = batch_failures {
                    if !failed_indices.is_empty() {
                        state["batchFailures"] = json!({
                            "failedIndices": failed_indices,
                            "failedCount": failed_indices.len(),
                        });
                    }
                }
                if !res.outputs.is_empty() || indexed.spec.mode != NodeMode::Pure {
                    let vars_snap: Map<String, Value> = shared
                        .variables
                        .lock()
                        .map(|g| g.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                        .unwrap_or_default();
                    let inputs_snap: Map<String, Value> = ctx
                        .captured_inputs
                        .lock()
                        .map(|g| {
                            g.iter()
                                .map(|(k, v)| (k.clone(), Value::Array(v.clone())))
                                .collect()
                        })
                        .unwrap_or_default();
                    let cont_outputs: Vec<Value> = if loop_path.is_empty() && shared.subgraph_id.is_none() {
                        frame
                            .lock()
                            .map(|g| {
                                g.outputs
                                    .iter()
                                    .filter_map(|(nid, vals)| {
                                        let n = shared.compiled.nodes.get(nid)?;
                                        Some(json!({
                                            "nodeId": nid,
                                            "typeId": n.node.type_id,
                                            "version": n.node.version,
                                            "values": vals,
                                        }))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    let mut snap = json!({
                        "nodeId": node_id,
                        "typeId": indexed.node.type_id,
                        "version": indexed.node.version,
                        "subgraphId": shared.subgraph_id.clone().unwrap_or_default(),
                        "inputs": inputs_snap,
                        "variables": vars_snap,
                        "outputValues": res.outputs,
                        "outputNext": res.next,
                    });
                    if loop_path.is_empty() && shared.subgraph_id.is_none() {
                        snap["continuation"] = json!({
                            "outputs": cont_outputs,
                            "variables": vars_snap,
                        });
                    }
                    state["replaySnapshot"] = snap;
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
                    let msg = err.message();
                    ctx.trace(
                        "error",
                        "节点执行失败",
                        Some("failed"),
                        Some(&msg),
                        Some(&msg),
                        None,
                    );
                    shared.failures.lock().unwrap().push(json!({
                        "nodeId": node_id,
                        "activationId": activation_id,
                        "message": msg,
                    }));
                }
                let mut state = json!({
                    "phase": phase,
                    "active": ctx.active_step,
                    "complete": ctx.complete_steps,
                    "visit": ctx.visit,
                    "steps": ctx.step_states,
                    "elapsed": elapsed_ms,
                    "traceCount": ctx.trace_count(),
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
                    allow_trigger_reply: false,
                    is_workflow_pause: false,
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
                    questions: Vec::new(),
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
                    preview: None,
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
    let active_subgraph = match options
        .node_run
        .as_ref()
        .and_then(|nr| nr.subgraph_id.as_deref())
        .filter(|s| !s.is_empty())
    {
        Some(sg_id) => Some(
            doc.subgraphs
                .iter()
                .find(|s| s.id == sg_id)
                .cloned()
                .ok_or_else(|| ExecError::Runtime(format!("找不到子蓝图：{}", sg_id)))?,
        ),
        None => None,
    };

    let target_doc = if let Some(ref sg) = active_subgraph {
        BlueprintDoc {
            format_version: doc.format_version,
            name: sg.name.clone(),
            description: sg.description.clone(),
            demo: doc.demo,
            locked: doc.locked,
            nodes: sg.nodes.clone(),
            edges: sg.edges.clone(),
            variables: sg.variables.clone(),
            comments: sg.comments.clone(),
            subgraphs: doc.subgraphs.clone(),
            inputs: sg.inputs.clone(),
            outputs: sg.outputs.clone(),
            plugins: doc.plugins.clone(),
            extra: Map::new(),
        }
    } else {
        doc.clone()
    };

    let compiled = compile_document(
        &target_doc,
        &registry.specs,
        CompileOptions {
            allow_missing_plugins: false,
            active_subgraph: active_subgraph.as_ref(),
            extra_types: Some(&registry.custom_types),
        },
    )
    .map_err(ExecError::Runtime)?;

    let mut vars = HashMap::new();
    for (id, v) in &compiled.variables {
        vars.insert(id.clone(), v.default_value.clone());
    }

    let mut replay_target_id: Option<String> = None;
    let mut replay_inputs: HashMap<String, Vec<Value>> = HashMap::new();
    let mut replay_filter: Option<HashSet<usize>> = None;
    let mut preseeded_outputs: HashMap<String, Map<String, Value>> = HashMap::new();

    if let Some(ref nr) = options.node_run {
        let target = compiled
            .nodes
            .get(&nr.node_id)
            .ok_or_else(|| ExecError::Runtime(format!("找不到节点：{}", nr.node_id)))?;
        let downstream = nr.mode == "from";
        if downstream {
            let has_exec_out = target.ports.outputs.iter().any(|p| p.port_type == "Exec");
            if active_subgraph.is_some()
                || target.spec.entry
                || target.spec.mode == NodeMode::Pure
                || !has_exec_out
            {
                return Err(ExecError::Runtime(
                    "请选择主蓝图执行节点在循环或调用之外的历史执行".to_string(),
                ));
            }
        } else if target.spec.entry
            || target.spec.subgraph_role.is_some()
            || target.spec.mode == NodeMode::Control
        {
            return Err(ExecError::Runtime("该节点不支持单独运行".to_string()));
        }

        if let Some(ref snap) = nr.snapshot {
            if let Some(cont_outs) = snap
                .pointer("/continuation/outputs")
                .and_then(|v| v.as_array())
            {
                for item in cont_outs {
                    let Some(nid) = item.get("nodeId").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let Some(vals) = item.get("values").and_then(|v| v.as_object()) else {
                        continue;
                    };
                    if let Some(prod) = compiled.nodes.get(nid) {
                        let type_ok = item
                            .get("typeId")
                            .and_then(|v| v.as_str())
                            .map(|t| t == prod.node.type_id)
                            .unwrap_or(true);
                        if type_ok {
                            preseeded_outputs.insert(nid.to_string(), vals.clone());
                        }
                    }
                }
            }
            let saved_vars = if downstream {
                snap.pointer("/continuation/variables")
            } else {
                snap.get("variables")
            };
            if let Some(obj) = saved_vars.and_then(|v| v.as_object()) {
                for (vid, vval) in obj {
                    if vars.contains_key(vid) {
                        vars.insert(vid.clone(), vval.clone());
                    }
                }
            }
            if let Some(inputs_obj) = snap.get("inputs").and_then(|v| v.as_object()) {
                for (pin_id, val) in inputs_obj {
                    if let Some(arr) = val.as_array() {
                        replay_inputs.insert(pin_id.clone(), arr.clone());
                    }
                }
            }
        }
        if let Some(ref indices) = nr.only_indices {
            if !indices.is_empty() {
                replay_filter = Some(indices.iter().copied().collect());
            }
        }
        replay_target_id = Some(nr.node_id.clone());
    }

    let entry_id = if let Some(ref nr) = options.node_run {
        nr.node_id.clone()
    } else {
        resolve_entry_node(&compiled, false, options.trigger_node_id.as_deref())
            .map_err(ExecError::Runtime)?
            .node
            .id
            .clone()
    };

    let shared = Arc::new(SharedRunState {
        run_id: options.run_id.clone(),
        recent_blueprints: options.recent_blueprints,
        calls: CallChain {
            depth: options.depth,
            active: options.active_blueprints,
        },
        subgraph_depth: 0,
        subgraph_id: active_subgraph.as_ref().map(|s| s.id.clone()),
        root_doc: doc.clone(),
        compiled,
        registry,
        workspace: options.workspace.or_else(|| std::env::current_dir().ok()),
        imported_files: options.imported_files,
        demo: options.demo,
        trigger_payload: options.trigger_payload,
        exec_env_allowlist: options.exec_env_allowlist,
        ai_providers: options.ai_providers,
        ai_agents: options.ai_agents,
        ai_skills: options.ai_skills,
        ai_mcp_servers: options.ai_mcp_servers,
        call_id: options.call_id,
        replay_target_id,
        replay_inputs,
        replay_filter,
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

    let single = options.node_run.as_ref().is_some_and(|nr| nr.mode != "from");
    shared.preflight(&entry_id, single)?;
    let root = ScopeData::root();
    if let Some(ref nr) = options.node_run {
        {
            let mut g = root.lock().unwrap();
            if active_subgraph.is_none() {
                for (nid, indexed) in &shared.compiled.nodes {
                    if nid == &nr.node_id {
                        continue;
                    }
                    if let Some((pinned_vals, _)) = shared.resolve_pinned(indexed) {
                        g.outputs.insert(nid.clone(), pinned_vals);
                    }
                }
            }
            for (nid, vals) in preseeded_outputs {
                g.outputs.entry(nid).or_insert(vals);
            }
        }
        if nr.mode == "from" {
            execute_node(shared.clone(), entry_id, root, HashSet::new()).await?;
        } else {
            let _ = activate_node(shared.clone(), entry_id, root, HashSet::new(), HashSet::new())
                .await?;
        }
    } else {
        execute_node(shared.clone(), entry_id, root, HashSet::new()).await?;
    }

    let failures = shared.failures.lock().unwrap().clone();
    let workflow_outputs = shared.workflow_outputs.lock().unwrap().clone();
    Ok(RunResult {
        run_id: options.run_id,
        failures,
        workflow_outputs,
    })
}
