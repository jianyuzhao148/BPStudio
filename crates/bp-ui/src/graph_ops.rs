//! Extended graph editing operations on `StudioModel` & `DocumentTab`:
//! - Active graph scope (root blueprint vs subgraph drill-down)
//! - Marquee rectangle multi-select & batch node dragging
//! - Copy / Paste / Duplicate / Select All
//! - Comment boxes (create, move, resize, rename, delete)
//! - Variables CRUD & variable Get/Set node insertion
//! - Subgraph creation, Ctrl+G selection collapse, drill-down & pin editing
//! - Native file watcher external-change reload & persistent encrypted settings

use crate::model::{DocumentTab, StudioModel};
use bp_core::ext_plugin::{ExternalPluginLaunch, StdioPluginProcess};
use bp_core::layout::{apply_auto_layout, estimate_node_size, snap_grid};
use bp_core::types::{Edge, NodeInstance, PinRef, PortSpec, SubgraphDef, VariableDef};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommentBox {
    pub id: String,
    pub title: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl CommentBox {
    pub fn from_value(v: &Value) -> Option<Self> {
        let obj = v.as_object()?;
        Some(Self {
            id: obj
                .get("id")
                .and_then(|s| s.as_str())
                .unwrap_or("comment")
                .to_string(),
            title: obj
                .get("title")
                .or_else(|| obj.get("text"))
                .and_then(|s| s.as_str())
                .unwrap_or("注释分组")
                .to_string(),
            x: obj.get("x").and_then(|n| n.as_f64()).unwrap_or(0.0),
            y: obj.get("y").and_then(|n| n.as_f64()).unwrap_or(0.0),
            width: obj
                .get("width")
                .or_else(|| obj.get("w"))
                .and_then(|n| n.as_f64())
                .unwrap_or(280.0)
                .max(160.0),
            height: obj
                .get("height")
                .or_else(|| obj.get("h"))
                .and_then(|n| n.as_f64())
                .unwrap_or(170.0)
                .max(96.0),
        })
    }

    pub fn to_value(&self) -> Value {
        json!({
            "id": self.id,
            "title": self.title,
            "x": self.x,
            "y": self.y,
            "width": self.width,
            "height": self.height,
        })
    }
}

#[derive(Debug, Clone)]
pub struct ClipboardPayload {
    pub nodes: Vec<NodeInstance>,
    pub edges: Vec<Edge>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarqueeMode {
    Replace,
    Add,
    Toggle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SettingsTab {
    Providers,
    Security,
    Plugins,
}

#[derive(Debug, Clone)]
pub struct ContextMenuState {
    pub screen_x: f32,
    pub screen_y: f32,
    pub world_x: f64,
    pub world_y: f64,
    pub query: String,
}

impl DocumentTab {
    pub fn active_subgraph(&self) -> Option<&SubgraphDef> {
        let sg_id = self.active_subgraph_id.as_deref()?;
        self.doc.subgraphs.iter().find(|s| s.id == sg_id)
    }

    pub fn active_nodes(&self) -> &[NodeInstance] {
        if let Some(sg) = self.active_subgraph() {
            &sg.nodes
        } else {
            &self.doc.nodes
        }
    }

    pub fn active_nodes_mut(&mut self) -> &mut Vec<NodeInstance> {
        if let Some(sg_id) = self.active_subgraph_id.clone() {
            if let Some(sg) = self.doc.subgraphs.iter_mut().find(|s| s.id == sg_id) {
                return &mut sg.nodes;
            }
        }
        &mut self.doc.nodes
    }

    pub fn active_edges(&self) -> &[Edge] {
        if let Some(sg) = self.active_subgraph() {
            &sg.edges
        } else {
            &self.doc.edges
        }
    }

    pub fn active_edges_mut(&mut self) -> &mut Vec<Edge> {
        if let Some(sg_id) = self.active_subgraph_id.clone() {
            if let Some(sg) = self.doc.subgraphs.iter_mut().find(|s| s.id == sg_id) {
                return &mut sg.edges;
            }
        }
        &mut self.doc.edges
    }

    pub fn active_comments(&self) -> Vec<CommentBox> {
        let raw = if let Some(sg) = self.active_subgraph() {
            &sg.comments
        } else {
            &self.doc.comments
        };
        raw.iter().filter_map(CommentBox::from_value).collect()
    }

    pub fn active_comments_mut(&mut self) -> &mut Vec<Value> {
        if let Some(sg_id) = self.active_subgraph_id.clone() {
            if let Some(sg) = self.doc.subgraphs.iter_mut().find(|s| s.id == sg_id) {
                return &mut sg.comments;
            }
        }
        &mut self.doc.comments
    }
}

impl StudioModel {
    pub fn select_all_active(&mut self) {
        if let Some(tab) = self.active_tab_mut() {
            let ids: HashSet<String> = tab.active_nodes().iter().map(|n| n.id.clone()).collect();
            tab.selected_nodes = ids;
        }
    }

    pub fn select_in_world_rect(
        &mut self,
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        mode: MarqueeMode,
    ) {
        let specs = self.registry.specs.clone();
        let rx0 = x1.min(x2);
        let ry0 = y1.min(y2);
        let rx1 = x1.max(x2);
        let ry1 = y1.max(y2);

        if let Some(tab) = self.active_tab_mut() {
            let hit: Vec<String> = tab
                .active_nodes()
                .iter()
                .filter(|n| {
                    let sz = estimate_node_size(n, specs.get(&n.type_id));
                    let nx1 = n.x + sz.width;
                    let ny1 = n.y + sz.height;
                    n.x <= rx1 && nx1 >= rx0 && n.y <= ry1 && ny1 >= ry0
                })
                .map(|n| n.id.clone())
                .collect();

            match mode {
                MarqueeMode::Replace => {
                    tab.selected_nodes = hit.into_iter().collect();
                }
                MarqueeMode::Add => {
                    for id in hit {
                        tab.selected_nodes.insert(id);
                    }
                }
                MarqueeMode::Toggle => {
                    for id in hit {
                        if !tab.selected_nodes.remove(&id) {
                            tab.selected_nodes.insert(id);
                        }
                    }
                }
            }
        }
    }

    pub fn move_nodes_batch(&mut self, positions: &[(String, f64, f64)]) {
        let snap = self.snap_to_grid;
        if let Some(tab) = self.active_tab_mut() {
            for (nid, x, y) in positions {
                if let Some(node) = tab.active_nodes_mut().iter_mut().find(|n| &n.id == nid) {
                    node.x = if snap { snap_grid(*x, 10.0) } else { *x };
                    node.y = if snap { snap_grid(*y, 10.0) } else { *y };
                }
            }
            tab.dirty = true;
        }
    }

    pub fn copy_selected(&mut self) -> usize {
        let payload = self.active_tab().and_then(|tab| {
            if tab.selected_nodes.is_empty() {
                return None;
            }
            let sel = &tab.selected_nodes;
            let nodes: Vec<NodeInstance> = tab
                .active_nodes()
                .iter()
                .filter(|n| sel.contains(&n.id))
                .cloned()
                .collect();
            let edges: Vec<Edge> = tab
                .active_edges()
                .iter()
                .filter(|e| sel.contains(&e.from.node_id) && sel.contains(&e.to.node_id))
                .cloned()
                .collect();
            Some(ClipboardPayload { nodes, edges })
        });
        if let Some(p) = payload {
            let count = p.nodes.len();
            self.clipboard = Some(p);
            self.toast = Some(format!("已复制 {} 个节点", count));
            count
        } else {
            0
        }
    }

    pub fn paste_clipboard(&mut self, offset: (f64, f64)) -> Vec<String> {
        let Some(clip) = self.clipboard.clone() else {
            return Vec::new();
        };
        let specs = self.registry.specs.clone();
        let snap = self.snap_to_grid;
        let Some(tab) = self.active_tab_mut() else {
            return Vec::new();
        };
        if clip.nodes.is_empty() {
            return Vec::new();
        }
        tab.push_undo();

        let mut existing: HashSet<String> = tab
            .active_nodes()
            .iter()
            .map(|n| n.id.clone())
            .collect();
        let mut id_map = HashMap::new();
        let mut inserted_ids = Vec::new();

        for orig in &clip.nodes {
            let base = orig.id.clone();
            let mut seq = 2usize;
            let mut next_id = format!("{}_copy", base);
            while existing.contains(&next_id) {
                next_id = format!("{}_copy_{}", base, seq);
                seq += 1;
            }
            existing.insert(next_id.clone());
            id_map.insert(orig.id.clone(), next_id.clone());

            let mut cloned = orig.clone();
            cloned.id = next_id.clone();
            cloned.x = if snap {
                snap_grid(orig.x + offset.0, 10.0)
            } else {
                orig.x + offset.0
            };
            cloned.y = if snap {
                snap_grid(orig.y + offset.1, 10.0)
            } else {
                orig.y + offset.1
            };
            tab.active_nodes_mut().push(cloned);
            inserted_ids.push(next_id);
        }

        for edge in &clip.edges {
            if let (Some(src), Some(dst)) =
                (id_map.get(&edge.from.node_id), id_map.get(&edge.to.node_id))
            {
                tab.active_edges_mut().push(Edge {
                    from: PinRef {
                        node_id: src.clone(),
                        pin_id: edge.from.pin_id.clone(),
                    },
                    to: PinRef {
                        node_id: dst.clone(),
                        pin_id: edge.to.pin_id.clone(),
                    },
                });
            }
        }

        tab.selected_nodes = inserted_ids.iter().cloned().collect();
        tab.recompute_diagnostics(&specs);
        self.toast = Some(format!("已粘贴 {} 个节点", inserted_ids.len()));
        inserted_ids
    }

    pub fn duplicate_selected(&mut self) -> Vec<String> {
        if self.copy_selected() == 0 {
            return Vec::new();
        }
        self.paste_clipboard((40.0, 40.0))
    }

    // -----------------------------------------------------------------------
    // Comment Boxes
    // -----------------------------------------------------------------------
    pub fn add_comment_box(&mut self, world_pos: Option<(f64, f64)>, title: Option<&str>) -> Option<String> {
        let specs = self.registry.specs.clone();
        let snap = self.snap_to_grid;
        let (vw, vh) = self.canvas_viewport_size;
        let tab = self.active_tab_mut()?;
        tab.push_undo();

        // If nodes are selected and no explicit pos given, wrap selected nodes nicely!
        let (x, y, w, h) = if world_pos.is_none() && !tab.selected_nodes.is_empty() {
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            for n in tab
                .active_nodes()
                .iter()
                .filter(|n| tab.selected_nodes.contains(&n.id))
            {
                let sz = estimate_node_size(n, specs.get(&n.type_id));
                min_x = min_x.min(n.x);
                min_y = min_y.min(n.y);
                max_x = max_x.max(n.x + sz.width);
                max_y = max_y.max(n.y + sz.height);
            }
            (
                min_x - 24.0,
                min_y - 46.0,
                (max_x - min_x + 48.0).max(220.0),
                (max_y - min_y + 72.0).max(140.0),
            )
        } else {
            let (rx, ry) = world_pos.unwrap_or_else(|| {
                let cx = ((vw * 0.35) - tab.pan_x) / tab.zoom;
                let cy = ((vh * 0.30) - tab.pan_y) / tab.zoom;
                (cx as f64, cy as f64)
            });
            (rx, ry, 300.0, 180.0)
        };

        let id = format!("comment_{}", &Uuid::new_v4().to_string()[..8]);
        let box_val = CommentBox {
            id: id.clone(),
            title: title.unwrap_or("注释分组").to_string(),
            x: if snap { snap_grid(x, 10.0) } else { x },
            y: if snap { snap_grid(y, 10.0) } else { y },
            width: w,
            height: h,
        };
        tab.active_comments_mut().push(box_val.to_value());
        self.toast = Some("已添加注释框".to_string());
        Some(id)
    }

    pub fn move_comment(&mut self, comment_id: &str, x: f64, y: f64) {
        let snap = self.snap_to_grid;
        if let Some(tab) = self.active_tab_mut() {
            for item in tab.active_comments_mut().iter_mut() {
                if item.get("id").and_then(|v| v.as_str()) == Some(comment_id) {
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("x".to_string(), json!(if snap { snap_grid(x, 10.0) } else { x }));
                        obj.insert("y".to_string(), json!(if snap { snap_grid(y, 10.0) } else { y }));
                    }
                    tab.dirty = true;
                    break;
                }
            }
        }
    }

    pub fn resize_comment(&mut self, comment_id: &str, w: f64, h: f64) {
        if let Some(tab) = self.active_tab_mut() {
            for item in tab.active_comments_mut().iter_mut() {
                if item.get("id").and_then(|v| v.as_str()) == Some(comment_id) {
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("width".to_string(), json!(w.max(160.0)));
                        obj.insert("height".to_string(), json!(h.max(96.0)));
                    }
                    tab.dirty = true;
                    break;
                }
            }
        }
    }

    pub fn rename_comment(&mut self, comment_id: &str, title: &str) {
        if let Some(tab) = self.active_tab_mut() {
            for item in tab.active_comments_mut().iter_mut() {
                if item.get("id").and_then(|v| v.as_str()) == Some(comment_id) {
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("title".to_string(), Value::String(title.to_string()));
                    }
                    tab.dirty = true;
                    break;
                }
            }
        }
    }

    pub fn delete_comment(&mut self, comment_id: &str) {
        if let Some(tab) = self.active_tab_mut() {
            tab.push_undo();
            tab.active_comments_mut()
                .retain(|v| v.get("id").and_then(|s| s.as_str()) != Some(comment_id));
        }
    }

    // -----------------------------------------------------------------------
    // Variables CRUD + Variable Get/Set nodes
    // -----------------------------------------------------------------------
    pub fn add_variable(&mut self, name: Option<&str>, var_type: &str) -> Result<String, String> {
        let specs = self.registry.specs.clone();
        let tab = self
            .active_tab_mut()
            .ok_or_else(|| "当前未打开蓝图".to_string())?;
        tab.push_undo();
        let idx = tab.doc.variables.len() + 1;
        let var_id = format!("var_{}", &Uuid::new_v4().to_string()[..6]);
        let var_name = name
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("变量{}", idx));
        let default_value = match var_type {
            "Number" => json!(0),
            "Boolean" => json!(false),
            "JSON" | "Record" | "XML" => json!({}),
            t if t.ends_with("[]") => json!([]),
            _ => json!(""),
        };
        tab.doc.variables.push(VariableDef {
            id: var_id.clone(),
            name: var_name.clone(),
            var_type: var_type.to_string(),
            default_value,
        });
        tab.recompute_diagnostics(&specs);
        self.toast = Some(format!("已新增变量「{}」({})", var_name, var_type));
        Ok(var_id)
    }

    pub fn cycle_variable_type(&mut self, var_id: &str) {
        const TYPES: &[&str] = &["Text", "Number", "Boolean", "JSON", "Text[]", "File", "Image"];
        let specs = self.registry.specs.clone();
        if let Some(tab) = self.active_tab_mut() {
            tab.push_undo();
            if let Some(v) = tab.doc.variables.iter_mut().find(|v| v.id == var_id) {
                let pos = TYPES.iter().position(|&t| t == v.var_type).unwrap_or(0);
                let next = TYPES[(pos + 1) % TYPES.len()];
                v.var_type = next.to_string();
                v.default_value = match next {
                    "Number" => json!(0),
                    "Boolean" => json!(false),
                    "JSON" => json!({}),
                    t if t.ends_with("[]") => json!([]),
                    _ => json!(""),
                };
            }
            tab.recompute_diagnostics(&specs);
        }
    }

    pub fn delete_variable(&mut self, var_id: &str) {
        let specs = self.registry.specs.clone();
        if let Some(tab) = self.active_tab_mut() {
            tab.push_undo();
            tab.doc.variables.retain(|v| v.id != var_id);
            tab.recompute_diagnostics(&specs);
        }
    }

    pub fn add_variable_node(&mut self, var_id: &str, access: &str) -> Result<String, String> {
        let type_id = if access == "set" {
            "data.variable.set"
        } else {
            "data.variable.get"
        };
        let node_id = self.add_node_by_type(type_id, None)?;
        self.set_node_config(&node_id, "variableId", Value::String(var_id.to_string()))?;
        Ok(node_id)
    }

    // -----------------------------------------------------------------------
    // Subgraphs: Create, Collapse Selection (Ctrl+G), Enter/Exit, Pins
    // -----------------------------------------------------------------------
    pub fn create_subgraph(&mut self, name: Option<&str>) -> Result<String, String> {
        let specs = self.registry.specs.clone();
        let tab = self
            .active_tab_mut()
            .ok_or_else(|| "当前未打开蓝图".to_string())?;
        tab.push_undo();
        let idx = tab.doc.subgraphs.len() + 1;
        let sg_id = format!("sg_{}", &Uuid::new_v4().to_string()[..6]);
        let sg_name = name
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("子蓝图 {}", idx));

        let sg = SubgraphDef {
            id: sg_id.clone(),
            name: sg_name.clone(),
            description: None,
            inputs: vec![PortSpec::new("input", "输入", "Text")],
            outputs: vec![PortSpec::new("output", "输出", "Text")],
            nodes: vec![
                NodeInstance {
                    id: "sg_in".to_string(),
                    type_id: "subgraph.input".to_string(),
                    version: 1,
                    x: 40.0,
                    y: 80.0,
                    name: None,
                    breakpoint: None,
                    config: Map::new(),
                    custom: Vec::new(),
                    pin_labels: None,
                    extra: Map::new(),
                },
                NodeInstance {
                    id: "sg_out".to_string(),
                    type_id: "subgraph.output".to_string(),
                    version: 1,
                    x: 420.0,
                    y: 80.0,
                    name: None,
                    breakpoint: None,
                    config: Map::new(),
                    custom: Vec::new(),
                    pin_labels: None,
                    extra: Map::new(),
                },
            ],
            edges: vec![Edge {
                from: PinRef {
                    node_id: "sg_in".to_string(),
                    pin_id: "done".to_string(),
                },
                to: PinRef {
                    node_id: "sg_out".to_string(),
                    pin_id: "in".to_string(),
                },
            }],
            variables: Vec::new(),
            comments: Vec::new(),
        };
        tab.doc.subgraphs.push(sg);
        tab.recompute_diagnostics(&specs);
        self.toast = Some(format!("已新建子蓝图「{}」", sg_name));
        Ok(sg_id)
    }

    pub fn add_subgraph_call_node(&mut self, sg_id: &str) -> Result<String, String> {
        let sg_name = self
            .active_tab()
            .and_then(|t| t.doc.subgraphs.iter().find(|s| s.id == sg_id))
            .map(|s| s.name.clone())
            .ok_or_else(|| format!("找不到子蓝图：{}", sg_id))?;
        let node_id = self.add_node_by_type("flow.subgraph", None)?;
        self.set_node_config(&node_id, "subgraphId", Value::String(sg_id.to_string()))?;
        if let Some(tab) = self.active_tab_mut() {
            if let Some(n) = tab.active_nodes_mut().iter_mut().find(|n| n.id == node_id) {
                n.name = Some(sg_name);
            }
        }
        Ok(node_id)
    }

    pub fn enter_subgraph(&mut self, sg_id: &str) -> Result<(), String> {
        let exists = self
            .active_tab()
            .map(|t| t.doc.subgraphs.iter().any(|s| s.id == sg_id))
            .unwrap_or(false);
        if !exists {
            return Err(format!("找不到子蓝图：{}", sg_id));
        }
        self.context_menu = None;
        if let Some(tab) = self.active_tab_mut() {
            tab.active_subgraph_id = Some(sg_id.to_string());
            tab.selected_nodes.clear();
            tab.pending_wire = None;
        }
        self.fit_canvas();
        Ok(())
    }

    pub fn exit_subgraph(&mut self) {
        self.context_menu = None;
        if let Some(tab) = self.active_tab_mut() {
            if tab.active_subgraph_id.take().is_some() {
                tab.selected_nodes.clear();
                tab.pending_wire = None;
            }
        }
        self.fit_canvas();
    }

    pub fn add_subgraph_pin(
        &mut self,
        sg_id: &str,
        is_output: bool,
        label: &str,
        port_type: &str,
    ) -> Result<String, String> {
        let specs = self.registry.specs.clone();
        let tab = self
            .active_tab_mut()
            .ok_or_else(|| "当前未打开蓝图".to_string())?;
        tab.push_undo();
        let sg = tab
            .doc
            .subgraphs
            .iter_mut()
            .find(|s| s.id == sg_id)
            .ok_or_else(|| "找不到子蓝图".to_string())?;
        let list = if is_output {
            &mut sg.outputs
        } else {
            &mut sg.inputs
        };
        let pin_id = format!(
            "{}_{}",
            if is_output { "out" } else { "in" },
            list.len() + 1
        );
        let pin_label = if label.trim().is_empty() {
            pin_id.clone()
        } else {
            label.trim().to_string()
        };
        list.push(PortSpec::new(&pin_id, &pin_label, port_type));
        tab.recompute_diagnostics(&specs);
        Ok(pin_id)
    }

    /// Collapses the currently selected nodes (Ctrl+G) into a reusable `SubgraphDef` + `flow.subgraph` call node.
    pub fn collapse_selected_to_subgraph(&mut self) -> Result<String, String> {
        let specs = self.registry.specs.clone();
        let tab = self
            .active_tab_mut()
            .ok_or_else(|| "当前未打开蓝图".to_string())?;
        if tab.active_subgraph_id.is_some() {
            return Err("暂仅支持在主蓝图画布中一键折叠为子蓝图".to_string());
        }
        if tab.selected_nodes.is_empty() {
            return Err("请先选中至少一个节点后再按 Ctrl+G 折叠".to_string());
        }
        let sel = tab.selected_nodes.clone();
        for nid in &sel {
            if let Some(n) = tab.doc.nodes.iter().find(|n| &n.id == nid) {
                if specs.get(&n.type_id).map(|s| s.entry).unwrap_or(false) {
                    return Err("不能把入口节点（如开始/触发器）折叠进子蓝图".to_string());
                }
            }
        }

        tab.push_undo();

        let sg_idx = tab.doc.subgraphs.len() + 1;
        let sg_id = format!("sg_{}", &Uuid::new_v4().to_string()[..6]);
        let sg_name = format!("子蓝图 {}", sg_idx);
        let call_id = format!("call_{}", sg_id);

        let selected_nodes: Vec<NodeInstance> = tab
            .doc
            .nodes
            .iter()
            .filter(|n| sel.contains(&n.id))
            .cloned()
            .collect();
        let avg_x = selected_nodes.iter().map(|n| n.x).sum::<f64>() / (selected_nodes.len() as f64);
        let avg_y = selected_nodes.iter().map(|n| n.y).sum::<f64>() / (selected_nodes.len() as f64);

        let mut sg_nodes = selected_nodes;
        sg_nodes.insert(
            0,
            NodeInstance {
                id: "sg_in".to_string(),
                type_id: "subgraph.input".to_string(),
                version: 1,
                x: 0.0,
                y: 0.0,
                name: None,
                breakpoint: None,
                config: Map::new(),
                custom: Vec::new(),
                pin_labels: None,
                extra: Map::new(),
            },
        );
        sg_nodes.push(NodeInstance {
            id: "sg_out".to_string(),
            type_id: "subgraph.output".to_string(),
            version: 1,
            x: 0.0,
            y: 0.0,
            name: None,
            breakpoint: None,
            config: Map::new(),
            custom: Vec::new(),
            pin_labels: None,
            extra: Map::new(),
        });

        let mut sg_inputs: Vec<PortSpec> = Vec::new();
        let mut sg_outputs: Vec<PortSpec> = Vec::new();
        let mut sg_edges: Vec<Edge> = Vec::new();
        let mut new_outer_edges: Vec<Edge> = Vec::new();

        for edge in tab.doc.edges.clone() {
            let from_in = sel.contains(&edge.from.node_id);
            let to_in = sel.contains(&edge.to.node_id);
            match (from_in, to_in) {
                (true, true) => sg_edges.push(edge),
                (false, false) => new_outer_edges.push(edge),
                (false, true) => {
                    // Inbound boundary wire
                    let is_exec = tab
                        .doc
                        .nodes
                        .iter()
                        .find(|n| n.id == edge.from.node_id)
                        .and_then(|n| specs.get(&n.type_id))
                        .and_then(|s| s.outputs.iter().find(|p| p.id == edge.from.pin_id))
                        .map(|p| p.port_type == "Exec")
                        .unwrap_or(false);
                    if is_exec {
                        new_outer_edges.push(Edge {
                            from: edge.from,
                            to: PinRef {
                                node_id: call_id.clone(),
                                pin_id: "in".to_string(),
                            },
                        });
                        sg_edges.push(Edge {
                            from: PinRef {
                                node_id: "sg_in".to_string(),
                                pin_id: "done".to_string(),
                            },
                            to: edge.to,
                        });
                    } else {
                        let ptype = tab
                            .doc
                            .nodes
                            .iter()
                            .find(|n| n.id == edge.to.node_id)
                            .and_then(|n| specs.get(&n.type_id))
                            .and_then(|s| s.inputs.iter().find(|p| p.id == edge.to.pin_id))
                            .map(|p| p.port_type.clone())
                            .unwrap_or_else(|| "Any".to_string());
                        let pid = format!("in_{}", sg_inputs.len() + 1);
                        sg_inputs.push(PortSpec::new(&pid, &edge.to.pin_id, &ptype));
                        new_outer_edges.push(Edge {
                            from: edge.from,
                            to: PinRef {
                                node_id: call_id.clone(),
                                pin_id: pid.clone(),
                            },
                        });
                        sg_edges.push(Edge {
                            from: PinRef {
                                node_id: "sg_in".to_string(),
                                pin_id: pid,
                            },
                            to: edge.to,
                        });
                    }
                }
                (true, false) => {
                    // Outbound boundary wire
                    let is_exec = tab
                        .doc
                        .nodes
                        .iter()
                        .find(|n| n.id == edge.from.node_id)
                        .and_then(|n| specs.get(&n.type_id))
                        .and_then(|s| s.outputs.iter().find(|p| p.id == edge.from.pin_id))
                        .map(|p| p.port_type == "Exec")
                        .unwrap_or(false);
                    if is_exec {
                        sg_edges.push(Edge {
                            from: edge.from,
                            to: PinRef {
                                node_id: "sg_out".to_string(),
                                pin_id: "in".to_string(),
                            },
                        });
                        new_outer_edges.push(Edge {
                            from: PinRef {
                                node_id: call_id.clone(),
                                pin_id: "done".to_string(),
                            },
                            to: edge.to,
                        });
                    } else {
                        let ptype = tab
                            .doc
                            .nodes
                            .iter()
                            .find(|n| n.id == edge.from.node_id)
                            .and_then(|n| specs.get(&n.type_id))
                            .and_then(|s| s.outputs.iter().find(|p| p.id == edge.from.pin_id))
                            .map(|p| p.port_type.clone())
                            .unwrap_or_else(|| "Any".to_string());
                        let pid = format!("out_{}", sg_outputs.len() + 1);
                        sg_outputs.push(PortSpec::new(&pid, &edge.from.pin_id, &ptype));
                        sg_edges.push(Edge {
                            from: edge.from,
                            to: PinRef {
                                node_id: "sg_out".to_string(),
                                pin_id: pid.clone(),
                            },
                        });
                        new_outer_edges.push(Edge {
                            from: PinRef {
                                node_id: call_id.clone(),
                                pin_id: pid,
                            },
                            to: edge.to,
                        });
                    }
                }
            }
        }

        apply_auto_layout(&mut sg_nodes, &sg_edges, &specs);

        tab.doc.subgraphs.push(SubgraphDef {
            id: sg_id.clone(),
            name: sg_name.clone(),
            description: None,
            inputs: sg_inputs,
            outputs: sg_outputs,
            nodes: sg_nodes,
            edges: sg_edges,
            variables: Vec::new(),
            comments: Vec::new(),
        });

        // Remove collapsed nodes from outer graph and add single call node
        tab.doc.nodes.retain(|n| !sel.contains(&n.id));
        let mut call_cfg = Map::new();
        call_cfg.insert("subgraphId".to_string(), Value::String(sg_id.clone()));
        tab.doc.nodes.push(NodeInstance {
            id: call_id.clone(),
            type_id: "flow.subgraph".to_string(),
            version: 1,
            x: snap_grid(avg_x, 10.0),
            y: snap_grid(avg_y, 10.0),
            name: Some(sg_name.clone()),
            breakpoint: None,
            config: call_cfg,
            custom: Vec::new(),
            pin_labels: None,
            extra: Map::new(),
        });
        tab.doc.edges = new_outer_edges;
        tab.selected_nodes.clear();
        tab.selected_nodes.insert(call_id);
        tab.recompute_diagnostics(&specs);
        self.context_menu = None;
        self.toast = Some(format!("已折叠为子蓝图「{}」", sg_name));
        Ok(sg_id)
    }

    // -----------------------------------------------------------------------
    // Native Watcher External Reload & Persistent Settings / Plugins
    // -----------------------------------------------------------------------
    pub fn reload_active_tab_from_disk(&mut self) -> Result<(), String> {
        let specs = self.registry.specs.clone();
        let tab = self
            .active_tab_mut()
            .ok_or_else(|| "当前未打开蓝图".to_string())?;
        let path = tab
            .file_path
            .clone()
            .ok_or_else(|| "当前蓝图尚未关联磁盘文件".to_string())?;
        let source = std::fs::read_to_string(&path)
            .map_err(|e| format!("重新读取文件失败：{}", e))?;
        let doc = bp_core::script::compile_blueprint_script(&source, &specs, true)
            .map_err(|e| format!("解析更新后的 .bp.js 失败：{}", e))?;
        tab.push_undo();
        tab.doc = doc;
        tab.dirty = false;
        tab.external_change = None;
        tab.active_subgraph_id = None;
        tab.recompute_diagnostics(&specs);
        tab.push_log("info", None, format!("已从磁盘重新加载 · {}", path.display()));
        self.toast = Some("已从磁盘重新加载最新蓝图".to_string());
        Ok(())
    }

    pub fn save_settings_now(&mut self) -> Result<(), String> {
        self.settings.recent_files = self
            .recent_files
            .iter()
            .take(12)
            .map(|p| p.to_string_lossy().to_string())
            .collect();
        self.stores.save_settings_sync(&self.settings)?;
        self.toast = Some("设置已加密保存（Win32 DPAPI / AES-256-GCM）".to_string());
        Ok(())
    }

    pub fn spawn_external_plugin(
        model: &Arc<std::sync::Mutex<StudioModel>>,
        rt: &tokio::runtime::Handle,
        launch: ExternalPluginLaunch,
    ) {
        let model_c = model.clone();
        rt.spawn(async move {
            match StdioPluginProcess::spawn(launch.clone()).await {
                Ok(proc) => {
                    let plugin_name = proc.manifest.name.clone();
                    let node_count = proc.manifest.nodes.len();
                    let mut g = model_c.lock().unwrap();
                    let mut rebuilt = bp_core::builtins::create_builtin_registry();
                    g.loaded_plugins.push(proc);
                    for p in &g.loaded_plugins {
                        p.register_into(&mut rebuilt);
                    }
                    g.registry = Arc::new(rebuilt);
                    if !g
                        .settings
                        .external_plugins
                        .iter()
                        .any(|ep| ep.command == launch.command && ep.args == launch.args)
                    {
                        g.settings.external_plugins.push(launch);
                        let _ = g.stores.save_settings_sync(&g.settings);
                    }
                    g.toast = Some(format!(
                        "已加载外部插件「{}」（{} 个节点）",
                        plugin_name, node_count
                    ));
                    g.notify_repaint();
                }
                Err(err) => {
                    let mut g = model_c.lock().unwrap();
                    g.toast = Some(format!("加载外部插件失败：{}", err));
                    g.notify_repaint();
                }
            }
        });
    }
}
