//! Static call chains for diagnostics and review. Execution follows only the
//! selected entry, using the same limit and starting a new count in each file.
use crate::types::{BlueprintDoc, NodeSpec, SubgraphDef};
use std::collections::{HashMap, HashSet};

const LIMIT: usize = 16;

pub(crate) fn next_depth(depth: usize) -> Result<usize, String> {
    if depth >= LIMIT {
        return Err(depth_message());
    }
    Ok(depth + 1)
}

pub(crate) struct Index<'a> {
    pub by_id: HashMap<&'a str, &'a SubgraphDef>,
    pub cyclic: HashSet<&'a str>,
    pub too_deep: HashSet<&'a str>,
}

impl<'a> Index<'a> {
    pub fn new(doc: &'a BlueprintDoc, specs: &HashMap<String, NodeSpec>) -> Self {
        let by_id: HashMap<_, _> = doc.subgraphs.iter().map(|g| (g.id.as_str(), g)).collect();
        let mut edges: HashMap<&str, Vec<&str>> = HashMap::new();
        for (&id, graph) in &by_id {
            let calls = graph
                .nodes
                .iter()
                .filter(|n| {
                    specs
                        .get(&n.type_id)
                        .and_then(|s| s.subgraph_role.as_deref())
                        == Some("call")
                })
                .filter_map(|n| n.config.get("subgraphId")?.as_str())
                .filter(|target| by_id.contains_key(target))
                .collect();
            edges.insert(id, calls);
        }

        // Iterative Tarjan SCC finds every cycle member deterministically, even
        // when multiple cycles share nodes, and yields SCCs in reverse
        // topological order so acyclic longest-chain heights follow directly.
        let mut cyclic = HashSet::new();
        let mut heights: HashMap<&str, usize> = HashMap::new();
        let mut indices: HashMap<&str, usize> = HashMap::new();
        let mut lowlink: HashMap<&str, usize> = HashMap::new();
        let mut on_stack: HashSet<&str> = HashSet::new();
        let mut tarjan_stack: Vec<&str> = Vec::new();
        let mut call_stack: Vec<(&str, usize)> = Vec::new();
        let mut next_index = 0usize;

        let mut roots: Vec<&str> = by_id.keys().copied().collect();
        roots.sort_unstable();
        for root in roots {
            if indices.contains_key(root) {
                continue;
            }
            indices.insert(root, next_index);
            lowlink.insert(root, next_index);
            next_index += 1;
            tarjan_stack.push(root);
            on_stack.insert(root);
            call_stack.push((root, 0));

            while let Some(&mut (id, ref mut cursor)) = call_stack.last_mut() {
                if let Some(&next) = edges[id].get(*cursor) {
                    *cursor += 1;
                    if !indices.contains_key(next) {
                        indices.insert(next, next_index);
                        lowlink.insert(next, next_index);
                        next_index += 1;
                        tarjan_stack.push(next);
                        on_stack.insert(next);
                        call_stack.push((next, 0));
                    } else if on_stack.contains(next) {
                        let next_idx = indices[next];
                        let cur_low = lowlink[id];
                        if next_idx < cur_low {
                            lowlink.insert(id, next_idx);
                        }
                    }
                } else {
                    call_stack.pop();
                    let finished_low = lowlink[id];
                    if let Some(&(parent, _)) = call_stack.last() {
                        let parent_low = lowlink[parent];
                        if finished_low < parent_low {
                            lowlink.insert(parent, finished_low);
                        }
                    }
                    if finished_low == indices[id] {
                        let mut scc = Vec::new();
                        while let Some(member) = tarjan_stack.pop() {
                            on_stack.remove(member);
                            scc.push(member);
                            if member == id {
                                break;
                            }
                        }
                        let is_cyclic = scc.len() > 1 || edges[id].contains(&id);
                        if is_cyclic {
                            for member in scc {
                                cyclic.insert(member);
                                heights.insert(member, 0);
                            }
                        } else {
                            let depth = edges[id]
                                .iter()
                                .filter_map(|next| heights.get(next))
                                .max()
                                .copied()
                                .unwrap_or(0);
                            heights.insert(id, depth + 1);
                        }
                    }
                }
            }
        }
        let too_deep = heights
            .into_iter()
            .filter_map(|(id, n)| (n > LIMIT).then_some(id))
            .collect();
        Self {
            by_id,
            cyclic,
            too_deep,
        }
    }
}

pub(crate) fn depth_message() -> String {
    format!("子蓝图嵌套层级超过上限 ({LIMIT})")
}

/// Returns a map of `target_subgraph_id -> reason` for every subgraph in `doc`
/// that cannot safely be called from `active_subgraph_id` (either because it
/// would introduce a call cycle or exceed the 16-level nesting limit).
pub(crate) fn blocked_call_targets(
    doc: &BlueprintDoc,
    active_subgraph_id: Option<&str>,
    specs: &HashMap<String, NodeSpec>,
) -> HashMap<String, String> {
    let by_id: HashMap<&str, &SubgraphDef> = doc
        .subgraphs
        .iter()
        .map(|sg| (sg.id.as_str(), sg))
        .collect();
    let mut callees: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut parents: HashMap<&str, Vec<&str>> = HashMap::new();
    for (&id, sg) in &by_id {
        let mut out = Vec::new();
        for node in &sg.nodes {
            let is_call = specs
                .get(&node.type_id)
                .and_then(|s| s.subgraph_role.as_deref())
                == Some("call")
                || node.type_id == "flow.subgraph";
            if !is_call {
                continue;
            }
            if let Some(target) = node.config.get("subgraphId").and_then(|v| v.as_str()) {
                if by_id.contains_key(target) {
                    out.push(target);
                    parents.entry(target).or_default().push(id);
                }
            }
        }
        callees.insert(id, out);
    }

    let can_reach = |start: &str, goal: &str| -> bool {
        let mut visited = HashSet::new();
        let mut stack = vec![start];
        while let Some(curr) = stack.pop() {
            if curr == goal {
                return true;
            }
            if !visited.insert(curr) {
                continue;
            }
            if let Some(nexts) = callees.get(curr) {
                stack.extend(nexts.iter().copied());
            }
        }
        false
    };

    fn longest_down<'a>(
        id: &'a str,
        callees: &HashMap<&'a str, Vec<&'a str>>,
        memo: &mut HashMap<&'a str, usize>,
        trail: &mut HashSet<&'a str>,
    ) -> usize {
        if !trail.insert(id) {
            return LIMIT + 1;
        }
        if let Some(&cached) = memo.get(id) {
            trail.remove(id);
            return cached;
        }
        let mut best = 1usize;
        if let Some(nexts) = callees.get(id) {
            for &child in nexts {
                best = best.max(1 + longest_down(child, callees, memo, trail));
                if best > LIMIT {
                    break;
                }
            }
        }
        trail.remove(id);
        memo.insert(id, best);
        best
    }

    fn longest_up<'a>(
        id: &'a str,
        parents: &HashMap<&'a str, Vec<&'a str>>,
        memo: &mut HashMap<&'a str, usize>,
        trail: &mut HashSet<&'a str>,
    ) -> usize {
        if !trail.insert(id) {
            return LIMIT + 1;
        }
        if let Some(&cached) = memo.get(id) {
            trail.remove(id);
            return cached;
        }
        let mut best = 1usize;
        if let Some(prevs) = parents.get(id) {
            for &parent in prevs {
                best = best.max(1 + longest_up(parent, parents, memo, trail));
                if best > LIMIT {
                    break;
                }
            }
        }
        trail.remove(id);
        memo.insert(id, best);
        best
    }

    let mut down_memo = HashMap::new();
    let mut up_memo = HashMap::new();
    let ancestor_depth = active_subgraph_id
        .map(|active| longest_up(active, &parents, &mut up_memo, &mut HashSet::new()))
        .unwrap_or(0);

    let mut blocked = HashMap::new();
    for sg in &doc.subgraphs {
        let target = sg.id.as_str();
        if let Some(active) = active_subgraph_id {
            if active == target || can_reach(target, active) {
                blocked.insert(
                    sg.id.clone(),
                    "不能递归调用当前子蓝图或其祖先子蓝图".to_string(),
                );
                continue;
            }
        }
        let height = longest_down(target, &callees, &mut down_memo, &mut HashSet::new());
        if ancestor_depth.saturating_add(height) > LIMIT {
            blocked.insert(sg.id.clone(), depth_message());
        }
    }
    blocked
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn overlapping_cycles_mark_every_cycle_member_deterministically() {
        let reg = crate::builtins::create_builtin_registry();
        let call = |id: &str, target: &str| {
            json!({"id": id, "typeId": "flow.subgraph", "config": {"subgraphId": target}})
        };
        // Overlapping cycles: A -> B -> A and A -> C -> B -> A; D is acyclic caller of A.
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "scc",
            "nodes": [],
            "edges": [],
            "subgraphs": [
                {"id": "a", "name": "A", "nodes": [call("c1", "b"), call("c2", "c")], "edges": []},
                {"id": "b", "name": "B", "nodes": [call("c3", "a")], "edges": []},
                {"id": "c", "name": "C", "nodes": [call("c4", "b")], "edges": []},
                {"id": "d", "name": "D", "nodes": [call("c5", "a")], "edges": []}
            ]
        }))
        .unwrap();
        let index = Index::new(&doc, &reg.specs);
        assert!(index.cyclic.contains("a"));
        assert!(index.cyclic.contains("b"));
        assert!(index.cyclic.contains("c"));
        assert!(!index.cyclic.contains("d"));
    }
}
