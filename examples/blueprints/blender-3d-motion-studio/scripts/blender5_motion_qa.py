"""Deterministic headless Blender 5.x motion QA metrics & multi-angle keyframe contact sheet renderer.

Measures real foot sliding, ground penetration, angular spikes, loop seam error, and skin weight limits,
and renders a 4x3 multi-angle keyframe contact sheet for the Motion QA Critic agent.

Usage:
    blender --background --factory-startup --python-exit-code 1 \
      --python scripts/blender5_motion_qa.py -- --config <qa-config.json>
"""

import argparse
import json
import math
import os
import re
import sys
import tempfile

import bpy
from bpy_extras import anim_utils
from mathutils import Euler, Vector


def parse_args():
    argv = sys.argv
    argv = argv[argv.index("--") + 1 :] if "--" in argv else []
    parser = argparse.ArgumentParser(description="Blender 5.x motion QA inspector & contact sheet renderer")
    parser.add_argument("--config", required=True, help="Path to QA config JSON")
    return parser.parse_args(argv)


def safe_assign_action(obj, action):
    ad = obj.animation_data or obj.animation_data_create()
    # Isolate the evaluated action from stacked NLA tracks so metrics measure this clip cleanly
    ad.use_nla = False
    ad.action = action
    if bpy.app.version >= (4, 4, 0) and action is not None and action.slots:
        slot = anim_utils.action_get_first_suitable_slot(action, obj.id_type) or action.slots[0]
        if getattr(ad, "action_slot", None) != slot:
            ad.action_slot_handle = slot.handle


def load_scene(input_path):
    ext = os.path.splitext(input_path)[1].lower()
    if ext == ".blend":
        bpy.ops.wm.open_mainfile(filepath=input_path)
    elif ext in (".glb", ".gltf"):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=input_path)
    elif ext == ".fbx":
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.fbx(filepath=input_path)
    else:
        raise ValueError(f"Unsupported QA input: {input_path}")


def find_foot_bones(arm_obj):
    feet = []
    for b in arm_obj.data.bones:
        low = re.sub(r"[^a-z0-9]+", "_", b.name.lower())
        if any(k in low for k in ("foot", "ankle", "ball", "toe")):
            feet.append(b.name)
    return feet


def compute_skin_metrics():
    meshes = [o for o in bpy.context.scene.objects if o.type == "MESH"]
    max_inf = 0
    unweighted = 0
    for obj in meshes:
        has_arm = any(m.type == "ARMATURE" for m in obj.modifiers) or (obj.parent and obj.parent.type == "ARMATURE")
        if has_arm and obj.vertex_groups:
            for v in obj.data.vertices:
                active = [g for g in v.groups if g.weight > 1e-4]
                if len(active) > max_inf:
                    max_inf = len(active)
                if not active:
                    unweighted += 1
    return len(meshes), max_inf, unweighted


def measure_sole_contacts(scene, start, end):
    """Measure fixed contact vertices on the evaluated mesh, separately from joint centers."""
    if "qaSolePatchesJSON" not in scene:
        return {}
    spec = json.loads(scene["qaSolePatchesJSON"])
    mesh = scene.objects[spec["mesh"]]
    graph = bpy.context.evaluated_depsgraph_get()
    groups = spec["regions"]
    initial = {}
    peaks = {name: {"maxHeightErrorM": 0.0, "maxAnchorDriftM": 0.0} for name in groups}
    for step in range(4 * start, 4 * end + 1):
        scene.frame_set(step // 4, subframe=(step % 4) * 0.25)
        obj = mesh.evaluated_get(graph)
        world = obj.matrix_world
        vertices = obj.data.vertices
        for name, indices in groups.items():
            peak = peaks[name]
            for index in indices:
                pos = world @ vertices[index].co
                ref = initial.setdefault(index, pos)
                peak["maxHeightErrorM"] = max(peak["maxHeightErrorM"], abs(pos.z - spec["groundZ"]))
                peak["maxAnchorDriftM"] = max(peak["maxAnchorDriftM"], (pos - ref).length)
    return {
        "footElevationReference": "bone centers",
        "soleContactRegions": peaks,
        "soleContactSamples": (end - start) * 4 + 1,
        "soleContactVertices": len(initial),
        "maxFootGroundClearanceM": max(v["maxHeightErrorM"] for v in peaks.values()),
        "maxFootAnchorDriftM": max(v["maxAnchorDriftM"] for v in peaks.values()),
    }


def evaluate_action_metrics(arm_obj, action, fps, is_loop, pose_mode="grounded"):
    scene = bpy.context.scene
    safe_assign_action(arm_obj, action)
    f_start = int(math.floor(action.frame_range[0]))
    f_end = max(f_start + 1, int(math.ceil(action.frame_range[1])))
    foot_bones = find_foot_bones(arm_obj)
    dt = 1.0 / max(1, fps)
    is_aerial = str(pose_mode or "grounded").lower() == "aerial"

    max_foot_slide = 0.0
    max_ground_pen = 0.0
    max_ang_spike = 0.0
    min_foot_z = None
    max_foot_z = None

    prev_foot_pos = {}
    prev_bone_quats = {}
    first_positions = {}
    last_positions = {}

    for frame in range(f_start, f_end + 1):
        scene.frame_set(frame)
        bpy.context.view_layer.update()

        for pb in arm_obj.pose.bones:
            world_m = arm_obj.matrix_world @ pb.matrix
            q = world_m.to_quaternion().normalized()
            if pb.name in prev_bone_quats:
                dot = max(-1.0, min(1.0, abs(prev_bone_quats[pb.name].dot(q))))
                deg = math.degrees(2.0 * math.acos(dot))
                if deg > max_ang_spike:
                    max_ang_spike = deg
            prev_bone_quats[pb.name] = q

            pos = world_m.translation.copy()
            if frame == f_start:
                first_positions[pb.name] = pos
            if frame == f_end:
                last_positions[pb.name] = pos

            if pb.name in foot_bones:
                min_foot_z = pos.z if min_foot_z is None else min(min_foot_z, pos.z)
                max_foot_z = pos.z if max_foot_z is None else max(max_foot_z, pos.z)
                if pos.z < 0.0:
                    max_ground_pen = max(max_ground_pen, abs(pos.z))
                if not is_aerial and pb.name in prev_foot_pos and pos.z <= 0.10 and prev_foot_pos[pb.name].z <= 0.10:
                    horiz = (Vector((pos.x, pos.y, 0.0)) - Vector((prev_foot_pos[pb.name].x, prev_foot_pos[pb.name].y, 0.0))).length
                    speed = horiz / dt
                    if speed > max_foot_slide:
                        max_foot_slide = speed
                prev_foot_pos[pb.name] = pos

    loop_seam = 0.0
    if is_loop and first_positions and last_positions:
        for bname, p0 in first_positions.items():
            p1 = last_positions.get(bname)
            if p1 is not None:
                loop_seam = max(loop_seam, (p1 - p0).length)

    return {
        "action": action.name,
        "poseMode": "aerial" if is_aerial else "grounded",
        "startFrame": f_start,
        "endFrame": f_end,
        "frameCount": f_end - f_start + 1,
        "isLoop": is_loop,
        "footLockEvaluated": not is_aerial,
        "minFootElevationM": round(min_foot_z, 4) if min_foot_z is not None else 0.0,
        "maxFootElevationM": round(max_foot_z, 4) if max_foot_z is not None else 0.0,
        "maxFootSlideMps": round(max_foot_slide, 4),
        "maxGroundPenetrationM": round(max_ground_pen, 4),
        "maxAngularSpikeDeg": round(max_ang_spike, 2),
        "loopSeamErrorM": round(loop_seam, 4),
        **({} if is_aerial else measure_sole_contacts(scene, f_start, f_end)),
    }


def ensure_proxy_skeleton_meshes(arm_obj):
    """If the scene has only an armature (no mesh), create temporary bone proxy capsules so Workbench renders clearly."""
    if any(o.type == "MESH" for o in bpy.context.scene.objects):
        return []
    created = []
    for b in arm_obj.data.bones:
        length = max(b.length, 0.05)
        bpy.ops.mesh.primitive_cylinder_add(vertices=8, radius=max(0.018, length * 0.09), depth=length)
        cyl = bpy.context.active_object
        cyl.name = f"QAProxy_{b.name}"
        cyl.parent = arm_obj
        cyl.parent_type = "BONE"
        cyl.parent_bone = b.name
        cyl.location = Vector((0.0, -length * 0.5, 0.0))
        cyl.rotation_euler = (math.radians(90.0), 0.0, 0.0)
        created.append(cyl)
    return created


def compute_scene_bounds(arm_obj):
    min_v = Vector((1e9, 1e9, 1e9))
    max_v = Vector((-1e9, -1e9, -1e9))
    for obj in bpy.context.scene.objects:
        if obj.type not in ("MESH", "ARMATURE") or obj.hide_render or not obj.visible_get():
            continue
        for corner in obj.bound_box:
            pt = obj.matrix_world @ Vector(corner)
            min_v.x, min_v.y, min_v.z = min(min_v.x, pt.x), min(min_v.y, pt.y), min(min_v.z, pt.z)
            max_v.x, max_v.y, max_v.z = max(max_v.x, pt.x), max(max_v.y, pt.y), max(max_v.z, pt.z)
    if min_v.x > max_v.x:
        min_v, max_v = Vector((-0.5, -0.5, 0.0)), Vector((0.5, 0.5, 1.8))
    return min_v, max_v


def review_cameras(scene, frames, angles):
    """One fixed orthographic fit per view so ground contacts can be compared across frames."""
    import numpy as np
    rotations = [Euler((math.radians(90 - pitch), 0, math.radians(yaw))).to_matrix() for yaw, pitch in angles]
    graph = bpy.context.evaluated_depsgraph_get()
    limits = [[] for _ in angles]
    for frame in frames:
        scene.frame_set(frame)
        points = []
        for obj in scene.objects:
            if obj.type != "MESH" or obj.hide_render or not obj.visible_get():
                continue
            evaluated = obj.evaluated_get(graph)
            vertices = evaluated.data.vertices
            xyz = np.empty(len(vertices) * 3, dtype=np.float32)
            vertices.foreach_get("co", xyz)
            world = np.asarray(evaluated.matrix_world)
            points.append(xyz.reshape(-1, 3) @ world[:3, :3].T + world[:3, 3])
        world_points = np.concatenate(points)
        for rotation, bounds in zip(rotations, limits):
            projected = world_points @ np.asarray(rotation)
            bounds.extend([projected.min(axis=0), projected.max(axis=0)])
    for rotation, bounds in zip(rotations, limits):
        lo, hi = np.min(bounds, axis=0), np.max(bounds, axis=0)
        yield rotation @ Vector((lo + hi) / 2), float(max((hi - lo)[:2]) * 1.1)


def render_contact_sheet(arm_obj, action, out_sheet, tile_size=384):
    scene = bpy.context.scene
    if action is not None:
        safe_assign_action(arm_obj, action)
    f_start = int(math.floor(action.frame_range[0])) if action else scene.frame_start
    f_end = max(f_start + 1, int(math.ceil(action.frame_range[1]))) if action else max(scene.frame_end, f_start + 24)
    span = max(1, f_end - f_start)

    proxies = ensure_proxy_skeleton_meshes(arm_obj)
    min_v, max_v = compute_scene_bounds(arm_obj)
    center = (min_v + max_v) * 0.5
    radius = max((max_v - min_v).length * 0.5, 0.8)
    dist = max(radius * 3.4, 2.6)

    for candidate in ("BLENDER_WORKBENCH", "BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        try:
            scene.render.engine = candidate
            break
        except Exception:
            continue
    if scene.render.engine == "BLENDER_WORKBENCH":
        scene.display.shading.light = "STUDIO"
        scene.display.shading.color_type = "TEXTURE"
        try:
            scene.display.shading.background_type = "VIEWPORT"
            scene.display.shading.background_color = (0.10, 0.12, 0.16)
        except Exception:
            pass
        scene.render.film_transparent = False

    cam_data = bpy.data.cameras.new("MotionQA_Cam")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = max(radius * 2.4, 1.2)
    cam_obj = bpy.data.objects.new("MotionQA_Cam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj
    scene.render.resolution_x = tile_size
    scene.render.resolution_y = tile_size
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"

    cols, rows = 4, 3
    angles = [(0, 8), (45, 12), (90, 8), (155, 12)]
    fracs = [0.0, 0.45, 0.90]
    frames = [f_start + int(span * frac) for frac in fracs]
    fits = []
    # Authored review beats are absolute frame numbers (the end key may be exclusive).
    if "reviewFrames" in scene and "reviewViewsJSON" in scene:
        views = {"hero_34": (-38, 11), "hero_front": (0, 0), "side": (-90, 0),
                 "top_down": (0, 90), "low_angle": (32, -17)}
        angles = [views[name] for name in json.loads(scene["reviewViewsJSON"])]
        frames = list(scene["reviewFrames"])
        cols, rows = len(angles), len(frames)
        if not (1 <= rows <= 64 and 1 <= cols <= len(views) and all(f_start <= f <= f_end for f in frames)):
            raise ValueError("Invalid review frames or views")
        fits = list(review_cameras(scene, frames, angles))
    shots = [(frame, yaw, pitch) for frame in frames for (yaw, pitch) in angles]

    sheet_w, sheet_h = cols * tile_size, rows * tile_size
    import numpy as np
    sheet_pixels = np.empty((sheet_h, sheet_w, 4), dtype=np.float32)
    px = np.empty(tile_size * tile_size * 4, dtype=np.float32)

    with tempfile.TemporaryDirectory(prefix="bp_motion_qa_") as tmpdir:
        for idx, (frame, yaw_deg, pitch_deg) in enumerate(shots):
            scene.frame_set(int(frame))
            bpy.context.view_layer.update()
            if fits:
                f_center, cam_data.ortho_scale = fits[idx % cols]
            else:
                f_min, f_max = compute_scene_bounds(arm_obj)
                f_center = (f_min + f_max) * 0.5
            yaw, pitch = math.radians(yaw_deg), math.radians(pitch_deg)
            offset = Vector((math.sin(yaw) * math.cos(pitch), -math.cos(yaw) * math.cos(pitch), math.sin(pitch))) * dist
            cam_obj.location = f_center + offset
            cam_obj.rotation_euler = Euler((math.pi / 2 - pitch, 0, yaw), "XYZ")
            tile_path = os.path.join(tmpdir, f"tile_{idx:02d}.png")
            scene.render.filepath = tile_path
            bpy.ops.render.render(write_still=True)

            img = bpy.data.images.load(tile_path)
            img.pixels.foreach_get(px)
            col = idx % cols
            row = (rows - 1) - (idx // cols)
            x, y = col * tile_size, row * tile_size
            sheet_pixels[y:y + tile_size, x:x + tile_size] = px.reshape(tile_size, tile_size, 4)
            bpy.data.images.remove(img)

    os.makedirs(os.path.dirname(os.path.abspath(out_sheet)), exist_ok=True)
    sheet_img = bpy.data.images.new("MotionQA_Sheet", width=sheet_w, height=sheet_h, alpha=True)
    sheet_img.pixels.foreach_set(sheet_pixels.ravel())
    sheet_img.filepath_raw = os.path.abspath(out_sheet)
    sheet_img.file_format = "PNG"
    sheet_img.save()
    bpy.data.images.remove(sheet_img)

    for obj in proxies:
        bpy.data.objects.remove(obj, do_unlink=True)


def find_socket_bone(arm_obj, socket_name="right_hand"):
    """Resolve a semantic socket ('right_hand', 'left_hand', 'back_sheath', 'hip_sheath') to an armature bone."""
    if arm_obj is None:
        return None
    s = str(socket_name or "right_hand").strip().lower()
    if "left" in s and "hand" in s:
        aliases = ("lefthand", "hand_l", "l_hand", "bip01_l_hand", "handl")
    elif "back" in s or "spine2" in s or "chest" in s:
        aliases = ("spine2", "spine_03", "spine03", "upperchest", "upper_chest", "chest", "spine1")
    elif "hip" in s or "pelvis" in s:
        aliases = ("hips", "pelvis", "hip", "cog")
    else:
        aliases = ("righthand", "hand_r", "r_hand", "bip01_r_hand", "handr")
    for b in arm_obj.data.bones:
        norm = re.sub(r"^(mixamorig\d*:|armature\||bip0+\d+_|def-|org-|mch-)", "", b.name.strip().lower())
        norm = re.sub(r"[.\-\s]+", "_", norm).strip("_")
        compact = norm.replace("_", "")
        if norm in aliases or compact in aliases:
            return b.name
    return None


def mount_weapon_for_qa(arm_obj, weapon_glb, weapon_cfg):
    """Return only temporary objects for cleanup. A bone-mounted prop stays in place."""
    if arm_obj is None:
        return [], None
    wcfg = weapon_cfg if isinstance(weapon_cfg, dict) else {}
    sock_name = str(wcfg.get("gripSocket") or wcfg.get("weaponSocket") or "right_hand")
    bone_name = find_socket_bone(arm_obj, sock_name)
    attached = [obj for obj in arm_obj.children
                if obj.parent_type == "BONE" and obj.parent_bone == bone_name and
                (obj.get("gripSocket") == bone_name or obj.name.partition(".")[0] == "WeaponRoot") and
                any(child.type == "MESH" and not child.hide_render for child in obj.children_recursive)]
    if len(attached) > 1:
        raise ValueError(f"Multiple weapons attached to {bone_name}")
    if attached:
        return [], bone_name
    if not weapon_glb or not os.path.exists(weapon_glb):
        return [], None
    before = set(bpy.context.scene.objects)
    ext = os.path.splitext(weapon_glb)[1].lower()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=weapon_glb)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=weapon_glb)
    else:
        return [], None
    added = [o for o in bpy.context.scene.objects if o not in before]
    mount = bpy.data.objects.new("QAWeaponMount", None)
    offset = bpy.data.objects.new("QAWeaponOffset", None)
    bpy.context.scene.collection.objects.link(mount)
    bpy.context.scene.collection.objects.link(offset)
    if bone_name:
        ct = mount.constraints.new("COPY_TRANSFORMS")
        ct.target = arm_obj
        ct.subtarget = bone_name
        ct.head_tail = 0.0
    offset.parent = mount
    raw_euler = wcfg.get("gripOffsetEulerDeg")
    if isinstance(raw_euler, (list, tuple)) and len(raw_euler) >= 3:
        offset.rotation_euler = Euler((math.radians(float(raw_euler[0])), math.radians(float(raw_euler[1])), math.radians(float(raw_euler[2]))), "XYZ")
    else:
        offset.rotation_euler = Euler((math.radians(90.0), 0.0, 0.0), "XYZ")
    for o in added:
        if o.parent is None:
            o.parent = offset
    bpy.context.view_layer.update()
    return [mount, offset] + added, bone_name


def _measure_qa_anatomy(arm_obj):
    if arm_obj is None:
        return 1.70, 0.15, "adult"
    prev_mode = arm_obj.data.pose_position
    arm_obj.data.pose_position = "REST"
    bpy.context.view_layer.update()
    try:
        def _is_helper(o):
            nl = o.name.lower()
            if nl == "icosphere" or nl.startswith(("icosphere.", "weapon", "_tmp", "bp_proxy")):
                return True
            return bool(o.users_collection and all("gltf_not_exported" in c.name.lower() for c in o.users_collection))
        meshes = [
            o for o in bpy.data.objects
            if o.type == "MESH" and not _is_helper(o)
            and any(md.type == "ARMATURE" and md.object == arm_obj for md in o.modifiers)
        ]
        if not meshes:
            meshes = [o for o in bpy.data.objects if o.type == "MESH" and o.parent == arm_obj and not _is_helper(o)]
        zs = []
        for m in meshes:
            mw = m.matrix_world
            verts = m.data.vertices
            stride = max(1, len(verts) // 8000)
            for i in range(0, len(verts), stride):
                zs.append((mw @ verts[i].co).z)
        if not zs:
            mw_r = arm_obj.matrix_world
            zs = [(mw_r @ b.head_local).z for b in arm_obj.data.bones] + [(mw_r @ b.tail_local).z for b in arm_obj.data.bones]
        min_z, max_z = (min(zs), max(zs)) if zs else (0.0, 1.70)
        height = max(0.10, max_z - min_z)
        head_z = None
        for b in arm_obj.data.bones:
            tok = re.sub(r"[^a-z0-9]+", "", b.name.lower())
            if tok.endswith("head") and not tok.endswith(("topend", "headend")):
                head_z = (arm_obj.matrix_world @ b.head_local).z
                break
        head_ratio = max(0.0, (max_z - head_z) / height) if head_z is not None else 0.15
        body_type = "chibi" if head_ratio >= 0.28 else "adult"
        return round(height, 4), round(head_ratio, 3), body_type
    finally:
        arm_obj.data.pose_position = prev_mode
        bpy.context.view_layer.update()


def render_wrist_closeup_sheet(arm_obj, action, hand_bone_name, out_wrist_sheet, tile_size=384, char_height_m=1.70):
    """Render a dedicated 2x2 (~0.6m ortho) hand/wrist/grip close-up sheet for weapon & grip QA."""
    if arm_obj is None or not hand_bone_name or hand_bone_name not in arm_obj.pose.bones:
        return False
    scene = bpy.context.scene
    if action is not None:
        safe_assign_action(arm_obj, action)
    f_start = int(math.floor(action.frame_range[0])) if action else scene.frame_start
    f_end = max(f_start + 1, int(math.ceil(action.frame_range[1]))) if action else max(scene.frame_end, f_start + 24)
    span = max(1, f_end - f_start)

    for candidate in ("BLENDER_WORKBENCH", "BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        try:
            scene.render.engine = candidate
            break
        except Exception:
            continue
    if scene.render.engine == "BLENDER_WORKBENCH":
        scene.display.shading.light = "STUDIO"
        scene.display.shading.color_type = "TEXTURE"
        try:
            scene.display.shading.background_type = "VIEWPORT"
            scene.display.shading.background_color = (0.10, 0.12, 0.16)
        except Exception:
            pass
        scene.render.film_transparent = False

    h_scale = max(0.25, min(2.0, float(char_height_m or 1.70) / 1.70))
    default_ortho = round(max(0.18, 0.65 * h_scale), 3)
    cam_data = bpy.data.cameras.new("MotionQA_WristCam")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = default_ortho
    cam_data.clip_start = 0.01
    cam_obj = bpy.data.objects.new("MotionQA_WristCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj
    scene.render.resolution_x = tile_size
    scene.render.resolution_y = tile_size
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"

    cols, rows = 2, 2
    shots = [
        (f_start + int(span * 0.0), 25, 18),
        (f_start + int(span * 0.35), -35, 14),
        (f_start + int(span * 0.65), 65, 22),
        (f_start + int(span * 0.90), -15, 32),
    ]
    if "wristReviewFrames" in scene:
        frames = list(scene["wristReviewFrames"])
        if len(frames) != cols * rows or not all(f_start <= f <= f_end for f in frames):
            raise ValueError("Invalid wrist review frames")
        shots = [(frame, yaw, pitch) for frame, (_, yaw, pitch) in zip(frames, shots)]
        cam_data.ortho_scale = float(scene.get("wristReviewWidthM", default_ortho))
    dist = max(0.6, 1.6 * h_scale)
    sheet_w, sheet_h = cols * tile_size, rows * tile_size
    sheet_pixels = [0.12, 0.14, 0.18, 1.0] * (sheet_w * sheet_h)
    pb = arm_obj.pose.bones[hand_bone_name]

    with tempfile.TemporaryDirectory(prefix="bp_wrist_qa_") as tmpdir:
        for idx, (frame, yaw_deg, pitch_deg) in enumerate(shots):
            scene.frame_set(int(frame))
            bpy.context.view_layer.update()
            focus = (arm_obj.matrix_world @ pb.matrix.translation).copy()
            yaw, pitch = math.radians(yaw_deg), math.radians(pitch_deg)
            offset = Vector((math.sin(yaw) * math.cos(pitch), -math.cos(yaw) * math.cos(pitch), math.sin(pitch))) * dist
            if "wristReviewFrames" in scene and scene.objects.get("Weapon_Grip"):
                grip = scene.objects["Weapon_Grip"].matrix_world
                focus = grip.translation.copy()
                offset = grip.to_quaternion() @ Vector((dist, 0, 0))
            cam_obj.location = focus + offset
            cam_obj.rotation_euler = (focus - cam_obj.location).to_track_quat("-Z", "Y").to_euler()
            tile_path = os.path.join(tmpdir, f"wrist_{idx:02d}.png")
            scene.render.filepath = tile_path
            bpy.ops.render.render(write_still=True)

            img = bpy.data.images.load(tile_path)
            px = list(img.pixels)
            col = idx % cols
            row = (rows - 1) - (idx // cols)
            for y in range(tile_size):
                src_off = y * tile_size * 4
                dst_off = ((row * tile_size + y) * sheet_w + col * tile_size) * 4
                sheet_pixels[dst_off : dst_off + tile_size * 4] = px[src_off : src_off + tile_size * 4]
            bpy.data.images.remove(img)

    os.makedirs(os.path.dirname(os.path.abspath(out_wrist_sheet)), exist_ok=True)
    sheet_img = bpy.data.images.new("MotionQA_WristSheet", width=sheet_w, height=sheet_h, alpha=True)
    sheet_img.pixels = sheet_pixels
    sheet_img.filepath_raw = os.path.abspath(out_wrist_sheet)
    sheet_img.file_format = "PNG"
    sheet_img.save()
    bpy.data.images.remove(sheet_img)
    return True


def main():
    args = parse_args()
    with open(args.config, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    input_path = cfg["inputPath"]
    out_metrics = os.path.abspath(cfg["outMetrics"])
    out_sheet = cfg.get("outSheet") or ""
    out_wrist_sheet = cfg.get("outWristSheet") or ""
    tile_size = int(cfg.get("tileSize") or 384)
    render_enabled = bool(cfg.get("renderEnabled", True))
    weapon_glb = str(cfg.get("weaponGlbPath") or "").strip()
    weapon_cfg = cfg.get("weaponConfig") if isinstance(cfg.get("weaponConfig"), dict) else {}
    clips_cfg = cfg.get("clips") or []
    loop_map = {str(c.get("id")): bool(c.get("loop", False)) for c in clips_cfg if isinstance(c, dict)}
    pose_mode_global = str(cfg.get("poseMode") or "grounded").strip().lower()
    pose_map = {str(c.get("id")): str(c.get("poseMode") or pose_mode_global).strip().lower() for c in clips_cfg if isinstance(c, dict)}
    has_grip_style = bool(weapon_cfg.get("gripStyle")) or any(isinstance(c, dict) and bool(c.get("gripStyle")) for c in clips_cfg)

    load_scene(input_path)
    fps = bpy.context.scene.render.fps or 30
    armatures = [o for o in bpy.context.scene.objects if o.type == "ARMATURE"]
    arm_obj = max(armatures, key=lambda o: len(o.data.bones)) if armatures else None

    mesh_count, max_weights, unweighted = compute_skin_metrics()
    actions = list(bpy.data.actions)
    clip_metrics = []
    weapon_mounted = False
    weapon_bone = None
    wrist_sheet_created = False
    weapon_objs = []
    char_height_m, head_ratio, detected_body_prop = _measure_qa_anatomy(arm_obj)
    if arm_obj is not None:
        for act in actions:
            is_loop = loop_map.get(act.name, any(k in act.name.lower() for k in ("idle", "walk", "run", "loop")))
            clip_pose_mode = pose_map.get(act.name, pose_mode_global)
            clip_metrics.append(evaluate_action_metrics(arm_obj, act, fps, is_loop, pose_mode=clip_pose_mode))
        weapon_objs, weapon_bone = mount_weapon_for_qa(arm_obj, weapon_glb, weapon_cfg)
        weapon_mounted = bool(weapon_bone or weapon_objs)
        hero_action = next(
            (a for a in actions if any(k in a.name.lower() for k in ("w_pose", "loop"))),
            next((a for a in actions if "aerial" in a.name.lower()), actions[0] if actions else None),
        )
        if render_enabled and out_sheet:
            render_contact_sheet(arm_obj, hero_action, out_sheet, tile_size=tile_size)
        if render_enabled and (weapon_mounted or has_grip_style) and (out_wrist_sheet or out_sheet):
            wrist_target = out_wrist_sheet or os.path.join(os.path.dirname(os.path.abspath(out_sheet)), "qa-wrist-closeup.png")
            hand_bone = weapon_bone or find_socket_bone(arm_obj, weapon_cfg.get("gripSocket") or "right_hand")
            if hand_bone:
                proxies = ensure_proxy_skeleton_meshes(arm_obj)
                wrist_sheet_created = render_wrist_closeup_sheet(arm_obj, hero_action, hand_bone, wrist_target, tile_size=tile_size, char_height_m=char_height_m)
                for p_obj in proxies:
                    if p_obj.name in bpy.data.objects:
                        bpy.data.objects.remove(p_obj, do_unlink=True)
                if wrist_sheet_created:
                    out_wrist_sheet = wrist_target
        for wo in weapon_objs:
            if wo.name in bpy.data.objects:
                bpy.data.objects.remove(wo, do_unlink=True)

    metrics = {
        "blenderVersion": ".".join(str(x) for x in bpy.app.version),
        "inputPath": input_path,
        "meshCount": mesh_count,
        "boneCount": len(arm_obj.data.bones) if arm_obj else 0,
        "characterHeightM": char_height_m,
        "headRatio": head_ratio,
        "detectedBodyProportion": detected_body_prop,
        "maxBoneWeightsPerVertex": max_weights,
        "unweightedVerts": unweighted,
        "actionCount": len(clip_metrics),
        "maxFootSlideMps": max((c["maxFootSlideMps"] for c in clip_metrics), default=0.0),
        "maxGroundPenetrationM": max((c["maxGroundPenetrationM"] for c in clip_metrics), default=0.0),
        "maxAngularSpikeDeg": max((c["maxAngularSpikeDeg"] for c in clip_metrics), default=0.0),
        "maxLoopSeamErrorM": max((c["loopSeamErrorM"] for c in clip_metrics), default=0.0),
        "clips": clip_metrics,
        "weaponMounted": weapon_mounted,
        "weaponMountSource": "temporary" if weapon_objs else "embedded" if weapon_mounted else "none",
        "reviewFrames": list(bpy.context.scene.get("reviewFrames", [])),
        "reviewViews": json.loads(bpy.context.scene.get("reviewViewsJSON", "[]")),
        "wristReviewFrames": list(bpy.context.scene.get("wristReviewFrames", [])),
        "weaponSocketBone": weapon_bone or "",
        "contactSheetPath": os.path.abspath(out_sheet) if out_sheet else "",
        "wristCloseupPath": os.path.abspath(out_wrist_sheet) if wrist_sheet_created else "",
    }
    os.makedirs(os.path.dirname(out_metrics), exist_ok=True)
    with open(out_metrics, "w", encoding="utf-8") as fh:
        json.dump(metrics, fh, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
