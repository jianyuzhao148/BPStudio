//! Root GPUI `StudioApp` view state, keyboard/text editing state, drag state, and main layout assembly.

use crate::model::{
    spawn_active_tab_run, ActiveView, AppMenu, ConsoleTab, DocumentTab, InspectorTab, LibraryTab,
    StudioModel,
};
use crate::theme;
use gpui::{
    div, prelude::*, px, rgb, Context, FocusHandle, KeyDownEvent, MouseButton, MouseMoveEvent,
    MouseUpEvent, Render, ScrollDelta, ScrollEvent, Window,
};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone)]
pub enum DragMode {
    Pan {
        start_mouse_x: f32,
        start_mouse_y: f32,
        start_pan_x: f32,
        start_pan_y: f32,
    },
    MoveNode {
        node_id: String,
        start_mouse_x: f32,
        start_mouse_y: f32,
        start_node_x: f64,
        start_node_y: f64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TextEditTarget {
    LibrarySearch,
    NodeConfig { node_id: String, key: String },
    NodeName { node_id: String },
}

pub struct StudioApp {
    pub model: Arc<Mutex<StudioModel>>,
    pub rt: tokio::runtime::Handle,
    pub focus_handle: FocusHandle,
    pub drag_mode: Option<DragMode>,
    pub canvas_origin: Arc<Mutex<(f32, f32)>>,
    pub editing: Option<(TextEditTarget, String)>,
    pub collapsed_groups: std::collections::HashSet<String>,
}

impl StudioApp {
    pub fn new(
        model: Arc<Mutex<StudioModel>>,
        rt: tokio::runtime::Handle,
        cx: &mut Context<Self>,
    ) -> Self {
        let focus_handle = cx.focus_handle();

        // Event-driven wakeup channel from bp-core engine & AI debug server -> GPUI repaint (0% idle CPU)
        let wakeup = Arc::new(tokio::sync::Notify::new());
        let w_cb = wakeup.clone();
        {
            let mut g = model.lock().unwrap();
            g.repaint_cb = Some(Arc::new(move || {
                w_cb.notify_one();
            }));
        }

        cx.spawn(async move |this, cx| loop {
            wakeup.notified().await;
            let should_quit = this
                .update(cx, |view, cx| {
                    let q = view.model.lock().unwrap().quit_requested;
                    cx.notify();
                    q
                })
                .unwrap_or(true);
            if should_quit {
                let _ = cx.update(|cx| cx.quit());
                break;
            }
        })
        .detach();

        Self {
            model,
            rt,
            focus_handle,
            drag_mode: None,
            canvas_origin: Arc::new(Mutex::new((0.0, 0.0))),
            editing: None,
            collapsed_groups: std::collections::HashSet::new(),
        }
    }

    pub fn open_file_dialog(&mut self, cx: &mut Context<Self>) {
        if let Some(path) = rfd::FileDialog::new()
            .add_filter("BP Studio 蓝图 (.bp.js)", &["js"])
            .set_title("打开蓝图文件")
            .pick_file()
        {
            let mut g = self.model.lock().unwrap();
            if let Err(err) = g.open_blueprint_file(&path) {
                g.toast = Some(err);
            }
            cx.notify();
        }
    }

    pub fn save_file_dialog(&mut self, save_as: bool, cx: &mut Context<Self>) {
        let current_path = {
            let g = self.model.lock().unwrap();
            g.active_tab().and_then(|t| t.file_path.clone())
        };
        let target: Option<PathBuf> = if !save_as && current_path.is_some() {
            current_path
        } else {
            rfd::FileDialog::new()
                .add_filter("BP Studio 蓝图 (.bp.js)", &["bp.js", "js"])
                .set_file_name("workflow.bp.js")
                .set_title("保存蓝图")
                .save_file()
        };
        if let Some(dest) = target {
            let mut g = self.model.lock().unwrap();
            if let Err(err) = g.save_active_tab(Some(dest)) {
                g.toast = Some(err);
            }
            cx.notify();
        }
    }

    pub fn pick_workspace_dialog(&mut self, cx: &mut Context<Self>) {
        if let Some(dir) = rfd::FileDialog::new()
            .set_title("选择蓝图工作目录")
            .pick_folder()
        {
            let mut g = self.model.lock().unwrap();
            if let Some(tab) = g.active_tab_mut() {
                tab.workspace = Some(dir.clone());
                tab.push_log("info", None, format!("工作目录已设为 {}", dir.display()));
            }
            g.toast = Some(format!("工作目录：{}", dir.display()));
            g.open_menu = None;
            cx.notify();
        }
    }

    pub fn trigger_run_or_stop(&mut self, cx: &mut Context<Self>) {
        let is_running = self
            .model
            .lock()
            .unwrap()
            .active_tab()
            .map(|t| t.running)
            .unwrap_or(false);
        if is_running {
            self.model.lock().unwrap().stop_active_run();
        } else if let Err(err) = spawn_active_tab_run(self.model.clone(), &self.rt) {
            self.model.lock().unwrap().toast = Some(err);
        }
        cx.notify();
    }

    pub fn commit_active_edit(&mut self, cx: &mut Context<Self>) {
        if let Some((target, text)) = self.editing.take() {
            let mut g = self.model.lock().unwrap();
            match target {
                TextEditTarget::LibrarySearch => {
                    g.library_search = text;
                }
                TextEditTarget::NodeName { node_id } => {
                    if let Some(tab) = g.active_tab_mut() {
                        tab.push_undo();
                        if let Some(n) = tab.doc.nodes.iter_mut().find(|n| n.id == node_id) {
                            n.name = if text.trim().is_empty() {
                                None
                            } else {
                                Some(text.trim().to_string())
                            };
                        }
                    }
                }
                TextEditTarget::NodeConfig { node_id, key } => {
                    // Preserve number/boolean types when editing typed fields
                    let current = g
                        .active_tab()
                        .and_then(|t| t.doc.nodes.iter().find(|n| n.id == node_id))
                        .and_then(|n| n.config.get(&key))
                        .cloned();
                    let next_val = match current {
                        Some(Value::Number(_)) => text
                            .trim()
                            .parse::<f64>()
                            .ok()
                            .and_then(serde_json::Number::from_f64)
                            .map(Value::Number)
                            .unwrap_or(Value::String(text)),
                        Some(Value::Bool(_)) => Value::Bool(text.trim() == "true"),
                        _ => Value::String(text),
                    };
                    let _ = g.set_node_config(&node_id, &key, next_val);
                }
            }
            cx.notify();
        }
    }

    pub fn handle_key_down(&mut self, ev: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let key = ev.keystroke.key.as_str();
        let ctrl = ev.keystroke.modifiers.control || ev.keystroke.modifiers.platform;
        let shift = ev.keystroke.modifiers.shift;

        // If actively editing a text field, route typing there first
        if self.editing.is_some() {
            match key {
                "escape" => {
                    self.editing = None;
                    cx.notify();
                    return;
                }
                "enter" => {
                    self.commit_active_edit(cx);
                    return;
                }
                "backspace" => {
                    if let Some((ref target, ref mut buf)) = self.editing {
                        buf.pop();
                        if *target == TextEditTarget::LibrarySearch {
                            self.model.lock().unwrap().library_search = buf.clone();
                        }
                    }
                    cx.notify();
                    return;
                }
                _ => {
                    if !ctrl {
                        if let Some(ref ch) = ev.keystroke.key_char {
                            if !ch.is_empty() && !ch.chars().all(|c| c.is_control()) {
                                if let Some((ref target, ref mut buf)) = self.editing {
                                    buf.push_str(ch);
                                    if *target == TextEditTarget::LibrarySearch {
                                        self.model.lock().unwrap().library_search = buf.clone();
                                    }
                                }
                                cx.notify();
                                return;
                            }
                        }
                    }
                }
            }
        }

        // Global Studio shortcuts
        if ctrl && key == "t" {
            self.model.lock().unwrap().new_blank_tab();
            cx.notify();
            return;
        }
        if ctrl && key == "o" {
            self.open_file_dialog(cx);
            return;
        }
        if ctrl && key == "s" {
            self.save_file_dialog(shift, cx);
            return;
        }
        if ctrl && key == "z" && !shift {
            self.model.lock().unwrap().undo();
            cx.notify();
            return;
        }
        if ctrl && ((key == "z" && shift) || key == "y") {
            self.model.lock().unwrap().redo();
            cx.notify();
            return;
        }
        if ctrl && shift && key == "l" {
            self.model.lock().unwrap().auto_layout_active();
            cx.notify();
            return;
        }
        if shift && key == "c" {
            let mut g = self.model.lock().unwrap();
            g.script_drawer_open = !g.script_drawer_open;
            cx.notify();
            return;
        }
        if key == "delete" || key == "backspace" {
            self.model.lock().unwrap().delete_selected();
            cx.notify();
            return;
        }
        if key == "escape" {
            let mut g = self.model.lock().unwrap();
            g.open_menu = None;
            if let Some(tab) = g.active_tab_mut() {
                tab.pending_wire = None;
            }
            cx.notify();
        }
    }

    pub fn handle_global_mouse_move(
        &mut self,
        ev: &MouseMoveEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mx = f32::from(ev.position.x);
        let my = f32::from(ev.position.y);

        // Update live preview wire endpoint
        {
            let mut g = self.model.lock().unwrap();
            let (ox, oy) = *self.canvas_origin.lock().unwrap();
            if let Some(tab) = g.active_tab_mut() {
                if let Some(ref mut pw) = tab.pending_wire {
                    pw.cursor_world_x = (mx - ox - tab.pan_x) / tab.zoom;
                    pw.cursor_world_y = (my - oy - tab.pan_y) / tab.zoom;
                    cx.notify();
                }
            }
        }

        if let Some(ref mode) = self.drag_mode {
            match mode {
                DragMode::Pan {
                    start_mouse_x,
                    start_mouse_y,
                    start_pan_x,
                    start_pan_y,
                } => {
                    let dx = mx - *start_mouse_x;
                    let dy = my - *start_mouse_y;
                    let mut g = self.model.lock().unwrap();
                    if let Some(tab) = g.active_tab_mut() {
                        tab.pan_x = *start_pan_x + dx;
                        tab.pan_y = *start_pan_y + dy;
                    }
                    cx.notify();
                }
                DragMode::MoveNode {
                    node_id,
                    start_mouse_x,
                    start_mouse_y,
                    start_node_x,
                    start_node_y,
                } => {
                    let zoom = self
                        .model
                        .lock()
                        .unwrap()
                        .active_tab()
                        .map(|t| t.zoom)
                        .unwrap_or(1.0);
                    let dx = ((mx - *start_mouse_x) / zoom) as f64;
                    let dy = ((my - *start_mouse_y) / zoom) as f64;
                    let nid = node_id.clone();
                    self.model
                        .lock()
                        .unwrap()
                        .move_node(&nid, *start_node_x + dx, *start_node_y + dy);
                    cx.notify();
                }
            }
        }
    }

    pub fn handle_global_mouse_up(
        &mut self,
        _ev: &MouseUpEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.drag_mode.take().is_some() {
            cx.notify();
        }
    }

    pub fn handle_canvas_scroll(
        &mut self,
        ev: &ScrollEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let dy = match ev.delta {
            ScrollDelta::Lines(pt) => pt.y,
            ScrollDelta::Pixels(pt) => f32::from(pt.y) / 24.0,
        };
        if dy.abs() < 0.001 {
            return;
        }
        let factor = if dy > 0.0 { 1.1 } else { 1.0 / 1.1 };
        let (ox, oy) = *self.canvas_origin.lock().unwrap();
        let local_x = f32::from(ev.position.x) - ox;
        let local_y = f32::from(ev.position.y) - oy;
        let mut g = self.model.lock().unwrap();
        if let Some(tab) = g.active_tab_mut() {
            let old_zoom = tab.zoom;
            let new_zoom = (old_zoom * factor).clamp(0.3, 2.4);
            let world_x = (local_x - tab.pan_x) / old_zoom;
            let world_y = (local_y - tab.pan_y) / old_zoom;
            tab.zoom = new_zoom;
            tab.pan_x = local_x - world_x * new_zoom;
            tab.pan_y = local_y - world_y * new_zoom;
        }
        cx.notify();
    }
}

impl Render for StudioApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let win_bounds = window.bounds();
        let (active_view, library_open, inspector_open, toast, open_menu) = {
            let mut g = self.model.lock().unwrap();
            let est_w = f32::from(win_bounds.size.width)
                - if g.library_open { 226.0 } else { 0.0 }
                - if g.inspector_open { 302.0 } else { 0.0 };
            let est_h = f32::from(win_bounds.size.height)
                - 88.0
                - if g.console_open { 174.0 } else { 42.0 };
            g.canvas_viewport_size = (est_w.max(320.0), est_h.max(200.0));
            (
                g.active_view,
                g.library_open,
                g.inspector_open,
                g.toast.clone(),
                g.open_menu,
            )
        };

        let mut root = div()
            .id("bp-studio-root")
            .track_focus(&self.focus_handle)
            .flex()
            .flex_col()
            .size_full()
            .bg(rgb(theme::BG_BASE))
            .text_color(rgb(theme::TEXT_PRIMARY))
            .text_sm()
            .on_key_down(cx.listener(Self::handle_key_down))
            .on_mouse_move(cx.listener(Self::handle_global_mouse_move))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::handle_global_mouse_up))
            .on_mouse_up(MouseButton::Middle, cx.listener(Self::handle_global_mouse_up))
            .on_mouse_up(MouseButton::Right, cx.listener(Self::handle_global_mouse_up))
            .child(self.render_topbar(cx))
            .child(self.render_document_bar(cx));

        match active_view {
            ActiveView::Dashboard => {
                root = root.child(self.render_dashboard(cx));
            }
            ActiveView::Editor(_) => {
                let mut workspace = div().flex().flex_1().min_h(px(0.0)).w_full();
                if library_open {
                    workspace = workspace.child(self.render_library(cx));
                }
                workspace = workspace.child(
                    div()
                        .flex()
                        .flex_col()
                        .flex_1()
                        .min_w(px(0.0))
                        .min_h(px(0.0))
                        .child(self.render_canvas_panel(cx))
                        .children(self.render_review_bar(cx))
                        .child(self.render_console(cx)),
                );
                if inspector_open {
                    workspace = workspace.child(self.render_inspector(cx));
                }
                root = root.child(workspace);
            }
        }

        // Dropdown application menu popup overlay
        if let Some(menu) = open_menu {
            root = root.child(self.render_menu_popup(menu, cx));
        }

        // Bottom toast notification
        if let Some(msg) = toast {
            root = root.child(
                div()
                    .absolute()
                    .bottom(px(16.0))
                    .right(px(20.0))
                    .px(px(14.0))
                    .py(px(8.0))
                    .rounded(px(8.0))
                    .bg(rgb(0x272238))
                    .border_1()
                    .border_color(rgb(0x49415b))
                    .text_color(rgb(0xeee5ff))
                    .text_xs()
                    .child(msg),
            );
        }

        root
    }
}

/// Re-exports used by sibling UI modules.
pub fn tab_status_dot_color(tab: &DocumentTab) -> u32 {
    if tab.active_pause.is_some() {
        theme::PAUSED_AMBER
    } else if tab.running {
        theme::RUNNING_TEAL
    } else if tab.dirty {
        theme::ACCENT
    } else {
        theme::TEXT_DIM
    }
}

pub fn menu_label(menu: AppMenu) -> &'static str {
    match menu {
        AppMenu::File => "文件",
        AppMenu::Edit => "编辑",
        AppMenu::View => "视图",
        AppMenu::Run => "运行",
        AppMenu::Tools => "工具",
    }
}

pub fn library_tab_label(tab: LibraryTab) -> &'static str {
    match tab {
        LibraryTab::Nodes => "节点",
        LibraryTab::Variables => "变量",
        LibraryTab::Subgraphs => "子图",
    }
}

pub fn inspector_tab_label(tab: InspectorTab) -> &'static str {
    match tab {
        InspectorTab::Config => "属性",
        InspectorTab::Ports => "引脚",
        InspectorTab::Progress => "进度",
    }
}

pub fn console_tab_label(tab: ConsoleTab) -> &'static str {
    match tab {
        ConsoleTab::Log => "运行日志",
        ConsoleTab::Diagnostics => "问题诊断",
        ConsoleTab::History => "运行历史",
    }
}
