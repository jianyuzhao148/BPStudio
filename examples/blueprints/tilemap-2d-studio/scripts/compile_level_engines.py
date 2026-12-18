"""Compile canonical level-ir.json + tileset-manifest.json into Dual-Grid layers, 100% role-driven
prop placement (7 abstract roles, zero species names), multiply-blended cluster beds & ground stains,
interactables, VFX anchors, merged collisions, and LDtk/Tiled/Godot4/Unity exports.
"""
from __future__ import annotations

import argparse
import hashlib
import math
import shutil
from pathlib import Path
from xml.dom import minidom
from xml.etree.ElementTree import Element, SubElement, tostring

from style_contract import (
    DUAL_GRID_OFFSET_PX,
    TILE_SIZE,
    load_json,
    load_theme,
    normalize_prop_role,
    save_json,
)


def pretty_xml(elem: Element) -> str:
    return minidom.parseString(tostring(elem, encoding="utf-8")).toprettyxml(indent="  ", encoding="utf-8").decode("utf-8")


def compute_dualgrid_masks(grid: list[list[int]], match_vals: set[int]) -> list[list[int]]:
    h, w = len(grid), len(grid[0])
    out = [[0 for _ in range(w + 1)] for _ in range(h + 1)]
    for dy in range(h + 1):
        for dx in range(w + 1):
            def s(x: int, y: int) -> int:
                return 1 if (0 <= x < w and 0 <= y < h and grid[y][x] in match_vals) else 0
            out[dy][dx] = (s(dx - 1, dy - 1) << 0) | (s(dx, dy - 1) << 1) | (s(dx - 1, dy) << 2) | (s(dx, dy) << 3)
    return out


def merge_collision_rects(grid: list[list[int]], blocked_vals: set[int]) -> list[dict[str, int]]:
    h, w = len(grid), len(grid[0])
    used = [[False] * w for _ in range(h)]
    rects = []
    for y in range(h):
        for x in range(w):
            if used[y][x] or grid[y][x] not in blocked_vals:
                continue
            rw = 1
            while x + rw < w and not used[y][x + rw] and grid[y][x + rw] in blocked_vals:
                rw += 1
            rh = 1
            while y + rh < h and all(not used[y + rh][x + dx] and grid[y + rh][x + dx] in blocked_vals for dx in range(rw)):
                rh += 1
            for yy in range(y, y + rh):
                for xx in range(x, x + rw):
                    used[yy][xx] = True
            rects.append({"x": x * TILE_SIZE, "y": y * TILE_SIZE, "w": rw * TILE_SIZE, "h": rh * TILE_SIZE, "tx": x, "ty": y, "tw": rw, "th": rh})
    return rects


def place_props_by_role(
    ir: dict,
    props_meta: list[dict],
    interactables: list[dict],
    level_defaults: dict,
) -> list[dict]:
    """100% theme-agnostic placement strictly using the 7 abstract ecological roles:
    barrier, skirt, landmark, hero_cluster, filler_cluster, accent, edge_accent.
    """
    grid = ir["intGrid"]
    h, w = len(grid), len(grid[0])
    by_id = {p["id"]: p for p in props_meta}
    if not by_id:
        return []

    roles: dict[str, list[dict]] = {
        "barrier": [], "skirt": [], "landmark": [],
        "hero_cluster": [], "filler_cluster": [], "accent": [], "edge_accent": [],
    }
    by_group: dict[tuple[str, str], list[dict]] = {}
    for p in props_meta:
        r = normalize_prop_role(p)
        roles[r].append(p)
        vg = str(p.get("variantGroup") or p["id"])
        by_group.setdefault((r, vg), []).append(p)

    placed: list[dict] = []
    for i, hint in enumerate(ir.get("propHints") or []):
        pid = str(hint.get("propId") or "")
        if pid not in by_id:
            continue
        tx, ty = round(float(hint["x"]), 2), round(float(hint["y"]), 2)
        role = normalize_prop_role(by_id[pid])
        placed.append({
            "uid": f"prop_hint_{i}", "propId": pid, "role": role,
            "tx": tx, "ty": ty, "px": int(tx * TILE_SIZE), "py": int(ty * TILE_SIZE),
            "scale": round(float(hint.get("scale", 1.0)), 3),
            "flipX": bool(hint.get("flipX", False)), "hint": True,
        })

    seed_bytes = hashlib.sha256(f"{ir.get('levelId','lvl')}:{ir.get('biomeId','b')}".encode()).digest()
    seed_int = int.from_bytes(seed_bytes[:4], "little")

    def hhash(x: int, y: int, salt: int = 0) -> int:
        return ((x * 73856093) ^ (y * 19349663) ^ ((salt + 17) * 83492791) ^ seed_int) & 0xFFFF

    def hfloat(x: int, y: int, salt: int, lo: float, hi: float) -> float:
        return lo + (hhash(x, y, salt) / 65535.0) * (hi - lo)

    def in_bounds(tx: float, ty: float, margin: float = 0.6) -> bool:
        return margin <= tx <= w - margin and margin <= ty <= h - margin

    def near_val(x: int, y: int, vals: set[int], rad: int = 1) -> bool:
        for dy in range(-rad, rad + 1):
            for dx in range(-rad, rad + 1):
                nx, ny = x + dx, y + dy
                if 0 <= nx < w and 0 <= ny < h and grid[ny][nx] in vals:
                    return True
        return False

    def pick_weighted(pool: list[dict], x: int, y: int, salt: int, near_hazard: bool = False) -> dict:
        if not pool:
            raise ValueError("empty pool")
        if len(pool) == 1:
            return pool[0]
        weights = [max(0.05, float(p.get("weight", 1.0))) * (3.0 if (near_hazard and bool(p.get("preferNearHazard"))) else 1.0) for p in pool]
        total = sum(weights)
        r = (hhash(x, y, salt) / 65535.0) * total
        acc = 0.0
        for p, wt in zip(pool, weights):
            acc += wt
            if r <= acc:
                return p
        return pool[-1]

    ent_keepout = [(float(e["x"]) + 0.5, float(e["y"]) + 0.5) for e in (ir.get("entities") or [])]
    int_keepout = [(float(it.get("tx", it.get("x", 0.0))), float(it.get("ty", it.get("y", 0.0)))) for it in interactables]

    # 1) BARRIER: staggered south-to-north on intValue == 4 (multi-variant)
    barrier_pool = roles["barrier"]
    barriers: list[tuple[float, float, float]] = []
    if barrier_pool:
        bidx = 0
        for y in range(h - 1, -1, -1):
            for x in range(w):
                if grid[y][x] != 4:
                    continue
                is_south_edge = (y + 1 >= h) or (grid[y + 1][x] != 4)
                stagger = 0.42 if (x & 1) else -0.18
                tx = x + 0.5 + hfloat(x, y, 1, -0.38, 0.38)
                ty = y + (0.94 if is_south_edge else 0.72) + stagger * 0.40 + hfloat(x, y, 2, -0.20, 0.20)
                if any(math.hypot(tx - bx, (ty - by) * 1.18) < 2.28 for bx, by, _ in barriers):
                    continue
                chosen = pick_weighted(barrier_pool, x, y, 5, False)
                sc = round(hfloat(x, y, 3, 0.84, 1.26) * (1.06 if is_south_edge else 0.94), 3)
                fx = bool(hhash(x, y, 4) & 1)
                barriers.append((tx, ty, sc))
                placed.append({
                    "uid": f"barrier_{bidx}", "propId": chosen["id"], "role": "barrier",
                    "tx": round(tx, 2), "ty": round(ty, 2), "px": int(tx * TILE_SIZE), "py": int(ty * TILE_SIZE),
                    "scale": sc, "flipX": fx, "hint": False, "isBarrier": True, "isCliff": True,
                })
                bidx += 1

    # 2) SKIRT: front-facing framing strictly at ty > barrier.ty so Y-sort tucks bases naturally behind skirts
    primary_skirt = roles["skirt"] or roles["filler_cluster"]
    secondary_skirt = roles["filler_cluster"] + roles["edge_accent"]
    hero_skirt = roles["hero_cluster"]
    if (primary_skirt or secondary_skirt) and barriers:
        def pick_skirt(ix: int, iy: int, salt: int) -> dict:
            r = hhash(ix, iy, salt) % 100
            if primary_skirt and r < 66:
                return primary_skirt[hhash(ix, iy, salt + 1) % len(primary_skirt)]
            if hero_skirt and r < 80:
                return hero_skirt[hhash(ix, iy, salt + 1) % len(hero_skirt)]
            if secondary_skirt:
                return secondary_skirt[hhash(ix, iy, salt + 1) % len(secondary_skirt)]
            return primary_skirt[hhash(ix, iy, salt + 1) % len(primary_skirt)]

        sidx = 0
        skirts: list[tuple[float, float]] = []
        front_arcs = [(-1.25, 0.14), (-0.64, 0.28), (0.04, 0.34), (0.66, 0.26), (1.24, 0.12)]
        for bi, (bx, by, bsc) in enumerate(barriers):
            for ai, (ox, oy) in enumerate(front_arcs):
                if (hhash(bi, ai, 10) % 10) < 2:
                    continue
                tx = bx + (ox + hfloat(bi, ai, 11, -0.22, 0.22)) * bsc
                ty = by + (oy + hfloat(bi, ai, 12, -0.02, 0.18)) * bsc
                if not in_bounds(tx, ty, 0.4):
                    continue
                if grid[int(ty)][int(tx)] in (1, 2, 3):
                    continue
                if any(math.hypot(tx - sx, ty - sy) < 0.58 for sx, sy in skirts):
                    continue
                chosen = pick_skirt(bi, ai, 13)
                sc = round(hfloat(bi, ai, 15, 0.68, 1.06) * (0.94 if abs(ox) > 0.9 else 1.05), 3)
                skirts.append((tx, ty))
                placed.append({
                    "uid": f"skirt_{sidx}", "propId": chosen["id"], "role": normalize_prop_role(chosen),
                    "tx": round(tx, 2), "ty": round(ty, 2), "px": int(tx * TILE_SIZE), "py": int(ty * TILE_SIZE),
                    "scale": sc, "flipX": bool(hhash(bi, ai, 16) & 1), "hint": False, "isSkirt": True,
                })
                sidx += 1
        # Crevice framing along barrier perimeter cells
        for y in range(h):
            for x in range(w):
                if grid[y][x] != 4:
                    continue
                near_edge = any(not (0 <= x + dx < w and 0 <= y + dy < h and grid[y + dy][x + dx] == 4) for dx, dy in ((0, 1), (-1, 0), (1, 0), (0, -1)))
                if not near_edge or (hhash(x, y, 17) % 3) != 0:
                    continue
                tx = x + hfloat(x, y, 18, 0.10, 0.90)
                ty = y + hfloat(x, y, 19, 0.36, 1.12)
                if not in_bounds(tx, ty, 0.4) or grid[int(ty)][int(tx)] in (1, 2, 3):
                    continue
                if any(math.hypot(tx - sx, ty - sy) < 0.60 for sx, sy in skirts):
                    continue
                chosen = pick_skirt(x, y, 20)
                skirts.append((tx, ty))
                placed.append({
                    "uid": f"skirt_{sidx}", "propId": chosen["id"], "role": normalize_prop_role(chosen),
                    "tx": round(tx, 2), "ty": round(ty, 2), "px": int(tx * TILE_SIZE), "py": int(ty * TILE_SIZE),
                    "scale": round(hfloat(x, y, 21, 0.62, 0.94), 3), "flipX": bool(hhash(x, y, 22) & 1),
                    "hint": False, "isSkirt": True,
                })
                sidx += 1

    raw_density = float(ir.get("scatterDensity", level_defaults.get("scatterDensity", 0.088)))
    if ir.get("sourceKind") == "ai_draft" and raw_density > 0.0:
        raw_density = max(raw_density, 0.068)
    density = max(0.0, min(0.22, raw_density))

    # 3) LANDMARK: rare high-impact storytelling anchors cycling across all variants
    landmark_pool = roles["landmark"]
    landmarks: list[tuple[float, float]] = []
    if landmark_pool and density > 0:
        lm_target = max(2, int((w * h) / 620))
        lm_spacing = float(level_defaults.get("landmarkSpacing", 12.8))
        candidates: list[tuple[int, int, int]] = []
        for y in range(2, h - 2):
            for x in range(2, w - 2):
                if grid[y][x] != 0:
                    continue
                if near_val(x, y, {1, 2, 3, 4}, rad=1):
                    continue
                tx, ty = x + 0.5, y + 0.5
                if any(math.hypot(tx - kx, ty - ky) < 3.4 for kx, ky in ent_keepout):
                    continue
                if any(math.hypot(tx - kx, ty - ky) < 2.9 for kx, ky in int_keepout):
                    continue
                if any(math.hypot(tx - bx, ty - by) < 2.8 for bx, by, _ in barriers):
                    continue
                # Prefer scenic spots visible 2-4 tiles from path/plaza/barrier
                scenic = 0 if near_val(x, y, {1, 2, 4}, rad=3) else 1
                candidates.append((scenic, hhash(x, y, 71), y * w + x))
        candidates.sort()
        lidx = 0
        for _, _, flat_i in candidates:
            if lidx >= lm_target:
                break
            y, x = divmod(flat_i, w)
            tx, ty = x + 0.5, y + 0.5
            if any(math.hypot(tx - lx, ty - ly) < lm_spacing for lx, ly in landmarks):
                continue
            chosen = landmark_pool[lidx % len(landmark_pool)]
            landmarks.append((tx, ty))
            placed.append({
                "uid": f"landmark_{lidx}", "propId": chosen["id"], "role": "landmark",
                "tx": round(tx, 2), "ty": round(ty, 2), "px": int(tx * TILE_SIZE), "py": int(ty * TILE_SIZE),
                "scale": round(hfloat(x, y, 72, 0.94, 1.08), 3), "flipX": bool(hhash(x, y, 73) & 1),
                "hint": False, "isLandmark": True, "clusterRoot": True,
            })
            lidx += 1

    # 4) HERO_CLUSTER, 5) FILLER_CLUSTER, 6) ACCENT (mixing variants within each variantGroup!)
    hero_pool = roles["hero_cluster"]
    filler_pool = roles["filler_cluster"]
    accent_pool = roles["accent"]
    edge_pool = roles["edge_accent"]
    hero_spacing = float(level_defaults.get("heroSpacing", 3.2))
    centers: list[tuple[float, float]] = list(landmarks)
    hero_centers: list[tuple[float, float]] = []

    if (hero_pool or filler_pool or accent_pool) and density > 0:
        pidx = 0
        for y in range(1, h - 1):
            for x in range(1, w - 1):
                if grid[y][x] != 0:
                    continue
                if (hhash(x, y, 20) / 65535.0) >= density:
                    continue
                tx, ty = x + 0.5, y + 0.5
                if any(math.hypot(tx - kx, ty - ky) < 2.6 for kx, ky in ent_keepout):
                    continue
                if any(math.hypot(tx - kx, ty - ky) < 1.9 for kx, ky in int_keepout):
                    continue
                if any(math.hypot(tx - lx, ty - ly) < 2.7 for lx, ly in landmarks):
                    continue
                if any(math.hypot(tx - cx, ty - cy) < 2.7 for cx, cy in centers):
                    continue

                near_road_card = any(grid[y + dy][x + dx] in (1, 2) for dx, dy in ((0, 1), (0, -1), (1, 0), (-1, 0)))
                near_hazard = near_val(x, y, {3}, rad=2)
                roll = hhash(x, y, 21) % 100

                # Choose abstract role for this pocket
                chosen_role = ""
                if near_hazard and filler_pool and any(p.get("preferNearHazard") for p in filler_pool) and roll < 56:
                    chosen_role = "filler_cluster"
                elif hero_pool and not near_road_card and roll < 38 and not any(math.hypot(tx - hx, ty - hy) < hero_spacing for hx, hy in hero_centers):
                    chosen_role = "hero_cluster"
                elif filler_pool and roll < 78:
                    chosen_role = "filler_cluster"
                elif accent_pool:
                    chosen_role = "accent"
                elif filler_pool:
                    chosen_role = "filler_cluster"
                elif hero_pool and not near_road_card:
                    chosen_role = "hero_cluster"
                else:
                    continue

                members: list[tuple[dict, float, float, float]] = []
                if chosen_role == "hero_cluster":
                    seed_p = pick_weighted(hero_pool, x, y, 23, near_hazard)
                    vg = str(seed_p.get("variantGroup") or seed_p["id"])
                    variants = by_group.get(("hero_cluster", vg)) or [seed_p]
                    is_big = (hhash(x, y, 22) % 10) < 3
                    count = (5 + (hhash(x, y, 24) % 2)) if is_big else (2 + (hhash(x, y, 24) % 2))
                    offsets = [
                        (0.0, -0.18, 1.08), (-0.82, 0.04, 0.94), (0.84, 0.06, 0.92),
                        (-0.34, 0.42, 0.84), (0.44, 0.40, 0.82), (0.06, -0.56, 0.86),
                    ]
                    base_vi = hhash(x, y, 26) % len(variants)
                    for ci in range(min(count, len(offsets))):
                        vp = variants[(base_vi + ci) % len(variants)]
                        ox, oy, bsc = offsets[ci]
                        members.append((vp, ox, oy, bsc))
                    # Optional 1 soft skirt/filler tuck in front of big hero clusters
                    if is_big and filler_pool and (hhash(x, y, 29) & 1):
                        members.append((filler_pool[hhash(x, y, 30) % len(filler_pool)], -0.04, 0.56, 0.82))
                    hero_centers.append((tx, ty))
                elif chosen_role == "filler_cluster":
                    seed_p = pick_weighted(filler_pool, x, y, 23, near_hazard)
                    vg = str(seed_p.get("variantGroup") or seed_p["id"])
                    variants = by_group.get(("filler_cluster", vg)) or [seed_p]
                    count = 2 + (hhash(x, y, 24) % 3)
                    offsets = [(0.0, -0.08, 1.04), (0.64, 0.16, 0.88), (-0.60, 0.20, 0.84), (0.18, 0.42, 0.74)]
                    base_vi = hhash(x, y, 26) % len(variants)
                    for ci in range(min(count, len(offsets))):
                        vp = variants[(base_vi + ci) % len(variants)]
                        ox, oy, bsc = offsets[ci]
                        members.append((vp, ox, oy, bsc))
                else:  # accent
                    seed_p = pick_weighted(accent_pool, x, y, 23, near_hazard)
                    members.append((seed_p, 0.0, 0.0, 1.0))
                    if edge_pool:
                        members.append((edge_pool[hhash(x, y, 25) % len(edge_pool)], 0.84, 0.26, 0.86))
                        if (hhash(x, y, 26) & 1) == 0:
                            members.append((edge_pool[hhash(x, y, 27) % len(edge_pool)], -0.78, 0.30, 0.78))

                centers.append((tx, ty))
                for ci, (mp, ox, oy, base_sc) in enumerate(members):
                    cx = tx + ox + hfloat(x, y, 31 + ci, -0.14, 0.14)
                    cy = ty + oy + hfloat(x, y, 41 + ci, -0.10, 0.10)
                    ix, iy = int(cx), int(cy)
                    if not (0 <= ix < w and 0 <= iy < h and grid[iy][ix] == 0):
                        continue
                    sc = round(base_sc * hfloat(x, y, 51 + ci, 0.88, 1.12), 3)
                    placed.append({
                        "uid": f"prop_{pidx}", "propId": mp["id"], "role": normalize_prop_role(mp),
                        "tx": round(cx, 2), "ty": round(cy, 2), "px": int(cx * TILE_SIZE), "py": int(cy * TILE_SIZE),
                        "scale": sc, "flipX": bool(hhash(x, y, 61 + ci) & 1),
                        "hint": False, "clusterRoot": ci == 0,
                    })
                    pidx += 1

    # 7) EDGE_ACCENT: tiny ground micro-details along edges, open ground, landmarks & interactables
    if edge_pool and density > 0:
        edge_prob = float(level_defaults.get("edgeAccentProb", 0.20))
        micros: list[tuple[float, float]] = []
        midx = 0
        for y in range(1, h - 1):
            for x in range(1, w - 1):
                if grid[y][x] != 0:
                    continue
                on_edge = near_val(x, y, {1, 2, 3}, rad=1)
                prob = edge_prob if on_edge else 0.06
                if (hhash(x, y, 80) / 65535.0) >= prob:
                    continue
                tx = x + hfloat(x, y, 81, 0.18, 0.82)
                ty = y + hfloat(x, y, 82, 0.18, 0.82)
                if any(math.hypot(tx - kx, ty - ky) < 1.35 for kx, ky in ent_keepout + int_keepout):
                    continue
                if any(math.hypot(tx - cx, ty - cy) < 1.2 for cx, cy in centers):
                    continue
                if any(math.hypot(tx - mx, ty - my) < (1.3 if on_edge else 1.95) for mx, my in micros):
                    continue
                dp = edge_pool[hhash(x, y, 83) % len(edge_pool)]
                micros.append((tx, ty))
                placed.append({
                    "uid": f"micro_{midx}", "propId": dp["id"], "role": "edge_accent",
                    "tx": round(tx, 2), "ty": round(ty, 2), "px": int(tx * TILE_SIZE), "py": int(ty * TILE_SIZE),
                    "scale": round(hfloat(x, y, 84, 0.72, 1.08), 3), "flipX": bool(hhash(x, y, 85) & 1),
                    "hint": False, "isMicro": True,
                })
                midx += 1

        # Flanking micro-details around every landmark & interactable
        flank_targets = [("lm", lx, ly) for lx, ly in landmarks] + [("int", kx, ky) for kx, ky in int_keepout]
        fidx = 0
        for tag, kx, ky in flank_targets:
            n_flank = 2 if tag == "lm" else 1
            for k in range(n_flank):
                ang = hfloat(fidx, k, 90, 0.0, math.tau)
                dist = hfloat(fidx, k, 91, 0.95 if tag == "lm" else 0.85, 1.55 if tag == "lm" else 1.30)
                tx, ty = kx + math.cos(ang) * dist, ky + math.sin(ang) * dist * 0.72
                if in_bounds(tx, ty) and grid[int(ty)][int(tx)] in (0, 1):
                    dp = edge_pool[hhash(fidx, k, 92) % len(edge_pool)]
                    placed.append({
                        "uid": f"flank_{fidx}", "propId": dp["id"], "role": "edge_accent",
                        "tx": round(tx, 2), "ty": round(ty, 2), "px": int(tx * TILE_SIZE), "py": int(ty * TILE_SIZE),
                        "scale": round(hfloat(fidx, k, 93, 0.72, 0.98), 3), "flipX": bool(fidx & 1),
                        "hint": False, "isMicro": True,
                    })
                    fidx += 1

    placed.sort(key=lambda p: (p["py"], p["px"]))
    return placed


def place_ground_decals(ir: dict, props: list[dict], interactables: list[dict]) -> list[dict]:
    """Emit multiply-blended `fx_cluster_bed` decals under landmarks/clusters/accents/interactables
    (key anti-sticker grounding glue) plus subtle free-floating `fx_ground_stain` floor puddles.
    """
    w, h = ir["width"], ir["height"]
    grid = ir["intGrid"]
    area_scale = max(1.0, (w * h) / (36.0 * 24.0))
    seed_int = int.from_bytes(hashlib.sha256(f"decal:{ir.get('levelId','lvl')}".encode()).digest()[:4], "little")

    def rf(i: int, lo: float, hi: float) -> float:
        hv = ((i * 2654435761) ^ seed_int) & 0xFFFF
        return lo + (hv / 65535.0) * (hi - lo)

    decals: list[dict] = []
    # 1) Recessed cluster beds beneath landmarks & cluster roots
    for i, p in enumerate(p for p in props if p.get("clusterRoot") or p.get("isLandmark")):
        role = str(p.get("role") or "")
        if role == "landmark":
            sc, al = rf(i + 1, 1.55, 2.05), rf(i + 20, 0.50, 0.64)
        elif role == "hero_cluster":
            sc, al = rf(i + 1, 1.25, 1.82), rf(i + 20, 0.44, 0.58)
        elif role == "accent":
            sc, al = rf(i + 1, 0.88, 1.24), rf(i + 20, 0.38, 0.52)
        else:
            sc, al = rf(i + 1, 0.84, 1.24), rf(i + 20, 0.34, 0.46)
        decals.append({
            "id": f"bed_p_{i}", "decalId": "fx_cluster_bed", "blend": "multiply",
            "px": p["px"], "py": p["py"] + 6,
            "scale": round(sc, 2), "alpha": round(al, 2), "flipX": bool(i & 1),
        })
    # 2) Subtle grounding bed beneath each barrier along its south edge
    for i, p in enumerate(p for p in props if p.get("isBarrier")):
        if (i & 1) == 0:
            decals.append({
                "id": f"bed_b_{i}", "decalId": "fx_cluster_bed", "blend": "multiply",
                "px": p["px"], "py": p["py"] + 12,
                "scale": round(rf(i + 400, 1.55, 2.15), 2), "alpha": round(rf(i + 450, 0.32, 0.46), 2), "flipX": bool(i & 1),
            })
    # 3) Grounding bed beneath each interactable
    for i, it in enumerate(interactables):
        decals.append({
            "id": f"bed_i_{i}", "decalId": "fx_cluster_bed", "blend": "multiply",
            "px": it["px"], "py": it["py"] + 6,
            "scale": round(rf(i + 200, 0.85, 1.15), 2), "alpha": round(rf(i + 250, 0.34, 0.46), 2), "flipX": bool(i & 1),
        })
    # 4) Free-floating soft floor-stain puddles across open walkable ground
    n_free = int(round(12 * area_scale))
    for i in range(n_free):
        gx = int(rf(i + 50, w * 0.05, w * 0.95))
        gy = int(rf(i + 70, h * 0.05, h * 0.95))
        if grid[gy][gx] not in (0, 1, 2):
            continue
        decals.append({
            "id": f"stain_f_{i}", "decalId": "fx_ground_stain", "blend": "multiply",
            "px": int((gx + rf(i + 130, 0.1, 0.9)) * TILE_SIZE),
            "py": int((gy + rf(i + 150, 0.1, 0.9)) * TILE_SIZE),
            "scale": round(rf(i + 90, 0.85, 1.75), 2), "alpha": round(rf(i + 110, 0.16, 0.28), 2), "flipX": bool(i & 1),
        })
    return decals


def export_ldtk(ir: dict, terrains: list[dict], dual_layers: dict[str, list[list[int]]], props: list[dict], interactables: list[dict], vfx_anchors: list[dict], out_path: Path) -> None:
    w, h = ir["width"], ir["height"]
    tileset_defs, uid_by_id = [], {}
    for i, t in enumerate(terrains):
        uid = 100 + i
        uid_by_id[t["id"]] = uid
        tileset_defs.append({
            "__cWid": t["cols"], "__cHei": t["rows"], "identifier": f"TS_{t['id']}", "uid": uid,
            "relPath": f"assets/tilesets/{Path(t['exportedExtrudedRel']).name}",
            "embedAtlas": None, "pxWid": t["extrudedWidth"], "pxHei": t["extrudedHeight"],
            "tileGridSize": TILE_SIZE, "spacing": t["spacingPx"], "padding": t["marginPx"],
            "tags": [t["role"]], "tagsSourceEnumUid": None, "enumTags": [], "customData": [], "savedSelections": [], "cachedPixelData": None,
        })

    layer_defs = [
        {"__type": "Entities", "identifier": "Entities", "type": "Entities", "uid": 10, "gridSize": TILE_SIZE, "pxOffsetX": 0, "pxOffsetY": 0},
        {
            "__type": "IntGrid", "identifier": "IntGrid", "type": "IntGrid", "uid": 11, "gridSize": TILE_SIZE, "pxOffsetX": 0, "pxOffsetY": 0,
            "intGridValues": [{"value": t["intValue"], "identifier": t["id"], "color": "#8888BB", "tile": None} for t in terrains if t["intValue"] > 0],
            "intGridValuesGroups": [],
        },
    ]
    ent_insts = []
    for e in ir.get("entities") or []:
        ent_insts.append({
            "__identifier": e["type"], "__grid": [int(e["x"]), int(e["y"])], "__pivot": [0.5, 0.5],
            "px": [int(e["x"]) * TILE_SIZE + 32, int(e["y"]) * TILE_SIZE + 32], "width": TILE_SIZE, "height": TILE_SIZE,
            "fieldInstances": [{"__identifier": "id", "__type": "String", "__value": e["id"]}] + [{"__identifier": k, "__type": "String", "__value": str(v)} for k, v in (e.get("fields") or {}).items()],
        })
    for it in interactables:
        ent_insts.append({
            "__identifier": "Interactable", "__grid": [int(it["tx"]), int(it["ty"])], "__pivot": [0.5, 1.0],
            "px": [it["px"], it["py"]], "width": TILE_SIZE, "height": TILE_SIZE,
            "fieldInstances": [
                {"__identifier": "id", "__type": "String", "__value": it["id"]},
                {"__identifier": "interactableId", "__type": "String", "__value": it["interactableId"]},
                {"__identifier": "state", "__type": "String", "__value": it.get("state", "idle")},
                {"__identifier": "lootTableId", "__type": "String", "__value": it.get("lootTableId", "")},
                {"__identifier": "respawnSec", "__type": "Int", "__value": int(it.get("respawnSec", 150))},
            ],
        })
    for vx in vfx_anchors:
        ent_insts.append({
            "__identifier": "VfxAnchor", "__grid": [int(vx["tx"]), int(vx["ty"])], "__pivot": [0.5, 0.5],
            "px": [vx["px"], vx["py"]], "width": TILE_SIZE, "height": TILE_SIZE,
            "fieldInstances": [
                {"__identifier": "id", "__type": "String", "__value": vx["id"]},
                {"__identifier": "vfxId", "__type": "String", "__value": vx["vfxId"]},
                {"__identifier": "scale", "__type": "Float", "__value": float(vx.get("scale", 1.0))},
                {"__identifier": "tintHex", "__type": "String", "__value": vx.get("tintHex", "#FFFFFF")},
                {"__identifier": "layer", "__type": "String", "__value": vx.get("layer", "ground_overlay")},
            ],
        })
    for p in props:
        ent_insts.append({
            "__identifier": "Prop", "__grid": [int(p["tx"]), int(p["ty"])], "__pivot": [0.5, 1.0],
            "px": [p["px"], p["py"]], "width": TILE_SIZE, "height": TILE_SIZE,
            "fieldInstances": [
                {"__identifier": "propId", "__type": "String", "__value": p["propId"]},
                {"__identifier": "scale", "__type": "Float", "__value": float(p.get("scale", 1.0))},
                {"__identifier": "flipX", "__type": "Bool", "__value": bool(p.get("flipX", False))},
            ],
        })

    layer_instances = [{"__identifier": "Entities", "__type": "Entities", "__cWid": w, "__cHei": h, "__gridSize": TILE_SIZE, "__pxTotalOffsetX": 0, "__pxTotalOffsetY": 0, "layerDefUid": 10, "entityInstances": ent_insts}]
    overlays = [t for t in terrains if t["role"] == "overlay"]
    for i, t in enumerate(reversed(overlays)):
        luid = 20 + i
        layer_defs.append({"__type": "Tiles", "identifier": f"DG_{t['id']}", "type": "Tiles", "uid": luid, "gridSize": TILE_SIZE, "tilesetDefUid": uid_by_id[t["id"]], "pxOffsetX": DUAL_GRID_OFFSET_PX, "pxOffsetY": DUAL_GRID_OFFSET_PX})
        masks = dual_layers[t["id"]]
        grid_tiles = []
        for dy in range(h + 1):
            for dx in range(w + 1):
                m = masks[dy][dx]
                if m > 0:
                    r, c = divmod(m, 4)
                    sx, sy = int(t["marginPx"]) + c * (TILE_SIZE + int(t["spacingPx"])), int(t["marginPx"]) + r * (TILE_SIZE + int(t["spacingPx"]))
                    grid_tiles.append({"px": [dx * TILE_SIZE, dy * TILE_SIZE], "src": [sx, sy], "f": 0, "t": m, "d": [dy * (w + 1) + dx], "a": 1})
        layer_instances.append({"__identifier": f"DG_{t['id']}", "__type": "Tiles", "__cWid": w + 1, "__cHei": h + 1, "__gridSize": TILE_SIZE, "__pxTotalOffsetX": DUAL_GRID_OFFSET_PX, "__pxTotalOffsetY": DUAL_GRID_OFFSET_PX, "__tilesetDefUid": uid_by_id[t["id"]], "__tilesetRelPath": f"assets/tilesets/{Path(t['exportedExtrudedRel']).name}", "layerDefUid": luid, "gridTiles": grid_tiles})

    base = next((t for t in terrains if t["role"] == "base"), terrains[0])
    layer_defs.append({"__type": "Tiles", "identifier": "GroundBase", "type": "Tiles", "uid": 30, "gridSize": TILE_SIZE, "tilesetDefUid": uid_by_id[base["id"]], "pxOffsetX": 0, "pxOffsetY": 0})
    base_tiles = []
    for y in range(h):
        for x in range(w):
            tid = (x * 7 + y * 13) & 3
            r, c = divmod(tid, 2)
            sx, sy = int(base["marginPx"]) + c * (TILE_SIZE + int(base["spacingPx"])), int(base["marginPx"]) + r * (TILE_SIZE + int(base["spacingPx"]))
            base_tiles.append({"px": [x * TILE_SIZE, y * TILE_SIZE], "src": [sx, sy], "f": 0, "t": tid, "d": [y * w + x], "a": 1})
    layer_instances.append({"__identifier": "GroundBase", "__type": "Tiles", "__cWid": w, "__cHei": h, "__gridSize": TILE_SIZE, "__pxTotalOffsetX": 0, "__pxTotalOffsetY": 0, "__tilesetDefUid": uid_by_id[base["id"]], "__tilesetRelPath": f"assets/tilesets/{Path(base['exportedExtrudedRel']).name}", "layerDefUid": 30, "gridTiles": base_tiles})
    layer_instances.append({"__identifier": "IntGrid", "__type": "IntGrid", "__cWid": w, "__cHei": h, "__gridSize": TILE_SIZE, "__pxTotalOffsetX": 0, "__pxTotalOffsetY": 0, "layerDefUid": 11, "intGridCsv": [ir["intGrid"][y][x] for y in range(h) for x in range(w)], "autoLayerTiles": []})

    save_json(out_path, {
        "__header__": {"fileType": "LDtk Project JSON", "app": "BP Studio tilemap-2d-studio", "schema": "https://ldtk.io/files/JSON_SCHEMA.json"},
        "jsonVersion": "1.5.3", "defaultGridSize": TILE_SIZE, "defaultLevelWidth": w * TILE_SIZE, "defaultLevelHeight": h * TILE_SIZE,
        "worldLayout": "Free", "bgColor": "#40465B", "defaultLevelBgColor": "#696A79",
        "defs": {"layers": layer_defs, "entities": [], "tilesets": tileset_defs, "enums": [], "externalEnums": [], "levelFields": []},
        "levels": [{"identifier": ir["levelId"], "uid": 1, "worldX": 0, "worldY": 0, "pxWid": w * TILE_SIZE, "pxHei": h * TILE_SIZE, "layerInstances": layer_instances, "fieldInstances": []}],
    })


def export_tmx(ir: dict, terrains: list[dict], dual_layers: dict[str, list[list[int]]], collisions: list[dict], props: list[dict], interactables: list[dict], vfx_anchors: list[dict], out_dir: Path) -> None:
    w, h = ir["width"], ir["height"]
    m = Element("map", {"version": "1.10", "tiledversion": "1.11.0", "orientation": "orthogonal", "renderorder": "right-down", "width": str(w), "height": str(h), "tilewidth": str(TILE_SIZE), "tileheight": str(TILE_SIZE), "infinite": "0"})
    first_gids, gid = {}, 1
    for t in terrains:
        first_gids[t["id"]] = gid
        SubElement(m, "tileset", {"firstgid": str(gid), "source": f"../tiled/{t['id']}.tsx"})
        gid += int(t["tileCount"])

    def add_layer(name: str, lw: int, lh: int, rows: list[list[int]], ox: int = 0, oy: int = 0) -> None:
        attrs = {"name": name, "width": str(lw), "height": str(lh)}
        if ox: attrs["offsetx"] = str(ox)
        if oy: attrs["offsety"] = str(oy)
        el = SubElement(m, "layer", attrs)
        d = SubElement(el, "data", {"encoding": "csv"})
        d.text = "\n" + ",\n".join(",".join(str(v) for v in r) for r in rows) + "\n"

    add_layer("IntGrid", w, h, [[ir["intGrid"][y][x] + 1 if ir["intGrid"][y][x] > 0 else 0 for x in range(w)] for y in range(h)])
    base = next((t for t in terrains if t["role"] == "base"), terrains[0])
    add_layer("GroundBase", w, h, [[first_gids[base["id"]] + ((x * 7 + y * 13) & 3) for x in range(w)] for y in range(h)])
    for t in terrains:
        if t["role"] == "overlay":
            fg = first_gids[t["id"]]
            add_layer(f"DG_{t['id']}", w + 1, h + 1, [[fg + v if v > 0 else 0 for v in row] for row in dual_layers[t["id"]]], DUAL_GRID_OFFSET_PX, DUAL_GRID_OFFSET_PX)

    def add_props(obj: Element, kv: dict) -> None:
        ps = SubElement(obj, "properties")
        for k, v in kv.items():
            SubElement(ps, "property", {"name": str(k), "value": str(v)})

    og_col = SubElement(m, "objectgroup", {"name": "Collisions"})
    for i, r in enumerate(collisions, 1):
        SubElement(og_col, "object", {"id": str(i), "x": str(r["x"]), "y": str(r["y"]), "width": str(r["w"]), "height": str(r["h"])})
    og_pr = SubElement(m, "objectgroup", {"name": "Props"})
    for i, p in enumerate(props, 1000):
        add_props(SubElement(og_pr, "object", {"id": str(i), "name": p["uid"], "type": "Prop", "x": str(p["px"]), "y": str(p["py"])}), {"propId": p["propId"], "scale": p.get("scale", 1.0), "flipX": p.get("flipX", False)})
    og_in = SubElement(m, "objectgroup", {"name": "Interactables"})
    for i, it in enumerate(interactables, 3000):
        add_props(SubElement(og_in, "object", {"id": str(i), "name": it["id"], "type": "Interactable", "x": str(it["px"]), "y": str(it["py"])}), {"interactableId": it["interactableId"], "state": it.get("state", "idle"), "lootTableId": it.get("lootTableId", ""), "respawnSec": it.get("respawnSec", 150)})
    og_vx = SubElement(m, "objectgroup", {"name": "VfxAnchors"})
    for i, vx in enumerate(vfx_anchors, 4000):
        add_props(SubElement(og_vx, "object", {"id": str(i), "name": vx["id"], "type": "VfxAnchor", "x": str(vx["px"]), "y": str(vx["py"])}), {"vfxId": vx["vfxId"], "scale": vx.get("scale", 1.0), "tintHex": vx.get("tintHex", "#FFFFFF"), "layer": vx.get("layer", "ground_overlay")})
    og_en = SubElement(m, "objectgroup", {"name": "Entities"})
    for i, e in enumerate(ir.get("entities") or [], 2000):
        add_props(SubElement(og_en, "object", {"id": str(i), "name": e["id"], "type": e["type"], "x": str(int(e["x"]) * TILE_SIZE + 32), "y": str(int(e["y"]) * TILE_SIZE + 32)}), e.get("fields") or {})

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / f"{ir['levelId']}.tmx").write_text(pretty_xml(m), encoding="utf-8")


def export_godot4(ir: dict, terrains: list[dict], out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    gd = """extends Node2D
## Runtime builder for BP Studio tilemap-2d-studio 64px Dual-Grid level JSON.
@export_file("*.json") var compiled_level_json: String = ""

func _ready() -> void:
\tif compiled_level_json.is_empty():
\t\treturn
\tvar data: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(compiled_level_json))
\tvar w: int = int(data.get("width", 0))
\tvar h: int = int(data.get("height", 0))
\tvar base_node := get_node_or_null("GroundBase") as TileMapLayer
\tif base_node != null:
\t\tfor y in h:
\t\t\tfor x in w:
\t\t\t\tvar v: int = (x * 7 + y * 13) & 3
\t\t\t\tbase_node.set_cell(Vector2i(x, y), 0, Vector2i(v % 2, v / 2))
\tvar layers: Dictionary = data.get("dualGridLayers", {})
\tfor layer_name in layers.keys():
\t\tvar node := get_node_or_null("DG_" + String(layer_name)) as TileMapLayer
\t\tif node == null:
\t\t\tcontinue
\t\tnode.position = Vector2(-32, -32)
\t\tvar rows: Array = layers[layer_name]
\t\tfor dy in rows.size():
\t\t\tvar row: Array = rows[dy]
\t\t\tfor dx in row.size():
\t\t\t\tvar m: int = int(row[dx])
\t\t\t\tif m > 0:
\t\t\t\t\tnode.set_cell(Vector2i(dx, dy), 0, Vector2i(m % 4, m / 4))
"""
    (out_dir / "dual_grid_loader.gd").write_text(gd, encoding="utf-8")
    lines = [f'[gd_scene load_steps={len(terrains) + 2} format=3]', "", '[ext_resource type="Script" path="res://godot4/dual_grid_loader.gd" id="script_1"]']
    for i, t in enumerate(terrains, 1):
        lines.append(f'[ext_resource type="TileSet" path="res://godot4/{t["id"]}.tres" id="ts_{i}"]')
    lines += ["", f'[node name="{ir["levelId"]}" type="Node2D"]', 'script = ExtResource("script_1")', 'compiled_level_json = "res://compiled-level.json"']
    for i, t in enumerate(terrains, 1):
        name = "GroundBase" if t["role"] == "base" else f"DG_{t['id']}"
        lines += ["", f'[node name="{name}" type="TileMapLayer" parent="."]']
        if t["role"] == "overlay":
            lines.append(f"position = Vector2({DUAL_GRID_OFFSET_PX}, {DUAL_GRID_OFFSET_PX})")
        lines.append(f'tile_set = ExtResource("ts_{i}")')
    lines += ["", '[node name="GroundVfx" type="Node2D" parent="."]']
    lines += ["", '[node name="YSortProps" type="Node2D" parent="."]', 'y_sort_enabled = true']
    lines += ["", '[node name="AboveVfx" type="Node2D" parent="."]', '']
    (out_dir / f"{ir['levelId']}.tscn").write_text("\n".join(lines), encoding="utf-8")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    ir = load_json(cfg["irPath"])
    ts_manifest_path = Path(cfg["tilesetManifestPath"])
    ts_manifest = load_json(ts_manifest_path)
    ts_root = Path(ts_manifest.get("deliveryRoot") or ts_manifest_path.parent)
    out_dir = Path(cfg["compiledDir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    targets = [s.strip().lower() for s in (cfg.get("targetEngines") or ["ldtk", "tiled", "godot4", "unity_meta"])]

    for sub in ("assets", "tiled", "godot4", "unity_meta"):
        src = ts_root / sub
        if src.is_dir():
            shutil.copytree(src, out_dir / sub, dirs_exist_ok=True)

    terrains = ts_manifest.get("terrains") or []
    props_meta = ts_manifest.get("props") or []
    inter_meta = ts_manifest.get("interactables") or []
    theme = load_theme(ts_manifest.get("themeId") or ts_manifest.get("presetId") or cfg.get("themeId") or ir.get("biomeId"))
    pal = {**theme["palette"], **(ts_manifest.get("palette") or {})}
    atmo = {**theme["atmosphere"], **(ts_manifest.get("atmosphere") or {})}
    level_defaults = {**(theme.get("levelDefaults") or {}), **(ts_manifest.get("levelDefaults") or {})}
    label = str(ts_manifest.get("label") or theme.get("label") or ir["levelId"])
    fallback_inter = str(inter_meta[0]["id"]) if inter_meta else "interact_node_a"
    grid = ir["intGrid"]

    dual_layers, overlay_tile_count = {}, 0
    for t in terrains:
        if t.get("role") == "overlay":
            iv = int(t["intValue"])
            masks = compute_dualgrid_masks(grid, {1, 2} if iv == 1 else {iv})
            dual_layers[t["id"]] = masks
            overlay_tile_count += sum(1 for row in masks for v in row if v > 0)

    blocked_vals = {int(t["intValue"]) for t in terrains if not bool(t.get("walkable", True))}
    raw_blocked = sum(1 for row in grid for v in row if v in blocked_vals)
    collisions = merge_collision_rects(grid, blocked_vals)

    valid_inter_ids = {str(it["id"]) for it in inter_meta}
    interactables = []
    for idx, it in enumerate(ir.get("interactables") or []):
        iid = str(it.get("interactableId") or fallback_inter)
        if valid_inter_ids and iid not in valid_inter_ids:
            iid = str(inter_meta[idx % len(inter_meta)]["id"])
        interactables.append({
            "id": it["id"], "interactableId": iid,
            "tx": round(float(it["x"]), 2), "ty": round(float(it["y"]), 2),
            "px": int(round(float(it["x"]) * TILE_SIZE)), "py": int(round(float(it["y"]) * TILE_SIZE)),
            "state": it.get("state", "idle"), "lootTableId": it.get("lootTableId", ""), "respawnSec": int(it.get("respawnSec", 150)),
        })

    vfx_anchors = [{
        "id": vx["id"], "vfxId": vx.get("vfxId", "ambient_glow"),
        "tx": round(float(vx["x"]), 2), "ty": round(float(vx["y"]), 2),
        "px": int(round(float(vx["x"]) * TILE_SIZE)), "py": int(round(float(vx["y"]) * TILE_SIZE)),
        "scale": float(vx.get("scale", 1.0)), "tintHex": vx.get("tintHex", "#FFFFFF"), "layer": vx.get("layer", "ground_overlay"),
    } for vx in (ir.get("vfxAnchors") or [])]

    props = place_props_by_role(ir, props_meta, interactables, level_defaults)
    ground_decals = place_ground_decals(ir, props, interactables)

    role_counts: dict[str, int] = {}
    for p in props:
        r = str(p.get("role") or "other")
        role_counts[r] = role_counts.get(r, 0) + 1

    compiled = {
        "schemaVersion": "2.0.0",
        "levelId": ir["levelId"], "biomeId": ir["biomeId"],
        "themeId": theme["id"], "presetId": theme["id"], "label": label,
        "palette": pal, "atmosphere": atmo,
        "tileSize": TILE_SIZE, "width": ir["width"], "height": ir["height"], "dualGridOffsetPx": DUAL_GRID_OFFSET_PX,
        "intGrid": grid, "dualGridLayers": dual_layers, "collisions": collisions,
        "props": props, "groundDecals": ground_decals, "interactables": interactables, "vfxAnchors": vfx_anchors, "entities": ir.get("entities") or [],
        "stats": {
            "logicalTiles": ir["width"] * ir["height"], "overlayDualTiles": overlay_tile_count,
            "rawBlockedTiles": raw_blocked, "mergedCollisionRects": len(collisions),
            "placedProps": len(props), "propsByRole": role_counts,
            "groundDecals": len(ground_decals),
            "placedInteractables": len(interactables),
            "vfxAnchors": len(vfx_anchors), "entities": len(ir.get("entities") or []),
            "estimatedLayers": 1 + len(dual_layers) + 3,
        },
        "exports": {},
    }
    if "ldtk" in targets:
        export_ldtk(ir, terrains, dual_layers, props, interactables, vfx_anchors, out_dir / f"{ir['levelId']}.ldtk")
        compiled["exports"]["ldtk"] = f"{ir['levelId']}.ldtk"
    if "tiled" in targets:
        export_tmx(ir, terrains, dual_layers, collisions, props, interactables, vfx_anchors, out_dir / "tmx")
        compiled["exports"]["tiled"] = f"tmx/{ir['levelId']}.tmx"
    if "godot4" in targets:
        export_godot4(ir, terrains, out_dir / "godot4")
        compiled["exports"]["godot4"] = f"godot4/{ir['levelId']}.tscn"
    if "unity_meta" in targets:
        compiled["exports"]["unity_meta"] = "compiled-level.json"

    save_json(out_dir / "compiled-level.json", compiled)
    save_json(cfg["outCompiledPath"], compiled)
    print(f"[compile_level] level={ir['levelId']} theme={theme['id']} colliders={raw_blocked}->{len(collisions)} props={len(props)} roles={role_counts} decals={len(ground_decals)}")


if __name__ == "__main__":
    main()
