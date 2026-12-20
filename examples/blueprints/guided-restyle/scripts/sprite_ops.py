"""3D 引导重绘实验的纯 numpy 图像运算（无 I/O，可在系统 Python 或 Blender 内置 Python 中运行）。

所有图像均为 float32、取值 0~1、行序自上而下的 HxWxC 数组。
"""

import numpy as np


def _grad_mag(channel):
    """Sobel 梯度幅值（边缘复制填充，无需 scipy）。"""
    p = np.pad(channel, 1, mode="edge")
    gx = (p[:-2, 2:] + 2 * p[1:-1, 2:] + p[2:, 2:]) - (p[:-2, :-2] + 2 * p[1:-1, :-2] + p[2:, :-2])
    gy = (p[2:, :-2] + 2 * p[2:, 1:-1] + p[2:, 2:]) - (p[:-2, :-2] + 2 * p[:-2, 1:-1] + p[:-2, 2:])
    return np.sqrt(gx * gx + gy * gy) / 4.0


def dilate(mask, radius):
    """布尔遮罩按方形邻域膨胀 radius 像素。"""
    out = mask.copy()
    if radius <= 0:
        return out
    h, w = mask.shape
    p = np.pad(mask, radius, mode="constant", constant_values=False)
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            out |= p[radius + dy:radius + dy + h, radius + dx:radius + dx + w]
    return out


def soften(mask):
    """3×3 均值把硬遮罩变成柔和边缘的 alpha。"""
    m = mask.astype(np.float32)
    p = np.pad(m, 1, mode="edge")
    h, w = m.shape
    acc = np.zeros_like(m)
    for dy in range(3):
        for dx in range(3):
            acc += p[dy:dy + h, dx:dx + w]
    return acc / 9.0


def lineart(depth, normal, alpha, depth_threshold=0.04, normal_threshold=0.25, thickness=1):
    """由深度、法线与轮廓推导线稿：返回黑底白线的 HxWx3（ControlNet lineart 约定）。"""
    inside = alpha > 0.5
    depth_edges = _grad_mag(depth[..., 0]) > depth_threshold
    normal_grad = np.max(np.stack([_grad_mag(normal[..., c]) for c in range(3)]), axis=0)
    normal_edges = normal_grad > normal_threshold
    silhouette = _grad_mag(alpha) > 0.3
    edges = ((depth_edges | normal_edges) & inside) | silhouette
    if thickness > 1:
        edges = dilate(edges, thickness - 1)
    out = np.zeros(alpha.shape + (3,), dtype=np.float32)
    out[edges] = 1.0
    return out


def composite(rgba, background):
    """把 RGBA 合成到纯色背景，返回 RGB。"""
    bg = np.asarray(background, dtype=np.float32).reshape(1, 1, 3)
    a = rgba[..., 3:4]
    return rgba[..., :3] * a + bg * (1.0 - a)


def make_grid(cells, cols, fill):
    """把同尺寸单元格按行优先拼成网格，空位填充 fill。"""
    h, w, c = cells[0].shape
    rows = (len(cells) + cols - 1) // cols
    grid = np.empty((rows * h, cols * w, c), dtype=np.float32)
    grid[...] = np.asarray(fill, dtype=np.float32).reshape(1, 1, -1)[..., :c]
    for i, cell in enumerate(cells):
        r, k = divmod(i, cols)
        grid[r * h:(r + 1) * h, k * w:(k + 1) * w] = cell
    return grid


def split_grid(grid, count, cols, cell):
    """按网格切回 count 个 cell×cell 单元格。"""
    out = []
    for i in range(count):
        r, k = divmod(i, cols)
        out.append(grid[r * cell:(r + 1) * cell, k * cell:(k + 1) * cell].copy())
    return out


def resize_bilinear(img, height, width):
    """双线性缩放（用于重绘结果尺寸与拼图不一致时对齐）。"""
    h, w = img.shape[:2]
    if (h, w) == (height, width):
        return img
    ys = np.clip((np.arange(height) + 0.5) * h / height - 0.5, 0, h - 1)
    xs = np.clip((np.arange(width) + 0.5) * w / width - 0.5, 0, w - 1)
    y0 = np.floor(ys).astype(int)
    x0 = np.floor(xs).astype(int)
    y1 = np.minimum(y0 + 1, h - 1)
    x1 = np.minimum(x0 + 1, w - 1)
    fy = (ys - y0)[:, None, None]
    fx = (xs - x0)[None, :, None]
    top = img[y0][:, x0] * (1 - fx) + img[y0][:, x1] * fx
    bottom = img[y1][:, x0] * (1 - fx) + img[y1][:, x1] * fx
    return (top * (1 - fy) + bottom * fy).astype(np.float32)


def parse_palette(hex_list):
    """['#aabbcc', ...] → Nx3 数组；空列表返回 None。"""
    colors = []
    for item in hex_list or []:
        s = str(item).strip().lstrip("#")
        if len(s) == 6:
            colors.append([int(s[i:i + 2], 16) / 255.0 for i in (0, 2, 4)])
    return np.asarray(colors, dtype=np.float32) if colors else None


def palette_lock(rgb, mask, palette):
    """把遮罩内像素映射到最近的规范色板颜色。"""
    if palette is None:
        return rgb
    out = rgb.copy()
    px = rgb[mask]
    dist = ((px[:, None, :] - palette[None, :, :]) ** 2).sum(axis=2)
    out[mask] = palette[np.argmin(dist, axis=1)]
    return out


def content_mask(rgb, background, tolerance=0.12):
    """AI 输出里与背景色差异明显的像素，视为角色内容；开运算去掉背景噪点。"""
    bg = np.asarray(background, dtype=np.float32).reshape(1, 1, 3)
    raw = np.abs(rgb - bg).max(axis=2) > tolerance
    return dilate(~dilate(~raw, 1), 1)


def estimate_background(rgb, silhouette, margin=6, fallback=(1.0, 1.0, 1.0)):
    """AI 可能把纯白背景画成米色或浅灰：取轮廓外 margin 像素以外区域的中位色作为背景色。"""
    outside = ~dilate(silhouette, margin)
    if outside.sum() < 64:
        return np.asarray(fallback, dtype=np.float32)
    return np.median(rgb[outside], axis=0).astype(np.float32)


def iou(a, b):
    union = np.logical_or(a, b).sum()
    return float(np.logical_and(a, b).sum() / union) if union else 1.0


def mean_frame_change(frames, masks):
    """相邻帧在角色区域内的平均像素变化（循环动作含首尾相接）。"""
    if len(frames) < 2:
        return 0.0
    diffs = []
    for i in range(len(frames)):
        j = (i + 1) % len(frames)
        region = masks[i] | masks[j]
        if region.any():
            diffs.append(float(np.abs(frames[i][..., :3] - frames[j][..., :3])[region].mean()))
    return float(np.mean(diffs)) if diffs else 0.0
