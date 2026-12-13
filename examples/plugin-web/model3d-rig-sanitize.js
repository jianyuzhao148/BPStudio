"use strict"
import * as THREE from "three"
import { inspectSkeleton, normalizeBoneKey } from "./model3d-retarget.js"

const SKIRT_NAME_RE = /\b(?:skirt|dress|cloth|coat|cape|cloak|robe|tunic|apron|frill|gown|pleat)\b/i
const RIBBON_NAME_RE = /\b(?:ribbon|sash|bow|belt|tail|scarf|streamer|tassel)\b/i
const HAIR_NAME_RE = /\b(?:hair|ponytail|bangs|braid|twintail|pigtail)\b/i
const HEAD_NAME_RE = /\b(?:hat|helmet|crown|cap|head|face|eye|eyes|glasses|mask|ear|ears|horn|horns)\b/i
const ARM_NAME_RE = /\b(?:arm|sleeve|hand|glove|mitten|gauntlet|wrist)\b/i
const LEG_NAME_RE = /\b(?:leg|boot|shoe|foot|feet|thigh|calf|shin|greave|sock|stocking)\b/i

const BONE_FAMILIES = {
  head: new Set(["head", "neck"]),
  torso: new Set(["hips", "spine", "spine1", "spine2"]),
  leftArm: new Set(["leftshoulder", "leftarm", "leftforearm", "lefthand"]),
  rightArm: new Set(["rightshoulder", "rightarm", "rightforearm", "righthand"]),
  leftLeg: new Set(["leftupleg", "leftleg", "leftfoot", "lefttoebase"]),
  rightLeg: new Set(["rightupleg", "rightleg", "rightfoot", "righttoebase"]),
}

const ALL_LEG_KEYS = new Set([...BONE_FAMILIES.leftLeg, ...BONE_FAMILIES.rightLeg])
const ALL_DISTAL_ARM_KEYS = new Set(["leftarm", "leftforearm", "lefthand", "rightarm", "rightforearm", "righthand"])
const ALL_ARM_KEYS = new Set([...BONE_FAMILIES.leftArm, ...BONE_FAMILIES.rightArm])

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(edge0, edge1, x) {
  if (Math.abs(edge1 - edge0) < 1e-6) return x >= edge1 ? 1 : 0
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1)
  return t * t * (3 - 2 * t)
}

function getMeshProbeName(mesh) {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
  const matNames = mats.map((m) => m?.name || "").join(" ")
  return [mesh.name || "", mesh.parent?.name || "", matNames].join(" ").replace(/[_-]+/g, " ")
}

function setVertexWeights(idxArr, wArr, vertIndex, entries) {
  const valid = entries.filter((e) => e && e[0] >= 0 && e[1] > 1e-5).sort((a, b) => b[1] - a[1]).slice(0, 4)
  if (!valid.length) return
  const total = valid.reduce((s, e) => s + e[1], 0) || 1
  const base = vertIndex * 4
  for (let k = 0; k < 4; k++) {
    idxArr[base + k] = k < valid.length ? valid[k][0] : 0
    wArr[base + k] = k < valid.length ? valid[k][1] / total : 0
  }
}

function projectToSegmentT(p, a, b) {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const abz = b.z - a.z
  const len2 = abx * abx + aby * aby + abz * abz
  if (len2 < 1e-10) return 0
  return ((p.x - a.x) * abx + (p.y - a.y) * aby + (p.z - a.z) * abz) / len2
}

function analyzeSubMesh(mesh, boneKeys, origin, leftDir, fwdDir) {
  const posAttr = mesh.geometry?.attributes?.position
  const skinIdx = mesh.geometry?.attributes?.skinIndex
  const skinW = mesh.geometry?.attributes?.skinWeight
  const count = posAttr?.count ?? 0
  const mw = mesh.matrixWorld
  const v = new THREE.Vector3()
  const worldPos = new Float32Array(count * 3)

  let yMin = Infinity, yMax = -Infinity, ySum = 0
  let latMin = Infinity, latMax = -Infinity, latSum = 0
  let fwdMin = Infinity, fwdMax = -Infinity, fwdSum = 0

  for (let i = 0; i < count; i++) {
    v.fromBufferAttribute(posAttr, i).applyMatrix4(mw)
    worldPos[i * 3] = v.x
    worldPos[i * 3 + 1] = v.y
    worldPos[i * 3 + 2] = v.z
    const dx = v.x - origin.x
    const dz = v.z - origin.z
    const lat = dx * leftDir.x + dz * leftDir.z
    const fwd = dx * fwdDir.x + dz * fwdDir.z
    if (v.y < yMin) yMin = v.y
    if (v.y > yMax) yMax = v.y
    ySum += v.y
    if (lat < latMin) latMin = lat
    if (lat > latMax) latMax = lat
    latSum += lat
    if (fwd < fwdMin) fwdMin = fwd
    if (fwd > fwdMax) fwdMax = fwd
    fwdSum += fwd
  }

  const fam = { head: 0, torso: 0, leftArm: 0, rightArm: 0, leftLeg: 0, rightLeg: 0 }
  let totalW = 0
  if (skinIdx && skinW) {
    const idxArr = skinIdx.array
    const wArr = skinW.array
    for (let i = 0; i < count; i++) {
      const base = i * 4
      for (let k = 0; k < 4; k++) {
        const w = wArr[base + k]
        if (w <= 1e-5) continue
        const key = boneKeys[idxArr[base + k]]
        totalW += w
        if (BONE_FAMILIES.head.has(key)) fam.head += w
        else if (BONE_FAMILIES.torso.has(key)) fam.torso += w
        else if (BONE_FAMILIES.leftArm.has(key)) fam.leftArm += w
        else if (BONE_FAMILIES.rightArm.has(key)) fam.rightArm += w
        else if (BONE_FAMILIES.leftLeg.has(key)) fam.leftLeg += w
        else if (BONE_FAMILIES.rightLeg.has(key)) fam.rightLeg += w
      }
    }
  }
  const invW = 1 / Math.max(totalW, 1e-6)
  for (const k of Object.keys(fam)) fam[k] *= invW

  const invN = 1 / Math.max(count, 1)
  return {
    mesh,
    count,
    worldPos,
    probeName: getMeshProbeName(mesh),
    yMin,
    yMax,
    yMean: ySum * invN,
    latMin,
    latMax,
    latMean: latSum * invN,
    fwdMin,
    fwdMax,
    fwdMean: fwdSum * invN,
    fam,
  }
}

function classifyPart(stat, ctx) {
  const { minY, charH, hipsY, neckY, headY, leftLegLat, rightLegLat } = ctx
  const { probeName, yMin, yMax, yMean, latMin, latMax, latMean, fam } = stat
  const touchesGround = yMin <= minY + charH * 0.065
  const spansMidline = latMin < -charH * 0.045 && latMax > charH * 0.045
  const strictlyLeft = latMin > -charH * 0.025 && latMean > charH * 0.03
  const strictlyRight = latMax < charH * 0.025 && latMean < -charH * 0.03

  // 1. Explicit semantic part names take precedence when informative
  if (HAIR_NAME_RE.test(probeName)) return "hair"
  if (RIBBON_NAME_RE.test(probeName)) return "skirt_accessory"
  if (SKIRT_NAME_RE.test(probeName)) return yMax > hipsY + charH * 0.12 ? "torso_dress" : "skirt"
  if (HEAD_NAME_RE.test(probeName)) return "head_rigid"
  if (ARM_NAME_RE.test(probeName)) return latMean >= 0 ? "left_arm" : "right_arm"
  if (LEG_NAME_RE.test(probeName)) return latMean >= 0 ? "left_leg" : "right_leg"

  // 2. Pure geometric + skeleton classification (handles TripoSegmentNode generic tripo_part_N names)
  // Headpiece / Hat / Face sitting cleanly at or above neck
  if (yMin >= neckY - charH * 0.045 && yMean >= neckY + charH * 0.015) {
    return "head_rigid"
  }
  // Long hair / hood draping from above head down below neck
  if (yMax >= headY + charH * 0.10 && yMin < neckY - charH * 0.045) {
    return "hair"
  }
  // Grounded legs / boots
  if (touchesGround && yMax <= hipsY + charH * 0.08) {
    if (strictlyLeft || (!spansMidline && latMean > 0)) return "left_leg"
    if (strictlyRight || (!spansMidline && latMean < 0)) return "right_leg"
  }
  // Upper-body strictly one-sided arm / sleeve / hand parts
  if (strictlyLeft && yMean >= hipsY - charH * 0.02 && yMax <= neckY + charH * 0.08 && fam.leftArm >= 0.45) {
    return "left_arm"
  }
  if (strictlyRight && yMean >= hipsY - charH * 0.02 && yMax <= neckY + charH * 0.08 && fam.rightArm >= 0.45) {
    return "right_arm"
  }
  // Lower non-grounded parts below hips: distinguish thighs vs waist ribbons / sashes vs dedicated skirt
  if (yMax <= hipsY + charH * 0.085 && !touchesGround) {
    if (spansMidline) return "skirt"
    const isLeftSide = latMean >= 0
    const legLat = isLeftSide ? leftLegLat : rightLegLat
    const farOutsideLeg = isLeftSide
      ? (latMax > legLat + charH * 0.065 || Math.abs(latMean - legLat) > charH * 0.055)
      : (latMin < legLat - charH * 0.065 || Math.abs(latMean - legLat) > charH * 0.055)
    if (!farOutsideLeg && (isLeftSide ? fam.leftLeg : fam.rightLeg) >= 0.6) {
      return isLeftSide ? "left_leg" : "right_leg"
    }
    return "skirt_accessory"
  }
  // Midline dress / coat covering torso down over hips/skirt
  if (spansMidline && yMin < hipsY - charH * 0.05 && yMax > hipsY + charH * 0.085) {
    return "torso_dress"
  }
  if (spansMidline && yMin >= hipsY - charH * 0.05) {
    return "torso"
  }
  return "body"
}

function measureArmCenterline(armStats, origin, leftDir, sideSign) {
  const samples = []
  for (const st of armStats) {
    const wp = st.worldPos
    for (let i = 0; i < st.count; i++) {
      const x = wp[i * 3], y = wp[i * 3 + 1], z = wp[i * 3 + 2]
      const s = ((x - origin.x) * leftDir.x + (z - origin.z) * leftDir.z) * sideSign
      samples.push({ s, x, y, z })
    }
  }
  if (samples.length < 24) return null
  samples.sort((a, b) => a.s - b.s)
  const n = samples.length
  const avgBand = (loF, hiF) => {
    const i0 = clamp(Math.floor(n * loF), 0, n - 1)
    const i1 = clamp(Math.max(i0 + 1, Math.floor(n * hiF)), i0 + 1, n)
    const out = new THREE.Vector3()
    for (let i = i0; i < i1; i++) out.add(samples[i])
    return out.multiplyScalar(1 / (i1 - i0))
  }
  const pProx = avgBand(0.04, 0.14)
  const pMidRaw = avgBand(0.44, 0.56)
  const pWrist = avgBand(0.72, 0.84)
  // Smooth elbow slightly toward the shoulder->wrist chord so short chibi sleeves avoid artificial kinks
  const pChord = pProx.clone().lerp(pWrist, 0.55)
  const pMid = pMidRaw.clone().lerp(pChord, 0.5)
  return { pProx, pMid, pWrist }
}

function setBoneWorldPosition(bone, targetWorld) {
  if (!bone?.parent) return
  bone.parent.updateMatrixWorld(true)
  const localPos = bone.parent.worldToLocal(targetWorld.clone())
  bone.position.copy(localPos)
  bone.updateMatrixWorld(true)
}

function repairMisplacedArmChains(modelRoot, skelInfo, statsByRole, ctx) {
  const { origin, leftDir, fwdDir, charH } = ctx
  const bMap = skelInfo.boneByKey
  const spine2Bone = bMap.get("spine2") ?? bMap.get("spine1") ?? bMap.get("spine")
  const spine2Pos = spine2Bone ? spine2Bone.getWorldPosition(new THREE.Vector3()) : origin.clone().add(new THREE.Vector3(0, charH * 0.16, 0))
  const repairedBones = []
  const armGeomBySide = new Map()

  for (const [side, sideSign] of [["left", 1], ["right", -1]]) {
    const armStats = statsByRole.get(side + "_arm")
    if (!armStats?.length) continue
    const measured = measureArmCenterline(armStats, origin, leftDir, sideSign)
    if (!measured) continue

    const shoulderBone = bMap.get(side + "shoulder")
    const armBone = bMap.get(side + "arm")
    const foreArmBone = bMap.get(side + "forearm")
    const handBone = bMap.get(side + "hand")
    if (!armBone || !foreArmBone || !handBone) continue

    const curArm = armBone.getWorldPosition(new THREE.Vector3())
    const curFore = foreArmBone.getWorldPosition(new THREE.Vector3())
    const upperDir = curFore.clone().sub(curArm)
    const upperLen = upperDir.length()
    if (upperLen > 1e-5) upperDir.divideScalar(upperLen)

    const armErr = curArm.distanceTo(measured.pProx)
    const foreErr = curFore.distanceTo(measured.pMid)
    const pointsBackIntoHair = upperDir.dot(fwdDir) < -0.35
    const aboveActualShoulder = curArm.y > measured.pProx.y + charH * 0.055

    const needsRepair = armErr > charH * 0.06 || foreErr > charH * 0.06 || pointsBackIntoHair || aboveActualShoulder
    if (needsRepair) {
      if (shoulderBone) {
        const anchor = spine2Pos.clone()
        anchor.y = measured.pProx.y + charH * 0.012
        const targetShoulder = anchor.lerp(measured.pProx, 0.42)
        setBoneWorldPosition(shoulderBone, targetShoulder)
        repairedBones.push(shoulderBone.name)
      }
      setBoneWorldPosition(armBone, measured.pProx)
      setBoneWorldPosition(foreArmBone, measured.pMid)
      setBoneWorldPosition(handBone, measured.pWrist)
      repairedBones.push(armBone.name, foreArmBone.name, handBone.name)
      armGeomBySide.set(side, measured)
    } else {
      armGeomBySide.set(side, {
        pProx: curArm,
        pMid: curFore,
        pWrist: handBone.getWorldPosition(new THREE.Vector3()),
      })
    }
  }

  if (repairedBones.length > 0) {
    modelRoot.updateMatrixWorld(true)
    const updatedSkeletons = new Set()
    const invBind = new THREE.Matrix4()
    const meshToBind = new THREE.Matrix4()
    for (const mesh of skelInfo.skinnedMeshes) {
      const skeleton = mesh.skeleton
      if (!skeleton || updatedSkeletons.has(skeleton)) continue
      updatedSkeletons.add(skeleton)
      const detached = mesh.bindMode === THREE.DetachedBindMode || mesh.bindMode === "detached"
      if (!detached) {
        invBind.copy(mesh.bindMatrix).invert()
        meshToBind.multiplyMatrices(mesh.matrixWorld, invBind)
      }
      for (let i = 0; i < skeleton.bones.length; i++) {
        const bone = skeleton.bones[i]
        if (!bone) continue
        if (!skeleton.boneInverses[i]) skeleton.boneInverses[i] = new THREE.Matrix4()
        skeleton.boneInverses[i].copy(bone.matrixWorld).invert()
        if (!detached) skeleton.boneInverses[i].multiply(meshToBind)
      }
      skeleton.update()
    }
  }

  return { repairedBones, armGeomBySide }
}

function buildBoneIndexLookup(mesh) {
  const map = new Map()
  const bones = mesh.skeleton?.bones ?? []
  for (let i = 0; i < bones.length; i++) {
    const key = normalizeBoneKey(bones[i].name)
    if (key && !map.has(key)) map.set(key, i)
  }
  return { map, keys: bones.map((b) => normalizeBoneKey(b.name)) }
}

function purifyMeshWeights(stat, role, armGeomBySide, ctx) {
  const { mesh, count, worldPos } = stat
  const skinIdx = mesh.geometry?.attributes?.skinIndex
  const skinW = mesh.geometry?.attributes?.skinWeight
  if (!skinIdx || !skinW || !mesh.skeleton?.bones?.length) return false

  const { map: bIdx, keys: boneKeys } = buildBoneIndexLookup(mesh)
  const idxArr = skinIdx.array
  const wArr = skinW.array
  const { charH, hipsY, neckY, spine2Y, origin, leftDir } = ctx

  const headIdx = bIdx.get("head") ?? -1
  const neckIdx = bIdx.get("neck") ?? headIdx
  const hipsIdx = bIdx.get("hips") ?? -1
  const spineIdx = bIdx.get("spine") ?? hipsIdx
  const spine1Idx = bIdx.get("spine1") ?? spineIdx
  const spine2Idx = bIdx.get("spine2") ?? spine1Idx

  if (role === "head_rigid") {
    if (headIdx < 0) return false
    for (let i = 0; i < count; i++) {
      const wy = worldPos[i * 3 + 1]
      const neckBlend = neckIdx !== headIdx && wy < neckY + charH * 0.015
        ? 0.3 * (1 - smoothstep(neckY - charH * 0.025, neckY + charH * 0.015, wy))
        : 0
      setVertexWeights(idxArr, wArr, i, neckBlend > 0.01 ? [[headIdx, 1 - neckBlend], [neckIdx, neckBlend]] : [[headIdx, 1]])
    }
    skinIdx.needsUpdate = true
    skinW.needsUpdate = true
    return true
  }

  if (role === "hair") {
    if (headIdx < 0) return false
    for (let i = 0; i < count; i++) {
      setVertexWeights(idxArr, wArr, i, [[headIdx, 1]])
    }
    skinIdx.needsUpdate = true
    skinW.needsUpdate = true
    return true
  }

  if (role === "skirt_accessory" || role === "skirt") {
    if (hipsIdx < 0) return false
    for (let i = 0; i < count; i++) {
      const wy = worldPos[i * 3 + 1]
      const waistBlend = spineIdx !== hipsIdx && wy > hipsY - charH * 0.015
        ? 0.25 * smoothstep(hipsY - charH * 0.015, hipsY + charH * 0.035, wy)
        : 0
      setVertexWeights(idxArr, wArr, i, waistBlend > 0.01 ? [[hipsIdx, 1 - waistBlend], [spineIdx, waistBlend]] : [[hipsIdx, 1]])
    }
    skinIdx.needsUpdate = true
    skinW.needsUpdate = true
    return true
  }

  if (role === "left_arm" || role === "right_arm") {
    const side = role === "left_arm" ? "left" : "right"
    const geom = armGeomBySide.get(side)
    const armI = bIdx.get(side + "arm") ?? -1
    const foreI = bIdx.get(side + "forearm") ?? armI
    const handI = bIdx.get(side + "hand") ?? foreI
    const shI = bIdx.get(side + "shoulder") ?? spine2Idx
    if (!geom || armI < 0) return false

    const p = new THREE.Vector3()
    for (let i = 0; i < count; i++) {
      p.set(worldPos[i * 3], worldPos[i * 3 + 1], worldPos[i * 3 + 2])
      const t1 = projectToSegmentT(p, geom.pProx, geom.pMid)
      const t2 = projectToSegmentT(p, geom.pMid, geom.pWrist)
      const u = t1 < 1 ? t1 : 1 + Math.max(0, t2)

      if (u <= 0.12) {
        const shW = 0.4 * (1 - smoothstep(-0.35, 0.12, u))
        setVertexWeights(idxArr, wArr, i, shI >= 0 && shI !== armI ? [[armI, 1 - shW], [shI, shW]] : [[armI, 1]])
      } else if (u < 1.28) {
        const elbowW = smoothstep(0.70, 1.28, u)
        setVertexWeights(idxArr, wArr, i, [[armI, 1 - elbowW], [foreI, elbowW]])
      } else {
        const wristW = smoothstep(1.65, 2.08, u)
        setVertexWeights(idxArr, wArr, i, [[foreI, 1 - wristW], [handI, wristW]])
      }
    }
    skinIdx.needsUpdate = true
    skinW.needsUpdate = true
    return true
  }

  if (role === "left_leg" || role === "right_leg") {
    const allowed = role === "left_leg" ? BONE_FAMILIES.leftLeg : BONE_FAMILIES.rightLeg
    const fallbackIdx = bIdx.get(role === "left_leg" ? "leftleg" : "rightleg")
      ?? bIdx.get(role === "left_leg" ? "leftupleg" : "rightupleg") ?? hipsIdx
    for (let i = 0; i < count; i++) {
      const base = i * 4
      const kept = []
      for (let k = 0; k < 4; k++) {
        const bi = idxArr[base + k]
        const w = wArr[base + k]
        if (w > 1e-5 && allowed.has(boneKeys[bi])) kept.push([bi, w])
      }
      setVertexWeights(idxArr, wArr, i, kept.length ? kept : [[fallbackIdx, 1]])
    }
    skinIdx.needsUpdate = true
    skinW.needsUpdate = true
    return true
  }

  if (role === "torso_dress" || role === "torso") {
    if (hipsIdx < 0) return false
    for (let i = 0; i < count; i++) {
      const wx = worldPos[i * 3]
      const wy = worldPos[i * 3 + 1]
      const wz = worldPos[i * 3 + 2]
      const absLat = Math.abs((wx - origin.x) * leftDir.x + (wz - origin.z) * leftDir.z)
      const base = i * 4

      // Lower skirt portion of combined dress: 100% Hips below waist, smoothly blending into Spine above waist
      if (role === "torso_dress" && wy <= hipsY + charH * 0.03) {
        const waistT = smoothstep(hipsY - charH * 0.02, hipsY + charH * 0.03, wy)
        const spineW = spineIdx !== hipsIdx ? waistT * 0.35 : 0
        setVertexWeights(idxArr, wArr, i, spineW > 0.01 ? [[hipsIdx, 1 - spineW], [spineIdx, spineW]] : [[hipsIdx, 1]])
        continue
      }

      // Upper bodice: strip ALL leg leakage and distal arm/hand leakage; only allow shoulder near actual upper armholes
      const allowShoulder = wy >= spine2Y - charH * 0.06 && absLat >= charH * 0.055
      const map = new Map()
      let movedToTorso = 0
      const fallbackTorso = wy > (hipsY + spine2Y) * 0.5 ? spine1Idx : spineIdx
      for (let k = 0; k < 4; k++) {
        const bi = idxArr[base + k]
        const w = wArr[base + k]
        if (w <= 1e-5) continue
        const key = boneKeys[bi]
        if (ALL_LEG_KEYS.has(key) || ALL_DISTAL_ARM_KEYS.has(key) || (!allowShoulder && ALL_ARM_KEYS.has(key))) {
          movedToTorso += w
        } else {
          map.set(bi, (map.get(bi) || 0) + w)
        }
      }
      if (movedToTorso > 1e-5) {
        map.set(fallbackTorso, (map.get(fallbackTorso) || 0) + movedToTorso)
        setVertexWeights(idxArr, wArr, i, [...map.entries()])
      }
    }
    skinIdx.needsUpdate = true
    skinW.needsUpdate = true
    return true
  }

  return false
}

export function sanitizeMultiPartRig(modelRoot) {
  if (!modelRoot) return { sanitized: false, partRoles: null, repairedBones: [], roleSummary: {} }
  modelRoot.updateMatrixWorld(true)
  const skelInfo = inspectSkeleton(modelRoot)
  const substantive = skelInfo.skinnedMeshes.filter(
    (m) => (m.geometry?.attributes?.position?.count ?? 0) >= 100 && m.skeleton?.bones?.length >= 4,
  )
  if (substantive.length < 2) {
    return { sanitized: false, partRoles: null, repairedBones: [], roleSummary: {} }
  }

  const charBox = new THREE.Box3().setFromObject(modelRoot)
  const minY = charBox.min.y
  const charH = Math.max(0.1, charBox.max.y - minY)
  const bMap = skelInfo.boneByKey
  const getPos = (k) => bMap.get(k)?.getWorldPosition(new THREE.Vector3()) ?? null

  const hipsPos = getPos("hips") ?? new THREE.Vector3((charBox.min.x + charBox.max.x) * 0.5, minY + charH * 0.36, (charBox.min.z + charBox.max.z) * 0.5)
  const neckPos = getPos("neck") ?? getPos("spine2") ?? new THREE.Vector3(hipsPos.x, minY + charH * 0.58, hipsPos.z)
  const headPos = getPos("head") ?? new THREE.Vector3(hipsPos.x, neckPos.y + charH * 0.04, hipsPos.z)
  const spine2Pos = getPos("spine2") ?? new THREE.Vector3(hipsPos.x, (hipsPos.y + neckPos.y) * 0.5, hipsPos.z)

  const fwdDir = (skelInfo.forwardDir ? skelInfo.forwardDir.clone() : new THREE.Vector3(0, 0, 1)).setY(0)
  if (fwdDir.lengthSq() < 1e-6) fwdDir.set(0, 0, 1)
  fwdDir.normalize()
  const leftDir = new THREE.Vector3(0, 1, 0).cross(fwdDir).normalize()

  const lUpPos = getPos("leftupleg")
  const rUpPos = getPos("rightupleg")
  if (lUpPos && rUpPos) {
    const legVec = lUpPos.clone().sub(rUpPos).setY(0)
    if (legVec.dot(leftDir) < 0) leftDir.negate()
  }
  const leftLegLat = lUpPos ? (lUpPos.x - hipsPos.x) * leftDir.x + (lUpPos.z - hipsPos.z) * leftDir.z : charH * 0.08
  const rightLegLat = rUpPos ? (rUpPos.x - hipsPos.x) * leftDir.x + (rUpPos.z - hipsPos.z) * leftDir.z : -charH * 0.08

  const ctx = {
    origin: hipsPos,
    leftDir,
    fwdDir,
    minY,
    charH,
    hipsY: hipsPos.y,
    neckY: neckPos.y,
    headY: headPos.y,
    spine2Y: spine2Pos.y,
    leftLegLat,
    rightLegLat,
  }

  const partRoles = new Map()
  const statsByRole = new Map()
  const roleSummary = {}
  const stats = []

  for (const mesh of substantive) {
    const boneKeys = mesh.skeleton.bones.map((b) => normalizeBoneKey(b.name))
    const st = analyzeSubMesh(mesh, boneKeys, hipsPos, leftDir, fwdDir)
    const role = classifyPart(st, ctx)
    partRoles.set(mesh, role)
    roleSummary[mesh.name || "mesh"] = role
    if (!statsByRole.has(role)) statsByRole.set(role, [])
    statsByRole.get(role).push(st)
    stats.push({ st, role })
  }

  const { repairedBones, armGeomBySide } = repairMisplacedArmChains(modelRoot, skelInfo, statsByRole, ctx)
  let purifiedCount = 0
  for (const { st, role } of stats) {
    if (purifyMeshWeights(st, role, armGeomBySide, ctx)) purifiedCount += 1
  }

  return {
    sanitized: repairedBones.length > 0 || purifiedCount > 0,
    partRoles,
    repairedBones,
    purifiedCount,
    roleSummary,
  }
}
