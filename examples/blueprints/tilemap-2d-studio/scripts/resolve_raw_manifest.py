"""Resolve per-item raw image paths from ComfyUI records, existing directory, or procedural fallback (terrains + props + 2-state interactables)."""
from __future__ import annotations

import argparse
from pathlib import Path

from style_contract import get_preset, load_json, save_json


def find_existing(base_dir: Path | None, stems: list[str]) -> str:
    if not base_dir or not base_dir.is_dir():
        return ""
    for stem in stems:
        for ext in (".png", ".webp", ".jpg", ".jpeg"):
            cand = base_dir / f"{stem}{ext}"
            if cand.is_file():
                return cand.as_posix()
    return ""


def read_rec(raw_dir: Path, rec_name: str) -> str:
    rp_file = raw_dir / rec_name
    if not rp_file.is_file():
        return ""
    rec = load_json(rp_file)
    rp = str(rec.get("rawPath") or "").strip()
    return Path(rp).as_posix() if (rp and Path(rp).is_file()) else ""


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    preset = get_preset(cfg.get("themeId") or cfg.get("presetId") or cfg.get("biomeId"))
    raw_dir = Path(cfg["rawDir"])
    existing_dir = Path(cfg["existingDir"]) if str(cfg.get("existingDir") or "").strip() else None
    terrains = cfg.get("terrains") or preset["terrains"]
    props = cfg.get("props") or preset["props"]
    interactables = cfg.get("interactables") if cfg.get("interactables") is not None else preset.get("interactables", [])

    raw_terrains: dict[str, str] = {}
    raw_props: dict[str, str] = {}
    raw_interactables: dict[str, dict[str, str]] = {}
    missing: list[str] = []

    for it in terrains:
        iid = it["id"]
        chosen = read_rec(raw_dir, f"rec_terrain_{iid}.json") or find_existing(existing_dir, [f"terrain_{iid}", iid]) or find_existing(raw_dir, [f"terrain_{iid}", iid])
        if chosen: raw_terrains[iid] = chosen
        else: missing.append(f"terrain:{iid}")

    for it in props:
        iid = it["id"]
        chosen = read_rec(raw_dir, f"rec_prop_{iid}.json") or find_existing(existing_dir, [f"prop_{iid}", iid]) or find_existing(raw_dir, [f"prop_{iid}", iid])
        if chosen: raw_props[iid] = chosen
        else: missing.append(f"prop:{iid}")

    for it in interactables:
        iid = it["id"]
        states_map: dict[str, str] = {}
        for st in ("idle", "depleted"):
            key = f"interact_{iid}_{st}"
            chosen = read_rec(raw_dir, f"rec_{key}.json") or find_existing(existing_dir, [key, f"{iid}_{st}"]) or find_existing(raw_dir, [key, f"{iid}_{st}"])
            if chosen: states_map[st] = chosen
            else: missing.append(f"interactable:{iid}:{st}")
        if states_map:
            raw_interactables[iid] = states_map

    save_json(cfg["outManifestPath"], {
        "rawTerrains": raw_terrains,
        "rawProps": raw_props,
        "rawInteractables": raw_interactables,
        "terrainCount": len(raw_terrains),
        "propCount": len(raw_props),
        "interactableCount": len(raw_interactables),
        "missing": missing,
        "complete": len(missing) == 0,
    })
    print(f"[resolve_raw] terrains={len(raw_terrains)} props={len(raw_props)} interactables={len(raw_interactables)} missing={len(missing)}")
    if missing and cfg.get("failOnMissing", False):
        raise SystemExit(f"Missing raw assets: {missing}")


if __name__ == "__main__":
    main()
