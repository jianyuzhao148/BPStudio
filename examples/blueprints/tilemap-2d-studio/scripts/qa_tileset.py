"""Deterministic Tileset QA: seam RMSE, calm ground stats, prop/interactable isolation check + 3 visual QA sheets."""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from style_contract import (
    CHAR_HEIGHT_DEFAULT_PX,
    DUAL_GRID_COLS,
    DUAL_GRID_ROWS,
    EXTRUDE_PX,
    TILE_SIZE,
    draw_additive_glow,
    draw_hero_silhouette,
    draw_sparkle,
    hex_to_rgb,
    load_json,
    load_theme,
    save_json,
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


def slice_raw_tiles(path: str | Path, cols: int, rows: int, tile_size: int) -> list[Image.Image]:
    im = Image.open(path).convert("RGBA")
    return [im.crop((c * tile_size, r * tile_size, (c + 1) * tile_size, (r + 1) * tile_size)) for r in range(rows) for c in range(cols)]


def compute_dualgrid_seam_rmse(tiles: list[Image.Image]) -> float:
    arrs = []
    for t in tiles:
        a = np.asarray(t, dtype=np.float32)
        alpha = a[..., 3:4] / 255.0
        arrs.append(np.concatenate([a[..., :3] * alpha, a[..., 3:4]], axis=-1))
    worst = 0.0
    for a in range(16):
        a_tr, a_br, a_bl = (a >> 1) & 1, (a >> 3) & 1, (a >> 2) & 1
        for b in range(16):
            if a_tr == (b & 1) and a_br == ((b >> 2) & 1):
                worst = max(worst, float(np.sqrt(np.mean((arrs[a][:, -1, :] - arrs[b][:, 0, :]) ** 2))))
            if a_bl == (b & 1) and a_br == ((b >> 1) & 1):
                worst = max(worst, float(np.sqrt(np.mean((arrs[a][-1, :, :] - arrs[b][0, :, :]) ** 2))))
    return round(worst, 3)


def compute_base_seam_rmse(tiles: list[Image.Image]) -> float:
    arrs = [np.asarray(t, dtype=np.float32) for t in tiles]
    worst = 0.0
    for a in arrs:
        for b in arrs:
            worst = max(worst, float(np.sqrt(np.mean((a[:, -1, :] - b[:, 0, :]) ** 2))), float(np.sqrt(np.mean((a[-1, :, :] - b[0, :, :]) ** 2))))
    return round(worst, 3)


def compute_color_stats(img_path: str | Path) -> dict[str, float]:
    arr = np.asarray(Image.open(img_path).convert("RGB"), dtype=np.float32) / 255.0
    lum = 0.299 * arr[..., 0] + 0.587 * arr[..., 1] + 0.114 * arr[..., 2]
    cmax, cmin = arr.max(axis=-1), arr.min(axis=-1)
    sat = np.where(cmax > 1e-4, (cmax - cmin) / np.maximum(cmax, 1e-4), 0.0)
    gx, gy = np.abs(np.diff(lum, axis=1)).mean(), np.abs(np.diff(lum, axis=0)).mean()
    return {"meanLum": round(float(lum.mean()), 3), "stdLum": round(float(lum.std()), 3), "meanSat": round(float(sat.mean()), 3), "edgeEnergy": round(float(gx + gy), 4)}


def check_sprite_isolation(sid: str, path: str | Path, errors: list[str]) -> dict:
    pim = Image.open(path).convert("RGBA")
    pa = np.asarray(pim.getchannel("A"), dtype=np.uint8)
    solid = pa > 180
    ys, xs = np.where(solid)
    if len(ys) == 0:
        errors.append(f"sprite {sid}: empty opaque alpha")
        return {"id": sid, "opaqueRatio": 0.0, "borderFillRatio": 0.0, "isRectangularFrame": True}
    sub = solid[int(ys.min()) : int(ys.max()) + 1, int(xs.min()) : int(xs.max()) + 1]
    opaque_ratio = round(float(sub.mean()), 3)
    border_fill = round(float(np.concatenate([sub[0, :], sub[-1, :], sub[:, 0], sub[:, -1]]).mean()), 3)
    cw, ch = max(4, min(10, sub.shape[1] // 10)), max(4, min(10, sub.shape[0] // 10))
    filled_corners = sum(1 for c in (sub[:ch, :cw], sub[:ch, -cw:], sub[-ch:, :cw], sub[-ch:, -cw:]) if float(c.mean()) > 0.55)
    is_rect = (
        opaque_ratio > 0.94
        or (opaque_ratio > 0.85 and border_fill > 0.55 and filled_corners >= 3)
        or (opaque_ratio > 0.78 and border_fill > 0.70 and filled_corners == 4)
    )
    if is_rect:
        errors.append(f"sprite {sid}: un-isolated rectangular frame (opaqueRatio={opaque_ratio}, borderFill={border_fill}, filledCorners={filled_corners})")
    return {"id": sid, "size": [pim.width, pim.height], "opaqueRatio": opaque_ratio, "borderFillRatio": border_fill, "filledCorners": filled_corners, "isRectangularFrame": is_rect}


def render_zoo_testbed(base_tiles: list[Image.Image], overlay_tiles: list[Image.Image], tile_size: int) -> Image.Image:
    grid = [
        [0, 0, 0, 0, 0, 0, 0, 0],
        [0, 1, 0, 1, 1, 1, 1, 0],
        [0, 0, 0, 1, 0, 1, 1, 0],
        [0, 1, 1, 1, 1, 1, 0, 0],
        [0, 1, 1, 1, 0, 1, 0, 0],
        [0, 0, 0, 0, 0, 0, 0, 0],
    ]
    h, w = len(grid), len(grid[0])
    canvas = Image.new("RGBA", (w * tile_size, h * tile_size), (0, 0, 0, 255))
    for y in range(h):
        for x in range(w):
            canvas.paste(base_tiles[(x * 7 + y * 13) % len(base_tiles)], (x * tile_size, y * tile_size))
    half = tile_size // 2
    for dy in range(h + 1):
        for dx in range(w + 1):
            def g(gx: int, gy: int) -> int:
                return grid[gy][gx] if 0 <= gx < w and 0 <= gy < h else 0
            mask = (g(dx - 1, dy - 1) << 0) | (g(dx, dy - 1) << 1) | (g(dx - 1, dy) << 2) | (g(dx, dy) << 3)
            if mask:
                safe_composite(canvas, overlay_tiles[mask], dx * tile_size - half, dy * tile_size - half)
    return canvas


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    qa_dir = Path(cfg["qaDir"])
    qa_dir.mkdir(parents=True, exist_ok=True)
    dg = load_json(cfg["dualgridReportPath"])
    pr = load_json(cfg["propsReportPath"]) if cfg.get("propsReportPath") and Path(cfg["propsReportPath"]).is_file() else {"props": [], "interactables": []}
    preset = load_theme(dg.get("themeId") or dg.get("presetId") or cfg.get("themeId") or cfg.get("presetId") or cfg.get("biomeId"))
    pal = {**preset["palette"], **(cfg.get("palette") or {})}

    terrains = dg.get("terrains") or []
    props = pr.get("props") or []
    interactables = pr.get("interactables") or []
    tile_size = int(dg.get("tileSize", TILE_SIZE))
    extrude = int(dg.get("extrudePx", EXTRUDE_PX))

    base_entry = next((t for t in terrains if t.get("role") == "base"), terrains[0])
    base_tiles = slice_raw_tiles(base_entry["rawSheetPath"], base_entry["cols"], base_entry["rows"], tile_size)

    checks, errors, warnings = [], [], []
    for t in terrains:
        tid = t["id"]
        ext_im = Image.open(t["extrudedSheetPath"])
        ew, eh = t["cols"] * (tile_size + 2 * extrude), t["rows"] * (tile_size + 2 * extrude)
        dim_ok = (ext_im.width == ew and ext_im.height == eh)
        if not dim_ok:
            errors.append(f"{tid}: extruded size {ext_im.size} != {(ew, eh)}")
        tiles = slice_raw_tiles(t["rawSheetPath"], t["cols"], t["rows"], tile_size)
        slot_ok = len(tiles) == (4 if t["role"] == "base" else 16)
        if not slot_ok:
            errors.append(f"{tid}: slot count {len(tiles)} incomplete")
        rmse = compute_base_seam_rmse(tiles) if t["role"] == "base" else compute_dualgrid_seam_rmse(tiles)
        if rmse > (18.0 if t["role"] == "base" else 2.5):
            warnings.append(f"{tid}: seam RMSE {rmse}")
        stats = compute_color_stats(t["masterPath"])
        if stats["meanSat"] > 0.56:
            warnings.append(f"{tid}: ground saturation {stats['meanSat']} too high (>0.56)")
        if stats["stdLum"] > 0.14:
            warnings.append(f"{tid}: ground contrast stdLum {stats['stdLum']} too busy (>0.14)")
        checks.append({"id": tid, "role": t["role"], "dimOk": dim_ok, "slotOk": slot_ok, "seamRmse": rmse, "colorStats": stats})

    prop_checks = [check_sprite_isolation(f"prop:{p['id']}", p["path"], errors) for p in props]
    for it in interactables:
        for st in ("idle", "depleted"):
            if st in (it.get("states") or {}):
                prop_checks.append(check_sprite_isolation(f"interact:{it['id']}:{st}", it["states"][st]["path"], errors))

    # Sheet 1: 3x3 tiling (render each 512px master at 128px so mid-frequency brushwork & seamlessness read clearly)
    show_sz = max(tile_size, 128)
    cell_sz = show_sz * 3
    s1 = Image.new("RGBA", (cell_sz * len(terrains) + 16 * (len(terrains) + 1), cell_sz + 48), (235, 234, 240, 255))
    d1 = ImageDraw.Draw(s1)
    for i, t in enumerate(terrains):
        m = Image.open(t["masterPath"]).convert("RGBA").resize((show_sz, show_sz), Image.Resampling.LANCZOS)
        ox = 16 + i * (cell_sz + 16)
        for r in range(3):
            for c in range(3):
                s1.alpha_composite(m, (ox + c * show_sz, 32 + r * show_sz))
        d1.text((ox, 10), f"{t['id']} 3x3 (512px)", fill=(50, 46, 62, 255))
    sheet_tiling = qa_dir / "qa_01_tiling_3x3.png"
    s1.save(sheet_tiling)

    # Sheet 2: Dual-Grid Zoo
    overlays = [t for t in terrains if t.get("role") != "base"]
    zoo_w, zoo_h = 8 * tile_size, 6 * tile_size
    s2 = Image.new("RGBA", (272 + 24 + zoo_w + 32, max(zoo_h, len(overlays) * (zoo_h + 40) + 16)), (235, 234, 240, 255))
    d2 = ImageDraw.Draw(s2)
    for i, t in enumerate(overlays):
        oy = 16 + i * (zoo_h + 40)
        d2.text((16, oy), f"{t['id']} · Wide-Feather 16-tile Dual-Grid + Zoo", fill=(50, 46, 62, 255))
        ext_im = Image.open(t["extrudedSheetPath"]).convert("RGBA")
        bg_box = Image.new("RGBA", ext_im.size, (*hex_to_rgb(pal["baseGroundHex"]), 255))
        bg_box.alpha_composite(ext_im)
        s2.alpha_composite(bg_box, (16, oy + 24))
        ov_tiles = slice_raw_tiles(t["rawSheetPath"], DUAL_GRID_COLS, DUAL_GRID_ROWS, tile_size)
        s2.alpha_composite(render_zoo_testbed(base_tiles, ov_tiles, tile_size), (312, oy + 24))
    sheet_zoo = qa_dir / "qa_02_dualgrid_zoo.png"
    s2.save(sheet_zoo)

    # Sheet 3: Dynamic multi-row 1:1 Scale & Readability lineup (supports 5-28+ props + HERO/ENEMY + interactables)
    per_row = 5
    prop_rows: list[tuple[list[dict], str]] = []
    if len(props) <= per_row:
        prop_rows.append((props, "hero_and_enemy"))
    else:
        for ri in range(0, len(props), per_row):
            chunk = props[ri : ri + per_row]
            ref_mode = "hero" if ri == 0 else ("enemy" if ri == per_row else "none")
            prop_rows.append((chunk, ref_mode))
    max_slots = max([len(r[0]) + (2 if r[1] == "hero_and_enemy" else (1 if r[1] != "none" else 0)) for r in prop_rows] + [max(3, len(interactables)) * 2])
    cols_t = max(26, int(np.ceil(max_slots * 4.2)) + 2)
    row_pitch_t = 4.8
    rows_t = int(np.ceil(5.4 + max(0, len(prop_rows) - 1) * row_pitch_t + (4.2 if interactables else 1.8)))
    lw, lh = cols_t * tile_size, rows_t * tile_size
    s3 = Image.new("RGBA", (lw, lh), (0, 0, 0, 255))
    for y in range(rows_t):
        for x in range(cols_t):
            s3.paste(base_tiles[(x * 5 + y * 3) & 3], (x * tile_size, y * tile_size))
    road = next((t for t in overlays if t.get("isRoad") and int(t.get("intValue", -1)) == 1), None) or next((t for t in overlays if t.get("isRoad") or int(t.get("intValue", -1)) == 1), overlays[0] if overlays else None)
    if road:
        rt = slice_raw_tiles(road["rawSheetPath"], 4, 4, tile_size)
        half = tile_size // 2
        for dy in range(rows_t + 1):
            for dx in range(cols_t + 1):
                def is_r(gx: int, gy: int) -> int:
                    return 1 if 4 <= gy <= 6 else 0
                m = (is_r(dx - 1, dy - 1) << 0) | (is_r(dx, dy - 1) << 1) | (is_r(dx - 1, dy) << 2) | (is_r(dx, dy) << 3)
                if m:
                    safe_composite(s3, rt[m], dx * tile_size - half, dy * tile_size - half)
    grid_ov = Image.new("RGBA", (lw, lh), (0, 0, 0, 0))
    go = ImageDraw.Draw(grid_ov)
    for x in range(0, lw, tile_size):
        go.line((x, 0, x, lh), fill=(255, 255, 255, 38), width=1)
    for y in range(0, lh, tile_size):
        go.line((0, y, lw, y), fill=(255, 255, 255, 38), width=1)
    s3.alpha_composite(grid_ov)
    gd = ImageDraw.Draw(s3)

    def draw_lbl(xy: tuple[int, int], txt: str, fill: tuple[int, int, int, int]) -> None:
        gd.text((xy[0] + 1, xy[1] + 1), txt, fill=(24, 20, 34, 220))
        gd.text(xy, txt, fill=fill)

    for ri, (row_props, ref_mode) in enumerate(prop_rows):
        base_y = int((4.9 + ri * row_pitch_t) * tile_size)
        entries: list[tuple[str, dict | None]] = [("prop", p) for p in row_props]
        if ref_mode == "hero_and_enemy":
            entries.insert(min(1, len(entries)), ("hero", None))
            entries.insert(max(len(entries) - 1, 2), ("enemy", None))
        elif ref_mode == "hero":
            entries.insert(min(1, len(entries)), ("hero", None))
        elif ref_mode == "enemy":
            entries.insert(max(len(entries) - 1, 1), ("enemy", None))
        step_x = (lw - 220) / max(len(entries), 1)
        for ei, (ekind, p) in enumerate(entries):
            cx = int(110 + (ei + 0.5) * step_x)
            if ekind == "hero":
                draw_hero_silhouette(s3, cx, base_y + 18, CHAR_HEIGHT_DEFAULT_PX, False, True, pal["outlineHex"], pal["shadowHex"])
            elif ekind == "enemy":
                draw_hero_silhouette(s3, cx, base_y + 18, CHAR_HEIGHT_DEFAULT_PX, True, True, pal["outlineHex"], pal["shadowHex"])
            elif p is not None:
                if p.get("glowHex") and int(p.get("glowRadiusPx", 0)) > 0:
                    draw_additive_glow(s3, cx, base_y - 10, int(p["glowRadiusPx"]), p["glowHex"], 0.30)
                pim = Image.open(p["path"]).convert("RGBA")
                safe_composite(s3, pim, cx - int(p["anchorX"]), base_y - int(p["anchorY"]))
                role_tag = str(p.get("role") or "")
                lbl = f"{p['id']} [{role_tag}] ({p['targetHeightTiles']}t)"
                draw_lbl((max(8, cx - len(lbl) * 3), base_y + 22), lbl, (255, 252, 246, 255))

    # Bottom row: Two-state interactables (idle | depleted)
    if interactables:
        inter_y = int((rows_t - 1.5) * tile_size)
        inter_step = max(380, (lw - 180) // max(len(interactables), 1))
        for i, it in enumerate(interactables):
            bx = 190 + i * inter_step
            states = it.get("states") or {}
            if "idle" in states:
                if it.get("glowHex"):
                    draw_additive_glow(s3, bx, inter_y - 8, int(it.get("glowRadiusPx", 80)), it["glowHex"], 0.32)
                im_i = Image.open(states["idle"]["path"]).convert("RGBA")
                safe_composite(s3, im_i, bx - int(states["idle"]["anchorX"]), inter_y - int(states["idle"]["anchorY"]))
                draw_sparkle(s3, bx + 18, inter_y - int(im_i.height * 0.65), 11, "#D6F4FF" if "cyan" in str(it.get("vfxHint")) else "#FFF4C8")
                draw_lbl((max(8, bx - 48), inter_y + 20), f"{it['id']} [idle]", (255, 252, 246, 255))
            if "depleted" in states:
                im_d = Image.open(states["depleted"]["path"]).convert("RGBA")
                dx_dep = bx + 168
                safe_composite(s3, im_d, dx_dep - int(states["depleted"]["anchorX"]), inter_y - int(states["depleted"]["anchorY"]))
                draw_lbl((max(8, dx_dep - 30), inter_y + 20), "[depleted]", (235, 232, 245, 255))

    top_ov = Image.new("RGBA", (lw, 44), (0, 0, 0, 0))
    td = ImageDraw.Draw(top_ov)
    td.rectangle((10, 10, 920, 36), fill=(36, 32, 48, 195))
    td.text((18, 16), f"1:1 SCALE ({preset['id']}) · 64px=1m · {len(props)} Props · {len(interactables)} Interactables · Hero=176px · Outline={pr.get('outlineWidthPx', pal.get('outlineWidthPx', 0.0))}px", fill=(255, 252, 246, 255))
    s3.alpha_composite(top_ov, (0, 0))
    sheet_scale = qa_dir / "qa_03_scale_readability.png"
    s3.convert("RGB").save(sheet_scale)

    hard_pass = len(errors) == 0 and all(c["seamRmse"] <= (20.0 if c["role"] == "base" else 3.0) for c in checks)
    save_json(cfg["outMetricsPath"], {
        "presetId": preset["id"], "hardPass": hard_pass, "tileSize": tile_size,
        "terrainChecks": checks, "propChecks": prop_checks,
        "propCount": len(props), "interactableCount": len(interactables),
        "errors": errors, "warnings": warnings,
        "sheets": {"tiling3x3": sheet_tiling.as_posix(), "dualgridZoo": sheet_zoo.as_posix(), "scaleReadability": sheet_scale.as_posix()},
    })
    print(f"[qa_tileset] preset={preset['id']} hardPass={hard_pass} errors={len(errors)} warnings={len(warnings)}")


if __name__ == "__main__":
    main()
