"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const fsSync = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { pathToFileURL } = require("node:url")

const { sanitizeOutputPreview } = require("../sdk/plugin.cjs")
const { compileBlueprintScript, decompileBlueprintToScript } = require("../sdk/bp-script.cjs")
const { compileDocument } = require("../core/document.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { loadExternalPlugins, verifyExternalPlugin } = require("../host/plugin-loader.cjs")
const { createServices } = require("../host/services.cjs")
const { readPreviewBytes } = require("../desktop/media-preview.cjs")
const { autoRigGlbToMixamo } = require("../examples/plugins/model3d-viewer/autorig-glb.cjs")

const pluginsRoot = path.join(__dirname, "../examples/plugins")
const model3dPluginDir = path.join(pluginsRoot, "model3d-viewer")
const bpDir = path.join(__dirname, "../examples/blueprints/four-view-3d-mixamo")
const tripoBpFile = path.join(bpDir, "four-view-3d-tripo-mixamo.bp.js")
const demoBpFile = path.join(bpDir, "preview-mixamo-demo.bp.js")

test("model3d-viewer plugin passes strict verification and SDK model-3d preview sanitization enforces bounds", () => {
  const report = verifyExternalPlugin(model3dPluginDir)
  assert.equal(report.ok, true, "model3d-viewer must pass verify: " + report.errors.join("; "))
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.warnings, [])
  assert.deepEqual(report.nodeIds, ["model3d.preview", "model3d.autorig", "model3d.video-motion"])

  // Verify pure-JS open-source Mixamo auto-rigger on a static GLB
  const sampleGlb = fsSync.readFileSync(path.join(bpDir, "demo-assets/hero-mixamo-rigged.glb"))
  const rigged = autoRigGlbToMixamo(sampleGlb)
  assert.equal(rigged.boneCount, 22)
  assert.ok(rigged.bones.includes("mixamorig:Hips"))
  assert.ok(rigged.bones.includes("mixamorig:LeftArm"))
  assert.ok(rigged.bones.includes("mixamorig:RightFoot"))
  assert.equal(Buffer.from(rigged.bytes.subarray(0, 4)).toString("utf8"), "glTF")
  assert.ok(rigged.bytes.byteLength > sampleGlb.byteLength)

  assert.equal(sanitizeOutputPreview({ kind: "model-3d" }), null)
  const clean = sanitizeOutputPreview({
    kind: "model-3d",
    title: "角色动作预览",
    modelPath: "output/hero.glb",
    animations: ["mixamo/Idle.fbx", { name: "Walk Cycle", path: "mixamo/Walk.fbx" }],
    defaultAnimation: "Idle",
    showSkeleton: true,
    showOutline: true,
    outlineWidth: 3.5,
    outlineColor: "#1b1420",
    height: 999,
  })
  assert.equal(clean.kind, "model-3d")
  assert.equal(clean.height, 640)
  assert.equal(clean.showSkeleton, true)
  assert.equal(clean.showOutline, true)
  assert.equal(clean.outlineWidth, 3.5)
  assert.equal(clean.outlineColor, "#1b1420")
  assert.deepEqual(clean.animations, [
    { name: "Idle", path: "mixamo/Idle.fbx" },
    { name: "Walk Cycle", path: "mixamo/Walk.fbx" },
  ])
})

test("demo Mixamo blueprint compiles cleanly, runs end-to-end, and desktop preview reader permits workspace GLB", async () => {
  const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
  assert.equal(loaded.errors.length, 0)
  const registry = createRegistry(loaded.plugins, { isolateExternal: true })

  const demoSrc = fsSync.existsSync(demoBpFile)
    ? await fs.readFile(demoBpFile, "utf8")
    : [
      'export default workflow("Mixamo 3D 动作实时预览演示", (bp) => {',
      '  const animLib = bp.listDir("扫描演示动作库", { dir: "demo-assets/animations", extensions: "fbx,glb,gltf,bvh" })',
      '  const viewer = bp.node("model3d.preview", "角色与 Mixamo 动作实时切换", {',
      '    modelPath: "demo-assets/hero-mixamo-rigged.glb",',
      '    animations: animLib.files,',
      '    defaultAnimation: "Walk",',
      '    showSkeleton: false,',
      '    viewerHeight: 320,',
      '  })',
      '  bp.log("打印动作清单", { label: "已加载动作列表", value: viewer.summary })',
      '})',
    ].join("\n")
  // Demo blueprint must open cleanly in degraded mode even before external plugins are installed
  const coreReg = createRegistry()
  const degradedDemo = compileBlueprintScript(demoSrc, coreReg, { allowMissingPlugins: true })
  assert.equal(compileDocument(degradedDemo, coreReg, { allowMissingPlugins: true }).missingNodes.length, 1)

  const demoDoc = compileBlueprintScript(demoSrc, registry)
  assert.deepEqual(diagnoseDocument(demoDoc, registry), [])

  let viewerPreview = null
  let summaryOut = null
  await runBlueprint(demoDoc, {
    registry,
    services: createServices({ root: bpDir }),
    captureInputs: true,
    onEvent(event) {
      if (event.type === "node" && event.state?.outputPreview?.kind === "model-3d") {
        viewerPreview = event.state.outputPreview
      }
      if (event.type === "node" && event.state?.replaySnapshot?.outputValues?.summary) {
        summaryOut = event.state.replaySnapshot.outputValues.summary
      }
    },
  })

  assert.ok(viewerPreview, "Expected model-3d runtime outputPreview")
  assert.equal(viewerPreview.kind, "model-3d")
  assert.match(viewerPreview.modelPath, /hero-mixamo-rigged\.glb$/)
  assert.deepEqual(viewerPreview.animations.map((a) => a.name), ["Idle", "Jump", "Walk", "Wave"])
  assert.equal(summaryOut.animationCount, 4)

  // Verify desktop binary preview helper reads the real GLB safely inside workspace and blocks traversal
  const readOk = await readPreviewBytes(viewerPreview.modelPath, { workspace: bpDir }, null, 64, true)
  assert.ok(readOk?.bytes?.length > 1000)
  assert.equal(readOk.bytes.subarray(0, 4).toString("utf8"), "glTF")

  const blocked = await readPreviewBytes("../../package.json", { workspace: bpDir }, null, 64, true)
  assert.equal(blocked, null)
})

test("4-view Comfy Cloud 3D + Mixamo rigging blueprint executes full end-to-end pipeline with pause review and 3D preview", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-4view-3d-"))
  const originalFetch = globalThis.fetch
  try {
    await fs.mkdir(path.join(tmpDir, "views"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "mixamo-animations"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "output"), { recursive: true })
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    for (const side of ["front", "back", "left", "right"]) {
      await fs.writeFile(path.join(tmpDir, "views", side + ".png"), pngBytes)
    }
    const sampleGlb = fsSync.readFileSync(path.join(bpDir, "demo-assets/hero-mixamo-rigged.glb"))
    for (const anim of ["Idle.glb", "Walk.glb", "Wave.glb"]) {
      await fs.copyFile(
        path.join(bpDir, "demo-assets/animations", anim),
        path.join(tmpDir, "mixamo-animations", anim),
      )
    }

    const origin = "https://cloud.comfy.org"
    const uploadedAssets = []
    const submittedPrompts = []
    let jobSeq = 0
    globalThis.fetch = async (url, init = {}) => {
      if (url === origin + "/api/v2/assets" && init.method === "POST") {
        const idx = uploadedAssets.length + 1
        uploadedAssets.push({
          filePath: init.body.get("file_path"),
          contentType: init.body.get("content_type"),
        })
        return Response.json({ id: "asset-" + idx, hash: "blake3:h" + idx }, { status: 201 })
      }
      if (url === origin + "/api/v2/jobs" && init.method === "POST") {
        jobSeq += 1
        const parsedBody = JSON.parse(String(init.body || "{}"))
        submittedPrompts.push(parsedBody.workflow || parsedBody.prompt || parsedBody)
        return Response.json({ id: "job-" + jobSeq, status: "queued", urls: { self: "/api/v2/jobs/job-" + jobSeq } }, { status: 201 })
      }
      if (url === origin + "/api/v2/jobs/job-1") {
        return Response.json({
          id: "job-1",
          status: "succeeded",
          outputs: [{ type: "3d", name: "bp_character_textured.glb", url: origin + "/api/v2/assets/out-mesh/content" }],
        })
      }
      if (url === origin + "/api/v2/jobs/job-2") {
        return Response.json({
          id: "job-2",
          status: "succeeded",
          outputs: [{ type: "3d", name: "bp_character_pbr.glb", url: origin + "/api/v2/assets/out-rigged/content" }],
        })
      }
      if (url === origin + "/api/v2/assets/out-mesh/content" || url === origin + "/api/v2/assets/out-rigged/content") {
        return new Response(sampleGlb)
      }
      throw new Error("Unexpected Comfy Cloud request: " + url)
    }

    const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
    const registry = createRegistry(loaded.plugins, { isolateExternal: true })
    const mainSrc = `export default workflow("四视图 3D 建模与本地 Mixamo 自动绑骨", (bp) => {
  const frontView = bp.readImage("前视图", { filename: "views/front.png" })
  const backView = bp.readImage("后视图", { filename: "views/back.png" })
  const leftView = bp.readImage("左视图", { filename: "views/left.png" })
  const rightView = bp.readImage("右视图", { filename: "views/right.png" })
  const enablePbr = bp.boolean("开启 PBR 贴图", { value: false })
  const animLib = bp.listDir("扫描动作目录", { dir: "mixamo-animations", extensions: "fbx,glb,gltf,bvh" })
  if (enablePbr.value) {
    const pbrJob = bp.node("comfy.workflow", "Comfy Cloud PBR 建模", {
      backend: "cloud",
      workflow: {
        "1": { class_type: "LoadImage", inputs: { image: "views/front.png" } },
        "2": { class_type: "LoadImage", inputs: { image: "views/back.png" } },
        "3": { class_type: "LoadImage", inputs: { image: "views/left.png" } },
        "4": { class_type: "LoadImage", inputs: { image: "views/right.png" } },
        "46": { class_type: "BakeNormalMapFromMesh", inputs: {} },
        "47": { class_type: "BakeAmbientOcclusion", inputs: {} },
        "48": { class_type: "SaveGLB", inputs: { mesh: ["1", 0], base_color: ["1", 0], normal_map: ["46", 0], occlusion: ["47", 0], roughness: ["47", 0], metallic: ["47", 0] } },
      },
      bindings: {
        frontImage: { nodeId: "1", input: "image" },
        backImage: { nodeId: "2", input: "image" },
        leftImage: { nodeId: "3", input: "image" },
        rightImage: { nodeId: "4", input: "image" },
      },
      custom: [
        { id: "frontImage", label: "前视图", type: "Image", required: true, multiple: false },
        { id: "backImage", label: "后视图", type: "Image", required: true, multiple: false },
        { id: "leftImage", label: "左视图", type: "Image", required: true, multiple: false },
        { id: "rightImage", label: "右视图", type: "Image", required: true, multiple: false },
      ],
      frontImage: frontView.image,
      backImage: backView.image,
      leftImage: leftView.image,
      rightImage: rightView.image,
    })
    const reviewPbr = bp.pause("人工核查 PBR", { data: pbrJob.file, note: "确认 PBR 建模后继续 Mixamo 绑骨" })
    if (reviewPbr.approved) {
      const riggedPbr = bp.node("model3d.autorig", "本地 Mixamo 自动绑骨 (PBR)", { model: pbrJob.file, outputName: "character_mixamo_rigged.glb" })
      const viewerPbr = bp.node("model3d.preview", "3D 动作预览 (PBR)", { model: riggedPbr.model, animations: animLib.files })
      bp.writeJson("写出清单 (PBR)", { document: viewerPbr.summary, path: "output/character-rig-manifest.json" })
    }
  } else {
    const basicJob = bp.node("comfy.workflow", "Comfy Cloud 贴图建模", {
      backend: "cloud",
      workflow: {
        "1": { class_type: "LoadImage", inputs: { image: "views/front.png" } },
        "2": { class_type: "LoadImage", inputs: { image: "views/back.png" } },
        "3": { class_type: "LoadImage", inputs: { image: "views/left.png" } },
        "4": { class_type: "LoadImage", inputs: { image: "views/right.png" } },
        "48": { class_type: "SaveGLB", inputs: { mesh: ["1", 0], base_color: ["1", 0] } },
      },
      bindings: {
        frontImage: { nodeId: "1", input: "image" },
        backImage: { nodeId: "2", input: "image" },
        leftImage: { nodeId: "3", input: "image" },
        rightImage: { nodeId: "4", input: "image" },
      },
      custom: [
        { id: "frontImage", label: "前视图", type: "Image", required: true, multiple: false },
        { id: "backImage", label: "后视图", type: "Image", required: true, multiple: false },
        { id: "leftImage", label: "左视图", type: "Image", required: true, multiple: false },
        { id: "rightImage", label: "右视图", type: "Image", required: true, multiple: false },
      ],
      frontImage: frontView.image,
      backImage: backView.image,
      leftImage: leftView.image,
      rightImage: rightView.image,
    })
    const review = bp.pause("人工核查", { data: basicJob.file, note: "确认建模贴图后继续 Mixamo 绑骨" })
    if (review.approved) {
      const rigged = bp.node("model3d.autorig", "本地 Mixamo 自动绑骨", { model: basicJob.file, outputName: "character_mixamo_rigged.glb" })
      const viewer = bp.node("model3d.preview", "3D 动作预览", { model: rigged.model, animations: animLib.files })
      bp.writeJson("写出清单", { document: viewer.summary, path: "output/character-rig-manifest.json" })
    }
  }
})`
    const mainDoc = compileBlueprintScript(mainSrc, registry)
    // Decompile -> recompile round-trip must hoist shared pure nodes (frontView..rightView) above if/else
    const roundTrippedSrc = decompileBlueprintToScript(mainDoc, registry)
    const roundTrippedDoc = compileBlueprintScript(roundTrippedSrc, registry)
    assert.equal(roundTrippedDoc.nodes.length, mainDoc.nodes.length)
    assert.equal(roundTrippedDoc.edges.length, mainDoc.edges.length)
    // Point image nodes to temp workspace views even if the user edited the example file with local Downloads images
    const viewFiles = ["views/front.png", "views/back.png", "views/left.png", "views/right.png"]
    let viewIdx = 0
    for (const node of mainDoc.nodes) {
      if (node.typeId === "file.image") {
        node.config.filename = viewFiles[viewIdx % viewFiles.length]
        viewIdx++
      }
    }
    assert.deepEqual(diagnoseDocument(mainDoc, registry), [])
    assert.ok(compileDocument(mainDoc, registry).doc.plugins.length === 2)

    const previews = []
    let pauseSeen = false
    const services = createServices({
      root: tmpDir,
      settings: {
        pluginConfigs: {
          "comfy-workflow": { cloudApiKey: "test-comfy-cloud-key" },
        },
      },
    })
    await runBlueprint(mainDoc, {
      registry,
      services,
      waitForResume: async (payload) => {
        pauseSeen = true
        assert.match(payload.note, /Mixamo/)
        return { approved: true, value: payload.value, comment: "建模贴图合格，继续绑骨" }
      },
      onEvent(event) {
        if (event.type === "node" && event.state?.phase === "completed" && event.state?.outputPreview?.kind === "model-3d") {
          previews.push({ nodeId: event.nodeId, preview: event.state.outputPreview })
        }
      },
    })

    assert.equal(pauseSeen, true, "Human review gate should pause between 3D gen and rigging")
    assert.equal(jobSeq, 1, "Default (enablePbr=false) should submit 1 non-PBR Comfy Cloud job")
    assert.equal(submittedPrompts[0]["46"], undefined, "Default non-PBR run must omit BakeNormalMapFromMesh")
    assert.equal(submittedPrompts[0]["47"], undefined, "Default non-PBR run must omit BakeAmbientOcclusion")
    assert.deepEqual(Object.keys(submittedPrompts[0]["48"].inputs).sort(), ["base_color", "mesh"])
    // 4 PNG views uploaded to Comfy Cloud; auto-rigging runs locally via model3d.autorig (zero unsupported cloud nodes)
    assert.equal(uploadedAssets.length, 4)
    assert.deepEqual(uploadedAssets.map((a) => a.contentType), ["image/png", "image/png", "image/png", "image/png"])

    // Comfy 3D gen + local model3d.autorig + final model3d.preview all emit model-3d previews
    assert.ok(previews.length >= 3)
    const finalPreview = previews[previews.length - 1].preview
    assert.equal(finalPreview.kind, "model-3d")
    assert.match(finalPreview.modelPath, /character_mixamo_rigged.*\.glb$/)
    assert.deepEqual(finalPreview.animations.map((a) => a.name), ["Idle", "Walk", "Wave"])

    const manifest = JSON.parse(await fs.readFile(path.join(tmpDir, "output/character-rig-manifest.json"), "utf8"))
    assert.equal(manifest.animationCount, 3)
    assert.deepEqual(manifest.animations, ["Idle", "Walk", "Wave"])

    // Toggle "开启 PBR 贴图" boolean switch to true and verify full PBR workflow executes end-to-end
    const pbrToggle = mainDoc.nodes.find((n) => n.typeId === "data.boolean")
    assert.ok(pbrToggle, "Expected manual PBR toggle boolean node")
    assert.equal(pbrToggle.config.value, false, "PBR should default to OFF")
    pbrToggle.config.value = true
    await runBlueprint(mainDoc, {
      registry,
      services,
      waitForResume: async (payload) => ({ approved: true, value: payload.value, comment: "PBR 核查通过" }),
    })
    assert.equal(jobSeq, 2, "Enabling PBR toggle should submit the full PBR Comfy Cloud job")
    assert.equal(submittedPrompts[1]["46"]?.class_type, "BakeNormalMapFromMesh")
    assert.equal(submittedPrompts[1]["47"]?.class_type, "BakeAmbientOcclusion")
    assert.deepEqual(
      Object.keys(submittedPrompts[1]["48"].inputs).sort(),
      ["base_color", "mesh", "metallic", "normal_map", "occlusion", "roughness"],
    )
  } finally {
    globalThis.fetch = originalFetch
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("centered-origin A-Pose chibi retargeting stays grounded without floating and compensates arm bind pose", async () => {
  const THREE = await import("three")
  const { bindExternalClip } = await import("../renderer/src/model3d-retarget.js")

  // Target: centered-origin chibi A-Pose rig (feet at y = -0.48, hips at y = -0.08, arms sloped -65 deg)
  const targetRoot = new THREE.Group()
  const tHips = new THREE.Bone(); tHips.name = "mixamorig:Hips"; tHips.position.set(0, -0.08, 0)
  const tSpine = new THREE.Bone(); tSpine.name = "mixamorig:Spine"; tSpine.position.set(0, 0.14, 0)
  const tLArm = new THREE.Bone(); tLArm.name = "mixamorig:LeftArm"; tLArm.position.set(0.10, 0.10, 0)
  const tLFore = new THREE.Bone(); tLFore.name = "mixamorig:LeftForeArm"; tLFore.position.set(0.04, -0.10, 0)
  const tLHand = new THREE.Bone(); tLHand.name = "mixamorig:LeftHand"; tLHand.position.set(0.03, -0.09, 0)
  const tLFoot = new THREE.Bone(); tLFoot.name = "mixamorig:LeftFoot"; tLFoot.position.set(0.09, -0.40, 0)
  tHips.add(tSpine, tLFoot)
  tSpine.add(tLArm)
  tLArm.add(tLFore)
  tLFore.add(tLHand)
  targetRoot.add(tHips)
  targetRoot.updateMatrixWorld(true)

  // Source: foot-origin T-Pose Walk clip (feet at y = 0, hips at y = 0.95, arms horizontal +X)
  const sourceRoot = new THREE.Group()
  const sHips = new THREE.Bone(); sHips.name = "mixamorig:Hips"; sHips.position.set(0, 0.95, 0)
  const sSpine = new THREE.Bone(); sSpine.name = "mixamorig:Spine"; sSpine.position.set(0, 0.25, 0)
  const sLArm = new THREE.Bone(); sLArm.name = "mixamorig:LeftArm"; sLArm.position.set(0.20, 0.20, 0)
  const sLFore = new THREE.Bone(); sLFore.name = "mixamorig:LeftForeArm"; sLFore.position.set(0.28, 0, 0)
  const sLHand = new THREE.Bone(); sLHand.name = "mixamorig:LeftHand"; sLHand.position.set(0.24, 0, 0)
  const sLFoot = new THREE.Bone(); sLFoot.name = "mixamorig:LeftFoot"; sLFoot.position.set(0.11, -0.95, 0)
  sHips.add(sSpine, sLFoot)
  sSpine.add(sLArm)
  sLArm.add(sLFore)
  sLFore.add(sLHand)
  sourceRoot.add(sHips)
  sourceRoot.updateMatrixWorld(true)

  // Walk clip drops T-Pose LeftArm -68 deg around Z and bobs Hips +/- 0.03 around y=0.95
  const dropQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), (-68 * Math.PI) / 180)
  const sourceClip = new THREE.AnimationClip("Walk", 1.0, [
    new THREE.VectorKeyframeTrack("mixamorig:Hips.position", [0, 0.5, 1], [0, 0.98, 0, 0, 0.92, 0, 0, 0.98, 0]),
    new THREE.QuaternionKeyframeTrack("mixamorig:LeftArm.quaternion", [0, 1], [
      dropQ.x, dropQ.y, dropQ.z, dropQ.w,
      dropQ.x, dropQ.y, dropQ.z, dropQ.w,
    ]),
  ])

  const bound = bindExternalClip(targetRoot, sourceRoot, sourceClip, { mode: "direct", name: "Walk" })
  const hipsPosTrack = bound.clip.tracks.find((t) => t.name === "mixamorig:Hips.position")
  assert.ok(hipsPosTrack, "Expected bound Hips.position track")
  // Hips must oscillate right around targetRestY = -0.08 (NOT float to +0.40!)
  assert.ok(Math.abs(hipsPosTrack.values[1] - (-0.08)) < 0.03, "Hips Y floated: " + hipsPosTrack.values[1])
  assert.ok(hipsPosTrack.values[1] > hipsPosTrack.values[4], "Expected walk bob variation")

  // A-Pose compensation: target LeftArm already hangs at ~-68 deg, so applying -68 deg T-Pose drop yields near-identity rotation
  const armQuatTrack = bound.clip.tracks.find((t) => t.name === "mixamorig:LeftArm.quaternion")
  assert.ok(armQuatTrack, "Expected bound LeftArm.quaternion track")
  const outQ = new THREE.Quaternion(armQuatTrack.values[0], armQuatTrack.values[1], armQuatTrack.values[2], armQuatTrack.values[3])
  const residDeg = (2 * Math.acos(Math.min(1, Math.abs(outQ.w))) * 180) / Math.PI
  assert.ok(residDeg < 10, "Expected A-Pose bind compensation to cancel redundant -68 deg drop, got " + residDeg.toFixed(1) + " deg")

  // Verify +X-facing Tripo-style rig bends knees forward/backward along +X/-X (NOT sideways along Z!)
  const tripoRoot = new THREE.Group()
  const tripoArmRoot = new THREE.Bone(); tripoArmRoot.name = "Root"
  tripoArmRoot.quaternion.set(-0.5, 0.5, 0.5, 0.5)
  const trHips = new THREE.Bone(); trHips.name = "mixamorig:Hips"; trHips.position.set(0, 0, 0.44)
  trHips.quaternion.set(0.493, -0.493, -0.452, 0.556)
  const trLUp = new THREE.Bone(); trLUp.name = "mixamorig:LeftUpLeg"; trLUp.position.set(0.004, -0.003, -0.053)
  trLUp.quaternion.set(0.656, -0.144, 0.739, 0.045)
  const trLLeg = new THREE.Bone(); trLLeg.name = "mixamorig:LeftLeg"; trLLeg.position.set(0, 0.19, 0)
  const trLFoot = new THREE.Bone(); trLFoot.name = "mixamorig:LeftFoot"; trLFoot.position.set(0, 0.22, 0)
  const trRUp = new THREE.Bone(); trRUp.name = "mixamorig:RightUpLeg"; trRUp.position.set(-0.004, 0.002, 0.053)
  trRUp.quaternion.set(0.669, -0.063, 0.730, 0.125)
  const trRLeg = new THREE.Bone(); trRLeg.name = "mixamorig:RightLeg"; trRLeg.position.set(0, 0.19, 0)
  const trRFoot = new THREE.Bone(); trRFoot.name = "mixamorig:RightFoot"; trRFoot.position.set(0, 0.22, 0)
  trLUp.add(trLLeg); trLLeg.add(trLFoot)
  trRUp.add(trRLeg); trRLeg.add(trRFoot)
  trHips.add(trLUp, trRUp)
  tripoArmRoot.add(trHips)
  tripoRoot.add(tripoArmRoot)
  tripoRoot.updateMatrixWorld(true)

  // +Z-facing Walk knee bend (+60 deg around world X bends lower leg backward toward -Z)
  const sWalkRoot = new THREE.Group()
  const swHips = new THREE.Bone(); swHips.name = "mixamorig:Hips"; swHips.position.set(0, 0.95, 0)
  const swLUp = new THREE.Bone(); swLUp.name = "mixamorig:LeftUpLeg"; swLUp.position.set(0.11, -0.05, 0)
  const swLLeg = new THREE.Bone(); swLLeg.name = "mixamorig:LeftLeg"; swLLeg.position.set(0, -0.44, 0)
  const swLFoot = new THREE.Bone(); swLFoot.name = "mixamorig:LeftFoot"; swLFoot.position.set(0, -0.42, 0)
  const swRUp = new THREE.Bone(); swRUp.name = "mixamorig:RightUpLeg"; swRUp.position.set(-0.11, -0.05, 0)
  swLUp.add(swLLeg); swLLeg.add(swLFoot); swHips.add(swLUp, swRUp); sWalkRoot.add(swHips)
  sWalkRoot.updateMatrixWorld(true)

  const kneeBendQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), (60 * Math.PI) / 180)
  const kneeClip = new THREE.AnimationClip("KneeBend", 1.0, [
    new THREE.QuaternionKeyframeTrack("mixamorig:LeftLeg.quaternion", [0, 1], [
      kneeBendQ.x, kneeBendQ.y, kneeBendQ.z, kneeBendQ.w,
      kneeBendQ.x, kneeBendQ.y, kneeBendQ.z, kneeBendQ.w,
    ]),
  ])
  const boundTripo = bindExternalClip(tripoRoot, sWalkRoot, kneeClip, { mode: "auto", name: "KneeBend" })
  const tripoKneeTrack = boundTripo.clip.tracks.find((t) => t.name === "mixamorig:LeftLeg.quaternion")
  assert.ok(tripoKneeTrack, "Expected bound Tripo LeftLeg.quaternion track")
  const restFoot = new THREE.Vector3(); trLFoot.getWorldPosition(restFoot)
  trLLeg.quaternion.set(tripoKneeTrack.values[0], tripoKneeTrack.values[1], tripoKneeTrack.values[2], tripoKneeTrack.values[3])
  tripoRoot.updateMatrixWorld(true)
  const bentFoot = new THREE.Vector3(); trLFoot.getWorldPosition(bentFoot)
  // On +X-facing Tripo character, bending knee must move foot BACKWARD along -X (NOT sideways along Z!)
  const dxFoot = bentFoot.x - restFoot.x
  const dzFoot = Math.abs(bentFoot.z - restFoot.z)
  assert.ok(dxFoot < -0.10, "Expected Tripo knee bend to swing foot backward along -X, got dx=" + dxFoot.toFixed(3))
  assert.ok(dzFoot < Math.abs(dxFoot) * 0.35, "Tripo knee bent sideways along Z: dx=" + dxFoot.toFixed(3) + " dz=" + dzFoot.toFixed(3))

  // Verify both reference workflows exist: albedo-only (no PBR) and full PBR
  const albedoJson = JSON.parse(await fs.readFile(path.join(bpDir, "workflows/01-pixal3d-4view-albedo-api.json"), "utf8"))
  assert.equal(albedoJson["46"], undefined)
  assert.equal(albedoJson["47"], undefined)
  assert.deepEqual(Object.keys(albedoJson["48"].inputs).sort(), ["base_color", "mesh"])

  const pbrJson = JSON.parse(await fs.readFile(path.join(bpDir, "workflows/01-pixal3d-4view-pbr-api.json"), "utf8"))
  assert.equal(pbrJson["46"]?.class_type, "BakeNormalMapFromMesh")
  assert.equal(pbrJson["47"]?.class_type, "BakeAmbientOcclusion")
  assert.deepEqual(
    Object.keys(pbrJson["48"].inputs).sort(),
    ["base_color", "mesh", "metallic", "normal_map", "occlusion", "roughness"],
  )
})

test("Tripo 4-view modeling + Tripo Mixamo rigging blueprint executes end-to-end with live PBR binding", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-4view-tripo-"))
  const originalFetch = globalThis.fetch
  try {
    await fs.mkdir(path.join(tmpDir, "views"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "mixamo-animations"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "output"), { recursive: true })
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    for (const side of ["front", "back", "left", "right"]) {
      await fs.writeFile(path.join(tmpDir, "views", side + ".png"), pngBytes)
    }
    const sampleGlb = fsSync.readFileSync(path.join(bpDir, "demo-assets/hero-mixamo-rigged.glb"))
    for (const anim of ["Idle.glb", "Walk.glb", "Wave.glb"]) {
      await fs.copyFile(
        path.join(bpDir, "demo-assets/animations", anim),
        path.join(tmpDir, "mixamo-animations", anim),
      )
    }

    const origin = "https://cloud.comfy.org"
    const submittedWorkflows = []
    let jobSeq = 0
    globalThis.fetch = async (url, init = {}) => {
      if (url === origin + "/api/v2/assets" && init.method === "POST") {
        return Response.json({ id: "asset-" + Math.random(), hash: "blake3:h" }, { status: 201 })
      }
      if (url === origin + "/api/v2/jobs" && init.method === "POST") {
        jobSeq += 1
        const body = JSON.parse(String(init.body || "{}"))
        submittedWorkflows.push(body.workflow)
        return Response.json({ id: "tripo-job-" + jobSeq, status: "queued", urls: { self: "/api/v2/jobs/tripo-job-" + jobSeq } }, { status: 201 })
      }
      if (url.startsWith(origin + "/api/v2/jobs/tripo-job-")) {
        return Response.json({
          id: "tripo-job-" + jobSeq,
          status: "succeeded",
          outputs: [{ type: "3d", name: "tripo_character_mixamo_rigged_00001_.glb", url: origin + "/api/v2/assets/tripo-rigged/content" }],
        })
      }
      if (url === origin + "/api/v2/assets/tripo-rigged/content") {
        return new Response(sampleGlb)
      }
      throw new Error("Unexpected Tripo Comfy Cloud request: " + url)
    }

    const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
    const registry = createRegistry(loaded.plugins, { isolateExternal: true })
    const tripoSrc = await fs.readFile(tripoBpFile, "utf8")
    const tripoDoc = compileBlueprintScript(tripoSrc, registry)
    assert.deepEqual(diagnoseDocument(tripoDoc, registry), [])

    const services = createServices({
      root: tmpDir,
      settings: { pluginConfigs: { "comfy-workflow": { cloudApiKey: "test-comfy-cloud-key" } } },
    })

    // Default run: pbr = false
    const previews = []
    await runBlueprint(tripoDoc, {
      registry,
      services,
      waitForResume: async (payload) => ({ approved: true, value: payload.value, comment: "Tripo 绑骨合格" }),
      onEvent(event) {
        if (event.type === "node" && event.state?.phase === "completed" && event.state?.outputPreview?.kind === "model-3d") {
          previews.push(event.state.outputPreview)
        }
      },
    })

    assert.equal(jobSeq, 1)
    assert.equal(submittedWorkflows[0]["10"].class_type, "TripoMultiviewToModelNode")
    assert.equal(submittedWorkflows[0]["10"].inputs.pbr, false)
    assert.equal(submittedWorkflows[0]["20"].class_type, "TripoRigNode")
    assert.deepEqual(submittedWorkflows[0]["20"].inputs.original_model_task_id, ["10", 1])
    assert.equal(submittedWorkflows[0]["20"].inputs.spec, "mixamo")
    assert.equal(submittedWorkflows[0]["20"].inputs.out_format, "glb")
    assert.equal(submittedWorkflows[0]["30"].class_type, "SaveGLB")
    assert.deepEqual(submittedWorkflows[0]["30"].inputs.mesh, ["20", 2])
    assert.ok(previews.length >= 2)
    assert.deepEqual(previews[previews.length - 1].animations.map((a) => a.name), ["Idle", "Walk", "Wave"])

    const manifest = JSON.parse(await fs.readFile(path.join(tmpDir, "output/tripo-character-rig-manifest.json"), "utf8"))
    assert.equal(manifest.animationCount, 3)

    // Flip manual PBR toggle to true and verify live binding into TripoMultiviewToModelNode.pbr
    const pbrSwitch = tripoDoc.nodes.find((n) => n.typeId === "data.boolean")
    assert.ok(pbrSwitch)
    pbrSwitch.config.value = true
    await runBlueprint(tripoDoc, {
      registry,
      services,
      waitForResume: async (payload) => ({ approved: true, value: payload.value, comment: "PBR OK" }),
    })
    assert.equal(jobSeq, 2)
    assert.equal(submittedWorkflows[1]["10"].inputs.pbr, true)
  } finally {
    globalThis.fetch = originalFetch
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("spine-format builds spec-compliant Spine 4.1 JSON/Atlas with custom animation names and time/progress/frame events", () => {
  const {
    normalizeAnimationPlan,
    buildSpine41Atlas,
    buildSpine41Json,
  } = require("../examples/plugins/spine-viewer/spine-format.cjs")
  const { sanitizeOutputPreview } = require("../sdk/plugin.cjs")

  const available = [
    { name: "Idle", path: "mixamo-animations/Idle.glb", base: "Idle.glb", stem: "Idle" },
    { name: "Walk", path: "mixamo-animations/Walk.glb", base: "Walk.glb", stem: "Walk" },
    { name: "Wave", path: "mixamo-animations/Wave.glb", base: "Wave.glb", stem: "Wave" },
  ]
  const plan = normalizeAnimationPlan(available, {
    events: {
      footstep: { string: "step" },
      combo_hit: { int: 1, float: 0.5, string: "hit" },
    },
    animations: [
      { source: "Idle", spineName: "standby", fps: 10, events: [] },
      {
        source: "Walk",
        spineName: "combat/run",
        fps: 16,
        events: [
          { name: "footstep", progress: 0.25, string: "left" },
          { name: "footstep", frame: 12, string: "right" },
          { name: "custom_sfx", time: 0.9, float: 0.75 },
        ],
      },
      // Duplicate custom name gets cleanly disambiguated
      { source: "Wave", spineName: "standby", fps: 12, events: [{ name: "combo_hit", progress: 0.5, int: 42 }] },
    ],
  })

  assert.equal(plan.warnings.length, 0)
  assert.deepEqual(plan.planned.map((p) => p.spineName), ["standby", "combat/run", "standby_2"])
  assert.equal(plan.planned[1].path, "mixamo-animations/Walk.glb")

  const captureResult = {
    atlasWidth: 1024,
    atlasHeight: 512,
    frameWidth: 384,
    frameHeight: 384,
    anchorX: 192,
    anchorY: 24,
    clips: [
      {
        id: plan.planned[0].id,
        name: "standby",
        fps: 10,
        duration: 0.2,
        frames: [
          { name: "standby_0_000", time: 0, x: 4, y: 4, w: 140, h: 280, offsetX: 122, offsetY: 24, origW: 384, origH: 384 },
          { name: "standby_0_001", time: 0.1, x: 148, y: 4, w: 140, h: 278, offsetX: 122, offsetY: 24, origW: 384, origH: 384 },
        ],
      },
      {
        id: plan.planned[1].id,
        name: "combat/run",
        fps: 16,
        duration: 1.0,
        frames: Array.from({ length: 16 }, (_, i) => ({
          name: "combat_run_1_" + String(i).padStart(3, "0"),
          time: i / 16,
          x: 4 + (i % 6) * 150,
          y: 290,
          w: 144,
          h: 210,
          offsetX: 120,
          offsetY: 24,
          origW: 384,
          origH: 384,
        })),
      },
      {
        id: plan.planned[2].id,
        name: "standby_2",
        fps: 12,
        duration: 0.5,
        frames: [
          { name: "standby_2_000", time: 0, x: 4, y: 4, w: 140, h: 280, offsetX: 122, offsetY: 24, origW: 384, origH: 384 },
        ],
      },
    ],
  }

  const atlasText = buildSpine41Atlas("output/spine/hero.png", captureResult)
  assert.match(atlasText, /^hero\.png\nsize: 1024,512\nfilter: Linear,Linear\npma: false\n/)
  assert.match(atlasText, /standby_0_000\n  bounds: 4,4,140,280\n  offsets: 122,24,384,384\n/)

  const built = buildSpine41Json({
    skeletonName: "hero",
    spineVersion: "4.1.24",
    captureResult,
    plannedAnimations: plan.planned,
    globalEvents: plan.globalEvents,
  })
  assert.equal(built.spineDoc.skeleton.spine, "4.1.24")
  assert.equal(built.spineDoc.skeleton.x, -192)
  assert.equal(built.spineDoc.skeleton.y, -24)
  // Foot-ground anchor alignment: y = frameHeight/2 - anchorY = 192 - 24 = 168
  assert.equal(built.spineDoc.skins[0].attachments.character.standby_0_000.x, 0)
  assert.equal(built.spineDoc.skins[0].attachments.character.standby_0_000.y, 168)
  // Undeclared animation event "custom_sfx" is auto-registered in top-level events map
  assert.ok(Object.prototype.hasOwnProperty.call(built.spineDoc.events, "custom_sfx"))
  assert.deepEqual(built.spineDoc.animations["combat/run"].events, [
    { time: 0.25, name: "footstep", string: "left" },
    { time: 0.75, name: "footstep", string: "right" },
    { time: 0.9, name: "custom_sfx", float: 0.75 },
  ])
  // Final frame is held until full duration so Spine loop timing is exact
  const standbyKeys = built.spineDoc.animations.standby.slots.character.attachment
  assert.equal(standbyKeys[standbyKeys.length - 1].time, 0.2)
  assert.equal(standbyKeys[standbyKeys.length - 1].name, "standby_0_001")

  // SDK sprite-anim preview sanitization preserves animation frames & events and rejects missing atlasPath
  const sanitized = sanitizeOutputPreview({
    kind: "sprite-anim",
    title: "hero",
    atlasPath: "output/spine/hero.png",
    atlasWidth: 1024,
    atlasHeight: 512,
    frameWidth: 384,
    frameHeight: 384,
    anchorX: 192,
    anchorY: 24,
    animations: built.previewAnimations,
    defaultAnimation: "combat/run",
    height: 999,
  })
  assert.equal(sanitized.kind, "sprite-anim")
  assert.equal(sanitized.height, 640)
  assert.equal(sanitized.animations.length, 3)
  assert.equal(sanitized.animations[1].events.length, 3)
  assert.equal(sanitizeOutputPreview({ kind: "sprite-anim", animations: [] }), null)
})

test("render-3d-to-spine.bp.js compiles, degrades cleanly without external plugin, and exports Spine 4.1 files end-to-end", async () => {
  const spineBpFile = path.join(bpDir, "render-3d-to-spine.bp.js")
  const spineBpSrc = await fs.readFile(spineBpFile, "utf8")

  // 1. Degraded mode without external plugins preserves config and reports missing-plugin cleanly
  const baseRegistry = createRegistry()
  const degraded = compileBlueprintScript(spineBpSrc, baseRegistry, { allowMissingPlugins: true })
  const missingIssues = diagnoseDocument(degraded, baseRegistry)
  assert.ok(missingIssues.some((i) => i.code === "missing-plugin" && i.plugin?.id === "spine-viewer"))

  // 2. With external plugins loaded, strict compile + diagnose passes with 0 issues
  const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
  const registry = createRegistry(loaded.plugins, { isolateExternal: true })
  const spineDoc = compileBlueprintScript(spineBpSrc, registry)
  assert.deepEqual(diagnoseDocument(spineDoc, registry), [])

  // 3. End-to-end run with mocked offscreen 3D frame renderer verifies written .json/.atlas/.png + sprite-anim preview
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-3d-to-spine-"))
  try {
    await fs.mkdir(path.join(tmpDir, "output"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "mixamo-animations"), { recursive: true })
    await fs.copyFile(
      path.join(bpDir, "demo-assets/hero-mixamo-rigged.glb"),
      path.join(tmpDir, "output/tripo_character_mixamo_rigged.glb"),
    )
    for (const anim of ["Idle.glb", "Walk.glb", "Wave.glb", "Jump.glb"]) {
      await fs.copyFile(
        path.join(bpDir, "mixamo-animations", anim),
        path.join(tmpDir, "mixamo-animations", anim),
      )
    }

    const fakePng1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1])
    const fakePng2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 2])
    // Add an extra unconfigured animation to verify includeUnmapped=true automatically renders all clips in directory
    await fs.copyFile(
      path.join(bpDir, "mixamo-animations/Idle.glb"),
      path.join(tmpDir, "mixamo-animations/Extra_Combo.glb"),
    )
    const renderRequests = []
    const services = createServices({
      root: tmpDir,
      renderModel3d: async (payload) => {
        renderRequests.push(payload)
        assert.ok(payload.model?.bytes instanceof Uint8Array && payload.model.bytes.length > 100)
        assert.equal(payload.clips.length, 5)
        return {
          atlasPngBytes: fakePng1,
          atlasWidth: 1024,
          atlasHeight: 512,
          pages: [
            { index: 0, width: 1024, height: 512, pngBytes: fakePng1 },
            { index: 1, width: 1024, height: 512, pngBytes: fakePng2 },
          ],
          frameWidth: payload.width,
          frameHeight: payload.height,
          anchorX: payload.width / 2,
          anchorY: 28,
          clips: payload.clips.map((c, idx) => ({
            id: c.id,
            name: c.name,
            fps: c.fps,
            duration: 1.0,
            frames: [
              { name: c.id + "_000", time: 0, page: idx >= 3 ? 1 : 0, x: 4 + (idx % 3) * 120, y: 4, w: 110, h: 220, offsetX: 130, offsetY: 28, origW: payload.width, origH: payload.height },
              { name: c.id + "_001", time: 0.5, page: idx >= 3 ? 1 : 0, x: 4 + (idx % 3) * 120, y: 230, w: 112, h: 218, offsetX: 129, offsetY: 32, origW: payload.width, origH: payload.height },
            ],
          })),
        }
      },
    })

    const spritePreviews = []
    const skeleton2dPreviews = []
    await runBlueprint(spineDoc, {
      registry,
      services,
      waitForResume: async (payload) => ({ approved: true, value: payload.value, comment: "Spine 导出验证通过" }),
      onEvent(event) {
        if (event.type === "node" && event.state?.phase === "completed") {
          if (event.state?.outputPreview?.kind === "sprite-anim") spritePreviews.push(event.state.outputPreview)
          if (event.state?.outputPreview?.kind === "skeleton-2d") skeleton2dPreviews.push(event.state.outputPreview)
        }
      },
    })

    assert.equal(renderRequests.length, 1)
    assert.equal(renderRequests[0].yawDeg, 90)
    assert.equal(renderRequests[0].unlit, true)
    assert.deepEqual(renderRequests[0].clips.map((c) => c.fps), [16, 16, 16, 16, 16])
    // spine.export-from-3d emits sprite-anim; downstream spine.preview emits interactive skeleton-2d
    assert.equal(spritePreviews.length, 1)
    assert.deepEqual(spritePreviews[0].animations.map((a) => a.name), ["idle", "run", "skill_greet", "jump", "extra_combo"])
    assert.equal(skeleton2dPreviews.length, 1)
    assert.equal(skeleton2dPreviews[0].atlasPaths.length, 2)
    assert.match(skeleton2dPreviews[0].skeletonPath, /tripo_hero\.json$/)
    assert.match(skeleton2dPreviews[0].atlasTextPath, /tripo_hero\.atlas$/)
    assert.equal(skeleton2dPreviews[0].defaultAnimation, "run")

    // Standalone spine.preview auto-matches sibling .atlas and multi-page .png files when given only skeletonPath
    const standaloneDoc = compileBlueprintScript(`export default workflow("单独预览 Spine", (bp) => {
      bp.node("spine.preview", "独立 Spine 展示", {
        skeletonPath: "output/spine/tripo_hero.json",
        defaultAnimation: "skill_greet",
      })
    })`, registry)
    assert.deepEqual(diagnoseDocument(standaloneDoc, registry), [])
    const standalonePreviews = []
    await runBlueprint(standaloneDoc, {
      registry,
      services,
      onEvent(event) {
        if (event.type === "node" && event.state?.phase === "completed" && event.state?.outputPreview?.kind === "skeleton-2d") {
          standalonePreviews.push(event.state.outputPreview)
        }
      },
    })
    assert.equal(standalonePreviews.length, 1)
    assert.equal(standalonePreviews[0].atlasPaths.length, 2)
    assert.match(standalonePreviews[0].atlasPaths[0], /tripo_hero\.png$/)
    assert.match(standalonePreviews[0].atlasPaths[1], /tripo_hero_2\.png$/)
    assert.equal(standalonePreviews[0].defaultAnimation, "skill_greet")

    const outJson = JSON.parse(await fs.readFile(path.join(tmpDir, "output/spine/tripo_hero.json"), "utf8"))
    const outAtlas = await fs.readFile(path.join(tmpDir, "output/spine/tripo_hero.atlas"), "utf8")
    const outPng1 = await fs.readFile(path.join(tmpDir, "output/spine/tripo_hero.png"))
    const outPng2 = await fs.readFile(path.join(tmpDir, "output/spine/tripo_hero_2.png"))
    const outManifest = JSON.parse(await fs.readFile(path.join(tmpDir, "output/spine/export-manifest.json"), "utf8"))

    assert.equal(outJson.skeleton.spine, "4.1.24")
    assert.equal(outJson.skeleton.fps, 16)
    assert.deepEqual(Object.keys(outJson.animations), ["idle", "run", "skill_greet", "jump", "extra_combo"])
    assert.deepEqual(Object.keys(outJson.events).sort(), ["attack_hit", "footstep", "jump_land", "jump_takeoff"])
    assert.equal(outJson.animations.run.events.length, 2)
    assert.equal(outJson.animations.skill_greet.events[0].int, 100)
    assert.equal(outJson.animations.skill_greet.events[0].string, "wave_vfx")
    assert.match(outAtlas, /^tripo_hero\.png\nsize: 1024,512\n/)
    assert.match(outAtlas, /\n\ntripo_hero_2\.png\nsize: 1024,512\n/)
    assert.deepEqual(new Uint8Array(outPng1), fakePng1)
    assert.deepEqual(new Uint8Array(outPng2), fakePng2)
    assert.equal(outManifest.pageCount, 2)
    assert.deepEqual(outManifest.animations, ["idle", "run", "skill_greet", "jump", "extra_combo"])
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

function buildSampleBinarySkel(version = "4.1.24") {
  const is4x = version.startsWith("4.")
  const is41 = version.startsWith("4.1")
  const chunks = []
  const u8 = (v) => chunks.push(Uint8Array.of(v & 0xff))
  const i32 = (v) => { const b = Buffer.alloc(4); b.writeInt32BE(v, 0); chunks.push(b) }
  const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatBE(v, 0); chunks.push(b) }
  const varint = (v, optPos = true) => {
    let n = optPos ? (v >>> 0) : (((v << 1) ^ (v >> 31)) >>> 0)
    while (true) {
      if ((n & ~0x7f) === 0) { u8(n); break }
      u8((n & 0x7f) | 0x80)
      n >>>= 7
    }
  }
  const str = (s) => {
    if (s === null || s === undefined) { varint(0); return }
    const buf = Buffer.from(String(s), "utf8")
    varint(buf.length + 1)
    if (buf.length) chunks.push(buf)
  }

  // Header
  if (is4x) { i32(0x11223344); i32(0x55667788) } else { str("hash38") }
  str(version)
  f32(-64); f32(0); f32(128); f32(128)
  u8(1) // nonessential
  f32(30); str("./"); str("")

  // String table: 1="body", 2="hit"
  varint(2); str("body"); str("hit")

  // Bones: 2 (root, arm)
  varint(2)
  str("root"); f32(0); f32(0); f32(0); f32(1); f32(1); f32(0); f32(0); f32(0); varint(0); u8(0); i32(-1)
  str("arm"); varint(0); f32(15); f32(0); f32(50); f32(1); f32(1); f32(0); f32(0); f32(40); varint(0); u8(0); i32(-1)

  // Slots: 1
  varint(1)
  str("body_slot"); varint(1); i32(0xffffffff | 0); i32(-1); varint(1); varint(0)

  // Constraints: 1 IK, 0 Transform, 0 Path
  varint(1)
  str("ik0"); varint(0); u8(0); varint(1); varint(1); varint(0)
  f32(0); f32(0); u8(1); u8(0); u8(0); u8(0)
  varint(0); varint(0)

  // Default skin: 1 slot, 1 region attachment ("body")
  varint(1); varint(0); varint(1); varint(1) // slot 0, 1 att, key=ref(1)="body"
  varint(0) // att name = null -> key
  u8(0) // Region
  varint(1) // path = ref(1)="body"
  f32(0); f32(0); f32(0); f32(1); f32(1); f32(64); f32(64)
  i32(0xffffffff | 0)
  if (is41) u8(0) // no sequence
  varint(0) // 0 named skins

  // Events: 1 ("hit")
  varint(1)
  varint(2); varint(7, false); f32(0.5); str("slash"); str("")

  // Animations: 1 ("attack")
  varint(1)
  str("attack")
  if (is4x) varint(4) // numTimelines
  varint(0) // 0 slot timelines
  // 1 bone timeline: bone 1, rotate 0deg -> 45deg at 0.5s
  varint(1); varint(1); varint(1)
  u8(0) // BONE_ROTATE
  varint(2) // 2 frames
  if (is4x) {
    varint(0) // bezierCount
    f32(0); f32(0)
    f32(0.5); f32(45); u8(0) // linear
  } else {
    f32(0); f32(0); u8(0)
    f32(0.5); f32(45)
  }
  // 1 IK timeline with 2 frames (official Spine 4.x order: bend/compress/stretch AFTER curve of previous frame!)
  varint(1); varint(0); varint(2)
  if (is4x) {
    varint(0) // bezierCount
    f32(0); f32(0); f32(0); u8(1); u8(0); u8(0)
    f32(0.5); f32(1); f32(0); u8(1) // stepped curve BEFORE frame 1 bend/compress/stretch
    u8(0xff); u8(1); u8(0) // bend=-1, compress=true, stretch=false
  } else {
    f32(0); f32(0); f32(0); u8(1); u8(0); u8(0); u8(1)
    f32(0.5); f32(1); f32(0); u8(0xff); u8(1); u8(0)
  }
  varint(0); varint(0) // transform, path
  // 1 Deform timeline with 2 frames (official Spine 4.x order: time2 + curve BEFORE frame 1 vertex payload!)
  varint(1); varint(0); varint(1); varint(0); varint(1); varint(1)
  if (is41) u8(0) // ATTACHMENT_DEFORM
  varint(2) // 2 frames
  if (is4x) {
    varint(0) // bezierCount
    f32(0); varint(2); varint(0); f32(1); f32(2)
    f32(0.5); u8(1) // stepped curve BEFORE frame 1 end/start/verts
    varint(0)
  } else {
    f32(0); varint(2); varint(0); f32(1); f32(2); u8(1)
    f32(0.5); varint(0)
  }
  varint(0) // drawOrder
  // 1 event keyframe at 0.25s
  varint(1)
  f32(0.25); varint(0); varint(99, false); f32(1.5); u8(1); str("crit")

  return new Uint8Array(Buffer.concat(chunks.map((c) => Buffer.from(c))))
}

test("binary .skel (Spine 3.8 & 4.1) decoder, 2D rigged runtime, spine.preview node, and companion file registration work end-to-end", async () => {
  const { parseSkeletonBinary: parsePluginSkel } = require("../examples/plugins/spine-viewer/spine-binary.cjs")
  const { parseTextureAtlas, parseSkeletonBinary: parseRendererSkel } = await import("../renderer/src/skeleton2d-parser.js")
  const { createSkeleton2dRuntime } = await import("../renderer/src/skeleton2d-runtime.js")
  const { createDocuments } = require("../desktop/documents.cjs")
  const { randomUUID } = require("node:crypto")

  for (const version of ["3.8.99", "4.1.24"]) {
    const skelBytes = buildSampleBinarySkel(version)
    const pluginDecoded = parsePluginSkel(skelBytes)
    assert.equal(pluginDecoded.version, version)
    assert.equal(pluginDecoded.bones.length, 2)
    assert.deepEqual(pluginDecoded.animations.map((a) => a.name), ["attack"])
    assert.equal(pluginDecoded.animations[0].events[0].name, "hit")
    assert.equal(pluginDecoded.animations[0].events[0].int, 99)
    assert.equal(pluginDecoded.animations[0].events[0].string, "crit")
    assert.equal(pluginDecoded.animations[0].ikTimelines.length, 1)
    assert.equal(pluginDecoded.animations[0].ikTimelines[0].frames[1].bendDirection, -1)
    assert.equal(pluginDecoded.animations[0].ikTimelines[0].frames[1].compress, true)
    assert.equal(pluginDecoded.animations[0].deformTimelines.length, 1)
    assert.equal(pluginDecoded.animations[0].deformTimelines[0].frames[0].vertices.length, 2)

    const rendererDecoded = parseRendererSkel(skelBytes)
    assert.equal(rendererDecoded.animations[0].ikTimelines[0].frames[1].bendDirection, -1)
    assert.equal(rendererDecoded.animations[0].deformTimelines[0].frames.length, 2)
    // Pooled slab slice (non-zero byteOffset) and raw ArrayBuffer must decode identically
    const slab = Buffer.alloc(skelBytes.byteLength + 128, 0xff)
    Buffer.from(skelBytes).copy(slab, 73)
    const pooledView = new Uint8Array(slab.buffer, slab.byteOffset + 73, skelBytes.byteLength)
    assert.equal(parsePluginSkel(pooledView).animations.length, 1)
    assert.equal(parseRendererSkel(pooledView).animations.length, 1)
    assert.equal(parseRendererSkel(skelBytes.buffer.slice(0)).animations.length, 1)

    // Truncated stream must fail identically with version + stage + byte offset diagnostics
    const truncated = skelBytes.subarray(0, skelBytes.byteLength - 8)
    assert.throws(() => parsePluginSkel(truncated), new RegExp("\\[v" + version.replace(/\./g, "\\.") + ", stage="))
    assert.throws(() => parseRendererSkel(truncated), new RegExp("\\[v" + version.replace(/\./g, "\\.") + ", stage="))

    const atlas = parseTextureAtlas("hero.png\nsize: 128,128\nfilter: Linear,Linear\npma: true\nbody\n  bounds: 0,0,64,64\n  offsets: 0,0,64,64\n")
    const runtime = createSkeleton2dRuntime(rendererDecoded, atlas)
    const pose0 = runtime.evaluate("attack", 0)
    const poseMid = runtime.evaluate("attack", 0.25)
    assert.equal(pose0.batches.length, 1)
    assert.equal(pose0.batches[0].pma, true)
    assert.equal(pose0.batches[0].indices.length, 6)
    assert.ok(poseMid.bounds && poseMid.bounds.maxY > poseMid.bounds.minY)
    // Verify rotated 90 deg CCW atlas region UV mapping matches official Spine spec:
    // Top-Left (corner 1: uNorm=0, vNorm=0) -> (u=x/pw, v2=(y+w)/ph)
    const rotAtlas = parseTextureAtlas("hero.png\nsize: 256,256\nfilter: Linear,Linear\nbody\n  bounds: 32,64,64,32\n  offsets: 0,0,64,32\n  rotate: 90\n")
    const rotPose = createSkeleton2dRuntime(rendererDecoded, rotAtlas).evaluate("attack", 0)
    const rv = rotPose.batches[0].verts
    // Vertex 1 (Top-Left, index 8..11): u=32/256=0.125, v=(64+64)/256=0.5
    assert.ok(Math.abs(rv[10] - 32 / 256) < 1e-5, "Expected rotate:90 TL u=x/pw, got " + rv[10])
    assert.ok(Math.abs(rv[11] - 128 / 256) < 1e-5, "Expected rotate:90 TL v=(y+w)/ph, got " + rv[11])
  }

  // Verify spine.preview executes on binary .skel + .atlas.txt fallback + companion file registration
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-skel-preview-"))
  try {
    const skelPath = path.join(tmpDir, "H30119.skel")
    const atlasTxtPath = path.join(tmpDir, "H30119.atlas.txt")
    const pngPath = path.join(tmpDir, "H30119.png")
    await fs.writeFile(skelPath, buildSampleBinarySkel("4.1.24"))
    await fs.writeFile(atlasTxtPath, "H30119.png\nsize: 128,128\nfilter: Linear,Linear\npma: false\nbody\n  bounds: 0,0,64,64\n  offsets: 0,0,64,64\n")
    await fs.writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

    // Desktop registerFile auto-registers companion .atlas.txt and H30119.png when selecting ONLY H30119.skel
    const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
    const registry = createRegistry(loaded.plugins, { isolateExternal: true })
    const docs = createDocuments({ file: path.join(tmpDir, "loc.json"), registry })
    const tabId = randomUUID()
    await docs.registerFile(tabId, skelPath)
    const imported = docs.location(tabId).importedFiles || []
    assert.equal(imported.length, 3, "Selecting .skel must register companion .atlas.txt and .png")

    const previewBp = compileBlueprintScript(`export default workflow("二进制 skel 展示", (bp) => {
      bp.node("spine.preview", "展示 H30119", {
        skeletonPath: ${JSON.stringify(skelPath)},
      })
    })`, registry)
    const services = createServices({ root: tmpDir, importedFiles: imported })
    let outPreview = null
    let outSummary = null
    await runBlueprint(previewBp, {
      registry,
      services,
      captureInputs: true,
      onEvent(event) {
        if (event.type === "node" && event.state?.phase === "completed" && event.state?.outputPreview?.kind === "skeleton-2d") {
          outPreview = event.state.outputPreview
          outSummary = event.state.replaySnapshot?.outputValues?.summary
        }
      },
    })
    assert.ok(outPreview, "Expected skeleton-2d preview for binary .skel")
    assert.equal(outPreview.skeletonPath, skelPath)
    assert.match(outPreview.atlasTextPath, /H30119\.atlas\.txt$/)
    assert.match(outPreview.atlasPaths[0], /H30119\.png$/)
    assert.equal(outSummary.format, "skel")
    assert.equal(outSummary.version, "4.1.24")
    assert.deepEqual(outSummary.animations, ["attack"])
    assert.deepEqual(outSummary.events, ["hit"])
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("blender-cloth plugin verifies strictly and executes headless Blender bake end-to-end", async () => {
  const blenderPluginDir = path.join(pluginsRoot, "blender-cloth")
  const report = verifyExternalPlugin(blenderPluginDir)
  assert.equal(report.ok, true, "blender-cloth must pass verify: " + report.errors.join("; "))
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.warnings, [])
  assert.deepEqual(report.nodeIds, ["blender.cloth-sim"])

  const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
  assert.equal(loaded.errors.length, 0)
  const registry = createRegistry(loaded.plugins, { isolateExternal: true })

  const bpSource = `export default workflow("Tripo + 无头 Blender 布料烘焙测试", (bp) => {
  const frontView = bp.readImage("前视图", { filename: "views/front.png" })
  const tripoRigged = bp.node("comfy.workflow", "Comfy Cloud Tripo", {
    backend: "cloud",
    workflow: {
      "1": { class_type: "LoadImage", inputs: { image: "views/front.png" } },
      "20": { class_type: "SaveGLB", inputs: { mesh: ["1", 0] } },
    },
    bindings: { frontImage: { nodeId: "1", input: "image" } },
    custom: [{ id: "frontImage", label: "前视图", type: "Image", required: true, multiple: false }],
    frontImage: frontView.image,
  })
  const targetAnim = bp.fileRef("待模拟动作", { path: "mixamo-animations/Walk.glb" })
  const clothBaked = bp.node("blender.cloth-sim", "Blender 布料烘焙", { model: tripoRigged.file, animation: targetAnim.file, outputPath: "output/tripo_character_cloth_baked.glb" })
  bp.node("model3d.preview", "3D 预览", { model: clothBaked.model, viewerHeight: 360 })
  const review = bp.pause("核查", { data: clothBaked.report, note: "检查布料烘焙结果" })
  if (review.approved) {
    bp.writeJson("保存清单", { document: clothBaked.report, path: "output/tripo-blender-cloth-manifest.json" })
  }
})`

  // Degrades cleanly without external plugins
  const coreReg = createRegistry()
  const degraded = compileBlueprintScript(bpSource, coreReg, { allowMissingPlugins: true })
  assert.ok(compileDocument(degraded, coreReg, { allowMissingPlugins: true }).missingNodes.length >= 3)

  // Compiles and passes strict diagnostics with external plugins
  const doc = compileBlueprintScript(bpSource, registry)
  assert.deepEqual(diagnoseDocument(doc, registry), [])

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-blender-cloth-"))
  const originalFetch = globalThis.fetch
  try {
    await fs.mkdir(path.join(tmpDir, "views"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "mixamo-animations"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "output"), { recursive: true })
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    for (const v of ["front.png", "back.png", "left.png", "right.png"]) {
      await fs.writeFile(path.join(tmpDir, "views", v), pngBytes)
    }
    const sampleGlb = await fs.readFile(path.join(bpDir, "demo-assets/hero-mixamo-rigged.glb"))
    await fs.writeFile(path.join(tmpDir, "mixamo-animations/Walk.glb"), sampleGlb)

    const origin = "https://cloud.comfy.org"
    globalThis.fetch = async (url, init = {}) => {
      if (url === origin + "/api/v2/assets" && init.method === "POST") {
        return Response.json({ id: "asset-" + Math.random(), hash: "blake3:h" }, { status: 201 })
      }
      if (url === origin + "/api/v2/jobs" && init.method === "POST") {
        return Response.json({ id: "tripo-blender-1", status: "queued", urls: { self: "/api/v2/jobs/tripo-blender-1" } }, { status: 201 })
      }
      if (String(url).startsWith(origin + "/api/v2/jobs/tripo-blender-1")) {
        return Response.json({
          id: "tripo-blender-1",
          status: "succeeded",
          outputs: [{ type: "3d", name: "tripo_character_mixamo_rigged_00001_.glb", url: origin + "/api/v2/assets/tripo-rigged/content" }],
        })
      }
      if (url === origin + "/api/v2/assets/tripo-rigged/content") {
        return new Response(sampleGlb)
      }
      throw new Error("Unexpected Tripo Comfy Cloud request: " + url)
    }

    const execCalls = []
    const baseServices = createServices({
      root: tmpDir,
      settings: {
        pluginConfigs: {
          "comfy-workflow": { cloudUrl: "https://cloud.comfy.org", cloudApiKey: "test-key" },
          "blender-cloth": { blenderPath: "C:\\Blender\\blender.exe" },
        },
      },
    })
    const services = {
      ...baseServices,
      async exec(opts) {
        execCalls.push(opts)
        const args = opts.args || []
        const sep = args.indexOf("--")
        assert.ok(sep >= 0, "Expected '-- <job.json>' in Blender CLI args")
        const jobArg = args[sep + 1]
        const jobJson = JSON.parse(await fs.readFile(path.resolve(tmpDir, jobArg), "utf8"))
        assert.equal(jobJson.clothPreset, "chibi_flared")
        assert.equal(jobJson.enableSkirtCloth, true)
        assert.equal(jobJson.enableHairPhysics, true)
        assert.equal(jobJson.enhanceMaterials, true)
        // Verify Blender Python script was written into workspace
        const pyPath = path.resolve(tmpDir, args[args.indexOf("--python") + 1])
        const pySrc = await fs.readFile(pyPath, "utf8")
        assert.ok(pySrc.includes("bake_cloth_to_shape_keys"))
        opts.onLine?.("[BP_BLENDER] Simulated 24 frames with 11 colliders", false)

        // Write simulated baked GLB and JSON report
        await fs.writeFile(path.join(tmpDir, jobJson.outputPath), sampleGlb)
        await fs.writeFile(path.join(tmpDir, jobJson.reportPath), JSON.stringify({
          blenderVersion: "4.3.2",
          modelPath: jobJson.modelPath,
          animationPath: jobJson.animationPath,
          outputPath: jobJson.outputPath,
          outputBytes: sampleGlb.byteLength,
          meshCount: 2,
          simulatedMeshes: ["Skirt", "Hair"],
          colliderCount: 11,
          skirtVertices: 1024,
          hairVertices: 640,
          clothPreset: jobJson.clothPreset,
          fps: 24,
          frameRange: [1, 24],
          sampledMorphFrames: 24,
          bakedShapeKeys: 48,
          enhancedMaterials: [{ material: "HairMat", role: "hair", effect: "anisotropic_hair" }],
        }))
        return { exitCode: 0, stdout: "[BP_BLENDER] Done", stderr: "" }
      },
    }

    let previewOut = null
    await runBlueprint(doc, {
      registry,
      services,
      waitForResume: async (payload) => ({ approved: true, value: payload.value, comment: "布料褶皱与防穿模通过" }),
      onEvent(event) {
        if (event.type === "node" && event.state?.outputPreview?.kind === "model-3d") {
          previewOut = event.state.outputPreview
        }
      },
    })

    assert.equal(execCalls.length, 1)
    assert.equal(execCalls[0].command, "C:\\Blender\\blender.exe")
    assert.ok(execCalls[0].args.includes("--background"))
    assert.ok(execCalls[0].args.includes("--factory-startup"))
    assert.ok(previewOut && previewOut.modelPath.endsWith("tripo_character_cloth_baked.glb"))

    const savedManifest = JSON.parse(await fs.readFile(path.join(tmpDir, "output/tripo-blender-cloth-manifest.json"), "utf8"))
    assert.equal(savedManifest.blenderVersion, "4.3.2")
    assert.equal(savedManifest.bakedShapeKeys, 48)
    assert.deepEqual(savedManifest.simulatedMeshes, ["Skirt", "Hair"])
  } finally {
    globalThis.fetch = originalFetch
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("stylizeCanvasToFlat2D outline modes and flat2d tinted Spine export pipeline work end-to-end", async () => {
  const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
  assert.equal(loaded.errors.length, 0)
  const registry = createRegistry(loaded.plugins, { isolateExternal: true })

  const bpSource = `export default workflow("2D 扁平描边转 Spine 验证", (bp) => {
  const animLib = bp.listDir("扫描动作库", { dir: "mixamo-animations", extensions: "fbx,glb,gltf,bvh" })
  const frontView = bp.readImage("前视图", { filename: "views/front.png" })
  const tripoJob = bp.node("comfy.workflow", "Comfy Cloud Tripo", {
    backend: "cloud",
    workflow: {
      "1": { class_type: "LoadImage", inputs: { image: "views/front.png" } },
      "10": { class_type: "TripoMultiviewToModelNode", inputs: { image: ["1", 0] } },
      "20": { class_type: "TripoRigNode", inputs: { original_model_task_id: ["10", 1] } },
      "30": { class_type: "SaveGLB", inputs: { mesh: ["20", 2] } },
    },
    bindings: { frontImage: { nodeId: "1", input: "image" } },
    custom: [{ id: "frontImage", label: "前视图", type: "Image", required: true, multiple: false }],
    frontImage: frontView.image,
  })
  bp.node("model3d.preview", "3D 预览", { model: tripoJob.file, animations: animLib.files })
  const review = bp.pause("核查", { data: tripoJob.outputs, note: "确认后导出 Spine" })
  if (review.approved) {
    const exported = bp.node("spine.export-from-3d", "导出 2D 描边 Spine", {
      model: tripoJob.file,
      animations: animLib.files,
      skeletonName: "tripo_flat_hero",
      outputDir: "output/spine-flat",
      pitchDeg: 2,
      fps: 16,
      maxFrames: 96,
      shading: "flat2d",
      outlineMode: "tinted",
      outlineWidth: 2,
      outlineColor: "#24191e",
      interiorInk: 0.24,
    })
    bp.node("spine.preview", "Spine 预览", { skeletonFile: exported.skeletonFile, atlasFile: exported.atlasFile, textureFile: exported.textureFile })
    bp.writeJson("保存清单", { document: exported.asset, path: "output/spine-flat/export-manifest.json" })
  }
})`

  // Degrades cleanly without external plugins
  const coreReg = createRegistry()
  const degraded = compileBlueprintScript(bpSource, coreReg, { allowMissingPlugins: true })
  assert.ok(compileDocument(degraded, coreReg, { allowMissingPlugins: true }).missingNodes.length >= 4)

  // Strict compile & diagnose
  const doc = compileBlueprintScript(bpSource, registry)
  assert.deepEqual(diagnoseDocument(doc, registry), [])

  // Verify stylizeCanvasToFlat2D supports none / outer / both / tinted outline modes cleanly
  const { stylizeCanvasToFlat2D } = await import(pathToFileURL(path.join(__dirname, "../renderer/src/model3d-stylize2d.js")).href)
  const w = 24
  const h = 24
  const makeSpriteCtx = () => {
    const buf = new Uint8ClampedArray(w * h * 4)
    for (let y = 8; y < 16; y++) {
      for (let x = 8; x < 16; x++) {
        const i = (y * w + x) * 4
        buf[i] = 220; buf[i + 1] = 40; buf[i + 2] = 40; buf[i + 3] = 255
      }
    }
    return {
      _data: buf,
      getImageData() { return { data: this._data, width: w, height: h } },
      putImageData(img) { this._data = img.data },
    }
  }
  const ctxNone = makeSpriteCtx()
  stylizeCanvasToFlat2D(ctxNone, w, h, { shading: "flat2d", outlineMode: "none", outlineWidth: 2, outlineColor: "#24191e", flatness: 0.65 })
  assert.equal(ctxNone._data[(7 * w + 12) * 4 + 3], 0, "outlineMode=none must draw zero outer outline even if outlineWidth > 0")

  const ctxOuter = makeSpriteCtx()
  stylizeCanvasToFlat2D(ctxOuter, w, h, { shading: "flat2d", outlineMode: "outer", outlineWidth: 2, outlineColor: "#24191e", flatness: 0.65 })
  assert.ok(ctxOuter._data[(7 * w + 12) * 4 + 3] > 180, "outlineMode=outer should draw crisp outline around sprite")

  const ctxTinted = makeSpriteCtx()
  stylizeCanvasToFlat2D(ctxTinted, w, h, { shading: "flat2d", outlineMode: "tinted", outlineWidth: 2, outlineColor: "#141414", flatness: 0.65 })
  const ti = (7 * w + 12) * 4
  assert.ok(ctxTinted._data[ti + 3] > 180, "outlineMode=tinted should draw outer outline")
  assert.ok(ctxTinted._data[ti] > ctxTinted._data[ti + 2] + 25, "outlineMode=tinted next to red sprite should tint outline warm crimson")

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-tripo-seg-"))
  const originalFetch = globalThis.fetch
  try {
    await fs.mkdir(path.join(tmpDir, "views"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "mixamo-animations"), { recursive: true })
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    for (const v of ["front.png", "back.png", "left.png", "right.png"]) {
      await fs.writeFile(path.join(tmpDir, "views", v), pngBytes)
    }
    const sampleGlb = await fs.readFile(path.join(bpDir, "demo-assets/hero-mixamo-rigged.glb"))
    await fs.writeFile(path.join(tmpDir, "mixamo-animations/Walk.glb"), sampleGlb)

    let submittedWorkflow = null
    const origin = "https://cloud.comfy.org"
    globalThis.fetch = async (url, init = {}) => {
      if (url === origin + "/api/v2/assets" && init.method === "POST") {
        return Response.json({ id: "asset-" + Math.random(), hash: "blake3:h" }, { status: 201 })
      }
      if (url === origin + "/api/v2/jobs" && init.method === "POST") {
        submittedWorkflow = JSON.parse(String(init.body || "{}")).workflow
        return Response.json({ id: "tripo-seg-1", status: "queued", urls: { self: "/api/v2/jobs/tripo-seg-1" } }, { status: 201 })
      }
      if (String(url).startsWith(origin + "/api/v2/jobs/tripo-seg-1")) {
        return Response.json({
          id: "tripo-seg-1",
          status: "succeeded",
          outputs: [{ type: "3d", name: "tripo_character_segmented_rigged_00001_.glb", url: origin + "/api/v2/assets/tripo-seg/content" }],
        })
      }
      if (url === origin + "/api/v2/assets/tripo-seg/content") {
        return new Response(sampleGlb)
      }
      throw new Error("Unexpected Comfy Cloud request: " + url)
    }

    const renderPayloads = []
    const services = createServices({
      root: tmpDir,
      settings: {
        pluginConfigs: {
          "comfy-workflow": { cloudUrl: "https://cloud.comfy.org", cloudApiKey: "test-key" },
        },
      },
      renderModel3d: async (payload) => {
        renderPayloads.push(payload)
        return {
          atlasPngBytes: new Uint8Array(pngBytes),
          atlasWidth: 512,
          atlasHeight: 512,
          pages: [{ index: 0, width: 512, height: 512, pngBytes: new Uint8Array(pngBytes) }],
          frameWidth: payload.width,
          frameHeight: payload.height,
          anchorX: 192,
          anchorY: 40,
          clips: payload.clips.map((c) => ({
            id: c.id,
            name: c.name,
            fps: c.fps,
            duration: 1.0,
            frames: [{ name: c.id + "_000", time: 0, page: 0, x: 4, y: 4, w: 64, h: 64, origW: 384, origH: 384, offsetX: 160, offsetY: 40 }],
          })),
        }
      },
    })

    await runBlueprint(doc, {
      registry,
      services,
      waitForResume: async (payload) => ({ approved: true, value: payload.value, comment: "拆件效果通过" }),
    })

    assert.equal(submittedWorkflow["10"].class_type, "TripoMultiviewToModelNode")
    assert.equal(submittedWorkflow["20"].class_type, "TripoRigNode")
    assert.deepEqual(submittedWorkflow["20"].inputs.original_model_task_id, ["10", 1])
    assert.equal(submittedWorkflow["30"].class_type, "SaveGLB")
    assert.deepEqual(submittedWorkflow["30"].inputs.mesh, ["20", 2])

    assert.equal(renderPayloads.length, 1)
    assert.equal(renderPayloads[0].shading, "flat2d")
    assert.equal(renderPayloads[0].outlineMode, "tinted")
    assert.equal(renderPayloads[0].outlineWidth, 2)
    assert.equal(renderPayloads[0].interiorInk, 0.24)
    assert.equal(renderPayloads[0].flatness, 0.65)

    const savedManifest = JSON.parse(await fs.readFile(path.join(tmpDir, "output/spine-flat/export-manifest.json"), "utf8"))
    assert.equal(savedManifest.skeletonName, "tripo_flat_hero")
  } finally {
    globalThis.fetch = originalFetch
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("sanitizeMultiPartRig classifies generic tripo_part_* meshes, repairs misplaced arm bones, and strips cross-part skinning leaks", async () => {
  const THREE = await import("three")
  const { sanitizeMultiPartRig } = await import(pathToFileURL(path.join(__dirname, "../renderer/src/model3d-rig-sanitize.js")).href)
  const { createModel3DPhysics } = await import(pathToFileURL(path.join(__dirname, "../renderer/src/model3d-physics.js")).href)

  // Build a synthetic +X-facing multi-part chibi rig reproducing TripoRigNode's exact failure modes:
  // - Generic mesh names tripo_part_0..7 (no English semantic hints)
  // - LeftForeArm & RightForeArm misplaced backward behind the torso inside the hair
  // - LeftHand leaked onto left waist ribbon (bat-wing tearing), Shoulder/Arm leaked onto hair & face, RightUpLeg leaked onto dress
  const root = new THREE.Group()
  const bones = []
  const byName = new Map()
  const addBone = (name, parentName, worldPos) => {
    const b = new THREE.Bone()
    b.name = name
    const parent = parentName ? byName.get(parentName) : root
    parent.add(b)
    root.updateMatrixWorld(true)
    b.position.copy(parent.worldToLocal(new THREE.Vector3(...worldPos)))
    b.updateMatrixWorld(true)
    bones.push(b)
    byName.set(name, b)
    return bones.length - 1
  }

  const iHips = addBone("mixamorig:Hips", null, [0.05, 0.36, 0])
  const iSpine = addBone("mixamorig:Spine", "mixamorig:Hips", [0.04, 0.42, 0])
  const iSpine1 = addBone("mixamorig:Spine1", "mixamorig:Spine", [0.03, 0.48, 0])
  const iSpine2 = addBone("mixamorig:Spine2", "mixamorig:Spine1", [0.02, 0.53, 0])
  const iNeck = addBone("mixamorig:Neck", "mixamorig:Spine2", [0.02, 0.58, 0])
  const iHead = addBone("mixamorig:Head", "mixamorig:Neck", [0.02, 0.60, 0])
  const iLSh = addBone("mixamorig:LeftShoulder", "mixamorig:Spine2", [0.02, 0.58, -0.02])
  const iLArm = addBone("mixamorig:LeftArm", "mixamorig:LeftShoulder", [0.01, 0.59, -0.15])
  const iLFore = addBone("mixamorig:LeftForeArm", "mixamorig:LeftArm", [-0.10, 0.51, -0.20]) // misplaced backward in hair!
  const iLHand = addBone("mixamorig:LeftHand", "mixamorig:LeftForeArm", [-0.02, 0.40, -0.21])
  const iRSh = addBone("mixamorig:RightShoulder", "mixamorig:Spine2", [0.02, 0.58, 0.02])
  const iRArm = addBone("mixamorig:RightArm", "mixamorig:RightShoulder", [0.03, 0.57, 0.12])
  const iRFore = addBone("mixamorig:RightForeArm", "mixamorig:RightArm", [-0.04, 0.51, 0.17]) // misplaced backward in hair!
  const iRHand = addBone("mixamorig:RightHand", "mixamorig:RightForeArm", [-0.03, 0.40, 0.21])
  const iLUp = addBone("mixamorig:LeftUpLeg", "mixamorig:Hips", [0.03, 0.36, -0.11])
  const iLLeg = addBone("mixamorig:LeftLeg", "mixamorig:LeftUpLeg", [0.06, 0.18, -0.11])
  const iLFoot = addBone("mixamorig:LeftFoot", "mixamorig:LeftLeg", [0.07, 0.03, -0.11])
  const iLToe = addBone("mixamorig:LeftToeBase", "mixamorig:LeftFoot", [0.09, 0.02, -0.11])
  const iRUp = addBone("mixamorig:RightUpLeg", "mixamorig:Hips", [0.07, 0.36, 0.05])
  const iRLeg = addBone("mixamorig:RightLeg", "mixamorig:RightUpLeg", [0.09, 0.18, 0.12])
  const iRFoot = addBone("mixamorig:RightFoot", "mixamorig:RightLeg", [0.08, 0.04, 0.12])
  const iRToe = addBone("mixamorig:RightToeBase", "mixamorig:RightFoot", [0.10, 0.03, 0.12])
  void iSpine; void iSpine1; void iSpine2; void iNeck; void iLFore; void iRFore; void iLFoot; void iLToe; void iRFoot; void iRToe

  const skeleton = new THREE.Skeleton(bones)
  root.updateMatrixWorld(true)
  skeleton.calculateInverses()

  const makePart = (name, xRange, yRange, zRange, skinPairs) => {
    const geom = new THREE.BoxGeometry(xRange[1] - xRange[0], yRange[1] - yRange[0], zRange[1] - zRange[0], 5, 5, 5)
    geom.translate((xRange[0] + xRange[1]) / 2, (yRange[0] + yRange[1]) / 2, (zRange[0] + zRange[1]) / 2)
    const count = geom.attributes.position.count
    const si = new Uint16Array(count * 4)
    const sw = new Float32Array(count * 4)
    for (let i = 0; i < count; i++) {
      for (let k = 0; k < skinPairs.length && k < 4; k++) {
        si[i * 4 + k] = skinPairs[k][0]
        sw[i * 4 + k] = skinPairs[k][1]
      }
    }
    geom.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(si, 4))
    geom.setAttribute("skinWeight", new THREE.Float32BufferAttribute(sw, 4))
    const mesh = new THREE.SkinnedMesh(geom, new THREE.MeshBasicMaterial())
    mesh.name = name
    mesh.bind(skeleton, new THREE.Matrix4())
    root.add(mesh)
    return mesh
  }

  const dress = makePart("tripo_part_0", [-0.10, 0.24], [0.16, 0.58], [-0.21, 0.22], [[iRUp, 0.45], [iLUp, 0.35], [iHips, 0.20]])
  const hair = makePart("tripo_part_1", [-0.19, 0.22], [0.36, 0.82], [-0.24, 0.24], [[iHead, 0.35], [iLArm, 0.35], [iRArm, 0.30]])
  const hat = makePart("tripo_part_2", [-0.24, 0.20], [0.66, 1.00], [-0.28, 0.20], [[iHead, 0.75], [iLSh, 0.25]])
  const lRibbon = makePart("tripo_part_3", [-0.08, 0.16], [0.11, 0.37], [-0.31, -0.05], [[iLUp, 0.70], [iLHand, 0.20], [iHips, 0.10]])
  const lBoot = makePart("tripo_part_4", [0.01, 0.15], [0.00, 0.21], [-0.16, -0.04], [[iLLeg, 0.80], [iLUp, 0.20]])
  const rBoot = makePart("tripo_part_5", [0.01, 0.15], [0.00, 0.21], [0.06, 0.18], [[iRLeg, 0.80], [iRUp, 0.20]])
  const face = makePart("tripo_part_6", [0.04, 0.21], [0.56, 0.72], [-0.10, 0.10], [[iHead, 0.50], [iRSh, 0.30], [iLSh, 0.20]])
  const rArm = makePart("tripo_part_7", [0.01, 0.08], [0.35, 0.49], [0.07, 0.31], [[iRHand, 0.80], [iRUp, 0.20]])
  const lArm = makePart("tripo_part_8", [0.01, 0.08], [0.35, 0.49], [-0.30, -0.06], [[iLHand, 0.80], [iLUp, 0.20]])
  const rRibbon = makePart("tripo_part_9", [-0.10, 0.08], [0.14, 0.35], [0.12, 0.25], [[iRUp, 0.90], [iRLeg, 0.10]])

  // Wrap inside normalized scaled/translated group just like model3d-viewer & model3d-capture
  const wrapper = new THREE.Group()
  wrapper.scale.setScalar(1.8)
  wrapper.position.set(-0.08, 0, 0.02)
  wrapper.add(root)
  wrapper.updateMatrixWorld(true)

  const res = sanitizeMultiPartRig(root)
  assert.equal(res.sanitized, true)
  assert.equal(res.roleSummary.tripo_part_0, "torso_dress")
  assert.equal(res.roleSummary.tripo_part_1, "hair")
  assert.equal(res.roleSummary.tripo_part_2, "head_rigid")
  assert.equal(res.roleSummary.tripo_part_3, "skirt_accessory")
  assert.equal(res.roleSummary.tripo_part_4, "left_leg")
  assert.equal(res.roleSummary.tripo_part_5, "right_leg")
  assert.equal(res.roleSummary.tripo_part_6, "head_rigid")
  assert.equal(res.roleSummary.tripo_part_7, "right_arm")
  assert.equal(res.roleSummary.tripo_part_8, "left_arm")
  assert.equal(res.roleSummary.tripo_part_9, "skirt_accessory")
  assert.ok(res.repairedBones.includes("mixamorig:LeftForeArm"))
  assert.ok(res.repairedBones.includes("mixamorig:RightForeArm"))

  // Verify repaired LeftForeArm moved forward out of the back hair to the actual left arm centerline
  const lForePos = byName.get("mixamorig:LeftForeArm").getWorldPosition(new THREE.Vector3())
  assert.ok(lForePos.x > -0.05, "repaired LeftForeArm must no longer sit behind the back in the hair: " + lForePos.x)

  // Verify zero rest-pose deformation after boneInverses recomputation across all 10 meshes
  let maxErr = 0
  const v = new THREE.Vector3(), w0 = new THREE.Vector3(), w1 = new THREE.Vector3()
  for (const mesh of [dress, hair, hat, lRibbon, lBoot, rBoot, face, rArm, lArm, rRibbon]) {
    mesh.skeleton.update()
    const pos = mesh.geometry.attributes.position
    for (let i = 0; i < pos.count; i += 8) {
      v.fromBufferAttribute(pos, i)
      w0.copy(v).applyMatrix4(mesh.matrixWorld)
      w1.copy(v)
      mesh.applyBoneTransform(i, w1)
      w1.applyMatrix4(mesh.matrixWorld)
      maxErr = Math.max(maxErr, w0.distanceTo(w1))
    }
  }
  assert.ok(maxErr < 1e-5, "rest-pose skinning shift after arm repair must be ~0, got " + maxErr)

  // Verify cross-part leaks were completely stripped
  const hasWeight = (mesh, boneIdx) => {
    const si = mesh.geometry.attributes.skinIndex.array
    const sw = mesh.geometry.attributes.skinWeight.array
    for (let i = 0; i < si.length; i++) if (si[i] === boneIdx && sw[i] > 1e-4) return true
    return false
  }
  assert.equal(hasWeight(lRibbon, iLHand), false, "LeftHand bat-wing leak must be removed from left ribbon")
  assert.equal(hasWeight(rRibbon, iRUp), false, "RightUpLeg stiff-tail leak must be removed from right ribbon")
  assert.equal(hasWeight(hair, iLArm), false, "LeftArm leak must be removed from hair")
  assert.equal(hasWeight(face, iRSh), false, "RightShoulder leak must be removed from face")
  assert.equal(hasWeight(dress, iRUp), false, "RightUpLeg leak must be removed from hollow segmented dress")
  assert.equal(hasWeight(lArm, iLUp), false, "LeftUpLeg leak must be removed from left arm")

  const physics = createModel3DPhysics(root, { partRoles: res.partRoles })
  assert.ok(physics, "physics engine should initialize cleanly with sanitized multi-part roles")
})

test("3D weapon attachment, 2D socket projection, Spine Additive VFX presets, and ai-auto-weapon-vfx-spine.bp.js work end-to-end", async () => {
  const THREE = await import("three")
  const { attachPropsToSkeleton, createSocketProjector } = await import(pathToFileURL(path.join(__dirname, "../renderer/src/model3d-props.js")).href)
  const { inspectSkeleton } = await import(pathToFileURL(path.join(__dirname, "../renderer/src/model3d-retarget.js")).href)
  const { resolveVfxPlan } = require("../examples/plugins/spine-viewer/spine-vfx.cjs")
  const { buildSpine41Atlas, buildSpine41Json } = require("../examples/plugins/spine-viewer/spine-format.cjs")

  // 1. Verify attachPropsToSkeleton aligns a weapon to RightHand and exposes exact tip marker for socket_weapon_r
  const charRoot = new THREE.Group()
  const hips = new THREE.Bone(); hips.name = "mixamorig:Hips"; hips.position.set(0, 0.8, 0)
  const rFore = new THREE.Bone(); rFore.name = "mixamorig:RightForeArm"; rFore.position.set(-0.3, 0.3, 0)
  const rHand = new THREE.Bone(); rHand.name = "mixamorig:RightHand"; rHand.position.set(-0.25, 0, 0)
  const head = new THREE.Bone(); head.name = "mixamorig:Head"; head.position.set(0, 0.6, 0)
  hips.add(rFore, head)
  rFore.add(rHand)
  charRoot.add(hips)
  charRoot.updateMatrixWorld(true)

  const skelInfo = inspectSkeleton(charRoot)
  const { attached, propTips } = await attachPropsToSkeleton(
    charRoot,
    skelInfo,
    [{ ext: "glb", bytes: new Uint8Array([1]), bone: "righthand", grip: "middle", scale: 0.8, offset: [0, 0, 0], rotation: [0, 0, 0] }],
    async () => {
      const g = new THREE.Group()
      const shaft = new THREE.Mesh(new THREE.BoxGeometry(0.1, 1.0, 0.1), new THREE.MeshBasicMaterial())
      shaft.position.y = 0.5
      g.add(shaft)
      return { root: g, clips: [] }
    },
    1.8,
  )
  assert.equal(attached.length, 1)
  assert.ok(propTips.has("socket_weapon_r"), "RightHand weapon must register socket_weapon_r tip marker")

  const cam = new THREE.OrthographicCamera(-1.4, 1.4, 1.4, -1.4, 0.1, 20)
  cam.position.set(5, 0.9, 0)
  cam.lookAt(0, 0.9, 0)
  cam.updateMatrixWorld(true)
  cam.updateProjectionMatrix()
  const projector = createSocketProjector(skelInfo, cam, 512, 512, 256, 60, false, propTips)
  const snap = projector.sample(0.25)
  assert.ok(snap.socket_hand_r && snap.socket_weapon_r && snap.socket_head && snap.socket_root)
  const rProp = propTips.get("socket_weapon_r")
  const handW = rProp.palm.getWorldPosition(new THREE.Vector3())
  const tipW = rProp.tip.getWorldPosition(new THREE.Vector3())
  assert.ok(tipW.z > handW.z + 0.5, "canonical forehand weapon tip should extend cleanly forward along thumb axis")
  assert.ok(Math.hypot(snap.socket_weapon_r.x - snap.socket_hand_r.x, snap.socket_weapon_r.y - snap.socket_hand_r.y) > 40, "weapon tip socket should project cleanly ahead of hand socket")

  // 2. Verify VFX presets produce 2-bone ground perspective magic circles, stepped sockets, and Additive slots
  const magePlan = resolveVfxPlan({ vfxPreset: "mage_staff", vfxColor: "#ffd866" })
  assert.equal(magePlan.layers.length, 3)
  assert.equal(magePlan.captureRequests.length, 3)
  const fakeCap = {
    atlasWidth: 1024,
    atlasHeight: 1024,
    pages: [{ index: 0, width: 1024, height: 1024 }],
    frameWidth: 512,
    frameHeight: 512,
    anchorX: 256,
    anchorY: 60,
    clips: [
      {
        id: "idle_0",
        name: "idle",
        fps: 12,
        duration: 1.0,
        frames: [{ name: "idle_0_000", time: 0, page: 0, x: 4, y: 4, w: 120, h: 260, origW: 512, origH: 512, offsetX: 196, offsetY: 60 }],
        sockets: { socket_weapon_r: [{ time: 0, x: 40, y: 210, rot: 45 }, { time: 0.5, x: 48, y: 220, rot: 52 }] },
      },
      {
        id: "cast_1",
        name: "cast_spell",
        fps: 12,
        duration: 1.0,
        frames: [{ name: "cast_1_000", time: 0, page: 0, x: 130, y: 4, w: 120, h: 260, origW: 512, origH: 512, offsetX: 196, offsetY: 60 }],
        sockets: { socket_weapon_r: [{ time: 0, x: 50, y: 260, rot: 75 }, { time: 0.5, x: 90, y: 310, rot: 95 }] },
      },
    ],
    vfxRegions: magePlan.captureRequests.map((req, idx) => ({
      name: req.regionName, page: 0, x: 300 + idx * 180, y: 4, w: 160, h: 160, origW: 160, origH: 160, offsetX: 0, offsetY: 0,
    })),
  }
  const atlasText = buildSpine41Atlas(["hero.png"], fakeCap)
  assert.match(atlasText, /vfx_staff_glow_0/, "Spine atlas must include VFX sprite regions")
  const built = buildSpine41Json({
    skeletonName: "mage_hero",
    spineVersion: "4.1.24",
    defaultFps: 12,
    captureResult: fakeCap,
    plannedAnimations: [
      { id: "idle_0", spineName: "idle", fps: 12, rawEvents: [] },
      { id: "cast_1", spineName: "cast_spell", fps: 12, rawEvents: [{ name: "attack_hit", progress: 0.45 }] },
    ],
    globalEvents: { attack_hit: { string: "hit" } },
    vfxLayers: magePlan.layers,
    exportSockets: true,
  })
  assert.ok(built.spineDoc.bones.some((b) => b.name === "socket_weapon_r"))
  assert.ok(built.spineDoc.bones.some((b) => b.name === "vfx_1_cast_circle_persp"), "ground circle must split perspective squash into parent bone")
  const charSlotIdx = built.spineDoc.slots.findIndex((s) => s.name === "character")
  const circleSlotIdx = built.spineDoc.slots.findIndex((s) => s.name === "vfx_1_cast_circle")
  const glowSlotIdx = built.spineDoc.slots.findIndex((s) => s.name === "vfx_0_staff_glow")
  assert.ok(circleSlotIdx < charSlotIdx, "back-layer ground magic circle must draw behind character")
  assert.ok(glowSlotIdx > charSlotIdx, "front-layer staff glow must draw in front of character")
  assert.equal(built.spineDoc.slots[glowSlotIdx].blend, "additive")
  assert.equal(built.spineDoc.animations.cast_spell.bones.socket_weapon_r.translate[0].curve, "stepped")
  assert.equal(built.spineDoc.animations.idle.slots.vfx_1_cast_circle.attachment[0].name, null, "on_anim cast circle must hide during idle")
  assert.equal(built.spineDoc.animations.cast_spell.slots.vfx_1_cast_circle.attachment[0].name, "vfx_cast_circle_1", "on_anim cast circle must activate during cast_spell")

  // 3. Verify ai-auto-weapon-vfx-spine.bp.js compiles, degrades cleanly, and executes end-to-end with mocked AI + renderer
  const aiBpFile = path.join(bpDir, "ai-auto-weapon-vfx-spine.bp.js")
  const aiBpSrc = await fs.readFile(aiBpFile, "utf8")
  const coreReg = createRegistry()
  const degraded = compileBlueprintScript(aiBpSrc, coreReg, { allowMissingPlugins: true })
  assert.ok(compileDocument(degraded, coreReg, { allowMissingPlugins: true }).missingNodes.length >= 2)

  const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
  const registry = createRegistry(loaded.plugins, { isolateExternal: true })
  const doc = compileBlueprintScript(aiBpSrc, registry)
  assert.deepEqual(diagnoseDocument(doc, registry), [])

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-ai-vfx-spine-"))
  try {
    await fs.mkdir(path.join(tmpDir, "output"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "mixamo-animations"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "demo-assets/weapons"), { recursive: true })
    const sampleGlb = await fs.readFile(path.join(bpDir, "demo-assets/hero-mixamo-rigged.glb"))
    const katanaGlb = await fs.readFile(path.join(bpDir, "demo-assets/weapons/anime-katana.glb"))
    await fs.writeFile(path.join(tmpDir, "output/tripo_character_mixamo_rigged.glb"), sampleGlb)
    await fs.writeFile(path.join(tmpDir, "demo-assets/weapons/anime-katana.glb"), katanaGlb)
    await fs.writeFile(path.join(tmpDir, "mixamo-animations/Walk.glb"), sampleGlb)

    const aiJsonReply = JSON.stringify({
      animationConfig: {
        events: { attack_hit: { string: "hit" } },
        animations: [{ source: "Walk", spineName: "cast_walk", fps: 16, events: [{ name: "attack_hit", progress: 0.45 }] }],
      },
      vfxConfig: {
        layers: [
          { id: "orb", preset: "orb", socket: "socket_root", layer: "front", blend: "normal", mode: "always", color: "#5ce1ff", offsetX: 88, offsetY: 220, bobY: 12, scale: 0.55 },
          { id: "circle", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_anim", animPattern: "cast", color: "#ffd866", scale: 1.2, scaleY: 0.36, spin: 120 },
        ],
      },
    })

    const renderCalls = []
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const services = createServices({
      root: tmpDir,
      demo: false,
      settings: { providers: { codex: { authMode: "api-key", apiKey: "sk-test", model: "gpt-test", protocol: "openai-chat" } } },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { role: "assistant", content: aiJsonReply } }] }),
        text: async () => JSON.stringify({ choices: [{ message: { role: "assistant", content: aiJsonReply } }] }),
      }),
      renderModel3d: async (payload) => {
        renderCalls.push(payload)
        return {
          atlasPngBytes: pngBytes,
          atlasWidth: 512,
          atlasHeight: 512,
          pages: [{ index: 0, width: 512, height: 512, pngBytes }],
          frameWidth: payload.width,
          frameHeight: payload.height,
          anchorX: 256,
          anchorY: 60,
          clips: payload.clips.map((c) => ({
            id: c.id,
            name: c.name,
            fps: c.fps,
            duration: 1.0,
            frames: [{ name: c.id + "_000", time: 0, page: 0, x: 4, y: 4, w: 80, h: 160, origW: 512, origH: 512, offsetX: 216, offsetY: 60 }],
            sockets: { socket_root: [{ time: 0, x: 0, y: 0, rot: 0 }], socket_weapon_r: [{ time: 0, x: 60, y: 200, rot: 30 }] },
          })),
          vfxRegions: (payload.vfx || []).map((v, idx) => ({
            name: v.regionName, page: 0, x: 100 + idx * 140, y: 4, w: 128, h: 128, origW: 128, origH: 128, offsetX: 0, offsetY: 0,
          })),
        }
      },
    })

    await runBlueprint(doc, {
      registry,
      services,
      waitForResume: async (payload) => ({ approved: true, value: payload.value, comment: "AI 特效 Spine 通过" }),
    })

    assert.equal(renderCalls.length, 1)
    assert.equal(renderCalls[0].exportSockets, true)
    assert.equal(renderCalls[0].props.length, 1)
    assert.equal(renderCalls[0].props[0].bone, "righthand")
    assert.deepEqual(renderCalls[0].props[0].rotation, [-85, 0, 0])
    assert.ok(renderCalls[0].props[0].bytes instanceof Uint8Array && renderCalls[0].props[0].bytes.length > 5000)
    assert.equal(renderCalls[0].vfx.length, 2)
    assert.equal(renderCalls[0].sharpen, 0.6)
    const manifest = JSON.parse(await fs.readFile(path.join(tmpDir, "output/spine-ai/export-manifest.json"), "utf8"))
    assert.deepEqual(manifest.vfxLayers, ["orb", "circle"])
    assert.ok(manifest.sockets.includes("socket_weapon_r"))
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("dual-agent-model-review.bp.js runs multi-round mutual review, applies dynamic renderConfig fixes, converges early, and exports HD Spine", async () => {
  const dualBpFile = path.join(bpDir, "dual-agent-model-review.bp.js")
  const dualBpSrc = await fs.readFile(dualBpFile, "utf8")
  const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
  const registry = createRegistry(loaded.plugins, { isolateExternal: true })
  const doc = compileBlueprintScript(dualBpSrc, registry)
  assert.deepEqual(diagnoseDocument(doc, registry), [])
  assert.equal(doc.subgraphs.length, 1)
  // Normalize any user-saved Desktop agent profile IDs (e.g. Gemini 助手) so the test stays self-contained
  for (const graph of [doc, ...(doc.subgraphs || [])]) {
    for (const node of graph.nodes || []) {
      if (node.typeId === "ai.agent") node.config = { ...node.config, agentId: "inline", provider: "codex" }
    }
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-dual-review-"))
  try {
    await fs.mkdir(path.join(tmpDir, "output"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "views"), { recursive: true })
    await fs.mkdir(path.join(tmpDir, "mixamo-animations-H30116"), { recursive: true })

    const sampleGlb = await fs.readFile(path.join(bpDir, "demo-assets/hero-mixamo-rigged.glb"))
    const katanaGlb = await fs.readFile(path.join(bpDir, "demo-assets/weapons/anime-katana.glb"))
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    await fs.writeFile(path.join(tmpDir, "output/purple_lotus_rigged.glb"), sampleGlb)
    await fs.writeFile(path.join(tmpDir, "output/purple_lotus_blade_tripo.glb"), katanaGlb)
    await fs.writeFile(path.join(tmpDir, "views/front.png"), pngBytes)
    await fs.writeFile(path.join(tmpDir, "views/left.png"), pngBytes)
    const h30116Anims = [
      "stand2_Sword_And_Shield_Idle.glb",
      "run_Sword_And_Shield_Run_InPlace.glb",
      "hurt_Sword_And_Shield_Impact.glb",
      "attack_Sword_And_Shield_Cross_Slash.glb",
      "action1a_Sword_And_Shield_High_Attack.glb",
      "action1b_Sword_And_Shield_Downward_Slash.glb",
      "action1c_Sword_And_Shield_Power_Slash.glb",
      "action2_Sword_And_Shield_Power_Up.glb",
      "win_Victory.glb",
      "tuozhuai_Hanging_Idle.glb",
    ]
    for (const anim of h30116Anims) {
      await fs.writeFile(path.join(tmpDir, "mixamo-animations-H30116", anim), sampleGlb)
    }

    const aiCalls = []
    let turn = 0
    const replies = [
      // Turn 1: Agent B (Reviewer) rejects initial imperfect draft (score 38)
      JSON.stringify({
        approved: false,
        score: 38,
        modelDiagnosis: [
          "physicsEnabled=false 导致裙摆与长发完全僵硬且跑动穿腿",
          "propGrip=bottom 且 propRotation=0,0,0 导致 Tripo 单手刀倒握并穿地 4 帧、穿身 2 帧",
          "zoom=1.32 裁切头顶发髻与挥刀刀尖",
          "shading=lit 无描边呈现 3D 塑料光感，且仅配置 3 个动作缺少 7 个 H30116 动作与 Hit/AttackedEnd 事件",
        ],
        blockingIssues: ["未开启布料与头发物理模拟", "武器穿地与倒握", "缺少 H30116 全部 10 动作与原版事件", "缺少扁平描边与 4 层紫莲特效"],
        suggestions: ["开启 physicsEnabled=true 并提高 skirtCollision=1.3、hairCollision=1.2", "切换 propGrip=top 与 propRotation=-85,0,0", "降 zoom 到 0.92"],
        responseToMaker: "初版草案布料物理关闭且存在武器穿模与动作缺失，必须按 6 项标准彻底整改。",
      }),
      // Turn 2: Agent A (Maker) cross-reviews B & produces complete fixed config
      JSON.stringify({
        rebuttalToReviewer: "完全认同开启布料/长发物理、翻转 Tripo 刀柄(propGrip=top)与补齐 10 动作的诊断；碰撞倍率我控制在 skirtCollision=1.3 / hairCollision=1.2（避免过高导致裙摆鼓包），zoom 设为 0.92 兼顾刀尖不裁切与人物占比。",
        changeLog: [
          "开启 physicsEnabled=true，配置 clothStrength=1.15, hairStrength=1.1, skirtCollision=1.3, hairCollision=1.2, clothSmoothPasses=3",
          "修正 propGrip=top, propScale=0.76, propRotation=-85,0,0 与 zoom=0.92",
          "切换 flat2d + tinted 2px 描边 + sharpen 0.6",
          "补齐 H30116 全部 10 个单手刀动作、AttackedEnd/Hit 事件与 4 层紫莲 Additive 特效",
        ],
        renderConfig: {
          shading: "flat2d",
          outlineMode: "tinted",
          outlineWidth: 2,
          outlineColor: "#24191e",
          interiorInk: 0.24,
          sharpen: 0.6,
          zoom: 0.92,
          pitchDeg: 4,
          propGrip: "top",
          propScale: 0.74,
          propOffset: "0,0,0",
          propRotation: "0,0,0",
          physicsEnabled: true,
          clothStrength: 1.05,
          hairStrength: 1.05,
          skirtCollision: 1.15,
          hairCollision: 1.1,
          clothSmoothPasses: 4,
          vfxPreset: "custom",
          vfxColor: "#c984ff",
        },
        animationConfig: {
          events: { AttackedEnd: {}, Hit: {} },
          animations: [
            { source: "stand2_Sword_And_Shield_Idle", spineName: "stand2", fps: 16, events: [] },
            { source: "run_Sword_And_Shield_Run_InPlace", spineName: "run", fps: 18, events: [] },
            { source: "hurt_Sword_And_Shield_Impact", spineName: "hurt", fps: 18, events: [] },
            { source: "attack_Sword_And_Shield_Cross_Slash", spineName: "attack", fps: 18, events: [{ name: "AttackedEnd", progress: 0.15 }, { name: "Hit", progress: 0.55 }] },
            { source: "action1a_Sword_And_Shield_High_Attack", spineName: "action1a", fps: 18, events: [{ name: "AttackedEnd", progress: 0.4 }, { name: "Hit", progress: 0.78 }] },
            { source: "action1b_Sword_And_Shield_Downward_Slash", spineName: "action1b", fps: 18, events: [{ name: "Hit", progress: 0.25 }] },
            { source: "action1c_Sword_And_Shield_Power_Slash", spineName: "action1c", fps: 18, events: [{ name: "Hit", progress: 0.48 }] },
            { source: "action2_Sword_And_Shield_Power_Up", spineName: "action2", fps: 16, events: [{ name: "AttackedEnd", progress: 0.2 }, { name: "Hit", progress: 0.62 }] },
            { source: "win_Victory", spineName: "win", fps: 16, events: [] },
            { source: "tuozhuai_Hanging_Idle", spineName: "tuozhuai", fps: 16, events: [] },
          ],
        },
        vfxConfig: {
          layers: [
            { id: "blade_glow", preset: "glow", socket: "socket_weapon_r", layer: "front", blend: "additive", mode: "always", color: "#d59bff", scale: 0.32, offsetX: 0, offsetY: 0 },
            { id: "moon_circle", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_anim", animPattern: "action1|action2|win", color: "#c984ff", scaleX: 1.25, scaleY: 0.35, spin: 90 },
            { id: "slash_arc", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event", eventName: "Hit", color: "#e3b8ff", offsetX: 52, offsetY: 112, scaleX: 1.35, scaleY: 1.15, rotation: -15, spin: -160, duration: 0.2 },
            { id: "lotus_spark", preset: "spark", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event", eventName: "Hit", color: "#ffe08a", offsetX: 88, offsetY: 118, scale: 0.78, spin: 90, duration: 0.16 },
          ],
        },
      }),
      // Turn 3: Agent B (Reviewer) re-inspects Round 2 render + A's rebuttal -> approves with 96!
      JSON.stringify({
        approved: true,
        score: 96,
        modelDiagnosis: ["2.5x 特写确认掌心稳握刀柄、挥砍沿拇指轴向前、8 瓣紫莲法阵与弯月刀光合成位置精准且无常驻污染"],
        blockingIssues: [],
        suggestions: [],
        responseToMaker: "认可你对 skirtCollision=1.3 与 zoom=0.92 的防回归权衡，第 2 轮合成检视表、硬门禁与 6 项标准全部完美达标，准予高清导出。",
      }),
    ]

    const renderCalls = []
    const services = createServices({
      root: tmpDir,
      demo: false,
      settings: { providers: { codex: { authMode: "api-key", apiKey: "sk-test", model: "gpt-test", protocol: "openai-chat" } } },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body)
        aiCalls.push(body)
        const content = replies[turn++] || replies[replies.length - 1]
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { role: "assistant", content } }] }),
          text: async () => JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }),
        }
      },
      renderModel3d: async (payload) => {
        renderCalls.push(payload)
        const fixed = Boolean(payload.physics?.enabled) && payload.props?.[0]?.grip === "top"
        return {
          atlasPngBytes: pngBytes,
          atlasWidth: 512,
          atlasHeight: 512,
          pages: [{ index: 0, width: 512, height: 512, pngBytes }],
          reviewSheetPngBytes: pngBytes,
          frameWidth: payload.width,
          frameHeight: payload.height,
          anchorX: payload.width / 2,
          anchorY: 40,
          clips: payload.clips.map((c) => ({
            id: c.id,
            name: c.name,
            fps: c.fps,
            duration: 1.0,
            frames: [{ name: c.id + "_000", time: 0, page: 0, x: 4, y: 4, w: 80, h: 160, origW: payload.width, origH: payload.height, offsetX: 100, offsetY: 40 }],
            sockets: { socket_root: [{ time: 0, x: 0, y: 0, rot: 0 }], socket_weapon_r: [{ time: 0, x: 60, y: 180, rot: 35 }] },
          })),
          vfxRegions: (payload.vfx || []).map((v, idx) => ({
            name: v.regionName, page: 0, x: 100 + idx * 90, y: 4, w: 80, h: 80, origW: 80, origH: 80, offsetX: 0, offsetY: 0,
          })),
          diagnostics: {
            physics: {
              ...(payload.physics || {}),
              skirtClusters: 12,
              hairClusters: 8,
              skirtPushFrames: fixed ? 24 : 0,
              maxSkirtPush: fixed ? 0.042 : 0,
              hairPushFrames: fixed ? 16 : 0,
              maxHairPush: fixed ? 0.028 : 0,
            },
            grip: {
              maxHandToHiltGap: fixed ? 0 : 0.06,
              avgBladeThumbAlign: fixed ? 0.99 : 0.08,
            },
            clipping: {
              totalSampledFrames: payload.clips.length * 10,
              weaponGroundClipFrames: fixed ? 0 : 4,
              weaponBodyClipFrames: fixed ? 0 : 2,
              frameEdgeClipFrames: fixed ? 0 : 6,
            },
            perClip: payload.clips.map((c) => ({
              name: c.name,
              frames: 10,
              weaponGroundClipFrames: fixed ? 0 : (c.name === "attack" ? 4 : 0),
              weaponBodyClipFrames: fixed ? 0 : (c.name === "attack" ? 2 : 0),
              frameEdgeClipFrames: fixed ? 0 : 2,
              skirtAntiClipActiveFrames: fixed ? 3 : 0,
              hairAntiClipActiveFrames: fixed ? 2 : 0,
              avgBladeDirY: fixed ? 0.42 : -0.78,
            })),
          },
        }
      },
    })

    await runBlueprint(doc, {
      registry,
      services,
      waitForResume: async (payload) => ({ approved: true, value: payload.value, comment: "双 Agent 互审通过" }),
    })

    // Round 1 (imperfect) + Round 2 (revised & approved) + Final HD export = exactly 3 renders; Rounds 3 & 4 fast-skipped!
    assert.equal(renderCalls.length, 3, "Expected 2 review renders + 1 final HD render (early stop on round 2)")
    assert.equal(aiCalls.length, 3, "Expected B(r1) -> A(r1) -> B(r2 approved), zero wasted calls on rounds 3-4")
    // Verify Round 1 used imperfect draft (physics OFF, offset floating, wrong rotation) and Round 2 + Final HD used fixed palm grip & VFX
    assert.equal(renderCalls[0].shading, "lit")
    assert.equal(renderCalls[0].zoom, 1.32)
    assert.equal(renderCalls[0].physics.enabled, false)
    assert.equal(renderCalls[0].props[0].grip, "bottom")
    assert.deepEqual(renderCalls[0].props[0].rotation, [-85, 0, 0])
    assert.equal(renderCalls[1].shading, "flat2d")
    assert.equal(renderCalls[1].zoom, 0.92)
    assert.equal(renderCalls[1].physics.enabled, true)
    assert.equal(renderCalls[1].physics.skirtCollision, 1.15)
    assert.equal(renderCalls[1].props[0].grip, "top")
    assert.deepEqual(renderCalls[1].props[0].rotation, [0, 0, 0])
    assert.equal(renderCalls[1].generateReviewSheet, true)
    assert.equal(renderCalls[1].clips.length, 10)
    assert.equal(renderCalls[1].vfx.length, 4)
    assert.equal(renderCalls[2].width, 512)
    assert.equal(renderCalls[2].shading, "flat2d")
    assert.equal(renderCalls[2].physics.enabled, true)
    // Verify Reviewer B carried multi-turn memory into Round 2 (turn 3 has >= 4 messages: sys + u1 + a1 + u2)
    assert.ok(aiCalls[2].messages.length >= 4, "Reviewer B must preserve multi-turn memory across rounds")

    const report = JSON.parse(await fs.readFile(path.join(tmpDir, "output/dual-review/final-review-report.json"), "utf8"))
    assert.equal(report.approved, true)
    assert.equal(report.finalScore, 96)
    assert.equal(report.roundsCompleted, 2)
    assert.equal(report.mutualReviewHistory.length, 2)
    assert.deepEqual(report.vfxWarnings, [])
    assert.match(report.reviewContactSheet, /H30116_review_sheet\.png$/)
    assert.equal(report.physicsAndClippingDiagnostics.physics.enabled, true)
    assert.equal(report.physicsAndClippingDiagnostics.grip.maxHandToHiltGap, 0)
    assert.equal(report.physicsAndClippingDiagnostics.clipping.weaponGroundClipFrames, 0)
    assert.equal(report.physicsAndClippingDiagnostics.clipping.weaponBodyClipFrames, 0)
    assert.match(report.mutualReviewHistory[0].rebuttalToReviewer, /skirtCollision=1\.3/)
    assert.match(report.mutualReviewHistory[1].responseToMaker, /认可/)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})
