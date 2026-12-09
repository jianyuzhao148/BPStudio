"use strict"
import { PoseLandmarker } from "@mediapipe/tasks-vision"
import { createFullBodyMocapSolver, POSE_SKELETON_EDGES } from "./model3d-mocap-solver.js"

const WASM_SCRIPT_URL = "mocap/vision_wasm_internal.js"
const WASM_ASSET_NAME = "vision_wasm_internal.wasm"
const MODEL_ASSET_NAME = "pose_landmarker_full.task"

let cachedModuleFactory = null
let wasmScriptPromise = null
const cachedAssetBytes = new Map()
let landmarkerCreateChain = Promise.resolve()
let activeMocapController = null

function toUint8Array(raw) {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  if (raw && raw.bytes) return toUint8Array(raw.bytes)
  return new Uint8Array(raw ?? [])
}

function loadWasmScriptOnce() {
  if (cachedModuleFactory) return Promise.resolve(cachedModuleFactory)
  if (typeof window !== "undefined" && typeof window.ModuleFactory === "function") {
    cachedModuleFactory = window.ModuleFactory
    return Promise.resolve(cachedModuleFactory)
  }
  if (wasmScriptPromise) return wasmScriptPromise
  wasmScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script")
    script.src = WASM_SCRIPT_URL
    script.async = true
    script.addEventListener("load", () => {
      if (typeof self.ModuleFactory === "function") {
        cachedModuleFactory = self.ModuleFactory
        resolve(cachedModuleFactory)
      } else {
        wasmScriptPromise = null
        reject(new Error("未能初始化 MediaPipe WASM 运行时（ModuleFactory 缺失）"))
      }
    }, { once: true })
    script.addEventListener("error", () => {
      wasmScriptPromise = null
      reject(new Error("无法加载离线动捕脚本：" + WASM_SCRIPT_URL))
    }, { once: true })
    document.head.append(script)
  })
  return wasmScriptPromise
}

async function loadMocapAsset(bridge, filename) {
  if (cachedAssetBytes.has(filename)) return cachedAssetBytes.get(filename)
  let bytes = null
  if (typeof bridge?.readMocapAsset === "function") {
    const res = await bridge.readMocapAsset(filename)
    if (res?.bytes) bytes = toUint8Array(res.bytes)
    else if (res instanceof Uint8Array || res instanceof ArrayBuffer || ArrayBuffer.isView(res)) {
      bytes = toUint8Array(res)
    }
  }
  if (!bytes || !bytes.byteLength) {
    const response = await fetch("mocap/" + filename)
    if (!response.ok) throw new Error("无法加载动捕资产：" + filename + " (" + response.status + ")")
    bytes = new Uint8Array(await response.arrayBuffer())
  }
  if (!bytes.byteLength) throw new Error("动捕资产为空：" + filename)
  cachedAssetBytes.set(filename, bytes)
  return bytes
}

export async function createOfflinePoseLandmarker(bridge) {
  const [factory, wasmBytes, modelBytes] = await Promise.all([
    loadWasmScriptOnce(),
    loadMocapAsset(bridge, WASM_ASSET_NAME),
    loadMocapAsset(bridge, MODEL_ASSET_NAME),
  ])

  const createWithDelegate = async (delegate) => {
    const prevLock = landmarkerCreateChain
    let release = null
    landmarkerCreateChain = new Promise((r) => { release = r })
    await prevLock
    try {
      self.ModuleFactory = factory
      self.Module = {
        instantiateWasm(imports, receiveInstance) {
          WebAssembly.instantiate(wasmBytes, imports)
            .then((result) => receiveInstance(result.instance))
            .catch((err) => {
              // Emscripten surfaces abort via promise rejection / console
              console.error("[BPStudio mocap] WASM instantiate failed:", err)
            })
          return {}
        },
      }
      // Empty wasmLoaderPath tells tasks-vision to skip its crossorigin script loader and use self.ModuleFactory directly
      const fileset = { wasmLoaderPath: "", wasmBinaryPath: "mocap/" + WASM_ASSET_NAME }
      return await PoseLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetBuffer: new Uint8Array(modelBytes),
          delegate,
        },
        runningMode: "VIDEO",
        numPoses: 1,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      })
    } finally {
      self.Module = undefined
      release?.()
    }
  }

  try {
    return { landmarker: await createWithDelegate("GPU"), delegate: "GPU" }
  } catch {
    return { landmarker: await createWithDelegate("CPU"), delegate: "CPU" }
  }
}

function formatCameraError(error) {
  const name = String(error?.name || "")
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "摄像头权限被拒绝，请在系统或浏览器设置中允许访问摄像头"
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "未检测到可用摄像头设备"
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "摄像头正被其他程序占用，请关闭占用应用后重试"
  }
  if (name === "OverconstrainedError") {
    return "所选摄像头不支持当前分辨率，请切换其他设备"
  }
  return error?.message || String(error || "无法启动摄像头动捕")
}

export function drawPoseOverlay(canvas, landmarks, mirror) {
  const w = canvas.width
  const h = canvas.height
  const ctx = canvas.getContext("2d")
  if (!ctx || !w || !h) return
  ctx.clearRect(0, 0, w, h)
  if (!Array.isArray(landmarks) || landmarks.length < 29) return

  const px = (lm) => (mirror ? (1 - lm.x) : lm.x) * w
  const py = (lm) => lm.y * h

  ctx.lineCap = "round"
  ctx.lineWidth = Math.max(1.5, w * 0.009)
  for (const [aIdx, bIdx] of POSE_SKELETON_EDGES) {
    const a = landmarks[aIdx]
    const b = landmarks[bIdx]
    if (!a || !b) continue
    const minVis = Math.min(a.visibility ?? 1, b.visibility ?? 1)
    if (minVis < 0.25) continue
    const isLeg = aIdx >= 23 || bIdx >= 23
    ctx.strokeStyle = minVis >= 0.45
      ? (isLeg ? "rgba(96, 232, 178, 0.9)" : "rgba(110, 182, 255, 0.92)")
      : "rgba(246, 188, 92, 0.55)"
    ctx.beginPath()
    ctx.moveTo(px(a), py(a))
    ctx.lineTo(px(b), py(b))
    ctx.stroke()
  }

  const r = Math.max(2, w * 0.014)
  for (let i = 0; i < 33; i++) {
    const lm = landmarks[i]
    if (!lm) continue
    const vis = lm.visibility ?? 1
    if (vis < 0.25) continue
    // Skip minor inner face dots so the compact PiP stays crisp
    if (i >= 1 && i <= 10 && i !== 7 && i !== 8) continue
    ctx.fillStyle = vis >= 0.45 ? "#e9f6ff" : "#f5bc62"
    ctx.beginPath()
    ctx.arc(px(lm), py(lm), r, 0, Math.PI * 2)
    ctx.fill()
  }
}

export function createModel3dMocapController({
  modelRoot,
  stageEl,
  bridge = window.blueprint,
  onStatus = null,
  onDevices = null,
  onStateChange = null,
} = {}) {
  const solver = createFullBodyMocapSolver(modelRoot, { mirror: true, rootMotion: true })

  const pip = document.createElement("div")
  pip.className = "model3d-mocap-pip"
  pip.hidden = true
  pip.innerHTML = ""
    + '<video class="model3d-mocap-video mirrored" autoplay playsinline muted></video>'
    + '<canvas class="model3d-mocap-overlay" width="240" height="180"></canvas>'
    + '<span class="model3d-mocap-pill" data-mocap-pill>准备就绪</span>'
  const videoEl = pip.querySelector("video")
  const overlayCanvas = pip.querySelector("canvas")
  const pillEl = pip.querySelector("[data-mocap-pill]")
  stageEl?.append(pip)

  let disposed = false
  let active = false
  let starting = false
  let showPip = true
  let currentDeviceId = ""
  let stream = null
  let landmarker = null
  let lastVideoTime = -1
  let lastTimestampMs = 0
  let accumDt = 0
  let lastStatusKey = ""
  let missedFrames = 0
  let startToken = 0

  function emitStatus(key, text, isError = false) {
    if (disposed) return
    if (key && key === lastStatusKey) return
    lastStatusKey = key
    if (pillEl) pillEl.textContent = text
    onStatus?.(text, isError)
  }

  function syncMirrorUi() {
    videoEl.classList.toggle("mirrored", solver.mirror)
  }

  function syncPipVisibility() {
    pip.hidden = !active || !showPip
  }

  function stopStream() {
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop() } catch {}
      }
      stream = null
    }
    try { videoEl.pause() } catch {}
    videoEl.srcObject = null
  }

  function closeLandmarker() {
    if (landmarker) {
      try { landmarker.close() } catch {}
      landmarker = null
    }
  }

  async function refreshVideoDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return []
    try {
      const all = await navigator.mediaDevices.enumerateDevices()
      const cams = all.filter((d) => d.kind === "videoinput").map((d, idx) => ({
        deviceId: d.deviceId,
        label: d.label || ("摄像头 " + (idx + 1)),
      }))
      if (!disposed) onDevices?.(cams, currentDeviceId)
      return cams
    } catch {
      return []
    }
  }

  async function openCameraStream(deviceId = "") {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("当前环境不支持调用摄像头（Web 端需通过 localhost 或 HTTPS 访问）")
    }
    const videoConstraint = {
      width: { ideal: 640 },
      height: { ideal: 480 },
      frameRate: { ideal: 30 },
    }
    if (deviceId) videoConstraint.deviceId = { exact: deviceId }
    else videoConstraint.facingMode = "user"
    const mediaStream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: false })
    const activeTrack = mediaStream.getVideoTracks()[0]
    currentDeviceId = activeTrack?.getSettings?.().deviceId || deviceId || ""
    return mediaStream
  }

  async function start(deviceId = currentDeviceId) {
    if (disposed || starting) return false
    if (solver.trackedBoneCount < 3) {
      emitStatus("nobones", "当前模型缺少可用骨骼，无法进行全身动捕", true)
      return false
    }
    if (activeMocapController && activeMocapController !== controller) {
      activeMocapController.stop()
    }
    starting = true
    const myToken = ++startToken
    lastStatusKey = ""
    onStateChange?.({ active: false, starting: true })
    emitStatus("loading", "正在加载全身动捕模型…")
    try {
      const [lmResult, mediaStream] = await Promise.all([
        landmarker ? Promise.resolve({ landmarker, delegate: "cached" }) : createOfflinePoseLandmarker(bridge),
        openCameraStream(deviceId),
      ])
      if (disposed || myToken !== startToken) {
        for (const t of mediaStream.getTracks()) { try { t.stop() } catch {} }
        if (!landmarker && lmResult?.landmarker) { try { lmResult.landmarker.close() } catch {} }
        starting = false
        return false
      }
      stopStream()
      stream = mediaStream
      landmarker = lmResult.landmarker
      videoEl.srcObject = stream
      await videoEl.play()
      if (disposed || myToken !== startToken) {
        stopStream()
        starting = false
        return false
      }
      const vw = videoEl.videoWidth || 640
      const vh = videoEl.videoHeight || 480
      overlayCanvas.width = Math.min(320, vw)
      overlayCanvas.height = Math.round(overlayCanvas.width * (vh / Math.max(1, vw)))

      solver.resetPose()
      lastVideoTime = -1
      lastTimestampMs = 0
      accumDt = 0
      missedFrames = 0
      active = true
      starting = false
      activeMocapController = controller
      syncMirrorUi()
      syncPipVisibility()
      void refreshVideoDevices()
      emitStatus("waiting", "已开启摄像头 · 请站在画面中")
      onStateChange?.({ active: true, starting: false, delegate: lmResult.delegate })
      return true
    } catch (error) {
      starting = false
      stopStream()
      const msg = formatCameraError(error)
      emitStatus("error", msg, true)
      onStateChange?.({ active: false, starting: false, error: msg })
      return false
    }
  }

  function stop({ restorePose = true } = {}) {
    startToken += 1
    const wasActive = active || starting
    active = false
    starting = false
    stopStream()
    closeLandmarker()
    if (activeMocapController === controller) activeMocapController = null
    const ctx = overlayCanvas.getContext("2d")
    if (ctx) ctx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height)
    syncPipVisibility()
    if (restorePose) solver.resetPose()
    if (wasActive && !disposed) {
      lastStatusKey = ""
      onStateChange?.({ active: false, starting: false })
    }
  }

  async function switchDevice(deviceId) {
    currentDeviceId = String(deviceId || "")
    if (!active) return false
    try {
      const nextStream = await openCameraStream(currentDeviceId)
      if (disposed || !active) {
        for (const t of nextStream.getTracks()) { try { t.stop() } catch {} }
        return false
      }
      stopStream()
      stream = nextStream
      videoEl.srcObject = stream
      await videoEl.play()
      lastVideoTime = -1
      void refreshVideoDevices()
      return true
    } catch (error) {
      emitStatus("switch-err", formatCameraError(error), true)
      return false
    }
  }

  function step(dt) {
    if (disposed || !active || !landmarker || !stream) return false
    if (videoEl.readyState < 2 || videoEl.videoWidth <= 0 || videoEl.videoHeight <= 0) return false
    const frameDt = Number.isFinite(dt) && dt > 0 ? Math.min(0.1, dt) : 1 / 60
    if (videoEl.currentTime === lastVideoTime) {
      accumDt = Math.min(0.15, accumDt + frameDt)
      solver.interpolateStep(frameDt)
      return true
    }
    lastVideoTime = videoEl.currentTime
    const detectDt = Math.min(0.15, Math.max(frameDt, accumDt + frameDt))
    accumDt = 0

    const nowMs = Math.max(lastTimestampMs + 1, Math.round(performance.now()))
    lastTimestampMs = nowMs

    let result = null
    try {
      result = landmarker.detectForVideo(videoEl, nowMs)
    } catch {
      return false
    }

    const worldLm = result?.worldLandmarks?.[0]
    const imageLm = result?.landmarks?.[0]
    if (showPip) drawPoseOverlay(overlayCanvas, imageLm, solver.mirror)

    if (!worldLm || !worldLm.length) {
      missedFrames += 1
      if (missedFrames > 10) emitStatus("nobody", "未检测到人体 · 请面向摄像头")
      return true
    }

    const info = solver.update(worldLm, imageLm, detectDt)
    if (!info.tracked) {
      missedFrames += 1
      if (missedFrames > 10) emitStatus("nobody", "请将躯干完整置于镜头内")
      return true
    }
    missedFrames = 0
    if (info.fullBody) {
      emitStatus("fullbody", "全身动捕追踪中")
    } else if (info.trackedLegs === 1) {
      emitStatus("partial-leg", "部分下肢追踪 · 可稍后退")
    } else {
      emitStatus("upperbody", "上半身追踪 · 后退露出双腿")
    }
    return true
  }

  const controller = {
    start,
    stop,
    step,
    switchDevice,
    calibrate() {
      solver.calibrate()
      emitStatus("calib-" + Date.now(), "已校准中立姿态")
    },
    resetCalibration() {
      solver.resetCalibration()
    },
    setMirror(enabled) {
      solver.mirror = Boolean(enabled)
      syncMirrorUi()
    },
    setRootMotion(enabled) {
      solver.rootMotion = Boolean(enabled)
    },
    setShowPip(visible) {
      showPip = Boolean(visible)
      syncPipVisibility()
    },
    setSmoothness(value) {
      solver.smoothness = value
    },
    get isActive() { return active },
    get isStarting() { return starting },
    get mirror() { return solver.mirror },
    get rootMotion() { return solver.rootMotion },
    get showPip() { return showPip },
    get smoothness() { return solver.smoothness },
    get trackedBoneCount() { return solver.trackedBoneCount },
    dispose() {
      disposed = true
      stop({ restorePose: false })
      pip.remove()
    },
  }
  return controller
}
