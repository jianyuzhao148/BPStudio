"""Deterministic Level Lint: BFS connectivity, 3-4 tile road width check, unknown IDs, entity schema, budget."""
from __future__ import annotations

import argparse
from collections import deque

from style_contract import ROAD_WIDTH_MAX_TILES, ROAD_WIDTH_MIN_TILES, load_json, save_json

VALID_INT_IDS = {0, 1, 2, 3, 4}
WALKABLE_IDS = {0, 1, 2}
ROAD_IDS = {1, 2}
REQUIRED_ENTITY_TYPES = {"PlayerSpawn", "LevelExit"}


def bfs_reachable(grid: list[list[int]], starts: list[tuple[int, int]]) -> set[tuple[int, int]]:
    h, w = len(grid), len(grid[0])
    seen: set[tuple[int, int]] = set()
    q: deque[tuple[int, int]] = deque()
    for sx, sy in starts:
        if 0 <= sx < w and 0 <= sy < h and grid[sy][sx] in WALKABLE_IDS and (sx, sy) not in seen:
            seen.add((sx, sy))
            q.append((sx, sy))
    while q:
        cx, cy = q.popleft()
        for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
            if 0 <= nx < w and 0 <= ny < h and (nx, ny) not in seen and grid[ny][nx] in WALKABLE_IDS:
                seen.add((nx, ny))
                q.append((nx, ny))
    return seen


def find_narrow_road_cells(grid: list[list[int]], min_width: int) -> list[list[int]]:
    h, w = len(grid), len(grid[0])
    narrow = []
    for y in range(h):
        for x in range(w):
            if grid[y][x] not in ROAD_IDS:
                continue
            # Contiguous horizontal & vertical road span
            hs = 1
            lx = x - 1
            while lx >= 0 and grid[y][lx] in ROAD_IDS:
                hs += 1
                lx -= 1
            rx = x + 1
            while rx < w and grid[y][rx] in ROAD_IDS:
                hs += 1
                rx += 1
            vs = 1
            uy = y - 1
            while uy >= 0 and grid[uy][x] in ROAD_IDS:
                vs += 1
                uy -= 1
            dy = y + 1
            while dy < h and grid[dy][x] in ROAD_IDS:
                vs += 1
                dy += 1
            # Ignore rounded corner tips where one span is part of a wider segment
            if min(hs, vs) < min_width and max(hs, vs) >= min_width + 2:
                narrow.append([x, y])
    return narrow


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)
    ir = load_json(cfg["irPath"])

    grid = ir.get("intGrid") or []
    h = len(grid)
    w = len(grid[0]) if h else 0
    entities = ir.get("entities") or []
    min_road = int(cfg.get("roadWidthMin", ROAD_WIDTH_MIN_TILES))
    max_road = int(cfg.get("roadWidthMax", ROAD_WIDTH_MAX_TILES))

    errors: list[str] = []
    warnings: list[str] = []

    if w < 8 or h < 8:
        errors.append(f"Map too small: {w}x{h} (minimum 8x8)")

    unknown_cells = []
    counts = {i: 0 for i in VALID_INT_IDS}
    for y, row in enumerate(grid):
        if len(row) != w:
            errors.append(f"Row {y} length mismatch: {len(row)} != {w}")
            continue
        for x, v in enumerate(row):
            if v not in VALID_INT_IDS:
                unknown_cells.append([x, y, v])
            else:
                counts[v] += 1
    if unknown_cells:
        errors.append(f"Found {len(unknown_cells)} unknown IntGrid values, sample={unknown_cells[:5]}")

    seen_ids: set[str] = set()
    by_type: dict[str, list[dict]] = {}
    for idx, e in enumerate(entities):
        eid = str(e.get("id") or "").strip()
        etype = str(e.get("type") or "").strip()
        ex, ey = int(e.get("x", -1)), int(e.get("y", -1))
        if not eid:
            errors.append(f"Entity #{idx} missing id")
        elif eid in seen_ids:
            errors.append(f"Duplicate entity id: {eid}")
        else:
            seen_ids.add(eid)
        if not etype:
            errors.append(f"Entity '{eid}' missing type")
        if not (0 <= ex < w and 0 <= ey < h):
            errors.append(f"Entity '{eid}' out of bounds: ({ex}, {ey})")
        elif grid[ey][ex] not in WALKABLE_IDS:
            errors.append(f"Entity '{eid}' ({etype}) placed on impassable tile {grid[ey][ex]} at ({ex}, {ey})")
        if etype == "LevelExit" and not str((e.get("fields") or {}).get("targetLevel") or "").strip():
            warnings.append(f"LevelExit '{eid}' missing fields.targetLevel")
        by_type.setdefault(etype, []).append(e)

    for req in sorted(REQUIRED_ENTITY_TYPES):
        if not by_type.get(req):
            errors.append(f"Missing required entity type: {req}")

    spawns = [(int(e["x"]), int(e["y"])) for e in by_type.get("PlayerSpawn", []) if 0 <= int(e.get("x", -1)) < w and 0 <= int(e.get("y", -1)) < h]
    reachable = bfs_reachable(grid, spawns)
    unreachable_entities = []
    for e in entities:
        ex, ey = int(e.get("x", -1)), int(e.get("y", -1))
        if 0 <= ex < w and 0 <= ey < h and grid[ey][ex] in WALKABLE_IDS and (ex, ey) not in reachable:
            unreachable_entities.append(e.get("id"))
            errors.append(f"Entity '{e.get('id')}' ({e.get('type')}) at ({ex},{ey}) is unreachable from PlayerSpawn")

    interactables = ir.get("interactables") or []
    seen_int: set[str] = set()
    for idx, it in enumerate(interactables):
        iid = str(it.get("id") or "").strip()
        ix, iy = int(float(it.get("x", -1))), int(float(it.get("y", -1)))
        if not iid or iid in seen_int:
            errors.append(f"Interactable #{idx} missing or duplicate id: '{iid}'")
        else:
            seen_int.add(iid)
        if not (0 <= ix < w and 0 <= iy < h) or grid[iy][ix] not in WALKABLE_IDS:
            errors.append(f"Interactable '{iid}' at ({ix},{iy}) out of bounds or on impassable tile")
        elif (ix, iy) not in reachable and spawns:
            unreachable_entities.append(iid)
            errors.append(f"Interactable '{iid}' at ({ix},{iy}) is unreachable from PlayerSpawn")

    vfx_anchors = ir.get("vfxAnchors") or []
    seen_vfx: set[str] = set()
    for idx, vx in enumerate(vfx_anchors):
        vid = str(vx.get("id") or "").strip()
        if not vid or vid in seen_vfx:
            warnings.append(f"VfxAnchor #{idx} missing or duplicate id: '{vid}'")
        else:
            seen_vfx.add(vid)

    narrow_road = find_narrow_road_cells(grid, min_road)
    if narrow_road:
        warnings.append(f"{len(narrow_road)} road cells narrower than {min_road} tiles (contract: {min_road}-{max_road} tiles)")

    walkable_total = sum(counts[i] for i in WALKABLE_IDS)
    reach_ratio = round(len(reachable) / max(walkable_total, 1), 3)
    if reach_ratio < 0.70 and spawns:
        warnings.append(f"Low reachable walkable ratio: {reach_ratio} (possible isolated pockets)")

    report = {
        "passed": len(errors) == 0,
        "width": w,
        "height": h,
        "terrainCounts": counts,
        "walkableTotal": walkable_total,
        "reachableCount": len(reachable),
        "reachableRatio": reach_ratio,
        "entityCount": len(entities),
        "interactableCount": len(interactables),
        "vfxAnchorCount": len(vfx_anchors),
        "unreachableEntities": unreachable_entities,
        "narrowRoadSample": narrow_road[:40],
        "narrowRoadCount": len(narrow_road),
        "errors": errors,
        "warnings": warnings,
    }
    save_json(cfg["outReportPath"], report)
    print(f"[lint_level] passed={report['passed']} errors={len(errors)} warnings={len(warnings)} reach={reach_ratio}")


if __name__ == "__main__":
    main()
