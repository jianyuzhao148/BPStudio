"""
Master Blender 5.1 Polish Script (v2 — Screen-Plane Silhouette & Dynamic Arm Clearance)
for H30116_Moon_Eclipse:
  1. Slims oversized hilt, pommel & golden lotus crossguard (~0.56x cross-section, ~0.72x hilt length)
     idempotently around exact fist grip center, and seats handle cleanly inside her clenched fist.
  2. Applies dynamic, body-relative target-based RightArm clearance (idempotent!) so her hand never
     hugs her oversized chibi head, hair bun, or chest during action1b / action1c / attack / stand2.
  3. Uses continuous, screen-plane-aware (Spine 3/4 camera yaw=55deg) blade & cutting-edge choreography:
     - stand2   : poised back-down-left anime guard in screen plane (full curved profile, edge down-forward)
     - run      : horizontal swept-back sprint carry (横握平持在身侧向后, edge cleanly down)
     - tuozhuai : natural back-downward dangle in screen plane (clear of legs/face, flat face to camera)
     - win      : graceful back-down-outward victory rest (zero chin/chest crossing, crisp blade profile)
     - attack   : heroic wide forward-left chamber (zero self-stabbing!) -> broad forward-right slash -> smooth recovery
     - action1a : smooth clockwise radial spin slash (zero 0.73s-0.83s jitter, zero startup snap, edge leading CW spin)
     - action1b : dramatic high back-left raise (clear of head/bun) -> sweeping overhead cleave -> smooth recovery
     - action1c : full-extension 360deg CW spin slash (zero hair-bun/body clipping, cutting edge leading CW spin)
  4. Enforces 60fps timing, quaternion hemisphere continuity, velocity clamping, saves .blend + exports .glb,
     and renders full multi-phase QA shots from the exact Spine 4.1 3/4 camera angle.
"""

import math
import os
import bpy
from mathutils import Quaternion, Vector

BASE_DIR = r"F:\BPStudio\examples\blueprints\four-view-3d-mixamo"
OUT_DIR = os.path.join(BASE_DIR, "output", "codex-blender-fixed")
BLEND_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.blend")
GLB_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.glb")
QA_DIR = r"C:\Users\zhaoj\.gemini\antigravity\brain\622df725-8125-4842-a4fa-c5859f6c7cd7\scratch"

# Canonical poised anime ready stance (screen-plane back-down-left, edge down-forward)
STAND2_BLADE = Vector((-0.66, -0.56, -0.50)).normalized()
STAND2_EDGE = Vector((0.40, 0.30, -0.86)).normalized()


def clamp01(x):
    return 0.0 if x < 0.0 else (1.0 if x > 1.0 else x)


def smoothstep(e0, e1, x):
    if abs(e1 - e0) < 1e-6:
        return 1.0 if x >= e1 else 0.0
    t = clamp01((x - e0) / (e1 - e0))
    return t * t * (3.0 - 2.0 * t)


def quat_deg(q1, q2):
    d = min(1.0, abs(q1.normalized().dot(q2.normalized())))
    return math.degrees(2.0 * math.acos(d))


def unwrap_quats(qs):
    out = [qs[0].normalized()]
    for q in qs[1:]:
        qn = q.normalized()
        if out[-1].dot(qn) < 0.0:
            qn = -qn
        out.append(qn)
    return out


def sample_vec_track(knots, u):
    """Smooth piecewise-smoothstep slerp across [(u0, vec0), (u1, vec1), ...]."""
    if u <= knots[0][0]:
        return knots[0][1].normalized()
    if u >= knots[-1][0]:
        return knots[-1][1].normalized()
    for i in range(len(knots) - 1):
        u0, v0 = knots[i]
        u1, v1 = knots[i + 1]
        if u0 <= u <= u1:
            t = smoothstep(u0, u1, u)
            v0n = v0.normalized()
            v1n = v1.normalized()
            q = v0n.rotation_difference(v1n)
            v = (Quaternion().slerp(q, t) @ v0n).normalized()
            return v
    return knots[-1][1].normalized()


def gauss_smooth_quats(qs, radius=4, preserve_ends=False, cyclic=False):
    qs = unwrap_quats(qs)
    n = len(qs)
    if n < 3 or radius <= 0:
        return qs
    sigma = max(0.8, radius * 0.5)
    out = []
    for i in range(n):
        if preserve_ends and not cyclic and (i == 0 or i == n - 1):
            out.append(qs[i].copy())
            continue
        acc = Quaternion((0.0, 0.0, 0.0, 0.0))
        ref = qs[i]
        for off in range(-radius, radius + 1):
            if cyclic:
                j = (i + off) % n
            else:
                j = i + off
                if j < 0 or j >= n:
                    continue
            w = math.exp(-0.5 * (off / sigma) ** 2)
            qj = qs[j] if ref.dot(qs[j]) >= 0.0 else -qs[j]
            acc.w += qj.w * w
            acc.x += qj.x * w
            acc.y += qj.y * w
            acc.z += qj.z * w
        out.append(acc.normalized())
    return unwrap_quats(out)


def clamp_quat_velocity(qs, max_deg=10.0, passes=24):
    qs = unwrap_quats(qs)
    n = len(qs)
    if n < 3:
        return qs
    for _ in range(passes):
        nxt = [qs[0].copy()]
        for i in range(1, n - 1):
            d1 = quat_deg(qs[i - 1], qs[i])
            d2 = quat_deg(qs[i], qs[i + 1])
            if max(d1, d2) > max_deg:
                mid = qs[i - 1].slerp(qs[i + 1], 0.5).normalized()
                if mid.dot(qs[i]) < 0.0:
                    mid = -mid
                nxt.append(qs[i].slerp(mid, 0.78).normalized())
            else:
                nxt.append(qs[i].copy())
        nxt.append(qs[-1].copy())
        qs = unwrap_quats(nxt)
    return qs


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


def read_bone_quats(rig, act, bone_name, frames):
    rig.animation_data.action = act
    pb = rig.pose.bones[bone_name]
    sc = bpy.context.scene
    qs = []
    for f in frames:
        sc.frame_set(f)
        qs.append(pb.rotation_quaternion.copy())
    return unwrap_quats(qs)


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


def slim_hilt_and_seat_grip(dao, rig):
    """Idempotently slim oversized hilt/guard and center handle tightly inside fist."""
    me = dao.data
    verts = [v.co.copy() for v in me.vertices]
    g_pts = [v for v in verts if 0.10 <= v.x <= 0.21]
    guard_w = (max(v.y for v in g_pts) - min(v.y for v in g_pts)) if g_pts else 0.0
    print(f"[HiltScale] Current guard width = {guard_w*100:.1f} cm")

    rig.data.pose_position = "REST"
    bpy.context.view_layer.update()
    deps = bpy.context.evaluated_depsgraph_get()
    rh_b = rig.data.bones["mixamorig:RightHand"]
    fist_w = rig.matrix_world @ rh_b.head_local.lerp(rh_b.tail_local, 0.42)
    dmw = dao.evaluated_get(deps).matrix_world
    grip_c = dmw.inverted() @ fist_w
    rig.data.pose_position = "POSE"
    bpy.context.view_layer.update()

    h_pts = [v for v in verts if 0.04 <= v.x <= 0.10]
    hy = 0.5 * (min(v.y for v in h_pts) + max(v.y for v in h_pts))
    hz = 0.5 * (min(v.z for v in h_pts) + max(v.z for v in h_pts))

    if guard_w >= 0.105:
        pivot = Vector((grip_c.x, hy, hz))
        for i, v in enumerate(me.vertices):
            co = verts[i]
            m_blade = smoothstep(0.205, 0.310, co.x)
            sx = 0.72 * (1.0 - m_blade) + 0.88 * m_blade
            sy = 0.56 * (1.0 - m_blade) + 0.85 * m_blade
            sz = 0.56 * (1.0 - m_blade) + 0.86 * m_blade
            d = co - pivot
            v.co = Vector((pivot.x + d.x * sx, pivot.y + d.y * sy, pivot.z + d.z * sz))
        me.update()
        verts = [v.co.copy() for v in me.vertices]
        h_pts = [v for v in verts if 0.04 <= v.x <= 0.10]
        hy = 0.5 * (min(v.y for v in h_pts) + max(v.y for v in h_pts))
        hz = 0.5 * (min(v.z for v in h_pts) + max(v.z for v in h_pts))

    # Seat handle snugly inside fist center if offset > 0.6cm (idempotent!)
    dz = grip_c.z - hz
    dy = grip_c.y - hy
    if math.hypot(dy, dz) > 0.006:
        shift = Vector((0.0, dy * 0.7, dz * 0.75))
        for v in me.vertices:
            v.co += shift
        me.update()
        print(f"[GripSeat] Shifted Dao handle ({shift.y*100:+.2f}cm Y, {shift.z*100:+.2f}cm Z) into fist center")
    else:
        print(f"[GripSeat] Handle already snugly seated (offset={math.hypot(dy, dz)*100:.2f}cm)")


def get_dao_local_extrema(dao):
    verts = [v.co for v in dao.data.vertices]
    hilt_l = min(verts, key=lambda v: v.x).copy()
    tip_l = max(verts, key=lambda v: v.x).copy()
    return hilt_l, tip_l


def push_arm_clear_of_obstacles(rig, act, frames, head_r=0.35, chest_r=0.24, forward_bias=0.0, smooth_r=6):
    """Idempotently push RightArm outward away from oversized chibi head/hair & chest whenever RightHand
    gets closer than head_r/chest_r. Uses dynamic body-relative outward axis so 360-deg spins work cleanly!"""
    sc = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()
    rig.animation_data.action = act
    pb_arm = rig.pose.bones["mixamorig:RightArm"]
    orig_qs = read_bone_quats(rig, act, "mixamorig:RightArm", frames)
    new_qs = []
    max_pushed = 0.0

    for f, q0 in zip(frames, orig_qs):
        sc.frame_set(f)
        deps.update()
        mw = rig.matrix_world
        r_sh = mw @ rig.pose.bones["mixamorig:RightArm"].head
        l_sh = mw @ rig.pose.bones["mixamorig:LeftArm"].head
        rh_p = mw @ rig.pose.bones["mixamorig:RightHand"].head
        head_p = mw @ rig.pose.bones["mixamorig:Head"].head + Vector((0.0, 0.0, 0.16))
        chest_p = mw @ rig.pose.bones["mixamorig:Spine2"].head

        body_right = (r_sh - l_sh)
        body_right.z = 0.0
        if body_right.length < 1e-4:
            body_right = Vector((0.0, -1.0, 0.0))
        body_right.normalize()
        body_fwd = Vector((0.0, 0.0, 1.0)).cross(body_right).normalized()

        arm_vec = rh_p - r_sh
        arm_len = max(0.08, arm_vec.length)
        arm_dir = arm_vec / arm_len

        push_vec = Vector((0.0, 0.0, 0.0))
        d_head = (rh_p - head_p).length
        if d_head < head_r:
            away_h = rh_p - head_p
            if away_h.length < 0.03:
                away_h = body_right + Vector((0.0, 0.0, -0.35))
            # Bias strongly outward-right & slightly down so arm clears giant hair bun!
            away_h = (away_h.normalized() * 0.70 + body_right * 0.55 + Vector((0.0, 0.0, -0.20))).normalized()
            push_vec += away_h * (head_r - d_head)

        d_chest = (rh_p - chest_p).length
        if d_chest < chest_r:
            away_c = rh_p - chest_p
            if away_c.length < 0.03:
                away_c = body_right * 0.6 + body_fwd * 0.8
            away_c = (away_c.normalized() * 0.65 + body_right * 0.45 + body_fwd * forward_bias).normalized()
            push_vec += away_c * (chest_r - d_chest)

        # Optional forward clearance for attack cross-body windup
        if forward_bias > 0.25:
            # Ensure hand isn't buried backward behind chest plane during cross-body swing
            rel = rh_p - chest_p
            fwd_proj = rel.dot(body_fwd)
            if fwd_proj < 0.20 and rel.dot(body_right) < 0.05:
                push_vec += body_fwd * (0.20 - fwd_proj) * 0.85

        if push_vec.length > 1e-4:
            # Project push_vec perpendicular to arm_dir to form exact world-space swing rotation
            perp = push_vec - arm_dir * push_vec.dot(arm_dir)
            if perp.length > 1e-4:
                angle = min(math.radians(48.0), math.atan2(perp.length * 1.15, arm_len))
                axis_w = arm_dir.cross(perp.normalized()).normalized()
                m3 = (mw @ pb_arm.matrix).to_3x3().normalized()
                axis_l = (m3.inverted() @ axis_w).normalized()
                dq = Quaternion(axis_l, angle)
                q_new = (q0 @ dq).normalized()
                if q0.dot(q_new) < 0.0:
                    q_new = -q_new
                new_qs.append(q_new)
                max_pushed = max(max_pushed, math.degrees(angle))
            else:
                new_qs.append(q0.copy())
        else:
            new_qs.append(q0.copy())

    if max_pushed > 0.5:
        is_loop = act.name in ("stand2", "run", "tuozhuai")
        new_qs = gauss_smooth_quats(new_qs, radius=smooth_r, preserve_ends=False, cyclic=is_loop)
        new_qs = clamp_quat_velocity(new_qs, max_deg=10.5, passes=16)
        write_bone_quats(rig, act, "mixamorig:RightArm", frames, new_qs)
        print(f"  [ArmClear] {act.name:9s}: pushed RightArm clear (max {max_pushed:.1f}deg)")


def orient_blade_world_to_target(rig, dao, hilt_l, tip_l, desired_blade_w, desired_edge_w):
    """Compute exact RightHand local rotation_quaternion that points blade toward desired_blade_w
    and rolls cutting edge (-Z Dao local) cleanly toward desired_edge_w in current evaluated pose."""
    deps = bpy.context.evaluated_depsgraph_get()
    deps.update()
    pb_rh = rig.pose.bones["mixamorig:RightHand"]
    q_cur = pb_rh.rotation_quaternion.copy()

    dmw = dao.evaluated_get(deps).matrix_world
    cur_blade_w = ((dmw @ tip_l) - (dmw @ hilt_l)).normalized()
    cur_edge_w = (dmw.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()

    tgt_b = desired_blade_w.normalized()
    q_align_w = cur_blade_w.rotation_difference(tgt_b).normalized()

    e_after = (q_align_w @ cur_edge_w).normalized()
    e_after_p = e_after - tgt_b * e_after.dot(tgt_b)
    e_tgt_p = desired_edge_w - tgt_b * desired_edge_w.dot(tgt_b)
    if e_after_p.length > 1e-4 and e_tgt_p.length > 1e-4:
        e_after_p.normalize()
        e_tgt_p.normalize()
        roll_q = e_after_p.rotation_difference(e_tgt_p)
        q_align_w = (roll_q @ q_align_w).normalized()

    rh_m3 = (rig.matrix_world @ pb_rh.matrix).to_3x3().normalized()
    rh_q_w = rh_m3.to_quaternion().normalized()
    dq_local = (rh_q_w.inverted() @ q_align_w @ rh_q_w).normalized()
    q_target = (q_cur @ dq_local).normalized()
    if q_cur.dot(q_target) < 0.0:
        q_target = -q_target
    return q_target


def polish_all_actions(rig, dao):
    hilt_l, tip_l = get_dao_local_extrema(dao)
    sc = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()

    # Step A: Dynamic, idempotent arm clearance on actions where chibi head/hair/chest interfere
    arm_clear_specs = {
        "stand2": (0.32, 0.22, 0.0, 6),
        "run": (0.32, 0.22, 0.0, 4),
        "attack": (0.34, 0.25, 0.70, 5),
        "action1a": (0.34, 0.25, 0.15, 5),
        "action1b": (0.36, 0.26, 0.10, 6),
        "action1c": (0.38, 0.28, 0.15, 6),
        "win": (0.33, 0.23, 0.0, 8),
    }
    for aname, (hr, cr, fb, sr) in arm_clear_specs.items():
        if aname not in bpy.data.actions:
            continue
        act = bpy.data.actions[aname]
        f0, f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))
        frames = list(range(f0, f1 + 1))
        # Two gentle passes converge cleanly without overshooting
        push_arm_clear_of_obstacles(rig, act, frames, head_r=hr, chest_r=cr, forward_bias=fb, smooth_r=sr)
        push_arm_clear_of_obstacles(rig, act, frames, head_r=hr, chest_r=cr, forward_bias=fb, smooth_r=sr)

    # Extra smoothness guarantee on action1a 0.72s..0.85s arm bones
    if "action1a" in bpy.data.actions:
        act = bpy.data.actions["action1a"]
        f0, f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))
        frames = list(range(f0, f1 + 1))
        for bn in ["mixamorig:RightShoulder", "mixamorig:RightArm", "mixamorig:RightForeArm"]:
            qs = read_bone_quats(rig, act, bn, frames)
            qs = gauss_smooth_quats(qs, radius=2, preserve_ends=False)
            qs = clamp_quat_velocity(qs, max_deg=10.5, passes=16)
            write_bone_quats(rig, act, bn, frames, qs)

    # Step B: Continuous, screen-plane-aware blade & cutting-edge choreography for ALL 10 actions!
    attack_blade_knots = [
        (0.00, STAND2_BLADE),
        (0.14, Vector((0.36, -0.76, -0.54)).normalized()),
        (0.34, Vector((0.62, 0.74, -0.26)).normalized()),   # Wide heroic forward-left chamber (zero self-stab!)
        (0.50, Vector((0.92, -0.24, 0.30)).normalized()),   # Explosive forward-right slash (Hit!)
        (0.66, Vector((0.40, -0.80, 0.44)).normalized()),   # High-right follow-through
        (0.84, Vector((-0.26, -0.82, -0.51)).normalized()), # Outward-back low recovery arc
        (1.00, STAND2_BLADE),
    ]
    attack_edge_knots = [
        (0.00, STAND2_EDGE),
        (0.18, Vector((0.46, 0.24, -0.85)).normalized()),
        (0.36, Vector((0.22, 0.16, -0.96)).normalized()),   # Broad silver face to camera, sharp edge downward-forward!
        (0.52, Vector((0.32, -0.50, -0.80)).normalized()),  # Edge leading forward-down-right
        (0.70, Vector((0.45, -0.25, -0.86)).normalized()),
        (1.00, STAND2_EDGE),
    ]

    action1b_blade_knots = [
        (0.00, STAND2_BLADE),
        (0.24, Vector((-0.62, -0.50, 0.60)).normalized()),  # High back-left wind-up behind shoulder (zero head clip!)
        (0.38, Vector((0.42, -0.54, 0.73)).normalized()),   # Sweeping overhead arc clear of face
        (0.55, Vector((0.86, 0.24, -0.45)).normalized()),   # Fierce forward-downward cleave impact!
        (0.76, Vector((0.10, -0.84, -0.53)).normalized()),  # Clean outward-right-low sweep back
        (1.00, STAND2_BLADE),
    ]
    action1b_edge_knots = [
        (0.00, STAND2_EDGE),
        (0.24, Vector((0.52, 0.34, 0.78)).normalized()),    # 90deg to raised blade -> 100% broad crescent face to camera!
        (0.38, Vector((0.68, 0.35, -0.64)).normalized()),   # Leading edge slicing forward-downward
        (0.55, Vector((-0.36, -0.26, -0.89)).normalized()), # 88deg to cleave blade -> full wide silver blade to camera!
        (1.00, STAND2_EDGE),
    ]

    for act in sorted(bpy.data.actions, key=lambda a: a.name):
        aname = act.name
        rig.animation_data.action = act
        f0, f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))
        frames = list(range(f0, f1 + 1))
        n = len(frames)
        new_rh_qs = []

        for idx, f in enumerate(frames):
            sc.frame_set(f)
            deps.update()
            u = idx / max(1, n - 1)
            mw = rig.matrix_world
            chest_p = mw @ rig.pose.bones["mixamorig:Spine2"].head
            rh_p = mw @ rig.pose.bones["mixamorig:RightHand"].head

            # Dynamic radial outward vector in XY plane + CLOCKWISE spin tangent (+rad.y, -rad.x, 0)
            rad_xy = Vector((rh_p.x - chest_p.x, rh_p.y - chest_p.y, 0.0))
            if rad_xy.length < 0.05:
                r_sh = mw @ rig.pose.bones["mixamorig:RightArm"].head
                l_sh = mw @ rig.pose.bones["mixamorig:LeftArm"].head
                rad_xy = Vector((r_sh.x - l_sh.x, r_sh.y - l_sh.y, 0.0))
            if rad_xy.length < 1e-4:
                rad_xy = Vector((0.0, -1.0, 0.0))
            rad_xy.normalize()
            cw_tangent = Vector((rad_xy.y, -rad_xy.x, 0.0)).normalized()

            if aname == "stand2":
                # Subtle living breathing sway in screen-plane poised guard
                sway = 0.025 * math.sin(u * math.pi * 2.0)
                tgt_b = (STAND2_BLADE + Vector((0.0, 0.0, sway))).normalized()
                tgt_e = STAND2_EDGE
            elif aname == "run":
                # Horizontal swept-back anime sprint carry (横握平持在身侧向后)
                bob = 0.045 * math.sin(u * math.pi * 4.0)
                tgt_b = Vector((-0.82, -0.56, -0.07 + bob)).normalized()
                tgt_e = Vector((0.05, -0.08, -0.99)).normalized()
            elif aname == "tuozhuai":
                # Relaxed back-downward dangle in screen plane (flat side to camera, clear of boots/face)
                sway = 0.04 * math.sin(u * math.pi * 2.0)
                tgt_b = Vector((-0.56 + sway, -0.48, -0.67)).normalized()
                tgt_e = Vector((0.55, 0.42, -0.72)).normalized()
            elif aname == "win":
                # Graceful victory carry matching stand2 (zero chin/chest crossing!)
                sway = 0.05 * math.sin(u * math.pi * 2.0)
                tgt_b = Vector((-0.68, -0.56, -0.46 + sway)).normalized()
                tgt_e = STAND2_EDGE
            elif aname == "attack":
                tgt_b = sample_vec_track(attack_blade_knots, u)
                tgt_e = sample_vec_track(attack_edge_knots, u)
            elif aname == "action1b":
                tgt_b = sample_vec_track(action1b_blade_knots, u)
                tgt_e = sample_vec_track(action1b_edge_knots, u)
            elif aname in ("action1a", "action1c"):
                # Continuous 360-deg CLOCKWISE spin slash: blade radially outward, cutting edge leading CW spin!
                spin_w = smoothstep(0.02, 0.14, u) * (1.0 - smoothstep(0.84, 0.98, u))
                z_arc = -0.10 + 0.16 * math.sin(u * math.pi)
                spin_b = (rad_xy * 0.88 - cw_tangent * 0.34 + Vector((0.0, 0.0, z_arc))).normalized()
                spin_e = (cw_tangent * 0.82 + Vector((0.0, 0.0, -0.57))).normalized()
                # Smoothly slerp between poised STAND2 stance and spin stance at start/end
                qb = STAND2_BLADE.rotation_difference(spin_b)
                qe = STAND2_EDGE.rotation_difference(spin_e)
                tgt_b = (Quaternion().slerp(qb, spin_w) @ STAND2_BLADE).normalized()
                tgt_e = (Quaternion().slerp(qe, spin_w) @ STAND2_EDGE).normalized()
            else:
                # hurt / action2: clean poised outward-back-down stance matching stand2
                tgt_b = STAND2_BLADE
                tgt_e = STAND2_EDGE

            q = orient_blade_world_to_target(rig, dao, hilt_l, tip_l, tgt_b, tgt_e)
            new_rh_qs.append(q)

        # Unwrap, smooth & strictly velocity-clamp RightHand (zero pops, seamless loop for cyclic clips!)
        is_loop = aname in ("stand2", "run", "tuozhuai")
        new_rh_qs = gauss_smooth_quats(new_rh_qs, radius=3, preserve_ends=False, cyclic=is_loop)
        if is_loop and n > 12:
            blend_n = min(8, n // 4)
            q0 = new_rh_qs[0]
            for k in range(blend_n):
                i = n - blend_n + k
                t = smoothstep(0.0, float(blend_n), float(k + 1))
                qt = q0 if new_rh_qs[i].dot(q0) >= 0.0 else -q0
                new_rh_qs[i] = new_rh_qs[i].slerp(qt, t).normalized()
        new_rh_qs = clamp_quat_velocity(new_rh_qs, max_deg=10.5, passes=24)
        write_bone_quats(rig, act, "mixamorig:RightHand", frames, new_rh_qs)

        # Audit metrics
        min_hd = 9.9
        min_ch = 9.9
        max_tip_move = 0.0
        prev_t = None
        for f in frames:
            sc.frame_set(f)
            deps.update()
            dmw = dao.evaluated_get(deps).matrix_world
            ph, pt = dmw @ hilt_l, dmw @ tip_l
            if prev_t is not None:
                max_tip_move = max(max_tip_move, (pt - prev_t).length)
            prev_t = pt.copy()
            hp = rig.matrix_world @ rig.pose.bones["mixamorig:Head"].head + Vector((0.0, 0.0, 0.15))
            cp = rig.matrix_world @ rig.pose.bones["mixamorig:Spine2"].head
            for s in (0.30, 0.50, 0.70, 0.92):
                p = ph.lerp(pt, s)
                min_hd = min(min_hd, (p - hp).length)
                min_ch = min(min_ch, (p - cp).length)
        max_step = max((quat_deg(new_rh_qs[i - 1], new_rh_qs[i]) for i in range(1, n)), default=0.0)
        print(f"  [Choreo] {aname:9s}: minHead={min_hd:.3f}m  minChest={min_ch:.3f}m  maxTipStep={max_tip_move:.3f}m  maxRhStep={max_step:.1f}deg")


def render_v2_qa_shots():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=GLB_PATH)
    sc = bpy.context.scene
    sc.render.engine = "BLENDER_EEVEE"
    sc.render.resolution_x = 384
    sc.render.resolution_y = 384
    sc.world = bpy.data.worlds.new("QA")
    sc.world.use_nodes = True
    sc.world.node_tree.nodes["Background"].inputs[0].default_value = (0.14, 0.13, 0.20, 1.0)
    sc.world.node_tree.nodes["Background"].inputs[1].default_value = 1.35
    lt = bpy.data.objects.new("Sun", bpy.data.lights.new("Sun", "SUN"))
    lt.data.energy = 2.6
    lt.rotation_euler = (math.radians(40), math.radians(15), math.radians(-35))
    sc.collection.objects.link(lt)
    cam = bpy.data.objects.new("Cam", bpy.data.cameras.new("Cam"))
    sc.collection.objects.link(cam)
    sc.camera = cam
    # Exact Spine 4.1 3/4 camera angle (yaw=55deg, pitch=4deg): character faces front-right!
    dist = 2.05
    yaw = math.radians(55.0)
    pitch = math.radians(4.0)
    target = Vector((0.02, 0.0, 0.50))
    cam.location = target + Vector((
        dist * math.cos(pitch) * math.cos(yaw),
        -dist * math.cos(pitch) * math.sin(yaw),
        dist * math.sin(pitch),
    ))
    cam.data.lens = 52
    cam.rotation_euler = (target - cam.location).to_track_quat("-Z", "Y").to_euler()

    rig = bpy.data.objects["H30116_Rig"]
    shots = [
        ("stand2", 0.20, "v2_stand2.png"),
        ("run", 0.40, "v2_run.png"),
        ("attack", 0.30, "v2_attack_windup.png"),
        ("attack", 0.52, "v2_attack_hit.png"),
        ("action1a", 0.60, "v2_action1a_078s.png"),
        ("action1b", 0.24, "v2_action1b_raise.png"),
        ("action1b", 0.52, "v2_action1b_cleave.png"),
        ("action1c", 0.38, "v2_action1c_spin.png"),
        ("tuozhuai", 0.25, "v2_tuozhuai.png"),
        ("win", 0.35, "v2_win.png"),
    ]
    for aname, fr, fn in shots:
        a = bpy.data.actions[aname]
        rig.animation_data.action = a
        f = int(round(a.frame_range[0] + fr * (a.frame_range[1] - a.frame_range[0])))
        sc.frame_set(f)
        sc.render.filepath = os.path.join(QA_DIR, fn)
        bpy.ops.render.render(write_still=True)
    print("V2_QA_RENDERS_DONE")


def main():
    bpy.ops.wm.open_mainfile(filepath=BLEND_PATH)
    rig = bpy.data.objects["H30116_Rig"]
    dao = bpy.data.objects["H30116_Dao"]
    sc = bpy.context.scene
    sc.render.fps = 60
    sc.render.fps_base = 1.0

    slim_hilt_and_seat_grip(dao, rig)
    polish_all_actions(rig, dao)

    if "stand2" in bpy.data.actions:
        rig.animation_data.action = bpy.data.actions["stand2"]
    sc.frame_set(1)
    bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH)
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
    render_v2_qa_shots()


if __name__ == "__main__":
    main()
