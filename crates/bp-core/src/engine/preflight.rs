//! Check host services before activating any node. Follow possible execution paths
//! and lazy pure inputs, not unrelated drafts or unused subgraph definitions.
use super::*;
use std::collections::BTreeSet;
use std::path::Path;

impl SharedRunState {
    pub(super) fn check_services(&self, entry: &str, single: bool) -> Result<(), ExecError> {
        let unavailable = |r: &crate::types::ExecutionRequirement| {
            !(self.demo && r.skip_in_demo) && !self.registry.services.contains_key(&r.capability)
        };
        let needs_recent = |node: &crate::types::NodeInstance| {
            node.type_id == "ai.agent"
                && node
                    .config
                    .get("blueprintTools")
                    .and_then(Value::as_str)
                    .is_some_and(|v| crate::agent_tools::is_recent_mode(v.trim()))
        };
        let missing_recent = !self.demo && self.recent_blueprints.is_none();
        let has_external_call = self
            .root_doc
            .nodes
            .iter()
            .any(|n| n.type_id == "flow.call-blueprint")
            || self.root_doc.subgraphs.iter().any(|sg| {
                sg.nodes
                    .iter()
                    .any(|n| n.type_id == "flow.call-blueprint")
            });
        let uses_recent = missing_recent
            && (has_external_call
                || self.root_doc.nodes.iter().any(needs_recent)
                || self
                    .root_doc
                    .subgraphs
                    .iter()
                    .any(|sg| sg.nodes.iter().any(needs_recent)));
        if !uses_recent
            && !self
                .registry
                .specs
                .values()
                .any(|s| s.execution_requirements.iter().any(unavailable))
        {
            return Ok(());
        }

        let mut missing = BTreeSet::new();
        let mut calls = Vec::new();
        let mut ext_calls: Vec<(PathBuf, String)> = Vec::new();
        let mut visited = HashSet::new();
        let mut visited_ext: HashSet<PathBuf> = HashSet::new();
        let mut scan = |graph: &CompiledDocument,
                        scope: Option<&str>,
                        base_dir: Option<&Path>,
                        start: &str,
                        single: bool,
                        allow_pins: bool,
                        calls: &mut Vec<String>,
                        ext_calls: &mut Vec<(PathBuf, String)>| {
            let mut pending = vec![start.to_owned()];
            let mut seen = HashSet::new();
            while let Some(id) = pending.pop() {
                if !seen.insert(id.clone()) {
                    continue;
                }
                let node = &graph.nodes[&id];
                let pin = if allow_pins {
                    self.pin_for(scope, node)
                } else {
                    None
                };
                if pin.is_none() {
                    if missing_recent && needs_recent(&node.node) {
                        missing.insert(format!(
                            "{} / {} (ai.agent) → 最近蓝图（请在桌面端运行）",
                            scope.unwrap_or("主图"), id
                        ));
                    }
                    for requirement in node
                        .spec
                        .execution_requirements
                        .iter()
                        .filter(|r| unavailable(r))
                    {
                        missing.insert(format!(
                            "{} / {} ({}) → {}",
                            scope.unwrap_or("主图"),
                            id,
                            node.node.type_id,
                            requirement.capability
                        ));
                    }
                    if node.spec.subgraph_role.as_deref() == Some("call") {
                        if let Some(target) =
                            node.node.config.get("subgraphId").and_then(Value::as_str)
                        {
                            calls.push(target.to_owned());
                        }
                    } else if node.node.type_id == "flow.call-blueprint" {
                        let path_wired = graph
                            .input_edges
                            .get(&ref_key(&id, "path"))
                            .is_some_and(|e| !e.is_empty());
                        if !path_wired {
                            if let Some(raw_p) = node
                                .node
                                .config
                                .get("path")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| crate::is_blueprint_path(s))
                            {
                                let candidate = if Path::new(raw_p).is_absolute() {
                                    Some(PathBuf::from(raw_p))
                                } else {
                                    base_dir.map(|d| d.join(raw_p))
                                };
                                if let Some(cand) = candidate {
                                    ext_calls.push((cand, raw_p.to_string()));
                                }
                            }
                        }
                    }
                    for input in &node.ports.inputs {
                        if input.port_type == "Exec"
                            || (allow_pins
                                && scope == self.subgraph_id.as_deref()
                                && self.replay_target_id.as_deref() == Some(id.as_str())
                                && self.replay_inputs.contains_key(&input.id))
                        {
                            continue;
                        }
                        if let Some(edges) = graph.input_edges.get(&ref_key(&id, &input.id)) {
                            for edge in edges {
                                if graph.nodes[&edge.node_id].spec.mode == NodeMode::Pure {
                                    pending.push(edge.node_id.clone());
                                }
                            }
                        }
                    }
                }
                if single {
                    continue;
                }
                for output in &node.ports.outputs {
                    if output.port_type != "Exec" {
                        continue;
                    }
                    if let Some(p) = pin {
                        if p.get("next").and_then(Value::as_str).unwrap_or("done") != output.id {
                            continue;
                        }
                    }
                    if let Some(edges) = graph.output_edges.get(&ref_key(&id, &output.id)) {
                        pending.extend(edges.iter().map(|e| e.node_id.clone()));
                    }
                }
            }
        };
        scan(
            &self.compiled,
            self.subgraph_id.as_deref(),
            self.workspace.as_deref(),
            entry,
            single,
            true,
            &mut calls,
            &mut ext_calls,
        );
        while let Some(id) = calls.pop() {
            if !visited.insert(id.clone()) {
                continue;
            }
            let sg = self
                .compiled
                .subgraphs
                .get(&id)
                .ok_or_else(|| ExecError::Runtime(format!("找不到子蓝图：{id}")))?;
            let graph = compile_document(
                &self.root_doc,
                &self.registry.specs,
                CompileOptions {
                    allow_missing_plugins: false,
                    active_subgraph: Some(sg),
                    extra_types: Some(&self.registry.custom_types),
                },
            )
            .map_err(ExecError::Runtime)?;
            let start = resolve_entry_node(&graph, true, None).map_err(ExecError::Runtime)?;
            scan(
                &graph,
                Some(&id),
                self.workspace.as_deref(),
                &start.node.id,
                false,
                true,
                &mut calls,
                &mut ext_calls,
            );
        }
        while let Some((cand_path, label_path)) = ext_calls.pop() {
            let Ok(canon) = std::fs::canonicalize(&cand_path) else {
                continue;
            };
            if !visited_ext.insert(canon.clone()) {
                continue;
            }
            let Ok(raw_src) = std::fs::read_to_string(&canon) else {
                continue;
            };
            let cleaned = raw_src.strip_prefix('\u{feff}').unwrap_or(&raw_src);
            let Ok(child_doc) =
                crate::script::compile_blueprint_script(cleaned, &self.registry.specs, false)
            else {
                continue;
            };
            let Ok(child_graph) = compile_document(
                &child_doc,
                &self.registry.specs,
                CompileOptions {
                    allow_missing_plugins: false,
                    active_subgraph: None,
                    extra_types: Some(&self.registry.custom_types),
                },
            ) else {
                continue;
            };
            let Ok(start) = resolve_entry_node(&child_graph, false, None) else {
                continue;
            };
            let child_dir = canon.parent();
            let mut child_sg_calls = Vec::new();
            let mut child_sg_visited = HashSet::new();
            scan(
                &child_graph,
                Some(&label_path),
                child_dir,
                &start.node.id,
                false,
                false,
                &mut child_sg_calls,
                &mut ext_calls,
            );
            while let Some(sg_id) = child_sg_calls.pop() {
                if !child_sg_visited.insert(sg_id.clone()) {
                    continue;
                }
                let Some(sg) = child_graph.subgraphs.get(&sg_id) else {
                    continue;
                };
                let Ok(sg_graph) = compile_document(
                    &child_doc,
                    &self.registry.specs,
                    CompileOptions {
                        allow_missing_plugins: false,
                        active_subgraph: Some(sg),
                        extra_types: Some(&self.registry.custom_types),
                    },
                ) else {
                    continue;
                };
                let Ok(sg_start) = resolve_entry_node(&sg_graph, true, None) else {
                    continue;
                };
                let scope_label = format!("{label_path} / {sg_id}");
                scan(
                    &sg_graph,
                    Some(&scope_label),
                    child_dir,
                    &sg_start.node.id,
                    false,
                    false,
                    &mut child_sg_calls,
                    &mut ext_calls,
                );
            }
        }
        if missing.is_empty() {
            Ok(())
        } else {
            Err(ExecError::Runtime(format!(
                "缺少执行能力，未启动当前蓝图：\n{}",
                missing.into_iter().collect::<Vec<_>>().join("\n")
            )))
        }
    }
}
