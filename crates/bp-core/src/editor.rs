use crate::compiler::build_missing_node_spec;
use crate::layout::{auto_layout_with_sizes, LayoutOptions, NodeSize};
use crate::ports::{
    accepts_multiple, infer_type_bindings, is_array_type, is_concrete_type, is_core_exec_pin,
    is_generic_type, resolve_ports, types_compatible,
};
use crate::types::{
    BlueprintDoc, Edge, NodeInstance, NodeSpec, PinRef, PortSpec, ResolvedPorts, SubgraphDef,
    VariableDef,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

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
        EditorPorts {
            audit_depends_on_files: audit.values().any(|a| a.depends_on_files),
            audit_summary: crate::audit::summarize(self.nodes, &audit),
            audit,
            nodes,
            invalid_edges,
            boundary_types,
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
