"""Universal NumPy procedural VFX texture building-block library (skill-agnostic).

Importable from any VFX TA or Blender asset script:
    sys.path.insert(0, "vfx-kit")
    import noise_kit as nk
    img = nk.domain_warp_fbm(512, base_x=4, base_y=4)
    nk.save_rgba_png("out.png", img, img, img, img)
"""

import math
import os
import struct
import zlib

import numpy as np


def _hash2(ix, iy, seed):
    n = (ix.astype(np.int64) * 374761393 + iy.astype(np.int64) * 668265263 + int(seed) * 1442695041) & 0xFFFFFFFF
    n = ((n ^ (n >> 13)) * 1274126177) & 0xFFFFFFFF
    return ((n ^ (n >> 16)) & 0xFFFF).astype(np.float32) / 65535.0


def uv_grid(size):
    lin = (np.arange(size, dtype=np.float32) + 0.5) / float(size)
    return np.meshgrid(lin, lin)


def smoothstep(e0, e1, x):
    t = np.clip((x - e0) / max(1e-6, e1 - e0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def edge_guard_mask(size, margin_ratio=0.03):
    m = max(3, int(size * margin_ratio))
    idx = np.arange(size, dtype=np.float32)
    d = np.clip(np.minimum(idx, size - 1.0 - idx) / float(m), 0.0, 1.0)
    gx, gy = np.meshgrid(d, d)
    return np.minimum(gx, gy)


def value_noise_tile(u, v, px, py, seed=1):
    x = u * px
    y = v * py
    ix = np.floor(x).astype(np.int64)
    iy = np.floor(y).astype(np.int64)
    fx = x - ix
    fy = y - iy
    sx = fx * fx * (3.0 - 2.0 * fx)
    sy = fy * fy * (3.0 - 2.0 * fy)
    ix0, iy0 = ix % px, iy % py
    ix1, iy1 = (ix0 + 1) % px, (iy0 + 1) % py
    v00 = _hash2(ix0, iy0, seed)
    v10 = _hash2(ix1, iy0, seed)
    v01 = _hash2(ix0, iy1, seed)
    v11 = _hash2(ix1, iy1, seed)
    return (v00 * (1.0 - sx) + v10 * sx) * (1.0 - sy) + (v01 * (1.0 - sx) + v11 * sx) * sy


def fbm_tile(size_or_u, v=None, base_x=4, base_y=4, octaves=5, seed=11):
    if v is None:
        u, v = uv_grid(int(size_or_u))
    else:
        u = size_or_u
    total = np.zeros_like(u, dtype=np.float32)
    amp, norm = 0.5, 0.0
    px, py = int(base_x), int(base_y)
    for o in range(octaves):
        total += amp * value_noise_tile(u, v, px, py, seed + o * 37)
        norm += amp
        amp *= 0.5
        px *= 2
        py *= 2
    return total / max(1e-6, norm)


def domain_warp_fbm(size_or_u, v=None, base_x=4, base_y=4, warp=0.16, octaves=5, seed=19):
    if v is None:
        u, v = uv_grid(int(size_or_u))
    else:
        u = size_or_u
    wx = fbm_tile(u, v, base_x, base_y, octaves=3, seed=seed + 101) - 0.5
    wy = fbm_tile(u, v, base_x, base_y, octaves=3, seed=seed + 211) - 0.5
    return fbm_tile(np.mod(u + wx * warp, 1.0), np.mod(v + wy * warp, 1.0), base_x, base_y, octaves=octaves, seed=seed)


def voronoi_tile(size_or_u, v=None, cells=8, seed=43):
    if v is None:
        u, v = uv_grid(int(size_or_u))
    else:
        u = size_or_u
    gx, gy = u * cells, v * cells
    ix, iy = np.floor(gx).astype(np.int64), np.floor(gy).astype(np.int64)
    fx, fy = gx - ix, gy - iy
    min_d = np.full_like(u, 4.0)
    for ox in (-1, 0, 1):
        for oy in (-1, 0, 1):
            cx = (ix + ox) % cells
            cy = (iy + oy) % cells
            rx = ox + _hash2(cx, cy, seed) - fx
            ry = oy + _hash2(cx, cy, seed + 97) - fy
            min_d = np.minimum(min_d, np.hypot(rx, ry))
    return np.clip(min_d, 0.0, 1.0)


def curl_normal_map(size, base_freq=6, seed=71):
    u, v = uv_grid(size)
    eps = 1.0 / float(size)
    hr = domain_warp_fbm(np.mod(u + eps, 1.0), v, base_freq, base_freq, 0.14, 4, seed)
    hl = domain_warp_fbm(np.mod(u - eps, 1.0), v, base_freq, base_freq, 0.14, 4, seed)
    hu = domain_warp_fbm(u, np.mod(v + eps, 1.0), base_freq, base_freq, 0.14, 4, seed)
    hd = domain_warp_fbm(u, np.mod(v - eps, 1.0), base_freq, base_freq, 0.14, 4, seed)
    return np.clip(0.5 + (hr - hl) * 3.8, 0.0, 1.0), np.clip(0.5 + (hu - hd) * 3.8, 0.0, 1.0), np.ones_like(u)


def imbricated_scale_tile(size, cols=10, rows=16, seed=211):
    """Seamless overlapping scale/shingle tiling (generic: dragon/fish/armor/feather patterns)."""
    u, v = uv_grid(size)
    su, sv = u * cols, v * rows
    ri = np.floor(sv)
    fx0 = np.mod(su + 0.5 * np.mod(ri, 2.0), 1.0) - 0.5
    fy0 = np.mod(sv, 1.0)
    d0 = np.hypot(fx0 * 1.15, (fy0 - 0.15) * 0.95)
    fx1 = np.mod(su + 0.5 * np.mod(ri - 1.0, 2.0), 1.0) - 0.5
    d1 = np.hypot(fx1 * 1.15, (fy0 + 0.85) * 0.95)
    s0 = smoothstep(0.62, 0.44, d0) * (0.45 + 0.55 * np.clip(1.0 - d0 * 1.15, 0.0, 1.0)) + np.exp(-(((d0 - 0.48) / 0.055) ** 2)) * 0.55
    s1 = smoothstep(0.62, 0.44, d1) * (0.45 + 0.55 * np.clip(1.0 - d1 * 1.15, 0.0, 1.0)) + np.exp(-(((d1 - 0.48) / 0.055) ** 2)) * 0.55
    micro = fbm_tile(u, v, 8, 12, octaves=3, seed=seed)
    return np.clip(np.maximum(s0, s1) * (0.82 + 0.25 * micro), 0.0, 1.0)


def radial_rune_ring(size, spokes=8, rings=(0.84, 0.64, 0.36), seed=223):
    """Generic concentric geometric summoning/aura circle with zero border bleed."""
    u, v = uv_grid(size)
    dx, dy = u - 0.5, v - 0.5
    r = np.hypot(dx, dy) * 2.0
    ang = np.arctan2(dy, dx)
    n = domain_warp_fbm(u, v, 5, 5, 0.12, 4, seed)
    acc = np.zeros_like(u)
    for idx, rr in enumerate(rings):
        acc += np.exp(-(((r - rr) / (0.022 if idx == 0 else 0.018)) ** 2))
    band = np.exp(-(((r - 0.74) / 0.055) ** 2)) * smoothstep(0.25, 0.78, np.abs(np.sin(ang * spokes)) * np.abs(np.cos(ang * spokes * 2.0 + r * 6.0)))
    swirl = smoothstep(0.32, 0.85, 0.5 + 0.5 * np.sin(ang * 3.0 + r * 11.0 + (n - 0.5) * 2.8)) * smoothstep(0.08, 0.26, r) * (1.0 - smoothstep(0.58, 0.86, r))
    fade = (1.0 - smoothstep(0.86, 0.98, r)) * edge_guard_mask(size)
    return np.clip((acc + band * 0.85 + swirl * 0.58 + np.exp(-((r / 0.26) ** 2)) * 0.55) * fade, 0.0, 1.0)


def star_spark(size):
    u, v = uv_grid(size)
    dx, dy = u - 0.5, v - 0.5
    r = np.hypot(dx, dy) * 2.0
    ang = np.arctan2(dy, dx)
    s4 = (np.abs(np.cos(ang * 2.0)) ** 14) * np.exp(-r * 2.8)
    s8 = (np.abs(np.cos(ang * 4.0)) ** 18) * np.exp(-r * 4.2) * 0.55
    core = np.exp(-((r / 0.14) ** 2)) + np.exp(-((r / 0.36) ** 2)) * 0.45
    return np.clip((core + s4 * 1.15 + s8) * (1.0 - smoothstep(0.76, 0.97, r)) * edge_guard_mask(size), 0.0, 1.0)


def save_rgba_png(path, r, g, b, a):
    h, w = r.shape
    arr = np.stack([r, g, b, a], axis=-1)
    raw_bytes = np.clip(np.rint(arr * 255.0), 0, 255).astype(np.uint8)
    rows = [b"\x00" + raw_bytes[y].tobytes() for y in range(h)]
    def chunk(tag, data):
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    ihdr = struct.pack("!IIBBBBB", w, h, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(b"".join(rows), 6)) + chunk(b"IEND", b"")
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)
    return os.path.abspath(path).replace("\\", "/")
