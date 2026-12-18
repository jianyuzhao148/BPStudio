"""Single-responsibility headless Blender QA inspector & contact-sheet renderer.

Usage:
    blender --background --python-exit-code 1 --python scripts/blender_qa_inspect.py -- --config <qa-config.json>
"""

import argparse
import json
import math
import os
import sys
import tempfile

import bmesh
import bpy
from mathutils import Vector


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    parser = argparse.ArgumentParser(description="Blender QA metrics + contact sheet renderer")
    parser.add_argument("--config", required=True, help="Path to JSON config file")
    return parser.parse_args(argv)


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
    elif ext == ".obj":
        bpy.ops.wm.read_factory_settings(use_empty=True)
        if hasattr(bpy.ops.wm, "obj_import"):
            bpy.ops.wm.obj_import(filepath=input_path)
        else:
            bpy.ops.import_scene.obj(filepath=input_path)
    else:
        raise ValueError(f"Unsupported input model format: {input_path}")


def collect_metrics():
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    armatures = [obj for obj in bpy.context.scene.objects if obj.type == "ARMATURE"]

    tri_count = 0
    vert_count = 0
    non_manifold_edges = 0
    all_have_uv = bool(meshes)
    materials = set()
    max_influences = 0
    unweighted_verts = 0
    cloth_modifiers = []
    parts = {"body": [], "cloth": [], "hair": [], "prop": [], "other": []}

    min_v = Vector((1e9, 1e9, 1e9))
    max_v = Vector((-1e9, -1e9, -1e9))

    depsgraph = bpy.context.evaluated_depsgraph_get()
    for obj in meshes:
        lname = obj.name.lower()
        if lname.startswith("cloth_") or any(k in lname for k in ("skirt", "cape", "dress", "ribbon", "cloth")):
            parts["cloth"].append(obj.name)
        elif lname.startswith("hair_") or any(k in lname for k in ("hair", "ponytail", "bangs", "tassel")):
            parts["hair"].append(obj.name)
        elif lname.startswith("prop_") or any(k in lname for k in ("weapon", "sword", "staff", "blade", "prop")):
            parts["prop"].append(obj.name)
        elif lname.startswith("mesh_body") or "body" in lname:
            parts["body"].append(obj.name)
        else:
            parts["other"].append(obj.name)

        mesh = obj.data
        vert_count += len(mesh.vertices)
        if not mesh.uv_layers:
            all_have_uv = False
        for mat in mesh.materials:
            if mat:
                materials.add(mat.name)

        for mod in obj.modifiers:
            if mod.type == "CLOTH":
                cloth_modifiers.append(f"{obj.name}:{mod.name}")

        bm = bmesh.new()
        bm.from_mesh(mesh)
        bm.edges.ensure_lookup_table()
        non_manifold_edges += sum(1 for e in bm.edges if not e.is_manifold)
        bmesh.ops.triangulate(bm, faces=bm.faces[:])
        tri_count += len(bm.faces)
        bm.free()

        has_armature = any(m.type == "ARMATURE" for m in obj.modifiers) or (
            obj.parent and obj.parent.type == "ARMATURE"
        )
        if has_armature and obj.vertex_groups:
            for v in mesh.vertices:
                active = [g for g in v.groups if g.weight > 1e-4]
                if len(active) > max_influences:
                    max_influences = len(active)
                if not active:
                    unweighted_verts += 1

        eval_obj = obj.evaluated_get(depsgraph)
        for corner in eval_obj.bound_box:
            world_pt = eval_obj.matrix_world @ Vector(corner)
            min_v.x = min(min_v.x, world_pt.x)
            min_v.y = min(min_v.y, world_pt.y)
            min_v.z = min(min_v.z, world_pt.z)
            max_v.x = max(max_v.x, world_pt.x)
            max_v.y = max(max_v.y, world_pt.y)
            max_v.z = max(max_v.z, world_pt.z)

    bone_count = 0
    secondary_bones = []
    for arm in armatures:
        bone_count += len(arm.data.bones)
        for b in arm.data.bones:
            bl = b.name.lower()
            if bl.startswith("phys_") or any(k in bl for k in ("skirt", "cloth", "hair", "cape", "ribbon", "tassel")):
                secondary_bones.append(b.name)

    actions = []
    for act in bpy.data.actions:
        f_start, f_end = act.frame_range
        actions.append({
            "name": act.name,
            "startFrame": int(round(f_start)),
            "endFrame": int(round(f_end)),
        })

    if min_v.x > max_v.x:
        min_v = Vector((0.0, 0.0, 0.0))
        max_v = Vector((0.0, 0.0, 1.0))

    bounds = {
        "minZ": round(min_v.z, 4),
        "maxZ": round(max_v.z, 4),
        "height": round(max_v.z - min_v.z, 4),
        "width": round(max_v.x - min_v.x, 4),
        "depth": round(max_v.y - min_v.y, 4),
        "center": [
            round((min_v.x + max_v.x) * 0.5, 4),
            round((min_v.y + max_v.y) * 0.5, 4),
            round((min_v.z + max_v.z) * 0.5, 4),
        ],
    }

    return {
        "meshCount": len(meshes),
        "vertexCount": vert_count,
        "triangleCount": tri_count,
        "nonManifoldEdges": non_manifold_edges,
        "hasUv": all_have_uv,
        "materialCount": len(materials),
        "armatureCount": len(armatures),
        "boneCount": bone_count,
        "maxBoneWeightsPerVertex": max_influences,
        "unweightedVerts": unweighted_verts,
        "actionCount": len(actions),
        "actions": actions,
        "clothModifiers": cloth_modifiers,
        "secondaryPhysicsBones": secondary_bones,
        "parts": parts,
        "bounds": bounds,
    }


def setup_studio_camera(center, radius):
    scene = bpy.context.scene
    # Prefer Workbench directly (Blender 5.1 static RNA enum_items omits dynamically registered engines)
    engine_set = False
    for candidate in ("BLENDER_WORKBENCH", "BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        try:
            scene.render.engine = candidate
            engine_set = True
            break
        except Exception:
            continue
    if engine_set and scene.render.engine == "BLENDER_WORKBENCH":
        scene.display.shading.light = "STUDIO"
        scene.display.shading.color_type = "TEXTURE"
        try:
            scene.display.shading.background_type = "VIEWPORT"
            scene.display.shading.background_color = (0.11, 0.13, 0.18)
        except Exception:
            pass
        scene.render.film_transparent = False
    elif engine_set:
        # Ensure basic studio lighting if falling back to EEVEE
        if not any(o.type == "LIGHT" for o in scene.objects):
            ldata = bpy.data.lights.new("QA_KeyLight", type="SUN")
            ldata.energy = 3.0
            lobj = bpy.data.objects.new("QA_KeyLight", ldata)
            lobj.rotation_euler = (math.radians(45), 0.0, math.radians(-35))
            scene.collection.objects.link(lobj)

    cam_data = bpy.data.cameras.new("QA_Camera")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = max(radius * 2.4, 0.5)
    cam_obj = bpy.data.objects.new("QA_Camera", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj
    return cam_obj


def aim_camera(cam_obj, center, dist, yaw_deg, pitch_deg):
    yaw = math.radians(yaw_deg)
    pitch = math.radians(pitch_deg)
    offset = Vector((
        math.sin(yaw) * math.cos(pitch),
        -math.cos(yaw) * math.cos(pitch),
        math.sin(pitch),
    )) * dist
    cam_obj.location = center + offset
    direction = center - cam_obj.location
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def render_contact_sheet(metrics, stage, out_sheet, tile_size=384):
    scene = bpy.context.scene
    center = Vector(metrics["bounds"]["center"])
    height = max(metrics["bounds"]["height"], 0.5)
    width = max(metrics["bounds"]["width"], 0.5)
    radius = max(height, width) * 0.55
    dist = max(radius * 3.5, 2.0)

    cam_obj = setup_studio_camera(center, radius)
    scene.render.resolution_x = tile_size
    scene.render.resolution_y = tile_size
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"

    actions = metrics.get("actions") or []
    f_start = actions[0]["startFrame"] if actions else scene.frame_start
    f_end = actions[0]["endFrame"] if actions else max(scene.frame_end, f_start + 24)
    span = max(f_end - f_start, 1)

    if stage == "model":
        cols, rows = 2, 2
        shots = [
            (f_start, 0, 8),
            (f_start, 90, 8),
            (f_start, 180, 8),
            (f_start, -45, 22),
        ]
    elif stage == "rig":
        cols, rows = 3, 2
        shots = [
            (f_start, 0, 8),
            (f_start + int(span * 0.25), 35, 10),
            (f_start + int(span * 0.5), 90, 8),
            (f_start + int(span * 0.75), -35, 10),
            (f_end, 180, 8),
            (f_start + int(span * 0.5), 45, 28),
        ]
    else:
        cols, rows = 4, 3
        shots = []
        angles = [(0, 8), (45, 12), (90, 8), (150, 12)]
        fracs = [0.0, 0.35, 0.7]
        for frac in fracs:
            frame = f_start + int(span * frac)
            for yaw, pitch in angles:
                shots.append((frame, yaw, pitch))

    sheet_w = cols * tile_size
    sheet_h = rows * tile_size
    sheet_pixels = [0.14, 0.15, 0.18, 1.0] * (sheet_w * sheet_h)

    with tempfile.TemporaryDirectory(prefix="bp_qa_") as tmpdir:
        for idx, (frame, yaw, pitch) in enumerate(shots):
            scene.frame_set(int(frame))
            aim_camera(cam_obj, center, dist, yaw, pitch)
            tile_path = os.path.join(tmpdir, f"tile_{idx:02d}.png")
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

    os.makedirs(os.path.dirname(os.path.abspath(out_sheet)), exist_ok=True)
    sheet_img = bpy.data.images.new("QA_Contact_Sheet", width=sheet_w, height=sheet_h, alpha=True)
    sheet_img.pixels = sheet_pixels
    sheet_img.filepath_raw = os.path.abspath(out_sheet)
    sheet_img.file_format = "PNG"
    sheet_img.save()
    bpy.data.images.remove(sheet_img)


def main():
    args = parse_args()
    with open(args.config, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    input_path = cfg["inputPath"]
    stage = cfg.get("stage", "physics")
    out_metrics = cfg["outMetrics"]
    out_sheet = cfg.get("outSheet", "")
    tile_size = int(cfg.get("tileSize", 384))
    render_enabled = bool(cfg.get("renderEnabled", True))

    load_scene(input_path)
    metrics = collect_metrics()
    metrics["stage"] = stage
    metrics["inputPath"] = input_path
    metrics["contactSheetPath"] = out_sheet

    if render_enabled and out_sheet:
        render_contact_sheet(metrics, stage, out_sheet, tile_size=tile_size)

    os.makedirs(os.path.dirname(os.path.abspath(out_metrics)), exist_ok=True)
    with open(out_metrics, "w", encoding="utf-8") as fh:
        json.dump(metrics, fh, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
