use crate::script::parser::{
    parse_blueprint_script, Expr, FnParam, Loc, ObjProp, Pattern, Stmt, TemplatePart,
};
use crate::script::pure_js::{
    collect_assigned_targets, collect_free_idents_expr, collect_free_idents_stmts,
    collect_member_props_expr, collect_member_props_stmts, emit_js_expr, emit_js_helper_fn,
    emit_js_stmt, pattern_bound_names,
};
use crate::script::ts_types::{
    is_generic_json_type, is_image_array_type, is_image_type, is_text_type, object_prop_names,
    ts_type_to_json_schema, ts_type_to_wire_type, TsType,
};
use crate::script::v2::{
    classify_effectful_functions, expr_has_effect, is_bp_namespace, map_v2_param_alias,
    resolve_direct_bp_fn, resolve_namespace_method, stmt_has_effect,
};
use crate::types::{
    BlueprintDoc, Edge, NodeInstance, NodeMode, NodeSpec, PinRef, PluginDecl, PortSpec, SubgraphDef,
    VariableDef,
};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
enum EnvBinding {
    Bp,
    Namespace(String),
    BuiltinFn(String),
    ExternalBlueprint {
        path: String,
    },
    PluginNamespace(String),
    PluginNode(String),
    PureHelper(String),
    Static(Value),
    Var {
        var_id: String,
    },
    Node {
        node_id: String,
        type_id: String,
        default_pin: Option<String>,
    },
    Pin {
        node_id: String,
        pin_id: String,
    },
    Subgraph {
        id: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReturnTarget {
    Workflow,
    Subgraph,
    BranchYield,
}

#[derive(Debug, Clone, Default)]
struct NodeMeta {
    id: Option<String>,
    name: Option<String>,
    breakpoint: Option<bool>,
    version: Option<u32>,
    custom: Vec<PortSpec>,
    custom_outputs: Vec<PortSpec>,
}

fn parse_custom_ports_value(val: &Value) -> Option<Vec<PortSpec>> {
    if let Ok(ports) = serde_json::from_value::<Vec<PortSpec>>(val.clone()) {
        return Some(ports);
    }
    let obj = val.as_object()?;
    let mut ports = Vec::with_capacity(obj.len());
    for (id, entry) in obj {
        let port = match entry {
            Value::String(ty) => PortSpec::new(id, id, ty),
            Value::Object(map) => {
                let ty = map
                    .get("type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Any");
                let label = map
                    .get("label")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(id.as_str());
                let multiple = map.get("multiple").and_then(|v| v.as_bool());
                PortSpec {
                    id: id.clone(),
                    label: label.to_string(),
                    port_type: ty.to_string(),
                    multiple,
                }
            }
            _ => return None,
        };
        ports.push(port);
    }
    Some(ports)
}

fn compile_err(msg: &str, loc: Loc) -> String {
    format!("蓝图脚本编译错误：{}（第 {} 行，第 {} 列）", msg, loc.line, loc.col)
}

pub fn sanitize_id(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if !trimmed.is_empty() && trimmed.len() <= 80 {
        trimmed.to_string()
    } else {
        fallback.to_string()
    }
}

pub fn resolve_builtin_alias(method: &str) -> Option<&'static str> {
    match method {
        "text" => Some("data.text"),
        "number" => Some("data.number"),
        "boolean" => Some("data.boolean"),
        "math" => Some("data.add"),
        "compare" => Some("data.greater"),
        "list" => Some("data.list"),
        "convert" => Some("data.convert"),
        "select" => Some("data.select"),
        "length" => Some("data.length"),
        "now" => Some("data.now"),
        "template" => Some("text.template"),
        "regex" => Some("text.regex"),
        "split" => Some("text.split"),
        "join" => Some("text.join"),
        "jsonGet" => Some("json.get"),
        "jsonParse" => Some("json.parse"),
        "jsonStringify" => Some("json.stringify"),
        "readText" => Some("file.read"),
        "writeText" => Some("file.write"),
        "readJson" => Some("file.json"),
        "writeJson" => Some("file.write-json"),
        "readImage" => Some("file.image"),
        "saveImage" => Some("file.save-image"),
        "fileRef" => Some("file.reference"),
        "readExcel" => Some("excel.read"),
        "writeExcel" => Some("excel.write"),
        "readCsv" => Some("csv.read"),
        "writeCsv" => Some("csv.write"),
        "readXml" => Some("xml.load"),
        "writeXml" => Some("xml.save"),
        "syncDir" => Some("file.sync"),
        "renameExt" => Some("file.rename-ext"),
        "hashManifest" => Some("file.hash-manifest"),
        "diffManifest" => Some("file.diff-manifest"),
        "verifyZip" => Some("file.verify-zip"),
        "fileOps" => Some("file.ops"),
        "zip" => Some("file.archive"),
        "git" => Some("system.git"),
        "onGit" => Some("trigger.git"),
        "onCron" => Some("trigger.cron"),
        "script" | "transform" => Some("code.script"),
        "listDir" => Some("file.list-dir"),
        "http" => Some("net.http"),
        "exec" => Some("system.exec"),
        "agent" => Some("ai.agent"),
        "log" => Some("debug.log"),
        "assert" => Some("debug.assert"),
        "delay" => Some("flow.delay"),
        "pause" => Some("flow.pause"),
        "forEach" => Some("flow.foreach"),
        "forRange" => Some("flow.for-range"),
        "setLoopState" | "loopState" => Some("flow.loop-state"),
        "break" => Some("flow.break"),
        "parallel" => Some("flow.parallel"),
        "retry" => Some("flow.retry"),
        "sequence" => Some("flow.sequence"),
        "catchError" => Some("flow.catch"),
        "call" => Some("flow.subgraph"),
        "callBlueprint" => Some("flow.call-blueprint"),
        "varGet" => Some("data.variable.get"),
        "varSet" => Some("data.variable.set"),
        _ => None,
    }
}

pub fn primary_alias_for_type(type_id: &str) -> Option<&'static str> {
    match type_id {
        "data.text" => Some("text"),
        "data.number" => Some("number"),
        "data.boolean" => Some("boolean"),
        "data.add" => Some("math"),
        "data.greater" => Some("compare"),
        "data.list" => Some("list"),
        "data.convert" => Some("convert"),
        "data.select" => Some("select"),
        "data.length" => Some("length"),
        "data.now" => Some("now"),
        "text.template" => Some("template"),
        "text.regex" => Some("regex"),
        "text.split" => Some("split"),
        "text.join" => Some("join"),
        "json.get" => Some("jsonGet"),
        "json.parse" => Some("jsonParse"),
        "json.stringify" => Some("jsonStringify"),
        "file.read" => Some("readText"),
        "file.write" => Some("writeText"),
        "file.json" => Some("readJson"),
        "file.write-json" => Some("writeJson"),
        "file.image" => Some("readImage"),
        "file.save-image" => Some("saveImage"),
        "file.reference" => Some("fileRef"),
        "excel.read" => Some("readExcel"),
        "excel.write" => Some("writeExcel"),
        "csv.read" => Some("readCsv"),
        "csv.write" => Some("writeCsv"),
        "xml.load" => Some("readXml"),
        "xml.save" => Some("writeXml"),
        "file.sync" => Some("syncDir"),
        "file.rename-ext" => Some("renameExt"),
        "file.hash-manifest" => Some("hashManifest"),
        "file.diff-manifest" => Some("diffManifest"),
        "file.verify-zip" => Some("verifyZip"),
        "file.ops" => Some("fileOps"),
        "file.archive" => Some("zip"),
        "system.git" => Some("git"),
        "trigger.git" => Some("onGit"),
        "trigger.cron" => Some("onCron"),
        "code.script" => Some("script"),
        "file.list-dir" => Some("listDir"),
        "net.http" => Some("http"),
        "system.exec" => Some("exec"),
        "ai.agent" => Some("agent"),
        "debug.log" => Some("log"),
        "debug.assert" => Some("assert"),
        "flow.delay" => Some("delay"),
        "flow.pause" => Some("pause"),
        "flow.foreach" => Some("forEach"),
        "flow.for-range" => Some("forRange"),
        "flow.loop-state" => Some("setLoopState"),
        "flow.break" => Some("break"),
        "flow.parallel" => Some("parallel"),
        "flow.retry" => Some("retry"),
        "flow.sequence" => Some("sequence"),
        "flow.catch" => Some("catchError"),
        "flow.subgraph" => Some("call"),
        "flow.call-blueprint" => Some("callBlueprint"),
        "data.variable.get" => Some("varGet"),
        "data.variable.set" => Some("varSet"),
        _ => None,
    }
}

fn default_output_pin(type_id: &str, spec: Option<&NodeSpec>) -> Option<String> {
    match type_id {
        "net.http" => return Some("text".to_string()),
        "system.exec" => return Some("stdout".to_string()),
        "ai.agent" => return Some("response".to_string()),
        "file.list-dir" => return Some("files".to_string()),
        "file.ops" => return Some("exists".to_string()),
        "file.archive" => return Some("path".to_string()),
        "csv.read" => return Some("rows".to_string()),
        "flow.foreach" | "flow.for-range" => return Some("finalState".to_string()),
        "flow.parallel" => return Some("results".to_string()),
        "flow.retry" => return Some("result".to_string()),
        "flow.pause" => return Some("value".to_string()),
        "flow.catch" => return Some("error".to_string()),
        "flow.subgraph" => return None,
        "flow.call-blueprint" => return Some("outputs".to_string()),
        "text.regex" => return Some("result".to_string()),
        _ => {}
    }
    if let Some(d) = spec.and_then(|s| s.script_default_output.clone()) {
        return Some(d);
    }
    spec.and_then(|s| {
        s.outputs
            .iter()
            .find(|p| p.port_type != "Exec" && p.id != "error")
            .map(|p| p.id.clone())
    })
}

fn map_param_alias<'a>(type_id: &str, key: &'a str) -> &'a str {
    let v2 = map_v2_param_alias(type_id, key);
    if v2 != key {
        return v2;
    }
    match (type_id, key) {
        ("file.image", "path") => "filename",
        ("file.write", "path") => "filename",
        ("file.write", "content") => "text",
        ("file.write-json", "data" | "json") => "document",
        ("xml.save", "doc") => "document",
        ("debug.log", "message") => "value",
        ("flow.pause", "message") => "note",
        _ => key,
    }
}

fn spec_declares_param(spec: Option<&NodeSpec>, key: &str) -> bool {
    let Some(s) = spec else { return false };
    s.inputs.iter().any(|p| p.id == key)
        || s.fields.iter().any(|f| f.id == key)
        || s.defaults.contains_key(key)
}

fn is_meta_key(spec: Option<&NodeSpec>, key: &str) -> bool {
    if matches!(key, "id" | "breakpoint" | "custom" | "customOutputs") {
        return true;
    }
    if key == "outputs"
        && spec.map(|s| s.dynamic_outputs).unwrap_or(false)
        && !spec_declares_param(spec, key)
    {
        return true;
    }
    if matches!(key, "name" | "version") && !spec_declares_param(spec, key) {
        return true;
    }
    false
}

fn extract_meta_from_obj(
    obj_expr: Option<&Expr>,
    env: &HashMap<String, EnvBinding>,
    spec: Option<&NodeSpec>,
) -> NodeMeta {
    let mut meta = NodeMeta::default();
    let Some(Expr::Object { props, .. }) = obj_expr else {
        return meta;
    };
    // Parse `custom` first so custom pins named `name` or `version` are not misread as node metadata.
    for prop in props {
        let ObjProp::KeyVal(k, v_expr, _) = prop else { continue };
        if k == "custom" {
            if let Some(val) = eval_static(v_expr, env) {
                if let Some(ports) = parse_custom_ports_value(&val) {
                    meta.custom = ports;
                }
            }
        }
    }
    let custom_in_ids: HashSet<String> = meta.custom.iter().map(|p| p.id.clone()).collect();
    for prop in props {
        let ObjProp::KeyVal(k, v_expr, _) = prop else { continue };
        if k == "custom" || !is_meta_key(spec, k) {
            continue;
        }
        if matches!(k.as_str(), "name" | "version") && custom_in_ids.contains(k.as_str()) {
            continue;
        }
        let Some(val) = eval_static(v_expr, env) else {
            continue;
        };
        match k.as_str() {
            "id" => {
                if let Some(s) = val.as_str() {
                    if !s.trim().is_empty() {
                        meta.id = Some(s.trim().to_string());
                    }
                }
            }
            "name" => {
                if let Some(s) = val.as_str() {
                    if !s.trim().is_empty() {
                        meta.name = Some(s.to_string());
                    }
                }
            }
            "breakpoint" => {
                if let Some(b) = val.as_bool() {
                    meta.breakpoint = Some(b);
                }
            }
            "version" => {
                if let Some(u) = val.as_u64() {
                    meta.version = Some(u.max(1) as u32);
                }
            }
            "customOutputs" | "outputs" => {
                if let Some(ports) = parse_custom_ports_value(&val) {
                    meta.custom_outputs = ports;
                }
            }
            _ => {}
        }
    }
    meta
}

#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PluginAliasMeta {
    pub type_id: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pure: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub trigger: bool,
}

pub fn extract_script_meta(source: &str) -> Option<Map<String, Value>> {
    let re = regex::Regex::new(r"(?m)^[ \t]*//\s*@bp-meta\s+(\{.*\})\s*$").ok()?;
    let caps = re.captures(source)?;
    let raw = caps.get(1)?.as_str();
    serde_json::from_str::<Value>(raw).ok()?.as_object().cloned()
}

fn build_scope_meta(nodes: &[NodeInstance], comments: &[Value]) -> Map<String, Value> {
    let mut positions = Map::new();
    let mut pin_labels = Map::new();
    for n in nodes {
        if n.x.is_finite() && n.y.is_finite() {
            positions.insert(n.id.clone(), json!([n.x.round() as i64, n.y.round() as i64]));
        }
        if let Some(ref pl) = n.pin_labels {
            if !pl.is_empty() {
                if let Ok(v) = serde_json::to_value(pl) {
                    pin_labels.insert(n.id.clone(), v);
                }
            }
        }
    }
    let mut out = Map::new();
    if !positions.is_empty() {
        out.insert("positions".to_string(), Value::Object(positions));
    }
    if !pin_labels.is_empty() {
        out.insert("pinLabels".to_string(), Value::Object(pin_labels));
    }
    if !comments.is_empty() {
        out.insert("comments".to_string(), Value::Array(comments.to_vec()));
    }
    out
}

pub fn build_script_meta(doc: &BlueprintDoc) -> Option<Map<String, Value>> {
    let mut meta = build_scope_meta(&doc.nodes, &doc.comments);
    if doc.locked == Some(true) {
        meta.insert("locked".to_string(), Value::Bool(true));
    }
    if !doc.plugins.is_empty() {
        if let Ok(v) = serde_json::to_value(&doc.plugins) {
            meta.insert("plugins".to_string(), v);
        }
    }
    let mut sg_meta = Map::new();
    for sg in &doc.subgraphs {
        let item = build_scope_meta(&sg.nodes, &sg.comments);
        if !item.is_empty() {
            sg_meta.insert(sg.id.clone(), Value::Object(item));
        }
    }
    if !sg_meta.is_empty() {
        meta.insert("subgraphs".to_string(), Value::Object(sg_meta));
    }
    if meta.is_empty() {
        None
    } else {
        Some(meta)
    }
}

fn apply_scope_meta(nodes: &mut [NodeInstance], comments: &mut Vec<Value>, meta: &Map<String, Value>) {
    let positions = meta.get("positions").and_then(|v| v.as_object());
    let pin_labels = meta.get("pinLabels").and_then(|v| v.as_object());
    for n in nodes.iter_mut() {
        if let Some(arr) = positions.and_then(|m| m.get(&n.id)).and_then(|v| v.as_array()) {
            if arr.len() >= 2 {
                if let (Some(x), Some(y)) = (arr[0].as_f64(), arr[1].as_f64()) {
                    n.x = x;
                    n.y = y;
                }
            }
        }
        if let Some(pl_val) = pin_labels.and_then(|m| m.get(&n.id)) {
            if let Ok(pl) = serde_json::from_value(pl_val.clone()) {
                n.pin_labels = Some(pl);
            }
        }
    }
    if let Some(arr) = meta.get("comments").and_then(|v| v.as_array()) {
        *comments = arr.clone();
    }
}

pub fn apply_script_meta(doc: &mut BlueprintDoc, meta: &Map<String, Value>) {
    apply_scope_meta(&mut doc.nodes, &mut doc.comments, meta);
    if meta.get("locked").and_then(|v| v.as_bool()) == Some(true) {
        doc.locked = Some(true);
    }
    if let Some(pl_val) = meta.get("plugins") {
        if let Ok(plugins) = serde_json::from_value::<Vec<PluginDecl>>(pl_val.clone()) {
            doc.plugins = plugins;
        }
    }
    if let Some(sg_map) = meta.get("subgraphs").and_then(|v| v.as_object()) {
        for sg in &mut doc.subgraphs {
            if let Some(item) = sg_map.get(&sg.id).and_then(|v| v.as_object()) {
                apply_scope_meta(&mut sg.nodes, &mut sg.comments, item);
            }
        }
    }
}

pub fn patch_blueprint_meta(source: &str, doc: &BlueprintDoc) -> String {
    let eol = if source.contains("\r\n") { "\r\n" } else { "\n" };
    let prev_aliases = extract_script_meta(source).and_then(|m| m.get("pluginAliases").cloned());
    let re = regex::Regex::new(r"(?m)^[ \t]*//\s*@bp-meta\s+\{.*\}\s*(?:\r?\n)?").unwrap();
    let stripped = re.replace_all(source, "");
    let trimmed = stripped.trim_end_matches(['\r', '\n']);
    let mut meta = build_script_meta(doc);
    if let Some(aliases) = prev_aliases {
        if aliases.as_object().is_some_and(|o| !o.is_empty()) {
            meta.get_or_insert_with(Map::new)
                .insert("pluginAliases".to_string(), aliases);
        }
    }
    match meta {
        Some(meta) => format!(
            "{}{} // @bp-meta {}{}",
            trimmed,
            eol,
            serde_json::to_string(&Value::Object(meta)).unwrap_or_else(|_| "{}".to_string()),
            eol
        )
        .replace(&format!("{} // @bp-meta", eol), &format!("{}// @bp-meta", eol)),
        None => format!("{}{}", trimmed, eol),
    }
}

fn eval_static(expr: &Expr, env: &HashMap<String, EnvBinding>) -> Option<Value> {
    match expr {
        Expr::Literal { value, .. } => Some(value.clone()),
        Expr::Ident { name, .. } => match env.get(name) {
            Some(EnvBinding::Static(v)) => Some(v.clone()),
            _ => None,
        },
        Expr::Array { elements, .. } => {
            let mut out = Vec::with_capacity(elements.len());
            for el in elements {
                if matches!(el, Expr::Spread { .. }) {
                    return None;
                }
                out.push(eval_static(el, env)?);
            }
            Some(Value::Array(out))
        }
        Expr::Object { props, .. } => {
            let mut out = Map::new();
            for prop in props {
                match prop {
                    ObjProp::Spread(_, _) => return None,
                    ObjProp::KeyVal(k, v, _) => {
                        out.insert(k.clone(), eval_static(v, env)?);
                    }
                }
            }
            Some(Value::Object(out))
        }
        Expr::Unary { op, arg, .. } => {
            let v = eval_static(arg, env)?;
            match op.as_str() {
                "-" => v.as_f64().map(|n| json!(-n)),
                "+" => v.as_f64().map(|n| json!(n)),
                "!" => Some(Value::Bool(!v.as_bool().unwrap_or(false))),
                _ => None,
            }
        }
        _ => None,
    }
}

fn parse_pin_type_map(
    expr: &Expr,
    env: &HashMap<String, EnvBinding>,
    scope_label: &str,
) -> Result<Vec<PortSpec>, String> {
    let Expr::Object { props, .. } = expr else {
        return Err(compile_err(
            &format!("{} inputs/outputs 必须是对象字面量", scope_label),
            expr.loc(),
        ));
    };
    let mut out = Vec::new();
    for prop in props {
        let ObjProp::KeyVal(key, val_expr, loc) = prop else {
            return Err(compile_err("引脚类型对象不支持展开语法", expr.loc()));
        };
        let val = eval_static(val_expr, env)
            .ok_or_else(|| compile_err(&format!("{}引脚类型必须是静态值", scope_label), *loc))?;
        if let Some(ty) = val.as_str() {
            out.push(PortSpec::new(&sanitize_id(key, "pin"), key, ty));
        } else if let Some(obj) = val.as_object() {
            let ty = obj
                .get("type")
                .and_then(|v| v.as_str())
                .ok_or_else(|| compile_err("引脚缺少 type", *loc))?;
            let label = obj
                .get("label")
                .and_then(|v| v.as_str())
                .unwrap_or(key);
            out.push(PortSpec::new(&sanitize_id(key, "pin"), label, ty));
        } else {
            return Err(compile_err("引脚类型声明无效", *loc));
        }
    }
    Ok(out)
}

fn detect_pause_branch_condition(
    test: &Expr,
    env: &HashMap<String, EnvBinding>,
) -> Option<(String, &'static str, &'static str)> {
    let (negated, inner) = match test {
        Expr::Unary { op, arg, .. } if op == "!" => (true, arg.as_ref()),
        other => (false, other),
    };
    if let Expr::Member {
        object, property, ..
    } = inner
    {
        if let Expr::Ident { name, .. } = object.as_ref() {
            if let Some(EnvBinding::Node {
                node_id, type_id, ..
            }) = env.get(name)
            {
                if type_id == "flow.pause" && (property == "approved" || property == "rejected") {
                    let is_approved = property == "approved";
                    let want_approved = if negated { !is_approved } else { is_approved };
                    return Some(if want_approved {
                        (node_id.clone(), "approved", "rejected")
                    } else {
                        (node_id.clone(), "rejected", "approved")
                    });
                }
            }
        }
    }
    None
}

struct ScopeBuilder<'a> {
    specs: &'a HashMap<String, NodeSpec>,
    plugin_aliases: &'a HashMap<String, PluginAliasMeta>,
    subgraph_defs: HashMap<String, SubgraphDef>,
    type_aliases: &'a HashMap<String, TsType>,
    pure_helpers: &'a [(String, String)],
    effect_roots: HashSet<String>,
    allow_missing: bool,
    is_subgraph: bool,
    return_target: ReturnTarget,
    output_id_override: Option<String>,
    inferred_outputs: Vec<PortSpec>,
    variables: Vec<VariableDef>,
    nodes: Vec<NodeInstance>,
    edges: Vec<Edge>,
    id_counts: HashMap<String, usize>,
    next_x: f64,
    next_y: f64,
}

impl<'a> ScopeBuilder<'a> {
    #[allow(clippy::too_many_arguments)]
    fn new(
        specs: &'a HashMap<String, NodeSpec>,
        plugin_aliases: &'a HashMap<String, PluginAliasMeta>,
        subgraph_defs: HashMap<String, SubgraphDef>,
        type_aliases: &'a HashMap<String, TsType>,
        pure_helpers: &'a [(String, String)],
        effect_roots: HashSet<String>,
        allow_missing: bool,
        is_subgraph: bool,
        output_id_override: Option<String>,
    ) -> Self {
        Self {
            specs,
            plugin_aliases,
            subgraph_defs,
            type_aliases,
            pure_helpers,
            effect_roots,
            allow_missing,
            is_subgraph,
            return_target: if is_subgraph {
                ReturnTarget::Subgraph
            } else {
                ReturnTarget::Workflow
            },
            output_id_override,
            inferred_outputs: Vec::new(),
            variables: Vec::new(),
            nodes: Vec::new(),
            edges: Vec::new(),
            id_counts: HashMap::new(),
            next_x: 80.0,
            next_y: 120.0,
        }
    }

    fn alloc_scoped_var(&mut self, name: &str, var_type: &str) -> String {
        let base = format!("var_{}", sanitize_id(name, "v"));
        let mut id = base.clone();
        let mut idx = 2usize;
        while self.variables.iter().any(|v| v.id == id) {
            id = format!("{}_{}", base, idx);
            idx += 1;
        }
        let mut display = name.to_string();
        let mut d_idx = 2usize;
        while self
            .variables
            .iter()
            .any(|v| v.name.eq_ignore_ascii_case(&display))
        {
            display = format!("{}_{}", name, d_idx);
            d_idx += 1;
        }
        self.variables.push(VariableDef {
            id: id.clone(),
            name: display,
            var_type: var_type.to_string(),
            default_value: Value::Null,
        });
        id
    }

    fn record_inferred_output(&mut self, id: &str, port_type: &str) {
        if !self.inferred_outputs.iter().any(|p| p.id == id) {
            self.inferred_outputs.push(PortSpec::new(id, id, port_type));
        }
    }

    fn node_has_output_pin(&self, node_id: &str, type_id: &str, pin: &str) -> bool {
        if let Some(spec) = self.specs.get(type_id) {
            if spec.outputs.iter().any(|p| p.id == pin && p.port_type != "Exec") {
                return true;
            }
            if spec.variable_access.is_some() && pin == "value" {
                return true;
            }
            if type_id == "flow.parallel"
                && pin.strip_prefix("result").is_some_and(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_digit()))
            {
                return true;
            }
            if spec.subgraph_role.as_deref() == Some("call") {
                if let Some(node) = self.nodes.iter().find(|n| n.id == node_id) {
                    if let Some(sg_id) = node.config.get("subgraphId").and_then(Value::as_str) {
                        if let Some(sg) = self.subgraph_defs.get(sg_id) {
                            if sg.outputs.iter().any(|p| p.id == pin) {
                                return true;
                            }
                        }
                    }
                }
            }
            if matches!(type_id, "flow.start" | "subgraph.input") {
                return true;
            }
            if let Some(node) = self.nodes.iter().find(|n| n.id == node_id) {
                if node.custom_outputs.iter().any(|p| p.id == pin) {
                    return true;
                }
            }
            false
        } else {
            // Missing plugin placeholder accepts any pin
            true
        }
    }

    fn helper_prelude_for(&self, used_names: &[String]) -> String {
        if self.pure_helpers.is_empty() {
            return String::new();
        }
        let mut needed: HashSet<String> = used_names.iter().cloned().collect();
        // Transitive closure across pure helpers
        loop {
            let mut added = false;
            for (hname, hcode) in self.pure_helpers {
                if needed.contains(hname) {
                    for (other_name, _) in self.pure_helpers {
                        if !needed.contains(other_name) && hcode.contains(other_name.as_str()) {
                            needed.insert(other_name.clone());
                            added = true;
                        }
                    }
                }
            }
            if !added {
                break;
            }
        }
        let mut buf = Vec::new();
        for (hname, hcode) in self.pure_helpers {
            if needed.contains(hname) {
                buf.push(hcode.clone());
            }
        }
        if buf.is_empty() {
            String::new()
        } else {
            format!("{}\n", buf.join("\n"))
        }
    }

    fn node_all_data_output_pins(&self, node_id: &str, type_id: &str) -> Vec<String> {
        let mut pins = Vec::new();
        if let Some(spec) = self.specs.get(type_id) {
            if spec.subgraph_role.as_deref() == Some("call") {
                if let Some(node) = self.nodes.iter().find(|n| n.id == node_id) {
                    if let Some(sg_id) = node.config.get("subgraphId").and_then(Value::as_str) {
                        if let Some(sg) = self.subgraph_defs.get(sg_id) {
                            for p in &sg.outputs {
                                if !pins.contains(&p.id) {
                                    pins.push(p.id.clone());
                                }
                            }
                        }
                    }
                }
                return pins;
            }
            for p in &spec.outputs {
                if p.port_type != "Exec" && p.id != "error" && !pins.contains(&p.id) {
                    pins.push(p.id.clone());
                }
            }
            if spec.variable_access.is_some() && !pins.iter().any(|p| p == "value") {
                pins.push("value".to_string());
            }
        }
        if let Some(node) = self.nodes.iter().find(|n| n.id == node_id) {
            for p in &node.custom_outputs {
                if !pins.contains(&p.id) {
                    pins.push(p.id.clone());
                }
            }
        }
        pins
    }

    /// Wires a single free identifier into a pure `code.script` node's input pins,
    /// projecting multi-output `EnvBinding::Node` handles to `{ pin: inputs.<pid>, ... }`
    /// whenever the JS expression/block accesses actual output pins (`csv.rows`, `ex.exists`, etc.).
    #[allow(clippy::too_many_arguments)]
    fn wire_pure_input_ident(
        &mut self,
        ident: &str,
        env: &HashMap<String, EnvBinding>,
        member_props: &HashMap<String, Vec<String>>,
        loc: Loc,
        used_pins: &mut HashSet<String>,
        custom_pins: &mut Vec<PortSpec>,
        wire_pairs: &mut Vec<(String, PinRef)>,
        destruct_parts: &mut Vec<String>,
        object_bindings: &mut Vec<String>,
        helper_refs: &mut Vec<String>,
    ) -> Result<(), String> {
        match env.get(ident) {
            Some(EnvBinding::PureHelper(h)) => {
                helper_refs.push(h.clone());
            }
            Some(EnvBinding::Pin { node_id, pin_id }) => {
                let pid = alloc_unique_pin(ident, used_pins);
                custom_pins.push(PortSpec::new(&pid, ident, "Any"));
                wire_pairs.push((
                    pid.clone(),
                    PinRef {
                        node_id: node_id.clone(),
                        pin_id: pin_id.clone(),
                    },
                ));
                destruct_parts.push(if pid == ident {
                    ident.to_string()
                } else {
                    format!("{}: {}", pid, ident)
                });
            }
            Some(EnvBinding::Node {
                node_id,
                type_id,
                default_pin,
            }) => {
                let matched_pins: Vec<String> = member_props
                    .get(ident)
                    .map(|props| {
                        props
                            .iter()
                            .filter(|p| self.node_has_output_pin(node_id, type_id, p))
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default();

                if !matched_pins.is_empty() {
                    let mut fields = Vec::with_capacity(matched_pins.len());
                    for pin in matched_pins {
                        let pid = alloc_unique_pin(&format!("{}_{}", ident, pin), used_pins);
                        custom_pins.push(PortSpec::new(&pid, &format!("{}.{}", ident, pin), "Any"));
                        wire_pairs.push((
                            pid.clone(),
                            PinRef {
                                node_id: node_id.clone(),
                                pin_id: pin.clone(),
                            },
                        ));
                        fields.push(format!("{}: inputs.{}", pin, pid));
                    }
                    object_bindings.push(format!("const {} = {{ {} }};", ident, fields.join(", ")));
                } else if let Some(pin_id) = default_pin {
                    let pid = alloc_unique_pin(ident, used_pins);
                    custom_pins.push(PortSpec::new(&pid, ident, "Any"));
                    wire_pairs.push((
                        pid.clone(),
                        PinRef {
                            node_id: node_id.clone(),
                            pin_id: pin_id.clone(),
                        },
                    ));
                    destruct_parts.push(if pid == ident {
                        ident.to_string()
                    } else {
                        format!("{}: {}", pid, ident)
                    });
                } else {
                    let all_pins = self.node_all_data_output_pins(node_id, type_id);
                    if !all_pins.is_empty() {
                        let mut fields = Vec::with_capacity(all_pins.len());
                        for pin in all_pins {
                            let pid = alloc_unique_pin(&format!("{}_{}", ident, pin), used_pins);
                            custom_pins.push(PortSpec::new(&pid, &format!("{}.{}", ident, pin), "Any"));
                            wire_pairs.push((
                                pid.clone(),
                                PinRef {
                                    node_id: node_id.clone(),
                                    pin_id: pin.clone(),
                                },
                            ));
                            fields.push(format!("{}: inputs.{}", pin, pid));
                        }
                        object_bindings
                            .push(format!("const {} = {{ {} }};", ident, fields.join(", ")));
                    }
                }
            }
            Some(EnvBinding::Var { var_id }) => {
                let mut vcfg = Map::new();
                vcfg.insert("variableId".to_string(), Value::String(var_id.clone()));
                let gid = self.add_node("data.variable.get", Some(ident), None, vcfg, loc)?;
                let pid = alloc_unique_pin(ident, used_pins);
                custom_pins.push(PortSpec::new(&pid, ident, "Any"));
                wire_pairs.push((
                    pid.clone(),
                    PinRef {
                        node_id: gid,
                        pin_id: "value".to_string(),
                    },
                ));
                destruct_parts.push(if pid == ident {
                    ident.to_string()
                } else {
                    format!("{}: {}", pid, ident)
                });
            }
            Some(EnvBinding::Static(sv)) => {
                let lit = self.materialize_literal(sv, loc)?;
                let pid = alloc_unique_pin(ident, used_pins);
                custom_pins.push(PortSpec::new(&pid, ident, "Any"));
                wire_pairs.push((pid.clone(), lit));
                destruct_parts.push(if pid == ident {
                    ident.to_string()
                } else {
                    format!("{}: {}", pid, ident)
                });
            }
            _ => {}
        }
        Ok(())
    }

    /// Lifts any pure JS expression into an embedded zero-I/O `code.script` (JS) node,
    /// wiring all referenced upstream bindings as custom input pins and threading `tails`.
    fn lift_pure_expr(
        &mut self,
        expr: &Expr,
        env: &HashMap<String, EnvBinding>,
        tails: &mut Vec<PinRef>,
        label_hint: Option<&str>,
    ) -> Result<PinRef, String> {
        let mut free = Vec::new();
        let mut seen = HashSet::new();
        let empty_locals = HashSet::new();
        collect_free_idents_expr(expr, &empty_locals, &mut free, &mut seen);
        let mut member_props = HashMap::new();
        collect_member_props_expr(expr, &empty_locals, &mut member_props);

        let mut custom_pins = Vec::new();
        let mut wire_pairs: Vec<(String, PinRef)> = Vec::new();
        let mut destruct_parts = Vec::new();
        let mut object_bindings = Vec::new();
        let mut used_pins: HashSet<String> = ["in", "done", "failed", "error", "input", "result"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let mut helper_refs = Vec::new();

        for ident in &free {
            self.wire_pure_input_ident(
                ident,
                env,
                &member_props,
                expr.loc(),
                &mut used_pins,
                &mut custom_pins,
                &mut wire_pairs,
                &mut destruct_parts,
                &mut object_bindings,
                &mut helper_refs,
            )?;
        }

        let mut code = String::new();
        code.push_str(&self.helper_prelude_for(&helper_refs));
        if !destruct_parts.is_empty() {
            code.push_str(&format!("const {{ {} }} = inputs;\n", destruct_parts.join(", ")));
        }
        for b in &object_bindings {
            code.push_str(b);
            code.push('\n');
        }
        code.push_str(&format!("return ({});", emit_js_expr(expr)));

        let mut cfg = Map::new();
        cfg.insert("language".to_string(), Value::String("javascript".to_string()));
        cfg.insert("code".to_string(), Value::String(code));
        cfg.insert("_autoPure".to_string(), Value::Bool(true));

        let meta = NodeMeta {
            custom: custom_pins,
            ..Default::default()
        };
        let label = label_hint.unwrap_or("计算表达式").to_string();
        let nid = self.add_node_meta(
            "code.script",
            label_hint.or(Some("eval")),
            Some(label),
            cfg,
            meta,
            false,
            expr.loc(),
        )?;
        self.connect_tails(tails, &nid);
        for (pin, src) in wire_pairs {
            self.add_edge(&src.node_id, &src.pin_id, &nid, &pin);
        }
        *tails = vec![PinRef {
            node_id: nid.clone(),
            pin_id: "done".to_string(),
        }];
        Ok(PinRef {
            node_id: nid,
            pin_id: "result".to_string(),
        })
    }

    /// Folds a contiguous sequence of pure TS statements into ONE `code.script` (JS) node,
    /// exporting all live-out variables as typed `customOutputs` pins.
    fn fold_pure_stmts(
        &mut self,
        pure_stmts: &[Stmt],
        following_stmts: &[Stmt],
        env: &mut HashMap<String, EnvBinding>,
        tails: &mut Vec<PinRef>,
    ) -> Result<(), String> {
        if pure_stmts.is_empty() {
            return Ok(());
        }
        let loc = match &pure_stmts[0] {
            Stmt::VarDecl { loc, .. }
            | Stmt::AssignStmt { loc, .. }
            | Stmt::ExprStmt { loc, .. }
            | Stmt::IfStmt { loc, .. }
            | Stmt::ForOfStmt { loc, .. }
            | Stmt::TryStmt { loc, .. } => *loc,
            _ => Loc { line: 1, col: 1 },
        };

        // 1. Collect live-in free identifiers & member accesses across pure_stmts
        let mut free_in = Vec::new();
        let mut seen_in = HashSet::new();
        let mut locals = HashSet::new();
        collect_free_idents_stmts(pure_stmts, &mut locals, &mut free_in, &mut seen_in);
        let mut member_props = HashMap::new();
        let mut prop_locals = HashSet::new();
        collect_member_props_stmts(pure_stmts, &mut prop_locals, &mut member_props);

        // 2. Collect variables declared at top level of pure_stmts and filter to live-outs
        let mut declared: Vec<(String, String)> = Vec::new(); // (name, wire_type)
        for s in pure_stmts {
            if let Stmt::VarDecl { target, ty, .. } = s {
                let wty = ty
                    .as_ref()
                    .map(|t| ts_type_to_wire_type(t, self.type_aliases))
                    .unwrap_or_else(|| "Any".to_string());
                for name in pattern_bound_names(target) {
                    if !declared.iter().any(|(n, _)| n == &name) {
                        declared.push((name, wty.clone()));
                    }
                }
            }
        }

        // Check which declared names are referenced in following_stmts
        let mut after_refs = Vec::new();
        let mut after_seen = HashSet::new();
        let mut after_locals = HashSet::new();
        collect_free_idents_stmts(following_stmts, &mut after_locals, &mut after_refs, &mut after_seen);
        let live_outs: Vec<(String, String)> = declared
            .iter()
            .filter(|(n, _)| after_seen.contains(n))
            .cloned()
            .collect();
        let effective_outs = if live_outs.is_empty() && !declared.is_empty() {
            declared.clone()
        } else {
            live_outs
        };

        // 3. Wire live-in bindings
        let mut custom_pins = Vec::new();
        let mut wire_pairs: Vec<(String, PinRef)> = Vec::new();
        let mut destruct_parts = Vec::new();
        let mut object_bindings = Vec::new();
        let mut used_pins: HashSet<String> = ["in", "done", "failed", "error", "input", "result"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let mut helper_refs = Vec::new();

        for ident in &free_in {
            self.wire_pure_input_ident(
                ident,
                env,
                &member_props,
                loc,
                &mut used_pins,
                &mut custom_pins,
                &mut wire_pairs,
                &mut destruct_parts,
                &mut object_bindings,
                &mut helper_refs,
            )?;
        }

        // 4. Emit JS code
        let mut code = String::new();
        code.push_str(&self.helper_prelude_for(&helper_refs));
        if !destruct_parts.is_empty() {
            code.push_str(&format!("const {{ {} }} = inputs;\n", destruct_parts.join(", ")));
        }
        for b in &object_bindings {
            code.push_str(b);
            code.push('\n');
        }
        for s in pure_stmts {
            code.push_str(&emit_js_stmt(s));
            code.push('\n');
        }
        let mut custom_outputs = Vec::new();
        if !effective_outs.is_empty() {
            let ret_fields: Vec<String> = effective_outs.iter().map(|(n, _)| n.clone()).collect();
            code.push_str(&format!("return {{ {} }};", ret_fields.join(", ")));
            for (n, wty) in &effective_outs {
                custom_outputs.push(PortSpec::new(n, n, wty));
            }
        }

        let title = if effective_outs.is_empty() {
            "纯逻辑计算".to_string()
        } else if effective_outs.len() == 1 {
            format!("计算 {}", effective_outs[0].0)
        } else {
            format!(
                "计算 {}",
                effective_outs
                    .iter()
                    .take(3)
                    .map(|(n, _)| n.as_str())
                    .collect::<Vec<_>>()
                    .join(" / ")
            )
        };
        let hint = effective_outs.first().map(|(n, _)| n.as_str()).unwrap_or("pure_block");

        let mut cfg = Map::new();
        cfg.insert("language".to_string(), Value::String("javascript".to_string()));
        cfg.insert("code".to_string(), Value::String(code.trim().to_string()));
        cfg.insert("_autoPure".to_string(), Value::Bool(true));

        let meta = NodeMeta {
            custom: custom_pins,
            custom_outputs,
            ..Default::default()
        };
        let nid = self.add_node_meta(
            "code.script",
            Some(hint),
            Some(title),
            cfg,
            meta,
            false,
            loc,
        )?;
        self.connect_tails(tails, &nid);
        for (pin, src) in wire_pairs {
            self.add_edge(&src.node_id, &src.pin_id, &nid, &pin);
        }
        *tails = vec![PinRef {
            node_id: nid.clone(),
            pin_id: "done".to_string(),
        }];
        for (n, _) in effective_outs {
            env.insert(
                n.clone(),
                EnvBinding::Pin {
                    node_id: nid.clone(),
                    pin_id: n,
                },
            );
        }
        Ok(())
    }

    /// Auto-projects fields from a JSON object output pin (e.g. `const { pass, score } = agent<...>(...)`).
    fn project_object_fields(
        &mut self,
        src: PinRef,
        props: &[(String, String)],
        env: &mut HashMap<String, EnvBinding>,
        tails: &mut Vec<PinRef>,
        loc: Loc,
    ) -> Result<(), String> {
        let mut custom_outputs = Vec::new();
        let mut ret_parts = Vec::new();
        for (key, alias) in props {
            let pid = sanitize_id(alias, "field");
            custom_outputs.push(PortSpec::new(&pid, alias, "Any"));
            ret_parts.push(format!("{}: (input ?? {{}})[{}]", pid, serde_json::to_string(key).unwrap_or_else(|_| format!("\"{}\"", key))));
        }
        let code = format!("return {{ {} }};", ret_parts.join(", "));
        let mut cfg = Map::new();
        cfg.insert("language".to_string(), Value::String("javascript".to_string()));
        cfg.insert("code".to_string(), Value::String(code));
        cfg.insert("_autoPure".to_string(), Value::Bool(true));
        let meta = NodeMeta {
            custom_outputs,
            ..Default::default()
        };
        let nid = self.add_node_meta(
            "code.script",
            Some("extract"),
            Some("解构字段".to_string()),
            cfg,
            meta,
            false,
            loc,
        )?;
        self.connect_tails(tails, &nid);
        self.add_edge(&src.node_id, &src.pin_id, &nid, "input");
        *tails = vec![PinRef {
            node_id: nid.clone(),
            pin_id: "done".to_string(),
        }];
        for (_, alias) in props {
            let pid = sanitize_id(alias, "field");
            env.insert(
                alias.clone(),
                EnvBinding::Pin {
                    node_id: nid.clone(),
                    pin_id: pid,
                },
            );
        }
        Ok(())
    }

    fn alloc_id(&mut self, hint: &str) -> String {
        let base = sanitize_id(hint, "node");
        let count = self.id_counts.entry(base.clone()).or_insert(0);
        *count += 1;
        if *count == 1 && !self.nodes.iter().any(|n| n.id == base) {
            base
        } else {
            let mut candidate = format!("{}_{}", base, *count);
            while self.nodes.iter().any(|n| n.id == candidate) {
                *count += 1;
                candidate = format!("{}_{}", base, *count);
            }
            candidate
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn add_node_meta(
        &mut self,
        type_id: &str,
        id_hint: Option<&str>,
        name: Option<String>,
        config: Map<String, Value>,
        meta: NodeMeta,
        fallback_pure: bool,
        loc: Loc,
    ) -> Result<String, String> {
        if !self.allow_missing && !self.specs.contains_key(type_id) {
            return Err(compile_err(&format!("未知节点类型：{}", type_id), loc));
        }
        let chosen_id_hint = meta.id.as_deref().or(id_hint).unwrap_or(type_id);
        let id = self.alloc_id(chosen_id_hint);
        let is_pure = self
            .specs
            .get(type_id)
            .map(|s| s.mode == NodeMode::Pure)
            .unwrap_or(fallback_pure);
        let (x, y) = if is_pure {
            (self.next_x, self.next_y + 160.0)
        } else {
            let pos = (self.next_x, self.next_y);
            self.next_x += 240.0;
            pos
        };
        let default_ver = self.specs.get(type_id).map(|s| s.version).unwrap_or(1);
        let final_name = meta
            .name
            .or(name)
            .filter(|s| !s.trim().is_empty());
        self.nodes.push(NodeInstance {
            id: id.clone(),
            type_id: type_id.to_string(),
            version: meta.version.unwrap_or(default_ver),
            x,
            y,
            name: final_name,
            breakpoint: if meta.breakpoint == Some(true) {
                Some(true)
            } else {
                None
            },
            config,
            custom: meta.custom,
            custom_outputs: meta.custom_outputs,
            pin_labels: None,
            extra: Map::new(),
        });
        Ok(id)
    }

    fn add_node(
        &mut self,
        type_id: &str,
        id_hint: Option<&str>,
        name: Option<String>,
        config: Map<String, Value>,
        loc: Loc,
    ) -> Result<String, String> {
        self.add_node_meta(type_id, id_hint, name, config, NodeMeta::default(), false, loc)
    }

    fn add_edge(&mut self, from_node: &str, from_pin: &str, to_node: &str, to_pin: &str) {
        if self.edges.iter().any(|e| {
            e.from.node_id == from_node
                && e.from.pin_id == from_pin
                && e.to.node_id == to_node
                && e.to.pin_id == to_pin
        }) {
            return;
        }
        self.edges.push(Edge {
            from: PinRef {
                node_id: from_node.to_string(),
                pin_id: from_pin.to_string(),
            },
            to: PinRef {
                node_id: to_node.to_string(),
                pin_id: to_pin.to_string(),
            },
        });
    }

    fn connect_tails(&mut self, tails: &[PinRef], to_node: &str) {
        for t in tails {
            self.add_edge(&t.node_id, &t.pin_id, to_node, "in");
        }
    }

    fn alloc_dynamic_pin(&self, nid: &str, raw_key: &str, reserved: &HashMap<String, bool>) -> String {
        let base = sanitize_id(raw_key, "arg");
        let is_taken = |cand: &str| {
            cand == "in"
                || cand == "done"
                || reserved.contains_key(cand)
                || self
                    .nodes
                    .iter()
                    .find(|n| n.id == nid)
                    .is_some_and(|n| n.custom.iter().any(|p| p.id == cand && p.label != raw_key))
        };
        if !is_taken(&base) {
            return base;
        }
        let mut idx = 1usize;
        loop {
            let cand = format!("{base}_{idx}");
            if !is_taken(&cand) {
                return cand;
            }
            idx += 1;
        }
    }

    fn ensure_custom_pin(&mut self, nid: &str, pin_id: &str, label: &str) {
        if let Some(node) = self.nodes.iter_mut().find(|n| n.id == nid) {
            if !node.custom.iter().any(|p| p.id == pin_id) {
                node.custom.push(PortSpec::new(pin_id, label, "Any"));
            }
        }
    }

    fn set_node_config(&mut self, nid: &str, key: String, val: Value) {
        if let Some(node) = self.nodes.iter_mut().find(|n| n.id == nid) {
            node.config.insert(key, val);
        }
    }

    fn apply_param_object(
        &mut self,
        nid: &str,
        type_id: &str,
        obj_expr: Option<&Expr>,
        env: &HashMap<String, EnvBinding>,
        extra_inputs: &[PortSpec],
        tails: &mut Vec<PinRef>,
    ) -> Result<(), String> {
        let Some(Expr::Object { props, .. }) = obj_expr else {
            return Ok(());
        };
        let spec = self.specs.get(type_id);
        let dynamic_inputs = spec.map(|s| s.dynamic_inputs).unwrap_or(false);
        let mut known_inputs: HashMap<String, bool> = HashMap::new(); // pin_id -> accepts_multiple
        if let Some(s) = spec {
            for p in &s.inputs {
                if p.port_type != "Exec" {
                    known_inputs.insert(p.id.clone(), p.multiple.unwrap_or(false));
                }
            }
            if s.variable_access.as_deref() == Some("set") {
                known_inputs.insert("value".to_string(), false);
            }
        }
        let mut declared_custom_or_extra: HashSet<String> = HashSet::new();
        for p in extra_inputs {
            if p.port_type != "Exec" {
                known_inputs.insert(p.id.clone(), p.multiple.unwrap_or(false));
                declared_custom_or_extra.insert(p.id.clone());
            }
        }
        // Also register already-declared custom pins on the node
        if let Some(node) = self.nodes.iter().find(|n| n.id == nid) {
            for p in &node.custom {
                known_inputs.insert(p.id.clone(), p.multiple.unwrap_or(false));
                declared_custom_or_extra.insert(p.id.clone());
            }
        }

        for prop in props {
            let ObjProp::KeyVal(raw_k, v_expr, v_loc) = prop else {
                continue;
            };
            if is_meta_key(spec, raw_k)
                && !(matches!(raw_k.as_str(), "name" | "version")
                    && declared_custom_or_extra.contains(raw_k.as_str()))
            {
                continue;
            }
            if matches!(v_expr, Expr::Undefined { .. }) {
                continue;
            }
            // Ergonomic v2 `tools: { askUser: true, blueprints: [...] }` on ai.agent
            if type_id == "ai.agent" && raw_k == "tools" {
                if let Some(Value::Object(tmap)) = eval_static(v_expr, env) {
                    if tmap.get("askUser").and_then(Value::as_bool) == Some(true) {
                        self.set_node_config(
                            nid,
                            "interactionMode".to_string(),
                            Value::String("ask-when-needed".to_string()),
                        );
                    }
                    if let Some(bps) = tmap.get("blueprints").and_then(Value::as_array) {
                        self.set_node_config(
                            nid,
                            "blueprintTools".to_string(),
                            Value::String("listed-review".to_string()),
                        );
                        self.set_node_config(
                            nid,
                            "blueprintPaths".to_string(),
                            Value::Array(bps.clone()),
                        );
                    }
                    if let Some(mode) = tmap.get("blueprintTools").and_then(Value::as_str) {
                        self.set_node_config(
                            nid,
                            "blueprintTools".to_string(),
                            Value::String(mode.to_string()),
                        );
                    }
                }
                continue;
            }
            // Ergonomic v2 `schema: { ... }` / object `outputSchema` on ai.agent
            if type_id == "ai.agent" && (raw_k == "schema" || raw_k == "outputSchema") {
                if let Some(static_v) = eval_static(v_expr, env) {
                    let schema_str = match static_v {
                        Value::String(s) => s,
                        other => serde_json::to_string(&other).unwrap_or_default(),
                    };
                    self.set_node_config(
                        nid,
                        "outputSchema".to_string(),
                        Value::String(schema_str),
                    );
                    if raw_k == "schema" {
                        self.set_node_config(
                            nid,
                            "outputFormat".to_string(),
                            Value::String("json-schema".to_string()),
                        );
                    }
                    continue;
                }
            }
            // Ergonomic v2 `ext: ["png", "jpg"]` -> "png,jpg" on file.list-dir
            if type_id == "file.list-dir" && (raw_k == "ext" || raw_k == "extensions") {
                if let Some(Value::Array(arr)) = eval_static(v_expr, env) {
                    let joined = arr
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(",");
                    self.set_node_config(nid, "extensions".to_string(), Value::String(joined));
                    continue;
                }
            }

            let mapped_owned: Option<String> = spec
                .and_then(|s| s.script_param_aliases.get(raw_k.as_str()).cloned());
            let k: &str = match mapped_owned.as_deref() {
                Some(m) => m,
                None => map_param_alias(type_id, raw_k),
            };
            let is_multi = known_inputs.get(k).copied().unwrap_or(false);

            // Multi-wire array expansion: e.g. bp.list({ images: [ref1, ref2] })
            if let Expr::Array { elements, .. } = v_expr {
                let has_spread = elements.iter().any(|e| matches!(e, Expr::Spread { .. }));
                if !has_spread && is_multi {
                    for el in elements {
                        let r = self.resolve_value_ref(el, env, tails)?;
                        self.add_edge(&r.node_id, &r.pin_id, nid, k);
                    }
                    continue;
                }
                if !has_spread && eval_static(v_expr, env).is_none() && k != "cmd" {
                    // Dynamic array passed to a single-wire pin (e.g. images: [inp.image]) -> materialize data.list
                    let list_id = self.add_node("data.list", Some("list"), None, Map::new(), *v_loc)?;
                    for el in elements {
                        let r = self.resolve_value_ref(el, env, tails)?;
                        self.add_edge(&r.node_id, &r.pin_id, &list_id, "images");
                    }
                    let target_pin = if known_inputs.contains_key(k) || spec.is_none() {
                        k.to_string()
                    } else if dynamic_inputs {
                        let pid = self.alloc_dynamic_pin(nid, raw_k, &known_inputs);
                        self.ensure_custom_pin(nid, &pid, raw_k);
                        known_inputs.insert(pid.clone(), false);
                        pid
                    } else {
                        k.to_string()
                    };
                    self.add_edge(&list_id, "items", nid, &target_pin);
                    continue;
                }
            }

            if let Some(static_v) = eval_static(v_expr, env) {
                if type_id == "flow.subgraph" && known_inputs.contains_key(k) {
                    let lit_ref = self.materialize_literal(&static_v, *v_loc)?;
                    self.add_edge(&lit_ref.node_id, &lit_ref.pin_id, nid, k);
                } else {
                    self.set_node_config(nid, k.to_string(), static_v);
                }
            } else {
                let r = self.resolve_value_ref(v_expr, env, tails)?;
                let target_pin = if known_inputs.contains_key(k) || spec.is_none() {
                    k.to_string()
                } else if dynamic_inputs {
                    let pid = self.alloc_dynamic_pin(nid, raw_k, &known_inputs);
                    self.ensure_custom_pin(nid, &pid, raw_k);
                    known_inputs.insert(pid.clone(), false);
                    pid
                } else {
                    k.to_string()
                };
                self.add_edge(&r.node_id, &r.pin_id, nid, &target_pin);
            }
        }
        Ok(())
    }

    fn resolve_value_ref(
        &mut self,
        expr: &Expr,
        env: &HashMap<String, EnvBinding>,
        tails: &mut Vec<PinRef>,
    ) -> Result<PinRef, String> {
        match expr {
            Expr::Ident { name, loc } => match env.get(name) {
                Some(EnvBinding::Pin { node_id, pin_id }) => Ok(PinRef {
                    node_id: node_id.clone(),
                    pin_id: pin_id.clone(),
                }),
                Some(EnvBinding::Node {
                    node_id,
                    default_pin: Some(pin_id),
                    ..
                }) => Ok(PinRef {
                    node_id: node_id.clone(),
                    pin_id: pin_id.clone(),
                }),
                Some(EnvBinding::Node {
                    default_pin: None, ..
                }) => self.lift_pure_expr(expr, env, tails, Some(name)),
                Some(EnvBinding::Var { var_id }) => {
                    let mut vcfg = Map::new();
                    vcfg.insert("variableId".to_string(), Value::String(var_id.clone()));
                    let gid = self.add_node("data.variable.get", Some(name), None, vcfg, *loc)?;
                    Ok(PinRef {
                        node_id: gid,
                        pin_id: "value".to_string(),
                    })
                }
                Some(EnvBinding::Static(v)) => self.materialize_literal(v, *loc),
                _ => Err(compile_err(&format!("未定义的引用：{}", name), *loc)),
            },
            Expr::Member {
                object,
                property,
                optional: false,
                ..
            } => {
                if let Expr::Ident { name, .. } = object.as_ref() {
                    if let Some(EnvBinding::Node {
                        node_id, type_id, ..
                    }) = env.get(name)
                    {
                        if self.node_has_output_pin(node_id, type_id, property) {
                            return Ok(PinRef {
                                node_id: node_id.clone(),
                                pin_id: property.clone(),
                            });
                        }
                    }
                }
                // Deep property access (a.b.c), field access on a Pin/JSON node (report.score), etc. -> auto-lift pure JS!
                self.lift_pure_expr(expr, env, tails, Some(property))
            }
            Expr::Literal { value, loc } => self.materialize_literal(value, *loc),
            Expr::Template { parts, loc } => {
                let mut tpl = String::new();
                let mut expr_refs: Vec<(String, PinRef)> = Vec::new();
                let mut custom_pins: Vec<PortSpec> = Vec::new();
                let mut expr_idx = 0usize;
                for part in parts {
                    match part {
                        TemplatePart::Text(t) => tpl.push_str(t),
                        TemplatePart::Expr(e) => {
                            let r = self.resolve_value_ref(e, env, tails)?;
                            let pin_id = match expr_idx {
                                0 => "a".to_string(),
                                1 => "b".to_string(),
                                n => {
                                    let pid = format!("v{}", n);
                                    custom_pins.push(PortSpec::new(&pid, &pid, "Any"));
                                    pid
                                }
                            };
                            expr_idx += 1;
                            tpl.push_str(&format!("{{{{{}}}}}", pin_id));
                            expr_refs.push((pin_id, r));
                        }
                    }
                }
                let mut cfg = Map::new();
                cfg.insert("template".to_string(), Value::String(tpl));
                let meta = NodeMeta {
                    custom: custom_pins,
                    ..Default::default()
                };
                let nid = self.add_node_meta("text.template", Some("tpl"), None, cfg, meta, true, *loc)?;
                for (pid, src) in expr_refs {
                    self.add_edge(&src.node_id, &src.pin_id, &nid, &pid);
                }
                Ok(PinRef {
                    node_id: nid,
                    pin_id: "text".to_string(),
                })
            }
            Expr::Array { elements, loc } => {
                if let Some(sv) = eval_static(expr, env) {
                    return self.materialize_literal(&sv, *loc);
                }
                if elements.iter().any(|e| matches!(e, Expr::Spread { .. })) {
                    return self.lift_pure_expr(expr, env, tails, Some("array"));
                }
                let list_id = self.add_node("data.list", Some("list"), None, Map::new(), *loc)?;
                for el in elements {
                    let r = self.resolve_value_ref(el, env, tails)?;
                    self.add_edge(&r.node_id, &r.pin_id, &list_id, "images");
                }
                Ok(PinRef {
                    node_id: list_id,
                    pin_id: "items".to_string(),
                })
            }
            Expr::Binary {
                op,
                left,
                right,
                loc,
            } => {
                if matches!(op.as_str(), "+" | "-" | "*" | "/" | "%" | ">" | ">=" | "<" | "<=")
                    && !matches!(left.as_ref(), Expr::Literal { value: Value::String(_), .. })
                    && !matches!(right.as_ref(), Expr::Literal { value: Value::String(_), .. })
                {
                    // Check if both operands are simple direct pins/numbers (preserve legacy pure node path)
                    let simple_operand = |e: &Expr| match e {
                        Expr::Literal { value: Value::Number(_), .. } => true,
                        Expr::Ident { name, .. } => matches!(
                            env.get(name),
                            Some(EnvBinding::Pin { .. } | EnvBinding::Node { .. } | EnvBinding::Static(Value::Number(_)))
                        ),
                        Expr::Member { object, property, optional: false, .. } => {
                            if let Expr::Ident { name, .. } = object.as_ref() {
                                if let Some(EnvBinding::Node { node_id, type_id, .. }) = env.get(name) {
                                    return self.node_has_output_pin(node_id, type_id, property);
                                }
                            }
                            false
                        }
                        _ => false,
                    };
                    if simple_operand(left) && simple_operand(right) {
                        let lref = self.resolve_value_ref(left, env, tails)?;
                        let rref = self.resolve_value_ref(right, env, tails)?;
                        let type_id = if matches!(op.as_str(), "+" | "-" | "*" | "/" | "%") {
                            "data.add"
                        } else {
                            "data.greater"
                        };
                        let mut cfg = Map::new();
                        cfg.insert("op".to_string(), Value::String(op.clone()));
                        let nid = self.add_node(type_id, None, None, cfg, *loc)?;
                        self.add_edge(&lref.node_id, &lref.pin_id, &nid, "a");
                        self.add_edge(&rref.node_id, &rref.pin_id, &nid, "b");
                        return Ok(PinRef {
                            node_id: nid,
                            pin_id: "value".to_string(),
                        });
                    }
                }
                // All other binary ops (`&&`, `||`, `??`, `===`, `!==`, string `+`, complex operands) -> auto-lift pure JS!
                self.lift_pure_expr(expr, env, tails, None)
            }
            Expr::Call { .. } => {
                if expr_has_effect(expr, &self.effect_roots) {
                    let (nid, type_id, next_tails, def_override) =
                        self.compile_bp_call(expr, env, tails, None)?;
                    *tails = next_tails;
                    let pin = def_override
                        .or_else(|| default_output_pin(&type_id, self.specs.get(&type_id)))
                        .ok_or_else(|| compile_err("该节点没有默认数据输出引脚", expr.loc()))?;
                    Ok(PinRef {
                        node_id: nid,
                        pin_id: pin,
                    })
                } else {
                    // Pure JS function/method call (e.g. `JSON.stringify(x)`, `images.filter(...)`, pure helper fn)
                    self.lift_pure_expr(expr, env, tails, None)
                }
            }
            _ => {
                if let Some(v) = eval_static(expr, env) {
                    return self.materialize_literal(&v, expr.loc());
                }
                // Any other dynamic pure JS expression (Object literal with live vars, Spread, Unary !, Conditional, Index, OptionalMember, NewExpr, Regex)
                self.lift_pure_expr(expr, env, tails, None)
            }
        }
    }

    fn materialize_literal(&mut self, value: &Value, loc: Loc) -> Result<PinRef, String> {
        match value {
            Value::String(s) => {
                let mut cfg = Map::new();
                cfg.insert("text".to_string(), Value::String(s.clone()));
                let nid = self.add_node("data.text", Some("text"), None, cfg, loc)?;
                Ok(PinRef {
                    node_id: nid,
                    pin_id: "text".to_string(),
                })
            }
            Value::Number(n) => {
                let mut cfg = Map::new();
                cfg.insert("value".to_string(), Value::Number(n.clone()));
                let nid = self.add_node("data.number", Some("num"), None, cfg, loc)?;
                Ok(PinRef {
                    node_id: nid,
                    pin_id: "value".to_string(),
                })
            }
            Value::Bool(b) => {
                let mut cfg = Map::new();
                cfg.insert("value".to_string(), Value::Bool(*b));
                let nid = self.add_node("data.boolean", Some("bool"), None, cfg, loc)?;
                Ok(PinRef {
                    node_id: nid,
                    pin_id: "value".to_string(),
                })
            }
            other => {
                let mut cfg = Map::new();
                cfg.insert(
                    "text".to_string(),
                    Value::String(serde_json::to_string(other).unwrap_or_else(|_| "null".to_string())),
                );
                let nid = self.add_node("json.parse", Some("json"), None, cfg, loc)?;
                Ok(PinRef {
                    node_id: nid,
                    pin_id: "document".to_string(),
                })
            }
        }
    }

    fn compile_bp_call(
        &mut self,
        expr: &Expr,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        var_hint: Option<&str>,
    ) -> Result<(String, String, Vec<PinRef>, Option<String>), String> {
        let Expr::Call {
            callee,
            type_args,
            args,
            loc,
        } = expr
        else {
            return Err(compile_err("期望节点或能力调用", expr.loc()));
        };

        let mut work_tails = tails.to_vec();
        let mut preset_cfg: Vec<(String, Value)> = Vec::new();
        let mut def_out_override: Option<String> = None;
        let mut is_map_foreach = false;
        let mut is_v2_agent = false;

        let (method, explicit_type_id, mut fallback_pure) = match callee.as_ref() {
            Expr::Member {
                object, property, ..
            } => {
                if let Expr::Ident { name, .. } = object.as_ref() {
                    match env.get(name) {
                        Some(EnvBinding::Bp) => {
                            if property == "draft" {
                                let (a, b, c) = self.compile_draft(args, env, &work_tails, *loc)?;
                                return Ok((a, b, c, None));
                            }
                            if property == "wire" {
                                let (a, b, c) = self.compile_wire(args, env, &work_tails, *loc)?;
                                return Ok((a, b, c, None));
                            }
                            if property == "branch" {
                                let (a, b, c) =
                                    self.compile_branch(args, var_hint, env, &work_tails, *loc)?;
                                return Ok((a, b, c, None));
                            }
                            if property == "transform" {
                                let (a, b, c) =
                                    self.compile_transform(args, var_hint, env, &work_tails, *loc)?;
                                return Ok((a, b, c, None));
                            }
                            if property == "call" {
                                let (a, b, c) =
                                    self.compile_call_subgraph(args, var_hint, env, &work_tails, *loc)?;
                                return Ok((a, b, c, None));
                            }
                            if property == "onTrigger" {
                                let type_str = args
                                    .first()
                                    .and_then(|e| eval_static(e, env))
                                    .and_then(|v| v.as_str().map(|s| s.to_string()))
                                    .ok_or_else(|| {
                                        compile_err(
                                            "bp.onTrigger 第一个参数必须是触发器节点 typeId 字符串",
                                            *loc,
                                        )
                                    })?;
                                let (a, b, c) = self.compile_trigger(
                                    &type_str,
                                    "onTrigger",
                                    &args[1..],
                                    var_hint,
                                    env,
                                    &work_tails,
                                    *loc,
                                )?;
                                return Ok((a, b, c, None));
                            }
                            if property == "node" || property == "pure" {
                                let type_str = args
                                    .first()
                                    .and_then(|e| eval_static(e, env))
                                    .and_then(|v| v.as_str().map(|s| s.to_string()))
                                    .ok_or_else(|| {
                                        compile_err(
                                            &format!(
                                                "bp.{}(...) 第一个参数必须是节点 typeId 字符串",
                                                property
                                            ),
                                            *loc,
                                        )
                                    })?;
                                (property.as_str(), Some(type_str), property == "pure")
                            } else {
                                (property.as_str(), None, false)
                            }
                        }
                        Some(EnvBinding::Namespace(ns)) => {
                            if ns == "flow" && property == "onTrigger" {
                                let type_str = args
                                    .first()
                                    .and_then(|e| eval_static(e, env))
                                    .and_then(|v| v.as_str().map(|s| s.to_string()))
                                    .ok_or_else(|| {
                                        compile_err(
                                            "flow.onTrigger 第一个参数必须是触发器节点 typeId 字符串",
                                            *loc,
                                        )
                                    })?;
                                let (a, b, c) = self.compile_trigger(
                                    &type_str,
                                    "onTrigger",
                                    &args[1..],
                                    var_hint,
                                    env,
                                    &work_tails,
                                    *loc,
                                )?;
                                return Ok((a, b, c, None));
                            }
                            if ns == "flow" && property == "branch" {
                                let (a, b, c) =
                                    self.compile_branch(args, var_hint, env, &work_tails, *loc)?;
                                return Ok((a, b, c, None));
                            }
                            let Some(cap) = resolve_namespace_method(ns, property) else {
                                return Err(compile_err(
                                    &format!("未知的 bp 命名空间方法：{}.{}", ns, property),
                                    *loc,
                                ));
                            };
                            preset_cfg = cap.preset_config;
                            def_out_override = cap.default_output_override;
                            is_map_foreach = cap.is_map_foreach;
                            is_v2_agent = cap.is_v2_agent;
                            (property.as_str(), Some(cap.type_id), cap.is_pure_node)
                        }
                        Some(EnvBinding::PluginNamespace(plugin_ns)) => {
                            let tid = format!("{}.{}", plugin_ns, property);
                            (property.as_str(), Some(tid), false)
                        }
                        _ => {
                            return Err(compile_err(&format!("未知调用对象：{}", name), *loc));
                        }
                    }
                } else {
                    return Err(compile_err("不支持的调用表达式", *loc));
                }
            }
            Expr::Ident { name, .. } => match env.get(name).cloned() {
                Some(EnvBinding::Subgraph { id }) => {
                    return self.compile_direct_subgraph_call(
                        &id,
                        name,
                        args,
                        var_hint,
                        env,
                        &mut work_tails,
                        *loc,
                    );
                }
                Some(EnvBinding::ExternalBlueprint { path }) => {
                    return self.compile_external_import_call(
                        &path,
                        name,
                        args,
                        var_hint,
                        env,
                        &mut work_tails,
                        *loc,
                    );
                }
                Some(EnvBinding::BuiltinFn(fn_name)) => {
                    let Some(cap) = resolve_direct_bp_fn(&fn_name) else {
                        return Err(compile_err(&format!("未知内置能力：{}", fn_name), *loc));
                    };
                    preset_cfg = cap.preset_config;
                    def_out_override = cap.default_output_override;
                    is_map_foreach = cap.is_map_foreach;
                    is_v2_agent = cap.is_v2_agent;
                    (name.as_str(), Some(cap.type_id), cap.is_pure_node)
                }
                Some(EnvBinding::PluginNode(tid)) => (name.as_str(), Some(tid), false),
                _ => return Err(compile_err(&format!("不支持直接调用 {}", name), *loc)),
            },
            _ => return Err(compile_err("不支持的调用表达式", *loc)),
        };

        let mut fallback_trigger = false;
        let type_id = if let Some(tid) = explicit_type_id {
            tid
        } else if let Some(tid) = resolve_builtin_alias(method) {
            tid.to_string()
        } else if let Some(tid) = crate::engine::resolve_alias_in_specs(self.specs, method) {
            tid
        } else if self.allow_missing {
            if let Some(fb) = self.plugin_aliases.get(method) {
                fallback_pure = fb.pure;
                fallback_trigger = fb.trigger;
                fb.type_id.clone()
            } else {
                return Err(compile_err(&format!("未知蓝图节点别名：bp.{}", method), *loc));
            }
        } else {
            return Err(compile_err(&format!("未知蓝图节点别名：bp.{}", method), *loc));
        };

        // Trigger callback form: bp.onGit("...", { ... }, (ev) => { ... })
        if (self.specs.get(&type_id).map(|s| s.trigger).unwrap_or(false) || fallback_trigger)
            && matches!(args.last(), Some(Expr::ArrowFn { .. }))
        {
            let (a, b, c) =
                self.compile_trigger(&type_id, method, args, var_hint, env, &work_tails, *loc)?;
            return Ok((a, b, c, None));
        }

        let mut arg_idx = if method == "node" || method == "pure" {
            1
        } else {
            0
        };
        let mut node_name: Option<String> = None;
        if let Some(Expr::Literal {
            value: Value::String(s),
            ..
        }) = args.get(arg_idx)
        {
            let is_literal_node = matches!(type_id.as_str(), "data.text" | "json.parse");
            if !is_literal_node || args.len() > arg_idx + 1 {
                node_name = Some(s.clone());
                arg_idx += 1;
            }
        }

        // Control-flow special forms: forEach / map, forRange, parallel, retry
        if type_id == "flow.for-range"
            && args[arg_idx..].iter().any(|a| matches!(a, Expr::ArrowFn { .. }))
        {
            let (a, b, c, yielded) = self.compile_for_range(
                args,
                arg_idx,
                node_name,
                var_hint,
                env,
                &work_tails,
                *loc,
            )?;
            let def = if yielded { Some("results".to_string()) } else { None };
            return Ok((a, b, c, def));
        }
        if type_id == "flow.foreach"
            && args[arg_idx..].iter().any(|a| matches!(a, Expr::ArrowFn { .. }))
        {
            let (a, b, c, yielded) = self.compile_for_each(
                args,
                arg_idx,
                node_name,
                var_hint,
                env,
                &work_tails,
                *loc,
            )?;
            let def = if is_map_foreach || yielded {
                Some("results".to_string())
            } else {
                None
            };
            return Ok((a, b, c, def));
        }
        if type_id == "flow.parallel"
            && args[arg_idx..].iter().any(|a| matches!(a, Expr::Array { .. }))
        {
            let (a, b, c) = self.compile_parallel(
                args,
                arg_idx,
                node_name,
                var_hint,
                env,
                &work_tails,
                *loc,
            )?;
            return Ok((a, b, c, Some("results".to_string())));
        }
        if type_id == "flow.retry"
            && args[arg_idx..].iter().any(|a| matches!(a, Expr::ArrowFn { .. }))
        {
            let (a, b, c) =
                self.compile_retry(args, arg_idx, node_name, var_hint, env, &work_tails, *loc)?;
            return Ok((a, b, c, Some("result".to_string())));
        }

        let spec = self.specs.get(&type_id);
        let obj_arg = args.get(arg_idx).filter(|a| matches!(a, Expr::Object { .. }));
        let meta = extract_meta_from_obj(obj_arg, env, spec);

        let mut init_cfg = Map::new();
        for (pk, pv) in preset_cfg {
            init_cfg.insert(pk, pv);
        }
        match (type_id.as_str(), method) {
            ("code.script", "python") => {
                init_cfg.insert("language".into(), Value::String("python".into()));
            }
            ("file.ops", "exists") => {
                init_cfg.insert("op".into(), Value::String("exists".into()));
            }
            ("file.ops", "copyFile") => {
                init_cfg.insert("op".into(), Value::String("copy".into()));
            }
            ("file.ops", "moveFile") => {
                init_cfg.insert("op".into(), Value::String("move".into()));
            }
            ("file.ops", "removeFile") => {
                init_cfg.insert("op".into(), Value::String("remove".into()));
            }
            ("file.ops", "mkdir") => {
                init_cfg.insert("op".into(), Value::String("mkdir".into()));
            }
            ("file.archive", "unzip") => {
                init_cfg.insert("action".into(), Value::String("unzip".into()));
            }
            _ => {}
        }

        // Apply TypeScript generic type contract on `agent<T>(...)`
        if type_id == "ai.agent" {
            if let Some(ty) = type_args.first() {
                if is_image_type(ty, self.type_aliases) {
                    init_cfg.insert("outputFormat".into(), Value::String("image".into()));
                    def_out_override = Some("generatedImage".into());
                } else if is_image_array_type(ty, self.type_aliases) {
                    init_cfg.insert("outputFormat".into(), Value::String("image".into()));
                    def_out_override = Some("generatedImages".into());
                } else if is_text_type(ty, self.type_aliases) {
                    init_cfg.insert("outputFormat".into(), Value::String("text".into()));
                    def_out_override = Some("response".into());
                } else if is_generic_json_type(ty, self.type_aliases) {
                    init_cfg.insert("outputFormat".into(), Value::String("json".into()));
                    def_out_override = Some("json".into());
                } else {
                    let schema = ts_type_to_json_schema(ty, self.type_aliases);
                    init_cfg.insert("outputFormat".into(), Value::String("json-schema".into()));
                    init_cfg.insert(
                        "outputSchema".into(),
                        Value::String(serde_json::to_string(&schema).unwrap_or_default()),
                    );
                    def_out_override = Some("json".into());
                }
            }
            if is_v2_agent {
                init_cfg.insert("authMode".into(), Value::String("auto".into()));
            }
        }

        let nid = self.add_node_meta(
            &type_id,
            var_hint,
            node_name,
            init_cfg,
            meta,
            fallback_pure,
            *loc,
        )?;

        if let Some(arg) = args.get(arg_idx) {
            match arg {
                Expr::Object { .. } => {
                    self.apply_param_object(&nid, &type_id, Some(arg), env, &[], &mut work_tails)?;
                }
                single_expr => {
                    let primary_pin = self
                        .specs
                        .get(&type_id)
                        .and_then(|s| s.inputs.iter().find(|p| p.port_type != "Exec").map(|p| p.id.clone()));
                    if let Some(static_v) = eval_static(single_expr, env) {
                        let key = match type_id.as_str() {
                            "data.text" => "text",
                            "data.number" | "data.boolean" => "value",
                            _ => primary_pin.as_deref().unwrap_or("value"),
                        };
                        self.set_node_config(&nid, key.to_string(), static_v);
                    } else if let Some(pin) = primary_pin {
                        let r = self.resolve_value_ref(single_expr, env, &mut work_tails)?;
                        self.add_edge(&r.node_id, &r.pin_id, &nid, &pin);
                    }
                }
            }
        }

        // If `schema: { ... }` was passed in params on v2 agent, default output is `json`
        if type_id == "ai.agent" && def_out_override.is_none() {
            if let Some(node) = self.nodes.iter().find(|n| n.id == nid) {
                if node.config.get("outputFormat").and_then(Value::as_str) == Some("json-schema")
                    && is_v2_agent
                {
                    def_out_override = Some("json".into());
                }
            }
        }

        let is_pure = self
            .specs
            .get(&type_id)
            .map(|s| s.mode == NodeMode::Pure)
            .unwrap_or(fallback_pure);
        let is_entry = self.specs.get(&type_id).map(|s| s.entry).unwrap_or(false);
        let next_tails = if is_pure {
            work_tails
        } else {
            if !is_entry {
                self.connect_tails(&work_tails, &nid);
            }
            let exit_pin = self
                .specs
                .get(&type_id)
                .and_then(|s| {
                    if s.outputs.iter().any(|p| p.id == "done" && p.port_type == "Exec") {
                        Some("done".to_string())
                    } else {
                        s.outputs
                            .iter()
                            .find(|p| p.port_type == "Exec")
                            .map(|p| p.id.clone())
                    }
                })
                .or_else(|| if !self.specs.contains_key(&type_id) { Some("done".to_string()) } else { None });
            match exit_pin {
                Some(ep) => vec![PinRef {
                    node_id: nid.clone(),
                    pin_id: ep,
                }],
                None => Vec::new(),
            }
        };

        Ok((nid, type_id, next_tails, def_out_override))
    }

    #[allow(clippy::too_many_arguments)]
    fn compile_direct_subgraph_call(
        &mut self,
        sg_id: &str,
        call_name: &str,
        args: &[Expr],
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &mut Vec<PinRef>,
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>, Option<String>), String> {
        let sg = self.subgraph_defs.get(sg_id).cloned();
        let sg_inputs = sg.as_ref().map(|s| s.inputs.clone()).unwrap_or_default();
        let sg_outputs = sg.as_ref().map(|s| s.outputs.clone()).unwrap_or_default();
        let mut cfg = Map::new();
        cfg.insert("subgraphId".to_string(), Value::String(sg_id.to_string()));

        // Determine if called as named object `sub({ a: x })` vs positional `sub(x, y)`
        let is_single_named_obj = args.len() == 1
            && matches!(args.first(), Some(Expr::Object { props, .. }) if props.iter().all(|p| match p {
                ObjProp::KeyVal(k, _, _) => sg_inputs.iter().any(|ip| ip.id == *k) || matches!(k.as_str(), "id" | "name" | "breakpoint"),
                ObjProp::Spread(_, _) => false,
            }))
            && !(sg_inputs.len() == 1 && sg_inputs[0].port_type == "JSON" && !matches!(args.first(), Some(Expr::Object { props, .. }) if props.iter().any(|p| matches!(p, ObjProp::KeyVal(k, _, _) if k == &sg_inputs[0].id))));

        let meta = if is_single_named_obj {
            extract_meta_from_obj(args.first(), env, self.specs.get("flow.subgraph"))
        } else {
            NodeMeta::default()
        };
        let label = sg
            .as_ref()
            .map(|s| s.name.clone())
            .unwrap_or_else(|| call_name.to_string());
        let nid = self.add_node_meta(
            "flow.subgraph",
            var_hint,
            Some(label),
            cfg,
            meta,
            false,
            loc,
        )?;
        if is_single_named_obj {
            self.apply_param_object(&nid, "flow.subgraph", args.first(), env, &sg_inputs, tails)?;
        } else {
            for (idx, arg) in args.iter().enumerate() {
                if let Some(in_pin) = sg_inputs.get(idx) {
                    let r = self.resolve_value_ref(arg, env, tails)?;
                    self.add_edge(&r.node_id, &r.pin_id, &nid, &in_pin.id);
                }
            }
        }
        self.connect_tails(tails, &nid);
        let def_out = if sg_outputs.len() == 1 {
            Some(sg_outputs[0].id.clone())
        } else {
            None
        };
        Ok((
            nid.clone(),
            "flow.subgraph".to_string(),
            vec![PinRef {
                node_id: nid,
                pin_id: "done".to_string(),
            }],
            def_out,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn compile_external_import_call(
        &mut self,
        bp_path: &str,
        call_name: &str,
        args: &[Expr],
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &mut Vec<PinRef>,
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>, Option<String>), String> {
        let mut idx = 0usize;
        let mut label = call_name.to_string();
        if args.len() >= 2 {
            if let Some(Expr::Literal {
                value: Value::String(s),
                ..
            }) = args.first()
            {
                label = s.clone();
                idx = 1;
            }
        }
        let mut cfg = Map::new();
        cfg.insert("path".to_string(), Value::String(bp_path.to_string()));
        let nid = self.add_node_meta(
            "flow.call-blueprint",
            var_hint.or(Some(call_name)),
            Some(label),
            cfg,
            NodeMeta::default(),
            false,
            loc,
        )?;
        if let Some(inputs_expr) = args.get(idx) {
            if let Some(static_v) = eval_static(inputs_expr, env) {
                self.set_node_config(&nid, "inputs".to_string(), static_v);
            } else {
                let r = self.resolve_value_ref(inputs_expr, env, tails)?;
                self.add_edge(&r.node_id, &r.pin_id, &nid, "inputs");
            }
        }
        self.connect_tails(tails, &nid);
        Ok((
            nid.clone(),
            "flow.call-blueprint".to_string(),
            vec![PinRef {
                node_id: nid,
                pin_id: "done".to_string(),
            }],
            Some("outputs".to_string()),
        ))
    }

    fn compile_draft(
        &mut self,
        args: &[Expr],
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>), String> {
        let Some(Expr::ArrowFn { body, .. }) = args.first() else {
            return Err(compile_err("bp.draft 需要传入函数体 () => { ... }", loc));
        };
        let mut draft_env = env.clone();
        for stmt in body {
            let _ = self.compile_stmts(std::slice::from_ref(stmt), &mut draft_env, Vec::new(), self.is_subgraph)?;
        }
        Ok((String::new(), String::new(), tails.to_vec()))
    }

    fn compile_wire(
        &mut self,
        args: &[Expr],
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>), String> {
        if args.len() == 4 {
            let s0 = eval_static(&args[0], env).and_then(|v| v.as_str().map(|s| s.to_string()));
            let s1 = eval_static(&args[1], env).and_then(|v| v.as_str().map(|s| s.to_string()));
            let s2 = eval_static(&args[2], env).and_then(|v| v.as_str().map(|s| s.to_string()));
            let s3 = eval_static(&args[3], env).and_then(|v| v.as_str().map(|s| s.to_string()));
            if let (Some(fn_id), Some(fp), Some(tn_id), Some(tp)) = (s0, s1, s2, s3) {
                self.add_edge(&fn_id, &fp, &tn_id, &tp);
                return Ok((String::new(), String::new(), tails.to_vec()));
            }
        }
        Err(compile_err(
            "bp.wire 需要 4 个字符串参数：bp.wire(\"fromNode\", \"fromPin\", \"toNode\", \"toPin\")",
            loc,
        ))
    }

    fn compile_transform(
        &mut self,
        args: &[Expr],
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>), String> {
        let mut idx = 0usize;
        let mut name: Option<String> = None;
        if let Some(Expr::Literal {
            value: Value::String(s),
            ..
        }) = args.get(idx)
        {
            name = Some(s.clone());
            idx += 1;
        }
        let rest = &args[idx..];
        let (bindings_arg, opts_arg, fn_arg) = match rest {
            [a @ Expr::ArrowFn { .. }] => (None, None, Some(a)),
            [b, a @ Expr::ArrowFn { .. }] => (Some(b), None, Some(a)),
            [b, opts, a @ Expr::ArrowFn { .. }] => (Some(b), Some(opts), Some(a)),
            _ => (None, None, None),
        };
        let Some(Expr::ArrowFn {
            params,
            raw_body: Some(raw_body),
            is_expr,
            ..
        }) = fn_arg
        else {
            return Err(compile_err("bp.transform 的最后一个参数必须是箭头函数或函数表达式", loc));
        };
        let code_spec = self.specs.get("code.script");
        let mut meta = extract_meta_from_obj(opts_arg, env, code_spec);
        if let Some(Expr::Object { props, .. }) = opts_arg {
            for prop in props {
                let ObjProp::KeyVal(k, v_expr, ploc) = prop else { continue };
                if matches!(k.as_str(), "outputs" | "customOutputs") {
                    let Some(val) = eval_static(v_expr, env) else {
                        return Err(compile_err(
                            "bp.transform 的 outputs 必须是静态类型声明对象或引脚数组",
                            *ploc,
                        ));
                    };
                    let Some(ports) = parse_custom_ports_value(&val) else {
                        return Err(compile_err(
                            "bp.transform 的 outputs 格式无效，示例：{ outDir: \"Text\", count: \"Number\" }",
                            *ploc,
                        ));
                    };
                    meta.custom_outputs = ports;
                }
            }
        }

        let mut work_tails = tails.to_vec();
        let mut custom = Vec::new();
        let mut wire_pairs: Vec<(String, PinRef)> = Vec::new();
        let mut key_to_pin: HashMap<String, String> = HashMap::new();
        let mut used_pins: HashSet<String> = ["in", "done", "failed", "error", "input", "result"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let mut uses_object_bindings = false;
        if let Some(b_arg) = bindings_arg {
            if let Expr::Object { props, .. } = b_arg {
                uses_object_bindings = true;
                for prop in props {
                    let ObjProp::KeyVal(k, v_expr, _) = prop else { continue };
                    let pin_id = alloc_unique_pin(k, &mut used_pins);
                    key_to_pin.insert(k.clone(), pin_id.clone());
                    custom.push(PortSpec::new(&pin_id, k, "Any"));
                    let r = self.resolve_value_ref(v_expr, env, &mut work_tails)?;
                    wire_pairs.push((pin_id, r));
                }
            } else {
                let r = self.resolve_value_ref(b_arg, env, &mut work_tails)?;
                wire_pairs.push(("input".to_string(), r));
            }
        }

        let mut prelude = String::new();
        if let Some(first_param) = params.first() {
            match first_param {
                Pattern::Object(props) => {
                    let destruct: Vec<String> = props
                        .iter()
                        .map(|(k, alias)| {
                            let src_key = if uses_object_bindings {
                                key_to_pin.get(k).map(String::as_str).unwrap_or(k.as_str())
                            } else {
                                k.as_str()
                            };
                            if src_key == alias {
                                alias.clone()
                            } else {
                                format!("{}: {}", src_key, alias)
                            }
                        })
                        .collect();
                    prelude = format!(
                        "const {{ {} }} = {}\n",
                        destruct.join(", "),
                        if uses_object_bindings {
                            "inputs"
                        } else {
                            "(input ?? {})"
                        }
                    );
                }
                Pattern::Ident(p_name) => {
                    if uses_object_bindings {
                        if p_name != "inputs" {
                            prelude = format!("const {} = inputs\n", p_name);
                        }
                    } else if p_name != "input" {
                        prelude = format!("const {} = input\n", p_name);
                    }
                }
                Pattern::Array(_) => {}
            }
        }
        let trimmed_body = raw_body.trim();
        let code = if *is_expr {
            format!("{}return (\n{}\n)", prelude, trimmed_body)
        } else {
            format!("{}{}", prelude, trimmed_body)
        };

        let mut cfg = Map::new();
        cfg.insert("language".to_string(), Value::String("javascript".to_string()));
        cfg.insert("code".to_string(), Value::String(code));
        meta.custom = custom;
        let id_hint = meta.id.clone();
        let nid = self.add_node_meta(
            "code.script",
            id_hint.as_deref().or(var_hint).or(Some("transform")),
            Some(name.unwrap_or_else(|| "纯数据变换".to_string())),
            cfg,
            meta,
            false,
            loc,
        )?;
        self.connect_tails(&work_tails, &nid);
        for (pin, src) in wire_pairs {
            self.add_edge(&src.node_id, &src.pin_id, &nid, &pin);
        }
        Ok((
            nid.clone(),
            "code.script".to_string(),
            vec![PinRef {
                node_id: nid,
                pin_id: "done".to_string(),
            }],
        ))
    }

    fn compile_branch(
        &mut self,
        args: &[Expr],
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>), String> {
        let mut idx = 0usize;
        let mut name: Option<String> = None;
        if args.len() >= 3 {
            if let Some(Expr::Literal {
                value: Value::String(s),
                ..
            }) = args.first()
            {
                name = Some(s.clone());
                idx += 1;
            }
        }
        let cond_expr = args
            .get(idx)
            .ok_or_else(|| compile_err("bp.branch 缺少条件表达式", loc))?;
        idx += 1;
        let opts_obj = if matches!(args.get(idx), Some(Expr::Object { .. })) {
            let o = args.get(idx);
            idx += 1;
            o
        } else {
            None
        };
        let Some(Expr::ArrowFn {
            body: then_body, ..
        }) = args.get(idx)
        else {
            return Err(compile_err("bp.branch 缺少分支函数 () => { ... }", loc));
        };
        let else_body = match args.get(idx + 1) {
            Some(Expr::ArrowFn { body, .. }) => Some(body.as_slice()),
            _ => None,
        };

        let mut work_tails = tails.to_vec();
        let meta = extract_meta_from_obj(opts_obj, env, self.specs.get("flow.if"));
        let mut cfg = Map::new();
        let cond_ref = match eval_static(cond_expr, env) {
            Some(Value::Bool(b)) => {
                cfg.insert("value".to_string(), Value::Bool(b));
                None
            }
            _ => Some(self.resolve_value_ref(cond_expr, env, &mut work_tails)?),
        };
        let nid = self.add_node_meta(
            "flow.if",
            var_hint.or(Some("branch")),
            name,
            cfg,
            meta,
            false,
            loc,
        )?;
        self.connect_tails(&work_tails, &nid);
        if let Some(cr) = cond_ref {
            self.add_edge(&cr.node_id, &cr.pin_id, &nid, "value");
        }
        let mut t_env = env.clone();
        let t_tails = self.compile_stmts(
            then_body,
            &mut t_env,
            vec![PinRef {
                node_id: nid.clone(),
                pin_id: "true".to_string(),
            }],
            self.is_subgraph,
        )?;
        let f_tails = if let Some(eb) = else_body {
            let mut f_env = env.clone();
            self.compile_stmts(
                eb,
                &mut f_env,
                vec![PinRef {
                    node_id: nid.clone(),
                    pin_id: "false".to_string(),
                }],
                self.is_subgraph,
            )?
        } else {
            vec![PinRef {
                node_id: nid.clone(),
                pin_id: "false".to_string(),
            }]
        };
        Ok((nid, "flow.if".to_string(), [t_tails, f_tails].concat()))
    }

    fn compile_call_subgraph(
        &mut self,
        args: &[Expr],
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>), String> {
        let mut idx = 0usize;
        let mut name: Option<String> = None;
        if args.len() >= 2 {
            if let Some(Expr::Literal {
                value: Value::String(s),
                ..
            }) = args.first()
            {
                if matches!(
                    args.get(1),
                    Some(Expr::Ident { .. })
                        | Some(Expr::Literal {
                            value: Value::String(_),
                            ..
                        })
                ) {
                    name = Some(s.clone());
                    idx += 1;
                }
            }
        }
        let target_expr = args
            .get(idx)
            .ok_or_else(|| compile_err("bp.call 缺少目标子蓝图", loc))?;
        idx += 1;
        let inputs_obj = args.get(idx);

        let sg_id = match target_expr {
            Expr::Ident { name: ident, .. } => match env.get(ident) {
                Some(EnvBinding::Subgraph { id }) => id.clone(),
                _ => eval_static(target_expr, env)
                    .and_then(|v| v.as_str().map(|s| s.to_string()))
                    .unwrap_or_default(),
            },
            other => eval_static(other, env)
                .and_then(|v| v.as_str().map(|s| s.to_string()))
                .unwrap_or_default(),
        };
        let sg = self
            .subgraph_defs
            .get(&sg_id)
            .cloned()
            .ok_or_else(|| compile_err(&format!("bp.call 引用了未定义的子蓝图：{}", sg_id), loc))?;

        let meta = extract_meta_from_obj(inputs_obj, env, self.specs.get("flow.subgraph"));
        let mut cfg = Map::new();
        cfg.insert("subgraphId".to_string(), Value::String(sg_id.clone()));
        let default_id = format!("call_{}", sg_id);
        let mut work_tails = tails.to_vec();
        let nid = self.add_node_meta(
            "flow.subgraph",
            var_hint.or(Some(default_id.as_str())),
            name.or_else(|| Some(sg.name.clone())),
            cfg,
            meta,
            false,
            loc,
        )?;
        self.apply_param_object(&nid, "flow.subgraph", inputs_obj, env, &sg.inputs, &mut work_tails)?;
        self.connect_tails(&work_tails, &nid);
        Ok((
            nid.clone(),
            "flow.subgraph".to_string(),
            vec![PinRef {
                node_id: nid,
                pin_id: "done".to_string(),
            }],
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn compile_trigger(
        &mut self,
        type_id: &str,
        method_label: &str,
        args: &[Expr],
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>), String> {
        if self.is_subgraph {
            return Err(compile_err(
                &format!("子蓝图内禁止声明触发器 {}", method_label),
                loc,
            ));
        }
        let mut idx = 0usize;
        let mut name: Option<String> = None;
        if let Some(Expr::Literal {
            value: Value::String(s),
            ..
        }) = args.get(idx)
        {
            name = Some(s.clone());
            idx += 1;
        }
        let opts_obj = if matches!(args.get(idx), Some(Expr::Object { .. })) {
            let o = args.get(idx);
            idx += 1;
            o
        } else {
            None
        };
        let Some(Expr::ArrowFn { params, body, .. }) = args.get(idx) else {
            return Err(compile_err(
                &format!("bp.{} 缺少触发回调 (event) => {{ ... }}", method_label),
                loc,
            ));
        };

        let meta = extract_meta_from_obj(opts_obj, env, self.specs.get(type_id));
        let default_hint = sanitize_id(method_label, "trigger");
        let nid = self.add_node_meta(
            type_id,
            var_hint.or(Some(default_hint.as_str())),
            name,
            Map::new(),
            meta,
            false,
            loc,
        )?;
        let mut trigger_tails = Vec::new();
        self.apply_param_object(&nid, type_id, opts_obj, env, &[], &mut trigger_tails)?;

        let mut body_env = env.clone();
        if let Some(Pattern::Ident(ev_name)) = params.first() {
            let def_pin = default_output_pin(type_id, self.specs.get(type_id));
            body_env.insert(
                ev_name.clone(),
                EnvBinding::Node {
                    node_id: nid.clone(),
                    type_id: type_id.to_string(),
                    default_pin: def_pin,
                },
            );
        }
        let trigger_out_pin = self
            .specs
            .get(type_id)
            .and_then(|s| s.outputs.iter().find(|p| p.port_type == "Exec").map(|p| p.id.clone()))
            .unwrap_or_else(|| "done".to_string());
        let _ = self.compile_stmts(
            body,
            &mut body_env,
            vec![PinRef {
                node_id: nid.clone(),
                pin_id: trigger_out_pin,
            }],
            false,
        )?;
        Ok((nid, type_id.to_string(), tails.to_vec()))
    }

    #[allow(clippy::too_many_arguments)]
    fn compile_for_range(
        &mut self,
        args: &[Expr],
        mut idx: usize,
        node_name: Option<String>,
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>, bool), String> {
        let mut work_tails = tails.to_vec();
        let opts_obj = if matches!(args.get(idx), Some(Expr::Object { .. })) {
            let o = args.get(idx);
            idx += 1;
            o
        } else {
            None
        };
        let meta = extract_meta_from_obj(opts_obj, env, self.specs.get("flow.for-range"));
        let nid = self.add_node_meta(
            "flow.for-range",
            var_hint.or(Some("for_range")),
            node_name,
            Map::new(),
            meta,
            false,
            loc,
        )?;
        self.apply_param_object(&nid, "flow.for-range", opts_obj, env, &[], &mut work_tails)?;
        self.connect_tails(&work_tails, &nid);

        let mut has_yield = false;
        if let Some(Expr::ArrowFn {
            params,
            body,
            expr_body,
            is_expr,
            loc: aloc,
            ..
        }) = args.get(idx)
        {
            let mut body_env = env.clone();
            if let Some(Pattern::Ident(i_name)) = params.first() {
                body_env.insert(
                    i_name.clone(),
                    EnvBinding::Pin {
                        node_id: nid.clone(),
                        pin_id: "index".to_string(),
                    },
                );
            }
            if let Some(Pattern::Ident(s_name)) = params.get(1) {
                body_env.insert(
                    s_name.clone(),
                    EnvBinding::Pin {
                        node_id: nid.clone(),
                        pin_id: "state".to_string(),
                    },
                );
            }
            let stmts_owned;
            let effective_body: &[Stmt] = if *is_expr {
                if let Some(e) = expr_body {
                    has_yield = true;
                    stmts_owned = vec![Stmt::ReturnStmt {
                        argument: Some((**e).clone()),
                        loc: *aloc,
                    }];
                    &stmts_owned
                } else {
                    &[]
                }
            } else {
                has_yield = stmts_contain_return(body);
                body
            };
            let prev_ret = self.return_target;
            self.return_target = ReturnTarget::BranchYield;
            let res = self.compile_stmts(
                effective_body,
                &mut body_env,
                vec![PinRef {
                    node_id: nid.clone(),
                    pin_id: "each".to_string(),
                }],
                self.is_subgraph,
            );
            self.return_target = prev_ret;
            let _ = res?;
        }

        Ok((
            nid.clone(),
            "flow.for-range".to_string(),
            vec![PinRef {
                node_id: nid,
                pin_id: "done".to_string(),
            }],
            has_yield,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn compile_for_each(
        &mut self,
        args: &[Expr],
        mut idx: usize,
        node_name: Option<String>,
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>, bool), String> {
        let mut work_tails = tails.to_vec();
        let items_ref = if let Some(items_expr) = args.get(idx) {
            idx += 1;
            if matches!(items_expr, Expr::Undefined { .. }) {
                None
            } else {
                Some(self.resolve_value_ref(items_expr, env, &mut work_tails)?)
            }
        } else {
            None
        };
        let opts_obj = if matches!(args.get(idx), Some(Expr::Object { .. })) {
            let o = args.get(idx);
            idx += 1;
            o
        } else {
            None
        };
        let meta = extract_meta_from_obj(opts_obj, env, self.specs.get("flow.foreach"));
        let nid = self.add_node_meta(
            "flow.foreach",
            var_hint.or(Some("foreach")),
            node_name,
            Map::new(),
            meta,
            false,
            loc,
        )?;
        if let Some(ir) = items_ref {
            self.add_edge(&ir.node_id, &ir.pin_id, &nid, "items");
        }
        self.apply_param_object(&nid, "flow.foreach", opts_obj, env, &[], &mut work_tails)?;
        self.connect_tails(&work_tails, &nid);

        let mut has_yield = false;
        if let Some(Expr::ArrowFn {
            params,
            body,
            expr_body,
            is_expr,
            loc: aloc,
            ..
        }) = args.get(idx)
        {
            let mut body_env = env.clone();
            if let Some(Pattern::Ident(n)) = params.first() {
                body_env.insert(
                    n.clone(),
                    EnvBinding::Pin {
                        node_id: nid.clone(),
                        pin_id: "item".to_string(),
                    },
                );
            }
            if let Some(Pattern::Ident(n)) = params.get(1) {
                body_env.insert(
                    n.clone(),
                    EnvBinding::Pin {
                        node_id: nid.clone(),
                        pin_id: "index".to_string(),
                    },
                );
            }
            if let Some(Pattern::Ident(n)) = params.get(2) {
                body_env.insert(
                    n.clone(),
                    EnvBinding::Pin {
                        node_id: nid.clone(),
                        pin_id: "state".to_string(),
                    },
                );
            }
            let stmts_owned;
            let effective_body: &[Stmt] = if *is_expr {
                if let Some(e) = expr_body {
                    has_yield = true;
                    stmts_owned = vec![Stmt::ReturnStmt {
                        argument: Some((**e).clone()),
                        loc: *aloc,
                    }];
                    &stmts_owned
                } else {
                    &[]
                }
            } else {
                has_yield = stmts_contain_return(body);
                body
            };
            let prev_ret = self.return_target;
            self.return_target = ReturnTarget::BranchYield;
            let res = self.compile_stmts(
                effective_body,
                &mut body_env,
                vec![PinRef {
                    node_id: nid.clone(),
                    pin_id: "each".to_string(),
                }],
                self.is_subgraph,
            );
            self.return_target = prev_ret;
            let _ = res?;
        }

        Ok((
            nid.clone(),
            "flow.foreach".to_string(),
            vec![PinRef {
                node_id: nid,
                pin_id: "done".to_string(),
            }],
            has_yield,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn compile_parallel(
        &mut self,
        args: &[Expr],
        mut idx: usize,
        node_name: Option<String>,
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>), String> {
        let mut work_tails = tails.to_vec();
        let opts_obj = if matches!(args.get(idx), Some(Expr::Object { .. })) {
            let o = args.get(idx);
            idx += 1;
            o
        } else {
            None
        };
        let meta = extract_meta_from_obj(opts_obj, env, self.specs.get("flow.parallel"));
        let mut init_cfg = Map::new();
        if let Some(Expr::Array { elements, .. }) = args.get(idx) {
            if elements.len() > 16 {
                return Err(compile_err(
                    "单个 parallel 最多支持 16 路并行分支",
                    loc,
                ));
            }
            if elements.len() > 3 {
                init_cfg.insert("branchCount".to_string(), json!(elements.len()));
            }
        }
        let nid = self.add_node_meta(
            "flow.parallel",
            var_hint.or(Some("parallel")),
            node_name,
            init_cfg,
            meta,
            false,
            loc,
        )?;
        self.apply_param_object(&nid, "flow.parallel", opts_obj, env, &[], &mut work_tails)?;
        self.connect_tails(&work_tails, &nid);

        if let Some(Expr::Array { elements, .. }) = args.get(idx) {
            for (b_idx, el) in elements.iter().enumerate() {
                if let Expr::ArrowFn {
                    body,
                    expr_body,
                    is_expr,
                    loc: aloc,
                    ..
                } = el
                {
                    let mut b_env = env.clone();
                    let stmts_owned;
                    let effective_body: &[Stmt] = if *is_expr {
                        if let Some(e) = expr_body {
                            stmts_owned = vec![Stmt::ReturnStmt {
                                argument: Some((**e).clone()),
                                loc: *aloc,
                            }];
                            &stmts_owned
                        } else {
                            &[]
                        }
                    } else {
                        body
                    };
                    let prev_ret = self.return_target;
                    self.return_target = ReturnTarget::BranchYield;
                    let res = self.compile_stmts(
                        effective_body,
                        &mut b_env,
                        vec![PinRef {
                            node_id: nid.clone(),
                            pin_id: format!("branch{}", b_idx),
                        }],
                        self.is_subgraph,
                    );
                    self.return_target = prev_ret;
                    let _ = res?;
                }
            }
        }

        Ok((
            nid.clone(),
            "flow.parallel".to_string(),
            vec![PinRef {
                node_id: nid,
                pin_id: "done".to_string(),
            }],
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn compile_retry(
        &mut self,
        args: &[Expr],
        mut idx: usize,
        node_name: Option<String>,
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>), String> {
        let mut work_tails = tails.to_vec();
        let opts_obj = if matches!(args.get(idx), Some(Expr::Object { .. })) {
            let o = args.get(idx);
            idx += 1;
            o
        } else {
            None
        };
        let meta = extract_meta_from_obj(opts_obj, env, self.specs.get("flow.retry"));
        let nid = self.add_node_meta(
            "flow.retry",
            var_hint.or(Some("retry")),
            node_name,
            Map::new(),
            meta,
            false,
            loc,
        )?;
        self.apply_param_object(&nid, "flow.retry", opts_obj, env, &[], &mut work_tails)?;
        self.connect_tails(&work_tails, &nid);

        if let Some(Expr::ArrowFn {
            params,
            body,
            expr_body,
            is_expr,
            loc: aloc,
            ..
        }) = args.get(idx)
        {
            let mut body_env = env.clone();
            if let Some(Pattern::Ident(a_name)) = params.first() {
                body_env.insert(
                    a_name.clone(),
                    EnvBinding::Pin {
                        node_id: nid.clone(),
                        pin_id: "attempt".to_string(),
                    },
                );
            }
            let stmts_owned;
            let effective_body: &[Stmt] = if *is_expr {
                if let Some(e) = expr_body {
                    stmts_owned = vec![Stmt::ReturnStmt {
                        argument: Some((**e).clone()),
                        loc: *aloc,
                    }];
                    &stmts_owned
                } else {
                    &[]
                }
            } else {
                body
            };
            let prev_ret = self.return_target;
            self.return_target = ReturnTarget::BranchYield;
            let res = self.compile_stmts(
                effective_body,
                &mut body_env,
                vec![PinRef {
                    node_id: nid.clone(),
                    pin_id: "try".to_string(),
                }],
                self.is_subgraph,
            );
            self.return_target = prev_ret;
            let _ = res?;
        }

        Ok((
            nid.clone(),
            "flow.retry".to_string(),
            vec![PinRef {
                node_id: nid,
                pin_id: "done".to_string(),
            }],
        ))
    }

    fn is_foldable_pure_stmt(
        &self,
        stmt: &Stmt,
        env: &HashMap<String, EnvBinding>,
        assigned_vars: &HashSet<String>,
    ) -> bool {
        if stmt_has_effect(stmt, &self.effect_roots) {
            return false;
        }
        match stmt {
            Stmt::VarDecl {
                is_let,
                target,
                init,
                ..
            } => {
                // Keep cross-branch reassigned `let` variables on blueprint variable nodes
                if *is_let {
                    if let Pattern::Ident(name) = target {
                        if assigned_vars.contains(name) {
                            return false;
                        }
                    }
                }
                // Keep pure static literal declarations (`const x = "foo"`) as zero-node Static bindings
                if let (Pattern::Ident(_), Some(init_expr)) = (target, init) {
                    if eval_static(init_expr, env).is_some() {
                        return false;
                    }
                    // Keep simple direct alias (`const x = node.pin` or `const x = otherVar`) zero-node too
                    if matches!(init_expr, Expr::Ident { .. }) {
                        return false;
                    }
                    if let Expr::Member {
                        object,
                        property,
                        optional: false,
                        ..
                    } = init_expr
                    {
                        if let Expr::Ident { name, .. } = object.as_ref() {
                            if let Some(EnvBinding::Node {
                                node_id, type_id, ..
                            }) = env.get(name)
                            {
                                if self.node_has_output_pin(node_id, type_id, property) {
                                    return false;
                                }
                            }
                        }
                    }
                    // Keep simple binary arithmetic/comparison (`a + b`, `a > 0`) on existing pure nodes if legacy style
                    if let Expr::Binary { op, left, right, .. } = init_expr {
                        if matches!(op.as_str(), "+" | "-" | "*" | "/" | "%" | ">" | ">=" | "<" | "<=") {
                            let is_simple = |e: &Expr| matches!(e, Expr::Literal { value: Value::Number(_), .. } | Expr::Ident { .. });
                            if is_simple(left) && is_simple(right) {
                                return false;
                            }
                        }
                    }
                    // Keep template literal with simple pin interpolation on `text.template`
                    if matches!(init_expr, Expr::Template { .. }) {
                        return false;
                    }
                }
                true
            }
            Stmt::AssignStmt { target, .. } => !matches!(env.get(target), Some(EnvBinding::Var { .. })),
            Stmt::ExprStmt { .. } => true,
            Stmt::IfStmt { test, .. } => {
                if detect_pause_branch_condition(test, env).is_some() {
                    return false;
                }
                let mut mutated = HashSet::new();
                collect_assigned_targets(std::slice::from_ref(stmt), &mut mutated);
                !mutated
                    .iter()
                    .any(|t| matches!(env.get(t), Some(EnvBinding::Var { .. })))
            }
            Stmt::ForOfStmt { .. } => {
                let mut mutated = HashSet::new();
                collect_assigned_targets(std::slice::from_ref(stmt), &mut mutated);
                !mutated
                    .iter()
                    .any(|t| matches!(env.get(t), Some(EnvBinding::Var { .. })))
            }
            _ => false,
        }
    }

    fn compile_stmts(
        &mut self,
        stmts: &[Stmt],
        env: &mut HashMap<String, EnvBinding>,
        mut tails: Vec<PinRef>,
        is_subgraph: bool,
    ) -> Result<Vec<PinRef>, String> {
        let mut assigned_vars = HashSet::new();
        collect_assigned_targets(stmts, &mut assigned_vars);

        let mut i = 0usize;
        while i < stmts.len() {
            // Automatic maximal pure-block folding: consecutive pure TS statements -> 1 zero-I/O code.script node
            if self.is_foldable_pure_stmt(&stmts[i], env, &assigned_vars) {
                let start = i;
                while i < stmts.len() && self.is_foldable_pure_stmt(&stmts[i], env, &assigned_vars) {
                    i += 1;
                }
                self.fold_pure_stmts(&stmts[start..i], &stmts[i..], env, &mut tails)?;
                continue;
            }

            let stmt = &stmts[i];
            i += 1;
            match stmt {
                Stmt::VarDecl {
                    is_let,
                    target,
                    ty,
                    init,
                    loc,
                } => {
                    // Cross-branch mutable `let x = ...` -> scoped blueprint variable
                    if *is_let {
                        if let Pattern::Ident(name) = target {
                            if assigned_vars.contains(name) {
                                let wty = ty
                                    .as_ref()
                                    .map(|t| ts_type_to_wire_type(t, self.type_aliases))
                                    .unwrap_or_else(|| "Any".to_string());
                                let var_id = self.alloc_scoped_var(name, &wty);
                                if let Some(init_expr) = init {
                                    let r = self.resolve_value_ref(init_expr, env, &mut tails)?;
                                    let mut vcfg = Map::new();
                                    vcfg.insert("variableId".to_string(), Value::String(var_id.clone()));
                                    let sid = self.add_node(
                                        "data.variable.set",
                                        Some(&format!("init_{}", name)),
                                        Some(format!("初始化 {}", name)),
                                        vcfg,
                                        *loc,
                                    )?;
                                    self.connect_tails(&tails, &sid);
                                    self.add_edge(&r.node_id, &r.pin_id, &sid, "value");
                                    tails = vec![PinRef {
                                        node_id: sid,
                                        pin_id: "done".to_string(),
                                    }];
                                }
                                env.insert(name.clone(), EnvBinding::Var { var_id });
                                continue;
                            }
                        }
                    }

                    let Some(init_expr) = init else {
                        if let Pattern::Ident(name) = target {
                            env.insert(name.clone(), EnvBinding::Static(Value::Null));
                        }
                        continue;
                    };

                    let hint = match target {
                        Pattern::Ident(s) => Some(s.as_str()),
                        _ => None,
                    };

                    // Effect call: `const x = bp.agent(...)` / `const { images } = fs.list(...)` / `const [a, b] = flow.parallel(...)`
                    if matches!(init_expr, Expr::Call { .. })
                        && expr_has_effect(init_expr, &self.effect_roots)
                    {
                        let (nid, tid, next_tails, def_override) =
                            self.compile_bp_call(init_expr, env, &tails, hint)?;
                        tails = next_tails;
                        if !nid.is_empty() {
                            let def_pin = def_override
                                .or_else(|| default_output_pin(&tid, self.specs.get(&tid)));
                            match target {
                                Pattern::Ident(name) => {
                                    env.insert(
                                        name.clone(),
                                        EnvBinding::Node {
                                            node_id: nid,
                                            type_id: tid,
                                            default_pin: def_pin,
                                        },
                                    );
                                }
                                Pattern::Object(props) => {
                                    let all_real_pins = props
                                        .iter()
                                        .all(|(k, _)| self.node_has_output_pin(&nid, &tid, k));
                                    if all_real_pins {
                                        for (k, alias) in props {
                                            env.insert(
                                                alias.clone(),
                                                EnvBinding::Pin {
                                                    node_id: nid.clone(),
                                                    pin_id: k.clone(),
                                                },
                                            );
                                        }
                                    } else {
                                        let src_pin = def_pin.unwrap_or_else(|| "result".to_string());
                                        self.project_object_fields(
                                            PinRef {
                                                node_id: nid,
                                                pin_id: src_pin,
                                            },
                                            props,
                                            env,
                                            &mut tails,
                                            *loc,
                                        )?;
                                    }
                                }
                                Pattern::Array(names) => {
                                    if tid == "flow.parallel" {
                                        for (idx, alias) in names.iter().enumerate() {
                                            env.insert(
                                                alias.clone(),
                                                EnvBinding::Pin {
                                                    node_id: nid.clone(),
                                                    pin_id: format!("result{}", idx),
                                                },
                                            );
                                        }
                                    } else {
                                        let src_pin = def_pin.unwrap_or_else(|| "result".to_string());
                                        let mut custom_outputs = Vec::new();
                                        let mut ret_parts = Vec::new();
                                        for (idx, alias) in names.iter().enumerate() {
                                            let pid = sanitize_id(alias, "item");
                                            custom_outputs.push(PortSpec::new(&pid, alias, "Any"));
                                            ret_parts.push(format!("{}: (input ?? [])[{}]", pid, idx));
                                        }
                                        let code = format!("return {{ {} }};", ret_parts.join(", "));
                                        let mut cfg = Map::new();
                                        cfg.insert("language".into(), Value::String("javascript".into()));
                                        cfg.insert("code".into(), Value::String(code));
                                        cfg.insert("_autoPure".into(), Value::Bool(true));
                                        let ex_id = self.add_node_meta(
                                            "code.script",
                                            Some("unpack"),
                                            Some("解构数组".into()),
                                            cfg,
                                            NodeMeta {
                                                custom_outputs,
                                                ..Default::default()
                                            },
                                            false,
                                            *loc,
                                        )?;
                                        self.connect_tails(&tails, &ex_id);
                                        self.add_edge(&nid, &src_pin, &ex_id, "input");
                                        tails = vec![PinRef {
                                            node_id: ex_id.clone(),
                                            pin_id: "done".into(),
                                        }];
                                        for alias in names {
                                            let pid = sanitize_id(alias, "item");
                                            env.insert(
                                                alias.clone(),
                                                EnvBinding::Pin {
                                                    node_id: ex_id.clone(),
                                                    pin_id: pid,
                                                },
                                            );
                                        }
                                    }
                                }
                            }
                        }
                    } else if let Some(static_v) = eval_static(init_expr, env) {
                        if let Pattern::Ident(name) = target {
                            env.insert(name.clone(), EnvBinding::Static(static_v));
                        }
                    } else {
                        let r = self.resolve_value_ref(init_expr, env, &mut tails)?;
                        match target {
                            Pattern::Ident(name) => {
                                env.insert(
                                    name.clone(),
                                    EnvBinding::Pin {
                                        node_id: r.node_id,
                                        pin_id: r.pin_id,
                                    },
                                );
                            }
                            Pattern::Object(props) => {
                                self.project_object_fields(r, props, env, &mut tails, *loc)?;
                            }
                            Pattern::Array(names) => {
                                let mut custom_outputs = Vec::new();
                                let mut ret_parts = Vec::new();
                                for (idx, alias) in names.iter().enumerate() {
                                    let pid = sanitize_id(alias, "item");
                                    custom_outputs.push(PortSpec::new(&pid, alias, "Any"));
                                    ret_parts.push(format!("{}: (input ?? [])[{}]", pid, idx));
                                }
                                let code = format!("return {{ {} }};", ret_parts.join(", "));
                                let mut cfg = Map::new();
                                cfg.insert("language".into(), Value::String("javascript".into()));
                                cfg.insert("code".into(), Value::String(code));
                                cfg.insert("_autoPure".into(), Value::Bool(true));
                                let ex_id = self.add_node_meta(
                                    "code.script",
                                    Some("unpack"),
                                    Some("解构数组".into()),
                                    cfg,
                                    NodeMeta {
                                        custom_outputs,
                                        ..Default::default()
                                    },
                                    false,
                                    *loc,
                                )?;
                                self.connect_tails(&tails, &ex_id);
                                self.add_edge(&r.node_id, &r.pin_id, &ex_id, "input");
                                tails = vec![PinRef {
                                    node_id: ex_id.clone(),
                                    pin_id: "done".into(),
                                }];
                                for alias in names {
                                    let pid = sanitize_id(alias, "item");
                                    env.insert(
                                        alias.clone(),
                                        EnvBinding::Pin {
                                            node_id: ex_id.clone(),
                                            pin_id: pid,
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
                Stmt::AssignStmt {
                    target,
                    op,
                    value,
                    loc,
                } => {
                    let Some(EnvBinding::Var { var_id }) = env.get(target).cloned() else {
                        return Err(compile_err(
                            &format!("无法对未声明的可变变量「{}」赋值（请先用 let 声明）", target),
                            *loc,
                        ));
                    };
                    let val_ref = if op == "=" {
                        self.resolve_value_ref(value, env, &mut tails)?
                    } else {
                        let bin_op = op.trim_end_matches('=').to_string();
                        let synth = Expr::Binary {
                            op: bin_op,
                            left: Box::new(Expr::Ident {
                                name: target.clone(),
                                loc: *loc,
                            }),
                            right: Box::new(value.clone()),
                            loc: *loc,
                        };
                        self.resolve_value_ref(&synth, env, &mut tails)?
                    };
                    let mut vcfg = Map::new();
                    vcfg.insert("variableId".to_string(), Value::String(var_id));
                    let sid = self.add_node(
                        "data.variable.set",
                        Some(&format!("set_{}", target)),
                        Some(format!("更新 {}", target)),
                        vcfg,
                        *loc,
                    )?;
                    self.connect_tails(&tails, &sid);
                    self.add_edge(&val_ref.node_id, &val_ref.pin_id, &sid, "value");
                    tails = vec![PinRef {
                        node_id: sid,
                        pin_id: "done".to_string(),
                    }];
                }
                Stmt::ExprStmt { expr, .. } => {
                    if matches!(expr, Expr::Call { .. })
                        && expr_has_effect(expr, &self.effect_roots)
                    {
                        let (_, _, next_tails, _) =
                            self.compile_bp_call(expr, env, &tails, None)?;
                        tails = next_tails;
                    }
                }
                Stmt::ForOfStmt {
                    binding,
                    iterable,
                    body,
                    loc,
                } => {
                    let iter_ref = self.resolve_value_ref(iterable, env, &mut tails)?;
                    let label = match binding {
                        Pattern::Ident(n) => format!("遍历 {}", n),
                        _ => "遍历列表".to_string(),
                    };
                    let nid = self.add_node(
                        "flow.foreach",
                        Some("foreach"),
                        Some(label),
                        Map::new(),
                        *loc,
                    )?;
                    self.add_edge(&iter_ref.node_id, &iter_ref.pin_id, &nid, "items");
                    self.connect_tails(&tails, &nid);

                    let mut body_env = env.clone();
                    let mut body_tails = vec![PinRef {
                        node_id: nid.clone(),
                        pin_id: "each".to_string(),
                    }];
                    match binding {
                        Pattern::Ident(n) => {
                            body_env.insert(
                                n.clone(),
                                EnvBinding::Pin {
                                    node_id: nid.clone(),
                                    pin_id: "item".to_string(),
                                },
                            );
                        }
                        Pattern::Object(props) => {
                            self.project_object_fields(
                                PinRef {
                                    node_id: nid.clone(),
                                    pin_id: "item".to_string(),
                                },
                                props,
                                &mut body_env,
                                &mut body_tails,
                                *loc,
                            )?;
                        }
                        Pattern::Array(names) => {
                            if let Some(first) = names.first() {
                                body_env.insert(
                                    first.clone(),
                                    EnvBinding::Pin {
                                        node_id: nid.clone(),
                                        pin_id: "index".to_string(),
                                    },
                                );
                            }
                            if let Some(second) = names.get(1) {
                                body_env.insert(
                                    second.clone(),
                                    EnvBinding::Pin {
                                        node_id: nid.clone(),
                                        pin_id: "item".to_string(),
                                    },
                                );
                            }
                        }
                    }
                    let _ = self.compile_stmts(body, &mut body_env, body_tails, is_subgraph)?;
                    tails = vec![PinRef {
                        node_id: nid,
                        pin_id: "done".to_string(),
                    }];
                }
                Stmt::IfStmt {
                    test,
                    consequent,
                    alternate,
                    loc,
                } => {
                    // Special syntax: if (review.approved) { ... } else { ... } on flow.pause
                    if let Some((pause_id, then_pin, else_pin)) = detect_pause_branch_condition(test, env) {
                        let mut t_env = env.clone();
                        let t_tails = self.compile_stmts(
                            consequent,
                            &mut t_env,
                            vec![PinRef {
                                node_id: pause_id.clone(),
                                pin_id: then_pin.to_string(),
                            }],
                            is_subgraph,
                        )?;
                        let f_tails = if let Some(alt) = alternate {
                            let mut f_env = env.clone();
                            self.compile_stmts(
                                alt,
                                &mut f_env,
                                vec![PinRef {
                                    node_id: pause_id,
                                    pin_id: else_pin.to_string(),
                                }],
                                is_subgraph,
                            )?
                        } else {
                            vec![PinRef {
                                node_id: pause_id,
                                pin_id: else_pin.to_string(),
                            }]
                        };
                        tails = [t_tails, f_tails].concat();
                        continue;
                    }

                    let mut cfg = Map::new();
                    let cond_ref = match eval_static(test, env) {
                        Some(Value::Bool(b)) => {
                            cfg.insert("value".to_string(), Value::Bool(b));
                            None
                        }
                        _ => Some(self.resolve_value_ref(test, env, &mut tails)?),
                    };
                    let if_id = self.add_node("flow.if", Some("branch"), None, cfg, *loc)?;
                    self.connect_tails(&tails, &if_id);
                    if let Some(cr) = cond_ref {
                        self.add_edge(&cr.node_id, &cr.pin_id, &if_id, "value");
                    }
                    let mut t_env = env.clone();
                    let t_tails = self.compile_stmts(
                        consequent,
                        &mut t_env,
                        vec![PinRef {
                            node_id: if_id.clone(),
                            pin_id: "true".to_string(),
                        }],
                        is_subgraph,
                    )?;
                    let f_tails = if let Some(alt) = alternate {
                        let mut f_env = env.clone();
                        self.compile_stmts(
                            alt,
                            &mut f_env,
                            vec![PinRef {
                                node_id: if_id,
                                pin_id: "false".to_string(),
                            }],
                            is_subgraph,
                        )?
                    } else {
                        vec![PinRef {
                            node_id: if_id,
                            pin_id: "false".to_string(),
                        }]
                    };
                    tails = [t_tails, f_tails].concat();
                }
                Stmt::TryStmt {
                    block,
                    handler_param,
                    handler,
                    loc,
                } => {
                    let before_len = self.nodes.len();
                    let mut try_env = env.clone();
                    let try_tails = self.compile_stmts(block, &mut try_env, tails, is_subgraph)?;
                    let already_wired_failed: HashSet<String> = self
                        .edges
                        .iter()
                        .filter(|e| e.from.pin_id == "failed")
                        .map(|e| e.from.node_id.clone())
                        .collect();
                    let failable: Vec<(String, bool)> = self.nodes[before_len..]
                        .iter()
                        .filter_map(|n| {
                            if already_wired_failed.contains(&n.id) {
                                return None;
                            }
                            let sp = self.specs.get(&n.type_id)?;
                            let has_failed = sp
                                .outputs
                                .iter()
                                .any(|p| p.id == "failed" && p.port_type == "Exec");
                            if !has_failed {
                                return None;
                            }
                            let has_err_pin = sp
                                .outputs
                                .iter()
                                .any(|p| p.id == "error" && p.port_type == "Text");
                            Some((n.id.clone(), has_err_pin))
                        })
                        .collect();

                    let mut catch_env = env.clone();
                    let catch_tails = if failable.len() == 1 && failable[0].1 {
                        // Direct single-failable node catch (no redundant flow.catch node)
                        let (src_id, _) = &failable[0];
                        if let Some(err_var) = handler_param {
                            catch_env.insert(
                                err_var.clone(),
                                EnvBinding::Pin {
                                    node_id: src_id.clone(),
                                    pin_id: "error".to_string(),
                                },
                            );
                        }
                        self.compile_stmts(
                            handler,
                            &mut catch_env,
                            vec![PinRef {
                                node_id: src_id.clone(),
                                pin_id: "failed".to_string(),
                            }],
                            is_subgraph,
                        )?
                    } else {
                        let catch_id = self.add_node("flow.catch", Some("catch"), None, Map::new(), *loc)?;
                        for (src_id, _) in &failable {
                            self.add_edge(src_id, "failed", &catch_id, "in");
                        }
                        if let Some(err_var) = handler_param {
                            catch_env.insert(
                                err_var.clone(),
                                EnvBinding::Pin {
                                    node_id: catch_id.clone(),
                                    pin_id: "error".to_string(),
                                },
                            );
                        }
                        self.compile_stmts(
                            handler,
                            &mut catch_env,
                            vec![PinRef {
                                node_id: catch_id,
                                pin_id: "done".to_string(),
                            }],
                            is_subgraph,
                        )?
                    };
                    tails = [try_tails, catch_tails].concat();
                }
                Stmt::BreakStmt { loc } => {
                    let bid = self.add_node("flow.break", Some("break"), None, Map::new(), *loc)?;
                    self.connect_tails(&tails, &bid);
                    tails = Vec::new();
                }
                Stmt::ReturnStmt { argument, loc } => {
                    if self.return_target == ReturnTarget::BranchYield {
                        if let Some(arg_expr) = argument {
                            let val_ref = self.resolve_value_ref(arg_expr, env, &mut tails)?;
                            let mut ycfg = Map::new();
                            ycfg.insert("mode".to_string(), Value::String("yield".to_string()));
                            let yid = self.add_node(
                                "flow.loop-state",
                                Some("yield"),
                                Some("返回结果".to_string()),
                                ycfg,
                                *loc,
                            )?;
                            self.connect_tails(&tails, &yid);
                            self.add_edge(&val_ref.node_id, &val_ref.pin_id, &yid, "value");
                        }
                        tails = Vec::new();
                        continue;
                    }

                    let out_type = if is_subgraph {
                        "subgraph.output"
                    } else {
                        "flow.output"
                    };
                    let out_hint = self
                        .output_id_override
                        .clone()
                        .unwrap_or_else(|| if is_subgraph { "sg_out" } else { "wf_out" }.to_string());

                    let mut wired_outputs: Vec<(String, PinRef)> = Vec::new();
                    if let Some(arg_expr) = argument {
                        match arg_expr {
                            Expr::Object { props, .. }
                                if !props.iter().any(|p| matches!(p, ObjProp::Spread(_, _))) =>
                            {
                                for prop in props {
                                    if let ObjProp::KeyVal(k, v, _) = prop {
                                        let r = self.resolve_value_ref(v, env, &mut tails)?;
                                        self.record_inferred_output(k, "Any");
                                        wired_outputs.push((k.clone(), r));
                                    }
                                }
                            }
                            single => {
                                let r = self.resolve_value_ref(single, env, &mut tails)?;
                                self.record_inferred_output("result", "Any");
                                wired_outputs.push(("result".to_string(), r));
                            }
                        }
                    }

                    let oid = self.add_node(out_type, Some(&out_hint), None, Map::new(), *loc)?;
                    self.connect_tails(&tails, &oid);
                    for (k, r) in wired_outputs {
                        self.add_edge(&r.node_id, &r.pin_id, &oid, &k);
                    }
                    tails = Vec::new();
                }
                Stmt::ExportDefault { loc, .. } => {
                    return Err(compile_err("export default 仅允许在顶层出现", *loc));
                }
                Stmt::ImportDecl { loc, .. }
                | Stmt::TypeDecl { loc, .. }
                | Stmt::FnDecl { loc, .. } => {
                    return Err(compile_err("import / type / function 声明请放在文件顶层", *loc));
                }
            }
        }
        Ok(tails)
    }
}

fn alloc_unique_pin(raw_key: &str, used_pins: &mut HashSet<String>) -> String {
    let base = sanitize_id(raw_key, "arg");
    if used_pins.insert(base.clone()) {
        return base;
    }
    let mut i = 1usize;
    loop {
        let cand = format!("{base}_{i}");
        if used_pins.insert(cand.clone()) {
            return cand;
        }
        i += 1;
    }
}

fn stmts_contain_return(stmts: &[Stmt]) -> bool {
    for s in stmts {
        match s {
            Stmt::ReturnStmt { argument: Some(_), .. } => return true,
            Stmt::IfStmt {
                consequent,
                alternate,
                ..
            } => {
                if stmts_contain_return(consequent)
                    || alternate.as_deref().is_some_and(stmts_contain_return)
                {
                    return true;
                }
            }
            Stmt::TryStmt { block, handler, .. } => {
                if stmts_contain_return(block) || stmts_contain_return(handler) {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn infer_fn_return_ports(
    return_type: Option<&TsType>,
    body: &[Stmt],
    aliases: &HashMap<String, TsType>,
) -> Vec<PortSpec> {
    if let Some(rt) = return_type {
        if let Some(props) = object_prop_names(rt, aliases) {
            return props
                .into_iter()
                .map(|(k, ty)| PortSpec::new(&sanitize_id(&k, "out"), &k, &ty))
                .collect();
        }
        let wty = ts_type_to_wire_type(rt, aliases);
        if wty != "Any" {
            return vec![PortSpec::new("result", "result", &wty)];
        }
    }
    let mut ports = Vec::new();
    let mut seen = HashSet::new();
    fn scan(stmts: &[Stmt], ports: &mut Vec<PortSpec>, seen: &mut HashSet<String>) {
        for s in stmts {
            match s {
                Stmt::ReturnStmt { argument: Some(arg), .. } => match arg {
                    Expr::Object { props, .. }
                        if !props.iter().any(|p| matches!(p, ObjProp::Spread(_, _))) =>
                    {
                        for p in props {
                            if let ObjProp::KeyVal(k, _, _) = p {
                                if seen.insert(k.clone()) {
                                    ports.push(PortSpec::new(k, k, "Any"));
                                }
                            }
                        }
                    }
                    _ => {
                        if seen.insert("result".to_string()) {
                            ports.push(PortSpec::new("result", "result", "Any"));
                        }
                    }
                },
                Stmt::IfStmt {
                    consequent,
                    alternate,
                    ..
                } => {
                    scan(consequent, ports, seen);
                    if let Some(alt) = alternate {
                        scan(alt, ports, seen);
                    }
                }
                Stmt::TryStmt { block, handler, .. } => {
                    scan(block, ports, seen);
                    scan(handler, ports, seen);
                }
                _ => {}
            }
        }
    }
    scan(body, &mut ports, &mut seen);
    ports
}

fn apply_param_defaults(
    builder: &mut ScopeBuilder<'_>,
    entry_node_id: &str,
    params: &[FnParam],
    env: &mut HashMap<String, EnvBinding>,
    tails: &mut Vec<PinRef>,
    loc: Loc,
) -> Result<(), String> {
    let defaulted: Vec<(&FnParam, &Expr)> = params
        .iter()
        .filter_map(|p| p.default.as_ref().map(|d| (p, d)))
        .collect();
    if defaulted.is_empty() {
        return Ok(());
    }
    let mut custom = Vec::new();
    let mut custom_outputs = Vec::new();
    let mut lines = Vec::new();
    let mut ret_names = Vec::new();
    for (p, def_expr) in &defaulted {
        let pid = sanitize_id(&p.name, "arg");
        let wty = p
            .ty
            .as_ref()
            .map(|t| ts_type_to_wire_type(t, builder.type_aliases))
            .unwrap_or_else(|| "Any".to_string());
        custom.push(PortSpec::new(&pid, &p.name, &wty));
        custom_outputs.push(PortSpec::new(&pid, &p.name, &wty));
        lines.push(format!(
            "const {} = inputs.{} !== undefined && inputs.{} !== null ? inputs.{} : ({});",
            p.name,
            pid,
            pid,
            pid,
            emit_js_expr(def_expr)
        ));
        ret_names.push(format!("{}: {}", pid, p.name));
    }
    lines.push(format!("return {{ {} }};", ret_names.join(", ")));
    let mut cfg = Map::new();
    cfg.insert("language".into(), Value::String("javascript".into()));
    cfg.insert("code".into(), Value::String(lines.join("\n")));
    cfg.insert("_autoPure".into(), Value::Bool(true));
    let nid = builder.add_node_meta(
        "code.script",
        Some("defaults"),
        Some("应用默认参数".into()),
        cfg,
        NodeMeta {
            custom,
            custom_outputs,
            ..Default::default()
        },
        false,
        loc,
    )?;
    builder.connect_tails(tails, &nid);
    for (p, _) in &defaulted {
        let pid = sanitize_id(&p.name, "arg");
        builder.add_edge(entry_node_id, &pid, &nid, &pid);
        env.insert(
            p.name.clone(),
            EnvBinding::Pin {
                node_id: nid.clone(),
                pin_id: pid,
            },
        );
    }
    *tails = vec![PinRef {
        node_id: nid,
        pin_id: "done".into(),
    }];
    Ok(())
}

pub fn compile_blueprint_script(
    source: &str,
    specs: &HashMap<String, NodeSpec>,
    allow_missing_plugins: bool,
) -> Result<BlueprintDoc, String> {
    let meta = extract_script_meta(source);
    let plugin_aliases: HashMap<String, PluginAliasMeta> = meta
        .as_ref()
        .and_then(|m| m.get("pluginAliases"))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let program = parse_blueprint_script(source)?;
    let mut top_env: HashMap<String, EnvBinding> = HashMap::new();
    let mut type_aliases: HashMap<String, TsType> = HashMap::new();
    let mut effect_roots: HashSet<String> = HashSet::new();
    effect_roots.insert("bp".to_string());

    let mut subgraphs: Vec<SubgraphDef> = Vec::new();
    let mut sg_map: HashMap<String, SubgraphDef> = HashMap::new();
    let mut workflow_call: Option<&Expr> = None;
    let mut default_fn_decl: Option<&Stmt> = None;
    let mut pending_sgs: Vec<(Option<&str>, &[Expr], Loc)> = Vec::new();
    let mut top_fn_decls: Vec<&Stmt> = Vec::new();

    // Pass 1: collect imports, TS types, top-level constants, legacy subgraphs, and function decls.
    for stmt in &program.body {
        match stmt {
            Stmt::ImportDecl {
                default,
                namespace,
                named,
                source: mod_src,
                ..
            } => {
                if mod_src == "bp" {
                    if let Some(ns) = namespace {
                        top_env.insert(ns.clone(), EnvBinding::Bp);
                        effect_roots.insert(ns.clone());
                    }
                    if let Some(def) = default {
                        top_env.insert(def.clone(), EnvBinding::Bp);
                        effect_roots.insert(def.clone());
                    }
                    for (orig, local) in named {
                        if orig == "bp" {
                            top_env.insert(local.clone(), EnvBinding::Bp);
                            effect_roots.insert(local.clone());
                        } else if is_bp_namespace(orig) {
                            top_env.insert(local.clone(), EnvBinding::Namespace(orig.clone()));
                            effect_roots.insert(local.clone());
                        } else if resolve_direct_bp_fn(orig).is_some() {
                            top_env.insert(local.clone(), EnvBinding::BuiltinFn(orig.clone()));
                            effect_roots.insert(local.clone());
                        }
                    }
                } else if crate::is_blueprint_path(mod_src) {
                    if let Some(def) = default {
                        top_env.insert(
                            def.clone(),
                            EnvBinding::ExternalBlueprint {
                                path: mod_src.clone(),
                            },
                        );
                        effect_roots.insert(def.clone());
                    }
                } else if let Some(plugin_ns) = mod_src.strip_prefix("bp/plugins/") {
                    if let Some(ns) = namespace.as_ref().or(default.as_ref()) {
                        top_env.insert(
                            ns.clone(),
                            EnvBinding::PluginNamespace(plugin_ns.to_string()),
                        );
                        effect_roots.insert(ns.clone());
                    }
                    for (orig, local) in named {
                        top_env.insert(
                            local.clone(),
                            EnvBinding::PluginNode(format!("{}.{}", plugin_ns, orig)),
                        );
                        effect_roots.insert(local.clone());
                    }
                }
            }
            Stmt::TypeDecl { name, ty, .. } => {
                type_aliases.insert(name.clone(), ty.clone());
            }
            Stmt::FnDecl {
                is_default, loc, ..
            } => {
                if *is_default {
                    if workflow_call.is_some() || default_fn_decl.is_some() {
                        return Err(compile_err(
                            "蓝图脚本只能包含一个顶层入口（export default function 或 workflow(...)）",
                            *loc,
                        ));
                    }
                    default_fn_decl = Some(stmt);
                } else {
                    top_fn_decls.push(stmt);
                }
            }
            Stmt::VarDecl {
                target: Pattern::Ident(name),
                init: Some(init),
                ..
            } => {
                if let Expr::Call { callee, args, loc, .. } = init {
                    if matches!(callee.as_ref(), Expr::Ident { name: cn, .. } if cn == "subgraph") {
                        let stub = parse_subgraph_stub(args, Some(name.as_str()), &top_env)?;
                        top_env.insert(name.clone(), EnvBinding::Subgraph { id: stub.id.clone() });
                        effect_roots.insert(name.clone());
                        sg_map.insert(stub.id.clone(), stub);
                        pending_sgs.push((Some(name.as_str()), args, *loc));
                        continue;
                    }
                }
                if let Some(sv) = eval_static(init, &top_env) {
                    top_env.insert(name.clone(), EnvBinding::Static(sv));
                    continue;
                }
                return Err(compile_err("顶层变量声明仅支持静态常量或 subgraph(...)", init.loc()));
            }
            Stmt::ExportDefault { expr, loc } | Stmt::ExprStmt { expr, loc } => {
                if let Expr::Call { callee, args, .. } = expr {
                    if matches!(callee.as_ref(), Expr::Ident { name, .. } if name == "workflow") {
                        if workflow_call.is_some() || default_fn_decl.is_some() {
                            return Err(compile_err("蓝图脚本只能包含一个顶层 workflow(...) 定义", *loc));
                        }
                        workflow_call = Some(expr);
                        continue;
                    }
                    if matches!(callee.as_ref(), Expr::Ident { name, .. } if name == "subgraph") {
                        let stub = parse_subgraph_stub(args, None, &top_env)?;
                        sg_map.insert(stub.id.clone(), stub);
                        pending_sgs.push((None, args, *loc));
                        continue;
                    }
                }
                return Err(compile_err(
                    "顶层仅支持 import、type/interface、function、常量声明、subgraph(...) 与 workflow(...)",
                    *loc,
                ));
            }
            _ => {
                return Err(
                    "蓝图脚本编译错误：顶层仅支持 import、type/interface、function、常量声明、subgraph(...) 与 workflow(...)"
                        .to_string(),
                );
            }
        }
    }

    // Pass 1b: classify top-level `function` declarations into Subgraph (effectful) vs Pure JS Helper
    let fn_bodies: Vec<(String, &[Stmt])> = top_fn_decls
        .iter()
        .filter_map(|s| match s {
            Stmt::FnDecl { name, body, .. } => Some((name.clone(), body.as_slice())),
            _ => None,
        })
        .collect();
    let effectful_fns = classify_effectful_functions(&fn_bodies, &effect_roots);
    let mut pure_helpers: Vec<(String, String)> = Vec::new();
    let mut effectful_fn_decls: Vec<&Stmt> = Vec::new();

    for decl in &top_fn_decls {
        let Stmt::FnDecl {
            name,
            params,
            return_type,
            body,
            ..
        } = decl
        else {
            continue;
        };
        if effectful_fns.contains(name) {
            let sg_id = sanitize_id(name, "sg");
            let inputs: Vec<PortSpec> = params
                .iter()
                .map(|p| {
                    let wty = p
                        .ty
                        .as_ref()
                        .map(|t| ts_type_to_wire_type(t, &type_aliases))
                        .unwrap_or_else(|| "Any".to_string());
                    PortSpec::new(&sanitize_id(&p.name, "arg"), &p.name, &wty)
                })
                .collect();
            let outputs = infer_fn_return_ports(return_type.as_ref(), body, &type_aliases);
            let stub = SubgraphDef {
                id: sg_id.clone(),
                name: name.clone(),
                description: None,
                inputs,
                outputs,
                nodes: Vec::new(),
                edges: Vec::new(),
                variables: Vec::new(),
                comments: Vec::new(),
            };
            top_env.insert(name.clone(), EnvBinding::Subgraph { id: sg_id.clone() });
            effect_roots.insert(name.clone());
            sg_map.insert(sg_id, stub);
            effectful_fn_decls.push(decl);
        } else {
            let js_src = emit_js_helper_fn(name, params, body);
            pure_helpers.push((name.clone(), js_src));
            top_env.insert(name.clone(), EnvBinding::PureHelper(name.clone()));
        }
    }

    // Pass 2a: compile legacy subgraph(...) bodies
    for (var_name, args, loc) in pending_sgs {
        let sg = compile_subgraph_call(
            args,
            var_name,
            specs,
            &plugin_aliases,
            &sg_map,
            &type_aliases,
            &pure_helpers,
            &effect_roots,
            &top_env,
            allow_missing_plugins,
            loc,
        )?;
        sg_map.insert(sg.id.clone(), sg.clone());
        subgraphs.push(sg);
    }

    // Pass 2b: compile effectful `function` declarations into SubgraphDefs
    for decl in effectful_fn_decls {
        let Stmt::FnDecl {
            name,
            params,
            return_type,
            body,
            loc,
            ..
        } = decl
        else {
            continue;
        };
        let sg_id = sanitize_id(name, "sg");
        let inputs: Vec<PortSpec> = params
            .iter()
            .map(|p| {
                let wty = p
                    .ty
                    .as_ref()
                    .map(|t| ts_type_to_wire_type(t, &type_aliases))
                    .unwrap_or_else(|| "Any".to_string());
                PortSpec::new(&sanitize_id(&p.name, "arg"), &p.name, &wty)
            })
            .collect();
        let mut outputs = infer_fn_return_ports(return_type.as_ref(), body, &type_aliases);
        let mut builder = ScopeBuilder::new(
            specs,
            &plugin_aliases,
            sg_map.clone(),
            &type_aliases,
            &pure_helpers,
            effect_roots.clone(),
            allow_missing_plugins,
            true,
            None,
        );
        let mut env = top_env.clone();
        let in_node_id = builder.add_node("subgraph.input", Some("sg_in"), None, Map::new(), *loc)?;
        for p in params {
            let pid = sanitize_id(&p.name, "arg");
            env.insert(
                p.name.clone(),
                EnvBinding::Pin {
                    node_id: in_node_id.clone(),
                    pin_id: pid,
                },
            );
        }
        let mut tails = vec![PinRef {
            node_id: in_node_id.clone(),
            pin_id: "done".to_string(),
        }];
        apply_param_defaults(&mut builder, &in_node_id, params, &mut env, &mut tails, *loc)?;
        let _ = builder.compile_stmts(body, &mut env, tails, true)?;
        if outputs.is_empty() && !builder.inferred_outputs.is_empty() {
            outputs = builder.inferred_outputs.clone();
        }
        let sg = SubgraphDef {
            id: sg_id.clone(),
            name: name.clone(),
            description: None,
            inputs,
            outputs,
            nodes: builder.nodes,
            edges: builder.edges,
            variables: builder.variables,
            comments: Vec::new(),
        };
        sg_map.insert(sg_id, sg.clone());
        subgraphs.push(sg);
    }

    // Pass 3: compile main workflow (`export default function ...` OR `export default workflow(...)`)
    let mut doc = if let Some(Stmt::FnDecl {
        name,
        params,
        return_type,
        body,
        loc,
        ..
    }) = default_fn_decl
    {
        let wf_inputs: Vec<PortSpec> = params
            .iter()
            .map(|p| {
                let wty = p
                    .ty
                    .as_ref()
                    .map(|t| ts_type_to_wire_type(t, &type_aliases))
                    .unwrap_or_else(|| "Any".to_string());
                PortSpec::new(&sanitize_id(&p.name, "arg"), &p.name, &wty)
            })
            .collect();
        let mut wf_outputs = infer_fn_return_ports(return_type.as_ref(), body, &type_aliases);
        let mut builder = ScopeBuilder::new(
            specs,
            &plugin_aliases,
            sg_map,
            &type_aliases,
            &pure_helpers,
            effect_roots,
            allow_missing_plugins,
            false,
            None,
        );
        let mut env = top_env.clone();
        env.entry("bp".to_string()).or_insert(EnvBinding::Bp);
        let start_id = builder.add_node("flow.start", Some("start"), None, Map::new(), *loc)?;
        for p in params {
            let pid = sanitize_id(&p.name, "arg");
            env.insert(
                p.name.clone(),
                EnvBinding::Pin {
                    node_id: start_id.clone(),
                    pin_id: pid,
                },
            );
        }
        let mut tails = vec![PinRef {
            node_id: start_id.clone(),
            pin_id: "done".to_string(),
        }];
        apply_param_defaults(&mut builder, &start_id, params, &mut env, &mut tails, *loc)?;
        let _ = builder.compile_stmts(body, &mut env, tails, false)?;
        if wf_outputs.is_empty() && !builder.inferred_outputs.is_empty() {
            wf_outputs = builder.inferred_outputs.clone();
        }
        BlueprintDoc {
            format_version: 1,
            name: name.clone(),
            description: None,
            demo: None,
            locked: None,
            nodes: builder.nodes,
            edges: builder.edges,
            variables: builder.variables,
            comments: Vec::new(),
            subgraphs,
            inputs: wf_inputs,
            outputs: wf_outputs,
            plugins: Vec::new(),
            extra: Map::new(),
        }
    } else if let Some(Expr::Call { args, loc, .. }) = workflow_call {
        let mut idx = 0usize;
        let mut name = "未命名蓝图".to_string();
        if let Some(Expr::Literal {
            value: Value::String(s),
            ..
        }) = args.get(idx)
        {
            name = s.clone();
            idx += 1;
        }

        let mut description: Option<String> = None;
        let mut demo: Option<bool> = None;
        let mut wf_inputs: Vec<PortSpec> = Vec::new();
        let mut wf_outputs: Vec<PortSpec> = Vec::new();
        let mut wf_vars: Vec<VariableDef> = Vec::new();
        let mut start_id = "start".to_string();
        let mut no_start = false;
        let mut output_id_override: Option<String> = None;

        if let Some(Expr::Object { props, .. }) = args.get(idx) {
            for prop in props {
                let ObjProp::KeyVal(k, v, _) = prop else { continue };
                match k.as_str() {
                    "description" => {
                        if let Some(Value::String(s)) = eval_static(v, &top_env) {
                            description = Some(s);
                        }
                    }
                    "demo" => {
                        if let Some(Value::Bool(b)) = eval_static(v, &top_env) {
                            demo = Some(b);
                        }
                    }
                    "noStart" => {
                        if let Some(Value::Bool(b)) = eval_static(v, &top_env) {
                            no_start = b;
                        }
                    }
                    "startId" => {
                        if let Some(Value::String(s)) = eval_static(v, &top_env) {
                            start_id = s;
                        }
                    }
                    "outputId" => {
                        if let Some(Value::String(s)) = eval_static(v, &top_env) {
                            output_id_override = Some(s);
                        }
                    }
                    "inputs" => wf_inputs = parse_pin_type_map(v, &top_env, "主蓝图")?,
                    "outputs" => wf_outputs = parse_pin_type_map(v, &top_env, "主蓝图")?,
                    "variables" => {
                        if let Some(val) = eval_static(v, &top_env) {
                            if let Ok(vars) = serde_json::from_value::<Vec<VariableDef>>(val) {
                                wf_vars = vars;
                            }
                        }
                    }
                    _ => {}
                }
            }
            idx += 1;
        }

        let Some(Expr::ArrowFn { params, body, .. }) = args.get(idx) else {
            return Err(compile_err("workflow(...) 缺少函数体 (bp) => { ... }", *loc));
        };

        let mut wf_effect_roots = effect_roots;
        let bp_name = match params.first() {
            Some(Pattern::Ident(s)) => s.clone(),
            _ => "bp".to_string(),
        };
        wf_effect_roots.insert(bp_name.clone());

        let mut builder = ScopeBuilder::new(
            specs,
            &plugin_aliases,
            sg_map,
            &type_aliases,
            &pure_helpers,
            wf_effect_roots,
            allow_missing_plugins,
            false,
            output_id_override,
        );
        builder.variables = wf_vars;
        let mut env = top_env.clone();
        env.insert(bp_name, EnvBinding::Bp);

        let init_tails = if !no_start {
            let actual_start_id = builder.add_node("flow.start", Some(&start_id), None, Map::new(), *loc)?;
            if let Some(p1) = params.get(1) {
                match p1 {
                    Pattern::Ident(inp_name) => {
                        env.insert(
                            inp_name.clone(),
                            EnvBinding::Node {
                                node_id: actual_start_id.clone(),
                                type_id: "flow.start".to_string(),
                                default_pin: wf_inputs.first().map(|p| p.id.clone()),
                            },
                        );
                    }
                    Pattern::Object(props) => {
                        for (k, alias) in props {
                            env.insert(
                                alias.clone(),
                                EnvBinding::Pin {
                                    node_id: actual_start_id.clone(),
                                    pin_id: k.clone(),
                                },
                            );
                        }
                    }
                    _ => {}
                }
            }
            vec![PinRef {
                node_id: actual_start_id,
                pin_id: "done".to_string(),
            }]
        } else {
            Vec::new()
        };

        let _ = builder.compile_stmts(body, &mut env, init_tails, false)?;
        if wf_outputs.is_empty() && !builder.inferred_outputs.is_empty() {
            wf_outputs = builder.inferred_outputs.clone();
        }

        BlueprintDoc {
            format_version: 1,
            name,
            description,
            demo,
            locked: None,
            nodes: builder.nodes,
            edges: builder.edges,
            variables: builder.variables,
            comments: Vec::new(),
            subgraphs,
            inputs: wf_inputs,
            outputs: wf_outputs,
            plugins: Vec::new(),
            extra: Map::new(),
        }
    } else {
        return Err("蓝图脚本编译错误：缺少顶层入口（export default function 或 workflow(...)）".to_string());
    };

    if let Some(ref m) = meta {
        apply_script_meta(&mut doc, m);
    }

    Ok(doc)
}

fn parse_subgraph_stub(
    args: &[Expr],
    var_name: Option<&str>,
    top_env: &HashMap<String, EnvBinding>,
) -> Result<SubgraphDef, String> {
    let mut idx = 0usize;
    let mut name = var_name.unwrap_or("子蓝图").to_string();
    if let Some(Expr::Literal {
        value: Value::String(s),
        ..
    }) = args.get(idx)
    {
        name = s.clone();
        idx += 1;
    }
    let mut sg_id = sanitize_id(var_name.unwrap_or(&name), "sg");
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    if let Some(Expr::Object { props, .. }) = args.get(idx) {
        for prop in props {
            let ObjProp::KeyVal(k, v, _) = prop else { continue };
            match k.as_str() {
                "id" => {
                    if let Some(Value::String(s)) = eval_static(v, top_env) {
                        sg_id = sanitize_id(&s, &sg_id);
                    }
                }
                "inputs" => inputs = parse_pin_type_map(v, top_env, "子蓝图")?,
                "outputs" => outputs = parse_pin_type_map(v, top_env, "子蓝图")?,
                _ => {}
            }
        }
    }
    Ok(SubgraphDef {
        id: sg_id,
        name,
        inputs,
        outputs,
        nodes: Vec::new(),
        edges: Vec::new(),
        variables: Vec::new(),
        comments: Vec::new(),
        description: None,
    })
}

#[allow(clippy::too_many_arguments)]
fn compile_subgraph_call(
    args: &[Expr],
    var_name: Option<&str>,
    specs: &HashMap<String, NodeSpec>,
    plugin_aliases: &HashMap<String, PluginAliasMeta>,
    existing_sgs: &HashMap<String, SubgraphDef>,
    type_aliases: &HashMap<String, TsType>,
    pure_helpers: &[(String, String)],
    effect_roots: &HashSet<String>,
    top_env: &HashMap<String, EnvBinding>,
    allow_missing: bool,
    loc: Loc,
) -> Result<SubgraphDef, String> {
    let mut idx = 0usize;
    let mut name = var_name.unwrap_or("子蓝图").to_string();
    if let Some(Expr::Literal {
        value: Value::String(s),
        ..
    }) = args.get(idx)
    {
        name = s.clone();
        idx += 1;
    }

    let mut sg_id = sanitize_id(var_name.unwrap_or(&name), "sg");
    let mut inputs = Vec::new();
    let mut outputs = Vec::new();
    let mut variables = Vec::new();
    let mut input_id = "sg_in".to_string();
    let mut no_input = false;
    let mut output_id_override: Option<String> = None;

    if let Some(Expr::Object { props, .. }) = args.get(idx) {
        for prop in props {
            let ObjProp::KeyVal(k, v, _) = prop else { continue };
            match k.as_str() {
                "id" => {
                    if let Some(Value::String(s)) = eval_static(v, top_env) {
                        sg_id = sanitize_id(&s, &sg_id);
                    }
                }
                "inputs" => inputs = parse_pin_type_map(v, top_env, "子蓝图")?,
                "outputs" => outputs = parse_pin_type_map(v, top_env, "子蓝图")?,
                "variables" => {
                    if let Some(val) = eval_static(v, top_env) {
                        if let Ok(vars) = serde_json::from_value::<Vec<VariableDef>>(val) {
                            variables = vars;
                        }
                    }
                }
                "noInput" => {
                    if let Some(Value::Bool(b)) = eval_static(v, top_env) {
                        no_input = b;
                    }
                }
                "inputId" => {
                    if let Some(Value::String(s)) = eval_static(v, top_env) {
                        input_id = s;
                    }
                }
                "outputId" => {
                    if let Some(Value::String(s)) = eval_static(v, top_env) {
                        output_id_override = Some(s);
                    }
                }
                _ => {}
            }
        }
        idx += 1;
    }

    let Some(Expr::ArrowFn { params, body, .. }) = args.get(idx) else {
        return Err(compile_err("subgraph(...) 缺少函数体 (bp, input) => { ... }", loc));
    };

    let mut sg_effect_roots = effect_roots.clone();
    let bp_name = match params.first() {
        Some(Pattern::Ident(s)) => s.clone(),
        _ => "bp".to_string(),
    };
    sg_effect_roots.insert(bp_name.clone());

    let mut builder = ScopeBuilder::new(
        specs,
        plugin_aliases,
        existing_sgs.clone(),
        type_aliases,
        pure_helpers,
        sg_effect_roots,
        allow_missing,
        true,
        output_id_override,
    );
    builder.variables = variables;
    let mut env = top_env.clone();
    env.insert(bp_name, EnvBinding::Bp);

    let init_tails = if !no_input {
        let in_node_id = builder.add_node("subgraph.input", Some(&input_id), None, Map::new(), loc)?;
        if let Some(p1) = params.get(1) {
            match p1 {
                Pattern::Ident(n) => {
                    env.insert(
                        n.clone(),
                        EnvBinding::Node {
                            node_id: in_node_id.clone(),
                            type_id: "subgraph.input".to_string(),
                            default_pin: inputs.first().map(|p| p.id.clone()),
                        },
                    );
                }
                Pattern::Object(props) => {
                    for (k, alias) in props {
                        env.insert(
                            alias.clone(),
                            EnvBinding::Pin {
                                node_id: in_node_id.clone(),
                                pin_id: k.clone(),
                            },
                        );
                    }
                }
                _ => {}
            }
        }
        vec![PinRef {
            node_id: in_node_id,
            pin_id: "done".to_string(),
        }]
    } else {
        Vec::new()
    };

    let _ = builder.compile_stmts(body, &mut env, init_tails, true)?;

    Ok(SubgraphDef {
        id: sg_id,
        name,
        description: None,
        inputs,
        outputs,
        nodes: builder.nodes,
        edges: builder.edges,
        variables: builder.variables,
        comments: Vec::new(),
    })
}
