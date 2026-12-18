"""Deterministic headless Blender 5.x motion retarget, library-remix, foot-lock & NLA packer.

Verified on Blender 5.1+ Slotted Actions API (uses `anim_utils.action_ensure_channelbag_for_slot`
and safe `action_slot_handle = slot.handle` assignment).

Usage:
    blender --background --factory-startup --python-exit-code 1 \
      --python scripts/blender5_motion_retarget.py -- --config <retarget-config.json>
"""

import argparse
import json
import math
import os
import re
import sys

import bpy
from bpy_extras import anim_utils
from mathutils import Euler, Matrix, Quaternion, Vector


CANONICAL_SYNONYMS = {
    "root": ["root", "armature_root", "rootmotion", "root_motion"],
    "hips": ["hips", "pelvis", "bip01_pelvis", "bip001_pelvis", "cog", "hip", "waist", "center"],
    "spine": ["spine", "spine_01", "spine01", "abdomen", "torso", "bip01_spine", "lowerback", "spine_1"],
    "spine1": ["spine1", "spine_02", "spine02", "chest", "bip01_spine1", "upperback", "spine_2", "waist_1"],
    "spine2": ["spine2", "spine_03", "spine03", "upperchest", "upper_chest", "bip01_spine2", "thorax", "spine_3", "ribcage"],
    "neck": ["neck", "neck_01", "neck01", "bip01_neck", "lowerneck"],
    "head": ["head", "bip01_head"],
    "shoulder_l": ["leftshoulder", "clavicle_l", "shoulder_l", "l_clavicle", "leftclavicle", "left_clavicle", "bip01_l_clavicle", "l_collar", "left_collar"],
    "upper_arm_l": ["leftarm", "upperarm_l", "upper_arm_l", "leftupperarm", "left_upper_arm", "l_upperarm", "l_arm", "lhumerus", "bip01_l_upperarm"],
    "lower_arm_l": ["leftforearm", "lowerarm_l", "lower_arm_l", "leftlowerarm", "left_lower_arm", "forearm_l", "l_forearm", "lradius", "l_elbow", "left_elbow", "bip01_l_forearm"],
    "hand_l": ["lefthand", "hand_l", "l_hand", "lwrist", "l_wrist", "left_wrist", "bip01_l_hand"],
    "shoulder_r": ["rightshoulder", "clavicle_r", "shoulder_r", "r_clavicle", "rightclavicle", "right_clavicle", "bip01_r_clavicle", "r_collar", "right_collar"],
    "upper_arm_r": ["rightarm", "upperarm_r", "upper_arm_r", "rightupperarm", "right_upper_arm", "r_upperarm", "r_arm", "rhumerus", "bip01_r_upperarm"],
    "lower_arm_r": ["rightforearm", "lowerarm_r", "lower_arm_r", "rightlowerarm", "right_lower_arm", "forearm_r", "r_forearm", "rradius", "r_elbow", "right_elbow", "bip01_r_forearm"],
    "hand_r": ["righthand", "hand_r", "r_hand", "rwrist", "r_wrist", "right_wrist", "bip01_r_hand"],
    "thigh_l": ["leftupleg", "thigh_l", "upperleg_l", "leftupperleg", "left_upper_leg", "l_thigh", "l_hip", "left_hip", "lfemur", "bip01_l_thigh"],
    "calf_l": ["leftleg", "calf_l", "shin_l", "lowerleg_l", "leftlowerleg", "left_lower_leg", "l_calf", "l_knee", "left_knee", "ltibia", "bip01_l_calf"],
    "foot_l": ["leftfoot", "foot_l", "l_foot", "l_ankle", "left_ankle", "bip01_l_foot"],
    "toe_l": ["lefttoebase", "ball_l", "toe_l", "lefttoes", "left_toes", "l_toe", "l_toebase", "left_toe", "bip01_l_toe0"],
    "thigh_r": ["rightupleg", "thigh_r", "upperleg_r", "rightupperleg", "right_upper_leg", "r_thigh", "r_hip", "right_hip", "rfemur", "bip01_r_thigh"],
    "calf_r": ["rightleg", "calf_r", "shin_r", "lowerleg_r", "rightlowerleg", "right_lower_leg", "r_calf", "r_knee", "right_knee", "rtibia", "bip01_r_calf"],
    "foot_r": ["rightfoot", "foot_r", "r_foot", "r_ankle", "right_ankle", "bip01_r_foot"],
    "toe_r": ["righttoebase", "ball_r", "toe_r", "righttoes", "right_toes", "r_toe", "r_toebase", "right_toe", "bip01_r_toe0"],
}

# SMPL / SMPL-X uses `shoulder` for the humerus (not clavicle) and `foot` for the toe tip.
SMPL_EXACT_MAP = {
    "pelvis": "hips",
    "spine1": "spine",
    "spine2": "spine1",
    "spine3": "spine2",
    "neck": "neck",
    "head": "head",
    "lcollar": "shoulder_l",
    "leftcollar": "shoulder_l",
    "lshoulder": "upper_arm_l",
    "leftshoulder": "upper_arm_l",
    "lelbow": "lower_arm_l",
    "leftelbow": "lower_arm_l",
    "lwrist": "hand_l",
    "leftwrist": "hand_l",
    "rcollar": "shoulder_r",
    "rightcollar": "shoulder_r",
    "rshoulder": "upper_arm_r",
    "rightshoulder": "upper_arm_r",
    "relbow": "lower_arm_r",
    "rightelbow": "lower_arm_r",
    "rwrist": "hand_r",
    "rightwrist": "hand_r",
    "lhip": "thigh_l",
    "lefthip": "thigh_l",
    "lknee": "calf_l",
    "leftknee": "calf_l",
    "lankle": "foot_l",
    "leftankle": "foot_l",
    "lfoot": "toe_l",
    "leftfoot": "toe_l",
    "rhip": "thigh_r",
    "righthip": "thigh_r",
    "rknee": "calf_r",
    "rightknee": "calf_r",
    "rankle": "foot_r",
    "rightankle": "foot_r",
    "rfoot": "toe_r",
    "rightfoot": "toe_r",
}

UPPER_BODY_CANONS = {
    "spine1", "spine2", "neck", "head",
    "shoulder_l", "upper_arm_l", "lower_arm_l", "hand_l",
    "shoulder_r", "upper_arm_r", "lower_arm_r", "hand_r",
}

# Parametric finger curl presets (radians, phalanges 1..3 for thumb/index/middle/ring/pinky)
GRIP_STYLE_PRESETS = {
    "standard_fist": {
        "thumb": (0.45, 0.52, 0.40),
        "index": (1.15, 1.30, 0.95),
        "middle": (1.22, 1.35, 1.00),
        "ring": (1.26, 1.38, 1.02),
        "pinky": (1.28, 1.36, 1.00),
    },
    "reverse_grip": {
        "thumb": (0.62, 0.72, 0.55),
        "index": (1.05, 1.18, 0.88),
        "middle": (1.18, 1.32, 0.98),
        "ring": (1.28, 1.40, 1.05),
        "pinky": (1.32, 1.42, 1.08),
    },
    "two_hand_sword": {
        "thumb": (0.40, 0.48, 0.36),
        "index": (1.08, 1.24, 0.90),
        "middle": (1.16, 1.30, 0.96),
        "ring": (1.22, 1.34, 1.00),
        "pinky": (1.25, 1.32, 0.98),
    },
    "polearm_wide": {
        "thumb": (0.32, 0.38, 0.28),
        "index": (0.95, 1.10, 0.80),
        "middle": (1.02, 1.15, 0.84),
        "ring": (1.06, 1.18, 0.86),
        "pinky": (1.08, 1.16, 0.84),
    },
    "open_palm": {
        "thumb": (-0.12, -0.05, 0.0),
        "index": (-0.08, -0.04, 0.02),
        "middle": (-0.10, -0.05, 0.02),
        "ring": (-0.08, -0.04, 0.02),
        "pinky": (-0.06, -0.03, 0.02),
    },
}

WEAPON_SOCKET_CANON = {
    "right_hand": "hand_r",
    "left_hand": "hand_l",
    "back_sheath": "spine2",
    "hip_sheath": "hips",
    "free": None,
}

SKELETON_STANDARDS = {
    "mixamo": {
        "hips": "mixamorig:Hips",
        "spine": "mixamorig:Spine",
        "spine1": "mixamorig:Spine1",
        "spine2": "mixamorig:Spine2",
        "neck": "mixamorig:Neck",
        "head": "mixamorig:Head",
        "shoulder_l": "mixamorig:LeftShoulder",
        "upper_arm_l": "mixamorig:LeftArm",
        "lower_arm_l": "mixamorig:LeftForeArm",
        "hand_l": "mixamorig:LeftHand",
        "shoulder_r": "mixamorig:RightShoulder",
        "upper_arm_r": "mixamorig:RightArm",
        "lower_arm_r": "mixamorig:RightForeArm",
        "hand_r": "mixamorig:RightHand",
        "thigh_l": "mixamorig:LeftUpLeg",
        "calf_l": "mixamorig:LeftLeg",
        "foot_l": "mixamorig:LeftFoot",
        "toe_l": "mixamorig:LeftToeBase",
        "thigh_r": "mixamorig:RightUpLeg",
        "calf_r": "mixamorig:RightLeg",
        "foot_r": "mixamorig:RightFoot",
        "toe_r": "mixamorig:RightToeBase",
    },
    "ue5_mannequin": {
        "root": "root",
        "hips": "pelvis",
        "spine": "spine_01",
        "spine1": "spine_02",
        "spine2": "spine_03",
        "neck": "neck_01",
        "head": "head",
        "shoulder_l": "clavicle_l",
        "upper_arm_l": "upperarm_l",
        "lower_arm_l": "lowerarm_l",
        "hand_l": "hand_l",
        "shoulder_r": "clavicle_r",
        "upper_arm_r": "upperarm_r",
        "lower_arm_r": "lowerarm_r",
        "hand_r": "hand_r",
        "thigh_l": "thigh_l",
        "calf_l": "calf_l",
        "foot_l": "foot_l",
        "toe_l": "ball_l",
        "thigh_r": "thigh_r",
        "calf_r": "calf_r",
        "foot_r": "foot_r",
        "toe_r": "ball_r",
    },
    "unity_humanoid": {
        "root": "Root",
        "hips": "Hips",
        "spine": "Spine",
        "spine1": "Chest",
        "spine2": "UpperChest",
        "neck": "Neck",
        "head": "Head",
        "shoulder_l": "LeftShoulder",
        "upper_arm_l": "LeftUpperArm",
        "lower_arm_l": "LeftLowerArm",
        "hand_l": "LeftHand",
        "shoulder_r": "RightShoulder",
        "upper_arm_r": "RightUpperArm",
        "lower_arm_r": "RightLowerArm",
        "hand_r": "RightHand",
        "thigh_l": "LeftUpperLeg",
        "calf_l": "LeftLowerLeg",
        "foot_l": "LeftFoot",
        "toe_l": "LeftToes",
        "thigh_r": "RightUpperLeg",
        "calf_r": "RightLowerLeg",
        "foot_r": "RightFoot",
        "toe_r": "RightToes",
    },
}


def parse_args():
    argv = sys.argv
    argv = argv[argv.index("--") + 1 :] if "--" in argv else []
    parser = argparse.ArgumentParser(description="Blender 5.x headless motion retarget & NLA packer")
    parser.add_argument("--config", required=True, help="Path to retarget config JSON")
    return parser.parse_args(argv)


def normalize_bone_key(name):
    cleaned = re.sub(r"^(mixamorig\d*[:_]?|armature\||bip0+\d+[_ ]|def-|org-|mch-|smplx?_|joint_|bone_)", "", name.strip().lower())
    cleaned = cleaned.replace(".", "_").replace("-", "_").replace(" ", "_")
    return re.sub(r"_+", "_", cleaned).strip("_")


def canonicalize_bone(name):
    raw = normalize_bone_key(name)
    compact = raw.replace("_", "")
    for canon, aliases in CANONICAL_SYNONYMS.items():
        for alias in aliases:
            a_norm = alias.lower()
            if raw == a_norm or compact == a_norm.replace("_", ""):
                return canon
    return None


def safe_assign_action(obj, action, slot=None):
    ad = obj.animation_data or obj.animation_data_create()
    ad.action = action
    if bpy.app.version >= (4, 4, 0) and action is not None:
        target_slot = slot
        if target_slot is None and action.slots:
            target_slot = anim_utils.action_get_first_suitable_slot(action, obj.id_type) or action.slots[0]
        if target_slot is not None and getattr(ad, "action_slot", None) != target_slot:
            ad.action_slot_handle = target_slot.handle
    return ad


def ensure_action_channelbag(action, obj):
    if bpy.app.version >= (4, 4, 0):
        slot = None
        for existing in action.slots:
            if existing.target_id_type == obj.id_type:
                slot = existing
                break
        if slot is None:
            slot = action.slots.new(id_type=obj.id_type, name=obj.name)
        cb = anim_utils.action_ensure_channelbag_for_slot(action, slot)
        return slot, cb.fcurves
    return None, action.fcurves


def get_action_fcurves(action, obj):
    if bpy.app.version >= (4, 4, 0):
        slot = None
        if obj.animation_data and obj.animation_data.action == action:
            slot = obj.animation_data.action_slot
        if slot is None and action.slots:
            slot = anim_utils.action_get_first_suitable_slot(action, obj.id_type) or action.slots[0]
        if slot is None:
            return []
        cb = anim_utils.action_get_channelbag_for_slot(action, slot)
        return list(cb.fcurves) if cb else []
    return list(action.fcurves)


def create_default_humanoid():
    """Creates a clean 22-bone humanoid armature + lightweight proxy mesh when no model is supplied."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    arm_data = bpy.data.armatures.new("MotionRig")
    arm_obj = bpy.data.objects.new("MotionRig", arm_data)
    bpy.context.scene.collection.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode="EDIT")

    specs = [
        ("Hips", (0, 0, 0.96), (0, 0, 1.08), None),
        ("Spine", (0, 0, 1.08), (0, 0, 1.24), "Hips"),
        ("Spine1", (0, 0, 1.24), (0, 0, 1.38), "Spine"),
        ("Spine2", (0, 0, 1.38), (0, 0, 1.50), "Spine1"),
        ("Neck", (0, 0, 1.50), (0, 0, 1.58), "Spine2"),
        ("Head", (0, 0, 1.58), (0, 0, 1.78), "Neck"),
        ("LeftShoulder", (0.04, 0, 1.44), (0.16, 0, 1.44), "Spine2"),
        ("LeftArm", (0.16, 0, 1.44), (0.44, 0, 1.42), "LeftShoulder"),
        ("LeftForeArm", (0.44, 0, 1.42), (0.70, 0, 1.40), "LeftArm"),
        ("LeftHand", (0.70, 0, 1.40), (0.80, 0, 1.40), "LeftForeArm"),
        ("RightShoulder", (-0.04, 0, 1.44), (-0.16, 0, 1.44), "Spine2"),
        ("RightArm", (-0.16, 0, 1.44), (-0.44, 0, 1.42), "RightShoulder"),
        ("RightForeArm", (-0.44, 0, 1.42), (-0.70, 0, 1.40), "RightArm"),
        ("RightHand", (-0.70, 0, 1.40), (-0.80, 0, 1.40), "RightForeArm"),
        ("LeftUpLeg", (0.10, 0, 0.94), (0.10, 0, 0.50), "Hips"),
        ("LeftLeg", (0.10, 0, 0.50), (0.10, 0, 0.08), "LeftUpLeg"),
        ("LeftFoot", (0.10, 0, 0.08), (0.10, -0.14, 0.02), "LeftLeg"),
        ("LeftToeBase", (0.10, -0.14, 0.02), (0.10, -0.22, 0.02), "LeftFoot"),
        ("RightUpLeg", (-0.10, 0, 0.94), (-0.10, 0, 0.50), "Hips"),
        ("RightLeg", (-0.10, 0, 0.50), (-0.10, 0, 0.08), "RightUpLeg"),
        ("RightFoot", (-0.10, 0, 0.08), (-0.10, -0.14, 0.02), "RightLeg"),
        ("RightToeBase", (-0.10, -0.14, 0.02), (-0.10, -0.22, 0.02), "RightFoot"),
    ]
    created = {}
    for name, head, tail, parent_name in specs:
        eb = arm_data.edit_bones.new(name)
        eb.head = Vector(head)
        eb.tail = Vector(tail)
        if parent_name:
            eb.parent = created[parent_name]
        created[name] = eb

    bpy.ops.object.mode_set(mode="OBJECT")
    return arm_obj


def load_character(char_path):
    if not char_path or not os.path.exists(char_path):
        return create_default_humanoid()
    ext = os.path.splitext(char_path)[1].lower()
    if ext == ".blend":
        bpy.ops.wm.open_mainfile(filepath=char_path)
    elif ext in (".glb", ".gltf"):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=char_path)
    elif ext == ".fbx":
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.fbx(filepath=char_path)
    else:
        raise ValueError(f"Unsupported character model format: {char_path}")

    armatures = [o for o in bpy.context.scene.objects if o.type == "ARMATURE"]
    if not armatures:
        raise RuntimeError(f"No armature found in character file: {char_path}")
    return max(armatures, key=lambda o: len(o.data.bones))


def import_motion_source(src_path):
    before = set(bpy.context.scene.objects)
    ext = os.path.splitext(src_path)[1].lower()
    if ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=src_path)
    elif ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=src_path)
    elif ext == ".bvh":
        bpy.ops.import_anim.bvh(filepath=src_path)
    else:
        raise ValueError(f"Unsupported motion clip format: {src_path}")
    added = [o for o in bpy.context.scene.objects if o not in before]
    src_arms = [o for o in added if o.type == "ARMATURE"]
    if not src_arms:
        return None, added
    return max(src_arms, key=lambda o: len(o.data.bones)), added


def build_bone_map(arm_obj):
    mapping = {}
    compacts = {b.name: normalize_bone_key(b.name).replace("_", "") for b in arm_obj.data.bones}
    is_smpl = any(c in ("lcollar", "leftcollar", "rcollar", "rightcollar") for c in compacts.values())
    if is_smpl:
        for b in arm_obj.data.bones:
            canon = SMPL_EXACT_MAP.get(compacts[b.name])
            if canon and canon not in mapping:
                mapping[canon] = b.name
        return mapping
    for b in arm_obj.data.bones:
        canon = canonicalize_bone(b.name)
        if canon and canon not in mapping:
            mapping[canon] = b.name
    return mapping


def find_finger_bones(arm_obj, side):
    """Return {(finger_name, phalanx_1_to_3): bone_name} for 'l' or 'r'."""
    out = {}
    want_left = side == "l"
    finger_tokens = {
        "thumb": ("thumb",),
        "index": ("index",),
        "middle": ("middle",),
        "ring": ("ring",),
        "pinky": ("pinky", "little"),
    }
    for b in arm_obj.data.bones:
        raw = normalize_bone_key(b.name)
        if any(skip in raw for skip in ("tip", "end", "metacarpal", "carpal", "ik", "twist", "toe")):
            continue
        is_l = raw.startswith(("left", "l_")) or raw.endswith("_l") or "_l_" in raw or "_left" in raw
        is_r = raw.startswith(("right", "r_")) or raw.endswith("_r") or "_r_" in raw or "_right" in raw
        if want_left and (not is_l or is_r):
            continue
        if (not want_left) and (not is_r or is_l):
            continue
        finger_hit = None
        for fname, toks in finger_tokens.items():
            if any(tok in raw for tok in toks):
                finger_hit = fname
                break
        if not finger_hit:
            continue
        m = re.search(r"0?([1-4])(?:\D*$)", raw)
        if not m:
            continue
        phalanx = int(m.group(1))
        if 1 <= phalanx <= 3 and (finger_hit, phalanx) not in out:
            out[(finger_hit, phalanx)] = b.name
    return out


def finger_curl_quat(arm_obj, bone_name, curl_rad, side, is_thumb=False):
    """Compute exact bone-local quaternion bending the anatomical finger direction toward the palm.

    Uses actual (child.head - bone.head) rather than assuming bone.y aligns with the finger,
    so glTF-imported VRM/Mixamo rigs with identity bone axes curl accurately instead of twisting.
    """
    bone = arm_obj.data.bones.get(bone_name)
    if bone is None or abs(curl_rad) < 1e-5:
        return Quaternion((1.0, 0.0, 0.0, 0.0))
    mat_w = (arm_obj.matrix_world @ bone.matrix_local).to_3x3()
    try:
        mat_inv = mat_w.inverted()
    except ValueError:
        return Quaternion((1.0, 0.0, 0.0, 0.0))
    head_w = arm_obj.matrix_world @ bone.head_local
    finger_dir = None
    if bone.children:
        ch_w = arm_obj.matrix_world @ bone.children[0].head_local
        diff = ch_w - head_w
        if diff.length > 1e-4:
            finger_dir = diff.normalized()
    if finger_dir is None and bone.parent is not None:
        p_w = arm_obj.matrix_world @ bone.parent.head_local
        diff = head_w - p_w
        if diff.length > 1e-4:
            finger_dir = diff.normalized()
    if finger_dir is None:
        diff = (arm_obj.matrix_world @ bone.tail_local) - head_w
        finger_dir = diff.normalized() if diff.length > 1e-4 else mat_w.col[1].normalized()

    # Desired palm-inward curl direction in T/A-pose (world Z-up, front -Y, left +X, right -X)
    inward_x = -0.35 if side == "l" else 0.35
    if is_thumb:
        target_dir = Vector((inward_x, 0.45, -0.82)).normalized()
    else:
        target_dir = Vector((inward_x * 0.25, -0.15, -0.98)).normalized()

    axis_w = finger_dir.cross(target_dir)
    if axis_w.length < 1e-4:
        axis_w = finger_dir.cross(Vector((0.0, -1.0, 0.0)))
    if axis_w.length < 1e-4:
        return Quaternion((1.0, 0.0, 0.0, 0.0))
    axis_w.normalize()
    axis_local = (mat_inv @ axis_w).normalized()
    return Quaternion(axis_local, float(curl_rad)).normalized()


def apply_grip_preset_to_quats(arm_obj, quats, n_frames, side, frame_grip_styles):
    """Append/override finger bone quaternions for per-frame grip styles."""
    if not any(g in GRIP_STYLE_PRESETS for g in frame_grip_styles):
        return 0
    fingers = find_finger_bones(arm_obj, side)
    if not fingers:
        return 0
    for (fname, phalanx), bname in fingers.items():
        seq = []
        is_thumb = fname == "thumb"
        for idx in range(n_frames):
            gname = frame_grip_styles[idx] if idx < len(frame_grip_styles) else ""
            preset = GRIP_STYLE_PRESETS.get(gname)
            if preset:
                curl = preset[fname][phalanx - 1]
                seq.append(finger_curl_quat(arm_obj, bname, curl, side, is_thumb=is_thumb))
            else:
                seq.append(Quaternion((1.0, 0.0, 0.0, 0.0)))
        quats[bname] = seq
    return len(fingers)


def clamp_wrist_and_transfer_twist(pose_eulers, side, weapon_aim_dir=None):
    """Clamp wrist pitch (±65°) and deviation (±25°); route excess twist to ForeArm."""
    hand_k = f"hand_{side}"
    fore_k = f"lower_arm_{side}"
    upper_k = f"upper_arm_{side}"
    hx, hy, hz = pose_eulers.get(hand_k, (0.0, 0.0, 0.0))
    fx, fy, fz = pose_eulers.get(fore_k, (0.0, 0.0, 0.0))
    ux, uy, uz = pose_eulers.get(upper_k, (0.0, 0.0, 0.0))

    if isinstance(weapon_aim_dir, (list, tuple)) and len(weapon_aim_dir) >= 3:
        av = Vector((float(weapon_aim_dir[0]), float(weapon_aim_dir[1]), float(weapon_aim_dir[2])))
        if av.length > 1e-4:
            av.normalize()
            # Map desired aim vector (Blender: -Y forward, +Z up) into mild distributed pitch/yaw biases
            aim_pitch = math.asin(max(-1.0, min(1.0, av.z))) * 0.65
            aim_yaw = math.atan2(av.x, max(0.2, -av.y)) * 0.45
            ux += aim_pitch * 0.35
            fx += aim_pitch * 0.40
            hx += aim_pitch * 0.25
            uy += aim_yaw * 0.35
            fy += aim_yaw * 0.45
            hz += aim_yaw * 0.20

    max_pitch = math.radians(65.0)
    max_yaw = math.radians(25.0)
    max_wrist_twist = math.radians(15.0)
    max_forearm_twist = math.radians(110.0)

    hx_c = max(-max_pitch, min(max_pitch, hx))
    hz_c = max(-max_yaw, min(max_yaw, hz))
    hy_c = max(-max_wrist_twist, min(max_wrist_twist, hy))
    excess_twist = hy - hy_c
    fy_c = max(-max_forearm_twist, min(max_forearm_twist, fy + excess_twist))

    pose_eulers[upper_k] = (ux, uy, uz)
    pose_eulers[fore_k] = (fx, fy_c, fz)
    pose_eulers[hand_k] = (hx_c, hy_c, hz_c)
    return abs(excess_twist) > 1e-4 or hx_c != hx or hz_c != hz


def resolve_socket_events(weapon_cfg, parsed_kfs, clip, dur):
    """Build normalized discrete weaponSocket timeline events [{t, timeSec, socket}]."""
    raw_events = []
    if isinstance(clip.get("socketEvents"), list):
        raw_events.extend(clip["socketEvents"])
    elif isinstance(weapon_cfg.get("socketEvents"), list):
        raw_events.extend(weapon_cfg["socketEvents"])
    if parsed_kfs:
        for kf in parsed_kfs:
            sock = str(kf.get("weaponSocket") or "").strip().lower()
            if sock in WEAPON_SOCKET_CANON:
                raw_events.append({"t": kf["t"], "socket": sock})
    default_sock = str(clip.get("weaponSocket") or weapon_cfg.get("gripSocket") or "right_hand").strip().lower()
    if default_sock not in WEAPON_SOCKET_CANON:
        # Map humanoid bone names like RightHand -> right_hand
        if "left" in default_sock and "hand" in default_sock:
            default_sock = "left_hand"
        elif "back" in default_sock or "spine" in default_sock:
            default_sock = "back_sheath"
        elif "hip" in default_sock or "pelvis" in default_sock:
            default_sock = "hip_sheath"
        elif default_sock == "free":
            default_sock = "free"
        else:
            default_sock = "right_hand"
    norm = []
    for ev in raw_events:
        if not isinstance(ev, dict):
            continue
        sock = str(ev.get("socket") or "").strip().lower()
        if sock not in WEAPON_SOCKET_CANON:
            continue
        if ev.get("t") is not None:
            t_val = max(0.0, min(1.0, float(ev["t"])))
        elif ev.get("timeSec") is not None:
            t_val = max(0.0, min(1.0, float(ev["timeSec"]) / max(0.1, dur)))
        else:
            t_val = 0.0
        norm.append({"t": round(t_val, 4), "timeSec": round(t_val * dur, 3), "socket": sock})
    norm.sort(key=lambda e: e["t"])
    if not norm or norm[0]["t"] > 0.001:
        norm.insert(0, {"t": 0.0, "timeSec": 0.0, "socket": default_sock})
    dedup = []
    for ev in norm:
        if not dedup or dedup[-1]["socket"] != ev["socket"]:
            dedup.append(ev)
    return dedup, default_sock


def socket_at_t(events, t_val, default_sock="right_hand"):
    active = default_sock
    for ev in events:
        if ev["t"] <= t_val + 1e-5:
            active = ev["socket"]
        else:
            break
    return active


def solve_offhand_ik_pass(arm_obj, bmap, n_frames, locs, quats, weapon_glb, weapon_cfg, grip_style, socket_events, primary_sock, anatomy=None):
    """Run a temporary 2-bone IK pass locking offhand to the weapon's `grip_offhand` socket, then clean up."""
    if primary_sock not in ("right_hand", "left_hand"):
        return False
    primary_canon = "hand_r" if primary_sock == "right_hand" else "hand_l"
    off_side = "l" if primary_sock == "right_hand" else "r"
    prim_bn = bmap.get(primary_canon)
    off_upper_bn = bmap.get(f"upper_arm_{off_side}")
    off_fore_bn = bmap.get(f"lower_arm_{off_side}")
    if not (prim_bn and off_upper_bn and off_fore_bn):
        return False

    tmp_objs = []
    tmp_meshes = []
    mount = bpy.data.objects.new("_TmpWeaponMount", None)
    offset = bpy.data.objects.new("_TmpWeaponOffset", None)
    bpy.context.scene.collection.objects.link(mount)
    bpy.context.scene.collection.objects.link(offset)
    tmp_objs.extend([mount, offset])

    ct = mount.constraints.new("COPY_TRANSFORMS")
    ct.target = arm_obj
    ct.subtarget = prim_bn
    ct.head_tail = 0.0

    offset.parent = mount
    raw_euler = weapon_cfg.get("gripOffsetEulerDeg")
    if isinstance(raw_euler, (list, tuple)) and len(raw_euler) >= 3:
        offset.rotation_euler = Euler((math.radians(float(raw_euler[0])), math.radians(float(raw_euler[1])), math.radians(float(raw_euler[2]))), "XYZ")
    else:
        offset.rotation_euler = Euler((math.radians(90.0), 0.0, 0.0), "XYZ")

    offhand_target = None
    if weapon_glb and os.path.exists(weapon_glb):
        before = set(bpy.context.scene.objects)
        try:
            ext = os.path.splitext(weapon_glb)[1].lower()
            if ext in (".glb", ".gltf"):
                bpy.ops.import_scene.gltf(filepath=weapon_glb)
            elif ext == ".fbx":
                bpy.ops.import_scene.fbx(filepath=weapon_glb)
        except Exception:
            pass
        added = [o for o in bpy.context.scene.objects if o not in before]
        for o in added:
            tmp_objs.append(o)
            if o.type == "MESH" and o.data:
                tmp_meshes.append(o.data)
            if o.parent is None:
                o.parent = offset
            if o.name.strip().lower() == "grip_offhand":
                offhand_target = o

    if offhand_target is None:
        arm_scale = max(0.25, min(2.0, float((anatomy or {}).get("armLen") or 0.56) / 0.56))
        default_off_z = (-0.44 if grip_style == "polearm_wide" else -0.16) * arm_scale
        offhand_target = bpy.data.objects.new("_TmpGripOffhand", None)
        offhand_target.location = Vector((0.0, 0.0, default_off_z))
        offhand_target.parent = offset
        bpy.context.scene.collection.objects.link(offhand_target)
        tmp_objs.append(offhand_target)

    off_upper_pb = arm_obj.pose.bones[off_upper_bn]
    off_fore_pb = arm_obj.pose.bones[off_fore_bn]
    off_upper_pb.rotation_mode = "QUATERNION"
    off_fore_pb.rotation_mode = "QUATERNION"
    ik = off_fore_pb.constraints.new("IK")
    ik.target = offhand_target
    ik.chain_count = 2
    ik.use_tail = True
    ik.use_rotation = False
    ik.influence = 1.0

    quats.setdefault(off_upper_bn, [Quaternion((1.0, 0.0, 0.0, 0.0)) for _ in range(n_frames)])
    quats.setdefault(off_fore_bn, [Quaternion((1.0, 0.0, 0.0, 0.0)) for _ in range(n_frames)])

    raw_flags = [1.0 if socket_at_t(socket_events, i / float(max(1, n_frames - 1)), primary_sock) == primary_sock else 0.0 for i in range(n_frames)]
    # Smooth IK engage/release over +/-2 frames to avoid single-frame angular spikes on sheath/unsheath
    smooth_flags = []
    for i in range(n_frames):
        lo, hi = max(0, i - 2), min(n_frames - 1, i + 2)
        smooth_flags.append(sum(raw_flags[lo : hi + 1]) / float(hi - lo + 1))

    off_arm_reach = 0.0
    if off_upper_bn in arm_obj.data.bones and off_fore_bn in arm_obj.data.bones:
        mw_r = arm_obj.matrix_world
        u_b = arm_obj.data.bones[off_upper_bn]
        f_b = arm_obj.data.bones[off_fore_bn]
        off_arm_reach = ((mw_r @ f_b.head_local) - (mw_r @ u_b.head_local)).length + ((mw_r @ f_b.tail_local) - (mw_r @ f_b.head_local)).length
    is_chibi_body = str((anatomy or {}).get("bodyType") or "adult") == "chibi"

    try:
        for idx in range(n_frames):
            w_ik = smooth_flags[idx]
            ik.influence = 0.0
            for pb in arm_obj.pose.bones:
                pb.location = (0.0, 0.0, 0.0)
                pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
            for bn, seq in locs.items():
                if bn in arm_obj.pose.bones and idx < len(seq):
                    arm_obj.pose.bones[bn].location = seq[idx].copy()
            for bn, seq in quats.items():
                if bn in arm_obj.pose.bones and idx < len(seq):
                    arm_obj.pose.bones[bn].rotation_quaternion = seq[idx].copy()
            bpy.context.view_layer.update()
            if w_ik > 1e-3 and is_chibi_body and off_arm_reach > 0.05:
                sh_w = arm_obj.matrix_world @ off_upper_pb.head
                tgt_w = offhand_target.matrix_world.translation
                reach_ratio = (tgt_w - sh_w).length / off_arm_reach
                if reach_ratio > 1.25:
                    w_ik = 0.0
                elif reach_ratio > 1.02:
                    w_ik *= max(0.0, 1.0 - (reach_ratio - 1.02) / 0.23)
            if w_ik > 1e-3:
                ik.influence = w_ik
                bpy.context.view_layer.update()
                u_local = arm_obj.convert_space(pose_bone=off_upper_pb, matrix=off_upper_pb.matrix, from_space="POSE", to_space="LOCAL")
                f_local = arm_obj.convert_space(pose_bone=off_fore_pb, matrix=off_fore_pb.matrix, from_space="POSE", to_space="LOCAL")
                quats[off_upper_bn][idx] = u_local.to_quaternion().normalized()
                quats[off_fore_bn][idx] = f_local.to_quaternion().normalized()
    finally:
        off_fore_pb.constraints.remove(ik)
        for o in tmp_objs:
            if o.name in bpy.data.objects:
                bpy.data.objects.remove(o, do_unlink=True)
        for m in tmp_meshes:
            if m.users == 0 and m.name in bpy.data.meshes:
                bpy.data.meshes.remove(m)
        for pb in arm_obj.pose.bones:
            pb.location = (0.0, 0.0, 0.0)
            pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        bpy.context.view_layer.update()
    return True


def ensure_root_bone_if_needed(arm_obj, need_root):
    if not need_root:
        return None
    bmap = build_bone_map(arm_obj)
    if "root" in bmap:
        return bmap["root"]
    hips_name = bmap.get("hips")
    if not hips_name:
        return None
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode="EDIT")
    root_eb = arm_obj.data.edit_bones.new("root")
    root_eb.head = Vector((0.0, 0.0, 0.0))
    root_eb.tail = Vector((0.0, 0.2, 0.0))
    hips_eb = arm_obj.data.edit_bones.get(hips_name)
    if hips_eb and hips_eb.parent is None:
        hips_eb.parent = root_eb
    bpy.ops.object.mode_set(mode="OBJECT")
    return "root"


def rename_skeleton_to_standard(arm_obj, target_skeleton, custom_map=None):
    if target_skeleton in ("", "auto"):
        return {}
    desired = custom_map if target_skeleton == "custom_map" and isinstance(custom_map, dict) else SKELETON_STANDARDS.get(target_skeleton)
    if not desired:
        return {}

    renamed = {}
    current_map = build_bone_map(arm_obj)
    meshes = [
        o for o in bpy.context.scene.objects
        if o.type == "MESH" and (o.parent == arm_obj or any(m.type == "ARMATURE" and m.object == arm_obj for m in o.modifiers))
    ]
    for canon, old_name in current_map.items():
        new_name = desired.get(canon)
        if not new_name or new_name == old_name:
            continue
        if new_name in arm_obj.data.bones:
            continue
        arm_obj.data.bones[old_name].name = new_name
        for mesh_obj in meshes:
            vg = mesh_obj.vertex_groups.get(old_name)
            if vg:
                vg.name = new_name
        renamed[old_name] = new_name
    return renamed


def write_samples_to_action(arm_obj, action_name, frames, bone_loc_samples, bone_quat_samples):
    action = bpy.data.actions.new(name=action_name)
    action.use_fake_user = True
    slot, fcurves = ensure_action_channelbag(action, arm_obj)

    for bname, loc_list in bone_loc_samples.items():
        dp = f'pose.bones["{bname}"].location'
        for axis in range(3):
            fc = fcurves.ensure(dp, index=axis)
            for idx, frame in enumerate(frames):
                fc.keyframe_points.insert(float(frame), float(loc_list[idx][axis]), options={"FAST"})
            fc.update()

    for bname, quat_list in bone_quat_samples.items():
        dp = f'pose.bones["{bname}"].rotation_quaternion'
        # Enforce quaternion hemisphere continuity to prevent 360-degree flips
        fixed = []
        for q in quat_list:
            q_copy = q.copy().normalized()
            if fixed and fixed[-1].dot(q_copy) < 0.0:
                q_copy.negate()
            fixed.append(q_copy)
        for axis in range(4):
            fc = fcurves.ensure(dp, index=axis)
            for idx, frame in enumerate(frames):
                fc.keyframe_points.insert(float(frame), float(fixed[idx][axis]), options={"FAST"})
            fc.update()

    return action, slot


def smooth_and_loop_samples(bone_loc_samples, bone_quat_samples, smooth_win, is_loop, loop_blend):
    half = max(0, int(smooth_win) // 2)
    if half > 0:
        for bname, locs in bone_loc_samples.items():
            n = len(locs)
            if n < 3:
                continue
            out = []
            for i in range(n):
                lo, hi = max(0, i - half), min(n - 1, i + half)
                acc = Vector((0.0, 0.0, 0.0))
                for j in range(lo, hi + 1):
                    acc += locs[j]
                out.append(acc / (hi - lo + 1))
            bone_loc_samples[bname] = out

        for bname, quats in bone_quat_samples.items():
            n = len(quats)
            if n < 3:
                continue
            out = []
            for i in range(n):
                lo, hi = max(0, i - half), min(n - 1, i + half)
                ref = quats[i]
                acc = Quaternion((0.0, 0.0, 0.0, 0.0))
                for j in range(lo, hi + 1):
                    qj = quats[j].copy()
                    if ref.dot(qj) < 0.0:
                        qj.negate()
                    acc.w += qj.w
                    acc.x += qj.x
                    acc.y += qj.y
                    acc.z += qj.z
                acc.normalize()
                out.append(acc)
            bone_quat_samples[bname] = out

    if is_loop and loop_blend > 1:
        for bname, locs in bone_loc_samples.items():
            n = len(locs)
            blend = min(int(loop_blend), max(1, n // 3))
            if n <= blend:
                continue
            delta = locs[0] - locs[-1]
            for k in range(blend):
                t = float(k + 1) / float(blend)
                locs[n - blend + k] = locs[n - blend + k] + delta * t

        for bname, quats in bone_quat_samples.items():
            n = len(quats)
            blend = min(int(loop_blend), max(1, n // 3))
            if n <= blend:
                continue
            q_first = quats[0].copy()
            for k in range(blend):
                idx = n - blend + k
                t = float(k + 1) / float(blend)
                q_cur = quats[idx].copy()
                q_target = q_first.copy()
                if q_cur.dot(q_target) < 0.0:
                    q_target.negate()
                quats[idx] = q_cur.slerp(q_target, t)


def apply_root_motion_policy(arm_obj, bmap, bone_loc_samples, root_mode):
    hips_name = bmap.get("hips")
    root_name = bmap.get("root")
    if not hips_name or hips_name not in bone_loc_samples:
        return
    hips_locs = bone_loc_samples[hips_name]
    if not hips_locs:
        return
    hips_bone = arm_obj.data.bones.get(hips_name)
    if hips_bone is None:
        return
    mat_w = (arm_obj.matrix_world @ hips_bone.matrix_local).to_3x3()
    try:
        mat_inv = mat_w.inverted()
    except ValueError:
        return
    world_locs = [mat_w @ loc for loc in hips_locs]
    start_wx, start_wy = world_locs[0].x, world_locs[0].y
    if root_mode == "in_place":
        for idx, w in enumerate(world_locs):
            hips_locs[idx] = mat_inv @ Vector((start_wx, start_wy, w.z))
    elif root_mode == "root_motion" and root_name:
        root_bone = arm_obj.data.bones.get(root_name)
        r_inv = (arm_obj.matrix_world @ root_bone.matrix_local).to_3x3().inverted() if root_bone else mat_inv
        root_locs = []
        for idx, w in enumerate(world_locs):
            dx = w.x - start_wx
            dy = w.y - start_wy
            root_locs.append(r_inv @ Vector((dx, dy, 0.0)))
            hips_locs[idx] = mat_inv @ Vector((start_wx, start_wy, w.z))
        bone_loc_samples[root_name] = root_locs


def world_delta_to_bone_local(arm_obj, bone_name, delta_world):
    """Convert a World-space translation vector into pose_bone.location local space."""
    bone = arm_obj.data.bones.get(bone_name)
    if bone is None:
        return Vector(delta_world)
    mat_w = (arm_obj.matrix_world @ bone.matrix_local).to_3x3()
    try:
        return mat_w.inverted() @ Vector(delta_world)
    except ValueError:
        return Vector(delta_world)


def synthesize_procedural_clip(arm_obj, clip, fps, tuning, weapon_glb="", weapon_cfg=None, anatomy=None):
    weapon_cfg = weapon_cfg if isinstance(weapon_cfg, dict) else {}
    bmap = build_bone_map(arm_obj)
    if anatomy is None:
        anatomy = measure_character_anatomy(arm_obj, bmap, clip.get("bodyProportion") or tuning.get("bodyProportion") or "auto")
    height_scale = float(anatomy.get("heightScale") or 1.0)
    leg_scale = float(anatomy.get("legScale") or height_scale)
    dur = float(clip.get("durationSec") or 2.0)
    n_frames = max(12, int(round(dur * fps)))
    frames = list(range(1, n_frames + 1))
    cat = str(clip.get("category") or "idle").lower()
    cid = str(clip.get("id") or "").lower()
    pose_mode = str(clip.get("poseMode") or tuning.get("poseMode") or "grounded").lower()
    lev_h = float(clip.get("levitationHeightM") if clip.get("levitationHeightM") is not None else (tuning.get("levitationHeightM") or 0.0))
    is_aerial = (
        pose_mode == "aerial"
        or cat in ("aerial", "levitation", "takeoff", "land")
        or any(k in cid for k in ("aerial", "levitat", "w_pose", "hover", "takeoff", "land", "tornado"))
    )
    if is_aerial and lev_h <= 0.0:
        lev_h = round(1.35 * height_scale, 3)
    is_loop = bool(clip.get("loop", cat in ("idle", "locomotion", "walk", "run", "levitation")))
    root_mode = str(clip.get("rootMotion") or "in_place").lower()

    for pb in arm_obj.pose.bones:
        pb.rotation_mode = "QUATERNION"

    locs = {}
    quats = {}
    hips_name = bmap.get("hips")
    if hips_name:
        locs[hips_name] = []

    tracked_canons = [
        "hips", "spine", "spine1", "spine2", "head",
        "shoulder_l", "upper_arm_l", "lower_arm_l", "hand_l",
        "shoulder_r", "upper_arm_r", "lower_arm_r", "hand_r",
        "thigh_l", "calf_l", "foot_l", "thigh_r", "calf_r", "foot_r",
    ]
    for c in tracked_canons:
        bn = bmap.get(c)
        if bn:
            quats[bn] = []

    def lerp_pose(a, b, u):
        keys = set(a.keys()) | set(b.keys())
        out = {}
        for k in keys:
            va = a.get(k, (0.0, 0.0, 0.0))
            vb = b.get(k, (0.0, 0.0, 0.0))
            out[k] = (va[0] + (vb[0] - va[0]) * u, va[1] + (vb[1] - va[1]) * u, va[2] + (vb[2] - va[2]) * u)
        return out

    w_pose_base = {
        "hips": (-0.04, 0.0, 0.0),
        "spine": (-0.08, 0.0, 0.0),
        "spine1": (-0.07, 0.0, 0.0),
        "spine2": (-0.06, 0.0, 0.0),
        "head": (-0.12, 0.0, 0.0),
        "shoulder_l": (0.0, 0.0, -0.08),
        "upper_arm_l": (0.08, -0.18, -0.96),
        "lower_arm_l": (-0.16, 0.14, 1.92),
        "hand_l": (0.0, -0.15, 0.10),
        "shoulder_r": (0.0, 0.0, 0.08),
        "upper_arm_r": (0.08, 0.18, 0.96),
        "lower_arm_r": (-0.16, -0.14, -1.92),
        "hand_r": (0.0, 0.15, -0.10),
        # Left leg straight down with toe pointed; right leg raised with ~90deg knee bend & knee nudged forward
        "thigh_l": (0.05, 0.0, 0.03),
        "calf_l": (-0.05, 0.0, 0.0),
        "foot_l": (0.42, 0.0, 0.0),
        "thigh_r": (-1.28, 0.0, -0.04),
        "calf_r": (1.57, 0.0, 0.0),
        "foot_r": (0.30, 0.0, 0.0),
    }
    ground_crouch = {
        "spine": (0.20, 0.0, 0.0),
        "spine1": (0.12, 0.0, 0.0),
        "head": (-0.10, 0.0, 0.0),
        "upper_arm_l": (0.28, -0.10, -0.32),
        "lower_arm_l": (0.45, 0.0, 0.18),
        "upper_arm_r": (0.28, 0.10, 0.32),
        "lower_arm_r": (0.45, 0.0, -0.18),
        "thigh_l": (-0.42, 0.0, 0.05),
        "calf_l": (0.72, 0.0, 0.0),
        "foot_l": (-0.28, 0.0, 0.0),
        "thigh_r": (-0.48, 0.0, -0.05),
        "calf_r": (0.78, 0.0, 0.0),
        "foot_r": (-0.28, 0.0, 0.0),
    }
    ground_stand = {
        "spine": (0.04, 0.0, 0.0),
        "upper_arm_l": (0.10, 0.0, -0.22),
        "lower_arm_l": (0.24, 0.0, 0.0),
        "upper_arm_r": (0.10, 0.0, 0.22),
        "lower_arm_r": (0.24, 0.0, 0.0),
        "thigh_l": (0.05, 0.0, 0.03),
        "calf_l": (-0.08, 0.0, 0.0),
        "thigh_r": (-0.05, 0.0, -0.03),
        "calf_r": (-0.08, 0.0, 0.0),
    }

    def _resolve_kf_bones(raw_bones):
        out_b = {}
        if not isinstance(raw_bones, dict):
            return out_b
        for k, v in raw_bones.items():
            if not isinstance(v, (list, tuple)) or len(v) < 3:
                continue
            c = canonicalize_bone(k) or str(k).strip().lower()
            out_b[c] = (math.radians(float(v[0])), math.radians(float(v[1])), math.radians(float(v[2])))
        return out_b

    raw_kfs = clip.get("poseKeyframes") or tuning.get("poseKeyframes") or []
    parsed_kfs = []
    if isinstance(raw_kfs, list) and len(raw_kfs) >= 2:
        for kf in raw_kfs:
            if not isinstance(kf, dict):
                continue
            if kf.get("t") is not None:
                kt = max(0.0, min(1.0, float(kf["t"])))
            elif kf.get("timeSec") is not None:
                kt = max(0.0, min(1.0, float(kf["timeSec"]) / max(0.1, dur)))
            else:
                kt = 0.0
            hw = kf.get("hipsOffsetWorld") or [0.0, 0.0, lev_h if is_aerial else 0.0]
            if not isinstance(hw, (list, tuple)) or len(hw) < 3:
                hw = [0.0, 0.0, lev_h if is_aerial else 0.0]
            parsed_kfs.append({
                "t": kt,
                "hips": (float(hw[0]), float(hw[1]), float(hw[2])),
                "bones": _resolve_kf_bones(kf.get("bonesDeg") or kf.get("bones") or {}),
                "wind": float(kf.get("windStrength") if kf.get("windStrength") is not None else (1.0 if is_aerial else 0.55)),
                "gripStyle": str(kf.get("gripStyle") or "").strip().lower(),
                "offhandGripStyle": str(kf.get("offhandGripStyle") or "").strip().lower(),
                "weaponSocket": str(kf.get("weaponSocket") or "").strip().lower(),
                "weaponAimDir": kf.get("weaponAimDir"),
            })
        parsed_kfs.sort(key=lambda x: x["t"])

    default_grip = str(clip.get("gripStyle") or weapon_cfg.get("gripStyle") or ("standard_fist" if (weapon_glb or weapon_cfg.get("enabled")) else "")).strip().lower()
    default_off_grip = str(clip.get("offhandGripStyle") or weapon_cfg.get("offhandGripStyle") or (default_grip if default_grip in ("two_hand_sword", "polearm_wide") else "")).strip().lower()
    default_aim_dir = clip.get("weaponAimDir") if clip.get("weaponAimDir") is not None else weapon_cfg.get("weaponAimDir")
    socket_events, primary_sock = resolve_socket_events(weapon_cfg, parsed_kfs, clip, dur)
    primary_side = "l" if primary_sock == "left_hand" else "r"
    off_side = "r" if primary_side == "l" else "l"
    weapon_active = bool(weapon_glb) or bool(weapon_cfg.get("enabled")) or bool(default_grip in GRIP_STYLE_PRESETS) or any(kf.get("gripStyle") in GRIP_STYLE_PRESETS for kf in parsed_kfs)
    clamp_enabled = weapon_active or bool(tuning.get("ergonomicWristClamp"))
    frame_prim_grips = []
    frame_off_grips = []
    wrist_clamped_frames = 0

    is_skill_channel = (
        not is_aerial
        and not parsed_kfs
        and (
            cat in ("skill", "cast", "summon", "awakening", "channel", "custom", "buff", "ultimate")
            or any(k in cid for k in ("summon", "receive", "absorb", "awaken", "cast", "channel", "skill", "dragon", "burst", "power", "surge", "full"))
        )
    )
    wind_env_per_frame = []

    for idx, _frame in enumerate(frames):
        phase = (2.0 * math.pi * idx) / max(1, n_frames - 1)
        t = idx / max(1, n_frames - 1)
        frame_wind = 1.0 if is_aerial else 0.0
        frame_grip = default_grip
        frame_off_grip = default_off_grip
        frame_aim = default_aim_dir
        if parsed_kfs:
            # Universal JSON bone-keyframe timeline compiler (smoothstep interpolation across arbitrary beats!)
            k0 = parsed_kfs[0]
            k1 = parsed_kfs[-1]
            for ki in range(len(parsed_kfs) - 1):
                if parsed_kfs[ki]["t"] <= t <= parsed_kfs[ki + 1]["t"]:
                    k0, k1 = parsed_kfs[ki], parsed_kfs[ki + 1]
                    break
                elif t < parsed_kfs[0]["t"]:
                    k0 = k1 = parsed_kfs[0]
                    break
            span = max(1e-5, k1["t"] - k0["t"])
            u_raw = max(0.0, min(1.0, (t - k0["t"]) / span)) if k1 is not k0 else 0.0
            u = u_raw * u_raw * (3.0 - 2.0 * u_raw)
            hx = k0["hips"][0] + (k1["hips"][0] - k0["hips"][0]) * u
            hy = k0["hips"][1] + (k1["hips"][1] - k0["hips"][1]) * u
            hz = k0["hips"][2] + (k1["hips"][2] - k0["hips"][2]) * u
            if hips_name:
                locs[hips_name].append(world_delta_to_bone_local(arm_obj, hips_name, (hx, hy, hz)))
            pose_eulers = lerp_pose(k0["bones"], k1["bones"], u)
            frame_wind = k0["wind"] + (k1["wind"] - k0["wind"]) * u
            frame_grip = k0["gripStyle"] if (u < 0.5 and k0["gripStyle"]) else (k1["gripStyle"] or k0["gripStyle"] or default_grip)
            frame_off_grip = k0["offhandGripStyle"] if (u < 0.5 and k0["offhandGripStyle"]) else (k1["offhandGripStyle"] or k0["offhandGripStyle"] or default_off_grip)
            frame_aim = k0["weaponAimDir"] if (u < 0.5 and k0["weaponAimDir"] is not None) else (k1["weaponAimDir"] if k1["weaponAimDir"] is not None else default_aim_dir)
        elif is_aerial and ("takeoff" in cid or "ascend" in cid or cat == "takeoff"):
            crouch_d = 0.16 * leg_scale
            if t < 0.28:
                u = t / 0.28
                z = -crouch_d * math.sin(u * math.pi * 0.5)
                pose_eulers = lerp_pose(ground_stand, ground_crouch, u)
            else:
                u = (t - 0.28) / 0.72
                ease = 1.0 - (1.0 - u) ** 3
                z = -crouch_d * (1.0 - ease) + lev_h * ease
                pose_eulers = lerp_pose(ground_crouch, w_pose_base, ease)
            if hips_name:
                locs[hips_name].append(world_delta_to_bone_local(arm_obj, hips_name, (0.0, 0.0, z)))
        elif is_aerial and ("land" in cid or "recover" in cid or cat == "land"):
            land_d = 0.14 * leg_scale
            if t < 0.58:
                u = t / 0.58
                ease = u * u
                z = lev_h * (1.0 - ease) - land_d * ease
                pose_eulers = lerp_pose(w_pose_base, ground_crouch, ease)
            else:
                u = (t - 0.58) / 0.42
                ease = 1.0 - (1.0 - u) ** 2
                z = -land_d * (1.0 - ease)
                pose_eulers = lerp_pose(ground_crouch, ground_stand, ease)
            if hips_name:
                locs[hips_name].append(world_delta_to_bone_local(arm_obj, hips_name, (0.0, 0.0, z)))
        elif is_aerial:
            # Sustained aerial W-shape storm channeling loop
            hover = math.sin(phase)
            pulse = math.cos(phase * 2.0)
            if hips_name:
                locs[hips_name].append(world_delta_to_bone_local(
                    arm_obj, hips_name, (0.015 * height_scale * math.sin(phase), 0.01 * height_scale * math.cos(phase), lev_h + 0.06 * height_scale * hover)
                ))
            pose_eulers = dict(w_pose_base)
            pose_eulers["spine"] = (-0.08 - 0.03 * hover, 0.0, 0.03 * math.sin(phase))
            pose_eulers["spine2"] = (-0.06 - 0.025 * pulse, 0.0, -0.02 * math.sin(phase))
            pose_eulers["head"] = (-0.12 - 0.03 * hover, 0.0, 0.02 * math.cos(phase))
            pose_eulers["upper_arm_l"] = (0.08 + 0.04 * hover, -0.18 - 0.04 * hover, -0.96 - 0.04 * pulse)
            pose_eulers["lower_arm_l"] = (-0.16 - 0.04 * hover, 0.14, 1.92 + 0.05 * hover)
            pose_eulers["upper_arm_r"] = (0.08 + 0.04 * hover, 0.18 + 0.04 * hover, 0.96 + 0.04 * pulse)
            pose_eulers["lower_arm_r"] = (-0.16 - 0.04 * hover, -0.14, -1.92 - 0.05 * hover)
            pose_eulers["thigh_l"] = (0.05 + 0.03 * hover, 0.0, 0.03)
            pose_eulers["thigh_r"] = (-1.28 - 0.04 * hover, 0.0, -0.04)
            pose_eulers["calf_r"] = (1.57 + 0.03 * hover, 0.0, 0.0)
        elif cat in ("locomotion", "walk", "run"):
            amp = 0.65 if "run" in str(clip.get("id", "")).lower() or cat == "run" else 0.40
            bob = abs(math.sin(phase)) * (0.06 if amp > 0.5 else 0.03)
            if hips_name:
                fwd = (idx / max(1, n_frames - 1)) * (2.0 if root_mode == "root_motion" else 0.0)
                locs[hips_name].append(Vector((0.0, -fwd, bob)))
            pose_eulers = {
                "hips": (0.05, 0.0, 0.08 * math.sin(phase)),
                "spine": (0.08, 0.0, -0.10 * math.sin(phase)),
                "spine1": (0.04, 0.0, -0.08 * math.sin(phase)),
                "thigh_l": (amp * math.sin(phase), 0.0, 0.0),
                "calf_l": (-max(0.0, math.sin(phase - 0.8)) * (amp * 1.4), 0.0, 0.0),
                "foot_l": (0.15 * math.cos(phase), 0.0, 0.0),
                "thigh_r": (-amp * math.sin(phase), 0.0, 0.0),
                "calf_r": (-max(0.0, -math.sin(phase - 0.8)) * (amp * 1.4), 0.0, 0.0),
                "foot_r": (-0.15 * math.cos(phase), 0.0, 0.0),
                "upper_arm_l": (-amp * 0.8 * math.sin(phase), 0.0, -0.25),
                "lower_arm_l": (0.35 + 0.25 * max(0.0, -math.sin(phase)), 0.0, 0.0),
                "upper_arm_r": (amp * 0.8 * math.sin(phase), 0.0, 0.25),
                "lower_arm_r": (0.35 + 0.25 * max(0.0, math.sin(phase)), 0.0, 0.0),
            }
        elif cat in ("attack", "combo", "dodge"):
            t = idx / max(1, n_frames - 1)
            # Anticipation (0..0.28) -> Strike (0.28..0.55) -> Follow-through/Recover (0.55..1.0)
            if t < 0.28:
                u = t / 0.28
                twist = -0.55 * math.sin(u * math.pi * 0.5)
                arm_swing = -0.8 * u
                lunge = -0.05 * u
            elif t < 0.55:
                u = (t - 0.28) / 0.27
                twist = -0.55 + 1.35 * math.sin(u * math.pi * 0.5)
                arm_swing = -0.8 + 2.0 * u
                lunge = -0.05 + (0.65 if root_mode == "root_motion" else 0.12) * u
            else:
                u = (t - 0.55) / 0.45
                twist = 0.80 * (1.0 - u)
                arm_swing = 1.2 * (1.0 - u)
                lunge = (0.60 if root_mode == "root_motion" else 0.07) * (1.0 - 0.3 * u)
            if hips_name:
                locs[hips_name].append(Vector((0.0, -lunge, -0.08 * math.sin(t * math.pi))))
            pose_eulers = {
                "hips": (0.10, 0.0, twist * 0.5),
                "spine": (0.12, 0.0, twist * 0.6),
                "spine1": (0.08, 0.0, twist * 0.5),
                "upper_arm_r": (arm_swing, 0.25, 0.45),
                "lower_arm_r": (0.35, 0.0, 0.0),
                "upper_arm_l": (-0.35 * arm_swing, -0.15, -0.35),
                "thigh_l": (0.35 * math.sin(t * math.pi), 0.0, 0.0),
                "calf_l": (-0.45 * math.sin(t * math.pi), 0.0, 0.0),
                "thigh_r": (-0.25 * math.sin(t * math.pi), 0.0, 0.0),
            }
        elif is_skill_channel:
            # Generic grounded 3-phase skill/awakening/channeling choreography (stance -> upward open receive -> surge -> recover)
            stance_open = {
                "hips": (0.04, 0.0, 0.0),
                "spine": (0.06, 0.0, 0.0),
                "spine1": (-0.02, 0.0, 0.0),
                "spine2": (-0.04, 0.0, 0.0),
                "head": (-0.06, 0.0, 0.0),
                "upper_arm_l": (0.14, -0.10, -0.68),
                "lower_arm_l": (0.18, 0.12, 0.42),
                "upper_arm_r": (0.14, 0.10, 0.68),
                "lower_arm_r": (0.18, -0.12, -0.42),
                "thigh_l": (-0.18, 0.0, 0.08),
                "calf_l": (0.32, 0.0, 0.0),
                "foot_l": (-0.14, 0.0, 0.0),
                "thigh_r": (-0.18, 0.0, -0.08),
                "calf_r": (0.32, 0.0, 0.0),
                "foot_r": (-0.14, 0.0, 0.0),
            }
            receive_up = {
                "hips": (-0.02, 0.0, 0.0),
                "spine": (-0.08, 0.0, 0.0),
                "spine1": (-0.09, 0.0, 0.0),
                "spine2": (-0.10, 0.0, 0.0),
                "head": (-0.28, 0.0, 0.0),
                "shoulder_l": (0.0, 0.0, -0.12),
                "upper_arm_l": (-0.12, -0.22, -0.95),
                "lower_arm_l": (-0.10, 0.25, 0.52),
                "hand_l": (-0.18, 0.0, 0.12),
                "shoulder_r": (0.0, 0.0, 0.12),
                "upper_arm_r": (-0.12, 0.22, 0.95),
                "lower_arm_r": (-0.10, -0.25, -0.52),
                "hand_r": (-0.18, 0.0, -0.12),
                "thigh_l": (-0.14, 0.0, 0.09),
                "calf_l": (0.24, 0.0, 0.0),
                "foot_l": (-0.10, 0.0, 0.0),
                "thigh_r": (-0.14, 0.0, -0.09),
                "calf_r": (0.24, 0.0, 0.0),
                "foot_r": (-0.10, 0.0, 0.0),
            }
            infuse_surge = {
                "hips": (0.06, 0.0, 0.0),
                "spine": (-0.12, 0.0, 0.0),
                "spine1": (-0.14, 0.0, 0.0),
                "spine2": (-0.14, 0.0, 0.0),
                "head": (-0.22, 0.0, 0.0),
                "shoulder_l": (0.0, 0.0, -0.18),
                "upper_arm_l": (0.18, -0.35, -1.25),
                "lower_arm_l": (-0.08, 0.18, 0.35),
                "shoulder_r": (0.0, 0.0, 0.18),
                "upper_arm_r": (0.18, 0.35, 1.25),
                "lower_arm_r": (-0.08, -0.18, -0.35),
                "thigh_l": (-0.26, 0.0, 0.10),
                "calf_l": (0.46, 0.0, 0.0),
                "foot_l": (-0.20, 0.0, 0.0),
                "thigh_r": (-0.26, 0.0, -0.10),
                "calf_r": (0.46, 0.0, 0.0),
                "foot_r": (-0.20, 0.0, 0.0),
            }
            if t < 0.25:
                u = (t / 0.25)
                u = u * u * (3.0 - 2.0 * u)
                pose_eulers = lerp_pose(ground_stand, stance_open, u)
                z = -0.05 * u
                frame_wind = 0.25 + 0.35 * u
            elif t < 0.62:
                u = (t - 0.25) / 0.37
                u = u * u * (3.0 - 2.0 * u)
                pose_eulers = lerp_pose(stance_open, receive_up, u)
                z = -0.05 + 0.02 * u
                frame_wind = 0.60 + 0.35 * u
            elif t < 0.80:
                u = (t - 0.62) / 0.18
                u = u * u * (3.0 - 2.0 * u)
                pose_eulers = lerp_pose(receive_up, infuse_surge, u)
                z = -0.03 - 0.05 * u
                frame_wind = 0.95 + 0.35 * u
            else:
                u = (t - 0.80) / 0.20
                u = u * u * (3.0 - 2.0 * u)
                pose_eulers = lerp_pose(infuse_surge, stance_open if is_loop else ground_stand, u)
                z = -0.08 * (1.0 - u)
                frame_wind = 1.30 * (1.0 - 0.75 * u)
            if hips_name:
                locs[hips_name].append(world_delta_to_bone_local(arm_obj, hips_name, (0.0, 0.0, z)))
        else:
            # Grounded breathing combat idle
            breath = math.sin(phase)
            if hips_name:
                locs[hips_name].append(world_delta_to_bone_local(arm_obj, hips_name, (0.0, 0.0, 0.015 * breath)))
            pose_eulers = {
                "spine": (0.04 + 0.03 * breath, 0.0, 0.02 * math.cos(phase)),
                "spine1": (0.03 * breath, 0.0, 0.0),
                "head": (-0.02 * breath, 0.0, 0.04 * math.sin(phase * 0.5)),
                "upper_arm_l": (0.12, 0.0, -0.22 - 0.04 * breath),
                "lower_arm_l": (0.28, 0.0, 0.0),
                "upper_arm_r": (0.15, 0.0, 0.22 + 0.04 * breath),
                "lower_arm_r": (0.32, 0.0, 0.0),
                "thigh_l": (0.08, 0.0, 0.04),
                "calf_l": (-0.12, 0.0, 0.0),
                "thigh_r": (-0.06, 0.0, -0.04),
                "calf_r": (-0.08, 0.0, 0.0),
            }
            frame_wind = 0.18

        if clamp_enabled:
            if clamp_wrist_and_transfer_twist(pose_eulers, primary_side, weapon_aim_dir=frame_aim):
                wrist_clamped_frames += 1
            if frame_off_grip in ("two_hand_sword", "polearm_wide", "standard_fist", "reverse_grip"):
                clamp_wrist_and_transfer_twist(pose_eulers, off_side, weapon_aim_dir=None)
        frame_prim_grips.append(frame_grip)
        frame_off_grips.append(frame_off_grip)
        wind_env_per_frame.append(frame_wind)
        for c in tracked_canons:
            bn = bmap.get(c)
            if bn:
                rx, ry, rz = pose_eulers.get(c, (0.0, 0.0, 0.0))
                quats[bn].append(Euler((rx, ry, rz), "XYZ").to_quaternion())

    # Apply parametric finger-curl grip presets when a weapon or gripStyle is active
    fingers_posed = 0
    if weapon_active:
        fingers_posed += apply_grip_preset_to_quats(arm_obj, quats, n_frames, primary_side, frame_prim_grips)
        if any(g in GRIP_STYLE_PRESETS for g in frame_off_grips):
            fingers_posed += apply_grip_preset_to_quats(arm_obj, quats, n_frames, off_side, frame_off_grips)

    # Smooth head/chest/blade clearance for chibi (or when explicitly enabled)
    clearance_stats = _apply_body_clearance_pass(
        arm_obj, bmap, locs, quats, n_frames, anatomy, tuning,
        weapon_active=weapon_active, weapon_cfg=weapon_cfg, primary_sock=primary_sock, is_loop=is_loop,
    )

    # Optional two-handed offhand IK lock to `grip_offhand` (prevents floating/sliding offhand)
    is_two_handed = (
        default_grip in ("two_hand_sword", "polearm_wide")
        or any(g in ("two_hand_sword", "polearm_wide") for g in frame_prim_grips)
        or bool(weapon_cfg.get("offhandIk"))
        or bool(weapon_cfg.get("offhandSocket"))
    )
    offhand_ik_applied = False
    if weapon_active and is_two_handed and primary_sock in ("right_hand", "left_hand"):
        offhand_ik_applied = solve_offhand_ik_pass(
            arm_obj, bmap, n_frames, locs, quats, weapon_glb, weapon_cfg, default_grip, socket_events, primary_sock, anatomy=anatomy
        )

    # Wind-reactive secondary bone motion for ALL skills (hair, ponytail, skirt, ribbons) scaled by per-frame wind_env
    # Completely skipped when physicsStrategy == "none" / disableSecondaryWind == True (zero-touch mode)
    disable_sec_wind = bool(tuning.get("disableSecondaryWind")) or str(clip.get("secondaryPhysics") or "").strip().lower() == "none"
    if (not disable_sec_wind) and (is_aerial or max(wind_env_per_frame or [0.0]) > 0.05):
        sec_keywords = ("hair", "pony", "skirt", "ribbon", "cloth", "cape", "coat", "sleeve", "scarf")
        sec_bones = []
        for b in arm_obj.data.bones:
            low = b.name.lower()
            if b.name in quats:
                continue
            if any(k in low for k in sec_keywords):
                # Measure chain depth within secondary group so tips whip further & lag behind roots
                depth = 0
                cur = b.parent
                while cur is not None and any(k in cur.name.lower() for k in sec_keywords):
                    depth += 1
                    cur = cur.parent
                sec_bones.append((b.name, low, depth))
        for bname, low, depth in sec_bones:
            quats[bname] = []
            is_pony = "pony" in low or ("hair" in low and "hairs" not in low)
            is_side_hair = "hairs" in low or "bang" in low
            is_front_skirt = "skirtf" in low or "front" in low
            is_back_skirt = "skirtb" in low or "skirt" in low
            # Seed per-chain variation deterministically from bone name
            seed = sum(ord(ch) for ch in bname) * 0.37
            depth_gain = min(1.35, 0.35 + 0.24 * depth)
            for idx, _frame in enumerate(frames):
                phase = (2.0 * math.pi * idx) / max(1, n_frames - 1)
                t = idx / max(1, n_frames - 1)
                if is_aerial and not parsed_kfs:
                    if "takeoff" in cid or "ascend" in cid or cat == "takeoff":
                        env = max(0.15, min(1.0, (t - 0.15) / 0.70))
                    elif "land" in cid or "recover" in cid or cat == "land":
                        env = max(0.08, 1.0 - min(1.0, t / 0.78))
                    else:
                        env = 1.0
                else:
                    env = wind_env_per_frame[idx] if idx < len(wind_env_per_frame) else 0.5
                wave = math.sin(phase * 2.0 - depth * 0.65 + seed)
                swirl = math.cos(phase * 2.0 - depth * 0.50 + seed * 0.7)
                if is_pony:
                    # Lift ponytail dramatically backward-upward & whip in counterclockwise vortex
                    rx = env * depth_gain * (-0.34 - 0.14 * wave)
                    ry = env * depth_gain * (0.14 * swirl)
                    rz = env * depth_gain * (0.20 + 0.18 * swirl)
                elif is_side_hair:
                    # Gentle outward flare away from cheeks (never cover face)
                    side_sign = -1.0 if ("l" in low.split(":")[-1]) else 1.0
                    rx = env * depth_gain * (-0.12 - 0.06 * wave)
                    ry = 0.0
                    rz = env * depth_gain * (side_sign * 0.14 + 0.07 * swirl)
                elif is_front_skirt:
                    # Mild outward lift to clear the raised right knee without exposing/clipping
                    rx = env * depth_gain * (-0.16 - 0.07 * wave)
                    ry = 0.0
                    rz = env * depth_gain * (0.08 * swirl)
                elif is_back_skirt:
                    # Bold flaring billow upward & swirling sideways
                    rx = env * depth_gain * (0.26 + 0.12 * wave)
                    ry = env * depth_gain * (0.10 * swirl)
                    rz = env * depth_gain * (0.16 * swirl)
                else:
                    rx = env * depth_gain * (-0.22 - 0.12 * wave)
                    ry = env * depth_gain * (0.10 * swirl)
                    rz = env * depth_gain * (0.18 * swirl)
                quats[bname].append(Euler((rx, ry, rz), "XYZ").to_quaternion())

    smooth_and_loop_samples(
        locs,
        quats,
        int(tuning.get("smoothWindowFrames", 3)),
        is_loop,
        int(tuning.get("loopBlendFrames", 6)),
    )
    apply_root_motion_policy(arm_obj, bmap, locs, root_mode)
    clip["_weaponMeta"] = {
        "weaponActive": weapon_active,
        "gripStyle": default_grip,
        "offhandGripStyle": default_off_grip,
        "primarySocket": primary_sock,
        "socketEvents": socket_events if weapon_active else [],
        "fingersPosedCount": fingers_posed,
        "wristClampedFrames": wrist_clamped_frames,
        "offhandIkApplied": offhand_ik_applied,
        "secondaryWindSkipped": disable_sec_wind,
        "clearance": clearance_stats,
    }
    return write_samples_to_action(arm_obj, clip["id"], frames, locs, quats), len(frames)


def _read_bvh_fps(path):
    if not path or os.path.splitext(path)[1].lower() != ".bvh":
        return None
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as fh:
            for i, line in enumerate(fh):
                if i > 12000:
                    break
                st = line.strip()
                if st.startswith("Frame Time:"):
                    ft = float(st.split(":", 1)[1].strip())
                    if ft > 1e-6:
                        return 1.0 / ft
                    break
    except Exception:
        pass
    return None


def _norm_rot_quat(mat):
    m3 = mat.to_3x3().copy()
    m3.normalize()
    return m3.to_quaternion().normalized()


def _compute_facing_quat(dst_arm, dst_map, src_arm, src_map):
    """Snap a Z-axis rotation so source left->right hip/shoulder axis matches target."""
    def char_right_xy(arm, bmap):
        lb = bmap.get("thigh_l") or bmap.get("upper_arm_l")
        rb = bmap.get("thigh_r") or bmap.get("upper_arm_r")
        if not lb or not rb:
            return Vector((1.0, 0.0, 0.0))
        pl = arm.matrix_world @ arm.data.bones[lb].head_local
        pr = arm.matrix_world @ arm.data.bones[rb].head_local
        v = Vector((pr.x - pl.x, pr.y - pl.y, 0.0))
        return v.normalized() if v.length > 1e-6 else Vector((1.0, 0.0, 0.0))

    r_src = char_right_xy(src_arm, src_map)
    r_dst = char_right_xy(dst_arm, dst_map)
    ang = math.atan2(r_src.x * r_dst.y - r_src.y * r_dst.x, r_src.dot(r_dst))
    snapped = round(ang / (math.pi * 0.5)) * (math.pi * 0.5)
    return Quaternion((0.0, 0.0, 1.0), snapped), round(math.degrees(snapped), 1)


def normalize_body_proportion(raw):
    s = str(raw or "auto").strip().lower().replace("-", "_").replace(" ", "_")
    if s in ("chibi", "sd", "q", "q版", "2.5", "2_5", "2.5_head", "2_5_head", "2.5头身", "2头身", "3头身", "super_deformed"):
        return "chibi"
    if s in ("adult", "realistic", "anime", "standard", "tall", "normal", "6_head", "7_head"):
        return "adult"
    return "auto"


def _compute_leg_length(arm_obj, bmap, min_span=None):
    hips_bn = bmap.get("hips")
    if not hips_bn:
        return 0.0
    hz = (arm_obj.matrix_world @ arm_obj.data.bones[hips_bn].head_local).z
    feet_z = []
    for fk in ("foot_l", "foot_r"):
        fbn = bmap.get(fk)
        if fbn:
            feet_z.append((arm_obj.matrix_world @ arm_obj.data.bones[fbn].head_local).z)
    thresh = 0.03 if min_span is None else max(0.01, float(min_span))
    if feet_z:
        span = hz - min(feet_z)
        if span > thresh:
            return span
    return abs(hz)


def _find_character_skinned_meshes(arm_obj):
    if arm_obj is None:
        return []
    def _is_helper(obj):
        nl = obj.name.lower()
        if nl == "icosphere" or nl.startswith(("icosphere.", "weapon", "_tmp", "bp_proxy")):
            return True
        if obj.users_collection and all("gltf_not_exported" in c.name.lower() for c in obj.users_collection):
            return True
        return False
    skinned = [
        o for o in bpy.data.objects
        if o.type == "MESH" and not _is_helper(o)
        and any(md.type == "ARMATURE" and md.object == arm_obj for md in o.modifiers)
    ]
    if skinned:
        return skinned
    return [o for o in bpy.data.objects if o.type == "MESH" and o.parent == arm_obj and not _is_helper(o)]


def measure_character_anatomy(arm_obj, bmap, requested="auto"):
    """Measure real REST-pose anatomy so retargeting, clearance & procedural defaults adapt to chibi (2.5-head) or adult."""
    req = normalize_body_proportion(requested)
    prev_mode = arm_obj.data.pose_position
    arm_obj.data.pose_position = "REST"
    bpy.context.view_layer.update()
    try:
        mw_rig = arm_obj.matrix_world
        meshes = _find_character_skinned_meshes(arm_obj)
        world_pts = []
        for m in meshes:
            mw_m = m.matrix_world
            verts = m.data.vertices
            stride = max(1, len(verts) // 16000)
            for i in range(0, len(verts), stride):
                world_pts.append(mw_m @ verts[i].co)
        if world_pts:
            min_z = min(p.z for p in world_pts)
            max_z = max(p.z for p in world_pts)
        else:
            bzs = [(mw_rig @ b.head_local).z for b in arm_obj.data.bones] + [(mw_rig @ b.tail_local).z for b in arm_obj.data.bones]
            min_z = min(bzs) if bzs else 0.0
            max_z = max(bzs) if bzs else 1.70
        height = max(0.10, max_z - min_z)

        def _bhead(canon):
            bn = bmap.get(canon)
            return (mw_rig @ arm_obj.data.bones[bn].head_local) if bn else None

        hips_p = _bhead("hips")
        head_p = _bhead("head")
        hips_z = (hips_p.z - min_z) if hips_p is not None else height * 0.52
        head_z_abs = head_p.z if head_p is not None else (min_z + height * 0.85)
        head_span_z = max(height * 0.06, max_z - head_z_abs)
        head_ratio = (head_span_z / height) if head_p is not None else 0.15
        detected = "chibi" if head_ratio >= 0.28 else "adult"
        body_type = detected if req == "auto" else req

        l_sh, r_sh = _bhead("upper_arm_l"), _bhead("upper_arm_r")
        l_ha, r_ha = _bhead("hand_l"), _bhead("hand_r")
        arm_lens = []
        if l_sh is not None and l_ha is not None:
            arm_lens.append((l_ha - l_sh).length)
        if r_sh is not None and r_ha is not None:
            arm_lens.append((r_ha - r_sh).length)
        arm_len = (sum(arm_lens) / len(arm_lens)) if arm_lens else height * (0.20 if body_type == "chibi" else 0.33)
        shoulder_w = (l_sh - r_sh).length if (l_sh is not None and r_sh is not None) else height * (0.18 if body_type == "chibi" else 0.22)
        leg_len = _compute_leg_length(arm_obj, bmap, min_span=max(0.02, height * 0.08))

        # Estimate horizontal head radius from vertices above the head bone (85th percentile to ignore wide hair/wings)
        head_r_est = height * (0.20 if body_type == "chibi" else 0.10)
        if head_p is not None and world_pts:
            cutoff_xy = height * 0.55
            dists = []
            for p in world_pts:
                if p.z >= head_z_abs + head_span_z * 0.08:
                    dxy = math.hypot(p.x - head_p.x, p.y - head_p.y)
                    if dxy <= cutoff_xy:
                        dists.append(dxy)
            if len(dists) >= 12:
                dists.sort()
                head_r_est = dists[int(0.85 * (len(dists) - 1))]
        head_radius = max(height * 0.08, min(height * 0.28, head_r_est))
        head_clearance = max(head_radius * 1.15, height * (0.31 if body_type == "chibi" else 0.17))
        chest_clearance = max(shoulder_w * 0.44, height * (0.115 if body_type == "chibi" else 0.095))

        left_xy = Vector((l_sh.x - r_sh.x, l_sh.y - r_sh.y, 0.0)) if (l_sh is not None and r_sh is not None) else Vector((1.0, 0.0, 0.0))
        left_xy = left_xy.normalized() if left_xy.length > 1e-4 else Vector((1.0, 0.0, 0.0))
        fwd_xy = left_xy.cross(Vector((0.0, 0.0, 1.0))).normalized()
        lf, lt = _bhead("foot_l"), _bhead("toe_l")
        if lf is not None and lt is not None:
            fxy = Vector((lt.x - lf.x, lt.y - lf.y, 0.0))
            if fxy.length > 1e-4 and fxy.dot(fwd_xy) < 0.0:
                fwd_xy = -fwd_xy
                left_xy = -left_xy

        height_scale = max(0.15, min(2.5, height / 1.70))
        leg_scale = max(0.20, min(2.2, leg_len / 0.86)) if leg_len > 0.01 else height_scale
        return {
            "heightM": round(height, 4),
            "minZ": round(min_z, 4),
            "maxZ": round(max_z, 4),
            "hipsZ": round(hips_z, 4),
            "legLengthM": round(leg_len, 4),
            "armLengthM": round(arm_len, 4),
            "armLen": arm_len,
            "shoulderWidthM": round(shoulder_w, 4),
            "headSpanZ": round(head_span_z, 4),
            "headCenterOffsetZ": round(head_span_z * 0.42, 4),
            "headRadiusM": round(head_radius, 4),
            "headClearanceM": round(head_clearance, 4),
            "chestClearanceM": round(chest_clearance, 4),
            "headRatio": round(head_ratio, 3),
            "detectedBodyType": detected,
            "requestedBodyType": req,
            "bodyType": body_type,
            "heightScale": round(height_scale, 4),
            "legScale": round(leg_scale, 4),
            "fwdXY": [round(fwd_xy.x, 4), round(fwd_xy.y, 4), 0.0],
            "leftXY": [round(left_xy.x, 4), round(left_xy.y, 4), 0.0],
        }
    finally:
        arm_obj.data.pose_position = prev_mode
        bpy.context.view_layer.update()


def _gauss_smooth_scalars(arr, radius, is_loop=False):
    n = len(arr)
    if n < 3 or radius <= 0:
        return list(arr)
    sigma = max(1.0, radius * 0.45)
    out = [0.0] * n
    for i in range(n):
        num = 0.0
        den = 0.0
        for d in range(-radius, radius + 1):
            j = (i + d) % n if is_loop else max(0, min(n - 1, i + d))
            w = math.exp(-0.5 * (d / sigma) ** 2)
            num += arr[j] * w
            den += w
        out[i] = num / den if den > 1e-8 else arr[i]
    return out


def _gauss_smooth_vecs(vecs, radius, is_loop=False):
    if not vecs or len(vecs) < 3 or radius <= 0:
        return [v.copy() for v in vecs]
    xs = _gauss_smooth_scalars([v.x for v in vecs], radius, is_loop)
    ys = _gauss_smooth_scalars([v.y for v in vecs], radius, is_loop)
    zs = _gauss_smooth_scalars([v.z for v in vecs], radius, is_loop)
    return [Vector((x, y, z)) for x, y, z in zip(xs, ys, zs)]


def _pose_armature_at(arm_obj, locs, quats, idx):
    for pb in arm_obj.pose.bones:
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
    for bn, seq in locs.items():
        if bn in arm_obj.pose.bones and idx < len(seq):
            arm_obj.pose.bones[bn].location = seq[idx].copy()
    for bn, seq in quats.items():
        if bn in arm_obj.pose.bones and idx < len(seq):
            arm_obj.pose.bones[bn].rotation_quaternion = seq[idx].copy()
    bpy.context.view_layer.update()


def _apply_body_clearance_pass(
    arm_obj, bmap, locs, quats, n_frames, anatomy, tuning,
    weapon_active=False, weapon_cfg=None, primary_sock="right_hand", is_loop=False,
):
    """Smooth Gaussian-ramped head/chest/blade outward clearance (auto-enabled for chibi, opt-in for adult)."""
    body_type = str((anatomy or {}).get("bodyType") or "adult")
    explicit = tuning.get("headClearance") if isinstance(tuning, dict) else None
    enabled = (body_type == "chibi") if explicit is None else bool(explicit)
    if not enabled or n_frames < 2:
        return {"applied": False, "bodyType": body_type}

    head_bn = bmap.get("head")
    chest_bn = bmap.get("spine2") or bmap.get("spine1") or bmap.get("spine")
    if not head_bn and not chest_bn:
        return {"applied": False, "bodyType": body_type, "reason": "no_head_or_chest_bone"}

    clear_mul = max(0.4, min(2.0, float((tuning or {}).get("headClearanceMul") or 1.0)))
    height_scale = float(anatomy.get("heightScale") or 1.0)
    head_r_base = float(anatomy.get("headClearanceM") or (0.31 * height_scale * 1.7)) * clear_mul
    chest_r_base = float(anatomy.get("chestClearanceM") or (0.115 * height_scale * 1.7)) * clear_mul
    head_off_z = float(anatomy.get("headCenterOffsetZ") or (0.15 * height_scale))
    arm_len = max(0.05, float(anatomy.get("armLen") or (0.34 * height_scale)))
    max_arm_rad = math.radians(max(10.0, min(85.0, float((tuning or {}).get("maxArmClearanceDeg") or 58.0))))
    smooth_r = max(2, min(6, n_frames // 8))
    mw = arm_obj.matrix_world

    def _spheres_and_basis():
        spheres = []
        if head_bn and head_bn in arm_obj.pose.bones:
            hpb = arm_obj.pose.bones[head_bn]
            hh = mw @ hpb.head
            ht = mw @ hpb.tail
            hax = (ht - hh).normalized() if (ht - hh).length > 1e-4 else Vector((0.0, 0.0, 1.0))
            spheres.append((hh + hax * head_off_z, head_r_base, True))
        if chest_bn and chest_bn in arm_obj.pose.bones:
            cpb = arm_obj.pose.bones[chest_bn]
            cc = ((mw @ cpb.head) + (mw @ cpb.tail)) * 0.5
            spheres.append((cc, chest_r_base, False))
        lu, ru = bmap.get("upper_arm_l"), bmap.get("upper_arm_r")
        if lu in arm_obj.pose.bones and ru in arm_obj.pose.bones:
            bl = (mw @ arm_obj.pose.bones[lu].head) - (mw @ arm_obj.pose.bones[ru].head)
            bl.z = 0.0
            body_left = bl.normalized() if bl.length > 1e-4 else Vector(anatomy.get("leftXY", [1.0, 0.0, 0.0]))
        else:
            body_left = Vector(anatomy.get("leftXY", [1.0, 0.0, 0.0]))
        body_fwd = body_left.cross(Vector((0.0, 0.0, 1.0)))
        body_fwd = body_fwd.normalized() if body_fwd.length > 1e-4 else Vector(anatomy.get("fwdXY", [0.0, -1.0, 0.0]))
        return spheres, body_left, body_fwd

    arm_frames_adj = 0
    max_arm_deg = 0.0
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = "QUATERNION"

    # Pass 1: Smooth outward shoulder swing for both arms
    for side in ("l", "r"):
        u_bn = bmap.get(f"upper_arm_{side}")
        f_bn = bmap.get(f"lower_arm_{side}")
        h_bn = bmap.get(f"hand_{side}")
        if not (u_bn and f_bn) or u_bn not in quats:
            continue
        raw_rvs = [Vector((0.0, 0.0, 0.0)) for _ in range(n_frames)]
        orig_qw = [Quaternion() for _ in range(n_frames)]
        any_hit = False
        for idx in range(n_frames):
            _pose_armature_at(arm_obj, locs, quats, idx)
            upb = arm_obj.pose.bones[u_bn]
            fpb = arm_obj.pose.bones[f_bn]
            hpb = arm_obj.pose.bones[h_bn] if (h_bn and h_bn in arm_obj.pose.bones) else None
            base_q_w = (mw @ upb.matrix).to_3x3().normalized().to_quaternion()
            orig_qw[idx] = base_q_w
            spheres, body_left, body_fwd = _spheres_and_basis()
            body_out = body_left if side == "l" else -body_left
            sh_p = mw @ upb.head
            acc_q_w = Quaternion()

            for _step in range(3):
                fh = mw @ fpb.head
                ft = mw @ fpb.tail
                pts = [(fh + ft) * 0.5, ft]
                if hpb is not None:
                    pts.append(mw @ hpb.tail)
                worst = None
                for pt in pts:
                    d_sh = (pt - sh_p).length
                    if d_sh < arm_len * 0.28:
                        continue
                    for center, rad, is_head in spheres:
                        eff_r = min(rad, max(0.04, (sh_p - center).length + d_sh * (0.82 if is_head else 0.58)))
                        dist = (pt - center).length
                        pen = eff_r - dist
                        if pen > 0.002 * height_scale and (worst is None or pen > worst[0]):
                            worst = (pen, pt, center, is_head, d_sh)
                if worst is None:
                    break
                any_hit = True
                pen, pt, center, is_head, d_sh = worst
                away = pt - center
                if away.length < 1e-4:
                    away = body_out * 0.8 + body_fwd * 0.45 + Vector((0.0, 0.0, -0.25))
                away.normalize()
                if is_head:
                    away = (away * 0.68 + body_out * 0.30 + body_fwd * 0.22 + Vector((0.0, 0.0, -0.18))).normalized()
                else:
                    away = (away * 0.72 + body_out * 0.28 + body_fwd * 0.20).normalized()
                v_cur = (pt - sh_p).normalized()
                v_goal = ((pt - sh_p) + away * (pen + 0.008 * height_scale)).normalized()
                step_q = v_cur.rotation_difference(v_goal).normalized()
                cand_q = (step_q @ acc_q_w).normalized()
                ang = cand_q.angle
                if ang > max_arm_rad:
                    cand_q = Quaternion(cand_q.axis, max_arm_rad)
                applied_step = (cand_q @ acc_q_w.inverted()).normalized()
                acc_q_w = cand_q
                cur_q_w = (mw @ upb.matrix).to_3x3().normalized().to_quaternion()
                dq_loc = (cur_q_w.inverted() @ applied_step @ cur_q_w).normalized()
                upb.rotation_quaternion = (upb.rotation_quaternion @ dq_loc).normalized()
                bpy.context.view_layer.update()

            if acc_q_w.angle > 1e-4:
                raw_rvs[idx] = acc_q_w.axis.normalized() * acc_q_w.angle

        if not any_hit:
            continue
        sm_rvs = _gauss_smooth_vecs(raw_rvs, smooth_r, is_loop)
        raw_mags = [v.length for v in raw_rvs]
        env_mags = _gauss_smooth_scalars([max(r * 0.90, s.length) for r, s in zip(raw_mags, sm_rvs)], max(1, smooth_r // 2), is_loop)
        side_adj = 0
        for idx in range(n_frames):
            mag = min(max_arm_rad, env_mags[idx])
            if mag < 1e-4:
                continue
            dvec = sm_rvs[idx] if sm_rvs[idx].length > 1e-5 else raw_rvs[idx]
            if dvec.length < 1e-5:
                continue
            dq_w = Quaternion(dvec.normalized(), mag)
            cur_q_w = orig_qw[idx]
            dq_loc = (cur_q_w.inverted() @ dq_w @ cur_q_w).normalized()
            nq = (quats[u_bn][idx] @ dq_loc).normalized()
            if idx > 0 and quats[u_bn][idx - 1].dot(nq) < 0.0:
                nq = -nq
            quats[u_bn][idx] = nq
            side_adj += 1
            deg = math.degrees(mag)
            if deg > max_arm_deg:
                max_arm_deg = deg
        arm_frames_adj += side_adj

    # Pass 2: Smooth outward wrist deflection when the weapon blade clips the oversized head/chest
    blade_frames_adj = 0
    max_blade_deg = 0.0
    wcfg = weapon_cfg if isinstance(weapon_cfg, dict) else {}
    prim_side = "l" if primary_sock == "left_hand" else "r"
    prim_hand_bn = bmap.get(f"hand_{prim_side}")
    if weapon_active and prim_hand_bn and prim_hand_bn in quats:
        raw_e = wcfg.get("gripOffsetEulerDeg")
        e_rad = (math.radians(float(raw_e[0])), math.radians(float(raw_e[1])), math.radians(float(raw_e[2]))) if (isinstance(raw_e, (list, tuple)) and len(raw_e) >= 3) else (math.radians(90.0), 0.0, 0.0)
        raw_p = wcfg.get("gripOffsetPosM")
        p_off = Vector((float(raw_p[0]), float(raw_p[1]), float(raw_p[2]))) if (isinstance(raw_p, (list, tuple)) and len(raw_p) >= 3) else Vector((0.0, 0.0, 0.0))
        off_mat = Matrix.Translation(p_off) @ Euler(e_rad, "YXZ").to_matrix().to_4x4()
        socks = wcfg.get("sockets") if isinstance(wcfg.get("sockets"), dict) else {}
        tip_g = socks.get("weapon_tip")
        if isinstance(tip_g, (list, tuple)) and len(tip_g) >= 3:
            tip_local = Vector((float(tip_g[0]), float(tip_g[1]), float(tip_g[2])))
        else:
            wlen = float(wcfg.get("lengthM") or (0.72 * height_scale))
            tip_local = Vector((0.0, wlen, 0.0))
        # Also align Blender/Godot blade axis: glTF Y-up tip becomes (x, y, z) under YXZ offset in bone space
        if tip_local.length > 0.05:
            max_blade_rad = math.radians(45.0)
            raw_brvs = [Vector((0.0, 0.0, 0.0)) for _ in range(n_frames)]
            orig_hqw = [Quaternion() for _ in range(n_frames)]
            any_bhit = False
            for idx in range(n_frames):
                _pose_armature_at(arm_obj, locs, quats, idx)
                hpb = arm_obj.pose.bones[prim_hand_bn]
                orig_hqw[idx] = (mw @ hpb.matrix).to_3x3().normalized().to_quaternion()
                wmw = mw @ hpb.matrix @ off_mat
                grip_w = wmw @ Vector((0.0, 0.0, 0.0))
                tip_w = wmw @ tip_local
                blade_dir = (tip_w - grip_w)
                if blade_dir.length < 1e-4:
                    continue
                blade_dir.normalize()
                spheres, body_left, body_fwd = _spheres_and_basis()
                body_out = body_left if prim_side == "l" else -body_left
                max_pen = 0.0
                for frac in (0.25, 0.50, 0.75, 1.0):
                    pt = grip_w.lerp(tip_w, frac)
                    for center, rad, is_head in spheres:
                        r_eff = rad * (0.96 if is_head else 0.90)
                        pen = r_eff - (pt - center).length
                        if pen > max_pen:
                            max_pen = pen
                if max_pen > 0.004 * height_scale:
                    any_bhit = True
                    char_out = (body_out * 0.55 + body_fwd * 0.80 + Vector((0.0, 0.0, 0.08))).normalized()
                    rot_ax = blade_dir.cross(char_out)
                    rot_ax = rot_ax.normalized() if rot_ax.length > 1e-4 else Vector((0.0, 0.0, -1.0 if prim_side == "r" else 1.0))
                    ang = min(max_blade_rad, max_pen * (5.5 / max(0.35, height_scale)))
                    raw_brvs[idx] = rot_ax * ang
            if any_bhit:
                sm_brvs = _gauss_smooth_vecs(raw_brvs, smooth_r, is_loop)
                env_bm = _gauss_smooth_scalars([max(r.length * 0.90, s.length) for r, s in zip(raw_brvs, sm_brvs)], max(1, smooth_r // 2), is_loop)
                for idx in range(n_frames):
                    mag = min(max_blade_rad, env_bm[idx])
                    if mag < 1e-4:
                        continue
                    dvec = sm_brvs[idx] if sm_brvs[idx].length > 1e-5 else raw_brvs[idx]
                    if dvec.length < 1e-5:
                        continue
                    dq_w = Quaternion(dvec.normalized(), mag)
                    cq = orig_hqw[idx]
                    dq_loc = (cq.inverted() @ dq_w @ cq).normalized()
                    nq = (quats[prim_hand_bn][idx] @ dq_loc).normalized()
                    if idx > 0 and quats[prim_hand_bn][idx - 1].dot(nq) < 0.0:
                        nq = -nq
                    quats[prim_hand_bn][idx] = nq
                    blade_frames_adj += 1
                    deg = math.degrees(mag)
                    if deg > max_blade_deg:
                        max_blade_deg = deg

    for pb in arm_obj.pose.bones:
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
    bpy.context.view_layer.update()
    return {
        "applied": True,
        "bodyType": body_type,
        "headClearanceM": round(head_r_base, 4),
        "chestClearanceM": round(chest_r_base, 4),
        "armFramesAdjusted": arm_frames_adj,
        "bladeFramesAdjusted": blade_frames_adj,
        "maxArmPushDeg": round(max_arm_deg, 2),
        "maxBladePushDeg": round(max_blade_deg, 2),
    }


def _compute_rest_align_quats(dst_arm, dst_map, src_arm, src_map, facing_q):
    """Minimal swing alignment when source/target differ between A-pose and T-pose."""
    pairs = (
        ("upper_arm_l", "lower_arm_l"),
        ("upper_arm_r", "lower_arm_r"),
        ("lower_arm_l", "hand_l"),
        ("lower_arm_r", "hand_r"),
        ("thigh_l", "calf_l"),
        ("thigh_r", "calf_r"),
    )
    out = {}
    for parent_c, child_c in pairs:
        sp, sc = src_map.get(parent_c), src_map.get(child_c)
        dp, dc = dst_map.get(parent_c), dst_map.get(child_c)
        if not (sp and sc and dp and dc):
            continue
        sv = (src_arm.matrix_world @ src_arm.data.bones[sc].head_local) - (src_arm.matrix_world @ src_arm.data.bones[sp].head_local)
        dv = (dst_arm.matrix_world @ dst_arm.data.bones[dc].head_local) - (dst_arm.matrix_world @ dst_arm.data.bones[dp].head_local)
        if sv.length < 1e-4 or dv.length < 1e-4:
            continue
        s_dir = (facing_q @ sv).normalized()
        d_dir = dv.normalized()
        ang = math.degrees(d_dir.angle(s_dir, 0.0))
        if 10.0 < ang < 65.0:
            out[parent_c] = d_dir.rotation_difference(s_dir).normalized()
    return out


def _eval_timing_curve(u, curve_pts):
    if not isinstance(curve_pts, list) or len(curve_pts) < 2:
        return u
    pts = []
    for item in curve_pts:
        if isinstance(item, (list, tuple)) and len(item) >= 2:
            pts.append((max(0.0, min(1.0, float(item[0]))), max(0.0, min(1.0, float(item[1])))))
    if len(pts) < 2:
        return u
    pts.sort(key=lambda p: p[0])
    if u <= pts[0][0]:
        return pts[0][1]
    if u >= pts[-1][0]:
        return pts[-1][1]
    for i in range(len(pts) - 1):
        x0, y0 = pts[i]
        x1, y1 = pts[i + 1]
        if x0 <= u <= x1:
            t = (u - x0) / max(1e-5, x1 - x0)
            return y0 + (y1 - y0) * t
    return u


def _build_source_frame_schedule(start_f, end_f, out_len, timing_curve=None, hitstop_frames=0, impact_t=0.5):
    span = max(1e-4, float(end_f - start_f))
    hs = max(0, min(12, int(hitstop_frames or 0)))
    base_len = max(2, out_len - hs) if hs > 0 and out_len > hs + 4 else out_len
    schedule = []
    for idx in range(base_len):
        u = idx / float(max(1, base_len - 1))
        su = _eval_timing_curve(u, timing_curve)
        schedule.append(start_f + su * span)
    if hs > 0:
        imp_idx = max(0, min(len(schedule) - 1, int(round(max(0.0, min(1.0, float(impact_t))) * (len(schedule) - 1)))))
        hold_f = schedule[imp_idx]
        schedule = schedule[: imp_idx + 1] + [hold_f] * hs + schedule[imp_idx + 1 :]
    return schedule


def _pick_imported_action(src_arm, new_actions, wanted_name=""):
    candidates = []
    if src_arm.animation_data:
        if src_arm.animation_data.action is not None:
            candidates.append(src_arm.animation_data.action)
        for tr in src_arm.animation_data.nla_tracks:
            for st in tr.strips:
                if st.action is not None:
                    candidates.append(st.action)
    for act in new_actions:
        if act not in candidates:
            candidates.append(act)
    if not candidates:
        return None
    wn = str(wanted_name or "").strip().lower()
    if wn:
        for act in candidates:
            if act.name.lower() == wn or act.name.lower().endswith("|" + wn):
                return act
        for act in candidates:
            if wn in act.name.lower():
                return act
    return max(candidates, key=lambda a: (a.frame_range[1] - a.frame_range[0], len(get_action_fcurves(a, src_arm))))


def _sample_source_to_target(target_arm, tgt_map, src_path, clip, fps, tuning, forced_out_len=None, wanted_clip_name="", anatomy=None):
    """Hierarchical, parent-aware quaternion retarget from an external FBX/GLB/BVH clip."""
    scene = bpy.context.scene
    before_objs = set(bpy.data.objects)
    before_actions = set(bpy.data.actions)
    before_arms = set(bpy.data.armatures)
    before_meshes = set(bpy.data.meshes)
    prev_scene_fps = scene.render.fps

    src_arm, added_objs = import_motion_source(src_path)
    new_actions = [a for a in bpy.data.actions if a not in before_actions]
    try:
        if src_arm is None:
            return None, None, 0, {"error": f"No armature in {src_path}"}
        src_action = _pick_imported_action(src_arm, new_actions, wanted_name=wanted_clip_name)
        if src_action is None:
            return None, None, 0, {"error": f"No animation action in {src_path}"}

        ad = safe_assign_action(src_arm, src_action)
        ad.use_nla = False
        scene.render.fps = prev_scene_fps

        f_start_raw, f_end_raw = src_action.frame_range
        bvh_fps = _read_bvh_fps(src_path)
        src_fps = float(clip.get("sourceFps") or bvh_fps or 30.0)
        if src_fps < 5.0 or src_fps > 240.0:
            src_fps = 30.0

        if clip.get("trimStart") is not None:
            start_f = float(clip["trimStart"])
        elif clip.get("trimStartSec") is not None:
            start_f = float(f_start_raw) + float(clip["trimStartSec"]) * src_fps
        else:
            start_f = float(f_start_raw)

        if clip.get("trimEnd") is not None:
            end_f = float(clip["trimEnd"])
        elif clip.get("trimEndSec") is not None:
            end_f = float(f_start_raw) + float(clip["trimEndSec"]) * src_fps
        else:
            end_f = float(f_end_raw)

        start_f = max(float(f_start_raw), min(float(f_end_raw), start_f))
        end_f = max(start_f + 1.0, min(float(f_end_raw), end_f))
        speed = max(0.25, min(3.0, float(clip.get("speedScale") or tuning.get("speedScale") or 1.0)))
        if forced_out_len is not None and forced_out_len >= 4:
            schedule = _build_source_frame_schedule(start_f, end_f, int(forced_out_len), timing_curve=None, hitstop_frames=0)
        else:
            raw_dur = max(0.08, (end_f - start_f) / src_fps)
            if clip.get("targetFrames") is not None:
                out_len = max(4, int(round(float(clip["targetFrames"]))))
            elif clip.get("targetDurationSec") is not None:
                out_len = max(4, int(round(float(clip["targetDurationSec"]) * fps)) + 1)
            else:
                out_len = max(4, int(round((raw_dur * fps) / speed)) + 1)
            schedule = _build_source_frame_schedule(
                start_f,
                end_f,
                out_len,
                timing_curve=clip.get("timingCurve"),
                hitstop_frames=clip.get("hitstopFrames") or 0,
                impact_t=clip.get("impactT") if clip.get("impactT") is not None else 0.5,
            )
        n_frames = len(schedule)

        src_map = build_bone_map(src_arm)
        facing_q, facing_deg = _compute_facing_quat(target_arm, tgt_map, src_arm, src_map)
        align_rest = bool(tuning.get("alignRestPose", True))
        rest_align = _compute_rest_align_quats(target_arm, tgt_map, src_arm, src_map, facing_q) if align_rest else {}

        hip_scale = float(tuning.get("hipHeightScaleMul") or 1.0)
        tgt_h = float((anatomy or {}).get("heightM") or 0.0)
        min_leg_span = max(0.02, tgt_h * 0.08) if tgt_h > 0.05 else 0.03
        src_leg = _compute_leg_length(src_arm, src_map, min_span=0.03)
        tgt_leg = _compute_leg_length(target_arm, tgt_map, min_span=min_leg_span)
        if src_leg > 0.02 and tgt_leg > 0.02:
            hip_scale *= max(0.05, min(4.0, tgt_leg / src_leg))

        # Build canonical -> bone mapping including fingers when present on both rigs
        tgt_to_src = {}
        tgt_to_canon = {}
        for canon, tgt_bn in tgt_map.items():
            src_bn = src_map.get(canon)
            if src_bn and tgt_bn not in tgt_to_src:
                tgt_to_src[tgt_bn] = src_bn
                tgt_to_canon[tgt_bn] = canon
        body_matched = len(tgt_to_src)
        finger_matched = 0
        for side in ("l", "r"):
            sf = find_finger_bones(src_arm, side)
            tf = find_finger_bones(target_arm, side)
            for key, tbn in tf.items():
                sbn = sf.get(key)
                if sbn and tbn not in tgt_to_src:
                    tgt_to_src[tbn] = sbn
                    tgt_to_canon[tbn] = f"finger_{side}_{key[0]}_{key[1]}"
                    finger_matched += 1

        if body_matched < 4:
            return None, None, 0, {"error": f"Too few matched bones ({body_matched}) from {src_path}"}

        # Precompute world-space rest rotations (normalized to survive 0.01 FBX scale)
        src_mw_q = _norm_rot_quat(src_arm.matrix_world)
        tgt_mw_q = _norm_rot_quat(target_arm.matrix_world)
        src_rest_w = {
            sbn: (src_mw_q @ _norm_rot_quat(src_arm.data.bones[sbn].matrix_local)).normalized()
            for sbn in set(tgt_to_src.values())
        }
        tgt_rest_w = {
            b.name: (tgt_mw_q @ _norm_rot_quat(b.matrix_local)).normalized()
            for b in target_arm.data.bones
        }

        def bone_depth(bname):
            d = 0
            cur = target_arm.data.bones[bname]
            while cur.parent is not None:
                d += 1
                cur = cur.parent
            return d

        topo_target_bones = sorted((b.name for b in target_arm.data.bones), key=bone_depth)
        src_hips_bn = src_map.get("hips")
        tgt_hips_bn = tgt_map.get("hips")
        src_hips_rest_w = (src_arm.matrix_world @ src_arm.data.bones[src_hips_bn].head_local) if src_hips_bn else Vector((0, 0, 0))

        locs = {tgt_hips_bn: []} if tgt_hips_bn else {}
        quats = {tbn: [] for tbn in tgt_to_src.keys()}
        prev_local_q = {}
        depsgraph = bpy.context.evaluated_depsgraph_get()
        raw_hips_dz = []

        for src_f in schedule:
            fi = int(math.floor(src_f))
            sub = max(0.0, min(0.9999, src_f - fi))
            scene.frame_set(fi, subframe=sub)
            depsgraph.update()

            if src_hips_bn and tgt_hips_bn:
                spb_h = src_arm.pose.bones[src_hips_bn]
                src_cur_w = src_arm.matrix_world @ spb_h.head
                delta_w = facing_q @ ((src_cur_w - src_hips_rest_w) * hip_scale)
                raw_hips_dz.append(delta_w.z)
                locs[tgt_hips_bn].append(delta_w)

            tgt_pose_w = {}
            for tbn in topo_target_bones:
                dbone = target_arm.data.bones[tbn]
                parent_bn = dbone.parent.name if dbone.parent else None
                parent_w = tgt_pose_w[parent_bn] if parent_bn else tgt_mw_q
                parent_rest_w = tgt_rest_w[parent_bn] if parent_bn else tgt_mw_q
                rest_rel = (parent_rest_w.inverted() @ tgt_rest_w[tbn]).normalized()

                sbn = tgt_to_src.get(tbn)
                if sbn is None:
                    tgt_pose_w[tbn] = (parent_w @ rest_rel).normalized()
                    continue

                spb = src_arm.pose.bones[sbn]
                src_cur_w = (src_mw_q @ _norm_rot_quat(spb.matrix)).normalized()
                delta_q = (facing_q @ src_cur_w @ src_rest_w[sbn].inverted() @ facing_q.inverted()).normalized()
                canon = tgt_to_canon.get(tbn, "")
                ra = rest_align.get(canon)
                if ra is not None:
                    desired_w = (delta_q @ ra @ tgt_rest_w[tbn]).normalized()
                else:
                    desired_w = (delta_q @ tgt_rest_w[tbn]).normalized()
                tgt_pose_w[tbn] = desired_w

                cur_rel = (parent_w.inverted() @ desired_w).normalized()
                local_q = (rest_rel.inverted() @ cur_rel).normalized()
                prev_q = prev_local_q.get(tbn)
                if prev_q is not None and prev_q.dot(local_q) < 0.0:
                    local_q = -local_q
                prev_local_q[tbn] = local_q.copy()
                quats[tbn].append(local_q)

        # Apply optional vertical hips offset / aerial lift, then convert world delta -> bone-local space
        hips_off_z = float(clip.get("hipsHeightOffsetM") or tuning.get("hipsHeightOffsetM") or 0.0)
        pose_mode = str(clip.get("poseMode") or tuning.get("poseMode") or "grounded").lower()
        lev_h = float(clip.get("levitationHeightM") if clip.get("levitationHeightM") is not None else (tuning.get("levitationHeightM") or 0.0))
        height_scale = float((anatomy or {}).get("heightScale") or 1.0)
        if pose_mode == "aerial" and lev_h > 0.0 and raw_hips_dz and (min(raw_hips_dz) < 0.35 * height_scale):
            hips_off_z += lev_h
        if tgt_hips_bn and tgt_hips_bn in locs:
            locs[tgt_hips_bn] = [
                world_delta_to_bone_local(target_arm, tgt_hips_bn, Vector((dw.x, dw.y, dw.z + hips_off_z)))
                for dw in locs[tgt_hips_bn]
            ]

        meta = {
            "sourcePath": src_path,
            "srcAction": src_action.name,
            "srcFps": round(src_fps, 2),
            "matchedBodyBones": body_matched,
            "matchedFingerBones": finger_matched,
            "facingYawDeg": facing_deg,
            "hipScale": round(hip_scale, 4),
            "alignedRestBones": sorted(rest_align.keys()),
            "hitstopFrames": int(clip.get("hitstopFrames") or 0) if forced_out_len is None else 0,
        }
        return locs, quats, n_frames, meta
    finally:
        for o in list(bpy.data.objects):
            if o not in before_objs or o in added_objs:
                bpy.data.objects.remove(o, do_unlink=True)
        for a in list(bpy.data.actions):
            if a not in before_actions:
                a.use_fake_user = False
                bpy.data.actions.remove(a, do_unlink=True)
        for ar in list(bpy.data.armatures):
            if ar not in before_arms:
                ar.use_fake_user = False
                bpy.data.armatures.remove(ar, do_unlink=True)
        for m in list(bpy.data.meshes):
            if m not in before_meshes:
                m.use_fake_user = False
                bpy.data.meshes.remove(m, do_unlink=True)
        scene.render.fps = prev_scene_fps


def _apply_grounded_foot_contact(arm_obj, bmap, locs, quats, n_frames, height_scale=1.0):
    """Eliminate constant float/sink mismatch via 10th-percentile foot height while keeping jumps airborne."""
    hips_bn = bmap.get("hips")
    foot_bns = [bmap[k] for k in ("foot_l", "foot_r", "toe_l", "toe_r") if k in bmap]
    if not hips_bn or hips_bn not in locs or not foot_bns or n_frames < 2:
        return 0.0
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = "QUATERNION"
    rest_foot_z = min((arm_obj.matrix_world @ arm_obj.data.bones[bn].head_local).z for bn in foot_bns)
    lowest_z = []
    for idx in range(n_frames):
        for pb in arm_obj.pose.bones:
            pb.location = (0.0, 0.0, 0.0)
            pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        arm_obj.pose.bones[hips_bn].location = locs[hips_bn][idx].copy()
        for bn, seq in quats.items():
            if bn in arm_obj.pose.bones and idx < len(seq):
                arm_obj.pose.bones[bn].rotation_quaternion = seq[idx].copy()
        bpy.context.view_layer.update()
        lz = min((arm_obj.matrix_world @ arm_obj.pose.bones[bn].head).z for bn in foot_bns)
        lowest_z.append(lz)
    for pb in arm_obj.pose.bones:
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
    bpy.context.view_layer.update()

    ordered = sorted(lowest_z)
    p10 = ordered[max(0, min(len(ordered) - 1, int(0.10 * len(ordered))))]
    base_shift = max(-1.5, min(1.5, rest_foot_z - p10))
    tol_z = max(0.002, 0.008 * float(height_scale or 1.0))
    max_lift = max(0.05, 0.35 * float(height_scale or 1.0))
    for idx in range(n_frames):
        shift = base_shift
        if lowest_z[idx] + shift < rest_foot_z - tol_z:
            shift += min(max_lift, (rest_foot_z - tol_z) - (lowest_z[idx] + shift))
        if abs(shift) > 1e-4:
            locs[hips_bn][idx] = locs[hips_bn][idx] + world_delta_to_bone_local(arm_obj, hips_bn, (0.0, 0.0, shift))
    return round(base_shift, 4)


def _apply_additive_bone_offsets(bmap, quats, n_frames, additive_deg, weight=1.0):
    if not isinstance(additive_deg, dict) or not additive_deg:
        return 0
    w = max(0.0, min(2.0, float(weight)))
    count = 0
    for k, vals in additive_deg.items():
        if not isinstance(vals, (list, tuple)) or len(vals) < 3:
            continue
        canon = canonicalize_bone(k) or str(k).strip().lower()
        bn = bmap.get(canon)
        if not bn or bn not in quats:
            continue
        dq = Euler((math.radians(float(vals[0]) * w), math.radians(float(vals[1]) * w), math.radians(float(vals[2]) * w)), "XYZ").to_quaternion()
        quats[bn] = [(q @ dq).normalized() for q in quats[bn][:n_frames]]
        count += 1
    return count


def _apply_retarget_secondary_wind(arm_obj, quats, n_frames, wind_strength):
    sec_keywords = ("hair", "pony", "skirt", "ribbon", "cloth", "cape", "coat", "sleeve", "scarf")
    env = max(0.0, min(2.0, float(wind_strength)))
    if env <= 0.05:
        return
    for b in arm_obj.data.bones:
        low = b.name.lower()
        if b.name in quats or not any(k in low for k in sec_keywords):
            continue
        depth = 0
        cur = b.parent
        while cur is not None and any(k in cur.name.lower() for k in sec_keywords):
            depth += 1
            cur = cur.parent
        seed = sum(ord(ch) for ch in b.name) * 0.37
        gain = min(1.25, 0.32 + 0.22 * depth)
        seq = []
        for idx in range(n_frames):
            phase = (2.0 * math.pi * idx) / max(1, n_frames - 1)
            wave = math.sin(phase * 2.0 - depth * 0.65 + seed)
            swirl = math.cos(phase * 2.0 - depth * 0.50 + seed * 0.7)
            seq.append(Euler((env * gain * (-0.18 - 0.10 * wave), env * gain * 0.08 * swirl, env * gain * 0.12 * swirl), "XYZ").to_quaternion())
        quats[b.name] = seq


def retarget_external_clip(target_arm, clip, fps, tuning, weapon_glb="", weapon_cfg=None, anatomy=None):
    weapon_cfg = weapon_cfg if isinstance(weapon_cfg, dict) else {}
    tgt_map = build_bone_map(target_arm)
    if anatomy is None:
        anatomy = measure_character_anatomy(target_arm, tgt_map, clip.get("bodyProportion") or tuning.get("bodyProportion") or "auto")
    src_path = str(clip.get("sourcePath") or "").strip()
    if not src_path or not os.path.exists(src_path):
        clip["_retargetMeta"] = {"fallbackToProcedural": True, "fallbackReason": "sourcePath_missing"}
        return synthesize_procedural_clip(target_arm, clip, fps, tuning, weapon_glb=weapon_glb, weapon_cfg=weapon_cfg, anatomy=anatomy)

    for pb in target_arm.pose.bones:
        pb.rotation_mode = "QUATERNION"

    locs, quats, out_len, rmeta = _sample_source_to_target(
        target_arm, tgt_map, src_path, clip, fps, tuning, wanted_clip_name=str(clip.get("sourceClipName") or ""), anatomy=anatomy
    )
    if locs is None or quats is None or out_len < 2:
        clip["_retargetMeta"] = {"fallbackToProcedural": True, "fallbackReason": rmeta.get("error", "retarget_failed")}
        return synthesize_procedural_clip(target_arm, clip, fps, tuning, weapon_glb=weapon_glb, weapon_cfg=weapon_cfg, anatomy=anatomy)

    # Optional upper/lower-body splicing (e.g., locomotion base + casting/slash upper body)
    upper_path = str(clip.get("upperBodySourcePath") or "").strip()
    spliced_bones = 0
    if upper_path and os.path.exists(upper_path):
        u_clip = dict(clip)
        u_clip["sourceClipName"] = str(clip.get("upperBodyClipName") or "")
        u_clip["trimStart"] = clip.get("upperBodyTrimStart")
        u_clip["trimEnd"] = clip.get("upperBodyTrimEnd")
        u_clip["hipsHeightOffsetM"] = 0.0
        u_locs, u_quats, u_len, u_meta = _sample_source_to_target(
            target_arm, tgt_map, upper_path, u_clip, fps, tuning, forced_out_len=out_len, wanted_clip_name=u_clip["sourceClipName"]
        )
        if u_quats and u_len == out_len:
            u_w = max(0.0, min(1.0, float(clip.get("upperBodyWeight") if clip.get("upperBodyWeight") is not None else 1.0)))
            upper_bns = {tgt_map[c] for c in UPPER_BODY_CANONS if c in tgt_map}
            for side in ("l", "r"):
                upper_bns.update(find_finger_bones(target_arm, side).values())
            for bn in upper_bns:
                if bn not in u_quats:
                    continue
                if bn in quats and u_w < 0.999:
                    blended = []
                    for i in range(out_len):
                        qa = quats[bn][i]
                        qb = u_quats[bn][i].copy()
                        if qa.dot(qb) < 0.0:
                            qb = -qb
                        blended.append(qa.slerp(qb, u_w).normalized())
                    quats[bn] = blended
                else:
                    quats[bn] = list(u_quats[bn])
                spliced_bones += 1
            rmeta["upperBodySplice"] = {"sourcePath": upper_path, "weight": u_w, "bones": spliced_bones, "srcAction": u_meta.get("srcAction", "")}

    additive_count = _apply_additive_bone_offsets(
        tgt_map, quats, out_len, clip.get("additiveBonesDeg") or tuning.get("additiveBonesDeg"), clip.get("additiveWeight", 1.0)
    )
    if additive_count:
        rmeta["additiveBones"] = additive_count

    pose_mode = str(clip.get("poseMode") or tuning.get("poseMode") or "grounded").lower()
    if pose_mode == "grounded" and bool(tuning.get("groundFootContact", True)):
        rmeta["groundShiftZ"] = _apply_grounded_foot_contact(target_arm, tgt_map, locs, quats, out_len, height_scale=float(anatomy.get("heightScale") or 1.0))

    frames = list(range(1, out_len + 1))
    is_loop = bool(clip.get("loop", False))
    root_mode = str(clip.get("rootMotion") or "in_place").lower()
    dur_sec = out_len / float(max(1, fps))
    default_grip = str(clip.get("gripStyle") or weapon_cfg.get("gripStyle") or ("standard_fist" if (weapon_glb or weapon_cfg.get("enabled")) else "")).strip().lower()
    default_off_grip = str(clip.get("offhandGripStyle") or weapon_cfg.get("offhandGripStyle") or (default_grip if default_grip in ("two_hand_sword", "polearm_wide") else "")).strip().lower()
    socket_events, primary_sock = resolve_socket_events(weapon_cfg, [], clip, dur_sec)
    primary_side = "l" if primary_sock == "left_hand" else "r"
    off_side = "r" if primary_side == "l" else "l"
    weapon_active = bool(weapon_glb) or bool(weapon_cfg.get("enabled")) or bool(default_grip in GRIP_STYLE_PRESETS)

    clearance_stats = _apply_body_clearance_pass(
        target_arm, tgt_map, locs, quats, out_len, anatomy, tuning,
        weapon_active=weapon_active, weapon_cfg=weapon_cfg, primary_sock=primary_sock, is_loop=is_loop,
    )
    rmeta["clearance"] = clearance_stats

    fingers_posed = 0
    offhand_ik_applied = False
    if weapon_active:
        fingers_posed += apply_grip_preset_to_quats(target_arm, quats, out_len, primary_side, [default_grip] * out_len)
        if default_off_grip in GRIP_STYLE_PRESETS:
            fingers_posed += apply_grip_preset_to_quats(target_arm, quats, out_len, off_side, [default_off_grip] * out_len)
        if default_grip in ("two_hand_sword", "polearm_wide") or bool(weapon_cfg.get("offhandIk")) or bool(weapon_cfg.get("offhandSocket")):
            offhand_ik_applied = solve_offhand_ik_pass(
                target_arm, tgt_map, out_len, locs, quats, weapon_glb, weapon_cfg, default_grip, socket_events, primary_sock, anatomy=anatomy
            )

    disable_sec_wind = bool(tuning.get("disableSecondaryWind")) or str(clip.get("secondaryPhysics") or "").strip().lower() == "none"
    if not disable_sec_wind:
        w_str = float(clip.get("windStrength") or (0.85 if pose_mode == "aerial" else 0.0))
        if w_str > 0.05:
            _apply_retarget_secondary_wind(target_arm, quats, out_len, w_str)

    clip["_retargetMeta"] = rmeta
    clip["_weaponMeta"] = {
        "weaponActive": weapon_active,
        "gripStyle": default_grip,
        "offhandGripStyle": default_off_grip,
        "primarySocket": primary_sock,
        "socketEvents": socket_events if weapon_active else [],
        "fingersPosedCount": fingers_posed,
        "wristClampedFrames": 0,
        "offhandIkApplied": offhand_ik_applied,
        "secondaryWindSkipped": disable_sec_wind,
        "clearance": clearance_stats,
    }
    smooth_and_loop_samples(
        locs,
        quats,
        int(tuning.get("smoothWindowFrames", 3)),
        is_loop,
        int(tuning.get("loopBlendFrames", 6)),
    )
    apply_root_motion_policy(target_arm, tgt_map, locs, root_mode)
    return write_samples_to_action(target_arm, clip["id"], frames, locs, quats), out_len


def push_to_nla(arm_obj, action, slot, clip_name):
    ad = arm_obj.animation_data or arm_obj.animation_data_create()
    ad.use_nla = True
    track = ad.nla_tracks.new()
    track.name = clip_name
    f_start = int(round(action.frame_range[0])) if action.frame_range[1] > action.frame_range[0] else 1
    strip = track.strips.new(clip_name, f_start, action)
    if bpy.app.version >= (4, 4, 0) and slot is not None and getattr(strip, "action_slot", None) != slot:
        strip.action_slot_handle = slot.handle
    track.mute = False
    return track


def main():
    args = parse_args()
    with open(args.config, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    char_path = cfg.get("characterModelPath") or ""
    target_skeleton = str(cfg.get("targetSkeleton") or "auto").strip().lower()
    custom_map_path = cfg.get("skeletonMapPath") or ""
    fps = int(cfg.get("fps") or 30)
    tuning = dict(cfg.get("tuning") or {})
    sec_phys = str(cfg.get("secondaryPhysics") or "").strip().lower()
    disable_sec_wind = bool(tuning.get("disableSecondaryWind")) or sec_phys == "none"
    tuning["disableSecondaryWind"] = disable_sec_wind
    weapon_glb = str(cfg.get("weaponGlbPath") or "").strip()
    if weapon_glb and not os.path.isabs(weapon_glb) and not os.path.exists(weapon_glb):
        cand = os.path.abspath(weapon_glb)
        if os.path.exists(cand):
            weapon_glb = cand
    weapon_cfg = cfg.get("weaponConfig") if isinstance(cfg.get("weaponConfig"), dict) else {}
    clips = cfg.get("clips") or [{"id": "idle_default", "category": "idle", "durationSec": 2.0, "loop": True, "rootMotion": "in_place"}]

    custom_map = None
    if target_skeleton == "custom_map" and custom_map_path and os.path.exists(custom_map_path):
        with open(custom_map_path, "r", encoding="utf-8") as mf:
            custom_map = json.load(mf)

    arm_obj = load_character(char_path)
    scene = bpy.context.scene
    scene.render.fps = fps

    need_root = target_skeleton == "ue5_mannequin" or any(str(c.get("rootMotion", "")).lower() == "root_motion" for c in clips)
    ensure_root_bone_if_needed(arm_obj, need_root)
    renamed = rename_skeleton_to_standard(arm_obj, target_skeleton, custom_map=custom_map)

    # Purge any legacy imported actions (e.g. Traveler_Motion) & reset fist shape keys before authoring new clips
    for obj in list(bpy.context.scene.objects):
        if obj.animation_data:
            obj.animation_data_clear()
        if obj.type == "MESH" and obj.data and obj.data.shape_keys:
            if obj.data.shape_keys.animation_data:
                obj.data.shape_keys.animation_data_clear()
            for kb in obj.data.shape_keys.key_blocks:
                if "fist" in kb.name.lower() or "grip" in kb.name.lower():
                    kb.value = 0.0
    for old_act in list(bpy.data.actions):
        bpy.data.actions.remove(old_act, do_unlink=True)
    for pb in arm_obj.pose.bones:
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_mode = "QUATERNION"
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        pb.scale = (1.0, 1.0, 1.0)

    requested_prop = normalize_body_proportion(cfg.get("bodyProportion") or tuning.get("bodyProportion") or "auto")
    tuning["bodyProportion"] = requested_prop
    anatomy = measure_character_anatomy(arm_obj, build_bone_map(arm_obj), requested=requested_prop)

    packed_clips = []
    first_action = None
    first_slot = None
    max_frame = 1

    for clip in clips:
        clip_id = str(clip.get("id") or f"clip_{len(packed_clips) + 1}")
        clip_copy = dict(clip)
        clip_copy["id"] = clip_id
        if clip_copy.get("sourcePath") and os.path.exists(clip_copy["sourcePath"]):
            (action, slot), frame_count = retarget_external_clip(arm_obj, clip_copy, fps, tuning, weapon_glb=weapon_glb, weapon_cfg=weapon_cfg, anatomy=anatomy)
            rm = clip_copy.get("_retargetMeta") or {}
            if rm.get("fallbackToProcedural"):
                mode_used = "procedural"
            elif str(clip_copy.get("acquiredFrom") or "") == "video_to_motion":
                mode_used = "video_to_motion"
            else:
                mode_used = "retarget"
        else:
            (action, slot), frame_count = synthesize_procedural_clip(arm_obj, clip_copy, fps, tuning, weapon_glb=weapon_glb, weapon_cfg=weapon_cfg, anatomy=anatomy)
            mode_used = "procedural"

        push_to_nla(arm_obj, action, slot, clip_id)
        if first_action is None:
            first_action, first_slot = action, slot
        max_frame = max(max_frame, frame_count)
        packed_clips.append({
            "id": clip_id,
            "modeUsed": mode_used,
            "frameCount": frame_count,
            "fps": fps,
            "loop": bool(clip_copy.get("loop", False)),
            "rootMotion": str(clip_copy.get("rootMotion") or "in_place"),
            "fcurveCount": len(get_action_fcurves(action, arm_obj)),
            "retarget": clip_copy.get("_retargetMeta") or {},
            "weapon": clip_copy.get("_weaponMeta") or {},
        })

    if first_action is not None:
        safe_assign_action(arm_obj, first_action, first_slot)
    scene.frame_start = 1
    scene.frame_end = max_frame

    out_blend = os.path.abspath(cfg["outBlend"])
    out_glb = os.path.abspath(cfg["outGlb"])
    out_report = os.path.abspath(cfg["outReport"])
    for p in (out_blend, out_glb, out_report):
        os.makedirs(os.path.dirname(p), exist_ok=True)

    bpy.ops.wm.save_as_mainfile(filepath=out_blend)
    # Note: keep export_optimize_animation_keep_anim_armature default so non-rest constant
    # poses (e.g. steady finger grip curls) are preserved in exported GLB while unkeyed
    # secondary bones (Hair*/Skirt*/Ribbon*) stay untouched at rest (0 varying channels).
    bpy.ops.export_scene.gltf(
        filepath=out_glb,
        export_format="GLB",
        export_yup=True,
        export_skins=True,
        export_animations=True,
        export_animation_mode="NLA_TRACKS",
        export_anim_slide_to_zero=True,
    )

    primary_weapon_meta = next((c["weapon"] for c in packed_clips if c.get("weapon", {}).get("weaponActive")), {})
    report = {
        "blenderVersion": ".".join(str(x) for x in bpy.app.version),
        "armatureName": arm_obj.name,
        "boneCount": len(arm_obj.data.bones),
        "targetSkeleton": target_skeleton,
        "bodyProportion": anatomy.get("bodyType", "adult"),
        "anatomy": {k: v for k, v in anatomy.items() if k != "armLen"},
        "renamedBones": renamed,
        "fps": fps,
        "disableSecondaryWind": disable_sec_wind,
        "weaponMetadata": primary_weapon_meta,
        "socketEvents": primary_weapon_meta.get("socketEvents", []),
        "clips": packed_clips,
        "outBlend": out_blend,
        "outGlb": out_glb,
    }
    with open(out_report, "w", encoding="utf-8") as rf:
        json.dump(report, rf, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
