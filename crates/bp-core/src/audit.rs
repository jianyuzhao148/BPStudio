//! Static audit of visible nodes, following explicit subgraph calls.
use crate::types::{resolve_audit_tier, BlueprintDoc, NodeInstance, NodeSpec};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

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

pub fn analyze(
    doc: &BlueprintDoc,
    nodes: &[NodeInstance],
    specs: &HashMap<String, NodeSpec>,
) -> HashMap<String, Audit> {
    let graphs: HashMap<_, _> = doc.subgraphs.iter().map(|g| (g.id.as_str(), g)).collect();
    nodes
        .iter()
        .map(|root| {
            // Use an explicit DFS stack so deep documents do not exhaust the call stack.
            // Visit shared definitions once per visible node, retaining back edges as unknown.
            enum Step<'a> {
                Node(Option<&'a str>, &'a NodeInstance),
                Leave(&'a str),
            }
            let mut stack = vec![Step::Node(None, root)];
            let mut active = HashSet::new();
            let mut seen = HashSet::new();
            let mut sources = Vec::new();
            let mut risks = HashSet::new();
            while let Some(step) = stack.pop() {
                let (scope, node) = match step {
                    Step::Leave(id) => {
                        active.remove(id);
                        continue;
                    }
                    Step::Node(scope, node) => (scope, node),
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
                                    g.nodes.iter().rev().map(|n| Step::Node(Some(&g.id), n)),
                                );
                            }
                        }
                        _ => tier = "unknown".into(),
                    }
                }
                if tier != "pure" {
                    risks.insert(tier.clone());
                    sources.push(Source {
                        subgraph_id: scope.map(str::to_owned),
                        node_id: node.id.clone(),
                        tier,
                    });
                }
            }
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
