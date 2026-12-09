"""
BP Studio Headless Blender Cloth & Hair Physics + PBR Material Baker.
Compatible with Blender 3.6 LTS, 4.x, and 5.x (including Slotted Actions).
Key production safeguards:
  - Watertight welded cloth proxy (eliminates UV-seam cracking on glTF meshes)
  - Smooth outer-skirt Hips weight cleanup (prevents leg-split tearing on single-mesh rigs)
  - A-Pose vs T-Pose arm bind compensation + automatic flared-skirt arm clearance
  - Unified single-clip glTF 2.0 export (Armature + Morph Targets synced in 1 animation)
Usage:
  blender --background --factory-startup --python sim_cloth_hair.py -- <job.json>
"""
import json
import math
import os
import re
import sys

import bmesh
import bpy
from mathutils import Matrix, Quaternion, Vector
from mathutils.kdtree import KDTree


PRESETS = {
    "silk": {
        "mass": 0.18,
        "tension_stiffness": 8.0,
        "compression_stiffness": 8.0,
        "shear_stiffness": 6.0,
        "bending_stiffness": 0.6,
        "tension_damping": 4.0,
        "bending_damping": 0.8,
        "air_damping": 1.4,
    },
    "cotton": {
        "mass": 0.32,
        "tension_stiffness": 22.0,
        "compression_stiffness": 22.0,
        "shear_stiffness": 16.0,
        "bending_stiffness": 2.5,
        "tension_damping": 8.0,
        "bending_damping": 1.8,
        "air_damping": 1.8,
    },
    "chibi_flared": {
        "mass": 0.28,
        "tension_stiffness": 42.0,
        "compression_stiffness": 42.0,
        "shear_stiffness": 30.0,
        "bending_stiffness": 9.0,
        "tension_damping": 14.0,
        "bending_damping": 3.5,
        "air_damping": 2.4,
    },
    "leather": {
        "mass": 0.60,
        "tension_stiffness": 65.0,
        "compression_stiffness": 65.0,
        "shear_stiffness": 45.0,
        "bending_stiffness": 20.0,
        "tension_damping": 16.0,
        "bending_damping": 4.5,
        "air_damping": 2.0,
    },
}

HAIR_PRESET = {
    "mass": 0.22,
    "tension_stiffness": 45.0,
    "compression_stiffness": 45.0,
    "shear_stiffness": 32.0,
    "bending_stiffness": 10.0,
    "tension_damping": 14.0,
    "bending_damping": 3.5,
    "air_damping": 2.4,
}

ARM_UPPER_CANONS = {"leftarm", "rightarm"}
LEFT_ARM_CHAIN = {
    "leftarm",
    "leftforearm",
    "lefthand",
    "lefthandthumb1",
    "lefthandthumb2",
    "lefthandthumb3",
    "lefthandindex1",
    "lefthandindex2",
    "lefthandindex3",
    "lefthandmiddle1",
    "lefthandmiddle2",
    "lefthandmiddle3",
    "lefthandring1",
    "lefthandring2",
    "lefthandring3",
    "lefthandpinky1",
    "lefthandpinky2",
    "lefthandpinky3",
}
RIGHT_ARM_CHAIN = {
    "rightarm",
    "rightforearm",
    "righthand",
    "righthandthumb1",
    "righthandthumb2",
    "righthandthumb3",
    "righthandindex1",
    "righthandindex2",
    "righthandindex3",
    "righthandmiddle1",
    "righthandmiddle2",
    "righthandmiddle3",
    "righthandring1",
    "righthandring2",
    "righthandring3",
    "righthandpinky1",
    "righthandpinky2",
    "righthandpinky3",
}
UPPER_NON_SKIRT_CANONS = LEFT_ARM_CHAIN | RIGHT_ARM_CHAIN | {
    "leftshoulder",
    "rightshoulder",
    "head",
    "neck",
    "headtopend",
}
LEG_CANONS = {
    "leftupleg",
    "rightupleg",
    "leftleg",
    "rightleg",
    "leftfoot",
    "rightfoot",
    "lefttoebase",
    "righttoebase",
}
HAIR_ALLOWED_CANONS = {"head", "neck", "spine2", "spine1", "headtopend"}


def log(msg):
    print(f"[BP_BLENDER] {msg}", flush=True)


def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def smoothstep(edge0, edge1, x):
    if abs(edge1 - edge0) < 1e-6:
        return 1.0 if x >= edge1 else 0.0
    t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def norm_bone_name(name):
    low = re.sub(r"^(?:mixamorig[\d_]*[:_.]?|armature[:_.])", "", str(name or "").strip().lower())
    return re.sub(r"[^a-z0-9]", "", low)


def parse_keywords(raw):
    if isinstance(raw, list):
        items = raw
    else:
        items = str(raw or "").split(",")
    return [s.strip().lower() for s in items if s and s.strip()]


def point_to_segment_dist(p, a, b):
    ab = b - a
    ab_len2 = ab.length_squared
    if ab_len2 < 1e-10:
        return (p - a).length
    t = clamp((p - a).dot(ab) / ab_len2, 0.0, 1.0)
    return (p - (a + ab * t)).length


def iter_action_fcurves(anim_data):
    """Cross-version FCurve iterator for Blender 3.6/4.x (action.fcurves) and 4.4+/5.x (Slotted Actions)."""
    if not anim_data or not anim_data.action:
        return []
    action = anim_data.action
    if hasattr(action, "fcurves"):
        return list(action.fcurves)
    slot = getattr(anim_data, "action_slot", None)
    try:
        from bpy_extras import anim_utils

        if slot is not None:
            cb = anim_utils.action_get_channelbag_for_slot(action, slot)
            if cb is not None and hasattr(cb, "fcurves"):
                return list(cb.fcurves)
    except Exception:
        pass
    out = []
    for layer in getattr(action, "layers", []):
        for strip in getattr(layer, "strips", []):
            for cb in getattr(strip, "channelbags", []):
                out.extend(getattr(cb, "fcurves", []))
    return out


def bind_action_with_slot(id_block, action, slot_name=None):
    """Assign an action and ensure Blender 4.4+/5.x action_slot is bound cleanly."""
    if not id_block.animation_data:
        id_block.animation_data_create()
    id_block.animation_data.action = action
    if hasattr(action, "slots") and hasattr(id_block.animation_data, "action_slot"):
        id_type = getattr(id_block, "id_type", "OBJECT")
        slot = None
        for existing in action.slots:
            if getattr(existing, "target_id_type", id_type) == id_type:
                slot = existing
                break
        if slot is None:
            try:
                slot = action.slots.new(id_type=id_type, name=slot_name or id_block.name)
            except TypeError:
                slot = action.slots.new(id_type, slot_name or id_block.name)
        id_block.animation_data.action_slot = slot


def resolve_workspace_path(raw_path, job_path):
    if not raw_path:
        return ""
    if os.path.isabs(raw_path):
        return raw_path
    job_dir = os.path.dirname(os.path.abspath(job_path))
    ws_dir = os.path.dirname(job_dir) if os.path.basename(job_dir) == ".bpstudio-blender" else job_dir
    return os.path.abspath(os.path.join(ws_dir, raw_path))


def import_asset(filepath):
    ext = os.path.splitext(filepath)[1].lower()
    before = set(bpy.data.objects)
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=filepath)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=filepath)
    elif ext == ".bvh":
        bpy.ops.import_anim.bvh(filepath=filepath)
    else:
        raise RuntimeError(f"Unsupported 3D/animation extension: {ext}")
    return [obj for obj in bpy.data.objects if obj not in before]


def find_armature_and_meshes(objs):
    armatures = [o for o in objs if o.type == "ARMATURE"]
    armature = armatures[0] if armatures else None

    custom_shapes = set()
    for arm in armatures:
        if arm.pose:
            for pb in arm.pose.bones:
                if getattr(pb, "custom_shape", None):
                    custom_shapes.add(pb.custom_shape)

    all_meshes = [o for o in objs if o.type == "MESH" and o not in custom_shapes]
    if armature:
        rigged = [
            o
            for o in all_meshes
            if any(m.type == "ARMATURE" for m in o.modifiers)
            or len(o.vertex_groups) > 0
            or o.parent == armature
        ]
        if rigged:
            return armature, rigged
    substantive = [o for o in all_meshes if len(o.data.vertices) >= 100 or len(o.material_slots) > 0]
    return armature, (substantive or all_meshes)


def world_bounds(meshes):
    mn = Vector((1e9, 1e9, 1e9))
    mx = Vector((-1e9, -1e9, -1e9))
    for obj in meshes:
        for corner in obj.bound_box:
            wc = obj.matrix_world @ Vector(corner)
            mn.x = min(mn.x, wc.x)
            mn.y = min(mn.y, wc.y)
            mn.z = min(mn.z, wc.z)
            mx.x = max(mx.x, wc.x)
            mx.y = max(mx.y, wc.y)
            mx.z = max(mx.z, wc.z)
    if mn.x > mx.x:
        return Vector((-0.5, -0.5, 0.0)), Vector((0.5, 0.5, 1.8))
    return mn, mx


def detect_character_forward_xy_from_pos(bone_pos):
    for l_key, r_key in (("leftupleg", "rightupleg"), ("leftshoulder", "rightshoulder"), ("leftarm", "rightarm")):
        lp = bone_pos.get(l_key)
        rp = bone_pos.get(r_key)
        if lp is not None and rp is not None:
            left_xy = Vector((lp.x - rp.x, lp.y - rp.y, 0.0))
            if left_xy.length > 1e-4:
                left_xy.normalize()
                fwd = left_xy.cross(Vector((0.0, 0.0, 1.0)))
                if fwd.length > 1e-4:
                    return fwd.normalized()
    for toe_k, foot_k in (("lefttoebase", "leftfoot"), ("righttoebase", "rightfoot")):
        tp = bone_pos.get(toe_k)
        fp = bone_pos.get(foot_k)
        if tp is not None and fp is not None:
            fwd = Vector((tp.x - fp.x, tp.y - fp.y, 0.0))
            if fwd.length > 1e-4:
                return fwd.normalized()
    return Vector((0.0, -1.0, 0.0))


def collect_armature_rest_pos(arm):
    pos = {}
    tail = {}
    if not arm:
        return pos, tail
    for b in arm.data.bones:
        c = norm_bone_name(b.name)
        pos[c] = arm.matrix_world @ b.head_local
        tail[c] = arm.matrix_world @ b.tail_local
    return pos, tail


def vertex_group_weight_sum(v, canon_by_vg_idx, canon_set):
    total = 0.0
    for g in v.groups:
        c = canon_by_vg_idx.get(g.group)
        if c in canon_set:
            total += g.weight
    return total


def measure_skirt_outer_radius(meshes, target_arm, mn, mx):
    """Measure 90th-percentile horizontal radius of non-arm lower-body geometry (flared skirt)."""
    bone_pos, _ = collect_armature_rest_pos(target_arm)
    char_h = max(0.1, mx.z - mn.z)
    hips_pos = bone_pos.get("hips", Vector(((mn.x + mx.x) * 0.5, (mn.y + mx.y) * 0.5, mn.z + char_h * 0.40)))
    knee_z = bone_pos.get("leftleg", bone_pos.get("rightleg", Vector((0, 0, mn.z + char_h * 0.20)))).z
    z_lo = max(mn.z + char_h * 0.14, knee_z - char_h * 0.03)
    z_hi = hips_pos.z + char_h * 0.05

    radii = []
    for obj in meshes:
        canon_by_vg = {vg.index: norm_bone_name(vg.name) for vg in obj.vertex_groups}
        for v in obj.data.vertices:
            wp = obj.matrix_world @ v.co
            if not (z_lo <= wp.z <= z_hi):
                continue
            if vertex_group_weight_sum(v, canon_by_vg, UPPER_NON_SKIRT_CANONS) > 0.20:
                continue
            radii.append(math.hypot(wp.x - hips_pos.x, wp.y - hips_pos.y))
    if not radii:
        return char_h * 0.14
    radii.sort()
    return radii[int(len(radii) * 0.92)]


def topological_bones(arm):
    ordered = []
    visited = set()

    def visit(b):
        if b.name in visited:
            return
        if b.parent:
            visit(b.parent)
        visited.add(b.name)
        ordered.append(b)

    for b in arm.data.bones:
        visit(b)
    return ordered


def compute_arm_drop_angle(arm_pos, hand_pos, left_dir, side_sign):
    """Return angle (radians) of arm below horizontal in the (outward, down) plane. 0 = T-pose, +pi/2 = straight down."""
    vec = hand_pos - arm_pos
    if vec.length < 1e-4:
        return 0.0
    out_comp = vec.dot(left_dir * side_sign)
    return math.atan2(-vec.z, max(1e-4, out_comp))


def retarget_external_animation(target_arm, meshes, anim_path, fps, max_frames, mn, mx):
    """
    Basis-independent, yaw-aligned, A-Pose-compensated world-space retargeter with
    automatic chibi flared-skirt arm clearance.
    Supports Armature animations (.fbx/.glb/.bvh) AND Empty-hierarchy glTF clips (Walk.glb).
    """
    if not target_arm or not anim_path or not os.path.isfile(anim_path):
        return None
    log(f"Importing external animation: {os.path.basename(anim_path)}")
    before_actions = set(bpy.data.actions)
    src_objs = import_asset(anim_path)
    src_arm = next((o for o in src_objs if o.type == "ARMATURE" and o.animation_data and o.animation_data.action), None)
    src_empties = {
        norm_bone_name(o.name): o
        for o in src_objs
        if o.type == "EMPTY" and norm_bone_name(o.name)
    }

    mode = None
    src_rest_rot = {}
    src_rest_pos = {}
    anim_start, anim_end = 1, 30

    if src_arm:
        mode = "armature"
        r0, r1 = src_arm.animation_data.action.frame_range
        anim_start = max(1, int(math.floor(r0)))
        anim_end = max(anim_start + 1, int(math.ceil(r1)))
        for b in src_arm.data.bones:
            canon = norm_bone_name(b.name)
            src_rest_rot[canon] = (src_arm.matrix_world @ b.matrix_local).to_3x3().normalized()
            src_rest_pos[canon] = src_arm.matrix_world @ b.head_local
    elif src_empties and any(o.animation_data and o.animation_data.action for o in src_empties.values()):
        mode = "empties"
        ranges = []
        saved_anim = []
        for o in src_empties.values():
            if o.animation_data and o.animation_data.action:
                ranges.append(o.animation_data.action.frame_range)
                saved_anim.append((
                    o,
                    o.animation_data.action,
                    getattr(o.animation_data, "action_slot", None),
                ))
                o.animation_data.action = None
            o.rotation_mode = "QUATERNION"
            o.rotation_quaternion = Quaternion((1.0, 0.0, 0.0, 0.0))
        bpy.context.view_layer.update()
        for canon, o in src_empties.items():
            src_rest_rot[canon] = o.matrix_world.to_3x3().normalized()
            src_rest_pos[canon] = o.matrix_world.translation.copy()
        for o, act, slot in saved_anim:
            o.animation_data.action = act
            if slot is not None and hasattr(o.animation_data, "action_slot"):
                o.animation_data.action_slot = slot
        bpy.context.view_layer.update()
        if ranges:
            r0 = min(r[0] for r in ranges)
            r1 = max(r[1] for r in ranges)
            anim_start = max(1, int(math.floor(r0)))
            anim_end = max(anim_start + 1, int(math.ceil(r1)))
    else:
        for o in src_objs:
            bpy.data.objects.remove(o, do_unlink=True)
        return None

    if anim_end - anim_start + 1 > max_frames:
        anim_end = anim_start + max_frames - 1

    tgt_rest_pos, tgt_rest_tail = collect_armature_rest_pos(target_arm)
    fwd_src = detect_character_forward_xy_from_pos(src_rest_pos)
    fwd_tgt = detect_character_forward_xy_from_pos(tgt_rest_pos)
    left_src = Vector((0.0, 0.0, 1.0)).cross(fwd_src).normalized()
    left_tgt = Vector((0.0, 0.0, 1.0)).cross(fwd_tgt).normalized()

    yaw_delta = math.atan2(fwd_tgt.y, fwd_tgt.x) - math.atan2(fwd_src.y, fwd_src.x)
    r_align = Matrix.Rotation(yaw_delta, 3, "Z")
    r_align_inv = r_align.inverted()

    scale_ratio = 1.0
    if "hips" in tgt_rest_pos and "hips" in src_rest_pos:
        tgt_floor = min(p.z for p in tgt_rest_pos.values())
        src_floor = min(p.z for p in src_rest_pos.values())
        tgt_hips_h = tgt_rest_pos["hips"].z - tgt_floor
        src_hips_h = src_rest_pos["hips"].z - src_floor
        if src_hips_h > 1e-3 and tgt_hips_h > 1e-3:
            scale_ratio = clamp(tgt_hips_h / src_hips_h, 0.15, 2.5)

    # Compute A-Pose vs T-Pose arm bind compensation + automatic flared-skirt outward clearance
    char_h = max(0.1, mx.z - mn.z)
    skirt_r = measure_skirt_outer_radius(meshes, target_arm, mn, mx)
    l_sh = tgt_rest_pos.get("leftarm")
    r_sh = tgt_rest_pos.get("rightarm")
    shoulder_half_w = 0.5 * abs((l_sh - r_sh).dot(left_tgt)) if (l_sh is not None and r_sh is not None) else char_h * 0.10

    arm_bind_rot = {"left": Matrix.Identity(3), "right": Matrix.Identity(3)}
    arm_rest_dir = {}
    arm_min_out_from_down = {"left": 0.0, "right": 0.0}

    for side, side_sign, arm_k, hand_k in (
        ("left", 1.0, "leftarm", "lefthand"),
        ("right", -1.0, "rightarm", "righthand"),
    ):
        t_a = tgt_rest_pos.get(arm_k)
        t_h = tgt_rest_pos.get(hand_k, tgt_rest_tail.get(arm_k))
        if t_a is None or t_h is None:
            continue
        t_vec = t_h - t_a
        arm_len = max(0.05, t_vec.length)
        arm_rest_dir[side] = t_vec.normalized()
        tgt_drop = compute_arm_drop_angle(t_a, t_h, left_tgt, side_sign)

        s_a = src_rest_pos.get(arm_k)
        s_h = src_rest_pos.get(hand_k, src_rest_pos.get(f"{side}forearm"))
        src_drop = compute_arm_drop_angle(s_a, s_h, left_src, side_sign) if (s_a is not None and s_h is not None) else 0.0

        # Lift target's A-pose arm up toward source's T-pose bind angle before applying T-pose animation deltas
        bind_diff = clamp(tgt_drop - src_drop, -math.radians(65.0), math.radians(65.0))
        arm_bind_rot[side] = Matrix.Rotation(side_sign * bind_diff, 3, fwd_tgt)

        # Compute minimum outward angle from straight-down (-Z) so hands stay strictly outside flared skirt
        if skirt_r > shoulder_half_w * 1.15:
            req_horiz = max(0.0, (skirt_r + char_h * 0.055) - shoulder_half_w)
            min_out = math.asin(clamp(req_horiz / arm_len, 0.0, 0.88))
            arm_min_out_from_down[side] = clamp(min_out, math.radians(28.0), math.radians(56.0))

    arm_world_rot = target_arm.matrix_world.to_3x3().normalized()
    arm_world_rot_inv = arm_world_rot.inverted()
    arm_world_inv_3x3 = target_arm.matrix_world.to_3x3().inverted()
    tgt_bones_topo = topological_bones(target_arm)
    tgt_rest_arm_rot = {}
    tgt_rest_world_rot = {}
    for b in tgt_bones_topo:
        r_arm = b.matrix_local.to_3x3().normalized()
        tgt_rest_arm_rot[b.name] = r_arm
        tgt_rest_world_rot[b.name] = (arm_world_rot @ r_arm).normalized()

    src_bone_names = {}
    if mode == "armature":
        for b in src_arm.data.bones:
            src_bone_names[norm_bone_name(b.name)] = b.name
    else:
        for canon in src_empties:
            src_bone_names[canon] = canon

    clip_stem = re.sub(r"[^A-Za-z0-9_]+", "_", os.path.splitext(os.path.basename(anim_path))[0]).strip("_") or "Anim"
    new_action = bpy.data.actions.new(name=f"BP_Sim_{clip_stem}")
    bind_action_with_slot(target_arm, new_action, target_arm.name)

    scene = bpy.context.scene
    scene.render.fps = int(fps)
    matched_bones = set()
    prev_quats = {}

    for f in range(anim_start, anim_end + 1):
        scene.frame_set(f)
        depsgraph = bpy.context.evaluated_depsgraph_get()

        eval_src_rot = {}
        src_hips_pos_f = None
        if mode == "armature":
            eval_arm = src_arm.evaluated_get(depsgraph)
            src_mw_rot = eval_arm.matrix_world.to_3x3().normalized()
            for canon, sb_name in src_bone_names.items():
                pb_src = eval_arm.pose.bones.get(sb_name)
                if pb_src is None:
                    continue
                eval_src_rot[canon] = (src_mw_rot @ pb_src.matrix.to_3x3()).normalized()
                if canon == "hips":
                    src_hips_pos_f = eval_arm.matrix_world @ pb_src.head
        else:
            for canon, empty_obj in src_empties.items():
                eval_e = empty_obj.evaluated_get(depsgraph)
                eval_src_rot[canon] = eval_e.matrix_world.to_3x3().normalized()
                if canon == "hips":
                    src_hips_pos_f = eval_e.matrix_world.translation.copy()

        # Precompute per-side arm clearance rotation on frame f so UpperArm + ForeArm + Hand move rigidly together
        arm_chain_extra = {"left": arm_bind_rot["left"], "right": arm_bind_rot["right"]}
        for side, side_sign, arm_k in (("left", 1.0, "leftarm"), ("right", -1.0, "rightarm")):
            if arm_k not in eval_src_rot or arm_k not in src_rest_rot or side not in arm_rest_dir:
                continue
            dw_src_a = eval_src_rot[arm_k] @ src_rest_rot[arm_k].inverted()
            dw_tgt_a = r_align @ dw_src_a @ r_align_inv
            posed_dir = (dw_tgt_a @ arm_bind_rot[side] @ arm_rest_dir[side]).normalized()
            # Only apply skirt-clearance abduction when the arm is angled downward toward the skirt zone
            down_factor = smoothstep(0.10, 0.45, -posed_dir.z)
            if down_factor > 0.01:
                out_proj = posed_dir.dot(left_tgt * side_sign)
                down_proj = max(1e-4, -posed_dir.z)
                cur_out_angle = math.atan2(out_proj, down_proj)
                min_out = arm_min_out_from_down[side]
                if min_out > 0.0 and cur_out_angle < min_out:
                    extra_rad = (min_out - cur_out_angle) * down_factor
                    r_clear = Matrix.Rotation(side_sign * extra_rad, 3, fwd_tgt)
                    arm_chain_extra[side] = r_clear @ arm_bind_rot[side]

        arm_pose_rot = {}
        for b in tgt_bones_topo:
            canon = norm_bone_name(b.name)
            pb = target_arm.pose.bones[b.name]
            r_rest_arm = tgt_rest_arm_rot[b.name]
            if b.parent:
                p_arm = arm_pose_rot[b.parent.name]
                r_rel = tgt_rest_arm_rot[b.parent.name].inverted() @ r_rest_arm
            else:
                p_arm = None
                r_rel = None

            if canon in eval_src_rot and canon in src_rest_rot:
                matched_bones.add(b.name)
                dw_src = eval_src_rot[canon] @ src_rest_rot[canon].inverted()
                dw_tgt = r_align @ dw_src @ r_align_inv

                # Apply A-pose compensation + skirt clearance uniformly across each arm chain
                if canon in LEFT_ARM_CHAIN:
                    dw_tgt = arm_chain_extra["left"] @ dw_tgt
                elif canon in RIGHT_ARM_CHAIN:
                    dw_tgt = arm_chain_extra["right"] @ dw_tgt

                w_tgt = (dw_tgt @ tgt_rest_world_rot[b.name]).normalized()
                m_arm_desired = (arm_world_rot_inv @ w_tgt).normalized()
                if p_arm is not None:
                    m_basis = r_rel.inverted() @ p_arm.inverted() @ m_arm_desired
                else:
                    m_basis = r_rest_arm.inverted() @ m_arm_desired

                q = m_basis.to_quaternion().normalized()
                prev_q = prev_quats.get(b.name)
                if prev_q is not None and q.dot(prev_q) < 0.0:
                    q = -q
                prev_quats[b.name] = q.copy()

                pb.rotation_mode = "QUATERNION"
                pb.rotation_quaternion = q
                pb.keyframe_insert(data_path="rotation_quaternion", frame=f)
                arm_pose_rot[b.name] = m_arm_desired

                if canon == "hips" and src_hips_pos_f is not None and "hips" in src_rest_pos:
                    d_world = r_align @ ((src_hips_pos_f - src_rest_pos["hips"]) * scale_ratio)
                    d_arm = arm_world_inv_3x3 @ d_world
                    m_local_trans = (p_arm @ r_rel) if p_arm is not None else r_rest_arm
                    pb.location = m_local_trans.inverted() @ d_arm
                    pb.keyframe_insert(data_path="location", frame=f)
            else:
                arm_pose_rot[b.name] = (p_arm @ r_rel) if p_arm is not None else r_rest_arm

    for o in src_objs:
        if o.name in bpy.data.objects:
            bpy.data.objects.remove(o, do_unlink=True)
    for act in list(bpy.data.actions):
        if act not in before_actions and act != new_action and act.users == 0:
            bpy.data.actions.remove(act)

    log(
        f"Retargeted {len(matched_bones)} Mixamo bones via {mode} "
        f"(yaw={math.degrees(yaw_delta):.1f}deg, hips_scale={scale_ratio:.2f}, "
        f"skirt_r={skirt_r:.3f}m, arm_clear={math.degrees(arm_min_out_from_down['left']):.1f}deg, "
        f"frames={anim_start}..{anim_end})"
    )
    return new_action, clip_stem


def resolve_frame_range(target_arm, max_frames):
    f_start, f_end = 1, 30
    if target_arm and target_arm.animation_data and target_arm.animation_data.action:
        r0, r1 = target_arm.animation_data.action.frame_range
        f_start = max(1, int(math.floor(r0)))
        f_end = max(f_start + 1, int(math.ceil(r1)))
    else:
        for act in bpy.data.actions:
            r0, r1 = act.frame_range
            if r1 > r0:
                f_start = max(1, int(math.floor(r0)))
                f_end = max(f_start + 1, int(math.ceil(r1)))
                if target_arm:
                    bind_action_with_slot(target_arm, act, target_arm.name)
                break
    if f_end - f_start + 1 > max_frames:
        f_end = f_start + max_frames - 1
    return f_start, f_end


def build_bone_colliders(target_arm, char_height, collision_distance):
    """Build sleek inner-body & limb bone collision capsules that avoid rest-pose overlap pops."""
    colliders = []
    if not target_arm:
        return colliders
    specs = {
        "head": (0.070, 0.80),
        "spine": (0.055, 0.85),
        "spine1": (0.058, 0.85),
        "spine2": (0.062, 0.85),
        "hips": (0.058, 0.80),
        "leftupleg": (0.036, 0.88),
        "rightupleg": (0.036, 0.88),
        "leftleg": (0.030, 0.86),
        "rightleg": (0.030, 0.86),
        "leftarm": (0.026, 0.82),
        "rightarm": (0.026, 0.82),
        "leftforearm": (0.024, 0.82),
        "rightforearm": (0.024, 0.82),
        "lefthand": (0.026, 0.80),
        "righthand": (0.026, 0.80),
    }
    outer_thick = clamp(collision_distance * 0.6, 0.003, 0.02)
    for bone in target_arm.data.bones:
        canon = norm_bone_name(bone.name)
        if canon not in specs:
            continue
        r_ratio, l_scale = specs[canon]
        head_w = target_arm.matrix_world @ bone.head_local
        tail_w = target_arm.matrix_world @ bone.tail_local
        seg = tail_w - head_w
        seg_len = max(seg.length, char_height * 0.05)
        mid_w = (head_w + tail_w) * 0.5
        rad = max(0.012, char_height * r_ratio)

        bpy.ops.mesh.primitive_uv_sphere_add(segments=12, ring_count=8, radius=1.0, location=mid_w)
        col = bpy.context.active_object
        col.name = f"BP_Collider_{canon}"
        if seg.length > 1e-4:
            rot_q = Vector((0.0, 0.0, 1.0)).rotation_difference(seg.normalized())
            col.rotation_mode = "QUATERNION"
            col.rotation_quaternion = rot_q
        col.scale = Vector((rad, rad, max(rad, seg_len * 0.5 * l_scale)))
        bpy.context.view_layer.update()

        col.parent = target_arm
        col.parent_type = "BONE"
        col.parent_bone = bone.name
        pose_bone = target_arm.pose.bones[bone.name]
        bone_mat_w = target_arm.matrix_world @ pose_bone.matrix
        col.matrix_parent_inverse = bone_mat_w.inverted()

        col.modifiers.new(name="BP_Collision", type="COLLISION")
        if hasattr(col, "collision") and col.collision:
            col.collision.thickness_outer = outer_thick
            col.collision.thickness_inner = 0.008
            col.collision.cloth_friction = 12.0
        col.hide_render = True
        colliders.append(col)
    log(f"Built {len(colliders)} Mixamo bone collision capsules")
    return colliders


def build_welded_cloth_proxy(obj):
    """
    Create a watertight welded duplicate of `obj` so glTF UV-seam split edges can NEVER tear apart
    during Blender Cloth simulation, while preserving original UV seams on `obj` 100% intact.
    Returns (proxy_obj, orig_to_proxy_index_list, proxy_neighbors_list).
    """
    proxy_data = obj.data.copy()
    proxy_data.name = f"BP_ProxyData_{obj.name}"
    proxy_obj = obj.copy()
    proxy_obj.data = proxy_data
    proxy_obj.name = f"BP_ClothProxy_{obj.name}"
    bpy.context.collection.objects.link(proxy_obj)

    bm = bmesh.new()
    bm.from_mesh(proxy_data)
    before_b = sum(1 for e in bm.edges if e.is_boundary)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-4)
    after_b = sum(1 for e in bm.edges if e.is_boundary)
    bm.to_mesh(proxy_data)
    bm.free()
    proxy_data.update()

    # Build vertex adjacency on welded proxy for Laplacian weight smoothing
    n_p = len(proxy_data.vertices)
    neighbors = [[] for _ in range(n_p)]
    for e in proxy_data.edges:
        a, b = e.vertices[0], e.vertices[1]
        neighbors[a].append(b)
        neighbors[b].append(a)

    # Exact KDTree mapping from every original UV-split vertex to its welded proxy vertex
    kd = KDTree(n_p)
    for idx, v in enumerate(proxy_data.vertices):
        kd.insert(v.co, idx)
    kd.balance()

    orig_to_proxy = [0] * len(obj.data.vertices)
    for i, v in enumerate(obj.data.vertices):
        _, p_idx, _ = kd.find(v.co)
        orig_to_proxy[i] = p_idx

    log(
        f"Welded cloth proxy for {obj.name}: {len(obj.data.vertices)} -> {n_p} verts "
        f"(boundary edges: {before_b} -> {after_b})"
    )
    return proxy_obj, orig_to_proxy, neighbors


def laplacian_smooth_scalar(values, neighbors, iterations=4):
    cur = list(values)
    n = len(cur)
    for _ in range(iterations):
        nxt = [0.0] * n
        for i in range(n):
            nb = neighbors[i]
            if not nb:
                nxt[i] = cur[i]
            else:
                avg = sum(cur[j] for j in nb) / len(nb)
                nxt[i] = 0.5 * cur[i] + 0.5 * avg
        cur = nxt
    return cur


def apply_skirt_hips_weight_cleanup(mesh_obj, target_arm, skirt_mask_per_vert):
    """
    Smoothly shift outer flared skirt vertices' leg weights (LeftUpLeg/RightUpLeg/LeftLeg/RightLeg)
    toward mixamorig:Hips so walking never splits/shears the skirt down the center seam.
    """
    if not target_arm:
        return 0
    hips_bone = next((b.name for b in target_arm.data.bones if norm_bone_name(b.name) == "hips"), None)
    if not hips_bone:
        return 0
    hips_vg = mesh_obj.vertex_groups.get(hips_bone) or mesh_obj.vertex_groups.new(name=hips_bone)
    arm_bone_names = {b.name for b in target_arm.data.bones}
    bone_vg_indices = {vg.index for vg in mesh_obj.vertex_groups if vg.name in arm_bone_names}
    leg_vg_indices = {
        vg.index: vg
        for vg in mesh_obj.vertex_groups
        if norm_bone_name(vg.name) in LEG_CANONS
    }
    if not leg_vg_indices:
        return 0

    adjusted = 0
    for i, mask in enumerate(skirt_mask_per_vert):
        if mask < 0.02:
            continue
        v = mesh_obj.data.vertices[i]
        blend = clamp(mask * 0.90, 0.0, 0.90)
        moved = 0.0
        cur_hips = 0.0
        for g in v.groups:
            if g.group == hips_vg.index:
                cur_hips = g.weight
            elif g.group in leg_vg_indices and g.weight > 1e-5:
                moved += g.weight * blend
        if moved > 1e-5:
            # Keep at most 4 highest bone influences (glTF 2.0 standard) without touching BP_ClothPin
            weights_by_idx = {}
            for g in v.groups:
                if g.group not in bone_vg_indices or g.group == hips_vg.index:
                    continue
                if g.group in leg_vg_indices:
                    new_w = g.weight * (1.0 - blend)
                    if new_w > 1e-4:
                        weights_by_idx[g.group] = new_w
                elif g.weight > 1e-4:
                    weights_by_idx[g.group] = g.weight
            weights_by_idx[hips_vg.index] = cur_hips + moved
            top4 = sorted(weights_by_idx.items(), key=lambda kv: -kv[1])[:4]
            total_w = sum(w for _, w in top4) or 1.0
            top4_map = {idx: w / total_w for idx, w in top4}
            for g in list(v.groups):
                if g.group in bone_vg_indices and g.group not in top4_map:
                    mesh_obj.vertex_groups[g.group].remove([i])
            for idx, w in top4_map.items():
                mesh_obj.vertex_groups[idx].add([i], w, "REPLACE")
            adjusted += 1
    return adjusted


def build_part_pin_group(proxy_obj, kind, neighbors, vgroup_name="BP_ClothPin"):
    vg = proxy_obj.vertex_groups.get(vgroup_name) or proxy_obj.vertex_groups.new(name=vgroup_name)
    zs = [(proxy_obj.matrix_world @ v.co).z for v in proxy_obj.data.vertices]
    if not zs:
        return 0
    z_min, z_max = min(zs), max(zs)
    h = max(1e-4, z_max - z_min)
    pin_start = z_min + h * (0.76 if kind == "hair" else 0.80)
    free_end = z_min + h * (0.20 if kind == "hair" else 0.14)
    raw = [clamp(0.22 + 0.78 * smoothstep(free_end, pin_start, wz), 0.22, 1.0) for wz in zs]
    smoothed = laplacian_smooth_scalar(raw, neighbors, iterations=3)
    sim_count = 0
    for i, w in enumerate(smoothed):
        if w < 0.95:
            sim_count += 1
        vg.add([i], clamp(w, 0.20, 1.0), "REPLACE")
    return sim_count


def build_single_mesh_masks_and_pin(proxy_obj, target_arm, enable_skirt, enable_hair, mn, mx, neighbors):
    """
    Build smooth, bone-weight-aware skirt, back/side hair, and hat pom-pom masks on the welded proxy mesh.
    Strictly excludes arms, sleeves, hands, boots, inner thighs, and face.
    Returns (skirt_mask, hair_mask, pom_mask, skirt_verts, hair_verts).
    """
    char_h = max(1e-4, mx.z - mn.z)
    bone_pos, bone_tail = collect_armature_rest_pos(target_arm)
    fwd_xy = detect_character_forward_xy_from_pos(bone_pos)
    left_xy = Vector((0.0, 0.0, 1.0)).cross(fwd_xy).normalized()
    center_x = bone_pos["hips"].x if "hips" in bone_pos else (mn.x + mx.x) * 0.5
    center_y = bone_pos["hips"].y if "hips" in bone_pos else (mn.y + mx.y) * 0.5

    hips_z = bone_pos.get("hips", Vector((center_x, center_y, mn.z + char_h * 0.40))).z
    knee_z = bone_pos.get("leftleg", bone_pos.get("rightleg", Vector((0, 0, mn.z + char_h * 0.20)))).z
    foot_z = bone_pos.get("leftfoot", bone_pos.get("rightfoot", Vector((0, 0, mn.z + char_h * 0.05)))).z
    skirt_lo = max(foot_z + char_h * 0.06, knee_z - char_h * 0.045)
    skirt_hi = hips_z + char_h * 0.045

    head_pos = bone_pos.get("head", Vector((center_x, center_y, mn.z + char_h * 0.62)))
    head_center = head_pos + Vector((0.0, 0.0, char_h * 0.13))
    spine_z = bone_pos.get("spine", Vector((0, 0, mn.z + char_h * 0.42))).z

    # Collect leg bone segments for accurate inner-leg protection
    leg_segments = []
    for k in ("leftupleg", "rightupleg", "leftleg", "rightleg"):
        if k in bone_pos and k in bone_tail:
            leg_segments.append((bone_pos[k], bone_tail[k]))
    leg_core_inner = char_h * 0.044
    leg_core_outer = char_h * 0.078

    canon_by_vg = {vg.index: norm_bone_name(vg.name) for vg in proxy_obj.vertex_groups}
    n_p = len(proxy_obj.data.vertices)
    raw_skirt = [0.0] * n_p
    raw_skirt_free = [0.0] * n_p
    raw_hair_free = [0.0] * n_p
    raw_pom = [0.0] * n_p

    for i, v in enumerate(proxy_obj.data.vertices):
        wp = proxy_obj.matrix_world @ v.co
        upper_non_skirt_w = vertex_group_weight_sum(v, canon_by_vg, UPPER_NON_SKIRT_CANONS)
        hair_allowed_w = vertex_group_weight_sum(v, canon_by_vg, HAIR_ALLOWED_CANONS)
        head_only_w = vertex_group_weight_sum(v, canon_by_vg, {"head"})

        # 1. Flared skirt shell (strictly excluding arms/hands/head and inner thigh/shin cores)
        if enable_skirt and upper_non_skirt_w < 0.18 and skirt_lo <= wp.z <= skirt_hi:
            d_leg = min((point_to_segment_dist(wp, a, b) for a, b in leg_segments), default=1.0)
            d_center = math.hypot(wp.x - center_x, wp.y - center_y)
            radial_mask = smoothstep(leg_core_inner, leg_core_outer, d_leg) * smoothstep(
                char_h * 0.052, char_h * 0.092, d_center
            )
            z_top_fade = 1.0 - smoothstep(skirt_hi - char_h * 0.06, skirt_hi, wp.z)
            z_bot_fade = smoothstep(skirt_lo, skirt_lo + char_h * 0.025, wp.z)
            s_mask = radial_mask * z_top_fade * z_bot_fade
            if s_mask > 0.01:
                raw_skirt[i] = s_mask
                hem_factor = 1.0 - smoothstep(skirt_lo + char_h * 0.01, skirt_hi - char_h * 0.02, wp.z)
                raw_skirt_free[i] = s_mask * (0.25 + 0.75 * hem_factor)

        # 2. Back & side long hair locks + hat dangling pom-pom tip (strictly below hat brim, excludes face & arms)
        if enable_hair:
            dx_h = wp.x - head_pos.x
            dy_h = wp.y - head_pos.y
            back_coord = -(dx_h * fwd_xy.x + dy_h * fwd_xy.y)
            side_coord = abs(dx_h * left_xy.x + dy_h * left_xy.y)
            if (
                hair_allowed_w >= 0.35
                and (upper_non_skirt_w - head_only_w) < 0.18
                and spine_z - char_h * 0.05 <= wp.z <= head_pos.z + char_h * 0.045
            ):
                is_back = back_coord > char_h * 0.02
                is_side = side_coord > char_h * 0.105 and back_coord > -char_h * 0.035 and wp.z <= head_pos.z + char_h * 0.015
                if is_back or is_side:
                    reg_gain = max(
                        smoothstep(char_h * 0.02, char_h * 0.08, back_coord),
                        smoothstep(char_h * 0.105, char_h * 0.16, side_coord) * 0.85 if is_side else 0.0,
                    )
                    top_cap = 1.0 - smoothstep(head_pos.z - char_h * 0.02, head_pos.z + char_h * 0.045, wp.z)
                    tip_factor = 1.0 - smoothstep(spine_z - char_h * 0.01, head_pos.z + char_h * 0.04, wp.z)
                    h_mask = reg_gain * top_cap * (0.20 + 0.80 * tip_factor)
                    if h_mask > 0.01:
                        raw_hair_free[i] = h_mask

            if head_only_w >= 0.5 and wp.z >= head_pos.z + char_h * 0.06:
                d_head = (wp - head_center).length
                if d_head > char_h * 0.23 and back_coord > char_h * 0.08:
                    raw_pom[i] = smoothstep(char_h * 0.23, char_h * 0.31, d_head)

    # Laplacian smoothing eliminates sharp pin-boundary creases
    skirt_mask = laplacian_smooth_scalar(raw_skirt, neighbors, iterations=4)
    skirt_free = laplacian_smooth_scalar(raw_skirt_free, neighbors, iterations=4)
    hair_free = laplacian_smooth_scalar(raw_hair_free, neighbors, iterations=3)
    pom_mask = laplacian_smooth_scalar(raw_pom, neighbors, iterations=3)

    vg = proxy_obj.vertex_groups.get("BP_ClothPin") or proxy_obj.vertex_groups.new(name="BP_ClothPin")
    skirt_verts = 0
    hair_verts = 0
    for i in range(n_p):
        sf = clamp(skirt_free[i], 0.0, 1.0)
        hf = clamp(max(hair_free[i], pom_mask[i]), 0.0, 1.0)
        pin_w = min(1.0 - 0.78 * sf, 1.0 - 0.88 * hf)
        pin_w = clamp(pin_w, 0.12, 1.0)
        if sf > 0.12:
            skirt_verts += 1
        if hf > 0.12:
            hair_verts += 1
        vg.add([i], pin_w, "REPLACE")

    return skirt_mask, hair_free, pom_mask, skirt_verts, hair_verts


def apply_cloth_modifier(obj, preset_dict, vgroup_name, sim_start, frame_end, quality_steps, collision_distance):
    mod = obj.modifiers.new(name="BP_ClothSim", type="CLOTH")
    s = mod.settings
    s.quality = int(clamp(quality_steps, 4, 25))
    s.mass = float(preset_dict["mass"])
    for attr in (
        "tension_stiffness",
        "compression_stiffness",
        "shear_stiffness",
        "bending_stiffness",
        "tension_damping",
        "bending_damping",
        "air_damping",
    ):
        if hasattr(s, attr) and attr in preset_dict:
            setattr(s, attr, float(preset_dict[attr]))
    s.vertex_group_mass = vgroup_name
    s.pin_stiffness = 2.0
    cs = mod.collision_settings
    cs.use_collision = True
    cs.use_self_collision = False
    cs.distance_min = clamp(collision_distance * 0.65, 0.003, 0.025)
    cs.collision_quality = max(3, int(quality_steps // 2))
    mod.point_cache.frame_start = int(sim_start)
    mod.point_cache.frame_end = int(frame_end)
    return mod


def enhance_pbr_materials(mesh_roles):
    enhanced = []
    seen = set()
    for obj, role in mesh_roles:
        for slot in obj.material_slots:
            mat = slot.material
            node_tree = getattr(mat, "node_tree", None) if mat else None
            if not mat or not node_tree or mat.name in seen:
                continue
            seen.add(mat.name)
            bsdf = next((n for n in node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if not bsdf:
                continue
            inputs = bsdf.inputs
            if role == "hair":
                if "Roughness" in inputs and not inputs["Roughness"].is_linked:
                    inputs["Roughness"].default_value = min(0.45, inputs["Roughness"].default_value)
                for sock in ("Anisotropic",):
                    if sock in inputs and not inputs[sock].is_linked:
                        inputs[sock].default_value = 0.65
                for sock in ("Specular IOR Level", "Specular"):
                    if sock in inputs and not inputs[sock].is_linked:
                        inputs[sock].default_value = 0.6
                enhanced.append({"material": mat.name, "role": "hair", "effect": "anisotropic_hair"})
            elif role in ("skirt", "mixed"):
                for sock in ("Sheen Weight", "Sheen"):
                    if sock in inputs and not inputs[sock].is_linked:
                        inputs[sock].default_value = 0.45
                if "Sheen Roughness" in inputs and not inputs["Sheen Roughness"].is_linked:
                    inputs["Sheen Roughness"].default_value = 0.55
                enhanced.append({"material": mat.name, "role": role, "effect": "cloth_sheen"})
    return enhanced


def compute_vertex_skin_matrix(obj, target_arm, rest_inv_mats, v):
    if not target_arm or not v.groups:
        return Matrix.Identity(4)
    acc = Matrix(((0.0, 0.0, 0.0, 0.0),) * 4)
    total_w = 0.0
    vg_names = obj.vertex_groups
    pose_bones = target_arm.pose.bones
    arm_to_obj = obj.matrix_world.inverted() @ target_arm.matrix_world
    obj_to_arm = target_arm.matrix_world.inverted() @ obj.matrix_world
    for g in v.groups:
        if g.group >= len(vg_names):
            continue
        bname = vg_names[g.group].name
        pb = pose_bones.get(bname)
        rinv = rest_inv_mats.get(bname)
        if pb is None or rinv is None:
            continue
        w = g.weight
        if w <= 1e-6:
            continue
        m = arm_to_obj @ pb.matrix @ rinv @ obj_to_arm
        acc += m * w
        total_w += w
    if total_w <= 1e-6:
        return Matrix.Identity(4)
    if abs(total_w - 1.0) > 1e-4:
        acc = acc * (1.0 / total_w)
    return acc


def sample_frame_list(f_start, f_end, max_keys):
    total = f_end - f_start + 1
    if total <= max_keys:
        return list(range(f_start, f_end + 1))
    stride = max(1, int(math.ceil((total - 1) / max(1, max_keys - 1))))
    frames = list(range(f_start, f_end + 1, stride))
    if frames[-1] != f_end:
        frames.append(f_end)
    return frames


def compute_head_spring_by_frame(target_arm, f_start, f_end, fps, char_h):
    """Integrate 2nd-order damped spring for hair & hat pom-pom driven by Head bone inertia & turn whip."""
    hair_by_f = {}
    pom_by_f = {}
    if not target_arm:
        return hair_by_f, pom_by_f
    head_name = next((b.name for b in target_arm.data.bones if norm_bone_name(b.name) == "head"), None)
    if not head_name:
        return hair_by_f, pom_by_f

    bone_pos, _ = collect_armature_rest_pos(target_arm)
    rest_fwd = detect_character_forward_xy_from_pos(bone_pos)
    rest_head_rot_inv = (target_arm.matrix_world @ target_arm.data.bones[head_name].matrix_local).to_3x3().normalized().inverted()

    scene = bpy.context.scene
    dt = 1.0 / max(8.0, float(fps))
    prev_pos = None
    prev_vel = Vector((0.0, 0.0, 0.0))
    prev_fwd = rest_fwd.copy()
    h_disp = Vector((0.0, 0.0, 0.0))
    h_vel = Vector((0.0, 0.0, 0.0))
    p_disp = Vector((0.0, 0.0, 0.0))
    p_vel = Vector((0.0, 0.0, 0.0))
    sim_t = 0.0

    def step_spring(disp, vel, force, k, c, max_amp):
        acc = force - disp * k - vel * c
        vel += acc * dt
        disp += vel * dt
        if disp.length > max_amp:
            disp *= max_amp / disp.length
            vel *= 0.5

    for f in range(f_start, f_end + 1):
        scene.frame_set(f)
        depsgraph = bpy.context.evaluated_depsgraph_get()
        eval_arm = target_arm.evaluated_get(depsgraph)
        pb = eval_arm.pose.bones.get(head_name)
        if not pb:
            hair_by_f[f] = Vector((0.0, 0.0, 0.0))
            pom_by_f[f] = Vector((0.0, 0.0, 0.0))
            continue
        cur_pos = eval_arm.matrix_world @ pb.head
        cur_rot = (eval_arm.matrix_world @ pb.matrix).to_3x3().normalized()
        cur_fwd = (cur_rot @ rest_head_rot_inv @ rest_fwd).normalized()
        sim_t += dt
        if prev_pos is not None:
            vel = (cur_pos - prev_pos) / dt
            acc = (vel - prev_vel) / dt
            whip = (cur_fwd - prev_fwd) / dt
            if vel.length > char_h * 14.0:
                vel.zero(); acc.zero()
            if whip.length > 20.0:
                whip.zero()
            wind = Vector((math.sin(sim_t * 3.4) * char_h * 0.22, math.cos(sim_t * 2.7) * char_h * 0.18, 0.0))
            h_force = -vel * 3.5 - acc * 0.20 - whip * (char_h * 1.45) + wind
            p_force = -vel * 3.8 - acc * 0.22 - whip * (char_h * 1.3) + wind
            step_spring(h_disp, h_vel, h_force, 54.0, 6.8, char_h * 0.072)
            step_spring(p_disp, p_vel, p_force, 50.0, 6.2, char_h * 0.045)
            prev_vel = vel
        prev_pos = cur_pos.copy()
        prev_fwd = cur_fwd.copy()
        hair_by_f[f] = h_disp.copy()
        pom_by_f[f] = p_disp.copy()
    return hair_by_f, pom_by_f


def resolve_leg_capsule_pushout(proxy_obj, cloth_verts, skirt_mask, neighbors, target_arm, char_h, depsgraph):
    """Analytical leg/knee/boot capsule anti-clipping pushout + Laplacian smooth on welded proxy verts."""
    if not target_arm or not skirt_mask:
        return cloth_verts
    eval_arm = target_arm.evaluated_get(depsgraph)
    ppos = {}
    ptail = {}
    for pb in eval_arm.pose.bones:
        c = norm_bone_name(pb.name)
        ppos[c] = eval_arm.matrix_world @ pb.head
        ptail[c] = eval_arm.matrix_world @ pb.tail

    hips_w = ppos.get("hips", Vector((0.0, 0.0, char_h * 0.36)))
    caps = []
    for k_a, k_b, r_ratio in (
        ("leftupleg", "leftleg", 0.068),
        ("rightupleg", "rightleg", 0.068),
        ("leftleg", "leftfoot", 0.060),
        ("rightleg", "rightfoot", 0.060),
        ("leftfoot", "lefttoebase", 0.052),
        ("rightfoot", "righttoebase", 0.052),
    ):
        if k_a in ppos:
            a = ppos[k_a]
            b = ppos.get(k_b, ptail.get(k_a, a))
            caps.append((a, b, char_h * r_ratio))
    if not caps:
        return cloth_verts

    mw = proxy_obj.matrix_world
    mw_inv = mw.inverted()
    active = [i for i, m in enumerate(skirt_mask) if m > 0.025]
    if not active:
        return cloth_verts
    active_set = set(active)

    def push_point(pw, scale_r=1.0, soft_band=1.35):
        p = pw.copy()
        for a, b, r0 in caps:
            r_in = r0 * scale_r
            r_out = r_in * soft_band
            ab = b - a
            ab2 = ab.length_squared
            t = clamp((p - a).dot(ab) / ab2, 0.0, 1.0) if ab2 > 1e-10 else 0.0
            q = a + ab * t
            diff = p - q
            d = diff.length
            if d >= r_out:
                continue
            if soft_band > 1.01:
                u = clamp(d / r_out, 0.0, 1.0)
                pen = (r_in + (r_out - r_in) * (u ** 0.72)) - d
            else:
                pen = (r_in - d) * 1.03
            if pen <= 1e-5:
                continue
            rad = Vector((p.x - hips_w.x, p.y - hips_w.y, 0.0))
            if rad.length_squared < 1e-6:
                rad = Vector((q.x - hips_w.x, q.y - hips_w.y, 0.0))
            rad = rad.normalized() if rad.length_squared > 1e-6 else Vector((1.0, 0.0, 0.0))
            if d > 1e-5:
                nd = diff / d
                if nd.x * rad.x + nd.y * rad.y < 0.25:
                    nd = (nd.lerp(rad, 0.72) + Vector((0.0, 0.0, 0.20))).normalized()
            else:
                nd = Vector((rad.x, rad.y, 0.22)).normalized()
            p += nd * pen
        return p

    base_w = {}
    disp_w = {}
    for i in active:
        bw = mw @ cloth_verts[i]
        base_w[i] = bw
        pushed = push_point(bw, 1.0, 1.35)
        disp_w[i] = pushed - bw

    # 3-pass Laplacian smoothing on pushed skirt vertices for smooth organic drape
    for _ in range(3):
        nxt = {}
        for i in active:
            nbs = [j for j in neighbors[i] if j in active_set]
            if not nbs:
                nxt[i] = disp_w[i]
            else:
                avg = Vector((0.0, 0.0, 0.0))
                for j in nbs:
                    avg += disp_w[j]
                nxt[i] = disp_w[i] * 0.45 + (avg / len(nbs)) * 0.55
        disp_w = nxt

    out = list(cloth_verts)
    for i in active:
        final_w = push_point(base_w[i] + disp_w[i], 0.98, 1.0)
        out[i] = mw_inv @ final_w
    return out


def bake_cloth_to_shape_keys(sim_targets, target_arm, f_start, f_end, sim_start, max_morph_keys, char_h, fps):
    """
    Simulate cloth on watertight welded proxies, apply analytical leg anti-clipping + hair spring polish,
    and transfer exact crack-free inverse-skinned deltas onto original UV-preserving meshes as glTF Shape Keys.
    """
    scene = bpy.context.scene
    sampled = sample_frame_list(f_start, f_end, max_morph_keys)
    sampled_set = set(sampled)
    max_delta = char_h * 0.14

    # Precompute head-driven spring offsets so thick chibi hair & hat pom-pom visibly sway & bounce
    hair_spring_by_f, pom_spring_by_f = compute_head_spring_by_frame(target_arm, f_start, f_end, fps, char_h)

    # Step 1: Step simulation continuously on welded proxies from sim_start to f_end
    cloth_cache = {t["orig"].name: {} for t in sim_targets}
    log(f"Simulating cloth/hair frames {sim_start}..{f_end} (sampling {len(sampled)} morph keyframes)")
    for f in range(sim_start, f_end + 1):
        scene.frame_set(f)
        depsgraph = bpy.context.evaluated_depsgraph_get()
        if f in sampled_set:
            for t in sim_targets:
                eval_proxy = t["proxy"].evaluated_get(depsgraph)
                eval_mesh = eval_proxy.to_mesh()
                verts = [v.co.copy() for v in eval_mesh.vertices]
                eval_proxy.to_mesh_clear()
                # Analytical leg-capsule anti-clipping pushout on skirt
                if t.get("skirt_mask"):
                    verts = resolve_leg_capsule_pushout(
                        t["proxy"], verts, t["skirt_mask"], t["neighbors"], target_arm, char_h, depsgraph
                    )
                # Additive secondary hair & hat pom-pom spring bounce in object space
                h_mask = t.get("hair_mask")
                p_mask = t.get("pom_mask")
                if h_mask or p_mask:
                    inv3 = t["proxy"].matrix_world.to_3x3().inverted()
                    h_obj = inv3 @ hair_spring_by_f.get(f, Vector((0.0, 0.0, 0.0)))
                    p_obj = inv3 @ pom_spring_by_f.get(f, Vector((0.0, 0.0, 0.0)))
                    for vi in range(len(verts)):
                        hm = h_mask[vi] if h_mask else 0.0
                        pm = p_mask[vi] if p_mask else 0.0
                        if hm > 0.02 or pm > 0.02:
                            verts[vi] = verts[vi] + h_obj * hm + p_obj * pm
                cloth_cache[t["orig"].name][f] = verts

    # Step 2: Remove Cloth modifiers from proxies so proxies now evaluate Armature-only skinning
    for t in sim_targets:
        t["proxy"].modifiers.remove(t["mod"])

    rest_inv_mats = {}
    if target_arm:
        for b in target_arm.data.bones:
            rest_inv_mats[b.name] = b.matrix_local.inverted()

    # Step 3: Evaluate Armature-only pose on welded proxies and bake crack-free shape keys onto originals
    total_keys = 0
    for f in sampled:
        scene.frame_set(f)
        depsgraph = bpy.context.evaluated_depsgraph_get()
        for t in sim_targets:
            orig_obj = t["orig"]
            proxy_obj = t["proxy"]
            orig_to_proxy = t["orig_to_proxy"]

            eval_proxy = proxy_obj.evaluated_get(depsgraph)
            skin_mesh = eval_proxy.to_mesh()
            proxy_skin_verts = [v.co.copy() for v in skin_mesh.vertices]
            eval_proxy.to_mesh_clear()

            proxy_cloth_verts = cloth_cache[orig_obj.name].get(f)
            if not proxy_cloth_verts or len(proxy_cloth_verts) != len(proxy_skin_verts):
                continue

            # Precompute clamped object-space cloth delta per welded proxy vertex (guarantees 0 UV-seam gap!)
            proxy_deltas = []
            for cv, sv in zip(proxy_cloth_verts, proxy_skin_verts):
                d = cv - sv
                dlen = d.length
                if dlen > max_delta:
                    d = d * (max_delta / dlen)
                proxy_deltas.append(d)

            if not orig_obj.data.shape_keys:
                orig_obj.shape_key_add(name="Basis", from_mix=False)

            sk_name = f"BP_Cloth_{f:04d}"
            sk = orig_obj.shape_key_add(name=sk_name, from_mix=False)
            sk.slider_min = 0.0
            sk.slider_max = 1.0
            sk.value = 0.0

            has_arm = bool(target_arm and any(m.type == "ARMATURE" for m in orig_obj.modifiers))
            # Cache inverse-skinned rest delta per welded proxy vertex so coincident UV vertices get BIT-IDENTICAL coords
            rest_delta_cache = {}
            for i, v in enumerate(orig_obj.data.vertices):
                pv = orig_to_proxy[i]
                cached = rest_delta_cache.get(pv)
                if cached is None:
                    diff = proxy_deltas[pv]
                    if diff.length_squared < 1e-10:
                        cached = Vector((0.0, 0.0, 0.0))
                    elif has_arm:
                        sm = compute_vertex_skin_matrix(proxy_obj, target_arm, rest_inv_mats, proxy_obj.data.vertices[pv])
                        m3 = sm.to_3x3()
                        cached = (m3.inverted() @ diff) if abs(m3.determinant()) > 1e-6 else diff
                    else:
                        cached = diff
                    rest_delta_cache[pv] = cached
                sk.data[i].co = v.co + cached
            total_keys += 1

    # Step 4: Keyframe triangular linear tent weights for every baked shape key
    for t in sim_targets:
        orig_obj = t["orig"]
        sk_data = orig_obj.data.shape_keys
        if not sk_data:
            continue
        for idx, f in enumerate(sampled):
            sk = sk_data.key_blocks.get(f"BP_Cloth_{f:04d}")
            if not sk:
                continue
            if idx > 0:
                sk.value = 0.0
                sk.keyframe_insert(data_path="value", frame=sampled[idx - 1])
            sk.value = 1.0
            sk.keyframe_insert(data_path="value", frame=f)
            if idx + 1 < len(sampled):
                sk.value = 0.0
                sk.keyframe_insert(data_path="value", frame=sampled[idx + 1])

        for fc in iter_action_fcurves(sk_data.animation_data):
            for kp in fc.keyframe_points:
                kp.interpolation = "LINEAR"

    return len(sampled), total_keys


def export_glb_safe(output_path):
    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    op_props = set(bpy.ops.export_scene.gltf.get_rna_type().properties.keys())
    desired = {
        "filepath": output_path,
        "export_format": "GLB",
        "use_selection": True,
        "export_apply": False,
        "export_animations": True,
        "export_animation_mode": "SCENE",
        "export_anim_scene_split_object": False,
        "export_anim_slide_to_zero": True,
        "export_frame_range": True,
        "export_force_sampling": True,
        "export_skins": True,
        "export_morph": True,
        "export_morph_normal": True,
        "export_morph_animation": True,
        "export_materials": "EXPORT",
        "export_yup": True,
    }
    kwargs = {k: v for k, v in desired.items() if k in op_props}
    bpy.ops.export_scene.gltf(**kwargs)


def main():
    if "--" not in sys.argv:
        raise RuntimeError("Missing '-- <job.json>' argument")
    job_path = sys.argv[sys.argv.index("--") + 1]
    with open(job_path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    model_path = resolve_workspace_path(cfg["modelPath"], job_path)
    animation_path = resolve_workspace_path(cfg.get("animationPath") or "", job_path)
    output_path = resolve_workspace_path(cfg["outputPath"], job_path)
    report_path = resolve_workspace_path(cfg["reportPath"], job_path)
    part_mode = cfg.get("partMode", "auto")
    skirt_kw = parse_keywords(cfg.get("skirtParts", "skirt,dress,cloth,coat,cape,ribbon,sash"))
    hair_kw = parse_keywords(cfg.get("hairParts", "hair,ponytail,bangs,hat,pom"))
    enable_skirt = bool(cfg.get("enableSkirtCloth", True))
    enable_hair = bool(cfg.get("enableHairPhysics", True))
    preset_name = cfg.get("clothPreset", "cotton")
    preset = PRESETS.get(preset_name, PRESETS["cotton"])
    enhance_mats = bool(cfg.get("enhanceMaterials", True))
    fps = int(clamp(int(cfg.get("fps", 24)), 8, 60))
    pre_roll = int(clamp(int(cfg.get("preRollFrames", 8)), 0, 48))
    quality_steps = int(clamp(int(cfg.get("qualitySteps", 8)), 3, 25))
    collision_dist = float(clamp(float(cfg.get("collisionDistance", 0.015)), 0.002, 0.08))
    max_frames = int(clamp(int(cfg.get("maxFrames", 180)), 8, 480))
    max_morph_keys = int(clamp(int(cfg.get("maxMorphKeys", 32)), 4, 120))

    blender_ver = ".".join(str(x) for x in bpy.app.version)
    log(f"Blender {blender_ver} starting cloth/hair simulation job")

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.fps = fps

    imported = import_asset(model_path)
    target_arm, meshes = find_armature_and_meshes(imported)
    if not meshes:
        raise RuntimeError(f"No meshes found in model: {model_path}")

    mn, mx = world_bounds(meshes)
    char_h = max(0.1, mx.z - mn.z)
    log(f"Imported {len(meshes)} mesh(es), armature={target_arm.name if target_arm else 'none'}, height={char_h:.3f}m")

    clip_name = "ClothSim"
    if animation_path:
        retargeted = retarget_external_animation(target_arm, meshes, animation_path, fps, max_frames, mn, mx)
        if retargeted:
            _, clip_stem = retargeted
            clip_name = f"{clip_stem}_ClothSim"
    scene.name = clip_name

    f_start, f_end = resolve_frame_range(target_arm, max_frames)
    sim_start = max(1, f_start - pre_roll) if f_start > pre_roll else 1
    scene.frame_start = f_start
    scene.frame_end = f_end

    colliders = build_bone_colliders(target_arm, char_h, collision_dist)

    # Classify meshes (multi-part vs single-mesh) & build watertight welded proxies
    sim_targets = []
    proxies_to_clean = []
    mesh_roles = []
    total_skirt_verts = 0
    total_hair_verts = 0
    total_reweighted = 0
    use_multi_part = (part_mode == "parts") or (part_mode == "auto" and len(meshes) > 1)

    if use_multi_part:
        log(f"Inspecting {len(meshes)} segmented mesh part(s): {', '.join(o.name for o in meshes)}")
        for obj in meshes:
            low = obj.name.lower()
            is_hair = enable_hair and any(k in low for k in hair_kw)
            is_skirt = enable_skirt and any(k in low for k in skirt_kw)
            if is_hair or is_skirt:
                proxy_obj, orig_to_proxy, neighbors = build_welded_cloth_proxy(obj)
                proxies_to_clean.append(proxy_obj)
                kind = "hair" if is_hair else "skirt"
                vg_name = "BP_HairPin" if is_hair else "BP_ClothPin"
                cnt = build_part_pin_group(proxy_obj, kind, neighbors, vg_name)
                part_zs = [(proxy_obj.matrix_world @ v.co).z for v in proxy_obj.data.vertices]
                pz_min = min(part_zs) if part_zs else 0.0
                pz_max = max(part_zs) if part_zs else 1.0
                ph = max(1e-4, pz_max - pz_min)
                part_free_mask = [clamp(1.0 - smoothstep(pz_min + ph * 0.62, pz_max - ph * 0.05, z), 0.0, 1.0) for z in part_zs]
                if is_skirt:
                    total_skirt_verts += cnt
                    re_p = apply_skirt_hips_weight_cleanup(proxy_obj, target_arm, part_free_mask)
                    orig_mask = [part_free_mask[p_idx] for p_idx in orig_to_proxy]
                    re_o = apply_skirt_hips_weight_cleanup(obj, target_arm, orig_mask)
                    total_reweighted += re_o
                    if re_o > 0:
                        log(f"Smoothed segmented skirt Hips weights on {obj.name}: {re_o} orig verts ({re_p} proxy verts)")
                else:
                    total_hair_verts += cnt
                mod = apply_cloth_modifier(
                    proxy_obj,
                    HAIR_PRESET if is_hair else preset,
                    vg_name,
                    sim_start,
                    f_end,
                    quality_steps,
                    collision_dist,
                )
                sim_targets.append({
                    "orig": obj,
                    "proxy": proxy_obj,
                    "mod": mod,
                    "orig_to_proxy": orig_to_proxy,
                    "neighbors": neighbors,
                    "skirt_mask": part_free_mask if is_skirt else None,
                    "hair_mask": part_free_mask if is_hair else None,
                    "pom_mask": None,
                })
                mesh_roles.append((obj, kind))
            else:
                mesh_roles.append((obj, "body"))

    # Fallback to spatial single-mesh region weighting with welded proxy + smooth skirt Hips re-weighting
    if not sim_targets and (enable_skirt or enable_hair):
        log("Applying watertight welded proxy + bone-aware skirt/hair region weighting")
        for obj in meshes:
            proxy_obj, orig_to_proxy, neighbors = build_welded_cloth_proxy(obj)
            proxies_to_clean.append(proxy_obj)
            skirt_mask_p, hair_mask_p, pom_mask_p, sv, hv = build_single_mesh_masks_and_pin(
                proxy_obj, target_arm, enable_skirt, enable_hair, mn, mx, neighbors
            )
            total_skirt_verts += sv
            total_hair_verts += hv

            # Clean up leg-split skirt weights identically on BOTH proxy and original mesh
            if enable_skirt and sv > 0:
                re_p = apply_skirt_hips_weight_cleanup(proxy_obj, target_arm, skirt_mask_p)
                orig_skirt_mask = [skirt_mask_p[p_idx] for p_idx in orig_to_proxy]
                re_o = apply_skirt_hips_weight_cleanup(obj, target_arm, orig_skirt_mask)
                total_reweighted += re_o
                log(f"Smoothed skirt Hips weights on {obj.name}: {re_o} orig verts ({re_p} proxy verts)")

            if sv + hv > 0:
                mod = apply_cloth_modifier(
                    proxy_obj, preset, "BP_ClothPin", sim_start, f_end, quality_steps, collision_dist
                )
                sim_targets.append({
                    "orig": obj,
                    "proxy": proxy_obj,
                    "mod": mod,
                    "orig_to_proxy": orig_to_proxy,
                    "neighbors": neighbors,
                    "skirt_mask": skirt_mask_p if enable_skirt else None,
                    "hair_mask": hair_mask_p if enable_hair else None,
                    "pom_mask": pom_mask_p if enable_hair else None,
                })
                mesh_roles.append((obj, "mixed"))
            else:
                mesh_roles.append((obj, "body"))

    enhanced_materials = enhance_pbr_materials(mesh_roles) if enhance_mats else []

    sampled_count = 0
    baked_keys = 0
    if sim_targets:
        sampled_count, baked_keys = bake_cloth_to_shape_keys(
            sim_targets, target_arm, f_start, f_end, sim_start, max_morph_keys, char_h, fps
        )
    else:
        log("Warning: no cloth/hair vertices matched; exporting model with material/animation updates only")

    # Remove temporary welded proxies and bone colliders before glTF export
    for proxy_obj in proxies_to_clean:
        if proxy_obj.name in bpy.data.objects:
            pdata = proxy_obj.data
            bpy.data.objects.remove(proxy_obj, do_unlink=True)
            if pdata and pdata.users == 0:
                bpy.data.meshes.remove(pdata)
    for col in colliders:
        if col.name in bpy.data.objects:
            bpy.data.objects.remove(col, do_unlink=True)

    bpy.ops.object.select_all(action="DESELECT")
    export_objs = list(meshes) + ([target_arm] if target_arm else [])
    for obj in export_objs:
        if obj.name in bpy.data.objects:
            obj.select_set(True)

    log(f"Exporting baked GLB -> {output_path}")
    export_glb_safe(output_path)

    out_size = os.path.getsize(output_path) if os.path.isfile(output_path) else 0
    report = {
        "blenderVersion": blender_ver,
        "clipName": clip_name,
        "modelPath": model_path,
        "animationPath": animation_path,
        "outputPath": output_path,
        "outputBytes": out_size,
        "meshCount": len(meshes),
        "partNames": [o.name for o in meshes],
        "simulatedMeshes": [t["orig"].name for t in sim_targets],
        "colliderCount": len(colliders),
        "skirtVertices": total_skirt_verts,
        "hairVertices": total_hair_verts,
        "reweightedSkirtVertices": total_reweighted,
        "clothPreset": preset_name,
        "fps": fps,
        "frameRange": [f_start, f_end],
        "sampledMorphFrames": sampled_count,
        "bakedShapeKeys": baked_keys,
        "enhancedMaterials": enhanced_materials,
    }
    os.makedirs(os.path.dirname(os.path.abspath(report_path)), exist_ok=True)
    with open(report_path, "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2)
    log(f"Done! Baked {baked_keys} shape keys, output={out_size} bytes")


if __name__ == "__main__":
    main()
