"use strict"
import * as THREE from "three"
import { inspectSkeleton, normalizeBoneKey } from "./model3d-retarget.js"

const LEG_KEYS = new Set(["leftupleg", "rightupleg", "leftleg", "rightleg", "leftfoot", "rightfoot", "lefttoebase", "righttoebase"])
const UPPER_NON_SKIRT_KEYS = new Set(["leftshoulder", "rightshoulder", "leftarm", "rightarm", "leftforearm", "rightforearm", "lefthand", "righthand", "head", "neck"])
const HAIR_ALLOWED_KEYS = new Set(["head", "neck", "spine2", "spine1"])
const SKIRT_PART_RE = /\b(?:skirt|dress|cloth|coat|cape|cloak|ribbon|sash|robe|tunic|apron|frill|gown|pleat|bow)\b/i
const HAIR_PART_RE = /\b(?:hair|ponytail|bangs|braid|twintail|pigtail|tassel|plume|pom)\b/i

function mapSanitizedRoleToPhysicsRole(role) {
  if (role === "skirt" || role === "skirt_accessory") return "skirt"
  if (role === "torso_dress" || role === "hair" || role === "head_rigid") return role
  return "body"
}

function detectMeshPartRole(mesh) {
  const matNames = Array.isArray(mesh.material)
    ? mesh.material.map((m) => m?.name || "").join(" ")
    : (mesh.material?.name || "")
  const probe = [mesh.name || "", mesh.parent?.name || "", matNames].join(" ").replace(/[_-]+/g, " ")
  if (HAIR_PART_RE.test(probe)) return "hair"
  if (SKIRT_PART_RE.test(probe)) return "skirt"
  return "auto"
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(edge0, edge1, x) {
  if (Math.abs(edge1 - edge0) < 1e-6) return x >= edge1 ? 1 : 0
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1)
  return t * t * (3 - 2 * t)
}

function pointToSegmentClosest(px, py, pz, ax, ay, az, bx, by, bz, out) {
  const abx = bx - ax
  const aby = by - ay
  const abz = bz - az
  const len2 = abx * abx + aby * aby + abz * abz
  let t = 0
  if (len2 > 1e-10) {
    t = clamp(((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / len2, 0, 1)
  }
  out.x = ax + abx * t
  out.y = ay + aby * t
  out.z = az + abz * t
  const dx = px - out.x
  const dy = py - out.y
  const dz = pz - out.z
  return Math.sqrt(dx * dx + dy * dy + dz * dz)
}

function laplacianSmooth(values, neighbors, iterations = 3) {
  let cur = Float32Array.from(values)
  const n = cur.length
  let nxt = new Float32Array(n)
  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < n; i++) {
      const nb = neighbors[i]
      if (!nb || nb.length === 0) {
        nxt[i] = cur[i]
        continue
      }
      let sum = 0
      for (let k = 0; k < nb.length; k++) sum += cur[nb[k]]
      nxt[i] = 0.5 * cur[i] + 0.5 * (sum / nb.length)
    }
    const tmp = cur
    cur = nxt
    nxt = tmp
  }
  return cur
}

function getBoneWorldPos(bone, out) {
  if (!bone) return null
  return bone.getWorldPosition(out)
}

function buildWeldedClusters(geometry) {
  const posAttr = geometry.attributes.position
  const vertCount = posAttr.count
  const clusterByKey = new Map()
  const vertToCluster = new Int32Array(vertCount)
  const clusterReps = []
  const clusterVerts = []

  for (let i = 0; i < vertCount; i++) {
    const x = posAttr.getX(i)
    const y = posAttr.getY(i)
    const z = posAttr.getZ(i)
    const key = Math.round(x * 1000) + "," + Math.round(y * 1000) + "," + Math.round(z * 1000)
    let cid = clusterByKey.get(key)
    if (cid === undefined) {
      cid = clusterReps.length
      clusterByKey.set(key, cid)
      clusterReps.push(i)
      clusterVerts.push([i])
    } else {
      clusterVerts[cid].push(i)
    }
    vertToCluster[i] = cid
  }

  const cCount = clusterReps.length
  const adjSets = Array.from({ length: cCount }, () => new Set())
  const index = geometry.index
  const triCount = index ? Math.floor(index.count / 3) : Math.floor(vertCount / 3)
  for (let t = 0; t < triCount; t++) {
    const a = vertToCluster[index ? index.getX(t * 3) : t * 3]
    const b = vertToCluster[index ? index.getX(t * 3 + 1) : t * 3 + 1]
    const c = vertToCluster[index ? index.getX(t * 3 + 2) : t * 3 + 2]
    if (a !== b) { adjSets[a].add(b); adjSets[b].add(a) }
    if (b !== c) { adjSets[b].add(c); adjSets[c].add(b) }
    if (c !== a) { adjSets[c].add(a); adjSets[a].add(c) }
  }
  const neighbors = adjSets.map((s) => Array.from(s))
  return { cCount, vertToCluster, clusterReps, clusterVerts, neighbors }
}

function sumWeightForKeySet(skinIdx, skinW, vertIndex, boneKeys, keySet) {
  let total = 0
  const base = vertIndex * 4
  const idxArr = skinIdx.array
  const wArr = skinW.array
  for (let k = 0; k < 4; k++) {
    const w = wArr[base + k]
    if (w > 1e-5 && keySet.has(boneKeys[idxArr[base + k]])) {
      total += w
    }
  }
  return total
}

function cleanupRawSkirtWeights(mesh, clusters, skirtMask, boneKeys) {
  const hipsIdx = boneKeys.findIndex((k) => k === "hips")
  if (hipsIdx < 0) return false
  const skinIdx = mesh.geometry.attributes.skinIndex
  const skinW = mesh.geometry.attributes.skinWeight
  if (!skinIdx || !skinW) return false

  let legSum = 0
  let skirtCount = 0
  for (let c = 0; c < clusters.cCount; c++) {
    if (skirtMask[c] < 0.45) continue
    legSum += sumWeightForKeySet(skinIdx, skinW, clusters.clusterReps[c], boneKeys, LEG_KEYS)
    skirtCount++
  }
  // Skip if already cleaned by Blender (outer skirt already predominantly Hips)
  if (skirtCount === 0 || legSum / skirtCount < 0.22) return false

  const idxArr = skinIdx.array
  const wArr = skinW.array
  for (let c = 0; c < clusters.cCount; c++) {
    const mask = skirtMask[c]
    if (mask < 0.02) continue
    const blend = clamp(mask * 0.92, 0, 0.92)
    const rep = clusters.clusterReps[c]
    const base = rep * 4
    const map = new Map()
    let moved = 0
    for (let k = 0; k < 4; k++) {
      const bi = idxArr[base + k]
      const w = wArr[base + k]
      if (w <= 1e-5) continue
      if (bi === hipsIdx) {
        map.set(bi, (map.get(bi) || 0) + w)
      } else if (LEG_KEYS.has(boneKeys[bi])) {
        const keep = w * (1 - blend)
        moved += w * blend
        if (keep > 1e-4) map.set(bi, (map.get(bi) || 0) + keep)
      } else {
        map.set(bi, (map.get(bi) || 0) + w)
      }
    }
    if (moved <= 1e-5) continue
    map.set(hipsIdx, (map.get(hipsIdx) || 0) + moved)
    const top4 = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
    const total = top4.reduce((s, e) => s + e[1], 0) || 1
    const verts = clusters.clusterVerts[c]
    for (let vi = 0; vi < verts.length; vi++) {
      const vb = verts[vi] * 4
      for (let k = 0; k < 4; k++) {
        idxArr[vb + k] = k < top4.length ? top4[k][0] : 0
        wArr[vb + k] = k < top4.length ? top4[k][1] / total : 0
      }
    }
  }
  skinIdx.needsUpdate = true
  skinW.needsUpdate = true
  return true
}

function buildSkinnedMeshState(mesh, skelInfo, charBox, charH, partRole = "auto") {
  const geom = mesh.geometry
  const posAttr = geom?.attributes?.position
  const skinIdx = geom?.attributes?.skinIndex
  const skinW = geom?.attributes?.skinWeight
  if (!posAttr || !skinIdx || !skinW || posAttr.count < 100 || !mesh.skeleton?.bones?.length) {
    return null
  }
  if (partRole === "body") return null

  const boneKeys = mesh.skeleton.bones.map((b) => normalizeBoneKey(b.name))
  const clusters = buildWeldedClusters(geom)
  const restPos = Float32Array.from(posAttr.array)
  const clusterRestLocal = new Float32Array(clusters.cCount * 3)
  const clusterSkinIdx = new Uint16Array(clusters.cCount * 4)
  const clusterSkinW = new Float32Array(clusters.cCount * 4)

  const bonePos = new Map()
  const tmpV = new THREE.Vector3()
  for (const [k, b] of skelInfo.boneByKey) {
    bonePos.set(k, b.getWorldPosition(new THREE.Vector3()))
  }

  const fwd = (skelInfo.forwardDir ? skelInfo.forwardDir.clone() : new THREE.Vector3(0, 0, 1)).normalize()
  const leftDir = new THREE.Vector3(0, 1, 0).cross(fwd).normalize()
  const centerX = bonePos.get("hips")?.x ?? (charBox.min.x + charBox.max.x) * 0.5
  const centerZ = bonePos.get("hips")?.z ?? (charBox.min.z + charBox.max.z) * 0.5
  const hipsY = bonePos.get("hips")?.y ?? (charBox.min.y + charH * 0.36)
  const kneeY = bonePos.get("leftleg")?.y ?? bonePos.get("rightleg")?.y ?? (charBox.min.y + charH * 0.20)
  const footY = bonePos.get("leftfoot")?.y ?? bonePos.get("rightfoot")?.y ?? (charBox.min.y + charH * 0.05)
  const spineY = bonePos.get("spine")?.y ?? (charBox.min.y + charH * 0.42)
  const headPos = bonePos.get("head") ?? new THREE.Vector3(centerX, charBox.min.y + charH * 0.62, centerZ)
  const headCenter = headPos.clone().add(new THREE.Vector3(0, charH * 0.13, 0))

  const skirtLo = Math.max(footY + charH * 0.06, kneeY - charH * 0.045)
  const skirtHi = hipsY + charH * 0.045

  const legSegs = []
  for (const [ak, bk] of [
    ["leftupleg", "leftleg"],
    ["rightupleg", "rightleg"],
    ["leftleg", "leftfoot"],
    ["rightleg", "rightfoot"],
  ]) {
    const a = bonePos.get(ak)
    const b = bonePos.get(bk)
    if (a && b) legSegs.push([a, b])
  }

  const rawSkirt = new Float32Array(clusters.cCount)
  const rawSkirtFree = new Float32Array(clusters.cCount)
  const rawHair = new Float32Array(clusters.cCount)
  const rawPom = new Float32Array(clusters.cCount)
  const closest = new THREE.Vector3()
  const mw = mesh.matrixWorld

  // For explicitly segmented skirt/hair sub-meshes (e.g. TripoSegmentNode), compute mesh Y bounds
  let partMinY = Infinity
  let partMaxY = -Infinity
  if (partRole === "skirt" || partRole === "torso_dress" || partRole === "hair") {
    for (let c = 0; c < clusters.cCount; c++) {
      const rep = clusters.clusterReps[c]
      tmpV.set(restPos[rep * 3], restPos[rep * 3 + 1], restPos[rep * 3 + 2]).applyMatrix4(mw)
      if (tmpV.y < partMinY) partMinY = tmpV.y
      if (tmpV.y > partMaxY) partMaxY = tmpV.y
    }
  }
  const partH = Math.max(1e-4, partMaxY - partMinY)

  for (let c = 0; c < clusters.cCount; c++) {
    const rep = clusters.clusterReps[c]
    const lx = restPos[rep * 3]
    const ly = restPos[rep * 3 + 1]
    const lz = restPos[rep * 3 + 2]
    clusterRestLocal[c * 3] = lx
    clusterRestLocal[c * 3 + 1] = ly
    clusterRestLocal[c * 3 + 2] = lz

    tmpV.set(lx, ly, lz).applyMatrix4(mw)
    const wx = tmpV.x
    const wy = tmpV.y
    const wz = tmpV.z

    if (partRole === "skirt") {
      // Dedicated segmented skirt/ribbon mesh: pin top waist cleanly, free lower hem smoothly
      const topPin = smoothstep(partMinY + partH * 0.62, partMaxY - partH * 0.05, wy)
      const free = clamp(1 - topPin, 0, 1)
      rawSkirt[c] = free
      rawSkirtFree[c] = free * (0.25 + 0.75 * (1 - smoothstep(partMinY, partMaxY, wy)))
      continue
    }
    if (partRole === "torso_dress") {
      // Combined segmented dress mesh (legs are separate meshes): free full lower skirt shell below waist
      if (wy <= hipsY + charH * 0.045) {
        const topPin = smoothstep(hipsY - charH * 0.035, hipsY + charH * 0.04, wy)
        const free = clamp(1 - topPin, 0, 1)
        rawSkirt[c] = free
        rawSkirtFree[c] = free * (0.25 + 0.75 * (1 - smoothstep(partMinY, hipsY + charH * 0.02, wy)))
      }
      continue
    }
    if (partRole === "hair") {
      // Dedicated segmented hair mesh: pin scalp & front bangs over face, free back & side flowing locks
      const backC = -((wx - headPos.x) * fwd.x + (wz - headPos.z) * fwd.z)
      const sideC = Math.abs((wx - headPos.x) * leftDir.x + (wz - headPos.z) * leftDir.z)
      const rootPin = smoothstep(headPos.y - charH * 0.03, headPos.y + charH * 0.055, wy)
      const frontPin = backC < -charH * 0.025 && sideC < charH * 0.11 ? smoothstep(spineY + charH * 0.06, headPos.y - charH * 0.02, wy) : 0
      const free = clamp((1 - rootPin) * (1 - frontPin), 0, 1)
      rawHair[c] = free * (0.25 + 0.75 * (1 - smoothstep(partMinY, headPos.y + charH * 0.03, wy)))
      continue
    }
    if (partRole === "head_rigid") {
      // Keep face/hat crown rigid; allow only a dangling back hat pom-pom tip to bounce
      const backC = -((wx - headPos.x) * fwd.x + (wz - headPos.z) * fwd.z)
      if (wy >= headPos.y + charH * 0.06 && backC > charH * 0.08) {
        const dHead = tmpV.distanceTo(headCenter)
        if (dHead > charH * 0.23) rawPom[c] = smoothstep(charH * 0.23, charH * 0.31, dHead)
      }
      continue
    }

    const upperW = sumWeightForKeySet(skinIdx, skinW, rep, boneKeys, UPPER_NON_SKIRT_KEYS)
    const hairBoneW = sumWeightForKeySet(skinIdx, skinW, rep, boneKeys, HAIR_ALLOWED_KEYS)
    const headOnlyW = sumWeightForKeySet(skinIdx, skinW, rep, boneKeys, new Set(["head"]))

    // 1. Flared skirt mask (excludes arms/hands/head and inner thigh/boot cores)
    if (upperW < 0.18 && wy >= skirtLo && wy <= skirtHi) {
      let dLeg = 1e9
      for (let s = 0; s < legSegs.length; s++) {
        const [a, b] = legSegs[s]
        const d = pointToSegmentClosest(wx, wy, wz, a.x, a.y, a.z, b.x, b.y, b.z, closest)
        if (d < dLeg) dLeg = d
      }
      const dCenter = Math.hypot(wx - centerX, wz - centerZ)
      const radMask = smoothstep(charH * 0.044, charH * 0.078, dLeg) * smoothstep(charH * 0.052, charH * 0.092, dCenter)
      const topFade = 1 - smoothstep(skirtHi - charH * 0.06, skirtHi, wy)
      const botFade = smoothstep(skirtLo, skirtLo + charH * 0.025, wy)
      const m = radMask * topFade * botFade
      if (m > 0.01) {
        rawSkirt[c] = m
        const hemBias = 1 - smoothstep(skirtLo + charH * 0.01, skirtHi - charH * 0.02, wy)
        rawSkirtFree[c] = m * (0.25 + 0.75 * hemBias)
      }
    }

    // 2. Back & side long hair locks (strictly below hat brim, excludes face & arms)
    const dxH = wx - headPos.x
    const dzH = wz - headPos.z
    const backCoord = -(dxH * fwd.x + dzH * fwd.z)
    const sideCoord = Math.abs(dxH * leftDir.x + dzH * leftDir.z)
    if (hairBoneW >= 0.35 && upperW - headOnlyW < 0.18 && wy >= spineY - charH * 0.05 && wy <= headPos.y + charH * 0.045) {
      const isBackHair = backCoord > charH * 0.02
      const isSideLock = sideCoord > charH * 0.105 && backCoord > -charH * 0.035 && wy <= headPos.y + charH * 0.015
      if (isBackHair || isSideLock) {
        const regionGain = Math.max(
          smoothstep(charH * 0.02, charH * 0.08, backCoord),
          isSideLock ? smoothstep(charH * 0.105, charH * 0.16, sideCoord) * 0.85 : 0,
        )
        const topCap = 1 - smoothstep(headPos.y - charH * 0.02, headPos.y + charH * 0.045, wy)
        const tipRamp = 1 - smoothstep(spineY - charH * 0.01, headPos.y + charH * 0.04, wy)
        const hm = regionGain * topCap * (0.20 + 0.80 * tipRamp)
        if (hm > 0.01) rawHair[c] = hm
      }
    }

    // 3. Hat dangling pom-pom tip only (strictly excludes hat brim & crown!)
    if (headOnlyW >= 0.5 && wy >= headPos.y + charH * 0.06) {
      const dHead = tmpV.distanceTo(headCenter)
      if (dHead > charH * 0.23 && backCoord > charH * 0.08) {
        rawPom[c] = smoothstep(charH * 0.23, charH * 0.31, dHead)
      }
    }
  }

  const skirtMask = laplacianSmooth(rawSkirt, clusters.neighbors, 4)
  const skirtFree = laplacianSmooth(rawSkirtFree, clusters.neighbors, 4)
  const hairMask = laplacianSmooth(rawHair, clusters.neighbors, 3)
  const pomMask = laplacianSmooth(rawPom, clusters.neighbors, 3)

  // Clean up raw Tripo leg-split skirt weights if present before caching cluster skin bindings
  cleanupRawSkirtWeights(mesh, clusters, skirtMask, boneKeys)

  const idxArr = skinIdx.array
  const wArr = skinW.array
  const skirtClusters = []
  const hairClusters = []
  const activeMask = new Uint8Array(clusters.cCount)

  for (let c = 0; c < clusters.cCount; c++) {
    const rep = clusters.clusterReps[c]
    for (let k = 0; k < 4; k++) {
      clusterSkinIdx[c * 4 + k] = idxArr[rep * 4 + k]
      clusterSkinW[c * 4 + k] = wArr[rep * 4 + k]
    }
    if (skirtMask[c] > 0.025) {
      skirtClusters.push(c)
      activeMask[c] |= 1
    }
    if (hairMask[c] > 0.025 || pomMask[c] > 0.025) {
      hairClusters.push(c)
      activeMask[c] |= 2
    }
  }

  if (skirtClusters.length === 0 && hairClusters.length === 0) return null

  // Pre-filter skirt neighbor indices so Laplacian displacement smoothing only touches skirt clusters
  const skirtNeighbors = new Map()
  for (let i = 0; i < skirtClusters.length; i++) {
    const c = skirtClusters[i]
    skirtNeighbors.set(c, clusters.neighbors[c].filter((nb) => (activeMask[nb] & 1) !== 0))
  }

  return {
    mesh,
    restPos,
    clusters,
    clusterRestLocal,
    clusterSkinIdx,
    clusterSkinW,
    skirtMask,
    skirtFree,
    hairMask,
    pomMask,
    skirtClusters,
    hairClusters,
    skirtNeighbors,
    dispWorld: new Float32Array(clusters.cCount * 3),
    dispTmp: new Float32Array(clusters.cCount * 3),
    skinMatCache: new Float32Array(clusters.cCount * 9),
    defaultMorphInfluences: Array.isArray(mesh.morphTargetInfluences) ? mesh.morphTargetInfluences.slice() : null,
    dirty: false,
  }
}

function evalClusterWorldPosAndMat3(state, c, meshWorld, bindMat, bindInvMat, boneMats, outPos, matOffset) {
  const b0 = state.clusterSkinIdx[c * 4]
  const b1 = state.clusterSkinIdx[c * 4 + 1]
  const b2 = state.clusterSkinIdx[c * 4 + 2]
  const b3 = state.clusterSkinIdx[c * 4 + 3]
  const w0 = state.clusterSkinW[c * 4]
  const w1 = state.clusterSkinW[c * 4 + 1]
  const w2 = state.clusterSkinW[c * 4 + 2]
  const w3 = state.clusterSkinW[c * 4 + 3]

  const m = _matSkin
  const me = m.elements
  for (let i = 0; i < 16; i++) {
    me[i] =
      (w0 > 0 ? boneMats[b0 * 16 + i] * w0 : 0) +
      (w1 > 0 ? boneMats[b1 * 16 + i] * w1 : 0) +
      (w2 > 0 ? boneMats[b2 * 16 + i] * w2 : 0) +
      (w3 > 0 ? boneMats[b3 * 16 + i] * w3 : 0)
  }
  // M_total = M_meshWorld * M_bindInv * M_boneBlend * M_bind
  _matTotal.multiplyMatrices(meshWorld, bindInvMat)
  _matTotal.multiply(m)
  _matTotal.multiply(bindMat)

  const te = _matTotal.elements
  const lx = state.clusterRestLocal[c * 3]
  const ly = state.clusterRestLocal[c * 3 + 1]
  const lz = state.clusterRestLocal[c * 3 + 2]
  outPos.x = te[0] * lx + te[4] * ly + te[8] * lz + te[12]
  outPos.y = te[1] * lx + te[5] * ly + te[9] * lz + te[13]
  outPos.z = te[2] * lx + te[6] * ly + te[10] * lz + te[14]

  const sc = state.skinMatCache
  sc[matOffset] = te[0]; sc[matOffset + 1] = te[1]; sc[matOffset + 2] = te[2]
  sc[matOffset + 3] = te[4]; sc[matOffset + 4] = te[5]; sc[matOffset + 5] = te[6]
  sc[matOffset + 6] = te[8]; sc[matOffset + 7] = te[9]; sc[matOffset + 8] = te[10]
}

function invert3x3AndMul(sc, o, dx, dy, dz, out) {
  const a00 = sc[o], a10 = sc[o + 1], a20 = sc[o + 2]
  const a01 = sc[o + 3], a11 = sc[o + 4], a21 = sc[o + 5]
  const a02 = sc[o + 6], a12 = sc[o + 7], a22 = sc[o + 8]
  const b01 = a22 * a11 - a12 * a21
  const b11 = -a22 * a10 + a12 * a20
  const b21 = a21 * a10 - a11 * a20
  const det = a00 * b01 + a01 * b11 + a02 * b21
  if (Math.abs(det) < 1e-8) {
    out.set(dx, dy, dz)
    return
  }
  const invDet = 1 / det
  out.x = (b01 * dx + (-a22 * a01 + a02 * a21) * dy + (a12 * a01 - a02 * a11) * dz) * invDet
  out.y = (b11 * dx + (a22 * a00 - a02 * a20) * dy + (-a12 * a00 + a02 * a10) * dz) * invDet
  out.z = (b21 * dx + (-a21 * a00 + a01 * a20) * dy + (a11 * a00 - a01 * a10) * dz) * invDet
}

const _matSkin = new THREE.Matrix4()
const _matTotal = new THREE.Matrix4()

function smoothClusterDisp(list, neighborsMap, dispW, dispTmp, selfWeight, passes) {
  const nbWeight = 1 - selfWeight
  for (let pass = 0; pass < passes; pass++) {
    for (let i = 0; i < list.length; i++) {
      const c = list[i]
      const nb = neighborsMap.get(c)
      const c3 = c * 3
      if (!nb || nb.length === 0) {
        dispTmp[c3] = dispW[c3]; dispTmp[c3 + 1] = dispW[c3 + 1]; dispTmp[c3 + 2] = dispW[c3 + 2]
        continue
      }
      let sx = 0, sy = 0, sz = 0
      for (let k = 0; k < nb.length; k++) {
        const ni = nb[k] * 3
        sx += dispW[ni]; sy += dispW[ni + 1]; sz += dispW[ni + 2]
      }
      const invN = nbWeight / nb.length
      dispTmp[c3] = selfWeight * dispW[c3] + sx * invN
      dispTmp[c3 + 1] = selfWeight * dispW[c3 + 1] + sy * invN
      dispTmp[c3 + 2] = selfWeight * dispW[c3 + 2] + sz * invN
    }
    for (let i = 0; i < list.length; i++) {
      const c3 = list[i] * 3
      dispW[c3] = dispTmp[c3]; dispW[c3 + 1] = dispTmp[c3 + 1]; dispW[c3 + 2] = dispTmp[c3 + 2]
    }
  }
}

export function clipHasMorphTracks(clip) {
  if (!clip?.tracks?.length) return false
  return clip.tracks.some((t) => /\.morphTargetInfluences/i.test(String(t?.name ?? "")))
}

export function createModel3DPhysics(modelRoot, options = {}) {
  if (!modelRoot) return null
  modelRoot.updateMatrixWorld(true)
  const skelInfo = inspectSkeleton(modelRoot)
  if (!skelInfo.skinnedMeshes.length || skelInfo.bones.length < 4) return null

  const charBox = new THREE.Box3().setFromObject(modelRoot)
  const charH = Math.max(0.1, charBox.max.y - charBox.min.y)
  const substantiveMeshes = skelInfo.skinnedMeshes.filter((m) => (m.geometry?.attributes?.position?.count ?? 0) >= 100)
  const externalRoles = options?.partRoles instanceof Map ? options.partRoles : null
  const detectedRoles = substantiveMeshes.map((m) => (
    externalRoles?.has(m) ? mapSanitizedRoleToPhysicsRole(externalRoles.get(m)) : detectMeshPartRole(m)
  ))
  const hasExplicitMultiPart = substantiveMeshes.length > 1 && (
    Boolean(externalRoles) || detectedRoles.some((r) => r === "skirt" || r === "torso_dress" || r === "hair")
  )
  const states = []
  for (let i = 0; i < substantiveMeshes.length; i++) {
    const role = hasExplicitMultiPart ? (detectedRoles[i] === "auto" ? "body" : detectedRoles[i]) : "auto"
    const st = buildSkinnedMeshState(substantiveMeshes[i], skelInfo, charBox, charH, role)
    if (st) states.push(st)
  }
  if (!states.length) return null

  const bMap = skelInfo.boneByKey
  const headBone = bMap.get("head") ?? bMap.get("neck") ?? bMap.get("spine2")
  const restHeadQuatInv = headBone ? headBone.getWorldQuaternion(new THREE.Quaternion()).invert() : new THREE.Quaternion()
  const restForward = (skelInfo.forwardDir ? skelInfo.forwardDir.clone() : new THREE.Vector3(0, 0, 1)).normalize()
  const hipsBone = skelInfo.hipsBone ?? bMap.get("hips")
  const spine1Bone = bMap.get("spine1") ?? bMap.get("spine")
  const spine2Bone = bMap.get("spine2") ?? spine1Bone
  const lUpLeg = bMap.get("leftupleg"), rUpLeg = bMap.get("rightupleg")
  const lLeg = bMap.get("leftleg"), rLeg = bMap.get("rightleg")
  const lFoot = bMap.get("leftfoot"), rFoot = bMap.get("rightfoot")
  const lToe = bMap.get("lefttoebase"), rToe = bMap.get("righttoebase")
  const legLen = (() => {
    const u = lUpLeg ?? rUpLeg, k = lLeg ?? rLeg, f = lFoot ?? rFoot
    if (!u || !k) return charH * 0.45
    const a = u.getWorldPosition(new THREE.Vector3()), b = k.getWorldPosition(new THREE.Vector3())
    return a.distanceTo(b) + (f ? b.distanceTo(f.getWorldPosition(new THREE.Vector3())) : 0)
  })()
  const bodyScale = Math.min(charH, Math.max(charH * 0.34, legLen * 2.05))

  let hasPrev = false
  let simTime = 0
  const prevHeadPos = new THREE.Vector3(), prevHeadVel = new THREE.Vector3(), prevHeadFwd = new THREE.Vector3()
  const prevHipsPos = new THREE.Vector3(), prevHipsVel = new THREE.Vector3()
  const hairDisp = new THREE.Vector3(), hairVel = new THREE.Vector3()
  const pomDisp = new THREE.Vector3(), pomVel = new THREE.Vector3()
  const skirtDispSpring = new THREE.Vector3(), skirtVelSpring = new THREE.Vector3()

  const curHeadPos = new THREE.Vector3(), curHeadQuat = new THREE.Quaternion(), curHeadFwd = new THREE.Vector3()
  const curHipsPos = new THREE.Vector3(), curVel = new THREE.Vector3(), curAcc = new THREE.Vector3()
  const whipVec = new THREE.Vector3(), pWorld = new THREE.Vector3(), closest = new THREE.Vector3()
  const pushDir = new THREE.Vector3(), radOut = new THREE.Vector3(), restDelta = new THREE.Vector3()

  const capsules = []
  const capVecs = Array.from({ length: 14 }, () => new THREE.Vector3())

  function restoreRestVertices() {
    for (const st of states) {
      if (!st.dirty) continue
      const posAttr = st.mesh.geometry.attributes.position
      posAttr.array.set(st.restPos)
      posAttr.needsUpdate = true
      st.dirty = false
    }
  }

  function reset() {
    hasPrev = false
    simTime = 0
    hairDisp.set(0, 0, 0)
    hairVel.set(0, 0, 0)
    pomDisp.set(0, 0, 0)
    pomVel.set(0, 0, 0)
    skirtDispSpring.set(0, 0, 0)
    skirtVelSpring.set(0, 0, 0)
    for (const st of states) {
      const inf = st.mesh.morphTargetInfluences
      if (Array.isArray(inf)) {
        for (let i = 0; i < inf.length; i++) inf[i] = st.defaultMorphInfluences?.[i] ?? 0
      }
    }
    restoreRestVertices()
  }

  function integrateSpring(disp, vel, forceX, forceY, forceZ, k, c, dt, maxAmp) {
    const ax = forceX - k * disp.x - c * vel.x
    const ay = forceY - k * disp.y - c * vel.y
    const az = forceZ - k * disp.z - c * vel.z
    vel.x += ax * dt
    vel.y += ay * dt
    vel.z += az * dt
    disp.x += vel.x * dt
    disp.y += vel.y * dt
    disp.z += vel.z * dt
    const len = disp.length()
    if (len > maxAmp) {
      const s = maxAmp / len
      disp.multiplyScalar(s)
      vel.multiplyScalar(0.5)
    }
  }

  function pushOutOfCapsules(px, py, pz, hipsPos, caps, scaleR, softBand = 1.35) {
    let x = px
    let y = py
    let z = pz
    for (let k = 0; k < caps.length; k++) {
      const cap = caps[k]
      const rInner = cap.r * scaleR
      const rOuter = rInner * softBand
      const dist = pointToSegmentClosest(x, y, z, cap.a.x, cap.a.y, cap.a.z, cap.b.x, cap.b.y, cap.b.z, closest)
      if (dist >= rOuter) continue

      const pen = softBand > 1.01
        ? (rInner + (rOuter - rInner) * Math.pow(clamp(dist / rOuter, 0, 1), 0.72)) - dist
        : (rInner - dist) * 1.03
      if (pen <= 1e-5) continue

      // Radial outward vector from Hips ensures skirt is pushed OVER the lunging leg, never inward between legs
      radOut.set(x - hipsPos.x, 0, z - hipsPos.z)
      if (radOut.lengthSq() < 1e-6) {
        radOut.set(closest.x - hipsPos.x, 0, closest.z - hipsPos.z)
      }
      if (radOut.lengthSq() > 1e-6) radOut.normalize()
      else radOut.set(0, 0, 1)

      if (dist > 1e-5) {
        pushDir.set((x - closest.x) / dist, (y - closest.y) / dist, (z - closest.z) / dist)
        const align = pushDir.x * radOut.x + pushDir.z * radOut.z
        if (align < 0.25) {
          pushDir.lerp(radOut, 0.72)
          pushDir.y = Math.max(pushDir.y, 0.20)
          pushDir.normalize()
        }
      } else {
        pushDir.set(radOut.x, 0.22, radOut.z).normalize()
      }
      x += pushDir.x * pen
      y += pushDir.y * pen
      z += pushDir.z * pen
    }
    pWorld.set(x, y, z)
  }

  function step(rawDt = 1 / 24, { enabled = true, clothStrength = 1, hairStrength = 1, skirtCollision = 1, hairCollision = 1, smoothPasses = 3 } = {}) {
    if (!enabled) { restoreRestVertices(); return { skirtPushCount: 0, skirtMaxPush: 0, hairPushCount: 0, hairMaxPush: 0 } }
    const dt = clamp(Number(rawDt) || 1 / 24, 0.005, 0.05)
    const cStr = clamp(Number(clothStrength) || 0, 0, 2.5), hStr = clamp(Number(hairStrength) || 0, 0, 2.5)
    const sCol = clamp(Number(skirtCollision) || 1, 0.4, 2.2), hCol = clamp(Number(hairCollision) || 1, 0.4, 2.2)
    const sPass = Math.min(6, Math.max(1, Math.round(Number(smoothPasses) || 3)))
    simTime += dt

    // 1. Track Head & Hips world motion for 2nd-order secondary spring physics
    if (headBone) {
      headBone.getWorldPosition(curHeadPos)
      headBone.getWorldQuaternion(curHeadQuat)
      curHeadQuat.multiply(restHeadQuatInv)
      curHeadFwd.copy(restForward).applyQuaternion(curHeadQuat).normalize()
    }
    if (hipsBone) hipsBone.getWorldPosition(curHipsPos)

    if (!hasPrev) {
      prevHeadPos.copy(curHeadPos)
      prevHeadVel.set(0, 0, 0)
      prevHeadFwd.copy(curHeadFwd)
      prevHipsPos.copy(curHipsPos)
      prevHipsVel.set(0, 0, 0)
      hasPrev = true
    } else {
      // Head inertial drag + rotational whip for expressive hair & Santa pom-pom bounce
      curVel.subVectors(curHeadPos, prevHeadPos).divideScalar(dt)
      curAcc.subVectors(curVel, prevHeadVel).divideScalar(dt)
      if (curVel.length() > charH * 14) {
        curVel.set(0, 0, 0)
        curAcc.set(0, 0, 0)
      }
      whipVec.subVectors(curHeadFwd, prevHeadFwd).divideScalar(dt)
      if (whipVec.length() > 20) whipVec.set(0, 0, 0)

      const windX = Math.sin(simTime * 3.4) * charH * 0.24
      const windZ = Math.cos(simTime * 2.7) * charH * 0.18
      const hairForceX = -curVel.x * 3.6 - curAcc.x * 0.20 - whipVec.x * charH * 1.45 + windX
      const hairForceY = -curVel.y * 4.0 - curAcc.y * 0.24
      const hairForceZ = -curVel.z * 3.6 - curAcc.z * 0.20 - whipVec.z * charH * 1.45 + windZ
      integrateSpring(hairDisp, hairVel, hairForceX, hairForceY, hairForceZ, 54, 6.8, dt, charH * 0.075)

      const pomForceX = -curVel.x * 3.8 - curAcc.x * 0.22 - whipVec.x * charH * 1.3 + windX
      const pomForceY = -curVel.y * 4.2 - curAcc.y * 0.25
      const pomForceZ = -curVel.z * 3.8 - curAcc.z * 0.22 - whipVec.z * charH * 1.3 + windZ
      integrateSpring(pomDisp, pomVel, pomForceX, pomForceY, pomForceZ, 50, 6.2, dt, charH * 0.048)

      prevHeadPos.copy(curHeadPos)
      prevHeadVel.copy(curVel)
      prevHeadFwd.copy(curHeadFwd)

      // Hips inertial drag for dynamic flared-skirt trailing sway
      curVel.subVectors(curHipsPos, prevHipsPos).divideScalar(dt)
      curAcc.subVectors(curVel, prevHipsVel).divideScalar(dt)
      if (curVel.length() > charH * 14) {
        curVel.set(0, 0, 0)
        curAcc.set(0, 0, 0)
      }
      integrateSpring(
        skirtDispSpring,
        skirtVelSpring,
        -curVel.x * 2.4 - curAcc.x * 0.14,
        -curVel.y * 2.2 - curAcc.y * 0.12,
        -curVel.z * 2.4 - curAcc.z * 0.14,
        64,
        7.8,
        dt,
        charH * 0.06,
      )
      prevHipsPos.copy(curHipsPos)
      prevHipsVel.copy(curVel)
    }

    // 2. Build live animated world-space leg & back-torso collision capsules
    capsules.length = 0
    let vi = 0
    const addCap = (bA, bB, r) => {
      if (!bA) return
      const a = capVecs[vi++]
      const b = capVecs[vi++]
      bA.getWorldPosition(a)
      if (bB) bB.getWorldPosition(b)
      else b.copy(a)
      capsules.push({ a, b, r })
    }
    addCap(lUpLeg, lLeg, bodyScale * 0.068)
    addCap(rUpLeg, rLeg, bodyScale * 0.068)
    addCap(lLeg, lFoot, bodyScale * 0.058)
    addCap(rLeg, rFoot, bodyScale * 0.058)
    addCap(lFoot, lToe, bodyScale * 0.048)
    addCap(rFoot, rToe, bodyScale * 0.048)

    const torsoCaps = []
    if (spine1Bone && spine2Bone) {
      const a = capVecs[vi++], b = capVecs[vi++]
      spine1Bone.getWorldPosition(a)
      spine2Bone.getWorldPosition(b)
      torsoCaps.push({ a, b, r: bodyScale * 0.088 * hCol })
    }

    // 3. Solve per-mesh skirt anti-clipping + hair/pom-pom deformation on welded clusters
    let skirtPushCount = 0, skirtMaxPush = 0, hairPushCount = 0, hairMaxPush = 0
    for (const st of states) {
      const mesh = st.mesh
      mesh.skeleton.update()
      const boneMats = mesh.skeleton.boneMatrices, meshWorld = mesh.matrixWorld
      const bindMat = mesh.bindMatrix, bindInvMat = mesh.bindMatrixInverse
      const dispW = st.dispWorld, dispTmp = st.dispTmp
      dispW.fill(0)

      // 3a. Skirt inertia + leg anti-clipping pushout
      const sList = st.skirtClusters
      for (let i = 0; i < sList.length; i++) {
        const c = sList[i]
        evalClusterWorldPosAndMat3(st, c, meshWorld, bindMat, bindInvMat, boneMats, pWorld, c * 9)
        const baseX = pWorld.x, baseY = pWorld.y, baseZ = pWorld.z, sf = st.skirtFree[c] * cStr
        let tx = baseX + skirtDispSpring.x * sf, ty = baseY + skirtDispSpring.y * sf, tz = baseZ + skirtDispSpring.z * sf
        if (capsules.length > 0) {
          pushOutOfCapsules(tx, ty, tz, curHipsPos, capsules, sCol, 1.18)
          const pLen = Math.hypot(pWorld.x - tx, pWorld.y - ty, pWorld.z - tz)
          if (pLen > 1e-4) { skirtPushCount++; if (pLen > skirtMaxPush) skirtMaxPush = pLen }
          tx = pWorld.x; ty = pWorld.y; tz = pWorld.z
        }
        dispW[c * 3] = tx - baseX; dispW[c * 3 + 1] = ty - baseY; dispW[c * 3 + 2] = tz - baseZ
      }

      smoothClusterDisp(sList, st.skirtNeighbors, dispW, dispTmp, 0.45, sPass)

      if (capsules.length > 0) {
        for (let i = 0; i < sList.length; i++) {
          const c = sList[i]
          evalClusterWorldPosAndMat3(st, c, meshWorld, bindMat, bindInvMat, boneMats, pWorld, c * 9)
          const bx = pWorld.x, by = pWorld.y, bz = pWorld.z
          pushOutOfCapsules(bx + dispW[c * 3], by + dispW[c * 3 + 1], bz + dispW[c * 3 + 2], curHipsPos, capsules, 0.98 * sCol, 1.0)
          dispW[c * 3] = pWorld.x - bx; dispW[c * 3 + 1] = pWorld.y - by; dispW[c * 3 + 2] = pWorld.z - bz
        }
        smoothClusterDisp(sList, st.skirtNeighbors, dispW, dispTmp, 0.65, 1)
      }

      // 3b. Hair & pom-pom spring displacement + back-torso collision
      const hList = st.hairClusters
      for (let i = 0; i < hList.length; i++) {
        const c = hList[i]
        evalClusterWorldPosAndMat3(st, c, meshWorld, bindMat, bindInvMat, boneMats, pWorld, c * 9)
        const bx = pWorld.x, by = pWorld.y, bz = pWorld.z, hm = st.hairMask[c], pm = st.pomMask[c]
        let dx = (hairDisp.x * hm + pomDisp.x * pm) * hStr
        let dy = (hairDisp.y * hm + pomDisp.y * pm) * hStr
        let dz = (hairDisp.z * hm + pomDisp.z * pm) * hStr
        if (torsoCaps.length > 0 && hm > 0.05) {
          pushOutOfCapsules(bx + dx, by + dy, bz + dz, curHeadPos, torsoCaps, 1.0)
          const pLen = Math.hypot(pWorld.x - (bx + dx), pWorld.y - (by + dy), pWorld.z - (bz + dz))
          if (pLen > 1e-4) { hairPushCount++; if (pLen > hairMaxPush) hairMaxPush = pLen }
          dx = pWorld.x - bx; dy = pWorld.y - by; dz = pWorld.z - bz
        }
        dispW[c * 3] += dx; dispW[c * 3 + 1] += dy; dispW[c * 3 + 2] += dz
      }

      // 3c. Inverse-skin welded cluster displacement back to rest-space position attribute
      const posAttr = mesh.geometry.attributes.position
      const posArr = posAttr.array
      const restPos = st.restPos
      const maxD = bodyScale * 0.135
      const meshScale = new THREE.Vector3()
      mesh.matrixWorld.decompose(new THREE.Vector3(), new THREE.Quaternion(), meshScale)
      const avgScale = Math.max(1e-4, (Math.abs(meshScale.x) + Math.abs(meshScale.y) + Math.abs(meshScale.z)) / 3)
      const maxRestD = maxD / avgScale

      const applyClusterList = (list) => {
        for (let i = 0; i < list.length; i++) {
          const c = list[i]
          let dx = dispW[c * 3]
          let dy = dispW[c * 3 + 1]
          let dz = dispW[c * 3 + 2]
          const len = Math.sqrt(dx * dx + dy * dy + dz * dz)
          if (len > maxD) {
            const sc = maxD / len
            dx *= sc; dy *= sc; dz *= sc
          }
          if (len > 1e-6) {
            invert3x3AndMul(st.skinMatCache, c * 9, dx, dy, dz, restDelta)
            const rLen = restDelta.length()
            if (rLen > maxRestD) restDelta.multiplyScalar(maxRestD / rLen)
          } else {
            restDelta.set(0, 0, 0)
          }
          const verts = st.clusters.clusterVerts[c]
          for (let k = 0; k < verts.length; k++) {
            const v3 = verts[k] * 3
            posArr[v3] = restPos[v3] + restDelta.x
            posArr[v3 + 1] = restPos[v3 + 1] + restDelta.y
            posArr[v3 + 2] = restPos[v3 + 2] + restDelta.z
          }
        }
      }
      applyClusterList(sList)
      applyClusterList(hList)
      posAttr.needsUpdate = true
      st.dirty = true
    }
    return {
      skirtPushCount,
      skirtMaxPush: Number((skirtMaxPush / Math.max(0.01, charH)).toFixed(4)),
      hairPushCount,
      hairMaxPush: Number((hairMaxPush / Math.max(0.01, charH)).toFixed(4)),
    }
  }

  return {
    step,
    reset,
    restoreRestVertices,
    summary() {
      let skirt = 0
      let hair = 0
      for (const st of states) {
        skirt += st.skirtClusters.length
        hair += st.hairClusters.length
      }
      return { meshes: states.length, skirtClusters: skirt, hairClusters: hair }
    },
  }
}
