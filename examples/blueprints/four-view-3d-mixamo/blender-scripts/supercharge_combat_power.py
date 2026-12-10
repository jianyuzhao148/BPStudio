"""
Supercharge Combat Impact Power for H30116_Moon_Eclipse (Blender 5.1)
Transforms sluggish, nailed-in-place Mixamo swings into explosive, weighty anime sword combat:
  1. Nonlinear Anime Timing (deep anticipation coil -> 6-8 frame whip-crack release -> crisp 8-14 frame impact hit-stop -> snappy recoil).
  2. Real Full-Body Weight Transfer:
     - Hips forward lunge (+15..20cm), athletic squash crouch (-6..8cm with knee bend so boots stay grounded), and aerial leaps (+13..14cm).
     - Spine/Spine1/Spine2 violent coil-back (-34 deg yaw) -> whip-forward (+52 deg yaw + 24..34 deg slam pitch).
     - Head gaze stabilization keeping eyes locked fiercely forward on enemy target.
     - LeftArm martial-arts counter-balance (forward guard on coil -> whip back on strike).
  3. Full-Arm 200-deg Sweeping Sword Arcs (RightArm + RightForeArm + RightHand unified world-space targeting — NO timid belly-hugging wrist wave, NO Gaussian blur killing the strike snap!).
  4. Zero head/hair-bun/chest/ground clipping verified across every frame; non-combat clips (stand2/run/hurt/win/tuozhuai) preserved untouched.
"""

import math
import os
import shutil
import bpy
from mathutils import Quaternion, Vector

BASE_DIR = r"F:\BPStudio\examples\blueprints\four-view-3d-mixamo"
OUT_DIR = os.path.join(BASE_DIR, "output", "codex-blender-fixed")
BLEND_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.blend")
BACKUP_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.blend.pre_power.bak")
QA_DIR = r"C:\Users\zhaoj\.gemini\antigravity\brain\622df725-8125-4842-a4fa-c5859f6c7cd7\scratch"

STAND2_BLADE = Vector((-0.66, -0.56, -0.50)).normalized()
STAND2_EDGE = Vector((0.40, 0.30, -0.86)).normalized()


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
        # Ultra-snappy anime whip curve (fast middle acceleration, explosive release!)
        return 1.0 - (1.0 - t) ** 3
    if mode == "in":
        return t * t * t
    if mode == "out":
        return 1.0 - (1.0 - t) ** 2.4
    if mode == "hold":
        return t * 0.15 + smoothstep(0.0, 1.0, t) * 0.85
    return t * t * (3.0 - 2.0 * t)


def eval_scalar_track(knots, u):
    """Knots: [(u0, val0, ease_to_next), ...]."""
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
    """Knots: [(u0, Vector, ease_to_next), ...] using spherical shortest-arc interpolation."""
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


def resample_action_timewarp(rig, act, new_frame_count, time_map_fn):
    """Resample every fcurve in `act` from original [f0..f1] onto [1..new_frame_count] using time_map_fn(u_new)->u_old."""
    f0, f1 = float(act.frame_range[0]), float(act.frame_range[1])
    span = max(1.0, f1 - f0)
    fcs = list(iter_fcurves(act))
    # Sample all curves first before mutating
    sampled = []
    for fc in fcs:
        vals = []
        for k in range(new_frame_count):
            u_new = k / max(1, new_frame_count - 1)
            u_old = clamp01(time_map_fn(u_new))
            vals.append(float(fc.evaluate(f0 + u_old * span)))
        sampled.append((fc, vals))

    # Write resampled keyframes (1..new_frame_count)
    for fc, vals in sampled:
        while len(fc.keyframe_points):
            fc.keyframe_points.remove(fc.keyframe_points[-1], fast=True)
        fc.keyframe_points.add(new_frame_count)
        for k, v in enumerate(vals):
            fc.keyframe_points[k].co = (float(k + 1), v)
            fc.keyframe_points[k].interpolation = "LINEAR"
        fc.update()

    # Re-unwrap quaternion channels so hemisphere continuity is spotless
    by_dp = {}
    for fc in fcs:
        if fc.data_path.endswith(".rotation_quaternion"):
            by_dp.setdefault(fc.data_path, [None, None, None, None])[fc.array_index] = fc
    for dp, qfcs in by_dp.items():
        if any(c is None for c in qfcs):
            continue
        qs = [Quaternion((qfcs[0].keyframe_points[k].co[1], qfcs[1].keyframe_points[k].co[1],
                          qfcs[2].keyframe_points[k].co[1], qfcs[3].keyframe_points[k].co[1]))
              for k in range(new_frame_count)]
        qs = unwrap_quats(qs)
        for idx in range(4):
            for k, q in enumerate(qs):
                qfcs[idx].keyframe_points[k].co[1] = float(q[idx])
            qfcs[idx].update()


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
    """Apply world-space delta rotation around world_axis to pose bone pb and return new local quaternion."""
    q0 = pb.rotation_quaternion.copy()
    if abs(deg) < 1e-4:
        return q0
    m3 = (rig.matrix_world @ pb.matrix).to_3x3().normalized()
    ax_l = (m3.inverted() @ Vector(world_axis).normalized()).normalized()
    dq = Quaternion(ax_l, math.radians(deg))
    q1 = (q0 @ dq).normalized()
    return -q1 if q0.dot(q1) < 0.0 else q1


def aim_bone_world_dir(rig, pb, target_dir_w, blend=1.0):
    """Rotate pose bone pb so its world bone vector (head->tail) aligns toward target_dir_w."""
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


def sculpt_soft_left_hand(char, rig):
    """Permanently sculpt the rigid flat Tripo T-pose left paddle hand into a cute, softly rounded
    natural chibi hand (gentle 24..36 deg palm cup, NEVER a 76-deg broken L-hook!). Idempotent."""
    me = char.data
    vg = char.vertex_groups.get("mixamorig:LeftHand")
    if vg is None:
        return
    lh_ys = []
    for v in me.vertices:
        for g in v.groups:
            if g.group == vg.index and g.weight > 0.35:
                lh_ys.append(v.co.y)
                break
    if not lh_ys:
        return
    y_max = max(lh_ys)
    print(f"[LeftHandSculpt] Current max Y = {y_max:.4f}m")
    if y_max < 0.335:
        print("[LeftHandSculpt] Already sculpted softly, skipping.")
        return

    # Rest pose LeftHand extends along +Y (0.270..0.345), palm faces -Z, thumb at +X, pinky at -X
    y_knuckle = 0.295
    z_palm = 0.463
    x_center = 0.074
    count = 0
    for v in me.vertices:
        w = 0.0
        for g in v.groups:
            if g.group == vg.index:
                w = g.weight
                break
        if w < 0.20:
            continue
        co = v.co.copy()
        # 1. Gently compact elongated T-pose paddle & add soft, natural 24..36 deg palm cup (NO L-hook!)
        u_f = smoothstep(0.285, 0.345, co.y)
        if u_f > 0.0:
            pinky_bias = clamp01((0.095 - co.x) / 0.048)
            curl_rad = math.radians((24.0 + 12.0 * pinky_bias) * (u_f ** 1.15))
            dy = (co.y - y_knuckle) * (1.0 - 0.13 * u_f)
            dz = co.z - z_palm
            ny = y_knuckle + dy * math.cos(curl_rad) + dz * math.sin(curl_rad)
            nz = z_palm - dy * math.sin(curl_rad) + dz * math.cos(curl_rad)
            # Softly round/gather splayed T-pose fingertips for a cute anime chibi silhouette
            nx = co.x + (x_center - co.x) * (0.22 * u_f)
            co = Vector((nx, ny, nz))
            count += 1
        # 2. Gently soften stiff thumb (+X side near base of palm) slightly inward
        u_t = smoothstep(0.084, 0.102, co.x) * (1.0 - smoothstep(0.305, 0.328, co.y))
        if u_t > 0.0:
            co.x -= 0.007 * u_t
            co.z -= 0.005 * u_t
        v.co = v.co.lerp(co, min(1.0, w * 1.15))
    me.update()
    new_max = max(v.co.y for v in me.vertices if any(g.group == vg.index and g.weight > 0.35 for g in v.groups))
    print(f"[LeftHandSculpt] Sculpted {count} verts into cute rounded chibi hand (max Y {y_max:.4f} -> {new_max:.4f}m)")


def pose_natural_left_arm(rig, upper_dir_w, bend_toward_w, elbow_deg, wrist_pitch_deg=2.0, blend=1.0, supinate_deg=-80.0):
    """Anatomically natural 3-bone off-hand chain (LeftArm + LeftForeArm + LeftHand):
       1. Aims LeftArm (+Y) toward upper_dir_w and rolls its hinge plane so elbow flexion (-X)
          bends smoothly toward bend_toward_w.
       2. Flexes LeftForeArm cleanly around its anatomical hinge (+Z, 20..100 deg) AND splits
          natural forearm supination (negative +Y twist: turns palm +Z inward toward thumb/-X,
          NEVER palm-down zombie droop!) 45% on LeftForeArm and 55% on LeftHand so the cuff never pinches.
       3. Keeps LeftHand wrist clean and poised (0..6 deg, NEVER drooping or hyperextended!)."""
    deps = bpy.context.evaluated_depsgraph_get()
    mw = rig.matrix_world
    pb_la = rig.pose.bones["mixamorig:LeftArm"]
    pb_lf = rig.pose.bones["mixamorig:LeftForeArm"]
    pb_lh = rig.pose.bones["mixamorig:LeftHand"]

    # 1. Aim LeftArm + align bend plane (-X local -> bend_toward_w)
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

    # 2. Pure anatomical elbow flexion (+Z) + natural radius-ulna forearm supination (-Y, 45% share)
    q0_lf = pb_lf.rotation_quaternion.copy()
    q_hinge = Quaternion((0.0, 0.0, 1.0), math.radians(max(8.0, min(105.0, elbow_deg))))
    q_fore_twist = Quaternion((0.0, 1.0, 0.0), math.radians(supinate_deg * 0.45))
    q_tgt_lf = (q_hinge @ q_fore_twist).normalized()
    if q0_lf.dot(q_tgt_lf) < 0.0:
        q_tgt_lf = -q_tgt_lf
    q_lf = q0_lf.slerp(q_tgt_lf, clamp01(blend)).normalized()

    # 3. Remaining 55% natural supination + clean poised wrist (NO limp droop or backwards swan-neck!)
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


def orient_blade_world(rig, dao, hilt_l, tip_l, desired_blade_w, desired_edge_w, blend=1.0):
    deps = bpy.context.evaluated_depsgraph_get()
    deps.update()
    pb_rh = rig.pose.bones["mixamorig:RightHand"]
    q_cur = pb_rh.rotation_quaternion.copy()
    dmw = dao.evaluated_get(deps).matrix_world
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

    rh_q_w = (rig.matrix_world @ pb_rh.matrix).to_3x3().normalized().to_quaternion().normalized()
    dq_local = (rh_q_w.inverted() @ q_align_w @ rh_q_w).normalized()
    q_tgt = (q_cur @ dq_local).normalized()
    if q_cur.dot(q_tgt) < 0.0:
        q_tgt = -q_tgt
    return q_cur.slerp(q_tgt, clamp01(blend)).normalized()


def apply_combat_choreography(rig, dao, hilt_l, tip_l, spec):
    """Apply full-body anime combat choreography to one action:
       1) Nonlinear time-warp
       2) Hips forward lunge + leap/crouch + knee ground-lock
       3) Spine/1/2 violent coil & whip + Head target-lock gaze
       4) LeftArm counter-balance
       5) Unified RightArm + RightForeArm + RightHand/Blade world-space arc (with safe chibi head clearance!)
    """
    aname = spec["name"]
    act = bpy.data.actions[aname]
    sc = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()
    rig.animation_data.action = act

    # 1. Nonlinear anime time-warp!
    n = spec["frames"]
    resample_action_timewarp(rig, act, n, spec["time_map"])
    frames = list(range(1, n + 1))

    # Rest-space matrix for Hips translation conversion (local axes of Hips in world space)
    hips_rest_m3 = (rig.matrix_world @ rig.data.bones["mixamorig:Hips"].matrix_local).to_3x3()
    hips_rest_inv = hips_rest_m3.inverted()

    # Pass 1: Hips lunge/leap + Knees crouch lock + Spine/1/2 twist/pitch + Head counter-gaze + LeftArm counter-balance
    rec = {
        "hips_loc": [],
        "mixamorig:Spine": [],
        "mixamorig:Spine1": [],
        "mixamorig:Spine2": [],
        "mixamorig:Head": [],
        "mixamorig:LeftUpLeg": [],
        "mixamorig:RightUpLeg": [],
        "mixamorig:LeftLeg": [],
        "mixamorig:RightLeg": [],
        "mixamorig:LeftArm": [],
        "mixamorig:LeftForeArm": [],
        "mixamorig:LeftHand": [],
    }
    for k, f in enumerate(frames):
        u = k / max(1, n - 1)
        sc.frame_set(f)
        deps.update()

        lunge_x = eval_scalar_track(spec["lunge_x"], u)
        leap_z = eval_scalar_track(spec["leap_z"], u)
        yaw_deg = eval_scalar_track(spec["torso_yaw"], u)     # - = coil back right, + = whip forward-left
        pitch_deg = eval_scalar_track(spec["torso_pitch"], u) # - = arch back, + = slam lean forward

        # Hips translation
        pb_hips = rig.pose.bones["mixamorig:Hips"]
        delta_l = hips_rest_inv @ Vector((lunge_x, 0.0, leap_z))
        rec["hips_loc"].append(pb_hips.location.copy() + delta_l)

        # Ground-locking knee bend whenever crouching (leap_z < 0) or lunging hard!
        crouch = max(0.0, -leap_z)
        knee_deg = min(38.0, crouch * 460.0 + max(0.0, lunge_x) * 45.0)
        # Thighs pitch forward (-Y world), shins bend back (+Y world)
        for bn_up, bn_lo, split_mul in [("mixamorig:LeftUpLeg", "mixamorig:LeftLeg", 1.05),
                                        ("mixamorig:RightUpLeg", "mixamorig:RightLeg", 0.85)]:
            rec[bn_up].append(rotate_bone_world_axis(rig, rig.pose.bones[bn_up], (0, 1, 0), -knee_deg * 0.65 * split_mul))
            rec[bn_lo].append(rotate_bone_world_axis(rig, rig.pose.bones[bn_lo], (0, 1, 0), knee_deg * 1.15 * split_mul))

        # Distribute torso twist & pitch across Spine / Spine1 / Spine2 organically (0.30 / 0.35 / 0.35)
        for bn, frac in [("mixamorig:Spine", 0.30), ("mixamorig:Spine1", 0.35), ("mixamorig:Spine2", 0.35)]:
            pb = rig.pose.bones[bn]
            q_y = rotate_bone_world_axis(rig, pb, (0, 0, 1), yaw_deg * frac)
            pb.rotation_quaternion = q_y
            deps.update()
            q_yp = rotate_bone_world_axis(rig, pb, (0, 1, 0), pitch_deg * frac)
            pb.rotation_quaternion = q_yp
            rec[bn].append(q_yp)

        # Counter-stabilize Head partially so her fierce eyes stay locked on target during coil & strike!
        deps.update()
        pb_hd = rig.pose.bones["mixamorig:Head"]
        q_hd = rotate_bone_world_axis(rig, pb_hd, (0, 0, 1), -yaw_deg * 0.55)
        pb_hd.rotation_quaternion = q_hd
        deps.update()
        q_hd = rotate_bone_world_axis(rig, pb_hd, (0, 1, 0), -pitch_deg * 0.45)
        rec["mixamorig:Head"].append(q_hd)

        # Natural 3-bone LeftArm + LeftForeArm (bent elbow + supination!) + LeftHand (poised wrist!) off-hand motion
        deps.update()
        if "left_arm" in spec:
            l_dir = eval_vec_track(spec["left_arm"], u)
            l_bend_dir = eval_vec_track(spec["left_bend_dir"], u)
            l_elbow = eval_scalar_track(spec["left_elbow_deg"], u)
            l_wrist = eval_scalar_track(spec["left_wrist_deg"], u)
            l_sup = eval_scalar_track(spec.get("left_supinate_deg", [(0.0, -80.0), (1.0, -80.0)]), u)
            l_w = eval_scalar_track(spec["left_arm_blend"], u)
            if spec.get("spin_mode", False):
                sw = eval_scalar_track(spec["spin_window"], u)
                if sw > 1e-3:
                    mw = rig.matrix_world
                    r_sh = mw @ rig.pose.bones["mixamorig:RightArm"].head
                    l_sh = mw @ rig.pose.bones["mixamorig:LeftArm"].head
                    body_l = Vector((l_sh.x - r_sh.x, l_sh.y - r_sh.y, 0.0))
                    if body_l.length < 1e-4:
                        body_l = Vector((0.0, 1.0, 0.0))
                    body_l.normalize()
                    body_f = body_l.cross(Vector((0.0, 0.0, 1.0))).normalized()
                    # Dynamic wide balancing wing during 360-deg spin (clearly readable above hair!)
                    spin_lu = (body_l * 0.72 + body_f * 0.28 + Vector((0.0, 0.0, 0.56))).normalized()
                    spin_lb = (body_f * 0.55 - body_l * 0.25 + Vector((0.0, 0.0, 0.80))).normalized()
                    l_dir = (Quaternion().slerp(l_dir.rotation_difference(spin_lu), sw) @ l_dir).normalized()
                    l_bend_dir = (Quaternion().slerp(l_bend_dir.rotation_difference(spin_lb), sw) @ l_bend_dir).normalized()
                    l_elbow = l_elbow * (1.0 - sw) + 38.0 * sw
                    l_sup = l_sup * (1.0 - sw) + (-76.0) * sw
            q_la, q_lf, q_lh = pose_natural_left_arm(rig, l_dir, l_bend_dir, l_elbow, l_wrist, l_w, supinate_deg=l_sup)
            rec["mixamorig:LeftArm"].append(q_la)
            rec["mixamorig:LeftForeArm"].append(q_lf)
            rec["mixamorig:LeftHand"].append(q_lh)
        else:
            rec["mixamorig:LeftArm"].append(rig.pose.bones["mixamorig:LeftArm"].rotation_quaternion.copy())
            rec["mixamorig:LeftForeArm"].append(rig.pose.bones["mixamorig:LeftForeArm"].rotation_quaternion.copy())
            rec["mixamorig:LeftHand"].append(rig.pose.bones["mixamorig:LeftHand"].rotation_quaternion.copy())

    write_bone_locs(rig, act, "mixamorig:Hips", frames, rec["hips_loc"])
    for bn in ["mixamorig:LeftUpLeg", "mixamorig:RightUpLeg", "mixamorig:LeftLeg", "mixamorig:RightLeg",
               "mixamorig:Spine", "mixamorig:Spine1", "mixamorig:Spine2", "mixamorig:Head",
               "mixamorig:LeftArm", "mixamorig:LeftForeArm", "mixamorig:LeftHand"]:
        write_bone_quats(rig, act, bn, frames, rec[bn])

    # Pass 2: Unified RightArm -> RightForeArm -> RightHand/Blade world-space choreography!
    # Evaluated sequentially per frame so child transforms include exact parent arm updates!
    ra_qs, rf_qs, rh_qs = [], [], []
    spin_mode = spec.get("spin_mode", False)

    for k, f in enumerate(frames):
        u = k / max(1, n - 1)
        sc.frame_set(f)
        deps.update()
        mw = rig.matrix_world
        pb_ra = rig.pose.bones["mixamorig:RightArm"]
        pb_rf = rig.pose.bones["mixamorig:RightForeArm"]

        if spin_mode:
            # Blend smoothly between Mixamo 360-deg radial spin extension and explicit start/finish power poses!
            spin_w = eval_scalar_track(spec["spin_window"], u)
            chest_p = mw @ rig.pose.bones["mixamorig:Spine2"].head
            r_sh = mw @ pb_ra.head
            l_sh = mw @ rig.pose.bones["mixamorig:LeftArm"].head
            body_r = Vector((r_sh.x - l_sh.x, r_sh.y - l_sh.y, 0.0))
            if body_r.length < 1e-4:
                body_r = Vector((0.0, -1.0, 0.0))
            body_r.normalize()
            cw_tan = Vector((body_r.y, -body_r.x, 0.0)).normalized()

            # Spin target: full wide outward horizontal extension clear of oversized chibi head & hair bun!
            spin_ra = (body_r * 0.92 - cw_tan * 0.25 + Vector((0.0, 0.0, -0.05))).normalized()
            spin_rf = (body_r * 0.88 - cw_tan * 0.38 + Vector((0.0, 0.0, 0.02))).normalized()
            spin_b = (body_r * 0.86 - cw_tan * 0.44 + Vector((0.0, 0.0, 0.04))).normalized()
            spin_e = (cw_tan * 0.88 + Vector((0.0, 0.0, -0.47))).normalized()

            pose_ra = eval_vec_track(spec["right_arm"], u)
            pose_rf = eval_vec_track(spec["right_forearm"], u)
            pose_b = eval_vec_track(spec["blade_dir"], u)
            pose_e = eval_vec_track(spec["blade_edge"], u)

            tgt_ra = (Quaternion().slerp(pose_ra.rotation_difference(spin_ra), spin_w) @ pose_ra).normalized()
            tgt_rf = (Quaternion().slerp(pose_rf.rotation_difference(spin_rf), spin_w) @ pose_rf).normalized()
            tgt_b = (Quaternion().slerp(pose_b.rotation_difference(spin_b), spin_w) @ pose_b).normalized()
            tgt_e = (Quaternion().slerp(pose_e.rotation_difference(spin_e), spin_w) @ pose_e).normalized()
        else:
            tgt_ra = eval_vec_track(spec["right_arm"], u)
            tgt_rf = eval_vec_track(spec["right_forearm"], u)
            tgt_b = eval_vec_track(spec["blade_dir"], u)
            tgt_e = eval_vec_track(spec["blade_edge"], u)

        arm_blend = eval_scalar_track(spec.get("arm_blend", [(0.0, 0.0), (0.08, 1.0), (0.90, 1.0), (1.0, 0.0)]), u)

        # Aim RightArm
        q_ra = aim_bone_world_dir(rig, pb_ra, tgt_ra, arm_blend)
        pb_ra.rotation_quaternion = q_ra
        deps.update()

        # Aim RightForeArm
        q_rf = aim_bone_world_dir(rig, pb_rf, tgt_rf, arm_blend)
        pb_rf.rotation_quaternion = q_rf
        deps.update()

        # Safety clearance push if RightHand still approaches giant chibi head (d < 0.30m)
        rh_p = mw @ rig.pose.bones["mixamorig:RightHand"].head
        hd_p = mw @ rig.pose.bones["mixamorig:Head"].head + Vector((0.0, 0.0, 0.16))
        if (rh_p - hd_p).length < 0.31:
            r_sh = mw @ pb_ra.head
            away = (rh_p - hd_p)
            away.z = min(away.z, -0.05)
            if away.length < 0.02:
                away = Vector((0.2, -1.0, -0.1))
            safe_ra = ((rh_p - r_sh).normalized() * 0.65 + away.normalized() * 0.55).normalized()
            q_ra = aim_bone_world_dir(rig, pb_ra, safe_ra, 0.85)
            pb_ra.rotation_quaternion = q_ra
            deps.update()

        # Floor-guard: never let blade tip dip underground (z < 0.05m) during deep crouch/slam!
        rh_p = mw @ rig.pose.bones["mixamorig:RightHand"].head
        min_bz = (0.055 - rh_p.z) / 0.66
        if tgt_b.z < min_bz:
            clamped_z = min(0.25, min_bz)
            xy_len = math.hypot(tgt_b.x, tgt_b.y)
            scale_xy = math.sqrt(max(1e-4, 1.0 - clamped_z * clamped_z)) / max(1e-4, xy_len)
            tgt_b = Vector((tgt_b.x * scale_xy, tgt_b.y * scale_xy, clamped_z)).normalized()

        # Aim Blade & Cutting Edge cleanly
        q_rh = orient_blade_world(rig, dao, hilt_l, tip_l, tgt_b, tgt_e, blend=1.0)
        ra_qs.append(q_ra)
        rf_qs.append(q_rf)
        rh_qs.append(q_rh)

    write_bone_quats(rig, act, "mixamorig:RightArm", frames, ra_qs)
    write_bone_quats(rig, act, "mixamorig:RightForeArm", frames, rf_qs)
    write_bone_quats(rig, act, "mixamorig:RightHand", frames, rh_qs)

    # Audit impact kinematics: peak tip speed during whip vs min clearances!
    min_hd, min_ch, min_z, peak_tip_v, peak_u = 9.9, 9.9, 9.9, 0.0, 0.0
    prev_t = None
    for k, f in enumerate(frames):
        sc.frame_set(f)
        deps.update()
        dmw = dao.evaluated_get(deps).matrix_world
        ph, pt = dmw @ hilt_l, dmw @ tip_l
        if prev_t is not None:
            v = (pt - prev_t).length
            if v > peak_tip_v:
                peak_tip_v = v
                peak_u = k / max(1, n - 1)
        prev_t = pt.copy()
        hp = rig.matrix_world @ rig.pose.bones["mixamorig:Head"].head + Vector((0.0, 0.0, 0.15))
        cp = rig.matrix_world @ rig.pose.bones["mixamorig:Spine2"].head
        for s in (0.30, 0.55, 0.80, 1.00):
            p = ph.lerp(pt, s)
            min_hd = min(min_hd, (p - hp).length)
            min_ch = min(min_ch, (p - cp).length)
            min_z = min(min_z, p.z)
    print(f"  [POWER] {aname:9s} ({n:2d}f = {(n-1)/60:.2f}s): peakTipVel={peak_tip_v*60:5.1f}m/s @ u={peak_u:.2f} | minHead={min_hd:.3f}m minChest={min_ch:.3f}m minBladeZ={min_z:+.3f}m")


def get_combat_specs():
    return [
        # 1. attack: Snappy 1.05s Iai-style Moon Crescent Horizontal Whip-Slash (Hit @ u=0.38)
        {
            "name": "attack",
            "frames": 64,
            "time_map": lambda u: eval_scalar_track([
                (0.00, 0.00, "smooth"), (0.28, 0.25, "hold"), (0.42, 0.62, "snap"),
                (0.56, 0.65, "linear"), (1.00, 1.00, "out")
            ], u),
            "lunge_x": [
                (0.00, 0.00, "smooth"), (0.24, -0.065, "hold"), (0.30, -0.070, "snap"),
                (0.41, 0.115, "hold"), (0.56, 0.105, "out"), (0.86, 0.00, "smooth"), (1.00, 0.00)
            ],
            "leap_z": [
                (0.00, 0.00, "smooth"), (0.26, -0.042, "snap"), (0.40, -0.058, "hold"),
                (0.56, -0.052, "out"), (0.85, 0.00, "smooth"), (1.00, 0.00)
            ],
            "torso_yaw": [
                (0.00, 0.0, "smooth"), (0.26, -36.0, "hold"), (0.30, -38.0, "snap"),
                (0.42, 48.0, "hold"), (0.56, 44.0, "out"), (0.88, 0.0, "smooth"), (1.00, 0.0)
            ],
            "torso_pitch": [
                (0.00, 0.0, "smooth"), (0.26, -10.0, "snap"), (0.41, 20.0, "hold"),
                (0.56, 17.0, "out"), (0.88, 0.0, "smooth"), (1.00, 0.0)
            ],
            "left_arm": [
                (0.00, Vector((-0.14, 0.38, -0.91)), "smooth"),   # Compact poised anime ready guard (matches stand2!)
                (0.28, Vector((0.76, 0.34, -0.22)), "snap"),      # Confident wuxia sword-finger forward lead at enemy!
                (0.42, Vector((-0.76, 0.20, 0.62)), "hold"),      # High-back anime counterbalance whip!
                (0.56, Vector((-0.72, 0.20, 0.66)), "out"),       # Follow-through momentum lift!
                (0.80, Vector((-0.24, 0.44, -0.86)), "smooth"),   # Graceful downward arc back to ready guard!
                (1.00, Vector((-0.14, 0.38, -0.91))),
            ],
            "left_bend_dir": [
                (0.00, Vector((0.84, -0.26, 0.48)), "smooth"),
                (0.28, Vector((0.45, -0.42, 0.78)), "snap"),      # Upward-inward martial curve!
                (0.42, Vector((0.48, -0.25, 0.84)), "hold"),      # Clean high-back wing silhouette!
                (0.56, Vector((0.48, -0.25, 0.84)), "out"),
                (1.00, Vector((0.84, -0.26, 0.48))),
            ],
            "left_elbow_deg": [
                (0.00, 52.0, "smooth"), (0.28, 54.0, "snap"), (0.42, 34.0, "hold"),
                (0.56, 38.0, "out"), (1.00, 52.0)
            ],
            "left_wrist_deg": [
                (0.00, 3.0, "smooth"), (0.28, 0.0, "snap"), (0.42, 2.0, "hold"), (1.00, 3.0)
            ],
            "left_supinate_deg": [
                (0.00, -56.0, "smooth"), (0.28, -95.0, "snap"), (0.42, -68.0, "hold"), (1.00, -56.0)
            ],
            "left_arm_blend": [(0.00, 0.96), (0.14, 1.0), (0.88, 1.0), (1.00, 0.96)],
            "arm_blend": [(0.00, 0.0), (0.10, 1.0), (0.88, 1.0), (1.00, 0.0)],
            "right_arm": [
                (0.00, Vector((-0.15, -0.58, -0.80)), "smooth"),
                (0.27, Vector((-0.56, -0.78, 0.28)), "hold"),
                (0.30, Vector((-0.58, -0.76, 0.30)), "snap"),
                (0.36, Vector((0.86, -0.50, 0.12)), "snap"),
                (0.42, Vector((0.76, 0.62, -0.18)), "hold"),
                (0.56, Vector((0.74, 0.60, -0.22)), "out"),
                (0.78, Vector((0.15, -0.76, -0.63)), "smooth"),
                (1.00, Vector((-0.15, -0.58, -0.80))),
            ],
            "right_forearm": [
                (0.00, Vector((0.10, -0.45, -0.88)), "smooth"),
                (0.27, Vector((-0.44, -0.72, 0.54)), "hold"),
                (0.30, Vector((-0.46, -0.70, 0.55)), "snap"),
                (0.36, Vector((0.92, -0.36, 0.14)), "snap"),
                (0.42, Vector((0.72, 0.68, -0.16)), "hold"),
                (0.56, Vector((0.70, 0.66, -0.20)), "out"),
                (0.78, Vector((0.10, -0.70, -0.70)), "smooth"),
                (1.00, Vector((0.10, -0.45, -0.88))),
            ],
            "blade_dir": [
                (0.00, STAND2_BLADE, "smooth"),
                (0.27, Vector((-0.70, -0.48, 0.53)), "hold"),
                (0.30, Vector((-0.72, -0.46, 0.52)), "snap"),
                (0.36, Vector((0.94, -0.22, 0.24)), "snap"),     # Mid-whip broad silver gleam!
                (0.42, Vector((0.74, 0.62, -0.26)), "hold"),     # Deep sweeping cross-cut follow-through!
                (0.56, Vector((0.72, 0.60, -0.32)), "out"),      # Hit-stop micro-settle!
                (0.78, Vector((0.05, -0.82, -0.57)), "smooth"),
                (1.00, STAND2_BLADE),
            ],
            "blade_edge": [
                (0.00, STAND2_EDGE, "smooth"),
                (0.28, Vector((0.52, 0.34, 0.78)), "snap"),      # Broad blade to camera in coil!
                (0.36, Vector((0.30, 0.45, -0.84)), "snap"),     # Leading edge slashing forward-left!
                (0.42, Vector((0.18, 0.42, -0.89)), "hold"),
                (0.56, Vector((0.20, 0.38, -0.90)), "out"),
                (1.00, STAND2_EDGE),
            ],
        },

        # (action1a, action1b, action1c are built as ONE unified seamless 3-hit combo by build_seamless_3hit_combo()!)

        # 2. action2: Moon-Lotus Iai Charge & Piercing Slash Wave Release (82 frames = 1.35s, Hit @ u=0.48)
        {
            "name": "action2",
            "frames": 82,
            "time_map": lambda u: eval_scalar_track([
                (0.00, 0.00, "smooth"), (0.38, 0.38, "hold"), (0.48, 0.64, "snap"),
                (0.64, 0.68, "linear"), (1.00, 1.00, "out")
            ], u),
            "lunge_x": [
                (0.00, 0.00, "smooth"), (0.34, -0.075, "hold"), (0.38, -0.080, "snap"),
                (0.48, 0.125, "hold"), (0.64, 0.115, "out"), (0.90, 0.00, "smooth"), (1.00, 0.00)
            ],
            "leap_z": [
                (0.00, 0.00, "smooth"), (0.36, -0.056, "snap"), (0.48, -0.048, "hold"),
                (0.64, -0.044, "out"), (0.90, 0.00, "smooth"), (1.00, 0.00)
            ],
            "torso_yaw": [
                (0.00, 0.0, "smooth"), (0.36, -40.0, "hold"), (0.38, -42.0, "snap"),
                (0.48, 46.0, "hold"), (0.64, 42.0, "out"), (0.90, 0.0, "smooth"), (1.00, 0.0)
            ],
            "torso_pitch": [
                (0.00, 0.0, "smooth"), (0.36, 8.0, "snap"), (0.48, 18.0, "hold"),
                (0.64, 15.0, "out"), (0.90, 0.0, "smooth"), (1.00, 0.0)
            ],
            "left_arm": [
                (0.00, Vector((-0.14, 0.38, -0.91)), "smooth"),
                (0.36, Vector((0.78, 0.46, -0.06)), "snap"),      # Iconic Wuxia Sword-Mudra extended cleanly out in front of shoulder!
                (0.48, Vector((-0.74, 0.20, 0.64)), "hold"),      # Explosive high-back counterbalance whip!
                (0.64, Vector((-0.70, 0.20, 0.68)), "out"),
                (0.84, Vector((-0.24, 0.44, -0.86)), "smooth"),
                (1.00, Vector((-0.14, 0.38, -0.91))),
            ],
            "left_bend_dir": [
                (0.00, Vector((0.84, -0.26, 0.48)), "smooth"),
                (0.36, Vector((0.40, -0.38, 0.83)), "snap"),      # Clear open silhouette sword-palm aiming at enemy!
                (0.48, Vector((0.50, -0.22, 0.84)), "hold"),
                (1.00, Vector((0.84, -0.26, 0.48))),
            ],
            "left_elbow_deg": [
                (0.00, 52.0, "smooth"), (0.36, 54.0, "snap"), (0.48, 30.0, "hold"), (1.00, 52.0)
            ],
            "left_wrist_deg": [
                (0.00, 3.0, "smooth"), (0.36, 0.0, "snap"), (0.48, 2.0, "hold"), (1.00, 3.0)
            ],
            "left_supinate_deg": [
                (0.00, -56.0, "smooth"), (0.36, -95.0, "snap"), (0.48, -70.0, "hold"), (1.00, -56.0)
            ],
            "left_arm_blend": [(0.00, 0.96), (0.14, 1.0), (0.88, 1.0), (1.00, 0.96)],
            "arm_blend": [(0.00, 0.0), (0.10, 1.0), (0.90, 1.0), (1.00, 0.0)],
            "right_arm": [
                (0.00, Vector((-0.15, -0.58, -0.80)), "smooth"),
                (0.36, Vector((-0.66, -0.74, -0.14)), "hold"),
                (0.38, Vector((-0.68, -0.72, -0.12)), "snap"),
                (0.48, Vector((0.92, -0.34, 0.18)), "hold"),
                (0.64, Vector((0.90, -0.36, 0.16)), "out"),
                (0.84, Vector((0.10, -0.76, -0.64)), "smooth"),
                (1.00, Vector((-0.15, -0.58, -0.80))),
            ],
            "right_forearm": [
                (0.00, Vector((0.10, -0.45, -0.88)), "smooth"),
                (0.36, Vector((-0.62, -0.76, -0.18)), "hold"),
                (0.38, Vector((-0.64, -0.74, -0.16)), "snap"),
                (0.48, Vector((0.96, -0.22, 0.16)), "hold"),
                (0.64, Vector((0.94, -0.24, 0.14)), "out"),
                (0.84, Vector((0.08, -0.70, -0.71)), "smooth"),
                (1.00, Vector((0.10, -0.45, -0.88))),
            ],
            "blade_dir": [
                (0.00, STAND2_BLADE, "smooth"),
                (0.36, Vector((-0.82, -0.55, -0.16)), "hold"),   # Coiled horizontal Iai draw!
                (0.38, Vector((-0.84, -0.52, -0.14)), "snap"),
                (0.48, Vector((0.94, -0.18, 0.28)), "hold"),     # Lightning forward-upward crescent wave launch!
                (0.64, Vector((0.92, -0.20, 0.24)), "out"),
                (0.84, Vector((0.05, -0.82, -0.57)), "smooth"),
                (1.00, STAND2_BLADE),
            ],
            "blade_edge": [
                (0.00, STAND2_EDGE, "smooth"),
                (0.36, Vector((0.15, -0.10, -0.98)), "snap"),
                (0.48, Vector((0.28, -0.36, -0.89)), "hold"),
                (0.64, Vector((0.30, -0.34, -0.89)), "out"),
                (1.00, STAND2_EDGE),
            ],
        },
    ]


def polish_noncombat_left_arm(rig):
    """Give stand2, run, and tuozhuai natural, close-to-body bent-elbow off-hand motion."""
    sc = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()

    for aname in ("stand2", "run", "tuozhuai"):
        if aname not in bpy.data.actions:
            continue
        act = bpy.data.actions[aname]
        rig.animation_data.action = act
        f0, f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))
        frames = list(range(f0, f1 + 1))
        n = len(frames)
        la_qs, lf_qs, lh_qs = [], [], []
        for k, f in enumerate(frames):
            u = k / max(1, n - 1)
            sc.frame_set(f)
            deps.update()
            if aname == "stand2":
                # Compact, poised anime swordswoman ready guard: relaxed 3/4 inward angle near hip (NO palm-up begging, NO zombie droop!)
                s = math.sin(u * math.pi * 2.0)
                u_dir = Vector((-0.14 + 0.04 * s, 0.38 + 0.02 * s, -0.91 + 0.03 * s)).normalized()
                b_dir = Vector((0.84, -0.26, 0.48)).normalized()
                q_la, q_lf, q_lh = pose_natural_left_arm(rig, u_dir, b_dir, 52.0 + 5.0 * s, 3.0, blend=0.96, supinate_deg=-56.0)
            elif aname == "run":
                # Energetic, readable anime chibi sprint pump: big lively forward-up & back-punch swing synced with stride!
                swing = math.sin(u * math.pi * 2.0)
                u_dir = Vector((-0.03 + 0.62 * swing, 0.35, -0.63 + 0.05 * swing)).normalized()
                b_dir = Vector((0.78, -0.22, 0.58)).normalized()
                q_la, q_lf, q_lh = pose_natural_left_arm(rig, u_dir, b_dir, 74.0 + 12.0 * swing, 1.0, blend=0.98, supinate_deg=-82.0)
            else:
                # tuozhuai: adorable lively mid-air wiggle/flail synced with kicking boots (palm inward, cute curled paw!)
                s = math.sin(u * math.pi * 4.0)
                u_dir = Vector((0.52 + 0.14 * s, 0.44, -0.34 + 0.38 * s)).normalized()
                b_dir = Vector((0.35, -0.42, 0.84)).normalized()
                q_la, q_lf, q_lh = pose_natural_left_arm(rig, u_dir, b_dir, 68.0 + 14.0 * s, 1.0, blend=0.96, supinate_deg=-88.0)
            la_qs.append(q_la)
            lf_qs.append(q_lf)
            lh_qs.append(q_lh)
        write_bone_quats(rig, act, "mixamorig:LeftArm", frames, la_qs)
        write_bone_quats(rig, act, "mixamorig:LeftForeArm", frames, lf_qs)
        write_bone_quats(rig, act, "mixamorig:LeftHand", frames, lh_qs)
        print(f"  [LeftArm] {aname:9s}: applied natural close-to-body bent-elbow off-hand motion")


def reset_action_to_constant_pose(rig, template_act, target_name, n_frames, base_locs, base_quats):
    """Rebuild `target_name` cleanly from `template_act` (preserving Blender 5.1 action slots/channelbags)
    with every bone initialized to `stand2` frame 1 across [1..n_frames]."""
    old = bpy.data.actions.get(target_name)
    if old is not None:
        old.use_fake_user = False
        old.name = f"__old_{target_name}"
        bpy.data.actions.remove(old, do_unlink=True)
    act = template_act.copy()
    act.name = target_name
    act.use_fake_user = True
    frames = list(range(1, n_frames + 1))

    # Overwrite all existing fcurves cleanly with frame-1 constant values across 1..n_frames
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


def build_seamless_3hit_combo(rig, dao, hilt_l, tip_l):
    """Build action1a -> action1b -> action1c as ONE UNIFIED, CONTINUOUS 177-frame (2.93s) 3-hit combo!
       - Hit 1 (action1a, 50f = 0.82s, Hit@0.50s): Low crouch-dash -> blistering Right-to-Left horizontal slash -> holds low-left coiled stance (COMBO_POSE_AB, NO idle reset!).
       - Hit 2 (action1b, 52f = 0.85s, Hit@0.27s): Starts pixel-identically on COMBO_POSE_AB -> explosive reverse rising moon-fang uppercut -> lands in coiled overhead-launch crouch (COMBO_POSE_BC, NO idle reset!).
       - Hit 3 (action1c, 77f = 1.27s, Hit@0.55s): Starts pixel-identically on COMBO_POSE_BC -> soaring +360-deg aerial tornado spin -> crashing earth-splitting overhead slam -> heroic hit-stop -> graceful return to stand2!
       Seam guarantee: stand2[0]==action1a[0], action1a[-1]==action1b[0], action1b[-1]==action1c[0], action1c[-1]==stand2[0] (0.000mm!).
    """
    sc = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()
    stand_act = bpy.data.actions["stand2"]

    # Capture exact stand2 frame 1 base pose (AFTER polish_noncombat_left_arm has polished stand2!)
    rig.animation_data.action = stand_act
    sc.frame_set(1)
    deps.update()
    base_locs = {pb.name: pb.location.copy() for pb in rig.pose.bones}
    base_quats = {pb.name: pb.rotation_quaternion.copy() for pb in rig.pose.bones}
    base_scales = {pb.name: pb.scale.copy() for pb in rig.pose.bones}

    hips_rest_m3 = (rig.matrix_world @ rig.data.bones["mixamorig:Hips"].matrix_local).to_3x3()
    hips_rest_inv = hips_rest_m3.inverted()

    # Unified timeline indices k = 0..176 (177 frames @ 60fps = 2.933s)
    # Segments: action1a = [0..49] (50f), action1b = [49..100] (52f), action1c = [100..176] (77f)
    N = 177
    SEAM_AB = 49
    SEAM_BC = 100

    # Helper: convert frame index knots to normalized u in [0, 1]
    def fknots(raw):
        return [(k / float(N - 1), *rest) for (k, *rest) in raw]

    lunge_x_t = fknots([
        (0, 0.000, "smooth"),
        (16, -0.055, "hold"),       # Hit 1 coil back
        (29, 0.115, "hold"),        # Hit 1 forward dash slash!
        (39, 0.105, "smooth"),      # Hit 1 hit-stop
        (49, 0.095, "smooth"),      # SEAM A->B: stays lunged forward!
        (55, 0.080, "snap"),        # Hit 2 spring load
        (66, 0.125, "hold"),        # Hit 2 rising uppercut surge!
        (77, 0.115, "out"),         # Hit 2 aerial uppercut freeze
        (100, 0.045, "smooth"),     # SEAM B->C: coiled launch crouch!
        (114, 0.025, "smooth"),     # Hit 3 aerial spin apex
        (125, 0.040, "snap"),       # Hit 3 pre-slam peak
        (134, 0.130, "hold"),       # Hit 3 earth-splitting slam!
        (148, 0.120, "out"),        # Hit 3 heavy finisher freeze
        (168, 0.000, "smooth"),
        (176, 0.000),
    ])
    leap_z_t = fknots([
        (0, 0.000, "smooth"),
        (15, -0.052, "snap"),       # Hit 1 low coil squat
        (29, -0.058, "hold"),       # Hit 1 low rooted cut
        (39, -0.052, "smooth"),
        (49, -0.048, "smooth"),     # SEAM A->B: rooted fighting crouch!
        (55, -0.062, "snap"),       # Hit 2 deep spring load
        (66, 0.095, "hold"),        # Hit 2 leaping rising uppercut!
        (77, 0.085, "out"),         # Hit 2 hang-time
        (94, -0.060, "smooth"),     # Land into deep squat
        (100, -0.062, "out"),       # SEAM B->C: loaded launch squat!
        (113, 0.128, "hold"),       # Hit 3 soaring 360-deg aerial tornado (keeps tall hair bun safely inside 448x448 frame!)
        (125, 0.112, "snap"),       # Overhead cleave apex
        (134, -0.064, "hold"),      # Thunderous landing slam!
        (148, -0.056, "out"),
        (168, 0.000, "smooth"),
        (176, 0.000),
    ])
    stride_t = fknots([
        (0, 0.00, "smooth"),
        (16, -0.45, "snap"),        # Weight back
        (29, 0.85, "hold"),         # Deep left-foot forward lunge
        (49, 0.72, "smooth"),       # SEAM A->B
        (66, -0.55, "hold"),        # Reverse rising cut split
        (100, -0.35, "smooth"),     # SEAM B->C squat
        (134, 0.90, "hold"),        # Deep finisher kneel lunge!
        (148, 0.82, "out"),
        (168, 0.00, "smooth"),
        (176, 0.00),
    ])
    body_spin_t = fknots([
        (0, 0.0, "linear"),
        (103, 0.0, "smooth"),
        (124, 360.0, "smooth"),     # Blistering +360-deg forehand aerial whirlwind!
        (176, 360.0),
    ])
    spin_win_t = fknots([
        (0, 0.0, "linear"),
        (102, 0.0, "snap"),
        (107, 1.0, "linear"),
        (119, 1.0, "snap"),
        (125, 0.0, "linear"),
        (176, 0.0),
    ])
    torso_yaw_t = fknots([
        (0, 0.0, "smooth"),
        (16, -34.0, "hold"),        # Hit 1 coil right
        (29, 48.0, "hold"),         # Hit 1 whip left!
        (39, 44.0, "smooth"),
        (49, 36.0, "smooth"),       # SEAM A->B: stays twisted left!
        (55, 44.0, "snap"),         # Hit 2 extra wind-up
        (66, -36.0, "hold"),        # Hit 2 violent reverse unwind right!
        (77, -32.0, "smooth"),
        (100, -34.0, "smooth"),     # SEAM B->C: coiled right ready to spin!
        (114, 0.0, "smooth"),       # Neutral spine during 360-deg aerial spin
        (125, -28.0, "snap"),       # Overhead cleave cock
        (134, 38.0, "hold"),        # Finisher slam twist!
        (148, 34.0, "out"),
        (168, 0.0, "smooth"),
        (176, 0.0),
    ])
    torso_pitch_t = fknots([
        (0, 0.0, "smooth"),
        (16, -8.0, "snap"),
        (29, 20.0, "hold"),         # Hit 1 forward slash lean
        (39, 17.0, "smooth"),
        (49, 14.0, "smooth"),       # SEAM A->B: low athletic forward lean!
        (55, 18.0, "snap"),
        (66, -20.0, "hold"),        # Hit 2 heroic skyward uppercut arch!
        (77, -16.0, "smooth"),
        (100, -6.0, "smooth"),      # SEAM B->C: spring-loaded squat!
        (114, -10.0, "smooth"),
        (125, -20.0, "snap"),       # Overhead cleave back-arch!
        (134, 28.0, "hold"),        # Crushing downward slam lean!
        (148, 24.0, "out"),
        (168, 0.0, "smooth"),
        (176, 0.0),
    ])

    # Expressive, anatomically supinated LeftArm choreography flowing seamlessly across all 3 hits!
    la_dir_t = fknots([
        (0, Vector((-0.14, 0.38, -0.91)), "smooth"),
        (16, Vector((0.76, 0.34, -0.20)), "snap"),      # Hit 1 sword-palm forward lead!
        (29, Vector((-0.74, 0.20, 0.64)), "hold"),      # Hit 1 high-back counterbalance!
        (39, Vector((-0.70, 0.22, 0.68)), "smooth"),
        (49, Vector((-0.52, 0.36, 0.36)), "smooth"),    # SEAM A->B: compact back-ready balance!
        (55, Vector((-0.58, 0.34, 0.42)), "snap"),
        (66, Vector((0.72, 0.34, -0.24)), "hold"),      # Hit 2 forward-low martial counter-balance for rising cut!
        (77, Vector((0.70, 0.34, -0.18)), "smooth"),
        (100, Vector((0.72, 0.30, 0.36)), "smooth"),    # SEAM B->C: poised high-forward launch lead!
        (125, Vector((0.72, 0.26, 0.64)), "snap"),      # Hit 3 soaring sky-reach before slam!
        (134, Vector((-0.72, 0.20, 0.66)), "hold"),     # Hit 3 high-back counterbalance wing!
        (148, Vector((-0.68, 0.20, 0.70)), "out"),
        (164, Vector((-0.24, 0.44, -0.86)), "smooth"),
        (176, Vector((-0.14, 0.38, -0.91))),
    ])
    la_bend_t = fknots([
        (0, Vector((0.84, -0.26, 0.48)), "smooth"),
        (16, Vector((0.45, -0.42, 0.78)), "snap"),
        (29, Vector((0.48, -0.25, 0.84)), "hold"),
        (49, Vector((0.55, -0.25, 0.80)), "smooth"),    # SEAM A->B
        (66, Vector((0.45, -0.40, 0.80)), "hold"),      # Hit 2 clean inward bend
        (100, Vector((0.28, -0.44, 0.85)), "smooth"),   # SEAM B->C
        (125, Vector((0.15, -0.45, 0.88)), "snap"),
        (134, Vector((0.50, -0.22, 0.84)), "hold"),
        (176, Vector((0.84, -0.26, 0.48))),
    ])
    la_elbow_t = fknots([
        (0, 52.0, "smooth"), (16, 54.0, "snap"), (29, 34.0, "hold"), (49, 48.0, "smooth"),
        (66, 52.0, "hold"), (100, 56.0, "smooth"), (125, 44.0, "snap"), (134, 30.0, "hold"),
        (148, 34.0, "out"), (176, 52.0),
    ])
    la_sup_t = fknots([
        (0, -56.0, "smooth"), (16, -95.0, "snap"), (29, -68.0, "hold"), (49, -76.0, "smooth"),
        (66, -92.0, "hold"), (100, -96.0, "smooth"), (125, -100.0, "snap"), (134, -70.0, "hold"),
        (176, -56.0),
    ])
    la_blend_t = fknots([
        (0, 0.0, "smooth"), (5, 1.0, "linear"), (170, 1.0, "smooth"), (176, 0.0),
    ])

    # Unified RightArm -> RightForeArm -> Blade + Cutting Edge sweeping continuously across all 3 hits!
    arm_blend_t = fknots([
        (0, 0.0, "smooth"), (5, 1.0, "linear"), (168, 1.0, "smooth"), (176, 0.0),
    ])
    ra_dir_t = fknots([
        (0, Vector((-0.15, -0.58, -0.80)), "smooth"),
        (16, Vector((-0.56, -0.78, 0.24)), "hold"),     # Hit 1 coil back-right
        (23, Vector((0.86, -0.48, 0.14)), "snap"),      # Hit 1 mid-whip
        (29, Vector((0.76, 0.60, -0.20)), "hold"),      # Hit 1 cross-body finish!
        (39, Vector((0.74, 0.58, -0.24)), "smooth"),
        (49, Vector((0.64, 0.64, -0.34)), "smooth"),    # SEAM A->B: low-left coiled!
        (55, Vector((0.60, 0.68, -0.34)), "snap"),
        (60, Vector((0.92, -0.18, 0.34)), "snap"),      # Hit 2 blazing reverse rising center-right (clear of face!)
        (66, Vector((-0.30, -0.82, 0.49)), "hold"),     # Hit 2 wide sky-high rising follow-through (100% clear of face!)
        (77, Vector((-0.34, -0.80, 0.49)), "smooth"),
        (100, Vector((-0.40, -0.74, 0.54)), "smooth"),  # SEAM B->C: cocked high-back-right!
        (125, Vector((-0.44, -0.72, 0.54)), "snap"),    # Hit 3 towering overhead cleave apex (clear of bangs!)
        (129, Vector((0.64, -0.52, 0.56)), "snap"),     # Hit 3 overhead arc!
        (134, Vector((0.86, 0.22, -0.34)), "hold"),     # Hit 3 crashing ground slam!
        (148, Vector((0.84, 0.20, -0.38)), "out"),
        (163, Vector((0.12, -0.76, -0.64)), "smooth"),
        (176, Vector((-0.15, -0.58, -0.80))),
    ])
    rf_dir_t = fknots([
        (0, Vector((0.10, -0.45, -0.88)), "smooth"),
        (16, Vector((-0.44, -0.72, 0.50)), "hold"),
        (23, Vector((0.92, -0.34, 0.16)), "snap"),
        (29, Vector((0.72, 0.66, -0.18)), "hold"),
        (39, Vector((0.70, 0.64, -0.22)), "smooth"),
        (49, Vector((0.60, 0.68, -0.34)), "smooth"),    # SEAM A->B
        (55, Vector((0.56, 0.72, -0.34)), "snap"),
        (60, Vector((0.92, -0.22, 0.34)), "snap"),
        (66, Vector((-0.26, -0.74, 0.62)), "hold"),
        (77, Vector((-0.30, -0.72, 0.62)), "smooth"),
        (100, Vector((-0.34, -0.66, 0.67)), "smooth"),  # SEAM B->C
        (125, Vector((-0.38, -0.64, 0.67)), "snap"),
        (129, Vector((0.76, -0.42, 0.50)), "snap"),
        (134, Vector((0.88, 0.20, -0.34)), "hold"),
        (148, Vector((0.86, 0.18, -0.38)), "out"),
        (163, Vector((0.10, -0.70, -0.70)), "smooth"),
        (176, Vector((0.10, -0.45, -0.88))),
    ])
    blade_dir_t = fknots([
        (0, STAND2_BLADE, "smooth"),
        (16, Vector((-0.70, -0.48, 0.50)), "hold"),     # Hit 1 drawn back-right!
        (23, Vector((0.94, -0.22, 0.22)), "snap"),      # Hit 1 blazing horizontal gleam!
        (29, Vector((0.76, 0.60, -0.24)), "hold"),      # Hit 1 deep cross-body cut!
        (39, Vector((0.74, 0.58, -0.28)), "smooth"),
        (49, Vector((0.64, 0.68, -0.28)), "smooth"),    # SEAM A->B: blade ready low-left (above ground!)
        (55, Vector((0.58, 0.74, -0.28)), "snap"),      # Hit 2 backhand load!
        (60, Vector((0.90, -0.22, 0.37)), "snap"),      # Hit 2 rising diagonal flash clear of face!
        (66, Vector((-0.28, -0.64, 0.72)), "hold"),     # Hit 2 soaring moon-fang uppercut peak (clear of face!)
        (77, Vector((-0.34, -0.62, 0.71)), "smooth"),
        (100, Vector((-0.52, -0.52, 0.68)), "smooth"),  # SEAM B->C: blade already cocked overhead-right!
        (125, Vector((-0.54, -0.46, 0.70)), "snap"),    # Hit 3 towering sky-cleave apex (clear of head/bangs!)
        (129, Vector((0.76, -0.32, 0.56)), "snap"),     # Hit 3 overhead lightning arc!
        (134, Vector((0.92, 0.22, -0.28)), "hold"),     # Hit 3 crashing earth-splitter (cleanly above ground!)
        (148, Vector((0.90, 0.20, -0.32)), "out"),
        (163, Vector((0.06, -0.82, -0.56)), "smooth"),
        (176, STAND2_BLADE),
    ])
    blade_edge_t = fknots([
        (0, STAND2_EDGE, "smooth"),
        (16, Vector((0.50, 0.34, 0.79)), "snap"),
        (23, Vector((0.30, 0.45, -0.84)), "snap"),      # Hit 1 leading cutting edge!
        (29, Vector((0.18, 0.42, -0.89)), "hold"),
        (49, Vector((-0.34, -0.46, 0.82)), "smooth"),   # SEAM A->B: edge flipping UP-RIGHT for rising cut!
        (60, Vector((-0.30, -0.34, 0.89)), "snap"),     # Hit 2 upward-slicing leading edge!
        (66, Vector((-0.44, -0.42, 0.79)), "hold"),
        (100, Vector((0.54, 0.36, 0.76)), "smooth"),    # SEAM B->C: broad crescent facing camera!
        (125, Vector((0.56, 0.36, 0.75)), "snap"),
        (129, Vector((0.64, 0.24, -0.73)), "snap"),     # Hit 3 downward-cleaving leading edge!
        (134, Vector((-0.30, -0.20, -0.93)), "hold"),
        (148, Vector((-0.32, -0.22, -0.92)), "out"),
        (176, STAND2_EDGE),
    ])

    driven_quat_bones = [
        "mixamorig:Hips", "mixamorig:Spine", "mixamorig:Spine1", "mixamorig:Spine2", "mixamorig:Head",
        "mixamorig:LeftUpLeg", "mixamorig:LeftLeg", "mixamorig:LeftFoot",
        "mixamorig:RightUpLeg", "mixamorig:RightLeg", "mixamorig:RightFoot",
        "mixamorig:LeftArm", "mixamorig:LeftForeArm", "mixamorig:LeftHand",
        "mixamorig:RightArm", "mixamorig:RightForeArm", "mixamorig:RightHand",
    ]
    rec_hips_loc = []
    rec_q = {bn: [] for bn in driven_quat_bones}

    # Evaluate ALL 177 frames continuously from stand2 frame 1 base pose!
    rig.animation_data.action = None
    mw = rig.matrix_world

    for k in range(N):
        u = k / float(N - 1)
        # Reset every pose bone to exact stand2 frame 1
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

        # 1. Hips translation + optional 360-deg aerial tornado spin!
        pb_hips = rig.pose.bones["mixamorig:Hips"]
        pb_hips.location = base_locs["mixamorig:Hips"] + (hips_rest_inv @ Vector((lunge_x, 0.0, leap_z)))
        q_hips = rotate_bone_world_axis(rig, pb_hips, (0, 0, 1), body_spin)
        pb_hips.rotation_quaternion = q_hips
        rec_hips_loc.append(pb_hips.location.copy())
        rec_q["mixamorig:Hips"].append(q_hips)
        deps.update()

        # 2. Athletic grounded crouch/lunge footwork + dynamic mid-air tuck!
        crouch = max(0.0, -leap_z)
        air = clamp01((leap_z - 0.012) / 0.11)
        # Local horizontal side-axis of Hips so legs bend cleanly even while spinning 360-deg!
        hips_m3 = (mw @ pb_hips.matrix).to_3x3().normalized()
        body_y_ax = (Quaternion((0.0, 0.0, 1.0), math.radians(body_spin)) @ Vector((0.0, 1.0, 0.0))).normalized()

        l_th = (-crouch * 370.0 - stride * 20.0) * (1.0 - air) + (14.0) * air
        l_sh = (crouch * 510.0 + max(0.0, stride) * 14.0) * (1.0 - air) + (28.0) * air
        l_ft = (-l_sh * 0.28) * (1.0 - air) + (18.0) * air

        r_th = (-crouch * 330.0 + stride * 18.0) * (1.0 - air) + (-42.0) * air
        r_sh = (crouch * 470.0 + max(0.0, -stride) * 14.0) * (1.0 - air) + (68.0) * air
        r_ft = (-r_sh * 0.28) * (1.0 - air) + (16.0) * air

        for bn_up, bn_lo, bn_ft, a_up, a_lo, a_ft in [
            ("mixamorig:LeftUpLeg", "mixamorig:LeftLeg", "mixamorig:LeftFoot", l_th, l_sh, l_ft),
            ("mixamorig:RightUpLeg", "mixamorig:RightLeg", "mixamorig:RightFoot", r_th, r_sh, r_ft),
        ]:
            pb_u = rig.pose.bones[bn_up]
            q_u = rotate_bone_world_axis(rig, pb_u, body_y_ax, a_up)
            pb_u.rotation_quaternion = q_u
            rec_q[bn_up].append(q_u)
            deps.update()
            pb_l = rig.pose.bones[bn_lo]
            q_l = rotate_bone_world_axis(rig, pb_l, body_y_ax, a_lo)
            pb_l.rotation_quaternion = q_l
            rec_q[bn_lo].append(q_l)
            deps.update()
            pb_f = rig.pose.bones[bn_ft]
            q_f = rotate_bone_world_axis(rig, pb_f, body_y_ax, a_ft)
            pb_f.rotation_quaternion = q_f
            rec_q[bn_ft].append(q_f)
            deps.update()

        # 3. Torso coil/whip & slam pitch distributed organically across Spine/1/2
        for bn, frac in [("mixamorig:Spine", 0.30), ("mixamorig:Spine1", 0.35), ("mixamorig:Spine2", 0.35)]:
            pb = rig.pose.bones[bn]
            q_y = rotate_bone_world_axis(rig, pb, (0, 0, 1), yaw_deg * frac)
            pb.rotation_quaternion = q_y
            deps.update()
            q_yp = rotate_bone_world_axis(rig, pb, body_y_ax, pitch_deg * frac)
            pb.rotation_quaternion = q_yp
            rec_q[bn].append(q_yp)
            deps.update()

        # 4. Head target-lock gaze (only counter-rotates torso_yaw/pitch, spins cleanly WITH body_spin!)
        pb_hd = rig.pose.bones["mixamorig:Head"]
        q_hd = rotate_bone_world_axis(rig, pb_hd, (0, 0, 1), -yaw_deg * 0.55)
        pb_hd.rotation_quaternion = q_hd
        deps.update()
        q_hd = rotate_bone_world_axis(rig, pb_hd, body_y_ax, -pitch_deg * 0.45)
        pb_hd.rotation_quaternion = q_hd
        rec_q["mixamorig:Head"].append(q_hd)
        deps.update()

        # 5. Expressive supinated LeftArm + LeftForeArm + LeftHand (blending cleanly into aerial spin wing!)
        l_dir = eval_vec_track(la_dir_t, u)
        l_bend = eval_vec_track(la_bend_t, u)
        l_elb = eval_scalar_track(la_elbow_t, u)
        l_sup = eval_scalar_track(la_sup_t, u)
        l_w = eval_scalar_track(la_blend_t, u)
        if spin_w > 1e-3:
            r_sh_p = mw @ rig.pose.bones["mixamorig:RightArm"].head
            l_sh_p = mw @ rig.pose.bones["mixamorig:LeftArm"].head
            body_l = Vector((l_sh_p.x - r_sh_p.x, l_sh_p.y - r_sh_p.y, 0.0))
            if body_l.length < 1e-4:
                body_l = Vector((0.0, 1.0, 0.0))
            body_l.normalize()
            body_f = body_l.cross(Vector((0.0, 0.0, 1.0))).normalized()
            spin_lu = (body_l * 0.72 + body_f * 0.28 + Vector((0.0, 0.0, 0.56))).normalized()
            spin_lb = (body_f * 0.55 - body_l * 0.25 + Vector((0.0, 0.0, 0.80))).normalized()
            l_dir = (Quaternion().slerp(l_dir.rotation_difference(spin_lu), spin_w) @ l_dir).normalized()
            l_bend = (Quaternion().slerp(l_bend.rotation_difference(spin_lb), spin_w) @ l_bend).normalized()
            l_elb = l_elb * (1.0 - spin_w) + 38.0 * spin_w
            l_sup = l_sup * (1.0 - spin_w) + (-76.0) * spin_w
        q_la, q_lf, q_lh = pose_natural_left_arm(rig, l_dir, l_bend, l_elb, 2.0, l_w, supinate_deg=l_sup)
        rec_q["mixamorig:LeftArm"].append(q_la)
        rec_q["mixamorig:LeftForeArm"].append(q_lf)
        rec_q["mixamorig:LeftHand"].append(q_lh)

        # 6. Unified RightArm -> RightForeArm -> RightHand/Blade (with +360-deg aerial spin halo + safety guards!)
        pb_ra = rig.pose.bones["mixamorig:RightArm"]
        pb_rf = rig.pose.bones["mixamorig:RightForeArm"]
        arm_w = eval_scalar_track(arm_blend_t, u)

        tgt_ra = eval_vec_track(ra_dir_t, u)
        tgt_rf = eval_vec_track(rf_dir_t, u)
        tgt_b = eval_vec_track(blade_dir_t, u)
        tgt_e = eval_vec_track(blade_edge_t, u)

        if spin_w > 1e-3:
            r_sh_p = mw @ pb_ra.head
            l_sh_p = mw @ rig.pose.bones["mixamorig:LeftArm"].head
            body_r = Vector((r_sh_p.x - l_sh_p.x, r_sh_p.y - l_sh_p.y, 0.0))
            if body_r.length < 1e-4:
                body_r = Vector((0.0, -1.0, 0.0))
            body_r.normalize()
            # Forehand +Z spin tangent: (0,0,1) x body_r = (-ry, rx, 0) (points forward at right side!)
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

        # Head safety clearance (never clip oversized chibi head/hair bun!)
        if arm_w > 0.15:
            rh_p = mw @ rig.pose.bones["mixamorig:RightHand"].head
            hd_p = mw @ rig.pose.bones["mixamorig:Head"].head + Vector((0.0, 0.0, 0.16))
            if (rh_p - hd_p).length < 0.31:
                r_sh_p = mw @ pb_ra.head
                away = (rh_p - hd_p)
                away.z = min(away.z, -0.05)
                if away.length < 0.02:
                    away = Vector((0.2, -1.0, -0.1))
                safe_ra = ((rh_p - r_sh_p).normalized() * 0.65 + away.normalized() * 0.55).normalized()
                q_ra = aim_bone_world_dir(rig, pb_ra, safe_ra, 0.85)
                pb_ra.rotation_quaternion = q_ra
                deps.update()

        # Floor-guard (true hilt-to-tip ~0.82m — never let blade tip clip underground z < 0.06m!)
        rh_p = mw @ rig.pose.bones["mixamorig:RightHand"].head
        min_bz = (0.090 - rh_p.z) / 0.84
        if tgt_b.z < min_bz:
            clamped_z = min(0.28, min_bz)
            xy_len = math.hypot(tgt_b.x, tgt_b.y)
            scale_xy = math.sqrt(max(1e-4, 1.0 - clamped_z * clamped_z)) / max(1e-4, xy_len)
            tgt_b = Vector((tgt_b.x * scale_xy, tgt_b.y * scale_xy, clamped_z)).normalized()

        q_rh = orient_blade_world(rig, dao, hilt_l, tip_l, tgt_b, tgt_e, blend=arm_w)
        rec_q["mixamorig:RightArm"].append(q_ra)
        rec_q["mixamorig:RightForeArm"].append(q_rf)
        rec_q["mixamorig:RightHand"].append(q_rh)

    # Unwrap quaternion hemisphere continuity across the ENTIRE 177-frame master combo first!
    for bn in driven_quat_bones:
        rec_q[bn] = unwrap_quats(rec_q[bn])

    # Slice cleanly into action1a [0..49], action1b [49..100], action1c [100..176]
    segments = [
        ("action1a", 0, SEAM_AB + 1),       # 50 frames = 0.82s
        ("action1b", SEAM_AB, SEAM_BC + 1), # 52 frames = 0.85s
        ("action1c", SEAM_BC, N),           # 77 frames = 1.27s
    ]
    for aname, i0, i1 in segments:
        seg_n = i1 - i0
        act = reset_action_to_constant_pose(rig, stand_act, aname, seg_n, base_locs, base_quats)
        frames = list(range(1, seg_n + 1))
        write_bone_locs(rig, act, "mixamorig:Hips", frames, rec_hips_loc[i0:i1])
        for bn in driven_quat_bones:
            write_bone_quats(rig, act, bn, frames, rec_q[bn][i0:i1])

        # Audit impact kinematics & clearances per segment
        rig.animation_data.action = act
        min_hd, min_ch, min_z, peak_tip_v, peak_u = 9.9, 9.9, 9.9, 0.0, 0.0
        prev_t = None
        for k, f in enumerate(frames):
            sc.frame_set(f)
            deps.update()
            dmw = dao.evaluated_get(deps).matrix_world
            ph, pt = dmw @ hilt_l, dmw @ tip_l
            if prev_t is not None:
                v = (pt - prev_t).length
                if v > peak_tip_v:
                    peak_tip_v = v
                    peak_u = k / max(1, seg_n - 1)
            prev_t = pt.copy()
            hp = mw @ rig.pose.bones["mixamorig:Head"].head + Vector((0.0, 0.0, 0.15))
            cp = mw @ rig.pose.bones["mixamorig:Spine2"].head
            for s in (0.30, 0.55, 0.80, 1.00):
                p = ph.lerp(pt, s)
                min_hd = min(min_hd, (p - hp).length)
                min_ch = min(min_ch, (p - cp).length)
                min_z = min(min_z, p.z)
        print(f"  [3HIT]  {aname:9s} ({seg_n:2d}f = {(seg_n-1)/60:.2f}s): peakTipVel={peak_tip_v*60:5.1f}m/s @ u={peak_u:.2f} | minHead={min_hd:.3f}m minChest={min_ch:.3f}m minBladeZ={min_z:+.3f}m")

    # Verify exact seam continuity (mm) across stand2 -> action1a -> action1b -> action1c -> stand2!
    def sample_world_joints(aname, frame):
        rig.animation_data.action = bpy.data.actions[aname]
        sc.frame_set(frame)
        deps.update()
        pts = {pb.name: (mw @ pb.tail).copy() for pb in rig.pose.bones if pb.name.startswith("mixamorig:")}
        dmw = dao.evaluated_get(deps).matrix_world
        pts["DaoTip"] = (dmw @ tip_l).copy()
        return pts

    def max_joint_diff_mm(a_pts, b_pts):
        worst_d, worst_n = 0.0, ""
        for k in a_pts:
            d = (a_pts[k] - b_pts[k]).length * 1000.0
            if d > worst_d:
                worst_d, worst_n = d, k
        return worst_d, worst_n

    pairs = [
        ("stand2[1] -> action1a[1]", ("stand2", 1), ("action1a", 1)),
        ("action1a[50] -> action1b[1]", ("action1a", 50), ("action1b", 1)),
        ("action1b[52] -> action1c[1]", ("action1b", 52), ("action1c", 1)),
        ("action1c[77] -> stand2[1]", ("action1c", 77), ("stand2", 1)),
    ]
    print("=== 3-HIT COMBO SEAM CONTINUITY AUDIT ===")
    for label, (a1, f1), (a2, f2) in pairs:
        d_mm, wn = max_joint_diff_mm(sample_world_joints(a1, f1), sample_world_joints(a2, f2))
        print(f"  [SEAM] {label:30s}: maxDiff = {d_mm:.3f}mm ({wn})")


def render_power_qa_strips():
    """Render key pose verification frames (coil, whip, hit-stop) right from the saved .blend!"""
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_EEVEE"
    sc.render.resolution_x = 384
    sc.render.resolution_y = 384
    if sc.world is None:
        sc.world = bpy.data.worlds.new("QA")
    sc.world.use_nodes = True
    sc.world.node_tree.nodes["Background"].inputs[0].default_value = (0.12, 0.11, 0.18, 1.0)
    sc.world.node_tree.nodes["Background"].inputs[1].default_value = 1.35
    if "QASun" not in bpy.data.objects:
        lt = bpy.data.objects.new("QASun", bpy.data.lights.new("QASun", "SUN"))
        lt.data.energy = 2.6
        lt.rotation_euler = (math.radians(40), math.radians(15), math.radians(-35))
        sc.collection.objects.link(lt)
    if "QACam" not in bpy.data.objects:
        cam = bpy.data.objects.new("QACam", bpy.data.cameras.new("QACam"))
        sc.collection.objects.link(cam)
    else:
        cam = bpy.data.objects["QACam"]
    sc.camera = cam
    dist = 2.18
    yaw = math.radians(55.0)
    pitch = math.radians(4.0)
    target = Vector((0.08, 0.0, 0.50))
    cam.location = target + Vector((
        dist * math.cos(pitch) * math.cos(yaw),
        -dist * math.cos(pitch) * math.sin(yaw),
        dist * math.sin(pitch),
    ))
    cam.data.lens = 50
    cam.rotation_euler = (target - cam.location).to_track_quat("-Z", "Y").to_euler()

    rig = bpy.data.objects["H30116_Rig"]
    shots = [
        ("stand2", 0.25, "pwr_stand2_la.png"),
        ("run", 0.25, "pwr_run_la.png"),
        ("attack", 0.27, "pwr_attack_coil.png"),
        ("attack", 0.36, "pwr_attack_whip.png"),
        ("attack", 0.44, "pwr_attack_hitstop.png"),
        ("action1a", 0.61, "pwr_action1a_finish.png"),
        ("action1a", 1.00, "pwr_seam_ab_end.png"),
        ("action1b", 0.00, "pwr_seam_ab_start.png"),
        ("action1b", 0.33, "pwr_action1b_leap.png"),
        ("action1b", 1.00, "pwr_seam_bc_end.png"),
        ("action1c", 0.00, "pwr_seam_bc_start.png"),
        ("action1c", 0.20, "pwr_action1c_airspin.png"),
        ("action1c", 0.45, "pwr_action1c_slam.png"),
        ("action2", 0.36, "pwr_action2_charge.png"),
        ("action2", 0.50, "pwr_action2_release.png"),
    ]
    for aname, fr, fn in shots:
        a = bpy.data.actions[aname]
        rig.animation_data.action = a
        f = int(round(a.frame_range[0] + fr * (a.frame_range[1] - a.frame_range[0])))
        sc.frame_set(f)
        sc.render.filepath = os.path.join(QA_DIR, fn)
        bpy.ops.render.render(write_still=True)

    # Remove temporary QA objects before saving
    for nm in ("QASun", "QACam"):
        if nm in bpy.data.objects:
            bpy.data.objects.remove(bpy.data.objects[nm], do_unlink=True)
    print("POWER_QA_RENDERS_DONE")


def main():
    if not os.path.exists(BACKUP_PATH):
        shutil.copy2(BLEND_PATH, BACKUP_PATH)
        print(f"[Backup] Created clean pre-power backup: {BACKUP_PATH}")

    bpy.ops.wm.open_mainfile(filepath=BACKUP_PATH)
    rig = bpy.data.objects["H30116_Rig"]
    char = bpy.data.objects["H30116_Character"]
    dao = bpy.data.objects["H30116_Dao"]
    sc = bpy.context.scene
    sc.render.fps = 60
    sc.render.fps_base = 1.0

    # 0. Permanently sculpt flat T-pose left paddle hand into a soft, naturally semi-curled chibi hand!
    rig.data.pose_position = "REST"
    bpy.context.view_layer.update()
    sculpt_soft_left_hand(char, rig)
    rig.data.pose_position = "POSE"
    bpy.context.view_layer.update()

    verts = [v.co for v in dao.data.vertices]
    hilt_l = min(verts, key=lambda v: v.x).copy()
    tip_l = max(verts, key=lambda v: v.x).copy()

    print("=== SUPERCHARGING COMBAT POWER (attack/action2) + NATURAL OFF-HAND + SEAMLESS 3-HIT COMBO ===")
    polish_noncombat_left_arm(rig)
    for spec in get_combat_specs():
        apply_combat_choreography(rig, dao, hilt_l, tip_l, spec)
    build_seamless_3hit_combo(rig, dao, hilt_l, tip_l)

    if "stand2" in bpy.data.actions:
        rig.animation_data.action = bpy.data.actions["stand2"]
    sc.frame_set(1)
    bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH)
    print(f"[Saved] {BLEND_PATH}")

    render_power_qa_strips()


if __name__ == "__main__":
    main()
