use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum NodeMode {
    Pure,
    #[default]
    Action,
    Control,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinRef {
    pub node_id: String,
    pub pin_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Edge {
    pub from: PinRef,
    pub to: PinRef,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortSpec {
    pub id: String,
    pub label: String,
    #[serde(rename = "type")]
    pub port_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multiple: Option<bool>,
}

impl PortSpec {
    pub fn new(id: &str, label: &str, port_type: &str) -> Self {
        Self {
            id: id.to_string(),
            label: label.to_string(),
            port_type: port_type.to_string(),
            multiple: None,
        }
    }

    pub fn multi(id: &str, label: &str, port_type: &str) -> Self {
        Self {
            id: id.to_string(),
            label: label.to_string(),
            port_type: port_type.to_string(),
            multiple: Some(true),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VariableDef {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub var_type: String,
    #[serde(default)]
    pub default_value: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PluginDecl {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub node_types: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeInstance {
    pub id: String,
    pub type_id: String,
    #[serde(default = "default_node_version")]
    pub version: u32,
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub breakpoint: Option<bool>,
    #[serde(default)]
    pub config: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub custom: Vec<PortSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub custom_outputs: Vec<PortSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pin_labels: Option<HashMap<String, HashMap<String, String>>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn default_node_version() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubgraphDef {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub inputs: Vec<PortSpec>,
    #[serde(default)]
    pub outputs: Vec<PortSpec>,
    #[serde(default)]
    pub nodes: Vec<NodeInstance>,
    #[serde(default)]
    pub edges: Vec<Edge>,
    #[serde(default)]
    pub variables: Vec<VariableDef>,
    #[serde(default)]
    pub comments: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlueprintDoc {
    pub format_version: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub demo: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked: Option<bool>,
    #[serde(default)]
    pub nodes: Vec<NodeInstance>,
    #[serde(default)]
    pub edges: Vec<Edge>,
    #[serde(default)]
    pub variables: Vec<VariableDef>,
    #[serde(default)]
    pub comments: Vec<Value>,
    #[serde(default)]
    pub subgraphs: Vec<SubgraphDef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inputs: Vec<PortSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outputs: Vec<PortSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plugins: Vec<PluginDecl>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepSpec {
    pub id: String,
    pub label: String,
}

impl StepSpec {
    pub fn new(id: &str, label: &str) -> Self {
        Self {
            id: id.to_string(),
            label: label.to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldRequiredSpec {
    #[serde(default)]
    pub severity: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default = "default_true")]
    pub allow_wire: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldSpec {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub required: Option<FieldRequiredSpec>,
    #[serde(default)]
    pub when_key: Option<String>,
    #[serde(default)]
    pub when_values: Vec<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AuditOverrideSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AuditByConfigSpec {
    pub field: String,
    #[serde(default)]
    pub map: HashMap<String, AuditOverrideSpec>,
}

/// A named service that must be available before this node can execute.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutionRequirement {
    pub capability: String,
    #[serde(default)]
    pub skip_in_demo: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WebPreviewSpec {
    pub extensions: Vec<String>,
    #[serde(default)]
    pub companion_sources: Vec<String>,
    #[serde(default)]
    pub companion_suffixes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NodeSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_preview: Option<WebPreviewSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub execution_requirements: Vec<ExecutionRequirement>,
    pub id: String,
    pub label: String,
    #[serde(default = "default_node_version")]
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub glyph: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(default)]
    pub hidden: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audit_by_config: Option<AuditByConfigSpec>,
    #[serde(default)]
    pub mode: NodeMode,
    #[serde(default)]
    pub entry: bool,
    #[serde(default)]
    pub trigger: bool,
    #[serde(default)]
    pub dynamic_inputs: bool,
    #[serde(default)]
    pub dynamic_outputs: bool,
    #[serde(default)]
    pub variable_access: Option<String>,
    #[serde(default)]
    pub subgraph_role: Option<String>,
    #[serde(default)]
    pub workflow_role: Option<String>,
    #[serde(default)]
    pub inputs: Vec<PortSpec>,
    #[serde(default)]
    pub outputs: Vec<PortSpec>,
    #[serde(default)]
    pub steps: Vec<StepSpec>,
    #[serde(default)]
    pub defaults: Map<String, Value>,
    #[serde(default)]
    pub fields: Vec<FieldSpec>,
    #[serde(default)]
    pub missing: bool,
    /// Trigger driver kind (e.g. `schedule`, `git-branch`, or an external plugin driver like `telegram-message`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script_alias: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub script_aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub script_default_output: Option<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub script_param_aliases: HashMap<String, String>,
    /// File drop import rule: `{ field, extensions, fallback, matchJson }`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_import: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
}

/// Resolves the effective physical risk audit tier (`pure` | `side-effect` | `cost` | `gate` | `unknown`)
/// for a node instance, honoring `audit_by_config` overrides (e.g. `code.script` JS vs Python).
pub fn resolve_audit_tier(node: &NodeInstance, spec: Option<&NodeSpec>) -> String {
    let Some(spec) = spec.filter(|s| !s.missing) else {
        return "unknown".to_string();
    };
    let mut tier = spec
        .audit_tier
        .clone()
        .unwrap_or_else(|| "unknown".to_string());
    if let Some(ref by_cfg) = spec.audit_by_config {
        let val = node
            .config
            .get(&by_cfg.field)
            .or_else(|| spec.defaults.get(&by_cfg.field));
        if let Some(v) = val {
            let key = match v {
                Value::String(s) => s.clone(),
                Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
                Value::Number(n) => n.to_string(),
                _ => String::new(),
            };
            if let Some(ov) = by_cfg.map.get(&key) {
                if let Some(ref t) = ov.tier {
                    tier = t.clone();
                }
            }
        }
    }
    match tier.as_str() {
        "ai" => "cost".into(),
        "pure" | "cost" | "gate" | "side-effect" => tier,
        _ => "unknown".into(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticIssue {
    pub severity: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subgraph_id: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Default)]
pub struct ResolvedPorts {
    pub inputs: Vec<PortSpec>,
    pub outputs: Vec<PortSpec>,
}

pub fn ref_key(node_id: &str, pin_id: &str) -> String {
    format!("{}\0{}", node_id, pin_id)
}

pub fn is_valid_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 100 {
        return false;
    }
    id.chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-')
}
