//! Check host services before activating any node. Follow possible execution paths
//! and lazy pure inputs, not unrelated drafts or unused subgraph definitions.
use super::*;
use std::collections::BTreeSet;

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
        let uses_recent = missing_recent
            && (self.root_doc.nodes.iter().any(needs_recent)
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
        let mut visited = HashSet::new();
        let mut scan = |graph: &CompiledDocument,
                        scope: Option<&str>,
                        start: &str,
                        single: bool,
                        calls: &mut Vec<String>| {
            let mut pending = vec![start.to_owned()];
            let mut seen = HashSet::new();
            while let Some(id) = pending.pop() {
                if !seen.insert(id.clone()) {
                    continue;
                }
                let node = &graph.nodes[&id];
                let pin = self.pin_for(scope, node);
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
                    }
                    for input in &node.ports.inputs {
                        if input.port_type == "Exec"
                            || (scope == self.subgraph_id.as_deref()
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
            entry,
            single,
            &mut calls,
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
            scan(&graph, Some(&id), &start.node.id, false, &mut calls);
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
