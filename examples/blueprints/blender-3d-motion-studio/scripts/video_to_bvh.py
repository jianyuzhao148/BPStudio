"""Headless video-to-3D-motion extractor outputting Mixamo-compatible 22-bone BVH.

Supports multiple pluggable backends (`--backend` / `config.backend`):
  - `auto`:           Direct passthrough for .bvh/.fbx/.glb -> `smpl_npz` for .npz/.pt ->
                      `custom_cmd` if provided -> `rtmw3d` (if rtmlib installed) ->
                      `mediapipe` (if mediapipe installed) -> actionable error JSON.
  - `rtmw3d`:         Local pure-ONNX Wholebody3d (YOLOX HumanArt + RTMW3D-x, 133 3D keypoints
                      covering body, feet, and hands; works on real video & anime/3D renders).
  - `mediapipe`:      Optional MediaPipe Pose Landmarker / mp.solutions.pose 33 3D landmarks.
  - `smpl_npz`:       Direct converter for GVHMR / WHAM / HMR2 / AMASS `.npz` (or `.pt`)
                      SMPL `global_orient` + `body_pose` + `transl` files.
  - `custom_cmd`:     Runs an external CLI command template (e.g. GVHMR/WHAM/SAM-3D-Body)
                      with `{video}`, `{out_bvh}`, `{out_dir}`, `{fps}`, `{start_sec}`, `{end_sec}`.
  - `keypoints_json`: Deterministic canonical 3D-keypoint JSON input for offline tests/adapters.

Outputs:
  - Standard Mixamo Y-up, +Z-forward, +X-character-left T-pose 22-bone BVH (`ZXY` Euler)
  - Cached copy + `.meta.json` under `inputs/video-mocap-cache/` for instant reuse in Track 1
  - Diagnostic 3x2 skeleton-overlay preview PNG (`previewPath`)
  - Structured JSON report (`outReport`)

Usage:
    python scripts/video_to_bvh.py --config <video-mocap-config.json>
    python scripts/video_to_bvh.py --video dance.mp4 --out-bvh out.bvh --out-report out.json
"""

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time

import numpy as np


# Standard 22-bone Mixamo T-pose hierarchy (meters, Y-up, +Z forward, +X character-left)
BVH_JOINTS = [
    ("mixamorig:Hips", None, (0.0, 0.95, 0.0)),
    ("mixamorig:Spine", "mixamorig:Hips", (0.0, 0.12, 0.0)),
    ("mixamorig:Spine1", "mixamorig:Spine", (0.0, 0.14, 0.0)),
    ("mixamorig:Spine2", "mixamorig:Spine1", (0.0, 0.16, 0.0)),
    ("mixamorig:Neck", "mixamorig:Spine2", (0.0, 0.13, 0.0)),
    ("mixamorig:Head", "mixamorig:Neck", (0.0, 0.09, 0.0)),
    ("mixamorig:LeftShoulder", "mixamorig:Spine2", (0.06, 0.09, 0.0)),
    ("mixamorig:LeftArm", "mixamorig:LeftShoulder", (0.12, 0.0, 0.0)),
    ("mixamorig:LeftForeArm", "mixamorig:LeftArm", (0.27, 0.0, 0.0)),
    ("mixamorig:LeftHand", "mixamorig:LeftForeArm", (0.25, 0.0, 0.0)),
    ("mixamorig:RightShoulder", "mixamorig:Spine2", (-0.06, 0.09, 0.0)),
    ("mixamorig:RightArm", "mixamorig:RightShoulder", (-0.12, 0.0, 0.0)),
    ("mixamorig:RightForeArm", "mixamorig:RightArm", (-0.27, 0.0, 0.0)),
    ("mixamorig:RightHand", "mixamorig:RightForeArm", (-0.25, 0.0, 0.0)),
    ("mixamorig:LeftUpLeg", "mixamorig:Hips", (0.10, -0.05, 0.0)),
    ("mixamorig:LeftLeg", "mixamorig:LeftUpLeg", (0.0, -0.42, 0.0)),
    ("mixamorig:LeftFoot", "mixamorig:LeftLeg", (0.0, -0.42, 0.0)),
    ("mixamorig:LeftToeBase", "mixamorig:LeftFoot", (0.0, -0.06, 0.14)),
    ("mixamorig:RightUpLeg", "mixamorig:Hips", (-0.10, -0.05, 0.0)),
    ("mixamorig:RightLeg", "mixamorig:RightUpLeg", (0.0, -0.42, 0.0)),
    ("mixamorig:RightFoot", "mixamorig:RightLeg", (0.0, -0.42, 0.0)),
    ("mixamorig:RightToeBase", "mixamorig:RightFoot", (0.0, -0.06, 0.14)),
]

BVH_END_SITES = {
    "mixamorig:Head": (0.0, 0.17, 0.0),
    "mixamorig:LeftHand": (0.10, 0.0, 0.0),
    "mixamorig:RightHand": (-0.10, 0.0, 0.0),
    "mixamorig:LeftToeBase": (0.0, 0.0, 0.07),
    "mixamorig:RightToeBase": (0.0, 0.0, 0.07),
}

BVH_NAMES = [j[0] for j in BVH_JOINTS]
BVH_PARENTS = {j[0]: j[1] for j in BVH_JOINTS}
BVH_OFFSETS = {j[0]: j[2] for j in BVH_JOINTS}

# Canonical 19-point intermediate skeleton (index -> name) used by the analytical BVH solver
CANON_JOINTS = [
    "hips", "nose", "l_ear", "r_ear",
    "l_sho", "r_sho", "l_elb", "r_elb", "l_wri", "r_wri",
    "l_hip", "r_hip", "l_kne", "r_kne", "l_ank", "r_ank",
    "l_toe", "r_toe", "l_hand", "r_hand", "l_index", "r_index",
]
CJ = {name: i for i, name in enumerate(CANON_JOINTS)}

# SMPL body_pose index (0..20 corresponds to SMPL joints 1..21) -> Mixamo BVH joint
SMPL_BODY_TO_BVH = {
    0: "mixamorig:LeftUpLeg",
    1: "mixamorig:RightUpLeg",
    2: "mixamorig:Spine",
    3: "mixamorig:LeftLeg",
    4: "mixamorig:RightLeg",
    5: "mixamorig:Spine1",
    6: "mixamorig:LeftFoot",
    7: "mixamorig:RightFoot",
    8: "mixamorig:Spine2",
    9: "mixamorig:LeftToeBase",
    10: "mixamorig:RightToeBase",
    11: "mixamorig:Neck",
    12: "mixamorig:LeftShoulder",
    13: "mixamorig:RightShoulder",
    14: "mixamorig:Head",
    15: "mixamorig:LeftArm",
    16: "mixamorig:RightArm",
    17: "mixamorig:LeftForeArm",
    18: "mixamorig:RightForeArm",
    19: "mixamorig:LeftHand",
    20: "mixamorig:RightHand",
}

PASSTHROUGH_EXTS = {".bvh", ".fbx", ".glb", ".gltf"}
SMPL_EXTS = {".npz", ".pt", ".pth"}
COCO_EDGES = [
    (5, 6), (5, 7), (7, 9), (6, 8), (8, 10),
    (5, 11), (6, 12), (11, 12),
    (11, 13), (13, 15), (12, 14), (14, 16),
    (15, 17), (16, 20), (0, 5), (0, 6),
]


def load_json_safe(path, default=None):
    try:
        if path and os.path.isfile(path):
            with open(path, "r", encoding="utf-8") as fh:
                return json.load(fh)
    except Exception:
        pass
    return default if default is not None else {}


def write_json(path, doc):
    if not path:
        return
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=2)


def _norm(v, fallback):
    n = float(np.linalg.norm(v))
    if n < 1e-6 or not math.isfinite(n):
        return np.asarray(fallback, dtype=np.float64)
    return v / n


def _rodrigues(rotvec):
    rv = np.asarray(rotvec, dtype=np.float64)
    theta = float(np.linalg.norm(rv))
    if theta < 1e-8 or not math.isfinite(theta):
        return np.eye(3, dtype=np.float64)
    k = rv / theta
    K = np.array([
        [0.0, -k[2], k[1]],
        [k[2], 0.0, -k[0]],
        [-k[1], k[0], 0.0],
    ], dtype=np.float64)
    return np.eye(3, dtype=np.float64) + math.sin(theta) * K + (1.0 - math.cos(theta)) * (K @ K)


def _rot_between(a, b, max_rad=None):
    va = _norm(a, (0.0, 0.0, 1.0))
    vb = _norm(b, (0.0, 0.0, 1.0))
    dot = max(-1.0, min(1.0, float(np.dot(va, vb))))
    ang = math.acos(dot)
    if max_rad is not None and ang > max_rad:
        ang = max_rad
    if ang < 1e-6:
        return np.eye(3, dtype=np.float64)
    axis = np.cross(va, vb)
    if float(np.linalg.norm(axis)) < 1e-6:
        ortho = np.array([1.0, 0.0, 0.0]) if abs(va[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
        axis = np.cross(va, ortho)
    axis = _norm(axis, (0.0, 1.0, 0.0))
    return _rodrigues(axis * ang)


def _mat_to_quat(R):
    tr = R[0, 0] + R[1, 1] + R[2, 2]
    if tr > 0.0:
        s = math.sqrt(tr + 1.0) * 2.0
        return np.array([0.25 * s, (R[2, 1] - R[1, 2]) / s, (R[0, 2] - R[2, 0]) / s, (R[1, 0] - R[0, 1]) / s])
    if R[0, 0] > R[1, 1] and R[0, 0] > R[2, 2]:
        s = math.sqrt(1.0 + R[0, 0] - R[1, 1] - R[2, 2]) * 2.0
        return np.array([(R[2, 1] - R[1, 2]) / s, 0.25 * s, (R[0, 1] + R[1, 0]) / s, (R[0, 2] + R[2, 0]) / s])
    if R[1, 1] > R[2, 2]:
        s = math.sqrt(1.0 + R[1, 1] - R[0, 0] - R[2, 2]) * 2.0
        return np.array([(R[0, 2] - R[2, 0]) / s, (R[0, 1] + R[1, 0]) / s, 0.25 * s, (R[1, 2] + R[2, 1]) / s])
    s = math.sqrt(1.0 + R[2, 2] - R[0, 0] - R[1, 1]) * 2.0
    return np.array([(R[1, 0] - R[0, 1]) / s, (R[0, 2] + R[2, 0]) / s, (R[1, 2] + R[2, 1]) / s, 0.25 * s])


def _quat_to_mat(q):
    w, x, y, z = _norm(q, (1.0, 0.0, 0.0, 0.0))
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ], dtype=np.float64)


def _slerp_mat(Ra, Rb, t):
    qa = _mat_to_quat(Ra)
    qb = _mat_to_quat(Rb)
    dot = float(np.dot(qa, qb))
    if dot < 0.0:
        qb = -qb
        dot = -dot
    if dot > 0.9995:
        return _quat_to_mat(qa + t * (qb - qa))
    theta = math.acos(max(-1.0, min(1.0, dot)))
    s = math.sin(theta)
    return _quat_to_mat((math.sin((1.0 - t) * theta) / s) * qa + (math.sin(t * theta) / s) * qb)


def rotmat_to_euler_zxy_deg(R):
    """Decompose 3x3 rotation matrix R = Rz(z) @ Rx(x) @ Ry(y) into degrees (z, x, y)."""
    sx = max(-1.0, min(1.0, float(R[2, 1])))
    x = math.asin(sx)
    if abs(sx) < 0.99999:
        z = math.atan2(-float(R[0, 1]), float(R[1, 1]))
        y = math.atan2(-float(R[2, 0]), float(R[2, 2]))
    else:
        z = math.atan2(float(R[1, 0]), float(R[0, 0]))
        y = 0.0
    return (math.degrees(z), math.degrees(x), math.degrees(y))


def _unwrap_deg(prev_deg, cur_deg):
    out = []
    for p, c in zip(prev_deg, cur_deg):
        d = c - p
        while d > 180.0:
            c -= 360.0
            d -= 360.0
        while d < -180.0:
            c += 360.0
            d += 360.0
        out.append(c)
    return tuple(out)


class OneEuroFilter:
    """Adaptive low-pass filter: steady at rest, low latency on fast slashes/impacts."""

    def __init__(self, freq, min_cutoff=1.4, beta=0.04, d_cutoff=1.0):
        self.freq = max(1.0, float(freq))
        self.min_cutoff = float(min_cutoff)
        self.beta = float(beta)
        self.d_cutoff = float(d_cutoff)
        self._x_prev = None
        self._dx_prev = None

    def _alpha(self, cutoff):
        tau = 1.0 / (2.0 * math.pi * max(1e-4, cutoff))
        te = 1.0 / self.freq
        return 1.0 / (1.0 + tau / te)

    def __call__(self, x):
        x = np.asarray(x, dtype=np.float64)
        if self._x_prev is None:
            self._x_prev = x.copy()
            self._dx_prev = np.zeros_like(x)
            return x.copy()
        dx = (x - self._x_prev) * self.freq
        a_d = self._alpha(self.d_cutoff)
        dx_hat = a_d * dx + (1.0 - a_d) * self._dx_prev
        cutoff = self.min_cutoff + self.beta * np.abs(dx_hat)
        a_x = 1.0 / (1.0 + (1.0 / (2.0 * math.pi * np.maximum(1e-4, cutoff))) * self.freq)
        x_hat = a_x * x + (1.0 - a_x) * self._x_prev
        self._x_prev = x_hat
        self._dx_prev = dx_hat
        return x_hat


def interpolate_low_conf(pts, scores, thr=0.22):
    """Linearly interpolate missing/low-confidence joint coordinates across time."""
    T, J, _ = pts.shape
    out = pts.copy()
    valid_mask = (scores >= thr) & np.all(np.isfinite(pts), axis=-1)
    for j in range(J):
        idx = np.where(valid_mask[:, j])[0]
        if len(idx) == 0:
            out[:, j, :] = 0.0
            continue
        if len(idx) == T:
            continue
        all_t = np.arange(T, dtype=np.float64)
        for ax in range(3):
            out[:, j, ax] = np.interp(all_t, idx.astype(np.float64), pts[idx, j, ax])
    return out, valid_mask


def resample_sequence(pts, scores, src_fps, dst_fps):
    T = pts.shape[0]
    if T < 2 or abs(src_fps - dst_fps) < 0.25:
        return pts, scores, src_fps
    dur = (T - 1) / float(max(1.0, src_fps))
    n_out = max(2, int(round(dur * dst_fps)) + 1)
    t_src = np.linspace(0.0, dur, T)
    t_dst = np.linspace(0.0, dur, n_out)
    out_p = np.empty((n_out, pts.shape[1], 3), dtype=np.float64)
    out_s = np.empty((n_out, scores.shape[1]), dtype=np.float64)
    for j in range(pts.shape[1]):
        out_s[:, j] = np.interp(t_dst, t_src, scores[:, j])
        for ax in range(3):
            out_p[:, j, ax] = np.interp(t_dst, t_src, pts[:, j, ax])
    return out_p, out_s, float(dst_fps)


def filter_sequence(pts, fps, min_cutoff=1.4, beta=0.04):
    if pts.shape[0] < 3 or min_cutoff <= 0.0:
        return pts
    flt = OneEuroFilter(freq=fps, min_cutoff=min_cutoff, beta=beta)
    out = np.empty_like(pts)
    for t in range(pts.shape[0]):
        out[t] = flt(pts[t])
    return out


def solve_frame_world_rotations(p, s, prev_world=None):
    """Solve orthonormal world-space Mixamo T-pose bases (+X left, +Y up, +Z forward) for one frame."""
    prev = prev_world or {}
    l_hip, r_hip = p[CJ["l_hip"]], p[CJ["r_hip"]]
    l_sho, r_sho = p[CJ["l_sho"]], p[CJ["r_sho"]]
    hips = 0.5 * (l_hip + r_hip)
    chest = 0.5 * (l_sho + r_sho)

    # 1. Hips basis
    h_x_raw = l_hip - r_hip
    h_y = _norm(chest - hips, (0.0, 1.0, 0.0))
    h_z = _norm(np.cross(h_x_raw, h_y), prev.get("mixamorig:Hips", np.eye(3))[:, 2])
    h_x = _norm(np.cross(h_y, h_z), (1.0, 0.0, 0.0))
    R_hips = np.column_stack([h_x, h_y, h_z])

    # 2. Chest basis & distributed spine twist
    c_x_raw = l_sho - r_sho
    c_y = _norm(chest - hips, h_y)
    c_z = _norm(np.cross(c_x_raw, c_y), h_z)
    if float(np.dot(c_z, h_z)) < -0.5:
        c_z = -c_z
    c_x = _norm(np.cross(c_y, c_z), h_x)
    R_chest = np.column_stack([c_x, c_y, c_z])

    R_spine = _slerp_mat(R_hips, R_chest, 0.30)
    R_spine1 = _slerp_mat(R_hips, R_chest, 0.65)
    R_spine2 = R_chest

    # 3. Neck & Head
    head_conf = float(s[CJ["nose"]]) >= 0.25
    if head_conf:
        nose = p[CJ["nose"]]
        ear_mid = 0.5 * (p[CJ["l_ear"]] + p[CJ["r_ear"]]) if (s[CJ["l_ear"]] >= 0.25 and s[CJ["r_ear"]] >= 0.25) else (nose - c_z * 0.08)
        hd_y = _norm((ear_mid + c_y * 0.06) - chest, c_y)
        hd_z_raw = nose - ear_mid
        if float(np.linalg.norm(hd_z_raw)) < 0.03:
            hd_z_raw = c_z
        hd_x = _norm(np.cross(hd_y, hd_z_raw), c_x)
        hd_z = _norm(np.cross(hd_x, hd_y), c_z)
        R_head_raw = np.column_stack([hd_x, hd_y, hd_z])
        R_head = _slerp_mat(R_chest, R_head_raw, 0.85)
    else:
        R_head = R_chest.copy()
    R_neck = _slerp_mat(R_chest, R_head, 0.45)

    # 4. Clavicles + Arms (pole-vector constrained to avoid straight-arm roll flips)
    def solve_arm(is_left):
        sk = "l_sho" if is_left else "r_sho"
        ek = "l_elb" if is_left else "r_elb"
        wk = "l_wri" if is_left else "r_wri"
        hk = "l_hand" if is_left else "r_hand"
        ik = "l_index" if is_left else "r_index"
        sign = 1.0 if is_left else -1.0
        arm_name = "mixamorig:LeftArm" if is_left else "mixamorig:RightArm"
        fore_name = "mixamorig:LeftForeArm" if is_left else "mixamorig:RightForeArm"

        u_dir = _norm(p[CJ[ek]] - p[CJ[sk]], (sign, 0.0, 0.0))
        f_dir = _norm(p[CJ[wk]] - p[CJ[ek]], u_dir)

        # Subtle clavicle shrug (25% of shoulder elevation / protraction)
        sh_delta = _rot_between(R_chest[:, 0] * sign, u_dir, max_rad=math.radians(55.0))
        R_clav = _slerp_mat(R_chest, sh_delta @ R_chest, 0.25)

        ex = u_dir * sign
        bend = f_dir - float(np.dot(f_dir, u_dir)) * u_dir
        bend_len = float(np.linalg.norm(bend))
        fallback_pole = _norm(c_z * 0.85 + c_y * 0.35 - ex * float(np.dot(c_z * 0.85 + c_y * 0.35, ex)), prev.get(arm_name, R_chest)[:, 2])
        if bend_len > 0.14:
            blend = min(1.0, (bend_len - 0.14) / 0.22)
            pole = _norm(fallback_pole * (1.0 - blend) + (bend / bend_len) * blend, fallback_pole)
        else:
            pole = fallback_pole
        ey = _norm(np.cross(pole, ex), c_y)
        ez = _norm(np.cross(ex, ey), c_z)
        R_arm = np.column_stack([ex, ey, ez])

        f_ex = f_dir * sign
        f_ez = _norm(np.cross(f_ex, ey), ez)
        f_ey = _norm(np.cross(f_ez, f_ex), ey)
        R_fore = np.column_stack([f_ex, f_ey, f_ez])

        if s[CJ[hk]] >= 0.30 and s[CJ[wk]] >= 0.25:
            h_dir = _norm(p[CJ[hk]] - p[CJ[wk]], f_dir)
            dq = _rot_between(f_dir, h_dir, max_rad=math.radians(50.0))
            R_hand = dq @ R_fore
            if s[CJ[ik]] >= 0.30:
                palm_side = p[CJ[ik]] - p[CJ[hk]]
                palm_proj = palm_side - float(np.dot(palm_side, h_dir)) * h_dir
                if float(np.linalg.norm(palm_proj)) > 0.015:
                    h_ex = h_dir * sign
                    h_ez = _norm(palm_proj, R_hand[:, 2])
                    if float(np.dot(h_ez, R_hand[:, 2])) < 0.0:
                        h_ez = -h_ez
                    h_ey = _norm(np.cross(h_ez, h_ex), R_hand[:, 1])
                    h_ez = _norm(np.cross(h_ex, h_ey), R_hand[:, 2])
                    R_hand = _slerp_mat(R_hand, np.column_stack([h_ex, h_ey, h_ez]), 0.45)
        else:
            R_hand = R_fore.copy()
        return R_clav, R_arm, R_fore, R_hand

    R_lsh, R_la, R_lfa, R_lh = solve_arm(True)
    R_rsh, R_ra, R_rfa, R_rh = solve_arm(False)

    # 5. Legs + Feet (anatomical knee-forward pole)
    foot_rest_dir = _norm(np.array([0.0, -0.06, 0.14]), (0.0, 0.0, 1.0))

    def solve_leg(is_left):
        hk = "l_hip" if is_left else "r_hip"
        kk = "l_kne" if is_left else "r_kne"
        ak = "l_ank" if is_left else "r_ank"
        tk = "l_toe" if is_left else "r_toe"
        t_dir = _norm(p[CJ[kk]] - p[CJ[hk]], (0.0, -1.0, 0.0))
        s_dir = _norm(p[CJ[ak]] - p[CJ[kk]], t_dir)

        ey = -t_dir  # T-pose leg points along -Y
        # Knee bends backward, so -s_dir projected perpendicular to thigh points forward (+Z)
        bend = -s_dir - float(np.dot(-s_dir, t_dir)) * t_dir
        bend_len = float(np.linalg.norm(bend))
        fallback = _norm(h_z - ey * float(np.dot(h_z, ey)), h_z)
        if bend_len > 0.12:
            blend = min(1.0, (bend_len - 0.12) / 0.20)
            # Enforce knee doesn't flip backward opposite to hips forward when nearly straight
            b_u = bend / bend_len
            if float(np.dot(b_u, fallback)) < -0.25 and bend_len < 0.35:
                b_u = -b_u
            pole = _norm(fallback * (1.0 - blend) + b_u * blend, fallback)
        else:
            pole = fallback
        ex = _norm(np.cross(ey, pole), h_x)
        ez = _norm(np.cross(ex, ey), h_z)
        R_thigh = np.column_stack([ex, ey, ez])

        s_ey = -s_dir
        s_ez = _norm(np.cross(ex, s_ey), ez)
        s_ex = _norm(np.cross(s_ey, s_ez), ex)
        R_shin = np.column_stack([s_ex, s_ey, s_ez])

        if s[CJ[tk]] >= 0.25 and s[CJ[ak]] >= 0.25:
            f_dir = _norm(p[CJ[tk]] - p[CJ[ak]], R_shin @ foot_rest_dir)
            dq = _rot_between(R_shin @ foot_rest_dir, f_dir, max_rad=math.radians(52.0))
            R_foot = dq @ R_shin
        else:
            R_foot = R_shin.copy()
        R_toe = R_foot.copy()
        return R_thigh, R_shin, R_foot, R_toe

    R_lul, R_ll, R_lf, R_lt = solve_leg(True)
    R_rul, R_rl, R_rf, R_rt = solve_leg(False)

    return {
        "mixamorig:Hips": R_hips,
        "mixamorig:Spine": R_spine,
        "mixamorig:Spine1": R_spine1,
        "mixamorig:Spine2": R_spine2,
        "mixamorig:Neck": R_neck,
        "mixamorig:Head": R_head,
        "mixamorig:LeftShoulder": R_lsh,
        "mixamorig:LeftArm": R_la,
        "mixamorig:LeftForeArm": R_lfa,
        "mixamorig:LeftHand": R_lh,
        "mixamorig:RightShoulder": R_rsh,
        "mixamorig:RightArm": R_ra,
        "mixamorig:RightForeArm": R_rfa,
        "mixamorig:RightHand": R_rh,
        "mixamorig:LeftUpLeg": R_lul,
        "mixamorig:LeftLeg": R_ll,
        "mixamorig:LeftFoot": R_lf,
        "mixamorig:LeftToeBase": R_lt,
        "mixamorig:RightUpLeg": R_rul,
        "mixamorig:RightLeg": R_rl,
        "mixamorig:RightFoot": R_rf,
        "mixamorig:RightToeBase": R_rt,
    }


def write_bvh(out_path, fps, root_positions, local_eulers_per_frame):
    """Write standard 22-bone Mixamo T-pose BVH (meters, Y-up, ZXY Euler)."""
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    children = {name: [] for name in BVH_NAMES}
    for name, parent, _off in BVH_JOINTS:
        if parent is not None:
            children[parent].append(name)

    lines = ["HIERARCHY"]

    def emit_node(name, indent):
        pad = "  " * indent
        tag = "ROOT" if BVH_PARENTS[name] is None else "JOINT"
        ox, oy, oz = BVH_OFFSETS[name]
        lines.append(f"{pad}{tag} {name}")
        lines.append(f"{pad}{{")
        lines.append(f"{pad}  OFFSET {ox:.4f} {oy:.4f} {oz:.4f}")
        if BVH_PARENTS[name] is None:
            lines.append(f"{pad}  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation")
        else:
            lines.append(f"{pad}  CHANNELS 3 Zrotation Xrotation Yrotation")
        for ch in children[name]:
            emit_node(ch, indent + 1)
        if not children[name] and name in BVH_END_SITES:
            ex, ey, ez = BVH_END_SITES[name]
            lines.append(f"{pad}  End Site")
            lines.append(f"{pad}  {{")
            lines.append(f"{pad}    OFFSET {ex:.4f} {ey:.4f} {ez:.4f}")
            lines.append(f"{pad}  }}")
        lines.append(f"{pad}}}")

    emit_node("mixamorig:Hips", 0)
    n_frames = len(local_eulers_per_frame)
    frame_time = 1.0 / max(1.0, float(fps))
    lines.append("MOTION")
    lines.append(f"Frames: {n_frames}")
    lines.append(f"Frame Time: {frame_time:.6f}")

    # Depth-first order matches emit_node channel order (same as BVH_NAMES)
    for t in range(n_frames):
        rx, ry, rz = root_positions[t]
        vals = [f"{rx:.4f}", f"{ry:.4f}", f"{rz:.4f}"]
        eulers = local_eulers_per_frame[t]
        for name in BVH_NAMES:
            ez, ex, ey = eulers[name]
            vals.extend([f"{ez:.3f}", f"{ex:.3f}", f"{ey:.3f}"])
        lines.append(" ".join(vals))

    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(lines) + "\n")


def keypoints_to_bvh_data(pts, scores, fps, min_cutoff=1.4, beta=0.04, target_fps=30.0):
    pts_i, valid_mask = interpolate_low_conf(pts, scores, thr=0.22)
    if target_fps and target_fps > 0 and abs(fps - target_fps) >= 0.5:
        pts_i, scores, fps = resample_sequence(pts_i, scores, fps, target_fps)
    pts_f = filter_sequence(pts_i, fps, min_cutoff=min_cutoff, beta=beta)

    T = pts_f.shape[0]
    root_pos = np.empty((T, 3), dtype=np.float64)
    # Ground-align root Y using 10th percentile lowest foot Y so feet rest on floor while jumps stay airborne
    lowest_y = np.minimum(pts_f[:, CJ["l_ank"], 1], pts_f[:, CJ["r_ank"], 1]) - 0.06
    floor_y = float(np.percentile(lowest_y, 10))
    hip_start = pts_f[0, CJ["hips"]].copy()

    local_eulers = []
    prev_world = None
    prev_eulers = None
    for t in range(T):
        w = solve_frame_world_rotations(pts_f[t], scores[t], prev_world=prev_world)
        prev_world = w
        cur_e = {}
        for name in BVH_NAMES:
            parent = BVH_PARENTS[name]
            R_loc = w[name] if parent is None else (w[parent].T @ w[name])
            ang = rotmat_to_euler_zxy_deg(R_loc)
            if prev_eulers is not None:
                ang = _unwrap_deg(prev_eulers[name], ang)
            cur_e[name] = ang
        prev_eulers = cur_e
        local_eulers.append(cur_e)

        hp = pts_f[t, CJ["hips"]]
        root_pos[t] = np.array([hp[0] - hip_start[0], max(0.15, hp[1] - floor_y), hp[2] - hip_start[2]], dtype=np.float64)

    tracked = int(np.sum(np.mean(valid_mask[:, [CJ["l_sho"], CJ["r_sho"], CJ["l_hip"], CJ["r_hip"]]], axis=1) >= 0.5))
    full_body = int(np.sum(np.mean(valid_mask[:, [CJ["l_sho"], CJ["r_sho"], CJ["l_hip"], CJ["r_hip"], CJ["l_ank"], CJ["r_ank"]]], axis=1) >= 0.66))
    return fps, root_pos, local_eulers, {
        "frameCount": T,
        "trackedFrames": tracked,
        "fullBodyFrames": full_body,
        "meanConfidence": round(float(np.mean(scores[:, :16])), 3),
    }


def _save_preview_sheet(samples, out_path):
    if not samples or not out_path:
        return ""
    try:
        import cv2
    except ImportError:
        return ""
    cols = min(3, len(samples))
    rows = int(math.ceil(len(samples) / float(cols)))
    tw, th = 384, 288
    sheet = np.full((rows * th, cols * tw, 3), 18, dtype=np.uint8)
    for idx, (frame_bgr, k2d, sc, label) in enumerate(samples[: rows * cols]):
        h, w = frame_bgr.shape[:2]
        scale = min(tw / float(max(1, w)), th / float(max(1, h)))
        nw, nh = max(1, int(round(w * scale))), max(1, int(round(h * scale)))
        resized = cv2.resize(frame_bgr, (nw, nh), interpolation=cv2.INTER_AREA)
        ox, oy = (tw - nw) // 2, (th - nh) // 2
        tile = np.full((th, tw, 3), 18, dtype=np.uint8)
        tile[oy : oy + nh, ox : ox + nw] = resized
        if k2d is not None and sc is not None:
            for a, b in COCO_EDGES:
                if a < len(k2d) and b < len(k2d) and sc[a] >= 0.25 and sc[b] >= 0.25:
                    pa = (int(round(k2d[a, 0] * scale)) + ox, int(round(k2d[a, 1] * scale)) + oy)
                    pb = (int(round(k2d[b, 0] * scale)) + ox, int(round(k2d[b, 1] * scale)) + oy)
                    cv2.line(tile, pa, pb, (80, 235, 255), 2, cv2.LINE_AA)
            for j in list(range(17)) + [17, 20]:
                if j < len(k2d) and sc[j] >= 0.25:
                    pj = (int(round(k2d[j, 0] * scale)) + ox, int(round(k2d[j, 1] * scale)) + oy)
                    cv2.circle(tile, pj, 3, (40, 220, 120), -1, cv2.LINE_AA)
        cv2.rectangle(tile, (0, 0), (tw, 24), (10, 14, 22), -1)
        cv2.putText(tile, label, (8, 17), cv2.FONT_HERSHEY_SIMPLEX, 0.50, (235, 245, 255), 1, cv2.LINE_AA)
        r, c = divmod(idx, cols)
        sheet[r * th : (r + 1) * th, c * tw : (c + 1) * tw] = tile
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    ok, buf = cv2.imencode(".png", sheet)
    if ok:
        buf.tofile(out_path)
        return out_path
    return ""


def _pick_primary_person(bboxes, prev_center, prev_area):
    if bboxes is None or len(bboxes) == 0:
        return None
    best_i = 0
    best_val = -1e18
    for i, bb in enumerate(bboxes):
        x1, y1, x2, y2 = float(bb[0]), float(bb[1]), float(bb[2]), float(bb[3])
        area = max(1.0, (x2 - x1) * (y2 - y1))
        cx, cy = 0.5 * (x1 + x2), 0.5 * (y1 + y2)
        if prev_center is None:
            val = area
        else:
            dist = math.hypot(cx - prev_center[0], cy - prev_center[1])
            size_ratio = min(area, prev_area) / max(area, prev_area)
            val = -dist + 220.0 * size_ratio
        if val > best_val:
            best_val = val
            best_i = i
    return [float(v) for v in bboxes[best_i][:4]]


def _bbox_from_kpts2d(k2d, sc, w, h, pad=1.35):
    good = [k2d[i] for i in range(min(21, len(k2d))) if sc[i] >= 0.30]
    if len(good) < 5:
        return None
    arr = np.asarray(good, dtype=np.float64)
    x1, y1 = float(np.min(arr[:, 0])), float(np.min(arr[:, 1]))
    x2, y2 = float(np.max(arr[:, 0])), float(np.max(arr[:, 1]))
    cx, cy = 0.5 * (x1 + x2), 0.5 * (y1 + y2)
    bw, bh = max(24.0, (x2 - x1) * pad), max(36.0, (y2 - y1) * pad)
    return [max(0.0, cx - 0.5 * bw), max(0.0, cy - 0.5 * bh), min(float(w), cx + 0.5 * bw), min(float(h), cy + 0.5 * bh)]


def extract_rtmw3d(video_path, cfg):
    import cv2
    import onnxruntime as ort
    from rtmlib import Wholebody3d

    req_dev = str(cfg.get("device") or "auto").lower()
    providers = ort.get_available_providers()
    device = "cuda" if (req_dev in ("auto", "cuda") and "CUDAExecutionProvider" in providers) else "cpu"
    wb = Wholebody3d(mode="balanced", to_openpose=False, backend="onnxruntime", device=device)

    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"Failed to open video: {video_path}")

    src_fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    if src_fps < 1.0 or src_fps > 240.0:
        src_fps = 30.0
    total_raw = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    start_sec = max(0.0, float(cfg.get("startSec") or 0.0))
    end_sec = float(cfg.get("endSec") or 0.0)
    max_frames = max(2, int(cfg.get("maxFrames") or 360))
    default_infer_fps = 30.0 if device == "cuda" else 15.0
    infer_fps = float(cfg.get("inferFps") or default_infer_fps)
    stride = max(1, int(round(src_fps / max(1.0, infer_fps))))
    det_interval = max(1, int(cfg.get("detInterval") or (2 if device == "cuda" else 3)))
    z_scale = float(cfg.get("zScale") or 1.15)

    start_idx = int(round(start_sec * src_fps))
    end_idx = int(round(end_sec * src_fps)) if end_sec > start_sec else (total_raw if total_raw > 0 else 10**9)
    if start_idx > 0:
        cap.set(cv2.CAP_PROP_POS_FRAMES, start_idx)

    raw_k2d_list = []
    raw_z_list = []
    raw_sc_list = []
    preview_pool = []
    prev_bbox = None
    prev_center = None
    prev_area = 1.0
    frame_size = None
    f_idx = start_idx
    sampled = 0

    try:
        while f_idx < end_idx and sampled < max_frames:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            if (f_idx - start_idx) % stride != 0:
                f_idx += 1
                continue
            h, w = frame.shape[:2]
            frame_size = (w, h)
            need_det = (prev_bbox is None) or (sampled % det_interval == 0)
            if need_det:
                bboxes = wb.det_model(frame)
                bb = _pick_primary_person(bboxes, prev_center, prev_area)
                if bb is None:
                    bb = prev_bbox if prev_bbox is not None else [0.0, 0.0, float(w), float(h)]
            else:
                bb = prev_bbox

            k3d, sc, _simcc, k2d = wb.pose_model(frame, bboxes=[bb])
            k3 = k3d[0]
            k2 = k2d[0]
            s1 = sc[0]
            torso_conf = float(np.mean(s1[[5, 6, 11, 12]]))
            if torso_conf < 0.38 and not need_det:
                bboxes = wb.det_model(frame)
                bb2 = _pick_primary_person(bboxes, prev_center, prev_area)
                if bb2 is not None:
                    k3d, sc, _simcc, k2d = wb.pose_model(frame, bboxes=[bb2])
                    k3, k2, s1 = k3d[0], k2d[0], sc[0]
                    bb = bb2
                    torso_conf = float(np.mean(s1[[5, 6, 11, 12]]))

            nxt_bb = _bbox_from_kpts2d(k2, s1, w, h, pad=1.35)
            prev_bbox = nxt_bb if nxt_bb is not None else bb
            prev_center = (0.5 * (prev_bbox[0] + prev_bbox[2]), 0.5 * (prev_bbox[1] + prev_bbox[3]))
            prev_area = max(1.0, (prev_bbox[2] - prev_bbox[0]) * (prev_bbox[3] - prev_bbox[1]))

            raw_k2d_list.append(k2.copy())
            raw_z_list.append(k3[:, 2].copy())
            raw_sc_list.append(s1.copy())
            preview_pool.append((frame.copy(), k2.copy(), s1.copy(), f"t={f_idx / src_fps:.2f}s c={torso_conf:.2f}"))
            sampled += 1
            f_idx += 1
    finally:
        cap.release()

    if sampled < 2:
        raise RuntimeError(f"Video yielded too few readable frames ({sampled}): {video_path}")

    # Calibrate isotropic pixels-per-meter from high-confidence torso & leg 2D lengths
    k2_arr = np.stack(raw_k2d_list, axis=0)
    z_arr = np.stack(raw_z_list, axis=0)
    sc_arr = np.stack(raw_sc_list, axis=0)
    ppm_samples = []
    seg_specs = [
        (5, 11, 0.48), (6, 12, 0.48),
        (11, 13, 0.42), (12, 14, 0.42),
        (13, 15, 0.42), (14, 16, 0.42),
    ]
    for t in range(sampled):
        for a, b, ref_m in seg_specs:
            if sc_arr[t, a] >= 0.45 and sc_arr[t, b] >= 0.45:
                d2 = float(np.linalg.norm(k2_arr[t, a] - k2_arr[t, b]))
                if d2 > 8.0:
                    ppm_samples.append(d2 / ref_m)
    px_per_m = float(np.percentile(ppm_samples, 75)) if ppm_samples else (float(frame_size[1]) * 0.42)
    px_per_m = max(20.0, px_per_m)
    cx = float(frame_size[0]) * 0.5
    cy = float(frame_size[1]) * 0.5

    # Map COCO-WholeBody 133 -> canonical 22 points in BVH Y-up, +Z toward camera, +X screen-right (char-left)
    pts = np.zeros((sampled, len(CANON_JOINTS), 3), dtype=np.float64)
    scores = np.zeros((sampled, len(CANON_JOINTS)), dtype=np.float64)
    coco_map = {
        "nose": 0, "l_ear": 3, "r_ear": 4,
        "l_sho": 5, "r_sho": 6, "l_elb": 7, "r_elb": 8, "l_wri": 9, "r_wri": 10,
        "l_hip": 11, "r_hip": 12, "l_kne": 13, "r_kne": 14, "l_ank": 15, "r_ank": 16,
        "l_toe": 17, "r_toe": 20,
        "l_hand": 100, "r_hand": 121,   # middle MCP
        "l_index": 96, "r_index": 117,  # index MCP
    }
    for t in range(sampled):
        hip_z = 0.5 * (z_arr[t, 11] + z_arr[t, 12])
        for cname, ci in coco_map.items():
            if ci >= k2_arr.shape[1]:
                continue
            j = CJ[cname]
            pts[t, j, 0] = (k2_arr[t, ci, 0] - cx) / px_per_m
            pts[t, j, 1] = -(k2_arr[t, ci, 1] - cy) / px_per_m
            pts[t, j, 2] = -(z_arr[t, ci] - hip_z) * z_scale
            scores[t, j] = float(sc_arr[t, ci])
        pts[t, CJ["hips"]] = 0.5 * (pts[t, CJ["l_hip"]] + pts[t, CJ["r_hip"]])
        scores[t, CJ["hips"]] = min(scores[t, CJ["l_hip"]], scores[t, CJ["r_hip"]])

    pick_idx = np.linspace(0, len(preview_pool) - 1, min(6, len(preview_pool))).round().astype(int).tolist()
    previews = [preview_pool[i] for i in pick_idx]
    eff_fps = src_fps / float(stride)
    return pts, scores, eff_fps, previews, {"device": device, "srcFps": round(src_fps, 2), "stride": stride, "pxPerM": round(px_per_m, 1)}


def extract_mediapipe(video_path, cfg):
    import cv2
    import mediapipe as mp

    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise RuntimeError(f"Failed to open video: {video_path}")
    src_fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
    if src_fps < 1.0 or src_fps > 240.0:
        src_fps = 30.0
    max_frames = max(2, int(cfg.get("maxFrames") or 360))
    mp_map = {
        "nose": 0, "l_ear": 7, "r_ear": 8,
        "l_sho": 11, "r_sho": 12, "l_elb": 13, "r_elb": 14, "l_wri": 15, "r_wri": 16,
        "l_hip": 23, "r_hip": 24, "l_kne": 25, "r_kne": 26, "l_ank": 27, "r_ank": 28,
        "l_toe": 31, "r_toe": 32, "l_hand": 19, "r_hand": 20, "l_index": 19, "r_index": 20,
    }
    pts_list, sc_list = [], []
    with mp.solutions.pose.Pose(static_image_mode=False, model_complexity=2) as pose:
        while len(pts_list) < max_frames:
            ok, frame = cap.read()
            if not ok or frame is None:
                break
            res = pose.process(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
            p = np.zeros((len(CANON_JOINTS), 3), dtype=np.float64)
            s = np.zeros(len(CANON_JOINTS), dtype=np.float64)
            if res.pose_world_landmarks:
                lms = res.pose_world_landmarks.landmark
                for cname, mi in mp_map.items():
                    j = CJ[cname]
                    p[j] = [lms[mi].x, -lms[mi].y, -lms[mi].z]
                    s[j] = float(getattr(lms[mi], "visibility", 0.8))
                p[CJ["hips"]] = 0.5 * (p[CJ["l_hip"]] + p[CJ["r_hip"]])
                s[CJ["hips"]] = min(s[CJ["l_hip"]], s[CJ["r_hip"]])
            pts_list.append(p)
            sc_list.append(s)
    cap.release()
    if len(pts_list) < 2:
        raise RuntimeError(f"Video yielded too few frames: {video_path}")
    return np.stack(pts_list), np.stack(sc_list), src_fps, [], {"device": "cpu", "srcFps": round(src_fps, 2)}


def extract_keypoints_json(json_path, cfg):
    doc = load_json_safe(json_path, {})
    frames = doc.get("frames") or []
    if len(frames) < 2:
        raise RuntimeError(f"keypoints_json requires at least 2 frames: {json_path}")
    src_fps = float(doc.get("fps") or cfg.get("fps") or 30.0)
    T = len(frames)
    pts = np.zeros((T, len(CANON_JOINTS), 3), dtype=np.float64)
    scores = np.zeros((T, len(CANON_JOINTS)), dtype=np.float64)
    for t, fr in enumerate(frames):
        jmap = fr.get("joints") or {}
        smap = fr.get("scores") or {}
        for cname, idx in CJ.items():
            if cname in jmap and isinstance(jmap[cname], (list, tuple)) and len(jmap[cname]) >= 3:
                pts[t, idx] = [float(jmap[cname][0]), float(jmap[cname][1]), float(jmap[cname][2])]
                scores[t, idx] = float(smap.get(cname, 1.0))
        if scores[t, CJ["hips"]] <= 0.0 and scores[t, CJ["l_hip"]] > 0.0 and scores[t, CJ["r_hip"]] > 0.0:
            pts[t, CJ["hips"]] = 0.5 * (pts[t, CJ["l_hip"]] + pts[t, CJ["r_hip"]])
            scores[t, CJ["hips"]] = min(scores[t, CJ["l_hip"]], scores[t, CJ["r_hip"]])
    return pts, scores, src_fps, [], {"device": "cpu", "srcFps": round(src_fps, 2)}


def convert_smpl_file(path, out_bvh, cfg):
    ext = os.path.splitext(path)[1].lower()
    data = {}
    if ext == ".npz":
        z = np.load(path, allow_pickle=True)
        for k in z.files:
            data[k] = z[k]
    else:
        import torch
        loaded = torch.load(path, map_location="cpu", weights_only=False)
        if isinstance(loaded, dict):
            # Support GVHMR nested `smpl_params_global` / `smpl_params_incam`
            src_dict = loaded.get("smpl_params_global") or loaded.get("smpl_params_incam") or loaded
            for k, v in src_dict.items():
                data[k] = v.detach().cpu().numpy() if hasattr(v, "detach") else np.asarray(v)

    body = data.get("body_pose")
    glob = data.get("global_orient")
    poses = data.get("poses")
    if body is None and poses is not None:
        arr = np.asarray(poses, dtype=np.float64)
        glob = arr[:, :3]
        body = arr[:, 3:66]
    if body is None:
        raise RuntimeError(f"SMPL file missing `body_pose` or `poses`: {path}")
    body = np.asarray(body, dtype=np.float64)
    T = body.shape[0]
    body = body.reshape(T, -1, 3)
    glob = np.zeros((T, 3), dtype=np.float64) if glob is None else np.asarray(glob, dtype=np.float64).reshape(T, 3)
    transl = data.get("transl") if "transl" in data else data.get("trans")
    if transl is None:
        transl = np.zeros((T, 3), dtype=np.float64)
    else:
        transl = np.asarray(transl, dtype=np.float64).reshape(T, 3)

    fps = float(data.get("fps") or data.get("mocap_frame_rate") or data.get("mocap_framerate") or cfg.get("fps") or 30.0)
    if fps < 1.0 or fps > 240.0:
        fps = 30.0

    # AMASS Z-up -> BVH Y-up if flagged or if vertical variance is on Z
    up_axis = str(cfg.get("smplUpAxis") or "auto").lower()
    if up_axis == "z" or (up_axis == "auto" and "mocap_framerate" in data and float(np.std(transl[:, 2])) > float(np.std(transl[:, 1]))):
        R_conv = _rodrigues(np.array([-math.pi * 0.5, 0.0, 0.0]))
    else:
        R_conv = np.eye(3, dtype=np.float64)

    root_pos = []
    local_eulers = []
    prev_e = None
    t0 = transl[0].copy()
    for t in range(T):
        dp = R_conv @ (transl[t] - t0)
        root_pos.append(np.array([dp[0], 0.95 + dp[1], dp[2]], dtype=np.float64))
        cur_e = {name: (0.0, 0.0, 0.0) for name in BVH_NAMES}
        R_root = R_conv @ _rodrigues(glob[t]) @ R_conv.T
        cur_e["mixamorig:Hips"] = rotmat_to_euler_zxy_deg(R_root)
        for j_idx, bname in SMPL_BODY_TO_BVH.items():
            if j_idx < body.shape[1]:
                Rj = _rodrigues(body[t, j_idx])
                cur_e[bname] = rotmat_to_euler_zxy_deg(Rj)
        if prev_e is not None:
            cur_e = {k: _unwrap_deg(prev_e[k], v) for k, v in cur_e.items()}
        prev_e = cur_e
        local_eulers.append(cur_e)

    write_bvh(out_bvh, fps, root_pos, local_eulers)
    return {"frameCount": T, "fps": round(fps, 2), "durationSec": round(T / fps, 3), "trackedFrames": T, "fullBodyFrames": T, "meanConfidence": 1.0}


def _cache_key(src_path, backend, cfg):
    h = hashlib.sha1()
    st = os.stat(src_path)
    h.update(os.path.normcase(os.path.abspath(src_path)).encode("utf-8"))
    h.update(f"|{st.st_size}|{st.st_mtime_ns}|{backend}|{cfg.get('startSec', 0)}|{cfg.get('endSec', 0)}|{cfg.get('fps', 30)}|{cfg.get('inferFps', '')}|{cfg.get('zScale', 1.15)}".encode("utf-8"))
    return h.hexdigest()[:10]


def _pick_backend(req, src_path, cfg):
    ext = os.path.splitext(src_path)[1].lower()
    if ext in PASSTHROUGH_EXTS:
        return "passthrough"
    if ext == ".json" and req in ("auto", "keypoints_json"):
        return "keypoints_json"
    if ext in SMPL_EXTS and req in ("auto", "smpl_npz"):
        return "smpl_npz"
    if req != "auto":
        return req
    if str(cfg.get("customCmd") or "").strip():
        return "custom_cmd"
    try:
        import cv2  # noqa: F401
        import onnxruntime  # noqa: F401
        import rtmlib  # noqa: F401
        return "rtmw3d"
    except Exception:
        pass
    try:
        import cv2  # noqa: F401
        import mediapipe  # noqa: F401
        return "mediapipe"
    except Exception:
        pass
    return "missing"


def main():
    parser = argparse.ArgumentParser(description="Extract 3D Mixamo-compatible BVH motion from video or SMPL file")
    parser.add_argument("--config", help="Path to JSON config file")
    parser.add_argument("--video", default="", help="Input video (.mp4/.mov/.avi/.mkv) or .bvh/.fbx/.glb/.npz/.json")
    parser.add_argument("--out-bvh", default="", help="Output BVH path")
    parser.add_argument("--out-report", default="", help="Output JSON report path")
    parser.add_argument("--out-preview", default="", help="Output 3x2 diagnostic preview PNG path")
    parser.add_argument("--backend", default="auto", help="auto | rtmw3d | mediapipe | smpl_npz | custom_cmd | keypoints_json")
    parser.add_argument("--fps", type=float, default=30.0, help="Target output BVH FPS")
    parser.add_argument("--infer-fps", type=float, default=0.0, help="Inference sampling FPS (0=auto: 15 CPU / 30 CUDA)")
    parser.add_argument("--start-sec", type=float, default=0.0)
    parser.add_argument("--end-sec", type=float, default=0.0)
    parser.add_argument("--max-frames", type=int, default=360)
    parser.add_argument("--device", default="auto", help="auto | cuda | cpu")
    parser.add_argument("--cache-dir", default="inputs/video-mocap-cache")
    parser.add_argument("--no-cache", action="store_true")
    parser.add_argument("--custom-cmd", default="")
    args = parser.parse_args()

    t_start = time.time()
    cfg = load_json_safe(args.config, {}) if args.config else {
        "videoPath": args.video,
        "outBvh": args.out_bvh,
        "outReport": args.out_report,
        "outPreview": args.out_preview,
        "backend": args.backend,
        "fps": args.fps,
        "inferFps": args.infer_fps if args.infer_fps > 0 else None,
        "startSec": args.start_sec,
        "endSec": args.end_sec,
        "maxFrames": args.max_frames,
        "device": args.device,
        "cacheDir": args.cache_dir,
        "useCache": not args.no_cache,
        "customCmd": args.custom_cmd,
    }

    src_path = str(cfg.get("videoPath") or "").strip()
    out_report = str(cfg.get("outReport") or "").strip()
    out_bvh = str(cfg.get("outBvh") or "").strip()
    out_preview = str(cfg.get("outPreview") or "").strip()

    def fail(msg, hint=""):
        rep = {"ok": False, "error": msg, "installHint": hint, "videoPath": src_path, "bvhPath": "", "motionPath": ""}
        write_json(out_report, rep)
        print(json.dumps(rep, ensure_ascii=False))
        sys.exit(1)

    if not src_path or not os.path.isfile(src_path):
        fail(f"Reference video/motion file not found: {src_path}")

    req_backend = str(cfg.get("backend") or "auto").strip().lower()
    backend = _pick_backend(req_backend, src_path, cfg)
    if backend == "missing":
        fail(
            "No local video-to-3D-motion backend is installed (tried rtmlib, mediapipe).",
            "Run: python -m pip install --no-deps rtmlib && python -m pip install onnxruntime opencv-python tqdm  (or pass --backend custom_cmd / a pre-extracted .bvh/.fbx/.npz file)",
        )

    stem = re.sub(r"[^a-zA-Z0-9._-]+", "_", os.path.splitext(os.path.basename(src_path))[0]).strip("_") or "video_motion"
    if not out_bvh:
        out_bvh = os.path.abspath(f"{stem}.bvh")
    os.makedirs(os.path.dirname(os.path.abspath(out_bvh)), exist_ok=True)

    # Check cache for video/SMPL extractions
    cache_dir = str(cfg.get("cacheDir") or "inputs/video-mocap-cache").strip()
    use_cache = bool(cfg.get("useCache", True)) and backend not in ("passthrough", "keypoints_json") and bool(cache_dir)
    cached_bvh = ""
    if use_cache:
        ck = _cache_key(src_path, backend, cfg)
        os.makedirs(cache_dir, exist_ok=True)
        cached_bvh = os.path.join(cache_dir, f"{stem}_{ck}.bvh")
        cached_meta = os.path.join(cache_dir, f"{stem}_{ck}.meta.json")
        if os.path.isfile(cached_bvh) and os.path.getsize(cached_bvh) > 512:
            shutil.copyfile(cached_bvh, out_bvh)
            meta = load_json_safe(cached_meta, {})
            rep = {
                "ok": True,
                "cached": True,
                "backend": backend,
                "videoPath": src_path,
                "bvhPath": out_bvh.replace("\\", "/"),
                "motionPath": out_bvh.replace("\\", "/"),
                "cachedPath": cached_bvh.replace("\\", "/"),
                "previewPath": out_preview.replace("\\", "/") if (out_preview and os.path.isfile(out_preview)) else "",
                "stats": meta.get("stats") or {},
                "elapsedSec": round(time.time() - t_start, 2),
            }
            write_json(out_report, rep)
            print(json.dumps(rep, ensure_ascii=False))
            return

    preview_written = ""
    extra_meta = {}
    motion_path = out_bvh

    try:
        if backend == "passthrough":
            ext = os.path.splitext(src_path)[1].lower()
            motion_path = out_bvh if ext == ".bvh" else (os.path.splitext(out_bvh)[0] + ext)
            if os.path.normcase(os.path.abspath(src_path)) != os.path.normcase(os.path.abspath(motion_path)):
                shutil.copyfile(src_path, motion_path)
            stats = {"passthrough": True, "format": ext.lstrip(".")}
        elif backend == "custom_cmd":
            tmpl = str(cfg.get("customCmd") or "").strip()
            if not tmpl:
                fail("backend=custom_cmd requires `customCmd` template with {video} and {out_bvh}.")
            cmd = tmpl.format(
                video=src_path,
                out_bvh=out_bvh,
                out_dir=os.path.dirname(os.path.abspath(out_bvh)),
                fps=cfg.get("fps", 30),
                start_sec=cfg.get("startSec", 0),
                end_sec=cfg.get("endSec", 0),
            )
            proc = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=int(cfg.get("timeoutSec") or 900))
            if proc.returncode != 0:
                fail(f"custom_cmd exited with code {proc.returncode}: {(proc.stderr or proc.stdout)[-400:]}")
            if not os.path.isfile(out_bvh):
                # Check if custom command wrote .fbx/.glb/.npz next to out_bvh
                found = ""
                for alt_ext in (".bvh", ".fbx", ".glb", ".npz"):
                    cand = os.path.splitext(out_bvh)[0] + alt_ext
                    if os.path.isfile(cand):
                        found = cand
                        break
                if not found:
                    fail(f"custom_cmd succeeded but did not produce {out_bvh}")
                if found.lower().endswith(".npz"):
                    convert_smpl_file(found, out_bvh, cfg)
                    motion_path = out_bvh
                else:
                    motion_path = found
            stats = {"customCmd": True}
        elif backend == "smpl_npz":
            stats = convert_smpl_file(src_path, out_bvh, cfg)
        else:
            if backend == "rtmw3d":
                pts, scores, eff_fps, previews, extra_meta = extract_rtmw3d(src_path, cfg)
            elif backend == "mediapipe":
                pts, scores, eff_fps, previews, extra_meta = extract_mediapipe(src_path, cfg)
            elif backend == "keypoints_json":
                pts, scores, eff_fps, previews, extra_meta = extract_keypoints_json(src_path, cfg)
            else:
                fail(f"Unsupported backend: {backend}")

            target_fps = float(cfg.get("fps") or 30.0)
            min_cutoff = float(cfg.get("smoothCutoff") if cfg.get("smoothCutoff") is not None else 1.4)
            beta = float(cfg.get("smoothBeta") if cfg.get("smoothBeta") is not None else 0.04)
            out_fps, root_pos, local_eulers, stats = keypoints_to_bvh_data(pts, scores, eff_fps, min_cutoff=min_cutoff, beta=beta, target_fps=target_fps)
            write_bvh(out_bvh, out_fps, root_pos, local_eulers)
            stats["fps"] = round(out_fps, 2)
            stats["durationSec"] = round(len(local_eulers) / max(1.0, out_fps), 3)
            stats.update(extra_meta)
            if previews and out_preview:
                preview_written = _save_preview_sheet(previews, out_preview)
    except Exception as exc:
        fail(f"video_to_bvh ({backend}) failed: {exc}")

    # Persist reusable BVH + sidecar tags into inputs/video-mocap-cache
    if use_cache and cached_bvh and motion_path.lower().endswith(".bvh") and os.path.isfile(motion_path):
        try:
            shutil.copyfile(motion_path, cached_bvh)
            write_json(os.path.splitext(cached_bvh)[0] + ".meta.json", {
                "sourceVideo": os.path.basename(src_path),
                "sourceType": "video_mocap",
                "backend": backend,
                "fps": stats.get("fps", 30.0),
                "durationSec": stats.get("durationSec", 0.0),
                "prompt": str(cfg.get("prompt") or ""),
                "tags": [t for t in [stem, "video_mocap", backend, str(cfg.get("category") or "")] if t],
                "stats": stats,
            })
        except OSError:
            pass

    rep = {
        "ok": True,
        "cached": False,
        "backend": backend,
        "videoPath": src_path,
        "bvhPath": out_bvh.replace("\\", "/") if os.path.isfile(out_bvh) else motion_path.replace("\\", "/"),
        "motionPath": motion_path.replace("\\", "/"),
        "cachedPath": cached_bvh.replace("\\", "/") if (cached_bvh and os.path.isfile(cached_bvh)) else "",
        "previewPath": preview_written.replace("\\", "/") if preview_written else "",
        "boneCount": len(BVH_JOINTS),
        "format": "BVH (Mixamo mixamorig:*)" if motion_path.lower().endswith(".bvh") else os.path.splitext(motion_path)[1].lstrip(".").upper(),
        "stats": stats,
        "elapsedSec": round(time.time() - t_start, 2),
    }
    write_json(out_report, rep)
    print(json.dumps(rep, ensure_ascii=False))


if __name__ == "__main__":
    main()
