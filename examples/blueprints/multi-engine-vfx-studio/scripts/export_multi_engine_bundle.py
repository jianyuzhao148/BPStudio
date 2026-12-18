"""Single-responsibility multi-engine VFX delivery packager (Godot 4 / Unity URP & HDRP / UE5 Niagara).

Copies validated assets into clean per-engine bundles and writes delivery-manifest.json.

Usage:
    python scripts/export_multi_engine_bundle.py --config <export-config.json>
"""

import argparse
import json
import os
import shutil


def copy_tree_if_exists(src, dst):
    if not src or not os.path.exists(src):
        return []
    os.makedirs(dst, exist_ok=True)
    copied = []
    if os.path.isfile(src):
        target = os.path.join(dst, os.path.basename(src))
        shutil.copy2(src, target)
        copied.append(target)
        return copied
    abs_dst = os.path.abspath(dst)
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if os.path.abspath(os.path.join(root, d)) != abs_dst and not abs_dst.startswith(os.path.abspath(os.path.join(root, d)) + os.sep)]
        rel = os.path.relpath(root, src)
        out_dir = os.path.join(dst, rel) if rel != "." else dst
        os.makedirs(out_dir, exist_ok=True)
        for name in files:
            s_path = os.path.join(root, name)
            d_path = os.path.join(out_dir, name)
            if os.path.abspath(s_path) == os.path.abspath(d_path):
                continue
            shutil.copy2(s_path, d_path)
            copied.append(d_path)
    return copied


def main():
    parser = argparse.ArgumentParser(description="Package validated VFX assets for requested game engines")
    parser.add_argument("--config", required=True)
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    vfx_id = cfg.get("vfxId") or "vfx_01"
    engines = cfg.get("targetEngines") or ["godot_forward_plus"]
    delivery_root = cfg["deliveryDir"]
    manifest_path = cfg["outManifestPath"]
    os.makedirs(delivery_root, exist_ok=True)

    artifacts = []
    warnings = []

    tex_dir = cfg.get("texturesDir")
    mesh_dir = cfg.get("meshesDir")
    engine_src_root = cfg.get("enginesSourceDir") or ""

    for eng in engines:
        eng_dst = os.path.join(delivery_root, eng)
        os.makedirs(eng_dst, exist_ok=True)
        files = []
        files.extend(copy_tree_if_exists(tex_dir, os.path.join(eng_dst, "textures")))
        files.extend(copy_tree_if_exists(mesh_dir, os.path.join(eng_dst, "meshes")))
        eng_specific_src = os.path.join(engine_src_root, eng) if engine_src_root else ""
        if eng_specific_src and os.path.exists(eng_specific_src):
            files.extend(copy_tree_if_exists(eng_specific_src, eng_dst))
        else:
            readme = os.path.join(eng_dst, "README_IMPORT.txt")
            with open(readme, "w", encoding="utf-8") as rf:
                rf.write(f"VFX Bundle: {vfx_id}\nTarget Engine: {eng}\nImport textures/ and meshes/ into your project.\n")
            files.append(readme)
            warnings.append(f"引擎 {eng} 未检测到专属装配子目录，已打包通用纹理/网格与导入说明。")
        total_bytes = sum(os.path.getsize(p) for p in files if os.path.isfile(p))
        artifacts.append({
            "engine": eng,
            "bundleDir": eng_dst.replace("\\", "/"),
            "fileCount": len(files),
            "sizeBytes": total_bytes,
        })

    manifest = {
        "vfxId": vfx_id,
        "dimension": cfg.get("dimension") or "3d",
        "vfxCategory": cfg.get("vfxCategory") or "slash",
        "requestedEngines": engines,
        "artifacts": artifacts,
        "warnings": warnings,
    }
    os.makedirs(os.path.dirname(os.path.abspath(manifest_path)), exist_ok=True)
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    print(json.dumps(manifest, ensure_ascii=False))


if __name__ == "__main__":
    main()
