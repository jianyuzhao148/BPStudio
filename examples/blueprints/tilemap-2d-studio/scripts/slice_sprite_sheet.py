"""Generic N x M sprite-sheet slicer (2x2 prop sheets, 2x1 idle/depleted interactable pairs, etc.).

Finds the whitest / lowest-energy gutter line within +/-12% of each nominal split so slightly
off-center objects are never clipped, trims generous white padding while keeping a clean border,
saves each cell PNG, and writes the matching raw-record JSON consumed by `resolve_raw_manifest.py`.
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
from PIL import Image

from style_contract import load_json, save_json


def find_split_positions(gray_dist: np.ndarray, total: int, parts: int) -> list[int]:
    """Locate split indices dividing [0, total] into `parts` segments along minimal-ink gutters."""
    if parts <= 1:
        return [0, total]
    splits = [0]
    for i in range(1, parts):
        nom = int(round(total * i / parts))
        span = max(4, int(total * 0.12 / parts) * 2)
        lo = max(splits[-1] + 16, nom - span)
        hi = min(total - 16, nom + span)
        if hi <= lo:
            splits.append(nom)
            continue
        window = gray_dist[lo:hi]
        # Prefer lowest ink density; among tied pure-white columns, pick the one closest to nominal center
        min_v = float(window.min())
        cand = np.where(window <= min_v + 1.5)[0] + lo
        best = int(cand[np.argmin(np.abs(cand - nom))])
        splits.append(best)
    splits.append(total)
    return splits


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    sheet_path = Path(str(cfg["sheetPath"]).strip())
    if not sheet_path.is_file():
        raise FileNotFoundError(f"Sprite sheet not found: {sheet_path}")
    cols = max(1, int(cfg.get("cols", 2)))
    rows = max(1, int(cfg.get("rows", 2)))
    slots = cfg.get("slots") or []
    source_tag = str(cfg.get("source", "gemini_ref_sheet"))

    im = Image.open(sheet_path).convert("RGBA")
    arr = np.asarray(im, dtype=np.float32)
    rgb = arr[..., :3]
    # Estimate background color from outer 4 corners (normally near pure white 255,255,255)
    corners = np.vstack([rgb[0, :8], rgb[0, -8:], rgb[-1, :8], rgb[-1, -8:]])
    bg = np.median(corners, axis=0)
    dist = np.linalg.norm(rgb - bg[None, None, :], axis=-1)
    # Ignore pure-white / near-white compression noise (< 10)
    ink = np.maximum(dist - 10.0, 0.0)

    col_profile = ink.mean(axis=0)
    row_profile = ink.mean(axis=1)
    xs = find_split_positions(col_profile, im.width, cols)
    ys = find_split_positions(row_profile, im.height, rows)

    written = []
    for s in slots:
        idx = int(s["slot"])
        r, c = divmod(idx, cols)
        if r >= rows or c >= cols:
            continue
        x0, x1 = xs[c], xs[c + 1]
        y0, y1 = ys[r], ys[r + 1]
        # Inset by 2 px from split line to drop any stray seam pixel
        cell = im.crop((x0 + 2, y0 + 2, max(x0 + 10, x1 - 2), max(y0 + 10, y1 - 2)))
        out_img = Path(s["outImagePath"])
        out_img.parent.mkdir(parents=True, exist_ok=True)
        # Pad with a 12px solid background margin so flood-fill keying can always reach all 4 edges
        bg_rgba = (int(bg[0]), int(bg[1]), int(bg[2]), 255)
        padded = Image.new("RGBA", (cell.width + 24, cell.height + 24), bg_rgba)
        padded.paste(cell, (12, 12))
        padded.save(out_img)

        rec_p = s.get("recPath")
        if rec_p:
            save_json(rec_p, {
                "kind": s.get("kind", "prop"),
                "id": s.get("id", ""),
                "state": s.get("state", ""),
                "source": source_tag,
                "sheetPath": sheet_path.as_posix(),
                "slot": idx,
                "rawPath": out_img.resolve().as_posix(),
            })
        written.append({"slot": idx, "id": s.get("id"), "state": s.get("state", ""), "size": list(padded.size), "path": out_img.as_posix()})

    if cfg.get("outReportPath"):
        save_json(cfg["outReportPath"], {"sheetPath": sheet_path.as_posix(), "grid": [cols, rows], "xs": xs, "ys": ys, "written": written})
    print(f"[slice_sheet] {sheet_path.name} ({im.width}x{im.height}) -> {len(written)}/{cols*rows} cells (xs={xs}, ys={ys})")


if __name__ == "__main__":
    main()
