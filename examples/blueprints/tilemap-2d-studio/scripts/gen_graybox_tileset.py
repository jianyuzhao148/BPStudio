"""Generate clean whitebox/graybox 64x64 Dual-Grid placeholder atlases (instant gameplay testing)."""
from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image, ImageDraw

from style_contract import (
    DUAL_GRID_COLS,
    DUAL_GRID_ROWS,
    EXTRUDE_PX,
    TILE_SIZE,
    extrude_tile_atlas,
    get_preset,
    hex_to_rgb,
    load_json,
    save_json,
)


def make_graybox_dualgrid(rgb: tuple[int, int, int], label_prefix: str, is_base: bool) -> list[Image.Image]:
    tiles: list[Image.Image] = []
    half = TILE_SIZE // 2
    for mask in range(16):
        img = Image.new("RGBA", (TILE_SIZE, TILE_SIZE), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)
        if is_base:
            shade = (mask % 4) * 5 - 8
            col = tuple(max(0, min(255, c + shade)) for c in rgb) + (255,)
            d.rectangle((0, 0, TILE_SIZE - 1, TILE_SIZE - 1), fill=col, outline=(255, 255, 255, 45))
            d.text((6, 6), f"{label_prefix}{mask % 4}", fill=(35, 30, 25, 160))
        else:
            corners = [
                (mask & 1, (0, 0, half, half)),
                (mask & 2, (half, 0, TILE_SIZE, half)),
                (mask & 4, (0, half, half, TILE_SIZE)),
                (mask & 8, (half, half, TILE_SIZE, TILE_SIZE)),
            ]
            col = rgb + (225,)
            for active, box in corners:
                if active:
                    d.rectangle(box, fill=col)
            if mask > 0:
                d.rectangle((0, 0, TILE_SIZE - 1, TILE_SIZE - 1), outline=(255, 255, 255, 32))
                d.text((4, 4), f"{mask:02d}", fill=(30, 25, 20, 175))
        tiles.append(img)
    return tiles


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    out_dir = Path(cfg["outDir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    terrains = cfg.get("terrains") or get_preset(cfg.get("themeId") or cfg.get("presetId") or cfg.get("biomeId"))["terrains"]

    entries = []
    for t in terrains:
        tid = t["id"]
        rgb = hex_to_rgb(t.get("grayboxHex") or t.get("baseHex", "#999999"))
        is_base = t.get("role") == "base"
        tiles = make_graybox_dualgrid(rgb, tid[:1].upper(), is_base)
        raw, ext = extrude_tile_atlas(tiles, DUAL_GRID_COLS, DUAL_GRID_ROWS, TILE_SIZE, EXTRUDE_PX)
        raw_path = out_dir / f"graybox_{tid}_raw.png"
        ext_path = out_dir / f"graybox_{tid}_extruded.png"
        raw.save(raw_path)
        ext.save(ext_path)
        entries.append({
            "id": tid,
            "role": t.get("role", "overlay"),
            "intValue": int(t.get("intValue", 0)),
            "rawPath": raw_path.as_posix(),
            "extrudedPath": ext_path.as_posix(),
        })

    # Contact strip for quick inspection
    strip = Image.new("RGBA", (272 * len(entries), 296), (242, 236, 224, 255))
    sd = ImageDraw.Draw(strip)
    for i, e in enumerate(entries):
        im = Image.open(e["extrudedPath"]).convert("RGBA")
        strip.alpha_composite(im, (i * 272, 24))
        sd.text((i * 272 + 8, 6), f"{e['intValue']}:{e['id']} ({e['role']})", fill=(50, 38, 30, 255))
    strip_path = out_dir / "graybox_overview.png"
    strip.save(strip_path)

    report = {
        "tileSize": TILE_SIZE,
        "extrudePx": EXTRUDE_PX,
        "entries": entries,
        "overviewPath": strip_path.as_posix(),
    }
    save_json(cfg["outReportPath"], report)
    print(f"[graybox] generated {len(entries)} placeholder atlases -> {out_dir}")


if __name__ == "__main__":
    main()
