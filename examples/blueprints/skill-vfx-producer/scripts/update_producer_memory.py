"""Persist delivered run assets, reuse decisions and lessons into producer-memory.json.

Usage:
    python scripts/update_producer_memory.py --config <memory-update-config.json>
"""

import argparse
import datetime
import json
import os


def load_json_safe(path, default):
    try:
        if path and os.path.isfile(path):
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass
    return default


def upsert_by_key(items, entry, key):
    out = [x for x in items if isinstance(x, dict) and x.get(key) != entry.get(key)]
    out.insert(0, entry)
    return out[:30]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True)
    args = parser.parse_args()

    cfg = load_json_safe(args.config, {})
    mem_path = cfg.get("producerMemoryPath") or "projects/proj_storm/memory/producer-memory.json"
    project_id = cfg.get("projectId") or "proj_storm"
    skill_id = cfg.get("skillId") or "skill_vfx_01"
    rough_prompt = cfg.get("roughPrompt") or ""
    prod_plan = cfg.get("productionPlan") or {}
    char_track = cfg.get("characterTrack") or {}
    vfx_track = cfg.get("vfxTrack") or {}
    comp_res = cfg.get("compositeResult") or {}
    overview_html = cfg.get("overviewHtmlPath") or ""
    human_comment = cfg.get("humanComment") or ""

    mem = load_json_safe(mem_path, {
        "projectId": project_id,
        "version": 0,
        "runs": [],
        "assetCatalog": {"characters": [], "motions": [], "vfxLayers": []},
        "lessons": [],
    })
    mem["projectId"] = project_id
    mem["version"] = int(mem.get("version") or 0) + 1
    mem["updatedAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()

    comp_qa = comp_res.get("qaReport") or {}
    comp_score = int(comp_qa.get("score") or 0)
    run_entry = {
        "skillId": skill_id,
        "roughPrompt": rough_prompt,
        "timestamp": mem["updatedAt"],
        "compositeScore": comp_score,
        "reusePlan": prod_plan.get("reusePlan") or {},
        "characterModelPath": char_track.get("finalCharacterPath") or char_track.get("riggedModelPath") or "",
        "motionModelPath": char_track.get("motionModelPath") or "",
        "vfxLayers": [
            {
                "id": l.get("id"),
                "name": l.get("name"),
                "layerIndex": l.get("layerIndex"),
                "role": l.get("role"),
                "deliveryDir": l.get("deliveryDir") or "",
                "frontFadeFactor": l.get("frontFadeFactor"),
            }
            for l in (vfx_track.get("layers") or [])
            if isinstance(l, dict)
        ],
        "overviewHtmlPath": overview_html,
        "humanComment": human_comment,
    }
    mem["runs"] = upsert_by_key(mem.get("runs") or [], run_entry, "skillId")

    cat = mem.setdefault("assetCatalog", {"characters": [], "motions": [], "vfxLayers": []})
    if run_entry["characterModelPath"]:
        cat["characters"] = upsert_by_key(cat.get("characters") or [], {
            "id": skill_id + "_char",
            "path": run_entry["characterModelPath"],
            "skillId": skill_id,
            "prompt": rough_prompt[:120],
            "score": comp_score,
        }, "path")
    if run_entry["motionModelPath"]:
        cat["motions"] = upsert_by_key(cat.get("motions") or [], {
            "id": skill_id + "_motion",
            "path": run_entry["motionModelPath"],
            "skillId": skill_id,
            "prompt": (prod_plan.get("motionPromptZh") or rough_prompt)[:160],
            "score": comp_score,
        }, "path")
    for l in run_entry["vfxLayers"]:
        if l.get("deliveryDir"):
            cat["vfxLayers"] = upsert_by_key(cat.get("vfxLayers") or [], {
                "id": f"{skill_id}_{l.get('id')}",
                "name": l.get("name"),
                "role": l.get("role"),
                "deliveryDir": l.get("deliveryDir"),
                "frontFadeFactor": l.get("frontFadeFactor"),
                "skillId": skill_id,
            }, "id")

    lessons = list(mem.get("lessons") or [])
    if human_comment:
        lessons.insert(0, f"[{skill_id}] 人工审阅反馈：{human_comment}")
    readability_note = prod_plan.get("keyVisualNotes") or ""
    if readability_note and readability_note not in lessons:
        lessons.insert(0, f"[{skill_id}] {readability_note[:160]}")
    mem["lessons"] = lessons[:20]

    os.makedirs(os.path.dirname(os.path.abspath(mem_path)), exist_ok=True)
    with open(mem_path, "w", encoding="utf-8") as f:
        json.dump(mem, f, ensure_ascii=False, indent=2)

    print(json.dumps({
        "ok": True,
        "producerMemoryPath": mem_path,
        "version": mem["version"],
        "runsCount": len(mem["runs"]),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
