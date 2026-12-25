use crate::script::compiler::{build_script_meta, primary_alias_for_type, PluginAliasMeta};
use crate::types::{BlueprintDoc, Edge, NodeInstance, NodeMode, NodeSpec, PinRef, PortSpec, SubgraphDef};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineSpan {
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecompileOutput {
    pub script: String,
    pub line_map: HashMap<String, LineSpan>,
}

fn safe_var(id: &str, used: &mut HashSet<String>) -> String {
    let mut base: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '$' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if base.is_empty()
        || !base
            .chars()
            .next()
            .map(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
            .unwrap_or(false)
    {
        base = format!("n_{}", base);
    }
    if matches!(
        base.as_str(),
        "bp" | "workflow"
            | "subgraph"
            | "if"
            | "else"
            | "for"
            | "return"
            | "break"
            | "const"
            | "let"
            | "var"
            | "try"
            | "catch"
            | "input"
            | "err"
            | "async"
            | "await"
            | "export"
            | "default"
            | "function"
            | "true"
            | "false"
            | "null"
            | "undefined"
    ) {
        base = format!("step_{}", base);
    }
    let mut candidate = base.clone();
    let mut idx = 2usize;
    while !used.insert(candidate.clone()) {
        candidate = format!("{}_{}", base, idx);
        idx += 1;
    }
    candidate
}

fn format_key(k: &str) -> String {
    let valid_ident = !k.is_empty()
        && k.chars()
            .next()
            .map(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
            .unwrap_or(false)
        && k.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$');
    if valid_ident {
        k.to_string()
    } else {
        serde_json::to_string(k).unwrap_or_else(|_| format!("\"{}\"", k))
    }
}

fn fmt_lit<T: Serialize + ?Sized>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "null".to_string())
}

fn format_pin_map(pins: &[PortSpec]) -> String {
    let entries: Vec<String> = pins
        .iter()
        .map(|p| {
            if p.label == p.id || p.label.is_empty() {
                format!("{}: {}", format_key(&p.id), fmt_lit(&p.port_type))
            } else {
                format!(
                    "{}: {{ type: {}, label: {} }}",
                    format_key(&p.id),
                    fmt_lit(&p.port_type),
                    fmt_lit(&p.label)
                )
            }
        })
        .collect();
    format!("{{ {} }}", entries.join(", "))
}

fn is_exec_edge(
    edge: &Edge,
    by_id: &HashMap<&str, &NodeInstance>,
    specs: &HashMap<String, NodeSpec>,
) -> bool {
    if let Some(n) = by_id.get(edge.from.node_id.as_str()) {
        if let Some(s) = specs.get(&n.type_id) {
            if let Some(p) = s.outputs.iter().find(|p| p.id == edge.from.pin_id) {
                return p.port_type == "Exec";
            }
        }
    }
    matches!(
        edge.from.pin_id.as_str(),
        "done"
            | "true"
            | "false"
            | "approved"
            | "rejected"
            | "each"
            | "try"
            | "failed"
            | "branch0"
            | "branch1"
            | "branch2"
            | "then0"
            | "then1"
            | "then2"
    )
}

fn first_exec_out_pin(spec: Option<&NodeSpec>) -> String {
    spec.and_then(|s| s.outputs.iter().find(|p| p.port_type == "Exec").map(|p| p.id.clone()))
        .unwrap_or_else(|| "done".to_string())
}

fn edge_sig(f_node: &str, f_pin: &str, t_node: &str, t_pin: &str) -> String {
    format!("{}\0{}\0{}\0{}", f_node, f_pin, t_node, t_pin)
}

struct ScopeDecompiler<'a> {
    nodes: &'a [NodeInstance],
    edges: &'a [Edge],
    outputs: &'a [PortSpec],
    specs: &'a HashMap<String, NodeSpec>,
    sg_var_map: &'a HashMap<String, String>,
    subgraphs_by_id: &'a HashMap<String, &'a SubgraphDef>,
    is_subgraph: bool,
    include_meta: bool,
    base_indent: &'a str,

    by_id: HashMap<&'a str, &'a NodeInstance>,
    exec_out: HashMap<(String, String), Vec<String>>,
    exec_in: HashMap<String, Vec<(String, String, String)>>,
    data_in: HashMap<(String, String), Vec<PinRef>>,
    out_edge_count: HashMap<String, usize>,
    data_consumers_by_source: HashMap<String, HashSet<String>>,
    data_sources_by_target: HashMap<String, Vec<PinRef>>,
    var_by_node: HashMap<String, String>,

    emitted_nodes: HashSet<String>,
    completed_actions: HashSet<String>,
    emitted_edges: HashSet<String>,
    auto_branch_count: usize,
    auto_break_count: usize,
    auto_catch_count: usize,
    lines: Vec<String>,
    line_tags: Vec<Vec<String>>,
}

struct ScopeResult {
    lines: Vec<String>,
    line_tags: Vec<Vec<String>>,
    manual_entry_id: Option<String>,
}

impl<'a> ScopeDecompiler<'a> {
    #[allow(clippy::too_many_arguments)]
    fn new(
        nodes: &'a [NodeInstance],
        edges: &'a [Edge],
        outputs: &'a [PortSpec],
        specs: &'a HashMap<String, NodeSpec>,
        sg_var_map: &'a HashMap<String, String>,
        subgraphs_by_id: &'a HashMap<String, &'a SubgraphDef>,
        is_subgraph: bool,
        include_meta: bool,
        base_indent: &'a str,
    ) -> Self {
        let by_id: HashMap<&str, &NodeInstance> = nodes.iter().map(|n| (n.id.as_str(), n)).collect();
        let mut exec_out: HashMap<(String, String), Vec<String>> = HashMap::new();
        let mut exec_in: HashMap<String, Vec<(String, String, String)>> = HashMap::new();
        let mut data_in: HashMap<(String, String), Vec<PinRef>> = HashMap::new();
        let mut out_edge_count: HashMap<String, usize> = HashMap::new();
        let mut data_consumers_by_source: HashMap<String, HashSet<String>> = HashMap::new();
        let mut data_sources_by_target: HashMap<String, Vec<PinRef>> = HashMap::new();
        let mut used_vars: HashSet<String> = HashSet::from(["bp".to_string(), "input".to_string()]);
        let mut var_by_node: HashMap<String, String> = HashMap::new();

        for n in nodes {
            var_by_node.insert(n.id.clone(), safe_var(&n.id, &mut used_vars));
        }

        for e in edges {
            *out_edge_count.entry(e.from.node_id.clone()).or_insert(0) += 1;
            if is_exec_edge(e, &by_id, specs) {
                exec_out
                    .entry((e.from.node_id.clone(), e.from.pin_id.clone()))
                    .or_default()
                    .push(e.to.node_id.clone());
                exec_in.entry(e.to.node_id.clone()).or_default().push((
                    e.from.node_id.clone(),
                    e.from.pin_id.clone(),
                    e.to.pin_id.clone(),
                ));
            } else {
                data_in
                    .entry((e.to.node_id.clone(), e.to.pin_id.clone()))
                    .or_default()
                    .push(e.from.clone());
                data_consumers_by_source
                    .entry(e.from.node_id.clone())
                    .or_default()
                    .insert(e.to.node_id.clone());
                data_sources_by_target
                    .entry(e.to.node_id.clone())
                    .or_default()
                    .push(e.from.clone());
            }
        }

        Self {
            nodes,
            edges,
            outputs,
            specs,
            sg_var_map,
            subgraphs_by_id,
            is_subgraph,
            include_meta,
            base_indent,
            by_id,
            exec_out,
            exec_in,
            data_in,
            out_edge_count,
            data_consumers_by_source,
            data_sources_by_target,
            var_by_node,
            emitted_nodes: HashSet::new(),
            completed_actions: HashSet::new(),
            emitted_edges: HashSet::new(),
            auto_branch_count: 0,
            auto_break_count: 0,
            auto_catch_count: 0,
            lines: Vec::new(),
            line_tags: Vec::new(),
        }
    }

    fn push_line(&mut self, text: String, tags: Vec<String>) {
        self.lines.push(text);
        self.line_tags.push(tags);
    }

    fn mark_edge(&mut self, f_node: &str, f_pin: &str, t_node: &str, t_pin: &str) {
        self.emitted_edges
            .insert(edge_sig(f_node, f_pin, t_node, t_pin));
    }

    fn is_pure_node(&self, node: &NodeInstance) -> bool {
        if let Some(s) = self.specs.get(&node.type_id) {
            return s.mode == NodeMode::Pure;
        }
        // Heuristic for missing external plugin nodes: no exec edges in or out -> pure
        let has_exec_in = self.exec_in.contains_key(&node.id);
        let has_exec_out = self
            .exec_out
            .keys()
            .any(|(nid, _)| nid == &node.id);
        !has_exec_in && !has_exec_out
    }

    fn can_inline_literal(&self, src: &NodeInstance) -> bool {
        if self.include_meta {
            return false;
        }
        if src.name.as_deref().map(|s| !s.is_empty()).unwrap_or(false)
            || src.breakpoint == Some(true)
            || src.pin_labels.as_ref().map(|m| !m.is_empty()).unwrap_or(false)
        {
            return false;
        }
        if self.out_edge_count.get(&src.id).copied().unwrap_or(0) != 1 {
            return false;
        }
        match src.type_id.as_str() {
            "data.text" => !self.data_in.contains_key(&(src.id.clone(), "text".to_string())),
            "data.number" | "data.boolean" => true,
            "json.parse" => {
                if self.data_in.contains_key(&(src.id.clone(), "text".to_string())) {
                    return false;
                }
                let raw = src
                    .config
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or("{}");
                serde_json::from_str::<Value>(raw).is_ok()
            }
            _ => false,
        }
    }

    fn is_shared_pure_ready(
        &self,
        node_id: &str,
        local_pins: &HashMap<(String, String), String>,
        visiting: &mut HashSet<String>,
    ) -> bool {
        if !visiting.insert(node_id.to_string()) {
            return false;
        }
        let Some(node) = self.by_id.get(node_id) else {
            return false;
        };
        if !self.is_pure_node(node) {
            return false;
        }
        if self
            .specs
            .get(&node.type_id)
            .and_then(|s| s.variable_access.as_deref())
            .is_some()
        {
            return false;
        }
        if let Some(srcs) = self.data_sources_by_target.get(node_id) {
            for r in srcs {
                if local_pins.contains_key(&(r.node_id.clone(), r.pin_id.clone())) {
                    continue;
                }
                let Some(sn) = self.by_id.get(r.node_id.as_str()) else {
                    return false;
                };
                if sn.type_id == "subgraph.input"
                    || (!self.is_subgraph && sn.type_id == "flow.start")
                {
                    continue;
                }
                if self.is_pure_node(sn) {
                    if !self.emitted_nodes.contains(&sn.id)
                        && !self.is_shared_pure_ready(&sn.id, local_pins, visiting)
                    {
                        return false;
                    }
                } else if !self.completed_actions.contains(&sn.id) {
                    return false;
                }
            }
        }
        visiting.remove(node_id);
        true
    }

    fn hoist_ready_shared_pure_nodes(
        &mut self,
        pad: &str,
        local_pins: &HashMap<(String, String), String>,
    ) {
        let mut progressed = true;
        while progressed {
            progressed = false;
            let ids: Vec<String> = self.nodes.iter().map(|n| n.id.clone()).collect();
            for nid in ids {
                if self.emitted_nodes.contains(&nid) {
                    continue;
                }
                let consumer_count = self
                    .data_consumers_by_source
                    .get(&nid)
                    .map(|s| s.len())
                    .unwrap_or(0);
                if consumer_count < 2 {
                    continue;
                }
                let Some(&node) = self.by_id.get(nid.as_str()) else {
                    continue;
                };
                if self.can_inline_literal(node) {
                    continue;
                }
                let mut visiting = HashSet::new();
                if !self.is_shared_pure_ready(&nid, local_pins, &mut visiting) {
                    continue;
                }
                self.emitted_nodes.insert(nid.clone());
                let mut inlined = Vec::new();
                let expr = self.build_call_expr(node, local_pins, pad, false, true, None, &mut inlined);
                let v = self.var_by_node[&nid].clone();
                let mut tags = vec![nid];
                tags.extend(inlined);
                self.push_line(format!("{}const {} = {}", pad, v, expr), tags);
                progressed = true;
            }
        }
    }

    fn expr_for_pin(
        &mut self,
        src: &PinRef,
        local_pins: &HashMap<(String, String), String>,
        target_node_id: &str,
        target_pin_id: &str,
        pad: &str,
        inlined: &mut Vec<String>,
    ) -> String {
        self.mark_edge(&src.node_id, &src.pin_id, target_node_id, target_pin_id);
        if let Some(local_expr) = local_pins.get(&(src.node_id.clone(), src.pin_id.clone())) {
            return local_expr.clone();
        }
        let Some(&src_node) = self.by_id.get(src.node_id.as_str()) else {
            return "null".to_string();
        };
        if src_node.type_id == "subgraph.input" {
            return format!("input.{}", src.pin_id);
        }
        if !self.is_subgraph && src_node.type_id == "flow.start" && src.pin_id != "done" {
            return format!("input.{}", src.pin_id);
        }
        if self.is_pure_node(src_node) {
            if self.can_inline_literal(src_node) {
                self.emitted_nodes.insert(src_node.id.clone());
                inlined.push(src_node.id.clone());
                return match src_node.type_id.as_str() {
                    "data.text" => fmt_lit(
                        &src_node
                            .config
                            .get("text")
                            .and_then(|v| v.as_str())
                            .unwrap_or(""),
                    ),
                    "data.number" => fmt_lit(
                        &src_node
                            .config
                            .get("value")
                            .and_then(|v| v.as_f64())
                            .unwrap_or(0.0),
                    ),
                    "data.boolean" => fmt_lit(
                        &src_node
                            .config
                            .get("value")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false),
                    ),
                    "json.parse" => {
                        let raw = src_node
                            .config
                            .get("text")
                            .and_then(|v| v.as_str())
                            .unwrap_or("{}");
                        serde_json::from_str::<Value>(raw)
                            .map(|v| fmt_lit(&v))
                            .unwrap_or_else(|_| "{}".to_string())
                    }
                    _ => "null".to_string(),
                };
            }
            if !self.emitted_nodes.contains(&src_node.id) {
                self.emitted_nodes.insert(src_node.id.clone());
                let mut pure_inlined = Vec::new();
                let expr = self.build_call_expr(
                    src_node,
                    local_pins,
                    pad,
                    false,
                    true,
                    None,
                    &mut pure_inlined,
                );
                let v = self.var_by_node[&src_node.id].clone();
                let mut tags = vec![src_node.id.clone()];
                tags.extend(pure_inlined);
                self.push_line(format!("{}const {} = {}", pad, v, expr), tags);
            }
        }
        format!("{}.{}", self.var_by_node[&src.node_id], src.pin_id)
    }

    #[allow(clippy::too_many_arguments)]
    fn build_config_pairs(
        &mut self,
        node: &NodeInstance,
        local_pins: &HashMap<(String, String), String>,
        pad: &str,
        skip_wired: bool,
        has_var_binding: bool,
        skip_pins: Option<&HashSet<&str>>,
        inlined: &mut Vec<String>,
    ) -> Vec<String> {
        let spec = self.specs.get(&node.type_id);
        let mut pairs = Vec::new();
        let var_name = self.var_by_node.get(&node.id).map(|s| s.as_str()).unwrap_or("");
        if !node.id.is_empty() && (!has_var_binding || node.id != var_name) {
            pairs.push(format!("id: {}", fmt_lit(&node.id)));
        }
        if node.breakpoint == Some(true) {
            pairs.push("breakpoint: true".to_string());
        }
        let spec_ver = spec.map(|s| s.version).unwrap_or(1);
        if node.version != spec_ver {
            pairs.push(format!("version: {}", node.version));
        }
        if !node.custom.is_empty() {
            pairs.push(format!("custom: {}", fmt_lit(&node.custom)));
        }
        if !node.custom_outputs.is_empty() {
            let simple_map = node
                .custom_outputs
                .iter()
                .all(|p| p.label == p.id && p.multiple.is_none());
            if simple_map && spec.map(|s| s.dynamic_outputs).unwrap_or(false) {
                let entries: Vec<String> = node
                    .custom_outputs
                    .iter()
                    .map(|p| format!("{}: {}", format_key(&p.id), fmt_lit(&p.port_type)))
                    .collect();
                pairs.push(format!("outputs: {{ {} }}", entries.join(", ")));
            } else {
                pairs.push(format!("customOutputs: {}", fmt_lit(&node.custom_outputs)));
            }
        }

        let mut wired_pins: HashSet<String> = HashSet::new();
        if !skip_wired {
            let mut pin_ids: Vec<String> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            if let Some(s) = spec {
                for p in &s.inputs {
                    if p.port_type != "Exec" && seen.insert(p.id.clone()) {
                        pin_ids.push(p.id.clone());
                    }
                }
                if s.variable_access.as_deref() == Some("set") && seen.insert("value".to_string()) {
                    pin_ids.push("value".to_string());
                }
                if s.subgraph_role.as_deref() == Some("call") {
                    if let Some(sg_id) = node.config.get("subgraphId").and_then(|v| v.as_str()) {
                        if let Some(sg) = self.subgraphs_by_id.get(sg_id) {
                            for p in &sg.inputs {
                                if seen.insert(p.id.clone()) {
                                    pin_ids.push(p.id.clone());
                                }
                            }
                        }
                    }
                }
            }
            for p in &node.custom {
                if seen.insert(p.id.clone()) {
                    pin_ids.push(p.id.clone());
                }
            }
            // For missing external plugins, also inspect any incoming data pins from edges
            if spec.is_none() {
                let mut extra: Vec<String> = self
                    .data_in
                    .keys()
                    .filter(|(nid, _)| nid == &node.id)
                    .map(|(_, pid)| pid.clone())
                    .collect();
                extra.sort();
                for pid in extra {
                    if seen.insert(pid.clone()) {
                        pin_ids.push(pid);
                    }
                }
            }

            for pid in pin_ids {
                if skip_pins.map(|s| s.contains(pid.as_str())).unwrap_or(false) {
                    continue;
                }
                let Some(sources) = self.data_in.get(&(node.id.clone(), pid.clone())).cloned() else {
                    continue;
                };
                if sources.is_empty() {
                    continue;
                }
                let all_ready = sources.iter().all(|s| {
                    let Some(&sn) = self.by_id.get(s.node_id.as_str()) else {
                        return false;
                    };
                    if sn.type_id == "subgraph.input"
                        || (!self.is_subgraph && sn.type_id == "flow.start")
                    {
                        return true;
                    }
                    if local_pins.contains_key(&(s.node_id.clone(), s.pin_id.clone())) {
                        return true;
                    }
                    if self.emitted_nodes.contains(&s.node_id) {
                        return true;
                    }
                    self.is_pure_node(sn)
                });
                if !all_ready {
                    continue;
                }
                wired_pins.insert(pid.clone());
                let expr = if sources.len() == 1 {
                    self.expr_for_pin(&sources[0], local_pins, &node.id, &pid, pad, inlined)
                } else {
                    let elems: Vec<String> = sources
                        .iter()
                        .map(|s| self.expr_for_pin(s, local_pins, &node.id, &pid, pad, inlined))
                        .collect();
                    format!("[{}]", elems.join(", "))
                };
                pairs.push(format!("{}: {}", format_key(&pid), expr));
            }
        }

        let mut cfg_keys: Vec<&String> = node.config.keys().collect();
        cfg_keys.sort();
        for k in cfg_keys {
            if wired_pins.contains(k) {
                continue;
            }
            if skip_pins.map(|s| s.contains(k.as_str())).unwrap_or(false) {
                continue;
            }
            if node.type_id == "flow.subgraph" && k == "subgraphId" {
                continue;
            }
            let val = &node.config[k];
            if let Some(s) = spec {
                if let Some(def_v) = s.defaults.get(k) {
                    if def_v == val {
                        continue;
                    }
                }
            }
            pairs.push(format!("{}: {}", format_key(k), fmt_lit(val)));
        }
        pairs
    }

    #[allow(clippy::too_many_arguments)]
    fn build_call_expr(
        &mut self,
        node: &NodeInstance,
        local_pins: &HashMap<(String, String), String>,
        pad: &str,
        skip_wired: bool,
        has_var_binding: bool,
        skip_pins: Option<&HashSet<&str>>,
        inlined: &mut Vec<String>,
    ) -> String {
        let pairs = self.build_config_pairs(
            node,
            local_pins,
            pad,
            skip_wired,
            has_var_binding,
            skip_pins,
            inlined,
        );
        let obj_str = if pairs.is_empty() {
            String::new()
        } else {
            format!("{{ {} }}", pairs.join(", "))
        };
        let name_arg = node
            .name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .map(fmt_lit)
            .unwrap_or_default();

        if node.type_id == "flow.subgraph" {
            let sg_id = node
                .config
                .get("subgraphId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let target = self
                .sg_var_map
                .get(sg_id)
                .cloned()
                .unwrap_or_else(|| fmt_lit(&sg_id));
            let mut parts = Vec::new();
            if !name_arg.is_empty() {
                parts.push(name_arg);
            }
            parts.push(target);
            if !obj_str.is_empty() {
                parts.push(obj_str);
            }
            return format!("bp.call({})", parts.join(", "));
        }

        let spec = self.specs.get(&node.type_id);
        let dyn_alias: Option<String> = primary_alias_for_type(&node.type_id)
            .map(|s| s.to_string())
            .or_else(|| spec.and_then(|s| s.script_alias.clone()));
        if let (Some(alias), Some(_)) = (dyn_alias.as_deref(), spec) {
            let parts = if !name_arg.is_empty() {
                vec![
                    name_arg,
                    if obj_str.is_empty() {
                        "{}".to_string()
                    } else {
                        obj_str
                    },
                ]
            } else if !obj_str.is_empty() {
                vec![obj_str]
            } else {
                Vec::new()
            };
            return format!("bp.{}({})", alias, parts.join(", "));
        }

        let fn_name = if self.is_pure_node(node) {
            "bp.pure"
        } else {
            "bp.node"
        };
        let mut parts = vec![fmt_lit(&node.type_id)];
        if !name_arg.is_empty() {
            parts.push(name_arg);
            parts.push(if obj_str.is_empty() {
                "{}".to_string()
            } else {
                obj_str
            });
        } else if !obj_str.is_empty() {
            parts.push(obj_str);
        }
        format!("{}({})", fn_name, parts.join(", "))
    }

    fn has_data_consumers(&self, node_id: &str) -> bool {
        self.data_consumers_by_source
            .get(node_id)
            .map(|s| !s.is_empty())
            .unwrap_or(false)
    }

    fn chain_has_failable(&self, start_ids: &[String]) -> bool {
        let mut queue: VecDeque<String> = start_ids.iter().cloned().collect();
        let mut seen = HashSet::new();
        while let Some(id) = queue.pop_front() {
            if !seen.insert(id.clone()) {
                continue;
            }
            let Some(&n) = self.by_id.get(id.as_str()) else {
                continue;
            };
            let Some(sp) = self.specs.get(&n.type_id) else {
                continue;
            };
            if sp
                .outputs
                .iter()
                .any(|p| p.id == "failed" && p.port_type == "Exec")
            {
                return true;
            }
            for p in &sp.outputs {
                if p.port_type != "Exec" {
                    continue;
                }
                if let Some(nxts) = self.exec_out.get(&(id.clone(), p.id.clone())) {
                    for nxt in nxts {
                        queue.push_back(nxt.clone());
                    }
                }
            }
        }
        false
    }

    fn collect_try_reachable(&self, start_ids: &[String], stop_ids: &HashSet<String>) -> HashSet<String> {
        let mut visited = HashSet::new();
        let mut queue: VecDeque<String> = start_ids.iter().cloned().collect();
        while let Some(id) = queue.pop_front() {
            if id.is_empty() || visited.contains(&id) || stop_ids.contains(&id) {
                continue;
            }
            let Some(&n) = self.by_id.get(id.as_str()) else {
                continue;
            };
            let Some(sp) = self.specs.get(&n.type_id) else {
                continue;
            };
            if sp.mode == NodeMode::Pure {
                continue;
            }
            visited.insert(id.clone());
            let next_pins: Vec<String> = if matches!(
                n.type_id.as_str(),
                "flow.foreach" | "flow.for-range" | "flow.retry" | "flow.parallel"
            ) {
                vec!["done".to_string()]
            } else {
                sp.outputs
                    .iter()
                    .filter(|p| p.port_type == "Exec" && p.id != "failed")
                    .map(|p| p.id.clone())
                    .collect()
            };
            for p in next_pins {
                if let Some(nxts) = self.exec_out.get(&(id.clone(), p)) {
                    for nxt in nxts {
                        queue.push_back(nxt.clone());
                    }
                }
            }
        }
        visited
    }

    fn collect_exec_reachable(&self, start_ids: &[String]) -> HashSet<String> {
        let mut visited = HashSet::new();
        let mut queue: VecDeque<String> = start_ids.iter().cloned().collect();
        while let Some(id) = queue.pop_front() {
            if id.is_empty() || visited.contains(&id) || self.emitted_nodes.contains(&id) {
                continue;
            }
            let Some(&n) = self.by_id.get(id.as_str()) else {
                continue;
            };
            let Some(sp) = self.specs.get(&n.type_id) else {
                continue;
            };
            if sp.mode == NodeMode::Pure {
                continue;
            }
            visited.insert(id.clone());
            for p in &sp.outputs {
                if p.port_type == "Exec" {
                    if let Some(nxts) = self.exec_out.get(&(id.clone(), p.id.clone())) {
                        for nxt in nxts {
                            queue.push_back(nxt.clone());
                        }
                    }
                }
            }
        }
        visited
    }

    fn all_data_consumers_in_scope(
        &self,
        source_id: &str,
        allowed_actions: &HashSet<String>,
    ) -> bool {
        let mut queue: VecDeque<String> = self
            .data_consumers_by_source
            .get(source_id)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default();
        let mut seen = HashSet::new();
        while let Some(cid) = queue.pop_front() {
            if !seen.insert(cid.clone()) {
                continue;
            }
            let Some(&cn) = self.by_id.get(cid.as_str()) else {
                return false;
            };
            if self.is_pure_node(cn) {
                if let Some(next_c) = self.data_consumers_by_source.get(&cid) {
                    for nc in next_c {
                        queue.push_back(nc.clone());
                    }
                }
            } else if !allowed_actions.contains(&cid) {
                return false;
            }
        }
        true
    }

    fn can_collapse_shared_catch(
        &self,
        node: &NodeInstance,
        failed_ids: &[String],
        next_ids: &[String],
        active_catch_id: Option<&str>,
    ) -> Option<String> {
        if active_catch_id.is_some() || failed_ids.len() != 1 {
            return None;
        }
        let spec = self.specs.get(&node.type_id)?;
        let &catch_node = self.by_id.get(failed_ids[0].as_str())?;
        if catch_node.type_id != "flow.catch" || self.emitted_nodes.contains(&catch_node.id) {
            return None;
        }
        if catch_node.name.as_deref().map(|s| !s.is_empty()).unwrap_or(false)
            || catch_node.breakpoint == Some(true)
            || catch_node
                .pin_labels
                .as_ref()
                .map(|m| !m.is_empty())
                .unwrap_or(false)
            || !catch_node.custom.is_empty()
            || !catch_node.custom_outputs.is_empty()
        {
            return None;
        }
        let expected_id = if self.auto_catch_count == 0 {
            "catch".to_string()
        } else {
            format!("catch_{}", self.auto_catch_count + 1)
        };
        if catch_node.id != expected_id {
            return None;
        }
        let in_edges = self.exec_in.get(&catch_node.id)?;
        if in_edges.is_empty()
            || !in_edges
                .iter()
                .all(|(_, fp, tp)| fp == "failed" && tp == "in")
        {
            return None;
        }
        let has_err_pin = spec
            .outputs
            .iter()
            .any(|p| p.id == "error" && p.port_type == "Text");
        if in_edges.len() == 1 && has_err_pin {
            return None;
        }
        let mut stop_ids = self.emitted_nodes.clone();
        stop_ids.insert(catch_node.id.clone());
        let body_reachable = self.collect_try_reachable(next_ids, &stop_ids);
        let mut try_set = body_reachable.clone();
        try_set.insert(node.id.clone());
        if !in_edges.iter().all(|(fn_id, _, _)| try_set.contains(fn_id)) {
            return None;
        }
        for id in &body_reachable {
            let n = self.by_id.get(id.as_str())?;
            let sp = self.specs.get(&n.type_id)?;
            if sp
                .outputs
                .iter()
                .any(|p| p.id == "failed" && p.port_type == "Exec")
            {
                let f_ids = self.exec_out.get(&(id.clone(), "failed".to_string()));
                if f_ids.map(|v| v.len() != 1 || v[0] != catch_node.id).unwrap_or(true) {
                    return None;
                }
            }
        }
        let catch_done = self
            .exec_out
            .get(&(catch_node.id.clone(), "done".to_string()))
            .cloned()
            .unwrap_or_default();
        let catch_reachable = self.collect_exec_reachable(&catch_done);
        if !self.all_data_consumers_in_scope(&catch_node.id, &catch_reachable) {
            return None;
        }
        Some(catch_node.id.clone())
    }

    #[allow(clippy::too_many_arguments)]
    fn try_wrap_catch<F>(
        &mut self,
        node: &NodeInstance,
        failed_ids: &[String],
        next_ids: &[String],
        pad: &str,
        local_pins: &HashMap<(String, String), String>,
        active_catch_id: Option<&str>,
        emit_body: F,
    ) -> bool
    where
        F: FnOnce(&mut Self, &str),
    {
        if let Some(cid) = active_catch_id {
            if failed_ids.len() == 1 && failed_ids[0] == cid {
                self.mark_edge(&node.id, "failed", cid, "in");
                return false;
            }
        }
        if let Some(catch_id) = self.can_collapse_shared_catch(node, failed_ids, next_ids, active_catch_id) {
            self.auto_catch_count += 1;
            self.emitted_nodes.insert(catch_id.clone());
            self.mark_edge(&node.id, "failed", &catch_id, "in");
            let try_pad = format!("{}  ", pad);
            self.push_line(format!("{}try {{", pad), Vec::new());
            emit_body(self, &try_pad);
            if !next_ids.is_empty() {
                self.emit_chain(&node.id, "done", next_ids, &try_pad, local_pins, Some(&catch_id));
            }
            self.push_line(format!("{}}} catch (err) {{", pad), Vec::new());
            let mut catch_pins = local_pins.clone();
            catch_pins.insert((catch_id.clone(), "error".to_string()), "err".to_string());
            self.completed_actions.insert(catch_id.clone());
            self.hoist_ready_shared_pure_nodes(&try_pad, &catch_pins);
            let catch_done = self
                .exec_out
                .get(&(catch_id.clone(), "done".to_string()))
                .cloned()
                .unwrap_or_default();
            self.emit_chain(&catch_id, "done", &catch_done, &try_pad, &catch_pins, None);
            self.push_line(format!("{}}}", pad), Vec::new());
            return true;
        }
        if active_catch_id.is_none()
            && !failed_ids.is_empty()
            && self.specs.contains_key(&node.type_id)
            && (next_ids.is_empty() || !self.chain_has_failable(next_ids))
        {
            let try_pad = format!("{}  ", pad);
            self.push_line(format!("{}try {{", pad), Vec::new());
            emit_body(self, &try_pad);
            if !next_ids.is_empty() {
                self.emit_chain(&node.id, "done", next_ids, &try_pad, local_pins, None);
            }
            self.push_line(format!("{}}} catch (err) {{", pad), Vec::new());
            let mut catch_pins = local_pins.clone();
            catch_pins.insert((node.id.clone(), "error".to_string()), "err".to_string());
            self.emit_chain(&node.id, "failed", failed_ids, &try_pad, &catch_pins, None);
            self.push_line(format!("{}}}", pad), Vec::new());
            return true;
        }
        false
    }

    fn emit_chain(
        &mut self,
        from_node_id: &str,
        exit_pin: &str,
        start_node_ids: &[String],
        pad: &str,
        local_pins: &HashMap<(String, String), String>,
        active_catch_id: Option<&str>,
    ) {
        for start_id in start_node_ids {
            let mut prev_id = from_node_id.to_string();
            let mut prev_exit = exit_pin.to_string();
            let mut cur_opt = Some(start_id.clone());

            while let Some(cur_id) = cur_opt {
                if self.emitted_nodes.contains(&cur_id) {
                    break;
                }
                let Some(&node) = self.by_id.get(cur_id.as_str()) else {
                    break;
                };
                if self.is_pure_node(node) {
                    break;
                }
                if !prev_id.is_empty() && !prev_exit.is_empty() {
                    self.mark_edge(&prev_id, &prev_exit, &cur_id, "in");
                }
                self.emitted_nodes.insert(cur_id.clone());

                if node.type_id == "subgraph.output" || node.type_id == "flow.output" {
                    let mut ret_inlined = Vec::new();
                    let mut out_pairs = Vec::new();
                    for pin in self.outputs {
                        if let Some(sources) =
                            self.data_in.get(&(node.id.clone(), pin.id.clone())).cloned()
                        {
                            if let Some(first) = sources.first() {
                                let expr = self.expr_for_pin(
                                    first,
                                    local_pins,
                                    &node.id,
                                    &pin.id,
                                    pad,
                                    &mut ret_inlined,
                                );
                                out_pairs.push(format!("{}: {}", format_key(&pin.id), expr));
                            }
                        }
                    }
                    if !out_pairs.is_empty() {
                        let mut tags = vec![node.id.clone()];
                        tags.extend(ret_inlined);
                        self.push_line(
                            format!("{}return {{ {} }}", pad, out_pairs.join(", ")),
                            tags,
                        );
                    } else if pad.len() > self.base_indent.len()
                        || node.breakpoint == Some(true)
                        || node.name.as_deref().map(|s| !s.is_empty()).unwrap_or(false)
                    {
                        self.push_line(format!("{}return {{}}", pad), vec![node.id.clone()]);
                    }
                    break;
                }

                if node.type_id == "flow.break" {
                    let expected = if self.auto_break_count == 0 {
                        "break".to_string()
                    } else {
                        format!("break_{}", self.auto_break_count + 1)
                    };
                    if node.name.as_deref().map(|s| s.is_empty()).unwrap_or(true)
                        && node.breakpoint != Some(true)
                        && node.pin_labels.as_ref().map(|m| m.is_empty()).unwrap_or(true)
                        && node.id == expected
                    {
                        self.auto_break_count += 1;
                        self.push_line(format!("{}break", pad), vec![node.id.clone()]);
                    } else {
                        let mut inlined = Vec::new();
                        let call = self.build_call_expr(
                            node,
                            local_pins,
                            pad,
                            false,
                            false,
                            None,
                            &mut inlined,
                        );
                        let mut tags = vec![node.id.clone()];
                        tags.extend(inlined);
                        self.push_line(format!("{}{}", pad, call), tags);
                    }
                    break;
                }

                if node.type_id == "flow.if" {
                    let mut cond_inlined = Vec::new();
                    let cond_expr = if let Some(srcs) =
                        self.data_in.get(&(node.id.clone(), "value".to_string())).cloned()
                    {
                        if let Some(first) = srcs.first() {
                            self.expr_for_pin(
                                first,
                                local_pins,
                                &node.id,
                                "value",
                                pad,
                                &mut cond_inlined,
                            )
                        } else {
                            fmt_lit(
                                &node
                                    .config
                                    .get("value")
                                    .and_then(|v| v.as_bool())
                                    .unwrap_or(false),
                            )
                        }
                    } else {
                        fmt_lit(
                            &node
                                .config
                                .get("value")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false),
                        )
                    };
                    let true_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "true".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    let false_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "false".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    let expected = if self.auto_branch_count == 0 {
                        "branch".to_string()
                    } else {
                        format!("branch_{}", self.auto_branch_count + 1)
                    };
                    let mut tags = vec![node.id.clone()];
                    tags.extend(cond_inlined);
                    let sub_pad = format!("{}  ", pad);
                    if node.name.as_deref().map(|s| s.is_empty()).unwrap_or(true)
                        && node.breakpoint != Some(true)
                        && node.pin_labels.as_ref().map(|m| m.is_empty()).unwrap_or(true)
                        && node.custom.is_empty()
                        && node.custom_outputs.is_empty()
                        && node.id == expected
                    {
                        self.auto_branch_count += 1;
                        self.push_line(format!("{}if ({}) {{", pad, cond_expr), tags);
                        self.emit_chain(&node.id, "true", &true_ids, &sub_pad, local_pins, active_catch_id);
                        if !false_ids.is_empty() {
                            self.push_line(format!("{}}} else {{", pad), Vec::new());
                            self.emit_chain(&node.id, "false", &false_ids, &sub_pad, local_pins, active_catch_id);
                        }
                        self.push_line(format!("{}}}", pad), Vec::new());
                    } else {
                        let mut meta_pairs = vec![format!("id: {}", fmt_lit(&node.id))];
                        if node.breakpoint == Some(true) {
                            meta_pairs.push("breakpoint: true".to_string());
                        }
                        let name_prefix = node
                            .name
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| format!("{}, ", fmt_lit(&s)))
                            .unwrap_or_default();
                        self.push_line(
                            format!(
                                "{}bp.branch({}{}, {{ {} }}, () => {{",
                                pad,
                                name_prefix,
                                cond_expr,
                                meta_pairs.join(", ")
                            ),
                            tags,
                        );
                        self.emit_chain(&node.id, "true", &true_ids, &sub_pad, local_pins, active_catch_id);
                        if !false_ids.is_empty() {
                            self.push_line(format!("{}}}, () => {{", pad), Vec::new());
                            self.emit_chain(&node.id, "false", &false_ids, &sub_pad, local_pins, active_catch_id);
                        }
                        self.push_line(format!("{}}})", pad), Vec::new());
                    }
                    break;
                }

                if node.type_id == "flow.foreach" {
                    let v = self.var_by_node[&node.id].clone();
                    let mut inlined = Vec::new();
                    let items_expr = if let Some(srcs) =
                        self.data_in.get(&(node.id.clone(), "items".to_string())).cloned()
                    {
                        if let Some(first) = srcs.first() {
                            self.expr_for_pin(first, local_pins, &node.id, "items", pad, &mut inlined)
                        } else {
                            "undefined".to_string()
                        }
                    } else {
                        "undefined".to_string()
                    };
                    let need_var = self.has_data_consumers(&node.id);
                    let skip: HashSet<&str> = HashSet::from(["items"]);
                    let pairs = self.build_config_pairs(
                        node,
                        local_pins,
                        pad,
                        false,
                        need_var,
                        Some(&skip),
                        &mut inlined,
                    );
                    let opt_str = if pairs.is_empty() {
                        String::new()
                    } else {
                        format!(", {{ {} }}", pairs.join(", "))
                    };
                    let name_prefix = node
                        .name
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .map(|s| format!("{}, ", fmt_lit(&s)))
                        .unwrap_or_default();
                    let each_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "each".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    let mut sub_pins = local_pins.clone();
                    sub_pins.insert((node.id.clone(), "item".to_string()), "item".to_string());
                    sub_pins.insert((node.id.clone(), "index".to_string()), "index".to_string());
                    sub_pins.insert((node.id.clone(), "state".to_string()), "state".to_string());
                    let mut tags = vec![node.id.clone()];
                    tags.extend(inlined);
                    let prefix = if need_var {
                        format!("const {} = ", v)
                    } else {
                        String::new()
                    };
                    self.push_line(
                        format!(
                            "{}{}bp.forEach({}{}{}, (item, index, state) => {{",
                            pad, prefix, name_prefix, items_expr, opt_str
                        ),
                        tags,
                    );
                    let sub_pad = format!("{}  ", pad);
                    self.emit_chain(&node.id, "each", &each_ids, &sub_pad, &sub_pins, None);
                    self.push_line(format!("{}}})", pad), Vec::new());
                    self.completed_actions.insert(node.id.clone());
                    self.hoist_ready_shared_pure_nodes(pad, local_pins);
                    let next_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "done".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    prev_id = node.id.clone();
                    prev_exit = "done".to_string();
                    cur_opt = next_ids.first().cloned();
                    if next_ids.len() > 1 {
                        self.emit_chain(&node.id, "done", &next_ids[1..], pad, local_pins, active_catch_id);
                    }
                    continue;
                }

                if node.type_id == "flow.for-range" {
                    let v = self.var_by_node[&node.id].clone();
                    let mut inlined = Vec::new();
                    let need_var = self.has_data_consumers(&node.id);
                    let pairs = self.build_config_pairs(
                        node,
                        local_pins,
                        pad,
                        false,
                        need_var,
                        None,
                        &mut inlined,
                    );
                    let opt_str = format!("{{ {} }}", pairs.join(", "));
                    let name_prefix = node
                        .name
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .map(|s| format!("{}, ", fmt_lit(&s)))
                        .unwrap_or_default();
                    let each_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "each".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    let mut sub_pins = local_pins.clone();
                    sub_pins.insert((node.id.clone(), "index".to_string()), "index".to_string());
                    sub_pins.insert((node.id.clone(), "state".to_string()), "state".to_string());
                    let mut tags = vec![node.id.clone()];
                    tags.extend(inlined);
                    let prefix = if need_var {
                        format!("const {} = ", v)
                    } else {
                        String::new()
                    };
                    self.push_line(
                        format!(
                            "{}{}bp.forRange({}{}, (index, state) => {{",
                            pad, prefix, name_prefix, opt_str
                        ),
                        tags,
                    );
                    let sub_pad = format!("{}  ", pad);
                    self.emit_chain(&node.id, "each", &each_ids, &sub_pad, &sub_pins, None);
                    self.push_line(format!("{}}})", pad), Vec::new());
                    self.completed_actions.insert(node.id.clone());
                    self.hoist_ready_shared_pure_nodes(pad, local_pins);
                    let next_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "done".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    prev_id = node.id.clone();
                    prev_exit = "done".to_string();
                    cur_opt = next_ids.first().cloned();
                    if next_ids.len() > 1 {
                        self.emit_chain(&node.id, "done", &next_ids[1..], pad, local_pins, active_catch_id);
                    }
                    continue;
                }

                if node.type_id == "flow.retry" {
                    let v = self.var_by_node[&node.id].clone();
                    let need_var = self.has_data_consumers(&node.id);
                    let failed_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "failed".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    let next_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "done".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    let try_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "try".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    let mut sub_pins = local_pins.clone();
                    sub_pins.insert((node.id.clone(), "attempt".to_string()), "attempt".to_string());
                    let emit_retry = |this: &mut Self, cur_pad: &str| {
                        let mut inlined = Vec::new();
                        let pairs = this.build_config_pairs(
                            node,
                            local_pins,
                            cur_pad,
                            false,
                            need_var,
                            None,
                            &mut inlined,
                        );
                        let opt_str = if pairs.is_empty() {
                            String::new()
                        } else {
                            format!("{{ {} }}, ", pairs.join(", "))
                        };
                        let name_prefix = node
                            .name
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| format!("{}, ", fmt_lit(&s)))
                            .unwrap_or_default();
                        let prefix = if need_var {
                            format!("const {} = ", v)
                        } else {
                            String::new()
                        };
                        let mut tags = vec![node.id.clone()];
                        tags.extend(inlined);
                        this.push_line(
                            format!(
                                "{}{}bp.retry({}{}(attempt) => {{",
                                cur_pad, prefix, name_prefix, opt_str
                            ),
                            tags,
                        );
                        let inner_pad = format!("{}  ", cur_pad);
                        this.emit_chain(&node.id, "try", &try_ids, &inner_pad, &sub_pins, None);
                        this.push_line(format!("{}}})", cur_pad), Vec::new());
                    };
                    if self.try_wrap_catch(node, &failed_ids, &next_ids, pad, local_pins, active_catch_id, emit_retry) {
                        break;
                    }
                    emit_retry(self, pad);
                    prev_id = node.id.clone();
                    prev_exit = "done".to_string();
                    cur_opt = next_ids.first().cloned();
                    if next_ids.len() > 1 {
                        self.emit_chain(&node.id, "done", &next_ids[1..], pad, local_pins, active_catch_id);
                    }
                    continue;
                }

                if node.type_id == "flow.parallel" {
                    let v = self.var_by_node[&node.id].clone();
                    let need_var = self.has_data_consumers(&node.id);
                    let failed_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "failed".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    let next_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "done".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    let branch_count = node
                        .config
                        .get("branchCount")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(3)
                        .clamp(3, 16) as usize;
                    let mut max_idx: Option<usize> = None;
                    for idx in 0..branch_count {
                        let pin = format!("branch{}", idx);
                        if self
                            .exec_out
                            .get(&(node.id.clone(), pin))
                            .map(|l| !l.is_empty())
                            .unwrap_or(false)
                        {
                            max_idx = Some(idx);
                        }
                    }
                    let branch_pins: Vec<String> = match max_idx {
                        Some(m) => (0..=m).map(|i| format!("branch{}", i)).collect(),
                        None => Vec::new(),
                    };
                    let emit_parallel = |this: &mut Self, cur_pad: &str| {
                        let mut inlined = Vec::new();
                        let pairs = this.build_config_pairs(
                            node,
                            local_pins,
                            cur_pad,
                            false,
                            need_var,
                            None,
                            &mut inlined,
                        );
                        let opt_str = if pairs.is_empty() {
                            String::new()
                        } else {
                            format!("{{ {} }}, ", pairs.join(", "))
                        };
                        let name_prefix = node
                            .name
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| format!("{}, ", fmt_lit(&s)))
                            .unwrap_or_default();
                        let prefix = if need_var {
                            format!("const {} = ", v)
                        } else {
                            String::new()
                        };
                        let mut tags = vec![node.id.clone()];
                        tags.extend(inlined);
                        if branch_pins.is_empty() {
                            this.push_line(
                                format!("{}{}bp.parallel({}{} [])", cur_pad, prefix, name_prefix, opt_str)
                                    .replace(",  []", ", []"),
                                tags,
                            );
                            return;
                        }
                        this.push_line(
                            format!("{}{}bp.parallel({}{}[", cur_pad, prefix, name_prefix, opt_str),
                            tags,
                        );
                        for bp_pin in &branch_pins {
                            let targets = this
                                .exec_out
                                .get(&(node.id.clone(), bp_pin.to_string()))
                                .cloned()
                                .unwrap_or_default();
                            if targets.is_empty() {
                                this.push_line(format!("{}  () => {{}},", cur_pad), Vec::new());
                            } else {
                                this.push_line(format!("{}  () => {{", cur_pad), Vec::new());
                                let b_pad = format!("{}    ", cur_pad);
                                this.emit_chain(&node.id, bp_pin, &targets, &b_pad, local_pins, None);
                                this.push_line(format!("{}  }},", cur_pad), Vec::new());
                            }
                        }
                        this.push_line(format!("{}])", cur_pad), Vec::new());
                    };
                    if self.try_wrap_catch(node, &failed_ids, &next_ids, pad, local_pins, active_catch_id, emit_parallel) {
                        break;
                    }
                    emit_parallel(self, pad);
                    prev_id = node.id.clone();
                    prev_exit = "done".to_string();
                    cur_opt = next_ids.first().cloned();
                    if next_ids.len() > 1 {
                        self.emit_chain(&node.id, "done", &next_ids[1..], pad, local_pins, active_catch_id);
                    }
                    continue;
                }

                if node.type_id == "flow.pause" {
                    let v = self.var_by_node[&node.id].clone();
                    let mut inlined = Vec::new();
                    let call_str = self.build_call_expr(
                        node,
                        local_pins,
                        pad,
                        false,
                        true,
                        None,
                        &mut inlined,
                    );
                    let mut tags = vec![node.id.clone()];
                    tags.extend(inlined);
                    self.push_line(format!("{}const {} = {}", pad, v, call_str), tags);
                    self.completed_actions.insert(node.id.clone());
                    let approved_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "approved".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    let rejected_ids = self
                        .exec_out
                        .get(&(node.id.clone(), "rejected".to_string()))
                        .cloned()
                        .unwrap_or_default();
                    if !approved_ids.is_empty() || !rejected_ids.is_empty() {
                        let sub_pad = format!("{}  ", pad);
                        self.push_line(format!("{}if ({}.approved) {{", pad, v), Vec::new());
                        self.emit_chain(&node.id, "approved", &approved_ids, &sub_pad, local_pins, active_catch_id);
                        if !rejected_ids.is_empty() {
                            self.push_line(format!("{}}} else {{", pad), Vec::new());
                            self.emit_chain(&node.id, "rejected", &rejected_ids, &sub_pad, local_pins, active_catch_id);
                        }
                        self.push_line(format!("{}}}", pad), Vec::new());
                    }
                    break;
                }

                // General action node
                let failed_ids = self
                    .exec_out
                    .get(&(node.id.clone(), "failed".to_string()))
                    .cloned()
                    .unwrap_or_default();
                let next_ids = self
                    .exec_out
                    .get(&(node.id.clone(), "done".to_string()))
                    .cloned()
                    .unwrap_or_default();
                let v = self.var_by_node[&node.id].clone();
                let need_var = self.has_data_consumers(&node.id);
                let emit_action = |this: &mut Self, cur_pad: &str| {
                    let mut inlined = Vec::new();
                    let call_str = this.build_call_expr(
                        node,
                        local_pins,
                        cur_pad,
                        false,
                        need_var,
                        None,
                        &mut inlined,
                    );
                    let prefix = if need_var {
                        format!("const {} = ", v)
                    } else {
                        String::new()
                    };
                    let mut tags = vec![node.id.clone()];
                    tags.extend(inlined);
                    this.push_line(format!("{}{}{}", cur_pad, prefix, call_str), tags);
                    this.completed_actions.insert(node.id.clone());
                    this.hoist_ready_shared_pure_nodes(cur_pad, local_pins);
                };
                if self.try_wrap_catch(node, &failed_ids, &next_ids, pad, local_pins, active_catch_id, emit_action) {
                    break;
                }
                emit_action(self, pad);
                prev_id = node.id.clone();
                prev_exit = "done".to_string();
                cur_opt = next_ids.first().cloned();
                if next_ids.len() > 1 {
                    self.emit_chain(&node.id, "done", &next_ids[1..], pad, local_pins, active_catch_id);
                }
            }
        }
    }

    fn run(mut self) -> ScopeResult {
        let empty_locals = HashMap::new();
        self.hoist_ready_shared_pure_nodes(self.base_indent, &empty_locals);

        let mut manual_entries: Vec<&NodeInstance> = Vec::new();
        let mut trigger_entries: Vec<&NodeInstance> = Vec::new();
        for n in self.nodes {
            let is_entry = self
                .specs
                .get(&n.type_id)
                .map(|s| s.entry)
                .unwrap_or_else(|| n.type_id == "flow.start" || n.type_id == "subgraph.input");
            if !is_entry {
                continue;
            }
            let is_trig = self
                .specs
                .get(&n.type_id)
                .map(|s| s.trigger)
                .unwrap_or(false);
            if is_trig {
                trigger_entries.push(n);
            } else {
                manual_entries.push(n);
            }
        }

        let manual_entry_id = manual_entries.first().map(|n| n.id.clone());
        if let Some(primary) = manual_entries.first() {
            self.emitted_nodes.insert(primary.id.clone());
            self.completed_actions.insert(primary.id.clone());
            let entry_pin = first_exec_out_pin(self.specs.get(&primary.type_id));
            let nexts = self
                .exec_out
                .get(&(primary.id.clone(), entry_pin.clone()))
                .cloned()
                .unwrap_or_default();
            self.emit_chain(&primary.id, &entry_pin, &nexts, self.base_indent, &empty_locals, None);
        }

        for trig in trigger_entries {
            self.emitted_nodes.insert(trig.id.clone());
            self.completed_actions.insert(trig.id.clone());
            let spec = self.specs.get(&trig.type_id);
            let mut inlined = Vec::new();
            let pairs = self.build_config_pairs(
                trig,
                &empty_locals,
                self.base_indent,
                false,
                false,
                None,
                &mut inlined,
            );
            let opt_str = if pairs.is_empty() {
                String::new()
            } else {
                format!("{{ {} }}, ", pairs.join(", "))
            };
            let name_prefix = trig
                .name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(|s| format!("{}, ", fmt_lit(&s)))
                .unwrap_or_default();
            let ev_var = self.var_by_node[&trig.id].clone();
            let mut tags = vec![trig.id.clone()];
            tags.extend(inlined);
            let trig_alias: Option<String> = primary_alias_for_type(&trig.type_id)
                .map(|s| s.to_string())
                .or_else(|| self.specs.get(&trig.type_id).and_then(|s| s.script_alias.clone()));
            if let Some(method) = trig_alias.as_deref() {
                self.push_line(
                    format!(
                        "{}bp.{}({}{}({}) => {{",
                        self.base_indent, method, name_prefix, opt_str, ev_var
                    ),
                    tags,
                );
            } else {
                self.push_line(
                    format!(
                        "{}bp.onTrigger({}, {}{}({}) => {{",
                        self.base_indent,
                        fmt_lit(&trig.type_id),
                        name_prefix,
                        opt_str,
                        ev_var
                    ),
                    tags,
                );
            }
            let sub_pad = format!("{}  ", self.base_indent);
            self.hoist_ready_shared_pure_nodes(&sub_pad, &empty_locals);
            let trig_pin = first_exec_out_pin(spec);
            let nexts = self
                .exec_out
                .get(&(trig.id.clone(), trig_pin.clone()))
                .cloned()
                .unwrap_or_default();
            self.emit_chain(&trig.id, &trig_pin, &nexts, &sub_pad, &empty_locals, None);
            self.push_line(format!("{}}})", self.base_indent), Vec::new());
        }

        // Lossless preservation: unvisited / disconnected nodes -> bp.draft(() => { ... })
        let unvisited: Vec<&NodeInstance> = self
            .nodes
            .iter()
            .filter(|n| !self.emitted_nodes.contains(&n.id))
            .collect();
        if !unvisited.is_empty() {
            self.push_line(format!("{}bp.draft(() => {{", self.base_indent), Vec::new());
            let sub_pad = format!("{}  ", self.base_indent);
            for node in unvisited {
                self.emitted_nodes.insert(node.id.clone());
                let v = self.var_by_node[&node.id].clone();
                let mut inlined = Vec::new();
                let call_str = self.build_call_expr(
                    node,
                    &empty_locals,
                    &sub_pad,
                    true,
                    true,
                    None,
                    &mut inlined,
                );
                self.push_line(
                    format!("{}const {} = {}", sub_pad, v, call_str),
                    vec![node.id.clone()],
                );
            }
            self.push_line(format!("{}}})", self.base_indent), Vec::new());
        }

        // Lossless preservation: any remaining edges not implicitly expressed -> bp.wire(...)
        for edge in self.edges {
            let sig = edge_sig(
                &edge.from.node_id,
                &edge.from.pin_id,
                &edge.to.node_id,
                &edge.to.pin_id,
            );
            if self.emitted_edges.contains(&sig) {
                continue;
            }
            self.push_line(
                format!(
                    "{}bp.wire({}, {}, {}, {})",
                    self.base_indent,
                    fmt_lit(&edge.from.node_id),
                    fmt_lit(&edge.from.pin_id),
                    fmt_lit(&edge.to.node_id),
                    fmt_lit(&edge.to.pin_id)
                ),
                vec![edge.from.node_id.clone(), edge.to.node_id.clone()],
            );
        }

        ScopeResult {
            lines: self.lines,
            line_tags: self.line_tags,
            manual_entry_id,
        }
    }
}

pub fn decompile_blueprint_with_map(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    include_meta: bool,
) -> DecompileOutput {
    let mut out: Vec<String> = Vec::new();
    let mut line_map: HashMap<String, LineSpan> = HashMap::new();
    let mut sg_var_map: HashMap<String, String> = HashMap::new();
    let subgraphs_by_id: HashMap<String, &SubgraphDef> =
        doc.subgraphs.iter().map(|sg| (sg.id.clone(), sg)).collect();
    let mut used_sg_vars: HashSet<String> =
        HashSet::from(["workflow".to_string(), "subgraph".to_string(), "bp".to_string()]);

    let mut push_out = |text: String, tags: &[String]| {
        out.push(text);
        let ln = out.len();
        for nid in tags {
            line_map
                .entry(nid.clone())
                .and_modify(|span| span.end_line = ln)
                .or_insert(LineSpan {
                    start_line: ln,
                    end_line: ln,
                });
        }
    };

    // Pre-assign subgraph variable names and emit callees before callers so scripts
    // stay valid top-to-bottom even without forward-reference resolution.
    for sg in &doc.subgraphs {
        let sg_var = safe_var(&sg.id, &mut used_sg_vars);
        sg_var_map.insert(sg.id.clone(), sg_var);
    }
    let ordered_subgraphs: Vec<&SubgraphDef> = {
        let mut emitted: HashSet<&str> = HashSet::new();
        let mut visiting: HashSet<&str> = HashSet::new();
        let mut order: Vec<&SubgraphDef> = Vec::with_capacity(doc.subgraphs.len());
        fn visit_sg<'a>(
            sg: &'a SubgraphDef,
            by_id: &HashMap<String, &'a SubgraphDef>,
            visiting: &mut HashSet<&'a str>,
            emitted: &mut HashSet<&'a str>,
            order: &mut Vec<&'a SubgraphDef>,
        ) {
            if emitted.contains(sg.id.as_str()) || !visiting.insert(sg.id.as_str()) {
                return;
            }
            for node in &sg.nodes {
                if node.type_id == "flow.subgraph" {
                    if let Some(target_id) = node.config.get("subgraphId").and_then(|v| v.as_str()) {
                        if let Some(&target) = by_id.get(target_id) {
                            visit_sg(target, by_id, visiting, emitted, order);
                        }
                    }
                }
            }
            visiting.remove(sg.id.as_str());
            if emitted.insert(sg.id.as_str()) {
                order.push(sg);
            }
        }
        for sg in &doc.subgraphs {
            visit_sg(sg, &subgraphs_by_id, &mut visiting, &mut emitted, &mut order);
        }
        order
    };

    for sg in ordered_subgraphs {
        let sg_var = sg_var_map[&sg.id].clone();
        let sg_res = ScopeDecompiler::new(
            &sg.nodes,
            &sg.edges,
            &sg.outputs,
            specs,
            &sg_var_map,
            &subgraphs_by_id,
            true,
            include_meta,
            "  ",
        )
        .run();
        let sg_out_node = sg.nodes.iter().find(|n| n.type_id == "subgraph.output");
        let mut sig_parts = vec![format!("id: {}", fmt_lit(&sg.id))];
        if !sg.inputs.is_empty() {
            sig_parts.push(format!("inputs: {}", format_pin_map(&sg.inputs)));
        }
        if !sg.outputs.is_empty() {
            sig_parts.push(format!("outputs: {}", format_pin_map(&sg.outputs)));
        }
        if !sg.variables.is_empty() {
            sig_parts.push(format!("variables: {}", fmt_lit(&sg.variables)));
        }
        match &sg_res.manual_entry_id {
            None => sig_parts.push("noInput: true".to_string()),
            Some(id) if id != "sg_in" => sig_parts.push(format!("inputId: {}", fmt_lit(id))),
            _ => {}
        }
        if let Some(out_n) = sg_out_node {
            if out_n.id != "sg_out" {
                sig_parts.push(format!("outputId: {}", fmt_lit(&out_n.id)));
            }
        }
        let head_tags: Vec<String> = sg_res.manual_entry_id.into_iter().collect();
        push_out(
            format!(
                "const {} = subgraph({}, {{ {} }}, (bp, input) => {{",
                sg_var,
                fmt_lit(&sg.name),
                sig_parts.join(", ")
            ),
            &head_tags,
        );
        let mut sg_out_mapped = false;
        for (line, tags) in sg_res.lines.into_iter().zip(sg_res.line_tags) {
            if let Some(out_n) = sg_out_node {
                if tags.iter().any(|t| t == &out_n.id) {
                    sg_out_mapped = true;
                }
            }
            push_out(line, &tags);
        }
        let tail_tags: Vec<String> = match sg_out_node {
            Some(out_n) if !sg_out_mapped => vec![out_n.id.clone()],
            _ => Vec::new(),
        };
        push_out("})".to_string(), &tail_tags);
        push_out(String::new(), &[]);
    }

    let root_res = ScopeDecompiler::new(
        &doc.nodes,
        &doc.edges,
        &doc.outputs,
        specs,
        &sg_var_map,
        &subgraphs_by_id,
        false,
        include_meta,
        "  ",
    )
    .run();
    let wf_out_node = doc.nodes.iter().find(|n| n.type_id == "flow.output");
    let mut wf_opts = Vec::new();
    if let Some(ref desc) = doc.description {
        if !desc.trim().is_empty() {
            wf_opts.push(format!("description: {}", fmt_lit(&desc.trim())));
        }
    }
    if doc.demo == Some(true) {
        wf_opts.push("demo: true".to_string());
    }
    if !doc.inputs.is_empty() {
        wf_opts.push(format!("inputs: {}", format_pin_map(&doc.inputs)));
    }
    if !doc.outputs.is_empty() {
        wf_opts.push(format!("outputs: {}", format_pin_map(&doc.outputs)));
    }
    if !doc.variables.is_empty() {
        wf_opts.push(format!("variables: {}", fmt_lit(&doc.variables)));
    }
    match &root_res.manual_entry_id {
        None => wf_opts.push("noStart: true".to_string()),
        Some(id) if id != "start" => wf_opts.push(format!("startId: {}", fmt_lit(id))),
        _ => {}
    }
    if let Some(out_n) = wf_out_node {
        if out_n.id != "wf_out" {
            wf_opts.push(format!("outputId: {}", fmt_lit(&out_n.id)));
        }
    }

    let opt_arg = if wf_opts.is_empty() {
        String::new()
    } else {
        format!(", {{ {} }}", wf_opts.join(", "))
    };
    let params = if doc.inputs.is_empty() { "(bp)" } else { "(bp, input)" };
    let head_tags: Vec<String> = root_res.manual_entry_id.into_iter().collect();
    push_out(
        format!(
            "export default workflow({}{}, {} => {{",
            fmt_lit(&doc.name),
            opt_arg,
            params
        ),
        &head_tags,
    );
    let mut wf_out_mapped = false;
    for (line, tags) in root_res.lines.into_iter().zip(root_res.line_tags) {
        if let Some(out_n) = wf_out_node {
            if tags.iter().any(|t| t == &out_n.id) {
                wf_out_mapped = true;
            }
        }
        push_out(line, &tags);
    }
    let tail_tags: Vec<String> = match wf_out_node {
        Some(out_n) if !wf_out_mapped => vec![out_n.id.clone()],
        _ => Vec::new(),
    };
    push_out("})".to_string(), &tail_tags);

    if include_meta {
        let mut plugin_aliases: BTreeMap<String, PluginAliasMeta> = BTreeMap::new();
        let mut collect_aliases = |nodes: &[NodeInstance]| {
            for n in nodes {
                if primary_alias_for_type(&n.type_id).is_some() {
                    continue;
                }
                if let Some(spec) = specs.get(&n.type_id) {
                    if let Some(ref alias) = spec.script_alias {
                        plugin_aliases.entry(alias.clone()).or_insert_with(|| PluginAliasMeta {
                            type_id: n.type_id.clone(),
                            pure: spec.mode == NodeMode::Pure,
                            trigger: spec.trigger,
                        });
                    }
                }
            }
        };
        collect_aliases(&doc.nodes);
        for sg in &doc.subgraphs {
            collect_aliases(&sg.nodes);
        }
        let mut meta = build_script_meta(doc);
        if !plugin_aliases.is_empty() {
            if let Ok(v) = serde_json::to_value(&plugin_aliases) {
                meta.get_or_insert_with(Map::new)
                    .insert("pluginAliases".to_string(), v);
            }
        }
        if let Some(meta) = meta {
            push_out(format!("// @bp-meta {}", fmt_lit(&Value::Object(meta))), &[]);
        }
    }

    DecompileOutput {
        script: out.join("\n") + "\n",
        line_map,
    }
}

pub fn decompile_blueprint_to_script(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    include_meta: bool,
) -> String {
    decompile_blueprint_with_map(doc, specs, include_meta).script
}

fn ts_ident(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' || c == '$' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty()
        || trimmed
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit())
    {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

fn wire_to_ts_type(ty: &str) -> &str {
    match ty {
        "Text" => "string",
        "Number" => "number",
        "Boolean" => "boolean",
        "Any" => "any",
        "Any[]" => "any[]",
        "Text[]" => "string[]",
        "Number[]" => "number[]",
        "Boolean[]" => "boolean[]",
        other => other,
    }
}

/// Emits idiomatic `.bp` v2 TypeScript (`import * as bp from "bp"`, `function` subgraphs,
/// `export default function` entry) that compiles back to the exact same `BlueprintDoc`.
pub fn decompile_blueprint_to_ts(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    include_meta: bool,
) -> String {
    // Only use clean function form when the workflow has a standard manual start, no custom start/output IDs,
    // and no workflow-level variables/description/demo flags that require `workflow({...})` options.
    let can_use_fn_entry = doc.nodes.iter().any(|n| n.type_id == "flow.start" && n.id == "start")
        && doc.description.as_deref().unwrap_or("").trim().is_empty()
        && doc.demo != Some(true)
        && doc.variables.is_empty()
        && doc.nodes.iter().all(|n| n.type_id != "flow.output" || n.id == "wf_out");

    if !can_use_fn_entry {
        let legacy = decompile_blueprint_to_script(doc, specs, include_meta);
        return format!("import * as bp from \"bp\"\n\n{}", legacy);
    }

    let mut out = vec!["import * as bp from \"bp\"".to_string(), String::new()];
    let mut used_sg_vars = HashSet::new();
    let mut sg_var_map: HashMap<String, String> = HashMap::new();
    let subgraphs_by_id: HashMap<String, &SubgraphDef> =
        doc.subgraphs.iter().map(|s| (s.id.clone(), s)).collect();

    for sg in &doc.subgraphs {
        let var_name = safe_var(&sg.id, &mut used_sg_vars);
        sg_var_map.insert(sg.id.clone(), var_name);
    }

    for sg in &doc.subgraphs {
        let fn_name = sg_var_map[&sg.id].clone();
        let res = ScopeDecompiler::new(
            &sg.nodes,
            &sg.edges,
            &sg.outputs,
            specs,
            &sg_var_map,
            &subgraphs_by_id,
            true,
            include_meta,
            "  ",
        )
        .run();
        let params: Vec<String> = sg
            .inputs
            .iter()
            .map(|p| format!("{}: {}", p.id, wire_to_ts_type(&p.port_type)))
            .collect();
        out.push(format!("function {}({}) {{", fn_name, params.join(", ")));
        for line in res.lines {
            out.push(line.replace("input.", ""));
        }
        out.push("}".to_string());
        out.push(String::new());
    }

    let root_res = ScopeDecompiler::new(
        &doc.nodes,
        &doc.edges,
        &doc.outputs,
        specs,
        &sg_var_map,
        &subgraphs_by_id,
        false,
        include_meta,
        "  ",
    )
    .run();
    let fn_name = ts_ident(&doc.name, "main");
    let params: Vec<String> = doc
        .inputs
        .iter()
        .map(|p| format!("{}: {}", p.id, wire_to_ts_type(&p.port_type)))
        .collect();
    out.push(format!("export default function {}({}) {{", fn_name, params.join(", ")));
    for line in root_res.lines {
        out.push(line.replace("input.", ""));
    }
    out.push("}".to_string());

    if include_meta {
        if let Some(meta) = build_script_meta(doc) {
            out.push(format!("// @bp-meta {}", fmt_lit(&Value::Object(meta))));
        }
    }
    out.join("\n") + "\n"
}
