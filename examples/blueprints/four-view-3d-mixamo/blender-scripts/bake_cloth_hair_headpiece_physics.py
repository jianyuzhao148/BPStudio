"""
Blender 5.1 Secondary Physics Rig & 120Hz Spring-Damper + Capsule Anti-Clipping Baker
Covers all three secondary motion systems across all 10 H30116 animations:
  1. Headpiece Tassels (头饰流苏): Tassel.L -> TasselTip.L, Tassel.R -> TasselTip.R, TasselBack
  2. Flowing Hair (长发): Hair.L -> HairTip.L, Hair.R -> HairTip.R, HairBack -> HairBackTip
  3. Layered Lotus Skirt Cloth (裙摆布料): PetalFront.L/R -> PetalFrontTip.L/R, PetalBack.L/R -> PetalBackTip.L/R

Uses world-space Verlet/Spring-Damper chains (gravity + inertia + centrifugal whip + breeze
+ torso/head/thigh/shin capsule collision push-out) baked cleanly into skeletal keyframes.
"""

import math
import os
import bpy
from mathutils import Quaternion, Vector

BASE_DIR = r"F:\BPStudio\examples\blueprints\four-view-3d-mixamo"
OUT_DIR = os.path.join(BASE_DIR, "output", "codex-blender-fixed")
BLEND_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.blend")
GLB_PATH = os.path.join(OUT_DIR, "H30116_Moon_Eclipse.glb")

LOOP_ACTIONS = {"stand2", "run", "tuozhuai"}


def smoothstep(edge0, edge1, x):
    if abs(edge1 - edge0) < 1e-6:
        return 1.0 if x >= edge1 else 0.0
    t = max(0.0, min(1.0, (x - edge0) / (edge1 - edge0)))
    return t * t * (3.0 - 2.0 * t)


def closest_point_on_segment(p, a, b):
    ab = b - a
    ab_len2 = ab.length_squared
    if ab_len2 < 1e-8:
        return a.copy()
    t = max(0.0, min(1.0, (p - a).dot(ab) / ab_len2))
    return a + ab * t


def push_out_of_capsule(p, a, b, radius, outward_bias=None):
    c = closest_point_on_segment(p, a, b)
    diff = p - c
    dist = diff.length
    if dist >= radius:
        return p
    if dist < 1e-5:
        n = outward_bias.normalized() if outward_bias and outward_bias.length > 1e-5 else Vector((-1.0, 0.0, 0.0))
    else:
        n = diff / dist
        if outward_bias is not None and outward_bias.length > 1e-5:
            ob = outward_bias.normalized()
            if n.dot(ob) < 0.25:
                n = (n.lerp(ob, 0.65)).normalized()
    return c + n * (radius + 0.002)


def add_or_update_secondary_bones(rig, char):
    """Add headpiece tassel chains, center-back hair chain, and skirt petal tip bones."""
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode="EDIT")
    eb = rig.data.edit_bones

    def ensure_bone(name, parent_name, head, tail, connected=False):
        b = eb.get(name)
        if b is None:
            b = eb.new(name)
        b.parent = eb[parent_name]
        b.use_connect = connected
        b.head = Vector(head)
        b.tail = Vector(tail)
        b.use_deform = True
        return b

    # 1. Headpiece Side Tassels (Left +Y, Right -Y) — 2-segment silky pendulum chains
    ensure_bone("Tassel.L", "mixamorig:Head", (-0.145, 0.194, 0.752), (-0.151, 0.204, 0.655), False)
    ensure_bone("TasselTip.L", "Tassel.L", (-0.151, 0.204, 0.655), (-0.156, 0.212, 0.542), True)

    ensure_bone("Tassel.R", "mixamorig:Head", (-0.145, -0.194, 0.752), (-0.151, -0.202, 0.655), False)
    ensure_bone("TasselTip.R", "Tassel.R", (-0.151, -0.202, 0.655), (-0.156, -0.208, 0.542), True)

    # 2. Center-back Hairpin Tassel (hanging from back pearl bead loop)
    # Locate exact back center x in z=[0.58..0.72], |y|<0.035 from mesh
    me = char.data
    bt_pts = [v.co for v in me.vertices if abs(v.co.y) < 0.032 and 0.58 < v.co.z < 0.72 and v.co.x < -0.05]
    bt_x = min((p.x for p in bt_pts), default=-0.115) + 0.015
    ensure_bone("TasselBack", "mixamorig:Head", (bt_x, 0.0, 0.705), (bt_x - 0.010, 0.0, 0.585), False)

    # 3. Center-back flowing hair chain (fills center gap between Hair.L and Hair.R)
    ensure_bone("HairBack", "mixamorig:Head", (-0.085, 0.0, 0.585), (-0.145, 0.0, 0.415), False)
    ensure_bone("HairBackTip", "HairBack", (-0.145, 0.0, 0.415), (-0.215, 0.0, 0.265), True)

    # 4. Skirt Petal Tip Bones (split existing 4 single-segment petals into flexible 2-segment cloth chains)
    petal_defs = [
        ("PetalFront.L", "PetalFrontTip.L", (0.090, 0.073, 0.346), (0.122, 0.098, 0.235), (0.155, 0.128, 0.112)),
        ("PetalFront.R", "PetalFrontTip.R", (0.090, -0.073, 0.346), (0.122, -0.098, 0.235), (0.155, -0.128, 0.112)),
        ("PetalBack.L", "PetalBackTip.L", (0.039, 0.073, 0.346), (0.002, 0.098, 0.235), (-0.045, 0.132, 0.108)),
        ("PetalBack.R", "PetalBackTip.R", (0.039, -0.073, 0.346), (0.002, -0.098, 0.235), (-0.045, -0.132, 0.108)),
    ]
    for parent_p, tip_p, h0, m0, t0 in petal_defs:
        pb = eb[parent_p]
        pb.head = Vector(h0)
        pb.tail = Vector(m0)
        ensure_bone(tip_p, parent_p, m0, t0, True)

    bpy.ops.object.mode_set(mode="OBJECT")

    # Ensure QUATERNION rotation mode on all secondary bones
    sec_names = [
        "Tassel.L", "TasselTip.L", "Tassel.R", "TasselTip.R", "TasselBack",
        "Hair.L", "HairTip.L", "Hair.R", "HairTip.R", "HairBack", "HairBackTip",
        "PetalFront.L", "PetalFrontTip.L", "PetalFront.R", "PetalFrontTip.R",
        "PetalBack.L", "PetalBackTip.L", "PetalBack.R", "PetalBackTip.R",
    ]
    for bn in sec_names:
        rig.pose.bones[bn].rotation_mode = "QUATERNION"
    print(f"[Rig] Total bones after adding headpiece/hair/cloth chains: {len(rig.data.bones)}")


def paint_secondary_weights(char):
    """Smoothly transfer weights onto new Tassel, HairBack, and Skirt Tip vertex groups without touching face/limbs."""
    me = char.data

    def get_vg(name):
        vg = char.vertex_groups.get(name)
        if vg is None:
            vg = char.vertex_groups.new(name=name)
        return vg

    vg_head = get_vg("mixamorig:Head")
    vg_tl, vg_tlt = get_vg("Tassel.L"), get_vg("TasselTip.L")
    vg_tr, vg_trt = get_vg("Tassel.R"), get_vg("TasselTip.R")
    vg_tb = get_vg("TasselBack")
    vg_hb, vg_hbt = get_vg("HairBack"), get_vg("HairBackTip")
    vg_hl, vg_hlt = get_vg("Hair.L"), get_vg("HairTip.L")
    vg_hr, vg_hrt = get_vg("Hair.R"), get_vg("HairTip.R")

    petal_pairs = [
        (get_vg("PetalFront.L"), get_vg("PetalFrontTip.L")),
        (get_vg("PetalFront.R"), get_vg("PetalFrontTip.R")),
        (get_vg("PetalBack.L"), get_vg("PetalBackTip.L")),
        (get_vg("PetalBack.R"), get_vg("PetalBackTip.R")),
    ]

    counts = {"Tassel.L": 0, "Tassel.R": 0, "TasselBack": 0, "HairBack": 0, "PetalTips": 0}

    for v in me.vertices:
        idx = v.index
        co = v.co
        # Map current weights for this vertex
        wmap = {}
        for g in v.groups:
            wmap[char.vertex_groups[g.group].name] = g.weight

        # 1. Left & Right Hairpin Tassels (strict spatial box behind ears, |y|>0.172, x<-0.065, z in 0.54..0.758)
        if co.x < -0.065 and 0.535 < co.z < 0.758 and abs(co.y) > 0.172:
            # Smooth root pin near hairpin tip z=0.755 -> full tassel motion below z=0.725
            t_free = 1.0 - smoothstep(0.715, 0.756, co.z)
            # Smooth lateral separation from skull hair bun (|y|=0.172..0.186)
            lat = smoothstep(0.172, 0.186, abs(co.y))
            w_tassel = t_free * lat
            if w_tassel > 0.02:
                tip_frac = 1.0 - smoothstep(0.575, 0.675, co.z)
                w_upper = w_tassel * (1.0 - tip_frac)
                w_tip = w_tassel * tip_frac
                w_keep = max(0.0, 1.0 - w_tassel)
                # Clear existing and set clean Head + Tassel weights
                for g_name in list(wmap.keys()):
                    char.vertex_groups[g_name].remove([idx])
                if w_keep > 1e-4:
                    vg_head.add([idx], w_keep, "REPLACE")
                if co.y > 0:
                    if w_upper > 1e-4:
                        vg_tl.add([idx], w_upper, "REPLACE")
                    if w_tip > 1e-4:
                        vg_tlt.add([idx], w_tip, "REPLACE")
                    counts["Tassel.L"] += 1
                else:
                    if w_upper > 1e-4:
                        vg_tr.add([idx], w_upper, "REPLACE")
                    if w_tip > 1e-4:
                        vg_trt.add([idx], w_tip, "REPLACE")
                    counts["Tassel.R"] += 1
                continue

        # 2. Center-Back Pearl Tassel (back.png center pendant: |y|<0.028, x<-0.105, z in 0.585..0.705)
        if abs(co.y) < 0.028 and co.x < -0.105 and 0.585 < co.z < 0.705 and wmap.get("mixamorig:Head", 0.0) > 0.5:
            t_free = (1.0 - smoothstep(0.675, 0.705, co.z)) * (1.0 - smoothstep(0.016, 0.028, abs(co.y)))
            if t_free > 0.05:
                for g_name in list(wmap.keys()):
                    char.vertex_groups[g_name].remove([idx])
                vg_head.add([idx], 1.0 - t_free, "REPLACE")
                vg_tb.add([idx], t_free, "REPLACE")
                counts["TasselBack"] += 1
                continue

        # 3. Center-back long hair (x < -0.075, |y| < 0.085, z in 0.22..0.58)
        if co.x < -0.075 and abs(co.y) < 0.085 and 0.22 < co.z < 0.58:
            # Only affect vertices that belong to Head/Hair (never torso/legs/arms)
            hair_or_head = (
                wmap.get("mixamorig:Head", 0.0)
                + wmap.get("Hair.L", 0.0) + wmap.get("HairTip.L", 0.0)
                + wmap.get("Hair.R", 0.0) + wmap.get("HairTip.R", 0.0)
            )
            if hair_or_head > 0.45:
                center_mask = 1.0 - smoothstep(0.030, 0.085, abs(co.y))
                z_free = 1.0 - smoothstep(0.51, 0.58, co.z)
                hb_total = hair_or_head * center_mask * z_free
                if hb_total > 0.04:
                    tip_f = 1.0 - smoothstep(0.30, 0.44, co.z)
                    scale_old = max(0.0, 1.0 - center_mask * z_free)
                    for g_name, gw in wmap.items():
                        if g_name in ("mixamorig:Head", "Hair.L", "HairTip.L", "Hair.R", "HairTip.R"):
                            nw = gw * scale_old
                            if nw > 1e-4:
                                char.vertex_groups[g_name].add([idx], nw, "REPLACE")
                            else:
                                char.vertex_groups[g_name].remove([idx])
                    if hb_total * (1.0 - tip_f) > 1e-4:
                        vg_hb.add([idx], hb_total * (1.0 - tip_f), "REPLACE")
                    if hb_total * tip_f > 1e-4:
                        vg_hbt.add([idx], hb_total * tip_f, "REPLACE")
                    counts["HairBack"] += 1

    # 4. Split existing Skirt Petal weights smoothly into upper Petal + lower PetalTip (idempotent!)
    has_existing_tips = any(
        any(g.group == vg_tip.index and g.weight > 0.01 for g in v.groups)
        for v in me.vertices
        for _, vg_tip in petal_pairs
    )
    if not has_existing_tips:
        for v in me.vertices:
            idx = v.index
            co = v.co
            if co.z >= 0.285:
                continue
            wmap = {char.vertex_groups[g.group].name: g.weight for g in v.groups}
            for vg_p, vg_tip in petal_pairs:
                pw = wmap.get(vg_p.name, 0.0)
                if pw > 0.04:
                    tip_f = 1.0 - smoothstep(0.145, 0.275, co.z)
                    if tip_f > 0.02:
                        vg_p.add([idx], pw * (1.0 - tip_f), "REPLACE")
                        vg_tip.add([idx], pw * tip_f, "REPLACE")
                        counts["PetalTips"] += 1

    # Limit to 4 bone influences per vertex & normalize cleanly for glTF 2.0
    bpy.context.view_layer.objects.active = char
    bpy.ops.object.vertex_group_limit_total(group_select_mode="ALL", limit=4)
    bpy.ops.object.vertex_group_normalize_all(group_select_mode="ALL", lock_active=False)
    print("[Weights] Painted & normalized (max 4 influences) secondary weights:", counts)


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


def write_bone_quat_keyframes(rig, action, bone_name, frames, quats):
    """Write quaternion keyframes cleanly into Blender 5.1 action slot."""
    rig.animation_data.action = action
    pb = rig.pose.bones[bone_name]
    pb.rotation_mode = "QUATERNION"
    dp = f'pose.bones["{bone_name}"].rotation_quaternion'

    # Unwrap hemisphere continuity
    qs = [quats[0].normalized()]
    for q in quats[1:]:
        qn = q.normalized()
        if qs[-1].dot(qn) < 0.0:
            qn = -qn
        qs.append(qn)

    # Ensure fcurves exist by inserting one keyframe if needed
    fcurves = [None, None, None, None]
    for fc in iter_action_fcurves(action):
        if fc.data_path == dp and 0 <= fc.array_index < 4:
            fcurves[fc.array_index] = fc
    if any(fc is None for fc in fcurves):
        pb.rotation_quaternion = qs[0]
        pb.keyframe_insert(data_path="rotation_quaternion", frame=frames[0])
        fcurves = [None, None, None, None]
        for fc in iter_action_fcurves(action):
            if fc.data_path == dp and 0 <= fc.array_index < 4:
                fcurves[fc.array_index] = fc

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


def simulate_actions_secondary_physics(rig, actions):
    """Run 120Hz world-space spring-damper + capsule collision solver on all 3 secondary systems.
       Supports both a single action `[act]` AND a continuous chained combo `[action1a, action1b, action1c]`
       so hair/tassels/skirt flow unbroken across combo seams with ZERO pop!"""
    scene = bpy.context.scene
    deps = bpy.context.evaluated_depsgraph_get()
    is_chained = len(actions) > 1
    first_act = actions[0]
    is_loop = (not is_chained) and (first_act.name in LOOP_ACTIONS)

    # Chain definitions: ordered parent-before-child!
    # stiffness (spring k), damping, gravity, wind_amp, max_deg, collider_kind, phase
    chains = [
        # Headpiece Tassels — light, expressive, gravity-driven pendulums!
        ("Tassel.L",       "mixamorig:Head", 22.0, 4.4, 2.8, 0.22, 34.0, "tassel", 0.0),
        ("TasselTip.L",    "Tassel.L",       18.0, 3.8, 3.2, 0.32, 42.0, "tassel", 0.7),
        ("Tassel.R",       "mixamorig:Head", 22.0, 4.4, 2.8, 0.22, 34.0, "tassel", 1.3),
        ("TasselTip.R",    "Tassel.R",       18.0, 3.8, 3.2, 0.32, 42.0, "tassel", 2.0),
        ("TasselBack",     "mixamorig:Head", 24.0, 4.6, 2.5, 0.20, 30.0, "tassel", 2.6),

        # Flowing Long Hair — rich follow-through, anti-clip torso & shoulders!
        ("Hair.L",         "mixamorig:Head", 28.0, 5.8, 1.5, 0.42, 24.0, "hair",   0.2),
        ("HairTip.L",      "Hair.L",         18.0, 4.4, 1.9, 0.68, 36.0, "hair",   0.9),
        ("Hair.R",         "mixamorig:Head", 28.0, 5.8, 1.5, 0.42, 24.0, "hair",   1.5),
        ("HairTip.R",      "Hair.R",         18.0, 4.4, 1.9, 0.68, 36.0, "hair",   2.2),
        ("HairBack",       "mixamorig:Head", 26.0, 5.6, 1.6, 0.46, 24.0, "hair",   0.6),
        ("HairBackTip",    "HairBack",       17.0, 4.2, 2.0, 0.72, 36.0, "hair",   1.4),

        # Layered Lotus Skirt Cloth — structured upper, silky flowing hem + leg anti-clip!
        ("PetalFront.L",   "mixamorig:Hips", 44.0, 7.8, 0.9, 0.16, 30.0, "skirt",  0.3),
        ("PetalFrontTip.L","PetalFront.L",   30.0, 5.8, 1.2, 0.30, 40.0, "skirt",  1.0),
        ("PetalFront.R",   "mixamorig:Hips", 44.0, 7.8, 0.9, 0.16, 30.0, "skirt",  1.6),
        ("PetalFrontTip.R","PetalFront.R",   30.0, 5.8, 1.2, 0.30, 40.0, "skirt",  2.3),
        ("PetalBack.L",    "mixamorig:Hips", 38.0, 6.8, 1.0, 0.22, 32.0, "skirt",  0.8),
        ("PetalBackTip.L", "PetalBack.L",    26.0, 5.2, 1.3, 0.36, 42.0, "skirt",  1.5),
        ("PetalBack.R",    "mixamorig:Hips", 38.0, 6.8, 1.0, 0.22, 32.0, "skirt",  2.1),
        ("PetalBackTip.R", "PetalBack.R",    26.0, 5.2, 1.3, 0.36, 42.0, "skirt",  2.8),
    ]
    sec_set = {c[0] for c in chains}

    # Precompute rest bone transforms in rig-local space
    rest_len = {}
    rest_rel_mat = {}
    rest_local_dir = {}
    for bname, pname, *_ in chains:
        b = rig.data.bones[bname]
        pb = rig.data.bones[pname]
        rest_len[bname] = max(0.02, (b.tail_local - b.head_local).length)
        rest_rel_mat[bname] = pb.matrix_local.inverted() @ b.matrix_local
        rest_local_dir[bname] = Vector((0.0, 1.0, 0.0))  # Blender bone +Y points head->tail

    # Pre-sample base rig bone world transforms for every frame (with secondary bones reset to identity)
    base_bone_names = [
        "mixamorig:Hips", "mixamorig:Spine", "mixamorig:Spine1", "mixamorig:Spine2",
        "mixamorig:Neck", "mixamorig:Head",
        "mixamorig:LeftShoulder", "mixamorig:RightShoulder",
        "mixamorig:LeftUpLeg", "mixamorig:LeftLeg", "mixamorig:LeftFoot",
        "mixamorig:RightUpLeg", "mixamorig:RightLeg", "mixamorig:RightFoot",
    ]
    frame_base = []
    seg_meta = []  # [(act, frames_list, start_idx_in_frame_base, len_frames), ...]
    for a_idx, act in enumerate(actions):
        rig.animation_data.action = act
        f0, f1 = int(round(act.frame_range[0])), int(round(act.frame_range[1]))
        act_frames = list(range(f0, f1 + 1))
        if a_idx == 0:
            seg_start = 0
            sample_frames = act_frames
        else:
            # Share exact seam frame with previous action's final frame (zero double-step stutter!)
            seg_start = len(frame_base) - 1
            sample_frames = act_frames[1:]
        seg_meta.append((act, act_frames, seg_start, len(act_frames)))
        for f in sample_frames:
            scene.frame_set(f)
            for bn in sec_set:
                rig.pose.bones[bn].rotation_quaternion = Quaternion((1.0, 0.0, 0.0, 0.0))
            deps.update()
            snap = {}
            mw = rig.matrix_world
            for bn in base_bone_names:
                pbone = rig.pose.bones[bn]
                m_w = mw @ pbone.matrix
                snap[bn] = (m_w.copy(), (mw @ pbone.head).copy(), (mw @ pbone.tail).copy())
            frame_base.append(snap)

    n_frames = len(frame_base)
    # Extra directional wind boost for running / hanging / victory
    aname_ref = first_act.name
    run_wind_x = -0.85 if aname_ref == "run" else (-0.28 if aname_ref in ("attack", "action1a", "action1b", "action1c") else -0.14)
    if aname_ref == "stand2":
        run_wind_x = -0.10
    elif aname_ref == "win":
        run_wind_x = -0.22

    # Build simulation schedule (warm-up + recorded pass)
    if is_loop:
        # 2 full cycles; record the 2nd cycle for seamless periodic motion
        schedule = list(range(n_frames)) + list(range(n_frames))
        record_start = n_frames
    else:
        # 20 frames pre-roll at frame 0, then record full animation
        schedule = [0] * 20 + list(range(n_frames))
        record_start = 20

    dt_frame = 1.0 / 60.0
    substeps = 2
    dt = dt_frame / substeps

    # State per secondary bone: simulated world tail pos & velocity
    sim_pos = {}
    sim_vel = {}
    recorded = {c[0]: [] for c in chains}

    # Initialize world transforms at frame 0
    cur_world_mat = {}
    snap0 = frame_base[0]
    for bn in base_bone_names:
        cur_world_mat[bn] = snap0[bn][0]
    for bname, pname, *_ in chains:
        m_rest = cur_world_mat[pname] @ rest_rel_mat[bname]
        cur_world_mat[bname] = m_rest
        head_w = m_rest.translation.copy()
        tail_w = m_rest @ Vector((0.0, rest_len[bname], 0.0))
        sim_pos[bname] = tail_w
        sim_vel[bname] = Vector((0.0, 0.0, 0.0))

    prev_hips_pos = snap0["mixamorig:Hips"][1].copy()

    for step_idx, fi in enumerate(schedule):
        snap = frame_base[fi]
        t_sim = step_idx * dt_frame

        # Collider capsules in world space for this frame
        hips_p = snap["mixamorig:Hips"][1]
        spine_p = snap["mixamorig:Spine"][1]
        spine2_p = snap["mixamorig:Spine2"][1]
        neck_p = snap["mixamorig:Neck"][1]
        head_p = snap["mixamorig:Head"][1]
        head_ctr = head_p + Vector((0.0, 0.0, 0.125))
        l_sh = snap["mixamorig:LeftShoulder"][2]
        r_sh = snap["mixamorig:RightShoulder"][2]
        lu_h, lu_t = snap["mixamorig:LeftUpLeg"][1], snap["mixamorig:LeftLeg"][1]
        ll_t = snap["mixamorig:LeftFoot"][1]
        ru_h, ru_t = snap["mixamorig:RightUpLeg"][1], snap["mixamorig:RightLeg"][1]
        rl_t = snap["mixamorig:RightFoot"][1]

        hips_vel = (hips_p - prev_hips_pos) / dt_frame
        prev_hips_pos = hips_p.copy()

        # Populate base bone world mats
        for bn in base_bone_names:
            cur_world_mat[bn] = snap[bn][0]

        frame_local_quats = {}
        for bname, pname, k_spring, damping, grav, wind_amp, max_deg, ckind, phase in chains:
            parent_mw = cur_world_mat[pname]
            rest_mw = parent_mw @ rest_rel_mat[bname]
            head_w = rest_mw.translation
            rest_dir_w = (rest_mw.to_3x3() @ Vector((0.0, 1.0, 0.0))).normalized()
            blen = rest_len[bname]
            rest_tail_w = head_w + rest_dir_w * blen

            pos = sim_pos[bname]
            vel = sim_vel[bname]

            for _ in range(substeps):
                # Multi-frequency organic anime wind (gentle sway + gust wave)
                w_wave = math.sin(t_sim * 3.8 + phase) * 0.65 + math.sin(t_sim * 6.7 + phase * 1.9) * 0.35
                w_lat = math.cos(t_sim * 2.9 + phase * 1.3) * 0.45
                wind_vec = Vector((run_wind_x + wind_amp * 0.55 * w_wave, wind_amp * 0.75 * w_lat, wind_amp * 0.15 * w_wave))

                # Spring toward rest target + gravity + wind + subtle hip velocity drag
                force = (rest_tail_w - pos) * k_spring
                force.z -= grav * 0.16
                force += wind_vec * 0.35
                force -= hips_vel * 0.35

                vel = (vel + force * dt) * math.exp(-damping * dt)
                pos = pos + vel * dt

                # Soft capsule collision push-out (no chatter / no velocity explosion)
                pre_col = pos.copy()
                if ckind == "skirt":
                    outward = Vector((pos.x - hips_p.x, pos.y - hips_p.y, 0.14))
                    pos = push_out_of_capsule(pos, lu_h, lu_t, 0.064, outward)
                    pos = push_out_of_capsule(pos, lu_t, ll_t, 0.052, outward)
                    pos = push_out_of_capsule(pos, ru_h, ru_t, 0.064, outward)
                    pos = push_out_of_capsule(pos, ru_t, rl_t, 0.052, outward)
                    pos = push_out_of_capsule(pos, hips_p, spine_p, 0.078, outward)
                    if pos.z < 0.03:
                        pos.z = 0.03
                elif ckind == "hair":
                    outward = Vector((-1.0, 0.45 if bname.endswith(".L") else (-0.45 if bname.endswith(".R") else 0.0), 0.05))
                    pos = push_out_of_capsule(pos, spine_p, neck_p, 0.095, outward)
                    pos = push_out_of_capsule(pos, head_ctr, head_ctr, 0.122, outward)
                    pos = push_out_of_capsule(pos, l_sh, r_sh, 0.060, outward)
                elif ckind == "tassel":
                    outward = Vector((-0.35, 1.0 if bname.endswith(".L") else (-1.0 if bname.endswith(".R") else 0.0), 0.0))
                    pos = push_out_of_capsule(pos, head_ctr, head_ctr, 0.140, outward)
                    pos = push_out_of_capsule(pos, spine2_p, neck_p, 0.092, outward)
                    pos = push_out_of_capsule(pos, l_sh, r_sh, 0.058, outward)
                if (pos - pre_col).length > 1e-5:
                    # Damp velocity smoothly when contacting a collider (prevents bounce chatter)
                    pos = pre_col.lerp(pos, 0.55)
                    vel *= 0.60

                # Enforce exact bone length + cone angle limit around rest_dir_w
                dvec = pos - head_w
                if dvec.length < 1e-6:
                    dvec = rest_dir_w.copy()
                else:
                    dvec.normalize()
                ang = rest_dir_w.angle(dvec, 0.0)
                max_rad = math.radians(max_deg)
                if ang > max_rad and ang > 1e-5:
                    rot_q = rest_dir_w.rotation_difference(dvec)
                    clamped_q = Quaternion((1.0, 0.0, 0.0, 0.0)).slerp(rot_q, max_rad / ang)
                    dvec = (clamped_q @ rest_dir_w).normalized()
                    vel *= 0.70
                new_pos = head_w + dvec * blen
                # Only remove radial velocity component along bone axis (never inject huge impulse!)
                radial_v = dvec * vel.dot(dvec)
                vel = (vel - radial_v) * 0.92
                pos = new_pos

            sim_pos[bname] = pos
            sim_vel[bname] = vel

            # Compute exact local quaternion in bone's rest frame (aligning bone +Y to solved dvec)
            solved_dir_w = (pos - head_w).normalized()
            solved_dir_local = (rest_mw.to_3x3().inverted() @ solved_dir_w).normalized()
            local_q = Vector((0.0, 1.0, 0.0)).rotation_difference(solved_dir_local).normalized()

            # Update current world matrix for child bones in this chain
            cur_world_mat[bname] = rest_mw @ local_q.to_matrix().to_4x4()
            frame_local_quats[bname] = local_q

        if step_idx >= record_start:
            for bname in recorded:
                recorded[bname].append(frame_local_quats[bname])

    # Gentle 4-pass geodesic smoothing on recorded curves to guarantee silky cloth/hair/tassel flow (zero jitter!)
    for bname, qs in recorded.items():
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

    # Seamless loop closure on periodic actions (blend last 10 frames smoothly to frame 0)
    if is_loop and n_frames > 16:
        blend_n = min(10, n_frames // 4)
        for bname, qs in recorded.items():
            q0 = qs[0]
            for k in range(blend_n):
                idx = n_frames - blend_n + k
                t = smoothstep(0.0, float(blend_n), float(k + 1))
                qt = q0 if qs[idx].dot(q0) >= 0.0 else -q0
                qs[idx] = qs[idx].slerp(qt, t).normalized()

    # Write keyframes for every secondary bone in each action (sharing exact seam frames if chained!)
    results = {}
    for act, act_frames, seg_start, seg_len in seg_meta:
        summary = {}
        for bname, qs in recorded.items():
            seg_qs = qs[seg_start : seg_start + seg_len]
            write_bone_quat_keyframes(rig, act, bname, act_frames, seg_qs)
            max_ang = max((math.degrees(q.angle) for q in seg_qs), default=0.0)
            max_step = max((
                math.degrees(2.0 * math.acos(min(1.0, abs(seg_qs[i - 1].dot(seg_qs[i])))))
                for i in range(1, len(seg_qs))
            ), default=0.0)
            summary[bname] = (round(max_ang, 1), round(max_step, 1))
        results[act.name] = summary
    return results


def main():
    bpy.ops.wm.open_mainfile(filepath=BLEND_PATH)
    rig = bpy.data.objects["H30116_Rig"]
    char = bpy.data.objects["H30116_Character"]

    # 1. Add Tassel, HairBack, and Skirt Petal Tip bones
    add_or_update_secondary_bones(rig, char)

    # 2. Paint smooth weights for the new secondary chains
    paint_secondary_weights(char)

    # 3. Bake 120Hz spring-damper + anti-clipping physics (chaining action1a->action1b->action1c continuously!)
    print("=== BAKING SECONDARY PHYSICS (TASSELS + HAIR + SKIRT CLOTH, 3-HIT CHAINED) ===")
    for act in list(bpy.data.actions):
        if act.name.startswith("Armature|"):
            act.use_fake_user = False
            bpy.data.actions.remove(act, do_unlink=True)

    chain_names = ("action1a", "action1b", "action1c")
    all_stats = {}
    if all(n in bpy.data.actions for n in chain_names):
        all_stats.update(simulate_actions_secondary_physics(rig, [bpy.data.actions[n] for n in chain_names]))
    for act in sorted(bpy.data.actions, key=lambda a: a.name):
        if act.name in chain_names:
            continue
        all_stats.update(simulate_actions_secondary_physics(rig, [act]))

    for aname in sorted(all_stats.keys()):
        stats = all_stats[aname]
        t_max = max(stats[k][0] for k in ("Tassel.L", "TasselTip.L", "Tassel.R", "TasselTip.R", "TasselBack"))
        h_max = max(stats[k][0] for k in ("Hair.L", "HairTip.L", "Hair.R", "HairTip.R", "HairBack", "HairBackTip"))
        s_max = max(stats[k][0] for k in ("PetalFront.L", "PetalFrontTip.L", "PetalFront.R", "PetalFrontTip.R", "PetalBack.L", "PetalBackTip.L", "PetalBack.R", "PetalBackTip.R"))
        step_max = max(v[1] for v in stats.values())
        tag = " [CHAINED]" if aname in chain_names else ""
        print(f"  {aname:10s}: tassel_max={t_max:4.1f}°  hair_max={h_max:4.1f}°  skirt_max={s_max:4.1f}°  max_step={step_max:4.1f}°{tag}")

    # 4. Save updated .blend
    if "stand2" in bpy.data.actions:
        rig.animation_data.action = bpy.data.actions["stand2"]
    bpy.context.scene.frame_set(1)
    bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH)
    print(f"[Saved] {BLEND_PATH}")

    # 5. Rebuild clean NLA tracks and export final GLB
    while len(rig.animation_data.nla_tracks) > 0:
        rig.animation_data.nla_tracks.remove(rig.animation_data.nla_tracks[-1])
    for act in sorted(bpy.data.actions, key=lambda a: a.name):
        tr = rig.animation_data.nla_tracks.new()
        tr.name = act.name
        st = tr.strips.new(act.name, int(round(act.frame_range[0])), act)
        st.name = act.name
        tr.mute = True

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
