//! Agent / Provider / Security / Stdio External Plugin Settings Modal
//! backed by `bp_core::storage::NativeStores` + AES-256-GCM / Win32 DPAPI encryption.

use crate::app::{StudioApp, TextEditTarget};
use crate::graph_ops::SettingsTab;
use crate::model::StudioModel;
use crate::theme;
use bp_core::ext_plugin::ExternalPluginLaunch;
use bp_core::security::parse_command_args;
use gpui::{div, prelude::*, px, rgb, Context, MouseButton};

impl StudioApp {
    pub fn render_settings_modal(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        let (stab, providers, env_allow, loaded_plugins) = {
            let g = self.model.lock().unwrap();
            let plugins: Vec<(String, String, String, usize)> = g
                .loaded_plugins
                .iter()
                .map(|p| {
                    (
                        p.manifest.id.clone(),
                        p.manifest.name.clone(),
                        p.manifest.version.clone(),
                        p.manifest.nodes.len(),
                    )
                })
                .collect();
            (
                g.settings_tab,
                g.settings.providers.clone(),
                g.settings.exec_env_allowlist.clone(),
                plugins,
            )
        };

        let mut tabs_row = div()
            .flex()
            .gap(px(18.0))
            .px(px(20.0))
            .bg(rgb(0x14151c))
            .border_b_1()
            .border_color(rgb(theme::BORDER_LINE));

        for (tab_enum, label) in [
            (SettingsTab::Providers, "模型服务（API Key）"),
            (SettingsTab::Security, "安全策略"),
            (SettingsTab::Plugins, "外部插件（stdio JSON-RPC）"),
        ] {
            let active = stab == tab_enum;
            tabs_row = tabs_row.child(
                div()
                    .py(px(10.0))
                    .cursor_pointer()
                    .text_xs()
                    .border_b_2()
                    .border_color(rgb(if active { theme::ACCENT } else { 0x14151c }))
                    .text_color(rgb(if active { 0xffc0b4 } else { theme::TEXT_MUTED }))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            this.commit_active_edit(cx);
                            this.model.lock().unwrap().settings_tab = tab_enum;
                            cx.notify();
                        }),
                    )
                    .child(label),
            );
        }

        let mut body = div()
            .id("settings-modal-scroll")
            .flex_1()
            .min_h(px(0.0))
            .overflow_y_scroll()
            .p(px(18.0))
            .flex()
            .flex_col()
            .gap(px(12.0));

        match stab {
            SettingsTab::Providers => {
                body = body.child(
                    div()
                        .text_xs()
                        .text_color(rgb(theme::TEXT_MUTED))
                        .child("所有 API Key 通过 Win32 DPAPI 主密钥 + AES-256-GCM 加密写入本机，磁盘零明文存储；运行蓝图时自动注入纯 Rust ai.agent 节点（支持 Ctrl+V 直接粘贴 Key）。"),
                );
                for p in providers {
                    let has_key = !p.api_key.trim().is_empty();
                    let masked_key = if has_key {
                        let tail: String = p
                            .api_key
                            .chars()
                            .rev()
                            .take(4)
                            .collect::<String>()
                            .chars()
                            .rev()
                            .collect();
                        format!("••••••••••••{}", tail)
                    } else {
                        "点击输入或 Ctrl+V 粘贴 API Key…".to_string()
                    };

                    let pid_clear = p.id.clone();
                    body = body.child(
                        div()
                            .p(px(12.0))
                            .rounded(px(9.0))
                            .bg(rgb(0x13141c))
                            .border_1()
                            .border_color(rgb(0x2e2f3d))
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
                                            .flex()
                                            .items_center()
                                            .gap(px(8.0))
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                                    .child(p.name.clone()),
                                            )
                                            .child(
                                                div()
                                                    .px(px(6.0))
                                                    .py(px(1.5))
                                                    .rounded(px(4.0))
                                                    .bg(rgb(if has_key { 0x20372e } else { 0x232433 }))
                                                    .text_size(px(10.5))
                                                    .text_color(rgb(if has_key {
                                                        theme::COMPLETED_GREEN
                                                    } else {
                                                        theme::TEXT_MUTED
                                                    }))
                                                    .child(if has_key { "Key 已加密配置" } else { "未配置 Key" }),
                                            ),
                                    )
                                    .when(has_key, |d| {
                                        d.child(
                                            div()
                                                .px(px(7.0))
                                                .py(px(2.0))
                                                .rounded(px(4.0))
                                                .bg(rgb(theme::DANGER_BG))
                                                .text_size(px(11.0))
                                                .text_color(rgb(theme::DANGER_TEXT))
                                                .cursor_pointer()
                                                .on_mouse_down(
                                                    MouseButton::Left,
                                                    cx.listener(move |this, _, _, cx| {
                                                        let mut g = this.model.lock().unwrap();
                                                        if let Some(item) = g
                                                            .settings
                                                            .providers
                                                            .iter_mut()
                                                            .find(|x| x.id == pid_clear)
                                                        {
                                                            item.api_key.clear();
                                                        }
                                                        cx.notify();
                                                    }),
                                                )
                                                .child("清除 Key"),
                                        )
                                    }),
                            )
                            .child(
                                div()
                                    .flex()
                                    .gap(px(8.0))
                                    .child(self.provider_input_box(
                                        "Base URL",
                                        &p.id,
                                        "base_url",
                                        &p.base_url,
                                        &p.base_url,
                                        cx,
                                    ))
                                    .child(self.provider_input_box(
                                        "默认模型",
                                        &p.id,
                                        "default_model",
                                        &p.default_model,
                                        &p.default_model,
                                        cx,
                                    )),
                            )
                            .child(self.provider_input_box(
                                "API Key（本地 AES-256-GCM 加密）",
                                &p.id,
                                "api_key",
                                &p.api_key,
                                &masked_key,
                                cx,
                            )),
                    );
                }
            }
            SettingsTab::Security => {
                body = body
                    .child(
                        div()
                            .p(px(12.0))
                            .rounded(px(8.0))
                            .bg(rgb(0x14251f))
                            .border_1()
                            .border_color(rgb(0x295241))
                            .text_xs()
                            .text_color(rgb(0x94dfb8))
                            .child("✓ 已启用纯 Rust 工作区沙箱越界拦截、无 Shell 子进程启动、高危命令/Python 脚本强制人工确认，以及默认环境变量脱敏。"),
                    )
                    .child(
                        div()
                            .text_xs()
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgb(theme::TEXT_MUTED))
                            .child("允许透传给子进程的环境变量白名单"),
                    );

                let editing_env = matches!(self.editing, Some((TextEditTarget::SecurityEnvKey, _)));
                let env_disp = match &self.editing {
                    Some((TextEditTarget::SecurityEnvKey, buf)) => format!("{}|", buf),
                    _ => "输入环境变量名后按 Enter 添加（如 HTTP_PROXY）…".to_string(),
                };
                body = body.child(
                    div()
                        .px(px(10.0))
                        .py(px(7.0))
                        .rounded(px(6.0))
                        .bg(rgb(theme::BG_INPUT))
                        .border_1()
                        .border_color(rgb(if editing_env {
                            theme::ACCENT
                        } else {
                            theme::BORDER_INPUT
                        }))
                        .cursor_text()
                        .text_xs()
                        .text_color(rgb(if editing_env {
                            theme::TEXT_PRIMARY
                        } else {
                            0x8f8a9d
                        }))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                this.editing = Some((
                                    TextEditTarget::SecurityEnvKey,
                                    this.env_key_draft.clone(),
                                ));
                                cx.notify();
                            }),
                        )
                        .child(env_disp),
                );

                let mut chips = div().flex().flex_wrap().gap(px(6.0));
                if env_allow.is_empty() {
                    chips = chips.child(
                        div()
                            .text_xs()
                            .text_color(rgb(theme::TEXT_DIM))
                            .child("暂无白名单项（所有疑似密钥的环境变量默认剥离）。"),
                    );
                } else {
                    for key in env_allow {
                        let k_del = key.clone();
                        chips = chips.child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .px(px(8.0))
                                .py(px(4.0))
                                .rounded(px(6.0))
                                .bg(rgb(0x1b1c26))
                                .border_1()
                                .border_color(rgb(0x323344))
                                .text_xs()
                                .child(key)
                                .child(
                                    div()
                                        .cursor_pointer()
                                        .text_color(rgb(theme::DANGER_TEXT))
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(move |this, _, _, cx| {
                                                this.model
                                                    .lock()
                                                    .unwrap()
                                                    .settings
                                                    .exec_env_allowlist
                                                    .retain(|x| x != &k_del);
                                                cx.notify();
                                            }),
                                        )
                                        .child("×"),
                                ),
                        );
                    }
                }
                body = body.child(chips);
            }
            SettingsTab::Plugins => {
                body = body.child(
                    div()
                        .text_xs()
                        .text_color(rgb(theme::TEXT_MUTED))
                        .child("基于语言无关的 stdio JSON-RPC 2.0 隔离进程协议（Rust / Python / Go 均可编写），加载后自动注册到左侧节点库。"),
                );

                // Launch external plugin form
                let cmd_disp = match &self.editing {
                    Some((TextEditTarget::PluginCommand, b)) => format!("{}|", b),
                    _ if self.plugin_cmd_draft.is_empty() => "可执行命令（如 python 或 my-plugin.exe）…".to_string(),
                    _ => self.plugin_cmd_draft.clone(),
                };
                let args_disp = match &self.editing {
                    Some((TextEditTarget::PluginArgs, b)) => format!("{}|", b),
                    _ if self.plugin_args_draft.is_empty() => "启动参数（如 -u path/to/plugin.py）…".to_string(),
                    _ => self.plugin_args_draft.clone(),
                };

                body = body.child(
                    div()
                        .p(px(12.0))
                        .rounded(px(9.0))
                        .bg(rgb(0x12131a))
                        .border_1()
                        .border_color(rgb(0x303142))
                        .flex()
                        .flex_col()
                        .gap(px(8.0))
                        .child(
                            div()
                                .text_xs()
                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                .text_color(rgb(0xe2dcff))
                                .child("加载新的外部插件进程"),
                        )
                        .child(
                            div()
                                .px(px(9.0))
                                .py(px(6.0))
                                .rounded(px(6.0))
                                .bg(rgb(theme::BG_INPUT))
                                .border_1()
                                .border_color(rgb(theme::BORDER_INPUT))
                                .cursor_text()
                                .text_xs()
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(|this, _, _, cx| {
                                        this.editing = Some((
                                            TextEditTarget::PluginCommand,
                                            this.plugin_cmd_draft.clone(),
                                        ));
                                        cx.notify();
                                    }),
                                )
                                .child(cmd_disp),
                        )
                        .child(
                            div()
                                .px(px(9.0))
                                .py(px(6.0))
                                .rounded(px(6.0))
                                .bg(rgb(theme::BG_INPUT))
                                .border_1()
                                .border_color(rgb(theme::BORDER_INPUT))
                                .cursor_text()
                                .text_xs()
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(|this, _, _, cx| {
                                        this.editing = Some((
                                            TextEditTarget::PluginArgs,
                                            this.plugin_args_draft.clone(),
                                        ));
                                        cx.notify();
                                    }),
                                )
                                .child(args_disp),
                        )
                        .child(
                            div()
                                .flex()
                                .justify_end()
                                .child(
                                    div()
                                        .px(px(12.0))
                                        .py(px(6.0))
                                        .rounded(px(6.0))
                                        .bg(rgb(theme::ACCENT))
                                        .text_color(rgb(theme::ACCENT_TEXT))
                                        .text_xs()
                                        .font_weight(gpui::FontWeight::BOLD)
                                        .cursor_pointer()
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(|this, _, _, cx| {
                                                this.commit_active_edit(cx);
                                                let cmd = this.plugin_cmd_draft.trim().to_string();
                                                if !cmd.is_empty() {
                                                    let args = parse_command_args(&this.plugin_args_draft);
                                                    let env_allow = this
                                                        .model
                                                        .lock()
                                                        .unwrap()
                                                        .settings
                                                        .exec_env_allowlist
                                                        .clone();
                                                    StudioModel::spawn_external_plugin(
                                                        &this.model,
                                                        &this.rt,
                                                        ExternalPluginLaunch {
                                                            command: cmd,
                                                            args,
                                                            cwd: None,
                                                            env_allowlist: env_allow,
                                                            timeout_ms: 30_000,
                                                        },
                                                    );
                                                }
                                                cx.notify();
                                            }),
                                        )
                                        .child("启动并注册插件"),
                                ),
                        ),
                );

                if loaded_plugins.is_empty() {
                    body = body.child(
                        div()
                            .text_xs()
                            .text_color(rgb(theme::TEXT_DIM))
                            .child("当前未加载外部插件，内置 61 个纯 Rust 节点已全部就绪。"),
                    );
                } else {
                    for (id, name, ver, ncnt) in loaded_plugins {
                        body = body.child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .p(px(10.0))
                                .rounded(px(7.0))
                                .bg(rgb(0x13141c))
                                .border_1()
                                .border_color(rgb(0x2e2f3d))
                                .text_xs()
                                .child(format!("{} ({} v{})", name, id, ver))
                                .child(
                                    div()
                                        .text_color(rgb(theme::COMPLETED_GREEN))
                                        .child(format!("{} 个节点已注册", ncnt)),
                                ),
                        );
                    }
                }
            }
        }

        // Modal Backdrop + Dialog Box
        div()
            .id("settings-modal-backdrop")
            .absolute()
            .inset_0()
            .bg(theme::hex_alpha(0x07080d, 195))
            .flex()
            .items_center()
            .justify_center()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, _, cx| {
                    this.commit_active_edit(cx);
                    this.model.lock().unwrap().settings_open = false;
                    cx.notify();
                }),
            )
            .child(
                div()
                    .w(px(740.0))
                    .h(px(620.0))
                    .rounded(px(14.0))
                    .bg(rgb(0x171820))
                    .border_1()
                    .border_color(rgb(0x454055))
                    .flex()
                    .flex_col()
                    .overflow_hidden()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    // Header
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .px(px(20.0))
                            .py(px(14.0))
                            .border_b_1()
                            .border_color(rgb(theme::BORDER_LINE))
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(2.0))
                                    .child(
                                        div()
                                            .text_base()
                                            .font_weight(gpui::FontWeight::BOLD)
                                            .child("Agent、模型服务与外部插件管理"),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(theme::TEXT_MUTED))
                                            .child("纯 Rust 原生加密凭据库（DPAPI + AES-256-GCM）"),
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
                                            .bg(rgb(theme::ACCENT))
                                            .text_color(rgb(theme::ACCENT_TEXT))
                                            .text_xs()
                                            .font_weight(gpui::FontWeight::BOLD)
                                            .cursor_pointer()
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(|this, _, _, cx| {
                                                    this.commit_active_edit(cx);
                                                    let mut g = this.model.lock().unwrap();
                                                    if let Err(err) = g.save_settings_now() {
                                                        g.toast = Some(err);
                                                    }
                                                    cx.notify();
                                                }),
                                            )
                                            .child("加密保存"),
                                    )
                                    .child(
                                        div()
                                            .px(px(11.0))
                                            .py(px(6.0))
                                            .rounded(px(6.0))
                                            .bg(rgb(theme::BG_BTN_SECONDARY))
                                            .border_1()
                                            .border_color(rgb(0x32323e))
                                            .text_xs()
                                            .cursor_pointer()
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(|this, _, _, cx| {
                                                    this.commit_active_edit(cx);
                                                    this.model.lock().unwrap().settings_open = false;
                                                    cx.notify();
                                                }),
                                            )
                                            .child("关闭"),
                                    ),
                            ),
                    )
                    .child(tabs_row)
                    .child(body),
            )
    }

    fn provider_input_box(
        &self,
        label: &str,
        provider_id: &str,
        field: &str,
        raw_val: &str,
        display_when_idle: &str,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let target = TextEditTarget::ProviderField {
            provider_id: provider_id.to_string(),
            field: field.to_string(),
        };
        let editing_buf = self.editing.as_ref().and_then(|(t, buf)| {
            if *t == target {
                Some(buf.clone())
            } else {
                None
            }
        });
        let shown = editing_buf
            .as_ref()
            .map(|b| format!("{}|", b))
            .unwrap_or_else(|| display_when_idle.to_string());
        let init_val = raw_val.to_string();

        div()
            .flex_1()
            .flex()
            .flex_col()
            .gap(px(4.0))
            .child(
                div()
                    .text_size(px(11.0))
                    .text_color(rgb(theme::TEXT_MUTED))
                    .child(label.to_string()),
            )
            .child(
                div()
                    .px(px(8.0))
                    .py(px(6.0))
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
                    .text_color(rgb(if raw_val.is_empty() && editing_buf.is_none() {
                        0x8f8a9d
                    } else {
                        theme::TEXT_PRIMARY
                    }))
                    .truncate()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.commit_active_edit(cx);
                            this.editing = Some((target.clone(), init_val.clone()));
                            cx.notify();
                        }),
                    )
                    .child(shown),
            )
    }
}
