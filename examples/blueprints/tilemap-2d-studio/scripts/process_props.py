"""Generic anti-sticker 2D prop & 2-state interactable processor (100% theme-agnostic).

Pipeline per sprite:
  1) Clean alpha extraction (accepts BiRefNet RGBA w/ auto-invert check, or flood-fill keys flat white/border bg + fringe un-premultiply).
  2) Scale to 64 px/m (`targetHeightTiles` + `maxWidthTiles` clamp) with Theme Pack metadata fallback.
  3) Gentle saturation-aware atmospheric tint (low strength for style-locked reference sheets, stronger for independent t2i).
  4) Optional colored outline (`outlineWidthPx > 0.25`) MASKED TO FADE OUT at the buried bottom seam (never boxes in the base!).
  5) Bottom-edge ground integration (`bottomBlend`): shifts bottom pixels smoothly toward `bottomBlendHex` & feathers bottommost alpha so props sit buried inside the floor rather than pasted on top.
  6) Unified grounded shadow: sheared silhouette directional cast shadow along `sunAngleDeg` + tight floor-tinted contact AO ellipse.
"""
from __future__ import annotations

import argparse
import math
from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from style_contract import (
    PROP_OUTLINE_WIDTH_PX,
    SHADOW_ASPECT,
    TILE_SIZE,
    hex_to_rgb,
    load_json,
    load_theme,
    normalize_prop_role,
    save_json,
)


def key_border_background(img: Image.Image, tolerance: float = 34.0, softness: float = 22.0) -> Image.Image:
    """Handle incoming RGBA alpha (auto-fixing inverted masks) or flood-fill key flat border background."""
    rgba = img.convert("RGBA")
    arr = np.asarray(rgba, dtype=np.float32)
    alpha = arr[..., 3]
    h, w, _ = arr.shape
    if float((alpha < 240).mean()) > 0.05:
        corners_a = np.concatenate([alpha[:8, :8].ravel(), alpha[:8, -8:].ravel(), alpha[-8:, :8].ravel(), alpha[-8:, -8:].ravel()])
        center_a = alpha[h // 4 : (3 * h) // 4, w // 4 : (3 * w) // 4].ravel()
        if float(corners_a.mean()) > 200.0 and float(center_a.mean()) < 100.0:
            arr[..., 3] = 255.0 - alpha
            return Image.fromarray(arr.astype(np.uint8), mode="RGBA")
        return rgba

    rgb = arr[..., :3]
    corners = np.vstack([rgb[0, :10], rgb[0, -10:], rgb[-1, :10], rgb[-1, -10:]])
    bg = np.median(corners, axis=0)
    # Keep tolerance tight enough to preserve pale ivory/cream highlights on pure-white backgrounds
    if float(bg.mean()) > 240.0:
        tolerance = min(tolerance, 24.0)
        softness = min(softness, 18.0)
    dist = np.linalg.norm(rgb - bg[None, None, :], axis=-1)

    visited = np.zeros((h, w), dtype=bool)
    is_bg = np.zeros((h, w), dtype=bool)
    thresh = tolerance + softness
    q: deque[tuple[int, int]] = deque()
    for x in range(w):
        for y in (0, h - 1):
            if dist[y, x] <= thresh and not visited[y, x]:
                visited[y, x] = True
                q.append((y, x))
    for y in range(1, h - 1):
        for x in (0, w - 1):
            if dist[y, x] <= thresh and not visited[y, x]:
                visited[y, x] = True
                q.append((y, x))

    while q:
        cy, cx = q.popleft()
        is_bg[cy, cx] = True
        for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
            if 0 <= ny < h and 0 <= nx < w and not visited[ny, nx] and dist[ny, nx] <= thresh:
                visited[ny, nx] = True
                q.append((ny, nx))

    new_a = np.where(is_bg, np.clip((dist - tolerance) / max(softness, 1e-3), 0.0, 1.0) * 255.0, 255.0)
    # Un-premultiply bright halo fringe along the keyed boundary
    fringe = is_bg & (new_a > 0) & (new_a < 235)
    if np.any(fringe):
        a_norm = np.maximum(new_a[fringe] / 255.0, 0.22)[:, None]
        rgb[fringe] = np.clip((rgb[fringe] - bg * (1.0 - a_norm)) / a_norm, 0, 255)

    a_img = Image.fromarray(np.clip(new_a, 0, 255).astype(np.uint8), mode="L")
    eroded = np.asarray(a_img.filter(ImageFilter.MinFilter(size=3)), dtype=np.float32)
    new_a = np.where(is_bg & (new_a < 245), eroded, new_a)
    new_a = np.asarray(Image.fromarray(new_a.astype(np.uint8), mode="L").filter(ImageFilter.GaussianBlur(radius=0.35)), dtype=np.float32)
    return Image.fromarray(np.concatenate([np.clip(rgb, 0, 255), new_a[..., None]], axis=-1).astype(np.uint8), mode="RGBA")


def apply_atmospheric_grade(rgba: Image.Image, pal: dict, is_barrier: bool, is_emissive: bool, strength: float) -> Image.Image:
    """Gentle saturation-aware color cohesion + subtle bottom AO (preserves authentic hand-painted hues)."""
    if strength <= 0.02:
        return rgba
    arr = np.asarray(rgba, dtype=np.float32) / 255.0
    rgb, a = arr[..., :3], arr[..., 3:4]
    h = rgb.shape[0]

    tint = np.array(hex_to_rgb(str(pal.get("tintHex") or "#B8D4D0")), dtype=np.float32)[None, None, :] / 255.0
    shd = np.array(hex_to_rgb(str(pal.get("shadowHex") or "#2C5668")), dtype=np.float32)[None, None, :] / 255.0
    barrier_hex = pal.get("mesaFaceHex") or pal.get("pillarFaceHex") or pal.get("barrierHex")
    barrier_c = np.array(hex_to_rgb(str(barrier_hex or "#C8CEC4")), dtype=np.float32)[None, None, :] / 255.0

    lum = 0.299 * rgb[..., 0:1] + 0.587 * rgb[..., 1:2] + 0.114 * rgb[..., 2:3]
    cmax, cmin = rgb.max(axis=-1, keepdims=True), rgb.min(axis=-1, keepdims=True)
    sat = np.where(cmax > 1e-4, (cmax - cmin) / np.maximum(cmax, 1e-4), 0.0)

    # Pull dark crevices softly into theme shadow hue
    shd_mask = np.clip((0.52 - lum) / 0.52, 0.0, 1.0) ** 1.35
    shd_k = (0.34 if is_barrier else (0.16 if is_emissive else 0.26)) * strength
    rgb = rgb * (1.0 - shd_mask * shd_k) + (lum * 0.62 + shd * 0.68) * (shd_mask * shd_k)

    # Neutral harmony tint (keeps vivid coral/flora accents untouched)
    neutral_mask = np.clip(1.0 - sat * 2.1, 0.10, 1.0)
    if is_barrier and pal.get("mesaFaceHex"):
        rgb = rgb * (1.0 - neutral_mask * 0.50 * strength) + (barrier_c * (0.64 + 0.64 * lum)) * (neutral_mask * 0.50 * strength)
    else:
        tint_k = (0.08 if is_emissive else 0.20) * strength
        rgb = rgb * (1.0 - neutral_mask * tint_k) + (tint * (0.72 + 0.52 * lum)) * (neutral_mask * tint_k)

    # Subtle bottom-to-top AO (grounds lower contact band softly)
    v = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None, None]
    t_bot = np.clip((v - 0.68) / 0.32, 0.0, 1.0) ** 1.4
    ao_k = (0.28 if is_barrier else 0.18) * strength
    rgb = rgb * (1.0 - t_bot * ao_k) + shd * (t_bot * ao_k)

    out = np.concatenate([np.clip(rgb, 0.0, 1.0), a], axis=-1)
    return Image.fromarray(np.clip(out * 255.0, 0, 255).astype(np.uint8), mode="RGBA")


def apply_top_weighted_outline(rgba: Image.Image, outline_rgb: tuple[int, int, int], width_px: float, bottom_fade_frac: float = 0.18) -> Image.Image:
    """Apply an optional subtle colored outline that fades cleanly to 0 at the buried bottom seam."""
    if width_px <= 0.25:
        return rgba
    pad = int(np.ceil(width_px)) + 4
    w, h = rgba.size
    padded = Image.new("RGBA", (w + 2 * pad, h + 2 * pad), (0, 0, 0, 0))
    padded.paste(rgba, (pad, pad))

    a = np.asarray(padded.getchannel("A"), dtype=np.float32) / 255.0
    a_img = Image.fromarray((a * 255).astype(np.uint8), mode="L")
    k = 3 if width_px <= 1.85 else 5
    dilated = a_img.filter(ImageFilter.MaxFilter(size=k)).filter(ImageFilter.GaussianBlur(radius=0.4))
    d_arr = np.asarray(dilated, dtype=np.float32) / 255.0
    ring_a = np.clip((d_arr - a * 0.45) * (0.85 if width_px <= 1.25 else 1.0), 0.0, 1.0)

    # Fade outline out along the bottom contact band so props never look boxed-in like stickers
    v = np.linspace(0.0, 1.0, padded.height, dtype=np.float32)[:, None]
    fade_start = max(0.55, 1.0 - max(0.08, bottom_fade_frac) * 1.25)
    top_weight = np.clip((1.0 - v) / max(1.0 - fade_start, 0.05), 0.0, 1.0)
    ring_a *= top_weight

    ring = np.zeros((padded.height, padded.width, 4), dtype=np.uint8)
    ring[..., 0], ring[..., 1], ring[..., 2] = outline_rgb
    ring[..., 3] = np.clip(ring_a * 220.0, 0, 255).astype(np.uint8)

    out = Image.fromarray(ring, mode="RGBA")
    out.alpha_composite(padded)
    return out


def apply_bottom_ground_blend(rgba: Image.Image, blend_hex: str, strength: float, frac: float = 0.16) -> Image.Image:
    """Melt bottom contact pixels toward the floor color & softly feather the very bottom edge (anti-sticker burial)."""
    if strength <= 0.02 or frac <= 0.01:
        return rgba
    arr = np.asarray(rgba, dtype=np.float32) / 255.0
    h, w, _ = arr.shape
    a = arr[..., 3]
    # Per-column local lowest opaque pixel so diagonal/uneven bases bury naturally, not just a flat bottom line!
    has_ink = a > 0.15
    col_bot = np.where(has_ink.any(axis=0), h - 1 - np.argmax(has_ink[::-1, :], axis=0), h - 1).astype(np.float32)
    band_px = max(3.0, h * frac)
    ys = np.arange(h, dtype=np.float32)[:, None]
    dist_from_bot = np.maximum(0.0, col_bot[None, :] - ys)
    t = np.clip(1.0 - dist_from_bot / band_px, 0.0, 1.0) ** 1.6

    # Restrict primarily to the lower 45% of the sprite so overhanging top branches aren't sand-tinted
    lower_gate = np.clip((ys / max(h - 1, 1) - 0.55) / 0.25, 0.0, 1.0)
    t *= lower_gate

    floor_rgb = np.array(hex_to_rgb(blend_hex), dtype=np.float32)[None, None, :] / 255.0
    rgb_mix = t[..., None] * min(0.75, strength * 0.72)
    arr[..., :3] = arr[..., :3] * (1.0 - rgb_mix) + floor_rgb * rgb_mix

    # Very gentle alpha feather on the bottommost 2-5 pixels to eliminate hard razor cutout seam
    edge_px = max(1.8, h * frac * 0.26)
    t_edge = np.clip(1.0 - dist_from_bot / edge_px, 0.0, 1.0) ** 1.8 * lower_gate
    arr[..., 3] *= (1.0 - t_edge * min(0.68, strength * 0.85))
    return Image.fromarray(np.clip(arr * 255.0, 0, 255).astype(np.uint8), mode="RGBA")


def build_cast_silhouette_shadow(
    sprite: Image.Image,
    shadow_rgb: tuple[int, int, int],
    sun_angle_deg: float,
    cast_len: float,
    alpha_max: int,
) -> tuple[Image.Image, int, int]:
    """Create a soft sheared directional silhouette shadow anchored at the sprite's bottom baseline."""
    if alpha_max <= 4 or cast_len <= 0.05:
        return Image.new("RGBA", (1, 1), (0, 0, 0, 0)), 0, 0
    w, h = sprite.size
    a_chan = sprite.getchannel("A")
    rad = math.radians(sun_angle_deg)
    # Shadow shifts along (cos(rad), sin(rad)) per pixel of height above the base
    sx_total = math.cos(rad) * h * cast_len
    sy_total = max(0.18, abs(math.sin(rad)) * cast_len * 0.62)
    sh_h = max(8, int(round(h * sy_total)))
    shear = sx_total / float(sh_h)
    extra_l = max(0, int(math.ceil(-sx_total)))
    extra_r = max(0, int(math.ceil(sx_total)))
    sh_w = w + extra_l + extra_r + 16

    squashed = a_chan.resize((w, sh_h), Image.Resampling.BILINEAR)
    # Flip vertically so shadow stretches downward (y > base) when sin(rad) > 0, else upward
    if math.sin(rad) >= 0:
        squashed = squashed.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
    # Affine transform: for each output (x, y), source x = x - extra_l - 8 - y * shear
    # (anchored at y=0 = sprite bottom when projecting downward)
    ox = extra_l + 8
    sheared = squashed.transform(
        (sh_w, sh_h),
        Image.Transform.AFFINE,
        (1.0, -shear, -ox, 0.0, 1.0, 0.0) if math.sin(rad) >= 0 else (1.0, shear, -ox - shear * sh_h, 0.0, 1.0, 0.0),
        resample=Image.Resampling.BILINEAR,
    )
    sheared = sheared.filter(ImageFilter.GaussianBlur(radius=3.5))
    sa = np.asarray(sheared, dtype=np.float32) / 255.0
    # Fade shadow out gracefully with distance from the base
    vy = np.linspace(1.0, 0.25, sh_h, dtype=np.float32)[:, None] if math.sin(rad) >= 0 else np.linspace(0.25, 1.0, sh_h, dtype=np.float32)[:, None]
    out = np.zeros((sh_h, sh_w, 4), dtype=np.uint8)
    out[..., 0], out[..., 1], out[..., 2] = shadow_rgb
    out[..., 3] = np.clip(sa * vy * (alpha_max * 0.72), 0, 255).astype(np.uint8)
    # Return (shadow_image, pivot_x_in_shadow, pivot_y_in_shadow) corresponding to sprite (w/2, anchor_y)
    return Image.fromarray(out, mode="RGBA"), ox + w // 2, (0 if math.sin(rad) >= 0 else sh_h)


def process_single_sprite(
    src_path: Path,
    item_def: dict,
    out_path: Path,
    tile_size: int,
    pal: dict,
    outline_rgb: tuple[int, int, int],
    outline_w: float,
    shadow_rgb: tuple[int, int, int],
    shadow_alpha: int,
    height_scale: float = 1.0,
) -> dict:
    raw = Image.open(src_path)
    keyed = key_border_background(raw)
    bbox = keyed.getbbox()
    if not bbox:
        raise ValueError(f"Sprite image is completely empty after keying: {src_path}")
    cropped = keyed.crop(bbox)

    target_h = max(16, int(round(float(item_def.get("targetHeightTiles", 1.2)) * tile_size * height_scale)))
    scale = target_h / float(cropped.height)
    target_w = max(16, int(round(cropped.width * scale)))
    max_w_tiles = float(item_def.get("maxWidthTiles") or 0.0)
    if max_w_tiles > 0.1:
        max_w_px = max(22, int(round(max_w_tiles * tile_size * max(height_scale, 0.85))))
        if target_w > max_w_px:
            shrink = max_w_px / float(target_w)
            target_w = max_w_px
            target_h = max(14, int(round(target_h * shrink)))
    scaled = cropped.resize((target_w, target_h), Image.Resampling.LANCZOS)

    role = normalize_prop_role(item_def)
    is_barrier = role == "barrier"
    is_emissive = bool(item_def.get("glowHex"))
    grade_str = float(item_def.get("gradeStrength", pal.get("gradeStrength", 0.25)))
    if grade_str > 0.0:
        scaled = apply_atmospheric_grade(scaled, pal, is_barrier, is_emissive, grade_str)

    blend_frac = float(item_def.get("bottomBlendFrac", pal.get("bottomBlendFrac", 0.15)))
    blend_str = float(item_def.get("bottomBlend", pal.get("bottomBlendStrength", 0.45)))
    blend_hex = str(item_def.get("bottomBlendHex") or pal.get("bottomBlendHex") or pal.get("baseGroundHex") or "#E2DDD0")

    outlined = apply_top_weighted_outline(scaled, outline_rgb, outline_w, bottom_fade_frac=blend_frac)
    outlined = apply_bottom_ground_blend(outlined, blend_hex, blend_str, blend_frac)

    fp_tiles = item_def.get("footprintTiles") or [1.0, 0.7]
    fp_w = max(20, int(round(float(fp_tiles[0]) * tile_size)))
    fp_h = max(12, int(round(float(fp_tiles[1]) * tile_size)))

    use_cast = bool(item_def.get("castShadow", role in ("barrier", "landmark", "hero_cluster", "accent"))) and height_scale >= 0.55 and shadow_alpha > 0
    sun_deg = float(pal.get("sunAngleDeg", 135.0))
    cast_len = float(pal.get("castShadowLength", 0.38)) * (0.72 if is_barrier else 1.0)
    sh_im, sh_px, sh_py = build_cast_silhouette_shadow(outlined, shadow_rgb, sun_deg, cast_len, shadow_alpha) if use_cast else (None, 0, 0)

    ao_rx = int(max(fp_w * 0.54, outlined.width * 0.40))
    ao_ry = max(6, int(round(ao_rx * SHADOW_ASPECT * 1.05)))
    ao_blur = 6

    anchor_norm_y = float(item_def.get("anchorNormY", 0.89))
    sp_ax = outlined.width // 2
    sp_ay = int(round(outlined.height * anchor_norm_y))

    # Compute tight bounding box containing sprite + contact AO + sheared directional cast shadow
    left_ext = max(sp_ax, ao_rx + ao_blur, sh_px if sh_im else 0) + 6
    right_ext = max(outlined.width - sp_ax, ao_rx + ao_blur, (sh_im.width - sh_px) if sh_im else 0) + 6
    top_ext = max(sp_ay, ao_ry + ao_blur, sh_py if sh_im else 0) + 6
    bot_ext = max(outlined.height - sp_ay, ao_ry + ao_blur, (sh_im.height - sh_py) if sh_im else 0) + 6
    cw, ch = int(left_ext + right_ext), int(top_ext + bot_ext)
    anchor_x, anchor_y = int(left_ext), int(top_ext)

    canvas = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    if sh_im is not None:
        canvas.alpha_composite(sh_im, (anchor_x - sh_px, anchor_y - sh_py))
    if shadow_alpha > 0 and height_scale >= 0.42:
        ao = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        eff_a = int(shadow_alpha * (0.58 if role == "edge_accent" else 0.78))
        ImageDraw.Draw(ao).ellipse(
            (anchor_x - ao_rx, anchor_y - ao_ry, anchor_x + ao_rx, anchor_y + ao_ry),
            fill=(*shadow_rgb, eff_a),
        )
        canvas.alpha_composite(ao.filter(ImageFilter.GaussianBlur(radius=ao_blur)))
    canvas.alpha_composite(outlined, (anchor_x - sp_ax, anchor_y - sp_ay))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path)
    return {
        "path": out_path.as_posix(), "width": cw, "height": ch,
        "anchorX": anchor_x, "anchorY": anchor_y,
        "anchorNormX": round(anchor_x / cw, 4), "anchorNormY": round(anchor_y / ch, 4),
        "collisionRectPx": {"x": -fp_w // 2, "y": -fp_h // 2, "w": fp_w, "h": fp_h},
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    theme = load_theme(cfg.get("themeId") or cfg.get("presetId") or cfg.get("biomeId"))
    pal = {**theme["palette"], **(cfg.get("palette") or {})}
    if cfg.get("gradeStrength") is not None:
        pal["gradeStrength"] = float(cfg["gradeStrength"])
    props = cfg.get("props") or theme.get("props") or []
    interactables = cfg.get("interactables") if cfg.get("interactables") is not None else theme.get("interactables", [])
    out_dir = Path(cfg["outDir"])
    out_dir.mkdir(parents=True, exist_ok=True)

    raw_props: dict[str, str] = cfg.get("rawProps") or {}
    raw_inter: dict[str, dict[str, str]] = cfg.get("rawInteractables") or {}
    tile_size = int(cfg.get("tileSize", TILE_SIZE))
    outline_hex = str(cfg.get("outlineHex") or pal.get("outlineHex", "#2A4450"))
    outline_w = float(cfg.get("outlineWidthPx") if cfg.get("outlineWidthPx") is not None else pal.get("outlineWidthPx", PROP_OUTLINE_WIDTH_PX))
    shadow_hex = str(cfg.get("shadowHex") or pal.get("shadowHex", "#2C5668"))
    shadow_alpha = int(cfg.get("shadowAlpha") if cfg.get("shadowAlpha") is not None else pal.get("shadowAlpha", 70))
    outline_rgb, shadow_rgb = hex_to_rgb(outline_hex), hex_to_rgb(shadow_hex)

    theme_props_by_id = {p["id"]: p for p in (theme.get("props") or [])}
    theme_inter_by_id = {it["id"]: it for it in (theme.get("interactables") or [])}

    processed_props = []
    for raw_p in props:
        pid = raw_p["id"]
        p = {**theme_props_by_id.get(pid, {}), **raw_p}
        role = normalize_prop_role(p)
        src = Path(raw_props.get(pid, ""))
        if not src.is_file():
            raise FileNotFoundError(f"Missing raw prop image for '{pid}': {src}")
        geo = process_single_sprite(src, p, out_dir / f"prop_{pid}.png", tile_size, pal, outline_rgb, outline_w, shadow_rgb, shadow_alpha)
        processed_props.append({
            **geo,
            "id": pid, "label": p.get("label", pid),
            "role": role,
            "weight": float(p.get("weight", 1.0)),
            "variantGroup": str(p.get("variantGroup") or role),
            "preferNearHazard": bool(p.get("preferNearHazard", False)),
            "targetHeightTiles": float(p.get("targetHeightTiles", 1.2)),
            "maxWidthTiles": float(p.get("maxWidthTiles") or 0.0),
            "footprintTiles": [float(v) for v in (p.get("footprintTiles") or [1.0, 0.7])],
            "blocksMovement": bool(p.get("blocksMovement", False)),
            "fadeWhenOccludingHero": bool(p.get("fadeWhenOccluding", role == "barrier")),
            "glowHex": p.get("glowHex") or "", "glowRadiusPx": int(p.get("glowRadiusPx", 0)),
            "sway": p.get("sway") if isinstance(p.get("sway"), dict) else None,
        })

    processed_inter = []
    inter_dir = out_dir.parent / "interactables"
    for raw_it in interactables:
        iid = raw_it["id"]
        it = {**theme_inter_by_id.get(iid, {}), **raw_it}
        states_raw = raw_inter.get(iid) or {}
        states_out = {}
        for st in ("idle", "depleted"):
            src = Path(states_raw.get(st, ""))
            if not src.is_file():
                raise FileNotFoundError(f"Missing raw interactable image '{iid}:{st}': {src}")
            h_scale = float(it.get("depletedHeightScale", 0.72)) if st == "depleted" else 1.0
            s_alpha = int(shadow_alpha * 0.72) if st == "depleted" else shadow_alpha
            states_out[st] = process_single_sprite(src, it, inter_dir / f"interact_{iid}_{st}.png", tile_size, pal, outline_rgb, outline_w, shadow_rgb, s_alpha, height_scale=h_scale)
        processed_inter.append({
            "id": iid, "label": it.get("label", iid), "interactType": it.get("interactType", "gather"),
            "targetHeightTiles": float(it.get("targetHeightTiles", 1.0)),
            "maxWidthTiles": float(it.get("maxWidthTiles") or 0.0),
            "footprintTiles": [float(v) for v in (it.get("footprintTiles") or [1.05, 0.7])],
            "interactRadiusTiles": float(it.get("interactRadiusTiles", 1.8)),
            "respawnSec": int(it.get("respawnSec", 150)),
            "glowHex": it.get("glowHex") or "", "glowRadiusPx": int(it.get("glowRadiusPx", 80)),
            "vfxHint": it.get("vfxHint") or "sparkle_gold",
            "states": states_out,
        })

    save_json(cfg["outReportPath"], {
        "outlineHex": outline_hex, "outlineWidthPx": outline_w,
        "shadowHex": shadow_hex, "shadowAlpha": shadow_alpha, "shadowAspect": SHADOW_ASPECT,
        "sunAngleDeg": float(pal.get("sunAngleDeg", 135.0)),
        "props": processed_props, "interactables": processed_inter,
    })
    print(f"[props] processed {len(processed_props)} props & {len(processed_inter)} two-state interactables")


if __name__ == "__main__":
    main()
