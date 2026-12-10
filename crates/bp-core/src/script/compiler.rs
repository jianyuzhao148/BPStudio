use crate::script::parser::{parse_blueprint_script, Expr, Loc, Pattern, Stmt};
use crate::types::{
    BlueprintDoc, Edge, NodeInstance, NodeMode, NodeSpec, PinRef, PluginDecl, PortSpec, SubgraphDef,
    VariableDef,
};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

#[derive(Debug, Clone)]
enum EnvBinding {
    Bp,
    Static(Value),
    Node {
        node_id: String,
        #[allow(dead_code)]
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
        "readXml" => Some("xml.load"),
        "writeXml" => Some("xml.save"),
        "syncDir" => Some("file.sync"),
        "renameExt" => Some("file.rename-ext"),
        "hashManifest" => Some("file.hash-manifest"),
        "diffManifest" => Some("file.diff-manifest"),
        "verifyZip" => Some("file.verify-zip"),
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
        "xml.load" => Some("readXml"),
        "xml.save" => Some("writeXml"),
        "file.sync" => Some("syncDir"),
        "file.rename-ext" => Some("renameExt"),
        "file.hash-manifest" => Some("hashManifest"),
        "file.diff-manifest" => Some("diffManifest"),
        "file.verify-zip" => Some("verifyZip"),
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
        "flow.foreach" | "flow.for-range" => return Some("finalState".to_string()),
        "flow.pause" => return Some("value".to_string()),
        "flow.catch" => return Some("error".to_string()),
        "text.regex" => return Some("result".to_string()),
        _ => {}
    }
    spec.and_then(|s| s.outputs.iter().find(|p| p.port_type != "Exec").map(|p| p.id.clone()))
}

fn map_param_alias<'a>(type_id: &str, key: &'a str) -> &'a str {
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
    let re = regex::Regex::new(r"(?m)^[ \t]*//\s*@bp-meta\s+\{.*\}\s*(?:\r?\n)?").unwrap();
    let stripped = re.replace_all(source, "");
    let trimmed = stripped.trim_end_matches(|c| c == '\r' || c == '\n');
    match build_script_meta(doc) {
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
                out.push(eval_static(el, env)?);
            }
            Some(Value::Array(out))
        }
        Expr::Object { props, .. } => {
            let mut out = Map::new();
            for (k, v, _) in props {
                out.insert(k.clone(), eval_static(v, env)?);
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
    for (key, val_expr, loc) in props {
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

struct ScopeBuilder<'a> {
    specs: &'a HashMap<String, NodeSpec>,
    allow_missing: bool,
    nodes: Vec<NodeInstance>,
    edges: Vec<Edge>,
    id_counts: HashMap<String, usize>,
    next_x: f64,
    next_y: f64,
}

impl<'a> ScopeBuilder<'a> {
    fn new(specs: &'a HashMap<String, NodeSpec>, allow_missing: bool) -> Self {
        Self {
            specs,
            allow_missing,
            nodes: Vec::new(),
            edges: Vec::new(),
            id_counts: HashMap::new(),
            next_x: 80.0,
            next_y: 120.0,
        }
    }

    fn alloc_id(&mut self, hint: &str) -> String {
        let base = sanitize_id(hint, "node");
        let count = self.id_counts.entry(base.clone()).or_insert(0);
        *count += 1;
        if *count == 1 && !self.nodes.iter().any(|n| n.id == base) {
            base
        } else {
            format!("{}_{}", base, *count)
        }
    }

    fn add_node(
        &mut self,
        type_id: &str,
        id_hint: Option<&str>,
        name: Option<String>,
        config: Map<String, Value>,
        loc: Loc,
    ) -> Result<String, String> {
        if !self.allow_missing && !self.specs.contains_key(type_id) {
            return Err(compile_err(&format!("未知节点类型：{}", type_id), loc));
        }
        let id = self.alloc_id(id_hint.unwrap_or(type_id));
        let is_pure = self
            .specs
            .get(type_id)
            .map(|s| s.mode == NodeMode::Pure)
            .unwrap_or(false);
        let (x, y) = if is_pure {
            let pos = (self.next_x, self.next_y + 160.0);
            pos
        } else {
            let pos = (self.next_x, self.next_y);
            self.next_x += 240.0;
            pos
        };
        self.nodes.push(NodeInstance {
            id: id.clone(),
            type_id: type_id.to_string(),
            version: 1,
            x,
            y,
            name,
            breakpoint: None,
            config,
            custom: Vec::new(),
            pin_labels: None,
            extra: Map::new(),
        });
        Ok(id)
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

    fn resolve_value_ref(
        &mut self,
        expr: &Expr,
        env: &HashMap<String, EnvBinding>,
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
                Some(EnvBinding::Static(v)) => self.materialize_literal(v, *loc),
                _ => Err(compile_err(&format!("未定义的引用：{}", name), *loc)),
            },
            Expr::Member {
                object,
                property,
                loc,
            } => {
                if let Expr::Ident { name, .. } = object.as_ref() {
                    if let Some(EnvBinding::Node { node_id, .. }) = env.get(name) {
                        return Ok(PinRef {
                            node_id: node_id.clone(),
                            pin_id: property.clone(),
                        });
                    }
                }
                Err(compile_err("仅支持 node.pin 形式的引脚引用", *loc))
            }
            Expr::Literal { value, loc } => self.materialize_literal(value, *loc),
            Expr::Binary {
                op,
                left,
                right,
                loc,
            } => {
                let lref = self.resolve_value_ref(left, env)?;
                let rref = self.resolve_value_ref(right, env)?;
                let (type_id, norm_op) = match op.as_str() {
                    "+" | "-" | "*" | "/" | "%" => ("data.add", op.as_str()),
                    ">" | ">=" | "<" | "<=" => ("data.greater", op.as_str()),
                    "==" | "===" => ("data.greater", "=="),
                    "!=" | "!==" => ("data.greater", "!="),
                    other => {
                        return Err(compile_err(&format!("不支持的二元运算符：{}", other), *loc))
                    }
                };
                let mut cfg = Map::new();
                cfg.insert("op".to_string(), Value::String(norm_op.to_string()));
                let nid = self.add_node(type_id, None, None, cfg, *loc)?;
                self.add_edge(&lref.node_id, &lref.pin_id, &nid, "a");
                self.add_edge(&rref.node_id, &rref.pin_id, &nid, "b");
                Ok(PinRef {
                    node_id: nid,
                    pin_id: "value".to_string(),
                })
            }
            Expr::Call { .. } => {
                let (nid, type_id, _) = self.compile_bp_call(expr, env, &[], None)?;
                let pin = default_output_pin(&type_id, self.specs.get(&type_id))
                    .ok_or_else(|| compile_err("该节点没有默认数据输出引脚", expr.loc()))?;
                Ok(PinRef {
                    node_id: nid,
                    pin_id: pin,
                })
            }
            _ => {
                if let Some(v) = eval_static(expr, env) {
                    return self.materialize_literal(&v, expr.loc());
                }
                Err(compile_err("无法解析为蓝图数据连线或常量", expr.loc()))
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
    ) -> Result<(String, String, Vec<PinRef>), String> {
        let Expr::Call { callee, args, loc } = expr else {
            return Err(compile_err("期望 bp.<节点>(...) 调用", expr.loc()));
        };

        let (method, explicit_type_id) = match callee.as_ref() {
            Expr::Member {
                object, property, ..
            } => {
                if let Expr::Ident { name, .. } = object.as_ref() {
                    if !matches!(env.get(name), Some(EnvBinding::Bp)) {
                        return Err(compile_err(&format!("未知调用对象：{}", name), *loc));
                    }
                }
                if property == "node" {
                    let type_str = args
                        .first()
                        .and_then(|e| eval_static(e, env))
                        .and_then(|v| v.as_str().map(|s| s.to_string()))
                        .ok_or_else(|| compile_err("bp.node(...) 第一个参数必须是节点 typeId 字符串", *loc))?;
                    ("node", Some(type_str))
                } else {
                    (property.as_str(), None)
                }
            }
            Expr::Ident { name, .. } => {
                if let Some(EnvBinding::Subgraph { id }) = env.get(name) {
                    // Direct subgraph invocation: mySubgraph({ ... })
                    let mut cfg = Map::new();
                    cfg.insert("subgraphId".to_string(), Value::String(id.clone()));
                    let nid = self.add_node("flow.subgraph", var_hint, Some(name.clone()), cfg, *loc)?;
                    self.connect_tails(tails, &nid);
                    if let Some(Expr::Object { props, .. }) = args.first() {
                        for (k, v, _) in props {
                            let r = self.resolve_value_ref(v, env)?;
                            self.add_edge(&r.node_id, &r.pin_id, &nid, k);
                        }
                    }
                    return Ok((
                        nid.clone(),
                        "flow.subgraph".to_string(),
                        vec![PinRef {
                            node_id: nid,
                            pin_id: "done".to_string(),
                        }],
                    ));
                }
                return Err(compile_err(&format!("不支持直接调用 {}", name), *loc));
            }
            _ => return Err(compile_err("不支持的调用表达式", *loc)),
        };

        let type_id = if let Some(tid) = explicit_type_id {
            tid
        } else if let Some(tid) = resolve_builtin_alias(method) {
            tid.to_string()
        } else {
            return Err(compile_err(&format!("未知蓝图节点别名：bp.{}", method), *loc));
        };

        let mut arg_idx = if method == "node" { 1 } else { 0 };
        let mut node_name: Option<String> = None;
        if let Some(Expr::Literal {
            value: Value::String(s),
            ..
        }) = args.get(arg_idx)
        {
            // Distinguish node label vs single literal value for pure literal nodes
            let is_literal_node = matches!(type_id.as_str(), "data.text" | "json.parse");
            if !is_literal_node || args.len() > arg_idx + 1 {
                node_name = Some(s.clone());
                arg_idx += 1;
            }
        }

        // Control-flow special forms: forEach, forRange, parallel, retry
        if type_id == "flow.for-range" {
            return self.compile_for_range(args, arg_idx, node_name, var_hint, env, tails, *loc);
        }
        if type_id == "flow.foreach" {
            return self.compile_for_each(args, arg_idx, node_name, var_hint, env, tails, *loc);
        }
        if type_id == "flow.parallel" {
            return self.compile_parallel(args, arg_idx, node_name, var_hint, env, tails, *loc);
        }

        let mut cfg = Map::new();
        let mut wired_inputs: Vec<(String, PinRef)> = Vec::new();
        let mut id_override: Option<String> = None;

        if let Some(arg) = args.get(arg_idx) {
            match arg {
                Expr::Object { props, .. } => {
                    for (raw_k, v_expr, _) in props {
                        if raw_k == "id" {
                            if let Some(Value::String(s)) = eval_static(v_expr, env) {
                                id_override = Some(s);
                            }
                            continue;
                        }
                        let k = map_param_alias(&type_id, raw_k);
                        let is_data_pin = self
                            .specs
                            .get(&type_id)
                            .map(|s| s.inputs.iter().any(|p| p.id == k && p.port_type != "Exec"))
                            .unwrap_or(false);
                        if let Some(static_v) = eval_static(v_expr, env) {
                            cfg.insert(k.to_string(), static_v);
                        } else if is_data_pin || self.allow_missing {
                            let r = self.resolve_value_ref(v_expr, env)?;
                            wired_inputs.push((k.to_string(), r));
                        } else {
                            let r = self.resolve_value_ref(v_expr, env)?;
                            wired_inputs.push((k.to_string(), r));
                        }
                    }
                }
                single_expr => {
                    // Single positional argument mapped to primary data input or value config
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
                        cfg.insert(key.to_string(), static_v);
                    } else if let Some(pin) = primary_pin {
                        let r = self.resolve_value_ref(single_expr, env)?;
                        wired_inputs.push((pin, r));
                    }
                }
            }
        }

        let nid = self.add_node(
            &type_id,
            id_override.as_deref().or(var_hint),
            node_name,
            cfg,
            *loc,
        )?;
        for (pin, src) in wired_inputs {
            self.add_edge(&src.node_id, &src.pin_id, &nid, &pin);
        }

        let is_pure = self
            .specs
            .get(&type_id)
            .map(|s| s.mode == NodeMode::Pure)
            .unwrap_or(false);
        let next_tails = if is_pure {
            tails.to_vec()
        } else {
            self.connect_tails(tails, &nid);
            let exit_pin = self
                .specs
                .get(&type_id)
                .and_then(|s| s.outputs.iter().find(|p| p.port_type == "Exec").map(|p| p.id.clone()));
            match exit_pin {
                Some(ep) => vec![PinRef {
                    node_id: nid.clone(),
                    pin_id: ep,
                }],
                None => Vec::new(),
            }
        };

        Ok((nid, type_id, next_tails))
    }

    fn compile_for_range(
        &mut self,
        args: &[Expr],
        mut idx: usize,
        node_name: Option<String>,
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>), String> {
        let mut cfg = Map::new();
        let mut wired = Vec::new();
        if let Some(Expr::Object { props, .. }) = args.get(idx) {
            for (k, v, _) in props {
                if let Some(sv) = eval_static(v, env) {
                    cfg.insert(k.clone(), sv);
                } else {
                    wired.push((k.clone(), self.resolve_value_ref(v, env)?));
                }
            }
            idx += 1;
        }
        let nid = self.add_node("flow.for-range", var_hint, node_name, cfg, loc)?;
        for (pin, src) in wired {
            self.add_edge(&src.node_id, &src.pin_id, &nid, &pin);
        }
        self.connect_tails(tails, &nid);

        if let Some(Expr::ArrowFn { params, body, .. }) = args.get(idx) {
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
            let _ = self.compile_stmts(
                body,
                &mut body_env,
                vec![PinRef {
                    node_id: nid.clone(),
                    pin_id: "each".to_string(),
                }],
                false,
            )?;
        }

        Ok((
            nid.clone(),
            "flow.for-range".to_string(),
            vec![PinRef {
                node_id: nid,
                pin_id: "done".to_string(),
            }],
        ))
    }

    fn compile_for_each(
        &mut self,
        args: &[Expr],
        mut idx: usize,
        node_name: Option<String>,
        var_hint: Option<&str>,
        env: &HashMap<String, EnvBinding>,
        tails: &[PinRef],
        loc: Loc,
    ) -> Result<(String, String, Vec<PinRef>), String> {
        let items_ref = if let Some(items_expr) = args.get(idx) {
            idx += 1;
            Some(self.resolve_value_ref(items_expr, env)?)
        } else {
            None
        };
        let mut cfg = Map::new();
        let mut wired = Vec::new();
        if let Some(Expr::Object { props, .. }) = args.get(idx) {
            for (k, v, _) in props {
                if let Some(sv) = eval_static(v, env) {
                    if k == "initialState" {
                        wired.push((k.clone(), self.materialize_literal(&sv, loc)?));
                    } else {
                        cfg.insert(k.clone(), sv);
                    }
                } else {
                    wired.push((k.clone(), self.resolve_value_ref(v, env)?));
                }
            }
            idx += 1;
        }
        let nid = self.add_node("flow.foreach", var_hint, node_name, cfg, loc)?;
        if let Some(ir) = items_ref {
            self.add_edge(&ir.node_id, &ir.pin_id, &nid, "items");
        }
        for (pin, src) in wired {
            self.add_edge(&src.node_id, &src.pin_id, &nid, &pin);
        }
        self.connect_tails(tails, &nid);

        if let Some(Expr::ArrowFn { params, body, .. }) = args.get(idx) {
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
            let _ = self.compile_stmts(
                body,
                &mut body_env,
                vec![PinRef {
                    node_id: nid.clone(),
                    pin_id: "each".to_string(),
                }],
                false,
            )?;
        }

        Ok((
            nid.clone(),
            "flow.foreach".to_string(),
            vec![PinRef {
                node_id: nid,
                pin_id: "done".to_string(),
            }],
        ))
    }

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
        let mut cfg = Map::new();
        if let Some(Expr::Object { props, .. }) = args.get(idx) {
            for (k, v, _) in props {
                if let Some(sv) = eval_static(v, env) {
                    cfg.insert(k.clone(), sv);
                }
            }
            idx += 1;
        }
        let nid = self.add_node("flow.parallel", var_hint, node_name, cfg, loc)?;
        self.connect_tails(tails, &nid);

        if let Some(Expr::Array { elements, .. }) = args.get(idx) {
            for (b_idx, el) in elements.iter().take(3).enumerate() {
                if let Expr::ArrowFn { body, .. } = el {
                    let mut b_env = env.clone();
                    let _ = self.compile_stmts(
                        body,
                        &mut b_env,
                        vec![PinRef {
                            node_id: nid.clone(),
                            pin_id: format!("branch{}", b_idx),
                        }],
                        false,
                    )?;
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

    fn compile_stmts(
        &mut self,
        stmts: &[Stmt],
        env: &mut HashMap<String, EnvBinding>,
        mut tails: Vec<PinRef>,
        is_subgraph: bool,
    ) -> Result<Vec<PinRef>, String> {
        for stmt in stmts {
            match stmt {
                Stmt::VarDecl { target, init, loc } => {
                    let hint = match target {
                        Pattern::Ident(s) => Some(s.as_str()),
                        _ => None,
                    };
                    if let Expr::Call { .. } = init {
                        let (nid, tid, next_tails) = self.compile_bp_call(init, env, &tails, hint)?;
                        tails = next_tails;
                        let def_pin = default_output_pin(&tid, self.specs.get(&tid));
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
                                for (k, alias) in props {
                                    env.insert(
                                        alias.clone(),
                                        EnvBinding::Pin {
                                            node_id: nid.clone(),
                                            pin_id: k.clone(),
                                        },
                                    );
                                }
                            }
                            Pattern::Array(_) => {
                                return Err(compile_err("暂不支持数组解构节点返回值", *loc));
                            }
                        }
                    } else if let Some(static_v) = eval_static(init, env) {
                        if let Pattern::Ident(name) = target {
                            env.insert(name.clone(), EnvBinding::Static(static_v));
                        }
                    } else {
                        let r = self.resolve_value_ref(init, env)?;
                        if let Pattern::Ident(name) = target {
                            env.insert(
                                name.clone(),
                                EnvBinding::Pin {
                                    node_id: r.node_id,
                                    pin_id: r.pin_id,
                                },
                            );
                        }
                    }
                }
                Stmt::ExprStmt { expr, .. } => {
                    if let Expr::Call { .. } = expr {
                        let (_, _, next_tails) = self.compile_bp_call(expr, env, &tails, None)?;
                        tails = next_tails;
                    }
                }
                Stmt::IfStmt {
                    test,
                    consequent,
                    alternate,
                    loc,
                } => {
                    let cond_ref = self.resolve_value_ref(test, env)?;
                    let if_id = self.add_node("flow.if", Some("branch"), None, Map::new(), *loc)?;
                    self.connect_tails(&tails, &if_id);
                    self.add_edge(&cond_ref.node_id, &cond_ref.pin_id, &if_id, "value");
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
                                node_id: if_id.clone(),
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
                    let catch_id = self.add_node("flow.catch", Some("catch"), None, Map::new(), *loc)?;
                    for node in self.nodes[before_len..self.nodes.len() - 1].to_vec() {
                        let has_failed = self
                            .specs
                            .get(&node.type_id)
                            .map(|s| s.outputs.iter().any(|p| p.id == "failed" && p.port_type == "Exec"))
                            .unwrap_or(false);
                        if has_failed {
                            self.add_edge(&node.id, "failed", &catch_id, "in");
                        }
                    }
                    let mut catch_env = env.clone();
                    if let Some(err_var) = handler_param {
                        catch_env.insert(
                            err_var.clone(),
                            EnvBinding::Pin {
                                node_id: catch_id.clone(),
                                pin_id: "error".to_string(),
                            },
                        );
                    }
                    let catch_tails = self.compile_stmts(
                        handler,
                        &mut catch_env,
                        vec![PinRef {
                            node_id: catch_id,
                            pin_id: "done".to_string(),
                        }],
                        is_subgraph,
                    )?;
                    tails = [try_tails, catch_tails].concat();
                }
                Stmt::BreakStmt { loc } => {
                    let bid = self.add_node("flow.break", Some("break"), None, Map::new(), *loc)?;
                    self.connect_tails(&tails, &bid);
                    tails = Vec::new();
                }
                Stmt::ReturnStmt { argument, loc } => {
                    let out_type = if is_subgraph {
                        "subgraph.output"
                    } else {
                        "flow.output"
                    };
                    let out_hint = if is_subgraph { "sg_out" } else { "wf_out" };
                    let oid = self.add_node(out_type, Some(out_hint), None, Map::new(), *loc)?;
                    self.connect_tails(&tails, &oid);
                    if let Some(Expr::Object { props, .. }) = argument {
                        for (k, v, _) in props {
                            let r = self.resolve_value_ref(v, env)?;
                            self.add_edge(&r.node_id, &r.pin_id, &oid, k);
                        }
                    }
                    tails = Vec::new();
                }
                Stmt::ExportDefault { loc, .. } => {
                    return Err(compile_err("export default 仅允许在顶层出现", *loc));
                }
            }
        }
        Ok(tails)
    }
}

pub fn compile_blueprint_script(
    source: &str,
    specs: &HashMap<String, NodeSpec>,
    allow_missing_plugins: bool,
) -> Result<BlueprintDoc, String> {
    let meta = extract_script_meta(source);
    let program = parse_blueprint_script(source)?;
    let mut top_env: HashMap<String, EnvBinding> = HashMap::new();
    let mut subgraphs: Vec<SubgraphDef> = Vec::new();
    let mut workflow_call: Option<&Expr> = None;

    for stmt in &program.body {
        match stmt {
            Stmt::VarDecl {
                target: Pattern::Ident(name),
                init,
                ..
            } => {
                if let Expr::Call { callee, args, loc } = init {
                    if matches!(callee.as_ref(), Expr::Ident { name: cn, .. } if cn == "subgraph") {
                        let sg = compile_subgraph_call(
                            args,
                            Some(name.as_str()),
                            specs,
                            &top_env,
                            allow_missing_plugins,
                            *loc,
                        )?;
                        top_env.insert(name.clone(), EnvBinding::Subgraph { id: sg.id.clone() });
                        subgraphs.push(sg);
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
                        if workflow_call.is_some() {
                            return Err(compile_err("蓝图脚本只能包含一个顶层 workflow(...) 定义", *loc));
                        }
                        workflow_call = Some(expr);
                        continue;
                    }
                    if matches!(callee.as_ref(), Expr::Ident { name, .. } if name == "subgraph") {
                        let sg = compile_subgraph_call(
                            args,
                            None,
                            specs,
                            &top_env,
                            allow_missing_plugins,
                            *loc,
                        )?;
                        subgraphs.push(sg);
                        continue;
                    }
                }
                return Err(compile_err("顶层仅支持常量声明、subgraph(...) 与 workflow(...)", *loc));
            }
            _ => {
                return Err("蓝图脚本编译错误：顶层仅支持常量声明、subgraph(...) 与 workflow(...)".to_string());
            }
        }
    }

    let Some(Expr::Call { args, loc, .. }) = workflow_call else {
        return Err("蓝图脚本编译错误：缺少顶层 workflow(...) 定义".to_string());
    };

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

    if let Some(Expr::Object { props, .. }) = args.get(idx) {
        for (k, v, _) in props {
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
                "startId" => {
                    if let Some(Value::String(s)) = eval_static(v, &top_env) {
                        start_id = s;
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

    let mut builder = ScopeBuilder::new(specs, allow_missing_plugins);
    let actual_start_id = builder.add_node("flow.start", Some(&start_id), None, Map::new(), *loc)?;
    let mut env = top_env.clone();
    let bp_name = match params.first() {
        Some(Pattern::Ident(s)) => s.clone(),
        _ => "bp".to_string(),
    };
    env.insert(bp_name, EnvBinding::Bp);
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

    let _ = builder.compile_stmts(
        body,
        &mut env,
        vec![PinRef {
            node_id: actual_start_id,
            pin_id: "done".to_string(),
        }],
        false,
    )?;

    let mut doc = BlueprintDoc {
        format_version: 1,
        name,
        description,
        demo,
        locked: None,
        nodes: builder.nodes,
        edges: builder.edges,
        variables: wf_vars,
        comments: Vec::new(),
        subgraphs,
        inputs: wf_inputs,
        outputs: wf_outputs,
        plugins: Vec::new(),
        extra: Map::new(),
    };

    if let Some(ref m) = meta {
        apply_script_meta(&mut doc, m);
    }

    Ok(doc)
}

fn compile_subgraph_call(
    args: &[Expr],
    var_name: Option<&str>,
    specs: &HashMap<String, NodeSpec>,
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

    if let Some(Expr::Object { props, .. }) = args.get(idx) {
        for (k, v, _) in props {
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
                "inputId" => {
                    if let Some(Value::String(s)) = eval_static(v, top_env) {
                        input_id = s;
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

    let mut builder = ScopeBuilder::new(specs, allow_missing);
    let in_node_id = builder.add_node("subgraph.input", Some(&input_id), None, Map::new(), loc)?;
    let mut env = top_env.clone();
    let bp_name = match params.first() {
        Some(Pattern::Ident(s)) => s.clone(),
        _ => "bp".to_string(),
    };
    env.insert(bp_name, EnvBinding::Bp);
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

    let _ = builder.compile_stmts(
        body,
        &mut env,
        vec![PinRef {
            node_id: in_node_id,
            pin_id: "done".to_string(),
        }],
        true,
    )?;

    Ok(SubgraphDef {
        id: sg_id,
        name,
        description: None,
        inputs,
        outputs,
        nodes: builder.nodes,
        edges: builder.edges,
        variables,
        comments: Vec::new(),
    })
}
