"use strict"
const { applySocketsAndVfxToSpineDoc } = require("./spine-vfx.cjs")

const ANIM_EXT_RE = /\.(?:fbx|glb|gltf|bvh)$/i

function cleanPath(value) {
  if (typeof value === "string") return value.trim()
  if (value && typeof value === "object" && typeof value.path === "string") return value.path.trim()
  return ""
}

function fileBase(filepath) {
  return String(filepath ?? "").split(/[\\/]/).pop() || ""
}

function fileStem(filepath) {
  const base = fileBase(filepath)
  return base.replace(/\.[^.]+$/, "") || base
}

function joinPosix(dir, filename) {
  const cleanDir = String(dir ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
  const cleanFile = String(filename ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
  if (!cleanDir || cleanDir === ".") return cleanFile
  return cleanDir + "/" + cleanFile
}

function sanitizeSkeletonName(raw, fallback = "character") {
  const text = String(raw ?? "")
    .trim()
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\.+/g, "_")
    .replace(/^_+|_+$/g, "")
  return text || fallback
}

function sanitizeAnimName(raw, fallback = "anim") {
  const text = String(raw ?? "")
    .trim()
    .replace(/[\r\n\t\0]/g, "")
    .replace(/\\+/g, "/")
    .replace(/^\/+|\/+$/g, "")
  return text || fallback
}

function sanitizeRegionPrefix(raw, index) {
  const ascii = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
  return (ascii ? ascii.slice(0, 28) : "anim_" + index) + "_" + index
}

function normalizeMatchKey(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "")
}

function fnvHashToken(text) {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  const str = String(text ?? "")
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c + i
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return (h1 >>> 0).toString(36).padStart(7, "0") + (h2 >>> 0).toString(36).padStart(7, "0")
}

function normalizeAvailableFiles(items, excludePath = "") {
  const normalizedExclude = String(excludePath ?? "").replace(/\\/g, "/").toLowerCase()
  const seen = new Set()
  const out = []
  for (const raw of Array.isArray(items) ? items : []) {
    const filePath = cleanPath(raw)
    if (!filePath || !ANIM_EXT_RE.test(filePath)) continue
    const key = filePath.replace(/\\/g, "/").toLowerCase()
    if (key === normalizedExclude || seen.has(key)) continue
    seen.add(key)
    const name = (raw && typeof raw === "object" && typeof raw.name === "string" && raw.name.trim())
      ? raw.name.trim()
      : fileStem(filePath)
    out.push({ name, path: filePath, base: fileBase(filePath), stem: fileStem(filePath) })
  }
  out.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
  return out
}

function parseAnimationConfig(input) {
  if (input == null || input === "") return { events: {}, animations: [] }
  let parsed = input
  if (typeof input === "string") {
    const trimmed = input.trim()
    if (!trimmed) return { events: {}, animations: [] }
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      throw new Error("Spine 动作与事件配置 JSON 解析失败：" + (error?.message || String(error)))
    }
  }
  if (Array.isArray(parsed)) {
    return { events: {}, animations: parsed }
  }
  if (parsed && typeof parsed === "object") {
    const events = parsed.events && typeof parsed.events === "object" && !Array.isArray(parsed.events)
      ? parsed.events
      : {}
    const animations = Array.isArray(parsed.animations) ? parsed.animations : []
    return { events, animations }
  }
  throw new Error("Spine 动作与事件配置必须是 JSON 对象（含 events / animations）或动作数组")
}

function matchAnimationFile(source, availableFiles) {
  const query = String(source ?? "").trim()
  if (!query) return null
  const qNorm = query.replace(/\\/g, "/").toLowerCase()
  const qBase = fileBase(query).toLowerCase()
  const qStem = fileStem(query).toLowerCase()
  const qLoose = normalizeMatchKey(query)

  return (
    availableFiles.find((f) => f.path.replace(/\\/g, "/").toLowerCase() === qNorm)
    || availableFiles.find((f) => f.base.toLowerCase() === qBase)
    || availableFiles.find((f) => f.stem.toLowerCase() === qStem || f.name.toLowerCase() === qStem)
    || (qLoose ? availableFiles.find((f) => normalizeMatchKey(f.stem) === qLoose || normalizeMatchKey(f.name) === qLoose) : null)
    || null
  )
}

function sanitizeEventDefinition(raw) {
  const src = raw && typeof raw === "object" ? raw : {}
  const def = {}
  if (Number.isFinite(Number(src.int)) && src.int !== "" && src.int !== null && src.int !== undefined) {
    def.int = Math.trunc(Number(src.int))
  }
  if (Number.isFinite(Number(src.float)) && src.float !== "" && src.float !== null && src.float !== undefined) {
    def.float = Number(src.float)
  }
  if (typeof src.string === "string") {
    def.string = src.string
  }
  if (typeof src.audio === "string" && src.audio.trim()) {
    def.audio = src.audio.trim()
  }
  if (Number.isFinite(Number(src.volume)) && src.volume !== "" && src.volume !== null && src.volume !== undefined) {
    def.volume = Number(src.volume)
  }
  if (Number.isFinite(Number(src.balance)) && src.balance !== "" && src.balance !== null && src.balance !== undefined) {
    def.balance = Number(src.balance)
  }
  return def
}

function normalizeAnimationPlan(availableFiles, rawConfig, options = {}) {
  const defaultFps = Math.min(60, Math.max(1, Number(options.fps) || 16))
  const defaultMaxFrames = Math.min(360, Math.max(2, Math.round(Number(options.maxFrames) || 120)))
  const includeUnmapped = options.includeUnmapped === true
  const cfg = parseAnimationConfig(rawConfig)

  const globalEvents = {}
  for (const [rawName, def] of Object.entries(cfg.events)) {
    const name = sanitizeAnimName(rawName, "")
    if (!name) continue
    globalEvents[name] = sanitizeEventDefinition(def)
  }

  const usedSpineNames = new Set()
  function allocSpineName(raw, fallback) {
    const base = sanitizeAnimName(raw, fallback)
    let candidate = base
    let suffix = 2
    while (usedSpineNames.has(candidate)) {
      candidate = base + "_" + suffix
      suffix += 1
    }
    usedSpineNames.add(candidate)
    return candidate
  }

  const planned = []
  const usedFilePaths = new Set()
  const warnings = []

  const entries = cfg.animations
  if (entries.length > 0) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (!entry || typeof entry !== "object") continue
      const source = typeof entry.source === "string" ? entry.source.trim() : ""
      let matched = null
      let directPath = ""
      let embeddedClipName = ""
      if (source) {
        matched = matchAnimationFile(source, availableFiles)
        if (matched) {
          usedFilePaths.add(matched.path.replace(/\\/g, "/").toLowerCase())
        } else if (ANIM_EXT_RE.test(source)) {
          directPath = source
        } else if (/^(?:embedded|default|pose|static)$/i.test(source)) {
          embeddedClipName = ""
        } else if (availableFiles.length === 0) {
          embeddedClipName = source
        } else {
          warnings.push("未在动作目录中找到匹配的源动作「" + source + "」，已跳过")
          continue
        }
      }

      const fallbackName = matched ? matched.stem.toLowerCase() : (source ? fileStem(source).toLowerCase() : "idle")
      const spineName = allocSpineName(entry.spineName || entry.name || fallbackName, "anim_" + (planned.length + 1))
      const clipId = sanitizeRegionPrefix(spineName, planned.length)
      planned.push({
        id: clipId,
        spineName,
        source: matched ? matched.stem : (source || "embedded"),
        path: matched ? matched.path : directPath,
        embeddedClipName,
        fps: Math.min(60, Math.max(1, Number(entry.fps) || defaultFps)),
        maxFrames: Math.min(360, Math.max(2, Math.round(Number(entry.maxFrames) || defaultMaxFrames))),
        startTime: Number.isFinite(Number(entry.startTime)) ? Math.max(0, Number(entry.startTime)) : 0,
        endTime: entry.endTime !== null && entry.endTime !== undefined && entry.endTime !== "" && Number.isFinite(Number(entry.endTime))
          ? Math.max(0, Number(entry.endTime))
          : null,
        retargetMode: typeof entry.retargetMode === "string" && entry.retargetMode.trim() ? entry.retargetMode.trim() : "auto",
        rawEvents: Array.isArray(entry.events) ? entry.events : [],
      })
    }
  }

  if (entries.length === 0 || includeUnmapped) {
    for (const file of availableFiles) {
      const key = file.path.replace(/\\/g, "/").toLowerCase()
      if (usedFilePaths.has(key)) continue
      usedFilePaths.add(key)
      const spineName = allocSpineName(file.stem.toLowerCase(), "anim_" + (planned.length + 1))
      const clipId = sanitizeRegionPrefix(spineName, planned.length)
      planned.push({
        id: clipId,
        spineName,
        source: file.stem,
        path: file.path,
        embeddedClipName: "",
        fps: defaultFps,
        maxFrames: defaultMaxFrames,
        startTime: 0,
        endTime: null,
        retargetMode: "auto",
        rawEvents: [],
      })
    }
  }

  if (planned.length === 0) {
    const spineName = allocSpineName("idle", "idle")
    planned.push({
      id: sanitizeRegionPrefix(spineName, 0),
      spineName,
      source: "embedded",
      path: "",
      embeddedClipName: "",
      fps: defaultFps,
      maxFrames: defaultMaxFrames,
      startTime: 0,
      endTime: null,
      retargetMode: "auto",
      rawEvents: [],
    })
  }

  return { planned, globalEvents, warnings }
}

function resolveEventTime(ev, duration, fps, frameCount) {
  const dur = Math.max(0, Number(duration) || 0)
  let t = 0
  if (ev.time !== undefined && ev.time !== null && ev.time !== "" && Number.isFinite(Number(ev.time))) {
    t = Number(ev.time)
  } else if (ev.frame !== undefined && ev.frame !== null && ev.frame !== "" && Number.isFinite(Number(ev.frame))) {
    const f = Math.max(0, Number(ev.frame))
    t = frameCount > 0 && dur > 0 ? (f / frameCount) * dur : f / Math.max(1, Number(fps) || 16)
  } else if (ev.progress !== undefined && ev.progress !== null && ev.progress !== "" && Number.isFinite(Number(ev.progress))) {
    const p = Math.min(1, Math.max(0, Number(ev.progress)))
    t = p * dur
  }
  const clamped = Math.min(dur, Math.max(0, t))
  return Number(clamped.toFixed(4))
}

function buildSpine41Atlas(textureFilenames, captureResult) {
  const filenames = Array.isArray(textureFilenames) ? textureFilenames : [textureFilenames]
  const rawPages = Array.isArray(captureResult.pages) && captureResult.pages.length
    ? captureResult.pages
    : [{ index: 0, width: captureResult.atlasWidth, height: captureResult.atlasHeight }]

  const pageRegions = rawPages.map(() => [])
  const seenRegions = new Set()
  for (const clip of captureResult.clips ?? []) {
    for (const frame of clip.frames ?? []) {
      if (!frame?.name || seenRegions.has(frame.name)) continue
      seenRegions.add(frame.name)
      const pIdx = Math.min(rawPages.length - 1, Math.max(0, Math.round(frame.page || 0)))
      pageRegions[pIdx].push(frame)
    }
  }
  for (const vfxReg of captureResult.vfxRegions ?? []) {
    if (!vfxReg?.name || seenRegions.has(vfxReg.name)) continue
    seenRegions.add(vfxReg.name)
    const pIdx = Math.min(rawPages.length - 1, Math.max(0, Math.round(vfxReg.page || 0)))
    pageRegions[pIdx].push(vfxReg)
  }

  const blocks = []
  for (let i = 0; i < rawPages.length; i++) {
    const page = rawPages[i]
    const fn = fileBase(filenames[i] || filenames[0] || "atlas.png")
    const lines = [
      fn,
      "size: " + Math.round(page.width) + "," + Math.round(page.height),
      "filter: Linear,Linear",
      "pma: false",
    ]
    for (const frame of pageRegions[i]) {
      lines.push(frame.name)
      lines.push("  bounds: " + Math.round(frame.x) + "," + Math.round(frame.y) + "," + Math.round(frame.w) + "," + Math.round(frame.h))
      lines.push("  offsets: " + Math.round(frame.offsetX) + "," + Math.round(frame.offsetY) + "," + Math.round(frame.origW) + "," + Math.round(frame.origH))
    }
    blocks.push(lines.join("\n"))
  }
  return blocks.join("\n\n") + "\n"
}

function buildSpine41Json({
  skeletonName = "character",
  spineVersion = "4.1.24",
  defaultFps = 16,
  captureResult,
  plannedAnimations = [],
  globalEvents = {},
  vfxLayers = [],
  exportSockets = true,
  heroScale = 1,
}) {
  const frameW = Math.round(captureResult.frameWidth || 384)
  const frameH = Math.round(captureResult.frameHeight || 384)
  const anchorX = Number.isFinite(captureResult.anchorX) ? Number(captureResult.anchorX.toFixed(2)) : frameW * 0.5
  const anchorY = Number.isFinite(captureResult.anchorY) ? Number(captureResult.anchorY.toFixed(2)) : 0
  const attX = Number((frameW * 0.5 - anchorX).toFixed(2))
  const attY = Number((frameH * 0.5 - anchorY).toFixed(2))

  const planById = new Map(plannedAnimations.map((p) => [p.id, p]))
  const attachments = {}
  const eventsMap = {}
  for (const [name, def] of Object.entries(globalEvents || {})) {
    eventsMap[name] = { ...def }
  }

  let firstAttachment = null
  const animations = {}
  const previewAnimations = []

  for (const clip of captureResult.clips ?? []) {
    const plan = planById.get(clip.id)
    const spineName = plan?.spineName || sanitizeAnimName(clip.name || clip.id, clip.id)
    const frames = Array.isArray(clip.frames) ? clip.frames : []
    const duration = Number(Math.max(1e-3, Number(clip.duration) || 0.5).toFixed(4))
    const fps = Number(clip.fps || plan?.fps || 16)

    const attachmentKeys = []
    for (const frame of frames) {
      if (!frame?.name) continue
      if (!firstAttachment) firstAttachment = frame.name
      if (!attachments[frame.name]) {
        attachments[frame.name] = {
          x: attX,
          y: attY,
          width: Math.round(frame.origW || frameW),
          height: Math.round(frame.origH || frameH),
        }
      }
      attachmentKeys.push({
        time: Number(Math.max(0, Number(frame.time) || 0).toFixed(4)),
        name: frame.name,
      })
    }

    // Hold final frame until full clip duration so Spine loop timing matches exact animation length
    if (attachmentKeys.length > 0) {
      const last = attachmentKeys[attachmentKeys.length - 1]
      if (duration > last.time + 1e-4) {
        attachmentKeys.push({ time: duration, name: last.name })
      }
    }

    const animEvents = []
    const previewEvents = []
    for (const rawEv of plan?.rawEvents ?? []) {
      if (!rawEv || typeof rawEv !== "object") continue
      const evName = sanitizeAnimName(rawEv.name, "")
      if (!evName) continue
      if (!eventsMap[evName]) eventsMap[evName] = {}
      const time = resolveEventTime(rawEv, duration, fps, frames.length)
      const keyframe = { time, name: evName }
      const previewEv = { time, name: evName }

      const baseDef = eventsMap[evName]
      if (rawEv.int !== undefined && rawEv.int !== null && rawEv.int !== "" && Number.isFinite(Number(rawEv.int))) {
        keyframe.int = Math.trunc(Number(rawEv.int))
        previewEv.int = keyframe.int
      } else if (baseDef.int !== undefined) {
        previewEv.int = baseDef.int
      }
      if (rawEv.float !== undefined && rawEv.float !== null && rawEv.float !== "" && Number.isFinite(Number(rawEv.float))) {
        keyframe.float = Number(rawEv.float)
        previewEv.float = keyframe.float
      } else if (baseDef.float !== undefined) {
        previewEv.float = baseDef.float
      }
      if (typeof rawEv.string === "string") {
        keyframe.string = rawEv.string
        previewEv.string = rawEv.string
      } else if (typeof baseDef.string === "string" && baseDef.string !== "") {
        previewEv.string = baseDef.string
      }
      if (rawEv.volume !== undefined && Number.isFinite(Number(rawEv.volume))) {
        keyframe.volume = Number(rawEv.volume)
      }
      if (rawEv.balance !== undefined && Number.isFinite(Number(rawEv.balance))) {
        keyframe.balance = Number(rawEv.balance)
      }

      animEvents.push(keyframe)
      previewEvents.push(previewEv)
    }
    animEvents.sort((a, b) => a.time - b.time)
    previewEvents.sort((a, b) => a.time - b.time)

    const animBody = {
      slots: {
        character: {
          attachment: attachmentKeys,
        },
      },
    }
    if (animEvents.length > 0) animBody.events = animEvents
    animations[spineName] = animBody

    previewAnimations.push({
      name: spineName,
      fps,
      duration,
      frames: frames.map((f) => ({
        name: f.name,
        time: Number(Math.max(0, Number(f.time) || 0).toFixed(4)),
        page: Math.max(0, Math.round(f.page || 0)),
        x: Math.round(f.x),
        y: Math.round(f.y),
        w: Math.round(f.w),
        h: Math.round(f.h),
        offsetX: Math.round(f.offsetX),
        offsetY: Math.round(f.offsetY),
        origW: Math.round(f.origW || frameW),
        origH: Math.round(f.origH || frameH),
      })),
      events: previewEvents,
    })
  }

  const skeletonFps = Math.min(60, Math.max(1, Math.round(Number(defaultFps) || previewAnimations[0]?.fps || 16)))
  const spineDoc = {
    skeleton: {
      hash: fnvHashToken(skeletonName + "|" + Object.keys(attachments).join(",") + "|" + Object.keys(animations).join(",")),
      spine: String(spineVersion || "4.1.24"),
      x: Number((-anchorX).toFixed(2)),
      y: Number((-anchorY).toFixed(2)),
      width: frameW,
      height: frameH,
      fps: skeletonFps,
      images: "./",
      audio: "",
    },
    bones: [
      { name: "root" },
      { name: "body", parent: "root" },
    ],
    slots: [
      { name: "character", bone: "body", ...(firstAttachment ? { attachment: firstAttachment } : {}) },
    ],
    skins: [
      {
        name: "default",
        attachments: {
          character: attachments,
        },
      },
    ],
    events: eventsMap,
    animations,
  }

  const fxMeta = applySocketsAndVfxToSpineDoc({
    spineDoc,
    captureResult,
    plannedAnimations,
    vfxLayers,
    exportSockets,
  })

  const parsedHeroScale = Number(heroScale)
  const effectiveHeroScale = Number.isFinite(parsedHeroScale)
    ? Math.min(4, Math.max(0.25, Number(parsedHeroScale.toFixed(4))))
    : 1
  if (Math.abs(effectiveHeroScale - 1) > 1e-4) {
    for (const bone of spineDoc.bones) {
      if (bone.parent === "root") bone.parent = "hero_scale"
    }
    const rootIdx = spineDoc.bones.findIndex((b) => b.name === "root")
    spineDoc.bones.splice(rootIdx + 1, 0, {
      name: "hero_scale",
      parent: "root",
      scaleX: effectiveHeroScale,
      scaleY: effectiveHeroScale,
    })
    for (const slot of spineDoc.slots || []) {
      if (slot.bone === "root") slot.bone = "hero_scale"
    }
    if (spineDoc.skeleton) {
      for (const key of ["x", "y", "width", "height"]) {
        if (typeof spineDoc.skeleton[key] === "number") {
          spineDoc.skeleton[key] = Number((spineDoc.skeleton[key] * effectiveHeroScale).toFixed(2))
        }
      }
    }
  }

  return {
    spineDoc,
    previewAnimations,
    animationNames: Object.keys(animations),
    eventNames: Object.keys(eventsMap),
    socketNames: fxMeta.socketNames,
    vfxLayerIds: fxMeta.vfxLayerIds,
    heroScale: effectiveHeroScale,
    totalFrames: Object.keys(attachments).length,
  }
}

function resolveSiblingPath(baseFile, siblingName) {
  const base = String(baseFile ?? "").trim()
  const sib = String(siblingName ?? "").trim()
  if (!sib) return ""
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(sib)) return sib
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/"
  const idx = Math.max(base.lastIndexOf("/"), base.lastIndexOf("\\"))
  if (idx < 0) return sib
  return base.slice(0, idx + 1) + sib.replace(/^[/\\]+/, "").replace(/[\\/]/g, sep)
}

function parseNums(raw) {
  return String(raw ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n))
}

function parseSpineAtlas(atlasText) {
  const lines = String(atlasText ?? "").split(/\r?\n/)
  const pages = []
  const regions = new Map()
  let currentPage = null
  let currentRegion = null

  const flushRegion = () => {
    if (!currentRegion) return
    const w = Math.max(1, Math.round(currentRegion.w || 1))
    const h = Math.max(1, Math.round(currentRegion.h || 1))
    const origW = Math.max(w, Math.round(currentRegion.origW || w))
    const origH = Math.max(h, Math.round(currentRegion.origH || h))
    regions.set(currentRegion.name, {
      name: currentRegion.name,
      page: currentRegion.page,
      pageIndex: currentRegion.pageIndex,
      x: Math.max(0, Math.round(currentRegion.x || 0)),
      y: Math.max(0, Math.round(currentRegion.y || 0)),
      w,
      h,
      offsetX: Math.round(currentRegion.offsetX || 0),
      offsetY: Math.round(currentRegion.offsetY || 0),
      origW,
      origH,
      rotate: currentRegion.rotate || 0,
    })
    currentRegion = null
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed) {
      flushRegion()
      currentPage = null
      continue
    }
    const colon = trimmed.indexOf(":")
    const isIndented = /^\s/.test(raw)

    if (!currentPage) {
      if (colon < 0) {
        currentPage = { index: pages.length, filename: trimmed, width: 0, height: 0 }
        pages.push(currentPage)
      }
      continue
    }

    if (!currentRegion && colon > 0 && !isIndented) {
      const key = trimmed.slice(0, colon).trim().toLowerCase()
      const val = trimmed.slice(colon + 1).trim()
      if (key === "size") {
        const nums = parseNums(val)
        if (nums.length >= 2) {
          currentPage.width = nums[0]
          currentPage.height = nums[1]
        }
      }
      continue
    }

    if (!isIndented && colon < 0) {
      flushRegion()
      currentRegion = { name: trimmed, page: currentPage.filename, pageIndex: currentPage.index, x: 0, y: 0, w: 0, h: 0, offsetX: 0, offsetY: 0, origW: 0, origH: 0, rotate: 0 }
      continue
    }

    if (currentRegion && colon > 0) {
      const key = trimmed.slice(0, colon).trim().toLowerCase()
      const val = trimmed.slice(colon + 1).trim()
      const nums = parseNums(val)
      if (key === "bounds" && nums.length >= 4) {
        ;[currentRegion.x, currentRegion.y, currentRegion.w, currentRegion.h] = nums
      } else if (key === "offsets" && nums.length >= 4) {
        ;[currentRegion.offsetX, currentRegion.offsetY, currentRegion.origW, currentRegion.origH] = nums
      } else if (key === "xy" && nums.length >= 2) {
        ;[currentRegion.x, currentRegion.y] = nums
      } else if (key === "size" && nums.length >= 2) {
        ;[currentRegion.w, currentRegion.h] = nums
      } else if (key === "orig" && nums.length >= 2) {
        ;[currentRegion.origW, currentRegion.origH] = nums
      } else if (key === "offset" && nums.length >= 2) {
        ;[currentRegion.offsetX, currentRegion.offsetY] = nums
      } else if (key === "rotate") {
        currentRegion.rotate = val === "true" ? 90 : (Number(val) || 0)
      }
    }
  }
  flushRegion()

  const firstPage = pages[0] || { filename: "", width: 0, height: 0 }
  return {
    pages,
    pageFilename: firstPage.filename,
    pageFilenames: pages.map((p) => p.filename),
    atlasWidth: firstPage.width || 1024,
    atlasHeight: firstPage.height || 1024,
    regions,
  }
}

function collectSkinAttachments(spineDoc) {
  const bySlot = new Map()
  const addSlotMap = (slotMap) => {
    if (!slotMap || typeof slotMap !== "object") return
    for (const [slotName, attMap] of Object.entries(slotMap)) {
      if (!attMap || typeof attMap !== "object") continue
      let target = bySlot.get(slotName)
      if (!target) { target = new Map(); bySlot.set(slotName, target) }
      for (const [attKey, attDef] of Object.entries(attMap)) {
        if (!target.has(attKey)) target.set(attKey, attDef && typeof attDef === "object" ? attDef : {})
      }
    }
  }
  if (Array.isArray(spineDoc?.skins)) {
    for (const skin of spineDoc.skins) addSlotMap(skin?.attachments)
  } else if (spineDoc?.skins && typeof spineDoc.skins === "object") {
    for (const slotMap of Object.values(spineDoc.skins)) addSlotMap(slotMap)
  }
  return bySlot
}

function maxTimelineTime(obj) {
  let maxT = 0
  const walk = (node) => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === "object" && Number.isFinite(Number(item.time))) {
          maxT = Math.max(maxT, Number(item.time))
        }
        walk(item)
      }
      return
    }
    for (const val of Object.values(node)) walk(val)
  }
  walk(obj)
  return maxT
}

function parseSpineJsonForPreview(spineDoc, parsedAtlas) {
  const skel = spineDoc?.skeleton && typeof spineDoc.skeleton === "object" ? spineDoc.skeleton : {}
  const spineVersion = String(skel.spine || "4.1")
  const defaultFps = Math.min(60, Math.max(1, Number(skel.fps) || 24))
  const bySlot = collectSkinAttachments(spineDoc)
  const regions = parsedAtlas?.regions instanceof Map ? parsedAtlas.regions : new Map()
  const firstRegion = regions.values().next().value || null

  const frameWidth = Math.max(1, Math.round(Number(skel.width) || firstRegion?.origW || 384))
  const frameHeight = Math.max(1, Math.round(Number(skel.height) || firstRegion?.origH || 384))
  const anchorX = Number.isFinite(Number(skel.x)) ? Number((-Number(skel.x)).toFixed(2)) : frameWidth * 0.5
  const anchorY = Number.isFinite(Number(skel.y)) ? Number((-Number(skel.y)).toFixed(2)) : 0

  const topEvents = spineDoc?.events && typeof spineDoc.events === "object" ? spineDoc.events : {}
  const rawAnims = spineDoc?.animations && typeof spineDoc.animations === "object" ? spineDoc.animations : {}
  const slots = Array.isArray(spineDoc?.slots) ? spineDoc.slots : []

  const lookupRegion = (slotName, attName) => {
    if (!attName) return null
    const attDef = bySlot.get(slotName)?.get(attName)
    const regionKey = (attDef && typeof attDef.name === "string" && attDef.name) ? attDef.name : attName
    return regions.get(regionKey) || regions.get(attName) || null
  }

  let setupRegion = null
  for (const slot of slots) {
    if (slot?.attachment) {
      setupRegion = lookupRegion(slot.name, slot.attachment)
      if (setupRegion) break
    }
  }
  if (!setupRegion) setupRegion = firstRegion

  const previewAnimations = []
  for (const [animName, animBody] of Object.entries(rawAnims)) {
    const body = animBody && typeof animBody === "object" ? animBody : {}
    let chosenSlot = ""
    let attKeys = []
    if (body.slots && typeof body.slots === "object") {
      for (const [slotName, slotTimeline] of Object.entries(body.slots)) {
        const list = Array.isArray(slotTimeline?.attachment) ? slotTimeline.attachment : []
        if (list.length > attKeys.length) {
          chosenSlot = slotName
          attKeys = list
        }
      }
    }

    let duration = maxTimelineTime(body)
    const frames = []
    for (let i = 0; i < attKeys.length; i++) {
      const k = attKeys[i]
      const time = Number.isFinite(Number(k?.time)) ? Math.max(0, Number(k.time)) : 0
      const name = typeof k?.name === "string" ? k.name : ""
      // Strip trailing duplicate hold keyframe used to preserve Spine loop duration
      if (i === attKeys.length - 1 && frames.length > 0 && name === frames[frames.length - 1].name && time > frames[frames.length - 1].time) {
        duration = Math.max(duration, time)
        continue
      }
      const reg = lookupRegion(chosenSlot, name)
      if (!reg) continue
      frames.push({
        name: reg.name,
        time: Number(time.toFixed(4)),
        page: reg.pageIndex || 0,
        x: reg.x,
        y: reg.y,
        w: reg.w,
        h: reg.h,
        offsetX: reg.offsetX,
        offsetY: reg.offsetY,
        origW: reg.origW,
        origH: reg.origH,
      })
    }

    if (frames.length === 0 && setupRegion) {
      frames.push({
        name: setupRegion.name,
        time: 0,
        page: setupRegion.pageIndex || 0,
        x: setupRegion.x,
        y: setupRegion.y,
        w: setupRegion.w,
        h: setupRegion.h,
        offsetX: setupRegion.offsetX,
        offsetY: setupRegion.offsetY,
        origW: setupRegion.origW,
        origH: setupRegion.origH,
      })
    }

    if (duration <= 1e-4) {
      duration = frames.length > 1 ? frames[frames.length - 1].time + 1 / defaultFps : Number((1 / defaultFps).toFixed(4))
    }
    const fps = frames.length >= 2 && duration > 1e-4
      ? Number(Math.min(60, Math.max(1, frames.length / duration)).toFixed(3))
      : defaultFps

    const events = []
    for (const rawEv of Array.isArray(body.events) ? body.events : []) {
      const evName = typeof rawEv?.name === "string" ? rawEv.name.trim() : ""
      if (!evName) continue
      const baseDef = topEvents[evName] && typeof topEvents[evName] === "object" ? topEvents[evName] : {}
      const ev = {
        name: evName,
        time: Number(Math.max(0, Number(rawEv.time) || 0).toFixed(4)),
      }
      const intVal = rawEv.int !== undefined ? rawEv.int : baseDef.int
      const floatVal = rawEv.float !== undefined ? rawEv.float : baseDef.float
      const strVal = rawEv.string !== undefined ? rawEv.string : baseDef.string
      if (intVal !== undefined && Number.isFinite(Number(intVal))) ev.int = Math.trunc(Number(intVal))
      if (floatVal !== undefined && Number.isFinite(Number(floatVal))) ev.float = Number(floatVal)
      if (typeof strVal === "string" && strVal !== "") ev.string = strVal
      events.push(ev)
    }
    events.sort((a, b) => a.time - b.time)

    previewAnimations.push({
      name: animName,
      fps,
      duration: Number(duration.toFixed(4)),
      frames,
      events,
    })
  }

  if (previewAnimations.length === 0 && setupRegion) {
    previewAnimations.push({
      name: "setup",
      fps: defaultFps,
      duration: 1,
      frames: [{
        name: setupRegion.name,
        time: 0,
        page: setupRegion.pageIndex || 0,
        x: setupRegion.x,
        y: setupRegion.y,
        w: setupRegion.w,
        h: setupRegion.h,
        offsetX: setupRegion.offsetX,
        offsetY: setupRegion.offsetY,
        origW: setupRegion.origW,
        origH: setupRegion.origH,
      }],
      events: [],
    })
  }

  return {
    version: spineVersion,
    fps: defaultFps,
    boneCount: Array.isArray(spineDoc?.bones) ? spineDoc.bones.length : 0,
    slotCount: slots.length,
    skinCount: Array.isArray(spineDoc?.skins) ? spineDoc.skins.length : Object.keys(spineDoc?.skins || {}).length,
    frameWidth,
    frameHeight,
    anchorX,
    anchorY,
    animationNames: Object.keys(rawAnims),
    eventNames: Object.keys(topEvents),
    previewAnimations,
  }
}

module.exports = {
  cleanPath,
  fileBase,
  fileStem,
  joinPosix,
  resolveSiblingPath,
  sanitizeSkeletonName,
  sanitizeAnimName,
  normalizeAvailableFiles,
  parseAnimationConfig,
  normalizeAnimationPlan,
  resolveEventTime,
  buildSpine41Atlas,
  buildSpine41Json,
  parseSpineAtlas,
  parseSpineJsonForPreview,
}
