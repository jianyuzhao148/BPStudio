//! Follow the selected execution paths and lazy data inputs before starting any
//! node. Only calls in the same document share pins, replay and desktop history.
use super::*;
use std::collections::BTreeSet;
use std::path::Path;

struct Preflight<'a> {
    run: &'a SharedRunState,
    missing: BTreeSet<String>,
}

struct Document<'a> {
    doc: &'a BlueprintDoc,
    dir: Option<&'a Path>,
    chain: &'a CallChain,
    caller: Option<&'a str>,
}

#[derive(Default)]
struct Calls {
    subgraphs: BTreeSet<String>,
    external: BTreeSet<String>,
}

impl SharedRunState {
    pub(super) fn preflight(&self, entry: &str, single: bool) -> Result<(), ExecError> {
        let mut check = Preflight {
            run: self,
            missing: BTreeSet::new(),
        };
        check
            .document(
                Document {
                    doc: &self.root_doc,
                    dir: self.workspace.as_deref(),
                    chain: &self.calls,
                    caller: None,
                },
                &self.compiled,
                entry,
                single,
            )
            .map_err(|e| ExecError::Runtime(format!("执行预检失败，未启动当前蓝图：{e}")))?;
        if !check.missing.is_empty() {
            return Err(ExecError::Runtime(format!(
                "缺少执行能力，未启动当前蓝图：\n{}",
                check.missing.into_iter().collect::<Vec<_>>().join("\n")
            )));
        }
        Ok(())
    }
}

impl Preflight<'_> {
    fn document(
        &mut self,
        current: Document<'_>,
        graph: &CompiledDocument,
        entry: &str,
        single: bool,
    ) -> Result<(), String> {
        let mut calls = Calls::default();
        let scope = if current.caller.is_none() {
            self.run.subgraph_id.as_deref()
        } else {
            None
        };
        self.scan(graph, scope, &current, entry, single, &mut calls)?;
        let mut depth = if current.caller.is_none() {
            self.run.subgraph_depth
        } else {
            0
        };
        // The same subgraph may first appear on a shorter branch. Deduplicate
        // within each level, never across levels. A new file starts at zero.
        while !calls.subgraphs.is_empty() {
            depth = crate::subgraphs::next_depth(depth)?;
            for id in std::mem::take(&mut calls.subgraphs) {
                let sg = graph
                    .subgraphs
                    .get(&id)
                    .ok_or_else(|| format!("找不到子蓝图：{id}"))?;
                let nested = self.compile(current.doc, Some(sg))?;
                let start = resolve_entry_node(&nested, true, None)?;
                self.scan(
                    &nested,
                    Some(&id),
                    &current,
                    &start.node.id,
                    false,
                    &mut calls,
                )?;
            }
        }
        // Deduplicate siblings only. A global visited set would hide a cycle
        // or a depth violation when the same file is reached on another branch.
        for raw in calls.external {
            let (path, chain, doc) = current
                .chain
                .load(current.dir, &raw, &self.run.registry.specs, false)
                .map_err(|e| format!("外部蓝图「{raw}」：{e}"))?;
            let child = self
                .compile(&doc, None)
                .map_err(|e| format!("外部蓝图「{raw}」：{e}"))?;
            let start = resolve_entry_node(&child, false, None)
                .map_err(|e| format!("外部蓝图「{raw}」：{e}"))?;
            let label = current
                .caller
                .map_or_else(|| raw.clone(), |p| format!("{p} → {raw}"));
            self.document(
                Document {
                    doc: &doc,
                    dir: path.parent(),
                    chain: &chain,
                    caller: Some(&label),
                },
                &child,
                &start.node.id,
                false,
            )
            .map_err(|e| format!("外部蓝图「{raw}」：{e}"))?;
        }
        Ok(())
    }

    fn compile(
        &self,
        doc: &BlueprintDoc,
        sg: Option<&SubgraphDef>,
    ) -> Result<CompiledDocument, String> {
        compile_document(
            doc,
            &self.run.registry.specs,
            CompileOptions {
                allow_missing_plugins: false,
                active_subgraph: sg,
                extra_types: Some(&self.run.registry.custom_types),
            },
        )
    }

    fn scan(
        &mut self,
        graph: &CompiledDocument,
        scope: Option<&str>,
        current: &Document<'_>,
        start: &str,
        single: bool,
        calls: &mut Calls,
    ) -> Result<(), String> {
        let caller = current.caller;
        let local = caller.is_none();
        let label = match (caller, scope) {
            (Some(file), Some(sg)) => format!("{file} / {sg}"),
            (Some(file), _) => file.to_owned(),
            _ => scope.unwrap_or("主图").to_owned(),
        };
        let mut pending = vec![start.to_owned()];
        let mut seen = HashSet::new();
        while let Some(id) = pending.pop() {
            if !seen.insert(id.clone()) {
                continue;
            }
            let node = graph
                .nodes
                .get(&id)
                .ok_or_else(|| format!("找不到待执行节点：{id}"))?;
            let pin = if local {
                self.run.pin_for(scope, node)
            } else {
                None
            };
            if pin.is_none() {
                self.require_services(node, &label, local);
                let replay = local
                    && scope == self.run.subgraph_id.as_deref()
                    && self.run.replay_target_id.as_deref() == Some(&id);
                let wired = |key: &str| {
                    graph
                        .input_edges
                        .get(&ref_key(&id, key))
                        .is_some_and(|e| !e.is_empty())
                };
                let cached = |key: &str| {
                    if replay {
                        self.run.replay_inputs.get(key)
                    } else {
                        None
                    }
                };
                let config = |key: &str| {
                    node.node
                        .config
                        .get(key)
                        .or_else(|| node.spec.defaults.get(key))
                };
                let invalid = |e: String| format!("{label} / {id}：{e}");
                let known = |key: &str| match cached(key) {
                    Some(values) => Some(values.first().unwrap_or(&Value::Null)),
                    None if wired(key) => None,
                    None => Some(config(key).unwrap_or(&Value::Null)),
                };
                if crate::file_targets::input(&node.node.type_id).is_some() {
                    let cwd = if current.dir.is_none() {
                        std::env::current_dir().ok()
                    } else {
                        None
                    };
                    crate::file_targets::validate(
                        &node.node.type_id,
                        current.dir.or(cwd.as_deref()),
                        known,
                    )
                    .map_err(invalid)?;
                }
                if !self.run.demo
                    && node.node.type_id == "ai.agent"
                    && config("outputFormat").and_then(Value::as_str) == Some("image")
                {
                    if let Err(reason) = crate::ai_http::check_image_output(
                        &node.node.config,
                        node.spec.defaults.get("agentId"),
                        node.spec.defaults.get("provider"),
                        &self.run.ai_agents,
                        &self.run.ai_providers,
                        self.run.registry.services.contains_key("ai:restricted-text"),
                    ) {
                        self.missing.insert(format!("{label} / {id} (ai.agent) → {reason}"));
                    }
                }
                if !self.run.demo
                    && node.node.type_id == "ai.agent"
                    && config("blueprintTools")
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.trim().eq_ignore_ascii_case("listed-review"))
                {
                    let paths = config("blueprintPaths").unwrap_or(&Value::Null);
                    crate::agent_tools::listed::load(current.dir, paths, &self.run.registry.specs)
                        .map_err(|err| invalid(err.message()))?;
                }
                if node.spec.subgraph_role.as_deref() == Some("call") {
                    let target = node
                        .node
                        .config
                        .get("subgraphId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or("");
                    if target.is_empty() {
                        return Err(invalid("未绑定有效子蓝图".into()));
                    }
                    calls.subgraphs.insert(target.to_owned());
                } else if node.node.type_id == "flow.call-blueprint" {
                    crate::external::pause_policy(config("pausePolicy")).map_err(invalid)?;
                    crate::external::inputs(config("inputs")).map_err(invalid)?;
                    if let Some(values) = cached("inputs") {
                        crate::external::inputs(values.first()).map_err(invalid)?;
                    }
                    if let Some(value) = known("path") {
                        calls
                            .external
                            .insert(value.as_str().unwrap_or_default().trim().to_owned());
                    }
                }
                for input in &node.ports.inputs {
                    if input.port_type == "Exec" || cached(&input.id).is_some() {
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
        Ok(())
    }

    fn require_services(&mut self, node: &IndexedNode, label: &str, local: bool) {
        let id = &node.node.id;
        if !self.run.demo
            && (!local || self.run.recent_blueprints.is_none())
            && node.node.type_id == "ai.agent"
            && node
                .node
                .config
                .get("blueprintTools")
                .and_then(Value::as_str)
                .is_some_and(|mode| crate::agent_tools::is_recent_mode(mode.trim()))
        {
            let hint = if local {
                "请在桌面端运行"
            } else {
                "外部蓝图不继承桌面最近列表，请改用 listed-review 或关闭蓝图工具"
            };
            self.missing
                .insert(format!("{label} / {id} (ai.agent) → 最近蓝图（{hint}）"));
        }
        for r in &node.spec.execution_requirements {
            if !(self.run.demo && r.skip_in_demo)
                && !self.run.registry.services.contains_key(&r.capability)
            {
                self.missing.insert(format!(
                    "{label} / {id} ({}) → {}",
                    node.node.type_id, r.capability
                ));
            }
        }
    }
}
