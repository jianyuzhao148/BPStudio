"""Build mathematically seamless 64x64 wide-feathered Dual-Grid (16-tile) atlases + 512x512 crisp seamless masters.

100% theme-agnostic: resolves target colors from `terrain_slot_hex` (generic intValue 0..4) and preserves
painted brushwork (sand ripples, flagstones, grass grain, snow drifts) according to each terrain's
`detailStd` / `smoothSigma` / `colorMatch` / `flatten` fields and `atmosphere.groundTextureDetail`.
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

from style_contract import (
    DUAL_GRID_COLS,
    DUAL_GRID_OFFSET_PX,
    DUAL_GRID_ROWS,
    EXTRUDE_PX,
    TILE_SIZE,
    extrude_tile_atlas,
    hex_to_rgb,
    load_json,
    load_theme,
    make_toroidal_seamless,
    periodic_fbm,
    save_json,
    terrain_slot_hex,
)


def flatten_illumination(
    img: Image.Image,
    work_size: int = 512,
    crop_margin: float = 0.05,
    blur_frac: float = 0.16,
    strength: float = 0.65,
) -> Image.Image:
    """Remove low-frequency lighting drift & edge vignettes while preserving mid-frequency painted brushwork."""
    rgb = img.convert("RGB")
    if crop_margin > 0.0 and min(rgb.size) >= 384:
        mx, my = int(rgb.width * crop_margin), int(rgb.height * crop_margin)
        rgb = rgb.crop((mx, my, rgb.width - mx, rgb.height - my))
    if rgb.size != (work_size, work_size):
        rgb = rgb.resize((work_size, work_size), Image.Resampling.LANCZOS)
    if strength <= 0.02:
        return rgb

    arr = np.asarray(rgb, dtype=np.float32) / 255.0
    radius = max(14, int(work_size * blur_frac))
    pad = min(work_size - 1, radius * 2)
    padded = np.pad(arr, ((pad, pad), (pad, pad), (0, 0)), mode="reflect")
    low_pad = np.asarray(
        Image.fromarray(np.clip(padded * 255.0, 0, 255).astype(np.uint8), mode="RGB")
        .filter(ImageFilter.GaussianBlur(radius=radius)),
        dtype=np.float32,
    ) / 255.0
    low = low_pad[pad : pad + work_size, pad : pad + work_size, :]
    mu = arr.mean(axis=(0, 1), keepdims=True)
    flat = arr - (low - mu) * strength
    return Image.fromarray(np.clip(flat * 255.0, 0, 255).astype(np.uint8), mode="RGB")


def harmonize_ground(
    img: Image.Image,
    target_sat_max: float = 0.48,
    target_std_max: float = 0.030,
    tint_hex: str | None = None,
    tint_strength: float = 0.05,
    target_hex: str | None = None,
    color_match_strength: float = 0.45,
    smooth_sigma: float = 0.7,
) -> Image.Image:
    """Keep ground cohesive with theme palette while preserving controlled hand-painted brushwork."""
    work = img.convert("RGB")
    if smooth_sigma > 0.08:
        work = work.filter(ImageFilter.GaussianBlur(radius=smooth_sigma))
    arr = np.asarray(work, dtype=np.float32) / 255.0

    lum = 0.299 * arr[..., 0:1] + 0.587 * arr[..., 1:2] + 0.114 * arr[..., 2:3]
    std_lum = float(lum.std())
    if std_lum > target_std_max and target_std_max > 1e-3:
        scale_c = target_std_max / std_lum
        m = arr.mean(axis=(0, 1), keepdims=True)
        arr = np.clip(m + (arr - m) * scale_c, 0.0, 1.0)

    cmax, cmin = arr.max(axis=-1, keepdims=True), arr.min(axis=-1, keepdims=True)
    sat = np.where(cmax > 1e-4, (cmax - cmin) / np.maximum(cmax, 1e-4), 0.0)
    mean_sat = float(sat.mean())
    if mean_sat > target_sat_max and mean_sat > 1e-4:
        scale_s = target_sat_max / mean_sat
        lum2 = 0.299 * arr[..., 0:1] + 0.587 * arr[..., 1:2] + 0.114 * arr[..., 2:3]
        arr = np.clip(lum2 + (arr - lum2) * scale_s, 0.0, 1.0)

    if target_hex and color_match_strength > 0.0:
        tgt = np.array(hex_to_rgb(target_hex), dtype=np.float32)[None, None, :] / 255.0
        cur = arr.mean(axis=(0, 1), keepdims=True)
        arr = np.clip(arr + (tgt - cur) * color_match_strength, 0.0, 1.0)

    if tint_hex and tint_strength > 0.0:
        tint = np.array(hex_to_rgb(tint_hex), dtype=np.float32)[None, None, :] / 255.0
        arr = np.clip(arr * (1.0 - tint_strength) + tint * tint_strength, 0.0, 1.0)

    return Image.fromarray(np.clip(arr * 255.0, 0, 255).astype(np.uint8), mode="RGB")


def build_base_variants(master: Image.Image, tile_size: int = TILE_SIZE) -> list[Image.Image]:
    """Build 4 edge-compatible 64x64 interior variants."""
    seamless_64 = make_toroidal_seamless(master, tile_size)
    seamless_128 = make_toroidal_seamless(master, tile_size * 2)
    base_arr = np.asarray(seamless_64, dtype=np.float32)
    macro_arr = np.asarray(seamless_128, dtype=np.float32)

    t = np.linspace(0.0, np.pi, tile_size, endpoint=True, dtype=np.float32)
    win = (np.maximum(np.sin(t)[:, None] * np.sin(t)[None, :], 0.0) ** 1.6)[..., None]

    variants: list[Image.Image] = []
    for r in range(2):
        for c in range(2):
            patch = macro_arr[r * tile_size : (r + 1) * tile_size, c * tile_size : (c + 1) * tile_size]
            blended = base_arr * (1.0 - win * 0.65) + patch * (win * 0.65)
            tint = ((r * 2 + c) - 1.5) * 1.2
            blended = np.clip(blended + tint * win, 0, 255).astype(np.uint8)
            rgba = np.concatenate([blended, np.full((tile_size, tile_size, 1), 255, dtype=np.uint8)], axis=-1)
            variants.append(Image.fromarray(rgba, mode="RGBA"))
    return variants


def build_dualgrid_overlay_16(
    master: Image.Image,
    lip_hex: str | None,
    feather: float = 0.28,
    wobble: float = 0.14,
    lip_strength: float = 0.04,
    seed: int = 77,
    tile_size: int = TILE_SIZE,
) -> list[Image.Image]:
    """Synthesize 16 strictly edge-compatible wide-feathered Dual-Grid RGBA tiles (TL=1, TR=2, BL=4, BR=8)."""
    tex_64 = np.asarray(make_toroidal_seamless(master, tile_size), dtype=np.float32)
    noise = periodic_fbm(tile_size, base_freq=2, octaves=3, seed=seed)
    u = np.linspace(0.0, 1.0, tile_size, endpoint=True, dtype=np.float32)[None, :]
    v = np.linspace(0.0, 1.0, tile_size, endpoint=True, dtype=np.float32)[:, None]
    n_idx = np.arange(tile_size, dtype=np.int32)
    n_idx[-1] = 0
    n_wrap = noise[np.ix_(n_idx, n_idx)] - 0.5
    tex_wrap = tex_64.copy()
    tex_wrap[-1, :] = tex_wrap[0, :]
    tex_wrap[:, -1] = tex_wrap[:, 0]

    lip_rgb = np.array(hex_to_rgb(lip_hex), dtype=np.float32) if (lip_hex and lip_strength > 0.0) else None
    tiles: list[Image.Image] = []

    for mask in range(16):
        if mask == 0:
            tiles.append(Image.new("RGBA", (tile_size, tile_size), (0, 0, 0, 0)))
            continue
        if mask == 15:
            rgba = np.concatenate([tex_wrap.astype(np.uint8), np.full((tile_size, tile_size, 1), 255, dtype=np.uint8)], axis=-1)
            tiles.append(Image.fromarray(rgba, mode="RGBA"))
            continue

        tl, tr, bl, br = float(bool(mask & 1)), float(bool(mask & 2)), float(bool(mask & 4)), float(bool(mask & 8))
        b = tl * (1.0 - u) * (1.0 - v) + tr * u * (1.0 - v) + bl * (1.0 - u) * v + br * u * v
        band_weight = 4.0 * b * (1.0 - b)
        field = b + n_wrap * wobble * band_weight

        eff_feather = max(0.08, min(0.46, feather))
        alpha = np.clip((field - (0.5 - eff_feather)) / max(2.0 * eff_feather, 1e-4), 0.0, 1.0)
        alpha = alpha * alpha * (3.0 - 2.0 * alpha)

        rgb = tex_wrap.copy()
        if lip_rgb is not None:
            lip = np.exp(-((field - 0.48) / max(eff_feather * 0.62, 0.05)) ** 2) * alpha
            rgb = rgb * (1.0 - lip[..., None] * lip_strength) + lip_rgb * (lip[..., None] * lip_strength)

        rgba = np.concatenate([
            np.clip(rgb, 0, 255).astype(np.uint8),
            np.clip(alpha * 255.0, 0, 255).astype(np.uint8)[..., None],
        ], axis=-1)
        tiles.append(Image.fromarray(rgba, mode="RGBA"))

    return tiles


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    theme = load_theme(cfg.get("themeId") or cfg.get("presetId") or cfg.get("biomeId"))
    pal = {**theme["palette"], **(cfg.get("palette") or {})}
    atmo = {**theme["atmosphere"], **(cfg.get("atmosphere") or {})}
    terrains = cfg.get("terrains") or theme.get("terrains") or []
    theme_t_by_id = {t["id"]: t for t in (theme.get("terrains") or [])}

    out_dir = Path(cfg["outDir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    raw_map: dict[str, str] = cfg.get("rawTerrains") or {}
    tile_size = int(cfg.get("tileSize", TILE_SIZE))
    extrude = int(cfg.get("extrudePx", EXTRUDE_PX))
    feather_mul = float(cfg.get("featherMul", 1.0))
    wobble_mul = float(cfg.get("wobbleMul", 1.0))
    sat_max = float(cfg.get("groundSatMax", pal.get("groundSatMax", 0.50)))
    std_max = float(cfg.get("groundStdLumMax", pal.get("groundStdLumMax", 0.085)))
    detail = float(atmo.get("groundTextureDetail", 0.45))
    tint_hex = pal.get("tintHex")
    tint_strength = float(cfg.get("tintStrength", pal.get("tintStrength", 0.05)))
    default_flatten = float(cfg.get("flattenStrength", 1.0 - detail * 0.55))
    default_match = float(cfg.get("colorMatchStrength", 0.72 - detail * 0.45))
    crop_margin = float(cfg.get("cropMargin", 0.05))
    seed = int(cfg.get("seed", 77))

    built = []
    for i, raw_t in enumerate(terrains):
        tid = raw_t["id"]
        t = {**theme_t_by_id.get(tid, {}), **raw_t}
        src_path = Path(raw_map.get(tid, ""))
        if not src_path.is_file():
            raise FileNotFoundError(f"Missing raw master texture for terrain '{tid}': {src_path}")
        raw_img = Image.open(src_path)
        iv = int(t.get("intValue", i))
        t_flat = float(t.get("flatten", default_flatten))
        t_std = min(std_max, float(t.get("detailStd", 0.014 + detail * 0.026)))
        t_sigma = float(t.get("smoothSigma", max(0.35, 1.5 - detail * 1.1)))
        t_match = float(t.get("colorMatch", default_match))
        t_hex = terrain_slot_hex(t, pal)

        flat_img = flatten_illumination(
            raw_img,
            work_size=tile_size * 8,  # 512x512 preserves crisp hand-painted sand ripples & flagstones
            crop_margin=crop_margin,
            blur_frac=0.16,
            strength=t_flat,
        )
        master_512 = harmonize_ground(
            make_toroidal_seamless(flat_img, tile_size * 8),
            target_sat_max=sat_max,
            target_std_max=t_std,
            tint_hex=tint_hex,
            tint_strength=tint_strength,
            target_hex=t_hex,
            color_match_strength=t_match,
            smooth_sigma=t_sigma,
        )
        master_out = out_dir / f"master_{tid}_seamless.png"
        master_512.save(master_out)

        role = t.get("role", "base" if iv == 0 else "overlay")
        if role == "base":
            variants = build_base_variants(master_512, tile_size)
            raw_sheet, ext_sheet = extrude_tile_atlas(variants, 2, 2, tile_size, extrude)
            cols, rows, count = 2, 2, 4
        else:
            def_f = 0.34 if t.get("isRoad") or iv == 1 else 0.26
            feather = max(0.10, min(0.46, float(t.get("feather", def_f)) * feather_mul))
            wobble = max(0.0, min(0.24, float(t.get("wobble", 0.14)) * wobble_mul))
            lip_str = min(0.18, float(t.get("lipStrength", 0.04)))
            tiles16 = build_dualgrid_overlay_16(master_512, t.get("lipHex"), feather, wobble, lip_str, seed + i * 31, tile_size)
            raw_sheet, ext_sheet = extrude_tile_atlas(tiles16, DUAL_GRID_COLS, DUAL_GRID_ROWS, tile_size, extrude)
            cols, rows, count = DUAL_GRID_COLS, DUAL_GRID_ROWS, 16

        raw_path = out_dir / f"tileset_{tid}_raw.png"
        ext_path = out_dir / f"tileset_{tid}_extruded.png"
        raw_sheet.save(raw_path)
        ext_sheet.save(ext_path)

        built.append({
            "id": tid, "label": t.get("label", tid), "intValue": iv,
            "role": role, "walkable": bool(t.get("walkable", iv in (0, 1, 2))),
            "isRoad": bool(t.get("isRoad", iv in (1, 2))),
            "worldTilePx": int(t.get("worldTilePx") or 0),
            "lipHex": t.get("lipHex") or "", "lipStrength": float(t.get("lipStrength", 0.06)),
            "cols": cols, "rows": rows, "tileCount": count, "tileSize": tile_size,
            "extrudePx": extrude, "marginPx": extrude, "spacingPx": extrude * 2,
            "dualGridOffsetPx": 0 if role == "base" else DUAL_GRID_OFFSET_PX,
            "masterPath": master_out.as_posix(), "rawSheetPath": raw_path.as_posix(),
            "extrudedSheetPath": ext_path.as_posix(), "extrudedWidth": ext_sheet.width, "extrudedHeight": ext_sheet.height,
        })

    save_json(cfg["outReportPath"], {
        "themeId": theme["id"], "presetId": theme["id"], "tileSize": tile_size, "extrudePx": extrude,
        "bitmaskOrder": {"TL": 1, "TR": 2, "BL": 4, "BR": 8}, "terrains": built,
    })
    print(f"[dualgrid] theme={theme['id']} built {len(built)} seamless terrain tilesets (512px masters) -> {out_dir}")


if __name__ == "__main__":
    main()
