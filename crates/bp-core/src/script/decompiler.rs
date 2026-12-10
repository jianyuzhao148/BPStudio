use crate::script::compiler::{build_script_meta, primary_alias_for_type};
use crate::types::{BlueprintDoc, Edge, NodeInstance, NodeMode, NodeSpec, PortSpec};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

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
            | "true"
            | "false"
            | "null"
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

fn format_pin_map(pins: &[PortSpec]) -> String {
    let entries: Vec<String> = pins
        .iter()
        .map(|p| {
            if p.label == p.id {
                format!("{}: {}", format_key(&p.id), serde_json::to_string(&p.port_type).unwrap())
            } else {
                format!(
                    "{}: {{ label: {}, type: {} }}",
                    format_key(&p.id),
                    serde_json::to_string(&p.label).unwrap(),
                    serde_json::to_string(&p.port_type).unwrap()
                )
            }
        })
        .collect();
    format!("{{ {} }}", entries.join(", "))
}

fn is_exec_edge(edge: &Edge, by_id: &HashMap<&str, &NodeInstance>, specs: &HashMap<String, NodeSpec>) -> bool {
    if let Some(n) = by_id.get(edge.from.node_id.as_str()) {
        if let Some(s) = specs.get(&n.type_id) {
            if let Some(p) = s.outputs.iter().find(|p| p.id == edge.from.pin_id) {
                return p.port_type == "Exec";
            }
        }
    }
    matches!(
        edge.from.pin_id.as_str(),
        "done" | "true" | "false" | "approved" | "rejected" | "each" | "try" | "failed" | "branch0" | "branch1" | "branch2" | "then0" | "then1" | "then2"
    )
}

fn emit_scope_lines(
    nodes: &[NodeInstance],
    edges: &[Edge],
    specs: &HashMap<String, NodeSpec>,
    indent: &str,
    is_subgraph: bool,
    lines: &mut Vec<String>,
    line_map: &mut HashMap<String, LineSpan>,
) {
    let by_id: HashMap<&str, &NodeInstance> = nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut used = HashSet::from(["bp".to_string(), "input".to_string()]);
    let mut var_by_node: HashMap<String, String> = HashMap::new();
    for n in nodes {
        var_by_node.insert(n.id.clone(), safe_var(&n.id, &mut used));
    }

    let mut exec_out: HashMap<(String, String), Vec<String>> = HashMap::new();
    let mut data_in: HashMap<(String, String), Vec<(String, String)>> = HashMap::new();
    for e in edges {
        if is_exec_edge(e, &by_id, specs) {
            exec_out
                .entry((e.from.node_id.clone(), e.from.pin_id.clone()))
                .or_default()
                .push(e.to.node_id.clone());
        } else {
            data_in
                .entry((e.to.node_id.clone(), e.to.pin_id.clone()))
                .or_default()
                .push((e.from.node_id.clone(), e.from.pin_id.clone()));
        }
    }

    let mut emitted = HashSet::new();

    // Mark entry node as emitted (it maps to `input.<pin>` rather than a const statement)
    let entry_type = if is_subgraph {
        "subgraph.input"
    } else {
        "flow.start"
    };
    let mut queue: Vec<String> = Vec::new();
    if let Some(entry) = nodes.iter().find(|n| n.type_id == entry_type) {
        emitted.insert(entry.id.clone());
        if let Some(nexts) = exec_out.get(&(entry.id.clone(), "done".to_string())) {
            queue.extend(nexts.iter().cloned());
        }
    }

    // Helper: emit any un-emitted upstream Pure dependencies of `target_id` in topological order
    // ONLY when all of their own upstream Action dependencies are already emitted (or entry).
    fn emit_pure_deps(
        target_id: &str,
        by_id: &HashMap<&str, &NodeInstance>,
        var_by_node: &HashMap<String, String>,
        data_in: &HashMap<(String, String), Vec<(String, String)>>,
        specs: &HashMap<String, NodeSpec>,
        indent: &str,
        emitted: &mut HashSet<String>,
        visiting: &mut HashSet<String>,
        lines: &mut Vec<String>,
        line_map: &mut HashMap<String, LineSpan>,
    ) {
        let mut deps: Vec<(String, String)> = data_in
            .iter()
            .filter(|((to_n, _), _)| to_n == target_id)
            .filter_map(|((_, to_p), srcs)| srcs.first().map(|(sn, _)| (to_p.clone(), sn.clone())))
            .collect();
        deps.sort_by(|a, b| a.0.cmp(&b.0));

        for (_, src_n) in deps {
            if emitted.contains(&src_n) || !visiting.insert(src_n.clone()) {
                continue;
            }
            if let Some(src_node) = by_id.get(src_n.as_str()) {
                let is_pure = specs
                    .get(&src_node.type_id)
                    .map(|s| s.mode == NodeMode::Pure)
                    .unwrap_or(false);
                if is_pure {
                    emit_pure_deps(
                        &src_n,
                        by_id,
                        var_by_node,
                        data_in,
                        specs,
                        indent,
                        emitted,
                        visiting,
                        lines,
                        line_map,
                    );
                    if emitted.insert(src_n.clone()) {
                        emit_single_node(
                            src_node,
                            var_by_node,
                            data_in,
                            specs,
                            indent,
                            lines,
                            line_map,
                        );
                    }
                }
            }
            visiting.remove(&src_n);
        }
    }

    let mut visiting = HashSet::new();

    // Walk exec chain starting from entry node, emitting upstream Pure nodes on demand
    while let Some(nid) = queue.first().cloned() {
        queue.remove(0);
        if emitted.contains(&nid) {
            continue;
        }
        let Some(node) = by_id.get(nid.as_str()) else {
            continue;
        };
        emit_pure_deps(
            &nid,
            &by_id,
            &var_by_node,
            &data_in,
            specs,
            indent,
            &mut emitted,
            &mut visiting,
            lines,
            line_map,
        );
        if !emitted.insert(nid.clone()) {
            continue;
        }
        if node.type_id == "flow.output" || node.type_id == "subgraph.output" {
            let start_line = lines.len() + 1;
            let mut entries = Vec::new();
            for ((to_n, to_p), srcs) in &data_in {
                if to_n == &node.id {
                    if let Some((src_n, src_p)) = srcs.first() {
                        let ref_expr = if src_n == "start" || src_n == "sg_in" {
                            format!("input.{}", src_p)
                        } else {
                            let v = var_by_node.get(src_n).map(|s| s.as_str()).unwrap_or(src_n);
                            format!("{}.{}", v, src_p)
                        };
                        entries.push(format!("{}: {}", format_key(to_p), ref_expr));
                    }
                }
            }
            entries.sort();
            if entries.is_empty() {
                lines.push(format!("{}return", indent));
            } else {
                lines.push(format!("{}return {{ {} }}", indent, entries.join(", ")));
            }
            line_map.insert(
                node.id.clone(),
                LineSpan {
                    start_line,
                    end_line: lines.len(),
                },
            );
            continue;
        }
        emit_single_node(node, &var_by_node, &data_in, specs, indent, lines, line_map);
        for pin in ["done", "true", "false", "approved", "rejected", "each", "try", "failed"] {
            if let Some(nexts) = exec_out.get(&(node.id.clone(), pin.to_string())) {
                for nxt in nexts {
                    if !emitted.contains(nxt) {
                        queue.push(nxt.clone());
                    }
                }
            }
        }
    }

    // Emit any disconnected remaining nodes (with their pure dependencies first)
    for n in nodes {
        if emitted.contains(&n.id) {
            continue;
        }
        emit_pure_deps(
            &n.id,
            &by_id,
            &var_by_node,
            &data_in,
            specs,
            indent,
            &mut emitted,
            &mut visiting,
            lines,
            line_map,
        );
        if emitted.insert(n.id.clone()) {
            if n.type_id == "flow.output" || n.type_id == "subgraph.output" {
                let start_line = lines.len() + 1;
                let mut entries = Vec::new();
                for ((to_n, to_p), srcs) in &data_in {
                    if to_n == &n.id {
                        if let Some((src_n, src_p)) = srcs.first() {
                            let ref_expr = if src_n == "start" || src_n == "sg_in" {
                                format!("input.{}", src_p)
                            } else {
                                let v = var_by_node.get(src_n).map(|s| s.as_str()).unwrap_or(src_n);
                                format!("{}.{}", v, src_p)
                            };
                            entries.push(format!("{}: {}", format_key(to_p), ref_expr));
                        }
                    }
                }
                entries.sort();
                if entries.is_empty() {
                    lines.push(format!("{}return", indent));
                } else {
                    lines.push(format!("{}return {{ {} }}", indent, entries.join(", ")));
                }
                line_map.insert(
                    n.id.clone(),
                    LineSpan {
                        start_line,
                        end_line: lines.len(),
                    },
                );
            } else {
                emit_single_node(n, &var_by_node, &data_in, specs, indent, lines, line_map);
            }
        }
    }
}

fn emit_single_node(
    node: &NodeInstance,
    var_by_node: &HashMap<String, String>,
    data_in: &HashMap<(String, String), Vec<(String, String)>>,
    specs: &HashMap<String, NodeSpec>,
    indent: &str,
    lines: &mut Vec<String>,
    line_map: &mut HashMap<String, LineSpan>,
) {
    let var_name = var_by_node
        .get(&node.id)
        .map(|s| s.as_str())
        .unwrap_or(&node.id);
    let call_head = match primary_alias_for_type(&node.type_id) {
        Some(alias) => format!("bp.{}", alias),
        None => format!("bp.node({}", serde_json::to_string(&node.type_id).unwrap()),
    };

    let mut props: Vec<String> = Vec::new();
    props.push(format!("id: {}", serde_json::to_string(&node.id).unwrap()));

    let mut wired_pins = HashSet::new();
    for ((to_n, to_p), srcs) in data_in {
        if to_n == &node.id {
            if let Some((src_n, src_p)) = srcs.first() {
                let ref_expr = if src_n == "start" || src_n == "sg_in" {
                    format!("input.{}", src_p)
                } else {
                    let sv = var_by_node.get(src_n).map(|s| s.as_str()).unwrap_or(src_n);
                    format!("{}.{}", sv, src_p)
                };
                props.push(format!("{}: {}", format_key(to_p), ref_expr));
                wired_pins.insert(to_p.clone());
            }
        }
    }

    let mut cfg_keys: Vec<&String> = node.config.keys().collect();
    cfg_keys.sort();
    for k in cfg_keys {
        if wired_pins.contains(k) {
            continue;
        }
        let val = &node.config[k];
        if let Some(def_v) = specs.get(&node.type_id).and_then(|s| s.defaults.get(k)) {
            if def_v == val {
                continue;
            }
        }
        props.push(format!(
            "{}: {}",
            format_key(k),
            serde_json::to_string(val).unwrap_or_else(|_| "null".to_string())
        ));
    }

    let mut arg_parts = Vec::new();
    if let Some(ref custom_name) = node.name {
        if !custom_name.trim().is_empty() {
            arg_parts.push(serde_json::to_string(custom_name).unwrap());
        }
    }
    arg_parts.push(format!("{{ {} }}", props.join(", ")));

    let rhs = if primary_alias_for_type(&node.type_id).is_some() {
        format!("{}({})", call_head, arg_parts.join(", "))
    } else {
        format!("{}, {})", call_head, arg_parts.join(", "))
    };

    let start_line = lines.len() + 1;
    lines.push(format!("{}const {} = {}", indent, var_name, rhs));
    line_map.insert(
        node.id.clone(),
        LineSpan {
            start_line,
            end_line: lines.len(),
        },
    );
}

pub fn decompile_blueprint_with_map(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    include_meta: bool,
) -> DecompileOutput {
    let mut lines: Vec<String> = Vec::new();
    let mut line_map: HashMap<String, LineSpan> = HashMap::new();

    for sg in &doc.subgraphs {
        let mut sig_parts = vec![format!("id: {}", serde_json::to_string(&sg.id).unwrap())];
        if !sg.inputs.is_empty() {
            sig_parts.push(format!("inputs: {}", format_pin_map(&sg.inputs)));
        }
        if !sg.outputs.is_empty() {
            sig_parts.push(format!("outputs: {}", format_pin_map(&sg.outputs)));
        }
        if !sg.variables.is_empty() {
            sig_parts.push(format!(
                "variables: {}",
                serde_json::to_string(&sg.variables).unwrap_or_else(|_| "[]".to_string())
            ));
        }
        lines.push(format!(
            "const {} = subgraph({}, {{ {} }}, (bp, input) => {{",
            format_key(&sg.id),
            serde_json::to_string(&sg.name).unwrap(),
            sig_parts.join(", ")
        ));
        emit_scope_lines(
            &sg.nodes,
            &sg.edges,
            specs,
            "  ",
            true,
            &mut lines,
            &mut line_map,
        );
        lines.push("})".to_string());
        lines.push(String::new());
    }

    let mut wf_opts = Vec::new();
    if let Some(ref desc) = doc.description {
        if !desc.trim().is_empty() {
            wf_opts.push(format!("description: {}", serde_json::to_string(desc).unwrap()));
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
        wf_opts.push(format!(
            "variables: {}",
            serde_json::to_string(&doc.variables).unwrap_or_else(|_| "[]".to_string())
        ));
    }

    let params = if doc.inputs.is_empty() { "(bp)" } else { "(bp, input)" };
    if wf_opts.is_empty() {
        lines.push(format!(
            "export default workflow({}, {} => {{",
            serde_json::to_string(&doc.name).unwrap(),
            params
        ));
    } else {
        lines.push(format!(
            "export default workflow({}, {{ {} }}, {} => {{",
            serde_json::to_string(&doc.name).unwrap(),
            wf_opts.join(", "),
            params
        ));
    }

    emit_scope_lines(
        &doc.nodes,
        &doc.edges,
        specs,
        "  ",
        false,
        &mut lines,
        &mut line_map,
    );
    lines.push("})".to_string());

    if include_meta {
        if let Some(meta) = build_script_meta(doc) {
            lines.push(format!(
                "// @bp-meta {}",
                serde_json::to_string(&Value::Object(meta)).unwrap_or_else(|_| "{}".to_string())
            ));
        }
    }

    DecompileOutput {
        script: lines.join("\n") + "\n",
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
