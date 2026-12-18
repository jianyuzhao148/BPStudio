"""Scan producer memory and sibling expert workspaces for reusable/adaptable assets.

Discovers:
  1. Producer memory (`projects/<projectId>/memory/producer-memory.json`) — past runs,
     reusable characters/motions/VFX layers, and lessons learned.
  2. Sibling expert project memories (`project-memory.json` across 3D model, motion, VFX).
  3. Existing rigged 3D characters (.glb/.fbx), motion clips, and VFX bundles across
     sibling blueprints so the Executive Producer can decide `reuse` / `adapt` / `create`.

Usage:
    python scripts/scan_reusable_assets.py --config <scan-config.json>
"""

import argparse
import json
import os
import re


def load_json_safe(path, default=None):
    try:
        if path and os.path.isfile(path):
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass
    return default if default is not None else {}


def tokenize(text):
    if not text:
        return set()
    low = str(text).lower()
    en = set(re.findall(r"[a-z0-9_]{2,}", low))
    zh = set(re.findall(r"[\u4e00-\u9fff]{2,}", low))
    # Also extract common domain keywords from Chinese text
    kw_map = {
        "龙卷风": ["tornado", "vortex", "storm", "wind"],
        "风暴": ["storm", "vortex", "wind", "tornado"],
        "风刃": ["blade", "wind", "slash", "crescent"],
        "悬空": ["aerial", "levitate", "float", "cast"],
        "施法": ["cast", "spell", "magic", "pose"],
        "雷": ["thunder", "lightning", "electric"],
        "火": ["fire", "flame", "ember"],
        "龙": ["dragon", "ascension", "spiral"],
        "人物": ["character", "hero", "rig", "humanoid"],
        "角色": ["character", "hero", "rig", "humanoid"],
    }
    extra = set()
    for zh_k, en_vs in kw_map.items():
        if zh_k in low:
            extra.update(en_vs)
            extra.add(zh_k)
    return en | zh | extra


def score_match(prompt_tokens, tags_text):
    if not prompt_tokens:
        return 0
    cand_tokens = tokenize(tags_text)
    return len(prompt_tokens & cand_tokens)


def rel_from_producer(abs_path, producer_root):
    try:
        return os.path.relpath(abs_path, producer_root).replace("\\", "/")
    except ValueError:
        return abs_path.replace("\\", "/")


def scan_characters(blueprints_root, producer_root, prompt_tokens):
    candidates = []
    seen = set()

    def add_cand(abs_path, label, source_expert, already_rigged, tags, priority_bonus=0):
        norm = os.path.normcase(os.path.abspath(abs_path))
        if norm in seen or not os.path.isfile(abs_path):
            return
        size_kb = round(os.path.getsize(abs_path) / 1024.0, 1)
        if size_kb < 10:
            return
        seen.add(norm)
        rel_p = rel_from_producer(abs_path, producer_root)
        match_score = score_match(prompt_tokens, label + " " + " ".join(tags)) + priority_bonus
        candidates.append({
            "id": os.path.splitext(os.path.basename(abs_path))[0],
            "label": label,
            "pathFromProducer": rel_p,
            "absPath": abs_path.replace("\\", "/"),
            "sourceExpert": source_expert,
            "alreadyRigged": already_rigged,
            "sizeKb": size_kb,
            "tags": tags,
            "matchScore": match_score,
        })

    # 1. blender-multi-agent-3d runs & inputs
    m3d_root = os.path.join(blueprints_root, "blender-multi-agent-3d")
    if os.path.isdir(m3d_root):
        for root, _, files in os.walk(os.path.join(m3d_root, "projects")):
            low_root = root.replace("\\", "/").lower()
            for fn in files:
                if not fn.lower().endswith((".glb", ".fbx")):
                    continue
                if "before" in fn.lower() or "round" in low_root:
                    continue
                full = os.path.join(root, fn)
                if "/02_rig/" in (low_root + "/"):
                    add_cand(full, f"已绑骨角色 ({os.path.basename(os.path.dirname(root))}/{fn})", "blender-multi-agent-3d", True, ["character", "rigged", "mixamo", "hero", low_root], priority_bonus=10)
                elif "/04_delivery/" in (low_root + "/"):
                    add_cand(full, f"已交付角色 ({os.path.basename(os.path.dirname(root))}/{fn})", "blender-multi-agent-3d", True, ["character", "rigged", "delivered", "hero", low_root], priority_bonus=9)
        inp_dir = os.path.join(m3d_root, "inputs")
        if os.path.isdir(inp_dir):
            for root, _, files in os.walk(inp_dir):
                for fn in files:
                    if fn.lower().endswith(".glb"):
                        add_cand(os.path.join(root, fn), f"参考基础角色 ({fn})", "blender-multi-agent-3d", False, ["character", "base_ref", fn], priority_bonus=2)

    # 2. four-view-3d-mixamo demo-assets
    demo_hero = os.path.join(blueprints_root, "four-view-3d-mixamo", "demo-assets", "hero-mixamo-rigged.glb")
    if os.path.isfile(demo_hero):
        add_cand(demo_hero, "通用标准 Mixamo 绑骨角色 (hero-mixamo-rigged.glb)", "four-view-3d-mixamo", True, ["character", "rigged", "mixamo", "hero", "humanoid"], priority_bonus=4)

    candidates.sort(key=lambda x: (-x["matchScore"], -int(x["alreadyRigged"]), -x["sizeKb"]))
    return candidates[:8]


def scan_motions(blueprints_root, producer_root, prompt_tokens):
    candidates = []
    seen = set()

    def add_clip(abs_path, label, source_expert, tags, bonus=0):
        norm = os.path.normcase(os.path.abspath(abs_path))
        if norm in seen or not os.path.isfile(abs_path):
            return
        seen.add(norm)
        rel_p = rel_from_producer(abs_path, producer_root)
        candidates.append({
            "id": os.path.splitext(os.path.basename(abs_path))[0],
            "label": label,
            "pathFromProducer": rel_p,
            "absPath": abs_path.replace("\\", "/"),
            "sourceExpert": source_expert,
            "tags": tags,
            "matchScore": score_match(prompt_tokens, label + " " + " ".join(tags)) + bonus,
        })

    # 1. blender-3d-motion-studio delivered animations
    mot_root = os.path.join(blueprints_root, "blender-3d-motion-studio", "projects")
    if os.path.isdir(mot_root):
        for root, _, files in os.walk(mot_root):
            if "03_delivery" not in root.replace("\\", "/").lower():
                continue
            for fn in files:
                if fn.lower().endswith((".glb", ".fbx")):
                    add_clip(os.path.join(root, fn), f"已交付动作包 ({fn})", "blender-3d-motion-studio", ["motion", "delivered", fn], bonus=5)

    # 2. blender-3d-motion-studio user motion-library & video-mocap-cache
    for sub, lbl, bonus in (
        ("inputs/motion-library", "自有动捕库", 6),
        ("inputs/video-mocap-cache", "视频提取动捕缓存", 6),
    ):
        mdir = os.path.join(blueprints_root, "blender-3d-motion-studio", sub)
        if os.path.isdir(mdir):
            for root, _, files in os.walk(mdir):
                for fn in files:
                    if fn.lower().endswith((".fbx", ".glb", ".bvh")):
                        add_clip(os.path.join(root, fn), f"{lbl} ({fn})", "blender-3d-motion-studio", ["mocap", "motion", fn], bonus=bonus)

    # 3. four-view-3d-mixamo mixamo-animations* libraries
    mix_parent = os.path.join(blueprints_root, "four-view-3d-mixamo")
    if os.path.isdir(mix_parent):
        for dname in sorted(os.listdir(mix_parent)):
            if not dname.lower().startswith("mixamo-animations"):
                continue
            mix_dir = os.path.join(mix_parent, dname)
            if os.path.isdir(mix_dir):
                for fn in os.listdir(mix_dir):
                    if fn.lower().endswith((".fbx", ".glb", ".bvh")):
                        add_clip(os.path.join(mix_dir, fn), f"Mixamo 动作库 ({fn})", "four-view-3d-mixamo", ["mixamo", "mocap", "motion", fn], bonus=5)

    candidates.sort(key=lambda x: (-x["matchScore"], x["id"]))
    return candidates[:10]


def scan_vfx_bundles(blueprints_root, producer_root, prompt_tokens):
    candidates = []
    vfx_proj = os.path.join(blueprints_root, "multi-engine-vfx-studio", "projects")
    if os.path.isdir(vfx_proj):
        for proj in os.listdir(vfx_proj):
            runs_dir = os.path.join(vfx_proj, proj, "runs")
            if not os.path.isdir(runs_dir):
                continue
            for run_id in os.listdir(runs_dir):
                run_dir = os.path.join(runs_dir, run_id)
                deliv_dir = os.path.join(run_dir, "05_delivery")
                tex_dir = os.path.join(run_dir, "01_textures")
                spec = load_json_safe(os.path.join(run_dir, "vfx-spec.json"), {})
                if not os.path.isdir(deliv_dir) and not os.path.isdir(tex_dir):
                    continue
                cat = spec.get("vfxCategory") or run_id
                desc = spec.get("summary") or spec.get("brief") or run_id
                candidates.append({
                    "id": run_id,
                    "projectId": proj,
                    "vfxCategory": cat,
                    "summary": str(desc)[:140],
                    "deliveryDirFromProducer": rel_from_producer(deliv_dir, producer_root) if os.path.isdir(deliv_dir) else "",
                    "texturesDirFromProducer": rel_from_producer(tex_dir, producer_root) if os.path.isdir(tex_dir) else "",
                    "matchScore": score_match(prompt_tokens, f"{run_id} {cat} {desc}"),
                })
    candidates.sort(key=lambda x: (-x["matchScore"], x["id"]))
    return candidates[:10]


def scan_expert_memories(blueprints_root):
    out = {}
    for expert in ("blender-multi-agent-3d", "blender-3d-motion-studio", "multi-engine-vfx-studio"):
        p_root = os.path.join(blueprints_root, expert, "projects")
        if not os.path.isdir(p_root):
            continue
        entries = []
        for proj in os.listdir(p_root):
            mem_path = os.path.join(p_root, proj, "memory", "project-memory.json")
            mem = load_json_safe(mem_path, None)
            if isinstance(mem, dict) and mem:
                entries.append({
                    "projectId": proj,
                    "version": mem.get("version", 0),
                    "stylePreferences": (mem.get("stylePreferences") or [])[:4],
                    "antiPatterns": (mem.get("antiPatterns") or [])[:4],
                    "goldenPresetKeys": list((mem.get("goldenPresets") or {}).keys()),
                })
        if entries:
            out[expert] = entries[:4]
    return out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True)
    args = parser.parse_args()

    cfg = load_json_safe(args.config, {})
    producer_root = os.getcwd()
    blueprints_root = os.path.abspath(os.path.join(producer_root, ".."))
    project_id = cfg.get("projectId") or "proj_storm"
    rough_prompt = cfg.get("roughPrompt") or ""
    out_path = cfg.get("outIndexPath") or "asset-memory-index.json"
    memory_path = cfg.get("producerMemoryPath") or os.path.join("projects", project_id, "memory", "producer-memory.json")

    prompt_tokens = tokenize(rough_prompt)
    producer_memory = load_json_safe(memory_path, {
        "projectId": project_id,
        "version": 0,
        "runs": [],
        "assetCatalog": {"characters": [], "motions": [], "vfxLayers": []},
        "lessons": [],
    })

    # Rank prior producer runs by similarity
    past_runs = []
    for r in (producer_memory.get("runs") or []):
        if not isinstance(r, dict):
            continue
        sc = score_match(prompt_tokens, f"{r.get('skillId', '')} {r.get('roughPrompt', '')}")
        past_runs.append(dict(r, matchScore=sc))
    past_runs.sort(key=lambda x: (-x["matchScore"], -int(x.get("compositeScore") or 0)))

    characters = scan_characters(blueprints_root, producer_root, prompt_tokens)
    motions = scan_motions(blueprints_root, producer_root, prompt_tokens)
    vfx_bundles = scan_vfx_bundles(blueprints_root, producer_root, prompt_tokens)
    expert_memories = scan_expert_memories(blueprints_root)

    recommended_character = next((c for c in characters if c.get("alreadyRigged")), characters[0] if characters else None)

    result = {
        "projectId": project_id,
        "producerMemoryVersion": producer_memory.get("version", 0),
        "pastRuns": past_runs[:5],
        "producerLessons": (producer_memory.get("lessons") or [])[:8],
        "reusableAssets": {
            "characters": characters,
            "motions": motions,
            "vfxBundles": vfx_bundles,
        },
        "recommendedReuse": {
            "character": recommended_character,
            "hasReusableRiggedCharacter": bool(recommended_character and recommended_character.get("alreadyRigged")),
            "matchingPastRun": past_runs[0] if (past_runs and past_runs[0].get("matchScore", 0) >= 2) else None,
        },
        "expertMemories": expert_memories,
    }

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    print(json.dumps({
        "ok": True,
        "outIndexPath": out_path,
        "charactersFound": len(characters),
        "motionsFound": len(motions),
        "vfxBundlesFound": len(vfx_bundles),
        "pastRunsFound": len(past_runs),
        "recommendedCharacter": recommended_character.get("pathFromProducer") if recommended_character else "",
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
