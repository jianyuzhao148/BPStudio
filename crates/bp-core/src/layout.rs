use crate::types::{Edge, NodeInstance, NodeMode, NodeSpec};
use serde::Deserialize;
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct NodeSize {
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct LayoutOptions {
    pub col_gap: f64,
    pub row_gap: f64,
    pub comp_gap: f64,
    pub grid: f64,
}

impl Default for LayoutOptions {
    fn default() -> Self {
        Self {
            col_gap: 78.0,
            row_gap: 36.0,
            comp_gap: 74.0,
            grid: 10.0,
        }
    }
}

pub fn snap_grid(value: f64, grid: f64) -> f64 {
    if grid <= 0.0 {
        value
    } else {
        (value / grid).round() * grid
    }
}

pub fn estimate_node_size(node: &NodeInstance, spec: Option<&NodeSpec>) -> NodeSize {
    let in_count = spec.map(|s| s.inputs.len()).unwrap_or(0)
        + node.custom.len()
        + if spec.and_then(|s| s.variable_access.as_deref()) == Some("set") {
            1
        } else {
            0
        };
    let out_count = spec.map(|s| s.outputs.len()).unwrap_or(0)
        + node.custom_outputs.len()
        + if spec.and_then(|s| s.variable_access.as_deref()).is_some() {
            1
        } else {
            0
        };
    let rows = 1.max(in_count).max(out_count);
    let width = spec
        .and_then(|s| s.width)
        .unwrap_or(if spec.is_some() { 184.0 } else { 248.0 });
    let has_foot = spec.and_then(|s| s.summary_field.as_ref()).is_some() || spec.is_none();
    let height = 46.0 + (rows as f64) * 30.0 + if has_foot { 32.0 } else { 0.0 } + 42.0;
    NodeSize { width, height }
}

pub fn auto_layout(
    nodes: &[NodeInstance],
    edges: &[Edge],
    specs: &HashMap<String, NodeSpec>,
    selected_ids: Option<&HashSet<String>>,
    options: LayoutOptions,
) -> HashMap<String, (f64, f64)> {
    auto_layout_with_sizes(nodes, edges, specs, selected_ids, options, &HashMap::new())
}

pub fn auto_layout_with_sizes(
    nodes: &[NodeInstance],
    edges: &[Edge],
    specs: &HashMap<String, NodeSpec>,
    selected_ids: Option<&HashSet<String>>,
    options: LayoutOptions,
    measured: &HashMap<String, NodeSize>,
) -> HashMap<String, (f64, f64)> {
    if nodes.is_empty() {
        return HashMap::new();
    }
    let active_sel = selected_ids.filter(|s| s.len() >= 2);
    let target_nodes: Vec<&NodeInstance> = match active_sel {
        Some(sel) => nodes.iter().filter(|n| sel.contains(&n.id)).collect(),
        None => nodes.iter().collect(),
    };
    let target_ids: HashSet<&str> = target_nodes.iter().map(|n| n.id.as_str()).collect();
    let by_id: HashMap<&str, &NodeInstance> =
        target_nodes.iter().map(|n| (n.id.as_str(), *n)).collect();

    let sizes: HashMap<&str, NodeSize> = target_nodes
        .iter()
        .map(|n| {
            let size = measured.get(&n.id).copied()
                .filter(|s| s.width.is_finite() && s.height.is_finite() && s.width > 40.0 && s.height > 40.0)
                .unwrap_or_else(|| estimate_node_size(n, specs.get(&n.type_id)));
            (n.id.as_str(), size)
        })
        .collect();

    let mut outgoing: HashMap<&str, Vec<&Edge>> =
        target_nodes.iter().map(|n| (n.id.as_str(), Vec::new())).collect();
    let mut incoming: HashMap<&str, Vec<&Edge>> =
        target_nodes.iter().map(|n| (n.id.as_str(), Vec::new())).collect();
    let mut undirected: HashMap<&str, Vec<&str>> =
        target_nodes.iter().map(|n| (n.id.as_str(), Vec::new())).collect();
    let mut exec_targets: HashSet<&str> = HashSet::new();

    for edge in edges {
        let a = edge.from.node_id.as_str();
        let b = edge.to.node_id.as_str();
        if a == b || !target_ids.contains(a) || !target_ids.contains(b) {
            continue;
        }
        outgoing.get_mut(a).unwrap().push(edge);
        incoming.get_mut(b).unwrap().push(edge);
        undirected.get_mut(a).unwrap().push(b);
        undirected.get_mut(b).unwrap().push(a);
        if let Some(from_node) = by_id.get(a) {
            if let Some(sp) = specs.get(&from_node.type_id) {
                if sp
                    .outputs
                    .iter()
                    .any(|p| p.id == edge.from.pin_id && p.port_type == "Exec")
                {
                    exec_targets.insert(a);
                    exec_targets.insert(b);
                }
            }
        }
    }

    // Connected components
    let mut visited: HashSet<&str> = HashSet::new();
    let mut components: Vec<Vec<&NodeInstance>> = Vec::new();
    for node in &target_nodes {
        if !visited.insert(node.id.as_str()) {
            continue;
        }
        let mut comp = Vec::new();
        let mut q = VecDeque::new();
        q.push_back(node.id.as_str());
        while let Some(id) = q.pop_front() {
            comp.push(by_id[id]);
            for &peer in &undirected[id] {
                if visited.insert(peer) {
                    q.push_back(peer);
                }
            }
        }
        components.push(comp);
    }

    components.sort_by(|a, b| {
        let a_entry = a
            .iter()
            .any(|n| specs.get(&n.type_id).map(|s| s.entry).unwrap_or(false));
        let b_entry = b
            .iter()
            .any(|n| specs.get(&n.type_id).map(|s| s.entry).unwrap_or(false));
        b_entry.cmp(&a_entry).then_with(|| b.len().cmp(&a.len()))
    });

    let anchor_x = if active_sel.is_some() {
        target_nodes
            .iter()
            .map(|n| if n.x.is_finite() { n.x } else { 0.0 })
            .fold(f64::INFINITY, f64::min)
    } else {
        0.0
    };
    let anchor_y = if active_sel.is_some() {
        target_nodes
            .iter()
            .map(|n| if n.y.is_finite() { n.y } else { 0.0 })
            .fold(f64::INFINITY, f64::min)
    } else {
        0.0
    };

    let mut positions = HashMap::new();
    let mut cursor_y = anchor_y;

    for comp in components {
        let comp_ids: HashSet<&str> = comp.iter().map(|n| n.id.as_str()).collect();
        let mut in_deg: HashMap<&str, usize> = comp.iter().map(|n| (n.id.as_str(), 0)).collect();
        for node in &comp {
            let mut seen_parents = HashSet::new();
            for e in &incoming[node.id.as_str()] {
                let src = e.from.node_id.as_str();
                if comp_ids.contains(src) && seen_parents.insert(src) {
                    *in_deg.get_mut(node.id.as_str()).unwrap() += 1;
                }
            }
        }

        let mut rank: HashMap<&str, i32> = HashMap::new();
        let mut ready: Vec<&NodeInstance> = comp
            .iter()
            .copied()
            .filter(|n| in_deg[n.id.as_str()] == 0)
            .collect();
        ready.sort_by(|a, b| {
            let ae = specs.get(&a.type_id).map(|s| s.entry).unwrap_or(false);
            let be = specs.get(&b.type_id).map(|s| s.entry).unwrap_or(false);
            be.cmp(&ae)
                .then_with(|| a.y.total_cmp(&b.y))
                .then_with(|| a.x.total_cmp(&b.x))
        });

        let mut remaining: HashSet<&str> = comp_ids.clone();
        let mut order: Vec<&NodeInstance> = Vec::with_capacity(comp.len());
        let mut ready_q: VecDeque<&NodeInstance> = ready.into_iter().collect();

        while !remaining.is_empty() {
            let next = match ready_q.pop_front() {
                Some(n) => n,
                None => {
                    let fallback = remaining
                        .iter()
                        .copied()
                        .min_by_key(|id| (in_deg[id], *id))
                        .unwrap();
                    by_id[fallback]
                }
            };
            if !remaining.remove(next.id.as_str()) {
                continue;
            }
            order.push(next);
            let cur_rank = *rank.get(next.id.as_str()).unwrap_or(&0);
            rank.insert(next.id.as_str(), cur_rank);
            for e in &outgoing[next.id.as_str()] {
                let dst = e.to.node_id.as_str();
                if !remaining.contains(dst) {
                    continue;
                }
                let entry = rank.entry(dst).or_insert(0);
                if cur_rank + 1 > *entry {
                    *entry = cur_rank + 1;
                }
                let deg = in_deg.get_mut(dst).unwrap();
                *deg = deg.saturating_sub(1);
                if *deg == 0 {
                    ready_q.push_back(by_id[dst]);
                }
            }
        }

        // Pull pure data sources closer to their earliest consumer
        for node in order.iter().rev() {
            let is_pure = specs
                .get(&node.type_id)
                .map(|s| s.mode == NodeMode::Pure)
                .unwrap_or(false);
            if !is_pure {
                continue;
            }
            let min_consumer = outgoing[node.id.as_str()]
                .iter()
                .filter(|e| comp_ids.contains(e.to.node_id.as_str()))
                .filter_map(|e| rank.get(e.to.node_id.as_str()).copied())
                .min();
            if let Some(min_r) = min_consumer {
                let cur_r = *rank.get(node.id.as_str()).unwrap_or(&0);
                if min_r > cur_r + 1 {
                    rank.insert(node.id.as_str(), min_r - 1);
                }
            }
        }

        let min_rank = comp
            .iter()
            .map(|n| *rank.get(n.id.as_str()).unwrap_or(&0))
            .min()
            .unwrap_or(0);
        let mut columns: HashMap<i32, Vec<&NodeInstance>> = HashMap::new();
        for node in &comp {
            let c = *rank.get(node.id.as_str()).unwrap_or(&0) - min_rank;
            columns.entry(c).or_default().push(*node);
        }
        let mut sorted_cols: Vec<i32> = columns.keys().copied().collect();
        sorted_cols.sort();

        let mut row_index: HashMap<&str, usize> = HashMap::new();
        for &c in &sorted_cols {
            let list = columns.get_mut(&c).unwrap();
            list.sort_by(|a, b| {
                let ae = exec_targets.contains(a.id.as_str())
                    || specs.get(&a.type_id).map(|s| s.entry).unwrap_or(false);
                let be = exec_targets.contains(b.id.as_str())
                    || specs.get(&b.type_id).map(|s| s.entry).unwrap_or(false);
                be.cmp(&ae).then_with(|| a.y.total_cmp(&b.y))
            });
            for (idx, n) in list.iter().enumerate() {
                row_index.insert(n.id.as_str(), idx);
            }
        }

        // Barycenter crossing reduction (3 sweeps)
        for _ in 0..3 {
            for &c in &sorted_cols {
                let list = columns.get_mut(&c).unwrap();
                let mut scores: HashMap<&str, f64> = HashMap::new();
                for node in list.iter() {
                    let mut sum = 0.0;
                    let mut cnt = 0usize;
                    for e in &incoming[node.id.as_str()] {
                        if let Some(&r) = row_index.get(e.from.node_id.as_str()) {
                            sum += r as f64;
                            cnt += 1;
                        }
                    }
                    for e in &outgoing[node.id.as_str()] {
                        if let Some(&r) = row_index.get(e.to.node_id.as_str()) {
                            sum += r as f64;
                            cnt += 1;
                        }
                    }
                    let avg = if cnt > 0 {
                        sum / (cnt as f64)
                    } else {
                        *row_index.get(node.id.as_str()).unwrap_or(&0) as f64
                    };
                    let is_exec = exec_targets.contains(node.id.as_str())
                        || specs.get(&node.type_id).map(|s| s.entry).unwrap_or(false);
                    scores.insert(node.id.as_str(), if is_exec { avg } else { 100.0 + avg });
                }
                list.sort_by(|a, b| scores[a.id.as_str()].total_cmp(&scores[b.id.as_str()]));
                for (idx, n) in list.iter().enumerate() {
                    row_index.insert(n.id.as_str(), idx);
                }
            }
        }

        let mut x = anchor_x;
        let mut max_bottom = cursor_y;
        for &c in &sorted_cols {
            let list = &columns[&c];
            let col_w = list
                .iter()
                .map(|n| sizes[n.id.as_str()].width)
                .fold(0.0_f64, f64::max);
            let mut y = cursor_y;
            for node in list {
                let sz = sizes[node.id.as_str()];
                positions.insert(
                    node.id.clone(),
                    (snap_grid(x, options.grid), snap_grid(y, options.grid)),
                );
                y += sz.height + options.row_gap;
            }
            if y - options.row_gap > max_bottom {
                max_bottom = y - options.row_gap;
            }
            x += col_w + options.col_gap;
        }
        cursor_y = max_bottom + options.comp_gap;
    }

    positions
}

/// Applies `auto_layout` positions directly onto a mutable node slice.
pub fn apply_auto_layout(
    nodes: &mut [NodeInstance],
    edges: &[Edge],
    specs: &HashMap<String, NodeSpec>,
) {
    let positions = auto_layout(nodes, edges, specs, None, LayoutOptions::default());
    for node in nodes.iter_mut() {
        if let Some(&(x, y)) = positions.get(&node.id) {
            node.x = x;
            node.y = y;
        }
    }
}
