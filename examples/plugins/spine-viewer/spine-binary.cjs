"use strict"

// Pure-JS binary skeleton (.skel) decoder supporting Spine 3.8, 4.0, 4.1, and 4.2 formats.
// Zero node:* dependencies so it works identically across Desktop, Web, and CLI targets.

const UTF8_DECODER = new TextDecoder("utf-8")

function toUint8Array(input) {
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

  remaining() {
    return this.bytes.byteLength - this.pos
  }

  readByte() {
    this.ensure(1)
    const v = this.view.getInt8(this.pos)
    this.pos += 1
    return v
  }

  readUnsignedByte() {
    this.ensure(1)
    const v = this.bytes[this.pos]
    this.pos += 1
    return v
  }

  readBoolean() {
    return this.readUnsignedByte() !== 0
  }

  readShort() {
    this.ensure(2)
    const v = this.view.getInt16(this.pos, false)
    this.pos += 2
    return v
  }

  readUnsignedShort() {
    this.ensure(2)
    const v = this.view.getUint16(this.pos, false)
    this.pos += 2
    return v
  }

  readInt32() {
    this.ensure(4)
    const v = this.view.getInt32(this.pos, false)
    this.pos += 4
    return v
  }

  readFloat() {
    this.ensure(4)
    const v = this.view.getFloat32(this.pos, false)
    this.pos += 4
    return v
  }

  readVarInt(optimizePositive = true) {
    let b = this.readUnsignedByte()
    let result = b & 0x7f
    if ((b & 0x80) !== 0) {
      b = this.readUnsignedByte()
      result |= (b & 0x7f) << 7
      if ((b & 0x80) !== 0) {
        b = this.readUnsignedByte()
        result |= (b & 0x7f) << 14
        if ((b & 0x80) !== 0) {
          b = this.readUnsignedByte()
          result |= (b & 0x7f) << 21
          if ((b & 0x80) !== 0) {
            b = this.readUnsignedByte()
            result |= (b & 0x7f) << 28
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
      throw new Error("二进制骨骼文件字符串越界（offset=" + this.pos + ", len=" + len + "）")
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
  return [
    ((val >>> 24) & 0xff) / 255,
    ((val >>> 16) & 0xff) / 255,
    ((val >>> 8) & 0xff) / 255,
    (val & 0xff) / 255,
  ]
}

function rgbFromInt(val) {
  return [
    ((val >>> 16) & 0xff) / 255,
    ((val >>> 8) & 0xff) / 255,
    (val & 0xff) / 255,
  ]
}

function parseVersionTuple(versionStr) {
  const m = String(versionStr ?? "").match(/^(\d+)\.(\d+)(?:\.(\d+))?/)
  if (!m) return { major: 0, minor: 0, patch: 0 }
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] || 0) }
}

function readVertices(r, vertexCount, is42) {
  if (!r.readBoolean()) {
    const coords = new Float32Array(vertexCount * 2)
    for (let i = 0; i < vertexCount * 2; i++) coords[i] = r.readFloat()
    return { weighted: false, worldVerticesLength: vertexCount * 2, vertices: coords }
  }
  const bones = []
  const weights = []
  for (let i = 0; i < vertexCount; i++) {
    const boneCount = r.readVarInt(true)
    bones.push(boneCount)
    for (let j = 0; j < boneCount; j++) {
      bones.push(r.readVarInt(true))
      weights.push(r.readFloat(), r.readFloat(), r.readFloat())
    }
  }
  void is42
  return { weighted: true, worldVerticesLength: vertexCount * 2, bones, weights }
}

function readSequence(r) {
  return {
    count: r.readVarInt(true),
    start: r.readVarInt(true),
    digits: r.readVarInt(true),
    setupIndex: r.readVarInt(true),
  }
}

function readAttachment(r, slotIndex, attachmentName, nonessential, ver) {
  const is41 = ver.major === 4 && ver.minor === 1
  const is42 = ver.major === 4 && ver.minor >= 2
  const is4x = ver.major >= 4

  let name = r.readStringRef()
  if (name === null) name = attachmentName

  if (is42) {
    const flags = r.readUnsignedByte()
    const type = flags & 0x07
    if (type === 0) { // Region
      const path = (flags & 8) !== 0 ? r.readStringRef() : name
      const color = (flags & 16) !== 0 ? rgbaFromInt(r.readInt32()) : [1, 1, 1, 1]
      const sequence = (flags & 32) !== 0 ? readSequence(r) : null
      const rotation = (flags & 64) !== 0 ? r.readFloat() : 0
      const x = r.readFloat()
      const y = r.readFloat()
      const scaleX = r.readFloat()
      const scaleY = r.readFloat()
      const width = r.readFloat()
      const height = r.readFloat()
      return { type: "region", name, path: path || name, color, sequence, rotation, x, y, scaleX, scaleY, width, height }
    }
    if (type === 1) { // BoundingBox
      const vertexCount = r.readVarInt(true)
      const verts = readVertices(r, vertexCount, true)
      if (nonessential) r.readInt32()
      return { type: "boundingbox", name, ...verts }
    }
    if (type === 2) { // Mesh
      const path = (flags & 8) !== 0 ? r.readStringRef() : name
      const color = (flags & 16) !== 0 ? rgbaFromInt(r.readInt32()) : [1, 1, 1, 1]
      const sequence = (flags & 32) !== 0 ? readSequence(r) : null
      const hullLength = r.readVarInt(true)
      const vertexCount = r.readVarInt(true)
      const uvs = r.readFloatArray(vertexCount * 2)
      const triCount = r.readVarInt(true)
      const triangles = r.readShortArray(triCount)
      const verts = readVertices(r, vertexCount, true)
      if (nonessential) {
        const edgeCount = r.readVarInt(true)
        r.readShortArray(edgeCount)
        r.readFloat()
        r.readFloat()
      }
      return { type: "mesh", name, path: path || name, color, sequence, hullLength, vertexCount, uvs, triangles, ...verts }
    }
    if (type === 3) { // LinkedMesh
      const path = (flags & 8) !== 0 ? r.readStringRef() : name
      const color = (flags & 16) !== 0 ? rgbaFromInt(r.readInt32()) : [1, 1, 1, 1]
      const sequence = (flags & 32) !== 0 ? readSequence(r) : null
      const inheritTimelines = (flags & 64) !== 0
      const skinIndex = r.readVarInt(true)
      const parent = r.readStringRef()
      if (nonessential) {
        r.readFloat()
        r.readFloat()
      }
      return { type: "linkedmesh", name, path: path || name, color, sequence, inheritTimelines, skinIndex, parent, slotIndex }
    }
    if (type === 4) { // Path
      const closed = (flags & 8) !== 0
      const constantSpeed = (flags & 16) !== 0
      const vertexCount = r.readVarInt(true)
      const verts = readVertices(r, vertexCount, true)
      const lengths = r.readFloatArray(Math.floor(vertexCount / 3))
      if (nonessential) r.readInt32()
      return { type: "path", name, closed, constantSpeed, lengths, ...verts }
    }
    if (type === 5) { // Point
      const rotation = r.readFloat()
      const x = r.readFloat()
      const y = r.readFloat()
      if (nonessential) r.readInt32()
      return { type: "point", name, rotation, x, y }
    }
    if (type === 6) { // Clipping
      const endSlot = r.readVarInt(true)
      const vertexCount = r.readVarInt(true)
      const verts = readVertices(r, vertexCount, true)
      if (nonessential) r.readInt32()
      return { type: "clipping", name, endSlot, ...verts }
    }
    throw new Error("未知的 Spine 4.2 附件类型：" + type)
  }

  // Spine 3.8 / 4.0 / 4.1
  const type = r.readUnsignedByte()
  if (type === 0) { // Region
    const path = r.readStringRef() || name
    const rotation = r.readFloat()
    const x = r.readFloat()
    const y = r.readFloat()
    const scaleX = r.readFloat()
    const scaleY = r.readFloat()
    const width = r.readFloat()
    const height = r.readFloat()
    const color = rgbaFromInt(r.readInt32())
    const sequence = is41 && r.readBoolean() ? readSequence(r) : null
    return { type: "region", name, path, rotation, x, y, scaleX, scaleY, width, height, color, sequence }
  }
  if (type === 1) { // BoundingBox
    const vertexCount = r.readVarInt(true)
    const verts = readVertices(r, vertexCount, false)
    if (nonessential) r.readInt32()
    return { type: "boundingbox", name, ...verts }
  }
  if (type === 2) { // Mesh
    const path = r.readStringRef() || name
    const color = rgbaFromInt(r.readInt32())
    const vertexCount = r.readVarInt(true)
    const uvs = r.readFloatArray(vertexCount * 2)
    const triCount = r.readVarInt(true)
    const triangles = r.readShortArray(triCount)
    const verts = readVertices(r, vertexCount, false)
    const hullLength = r.readVarInt(true)
    const sequence = is41 && r.readBoolean() ? readSequence(r) : null
    if (nonessential) {
      const edgeCount = r.readVarInt(true)
      r.readShortArray(edgeCount)
      r.readFloat()
      r.readFloat()
    }
    return { type: "mesh", name, path, color, vertexCount, uvs, triangles, hullLength, sequence, ...verts }
  }
  if (type === 3) { // LinkedMesh
    const path = r.readStringRef() || name
    const color = rgbaFromInt(r.readInt32())
    const skinName = r.readStringRef()
    const parent = r.readStringRef()
    const inheritTimelines = r.readBoolean()
    const sequence = is41 && r.readBoolean() ? readSequence(r) : null
    if (nonessential) {
      r.readFloat()
      r.readFloat()
    }
    return { type: "linkedmesh", name, path, color, skinName, parent, inheritTimelines, sequence, slotIndex }
  }
  if (type === 4) { // Path
    const closed = r.readBoolean()
    const constantSpeed = r.readBoolean()
    const vertexCount = r.readVarInt(true)
    const verts = readVertices(r, vertexCount, false)
    const lengths = r.readFloatArray(Math.floor(vertexCount / 3))
    if (nonessential) r.readInt32()
    return { type: "path", name, closed, constantSpeed, lengths, ...verts }
  }
  if (type === 5) { // Point
    const rotation = r.readFloat()
    const x = r.readFloat()
    const y = r.readFloat()
    if (nonessential) r.readInt32()
    return { type: "point", name, rotation, x, y }
  }
  if (type === 6) { // Clipping
    const endSlot = r.readVarInt(true)
    const vertexCount = r.readVarInt(true)
    const verts = readVertices(r, vertexCount, false)
    if (nonessential) r.readInt32()
    return { type: "clipping", name, endSlot, ...verts }
  }
  void is4x
  throw new Error("未知的 Spine 附件类型：" + type)
}

function readCurve38(r) {
  const curveType = r.readUnsignedByte()
  if (curveType === 0) return { type: "linear" }
  if (curveType === 1) return { type: "stepped" }
  return { type: "bezier38", cx1: r.readFloat(), cy1: r.readFloat(), cx2: r.readFloat(), cy2: r.readFloat() }
}

function readTimeline4x(r, frameCount, channels) {
  if (frameCount <= 0) return []
  const frames = []
  let time = r.readFloat()
  let vals = new Array(channels)
  for (let c = 0; c < channels; c++) vals[c] = r.readFloat()
  frames.push({ time, values: vals, curve: { type: "linear" } })

  for (let i = 1; i < frameCount; i++) {
    const time2 = r.readFloat()
    const vals2 = new Array(channels)
    for (let c = 0; c < channels; c++) vals2[c] = r.readFloat()
    const curveType = r.readUnsignedByte()
    const prev = frames[i - 1]
    if (curveType === 0) {
      prev.curve = { type: "linear" }
    } else if (curveType === 1) {
      prev.curve = { type: "stepped" }
    } else if (curveType === 2) {
      const beziers = new Array(channels)
      for (let c = 0; c < channels; c++) {
        beziers[c] = [r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()]
      }
      prev.curve = { type: "bezier4x", beziers }
    } else {
      throw new Error("未知曲线类型：" + curveType)
    }
    frames.push({ time: time2, values: vals2, curve: { type: "linear" } })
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
  const frames = []
  const t0 = r.readFloat()
  frames.push({ time: t0, values: readVals(), curve: { type: "linear" } })
  for (let i = 1; i < frameCount; i++) {
    const t = r.readFloat()
    const vals = readVals()
    const curveType = r.readUnsignedByte()
    const prev = frames[i - 1]
    if (curveType === 0) {
      prev.curve = { type: "linear" }
    } else if (curveType === 1) {
      prev.curve = { type: "stepped" }
    } else if (curveType === 2) {
      const beziers = new Array(channels)
      for (let c = 0; c < channels; c++) {
        beziers[c] = [r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()]
      }
      prev.curve = { type: "bezier4x", beziers }
    } else {
      throw new Error("未知颜色曲线类型：" + curveType)
    }
    frames.push({ time: t, values: vals, curve: { type: "linear" } })
  }
  return frames
}

function readAnimation(r, animName, skeleton, ver) {
  const is4x = ver.major >= 4
  const is41Plus = ver.major === 4 && ver.minor >= 1
  const is42 = ver.major === 4 && ver.minor >= 2

  if (is4x) r.readVarInt(true) // numTimelines hint

  const slotTimelines = []
  const boneTimelines = []
  const ikTimelines = []
  const transformTimelines = []
  const deformTimelines = []
  const drawOrder = []
  const events = []
  let duration = 0
  const touchTime = (t) => { if (Number.isFinite(t) && t > duration) duration = t }

  // 1. Slot timelines
  const slotCount = r.readVarInt(true)
  for (let i = 0; i < slotCount; i++) {
    const slotIndex = r.readVarInt(true)
    const tlCount = r.readVarInt(true)
    for (let ii = 0; ii < tlCount; ii++) {
      const type = r.readUnsignedByte()
      const frameCount = r.readVarInt(true)
      if (!is4x) {
        if (type === 0) { // Attachment
          const frames = []
          for (let f = 0; f < frameCount; f++) {
            const time = r.readFloat()
            const name = r.readStringRef()
            touchTime(time)
            frames.push({ time, name })
          }
          slotTimelines.push({ slotIndex, type: "attachment", frames })
        } else if (type === 1) { // Color
          const frames = []
          for (let f = 0; f < frameCount; f++) {
            const time = r.readFloat()
            const values = rgbaFromInt(r.readInt32())
            const curve = f < frameCount - 1 ? readCurve38(r) : { type: "linear" }
            touchTime(time)
            frames.push({ time, values, curve })
          }
          slotTimelines.push({ slotIndex, type: "rgba", frames })
        } else if (type === 2) { // TwoColor
          const frames = []
          for (let f = 0; f < frameCount; f++) {
            const time = r.readFloat()
            const light = rgbaFromInt(r.readInt32())
            const dark = rgbFromInt(r.readInt32())
            const curve = f < frameCount - 1 ? readCurve38(r) : { type: "linear" }
            touchTime(time)
            frames.push({ time, values: [...light, ...dark], curve })
          }
          slotTimelines.push({ slotIndex, type: "rgba2", frames })
        }
      } else {
        if (type === 0) { // Attachment
          const frames = []
          for (let f = 0; f < frameCount; f++) {
            const time = r.readFloat()
            const name = r.readStringRef()
            touchTime(time)
            frames.push({ time, name })
          }
          slotTimelines.push({ slotIndex, type: "attachment", frames })
        } else {
          r.readVarInt(true) // bezierCount
          const kind = type === 1 ? "rgba" : type === 2 ? "rgb" : type === 3 ? "rgba2" : type === 4 ? "rgb2" : "alpha"
          const frames = readColorTimeline4x(r, frameCount, type !== 5, type === 1 || type === 3 || type === 5, type === 3 || type === 4)
          if (frames.length) touchTime(frames[frames.length - 1].time)
          slotTimelines.push({ slotIndex, type: kind, frames })
        }
      }
    }
  }

  // 2. Bone timelines
  const boneCount = r.readVarInt(true)
  for (let i = 0; i < boneCount; i++) {
    const boneIndex = r.readVarInt(true)
    const tlCount = r.readVarInt(true)
    for (let ii = 0; ii < tlCount; ii++) {
      const type = r.readUnsignedByte()
      const frameCount = r.readVarInt(true)
      if (!is4x) {
        const kind = type === 0 ? "rotate" : type === 1 ? "translate" : type === 2 ? "scale" : "shear"
        const channels = type === 0 ? 1 : 2
        const frames = []
        for (let f = 0; f < frameCount; f++) {
          const time = r.readFloat()
          const values = channels === 1 ? [r.readFloat()] : [r.readFloat(), r.readFloat()]
          const curve = f < frameCount - 1 ? readCurve38(r) : { type: "linear" }
          touchTime(time)
          frames.push({ time, values, curve })
        }
        boneTimelines.push({ boneIndex, type: kind, frames })
      } else if (is42 && type === 10) { // BONE_INHERIT (stepped, no bezierCount)
        const frames = []
        for (let f = 0; f < frameCount; f++) {
          const time = r.readFloat()
          const inherit = r.readUnsignedByte()
          touchTime(time)
          frames.push({ time, values: [inherit], curve: { type: "stepped" } })
        }
        boneTimelines.push({ boneIndex, type: "inherit", frames })
      } else {
        r.readVarInt(true) // bezierCount
        const map = [
          ["rotate", 1], ["translate", 2], ["translatex", 1], ["translatey", 1],
          ["scale", 2], ["scalex", 1], ["scaley", 1],
          ["shear", 2], ["shearx", 1], ["sheary", 1],
        ]
        const [kind, channels] = map[type] || ["rotate", 1]
        const frames = readTimeline4x(r, frameCount, channels)
        if (frames.length) touchTime(frames[frames.length - 1].time)
        boneTimelines.push({ boneIndex, type: kind, frames })
      }
    }
  }

  // 3. IK constraint timelines
  r.stage = "anim:" + animName + "/ik"
  const ikCount = r.readVarInt(true)
  for (let i = 0; i < ikCount; i++) {
    const index = r.readVarInt(true)
    const frameCount = r.readVarInt(true)
    if (!is4x) {
      const frames = []
      for (let f = 0; f < frameCount; f++) {
        const time = r.readFloat()
        const mix = r.readFloat()
        const softness = r.readFloat()
        const bendDirection = r.readByte()
        const compress = r.readBoolean()
        const stretch = r.readBoolean()
        const curve = f < frameCount - 1 ? readCurve38(r) : { type: "linear" }
        touchTime(time)
        frames.push({ time, mix, softness, bendDirection, compress, stretch, curve })
      }
      ikTimelines.push({ index, frames })
    } else {
      r.readVarInt(true) // bezierCount
      if (frameCount <= 0) { ikTimelines.push({ index, frames: [] }); continue }
      const frames = []
      if (is42) {
        let flags = r.readUnsignedByte()
        let time = r.readFloat()
        let mix = (flags & 1) !== 0 ? ((flags & 2) !== 0 ? r.readFloat() : 1) : 0
        let softness = (flags & 4) !== 0 ? r.readFloat() : 0
        for (let f = 0; ; f++) {
          frames.push({
            time,
            mix,
            softness,
            bendDirection: (flags & 8) !== 0 ? 1 : -1,
            compress: (flags & 16) !== 0,
            stretch: (flags & 32) !== 0,
            curve: { type: "linear" },
          })
          if (f === frameCount - 1) break
          const flags2 = r.readUnsignedByte()
          const time2 = r.readFloat()
          const mix2 = (flags2 & 1) !== 0 ? ((flags2 & 2) !== 0 ? r.readFloat() : 1) : 0
          const softness2 = (flags2 & 4) !== 0 ? r.readFloat() : 0
          if ((flags & 64) !== 0) {
            frames[f].curve = { type: "stepped" }
          } else if ((flags & 128) !== 0) {
            frames[f].curve = {
              type: "bezier4x",
              beziers: [
                [r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()],
                [r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()],
              ],
            }
          }
          flags = flags2; time = time2; mix = mix2; softness = softness2
        }
      } else {
        let time = r.readFloat()
        let mix = r.readFloat()
        let softness = r.readFloat()
        for (let f = 0; ; f++) {
          const bendDirection = r.readByte()
          const compress = r.readBoolean()
          const stretch = r.readBoolean()
          frames.push({ time, mix, softness, bendDirection, compress, stretch, curve: { type: "linear" } })
          if (f === frameCount - 1) break
          const time2 = r.readFloat()
          const mix2 = r.readFloat()
          const softness2 = r.readFloat()
          const ct = r.readUnsignedByte()
          if (ct === 0) frames[f].curve = { type: "linear" }
          else if (ct === 1) frames[f].curve = { type: "stepped" }
          else if (ct === 2) {
            frames[f].curve = {
              type: "bezier4x",
              beziers: [
                [r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()],
                [r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()],
              ],
            }
          } else {
            throw new Error("未知 IK 曲线类型：" + ct)
          }
          time = time2; mix = mix2; softness = softness2
        }
      }
      if (frames.length) touchTime(frames[frames.length - 1].time)
      ikTimelines.push({ index, frames })
    }
  }

  // 4. Transform constraint timelines
  const transformCount = r.readVarInt(true)
  for (let i = 0; i < transformCount; i++) {
    const index = r.readVarInt(true)
    const frameCount = r.readVarInt(true)
    if (!is4x) {
      const frames = []
      for (let f = 0; f < frameCount; f++) {
        const time = r.readFloat()
        const mixRotate = r.readFloat()
        const mixX = r.readFloat()
        const mixScaleX = r.readFloat()
        const mixShearY = r.readFloat()
        const curve = f < frameCount - 1 ? readCurve38(r) : { type: "linear" }
        touchTime(time)
        frames.push({ time, values: [mixRotate, mixX, mixX, mixScaleX, mixScaleX, mixShearY], curve })
      }
      transformTimelines.push({ index, frames })
    } else {
      r.readVarInt(true) // bezierCount
      const frames = readTimeline4x(r, frameCount, 6)
      if (frames.length) touchTime(frames[frames.length - 1].time)
      transformTimelines.push({ index, frames })
    }
  }

  // 5. Path constraint timelines
  const pathCount = r.readVarInt(true)
  for (let i = 0; i < pathCount; i++) {
    const _index = r.readVarInt(true)
    const tlCount = r.readVarInt(true)
    for (let ii = 0; ii < tlCount; ii++) {
      const type = r.readUnsignedByte()
      const frameCount = r.readVarInt(true)
      if (!is4x) {
        const channels = type === 2 ? 2 : 1
        for (let f = 0; f < frameCount; f++) {
          touchTime(r.readFloat())
          for (let c = 0; c < channels; c++) r.readFloat()
          if (f < frameCount - 1) readCurve38(r)
        }
      } else {
        r.readVarInt(true) // bezierCount
        const channels = type === 2 ? 3 : 1
        const frames = readTimeline4x(r, frameCount, channels)
        if (frames.length) touchTime(frames[frames.length - 1].time)
      }
    }
    void _index
  }

  // 5b. Physics constraint timelines (4.2 only)
  if (is42) {
    const physicsCount = r.readVarInt(true)
    for (let i = 0; i < physicsCount; i++) {
      r.readVarInt(true) // index + 1
      const tlCount = r.readVarInt(true)
      for (let ii = 0; ii < tlCount; ii++) {
        const type = r.readUnsignedByte()
        const frameCount = r.readVarInt(true)
        if (type === 6) { // RESET
          for (let f = 0; f < frameCount; f++) touchTime(r.readFloat())
        } else {
          r.readVarInt(true) // bezierCount
          const frames = readTimeline4x(r, frameCount, 1)
          if (frames.length) touchTime(frames[frames.length - 1].time)
        }
      }
    }
  }

  // 6. Attachment (Deform / Sequence) timelines
  r.stage = "anim:" + animName + "/deform"
  const deformCount = r.readVarInt(true)
  for (let i = 0; i < deformCount; i++) {
    const skinIndex = r.readVarInt(true)
    const dSlotCount = r.readVarInt(true)
    for (let ii = 0; ii < dSlotCount; ii++) {
      const slotIndex = r.readVarInt(true)
      const attCount = r.readVarInt(true)
      for (let iii = 0; iii < attCount; iii++) {
        const attName = r.readStringRef()
        const tlType = is41Plus ? r.readUnsignedByte() : 0
        const frameCount = r.readVarInt(true)
        if (tlType === 1) { // Sequence timeline (4.1+)
          for (let f = 0; f < frameCount; f++) {
            touchTime(r.readFloat())
            r.readInt32() // modeAndIndex
            r.readFloat() // delay
          }
          continue
        }
        if (is4x) r.readVarInt(true) // bezierCount
        if (frameCount <= 0) { deformTimelines.push({ skinIndex, slotIndex, attachmentName: attName, frames: [] }); continue }
        const frames = []
        if (!is4x) {
          for (let f = 0; f < frameCount; f++) {
            const time = r.readFloat()
            const end = r.readVarInt(true)
            const start = end > 0 ? r.readVarInt(true) : 0
            const vertices = end > 0 ? r.readFloatArray(end) : null
            const curve = f < frameCount - 1 ? readCurve38(r) : { type: "linear" }
            touchTime(time)
            frames.push({ time, start, vertices, curve })
          }
        } else {
          let time = r.readFloat()
          for (let f = 0; ; f++) {
            const end = r.readVarInt(true)
            const start = end > 0 ? r.readVarInt(true) : 0
            const vertices = end > 0 ? r.readFloatArray(end) : null
            frames.push({ time, start, vertices, curve: { type: "linear" } })
            if (f === frameCount - 1) break
            const time2 = r.readFloat()
            const ct = r.readUnsignedByte()
            if (ct === 0) frames[f].curve = { type: "linear" }
            else if (ct === 1) frames[f].curve = { type: "stepped" }
            else if (ct === 2) {
              frames[f].curve = {
                type: "bezier4x",
                beziers: [[r.readFloat(), r.readFloat(), r.readFloat(), r.readFloat()]],
              }
            } else {
              throw new Error("未知 Deform 曲线类型：" + ct)
            }
            time = time2
          }
          if (frames.length) touchTime(frames[frames.length - 1].time)
        }
        deformTimelines.push({ skinIndex, slotIndex, attachmentName: attName, frames })
      }
    }
  }

  // 7. Draw order timeline
  r.stage = "anim:" + animName + "/drawOrder"
  const drawOrderCount = r.readVarInt(true)
  for (let i = 0; i < drawOrderCount; i++) {
    const time = r.readFloat()
    const offsetCount = r.readVarInt(true)
    const offsets = []
    for (let ii = 0; ii < offsetCount; ii++) {
      offsets.push({ slotIndex: r.readVarInt(true), offset: r.readVarInt(true) })
    }
    touchTime(time)
    drawOrder.push({ time, offsets })
  }

  // 8. Event timeline
  r.stage = "anim:" + animName + "/events"
  const eventCount = r.readVarInt(true)
  for (let i = 0; i < eventCount; i++) {
    const time = r.readFloat()
    const eventIndex = r.readVarInt(true)
    const eventData = skeleton.events[eventIndex] || { name: "event_" + eventIndex, int: 0, float: 0, string: "", audio: "" }
    const intVal = r.readVarInt(false)
    const floatVal = r.readFloat()
    const hasString = r.readBoolean()
    const strVal = hasString ? (r.readString() ?? "") : (eventData.string ?? "")
    let volume = eventData.volume ?? 1
    let balance = eventData.balance ?? 0
    if (eventData.audio) {
      volume = r.readFloat()
      balance = r.readFloat()
    }
    touchTime(time)
    events.push({
      time: Number(time.toFixed(4)),
      name: eventData.name,
      ...(intVal !== 0 ? { int: intVal } : {}),
      ...(floatVal !== 0 ? { float: Number(floatVal.toFixed(4)) } : {}),
      ...(strVal !== "" ? { string: strVal } : {}),
      volume,
      balance,
    })
  }
  events.sort((a, b) => a.time - b.time)

  return {
    name: animName,
    duration: Number(duration.toFixed(4)),
    slotTimelines,
    boneTimelines,
    ikTimelines,
    transformTimelines,
    deformTimelines,
    drawOrder,
    events,
  }
}

function parseSkeletonBinary(bytes) {
  const r = new BinaryReader(bytes)
  if (r.bytes.byteLength < 16) throw new Error("二进制骨骼文件过短或损坏")

  // Auto-detect Spine 4.x (8-byte hash + version string) vs Spine 3.8 (string hash + version string)
  let hash = ""
  let version = ""
  let detected4x = false
  let nonessential = false
  try {
    r.stage = "header"
    try {
      const low = r.readInt32()
      const high = r.readInt32()
      const maybeVer = r.readString()
      if (typeof maybeVer === "string" && /^4\.\d+/.test(maybeVer)) {
        detected4x = true
        hash = (low >>> 0).toString(16).padStart(8, "0") + (high >>> 0).toString(16).padStart(8, "0")
        version = maybeVer
      }
    } catch {}

    if (!detected4x) {
      r.pos = 0
      hash = r.readString() || ""
      version = r.readString() || ""
    }

    const ver = parseVersionTuple(version)
    if (ver.major < 3 || (ver.major === 3 && ver.minor < 8) || ver.major > 4) {
      throw new Error("不支持的 Spine 二进制版本（检测到「" + (version || "未知") + "」，当前支持 Spine 3.8 / 4.0 / 4.1 / 4.2）")
    }
    const is42 = ver.major === 4 && ver.minor >= 2
    const is4x = ver.major >= 4

    const x = r.readFloat()
    const y = r.readFloat()
    const width = r.readFloat()
    const height = r.readFloat()
    const referenceScale = is42 ? r.readFloat() : 100
    nonessential = r.readBoolean()
    let fps = 30
    let imagesPath = ""
    let audioPath = ""
    if (nonessential) {
      fps = r.readFloat() || 30
      imagesPath = r.readString() || ""
      audioPath = r.readString() || ""
    }

    // String table
    r.stage = "strings"
    const strCount = r.readVarInt(true)
    r.strings = new Array(strCount)
    for (let i = 0; i < strCount; i++) r.strings[i] = r.readString()

    // Bones
    r.stage = "bones"
  const boneCount = r.readVarInt(true)
  const bones = []
  for (let i = 0; i < boneCount; i++) {
    const name = r.readString() || ("bone_" + i)
    const parent = i === 0 ? -1 : r.readVarInt(true)
    const rotation = r.readFloat()
    const bx = r.readFloat()
    const by = r.readFloat()
    const scaleX = r.readFloat()
    const scaleY = r.readFloat()
    const shearX = r.readFloat()
    const shearY = r.readFloat()
    const length = r.readFloat()
    const inherit = is42 ? r.readUnsignedByte() : r.readVarInt(true)
    const skinRequired = r.readBoolean()
    if (nonessential) {
      r.readInt32() // color
      if (is42) {
        r.readString() // icon
        r.readBoolean() // visible
      }
    }
    bones.push({ index: i, name, parent, rotation, x: bx, y: by, scaleX, scaleY, shearX, shearY, length, inherit, skinRequired })
  }

  // Slots
  const slotCount = r.readVarInt(true)
  const slots = []
  for (let i = 0; i < slotCount; i++) {
    const name = r.readString() || ("slot_" + i)
    const boneIndex = r.readVarInt(true)
    const color = rgbaFromInt(r.readInt32())
    const darkInt = r.readInt32()
    const darkColor = darkInt === -1 ? null : rgbFromInt(darkInt)
    const attachmentName = r.readStringRef()
    const blendMode = r.readVarInt(true)
    if (is42 && nonessential) {
      r.readBoolean() // visible
    }
    slots.push({ index: i, name, boneIndex, color, darkColor, attachmentName, blendMode })
  }

  // IK constraints
  const ikCount = r.readVarInt(true)
  const ikConstraints = []
  for (let i = 0; i < ikCount; i++) {
    const name = r.readString() || ("ik_" + i)
    const order = r.readVarInt(true)
    if (is42) {
      const bCount = r.readVarInt(true)
      const cBones = []
      for (let b = 0; b < bCount; b++) cBones.push(r.readVarInt(true))
      const target = r.readVarInt(true)
      const flags = r.readUnsignedByte()
      const skinRequired = (flags & 1) !== 0
      const bendDirection = (flags & 2) !== 0 ? 1 : -1
      const compress = (flags & 4) !== 0
      const stretch = (flags & 8) !== 0
      const uniform = (flags & 16) !== 0
      const mix = (flags & 32) !== 0 ? ((flags & 64) !== 0 ? r.readFloat() : 1) : 0
      const softness = (flags & 128) !== 0 ? r.readFloat() : 0
      ikConstraints.push({ name, order, skinRequired, bones: cBones, target, mix, softness, bendDirection, compress, stretch, uniform })
    } else {
      const skinRequired = r.readBoolean()
      const bCount = r.readVarInt(true)
      const cBones = []
      for (let b = 0; b < bCount; b++) cBones.push(r.readVarInt(true))
      const target = r.readVarInt(true)
      const mix = r.readFloat()
      const softness = r.readFloat()
      const bendDirection = r.readByte()
      const compress = r.readBoolean()
      const stretch = r.readBoolean()
      const uniform = r.readBoolean()
      ikConstraints.push({ name, order, skinRequired, bones: cBones, target, mix, softness, bendDirection, compress, stretch, uniform })
    }
  }

  // Transform constraints
  const transformCount = r.readVarInt(true)
  const transformConstraints = []
  for (let i = 0; i < transformCount; i++) {
    const name = r.readString() || ("transform_" + i)
    const order = r.readVarInt(true)
    if (is42) {
      const bCount = r.readVarInt(true)
      const cBones = []
      for (let b = 0; b < bCount; b++) cBones.push(r.readVarInt(true))
      const target = r.readVarInt(true)
      const flags = r.readUnsignedShort()
      const skinRequired = (flags & 1) !== 0
      const local = (flags & 2) !== 0
      const relative = (flags & 4) !== 0
      const offsetRotation = (flags & 8) !== 0 ? r.readFloat() : 0
      const offsetX = (flags & 16) !== 0 ? r.readFloat() : 0
      const offsetY = (flags & 32) !== 0 ? r.readFloat() : 0
      const offsetScaleX = (flags & 64) !== 0 ? r.readFloat() : 0
      const offsetScaleY = (flags & 128) !== 0 ? r.readFloat() : 0
      const offsetShearY = (flags & 256) !== 0 ? r.readFloat() : 0
      const mixRotate = (flags & 512) !== 0 ? r.readFloat() : 0
      const mixX = (flags & 1024) !== 0 ? r.readFloat() : 0
      const mixY = (flags & 2048) !== 0 ? r.readFloat() : 0
      const mixScaleX = (flags & 4096) !== 0 ? r.readFloat() : 0
      const mixScaleY = (flags & 8192) !== 0 ? r.readFloat() : 0
      const mixShearY = (flags & 16384) !== 0 ? r.readFloat() : 0
      transformConstraints.push({
        name, order, skinRequired, bones: cBones, target, local, relative,
        offsetRotation, offsetX, offsetY, offsetScaleX, offsetScaleY, offsetShearY,
        mixRotate, mixX, mixY, mixScaleX, mixScaleY, mixShearY,
      })
    } else {
      const skinRequired = r.readBoolean()
      const bCount = r.readVarInt(true)
      const cBones = []
      for (let b = 0; b < bCount; b++) cBones.push(r.readVarInt(true))
      const target = r.readVarInt(true)
      const local = r.readBoolean()
      const relative = r.readBoolean()
      const offsetRotation = r.readFloat()
      const offsetX = r.readFloat()
      const offsetY = r.readFloat()
      const offsetScaleX = r.readFloat()
      const offsetScaleY = r.readFloat()
      const offsetShearY = r.readFloat()
      const mixRotate = r.readFloat()
      const mixX = r.readFloat()
      const mixY = is4x ? r.readFloat() : mixX
      const mixScaleX = r.readFloat()
      const mixScaleY = is4x ? r.readFloat() : mixScaleX
      const mixShearY = r.readFloat()
      transformConstraints.push({
        name, order, skinRequired, bones: cBones, target, local, relative,
        offsetRotation, offsetX, offsetY, offsetScaleX, offsetScaleY, offsetShearY,
        mixRotate, mixX, mixY, mixScaleX, mixScaleY, mixShearY,
      })
    }
  }

  // Path constraints
  const pathCount = r.readVarInt(true)
  const pathConstraints = []
  for (let i = 0; i < pathCount; i++) {
    const name = r.readString() || ("path_" + i)
    const order = r.readVarInt(true)
    const skinRequired = r.readBoolean()
    const bCount = r.readVarInt(true)
    const cBones = []
    for (let b = 0; b < bCount; b++) cBones.push(r.readVarInt(true))
    const target = r.readVarInt(true)
    if (is42) {
      const flags = r.readUnsignedByte()
      const positionMode = flags & 1
      const spacingMode = (flags >>> 1) & 3
      const rotateMode = (flags >>> 3) & 3
      const offsetRotation = (flags & 128) !== 0 ? r.readFloat() : 0
      const position = r.readFloat()
      const spacing = r.readFloat()
      const mixRotate = r.readFloat()
      const mixX = r.readFloat()
      const mixY = r.readFloat()
      pathConstraints.push({ name, order, skinRequired, bones: cBones, target, positionMode, spacingMode, rotateMode, offsetRotation, position, spacing, mixRotate, mixX, mixY })
    } else {
      const positionMode = r.readVarInt(true)
      const spacingMode = r.readVarInt(true)
      const rotateMode = r.readVarInt(true)
      const offsetRotation = r.readFloat()
      const position = r.readFloat()
      const spacing = r.readFloat()
      const mixRotate = r.readFloat()
      const mixX = r.readFloat()
      const mixY = is4x ? r.readFloat() : mixX
      pathConstraints.push({ name, order, skinRequired, bones: cBones, target, positionMode, spacingMode, rotateMode, offsetRotation, position, spacing, mixRotate, mixX, mixY })
    }
  }

  // Physics constraints (4.2 only)
  const physicsConstraints = []
  if (is42) {
    const physCount = r.readVarInt(true)
    for (let i = 0; i < physCount; i++) {
      const name = r.readString() || ("physics_" + i)
      const order = r.readVarInt(true)
      const bone = r.readVarInt(true)
      const flags = r.readUnsignedShort()
      const x = (flags & 2) !== 0 ? r.readFloat() : 0
      const y = (flags & 4) !== 0 ? r.readFloat() : 0
      const rotate = (flags & 8) !== 0 ? r.readFloat() : 0
      const scaleX = (flags & 16) !== 0 ? r.readFloat() : 0
      const shearX = (flags & 32) !== 0 ? r.readFloat() : 0
      const limit = (flags & 64) !== 0 ? r.readFloat() : 5000
      r.readUnsignedByte() // step
      const inertia = r.readFloat()
      const strength = r.readFloat()
      const damping = r.readFloat()
      const massInverse = (flags & 128) !== 0 ? r.readFloat() : 1
      const wind = r.readFloat()
      const gravity = r.readFloat()
      const mix = (flags & 256) !== 0 ? r.readFloat() : 1
      physicsConstraints.push({ name, order, bone, x, y, rotate, scaleX, shearX, limit, inertia, strength, damping, massInverse, wind, gravity, mix })
    }
  }

  // Skins
  const skins = []
  const readSkin = (isDefault) => {
    let skinName = "default"
    let sSlotCount = 0
    if (isDefault) {
      sSlotCount = r.readVarInt(true)
      if (sSlotCount === 0) return { name: "default", attachments: new Map() }
    } else {
      skinName = r.readStringRef() || ("skin_" + skins.length)
      if (is42 && nonessential) r.readInt32()
      const bCount = r.readVarInt(true); for (let i = 0; i < bCount; i++) r.readVarInt(true)
      const iCount = r.readVarInt(true); for (let i = 0; i < iCount; i++) r.readVarInt(true)
      const tCount = r.readVarInt(true); for (let i = 0; i < tCount; i++) r.readVarInt(true)
      const pCount = r.readVarInt(true); for (let i = 0; i < pCount; i++) r.readVarInt(true)
      if (is42) {
        const phCount = r.readVarInt(true); for (let i = 0; i < phCount; i++) r.readVarInt(true)
      }
      sSlotCount = r.readVarInt(true)
    }
    const attachments = new Map()
    for (let i = 0; i < sSlotCount; i++) {
      const slotIndex = r.readVarInt(true)
      const attCount = r.readVarInt(true)
      let slotMap = attachments.get(slotIndex)
      if (!slotMap) { slotMap = new Map(); attachments.set(slotIndex, slotMap) }
      for (let ii = 0; ii < attCount; ii++) {
        const keyName = r.readStringRef() || ("att_" + ii)
        const att = readAttachment(r, slotIndex, keyName, nonessential, ver)
        if (att) slotMap.set(keyName, att)
      }
    }
    return { name: skinName, attachments }
  }

  skins.push(readSkin(true))
  const namedSkinCount = r.readVarInt(true)
  for (let i = 0; i < namedSkinCount; i++) skins.push(readSkin(false))

  // Resolve LinkedMesh attachments to their parent mesh geometry
  const skinByName = new Map(skins.map((s) => [s.name, s]))
  for (const skin of skins) {
    for (const [slotIndex, slotMap] of skin.attachments) {
      for (const [attKey, att] of slotMap) {
        if (att.type !== "linkedmesh") continue
        const parentSkin = Number.isInteger(att.skinIndex)
          ? (skins[att.skinIndex] || skins[0])
          : (att.skinName ? (skinByName.get(att.skinName) || skins[0]) : skins[0])
        const parentMesh = parentSkin?.attachments?.get(slotIndex)?.get(att.parent)
        if (parentMesh && parentMesh.type === "mesh") {
          slotMap.set(attKey, {
            ...parentMesh,
            name: att.name,
            path: att.path || att.name,
            color: att.color,
            sequence: att.sequence,
            linkedFrom: { skinName: parentSkin.name, parent: att.parent, inheritTimelines: att.inheritTimelines },
          })
        }
      }
    }
  }

    // Events
    r.stage = "events"
    const eventCount = r.readVarInt(true)
    const events = []
    for (let i = 0; i < eventCount; i++) {
      const name = r.readStringRef() || ("event_" + i)
      const intVal = r.readVarInt(false)
      const floatVal = r.readFloat()
      const stringVal = r.readString() ?? ""
      const audio = r.readString() ?? ""
      let volume = 1
      let balance = 0
      if (audio) {
        volume = r.readFloat()
        balance = r.readFloat()
      }
      events.push({ name, int: intVal, float: floatVal, string: stringVal, audio, volume, balance })
    }

    const skeleton = {
      version,
      hash,
      x,
      y,
      width,
      height,
      referenceScale,
      fps,
      imagesPath,
      audioPath,
      bones,
      slots,
      ikConstraints,
      transformConstraints,
      pathConstraints,
      physicsConstraints,
      skins,
      events,
      animations: [],
    }

    // Animations
    r.stage = "animations"
    const animCount = r.readVarInt(true)
    for (let i = 0; i < animCount; i++) {
      const animName = r.readString() || ("anim_" + i)
      skeleton.animations.push(readAnimation(r, animName, skeleton, ver))
    }

    return skeleton
  } catch (err) {
    const msg = err?.message || String(err)
    if (msg.includes("[v")) throw err
    throw new Error(msg + " [v" + (version || "?") + ", stage=" + r.stage + ", pos=" + r.pos + "/" + r.bytes.byteLength + ", ne=" + (nonessential ? 1 : 0) + "]")
  }
}

module.exports = {
  parseSkeletonBinary,
}
