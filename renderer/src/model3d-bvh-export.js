"use strict"
import * as THREE from "three"

const RAD2DEG = 180 / Math.PI

// Canonical Mixamo-compatible upright T-Pose hierarchy (+X left, +Y up, +Z forward, meters).
// Uses colon-free Mixamo names (mixamorigHips, etc.) so THREE.BVHLoader & PropertyBinding never split on ':'.
// Every joint starts with identity rest rotation so BVH local ZXY rotations match Three.js Bone.quaternion 1:1.
const CANONICAL_BVH_TREE = Object.freeze({
  name: "mixamorigHips",
  offset: [0, 0.95, 0],
  isRoot: true,
  children: [
    {
      name: "mixamorigSpine",
      offset: [0, 0.12, 0],
      children: [
        {
          name: "mixamorigSpine1",
          offset: [0, 0.14, 0],
          children: [
            {
              name: "mixamorigSpine2",
              offset: [0, 0.16, 0],
              children: [
                {
                  name: "mixamorigNeck",
                  offset: [0, 0.13, 0],
                  children: [
                    {
                      name: "mixamorigHead",
                      offset: [0, 0.09, 0],
                      endSite: [0, 0.17, 0],
                      children: [],
                    },
                  ],
                },
                {
                  name: "mixamorigLeftShoulder",
                  offset: [0.06, 0.09, 0],
                  children: [
                    {
                      name: "mixamorigLeftArm",
                      offset: [0.12, 0, 0],
                      children: [
                        {
                          name: "mixamorigLeftForeArm",
                          offset: [0.27, 0, 0],
                          children: [
                            {
                              name: "mixamorigLeftHand",
                              offset: [0.25, 0, 0],
                              endSite: [0.10, 0, 0],
                              children: [],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
                {
                  name: "mixamorigRightShoulder",
                  offset: [-0.06, 0.09, 0],
                  children: [
                    {
                      name: "mixamorigRightArm",
                      offset: [-0.12, 0, 0],
                      children: [
                        {
                          name: "mixamorigRightForeArm",
                          offset: [-0.27, 0, 0],
                          children: [
                            {
                              name: "mixamorigRightHand",
                              offset: [-0.25, 0, 0],
                              endSite: [-0.10, 0, 0],
                              children: [],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      name: "mixamorigLeftUpLeg",
      offset: [0.10, -0.05, 0],
      children: [
        {
          name: "mixamorigLeftLeg",
          offset: [0, -0.42, 0],
          children: [
            {
              name: "mixamorigLeftFoot",
              offset: [0, -0.42, 0],
              children: [
                {
                  name: "mixamorigLeftToeBase",
                  offset: [0, -0.06, 0.14],
                  endSite: [0, 0, 0.08],
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      name: "mixamorigRightUpLeg",
      offset: [-0.10, -0.05, 0],
      children: [
        {
          name: "mixamorigRightLeg",
          offset: [0, -0.42, 0],
          children: [
            {
              name: "mixamorigRightFoot",
              offset: [0, -0.42, 0],
              children: [
                {
                  name: "mixamorigRightToeBase",
                  offset: [0, -0.06, 0.14],
                  endSite: [0, 0, 0.08],
                  children: [],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
})

function fmtNum(v) {
  const n = Number.isFinite(v) ? v : 0
  return (Math.abs(n) < 1e-6 ? 0 : n).toFixed(4)
}

export function createCanonicalMixamoRig() {
  const root = new THREE.Group()
  root.name = "__bp_canonical_bvh_rig__"
  const bones = []
  const boneByName = new Map()
  const restOffsets = new Map()

  function build(spec, parent) {
    const bone = new THREE.Bone()
    bone.name = spec.name
    bone.position.set(spec.offset[0], spec.offset[1], spec.offset[2])
    parent.add(bone)
    bones.push(bone)
    boneByName.set(spec.name, bone)
    restOffsets.set(spec.name, new THREE.Vector3(spec.offset[0], spec.offset[1], spec.offset[2]))
    for (const child of spec.children ?? []) build(child, bone)
    return bone
  }

  const hips = build(CANONICAL_BVH_TREE, root)
  root.updateMatrixWorld(true)
  return { root, hips, bones, boneByName, restOffsets, tree: CANONICAL_BVH_TREE }
}

export function captureRigFrame(bones, hipsBone) {
  const quats = new Float32Array(bones.length * 4)
  for (let i = 0; i < bones.length; i++) {
    const q = bones[i].quaternion
    const base = i * 4
    quats[base] = q.x
    quats[base + 1] = q.y
    quats[base + 2] = q.z
    quats[base + 3] = q.w
  }
  const hipPos = hipsBone
    ? [hipsBone.position.x, hipsBone.position.y, hipsBone.position.z]
    : [0, 0, 0]
  return { quats, hipPos }
}

export function exportCanonicalFramesToBvh({ rig, frames, fps = 24 }) {
  const safeFps = Math.min(120, Math.max(1, Number(fps) || 24))
  const frameTime = 1 / safeFps
  const lines = ["HIERARCHY"]
  const order = []

  function emitNode(spec, depth) {
    const indent = "  ".repeat(depth)
    const inner = "  ".repeat(depth + 1)
    const tag = spec.isRoot ? "ROOT" : "JOINT"
    lines.push(indent + tag + " " + spec.name)
    lines.push(indent + "{")
    lines.push(inner + "OFFSET " + fmtNum(spec.offset[0]) + " " + fmtNum(spec.offset[1]) + " " + fmtNum(spec.offset[2]))
    if (spec.isRoot) {
      lines.push(inner + "CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation")
    } else {
      lines.push(inner + "CHANNELS 3 Zrotation Xrotation Yrotation")
    }
    order.push(spec)
    for (const child of spec.children ?? []) {
      emitNode(child, depth + 1)
    }
    if (spec.endSite) {
      lines.push(inner + "End Site")
      lines.push(inner + "{")
      lines.push(inner + "  OFFSET " + fmtNum(spec.endSite[0]) + " " + fmtNum(spec.endSite[1]) + " " + fmtNum(spec.endSite[2]))
      lines.push(inner + "}")
    }
    lines.push(indent + "}")
  }

  emitNode(rig.tree, 0)

  const boneIndexByName = new Map()
  for (let i = 0; i < rig.bones.length; i++) boneIndexByName.set(rig.bones[i].name, i)
  const hipsRest = rig.restOffsets.get(rig.hips.name) ?? new THREE.Vector3(0, 0.95, 0)

  const safeFrames = Array.isArray(frames) && frames.length
    ? frames
    : [captureRigFrame(rig.bones, rig.hips)]

  lines.push("MOTION")
  lines.push("Frames: " + safeFrames.length)
  lines.push("Frame Time: " + frameTime.toFixed(6))

  const tmpQuat = new THREE.Quaternion()
  const tmpEuler = new THREE.Euler(0, 0, 0, "ZXY")

  for (const frame of safeFrames) {
    const values = []
    for (const spec of order) {
      const idx = boneIndexByName.get(spec.name)
      const base = (idx ?? 0) * 4
      if (spec.isRoot) {
        // THREE.BVHLoader adds bone.offset to frame.position, so store displacement relative to rest OFFSET
        const dx = (frame.hipPos?.[0] ?? hipsRest.x) - hipsRest.x
        const dy = (frame.hipPos?.[1] ?? hipsRest.y) - hipsRest.y
        const dz = (frame.hipPos?.[2] ?? hipsRest.z) - hipsRest.z
        values.push(fmtNum(dx), fmtNum(dy), fmtNum(dz))
      }
      tmpQuat.set(
        frame.quats[base] ?? 0,
        frame.quats[base + 1] ?? 0,
        frame.quats[base + 2] ?? 0,
        frame.quats[base + 3] ?? 1,
      ).normalize()
      // BVH CHANNELS: Zrotation Xrotation Yrotation -> R = Rz * Rx * Ry (Three.js intrinsic "ZXY")
      tmpEuler.setFromQuaternion(tmpQuat, "ZXY")
      values.push(fmtNum(tmpEuler.z * RAD2DEG), fmtNum(tmpEuler.x * RAD2DEG), fmtNum(tmpEuler.y * RAD2DEG))
    }
    lines.push(values.join(" "))
  }

  return lines.join("\n") + "\n"
}

export function buildAnimationClipFromFrames({ bones, hipsBone, frames, fps = 24, name = "VideoMotion" }) {
  const safeFps = Math.min(120, Math.max(1, Number(fps) || 24))
  const safeFrames = Array.isArray(frames) ? frames : []
  if (!safeFrames.length || !bones?.length) {
    return new THREE.AnimationClip(name, 1 / safeFps, [])
  }
  const n = safeFrames.length
  const times = new Float32Array(n)
  for (let f = 0; f < n; f++) times[f] = f / safeFps

  const tracks = []
  if (hipsBone) {
    const posVals = new Float32Array(n * 3)
    for (let f = 0; f < n; f++) {
      const hp = safeFrames[f].hipPos
      posVals[f * 3] = hp[0]
      posVals[f * 3 + 1] = hp[1]
      posVals[f * 3 + 2] = hp[2]
    }
    tracks.push(new THREE.VectorKeyframeTrack(hipsBone.name + ".position", times, posVals))
  }

  for (let b = 0; b < bones.length; b++) {
    const bone = bones[b]
    if (!bone?.name) continue
    const quatVals = new Float32Array(n * 4)
    let prevX = 0, prevY = 0, prevZ = 0, prevW = 1
    for (let f = 0; f < n; f++) {
      const src = safeFrames[f].quats
      let x = src[b * 4]
      let y = src[b * 4 + 1]
      let z = src[b * 4 + 2]
      let w = src[b * 4 + 3]
      // Enforce hemisphere continuity between adjacent keyframes so AnimationMixer slerp never takes the long way round
      if (f > 0 && (x * prevX + y * prevY + z * prevZ + w * prevW) < 0) {
        x = -x; y = -y; z = -z; w = -w
      }
      quatVals[f * 4] = x
      quatVals[f * 4 + 1] = y
      quatVals[f * 4 + 2] = z
      quatVals[f * 4 + 3] = w
      prevX = x; prevY = y; prevZ = z; prevW = w
    }
    tracks.push(new THREE.QuaternionKeyframeTrack(bone.name + ".quaternion", times, quatVals))
  }

  const duration = Math.max(1 / safeFps, (n - 1) / safeFps)
  return new THREE.AnimationClip(name, duration, tracks)
}
