"""Godot 4 deterministic VFX QA runner (universal Movie Maker stage).

1. Imports newly generated VFX files in headless mode (`godot --headless --import`).
2. Captures deterministic GPU frames via Godot 4 Movie Maker (`--write-movie` + `--fixed-fps`) inside `godot-qa-stage/qa_stage/vfx_qa_stage.tscn`.
3. Tiles 12 evenly spaced frames into a 3x4 contact sheet and outputs `qa-metrics.json`.

Usage:
    python scripts/run_vfx_qa_capture.py --config <qa-config.json>
"""

import argparse
import glob
import json
import os
import shutil
import subprocess
import time

try:
    from PIL import Image, ImageDraw
except ImportError:
    Image = None
    ImageDraw = None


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
    return cand


class StageFileLock:
    """Simple cross-process lock so concurrent VFX layers don't collide on Godot .godot/ import cache."""

    def __init__(self, lock_path, timeout_sec=180.0):
        self.lock_path = lock_path
        self.timeout_sec = timeout_sec
        self.fd = None

    def __enter__(self):
        deadline = time.time() + self.timeout_sec
        while True:
            try:
                self.fd = os.open(self.lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                os.write(self.fd, str(os.getpid()).encode("ascii"))
                return self
            except FileExistsError:
                try:
                    if time.time() - os.path.getmtime(self.lock_path) > 300.0:
                        os.remove(self.lock_path)
                        continue
                except OSError:
                    pass
                if time.time() >= deadline:
                    return self
                time.sleep(0.4)

    def __exit__(self, exc_type, exc, tb):
        if self.fd is not None:
            try:
                os.close(self.fd)
            except OSError:
                pass
            try:
                os.remove(self.lock_path)
            except OSError:
                pass
            self.fd = None


def build_contact_sheet(frame_paths, out_sheet, out_peak, cols=4, rows=3, tile_w=384, tile_h=384, peak_frame=None):
    if not frame_paths or Image is None:
        return {"contactSheetCreated": False, "frameCount": len(frame_paths)}
    total = cols * rows
    picked = []
    n = len(frame_paths)
    for i in range(total):
        idx = min(n - 1, int(round(i * (n - 1) / float(max(1, total - 1)))))
        picked.append((idx, frame_paths[idx]))

    sheet = Image.new("RGB", (cols * tile_w, rows * tile_h), (18, 18, 22))
    draw = ImageDraw.Draw(sheet) if ImageDraw else None
    for slot, (fidx, fpath) in enumerate(picked):
        r = slot // cols
        c = slot % cols
        with Image.open(fpath) as im:
            tile = im.convert("RGB").resize((tile_w, tile_h), Image.Resampling.BILINEAR)
        sheet.paste(tile, (c * tile_w, r * tile_h))
        if draw:
            draw.rectangle([c * tile_w + 6, r * tile_h + 6, c * tile_w + 92, r * tile_h + 28], fill=(0, 0, 0))
            draw.text((c * tile_w + 12, r * tile_h + 11), f"#{slot + 1:02d} f{fidx:02d}", fill=(245, 245, 245))

    os.makedirs(os.path.dirname(os.path.abspath(out_sheet)), exist_ok=True)
    sheet.save(out_sheet, "PNG")
    index = picked[min(len(picked) - 1, 4)][0] if peak_frame is None else min(n - 1, max(0, peak_frame))
    shutil.copyfile(frame_paths[index], out_peak)
    return {"contactSheetCreated": True, "frameCount": n, "sheetPath": out_sheet, "peakPath": out_peak, "peakFrame": index}


def main():
    parser = argparse.ArgumentParser(description="Run Godot 4 deterministic VFX QA capture")
    parser.add_argument("--config", required=True)
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    godot_exe = find_godot_binary(cfg.get("godotExe") or "godot")
    stage_dir = os.path.abspath(cfg.get("godotStageDir") or "godot-qa-stage")
    vfx_scene = cfg.get("vfxSceneResPath") or "res://active_vfx/vfx_main.tscn"
    dimension = str(cfg.get("dimension") or "3d").lower()
    renderer = "mobile" if "mobile" in str(cfg.get("qaRenderer") or "").lower() else "forward_plus"
    fps = int(cfg.get("fps") or 30)
    total_frames = max(1, int(cfg.get("totalFrames") or 60))
    frames_dir = os.path.abspath(cfg["framesDir"])
    out_sheet = os.path.abspath(cfg["outSheetPath"])
    out_peak = os.path.abspath(cfg["outPeakPath"])
    out_metrics = os.path.abspath(cfg["outMetricsPath"])
    runtime_metrics_path = os.path.abspath(cfg.get("runtimeMetricsPath") or os.path.join(os.path.dirname(out_metrics), "runtime-metrics.json"))
    char_glb = str(cfg.get("characterPreviewGlb") or "").strip()
    char_elev = float(cfg.get("characterElevationM") or 0.0)
    weapon_glb = str(cfg.get("weaponPreviewGlb") or "").strip()

    os.makedirs(frames_dir, exist_ok=True)
    for old in glob.glob(os.path.join(frames_dir, "*.png")):
        os.remove(old)

    lock_path = os.path.join(stage_dir, ".godot-capture.lock")
    with StageFileLock(lock_path):
        import_cmd = [godot_exe, "--headless", "--path", stage_dir, "--import"]
        imp_res = subprocess.run(import_cmd, capture_output=True, text=True, timeout=180)

        movie_base = os.path.join(frames_dir, "frame.png")
        cam_mode = str(cfg.get("camMode") or "default").lower()
        capture_cmd = [
            godot_exe,
            "--path", stage_dir,
            "--rendering-method", renderer,
            "--write-movie", movie_base,
            "--fixed-fps", str(fps),
            "--quit-after", str(total_frames),
            "--disable-vsync",
            "res://qa_stage/vfx_qa_stage.tscn",
            "--",
            f"--vfx={vfx_scene}",
            f"--dim={dimension}",
            f"--cam={cam_mode}",
            f"--metrics={runtime_metrics_path}",
        ]
        if char_glb:
            capture_cmd.append(f"--character={os.path.abspath(char_glb)}")
            capture_cmd.append(f"--elevation={char_elev}")
        if weapon_glb and os.path.exists(weapon_glb):
            capture_cmd.append(f"--weapon={os.path.abspath(weapon_glb)}")
        override_cfg = os.path.join(stage_dir, "override.cfg")
        with open(override_cfg, "w", encoding="utf-8") as of:
            of.write("[display]\nwindow/size/no_focus=true\nwindow/size/always_on_top=false\n")
        try:
            cap_res = subprocess.run(capture_cmd, capture_output=True, text=True, timeout=300)
        finally:
            if os.path.exists(override_cfg):
                try:
                    os.remove(override_cfg)
                except OSError:
                    pass

    captured = sorted(glob.glob(os.path.join(frames_dir, "frame*.png")))
    peak_sec = cfg.get("peakTimeSec")
    peak_frame = None if peak_sec is None else round(float(peak_sec) * fps)
    sheet_info = build_contact_sheet(captured, out_sheet, out_peak, peak_frame=peak_frame)
    if "peakFrame" in sheet_info:
        sheet_info["sampleTimeSec"] = sheet_info["peakFrame"] / fps

    runtime_metrics = {}
    if os.path.exists(runtime_metrics_path):
        try:
            with open(runtime_metrics_path, "r", encoding="utf-8") as rf:
                runtime_metrics = json.load(rf)
        except Exception:
            runtime_metrics = {}

    combined_stderr = (imp_res.stderr or "") + "\n" + (cap_res.stderr or "")
    shader_errors = sum(1 for line in combined_stderr.splitlines() if "shader" in line.lower() and "error" in line.lower())
    script_errors = sum(
        1 for line in combined_stderr.splitlines()
        if "script error" in line.lower() or "parse error" in line.lower() or "failed to load script" in line.lower()
    )
    import_errors = 0 if imp_res.returncode == 0 else 1

    metrics = {
        "godotRenderer": renderer,
        "dimension": dimension,
        "fps": fps,
        "framesCaptured": len(captured),
        "importExitCode": imp_res.returncode,
        "captureExitCode": cap_res.returncode,
        "importErrors": import_errors,
        "shaderErrors": shader_errors,
        "scriptErrors": script_errors,
        "runtime": runtime_metrics,
        "sheet": sheet_info,
        "stderrTail": combined_stderr.splitlines()[-20:],
    }
    os.makedirs(os.path.dirname(out_metrics), exist_ok=True)
    with open(out_metrics, "w", encoding="utf-8") as f:
        json.dump(metrics, f, ensure_ascii=False, indent=2)
    print(json.dumps(metrics, ensure_ascii=False))
    if cap_res.returncode != 0:
        raise SystemExit(cap_res.returncode)


if __name__ == "__main__":
    main()
