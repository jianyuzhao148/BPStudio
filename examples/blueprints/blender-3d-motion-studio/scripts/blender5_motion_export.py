"""Deterministic headless Blender 5.x multi-engine motion exporter.

Supported deliveryFormats:
  - ue5_fbx       : Unreal Engine 5 skeletal mesh + NLA animations FBX (Z-Up, -Y forward, no leaf bones)
  - ue5_anim_only : Per-clip Animation-Only FBX files for UE5 (ARMATURE only, clean per-action baking)
  - unity_fbx     : Unity Humanoid FBX (Y-Up, -Z forward, FBX_SCALE_UNITS)
  - glb           : glTF 2.0 Binary with NLA_TRACKS animation export (Web / Godot / Spine bridge)
  - bvh           : Per-clip BVH skeletal animation files (Blender 5.1 safe signature)
  - blend         : Self-contained Blender 5.x project with packed textures

Usage:
    blender --background --factory-startup --python-exit-code 1 \
      --python scripts/blender5_motion_export.py -- --config <export-config.json>
"""

import argparse
import json
import math
import os
import re
import sys

import bpy
from bpy_extras import anim_utils


def parse_args():
    argv = sys.argv
    argv = argv[argv.index("--") + 1 :] if "--" in argv else []
    parser = argparse.ArgumentParser(description="Blender 5.x multi-engine motion exporter")
    parser.add_argument("--config", required=True, help="Path to export config JSON")
    return parser.parse_args(argv)


def safe_slug(name):
    return re.sub(r"[^a-zA-Z0-9._-]+", "_", str(name or "clip")).strip("_") or "clip"


def safe_assign_action(obj, action, use_nla=False):
    ad = obj.animation_data or obj.animation_data_create()
    ad.use_nla = use_nla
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
        raise ValueError(f"Unsupported export input: {input_path}")


def file_entry(fmt, filepath, clip_name="", note=""):
    return {
        "format": fmt,
        "clip": clip_name,
        "path": filepath,
        "sizeBytes": os.path.getsize(filepath) if os.path.exists(filepath) else 0,
        "note": note,
    }


def main():
    args = parse_args()
    with open(args.config, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    input_path = cfg["inputPath"]
    batch_id = safe_slug(cfg.get("batchId") or "motion_pack")
    target_skeleton = str(cfg.get("targetSkeleton") or "auto")
    out_dir = os.path.abspath(cfg["outputDir"])
    formats = cfg.get("formats") or ["glb"]
    out_manifest = os.path.abspath(cfg["outManifest"])

    os.makedirs(out_dir, exist_ok=True)
    load_scene(input_path)
    armatures = [o for o in bpy.context.scene.objects if o.type == "ARMATURE"]
    arm_obj = max(armatures, key=lambda o: len(o.data.bones)) if armatures else None
    actions = list(bpy.data.actions)

    artifacts = []
    warnings = []

    for raw_fmt in formats:
        fmt = str(raw_fmt).strip().lower()
        if arm_obj is not None and arm_obj.animation_data is not None:
            arm_obj.animation_data.use_nla = True
        if fmt == "glb":
            fp = os.path.join(out_dir, f"{batch_id}.glb")
            bpy.ops.export_scene.gltf(
                filepath=fp,
                export_format="GLB",
                export_yup=True,
                export_skins=True,
                export_morph=True,
                export_animations=True,
                export_animation_mode="NLA_TRACKS",
            )
            artifacts.append(file_entry("glb", fp, note="glTF 2.0 Binary with NLA_TRACKS"))
        elif fmt == "ue5_fbx":
            fp = os.path.join(out_dir, f"{batch_id}_ue5.fbx")
            bpy.ops.export_scene.fbx(
                filepath=fp,
                axis_forward="-Y",
                axis_up="Z",
                use_armature_deform_only=True,
                add_leaf_bones=False,
                bake_anim=True,
                bake_anim_use_all_bones=True,
                bake_anim_use_nla_strips=True,
                bake_anim_use_all_actions=False,
                path_mode="COPY",
                embed_textures=True,
            )
            artifacts.append(file_entry("ue5_fbx", fp, note="Unreal Engine 5 FBX (Z-Up, NLA baked)"))
        elif fmt == "ue5_anim_only":
            if arm_obj is None:
                warnings.append("ue5_anim_only skipped: no armature in scene")
                continue
            anim_dir = os.path.join(out_dir, "ue5_anim_only")
            os.makedirs(anim_dir, exist_ok=True)
            for act in actions:
                safe_assign_action(arm_obj, act)
                bpy.context.scene.frame_start = int(math.floor(act.frame_range[0]))
                bpy.context.scene.frame_end = max(bpy.context.scene.frame_start + 1, int(math.ceil(act.frame_range[1])))
                fp = os.path.join(anim_dir, f"{batch_id}_{safe_slug(act.name)}_ue5_anim.fbx")
                bpy.ops.export_scene.fbx(
                    filepath=fp,
                    object_types={"ARMATURE"},
                    axis_forward="-Y",
                    axis_up="Z",
                    use_armature_deform_only=True,
                    add_leaf_bones=False,
                    bake_anim=True,
                    bake_anim_use_all_bones=True,
                    bake_anim_use_nla_strips=False,
                    bake_anim_use_all_actions=False,
                )
                artifacts.append(file_entry("ue5_anim_only", fp, clip_name=act.name, note="UE5 Animation-Only FBX"))
        elif fmt == "unity_fbx":
            fp = os.path.join(out_dir, f"{batch_id}_unity.fbx")
            bpy.ops.export_scene.fbx(
                filepath=fp,
                axis_forward="-Z",
                axis_up="Y",
                apply_scale_options="FBX_SCALE_UNITS",
                use_space_transform=True,
                apply_unit_scale=True,
                add_leaf_bones=False,
                bake_anim=True,
                bake_anim_use_all_bones=True,
                bake_anim_use_nla_strips=True,
                bake_anim_use_all_actions=False,
                path_mode="COPY",
                embed_textures=True,
            )
            artifacts.append(file_entry("unity_fbx", fp, note="Unity Humanoid FBX (Y-Up, unit scale)"))
        elif fmt == "bvh":
            if arm_obj is None:
                warnings.append("bvh skipped: no armature in scene")
                continue
            bvh_dir = os.path.join(out_dir, "bvh")
            os.makedirs(bvh_dir, exist_ok=True)
            bpy.ops.object.select_all(action="DESELECT")
            arm_obj.select_set(True)
            bpy.context.view_layer.objects.active = arm_obj
            for act in actions:
                safe_assign_action(arm_obj, act)
                f_start = int(math.floor(act.frame_range[0]))
                f_end = max(f_start + 1, int(math.ceil(act.frame_range[1])))
                fp = os.path.join(bvh_dir, f"{batch_id}_{safe_slug(act.name)}.bvh")
                bpy.ops.export_anim.bvh(
                    filepath=fp,
                    frame_start=f_start,
                    frame_end=f_end,
                    rotate_mode="NATIVE",
                    root_transform_only=False,
                )
                artifacts.append(file_entry("bvh", fp, clip_name=act.name, note="Per-clip BVH skeletal animation"))
        elif fmt == "blend":
            fp = os.path.join(out_dir, f"{batch_id}.blend")
            try:
                bpy.ops.file.pack_all()
            except Exception as exc:
                warnings.append(f"pack_all warning: {exc}")
            bpy.ops.wm.save_as_mainfile(filepath=fp, copy=True)
            artifacts.append(file_entry("blend", fp, note="Self-contained Blender 5.x project"))
        else:
            warnings.append(f"Unknown delivery format ignored: {fmt}")

    manifest = {
        "batchId": batch_id,
        "blenderVersion": ".".join(str(x) for x in bpy.app.version),
        "targetSkeleton": target_skeleton,
        "sourceInput": input_path,
        "requestedFormats": formats,
        "actionNames": [a.name for a in actions],
        "artifacts": artifacts,
        "warnings": warnings,
        "motionSheet": cfg.get("motionSheet") or {},
        "qaReport": cfg.get("qaReport") or {},
    }
    os.makedirs(os.path.dirname(out_manifest), exist_ok=True)
    with open(out_manifest, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
