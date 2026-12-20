use crate::ports::{
    accepts_multiple, element_type, has_builtin_type, infer_type_bindings, is_known_type,
    resolve_ports, types_compatible,
};
use crate::types::{
    is_valid_id, ref_key, BlueprintDoc, Edge, NodeInstance, NodeMode, NodeSpec, PinRef, PluginDecl,
    PortSpec, ResolvedPorts, SubgraphDef, VariableDef,
};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct IndexedNode {
    pub node: NodeInstance,
    pub spec: NodeSpec,
    pub ports: ResolvedPorts,
    pub binding: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CompiledDocument {
    pub doc: BlueprintDoc,
    pub variables: HashMap<String, VariableDef>,
    pub subgraphs: HashMap<String, SubgraphDef>,
    pub nodes: HashMap<String, IndexedNode>,
    pub input_edges: HashMap<String, Vec<PinRef>>,
    pub output_edges: HashMap<String, Vec<PinRef>>,
    pub starts: Vec<String>,
    pub bindings: HashMap<String, String>,
    pub missing_plugins: Vec<PluginDecl>,
}

#[derive(Debug, Clone, Default)]
pub struct CompileOptions<'a> {
    pub allow_missing_plugins: bool,
    pub active_subgraph: Option<&'a SubgraphDef>,
    pub extra_types: Option<&'a HashSet<String>>,
}

pub fn find_declared_plugin<'a>(doc: &'a BlueprintDoc, type_id: &str) -> Option<&'a PluginDecl> {
    doc.plugins.iter().find(|entry| {
        entry.node_types.iter().any(|t| t == type_id)
            || entry
                .namespace
                .as_deref()
                .filter(|ns| !ns.is_empty())
                .map(|ns| type_id.starts_with(&format!("{}.", ns)))
                .unwrap_or(false)
    })
}

fn format_missing_plugin_error(type_id: &str, declared: Option<&PluginDecl>) -> String {
    let Some(decl) = declared else {
        return format!("找不到节点插件：{}", type_id);
    };
    let label = decl.name.as_deref().unwrap_or(&decl.id);
    let ver = decl
        .version
        .as_deref()
        .map(|v| format!(" v{}", v))
        .unwrap_or_default();
    let repo = decl
        .repository
        .as_deref()
        .map(|r| format!("，来源：{}", r))
        .unwrap_or_default();
    format!(
        "找不到节点插件：{}（需要扩展「{}」{}{}）",
        type_id, label, ver, repo
    )
}

pub(crate) fn build_missing_node_spec(
    node: &NodeInstance,
    edges: &[Edge],
    nodes: &[NodeInstance],
    specs: &HashMap<String, NodeSpec>,
) -> NodeSpec {
    let peer_type = |reference: &PinRef, input: bool| {
        let peer = nodes.iter().find(|node| node.id == reference.node_id)?;
        let spec = specs.get(&peer.type_id)?;
        let ports = if input { &spec.inputs } else { &spec.outputs };
        ports.iter().find(|port| port.id == reference.pin_id)
            .map(|port| port.port_type.as_str())
    };
    let placeholder_pin = |reference: &PinRef, peer: &PinRef, input: bool| {
        let is_exec = peer_type(peer, !input).map_or_else(
            || crate::ports::is_exec_pin_hint(&reference.pin_id),
            |ty| ty == "Exec",
        );
        PortSpec::multi(&reference.pin_id, &reference.pin_id, if is_exec { "Exec" } else { "Any" })
    };
    let mut in_pins = Vec::new();
    let mut out_pins = Vec::new();
    let mut seen_in = HashSet::new();
    let mut seen_out = HashSet::new();
    for edge in edges {
        if edge.to.node_id == node.id && seen_in.insert(edge.to.pin_id.as_str()) {
            in_pins.push(placeholder_pin(&edge.to, &edge.from, true));
        }
        if edge.from.node_id == node.id && seen_out.insert(edge.from.pin_id.as_str()) {
            out_pins.push(placeholder_pin(&edge.from, &edge.to, false));
        }
    }

    NodeSpec {
        id: node.type_id.clone(),
        label: node.name.clone().unwrap_or_else(|| node.type_id.clone()),
        version: node.version,
        mode: NodeMode::Action,
        dynamic_inputs: true,
        dynamic_outputs: true,
        inputs: in_pins,
        outputs: out_pins,
        missing: true,
        ..NodeSpec::default()
    }
}

pub fn compile_document(
    raw: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    options: CompileOptions<'_>,
) -> Result<CompiledDocument, String> {
    if raw.format_version != 1 {
        return Err("蓝图文件格式无效".to_string());
    }
    let mut doc = raw.clone();

    let mut subgraphs: HashMap<String, SubgraphDef> = HashMap::new();
    for sg in &doc.subgraphs {
        if !is_valid_id(&sg.id) || subgraphs.contains_key(&sg.id) || sg.name.trim().is_empty() {
            return Err("子蓝图声明无效".to_string());
        }
        subgraphs.insert(sg.id.clone(), sg.clone());
    }

    let scope_vars = options
        .active_subgraph
        .map(|s| s.variables.clone())
        .unwrap_or_else(|| doc.variables.clone());
    let scope_nodes = options
        .active_subgraph
        .map(|s| s.nodes.clone())
        .unwrap_or_else(|| doc.nodes.clone());
    let scope_edges = options
        .active_subgraph
        .map(|s| s.edges.clone())
        .unwrap_or_else(|| doc.edges.clone());

    let mut custom_types: HashSet<String> = HashSet::new();
    if let Some(extra) = options.extra_types {
        for ty in extra {
            custom_types.insert(ty.clone());
        }
    }
    for spec in specs.values() {
        if spec.missing || spec.plugin_id.is_none() {
            continue;
        }
        for p in spec.inputs.iter().chain(spec.outputs.iter()) {
            let base = element_type(&p.port_type).unwrap_or(p.port_type.as_str());
            if !base.is_empty() && !has_builtin_type(base) {
                custom_types.insert(base.to_string());
            }
        }
    }

    let mut variables: HashMap<String, VariableDef> = HashMap::new();
    let mut var_names: HashSet<String> = HashSet::new();
    for mut var in scope_vars {
        let trimmed = var.name.trim().to_string();
        let known_type = is_known_type(&var.var_type, &custom_types) && var.var_type != "Exec";
        let allow_missing = options.allow_missing_plugins && !var.var_type.trim().is_empty();
        if !is_valid_id(&var.id)
            || variables.contains_key(&var.id)
            || trimmed.is_empty()
            || !var_names.insert(trimmed.to_lowercase())
            || (!known_type && !allow_missing)
        {
            return Err(format!(
                "变量的名称、类型或默认值无效：{}",
                if trimmed.is_empty() {
                    "未命名变量"
                } else {
                    &trimmed
                }
            ));
        }
        var.name = trimmed;
        variables.insert(var.id.clone(), var);
    }

    let mut seen_node_ids = HashSet::new();
    let mut missing_specs: HashMap<String, NodeSpec> = HashMap::new();
    let mut missing_plugins: Vec<PluginDecl> = Vec::new();
    let mut seen_missing_plugin_keys = HashSet::new();
    let mut prepared: Vec<(NodeInstance, NodeSpec, Option<String>, Option<String>)> = Vec::new();

    for node in scope_nodes.iter().cloned() {
        if !is_valid_id(&node.id)
            || !seen_node_ids.insert(node.id.clone())
            || !node.x.is_finite()
            || !node.y.is_finite()
        {
            return Err("节点坐标、配置或 ID 无效".to_string());
        }
        let spec = if let Some(found) = specs.get(&node.type_id) {
            if node.version != found.version {
                return Err(format!(
                    "不支持该节点版本：{} v{}",
                    node.type_id, node.version
                ));
            }
            if !found.dynamic_inputs && !node.custom.is_empty() {
                return Err("节点自定义引脚无效".to_string());
            }
            if !found.dynamic_outputs && !node.custom_outputs.is_empty() {
                return Err("节点自定义输出引脚无效".to_string());
            }
            found.clone()
        } else {
            let declared = find_declared_plugin(&doc, &node.type_id).cloned();
            if !options.allow_missing_plugins {
                return Err(format_missing_plugin_error(
                    &node.type_id,
                    declared.as_ref(),
                ));
            }
            let placeholder = build_missing_node_spec(&node, &scope_edges, &scope_nodes, specs);
            missing_specs
                .entry(node.type_id.clone())
                .and_modify(|prev| {
                    for p in &placeholder.inputs {
                        if !prev.inputs.iter().any(|x| x.id == p.id) {
                            prev.inputs.push(p.clone());
                        }
                    }
                    for p in &placeholder.outputs {
                        if !prev.outputs.iter().any(|x| x.id == p.id) {
                            prev.outputs.push(p.clone());
                        }
                    }
                })
                .or_insert_with(|| placeholder.clone());

            let key = declared
                .as_ref()
                .map(|d| d.id.clone())
                .unwrap_or_else(|| node.type_id.clone());
            if seen_missing_plugin_keys.insert(key) {
                missing_plugins.push(declared.unwrap_or_else(|| PluginDecl {
                    id: node.type_id.clone(),
                    name: Some(node.type_id.clone()),
                    node_types: vec![node.type_id.clone()],
                    ..Default::default()
                }));
            }
            prepared.push((node, placeholder, None, None));
            continue;
        };

        let var_id = if spec.variable_access.is_some() {
            let vid = node
                .config
                .get("variableId")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            match vid {
                Some(ref id) if variables.contains_key(id) => Some(id.clone()),
                _ => return Err("变量节点引用了不存在的变量".to_string()),
            }
        } else {
            None
        };

        let sg_id = if spec.subgraph_role.as_deref() == Some("call") {
            let sid = node
                .config
                .get("subgraphId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            if let Some(ref id) = sid {
                if !subgraphs.contains_key(id) {
                    return Err(format!("找不到引用的子蓝图：{}", id));
                }
            }
            sid
        } else {
            options.active_subgraph.map(|s| s.id.clone())
        };

        prepared.push((node, spec, var_id, sg_id));
    }

    let effective_specs = if missing_specs.is_empty() {
        specs.clone()
    } else {
        let mut merged = specs.clone();
        merged.extend(missing_specs);
        merged
    };

    let nodes_for_infer: Vec<NodeInstance> = prepared.iter().map(|(n, _, _, _)| n.clone()).collect();
    let vars_for_infer: Vec<VariableDef> = variables.values().cloned().collect();
    let sgs_for_infer: Vec<SubgraphDef> = subgraphs.values().cloned().collect();
    let bindings = infer_type_bindings(
        &nodes_for_infer,
        &scope_edges,
        &vars_for_infer,
        &sgs_for_infer,
        &effective_specs,
        options.active_subgraph,
        Some(&doc),
    );

    let mut nodes: HashMap<String, IndexedNode> = HashMap::new();
    let mut starts: Vec<String> = Vec::new();
    for (node, spec, var_id, sg_id) in prepared {
        let binding = bindings.get(&node.id).cloned();
        let var_ref = var_id.as_deref().and_then(|id| variables.get(id));
        let sg_ref = sg_id
            .as_deref()
            .and_then(|id| subgraphs.get(id))
            .or(options.active_subgraph);
        let wf_doc = if options.active_subgraph.is_some() {
            None
        } else {
            Some(&doc)
        };
        let ports = resolve_ports(&node, &spec, var_ref, binding.as_deref(), sg_ref, wf_doc);

        let custom_in_ids: HashSet<&str> = node.custom.iter().map(|p| p.id.as_str()).collect();
        let custom_out_ids: HashSet<&str> =
            node.custom_outputs.iter().map(|p| p.id.as_str()).collect();
        for (side_ports, custom_ids) in [
            (&ports.inputs, &custom_in_ids),
            (&ports.outputs, &custom_out_ids),
        ] {
            let mut seen_pin_ids = HashSet::new();
            for p in side_ports {
                let allow_unknown = options.allow_missing_plugins
                    && (spec.missing
                        || spec.subgraph_role.is_some()
                        || spec.workflow_role.is_some());
                if !is_valid_id(&p.id)
                    || !seen_pin_ids.insert(p.id.as_str())
                    || (!allow_unknown && !is_known_type(&p.port_type, &custom_types))
                    || (custom_ids.contains(p.id.as_str()) && p.port_type == "Exec")
                {
                    return Err(format!("引脚声明无效：{}", node.type_id));
                }
            }
        }

        if spec.entry {
            starts.push(node.id.clone());
        }
        nodes.insert(
            node.id.clone(),
            IndexedNode {
                node,
                spec,
                ports,
                binding,
            },
        );
    }

    let mut input_edges: HashMap<String, Vec<PinRef>> = HashMap::new();
    let mut output_edges: HashMap<String, Vec<PinRef>> = HashMap::new();
    let mut seen_pairs: HashSet<(String, String)> = HashSet::new();

    for edge in &scope_edges {
        let from_idx = nodes.get(&edge.from.node_id);
        let to_idx = nodes.get(&edge.to.node_id);
        let output = from_idx.and_then(|n| n.ports.outputs.iter().find(|p| p.id == edge.from.pin_id));
        let input = to_idx.and_then(|n| n.ports.inputs.iter().find(|p| p.id == edge.to.pin_id));
        let touches_missing = from_idx.map(|n| n.spec.missing).unwrap_or(false)
            || to_idx.map(|n| n.spec.missing).unwrap_or(false);

        let incompatible = output.is_none()
            || input.is_none()
            || edge.from.node_id == edge.to.node_id
            || (!touches_missing
                && !types_compatible(&output.unwrap().port_type, &input.unwrap().port_type));

        if incompatible {
            let detail = if output.is_none() {
                format!(
                    "：找不到输出引脚 {}.{}",
                    from_idx
                        .map(|n| n.node.type_id.as_str())
                        .unwrap_or(&edge.from.node_id),
                    edge.from.pin_id
                )
            } else if input.is_none() {
                format!(
                    "：找不到输入引脚 {}.{}",
                    to_idx
                        .map(|n| n.node.type_id.as_str())
                        .unwrap_or(&edge.to.node_id),
                    edge.to.pin_id
                )
            } else if edge.from.node_id == edge.to.node_id {
                format!("：禁止节点自连（{}）", edge.from.node_id)
            } else if let (Some(out), Some(inp)) = (output, input) {
                format!(
                    "：{}.{} ({}) -> {}.{} ({})",
                    edge.from.node_id,
                    edge.from.pin_id,
                    out.port_type,
                    edge.to.node_id,
                    edge.to.pin_id,
                    inp.port_type
                )
            } else {
                String::new()
            };
            return Err(format!("蓝图包含不兼容的连线{}", detail));
        }

        let source_key = ref_key(&edge.from.node_id, &edge.from.pin_id);
        let target_key = ref_key(&edge.to.node_id, &edge.to.pin_id);
        if !seen_pairs.insert((source_key.clone(), target_key.clone())) {
            return Err("连线重复或超出引脚容量".to_string());
        }
        let incoming = input_edges.entry(target_key).or_default();
        let outgoing = output_edges.entry(source_key).or_default();
        if !touches_missing
            && ((!incoming.is_empty() && !accepts_multiple(input.unwrap(), "in"))
                || (!outgoing.is_empty() && !accepts_multiple(output.unwrap(), "out")))
        {
            return Err("连线重复或超出引脚容量".to_string());
        }
        incoming.push(edge.from.clone());
        outgoing.push(edge.to.clone());
    }

    if options.active_subgraph.is_none() {
        doc.variables = variables.values().cloned().collect();
    }

    Ok(CompiledDocument {
        doc,
        variables,
        subgraphs,
        nodes,
        input_edges,
        output_edges,
        starts,
        bindings,
        missing_plugins,
    })
}

pub fn resolve_entry_node<'a>(
    compiled: &'a CompiledDocument,
    active_subgraph: bool,
    trigger_node_id: Option<&str>,
) -> Result<&'a IndexedNode, String> {
    if active_subgraph {
        if compiled.starts.len() != 1 {
            return Err("子蓝图需要一个「子蓝图输入」入口节点".to_string());
        }
        return compiled
            .nodes
            .get(&compiled.starts[0])
            .ok_or_else(|| "找不到子蓝图入口节点".to_string());
    }

    let start_nodes: Vec<&IndexedNode> = compiled
        .starts
        .iter()
        .filter_map(|id| compiled.nodes.get(id))
        .collect();
    let manual: Vec<&IndexedNode> = start_nodes
        .iter()
        .copied()
        .filter(|n| !n.spec.trigger)
        .collect();
    if manual.len() > 1 {
        return Err("运行只能包含一个「开始」节点".to_string());
    }
    if start_nodes.is_empty() {
        return Err("运行需要一个「开始」或触发器入口节点".to_string());
    }
    if let Some(tid) = trigger_node_id {
        return start_nodes
            .into_iter()
            .find(|n| n.node.id == tid)
            .ok_or_else(|| format!("找不到指定的触发入口节点：{}", tid));
    }
    Ok(manual.first().copied().unwrap_or(start_nodes[0]))
}
