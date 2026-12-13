"use strict"
import { escapeHtml } from "../../../plugin-web/icons.js"

function formatSec(sec) {
  const value = Number.isFinite(sec) && sec > 0 ? sec : 0
  return value.toFixed(2) + "s"
}

function formatEventPayload(ev) {
  const parts = []
  if (Number.isFinite(ev.int) && ev.int !== 0) parts.push("int=" + ev.int)
  if (Number.isFinite(ev.float) && ev.float !== 0) parts.push("float=" + ev.float)
  if (typeof ev.string === "string" && ev.string !== "") parts.push(ev.string)
  return parts.length ? ev.name + " (" + parts.join(", ") + ")" : ev.name
}

export function createSpriteAnimViewer(preview, context = {}) {
  const { bridge = window.blueprint, tabId = "", onExpand = null } = context
  const height = Math.min(640, Math.max(160, Number(preview?.height) || 280))
  const animations = Array.isArray(preview?.animations) ? preview.animations : []
  const title = preview?.title || "2D 序列与事件预览"

  const wrap = document.createElement("div")
  wrap.className = "node-preview-frame model3d-viewer model3d-interactive sprite-anim-viewer"

  wrap.innerHTML = ""
    + '<div class="model3d-head">'
    + '  <span class="model3d-title" title="' + escapeHtml(title) + '">' + escapeHtml(title) + "</span>"
    + '  <span class="model3d-badge" data-sa-badge>加载图集中…</span>'
    + (onExpand ? '<button type="button" class="model3d-btn" data-sa-expand title="在宽屏检视弹窗中放大浏览">放大</button>' : "")
    + "</div>"
    + '<div class="model3d-stage sprite-anim-stage" data-sa-stage style="height:' + height + 'px">'
    + '  <canvas class="model3d-canvas sprite-anim-canvas" data-sa-canvas></canvas>'
    + '  <div class="sprite-anim-event-toast" data-sa-toast hidden></div>'
    + '  <div class="model3d-overlay" data-sa-overlay>正在读取精灵图集…</div>'
    + "</div>"
    + '<div class="model3d-controls">'
    + '  <div class="model3d-row model3d-anim-row">'
    + '    <button type="button" class="model3d-btn icon" data-sa-prev title="上一个动作">◀</button>'
    + '    <select class="model3d-select" data-sa-anim aria-label="选择导出动作"></select>'
    + '    <button type="button" class="model3d-btn icon" data-sa-next title="下一个动作">▶</button>'
    + '    <span class="model3d-time" data-sa-frame>0/0</span>'
    + "  </div>"
    + '  <div class="model3d-row model3d-play-row">'
    + '    <button type="button" class="model3d-btn" data-sa-play>暂停</button>'
    + '    <div class="sprite-anim-timeline">'
    + '      <input type="range" class="model3d-scrubber" data-sa-scrub min="0" max="1" step="0.001" value="0" aria-label="时间轴进度">'
    + '      <div class="sprite-anim-markers" data-sa-markers></div>'
    + "    </div>"
    + '    <span class="model3d-time" data-sa-time>0.00s</span>'
    + '    <select class="model3d-select compact" data-sa-speed title="播放倍速" aria-label="播放倍速">'
    + '      <option value="0.25">0.25x</option>'
    + '      <option value="0.5">0.5x</option>'
    + '      <option value="1" selected>1x</option>'
    + '      <option value="1.5">1.5x</option>'
    + '      <option value="2">2x</option>'
    + "    </select>"
    + "  </div>"
    + '  <div class="model3d-row model3d-view-row">'
    + '    <button type="button" class="model3d-btn toggle" data-sa-loop aria-pressed="true" title="循环播放">循环</button>'
    + '    <button type="button" class="model3d-btn toggle" data-sa-anchor aria-pressed="true" title="显示脚底原点基准线">原点线</button>'
    + '    <div class="sprite-anim-events-bar" data-sa-events>无事件</div>'
    + "  </div>"
    + "</div>"

  const stage = wrap.querySelector("[data-sa-stage]")
  const canvas = wrap.querySelector("[data-sa-canvas]")
  const ctx2d = canvas.getContext("2d")
  const overlay = wrap.querySelector("[data-sa-overlay]")
  const badge = wrap.querySelector("[data-sa-badge]")
  const toast = wrap.querySelector("[data-sa-toast]")
  const animSelect = wrap.querySelector("[data-sa-anim]")
  const prevBtn = wrap.querySelector("[data-sa-prev]")
  const nextBtn = wrap.querySelector("[data-sa-next]")
  const playBtn = wrap.querySelector("[data-sa-play]")
  const scrubber = wrap.querySelector("[data-sa-scrub]")
  const markersEl = wrap.querySelector("[data-sa-markers]")
  const timeEl = wrap.querySelector("[data-sa-time]")
  const frameEl = wrap.querySelector("[data-sa-frame]")
  const speedSelect = wrap.querySelector("[data-sa-speed]")
  const loopBtn = wrap.querySelector("[data-sa-loop]")
  const anchorBtn = wrap.querySelector("[data-sa-anchor]")
  const eventsBar = wrap.querySelector("[data-sa-events]")
  const expandBtn = wrap.querySelector("[data-sa-expand]")

  const stopCanvas = (event) => event.stopPropagation()
  wrap.addEventListener("pointerdown", stopCanvas)
  wrap.addEventListener("mousedown", stopCanvas)
  wrap.addEventListener("dblclick", stopCanvas)
  stage.addEventListener("wheel", stopCanvas, { passive: false })

  const atlasPaths = Array.isArray(preview?.atlasPaths) && preview.atlasPaths.length
    ? preview.atlasPaths
    : (preview?.atlasPath ? [preview.atlasPath] : [])

  let disposed = false
  const pageImages = new Map()
  const pagePromises = new Map()
  const blobUrls = []
  let resizeObserver = null
  let rafId = 0
  let currentAnimIdx = 0
  let currentTime = 0
  let lastTs = 0
  let playing = true
  let looping = true
  let showAnchor = true
  let speed = 1
  let scrubbing = false
  let toastHideAt = 0

  animations.forEach((anim, idx) => {
    const opt = document.createElement("option")
    opt.value = String(idx)
    const evTag = anim.events?.length ? " (" + anim.events.length + " 事件)" : ""
    opt.textContent = anim.name + evTag
    animSelect.append(opt)
  })
  const defaultIdx = preview?.defaultAnimation
    ? animations.findIndex((a) => a.name.toLowerCase() === String(preview.defaultAnimation).toLowerCase())
    : 0
  currentAnimIdx = defaultIdx >= 0 ? defaultIdx : 0
  animSelect.value = String(currentAnimIdx)
  animSelect.disabled = animations.length <= 1
  prevBtn.disabled = animations.length <= 1
  nextBtn.disabled = animations.length <= 1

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
      eventsBar.textContent = "无动作"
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
    if (!evs.length) {
      eventsBar.textContent = "无自定义事件"
    } else {
      eventsBar.innerHTML = evs.map((ev) => (
        '<button type="button" class="sprite-anim-ev-pill" data-ev-name="' + escapeHtml(ev.name)
        + '" data-ev-time="' + escapeHtml(String(ev.time)) + '" title="跳到事件帧 ' + formatSec(ev.time) + '">⚡ '
        + escapeHtml(ev.name) + " @" + formatSec(ev.time) + "</button>"
      )).join("")
    }
    badge.textContent = anim.frames.length + " 帧 · " + Math.round(anim.fps) + "fps" + (evs.length ? " · " + evs.length + " 事件" : "")
  }

  function frameIndexAt(anim, t) {
    const frames = anim?.frames ?? []
    if (!frames.length) return 0
    const dur = Math.max(1e-4, anim.duration)
    const clamped = Math.max(0, Math.min(dur - 1e-6, t))
    let best = 0
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].time <= clamped + 1e-5) best = i
      else break
    }
    return best
  }

  function drawFrame() {
    const w = Math.max(120, Math.round(stage.clientWidth || 320))
    const h = Math.max(120, Math.round(stage.clientHeight || height))
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
    }
    ctx2d.save()
    ctx2d.scale(dpr, dpr)
    ctx2d.clearRect(0, 0, w, h)

    const anim = currentAnim()
    if (!anim || !anim.frames?.length) {
      ctx2d.restore()
      return
    }
    const idx = frameIndexAt(anim, currentTime)
    const frame = anim.frames[idx]
    const pageIdx = Number.isFinite(frame.page) ? frame.page : 0
    const pageImg = pageImages.get(pageIdx)
    if (!pageImg) {
      void ensureAnimPagesLoaded(anim)
      ctx2d.restore()
      return
    }
    const origW = frame.origW || preview.frameWidth || frame.w
    const origH = frame.origH || preview.frameHeight || frame.h
    const scale = Math.min((w - 16) / origW, (h - 16) / origH)
    const drawOrigW = origW * scale
    const drawOrigH = origH * scale
    const originLeft = (w - drawOrigW) * 0.5
    const originTop = (h - drawOrigH) * 0.5

    if (showAnchor) {
      const ax = originLeft + (preview.anchorX ?? origW * 0.5) * scale
      const ay = originTop + (origH - (preview.anchorY ?? 0)) * scale
      ctx2d.strokeStyle = "rgba(96, 165, 250, 0.35)"
      ctx2d.lineWidth = 1
      ctx2d.beginPath()
      ctx2d.moveTo(0, ay)
      ctx2d.lineTo(w, ay)
      ctx2d.moveTo(ax, 0)
      ctx2d.lineTo(ax, h)
      ctx2d.stroke()
    }

    // offsetY is measured from the bottom edge of the untrimmed frame
    const dstX = originLeft + frame.offsetX * scale
    const dstY = originTop + (origH - frame.offsetY - frame.h) * scale
    ctx2d.drawImage(pageImg, frame.x, frame.y, frame.w, frame.h, dstX, dstY, frame.w * scale, frame.h * scale)
    ctx2d.restore()

    const dur = Math.max(1e-4, anim.duration)
    if (!scrubbing) scrubber.value = String(Math.min(1, Math.max(0, currentTime / dur)))
    timeEl.textContent = formatSec(currentTime) + " / " + formatSec(dur)
    frameEl.textContent = (idx + 1) + "/" + anim.frames.length
    playBtn.textContent = playing ? "暂停" : "播放"
  }

  function checkEventsBetween(anim, prevT, nextT, wrapped) {
    const evs = anim?.events ?? []
    if (!evs.length) return
    for (const ev of evs) {
      const hit = wrapped
        ? (ev.time >= prevT || ev.time <= nextT)
        : (ev.time > prevT && ev.time <= nextT)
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
    if (anim && playing && !scrubbing) {
      const dur = Math.max(1e-4, anim.duration)
      const prevT = currentTime
      let nextT = prevT + dt * speed
      let wrapped = false
      if (nextT >= dur) {
        if (looping) {
          nextT = nextT % dur
          wrapped = true
        } else {
          nextT = dur
          playing = false
        }
      }
      currentTime = nextT
      checkEventsBetween(anim, prevT, nextT, wrapped)
    }
    drawFrame()
  }

  function selectAnim(idx) {
    if (!animations.length) return
    currentAnimIdx = ((idx % animations.length) + animations.length) % animations.length
    animSelect.value = String(currentAnimIdx)
    currentTime = 0
    toast.hidden = true
    syncAnimMeta()
    void ensureAnimPagesLoaded(currentAnim()).then(() => { if (!disposed) drawFrame() })
  }

  animSelect.addEventListener("change", () => selectAnim(Number(animSelect.value) || 0))
  prevBtn.addEventListener("click", () => selectAnim(currentAnimIdx - 1))
  nextBtn.addEventListener("click", () => selectAnim(currentAnimIdx + 1))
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
  loopBtn.addEventListener("click", () => {
    looping = !looping
    loopBtn.setAttribute("aria-pressed", String(looping))
  })
  anchorBtn.addEventListener("click", () => {
    showAnchor = !showAnchor
    anchorBtn.setAttribute("aria-pressed", String(showAnchor))
    drawFrame()
  })
  eventsBar.addEventListener("click", (event) => {
    const btn = event.target.closest?.("[data-ev-time]")
    if (!btn) return
    const anim = currentAnim()
    if (!anim) return
    currentTime = Math.min(anim.duration, Math.max(0, Number(btn.dataset.evTime) || 0))
    playing = false
    const ev = (anim.events ?? []).find((item) => item.name === btn.dataset.evName && Math.abs(item.time - currentTime) < 0.01)
    if (ev) showEventToast(ev)
    drawFrame()
  })
  expandBtn?.addEventListener("click", () => onExpand?.())

  async function loadPage(pageIdx) {
    if (pageImages.has(pageIdx)) return pageImages.get(pageIdx)
    if (pagePromises.has(pageIdx)) return pagePromises.get(pageIdx)
    const filePath = atlasPaths[pageIdx]
    if (!filePath || typeof bridge?.readBinaryPreview !== "function") {
      throw new Error("无法读取图集分页 #" + (pageIdx + 1))
    }
    const promise = (async () => {
      const raw = await bridge.readBinaryPreview(tabId, filePath)
      if (disposed) return null
      if (!raw?.bytes) throw new Error("找不到图集文件：" + filePath)
      const blob = new Blob([raw.bytes], { type: raw.mime || "image/png" })
      const url = URL.createObjectURL(blob)
      blobUrls.push(url)
      const img = new Image()
      await new Promise((resolve, reject) => {
        img.onload = resolve
        img.onerror = () => reject(new Error("图集图片解码失败"))
        img.src = url
      })
      if (disposed) return null
      pageImages.set(pageIdx, img)
      return img
    })()
    pagePromises.set(pageIdx, promise)
    try {
      return await promise
    } catch (error) {
      pagePromises.delete(pageIdx)
      throw error
    }
  }

  async function ensureAnimPagesLoaded(anim) {
    if (!anim?.frames?.length) return
    const needed = new Set(anim.frames.map((f) => (Number.isFinite(f.page) ? f.page : 0)))
    const missing = [...needed].filter((p) => !pageImages.has(p))
    if (!missing.length) return
    overlay.textContent = "正在加载图集分卷…"
    overlay.classList.remove("error")
    overlay.hidden = false
    try {
      await Promise.all(missing.map((p) => loadPage(p)))
      if (!disposed) overlay.hidden = true
    } catch (error) {
      if (!disposed) {
        overlay.textContent = "图集加载失败：" + (error?.message || String(error))
        overlay.classList.add("error")
        badge.textContent = "加载失败"
      }
    }
  }

  async function bootAtlas() {
    if (!atlasPaths.length || typeof bridge?.readBinaryPreview !== "function") {
      overlay.textContent = "无法读取精灵图集文件"
      overlay.classList.add("error")
      return
    }
    syncAnimMeta()
    await ensureAnimPagesLoaded(currentAnim())
    if (disposed || overlay.classList.contains("error")) return
    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(drawFrame)
      resizeObserver.observe(stage)
    }
    drawFrame()
    rafId = requestAnimationFrame(tick)
  }

  void bootAtlas()

  return {
    root: wrap,
    dispose() {
      disposed = true
      if (rafId) cancelAnimationFrame(rafId)
      resizeObserver?.disconnect()
      for (const url of blobUrls) URL.revokeObjectURL(url)
      blobUrls.length = 0
      pageImages.clear()
      pagePromises.clear()
      wrap.remove()
    },
  }
}
