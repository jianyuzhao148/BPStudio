"""Shared 100% theme-agnostic 2D tilemap geometry, rendering helpers & Theme Pack loader.

Zero biome/species names are hardcoded in this module. All aesthetics, palettes, atmosphere overlays,
terrains, props (grouped into 7 abstract ecological roles), and interactables live in pure-data JSON
Theme Packs under `themes/<themeId>.json` (or are generated dynamically by the Director Agent).
"""
from __future__ import annotations

import copy
import json
import math
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

STUDIO_ROOT = Path(__file__).resolve().parent.parent
THEMES_DIR = STUDIO_ROOT / "themes"
DEFAULT_THEME_ID = "sunken_reef"

TILE_SIZE = 64
METERS_PER_TILE = 1.0
CAMERA_ELEVATION_DEG = 35.0
EXTRUDE_PX = 2
ATLAS_MARGIN_PX = EXTRUDE_PX
ATLAS_SPACING_PX = EXTRUDE_PX * 2
DUAL_GRID_COLS = 4
DUAL_GRID_ROWS = 4
DUAL_GRID_COUNT = 16
DUAL_GRID_OFFSET_PX = -TILE_SIZE // 2  # -32 px

DEFAULT_LEVEL_WIDTH = 72
DEFAULT_LEVEL_HEIGHT = 56
MAX_LEVEL_DIM = 256

# Character & navigation proportion contract (6.5-7.5 head ratio, baked 3D -> 2D frame 192-256 px)
CHAR_HEIGHT_MIN_TILES = 2.5
CHAR_HEIGHT_MAX_TILES = 3.0
CHAR_HEIGHT_DEFAULT_PX = 176  # 2.75 tiles
ROAD_WIDTH_MIN_TILES = 3
ROAD_WIDTH_MAX_TILES = 4

PROP_OUTLINE_WIDTH_PX = 0.0   # 0 = preserve model's own hand-inked lines; set >0.25 in theme pack if needed
SHADOW_ASPECT = 0.36

VALID_ROLES = ("barrier", "skirt", "landmark", "hero_cluster", "filler_cluster", "accent", "edge_accent")

# Generic minimal fallback palette/atmosphere if a brand-new AI spec omits optional fields
BASE_PALETTE: dict[str, Any] = {
    "name": "default",
    "baseGroundHex": "#C8DDD6",
    "pathHex": "#EFEAD6",
    "plazaHex": "#DDD8C4",
    "hazardHex": "#528CA4",
    "barrierHex": "#C8CEC4",
    "shadowHex": "#2C5668",
    "shadowAlpha": 70,
    "sunAngleDeg": 135.0,
    "castShadowLength": 0.38,
    "outlineHex": "#2A4450",
    "outlineWidthPx": 0.0,
    "bottomBlendStrength": 0.45,
    "bottomBlendFrac": 0.15,
    "bottomBlendHex": "#E2DDD0",
    "bedTintHex": "#5A8892",
    "tintHex": "#B8D4D0",
    "tintStrength": 0.05,
    "gradeStrength": 0.25,
    "mistHex": "#78A8B0",
    "dustHex": "#FFF8DC",
    "accentHex": "#E09070",
}

BASE_ATMOSPHERE: dict[str, Any] = {
    "surfaceOverlay": "none",       # "caustics" | "canopy_dapple" | "none"
    "surfaceOverlayStrength": 0.0,
    "surfaceOverlayColor": "#FFFCE8",
    "surfaceOverlayScale": 1.0,
    "lightShafts": 0.0,
    "lightShaftColor": "#FFFBE6",
    "lightShaftAngleDeg": 32.0,
    "particles": "pollen",          # "bubbles" | "pollen" | "leaves" | "snow" | "embers" | "none"
    "particleColor": "#FFF8DC",
    "particleDensity": 0.8,
    "depthTint": "#588A98",
    "depthTintStrength": 0.05,
    "vignetteStrength": 0.22,
    "groundTextureDetail": 0.45,    # 0.0 = ultra-silky wash, 1.0 = full painted tile detail
    "macroCloudStrength": 0.14,
}


def load_json(path: str | Path) -> Any:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def save_json(path: str | Path, data: Any) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    with open(p, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    return p


def list_themes() -> list[str]:
    if not THEMES_DIR.is_dir():
        return []
    return sorted(p.stem for p in THEMES_DIR.glob("*.json"))


def normalize_prop_role(prop: dict[str, Any]) -> str:
    """Return canonical abstract ecological role (supports legacy v1 `kind` field without theme names)."""
    role = str(prop.get("role") or "").strip().lower()
    if role in VALID_ROLES:
        return role
    kind = str(prop.get("kind") or "").strip().lower()
    if kind in ("cliff_pillar", "cliff", "wall", "barrier"):
        return "barrier"
    if kind in ("micro_decal", "micro", "decal_prop", "decal"):
        return "edge_accent"
    if kind in ("accent_prop", "accent", "boulder"):
        return "accent"
    if kind in ("landmark", "ruin", "structure"):
        return "landmark"
    if kind in ("skirt", "border"):
        return "skirt"
    if kind == "tree":
        return "hero_cluster"
    if kind == "cluster":
        return "filler_cluster" if float(prop.get("targetHeightTiles", 1.2)) <= 1.12 else "hero_cluster"
    return "filler_cluster"


def normalize_theme(doc: dict[str, Any]) -> dict[str, Any]:
    out = copy.deepcopy(doc or {})
    pal = {**BASE_PALETTE, **(out.get("palette") or {})}
    # Legacy alias fallback for v1 palette keys (generic, no theme branching)
    if "plazaHex" not in (out.get("palette") or {}) and "cobbleHex" in pal:
        pal["plazaHex"] = pal["cobbleHex"]
    if "hazardHex" not in (out.get("palette") or {}) and "waterHex" in pal:
        pal["hazardHex"] = pal["waterHex"]
    if "barrierHex" not in (out.get("palette") or {}) and "cliffHex" in pal:
        pal["barrierHex"] = pal["cliffHex"]
    if "bottomBlendHex" not in (out.get("palette") or {}):
        pal["bottomBlendHex"] = pal["baseGroundHex"]
    if "bedTintHex" not in (out.get("palette") or {}):
        pal["bedTintHex"] = pal["shadowHex"]
    out["palette"] = pal
    out["atmosphere"] = {**BASE_ATMOSPHERE, **(out.get("atmosphere") or {})}
    out["id"] = str(out.get("id") or DEFAULT_THEME_ID)
    out["label"] = str(out.get("label") or out["id"])
    for p in out.get("props") or []:
        p["role"] = normalize_prop_role(p)
    return out


def load_theme(theme_ref: str | Path | None = None) -> dict[str, Any]:
    """Load a Theme Pack from an explicit JSON file path or `themes/<id>.json`."""
    raw = str(theme_ref or "").strip()
    candidates: list[Path] = []
    if raw:
        p = Path(raw)
        if p.is_file():
            candidates.append(p)
        elif (STUDIO_ROOT / raw).is_file():
            candidates.append(STUDIO_ROOT / raw)
        slug = raw.lower().removesuffix(".json")
        if (THEMES_DIR / f"{slug}.json").is_file():
            candidates.append(THEMES_DIR / f"{slug}.json")
        # Soft prefix/substring match against installed theme JSON stems (no hardcoded names)
        for tf in sorted(THEMES_DIR.glob("*.json")) if THEMES_DIR.is_dir() else []:
            if tf.stem.lower() in slug or slug in tf.stem.lower():
                candidates.append(tf)
    default_p = THEMES_DIR / f"{DEFAULT_THEME_ID}.json"
    if default_p.is_file():
        candidates.append(default_p)
    if THEMES_DIR.is_dir():
        candidates.extend(sorted(THEMES_DIR.glob("*.json")))
    for c in candidates:
        if c.is_file():
            return normalize_theme(load_json(c))
    return normalize_theme({"id": DEFAULT_THEME_ID, "terrains": [], "props": [], "interactables": []})


# Back-compat alias for existing callers
def get_preset(preset_id: str | None) -> dict[str, Any]:
    return load_theme(preset_id)


def terrain_slot_hex(t: dict[str, Any], pal: dict[str, Any]) -> str:
    """Resolve target hex purely from terrain `baseHex`/`targetHex` or generic `intValue` slot 0..4."""
    explicit = t.get("targetHex") or t.get("baseHex")
    if explicit:
        return str(explicit)
    iv = int(t.get("intValue", 0))
    slot_keys = ("baseGroundHex", "pathHex", "plazaHex", "hazardHex", "barrierHex")
    key = slot_keys[max(0, min(len(slot_keys) - 1, iv))]
    return str(pal.get(key) or pal.get("baseGroundHex") or "#C8DDD6")


def hex_to_rgb(h: str) -> tuple[int, int, int]:
    s = str(h or "#888888").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) != 6:
        return (136, 136, 136)
    return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))


def periodic_fbm(size: int, base_freq: int = 3, octaves: int = 4, seed: int = 42) -> np.ndarray:
    """Generate a strictly toroidal (period = size) smooth value noise array in [0, 1]."""
    rng = np.random.default_rng(seed)
    acc = np.zeros((size, size), dtype=np.float32)
    amp = 1.0
    norm = 0.0
    coords = np.arange(size, dtype=np.float32)
    for o in range(octaves):
        freq = max(1, base_freq * (2 ** o))
        grid = rng.random((freq, freq), dtype=np.float32)
        u = (coords / size) * freq
        i0 = np.floor(u).astype(np.int32) % freq
        i1 = (i0 + 1) % freq
        fu = u - np.floor(u)
        su = fu * fu * (3.0 - 2.0 * fu)
        v00 = grid[np.ix_(i0, i0)]
        v01 = grid[np.ix_(i0, i1)]
        v10 = grid[np.ix_(i1, i0)]
        v11 = grid[np.ix_(i1, i1)]
        top = v00 * (1.0 - su[None, :]) + v01 * su[None, :]
        bot = v10 * (1.0 - su[None, :]) + v11 * su[None, :]
        layer = top * (1.0 - su[:, None]) + bot * su[:, None]
        acc += layer * amp
        norm += amp
        amp *= 0.5
    out = acc / max(norm, 1e-6)
    lo, hi = float(out.min()), float(out.max())
    if hi - lo > 1e-6:
        out = (out - lo) / (hi - lo)
    return out


def make_toroidal_seamless(img: Image.Image, target_size: int) -> Image.Image:
    """Convert any flat texture into a strictly periodic seamless tile via 2-pass separable 1D cosine roll blending.

    Unlike a single 2D diagonal roll (which leaves the shifted copy's seam unmasked at edge midpoints),
    separable X-then-Y cosine blending masks every original boundary strictly with interior pixels.
    """
    rgb = img.convert("RGB").resize((target_size, target_size), Image.Resampling.LANCZOS)
    arr = np.asarray(rgb, dtype=np.float32)
    half = target_size // 2
    t = np.linspace(0.0, 2.0 * math.pi, target_size, endpoint=False, dtype=np.float32)
    w1d = 0.5 * (1.0 - np.cos(t))
    denom1d = np.sqrt(np.maximum(w1d * w1d + (1.0 - w1d) * (1.0 - w1d), 0.5))

    # Pass 1: horizontal toroidal blend
    mu_x = arr.mean(axis=(0, 1), keepdims=True)
    sx = np.roll(arr, half, axis=1)
    wx = w1d[None, :, None]
    bx = arr * wx + sx * (1.0 - wx)
    hx = mu_x + (bx - mu_x) / denom1d[None, :, None]

    # Pass 2: vertical toroidal blend (preserves exact horizontal periodicity)
    mu_y = hx.mean(axis=(0, 1), keepdims=True)
    sy = np.roll(hx, half, axis=0)
    wy = w1d[:, None, None]
    by = hx * wy + sy * (1.0 - wy)
    hy = mu_y + (by - mu_y) / denom1d[:, None, None]
    return Image.fromarray(np.clip(hy, 0, 255).astype(np.uint8), mode="RGB")


def extrude_tile_atlas(tiles: list[Image.Image], cols: int, rows: int, tile_size: int = TILE_SIZE, extrude: int = EXTRUDE_PX) -> tuple[Image.Image, Image.Image]:
    """Pack RGBA tiles into both raw (cols*S x rows*S) and extruded (margin=E, spacing=2E) atlases."""
    raw = Image.new("RGBA", (cols * tile_size, rows * tile_size), (0, 0, 0, 0))
    slot = tile_size + 2 * extrude
    ext = Image.new("RGBA", (cols * slot, rows * slot), (0, 0, 0, 0))
    for idx, tile in enumerate(tiles[: cols * rows]):
        r, c = divmod(idx, cols)
        t = tile.convert("RGBA")
        if t.size != (tile_size, tile_size):
            t = t.resize((tile_size, tile_size), Image.Resampling.LANCZOS)
        raw.paste(t, (c * tile_size, r * tile_size))
        arr = np.asarray(t, dtype=np.uint8)
        padded = np.pad(arr, ((extrude, extrude), (extrude, extrude), (0, 0)), mode="edge")
        ext.paste(Image.fromarray(padded, mode="RGBA"), (c * slot, r * slot))
    return raw, ext


def draw_additive_glow(canvas: Image.Image, cx: int, cy: int, radius_px: int, tint_hex: str, strength: float = 0.24) -> None:
    """Stamp a soft Gaussian radial glow pool onto canvas using additive blending."""
    r = max(12, int(radius_px))
    x0, y0 = max(0, cx - r), max(0, cy - r)
    x1, y1 = min(canvas.width, cx + r), min(canvas.height, cy + r)
    if x1 <= x0 or y1 <= y0:
        return
    ys, xs = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    dx = (xs - cx) / r
    dy = (ys - cy) / (r * 0.72)
    d2 = dx * dx + dy * dy
    g = np.exp(-d2 * 3.0) * np.clip(1.0 - np.sqrt(d2), 0.0, 1.0)
    rgb = np.array(hex_to_rgb(tint_hex), dtype=np.float32) * float(strength)
    region = np.asarray(canvas.crop((x0, y0, x1, y1)), dtype=np.float32)
    region[..., :3] = np.clip(region[..., :3] + g[..., None] * rgb[None, None, :], 0, 255)
    canvas.paste(Image.fromarray(region.astype(np.uint8), mode="RGBA"), (x0, y0))


def draw_sparkle(canvas: Image.Image, cx: int, cy: int, size_px: int = 12, tint_hex: str = "#FFF6D2") -> None:
    """Draw a delicate 4-point sparkle star over an interactable."""
    r = max(8, int(size_px) + 4)
    ov = Image.new("RGBA", (r * 2 + 1, r * 2 + 1), (0, 0, 0, 0))
    d = ImageDraw.Draw(ov)
    rgb = hex_to_rgb(tint_hex)
    s = max(5, int(size_px))
    d.polygon([(r, r - s), (r + 2, r - 2), (r + s, r), (r + 2, r + 2),
               (r, r + s), (r - 2, r + 2), (r - s, r), (r - 2, r - 2)], fill=(*rgb, 235))
    d.ellipse((r - 3, r - 3, r + 3, r + 3), fill=(255, 255, 255, 255))
    ov = ov.filter(ImageFilter.GaussianBlur(radius=0.4))
    dx, dy = cx - r, cy - r
    sx0, sy0 = max(0, -dx), max(0, -dy)
    dx0, dy0 = max(0, dx), max(0, dy)
    cw, ch = min(ov.width - sx0, canvas.width - dx0), min(ov.height - sy0, canvas.height - dy0)
    if cw > 0 and ch > 0:
        canvas.alpha_composite(ov.crop((sx0, sy0, sx0 + cw, sy0 + ch)), (dx0, dy0))


def draw_hero_silhouette(
    canvas: Image.Image,
    foot_x: int,
    foot_y: int,
    height_px: int = CHAR_HEIGHT_DEFAULT_PX,
    is_enemy: bool = False,
    draw_frame_box: bool = True,
    outline_hex: str = "#2A4450",
    shadow_hex: str = "#2C5668",
) -> None:
    """Draw a sleek 7-head-ratio stylized hero/enemy scale reference."""
    overlay = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    h = float(height_px)
    head_r = h / 14.5

    sw = int(h * 0.24)
    sh = int(sw * SHADOW_ASPECT)
    s_rgb = hex_to_rgb(shadow_hex)
    shadow = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    ImageDraw.Draw(shadow).ellipse((foot_x - sw, foot_y - sh, foot_x + sw, foot_y + sh), fill=(*s_rgb, 68))
    canvas.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(radius=4)))

    fill_main = (182, 92, 120, 255) if is_enemy else (112, 78, 172, 255)
    fill_shade = (140, 68, 94, 255) if is_enemy else (82, 54, 134, 255)
    fill_cloak = (232, 200, 118, 255) if not is_enemy else (86, 70, 102, 255)
    skin = (244, 220, 202, 255)
    outline = (*hex_to_rgb(outline_hex), 235)
    ow = 2

    leg_top = foot_y - h * 0.48
    torso_top = foot_y - h * 0.81
    head_cy = foot_y - h * 0.905

    d.polygon([(foot_x - h * 0.065, leg_top), (foot_x - h * 0.01, leg_top), (foot_x - h * 0.025, foot_y), (foot_x - h * 0.07, foot_y)], fill=fill_shade, outline=outline, width=ow)
    d.polygon([(foot_x + h * 0.01, leg_top), (foot_x + h * 0.065, leg_top), (foot_x + h * 0.075, foot_y), (foot_x + h * 0.03, foot_y)], fill=fill_main, outline=outline, width=ow)
    d.polygon([(foot_x - h * 0.09, torso_top), (foot_x + h * 0.09, torso_top), (foot_x + h * 0.08, leg_top + h * 0.05), (foot_x - h * 0.08, leg_top + h * 0.05)], fill=fill_main, outline=outline, width=ow)
    d.polygon([(foot_x - h * 0.10, torso_top - 1), (foot_x + h * 0.10, torso_top - 1), (foot_x + h * 0.12, torso_top + h * 0.14), (foot_x - h * 0.11, torso_top + h * 0.11)], fill=fill_cloak, outline=outline, width=ow)
    d.ellipse((foot_x - head_r * 0.86, head_cy - head_r, foot_x + head_r * 0.86, head_cy + head_r), fill=skin, outline=outline, width=ow)

    if draw_frame_box:
        for fsz, col in ((192, (255, 255, 255, 95)), (256, (255, 240, 190, 62))):
            bx0 = foot_x - fsz // 2
            by1 = foot_y + 12
            d.rectangle((bx0, by1 - fsz, bx0 + fsz, by1), outline=col, width=1)
        d.text((foot_x - 48, foot_y + sh + 4), f"{'ENEMY' if is_enemy else 'HERO'} {int(h)}px", fill=(255, 252, 246, 235))
    canvas.alpha_composite(overlay)
