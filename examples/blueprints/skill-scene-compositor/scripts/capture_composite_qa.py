"""Multi-angle Godot 4 composite QA capture & proof-sheet builder.

Captures hero_front, hero_34, side, and low_angle frames of Character + 5-Layer VFX together,
writes composite-contact-sheet.png, composite-hero-closeup.png, and composite-qa-metrics.json.

Usage:
    python scripts/capture_composite_qa.py --config <capture-config.json>
"""

import argparse
import glob
import json
import os
import shutil
import subprocess

try:
    from PIL import Image, ImageDraw
except ImportError:
    Image = None
    ImageDraw = None


def build_fallback_proof_sheet(manifest, out_sheet, out_hero):
    os.makedirs(os.path.dirname(os.path.abspath(out_sheet)), exist_ok=True)
    if Image is None:
        return False
    im = Image.new("RGB", (1024, 576), (16, 22, 34))
    draw = ImageDraw.Draw(im)
    draw.rectangle([16, 16, 1008, 560], outline=(88, 212, 255), width=2)
    draw.text((36, 36), f"BP Studio Composite Proof Sheet :: {manifest.get('skillId', 'skill')}", fill=(235, 248, 255))
    char_info = manifest.get("character") or {}
    draw.text((36, 76), f"Character GLB: {char_info.get('glbPath') or '(pending)'} | Levitation: {char_info.get('levitationHeightM', 0.0)}m", fill=(180, 215, 235))
    y = 120
    for layer in manifest.get("vfxLayers") or []:
        line = f"L{layer.get('layerIndex', '?')} [{layer.get('id', '')}] {layer.get('name', '')} | frontFade={layer.get('frontFadeFactor', 0.4)} | status={layer.get('status', 'ready')}"
        draw.text((44, y), line, fill=(140, 235, 255) if layer.get("isCore") else (195, 205, 220))
        y += 34
    im.save(out_sheet, "PNG")
    shutil.copy2(out_sheet, out_hero)
    return True


def find_godot_binary(godot_exe):
    cand = str(godot_exe or "godot").strip()
    if os.path.isabs(cand) and os.path.exists(cand):
        return cand
    found = shutil.which(cand)
    if found:
        return found
    for env_k in ("GODOT_EXE", "GODOT4_EXE"):
        v = os.environ.get(env_k, "").strip()
        if v and os.path.exists(v):
            return v
    for pattern in (
        "F:/Godot*/*console*.exe",
        "F:/Godot*/Godot*.exe",
        "E:/*/Godot*/*console*.exe",
        "E:/Godot*/*console*.exe",
        "C:/Program Files/Godot*/*console*.exe",
    ):
        hits = sorted(glob.glob(pattern))
        if hits:
            return hits[-1]
    return None


def detect_climax_phase(timeline_frames, timing, total_sec, fps):
    """Find the true visual peak climax phase in [0.08, 0.92] for a timed skill."""
    peak_sec = float((timing or {}).get("peakTimeSec") or 0.0)
    if total_sec > 0.0 and peak_sec > 0.0:
        return max(0.08, min(0.92, peak_sec / total_sec)), "contract_peakTimeSec"
    n = len(timeline_frames) if timeline_frames else 0
    if Image is None or n < 4:
        return 0.52, "default"
    thumbs = []
    size = (96, 54)
    for fp in timeline_frames:
        try:
            with Image.open(fp) as im:
                thumbs.append(im.convert("L").resize(size, Image.Resampling.BILINEAR).tobytes())
        except Exception:
            thumbs.append(None)
    valid = [(i, b) for i, b in enumerate(thumbs) if b is not None]
    if len(valid) < 4:
        return 0.52, "default"
    # Build a dark-baseline image from evenly spaced frames (ignores static character/floor)
    stride = max(1, len(valid) // 12)
    sample_bufs = [b for _, b in valid[::stride]]
    if valid[-1][1] is not sample_bufs[-1]:
        sample_bufs.append(valid[-1][1])
    px_count = size[0] * size[1]
    pick_rank = max(0, int(len(sample_bufs) * 0.15))
    baseline = [sorted(sb[k] for sb in sample_bufs)[pick_rank] for k in range(px_count)]
    lo_idx = max(1, int(round((n - 1) * 0.05)))
    hi_idx = min(n - 2, int(round((n - 1) * 0.95)))
    best_idx = n // 2
    best_score = -1.0
    for i, buf in valid:
        if i < lo_idx or i > hi_idx:
            continue
        score = 0.0
        for p, bg in zip(buf, baseline):
            d = p - bg
            if d > 8:
                # Reward HDR-bloom highlights so front-loaded lightning strikes & burst peaks win
                score += d * (1.0 + (p - 140) / 80.0) if p > 140 else d
        if score > best_score:
            best_score = score
            best_idx = i
    if best_score <= 0.0:
        return 0.52, "default_flat"
    return max(0.08, min(0.92, best_idx / float(max(1, n - 1)))), "auto_luminance_delta"


def build_story_beats(climax_phase, peak_phase):
    """Return 4 distinct sorted phase fractions including climax_phase."""
    chosen = [max(0.08, min(0.92, float(climax_phase)))]
    candidates = [0.12, 0.34, 0.60, 0.84, peak_phase, 0.22, 0.48, 0.74]
    for cand in candidates:
        if len(chosen) >= 4:
            break
        c = max(0.05, min(0.95, float(cand)))
        if all(abs(c - x) >= 0.11 for x in chosen):
            chosen.append(c)
    while len(chosen) < 4:
        for fallback in (0.10, 0.38, 0.66, 0.90):
            if len(chosen) >= 4:
                break
            if all(abs(fallback - x) >= 0.04 for x in chosen):
                chosen.append(fallback)
    return sorted(chosen[:4])


def main():
    parser = argparse.ArgumentParser(description="Capture multi-angle Godot 4 composite QA views")
    parser.add_argument("--config", required=True)
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    godot_exe = str(cfg.get("godotExe") or "godot")
    stage_dir = os.path.abspath(cfg.get("godotStageDir") or "godot-composite-stage")
    manifest_path = os.path.abspath(cfg["manifestPath"])
    frames_dir = os.path.abspath(cfg["framesDir"])
    out_sheet = os.path.abspath(cfg["outSheetPath"])
    out_hero = os.path.abspath(cfg["outHeroPath"])
    out_metrics = os.path.abspath(cfg["outMetricsPath"])
    runtime_metrics_path = os.path.join(os.path.dirname(out_metrics), "composite-runtime-metrics.json")

    with open(manifest_path, "r", encoding="utf-8") as mf:
        manifest = json.load(mf)

    godot_bin = find_godot_binary(godot_exe)
    godot_available = bool(godot_bin)
    captured_views = []
    timeline_frames = []
    stderr_lines = []

    contract = manifest.get("sceneContract") if isinstance(manifest.get("sceneContract"), dict) else {}
    timing = contract.get("timing") if isinstance(contract.get("timing"), dict) else {}
    total_sec = float(timing.get("totalSec") or timing.get("durationSec") or 0.0)
    is_timed_skill = total_sec > 1.2
    fps = int(timing.get("fps") or 30)
    total_frames = min(180, max(36, int(round(total_sec * fps)))) if is_timed_skill else 28
    # Default climax phase; overridden right after hero_front capture via timing.peakTimeSec or luminance delta
    climax_phase = 0.52
    climax_source = "default"
    peak_sec = float(timing.get("peakTimeSec") or 0.0)
    peak_phase = max(0.08, min(0.92, peak_sec / total_sec)) if (is_timed_skill and peak_sec > 0.0) else 0.80

    os.makedirs(frames_dir, exist_ok=True)
    primary_runtime_metrics = {}
    if godot_available:
        # Import freshly copied res://layers/<slot>/ bundles before rendering so all shaders & textures resolve
        subprocess.run([godot_bin, "--headless", "--path", stage_dir, "--import"], capture_output=True, text=True, timeout=180)
        cams = ("hero_front", "hero_34", "side", "low_angle", "top_down") if is_timed_skill else ("hero_front", "hero_34", "side", "low_angle")
        for cam in cams:
            cam_dir = os.path.join(frames_dir, cam)
            os.makedirs(cam_dir, exist_ok=True)
            for old in glob.glob(os.path.join(cam_dir, "*.png")):
                os.remove(old)
            movie_base = os.path.join(cam_dir, "frame.png")
            cam_frames = total_frames if (cam == "hero_front" or not is_timed_skill) else 10
            cam_metrics_out = runtime_metrics_path if cam == "hero_front" else os.path.join(cam_dir, "cam-metrics.json")
            cmd = [
                godot_bin,
                "--path", stage_dir,
                "--write-movie", movie_base,
                "--fixed-fps", str(fps),
                "--quit-after", str(cam_frames),
                "--disable-vsync",
                "res://stage/composite_stage.tscn",
                "--",
                f"--manifest={manifest_path}",
                f"--cam={cam}",
                f"--metrics={cam_metrics_out}",
            ]
            if is_timed_skill and cam != "hero_front":
                cmd.append(f"--phase={climax_phase:.3f}")
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=240)
            if res.stderr:
                stderr_lines.extend(res.stderr.splitlines()[-10:])
            imgs = sorted(glob.glob(os.path.join(cam_dir, "frame*.png")))
            if imgs:
                if cam == "hero_front" and is_timed_skill:
                    timeline_frames = imgs
                    climax_phase, climax_source = detect_climax_phase(timeline_frames, timing, total_sec, fps)
                    pick_idx = min(len(imgs) - 1, max(0, int(round((len(imgs) - 1) * climax_phase))))
                    captured_views.append((cam, imgs[pick_idx]))
                elif is_timed_skill:
                    captured_views.append((cam, imgs[min(len(imgs) - 1, max(0, len(imgs) // 2))]))
                else:
                    captured_views.append((cam, imgs[min(len(imgs) - 1, int(len(imgs) * 0.65))]))
            if cam == "hero_front" and os.path.exists(runtime_metrics_path):
                try:
                    with open(runtime_metrics_path, "r", encoding="utf-8") as rf:
                        primary_runtime_metrics = json.load(rf)
                except Exception:
                    primary_runtime_metrics = {}

    sheet_created = False
    timeline_sheet_path = os.path.join(os.path.dirname(out_sheet), "composite-timeline-sheet.png")
    if captured_views and Image is not None:
        if is_timed_skill and len(timeline_frames) >= 12:
            # 1) Save full 4x3 (12-beat) timeline strip so the Critic & user see the complete skill arc
            tl_w, tl_h = 480, 270
            tl_sheet = Image.new("RGB", (tl_w * 4, tl_h * 3), (12, 16, 26))
            tl_draw = ImageDraw.Draw(tl_sheet)
            n_tl = len(timeline_frames)
            for slot in range(12):
                fidx = min(n_tl - 1, int(round(slot * (n_tl - 1) / 11.0)))
                r, c = slot // 4, slot % 4
                with Image.open(timeline_frames[fidx]) as im:
                    tile = im.convert("RGB").resize((tl_w, tl_h), Image.Resampling.BILINEAR)
                tl_sheet.paste(tile, (c * tl_w, r * tl_h))
                t_sec = fidx / float(max(1, fps))
                tl_draw.rectangle([c * tl_w + 8, r * tl_h + 8, c * tl_w + 150, r * tl_h + 30], fill=(0, 0, 0))
                tl_draw.text((c * tl_w + 14, r * tl_h + 13), f"#{slot+1:02d} {t_sec:.2f}s", fill=(240, 248, 255))
            os.makedirs(os.path.dirname(timeline_sheet_path), exist_ok=True)
            tl_sheet.save(timeline_sheet_path, "PNG")

            # 2) Build rich 4x2 (8-panel) composite-contact-sheet.png:
            #    Row 0: hero_front (climax) | hero_34 | side | top_down (or low_angle)
            #    Row 1: 4 key story beats across the timeline (22% | 48% | 70% | peak ~80%)
            tw, th = 512, 320
            sheet = Image.new("RGB", (tw * 4, th * 2), (14, 18, 28))
            draw = ImageDraw.Draw(sheet)
            view_map = dict(captured_views)
            top_row = [
                (f"hero_front @{climax_phase*total_sec:.2f}s", view_map.get("hero_front")),
                (f"hero_34 @{climax_phase*total_sec:.2f}s", view_map.get("hero_34")),
                (f"side @{climax_phase*total_sec:.2f}s", view_map.get("side")),
                (f"top_down @{climax_phase*total_sec:.2f}s", view_map.get("top_down") or view_map.get("low_angle")),
            ]
            beat_fracs = build_story_beats(climax_phase, peak_phase)
            bottom_row = []
            for bf in beat_fracs:
                fidx = min(n_tl - 1, max(0, int(round((n_tl - 1) * bf))))
                tag = " [PEAK]" if abs(bf - climax_phase) < 0.01 else ""
                bottom_row.append((f"beat {fidx/float(max(1,fps)):.2f}s ({int(round(bf*100))}%){tag}", timeline_frames[fidx]))
            for row_i, row_items in enumerate((top_row, bottom_row)):
                for col_i, (label, img_path) in enumerate(row_items):
                    if not img_path or not os.path.exists(img_path):
                        continue
                    with Image.open(img_path) as im:
                        tile = im.convert("RGB").resize((tw, th), Image.Resampling.BILINEAR)
                    sheet.paste(tile, (col_i * tw, row_i * th))
                    draw.rectangle([col_i * tw + 8, row_i * th + 8, col_i * tw + 220, row_i * th + 32], fill=(0, 0, 0))
                    draw.text((col_i * tw + 14, row_i * th + 13), label, fill=(240, 248, 255))
            os.makedirs(os.path.dirname(out_sheet), exist_ok=True)
            sheet.save(out_sheet, "PNG")
            # Hero closeup = full-res climax frame from hero_front (clear hero + full VFX silhouette)
            shutil.copy2(captured_views[0][1], out_hero)
            sheet_created = True
        else:
            tw, th = 512, 384
            sheet = Image.new("RGB", (tw * 2, th * 2), (14, 18, 28))
            draw = ImageDraw.Draw(sheet)
            for idx, (cam, img_path) in enumerate(captured_views[:4]):
                r, c = idx // 2, idx % 2
                with Image.open(img_path) as im:
                    tile = im.convert("RGB").resize((tw, th), Image.Resampling.BILINEAR)
                sheet.paste(tile, (c * tw, r * th))
                draw.rectangle([c * tw + 8, r * th + 8, c * tw + 148, r * th + 32], fill=(0, 0, 0))
                draw.text((c * tw + 14, r * th + 13), cam, fill=(240, 248, 255))
            os.makedirs(os.path.dirname(out_sheet), exist_ok=True)
            sheet.save(out_sheet, "PNG")
            shutil.copy2(captured_views[0][1], out_hero)
            sheet_created = True
    else:
        sheet_created = build_fallback_proof_sheet(manifest, out_sheet, out_hero)

    runtime_metrics = primary_runtime_metrics
    if not runtime_metrics and os.path.exists(runtime_metrics_path):
        try:
            with open(runtime_metrics_path, "r", encoding="utf-8") as rf:
                runtime_metrics = json.load(rf)
        except Exception:
            runtime_metrics = {}

    fallback_used = bool(runtime_metrics.get("fallbackUsed", False))
    authored_count = int(runtime_metrics.get("authoredSceneCount", 0))
    particle_count = int(runtime_metrics.get("particleSystemCount", 0))
    shader_count = int(runtime_metrics.get("shaderMaterialCount", 0))
    violations = []
    if godot_available and fallback_used:
        violations.append("FALLBACK_SHADER_USED: 存在未加载专业 .tscn 资产包的特效层，严禁静默降级通过")
    if godot_available and authored_count == 0:
        violations.append("NO_AUTHORED_VFX_SCENE: 未加载任何专家 3 编写的 Godot VFX 场景")
    if godot_available and particle_count < 2:
        violations.append("INSUFFICIENT_PARTICLES: 场景粒子系统少于 2 套，缺少碎石/星芒/烟尘层次")
    if godot_available and not runtime_metrics.get("characterLoaded", False):
        violations.append("CHARACTER_NOT_LOADED: 角色 GLB 未成功挂载至舞台")

    metrics = {
        "godotAvailable": godot_available,
        "viewsCaptured": [v[0] for v in captured_views],
        "sheetCreated": sheet_created,
        "contactSheetPath": out_sheet.replace("\\", "/"),
        "heroCloseupPath": out_hero.replace("\\", "/"),
        "timelineSheetPath": timeline_sheet_path.replace("\\", "/") if os.path.exists(timeline_sheet_path) else "",
        "climaxPhase": round(climax_phase, 4) if is_timed_skill else 0.65,
        "climaxTimeSec": round(climax_phase * total_sec, 3) if is_timed_skill else 0.0,
        "climaxSource": climax_source if is_timed_skill else "static_loop",
        "vfxLayerCount": int(runtime_metrics.get("vfxLayerCount") or len(manifest.get("vfxLayers") or [])),
        "frontFadeFactor": float((manifest.get("readability") or {}).get("frontFadeFactor", 0.36)),
        "fallbackUsed": fallback_used,
        "authoredSceneCount": authored_count,
        "particleSystemCount": particle_count,
        "shaderMaterialCount": shader_count,
        "qualityGateViolations": violations,
        "runtime": runtime_metrics,
        "stderrTail": stderr_lines[-12:],
    }
    os.makedirs(os.path.dirname(out_metrics), exist_ok=True)
    with open(out_metrics, "w", encoding="utf-8") as f:
        json.dump(metrics, f, ensure_ascii=False, indent=2)
    print(json.dumps(metrics, ensure_ascii=False))


if __name__ == "__main__":
    main()
