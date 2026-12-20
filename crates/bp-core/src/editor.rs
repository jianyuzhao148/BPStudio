use crate::compiler::build_missing_node_spec;
use crate::layout::{auto_layout_with_sizes, LayoutOptions, NodeSize};
use crate::ports::{
    accepts_multiple, infer_type_bindings, is_array_type, is_concrete_type, is_core_exec_pin,
    is_generic_type, resolve_ports, types_compatible,
};
use crate::types::{
    BlueprintDoc, Edge, NodeInstance, NodeMode, NodeSpec, PinRef, PortSpec, ResolvedPorts,
    SubgraphDef, VariableDef,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorPin {
    id: String,
    label: String,
    default_label: String,
    #[serde(rename = "type")]
    port_type: String,
    multiple: bool,
    array: bool,
    generic: bool,
    core_exec: bool,
}

#[derive(Serialize)]
pub struct EditorNodePorts {
    #[serde(rename = "in")]
    inputs: Vec<EditorPin>,
    #[serde(rename = "out")]
    outputs: Vec<EditorPin>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorPorts {
    audit_depends_on_files: bool,
    audit_summary: crate::audit::Summary,
    audit: HashMap<String, crate::audit::Audit>,
    nodes: HashMap<String, EditorNodePorts>,
    invalid_edges: Vec<usize>,
    boundary_types: Vec<String>,
    blocked_subgraph_targets: HashMap<String, String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollapseSubgraphResult {
    pub doc: BlueprintDoc,
    pub subgraph_id: String,
    pub subgraph_name: String,
    pub call_node_id: String,
}

#[derive(Deserialize)]
pub struct ConnectionChange {
    pub before: Option<usize>,
    pub edge: Edge,
}

#[derive(Serialize)]
pub struct ConnectionPlan {
    edges: Vec<Edge>,
    changed: bool,
    replaced: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompatiblePin<'a> {
    type_id: &'a str,
    pin_id: &'a str,
}

/// Resolves a working graph even when edits leave it temporarily unfit to execute.
pub struct EditorGraph<'a> {
    doc: &'a BlueprintDoc,
    active: Option<&'a SubgraphDef>,
    specs: &'a HashMap<String, NodeSpec>,
    nodes: &'a [NodeInstance],
    edges: &'a [Edge],
    variables: &'a [VariableDef],
    missing: HashMap<&'a str, NodeSpec>,
}

impl<'a> EditorGraph<'a> {
    pub fn new(
        doc: &'a BlueprintDoc,
        subgraph_id: Option<&str>,
        specs: &'a HashMap<String, NodeSpec>,
    ) -> Result<Self, String> {
        let active = subgraph_id
            .map(|id| {
                doc.subgraphs
                    .iter()
                    .find(|sg| sg.id == id)
                    .ok_or_else(|| format!("找不到引用的子蓝图：{id}"))
            })
            .transpose()?;
        let (nodes, edges, variables) = match active {
            Some(sg) => (&sg.nodes[..], &sg.edges[..], &sg.variables[..]),
            None => (&doc.nodes[..], &doc.edges[..], &doc.variables[..]),
        };
        let missing = nodes
            .iter()
            .filter(|node| !specs.contains_key(&node.type_id))
            .map(|node| {
                (
                    node.id.as_str(),
                    build_missing_node_spec(node, edges, nodes, specs),
                )
            })
            .collect();
        Ok(Self {
            doc,
            active,
            specs,
            nodes,
            edges,
            variables,
            missing,
        })
    }

    fn bindings(&self, edges: &[Edge]) -> HashMap<String, String> {
        infer_type_bindings(
            self.nodes,
            edges,
            self.variables,
            &self.doc.subgraphs,
            self.specs,
            self.active,
            Some(self.doc),
        )
    }

    fn resolve(&self, node: &NodeInstance, binding: Option<&str>) -> ResolvedPorts {
        let spec = self
            .specs
            .get(&node.type_id)
            .unwrap_or_else(|| &self.missing[node.id.as_str()]);
        let variable = node
            .config
            .get("variableId")
            .and_then(|id| id.as_str())
            .and_then(|id| self.variables.iter().find(|var| var.id == id));
        let target = if spec.subgraph_role.as_deref() == Some("call") {
            node.config
                .get("subgraphId")
                .and_then(|id| id.as_str())
                .and_then(|id| self.doc.subgraphs.iter().find(|sg| sg.id == id))
        } else {
            self.active
        };
        resolve_ports(
            node,
            spec,
            variable,
            binding,
            target,
            self.active.is_none().then_some(self.doc),
        )
    }

    fn resolve_all(&self, bindings: &HashMap<String, String>) -> HashMap<&str, ResolvedPorts> {
        self.nodes
            .iter()
            .map(|node| {
                (
                    node.id.as_str(),
                    self.resolve(node, bindings.get(&node.id).map(String::as_str)),
                )
            })
            .collect()
    }

    pub fn ports(&self) -> EditorPorts {
        self.ports_at(None)
    }

    pub fn ports_at(&self, dir: Option<&std::path::Path>) -> EditorPorts {
        self.ports_for_view(dir, None, None)
    }

    /// A replayed external run has its own workspace, even in the parent tab.
    pub fn ports_for_view(
        &self,
        tab_dir: Option<&std::path::Path>,
        tab_file: Option<&std::path::Path>,
        snapshot_file: Option<&std::path::Path>,
    ) -> EditorPorts {
        let (dir, file) = match snapshot_file {
            Some(p) if p.is_absolute() && crate::is_blueprint_path(p) => (p.parent(), Some(p)),
            Some(_) => (None, None),
            None => (tab_dir, tab_file),
        };
        let bindings = self.bindings(self.edges);
        let resolved = self.resolve_all(&bindings);
        let mut invalid_edges = Vec::new();
        let mut boundary_types = Vec::with_capacity(self.edges.len());
        for (index, edge) in self.edges.iter().enumerate() {
            let output = pin(&resolved, &edge.from, "out");
            let input = pin(&resolved, &edge.to, "in");
            if !compatible(output, input) {
                invalid_edges.push(index);
            }
            let types = [output, input]
                .into_iter()
                .flatten()
                .map(|port| port.port_type.as_str());
            boundary_types.push(
                types
                    .clone()
                    .find(|ty| is_concrete_type(ty))
                    .or_else(|| {
                        types
                            .into_iter()
                            .find(|ty| !matches!(*ty, "Exec" | "T" | "T[]" | ""))
                    })
                    .unwrap_or("Any")
                    .to_owned(),
            );
        }
        let nodes = self
            .nodes
            .iter()
            .map(|node| {
                let ports = &resolved[node.id.as_str()];
                let defaults = if node.pin_labels.is_some() {
                    let mut base = node.clone();
                    base.pin_labels = None;
                    Some(self.resolve(&base, bindings.get(&node.id).map(String::as_str)))
                } else {
                    None
                };
                let defaults = defaults.as_ref().unwrap_or(ports);
                (
                    node.id.clone(),
                    EditorNodePorts {
                        inputs: editor_pins(&ports.inputs, &defaults.inputs, "in"),
                        outputs: editor_pins(&ports.outputs, &defaults.outputs, "out"),
                    },
                )
            })
            .collect();
        let audit = crate::audit::analyze_with_source(self.doc, self.nodes, self.specs, dir, file);
        let blocked_subgraph_targets = crate::subgraphs::blocked_call_targets(
            self.doc,
            self.active.map(|sg| sg.id.as_str()),
            self.specs,
        );
        EditorPorts {
            audit_depends_on_files: audit.values().any(|a| a.depends_on_files),
            audit_summary: crate::audit::summarize(self.nodes, &audit),
            audit,
            nodes,
            invalid_edges,
            boundary_types,
            blocked_subgraph_targets,
        }
    }

    pub fn compatible_pins(
        &self,
        origin: &PinRef,
        side: &str,
    ) -> Result<Vec<CompatiblePin<'_>>, String> {
        if !matches!(side, "in" | "out") {
            return Err("引脚方向无效".into());
        }
        let ports = self.resolve_all(&self.bindings(self.edges));
        let source = pin(&ports, origin, side).ok_or("找不到引脚")?;
        let mut choices = Vec::new();
        for (id, spec) in self.specs {
            if spec.hidden
                || spec.variable_access.is_some()
                || (self.active.is_some() && spec.entry)
            {
                continue;
            }
            let candidates = if side == "out" {
                &spec.inputs
            } else {
                &spec.outputs
            };
            for candidate in candidates {
                let (output, input) = if side == "out" {
                    (source, candidate)
                } else {
                    (candidate, source)
                };
                if types_compatible(&output.port_type, &input.port_type) {
                    choices.push(CompatiblePin {
                        type_id: id,
                        pin_id: &candidate.id,
                    });
                }
            }
        }
        Ok(choices)
    }

    pub fn plan_connections(
        &self,
        changes: Vec<ConnectionChange>,
    ) -> Result<ConnectionPlan, String> {
        let mut moved = HashSet::new();
        for change in &changes {
            if let Some(index) = change.before {
                if index >= self.edges.len() || !moved.insert(index) {
                    return Err("待改接的连线已改变".into());
                }
            }
        }
        let mut edges: Vec<_> = self
            .edges
            .iter()
            .cloned()
            .enumerate()
            .filter(|(index, _)| !moved.contains(index))
            .map(|(index, edge)| (index, edge, false))
            .collect();
        let raw = self.resolve_all(&HashMap::new());
        let incompatible = "类型不兼容，请连接相同类型的引脚";
        let mut replaced = 0;
        for (offset, change) in changes.into_iter().enumerate() {
            let edge = change.edge;
            if edge.from.node_id == edge.to.node_id {
                return Err("请选择另一个节点的引脚".into());
            }
            let output = pin(&raw, &edge.from, "out").ok_or(incompatible)?;
            let input = pin(&raw, &edge.to, "in").ok_or(incompatible)?;
            if edges.iter().any(|(_, existing, _)| existing == &edge) {
                continue;
            }
            let conflicts = |existing: &Edge| {
                (!accepts_multiple(input, "in") && existing.to == edge.to)
                    || (!accepts_multiple(output, "out") && existing.from == edge.from)
            };
            if edges
                .iter()
                .any(|(_, existing, added)| *added && conflicts(existing))
            {
                return Err("目标是单线引脚，无法同时移动这些连线".into());
            }
            let previous_count = edges.len();
            edges.retain(|(_, existing, _)| !conflicts(existing));
            replaced += previous_count - edges.len();
            let candidate: Vec<_> = edges.iter().map(|(_, edge, _)| edge.clone()).collect();
            let resolved = self.resolve_all(&self.bindings(&candidate));
            if !compatible(
                pin(&resolved, &edge.from, "out"),
                pin(&resolved, &edge.to, "in"),
            ) {
                return Err(incompatible.into());
            }
            edges.push((
                change.before.unwrap_or(self.edges.len() + offset),
                edge,
                true,
            ));
        }
        edges.sort_by_key(|(index, _, _)| *index);
        let edges: Vec<_> = edges.into_iter().map(|(_, edge, _)| edge).collect();
        let resolved = self.resolve_all(&self.bindings(&edges));
        if edges.iter().any(|edge| {
            !compatible(
                pin(&resolved, &edge.from, "out"),
                pin(&resolved, &edge.to, "in"),
            )
        }) {
            return Err("连线后泛型引脚类型冲突".into());
        }
        Ok(ConnectionPlan {
            changed: edges != self.edges,
            edges,
            replaced,
        })
    }

    pub fn layout(
        &self,
        selected: &HashSet<String>,
        sizes: &HashMap<String, NodeSize>,
    ) -> HashMap<String, (f64, f64)> {
        auto_layout_with_sizes(
            self.nodes,
            self.edges,
            self.specs,
            Some(selected),
            LayoutOptions::default(),
            sizes,
        )
    }

    /// Collapses a selected subset of nodes in the active graph into a reusable
    /// subgraph definition, replacing the selection with a single `flow.subgraph` call node.
    pub fn collapse_subgraph(
        &self,
        selected_ids: &HashSet<String>,
        preferred_name: Option<&str>,
    ) -> Result<CollapseSubgraphResult, String> {
        let selected_nodes: Vec<&NodeInstance> = self
            .nodes
            .iter()
            .filter(|n| selected_ids.contains(&n.id))
            .collect();
        if selected_nodes.is_empty() {
            return Err("请先框选或选中至少 1 个节点".into());
        }

        for node in &selected_nodes {
            let spec = self
                .specs
                .get(&node.type_id)
                .ok_or_else(|| format!("无法折叠缺失扩展节点：{}", node.type_id))?;
            if spec.entry
                || matches!(spec.subgraph_role.as_deref(), Some("input" | "output"))
            {
                return Err(format!(
                    "不能将「{}」入口/出口节点折叠进子蓝图",
                    spec.label
                ));
            }
            if spec.variable_access.is_some() {
                return Err(format!(
                    "选区包含变量节点「{}」，请改用数据连线传入后再折叠",
                    spec.label
                ));
            }
        }

        let bindings = self.bindings(self.edges);
        let resolved = self.resolve_all(&bindings);
        let mut boundary_types = Vec::with_capacity(self.edges.len());
        for edge in self.edges {
            let output = pin(&resolved, &edge.from, "out");
            let input = pin(&resolved, &edge.to, "in");
            let types = [output, input]
                .into_iter()
                .flatten()
                .map(|p| p.port_type.as_str());
            boundary_types.push(
                types
                    .clone()
                    .find(|ty| is_concrete_type(ty))
                    .or_else(|| {
                        types
                            .into_iter()
                            .find(|ty| !matches!(*ty, "Exec" | "T" | "T[]" | ""))
                    })
                    .unwrap_or("Any")
                    .to_owned(),
            );
        }

        let mut internal_edges: Vec<Edge> = Vec::new();
        let mut external_edges: Vec<Edge> = Vec::new();
        let mut incoming_exec: Vec<&Edge> = Vec::new();
        let mut outgoing_exec: Vec<&Edge> = Vec::new();
        let mut incoming_data: Vec<(&Edge, Option<&PortSpec>, Option<&PortSpec>, String)> =
            Vec::new();
        let mut outgoing_data: Vec<(&Edge, Option<&PortSpec>, Option<&PortSpec>, String)> =
            Vec::new();

        for (index, edge) in self.edges.iter().enumerate() {
            let from_in = selected_ids.contains(&edge.from.node_id);
            let to_in = selected_ids.contains(&edge.to.node_id);
            if from_in && to_in {
                internal_edges.push(edge.clone());
                continue;
            }
            if !from_in && !to_in {
                external_edges.push(edge.clone());
                continue;
            }
            let out_port = pin(&resolved, &edge.from, "out");
            let in_port = pin(&resolved, &edge.to, "in");
            let is_exec = out_port.is_some_and(|p| p.port_type == "Exec")
                || in_port.is_some_and(|p| p.port_type == "Exec");
            if !from_in && to_in {
                if is_exec {
                    incoming_exec.push(edge);
                } else {
                    incoming_data.push((edge, out_port, in_port, boundary_types[index].clone()));
                }
            } else if is_exec {
                outgoing_exec.push(edge);
            } else {
                outgoing_data.push((edge, out_port, in_port, boundary_types[index].clone()));
            }
        }

        // Validate single incoming Exec target.
        let mut exec_targets: Vec<PinRef> = Vec::new();
        let mut seen_exec_targets: HashSet<(String, String)> = HashSet::new();
        for edge in &incoming_exec {
            let key = (edge.to.node_id.clone(), edge.to.pin_id.clone());
            if seen_exec_targets.insert(key) {
                exec_targets.push(edge.to.clone());
            }
        }
        if exec_targets.len() > 1 {
            return Err("选区存在多个外部执行入口，请只包含单入口的执行片段".into());
        }

        // Separate failed Exec exits from normal Exec exits.
        let outgoing_failed_exec: Vec<&Edge> = outgoing_exec
            .iter()
            .copied()
            .filter(|e| e.from.pin_id == "failed")
            .collect();
        let outgoing_normal_exec: Vec<&Edge> = outgoing_exec
            .iter()
            .copied()
            .filter(|e| e.from.pin_id != "failed")
            .collect();
        let failed_source_nodes: HashSet<&str> = outgoing_failed_exec
            .iter()
            .map(|e| e.from.node_id.as_str())
            .collect();

        let outgoing_exec_sources: HashSet<(&str, &str)> = outgoing_normal_exec
            .iter()
            .map(|e| (e.from.node_id.as_str(), e.from.pin_id.as_str()))
            .collect();
        let outgoing_exec_targets: HashSet<(&str, &str)> = outgoing_normal_exec
            .iter()
            .map(|e| (e.to.node_id.as_str(), e.to.pin_id.as_str()))
            .collect();
        if outgoing_exec_sources.len() > 1 && outgoing_exec_targets.len() > 1 {
            return Err(
                "选区存在流向不同外部节点的多个执行出口（如不同分支），请连同分支处理一起选中"
                    .into(),
            );
        }

        let orig_min_x = selected_nodes
            .iter()
            .map(|n| n.x)
            .fold(f64::INFINITY, f64::min);
        let orig_min_y = selected_nodes
            .iter()
            .map(|n| n.y)
            .fold(f64::INFINITY, f64::min);
        let orig_max_x = selected_nodes
            .iter()
            .map(|n| n.x)
            .fold(f64::NEG_INFINITY, f64::max);
        let orig_max_y = selected_nodes
            .iter()
            .map(|n| n.y)
            .fold(f64::NEG_INFINITY, f64::max);

        // Determine optional default name from enclosing comment box.
        let mut name_hint = preferred_name.unwrap_or("").trim().to_string();
        if name_hint.is_empty() {
            let comments = match self.active {
                Some(sg) => &sg.comments[..],
                None => &self.doc.comments[..],
            };
            for c in comments {
                let Some(cx) = c.get("x").and_then(Value::as_f64) else {
                    continue;
                };
                let Some(cy) = c.get("y").and_then(Value::as_f64) else {
                    continue;
                };
                let Some(cw) = c.get("width").and_then(Value::as_f64) else {
                    continue;
                };
                let Some(ch) = c.get("height").and_then(Value::as_f64) else {
                    continue;
                };
                if orig_min_x >= cx - 16.0
                    && orig_min_y >= cy - 16.0
                    && orig_max_x <= cx + cw + 16.0
                    && orig_max_y <= cy + ch + 16.0
                {
                    if let Some(title) = c.get("title").and_then(Value::as_str) {
                        let clean = title.trim();
                        if !clean.is_empty() {
                            name_hint = clean.to_string();
                            break;
                        }
                    }
                }
            }
        }

        let sg_id = gen_editor_id("sg");
        let sg_name = next_subgraph_name(self.doc, &name_hint);
        let sg_in_id = gen_editor_id("sg-in");
        let sg_out_id = gen_editor_id("sg-out");
        let call_id = gen_editor_id("call");

        // Deduplicate incoming data pins by external source (from.node_id, from.pin_id).
        let mut used_in_ids: HashSet<String> = ["in", "done", "failed", "error"]
            .into_iter()
            .map(String::from)
            .collect();
        let mut used_in_labels: HashSet<String> = HashSet::new();
        let mut incoming_by_source: HashMap<(String, String), String> = HashMap::new();
        let mut sg_inputs: Vec<PortSpec> = Vec::new();
        let mut outer_new_edges: Vec<Edge> = Vec::new();
        let mut inner_new_edges: Vec<Edge> = Vec::new();

        for (edge, out_port, in_port, port_type) in incoming_data {
            let src_key = (edge.from.node_id.clone(), edge.from.pin_id.clone());
            let pin_id = if let Some(existing_id) = incoming_by_source.get(&src_key) {
                existing_id.clone()
            } else {
                let id = pick_unique_pin_id(&mut used_in_ids, "in");
                let candidate = in_port
                    .map(|p| p.label.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        out_port
                            .map(|p| p.label.as_str())
                            .filter(|s| !s.trim().is_empty())
                    })
                    .unwrap_or("");
                let label = pick_unique_label(&mut used_in_labels, candidate, "输入");
                sg_inputs.push(PortSpec {
                    id: id.clone(),
                    label,
                    port_type,
                    multiple: None,
                });
                incoming_by_source.insert(src_key, id.clone());
                outer_new_edges.push(Edge {
                    from: edge.from.clone(),
                    to: PinRef {
                        node_id: call_id.clone(),
                        pin_id: id.clone(),
                    },
                });
                id
            };
            inner_new_edges.push(Edge {
                from: PinRef {
                    node_id: sg_in_id.clone(),
                    pin_id,
                },
                to: edge.to.clone(),
            });
        }

        // Deduplicate outgoing data pins by internal source (from.node_id, from.pin_id).
        let mut used_out_ids: HashSet<String> = ["in", "done", "failed", "error"]
            .into_iter()
            .map(String::from)
            .collect();
        let mut used_out_labels: HashSet<String> = HashSet::new();
        let mut outgoing_by_source: HashMap<(String, String), String> = HashMap::new();
        let mut sg_outputs: Vec<PortSpec> = Vec::new();

        for (edge, out_port, in_port, port_type) in outgoing_data {
            if edge.from.pin_id == "error"
                && failed_source_nodes.contains(edge.from.node_id.as_str())
            {
                outer_new_edges.push(Edge {
                    from: PinRef {
                        node_id: call_id.clone(),
                        pin_id: "error".into(),
                    },
                    to: edge.to.clone(),
                });
                continue;
            }
            let src_key = (edge.from.node_id.clone(), edge.from.pin_id.clone());
            let pin_id = if let Some(existing_id) = outgoing_by_source.get(&src_key) {
                existing_id.clone()
            } else {
                let id = pick_unique_pin_id(&mut used_out_ids, "out");
                let candidate = out_port
                    .map(|p| p.label.as_str())
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        in_port
                            .map(|p| p.label.as_str())
                            .filter(|s| !s.trim().is_empty())
                    })
                    .unwrap_or("");
                let label = pick_unique_label(&mut used_out_labels, candidate, "输出");
                sg_outputs.push(PortSpec {
                    id: id.clone(),
                    label,
                    port_type,
                    multiple: None,
                });
                outgoing_by_source.insert(src_key, id.clone());
                inner_new_edges.push(Edge {
                    from: edge.from.clone(),
                    to: PinRef {
                        node_id: sg_out_id.clone(),
                        pin_id: id.clone(),
                    },
                });
                id
            };
            outer_new_edges.push(Edge {
                from: PinRef {
                    node_id: call_id.clone(),
                    pin_id,
                },
                to: edge.to.clone(),
            });
        }

        // Wire Exec boundaries.
        let mut seen_outer_exec: HashSet<(String, String)> = HashSet::new();
        for edge in &incoming_exec {
            if seen_outer_exec.insert((edge.from.node_id.clone(), edge.from.pin_id.clone())) {
                outer_new_edges.push(Edge {
                    from: edge.from.clone(),
                    to: PinRef {
                        node_id: call_id.clone(),
                        pin_id: "in".into(),
                    },
                });
            }
        }
        let mut seen_outer_done: HashSet<(String, String)> = HashSet::new();
        for edge in &outgoing_normal_exec {
            if seen_outer_done.insert((edge.to.node_id.clone(), edge.to.pin_id.clone())) {
                outer_new_edges.push(Edge {
                    from: PinRef {
                        node_id: call_id.clone(),
                        pin_id: "done".into(),
                    },
                    to: edge.to.clone(),
                });
            }
        }
        let mut seen_outer_failed: HashSet<(String, String)> = HashSet::new();
        for edge in &outgoing_failed_exec {
            if seen_outer_failed.insert((edge.to.node_id.clone(), edge.to.pin_id.clone())) {
                outer_new_edges.push(Edge {
                    from: PinRef {
                        node_id: call_id.clone(),
                        pin_id: "failed".into(),
                    },
                    to: edge.to.clone(),
                });
            }
        }

        if exec_targets.len() == 1 {
            inner_new_edges.push(Edge {
                from: PinRef {
                    node_id: sg_in_id.clone(),
                    pin_id: "done".into(),
                },
                to: exec_targets[0].clone(),
            });
        }

        let mut seen_inner_out_exec: HashSet<(String, String)> = HashSet::new();
        for edge in &outgoing_normal_exec {
            if seen_inner_out_exec.insert((edge.from.node_id.clone(), edge.from.pin_id.clone())) {
                inner_new_edges.push(Edge {
                    from: edge.from.clone(),
                    to: PinRef {
                        node_id: sg_out_id.clone(),
                        pin_id: "in".into(),
                    },
                });
            }
        }

        // Auto-bridge internal Exec if selection had no incoming or outgoing Exec edges.
        let action_nodes: Vec<&NodeInstance> = selected_nodes
            .iter()
            .copied()
            .filter(|n| {
                self.specs
                    .get(&n.type_id)
                    .is_some_and(|spec| spec.mode != NodeMode::Pure)
            })
            .collect();
        if exec_targets.is_empty() {
            let has_internal_in_exec: HashSet<&str> = internal_edges
                .iter()
                .filter(|e| {
                    pin(&resolved, &e.to, "in").is_some_and(|p| p.port_type == "Exec")
                })
                .map(|e| e.to.node_id.as_str())
                .collect();
            let head_actions: Vec<&NodeInstance> = action_nodes
                .iter()
                .copied()
                .filter(|n| {
                    !has_internal_in_exec.contains(n.id.as_str())
                        && pin(
                            &resolved,
                            &PinRef {
                                node_id: n.id.clone(),
                                pin_id: "in".into(),
                            },
                            "in",
                        )
                        .is_some_and(|p| p.port_type == "Exec")
                })
                .collect();
            if head_actions.len() == 1 {
                inner_new_edges.push(Edge {
                    from: PinRef {
                        node_id: sg_in_id.clone(),
                        pin_id: "done".into(),
                    },
                    to: PinRef {
                        node_id: head_actions[0].id.clone(),
                        pin_id: "in".into(),
                    },
                });
            } else if action_nodes.is_empty() {
                inner_new_edges.push(Edge {
                    from: PinRef {
                        node_id: sg_in_id.clone(),
                        pin_id: "done".into(),
                    },
                    to: PinRef {
                        node_id: sg_out_id.clone(),
                        pin_id: "in".into(),
                    },
                });
            }
        }
        if seen_inner_out_exec.is_empty() && !action_nodes.is_empty() {
            let has_internal_out_exec: HashSet<&str> = internal_edges
                .iter()
                .filter(|e| {
                    pin(&resolved, &e.from, "out").is_some_and(|p| p.port_type == "Exec")
                })
                .map(|e| e.from.node_id.as_str())
                .collect();
            let tail_actions: Vec<&NodeInstance> = action_nodes
                .iter()
                .copied()
                .filter(|n| {
                    !has_internal_out_exec.contains(n.id.as_str())
                        && pin(
                            &resolved,
                            &PinRef {
                                node_id: n.id.clone(),
                                pin_id: "done".into(),
                            },
                            "out",
                        )
                        .is_some_and(|p| p.port_type == "Exec")
                })
                .collect();
            for tail in &tail_actions {
                inner_new_edges.push(Edge {
                    from: PinRef {
                        node_id: tail.id.clone(),
                        pin_id: "done".into(),
                    },
                    to: PinRef {
                        node_id: sg_out_id.clone(),
                        pin_id: "in".into(),
                    },
                });
            }
            if tail_actions.is_empty()
                && !inner_new_edges
                    .iter()
                    .any(|e| e.to.node_id == sg_out_id && e.to.pin_id == "in")
            {
                inner_new_edges.push(Edge {
                    from: PinRef {
                        node_id: sg_in_id.clone(),
                        pin_id: "done".into(),
                    },
                    to: PinRef {
                        node_id: sg_out_id.clone(),
                        pin_id: "in".into(),
                    },
                });
            }
        }

        // Normalize node coordinates inside the new subgraph.
        let shifted_nodes: Vec<NodeInstance> = selected_nodes
            .iter()
            .map(|n| {
                let mut cloned = (*n).clone();
                cloned.x = snap10(n.x - orig_min_x + 280.0);
                cloned.y = snap10(n.y - orig_min_y + 60.0);
                cloned
            })
            .collect();
        let inner_max_x = shifted_nodes
            .iter()
            .map(|n| n.x)
            .fold(f64::NEG_INFINITY, f64::max);
        let inner_min_y = shifted_nodes
            .iter()
            .map(|n| n.y)
            .fold(f64::INFINITY, f64::min);
        let inner_max_y = shifted_nodes
            .iter()
            .map(|n| n.y)
            .fold(f64::NEG_INFINITY, f64::max);
        let mid_y = snap10((inner_min_y + inner_max_y) / 2.0);

        let mut sg_nodes = Vec::with_capacity(shifted_nodes.len() + 2);
        sg_nodes.push(NodeInstance {
            id: sg_in_id,
            type_id: "subgraph.input".into(),
            version: 1,
            x: 40.0,
            y: mid_y,
            name: None,
            breakpoint: None,
            config: Map::new(),
            custom: Vec::new(),
            custom_outputs: Vec::new(),
            pin_labels: None,
            extra: Map::new(),
        });
        sg_nodes.extend(shifted_nodes);
        sg_nodes.push(NodeInstance {
            id: sg_out_id,
            type_id: "subgraph.output".into(),
            version: 1,
            x: snap10(inner_max_x + 280.0),
            y: mid_y,
            name: None,
            breakpoint: None,
            config: Map::new(),
            custom: Vec::new(),
            custom_outputs: Vec::new(),
            pin_labels: None,
            extra: Map::new(),
        });

        let mut sg_edges = internal_edges;
        sg_edges.extend(inner_new_edges);

        let sg = SubgraphDef {
            id: sg_id.clone(),
            name: sg_name.clone(),
            description: None,
            inputs: sg_inputs,
            outputs: sg_outputs,
            nodes: sg_nodes,
            edges: sg_edges,
            variables: Vec::new(),
            comments: Vec::new(),
        };

        let mut call_config = Map::new();
        call_config.insert("subgraphId".into(), Value::String(sg_id.clone()));
        let call_node = NodeInstance {
            id: call_id.clone(),
            type_id: "flow.subgraph".into(),
            version: 1,
            x: snap10((orig_min_x + orig_max_x) / 2.0),
            y: snap10((orig_min_y + orig_max_y) / 2.0),
            name: Some(sg_name.clone()),
            breakpoint: None,
            config: call_config,
            custom: Vec::new(),
            custom_outputs: Vec::new(),
            pin_labels: None,
            extra: Map::new(),
        };

        let mut next_doc = self.doc.clone();
        let active_id = self.active.map(|sg| sg.id.clone());
        let mut next_edges = external_edges;
        next_edges.extend(outer_new_edges);

        if let Some(active_sg_id) = active_id {
            let scope = next_doc
                .subgraphs
                .iter_mut()
                .find(|s| s.id == active_sg_id)
                .ok_or_else(|| format!("找不到引用的子蓝图：{active_sg_id}"))?;
            scope.nodes.retain(|n| !selected_ids.contains(&n.id));
            scope.nodes.push(call_node);
            scope.edges = next_edges;
        } else {
            next_doc.nodes.retain(|n| !selected_ids.contains(&n.id));
            next_doc.nodes.push(call_node);
            next_doc.edges = next_edges;
        }
        next_doc.subgraphs.push(sg);

        Ok(CollapseSubgraphResult {
            doc: next_doc,
            subgraph_id: sg_id,
            subgraph_name: sg_name,
            call_node_id: call_id,
        })
    }
}

fn editor_pins(ports: &[PortSpec], defaults: &[PortSpec], side: &str) -> Vec<EditorPin> {
    ports
        .iter()
        .zip(defaults)
        .map(|(port, default)| EditorPin {
            id: port.id.clone(),
            label: port.label.clone(),
            default_label: default.label.clone(),
            port_type: port.port_type.clone(),
            multiple: accepts_multiple(port, side),
            array: is_array_type(&port.port_type),
            generic: is_generic_type(&port.port_type),
            core_exec: port.port_type == "Exec" && is_core_exec_pin(&port.id),
        })
        .collect()
}

fn pin<'a>(
    ports: &'a HashMap<&str, ResolvedPorts>,
    reference: &PinRef,
    side: &str,
) -> Option<&'a PortSpec> {
    let node = ports.get(reference.node_id.as_str())?;
    let pins = if side == "in" {
        &node.inputs
    } else {
        &node.outputs
    };
    pins.iter().find(|port| port.id == reference.pin_id)
}

fn compatible(output: Option<&PortSpec>, input: Option<&PortSpec>) -> bool {
    output
        .zip(input)
        .is_some_and(|(output, input)| types_compatible(&output.port_type, &input.port_type))
}

fn snap10(v: f64) -> f64 {
    (v / 10.0).round() * 10.0
}

fn gen_editor_id(prefix: &str) -> String {
    let raw = Uuid::new_v4().simple().to_string();
    format!("{}-{}", prefix, &raw[..8])
}

fn next_subgraph_name(doc: &BlueprintDoc, preferred: &str) -> String {
    let existing: HashSet<String> = doc
        .subgraphs
        .iter()
        .map(|sg| sg.name.trim().to_lowercase())
        .collect();
    let clean = preferred.trim();
    if !clean.is_empty() && !existing.contains(&clean.to_lowercase()) {
        return clean.to_string();
    }
    let base = if clean.is_empty() { "子蓝图" } else { clean };
    let mut index = 1usize;
    loop {
        let cand = format!("{base} {index}");
        if !existing.contains(&cand.to_lowercase()) {
            return cand;
        }
        index += 1;
    }
}

fn pick_unique_pin_id(used_ids: &mut HashSet<String>, prefix: &str) -> String {
    let mut n = 1usize;
    loop {
        let id = format!("{prefix}_{n}");
        if used_ids.insert(id.clone()) {
            return id;
        }
        n += 1;
    }
}

fn pick_unique_label(used_labels: &mut HashSet<String>, candidate: &str, fallback: &str) -> String {
    let base = candidate.trim();
    let base = if base.is_empty() { fallback } else { base };
    if used_labels.insert(base.to_string()) {
        return base.to_string();
    }
    let mut n = 2usize;
    loop {
        let next = format!("{base} {n}");
        if used_labels.insert(next.clone()) {
            return next;
        }
        n += 1;
    }
}
