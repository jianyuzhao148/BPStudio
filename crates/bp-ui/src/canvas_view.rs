//! Interactive GPU blueprint canvas: dot grid, cubic Bezier wires, node cards, HUD bars, and .bp.js drawer.

use crate::app::{DragMode, StudioApp};
use crate::model::{resolve_node_ports, DocumentTab, PendingWire};
use crate::theme;
use bp_core::layout::estimate_node_size;
use bp_core::ports::infer_type_bindings;
use bp_core::types::{NodeInstance, NodeSpec, PinRef, PortSpec};
use gpui::{
    canvas, div, fill, point, prelude::*, px, rgb, size, Bounds, Context, MouseButton,
    MouseDownEvent, PathBuilder, Point,
};
use std::collections::{HashMap, HashSet};

const NODE_HEAD_H: f32 = 38.0;
const NODE_PINS_PAD_TOP: f32 = 6.0;
const PIN_ROW_H: f32 = 28.0;

#[derive(Clone)]
struct WireRenderItem {
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    color: u32,
    traversed: bool,
    dashed: bool,
}

fn pin_world_position(
    node: &NodeInstance,
    spec: Option<&NodeSpec>,
    ports: &[PortSpec],
    pin_id: &str,
    is_output: bool,
) -> (f32, f32) {
    let sz = estimate_node_size(node, spec);
    let idx = ports.iter().position(|p| p.id == pin_id).unwrap_or(0);
    let x = if is_output {
        (node.x + sz.width) as f32
    } else {
        node.x as f32
    };
    let y = node.y as f32 + NODE_HEAD_H + NODE_PINS_PAD_TOP + (idx as f32 + 0.5) * PIN_ROW_H;
    (x, y)
}

impl StudioApp {
    pub fn render_canvas_panel(&mut self, cx: &mut Context<Self>) -> impl IntoElement {
        // Snapshot the active tab geometry & visual data under a short lock
        let snap = {
            let g = self.model.lock().unwrap();
            let Some(tab) = g.active_tab() else {
                return div().flex_1().bg(rgb(theme::BG_BASE)).into_any_element();
            };
            let specs = g.registry.specs.clone();
            let bindings = infer_type_bindings(
                &tab.doc.nodes,
                &tab.doc.edges,
                &tab.doc.variables,
                &tab.doc.subgraphs,
                &specs,
                None,
                Some(&tab.doc),
            );

            let mut resolved_map = HashMap::new();
            for n in &tab.doc.nodes {
                let rp = resolve_node_ports(
                    n,
                    &tab.doc,
                    &specs,
                    bindings.get(&n.id).map(|s| s.as_str()),
                );
                resolved_map.insert(n.id.clone(), rp);
            }

            let mut connected_in = HashSet::new();
            let mut connected_out = HashSet::new();
            let mut wires = Vec::new();
            let by_id: HashMap<&str, &NodeInstance> =
                tab.doc.nodes.iter().map(|n| (n.id.as_str(), n)).collect();

            for edge in &tab.doc.edges {
                connected_out.insert((edge.from.node_id.clone(), edge.from.pin_id.clone()));
                connected_in.insert((edge.to.node_id.clone(), edge.to.pin_id.clone()));
                if let (Some(src), Some(dst)) = (
                    by_id.get(edge.from.node_id.as_str()),
                    by_id.get(edge.to.node_id.as_str()),
                ) {
                    let src_ports = &resolved_map[&src.id].outputs;
                    let dst_ports = &resolved_map[&dst.id].inputs;
                    let (x1, y1) = pin_world_position(
                        src,
                        specs.get(&src.type_id),
                        src_ports,
                        &edge.from.pin_id,
                        true,
                    );
                    let (x2, y2) = pin_world_position(
                        dst,
                        specs.get(&dst.type_id),
                        dst_ports,
                        &edge.to.pin_id,
                        false,
                    );
                    let ptype = src_ports
                        .iter()
                        .find(|p| p.id == edge.from.pin_id)
                        .map(|p| p.port_type.as_str())
                        .unwrap_or("Any");
                    wires.push(WireRenderItem {
                        x1,
                        y1,
                        x2,
                        y2,
                        color: theme::pin_type_color(ptype),
                        traversed: tab.traversed_edges.contains(&DocumentTab::edge_key(edge)),
                        dashed: false,
                    });
                }
            }

            if let Some(ref pw) = tab.pending_wire {
                if let Some(n) = by_id.get(pw.from_node_id.as_str()) {
                    let list = if pw.from_is_output {
                        &resolved_map[&n.id].outputs
                    } else {
                        &resolved_map[&n.id].inputs
                    };
                    let (px0, py0) = pin_world_position(
                        n,
                        specs.get(&n.type_id),
                        list,
                        &pw.from_pin_id,
                        pw.from_is_output,
                    );
                    let (x1, y1, x2, y2) = if pw.from_is_output {
                        (px0, py0, pw.cursor_world_x, pw.cursor_world_y)
                    } else {
                        (pw.cursor_world_x, pw.cursor_world_y, px0, py0)
                    };
                    wires.push(WireRenderItem {
                        x1,
                        y1,
                        x2,
                        y2,
                        color: theme::pin_type_color(&pw.port_type),
                        traversed: true,
                        dashed: true,
                    });
                }
            }

            let side_effect_count = tab
                .doc
                .nodes
                .iter()
                .filter(|n| {
                    matches!(
                        n.type_id.as_str(),
                        "file.write"
                            | "file.write-json"
                            | "file.save-image"
                            | "file.sync"
                            | "file.rename-ext"
                            | "excel.write"
                            | "xml.save"
                            | "system.exec"
                            | "net.http"
                    )
                })
                .count();
            let ai_count = tab
                .doc
                .nodes
                .iter()
                .filter(|n| n.type_id == "ai.agent")
                .count();
            let gate_count = tab
                .doc
                .nodes
                .iter()
                .filter(|n| n.type_id == "flow.pause" || n.type_id.starts_with("trigger."))
                .count();

            (
                tab.title.clone(),
                tab.doc.nodes.clone(),
                tab.doc.edges.len(),
                tab.pan_x,
                tab.pan_y,
                tab.zoom,
                tab.selected_nodes.clone(),
                tab.node_states.clone(),
                tab.running,
                tab.pending_wire.clone(),
                specs,
                resolved_map,
                connected_in,
                connected_out,
                wires,
                g.library_open,
                g.script_drawer_open,
                g.snap_to_grid,
                g.audit_mode,
                side_effect_count,
                ai_count,
                gate_count,
            )
        };

        let (
            title,
            nodes,
            edge_count,
            pan_x,
            pan_y,
            zoom,
            selected_nodes,
            node_states,
            running,
            pending_wire,
            specs,
            resolved_map,
            connected_in,
            connected_out,
            wires,
            library_open,
            script_drawer_open,
            snap_to_grid,
            audit_mode,
            side_effect_count,
            ai_count,
            gate_count,
        ) = snap;

        let model_for_origin = self.model.clone();
        let origin_writer = self.canvas_origin.clone();

        // Layer 1: GPU-painted dot grid + cubic Bezier wires
        let wires_for_paint = wires.clone();
        let bg_and_wires = canvas(
            move |bounds, _window, _cx| {
                let ox = f32::from(bounds.origin.x);
                let oy = f32::from(bounds.origin.y);
                let bw = f32::from(bounds.size.width);
                let bh = f32::from(bounds.size.height);
                if let Ok(mut o) = origin_writer.lock() {
                    *o = (ox, oy);
                }
                if let Ok(mut g) = model_for_origin.lock() {
                    g.canvas_viewport_size = (bw, bh);
                }
                bounds
            },
            move |bounds, _state, window, _cx| {
                let ox = f32::from(bounds.origin.x);
                let oy = f32::from(bounds.origin.y);
                let bw = f32::from(bounds.size.width);
                let bh = f32::from(bounds.size.height);

                // 22px radial dot grid matching studio.css `.viewport`
                let step = (22.0 * zoom).clamp(12.0, 56.0);
                let start_x = ((pan_x % step) + step) % step;
                let start_y = ((pan_y % step) + step) % step;
                let dot_color = rgb(theme::GRID_DOT);
                let mut y = start_y;
                while y < bh {
                    let mut x = start_x;
                    while x < bw {
                        window.paint_quad(fill(
                            Bounds::new(point(px(ox + x), px(oy + y)), size(px(1.6), px(1.6))),
                            dot_color,
                        ));
                        x += step;
                    }
                    y += step;
                }

                // Cubic Bezier wires (shadow halo + typed colored stroke)
                for w in &wires_for_paint {
                    let sx1 = ox + w.x1 * zoom + pan_x;
                    let sy1 = oy + w.y1 * zoom + pan_y;
                    let sx2 = ox + w.x2 * zoom + pan_x;
                    let sy2 = oy + w.y2 * zoom + pan_y;
                    let dx = (sx2 - sx1).abs().max(54.0 * zoom) * 0.5;
                    let p0: Point<gpui::Pixels> = point(px(sx1), px(sy1));
                    let c1: Point<gpui::Pixels> = point(px(sx1 + dx), px(sy1));
                    let c2: Point<gpui::Pixels> = point(px(sx2 - dx), px(sy2));
                    let p1: Point<gpui::Pixels> = point(px(sx2), px(sy2));

                    // Dark outline halo for clean wire crossings
                    let mut halo = PathBuilder::stroke(px((4.6 * zoom).max(2.6)));
                    halo.move_to(p0);
                    halo.cubic_bezier_to(p1, c1, c2);
                    if let Ok(path) = halo.build() {
                        window.paint_path(path, theme::hex_alpha(theme::BG_BASE, 215));
                    }

                    // Colored core stroke (GPUI cubic_bezier_to takes (to, ctrl1, ctrl2))
                    let stroke_w = if w.traversed { 3.0 } else { 2.0 };
                    let mut pb = PathBuilder::stroke(px((stroke_w * zoom).max(1.4)));
                    if w.dashed {
                        pb = pb.dash_array(&[px(6.0), px(4.0)]);
                    }
                    pb.move_to(p0);
                    pb.cubic_bezier_to(p1, c1, c2);
                    if let Ok(path) = pb.build() {
                        window.paint_path(path, rgb(w.color));
                    }
                }
            },
        )
        .absolute()
        .inset_0()
        .size_full();

        // Layer 2: Positioned Blueprint Node Cards
        let mut node_elements = Vec::with_capacity(nodes.len());
        for node in &nodes {
            let sp = specs.get(&node.type_id);
            let rp = &resolved_map[&node.id];
            let sz = estimate_node_size(node, sp);
            let sx = (node.x as f32) * zoom + pan_x;
            let sy = (node.y as f32) * zoom + pan_y;
            let card_w = (sz.width as f32) * zoom;

            let is_selected = selected_nodes.contains(&node.id);
            let rt_state = node_states.get(&node.id);
            let phase = rt_state.map(|s| s.phase.as_str()).unwrap_or("idle");
            let tint = theme::node_style_tint(sp.and_then(|s| s.style.as_deref()));
            let head_bg = theme::mix_hex(tint, theme::BG_NODE_HEAD, 0.12);

            let border_col = match phase {
                "running" => theme::ACCENT,
                "paused" => theme::PAUSED_AMBER,
                "failed" => theme::FAILED_RED,
                "completed" if !is_selected => 0x3b6e57,
                _ if is_selected => 0xff8e79,
                _ => theme::BORDER_NODE,
            };

            let display_title = node
                .name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| sp.map(|s| s.label.as_str()).unwrap_or(&node.type_id))
                .to_string();
            let type_sub = sp
                .map(|s| s.label.as_str())
                .unwrap_or(&node.type_id)
                .to_string();

            let nid_drag = node.id.clone();
            let nx0 = node.x;
            let ny0 = node.y;

            let mut head = div()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(6.0 * zoom))
                .px(px(10.0 * zoom))
                .h(px(NODE_HEAD_H * zoom))
                .bg(rgb(head_bg))
                .border_b_1()
                .border_color(rgb(theme::BORDER_NODE_HEAD))
                .rounded_t(px(10.0 * zoom))
                .cursor_grab()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, ev: &MouseDownEvent, _window, cx| {
                        cx.stop_propagation();
                        {
                            let mut g = this.model.lock().unwrap();
                            g.open_menu = None;
                            if let Some(tab) = g.active_tab_mut() {
                                if !ev.modifiers.shift {
                                    tab.selected_nodes.clear();
                                }
                                tab.selected_nodes.insert(nid_drag.clone());
                            }
                        }
                        this.drag_mode = Some(DragMode::MoveNode {
                            node_id: nid_drag.clone(),
                            start_mouse_x: f32::from(ev.position.x),
                            start_mouse_y: f32::from(ev.position.y),
                            start_node_x: nx0,
                            start_node_y: ny0,
                        });
                        cx.notify();
                    }),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0 * zoom))
                        .min_w(px(0.0))
                        .child(
                            div()
                                .w(px(8.0 * zoom))
                                .h(px(8.0 * zoom))
                                .rounded_full()
                                .bg(rgb(tint))
                                .flex_none(),
                        )
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .min_w(px(0.0))
                                .child(
                                    div()
                                        .text_size(px((13.0 * zoom).clamp(9.0, 18.0)))
                                        .font_weight(gpui::FontWeight::SEMIBOLD)
                                        .text_color(rgb(theme::TEXT_PRIMARY))
                                        .truncate()
                                        .child(display_title),
                                )
                                .when(node.name.is_some() && zoom >= 0.65, |d| {
                                    d.child(
                                        div()
                                            .text_size(px((10.0 * zoom).clamp(8.0, 13.0)))
                                            .text_color(rgb(theme::TEXT_MUTED))
                                            .truncate()
                                            .child(type_sub),
                                    )
                                }),
                        ),
                );

            if let Some(st) = rt_state {
                if st.visit > 0 {
                    head = head.child(
                        div()
                            .px(px(5.0 * zoom))
                            .py(px(1.0 * zoom))
                            .rounded(px(99.0))
                            .bg(rgb(0x2f2c3f))
                            .text_size(px((10.0 * zoom).clamp(8.0, 12.0)))
                            .text_color(rgb(0xd6caff))
                            .child(format!("×{}", st.visit)),
                    );
                }
            }

            // Pin rows
            let rows_len = rp.inputs.len().max(rp.outputs.len()).max(1);
            let mut pins_box = div()
                .flex()
                .flex_col()
                .py(px(NODE_PINS_PAD_TOP * zoom));

            for r in 0..rows_len {
                let in_pin = rp.inputs.get(r);
                let out_pin = rp.outputs.get(r);
                let mut row = div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .h(px(PIN_ROW_H * zoom))
                    .w_full();

                // Input side
                let left_cell = if let Some(pin) = in_pin {
                    let col = theme::pin_type_color(&pin.port_type);
                    let is_conn = connected_in.contains(&(node.id.clone(), pin.id.clone()));
                    let is_exec = pin.port_type == "Exec";
                    let is_arr = pin.port_type.ends_with("[]");
                    let nid_c = node.id.clone();
                    let pid_c = pin.id.clone();
                    let ptype_c = pin.port_type.clone();
                    let nid_r = node.id.clone();
                    let pid_r = pin.id.clone();

                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0 * zoom))
                        .pl(px(4.0 * zoom))
                        .min_w(px(0.0))
                        .cursor_pointer()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, ev: &MouseDownEvent, _window, cx| {
                                cx.stop_propagation();
                                let mut g = this.model.lock().unwrap();
                                let maybe_pw = g.active_tab().and_then(|t| t.pending_wire.clone());
                                if let Some(pw) = maybe_pw {
                                    if pw.from_is_output {
                                        let res = g.connect_pins(
                                            PinRef {
                                                node_id: pw.from_node_id,
                                                pin_id: pw.from_pin_id,
                                            },
                                            PinRef {
                                                node_id: nid_c.clone(),
                                                pin_id: pid_c.clone(),
                                            },
                                        );
                                        if let Err(err) = res {
                                            g.toast = Some(err);
                                        }
                                        if let Some(tab) = g.active_tab_mut() {
                                            tab.pending_wire = None;
                                        }
                                    } else if let Some(tab) = g.active_tab_mut() {
                                        tab.pending_wire = None;
                                    }
                                } else if let Some(tab) = g.active_tab_mut() {
                                    let (ox, oy) = *this.canvas_origin.lock().unwrap();
                                    let wx = (f32::from(ev.position.x) - ox - tab.pan_x) / tab.zoom;
                                    let wy = (f32::from(ev.position.y) - oy - tab.pan_y) / tab.zoom;
                                    tab.pending_wire = Some(PendingWire {
                                        from_node_id: nid_c.clone(),
                                        from_pin_id: pid_c.clone(),
                                        from_is_output: false,
                                        port_type: ptype_c.clone(),
                                        cursor_world_x: wx,
                                        cursor_world_y: wy,
                                    });
                                }
                                cx.notify();
                            }),
                        )
                        .on_mouse_down(
                            MouseButton::Right,
                            cx.listener(move |this, _ev: &MouseDownEvent, _window, cx| {
                                cx.stop_propagation();
                                this.model.lock().unwrap().disconnect_pin(&nid_r, &pid_r, false);
                                cx.notify();
                            }),
                        )
                        .child(
                            div()
                                .w(px(10.0 * zoom))
                                .h(px(10.0 * zoom))
                                .flex_none()
                                .border(px(1.6))
                                .border_color(rgb(col))
                                .when(!is_arr && !is_exec, |d| d.rounded_full())
                                .when(is_arr || is_exec, |d| d.rounded(px(2.5)))
                                .bg(rgb(if is_conn { col } else { 0x22212a })),
                        )
                        .child(
                            div()
                                .text_size(px((12.0 * zoom).clamp(8.5, 16.0)))
                                .text_color(rgb(if is_exec { 0xece8f2 } else { theme::TEXT_PIN }))
                                .truncate()
                                .child(pin.label.clone()),
                        )
                } else {
                    div()
                };

                // Output side
                let right_cell = if let Some(pin) = out_pin {
                    let col = theme::pin_type_color(&pin.port_type);
                    let is_conn = connected_out.contains(&(node.id.clone(), pin.id.clone()));
                    let is_exec = pin.port_type == "Exec";
                    let is_arr = pin.port_type.ends_with("[]");
                    let nid_c = node.id.clone();
                    let pid_c = pin.id.clone();
                    let ptype_c = pin.port_type.clone();
                    let nid_r = node.id.clone();
                    let pid_r = pin.id.clone();

                    div()
                        .flex()
                        .items_center()
                        .justify_end()
                        .gap(px(6.0 * zoom))
                        .pr(px(4.0 * zoom))
                        .min_w(px(0.0))
                        .cursor_pointer()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, ev: &MouseDownEvent, _window, cx| {
                                cx.stop_propagation();
                                let mut g = this.model.lock().unwrap();
                                let maybe_pw = g.active_tab().and_then(|t| t.pending_wire.clone());
                                if let Some(pw) = maybe_pw {
                                    if !pw.from_is_output {
                                        let res = g.connect_pins(
                                            PinRef {
                                                node_id: nid_c.clone(),
                                                pin_id: pid_c.clone(),
                                            },
                                            PinRef {
                                                node_id: pw.from_node_id,
                                                pin_id: pw.from_pin_id,
                                            },
                                        );
                                        if let Err(err) = res {
                                            g.toast = Some(err);
                                        }
                                        if let Some(tab) = g.active_tab_mut() {
                                            tab.pending_wire = None;
                                        }
                                    } else if let Some(tab) = g.active_tab_mut() {
                                        tab.pending_wire = None;
                                    }
                                } else if let Some(tab) = g.active_tab_mut() {
                                    let (ox, oy) = *this.canvas_origin.lock().unwrap();
                                    let wx = (f32::from(ev.position.x) - ox - tab.pan_x) / tab.zoom;
                                    let wy = (f32::from(ev.position.y) - oy - tab.pan_y) / tab.zoom;
                                    tab.pending_wire = Some(PendingWire {
                                        from_node_id: nid_c.clone(),
                                        from_pin_id: pid_c.clone(),
                                        from_is_output: true,
                                        port_type: ptype_c.clone(),
                                        cursor_world_x: wx,
                                        cursor_world_y: wy,
                                    });
                                }
                                cx.notify();
                            }),
                        )
                        .on_mouse_down(
                            MouseButton::Right,
                            cx.listener(move |this, _ev: &MouseDownEvent, _window, cx| {
                                cx.stop_propagation();
                                this.model.lock().unwrap().disconnect_pin(&nid_r, &pid_r, true);
                                cx.notify();
                            }),
                        )
                        .child(
                            div()
                                .text_size(px((12.0 * zoom).clamp(8.5, 16.0)))
                                .text_color(rgb(if is_exec { 0xece8f2 } else { theme::TEXT_PIN }))
                                .truncate()
                                .child(pin.label.clone()),
                        )
                        .child(
                            div()
                                .w(px(10.0 * zoom))
                                .h(px(10.0 * zoom))
                                .flex_none()
                                .border(px(1.6))
                                .border_color(rgb(col))
                                .when(!is_arr && !is_exec, |d| d.rounded_full())
                                .when(is_arr || is_exec, |d| d.rounded(px(2.5)))
                                .bg(rgb(if is_conn { col } else { 0x22212a })),
                        )
                } else {
                    div()
                };

                row = row.child(left_cell).child(right_cell);
                pins_box = pins_box.child(row);
            }

            // Progress / runtime footer strip
            let (prog_ink, prog_bg, prog_pct, prog_text) = match phase {
                "running" => (theme::ACCENT, 0x4f3030, 0.55_f32, "执行中…"),
                "paused" => (theme::PAUSED_AMBER, 0x4c3b1f, 0.65, "等待核查"),
                "completed" => (theme::COMPLETED_GREEN, 0x243c33, 1.0, "已完成"),
                "failed" => (theme::FAILED_RED, 0x4d2d37, 1.0, "执行失败"),
                _ => (theme::TEXT_DIM, 0x2c2935, 0.0, "就绪"),
            };

            let detail_text = rt_state
                .and_then(|s| {
                    if let Some(ref e) = s.error {
                        Some(e.clone())
                    } else if !s.last_detail.is_empty() {
                        Some(s.last_detail.clone())
                    } else {
                        None
                    }
                })
                .unwrap_or_else(|| prog_text.to_string())
                .replace(['\r', '\n'], " ");

            let nid_card = node.id.clone();
            let mut card = div()
                .absolute()
                .left(px(sx))
                .top(px(sy))
                .w(px(card_w))
                .rounded(px(11.0 * zoom))
                .bg(rgb(theme::BG_NODE))
                .border(px(if is_selected || phase != "idle" { 1.8 } else { 1.0 }))
                .border_color(rgb(border_col))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, ev: &MouseDownEvent, _window, cx| {
                        cx.stop_propagation();
                        let mut g = this.model.lock().unwrap();
                        g.open_menu = None;
                        if let Some(tab) = g.active_tab_mut() {
                            if !ev.modifiers.shift {
                                tab.selected_nodes.clear();
                            }
                            tab.selected_nodes.insert(nid_card.clone());
                        }
                        cx.notify();
                    }),
                )
                .child(head)
                .child(pins_box)
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(4.0 * zoom))
                        .px(px(10.0 * zoom))
                        .py(px(6.0 * zoom))
                        .bg(rgb(theme::BG_NODE_FOOT))
                        .border_t_1()
                        .border_color(rgb(0x32323d))
                        .rounded_b(px(10.0 * zoom))
                        .child(
                            div()
                                .flex()
                                .justify_between()
                                .text_size(px((10.5 * zoom).clamp(8.0, 13.0)))
                                .text_color(rgb(prog_ink))
                                .child(div().truncate().child(detail_text)),
                        )
                        .child(
                            div()
                                .h(px(3.5 * zoom))
                                .w_full()
                                .rounded(px(4.0))
                                .bg(rgb(prog_bg))
                                .child(
                                    div()
                                        .h_full()
                                        .w(gpui::relative(prog_pct))
                                        .rounded(px(4.0))
                                        .bg(rgb(prog_ink)),
                                ),
                        ),
                );

            // Red breakpoint dot top-left
            if node.breakpoint.unwrap_or(false) {
                card = card.child(
                    div()
                        .absolute()
                        .top(px(-5.0))
                        .left(px(-5.0))
                        .w(px(12.0))
                        .h(px(12.0))
                        .rounded_full()
                        .bg(rgb(0xe84d5b))
                        .border_2()
                        .border_color(rgb(theme::BG_TOPBAR)),
                );
            }

            node_elements.push(card);
        }

        // Layer 3: Floating Top HUD Bar & Run Group
        let top_hud = div()
            .absolute()
            .top(px(12.0))
            .left(px(14.0))
            .right(px(14.0))
            .flex()
            .flex_col()
            .gap(px(8.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(10.0))
                    // Breadcrumb pill
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .h(px(34.0))
                            .px(px(11.0))
                            .rounded(px(8.0))
                            .bg(rgb(theme::BG_HUD))
                            .border_1()
                            .border_color(rgb(theme::BORDER_HUD))
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .text_color(rgb(theme::TEXT_PRIMARY))
                                    .child(title),
                            )
                            .child(
                                div()
                                    .pl(px(8.0))
                                    .border_l_1()
                                    .border_color(rgb(0x3a3a48))
                                    .text_xs()
                                    .text_color(rgb(theme::TEXT_MUTED))
                                    .child(format!("{} 节点 · {} 连线", nodes.len(), edge_count)),
                            ),
                    )
                    // Canvas quick actions pill
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(3.0))
                            .h(px(34.0))
                            .px(px(5.0))
                            .rounded(px(8.0))
                            .bg(rgb(theme::BG_HUD))
                            .border_1()
                            .border_color(rgb(theme::BORDER_HUD))
                            .child(self.hud_btn("节点库", library_open, cx.listener(|this, _, _, cx| {
                                let mut g = this.model.lock().unwrap();
                                g.library_open = !g.library_open;
                                cx.notify();
                            })))
                            .child(self.hud_btn("撤销", false, cx.listener(|this, _, _, cx| {
                                this.model.lock().unwrap().undo();
                                cx.notify();
                            })))
                            .child(self.hud_btn("重做", false, cx.listener(|this, _, _, cx| {
                                this.model.lock().unwrap().redo();
                                cx.notify();
                            })))
                            .child(self.hud_btn("整理布局", false, cx.listener(|this, _, _, cx| {
                                this.model.lock().unwrap().auto_layout_active();
                                cx.notify();
                            })))
                            .child(self.hud_btn("网格吸附", snap_to_grid, cx.listener(|this, _, _, cx| {
                                let mut g = this.model.lock().unwrap();
                                g.snap_to_grid = !g.snap_to_grid;
                                cx.notify();
                            })))
                            .child(self.hud_btn("白盒审阅", audit_mode, cx.listener(|this, _, _, cx| {
                                let mut g = this.model.lock().unwrap();
                                g.audit_mode = !g.audit_mode;
                                cx.notify();
                            })))
                            .child(self.hud_btn(".bp.js 源码", script_drawer_open, cx.listener(|this, _, _, cx| {
                                let mut g = this.model.lock().unwrap();
                                g.script_drawer_open = !g.script_drawer_open;
                                cx.notify();
                            })))
                            .child(self.hud_btn("适合画布", false, cx.listener(|this, _, _, cx| {
                                this.model.lock().unwrap().fit_canvas();
                                cx.notify();
                            }))),
                    ),
            )
            // Sub-row: Audit summary pills + Primary Run/Stop button
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .child(audit_pill("纯 Rust 引擎", theme::RUNNING_TEAL, 0x14251f, 0x295241))
                            .when(side_effect_count > 0, |d| {
                                d.child(audit_pill(
                                    &format!("副作用 {}", side_effect_count),
                                    0xf46e7d,
                                    0x27151a,
                                    0x63313b,
                                ))
                            })
                            .when(ai_count > 0, |d| {
                                d.child(audit_pill(
                                    &format!("AI 节点 {}", ai_count),
                                    0xf5bd54,
                                    0x261e12,
                                    0x675024,
                                ))
                            })
                            .when(gate_count > 0, |d| {
                                d.child(audit_pill(
                                    &format!("门控/触发 {}", gate_count),
                                    0xb191ff,
                                    0x20192d,
                                    0x5c4378,
                                ))
                            }),
                    )
                    .child(
                        div()
                            .id("btn-run")
                            .flex()
                            .items_center()
                            .justify_center()
                            .h(px(34.0))
                            .px(px(14.0))
                            .rounded(px(7.0))
                            .cursor_pointer()
                            .bg(rgb(if running { theme::DANGER_BG } else { theme::ACCENT }))
                            .border_1()
                            .border_color(rgb(if running { theme::DANGER_BORDER } else { theme::ACCENT }))
                            .text_color(rgb(if running { theme::DANGER_TEXT } else { theme::ACCENT_TEXT }))
                            .text_xs()
                            .font_weight(gpui::FontWeight::BOLD)
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    cx.stop_propagation();
                                    this.trigger_run_or_stop(cx);
                                }),
                            )
                            .child(if running { "■ 停止运行" } else { "▶ 运行蓝图" }),
                    ),
            );

        // Layer 4: Bottom Legend + Zoom HUD
        let mut legend = div()
            .flex()
            .items_center()
            .gap(px(10.0))
            .h(px(30.0))
            .px(px(10.0))
            .rounded(px(8.0))
            .bg(rgb(theme::BG_HUD))
            .border_1()
            .border_color(rgb(theme::BORDER_HUD));
        for (name, col) in theme::pin_legend_items() {
            legend = legend.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(5.0))
                    .text_size(px(11.0))
                    .text_color(rgb(0xbab6c9))
                    .child(div().w(px(10.0)).h(px(2.5)).rounded(px(2.0)).bg(rgb(*col)))
                    .child(*name),
            );
        }

        let zoom_hud = div()
            .flex()
            .items_center()
            .gap(px(2.0))
            .h(px(30.0))
            .px(px(4.0))
            .rounded(px(8.0))
            .bg(rgb(theme::BG_HUD))
            .border_1()
            .border_color(rgb(theme::BORDER_HUD))
            .child(self.hud_btn("−", false, cx.listener(|this, _, _, cx| {
                let mut g = this.model.lock().unwrap();
                if let Some(tab) = g.active_tab_mut() {
                    tab.zoom = (tab.zoom / 1.15).clamp(0.3, 2.4);
                }
                cx.notify();
            })))
            .child(self.hud_btn(
                &format!("{}%", (zoom * 100.0).round() as i32),
                false,
                cx.listener(|this, _, _, cx| {
                    this.model.lock().unwrap().fit_canvas();
                    cx.notify();
                }),
            ))
            .child(self.hud_btn("+", false, cx.listener(|this, _, _, cx| {
                let mut g = this.model.lock().unwrap();
                if let Some(tab) = g.active_tab_mut() {
                    tab.zoom = (tab.zoom * 1.15).clamp(0.3, 2.4);
                }
                cx.notify();
            })));

        let bottom_hud = div()
            .absolute()
            .bottom(px(12.0))
            .left(px(14.0))
            .right(px(14.0))
            .flex()
            .items_center()
            .justify_between()
            .child(legend)
            .child(zoom_hud);

        let pan_x_cur = pan_x;
        let pan_y_cur = pan_y;

        let mut panel = div()
            .id("canvas-viewport")
            .relative()
            .flex_1()
            .min_h(px(160.0))
            .overflow_hidden()
            .bg(rgb(theme::BG_BASE))
            .on_scroll(cx.listener(Self::handle_canvas_scroll))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, _window, cx| {
                    this.commit_active_edit(cx);
                    {
                        let mut g = this.model.lock().unwrap();
                        g.open_menu = None;
                        if let Some(tab) = g.active_tab_mut() {
                            tab.selected_nodes.clear();
                            tab.pending_wire = None;
                        }
                    }
                    // Left-drag on empty canvas pans smoothly too!
                    this.drag_mode = Some(DragMode::Pan {
                        start_mouse_x: f32::from(ev.position.x),
                        start_mouse_y: f32::from(ev.position.y),
                        start_pan_x: pan_x_cur,
                        start_pan_y: pan_y_cur,
                    });
                    cx.notify();
                }),
            )
            .on_mouse_down(
                MouseButton::Middle,
                cx.listener(move |this, ev: &MouseDownEvent, _window, cx| {
                    this.drag_mode = Some(DragMode::Pan {
                        start_mouse_x: f32::from(ev.position.x),
                        start_mouse_y: f32::from(ev.position.y),
                        start_pan_x: pan_x_cur,
                        start_pan_y: pan_y_cur,
                    });
                    cx.notify();
                }),
            )
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, _window, cx| {
                    this.drag_mode = Some(DragMode::Pan {
                        start_mouse_x: f32::from(ev.position.x),
                        start_mouse_y: f32::from(ev.position.y),
                        start_pan_x: pan_x_cur,
                        start_pan_y: pan_y_cur,
                    });
                    cx.notify();
                }),
            )
            .child(bg_and_wires)
            .children(node_elements)
            .child(top_hud)
            .child(bottom_hud);

        // Wire-connecting banner tip
        if let Some(pw) = pending_wire {
            panel = panel.child(
                div()
                    .absolute()
                    .top(px(94.0))
                    .left(px(16.0))
                    .px(px(12.0))
                    .py(px(6.0))
                    .rounded(px(7.0))
                    .bg(rgb(0x252035))
                    .border_1()
                    .border_color(rgb(0x413951))
                    .text_xs()
                    .text_color(rgb(0xf1e9ff))
                    .child(format!(
                        "正在连线：{}.{}（{}）— 点击目标引脚完成连接，按 Esc 取消",
                        pw.from_node_id, pw.from_pin_id, pw.port_type
                    )),
            );
        }

        // Side-by-side .bp.js Script Drawer
        if script_drawer_open {
            panel = panel.child(self.render_script_drawer(cx));
        }

        panel.into_any_element()
    }

    fn hud_btn(
        &self,
        label: &str,
        active: bool,
        on_down: impl Fn(&MouseDownEvent, &mut gpui::Window, &mut gpui::App) + 'static,
    ) -> impl IntoElement {
        div()
            .flex()
            .items_center()
            .justify_center()
            .h(px(26.0))
            .px(px(8.0))
            .rounded(px(5.0))
            .cursor_pointer()
            .text_xs()
            .bg(rgb(if active { 0x2b2228 } else { theme::BG_HUD }))
            .text_color(rgb(if active { theme::ACCENT } else { theme::TEXT_MUTED }))
            .hover(|s| s.bg(rgb(0x2b2b36)).text_color(rgb(theme::TEXT_PRIMARY)))
            .on_mouse_down(MouseButton::Left, move |ev, win, cx| {
                cx.stop_propagation();
                on_down(ev, win, cx);
            })
            .child(label.to_string())
    }
}

fn audit_pill(label: &str, dot_col: u32, bg_col: u32, border_col: u32) -> impl IntoElement {
    div()
        .flex()
        .items_center()
        .gap(px(6.0))
        .h(px(26.0))
        .px(px(9.0))
        .rounded(px(99.0))
        .bg(rgb(bg_col))
        .border_1()
        .border_color(rgb(border_col))
        .text_size(px(11.0))
        .text_color(rgb(theme::TEXT_PRIMARY))
        .child(div().w(px(6.0)).h(px(6.0)).rounded_full().bg(rgb(dot_col)))
        .child(label.to_string())
}
