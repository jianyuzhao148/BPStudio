"use strict"
import { escapeHtml } from "../../../plugin-web/icons.js"
import { toUint8Array, parseTextureAtlas, parseSkeletonBinary, parseSkeletonJson } from "./skeleton2d-parser.js"
import { createSkeleton2dRuntime } from "./skeleton2d-runtime.js"

const VS_SRC = `
attribute vec2 aPos;
attribute vec2 aUv;
attribute vec4 aColor;
uniform vec2 uCenter;
uniform vec2 uScale;
varying vec2 vUv;
varying vec4 vColor;
void main() {
  vec2 p = (aPos - uCenter) * uScale;
  gl_Position = vec4(p, 0.0, 1.0);
  vUv = aUv;
  vColor = aColor;
}
`

const FS_SRC = `
precision mediump float;
uniform sampler2D uTex;
varying vec2 vUv;
varying vec4 vColor;
void main() {
  gl_FragColor = texture2D(uTex, vUv) * vColor;
}
`

function formatSec(sec) {
  return (Number.isFinite(sec) && sec > 0 ? sec : 0).toFixed(2) + "s"
}

function formatEventPayload(ev) {
  const parts = []
  if (Number.isFinite(ev.int) && ev.int !== 0) parts.push("int=" + ev.int)
  if (Number.isFinite(ev.float) && ev.float !== 0) parts.push("float=" + ev.float)
  if (typeof ev.string === "string" && ev.string !== "") parts.push(ev.string)
  return parts.length ? ev.name + " (" + parts.join(", ") + ")" : ev.name
}

function compileShader(gl, type, src) {
  const sh = gl.createShader(type)
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh)
    gl.deleteShader(sh)
    throw new Error("2D WebGL 着色器编译失败：" + log)
  }
  return sh
}

function createGlBatcher(canvas) {
  const gl = canvas.getContext("webgl", { alpha: true, antialias: true, premultipliedAlpha: true })
  if (!gl) throw new Error("无法创建 2D WebGL 上下文")
  const vs = compileShader(gl, gl.VERTEX_SHADER, VS_SRC)
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FS_SRC)
  const prog = gl.createProgram()
  gl.attachShader(prog, vs)
  gl.attachShader(prog, fs)
  gl.linkProgram(prog)
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error("2D WebGL 程序链接失败：" + gl.getProgramInfoLog(prog))
  }
  gl.deleteShader(vs)
  gl.deleteShader(fs)

  const vbo = gl.createBuffer()
  const ibo = gl.createBuffer()
  const locPos = gl.getAttribLocation(prog, "aPos")
  const locUv = gl.getAttribLocation(prog, "aUv")
  const locColor = gl.getAttribLocation(prog, "aColor")
  const uCenter = gl.getUniformLocation(prog, "uCenter")
  const uScale = gl.getUniformLocation(prog, "uScale")
  const uTex = gl.getUniformLocation(prog, "uTex")
  const textures = new Map()

  function uploadTexture(pageIdx, img) {
    if (textures.has(pageIdx)) return textures.get(pageIdx)
    const tex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
    textures.set(pageIdx, tex)
    return tex
  }

  function applyBlend(blendMode, pma) {
    gl.enable(gl.BLEND)
    const srcRgb = pma ? gl.ONE : gl.SRC_ALPHA
    if (blendMode === 1) { // Additive
      gl.blendFuncSeparate(srcRgb, gl.ONE, gl.ONE, gl.ONE)
    } else if (blendMode === 2) { // Multiply
      gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    } else if (blendMode === 3) { // Screen
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    } else { // Normal
      gl.blendFuncSeparate(srcRgb, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
    }
  }

  function render(batches, centerX, centerY, scaleX, scaleY) {
    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.useProgram(prog)
    gl.uniform2f(uCenter, centerX, centerY)
    gl.uniform2f(uScale, scaleX, scaleY)
    gl.uniform1i(uTex, 0)
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo)
    gl.enableVertexAttribArray(locPos)
    gl.enableVertexAttribArray(locUv)
    gl.enableVertexAttribArray(locColor)
    gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 32, 0)
    gl.vertexAttribPointer(locUv, 2, gl.FLOAT, false, 32, 8)
    gl.vertexAttribPointer(locColor, 4, gl.FLOAT, false, 32, 16)

    for (const batch of batches) {
      const tex = textures.get(batch.pageIndex)
      if (!tex || !batch.indices.length) continue
      applyBlend(batch.blendMode, batch.pma)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, tex)
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(batch.verts), gl.STREAM_DRAW)
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(batch.indices), gl.STREAM_DRAW)
      gl.drawElements(gl.TRIANGLES, batch.indices.length, gl.UNSIGNED_SHORT, 0)
    }
  }

  function dispose() {
    for (const tex of textures.values()) gl.deleteTexture(tex)
    textures.clear()
    gl.deleteBuffer(vbo)
    gl.deleteBuffer(ibo)
    gl.deleteProgram(prog)
  }

  return { uploadTexture, hasTexture: (idx) => textures.has(idx), render, dispose }
}

export function createSkeleton2dViewer(preview, context = {}) {
  const { bridge = window.blueprint, tabId = "", onExpand = null } = context
  const height = Math.min(640, Math.max(160, Number(preview?.height) || 340))
  const title = preview?.title || "2D 骨骼动画展示"

  const wrap = document.createElement("div")
  wrap.className = "node-preview-frame model3d-viewer model3d-interactive sprite-anim-viewer skeleton2d-viewer"
  wrap.innerHTML = ""
    + '<div class="model3d-head">'
    + '  <span class="model3d-title" title="' + escapeHtml(title) + '">' + escapeHtml(title) + "</span>"
    + '  <span class="model3d-badge" data-sk-badge>加载骨骼中…</span>'
    + (onExpand ? '<button type="button" class="model3d-btn" data-sk-expand title="在宽屏检视弹窗中放大浏览">放大</button>' : "")
    + "</div>"
    + '<div class="model3d-stage sprite-anim-stage skeleton2d-stage" data-sk-stage style="height:' + height + 'px">'
    + '  <canvas class="model3d-canvas" data-sk-gl></canvas>'
    + '  <canvas class="skeleton2d-overlay-canvas" data-sk-ov></canvas>'
    + '  <div class="sprite-anim-event-toast" data-sk-toast hidden></div>'
    + '  <div class="model3d-overlay" data-sk-loading>正在解析 2D 骨骼与图集…</div>'
    + "</div>"
    + '<div class="model3d-controls">'
    + '  <div class="model3d-row model3d-anim-row">'
    + '    <button type="button" class="model3d-btn icon" data-sk-prev title="上一个动作">◀</button>'
    + '    <select class="model3d-select" data-sk-anim aria-label="选择动作"></select>'
    + '    <button type="button" class="model3d-btn icon" data-sk-next title="下一个动作">▶</button>'
    + '    <select class="model3d-select compact" data-sk-skin hidden title="切换皮肤" aria-label="切换皮肤"></select>'
    + "  </div>"
    + '  <div class="model3d-row model3d-play-row">'
    + '    <button type="button" class="model3d-btn" data-sk-play>暂停</button>'
    + '    <div class="sprite-anim-timeline">'
    + '      <input type="range" class="model3d-scrubber" data-sk-scrub min="0" max="1" step="0.001" value="0" aria-label="时间轴进度">'
    + '      <div class="sprite-anim-markers" data-sk-markers></div>'
    + "    </div>"
    + '    <span class="model3d-time" data-sk-time>0.00s</span>'
    + '    <select class="model3d-select compact" data-sk-speed title="播放倍速" aria-label="播放倍速">'
    + '      <option value="0.25">0.25x</option><option value="0.5">0.5x</option><option value="1" selected>1x</option><option value="1.5">1.5x</option><option value="2">2x</option>'
    + "    </select>"
    + "  </div>"
    + '  <div class="model3d-row model3d-view-row">'
    + '    <button type="button" class="model3d-btn toggle" data-sk-loop aria-pressed="true" title="循环播放">循环</button>'
    + '    <button type="button" class="model3d-btn toggle" data-sk-bones aria-pressed="false" title="显示骨骼层级线">骨骼</button>'
    + '    <button type="button" class="model3d-btn toggle" data-sk-anchor aria-pressed="true" title="显示世界原点基准线">原点线</button>'
    + '    <button type="button" class="model3d-btn" data-sk-reset title="重置缩放和平移">重置视角</button>'
    + '    <div class="sprite-anim-events-bar" data-sk-events>无事件</div>'
    + "  </div>"
    + "</div>"

  const stage = wrap.querySelector("[data-sk-stage]")
  const glCanvas = wrap.querySelector("[data-sk-gl]")
  const ovCanvas = wrap.querySelector("[data-sk-ov]")
  const ovCtx = ovCanvas.getContext("2d")
  const loading = wrap.querySelector("[data-sk-loading]")
  const badge = wrap.querySelector("[data-sk-badge]")
  const toast = wrap.querySelector("[data-sk-toast]")
  const animSelect = wrap.querySelector("[data-sk-anim]")
  const prevBtn = wrap.querySelector("[data-sk-prev]")
  const nextBtn = wrap.querySelector("[data-sk-next]")
  const skinSelect = wrap.querySelector("[data-sk-skin]")
  const playBtn = wrap.querySelector("[data-sk-play]")
  const scrubber = wrap.querySelector("[data-sk-scrub]")
  const markersEl = wrap.querySelector("[data-sk-markers]")
  const timeEl = wrap.querySelector("[data-sk-time]")
  const speedSelect = wrap.querySelector("[data-sk-speed]")
  const loopBtn = wrap.querySelector("[data-sk-loop]")
  const bonesBtn = wrap.querySelector("[data-sk-bones]")
  const anchorBtn = wrap.querySelector("[data-sk-anchor]")
  const resetBtn = wrap.querySelector("[data-sk-reset]")
  const eventsBar = wrap.querySelector("[data-sk-events]")
  const expandBtn = wrap.querySelector("[data-sk-expand]")

  const stopCanvas = (e) => e.stopPropagation()
  wrap.addEventListener("pointerdown", stopCanvas)
  wrap.addEventListener("mousedown", stopCanvas)
  wrap.addEventListener("dblclick", stopCanvas)

  let disposed = false
  let batcher = null
  let runtime = null
  let resizeObserver = null
  let rafId = 0
  let animations = []
  let currentAnimIdx = 0
  let currentSkin = ""
  let currentTime = 0
  let lastTs = 0
  let playing = true
  let looping = true
  let showBones = false
  let showAnchor = true
  let speed = 1
  let scrubbing = false
  let toastHideAt = 0
  let baseBounds = { minX: -200, minY: 0, maxX: 200, maxY: 400 }
  let zoom = 1
  let panX = 0
  let panY = 0
  let dragging = false
  let dragX = 0
  let dragY = 0
  const blobUrls = []
  const loadedPages = new Set()
  const pagePromises = new Map()
  const atlasPaths = Array.isArray(preview?.atlasPaths) && preview.atlasPaths.length
    ? preview.atlasPaths
    : (preview?.atlasPath ? [preview.atlasPath] : [])

  function currentAnim() {
    return animations[currentAnimIdx] ?? null
  }

  function showEventToast(ev) {
    toast.textContent = "⚡ " + formatEventPayload(ev)
    toast.hidden = false
    toastHideAt = performance.now() + 950
    for (const pill of eventsBar.querySelectorAll("[data-ev-name]")) {
      pill.classList.toggle("active", pill.dataset.evName === ev.name && Math.abs(Number(pill.dataset.evTime) - ev.time) < 0.01)
    }
  }

  function syncAnimMeta() {
    const anim = currentAnim()
    markersEl.innerHTML = ""
    if (!anim) {
      eventsBar.textContent = "静置姿态"
      return
    }
    const dur = Math.max(1e-4, anim.duration)
    const evs = anim.events ?? []
    for (const ev of evs) {
      const pct = Math.min(100, Math.max(0, (ev.time / dur) * 100))
      const dot = document.createElement("span")
      dot.className = "sprite-anim-marker"
      dot.style.left = pct.toFixed(2) + "%"
      dot.title = formatSec(ev.time) + " · " + formatEventPayload(ev)
      markersEl.append(dot)
    }
    eventsBar.innerHTML = evs.length
      ? evs.map((ev) => '<button type="button" class="sprite-anim-ev-pill" data-ev-name="' + escapeHtml(ev.name) + '" data-ev-time="' + escapeHtml(String(ev.time)) + '" title="跳到事件帧 ' + formatSec(ev.time) + '">⚡ ' + escapeHtml(ev.name) + " @" + formatSec(ev.time) + "</button>").join("")
      : "无自定义事件"
  }

  function loadPage(pageIdx) {
    if (loadedPages.has(pageIdx)) return Promise.resolve()
    if (pagePromises.has(pageIdx)) return pagePromises.get(pageIdx)
    const filePath = atlasPaths[pageIdx]
    if (!filePath || typeof bridge?.readBinaryPreview !== "function") return Promise.resolve()
    const p = (async () => {
      const raw = await bridge.readBinaryPreview(tabId, filePath)
      if (disposed || !raw?.bytes) return
      const url = URL.createObjectURL(new Blob([raw.bytes], { type: raw.mime || "image/png" }))
      blobUrls.push(url)
      const img = new Image()
      await new Promise((resolve, reject) => {
        img.onload = resolve
        img.onerror = () => reject(new Error("贴图解码失败：" + filePath))
        img.src = url
      })
      if (disposed || !batcher || !runtime) return
      const pageMeta = runtime.atlas.pages[pageIdx]
      if (pageMeta) {
        if (!pageMeta.width) pageMeta.width = img.naturalWidth
        if (!pageMeta.height) pageMeta.height = img.naturalHeight
      }
      batcher.uploadTexture(pageIdx, img)
      loadedPages.add(pageIdx)
    })()
    pagePromises.set(pageIdx, p)
    return p
  }

  function drawFrame() {
    if (!runtime || !batcher) return
    const w = Math.max(120, Math.round(stage.clientWidth || 320))
    const h = Math.max(120, Math.round(stage.clientHeight || height))
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr)
    if (glCanvas.width !== pw || glCanvas.height !== ph) {
      glCanvas.width = pw; glCanvas.height = ph
      ovCanvas.width = pw; ovCanvas.height = ph
    }

    const anim = currentAnim()
    const pose = runtime.evaluate(anim?.name || "", currentTime, currentSkin)
    for (const b of pose.batches) {
      if (!batcher.hasTexture(b.pageIndex)) void loadPage(b.pageIndex)
    }

    const bw = Math.max(40, baseBounds.maxX - baseBounds.minX)
    const bh = Math.max(40, baseBounds.maxY - baseBounds.minY)
    const fitPxPerWorld = Math.min((w * 0.84) / bw, (h * 0.84) / bh) * zoom
    const centerX = (baseBounds.minX + baseBounds.maxX) * 0.5 - panX / Math.max(1e-4, fitPxPerWorld)
    const centerY = (baseBounds.minY + baseBounds.maxY) * 0.5 + panY / Math.max(1e-4, fitPxPerWorld)
    const ndcScaleX = (2 * fitPxPerWorld) / w
    const ndcScaleY = (2 * fitPxPerWorld) / h

    batcher.render(pose.batches, centerX, centerY, ndcScaleX, ndcScaleY)

    ovCtx.save()
    ovCtx.scale(dpr, dpr)
    ovCtx.clearRect(0, 0, w, h)
    const toScreenX = (wx) => w * 0.5 + (wx - centerX) * fitPxPerWorld
    const toScreenY = (wy) => h * 0.5 - (wy - centerY) * fitPxPerWorld

    if (showAnchor) {
      const ox = toScreenX(0), oy = toScreenY(0)
      ovCtx.strokeStyle = "rgba(96, 165, 250, 0.38)"
      ovCtx.lineWidth = 1
      ovCtx.beginPath()
      ovCtx.moveTo(0, oy); ovCtx.lineTo(w, oy)
      ovCtx.moveTo(ox, 0); ovCtx.lineTo(ox, h)
      ovCtx.stroke()
    }
    if (showBones && pose.boneLines.length) {
      ovCtx.lineWidth = 1.5
      for (const bl of pose.boneLines) {
        const sx0 = toScreenX(bl.x0), sy0 = toScreenY(bl.y0)
        if (bl.hasParent) {
          ovCtx.strokeStyle = "rgba(117, 199, 181, 0.45)"
          ovCtx.beginPath()
          ovCtx.moveTo(toScreenX(bl.px), toScreenY(bl.py))
          ovCtx.lineTo(sx0, sy0)
          ovCtx.stroke()
        }
        const sx1 = toScreenX(bl.x1), sy1 = toScreenY(bl.y1)
        if (Math.hypot(sx1 - sx0, sy1 - sy0) > 2) {
          ovCtx.strokeStyle = "rgba(125, 211, 252, 0.9)"
          ovCtx.beginPath()
          ovCtx.moveTo(sx0, sy0); ovCtx.lineTo(sx1, sy1)
          ovCtx.stroke()
        }
        ovCtx.fillStyle = "#5eead4"
        ovCtx.beginPath()
        ovCtx.arc(sx0, sy0, 2.5, 0, Math.PI * 2)
        ovCtx.fill()
      }
    }
    ovCtx.restore()

    const dur = Math.max(1e-4, anim?.duration || 0)
    if (!scrubbing) scrubber.value = anim && dur > 1e-3 ? String(Math.min(1, Math.max(0, currentTime / dur))) : "0"
    timeEl.textContent = formatSec(currentTime) + " / " + formatSec(anim?.duration || 0)
    playBtn.textContent = playing ? "暂停" : "播放"
  }

  function checkEvents(anim, prevT, nextT, wrapped) {
    for (const ev of anim?.events ?? []) {
      const hit = wrapped ? (ev.time >= prevT || ev.time <= nextT) : (ev.time > prevT && ev.time <= nextT)
      if (hit) showEventToast(ev)
    }
  }

  function tick(ts) {
    if (disposed) return
    rafId = requestAnimationFrame(tick)
    if (toastHideAt && ts > toastHideAt) {
      toast.hidden = true
      toastHideAt = 0
      for (const pill of eventsBar.querySelectorAll(".sprite-anim-ev-pill.active")) pill.classList.remove("active")
    }
    if (document.hidden) { lastTs = ts; return }
    const dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0
    lastTs = ts
    const anim = currentAnim()
    if (anim && anim.duration > 1e-4 && playing && !scrubbing) {
      const prevT = currentTime
      let nextT = prevT + dt * speed
      let wrapped = false
      if (nextT >= anim.duration) {
        if (looping) { nextT = nextT % anim.duration; wrapped = true }
        else { nextT = anim.duration; playing = false }
      }
      currentTime = nextT
      checkEvents(anim, prevT, nextT, wrapped)
    }
    drawFrame()
  }

  function computeAutoBounds() {
    if (!runtime) return
    const sk = runtime.skeleton
    const anim = currentAnim()
    const samples = anim && anim.duration > 0.05 ? [0, anim.duration * 0.25, anim.duration * 0.5, anim.duration * 0.75] : [0]
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const t of samples) {
      const p = runtime.evaluate(anim?.name || "", t, currentSkin)
      if (p.bounds) {
        minX = Math.min(minX, p.bounds.minX); minY = Math.min(minY, p.bounds.minY)
        maxX = Math.max(maxX, p.bounds.maxX); maxY = Math.max(maxY, p.bounds.maxY)
      }
    }
    if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
      baseBounds = { minX, minY, maxX, maxY }
    } else if (sk.width > 0 && sk.height > 0) {
      baseBounds = { minX: sk.x, minY: sk.y, maxX: sk.x + sk.width, maxY: sk.y + sk.height }
    }
  }

  function selectAnim(idx) {
    if (!animations.length) return
    currentAnimIdx = ((idx % animations.length) + animations.length) % animations.length
    animSelect.value = String(currentAnimIdx)
    currentTime = 0
    toast.hidden = true
    syncAnimMeta()
    drawFrame()
  }

  animSelect.addEventListener("change", () => selectAnim(Number(animSelect.value) || 0))
  prevBtn.addEventListener("click", () => selectAnim(currentAnimIdx - 1))
  nextBtn.addEventListener("click", () => selectAnim(currentAnimIdx + 1))
  skinSelect.addEventListener("change", () => { currentSkin = skinSelect.value; computeAutoBounds(); drawFrame() })
  playBtn.addEventListener("click", () => {
    const anim = currentAnim()
    playing = !playing
    if (playing && anim && !looping && currentTime >= anim.duration) currentTime = 0
    drawFrame()
  })
  scrubber.addEventListener("pointerdown", () => { scrubbing = true })
  scrubber.addEventListener("input", () => {
    const anim = currentAnim()
    if (!anim) return
    currentTime = Number(scrubber.value) * Math.max(1e-4, anim.duration)
    drawFrame()
  })
  const endScrub = () => { scrubbing = false }
  scrubber.addEventListener("pointerup", endScrub)
  scrubber.addEventListener("change", endScrub)
  speedSelect.addEventListener("change", () => { speed = Number(speedSelect.value) || 1 })
  loopBtn.addEventListener("click", () => { looping = !looping; loopBtn.setAttribute("aria-pressed", String(looping)) })
  bonesBtn.addEventListener("click", () => { showBones = !showBones; bonesBtn.setAttribute("aria-pressed", String(showBones)); drawFrame() })
  anchorBtn.addEventListener("click", () => { showAnchor = !showAnchor; anchorBtn.setAttribute("aria-pressed", String(showAnchor)); drawFrame() })
  resetBtn.addEventListener("click", () => { zoom = 1; panX = 0; panY = 0; computeAutoBounds(); drawFrame() })
  eventsBar.addEventListener("click", (e) => {
    const btn = e.target.closest?.("[data-ev-time]")
    if (!btn) return
    const anim = currentAnim()
    if (!anim) return
    currentTime = Math.min(anim.duration, Math.max(0, Number(btn.dataset.evTime) || 0))
    playing = false
    const ev = (anim.events ?? []).find((item) => item.name === btn.dataset.evName && Math.abs(item.time - currentTime) < 0.01)
    if (ev) showEventToast(ev)
    drawFrame()
  })
  stage.addEventListener("wheel", (e) => {
    e.preventDefault(); e.stopPropagation()
    zoom = Math.min(8, Math.max(0.2, zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12)))
    drawFrame()
  }, { passive: false })
  stage.addEventListener("pointerdown", (e) => {
    dragging = true; dragX = e.clientX; dragY = e.clientY
    stage.setPointerCapture?.(e.pointerId)
  })
  stage.addEventListener("pointermove", (e) => {
    if (!dragging) return
    panX += e.clientX - dragX; panY += e.clientY - dragY
    dragX = e.clientX; dragY = e.clientY
    drawFrame()
  })
  const stopDrag = () => { dragging = false }
  stage.addEventListener("pointerup", stopDrag)
  stage.addEventListener("pointercancel", stopDrag)
  expandBtn?.addEventListener("click", () => onExpand?.())

  async function boot() {
    if (!preview?.skeletonPath || !preview?.atlasTextPath || typeof bridge?.readBinaryPreview !== "function") {
      loading.textContent = "缺少 2D 骨骼或图集路径"
      loading.classList.add("error")
      return
    }
    try {
      const [skelRaw, atlasRaw] = await Promise.all([
        bridge.readBinaryPreview(tabId, preview.skeletonPath),
        bridge.readBinaryPreview(tabId, preview.atlasTextPath),
      ])
      if (disposed) return
      if (!skelRaw?.bytes) throw new Error("无法读取骨骼文件：" + preview.skeletonPath)
      if (!atlasRaw?.bytes) throw new Error("无法读取图集描述文件：" + preview.atlasTextPath)

      const decoder = new TextDecoder("utf-8")
      const atlasBytes = toUint8Array(atlasRaw.bytes)
      const skelBytes = toUint8Array(skelRaw.bytes)
      const atlas = parseTextureAtlas(decoder.decode(atlasBytes))
      const isJson = /\.json$/i.test(preview.skeletonPath) || (skelBytes[0] === 0x7b)
      const skeleton = isJson
        ? parseSkeletonJson(JSON.parse(decoder.decode(skelBytes).replace(/^\uFEFF/, "")))
        : parseSkeletonBinary(skelBytes)

      batcher = createGlBatcher(glCanvas)
      runtime = createSkeleton2dRuntime(skeleton, atlas)
      animations = skeleton.animations

      animations.forEach((anim, idx) => {
        const opt = document.createElement("option")
        opt.value = String(idx)
        opt.textContent = anim.name + (anim.events?.length ? " (" + anim.events.length + " 事件)" : "")
        animSelect.append(opt)
      })
      const defIdx = preview.defaultAnimation
        ? animations.findIndex((a) => a.name.toLowerCase() === String(preview.defaultAnimation).toLowerCase())
        : 0
      currentAnimIdx = defIdx >= 0 ? defIdx : 0
      animSelect.value = String(currentAnimIdx)
      animSelect.disabled = animations.length <= 1
      prevBtn.disabled = animations.length <= 1
      nextBtn.disabled = animations.length <= 1

      if (skeleton.skins.length > 1) {
        skinSelect.hidden = false
        for (const s of skeleton.skins) {
          const opt = document.createElement("option")
          opt.value = s.name
          opt.textContent = "皮肤: " + s.name
          skinSelect.append(opt)
        }
        const defSkin = preview.defaultSkin && skeleton.skins.some((s) => s.name === preview.defaultSkin)
          ? preview.defaultSkin
          : (skeleton.skins.find((s) => s.name !== "default")?.name || skeleton.skins[0].name)
        currentSkin = defSkin
        skinSelect.value = defSkin
      } else {
        currentSkin = skeleton.skins[0]?.name || "default"
      }

      // Preload first atlas page so first frame appears immediately
      if (atlasPaths.length) await loadPage(0)
      if (disposed) return

      computeAutoBounds()
      syncAnimMeta()
      badge.textContent = "v" + skeleton.version + " · " + skeleton.bones.length + " 骨 · " + animations.length + " 动作"
      loading.hidden = true
      if (typeof ResizeObserver === "function") {
        resizeObserver = new ResizeObserver(drawFrame)
        resizeObserver.observe(stage)
      }
      drawFrame()
      rafId = requestAnimationFrame(tick)
    } catch (error) {
      if (!disposed) {
        loading.textContent = "2D 骨骼加载失败：" + (error?.message || String(error))
        loading.classList.add("error")
        badge.textContent = "加载失败"
      }
    }
  }

  void boot()

  return {
    root: wrap,
    dispose() {
      disposed = true
      if (rafId) cancelAnimationFrame(rafId)
      resizeObserver?.disconnect()
      batcher?.dispose?.()
      for (const url of blobUrls) URL.revokeObjectURL(url)
      blobUrls.length = 0
      wrap.remove()
    },
  }
}
