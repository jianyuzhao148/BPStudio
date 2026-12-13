"use strict"
import * as THREE from "three"
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js"
import { FBXLoader } from "three/addons/loaders/FBXLoader.js"
import { OBJLoader } from "three/addons/loaders/OBJLoader.js"
import { BVHLoader } from "three/addons/loaders/BVHLoader.js"
import { OrbitControls } from "three/addons/controls/OrbitControls.js"
import { escapeHtml } from "../../../plugin-web/icons.js"
import { inspectSkeleton, bindExternalClip } from "../../../plugin-web/model3d-retarget.js"
import { sanitizeMultiPartRig } from "../../../plugin-web/model3d-rig-sanitize.js"
import { loadAndAttachPreviewProps } from "../../../plugin-web/model3d-props.js"
import { createModel3DPhysics, clipHasMorphTracks } from "../../../plugin-web/model3d-physics.js"
import { createModel3dOutlineOverlay, enhanceModelTexturesForSharpness } from "../../../plugin-web/model3d-stylize2d.js"

const REST_VALUE = "__rest__"

function toArrayBuffer(bytes) {
  if (bytes instanceof ArrayBuffer) return bytes
  if (ArrayBuffer.isView(bytes)) {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  }
  return new Uint8Array(bytes ?? []).buffer
}

function formatSec(sec) {
  const value = Number.isFinite(sec) && sec > 0 ? sec : 0
  return value.toFixed(2) + "s"
}

function disposeObject3D(root) {
  if (!root) return
  root.traverse((obj) => {
    if (obj.geometry?.dispose) obj.geometry.dispose()
    const materials = Array.isArray(obj.material) ? obj.material : (obj.material ? [obj.material] : [])
    for (const mat of materials) {
      if (!mat) continue
      for (const value of Object.values(mat)) {
        if (value && typeof value === "object" && value.isTexture && typeof value.dispose === "function") {
          value.dispose()
        }
      }
      if (typeof mat.dispose === "function") mat.dispose()
    }
  })
}

async function parseAssetBytes(asset) {
  const ext = String(asset.ext || "").toLowerCase()
  const buf = toArrayBuffer(asset.bytes)
  if (ext === "glb" || ext === "gltf") {
    const loader = new GLTFLoader()
    // Keep strict CSP connect-src 'none': GLTFLoader defaults to ImageBitmapLoader
    // which calls fetch(blob:...) and gets blocked; TextureLoader decodes blob: URLs via <img>.
    loader.register((parser) => {
      if (parser.textureLoader?.isImageBitmapLoader) {
        parser.textureLoader = new THREE.TextureLoader(parser.options.manager)
      }
      return { name: "BP_CSP_SAFE_TEXTURE_LOADER" }
    })
    return new Promise((resolve, reject) => {
      loader.parse(buf, "", (gltf) => {
        resolve({ root: gltf.scene || gltf.scenes?.[0] || new THREE.Group(), clips: gltf.animations ?? [] })
      }, reject)
    })
  }
  if (ext === "fbx") {
    const loader = new FBXLoader()
    const group = loader.parse(buf, "")
    return { root: group, clips: group.animations ?? [] }
  }
  if (ext === "obj") {
    const loader = new OBJLoader()
    const text = new TextDecoder().decode(buf)
    const group = loader.parse(text)
    return { root: group, clips: [] }
  }
  if (ext === "bvh") {
    const loader = new BVHLoader()
    const text = new TextDecoder().decode(buf)
    const parsed = loader.parse(text)
    const group = new THREE.Group()
    if (parsed.skeleton?.bones?.[0]) group.add(parsed.skeleton.bones[0])
    return { root: group, clips: parsed.clip ? [parsed.clip] : [] }
  }
  throw new Error("不支持的 3D/动作格式：." + (ext || "unknown"))
}

function normalizeModelTransform(root) {
  root.updateMatrixWorld(true)
  const box = new THREE.Box3().setFromObject(root)
  if (box.isEmpty()) return { height: 1.8, radius: 1, center: new THREE.Vector3(0, 0.9, 0) }
  const size = new THREE.Vector3()
  const center = new THREE.Vector3()
  box.getSize(size)
  box.getCenter(center)
  const maxDim = Math.max(size.x, size.y, size.z, 1e-4)
  const targetHeight = 1.8
  const scale = maxDim > 20 || maxDim < 0.08 ? targetHeight / maxDim : 1
  const wrapper = new THREE.Group()
  wrapper.name = "__bp_model_root__"
  wrapper.add(root)
  if (scale !== 1) wrapper.scale.setScalar(scale)
  wrapper.updateMatrixWorld(true)
  const scaledBox = new THREE.Box3().setFromObject(wrapper)
  const scaledCenter = new THREE.Vector3()
  const scaledSize = new THREE.Vector3()
  scaledBox.getCenter(scaledCenter)
  scaledBox.getSize(scaledSize)
  wrapper.position.set(-scaledCenter.x, -scaledBox.min.y, -scaledCenter.z)
  wrapper.updateMatrixWorld(true)
  const finalBox = new THREE.Box3().setFromObject(wrapper)
  const sphere = new THREE.Sphere()
  finalBox.getBoundingSphere(sphere)
  return {
    wrapper,
    height: Math.max(0.2, scaledSize.y),
    radius: Math.max(0.3, sphere.radius),
    center: new THREE.Vector3(0, Math.max(0.1, scaledSize.y * 0.5), 0),
  }
}

export function createModel3dViewer(preview, context = {}) {
  const { bridge = window.blueprint, tabId = "", onExpand = null } = context
  const height = Math.min(640, Math.max(160, Number(preview?.height) || 280))
  const wrap = document.createElement("div")
  wrap.className = "node-preview-frame model3d-viewer model3d-interactive"

  const title = preview?.title || "3D 模型与动作预览"
  const animEntries = Array.isArray(preview?.animations) ? preview.animations : []

  wrap.innerHTML = ""
    + '<div class="model3d-head">'
    + '  <span class="model3d-title" title="' + escapeHtml(title) + '">' + escapeHtml(title) + "</span>"
    + '  <span class="model3d-badge" data-m3d-badge>准备加载…</span>'
    + (onExpand ? '<button type="button" class="model3d-btn" data-m3d-expand title="在宽屏检视弹窗中放大浏览">放大</button>' : "")
    + "</div>"
    + '<div class="model3d-stage" data-m3d-stage style="height:' + height + 'px">'
    + '  <div class="model3d-overlay" data-m3d-overlay>正在读取 3D 模型…</div>'
    + "</div>"
    + '<div class="model3d-controls">'
    + '  <div class="model3d-row model3d-anim-row">'
    + '    <button type="button" class="model3d-btn icon" data-m3d-prev title="上一个动作" disabled>◀</button>'
    + '    <select class="model3d-select" data-m3d-anim aria-label="选择 Mixamo 动作" disabled>'
    + '      <option value="' + REST_VALUE + '">静止姿态 (Rest Pose)</option>'
    + "    </select>"
    + '    <button type="button" class="model3d-btn icon" data-m3d-next title="下一个动作" disabled>▶</button>'
    + '    <select class="model3d-select compact" data-m3d-mode title="骨骼绑定模式" aria-label="骨骼绑定模式">'
    + '      <option value="auto">自动匹配</option>'
    + '      <option value="direct">Mixamo 直连</option>'
    + '      <option value="retarget">姿态重定向</option>'
    + "    </select>"
    + "  </div>"
    + '  <div class="model3d-row model3d-play-row">'
    + '    <button type="button" class="model3d-btn" data-m3d-play disabled>播放</button>'
    + '    <input type="range" class="model3d-scrubber" data-m3d-scrub min="0" max="1" step="0.001" value="0" aria-label="动作进度" disabled>'
    + '    <span class="model3d-time" data-m3d-time>0.00s</span>'
    + '    <select class="model3d-select compact" data-m3d-speed title="播放倍速" aria-label="播放倍速">'
    + '      <option value="0.25">0.25x</option>'
    + '      <option value="0.5">0.5x</option>'
    + '      <option value="1" selected>1x</option>'
    + '      <option value="1.5">1.5x</option>'
    + '      <option value="2">2x</option>'
    + "    </select>"
    + "  </div>"
    + '  <div class="model3d-row model3d-view-row">'
    + '    <button type="button" class="model3d-btn toggle" data-m3d-loop aria-pressed="true" title="循环播放">循环</button>'
    + '    <button type="button" class="model3d-btn toggle" data-m3d-skel aria-pressed="' + String(preview?.showSkeleton === true) + '" title="显示或隐藏骨骼">骨骼</button>'
    + '    <button type="button" class="model3d-btn toggle" data-m3d-unlit aria-pressed="false" title="纯贴图原色显示（关闭 PBR 光照与法线高光）">原色</button>'
    + '    <button type="button" class="model3d-btn toggle" data-m3d-outline aria-pressed="' + String(preview?.showOutline === true) + '" title="实时 2D 卡通轮廓描边">描边</button>'
    + '    <button type="button" class="model3d-btn toggle" data-m3d-wire aria-pressed="false" title="线框模式">线框</button>'
    + '    <button type="button" class="model3d-btn" data-m3d-reset title="重置视角">重置视角</button>'
    + "  </div>"
    + "</div>"

  const stage = wrap.querySelector("[data-m3d-stage]")
  const overlay = wrap.querySelector("[data-m3d-overlay]")
  const badge = wrap.querySelector("[data-m3d-badge]")
  const animSelect = wrap.querySelector("[data-m3d-anim]")
  const prevBtn = wrap.querySelector("[data-m3d-prev]")
  const nextBtn = wrap.querySelector("[data-m3d-next]")
  const modeSelect = wrap.querySelector("[data-m3d-mode]")
  const playBtn = wrap.querySelector("[data-m3d-play]")
  const scrubber = wrap.querySelector("[data-m3d-scrub]")
  const timeEl = wrap.querySelector("[data-m3d-time]")
  const speedSelect = wrap.querySelector("[data-m3d-speed]")
  const loopBtn = wrap.querySelector("[data-m3d-loop]")
  const skelBtn = wrap.querySelector("[data-m3d-skel]")
  const unlitBtn = wrap.querySelector("[data-m3d-unlit]")
  const outlineBtn = wrap.querySelector("[data-m3d-outline]")
  const wireBtn = wrap.querySelector("[data-m3d-wire]")
  const controlsEl = wrap.querySelector(".model3d-controls")
  const resetBtn = wrap.querySelector("[data-m3d-reset]")
  const expandBtn = wrap.querySelector("[data-m3d-expand]")

  // Prevent blueprint canvas from stealing drags or wheel zoom inside the 3D preview widget
  const stopCanvas = (event) => event.stopPropagation()
  wrap.addEventListener("pointerdown", stopCanvas)
  wrap.addEventListener("mousedown", stopCanvas)
  wrap.addEventListener("dblclick", stopCanvas)
  stage.addEventListener("wheel", stopCanvas, { passive: false })
  stage.addEventListener("contextmenu", (event) => { event.preventDefault(); event.stopPropagation() })

  let disposed = false
  let renderer = null
  let scene = null
  let camera = null
  let controls = null
  let rafId = 0
  let resizeObserver = null
  let modelRoot = null
  let modelWrapper = null
  let skeletonHelper = null
  let mixer = null
  let physics = null
  let outlineOverlay = null
  let activeClipUsesPhysics = false
  let currentAction = null
  let framing = { center: new THREE.Vector3(0, 0.9, 0), radius: 1.2, height: 1.8 }
  let playing = true
  let looping = true
  let showSkeleton = preview?.showSkeleton === true
  let showOutline = preview?.showOutline === true
  let unlit = false
  let wireframe = false
  let speed = 1
  let scrubbing = false
  let lastFrameTs = 0
  let modelBoneCount = 0
  let initialRestState = null
  const originalMaterials = new Map()
  const unlitMaterials = new Map()
  const embeddedClips = []
  const externalCache = new Map()
  const optionOrder = []

  function setStatus(text, isError = false) {
    if (disposed) return
    overlay.textContent = text
    overlay.hidden = !text
    overlay.classList.toggle("error", isError)
  }

  function setBadge(text) {
    if (!disposed) badge.textContent = text
  }

  function resetCamera() {
    if (!camera || !controls) return
    const dist = Math.max(1.2, framing.radius * 2.55)
    const fwd = (framing.forward ?? new THREE.Vector3(0, 0, 1)).clone().setY(0)
    if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, 1)
    fwd.normalize()
    const side = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), fwd).normalize()
    camera.position
      .copy(framing.center)
      .addScaledVector(fwd, dist)
      .addScaledVector(side, dist * 0.22)
    camera.position.y += framing.height * 0.14
    controls.target.copy(framing.center)
    controls.update()
  }

  function captureRestPose(root) {
    const map = new Map()
    root.traverse((obj) => {
      if (obj.isBone) {
        map.set(obj, {
          pos: obj.position.clone(),
          quat: obj.quaternion.clone(),
          scale: obj.scale.clone(),
        })
      }
    })
    return map
  }

  function restoreRestPose() {
    if (!initialRestState) return
    for (const [bone, pose] of initialRestState) {
      bone.position.copy(pose.pos)
      bone.quaternion.copy(pose.quat)
      bone.scale.copy(pose.scale)
    }
    modelRoot?.updateMatrixWorld(true)
  }

  function makeUnlitCounterpart(mat) {
    if (!mat) return mat
    return new THREE.MeshBasicMaterial({
      color: mat.color ? mat.color.clone() : new THREE.Color(0xffffff),
      map: mat.map ?? null,
      alphaMap: mat.alphaMap ?? null,
      transparent: Boolean(mat.transparent),
      opacity: typeof mat.opacity === "number" ? mat.opacity : 1,
      alphaTest: typeof mat.alphaTest === "number" ? mat.alphaTest : 0,
      side: mat.side ?? THREE.FrontSide,
      vertexColors: Boolean(mat.vertexColors),
      wireframe,
    })
  }

  function syncMaterials() {
    if (!modelRoot) return
    modelRoot.traverse((obj) => {
      if (!obj.isMesh || !obj.material || obj.userData?.__bpOutlineHull) return
      if (!originalMaterials.has(obj)) originalMaterials.set(obj, obj.material)
      if (unlit) {
        if (!unlitMaterials.has(obj)) {
          const orig = originalMaterials.get(obj)
          unlitMaterials.set(obj, Array.isArray(orig) ? orig.map(makeUnlitCounterpart) : makeUnlitCounterpart(orig))
        }
        obj.material = unlitMaterials.get(obj)
      } else {
        obj.material = originalMaterials.get(obj)
      }
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material]
      for (const mat of mats) {
        if (mat && "wireframe" in mat) mat.wireframe = wireframe
      }
    })
  }

  function syncWireframe() {
    syncMaterials()
  }

  function syncPlaybackUi() {
    const hasAction = Boolean(currentAction)
    playBtn.disabled = !hasAction
    playBtn.textContent = playing && hasAction ? "暂停" : "播放"
    scrubber.disabled = !hasAction
    if (!hasAction) {
      scrubber.value = "0"
      timeEl.textContent = "0.00s"
    } else {
      const duration = Math.max(1e-4, currentAction.getClip().duration)
      const time = currentAction.time % duration
      if (!scrubbing) scrubber.value = String(Math.min(1, Math.max(0, time / duration)))
      timeEl.textContent = formatSec(time) + " / " + formatSec(duration)
    }
    const selectable = optionOrder.length > 1
    prevBtn.disabled = !selectable
    nextBtn.disabled = !selectable
  }

  function playClip(clip, statusLabel) {
    if (!mixer) return
    if (currentAction) {
      currentAction.stop()
      mixer.uncacheAction(currentAction.getClip())
      currentAction = null
    }
    restoreRestPose()
    physics?.reset()
    activeClipUsesPhysics = false
    if (!clip) {
      setBadge(modelBoneCount ? modelBoneCount + " 骨骼 · 静止" : "静态网格")
      syncPlaybackUi()
      return
    }
    const action = mixer.clipAction(clip)
    action.reset()
    action.setLoop(looping ? THREE.LoopRepeat : THREE.LoopOnce, looping ? Infinity : 1)
    action.clampWhenFinished = !looping
    action.timeScale = speed
    action.play()
    currentAction = action
    activeClipUsesPhysics = Boolean(physics && !clipHasMorphTracks(clip))
    if (activeClipUsesPhysics) {
      mixer.update(0)
      modelRoot.updateMatrixWorld(true)
      physics.step(1 / 30)
    }
    playing = true
    setBadge(statusLabel || (modelBoneCount + " 骨骼"))
    syncPlaybackUi()
  }

  async function selectAnimation(value) {
    if (disposed || !modelRoot) return
    if (value === REST_VALUE) {
      playClip(null)
      return
    }
    if (value.startsWith("embedded:")) {
      const idx = Number(value.slice(9))
      const clip = embeddedClips[idx]
      if (clip) playClip(clip, modelBoneCount + " 骨骼 · 内置动画")
      return
    }
    if (value.startsWith("external:")) {
      const idx = Number(value.slice(9))
      const entry = animEntries[idx]
      if (!entry) return
      const mode = modeSelect.value || "auto"
      const cacheKey = entry.path + "::" + mode
      let bound = externalCache.get(cacheKey)
      if (!bound) {
        setStatus("正在加载动作「" + entry.name + "」…")
        try {
          if (typeof bridge?.readBinaryPreview !== "function") {
            throw new Error("当前宿主不支持读取动作二进制文件")
          }
          const raw = await bridge.readBinaryPreview(tabId, entry.path)
          if (disposed) return
          if (!raw?.bytes) throw new Error("无法读取动作文件：" + entry.path)
          const parsed = await parseAssetBytes(raw)
          if (disposed) return
          const sourceClip = parsed.clips?.[0]
          if (!sourceClip) throw new Error("该文件中没有可用的骨骼动画轨：" + entry.name)
          bound = bindExternalClip(modelRoot, parsed.root, sourceClip, { mode, name: entry.name })
          disposeObject3D(parsed.root)
          externalCache.set(cacheKey, bound)
          setStatus("")
        } catch (error) {
          setStatus("动作加载失败：" + (error?.message || String(error)), true)
          return
        }
      }
      if (!bound.clip.tracks.length) {
        setStatus("动作「" + entry.name + "」未能匹配当前模型骨骼（可切换绑定模式或检查 Mixamo 骨骼）", true)
        return
      }
      const modeLabel = bound.usedMode === "retarget" ? "重定向" : "直连"
      playClip(bound.clip, "匹配 " + bound.matchedBones + " 骨 · " + modeLabel)
    }
  }

  function populateAnimationOptions() {
    optionOrder.length = 0
    animSelect.innerHTML = ""
    const addOpt = (value, label) => {
      const opt = document.createElement("option")
      opt.value = value
      opt.textContent = label
      animSelect.append(opt)
      optionOrder.push(value)
    }
    addOpt(REST_VALUE, "静止姿态 (Rest Pose)")
    embeddedClips.forEach((clip, idx) => {
      addOpt("embedded:" + idx, "内置 · " + (clip.name || ("Clip " + (idx + 1))))
    })
    animEntries.forEach((entry, idx) => {
      addOpt("external:" + idx, "Mixamo · " + entry.name)
    })
    animSelect.disabled = optionOrder.length <= 1
  }

  function stepAnimation(delta) {
    if (optionOrder.length <= 1) return
    const currentIdx = Math.max(0, optionOrder.indexOf(animSelect.value))
    const nextIdx = (currentIdx + delta + optionOrder.length) % optionOrder.length
    animSelect.value = optionOrder[nextIdx]
    void selectAnimation(animSelect.value)
  }

  animSelect.addEventListener("change", () => { void selectAnimation(animSelect.value) })
  modeSelect.addEventListener("change", () => {
    if (animSelect.value.startsWith("external:")) void selectAnimation(animSelect.value)
  })
  prevBtn.addEventListener("click", () => stepAnimation(-1))
  nextBtn.addEventListener("click", () => stepAnimation(1))
  playBtn.addEventListener("click", () => {
    if (!currentAction) return
    playing = !playing
    if (playing && !looping && currentAction.time >= currentAction.getClip().duration) {
      currentAction.reset().play()
    }
    syncPlaybackUi()
  })
  scrubber.addEventListener("pointerdown", () => { scrubbing = true })
  scrubber.addEventListener("input", () => {
    if (!currentAction || !mixer) return
    const duration = Math.max(1e-4, currentAction.getClip().duration)
    currentAction.time = Number(scrubber.value) * duration
    mixer.update(0)
    if (activeClipUsesPhysics && physics) {
      modelRoot.updateMatrixWorld(true)
      physics.step(1 / 24)
    }
    timeEl.textContent = formatSec(currentAction.time) + " / " + formatSec(duration)
  })
  const endScrub = () => { scrubbing = false }
  scrubber.addEventListener("pointerup", endScrub)
  scrubber.addEventListener("change", endScrub)
  speedSelect.addEventListener("change", () => {
    speed = Number(speedSelect.value) || 1
    if (currentAction) currentAction.timeScale = speed
  })
  loopBtn.addEventListener("click", () => {
    looping = !looping
    loopBtn.setAttribute("aria-pressed", String(looping))
    if (currentAction) {
      currentAction.setLoop(looping ? THREE.LoopRepeat : THREE.LoopOnce, looping ? Infinity : 1)
      currentAction.clampWhenFinished = !looping
    }
  })
  skelBtn.addEventListener("click", () => {
    showSkeleton = !showSkeleton
    skelBtn.setAttribute("aria-pressed", String(showSkeleton))
    if (skeletonHelper) skeletonHelper.visible = showSkeleton
  })
  unlitBtn.addEventListener("click", () => {
    unlit = !unlit
    unlitBtn.setAttribute("aria-pressed", String(unlit))
    syncMaterials()
  })
  outlineBtn.addEventListener("click", () => {
    showOutline = !showOutline
    outlineBtn.setAttribute("aria-pressed", String(showOutline))
    outlineOverlay?.setVisible(showOutline)
  })
  wireBtn.addEventListener("click", () => {
    wireframe = !wireframe
    wireBtn.setAttribute("aria-pressed", String(wireframe))
    syncWireframe()
  })
  resetBtn.addEventListener("click", resetCamera)
  expandBtn?.addEventListener("click", () => onExpand?.())

  function initWebGL() {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "default" })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.toneMapping = THREE.NeutralToneMapping ?? THREE.NoToneMapping
    renderer.toneMappingExposure = 1.0
    renderer.setClearColor(0x11131b, 1)
    renderer.domElement.className = "model3d-canvas"
    stage.append(renderer.domElement)

    scene = new THREE.Scene()
    const hemi = new THREE.HemisphereLight(0xffffff, 0x3b4054, 1.55)
    hemi.position.set(0, 6, 0)
    scene.add(hemi)
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.35)
    keyLight.position.set(2.8, 4.8, 4.5)
    scene.add(keyLight)
    const fillLight = new THREE.DirectionalLight(0xdce8ff, 0.75)
    fillLight.position.set(-3.2, 2.8, -3.5)
    scene.add(fillLight)
    const grid = new THREE.GridHelper(6, 12, 0x3a4058, 0x222635)
    scene.add(grid)

    camera = new THREE.PerspectiveCamera(42, 1.5, 0.02, 200)
    controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.minDistance = 0.25
    controls.maxDistance = 40

    const syncSize = () => {
      if (disposed || !renderer || !camera) return
      const w = Math.max(120, Math.round(stage.clientWidth || 320))
      const h = Math.max(120, Math.round(stage.clientHeight || height))
      renderer.setSize(w, h, false)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      outlineOverlay?.setViewport(w, h)
    }
    syncSize()
    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(syncSize)
      resizeObserver.observe(stage)
    }

    const tick = (ts) => {
      if (disposed) return
      rafId = requestAnimationFrame(tick)
      if (document.hidden) { lastFrameTs = ts; return }
      const dt = lastFrameTs ? Math.min(0.1, (ts - lastFrameTs) / 1000) : 0
      lastFrameTs = ts
      if (mixer && currentAction && playing && !scrubbing) {
        mixer.update(dt)
        if (activeClipUsesPhysics && physics) {
          modelRoot.updateMatrixWorld(true)
          physics.step(dt * speed)
        }
        syncPlaybackUi()
      }
      controls.update()
      renderer.render(scene, camera)
    }
    rafId = requestAnimationFrame(tick)
  }

  async function loadModel() {
    if (!preview?.modelPath) {
      setStatus("请先连接或选择 3D 模型文件 (.glb / .fbx)")
      setBadge("未加载")
      return
    }
    if (typeof bridge?.readBinaryPreview !== "function") {
      setStatus("当前运行环境不支持 3D 二进制预览", true)
      return
    }
    try {
      initWebGL()
    } catch (error) {
      setStatus("无法初始化 WebGL 渲染上下文：" + (error?.message || String(error)), true)
      return
    }
    try {
      const raw = await bridge.readBinaryPreview(tabId, preview.modelPath)
      if (disposed) return
      if (!raw?.bytes) {
        setStatus("找不到或无权读取 3D 模型：" + preview.modelPath, true)
        setBadge("读取失败")
        return
      }
      const parsed = await parseAssetBytes(raw)
      if (disposed) return
      modelRoot = parsed.root
      const normalized = normalizeModelTransform(modelRoot)
      modelWrapper = normalized.wrapper || modelRoot
      framing = normalized
      scene.add(modelWrapper)

      const rigSanitize = sanitizeMultiPartRig(modelRoot)
      const skelInfo = inspectSkeleton(modelRoot)
      modelBoneCount = skelInfo.bones.length
      if (modelBoneCount > 0 && skelInfo.forwardDir) {
        framing = { ...framing, forward: skelInfo.forwardDir.clone() }
      }
      if (Array.isArray(preview?.props) && preview.props.length && modelBoneCount > 0) {
        await loadAndAttachPreviewProps(modelRoot, skelInfo, preview.props, (p) => bridge.readBinaryPreview(tabId, p), parseAssetBytes, framing.height, () => disposed)
        if (disposed) return
      }
      initialRestState = captureRestPose(modelRoot)
      physics = createModel3DPhysics(modelRoot, { partRoles: rigSanitize.partRoles })
      outlineOverlay = createModel3dOutlineOverlay(modelRoot, {
        visible: showOutline,
        color: preview?.outlineColor || "#24191e",
        widthPx: Number.isFinite(Number(preview?.outlineWidth)) && Number(preview?.outlineWidth) > 0 ? Number(preview.outlineWidth) : 2.2,
      })
      outlineOverlay.setViewport(Math.max(120, Math.round(stage.clientWidth || 320)), Math.max(120, Math.round(stage.clientHeight || height)))
      if (modelBoneCount > 0) {
        skeletonHelper = new THREE.SkeletonHelper(modelRoot)
        skeletonHelper.visible = showSkeleton
        scene.add(skeletonHelper)
      }
      skelBtn.disabled = modelBoneCount === 0
      mixer = new THREE.AnimationMixer(modelRoot)
      embeddedClips.push(...(parsed.clips ?? []))
      populateAnimationOptions()
      syncWireframe()
      enhanceModelTexturesForSharpness(modelRoot, renderer)
      resetCamera()
      setStatus("")
      setBadge(modelBoneCount ? modelBoneCount + " 骨骼" : "静态网格")

      let initialVal = REST_VALUE
      const targetDefault = String(preview.defaultAnimation ?? "").trim().toLowerCase()
      if (targetDefault) {
        const extIdx = animEntries.findIndex((item) => item.name.toLowerCase() === targetDefault)
        if (extIdx >= 0) initialVal = "external:" + extIdx
        else {
          const embIdx = embeddedClips.findIndex((clip) => String(clip.name ?? "").toLowerCase() === targetDefault)
          if (embIdx >= 0) initialVal = "embedded:" + embIdx
        }
      } else if (animEntries.length > 0 && modelBoneCount > 0) {
        initialVal = "external:0"
      } else if (embeddedClips.length > 0) {
        initialVal = "embedded:0"
      }
      animSelect.value = initialVal
      await selectAnimation(initialVal)
    } catch (error) {
      if (!disposed) {
        setStatus("3D 模型解析失败：" + (error?.message || String(error)), true)
        setBadge("加载失败")
      }
    }
  }

  void loadModel()

  return {
    root: wrap,
    dispose() {
      disposed = true
      if (rafId) cancelAnimationFrame(rafId)
      resizeObserver?.disconnect()
      externalCache.clear()
      if (mixer) mixer.stopAllAction()
      for (const [obj, orig] of originalMaterials) {
        if (obj) obj.material = orig
      }
      for (const matOrArr of unlitMaterials.values()) {
        const mats = Array.isArray(matOrArr) ? matOrArr : [matOrArr]
        for (const mat of mats) mat?.dispose?.()
      }
      unlitMaterials.clear()
      originalMaterials.clear()
      outlineOverlay?.dispose()
      if (modelWrapper) disposeObject3D(modelWrapper)
      if (skeletonHelper?.geometry) skeletonHelper.geometry.dispose()
      if (skeletonHelper?.material) skeletonHelper.material.dispose()
      controls?.dispose()
      renderer?.dispose()
      renderer?.domElement?.remove()
      wrap.remove()
    },
  }
}
