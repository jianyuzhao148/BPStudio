"""
Universal 4-View & Weapon Image White-Background Standardizer (PIL)
Prepares raw character 4-view images (front/back/left/right) and weapon reference images
onto spotless pure-white (#FFFFFF) square canvases (default 1024x1024) with unified vertical
alignment so Tripo 3.1 Multiview never suffers from tinted backgrounds, halos, or height drift.

Usage:
  python prepare_4views_white_bg.py --input-dir views --output-dir output/hero/views-prepared [--size 1024] [--weapon skins/w.png]
"""

import argparse
import json
import os
from collections import deque
from PIL import Image


def is_bg_pixel(r, g, b, a, bg_rgb, tol):
    if a < 24:
        return True
    return (
        abs(r - bg_rgb[0]) <= tol
        and abs(g - bg_rgb[1]) <= tol
        and abs(b - bg_rgb[2]) <= tol
    )


def clean_and_extract_subject(img_path, tol=36):
    im = Image.open(img_path).convert("RGBA")
    w, h = im.size
    px = im.load()

    # Sample border corners to determine background color when opaque
    corners = [px[0, 0], px[w - 1, 0], px[0, h - 1], px[w - 1, h - 1]]
    opaque_corners = [c for c in corners if c[3] >= 200]
    if opaque_corners:
        bg_rgb = (
            sum(c[0] for c in opaque_corners) // len(opaque_corners),
            sum(c[1] for c in opaque_corners) // len(opaque_corners),
            sum(c[2] for c in opaque_corners) // len(opaque_corners),
        )
    else:
        bg_rgb = (255, 255, 255)

    # Flood-fill outer background pixels connected to image borders (never eats interior white highlights!)
    visited = bytearray(w * h)
    q = deque()
    for x in range(w):
        for y in (0, h - 1):
            r, g, b, a = px[x, y]
            if is_bg_pixel(r, g, b, a, bg_rgb, tol):
                idx = y * w + x
                if not visited[idx]:
                    visited[idx] = 1
                    q.append((x, y))
    for y in range(h):
        for x in (0, w - 1):
            r, g, b, a = px[x, y]
            if is_bg_pixel(r, g, b, a, bg_rgb, tol):
                idx = y * w + x
                if not visited[idx]:
                    visited[idx] = 1
                    q.append((x, y))

    while q:
        cx, cy = q.popleft()
        for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                idx = ny * w + nx
                if not visited[idx]:
                    r, g, b, a = px[nx, ny]
                    if is_bg_pixel(r, g, b, a, bg_rgb, tol):
                        visited[idx] = 1
                        q.append((nx, ny))

    # Build clean RGBA cutout (white-safe: interior white hair/clothes stay 100% intact!)
    out = Image.new("RGBA", (w, h), (255, 255, 255, 0))
    opx = out.load()
    min_x, min_y, max_x, max_y = w, h, -1, -1
    for y in range(h):
        row_off = y * w
        for x in range(w):
            if visited[row_off + x]:
                continue
            r, g, b, a = px[x, y]
            if a < 16:
                continue
            opx[x, y] = (r, g, b, a)
            if x < min_x:
                min_x = x
            if y < min_y:
                min_y = y
            if x > max_x:
                max_x = x
            if y > max_y:
                max_y = y

    if max_x < min_x or max_y < min_y:
        return im, (0, 0, w, h)
    return out.crop((min_x, min_y, max_x + 1, max_y + 1)), (min_x, min_y, max_x + 1, max_y + 1)


def compose_square_white(cutout, size=1024, fill_ratio=0.86, bottom_margin_ratio=0.07):
    cw, ch = cutout.size
    max_dim = max(cw, ch, 1)
    target_box = int(round(size * fill_ratio))
    scale = min(target_box / float(cw), target_box / float(ch))
    nw = max(1, int(round(cw * scale)))
    nh = max(1, int(round(ch * scale)))
    resized = cutout.resize((nw, nh), Image.Resampling.LANCZOS)

    canvas = Image.new("RGBA", (size, size), (255, 255, 255, 255))
    ox = (size - nw) // 2
    oy = size - int(round(size * bottom_margin_ratio)) - nh
    oy = max(int(round(size * 0.04)), min(size - nh - 4, oy))
    canvas.alpha_composite(resized, (ox, oy))
    return canvas.convert("RGB")


def main():
    ap = argparse.ArgumentParser(description="Standardize 4-view + weapon images onto pure-white 1024x1024 canvases.")
    ap.add_argument("--front", default="")
    ap.add_argument("--back", default="")
    ap.add_argument("--left", default="")
    ap.add_argument("--right", default="")
    ap.add_argument("--weapon", default="")
    ap.add_argument("--weapon-left", default="")
    ap.add_argument("--input-dir", default="")
    ap.add_argument("--output-dir", required=True)
    ap.add_argument("--size", type=int, default=1024)
    ap.add_argument("--tolerance", type=int, default=36)
    args = ap.parse_args()

    os.makedirs(args.output_dir, exist_ok=True)
    views = {}
    for side in ("front", "back", "left", "right"):
        p = getattr(args, side)
        if not p and args.input_dir:
            for ext in (".png", ".jpg", ".jpeg", ".webp"):
                cand = os.path.join(args.input_dir, side + ext)
                if os.path.exists(cand):
                    p = cand
                    break
        if p and os.path.exists(p):
            views[side] = p

    report = {"size": args.size, "views": {}, "weapons": {}}
    # Normalize all 4 character views with identical bottom-aligned fill ratio so heights lock across views!
    for side, src in views.items():
        cut, bbox = clean_and_extract_subject(src, tol=args.tolerance)
        dst = os.path.join(args.output_dir, f"{side}.png")
        compose_square_white(cut, size=args.size, fill_ratio=0.86, bottom_margin_ratio=0.07).save(dst, "PNG")
        report["views"][side] = {"src": src, "dst": dst, "subjectSize": list(cut.size)}

    for key, src, out_name in [
        ("right", args.weapon, "weapon_right.png"),
        ("left", args.weapon_left, "weapon_left.png"),
    ]:
        if src and os.path.exists(src):
            cut, _ = clean_and_extract_subject(src, tol=args.tolerance)
            dst = os.path.join(args.output_dir, out_name)
            compose_square_white(cut, size=args.size, fill_ratio=0.84, bottom_margin_ratio=0.08).save(dst, "PNG")
            report["weapons"][key] = {"src": src, "dst": dst, "subjectSize": list(cut.size)}

    manifest_path = os.path.join(args.output_dir, "views-prep-report.json")
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
