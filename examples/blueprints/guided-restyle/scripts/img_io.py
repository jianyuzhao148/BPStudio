"""PNG 读写与配置加载：优先使用 Pillow，缺失时回退到 Blender 内置的 bpy（在 blender --background 下运行）。"""

import json
import os
import sys

import numpy as np

try:
    from PIL import Image as _PIL
except ImportError:  # Blender 内置 Python 通常没有 Pillow
    _PIL = None


def read_png(path):
    """读取为 float32 RGBA、0~1、行序自上而下。"""
    if _PIL is not None:
        with _PIL.open(path) as im:
            return np.asarray(im.convert("RGBA"), dtype=np.float32) / 255.0
    import bpy
    img = bpy.data.images.load(os.path.abspath(path), check_existing=False)
    try:
        w, h = img.size
        px = np.empty(w * h * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        return px.reshape(h, w, 4)[::-1].copy()
    finally:
        bpy.data.images.remove(img)


def write_png(path, arr):
    """写出 RGB 或 RGBA 数组（0~1）。"""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    arr = np.clip(arr, 0.0, 1.0).astype(np.float32)
    if arr.shape[2] == 3:
        arr = np.concatenate([arr, np.ones(arr.shape[:2] + (1,), dtype=np.float32)], axis=2)
    if _PIL is not None:
        _PIL.fromarray((arr * 255.0 + 0.5).astype(np.uint8), "RGBA").save(path)
        return
    import bpy
    h, w = arr.shape[:2]
    img = bpy.data.images.new(os.path.basename(path), w, h, alpha=True)
    try:
        img.alpha_mode = "STRAIGHT"
        img.pixels.foreach_set(arr[::-1].ravel())
        img.filepath_raw = os.path.abspath(path)
        img.file_format = "PNG"
        img.save()
    finally:
        bpy.data.images.remove(img)


def load_config():
    """从命令行 `-- --config <路径>`（或 `--config <路径>`）读取实验配置。"""
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    if "--config" not in argv:
        raise RuntimeError("缺少参数：--config <run-config.json>")
    path = argv[argv.index("--config") + 1]
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def frame_name(index):
    return "f%03d.png" % index


def write_json(path, doc):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=2)
