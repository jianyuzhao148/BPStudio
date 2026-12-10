//! Studio chrome & side panels: Topbar, Menu Popup, Document Tabs, Dashboard, Library,
//! Inspector, .bp.js Script Drawer, Review Bar, and Console Dock.

use crate::app::{
    console_tab_label, inspector_tab_label, library_tab_label, menu_label, tab_status_dot_color,
    StudioApp, TextEditTarget,
};
use crate::field_meta::{field_display_label, field_widget_for, FieldWidget};
use crate::graph_ops::SettingsTab;
use crate::model::{resolve_node_ports, ActiveView, AppMenu, ConsoleTab, InspectorTab, LibraryTab};
use crate::theme;
use gpui::{div, prelude::*, px, rgb, Context, MouseButton, MouseDownEvent};
use serde_json::Value;

impl StudioApp {
    pub fn render_topbar(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let (open_menu, catalog_count, running_count, key_count, plugin_count) = {
            let g = self.model.lock().unwrap();
            let running = g.tabs.iter().filter(|t| t.running).count();
            let keys = g
                .settings
                .providers
                .iter()
                .filter(|p| !p.api_key.trim().is_empty())
                .count();
            (
                g.open_menu,
                g.registry.specs.len(),
                running,
                keys,
                g.loaded_plugins.len(),
            )
        };

        let menus = [
            AppMenu::File,
            AppMenu::Edit,
            AppMenu::View,
            AppMenu::Run,
            AppMenu::Tools,
        ];

        let mut bar = div()
            .flex()
            .items_center()
            .h(px(49.0))
            .w_full()
            .px(px(16.0))
            .gap(px(14.0))
            .bg(rgb(theme::BG_TOPBAR))
            .border_b_1()
            .border_color(rgb(theme::BORDER_LINE))
            // Brand
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(9.0))
                    .pr(px(14.0))
                    .border_r_1()
                    .border_color(rgb(0x30303b))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_center()
                            .w(px(28.0))
                            .h(px(28.0))
                            .rounded(px(7.0))
                            .bg(rgb(theme::ACCENT))
                            .text_color(rgb(theme::ACCENT_TEXT))
                            .text_xs()
                            .font_weight(gpui::FontWeight::BOLD)
                            .child("BP"),
                    )
                    .child(
                        div()
                            .text_size(px(15.0))
                            .font_weight(gpui::FontWeight::BOLD)
                            .text_color(rgb(theme::TEXT_PRIMARY))
                            .child("BP Studio"),
                    ),
            );

        // App menu buttons
        let mut menu_row = div().flex().items_center().gap(px(2.0));
        for m in menus {
            let is_open = open_menu == Some(m);
            menu_row = menu_row.child(
                div()
                    .flex()
                    .items_center()
                    .h(px(30.0))
                    .px(px(10.0))
                    .rounded(px(5.0))
                    .cursor_pointer()
                    .text_size(px(13.0))
                    .bg(rgb(if is_open { 0x292a35 } else { theme::BG_TOPBAR }))
                    .text_color(rgb(if is_open {
                        theme::TEXT_PRIMARY
                    } else {
                        theme::TEXT_MUTED
                    }))
                    .hover(|s| s.bg(rgb(0x292a35)).text_color(rgb(theme::TEXT_PRIMARY)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _win, cx| {
                            cx.stop_propagation();
                            let mut g = this.model.lock().unwrap();
                            g.open_menu = if g.open_menu == Some(m) { None } else { Some(m) };
                            cx.notify();
                        }),
                    )
                    .child(menu_label(m)),
            );
        }
        bar = bar.child(menu_row);

        // Right-side quick controls: Agent/Plugin settings + Live status pill
        let settings_label = if key_count > 0 || plugin_count > 0 {
            format!("⚙ 服务与插件 ({} Key / {} 插件)", key_count, plugin_count)
        } else {
            "⚙ Agent / 插件设置".to_string()
        };
        let badge_text = if running_count > 0 {
            format!("{} 个蓝图运行中 · 纯 Rust GPUI", running_count)
        } else {
            format!("纯 Rust GPUI · {} 节点 · 零 WebView", catalog_count)
        };
        bar = bar.child(
            div()
                .ml_auto()
                .flex()
                .items_center()
                .gap(px(8.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .h(px(28.0))
                        .px(px(10.0))
                        .rounded(px(99.0))
                        .bg(rgb(0x1f202c))
                        .border_1()
                        .border_color(rgb(0x36374b))
                        .cursor_pointer()
                        .text_xs()
                        .text_color(rgb(0xd7d4e6))
                        .hover(|s| s.bg(rgb(0x282a3b)).border_color(rgb(theme::DATA_PURPLE)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                cx.stop_propagation();
                                let mut g = this.model.lock().unwrap();
                                g.open_menu = None;
                                g.settings_open = true;
                                g.settings_tab = SettingsTab::Providers;
                                cx.notify();
                            }),
                        )
                        .child(settings_label),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(7.0))
                        .h(px(28.0))
                        .px(px(11.0))
                        .rounded(px(99.0))
                        .bg(rgb(0x191b25))
                        .border_1()
                        .border_color(rgb(0x2e3040))
                        .cursor_pointer()
                        .text_xs()
                        .text_color(rgb(0xcfcde0))
                        .hover(|s| s.bg(rgb(0x222434)).border_color(rgb(0x464962)))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                this.model.lock().unwrap().active_view = ActiveView::Dashboard;
                                cx.notify();
                            }),
                        )
                        .child(
                            div()
                                .w(px(7.0))
                                .h(px(7.0))
                                .rounded_full()
                                .bg(rgb(if running_count > 0 {
                                    theme::RUNNING_TEAL
                                } else {
                                    theme::DATA_PURPLE
                                })),
                        )
                        .child(badge_text),
                ),
        );

        bar
    }

    pub fn render_menu_popup(&mut self, menu: AppMenu, cx: &mut Context<Self>) -> impl IntoElement {
        let left_px = match menu {
            AppMenu::File => 148.0,
            AppMenu::Edit => 198.0,
            AppMenu::View => 248.0,
            AppMenu::Run => 298.0,
            AppMenu::Tools => 348.0,
        };

        let mut list = div()
            .absolute()
            .top(px(52.0))
            .left(px(left_px))
            .w(px(230.0))
            .p(px(5.0))
            .rounded(px(9.0))
            .bg(rgb(theme::BG_POPUP))
            .border_1()
            .border_color(rgb(0x353646))
            .flex()
            .flex_col()
            .gap(px(2.0));

        match menu {
            AppMenu::File => {
                list = list
                    .child(self.menu_item("新建蓝图", "Ctrl+T", cx.listener(|this, _, _, cx| {
                        this.model.lock().unwrap().new_blank_tab();
                        cx.notify();
                    })))
                    .child(self.menu_item("打开蓝图 (.bp.js)…", "Ctrl+O", cx.listener(|this, _, _, cx| {
                        this.model.lock().unwrap().open_menu = None;
                        this.open_file_dialog(cx);
                    })))
                    .child(self.menu_item("保存", "Ctrl+S", cx.listener(|this, _, _, cx| {
                        this.model.lock().unwrap().open_menu = None;
                        this.save_file_dialog(false, cx);
                    })))
                    .child(self.menu_item("另存为…", "Ctrl+Shift+S", cx.listener(|this, _, _, cx| {
                        this.model.lock().unwrap().open_menu = None;
                        this.save_file_dialog(true, cx);
                    })))
                    .child(self.menu_item("设置工作目录…", "", cx.listener(|this, _, _, cx| {
                        this.pick_workspace_dialog(cx);
                    })));
            }
            AppMenu::Edit => {
                list = list
                    .child(self.menu_item("撤销", "Ctrl+Z", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.undo();
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("重做", "Ctrl+Shift+Z", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.redo();
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("全选节点", "Ctrl+A", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.select_all_active();
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("复制选中", "Ctrl+C", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.copy_selected();
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("粘贴", "Ctrl+V", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.paste_clipboard((40.0, 40.0));
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("创建副本", "Ctrl+D", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.duplicate_selected();
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("添加注释框", "C", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.add_comment_box(None, None);
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("折叠为子蓝图", "Ctrl+G", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        if let Err(err) = g.collapse_selected_to_subgraph() {
                            g.toast = Some(err);
                        }
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("删除选中节点", "Delete", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.delete_selected();
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("一键整理布局", "Ctrl+Shift+L", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.auto_layout_active();
                        g.open_menu = None;
                        cx.notify();
                    })));
            }
            AppMenu::View => {
                list = list
                    .child(self.menu_item("适合画布", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.fit_canvas();
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("切换节点库面板", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.library_open = !g.library_open;
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("切换属性面板", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.inspector_open = !g.inspector_open;
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("切换输出面板", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.console_open = !g.console_open;
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("切换 .bp.js 源码侧栏", "Shift+C", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.script_drawer_open = !g.script_drawer_open;
                        g.open_menu = None;
                        cx.notify();
                    })));
            }
            AppMenu::Run => {
                list = list
                    .child(self.menu_item("运行 / 停止蓝图", "", cx.listener(|this, _, _, cx| {
                        this.model.lock().unwrap().open_menu = None;
                        this.trigger_run_or_stop(cx);
                    })))
                    .child(self.menu_item("查看运行日志", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.console_open = true;
                        g.console_tab = ConsoleTab::Log;
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("查看问题诊断", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.console_open = true;
                        g.console_tab = ConsoleTab::Diagnostics;
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("查看运行历史", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.console_open = true;
                        g.console_tab = ConsoleTab::History;
                        g.open_menu = None;
                        cx.notify();
                    })));
            }
            AppMenu::Tools => {
                list = list
                    .child(self.menu_item("Agent / 模型服务设置…", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.settings_open = true;
                        g.settings_tab = SettingsTab::Providers;
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("外部插件管理 (stdio)…", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.settings_open = true;
                        g.settings_tab = SettingsTab::Plugins;
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("安全策略与白名单…", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.settings_open = true;
                        g.settings_tab = SettingsTab::Security;
                        g.open_menu = None;
                        cx.notify();
                    })))
                    .child(self.menu_item("返回蓝图看板", "", cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.active_view = ActiveView::Dashboard;
                        g.open_menu = None;
                        cx.notify();
                    })));
            }
        }

        list
    }

    fn menu_item(
        &self,
        label: &str,
        shortcut: &str,
        on_down: impl Fn(&MouseDownEvent, &mut gpui::Window, &mut gpui::App) + 'static,
    ) -> impl IntoElement {
        div()
            .flex()
            .items_center()
            .justify_between()
            .h(px(30.0))
            .px(px(10.0))
            .rounded(px(6.0))
            .cursor_pointer()
            .text_size(px(13.0))
            .text_color(rgb(theme::TEXT_PRIMARY))
            .hover(|s| s.bg(rgb(0x2c2e40)))
            .on_mouse_down(MouseButton::Left, move |ev, win, cx| {
                cx.stop_propagation();
                on_down(ev, win, cx);
            })
            .child(label.to_string())
            .child(
                div()
                    .text_size(px(11.0))
                    .text_color(rgb(0x7e7b90))
                    .child(shortcut.to_string()),
            )
    }

    pub fn render_document_bar(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let (active_view, tabs_meta) = {
            let g = self.model.lock().unwrap();
            let meta: Vec<(usize, String, u32, bool)> = g
                .tabs
                .iter()
                .enumerate()
                .map(|(i, t)| (i, t.title.clone(), tab_status_dot_color(t), t.dirty))
                .collect();
            (g.active_view, meta)
        };

        let dash_active = active_view == ActiveView::Dashboard;
        let mut bar = div()
            .flex()
            .items_center()
            .h(px(38.0))
            .w_full()
            .px(px(12.0))
            .gap(px(4.0))
            .bg(rgb(theme::BG_TABBAR))
            .border_b_1()
            .border_color(rgb(theme::BORDER_LINE))
            // Dashboard pinned tab
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(7.0))
                    .h(px(37.0))
                    .px(px(12.0))
                    .cursor_pointer()
                    .border_t_2()
                    .border_r_1()
                    .border_color(rgb(theme::BORDER_LINE))
                    .when(dash_active, |d| {
                        d.bg(rgb(theme::BG_TAB_ACTIVE))
                            .border_t_2()
                            .border_color(rgb(theme::ACCENT))
                    })
                    .text_xs()
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(rgb(if dash_active {
                        theme::TEXT_PRIMARY
                    } else {
                        theme::TEXT_MUTED
                    }))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| {
                            this.model.lock().unwrap().active_view = ActiveView::Dashboard;
                            cx.notify();
                        }),
                    )
                    .child("蓝图看板")
                    .child(
                        div()
                            .px(px(6.0))
                            .rounded(px(99.0))
                            .bg(rgb(0x2a2c3a))
                            .text_size(px(10.5))
                            .text_color(rgb(0xd3d0e2))
                            .child(format!("{}", tabs_meta.len())),
                    ),
            );

        for (idx, title, dot_col, dirty) in tabs_meta {
            let is_active = active_view == ActiveView::Editor(idx);
            let label = if dirty {
                format!("{} *", title)
            } else {
                title
            };
            bar = bar.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .h(px(37.0))
                    .px(px(10.0))
                    .max_w(px(210.0))
                    .cursor_pointer()
                    .border_r_1()
                    .border_color(rgb(theme::BORDER_LINE))
                    .when(is_active, |d| {
                        d.bg(rgb(theme::BG_TAB_ACTIVE))
                            .border_t_2()
                            .border_color(rgb(theme::ACCENT))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            this.model.lock().unwrap().active_view = ActiveView::Editor(idx);
                            cx.notify();
                        }),
                    )
                    .child(div().w(px(7.0)).h(px(7.0)).rounded_full().bg(rgb(dot_col)).flex_none())
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(if is_active {
                                theme::TEXT_PRIMARY
                            } else {
                                theme::TEXT_MUTED
                            }))
                            .truncate()
                            .child(label),
                    )
                    .child(
                        div()
                            .ml(px(4.0))
                            .px(px(4.0))
                            .rounded(px(4.0))
                            .text_xs()
                            .text_color(rgb(theme::TEXT_DIM))
                            .hover(|s| s.bg(rgb(0x2b2b36)).text_color(rgb(theme::TEXT_PRIMARY)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    this.model.lock().unwrap().close_tab(idx);
                                    cx.notify();
                                }),
                            )
                            .child("×"),
                    ),
            );
        }

        // New tab button (+)
        bar = bar.child(
            div()
                .flex()
                .items_center()
                .justify_center()
                .w(px(26.0))
                .h(px(26.0))
                .rounded(px(6.0))
                .cursor_pointer()
                .text_color(rgb(theme::TEXT_MUTED))
                .hover(|s| s.bg(rgb(0x2b2b36)).text_color(rgb(theme::TEXT_PRIMARY)))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _, _, cx| {
                        this.model.lock().unwrap().new_blank_tab();
                        cx.notify();
                    }),
                )
                .child("+"),
        );

        bar
    }

    pub fn render_dashboard(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let (tabs_info, examples, recents) = {
            let g = self.model.lock().unwrap();
            let tabs_info: Vec<(usize, String, usize, usize, bool, String)> = g
                .tabs
                .iter()
                .enumerate()
                .map(|(i, t)| {
                    (
                        i,
                        t.title.clone(),
                        t.doc.nodes.len(),
                        t.doc.edges.len(),
                        t.running,
                        t.last_run_status.clone(),
                    )
                })
                .collect();
            (tabs_info, g.example_files.clone(), g.recent_files.clone())
        };

        let mut open_cards = div().flex().flex_wrap().gap(px(14.0));
        for (idx, title, n_cnt, e_cnt, running, status) in tabs_info {
            open_cards = open_cards.child(
                div()
                    .w(px(280.0))
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(rgb(theme::BG_SURFACE))
                    .border_1()
                    .border_color(rgb(if running {
                        theme::RUNNING_TEAL
                    } else {
                        theme::BORDER_LINE
                    }))
                    .cursor_pointer()
                    .hover(|s| s.bg(rgb(0x181a23)).border_color(rgb(0x43465a)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            this.model.lock().unwrap().active_view = ActiveView::Editor(idx);
                            cx.notify();
                        }),
                    )
                    .flex()
                    .flex_col()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .text_color(rgb(theme::TEXT_PRIMARY))
                                    .truncate()
                                    .child(title),
                            )
                            .child(
                                div()
                                    .text_size(px(11.0))
                                    .text_color(rgb(theme::TEXT_DIM))
                                    .child(format!("{} 节点", n_cnt)),
                            ),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(if running {
                                theme::RUNNING_TEAL
                            } else {
                                theme::TEXT_MUTED
                            }))
                            .child(format!("{} · {} 连线", status, e_cnt)),
                    ),
            );
        }

        let mut example_cards = div().flex().flex_wrap().gap(px(14.0));
        for path in examples.into_iter().chain(recents.into_iter()).take(12) {
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("blueprint.bp.js")
                .to_string();
            let display_path = path.to_string_lossy().to_string();
            let open_p = path.clone();
            example_cards = example_cards.child(
                div()
                    .w(px(300.0))
                    .p(px(14.0))
                    .rounded(px(12.0))
                    .bg(rgb(theme::BG_SURFACE))
                    .border_1()
                    .border_color(rgb(theme::BORDER_LINE))
                    .cursor_pointer()
                    .hover(|s| s.bg(rgb(0x181a23)).border_color(rgb(theme::DATA_PURPLE)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            let mut g = this.model.lock().unwrap();
                            if let Err(err) = g.open_blueprint_file(&open_p) {
                                g.toast = Some(err);
                            }
                            cx.notify();
                        }),
                    )
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgb(theme::TEXT_PRIMARY))
                            .truncate()
                            .child(name),
                    )
                    .child(
                        div()
                            .text_size(px(11.0))
                            .text_color(rgb(theme::TEXT_DIM))
                            .truncate()
                            .child(display_path),
                    ),
            );
        }

        div()
            .id("dashboard-view")
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .bg(rgb(theme::BG_BASE))
            .p(px(28.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(24.0))
                    .max_w(px(1240.0))
                    // Toolbar
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(4.0))
                                    .child(
                                        div()
                                            .text_lg()
                                            .font_weight(gpui::FontWeight::BOLD)
                                            .text_color(rgb(theme::TEXT_PRIMARY))
                                            .child("BP Studio · 纯 Rust GPUI 原生工作台"),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(theme::TEXT_MUTED))
                                            .child("零 WebView / 零 Node.js · 直接运行 61 个纯 Rust 内置节点与外部 stdio 插件"),
                                    ),
                            )
                            .child(
                                div()
                                    .flex()
                                    .gap(px(8.0))
                                    .child(
                                        div()
                                            .px(px(14.0))
                                            .py(px(8.0))
                                            .rounded(px(7.0))
                                            .bg(rgb(theme::ACCENT))
                                            .text_color(rgb(theme::ACCENT_TEXT))
                                            .text_xs()
                                            .font_weight(gpui::FontWeight::BOLD)
                                            .cursor_pointer()
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(|this, _, _, cx| {
                                                    this.model.lock().unwrap().new_blank_tab();
                                                    cx.notify();
                                                }),
                                            )
                                            .child("+ 新建蓝图"),
                                    )
                                    .child(
                                        div()
                                            .px(px(14.0))
                                            .py(px(8.0))
                                            .rounded(px(7.0))
                                            .bg(rgb(theme::BG_BTN_SECONDARY))
                                            .border_1()
                                            .border_color(rgb(0x32323e))
                                            .text_color(rgb(theme::TEXT_PRIMARY))
                                            .text_xs()
                                            .cursor_pointer()
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(|this, _, _, cx| {
                                                    this.open_file_dialog(cx);
                                                }),
                                            )
                                            .child("打开 .bp.js…"),
                                    ),
                            ),
                    )
                    // Open tabs section
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(12.0))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .text_color(rgb(theme::TEXT_PRIMARY))
                                    .child("已打开的蓝图"),
                            )
                            .child(open_cards),
                    )
                    // Workspace examples & recent files
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(12.0))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .text_color(rgb(theme::TEXT_PRIMARY))
                                    .child("工作区示例与最近蓝图 (.bp.js)"),
                            )
                            .child(example_cards),
                    ),
            )
    }

    pub fn render_library(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let (lib_tab, search_val, groups, vars, subgraphs, active_sg_id) = {
            let g = self.model.lock().unwrap();
            let vars = g
                .active_tab()
                .map(|t| t.doc.variables.clone())
                .unwrap_or_default();
            let sgs = g
                .active_tab()
                .map(|t| t.doc.subgraphs.clone())
                .unwrap_or_default();
            let active_sg = g
                .active_tab()
                .and_then(|t| t.active_subgraph_id.clone());
            (
                g.library_tab,
                g.library_search.clone(),
                g.filtered_catalog_groups(),
                vars,
                sgs,
                active_sg,
            )
        };

        let is_editing_search = matches!(
            self.editing,
            Some((TextEditTarget::LibrarySearch, _))
        );

        let mut tabs_bar = div()
            .flex()
            .gap(px(3.0))
            .p(px(3.0))
            .rounded(px(7.0))
            .bg(rgb(theme::BG_INPUT))
            .border_1()
            .border_color(rgb(theme::BORDER_LINE));

        for lt in [LibraryTab::Nodes, LibraryTab::Variables, LibraryTab::Subgraphs] {
            let active = lib_tab == lt;
            tabs_bar = tabs_bar.child(
                div()
                    .flex_1()
                    .flex()
                    .items_center()
                    .justify_center()
                    .h(px(26.0))
                    .rounded(px(5.0))
                    .cursor_pointer()
                    .text_xs()
                    .bg(rgb(if active { 0x282630 } else { theme::BG_INPUT }))
                    .text_color(rgb(if active {
                        theme::TEXT_PRIMARY
                    } else {
                        theme::TEXT_MUTED
                    }))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            this.model.lock().unwrap().library_tab = lt;
                            cx.notify();
                        }),
                    )
                    .child(library_tab_label(lt)),
            );
        }

        let mut sidebar = div()
            .flex()
            .flex_col()
            .w(px(226.0))
            .h_full()
            .p(px(12.0))
            .gap(px(10.0))
            .bg(rgb(theme::BG_SURFACE))
            .border_r_1()
            .border_color(rgb(theme::BORDER_LINE))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .child("节点库"),
                    )
                    .child(
                        div()
                            .px(px(6.0))
                            .py(px(2.0))
                            .rounded(px(4.0))
                            .cursor_pointer()
                            .text_xs()
                            .text_color(rgb(theme::TEXT_MUTED))
                            .hover(|s| s.bg(rgb(0x2b2b36)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    this.model.lock().unwrap().library_open = false;
                                    cx.notify();
                                }),
                            )
                            .child("×"),
                    ),
            )
            .child(tabs_bar);

        match lib_tab {
            LibraryTab::Nodes => {
                let search_display = if search_val.is_empty() && !is_editing_search {
                    "点击搜索 61 个纯 Rust 节点…".to_string()
                } else if is_editing_search {
                    format!("{}|", search_val)
                } else {
                    search_val.clone()
                };
                sidebar = sidebar.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .h(px(32.0))
                        .px(px(9.0))
                        .rounded(px(7.0))
                        .bg(rgb(theme::BG_INPUT))
                        .border_1()
                        .border_color(rgb(if is_editing_search {
                            theme::DATA_PURPLE
                        } else {
                            0x30303a
                        }))
                        .cursor_text()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _, cx| {
                                let cur = this.model.lock().unwrap().library_search.clone();
                                this.editing = Some((TextEditTarget::LibrarySearch, cur));
                                cx.notify();
                            }),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(rgb(if search_val.is_empty() && !is_editing_search {
                                    0x8f8a9d
                                } else {
                                    theme::TEXT_PRIMARY
                                }))
                                .truncate()
                                .child(search_display),
                        ),
                );

                let mut catalog_scroll = div()
                    .id("library-catalog-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap(px(8.0));

                for (group_name, items) in groups {
                    let collapsed = self.collapsed_groups.contains(&group_name);
                    let g_toggle = group_name.clone();
                    let mut group_box = div().flex().flex_col().gap(px(2.0)).child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .px(px(4.0))
                            .py(px(3.0))
                            .cursor_pointer()
                            .text_xs()
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgb(theme::TEXT_MUTED))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _, _, cx| {
                                    if !this.collapsed_groups.remove(&g_toggle) {
                                        this.collapsed_groups.insert(g_toggle.clone());
                                    }
                                    cx.notify();
                                }),
                            )
                            .child(format!(
                                "{} {} ({})",
                                if collapsed { "▸" } else { "▾" },
                                group_name,
                                items.len()
                            )),
                    );

                    if !collapsed {
                        for sp in items {
                            let tint = theme::node_style_tint(sp.style.as_deref());
                            let tile_bg = theme::mix_hex(tint, 0x191a21, 0.16);
                            let type_id = sp.id.clone();
                            group_box = group_box.child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.0))
                                    .h(px(32.0))
                                    .px(px(6.0))
                                    .rounded(px(7.0))
                                    .cursor_pointer()
                                    .hover(|s| s.bg(rgb(0x20212a)))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(move |this, _, _, cx| {
                                            let _ = this
                                                .model
                                                .lock()
                                                .unwrap()
                                                .add_node_by_type(&type_id, None);
                                            cx.notify();
                                        }),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .w(px(22.0))
                                            .h(px(22.0))
                                            .rounded(px(6.0))
                                            .bg(rgb(tile_bg))
                                            .text_color(rgb(tint))
                                            .text_size(px(11.0))
                                            .flex_none()
                                            .child("◆"),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(0xe3e1eb))
                                            .truncate()
                                            .child(sp.label.clone()),
                                    ),
                            );
                        }
                    }
                    catalog_scroll = catalog_scroll.child(group_box);
                }

                sidebar = sidebar.child(catalog_scroll);
            }
            LibraryTab::Variables => {
                sidebar = sidebar.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_center()
                        .h(px(30.0))
                        .rounded(px(7.0))
                        .bg(rgb(theme::ACCENT))
                        .text_color(rgb(theme::ACCENT_TEXT))
                        .text_xs()
                        .font_weight(gpui::FontWeight::BOLD)
                        .cursor_pointer()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                let _ = this.model.lock().unwrap().add_variable(None, "Text");
                                cx.notify();
                            }),
                        )
                        .child("+ 新增变量"),
                );

                let mut list = div()
                    .id("library-vars-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap(px(7.0));
                if vars.is_empty() {
                    list = list.child(
                        div()
                            .text_xs()
                            .text_color(rgb(theme::TEXT_MUTED))
                            .child("暂无变量。点击上方「+ 新增变量」创建并一键插入取值/赋值节点。"),
                    );
                } else {
                    for v in vars {
                        let col = theme::pin_type_color(&v.var_type);
                        let vid_cycle = v.id.clone();
                        let vid_del = v.id.clone();
                        let vid_get = v.id.clone();
                        let vid_set = v.id.clone();
                        list = list.child(
                            div()
                                .p(px(8.0))
                                .rounded(px(7.0))
                                .bg(rgb(0x1b1c26))
                                .border_1()
                                .border_color(rgb(0x2d2e3d))
                                .flex()
                                .flex_col()
                                .gap(px(6.0))
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .gap(px(4.0))
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .gap(px(6.0))
                                                .min_w(px(0.0))
                                                .child(
                                                    div()
                                                        .w(px(8.0))
                                                        .h(px(8.0))
                                                        .rounded_full()
                                                        .bg(rgb(col))
                                                        .flex_none(),
                                                )
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(gpui::FontWeight::MEDIUM)
                                                        .truncate()
                                                        .child(v.name),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .gap(px(4.0))
                                                .child(
                                                    div()
                                                        .px(px(5.0))
                                                        .py(px(1.5))
                                                        .rounded(px(4.0))
                                                        .bg(rgb(0x252635))
                                                        .text_size(px(10.0))
                                                        .text_color(rgb(col))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(rgb(0x313347)))
                                                        .on_mouse_down(
                                                            MouseButton::Left,
                                                            cx.listener(move |this, _, _, cx| {
                                                                this.model
                                                                    .lock()
                                                                    .unwrap()
                                                                    .cycle_variable_type(&vid_cycle);
                                                                cx.notify();
                                                            }),
                                                        )
                                                        .child(v.var_type),
                                                )
                                                .child(
                                                    div()
                                                        .px(px(4.0))
                                                        .rounded(px(4.0))
                                                        .text_xs()
                                                        .text_color(rgb(theme::TEXT_DIM))
                                                        .cursor_pointer()
                                                        .hover(|s| {
                                                            s.bg(rgb(theme::DANGER_BG))
                                                                .text_color(rgb(theme::DANGER_TEXT))
                                                        })
                                                        .on_mouse_down(
                                                            MouseButton::Left,
                                                            cx.listener(move |this, _, _, cx| {
                                                                this.model
                                                                    .lock()
                                                                    .unwrap()
                                                                    .delete_variable(&vid_del);
                                                                cx.notify();
                                                            }),
                                                        )
                                                        .child("×"),
                                                ),
                                        ),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .gap(px(5.0))
                                        .child(
                                            div()
                                                .flex_1()
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .h(px(23.0))
                                                .rounded(px(5.0))
                                                .bg(rgb(0x242636))
                                                .text_size(px(11.0))
                                                .text_color(rgb(0xd4d0e6))
                                                .cursor_pointer()
                                                .hover(|s| s.bg(rgb(0x303349)))
                                                .on_mouse_down(
                                                    MouseButton::Left,
                                                    cx.listener(move |this, _, _, cx| {
                                                        let _ = this
                                                            .model
                                                            .lock()
                                                            .unwrap()
                                                            .add_variable_node(&vid_get, "get");
                                                        cx.notify();
                                                    }),
                                                )
                                                .child("插入取值"),
                                        )
                                        .child(
                                            div()
                                                .flex_1()
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .h(px(23.0))
                                                .rounded(px(5.0))
                                                .bg(rgb(0x242636))
                                                .text_size(px(11.0))
                                                .text_color(rgb(0xd4d0e6))
                                                .cursor_pointer()
                                                .hover(|s| s.bg(rgb(0x303349)))
                                                .on_mouse_down(
                                                    MouseButton::Left,
                                                    cx.listener(move |this, _, _, cx| {
                                                        let _ = this
                                                            .model
                                                            .lock()
                                                            .unwrap()
                                                            .add_variable_node(&vid_set, "set");
                                                        cx.notify();
                                                    }),
                                                )
                                                .child("插入赋值"),
                                        ),
                                ),
                        );
                    }
                }
                sidebar = sidebar.child(list);
            }
            LibraryTab::Subgraphs => {
                sidebar = sidebar.child(
                    div()
                        .flex()
                        .gap(px(5.0))
                        .child(
                            div()
                                .flex_1()
                                .flex()
                                .items_center()
                                .justify_center()
                                .h(px(29.0))
                                .rounded(px(6.0))
                                .bg(rgb(theme::ACCENT))
                                .text_color(rgb(theme::ACCENT_TEXT))
                                .text_size(px(11.5))
                                .font_weight(gpui::FontWeight::BOLD)
                                .cursor_pointer()
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(|this, _, _, cx| {
                                        let _ = this.model.lock().unwrap().create_subgraph(None);
                                        cx.notify();
                                    }),
                                )
                                .child("+ 新建子图"),
                        )
                        .child(
                            div()
                                .flex_1()
                                .flex()
                                .items_center()
                                .justify_center()
                                .h(px(29.0))
                                .rounded(px(6.0))
                                .bg(rgb(0x232537))
                                .border_1()
                                .border_color(rgb(0x393c54))
                                .text_size(px(11.0))
                                .text_color(rgb(0xd5d2e8))
                                .cursor_pointer()
                                .hover(|s| s.bg(rgb(0x2e3148)))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(|this, _, _, cx| {
                                        let mut g = this.model.lock().unwrap();
                                        if let Err(err) = g.collapse_selected_to_subgraph() {
                                            g.toast = Some(err);
                                        }
                                        cx.notify();
                                    }),
                                )
                                .child("Ctrl+G 折叠"),
                        ),
                );

                // When drilling inside a subgraph, allow adding input/output pins directly
                if let Some(ref cur_sg_id) = active_sg_id {
                    let sg_in_id = cur_sg_id.clone();
                    let sg_out_id = cur_sg_id.clone();
                    let editing_in = match &self.editing {
                        Some((TextEditTarget::SubgraphPinName { sg_id, is_output: false }, buf))
                            if sg_id == cur_sg_id =>
                        {
                            Some(buf.clone())
                        }
                        _ => None,
                    };
                    let editing_out = match &self.editing {
                        Some((TextEditTarget::SubgraphPinName { sg_id, is_output: true }, buf))
                            if sg_id == cur_sg_id =>
                        {
                            Some(buf.clone())
                        }
                        _ => None,
                    };

                    sidebar = sidebar.child(
                        div()
                            .p(px(8.0))
                            .rounded(px(7.0))
                            .bg(rgb(0x1f2238))
                            .border_1()
                            .border_color(rgb(0x4a5296))
                            .flex()
                            .flex_col()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .child(
                                        div()
                                            .text_size(px(11.0))
                                            .font_weight(gpui::FontWeight::SEMIBOLD)
                                            .text_color(rgb(0xcbd1ff))
                                            .child("正在编辑子蓝图"),
                                    )
                                    .child(
                                        div()
                                            .px(px(6.0))
                                            .py(px(2.0))
                                            .rounded(px(4.0))
                                            .bg(rgb(0x313763))
                                            .text_size(px(10.5))
                                            .text_color(rgb(0xe8ebff))
                                            .cursor_pointer()
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(|this, _, _, cx| {
                                                    this.model.lock().unwrap().exit_subgraph();
                                                    cx.notify();
                                                }),
                                            )
                                            .child("← 返回主图"),
                                    ),
                            )
                            .child(
                                div()
                                    .px(px(7.0))
                                    .py(px(5.0))
                                    .rounded(px(5.0))
                                    .bg(rgb(theme::BG_INPUT))
                                    .border_1()
                                    .border_color(rgb(if editing_in.is_some() {
                                        theme::ACCENT
                                    } else {
                                        theme::BORDER_INPUT
                                    }))
                                    .cursor_text()
                                    .text_size(px(11.0))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(move |this, _, _, cx| {
                                            this.editing = Some((
                                                TextEditTarget::SubgraphPinName {
                                                    sg_id: sg_in_id.clone(),
                                                    is_output: false,
                                                },
                                                String::new(),
                                            ));
                                            cx.notify();
                                        }),
                                    )
                                    .child(
                                        editing_in
                                            .map(|b| format!("输入名：{}|", b))
                                            .unwrap_or_else(|| "+ 添加输入引脚（Enter 确认）".to_string()),
                                    ),
                            )
                            .child(
                                div()
                                    .px(px(7.0))
                                    .py(px(5.0))
                                    .rounded(px(5.0))
                                    .bg(rgb(theme::BG_INPUT))
                                    .border_1()
                                    .border_color(rgb(if editing_out.is_some() {
                                        theme::ACCENT
                                    } else {
                                        theme::BORDER_INPUT
                                    }))
                                    .cursor_text()
                                    .text_size(px(11.0))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(move |this, _, _, cx| {
                                            this.editing = Some((
                                                TextEditTarget::SubgraphPinName {
                                                    sg_id: sg_out_id.clone(),
                                                    is_output: true,
                                                },
                                                String::new(),
                                            ));
                                            cx.notify();
                                        }),
                                    )
                                    .child(
                                        editing_out
                                            .map(|b| format!("输出名：{}|", b))
                                            .unwrap_or_else(|| "+ 添加输出引脚（Enter 确认）".to_string()),
                                    ),
                            ),
                    );
                }

                let mut list = div()
                    .id("library-subgraphs-scroll")
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap(px(7.0));
                if subgraphs.is_empty() {
                    list = list.child(
                        div()
                            .text_xs()
                            .text_color(rgb(theme::TEXT_MUTED))
                            .child("暂无子蓝图。可新建子图，或框选多个节点后按 Ctrl+G 一键折叠复用。"),
                    );
                } else {
                    for sg in subgraphs {
                        let is_cur = active_sg_id.as_deref() == Some(sg.id.as_str());
                        let sg_call = sg.id.clone();
                        let sg_enter = sg.id.clone();
                        list = list.child(
                            div()
                                .p(px(8.0))
                                .rounded(px(7.0))
                                .bg(rgb(if is_cur { 0x22263f } else { 0x1b1c26 }))
                                .border_1()
                                .border_color(rgb(if is_cur { 0x5c68b8 } else { 0x2d2e3d }))
                                .flex()
                                .flex_col()
                                .gap(px(6.0))
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                                .truncate()
                                                .child(sg.name),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(10.0))
                                                .text_color(rgb(theme::TEXT_DIM))
                                                .child(format!(
                                                    "{} 节点 · {}/{}",
                                                    sg.nodes.len(),
                                                    sg.inputs.len(),
                                                    sg.outputs.len()
                                                )),
                                        ),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .gap(px(5.0))
                                        .child(
                                            div()
                                                .flex_1()
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .h(px(23.0))
                                                .rounded(px(5.0))
                                                .bg(rgb(0x242636))
                                                .text_size(px(11.0))
                                                .text_color(rgb(0xd4d0e6))
                                                .cursor_pointer()
                                                .hover(|s| s.bg(rgb(0x303349)))
                                                .on_mouse_down(
                                                    MouseButton::Left,
                                                    cx.listener(move |this, _, _, cx| {
                                                        let _ = this
                                                            .model
                                                            .lock()
                                                            .unwrap()
                                                            .add_subgraph_call_node(&sg_call);
                                                        cx.notify();
                                                    }),
                                                )
                                                .child("添加到画布"),
                                        )
                                        .child(
                                            div()
                                                .flex_1()
                                                .flex()
                                                .items_center()
                                                .justify_center()
                                                .h(px(23.0))
                                                .rounded(px(5.0))
                                                .bg(rgb(0x283254))
                                                .text_size(px(11.0))
                                                .text_color(rgb(0xc6d5ff))
                                                .cursor_pointer()
                                                .hover(|s| s.bg(rgb(0x364473)))
                                                .on_mouse_down(
                                                    MouseButton::Left,
                                                    cx.listener(move |this, _, _, cx| {
                                                        let _ = this
                                                            .model
                                                            .lock()
                                                            .unwrap()
                                                            .enter_subgraph(&sg_enter);
                                                        cx.notify();
                                                    }),
                                                )
                                                .child("进入编辑"),
                                        ),
                                ),
                        );
                    }
                }
                sidebar = sidebar.child(list);
            }
        }

        sidebar
    }

    pub fn render_inspector(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let (ins_tab, selected_info, doc_name, node_count, ws_path, doc_vars, doc_sgs) = {
            let g = self.model.lock().unwrap();
            let tab = g.active_tab();
            let sel = tab.and_then(|t| {
                let node = t.primary_selected_node()?.clone();
                let sp = g.registry.specs.get(&node.type_id).cloned();
                let ports = resolve_node_ports(
                    &node,
                    &t.doc,
                    &g.registry.specs,
                    None,
                    t.active_subgraph(),
                );
                let rt = t.node_states.get(&node.id).cloned();
                Some((node, sp, ports, rt))
            });
            let dname = tab.map(|t| t.title.clone()).unwrap_or_default();
            let ncnt = tab.map(|t| t.active_nodes().len()).unwrap_or(0);
            let ws = tab
                .and_then(|t| t.workspace.as_ref())
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| "未设置（默认当前目录）".to_string());
            let vars: Vec<(String, String)> = tab
                .map(|t| {
                    t.doc
                        .variables
                        .iter()
                        .map(|v| (v.id.clone(), format!("{} ({})", v.name, v.var_type)))
                        .collect()
                })
                .unwrap_or_default();
            let sgs: Vec<(String, String)> = tab
                .map(|t| {
                    t.doc
                        .subgraphs
                        .iter()
                        .map(|s| (s.id.clone(), s.name.clone()))
                        .collect()
                })
                .unwrap_or_default();
            (g.inspector_tab, sel, dname, ncnt, ws, vars, sgs)
        };

        let mut panel = div()
            .flex()
            .flex_col()
            .w(px(302.0))
            .h_full()
            .bg(rgb(theme::BG_SURFACE))
            .border_l_1()
            .border_color(rgb(theme::BORDER_LINE))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .h(px(46.0))
                    .px(px(14.0))
                    .border_b_1()
                    .border_color(rgb(theme::BORDER_LINE))
                    .child(
                        div()
                            .text_sm()
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .child("节点属性"),
                    ),
            );

        let Some((node, sp, ports, rt_state)) = selected_info else {
            return panel.child(
                div()
                    .p(px(14.0))
                    .flex()
                    .flex_col()
                    .gap(px(10.0))
                    .child(
                        div()
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgb(theme::TEXT_PRIMARY))
                            .child(doc_name),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(theme::TEXT_MUTED))
                            .child(format!("共 {} 个节点 · 点击任意节点查看与编辑属性", node_count)),
                    )
                    .child(
                        div()
                            .p(px(10.0))
                            .rounded(px(8.0))
                            .bg(rgb(theme::BG_INPUT))
                            .border_1()
                            .border_color(rgb(theme::BORDER_LINE))
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .child(div().text_size(px(11.0)).text_color(rgb(theme::TEXT_MUTED)).child("工作目录"))
                            .child(div().text_xs().text_color(rgb(theme::TEXT_PRIMARY)).child(ws_path)),
                    ),
            );
        };

        let tint = theme::node_style_tint(sp.as_ref().and_then(|s| s.style.as_deref()));
        let tile_bg = theme::mix_hex(tint, 0x191a21, 0.18);
        let label = sp
            .as_ref()
            .map(|s| s.label.as_str())
            .unwrap_or(&node.type_id)
            .to_string();

        // Inspector header
        panel = panel.child(
            div()
                .flex()
                .items_center()
                .gap(px(10.0))
                .p(px(14.0))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_center()
                        .w(px(36.0))
                        .h(px(36.0))
                        .rounded(px(9.0))
                        .bg(rgb(tile_bg))
                        .text_color(rgb(tint))
                        .flex_none()
                        .child("◆"),
                )
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .min_w(px(0.0))
                        .child(
                            div()
                                .text_sm()
                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                .truncate()
                                .child(node.name.clone().unwrap_or(label)),
                        )
                        .child(
                            div()
                                .text_size(px(11.0))
                                .text_color(rgb(0xa7a1b8))
                                .child(format!("{} · {}", node.type_id, node.id)),
                        ),
                ),
        );

        // Tabs row
        let mut tabs_row = div()
            .flex()
            .gap(px(16.0))
            .px(px(14.0))
            .border_b_1()
            .border_color(rgb(theme::BORDER_LINE));
        for it in [InspectorTab::Config, InspectorTab::Ports, InspectorTab::Progress] {
            let active = ins_tab == it;
            tabs_row = tabs_row.child(
                div()
                    .py(px(8.0))
                    .cursor_pointer()
                    .text_xs()
                    .border_b_2()
                    .border_color(rgb(if active { theme::ACCENT } else { theme::BG_SURFACE }))
                    .text_color(rgb(if active { 0xffc0b4 } else { theme::TEXT_MUTED }))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            this.model.lock().unwrap().inspector_tab = it;
                            cx.notify();
                        }),
                    )
                    .child(inspector_tab_label(it)),
            );
        }
        panel = panel.child(tabs_row);

        // Inspector body
        let mut body = div()
            .id("inspector-scroll")
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scroll()
            .p(px(14.0))
            .flex()
            .flex_col()
            .gap(px(12.0));

        match ins_tab {
            InspectorTab::Config => {
                // Breakpoint + Delete quick actions
                let nid_bp = node.id.clone();
                let has_bp = node.breakpoint.unwrap_or(false);
                body = body.child(
                    div()
                        .flex()
                        .gap(px(6.0))
                        .child(
                            div()
                                .flex_1()
                                .flex()
                                .items_center()
                                .justify_center()
                                .h(px(30.0))
                                .rounded(px(6.0))
                                .cursor_pointer()
                                .text_xs()
                                .bg(rgb(if has_bp { 0x3b2229 } else { theme::BG_BTN_SECONDARY }))
                                .border_1()
                                .border_color(rgb(if has_bp { 0xe84d5b } else { 0x32323e }))
                                .text_color(rgb(if has_bp { 0xffb3be } else { theme::TEXT_PRIMARY }))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _, _, cx| {
                                        this.model.lock().unwrap().toggle_node_breakpoint(&nid_bp);
                                        cx.notify();
                                    }),
                                )
                                .child(if has_bp { "● 取消断点" } else { "○ 设置断点" }),
                        )
                        .child(
                            div()
                                .px(px(10.0))
                                .flex()
                                .items_center()
                                .h(px(30.0))
                                .rounded(px(6.0))
                                .cursor_pointer()
                                .text_xs()
                                .bg(rgb(theme::DANGER_BG))
                                .border_1()
                                .border_color(rgb(theme::DANGER_BORDER))
                                .text_color(rgb(theme::DANGER_TEXT))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(|this, _, _, cx| {
                                        this.model.lock().unwrap().delete_selected();
                                        cx.notify();
                                    }),
                                )
                                .child("删除"),
                        ),
                );

                // Node custom display name field
                let name_target = TextEditTarget::NodeName {
                    node_id: node.id.clone(),
                };
                let editing_name = self.editing.as_ref().and_then(|(t, buf)| {
                    if *t == name_target {
                        Some(buf.clone())
                    } else {
                        None
                    }
                });
                let cur_name = node.name.clone().unwrap_or_default();
                let name_display = editing_name
                    .as_ref()
                    .map(|b| format!("{}|", b))
                    .unwrap_or_else(|| {
                        if cur_name.is_empty() {
                            "点击输入自定义名称…".to_string()
                        } else {
                            cur_name.clone()
                        }
                    });
                let cur_name_init = cur_name.clone();
                body = body.child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(5.0))
                        .child(div().text_xs().text_color(rgb(theme::TEXT_MUTED)).child("显示名称"))
                        .child(
                            div()
                                .px(px(9.0))
                                .py(px(7.0))
                                .rounded(px(6.0))
                                .bg(rgb(theme::BG_INPUT))
                                .border_1()
                                .border_color(rgb(if editing_name.is_some() {
                                    theme::ACCENT
                                } else {
                                    theme::BORDER_INPUT
                                }))
                                .cursor_text()
                                .text_xs()
                                .text_color(rgb(if cur_name.is_empty() && editing_name.is_none() {
                                    0x8f8a9d
                                } else {
                                    theme::TEXT_PRIMARY
                                }))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _, _, cx| {
                                        this.editing = Some((name_target.clone(), cur_name_init.clone()));
                                        cx.notify();
                                    }),
                                )
                                .child(name_display),
                        ),
                );

                // Quick enter-subgraph button when inspecting a flow.subgraph call node
                if node.type_id == "flow.subgraph" {
                    if let Some(sg_id) = node
                        .config
                        .get("subgraphId")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string())
                    {
                        body = body.child(
                            div()
                                .flex()
                                .items_center()
                                .justify_center()
                                .h(px(30.0))
                                .rounded(px(6.0))
                                .bg(rgb(0x283254))
                                .border_1()
                                .border_color(rgb(0x4c5fa6))
                                .text_xs()
                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                .text_color(rgb(0xd4e0ff))
                                .cursor_pointer()
                                .hover(|s| s.bg(rgb(0x354370)))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _, _, cx| {
                                        let _ = this.model.lock().unwrap().enter_subgraph(&sg_id);
                                        cx.notify();
                                    }),
                                )
                                .child("↗ 进入子蓝图画布编辑"),
                        );
                    }
                }

                // Merged defaults + config keys
                let mut keys: Vec<String> = node.config.keys().cloned().collect();
                if let Some(ref s) = sp {
                    for k in s.defaults.keys() {
                        if !keys.contains(k) {
                            keys.push(k.clone());
                        }
                    }
                }
                keys.sort();

                if keys.is_empty() {
                    body = body.child(
                        div()
                            .text_xs()
                            .text_color(rgb(theme::TEXT_DIM))
                            .child("该节点无额外配置项。"),
                    );
                } else {
                    for key in keys {
                        let val = node
                            .config
                            .get(&key)
                            .or_else(|| sp.as_ref().and_then(|s| s.defaults.get(&key)))
                            .cloned()
                            .unwrap_or(Value::Null);
                        let raw_str = match &val {
                            Value::String(s) => s.clone(),
                            Value::Null => String::new(),
                            other => other.to_string(),
                        };
                        let label_text = field_display_label(&key).to_string();

                        // Dynamic variable / subgraph pickers
                        let dynamic_opts: Option<Vec<(String, String)>> = match (node.type_id.as_str(), key.as_str()) {
                            ("data.variable.get" | "data.variable.set", "variableId") if !doc_vars.is_empty() => {
                                Some(doc_vars.clone())
                            }
                            ("flow.subgraph", "subgraphId") if !doc_sgs.is_empty() => {
                                Some(doc_sgs.clone())
                            }
                            _ => None,
                        };

                        if let Some(opts) = dynamic_opts {
                            let is_open = self.open_select.as_ref() == Some(&(node.id.clone(), key.clone()));
                            let cur_label = opts
                                .iter()
                                .find(|(v, _)| v == &raw_str)
                                .map(|(_, l)| l.clone())
                                .unwrap_or_else(|| {
                                    if raw_str.is_empty() {
                                        "（点击选择…）".to_string()
                                    } else {
                                        raw_str.clone()
                                    }
                                });
                            let nid_tog = node.id.clone();
                            let key_tog = key.clone();
                            let mut field_col = div()
                                .flex()
                                .flex_col()
                                .gap(px(5.0))
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(gpui::FontWeight::MEDIUM)
                                        .text_color(rgb(theme::TEXT_MUTED))
                                        .child(label_text),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .px(px(9.0))
                                        .py(px(7.0))
                                        .rounded(px(6.0))
                                        .bg(rgb(theme::BG_INPUT))
                                        .border_1()
                                        .border_color(rgb(if is_open {
                                            theme::ACCENT
                                        } else {
                                            theme::BORDER_INPUT
                                        }))
                                        .cursor_pointer()
                                        .text_xs()
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(move |this, _, _, cx| {
                                                let pair = (nid_tog.clone(), key_tog.clone());
                                                if this.open_select.as_ref() == Some(&pair) {
                                                    this.open_select = None;
                                                } else {
                                                    this.open_select = Some(pair);
                                                }
                                                cx.notify();
                                            }),
                                        )
                                        .child(div().truncate().child(cur_label))
                                        .child(div().text_color(rgb(theme::TEXT_MUTED)).child(if is_open { "▴" } else { "▾" })),
                                );
                            if is_open {
                                let mut drop_box = div()
                                    .p(px(4.0))
                                    .rounded(px(6.0))
                                    .bg(rgb(theme::BG_POPUP))
                                    .border_1()
                                    .border_color(rgb(0x3a3b4f))
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.0));
                                for (ov, ol) in opts {
                                    let selected_opt = ov == raw_str;
                                    let nid_s = node.id.clone();
                                    let key_s = key.clone();
                                    let val_s = ov.clone();
                                    drop_box = drop_box.child(
                                        div()
                                            .px(px(8.0))
                                            .py(px(5.0))
                                            .rounded(px(4.0))
                                            .cursor_pointer()
                                            .text_xs()
                                            .bg(rgb(if selected_opt { 0x2b2d42 } else { theme::BG_POPUP }))
                                            .text_color(rgb(if selected_opt {
                                                theme::ACCENT
                                            } else {
                                                theme::TEXT_PRIMARY
                                            }))
                                            .hover(|s| s.bg(rgb(0x2f3146)))
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(move |this, _, _, cx| {
                                                    let _ = this.model.lock().unwrap().set_node_config(
                                                        &nid_s,
                                                        &key_s,
                                                        Value::String(val_s.clone()),
                                                    );
                                                    this.open_select = None;
                                                    cx.notify();
                                                }),
                                            )
                                            .child(ol),
                                    );
                                }
                                field_col = field_col.child(drop_box);
                            }
                            body = body.child(field_col);
                            continue;
                        }

                        match field_widget_for(&node.type_id, &key, &val) {
                            FieldWidget::Boolean => {
                                let cur_bool = val.as_bool().unwrap_or(raw_str == "true");
                                let nid_b = node.id.clone();
                                let key_b = key.clone();
                                body = body.child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .px(px(9.0))
                                        .py(px(7.0))
                                        .rounded(px(6.0))
                                        .bg(rgb(theme::BG_INPUT))
                                        .border_1()
                                        .border_color(rgb(theme::BORDER_INPUT))
                                        .cursor_pointer()
                                        .hover(|s| s.border_color(rgb(0x46485e)))
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(move |this, _, _, cx| {
                                                let _ = this.model.lock().unwrap().set_node_config(
                                                    &nid_b,
                                                    &key_b,
                                                    Value::Bool(!cur_bool),
                                                );
                                                cx.notify();
                                            }),
                                        )
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(rgb(theme::TEXT_PRIMARY))
                                                .child(label_text),
                                        )
                                        .child(
                                            div()
                                                .px(px(8.0))
                                                .py(px(2.0))
                                                .rounded(px(99.0))
                                                .bg(rgb(if cur_bool { 0x1e4032 } else { 0x262734 }))
                                                .border_1()
                                                .border_color(rgb(if cur_bool {
                                                    theme::COMPLETED_GREEN
                                                } else {
                                                    0x3a3b4a
                                                }))
                                                .text_size(px(10.5))
                                                .text_color(rgb(if cur_bool {
                                                    theme::COMPLETED_GREEN
                                                } else {
                                                    theme::TEXT_MUTED
                                                }))
                                                .child(if cur_bool { "已开启" } else { "已关闭" }),
                                        ),
                                );
                            }
                            FieldWidget::Select(opts) => {
                                let is_open =
                                    self.open_select.as_ref() == Some(&(node.id.clone(), key.clone()));
                                let cur_label = opts
                                    .iter()
                                    .find(|(v, _)| *v == raw_str)
                                    .map(|(_, l)| (*l).to_string())
                                    .unwrap_or_else(|| raw_str.clone());
                                let nid_tog = node.id.clone();
                                let key_tog = key.clone();

                                let mut field_col = div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(5.0))
                                    .child(
                                        div()
                                            .text_xs()
                                            .font_weight(gpui::FontWeight::MEDIUM)
                                            .text_color(rgb(theme::TEXT_MUTED))
                                            .child(label_text),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .justify_between()
                                            .px(px(9.0))
                                            .py(px(7.0))
                                            .rounded(px(6.0))
                                            .bg(rgb(theme::BG_INPUT))
                                            .border_1()
                                            .border_color(rgb(if is_open {
                                                theme::ACCENT
                                            } else {
                                                theme::BORDER_INPUT
                                            }))
                                            .cursor_pointer()
                                            .text_xs()
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(move |this, _, _, cx| {
                                                    let pair = (nid_tog.clone(), key_tog.clone());
                                                    if this.open_select.as_ref() == Some(&pair) {
                                                        this.open_select = None;
                                                    } else {
                                                        this.open_select = Some(pair);
                                                    }
                                                    cx.notify();
                                                }),
                                            )
                                            .child(div().truncate().child(cur_label))
                                            .child(
                                                div()
                                                    .text_color(rgb(theme::TEXT_MUTED))
                                                    .child(if is_open { "▴" } else { "▾" }),
                                            ),
                                    );

                                if is_open {
                                    let mut drop_box = div()
                                        .p(px(4.0))
                                        .rounded(px(6.0))
                                        .bg(rgb(theme::BG_POPUP))
                                        .border_1()
                                        .border_color(rgb(0x3a3b4f))
                                        .flex()
                                        .flex_col()
                                        .gap(px(2.0));
                                    for (ov, ol) in opts {
                                        let selected_opt = *ov == raw_str;
                                        let nid_s = node.id.clone();
                                        let key_s = key.clone();
                                        let val_s = (*ov).to_string();
                                        drop_box = drop_box.child(
                                            div()
                                                .px(px(8.0))
                                                .py(px(5.0))
                                                .rounded(px(4.0))
                                                .cursor_pointer()
                                                .text_xs()
                                                .bg(rgb(if selected_opt {
                                                    0x2b2d42
                                                } else {
                                                    theme::BG_POPUP
                                                }))
                                                .text_color(rgb(if selected_opt {
                                                    theme::ACCENT
                                                } else {
                                                    theme::TEXT_PRIMARY
                                                }))
                                                .hover(|s| s.bg(rgb(0x2f3146)))
                                                .on_mouse_down(
                                                    MouseButton::Left,
                                                    cx.listener(move |this, _, _, cx| {
                                                        let _ =
                                                            this.model.lock().unwrap().set_node_config(
                                                                &nid_s,
                                                                &key_s,
                                                                Value::String(val_s.clone()),
                                                            );
                                                        this.open_select = None;
                                                        cx.notify();
                                                    }),
                                                )
                                                .child((*ol).to_string()),
                                        );
                                    }
                                    field_col = field_col.child(drop_box);
                                }
                                body = body.child(field_col);
                            }
                            FieldWidget::FilePath => {
                                let target = TextEditTarget::NodeConfig {
                                    node_id: node.id.clone(),
                                    key: key.clone(),
                                    multiline: false,
                                };
                                let editing_buf = self.editing.as_ref().and_then(|(t, b)| {
                                    if *t == target {
                                        Some(b.clone())
                                    } else {
                                        None
                                    }
                                });
                                let display = editing_buf
                                    .as_ref()
                                    .map(|b| format!("{}|", b))
                                    .unwrap_or_else(|| {
                                        if raw_str.is_empty() {
                                            "输入路径或点击右侧浏览…".to_string()
                                        } else {
                                            raw_str.clone()
                                        }
                                    });
                                let init_val = raw_str.clone();
                                let nid_pick = node.id.clone();
                                let key_pick = key.clone();
                                body = body.child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap(px(5.0))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(gpui::FontWeight::MEDIUM)
                                                .text_color(rgb(theme::TEXT_MUTED))
                                                .child(label_text),
                                        )
                                        .child(
                                            div()
                                                .flex()
                                                .gap(px(5.0))
                                                .child(
                                                    div()
                                                        .flex_1()
                                                        .min_w(px(0.0))
                                                        .px(px(9.0))
                                                        .py(px(7.0))
                                                        .rounded(px(6.0))
                                                        .bg(rgb(theme::BG_INPUT))
                                                        .border_1()
                                                        .border_color(rgb(if editing_buf.is_some() {
                                                            theme::ACCENT
                                                        } else {
                                                            theme::BORDER_INPUT
                                                        }))
                                                        .cursor_text()
                                                        .text_xs()
                                                        .text_color(rgb(
                                                            if raw_str.is_empty()
                                                                && editing_buf.is_none()
                                                            {
                                                                0x8f8a9d
                                                            } else {
                                                                theme::TEXT_PRIMARY
                                                            },
                                                        ))
                                                        .truncate()
                                                        .on_mouse_down(
                                                            MouseButton::Left,
                                                            cx.listener(move |this, _, _, cx| {
                                                                this.editing = Some((
                                                                    target.clone(),
                                                                    init_val.clone(),
                                                                ));
                                                                cx.notify();
                                                            }),
                                                        )
                                                        .child(display),
                                                )
                                                .child(
                                                    div()
                                                        .flex()
                                                        .items_center()
                                                        .px(px(9.0))
                                                        .rounded(px(6.0))
                                                        .bg(rgb(theme::BG_BTN_SECONDARY))
                                                        .border_1()
                                                        .border_color(rgb(0x363646))
                                                        .text_xs()
                                                        .text_color(rgb(theme::TEXT_PRIMARY))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(rgb(0x2a2b38)))
                                                        .on_mouse_down(
                                                            MouseButton::Left,
                                                            cx.listener(move |this, _, _, cx| {
                                                                this.pick_config_file_dialog(
                                                                    nid_pick.clone(),
                                                                    key_pick.clone(),
                                                                    cx,
                                                                );
                                                            }),
                                                        )
                                                        .child("浏览…"),
                                                ),
                                        ),
                                );
                            }
                            FieldWidget::Multiline => {
                                let target = TextEditTarget::NodeConfig {
                                    node_id: node.id.clone(),
                                    key: key.clone(),
                                    multiline: true,
                                };
                                let editing_buf = self.editing.as_ref().and_then(|(t, b)| {
                                    if *t == target {
                                        Some(b.clone())
                                    } else {
                                        None
                                    }
                                });
                                let is_ed = editing_buf.is_some();
                                let display = editing_buf
                                    .as_ref()
                                    .map(|b| format!("{}|", b))
                                    .unwrap_or_else(|| {
                                        if raw_str.is_empty() {
                                            "（点击输入多行文本/代码，支持 Ctrl+V 粘贴）".to_string()
                                        } else {
                                            raw_str.clone()
                                        }
                                    });
                                let init_val = raw_str.clone();
                                body = body.child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap(px(5.0))
                                        .child(
                                            div()
                                                .flex()
                                                .items_center()
                                                .justify_between()
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(gpui::FontWeight::MEDIUM)
                                                        .text_color(rgb(theme::TEXT_MUTED))
                                                        .child(label_text),
                                                )
                                                .when(is_ed, |d| {
                                                    d.child(
                                                        div()
                                                            .px(px(7.0))
                                                            .py(px(1.5))
                                                            .rounded(px(4.0))
                                                            .bg(rgb(theme::ACCENT))
                                                            .text_color(rgb(theme::ACCENT_TEXT))
                                                            .text_size(px(10.5))
                                                            .font_weight(gpui::FontWeight::BOLD)
                                                            .cursor_pointer()
                                                            .on_mouse_down(
                                                                MouseButton::Left,
                                                                cx.listener(|this, _, _, cx| {
                                                                    this.commit_active_edit(cx);
                                                                }),
                                                            )
                                                            .child("保存 (Ctrl+Enter)"),
                                                    )
                                                }),
                                        )
                                        .child(
                                            div()
                                                .min_h(px(78.0))
                                                .px(px(9.0))
                                                .py(px(7.0))
                                                .rounded(px(6.0))
                                                .bg(rgb(0x12131a))
                                                .border_1()
                                                .border_color(rgb(if is_ed {
                                                    theme::ACCENT
                                                } else {
                                                    theme::BORDER_INPUT
                                                }))
                                                .cursor_text()
                                                .text_size(px(11.5))
                                                .whitespace_normal()
                                                .text_color(rgb(
                                                    if raw_str.is_empty() && !is_ed {
                                                        0x8f8a9d
                                                    } else {
                                                        0xe3e0f2
                                                    },
                                                ))
                                                .on_mouse_down(
                                                    MouseButton::Left,
                                                    cx.listener(move |this, _, _, cx| {
                                                        this.editing = Some((
                                                            target.clone(),
                                                            init_val.clone(),
                                                        ));
                                                        cx.notify();
                                                    }),
                                                )
                                                .child(display),
                                        )
                                        .when(is_ed, |d| {
                                            d.child(
                                                div()
                                                    .text_size(px(10.0))
                                                    .text_color(rgb(0x88849e))
                                                    .child("Enter 换行 · Ctrl+Enter 保存 · Ctrl+V 粘贴 · Esc 取消"),
                                            )
                                        }),
                                );
                            }
                            FieldWidget::SingleLine => {
                                let target = TextEditTarget::NodeConfig {
                                    node_id: node.id.clone(),
                                    key: key.clone(),
                                    multiline: false,
                                };
                                let editing_buf = self.editing.as_ref().and_then(|(t, b)| {
                                    if *t == target {
                                        Some(b.clone())
                                    } else {
                                        None
                                    }
                                });
                                let display = editing_buf
                                    .as_ref()
                                    .map(|b| format!("{}|", b))
                                    .unwrap_or_else(|| {
                                        if raw_str.is_empty() {
                                            "（空，点击编辑）".to_string()
                                        } else {
                                            raw_str.clone()
                                        }
                                    });
                                let init_val = raw_str.clone();
                                body = body.child(
                                    div()
                                        .flex()
                                        .flex_col()
                                        .gap(px(5.0))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(gpui::FontWeight::MEDIUM)
                                                .text_color(rgb(theme::TEXT_MUTED))
                                                .child(label_text),
                                        )
                                        .child(
                                            div()
                                                .px(px(9.0))
                                                .py(px(7.0))
                                                .rounded(px(6.0))
                                                .bg(rgb(theme::BG_INPUT))
                                                .border_1()
                                                .border_color(rgb(if editing_buf.is_some() {
                                                    theme::ACCENT
                                                } else {
                                                    theme::BORDER_INPUT
                                                }))
                                                .cursor_text()
                                                .text_xs()
                                                .text_color(rgb(
                                                    if raw_str.is_empty()
                                                        && editing_buf.is_none()
                                                    {
                                                        0x8f8a9d
                                                    } else {
                                                        theme::TEXT_PRIMARY
                                                    },
                                                ))
                                                .on_mouse_down(
                                                    MouseButton::Left,
                                                    cx.listener(move |this, _, _, cx| {
                                                        this.editing = Some((
                                                            target.clone(),
                                                            init_val.clone(),
                                                        ));
                                                        cx.notify();
                                                    }),
                                                )
                                                .child(display),
                                        ),
                                );
                            }
                        }
                    }
                }
            }
            InspectorTab::Ports => {
                body = body.child(
                    div()
                        .text_xs()
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(rgb(theme::TEXT_MUTED))
                        .child("输入引脚"),
                );
                for p in &ports.inputs {
                    let col = theme::pin_type_color(&p.port_type);
                    body = body.child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .py(px(4.0))
                            .border_b_1()
                            .border_color(rgb(0x262730))
                            .text_xs()
                            .child(format!("{} ({})", p.label, p.id))
                            .child(div().text_color(rgb(col)).child(p.port_type.clone())),
                    );
                }
                body = body.child(
                    div()
                        .mt(px(8.0))
                        .text_xs()
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(rgb(theme::TEXT_MUTED))
                        .child("输出引脚"),
                );
                for p in &ports.outputs {
                    let col = theme::pin_type_color(&p.port_type);
                    body = body.child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .py(px(4.0))
                            .border_b_1()
                            .border_color(rgb(0x262730))
                            .text_xs()
                            .child(format!("{} ({})", p.label, p.id))
                            .child(div().text_color(rgb(col)).child(p.port_type.clone())),
                    );
                }
            }
            InspectorTab::Progress => {
                if let Some(st) = rt_state {
                    body = body.child(
                        div()
                            .p(px(10.0))
                            .rounded(px(8.0))
                            .bg(rgb(0x191a22))
                            .border_1()
                            .border_color(rgb(0x363543))
                            .flex()
                            .flex_col()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .flex()
                                    .justify_between()
                                    .text_xs()
                                    .child(format!("状态：{}", st.phase))
                                    .child(format!("访问 {} 次", st.visit)),
                            )
                            .when(!st.last_detail.is_empty(), |d| {
                                d.child(
                                    div()
                                        .text_xs()
                                        .text_color(rgb(theme::TEXT_MUTED))
                                        .child(st.last_detail.clone()),
                                )
                            })
                            .when_some(st.error.clone(), |d, err| {
                                d.child(
                                    div()
                                        .text_xs()
                                        .text_color(rgb(theme::FAILED_RED))
                                        .child(err),
                                )
                            }),
                    );

                    if !st.outputs.is_empty() {
                        let mut out_box = div()
                            .p(px(10.0))
                            .rounded(px(8.0))
                            .bg(rgb(0x14151c))
                            .border_1()
                            .border_color(rgb(0x2d2e3b))
                            .flex()
                            .flex_col()
                            .gap(px(6.0))
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .text_color(rgb(theme::TEXT_MUTED))
                                    .child("最近输出"),
                            );
                        for (k, v) in st.outputs {
                            let preview = match v {
                                Value::String(s) => s,
                                other => other.to_string(),
                            };
                            let clipped: String = preview.chars().take(120).collect();
                            out_box = out_box.child(
                                div()
                                    .flex()
                                    .justify_between()
                                    .gap(px(8.0))
                                    .text_size(px(11.5))
                                    .child(div().text_color(rgb(theme::TEXT_MUTED)).child(k))
                                    .child(
                                        div()
                                            .text_color(rgb(0xd6caff))
                                            .truncate()
                                            .child(clipped),
                                    ),
                            );
                        }
                        body = body.child(out_box);
                    }
                } else {
                    body = body.child(
                        div()
                            .text_xs()
                            .text_color(rgb(theme::TEXT_MUTED))
                            .child("尚未运行该节点。点击画布右上角「运行蓝图」查看实时进度与输出。"),
                    );
                }
            }
        }

        panel.child(body)
    }

    pub fn render_script_drawer(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let (output, include_meta, selected_nodes) = {
            let g = self.model.lock().unwrap();
            (
                g.decompile_active_script(),
                g.script_include_meta,
                g.active_tab()
                    .map(|t| t.selected_nodes.clone())
                    .unwrap_or_default(),
            )
        };

        let mut body = div()
            .id("script-drawer-scroll")
            .flex_1()
            .min_h(px(0.0))
            .overflow_scroll()
            .bg(rgb(theme::BG_CODE))
            .py(px(8.0))
            .flex()
            .flex_col();

        if let Some(decompiled) = output {
            let line_to_node = |ln: usize| -> Option<String> {
                decompiled
                    .line_map
                    .iter()
                    .find(|(_, sp)| ln >= sp.start_line && ln <= sp.end_line)
                    .map(|(nid, _)| nid.clone())
            };

            for (idx, raw_line) in decompiled.script.lines().enumerate() {
                let ln = idx + 1;
                let linked_node = line_to_node(ln);
                let is_selected = linked_node
                    .as_ref()
                    .map(|nid| selected_nodes.contains(nid))
                    .unwrap_or(false);
                let is_meta = raw_line.contains("@bp-meta");

                let mut row = div()
                    .flex()
                    .items_center()
                    .px(px(10.0))
                    .py(px(1.5))
                    .text_size(px(11.5))
                    .when(is_selected, |d| {
                        d.bg(theme::hex_alpha(theme::ACCENT, 42))
                            .border_l_2()
                            .border_color(rgb(theme::ACCENT))
                    })
                    .child(
                        div()
                            .w(px(30.0))
                            .pr(px(8.0))
                            .text_color(rgb(0x5c5a70))
                            .child(format!("{}", ln)),
                    )
                    .child(
                        div()
                            .text_color(rgb(if is_meta {
                                0x6c6a82
                            } else if raw_line.trim_start().starts_with("//") {
                                0x6c6a82
                            } else if raw_line.contains("bp.") {
                                0x75c7b5
                            } else {
                                0xe2e0ec
                            }))
                            .child(raw_line.to_string()),
                    );

                if let Some(nid) = linked_node {
                    row = row.cursor_pointer().on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            let mut g = this.model.lock().unwrap();
                            if let Some(tab) = g.active_tab_mut() {
                                tab.selected_nodes.clear();
                                tab.selected_nodes.insert(nid.clone());
                            }
                            cx.notify();
                        }),
                    );
                }

                body = body.child(row);
            }
        }

        div()
            .absolute()
            .top(px(94.0))
            .right(px(14.0))
            .bottom(px(52.0))
            .w(px(440.0))
            .rounded(px(11.0))
            .bg(rgb(0x14151e))
            .border_1()
            .border_color(rgb(0x3c3e54))
            .flex()
            .flex_col()
            .overflow_hidden()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(12.0))
                    .py(px(9.0))
                    .bg(rgb(0x171822))
                    .border_b_1()
                    .border_color(rgb(theme::BORDER_LINE))
                    .child(
                        div()
                            .text_xs()
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .child("蓝图源码（.bp.js · 纯 Rust 实时反编译）"),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .child(
                                div()
                                    .px(px(7.0))
                                    .py(px(3.0))
                                    .rounded(px(5.0))
                                    .cursor_pointer()
                                    .text_size(px(11.0))
                                    .bg(rgb(if include_meta { 0x2b2228 } else { 0x1e1f28 }))
                                    .text_color(rgb(if include_meta {
                                        theme::ACCENT
                                    } else {
                                        theme::TEXT_MUTED
                                    }))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _, _, cx| {
                                            let mut g = this.model.lock().unwrap();
                                            g.script_include_meta = !g.script_include_meta;
                                            cx.notify();
                                        }),
                                    )
                                    .child("@bp-meta"),
                            )
                            .child(
                                div()
                                    .px(px(6.0))
                                    .py(px(2.0))
                                    .rounded(px(4.0))
                                    .cursor_pointer()
                                    .text_xs()
                                    .text_color(rgb(theme::TEXT_MUTED))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _, _, cx| {
                                            this.model.lock().unwrap().script_drawer_open = false;
                                            cx.notify();
                                        }),
                                    )
                                    .child("×"),
                            ),
                    ),
            )
            .child(body)
    }

    pub fn render_review_bar(&mut self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let req = {
            let g = self.model.lock().unwrap();
            g.active_tab()
                .and_then(|t| t.active_pause.as_ref().map(|p| p.request.clone()))
        }?;

        Some(
            div()
                .id("review-bar")
                .flex()
                .flex_col()
                .gap(px(8.0))
                .px(px(16.0))
                .py(px(10.0))
                .bg(rgb(0x211d18))
                .border_t_2()
                .border_color(rgb(theme::PAUSED_AMBER))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(10.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .child(
                                    div()
                                        .px(px(8.0))
                                        .py(px(2.0))
                                        .rounded(px(99.0))
                                        .bg(rgb(0x4c3b1f))
                                        .border_1()
                                        .border_color(rgb(0x8a6930))
                                        .text_size(px(11.0))
                                        .text_color(rgb(0xffd68c))
                                        .child("人工核查"),
                                )
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(gpui::FontWeight::SEMIBOLD)
                                        .text_color(rgb(0xfff3da))
                                        .child(req.title),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .gap(px(8.0))
                                .child(
                                    div()
                                        .px(px(12.0))
                                        .py(px(6.0))
                                        .rounded(px(6.0))
                                        .bg(rgb(theme::APPROVE_BG))
                                        .text_color(rgb(theme::APPROVE_TEXT))
                                        .text_xs()
                                        .font_weight(gpui::FontWeight::BOLD)
                                        .cursor_pointer()
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(|this, _, _, cx| {
                                                this.model
                                                    .lock()
                                                    .unwrap()
                                                    .resolve_active_pause(true, String::new());
                                                cx.notify();
                                            }),
                                        )
                                        .child("通过并继续"),
                                )
                                .child(
                                    div()
                                        .px(px(12.0))
                                        .py(px(6.0))
                                        .rounded(px(6.0))
                                        .bg(rgb(theme::DANGER_BG))
                                        .border_1()
                                        .border_color(rgb(theme::DANGER_BORDER))
                                        .text_color(rgb(theme::DANGER_TEXT))
                                        .text_xs()
                                        .cursor_pointer()
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(|this, _, _, cx| {
                                                this.model
                                                    .lock()
                                                    .unwrap()
                                                    .resolve_active_pause(false, "人工拒绝".to_string());
                                                cx.notify();
                                            }),
                                        )
                                        .child("拒绝"),
                                ),
                        ),
                )
                .child(
                    div()
                        .text_xs()
                        .text_color(rgb(0xd5cfdf))
                        .child(format!("{} · 数据：{}", req.note, req.data_preview)),
                ),
        )
    }

    pub fn render_console(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let (open, ctab, logs, diags, history, status, running) = {
            let g = self.model.lock().unwrap();
            let t = g.active_tab();
            (
                g.console_open,
                g.console_tab,
                t.map(|t| t.logs.clone()).unwrap_or_default(),
                t.map(|t| t.diagnostics.clone()).unwrap_or_default(),
                t.map(|t| t.run_history.clone()).unwrap_or_default(),
                t.map(|t| t.last_run_status.clone())
                    .unwrap_or_else(|| "等待运行".to_string()),
                t.map(|t| t.running).unwrap_or(false),
            )
        };

        let err_count = diags.iter().filter(|d| d.severity == "error").count();
        let diag_badge_bg = if err_count > 0 {
            0x4e252e
        } else if !diags.is_empty() {
            0x4a3a1e
        } else {
            0x252736
        };
        let diag_badge_fg = if err_count > 0 {
            0xff9ca5
        } else if !diags.is_empty() {
            theme::PAUSED_AMBER
        } else {
            0xb7b3c9
        };

        let mut header = div()
            .flex()
            .items_center()
            .justify_between()
            .h(px(40.0))
            .px(px(12.0))
            .border_b_1()
            .border_color(rgb(0x292a34));

        let mut left = div().flex().items_center().gap(px(10.0)).child(
            div()
                .cursor_pointer()
                .text_xs()
                .font_weight(gpui::FontWeight::SEMIBOLD)
                .text_color(rgb(0xe3e0ec))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.console_open = !g.console_open;
                        cx.notify();
                    }),
                )
                .child(if open { "▾ 输出面板" } else { "▸ 输出面板" }),
        );

        for ct in [ConsoleTab::Log, ConsoleTab::Diagnostics, ConsoleTab::History] {
            let active = ctab == ct;
            let mut btn = div()
                .flex()
                .items_center()
                .gap(px(5.0))
                .px(px(9.0))
                .py(px(4.0))
                .rounded(px(6.0))
                .cursor_pointer()
                .text_xs()
                .bg(rgb(if active { 0x262533 } else { 0x15161d }))
                .text_color(rgb(if active {
                    theme::TEXT_PRIMARY
                } else {
                    theme::TEXT_MUTED
                }))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, _, cx| {
                        let mut g = this.model.lock().unwrap();
                        g.console_open = true;
                        g.console_tab = ct;
                        cx.notify();
                    }),
                )
                .child(console_tab_label(ct));

            if ct == ConsoleTab::Diagnostics {
                btn = btn.child(
                    div()
                        .px(px(5.0))
                        .rounded(px(99.0))
                        .bg(rgb(diag_badge_bg))
                        .text_size(px(10.5))
                        .text_color(rgb(diag_badge_fg))
                        .child(format!("{}", diags.len())),
                );
            }
            left = left.child(btn);
        }

        let right = div()
            .flex()
            .items_center()
            .gap(px(10.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .text_xs()
                    .text_color(rgb(0xb7b3c5))
                    .child(
                        div()
                            .w(px(6.0))
                            .h(px(6.0))
                            .rounded_full()
                            .bg(rgb(if running {
                                theme::ACCENT
                            } else {
                                theme::COMPLETED_GREEN
                            })),
                    )
                    .child(status),
            )
            .child(
                div()
                    .px(px(7.0))
                    .py(px(3.0))
                    .rounded(px(5.0))
                    .cursor_pointer()
                    .text_xs()
                    .text_color(rgb(theme::TEXT_MUTED))
                    .hover(|s| s.bg(rgb(0x2b2b36)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| {
                            if let Some(tab) = this.model.lock().unwrap().active_tab_mut() {
                                tab.logs.clear();
                            }
                            cx.notify();
                        }),
                    )
                    .child("清空"),
            );

        header = header.child(left).child(right);

        let mut console = div()
            .flex()
            .flex_col()
            .w_full()
            .h(px(if open { 174.0 } else { 41.0 }))
            .bg(rgb(0x15161d))
            .border_t_1()
            .border_color(rgb(theme::BORDER_LINE))
            .child(header);

        if open {
            let mut body = div()
                .id("console-scroll")
                .flex_1()
                .min_h(px(0.0))
                .overflow_y_scroll()
                .px(px(14.0))
                .py(px(8.0))
                .flex()
                .flex_col()
                .gap(px(4.0));

            match ctab {
                ConsoleTab::Log => {
                    if logs.is_empty() {
                        body = body.child(
                            div()
                                .text_xs()
                                .text_color(rgb(theme::TEXT_DIM))
                                .child("等待运行日志… 点击「运行蓝图」立即通过纯 Rust bp-core 执行。"),
                        );
                    } else {
                        for entry in logs.iter().rev().take(120) {
                            let lv_col = match entry.level.as_str() {
                                "good" => theme::COMPLETED_GREEN,
                                "warn" => theme::PAUSED_AMBER,
                                "error" => theme::FAILED_RED,
                                _ => 0xb4a5ff,
                            };
                            body = body.child(
                                div()
                                    .flex()
                                    .gap(px(10.0))
                                    .text_xs()
                                    .child(div().w(px(60.0)).text_color(rgb(0x9892a7)).child(entry.time.clone()))
                                    .child(div().w(px(42.0)).text_color(rgb(lv_col)).child(entry.level.clone()))
                                    .child(div().flex_1().text_color(rgb(0xd1cdda)).child(entry.message.clone())),
                            );
                        }
                    }
                }
                ConsoleTab::Diagnostics => {
                    if diags.is_empty() {
                        body = body.child(
                            div()
                                .text_xs()
                                .text_color(rgb(theme::COMPLETED_GREEN))
                                .child("✓ 当前蓝图静态诊断全部通过，无错误或告警。"),
                        );
                    } else {
                        for d in diags {
                            let is_err = d.severity == "error";
                            let target_nid = d.node_id.clone();
                            body = body.child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.0))
                                    .py(px(3.0))
                                    .cursor_pointer()
                                    .text_xs()
                                    .hover(|s| s.bg(rgb(0x1e1f2c)))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(move |this, _, _, cx| {
                                            if let Some(ref nid) = target_nid {
                                                let mut g = this.model.lock().unwrap();
                                                if let Some(tab) = g.active_tab_mut() {
                                                    tab.selected_nodes.clear();
                                                    tab.selected_nodes.insert(nid.clone());
                                                }
                                                cx.notify();
                                            }
                                        }),
                                    )
                                    .child(
                                        div()
                                            .px(px(6.0))
                                            .py(px(1.0))
                                            .rounded(px(4.0))
                                            .bg(rgb(if is_err { 0x4e252e } else { 0x4a3a1e }))
                                            .text_color(rgb(if is_err {
                                                0xff9ca5
                                            } else {
                                                theme::PAUSED_AMBER
                                            }))
                                            .child(if is_err { "ERROR" } else { "WARN" }),
                                    )
                                    .child(div().text_color(rgb(0xd5d1e0)).child(d.message)),
                            );
                        }
                    }
                }
                ConsoleTab::History => {
                    if history.is_empty() {
                        body = body.child(
                            div()
                                .text_xs()
                                .text_color(rgb(theme::TEXT_DIM))
                                .child("暂无运行记录。"),
                        );
                    } else {
                        for h in history {
                            let ok = h.status == "completed";
                            body = body.child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(10.0))
                                    .py(px(3.0))
                                    .text_xs()
                                    .child(div().text_color(rgb(0x9892a7)).child(h.started_at))
                                    .child(
                                        div()
                                            .text_color(rgb(if ok {
                                                theme::COMPLETED_GREEN
                                            } else {
                                                theme::FAILED_RED
                                            }))
                                            .child(h.status),
                                    )
                                    .child(div().text_color(rgb(0xd5d1e0)).child(h.summary)),
                            );
                        }
                    }
                }
            }

            console = console.child(body);
        }

        console
    }
}
