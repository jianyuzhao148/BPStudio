//! Static audit of visible nodes, following explicit subgraph and external blueprint calls.
use crate::external::{has_manual_entry, CallChain};
use crate::types::{resolve_audit_tier, BlueprintDoc, Edge, NodeInstance, NodeSpec};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::Path;

mod targets;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    subgraph_id: Option<String>,
    node_id: String,
    tier: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_target: Option<targets::FileTarget>,
}

impl Source {
    pub(crate) fn review_notice(&self) -> Option<String> {
        self.file_target.as_ref().map(|t| {
            let label = self.subgraph_id.as_deref().unwrap_or("主图");
            format!("{} / {} · {}", label, self.node_id, t.notice)
        })
    }
}

#[derive(Serialize)]
pub struct Audit {
    pub tier: String,
    pub tiers: Vec<String>,
    pub sources: Vec<Source>,
    #[serde(skip)]
    pub(crate) depends_on_files: bool,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RiskCounts {
    side_effect: usize,
    cost: usize,
    gate: usize,
    unknown: usize,
    pure: usize,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub risk_counts: RiskCounts,
    pub risk_sources: HashMap<String, Vec<String>>,
}

// Keep live-task payloads bounded. The complete audit is available on inspection.
pub const SOURCE_LIMIT: usize = 32;
pub const SOURCE_LENGTH: usize = 256;

pub fn summarize(nodes: &[NodeInstance], audits: &HashMap<String, Audit>) -> Summary {
    let mut summary = Summary::default();
    let counts = &mut summary.risk_counts;
    for node in nodes {
        let Some(audit) = audits.get(&node.id) else {
            counts.unknown += 1;
            continue;
        };
        for tier in &audit.tiers {
            match tier.as_str() {
                "side-effect" => counts.side_effect += 1,
                "cost" => counts.cost += 1,
                "gate" => counts.gate += 1,
                "pure" => counts.pure += 1,
                _ => counts.unknown += 1,
            }
        }
        for source in &audit.sources {
            let items = summary.risk_sources.entry(source.tier.clone()).or_default();
            if items.len() < SOURCE_LIMIT {
                let mut path = match &source.subgraph_id {
                    Some(id) => format!("{} → {} / {}", node.id, id, source.node_id),
                    None => node.id.clone(),
                };
                if let Some(target) = &source.file_target {
                    path.push_str(" · ");
                    path.push_str(&target.description);
                }
                items.push(path.chars().take(SOURCE_LENGTH).collect());
            } else if items.len() == SOURCE_LIMIT {
                items.push("…".into());
            }
        }
    }
    summary
}

fn has_wired_input(edges: &[Edge], node_id: &str, pin_id: &str) -> bool {
    edges
        .iter()
        .any(|e| e.to.node_id == node_id && e.to.pin_id == pin_id)
}

fn scope_edges<'a>(doc: &'a BlueprintDoc, nodes: &[NodeInstance]) -> &'a [Edge] {
    if std::ptr::eq(nodes.as_ptr(), doc.nodes.as_ptr()) && nodes.len() == doc.nodes.len() {
        return &doc.edges;
    }
    for sg in &doc.subgraphs {
        if std::ptr::eq(nodes.as_ptr(), sg.nodes.as_ptr()) && nodes.len() == sg.nodes.len() {
            return &sg.edges;
        }
    }
    &doc.edges
}

#[allow(clippy::too_many_arguments)]
fn collect_node_risks(
    graphs: &crate::subgraphs::Index<'_>,
    root: &NodeInstance,
    root_edges: &[Edge],
    specs: &HashMap<String, NodeSpec>,
    dir: Option<&Path>,
    ext_prefix: Option<&str>,
    chain: &CallChain,
    risks: &mut HashSet<String>,
    sources: &mut Vec<Source>,
) -> bool {
    let mut depends_on_files = false;
    enum Step<'a> {
        Node(Option<&'a str>, &'a [Edge], &'a NodeInstance),
        Leave(&'a str),
    }
    let mut stack = vec![Step::Node(None, root_edges, root)];
    let mut active = HashSet::new();
    let mut seen = HashSet::new();
    while let Some(step) = stack.pop() {
        let (scope, edges, node) = match step {
            Step::Leave(id) => {
                active.remove(id);
                continue;
            }
            Step::Node(scope, edges, node) => (scope, edges, node),
        };
        let spec = specs.get(&node.type_id);
        let mut tier = resolve_audit_tier(node, spec);
        let full_scope = match (ext_prefix, scope) {
            (Some(p), Some(s)) => Some(format!("{p} / {s}")),
            (Some(p), None) => Some(p.to_string()),
            (None, Some(s)) => Some(s.to_string()),
            (None, None) => None,
        };
        if node.type_id == "flow.subgraph"
            || spec.and_then(|s| s.subgraph_role.as_deref()) == Some("call")
        {
            let target = node
                .config
                .get("subgraphId")
                .and_then(|v| v.as_str())
                .and_then(|id| graphs.by_id.get(id));
            match target {
                Some(g) if !active.contains(g.id.as_str()) => {
                    if graphs.too_deep.contains(g.id.as_str()) {
                        tier = "unknown".into();
                    }
                    if seen.insert(g.id.as_str()) {
                        active.insert(g.id.as_str());
                        stack.push(Step::Leave(&g.id));
                        stack.extend(
                            g.nodes
                                .iter()
                                .rev()
                                .map(|n| Step::Node(Some(&g.id), &g.edges, n)),
                        );
                    }
                }
                _ => tier = "unknown".into(),
            }
        } else if node.type_id == "flow.call-blueprint" {
            let dynamic_path = has_wired_input(edges, &node.id, "path");
            let raw_path = node
                .config
                .get("path")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("");
            tier = "unknown".into();
            if !dynamic_path
                && crate::is_blueprint_path(raw_path)
                && (dir.is_some() || Path::new(raw_path).is_absolute())
            {
                // Even a missing, invalid or currently pure child can change on disk.
                depends_on_files = true;
                if let Ok((canon, next, child_doc)) = chain.load(dir, raw_path, specs, true) {
                    let file_label = canon
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or(raw_path);
                    let next_prefix = match (ext_prefix, scope) {
                        (Some(p), Some(s)) => format!("{p} / {s} → {file_label}"),
                        (Some(p), None) => format!("{p} → {file_label}"),
                        (None, Some(s)) => format!("{s} → {file_label}"),
                        (None, None) => file_label.to_string(),
                    };
                    let child_dir = canon.parent();
                    let child_graphs = crate::subgraphs::Index::new(&child_doc, specs);
                    for child_node in &child_doc.nodes {
                        collect_node_risks(
                            &child_graphs,
                            child_node,
                            &child_doc.edges,
                            specs,
                            child_dir,
                            Some(&next_prefix),
                            &next,
                            risks,
                            sources,
                        );
                    }
                    if has_manual_entry(&child_doc) {
                        tier = "pure".into();
                    }
                }
            }
        } else if node.type_id == "system.exec" {
            let (cmd, args, argv) = crate::diagnostics::extract_exec_invocation(&node.config);
            let base = crate::security::command_base_name(&cmd);
            let is_shell = matches!(
                base.as_str(),
                "bash" | "sh" | "zsh" | "fish" | "pwsh" | "powershell" | "cmd" | "wsl"
            );
            let is_script_runner = (base == "py" || base.starts_with("python") || matches!(base.as_str(), "node" | "deno" | "bun"))
                && (argv.iter().any(|a| matches!(a.as_str(), "-c" | "-e" | "--eval"))
                    || args.to_ascii_lowercase().contains(".py")
                    || args.to_ascii_lowercase().contains(".sh")
                    || args.to_ascii_lowercase().contains(".js"));
            if is_shell || is_script_runner {
                risks.insert("unknown".into());
                sources.push(Source {
                    subgraph_id: full_scope.clone(),
                    node_id: node.id.clone(),
                    file_target: None,
                    tier: "unknown".into(),
                });
            }
        } else if node.type_id == "ai.agent" {
            let write_access = node
                .config
                .get("approveForMe")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || node
                    .config
                    .get("access")
                    .and_then(|v| v.as_str())
                    .is_some_and(|a| {
                        matches!(
                            a.trim().to_ascii_lowercase().as_str(),
                            "write" | "workspace-write" | "full-auto" | "auto"
                        )
                    })
                || node
                    .config
                    .get("sandbox")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| s.trim().eq_ignore_ascii_case("workspace-write"));
            if write_access {
                risks.insert("side-effect".into());
                sources.push(Source {
                    subgraph_id: full_scope.clone(),
                    node_id: node.id.clone(),
                    file_target: None,
                    tier: "side-effect".into(),
                });
            }
            let interaction = node
                .config
                .get("interactionMode")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("autonomous");
            let bp_tools = node
                .config
                .get("blueprintTools")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("off");
            if interaction.eq_ignore_ascii_case("ask-when-needed")
                || bp_tools.eq_ignore_ascii_case("recent-review")
                || bp_tools.eq_ignore_ascii_case("listed-review")
            {
                risks.insert("gate".into());
                sources.push(Source {
                    subgraph_id: full_scope.clone(),
                    node_id: node.id.clone(),
                    file_target: None,
                    tier: "gate".into(),
                });
            }
            if bp_tools.eq_ignore_ascii_case("listed-review") {
                depends_on_files = true;
                let mut has_unknown = false;
                let mut seen_listed = HashSet::new();
                let paths = node
                    .config
                    .get("blueprintPaths")
                    .and_then(|v| v.as_array())
                    .filter(|a| !a.is_empty());
                match paths {
                    None => has_unknown = true,
                    Some(entries) => {
                        for entry in entries {
                            let raw_path = entry.as_str().map(str::trim).unwrap_or("");
                            if !crate::is_blueprint_path(raw_path)
                                || (dir.is_none() && !Path::new(raw_path).is_absolute())
                            {
                                has_unknown = true;
                                continue;
                            }
                            match chain.load(dir, raw_path, specs, true) {
                                Ok((canon, next, child_doc)) => {
                                    if !seen_listed.insert(canon.clone()) {
                                        continue;
                                    }
                                    let file_label = canon
                                        .file_name()
                                        .and_then(|s| s.to_str())
                                        .unwrap_or(raw_path);
                                    let next_prefix = match (ext_prefix, scope) {
                                        (Some(p), Some(s)) => format!("{p} / {s} → {file_label}"),
                                        (Some(p), None) => format!("{p} → {file_label}"),
                                        (None, Some(s)) => format!("{s} → {file_label}"),
                                        (None, None) => file_label.to_string(),
                                    };
                                    let child_dir = canon.parent();
                                    let child_graphs = crate::subgraphs::Index::new(&child_doc, specs);
                                    for child_node in &child_doc.nodes {
                                        collect_node_risks(
                                            &child_graphs,
                                            child_node,
                                            &child_doc.edges,
                                            specs,
                                            child_dir,
                                            Some(&next_prefix),
                                            &next,
                                            risks,
                                            sources,
                                        );
                                    }
                                    if !has_manual_entry(&child_doc) {
                                        has_unknown = true;
                                    }
                                }
                                Err(_) => has_unknown = true,
                            }
                        }
                    }
                }
                if has_unknown {
                    risks.insert("unknown".into());
                    sources.push(Source {
                        subgraph_id: full_scope.clone(),
                        node_id: node.id.clone(),
                        file_target: None,
                        tier: "unknown".into(),
                    });
                }
            }
        }
        if tier != "pure" {
            risks.insert(tier.clone());
            sources.push(Source {
                subgraph_id: full_scope,
                node_id: node.id.clone(),
                file_target: targets::describe(node, spec, edges, dir),
                tier,
            });
        }
    }
    depends_on_files
}

pub fn analyze(
    doc: &BlueprintDoc,
    nodes: &[NodeInstance],
    specs: &HashMap<String, NodeSpec>,
) -> HashMap<String, Audit> {
    analyze_at(doc, nodes, specs, None)
}

pub fn analyze_at(
    doc: &BlueprintDoc,
    nodes: &[NodeInstance],
    specs: &HashMap<String, NodeSpec>,
    dir: Option<&Path>,
) -> HashMap<String, Audit> {
    analyze_with_source(doc, nodes, specs, dir, None)
}

pub fn analyze_with_source(
    doc: &BlueprintDoc,
    nodes: &[NodeInstance],
    specs: &HashMap<String, NodeSpec>,
    dir: Option<&Path>,
    file: Option<&Path>,
) -> HashMap<String, Audit> {
    let chain = CallChain::root(file);
    let root_edges = scope_edges(doc, nodes);
    let graphs = crate::subgraphs::Index::new(doc, specs);
    nodes
        .iter()
        .map(|root| {
            let mut sources = Vec::new();
            let mut risks = HashSet::new();
            let depends_on_files = collect_node_risks(
                &graphs,
                root,
                root_edges,
                specs,
                dir,
                None,
                &chain,
                &mut risks,
                &mut sources,
            );
            let mut tiers: Vec<_> = ["unknown", "side-effect", "cost", "gate"]
                .into_iter()
                .filter(|t| risks.contains(*t))
                .map(str::to_owned)
                .collect();
            if tiers.is_empty() {
                tiers.push("pure".into());
            }
            (
                root.id.clone(),
                Audit {
                    tier: tiers[0].clone(),
                    tiers,
                    sources,
                    depends_on_files,
                },
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn nested_calls_preserve_all_risks_and_detect_cycles() {
        let reg = crate::catalog::create_hydrated_builtin_registry();
        let call =
            |id: &str| json!({"id":"call","typeId":"flow.subgraph","config":{"subgraphId":id}});
        let mut doc:BlueprintDoc=serde_json::from_value(json!({"formatVersion":1,"name":"audit","nodes":[call("a")],"edges":[],
          "subgraphs":[{"id":"a","name":"A","nodes":[call("b")],"edges":[]},
          {"id":"b","name":"B","nodes":[{"id":"ai","typeId":"ai.agent"},{"id":"pause","typeId":"flow.pause"},
          {"id":"script","typeId":"code.script","config":{"language":"python"}}],"edges":[]},
          {"id":"unused","name":"Unused","nodes":[{"id":"missing","typeId":"x.missing"}],"edges":[]}]})).unwrap();
        let check = |d: &BlueprintDoc| analyze(d, &d.nodes, &reg.specs).remove("call").unwrap();
        let result = check(&doc);
        assert_eq!(result.tiers, ["side-effect", "cost", "gate"]);
        assert_eq!(result.sources[0].subgraph_id.as_deref(), Some("b"));
        doc.subgraphs[1].nodes[2]
            .config
            .insert("language".into(), json!("javascript"));
        assert_eq!(check(&doc).tiers, ["cost", "gate"]);
        for target in ["a", "missing", "unused"] {
            doc.subgraphs[1]
                .nodes
                .push(serde_json::from_value(call(target)).unwrap());
            assert_eq!(check(&doc).tiers, ["unknown", "cost", "gate"]);
            doc.subgraphs[1].nodes.pop();
        }
    }

    #[test]
    fn ai_agent_audit_reflects_autonomous_side_effects_gates_and_listed_targets() {
        let reg = crate::catalog::create_hydrated_builtin_registry();
        let dir = std::env::temp_dir().join(format!("bp-audit-agent-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("writer.bp"),
            r#"export default workflow("Writer", (bp) => {
  bp.writeText("Save", { filename: "out.txt", text: "ok" })
})"#,
        )
        .unwrap();

        let run = |cfg: serde_json::Value| {
            let doc: BlueprintDoc = serde_json::from_value(json!({
                "formatVersion": 1,
                "name": "AgentAudit",
                "nodes": [{ "id": "ag", "typeId": "ai.agent", "config": cfg }],
                "edges": []
            }))
            .unwrap();
            analyze_at(&doc, &doc.nodes, &reg.specs, Some(&dir))
                .remove("ag")
                .unwrap()
        };

        // Default read-only reasoning agent: cost only, not file-dependent.
        let plain = run(json!({ "prompt": "hi" }));
        assert_eq!(plain.tiers, ["cost"]);
        assert!(!plain.depends_on_files);

        // approveForMe grants autonomous side-effect capability.
        let auto = run(json!({ "prompt": "hi", "approveForMe": true }));
        assert_eq!(auto.tiers, ["side-effect", "cost"]);

        // ask-when-needed & recent-review add gate.
        let ask = run(json!({ "prompt": "hi", "interactionMode": "ask-when-needed" }));
        assert_eq!(ask.tiers, ["cost", "gate"]);
        let recent = run(json!({ "prompt": "hi", "blueprintTools": "recent-review" }));
        assert_eq!(recent.tiers, ["cost", "gate"]);

        // listed-review surfaces child side-effects & fileTargets + marks depends_on_files.
        let listed = run(json!({
            "prompt": "hi",
            "blueprintTools": "listed-review",
            "blueprintPaths": ["writer.bp"]
        }));
        assert_eq!(listed.tiers, ["side-effect", "cost", "gate"]);
        assert!(listed.depends_on_files);
        assert!(
            listed.sources.iter().any(|s| s.file_target.is_some()),
            "listed-review must propagate child fileTarget into sources"
        );

        // Missing listed entry adds unknown while preserving known child risks.
        let partial = run(json!({
            "prompt": "hi",
            "blueprintTools": "listed-review",
            "blueprintPaths": ["writer.bp", "missing.bp"]
        }));
        assert_eq!(partial.tiers, ["unknown", "side-effect", "cost", "gate"]);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
