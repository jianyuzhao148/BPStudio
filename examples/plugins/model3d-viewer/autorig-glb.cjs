"use strict"

// Portable zero-dependency glTF 2.0 (.glb) automatic humanoid Mixamo 22-bone rigger.
// Preserves 100% of original meshes, UVs, normals, PBR materials and textures.

const GLB_MAGIC = 0x46546c67
const CHUNK_JSON = 0x4e4f534a
const CHUNK_BIN = 0x004e4942

const MIXAMO_BONES = [
  { name: "mixamorig:Hips", parent: -1 },          // 0
  { name: "mixamorig:Spine", parent: 0 },          // 1
  { name: "mixamorig:Spine1", parent: 1 },         // 2
  { name: "mixamorig:Spine2", parent: 2 },         // 3
  { name: "mixamorig:Neck", parent: 3 },           // 4
  { name: "mixamorig:Head", parent: 4 },           // 5
  { name: "mixamorig:LeftShoulder", parent: 3 },   // 6
  { name: "mixamorig:LeftArm", parent: 6 },        // 7
  { name: "mixamorig:LeftForeArm", parent: 7 },    // 8
  { name: "mixamorig:LeftHand", parent: 8 },       // 9
  { name: "mixamorig:RightShoulder", parent: 3 },  // 10
  { name: "mixamorig:RightArm", parent: 10 },      // 11
  { name: "mixamorig:RightForeArm", parent: 11 },  // 12
  { name: "mixamorig:RightHand", parent: 12 },     // 13
  { name: "mixamorig:LeftUpLeg", parent: 0 },      // 14
  { name: "mixamorig:LeftLeg", parent: 14 },       // 15
  { name: "mixamorig:LeftFoot", parent: 15 },      // 16
  { name: "mixamorig:LeftToeBase", parent: 16 },   // 17
  { name: "mixamorig:RightUpLeg", parent: 0 },     // 18
  { name: "mixamorig:RightLeg", parent: 18 },      // 19
  { name: "mixamorig:RightFoot", parent: 19 },     // 20
  { name: "mixamorig:RightToeBase", parent: 20 },  // 21
]

const BONE_SEGMENTS = [
  [0, 1], [1, 2], [2, 3], [3, 4], [4, 5],
  [3, 6], [6, 7], [7, 8], [8, 9],
  [3, 10], [10, 11], [11, 12], [12, 13],
  [0, 14], [14, 15], [15, 16], [16, 17],
  [0, 18], [18, 19], [19, 20], [20, 21],
]

function mat4Identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
}

function mat4Multiply(a, b) {
  const out = new Array(16).fill(0)
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row] * b[col * 4 + 0]
        + a[1 * 4 + row] * b[col * 4 + 1]
        + a[2 * 4 + row] * b[col * 4 + 2]
        + a[3 * 4 + row] * b[col * 4 + 3]
    }
  }
  return out
}

function mat4FromTRS(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = q
  const x2 = x + x, y2 = y + y, z2 = z + z
  const xx = x * x2, xy = x * y2, xz = x * z2
  const yy = y * y2, yz = y * z2, zz = z * z2
  const wx = w * x2, wy = w * y2, wz = w * z2
  const [sx, sy, sz] = s
  return [
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    t[0], t[1], t[2], 1,
  ]
}

function nodeLocalMatrix(node) {
  if (Array.isArray(node?.matrix) && node.matrix.length === 16) return node.matrix.slice()
  return mat4FromTRS(node?.translation, node?.rotation, node?.scale)
}

function transformPoint(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ]
}

function computeNodeWorldMatrices(gltf) {
  const nodes = gltf.nodes ?? []
  const parentOf = new Array(nodes.length).fill(-1)
  nodes.forEach((n, idx) => {
    for (const c of n?.children ?? []) {
      if (Number.isInteger(c) && c >= 0 && c < nodes.length) parentOf[c] = idx
    }
  })
  const cache = new Array(nodes.length).fill(null)
  const visit = (idx) => {
    if (cache[idx]) return cache[idx]
    const local = nodeLocalMatrix(nodes[idx])
    const p = parentOf[idx]
    cache[idx] = p >= 0 ? mat4Multiply(visit(p), local) : local
    return cache[idx]
  }
  for (let i = 0; i < nodes.length; i++) visit(i)
  return { worldMatrices: cache, parentOf }
}

function parseGlb(inputBytes) {
  const bytes = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes)
  if (bytes.byteLength < 20) throw new Error("无效的 GLB 文件：文件过小")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0, true) !== GLB_MAGIC) throw new Error("自动绑骨仅支持二进制 glTF 2.0 (.glb) 文件")
  if (view.getUint32(4, true) !== 2) throw new Error("仅支持 glTF 2.0 格式的 .glb 文件")

  let offset = 12
  let json = null
  let bin = new Uint8Array(0)
  while (offset + 8 <= bytes.byteLength) {
    const chunkLen = view.getUint32(offset, true)
    const chunkType = view.getUint32(offset + 4, true)
    const start = offset + 8
    const end = Math.min(bytes.byteLength, start + chunkLen)
    if (chunkType === CHUNK_JSON) {
      const text = new TextDecoder("utf-8").decode(bytes.subarray(start, end))
      json = JSON.parse(text)
    } else if (chunkType === CHUNK_BIN) {
      bin = bytes.slice(start, end)
    }
    offset = start + chunkLen
  }
  if (!json || typeof json !== "object") throw new Error("GLB 文件缺少 JSON 块")
  return { json, bin }
}

function packGlb(json, binBytes) {
  const jsonBytesRaw = new TextEncoder().encode(JSON.stringify(json))
  const jsonPad = (4 - (jsonBytesRaw.byteLength % 4)) % 4
  const jsonLen = jsonBytesRaw.byteLength + jsonPad
  const binPad = (4 - (binBytes.byteLength % 4)) % 4
  const binLen = binBytes.byteLength + binPad
  const totalLen = 12 + 8 + jsonLen + 8 + binLen
  const out = new Uint8Array(totalLen)
  const view = new DataView(out.buffer)
  view.setUint32(0, GLB_MAGIC, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, totalLen, true)
  view.setUint32(12, jsonLen, true)
  view.setUint32(16, CHUNK_JSON, true)
  out.set(jsonBytesRaw, 20)
  for (let i = 0; i < jsonPad; i++) out[20 + jsonBytesRaw.byteLength + i] = 0x20
  const binHeader = 20 + jsonLen
  view.setUint32(binHeader, binLen, true)
  view.setUint32(binHeader + 4, CHUNK_BIN, true)
  out.set(binBytes, binHeader + 8)
  return out
}

function readPositionAccessor(gltf, bin, accessorIndex) {
  const acc = gltf.accessors?.[accessorIndex]
  if (!acc || acc.type !== "VEC3" || acc.componentType !== 5126) {
    throw new Error("不支持的顶点 POSITION 缓冲格式（需 FLOAT VEC3）")
  }
  const bv = gltf.bufferViews?.[acc.bufferView]
  if (!bv) throw new Error("GLB 缺少 POSITION bufferView")
  const baseOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  const stride = bv.byteStride && bv.byteStride >= 12 ? bv.byteStride : 12
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const out = new Float32Array(acc.count * 3)
  for (let i = 0; i < acc.count; i++) {
    const pos = baseOffset + i * stride
    out[i * 3 + 0] = view.getFloat32(pos, true)
    out[i * 3 + 1] = view.getFloat32(pos + 4, true)
    out[i * 3 + 2] = view.getFloat32(pos + 8, true)
  }
  return out
}

function fitMixamoSkeleton(worldPositions) {
  const n = worldPositions.length / 3
  if (n < 12) throw new Error("3D 网格顶点数过少，无法自动拟合人形骨骼")

  let minX = Infinity, maxX = -Infinity
  let minY = Infinity, maxY = -Infinity
  let minZ = Infinity, maxZ = -Infinity
  let sumX = 0, sumZ = 0
  for (let i = 0; i < worldPositions.length; i += 3) {
    const x = worldPositions[i], y = worldPositions[i + 1], z = worldPositions[i + 2]
    if (x < minX) minX = x; if (x > maxX) maxX = x
    if (y < minY) minY = y; if (y > maxY) maxY = y
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
    sumX += x; sumZ += z
  }
  const H = Math.max(1e-4, maxY - minY)
  const cx = (minX + maxX) * 0.5
  const cz = sumZ / n

  // 64 horizontal slices for anatomical feature detection (supports realistic 8-head through chibi 2.5-head)
  const SLICES = 64
  const slices = Array.from({ length: SLICES }, () => ({
    minX: Infinity, maxX: -Infinity,
    minZ: Infinity, maxZ: -Infinity,
    centerMinZ: Infinity, centerMaxZ: -Infinity,
    sumZ: 0, count: 0, centerHits: 0, leftHits: 0, rightHits: 0,
  }))
  const gapHalf = Math.max(0.012 * H, (maxX - minX) * 0.022)
  const centerBandHalf = 0.065 * H
  for (let i = 0; i < worldPositions.length; i += 3) {
    const x = worldPositions[i], y = worldPositions[i + 1], z = worldPositions[i + 2]
    const sIdx = Math.min(SLICES - 1, Math.max(0, Math.floor(((y - minY) / H) * SLICES)))
    const s = slices[sIdx]
    if (x < s.minX) s.minX = x
    if (x > s.maxX) s.maxX = x
    if (z < s.minZ) s.minZ = z
    if (z > s.maxZ) s.maxZ = z
    if (Math.abs(x - cx) <= centerBandHalf) {
      if (z < s.centerMinZ) s.centerMinZ = z
      if (z > s.centerMaxZ) s.centerMaxZ = z
    }
    s.sumZ += z
    s.count++
    if (Math.abs(x - cx) <= gapHalf) s.centerHits++
    else if (x > cx + gapHalf) s.leftHits++
    else s.rightHits++
  }

  // Fill sparse/empty slices (e.g. low-poly meshes) via nearest-neighbor interpolation for smooth profiling
  const rawWidthX = slices.map((s) => (s.count >= 2 && Number.isFinite(s.minX) ? s.maxX - s.minX : NaN))
  const rawCenterDepthZ = slices.map((s) => {
    if (Number.isFinite(s.centerMinZ) && Number.isFinite(s.centerMaxZ)) return s.centerMaxZ - s.centerMinZ
    if (s.count >= 2 && Number.isFinite(s.minZ)) return s.maxZ - s.minZ
    return NaN
  })
  const interpolateSeries = (arr) => {
    const out = arr.slice()
    for (let i = 0; i < out.length; i++) {
      if (Number.isFinite(out[i])) continue
      let l = i - 1
      while (l >= 0 && !Number.isFinite(out[l])) l--
      let r = i + 1
      while (r < out.length && !Number.isFinite(out[r])) r++
      if (l >= 0 && r < out.length) out[i] = out[l] + ((out[r] - out[l]) * (i - l)) / (r - l)
      else if (l >= 0) out[i] = out[l]
      else if (r < out.length) out[i] = out[r]
      else out[i] = 0
    }
    // 3-tap smoothing
    return out.map((v, i) => {
      const prev = out[Math.max(0, i - 1)]
      const next = out[Math.min(out.length - 1, i + 1)]
      return prev * 0.25 + v * 0.5 + next * 0.25
    })
  }
  const smoothWidthX = interpolateSeries(rawWidthX)
  const smoothCenterDepthZ = interpolateSeries(rawCenterDepthZ)

  // Detect crotch Y BOTTOM-UP: trace contiguous separated-legs region from ankles upward until torso/pelvis closes
  let yCrotch = minY + 0.44 * H
  let sawLegSplit = false
  let lastSplitSlice = -1
  let solidRun = 0
  const crotchStart = Math.floor(0.06 * SLICES)
  const crotchLimit = Math.floor(0.56 * SLICES)
  for (let sIdx = crotchStart; sIdx <= crotchLimit; sIdx++) {
    const s = slices[sIdx]
    if (s.count < 4) continue
    const isSplit = s.leftHits >= 2 && s.rightHits >= 2 && s.centerHits <= Math.max(1, s.count * 0.04)
    if (isSplit) {
      sawLegSplit = true
      lastSplitSlice = sIdx
      solidRun = 0
    } else if (sawLegSplit) {
      solidRun++
      if (solidRun >= 2) break
    }
  }
  if (lastSplitSlice >= crotchStart) {
    yCrotch = minY + ((lastSplitSlice + 1.0) / SLICES) * H
    yCrotch = Math.min(minY + 0.54 * H, Math.max(minY + 0.22 * H, yCrotch))
  }

  // Detect head peak in [0.68, 0.96] via centerline Z-depth (robust even with hanging anime hair)
  let headPeakIdx = Math.floor(0.88 * SLICES)
  let bestHeadScore = -1
  for (let sIdx = Math.floor(0.68 * SLICES); sIdx <= Math.floor(0.96 * SLICES); sIdx++) {
    const score = smoothCenterDepthZ[sIdx]
    if (score >= bestHeadScore) {
      bestHeadScore = score
      headPeakIdx = sIdx
    }
  }

  // If wide T-Pose / horizontal arms exist (widthX > 0.55 * H), the neck sits directly above them
  let tPoseArmMaxIdx = -1
  for (let sIdx = Math.floor(0.55 * SLICES); sIdx <= Math.floor(0.88 * SLICES); sIdx++) {
    if (rawWidthX[sIdx] > 0.55 * H) tPoseArmMaxIdx = sIdx
  }

  // Detect neck Y below head peak: pinch in both centerline Z-depth and horizontal width
  const neckMinIdx = Math.max(
    Math.floor(((yCrotch - minY) / H + 0.22) * SLICES),
    Math.floor(0.52 * SLICES),
    headPeakIdx - Math.floor(0.28 * SLICES),
    tPoseArmMaxIdx >= 0 ? Math.min(Math.floor(0.90 * SLICES), tPoseArmMaxIdx + 1) : 0,
  )
  const neckMaxIdx = Math.max(neckMinIdx, headPeakIdx - Math.floor(0.03 * SLICES))
  let yNeck = minY + Math.min(0.86, Math.max(0.60, ((neckMinIdx + neckMaxIdx) * 0.5) / SLICES)) * H
  let bestNeckScore = Infinity
  for (let sIdx = neckMinIdx; sIdx <= neckMaxIdx; sIdx++) {
    // Cap widthX at 0.45*H so wide T-Pose arms below neck never distort neck pinch score
    const wClamped = Math.min(smoothWidthX[sIdx], 0.45 * H)
    const neckScore = smoothCenterDepthZ[sIdx] * 0.55 + wClamped * 0.45
    if (neckScore < bestNeckScore) {
      bestNeckScore = neckScore
      yNeck = minY + ((sIdx + 0.5) / SLICES) * H
    }
  }

  // Derive all torso landmarks proportionally from torsoH = yNeck - yCrotch (works identically for 2.5-head chibi and 8-head realistic)
  const torsoH = Math.max(0.20 * H, yNeck - yCrotch)
  const yHips = yCrotch + 0.22 * torsoH
  const yShoulder = yNeck - 0.14 * torsoH
  const ySpine = yHips + (yNeck - yHips) * 0.24
  const ySpine1 = yHips + (yNeck - yHips) * 0.50
  const ySpine2 = yHips + (yNeck - yHips) * 0.74
  const yHead = Math.min(maxY - 0.04 * H, yNeck + (maxY - yNeck) * 0.46)

  // Measure horizontal arm reach strictly below neck (excludes hanging hair above neck)
  const armTopY = yNeck - 0.04 * torsoH
  const armBotY = Math.max(minY + 0.20 * H, yCrotch - 0.02 * H)
  let maxSideReach = 0
  for (let i = 0; i < worldPositions.length; i += 3) {
    const x = worldPositions[i], y = worldPositions[i + 1]
    if (y >= armBotY && y <= armTopY) {
      const dx = Math.abs(x - cx)
      if (dx > maxSideReach) maxSideReach = dx
    }
  }
  const isSteepAPose = maxSideReach <= 0.28 * H

  // Estimate torso ribcage half-width (in steep A-Pose arms sit alongside torso so cap relative to torsoH)
  const torsoWidths = []
  for (let sIdx = Math.floor(((yHips - minY) / H) * SLICES); sIdx <= Math.floor(((ySpine1 - minY) / H) * SLICES); sIdx++) {
    const s = slices[Math.min(SLICES - 1, Math.max(0, sIdx))]
    if (s.count >= 4) torsoWidths.push((s.maxX - s.minX) * 0.5)
  }
  torsoWidths.sort((a, b) => a - b)
  const medianHalfW = torsoWidths.length ? torsoWidths[Math.floor(torsoWidths.length * 0.35)] : 0.11 * H
  const torsoHalfW = isSteepAPose
    ? Math.min(0.115 * H, Math.max(0.075 * H, Math.min(medianHalfW * 0.65, torsoH * 0.30)))
    : Math.min(0.16 * H, Math.max(0.085 * H, medianHalfW * 0.85))

  // Measure spine Z center at each torso band
  const zAtBand = (yTarget, halfSpan = 0.035 * H) => {
    let sum = 0, cnt = 0
    for (let i = 0; i < worldPositions.length; i += 3) {
      const x = worldPositions[i], y = worldPositions[i + 1], z = worldPositions[i + 2]
      if (Math.abs(y - yTarget) <= halfSpan && Math.abs(x - cx) <= torsoHalfW * 1.05) {
        sum += z; cnt++
      }
    }
    return cnt ? sum / cnt : cz
  }

  const zHips = zAtBand(yHips)
  const zSpine = zAtBand(ySpine)
  const zSpine1 = zAtBand(ySpine1)
  const zSpine2 = zAtBand(ySpine2)
  const zNeck = zAtBand(yNeck, 0.025 * H)
  const zHead = zAtBand(yHead, 0.05 * H)

  // Fit arms on +X (Left) and -X (Right) supporting T-Pose, 45° A-Pose, and steep relaxed A-Pose
  const fitArm = (sign) => {
    const shoulderX = torsoHalfW * 0.55
    const upperArmX = torsoHalfW * 1.02
    const yUpperArm = yShoulder - 0.04 * torsoH
    const shoulder = [cx + sign * shoulderX, yShoulder, zSpine2]

    const armPts = []
    let sideReach = upperArmX + 0.06 * H
    for (let i = 0; i < worldPositions.length; i += 3) {
      const x = worldPositions[i], y = worldPositions[i + 1], z = worldPositions[i + 2]
      const dx = (x - cx) * sign
      if (dx > upperArmX * 0.85 && y >= armBotY && y <= armTopY) {
        armPts.push([dx, y, z])
        if (dx > sideReach) sideReach = dx
      }
    }
    if (armPts.length >= 12) {
      armPts.sort((a, b) => a[0] - b[0])
      sideReach = armPts[Math.min(armPts.length - 1, Math.floor(armPts.length * 0.985))][0]
    }

    const zAtUpper = (() => {
      let sz = 0, cnt = 0
      for (const [dx, y, z] of armPts) {
        if (Math.abs(y - yUpperArm) <= 0.04 * H && dx <= upperArmX + 0.05 * H) { sz += z; cnt++ }
      }
      return cnt ? sz / cnt : zSpine2
    })()
    const upperArm = [cx + sign * upperArmX, yUpperArm, zAtUpper]

    let hand
    let foreArm
    if (isSteepAPose) {
      // Arms hang downward beside torso: find lowest outer-contour cluster (hands sit near max reach & lowest arm height)
      const outerThresh = Math.max(upperArmX + 0.02 * H, sideReach * 0.82)
      const outerPts = armPts.filter(([dx, y]) => dx >= outerThresh && y <= yUpperArm - 0.15 * torsoH)
      let handY = Math.max(yCrotch + 0.08 * torsoH, yUpperArm - 0.62 * torsoH)
      let handDx = Math.max(upperArmX + 0.03 * H, sideReach - 0.024 * H)
      let handZ = zSpine
      if (outerPts.length >= 6) {
        outerPts.sort((a, b) => a[1] - b[1])
        // Hands sit just above the lowest outer-silhouette fingertips (~18th percentile Y)
        const lowBandEnd = Math.max(3, Math.floor(outerPts.length * 0.30))
        let sy = 0, sdx = 0, sz = 0
        for (let k = 0; k < lowBandEnd; k++) {
          sdx += outerPts[k][0]; sy += outerPts[k][1]; sz += outerPts[k][2]
        }
        handY = Math.min(yUpperArm - 0.35 * torsoH, Math.max(yCrotch + 0.04 * H, sy / lowBandEnd + 0.015 * H))
        handDx = Math.max(upperArmX + 0.025 * H, Math.min(sideReach - 0.015 * H, (sdx / lowBandEnd) - 0.012 * H))
        handZ = sz / lowBandEnd
      }
      hand = [cx + sign * handDx, handY, handZ]
      // Elbow midway from upperArm to hand, snapped smoothly to local outer-arm contour
      const midY = upperArm[1] + (hand[1] - upperArm[1]) * 0.50
      const midDxFallback = upperArmX + (handDx - upperArmX) * 0.52
      let eDx = 0, eZ = 0, eCnt = 0
      const midSliceMax = armPts.reduce((m, [dx, y]) => (Math.abs(y - midY) <= 0.035 * H ? Math.max(m, dx) : m), 0)
      for (const [dx, y, z] of armPts) {
        if (Math.abs(y - midY) <= 0.035 * H && dx >= Math.max(upperArmX, midSliceMax - 0.04 * H)) {
          eDx += dx; eZ += z; eCnt++
        }
      }
      const elbowDx = eCnt ? Math.max(upperArmX, Math.min(handDx, eDx / eCnt - 0.01 * H)) : midDxFallback
      const elbowZ = eCnt ? eZ / eCnt : (upperArm[2] + hand[2]) * 0.5
      foreArm = [cx + sign * elbowDx, midY, elbowZ]
    } else {
      const sampleArmAt = (frac, fallbackY) => {
        const targetDx = upperArmX + (sideReach - upperArmX) * frac
        const band = Math.max(0.035 * H, (sideReach - upperArmX) * 0.18)
        let sy = 0, sz = 0, cnt = 0
        for (const [dx, y, z] of armPts) {
          if (Math.abs(dx - targetDx) <= band) { sy += y; sz += z; cnt++ }
        }
        return [cx + sign * targetDx, cnt ? sy / cnt : fallbackY, cnt ? sz / cnt : zSpine2]
      }
      foreArm = sampleArmAt(0.46, yUpperArm - 0.02 * H)
      hand = sampleArmAt(0.84, foreArm[1] - 0.02 * H)
    }
    return { shoulder, upperArm, foreArm, hand }
  }

  const leftArm = fitArm(1)
  const rightArm = fitArm(-1)

  // Fit legs (+X Left, -X Right)
  const fitLeg = (sign) => {
    const sampleLegAt = (yTarget, fallbackDx) => {
      const band = Math.max(0.03 * H, (yCrotch - minY) * 0.14)
      let sx = 0, sz = 0, cnt = 0
      for (let i = 0; i < worldPositions.length; i += 3) {
        const x = worldPositions[i], y = worldPositions[i + 1], z = worldPositions[i + 2]
        if (Math.abs(y - yTarget) <= band && (x - cx) * sign >= 0 && Math.abs(x - cx) <= torsoHalfW * 1.6) {
          sx += x; sz += z; cnt++
        }
      }
      return [cnt ? sx / cnt : cx + sign * fallbackDx, yTarget, cnt ? sz / cnt : zHips]
    }
    const legH = Math.max(0.15 * H, yCrotch - minY)
    const upLegY = Math.min(yHips - 0.015 * H, yCrotch + 0.02 * H)
    const upLeg = sampleLegAt(upLegY, torsoHalfW * 0.52)
    // Keep hip socket slightly below yHips and symmetrically tucked inside thigh width
    upLeg[1] = upLegY
    const knee = sampleLegAt(minY + legH * 0.54, torsoHalfW * 0.55)
    const foot = sampleLegAt(minY + Math.max(0.03 * H, legH * 0.14), torsoHalfW * 0.58)
    // Toe extends forward along +Z (Mixamo characters face +Z)
    let toeZ = foot[2] + 0.065 * H
    let bestZ = -Infinity
    for (let i = 0; i < worldPositions.length; i += 3) {
      const x = worldPositions[i], y = worldPositions[i + 1], z = worldPositions[i + 2]
      if (y <= minY + 0.07 * H && (x - cx) * sign >= 0 && z > bestZ) bestZ = z
    }
    if (Number.isFinite(bestZ) && bestZ > foot[2] + 0.015 * H) toeZ = bestZ
    const toe = [foot[0], minY + 0.012 * H, toeZ]
    return { upLeg, knee, foot, toe }
  }

  const leftLeg = fitLeg(1)
  const rightLeg = fitLeg(-1)

  const positions = [
    [cx, yHips, zHips],      // 0 Hips
    [cx, ySpine, zSpine],    // 1 Spine
    [cx, ySpine1, zSpine1],  // 2 Spine1
    [cx, ySpine2, zSpine2],  // 3 Spine2
    [cx, yNeck, zNeck],      // 4 Neck
    [cx, yHead, zHead],      // 5 Head
    leftArm.shoulder,        // 6 LeftShoulder
    leftArm.upperArm,        // 7 LeftArm
    leftArm.foreArm,         // 8 LeftForeArm
    leftArm.hand,            // 9 LeftHand
    rightArm.shoulder,       // 10 RightShoulder
    rightArm.upperArm,       // 11 RightArm
    rightArm.foreArm,        // 12 RightForeArm
    rightArm.hand,           // 13 RightHand
    leftLeg.upLeg,           // 14 LeftUpLeg
    leftLeg.knee,            // 15 LeftLeg
    leftLeg.foot,            // 16 LeftFoot
    leftLeg.toe,             // 17 LeftToeBase
    rightLeg.upLeg,          // 18 RightUpLeg
    rightLeg.knee,           // 19 RightLeg
    rightLeg.foot,           // 20 RightFoot
    rightLeg.toe,            // 21 RightToeBase
  ]

  // Measure detected arm drop angle (degrees below horizontal) for metadata diagnostics
  const ldx = leftArm.hand[0] - leftArm.upperArm[0]
  const ldy = leftArm.hand[1] - leftArm.upperArm[1]
  const armAngleDeg = Math.round((Math.atan2(-ldy, Math.max(1e-4, Math.abs(ldx))) * 180) / Math.PI)

  return {
    positions,
    bounds: { minX, maxX, minY, maxY, minZ, maxZ, height: H, centerX: cx, torsoHalfW, yCrotch, yNeck, isSteepAPose },
    detectedPose: armAngleDeg > 18 ? "A-Pose (" + armAngleDeg + "°)" : "T-Pose (" + armAngleDeg + "°)",
  }
}

function distToSegmentSq(px, py, pz, a, b) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2]
  const apx = px - a[0], apy = py - a[1], apz = pz - a[2]
  const lenSq = abx * abx + aby * aby + abz * abz
  const t = lenSq > 1e-8 ? Math.max(0, Math.min(1, (apx * abx + apy * aby + apz * abz) / lenSq)) : 0
  const dx = apx - abx * t, dy = apy - aby * t, dz = apz - abz * t
  return { distSq: dx * dx + dy * dy + dz * dz, t }
}

function computeSkinWeights(worldPositions, fit) {
  const { positions, bounds } = fit
  const { height: H, centerX: cx, torsoHalfW, yCrotch, yNeck, isSteepAPose } = bounds
  const vertCount = worldPositions.length / 3
  const jointsOut = new Uint16Array(vertCount * 4)
  const weightsOut = new Float32Array(vertCount * 4)

  // Segment bone assignments: each segment [p, c] drives parent bone p (smoothly blending toward c near tip)
  const eps = Math.pow(0.014 * H, 2)
  const extendTip = (from, to, len) => {
    const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2]
    const d = Math.hypot(dx, dy, dz) || 1
    return [to[0] + (dx / d) * len, to[1] + (dy / d) * len, to[2] + (dz / d) * len]
  }
  const headTip = [positions[5][0], bounds.maxY, positions[5][2]]
  const lHandTip = extendTip(positions[8], positions[9], 0.085 * H)
  const rHandTip = extendTip(positions[12], positions[13], 0.085 * H)

  const capsules = [
    ...BONE_SEGMENTS.map(([p, c]) => ({ bone: p, a: positions[p], b: positions[c] })),
    { bone: 5, a: positions[5], b: headTip },
    { bone: 9, a: positions[9], b: lHandTip },
    { bone: 13, a: positions[13], b: rHandTip },
  ]

  const isLeftArmBone = (b) => b >= 6 && b <= 9
  const isRightArmBone = (b) => b >= 10 && b <= 13
  const isLeftLegBone = (b) => b >= 14 && b <= 17
  const isRightLegBone = (b) => b >= 18 && b <= 21
  const lUpperX = Math.abs(positions[7][0] - cx)
  const lHandX = Math.abs(positions[9][0] - cx)
  const armTopY = positions[7][1]
  const armBotY = Math.min(positions[9][1], positions[13][1])

  for (let v = 0; v < vertCount; v++) {
    const px = worldPositions[v * 3]
    const py = worldPositions[v * 3 + 1]
    const pz = worldPositions[v * 3 + 2]
    const absX = Math.abs(px - cx)

    const isLeftSide = px >= cx
    const aboveNeck = py > yNeck + 0.012 * H
    // In steep A-Pose, linearly track the inner gap between torso/skirt and hanging arms
    let torsoArmSplitX = torsoHalfW * 0.90
    if (isSteepAPose && py <= armTopY && py >= armBotY - 0.10 * H) {
      const t = Math.max(0, Math.min(1, (armTopY - py) / Math.max(1e-4, armTopY - armBotY)))
      const armCenterX = lUpperX + (lHandX - lUpperX) * t
      torsoArmSplitX = Math.max(torsoHalfW * 0.92, armCenterX - 0.028 * H)
    }
    const onOuterArm = isSteepAPose
      && absX > torsoArmSplitX + 0.014 * H
      && py >= armBotY - 0.10 * H
      && py <= yNeck
    const inLegs = !onOuterArm && py < yCrotch + 0.015 * H
    const inTorsoCore = !onOuterArm && absX < torsoArmSplitX && py < positions[6][1] - 0.02 * H

    const scores = new Float64Array(MIXAMO_BONES.length)
    for (const cap of capsules) {
      const b = cap.bone
      // Anatomical barriers prevent cross-limb bleeding (hair<->arm, left<->right leg, hanging hand<->skirt/hip/spine)
      if (aboveNeck && b !== 4 && b !== 5) continue
      if (inLegs) {
        if (isLeftSide && isRightLegBone(b)) continue
        if (!isLeftSide && isLeftLegBone(b)) continue
        if (isLeftArmBone(b) || isRightArmBone(b)) continue
      }
      if (inTorsoCore && (b === 7 || b === 8 || b === 9 || b === 11 || b === 12 || b === 13)) continue
      if (onOuterArm && (b <= 5 || isLeftLegBone(b) || isRightLegBone(b))) continue
      if (px < cx - 0.02 * H && (isLeftArmBone(b) || isLeftLegBone(b))) continue
      if (px > cx + 0.02 * H && (isRightArmBone(b) || isRightLegBone(b))) continue

      const { distSq } = distToSegmentSq(px, py, pz, cap.a, cap.b)
      const w = 1.0 / Math.pow(distSq + eps, 2.2)
      if (w > scores[b]) scores[b] = w
    }

    // Pick top 4 bone weights
    const topIdx = [0, 0, 0, 0]
    const topVal = [0, 0, 0, 0]
    for (let b = 0; b < MIXAMO_BONES.length; b++) {
      const val = scores[b]
      if (val <= topVal[3]) continue
      let slot = 3
      while (slot > 0 && val > topVal[slot - 1]) {
        topVal[slot] = topVal[slot - 1]
        topIdx[slot] = topIdx[slot - 1]
        slot--
      }
      topVal[slot] = val
      topIdx[slot] = b
    }

    let sum = topVal[0] + topVal[1] + topVal[2] + topVal[3]
    if (sum <= 0) {
      topIdx[0] = 0; topVal[0] = 1; sum = 1
    }
    const base = v * 4
    for (let k = 0; k < 4; k++) {
      jointsOut[base + k] = topVal[k] > 0 ? topIdx[k] : 0
      weightsOut[base + k] = topVal[k] / sum
    }
  }
  return { jointsOut, weightsOut }
}

function autoRigGlbToMixamo(inputBytes) {
  const { json, bin } = parseGlb(inputBytes)
  const gltf = structuredClone(json)
  if (!Array.isArray(gltf.meshes) || !gltf.meshes.length) {
    throw new Error("输入 GLB 文件中没有可绑骨的 3D 网格")
  }
  gltf.nodes = Array.isArray(gltf.nodes) ? gltf.nodes : []
  gltf.bufferViews = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : []
  gltf.accessors = Array.isArray(gltf.accessors) ? gltf.accessors : []
  gltf.skins = Array.isArray(gltf.skins) ? gltf.skins : []

  const { worldMatrices } = computeNodeWorldMatrices(gltf)
  const meshNodes = []
  gltf.nodes.forEach((node, nodeIdx) => {
    if (Number.isInteger(node?.mesh) && gltf.meshes[node.mesh]) {
      meshNodes.push({ nodeIdx, node, meshIdx: node.mesh, worldMat: worldMatrices[nodeIdx] })
    }
  })
  if (!meshNodes.length) {
    throw new Error("输入 GLB 场景中未找到引用网格的节点")
  }

  // Gather all world-space vertices across all mesh primitives to fit a unified humanoid skeleton
  const primEntries = []
  let totalVerts = 0
  for (const mn of meshNodes) {
    const mesh = gltf.meshes[mn.meshIdx]
    for (const prim of mesh.primitives ?? []) {
      const posAccIdx = prim?.attributes?.POSITION
      if (!Number.isInteger(posAccIdx)) continue
      const localPos = readPositionAccessor(gltf, bin, posAccIdx)
      const worldPos = new Float32Array(localPos.length)
      for (let i = 0; i < localPos.length; i += 3) {
        const [wx, wy, wz] = transformPoint(mn.worldMat, localPos[i], localPos[i + 1], localPos[i + 2])
        worldPos[i] = wx; worldPos[i + 1] = wy; worldPos[i + 2] = wz
      }
      primEntries.push({ meshNode: mn, prim, worldPos })
      totalVerts += worldPos.length / 3
    }
  }
  if (!primEntries.length || totalVerts < 12) {
    throw new Error("输入 GLB 网格顶点数据为空，无法自动绑骨")
  }

  const allWorldPos = new Float32Array(totalVerts * 3)
  let cursor = 0
  for (const entry of primEntries) {
    allWorldPos.set(entry.worldPos, cursor)
    cursor += entry.worldPos.length
  }

  const fit = fitMixamoSkeleton(allWorldPos)
  const workingBin = bin.slice()

  // Ground feet to y = 0 when mesh nodes have unrotated/unscaled local basis so exported GLB stands cleanly on floor in any engine
  const isPureTranslationMat = (m) =>
    Math.abs(m[0] - 1) < 1e-5 && Math.abs(m[5] - 1) < 1e-5 && Math.abs(m[10] - 1) < 1e-5
    && Math.abs(m[1]) < 1e-5 && Math.abs(m[2]) < 1e-5 && Math.abs(m[4]) < 1e-5
    && Math.abs(m[6]) < 1e-5 && Math.abs(m[8]) < 1e-5 && Math.abs(m[9]) < 1e-5
  const groundShift = Math.abs(fit.bounds.minY) > 1e-4 && meshNodes.every((mn) => isPureTranslationMat(mn.worldMat))
    ? -fit.bounds.minY
    : 0
  if (groundShift !== 0) {
    const shiftedAccessors = new Set()
    const binView = new DataView(workingBin.buffer, workingBin.byteOffset, workingBin.byteLength)
    for (const entry of primEntries) {
      const posAccIdx = entry.prim.attributes.POSITION
      if (!shiftedAccessors.has(posAccIdx)) {
        shiftedAccessors.add(posAccIdx)
        const acc = gltf.accessors[posAccIdx]
        const bv = gltf.bufferViews[acc.bufferView]
        const baseOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
        const stride = bv.byteStride && bv.byteStride >= 12 ? bv.byteStride : 12
        for (let i = 0; i < acc.count; i++) {
          const yOff = baseOffset + i * stride + 4
          binView.setFloat32(yOff, binView.getFloat32(yOff, true) + groundShift, true)
        }
        if (Array.isArray(acc.min) && acc.min.length >= 2) acc.min[1] += groundShift
        if (Array.isArray(acc.max) && acc.max.length >= 2) acc.max[1] += groundShift
      }
      for (let i = 1; i < entry.worldPos.length; i += 3) entry.worldPos[i] += groundShift
    }
    for (const p of fit.positions) p[1] += groundShift
    fit.bounds.minY += groundShift
    fit.bounds.maxY += groundShift
    fit.bounds.yCrotch += groundShift
    fit.bounds.yNeck += groundShift
  }

  const appendChunks = [workingBin]
  let binByteLen = workingBin.byteLength

  const appendAccessor = (typedArray, componentType, type, target) => {
    const raw = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength)
    const pad = (4 - (binByteLen % 4)) % 4
    if (pad) {
      appendChunks.push(new Uint8Array(pad))
      binByteLen += pad
    }
    const bvIdx = gltf.bufferViews.length
    const bv = { buffer: 0, byteOffset: binByteLen, byteLength: raw.byteLength }
    if (target) bv.target = target
    gltf.bufferViews.push(bv)
    appendChunks.push(raw)
    binByteLen += raw.byteLength
    const accIdx = gltf.accessors.length
    gltf.accessors.push({
      bufferView: bvIdx,
      componentType,
      count: typedArray.length / (type === "MAT4" ? 16 : 4),
      type,
    })
    return accIdx
  }

  // Create Mixamo skeleton nodes with world-aligned rest translations
  const boneBaseIdx = gltf.nodes.length
  const childrenByBone = MIXAMO_BONES.map(() => [])
  MIXAMO_BONES.forEach((b, idx) => {
    if (b.parent >= 0) childrenByBone[b.parent].push(boneBaseIdx + idx)
  })
  MIXAMO_BONES.forEach((b, idx) => {
    const pos = fit.positions[idx]
    const parentPos = b.parent >= 0 ? fit.positions[b.parent] : [0, 0, 0]
    gltf.nodes.push({
      name: b.name,
      translation: [pos[0] - parentPos[0], pos[1] - parentPos[1], pos[2] - parentPos[2]],
      ...(childrenByBone[idx].length ? { children: childrenByBone[idx] } : {}),
    })
  })
  const jointsList = MIXAMO_BONES.map((_b, idx) => boneBaseIdx + idx)

  // Attach skeleton root to active scene
  const sceneIdx = Number.isInteger(gltf.scene) ? gltf.scene : 0
  gltf.scenes = Array.isArray(gltf.scenes) && gltf.scenes.length ? gltf.scenes : [{ nodes: [] }]
  gltf.scenes[sceneIdx].nodes = Array.isArray(gltf.scenes[sceneIdx].nodes) ? gltf.scenes[sceneIdx].nodes : []
  gltf.scenes[sceneIdx].nodes.push(boneBaseIdx)

  // Build per-meshNode skin (so IBM[j] = inverse(M_joint_rest) * M_mesh_world works for ANY original node transform)
  const skinByMeshNode = new Map()
  for (const mn of meshNodes) {
    const ibmArr = new Float32Array(MIXAMO_BONES.length * 16)
    for (let j = 0; j < MIXAMO_BONES.length; j++) {
      const p = fit.positions[j]
      const invJoint = mat4FromTRS([-p[0], -p[1], -p[2]])
      const ibm = mat4Multiply(invJoint, mn.worldMat)
      ibmArr.set(ibm, j * 16)
    }
    const ibmAcc = appendAccessor(ibmArr, 5126, "MAT4", null)
    const skinIdx = gltf.skins.length
    gltf.skins.push({
      name: "MixamoAutoRig",
      inverseBindMatrices: ibmAcc,
      skeleton: boneBaseIdx,
      joints: jointsList,
    })
    mn.node.skin = skinIdx
    skinByMeshNode.set(mn.nodeIdx, skinIdx)
  }

  // Write JOINTS_0 and WEIGHTS_0 for each primitive
  for (const entry of primEntries) {
    const { jointsOut, weightsOut } = computeSkinWeights(entry.worldPos, fit)
    entry.prim.attributes.JOINTS_0 = appendAccessor(jointsOut, 5123, "VEC4", 34962)
    entry.prim.attributes.WEIGHTS_0 = appendAccessor(weightsOut, 5126, "VEC4", 34962)
  }

  const mergedBin = new Uint8Array(binByteLen)
  let writeOff = 0
  for (const chunk of appendChunks) {
    mergedBin.set(chunk, writeOff)
    writeOff += chunk.byteLength
  }
  gltf.buffers = [{ byteLength: mergedBin.byteLength }]
  const glbBytes = packGlb(gltf, mergedBin)

  return {
    bytes: glbBytes,
    boneCount: MIXAMO_BONES.length,
    vertexCount: totalVerts,
    height: Number(fit.bounds.height.toFixed(3)),
    detectedPose: fit.detectedPose,
    bones: MIXAMO_BONES.map((b) => b.name),
  }
}

module.exports = { autoRigGlbToMixamo, MIXAMO_BONES }
