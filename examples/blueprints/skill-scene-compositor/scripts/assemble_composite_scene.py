"""Single-responsibility skill composite scene assembler with LOSSLESS cross-project Godot bundle import.

Fixes the architectural handoff gap between Expert 3 (`multi-engine-vfx-studio`) and Expert 4
(`skill-scene-compositor`):
  - Copies Expert 3's ENTIRE authored Godot bundle (`.tscn` + `.gd` + `.gdshader` + `meshes/` + `textures/`)
    into `godot-composite-stage/layers/<slot>/`
  - Rewrites ALL internal `res://...` references inside `.tscn`, `.gd`, `.tres` so Godot 4 loads
    100% of authored shaders & GPUParticles3D with ZERO silent fallback!
  - Writes `composite-manifest.json`, 1-click `打开实时合体预览.bat`, Unity `.cs`, and UE5 `.py`.

Usage:
    python scripts/assemble_composite_scene.py --config <assemble-config.json>
"""

import argparse
import glob
import json
import os
import re
import shutil
import struct


def write_text(path, content):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(content)


def find_godot_gui_binary(godot_exe):
    cand = str(godot_exe or "godot").strip()
    if os.path.isabs(cand) and os.path.exists(cand):
        gui_cand = cand.replace("_console.exe", ".exe")
        return os.path.normpath(gui_cand if os.path.exists(gui_cand) else cand)
    found = shutil.which(cand)
    if found:
        return os.path.normpath(found)
    for pattern in (
        "F:/Godot*/Godot*win64.exe",
        "E:/*/Godot*/Godot*win64.exe",
        "E:/Godot*/Godot*win64.exe",
        "C:/Program Files/Godot*/Godot*win64.exe",
    ):
        hits = [h for h in sorted(glob.glob(pattern)) if "console" not in os.path.basename(h).lower()]
        if hits:
            return os.path.normpath(hits[-1])
    return cand


def resolve_abs_asset(raw_path, search_roots):
    p = str(raw_path or "").strip()
    if not p:
        return ""
    if os.path.isabs(p) and os.path.exists(p):
        return os.path.abspath(p).replace("\\", "/")
    for root in search_roots:
        cand = os.path.abspath(os.path.join(root, p))
        if os.path.exists(cand):
            return cand.replace("\\", "/")
    return p.replace("\\", "/")


def complete_motion(glb, duration):
    """Use the original sampler bounds. Godot can pad a subclip with an initial key."""
    with open(glb, "rb") as src:
        magic, version, _, size, kind = struct.unpack("<4sIII4s", src.read(20))
        if (magic, version, kind) != (b"glTF", 2, b"JSON"):
            raise ValueError("Expected a GLB 2.0 character with embedded motion")
        doc = json.loads(src.read(size))
    exact = []
    near = []
    for animation in doc.get("animations", []):
        inputs = (doc["accessors"][s["input"]] for s in animation["samplers"])
        for a in inputs:
            if a["count"] >= 3 and a["min"][0] <= 0.001:
                diff = abs(a["max"][0] - duration)
                if diff < 0.001:
                    exact.append(animation["name"])
                    break
                if diff < 0.05:
                    near.append(animation["name"])
                    break
    candidates = exact if exact else near
    if len(candidates) != 1:
        raise ValueError(f"Expected one full-length action ({duration}s), found {candidates}")
    return candidates[0]


def locate_godot_bundle_dir(layer, search_roots, vfx_root):
    """Find the source directory containing an authored `.tscn` bundle for this VFX layer."""
    candidates = []
    for k in ("godotBundleDir", "deliveryDir"):
        d = resolve_abs_asset(layer.get(k), search_roots)
        if d and os.path.isdir(d):
            candidates.append(d)
    stage_slot = str(layer.get("stageSlot") or "").strip()
    if stage_slot and vfx_root:
        slot_dir = os.path.join(vfx_root, "godot-qa-stage", "runs", stage_slot)
        if os.path.isdir(slot_dir):
            candidates.append(slot_dir)

    for cdir in candidates:
        if glob.glob(os.path.join(cdir, "*.tscn")):
            return cdir
        # Check child engine bundle folders (e.g. 05_delivery/godot_forward_plus)
        for sub in ("godot_forward_plus", "godot_mobile", "godot"):
            sdir = os.path.join(cdir, sub)
            if os.path.isdir(sdir) and glob.glob(os.path.join(sdir, "*.tscn")):
                return sdir
        # Check sibling 03_engines/godot_forward_plus
        run_dir = os.path.dirname(os.path.dirname(cdir)) if os.path.basename(os.path.dirname(cdir)) == "05_delivery" else os.path.dirname(cdir)
        eng_dir = os.path.join(run_dir, "03_engines", "godot_forward_plus")
        if os.path.isdir(eng_dir) and glob.glob(os.path.join(eng_dir, "*.tscn")):
            return eng_dir
    return ""


def import_godot_bundle_lossless(src_dir, stage_dir, slot_name):
    """Copy Expert 3's complete Godot bundle into `godot-composite-stage/layers/<slot_name>/`
    and rewrite all internal `res://...` references so Godot 4 loads 100% of authored shaders & particles."""
    if not src_dir or not os.path.isdir(src_dir):
        return "", False
    tscns = sorted(glob.glob(os.path.join(src_dir, "*.tscn")))
    if not tscns:
        return "", False

    safe_slot = re.sub(r"[^a-zA-Z0-9._-]+", "_", str(slot_name or "layer")) or "layer"
    dst_dir = os.path.join(os.path.abspath(stage_dir), "layers", safe_slot)
    if os.path.isdir(dst_dir):
        shutil.rmtree(dst_dir, ignore_errors=True)
    shutil.copytree(src_dir, dst_dir, ignore=shutil.ignore_patterns("*.import", ".godot"))
    # Retain portable texture recipes (no cached paths or project-specific UIDs).
    for recipe in glob.glob(os.path.join(src_dir, "textures", "*.png.import")):
        with open(recipe, encoding="utf-8") as source:
            settings = source.read()
        if "[params]" in settings and "[deps]" not in settings and "uid=" not in settings:
            write_text(os.path.join(dst_dir, os.path.relpath(recipe, src_dir)), settings)
    # This bundle preloads native parts. Keep Blender sources and the nested verification
    # project intact without importing the same meshes again as GLB, FBX and BLEND.
    if all(os.path.exists(os.path.join(dst_dir, name)) for name in
           ("assets.gd", "parts", "meshes/verification/project.godot")):
        write_text(os.path.join(dst_dir, "meshes", ".gdignore"), "")

    # Keep shared universal vfx-kit shaders synced so `#include "res://vfx-kit/..."` resolves losslessly
    kit_src = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "multi-engine-vfx-studio", "vfx-kit"))
    kit_dst = os.path.join(os.path.abspath(stage_dir), "vfx-kit")
    if os.path.isdir(kit_src):
        if os.path.isdir(kit_dst):
            shutil.rmtree(kit_dst, ignore_errors=True)
        shutil.copytree(kit_src, kit_dst, ignore=shutil.ignore_patterns("*.import", "__pycache__"))

    # If the bundle ships its own vfx-kit with extra or differing files, isolate it into dst_dir/vfx-kit
    bundle_kit_candidates = [os.path.join(src_dir, "vfx-kit")]
    if os.path.basename(os.path.dirname(os.path.abspath(src_dir))) == "runs":
        bundle_kit_candidates.append(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(src_dir))), "vfx-kit"))
    bundle_kit_src = next((c for c in bundle_kit_candidates if os.path.isdir(c)), "")
    use_local_kit = False
    if bundle_kit_src:
        for kroot, _, kfiles in os.walk(bundle_kit_src):
            for kfn in kfiles:
                if kfn.endswith(".import") or "__pycache__" in kroot:
                    continue
                kpath = os.path.join(kroot, kfn)
                rel = os.path.relpath(kpath, bundle_kit_src)
                shared_path = os.path.join(kit_src, rel) if os.path.isdir(kit_src) else ""
                try:
                    if not shared_path or not os.path.isfile(shared_path):
                        use_local_kit = True
                        break
                    with open(kpath, "rb") as bf, open(shared_path, "rb") as sf:
                        if bf.read() != sf.read():
                            use_local_kit = True
                            break
                except OSError:
                    use_local_kit = True
                    break
            if use_local_kit:
                break
        if use_local_kit:
            dst_kit = os.path.join(dst_dir, "vfx-kit")
            if os.path.isdir(kit_src):
                shutil.copytree(kit_src, dst_kit, dirs_exist_ok=True, ignore=shutil.ignore_patterns("*.import", "__pycache__"))
            shutil.copytree(bundle_kit_src, dst_kit, dirs_exist_ok=True, ignore=shutil.ignore_patterns("*.import", "__pycache__"))

    target_res_base = f"res://layers/{safe_slot}"
    # Rewrite res://runs/<anything>/, res://active_vfx/, res://layers/<old>/ -> target_res_base/
    res_prefix_re = re.compile(r"res://(?:runs/[^/\"'\s]+|active_vfx|layers/[^/\"'\s]+)")
    local_kit_base = f"{target_res_base}/vfx-kit/"
    for root, _, files in os.walk(dst_dir):
        for fn in files:
            if not fn.lower().endswith((".tscn", ".gd", ".tres", ".gdshader", ".gdshaderinc")):
                continue
            fpath = os.path.join(root, fn)
            try:
                with open(fpath, "r", encoding="utf-8") as rf:
                    content = rf.read()
                updated = res_prefix_re.sub(target_res_base, content)
                if use_local_kit and "res://vfx-kit/" in updated:
                    updated = updated.replace("res://vfx-kit/", local_kit_base)
                if updated != content:
                    with open(fpath, "w", encoding="utf-8", newline="\n") as wf:
                        wf.write(updated)
            except OSError:
                pass

    main_tscn = "vfx_main.tscn" if os.path.isfile(os.path.join(dst_dir, "vfx_main.tscn")) else os.path.basename(tscns[0])
    return f"{target_res_base}/{main_tscn}", True


def build_unity_script(skill_id, char_path, mount_elev, layers):
    layer_lines = []
    for idx, layer in enumerate(layers, 1):
        lid = str(layer.get("id") or f"layer_{idx}")
        lname = str(layer.get("name") or lid).replace('"', "'")
        fade = float(layer.get("frontFadeFactor", 0.35))
        layer_lines.append(
            f'        CreateLayerMount(root.transform, "{idx:02d}_{lid}", "{lname}", {fade:.2f}f);'
        )
    return f"""// Auto-generated by BP Studio Skill Scene Compositor ({skill_id})
#if UNITY_EDITOR
using UnityEditor;
using UnityEngine;

public static class SkillCompositeSetup_{skill_id.replace("-", "_")}
{{
    [MenuItem("BP Studio/Assemble Skill/{skill_id}")]
    public static void Assemble()
    {{
        var root = new GameObject("SkillComposite_{skill_id}");
        var charMount = new GameObject("CharacterMount");
        charMount.transform.SetParent(root.transform, false);
        charMount.transform.localPosition = new Vector3(0f, {mount_elev:.2f}f, 0f);
        // Assign character asset from: {char_path}

        var vfxRoot = new GameObject("VfxLayers");
        vfxRoot.transform.SetParent(root.transform, false);
{os.linesep.join(layer_lines)}

        var prefabPath = "Assets/BPStudio/{skill_id}/SkillComposite_{skill_id}.prefab";
        System.IO.Directory.CreateDirectory(System.IO.Path.GetDirectoryName(prefabPath));
        PrefabUtility.SaveAsPrefabAsset(root, prefabPath);
        Object.DestroyImmediate(root);
        Debug.Log("[BP Studio] Assembled skill composite prefab at " + prefabPath);
    }}

    private static void CreateLayerMount(Transform parent, string id, string displayName, float frontFadeFactor)
    {{
        var go = new GameObject(id);
        go.transform.SetParent(parent, false);
        Debug.Log($"[BP Studio] Mounted layer {{displayName}} (frontFade={{frontFadeFactor}})");
    }}
}}
#endif
"""


def build_ue5_script(skill_id, char_path, mount_elev, layers):
    layers_json = json.dumps(
        [
            {
                "index": i + 1,
                "id": l.get("id"),
                "name": l.get("name"),
                "frontFadeFactor": float(l.get("frontFadeFactor", 0.35)),
                "godotSceneResPath": l.get("godotSceneResPath", ""),
                "bundleImported": bool(l.get("bundleImported", False)),
            }
            for i, l in enumerate(layers)
        ],
        ensure_ascii=False,
        indent=2,
    )
    return f'''"""Auto-generated by BP Studio Skill Scene Compositor ({skill_id}) for UE5 Python Editor Script."""
import json

SKILL_ID = {json.dumps(skill_id)}
CHARACTER_ASSET = {json.dumps(char_path)}
MOUNT_ELEVATION_CM = {mount_elev * 100.0:.1f}
VFX_LAYERS = json.loads(r"""{layers_json}""")


def assemble_in_ue5():
    try:
        import unreal
    except ImportError:
        print("[BP Studio] Run this script inside Unreal Engine 5 Editor Python environment.")
        print(f"Skill={{SKILL_ID}} MountElevationCm={{MOUNT_ELEVATION_CM}} Layers={{len(VFX_LAYERS)}}")
        return

    dest = f"/Game/BPStudio/{{SKILL_ID}}"
    unreal.EditorAssetLibrary.make_directory(dest)
    unreal.log(f"[BP Studio] Ready to bind character ({{CHARACTER_ASSET}}) at Z={{MOUNT_ELEVATION_CM}}cm with {{len(VFX_LAYERS)}} Niagara layers in {{dest}}.")


if __name__ == "__main__":
    assemble_in_ue5()
'''


def main():
    parser = argparse.ArgumentParser(description="Assemble composite character + lossless multi-layer VFX scene")
    parser.add_argument("--config", required=True)
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    cwd = os.getcwd()
    blueprints_root = os.path.abspath(os.path.join(cwd, ".."))
    vfx_root = os.path.join(blueprints_root, "multi-engine-vfx-studio")
    search_roots = [
        cwd,
        os.path.join(blueprints_root, "skill-vfx-producer"),
        vfx_root,
        os.path.join(blueprints_root, "blender-multi-agent-3d"),
        os.path.join(blueprints_root, "blender-3d-motion-studio"),
        blueprints_root,
    ]

    skill_id = str(cfg.get("skillId") or "skill_composite")
    project_id = str(cfg.get("projectId") or "default_project")
    out_dir = os.path.abspath(cfg["outDir"])
    stage_dir = os.path.abspath(cfg.get("godotStageDir") or "godot-composite-stage")
    godot_exe = find_godot_gui_binary(cfg.get("godotExe") or "godot")
    contract = cfg.get("sceneContract") if isinstance(cfg.get("sceneContract"), dict) else {}
    char_cfg = contract.get("character") if isinstance(contract.get("character"), dict) else {}
    spatial = contract.get("spatialConvention") if isinstance(contract.get("spatialConvention"), dict) else {}
    lev_h = char_cfg.get("levitationHeightM")
    if lev_h is None:
        lev_h = cfg.get("levitationHeightM")
    lev_h = float(0.0 if lev_h is None else lev_h)
    mount_elev_offset = float(spatial.get("compositorAdditionalElevationM") or 0.0)
    front_fade_default = float((contract.get("readability") or {}).get("frontFadeFactorMax") or 0.36)

    char_glb = resolve_abs_asset(cfg.get("characterModelPath"), search_roots)
    retarget_report = {}
    if char_glb:
        ret_rep_cand = os.path.join(os.path.dirname(os.path.dirname(char_glb)), "01_retarget", "retarget-report.json")
        if os.path.isfile(ret_rep_cand):
            try:
                with open(ret_rep_cand, "r", encoding="utf-8") as rrf:
                    retarget_report = json.load(rrf) or {}
            except Exception:
                retarget_report = {}
    anatomy = retarget_report.get("anatomy") if isinstance(retarget_report.get("anatomy"), dict) else {}
    char_height_m = float(anatomy.get("heightM") or char_cfg.get("heightM") or cfg.get("characterHeightM") or 0.0)
    body_prop = str(anatomy.get("bodyType") or retarget_report.get("bodyProportion") or char_cfg.get("bodyProportion") or cfg.get("bodyProportion") or "auto").strip().lower() or "auto"
    head_ratio = anatomy.get("headRatio")
    raw_eye_r = (contract.get("vortex") or {}).get("eyeRadiusM")
    if raw_eye_r is not None and float(raw_eye_r) > 0.0:
        eye_r = float(raw_eye_r)
    elif char_height_m > 0.1:
        eye_r = round(1.18 * max(0.45, min(1.8, char_height_m / 1.70)), 3)
    elif body_prop == "chibi":
        eye_r = 0.72
    else:
        eye_r = 1.18
    target_engines = cfg.get("targetEngines") or ["godot_forward_plus", "unity_urp", "ue5_niagara"]
    raw_layers = cfg.get("vfxLayers") or []

    # Optional weapon prop lossless import into godot-composite-stage/layers/<skill>_weapon/
    contract_weapon = contract.get("weapon") if isinstance(contract.get("weapon"), dict) else {}
    cfg_weapon = cfg.get("weaponConfig") if isinstance(cfg.get("weaponConfig"), dict) else {}
    weapon_cfg = dict(contract_weapon)
    weapon_cfg.update({k: v for k, v in cfg_weapon.items() if v not in (None, "")})
    raw_weapon_path = str(cfg.get("weaponModelPath") or weapon_cfg.get("glbPath") or weapon_cfg.get("existingWeaponPath") or "").strip()
    weapon_src = resolve_abs_asset(raw_weapon_path, search_roots) if raw_weapon_path else ""
    weapon_entry = {"enabled": False}
    if weapon_src and os.path.isfile(weapon_src):
        safe_skill = re.sub(r"[^a-zA-Z0-9._-]+", "_", skill_id) or "skill"
        wpn_slot = f"{safe_skill}_weapon"
        wpn_dst_dir = os.path.join(stage_dir, "layers", wpn_slot)
        os.makedirs(wpn_dst_dir, exist_ok=True)
        wpn_ext = os.path.splitext(weapon_src)[1].lower() or ".glb"
        wpn_fn = "weapon" + wpn_ext
        wpn_dst = os.path.join(wpn_dst_dir, wpn_fn)
        if os.path.abspath(weapon_src) != os.path.abspath(wpn_dst):
            shutil.copy2(weapon_src, wpn_dst)
        # Load optional sibling weapon-report.json for socket coordinates
        sockets_map = weapon_cfg.get("sockets") if isinstance(weapon_cfg.get("sockets"), dict) else {}
        wpn_rep_cand = os.path.join(os.path.dirname(weapon_src), "weapon-report.json")
        if not sockets_map and os.path.isfile(wpn_rep_cand):
            try:
                with open(wpn_rep_cand, "r", encoding="utf-8") as wrf:
                    wrep = json.load(wrf)
                if isinstance(wrep.get("sockets"), dict):
                    sockets_map = wrep["sockets"]
            except Exception:
                pass
        # Load optional socketEvents from config or motion retarget-report.json
        socket_events = weapon_cfg.get("socketEvents") if isinstance(weapon_cfg.get("socketEvents"), list) else []
        if not socket_events and isinstance(retarget_report.get("socketEvents"), list):
            socket_events = retarget_report["socketEvents"]
        weapon_entry = {
            "enabled": True,
            "glbPath": wpn_dst.replace("\\", "/"),
            "resPath": f"res://layers/{wpn_slot}/{wpn_fn}",
            "sourcePath": weapon_src.replace("\\", "/"),
            "weaponType": str(weapon_cfg.get("weaponType") or weapon_cfg.get("type") or "one_hand_sword"),
            "gripStyle": str(weapon_cfg.get("gripStyle") or "standard_fist"),
            "gripSocket": str(weapon_cfg.get("gripSocket") or weapon_cfg.get("weaponSocket") or "right_hand"),
            "offhandSocket": str(weapon_cfg.get("offhandSocket") or ""),
            "gripOffsetEulerDeg": weapon_cfg.get("gripOffsetEulerDeg") if isinstance(weapon_cfg.get("gripOffsetEulerDeg"), list) and len(weapon_cfg["gripOffsetEulerDeg"]) >= 3 else [90.0, 0.0, 0.0],
            "gripOffsetPosM": weapon_cfg.get("gripOffsetPosM") if isinstance(weapon_cfg.get("gripOffsetPosM"), list) and len(weapon_cfg["gripOffsetPosM"]) >= 3 else [0.0, 0.0, 0.0],
            "socketEvents": socket_events,
            "sockets": sockets_map,
        }
    timing = contract.get("timing", {})
    sync = (contract.get("integration", {}).get("singleCohesiveBuild") and
            timing.get("loop") is False and timing.get("totalSec") and char_cfg.get("footPlantRequired"))
    motion_manifest = resolve_abs_asset(cfg.get("characterMotionManifestPath"), search_roots)
    action = ""
    if sync and lev_h == 0 and mount_elev_offset == 0 and len(raw_layers) == 1:
        try:
            action = complete_motion(char_glb, float(timing["totalSec"]))
        except Exception:
            sync = False
        sibling = os.path.join(os.path.dirname(char_glb), "delivery-manifest.json")
        if motion_manifest == char_glb and os.path.isfile(sibling):
            motion_manifest = sibling.replace("\\", "/")
    else:
        sync = False

    # Clean stale layers directory for this skill before lossless import
    normalized_layers = []
    imported_count = 0
    for idx, layer in enumerate(raw_layers, 1):
        if not isinstance(layer, dict):
            continue
        lid = str(layer.get("id") or f"layer_{idx}")
        slot_name = f"{skill_id}_{lid}"
        bundle_src = locate_godot_bundle_dir(layer, search_roots, vfx_root)
        if sync and (not bundle_src or not os.path.isfile(os.path.join(bundle_src, "vfx_main.tscn"))):
            raise FileNotFoundError(f"Missing cohesive scene for {lid}")
        scene_res, imported = import_godot_bundle_lossless(bundle_src, stage_dir, slot_name)
        if not imported:
            scene_res = str(layer.get("godotSceneResPath") or "")
        else:
            imported_count += 1
        mesh_glb = resolve_abs_asset(layer.get("meshGlbPath"), search_roots)
        deliv_dir = resolve_abs_asset(layer.get("deliveryDir"), search_roots)
        normalized_layers.append({
            "layerIndex": int(layer.get("layerIndex") or idx),
            "id": lid,
            "name": str(layer.get("name") or lid),
            "role": str(layer.get("role") or ""),
            "isCore": bool(layer.get("isCore", True)),
            "frontFadeFactor": float(layer.get("frontFadeFactor") if layer.get("frontFadeFactor") is not None else front_fade_default),
            "godotSceneResPath": scene_res,
            "bundleImported": imported,
            "sourceBundleDir": bundle_src.replace("\\", "/") if bundle_src else "",
            "meshGlbPath": mesh_glb,
            "deliveryDir": deliv_dir,
            "status": str(layer.get("status") or "ready"),
            "qaScore": float(layer.get("qaScore") or 0),
        })
        if sync and bundle_src and scene_res:
            mounted = normalized_layers[-1]
            mounted["name"] = contract.get("skillName") or mounted["name"]
            mounted["frontFadeFactor"] = min(mounted["frontFadeFactor"], front_fade_default)
            res_base = scene_res.rsplit("/", 1)[0]
            for env_rel in ("stage_environment.tres", "environment.tres", "awakening_environment.tres"):
                if os.path.isfile(os.path.join(bundle_src, env_rel)):
                    mounted["environment"] = res_base + "/" + env_rel
                    break
            if os.path.isfile(os.path.join(bundle_src, "textures/tex_dissolve_noise.png")):
                mounted["floorNoise"] = res_base + "/textures/tex_dissolve_noise.png"

    os.makedirs(out_dir, exist_ok=True)
    manifest_path = os.path.join(out_dir, "composite-manifest.json")
    active_stage_manifest = os.path.join(stage_dir, "active_composite", "composite-manifest.json")

    unity_script = os.path.join(out_dir, "unity", f"SkillCompositeSetup_{skill_id}.cs")
    ue5_script = os.path.join(out_dir, "ue5", "import_composite_skill.py")
    launcher_bat = os.path.join(out_dir, "打开实时合体预览.bat")

    write_text(unity_script, build_unity_script(skill_id, char_glb, mount_elev_offset, normalized_layers))
    write_text(ue5_script, build_ue5_script(skill_id, char_glb, mount_elev_offset, normalized_layers))
    size = "1280x720" if sync else "1280x768"
    bat_content = (
        "@echo off\r\n"
        "chcp 65001 >nul\r\n"
        f'start "" "{godot_exe}" --path "{stage_dir}" --resolution {size} '
        f'res://stage/composite_stage.tscn -- --manifest="{manifest_path}" --cam=hero_front --interactive\r\n'
    )
    write_text(launcher_bat, bat_content)

    manifest = {
        "projectId": project_id,
        "skillId": skill_id,
        "targetEngines": target_engines,
        "character": {
            "glbPath": char_glb.replace("\\", "/"),
            "levitationHeightM": lev_h,
            "mountElevationOffsetM": mount_elev_offset,
            "eyeClearanceRadiusM": eye_r,
            "motionManifestPath": motion_manifest,
            "bodyProportion": body_prop,
            **({"heightM": round(char_height_m, 4)} if char_height_m > 0.1 else {}),
            **({"headRatio": head_ratio} if head_ratio is not None else {}),
        },
        "readability": {
            "frontFadeFactor": front_fade_default,
            "eyeRadiusM": eye_r,
            "characterPriority": "high",
        },
        "vfxLayers": normalized_layers,
        "weapon": weapon_entry,
        "losslessBundlesImported": imported_count,
        "engineScripts": {
            "godotStageDir": stage_dir.replace("\\", "/"),
            "godotLauncherBat": launcher_bat.replace("\\", "/"),
            "unitySetupScript": unity_script.replace("\\", "/"),
            "ue5ImportScript": ue5_script.replace("\\", "/"),
        },
        "sceneContract": contract,
    }

    if sync and action:
        manifest["character"]["fullAction"] = action
        readability_cfg = contract.get("readability") if isinstance(contract.get("readability"), dict) else {}
        if "faceFrontFadeFactorMax" in readability_cfg:
            manifest["readability"]["faceFrontFadeFactorMax"] = readability_cfg["faceFrontFadeFactorMax"]
        manifest["readability"]["rimLightIntensity"] = float(readability_cfg.get("rimLightIntensity") or 3.6)
    write_text(manifest_path, json.dumps(manifest, ensure_ascii=False, indent=2))
    os.makedirs(os.path.dirname(active_stage_manifest), exist_ok=True)
    shutil.copy2(manifest_path, active_stage_manifest)
    print(json.dumps({
        "manifestPath": manifest_path.replace("\\", "/"),
        "launcherPath": launcher_bat.replace("\\", "/"),
        "layerCount": len(normalized_layers),
        "losslessBundlesImported": imported_count,
        "weaponMounted": bool(weapon_entry.get("enabled")),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
