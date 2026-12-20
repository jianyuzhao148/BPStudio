"""阶段 3：切分 AI 重绘拼图，用 3D 轮廓与规范色板锁定结果，并输出对比图与量化指标。

用法：blender --background --factory-startup --python-exit-code 1 --python scripts/lock_and_compare.py -- --config <run-config.json>
"""

import json
import os
import shutil
import subprocess
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import sprite_ops as ops  # noqa: E402
from img_io import frame_name, load_config, read_png, write_json, write_png  # noqa: E402


def make_gif(frames_dir, fps, gif_path):
    """系统装有 ffmpeg 时把逐帧对比图合成 GIF；没有则跳过。"""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    pattern = os.path.join(frames_dir, "f%03d.png")
    filters = "split[a][b];[a]palettegen=reserve_transparent=0[p];[b][p]paletteuse"
    cmd = [ffmpeg, "-y", "-loglevel", "error", "-framerate", str(fps), "-i", pattern, "-filter_complex", filters, "-loop", "0", gif_path]
    try:
        subprocess.run(cmd, check=True, timeout=120)
        return gif_path
    except (subprocess.SubprocessError, OSError) as exc:
        print("[WARN] 生成 GIF 失败，已跳过：%s" % exc)
        return None


def main():
    cfg = load_config()
    out_dir = os.path.abspath(cfg["outDir"])
    with open(os.path.join(out_dir, "grids", "manifest.json"), "r", encoding="utf-8") as fh:
        man = json.load(fh)
    count, cols, cell = man["count"], man["cols"], man["cell"]
    bg = cfg.get("background", [1.0, 1.0, 1.0])
    qa = cfg.get("qa", {})
    palette = ops.parse_palette(cfg.get("palette"))
    dil = int(cfg.get("maskDilate", 1))

    restyled = read_png(os.path.abspath(cfg["restyledGrid"]))[..., :3]
    restyled = ops.resize_bilinear(restyled, man["height"], man["width"])
    cells = ops.split_grid(restyled, count, cols, cell)

    base_rgb, base_masks, out_rgba, out_rgb, out_masks = [], [], [], [], []
    ious, spills = [], []
    for i in range(count):
        base = read_png(os.path.join(out_dir, "passes", "base", frame_name(i)))
        alpha = base[..., 3]
        mask = alpha > 0.5
        content = ops.content_mask(cells[i], ops.estimate_background(cells[i], mask, fallback=bg))
        ious.append(ops.iou(content, mask))
        spills.append(float((content & ~ops.dilate(mask, 2)).sum() / max(1, mask.sum())))

        keep = ops.dilate(mask, dil)
        rgb = ops.palette_lock(cells[i], keep, palette)
        a = np.maximum(alpha, ops.soften(keep) * keep)
        rgba = np.concatenate([rgb, a[..., None]], axis=2)
        write_png(os.path.join(out_dir, "frames", "restyled", frame_name(i)), rgba)

        base_rgb.append(ops.composite(base, bg))
        base_masks.append(mask)
        out_rgba.append(rgba)
        out_rgb.append(ops.composite(rgba, bg))
        out_masks.append(keep)

    gap = np.ones((man["height"], 16, 3), dtype=np.float32) * 0.5
    compare = np.concatenate([ops.make_grid(base_rgb, cols, bg), gap, ops.make_grid(out_rgb, cols, bg)], axis=1)
    paths = {
        "compareSheet": os.path.join(out_dir, "compare.png"),
        "restyledSheet": os.path.join(out_dir, "sheet_restyled.png"),
        "sheet3d": man["sheet3d"],
        "framesDir": os.path.join(out_dir, "frames", "restyled"),
    }
    write_png(paths["compareSheet"], compare)
    write_png(paths["restyledSheet"], ops.make_grid(out_rgba, cols, [0.0, 0.0, 0.0, 0.0]))
    pair_dir = os.path.join(out_dir, "compare_frames")
    for i in range(count):
        write_png(os.path.join(pair_dir, frame_name(i)), np.concatenate([base_rgb[i], out_rgb[i]], axis=1))
    paths["compareGif"] = make_gif(pair_dir, int(cfg.get("fps", 12)), os.path.join(out_dir, "compare.gif"))

    flicker_base = ops.mean_frame_change(base_rgb, base_masks)
    flicker_out = ops.mean_frame_change(out_rgb, out_masks)
    ratio = flicker_out / flicker_base if flicker_base > 1e-6 else 0.0
    metrics = {
        "count": count,
        "silhouetteIoU": {"mean": float(np.mean(ious)), "min": float(np.min(ious))},
        "spillRatio": {"mean": float(np.mean(spills)), "max": float(np.max(spills))},
        "flicker": {"base": flicker_base, "restyled": flicker_out, "ratio": ratio},
        "thresholds": {"minIoU": float(qa.get("minIoU", 0.85)), "maxFlickerRatio": float(qa.get("maxFlickerRatio", 2.0))},
        "paths": paths,
    }
    metrics["autoPass"] = bool(
        metrics["silhouetteIoU"]["mean"] >= metrics["thresholds"]["minIoU"]
        and ratio <= metrics["thresholds"]["maxFlickerRatio"]
    )
    write_json(os.path.join(out_dir, "metrics.json"), metrics)
    print("[OK] 轮廓吻合 %.3f · 闪烁倍数 %.2f · 自动判定 %s" % (
        metrics["silhouetteIoU"]["mean"], ratio, "通过" if metrics["autoPass"] else "未通过"))


if __name__ == "__main__":
    main()
