//! Static audit of visible nodes, following explicit subgraph and external blueprint calls.
use crate::script::compile_blueprint_script;
use crate::types::{resolve_audit_tier, BlueprintDoc, Edge, NodeInstance, NodeSpec};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const MAX_EXTERNAL_AUDIT_DEPTH: usize = 5;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    subgraph_id: Option<String>,
    node_id: String,
    tier: String,
}

#[derive(Serialize)]
pub struct Audit {
    pub tier: String,
    pub tiers: Vec<String>,
    pub sources: Vec<Source>,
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
                let path = match &source.subgraph_id {
                    Some(id) => format!("{} → {} / {}", node.id, id, source.node_id),
                    None => node.id.clone(),
                };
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

fn resolve_external_blueprint_path(dir: &Path, raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !crate::is_blueprint_path(trimmed) {
        return None;
    }
    let p = Path::new(trimmed);
    let candidate = if p.is_absolute() {
        p.to_path_buf()
    } else {
        dir.join(p)
    };
    let canon = std::fs::canonicalize(candidate).ok()?;
    if canon.is_file() && crate::is_blueprint_path(&canon) {
        Some(canon)
    } else {
        None
    }
}

#[allow(clippy::too_many_arguments)]
fn collect_node_risks(
    doc: &BlueprintDoc,
    root: &NodeInstance,
    root_edges: &[Edge],
    specs: &HashMap<String, NodeSpec>,
    dir: Option<&Path>,
    ext_prefix: Option<&str>,
    ext_depth: usize,
    active_files: &mut HashSet<PathBuf>,
    risks: &mut HashSet<String>,
    sources: &mut Vec<Source>,
) {
    let graphs: HashMap<_, _> = doc.subgraphs.iter().map(|g| (g.id.as_str(), g)).collect();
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
        if node.type_id == "flow.subgraph"
            || spec.and_then(|s| s.subgraph_role.as_deref()) == Some("call")
        {
            let target = node
                .config
                .get("subgraphId")
                .and_then(|v| v.as_str())
                .and_then(|id| graphs.get(id));
            match target {
                Some(g) if !active.contains(g.id.as_str()) => {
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
            let resolved = if !dynamic_path && ext_depth < MAX_EXTERNAL_AUDIT_DEPTH {
                dir.and_then(|d| resolve_external_blueprint_path(d, raw_path))
            } else {
                None
            };
            if let Some(canon) = resolved {
                if active_files.insert(canon.clone()) {
                    let compiled = std::fs::read_to_string(&canon).ok().and_then(|raw| {
                        let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
                        compile_blueprint_script(cleaned, specs, true).ok()
                    });
                    if let Some(child_doc) = compiled {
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
                        for child_node in &child_doc.nodes {
                            collect_node_risks(
                                &child_doc,
                                child_node,
                                &child_doc.edges,
                                specs,
                                child_dir,
                                Some(&next_prefix),
                                ext_depth + 1,
                                active_files,
                                risks,
                                sources,
                            );
                        }
                        tier = "pure".into();
                    } else {
                        tier = "unknown".into();
                    }
                    active_files.remove(&canon);
                } else {
                    tier = "unknown".into();
                }
            } else {
                tier = "unknown".into();
            }
        }
        if tier != "pure" {
            let full_scope = match (ext_prefix, scope) {
                (Some(p), Some(s)) => Some(format!("{p} / {s}")),
                (Some(p), None) => Some(p.to_string()),
                (None, Some(s)) => Some(s.to_string()),
                (None, None) => None,
            };
            risks.insert(tier.clone());
            sources.push(Source {
                subgraph_id: full_scope,
                node_id: node.id.clone(),
                tier,
            });
        }
    }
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
    let root_edges = scope_edges(doc, nodes);
    nodes
        .iter()
        .map(|root| {
            let mut sources = Vec::new();
            let mut risks = HashSet::new();
            let mut active_files = HashSet::new();
            collect_node_risks(
                doc,
                root,
                root_edges,
                specs,
                dir,
                None,
                0,
                &mut active_files,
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
}
