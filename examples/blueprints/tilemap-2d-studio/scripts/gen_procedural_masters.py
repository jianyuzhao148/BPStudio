"""Generate 100% theme-agnostic procedural fallback terrain textures, props & interactables (offline / smoke testing).

Draws strictly from abstract `role` (`barrier`, `skirt`, `landmark`, `hero_cluster`, `filler_cluster`,
`accent`, `edge_accent`), generic terrain `intValue` (0..4), and `palette` hex colors — zero hardcoded biome names.
"""
from __future__ import annotations

import argparse
import hashlib
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

from style_contract import hex_to_rgb, load_json, load_theme, normalize_prop_role, periodic_fbm, save_json, terrain_slot_hex


def shade_rgb(rgb: tuple[int, int, int], mul: float) -> tuple[int, int, int]:
    return tuple(max(0, min(255, int(round(c * mul)))) for c in rgb)  # type: ignore[return-value]


def mix_rgb(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return tuple(max(0, min(255, int(round(a[i] * (1.0 - t) + b[i] * t)))) for i in range(3))  # type: ignore[return-value]


def make_terrain_texture(t: dict, pal: dict, size: int = 512, seed: int = 101) -> Image.Image:
    base_rgb = hex_to_rgb(terrain_slot_hex(t, pal))
    base = np.array(base_rgb, dtype=np.float32)
    shade = np.array(hex_to_rgb(t.get("shadeHex")) if t.get("shadeHex") else shade_rgb(base_rgb, 0.88), dtype=np.float32)
    accent = np.array(hex_to_rgb(t.get("accentHex")) if t.get("accentHex") else mix_rgb(base_rgb, (255, 255, 255), 0.14), dtype=np.float32)
    iv = int(t.get("intValue", 0))

    n_macro = periodic_fbm(size, base_freq=3, octaves=3, seed=seed)
    n_mid = periodic_fbm(size, base_freq=7, octaves=2, seed=seed + 31)
    col = np.broadcast_to(base, (size, size, 3)).copy()
    col = col * (1.0 - np.clip((0.52 - n_macro) / 0.45, 0, 1)[..., None] * 0.5) + shade * (np.clip((0.52 - n_macro) / 0.45, 0, 1)[..., None] * 0.5)
    col = col * (1.0 - np.clip((n_macro - 0.52) / 0.45, 0, 1)[..., None] * 0.4) + accent * (np.clip((n_macro - 0.52) / 0.45, 0, 1)[..., None] * 0.4)
    col += (n_mid[..., None] - 0.5) * 6.0

    ys, xs = np.mgrid[0:size, 0:size].astype(np.float32) / size
    if iv in (0, 1):  # subtle gentle directional ground ripples
        rip = np.sin(2.0 * math.pi * (ys * 5.0 + xs * 2.0 + n_macro * 1.4)) * 0.5 + 0.5
        col = col * (1.0 - rip[..., None] * 0.12) + accent * (rip[..., None] * 0.12)
    elif iv == 2:  # subtle irregular flagstone joints
        row = np.floor(ys * 4.0)
        gx = np.abs(((xs * 4.0 + (row % 2) * 0.45) % 1.0) - 0.5)
        gy = np.abs((ys * 4.0 % 1.0) - 0.5)
        seam = np.clip((np.maximum(gx, gy) - 0.45) / 0.04, 0, 1)[..., None]
        col = col * (1.0 - seam * 0.24) + shade * (seam * 0.24)
    elif iv == 3:  # soft concentric depth/water waves
        wave = np.sin(2.0 * math.pi * (ys * 4.0 + xs * 1.0 + n_macro * 1.3))
        rip = np.clip((wave - 0.65) / 0.25, 0, 1)[..., None]
        col = col * (1.0 - rip * 0.28) + accent * (rip * 0.28)

    return Image.fromarray(np.clip(col, 0, 255).astype(np.uint8), mode="RGB").filter(ImageFilter.GaussianBlur(radius=1.0))


def make_role_sprite(item: dict, pal: dict, depleted: bool = False) -> Image.Image:
    """Draw a clean isolated matte RGBA sprite driven purely by abstract ecological `role` & `palette`."""
    sid = str(item.get("id", "prop"))
    role = "interactable" if "idlePrompt" in item or "interactType" in item else normalize_prop_role(item)
    variant = hashlib.md5(sid.encode()).digest()[0] % 4

    w, h = 512, 512
    im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    ink = (*hex_to_rgb(pal.get("outlineHex", "#2A4450")), 225)
    bar = hex_to_rgb(pal.get("barrierHex", "#C8CEC4"))
    acc = hex_to_rgb(pal.get("accentHex", "#E09070"))
    haz = hex_to_rgb(pal.get("hazardHex", "#528CA4"))
    mist = hex_to_rgb(pal.get("mistHex", "#78A8B0"))
    path = hex_to_rgb(pal.get("pathHex", "#EFEAD6"))
    ow = 3

    if role == "barrier":
        top_c = (*mix_rgb(bar, path, 0.32), 255)
        fl = (*shade_rgb(bar, 0.86), 255)
        fr = (*mix_rgb(shade_rgb(bar, 0.74), haz, 0.18), 255)
        if variant in (1, 3):
            d.polygon([(58, 240), (140, 295), (295, 290), (288, 428), (112, 422), (62, 370)], fill=fl, outline=ink, width=ow)
            d.polygon([(295, 290), (448, 270), (464, 222), (456, 368), (412, 420), (288, 428)], fill=fr, outline=ink, width=ow)
            d.polygon([(58, 240), (150, 175), (360, 170), (464, 222), (448, 270), (140, 295)], fill=top_c, outline=ink, width=ow)
            d.polygon([(205, 190), (255, 140), (368, 142), (402, 188), (346, 218), (225, 216)], fill=top_c, outline=ink, width=ow)
        else:
            d.polygon([(52, 220), (138, 282), (286, 278), (278, 428), (108, 420), (58, 362)], fill=fl, outline=ink, width=ow)
            d.polygon([(286, 278), (430, 272), (462, 212), (452, 360), (408, 420), (278, 428)], fill=fr, outline=ink, width=ow)
            d.polygon([(52, 220), (146, 152), (368, 146), (462, 212), (430, 272), (138, 282)], fill=top_c, outline=ink, width=ow)
            d.line([(185, 195), (242, 215), (275, 192)], fill=ink, width=3)
    elif role == "landmark":
        st_l = (*mix_rgb(bar, path, 0.28), 255)
        st_r = (*shade_rgb(bar, 0.78), 255)
        if variant % 2 == 0:
            # Ruin arch / gate silhouette
            d.rectangle((112, 180, 176, 424), fill=st_l, outline=ink, width=ow)
            d.rectangle((336, 180, 400, 424), fill=st_r, outline=ink, width=ow)
            d.pieslice((112, 92, 400, 276), 180, 360, fill=st_l, outline=ink, width=ow)
            d.pieslice((176, 152, 336, 280), 180, 360, fill=(0, 0, 0, 0), outline=ink, width=ow)
        else:
            # Fallen pillar / monolith
            d.polygon([(92, 368), (348, 240), (398, 298), (142, 424)], fill=st_l, outline=ink, width=ow)
            d.ellipse((326, 232, 412, 314), fill=st_r, outline=ink, width=ow)
    elif role == "hero_cluster":
        c1 = (*acc, 255)
        c2 = (*mix_rgb(acc, (255, 255, 255), 0.28), 255)
        if variant % 2 == 0:
            for cx, cy, rx, ry in [(256, 235, 92, 56), (178, 298, 68, 42), (334, 304, 66, 40)]:
                d.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=c1, outline=ink, width=ow)
                d.ellipse((cx - rx * 0.6, cy - ry * 0.65, cx + rx * 0.4, cy - ry * 0.1), fill=c2)
            d.rectangle((236, 285, 276, 420), fill=(*shade_rgb(acc, 0.78), 255), outline=ink, width=ow)
        else:
            for tx, ty in [(152, 195), (206, 138), (262, 118), (318, 148), (366, 208)]:
                d.line([(256, 416), (tx, ty)], fill=ink, width=22)
                d.line([(256, 416), (tx, ty)], fill=c1, width=16)
    elif role == "skirt":
        c1 = (*mix_rgb(mist, haz, 0.35), 255)
        c2 = (*mix_rgb(mist, (255, 255, 255), 0.22), 255)
        for bx, tx, ty, bw in [(206, 138, 195, 22), (236, 196, 112, 24), (258, 266, 98, 26), (282, 336, 132, 24), (308, 378, 215, 20)]:
            d.polygon([(bx - bw, 424), (tx, ty), (bx + bw, 424)], fill=c1, outline=ink, width=ow)
            d.polygon([(bx, 424), (tx, ty), (bx + bw // 2, 424)], fill=c2)
    elif role == "filler_cluster":
        c1 = (*mix_rgb(mist, acc, 0.35 if variant % 2 else 0.0), 255)
        for bx, tx, ty, bw in [(188, 142, 268, 20), (228, 202, 205, 22), (262, 268, 188, 24), (298, 336, 225, 22), (332, 376, 280, 18)]:
            d.polygon([(bx - bw, 422), (tx, ty), (bx + bw, 422)], fill=c1, outline=ink, width=ow)
    elif role == "accent":
        sc = (*shade_rgb(bar, 0.88), 255)
        d.polygon([(112, 418), (144, 268), (256, 220), (368, 264), (402, 412)], fill=sc, outline=ink, width=ow)
        d.ellipse((326, 326, 392, 386), fill=(*acc, 255), outline=ink, width=ow)
    elif role == "edge_accent":
        sc = (*shade_rgb(bar, 0.84), 255)
        d.ellipse((152, 338, 298, 418), fill=sc, outline=ink, width=ow)
        d.ellipse((288, 362, 376, 418), fill=(*acc, 255), outline=ink, width=ow)
    else:  # interactable
        if depleted:
            d.ellipse((152, 344, 362, 422), fill=(*shade_rgb(bar, 0.82), 255), outline=ink, width=ow)
            d.ellipse((202, 362, 312, 404), fill=(*shade_rgb(bar, 0.62), 255), outline=ink, width=ow)
        else:
            d.ellipse((142, 292, 372, 420), fill=(*mix_rgb(path, acc, 0.22), 255), outline=ink, width=ow)
            d.ellipse((214, 268, 300, 354), fill=(255, 250, 232, 255), outline=ink, width=ow)

    return im.filter(ImageFilter.SMOOTH)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    args = ap.parse_args()
    cfg = load_json(args.config)

    theme = load_theme(cfg.get("themeId") or cfg.get("presetId") or cfg.get("biomeId"))
    pal = {**theme["palette"], **(cfg.get("palette") or {})}
    terrains = cfg.get("terrains") or theme.get("terrains") or []
    props = cfg.get("props") or theme.get("props") or []
    interactables = cfg.get("interactables") if cfg.get("interactables") is not None else theme.get("interactables", [])

    raw_dir = Path(cfg["rawDir"])
    raw_dir.mkdir(parents=True, exist_ok=True)
    size = int(cfg.get("terrainSize", 512))
    seed = int(cfg.get("seed", 42))

    anchor_path = Path(cfg["anchorPath"]) if cfg.get("anchorPath") else (raw_dir / "style_anchor_proc.png")
    if (cfg.get("generateAnchor", False) or not anchor_path.exists()) and terrains:
        anchor_path.parent.mkdir(parents=True, exist_ok=True)
        make_terrain_texture(terrains[0], pal, 512, seed).resize((768, 432), Image.Resampling.LANCZOS).save(anchor_path)

    written_t = {}
    for i, t in enumerate(terrains):
        out_p = raw_dir / f"terrain_{t['id']}.png"
        if cfg.get("overwrite", False) or not out_p.exists():
            make_terrain_texture(t, pal, size, seed + i * 71).save(out_p)
        written_t[t["id"]] = out_p.as_posix()

    written_p = {}
    for p in props:
        out_p = raw_dir / f"prop_{p['id']}.png"
        if cfg.get("overwrite", False) or not out_p.exists():
            make_role_sprite(p, pal, False).save(out_p)
        written_p[p["id"]] = out_p.as_posix()

    written_i = {}
    for it in interactables:
        iid = it["id"]
        written_i[iid] = {}
        for st in ("idle", "depleted"):
            out_p = raw_dir / f"interact_{iid}_{st}.png"
            if cfg.get("overwrite", False) or not out_p.exists():
                make_role_sprite(it, pal, depleted=(st == "depleted")).save(out_p)
            written_i[iid][st] = out_p.as_posix()

    save_json(cfg["outReportPath"], {
        "mode": "procedural_fallback", "themeId": theme["id"],
        "anchorPath": anchor_path.as_posix(),
        "terrains": written_t, "props": written_p, "interactables": written_i,
    })
    print(f"[procedural] theme={theme['id']} terrains={len(written_t)} props={len(written_p)} interactables={len(written_i)}")


if __name__ == "__main__":
    main()
