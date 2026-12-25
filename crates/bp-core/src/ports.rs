use crate::types::{
    BlueprintDoc, Edge, NodeInstance, NodeSpec, PortSpec, ResolvedPorts, SubgraphDef, VariableDef,
};
use std::collections::{HashMap, HashSet};

pub(crate) fn is_core_exec_pin(pin: &str) -> bool {
    matches!(
        pin,
        "in" | "done" | "approved" | "rejected" | "true" | "false" | "each" | "try" | "then0" | "then1" | "then2"
    ) || pin
        .strip_prefix("branch")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

pub(crate) fn is_exec_pin_hint(pin: &str) -> bool {
    is_core_exec_pin(pin) || matches!(pin, "failed" | "loop" | "then" | "else")
}

pub fn is_array_type(ty: &str) -> bool {
    ty.ends_with("[]") && ty.len() > 2
}

pub fn element_type(ty: &str) -> Option<&str> {
    if is_array_type(ty) {
        Some(&ty[..ty.len() - 2])
    } else {
        None
    }
}

pub fn is_generic_type(ty: &str) -> bool {
    matches!(ty, "T" | "T[]" | "Any" | "Any[]")
}

pub fn is_concrete_type(ty: &str) -> bool {
    !ty.is_empty() && ty != "Exec" && !is_generic_type(ty)
}

pub fn accepts_multiple(port: &PortSpec, side: &str) -> bool {
    if let Some(m) = port.multiple {
        return m;
    }
    side == "out" && port.port_type != "Exec"
}

pub fn resolve_type(ty: &str, binding: Option<&str>) -> String {
    let Some(b) = binding else {
        return ty.to_string();
    };
    match ty {
        "T" => b.to_string(),
        "T[]" => format!("{}[]", b),
        _ => ty.to_string(),
    }
}

pub fn types_compatible(output_type: &str, input_type: &str) -> bool {
    if output_type.is_empty() || input_type.is_empty() {
        return false;
    }
    if output_type == "Exec" || input_type == "Exec" {
        return output_type == "Exec" && input_type == "Exec";
    }
    if output_type == input_type {
        return true;
    }
    if output_type == "Any" || input_type == "Any" {
        return true;
    }
    if output_type == "T" || input_type == "T" {
        return true;
    }
    if output_type == "Any[]" || input_type == "Any[]" {
        let other = if output_type == "Any[]" {
            input_type
        } else {
            output_type
        };
        return is_array_type(other);
    }
    if output_type == "T[]" || input_type == "T[]" {
        let other = if output_type == "T[]" {
            input_type
        } else {
            output_type
        };
        return is_array_type(other);
    }
    false
}

fn apply_binding(port: &PortSpec, binding: Option<&str>) -> PortSpec {
    let next_type = resolve_type(&port.port_type, binding);
    if next_type == port.port_type {
        port.clone()
    } else {
        PortSpec {
            id: port.id.clone(),
            label: port.label.clone(),
            port_type: next_type,
            multiple: port.multiple,
        }
    }
}

fn apply_label_override(
    port: PortSpec,
    side: &str,
    pin_labels: Option<&HashMap<String, HashMap<String, String>>>,
) -> PortSpec {
    let Some(override_label) = pin_labels
        .and_then(|m| m.get(side))
        .and_then(|side_map| side_map.get(&port.id))
    else {
        return port;
    };
    let trimmed = override_label.trim();
    if !trimmed.is_empty() && trimmed != port.label {
        PortSpec {
            label: trimmed.to_string(),
            ..port
        }
    } else {
        port
    }
}

pub fn resolve_ports(
    instance: &NodeInstance,
    spec: &NodeSpec,
    variable: Option<&VariableDef>,
    binding: Option<&str>,
    subgraph: Option<&SubgraphDef>,
    workflow_doc: Option<&BlueprintDoc>,
) -> ResolvedPorts {
    let mut inputs: Vec<PortSpec> = Vec::new();
    for port in &spec.inputs {
        if spec.missing && instance.custom.iter().any(|c| c.id == port.id) {
            continue;
        }
        inputs.push(apply_binding(port, binding));
    }
    for custom in &instance.custom {
        inputs.push(apply_binding(custom, binding));
    }

    let mut outputs: Vec<PortSpec> = Vec::new();
    for port in &spec.outputs {
        if spec.missing && instance.custom_outputs.iter().any(|c| c.id == port.id) {
            continue;
        }
        outputs.push(apply_binding(port, binding));
    }
    for custom_out in &instance.custom_outputs {
        outputs.push(apply_binding(custom_out, binding));
    }

    // Dynamic N-way branches and per-branch result pins for flow.parallel
    if instance.type_id == "flow.parallel" {
        let count = instance
            .config
            .get("branchCount")
            .and_then(|v| v.as_u64())
            .unwrap_or(3)
            .clamp(3, 16) as usize;
        for idx in 3..count {
            let bid = format!("branch{}", idx);
            if !outputs.iter().any(|p| p.id == bid) {
                outputs.push(PortSpec::new(&bid, &format!("并行 {}", idx + 1), "Exec"));
            }
        }
        for idx in 0..count {
            let rid = format!("result{}", idx);
            if !outputs.iter().any(|p| p.id == rid) {
                outputs.push(PortSpec::new(&rid, &format!("结果 {}", idx + 1), "Any"));
            }
        }
    }

    if let (Some(var), Some(access)) = (variable, spec.variable_access.as_deref()) {
        let val_port = PortSpec::new("value", "值", &var.var_type);
        if access == "set" {
            inputs.push(val_port.clone());
        }
        outputs.push(val_port);
    }

    if let (Some(sg), Some(role)) = (subgraph, spec.subgraph_role.as_deref()) {
        match role {
            "call" => {
                inputs.extend(sg.inputs.iter().cloned());
                outputs.extend(sg.outputs.iter().cloned());
            }
            "input" => outputs.extend(sg.inputs.iter().cloned()),
            "output" => inputs.extend(sg.outputs.iter().cloned()),
            _ => {}
        }
    }

    if let (Some(doc), Some(role)) = (workflow_doc, spec.workflow_role.as_deref()) {
        match role {
            "input" => outputs.extend(doc.inputs.iter().cloned()),
            "output" => inputs.extend(doc.outputs.iter().cloned()),
            _ => {}
        }
    }

    let pin_labels = instance.pin_labels.as_ref();
    if pin_labels.is_some() {
        inputs = inputs
            .into_iter()
            .map(|p| apply_label_override(p, "in", pin_labels))
            .collect();
        outputs = outputs
            .into_iter()
            .map(|p| apply_label_override(p, "out", pin_labels))
            .collect();
    }

    ResolvedPorts { inputs, outputs }
}

fn extract_binding(generic_type: &str, peer_type: &str) -> Option<String> {
    if generic_type == "T" && is_concrete_type(peer_type) {
        return Some(peer_type.to_string());
    }
    if generic_type == "T[]" && is_array_type(peer_type) {
        if let Some(inner) = element_type(peer_type) {
            if is_concrete_type(inner) {
                return Some(inner.to_string());
            }
        }
    }
    None
}

pub fn infer_type_bindings(
    nodes_slice: &[NodeInstance],
    edges_slice: &[Edge],
    variables_slice: &[VariableDef],
    subgraphs_slice: &[SubgraphDef],
    specs: &HashMap<String, NodeSpec>,
    active_subgraph: Option<&SubgraphDef>,
    workflow_doc: Option<&BlueprintDoc>,
) -> HashMap<String, String> {
    let nodes: HashMap<&str, &NodeInstance> =
        nodes_slice.iter().map(|n| (n.id.as_str(), n)).collect();
    let variables: HashMap<&str, &VariableDef> =
        variables_slice.iter().map(|v| (v.id.as_str(), v)).collect();
    let subgraphs: HashMap<&str, &SubgraphDef> =
        subgraphs_slice.iter().map(|s| (s.id.as_str(), s)).collect();

    let mut bindings: HashMap<String, String> = HashMap::new();
    let max_passes = nodes.len().max(1);

    for _ in 0..max_passes {
        let mut changed = false;
        for edge in edges_slice {
            let Some(from_node) = nodes.get(edge.from.node_id.as_str()) else {
                continue;
            };
            let Some(to_node) = nodes.get(edge.to.node_id.as_str()) else {
                continue;
            };
            let Some(from_spec) = specs.get(&from_node.type_id) else {
                continue;
            };
            let Some(to_spec) = specs.get(&to_node.type_id) else {
                continue;
            };

            let from_var = from_node
                .config
                .get("variableId")
                .and_then(|v| v.as_str())
                .and_then(|id| variables.get(id).copied());
            let to_var = to_node
                .config
                .get("variableId")
                .and_then(|v| v.as_str())
                .and_then(|id| variables.get(id).copied());

            let from_sg = if from_spec.subgraph_role.as_deref() == Some("call") {
                from_node
                    .config
                    .get("subgraphId")
                    .and_then(|v| v.as_str())
                    .and_then(|id| subgraphs.get(id).copied())
            } else {
                active_subgraph
            };
            let to_sg = if to_spec.subgraph_role.as_deref() == Some("call") {
                to_node
                    .config
                    .get("subgraphId")
                    .and_then(|v| v.as_str())
                    .and_then(|id| subgraphs.get(id).copied())
            } else {
                active_subgraph
            };

            let wf_doc = if active_subgraph.is_some() {
                None
            } else {
                workflow_doc
            };

            let from_ports = resolve_ports(
                from_node,
                from_spec,
                from_var,
                bindings.get(&from_node.id).map(|s| s.as_str()),
                from_sg,
                wf_doc,
            );
            let to_ports = resolve_ports(
                to_node,
                to_spec,
                to_var,
                bindings.get(&to_node.id).map(|s| s.as_str()),
                to_sg,
                wf_doc,
            );

            let Some(out_port) = from_ports.outputs.iter().find(|p| p.id == edge.from.pin_id)
            else {
                continue;
            };
            let Some(in_port) = to_ports.inputs.iter().find(|p| p.id == edge.to.pin_id) else {
                continue;
            };

            if !bindings.contains_key(&to_node.id) {
                if let Some(inferred) = extract_binding(&in_port.port_type, &out_port.port_type) {
                    bindings.insert(to_node.id.clone(), inferred);
                    changed = true;
                }
            }
            if !bindings.contains_key(&from_node.id) {
                if let Some(inferred) = extract_binding(&out_port.port_type, &in_port.port_type) {
                    bindings.insert(from_node.id.clone(), inferred);
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    bindings
}

pub fn has_builtin_type(ty: &str) -> bool {
    if is_generic_type(ty) {
        return true;
    }
    let base = element_type(ty).unwrap_or(ty);
    matches!(
        base,
        "Exec" | "Text" | "Number" | "Boolean" | "Image" | "Record" | "XML" | "File" | "JSON"
    )
}

pub fn is_known_type(ty: &str, extra_types: &HashSet<String>) -> bool {
    if has_builtin_type(ty) {
        return true;
    }
    let base = element_type(ty).unwrap_or(ty);
    extra_types.contains(base)
}
