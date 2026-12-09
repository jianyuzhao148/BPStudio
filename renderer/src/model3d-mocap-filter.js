"use strict"

// MediaPipe Pose Landmarker 33-point indices
export const MP = Object.freeze({
  NOSE: 0,
  L_EYE_INNER: 1, L_EYE: 2, L_EYE_OUTER: 3,
  R_EYE_INNER: 4, R_EYE: 5, R_EYE_OUTER: 6,
  L_EAR: 7, R_EAR: 8, MOUTH_L: 9, MOUTH_R: 10,
  L_SHOULDER: 11, R_SHOULDER: 12, L_ELBOW: 13, R_ELBOW: 14,
  L_WRIST: 15, R_WRIST: 16, L_PINKY: 17, R_PINKY: 18,
  L_INDEX: 19, R_INDEX: 20, L_THUMB: 21, R_THUMB: 22,
  L_HIP: 23, R_HIP: 24, L_KNEE: 25, R_KNEE: 26,
  L_ANKLE: 27, R_ANKLE: 28, L_HEEL: 29, R_HEEL: 30,
  L_FOOT_INDEX: 31, R_FOOT_INDEX: 32,
})

export const MIRROR_SWAP = new Map([
  [1, 4], [4, 1], [2, 5], [5, 2], [3, 6], [6, 3], [7, 8], [8, 7],
  [9, 10], [10, 9], [11, 12], [12, 11], [13, 14], [14, 13], [15, 16], [16, 15],
  [17, 18], [18, 17], [19, 20], [20, 19], [21, 22], [22, 21], [23, 24], [24, 23],
  [25, 26], [26, 25], [27, 28], [28, 27], [29, 30], [30, 29], [31, 32], [32, 31],
])

export const POSE_SKELETON_EDGES = Object.freeze([
  [11, 12], [11, 23], [12, 24], [23, 24],
  [11, 13], [13, 15], [15, 19], [15, 17],
  [12, 14], [14, 16], [16, 20], [16, 18],
  [23, 25], [25, 27], [27, 29], [27, 31], [29, 31],
  [24, 26], [26, 28], [28, 30], [28, 32], [30, 32],
  [0, 2], [0, 5], [2, 7], [5, 8], [9, 10],
])

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function alphaFromCutoff(dt, cutoffHz) {
  const safeDt = clamp(dt, 1 / 240, 0.2)
  const tau = 1 / (2 * Math.PI * Math.max(0.05, cutoffHz))
  return 1 / (1 + tau / safeDt)
}

function median3(a, b, c) {
  if (a > b) {
    if (b > c) return b
    return a > c ? c : a
  }
  if (a > c) return a
  return b > c ? c : b
}

class OneEuroScalar {
  constructor(minCutoff = 1.4, beta = 0.08, dCutoff = 1.0) {
    this.minCutoff = minCutoff
    this.beta = beta
    this.dCutoff = dCutoff
    this.initialized = false
    this.xHat = 0
    this.dxHat = 0
    this.hist0 = 0
    this.hist1 = 0
    this.histCount = 0
  }

  reset() {
    this.initialized = false
    this.xHat = 0
    this.dxHat = 0
    this.hist0 = 0
    this.hist1 = 0
    this.histCount = 0
  }

  setParams(minCutoff, beta, dCutoff = 1.0) {
    this.minCutoff = minCutoff
    this.beta = beta
    this.dCutoff = dCutoff
  }

  filter(raw, dt, useMedian = true) {
    if (!Number.isFinite(raw)) return this.xHat
    if (!this.initialized) {
      this.initialized = true
      this.xHat = raw
      this.dxHat = 0
      this.hist0 = raw
      this.hist1 = raw
      this.histCount = 1
      return raw
    }
    let val = raw
    if (useMedian) {
      if (this.histCount >= 2) {
        val = median3(this.hist0, this.hist1, raw)
      }
      this.hist0 = this.hist1
      this.hist1 = raw
      this.histCount = Math.min(3, this.histCount + 1)
    }
    const safeDt = clamp(dt, 1 / 240, 0.2)
    const dx = (val - this.xHat) / safeDt
    const aD = alphaFromCutoff(safeDt, this.dCutoff)
    this.dxHat = this.dxHat + aD * (dx - this.dxHat)
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dxHat)
    const aX = alphaFromCutoff(safeDt, cutoff)
    this.xHat = this.xHat + aX * (val - this.xHat)
    return this.xHat
  }
}

// MediaPipe extremity landmarks (head/hands/feet) carry significantly higher monocular noise
const EXTREMITY_LANDMARKS = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 17, 18, 19, 20, 21, 22, 29, 30, 31, 32])

export function createLandmarkFilter3D({ smoothness = 0.55, count = 33 } = {}) {
  const filters = Array.from({ length: count }, (_, idx) => {
    const isExt = EXTREMITY_LANDMARKS.has(idx)
    return {
      isExt,
      x: new OneEuroScalar(),
      y: new OneEuroScalar(),
      z: new OneEuroScalar(),
      v: new OneEuroScalar(2.5, 0.0, 1.5),
    }
  })

  function applySmoothness(s) {
    const t = clamp(Number(s) || 0, 0, 1)
    // Higher smoothness -> lower minCutoff & lower beta (calmer hold, smoother fast swings)
    const xyCutoff = 4.2 * (1 - t) + 0.75 * t
    const zCutoff = xyCutoff * 0.52 // Monocular Z depth is ~3-5x noisier than image X/Y
    const xyBeta = 0.35 * (1 - t) + 0.04 * t
    const zBeta = xyBeta * 0.45
    for (const f of filters) {
      const extScale = f.isExt ? 0.68 : 1.0
      f.x.setParams(xyCutoff * extScale, xyBeta * extScale, 1.2)
      f.y.setParams(xyCutoff * extScale, xyBeta * extScale, 1.2)
      f.z.setParams(zCutoff * extScale, zBeta * extScale, 0.9)
    }
  }

  let currentSmooth = clamp(Number(smoothness) || 0, 0, 1)
  applySmoothness(currentSmooth)

  return {
    setSmoothness(s) {
      currentSmooth = clamp(Number(s) || 0, 0, 1)
      applySmoothness(currentSmooth)
    },
    reset() {
      for (const f of filters) {
        f.x.reset()
        f.y.reset()
        f.z.reset()
        f.v.reset()
      }
    },
    filterFrame(landmarks, dt) {
      if (!Array.isArray(landmarks)) return null
      const useMedian = currentSmooth >= 0.15
      const out = new Array(landmarks.length)
      for (let i = 0; i < landmarks.length; i++) {
        const lm = landmarks[i]
        const f = filters[i]
        if (!lm || !f || !Number.isFinite(lm.x) || !Number.isFinite(lm.y) || !Number.isFinite(lm.z)) {
          out[i] = lm ?? null
          continue
        }
        const rawVis = Number.isFinite(lm.visibility) ? lm.visibility : 1
        // Skip filtering completely when smoothness == 0 (for exact unit tests / raw inspection)
        if (currentSmooth <= 1e-4) {
          out[i] = { x: lm.x, y: lm.y, z: lm.z, visibility: rawVis }
          continue
        }
        out[i] = {
          x: f.x.filter(lm.x, dt, useMedian),
          y: f.y.filter(lm.y, dt, useMedian),
          z: f.z.filter(lm.z, dt, useMedian),
          visibility: clamp(f.v.filter(rawVis, dt, false), 0, 1),
        }
      }
      return out
    },
  }
}

function buildGaussianKernel(radius, sigma) {
  const weights = new Float64Array(radius * 2 + 1)
  let sum = 0
  for (let i = -radius; i <= radius; i++) {
    const w = Math.exp(-(i * i) / (2 * sigma * sigma))
    weights[i + radius] = w
    sum += w
  }
  for (let i = 0; i < weights.length; i++) weights[i] /= sum
  return weights
}

function smoothLandmarkSeries(series, smoothness) {
  const n = series.length
  if (n < 3 || smoothness <= 1e-4) return series

  const count = 33
  // Step 1: 3-frame median filter annihilates 1-frame MediaPipe Z-flip / misdetection spikes
  const med = new Array(n)
  for (let f = 0; f < n; f++) {
    const cur = series[f]
    if (!Array.isArray(cur) || cur.length < 29) {
      med[f] = cur
      continue
    }
    const prev = Array.isArray(series[Math.max(0, f - 1)]) ? series[Math.max(0, f - 1)] : cur
    const next = Array.isArray(series[Math.min(n - 1, f + 1)]) ? series[Math.min(n - 1, f + 1)] : cur
    const frameOut = new Array(cur.length)
    for (let i = 0; i < Math.min(count, cur.length); i++) {
      const a = prev[i] ?? cur[i]
      const b = cur[i]
      const c = next[i] ?? cur[i]
      if (!b || !Number.isFinite(b.x)) { frameOut[i] = b; continue }
      const ax = Number.isFinite(a?.x) ? a.x : b.x
      const ay = Number.isFinite(a?.y) ? a.y : b.y
      const az = Number.isFinite(a?.z) ? a.z : b.z
      const cx = Number.isFinite(c?.x) ? c.x : b.x
      const cy = Number.isFinite(c?.y) ? c.y : b.y
      const cz = Number.isFinite(c?.z) ? c.z : b.z
      frameOut[i] = {
        x: median3(ax, b.x, cx),
        y: median3(ay, b.y, cy),
        z: median3(az, b.z, cz),
        visibility: Number.isFinite(b.visibility) ? b.visibility : 1,
      }
    }
    med[f] = frameOut
  }

  // Step 2: Tight zero-phase symmetric Gaussian pass (crisp beats & stops, no "drunk" over-blur)
  const xyRadius = smoothness >= 0.7 ? 2 : 1
  const zRadius = smoothness >= 0.65 ? 3 : 2
  const xyKernel = buildGaussianKernel(xyRadius, Math.max(0.55, smoothness * 1.15))
  const zKernel = buildGaussianKernel(zRadius, Math.max(0.85, smoothness * 1.65))

  const out = new Array(n)
  for (let f = 0; f < n; f++) {
    const cur = med[f]
    if (!Array.isArray(cur) || cur.length < 29) {
      out[f] = cur
      continue
    }
    const frameOut = new Array(cur.length)
    for (let i = 0; i < Math.min(count, cur.length); i++) {
      const base = cur[i]
      if (!base || !Number.isFinite(base.x)) { frameOut[i] = base; continue }
      let sx = 0, sy = 0, swXY = 0
      for (let k = -xyRadius; k <= xyRadius; k++) {
        const nb = med[clamp(f + k, 0, n - 1)]?.[i]
        if (!nb || !Number.isFinite(nb.x)) continue
        const w = xyKernel[k + xyRadius] * Math.max(0.15, nb.visibility ?? 1)
        sx += nb.x * w
        sy += nb.y * w
        swXY += w
      }
      let sz = 0, swZ = 0
      for (let k = -zRadius; k <= zRadius; k++) {
        const nb = med[clamp(f + k, 0, n - 1)]?.[i]
        if (!nb || !Number.isFinite(nb.z)) continue
        const w = zKernel[k + zRadius] * Math.max(0.15, nb.visibility ?? 1)
        sz += nb.z * w
        swZ += w
      }
      frameOut[i] = {
        x: swXY > 0 ? sx / swXY : base.x,
        y: swXY > 0 ? sy / swXY : base.y,
        z: swZ > 0 ? sz / swZ : base.z,
        visibility: base.visibility,
      }
    }
    out[f] = frameOut
  }
  return out
}

export function smoothOfflineLandmarkSequence(landmarkFrames, smoothness = 0.52) {
  if (!Array.isArray(landmarkFrames) || landmarkFrames.length < 3 || smoothness <= 1e-4) {
    return landmarkFrames
  }
  const worldSeq = landmarkFrames.map((f) => f?.worldLandmarks ?? null)
  const imageSeq = landmarkFrames.map((f) => f?.imageLandmarks ?? null)
  const smWorld = smoothLandmarkSeries(worldSeq, smoothness)
  const smImage = smoothLandmarkSeries(imageSeq, smoothness)
  return landmarkFrames.map((_, i) => ({
    worldLandmarks: smWorld[i],
    imageLandmarks: smImage[i],
  }))
}

// Light symmetric zero-phase quaternion & hip-position polish on recorded rig frames
export function smoothRecordedFrames(frames, boneCount, { passes = 1 } = {}) {
  if (!Array.isArray(frames) || frames.length < 3 || passes <= 0) return frames
  let cur = frames
  for (let p = 0; p < passes; p++) {
    const next = new Array(cur.length)
    for (let f = 0; f < cur.length; f++) {
      const a = cur[Math.max(0, f - 1)]
      const b = cur[f]
      const c = cur[Math.min(cur.length - 1, f + 1)]
      const quats = new Float32Array(boneCount * 4)
      for (let bi = 0; bi < boneCount; bi++) {
        const o = bi * 4
        const bx = b.quats[o], by = b.quats[o + 1], bz = b.quats[o + 2], bw = b.quats[o + 3]
        let ax = a.quats[o], ay = a.quats[o + 1], az = a.quats[o + 2], aw = a.quats[o + 3]
        if (ax * bx + ay * by + az * bz + aw * bw < 0) { ax = -ax; ay = -ay; az = -az; aw = -aw }
        let cx = c.quats[o], cy = c.quats[o + 1], cz = c.quats[o + 2], cw = c.quats[o + 3]
        if (cx * bx + cy * by + cz * bz + cw * bw < 0) { cx = -cx; cy = -cy; cz = -cz; cw = -cw }
        const rx = 0.16 * ax + 0.68 * bx + 0.16 * cx
        const ry = 0.16 * ay + 0.68 * by + 0.16 * cy
        const rz = 0.16 * az + 0.68 * bz + 0.16 * cz
        const rw = 0.16 * aw + 0.68 * bw + 0.16 * cw
        const len = Math.hypot(rx, ry, rz, rw) || 1
        quats[o] = rx / len
        quats[o + 1] = ry / len
        quats[o + 2] = rz / len
        quats[o + 3] = rw / len
      }
      const hipPos = [
        0.18 * a.hipPos[0] + 0.64 * b.hipPos[0] + 0.18 * c.hipPos[0],
        0.18 * a.hipPos[1] + 0.64 * b.hipPos[1] + 0.18 * c.hipPos[1],
        0.18 * a.hipPos[2] + 0.64 * b.hipPos[2] + 0.18 * c.hipPos[2],
      ]
      next[f] = { quats, hipPos }
    }
    cur = next
  }
  return cur
}
