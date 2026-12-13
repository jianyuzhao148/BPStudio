"use strict"

// Generic 2D skeletal animation parser supporting binary (.skel) and JSON (.json)
// skeletons plus text texture atlases (.atlas) across v3.8 and v4.0-4.2 schemas.

const UTF8_DECODER = new TextDecoder("utf-8")

export function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return input.byteOffset === 0 && input.byteLength === input.buffer.byteLength
      ? input
      : new Uint8Array(input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength))
  }
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength))
  }
  return new Uint8Array(input ?? [])
}

class BinaryReader {
  constructor(bytes) {
    this.bytes = toUint8Array(bytes)
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength)
    this.pos = 0
    this.strings = []
    this.stage = "init"
  }

  ensure(n) {
    if (this.pos < 0 || this.pos + n > this.bytes.byteLength) {
      throw new RangeError("读取越界（需要 " + n + " 字节，位置 " + this.pos + "/" + this.bytes.byteLength + "）")
    }
  }

  readByte() { this.ensure(1); const v = this.view.getInt8(this.pos); this.pos += 1; return v }
  readUnsignedByte() { this.ensure(1); const v = this.bytes[this.pos]; this.pos += 1; return v }
  readBoolean() { return this.readUnsignedByte() !== 0 }
  readUnsignedShort() { this.ensure(2); const v = this.view.getUint16(this.pos, false); this.pos += 2; return v }
  readInt32() { this.ensure(4); const v = this.view.getInt32(this.pos, false); this.pos += 4; return v }
  readFloat() { this.ensure(4); const v = this.view.getFloat32(this.pos, false); this.pos += 4; return v }

  readVarInt(optimizePositive = true) {
    let b = this.readUnsignedByte()
    let result = b & 0x7f
    if ((b & 0x80) !== 0) {
      b = this.readUnsignedByte(); result |= (b & 0x7f) << 7
      if ((b & 0x80) !== 0) {
        b = this.readUnsignedByte(); result |= (b & 0x7f) << 14
        if ((b & 0x80) !== 0) {
          b = this.readUnsignedByte(); result |= (b & 0x7f) << 21
          if ((b & 0x80) !== 0) {
            b = this.readUnsignedByte(); result |= (b & 0x7f) << 28
          }
        }
      }
    }
    return optimizePositive ? (result | 0) : ((result >>> 1) ^ -(result & 1))
  }

  readString() {
    const byteCount = this.readVarInt(true)
    if (byteCount === 0) return null
    if (byteCount === 1) return ""
    const len = byteCount - 1
    if (this.pos + len > this.bytes.byteLength) {
      throw new Error("骨骼二进制字符串越界（offset=" + this.pos + ", len=" + len + "）")
    }
    const str = UTF8_DECODER.decode(this.bytes.subarray(this.pos, this.pos + len))
    this.pos += len
    return str
  }

  readStringRef() {
    const idx = this.readVarInt(true)
    return idx === 0 ? null : (this.strings[idx - 1] ?? null)
  }

  readFloatArray(n) {
    const arr = new Float32Array(n)
    for (let i = 0; i < n; i++) arr[i] = this.readFloat()
    return arr
  }

  readShortArray(n) {
    const arr = new Uint16Array(n)
    for (let i = 0; i < n; i++) arr[i] = this.readUnsignedShort()
    return arr
  }
}

function rgbaFromInt(val) {
  return [((val >>> 24) & 0xff) / 255, ((val >>> 16) & 0xff) / 255, ((val >>> 8) & 0xff) / 255, (val & 0xff) / 255]
}

function rgbFromInt(val) {
  return [((val >>> 16) & 0xff) / 255, ((val >>> 8) & 0xff) / 255, (val & 0xff) / 255]
}

function rgbaFromHex(hex, fallback = [1, 1, 1, 1]) {
  if (typeof hex !== "string" || hex.length < 6) return fallback.slice()
  const clean = hex.replace(/^#/, "")
  const r = parseInt(clean.slice(0, 2), 16) / 255
  const g = parseInt(clean.slice(2, 4), 16) / 255
  const b = parseInt(clean.slice(4, 6), 16) / 255
  const a = clean.length >= 8 ? parseInt(clean.slice(6, 8), 16) / 255 : 1
  return [Number.isFinite(r) ? r : 1, Number.isFinite(g) ? g : 1, Number.isFinite(b) ? b : 1, Number.isFinite(a) ? a : 1]
}

function parseVersionTuple(v) {
  const m = String(v ?? "").match(/^(\d+)\.(\d+)(?:\.(\d+))?/)
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] || 0) } : { major: 0, minor: 0, patch: 0 }
}

function parseNums(raw) {
  return String(raw ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n))
}

export function parseTextureAtlas(atlasText) {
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
        currentPage = { index: pages.length, filename: trimmed, width: 0, height: 0, pma: false }
        pages.push(currentPage)
      }
      continue
    }
    if (!currentRegion && colon > 0 && !isIndented) {
      const key = trimmed.slice(0, colon).trim().toLowerCase()
      const val = trimmed.slice(colon + 1).trim()
      if (key === "size") {
        const nums = parseNums(val)
        if (nums.length >= 2) { currentPage.width = nums[0]; currentPage.height = nums[1] }
      } else if (key === "pma") {
        currentPage.pma = val.toLowerCase() === "true"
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
      if (key === "bounds" && nums.length >= 4) { [currentRegion.x, currentRegion.y, currentRegion.w, currentRegion.h] = nums }
      else if (key === "offsets" && nums.length >= 4) { [currentRegion.offsetX, currentRegion.offsetY, currentRegion.origW, currentRegion.origH] = nums }
      else if (key === "xy" && nums.length >= 2) { [currentRegion.x, currentRegion.y] = nums }
      else if (key === "size" && nums.length >= 2) { [currentRegion.w, currentRegion.h] = nums }
      else if (key === "orig" && nums.length >= 2) { [currentRegion.origW, currentRegion.origH] = nums }
      else if (key === "offset" && nums.length >= 2) { [currentRegion.offsetX, currentRegion.offsetY] = nums }
      else if (key === "rotate") { currentRegion.rotate = val === "true" ? 90 : (Number(val) || 0) }
    }
  }
  flushRegion()
  return { pages, regions }
}

function readBinVertices(r, vertexCount) {
  if (!r.readBoolean()) {
    return { weighted: false, worldVerticesLength: vertexCount * 2, vertices: r.readFloatArray(vertexCount * 2) }
  }
  const bones = []
  const weights = []
  for (let i = 0; i < vertexCount; i++) {
    const bc = r.readVarInt(true)
    bones.push(bc)
    for (let j = 0; j < bc; j++) {
      bones.push(r.readVarInt(true))
      weights.push(r.readFloat(), r.readFloat(), r.readFloat())
    }
  }
  return { weighted: true, worldVerticesLength: vertexCount * 2, bones, weights }
}

function readBinSequence(r) {
  return { count: r.readVarInt(true), start: r.readVarInt(true), digits: r.readVarInt(true), setupIndex: r.readVarInt(true) }
}

function readBinAttachment(r, slotIndex, attachmentName, nonessential, ver) {
  const is41 = ver.major === 4 && ver.minor === 1
  const is42 = ver.major === 4 && ver.minor >= 2
  const name = r.readStringRef() ?? attachmentName

  if (is42) {
    const flags = r.readUnsignedByte()
    const type = flags & 0x07
    if (type === 0) {
      const path = (flags & 8) ? r.readStringRef() : name
      const color = (flags & 16) ? rgbaFromInt(r.readInt32()) : [1, 1, 1, 1]
      const sequence = (flags & 32) ? readBinSequence(r) : null
      const rotation = (flags & 64) ? r.readFloat() : 0
      return { type: "region", name, path: path || name, color, sequence, rotation, x: r.readFloat(), y: r.readFloat(), scaleX: r.readFloat(), scaleY: r.readFloat(), width: r.readFloat(), height: r.readFloat() }
    }
    if (type === 1) { const vc = r.readVarInt(true); const v = readBinVertices(r, vc); if (nonessential) r.readInt32(); return { type: "boundingbox", name, ...v } }
    if (type === 2) {
      const path = (flags & 8) ? r.readStringRef() : name
      const color = (flags & 16) ? rgbaFromInt(r.readInt32()) : [1, 1, 1, 1]
      const sequence = (flags & 32) ? readBinSequence(r) : null
      const hullLength = r.readVarInt(true)
      const vertexCount = r.readVarInt(true)
      const uvs = r.readFloatArray(vertexCount * 2)
      const triangles = r.readShortArray(r.readVarInt(true))
      const verts = readBinVertices(r, vertexCount)
      if (nonessential) { r.readShortArray(r.readVarInt(true)); r.readFloat(); r.readFloat() }
      return { type: "mesh", name, path: path || name, color, sequence, hullLength, vertexCount, uvs, triangles, ...verts }
    }
    if (type === 3) {
      const path = (flags & 8) ? r.readStringRef() : name
      const color = (flags & 16) ? rgbaFromInt(r.readInt32()) : [1, 1, 1, 1]
      const sequence = (flags & 32) ? readBinSequence(r) : null
      const inheritTimelines = (flags & 64) !== 0
      const skinIndex = r.readVarInt(true)
      const parent = r.readStringRef()
      if (nonessential) { r.readFloat(); r.readFloat() }
      return { type: "linkedmesh", name, path: path || name, color, sequence, inheritTimelines, skinIndex, parent, slotIndex }
    }
    if (type === 4) { const vc = r.readVarInt(true); const v = readBinVertices(r, vc); r.readFloatArray(Math.floor(vc / 3)); if (nonessential) r.readInt32(); return { type: "path", name, ...v } }
    if (type === 5) { r.readFloat(); r.readFloat(); r.readFloat(); if (nonessential) r.readInt32(); return { type: "point", name } }
    if (type === 6) { const endSlot = r.readVarInt(true); const vc = r.readVarInt(true); const v = readBinVertices(r, vc); if (nonessential) r.readInt32(); return { type: "clipping", name, endSlot, ...v } }
    throw new Error("未知附件类型：" + type)
  }

  const type = r.readUnsignedByte()
  if (type === 0) {
    const path = r.readStringRef() || name
    const rotation = r.readFloat(), x = r.readFloat(), y = r.readFloat(), scaleX = r.readFloat(), scaleY = r.readFloat(), width = r.readFloat(), height = r.readFloat()
    const color = rgbaFromInt(r.readInt32())
    const sequence = is41 && r.readBoolean() ? readBinSequence(r) : null
    return { type: "region", name, path, rotation, x, y, scaleX, scaleY, width, height, color, sequence }
  }
  if (type === 1) { const vc = r.readVarInt(true); const v = readBinVertices(r, vc); if (nonessential) r.readInt32(); return { type: "boundingbox", name, ...v } }
  if (type === 2) {
    const path = r.readStringRef() || name
    const color = rgbaFromInt(r.readInt32())
    const vertexCount = r.readVarInt(true)
    const uvs = r.readFloatArray(vertexCount * 2)
    const triangles = r.readShortArray(r.readVarInt(true))
    const verts = readBinVertices(r, vertexCount)
    const hullLength = r.readVarInt(true)
    const sequence = is41 && r.readBoolean() ? readBinSequence(r) : null
    if (nonessential) { r.readShortArray(r.readVarInt(true)); r.readFloat(); r.readFloat() }
    return { type: "mesh", name, path, color, vertexCount, uvs, triangles, hullLength, sequence, ...verts }
  }
  if (type === 3) {
    const path = r.readStringRef() || name
    const color = rgbaFromInt(r.readInt32())
    const skinName = r.readStringRef()
    const parent = r.readStringRef()
    const inheritTimelines = r.readBoolean()
    const sequence = is41 && r.readBoolean() ? readBinSequence(r) : null
    if (nonessential) { r.readFloat(); r.readFloat() }
    return { type: "linkedmesh", name, path, color, skinName, parent, inheritTimelines, sequence, slotIndex }
  }
  if (type === 4) { r.readBoolean(); r.readBoolean(); const vc = r.readVarInt(true); const v = readBinVertices(r, vc); r.readFloatArray(Math.floor(vc / 3)); if (nonessential) r.readInt32(); return { type: "path", name, ...v } }
  if (type === 5) { r.readFloat(); r.readFloat(); r.readFloat(); if (nonessential) r.readInt32(); return { type: "point", name } }
  if (type === 6) { const endSlot = r.readVarInt(true); const vc = r.readVarInt(true); const v = readBinVertices(r, vc); if (nonessential) r.readInt32(); return { type: "clipping", name, endSlot, ...v } }
  throw new Error("未知附件类型：" + type)
}

function readCurve38(r) {
  const ct = r.readUnsignedByte()
  if (ct === 0) return { type: "linear" }
  if (ct === 1) return { type: "stepped" }
  return { type: "bezier38", cx1: r.readFloat(), cy1: r.readFloat(), cx2: r.readFloat(), cy2: r.readFloat() }
}

function readTimeline4x(r, frameCount, channels) {
  if (frameCount <= 0) return []
  const frames = []
  const readVals = () => { const a = new Array(channels); for (let c = 0; c < channels; c++) a[c] = r.readFloat(); return a }
  frames.push({ time: r.readFloat(), values: readVals(), curve: { type: "linear" } })
  for (let i = 1; i < frameCount; i++) {
    const t = r.readFloat(), vals = readVals(), ct = r.readUnsignedByte(), prev = frames[i - 1]
    if (ct === 0) prev.curve = { type: "linear" }
    else if (ct === 1) prev.curve = { type: "stepped" }
    else if (ct === 2) {
      const beziers = new Array(channels)
      for (let c = 0; c < channels; c++) beziers[c] = [r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()]
      prev.curve = { type: "bezier4x", beziers }
    } else throw new Error("未知曲线类型：" + ct)
    frames.push({ time: t, values: vals, curve: { type: "linear" } })
  }
  return frames
}

function readColorTimeline4x(r, frameCount, hasRGB, hasAlpha, hasDark) {
  if (frameCount <= 0) return []
  const channels = (hasRGB ? 3 : 0) + (hasAlpha ? 1 : 0) + (hasDark ? 3 : 0)
  const readVals = () => {
    const out = []
    if (hasRGB) out.push(r.readUnsignedByte() / 255, r.readUnsignedByte() / 255, r.readUnsignedByte() / 255)
    if (hasAlpha) out.push(r.readUnsignedByte() / 255)
    if (hasDark) out.push(r.readUnsignedByte() / 255, r.readUnsignedByte() / 255, r.readUnsignedByte() / 255)
    return out
  }
  const frames = [{ time: r.readFloat(), values: readVals(), curve: { type: "linear" } }]
  for (let i = 1; i < frameCount; i++) {
    const t = r.readFloat(), vals = readVals(), ct = r.readUnsignedByte(), prev = frames[i - 1]
    if (ct === 0) prev.curve = { type: "linear" }
    else if (ct === 1) prev.curve = { type: "stepped" }
    else if (ct === 2) {
      const beziers = new Array(channels)
      for (let c = 0; c < channels; c++) beziers[c] = [r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()]
      prev.curve = { type: "bezier4x", beziers }
    } else throw new Error("未知颜色曲线类型：" + ct)
    frames.push({ time: t, values: vals, curve: { type: "linear" } })
  }
  return frames
}

function readBinAnimation(r, animName, skeleton, ver) {
  const is4x = ver.major >= 4
  const is41Plus = ver.major === 4 && ver.minor >= 1
  const is42 = ver.major === 4 && ver.minor >= 2
  if (is4x) r.readVarInt(true)

  const slotTimelines = [], boneTimelines = [], ikTimelines = [], transformTimelines = [], deformTimelines = [], drawOrder = [], events = []
  let duration = 0
  const touch = (t) => { if (Number.isFinite(t) && t > duration) duration = t }

  r.stage = "anim:" + animName + "/slots"
  for (let i = 0, n = r.readVarInt(true); i < n; i++) {
    const slotIndex = r.readVarInt(true)
    for (let ii = 0, nn = r.readVarInt(true); ii < nn; ii++) {
      const type = r.readUnsignedByte(), fc = r.readVarInt(true)
      if (!is4x) {
        if (type === 0) {
          const frames = []; for (let f = 0; f < fc; f++) { const t = r.readFloat(); touch(t); frames.push({ time: t, name: r.readStringRef() }) }
          slotTimelines.push({ slotIndex, type: "attachment", frames })
        } else if (type === 1) {
          const frames = []; for (let f = 0; f < fc; f++) { const t = r.readFloat(); touch(t); frames.push({ time: t, values: rgbaFromInt(r.readInt32()), curve: f < fc - 1 ? readCurve38(r) : { type: "linear" } }) }
          slotTimelines.push({ slotIndex, type: "rgba", frames })
        } else if (type === 2) {
          const frames = []; for (let f = 0; f < fc; f++) { const t = r.readFloat(); touch(t); frames.push({ time: t, values: [...rgbaFromInt(r.readInt32()), ...rgbFromInt(r.readInt32())], curve: f < fc - 1 ? readCurve38(r) : { type: "linear" } }) }
          slotTimelines.push({ slotIndex, type: "rgba2", frames })
        }
      } else if (type === 0) {
        const frames = []; for (let f = 0; f < fc; f++) { const t = r.readFloat(); touch(t); frames.push({ time: t, name: r.readStringRef() }) }
        slotTimelines.push({ slotIndex, type: "attachment", frames })
      } else {
        r.readVarInt(true)
        const kind = type === 1 ? "rgba" : type === 2 ? "rgb" : type === 3 ? "rgba2" : type === 4 ? "rgb2" : "alpha"
        const frames = readColorTimeline4x(r, fc, type !== 5, type === 1 || type === 3 || type === 5, type === 3 || type === 4)
        if (frames.length) touch(frames[frames.length - 1].time)
        slotTimelines.push({ slotIndex, type: kind, frames })
      }
    }
  }

  const boneMap4x = [["rotate", 1], ["translate", 2], ["translatex", 1], ["translatey", 1], ["scale", 2], ["scalex", 1], ["scaley", 1], ["shear", 2], ["shearx", 1], ["sheary", 1]]
  r.stage = "anim:" + animName + "/bones"
  for (let i = 0, n = r.readVarInt(true); i < n; i++) {
    const boneIndex = r.readVarInt(true)
    for (let ii = 0, nn = r.readVarInt(true); ii < nn; ii++) {
      const type = r.readUnsignedByte(), fc = r.readVarInt(true)
      if (!is4x) {
        const kind = type === 0 ? "rotate" : type === 1 ? "translate" : type === 2 ? "scale" : "shear"
        const ch = type === 0 ? 1 : 2, frames = []
        for (let f = 0; f < fc; f++) { const t = r.readFloat(); touch(t); frames.push({ time: t, values: ch === 1 ? [r.readFloat()] : [r.readFloat(), r.readFloat()], curve: f < fc - 1 ? readCurve38(r) : { type: "linear" } }) }
        boneTimelines.push({ boneIndex, type: kind, frames })
      } else if (is42 && type === 10) {
        const frames = []; for (let f = 0; f < fc; f++) { const t = r.readFloat(); touch(t); frames.push({ time: t, values: [r.readUnsignedByte()], curve: { type: "stepped" } }) }
        boneTimelines.push({ boneIndex, type: "inherit", frames })
      } else {
        r.readVarInt(true)
        const [kind, ch] = boneMap4x[type] || ["rotate", 1]
        const frames = readTimeline4x(r, fc, ch)
        if (frames.length) touch(frames[frames.length - 1].time)
        boneTimelines.push({ boneIndex, type: kind, frames })
      }
    }
  }

  r.stage = "anim:" + animName + "/ik"
  for (let i = 0, n = r.readVarInt(true); i < n; i++) {
    const index = r.readVarInt(true), fc = r.readVarInt(true)
    if (!is4x) {
      const frames = []
      for (let f = 0; f < fc; f++) { const t = r.readFloat(); touch(t); frames.push({ time: t, mix: r.readFloat(), softness: r.readFloat(), bendDirection: r.readByte(), compress: r.readBoolean(), stretch: r.readBoolean(), curve: f < fc - 1 ? readCurve38(r) : { type: "linear" } }) }
      ikTimelines.push({ index, frames })
    } else {
      r.readVarInt(true)
      if (fc <= 0) { ikTimelines.push({ index, frames: [] }); continue }
      const frames = []
      if (is42) {
        let fl = r.readUnsignedByte(), t = r.readFloat(), mix = (fl & 1) ? ((fl & 2) ? r.readFloat() : 1) : 0, soft = (fl & 4) ? r.readFloat() : 0
        for (let f = 0; ; f++) {
          frames.push({ time: t, mix, softness: soft, bendDirection: (fl & 8) ? 1 : -1, compress: (fl & 16) !== 0, stretch: (fl & 32) !== 0, curve: { type: "linear" } })
          if (f === fc - 1) break
          const fl2 = r.readUnsignedByte(), t2 = r.readFloat(), mix2 = (fl2 & 1) ? ((fl2 & 2) ? r.readFloat() : 1) : 0, soft2 = (fl2 & 4) ? r.readFloat() : 0
          if (fl & 64) frames[f].curve = { type: "stepped" }
          else if (fl & 128) frames[f].curve = { type: "bezier4x", beziers: [[r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()], [r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()]] }
          fl = fl2; t = t2; mix = mix2; soft = soft2
        }
      } else {
        let t = r.readFloat(), mix = r.readFloat(), soft = r.readFloat()
        for (let f = 0; ; f++) {
          frames.push({ time: t, mix, softness: soft, bendDirection: r.readByte(), compress: r.readBoolean(), stretch: r.readBoolean(), curve: { type: "linear" } })
          if (f === fc - 1) break
          const t2 = r.readFloat(), mix2 = r.readFloat(), soft2 = r.readFloat(), ct = r.readUnsignedByte()
          if (ct === 0) frames[f].curve = { type: "linear" }
          else if (ct === 1) frames[f].curve = { type: "stepped" }
          else if (ct === 2) frames[f].curve = { type: "bezier4x", beziers: [[r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()], [r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()]] }
          else throw new Error("未知 IK 曲线类型：" + ct)
          t = t2; mix = mix2; soft = soft2
        }
      }
      if (frames.length) touch(frames[frames.length - 1].time)
      ikTimelines.push({ index, frames })
    }
  }

  r.stage = "anim:" + animName + "/transform"
  for (let i = 0, n = r.readVarInt(true); i < n; i++) {
    const index = r.readVarInt(true), fc = r.readVarInt(true)
    if (!is4x) {
      const frames = []
      for (let f = 0; f < fc; f++) { const t = r.readFloat(), mr = r.readFloat(), mx = r.readFloat(), ms = r.readFloat(), msh = r.readFloat(); touch(t); frames.push({ time: t, values: [mr, mx, mx, ms, ms, msh], curve: f < fc - 1 ? readCurve38(r) : { type: "linear" } }) }
      transformTimelines.push({ index, frames })
    } else {
      r.readVarInt(true)
      const frames = readTimeline4x(r, fc, 6)
      if (frames.length) touch(frames[frames.length - 1].time)
      transformTimelines.push({ index, frames })
    }
  }

  r.stage = "anim:" + animName + "/path"
  for (let i = 0, n = r.readVarInt(true); i < n; i++) {
    r.readVarInt(true)
    for (let ii = 0, nn = r.readVarInt(true); ii < nn; ii++) {
      const type = r.readUnsignedByte(), fc = r.readVarInt(true)
      if (!is4x) {
        const ch = type === 2 ? 2 : 1
        for (let f = 0; f < fc; f++) { touch(r.readFloat()); for (let c = 0; c < ch; c++) r.readFloat(); if (f < fc - 1) readCurve38(r) }
      } else {
        r.readVarInt(true)
        const frames = readTimeline4x(r, fc, type === 2 ? 3 : 1)
        if (frames.length) touch(frames[frames.length - 1].time)
      }
    }
  }

  if (is42) {
    r.stage = "anim:" + animName + "/physics"
    for (let i = 0, n = r.readVarInt(true); i < n; i++) {
      r.readVarInt(true)
      for (let ii = 0, nn = r.readVarInt(true); ii < nn; ii++) {
        const type = r.readUnsignedByte(), fc = r.readVarInt(true)
        if (type === 6) { for (let f = 0; f < fc; f++) touch(r.readFloat()) }
        else { r.readVarInt(true); const frames = readTimeline4x(r, fc, 1); if (frames.length) touch(frames[frames.length - 1].time) }
      }
    }
  }

  r.stage = "anim:" + animName + "/deform"
  for (let i = 0, n = r.readVarInt(true); i < n; i++) {
    const skinIndex = r.readVarInt(true)
    for (let ii = 0, nn = r.readVarInt(true); ii < nn; ii++) {
      const slotIndex = r.readVarInt(true)
      for (let iii = 0, nnn = r.readVarInt(true); iii < nnn; iii++) {
        const attachmentName = r.readStringRef()
        const tlType = is41Plus ? r.readUnsignedByte() : 0
        const fc = r.readVarInt(true)
        if (tlType === 1) { for (let f = 0; f < fc; f++) { touch(r.readFloat()); r.readInt32(); r.readFloat() }; continue }
        if (is4x) r.readVarInt(true)
        if (fc <= 0) { deformTimelines.push({ skinIndex, slotIndex, attachmentName, frames: [] }); continue }
        const frames = []
        if (!is4x) {
          for (let f = 0; f < fc; f++) {
            const t = r.readFloat(), end = r.readVarInt(true), start = end > 0 ? r.readVarInt(true) : 0, vertices = end > 0 ? r.readFloatArray(end) : null
            touch(t)
            frames.push({ time: t, start, vertices, curve: f < fc - 1 ? readCurve38(r) : { type: "linear" } })
          }
        } else {
          let t = r.readFloat()
          for (let f = 0; ; f++) {
            const end = r.readVarInt(true), start = end > 0 ? r.readVarInt(true) : 0, vertices = end > 0 ? r.readFloatArray(end) : null
            frames.push({ time: t, start, vertices, curve: { type: "linear" } })
            if (f === fc - 1) break
            const t2 = r.readFloat(), ct = r.readUnsignedByte()
            if (ct === 0) frames[f].curve = { type: "linear" }
            else if (ct === 1) frames[f].curve = { type: "stepped" }
            else if (ct === 2) frames[f].curve = { type: "bezier4x", beziers: [[r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()]] }
            else throw new Error("未知 Deform 曲线类型：" + ct)
            t = t2
          }
          if (frames.length) touch(frames[frames.length - 1].time)
        }
        deformTimelines.push({ skinIndex, slotIndex, attachmentName, frames })
      }
    }
  }

  r.stage = "anim:" + animName + "/drawOrder"
  for (let i = 0, n = r.readVarInt(true); i < n; i++) {
    const t = r.readFloat(), oc = r.readVarInt(true), offsets = []
    for (let ii = 0; ii < oc; ii++) offsets.push({ slotIndex: r.readVarInt(true), offset: r.readVarInt(true) })
    touch(t)
    drawOrder.push({ time: t, offsets })
  }

  r.stage = "anim:" + animName + "/events"
  for (let i = 0, n = r.readVarInt(true); i < n; i++) {
    const t = r.readFloat(), evIdx = r.readVarInt(true), evData = skeleton.events[evIdx] || { name: "event_" + evIdx, string: "", audio: "" }
    const intVal = r.readVarInt(false), floatVal = r.readFloat(), strVal = r.readBoolean() ? (r.readString() ?? "") : (evData.string ?? "")
    if (evData.audio) { r.readFloat(); r.readFloat() }
    touch(t)
    events.push({ time: Number(t.toFixed(4)), name: evData.name, ...(intVal !== 0 ? { int: intVal } : {}), ...(floatVal !== 0 ? { float: Number(floatVal.toFixed(4)) } : {}), ...(strVal !== "" ? { string: strVal } : {}) })
  }
  events.sort((a, b) => a.time - b.time)
  return { name: animName, duration: Number(duration.toFixed(4)), slotTimelines, boneTimelines, ikTimelines, transformTimelines, deformTimelines, drawOrder, events }
}

function linkMeshes(skins) {
  const skinByName = new Map(skins.map((s) => [s.name, s]))
  for (const skin of skins) {
    for (const [slotIndex, slotMap] of skin.attachments) {
      for (const [attKey, att] of slotMap) {
        if (att.type !== "linkedmesh") continue
        const pSkin = Number.isInteger(att.skinIndex) ? (skins[att.skinIndex] || skins[0]) : (att.skinName ? (skinByName.get(att.skinName) || skins[0]) : skins[0])
        const pMesh = pSkin?.attachments?.get(slotIndex)?.get(att.parent)
        if (pMesh && pMesh.type === "mesh") {
          slotMap.set(attKey, { ...pMesh, name: att.name, path: att.path || att.name, color: att.color, sequence: att.sequence, linkedFrom: { skinName: pSkin.name, parent: att.parent, inheritTimelines: att.inheritTimelines } })
        }
      }
    }
  }
}

export function parseSkeletonBinary(bytes) {
  const r = new BinaryReader(bytes)
  if (r.bytes.byteLength < 16) throw new Error("二进制骨骼文件过短或损坏")

  let version = "", detected4x = false, nonessential = false
  try {
    r.stage = "header"
    try {
      r.readInt32(); r.readInt32()
      const maybeVer = r.readString()
      if (typeof maybeVer === "string" && /^4\.\d+/.test(maybeVer)) { detected4x = true; version = maybeVer }
    } catch {}
    if (!detected4x) { r.pos = 0; r.readString(); version = r.readString() || "" }

    const ver = parseVersionTuple(version)
    if (ver.major < 3 || (ver.major === 3 && ver.minor < 8) || ver.major > 4) {
      throw new Error("不支持的骨骼二进制版本（检测到「" + (version || "未知") + "」，支持 3.8 / 4.0 / 4.1 / 4.2）")
    }
    const is42 = ver.major === 4 && ver.minor >= 2, is4x = ver.major >= 4
    const x = r.readFloat(), y = r.readFloat(), width = r.readFloat(), height = r.readFloat()
    if (is42) r.readFloat()
    nonessential = r.readBoolean()
    let fps = 30
    if (nonessential) { fps = r.readFloat() || 30; r.readString(); r.readString() }

    r.stage = "strings"
    const strCount = r.readVarInt(true)
    r.strings = new Array(strCount)
    for (let i = 0; i < strCount; i++) r.strings[i] = r.readString()

    r.stage = "bones"
    const bones = []
    for (let i = 0, n = r.readVarInt(true); i < n; i++) {
      const name = r.readString() || ("bone_" + i), parent = i === 0 ? -1 : r.readVarInt(true)
      const rotation = r.readFloat(), bx = r.readFloat(), by = r.readFloat(), scaleX = r.readFloat(), scaleY = r.readFloat(), shearX = r.readFloat(), shearY = r.readFloat(), length = r.readFloat()
      const inherit = is42 ? r.readUnsignedByte() : r.readVarInt(true), skinRequired = r.readBoolean()
      if (nonessential) { r.readInt32(); if (is42) { r.readString(); r.readBoolean() } }
      bones.push({ index: i, name, parent, rotation, x: bx, y: by, scaleX, scaleY, shearX, shearY, length, inherit, skinRequired })
    }

    r.stage = "slots"
    const slots = []
    for (let i = 0, n = r.readVarInt(true); i < n; i++) {
      const name = r.readString() || ("slot_" + i), boneIndex = r.readVarInt(true)
      const color = rgbaFromInt(r.readInt32()), darkInt = r.readInt32(), darkColor = darkInt === -1 ? null : rgbFromInt(darkInt)
      const attachmentName = r.readStringRef(), blendMode = r.readVarInt(true)
      if (is42 && nonessential) r.readBoolean()
      slots.push({ index: i, name, boneIndex, color, darkColor, attachmentName, blendMode })
    }

    r.stage = "ik"
    const ikConstraints = []
    for (let i = 0, n = r.readVarInt(true); i < n; i++) {
      const name = r.readString() || ("ik_" + i), order = r.readVarInt(true)
      if (is42) {
        const cBones = []; for (let b = 0, bn = r.readVarInt(true); b < bn; b++) cBones.push(r.readVarInt(true))
        const target = r.readVarInt(true), fl = r.readUnsignedByte()
        ikConstraints.push({ name, order, skinRequired: (fl & 1) !== 0, bones: cBones, target, bendDirection: (fl & 2) ? 1 : -1, compress: (fl & 4) !== 0, stretch: (fl & 8) !== 0, uniform: (fl & 16) !== 0, mix: (fl & 32) ? ((fl & 64) ? r.readFloat() : 1) : 0, softness: (fl & 128) ? r.readFloat() : 0 })
      } else {
        const skinRequired = r.readBoolean(), cBones = []
        for (let b = 0, bn = r.readVarInt(true); b < bn; b++) cBones.push(r.readVarInt(true))
        ikConstraints.push({ name, order, skinRequired, bones: cBones, target: r.readVarInt(true), mix: r.readFloat(), softness: r.readFloat(), bendDirection: r.readByte(), compress: r.readBoolean(), stretch: r.readBoolean(), uniform: r.readBoolean() })
      }
    }

    r.stage = "transform"
    const transformConstraints = []
    for (let i = 0, n = r.readVarInt(true); i < n; i++) {
      const name = r.readString() || ("tc_" + i), order = r.readVarInt(true)
      if (is42) {
        const cBones = []; for (let b = 0, bn = r.readVarInt(true); b < bn; b++) cBones.push(r.readVarInt(true))
        const target = r.readVarInt(true), fl = r.readUnsignedShort()
        transformConstraints.push({ name, order, skinRequired: (fl & 1) !== 0, bones: cBones, target, local: (fl & 2) !== 0, relative: (fl & 4) !== 0, offsetRotation: (fl & 8) ? r.readFloat() : 0, offsetX: (fl & 16) ? r.readFloat() : 0, offsetY: (fl & 32) ? r.readFloat() : 0, offsetScaleX: (fl & 64) ? r.readFloat() : 0, offsetScaleY: (fl & 128) ? r.readFloat() : 0, offsetShearY: (fl & 256) ? r.readFloat() : 0, mixRotate: (fl & 512) ? r.readFloat() : 0, mixX: (fl & 1024) ? r.readFloat() : 0, mixY: (fl & 2048) ? r.readFloat() : 0, mixScaleX: (fl & 4096) ? r.readFloat() : 0, mixScaleY: (fl & 8192) ? r.readFloat() : 0, mixShearY: (fl & 16384) ? r.readFloat() : 0 })
      } else {
        const skinRequired = r.readBoolean(), cBones = []
        for (let b = 0, bn = r.readVarInt(true); b < bn; b++) cBones.push(r.readVarInt(true))
        const target = r.readVarInt(true), local = r.readBoolean(), relative = r.readBoolean()
        const offsetRotation = r.readFloat(), offsetX = r.readFloat(), offsetY = r.readFloat(), offsetScaleX = r.readFloat(), offsetScaleY = r.readFloat(), offsetShearY = r.readFloat()
        const mixRotate = r.readFloat(), mixX = r.readFloat(), mixY = is4x ? r.readFloat() : mixX, mixScaleX = r.readFloat(), mixScaleY = is4x ? r.readFloat() : mixScaleX, mixShearY = r.readFloat()
        transformConstraints.push({ name, order, skinRequired, bones: cBones, target, local, relative, offsetRotation, offsetX, offsetY, offsetScaleX, offsetScaleY, offsetShearY, mixRotate, mixX, mixY, mixScaleX, mixScaleY, mixShearY })
      }
    }

    r.stage = "path"
    for (let i = 0, n = r.readVarInt(true); i < n; i++) {
      r.readString(); r.readVarInt(true); r.readBoolean()
      for (let b = 0, bn = r.readVarInt(true); b < bn; b++) r.readVarInt(true)
      r.readVarInt(true)
      if (is42) { const fl = r.readUnsignedByte(); if (fl & 128) r.readFloat(); r.readFloat(); r.readFloat(); r.readFloat(); r.readFloat(); r.readFloat() }
      else { r.readVarInt(true); r.readVarInt(true); r.readVarInt(true); r.readFloat(); r.readFloat(); r.readFloat(); r.readFloat(); r.readFloat(); if (is4x) r.readFloat() }
    }

    if (is42) {
      r.stage = "physics"
      for (let i = 0, n = r.readVarInt(true); i < n; i++) {
        r.readString(); r.readVarInt(true); r.readVarInt(true)
        const fl = r.readUnsignedShort()
        if (fl & 2) r.readFloat(); if (fl & 4) r.readFloat(); if (fl & 8) r.readFloat(); if (fl & 16) r.readFloat(); if (fl & 32) r.readFloat(); if (fl & 64) r.readFloat()
        r.readUnsignedByte(); r.readFloat(); r.readFloat(); r.readFloat(); if (fl & 128) r.readFloat(); r.readFloat(); r.readFloat(); if (fl & 256) r.readFloat()
      }
    }

    r.stage = "skins"
    const skins = []
    const readSkin = (isDefault) => {
      let skinName = "default", sc = 0
      if (isDefault) { sc = r.readVarInt(true); if (sc === 0) return { name: "default", attachments: new Map() } }
      else {
        skinName = r.readStringRef() || ("skin_" + skins.length)
        if (is42 && nonessential) r.readInt32()
        for (let k = 0; k < (is42 ? 5 : 4); k++) { for (let c = 0, cn = r.readVarInt(true); c < cn; c++) r.readVarInt(true) }
        sc = r.readVarInt(true)
      }
      r.stage = "skin:" + skinName
      const attachments = new Map()
      for (let i = 0; i < sc; i++) {
        const slotIndex = r.readVarInt(true), ac = r.readVarInt(true)
        let sm = attachments.get(slotIndex); if (!sm) { sm = new Map(); attachments.set(slotIndex, sm) }
        for (let ii = 0; ii < ac; ii++) { const kn = r.readStringRef() || ("att_" + ii); const att = readBinAttachment(r, slotIndex, kn, nonessential, ver); if (att) sm.set(kn, att) }
      }
      return { name: skinName, attachments }
    }
    skins.push(readSkin(true))
    for (let i = 0, n = r.readVarInt(true); i < n; i++) skins.push(readSkin(false))
    linkMeshes(skins)

    r.stage = "events"
    const events = []
    for (let i = 0, n = r.readVarInt(true); i < n; i++) {
      const name = r.readStringRef() || ("event_" + i), intVal = r.readVarInt(false), floatVal = r.readFloat(), strVal = r.readString() ?? "", audio = r.readString() ?? ""
      if (audio) { r.readFloat(); r.readFloat() }
      events.push({ name, int: intVal, float: floatVal, string: strVal, audio })
    }

    r.stage = "animations"
    const skeleton = { version, x, y, width, height, fps, bones, slots, ikConstraints, transformConstraints, skins, events, animations: [] }
    for (let i = 0, n = r.readVarInt(true); i < n; i++) {
      skeleton.animations.push(readBinAnimation(r, r.readString() || ("anim_" + i), skeleton, ver))
    }
    return skeleton
  } catch (err) {
    const msg = err?.message || String(err)
    if (msg.includes("[v")) throw err
    throw new Error(msg + " [v" + (version || "?") + ", stage=" + r.stage + ", pos=" + r.pos + "/" + r.bytes.byteLength + ", ne=" + (nonessential ? 1 : 0) + "]")
  }
}

function parseJsonCurve(keyframe, channels) {
  const c = keyframe?.curve
  if (c === "stepped") return { type: "stepped" }
  if (Array.isArray(c)) {
    if (c.length >= channels * 4) {
      const beziers = []
      for (let i = 0; i < channels; i++) beziers.push([c[i * 4], c[i * 4 + 1], c[i * 4 + 2], c[i * 4 + 3]])
      return { type: "bezier4x", beziers }
    }
    if (c.length >= 4) return { type: "bezier38", cx1: c[0], cy1: c[1], cx2: c[2], cy2: c[3] }
  }
  if (typeof c === "number") return { type: "bezier38", cx1: c, cy1: Number(keyframe.c2) || 0, cx2: Number(keyframe.c3) || 1, cy2: Number(keyframe.c4) || 1 }
  return { type: "linear" }
}

function parseJsonVertices(rawVerts, vertexCount) {
  if (!Array.isArray(rawVerts) || rawVerts.length === vertexCount * 2) {
    return { weighted: false, worldVerticesLength: vertexCount * 2, vertices: new Float32Array(rawVerts || []) }
  }
  const bones = [], weights = []
  let i = 0
  while (i < rawVerts.length) {
    const bc = Math.round(rawVerts[i++])
    bones.push(bc)
    for (let j = 0; j < bc && i + 3 < rawVerts.length; j++) {
      bones.push(Math.round(rawVerts[i++]))
      weights.push(rawVerts[i++], rawVerts[i++], rawVerts[i++])
    }
  }
  return { weighted: true, worldVerticesLength: vertexCount * 2, bones, weights }
}

export function parseSkeletonJson(doc) {
  const skel = doc?.skeleton || {}
  const version = String(skel.spine || "4.1")
  const blendMap = { normal: 0, additive: 1, multiply: 2, screen: 3 }
  const inheritMap = { normal: 0, onlyTranslation: 1, noRotationOrReflection: 2, noScale: 3, noScaleOrReflection: 4 }

  const boneByName = new Map()
  const bones = (Array.isArray(doc?.bones) ? doc.bones : []).map((b, i) => {
    boneByName.set(b.name, i)
    return {
      index: i, name: b.name || ("bone_" + i), parent: b.parent ? (boneByName.get(b.parent) ?? -1) : -1,
      rotation: Number(b.rotation) || 0, x: Number(b.x) || 0, y: Number(b.y) || 0,
      scaleX: b.scaleX !== undefined ? Number(b.scaleX) : 1, scaleY: b.scaleY !== undefined ? Number(b.scaleY) : 1,
      shearX: Number(b.shearX) || 0, shearY: Number(b.shearY) || 0, length: Number(b.length) || 0,
      inherit: inheritMap[b.inherit || b.transform] ?? 0, skinRequired: Boolean(b.skin),
    }
  })

  const slotByName = new Map()
  const slots = (Array.isArray(doc?.slots) ? doc.slots : []).map((s, i) => {
    slotByName.set(s.name, i)
    return {
      index: i, name: s.name || ("slot_" + i), boneIndex: boneByName.get(s.bone) ?? 0,
      color: rgbaFromHex(s.color, [1, 1, 1, 1]), darkColor: s.dark ? rgbaFromHex(s.dark).slice(0, 3) : null,
      attachmentName: s.attachment ?? null, blendMode: blendMap[s.blend] ?? 0,
    }
  })

  const ikConstraints = (Array.isArray(doc?.ik) ? doc.ik : []).map((c, i) => ({
    name: c.name || ("ik_" + i), order: Number(c.order) || 0, skinRequired: Boolean(c.skin),
    bones: (c.bones || []).map((bn) => boneByName.get(bn) ?? 0), target: boneByName.get(c.target) ?? 0,
    mix: c.mix !== undefined ? Number(c.mix) : 1, softness: Number(c.softness) || 0,
    bendDirection: c.bendPositive === false ? -1 : 1, compress: Boolean(c.compress), stretch: Boolean(c.stretch), uniform: Boolean(c.uniform),
  }))

  const transformConstraints = (Array.isArray(doc?.transform) ? doc.transform : []).map((c, i) => ({
    name: c.name || ("tc_" + i), order: Number(c.order) || 0, skinRequired: Boolean(c.skin),
    bones: (c.bones || []).map((bn) => boneByName.get(bn) ?? 0), target: boneByName.get(c.target) ?? 0,
    local: Boolean(c.local), relative: Boolean(c.relative),
    offsetRotation: Number(c.rotation) || 0, offsetX: Number(c.x) || 0, offsetY: Number(c.y) || 0,
    offsetScaleX: Number(c.scaleX) || 0, offsetScaleY: Number(c.scaleY) || 0, offsetShearY: Number(c.shearY) || 0,
    mixRotate: c.mixRotate !== undefined ? Number(c.mixRotate) : (c.rotateMix !== undefined ? Number(c.rotateMix) : 1),
    mixX: c.mixX !== undefined ? Number(c.mixX) : (c.translateMix !== undefined ? Number(c.translateMix) : 1),
    mixY: c.mixY !== undefined ? Number(c.mixY) : (c.translateMix !== undefined ? Number(c.translateMix) : 1),
    mixScaleX: c.mixScaleX !== undefined ? Number(c.mixScaleX) : (c.scaleMix !== undefined ? Number(c.scaleMix) : 1),
    mixScaleY: c.mixScaleY !== undefined ? Number(c.mixScaleY) : (c.scaleMix !== undefined ? Number(c.scaleMix) : 1),
    mixShearY: c.mixShearY !== undefined ? Number(c.mixShearY) : (c.shearMix !== undefined ? Number(c.shearMix) : 1),
  }))

  const rawSkins = Array.isArray(doc?.skins) ? doc.skins : Object.entries(doc?.skins || {}).map(([name, attachments]) => ({ name, attachments }))
  const skins = rawSkins.map((s) => {
    const attachments = new Map()
    for (const [slotName, attMap] of Object.entries(s.attachments || {})) {
      const slotIndex = slotByName.get(slotName)
      if (slotIndex === undefined || !attMap || typeof attMap !== "object") continue
      const sm = new Map()
      for (const [key, def] of Object.entries(attMap)) {
        const type = def?.type || "region"
        if (type === "region") {
          sm.set(key, { type: "region", name: def.name || key, path: def.path || def.name || key, rotation: Number(def.rotation) || 0, x: Number(def.x) || 0, y: Number(def.y) || 0, scaleX: def.scaleX !== undefined ? Number(def.scaleX) : 1, scaleY: def.scaleY !== undefined ? Number(def.scaleY) : 1, width: Number(def.width) || 32, height: Number(def.height) || 32, color: rgbaFromHex(def.color) })
        } else if (type === "mesh") {
          const uvs = new Float32Array(def.uvs || []), vc = Math.floor(uvs.length / 2)
          sm.set(key, { type: "mesh", name: def.name || key, path: def.path || def.name || key, color: rgbaFromHex(def.color), vertexCount: vc, uvs, triangles: new Uint16Array(def.triangles || []), hullLength: Number(def.hull) || 0, ...parseJsonVertices(def.vertices, vc) })
        } else if (type === "linkedmesh") {
          sm.set(key, { type: "linkedmesh", name: def.name || key, path: def.path || def.name || key, color: rgbaFromHex(def.color), skinName: def.skin || "default", parent: def.parent, inheritTimelines: def.timelines !== false && def.deform !== false, slotIndex })
        }
      }
      attachments.set(slotIndex, sm)
    }
    return { name: s.name || "default", attachments }
  })
  if (!skins.length) skins.push({ name: "default", attachments: new Map() })
  linkMeshes(skins)

  const topEvents = doc?.events && typeof doc.events === "object" ? doc.events : {}
  const events = Object.entries(topEvents).map(([name, def]) => ({ name, int: Number(def?.int) || 0, float: Number(def?.float) || 0, string: typeof def?.string === "string" ? def.string : "", audio: def?.audio || "" }))

  const animations = []
  for (const [animName, body] of Object.entries(doc?.animations || {})) {
    const slotTimelines = [], boneTimelines = [], ikTimelines = [], transformTimelines = [], deformTimelines = [], drawOrder = [], animEvents = []
    let duration = 0
    const touch = (t) => { if (Number.isFinite(t) && t > duration) duration = t }

    for (const [slotName, tl] of Object.entries(body?.slots || {})) {
      const slotIndex = slotByName.get(slotName)
      if (slotIndex === undefined || !tl) continue
      if (Array.isArray(tl.attachment)) {
        const frames = tl.attachment.map((k) => { const t = Number(k.time) || 0; touch(t); return { time: t, name: k.name ?? null } })
        slotTimelines.push({ slotIndex, type: "attachment", frames })
      }
      for (const [kName, kind] of [["rgba", "rgba"], ["color", "rgba"], ["rgb", "rgb"], ["alpha", "alpha"]]) {
        if (!Array.isArray(tl[kName])) continue
        const frames = tl[kName].map((k) => {
          const t = Number(k.time) || 0; touch(t)
          const values = kind === "alpha" ? [Number(k.value) || 0] : rgbaFromHex(k.color)
          return { time: t, values: kind === "rgb" ? values.slice(0, 3) : values, curve: parseJsonCurve(k, values.length) }
        })
        slotTimelines.push({ slotIndex, type: kind, frames })
      }
    }

    for (const [boneName, tl] of Object.entries(body?.bones || {})) {
      const boneIndex = boneByName.get(boneName)
      if (boneIndex === undefined || !tl) continue
      const defs = [
        ["rotate", "rotate", (k) => [Number(k.value ?? k.angle) || 0]],
        ["translate", "translate", (k) => [Number(k.x) || 0, Number(k.y) || 0]],
        ["translatex", "translatex", (k) => [Number(k.value) || 0]],
        ["translatey", "translatey", (k) => [Number(k.value) || 0]],
        ["scale", "scale", (k) => [k.x !== undefined ? Number(k.x) : 1, k.y !== undefined ? Number(k.y) : 1]],
        ["scalex", "scalex", (k) => [k.value !== undefined ? Number(k.value) : 1]],
        ["scaley", "scaley", (k) => [k.value !== undefined ? Number(k.value) : 1]],
        ["shear", "shear", (k) => [Number(k.x) || 0, Number(k.y) || 0]],
        ["shearx", "shearx", (k) => [Number(k.value) || 0]],
        ["sheary", "sheary", (k) => [Number(k.value) || 0]],
      ]
      for (const [prop, kind, readFn] of defs) {
        if (!Array.isArray(tl[prop])) continue
        const frames = tl[prop].map((k) => { const t = Number(k.time) || 0; touch(t); const vals = readFn(k); return { time: t, values: vals, curve: parseJsonCurve(k, vals.length) } })
        boneTimelines.push({ boneIndex, type: kind, frames })
      }
    }

    for (const ev of Array.isArray(body?.events) ? body.events : []) {
      const t = Number(ev?.time) || 0; touch(t)
      const base = topEvents[ev.name] || {}
      const intV = ev.int !== undefined ? Number(ev.int) : Number(base.int)
      const fltV = ev.float !== undefined ? Number(ev.float) : Number(base.float)
      const strV = ev.string !== undefined ? ev.string : (base.string || "")
      animEvents.push({ time: Number(t.toFixed(4)), name: ev.name, ...(Number.isFinite(intV) && intV !== 0 ? { int: Math.trunc(intV) } : {}), ...(Number.isFinite(fltV) && fltV !== 0 ? { float: fltV } : {}), ...(strV ? { string: strV } : {}) })
    }
    animEvents.sort((a, b) => a.time - b.time)
    animations.push({ name: animName, duration: Number(duration.toFixed(4)), slotTimelines, boneTimelines, ikTimelines, transformTimelines, deformTimelines, drawOrder, events: animEvents })
  }

  return { version, x: Number(skel.x) || 0, y: Number(skel.y) || 0, width: Number(skel.width) || 0, height: Number(skel.height) || 0, fps: Number(skel.fps) || 30, bones, slots, ikConstraints, transformConstraints, skins, events, animations }
}
