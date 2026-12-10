#![allow(dead_code)]
//! 1:1 dark Studio color palette & visual tokens ported from `renderer/studio.css` and `plugins/flow.cjs`.

use gpui::{rgba, Hsla};

pub const BG_BASE: u32 = 0x101116;
pub const BG_SURFACE: u32 = 0x15161c;
pub const BG_RAISED: u32 = 0x1c1d25;
pub const BG_TOPBAR: u32 = 0x14151b;
pub const BG_TABBAR: u32 = 0x111218;
pub const BG_TAB_ACTIVE: u32 = 0x1b1c24;
pub const BG_HUD: u32 = 0x191a21;
pub const BG_NODE: u32 = 0x1a1b23;
pub const BG_NODE_HEAD: u32 = 0x22222c;
pub const BG_NODE_FOOT: u32 = 0x16171d;
pub const BG_INPUT: u32 = 0x101117;
pub const BG_CODE: u32 = 0x0d0e14;
pub const BG_BTN_SECONDARY: u32 = 0x1e1f28;
pub const BG_BTN_SECONDARY_HOVER: u32 = 0x292a36;
pub const BG_POPUP: u32 = 0x1a1b24;

pub const BORDER_LINE: u32 = 0x2a2b35;
pub const BORDER_HUD: u32 = 0x31323e;
pub const BORDER_NODE: u32 = 0x41404d;
pub const BORDER_NODE_HEAD: u32 = 0x3b3946;
pub const BORDER_INPUT: u32 = 0x363644;

pub const TEXT_PRIMARY: u32 = 0xeae9f0;
pub const TEXT_MUTED: u32 = 0xa19ead;
pub const TEXT_DIM: u32 = 0x827e91;
pub const TEXT_PIN: u32 = 0xd6d3e1;

pub const ACCENT: u32 = 0xff826d;
pub const ACCENT_HOVER: u32 = 0xff9a87;
pub const ACCENT_TEXT: u32 = 0x291817;
pub const DATA_PURPLE: u32 = 0xa79af4;
pub const RUNNING_TEAL: u32 = 0x75c7b5;
pub const PAUSED_AMBER: u32 = 0xf5bd60;
pub const COMPLETED_GREEN: u32 = 0x91d9b6;
pub const FAILED_RED: u32 = 0xff8a7a;
pub const APPROVE_BG: u32 = 0x4bb589;
pub const APPROVE_TEXT: u32 = 0x10241b;
pub const DANGER_BG: u32 = 0x3b2229;
pub const DANGER_BORDER: u32 = 0x6b3845;
pub const DANGER_TEXT: u32 = 0xffb3be;

pub const GRID_DOT: u32 = 0x353441;

/// Helper to build a GPUI `Hsla` from `0xRRGGBB` and alpha `0x00..=0xFF`.
pub fn hex_alpha(rgb_hex: u32, alpha: u8) -> Hsla {
    rgba((rgb_hex << 8) | (alpha as u32)).into()
}

/// Blends `tint` over `base` by `weight` (0.0..=1.0), matching CSS `color-mix(in srgb, tint p%, base)`.
pub fn mix_hex(tint: u32, base: u32, weight: f32) -> u32 {
    let w = weight.clamp(0.0, 1.0);
    let r = (((tint >> 16) & 0xff) as f32 * w + ((base >> 16) & 0xff) as f32 * (1.0 - w)) as u32;
    let g = (((tint >> 8) & 0xff) as f32 * w + ((base >> 8) & 0xff) as f32 * (1.0 - w)) as u32;
    let b = ((tint & 0xff) as f32 * w + (base & 0xff) as f32 * (1.0 - w)) as u32;
    (r << 16) | (g << 8) | b
}

pub fn node_style_tint(style: Option<&str>) -> u32 {
    match style.unwrap_or("flow") {
        "flow" => 0xff987e,
        "file" => 0x86baf8,
        "data" => 0xbeabff,
        "agent" => 0xff9e89,
        "trigger" => 0xf5bd60,
        "excel" => 0x8dd6b1,
        "xml" => 0xebbf87,
        "loop" => 0xa79af4,
        "variable" => 0x75c7b5,
        _ => 0xb8b2cc,
    }
}

pub fn pin_type_color(port_type: &str) -> u32 {
    match port_type {
        "Exec" => 0xeeeaf3,
        "Text" | "Text[]" => 0xed9ad5,
        "Number" | "Number[]" => 0xc9dc78,
        "Boolean" | "Boolean[]" => 0xfa8785,
        "Image" => 0x79b9ff,
        "Image[]" => 0x59d9db,
        "Record" => 0xa4d4a2,
        "Record[]" => 0x88d3a8,
        "XML" => 0xf2b66e,
        "File" | "File[]" => 0xacc1dc,
        "JSON" | "JSON[]" => 0xd8b2ff,
        _ => 0xb8b2cc,
    }
}

pub fn pin_legend_items() -> &'static [(&'static str, u32)] {
    &[
        ("执行", 0xeeeaf3),
        ("文本", 0xed9ad5),
        ("数值", 0xc9dc78),
        ("布尔", 0xfa8785),
        ("图片", 0x79b9ff),
        ("数据行", 0x88d3a8),
        ("JSON", 0xd8b2ff),
        ("文件", 0xacc1dc),
    ]
}
