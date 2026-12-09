"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { pathToFileURL } = require("node:url")
const THREE = require("three")
const { loadExternalPlugins } = require("../host/plugin-loader.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { compileBlueprintScript } = require("../sdk/bp-script.cjs")
const { runBlueprint } = require("../core/engine.cjs")

const solverUrl = pathToFileURL(path.join(__dirname, "../renderer/src/model3d-mocap-solver.js")).href
const filterUrl = pathToFileURL(path.join(__dirname, "../renderer/src/model3d-mocap-filter.js")).href
const bvhExportUrl = pathToFileURL(path.join(__dirname, "../renderer/src/model3d-bvh-export.js")).href
const retargetUrl = pathToFileURL(path.join(__dirname, "../renderer/src/model3d-retarget.js")).href
const bvhLoaderUrl = pathToFileURL(path.join(__dirname, "../node_modules/three/examples/jsm/loaders/BVHLoader.js")).href

function buildMixamoRig({ armDropDeg = 0, facingZ = 1 } = {}) {
  const root = new THREE.Group()
  const dirSign = facingZ >= 0 ? 1 : -1 // +X = left when facing +Z; -X = left when facing -Z
  const armDrop = (armDropDeg * Math.PI) / 180
  const armDx = Math.cos(armDrop) * 0.28
  const armDy = -Math.sin(armDrop) * 0.28

  const mkBone = (name, x, y, z, parent) => {
    const b = new THREE.Bone()
    b.name = name
    b.position.set(x, y, z)
    parent.add(b)
    return b
  }

  const hips = mkBone("mixamorigHips", 0, 0.95, 0, root)
  const spine = mkBone("mixamorigSpine", 0, 0.14, 0, hips)
  const spine1 = mkBone("mixamorigSpine1", 0, 0.14, 0, spine)
  const spine2 = mkBone("mixamorigSpine2", 0, 0.16, 0, spine1)
  const neck = mkBone("mixamorigNeck", 0, 0.12, 0, spine2)
  const head = mkBone("mixamorigHead", 0, 0.10, 0, neck)
  mkBone("mixamorigHeadTop_End", 0, 0.16, 0, head)

  const lShoulder = mkBone("mixamorigLeftShoulder", 0.06 * dirSign, 0.10, 0, spine2)
  const lArm = mkBone("mixamorigLeftArm", 0.12 * dirSign, 0, 0, lShoulder)
  const lForearm = mkBone("mixamorigLeftForeArm", armDx * dirSign, armDy, 0, lArm)
  const lHand = mkBone("mixamorigLeftHand", armDx * 0.9 * dirSign, armDy * 0.9, 0, lForearm)
  mkBone("mixamorigLeftHandIndex1", 0.08 * dirSign, 0, 0, lHand)

  const rShoulder = mkBone("mixamorigRightShoulder", -0.06 * dirSign, 0.10, 0, spine2)
  const rArm = mkBone("mixamorigRightArm", -0.12 * dirSign, 0, 0, rShoulder)
  const rForearm = mkBone("mixamorigRightForeArm", -armDx * dirSign, armDy, 0, rArm)
  const rHand = mkBone("mixamorigRightHand", -armDx * 0.9 * dirSign, armDy * 0.9, 0, rForearm)
  mkBone("mixamorigRightHandIndex1", -0.08 * dirSign, 0, 0, rHand)

  const lUpLeg = mkBone("mixamorigLeftUpLeg", 0.10 * dirSign, -0.05, 0, hips)
  const lLeg = mkBone("mixamorigLeftLeg", 0, -0.42, 0, lUpLeg)
  const lFoot = mkBone("mixamorigLeftFoot", 0, -0.42, 0, lLeg)
  mkBone("mixamorigLeftToeBase", 0, -0.06, 0.14 * dirSign, lFoot)

  const rUpLeg = mkBone("mixamorigRightUpLeg", -0.10 * dirSign, -0.05, 0, hips)
  const rLeg = mkBone("mixamorigRightLeg", 0, -0.42, 0, rUpLeg)
  const rFoot = mkBone("mixamorigRightFoot", 0, -0.42, 0, rLeg)
  mkBone("mixamorigRightToeBase", 0, -0.06, 0.14 * dirSign, rFoot)

  root.updateMatrixWorld(true)
  return { root, hips, spine2, head, lArm, lForearm, lHand, rArm, rForearm, rHand, lUpLeg, lLeg, lFoot, rUpLeg, rLeg, rFoot }
}

// Create synthetic MediaPipe world landmarks (MediaPipe coords: +x = subject left, -y = up, -z = forward)
function makeStandingWorldLandmarks(overrides = {}) {
  const lm = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, visibility: 0.98 }))
  const set = (idx, x, y, z, visibility = 0.98) => { lm[idx] = { x, y, z, visibility } }
  // Head facing camera (-z)
  set(0, 0, -0.68, -0.10) // nose
  set(2, 0.035, -0.71, -0.08) // left eye
  set(5, -0.035, -0.71, -0.08) // right eye
  set(7, 0.08, -0.69, 0.0) // left ear
  set(8, -0.08, -0.69, 0.0) // right ear
  set(9, 0.025, -0.63, -0.08) // mouth left
  set(10, -0.025, -0.63, -0.08) // mouth right
  // Torso (hips at y=0, shoulders at y=-0.52)
  set(11, 0.18, -0.52, 0) // L shoulder
  set(12, -0.18, -0.52, 0) // R shoulder
  // Relaxed arms down at sides
  set(13, 0.22, -0.24, 0) // L elbow
  set(15, 0.24, 0.02, 0) // L wrist
  set(17, 0.24, 0.10, -0.02) // L pinky
  set(19, 0.24, 0.10, 0.02) // L index
  set(14, -0.22, -0.24, 0) // R elbow
  set(16, -0.24, 0.02, 0) // R wrist
  set(18, -0.24, 0.10, -0.02) // R pinky
  set(20, -0.24, 0.10, 0.02) // R index
  // Hips & straight standing legs
  set(23, 0.10, 0.0, 0) // L hip
  set(24, -0.10, 0.0, 0) // R hip
  set(25, 0.10, 0.42, 0) // L knee
  set(26, -0.10, 0.42, 0) // R knee
  set(27, 0.10, 0.84, 0) // L ankle
  set(28, -0.10, 0.84, 0) // R ankle
  set(29, 0.10, 0.88, 0.04) // L heel
  set(30, -0.10, 0.88, 0.04) // R heel
  set(31, 0.10, 0.88, -0.12) // L foot index
  set(32, -0.10, 0.88, -0.12) // R foot index

  for (const [k, v] of Object.entries(overrides)) {
    const idx = Number(k)
    lm[idx] = { ...lm[idx], ...v }
  }
  return lm
}

function boneWorldDir(a, b) {
  const pa = new THREE.Vector3()
  const pb = new THREE.Vector3()
  a.getWorldPosition(pa)
  b.getWorldPosition(pb)
  return pb.sub(pa).normalize()
}

test("full-body mocap solver maps A-Pose to T-Pose, waves forearm upward, and works on -Z rigs", async () => {
  const { createFullBodyMocapSolver, MP } = await import(solverUrl)

  for (const facingZ of [1, -1]) {
    const rig = buildMixamoRig({ armDropDeg: 45, facingZ })
    const solver = createFullBodyMocapSolver(rig.root, { mirror: false, smoothness: 0 })
    assert.ok(solver.trackedBoneCount >= 18, "should bind full humanoid Mixamo skeleton")

    // T-pose arms with left elbow bent 90 deg UP (waving)
    const tWave = makeStandingWorldLandmarks({
      [MP.L_ELBOW]: { x: 0.46, y: -0.52, z: 0 },
      [MP.L_WRIST]: { x: 0.46, y: -0.78, z: 0 },
      [MP.R_ELBOW]: { x: -0.46, y: -0.52, z: 0 },
      [MP.R_WRIST]: { x: -0.72, y: -0.52, z: 0 },
    })

    let status
    for (let i = 0; i < 6; i++) status = solver.update(tWave, null, 1 / 30)
    assert.equal(status.tracked, true)
    assert.equal(status.fullBody, true)

    const dirSign = facingZ >= 0 ? 1 : -1
    const lArmDir = boneWorldDir(rig.lArm, rig.lForearm)
    const lForearmDir = boneWorldDir(rig.lForearm, rig.lHand)
    const rArmDir = boneWorldDir(rig.rArm, rig.rForearm)

    assert.ok(lArmDir.dot(new THREE.Vector3(dirSign, 0, 0)) > 0.95, "left upper arm should lift to horizontal T-pose, got " + lArmDir.toArray())
    assert.ok(lForearmDir.dot(new THREE.Vector3(0, 1, 0)) > 0.95, "left forearm should point straight up, got " + lForearmDir.toArray())
    assert.ok(rArmDir.dot(new THREE.Vector3(-dirSign, 0, 0)) > 0.95, "right upper arm should point straight right, got " + rArmDir.toArray())
  }
})

test("full-body mocap solver grounds feet during deep squat and supports one-leg kick", async () => {
  const { createFullBodyMocapSolver, MP } = await import(solverUrl)
  const rig = buildMixamoRig({ armDropDeg: 35, facingZ: 1 })
  const solver = createFullBodyMocapSolver(rig.root, { mirror: false, smoothness: 0 })

  const restFootPos = new THREE.Vector3()
  rig.lFoot.getWorldPosition(restFootPos)
  const restHipsY = rig.hips.position.y

  // Squat pose: knees pushed forward (-z in MediaPipe) and raised closer to hips, ankles tucked under knees
  const squat = makeStandingWorldLandmarks({
    [MP.L_KNEE]: { x: 0.12, y: 0.15, z: -0.36 },
    [MP.R_KNEE]: { x: -0.12, y: 0.15, z: -0.36 },
    [MP.L_ANKLE]: { x: 0.12, y: 0.52, z: -0.10 },
    [MP.R_ANKLE]: { x: -0.12, y: 0.52, z: -0.10 },
    [MP.L_HEEL]: { x: 0.12, y: 0.56, z: -0.06 },
    [MP.R_HEEL]: { x: -0.12, y: 0.56, z: -0.06 },
    [MP.L_FOOT_INDEX]: { x: 0.12, y: 0.56, z: -0.22 },
    [MP.R_FOOT_INDEX]: { x: -0.12, y: 0.56, z: -0.22 },
  })
  for (let i = 0; i < 12; i++) solver.update(squat, null, 1 / 30)

  assert.ok(rig.hips.position.y < restHipsY - 0.12, "hips should drop during squat: " + rig.hips.position.y + " vs " + restHipsY)
  const lFootAfter = new THREE.Vector3()
  const rFootAfter = new THREE.Vector3()
  rig.lFoot.getWorldPosition(lFootAfter)
  rig.rFoot.getWorldPosition(rFootAfter)
  assert.ok(Math.abs(Math.min(lFootAfter.y, rFootAfter.y) - restFootPos.y) < 0.08,
    "lowest foot should remain grounded near rest level during squat")

  // Kick left leg forward while standing on right leg
  const kick = makeStandingWorldLandmarks({
    [MP.L_KNEE]: { x: 0.10, y: 0.0, z: -0.42 },
    [MP.L_ANKLE]: { x: 0.10, y: 0.02, z: -0.82 },
  })
  for (let i = 0; i < 12; i++) solver.update(kick, null, 1 / 30)
  const lThighDir = boneWorldDir(rig.lUpLeg, rig.lLeg)
  assert.ok(lThighDir.dot(new THREE.Vector3(0, 0, 1)) > 0.9, "kicking left thigh should point forward (+Z), got " + lThighDir.toArray())
  rig.rFoot.getWorldPosition(rFootAfter)
  assert.ok(Math.abs(rFootAfter.y - restFootPos.y) < 0.08, "standing right foot should stay planted on ground")
})

test("mirror mode vs anatomical mode swaps arms symmetrically and calibration zeroes camera tilt", async () => {
  const { createFullBodyMocapSolver, MP } = await import(solverUrl)

  // Subject raises raw right arm (mx < 0) overhead
  const raiseRawRightArm = makeStandingWorldLandmarks({
    [MP.R_ELBOW]: { x: -0.20, y: -0.80, z: 0 },
    [MP.R_WRIST]: { x: -0.20, y: -1.06, z: 0 },
  })

  // Mirror mode: raw right arm -> character anatomical LEFT arm (screen-right)
  const rigMirrored = buildMixamoRig({ armDropDeg: 45, facingZ: 1 })
  const solverMirrored = createFullBodyMocapSolver(rigMirrored.root, { mirror: true, smoothness: 0 })
  for (let i = 0; i < 8; i++) solverMirrored.update(raiseRawRightArm, null, 1 / 30)
  assert.ok(boneWorldDir(rigMirrored.lArm, rigMirrored.lForearm).y > 0.85, "mirror mode should raise character left arm")
  assert.ok(boneWorldDir(rigMirrored.rArm, rigMirrored.rForearm).y < -0.5, "mirror mode should keep character right arm down")

  // Anatomical mode: raw right arm -> character anatomical RIGHT arm
  const rigDirect = buildMixamoRig({ armDropDeg: 45, facingZ: 1 })
  const solverDirect = createFullBodyMocapSolver(rigDirect.root, { mirror: false, smoothness: 0 })
  for (let i = 0; i < 8; i++) solverDirect.update(raiseRawRightArm, null, 1 / 30)
  assert.ok(boneWorldDir(rigDirect.rArm, rigDirect.rForearm).y > 0.85, "anatomical mode should raise character right arm")
  assert.ok(boneWorldDir(rigDirect.lArm, rigDirect.lForearm).y < -0.5, "anatomical mode should keep character left arm down")

  // Calibration compensates for a tilted/angled webcam
  const rigCalib = buildMixamoRig({ armDropDeg: 0, facingZ: 1 })
  const solverCalib = createFullBodyMocapSolver(rigCalib.root, { mirror: false, smoothness: 0 })
  const yawAngle = 0.42
  const turned = makeStandingWorldLandmarks().map((p) => ({
    x: p.x * Math.cos(yawAngle) - p.z * Math.sin(yawAngle),
    y: p.y,
    z: p.x * Math.sin(yawAngle) + p.z * Math.cos(yawAngle),
    visibility: p.visibility,
  }))
  solverCalib.update(turned, null, 1 / 30)
  const beforeYawDot = new THREE.Vector3(0, 0, 1).applyQuaternion(rigCalib.hips.quaternion).dot(new THREE.Vector3(0, 0, 1))
  assert.ok(beforeYawDot < 0.96, "before calibration hips should reflect turned angle")
  solverCalib.calibrate()
  for (let i = 0; i < 8; i++) solverCalib.update(turned, null, 1 / 30)
  const afterYawDot = new THREE.Vector3(0, 0, 1).applyQuaternion(rigCalib.hips.quaternion).dot(new THREE.Vector3(0, 0, 1))
  assert.ok(afterYawDot > 0.99, "after calibration hips should align cleanly forward, got dot=" + afterYawDot)
})

test("low-visibility legs gracefully report upper-body mode and bundled offline mocap assets exist", async () => {
  const { createFullBodyMocapSolver, MP } = await import(solverUrl)
  const rig = buildMixamoRig({ armDropDeg: 35, facingZ: 1 })
  const solver = createFullBodyMocapSolver(rig.root, { mirror: true, smoothness: 0.3 })

  const upperOnly = makeStandingWorldLandmarks({
    [MP.L_KNEE]: { visibility: 0.1 },
    [MP.R_KNEE]: { visibility: 0.1 },
    [MP.L_ANKLE]: { visibility: 0.05 },
    [MP.R_ANKLE]: { visibility: 0.05 },
  })
  const info = solver.update(upperOnly, null, 1 / 30)
  assert.equal(info.tracked, true)
  assert.equal(info.fullBody, false)
  assert.equal(info.trackedLegs, 0)
  assert.ok(Number.isFinite(rig.hips.position.y) && Number.isFinite(rig.lUpLeg.quaternion.w))

  // Verify offline assets are synced into renderer/mocap and desktop main.cjs boundary check passes
  const { isInsideDir } = require("../sdk/exec-safety.cjs")
  const mocapDir = path.join(__dirname, "../renderer/mocap")
  for (const filename of ["vision_wasm_internal.js", "vision_wasm_internal.wasm", "pose_landmarker_full.task"]) {
    const file = path.join(mocapDir, filename)
    assert.ok(fs.existsSync(file), "missing bundled mocap asset: " + filename)
    assert.ok(fs.statSync(file).size > 100_000, "bundled mocap asset unexpectedly small: " + filename)
    assert.equal(isInsideDir(mocapDir, file), true, "mocap asset must satisfy isInsideDir(base, target)")
  }
  const desktopMainSrc = fs.readFileSync(path.join(__dirname, "../desktop/main.cjs"), "utf8")
  assert.match(desktopMainSrc, /isInsideDir\(\s*MOCAP_ASSETS_DIR\s*,\s*target\s*\)/,
    "desktop/main.cjs read-mocap-asset must call isInsideDir(MOCAP_ASSETS_DIR, target)")
})

test("video landmark sequence exports valid Mixamo BVH that round-trips through BVHLoader and retargets onto an A-Pose rig", async () => {
  const { createFullBodyMocapSolver, MP } = await import(solverUrl)
  const { createCanonicalMixamoRig, captureRigFrame, exportCanonicalFramesToBvh, buildAnimationClipFromFrames } = await import(bvhExportUrl)
  const { bindExternalClip } = await import(retargetUrl)
  const { BVHLoader } = await import(bvhLoaderUrl)

  const stand = makeStandingWorldLandmarks()
  const wave = makeStandingWorldLandmarks({
    [MP.L_ELBOW]: { x: 0.46, y: -0.52, z: 0 },
    [MP.L_WRIST]: { x: 0.46, y: -0.78, z: 0 },
    [MP.R_ELBOW]: { x: -0.46, y: -0.52, z: 0 },
    [MP.R_WRIST]: { x: -0.72, y: -0.52, z: 0 },
  })
  const squat = makeStandingWorldLandmarks({
    [MP.L_KNEE]: { x: 0.12, y: 0.15, z: -0.36 },
    [MP.R_KNEE]: { x: -0.12, y: 0.15, z: -0.36 },
    [MP.L_ANKLE]: { x: 0.12, y: 0.52, z: -0.10 },
    [MP.R_ANKLE]: { x: -0.12, y: 0.52, z: -0.10 },
    [MP.L_HEEL]: { x: 0.12, y: 0.56, z: -0.06 },
    [MP.R_HEEL]: { x: -0.12, y: 0.56, z: -0.06 },
    [MP.L_FOOT_INDEX]: { x: 0.12, y: 0.56, z: -0.22 },
    [MP.R_FOOT_INDEX]: { x: -0.12, y: 0.56, z: -0.22 },
  })

  // Record canonical Mixamo BVH sequence at 24 fps
  const canonicalRig = createCanonicalMixamoRig()
  const solver = createFullBodyMocapSolver(canonicalRig.root, { mirror: false, smoothness: 0 })
  const sequence = [stand, stand, wave, wave, wave, squat, squat, squat]
  const recorded = []
  for (const frame of sequence) {
    solver.update(frame, null, 1 / 24)
    recorded.push(captureRigFrame(canonicalRig.bones, canonicalRig.hips))
  }

  const bvhText = exportCanonicalFramesToBvh({ rig: canonicalRig, frames: recorded, fps: 24 })
  assert.match(bvhText, /^HIERARCHY\nROOT mixamorigHips/)
  assert.match(bvhText, /MOTION\nFrames: 8\nFrame Time: 0\.041667/)

  // Parse exported BVH with Three.js's own BVHLoader
  const parsed = new BVHLoader().parse(bvhText)
  assert.ok(parsed.skeleton.bones.length >= 20, "BVHLoader should reconstruct full humanoid skeleton")
  assert.ok(parsed.clip && parsed.clip.tracks.length >= 20, "BVHLoader should produce bone tracks")

  // Retarget the BVH onto a 45-deg A-Pose character rig via BP Studio's bindExternalClip
  const targetRig = buildMixamoRig({ armDropDeg: 45, facingZ: 1 })
  const restHipsY = targetRig.hips.position.y
  const bvhRoot = new THREE.Group()
  bvhRoot.add(parsed.skeleton.bones[0])
  const bound = bindExternalClip(targetRig.root, bvhRoot, parsed.clip, { mode: "direct", name: "video_dance" })
  assert.ok(bound.matchedBones >= 18, "should match Mixamo bones from exported BVH, matched=" + bound.matchedBones)

  const mixer = new THREE.AnimationMixer(targetRig.root)
  const action = mixer.clipAction(bound.clip)
  action.play()

  // Frame 4 (t = 4/24): wave pose -> left upper arm horizontal, left forearm pointing straight up
  mixer.setTime(4 / 24)
  targetRig.root.updateMatrixWorld(true)
  const lArmDir = boneWorldDir(targetRig.lArm, targetRig.lForearm)
  const lForearmDir = boneWorldDir(targetRig.lForearm, targetRig.lHand)
  assert.ok(lArmDir.dot(new THREE.Vector3(1, 0, 0)) > 0.92, "BVH wave frame should raise A-Pose left arm horizontally, got " + lArmDir.toArray())
  assert.ok(lForearmDir.dot(new THREE.Vector3(0, 1, 0)) > 0.92, "BVH wave frame should raise left forearm up, got " + lForearmDir.toArray())

  // Frame 7 (t = 7/24): squat pose -> hips drop significantly
  mixer.setTime(7 / 24)
  targetRig.root.updateMatrixWorld(true)
  assert.ok(targetRig.hips.position.y < restHipsY - 0.1, "BVH squat frame should drop hips: " + targetRig.hips.position.y + " vs " + restHipsY)

  // Also verify direct AnimationClip builder preserves continuous keyframes
  const directClip = buildAnimationClipFromFrames({
    bones: canonicalRig.bones,
    hipsBone: canonicalRig.hips,
    frames: recorded,
    fps: 24,
    name: "direct_video",
  })
  assert.ok(directClip.tracks.length === canonicalRig.bones.length + 1)
  assert.ok(directClip.duration > 0.25)
})

test("model3d.video-motion blueprint node executes video-to-motion offload, writes .bvh artifact, and emits 3D preview", async () => {
  const pluginsRoot = path.join(__dirname, "../examples/plugins")
  const loaded = loadExternalPlugins([pluginsRoot], {
    target: "desktop",
    trustPolicy: { allowExternal: true, trustedIds: ["model3d-viewer"], disabledIds: [] },
  })
  const registry = createRegistry(loaded.plugins, { isolateExternal: true, pluginErrors: loaded.errors })

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-video-motion-"))
  try {
    fs.writeFileSync(path.join(tmpDir, "dance.mp4"), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]))
    fs.writeFileSync(path.join(tmpDir, "hero.glb"), Buffer.from("glTF"))

    const script = [
      'workflow("视频提动作测试", (bp) => {',
      '  const act = bp.videoToMotion("提取舞蹈动作", { videoPath: "dance.mp4", modelPath: "hero.glb", outputName: "dance_out.bvh", fps: 24 })',
      '  bp.log(act.motion)',
      '})',
    ].join("\n")
    const doc = compileBlueprintScript(script, registry)
    const sampleBvh = "HIERARCHY\nROOT mixamorigHips\n{\n  OFFSET 0.0000 0.9500 0.0000\n  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation\n  End Site\n  {\n    OFFSET 0.0000 0.2000 0.0000\n  }\n}\nMOTION\nFrames: 2\nFrame Time: 0.041667\n0 0 0 0 0 0\n0 0 0 0 0 0\n"
    let receivedReq = null
    const services = createServices({
      root: tmpDir,
      renderModel3d: async (payload) => {
        receivedReq = payload
        return {
          name: "dance",
          bvhText: sampleBvh,
          fps: payload.fps,
          duration: 0.0417,
          frameCount: 2,
          trackedFrames: 2,
          fullBodyFrames: 2,
          boneCount: 22,
        }
      },
    })

    const previews = []
    let motionOut = null
    await runBlueprint(doc, {
      registry,
      services,
      captureInputs: true,
      onEvent(ev) {
        if (ev.type === "node" && ev.state?.outputPreview) previews.push(ev.state.outputPreview)
        if (ev.type === "node" && ev.state?.replaySnapshot?.outputValues?.motion) {
          motionOut = ev.state.replaySnapshot.outputValues.motion
        }
      },
    })
    assert.equal(receivedReq?.task, "video-to-motion")
    assert.equal(receivedReq?.video?.ext, "mp4")
    assert.equal(receivedReq?.fps, 24)
    assert.ok(motionOut?.path?.endsWith(".bvh"), "node should output motion File (.bvh)")
    assert.ok(previews.some((p) => p.kind === "model-3d" && p.animations?.[0]?.path?.endsWith(".bvh")),
      "node should emit model-3d preview bound to the extracted .bvh animation")
    const bvhPath = previews.find((p) => p.kind === "model-3d")?.animations?.[0]?.path
    assert.ok(fs.existsSync(bvhPath), "extracted .bvh artifact should be saved on disk")
    assert.match(fs.readFileSync(bvhPath, "utf8"), /ROOT mixamorigHips/)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("anti-jitter One-Euro + median-3 filter suppresses 1-frame Z spikes, straight-leg pole flips, and offline video noise", async () => {
  const { createFullBodyMocapSolver, MP } = await import(solverUrl)
  const { smoothOfflineLandmarkSequence } = await import(filterUrl)

  const rig = buildMixamoRig({ armDropDeg: 35, facingZ: 1 })
  const solver = createFullBodyMocapSolver(rig.root, { mirror: false, smoothness: 0.6 })
  const stand = makeStandingWorldLandmarks()

  // Warm up steady standing pose
  for (let i = 0; i < 6; i++) solver.update(stand, null, 1 / 30)
  const stableArmDir = boneWorldDir(rig.lArm, rig.lForearm).clone()
  const stableThighQuat = rig.lUpLeg.quaternion.clone()

  // Inject a violent 1-frame monocular Z spike on elbow/wrist + backward hyper-extended knee glitch
  const glitchFrame = makeStandingWorldLandmarks({
    [MP.L_ELBOW]: { x: 0.22, y: -0.24, z: -0.40 },
    [MP.L_WRIST]: { x: 0.24, y: 0.02, z: -0.55 },
    [MP.L_KNEE]: { x: 0.10, y: 0.42, z: 0.08 }, // false backward knee bend
  })
  solver.update(glitchFrame, null, 1 / 30)
  const duringGlitchArmDir = boneWorldDir(rig.lArm, rig.lForearm)
  const glitchAngleDeg = Math.acos(Math.min(1, Math.max(-1, stableArmDir.dot(duringGlitchArmDir)))) * (180 / Math.PI)
  assert.ok(glitchAngleDeg < 4.5, "1-frame Z glitch spike should be rejected by median-3 + One-Euro, got " + glitchAngleDeg.toFixed(2) + " deg")

  const thighAngleDeg = 2 * Math.acos(Math.min(1, Math.abs(stableThighQuat.dot(rig.lUpLeg.quaternion)))) * (180 / Math.PI)
  assert.ok(thighAngleDeg < 5.0, "false backward knee Z glitch must not flip thigh twist, got " + thighAngleDeg.toFixed(2) + " deg")

  // Offline zero-phase video landmark smoother removes single-frame spike and high-frequency Z jitter
  const noisySeq = Array.from({ length: 12 }, (_, idx) => ({
    worldLandmarks: makeStandingWorldLandmarks({
      [MP.L_WRIST]: {
        x: 0.24 + (idx % 2 === 0 ? 0.03 : -0.03),
        y: 0.02,
        z: idx === 5 ? -0.60 : (idx % 2 === 0 ? 0.08 : -0.08),
      },
    }),
    imageLandmarks: null,
  }))
  const cleaned = smoothOfflineLandmarkSequence(noisySeq, 0.65)
  const rawPeakZ = Math.abs(noisySeq[5].worldLandmarks[MP.L_WRIST].z)
  const cleanPeakZ = Math.abs(cleaned[5].worldLandmarks[MP.L_WRIST].z)
  assert.ok(cleanPeakZ < rawPeakZ * 0.2, "zero-phase offline median+Gaussian must kill 1-frame spike: " + cleanPeakZ + " vs " + rawPeakZ)
})

test("anatomical 1-DOF knee/elbow hinges prevent broken forward knees, sideways rubber legs, and zombie head droop", async () => {
  const { createFullBodyMocapSolver, MP } = await import(solverUrl)
  const rig = buildMixamoRig({ armDropDeg: 0, facingZ: 1 })
  const solver = createFullBodyMocapSolver(rig.root, { mirror: false, smoothness: 0 })

  // Feed corrupted MediaPipe pose: knee pushed backward (+z) & sideways (+x) trying to hyper-extend/bend knee sideways,
  // plus corrupted mouth Z noise trying to droop the head forward like a zombie
  const badKneeAndHead = makeStandingWorldLandmarks({
    [MP.L_KNEE]: { x: 0.10, y: 0.42, z: 0.05 },
    [MP.L_ANKLE]: { x: 0.26, y: 0.80, z: -0.25 }, // tries to bend knee FORWARD and SIDEWAYS
    [MP.MOUTH_L]: { x: 0.025, y: -0.63, z: 0.06 }, // huge mouth Z error
    [MP.MOUTH_R]: { x: -0.025, y: -0.63, z: 0.06 },
  })
  solver.update(badKneeAndHead, null, 1 / 30)

  const kneeEuler = new THREE.Euler().setFromQuaternion(rig.lLeg.quaternion, "ZXY")
  assert.ok(kneeEuler.x >= -0.02, "knee must never hyper-extend forward (< 0 rad), got X=" + kneeEuler.x)
  assert.ok(Math.abs(kneeEuler.z) < 0.02, "1-DOF knee must never bend sideways, got Z=" + kneeEuler.z)

  const headEuler = new THREE.Euler().setFromQuaternion(rig.head.quaternion, "YXZ")
  assert.ok(Math.abs(headEuler.x) < 0.20, "head must stay upright despite mouth Z noise, got pitch=" + headEuler.x)
})
