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
