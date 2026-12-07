"use strict"
import * as THREE from "three"
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js"

const BONE_ALIASES = new Map([
  ["pelvis", "hips"],
  ["hip", "hips"],
  ["rootmotion", "hips"],
  ["cog", "hips"],
  ["abdomen", "spine"],
  ["waist", "spine"],
  ["torso", "spine1"],
  ["chest", "spine1"],
  ["upperchest", "spine2"],
  ["thorax", "spine2"],
  ["collarl", "leftshoulder"],
  ["claviclel", "leftshoulder"],
  ["shoulderl", "leftshoulder"],
  ["leftcollar", "leftshoulder"],
  ["leftclavicle", "leftshoulder"],
  ["upperarml", "leftarm"],
  ["leftupperarm", "leftarm"],
  ["arml", "leftarm"],
  ["forearml", "leftforearm"],
  ["lowerarml", "leftforearm"],
  ["leftlowerarm", "leftforearm"],
  ["handl", "lefthand"],
  ["wristl", "lefthand"],
  ["collarr", "rightshoulder"],
  ["clavicler", "rightshoulder"],
  ["shoulderr", "rightshoulder"],
  ["rightcollar", "rightshoulder"],
  ["rightclavicle", "rightshoulder"],
  ["upperarmr", "rightarm"],
  ["rightupperarm", "rightarm"],
  ["armr", "rightarm"],
  ["forearmr", "rightforearm"],
  ["lowerarmr", "rightforearm"],
  ["rightlowerarm", "rightforearm"],
  ["handr", "righthand"],
  ["wristr", "righthand"],
  ["thighl", "leftupleg"],
  ["uplegl", "leftupleg"],
  ["upperlegl", "leftupleg"],
  ["leftthigh", "leftupleg"],
  ["leftupperleg", "leftupleg"],
  ["calfl", "leftleg"],
  ["shinl", "leftleg"],
  ["lowerlegl", "leftleg"],
  ["legl", "leftleg"],
  ["leftcalf", "leftleg"],
  ["leftshin", "leftleg"],
  ["leftlowerleg", "leftleg"],
  ["footl", "leftfoot"],
  ["anklel", "leftfoot"],
  ["toel", "lefttoebase"],
  ["toebasel", "lefttoebase"],
  ["balll", "lefttoebase"],
  ["lefttoe", "lefttoebase"],
  ["thighr", "rightupleg"],
  ["uplegr", "rightupleg"],
  ["upperlegr", "rightupleg"],
  ["rightthigh", "rightupleg"],
  ["rightupperleg", "rightupleg"],
  ["calfr", "rightleg"],
  ["shinr", "rightleg"],
  ["lowerlegr", "rightleg"],
  ["legr", "rightleg"],
  ["rightcalf", "rightleg"],
  ["rightshin", "rightleg"],
  ["rightlowerleg", "rightleg"],
  ["footr", "rightfoot"],
  ["ankler", "rightfoot"],
  ["toer", "righttoebase"],
  ["toebaser", "righttoebase"],
  ["ballr", "righttoebase"],
  ["righttoe", "righttoebase"],
])

export function normalizeBoneKey(rawName) {
  let clean = String(rawName ?? "").trim()
  if (!clean) return ""
  clean = clean.split(/[|/\\]/).pop() || clean
  clean = clean
    .replace(/^mixamorig\d*[:_.-]*/i, "")
    .replace(/^(?:valvebiped\.bip01|bip01|bip001|cc_base|j_bip|def|org|mch|rig|bone)[:_.-]+/i, "")
  let side = ""
  const prefixSide = /^(l|r|left|right)[\s_.-]+(.+)$/i.exec(clean)
  if (prefixSide) {
    side = prefixSide[1].toLowerCase().startsWith("l") ? "left" : "right"
    clean = prefixSide[2]
  } else {
    const suffixSide = /^(.+?)[\s_.-]+(l|r|left|right)$/i.exec(clean)
    if (suffixSide) {
      side = suffixSide[2].toLowerCase().startsWith("l") ? "left" : "right"
      clean = suffixSide[1]
    }
  }
  const compact = clean.toLowerCase().replace(/[^a-z0-9]/g, "")
  if (!compact) return ""
  if (side) {
    const withPrefix = side + compact
    if (BONE_ALIASES.has(withPrefix)) return BONE_ALIASES.get(withPrefix)
    const withSuffix = compact + (side === "left" ? "l" : "r")
    if (BONE_ALIASES.has(withSuffix)) return BONE_ALIASES.get(withSuffix)
    return withPrefix
  }
  return BONE_ALIASES.get(compact) ?? compact
}

function detectForwardDir(boneByKey) {
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const rightToLeft = new THREE.Vector3()
  const up = new THREE.Vector3(0, 1, 0)
  const pairs = [
    ["leftupleg", "rightupleg"],
    ["leftarm", "rightarm"],
    ["leftshoulder", "rightshoulder"],
    ["leftfoot", "rightfoot"],
  ]
  for (const [lKey, rKey] of pairs) {
    const lBone = boneByKey.get(lKey)
    const rBone = boneByKey.get(rKey)
    if (!lBone || !rBone) continue
    lBone.getWorldPosition(a)
    rBone.getWorldPosition(b)
    rightToLeft.subVectors(a, b)
    rightToLeft.y = 0
    if (rightToLeft.lengthSq() > 1e-6) {
      rightToLeft.normalize()
      return new THREE.Vector3().crossVectors(rightToLeft, up).normalize()
    }
  }
  return new THREE.Vector3(0, 0, 1)
}

function computeFacingAlignment(targetInfo, sourceInfo) {
  const srcFwd = sourceInfo.forwardDir
  const dstFwd = targetInfo.forwardDir
  if (!srcFwd || !dstFwd) return new THREE.Quaternion()
  const dot = Math.max(-1, Math.min(1, srcFwd.dot(dstFwd)))
  if (dot > 0.999) return new THREE.Quaternion()
  const crossY = srcFwd.z * dstFwd.x - srcFwd.x * dstFwd.z
  const yaw = Math.atan2(crossY, dot)
  return new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw)
}

export function inspectSkeleton(root, clip = null) {
  const bones = []
  const boneByName = new Map()
  const boneByKey = new Map()
  const skinnedMeshes = []
  root.updateMatrixWorld(true)
  root.traverse((obj) => {
    if (obj.isSkinnedMesh) skinnedMeshes.push(obj)
    if (obj.isBone) {
      bones.push(obj)
      if (!boneByName.has(obj.name)) boneByName.set(obj.name, obj)
      const key = normalizeBoneKey(obj.name)
      if (key && !boneByKey.has(key)) boneByKey.set(key, obj)
    }
  })
  const primaryMesh = skinnedMeshes.find((mesh) => mesh.skeleton?.bones?.length) ?? skinnedMeshes[0] ?? null
  if (!bones.length && primaryMesh?.skeleton?.bones?.length) {
    for (const bone of primaryMesh.skeleton.bones) {
      bones.push(bone)
      if (!boneByName.has(bone.name)) boneByName.set(bone.name, bone)
      const key = normalizeBoneKey(bone.name)
      if (key && !boneByKey.has(key)) boneByKey.set(key, bone)
    }
  }
  // Animation-only GLB files load joints as plain Object3D nodes (not THREE.Bone)
  if (!bones.length && clip?.tracks?.length) {
    const trackNames = new Set()
    for (const track of clip.tracks) {
      const parsed = parseTrackBinding(track.name)
      if (parsed) trackNames.add(parsed.boneName)
    }
    root.traverse((obj) => {
      if (!obj.name || (!trackNames.has(obj.name) && !/^mixamorig/i.test(obj.name))) return
      bones.push(obj)
      if (!boneByName.has(obj.name)) boneByName.set(obj.name, obj)
      const key = normalizeBoneKey(obj.name)
      if (key && !boneByKey.has(key)) boneByKey.set(key, obj)
    })
  }
  const hipsBone = boneByKey.get("hips") ?? bones.find((b) => !b.parent?.isBone) ?? bones[0] ?? null
  let minY = Infinity
  const wp = new THREE.Vector3()
  for (const bone of bones) {
    bone.getWorldPosition(wp)
    if (wp.y < minY) minY = wp.y
  }
  if (!Number.isFinite(minY)) {
    const box = new THREE.Box3().setFromObject(root)
    minY = Number.isFinite(box.min.y) ? box.min.y : 0
  }
  let hipWorldY = 1
  let parentWorldScale = 1
  let hipsLocalUp = new THREE.Vector3(0, 1, 0)
  if (hipsBone) {
    hipsBone.getWorldPosition(wp)
    hipWorldY = Math.max(1e-4, wp.y - minY)
    if (hipsBone.parent) {
      const s = new THREE.Vector3()
      const q = new THREE.Quaternion()
      hipsBone.parent.getWorldScale(s)
      hipsBone.parent.getWorldQuaternion(q)
      parentWorldScale = Math.max(1e-5, (Math.abs(s.x) + Math.abs(s.y) + Math.abs(s.z)) / 3)
      hipsLocalUp = new THREE.Vector3(0, 1, 0).applyQuaternion(q.invert()).normalize()
    }
  }
  const isMixamoNamed = bones.some((b) => /^mixamorig/i.test(b.name))
  const forwardDir = detectForwardDir(boneByKey)
  return {
    bones,
    boneByName,
    boneByKey,
    skinnedMeshes,
    primaryMesh,
    hipsBone,
    hipWorldY,
    parentWorldScale,
    hipsLocalUp,
    forwardDir,
    isMixamoNamed,
  }
}

export function buildBoneMapping(targetInfo, sourceInfo) {
  const targetToSource = {}
  const sourceToTarget = new Map()
  for (const [key, srcBone] of sourceInfo.boneByKey) {
    const dstBone = targetInfo.boneByKey.get(key)
    if (!dstBone) continue
    targetToSource[dstBone.name] = srcBone.name
    sourceToTarget.set(srcBone.name, dstBone)
  }
  for (const [srcName, srcBone] of sourceInfo.boneByName) {
    if (sourceToTarget.has(srcName)) continue
    const dstBone = targetInfo.boneByName.get(srcName)
    if (!dstBone) continue
    targetToSource[dstBone.name] = srcBone.name
    sourceToTarget.set(srcName, dstBone)
  }
  return { targetToSource, sourceToTarget }
}

function parseTrackBinding(trackName) {
  const match = /^(.+)\.(position|quaternion|scale)$/i.exec(trackName)
  if (!match) return null
  const rawNode = match[1].replace(/\.bones\[([^\]]+)\]$/i, "$1")
  return { boneName: rawNode, property: match[2].toLowerCase() }
}

function computeHipPositionScale(targetInfo, sourceInfo) {
  if (!targetInfo.hipsBone || !sourceInfo.hipsBone) return 1
  const worldRatio = targetInfo.hipWorldY / Math.max(1e-4, sourceInfo.hipWorldY)
  const parentScaleRatio = sourceInfo.parentWorldScale / Math.max(1e-5, targetInfo.parentWorldScale)
  const scale = worldRatio * parentScaleRatio
  if (!Number.isFinite(scale) || scale <= 0) return 1
  return Math.min(1000, Math.max(0.0005, scale))
}

const LIMB_CHILD_KEY = {
  leftarm: "leftforearm",
  leftforearm: "lefthand",
  rightarm: "rightforearm",
  rightforearm: "righthand",
  leftupleg: "leftleg",
  leftleg: "leftfoot",
  rightupleg: "rightleg",
  rightleg: "rightfoot",
}

const LIMB_PARENT_KEY = {
  leftforearm: "leftarm",
  lefthand: "leftforearm",
  rightforearm: "rightarm",
  righthand: "rightforearm",
  leftleg: "leftupleg",
  leftfoot: "leftleg",
  rightleg: "rightupleg",
  rightfoot: "rightleg",
}

function computeBindPoseCorrections(targetInfo, sourceInfo, facingQ) {
  const corrections = new Map()
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const srcDir = new THREE.Vector3()
  const dstDir = new THREE.Vector3()

  for (const [key, childKey] of Object.entries(LIMB_CHILD_KEY)) {
    const srcBone = sourceInfo.boneByKey.get(key)
    const srcChild = sourceInfo.boneByKey.get(childKey)
    const dstBone = targetInfo.boneByKey.get(key)
    const dstChild = targetInfo.boneByKey.get(childKey)
    if (!srcBone || !srcChild || !dstBone || !dstChild) continue

    srcBone.getWorldPosition(a)
    srcChild.getWorldPosition(b)
    srcDir.subVectors(b, a)
    if (srcDir.lengthSq() < 1e-8) continue
    srcDir.normalize().applyQuaternion(facingQ)

    dstBone.getWorldPosition(a)
    dstChild.getWorldPosition(b)
    dstDir.subVectors(b, a)
    if (dstDir.lengthSq() < 1e-8) continue
    dstDir.normalize()

    const dot = Math.max(-1, Math.min(1, srcDir.dot(dstDir)))
    const angle = Math.acos(dot)
    // Skip negligible differences (< 6 deg) or degenerate opposite directions (> 120 deg)
    if (angle < 0.105 || angle > 2.1) continue
    corrections.set(key, new THREE.Quaternion().setFromUnitVectors(srcDir, dstDir))
  }

  // Extremity joints (hands / feet) inherit their parent limb's bind correction
  for (const extremity of ["lefthand", "righthand", "leftfoot", "rightfoot"]) {
    const parentKey = LIMB_PARENT_KEY[extremity]
    if (parentKey && corrections.has(parentKey)) {
      corrections.set(extremity, corrections.get(parentKey).clone())
    }
  }
  return corrections
}

function getWorldQuat(obj) {
  const q = new THREE.Quaternion()
  if (obj) obj.getWorldQuaternion(q)
  return q
}

function buildDirectClip(targetInfo, sourceInfo, sourceClip, mapping, clipName) {
  const hipScale = computeHipPositionScale(targetInfo, sourceInfo)
  const facingQ = computeFacingAlignment(targetInfo, sourceInfo)
  const facingInvQ = facingQ.clone().invert()
  const targetHipsName = targetInfo.hipsBone?.name ?? ""
  const targetHipsRest = targetInfo.hipsBone ? targetInfo.hipsBone.position.clone() : new THREE.Vector3()
  const sourceHipsRest = sourceInfo.hipsBone ? sourceInfo.hipsBone.position.clone() : new THREE.Vector3()
  const srcHipsParentQ = getWorldQuat(sourceInfo.hipsBone?.parent)
  const dstHipsParentInvQ = getWorldQuat(targetInfo.hipsBone?.parent).invert()
  const hipsBasisQ = dstHipsParentInvQ.multiply(facingQ).multiply(srcHipsParentQ)
  const bindCorrections = computeBindPoseCorrections(targetInfo, sourceInfo, facingQ)
  const tracks = []
  const matchedBones = new Set()
  const sourceBones = new Set()
  const tmpVec = new THREE.Vector3()
  const tmpQuat = new THREE.Quaternion()

  for (const track of sourceClip.tracks) {
    const binding = parseTrackBinding(track.name)
    if (!binding) continue
    sourceBones.add(binding.boneName)
    let targetBone = mapping.sourceToTarget.get(binding.boneName)
    const boneKey = normalizeBoneKey(binding.boneName)
    if (!targetBone) {
      targetBone = boneKey ? targetInfo.boneByKey.get(boneKey) : null
    }
    if (!targetBone) continue
    matchedBones.add(targetBone.name)
    const srcBone = sourceInfo.boneByName.get(binding.boneName) ?? (boneKey ? sourceInfo.boneByKey.get(boneKey) : null)

    if (binding.property === "quaternion") {
      const cloned = track.clone()
      cloned.name = targetBone.name + ".quaternion"
      const targetKey = normalizeBoneKey(targetBone.name) || boneKey
      const cSelf = bindCorrections.get(targetKey) ?? new THREE.Quaternion()
      const parentKey = LIMB_PARENT_KEY[targetKey]
      const cParent = (parentKey && bindCorrections.get(parentKey)) ?? new THREE.Quaternion()
      const wSrcParent = getWorldQuat(srcBone?.parent)
      const wSrcSelf = getWorldQuat(srcBone)
      const wDstParent = getWorldQuat(targetBone.parent)
      const wDstSelf = getWorldQuat(targetBone)
      // q_t = W_tp^-1 * C_parent * F * W_sp * q_s * W_sk^-1 * F^-1 * C_self^-1 * W_tk
      const preQ = wDstParent.clone().invert().multiply(cParent).multiply(facingQ).multiply(wSrcParent)
      const postQ = wSrcSelf.clone().invert().multiply(facingInvQ).multiply(cSelf.clone().invert()).multiply(wDstSelf)
      const isIdentity = Math.abs(preQ.w) > 0.99999 && Math.abs(postQ.w) > 0.99999
      if (!isIdentity) {
        const values = new Float32Array(cloned.values.length)
        for (let i = 0; i + 3 < cloned.values.length; i += 4) {
          tmpQuat.set(cloned.values[i], cloned.values[i + 1], cloned.values[i + 2], cloned.values[i + 3])
          tmpQuat.premultiply(preQ).multiply(postQ).normalize()
          values[i] = tmpQuat.x
          values[i + 1] = tmpQuat.y
          values[i + 2] = tmpQuat.z
          values[i + 3] = tmpQuat.w
        }
        cloned.values = values
      }
      tracks.push(cloned)
    } else if (binding.property === "position" && targetBone.name === targetHipsName) {
      const cloned = track.clone()
      cloned.name = targetBone.name + ".position"
      const values = new Float32Array(cloned.values.length)
      if (cloned.values.length >= 3) {
        // Compute displacement relative to source rest hips so centered-origin models stay grounded
        const useSourceRest = sourceHipsRest.lengthSq() > 1e-6
        const refX = useSourceRest ? sourceHipsRest.x : cloned.values[0]
        const refY = useSourceRest ? sourceHipsRest.y : cloned.values[1]
        const refZ = useSourceRest ? sourceHipsRest.z : cloned.values[2]
        for (let i = 0; i + 2 < cloned.values.length; i += 3) {
          tmpVec.set(
            (cloned.values[i] - refX) * hipScale,
            (cloned.values[i + 1] - refY) * hipScale,
            (cloned.values[i + 2] - refZ) * hipScale,
          ).applyQuaternion(hipsBasisQ)
          values[i] = targetHipsRest.x + tmpVec.x
          values[i + 1] = targetHipsRest.y + tmpVec.y
          values[i + 2] = targetHipsRest.z + tmpVec.z
        }
      }
      cloned.values = values
      tracks.push(cloned)
    }
  }

  return {
    clip: new THREE.AnimationClip(clipName || sourceClip.name || "Animation", sourceClip.duration, tracks),
    matchedBones: matchedBones.size,
    totalSourceBones: sourceBones.size,
    usedMode: "direct",
  }
}

function shouldPreferRetarget(targetInfo, sourceInfo) {
  if (!targetInfo.primaryMesh?.skeleton || !sourceInfo.bones.length) return false
  if (!sourceInfo.bones.some((b) => b.isBone)) return false
  if (!targetInfo.isMixamoNamed && sourceInfo.isMixamoNamed) return true
  return false
}

export function bindExternalClip(targetRoot, sourceRoot, sourceClip, { mode = "auto", name = "" } = {}) {
  const targetInfo = inspectSkeleton(targetRoot)
  const sourceInfo = inspectSkeleton(sourceRoot, sourceClip)
  const mapping = buildBoneMapping(targetInfo, sourceInfo)
  const matchCount = Object.keys(mapping.targetToSource).length
  const chosenMode = mode === "retarget"
    ? "retarget"
    : mode === "direct"
      ? "direct"
      : (shouldPreferRetarget(targetInfo, sourceInfo) ? "retarget" : "direct")

  if (chosenMode === "retarget" && targetInfo.primaryMesh?.skeleton && matchCount > 0) {
    try {
      const sourceHasRealBones = sourceInfo.bones.some((b) => b.isBone)
      const sourceTarget = sourceInfo.primaryMesh
        ?? (sourceHasRealBones ? new THREE.Skeleton(sourceInfo.bones) : sourceRoot)
      const hipName = targetInfo.hipsBone?.name ?? Object.keys(mapping.targetToSource)[0]
      const worldScale = targetInfo.hipWorldY / Math.max(1e-4, sourceInfo.hipWorldY)
      const safeScale = Number.isFinite(worldScale) && worldScale > 0 ? worldScale : 1
      const targetHipsRest = targetInfo.hipsBone ? targetInfo.hipsBone.position.clone() : null
      const sourceHipsWorld = new THREE.Vector3()
      if (sourceInfo.hipsBone) sourceInfo.hipsBone.getWorldPosition(sourceHipsWorld)
      const retargeted = SkeletonUtils.retargetClip(targetInfo.primaryMesh, sourceTarget, sourceClip, {
        fps: 30,
        hip: hipName,
        names: mapping.targetToSource,
        scale: safeScale,
        preserveBonePositions: true,
        preserveBoneMatrix: true,
        useFirstFramePosition: false,
      })
      if (targetHipsRest && sourceInfo.hipsBone && retargeted.tracks.length > 0) {
        const expectedRestY = (sourceHipsWorld.y * safeScale) / Math.max(1e-5, targetInfo.parentWorldScale)
        const offsetY = targetHipsRest.y - expectedRestY
        if (Number.isFinite(offsetY) && Math.abs(offsetY) > 1e-4) {
          for (const track of retargeted.tracks) {
            const parsed = parseTrackBinding(track.name)
            if (parsed?.property === "position" && parsed.boneName === hipName) {
              for (let i = 1; i < track.values.length; i += 3) {
                track.values[i] += offsetY
              }
            }
          }
        }
      }
      retargeted.name = name || sourceClip.name || "Retargeted"
      if (retargeted.tracks.length > 0) {
        return {
          clip: retargeted,
          matchedBones: matchCount,
          totalSourceBones: Math.max(matchCount, sourceInfo.bones.length),
          usedMode: "retarget",
        }
      }
    } catch {
      // Fallback cleanly to direct track binding when SkeletonUtils cannot decompose source rig
    }
  }

  return buildDirectClip(targetInfo, sourceInfo, sourceClip, mapping, name)
}
