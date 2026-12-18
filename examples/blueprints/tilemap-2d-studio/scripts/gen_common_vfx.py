"""Generate reusable zero-GPU theme-agnostic VFX, cluster-bed & overlay textures (white RGBA, tintable in engine)."""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from style_contract import load_json, periodic_fbm, save_json


def make_soft_glow(size: int = 128) -> Image.Image:
    ys, xs = np.mgrid[0:size, 0:size].astype(np.float32)
    c = (size - 1) / 2.0
    dx, dy = (xs - c) / c, (ys - c) / c
    r = np.sqrt(dx * dx + dy * dy)
    a = np.exp(-r * r * 3.2) * np.clip(1.0 - r, 0.0, 1.0)
    arr = np.zeros((size, size, 4), dtype=np.uint8)
    arr[..., :3] = 255
    arr[..., 3] = np.clip(a * 255.0, 0, 255).astype(np.uint8)
    return Image.fromarray(arr, mode="RGBA")


def make_sparkle_star(size: int = 64) -> Image.Image:
    im = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    c = size // 2
    arm = int(size * 0.44)
    mid = max(2, int(size * 0.07))
    d.polygon([(c, c - arm), (c + mid, c - mid), (c + arm, c), (c + mid, c + mid),
               (c, c + arm), (c - mid, c + mid), (c - arm, c), (c - mid, c - mid)], fill=(255, 255, 255, 255))
    d.ellipse((c - mid * 2, c - mid * 2, c + mid * 2, c + mid * 2), fill=(255, 255, 255, 255))
    glow = im.filter(ImageFilter.GaussianBlur(radius=3.0))
    glow.alpha_composite(im)
    return glow


def make_mist_patch(size: int = 256) -> Image.Image:
    ys, xs = np.mgrid[0:size, 0:size].astype(np.float32)
    c = (size - 1) / 2.0
    dx = (xs - c) / (c * 0.92)
    dy = (ys - c) / (c * 0.46)
    r = np.sqrt(dx * dx + dy * dy)
    env = np.clip(1.0 - r, 0.0, 1.0) ** 1.8
    n = periodic_fbm(size, base_freq=3, octaves=3, seed=91)
    a = env * (0.45 + 0.55 * n)
    arr = np.zeros((size, size, 4), dtype=np.uint8)
    arr[..., :3] = 255
    arr[..., 3] = np.clip(a * 175.0, 0, 255).astype(np.uint8)
    return Image.fromarray(arr, mode="RGBA").filter(ImageFilter.GaussianBlur(radius=3.0))


def make_ground_stain(w: int = 256, h: int = 128) -> Image.Image:
    """Soft irregular multi-lobe flat ground puddle / depression decal (multiply-tintable)."""
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
    mask = np.zeros((h, w), dtype=np.float32)
    lobes = [(0.50, 0.52, 0.34, 0.28), (0.30, 0.56, 0.20, 0.18), (0.72, 0.46, 0.22, 0.18), (0.58, 0.68, 0.24, 0.16)]
    for lx, ly, rx, ry in lobes:
        dx = (xs / w - lx) / rx
        dy = (ys / h - ly) / ry
        r = np.sqrt(dx * dx + dy * dy)
        mask = np.maximum(mask, np.clip(1.0 - r, 0.0, 1.0) ** 1.55)
    n = periodic_fbm(256, base_freq=4, octaves=3, seed=37)[:h, :w]
    a = mask * (0.62 + 0.38 * n)
    a = np.where(a > 0.12, np.clip((a - 0.12) / 0.88, 0.0, 1.0), 0.0)
    arr = np.zeros((h, w, 4), dtype=np.uint8)
    arr[..., :3] = 255
    arr[..., 3] = np.clip(a * 165.0, 0, 255).astype(np.uint8)
    return Image.fromarray(arr, mode="RGBA").filter(ImageFilter.GaussianBlur(radius=3.5))


def make_cluster_bed(w: int = 256, h: int = 144) -> Image.Image:
    """Organic recessed ground bed placed under prop clusters / landmarks / interactables (anti-sticker glue)."""
    ys, xs = np.mgrid[0:h, 0:w].astype(np.float32)
    dx = (xs / w - 0.5) / 0.40
    dy = (ys / h - 0.52) / 0.34
    n = periodic_fbm(256, base_freq=5, octaves=3, seed=113)[:h, :w] - 0.5
    r = np.sqrt(dx * dx + dy * dy) + n * 0.28
    core = np.clip(1.0 - r, 0.0, 1.0)
    # Soft recessed center with gentle painterly feathered rim (like a shallow sand/soil hollow)
    a = (core ** 1.15) * 0.82 + np.exp(-((r - 0.72) / 0.14) ** 2) * 0.22 * np.clip(1.1 - r, 0.0, 1.0)
    a = np.clip(a, 0.0, 1.0)
    arr = np.zeros((h, w, 4), dtype=np.uint8)
    arr[..., :3] = 255
    arr[..., 3] = np.clip(a * 185.0, 0, 255).astype(np.uint8)
    im = Image.fromarray(arr, mode="RGBA").filter(ImageFilter.GaussianBlur(radius=2.8))
    # Subtle tiny recessed micro-specks (pebble/grit suggestion that stays generic across sand/soil/snow)
    rng = np.random.default_rng(707)
    d = ImageDraw.Draw(im)
    for _ in range(16):
        ang = float(rng.uniform(0, 2.0 * np.pi))
        rad = float(rng.uniform(0.15, 0.78))
        px = int(w * (0.5 + np.cos(ang) * rad * 0.36))
        py = int(h * (0.52 + np.sin(ang) * rad * 0.28))
        rx, ry = int(rng.integers(2, 5)), int(rng.integers(1, 3))
        d.ellipse((px - rx, py - ry, px + rx, py + ry), fill=(255, 255, 255, int(rng.integers(110, 175))))
    return im


def make_caustics_tile(size: int = 256, cells: int = 6, seed: int = 29) -> Image.Image:
    """Strictly toroidal lacy Voronoi (F2 - F1) overlay tile (additive caustics OR inverted canopy dapple)."""
    rng = np.random.default_rng(seed)
    pts_y = rng.uniform(0.0, 1.0, (cells, cells)).astype(np.float32)
    pts_x = rng.uniform(0.0, 1.0, (cells, cells)).astype(np.float32)

    gy, gx = np.mgrid[0:size, 0:size].astype(np.float32) / size * cells
    cy = np.floor(gy).astype(np.int32)
    cx = np.floor(gx).astype(np.int32)
    fy = gy - cy
    fx = gx - cx

    f1 = np.full((size, size), 1e9, dtype=np.float32)
    f2 = np.full((size, size), 1e9, dtype=np.float32)
    for dy in (-1, 0, 1):
        ny = (cy + dy) % cells
        for dx in (-1, 0, 1):
            nx = (cx + dx) % cells
            px = dx + pts_x[ny, nx] - fx
            py = dy + pts_y[ny, nx] - fy
            d = np.sqrt(px * px + py * py)
            m = d < f1
            f2 = np.where(m, f1, np.minimum(f2, d))
            f1 = np.where(m, d, f1)

    edge = np.clip(f2 - f1, 0.0, 1.0)
    # Soft lacy ridge + gentle organic wobble modulation so it feels hand-painted, not sharp geometric Voronoi
    wob = periodic_fbm(size, base_freq=4, octaves=2, seed=seed + 5)
    ridge = np.exp(-((edge) / (0.115 + wob * 0.065)) ** 1.35)
    val = np.clip(ridge * (0.62 + 0.38 * wob), 0.0, 1.0)
    # RGB holds intensity for easy Shader sampling; alpha mirrors intensity
    u8 = np.clip(val * 255.0, 0, 255).astype(np.uint8)
    arr = np.stack([u8, u8, u8, u8], axis=-1)
    return Image.fromarray(arr, mode="RGBA").filter(ImageFilter.GaussianBlur(radius=2.4))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)
    out_dir = Path(cfg["outDir"])
    out_dir.mkdir(parents=True, exist_ok=True)

    glow_p = out_dir / "fx_soft_glow.png"
    star_p = out_dir / "fx_sparkle_star.png"
    mist_p = out_dir / "fx_mist_patch.png"
    stain_p = out_dir / "fx_ground_stain.png"
    bed_p = out_dir / "fx_cluster_bed.png"
    caus_p = out_dir / "fx_caustics_tile.png"

    make_soft_glow(128).save(glow_p)
    make_sparkle_star(64).save(star_p)
    make_mist_patch(256).save(mist_p)
    make_ground_stain(256, 128).save(stain_p)
    make_cluster_bed(256, 144).save(bed_p)
    make_caustics_tile(256, cells=6, seed=29).save(caus_p)

    save_json(cfg["outReportPath"], {
        "textures": {
            "softGlow": {"path": glow_p.as_posix(), "size": [128, 128], "blend": "additive"},
            "sparkleStar": {"path": star_p.as_posix(), "size": [64, 64], "blend": "additive"},
            "mistPatch": {"path": mist_p.as_posix(), "size": [256, 256], "blend": "alpha"},
            "groundStain": {"path": stain_p.as_posix(), "size": [256, 128], "blend": "multiply"},
            "clusterBed": {"path": bed_p.as_posix(), "size": [256, 144], "blend": "multiply"},
            "causticsTile": {"path": caus_p.as_posix(), "size": [256, 256], "blend": "additive", "tileable": True},
        }
    })
    print(f"[common_vfx] generated 6 reusable VFX/bed/overlay textures -> {out_dir}")


if __name__ == "__main__":
    main()
