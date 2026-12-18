"""Render 100% theme-agnostic 2D level QA sheets & optional baked ground texture:
  - Tiles crisp 512x512 seamless terrain masters at native world scale blended with soft wobbled
    Gaussian splat masks + layered hazard depth contours (controlled by `atmosphere.groundTextureDetail`).
  - Multiply-blends `fx_cluster_bed` & `fx_ground_stain` decals (anti-sticker grounding glue).
  - Exports optional pre-prop, pre-overlay `bakeGroundPath` RGB PNG for runtime viewers (Godot/Unity).
  - Draws Y-sorted props & interactables, then applies the generic `atmosphere` glue pass
    (`caustics` / `canopy_dapple` + diagonal `lightShafts` + `depthTint` + `vignette` + particle hints)
    over BOTH ground AND props.
"""
from __future__ import annotations

import argparse
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from style_contract import (
    CHAR_HEIGHT_DEFAULT_PX,
    TILE_SIZE,
    draw_additive_glow,
    draw_hero_silhouette,
    draw_sparkle,
    hex_to_rgb,
    load_json,
    load_theme,
    periodic_fbm,
    save_json,
    terrain_slot_hex,
)


def safe_composite(dst: Image.Image, src: Image.Image, x: int, y: int) -> None:
    sx0, sy0 = max(0, -x), max(0, -y)
    dx0, dy0 = max(0, x), max(0, y)
    cw = min(src.width - sx0, dst.width - dx0)
    ch = min(src.height - sy0, dst.height - dy0)
    if cw <= 0 or ch <= 0:
        return
    if sx0 == 0 and sy0 == 0 and cw == src.width and ch == src.height:
        dst.alpha_composite(src, (dx0, dy0))
    else:
        dst.alpha_composite(src.crop((sx0, sy0, sx0 + cw, sy0 + ch)), (dx0, dy0))


def multiply_stamp(dst: Image.Image, mask_alpha: np.ndarray, tint_rgb: np.ndarray, x: int, y: int, strength: float) -> None:
    """True multiply-blend a tinted RGBA decal into dst in a tight clipped region."""
    sh, sw = mask_alpha.shape
    sx0, sy0 = max(0, -x), max(0, -y)
    dx0, dy0 = max(0, x), max(0, y)
    cw = min(sw - sx0, dst.width - dx0)
    ch = min(sh - sy0, dst.height - dy0)
    if cw <= 0 or ch <= 0:
        return
    a = mask_alpha[sy0 : sy0 + ch, sx0 : sx0 + cw][..., None] * float(strength)
    region = np.asarray(dst.crop((dx0, dy0, dx0 + cw, dy0 + ch)), dtype=np.float32) / 255.0
    lifted_tint = 0.22 + 0.78 * tint_rgb[None, None, :]
    region[..., :3] = region[..., :3] * (1.0 - a) + (region[..., :3] * lifted_tint) * a
    dst.paste(Image.fromarray(np.clip(region * 255.0, 0, 255).astype(np.uint8), mode="RGBA"), (dx0, dy0))


def _load_tiled_master(t: dict, ts_root: Path, fw: int, fh: int, pal: dict, detail_w: float) -> np.ndarray:
    slot_rgb = np.array(hex_to_rgb(terrain_slot_hex(t, pal)), dtype=np.float32)[None, None, :] / 255.0
    m_rel = t.get("exportedMasterRel")
    r_rel = t.get("exportedRawRel")
    src_path = (ts_root / m_rel) if (m_rel and (ts_root / m_rel).is_file()) else ((ts_root / r_rel) if (r_rel and (ts_root / r_rel).is_file()) else None)
    if src_path is None:
        return np.broadcast_to(slot_rgb, (fh, fw, 3)).copy()
    im = Image.open(src_path).convert("RGB")
    if m_rel is None or not (ts_root / m_rel).is_file():
        if t.get("role") == "overlay" and im.width >= TILE_SIZE * 4 and im.height >= TILE_SIZE * 4:
            im = im.crop((3 * TILE_SIZE, 3 * TILE_SIZE, 4 * TILE_SIZE, 4 * TILE_SIZE))
        else:
            im = im.crop((0, 0, min(TILE_SIZE, im.width), min(TILE_SIZE, im.height)))
    wt_px = int(t.get("worldTilePx") or 0)
    if wt_px >= 64 and im.width != wt_px:
        im = im.resize((wt_px, wt_px), Image.Resampling.LANCZOS)
    m_arr = np.asarray(im, dtype=np.float32) / 255.0
    mh, mw, _ = m_arr.shape
    ry = (fh + mh - 1) // mh
    rx = (fw + mw - 1) // mw
    tiled = np.tile(m_arr, (ry, rx, 1))[:fh, :fw, :]
    if detail_w < 0.99:
        tiled = slot_rgb * (1.0 - detail_w) + tiled * detail_w
    return tiled


def build_macro_ground(
    grid: list[list[int]],
    terrains: list[dict],
    ts_root: Path,
    pal: dict,
    atmo: dict,
    seed: int = 23,
) -> Image.Image:
    """Composite crisp 512x512 seamless terrain masters via wide soft wobbled masks & depth contours."""
    gh, gw = len(grid), len(grid[0])
    fw, fh = gw * TILE_SIZE, gh * TILE_SIZE
    ig = np.asarray(grid, dtype=np.int32)
    t_by_iv = {int(t.get("intValue", i)): t for i, t in enumerate(terrains)}

    detail = float(atmo.get("groundTextureDetail", 0.50))
    detail_w = max(0.18, min(1.0, 0.25 + 0.75 * detail))
    cloud_str = float(atmo.get("macroCloudStrength", 0.14))

    def soft_mask(cond: np.ndarray, blur_tiles: float) -> np.ndarray:
        sub = 6
        small = Image.fromarray((cond.astype(np.uint8) * 255), mode="L").resize((gw * sub, gh * sub), Image.Resampling.BILINEAR)
        blurred = small.filter(ImageFilter.GaussianBlur(radius=max(0.8, blur_tiles * sub)))
        return np.asarray(blurred.resize((fw, fh), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0

    def smoothstep(x: np.ndarray, lo: float, hi: float) -> np.ndarray:
        t = np.clip((x - lo) / max(hi - lo, 1e-4), 0.0, 1.0)
        return t * t * (3.0 - 2.0 * t)

    wob_freq = max(3, min(10, round(max(gw, gh) / 14.0)))
    cloud_freq = max(2, min(8, round(max(gw, gh) / 18.0)))
    wob = np.asarray(
        Image.fromarray(np.clip(periodic_fbm(192, base_freq=wob_freq, octaves=3, seed=seed) * 255, 0, 255).astype(np.uint8), "L")
        .resize((fw, fh), Image.Resampling.BILINEAR),
        dtype=np.float32,
    ) / 255.0 - 0.5

    # Slot 0: base ground
    base_t = t_by_iv.get(0) or (terrains[0] if terrains else {"id": "ground_base", "intValue": 0})
    acc = _load_tiled_master(base_t, ts_root, fw, fh, pal, detail_w)

    # Slot 1: path (includes plaza underneath for seamless transition)
    if 1 in t_by_iv and np.any((ig == 1) | (ig == 2)):
        path_t = t_by_iv[1]
        m = np.clip(soft_mask((ig == 1) | (ig == 2), 0.78) + wob * 0.22, 0.0, 1.0)
        m = smoothstep(m, 0.16, 0.84)[..., None]
        tex = _load_tiled_master(path_t, ts_root, fw, fh, pal, detail_w)
        acc = acc * (1.0 - m) + tex * m
        del tex, m

    # Slot 2: plaza (crisper weathered flagstone/cobble reveal)
    if 2 in t_by_iv and np.any(ig == 2):
        plaza_t = t_by_iv[2]
        raw_m = np.clip(soft_mask(ig == 2, 0.44) + wob * 0.16, 0.0, 1.0)
        m = smoothstep(raw_m, 0.28, 0.76)[..., None]
        tex = _load_tiled_master(plaza_t, ts_root, fw, fh, pal, min(1.0, detail_w + 0.10))
        acc = acc * (1.0 - m) + tex * m
        lip_str = float(plaza_t.get("lipStrength", 0.06))
        if lip_str > 0.01:
            lip_rgb = np.array(hex_to_rgb(str(plaza_t.get("lipHex") or pal.get("shadowHex") or "#556870")), dtype=np.float32)[None, None, :] / 255.0
            lip = (np.exp(-((raw_m - 0.48) / 0.12) ** 2) * lip_str)[..., None]
            acc = acc * (1.0 - lip) + lip_rgb * lip
        del tex, m, raw_m

    # Slot 3: hazard (crisp layered watercolor bathymetry depth pool)
    if 3 in t_by_iv and np.any(ig == 3):
        haz_t = t_by_iv[3]
        raw_m = np.clip(soft_mask(ig == 3, 0.58) + wob * 0.22, 0.0, 1.0)
        m_outer = smoothstep(raw_m, 0.28, 0.42)[..., None]
        m_inner = smoothstep(raw_m, 0.52, 0.66)[..., None]
        m_deep = smoothstep(raw_m, 0.78, 0.90)[..., None]
        lip_rgb = np.array(hex_to_rgb(str(haz_t.get("lipHex") or pal.get("hazardHex") or "#78B8C4")), dtype=np.float32)[None, None, :] / 255.0
        shd_rgb = np.array(hex_to_rgb(str(pal.get("shadowHex") or "#285468")), dtype=np.float32)[None, None, :] / 255.0
        tex = _load_tiled_master(haz_t, ts_root, fw, fh, pal, detail_w)
        # 3 gentle stepped hand-painted depth contour tiers
        acc = acc * (1.0 - m_outer * 0.58) + lip_rgb * (m_outer * 0.58)
        acc = acc * (1.0 - m_inner * 0.86) + tex * (m_inner * 0.86)
        acc = acc * (1.0 - m_deep * 0.24) + shd_rgb * (m_deep * 0.24)
        del tex, raw_m, m_outer, m_inner, m_deep

    # Slot 4: barrier_floor (subtle grounded shelf apron + soft contact rim)
    if 4 in t_by_iv and np.any(ig == 4):
        bar_t = t_by_iv[4]
        raw_m = np.clip(soft_mask(ig == 4, 0.46) + wob * 0.15, 0.0, 1.0)
        m = smoothstep(raw_m, 0.24, 0.74)[..., None]
        tex = _load_tiled_master(bar_t, ts_root, fw, fh, pal, detail_w)
        acc = acc * (1.0 - m) + tex * m
        lip_str = float(bar_t.get("lipStrength", 0.10))
        if lip_str > 0.01:
            lip_rgb = np.array(hex_to_rgb(str(bar_t.get("lipHex") or pal.get("shadowHex") or "#4A6E74")), dtype=np.float32)[None, None, :] / 255.0
            lip = (np.exp(-((raw_m - 0.44) / 0.11) ** 2) * lip_str)[..., None]
            acc = acc * (1.0 - lip) + lip_rgb * lip
        del tex, m, raw_m

    del wob

    # Gentle sweeping world-space tonal drift (breaks any subtle 512px repetition across huge maps)
    if cloud_str > 0.01:
        cloud = np.asarray(
            Image.fromarray(np.clip(periodic_fbm(192, base_freq=cloud_freq, octaves=3, seed=seed + 11) * 255, 0, 255).astype(np.uint8), "L")
            .resize((fw, fh), Image.Resampling.BILINEAR),
            dtype=np.float32,
        )[..., None] / 255.0
        mist_c = np.array(hex_to_rgb(str(pal.get("mistHex") or pal.get("shadowHex") or "#6E9BA4")), dtype=np.float32)[None, None, :] / 255.0
        acc = acc * (1.0 - (1.0 - cloud) * cloud_str) + mist_c * ((1.0 - cloud) * cloud_str)
        acc = acc + (cloud - 0.5) * (cloud_str * 0.28)
        del cloud

    rgb_u8 = np.clip(acc * 255.0, 0, 255).astype(np.uint8)
    del acc
    return Image.fromarray(rgb_u8, mode="RGB").convert("RGBA")


def stamp_ground_decals(
    canvas: Image.Image,
    ts_root: Path,
    fx_map: dict,
    grid: list[list[int]],
    decals: list[dict],
    props: list[dict],
    interactables: list[dict],
    pal: dict,
    atmo: dict,
    seed: int = 17,
) -> None:
    rng = np.random.default_rng(seed)
    gh, gw = len(grid), len(grid[0])

    bed_tint = np.array(hex_to_rgb(str(pal.get("bedTintHex") or pal.get("shadowHex") or "#4E7D88")), dtype=np.float32) / 255.0
    stain_tint = np.array(hex_to_rgb(str(pal.get("shadowHex") or "#385E6E")), dtype=np.float32) / 255.0

    alpha_cache: dict[tuple[str, int, int, bool], np.ndarray] = {}
    src_cache: dict[str, Image.Image | None] = {}

    def get_decal_alpha(decal_id: str, sc: float, flip_x: bool) -> tuple[np.ndarray | None, int, int]:
        if decal_id not in src_cache:
            rel = fx_map.get(decal_id) or fx_map.get("fx_ground_stain")
            src_cache[decal_id] = Image.open(ts_root / rel).convert("RGBA") if (rel and (ts_root / rel).is_file()) else None
        src = src_cache[decal_id]
        if src is None:
            return None, 0, 0
        # Bucket dimensions to multiples of 8 px for fast caching
        nw = max(32, int(round(src.width * sc / 8.0)) * 8)
        nh = max(20, int(round(src.height * sc / 8.0)) * 8)
        key = (decal_id, nw, nh, flip_x)
        if key not in alpha_cache:
            im = src.transpose(Image.Transpose.FLIP_LEFT_RIGHT) if flip_x else src
            a = np.asarray(im.resize((nw, nh), Image.Resampling.BILINEAR).getchannel("A"), dtype=np.float32) / 255.0
            alpha_cache[key] = a
        return alpha_cache[key], nw, nh

    for d in decals:
        did = str(d.get("decalId") or "fx_ground_stain")
        sc = float(d.get("scale", 1.0))
        al = float(d.get("alpha", 0.30))
        a, nw, nh = get_decal_alpha(did, sc, bool(d.get("flipX", False)))
        if a is None:
            continue
        tint = bed_tint if did == "fx_cluster_bed" else stain_tint
        multiply_stamp(canvas, a, tint, int(d["px"]) - nw // 2, int(d["py"]) - nh // 2, al)

    # Subtle generic ground grit flecks (pebble/sand/soil grain suggestion)
    micro = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    md = ImageDraw.Draw(micro)
    pr, pg, pb = hex_to_rgb(str(pal.get("bedTintHex") or pal.get("outlineHex") or "#4A6E78"))
    for _ in range(max(36, (gw * gh) // 22)):
        gx, gy = int(rng.integers(1, gw - 1)), int(rng.integers(1, gh - 1))
        if grid[gy][gx] not in (0, 1):
            continue
        px = gx * TILE_SIZE + int(rng.integers(8, TILE_SIZE - 8))
        py = gy * TILE_SIZE + int(rng.integers(8, TILE_SIZE - 8))
        for _k in range(int(rng.integers(1, 3))):
            ox, oy = int(rng.integers(-9, 10)), int(rng.integers(-4, 5))
            rx, ry = int(rng.integers(2, 6)), int(rng.integers(1, 4))
            md.ellipse((px + ox - rx, py + oy - ry, px + ox + rx, py + oy + ry), fill=(pr, pg, pb, int(rng.integers(28, 62))))

    # Subtle fallen dust/pollen specks ONLY for themes whose ambient particle rests on ground (not bubbles!)
    p_kind = str(atmo.get("particles") or "none").lower()
    if p_kind in ("pollen", "leaves", "embers"):
        dr, dg, db = hex_to_rgb(str(pal.get("dustHex") or "#F4E9A8"))
        anchors = [(int(p["px"]), int(p["py"])) for p in props if p.get("clusterRoot")][: max(14, (gw * gh) // 52)]
        anchors += [(int(it["px"]), int(it["py"])) for it in interactables]
        for ax, ay in anchors:
            for _ in range(int(rng.integers(5, 10))):
                px = ax + int(rng.normal(0, 48))
                py = ay + int(rng.normal(4, 24))
                rad = int(rng.integers(1, 3))
                md.ellipse((px - rad, py - rad, px + rad, py + rad), fill=(dr, dg, db, int(rng.integers(130, 215))))
    canvas.alpha_composite(micro)


def apply_atmosphere_overlay(
    canvas: Image.Image,
    ts_root: Path,
    fx_map: dict,
    pal: dict,
    atmo: dict,
    seed: int = 41,
) -> None:
    """Unified final atmosphere glue rendered OVER both ground AND props (caustics / dapple,
    diagonal light shafts, depth tint, vignette, and static particle preview hints).
    """
    fw, fh = canvas.size
    arr = np.asarray(canvas.convert("RGB"), dtype=np.float32) / 255.0

    # 1) Surface overlay (caustics additive OR canopy_dapple multiply)
    ov_mode = str(atmo.get("surfaceOverlay") or "none").lower()
    ov_str = float(atmo.get("surfaceOverlayStrength", 0.0))
    ov_rel = fx_map.get("fx_caustics_tile")
    if ov_mode in ("caustics", "canopy_dapple") and ov_str > 0.005 and ov_rel and (ts_root / ov_rel).is_file():
        scale = max(0.35, float(atmo.get("surfaceOverlayScale", 1.0)))
        tile_im = Image.open(ts_root / ov_rel).convert("L")
        sz1 = max(64, int(round(320 * scale)))
        t1 = np.asarray(tile_im.resize((sz1, sz1), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
        layer1 = np.tile(t1, ((fh + sz1 - 1) // sz1, (fw + sz1 - 1) // sz1))[:fh, :fw]
        # Second slightly larger shifted pass breaks periodic repetition
        sz2 = max(80, int(round(448 * scale)))
        t2 = np.asarray(tile_im.resize((sz2, sz2), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
        layer2 = np.roll(np.tile(t2, ((fh + sz2 - 1) // sz2, (fw + sz2 - 1) // sz2))[:fh, :fw], (137, 211), axis=(0, 1))
        pat = np.clip(layer1 * 0.65 + layer2 * 0.50, 0.0, 1.0)[..., None]
        del layer1, layer2
        ov_rgb = np.array(hex_to_rgb(str(atmo.get("surfaceOverlayColor") or "#FFFCE8")), dtype=np.float32)[None, None, :] / 255.0
        if ov_mode == "caustics":
            # Soft screen blend prevents harsh white clipping on bright surfaces while glowing across pools/shadows
            add = np.clip(pat * ov_rgb * ov_str, 0.0, 0.65)
            arr = 1.0 - (1.0 - arr) * (1.0 - add)
        else:
            shade = 1.0 - pat
            arr = arr * (1.0 - shade * ov_str) + (arr * ov_rgb) * (shade * ov_str)
        del pat

    # 2) Diagonal parallel light shafts (screen blend avoids washing out bright sand)
    shaft_str = float(atmo.get("lightShafts", 0.0))
    if shaft_str > 0.005:
        ang = math.radians(float(atmo.get("lightShaftAngleDeg", 32.0)))
        xs = np.linspace(0.0, fw / 512.0, fw, dtype=np.float32)[None, :]
        ys = np.linspace(0.0, fh / 512.0, fh, dtype=np.float32)[:, None]
        u = math.cos(ang) * xs + math.sin(ang) * ys
        bands = 0.55 * np.sin(u * 3.1 + 0.4) + 0.30 * np.sin(u * 5.7 + 1.9) + 0.15 * np.sin(u * 1.6)
        bands = np.clip((bands - 0.12) / 0.88, 0.0, 1.0) ** 1.6
        fade_y = np.linspace(1.0, 0.35, fh, dtype=np.float32)[:, None]
        sh_rgb = np.array(hex_to_rgb(str(atmo.get("lightShaftColor") or "#FFFBE6")), dtype=np.float32)[None, None, :] / 255.0
        sh_add = np.clip((bands * fade_y)[..., None] * sh_rgb * shaft_str, 0.0, 0.50)
        arr = 1.0 - (1.0 - arr) * (1.0 - sh_add)
        del xs, ys, u, bands, fade_y

    # 3) Subtle global depth tint
    dt_str = float(atmo.get("depthTintStrength", 0.0))
    if dt_str > 0.002:
        dt_rgb = np.array(hex_to_rgb(str(atmo.get("depthTint") or "#589EB0")), dtype=np.float32)[None, None, :] / 255.0
        arr = arr * (1.0 - dt_str) + dt_rgb * dt_str

    # 4) Soft vignette framing
    vig_str = float(atmo.get("vignetteStrength", 0.20))
    if vig_str > 0.01:
        un = np.linspace(0.0, 1.0, fw, dtype=np.float32)[None, :]
        vn = np.linspace(0.0, 1.0, fh, dtype=np.float32)[:, None]
        rad = np.sqrt(((un - 0.5) * 1.42) ** 2 + ((vn - 0.48) * 1.32) ** 2)
        vig = np.clip((rad - 0.58) / 0.52, 0.0, 1.0) ** 1.8
        mask = np.clip(vig * vig_str * 1.15, 0.0, 0.40)[..., None]
        deep = np.array(hex_to_rgb(str(pal.get("shadowHex") or "#2A5466")), dtype=np.float32)[None, None, :] / 255.0 * 0.72
        arr = arr * (1.0 - mask) + deep * mask

    canvas.paste(Image.fromarray(np.clip(arr * 255.0, 0, 255).astype(np.uint8), mode="RGB"), (0, 0))
    del arr

    # 5) Static airborne/underwater particle hints matching live shader
    p_kind = str(atmo.get("particles") or "none").lower()
    p_dens = float(atmo.get("particleDensity", 0.8))
    if p_kind != "none" and p_dens > 0.05:
        rng = np.random.default_rng(seed)
        pr, pg, pb = hex_to_rgb(str(atmo.get("particleColor") or "#F0FCFF"))
        ov = Image.new("RGBA", (fw, fh), (0, 0, 0, 0))
        d = ImageDraw.Draw(ov)
        n_pts = int(round(max(24, (fw * fh) / 145000.0) * p_dens))
        for _ in range(n_pts):
            px, py = int(rng.integers(12, fw - 12)), int(rng.integers(12, fh - 12))
            if p_kind == "bubbles":
                r = int(rng.integers(3, 9))
                d.ellipse((px - r, py - r, px + r, py + r), fill=(pr, pg, pb, 36), outline=(pr, pg, pb, 165), width=1)
                if r >= 4:
                    d.ellipse((px - r + 2, py - r + 2, px - r + 4, py - r + 4), fill=(255, 255, 255, 225))
            elif p_kind == "leaves":
                rx, ry = int(rng.integers(4, 8)), int(rng.integers(2, 4))
                d.ellipse((px - rx, py - ry, px + rx, py + ry), fill=(pr, pg, pb, 165))
            else:
                r = int(rng.integers(1, 4))
                d.ellipse((px - r, py - r, px + r, py + r), fill=(pr, pg, pb, 175))
        canvas.alpha_composite(ov)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    compiled = load_json(cfg["compiledPath"])
    ts_manifest_path = Path(cfg["tilesetManifestPath"])
    ts_manifest = load_json(ts_manifest_path)
    ts_root = Path(ts_manifest.get("deliveryRoot") or ts_manifest_path.parent)
    lint = load_json(cfg["lintReportPath"]) if cfg.get("lintReportPath") and Path(cfg["lintReportPath"]).is_file() else {}
    qa_dir = Path(cfg["qaDir"])
    qa_dir.mkdir(parents=True, exist_ok=True)

    theme = load_theme(ts_manifest.get("themeId") or ts_manifest.get("presetId") or compiled.get("themeId") or compiled.get("presetId"))
    pal = {**theme["palette"], **(ts_manifest.get("palette") or {}), **(compiled.get("palette") or {})}
    atmo = {**theme["atmosphere"], **(ts_manifest.get("atmosphere") or {}), **(compiled.get("atmosphere") or {})}
    w, h = int(compiled["width"]), int(compiled["height"])
    grid = compiled.get("intGrid") or [[0] * w for _ in range(h)]
    terrains = ts_manifest.get("terrains") or []
    props_meta = {p["id"]: p for p in (ts_manifest.get("props") or [])}
    inter_meta = {it["id"]: it for it in (ts_manifest.get("interactables") or [])}
    props_list = compiled.get("props") or []
    inter_list = compiled.get("interactables") or []
    decals_list = compiled.get("groundDecals") or []
    fx_map = ts_manifest.get("fx") or {}

    full = build_macro_ground(grid, terrains, ts_root, pal, atmo)
    stamp_ground_decals(full, ts_root, fx_map, grid, decals_list, props_list, inter_list, pal, atmo)

    # Pre-prop, pre-overlay baked ground PNG for runtime preview (Godot / Unity)
    bake_ground_path = str(cfg.get("bakeGroundPath") or "").strip()
    if bake_ground_path and max(full.width, full.height) <= 16384:
        bp_out = Path(bake_ground_path)
        bp_out.parent.mkdir(parents=True, exist_ok=True)
        full.convert("RGB").save(bp_out)

    # Subtle ambient glow pools ONLY when glowHex is non-empty
    for vx in compiled.get("vfxAnchors") or []:
        if vx.get("tintHex"):
            draw_additive_glow(full, int(vx["px"]), int(vx["py"]), int(125 * float(vx.get("scale", 1.0))), vx["tintHex"], 0.16)
    for p in props_list:
        meta = props_meta.get(p["propId"])
        if meta and meta.get("glowHex") and int(meta.get("glowRadiusPx", 0)) > 0:
            is_root = bool(p.get("clusterRoot"))
            rad = int(int(meta["glowRadiusPx"]) * (1.55 if is_root else 0.72) * float(p.get("scale", 1.0)))
            draw_additive_glow(full, int(p["px"]), int(p["py"]) - 6, rad, meta["glowHex"], 0.22 if is_root else 0.08)
    for it in inter_list:
        meta = inter_meta.get(it["interactableId"])
        if meta and it.get("state", "idle") == "idle" and meta.get("glowHex"):
            draw_additive_glow(full, int(it["px"]), int(it["py"]) - 6, int(max(95, int(meta.get("glowRadiusPx", 88)) * 1.2)), meta["glowHex"], 0.22)

    # Unified Y-sorted draw queue: props + interactables
    img_cache: dict[str, Image.Image] = {}

    def get_img(rel: str) -> Image.Image:
        if rel not in img_cache:
            img_cache[rel] = Image.open(ts_root / rel).convert("RGBA")
        return img_cache[rel]

    draw_list: list[tuple[int, int, str, dict, dict]] = []
    for p in props_list:
        meta = props_meta.get(p["propId"])
        if meta:
            draw_list.append((int(p["py"]), int(p["px"]), "prop", p, meta))
    for it in inter_list:
        meta = inter_meta.get(it["interactableId"])
        if meta:
            draw_list.append((int(it["py"]), int(it["px"]), "inter", it, meta))
    draw_list.sort(key=lambda item: (item[0], item[1]))

    for py, px, kind, inst, meta in draw_list:
        if kind == "prop":
            im = get_img(meta["exportedRel"])
            sc = float(inst.get("scale", 1.0))
            ax, ay = float(meta["anchorX"]), float(meta["anchorY"])
            if bool(inst.get("flipX", False)):
                im = im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
                ax = im.width - ax
            if abs(sc - 1.0) > 0.015:
                nw, nh = max(8, int(round(im.width * sc))), max(8, int(round(im.height * sc)))
                im = im.resize((nw, nh), Image.Resampling.LANCZOS)
                ax *= sc
                ay *= sc
            safe_composite(full, im, px - int(round(ax)), py - int(round(ay)))
        else:
            st = inst.get("state", "idle")
            smeta = (meta.get("states") or {}).get(st) or (meta.get("states") or {}).get("idle")
            if not smeta:
                continue
            im = get_img(smeta["exportedRel"])
            safe_composite(full, im, px - int(smeta["anchorX"]), py - int(smeta["anchorY"]))
            if st == "idle":
                vh = str(meta.get("vfxHint") or "").lower()
                sp_hex = "#D6F4FF" if "cyan" in vh else ("#FFD8F0" if "pink" in vh else "#FFF4C8")
                draw_sparkle(full, px + 14, py - int(im.height * 0.62), 11, sp_hex)

    # Apply unified atmosphere glue over BOTH ground AND props
    apply_atmosphere_overlay(full, ts_root, fx_map, pal, atmo)

    # 1) Overview
    ov = full.convert("RGB")
    max_edge = 2048
    if max(ov.size) > max_edge:
        sc = max_edge / max(ov.size)
        ov = ov.resize((int(ov.width * sc), int(ov.height * sc)), Image.Resampling.LANCZOS)
    ov_path = qa_dir / "qa_level_01_overview.png"
    ov.save(ov_path)

    # 2) Logic / collision / entity / interactable / VFX overlay
    logic = full.copy()
    logic.alpha_composite(Image.new("RGBA", logic.size, (18, 16, 28, 72)))
    overlay = Image.new("RGBA", logic.size, (0, 0, 0, 0))
    ld = ImageDraw.Draw(overlay)
    for x in range(0, w * TILE_SIZE, TILE_SIZE):
        ld.line((x, 0, x, h * TILE_SIZE), fill=(255, 255, 255, 34), width=1)
    for y in range(0, h * TILE_SIZE, TILE_SIZE):
        ld.line((0, y, w * TILE_SIZE, y), fill=(255, 255, 255, 34), width=1)
    for r in compiled.get("collisions") or []:
        ld.rectangle((r["x"], r["y"], r["x"] + r["w"], r["y"] + r["h"]), fill=(225, 68, 78, 78), outline=(255, 115, 125, 230), width=2)
    for nx, ny in lint.get("narrowRoadSample") or []:
        ld.rectangle((nx * TILE_SIZE + 4, ny * TILE_SIZE + 4, (nx + 1) * TILE_SIZE - 4, (ny + 1) * TILE_SIZE - 4), outline=(255, 215, 70, 230), width=3)
    for it in inter_list:
        cx, cy = int(it["px"]), int(it["py"])
        rad = int(float((inter_meta.get(it["interactableId"]) or {}).get("interactRadiusTiles", 1.8)) * TILE_SIZE)
        ld.ellipse((cx - rad, cy - rad, cx + rad, cy + rad), outline=(120, 235, 255, 135), width=2)
        ld.polygon([(cx, cy - 14), (cx + 14, cy), (cx, cy + 14), (cx - 14, cy)], fill=(120, 235, 255, 225), outline=(25, 25, 40, 255), width=2)
        ld.text((cx + 16, cy - 8), f"INT:{it['interactableId']}", fill=(215, 250, 255, 255))
    for vx in compiled.get("vfxAnchors") or []:
        cx, cy = int(vx["px"]), int(vx["py"])
        ld.ellipse((cx - 22, cy - 22, cx + 22, cy + 22), outline=(218, 150, 255, 225), width=2)
        ld.text((cx + 22, cy - 24), f"VFX:{vx['vfxId']}", fill=(238, 200, 255, 255))
    colors = {"PlayerSpawn": (75, 225, 135), "LevelExit": (95, 185, 255), "EnemySpawn": (240, 90, 100), "Npc": (250, 215, 105)}
    for e in compiled.get("entities") or []:
        cx, cy = int(e["x"]) * TILE_SIZE + 32, int(e["y"]) * TILE_SIZE + 32
        col = colors.get(e["type"], (220, 220, 220))
        ld.ellipse((cx - 16, cy - 16, cx + 16, cy + 16), fill=(*col, 220), outline=(24, 22, 34, 255), width=2)
        ld.text((cx + 20, cy + 2), f"{e['type']}:{e['id']}", fill=(255, 252, 245, 255))
    logic.alpha_composite(overlay)
    logic_rgb = logic.convert("RGB")
    if max(logic_rgb.size) > max_edge:
        sc = max_edge / max(logic_rgb.size)
        logic_rgb = logic_rgb.resize((int(logic_rgb.width * sc), int(logic_rgb.height * sc)), Image.Resampling.LANCZOS)
    logic_path = qa_dir / "qa_level_02_logic_overlay.png"
    logic_rgb.save(logic_path)

    # 3) 1:1 2x2 Hero-scale closeups (Spawn, Landmark/Hero, Barrier & Skirt, Interactable)
    cw, ch = 640, 420
    entities = compiled.get("entities") or []
    spawn = next((e for e in entities if e["type"] == "PlayerSpawn"), {"x": 4, "y": h // 2})
    inter0 = (inter_list or [{"px": (w // 2 + 4) * TILE_SIZE, "py": (h // 2 + 3) * TILE_SIZE}])[0]

    def has_walkable_south(p: dict) -> bool:
        gx, gy = int(p["px"] // TILE_SIZE), int(p["py"] // TILE_SIZE)
        return 0 <= gx < w and 0 <= gy + 2 < h and grid[gy + 2][gx] in (0, 1, 2)

    front_barriers = [p for p in props_list if (p.get("isBarrier") or p.get("isCliff")) and has_walkable_south(p)]
    any_barriers = [p for p in props_list if p.get("isBarrier") or p.get("isCliff")]
    pool_b = front_barriers or any_barriers or [{"px": int(w * 0.25 * TILE_SIZE), "py": int(h * 0.80 * TILE_SIZE)}]
    bar_pick = pool_b[len(pool_b) // 2]

    lm_pool = [p for p in props_list if p.get("isLandmark")]
    hero_pool = [p for p in props_list if p.get("role") == "hero_cluster" and p.get("clusterRoot")]
    pool_l = lm_pool or hero_pool or [{"px": int(w * 0.50 * TILE_SIZE), "py": int(h * 0.50 * TILE_SIZE)}]
    lm_pick = pool_l[0]

    focus_pts = [
        ("Spawn 1:1", int(spawn["x"]) * TILE_SIZE + 32, int(spawn["y"]) * TILE_SIZE + 32, 0, 22, False),
        ("Landmark / Hero 1:1", int(lm_pick["px"]), int(lm_pick["py"]), -110, 28, False),
        ("Barrier & Skirt 1:1", int(bar_pick["px"]), int(bar_pick["py"]) + 42, 0, 92, True),
        ("Interactable 1:1", int(inter0["px"]), int(inter0["py"]), -92, 16, False),
    ]
    sheet = Image.new("RGBA", (cw * 2 + 12, ch * 2 + 12), (34, 30, 46, 255))
    for i, (label, fx, fy, ox, oy, is_enemy) in enumerate(focus_pts):
        x0, y0 = max(0, min(full.width - cw, fx - cw // 2)), max(0, min(full.height - ch, fy - ch // 2))
        crop = full.crop((x0, y0, min(full.width, x0 + cw), min(full.height, y0 + ch))).copy()
        draw_hero_silhouette(crop, fx - x0 + ox, fy - y0 + oy, CHAR_HEIGHT_DEFAULT_PX, is_enemy, True, pal["outlineHex"], pal["shadowHex"])
        banner = Image.new("RGBA", (cw, 38), (0, 0, 0, 0))
        bd = ImageDraw.Draw(banner)
        bd.rectangle((8, 8, 250, 30), fill=(32, 28, 44, 185))
        bd.text((14, 13), label, fill=(255, 250, 242, 255))
        crop.alpha_composite(banner, (0, 0))
        r, c = divmod(i, 2)
        sheet.alpha_composite(crop, (4 + c * (cw + 4), 4 + r * (ch + 4)))
    closeup_path = qa_dir / "qa_level_03_hero_closeup.png"
    sheet.convert("RGB").save(closeup_path)

    save_json(cfg["outRenderReportPath"], {
        "levelId": compiled["levelId"], "themeId": theme["id"],
        "fullSizePx": [full.width, full.height],
        "overviewPath": ov_path.as_posix(), "logicOverlayPath": logic_path.as_posix(), "heroCloseupPath": closeup_path.as_posix(),
        "bakedGroundPath": Path(bake_ground_path).as_posix() if bake_ground_path else "",
    })
    print(f"[render_level_qa] theme={theme['id']} overlay={atmo.get('surfaceOverlay')} rendered 3 QA sheets -> {qa_dir}")


if __name__ == "__main__":
    main()
