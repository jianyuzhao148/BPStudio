"use strict"
import { inspectSkeleton } from "./model3d-retarget.js"
import { createFullBodyMocapSolver } from "./model3d-mocap-solver.js"
import { smoothOfflineLandmarkSequence, smoothRecordedFrames } from "./model3d-mocap-filter.js"
import { createOfflinePoseLandmarker, drawPoseOverlay } from "./model3d-mocap.js"
import {
  createCanonicalMixamoRig,
  captureRigFrame,
  exportCanonicalFramesToBvh,
  buildAnimationClipFromFrames,
} from "./model3d-bvh-export.js"

const VIDEO_MIME_BY_EXT = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  ogv: "video/ogg",
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function fileStem(name) {
  const base = String(name || "video_motion").split(/[\\/]/).pop() || "video_motion"
  return base.replace(/\.[^.]+$/, "") || base
}

function sanitizeFileName(stem) {
  return String(stem || "video_motion").replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").trim() || "video_motion"
}

function toBlob(source) {
  if (typeof Blob !== "undefined" && source instanceof Blob) return source
  if (source && source.bytes) {
    const ext = String(source.ext || "").toLowerCase().replace(/^\./, "")
    const mime = VIDEO_MIME_BY_EXT[ext] || "video/mp4"
    const raw = source.bytes instanceof Uint8Array
      ? source.bytes
      : new Uint8Array(source.bytes instanceof ArrayBuffer ? source.bytes : (source.bytes?.buffer ?? []))
    return new Blob([raw], { type: mime })
  }
  throw new Error("无效的视频输入，请选择 .mp4 / .webm / .mov 视频文件")
}

function loadVideoMetadata(videoEl, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("已取消视频动作提取")); return }
    const cleanup = () => {
      videoEl.removeEventListener("loadeddata", onReady)
      videoEl.removeEventListener("error", onError)
      signal?.removeEventListener("abort", onAbort)
    }
    const onReady = async () => {
      cleanup()
      // Stream-recorded WebM files often report duration === Infinity until sought to end
      if (videoEl.duration === Infinity) {
        try {
          await seekVideoFrame(videoEl, 1e7, signal)
          await seekVideoFrame(videoEl, 0, signal)
        } catch {}
      }
      if (!Number.isFinite(videoEl.duration) || videoEl.duration <= 0 || !videoEl.videoWidth) {
        reject(new Error("无法解码视频画面或视频时长无效（推荐使用 H.264 MP4 或 WebM）"))
        return
      }
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(new Error("浏览器无法解码该视频格式（请转换为 H.264 MP4 或 WebM 后重试）"))
    }
    const onAbort = () => {
      cleanup()
      reject(new Error("已取消视频动作提取"))
    }
    videoEl.addEventListener("loadeddata", onReady, { once: true })
    videoEl.addEventListener("error", onError, { once: true })
    signal?.addEventListener("abort", onAbort, { once: true })
    videoEl.load()
  })
}

function seekVideoFrame(videoEl, timeSec, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("已取消视频动作提取")); return }
    if (Math.abs(videoEl.currentTime - timeSec) < 1e-3 && videoEl.readyState >= 2) {
      resolve()
      return
    }
    let done = false
    let timer = null
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null }
      videoEl.removeEventListener("seeked", onSeeked)
      videoEl.removeEventListener("error", onError)
      signal?.removeEventListener("abort", onAbort)
    }
    const finish = () => {
      if (done) return
      done = true
      cleanup()
      resolve()
    }
    const onSeeked = () => finish()
    const onError = () => {
      if (done) return
      done = true
      cleanup()
      reject(new Error("视频逐帧解码失败，请检查文件完整性"))
    }
    const onAbort = () => {
      if (done) return
      done = true
      cleanup()
      reject(new Error("已取消视频动作提取"))
    }
    videoEl.addEventListener("seeked", onSeeked, { once: true })
    videoEl.addEventListener("error", onError, { once: true })
    signal?.addEventListener("abort", onAbort, { once: true })
    timer = setTimeout(finish, 1200)
    try {
      videoEl.currentTime = timeSec
    } catch (err) {
      cleanup()
      reject(err)
    }
  })
}

// Pure deterministic landmark-sequence -> zero-phase anti-jitter smoothing -> AnimationClip + Mixamo BVH
export function extractMotionFromLandmarkFrames(landmarkFrames, options = {}) {
  const framesInput = Array.isArray(landmarkFrames) ? landmarkFrames : []
  if (!framesInput.length) {
    throw new Error("未提供任何有效姿态关键帧")
  }
  const fps = clamp(Math.round(Number(options.fps) || 30), 5, 60)
  const dt = 1 / fps
  const mirror = options.mirror === true
  const rootMotion = options.rootMotion !== false
  const smoothness = Number.isFinite(Number(options.smoothness)) ? clamp(Number(options.smoothness), 0, 1) : 0.5
  const clipName = String(options.name || "VideoMotion").trim() || "VideoMotion"

  // Step 1: 3-frame median spike rejection + tight zero-phase Gaussian landmark smoothing
  const cleanedFrames = smoothness > 1e-4 ? smoothOfflineLandmarkSequence(framesInput, smoothness) : framesInput
  // ZERO causal solver lag on offline video: landmarks are already zero-phase smoothed, avoiding "drunk" delayed limbs
  const solverSmooth = 0

  const canonicalRig = createCanonicalMixamoRig()
  const canonicalSolver = createFullBodyMocapSolver(canonicalRig.root, { mirror, rootMotion, smoothness: solverSmooth })
  const canonicalRecorded = []

  const targetModelRoot = options.targetModelRoot ?? null
  let targetInfo = null
  let targetSolver = null
  const targetRecorded = []
  if (targetModelRoot) {
    targetInfo = inspectSkeleton(targetModelRoot)
    if (targetInfo.bones.length > 0) {
      targetSolver = createFullBodyMocapSolver(targetModelRoot, { mirror, rootMotion, smoothness: solverSmooth })
    }
  }

  let trackedFrames = 0
  let fullBodyFrames = 0

  for (let i = 0; i < cleanedFrames.length; i++) {
    const item = cleanedFrames[i]
    const worldLm = item?.worldLandmarks ?? null
    const imageLm = item?.imageLandmarks ?? null
    if (worldLm && worldLm.length >= 29) {
      const info = canonicalSolver.update(worldLm, imageLm, dt)
      if (targetSolver) targetSolver.update(worldLm, imageLm, dt)
      if (info.tracked) {
        trackedFrames += 1
        if (info.fullBody) fullBodyFrames += 1
      }
    }
    canonicalRecorded.push(captureRigFrame(canonicalRig.bones, canonicalRig.hips))
    if (targetSolver && targetInfo) {
      targetRecorded.push(captureRigFrame(targetInfo.bones, targetInfo.hipsBone))
    }
  }

  // Step 2: Light zero-phase symmetric quaternion & hip-position polish pass (crisp beats, no drunk blur)
  const quatPasses = smoothness >= 0.75 ? 2 : (smoothness > 0.15 ? 1 : 0)
  const finalCanonical = smoothRecordedFrames(canonicalRecorded, canonicalRig.bones.length, { passes: quatPasses })
  const finalTarget = targetInfo ? smoothRecordedFrames(targetRecorded, targetInfo.bones.length, { passes: quatPasses }) : []

  const bvhText = exportCanonicalFramesToBvh({ rig: canonicalRig, frames: finalCanonical, fps })
  const clip = targetSolver && targetInfo
    ? buildAnimationClipFromFrames({
      bones: targetInfo.bones,
      hipsBone: targetInfo.hipsBone,
      frames: finalTarget,
      fps,
      name: clipName,
    })
    : buildAnimationClipFromFrames({
      bones: canonicalRig.bones,
      hipsBone: canonicalRig.hips,
      frames: finalCanonical,
      fps,
      name: clipName,
    })

  return {
    name: clipName,
    clip,
    bvhText,
    fps,
    duration: Number(((cleanedFrames.length - 1) / fps).toFixed(4)),
    frameCount: cleanedFrames.length,
    trackedFrames,
    fullBodyFrames,
    boneCount: targetSolver ? targetSolver.trackedBoneCount : canonicalSolver.trackedBoneCount,
  }
}

export async function extractMotionFromVideo(source, options = {}) {
  const {
    bridge = typeof window !== "undefined" ? window.blueprint : null,
    targetModelRoot = null,
    fps: rawFps = 30,
    startSec: rawStart = 0,
    endSec: rawEnd = 0,
    maxFrames: rawMax = 1800,
    mirror = false,
    rootMotion = true,
    smoothness = 0.5,
    name = "",
    signal = null,
    onProgress = null,
  } = options

  const blob = toBlob(source)
  const clipName = fileStem(name || source?.name || "video_motion")
  const fps = clamp(Math.round(Number(rawFps) || 30), 5, 60)
  const maxFrames = clamp(Math.round(Number(rawMax) || 1800), 2, 3600)

  const videoEl = document.createElement("video")
  videoEl.muted = true
  videoEl.playsInline = true
  videoEl.preload = "auto"
  const objectUrl = URL.createObjectURL(blob)
  videoEl.src = objectUrl

  let landmarker = null
  try {
    onProgress?.({ phase: "init", frame: 0, totalFrames: 0, message: "正在加载离线全身姿态模型与视频…" })
    const [lmRes] = await Promise.all([
      createOfflinePoseLandmarker(bridge),
      loadVideoMetadata(videoEl, signal),
    ])
    landmarker = lmRes.landmarker
    if (signal?.aborted) throw new Error("已取消视频动作提取")

    const duration = videoEl.duration
    const startSec = clamp(Number(rawStart) || 0, 0, Math.max(0, duration - 0.05))
    const reqEnd = Number(rawEnd)
    const endSec = Number.isFinite(reqEnd) && reqEnd > startSec + 0.04 ? Math.min(duration, reqEnd) : duration
    const span = Math.max(1 / fps, endSec - startSec)
    const totalFrames = clamp(Math.round(span * fps) + 1, 2, maxFrames)
    const dt = 1 / fps

    // Live preview solver shows character dancing while frames are decoded; final BVH/Clip uses full zero-phase smoothing
    let previewSolver = null
    if (targetModelRoot) {
      previewSolver = createFullBodyMocapSolver(targetModelRoot, { mirror, rootMotion, smoothness })
    }

    const rawLandmarkFrames = []
    let detectedCount = 0
    let lastTs = 0

    for (let i = 0; i < totalFrames; i++) {
      if (signal?.aborted) throw new Error("已取消视频动作提取")
      const t = Math.min(Math.max(0, endSec - 0.002), startSec + i * dt)
      await seekVideoFrame(videoEl, t, signal)
      if (signal?.aborted) throw new Error("已取消视频动作提取")

      const tsMs = Math.max(lastTs + 1, Math.round(i * (1000 / fps) + 1))
      lastTs = tsMs
      const det = landmarker.detectForVideo(videoEl, tsMs)
      const worldLm = det?.worldLandmarks?.[0]
        ? det.worldLandmarks[0].map((p) => ({ x: p.x, y: p.y, z: p.z, visibility: p.visibility }))
        : null
      const imageLm = det?.landmarks?.[0]
        ? det.landmarks[0].map((p) => ({ x: p.x, y: p.y, z: p.z, visibility: p.visibility }))
        : null
      rawLandmarkFrames.push({ worldLandmarks: worldLm, imageLandmarks: imageLm })

      let tracked = false
      let fullBody = false
      if (worldLm && worldLm.length >= 29) {
        detectedCount += 1
        if (previewSolver) {
          const info = previewSolver.update(worldLm, imageLm, dt)
          tracked = info.tracked
          fullBody = info.fullBody
        } else {
          tracked = true
        }
      }

      onProgress?.({
        phase: "extract",
        frame: i + 1,
        totalFrames,
        timeSec: t,
        duration: span,
        tracked,
        fullBody,
        videoEl,
        imageLandmarks: imageLm,
        mirror,
      })

      if ((i + 1) % 2 === 0) {
        await new Promise((r) => setTimeout(r, 0))
      }
    }

    if (detectedCount === 0) {
      throw new Error("未在视频中检测到清晰人体姿态，请确认人物完整入镜且光线充足")
    }

    // Reset target rig to exact rest pose before running the clean zero-phase bidirectional offline solve
    previewSolver?.resetPose()
    const solved = extractMotionFromLandmarkFrames(rawLandmarkFrames, {
      targetModelRoot,
      fps,
      mirror,
      rootMotion,
      smoothness,
      name: clipName,
    })
    return {
      ...solved,
      sourceDuration: Number(duration.toFixed(3)),
    }
  } finally {
    if (landmarker) {
      try { landmarker.close() } catch {}
    }
    try { videoEl.pause() } catch {}
    videoEl.removeAttribute("src")
    URL.revokeObjectURL(objectUrl)
  }
}

export async function extractVideoMotionPayload(payload = {}, bridge = window.blueprint) {
  const result = await extractMotionFromVideo(payload.video, {
    bridge,
    fps: payload.fps,
    startSec: payload.startSec,
    endSec: payload.endSec,
    maxFrames: payload.maxFrames,
    mirror: payload.mirror === true,
    rootMotion: payload.rootMotion !== false,
    smoothness: payload.smoothness,
    name: payload.name || payload.video?.name || "video_motion",
  })
  return {
    name: result.name,
    bvhText: result.bvhText,
    fps: result.fps,
    duration: result.duration,
    sourceDuration: result.sourceDuration,
    frameCount: result.frameCount,
    trackedFrames: result.trackedFrames,
    fullBodyFrames: result.fullBodyFrames,
    boneCount: result.boneCount,
  }
}

function downloadTextFile(filename, text) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

export function createModel3dVideoMotionPanel({
  controlsEl,
  stageEl,
  getModelRoot,
  bridge = window.blueprint,
  onBeforeExtract = null,
  onExtracted = null,
  onStatus = null,
  onLivePoseStep = null,
} = {}) {
  const bar = document.createElement("div")
  bar.className = "model3d-row model3d-video-row"
  bar.hidden = true
  bar.innerHTML = ""
    + '<button type="button" class="model3d-btn" data-v2m-pick title="选择本地视频（MP4 / WebM / MOV）提取全身动作">选择视频…</button>'
    + '<select class="model3d-select compact" data-v2m-fps title="提取帧率（推荐 30fps 匹配常见视频）" aria-label="提取帧率">'
    + '  <option value="15">15fps</option>'
    + '  <option value="24">24fps</option>'
    + '  <option value="30" selected>30fps</option>'
    + '  <option value="60">60fps</option>'
    + "</select>"
    + '<input type="number" class="model3d-num" data-v2m-start min="0" step="0.5" value="0" title="起始秒数" aria-label="起始秒数">'
    + '<span class="model3d-time">~</span>'
    + '<input type="number" class="model3d-num" data-v2m-end min="0" step="0.5" value="0" title="结束秒数（0 表示提取至视频结尾）" aria-label="结束秒数">'
    + '<button type="button" class="model3d-btn toggle" data-v2m-mirror aria-pressed="false" title="镜像翻转视频左右动作">镜像</button>'
    + '<button type="button" class="model3d-btn toggle" data-v2m-root aria-pressed="true" title="启用下蹲接地与左右/跳跃根位移">根位移</button>'
    + '<select class="model3d-select compact" data-v2m-smooth title="防抖平滑档位" aria-label="防抖平滑档位">'
    + '  <option value="0.25">利落</option>'
    + '  <option value="0.5" selected>标准</option>'
    + '  <option value="0.8">强防抖</option>'
    + "</select>"
    + '<button type="button" class="model3d-btn" data-v2m-export title="将最近一次从视频提取的动作导出为通用 Mixamo .bvh 文件" disabled>导出 BVH</button>'
    + '<input type="file" accept="video/*,.mp4,.webm,.mov,.m4v,.mkv" hidden data-v2m-file>'
  controlsEl?.append(bar)

  const pip = document.createElement("div")
  pip.className = "model3d-mocap-pip model3d-video-pip"
  pip.hidden = true
  pip.innerHTML = ""
    + '<canvas class="model3d-video-frame" width="240" height="180"></canvas>'
    + '<canvas class="model3d-mocap-overlay" width="240" height="180"></canvas>'
    + '<span class="model3d-mocap-pill" data-v2m-pill>正在解析视频…</span>'
  stageEl?.append(pip)

  const pickBtn = bar.querySelector("[data-v2m-pick]")
  const fpsSelect = bar.querySelector("[data-v2m-fps]")
  const startInput = bar.querySelector("[data-v2m-start]")
  const endInput = bar.querySelector("[data-v2m-end]")
  const mirrorBtn = bar.querySelector("[data-v2m-mirror]")
  const rootBtn = bar.querySelector("[data-v2m-root]")
  const smoothSelect = bar.querySelector("[data-v2m-smooth]")
  const exportBtn = bar.querySelector("[data-v2m-export]")
  const fileInput = bar.querySelector("[data-v2m-file]")
  const frameCanvas = pip.querySelector(".model3d-video-frame")
  const overlayCanvas = pip.querySelector(".model3d-mocap-overlay")
  const pillEl = pip.querySelector("[data-v2m-pill]")

  let open = false
  let running = false
  let mirror = false
  let rootMotion = true
  let abortController = null
  let lastResult = null
  let disposed = false

  function syncUi() {
    bar.hidden = !open
    pickBtn.textContent = running ? "取消提取" : "选择视频…"
    pickBtn.classList.toggle("danger", running)
    fpsSelect.disabled = running
    startInput.disabled = running
    endInput.disabled = running
    mirrorBtn.disabled = running
    rootBtn.disabled = running
    smoothSelect.disabled = running
    exportBtn.disabled = running || !lastResult?.bvhText
    pip.hidden = !running
  }

  function drawVideoFramePip(videoEl, imageLandmarks, isMirrored, label) {
    if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return
    const w = Math.min(280, videoEl.videoWidth)
    const h = Math.max(90, Math.round(w * (videoEl.videoHeight / videoEl.videoWidth)))
    if (frameCanvas.width !== w || frameCanvas.height !== h) {
      frameCanvas.width = w
      frameCanvas.height = h
      overlayCanvas.width = w
      overlayCanvas.height = h
    }
    const fctx = frameCanvas.getContext("2d")
    if (fctx) {
      fctx.save()
      if (isMirrored) {
        fctx.translate(w, 0)
        fctx.scale(-1, 1)
      }
      fctx.drawImage(videoEl, 0, 0, w, h)
      fctx.restore()
    }
    drawPoseOverlay(overlayCanvas, imageLandmarks, isMirrored)
    if (pillEl) pillEl.textContent = label
  }

  async function runExtraction(file) {
    if (disposed || running || !file) return
    const modelRoot = getModelRoot?.()
    if (!modelRoot) {
      onStatus?.("请先加载带骨骼的 3D 模型", true)
      return
    }
    running = true
    abortController = new AbortController()
    syncUi()
    onBeforeExtract?.()
    onStatus?.("正在准备视频动作提取…", false, "提取中…")
    try {
      const result = await extractMotionFromVideo(file, {
        bridge,
        targetModelRoot: modelRoot,
        fps: Number(fpsSelect.value) || 30,
        startSec: Math.max(0, Number(startInput.value) || 0),
        endSec: Math.max(0, Number(endInput.value) || 0),
        mirror,
        rootMotion,
        smoothness: Number(smoothSelect.value) || 0.5,
        name: file.name,
        signal: abortController.signal,
        onProgress(p) {
          if (disposed) return
          if (p.phase === "init") {
            if (pillEl) pillEl.textContent = p.message || "初始化中…"
            onStatus?.(p.message || "正在初始化姿态模型…", false, "准备中…")
            return
          }
          const pct = Math.min(100, Math.round((p.frame / Math.max(1, p.totalFrames)) * 100))
          const label = "提取 " + pct + "% · " + p.frame + "/" + p.totalFrames
          drawVideoFramePip(p.videoEl, p.imageLandmarks, p.mirror, label)
          onStatus?.("", false, label)
          onLivePoseStep?.(1 / Math.max(5, Number(fpsSelect.value) || 24))
        },
      })
      if (disposed) return
      lastResult = result
      running = false
      abortController = null
      syncUi()
      onStatus?.("", false, "已提取 " + result.frameCount + " 帧 (" + result.fps + "fps)")
      onExtracted?.(result)
    } catch (error) {
      if (disposed) return
      const cancelled = abortController?.signal?.aborted
      running = false
      abortController = null
      syncUi()
      if (cancelled) {
        onStatus?.("", false, "已取消提取")
      } else {
        onStatus?.("视频动作提取失败：" + (error?.message || String(error)), true, "提取失败")
      }
    }
  }

  pickBtn.addEventListener("click", () => {
    if (running) {
      abortController?.abort()
      return
    }
    fileInput.value = ""
    fileInput.click()
  })
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0]
    if (file) void runExtraction(file)
  })
  mirrorBtn.addEventListener("click", () => {
    mirror = !mirror
    mirrorBtn.setAttribute("aria-pressed", String(mirror))
  })
  rootBtn.addEventListener("click", () => {
    rootMotion = !rootMotion
    rootBtn.setAttribute("aria-pressed", String(rootMotion))
  })
  exportBtn.addEventListener("click", () => {
    if (!lastResult?.bvhText) return
    downloadTextFile(sanitizeFileName(lastResult.name) + ".bvh", lastResult.bvhText)
  })

  return {
    toggle() {
      open = !open
      syncUi()
      return open
    },
    setOpen(next) {
      open = Boolean(next)
      syncUi()
    },
    cancel() {
      abortController?.abort()
    },
    get isOpen() { return open },
    get isRunning() { return running },
    get lastResult() { return lastResult },
    dispose() {
      disposed = true
      abortController?.abort()
      bar.remove()
      pip.remove()
    },
  }
}
