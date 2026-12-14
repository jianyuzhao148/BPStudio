"""
Universal Multi-Class, Body-Adaptive 3D Character -> Spine 4.1 Pipeline (Blender 5.1)
====================================================================================
Supports ANY Mixamo-rigged character (chibi 2.5-head OR adult 6..7-head) and ALL 4 combat classes:
  - one_hand_blade      : Single katana / sword + expressive supinated left hand + seamless 3-hit combo
  - greatsword_polearm  : Heavy greatsword / spear / halberd + weighty arcs + two-hand brace & cleave
  - staff_caster        : Arcane staff / fan / wand + upright cast poise + seamless 3-hit spell cascade
  - dual_blade          : Twin blades / daggers (both hands gripped + alternating cross-slashes & twin tornado)

Zero character-specific hardcoding:
  1. Auto-discovers Armature, Character Mesh, Mixamo bone prefix (`mixamorig:`, `mixamorig1:`, or bare),
     and optional Right/Left weapon meshes.
  2. Measures real REST-pose anatomy (height, head radius, hand axes/lengths) to scale all lunges,
     leaps, head-clearance shields, floor guards, hand sculpting, and physics capsules proportionally.
  3. Builds `action1a -> action1b -> action1c` on ONE unified continuous master timeline sliced cleanly
     at shared seam frames (`0.000mm` exact continuity across stand2 -> 1A -> 1B -> 1C -> stand2!).
  4. Runs 120Hz secondary spring-damper + capsule-collision physics CONTINUOUSLY across combo chains.
  5. Exports production `.blend`, `.glb`, and machine-readable `qa-report.json`.

Usage:
  blender --background --python universal_character_pipeline.py -- --config path/to/run-config.json
"""

import argparse
import json
import math
import os
import sys
import bpy
from mathutils import Matrix, Quaternion, Vector


LOOP_ACTIONS = {"idle", "run", "drag"}

CANONICAL_ACTION_ALIASES = {
    "idle": ("idle", "stand2", "stand", "Idle", "Stand"),
    "run": ("run", "Run", "walk", "Walk"),
    "hurt": ("hurt", "Hurt", "hit", "Hit"),
    "attack": ("attack", "Attack"),
    "combo_1": ("combo_1", "action1a", "Attack1"),
    "combo_2": ("combo_2", "action1b", "Attack2"),
    "combo_3": ("combo_3", "action1c", "Attack3"),
    "skill": ("skill", "action2", "Skill", "cast"),
    "victory": ("victory", "win", "Win", "Victory"),
}

MIXAMO_CORE_SUFFIXES = [
    "Hips", "Spine", "Spine1", "Spine2", "Neck", "Head",
    "LeftShoulder", "LeftArm", "LeftForeArm", "LeftHand",
    "RightShoulder", "RightArm", "RightForeArm", "RightHand",
    "LeftUpLeg", "LeftLeg", "LeftFoot", "LeftToeBase",
    "RightUpLeg", "RightLeg", "RightFoot", "RightToeBase",
]

CLASS_PROFILES = {
    "one_hand_blade": {
        "dualWield": False,
        "weaponScaleRatio": 0.78,
        "sharpenBlade": True,
        "comboFrames": (50, 52, 77),        # 0.82s / 0.85s / 1.27s
        "lungeMul": 1.00,
        "leapMul": 1.00,
        "standBlade": Vector((-0.66, -0.56, -0.50)).normalized(),
        "standEdge": Vector((0.40, 0.30, -0.86)).normalized(),
        "runBlade": Vector((-0.92, -0.26, -0.28)).normalized(),
        "leftGuardUpper": Vector((-0.14, 0.38, -0.91)).normalized(),
        "leftGuardBend": Vector((0.84, -0.26, 0.48)).normalized(),
        "leftGuardElbow": 52.0,
        "leftGuardSupinate": -56.0,
        "hit2Mode": "rising_uppercut",
    },
    "greatsword_polearm": {
        "dualWield": False,
        "weaponScaleRatio": 1.18,
        "sharpenBlade": True,
        "comboFrames": (54, 54, 82),        # 0.88s / 0.88s / 1.35s (weightier!)
        "lungeMul": 1.12,
        "leapMul": 0.92,
        "standBlade": Vector((-0.52, -0.44, 0.73)).normalized(),   # Heroic shoulder-rest / upright polearm!
        "standEdge": Vector((0.60, 0.35, 0.72)).normalized(),
        "runBlade": Vector((-0.88, -0.34, 0.33)).normalized(),
        "leftGuardUpper": Vector((0.18, 0.24, -0.95)).normalized(),
        "leftGuardBend": Vector((0.55, -0.68, 0.48)).normalized(),
        "leftGuardElbow": 72.0,
        "leftGuardSupinate": -88.0,
        "hit2Mode": "heavy_thrust",
    },
    "staff_caster": {
        "dualWield": False,
        "weaponScaleRatio": 1.22,
        "sharpenBlade": False,
        "comboFrames": (50, 52, 76),        # 0.82s / 0.85s / 1.25s
        "lungeMul": 0.72,
        "leapMul": 0.88,
        "standBlade": Vector((0.12, -0.18, 0.98)).normalized(),    # Upright arcane staff!
        "standEdge": Vector((0.96, 0.20, -0.18)).normalized(),
        "runBlade": Vector((-0.42, -0.26, 0.87)).normalized(),
        "leftGuardUpper": Vector((0.16, 0.34, -0.92)).normalized(),
        "leftGuardBend": Vector((0.68, -0.38, 0.62)).normalized(),
        "leftGuardElbow": 68.0,
        "leftGuardSupinate": -92.0,
        "hit2Mode": "sky_channel",
    },
    "dual_blade": {
        "dualWield": True,
        "weaponScaleRatio": 0.56,
        "sharpenBlade": True,
        "comboFrames": (48, 50, 74),        # 0.78s / 0.82s / 1.22s (ultra-snappy!)
        "lungeMul": 1.15,
        "leapMul": 1.08,
        "standBlade": Vector((-0.62, -0.58, -0.52)).normalized(),
        "standEdge": Vector((0.40, 0.30, -0.86)).normalized(),
        "runBlade": Vector((-0.94, -0.22, -0.26)).normalized(),
        "leftGuardUpper": Vector((0.24, 0.48, -0.84)).normalized(),
        "leftGuardBend": Vector((0.76, -0.34, 0.55)).normalized(),
        "leftGuardElbow": 66.0,
        "leftGuardSupinate": -84.0,
        "hit2Mode": "twin_fang",
    },
}


# ---------------------------------------------------------------------------
# Math & Curve Utilities
# ---------------------------------------------------------------------------
def clamp01(x):
    return 0.0 if x < 0.0 else (1.0 if x > 1.0 else x)


def smoothstep(e0, e1, x):
    if abs(e1 - e0) < 1e-6:
        return 1.0 if x >= e1 else 0.0
    t = clamp01((x - e0) / (e1 - e0))
    return t * t * (3.0 - 2.0 * t)


def ease_in_out(t, mode="smooth"):
    t = clamp01(t)
    if mode == "linear":
        return t
    if mode == "snap":
        return 1.0 - (1.0 - t) ** 3
    if mode == "in":
        return t * t * t
    if mode == "out":
        return 1.0 - (1.0 - t) ** 2.4
    if mode == "hold":
        return t * 0.15 + smoothstep(0.0, 1.0, t) * 0.85
    return t * t * (3.0 - 2.0 * t)


def eval_scalar_track(knots, u):
    if u <= knots[0][0]:
        return float(knots[0][1])
    if u >= knots[-1][0]:
        return float(knots[-1][1])
    for i in range(len(knots) - 1):
        u0, v0 = knots[i][0], knots[i][1]
        mode = knots[i][2] if len(knots[i]) > 2 else "smooth"
        u1, v1 = knots[i + 1][0], knots[i + 1][1]
        if u0 <= u <= u1:
            t = ease_in_out((u - u0) / max(1e-6, u1 - u0), mode)
            return v0 + (v1 - v0) * t
    return float(knots[-1][1])


def eval_vec_track(knots, u):
    if u <= knots[0][0]:
        return knots[0][1].normalized()
    if u >= knots[-1][0]:
        return knots[-1][1].normalized()
    for i in range(len(knots) - 1):
        u0, v0 = knots[i][0], knots[i][1].normalized()
        mode = knots[i][2] if len(knots[i]) > 2 else "smooth"
        u1, v1 = knots[i + 1][0], knots[i + 1][1].normalized()
        if u0 <= u <= u1:
            t = ease_in_out((u - u0) / max(1e-6, u1 - u0), mode)
            q = v0.rotation_difference(v1)
            return (Quaternion().slerp(q, t) @ v0).normalized()
    return knots[-1][1].normalized()


def iter_fcurves(action):
    if hasattr(action, "layers"):
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for fc in bag.fcurves:
                        yield fc
    elif hasattr(action, "fcurves"):
        for fc in action.fcurves:
            yield fc


def unwrap_quats(qs):
    if not qs:
        return []
    out = [qs[0].normalized()]
    for q in qs[1:]:
        qn = q.normalized()
        if out[-1].dot(qn) < 0.0:
            qn = -qn
        out.append(qn)
    return out


def write_bone_quats(rig, act, bone_name, frames, quats):
    rig.animation_data.action = act
    pb = rig.pose.bones[bone_name]
    pb.rotation_mode = "QUATERNION"
    dp = 'pose.bones["' + bone_name + '"].rotation_quaternion'
    qs = unwrap_quats(quats)
    fcs = [None, None, None, None]
    for fc in iter_fcurves(act):
        if fc.data_path == dp and 0 <= fc.array_index < 4:
            fcs[fc.array_index] = fc
    if any(fc is None for fc in fcs):
        pb.rotation_quaternion = qs[0]
        pb.keyframe_insert(data_path="rotation_quaternion", frame=frames[0])
        fcs = [None, None, None, None]
        for fc in iter_fcurves(act):
            if fc.data_path == dp and 0 <= fc.array_index < 4:
                fcs[fc.array_index] = fc
    for idx in range(4):
        fc = fcs[idx]
        while len(fc.keyframe_points):
            fc.keyframe_points.remove(fc.keyframe_points[-1], fast=True)
        fc.keyframe_points.add(len(frames))
        for k, (f, q) in enumerate(zip(frames, qs)):
            fc.keyframe_points[k].co = (float(f), float(q[idx]))
            fc.keyframe_points[k].interpolation = "LINEAR"
        fc.update()


def write_bone_locs(rig, act, bone_name, frames, locs):
    rig.animation_data.action = act
    pb = rig.pose.bones[bone_name]
    dp = 'pose.bones["' + bone_name + '"].location'
    fcs = [None, None, None]
    for fc in iter_fcurves(act):
        if fc.data_path == dp and 0 <= fc.array_index < 3:
            fcs[fc.array_index] = fc
    if any(fc is None for fc in fcs):
        pb.location = locs[0]
        pb.keyframe_insert(data_path="location", frame=frames[0])
        fcs = [None, None, None]
        for fc in iter_fcurves(act):
            if fc.data_path == dp and 0 <= fc.array_index < 3:
                fcs[fc.array_index] = fc
    for idx in range(3):
        fc = fcs[idx]
        while len(fc.keyframe_points):
            fc.keyframe_points.remove(fc.keyframe_points[-1], fast=True)
        fc.keyframe_points.add(len(frames))
        for k, (f, loc) in enumerate(zip(frames, locs)):
            fc.keyframe_points[k].co = (float(f), float(loc[idx]))
            fc.keyframe_points[k].interpolation = "LINEAR"
        fc.update()


def rotate_bone_world_axis(rig, pb, world_axis, deg):
    q0 = pb.rotation_quaternion.copy()
    if abs(deg) < 1e-4:
        return q0
    m3 = (rig.matrix_world @ pb.matrix).to_3x3().normalized()
    ax_l = (m3.inverted() @ Vector(world_axis).normalized()).normalized()
    dq = Quaternion(ax_l, math.radians(deg))
    q1 = (q0 @ dq).normalized()
    return -q1 if q0.dot(q1) < 0.0 else q1


def aim_bone_world_dir(rig, pb, target_dir_w, blend=1.0):
    mw = rig.matrix_world
    cur_v = ((mw @ pb.tail) - (mw @ pb.head)).normalized()
    tgt_v = target_dir_w.normalized()
    q_align_w = cur_v.rotation_difference(tgt_v).normalized()
    m3 = (mw @ pb.matrix).to_3x3().normalized()
    q_w = m3.to_quaternion().normalized()
    dq_l = (q_w.inverted() @ q_align_w @ q_w).normalized()
    q0 = pb.rotation_quaternion.copy()
    q_tgt = (q0 @ dq_l).normalized()
    if q0.dot(q_tgt) < 0.0:
        q_tgt = -q_tgt
    return q0.slerp(q_tgt, clamp01(blend)).normalized()


# ---------------------------------------------------------------------------
# Auto-Discovery & Live Anatomy Measurement (Zero Character Hardcoding!)
# ---------------------------------------------------------------------------
def build_bone_map(rig):
    """Map canonical Mixamo suffix (e.g. 'Hips', 'RightHand') -> exact bone name in `rig`."""
    bmap = {}
    all_names = [b.name for b in rig.data.bones]
    lower_lookup = {n.lower(): n for n in all_names}
    for suf in MIXAMO_CORE_SUFFIXES:
        sl = suf.lower()
        found = None
        for cand in (f"mixamorig:{suf}", suf):
            if cand.lower() in lower_lookup:
                found = lower_lookup[cand.lower()]
                break
        if not found:
            for n in all_names:
                tail = n.split(":")[-1].lower()
                if tail == sl:
                    found = n
                    break
        if found:
            bmap[suf] = found
    return bmap


def discover_scene_objects(rig_hint=None):
    armatures = [o for o in bpy.data.objects if o.type == "ARMATURE"]
    if not armatures:
        raise RuntimeError("No Armature object found in scene!")
    rig = None
    if rig_hint and rig_hint in bpy.data.objects:
        rig = bpy.data.objects[rig_hint]
    else:
        rig = max(armatures, key=lambda o: len(o.data.bones))

    char_meshes = [
        o for o in bpy.data.objects
        if o.type == "MESH" and any(m.type == "ARMATURE" and m.object == rig for m in o.modifiers)
    ]
    if not char_meshes:
        raise RuntimeError(f"No skinned character mesh found bound to armature '{rig.name}'!")
    char = max(char_meshes, key=lambda o: len(o.data.vertices))

    # Discover already-attached right/left weapons (BONE-parented to RightHand/LeftHand)
    bmap = build_bone_map(rig)
    r_hand_name = bmap.get("RightHand", "")
    l_hand_name = bmap.get("LeftHand", "")
    weapon_r, weapon_l = None, None
    for o in bpy.data.objects:
        if o.type != "MESH" or o == char:
            continue
        if o.parent == rig and o.parent_type == "BONE":
            if o.parent_bone == r_hand_name:
                weapon_r = o
            elif o.parent_bone == l_hand_name:
                weapon_l = o
    return rig, char, bmap, weapon_r, weapon_l


def import_and_attach_weapon(rig, bmap, weapon_path, side, char_height, scale_ratio, sharpen=True):
    """Import a static weapon GLB/FBX, scale proportionally to char_height, optionally sharpen,
    and rigidly BONE-parent to RightHand or LeftHand."""
    if not weapon_path or not os.path.exists(weapon_path):
        return None
    before = set(bpy.data.objects)
    ext = os.path.splitext(weapon_path)[1].lower()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=weapon_path)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=weapon_path)
    else:
        raise RuntimeError(f"Unsupported weapon format: {weapon_path}")
    added = [o for o in bpy.data.objects if o not in before]
    meshes = [o for o in added if o.type == "MESH"]
    if not meshes:
        return None
    # Join multi-part weapon meshes cleanly
    bpy.ops.object.select_all(action="DESELECT")
    for m in meshes:
        m.select_set(True)
    bpy.context.view_layer.objects.active = meshes[0]
    if len(meshes) > 1:
        bpy.ops.object.join()
    wobj = bpy.context.view_layer.objects.active
    wobj.name = f"Universal_Weapon_{side.upper()}"
    # Clean unused empties imported with weapon
    for o in added:
        if o != wobj and o.name in bpy.data.objects and o.type != "MESH":
            bpy.data.objects.remove(o, do_unlink=True)

    # Bake current transforms & normalize longest axis along +X (hilt at x=0, tip at x=+len)
    bpy.ops.object.select_all(action="DESELECT")
    wobj.select_set(True)
    bpy.context.view_layer.objects.active = wobj
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    xs = [v.co.x for v in wobj.data.vertices]
    ys = [v.co.y for v in wobj.data.vertices]
    zs = [v.co.z for v in wobj.data.vertices]
    spans = [max(xs) - min(xs), max(ys) - min(ys), max(zs) - min(zs)]
    long_axis = spans.index(max(spans))
    # Rotate so longest span runs along +X
    if long_axis == 1:
        rot = Matrix.Rotation(math.radians(-90.0), 4, "Z")
    elif long_axis == 2:
        rot = Matrix.Rotation(math.radians(90.0), 4, "Y")
    else:
        rot = Matrix.Identity(4)
    if long_axis != 0:
        for v in wobj.data.vertices:
            v.co = rot @ v.co
        wobj.data.update()

    xs = [v.co.x for v in wobj.data.vertices]
    ys = [v.co.y for v in wobj.data.vertices]
    zs = [v.co.z for v in wobj.data.vertices]
    cur_len = max(1e-4, max(xs) - min(xs))
    target_len = max(0.25, char_height * scale_ratio)
    s_fac = target_len / cur_len
    min_x = min(xs)
    mid_y = 0.5 * (min(ys) + max(ys))
    mid_z = 0.5 * (min(zs) + max(zs))
    # Place grip pivot at ~16% from hilt end
    grip_x = min_x + cur_len * 0.16
    for v in wobj.data.vertices:
        v.co = Vector(((v.co.x - grip_x) * s_fac, (v.co.y - mid_y) * s_fac, (v.co.z - mid_z) * s_fac))
        if sharpen:
            u_blade = smoothstep(target_len * 0.22, target_len * 0.84, v.co.x)
            if u_blade > 0.0:
                v.co.y *= (1.0 - 0.36 * u_blade)
                tip_t = smoothstep(target_len * 0.72, target_len * 0.86, v.co.x)
                v.co.z *= (1.0 - 0.45 * tip_t)
    wobj.data.update()

    hand_bone = bmap.get("RightHand" if side == "r" else "LeftHand")
    if hand_bone:
        wobj.parent = rig
        wobj.parent_type = "BONE"
        wobj.parent_bone = hand_bone
        wobj.matrix_parent_inverse = Matrix.Identity(4)
        wobj.location = Vector((0.0, 0.0, 0.0))
        wobj.rotation_euler = (0.0, 0.0, 0.0)
    return wobj


def measure_anatomy(rig, char, bmap, body_type="auto"):
    """Measure real REST-pose character dimensions so EVERY coordinate adapts to chibi OR adult!"""
    prev_mode = rig.data.pose_position
    rig.data.pose_position = "REST"
    bpy.context.view_layer.update()

    mw_char = char.matrix_world
    zs = [(mw_char @ v.co).z for v in char.data.vertices]
    min_z, max_z = min(zs), max(zs)
    height = max(0.30, max_z - min_z)

    mw_rig = rig.matrix_world
    def bhead(suf):
        return mw_rig @ rig.data.bones[bmap[suf]].head_local
    def btail(suf):
        return mw_rig @ rig.data.bones[bmap[suf]].tail_local

    hips_p = bhead("Hips")
    head_p = bhead("Head")
    head_span_z = max(0.12, max_z - head_p.z)
    head_ratio = head_span_z / height
    detected_body = "chibi" if head_ratio >= 0.28 else "adult"
    effective_body = detected_body if body_type == "auto" else body_type

    l_hand_h, l_hand_t = bhead("LeftHand"), btail("LeftHand")
    r_hand_h, r_hand_t = bhead("RightHand"), btail("RightHand")
    l_arm_len = (bhead("LeftHand") - bhead("LeftArm")).length
    r_arm_len = (bhead("RightHand") - bhead("RightArm")).length

    l_sh = bhead("LeftArm")
    r_sh = bhead("RightArm")
    left_xy = Vector((l_sh.x - r_sh.x, l_sh.y - r_sh.y, 0.0))
    left_xy = left_xy.normalized() if left_xy.length > 1e-4 else Vector((0.0, 1.0, 0.0))
    fwd_xy = left_xy.cross(Vector((0.0, 0.0, 1.0))).normalized()
    if "LeftFoot" in bmap and "LeftToeBase" in bmap:
        foot_dir = bhead("LeftToeBase") - bhead("LeftFoot")
        foot_xy = Vector((foot_dir.x, foot_dir.y, 0.0))
        if foot_xy.length > 1e-4 and foot_xy.dot(fwd_xy) < 0.0:
            fwd_xy = -fwd_xy
            left_xy = -left_xy

    rig.data.pose_position = prev_mode
    bpy.context.view_layer.update()

    scale = height / 1.00
    return {
        "height": height,
        "minZ": min_z,
        "maxZ": max_z,
        "hipsZ": hips_p.z,
        "headZ": head_p.z,
        "headCenterOffsetZ": head_span_z * 0.42,
        "headSpanZ": head_span_z,
        "headClearance": height * (0.31 if effective_body == "chibi" else 0.19),
        "armLen": 0.5 * (l_arm_len + r_arm_len),
        "scale": scale,
        "detectedBodyType": detected_body,
        "bodyType": effective_body,
        "headRatio": round(head_ratio, 3),
        "fwdXY": [round(fwd_xy.x, 4), round(fwd_xy.y, 4), 0.0],
        "leftXY": [round(left_xy.x, 4), round(left_xy.y, 4), 0.0],
    }


def sculpt_hands_adaptive(char, rig, bmap, dual_wield=False):
    """Adaptively sculpt Tripo flat T-pose hands in bone-local coordinates (ZERO hardcoded coordinates!)."""
    prev_mode = rig.data.pose_position
    rig.data.pose_position = "REST"
    bpy.context.view_layer.update()

    me = char.data
    mw_char_inv = char.matrix_world.inverted()
    mw_rig = rig.matrix_world

    def sculpt_one_hand(bone_suffix, curl_min_deg, curl_max_deg, length_compact):
        bname = bmap.get(bone_suffix)
        if not bname:
            return 0
        vg = char.vertex_groups.get(bname)
        if vg is None:
            return 0
        bone = rig.data.bones[bname]
        b_mat_w = mw_rig @ bone.matrix_local
        b_mat_c = mw_char_inv @ b_mat_w
        b_mat_c_inv = b_mat_c.inverted()

        # Measure real hand span along bone local +Y (fingers direction)
        local_ys = []
        for v in me.vertices:
            for g in v.groups:
                if g.group == vg.index and g.weight > 0.35:
                    local_ys.append((b_mat_c_inv @ v.co).y)
                    break
        if not local_ys:
            return 0
        y_min, y_max = min(local_ys), max(local_ys)
        h_span = y_max - y_min
        if h_span < 0.025:
            return 0
        # Idempotency check: if already heavily curled (aspect Z/Y large), skip
        local_zs = [
            (b_mat_c_inv @ v.co).z
            for v in me.vertices
            if any(g.group == vg.index and g.weight > 0.35 for g in v.groups)
        ]
        if (max(local_zs) - min(local_zs)) / max(1e-4, h_span) > 0.72:
            return 0

        y_knuckle = y_min + h_span * 0.34
        z_palm = 0.0
        count = 0
        for v in me.vertices:
            w = 0.0
            for g in v.groups:
                if g.group == vg.index:
                    w = g.weight
                    break
            if w < 0.20:
                continue
            lp = b_mat_c_inv @ v.co
            u_f = smoothstep(y_knuckle - h_span * 0.08, y_max, lp.y)
            if u_f > 0.0:
                curl_rad = math.radians((curl_min_deg + (curl_max_deg - curl_min_deg) * u_f) * (u_f ** 1.12))
                dy = (lp.y - y_knuckle) * (1.0 - length_compact * u_f)
                dz = lp.z - z_palm
                # Positive +Z in Mixamo hand bone space points toward PALM
                ny = y_knuckle + dy * math.cos(curl_rad) - dz * math.sin(curl_rad)
                nz = z_palm + dy * math.sin(curl_rad) + dz * math.cos(curl_rad)
                nx = lp.x * (1.0 - 0.18 * u_f)
                new_co = b_mat_c @ Vector((nx, ny, nz))
                v.co = v.co.lerp(new_co, min(1.0, w * 1.12))
                count += 1
        return count

    l_cnt = sculpt_one_hand("LeftHand", 68.0 if dual_wield else 24.0, 92.0 if dual_wield else 36.0, 0.16 if dual_wield else 0.13)
    r_cnt = sculpt_one_hand("RightHand", 74.0, 96.0, 0.18)
    if l_cnt or r_cnt:
        me.update()
    rig.data.pose_position = prev_mode
    bpy.context.view_layer.update()
    print(f"[HandsAdaptive] Sculpted verts: Left={l_cnt}, Right={r_cnt} (dualWield={dual_wield})")


# ---------------------------------------------------------------------------
# Natural Anatomical 3-Bone Left Arm (Supinated, Zero Droop!)
# ---------------------------------------------------------------------------
def pose_natural_left_arm(rig, bmap, upper_dir_w, bend_toward_w, elbow_deg, wrist_pitch_deg=2.0, blend=1.0, supinate_deg=-80.0):
    deps = bpy.context.evaluated_depsgraph_get()
    mw = rig.matrix_world
    pb_la = rig.pose.bones[bmap["LeftArm"]]
    pb_lf = rig.pose.bones[bmap["LeftForeArm"]]
    pb_lh = rig.pose.bones[bmap["LeftHand"]]

    q0_la = pb_la.rotation_quaternion.copy()
    cur_y = ((mw @ pb_la.tail) - (mw @ pb_la.head)).normalized()
    tgt_y = upper_dir_w.normalized()
    q_w = cur_y.rotation_difference(tgt_y).normalized()

    la_m3 = (mw @ pb_la.matrix).to_3x3().normalized()
    cur_bend_w = (la_m3 @ Vector((-1.0, 0.0, 0.0))).normalized()
    bend_after = (q_w @ cur_bend_w).normalized()
    ba_p = bend_after - tgt_y * bend_after.dot(tgt_y)
    bt_p = bend_toward_w.normalized() - tgt_y * bend_toward_w.normalized().dot(tgt_y)
    if ba_p.length > 1e-4 and bt_p.length > 1e-4:
        roll_q = ba_p.normalized().rotation_difference(bt_p.normalized())
        q_w = (roll_q @ q_w).normalized()

    la_q_w = la_m3.to_quaternion().normalized()
    dq_la = (la_q_w.inverted() @ q_w @ la_q_w).normalized()
    q_tgt_la = (q0_la @ dq_la).normalized()
    if q0_la.dot(q_tgt_la) < 0.0:
        q_tgt_la = -q_tgt_la
    q_la = q0_la.slerp(q_tgt_la, clamp01(blend)).normalized()

    q0_lf = pb_lf.rotation_quaternion.copy()
    q_hinge = Quaternion((0.0, 0.0, 1.0), math.radians(max(8.0, min(105.0, elbow_deg))))
    q_fore_twist = Quaternion((0.0, 1.0, 0.0), math.radians(supinate_deg * 0.45))
    q_tgt_lf = (q_hinge @ q_fore_twist).normalized()
    if q0_lf.dot(q_tgt_lf) < 0.0:
        q_tgt_lf = -q_tgt_lf
    q_lf = q0_lf.slerp(q_tgt_lf, clamp01(blend)).normalized()

    q0_lh = pb_lh.rotation_quaternion.copy()
    q_tgt_lh = (
        Quaternion((0.0, 1.0, 0.0), math.radians(supinate_deg * 0.55))
        @ Quaternion((1.0, 0.0, 0.0), math.radians(max(-4.0, min(10.0, wrist_pitch_deg))))
    ).normalized()
    if q0_lh.dot(q_tgt_lh) < 0.0:
        q_tgt_lh = -q_tgt_lh
    q_lh = q0_lh.slerp(q_tgt_lh, clamp01(blend)).normalized()

    pb_la.rotation_quaternion = q_la
    pb_lf.rotation_quaternion = q_lf
    pb_lh.rotation_quaternion = q_lh
    deps.update()
    return q_la, q_lf, q_lh


def orient_weapon_world(rig, hand_bone_name, weapon_obj, hilt_l, tip_l, desired_blade_w, desired_edge_w, blend=1.0):
    deps = bpy.context.evaluated_depsgraph_get()
    deps.update()
    pb_h = rig.pose.bones[hand_bone_name]
    q_cur = pb_h.rotation_quaternion.copy()
    if weapon_obj is None:
        return aim_bone_world_dir(rig, pb_h, desired_blade_w, blend)
    dmw = weapon_obj.evaluated_get(deps).matrix_world
    cur_b = ((dmw @ tip_l) - (dmw @ hilt_l)).normalized()
    cur_e = (dmw.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()

    tgt_b = desired_blade_w.normalized()
    q_align_w = cur_b.rotation_difference(tgt_b).normalized()
    e_after = (q_align_w @ cur_e).normalized()
    e_after_p = e_after - tgt_b * e_after.dot(tgt_b)
    e_tgt_p = desired_edge_w - tgt_b * desired_edge_w.dot(tgt_b)
    if e_after_p.length > 1e-4 and e_tgt_p.length > 1e-4:
        roll_q = e_after_p.normalized().rotation_difference(e_tgt_p.normalized())
        q_align_w = (roll_q @ q_align_w).normalized()

    h_q_w = (rig.matrix_world @ pb_h.matrix).to_3x3().normalized().to_quaternion().normalized()
    dq_local = (h_q_w.inverted() @ q_align_w @ h_q_w).normalized()
    q_tgt = (q_cur @ dq_local).normalized()
    if q_cur.dot(q_tgt) < 0.0:
        q_tgt = -q_tgt
    return q_cur.slerp(q_tgt, clamp01(blend)).normalized()


# ---------------------------------------------------------------------------
# Action Creation & Unified Seamless 3-Hit Master Timeline (All 4 Classes!)
# ---------------------------------------------------------------------------
def ensure_base_actions(rig, bmap):
    """Ensure the 9 universal game-agnostic actions exist (importing/aliasing legacy names if present)."""
    if rig.animation_data is None:
        rig.animation_data_create()
    required = [
        ("idle", 150), ("run", 44), ("hurt", 54), ("attack", 64),
        ("combo_1", 50), ("combo_2", 52), ("combo_3", 77),
        ("skill", 82), ("victory", 120),
    ]
    # Alias existing actions from arbitrary incoming .blend/.glb files onto canonical names
    for canon, aliases in CANONICAL_ACTION_ALIASES.items():
        if canon in bpy.data.actions:
            continue
        for alt in aliases:
            if alt in bpy.data.actions:
                cp = bpy.data.actions[alt].copy()
                cp.name = canon
                cp.use_fake_user = True
                break

    if "idle" not in bpy.data.actions:
        act = bpy.data.actions.new("idle")
        act.use_fake_user = True
        rig.animation_data.action = act
        frames = list(range(1, 151))
        for suf in MIXAMO_CORE_SUFFIXES:
            bn = bmap.get(suf)
            if not bn:
                continue
            pb = rig.pose.bones[bn]
            pb.rotation_mode = "QUATERNION"
            if suf == "Hips":
                write_bone_locs(rig, act, bn, frames, [pb.location.copy() for _ in frames])
            write_bone_quats(rig, act, bn, frames, [pb.rotation_quaternion.copy() for _ in frames])

    idle_act = bpy.data.actions["idle"]
    for aname, n_f in required:
        if aname not in bpy.data.actions:
            reset_action_to_constant_pose(rig, idle_act, aname, n_f)


def reset_action_to_constant_pose(rig, template_act, target_name, n_frames):
    old = bpy.data.actions.get(target_name)
    if old is not None:
        old.use_fake_user = False
        old.name = f"__old_{target_name}"
        bpy.data.actions.remove(old, do_unlink=True)
    act = template_act.copy()
    act.name = target_name
    act.use_fake_user = True
    frames = list(range(1, n_frames + 1))
    for fc in list(iter_fcurves(act)):
        v0 = float(fc.evaluate(1.0))
        while len(fc.keyframe_points):
            fc.keyframe_points.remove(fc.keyframe_points[-1], fast=True)
        fc.keyframe_points.add(n_frames)
        for k, f in enumerate(frames):
            fc.keyframe_points[k].co = (float(f), v0)
            fc.keyframe_points[k].interpolation = "LINEAR"
        fc.update()
    return act


def polish_noncombat_actions(rig, bmap, cls_prof, weapon_r, hilt_r, tip_r, weapon_l, hilt_l, tip_l):
    """Apply weapon-class-appropriate idle/run/victory poses with anatomically supinated off-hand."""
    sc = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()
    dual = cls_prof["dualWield"]
    r_hand = bmap["RightHand"]
    l_hand = bmap["LeftHand"]

    for aname in ("idle", "run", "victory"):
        if aname not in bpy.data.actions:
            continue
        act = bpy.data.actions[aname]
        rig.animation_data.action = act
        f0, f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))
        frames = list(range(f0, f1 + 1))
        n = len(frames)
        la_qs, lf_qs, lh_qs = [], [], []
        rh_qs = []
        for k, f in enumerate(frames):
            u = k / max(1, n - 1)
            sc.frame_set(f)
            deps.update()
            if aname == "idle":
                s = math.sin(u * math.pi * 2.0)
                u_dir = (cls_prof["leftGuardUpper"] + Vector((0.04 * s, 0.02 * s, 0.03 * s))).normalized()
                b_dir = cls_prof["leftGuardBend"]
                q_la, q_lf, q_lh = pose_natural_left_arm(
                    rig, bmap, u_dir, b_dir,
                    cls_prof["leftGuardElbow"] + 5.0 * s, 3.0, blend=0.96,
                    supinate_deg=cls_prof["leftGuardSupinate"],
                )
                if dual and weapon_l is not None:
                    q_lh = orient_weapon_world(rig, l_hand, weapon_l, hilt_l, tip_l, Vector((-0.55, 0.62, -0.56)), Vector((0.40, -0.30, -0.86)), blend=0.95)
                q_rh = orient_weapon_world(rig, r_hand, weapon_r, hilt_r, tip_r, cls_prof["standBlade"], cls_prof["standEdge"], blend=0.95)
            elif aname == "run":
                swing = math.sin(u * math.pi * 2.0)
                if dual:
                    u_dir = Vector((-0.64 + 0.14 * swing, 0.44, -0.60 + 0.10 * swing)).normalized()
                    b_dir = Vector((0.52, -0.24, 0.82)).normalized()
                    q_la, q_lf, q_lh = pose_natural_left_arm(rig, bmap, u_dir, b_dir, 46.0 + 8.0 * swing, 2.0, blend=0.96, supinate_deg=-76.0)
                    if weapon_l is not None:
                        q_lh = orient_weapon_world(rig, l_hand, weapon_l, hilt_l, tip_l, Vector((-0.94, 0.22, -0.26)), Vector((0.20, -0.20, -0.96)), blend=0.96)
                else:
                    u_dir = Vector((-0.03 + 0.62 * swing, 0.35, -0.63 + 0.05 * swing)).normalized()
                    b_dir = Vector((0.78, -0.22, 0.58)).normalized()
                    q_la, q_lf, q_lh = pose_natural_left_arm(rig, bmap, u_dir, b_dir, 74.0 + 12.0 * swing, 1.0, blend=0.98, supinate_deg=-82.0)
                q_rh = orient_weapon_world(rig, r_hand, weapon_r, hilt_r, tip_r, cls_prof["runBlade"], Vector((0.20, 0.20, -0.96)), blend=0.94)
            else:
                s = math.sin(u * math.pi * 4.0)
                u_dir = Vector((0.52 + 0.14 * s, 0.44, -0.34 + 0.38 * s)).normalized()
                b_dir = Vector((0.35, -0.42, 0.84)).normalized()
                q_la, q_lf, q_lh = pose_natural_left_arm(rig, bmap, u_dir, b_dir, 68.0 + 14.0 * s, 1.0, blend=0.96, supinate_deg=-88.0)
                q_rh = orient_weapon_world(rig, r_hand, weapon_r, hilt_r, tip_r, cls_prof["standBlade"], cls_prof["standEdge"], blend=0.92)
            la_qs.append(q_la)
            lf_qs.append(q_lf)
            lh_qs.append(q_lh)
            rh_qs.append(q_rh)
        write_bone_quats(rig, act, bmap["LeftArm"], frames, la_qs)
        write_bone_quats(rig, act, bmap["LeftForeArm"], frames, lf_qs)
        write_bone_quats(rig, act, bmap["LeftHand"], frames, lh_qs)
        if weapon_r is not None:
            write_bone_quats(rig, act, r_hand, frames, rh_qs)


def build_seamless_3hit_combo_universal(rig, bmap, anatomy, cls_prof, weapon_r, hilt_r, tip_r, weapon_l, hilt_l, tip_l, tuning=None):
    """Build combo_1 -> combo_2 -> combo_3 as ONE UNIFIED CONTINUOUS timeline adapted to
    real character height, body proportion (chibi/adult), weapon class, and iterative tuning patches!"""
    tuning = tuning or {}
    sc = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()
    stand_act = bpy.data.actions["idle"]

    rig.animation_data.action = stand_act
    sc.frame_set(1)
    deps.update()
    base_locs = {pb.name: pb.location.copy() for pb in rig.pose.bones}
    base_quats = {pb.name: pb.rotation_quaternion.copy() for pb in rig.pose.bones}
    base_scales = {pb.name: pb.scale.copy() for pb in rig.pose.bones}

    hips_name = bmap["Hips"]
    hips_rest_inv = (rig.matrix_world @ rig.data.bones[hips_name].matrix_local).to_3x3().inverted()

    n_a, n_b, n_c = cls_prof["comboFrames"]
    SEAM_AB = n_a - 1
    SEAM_BC = SEAM_AB + (n_b - 1)
    N = SEAM_BC + n_c

    def fknots(raw):
        return [(k / float(N - 1), *rest) for (k, *rest) in raw]

    # Map canonical 177-frame phase points cleanly onto any class's (n_a, n_b, n_c) frame budget!
    def seg_a(frac): return int(round(frac * SEAM_AB))
    def seg_b(frac): return SEAM_AB + int(round(frac * (SEAM_BC - SEAM_AB)))
    def seg_c(frac): return SEAM_BC + int(round(frac * (N - 1 - SEAM_BC)))

    s_len = anatomy["scale"] * cls_prof["lungeMul"] * float(tuning.get("lungeMul", 1.0))
    s_hop = anatomy["scale"] * cls_prof["leapMul"] * float(tuning.get("leapMul", 1.0))
    left_sup_off = float(tuning.get("leftSupinateOffsetDeg", 0.0))
    left_elb_off = float(tuning.get("leftElbowOffsetDeg", 0.0))
    head_clear_mul = float(tuning.get("headClearanceMul", 1.0))
    floor_margin_mul = float(tuning.get("floorMarginMul", 1.0))
    if anatomy["bodyType"] == "adult":
        s_len *= 1.15
        s_hop *= 1.10

    hit2_mode = cls_prof["hit2Mode"]
    dual = cls_prof["dualWield"]
    st_b, st_e = cls_prof["standBlade"], cls_prof["standEdge"]

    lunge_x_t = fknots([
        (0, 0.0, "smooth"),
        (seg_a(0.32), -0.055 * s_len, "hold"),
        (seg_a(0.60), 0.115 * s_len, "hold"),
        (seg_a(0.80), 0.105 * s_len, "smooth"),
        (SEAM_AB, 0.095 * s_len, "smooth"),
        (seg_b(0.12), 0.080 * s_len, "snap"),
        (seg_b(0.33), 0.125 * s_len, "hold"),
        (seg_b(0.55), 0.115 * s_len, "out"),
        (SEAM_BC, 0.045 * s_len, "smooth"),
        (seg_c(0.18), 0.025 * s_len, "smooth"),
        (seg_c(0.33), 0.040 * s_len, "snap"),
        (seg_c(0.45), 0.130 * s_len, "hold"),
        (seg_c(0.63), 0.120 * s_len, "out"),
        (seg_c(0.89), 0.0, "smooth"),
        (N - 1, 0.0),
    ])
    leap_z_t = fknots([
        (0, 0.0, "smooth"),
        (seg_a(0.30), -0.052 * s_hop, "snap"),
        (seg_a(0.60), -0.058 * s_hop, "hold"),
        (seg_a(0.80), -0.052 * s_hop, "smooth"),
        (SEAM_AB, -0.048 * s_hop, "smooth"),
        (seg_b(0.12), -0.062 * s_hop, "snap"),
        (seg_b(0.33), (0.065 if hit2_mode == "sky_channel" else 0.095) * s_hop, "hold"),
        (seg_b(0.55), (0.055 if hit2_mode == "sky_channel" else 0.085) * s_hop, "out"),
        (seg_b(0.88), -0.060 * s_hop, "smooth"),
        (SEAM_BC, -0.062 * s_hop, "out"),
        (seg_c(0.17), 0.128 * s_hop, "hold"),
        (seg_c(0.33), 0.112 * s_hop, "snap"),
        (seg_c(0.45), -0.064 * s_hop, "hold"),
        (seg_c(0.63), -0.056 * s_hop, "out"),
        (seg_c(0.89), 0.0, "smooth"),
        (N - 1, 0.0),
    ])
    stride_t = fknots([
        (0, 0.0, "smooth"),
        (seg_a(0.32), -0.45, "snap"),
        (seg_a(0.60), 0.85, "hold"),
        (SEAM_AB, 0.72, "smooth"),
        (seg_b(0.33), -0.55, "hold"),
        (SEAM_BC, -0.35, "smooth"),
        (seg_c(0.45), 0.90, "hold"),
        (seg_c(0.63), 0.82, "out"),
        (seg_c(0.89), 0.0, "smooth"),
        (N - 1, 0.0),
    ])
    body_spin_t = fknots([
        (0, 0.0, "linear"),
        (seg_c(0.04), 0.0, "smooth"),
        (seg_c(0.32), 360.0, "smooth"),
        (N - 1, 360.0),
    ])
    spin_win_t = fknots([
        (0, 0.0, "linear"),
        (seg_c(0.03), 0.0, "snap"),
        (seg_c(0.09), 1.0, "linear"),
        (seg_c(0.25), 1.0, "snap"),
        (seg_c(0.33), 0.0, "linear"),
        (N - 1, 0.0),
    ])
    torso_yaw_t = fknots([
        (0, 0.0, "smooth"),
        (seg_a(0.32), -34.0, "hold"),
        (seg_a(0.60), 48.0, "hold"),
        (seg_a(0.80), 44.0, "smooth"),
        (SEAM_AB, 36.0, "smooth"),
        (seg_b(0.12), 44.0, "snap"),
        (seg_b(0.33), -36.0, "hold"),
        (seg_b(0.55), -32.0, "smooth"),
        (SEAM_BC, -34.0, "smooth"),
        (seg_c(0.18), 0.0, "smooth"),
        (seg_c(0.33), -28.0, "snap"),
        (seg_c(0.45), 38.0, "hold"),
        (seg_c(0.63), 34.0, "out"),
        (seg_c(0.89), 0.0, "smooth"),
        (N - 1, 0.0),
    ])
    torso_pitch_t = fknots([
        (0, 0.0, "smooth"),
        (seg_a(0.32), -8.0, "snap"),
        (seg_a(0.60), 20.0, "hold"),
        (seg_a(0.80), 17.0, "smooth"),
        (SEAM_AB, 14.0, "smooth"),
        (seg_b(0.12), 18.0, "snap"),
        (seg_b(0.33), -20.0, "hold"),
        (seg_b(0.55), -16.0, "smooth"),
        (SEAM_BC, -6.0, "smooth"),
        (seg_c(0.18), -10.0, "smooth"),
        (seg_c(0.33), -20.0, "snap"),
        (seg_c(0.45), 28.0, "hold"),
        (seg_c(0.63), 24.0, "out"),
        (seg_c(0.89), 0.0, "smooth"),
        (N - 1, 0.0),
    ])

    la_dir_t = fknots([
        (0, cls_prof["leftGuardUpper"], "smooth"),
        (seg_a(0.32), Vector((0.76, 0.34, -0.20)), "snap"),
        (seg_a(0.60), Vector((-0.74, 0.20, 0.64)), "hold"),
        (seg_a(0.80), Vector((-0.70, 0.22, 0.68)), "smooth"),
        (SEAM_AB, Vector((-0.52, 0.36, 0.36)), "smooth"),
        (seg_b(0.12), Vector((-0.58, 0.34, 0.42)), "snap"),
        (seg_b(0.33), Vector((0.72, 0.34, 0.26 if hit2_mode in ("sky_channel", "twin_fang") else -0.24)), "hold"),
        (seg_b(0.55), Vector((0.70, 0.34, 0.20 if hit2_mode in ("sky_channel", "twin_fang") else -0.18)), "smooth"),
        (SEAM_BC, Vector((0.72, 0.30, 0.36)), "smooth"),
        (seg_c(0.33), Vector((0.72, 0.26, 0.64)), "snap"),
        (seg_c(0.45), Vector((-0.72, 0.20, 0.66)), "hold"),
        (seg_c(0.63), Vector((-0.68, 0.20, 0.70)), "out"),
        (seg_c(0.84), Vector((-0.24, 0.44, -0.86)), "smooth"),
        (N - 1, cls_prof["leftGuardUpper"]),
    ])
    la_bend_t = fknots([
        (0, cls_prof["leftGuardBend"], "smooth"),
        (seg_a(0.32), Vector((0.45, -0.42, 0.78)), "snap"),
        (seg_a(0.60), Vector((0.48, -0.25, 0.84)), "hold"),
        (SEAM_AB, Vector((0.55, -0.25, 0.80)), "smooth"),
        (seg_b(0.33), Vector((0.45, -0.40, 0.80)), "hold"),
        (SEAM_BC, Vector((0.28, -0.44, 0.85)), "smooth"),
        (seg_c(0.33), Vector((0.15, -0.45, 0.88)), "snap"),
        (seg_c(0.45), Vector((0.50, -0.22, 0.84)), "hold"),
        (N - 1, cls_prof["leftGuardBend"]),
    ])
    la_elbow_t = fknots([
        (0, cls_prof["leftGuardElbow"], "smooth"), (seg_a(0.32), 54.0, "snap"), (seg_a(0.60), 34.0, "hold"),
        (SEAM_AB, 48.0, "smooth"), (seg_b(0.33), 52.0, "hold"), (SEAM_BC, 56.0, "smooth"),
        (seg_c(0.33), 44.0, "snap"), (seg_c(0.45), 30.0, "hold"), (seg_c(0.63), 34.0, "out"),
        (N - 1, cls_prof["leftGuardElbow"]),
    ])
    la_sup_t = fknots([
        (0, cls_prof["leftGuardSupinate"], "smooth"), (seg_a(0.32), -95.0, "snap"), (seg_a(0.60), -68.0, "hold"),
        (SEAM_AB, -76.0, "smooth"), (seg_b(0.33), -92.0, "hold"), (SEAM_BC, -96.0, "smooth"),
        (seg_c(0.33), -100.0, "snap"), (seg_c(0.45), -70.0, "hold"), (N - 1, cls_prof["leftGuardSupinate"]),
    ])
    la_blend_t = fknots([(0, 0.0, "smooth"), (5, 1.0, "linear"), (N - 7, 1.0, "smooth"), (N - 1, 0.0)])
    arm_blend_t = fknots([(0, 0.0, "smooth"), (5, 1.0, "linear"), (N - 9, 1.0, "smooth"), (N - 1, 0.0)])

    # Hit-2 blade arc adapts to weapon class (rising_uppercut / heavy_thrust / sky_channel / twin_fang)
    if hit2_mode == "heavy_thrust":
        b2_mid = Vector((0.96, -0.14, 0.22))
        b2_peak = Vector((0.88, -0.26, 0.40))
    elif hit2_mode == "sky_channel":
        b2_mid = Vector((0.68, -0.34, 0.64))
        b2_peak = Vector((0.18, -0.44, 0.88))
    else:
        b2_mid = Vector((0.90, -0.22, 0.37))
        b2_peak = Vector((-0.28, -0.64, 0.72))

    ra_dir_t = fknots([
        (0, Vector((-0.15, -0.58, -0.80)), "smooth"),
        (seg_a(0.32), Vector((-0.56, -0.78, 0.24)), "hold"),
        (seg_a(0.47), Vector((0.86, -0.48, 0.14)), "snap"),
        (seg_a(0.60), Vector((0.76, 0.60, -0.20)), "hold"),
        (seg_a(0.80), Vector((0.74, 0.58, -0.24)), "smooth"),
        (SEAM_AB, Vector((0.64, 0.64, -0.34)), "smooth"),
        (seg_b(0.12), Vector((0.60, 0.68, -0.34)), "snap"),
        (seg_b(0.22), Vector((0.92, -0.18, 0.34)), "snap"),
        (seg_b(0.33), Vector((-0.30, -0.82, 0.49)) if hit2_mode != "heavy_thrust" else Vector((0.88, -0.30, 0.36)), "hold"),
        (seg_b(0.55), Vector((-0.34, -0.80, 0.49)) if hit2_mode != "heavy_thrust" else Vector((0.82, -0.36, 0.44)), "smooth"),
        (SEAM_BC, Vector((-0.40, -0.74, 0.54)), "smooth"),
        (seg_c(0.33), Vector((-0.44, -0.72, 0.54)), "snap"),
        (seg_c(0.38), Vector((0.64, -0.52, 0.56)), "snap"),
        (seg_c(0.45), Vector((0.86, 0.22, -0.34)), "hold"),
        (seg_c(0.63), Vector((0.84, 0.20, -0.38)), "out"),
        (seg_c(0.83), Vector((0.12, -0.76, -0.64)), "smooth"),
        (N - 1, Vector((-0.15, -0.58, -0.80))),
    ])
    rf_dir_t = fknots([
        (0, Vector((0.10, -0.45, -0.88)), "smooth"),
        (seg_a(0.32), Vector((-0.44, -0.72, 0.50)), "hold"),
        (seg_a(0.47), Vector((0.92, -0.34, 0.16)), "snap"),
        (seg_a(0.60), Vector((0.72, 0.66, -0.18)), "hold"),
        (seg_a(0.80), Vector((0.70, 0.64, -0.22)), "smooth"),
        (SEAM_AB, Vector((0.60, 0.68, -0.34)), "smooth"),
        (seg_b(0.12), Vector((0.56, 0.72, -0.34)), "snap"),
        (seg_b(0.22), Vector((0.92, -0.22, 0.34)), "snap"),
        (seg_b(0.33), Vector((-0.26, -0.74, 0.62)) if hit2_mode != "heavy_thrust" else Vector((0.92, -0.22, 0.32)), "hold"),
        (seg_b(0.55), Vector((-0.30, -0.72, 0.62)) if hit2_mode != "heavy_thrust" else Vector((0.88, -0.26, 0.38)), "smooth"),
        (SEAM_BC, Vector((-0.34, -0.66, 0.67)), "smooth"),
        (seg_c(0.33), Vector((-0.38, -0.64, 0.67)), "snap"),
        (seg_c(0.38), Vector((0.76, -0.42, 0.50)), "snap"),
        (seg_c(0.45), Vector((0.88, 0.20, -0.34)), "hold"),
        (seg_c(0.63), Vector((0.86, 0.18, -0.38)), "out"),
        (seg_c(0.83), Vector((0.10, -0.70, -0.70)), "smooth"),
        (N - 1, Vector((0.10, -0.45, -0.88))),
    ])
    blade_dir_t = fknots([
        (0, st_b, "smooth"),
        (seg_a(0.32), Vector((-0.70, -0.48, 0.50)), "hold"),
        (seg_a(0.47), Vector((0.94, -0.22, 0.22)), "snap"),
        (seg_a(0.60), Vector((0.76, 0.60, -0.24)), "hold"),
        (seg_a(0.80), Vector((0.74, 0.58, -0.28)), "smooth"),
        (SEAM_AB, Vector((0.64, 0.68, -0.28)), "smooth"),
        (seg_b(0.12), Vector((0.58, 0.74, -0.28)), "snap"),
        (seg_b(0.22), b2_mid, "snap"),
        (seg_b(0.33), b2_peak, "hold"),
        (seg_b(0.55), b2_peak, "smooth"),
        (SEAM_BC, Vector((-0.52, -0.52, 0.68)), "smooth"),
        (seg_c(0.33), Vector((-0.54, -0.46, 0.70)), "snap"),
        (seg_c(0.38), Vector((0.76, -0.32, 0.56)), "snap"),
        (seg_c(0.45), Vector((0.92, 0.22, -0.28)), "hold"),
        (seg_c(0.63), Vector((0.90, 0.20, -0.32)), "out"),
        (seg_c(0.83), Vector((0.06, -0.82, -0.56)), "smooth"),
        (N - 1, st_b),
    ])
    blade_edge_t = fknots([
        (0, st_e, "smooth"),
        (seg_a(0.32), Vector((0.50, 0.34, 0.79)), "snap"),
        (seg_a(0.47), Vector((0.30, 0.45, -0.84)), "snap"),
        (seg_a(0.60), Vector((0.18, 0.42, -0.89)), "hold"),
        (SEAM_AB, Vector((-0.34, -0.46, 0.82)), "smooth"),
        (seg_b(0.22), Vector((-0.30, -0.34, 0.89)), "snap"),
        (seg_b(0.33), Vector((-0.44, -0.42, 0.79)), "hold"),
        (SEAM_BC, Vector((0.54, 0.36, 0.76)), "smooth"),
        (seg_c(0.33), Vector((0.56, 0.36, 0.75)), "snap"),
        (seg_c(0.38), Vector((0.64, 0.24, -0.73)), "snap"),
        (seg_c(0.45), Vector((-0.30, -0.20, -0.93)), "hold"),
        (seg_c(0.63), Vector((-0.32, -0.22, -0.92)), "out"),
        (N - 1, st_e),
    ])

    driven_suffixes = [
        "Hips", "Spine", "Spine1", "Spine2", "Head",
        "LeftUpLeg", "LeftLeg", "LeftFoot",
        "RightUpLeg", "RightLeg", "RightFoot",
        "LeftArm", "LeftForeArm", "LeftHand",
        "RightArm", "RightForeArm", "RightHand",
    ]
    driven_bones = [bmap[s] for s in driven_suffixes if s in bmap]
    rec_hips_loc = []
    rec_q = {bn: [] for bn in driven_bones}

    rig.animation_data.action = None
    mw = rig.matrix_world
    weapon_len_r = (tip_r - hilt_r).length if (weapon_r is not None and hilt_r is not None) else 0.75
    head_clear_dist = anatomy["headClearance"] * head_clear_mul

    for k in range(N):
        u = k / float(N - 1)
        for pb in rig.pose.bones:
            pb.location = base_locs[pb.name].copy()
            pb.rotation_quaternion = base_quats[pb.name].copy()
            pb.scale = base_scales[pb.name].copy()
        deps.update()

        lunge_x = eval_scalar_track(lunge_x_t, u)
        leap_z = eval_scalar_track(leap_z_t, u)
        stride = eval_scalar_track(stride_t, u)
        body_spin = eval_scalar_track(body_spin_t, u)
        spin_w = eval_scalar_track(spin_win_t, u)
        yaw_deg = eval_scalar_track(torso_yaw_t, u)
        pitch_deg = eval_scalar_track(torso_pitch_t, u)

        pb_hips = rig.pose.bones[hips_name]
        pb_hips.location = base_locs[hips_name] + (hips_rest_inv @ Vector((lunge_x, 0.0, leap_z)))
        q_hips = rotate_bone_world_axis(rig, pb_hips, (0, 0, 1), body_spin)
        pb_hips.rotation_quaternion = q_hips
        rec_hips_loc.append(pb_hips.location.copy())
        rec_q[hips_name].append(q_hips)
        deps.update()

        crouch = max(0.0, -leap_z) / max(0.3, anatomy["scale"])
        air = clamp01((leap_z / max(0.3, anatomy["scale"]) - 0.012) / 0.11)
        body_y_ax = (Quaternion((0.0, 0.0, 1.0), math.radians(body_spin)) @ Vector((0.0, 1.0, 0.0))).normalized()

        leg_specs = [
            ("LeftUpLeg", "LeftLeg", "LeftFoot",
             (-crouch * 370.0 - stride * 20.0) * (1.0 - air) + 14.0 * air,
             (crouch * 510.0 + max(0.0, stride) * 14.0) * (1.0 - air) + 28.0 * air),
            ("RightUpLeg", "RightLeg", "RightFoot",
             (-crouch * 330.0 + stride * 18.0) * (1.0 - air) - 42.0 * air,
             (crouch * 470.0 + max(0.0, -stride) * 14.0) * (1.0 - air) + 68.0 * air),
        ]
        for s_up, s_lo, s_ft, a_up, a_lo in leg_specs:
            a_ft = (-a_lo * 0.28) * (1.0 - air) + 18.0 * air
            for suf, ang in ((s_up, a_up), (s_lo, a_lo), (s_ft, a_ft)):
                bn = bmap.get(suf)
                if not bn:
                    continue
                pb = rig.pose.bones[bn]
                q = rotate_bone_world_axis(rig, pb, body_y_ax, ang)
                pb.rotation_quaternion = q
                rec_q[bn].append(q)
                deps.update()

        for suf, frac in (("Spine", 0.30), ("Spine1", 0.35), ("Spine2", 0.35)):
            bn = bmap.get(suf)
            if not bn:
                continue
            pb = rig.pose.bones[bn]
            q_y = rotate_bone_world_axis(rig, pb, (0, 0, 1), yaw_deg * frac)
            pb.rotation_quaternion = q_y
            deps.update()
            q_yp = rotate_bone_world_axis(rig, pb, body_y_ax, pitch_deg * frac)
            pb.rotation_quaternion = q_yp
            rec_q[bn].append(q_yp)
            deps.update()

        if "Head" in bmap:
            pb_hd = rig.pose.bones[bmap["Head"]]
            q_hd = rotate_bone_world_axis(rig, pb_hd, (0, 0, 1), -yaw_deg * 0.55)
            pb_hd.rotation_quaternion = q_hd
            deps.update()
            q_hd = rotate_bone_world_axis(rig, pb_hd, body_y_ax, -pitch_deg * 0.45)
            pb_hd.rotation_quaternion = q_hd
            rec_q[bmap["Head"]].append(q_hd)
            deps.update()

        l_dir = eval_vec_track(la_dir_t, u)
        l_bend = eval_vec_track(la_bend_t, u)
        l_elb = eval_scalar_track(la_elbow_t, u) + left_elb_off
        l_sup = eval_scalar_track(la_sup_t, u) + left_sup_off
        l_w = eval_scalar_track(la_blend_t, u)
        if spin_w > 1e-3:
            r_sh_p = mw @ rig.pose.bones[bmap["RightArm"]].head
            l_sh_p = mw @ rig.pose.bones[bmap["LeftArm"]].head
            body_l = Vector((l_sh_p.x - r_sh_p.x, l_sh_p.y - r_sh_p.y, 0.0))
            body_l = body_l.normalized() if body_l.length > 1e-4 else Vector((0.0, 1.0, 0.0))
            body_f = body_l.cross(Vector((0.0, 0.0, 1.0))).normalized()
            spin_lu = (body_l * 0.72 + body_f * 0.28 + Vector((0.0, 0.0, 0.56))).normalized()
            spin_lb = (body_f * 0.55 - body_l * 0.25 + Vector((0.0, 0.0, 0.80))).normalized()
            l_dir = (Quaternion().slerp(l_dir.rotation_difference(spin_lu), spin_w) @ l_dir).normalized()
            l_bend = (Quaternion().slerp(l_bend.rotation_difference(spin_lb), spin_w) @ l_bend).normalized()
            l_elb = l_elb * (1.0 - spin_w) + 38.0 * spin_w
            l_sup = l_sup * (1.0 - spin_w) + (-76.0) * spin_w
        q_la, q_lf, q_lh = pose_natural_left_arm(rig, bmap, l_dir, l_bend, l_elb, 2.0, l_w, supinate_deg=l_sup)
        if dual and weapon_l is not None and l_w > 0.05:
            q_lh = orient_weapon_world(rig, bmap["LeftHand"], weapon_l, hilt_l, tip_l, l_dir, Vector((0.30, -0.35, -0.88)), blend=l_w)
        rec_q[bmap["LeftArm"]].append(q_la)
        rec_q[bmap["LeftForeArm"]].append(q_lf)
        rec_q[bmap["LeftHand"]].append(q_lh)

        pb_ra = rig.pose.bones[bmap["RightArm"]]
        pb_rf = rig.pose.bones[bmap["RightForeArm"]]
        arm_w = eval_scalar_track(arm_blend_t, u)
        tgt_ra = eval_vec_track(ra_dir_t, u)
        tgt_rf = eval_vec_track(rf_dir_t, u)
        tgt_b = eval_vec_track(blade_dir_t, u)
        tgt_e = eval_vec_track(blade_edge_t, u)
        if spin_w > 1e-3:
            r_sh_p = mw @ pb_ra.head
            l_sh_p = mw @ rig.pose.bones[bmap["LeftArm"]].head
            body_r = Vector((r_sh_p.x - l_sh_p.x, r_sh_p.y - l_sh_p.y, 0.0))
            body_r = body_r.normalized() if body_r.length > 1e-4 else Vector((0.0, -1.0, 0.0))
            ccw_tan = Vector((-body_r.y, body_r.x, 0.0)).normalized()
            spin_ra = (body_r * 0.90 - ccw_tan * 0.28 + Vector((0.0, 0.0, 0.06))).normalized()
            spin_rf = (body_r * 0.86 - ccw_tan * 0.42 + Vector((0.0, 0.0, 0.10))).normalized()
            spin_b = (body_r * 0.84 - ccw_tan * 0.48 + Vector((0.0, 0.0, 0.12))).normalized()
            spin_e = (ccw_tan * 0.88 + Vector((0.0, 0.0, -0.47))).normalized()
            tgt_ra = (Quaternion().slerp(tgt_ra.rotation_difference(spin_ra), spin_w) @ tgt_ra).normalized()
            tgt_rf = (Quaternion().slerp(tgt_rf.rotation_difference(spin_rf), spin_w) @ tgt_rf).normalized()
            tgt_b = (Quaternion().slerp(tgt_b.rotation_difference(spin_b), spin_w) @ tgt_b).normalized()
            tgt_e = (Quaternion().slerp(tgt_e.rotation_difference(spin_e), spin_w) @ tgt_e).normalized()

        q_ra = aim_bone_world_dir(rig, pb_ra, tgt_ra, arm_w)
        pb_ra.rotation_quaternion = q_ra
        deps.update()
        q_rf = aim_bone_world_dir(rig, pb_rf, tgt_rf, arm_w)
        pb_rf.rotation_quaternion = q_rf
        deps.update()

        if arm_w > 0.15 and "Head" in bmap:
            rh_p = mw @ rig.pose.bones[bmap["RightHand"]].head
            hd_p = mw @ rig.pose.bones[bmap["Head"]].head + Vector((0.0, 0.0, anatomy["headCenterOffsetZ"]))
            if (rh_p - hd_p).length < head_clear_dist:
                r_sh_p = mw @ pb_ra.head
                away = (rh_p - hd_p)
                away.z = min(away.z, -0.05)
                if away.length < 0.02:
                    away = Vector((0.2, -1.0, -0.1))
                safe_ra = ((rh_p - r_sh_p).normalized() * 0.65 + away.normalized() * 0.55).normalized()
                q_ra = aim_bone_world_dir(rig, pb_ra, safe_ra, 0.85)
                pb_ra.rotation_quaternion = q_ra
                deps.update()

        rh_p = mw @ rig.pose.bones[bmap["RightHand"]].head
        floor_z = anatomy["minZ"] + 0.085 * anatomy["scale"] * floor_margin_mul
        min_bz = (floor_z - rh_p.z) / max(0.30, weapon_len_r)
        if tgt_b.z < min_bz:
            clamped_z = min(0.30, min_bz)
            xy_len = math.hypot(tgt_b.x, tgt_b.y)
            scale_xy = math.sqrt(max(1e-4, 1.0 - clamped_z * clamped_z)) / max(1e-4, xy_len)
            tgt_b = Vector((tgt_b.x * scale_xy, tgt_b.y * scale_xy, clamped_z)).normalized()

        q_rh = orient_weapon_world(rig, bmap["RightHand"], weapon_r, hilt_r, tip_r, tgt_b, tgt_e, blend=arm_w)
        rec_q[bmap["RightArm"]].append(q_ra)
        rec_q[bmap["RightForeArm"]].append(q_rf)
        rec_q[bmap["RightHand"]].append(q_rh)

    for bn in driven_bones:
        rec_q[bn] = unwrap_quats(rec_q[bn])

    segments = [
        ("combo_1", 0, SEAM_AB + 1),
        ("combo_2", SEAM_AB, SEAM_BC + 1),
        ("combo_3", SEAM_BC, N),
    ]
    seg_stats = {}
    for aname, i0, i1 in segments:
        seg_n = i1 - i0
        act = reset_action_to_constant_pose(rig, stand_act, aname, seg_n)
        frames = list(range(1, seg_n + 1))
        write_bone_locs(rig, act, hips_name, frames, rec_hips_loc[i0:i1])
        for bn in driven_bones:
            write_bone_quats(rig, act, bn, frames, rec_q[bn][i0:i1])
        seg_stats[aname] = {"frames": seg_n, "durationSec": round((seg_n - 1) / 60.0, 3)}

    # Measure exact seam continuity across idle -> combo_1 -> combo_2 -> combo_3 -> idle
    def sample_joints(aname, frame):
        rig.animation_data.action = bpy.data.actions[aname]
        sc.frame_set(frame)
        deps.update()
        pts = {bn: (mw @ rig.pose.bones[bn].tail).copy() for bn in driven_bones}
        if weapon_r is not None and tip_r is not None:
            pts["WeaponTipR"] = (weapon_r.evaluated_get(deps).matrix_world @ tip_r).copy()
        return pts

    seams = {}
    for label, (a1, f1), (a2, f2) in [
        ("idle->combo_1", ("idle", 1), ("combo_1", 1)),
        ("combo_1->combo_2", ("combo_1", n_a), ("combo_2", 1)),
        ("combo_2->combo_3", ("combo_2", n_b), ("combo_3", 1)),
        ("combo_3->idle", ("combo_3", n_c), ("idle", 1)),
    ]:
        p1, p2 = sample_joints(a1, f1), sample_joints(a2, f2)
        worst = max(((p1[k] - p2[k]).length * 1000.0 for k in p1), default=0.0)
        seams[label] = round(worst, 4)
    return seg_stats, seams


# ---------------------------------------------------------------------------
# Universal Auto Cloth / Hair / Headpiece Physics Rigging + 120Hz Continuous Solver
# ---------------------------------------------------------------------------
def _point_seg_dist(p, a, b):
    ab = b - a
    l2 = ab.dot(ab)
    t = 0.0 if l2 < 1e-8 else clamp01((p - a).dot(ab) / l2)
    return (p - (a + ab * t)).length


def clean_dirty_arm_weights(rig, char, bmap, anatomy):
    """Strip Tripo/Mixamo auto-rigging arm-weight bleed from back hair and lower skirt/cloth vertices!"""
    prev_mode = rig.data.pose_position
    rig.data.pose_position = "REST"
    bpy.context.view_layer.update()

    mw_rig = rig.matrix_world
    mw_char = char.matrix_world
    me = char.data
    height = anatomy["height"]
    fwd_xy = Vector(anatomy["fwdXY"]).normalized()

    def bhead(suf):
        return mw_rig @ rig.data.bones[bmap[suf]].head_local

    def btail(suf):
        return mw_rig @ rig.data.bones[bmap[suf]].tail_local

    l_arm_segs = []
    for a, b in (("LeftArm", "LeftForeArm"), ("LeftForeArm", "LeftHand")):
        if a in bmap and b in bmap:
            l_arm_segs.append((bhead(a), bhead(b)))
    if "LeftHand" in bmap:
        l_arm_segs.append((bhead("LeftHand"), btail("LeftHand")))

    r_arm_segs = []
    for a, b in (("RightArm", "RightForeArm"), ("RightForeArm", "RightHand")):
        if a in bmap and b in bmap:
            r_arm_segs.append((bhead(a), bhead(b)))
    if "RightHand" in bmap:
        r_arm_segs.append((bhead("RightHand"), btail("RightHand")))

    all_arm_segs = l_arm_segs + r_arm_segs
    if not all_arm_segs:
        rig.data.pose_position = prev_mode
        bpy.context.view_layer.update()
        return 0

    arm_bone_set = {
        bmap[s] for s in ("LeftShoulder", "LeftArm", "LeftForeArm", "LeftHand", "RightShoulder", "RightArm", "RightForeArm", "RightHand")
        if s in bmap
    }
    head_bn = bmap.get("Head") or bmap.get("Neck") or bmap["Hips"]
    spine_bn = bmap.get("Spine2") or bmap.get("Spine") or bmap["Hips"]
    hips_bn = bmap["Hips"]
    head_p = bhead("Head") if "Head" in bmap else (bhead("Hips") + Vector((0, 0, height * 0.42)))
    hips_p = bhead("Hips")
    arm_cap_r = height * (0.068 if anatomy["bodyType"] == "chibi" else 0.058)
    vg_names = [vg.name for vg in char.vertex_groups]

    def get_vg(name):
        return char.vertex_groups.get(name) or char.vertex_groups.new(name=name)

    cleaned = 0
    for v in me.vertices:
        arm_w = 0.0
        for g in v.groups:
            if g.weight > 1e-4 and g.group < len(vg_names) and vg_names[g.group] in arm_bone_set:
                arm_w += g.weight
        if arm_w < 0.02:
            continue
        wp = mw_char @ v.co
        d_arm = min(_point_seg_dist(wp, sa, sb) for sa, sb in all_arm_segs)
        f_rel_head = (wp - head_p).dot(fwd_xy)
        is_behind_body = f_rel_head < -height * 0.065
        is_below_waist = wp.z < hips_p.z + 0.02 * height
        if not (is_behind_body or is_below_waist):
            continue
        # Smooth distance & spatial ramp so watertight Tripo shoulder-hair bridges never tear!
        d_t = smoothstep(arm_cap_r, arm_cap_r * 1.85, d_arm)
        if is_behind_body:
            b_t = smoothstep(-height * 0.065, -height * 0.115, f_rel_head)
        else:
            b_t = smoothstep(hips_p.z + 0.02 * height, hips_p.z - 0.04 * height, wp.z)
        strip_t = d_t * b_t
        if strip_t < 0.04:
            continue
        keep_arm = 1.0 - strip_t
        reassigned = arm_w * strip_t
        new_map = {}
        for g in v.groups:
            if g.weight <= 1e-4 or g.group >= len(vg_names):
                continue
            gn = vg_names[g.group]
            gw = g.weight * keep_arm if gn in arm_bone_set else g.weight
            if gw > 1e-4:
                new_map[gn] = new_map.get(gn, 0.0) + gw
        fallback_bn = head_bn if (is_behind_body and wp.z > hips_p.z - 0.04 * height) else (hips_bn if is_below_waist else spine_bn)
        new_map[fallback_bn] = new_map.get(fallback_bn, 0.0) + reassigned
        top4 = sorted(new_map.items(), key=lambda kv: kv[1], reverse=True)[:4]
        tot = sum(w for _, w in top4)
        if tot > 1e-6:
            for g in list(v.groups):
                char.vertex_groups[g.group].remove([v.index])
            for gn, gw in top4:
                get_vg(gn).add([v.index], gw / tot, "REPLACE")
            cleaned += 1

    rig.data.pose_position = prev_mode
    bpy.context.view_layer.update()
    if cleaned:
        print(f"[WeightClean] Stripped dirty Tripo/Mixamo arm-weight bleed from {cleaned} hair/cloth vertices")
    return cleaned


def auto_rig_secondary_physics(rig, char, bmap, anatomy):
    """Automatically detect & rig flowing hair, headpiece tassels, and skirt/coat/cape cloth
    chains on ANY raw Mixamo-rigged character (zero hardcoded coordinates, chibi & adult adaptive!)."""
    prev_mode = rig.data.pose_position
    rig.data.pose_position = "REST"
    bpy.context.view_layer.update()

    mw_rig = rig.matrix_world
    mw_rig_inv = mw_rig.inverted()
    mw_char = char.matrix_world
    me = char.data

    def bhead(suf):
        return mw_rig @ rig.data.bones[bmap[suf]].head_local

    def btail(suf):
        return mw_rig @ rig.data.bones[bmap[suf]].tail_local

    height = anatomy["height"]
    min_z = anatomy["minZ"]
    max_z = anatomy["maxZ"]
    fwd_xy = Vector(anatomy["fwdXY"]).normalized()
    left_xy = Vector(anatomy["leftXY"]).normalized()

    hips_p = bhead("Hips")
    head_p = bhead("Head") if "Head" in bmap else (hips_p + Vector((0.0, 0.0, height * 0.42)))
    spine2_p = bhead("Spine2") if "Spine2" in bmap else hips_p.lerp(head_p, 0.65)
    head_span = anatomy.get("headSpanZ", max(0.14, max_z - head_p.z))
    head_r = max(0.055 * height, head_span * 0.44)

    vg_names = [vg.name for vg in char.vertex_groups]
    arm_bone_set = {
        bmap[s] for s in ("LeftShoulder", "LeftArm", "LeftForeArm", "LeftHand", "RightShoulder", "RightArm", "RightForeArm", "RightHand")
        if s in bmap
    }
    head_bone_set = {bmap[s] for s in ("Head", "Neck", "Spine2") if s in bmap}
    hips_bone_set = {bmap[s] for s in ("Hips", "Spine") if s in bmap}
    l_leg_a = bhead("LeftUpLeg") if "LeftUpLeg" in bmap else (hips_p + left_xy * (0.06 * height))
    l_leg_b = bhead("LeftLeg") if "LeftLeg" in bmap else (l_leg_a - Vector((0.0, 0.0, height * 0.22)))
    r_leg_a = bhead("RightUpLeg") if "RightUpLeg" in bmap else (hips_p - left_xy * (0.06 * height))
    r_leg_b = bhead("RightLeg") if "RightLeg" in bmap else (r_leg_a - Vector((0.0, 0.0, height * 0.22)))
    l_up_name = bmap.get("LeftUpLeg", "")
    r_up_name = bmap.get("RightUpLeg", "")

    # Precompute REST world positions and primary bone groups once
    verts_w = []
    thigh_dists = []
    for v in me.vertices:
        wp = mw_char @ v.co
        wmap = {}
        arm_w = 0.0
        head_w = 0.0
        hips_w = 0.0
        leg_up_w = 0.0
        for g in v.groups:
            if g.weight < 1e-4 or g.group >= len(vg_names):
                continue
            gn = vg_names[g.group]
            wmap[gn] = g.weight
            if gn in arm_bone_set:
                arm_w += g.weight
            if gn in head_bone_set:
                head_w += g.weight
            if gn in hips_bone_set:
                hips_w += g.weight
            if gn == l_up_name or gn == r_up_name:
                leg_up_w += g.weight
        verts_w.append((v.index, wp, wmap, arm_w, head_w, hips_w))
        if leg_up_w > 0.65 and l_leg_b.z < wp.z < l_leg_a.z:
            d_leg = min(_point_seg_dist(wp, l_leg_a, l_leg_b), _point_seg_dist(wp, r_leg_a, r_leg_b))
            thigh_dists.append(d_leg)

    thigh_dists.sort()
    leg_core_r = thigh_dists[int(len(thigh_dists) * 0.55)] if thigh_dists else (0.065 * height)
    skirt_thresh_r = max(leg_core_r * 1.16, 0.062 * height)

    # 1. Detect Flowing Back Hair (as ONE smooth curtain blended across L/Center/R) & Upper-Head Side Tassels
    hair_all = []
    tassel_l, tassel_r = [], []
    tassel_lat_min = head_r * 0.90
    tassel_z_min = head_p.z + 0.015 * height
    for idx, wp, wmap, arm_w, head_w, hips_w in verts_w:
        if arm_w > 0.25 or head_w < 0.35:
            continue
        rel = wp - head_p
        f_c = rel.dot(fwd_xy)
        l_c = rel.dot(left_xy)
        # Side protruding tassels/headpiece ornaments strictly ABOVE neck (never grabbing lower flowing hair!)
        if abs(l_c) > tassel_lat_min and f_c < head_r * 0.25 and tassel_z_min < wp.z < (max_z - 0.14 * head_span):
            (tassel_l if l_c > 0.0 else tassel_r).append((idx, wp, f_c, l_c))
            continue
        # Back flowing hair hanging behind neck/back
        if f_c < -head_r * 0.16 and (hips_p.z - 0.14 * height) < wp.z < (head_p.z + head_r * 0.60):
            hair_all.append((idx, wp, f_c, l_c))

    # 2. Detect Skirt / Coat / Apron Cloth (smooth blended curtain across front/back L/R) & Back Cape
    cloth_all = []
    cape_verts = []
    z_cloth_lo = min_z + 0.07 * height
    z_cloth_hi = hips_p.z + 0.06 * height
    for idx, wp, wmap, arm_w, head_w, hips_w in verts_w:
        if arm_w > 0.25 or head_w > 0.45:
            continue
        rel = wp - hips_p
        f_c = rel.dot(fwd_xy)
        l_c = rel.dot(left_xy)
        if z_cloth_lo < wp.z < z_cloth_hi:
            d_leg = min(_point_seg_dist(wp, l_leg_a, l_leg_b), _point_seg_dist(wp, r_leg_a, r_leg_b))
            is_flared = d_leg > skirt_thresh_r * 0.94
            is_hip_drape = (hips_w >= 0.24 and wp.z < hips_p.z - 0.010 * height)
            is_back_coat = (f_c < -max(leg_core_r * 1.15, 0.065 * height) and wp.z < hips_p.z + 0.02 * height)
            if is_flared or is_hip_drape or is_back_coat:
                cloth_all.append((idx, wp, f_c, l_c))
        if (hips_p.z - 0.10 * height) < wp.z < (spine2_p.z + 0.05 * height) and f_c < -max(leg_core_r * 1.35, 0.095 * height):
            cape_verts.append((idx, wp, f_c, l_c))

    # Build bone chain specs + smooth multi-chain blending groups (ZERO hard seams!)
    # Each group: {"name": str, "chains": [(upper, tip, parent, h_w, m_w, t_w, anchor_f, anchor_l)], "verts": [...], "z_hi": f, "z_lo": f, "max_w": f, "sigma": f}
    blend_groups = []

    def build_chain_geom(upper_name, tip_name, parent_bone, pts, min_verts, min_span_ratio):
        if len(pts) < min_verts:
            return None
        zs = [p[1].z for p in pts]
        z_hi, z_lo = max(zs), min(zs)
        span = z_hi - z_lo
        if span < height * min_span_ratio:
            return None
        z_mid = z_lo + span * 0.50
        top_pts = [p[1] for p in pts if p[1].z >= z_hi - span * 0.25] or [p[1] for p in pts]
        mid_pts = [p[1] for p in pts if abs(p[1].z - z_mid) <= span * 0.22] or [p[1] for p in pts]
        bot_pts = [p[1] for p in pts if p[1].z <= z_lo + span * 0.25] or [p[1] for p in pts]
        h_w = sum(top_pts, Vector((0, 0, 0))) / len(top_pts)
        m_w = sum(mid_pts, Vector((0, 0, 0))) / len(mid_pts)
        t_w = sum(bot_pts, Vector((0, 0, 0))) / len(bot_pts)
        h_w.z = z_hi - span * 0.05
        m_w.z = z_mid
        t_w.z = z_lo + span * 0.04
        if (m_w - h_w).length < 0.015 * height or (t_w - m_w).length < 0.015 * height:
            return None
        avg_f = sum(p[2] for p in pts) / len(pts)
        avg_l = sum(p[3] for p in pts) / len(pts)
        return (upper_name, tip_name, parent_bone, h_w, m_w, t_w, avg_f, avg_l, z_hi, z_lo)

    head_parent = bmap.get("Head") or bmap.get("Neck") or bmap["Hips"]
    hips_parent = bmap["Hips"]
    spine2_parent = bmap.get("Spine2") or bmap.get("Spine1") or hips_parent

    # Hair curtain group (smooth Gaussian blend across L / Center / R)
    if len(hair_all) >= 45:
        h_c = build_chain_geom("HairBack", "HairBackTip", head_parent, [p for p in hair_all if abs(p[3]) <= head_r * 0.45], 25, 0.09)
        h_l = build_chain_geom("Hair.L", "HairTip.L", head_parent, [p for p in hair_all if p[3] > head_r * 0.25], 22, 0.09)
        h_r = build_chain_geom("Hair.R", "HairTip.R", head_parent, [p for p in hair_all if p[3] < -head_r * 0.25], 22, 0.09)
        h_chains = [c for c in (h_c, h_l, h_r) if c is not None]
        if h_chains:
            blend_groups.append({
                "chains": h_chains,
                "verts": hair_all,
                "z_hi": max(p[1].z for p in hair_all),
                "z_lo": min(p[1].z for p in hair_all),
                "max_w": 0.78,
                "sigma": max(0.06 * height, head_r * 0.65),
                "axis": "lateral",
            })

    # Headpiece tassels (independent pendulum chains with smooth lateral entry ramp!)
    for tname, tipname, tverts in (("Tassel.L", "TasselTip.L", tassel_l), ("Tassel.R", "TasselTip.R", tassel_r)):
        tc = build_chain_geom(tname, tipname, head_parent, tverts, 16, 0.05)
        if tc is not None:
            blend_groups.append({
                "chains": [tc],
                "verts": tverts,
                "z_hi": tc[8],
                "z_lo": tc[9],
                "max_w": 0.82,
                "sigma": max(0.05 * height, head_r * 0.45),
                "axis": "tassel",
            })

    # Skirt / Coat cloth curtain group (smooth 2D Gaussian blend across front/back L/R)
    if len(cloth_all) >= 40:
        c_specs = [
            build_chain_geom("ClothFront.L", "ClothFrontTip.L", hips_parent, [p for p in cloth_all if p[2] >= -0.02 * height and p[3] >= -0.02 * height], 22, 0.06),
            build_chain_geom("ClothFront.R", "ClothFrontTip.R", hips_parent, [p for p in cloth_all if p[2] >= -0.02 * height and p[3] <= 0.02 * height], 22, 0.06),
            build_chain_geom("ClothBack.L", "ClothBackTip.L", hips_parent, [p for p in cloth_all if p[2] <= 0.02 * height and p[3] >= -0.02 * height], 22, 0.06),
            build_chain_geom("ClothBack.R", "ClothBackTip.R", hips_parent, [p for p in cloth_all if p[2] <= 0.02 * height and p[3] <= 0.02 * height], 22, 0.06),
        ]
        c_chains = [c for c in c_specs if c is not None]
        if c_chains:
            blend_groups.append({
                "chains": c_chains,
                "verts": cloth_all,
                "z_hi": max(p[1].z for p in cloth_all),
                "z_lo": min(p[1].z for p in cloth_all),
                "max_w": 0.68,
                "sigma": max(0.08 * height, leg_core_r * 1.45),
                "axis": "2d",
            })
    elif len(cape_verts) >= 45:
        cp = build_chain_geom("CapeBack", "CapeBackTip", spine2_parent, cape_verts, 45, 0.12)
        if cp is not None:
            blend_groups.append({
                "chains": [cp],
                "verts": cape_verts,
                "z_hi": cp[8],
                "z_lo": cp[9],
                "max_w": 0.72,
                "sigma": 0.12 * height,
                "axis": "2d",
            })

    if not blend_groups:
        rig.data.pose_position = prev_mode
        bpy.context.view_layer.update()
        return {"autoRigged": False, "createdBones": 0, "paintedVerts": 0}

    # Add 2-segment deform bones in Armature EDIT mode
    bpy.ops.object.select_all(action="DESELECT")
    rig.select_set(True)
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode="EDIT")
    eb = rig.data.edit_bones
    created_bones = []
    for grp in blend_groups:
        for upper_name, tip_name, parent_bone, h_w, m_w, t_w, *_ in grp["chains"]:
            if parent_bone not in eb:
                continue
            b1 = eb.get(upper_name) or eb.new(upper_name)
            b1.parent = eb[parent_bone]
            b1.use_connect = False
            b1.head = mw_rig_inv @ h_w
            b1.tail = mw_rig_inv @ m_w
            b1.use_deform = True

            b2 = eb.get(tip_name) or eb.new(tip_name)
            b2.parent = b1
            b2.use_connect = True
            b2.head = mw_rig_inv @ m_w
            b2.tail = mw_rig_inv @ t_w
            b2.use_deform = True
            created_bones.extend([upper_name, tip_name])
    bpy.ops.object.mode_set(mode="OBJECT")

    for bn in created_bones:
        if bn in rig.pose.bones:
            rig.pose.bones[bn].rotation_mode = "QUATERNION"

    # Paint silky-smooth Gaussian-blended glTF-safe (<=4 influences, normalized=1.0) vertex weights!
    def get_vg(name):
        return char.vertex_groups.get(name) or char.vertex_groups.new(name=name)

    painted_verts = set()
    for grp in blend_groups:
        chains_g = grp["chains"]
        span = max(1e-4, grp["z_hi"] - grp["z_lo"])
        sigma2 = 2.0 * grp["sigma"] * grp["sigma"]
        max_w = grp["max_w"]
        axis_mode = grp["axis"]
        for idx, wp, f_c, l_c in grp["verts"]:
            u_down = clamp01((grp["z_hi"] - wp.z) / span)
            w_sec = max_w * smoothstep(0.12, 0.78, u_down)
            if axis_mode == "tassel":
                # Smooth lateral & bottom-boundary feathering so side hair touching tassel never tears!
                w_sec *= smoothstep(tassel_lat_min, tassel_lat_min + head_r * 0.18, abs(l_c))
                w_sec *= smoothstep(tassel_z_min, tassel_z_min + 0.035 * height, wp.z)
            if w_sec < 0.03:
                continue
            tip_frac = smoothstep(0.38, 0.88, u_down)
            # Compute smooth Gaussian affinity across sibling chains in this curtain
            affs = []
            for ch in chains_g:
                df = 0.0 if axis_mode == "lateral" else (f_c - ch[6])
                dl = l_c - ch[7]
                affs.append(math.exp(-(df * df + dl * dl) / max(1e-6, sigma2)))
            aff_sum = sum(affs)
            if aff_sum < 1e-6:
                continue

            keep_scale = max(0.0, 1.0 - w_sec)
            v = me.vertices[idx]
            new_map = {}
            for g in v.groups:
                if g.weight > 1e-4:
                    gn = char.vertex_groups[g.group].name
                    gw = g.weight * keep_scale
                    if gw > 1e-4:
                        new_map[gn] = new_map.get(gn, 0.0) + gw

            for ch, a_val in zip(chains_g, affs):
                share = w_sec * (a_val / aff_sum)
                if share < 0.01:
                    continue
                wu = share * (1.0 - tip_frac)
                wt = share * tip_frac
                if wu > 1e-4:
                    new_map[ch[0]] = new_map.get(ch[0], 0.0) + wu
                if wt > 1e-4:
                    new_map[ch[1]] = new_map.get(ch[1], 0.0) + wt

            top4 = sorted(new_map.items(), key=lambda kv: kv[1], reverse=True)[:4]
            total_w = sum(gw for _, gw in top4)
            if total_w < 1e-6:
                continue
            for g in list(v.groups):
                char.vertex_groups[g.group].remove([idx])
            for gn, gw in top4:
                get_vg(gn).add([idx], gw / total_w, "REPLACE")
            painted_verts.add(idx)

    # 2-pass topological Laplacian weight smoothing across painted vertices & their 1-ring border (ZERO weight cliffs!)
    if painted_verts:
        adj = {i: [] for i in painted_verts}
        border = set()
        for e in me.edges:
            a, b = e.vertices[0], e.vertices[1]
            if a in painted_verts or b in painted_verts:
                adj.setdefault(a, []).append(b)
                adj.setdefault(b, []).append(a)
                if a not in painted_verts:
                    border.add(a)
                if b not in painted_verts:
                    border.add(b)
        smooth_set = painted_verts | border
        vg_list = [vg.name for vg in char.vertex_groups]
        w_cache = {}
        for vi in smooth_set:
            w_cache[vi] = {vg_list[g.group]: g.weight for g in me.vertices[vi].groups if g.weight > 1e-4}
        for _ in range(2):
            nxt_cache = {}
            for vi in smooth_set:
                nbs = adj.get(vi)
                if not nbs:
                    nxt_cache[vi] = w_cache[vi]
                    continue
                acc = {}
                for gn, gw in w_cache[vi].items():
                    acc[gn] = acc.get(gn, 0.0) + gw * 0.55
                nb_w = 0.45 / len(nbs)
                for nb in nbs:
                    src = w_cache.get(nb)
                    if src is None:
                        src = {vg_list[g.group]: g.weight for g in me.vertices[nb].groups if g.weight > 1e-4}
                    for gn, gw in src.items():
                        acc[gn] = acc.get(gn, 0.0) + gw * nb_w
                top4 = sorted(acc.items(), key=lambda kv: kv[1], reverse=True)[:4]
                tot = sum(w for _, w in top4)
                nxt_cache[vi] = {gn: gw / tot for gn, gw in top4} if tot > 1e-6 else w_cache[vi]
            w_cache = nxt_cache
        for vi in smooth_set:
            v = me.vertices[vi]
            for g in list(v.groups):
                char.vertex_groups[g.group].remove([vi])
            for gn, gw in w_cache[vi].items():
                if gw > 1e-4:
                    get_vg(gn).add([vi], gw, "REPLACE")

    rig.data.pose_position = prev_mode
    bpy.context.view_layer.update()
    print(f"[AutoPhysicsRig] Created {len(created_bones)} cloth/hair/headpiece bones, painted {len(painted_verts)} verts: {created_bones}")
    return {"autoRigged": True, "createdBones": len(created_bones), "paintedVerts": len(painted_verts), "bones": created_bones}


def discover_secondary_chains(rig, bmap):
    """Discover existing OR auto-rigged hair/tassel/skirt/cloth/cape secondary bone chains in parent-before-child order."""
    core_set = set(bmap.values()) | {"Root"}
    chains = []
    # Topological sort by bone depth
    sec_bones = [b for b in rig.data.bones if b.name not in core_set and b.parent is not None]
    sec_bones.sort(key=lambda b: len(b.parent_recursive))
    for i, b in enumerate(sec_bones):
        nl = b.name.lower()
        if "tassel" in nl or "ear" in nl or "ribbon" in nl:
            chains.append((b.name, b.parent.name, 22.0, 4.6, 2.4, 0.22, 30.0, "tassel", i * 0.25))
        elif "hair" in nl or "ponytail" in nl:
            is_tip = "tip" in nl or b.parent.name not in core_set
            chains.append((b.name, b.parent.name, 24.0 if is_tip else 34.0, 5.2 if is_tip else 6.6, 1.5, 0.48 if is_tip else 0.34, 24.0 if is_tip else 18.0, "hair", i * 0.18))
        elif "petal" in nl or "skirt" in nl or "cloth" in nl or "cape" in nl or "coat" in nl:
            is_tip = "tip" in nl or b.parent.name not in core_set
            chains.append((b.name, b.parent.name, 30.0 if is_tip else 44.0, 5.8 if is_tip else 7.8, 1.0, 0.28 if is_tip else 0.16, 28.0 if is_tip else 22.0, "skirt", i * 0.20))
    return chains


def push_out_of_capsule(p, a, b, radius, outward_hint):
    ab = b - a
    ab_len2 = ab.dot(ab)
    t = 0.0 if ab_len2 < 1e-8 else clamp01((p - a).dot(ab) / ab_len2)
    closest = a + ab * t
    diff = p - closest
    dist = diff.length
    if dist >= radius:
        return p
    nrm = outward_hint.normalized() if (dist < 1e-5 and outward_hint.length > 1e-5) else (diff / max(1e-5, dist))
    return closest + nrm * radius


def bake_secondary_physics_chained(rig, bmap, anatomy, chains, actions, physics_strength=1.0):
    if not chains:
        return {}
    scene = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()
    is_chained = len(actions) > 1
    first_act = actions[0]
    is_loop = (not is_chained) and (first_act.name in LOOP_ACTIONS)
    sec_set = {c[0] for c in chains}
    s_col = anatomy["scale"]
    p_mul = max(0.25, min(2.0, float(physics_strength)))
    fwd_xy = Vector(anatomy.get("fwdXY", [1.0, 0.0, 0.0])).normalized()
    left_xy = Vector(anatomy.get("leftXY", [0.0, 1.0, 0.0])).normalized()

    rest_len, rest_rel_mat = {}, {}
    for bname, pname, *_ in chains:
        b = rig.data.bones[bname]
        pb = rig.data.bones[pname]
        rest_len[bname] = max(0.02, (b.tail_local - b.head_local).length)
        rest_rel_mat[bname] = pb.matrix_local.inverted() @ b.matrix_local

    base_bones = [bmap[s] for s in (
        "Hips", "Spine", "Spine2", "Neck", "Head",
        "LeftShoulder", "RightShoulder",
        "LeftUpLeg", "LeftLeg", "LeftFoot", "RightUpLeg", "RightLeg", "RightFoot",
    ) if s in bmap]

    frame_base = []
    seg_meta = []
    for a_idx, act in enumerate(actions):
        rig.animation_data.action = act
        f0, f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))
        act_frames = list(range(f0, f1 + 1))
        seg_start = 0 if a_idx == 0 else len(frame_base) - 1
        sample_frames = act_frames if a_idx == 0 else act_frames[1:]
        seg_meta.append((act, act_frames, seg_start, len(act_frames)))
        for f in sample_frames:
            scene.frame_set(f)
            for bn in sec_set:
                rig.pose.bones[bn].rotation_quaternion = Quaternion((1.0, 0.0, 0.0, 0.0))
            deps.update()
            mw = rig.matrix_world
            snap = {}
            for bn in base_bones:
                pb = rig.pose.bones[bn]
                snap[bn] = ((mw @ pb.matrix).copy(), (mw @ pb.head).copy(), (mw @ pb.tail).copy())
            frame_base.append(snap)

    n_frames = len(frame_base)
    run_wind_mag = 0.85 if first_act.name == "run" else (0.28 if first_act.name in ("attack", "combo_1", "combo_2", "combo_3", "skill") else 0.12)
    schedule = (list(range(n_frames)) + list(range(n_frames))) if is_loop else ([0] * 20 + list(range(n_frames)))
    record_start = n_frames if is_loop else 20

    dt_frame = 1.0 / 60.0
    substeps = 2
    dt = dt_frame / substeps
    sim_pos, sim_vel = {}, {}
    recorded = {c[0]: [] for c in chains}
    cur_world_mat = {bn: frame_base[0][bn][0] for bn in base_bones}
    for bname, pname, *_ in chains:
        m_rest = cur_world_mat[pname] @ rest_rel_mat[bname]
        cur_world_mat[bname] = m_rest
        sim_pos[bname] = m_rest @ Vector((0.0, rest_len[bname], 0.0))
        sim_vel[bname] = Vector((0.0, 0.0, 0.0))
    prev_hips = frame_base[0][bmap["Hips"]][1].copy()

    for step_idx, fi in enumerate(schedule):
        snap = frame_base[fi]
        t_sim = step_idx * dt_frame
        hips_p = snap[bmap["Hips"]][1]
        hips_vel = (hips_p - prev_hips) / dt_frame
        if hips_vel.length > 2.4 * s_col:
            hips_vel = hips_vel.normalized() * (2.4 * s_col)
        prev_hips = hips_p.copy()
        for bn in base_bones:
            cur_world_mat[bn] = snap[bn][0]

        head_ctr = snap[bmap["Head"]][1] + Vector((0.0, 0.0, anatomy["headCenterOffsetZ"])) if "Head" in bmap else hips_p + Vector((0.0, 0.0, 0.4 * s_col))
        spine_p = snap[bmap["Spine"]][1] if "Spine" in bmap else hips_p
        neck_p = snap[bmap["Neck"]][1] if "Neck" in bmap else head_ctr

        frame_q = {}
        for bname, pname, k_spring, damping, grav, wind_amp, max_deg, ckind, phase in chains:
            rest_mw = cur_world_mat[pname] @ rest_rel_mat[bname]
            head_w = rest_mw.translation
            rest_dir_w = (rest_mw.to_3x3() @ Vector((0.0, 1.0, 0.0))).normalized()
            blen = rest_len[bname]
            rest_tail_w = head_w + rest_dir_w * blen
            pos, vel = sim_pos[bname], sim_vel[bname]
            for _ in range(substeps):
                w_wave = math.sin(t_sim * 3.8 + phase) * 0.65 + math.sin(t_sim * 6.7 + phase * 1.9) * 0.35
                w_lat = math.cos(t_sim * 2.9 + phase * 1.3) * 0.45
                wind_vec = (
                    fwd_xy * (-run_wind_mag + wind_amp * 0.55 * w_wave)
                    + left_xy * (wind_amp * 0.75 * w_lat)
                    + Vector((0.0, 0.0, wind_amp * 0.15 * w_wave))
                ) * (s_col * p_mul)
                force = (rest_tail_w - pos) * k_spring
                force.z -= grav * 0.16 * s_col * p_mul
                force += wind_vec * 0.35
                force -= hips_vel * (0.35 * p_mul)
                vel = (vel + force * dt) * math.exp(-damping * dt)
                pos = pos + vel * dt
                pre_col = pos.copy()
                if ckind == "skirt" and "LeftUpLeg" in bmap and "RightUpLeg" in bmap:
                    outward = Vector((pos.x - hips_p.x, pos.y - hips_p.y, 0.14 * s_col))
                    pos = push_out_of_capsule(pos, snap[bmap["LeftUpLeg"]][1], snap[bmap["LeftLeg"]][1], 0.064 * s_col, outward)
                    pos = push_out_of_capsule(pos, snap[bmap["RightUpLeg"]][1], snap[bmap["RightLeg"]][1], 0.064 * s_col, outward)
                    pos = push_out_of_capsule(pos, hips_p, spine_p, 0.078 * s_col, outward)
                    if pos.z < anatomy["minZ"] + 0.03 * s_col:
                        pos.z = anatomy["minZ"] + 0.03 * s_col
                elif ckind in ("hair", "tassel"):
                    side_sign = 0.5 if bname.endswith(".L") else (-0.5 if bname.endswith(".R") else 0.0)
                    outward = fwd_xy * -0.8 + left_xy * side_sign + Vector((0.0, 0.0, 0.05))
                    pos = push_out_of_capsule(pos, spine_p, neck_p, 0.095 * s_col, outward)
                    pos = push_out_of_capsule(pos, head_ctr, head_ctr, (0.135 if ckind == "tassel" else 0.120) * s_col, outward)
                if (pos - pre_col).length > 1e-5:
                    pos = pre_col.lerp(pos, 0.55)
                    vel *= 0.60
                dvec = (pos - head_w)
                dvec = dvec.normalized() if dvec.length > 1e-6 else rest_dir_w.copy()
                ang = rest_dir_w.angle(dvec, 0.0)
                max_rad = math.radians(max_deg)
                if ang > max_rad and ang > 1e-5:
                    rot_q = rest_dir_w.rotation_difference(dvec)
                    dvec = (Quaternion((1.0, 0.0, 0.0, 0.0)).slerp(rot_q, max_rad / ang) @ rest_dir_w).normalized()
                    vel *= 0.70
                pos = head_w + dvec * blen
                vel = (vel - dvec * vel.dot(dvec)) * 0.92
            sim_pos[bname], sim_vel[bname] = pos, vel
            solved_local = (rest_mw.to_3x3().inverted() @ (pos - head_w).normalized()).normalized()
            lq = Vector((0.0, 1.0, 0.0)).rotation_difference(solved_local).normalized()
            cur_world_mat[bname] = rest_mw @ lq.to_matrix().to_4x4()
            frame_q[bname] = lq
        if step_idx >= record_start:
            for bn in recorded:
                recorded[bn].append(frame_q[bn])

    for qs in recorded.values():
        if len(qs) >= 3:
            for _ in range(4):
                nxt = [qs[0].copy()]
                for i in range(1, len(qs) - 1):
                    mid = qs[i - 1].slerp(qs[i + 1], 0.5).normalized()
                    if mid.dot(qs[i]) < 0.0:
                        mid = -mid
                    nxt.append(qs[i].slerp(mid, 0.45).normalized())
                nxt.append(qs[-1].copy())
                qs[:] = nxt
    if is_loop and n_frames > 16:
        blend_n = min(10, n_frames // 4)
        for qs in recorded.values():
            q0 = qs[0]
            for k in range(blend_n):
                idx = n_frames - blend_n + k
                t = smoothstep(0.0, float(blend_n), float(k + 1))
                qt = q0 if qs[idx].dot(q0) >= 0.0 else -q0
                qs[idx] = qs[idx].slerp(qt, t).normalized()

    out = {}
    for act, act_frames, seg_start, seg_len in seg_meta:
        for bn, qs in recorded.items():
            write_bone_quats(rig, act, bn, act_frames, qs[seg_start : seg_start + seg_len])
        out[act.name] = {"chains": len(chains), "chained": is_chained}
    return out


def render_qa_contact_sheet(rig, anatomy, sheet_path):
    """Render a 3x4 multi-pose QA contact sheet (Idle/Run/1A/1A_end/1B_start/1B_hit/1B_end/1C_start/1C_spin/1C_hit/Attack/Win)
    using pure Blender EEVEE + bundled NumPy (zero external PIL dependency!) for Multimodal Critic QA."""
    import tempfile
    import numpy as np

    # Blender image paths and Python file I/O must refer to the same workspace.
    sheet_path = os.path.abspath(sheet_path)
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_EEVEE"
    tile = 256
    sc.render.resolution_x = tile
    sc.render.resolution_y = tile
    sc.render.resolution_percentage = 100
    sc.render.image_settings.file_format = "PNG"
    if sc.world is None:
        sc.world = bpy.data.worlds.new("UniversalQAWorld")
    sc.world.use_nodes = True
    bg = sc.world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs[0].default_value = (0.14, 0.13, 0.20, 1.0)
        bg.inputs[1].default_value = 1.4

    sun = bpy.data.objects.new("UQA_Sun", bpy.data.lights.new("UQA_Sun", "SUN"))
    sun.data.energy = 2.6
    sun.rotation_euler = (math.radians(40), math.radians(15), math.radians(-35))
    sc.collection.objects.link(sun)

    cam = bpy.data.objects.new("UQA_Cam", bpy.data.cameras.new("UQA_Cam"))
    sc.collection.objects.link(cam)
    sc.camera = cam

    dist = max(1.6, anatomy["height"] * 2.25)
    yaw = math.radians(55.0)
    pitch = math.radians(4.0)
    target = Vector((0.08 * anatomy["scale"], 0.0, anatomy["minZ"] + anatomy["height"] * 0.50))
    cam.location = target + Vector((
        dist * math.cos(pitch) * math.cos(yaw),
        -dist * math.cos(pitch) * math.sin(yaw),
        dist * math.sin(pitch),
    ))
    cam.data.lens = 50
    cam.rotation_euler = (target - cam.location).to_track_quat("-Z", "Y").to_euler()

    shots = [
        ("idle", 0.25), ("run", 0.25), ("combo_1", 0.61), ("combo_1", 1.00),
        ("combo_2", 0.00), ("combo_2", 0.31), ("combo_2", 1.00), ("combo_3", 0.00),
        ("combo_3", 0.18), ("combo_3", 0.44), ("attack", 0.39), ("skill", 0.45),
    ]
    rows, cols = 3, 4
    grid = np.zeros((rows * tile, cols * tile, 4), dtype=np.float32)
    tmp_dir = tempfile.mkdtemp(prefix="uqa_tiles_")
    try:
        for idx, (aname, u) in enumerate(shots):
            if aname not in bpy.data.actions:
                continue
            a = bpy.data.actions[aname]
            rig.animation_data.action = a
            f0, f1 = a.frame_range[0], a.frame_range[1]
            sc.frame_set(int(round(f0 + u * (f1 - f0))))
            tile_path = os.path.join(tmp_dir, f"t_{idx:02d}.png")
            sc.render.filepath = tile_path
            bpy.ops.render.render(write_still=True)
            img = bpy.data.images.load(tile_path)
            arr = np.array(img.pixels[:], dtype=np.float32).reshape((tile, tile, 4))
            bpy.data.images.remove(img)
            r = rows - 1 - (idx // cols)  # Blender image Y=0 is bottom
            c = idx % cols
            grid[r * tile : (r + 1) * tile, c * tile : (c + 1) * tile, :] = arr

        os.makedirs(os.path.dirname(sheet_path), exist_ok=True)
        out_img = bpy.data.images.new("UniversalQASheet", width=cols * tile, height=rows * tile, alpha=True)
        try:
            out_img.pixels[:] = grid.ravel()
            out_img.file_format = "PNG"
            with tempfile.TemporaryDirectory(dir=os.path.dirname(sheet_path)) as staging:
                staged = os.path.join(staging, "sheet.png")
                out_img.filepath_raw = staged
                out_img.save()
                with open(staged, "rb") as image:
                    if image.read(8) != b"\x89PNG\r\n\x1a\n":
                        raise RuntimeError(f"Invalid QA sheet: {sheet_path}")
                os.replace(staged, sheet_path)
        finally:
            bpy.data.images.remove(out_img)
    finally:
        for nm in ("UQA_Sun", "UQA_Cam"):
            if nm in bpy.data.objects:
                bpy.data.objects.remove(bpy.data.objects[nm], do_unlink=True)
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)
    return sheet_path


# ---------------------------------------------------------------------------
# Entry Point
# ---------------------------------------------------------------------------
def parse_cli_args():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    ap = argparse.ArgumentParser(description="Universal Multi-Class Blender 5.1 Character -> Spine Pipeline")
    ap.add_argument("--config", default="", help="JSON config file path")
    ap.add_argument("--input", default="", help="Input .blend or rigged .glb/.fbx")
    ap.add_argument("--weapon-right", default="", help="Optional right-hand weapon .glb/.fbx")
    ap.add_argument("--weapon-left", default="", help="Optional left-hand weapon .glb/.fbx")
    ap.add_argument("--weapon-class", default="one_hand_blade", choices=list(CLASS_PROFILES.keys()))
    ap.add_argument("--body-type", default="auto", choices=["auto", "chibi", "adult"])
    ap.add_argument("--out-blend", default="", help="Output .blend path")
    ap.add_argument("--out-glb", default="", help="Output .glb path")
    ap.add_argument("--qa-json", default="", help="Output JSON QA report path")
    ap.add_argument("--qa-sheet", default="", help="Output 3x4 QA contact sheet PNG path")
    args = ap.parse_args(argv)
    cfg = vars(args)
    if args.config and os.path.exists(args.config):
        with open(args.config, "r", encoding="utf-8") as f:
            file_cfg = json.load(f)
        for k, v in file_cfg.items():
            if v not in ("", None):
                cfg[k] = v
    return cfg


def main():
    cfg = parse_cli_args()
    in_path = cfg.get("input", "")
    if not in_path or not os.path.exists(in_path):
        raise RuntimeError(f"Missing input character model (.blend / .glb / .fbx): {in_path}")

    ext = os.path.splitext(in_path)[1].lower()
    if ext == ".blend" or in_path.endswith(".bak"):
        bpy.ops.wm.open_mainfile(filepath=in_path)
    else:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        if ext in (".glb", ".gltf"):
            bpy.ops.import_scene.gltf(filepath=in_path)
        elif ext == ".fbx":
            bpy.ops.import_scene.fbx(filepath=in_path)
        else:
            raise RuntimeError(f"Unsupported input format: {in_path}")

    sc = bpy.context.scene
    sc.render.fps = 60
    sc.render.fps_base = 1.0

    weapon_class = cfg.get("weapon_class") or cfg.get("weaponClass") or "one_hand_blade"
    if weapon_class not in CLASS_PROFILES:
        raise RuntimeError(f"Unknown weapon_class: {weapon_class}")
    cls_prof = CLASS_PROFILES[weapon_class]
    body_type = cfg.get("body_type") or cfg.get("bodyType") or "auto"

    rig, char, bmap, weapon_r, weapon_l = discover_scene_objects()
    anatomy = measure_anatomy(rig, char, bmap, body_type=body_type)
    print(f"[Universal] Rig={rig.name} Char={char.name} Class={weapon_class} Body={anatomy['bodyType']} (h={anatomy['height']:.3f}m headRatio={anatomy['headRatio']})")

    tuning = cfg.get("tuning") if isinstance(cfg.get("tuning"), dict) else {}
    weapon_scale_ratio = cls_prof["weaponScaleRatio"] * float(tuning.get("weaponScaleMul", 1.0))

    # Attach optional external right/left weapon models
    if weapon_r is None and cfg.get("weapon_right"):
        weapon_r = import_and_attach_weapon(rig, bmap, cfg["weapon_right"], "r", anatomy["height"], weapon_scale_ratio, cls_prof["sharpenBlade"])
    if cls_prof["dualWield"] and weapon_l is None:
        w_left_src = cfg.get("weapon_left") or cfg.get("weapon_right")
        if w_left_src and os.path.exists(w_left_src):
            weapon_l = import_and_attach_weapon(rig, bmap, w_left_src, "l", anatomy["height"], weapon_scale_ratio, cls_prof["sharpenBlade"])

    def weapon_extents(wobj):
        if wobj is None:
            return None, None
        vs = [v.co for v in wobj.data.vertices]
        return min(vs, key=lambda v: v.x).copy(), max(vs, key=lambda v: v.x).copy()

    hilt_r, tip_r = weapon_extents(weapon_r)
    hilt_l, tip_l = weapon_extents(weapon_l)

    sculpt_hands_adaptive(char, rig, bmap, dual_wield=cls_prof["dualWield"])
    ensure_base_actions(rig, bmap)
    polish_noncombat_actions(rig, bmap, cls_prof, weapon_r, hilt_r, tip_r, weapon_l, hilt_l, tip_l)
    seg_stats, seams = build_seamless_3hit_combo_universal(rig, bmap, anatomy, cls_prof, weapon_r, hilt_r, tip_r, weapon_l, hilt_l, tip_l, tuning=tuning)

    # Auto-rig cloth / hair / headpiece secondary bones when missing, then bake continuous 120Hz physics!
    phys_cfg = cfg.get("physics") if isinstance(cfg.get("physics"), dict) else {}
    physics_enabled = phys_cfg.get("enabled", True) is not False
    auto_rig_enabled = phys_cfg.get("autoRigClothHairHeadpiece", True) is not False
    physics_strength = float(phys_cfg.get("strength", 1.0)) * float(tuning.get("physicsStrengthMul", 1.0))

    chains = discover_secondary_chains(rig, bmap) if physics_enabled else []
    auto_rig_info = {"autoRigged": False, "createdBones": 0, "paintedVerts": 0, "cleanedArmBleedVerts": 0}
    if physics_enabled and auto_rig_enabled and not chains:
        cleaned_arm = clean_dirty_arm_weights(rig, char, bmap, anatomy)
        auto_rig_info = auto_rig_secondary_physics(rig, char, bmap, anatomy)
        auto_rig_info["cleanedArmBleedVerts"] = cleaned_arm
        chains = discover_secondary_chains(rig, bmap)

    physics_report = {}
    if physics_enabled and chains:
        combo_names = ("combo_1", "combo_2", "combo_3")
        if all(n in bpy.data.actions for n in combo_names):
            physics_report.update(bake_secondary_physics_chained(rig, bmap, anatomy, chains, [bpy.data.actions[n] for n in combo_names], physics_strength=physics_strength))
        for act in sorted(bpy.data.actions, key=lambda a: a.name):
            if act.name in combo_names or act.name.startswith("Armature|") or act.name.startswith("__old_"):
                continue
            physics_report.update(bake_secondary_physics_chained(rig, bmap, anatomy, chains, [act], physics_strength=physics_strength))

    physics_breakdown = {
        "hair": sum(1 for c in chains if c[7] == "hair"),
        "tassel": sum(1 for c in chains if c[7] == "tassel"),
        "cloth": sum(1 for c in chains if c[7] == "skirt"),
    }

    # Rebuild clean NLA tracks (canonical universal clips only, avoiding duplicate legacy copies)
    canonical_set = {"idle", "run", "hurt", "attack", "combo_1", "combo_2", "combo_3", "skill", "victory"}
    clip_renames = cfg.get("clip_names") if isinstance(cfg.get("clip_names"), dict) else {}
    rig.animation_data.action = bpy.data.actions["idle"]
    sc.frame_set(1)
    while len(rig.animation_data.nla_tracks) > 0:
        rig.animation_data.nla_tracks.remove(rig.animation_data.nla_tracks[-1])
    exported_actions = []
    for act in sorted(bpy.data.actions, key=lambda a: a.name):
        if act.name not in canonical_set:
            continue
        out_name = str(clip_renames.get(act.name) or act.name)
        tr = rig.animation_data.nla_tracks.new()
        tr.name = out_name
        st = tr.strips.new(out_name, int(round(act.frame_range[0])), act)
        st.name = out_name
        tr.mute = True
        exported_actions.append(out_name)

    out_blend = cfg.get("out_blend") or ""
    if out_blend:
        os.makedirs(os.path.dirname(os.path.abspath(out_blend)), exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=out_blend)

    out_glb = cfg.get("out_glb") or ""
    if out_glb:
        os.makedirs(os.path.dirname(os.path.abspath(out_glb)), exist_ok=True)
        bpy.ops.export_scene.gltf(
            filepath=out_glb,
            export_format="GLB",
            export_yup=True,
            export_apply=False,
            export_animations=True,
            export_animation_mode="NLA_TRACKS",
            export_nla_strips=True,
            export_force_sampling=True,
            export_bake_animation=True,
            export_def_bones=False,
            export_skins=True,
            export_morph=False,
            export_materials="EXPORT",
            export_image_format="AUTO",
        )

    qa_sheet = cfg.get("qa_sheet") or ""
    if qa_sheet:
        render_qa_contact_sheet(rig, anatomy, qa_sheet)

    max_seam_mm = max(seams.values()) if seams else 0.0
    report = {
        "ok": max_seam_mm <= 0.15,
        "weaponClass": weapon_class,
        "bodyType": anatomy["bodyType"],
        "anatomy": anatomy,
        "tuningApplied": tuning,
        "weaponRight": weapon_r.name if weapon_r else "",
        "weaponLeft": weapon_l.name if weapon_l else "",
        "physicsEnabled": physics_enabled,
        "physicsAutoRigged": bool(auto_rig_info.get("autoRigged")),
        "physicsAutoRig": auto_rig_info,
        "physicsBreakdown": physics_breakdown,
        "secondaryChainCount": len(chains),
        "animationsBaked": exported_actions,
        "comboSegments": seg_stats,
        "comboSeamsMm": seams,
        "maxSeamMm": max_seam_mm,
        "fixedGlbPath": out_glb,
        "blendPath": out_blend,
        "qaSheetPath": qa_sheet,
        "qaPassed": max_seam_mm <= 0.15,
        "summary": f"{weapon_class}/{anatomy['bodyType']} baked {len(exported_actions)} clips, maxSeam={max_seam_mm:.3f}mm, physics={len(chains)} (cloth={physics_breakdown['cloth']}, hair={physics_breakdown['hair']}, tassel={physics_breakdown['tassel']}, autoRig={auto_rig_info['autoRigged']})",
    }
    qa_json = cfg.get("qa_json") or ""
    if qa_json:
        os.makedirs(os.path.dirname(os.path.abspath(qa_json)), exist_ok=True)
        with open(qa_json, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
    print("UNIVERSAL_PIPELINE_DONE " + json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    main()
