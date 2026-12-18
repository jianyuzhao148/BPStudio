"""Single-responsibility headless Blender multi-format asset exporter.

Supported deliveryFormats:
  - glb       : glTF 2.0 binary (Web / Godot / general real-time)
  - fbx_ue    : Unreal Engine 5 FBX (Z-Up, -Y forward, baked anims, no leaf bones)
  - fbx_unity : Unity Humanoid FBX (Y-Up, -Z forward, unit scale applied)
  - abc       : Alembic animation cache (.abc) for VFX / high-res cloth mesh
  - usd       : Universal Scene Description (.usdc)
  - blend     : Self-contained .blend project with packed textures
  - turntable : 8-angle studio turntable preview PNGs

Usage:
    blender --background --python-exit-code 1 --python scripts/blender_export_delivery.py -- --config <export-config.json>
"""

import argparse
import json
import math
import os
import sys

import bpy
from mathutils import Vector


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    parser = argparse.ArgumentParser(description="Blender multi-format delivery exporter")
    parser.add_argument("--config", required=True, help="Path to export config JSON")
    return parser.parse_args(argv)


def load_scene(input_path):
    ext = os.path.splitext(input_path)[1].lower()
    if ext == ".blend":
        bpy.ops.wm.open_mainfile(filepath=input_path)
    elif ext in (".glb", ".gltf"):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=input_path)
    else:
        raise ValueError(f"Unsupported source asset for export: {input_path}")


def frame_bounds():
    scene = bpy.context.scene
    start = scene.frame_start
    end = scene.frame_end
    for act in bpy.data.actions:
        a_s, a_e = act.frame_range
        start = min(start, int(round(a_s)))
        end = max(end, int(round(a_e)))
    return start, max(end, start + 1)


def file_entry(fmt, filepath, note=""):
    size = os.path.getsize(filepath) if os.path.exists(filepath) else 0
    return {
        "format": fmt,
        "path": filepath,
        "sizeBytes": size,
        "note": note,
    }


def export_turntable(out_dir, asset_id):
    scene = bpy.context.scene
    meshes = [o for o in scene.objects if o.type == "MESH"]
    min_v = Vector((1e9, 1e9, 1e9))
    max_v = Vector((-1e9, -1e9, -1e9))
    for obj in meshes:
        for c in obj.bound_box:
            pt = obj.matrix_world @ Vector(c)
            min_v.x = min(min_v.x, pt.x)
            min_v.y = min(min_v.y, pt.y)
            min_v.z = min(min_v.z, pt.z)
            max_v.x = max(max_v.x, pt.x)
            max_v.y = max(max_v.y, pt.y)
            max_v.z = max(max_v.z, pt.z)
    if min_v.x > max_v.x:
        min_v, max_v = Vector((0, 0, 0)), Vector((0, 0, 1))
    center = (min_v + max_v) * 0.5
    radius = max((max_v - min_v).length * 0.5, 0.5)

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
    elif engine_set and not any(o.type == "LIGHT" for o in scene.objects):
        ldata = bpy.data.lights.new("Turntable_KeyLight", type="SUN")
        ldata.energy = 3.0
        lobj = bpy.data.objects.new("Turntable_KeyLight", ldata)
        lobj.rotation_euler = (math.radians(45), 0.0, math.radians(-35))
        scene.collection.objects.link(lobj)
    cam_data = bpy.data.cameras.new("Turntable_Cam")
    cam_data.type = "ORTHO"
    cam_data.ortho_scale = radius * 2.3
    cam_obj = bpy.data.objects.new("Turntable_Cam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj
    scene.render.resolution_x = 768
    scene.render.resolution_y = 768
    scene.render.image_settings.file_format = "PNG"

    tt_dir = os.path.join(out_dir, "turntable")
    os.makedirs(tt_dir, exist_ok=True)
    rendered = []
    for i in range(8):
        yaw = math.radians(i * 45.0)
        pitch = math.radians(10.0)
        cam_obj.location = center + Vector((
            math.sin(yaw) * math.cos(pitch),
            -math.cos(yaw) * math.cos(pitch),
            math.sin(pitch),
        )) * (radius * 3.5)
        cam_obj.rotation_euler = (center - cam_obj.location).to_track_quat("-Z", "Y").to_euler()
        fp = os.path.join(tt_dir, f"{asset_id}_angle_{i * 45:03d}.png")
        scene.render.filepath = fp
        bpy.ops.render.render(write_still=True)
        rendered.append(fp)
    return {
        "format": "turntable",
        "path": tt_dir,
        "frames": rendered,
        "note": "8-angle orthographic turntable renders",
    }


def main():
    args = parse_args()
    with open(args.config, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    input_path = cfg["inputPath"]
    asset_id = cfg.get("assetId", "asset")
    out_dir = os.path.abspath(cfg["outputDir"])
    formats = cfg.get("formats") or ["glb"]
    out_manifest = os.path.abspath(cfg["outManifest"])

    os.makedirs(out_dir, exist_ok=True)
    load_scene(input_path)
    f_start, f_end = frame_bounds()

    artifacts = []
    warnings = []

    for raw_fmt in formats:
        fmt = str(raw_fmt).strip().lower()
        if fmt == "glb":
            fp = os.path.join(out_dir, f"{asset_id}.glb")
            gltf_kwargs = dict(
                filepath=fp,
                export_format="GLB",
                export_yup=True,
                export_skins=True,
                export_morph=True,
                export_morph_animation=False,
                export_animations=True,
                export_animation_mode="SCENE",
                export_force_sampling=True,
                export_frame_range=True,
                export_rest_position_armature=True,
                export_normals=True,
                export_tangents=True,
                export_materials="EXPORT",
                export_image_format="AUTO",
            )
            try:
                bpy.ops.export_scene.gltf(**gltf_kwargs)
            except Exception as exc:
                warnings.append(f"glb SCENE export fallback: {exc}")
                bpy.ops.export_scene.gltf(
                    filepath=fp,
                    export_format="GLB",
                    export_yup=True,
                    export_skins=True,
                    export_morph=True,
                    export_morph_animation=False,
                    export_animations=False,
                )
            artifacts.append(file_entry("glb", fp, "glTF 2.0 Binary (Web / Godot / real-time)"))
        elif fmt == "fbx_ue":
            fp = os.path.join(out_dir, f"{asset_id}_ue5.fbx")
            bpy.ops.export_scene.fbx(
                filepath=fp,
                axis_forward="-Y",
                axis_up="Z",
                use_armature_deform_only=True,
                add_leaf_bones=False,
                bake_anim=True,
                path_mode="COPY",
                embed_textures=True,
            )
            artifacts.append(file_entry("fbx_ue", fp, "Unreal Engine 5 FBX (Z-Up, baked animations)"))
        elif fmt == "fbx_unity":
            fp = os.path.join(out_dir, f"{asset_id}_unity.fbx")
            bpy.ops.export_scene.fbx(
                filepath=fp,
                axis_forward="-Z",
                axis_up="Y",
                apply_scale_options="FBX_SCALE_UNITS",
                use_space_transform=True,
                apply_unit_scale=True,
                add_leaf_bones=False,
                bake_anim=True,
                path_mode="COPY",
                embed_textures=True,
            )
            artifacts.append(file_entry("fbx_unity", fp, "Unity Humanoid FBX (Y-Up, unit scale)"))
        elif fmt == "abc":
            fp = os.path.join(out_dir, f"{asset_id}.abc")
            bpy.ops.wm.alembic_export(
                filepath=fp,
                start=f_start,
                end=f_end,
                uvs=True,
                normals=True,
                flatten=False,
            )
            artifacts.append(file_entry("abc", fp, f"Alembic geometry/cloth cache ({f_start}-{f_end})"))
        elif fmt == "usd":
            fp = os.path.join(out_dir, f"{asset_id}.usdc")
            bpy.ops.wm.usd_export(
                filepath=fp,
                export_animation=True,
                export_uvmaps=True,
                export_materials=True,
            )
            artifacts.append(file_entry("usd", fp, "Universal Scene Description (.usdc)"))
        elif fmt == "blend":
            fp = os.path.join(out_dir, f"{asset_id}.blend")
            try:
                bpy.ops.file.pack_all()
            except Exception as exc:
                warnings.append(f"pack_all warning: {exc}")
            bpy.ops.wm.save_as_mainfile(filepath=fp, copy=True)
            artifacts.append(file_entry("blend", fp, "Self-contained Blender project"))
        elif fmt == "turntable":
            artifacts.append(export_turntable(out_dir, asset_id))
        else:
            warnings.append(f"Unknown delivery format ignored: {fmt}")

    manifest = {
        "assetId": asset_id,
        "sourceInput": input_path,
        "requestedFormats": formats,
        "frameRange": [f_start, f_end],
        "artifacts": artifacts,
        "warnings": warnings,
        "spec": cfg.get("spec") or {},
        "qaReport": cfg.get("qaReport") or {},
    }
    os.makedirs(os.path.dirname(out_manifest), exist_ok=True)
    with open(out_manifest, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
