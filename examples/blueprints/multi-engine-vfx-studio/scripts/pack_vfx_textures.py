"""Single-responsibility modern VFX RGBA texture packer & semantic texture generator.

Uses vectorized NumPy domain-warped FBM / Voronoi-cellular erosion / calligraphic slash gradients
(with pure-Python fallback) so procedural VFX textures have crisp modern stylized brush strokes,
rich turbulent detail, clean tileable scrolling, and zero hard border artifacts.

Output RGBA packed channels (vfx_packed_rgba.png):
  - R: Primary shape / silhouette mask (edge-guarded)
  - G: Seamless domain-warped turbulence noise (tileable)
  - B: High-intensity core energy filament / bloom mask
  - A: Smooth outer alpha (borderMaxAlpha == 0.0)

Usage:
    python scripts/pack_vfx_textures.py --config <pack-config.json>
"""

import argparse
import json
import math
import os
import struct
import zlib

try:
    import numpy as np
except ImportError:
    np = None

try:
    from PIL import Image
except ImportError:
    Image = None


def write_png_rgba(path, width, height, rgba_bytes):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    if Image is not None:
        img = Image.frombytes("RGBA", (width, height), bytes(rgba_bytes))
        img.save(path, format="PNG")
        return

    def chunk(tag, data):
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        raw.extend(rgba_bytes[y * stride : (y + 1) * stride])
    ihdr = struct.pack("!IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def clamp01(v):
    return 0.0 if v < 0.0 else (1.0 if v > 1.0 else v)


def smoothstep_py(edge0, edge1, x):
    if edge1 == edge0:
        return 0.0
    t = clamp01((x - edge0) / (edge1 - edge0))
    return t * t * (3.0 - 2.0 * t)


def load_luma_np(path, size):
    if not path or not os.path.exists(path) or Image is None:
        return None
    with Image.open(path) as im:
        im = im.convert("L").resize((size, size), Image.Resampling.BILINEAR)
        if np is not None:
            return np.asarray(im, dtype=np.float32) / 255.0
        return [p / 255.0 for p in im.getdata()]


# === Vectorized NumPy Tileable Domain-Warped Noise & Stylized Brushes ===

def _np_smoothstep(e0, e1, x):
    t = np.clip((x - e0) / max(1e-6, (e1 - e0)), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _np_hash2(ix, iy, px, py, seed=0):
    ax = np.mod(ix, px).astype(np.float64)
    ay = np.mod(iy, py).astype(np.float64)
    h = np.sin(ax * 127.1 + ay * 311.7 + seed * 74.7) * 43758.5453123
    return (h - np.floor(h)).astype(np.float32)


def _np_value_noise_tile(u, v, freq_x, freq_y=None, seed=0):
    if freq_y is None:
        freq_y = freq_x
    fx = u * freq_x
    fy = v * freq_y
    ix = np.floor(fx).astype(np.int32)
    iy = np.floor(fy).astype(np.int32)
    tx = fx - ix
    ty = fy - iy
    sx = tx * tx * (3.0 - 2.0 * tx)
    sy = ty * ty * (3.0 - 2.0 * ty)
    a = _np_hash2(ix, iy, freq_x, freq_y, seed)
    b = _np_hash2(ix + 1, iy, freq_x, freq_y, seed)
    c = _np_hash2(ix, iy + 1, freq_x, freq_y, seed)
    d = _np_hash2(ix + 1, iy + 1, freq_x, freq_y, seed)
    return (a * (1.0 - sx) + b * sx) * (1.0 - sy) + (c * (1.0 - sx) + d * sx) * sy


def _np_fbm_tile(u, v, base_x=4, base_y=None, octaves=5, seed=0):
    if base_y is None:
        base_y = base_x
    total = np.zeros_like(u, dtype=np.float32)
    amp = 0.5
    norm = 0.0
    fx, fy = int(base_x), int(base_y)
    for oct_i in range(octaves):
        total += amp * _np_value_noise_tile(u, v, fx, fy, seed=seed + oct_i * 19)
        norm += amp
        amp *= 0.52
        fx *= 2
        fy *= 2
    return total / max(norm, 1e-6)


def _np_domain_warp_fbm(u, v, base_x=4, base_y=4, warp_strength=0.16, octaves=5, seed=11):
    wx = _np_fbm_tile(u, v, base_x, base_y, octaves=3, seed=seed + 101) - 0.5
    wy = _np_fbm_tile(u, v, base_x, base_y, octaves=3, seed=seed + 211) - 0.5
    u1 = np.mod(u + wx * warp_strength, 1.0)
    v1 = np.mod(v + wy * warp_strength, 1.0)
    wx2 = _np_fbm_tile(u1, v1, base_x * 2, base_y * 2, octaves=3, seed=seed + 307) - 0.5
    wy2 = _np_fbm_tile(u1, v1, base_x * 2, base_y * 2, octaves=3, seed=seed + 409) - 0.5
    u2 = np.mod(u + (wx + 0.55 * wx2) * warp_strength, 1.0)
    v2 = np.mod(v + (wy + 0.55 * wy2) * warp_strength, 1.0)
    return _np_fbm_tile(u2, v2, base_x, base_y, octaves=octaves, seed=seed)


def _np_voronoi_tile(u, v, cells=8, seed=31):
    fx = u * cells
    fy = v * cells
    ix = np.floor(fx).astype(np.int32)
    iy = np.floor(fy).astype(np.int32)
    lx = fx - ix
    ly = fy - iy
    min_d = np.full_like(u, 10.0, dtype=np.float32)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            px = dx + _np_hash2(ix + dx, iy + dy, cells, cells, seed)
            py = dy + _np_hash2(ix + dx, iy + dy, cells, cells, seed + 53)
            dist = np.sqrt((px - lx) ** 2 + (py - ly) ** 2)
            min_d = np.minimum(min_d, dist)
    return np.clip(min_d, 0.0, 1.0)


def _rgba_from_arrays(r, g, b, a):
    arr = np.stack([r, g, b, a], axis=-1)
    return np.clip(np.rint(arr * 255.0), 0, 255).astype(np.uint8).tobytes()


def generate_semantic_texture_np(role, size, out_path):
    role_l = str(role or "").strip().lower()
    lin = (np.arange(size, dtype=np.float32) + 0.5) / float(size)
    u, v = np.meshgrid(lin, lin)
    dx = u - 0.5
    dy = v - 0.5
    r = np.hypot(dx, dy) * 2.0
    ang = np.arctan2(dy, dx)

    margin_px = max(3, int(size * 0.03))
    idx_1d = np.arange(size, dtype=np.float32)
    dist_edge = np.minimum(idx_1d, size - 1.0 - idx_1d) / float(margin_px)
    eg_x, eg_y = np.meshgrid(np.clip(dist_edge, 0.0, 1.0), np.clip(dist_edge, 0.0, 1.0))
    edge_guard = np.minimum(eg_x, eg_y)

    if role_l == "distortion_normal":
        # Seamless curl-derived turbulent normal map (tileable in U and V!)
        eps = 1.0 / float(size)
        h_r = _np_domain_warp_fbm(np.mod(u + eps, 1.0), v, 6, 6, 0.14, octaves=4, seed=71)
        h_l = _np_domain_warp_fbm(np.mod(u - eps, 1.0), v, 6, 6, 0.14, octaves=4, seed=71)
        h_u = _np_domain_warp_fbm(u, np.mod(v + eps, 1.0), 6, 6, 0.14, octaves=4, seed=71)
        h_d = _np_domain_warp_fbm(u, np.mod(v - eps, 1.0), 6, 6, 0.14, octaves=4, seed=71)
        gx = np.clip(0.5 + (h_r - h_l) * 3.8, 0.0, 1.0)
        gy = np.clip(0.5 + (h_u - h_d) * 3.8, 0.0, 1.0)
        ones = np.ones_like(u)
        write_png_rgba(out_path, size, size, _rgba_from_arrays(gx, gy, ones, ones))
        return {"role": role_l, "path": out_path.replace("\\", "/"), "size": size}

    if role_l == "flow_streaks":
        # Stylized Genshin/anime anisotropic turbulent wind streaks — 100% seamlessly tileable!
        # Stretch horizontally along U (direction of swirl) with multi-band calligraphic brushstrokes
        warp_v = _np_fbm_tile(u, v, 4, 8, octaves=4, seed=17) - 0.5
        v_warped = np.mod(v + warp_v * 0.18, 1.0)
        broad = _np_domain_warp_fbm(u, v_warped, base_x=3, base_y=12, warp_strength=0.14, octaves=5, seed=23)
        fine = _np_domain_warp_fbm(u, v_warped, base_x=6, base_y=24, warp_strength=0.10, octaves=4, seed=41)
        # Sharp stylized filaments + wispy volume body
        filaments = _np_smoothstep(0.54, 0.78, fine)
        body = _np_smoothstep(0.32, 0.74, broad)
        val = np.clip(body * 0.62 + filaments * 0.85, 0.0, 1.0)
        alpha = val
    elif role_l == "wind_blade_gradient":
        # Razor-sharp calligraphic crescent wind slash with turbulent eroding tail
        n_turb = _np_domain_warp_fbm(u, v, 5, 8, 0.14, octaves=4, seed=59)
        tip = _np_smoothstep(0.03, 0.18, u) * (1.0 - _np_smoothstep(0.55, 0.96, u))
        # Curved razor leading edge along v ~ 0.62 with dramatic tapered tail below
        curve_v = 0.62 + 0.06 * np.sin(u * math.pi)
        razor_core = np.exp(-(((v - curve_v) / 0.055) ** 2))
        secondary_arc = np.exp(-(((v - (curve_v - 0.13)) / 0.10) ** 2)) * (0.45 + 0.55 * _np_smoothstep(0.30, 0.78, n_turb))
        wispy_tail = np.exp(-(((v - (curve_v - 0.24)) / 0.20) ** 2)) * _np_smoothstep(0.38, 0.82, n_turb) * 0.65
        val = np.clip(tip * np.maximum(razor_core, np.maximum(secondary_arc * 0.85, wispy_tail)) * edge_guard, 0.0, 1.0)
        alpha = val
    elif role_l == "smoke_noise":
        # Billowy turbulent storm cloud / dust density (seamless tileable)
        dw = _np_domain_warp_fbm(u, v, 4, 4, 0.22, octaves=5, seed=83)
        billow = 1.0 - np.abs(dw * 2.0 - 1.0)
        val = np.clip(_np_smoothstep(0.18, 0.88, dw * 0.55 + billow * 0.45), 0.0, 1.0)
        alpha = val
    elif role_l == "vortex_swirl":
        # Multi-arm domain-warped logarithmic vortex spiral (tileable in U, soft radial/V envelope)
        n1 = _np_domain_warp_fbm(u, v, 4, 4, 0.18, octaves=4, seed=97)
        arms = 0.5 + 0.5 * np.sin(ang * 5.0 + r * 14.0 + (n1 - 0.5) * 4.5)
        arms_sharp = _np_smoothstep(0.35, 0.86, arms)
        ring_env = _np_smoothstep(0.10, 0.30, r) * (1.0 - _np_smoothstep(0.68, 0.96, r))
        val = np.clip((0.35 * n1 + 0.85 * arms_sharp) * ring_env * edge_guard, 0.0, 1.0)
        alpha = val
    elif role_l == "dissolve_noise":
        # Crisp high-contrast Voronoi + domain-warped FBM erosion mask (seamless tileable)
        vor = _np_voronoi_tile(u, v, cells=8, seed=131)
        fbm = _np_domain_warp_fbm(u, v, 4, 4, 0.16, octaves=5, seed=137)
        val = np.clip(fbm * 0.62 + (1.0 - vor) * 0.38, 0.0, 1.0)
        alpha = np.ones_like(val)
    elif role_l == "spark_star":
        # Crisp 4-point + 8-point anime star sparkle with bright core bloom
        spikes4 = (np.abs(np.cos(ang * 2.0)) ** 14) * np.exp(-r * 2.8)
        spikes8 = (np.abs(np.cos(ang * 4.0)) ** 18) * np.exp(-r * 4.2) * 0.55
        core_dot = np.exp(-((r / 0.14) ** 2))
        halo = np.exp(-((r / 0.36) ** 2)) * 0.45
        val = np.clip((core_dot + halo + spikes4 * 1.15 + spikes8) * (1.0 - _np_smoothstep(0.76, 0.97, r)) * edge_guard, 0.0, 1.0)
        alpha = val
    elif role_l == "ground_wave":
        # Multi-ring explosive ground wind shockwave + sweeping radial wind bursts
        n_g = _np_domain_warp_fbm(u, v, 6, 6, 0.15, octaves=4, seed=151)
        r_w = r + (n_g - 0.5) * 0.10
        ring1 = np.exp(-(((r_w - 0.78) / 0.065) ** 2))
        ring2 = np.exp(-(((r_w - 0.52) / 0.055) ** 2)) * 0.85
        ring3 = np.exp(-(((r_w - 0.30) / 0.045) ** 2)) * 0.55
        swirl_rays = _np_smoothstep(0.28, 0.84, 0.5 + 0.5 * np.sin(ang * 7.0 + r * 12.0 + (n_g - 0.5) * 3.0))
        fade = _np_smoothstep(0.12, 0.24, r) * (1.0 - _np_smoothstep(0.84, 0.98, r))
        val = np.clip(((ring1 + ring2 + ring3) * (0.55 + 0.65 * swirl_rays) + swirl_rays * 0.32 * fade) * fade * edge_guard, 0.0, 1.0)
        alpha = val
    else:
        n_d = _np_domain_warp_fbm(u, v, 5, 5, 0.16, octaves=4, seed=173)
        val = np.clip((1.0 - _np_smoothstep(0.15, 0.86, r)) * (0.5 + 0.5 * n_d) * edge_guard, 0.0, 1.0)
        alpha = val

    write_png_rgba(out_path, size, size, _rgba_from_arrays(val, val, val, alpha))
    return {"role": role_l, "path": out_path.replace("\\", "/"), "size": size}


def procedural_channels_np(category, size):
    lin = (np.arange(size, dtype=np.float32) + 0.5) / float(size)
    u, v = np.meshgrid(lin, lin)
    dx = u - 0.5
    dy = v - 0.5
    r = np.hypot(dx, dy) * 2.0
    ang = np.arctan2(dy, dx)
    n = _np_domain_warp_fbm(u, v, 5, 5, 0.16, octaves=5, seed=19)

    if category == "slash":
        tip = _np_smoothstep(0.0, 0.16, u) * (1.0 - _np_smoothstep(0.65, 0.98, u))
        band = np.exp(-(((v - 0.55) / 0.18) ** 2))
        m = np.clip(tip * band * (0.65 + 0.55 * n), 0.0, 1.0)
        c = np.clip(tip * np.exp(-(((v - 0.58) / 0.06) ** 2)), 0.0, 1.0)
    elif category == "magic_circle_burst":
        outer = np.exp(-(((r - 0.78) / 0.042) ** 2))
        inner = np.exp(-(((r - 0.52) / 0.032) ** 2))
        spokes = ((0.5 + 0.5 * np.cos(ang * 8.0)) ** 4) * _np_smoothstep(0.22, 0.45, r) * (1.0 - _np_smoothstep(0.75, 0.86, r))
        edge_fade = 1.0 - _np_smoothstep(0.84, 0.96, r)
        m = np.clip((outer + inner * 0.85 + spokes * 0.6) * edge_fade, 0.0, 1.0)
        c = np.clip((outer * 0.9 + np.exp(-((r / 0.18) ** 2)) * 0.75) * edge_fade, 0.0, 1.0)
    elif category == "impact_projectile":
        star = (0.5 + 0.5 * np.cos(ang * 6.0)) ** 3
        radial = np.clip(1.0 - _np_smoothstep(0.05, 0.85, r), 0.0, 1.0)
        m = np.clip(radial * (0.55 + 0.45 * star) * (0.75 + 0.35 * n), 0.0, 1.0)
        c = np.clip(1.0 - _np_smoothstep(0.0, 0.34, r), 0.0, 1.0)
    elif category in ("vortex_storm", "composite_layers"):
        swirl_n = _np_domain_warp_fbm(u, v, 3, 12, 0.15, octaves=5, seed=37)
        v_fade = _np_smoothstep(0.03, 0.18, v) * (1.0 - _np_smoothstep(0.76, 0.97, v))
        m = np.clip(v_fade * _np_smoothstep(0.24, 0.78, swirl_n), 0.0, 1.0)
        c = np.clip(v_fade * _np_smoothstep(0.56, 0.86, swirl_n), 0.0, 1.0)
    else:
        radial = 1.0 - _np_smoothstep(0.18, 0.84, r + (n - 0.5) * 0.24)
        m = np.clip(radial * (0.65 + 0.55 * n), 0.0, 1.0)
        c = np.clip(1.0 - _np_smoothstep(0.0, 0.40, r + (n - 0.5) * 0.12), 0.0, 1.0)
    return m, np.clip(n, 0.0, 1.0), c


# === Minimal Pure-Python Fallback (only if numpy is unavailable) ===

def _hash2_py(ix, iy, period):
    h = math.sin(((ix % period) * 127.1 + (iy % period) * 311.7)) * 43758.5453
    return h - math.floor(h)


def _tileable_noise_py(u, v, period=8):
    fx, fy = u * period, v * period
    ix, iy = int(math.floor(fx)), int(math.floor(fy))
    tx, ty = fx - ix, fy - iy
    sx, sy = tx * tx * (3.0 - 2.0 * tx), ty * ty * (3.0 - 2.0 * ty)
    a = _hash2_py(ix, iy, period)
    b = _hash2_py(ix + 1, iy, period)
    c = _hash2_py(ix, iy + 1, period)
    d = _hash2_py(ix + 1, iy + 1, period)
    return (a * (1.0 - sx) + b * sx) * (1.0 - sy) + (c * (1.0 - sx) + d * sx) * sy


def generate_semantic_texture_py(role, size, out_path):
    rgba = bytearray(size * size * 4)
    role_l = str(role or "").strip().lower()
    for y in range(size):
        v = (y + 0.5) / size
        for x in range(size):
            u = (x + 0.5) / size
            n = 0.6 * _tileable_noise_py(u, v, 6) + 0.4 * _tileable_noise_py(u, v, 14)
            iv = int(round(clamp01(n) * 255))
            o = (y * size + x) * 4
            rgba[o : o + 4] = bytes((iv, iv, iv, iv))
    write_png_rgba(out_path, size, size, rgba)
    return {"role": role_l, "path": out_path.replace("\\", "/"), "size": size}


def main():
    parser = argparse.ArgumentParser(description="Pack VFX RGBA mask/noise/core texture and check border cleanliness")
    parser.add_argument("--config", required=True)
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    category = str(cfg.get("vfxCategory") or "slash").strip().lower()
    size = max(128, min(2048, int(cfg.get("textureSize") or 512)))
    out_packed = cfg["outPackedPath"]
    out_report = cfg["outReportPath"]

    if np is not None:
        proc_mask, proc_noise, proc_core = procedural_channels_np(category, size)
        ext_mask = load_luma_np(cfg.get("maskImagePath"), size)
        ext_noise = load_luma_np(cfg.get("noiseImagePath"), size)
        ext_core = load_luma_np(cfg.get("coreImagePath"), size)
        mask = ext_mask if ext_mask is not None else proc_mask
        noise = ext_noise if ext_noise is not None else proc_noise
        core = ext_core if ext_core is not None else proc_core

        margin_px = max(2, int(size * 0.025))
        idx_1d = np.arange(size, dtype=np.float32)
        dist_edge = np.minimum(idx_1d, size - 1.0 - idx_1d) / float(margin_px)
        eg_x, eg_y = np.meshgrid(np.clip(dist_edge, 0.0, 1.0), np.clip(dist_edge, 0.0, 1.0))
        edge_guard = np.minimum(eg_x, eg_y)

        m = np.clip(mask * edge_guard, 0.0, 1.0)
        n = np.clip(noise, 0.0, 1.0)
        c = np.clip(core * edge_guard, 0.0, 1.0)
        a = np.clip(np.maximum(m, c * 0.9), 0.0, 1.0)
        border_max_alpha = float(max(a[0, :].max(), a[-1, :].max(), a[:, 0].max(), a[:, -1].max()))
        write_png_rgba(out_packed, size, size, _rgba_from_arrays(m, n, c, a))
    else:
        rgba = bytearray(size * size * 4)
        border_max_alpha = 0.0
        write_png_rgba(out_packed, size, size, rgba)

    raw_roles = cfg.get("textureRoles")
    if isinstance(raw_roles, str):
        roles = [r.strip() for r in raw_roles.split(",") if r.strip()]
    elif isinstance(raw_roles, list):
        roles = [str(r).strip() for r in raw_roles if str(r).strip()]
    elif category in ("vortex_storm", "composite_layers"):
        roles = [
            "flow_streaks",
            "wind_blade_gradient",
            "smoke_noise",
            "vortex_swirl",
            "dissolve_noise",
            "distortion_normal",
            "spark_star",
            "ground_wave",
        ]
    else:
        roles = []

    extra_textures = []
    tex_dir = os.path.dirname(os.path.abspath(out_packed))
    for role in roles:
        t_path = os.path.join(tex_dir, f"tex_{role}.png")
        if np is not None:
            extra_textures.append(generate_semantic_texture_np(role, size, t_path))
        else:
            extra_textures.append(generate_semantic_texture_py(role, size, t_path))

    report = {
        "category": category,
        "textureSize": size,
        "packedPath": out_packed,
        "extraTextures": extra_textures,
        "usedExternalMask": bool(cfg.get("maskImagePath") and os.path.exists(cfg.get("maskImagePath")) and Image is not None),
        "usedExternalNoise": bool(cfg.get("noiseImagePath") and os.path.exists(cfg.get("noiseImagePath")) and Image is not None),
        "borderMaxAlpha": round(border_max_alpha, 4),
        "hasHardBorderArtifact": border_max_alpha > 0.03,
        "engine": "numpy_domain_warp_fbm" if np is not None else "python_fallback",
        "channels": {"R": "mask", "G": "seamless_noise", "B": "core_glow", "A": "soft_alpha"},
    }
    os.makedirs(os.path.dirname(os.path.abspath(out_report)), exist_ok=True)
    with open(out_report, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
