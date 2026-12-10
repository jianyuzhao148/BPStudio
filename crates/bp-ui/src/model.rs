//! Pure headless Studio editor & runtime state model.
//!
//! Kept completely decoupled from GPU/window handles so every editor command,
//! blueprint run, pause/resume gate, and AI debug-tree query can be tested
//! headlessly via `cargo test -p bp-ui`.

use crate::graph_ops::{ClipboardPayload, ContextMenuState, SettingsTab};
use bp_core::builtins::create_builtin_registry;
use bp_core::diagnostics::diagnose_document;
use bp_core::engine::{
    run_blueprint, CancelToken, CoreRegistry, PauseRequest, ResumeDecision, RunOptions,
};
use bp_core::ext_plugin::StdioPluginProcess;
use bp_core::layout::{apply_auto_layout, estimate_node_size, snap_grid};
use bp_core::ports::{infer_type_bindings, resolve_ports, types_compatible};
use bp_core::script::{
    compile_blueprint_script, decompile_blueprint_with_map, DecompileOutput,
};
use bp_core::storage::{default_user_data_dir, NativeSettings, NativeStores};
use bp_core::types::{BlueprintDoc, DiagnosticIssue, Edge, NodeInstance, NodeSpec, PinRef, ResolvedPorts};
use bp_core::watcher::{FileChangeKind, NativeFileWatcher};
use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActiveView {
    Dashboard,
    Editor(usize),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LibraryTab {
    Nodes,
    Variables,
    Subgraphs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InspectorTab {
    Config,
    Ports,
    Progress,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConsoleTab {
    Log,
    Diagnostics,
    History,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppMenu {
    File,
    Edit,
    View,
    Run,
    Tools,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub time: String,
    pub level: String,
    pub node_id: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunHistoryEntry {
    pub run_id: String,
    pub started_at: String,
    pub status: String,
    pub duration_ms: u128,
    pub node_count: usize,
    pub summary: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeRuntimeState {
    pub phase: String, // "idle" | "running" | "paused" | "completed" | "failed" | "stopped"
    pub active_step: i64,
    pub complete_steps: usize,
    pub total_steps: usize,
    pub visit: usize,
    pub last_detail: String,
    pub outputs: Map<String, Value>,
    pub error: Option<String>,
}

pub struct PendingPause {
    pub request: PauseRequest,
    pub responder: Option<oneshot::Sender<Result<ResumeDecision, String>>>,
}

#[derive(Debug, Clone)]
pub struct PendingWire {
    pub from_node_id: String,
    pub from_pin_id: String,
    pub from_is_output: bool,
    pub port_type: String,
    pub cursor_world_x: f32,
    pub cursor_world_y: f32,
}

pub struct DocumentTab {
    pub id: String,
    pub title: String,
    pub file_path: Option<PathBuf>,
    pub workspace: Option<PathBuf>,
    pub doc: BlueprintDoc,
    pub dirty: bool,
    pub undo_stack: Vec<BlueprintDoc>,
    pub redo_stack: Vec<BlueprintDoc>,
    pub pan_x: f32,
    pub pan_y: f32,
    pub zoom: f32,
    pub selected_nodes: HashSet<String>,
    pub node_states: HashMap<String, NodeRuntimeState>,
    pub traversed_edges: HashSet<String>,
    pub logs: Vec<LogEntry>,
    pub diagnostics: Vec<DiagnosticIssue>,
    pub run_history: Vec<RunHistoryEntry>,
    pub running: bool,
    pub last_run_status: String,
    pub cancel_token: Option<CancelToken>,
    pub active_pause: Option<PendingPause>,
    pub pending_wire: Option<PendingWire>,
    pub active_subgraph_id: Option<String>,
    pub external_change: Option<String>,
}

impl DocumentTab {
    pub fn new(doc: BlueprintDoc, file_path: Option<PathBuf>, specs: &HashMap<String, NodeSpec>) -> Self {
        let title = if doc.name.trim().is_empty() {
            file_path
                .as_deref()
                .and_then(|p| p.file_stem())
                .and_then(|s| s.to_str())
                .unwrap_or("未命名蓝图")
                .to_string()
        } else {
            doc.name.clone()
        };
        let workspace = file_path
            .as_deref()
            .and_then(|p| p.parent())
            .map(|p| p.to_path_buf());
        let diagnostics = diagnose_document(&doc, specs);
        Self {
            id: Uuid::new_v4().to_string(),
            title,
            file_path,
            workspace,
            doc,
            dirty: false,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
            pan_x: 64.0,
            pan_y: 124.0,
            zoom: 1.0,
            selected_nodes: HashSet::new(),
            node_states: HashMap::new(),
            traversed_edges: HashSet::new(),
            logs: Vec::new(),
            diagnostics,
            run_history: Vec::new(),
            running: false,
            last_run_status: "等待运行".to_string(),
            cancel_token: None,
            active_pause: None,
            pending_wire: None,
            active_subgraph_id: None,
            external_change: None,
        }
    }

    pub fn push_undo(&mut self) {
        self.undo_stack.push(self.doc.clone());
        if self.undo_stack.len() > 60 {
            self.undo_stack.remove(0);
        }
        self.redo_stack.clear();
        self.dirty = true;
    }

    pub fn recompute_diagnostics(&mut self, specs: &HashMap<String, NodeSpec>) {
        self.diagnostics = diagnose_document(&self.doc, specs);
    }

    pub fn push_log(&mut self, level: &str, node_id: Option<String>, msg: impl Into<String>) {
        self.logs.push(LogEntry {
            time: Local::now().format("%H:%M:%S").to_string(),
            level: level.to_string(),
            node_id,
            message: msg.into(),
        });
        if self.logs.len() > 600 {
            let excess = self.logs.len() - 600;
            self.logs.drain(0..excess);
        }
    }

    pub fn reset_runtime_visuals(&mut self) {
        self.node_states.clear();
        self.traversed_edges.clear();
    }

    pub fn edge_key(edge: &Edge) -> String {
        format!(
            "{}:{}->{}:{}",
            edge.from.node_id, edge.from.pin_id, edge.to.node_id, edge.to.pin_id
        )
    }

    pub fn primary_selected_node(&self) -> Option<&NodeInstance> {
        self.selected_nodes
            .iter()
            .next()
            .and_then(|id| self.active_nodes().iter().find(|n| &n.id == id))
    }
}

pub type RepaintCallback = Arc<dyn Fn() + Send + Sync>;

pub struct StudioModel {
    pub registry: Arc<CoreRegistry>,
    pub active_view: ActiveView,
    pub tabs: Vec<DocumentTab>,
    pub library_open: bool,
    pub library_tab: LibraryTab,
    pub library_search: String,
    pub inspector_open: bool,
    pub inspector_tab: InspectorTab,
    pub console_open: bool,
    pub console_tab: ConsoleTab,
    pub script_drawer_open: bool,
    pub script_include_meta: bool,
    pub audit_mode: bool,
    pub snap_to_grid: bool,
    pub open_menu: Option<AppMenu>,
    pub context_menu: Option<ContextMenuState>,
    pub clipboard: Option<ClipboardPayload>,
    pub stores: Arc<NativeStores>,
    pub settings: NativeSettings,
    pub settings_open: bool,
    pub settings_tab: SettingsTab,
    pub loaded_plugins: Vec<Arc<StdioPluginProcess>>,
    pub file_watcher: Option<NativeFileWatcher>,
    pub recent_files: Vec<PathBuf>,
    pub example_files: Vec<PathBuf>,
    pub toast: Option<String>,
    pub canvas_viewport_size: (f32, f32),
    pub repaint_cb: Option<RepaintCallback>,
    pub quit_requested: bool,
}

/// Resolves a node's effective ports including variable bindings, subgraph definitions, and generic inference.
pub fn resolve_node_ports(
    node: &NodeInstance,
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    binding: Option<&str>,
    active_sg: Option<&bp_core::types::SubgraphDef>,
) -> ResolvedPorts {
    let fallback = NodeSpec {
        id: node.type_id.clone(),
        label: node.name.clone().unwrap_or_else(|| node.type_id.clone()),
        missing: true,
        ..NodeSpec::default()
    };
    let spec = specs.get(&node.type_id).unwrap_or(&fallback);
    let var = node
        .config
        .get("variableId")
        .and_then(|v| v.as_str())
        .and_then(|id| doc.variables.iter().find(|v| v.id == id));
    let sg = node
        .config
        .get("subgraphId")
        .and_then(|v| v.as_str())
        .and_then(|id| doc.subgraphs.iter().find(|s| s.id == id))
        .or(active_sg);
    resolve_ports(node, spec, var, binding, sg, Some(doc))
}

impl StudioModel {
    pub fn new() -> Self {
        Self::with_user_data_dir(default_user_data_dir())
    }

    pub fn with_user_data_dir(user_data_dir: PathBuf) -> Self {
        let registry = Arc::new(create_builtin_registry());
        let starter_doc = build_welcome_blueprint(&registry.specs);
        let starter_tab = DocumentTab::new(starter_doc, None, &registry.specs);
        let example_files = discover_example_blueprints();
        let stores = Arc::new(NativeStores::new(&user_data_dir));
        let settings = stores.load_settings_sync();
        let recent_files: Vec<PathBuf> = settings
            .recent_files
            .iter()
            .map(PathBuf::from)
            .filter(|p| p.exists())
            .collect();

        Self {
            registry,
            active_view: ActiveView::Editor(0),
            tabs: vec![starter_tab],
            library_open: true,
            library_tab: LibraryTab::Nodes,
            library_search: String::new(),
            inspector_open: true,
            inspector_tab: InspectorTab::Config,
            console_open: true,
            console_tab: ConsoleTab::Log,
            script_drawer_open: false,
            script_include_meta: false,
            audit_mode: false,
            snap_to_grid: true,
            open_menu: None,
            context_menu: None,
            clipboard: None,
            stores,
            settings,
            settings_open: false,
            settings_tab: SettingsTab::Providers,
            loaded_plugins: Vec::new(),
            file_watcher: None,
            recent_files,
            example_files,
            toast: None,
            canvas_viewport_size: (900.0, 560.0),
            repaint_cb: None,
            quit_requested: false,
        }
    }

    /// Attaches a cross-platform `bp_core::watcher::NativeFileWatcher` to detect external `.bp.js` edits.
    pub fn attach_watcher(model: &Arc<Mutex<StudioModel>>) {
        let model_cb = model.clone();
        if let Ok(watcher) = NativeFileWatcher::new(Arc::new(move |evt| {
            let mut g = model_cb.lock().unwrap();
            if let Some(tab) = g.tabs.iter_mut().find(|t| t.id == evt.tab_id) {
                let msg = match evt.kind {
                    FileChangeKind::Modified => "磁盘上的 .bp.js 已被外部编辑器修改",
                    FileChangeKind::Deleted => "磁盘上的 .bp.js 已被外部删除或移动",
                };
                tab.external_change = Some(msg.to_string());
                tab.push_log("warn", None, msg);
            }
            g.notify_repaint();
        })) {
            let mut g = model.lock().unwrap();
            for tab in &g.tabs {
                if let Some(ref p) = tab.file_path {
                    let _ = watcher.watch_tab(&tab.id, p, None);
                }
            }
            g.file_watcher = Some(watcher);
        }
    }

    pub fn notify_repaint(&self) {
        if let Some(cb) = &self.repaint_cb {
            cb();
        }
    }

    pub fn active_tab(&self) -> Option<&DocumentTab> {
        match self.active_view {
            ActiveView::Editor(idx) => self.tabs.get(idx),
            ActiveView::Dashboard => None,
        }
    }

    pub fn active_tab_mut(&mut self) -> Option<&mut DocumentTab> {
        match self.active_view {
            ActiveView::Editor(idx) => self.tabs.get_mut(idx),
            ActiveView::Dashboard => None,
        }
    }

    #[allow(dead_code)]
    pub fn active_tab_index(&self) -> Option<usize> {
        match self.active_view {
            ActiveView::Editor(idx) if idx < self.tabs.len() => Some(idx),
            _ => None,
        }
    }

    /// Groups all visible catalog nodes by `group`, filtered by search query.
    pub fn filtered_catalog_groups(&self) -> BTreeMap<String, Vec<NodeSpec>> {
        let q = self.library_search.trim().to_lowercase();
        let mut groups: BTreeMap<String, Vec<NodeSpec>> = BTreeMap::new();
        for spec in self.registry.specs.values() {
            if spec.hidden {
                continue;
            }
            if !q.is_empty()
                && !spec.label.to_lowercase().contains(&q)
                && !spec.id.to_lowercase().contains(&q)
                && !spec
                    .group
                    .as_deref()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&q)
            {
                continue;
            }
            let g = spec.group.clone().unwrap_or_else(|| "其他".to_string());
            groups.entry(g).or_default().push(spec.clone());
        }
        for list in groups.values_mut() {
            list.sort_by(|a, b| a.id.cmp(&b.id));
        }
        groups
    }

    pub fn new_blank_tab(&mut self) -> usize {
        let idx = self.tabs.len() + 1;
        let doc = BlueprintDoc {
            format_version: 1,
            name: format!("新建蓝图 {}", idx),
            description: None,
            demo: None,
            locked: None,
            nodes: vec![NodeInstance {
                id: "start".to_string(),
                type_id: "flow.start".to_string(),
                version: 1,
                x: 80.0,
                y: 120.0,
                name: None,
                breakpoint: None,
                config: Map::new(),
                custom: Vec::new(),
                pin_labels: None,
                extra: Map::new(),
            }],
            edges: Vec::new(),
            variables: Vec::new(),
            comments: Vec::new(),
            subgraphs: Vec::new(),
            inputs: Vec::new(),
            outputs: Vec::new(),
            plugins: Vec::new(),
            extra: Map::new(),
        };
        let tab = DocumentTab::new(doc, None, &self.registry.specs);
        self.tabs.push(tab);
        let new_idx = self.tabs.len() - 1;
        self.active_view = ActiveView::Editor(new_idx);
        self.open_menu = None;
        self.toast = Some(format!("已新建蓝图 #{}", idx));
        new_idx
    }

    pub fn open_blueprint_file(&mut self, path: &Path) -> Result<usize, String> {
        // Focus existing tab if already open
        if let Some(pos) = self
            .tabs
            .iter()
            .position(|t| t.file_path.as_deref() == Some(path))
        {
            self.active_view = ActiveView::Editor(pos);
            return Ok(pos);
        }
        let source = std::fs::read_to_string(path)
            .map_err(|e| format!("读取蓝图文件失败：{}", e))?;
        let mut doc = compile_blueprint_script(&source, &self.registry.specs, true)
            .map_err(|e| format!("解析 .bp.js 蓝图失败：{}", e))?;
        if doc.nodes.iter().all(|n| n.x == 0.0 && n.y == 0.0) && doc.nodes.len() > 1 {
            apply_auto_layout(&mut doc.nodes, &doc.edges, &self.registry.specs);
        }
        let mut tab = DocumentTab::new(doc, Some(path.to_path_buf()), &self.registry.specs);
        tab.push_log(
            "info",
            None,
            format!("已打开蓝图 · {}", path.display()),
        );
        let tab_id = tab.id.clone();
        self.tabs.push(tab);
        let idx = self.tabs.len() - 1;
        self.active_view = ActiveView::Editor(idx);
        self.open_menu = None;
        if let Some(ref w) = self.file_watcher {
            let _ = w.watch_tab(&tab_id, path, None);
        }
        if !self.recent_files.contains(&path.to_path_buf()) {
            self.recent_files.insert(0, path.to_path_buf());
            self.recent_files.truncate(12);
            let _ = self.save_settings_now();
        }
        self.toast = Some(format!(
            "已打开 {}",
            path.file_name().and_then(|s| s.to_str()).unwrap_or("蓝图")
        ));
        Ok(idx)
    }

    pub fn save_active_tab(&mut self, target_path: Option<PathBuf>) -> Result<PathBuf, String> {
        let specs = self.registry.specs.clone();
        let (dest, tab_id, script) = {
            let tab = self
                .active_tab_mut()
                .ok_or_else(|| "当前未选中蓝图标签页".to_string())?;
            let dest = target_path
                .or_else(|| tab.file_path.clone())
                .ok_or_else(|| "尚未指定保存路径".to_string())?;
            let script = decompile_blueprint_with_map(&tab.doc, &specs, true).script;
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("创建目录失败：{}", e))?;
            }
            std::fs::write(&dest, &script)
                .map_err(|e| format!("写入蓝图文件失败：{}", e))?;
            tab.file_path = Some(dest.clone());
            tab.workspace = dest.parent().map(|p| p.to_path_buf());
            tab.dirty = false;
            tab.external_change = None;
            tab.push_log("good", None, format!("已保存到 {}", dest.display()));
            (dest, tab.id.clone(), script)
        };
        if let Some(ref w) = self.file_watcher {
            let _ = w.watch_tab(&tab_id, &dest, Some(bp_core::watcher::sha256_text(&script)));
        }
        if !self.recent_files.contains(&dest) {
            self.recent_files.insert(0, dest.clone());
            self.recent_files.truncate(12);
            let _ = self.save_settings_now();
        }
        self.toast = Some(format!("已保存 {}", dest.display()));
        Ok(dest)
    }

    pub fn close_tab(&mut self, index: usize) {
        if index >= self.tabs.len() {
            return;
        }
        let tab_id = self.tabs[index].id.clone();
        if let Some(ref w) = self.file_watcher {
            w.unwatch_tab(&tab_id);
        }
        if let Some(tok) = &self.tabs[index].cancel_token {
            tok.cancel();
        }
        self.tabs.remove(index);
        if self.tabs.is_empty() {
            self.active_view = ActiveView::Dashboard;
        } else if let ActiveView::Editor(cur) = self.active_view {
            if cur >= self.tabs.len() {
                self.active_view = ActiveView::Editor(self.tabs.len() - 1);
            } else if cur > index {
                self.active_view = ActiveView::Editor(cur - 1);
            }
        }
    }

    pub fn add_node_by_type(&mut self, type_id: &str, world_pos: Option<(f64, f64)>) -> Result<String, String> {
        let spec = self
            .registry
            .specs
            .get(type_id)
            .cloned()
            .ok_or_else(|| format!("未知节点类型：{}", type_id))?;
        let specs = self.registry.specs.clone();
        let snap = self.snap_to_grid;
        let (vw, vh) = self.canvas_viewport_size;
        let tab = self
            .active_tab_mut()
            .ok_or_else(|| "请先打开一个蓝图标签页".to_string())?;

        tab.push_undo();
        let prefix = type_id.replace('.', "_").replace('-', "_");
        let existing_len = tab.active_nodes().len();
        let mut seq = existing_len + 1;
        let mut node_id = format!("{}_{}", prefix, seq);
        while tab.active_nodes().iter().any(|n| n.id == node_id) {
            seq += 1;
            node_id = format!("{}_{}", prefix, seq);
        }

        let (raw_x, raw_y) = world_pos.unwrap_or_else(|| {
            let offset = (existing_len % 6) as f32 * 26.0;
            let cx = ((vw * 0.42) - tab.pan_x) / tab.zoom + offset;
            let cy = ((vh * 0.35) - tab.pan_y) / tab.zoom + offset;
            (cx as f64, cy as f64)
        });
        let x = if snap { snap_grid(raw_x, 10.0) } else { raw_x };
        let y = if snap { snap_grid(raw_y, 10.0) } else { raw_y };

        tab.active_nodes_mut().push(NodeInstance {
            id: node_id.clone(),
            type_id: spec.id.clone(),
            version: spec.version,
            x,
            y,
            name: None,
            breakpoint: None,
            config: spec.defaults.clone(),
            custom: Vec::new(),
            pin_labels: None,
            extra: Map::new(),
        });
        tab.selected_nodes.clear();
        tab.selected_nodes.insert(node_id.clone());
        tab.recompute_diagnostics(&specs);
        self.toast = Some(format!("已添加节点「{}」", spec.label));
        Ok(node_id)
    }

    pub fn move_node(&mut self, node_id: &str, x: f64, y: f64) {
        let snap = self.snap_to_grid;
        if let Some(tab) = self.active_tab_mut() {
            if let Some(n) = tab.active_nodes_mut().iter_mut().find(|n| n.id == node_id) {
                n.x = if snap { snap_grid(x, 10.0) } else { x };
                n.y = if snap { snap_grid(y, 10.0) } else { y };
                tab.dirty = true;
            }
        }
    }

    pub fn connect_pins(&mut self, from: PinRef, to: PinRef) -> Result<(), String> {
        if from.node_id == to.node_id {
            return Err("不能将节点连接到自身".to_string());
        }
        let specs = self.registry.specs.clone();
        let tab = self
            .active_tab_mut()
            .ok_or_else(|| "当前未打开蓝图".to_string())?;

        let bindings = infer_type_bindings(
            tab.active_nodes(),
            tab.active_edges(),
            &tab.doc.variables,
            &tab.doc.subgraphs,
            &specs,
            tab.active_subgraph(),
            Some(&tab.doc),
        );
        let src_node = tab
            .active_nodes()
            .iter()
            .find(|n| n.id == from.node_id)
            .ok_or_else(|| "找不到源节点".to_string())?;
        let dst_node = tab
            .active_nodes()
            .iter()
            .find(|n| n.id == to.node_id)
            .ok_or_else(|| "找不到目标节点".to_string())?;
        let src_ports = resolve_node_ports(
            src_node,
            &tab.doc,
            &specs,
            bindings.get(&src_node.id).map(|s| s.as_str()),
            tab.active_subgraph(),
        );
        let dst_ports = resolve_node_ports(
            dst_node,
            &tab.doc,
            &specs,
            bindings.get(&dst_node.id).map(|s| s.as_str()),
            tab.active_subgraph(),
        );
        let out_pin = src_ports
            .outputs
            .iter()
            .find(|p| p.id == from.pin_id)
            .ok_or_else(|| format!("找不到输出引脚 {}", from.pin_id))?;
        let in_pin = dst_ports
            .inputs
            .iter()
            .find(|p| p.id == to.pin_id)
            .ok_or_else(|| format!("找不到输入引脚 {}", to.pin_id))?;

        if !types_compatible(&out_pin.port_type, &in_pin.port_type) {
            return Err(format!(
                "类型不兼容：{} → {}",
                out_pin.port_type, in_pin.port_type
            ));
        }

        if tab
            .active_edges()
            .iter()
            .any(|e| e.from == from && e.to == to)
        {
            return Ok(());
        }

        tab.push_undo();
        if !in_pin.multiple.unwrap_or(false) {
            tab.active_edges_mut().retain(|e| e.to != to);
        }
        if out_pin.port_type == "Exec" && !out_pin.multiple.unwrap_or(false) {
            tab.active_edges_mut().retain(|e| e.from != from);
        }
        tab.active_edges_mut().push(Edge { from, to });
        tab.recompute_diagnostics(&specs);
        Ok(())
    }

    pub fn disconnect_pin(&mut self, node_id: &str, pin_id: &str, is_output: bool) {
        let specs = self.registry.specs.clone();
        if let Some(tab) = self.active_tab_mut() {
            let before = tab.active_edges().len();
            if is_output {
                tab.active_edges_mut()
                    .retain(|e| !(e.from.node_id == node_id && e.from.pin_id == pin_id));
            } else {
                tab.active_edges_mut()
                    .retain(|e| !(e.to.node_id == node_id && e.to.pin_id == pin_id));
            }
            if tab.active_edges().len() != before {
                tab.dirty = true;
                tab.recompute_diagnostics(&specs);
            }
        }
    }

    pub fn delete_selected(&mut self) {
        let specs = self.registry.specs.clone();
        if let Some(tab) = self.active_tab_mut() {
            if tab.selected_nodes.is_empty() {
                return;
            }
            tab.push_undo();
            let sel = tab.selected_nodes.clone();
            tab.active_nodes_mut().retain(|n| !sel.contains(&n.id));
            tab.active_edges_mut()
                .retain(|e| !sel.contains(&e.from.node_id) && !sel.contains(&e.to.node_id));
            tab.selected_nodes.clear();
            tab.recompute_diagnostics(&specs);
        }
    }

    pub fn set_node_config(&mut self, node_id: &str, key: &str, val: Value) -> Result<(), String> {
        let specs = self.registry.specs.clone();
        let tab = self
            .active_tab_mut()
            .ok_or_else(|| "当前未打开蓝图".to_string())?;
        let exists = tab.active_nodes().iter().any(|n| n.id == node_id);
        if !exists {
            return Err(format!("找不到节点 {}", node_id));
        }
        tab.push_undo();
        if let Some(node) = tab.active_nodes_mut().iter_mut().find(|n| n.id == node_id) {
            node.config.insert(key.to_string(), val);
        }
        tab.recompute_diagnostics(&specs);
        Ok(())
    }

    pub fn toggle_node_breakpoint(&mut self, node_id: &str) {
        if let Some(tab) = self.active_tab_mut() {
            if let Some(node) = tab.active_nodes_mut().iter_mut().find(|n| n.id == node_id) {
                let next = !node.breakpoint.unwrap_or(false);
                node.breakpoint = if next { Some(true) } else { None };
                tab.dirty = true;
            }
        }
    }

    pub fn auto_layout_active(&mut self) {
        let specs = self.registry.specs.clone();
        if let Some(tab) = self.active_tab_mut() {
            tab.push_undo();
            if let Some(sg_id) = tab.active_subgraph_id.clone() {
                if let Some(sg) = tab.doc.subgraphs.iter_mut().find(|s| s.id == sg_id) {
                    apply_auto_layout(&mut sg.nodes, &sg.edges, &specs);
                }
            } else {
                apply_auto_layout(&mut tab.doc.nodes, &tab.doc.edges, &specs);
            }
            self.fit_canvas();
            self.toast = Some("已一键整理蓝图布局".to_string());
        }
    }

    pub fn fit_canvas(&mut self) {
        let specs = self.registry.specs.clone();
        let (vw, vh) = self.canvas_viewport_size;
        if let Some(tab) = self.active_tab_mut() {
            let nodes_snapshot: Vec<NodeInstance> = tab.active_nodes().to_vec();
            if nodes_snapshot.is_empty() {
                tab.pan_x = 64.0;
                tab.pan_y = 124.0;
                tab.zoom = 1.0;
                return;
            }
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            for n in &nodes_snapshot {
                let sz = estimate_node_size(n, specs.get(&n.type_id));
                min_x = min_x.min(n.x);
                min_y = min_y.min(n.y);
                max_x = max_x.max(n.x + sz.width);
                max_y = max_y.max(n.y + sz.height);
            }
            let gw = (max_x - min_x).max(160.0) as f32;
            let gh = (max_y - min_y).max(120.0) as f32;
            let pad_x = 80.0;
            let pad_top = 112.0;
            let pad_bottom = 64.0;
            let avail_w = (vw - pad_x * 2.0).max(200.0);
            let avail_h = (vh - pad_top - pad_bottom).max(160.0);
            let zoom = (avail_w / gw).min(avail_h / gh).clamp(0.45, 1.15);
            tab.zoom = zoom;
            tab.pan_x = (vw - gw * zoom) * 0.5 - (min_x as f32) * zoom;
            tab.pan_y = pad_top + (avail_h - gh * zoom) * 0.5 - (min_y as f32) * zoom;
        }
    }

    pub fn undo(&mut self) {
        let specs = self.registry.specs.clone();
        if let Some(tab) = self.active_tab_mut() {
            if let Some(prev) = tab.undo_stack.pop() {
                tab.redo_stack.push(tab.doc.clone());
                tab.doc = prev;
                tab.recompute_diagnostics(&specs);
            }
        }
    }

    pub fn redo(&mut self) {
        let specs = self.registry.specs.clone();
        if let Some(tab) = self.active_tab_mut() {
            if let Some(next) = tab.redo_stack.pop() {
                tab.undo_stack.push(tab.doc.clone());
                tab.doc = next;
                tab.recompute_diagnostics(&specs);
            }
        }
    }

    pub fn decompile_active_script(&self) -> Option<DecompileOutput> {
        let tab = self.active_tab()?;
        Some(decompile_blueprint_with_map(
            &tab.doc,
            &self.registry.specs,
            self.script_include_meta,
        ))
    }

    pub fn resolve_active_pause(&mut self, approve: bool, comment: String) -> bool {
        if let Some(tab) = self.active_tab_mut() {
            if let Some(mut pause) = tab.active_pause.take() {
                if let Some(tx) = pause.responder.take() {
                    let _ = tx.send(Ok(ResumeDecision {
                        pause_id: pause.request.pause_id,
                        action: if approve { "resume" } else { "reject" }.to_string(),
                        comment,
                        step_over: false,
                        override_value: None,
                    }));
                    return true;
                }
            }
        }
        false
    }

    pub fn stop_active_run(&mut self) -> bool {
        if let Some(tab) = self.active_tab_mut() {
            if let Some(tok) = &tab.cancel_token {
                tok.cancel();
                tab.last_run_status = "正在停止…".to_string();
                tab.push_log("warn", None, "已请求停止当前蓝图运行");
                return true;
            }
        }
        false
    }

    /// Structured JSON snapshot for AI automation & inspection (`GET /debug/state`).
    pub fn build_debug_state_json(&self) -> Value {
        let tabs_json: Vec<Value> = self
            .tabs
            .iter()
            .enumerate()
            .map(|(idx, t)| {
                json!({
                    "index": idx,
                    "id": t.id,
                    "title": t.title,
                    "filePath": t.file_path.as_ref().map(|p| p.to_string_lossy().to_string()),
                    "dirty": t.dirty,
                    "running": t.running,
                    "lastRunStatus": t.last_run_status,
                    "nodeCount": t.doc.nodes.len(),
                    "edgeCount": t.doc.edges.len(),
                    "diagnosticCount": t.diagnostics.len(),
                    "logCount": t.logs.len(),
                    "zoom": t.zoom,
                    "pan": [t.pan_x, t.pan_y],
                    "selectedNodes": t.selected_nodes.iter().cloned().collect::<Vec<_>>(),
                    "hasPendingPause": t.active_pause.is_some(),
                })
            })
            .collect();

        let active_detail = self.active_tab().map(|t| {
            json!({
                "id": t.id,
                "title": t.title,
                "activeSubgraphId": t.active_subgraph_id,
                "externalChange": t.external_change,
                "nodes": t.active_nodes().iter().map(|n| json!({
                    "id": n.id,
                    "typeId": n.type_id,
                    "name": n.name,
                    "x": n.x,
                    "y": n.y,
                    "config": n.config,
                    "runtime": t.node_states.get(&n.id),
                })).collect::<Vec<_>>(),
                "edges": t.active_edges(),
                "comments": t.active_comments(),
                "variables": t.doc.variables,
                "subgraphs": t.doc.subgraphs.iter().map(|s| json!({
                    "id": s.id,
                    "name": s.name,
                    "nodeCount": s.nodes.len(),
                })).collect::<Vec<_>>(),
                "diagnostics": t.diagnostics,
                "logs": t.logs.iter().rev().take(30).cloned().collect::<Vec<_>>(),
                "history": t.run_history,
                "pendingPause": t.active_pause.as_ref().map(|p| &p.request),
            })
        });

        json!({
            "app": "bp-studio-gpui",
            "activeView": match self.active_view {
                ActiveView::Dashboard => json!("dashboard"),
                ActiveView::Editor(i) => json!({ "editor": i }),
            },
            "catalogCount": self.registry.specs.len(),
            "panels": {
                "libraryOpen": self.library_open,
                "libraryTab": self.library_tab,
                "inspectorOpen": self.inspector_open,
                "inspectorTab": self.inspector_tab,
                "consoleOpen": self.console_open,
                "consoleTab": self.console_tab,
                "scriptDrawerOpen": self.script_drawer_open,
                "settingsOpen": self.settings_open,
                "contextMenuOpen": self.context_menu.is_some(),
                "auditMode": self.audit_mode,
                "snapToGrid": self.snap_to_grid,
            },
            "toast": self.toast,
            "tabs": tabs_json,
            "activeTab": active_detail,
        })
    }

    /// Semantic accessibility & bounding-box tree (`GET /debug/tree`) for AI UI verification.
    pub fn build_debug_tree_json(&self) -> Value {
        let mut children = vec![
            json!({ "testId": "topbar", "role": "banner", "label": "BP Studio Topbar" }),
            json!({
                "testId": "document-tabs",
                "role": "tablist",
                "tabs": self.tabs.iter().enumerate().map(|(i, t)| json!({
                    "testId": format!("tab-{}", i),
                    "role": "tab",
                    "label": t.title,
                    "selected": self.active_view == ActiveView::Editor(i),
                    "running": t.running,
                    "dirty": t.dirty,
                })).collect::<Vec<_>>()
            }),
        ];

        match self.active_view {
            ActiveView::Dashboard => {
                children.push(json!({
                    "testId": "dashboard-view",
                    "role": "region",
                    "label": "蓝图看板",
                    "openTabs": self.tabs.len(),
                    "exampleBlueprints": self.example_files.iter().map(|p| p.to_string_lossy().to_string()).collect::<Vec<_>>(),
                }));
            }
            ActiveView::Editor(_) => {
                if let Some(tab) = self.active_tab() {
                    let canvas_nodes: Vec<Value> = tab
                        .doc
                        .nodes
                        .iter()
                        .map(|n| {
                            let sp = self.registry.specs.get(&n.type_id);
                            let sz = estimate_node_size(n, sp);
                            let sx = (n.x as f32) * tab.zoom + tab.pan_x;
                            let sy = (n.y as f32) * tab.zoom + tab.pan_y;
                            let sw = (sz.width as f32) * tab.zoom;
                            let sh = (sz.height as f32) * tab.zoom;
                            json!({
                                "testId": format!("node-{}", n.id),
                                "role": "node",
                                "nodeId": n.id,
                                "typeId": n.type_id,
                                "label": n.name.as_deref().unwrap_or_else(|| sp.map(|s| s.label.as_str()).unwrap_or(&n.type_id)),
                                "selected": tab.selected_nodes.contains(&n.id),
                                "phase": tab.node_states.get(&n.id).map(|s| s.phase.as_str()).unwrap_or("idle"),
                                "worldBounds": { "x": n.x, "y": n.y, "w": sz.width, "h": sz.height },
                                "screenBounds": { "x": sx, "y": sy, "w": sw, "h": sh },
                            })
                        })
                        .collect();

                    children.push(json!({
                        "testId": "workspace",
                        "role": "main",
                        "libraryVisible": self.library_open,
                        "inspectorVisible": self.inspector_open,
                        "consoleVisible": self.console_open,
                        "scriptDrawerVisible": self.script_drawer_open,
                        "canvas": {
                            "testId": "canvas-viewport",
                            "zoom": tab.zoom,
                            "pan": [tab.pan_x, tab.pan_y],
                            "nodes": canvas_nodes,
                            "edgeCount": tab.doc.edges.len(),
                        },
                        "runButton": {
                            "testId": "btn-run",
                            "role": "button",
                            "label": if tab.running { "停止运行" } else { "运行蓝图" },
                            "running": tab.running,
                        },
                        "reviewBar": tab.active_pause.as_ref().map(|p| json!({
                            "testId": "review-bar",
                            "role": "alertdialog",
                            "title": p.request.title,
                            "note": p.request.note,
                        })),
                    }));
                }
            }
        }

        json!({
            "testId": "bp-studio-root",
            "role": "application",
            "name": "BP Studio (GPUI Native)",
            "children": children,
        })
    }
}

/// Spawns a native pure-Rust `bp_core::engine::run_blueprint` execution for the active tab,
/// streaming every engine event live into `model` and waking the GPUI window on each update.
pub fn spawn_active_tab_run(
    model: Arc<Mutex<StudioModel>>,
    rt: &tokio::runtime::Handle,
) -> Result<String, String> {
    let (tab_id, doc, registry, workspace, cancel, ai_providers, exec_env_allowlist) = {
        let mut g = model.lock().unwrap();
        let registry = g.registry.clone();
        let ai_providers = g.settings.to_runtime_ai_providers();
        let exec_env_allowlist = g.settings.exec_env_allowlist.clone();
        let tab = g
            .active_tab_mut()
            .ok_or_else(|| "当前没有打开的蓝图标签页".to_string())?;
        if tab.running {
            return Err("该蓝图正在运行中".to_string());
        }
        let cancel = CancelToken::new();
        tab.reset_runtime_visuals();
        tab.running = true;
        tab.last_run_status = "运行中…".to_string();
        tab.cancel_token = Some(cancel.clone());
        tab.push_log("info", None, format!("开始原生纯 Rust 运行 · {}", tab.title));
        let res = (
            tab.id.clone(),
            tab.doc.clone(),
            registry,
            tab.workspace.clone().or_else(|| std::env::current_dir().ok()),
            cancel,
            ai_providers,
            exec_env_allowlist,
        );
        g.notify_repaint();
        res
    };

    let run_id = Uuid::new_v4().to_string();
    let run_id_ret = run_id.clone();
    let model_ev = model.clone();
    let tab_id_ev = tab_id.clone();

    let on_event = Arc::new(move |evt: Value| {
        let mut g = model_ev.lock().unwrap();
        if let Some(tab) = g.tabs.iter_mut().find(|t| t.id == tab_id_ev) {
            let etype = evt.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match etype {
                "log" => {
                    let level = evt.get("level").and_then(|v| v.as_str()).unwrap_or("info");
                    let msg = evt.get("message").and_then(|v| v.as_str()).unwrap_or("");
                    let nid = evt
                        .get("nodeId")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    tab.push_log(level, nid, msg.to_string());
                }
                "edge" => {
                    if let (Some(fnid), Some(fpid), Some(tnid), Some(tpid)) = (
                        evt.pointer("/from/nodeId").and_then(|v| v.as_str()),
                        evt.pointer("/from/pinId").and_then(|v| v.as_str()),
                        evt.pointer("/to/nodeId").and_then(|v| v.as_str()),
                        evt.pointer("/to/pinId").and_then(|v| v.as_str()),
                    ) {
                        tab.traversed_edges
                            .insert(format!("{}:{}->{}:{}", fnid, fpid, tnid, tpid));
                    }
                }
                "node" => {
                    if let Some(nid) = evt.get("nodeId").and_then(|v| v.as_str()) {
                        let st = evt.get("state");
                        let phase = st
                            .and_then(|s| s.get("phase"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("idle")
                            .to_string();
                        let entry = tab.node_states.entry(nid.to_string()).or_default();
                        entry.phase = phase;
                        if let Some(a) = st.and_then(|s| s.get("active")).and_then(|v| v.as_i64()) {
                            entry.active_step = a;
                        }
                        if let Some(c) = st.and_then(|s| s.get("complete")).and_then(|v| v.as_u64())
                        {
                            entry.complete_steps = c as usize;
                        }
                        if let Some(steps) =
                            st.and_then(|s| s.get("steps")).and_then(|v| v.as_array())
                        {
                            entry.total_steps = steps.len();
                            if let Some(detail) = steps.iter().rev().find_map(|s| {
                                s.get("detail")
                                    .and_then(|d| d.as_str())
                                    .filter(|d| !d.is_empty())
                            }) {
                                entry.last_detail = detail.to_string();
                            }
                        }
                        if let Some(v) = st.and_then(|s| s.get("visit")).and_then(|v| v.as_u64()) {
                            entry.visit = v as usize;
                        }
                        if let Some(outs) = st
                            .and_then(|s| s.get("outputs"))
                            .and_then(|v| v.as_object())
                        {
                            entry.outputs = outs.clone();
                        }
                        if let Some(err) = st.and_then(|s| s.get("error")).and_then(|v| v.as_str())
                        {
                            entry.error = Some(err.to_string());
                        }
                    }
                }
                "paused" => {
                    tab.last_run_status = "等待人工核查".to_string();
                }
                "resumed" => {
                    tab.last_run_status = "运行中…".to_string();
                }
                _ => {}
            }
        }
        g.notify_repaint();
    });

    let model_pause = model.clone();
    let tab_id_pause = tab_id.clone();
    let pause_handler: bp_core::engine::PauseHandler = Arc::new(move |req: PauseRequest| {
        let model_p = model_pause.clone();
        let tid_p = tab_id_pause.clone();
        Box::pin(async move {
            let (tx, rx) = oneshot::channel();
            {
                let mut g = model_p.lock().unwrap();
                if let Some(tab) = g.tabs.iter_mut().find(|t| t.id == tid_p) {
                    tab.active_pause = Some(PendingPause {
                        request: req,
                        responder: Some(tx),
                    });
                }
                g.notify_repaint();
            }
            rx.await
                .map_err(|_| "人工核查通道已关闭".to_string())?
        })
    });

    let model_done = model.clone();
    let started_at_str = Local::now().format("%H:%M:%S").to_string();
    let started_inst = std::time::Instant::now();
    let node_count = doc.nodes.len();

    rt.spawn(async move {
        let res = run_blueprint(
            &doc,
            registry,
            RunOptions {
                run_id: run_id.clone(),
                workspace,
                ai_providers,
                exec_env_allowlist,
                cancel,
                on_event,
                pause_handler: Some(pause_handler),
                ..Default::default()
            },
        )
        .await;

        let duration_ms = started_inst.elapsed().as_millis();
        let mut g = model_done.lock().unwrap();
        if let Some(tab) = g.tabs.iter_mut().find(|t| t.id == tab_id) {
            tab.running = false;
            tab.cancel_token = None;
            tab.active_pause = None;
            match res {
                Ok(out) => {
                    let status = if out.failures.is_empty() {
                        "completed"
                    } else {
                        "failed"
                    };
                    let summary = if out.failures.is_empty() {
                        format!("运行完成 · {} ms", duration_ms)
                    } else {
                        format!("存在 {} 个失败分支 · {} ms", out.failures.len(), duration_ms)
                    };
                    tab.last_run_status = summary.clone();
                    tab.push_log(
                        if out.failures.is_empty() { "good" } else { "warn" },
                        None,
                        summary.clone(),
                    );
                    tab.run_history.insert(
                        0,
                        RunHistoryEntry {
                            run_id,
                            started_at: started_at_str,
                            status: status.to_string(),
                            duration_ms,
                            node_count,
                            summary,
                        },
                    );
                }
                Err(err) => {
                    let msg = err.message();
                    tab.last_run_status = format!("运行失败 · {}", msg);
                    tab.push_log("error", None, format!("运行终止：{}", msg));
                    tab.run_history.insert(
                        0,
                        RunHistoryEntry {
                            run_id,
                            started_at: started_at_str,
                            status: "failed".to_string(),
                            duration_ms,
                            node_count,
                            summary: msg,
                        },
                    );
                }
            }
            tab.run_history.truncate(30);
        }
        g.notify_repaint();
    });

    Ok(run_id_ret)
}

/// Dispatches an AI automation action from `POST /debug/action` or headless tests.
pub fn dispatch_debug_action(
    model: &Arc<Mutex<StudioModel>>,
    rt: &tokio::runtime::Handle,
    action: &Value,
) -> Result<Value, String> {
    let kind = action
        .get("action")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "缺少 action 字段".to_string())?;

    let result = match kind {
        "switch_view" => {
            let mut g = model.lock().unwrap();
            match action.get("view").and_then(|v| v.as_str()) {
                Some("dashboard") => g.active_view = ActiveView::Dashboard,
                Some("editor") => {
                    let idx = action.get("tabIndex").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                    if idx < g.tabs.len() {
                        g.active_view = ActiveView::Editor(idx);
                    }
                }
                _ => return Err("无效的 view 参数".to_string()),
            }
            g.notify_repaint();
            json!({ "ok": true })
        }
        "new_tab" => {
            let mut g = model.lock().unwrap();
            let idx = g.new_blank_tab();
            g.notify_repaint();
            json!({ "ok": true, "tabIndex": idx })
        }
        "open_file" => {
            let path = action
                .get("path")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少 path 参数".to_string())?;
            let mut g = model.lock().unwrap();
            let idx = g.open_blueprint_file(Path::new(path))?;
            g.notify_repaint();
            json!({ "ok": true, "tabIndex": idx })
        }
        "save" => {
            let target = action
                .get("path")
                .and_then(|v| v.as_str())
                .map(PathBuf::from);
            let mut g = model.lock().unwrap();
            let saved = g.save_active_tab(target)?;
            g.notify_repaint();
            json!({ "ok": true, "path": saved.to_string_lossy().to_string() })
        }
        "add_node" => {
            let type_id = action
                .get("typeId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少 typeId 参数".to_string())?;
            let pos = match (
                action.get("x").and_then(|v| v.as_f64()),
                action.get("y").and_then(|v| v.as_f64()),
            ) {
                (Some(x), Some(y)) => Some((x, y)),
                _ => None,
            };
            let mut g = model.lock().unwrap();
            let id = g.add_node_by_type(type_id, pos)?;
            g.notify_repaint();
            json!({ "ok": true, "nodeId": id })
        }
        "select_node" => {
            let node_id = action
                .get("nodeId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut g = model.lock().unwrap();
            if let Some(tab) = g.active_tab_mut() {
                tab.selected_nodes.clear();
                if !node_id.is_empty() {
                    tab.selected_nodes.insert(node_id);
                }
            }
            g.notify_repaint();
            json!({ "ok": true })
        }
        "move_node" => {
            let node_id = action
                .get("nodeId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少 nodeId".to_string())?;
            let x = action.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let y = action.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let mut g = model.lock().unwrap();
            g.move_node(node_id, x, y);
            g.notify_repaint();
            json!({ "ok": true })
        }
        "connect" => {
            let from = PinRef {
                node_id: action
                    .pointer("/from/nodeId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 from.nodeId".to_string())?
                    .to_string(),
                pin_id: action
                    .pointer("/from/pinId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 from.pinId".to_string())?
                    .to_string(),
            };
            let to = PinRef {
                node_id: action
                    .pointer("/to/nodeId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 to.nodeId".to_string())?
                    .to_string(),
                pin_id: action
                    .pointer("/to/pinId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "缺少 to.pinId".to_string())?
                    .to_string(),
            };
            let mut g = model.lock().unwrap();
            g.connect_pins(from, to)?;
            g.notify_repaint();
            json!({ "ok": true })
        }
        "set_config" => {
            let node_id = action
                .get("nodeId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少 nodeId".to_string())?;
            let key = action
                .get("key")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少 key".to_string())?;
            let val = action.get("value").cloned().unwrap_or(Value::Null);
            let mut g = model.lock().unwrap();
            g.set_node_config(node_id, key, val)?;
            g.notify_repaint();
            json!({ "ok": true })
        }
        "delete_selected" => {
            let mut g = model.lock().unwrap();
            g.delete_selected();
            g.notify_repaint();
            json!({ "ok": true })
        }
        "auto_layout" => {
            let mut g = model.lock().unwrap();
            g.auto_layout_active();
            g.notify_repaint();
            json!({ "ok": true })
        }
        "fit_canvas" => {
            let mut g = model.lock().unwrap();
            g.fit_canvas();
            g.notify_repaint();
            json!({ "ok": true })
        }
        "toggle_library" => {
            let mut g = model.lock().unwrap();
            g.library_open = !g.library_open;
            g.notify_repaint();
            json!({ "ok": true, "libraryOpen": g.library_open })
        }
        "toggle_script_drawer" => {
            let mut g = model.lock().unwrap();
            g.script_drawer_open = !g.script_drawer_open;
            g.notify_repaint();
            json!({ "ok": true, "scriptDrawerOpen": g.script_drawer_open })
        }
        "toggle_console" => {
            let mut g = model.lock().unwrap();
            g.console_open = !g.console_open;
            g.notify_repaint();
            json!({ "ok": true, "consoleOpen": g.console_open })
        }
        "toggle_inspector" => {
            let mut g = model.lock().unwrap();
            g.inspector_open = !g.inspector_open;
            g.notify_repaint();
            json!({ "ok": true, "inspectorOpen": g.inspector_open })
        }
        "set_console_tab" => {
            let mut g = model.lock().unwrap();
            g.console_open = true;
            g.console_tab = match action.get("tab").and_then(|v| v.as_str()) {
                Some("diagnostics") => ConsoleTab::Diagnostics,
                Some("history") => ConsoleTab::History,
                _ => ConsoleTab::Log,
            };
            g.notify_repaint();
            json!({ "ok": true })
        }
        "set_inspector_tab" => {
            let mut g = model.lock().unwrap();
            g.inspector_open = true;
            g.inspector_tab = match action.get("tab").and_then(|v| v.as_str()) {
                Some("ports") => InspectorTab::Ports,
                Some("progress") => InspectorTab::Progress,
                _ => InspectorTab::Config,
            };
            g.notify_repaint();
            json!({ "ok": true })
        }
        "run" => {
            let run_id = spawn_active_tab_run(model.clone(), rt)?;
            json!({ "ok": true, "runId": run_id })
        }
        "stop" => {
            let mut g = model.lock().unwrap();
            let stopped = g.stop_active_run();
            g.notify_repaint();
            json!({ "ok": stopped })
        }
        "approve_pause" => {
            let comment = action
                .get("comment")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut g = model.lock().unwrap();
            let resolved = g.resolve_active_pause(true, comment);
            g.notify_repaint();
            json!({ "ok": resolved })
        }
        "reject_pause" => {
            let comment = action
                .get("comment")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let mut g = model.lock().unwrap();
            let resolved = g.resolve_active_pause(false, comment);
            g.notify_repaint();
            json!({ "ok": resolved })
        }
        "undo" => {
            let mut g = model.lock().unwrap();
            g.undo();
            g.notify_repaint();
            json!({ "ok": true })
        }
        "redo" => {
            let mut g = model.lock().unwrap();
            g.redo();
            g.notify_repaint();
            json!({ "ok": true })
        }
        "select_all" => {
            let mut g = model.lock().unwrap();
            g.select_all_active();
            g.notify_repaint();
            json!({ "ok": true })
        }
        "copy" => {
            let mut g = model.lock().unwrap();
            let count = g.copy_selected();
            g.notify_repaint();
            json!({ "ok": true, "copied": count })
        }
        "paste" => {
            let mut g = model.lock().unwrap();
            let ids = g.paste_clipboard((40.0, 40.0));
            g.notify_repaint();
            json!({ "ok": true, "nodeIds": ids })
        }
        "duplicate" => {
            let mut g = model.lock().unwrap();
            let ids = g.duplicate_selected();
            g.notify_repaint();
            json!({ "ok": true, "nodeIds": ids })
        }
        "add_comment" => {
            let title = action.get("title").and_then(|v| v.as_str());
            let mut g = model.lock().unwrap();
            let id = g.add_comment_box(None, title);
            g.notify_repaint();
            json!({ "ok": id.is_some(), "commentId": id })
        }
        "add_variable" => {
            let name = action.get("name").and_then(|v| v.as_str());
            let vtype = action.get("type").and_then(|v| v.as_str()).unwrap_or("Text");
            let mut g = model.lock().unwrap();
            let id = g.add_variable(name, vtype)?;
            g.notify_repaint();
            json!({ "ok": true, "variableId": id })
        }
        "add_variable_node" => {
            let var_id = action
                .get("variableId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少 variableId".to_string())?;
            let access = action.get("access").and_then(|v| v.as_str()).unwrap_or("get");
            let mut g = model.lock().unwrap();
            let id = g.add_variable_node(var_id, access)?;
            g.notify_repaint();
            json!({ "ok": true, "nodeId": id })
        }
        "create_subgraph" => {
            let name = action.get("name").and_then(|v| v.as_str());
            let mut g = model.lock().unwrap();
            let id = g.create_subgraph(name)?;
            g.notify_repaint();
            json!({ "ok": true, "subgraphId": id })
        }
        "collapse_subgraph" => {
            let mut g = model.lock().unwrap();
            let id = g.collapse_selected_to_subgraph()?;
            g.notify_repaint();
            json!({ "ok": true, "subgraphId": id })
        }
        "enter_subgraph" => {
            let sg_id = action
                .get("subgraphId")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少 subgraphId".to_string())?;
            let mut g = model.lock().unwrap();
            g.enter_subgraph(sg_id)?;
            g.notify_repaint();
            json!({ "ok": true })
        }
        "exit_subgraph" => {
            let mut g = model.lock().unwrap();
            g.exit_subgraph();
            g.notify_repaint();
            json!({ "ok": true })
        }
        "toggle_settings" => {
            let mut g = model.lock().unwrap();
            g.settings_open = !g.settings_open;
            g.notify_repaint();
            json!({ "ok": true, "settingsOpen": g.settings_open })
        }
        "set_settings_tab" => {
            let mut g = model.lock().unwrap();
            g.context_menu = None;
            g.settings_open = true;
            g.settings_tab = match action.get("tab").and_then(|v| v.as_str()) {
                Some("security") => SettingsTab::Security,
                Some("plugins") => SettingsTab::Plugins,
                _ => SettingsTab::Providers,
            };
            g.notify_repaint();
            json!({ "ok": true })
        }
        "open_context_menu" => {
            let sx = action.get("x").and_then(|v| v.as_f64()).unwrap_or(320.0) as f32;
            let sy = action.get("y").and_then(|v| v.as_f64()).unwrap_or(240.0) as f32;
            let mut g = model.lock().unwrap();
            let (wx, wy) = g
                .active_tab()
                .map(|t| (((sx - t.pan_x) / t.zoom) as f64, ((sy - t.pan_y) / t.zoom) as f64))
                .unwrap_or((120.0, 120.0));
            g.context_menu = Some(ContextMenuState {
                screen_x: sx,
                screen_y: sy,
                world_x: wx,
                world_y: wy,
                query: String::new(),
            });
            g.notify_repaint();
            json!({ "ok": true })
        }
        "reload_external" => {
            let mut g = model.lock().unwrap();
            g.reload_active_tab_from_disk()?;
            g.notify_repaint();
            json!({ "ok": true })
        }
        "quit" => {
            let mut g = model.lock().unwrap();
            g.quit_requested = true;
            g.notify_repaint();
            json!({ "ok": true })
        }
        other => return Err(format!("不支持的调试动作：{}", other)),
    };
    Ok(result)
}

/// Built-in starter blueprint showcasing pure-Rust `bp-core` execution (flow + Boa JS + template + log).
pub fn build_welcome_blueprint(specs: &HashMap<String, NodeSpec>) -> BlueprintDoc {
    let mut doc: BlueprintDoc = serde_json::from_value(json!({
        "formatVersion": 1,
        "name": "纯 Rust 原生蓝图示例",
        "description": "使用纯 Rust bp-core + Boa JS 沙箱直接执行，零 Node.js / 零 WebView",
        "nodes": [
            {
                "id": "start",
                "typeId": "flow.start",
                "version": 1,
                "x": 0,
                "y": 0,
                "config": {}
            },
            {
                "id": "input_text",
                "typeId": "data.text",
                "version": 1,
                "x": 0,
                "y": 0,
                "name": "输入数据",
                "config": { "text": "BP Studio GPUI Native" }
            },
            {
                "id": "transform",
                "typeId": "code.script",
                "version": 1,
                "x": 0,
                "y": 0,
                "name": "Boa JS 数据变换",
                "config": {
                    "language": "javascript",
                    "code": "const words = String(input || '').split(/\\s+/).filter(Boolean);\nlog('分析词数:', words.length);\nreturn { upper: String(input).toUpperCase(), words: words.length };"
                }
            },
            {
                "id": "pick_upper",
                "typeId": "json.get",
                "version": 1,
                "x": 0,
                "y": 0,
                "name": "提取结果",
                "config": { "path": "upper" }
            },
            {
                "id": "fmt",
                "typeId": "text.template",
                "version": 1,
                "x": 0,
                "y": 0,
                "name": "格式化摘要",
                "config": { "template": "✅ 纯 Rust 执行成功 → {{a}}" }
            },
            {
                "id": "log_out",
                "typeId": "debug.log",
                "version": 1,
                "x": 0,
                "y": 0,
                "name": "输出到控制台",
                "config": { "level": "info", "label": "输出" }
            }
        ],
        "edges": [
            { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "transform", "pinId": "in" } },
            { "from": { "nodeId": "input_text", "pinId": "text" }, "to": { "nodeId": "transform", "pinId": "input" } },
            { "from": { "nodeId": "transform", "pinId": "json" }, "to": { "nodeId": "pick_upper", "pinId": "source" } },
            { "from": { "nodeId": "pick_upper", "pinId": "text" }, "to": { "nodeId": "fmt", "pinId": "a" } },
            { "from": { "nodeId": "transform", "pinId": "done" }, "to": { "nodeId": "log_out", "pinId": "in" } },
            { "from": { "nodeId": "fmt", "pinId": "text" }, "to": { "nodeId": "log_out", "pinId": "value" } }
        ]
    }))
    .expect("starter blueprint json valid");

    apply_auto_layout(&mut doc.nodes, &doc.edges, specs);
    doc
}

fn discover_example_blueprints() -> Vec<PathBuf> {
    let mut found = Vec::new();
    let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let examples_dir = base.join("examples");
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        if let Ok(entries) = std::fs::read_dir(dir) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(&p, out);
                } else if p.to_string_lossy().ends_with(".bp.js") {
                    out.push(p);
                }
            }
        }
    }
    if examples_dir.is_dir() {
        walk(&examples_dir, &mut found);
    }
    found.sort();
    found
}
