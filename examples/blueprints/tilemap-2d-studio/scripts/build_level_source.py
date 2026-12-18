"""Build canonical level-ir.json from an AI/parametric LevelDraft or an existing .ldtk/.tmx file.

100% theme-agnostic: reads terrain names, interactable IDs, and levelDefaults from the active
Theme Pack / tileset-manifest (with legacy v1 terrain aliases preserved as generic synonyms).
"""
from __future__ import annotations

import argparse
import math
from pathlib import Path
import xml.etree.ElementTree as ET

from style_contract import (
    DEFAULT_LEVEL_HEIGHT,
    DEFAULT_LEVEL_WIDTH,
    DEFAULT_THEME_ID,
    MAX_LEVEL_DIM,
    ROAD_WIDTH_MIN_TILES,
    TILE_SIZE,
    load_json,
    load_theme,
    save_json,
)

TERRAIN_NAME_TO_INT = {
    "ground_base": 0, "base": 0, "grass": 0,
    "path": 1, "road": 1, "dirt_road": 1,
    "plaza": 2, "cobble": 2,
    "hazard": 3, "water": 3,
    "barrier_floor": 4, "barrier": 4, "cliff": 4,
}


def resolve_terrain_int(val: object, default: int, extra_map: dict[str, int] | None = None) -> int:
    if isinstance(val, int) and 0 <= val <= 4:
        return val
    key = str(val or "").strip().lower()
    if key.isdigit():
        iv = int(key)
        if 0 <= iv <= 4:
            return iv
    if extra_map and key in extra_map:
        return extra_map[key]
    return TERRAIN_NAME_TO_INT.get(key, default)


def _load_theme_context(cfg: dict) -> tuple[str, dict, dict[str, int]]:
    ts_manifest = {}
    mp = str(cfg.get("tilesetManifestPath") or "").strip()
    if mp and Path(mp).is_file():
        ts_manifest = load_json(mp)
    theme_ref = cfg.get("themeId") or ts_manifest.get("themeId") or ts_manifest.get("presetId") or cfg.get("biomeId") or DEFAULT_THEME_ID
    theme = load_theme(theme_ref)
    if ts_manifest:
        if ts_manifest.get("interactables"):
            theme["interactables"] = ts_manifest["interactables"]
        if ts_manifest.get("props"):
            theme["props"] = ts_manifest["props"]
        if ts_manifest.get("terrains"):
            theme["terrains"] = ts_manifest["terrains"]
        if ts_manifest.get("levelDefaults"):
            theme["levelDefaults"] = {**(theme.get("levelDefaults") or {}), **ts_manifest["levelDefaults"]}
        if ts_manifest.get("palette"):
            theme["palette"] = {**theme["palette"], **ts_manifest["palette"]}
    extra_map = {str(t["id"]).lower(): int(t.get("intValue", 0)) for t in (theme.get("terrains") or []) if "id" in t}
    return str(theme_ref), theme, extra_map


def default_parametric_draft(
    width: int = DEFAULT_LEVEL_WIDTH,
    height: int = DEFAULT_LEVEL_HEIGHT,
    theme: dict | None = None,
    biome_id: str = DEFAULT_THEME_ID,
) -> dict:
    """Parametric organic exploration-zone draft scaling cleanly from 36x24 mini rooms to 72x56+ / 128x128 zones."""
    w = max(20, int(width))
    h = max(16, int(height))
    th = theme or load_theme(biome_id)
    ld = th.get("levelDefaults") or {}
    pal = th.get("palette") or {}
    inter_defs = th.get("interactables") or []
    inter_ids = [str(it["id"]) for it in inter_defs if it.get("id")] or ["interact_node_a", "interact_node_b", "interact_node_c"]
    inter_by_id = {str(it["id"]): it for it in inter_defs if it.get("id")}

    def pick_inter(slot: int) -> tuple[str, int]:
        iid = inter_ids[slot % len(inter_ids)]
        resp = int((inter_by_id.get(iid) or {}).get("respawnSec", 150))
        return iid, resp

    plaza_hex = str(ld.get("plazaGlowHex") or pal.get("dustHex") or "#FFF4C8")
    exit_hex = str(ld.get("exitGlowHex") or pal.get("accentHex") or "#6FD4E8")
    scatter = float(ld.get("scatterDensity", 0.088))
    is_large = (w * h) >= (48 * 36)

    def fx(u: float) -> float:
        return round(max(2.0, min(w - 3.0, u * w)), 1)

    def fy(v: float) -> float:
        return round(max(2.0, min(h - 3.0, v * h)), 1)

    def ix(u: float) -> int:
        return max(2, min(w - 3, int(round(u * w))))

    def iy(v: float) -> int:
        return max(2, min(h - 3, int(round(v * h))))

    roads = [
        {"terrain": "path", "width": 4, "points": [
            [fx(0.06), fy(0.56)], [fx(0.24), fy(0.46)], [fx(0.46), fy(0.42)],
            [fx(0.68), fy(0.54)], [fx(0.84), fy(0.48)], [fx(0.94), fy(0.46)],
        ]},
        {"terrain": "path", "width": 3, "points": [
            [fx(0.45), fy(0.43)], [fx(0.50), fy(0.27)], [fx(0.58), fy(0.11)],
        ]},
    ]
    plazas = [
        {"terrain": "plaza", "cx": fx(0.45), "cy": fy(0.43), "rx": round(max(2.8, w * 0.055), 1), "ry": round(max(2.0, h * 0.048), 1)},
    ]
    ponds = [
        {"cx": fx(0.26), "cy": fy(0.22), "rx": round(max(2.8, w * 0.068), 1), "ry": round(max(1.8, h * 0.058), 1)},
        {"cx": fx(0.32), "cy": fy(0.25), "rx": round(max(2.0, w * 0.048), 1), "ry": round(max(1.4, h * 0.046), 1)},
        {"cx": fx(0.76), "cy": fy(0.77), "rx": round(max(3.2, w * 0.072), 1), "ry": round(max(2.0, h * 0.060), 1)},
        {"cx": fx(0.82), "cy": fy(0.80), "rx": round(max(2.2, w * 0.048), 1), "ry": round(max(1.5, h * 0.046), 1)},
    ]
    cliffs = [
        {"x": 0, "y": 0, "w": max(4, int(w * 0.14)), "h": max(3, int(h * 0.13))},
        {"x": max(1, int(w * 0.05)), "y": max(2, int(h * 0.10)), "w": max(3, int(w * 0.08)), "h": max(2, int(h * 0.07))},
        {"x": w - max(5, int(w * 0.15)), "y": 0, "w": max(5, int(w * 0.15)), "h": max(3, int(h * 0.14))},
        {"x": w - max(3, int(w * 0.10)), "y": max(2, int(h * 0.11)), "w": max(3, int(w * 0.09)), "h": max(2, int(h * 0.07))},
        {"x": int(w * 0.14), "y": h - max(4, int(h * 0.18)), "w": max(5, int(w * 0.16)), "h": max(3, int(h * 0.14))},
        {"x": int(w * 0.28), "y": h - max(3, int(h * 0.14)), "w": max(4, int(w * 0.12)), "h": max(2, int(h * 0.10))},
        {"x": int(w * 0.19), "y": h - max(5, int(h * 0.22)), "w": max(3, int(w * 0.09)), "h": max(2, int(h * 0.07))},
    ]
    entities = [
        {"id": "spawn_west", "type": "PlayerSpawn", "x": ix(0.08), "y": iy(0.56), "fields": {}},
        {"id": "exit_east", "type": "LevelExit", "x": ix(0.92), "y": iy(0.46), "fields": {"targetLevel": "next_area"}},
        {"id": "exit_north", "type": "LevelExit", "x": ix(0.58), "y": iy(0.11), "fields": {"targetLevel": "north_zone"}},
        {"id": "npc_guide_01", "type": "Npc", "x": ix(0.43), "y": iy(0.43), "fields": {"dialogId": "intro_01"}},
        {"id": "enemy_patrol_01", "type": "EnemySpawn", "x": ix(0.68), "y": iy(0.54), "fields": {"archetype": "patrol_a"}},
    ]

    inter_coords = [
        (0, 0.28, 0.54),
        (1, 0.58, 0.60),
        (2, 0.62, 0.28),
    ]
    if is_large:
        inter_coords += [
            (0, 0.18, 0.66), (0, 0.74, 0.42), (0, 0.61, 0.86),
            (1, 0.39, 0.72), (1, 0.86, 0.39), (1, 0.42, 0.20),
            (2, 0.19, 0.31), (2, 0.66, 0.72), (2, 0.86, 0.66),
        ]
    interactables = []
    for idx, (slot, u, v) in enumerate(inter_coords, 1):
        iid, resp = pick_inter(slot)
        interactables.append({
            "id": f"node_{idx:02d}",
            "interactableId": iid,
            "x": fx(u), "y": fy(v),
            "state": "idle",
            "lootTableId": f"loot_{iid}",
            "respawnSec": resp,
        })

    vfx_anchors = [
        {"id": "vfx_portal_east", "vfxId": "map_exit_glow", "x": fx(0.92), "y": fy(0.46), "scale": 1.45, "tintHex": exit_hex, "layer": "ground_overlay"},
        {"id": "vfx_plaza_main", "vfxId": "ambient_glow", "x": fx(0.45), "y": fy(0.43), "scale": 1.85, "tintHex": plaza_hex, "layer": "ground_overlay"},
    ]

    if is_large:
        roads.append({"terrain": "path", "width": 3, "points": [
            [fx(0.46), fy(0.44)], [fx(0.48), fy(0.64)], [fx(0.55), fy(0.79)], [fx(0.52), fy(0.91)],
        ]})
        roads.append({"terrain": "path", "width": 3, "points": [
            [fx(0.24), fy(0.46)], [fx(0.14), fy(0.36)], [fx(0.18), fy(0.24)],
        ]})
        plazas.append({"terrain": "plaza", "cx": fx(0.54), "cy": fy(0.78), "rx": round(w * 0.044, 1), "ry": round(h * 0.040, 1)})
        ponds.append({"cx": fx(0.77), "cy": fy(0.27), "rx": round(w * 0.052, 1), "ry": round(h * 0.044, 1)})
        ponds.append({"cx": fx(0.81), "cy": fy(0.30), "rx": round(w * 0.036, 1), "ry": round(h * 0.034, 1)})
        cliffs += [
            {"x": 0, "y": int(h * 0.68), "w": int(w * 0.09), "h": int(h * 0.14)},
            {"x": int(w * 0.04), "y": int(h * 0.78), "w": int(w * 0.07), "h": int(h * 0.09)},
            {"x": int(w * 0.36), "y": int(h * 0.04), "w": int(w * 0.09), "h": int(h * 0.10)},
            {"x": w - int(w * 0.10), "y": h - int(h * 0.14), "w": int(w * 0.10), "h": int(h * 0.14)},
            {"x": int(w * 0.62), "y": int(h * 0.34), "w": int(w * 0.07), "h": int(h * 0.08)},
        ]
        entities += [
            {"id": "exit_south", "type": "LevelExit", "x": ix(0.52), "y": iy(0.91), "fields": {"targetLevel": "south_zone"}},
            {"id": "npc_merchant_01", "type": "Npc", "x": ix(0.53), "y": iy(0.78), "fields": {"dialogId": "shop_01"}},
            {"id": "enemy_patrol_02", "type": "EnemySpawn", "x": ix(0.35), "y": iy(0.66), "fields": {"archetype": "patrol_b"}},
            {"id": "enemy_patrol_03", "type": "EnemySpawn", "x": ix(0.53), "y": iy(0.24), "fields": {"archetype": "patrol_c"}},
            {"id": "enemy_patrol_04", "type": "EnemySpawn", "x": ix(0.84), "y": iy(0.60), "fields": {"archetype": "patrol_d"}},
        ]
        vfx_anchors += [
            {"id": "vfx_portal_north", "vfxId": "map_exit_glow", "x": fx(0.58), "y": fy(0.11), "scale": 1.25, "tintHex": exit_hex, "layer": "ground_overlay"},
            {"id": "vfx_portal_south", "vfxId": "map_exit_glow", "x": fx(0.52), "y": fy(0.91), "scale": 1.25, "tintHex": exit_hex, "layer": "ground_overlay"},
            {"id": "vfx_plaza_south", "vfxId": "ambient_glow", "x": fx(0.54), "y": fy(0.78), "scale": 1.55, "tintHex": plaza_hex, "layer": "ground_overlay"},
        ]

    return {
        "width": w,
        "height": h,
        "theme": th.get("id", biome_id),
        "roads": roads,
        "plazas": plazas,
        "ponds": ponds,
        "cliffs": cliffs,
        "entities": entities,
        "interactables": interactables,
        "vfxAnchors": vfx_anchors,
        "propHints": [],
        "scatterDensity": scatter,
    }


def paint_disk(grid: list[list[int]], cx: float, cy: float, rx: float, ry: float, val: int) -> None:
    h, w = len(grid), len(grid[0])
    for y in range(max(0, int(math.floor(cy - ry))), min(h, int(math.ceil(cy + ry)) + 1)):
        for x in range(max(0, int(math.floor(cx - rx))), min(w, int(math.ceil(cx + rx)) + 1)):
            nx = (x + 0.5 - cx) / max(rx, 0.25)
            ny = (y + 0.5 - cy) / max(ry, 0.25)
            if nx * nx + ny * ny <= 1.0:
                grid[y][x] = val


def _sample_spline(pts: list[list[float]], samples_per_seg: int = 12) -> list[tuple[float, float]]:
    if len(pts) < 3:
        return [(float(p[0]), float(p[1])) for p in pts]
    ext = [pts[0], *pts, pts[-1]]
    out: list[tuple[float, float]] = []
    for i in range(1, len(ext) - 2):
        p0, p1, p2, p3 = ext[i - 1], ext[i], ext[i + 1], ext[i + 2]
        for s in range(samples_per_seg):
            t = s / samples_per_seg
            t2, t3 = t * t, t * t * t
            x = 0.5 * ((2 * p1[0]) + (-p0[0] + p2[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3)
            y = 0.5 * ((2 * p1[1]) + (-p0[1] + p2[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3)
            out.append((x, y))
    out.append((float(pts[-1][0]), float(pts[-1][1])))
    return out


def paint_polyline(grid: list[list[int]], pts: list[list[float]], width_tiles: int, val: int) -> None:
    """Axis-aligned square brush preserves exact 3-4 tile corridor width without narrow 1-tile stubs."""
    h, w = len(grid), len(grid[0])
    sampled = _sample_spline(pts, 14)
    half_lo = int(math.floor((width_tiles - 1) / 2))
    half_hi = width_tiles - 1 - half_lo
    for i in range(len(sampled) - 1):
        x0, y0 = sampled[i]
        x1, y1 = sampled[i + 1]
        steps = max(2, int(math.hypot(x1 - x0, y1 - y0) * 3))
        for s in range(steps + 1):
            t = s / steps
            ix, iy = int(round(x0 + (x1 - x0) * t)), int(round(y0 + (y1 - y0) * t))
            for yy in range(max(0, iy - half_lo), min(h, iy + half_hi + 1)):
                for xx in range(max(0, ix - half_lo), min(w, ix + half_hi + 1)):
                    grid[yy][xx] = val


def rasterize_draft(draft: dict, level_id: str, biome_id: str, extra_map: dict[str, int] | None = None) -> dict:
    w = max(12, min(MAX_LEVEL_DIM, int(draft.get("width", DEFAULT_LEVEL_WIDTH))))
    h = max(12, min(MAX_LEVEL_DIM, int(draft.get("height", DEFAULT_LEVEL_HEIGHT))))

    if isinstance(draft.get("intGrid"), list) and len(draft["intGrid"]) == h and len(draft["intGrid"][0]) == w:
        grid = [[int(v) for v in row] for row in draft["intGrid"]]
    else:
        grid = [[0 for _ in range(w)] for _ in range(h)]
        for c in (draft.get("cliffs") or draft.get("barriers") or []):
            x0, y0 = int(c.get("x", 0)), int(c.get("y", 0))
            cw, ch = int(c.get("w", 3)), int(c.get("h", 3))
            for yy in range(max(0, y0), min(h, y0 + ch)):
                for xx in range(max(0, x0), min(w, x0 + cw)):
                    grid[yy][xx] = 4
        for p in (draft.get("ponds") or draft.get("hazards") or []):
            paint_disk(grid, float(p.get("cx", w / 2)), float(p.get("cy", h / 2)), float(p.get("rx", 3)), float(p.get("ry", 2)), 3)
        for rd in (draft.get("roads") or draft.get("paths") or []):
            rw = max(ROAD_WIDTH_MIN_TILES, int(rd.get("width", 3)))
            val = resolve_terrain_int(rd.get("terrain", "path"), 1, extra_map)
            paint_polyline(grid, rd.get("points") or [], rw, val)
        for pl in (draft.get("plazas") or []):
            val = resolve_terrain_int(pl.get("terrain", "plaza"), 2, extra_map)
            paint_disk(grid, float(pl.get("cx", w / 2)), float(pl.get("cy", h / 2)), float(pl.get("rx", 4)), float(pl.get("ry", 3)), val)

    return {
        "schemaVersion": "2.0.0",
        "levelId": level_id,
        "biomeId": biome_id,
        "tileSize": TILE_SIZE,
        "width": w,
        "height": h,
        "theme": draft.get("theme", biome_id),
        "intGrid": grid,
        "entities": draft.get("entities") or [],
        "interactables": draft.get("interactables") or [],
        "vfxAnchors": draft.get("vfxAnchors") or [],
        "propHints": draft.get("propHints") or [],
        "scatterDensity": float(draft.get("scatterDensity", 0.088)),
        "sourceKind": "ai_draft",
    }


def parse_ldtk(path: Path, level_id: str, biome_id: str, fallback_prop: str, fallback_inter: str) -> dict:
    doc = load_json(path)
    lvl = (doc.get("levels") or [{}])[0]
    layers = lvl.get("layerInstances") or []
    ig_layer = next((l for l in layers if l.get("__type") == "IntGrid"), None)
    if not ig_layer:
        raise ValueError(f"LDtk file has no IntGrid layer: {path}")
    w, h = int(ig_layer["__cWid"]), int(ig_layer["__cHei"])
    flat = ig_layer.get("intGridCsv") or [0] * (w * h)
    grid = [[int(flat[y * w + x]) for x in range(w)] for y in range(h)]

    entities, prop_hints, interactables, vfx_anchors = [], [], [], []
    for l in layers:
        if l.get("__type") != "Entities":
            continue
        for i, e in enumerate(l.get("entityInstances") or []):
            ident = e.get("__identifier", "Entity")
            px = e.get("px") or [0, 0]
            tx, ty = px[0] / TILE_SIZE, px[1] / TILE_SIZE
            fields = {fi.get("__identifier"): fi.get("__value") for fi in (e.get("fieldInstances") or [])}
            if ident == "Prop":
                prop_hints.append({"propId": str(fields.get("propId") or fallback_prop), "x": tx, "y": ty, "scale": float(fields.get("scale") or 1.0), "flipX": bool(fields.get("flipX", False))})
            elif ident == "Interactable":
                interactables.append({"id": str(fields.get("id") or f"int_{i}"), "interactableId": str(fields.get("interactableId") or fallback_inter), "x": tx, "y": ty, "state": str(fields.get("state", "idle")), "lootTableId": str(fields.get("lootTableId", "")), "respawnSec": int(fields.get("respawnSec") or 150)})
            elif ident == "VfxAnchor":
                vfx_anchors.append({"id": str(fields.get("id") or f"vfx_{i}"), "vfxId": str(fields.get("vfxId", "ambient_glow")), "x": tx, "y": ty, "scale": float(fields.get("scale") or 1.0), "tintHex": str(fields.get("tintHex", "#FFFFFF")), "layer": str(fields.get("layer", "ground_overlay"))})
            else:
                entities.append({"id": str(fields.get("id") or f"{ident.lower()}_{i}"), "type": ident, "x": int(tx), "y": int(ty), "fields": fields})

    return {
        "schemaVersion": "2.0.0",
        "levelId": level_id,
        "biomeId": biome_id,
        "tileSize": TILE_SIZE,
        "width": w,
        "height": h,
        "intGrid": grid,
        "entities": entities,
        "interactables": interactables,
        "vfxAnchors": vfx_anchors,
        "propHints": prop_hints,
        "scatterDensity": 0.0,
        "sourceKind": "ldtk",
        "sourcePath": path.as_posix(),
    }


def parse_tmx(path: Path, level_id: str, biome_id: str, fallback_prop: str, fallback_inter: str) -> dict:
    tree = ET.parse(path)
    root = tree.getroot()
    w, h = int(root.attrib["width"]), int(root.attrib["height"])
    layer = next((el for el in root.findall("layer") if el.attrib.get("name", "").lower() in ("intgrid", "logic")), root.find("layer"))
    grid = [[0 for _ in range(w)] for _ in range(h)]
    if layer is not None:
        data_el = layer.find("data")
        if data_el is not None and data_el.attrib.get("encoding") == "csv":
            vals = [int(v.strip()) for v in (data_el.text or "").replace("\n", ",").split(",") if v.strip()]
            for y in range(h):
                for x in range(w):
                    idx = y * w + x
                    if idx < len(vals):
                        grid[y][x] = max(0, vals[idx] - 1) if vals[idx] > 0 else 0
    entities, prop_hints, interactables, vfx_anchors = [], [], [], []
    for og in root.findall("objectgroup"):
        name = og.attrib.get("name", "").lower()
        if name == "collisions":
            continue
        for i, obj in enumerate(og.findall("object")):
            tx = float(obj.attrib.get("x", "0")) / TILE_SIZE
            ty = float(obj.attrib.get("y", "0")) / TILE_SIZE
            otype = obj.attrib.get("type") or obj.attrib.get("name") or "Entity"
            props = {p.attrib["name"]: p.attrib.get("value", "") for p in obj.findall("./properties/property")}
            if name == "props":
                prop_hints.append({"propId": props.get("propId") or otype or fallback_prop, "x": tx, "y": ty, "scale": float(props.get("scale") or 1.0), "flipX": str(props.get("flipX", "false")).lower() == "true"})
            elif name == "interactables":
                interactables.append({"id": obj.attrib.get("name") or f"int_{i}", "interactableId": props.get("interactableId") or fallback_inter, "x": tx, "y": ty, "state": props.get("state", "idle"), "lootTableId": props.get("lootTableId", ""), "respawnSec": int(float(props.get("respawnSec") or 150))})
            elif name == "vfxanchors":
                vfx_anchors.append({"id": obj.attrib.get("name") or f"vfx_{i}", "vfxId": props.get("vfxId", "ambient_glow"), "x": tx, "y": ty, "scale": float(props.get("scale") or 1.0), "tintHex": props.get("tintHex", "#FFFFFF"), "layer": props.get("layer", "ground_overlay")})
            else:
                entities.append({"id": obj.attrib.get("name") or f"ent_{i}", "type": otype, "x": int(tx), "y": int(ty), "fields": props})
    return {
        "schemaVersion": "2.0.0",
        "levelId": level_id,
        "biomeId": biome_id,
        "tileSize": TILE_SIZE,
        "width": w,
        "height": h,
        "intGrid": grid,
        "entities": entities,
        "interactables": interactables,
        "vfxAnchors": vfx_anchors,
        "propHints": prop_hints,
        "scatterDensity": 0.0,
        "sourceKind": "tmx",
        "sourcePath": path.as_posix(),
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    mode = str(cfg.get("sourceMode", "ai_draft")).lower()
    level_id = str(cfg.get("levelId", "zone_01"))
    biome_id = str(cfg.get("biomeId", DEFAULT_THEME_ID))
    _, theme, extra_map = _load_theme_context(cfg)
    fallback_prop = str((theme.get("props") or [{}])[0].get("id") or "edge_accent_0")
    fallback_inter = str((theme.get("interactables") or [{}])[0].get("id") or "interact_node_a")

    if mode == "external_file" and cfg.get("sourceMapPath"):
        sp = Path(cfg["sourceMapPath"])
        if not sp.is_file():
            raise FileNotFoundError(f"Source map file not found: {sp}")
        if sp.suffix.lower() == ".ldtk":
            ir = parse_ldtk(sp, level_id, biome_id, fallback_prop, fallback_inter)
        elif sp.suffix.lower() == ".tmx":
            ir = parse_tmx(sp, level_id, biome_id, fallback_prop, fallback_inter)
        else:
            raise ValueError(f"Unsupported map extension (expected .ldtk or .tmx): {sp}")
    else:
        draft = cfg.get("draft")
        if not isinstance(draft, dict) or not draft or mode == "parametric_draft":
            draft = default_parametric_draft(int(cfg.get("width", DEFAULT_LEVEL_WIDTH)), int(cfg.get("height", DEFAULT_LEVEL_HEIGHT)), theme, biome_id)
        ir = rasterize_draft(draft, level_id, biome_id, extra_map)

    save_json(cfg["outIrPath"], ir)
    print(f"[level_source] mode={mode} theme={theme.get('id')} size={ir['width']}x{ir['height']} entities={len(ir['entities'])} interactables={len(ir['interactables'])} -> {cfg['outIrPath']}")


if __name__ == "__main__":
    main()
