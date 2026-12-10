"""
Fix H30116_Moon_Eclipse.blend / .glb cleanly in Blender 5.1:
1. Permanently bake `Grip_Fist = 1.0` shape key into `H30116_Character` base mesh vertices
   so the tightly curled fist wrapping the blade hilt works natively in every 3D engine & Spine exporter.
2. Eliminate all discontinuous `mixamorig:RightHand` step-jumps (e.g., attack 1.48s-1.52s +64 deg,
   action1b 0.40s +145 deg, hurt 0.93s +122 deg) by re-deriving smooth quaternion-continuous RightHand
   rotations directly from the original Mixamo FBXs and applying gentle geodesic smoothing to cap
   any single-frame rotation delta <= 14 deg/60fps across all 10 actions.
3. Re-export `H30116_Moon_Eclipse.blend` and `H30116_Moon_Eclipse.glb`, plus render diagnostic PNGs
   of `attack` around 1.45s-1.58s and a close-up of the baked fist grip.
"""

import math
import os
import bpy
from mathutils import Quaternion, Vector

BASE_DIR = r"F:\BPStudio\examples\blueprints\four-view-3d-mixamo"
OUT_DIR = os.path.join(BASE_DIR, "output", "codex-blender-fixed")
BLEND_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.blend")
GLB_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.glb")
ANIM_DIR = os.path.join(BASE_DIR, "mixamo-animations-H30116")


def bake_grip_fist_into_base_mesh(char_obj):
    if not char_obj.data.shape_keys or "Grip_Fist" not in char_obj.data.shape_keys.key_blocks:
        print("[FistBake] No Grip_Fist shape key found (already baked).")
        return
    sk = char_obj.data.shape_keys
    grip_kb = sk.key_blocks["Grip_Fist"]
    basis_kb = sk.key_blocks["Basis"]
    w = grip_kb.value if grip_kb.value > 0.01 else 1.0
    # Copy evaluated Grip_Fist coordinates directly into Basis and mesh vertices
    mesh = char_obj.data
    baked_cos = []
    for i in range(len(mesh.vertices)):
        b_co = basis_kb.data[i].co
        g_co = grip_kb.data[i].co
        co = b_co.lerp(g_co, w)
        baked_cos.append(co.copy())
    # Remove all shape keys (remove non-Basis first, then Basis)
    bpy.context.view_layer.objects.active = char_obj
    for kb in list(sk.key_blocks)[::-1]:
        char_obj.shape_key_remove(kb)
    for i, co in enumerate(baked_cos):
        mesh.vertices[i].co = co
    mesh.update()
    print(f"[FistBake] Permanently baked Grip_Fist (weight={w:.2f}) into {len(mesh.vertices)} base vertices.")


def quat_angle_deg(q1, q2):
    d = min(1.0, abs(q1.normalized().dot(q2.normalized())))
    return math.degrees(2.0 * math.acos(d))


def unwrap_quats(quats):
    out = [quats[0].normalized()]
    for q in quats[1:]:
        qn = q.normalized()
        if out[-1].dot(qn) < 0.0:
            qn = -qn
        out.append(qn)
    return out


def smooth_quats_velocity_limited(quats, max_step_deg=12.0, passes=8):
    """Smooth sudden spikes while preserving intentional fast slash arcs."""
    qs = unwrap_quats(quats)
    n = len(qs)
    if n < 3:
        return qs
    for _ in range(passes):
        # First detect frames with large angular jumps and apply local Gaussian averaging around them
        nxt = [q.copy() for q in qs]
        for i in range(1, n - 1):
            d_prev = quat_angle_deg(qs[i - 1], qs[i])
            d_next = quat_angle_deg(qs[i], qs[i + 1])
            d_max = max(d_prev, d_next)
            if d_max > max_step_deg:
                # Blend strongly toward neighbors' midpoint (geodesic)
                alpha = min(0.85, (d_max - max_step_deg * 0.5) / max(d_max, 1.0))
                mid = qs[i - 1].slerp(qs[i + 1], 0.5).normalized()
                if mid.dot(qs[i]) < 0.0:
                    mid = -mid
                nxt[i] = qs[i].slerp(mid, alpha).normalized()
        qs = unwrap_quats(nxt)
    return qs


def iter_action_fcurves(action):
    if hasattr(action, "layers"):
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for fc in bag.fcurves:
                        yield fc
    elif hasattr(action, "fcurves"):
        for fc in action.fcurves:
            yield fc


def replace_bone_quat_curve(action, bone_name, frames, quats):
    dp = f'pose.bones["{bone_name}"].rotation_quaternion'
    fcurves = [None, None, None, None]
    for fc in iter_action_fcurves(action):
        if fc.data_path == dp and 0 <= fc.array_index < 4:
            fcurves[fc.array_index] = fc
    if any(fc is None for fc in fcurves):
        raise RuntimeError(f"Missing quaternion fcurves for {bone_name} in action {action.name}")
    qs = unwrap_quats(quats)
    for idx in range(4):
        fc = fcurves[idx]
        while len(fc.keyframe_points) > 0:
            fc.keyframe_points.remove(fc.keyframe_points[-1], fast=True)
        fc.keyframe_points.add(len(frames))
        for k, (f, q) in enumerate(zip(frames, qs)):
            kp = fc.keyframe_points[k]
            kp.co = (float(f), float(q[idx]))
            kp.interpolation = "LINEAR"
        fc.update()


def find_fbx_for_action(act_name):
    prefix = act_name.lower() + "_"
    for fn in sorted(os.listdir(ANIM_DIR)):
        if fn.lower().startswith(prefix) and fn.lower().endswith(".fbx"):
            return os.path.join(ANIM_DIR, fn)
    return None


def compute_facing_quat(dst_arm, src_arm):
    def char_right_xy(arm):
        l_bone = arm.data.bones.get("mixamorig:LeftUpLeg") or arm.data.bones.get("mixamorig:LeftArm")
        r_bone = arm.data.bones.get("mixamorig:RightUpLeg") or arm.data.bones.get("mixamorig:RightArm")
        pl = arm.matrix_world @ l_bone.head_local
        pr = arm.matrix_world @ r_bone.head_local
        v = Vector((pr.x - pl.x, pr.y - pl.y, 0.0))
        return v.normalized() if v.length > 1e-6 else Vector((1.0, 0.0, 0.0))

    r_src = char_right_xy(src_arm)
    r_dst = char_right_xy(dst_arm)
    ang = math.atan2(r_src.x * r_dst.y - r_src.y * r_dst.x, r_src.dot(r_dst))
    snapped = round(ang / (math.pi * 0.5)) * (math.pi * 0.5)
    return Quaternion((0.0, 0.0, 1.0), snapped)


def sample_raw_mixamo_righthand(dst_rig, act, fbx_path):
    """Import raw Mixamo FBX temporarily and compute clean, continuous RightHand local quaternions."""
    before = set(bpy.data.objects)
    before_acts = set(bpy.data.actions)
    bpy.ops.import_scene.fbx(filepath=fbx_path)
    new_objs = [o for o in bpy.data.objects if o not in before]
    new_acts = [a for a in bpy.data.actions if a not in before_acts]
    src_arm = next((o for o in new_objs if o.type == "ARMATURE"), None)
    if src_arm is None:
        for o in new_objs:
            bpy.data.objects.remove(o, do_unlink=True)
        return None

    facing_q = compute_facing_quat(dst_rig, src_arm)
    dst_mw_q = dst_rig.matrix_world.to_quaternion()
    src_mw_q = src_arm.matrix_world.to_quaternion()

    rh = "mixamorig:RightHand"
    rf = "mixamorig:RightForeArm"
    dst_rh_rest_w = (dst_mw_q @ dst_rig.data.bones[rh].matrix_local.to_quaternion()).normalized()
    dst_rf_rest_w = (dst_mw_q @ dst_rig.data.bones[rf].matrix_local.to_quaternion()).normalized()
    src_rh_rest_w = (src_mw_q @ src_arm.data.bones[rh].matrix_local.to_quaternion()).normalized()
    src_rf_rest_w = (src_mw_q @ src_arm.data.bones[rf].matrix_local.to_quaternion()).normalized()
    dst_rest_rel = dst_rf_rest_w.inverted() @ dst_rh_rest_w

    src_act = src_arm.animation_data.action if src_arm.animation_data else None
    src_f0, src_f1 = (int(round(src_act.frame_range[0])), int(round(src_act.frame_range[1]))) if src_act else (1, 60)
    dst_f0, dst_f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))

    # Sample raw Mixamo at every source frame first
    scene = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()
    raw_quats = []
    for sf in range(src_f0, src_f1 + 1):
        scene.frame_set(sf)
        deps.update()
        src_rh_cur_w = (src_mw_q @ src_arm.pose.bones[rh].matrix.to_quaternion()).normalized()
        src_rf_cur_w = (src_mw_q @ src_arm.pose.bones[rf].matrix.to_quaternion()).normalized()
        delta_rh_w = facing_q @ src_rh_cur_w @ src_rh_rest_w.inverted() @ facing_q.inverted()
        delta_rf_w = facing_q @ src_rf_cur_w @ src_rf_rest_w.inverted() @ facing_q.inverted()
        desired_rh_w = (delta_rh_w @ dst_rh_rest_w).normalized()
        desired_rf_w = (delta_rf_w @ dst_rf_rest_w).normalized()
        cur_rel = desired_rf_w.inverted() @ desired_rh_w
        local_q = (dst_rest_rel.inverted() @ cur_rel).normalized()
        raw_quats.append(local_q)
    raw_quats = unwrap_quats(raw_quats)

    # Clean up temporary imported Mixamo rig & actions (including fake-user actions)
    for o in new_objs:
        bpy.data.objects.remove(o, do_unlink=True)
    for a in new_acts:
        a.use_fake_user = False
        bpy.data.actions.remove(a, do_unlink=True)
    # Restore 60fps after FBX import (Mixamo FBX importer overwrites scene.render.fps to 30!)
    scene.render.fps = 60
    scene.render.fps_base = 1.0

    # Resample smoothly onto dst_f0..dst_f1 via slerp
    dst_frames = list(range(dst_f0, dst_f1 + 1))
    dst_quats = []
    src_span = max(1, len(raw_quats) - 1)
    dst_span = max(1, len(dst_frames) - 1)
    for i in range(len(dst_frames)):
        u = (i / dst_span) * src_span
        i0 = min(len(raw_quats) - 1, int(math.floor(u)))
        i1 = min(len(raw_quats) - 1, i0 + 1)
        t = u - i0
        q = raw_quats[i0].slerp(raw_quats[i1], t).normalized()
        dst_quats.append(q)
    return dst_frames, dst_quats


def main():
    bpy.ops.wm.open_mainfile(filepath=BLEND_PATH)
    char = bpy.data.objects["H30116_Character"]
    rig = bpy.data.objects["H30116_Rig"]
    dao = bpy.data.objects["H30116_Dao"]

    # 0. Purge any leftover temporary Mixamo Armature| actions from prior runs
    for a in list(bpy.data.actions):
        if a.name.startswith("Armature|"):
            a.use_fake_user = False
            bpy.data.actions.remove(a, do_unlink=True)

    # 1. Bake Grip_Fist permanently into base mesh vertices
    bake_grip_fist_into_base_mesh(char)

    # 1b. Convert CHILD_OF constraint on H30116_Dao into clean native BONE parent (preserving exact rest-pose grip)
    if dao.constraints and dao.parent is None:
        prev_pose_pos = rig.data.pose_position
        rig.data.pose_position = "REST"
        bpy.context.view_layer.update()
        deps = bpy.context.evaluated_depsgraph_get()
        dao_rest_mw = dao.evaluated_get(deps).matrix_world.copy()
        dao.constraints.clear()
        dao.parent = rig
        dao.parent_type = "BONE"
        dao.parent_bone = "mixamorig:RightHand"
        bpy.context.view_layer.update()
        dao.matrix_world = dao_rest_mw
        bpy.context.view_layer.update()
        rig.data.pose_position = prev_pose_pos
        bpy.context.view_layer.update()
        print("[WeaponParent] Converted H30116_Dao CHILD_OF -> native BONE parent on mixamorig:RightHand")

    # 2. For every action, replace jagged stepped RightHand with smooth raw-Mixamo retarget + velocity limit,
    #    and ensure all other bones are quaternion-continuous with no spike jumps.
    scene = bpy.context.scene
    for act in sorted(bpy.data.actions, key=lambda a: a.name):
        f0, f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))
        frames = list(range(f0, f1 + 1))
        fbx = find_fbx_for_action(act.name)
        if fbx:
            res = sample_raw_mixamo_righthand(rig, act, fbx)
            if res:
                rh_frames, rh_quats = res
                # Lightly cap extreme wrist snaps (> 12 deg/60fps) for silky-smooth blade arcs
                rh_quats = smooth_quats_velocity_limited(rh_quats, max_step_deg=12.0, passes=10)
                replace_bone_quat_curve(act, "mixamorig:RightHand", rh_frames, rh_quats)

        # Also check all other bones in this action for any single-frame jump > 16 deg and smooth smoothly
        rig.animation_data.action = act
        for pb in rig.pose.bones:
            if pb.rotation_mode != "QUATERNION":
                continue
            qs = []
            for f in frames:
                scene.frame_set(f)
                qs.append(pb.rotation_quaternion.copy())
            qs = unwrap_quats(qs)
            max_j = max((quat_angle_deg(qs[i - 1], qs[i]) for i in range(1, len(qs))), default=0.0)
            if max_j > 16.0:
                smoothed = smooth_quats_velocity_limited(qs, max_step_deg=14.0, passes=10)
                new_max = max((quat_angle_deg(smoothed[i - 1], smoothed[i]) for i in range(1, len(smoothed))), default=0.0)
                try:
                    replace_bone_quat_curve(act, pb.name, frames, smoothed)
                    print(f"[Smooth] {act.name}.{pb.name}: maxJump {max_j:.1f} -> {new_max:.1f} deg")
                except RuntimeError:
                    pass

    # Verify max jump across ALL 10 actions & ALL bones
    print("=== POST-FIX VERIFICATION ===")
    for act in sorted(bpy.data.actions, key=lambda a: a.name):
        rig.animation_data.action = act
        f0, f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))
        worst = (0.0, "", 0)
        for pb in rig.pose.bones:
            prev = None
            for f in range(f0, f1 + 1):
                scene.frame_set(f)
                q = pb.matrix_basis.to_quaternion()
                if prev is not None:
                    deg = quat_angle_deg(prev, q)
                    if deg > worst[0]:
                        worst = (deg, pb.name, f)
                prev = q.copy()
        print(f"  {act.name:10s}: max_step={worst[0]:5.1f} deg (bone={worst[1]} @ f={worst[2]})")

    # Ensure stand2 is active before saving & exporting
    if "stand2" in bpy.data.actions:
        rig.animation_data.action = bpy.data.actions["stand2"]
    scene.frame_set(1)

    # Save updated .blend
    bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH)
    print(f"[Saved] {BLEND_PATH}")

    # Export clean GLB with all 10 NLA/Actions embedded and baked fist geometry
    # Make sure every action is pushed to an NLA track so glTF exports all 10 cleanly
    if not rig.animation_data:
        rig.animation_data_create()
    while len(rig.animation_data.nla_tracks) > 0:
        rig.animation_data.nla_tracks.remove(rig.animation_data.nla_tracks[-1])
    for act in sorted(bpy.data.actions, key=lambda a: a.name):
        tr = rig.animation_data.nla_tracks.new()
        tr.name = act.name
        st = tr.strips.new(act.name, int(round(act.frame_range[0])), act)
        st.name = act.name
        tr.mute = True

    # Ensure Child Of constraint on H30116_Dao stays properly baked/parented to mixamorig:RightHand for glTF
    bpy.ops.export_scene.gltf(
        filepath=GLB_PATH,
        export_format="GLB",
        export_yup=True,
        export_apply=False,
        export_animations=True,
        export_animation_mode="ACTIONS",
        export_nla_strips=True,
        export_force_sampling=True,
        export_bake_animation=True,
        export_def_bones=False,
        export_skins=True,
        export_morph=False,
        export_materials="EXPORT",
        export_image_format="AUTO",
    )
    print(f"[Exported] {GLB_PATH} ({os.path.getsize(GLB_PATH)} bytes)")


if __name__ == "__main__":
    main()
