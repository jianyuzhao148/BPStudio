"""阶段 1b：由 Blender 渲染出的多通道帧生成线稿，并拼成供 Comfy 重绘的网格图。

用法：blender --background --factory-startup --python-exit-code 1 --python scripts/prep_controls.py -- --config <run-config.json>
（装有 Pillow 的系统 Python 也可直接运行：python scripts/prep_controls.py --config <run-config.json>）
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import sprite_ops as ops  # noqa: E402
from img_io import frame_name, load_config, read_png, write_json, write_png  # noqa: E402


def main():
    cfg = load_config()
    out_dir = os.path.abspath(cfg["outDir"])
    with open(os.path.join(out_dir, "render-report.json"), "r", encoding="utf-8") as fh:
        report = json.load(fh)
    count = int(report["count"])
    cols = max(1, int(cfg.get("cols", 4)))
    bg = cfg.get("background", [1.0, 1.0, 1.0])
    la = cfg.get("lineart", {})

    base_cells, line_cells, depth_cells, sheet_cells = [], [], [], []
    for i in range(count):
        name = frame_name(i)
        base = read_png(os.path.join(out_dir, "passes", "base", name))
        depth = read_png(os.path.join(out_dir, "passes", "depth", name))
        normal = read_png(os.path.join(out_dir, "passes", "normal", name))
        alpha = base[..., 3]
        line = ops.lineart(
            depth, normal, alpha,
            depth_threshold=float(la.get("depthThreshold", 0.04)),
            normal_threshold=float(la.get("normalThreshold", 0.25)),
            thickness=int(la.get("thickness", 1)),
        )
        write_png(os.path.join(out_dir, "passes", "line", name), line)
        base_cells.append(ops.composite(base, bg))
        line_cells.append(line)
        depth_cells.append(depth[..., :3] * alpha[..., None])
        sheet_cells.append(base)

    grids = os.path.join(out_dir, "grids")
    paths = {
        "baseGrid": os.path.join(grids, "base_grid.png"),
        "lineGrid": os.path.join(grids, "line_grid.png"),
        "depthGrid": os.path.join(grids, "depth_grid.png"),
        "sheet3d": os.path.join(out_dir, "sheet_3d.png"),
    }
    base_grid = ops.make_grid(base_cells, cols, bg)
    write_png(paths["baseGrid"], base_grid)
    write_png(paths["lineGrid"], ops.make_grid(line_cells, cols, [0.0, 0.0, 0.0]))
    write_png(paths["depthGrid"], ops.make_grid(depth_cells, cols, [0.0, 0.0, 0.0]))
    write_png(paths["sheet3d"], ops.make_grid(sheet_cells, cols, [0.0, 0.0, 0.0, 0.0]))

    manifest = dict(paths)
    manifest.update({
        "count": count,
        "cols": cols,
        "rows": (count + cols - 1) // cols,
        "cell": int(report["cell"]),
        "width": int(base_grid.shape[1]),
        "height": int(base_grid.shape[0]),
    })
    write_json(os.path.join(grids, "manifest.json"), manifest)
    print("[OK] 已生成 %d 帧线稿与 %dx%d 控制拼图" % (count, manifest["width"], manifest["height"]))


if __name__ == "__main__":
    main()
