"use strict"
import * as THREE from "three"
import { inspectSkeleton } from "./model3d-retarget.js"
import { MP, MIRROR_SWAP, POSE_SKELETON_EDGES, createLandmarkFilter3D } from "./model3d-mocap-filter.js"

export { MP, POSE_SKELETON_EDGES }

const WORLD_UP = new THREE.Vector3(0, 1, 0)
const IDENTITY_QUAT = new THREE.Quaternion()
const MIN_VISIBILITY = 0.45
const MIN_EXTREMITY_VISIBILITY = 0.65
const EXTREMITY_BONE_KEYS = new Set(["neck", "head", "lefthand", "righthand", "leftfoot", "rightfoot"])

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(edge0, edge1, x) {
  if (Math.abs(edge1 - edge0) < 1e-6) return x >= edge1 ? 1 : 0
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1)
  return t * t * (3 - 2 * t)
}

function safeUnit(vec, fallback) {
  const lenSq = vec.lengthSq()
  if (!Number.isFinite(lenSq) || lenSq < 1e-8) return fallback.clone()
  return vec.clone().divideScalar(Math.sqrt(lenSq))
}

function safeQuatFromUnitVectors(fromDir, toDir) {
  const f = safeUnit(fromDir, WORLD_UP)
  const t = safeUnit(toDir, f)
  const dot = clamp(f.dot(t), -1, 1)
  if (dot > 0.99999) return new THREE.Quaternion()
  if (dot < -0.99999) {
    const ortho = Math.abs(f.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)
    const axis = new THREE.Vector3().crossVectors(f, ortho).normalize()
    return new THREE.Quaternion().setFromAxisAngle(axis, Math.PI)
  }
  return new THREE.Quaternion().setFromUnitVectors(f, t)
}

function clampQuaternionAngle(q, maxAngle) {
  const n = q.clone().normalize()
  if (n.w < 0) n.set(-n.x, -n.y, -n.z, -n.w)
  const halfAngle = Math.acos(clamp(n.w, -1, 1))
  const angle = halfAngle * 2
  if (angle <= maxAngle || angle < 1e-6) return n
  const sinHalf = Math.sin(halfAngle)
  if (sinHalf < 1e-6) return new THREE.Quaternion()
  const axis = new THREE.Vector3(n.x / sinHalf, n.y / sinHalf, n.z / sinHalf).normalize()
  return new THREE.Quaternion().setFromAxisAngle(axis, maxAngle)
}

function buildBasisQuat(leftHint, upHint, fallbackLeft, fallbackUp) {
  const y = safeUnit(upHint, fallbackUp)
  const l = safeUnit(leftHint, fallbackLeft)
  let z = new THREE.Vector3().crossVectors(l, y)
  if (z.lengthSq() < 1e-6) {
    const fbZ = new THREE.Vector3().crossVectors(fallbackLeft, y)
    z = fbZ.lengthSq() >= 1e-6 ? fbZ : new THREE.Vector3(0, 0, 1)
  }
  z.normalize()
  const x = new THREE.Vector3().crossVectors(y, z).normalize()
  const m = new THREE.Matrix4().makeBasis(x, y, z)
  return new THREE.Quaternion().setFromRotationMatrix(m)
}

function dampedSlerpAlpha(prevQ, targetQ, dt, smoothness = 0.55, isExtremity = false) {
  if (smoothness <= 1e-4) return 1
  const clampedDt = clamp(Number.isFinite(dt) && dt > 0 ? dt : 1 / 30, 1 / 240, 0.12)
  const dot = clamp(Math.abs(prevQ.dot(targetQ)), 0, 1)
  const angle = 2 * Math.acos(dot)
  // Suppress sub-degree micro-tremor when holding still without amplifying 1-frame outlier spikes
  const deadzoneScale = smoothstep(0.008, 0.045, angle)
  const baseRate = THREE.MathUtils.lerp(24, 9.5, clamp(smoothness, 0, 1)) * (isExtremity ? 0.62 : 1.0)
  const rate = baseRate * (0.22 + 0.78 * deadzoneScale)
  return 1 - Math.exp(-rate * clampedDt)
}

function measureRestDirection(bone, childBone, fallbackDir) {
  if (!bone) return fallbackDir.clone()
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  bone.getWorldPosition(a)
  if (childBone) {
    childBone.getWorldPosition(b)
    const diff = b.sub(a)
    if (diff.lengthSq() > 1e-6) return diff.normalize()
  }
  const childBones = bone.children.filter((c) => c.isBone)
  if (childBones.length) {
    const avg = new THREE.Vector3()
    for (const c of childBones) {
      c.getWorldPosition(b)
      avg.add(b)
    }
    avg.divideScalar(childBones.length).sub(a)
    if (avg.lengthSq() > 1e-6) return avg.normalize()
  }
  return fallbackDir.clone()
}

export function createFullBodyMocapSolver(modelRoot, options = {}) {
  modelRoot.updateMatrixWorld(true)
  const skelInfo = inspectSkeleton(modelRoot)
  const { boneByKey, hipsBone, hipWorldY } = skelInfo

  const charFwd = safeUnit(skelInfo.forwardDir ? skelInfo.forwardDir.clone().setY(0) : new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, 1))
  const charUp = WORLD_UP.clone()
  const charLeft = new THREE.Vector3().crossVectors(charUp, charFwd).normalize()
  const charRight = charLeft.clone().negate()
  const charBack = charFwd.clone().negate()
  const charAlignQ = buildBasisQuat(charLeft, charUp, charLeft, charUp)
  const charAlignInvQ = charAlignQ.clone().invert()

  const trackedKeys = [
    "hips", "spine", "spine1", "spine2", "neck", "head",
    "leftshoulder", "leftarm", "leftforearm", "lefthand",
    "rightshoulder", "rightarm", "rightforearm", "righthand",
    "leftupleg", "leftleg", "leftfoot", "lefttoebase",
    "rightupleg", "rightleg", "rightfoot", "righttoebase",
  ]

  const bones = new Map()
  const restData = new Map()
  const smoothQuats = new Map()
  const targetQuats = new Map()

  const childKeyMap = {
    hips: "spine",
    spine: "spine1",
    spine1: "spine2",
    spine2: "neck",
    neck: "head",
    leftshoulder: "leftarm",
    leftarm: "leftforearm",
    leftforearm: "lefthand",
    rightshoulder: "rightarm",
    rightarm: "rightforearm",
    rightforearm: "righthand",
    leftupleg: "leftleg",
    leftleg: "leftfoot",
    leftfoot: "lefttoebase",
    rightupleg: "rightleg",
    rightleg: "rightfoot",
    rightfoot: "righttoebase",
  }

  const fallbackDirMap = {
    hips: charUp,
    spine: charUp,
    spine1: charUp,
    spine2: charUp,
    neck: charUp,
    head: charUp,
    leftshoulder: charLeft,
    leftarm: charLeft,
    leftforearm: charLeft,
    lefthand: charLeft,
    rightshoulder: charRight,
    rightarm: charRight,
    rightforearm: charRight,
    righthand: charRight,
    leftupleg: new THREE.Vector3(0, -1, 0),
    leftleg: new THREE.Vector3(0, -1, 0),
    leftfoot: charFwd,
    rightupleg: new THREE.Vector3(0, -1, 0),
    rightleg: new THREE.Vector3(0, -1, 0),
    rightfoot: charFwd,
  }

  for (const key of trackedKeys) {
    const bone = key === "hips" ? (boneByKey.get("hips") ?? hipsBone) : boneByKey.get(key)
    if (!bone) continue
    bones.set(key, bone)
  }

  for (const [key, bone] of bones) {
    const childKey = childKeyMap[key]
    const childBone = childKey ? bones.get(childKey) : null
    const restWorldPos = new THREE.Vector3()
    const restWorldQuat = new THREE.Quaternion()
    bone.getWorldPosition(restWorldPos)
    bone.getWorldQuaternion(restWorldQuat)
    const restDir = measureRestDirection(bone, childBone, fallbackDirMap[key] ?? charUp)
    restData.set(key, {
      bone,
      restLocalPos: bone.position.clone(),
      restLocalQuat: bone.quaternion.clone(),
      restLocalScale: bone.scale.clone(),
      restWorldPos,
      restWorldQuat,
      restWorldQuatInv: restWorldQuat.clone().invert(),
      restDir,
    })
    smoothQuats.set(key, bone.quaternion.clone())
    targetQuats.set(key, bone.quaternion.clone())
  }

  const spineKeys = ["spine", "spine1", "spine2"].filter((k) => bones.has(k))
  // Probe ankles (leftfoot/rightfoot) for rock-solid grounding unaffected by toe pitch jitter
  const footGroundKeys = ["leftfoot", "rightfoot"].filter((k) => bones.has(k))
  const fallbackGroundKeys = ["leftleg", "rightleg"].filter((k) => bones.has(k))
  const groundProbeBones = (footGroundKeys.length ? footGroundKeys : fallbackGroundKeys).map((k) => bones.get(k))

  function measureMinFootWorldY() {
    if (!groundProbeBones.length) return 0
    const wp = new THREE.Vector3()
    let minY = Infinity
    for (const b of groundProbeBones) {
      b.getWorldPosition(wp)
      if (wp.y < minY) minY = wp.y
    }
    return Number.isFinite(minY) ? minY : 0
  }

  const restMinFootY = measureMinFootWorldY()
  const smoothHipWorldOffset = new THREE.Vector3()
  const targetHipWorldOffset = new THREE.Vector3()
  const parentWorldPosTmp = new THREE.Vector3()
  const parentWorldQuatTmp = new THREE.Quaternion()
  const parentWorldScaleTmp = new THREE.Vector3()

  let mirror = options.mirror !== false
  let rootMotion = options.rootMotion !== false
  let smoothness = Number.isFinite(options.smoothness) ? clamp(options.smoothness, 0, 1) : 0.52
  // MediaPipe BlazePose exaggerates monocular Z depth by ~30-40%, causing forward-reaching zombie arms & slouch
  const depthScale = Number.isFinite(Number(options.depthScale))
    ? clamp(Number(options.depthScale), 0.35, 1.0)
    : 0.72
  const worldFilter = createLandmarkFilter3D({ smoothness })
  const imageFilter = createLandmarkFilter3D({ smoothness })
  let calibYaw = 0
  let calibPitch = 0
  let calibImgHipX = 0.5
  let hasAutoCenteredX = false
  let calibFloorImgY = 0
  let lastRawYaw = 0
  let lastRawPitch = 0
  let lastRawImgHipX = 0.5
  let lastRawFloorImgY = 0
  let jumpHoldFrames = 0
  let hasLiveFrame = false

  function extractLandmarks(worldLandmarks) {
    if (!Array.isArray(worldLandmarks) || worldLandmarks.length < 29) return null
    const points = new Array(33)
    const vis = new Float32Array(33)
    const calibQ = new THREE.Quaternion()
      .setFromEuler(new THREE.Euler(-calibPitch, -calibYaw, 0, "YXZ"))
    const worldXformQ = charAlignQ.clone().multiply(calibQ)

    for (let i = 0; i < 33; i++) {
      const srcIdx = mirror ? (MIRROR_SWAP.get(i) ?? i) : i
      const lm = worldLandmarks[srcIdx]
      if (!lm || !Number.isFinite(lm.x) || !Number.isFinite(lm.y) || !Number.isFinite(lm.z)) {
        points[i] = null
        vis[i] = 0
        continue
      }
      // Canonical right-handed character space: +X = left, +Y = up, +Z = forward (with monocular Z compression)
      const cx = mirror ? -lm.x : lm.x
      const cy = -lm.y
      const cz = -lm.z * depthScale
      points[i] = new THREE.Vector3(cx, cy, cz).applyQuaternion(worldXformQ)
      vis[i] = Number.isFinite(lm.visibility) ? lm.visibility : 1
    }
    return { points, vis }
  }

  function isVisible(vis, indices, threshold = MIN_VISIBILITY) {
    for (const idx of indices) {
      if ((vis[idx] ?? 0) < threshold) return false
    }
    return true
  }

  function applyLocalTarget(key, targetLocalQuat, dt, decayWeight = 1) {
    const rd = restData.get(key)
    if (!rd) return
    const goal = decayWeight >= 0.999
      ? targetLocalQuat.clone()
      : rd.restLocalQuat.clone().slerp(targetLocalQuat, clamp(decayWeight, 0, 1))
    targetQuats.set(key, goal)
    const prev = smoothQuats.get(key) ?? rd.restLocalQuat.clone()
    const alpha = hasLiveFrame ? dampedSlerpAlpha(prev, goal, dt, smoothness, EXTREMITY_BONE_KEYS.has(key)) : 1
    prev.slerp(goal, alpha).normalize()
    smoothQuats.set(key, prev)
    rd.bone.quaternion.copy(prev)
    rd.bone.updateMatrixWorld(true)
  }

  function decayBoneToRest(key, dt) {
    const rd = restData.get(key)
    if (!rd) return
    targetQuats.set(key, rd.restLocalQuat.clone())
    const prev = smoothQuats.get(key) ?? rd.restLocalQuat.clone()
    const alpha = 1 - Math.exp(-4.5 * clamp(dt || 1 / 30, 1 / 240, 0.12))
    prev.slerp(rd.restLocalQuat, alpha).normalize()
    smoothQuats.set(key, prev)
    rd.bone.quaternion.copy(prev)
    rd.bone.updateMatrixWorld(true)
  }

  function applyWorldDelta(key, worldDeltaQ, dt, maxLocalAngle = Infinity, blendWeight = 1) {
    const rd = restData.get(key)
    if (!rd) return
    const targetWorldQ = worldDeltaQ.clone().multiply(rd.restWorldQuat).normalize()
    if (rd.bone.parent) {
      rd.bone.parent.getWorldQuaternion(parentWorldQuatTmp)
    } else {
      parentWorldQuatTmp.copy(IDENTITY_QUAT)
    }
    let localQ = parentWorldQuatTmp.clone().invert().multiply(targetWorldQ).normalize()
    if (Number.isFinite(maxLocalAngle)) {
      const rel = rd.restLocalQuat.clone().invert().multiply(localQ)
      const clampedRel = clampQuaternionAngle(rel, maxLocalAngle)
      localQ = rd.restLocalQuat.clone().multiply(clampedRel).normalize()
    }
    applyLocalTarget(key, localQ, dt, blendWeight)
  }

  function solveLimbSegment(key, targetWorldDir, dt, {
    poleTargetDir = null,
    restFlexAxis = null,
    maxTwist = 1.15,
    maxLocalAngle = Infinity,
    rejectOppositePole = false,
    bendMin = 0.26,
    bendMax = 0.56,
    blendWeight = 1,
  } = {}) {
    const rd = restData.get(key)
    if (!rd) return
    if (rd.bone.parent) {
      rd.bone.parent.getWorldQuaternion(parentWorldQuatTmp)
    } else {
      parentWorldQuatTmp.copy(IDENTITY_QUAT)
    }
    // Inherited world orientation if this bone kept its rest local rotation under the live parent
    const inheritedWorldQ = parentWorldQuatTmp.clone().multiply(rd.restLocalQuat).normalize()
    const inheritedDeltaQ = inheritedWorldQ.clone().multiply(rd.restWorldQuatInv)
    const inheritedDir = rd.restDir.clone().applyQuaternion(inheritedDeltaQ).normalize()
    const swingQ = safeQuatFromUnitVectors(inheritedDir, targetWorldDir)
    let targetWorldQ = swingQ.clone().multiply(inheritedWorldQ).normalize()

    if (poleTargetDir && restFlexAxis) {
      const u = safeUnit(targetWorldDir, inheritedDir)
      const childUnit = safeUnit(poleTargetDir, u)
      const sinBend = new THREE.Vector3().crossVectors(u, childUnit).length()
      const bendWeight = smoothstep(bendMin, bendMax, sinBend)
      if (bendWeight > 0.01) {
        const swungDelta = targetWorldQ.clone().multiply(rd.restWorldQuatInv)
        const curFlex = restFlexAxis.clone().applyQuaternion(swungDelta)
        const curPerp = curFlex.addScaledVector(u, -curFlex.dot(u))
        const tgtPerp = childUnit.clone().addScaledVector(u, -childUnit.dot(u))
        if (curPerp.lengthSq() > 1e-4 && tgtPerp.lengthSq() > 1e-4) {
          curPerp.normalize()
          tgtPerp.normalize()
          const cosA = clamp(curPerp.dot(tgtPerp), -1, 1)
          const anatWeight = rejectOppositePole ? smoothstep(-0.25, 0.15, cosA) : 1
          if (anatWeight > 0.01) {
            const sinA = new THREE.Vector3().crossVectors(curPerp, tgtPerp).dot(u)
            const twist = clamp(Math.atan2(sinA, cosA), -maxTwist, maxTwist) * bendWeight * anatWeight
            if (Math.abs(twist) > 1e-4) {
              const twistQ = new THREE.Quaternion().setFromAxisAngle(u, twist)
              targetWorldQ = twistQ.multiply(targetWorldQ).normalize()
            }
          }
        }
      }
    }

    let localQ = parentWorldQuatTmp.clone().invert().multiply(targetWorldQ).normalize()
    if (Number.isFinite(maxLocalAngle)) {
      const rel = rd.restLocalQuat.clone().invert().multiply(localQ)
      const clampedRel = clampQuaternionAngle(rel, maxLocalAngle)
      localQ = rd.restLocalQuat.clone().multiply(clampedRel).normalize()
    }
    applyLocalTarget(key, localQ, dt, blendWeight)
  }

  // True 1-DOF anatomical hinge solver for elbows (forward flexion only) and knees (backward flexion only).
  // Eliminates backward hyper-extension ("broken zombie knee") and sideways rubber bending ("drunk noodle legs").
  function solveHingeSegment(key, targetWorldDir, dt, { restFlexAxis, maxFlexAngle = 2.5 } = {}) {
    const rd = restData.get(key)
    if (!rd) return
    if (rd.bone.parent) {
      rd.bone.parent.getWorldQuaternion(parentWorldQuatTmp)
    } else {
      parentWorldQuatTmp.copy(IDENTITY_QUAT)
    }
    const inheritedWorldQ = parentWorldQuatTmp.clone().multiply(rd.restLocalQuat).normalize()
    const inheritedDeltaQ = inheritedWorldQ.clone().multiply(rd.restWorldQuatInv)
    const inheritedDir = rd.restDir.clone().applyQuaternion(inheritedDeltaQ).normalize()
    const flexDir = restFlexAxis.clone().applyQuaternion(inheritedDeltaQ)
    const flexPerp = flexDir.addScaledVector(inheritedDir, -flexDir.dot(inheritedDir))
    if (flexPerp.lengthSq() < 1e-5) {
      applyLocalTarget(key, rd.restLocalQuat, dt)
      return
    }
    flexPerp.normalize()
    const hingeAxis = new THREE.Vector3().crossVectors(inheritedDir, flexPerp)
    if (hingeAxis.lengthSq() < 1e-5) {
      applyLocalTarget(key, rd.restLocalQuat, dt)
      return
    }
    hingeAxis.normalize()
    const tgt = safeUnit(targetWorldDir, inheritedDir)
    const along = tgt.dot(inheritedDir)
    const bend = tgt.dot(flexPerp)
    // Strictly [0, maxFlexAngle]: zero negative hyper-extension and zero out-of-plane sideways bend
    const angle = clamp(Math.atan2(bend, along), 0, maxFlexAngle)
    const hingeQ = new THREE.Quaternion().setFromAxisAngle(hingeAxis, angle)
    const targetWorldQ = hingeQ.multiply(inheritedWorldQ).normalize()
    const localQ = parentWorldQuatTmp.clone().invert().multiply(targetWorldQ).normalize()
    applyLocalTarget(key, localQ, dt)
  }

  function solveClavicle(key, upperArmTargetDir, dt) {
    const rd = restData.get(key)
    if (!rd) return
    const lift = clamp((upperArmTargetDir.dot(charUp) - 0.12) * 0.42, 0, 0.36)
    if (lift <= 0.01) {
      applyLocalTarget(key, rd.restLocalQuat, dt)
      return
    }
    if (rd.bone.parent) rd.bone.parent.getWorldQuaternion(parentWorldQuatTmp)
    else parentWorldQuatTmp.copy(IDENTITY_QUAT)
    const inheritedWorldQ = parentWorldQuatTmp.clone().multiply(rd.restLocalQuat).normalize()
    const inheritedDeltaQ = inheritedWorldQ.clone().multiply(rd.restWorldQuatInv)
    const inheritedDir = rd.restDir.clone().applyQuaternion(inheritedDeltaQ).normalize()
    const axis = new THREE.Vector3().crossVectors(inheritedDir, charUp)
    if (axis.lengthSq() < 1e-6) {
      applyLocalTarget(key, rd.restLocalQuat, dt)
      return
    }
    axis.normalize()
    const liftWorldQ = new THREE.Quaternion().setFromAxisAngle(axis, lift)
    const targetWorldQ = liftWorldQ.multiply(inheritedWorldQ).normalize()
    const localQ = parentWorldQuatTmp.clone().invert().multiply(targetWorldQ).normalize()
    applyLocalTarget(key, localQ, dt)
  }

  function applyHipTranslation(worldOffset, dt) {
    const rd = restData.get("hips")
    if (!rd) return
    targetHipWorldOffset.copy(worldOffset)
    const diff = smoothHipWorldOffset.distanceTo(worldOffset)
    // Suppress tiny standing foot-noise bobbing (< 1.5% hip height) when smoothness > 0
    const dead = smoothness > 1e-4 ? smoothstep(hipWorldY * 0.008, hipWorldY * 0.035, diff) : 1
    const baseRate = smoothness <= 1e-4 ? 1000 : THREE.MathUtils.lerp(14, 6.5, smoothness)
    const alpha = hasLiveFrame && smoothness > 1e-4
      ? 1 - Math.exp(-baseRate * (0.2 + 0.8 * dead) * clamp(dt || 1 / 30, 1 / 240, 0.12))
      : 1
    smoothHipWorldOffset.lerp(worldOffset, alpha)
    writeHipOffsetToBone(rd)
  }

  function writeHipOffsetToBone(rd) {
    if (rd.bone.parent) {
      rd.bone.parent.getWorldPosition(parentWorldPosTmp)
      rd.bone.parent.getWorldQuaternion(parentWorldQuatTmp)
      rd.bone.parent.getWorldScale(parentWorldScaleTmp)
      const localDelta = smoothHipWorldOffset.clone().applyQuaternion(parentWorldQuatTmp.clone().invert())
      localDelta.x /= Math.abs(parentWorldScaleTmp.x) > 1e-5 ? parentWorldScaleTmp.x : 1
      localDelta.y /= Math.abs(parentWorldScaleTmp.y) > 1e-5 ? parentWorldScaleTmp.y : 1
      localDelta.z /= Math.abs(parentWorldScaleTmp.z) > 1e-5 ? parentWorldScaleTmp.z : 1
      rd.bone.position.copy(rd.restLocalPos).add(localDelta)
    } else {
      rd.bone.position.copy(rd.restLocalPos).add(smoothHipWorldOffset)
    }
    rd.bone.updateMatrixWorld(true)
  }

  function interpolateStep(dt) {
    if (!hasLiveFrame || smoothness <= 1e-4) return
    const safeDt = clamp(Number.isFinite(dt) && dt > 0 ? dt : 1 / 60, 1 / 240, 0.08)
    for (const key of trackedKeys) {
      const rd = restData.get(key)
      const goal = targetQuats.get(key)
      const prev = smoothQuats.get(key)
      if (!rd || !goal || !prev) continue
      const alpha = dampedSlerpAlpha(prev, goal, safeDt, smoothness, EXTREMITY_BONE_KEYS.has(key))
      prev.slerp(goal, alpha).normalize()
      rd.bone.quaternion.copy(prev)
    }
    const hipsRd = restData.get("hips")
    if (hipsRd) {
      const rate = THREE.MathUtils.lerp(14, 6.5, smoothness)
      smoothHipWorldOffset.lerp(targetHipWorldOffset, 1 - Math.exp(-rate * safeDt))
      writeHipOffsetToBone(hipsRd)
    }
    modelRoot.updateMatrixWorld(true)
  }

  function update(rawWorldLandmarks, rawImageLandmarks = null, dt = 1 / 30) {
    const safeDt = clamp(Number.isFinite(dt) && dt > 0 ? dt : 1 / 30, 1 / 240, 0.15)
    const worldLandmarks = worldFilter.filterFrame(rawWorldLandmarks, safeDt)
    const imageLandmarks = rawImageLandmarks ? imageFilter.filterFrame(rawImageLandmarks, safeDt) : null
    const extracted = extractLandmarks(worldLandmarks)
    if (!extracted) return { tracked: false, fullBody: false, upperBody: false }
    const { points: P, vis } = extracted

    const hasTorso = isVisible(vis, [MP.L_SHOULDER, MP.R_SHOULDER, MP.L_HIP, MP.R_HIP], 0.35)
    if (!hasTorso || !P[MP.L_SHOULDER] || !P[MP.R_SHOULDER] || !P[MP.L_HIP] || !P[MP.R_HIP]) {
      return { tracked: false, fullBody: false, upperBody: false }
    }

    // Track uncalibrated torso yaw/pitch for one-click neutral calibration
    const rawLShoulder = worldLandmarks[mirror ? MP.R_SHOULDER : MP.L_SHOULDER]
    const rawRShoulder = worldLandmarks[mirror ? MP.L_SHOULDER : MP.R_SHOULDER]
    const rawLHip = worldLandmarks[mirror ? MP.R_HIP : MP.L_HIP]
    const rawRHip = worldLandmarks[mirror ? MP.L_HIP : MP.R_HIP]
    if (rawLShoulder && rawRShoulder && rawLHip && rawRHip) {
      const sLeftX = (mirror ? -rawLShoulder.x : rawLShoulder.x) - (mirror ? -rawRShoulder.x : rawRShoulder.x)
      const sLeftZ = ((-rawLShoulder.z) - (-rawRShoulder.z)) * depthScale
      lastRawYaw = Math.atan2(-sLeftZ, sLeftX)
      const tMidY = ((-rawLShoulder.y - rawRShoulder.y) * 0.5) - ((-rawLHip.y - rawRHip.y) * 0.5)
      const tMidZ = (((-rawLShoulder.z - rawRShoulder.z) * 0.5) - ((-rawLHip.z - rawRHip.z) * 0.5)) * depthScale
      lastRawPitch = Math.atan2(tMidZ, Math.max(0.05, tMidY))
    }

    const hipMid = P[MP.L_HIP].clone().add(P[MP.R_HIP]).multiplyScalar(0.5)
    const shoulderMid = P[MP.L_SHOULDER].clone().add(P[MP.R_SHOULDER]).multiplyScalar(0.5)
    const pelvisLeft = safeUnit(P[MP.L_HIP].clone().sub(P[MP.R_HIP]), charLeft)
    const shoulderLeft = safeUnit(P[MP.L_SHOULDER].clone().sub(P[MP.R_SHOULDER]), charLeft)
    const torsoUpRaw = safeUnit(shoulderMid.clone().sub(hipMid), charUp)

    // 1. Upright balanced Hips & Chest (use wider shoulder+hip yaw consensus so narrow hip Z noise doesn't cause drunk sway)
    const hipsLeft = safeUnit(shoulderLeft.clone().multiplyScalar(0.55).addScaledVector(pelvisLeft, 0.45), charLeft)
    const pelvisUp = safeUnit(charUp.clone().lerp(torsoUpRaw, 0.22), charUp)
    const hipsBasis = buildBasisQuat(hipsLeft, pelvisUp, charLeft, charUp)
    const hipsDelta = hipsBasis.clone().multiply(charAlignInvQ).normalize()

    const chestUp = safeUnit(charUp.clone().lerp(torsoUpRaw, 0.72), charUp)
    const chestBasisRaw = buildBasisQuat(shoulderLeft, chestUp, charLeft, charUp)
    const chestDeltaRaw = chestBasisRaw.clone().multiply(charAlignInvQ).normalize()
    // Clamp upper-torso bend & twist relative to hips to natural human balance range (~34 deg)
    const chestRelHips = clampQuaternionAngle(hipsDelta.clone().invert().multiply(chestDeltaRaw), 0.60)
    const chestDelta = hipsDelta.clone().multiply(chestRelHips).normalize()

    // Reset hip position to rest before measuring grounded feet at the end of the pass
    const hipsRd = restData.get("hips")
    if (hipsRd) hipsRd.bone.position.copy(hipsRd.restLocalPos)

    applyWorldDelta("hips", hipsDelta, safeDt)

    if (spineKeys.length) {
      for (let i = 0; i < spineKeys.length; i++) {
        const w = (i + 1) / spineKeys.length
        const segDelta = hipsDelta.clone().slerp(chestDelta, w).normalize()
        applyWorldDelta(spineKeys[i], segDelta, safeDt, 0.65)
      }
    }

    // 2. Natural Upright Head & Neck (avoid noisy 5cm eye-mouth Z pitch that makes characters droop like zombies)
    const hasHead = isVisible(vis, [MP.NOSE, MP.L_EAR, MP.R_EAR], 0.40)
    if (hasHead && P[MP.NOSE] && P[MP.L_EAR] && P[MP.R_EAR]) {
      const chestLeftAxis = charLeft.clone().applyQuaternion(chestDelta).normalize()
      const chestUpAxis = charUp.clone().applyQuaternion(chestDelta).normalize()
      const chestFwdAxis = charFwd.clone().applyQuaternion(chestDelta).normalize()

      const earMid = P[MP.L_EAR].clone().add(P[MP.R_EAR]).multiplyScalar(0.5)
      const earSpan = Math.max(0.08, P[MP.L_EAR].distanceTo(P[MP.R_EAR]))
      const noseRel = P[MP.NOSE].clone().sub(earMid)

      // Yaw from horizontal nose offset relative to ear midpoint (very stable in camera X)
      const noseLeft = noseRel.dot(chestLeftAxis)
      const noseFwd = Math.max(0.04, noseRel.dot(chestFwdAxis))
      const headYaw = clamp(Math.atan2(noseLeft, noseFwd) * 0.72, -0.78, 0.78)

      // Pitch from nose height relative to ears (pure vertical ratio -> zero monocular Z noise!)
      const pitchRatio = noseRel.dot(chestUpAxis) / earSpan
      const headPitch = clamp(-(pitchRatio + 0.04) * 0.95, -0.45, 0.45)

      // Roll from eye line (or ear line) tilt in the chest XY plane
      const eyePair = P[MP.L_EYE] && P[MP.R_EYE]
        ? P[MP.L_EYE].clone().sub(P[MP.R_EYE])
        : P[MP.L_EAR].clone().sub(P[MP.R_EAR])
      const headRoll = clamp(Math.atan2(eyePair.dot(chestUpAxis), Math.max(0.03, eyePair.dot(chestLeftAxis))) * 0.65, -0.42, 0.42)

      // Convert local (pitch, yaw, roll) around (chestLeft, chestUp, chestFwd) into world delta
      const localHeadQ = new THREE.Quaternion().setFromEuler(new THREE.Euler(headPitch, headYaw, headRoll, "YXZ"))
      const worldHeadRelChest = chestDelta.clone().multiply(charAlignQ).multiply(localHeadQ).multiply(charAlignInvQ).multiply(chestDelta.clone().invert())
      const safeHeadDelta = worldHeadRelChest.multiply(chestDelta).normalize()

      if (bones.has("neck")) {
        const neckDelta = chestDelta.clone().slerp(safeHeadDelta, 0.40).normalize()
        applyWorldDelta("neck", neckDelta, safeDt, 0.50)
      }
      if (bones.has("head")) {
        applyWorldDelta("head", safeHeadDelta, safeDt, 0.85)
      }
    } else {
      decayBoneToRest("neck", safeDt)
      decayBoneToRest("head", safeDt)
    }

    // 3. Arms (Clavicle -> Upper Arm with elbow-bend pole twist -> Forearm -> Hand)
    const armConfigs = [
      {
        side: "left",
        shoulderKey: "leftshoulder",
        armKey: "leftarm",
        forearmKey: "leftforearm",
        handKey: "lefthand",
        sIdx: MP.L_SHOULDER,
        eIdx: MP.L_ELBOW,
        wIdx: MP.L_WRIST,
        iIdx: MP.L_INDEX,
        pIdx: MP.L_PINKY,
      },
      {
        side: "right",
        shoulderKey: "rightshoulder",
        armKey: "rightarm",
        forearmKey: "rightforearm",
        handKey: "righthand",
        sIdx: MP.R_SHOULDER,
        eIdx: MP.R_ELBOW,
        wIdx: MP.R_WRIST,
        iIdx: MP.R_INDEX,
        pIdx: MP.R_PINKY,
      },
    ]

    for (const cfg of armConfigs) {
      const upperOk = isVisible(vis, [cfg.sIdx, cfg.eIdx], MIN_VISIBILITY) && P[cfg.sIdx] && P[cfg.eIdx]
      const lowerOk = upperOk && isVisible(vis, [cfg.wIdx], MIN_VISIBILITY) && P[cfg.wIdx]
      if (upperOk) {
        const upperDir = safeUnit(P[cfg.eIdx].clone().sub(P[cfg.sIdx]), restData.get(cfg.armKey)?.restDir ?? charLeft)
        const forearmDir = lowerOk ? safeUnit(P[cfg.wIdx].clone().sub(P[cfg.eIdx]), upperDir) : null
        solveClavicle(cfg.shoulderKey, upperDir, safeDt)
        solveLimbSegment(cfg.armKey, upperDir, safeDt, {
          poleTargetDir: forearmDir,
          restFlexAxis: charFwd,
          maxTwist: 1.75,
          bendMin: 0.16,
          bendMax: 0.40,
        })
        if (lowerOk && forearmDir) {
          solveHingeSegment(cfg.forearmKey, forearmDir, safeDt, {
            restFlexAxis: charFwd,
            maxFlexAngle: 2.55,
          })
          const handOk = isVisible(vis, [cfg.iIdx, cfg.pIdx], MIN_EXTREMITY_VISIBILITY) && P[cfg.iIdx] && P[cfg.pIdx]
          if (handOk && bones.has(cfg.handKey)) {
            const handMid = P[cfg.iIdx].clone().add(P[cfg.pIdx]).multiplyScalar(0.5)
            const handDir = safeUnit(handMid.sub(P[cfg.wIdx]), forearmDir)
            // Keep wrists crisp & athletic (blend 35%, max 23 deg) so noisy finger points never cause zombie drooped hands
            solveLimbSegment(cfg.handKey, handDir, safeDt, { maxLocalAngle: 0.40, blendWeight: 0.35 })
          } else {
            decayBoneToRest(cfg.handKey, safeDt)
          }
        } else {
          decayBoneToRest(cfg.forearmKey, dt)
          decayBoneToRest(cfg.handKey, dt)
        }
      } else {
        decayBoneToRest(cfg.shoulderKey, dt)
        decayBoneToRest(cfg.armKey, dt)
        decayBoneToRest(cfg.forearmKey, dt)
        decayBoneToRest(cfg.handKey, dt)
      }
    }

    // 4. Legs (Thigh with backward knee-bend pole twist -> Shin -> Foot)
    const legConfigs = [
      {
        thighKey: "leftupleg",
        shinKey: "leftleg",
        footKey: "leftfoot",
        hIdx: MP.L_HIP,
        kIdx: MP.L_KNEE,
        aIdx: MP.L_ANKLE,
        heelIdx: MP.L_HEEL,
        toeIdx: MP.L_FOOT_INDEX,
      },
      {
        thighKey: "rightupleg",
        shinKey: "rightleg",
        footKey: "rightfoot",
        hIdx: MP.R_HIP,
        kIdx: MP.R_KNEE,
        aIdx: MP.R_ANKLE,
        heelIdx: MP.R_HEEL,
        toeIdx: MP.R_FOOT_INDEX,
      },
    ]

    let trackedLegs = 0
    for (const cfg of legConfigs) {
      const thighOk = isVisible(vis, [cfg.hIdx, cfg.kIdx], MIN_VISIBILITY) && P[cfg.hIdx] && P[cfg.kIdx]
      const shinOk = thighOk && isVisible(vis, [cfg.aIdx], MIN_VISIBILITY) && P[cfg.aIdx]
      if (thighOk) {
        trackedLegs += 1
        const thighDir = safeUnit(P[cfg.kIdx].clone().sub(P[cfg.hIdx]), new THREE.Vector3(0, -1, 0))
        const shinDir = shinOk ? safeUnit(P[cfg.aIdx].clone().sub(P[cfg.kIdx]), thighDir) : null
        solveLimbSegment(cfg.thighKey, thighDir, safeDt, {
          poleTargetDir: shinDir,
          restFlexAxis: charBack,
          maxTwist: 0.60,
          rejectOppositePole: true,
          bendMin: 0.28,
          bendMax: 0.58,
        })
        if (shinOk && shinDir) {
          solveHingeSegment(cfg.shinKey, shinDir, safeDt, {
            restFlexAxis: charBack,
            maxFlexAngle: 2.48,
          })
          const footOk = isVisible(vis, [cfg.heelIdx, cfg.toeIdx], MIN_EXTREMITY_VISIBILITY) && P[cfg.heelIdx] && P[cfg.toeIdx]
          if (footOk && bones.has(cfg.footKey)) {
            const rawFoot = P[cfg.toeIdx].clone().sub(P[cfg.heelIdx])
            // Flatten noisy monocular foot pitch so feet stay naturally level on ground instead of pointing up/down
            rawFoot.y *= 0.35
            const footDir = safeUnit(rawFoot, charFwd)
            solveLimbSegment(cfg.footKey, footDir, safeDt, { maxLocalAngle: 0.35, blendWeight: 0.45 })
          } else {
            decayBoneToRest(cfg.footKey, safeDt)
          }
        } else {
          decayBoneToRest(cfg.shinKey, dt)
          decayBoneToRest(cfg.footKey, dt)
        }
      } else {
        decayBoneToRest(cfg.thighKey, dt)
        decayBoneToRest(cfg.shinKey, dt)
        decayBoneToRest(cfg.footKey, dt)
      }
    }

    // 5. Full-body vertical foot grounding (squats/crouches/kicks) + optional lateral root motion
    modelRoot.updateMatrixWorld(true)
    const desiredWorldOffset = new THREE.Vector3()
    if (trackedLegs > 0 && groundProbeBones.length > 0) {
      const liveMinFootY = measureMinFootWorldY()
      const groundDeltaY = clamp(restMinFootY - liveMinFootY, -hipWorldY * 0.65, hipWorldY * 0.35)
      desiredWorldOffset.y = groundDeltaY
    }

    if (rootMotion && Array.isArray(imageLandmarks) && imageLandmarks.length > MP.R_HIP) {
      const iLHip = imageLandmarks[MP.L_HIP]
      const iRHip = imageLandmarks[MP.R_HIP]
      if (iLHip && iRHip && Number.isFinite(iLHip.x) && Number.isFinite(iRHip.x)) {
        const imgHipX = (iLHip.x + iRHip.x) * 0.5
        lastRawImgHipX = imgHipX
        if (!hasAutoCenteredX) {
          calibImgHipX = imgHipX
          hasAutoCenteredX = true
        }
        const dx = imgHipX - calibImgHipX
        // Raw image +x is subject's left (camera viewer right); mirrored mode flips left/right on screen
        const lateralMeters = clamp((mirror ? -dx : dx) * hipWorldY * 1.45, -hipWorldY * 1.0, hipWorldY * 1.0)
        desiredWorldOffset.addScaledVector(charLeft, lateralMeters)
      }
      // Jump lift when both ankles visibly rise above the standing floor baseline in image space
      if (trackedLegs === 2 && imageLandmarks.length > MP.R_ANKLE) {
        const iLAnkle = imageLandmarks[MP.L_ANKLE]
        const iRAnkle = imageLandmarks[MP.R_ANKLE]
        if (iLAnkle && iRAnkle && Number.isFinite(iLAnkle.y) && Number.isFinite(iRAnkle.y)
          && (iLAnkle.visibility ?? 1) >= MIN_VISIBILITY && (iRAnkle.visibility ?? 1) >= MIN_VISIBILITY) {
          const lowestAnkleImgY = Math.max(iLAnkle.y, iRAnkle.y)
          lastRawFloorImgY = lowestAnkleImgY
          // Slowly adapt floor baseline downward (larger image Y) when standing flat on ground
          if (!calibFloorImgY) calibFloorImgY = lowestAnkleImgY
          else if (lowestAnkleImgY > calibFloorImgY) calibFloorImgY = THREE.MathUtils.lerp(calibFloorImgY, lowestAnkleImgY, 0.08)
          const jumpDelta = calibFloorImgY - lowestAnkleImgY - 0.055
          if (jumpDelta > 0) {
            jumpHoldFrames += 1
            if (jumpHoldFrames >= 2) {
              desiredWorldOffset.y += clamp(jumpDelta * hipWorldY * 2.1, 0, hipWorldY * 0.65)
            }
          } else {
            jumpHoldFrames = 0
          }
        }
      }
    }
    applyHipTranslation(desiredWorldOffset, safeDt)
    hasLiveFrame = true

    return {
      tracked: true,
      fullBody: trackedLegs >= 2,
      upperBody: true,
      trackedLegs,
      boneCount: bones.size,
    }
  }

  function calibrate() {
    calibYaw = lastRawYaw
    calibPitch = clamp(lastRawPitch, -0.45, 0.45)
    calibImgHipX = lastRawImgHipX
    if (lastRawFloorImgY > 0.1) calibFloorImgY = lastRawFloorImgY
  }

  function resetCalibration() {
    calibYaw = 0
    calibPitch = 0
    calibImgHipX = 0.5
    hasAutoCenteredX = false
    calibFloorImgY = 0
  }

  function resetPose() {
    hasLiveFrame = false
    hasAutoCenteredX = false
    jumpHoldFrames = 0
    worldFilter.reset()
    imageFilter.reset()
    smoothHipWorldOffset.set(0, 0, 0)
    targetHipWorldOffset.set(0, 0, 0)
    for (const [key, rd] of restData) {
      rd.bone.position.copy(rd.restLocalPos)
      rd.bone.quaternion.copy(rd.restLocalQuat)
      rd.bone.scale.copy(rd.restLocalScale)
      smoothQuats.set(key, rd.restLocalQuat.clone())
      targetQuats.set(key, rd.restLocalQuat.clone())
    }
    modelRoot.updateMatrixWorld(true)
  }

  return {
    update,
    interpolateStep,
    calibrate,
    resetCalibration,
    resetPose,
    get trackedBoneCount() { return bones.size },
    get mirror() { return mirror },
    set mirror(v) { mirror = Boolean(v) },
    get rootMotion() { return rootMotion },
    set rootMotion(v) { rootMotion = Boolean(v) },
    get smoothness() { return smoothness },
    set smoothness(v) {
      smoothness = clamp(Number(v) || 0, 0, 1)
      worldFilter.setSmoothness(smoothness)
      imageFilter.setSmoothness(smoothness)
    },
  }
}
