"use strict"
import * as THREE from "three"
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js"
import { FBXLoader } from "three/addons/loaders/FBXLoader.js"
import { OBJLoader } from "three/addons/loaders/OBJLoader.js"
import { BVHLoader } from "three/addons/loaders/BVHLoader.js"
import { inspectSkeleton, bindExternalClip } from "../../../plugin-web/model3d-retarget.js"
import { sanitizeMultiPartRig } from "../../../plugin-web/model3d-rig-sanitize.js"
import { attachPropsToSkeleton, createSocketProjector, renderVfxSpritesToAtlas } from "../../../plugin-web/model3d-props.js"
import { createModel3DPhysics, clipHasMorphTracks } from "../../../plugin-web/model3d-physics.js"
import { applyCaptureMaterials, enhanceModelTexturesForSharpness, stylizeCanvasToFlat2D } from "../../../plugin-web/model3d-stylize2d.js"
import { pickReviewSampleIndices, buildReviewContactSheetPng } from "./model3d-review-sheet.js"

function toArrayBuffer(bytes) {
  if (bytes instanceof ArrayBuffer) return bytes
  if (ArrayBuffer.isView(bytes)) {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  }
  return new Uint8Array(bytes ?? []).buffer
}

function disposeObject3D(root) {
  if (!root) return
  root.traverse((obj) => {
    if (obj.geometry?.dispose) obj.geometry.dispose()
    const materials = Array.isArray(obj.material) ? obj.material : (obj.material ? [obj.material] : [])
    for (const mat of materials) {
      if (!mat) continue
      for (const value of Object.values(mat)) {
        if (value && typeof value === "object" && value.isTexture && typeof value.dispose === "function") {
          value.dispose()
        }
      }
      if (typeof mat.dispose === "function") mat.dispose()
    }
  })
}

async function parseAssetBytes(asset) {
  const hint = String(asset?.ext || asset?.filename || asset?.name || asset?.path || "").trim()
  const ext = (hint.includes(".") ? hint.split(".").pop() : hint).toLowerCase()
  const buf = toArrayBuffer(asset?.bytes)
  if (ext === "glb" || ext === "gltf") {
    const loader = new GLTFLoader()
    // Keep strict CSP connect-src 'none': decode embedded blob: images via <img> instead of fetch(blob:)
    loader.register((parser) => {
      if (parser.textureLoader?.isImageBitmapLoader) {
        parser.textureLoader = new THREE.TextureLoader(parser.options.manager)
      }
      return { name: "BP_CSP_SAFE_TEXTURE_LOADER" }
    })
    return new Promise((resolve, reject) => {
      loader.parse(buf, "", (gltf) => {
        resolve({ root: gltf.scene || gltf.scenes?.[0] || new THREE.Group(), clips: gltf.animations ?? [] })
      }, reject)
    })
  }
  if (ext === "fbx") {
    const loader = new FBXLoader()
    const group = loader.parse(buf, "")
    return { root: group, clips: group.animations ?? [] }
  }
  if (ext === "obj") {
    const loader = new OBJLoader()
    const group = loader.parse(new TextDecoder().decode(buf))
    return { root: group, clips: [] }
  }
  if (ext === "bvh") {
    const loader = new BVHLoader()
    const parsed = loader.parse(new TextDecoder().decode(buf))
    const group = new THREE.Group()
    if (parsed.skeleton?.bones?.[0]) group.add(parsed.skeleton.bones[0])
    return { root: group, clips: parsed.clip ? [parsed.clip] : [] }
  }
  throw new Error("不支持的 3D/动作格式：." + (ext || "unknown"))
}

function normalizeModel(root) {
  root.updateMatrixWorld(true)
  const box = new THREE.Box3().setFromObject(root)
  if (box.isEmpty()) return { wrapper: root, height: 1.8, radius: 1 }
  const size = new THREE.Vector3()
  box.getSize(size)
  const maxDim = Math.max(size.x, size.y, size.z, 1e-4)
  const scale = maxDim > 20 || maxDim < 0.08 ? 1.8 / maxDim : 1
  const wrapper = new THREE.Group()
  wrapper.add(root)
  if (scale !== 1) wrapper.scale.setScalar(scale)
  wrapper.updateMatrixWorld(true)
  const scaledBox = new THREE.Box3().setFromObject(wrapper)
  const center = new THREE.Vector3()
  const scaledSize = new THREE.Vector3()
  scaledBox.getCenter(center)
  scaledBox.getSize(scaledSize)
  wrapper.position.set(-center.x, -scaledBox.min.y, -center.z)
  wrapper.updateMatrixWorld(true)
  const finalBox = new THREE.Box3().setFromObject(wrapper)
  const sphere = new THREE.Sphere()
  finalBox.getBoundingSphere(sphere)
  return {
    wrapper,
    height: Math.max(0.2, scaledSize.y),
    radius: Math.max(0.2, sphere.radius),
  }
}

function captureRestPose(root) {
  const map = new Map()
  root.traverse((obj) => {
    if (obj.isBone) {
      map.set(obj, { pos: obj.position.clone(), quat: obj.quaternion.clone(), scale: obj.scale.clone() })
    }
  })
  return map
}

function restoreRestPose(root, restMap) {
  for (const [bone, pose] of restMap) {
    bone.position.copy(pose.pos)
    bone.quaternion.copy(pose.quat)
    bone.scale.copy(pose.scale)
  }
  root.updateMatrixWorld(true)
}

function trimCanvasAlpha(canvas, trimAlpha) {
  const origW = canvas.width
  const origH = canvas.height
  if (!trimAlpha) {
    return { cropX: 0, cropY: 0, w: origW, h: origH, origW, origH, offsetX: 0, offsetY: 0 }
  }
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  const data = ctx.getImageData(0, 0, origW, origH).data
  let minX = origW, minY = origH, maxX = -1, maxY = -1
  for (let y = 0; y < origH; y++) {
    const row = y * origW * 4
    for (let x = 0; x < origW; x++) {
      if (data[row + x * 4 + 3] > 6) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return { cropX: 0, cropY: 0, w: 2, h: 2, origW, origH, offsetX: Math.floor(origW / 2), offsetY: Math.floor(origH / 2) }
  }
  minX = Math.max(0, minX - 1)
  minY = Math.max(0, minY - 1)
  maxX = Math.min(origW - 1, maxX + 1)
  maxY = Math.min(origH - 1, maxY + 1)
  const w = maxX - minX + 1
  const h = maxY - minY + 1
  return {
    cropX: minX,
    cropY: minY,
    w,
    h,
    origW,
    origH,
    offsetX: minX,
    // Bottom-origin offset (standard for 2D sprite atlas trim offsets)
    offsetY: origH - 1 - maxY,
  }
}

function canvasToPngBytes(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(async (blob) => {
      if (!blob) { reject(new Error("无法编码图集 PNG")); return }
      resolve(new Uint8Array(await blob.arrayBuffer()))
    }, "image/png")
  })
}

function createStreamingAtlasPacker({ padding = 4, maxPageWidth = 4096, maxPageHeight = 4096 }) {
  const pad = Math.max(1, Math.min(16, Math.round(padding)))
  const pageW = Math.max(512, Math.min(4096, Math.round(maxPageWidth)))
  const pageH = Math.max(512, Math.min(4096, Math.round(maxPageHeight)))
  const activeCanvas = document.createElement("canvas")
  activeCanvas.width = pageW
  activeCanvas.height = pageH
  const activeCtx = activeCanvas.getContext("2d")
  const pages = []

  let pageIndex = 0
  let cursorX = pad
  let cursorY = pad
  let rowH = 0
  let usedW = 0
  let usedH = 0
  let hasFrames = false

  async function flushPage() {
    if (!hasFrames) return
    const outW = Math.min(pageW, Math.max(64, Math.ceil(usedW / 4) * 4))
    const outH = Math.min(pageH, Math.max(64, Math.ceil(usedH / 4) * 4))
    const outCanvas = document.createElement("canvas")
    outCanvas.width = outW
    outCanvas.height = outH
    outCanvas.getContext("2d").drawImage(activeCanvas, 0, 0, outW, outH, 0, 0, outW, outH)
    const pngBytes = await canvasToPngBytes(outCanvas)
    outCanvas.width = 0
    outCanvas.height = 0
    pages.push({ index: pageIndex, width: outW, height: outH, pngBytes })
    activeCtx.clearRect(0, 0, pageW, pageH)
    pageIndex += 1
    cursorX = pad
    cursorY = pad
    rowH = 0
    usedW = 0
    usedH = 0
    hasFrames = false
  }

  return {
    async place(srcCanvas, cropX, cropY, w, h) {
      if (w + pad * 2 > pageW || h + pad * 2 > pageH) {
        throw new Error("单帧尺寸（" + w + "×" + h + "）超过图集单页上限（" + pageW + "×" + pageH + "）")
      }
      if (cursorX + w + pad > pageW) {
        cursorX = pad
        cursorY += rowH + pad
        rowH = 0
      }
      if (cursorY + h + pad > pageH) {
        await flushPage()
      }
      const x = cursorX
      const y = cursorY
      activeCtx.drawImage(srcCanvas, cropX, cropY, w, h, x, y, w, h)
      cursorX += w + pad
      if (h > rowH) rowH = h
      if (x + w + pad > usedW) usedW = x + w + pad
      if (y + h + pad > usedH) usedH = y + h + pad
      hasFrames = true
      return { page: pageIndex, x, y }
    },
    async finish() {
      await flushPage()
      activeCanvas.width = 0
      activeCanvas.height = 0
      return pages
    },
    dispose() {
      activeCanvas.width = 0
      activeCanvas.height = 0
    },
  }
}

function createClippingInspector(skelInfo, propTips, charH) {
  const bMap = skelInfo?.boneByKey ?? new Map()
  const headBone = bMap.get("head") ?? null
  const torsoBones = [bMap.get("spine"), bMap.get("spine1"), bMap.get("spine2")].filter(Boolean)
  const vBase = new THREE.Vector3(), vTip = new THREE.Vector3(), vSample = new THREE.Vector3(), vBone = new THREE.Vector3()
  const vPalm = new THREE.Vector3(), vBladeDir = new THREE.Vector3(), vThumb = new THREE.Vector3(), qPalm = new THREE.Quaternion()
  const headR = charH * 0.135
  const torsoR = charH * 0.095
  const floorY = -charH * 0.02

  return function sampleFrame() {
    let groundClip = false
    let bodyClip = false
    let bladeDirY = null
    let handToHiltGap = 0
    let thumbAlign = null
    if (!propTips || !propTips.size) return { groundClip, bodyClip, bladeDirY, handToHiltGap, thumbAlign }

    for (const entry of propTips.values()) {
      if (!entry?.base || !entry?.tip) continue
      entry.base.getWorldPosition(vBase)
      entry.tip.getWorldPosition(vTip)
      const segLen = Math.max(1e-4, vBase.distanceTo(vTip))
      vBladeDir.subVectors(vTip, vBase).divideScalar(segLen)
      bladeDirY = Number(vBladeDir.y.toFixed(3))
      if (entry.palm) {
        entry.palm.getWorldPosition(vPalm)
        const gap = vBase.distanceTo(vPalm) / Math.max(0.01, charH)
        if (gap > handToHiltGap) handToHiltGap = gap
        entry.palm.getWorldQuaternion(qPalm)
        vThumb.set(0, 1, 0).applyQuaternion(qPalm).normalize()
        thumbAlign = Number(vBladeDir.dot(vThumb).toFixed(3))
      }
      for (const t of [0.25, 0.5, 0.75, 1.0]) {
        vSample.lerpVectors(vBase, vTip, t)
        if (vSample.y < floorY) groundClip = true
        if (t >= 0.4) {
          if (headBone) {
            headBone.getWorldPosition(vBone)
            if (vSample.distanceTo(vBone) < headR) bodyClip = true
          }
          for (let k = 0; k < torsoBones.length; k++) {
            torsoBones[k].getWorldPosition(vBone)
            if (vSample.distanceTo(vBone) < torsoR) bodyClip = true
          }
        }
      }
    }
    return { groundClip, bodyClip, bladeDirY, handToHiltGap: Number(handToHiltGap.toFixed(4)), thumbAlign }
  }
}

export async function renderModel3dSequence(payload = {}) {
  const frameW = Math.min(1024, Math.max(64, Math.round(Number(payload.width) || 384)))
  const frameH = Math.min(1024, Math.max(64, Math.round(Number(payload.height) || 384)))
  const yawRad = ((Number.isFinite(payload.yawDeg) ? Number(payload.yawDeg) : 90) * Math.PI) / 180
  const pitchRad = ((Number.isFinite(payload.pitchDeg) ? Number(payload.pitchDeg) : 8) * Math.PI) / 180
  const zoom = Math.min(4, Math.max(0.25, Number(payload.zoom) || 1))
  const shading = String(payload.shading || (payload.unlit === false ? "lit" : "unlit")).toLowerCase()
  const outlineMode = String(payload.outlineMode || "").trim().toLowerCase()
  const outlineWidth = Number.isFinite(Number(payload.outlineWidth)) ? Number(payload.outlineWidth) : 0
  const outlineColor = String(payload.outlineColor || "#24191e")
  const interiorInk = Number.isFinite(Number(payload.interiorInk)) ? Number(payload.interiorInk) : undefined
  const flatness = Number.isFinite(Number(payload.flatness)) ? Number(payload.flatness) : undefined
  const sharpen = Number.isFinite(Number(payload.sharpen)) ? Number(payload.sharpen) : undefined
  const flipX = payload.flipX === true
  const padding = Number.isFinite(payload.padding) ? Number(payload.padding) : 4
  const maxAtlasSize = Number(payload.maxAtlasSize) || 4096
  const trimAlpha = payload.trimAlpha !== false

  const ssaa = Math.max(frameW, frameH) <= 512 ? 2 : (Math.max(frameW, frameH) <= 768 ? 1.5 : 1)
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
  renderer.setPixelRatio(ssaa)
  renderer.setSize(frameW, frameH, false)
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.toneMapping = shading === "lit" ? (THREE.NeutralToneMapping ?? THREE.NoToneMapping) : THREE.NoToneMapping
  renderer.toneMappingExposure = 1.0
  renderer.setClearColor(0x000000, 0)

  const scene = new THREE.Scene()
  const hemi = new THREE.HemisphereLight(0xffffff, shading === "toon" ? 0xcbd5f0 : 0x3b4054, shading === "toon" ? 1.85 : 1.55)
  hemi.position.set(0, 6, 0)
  scene.add(hemi)
  const keyLight = new THREE.DirectionalLight(0xffffff, shading === "toon" ? 1.05 : 1.35)
  keyLight.position.set(2.8, 4.8, 4.5)
  scene.add(keyLight)
  const fillLight = new THREE.DirectionalLight(0xdce8ff, shading === "toon" ? 0.55 : 0.75)
  fillLight.position.set(-3.2, 2.8, -3.5)
  scene.add(fillLight)

  let modelWrapper = null
  let customMaterials = []
  let customTextures = []
  let packer = null
  try {
    const parsedModel = await parseAssetBytes(payload.model)
    const modelRoot = parsedModel.root
    const norm = normalizeModel(modelRoot)
    modelWrapper = norm.wrapper
    scene.add(modelWrapper)

    const rigSanitize = sanitizeMultiPartRig(modelRoot)
    const skelInfo = inspectSkeleton(modelRoot)
    const { propTips } = await attachPropsToSkeleton(modelRoot, skelInfo, payload.props, parseAssetBytes, norm.height)
    const restMap = captureRestPose(modelRoot)
    const lockRootXZ = payload.lockRootXZ !== false
    const restWrapPos = modelWrapper.position.clone()
    const restHipsW = new THREE.Vector3()
    const curHipsW = new THREE.Vector3()
    const hasHipsLock = Boolean(lockRootXZ && skelInfo.hipsBone)
    if (hasHipsLock) {
      modelWrapper.updateMatrixWorld(true)
      skelInfo.hipsBone.getWorldPosition(restHipsW)
    }
    const centerRootXZ = () => {
      modelWrapper.position.x = restWrapPos.x
      modelWrapper.position.z = restWrapPos.z
      if (!hasHipsLock) { modelRoot.updateMatrixWorld(true); return }
      modelWrapper.updateMatrixWorld(true)
      skelInfo.hipsBone.getWorldPosition(curHipsW)
      modelWrapper.position.x = restWrapPos.x - (curHipsW.x - restHipsW.x)
      modelWrapper.position.z = restWrapPos.z - (curHipsW.z - restHipsW.z)
      modelWrapper.updateMatrixWorld(true)
    }
    const applied = applyCaptureMaterials(modelRoot, shading)
    customMaterials = applied.materials
    customTextures = applied.textures
    enhanceModelTexturesForSharpness(modelRoot, renderer)

    // Frame with orthographic camera oriented relative to character's detected forward facing direction
    const up = new THREE.Vector3(0, 1, 0)
    const fwd = (skelInfo.forwardDir ?? new THREE.Vector3(0, 0, 1)).clone().setY(0)
    if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, 1)
    fwd.normalize()
    // Negative yaw around +Y places camera on character's right for +90 deg so character faces screen-right
    const horizDir = fwd.clone().applyAxisAngle(up, -yawRad).normalize()
    const dist = Math.max(4, norm.radius * 4.5)
    const targetY = norm.height * 0.56
    const camPos = new THREE.Vector3(
      horizDir.x * dist * Math.cos(pitchRad),
      targetY + dist * Math.sin(pitchRad),
      horizDir.z * dist * Math.cos(pitchRad),
    )
    const halfH = (norm.height * 0.78) / zoom
    const aspect = frameW / frameH
    const camera = new THREE.OrthographicCamera(-halfH * aspect, halfH * aspect, halfH, -halfH, 0.05, dist * 4)
    camera.position.copy(camPos)
    camera.lookAt(0, targetY, 0)
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()

    // Compute exact foot-ground anchor (world origin 0,0,0) in frame pixel coordinates (bottom-left origin)
    const footNdc = new THREE.Vector3(0, 0, 0).project(camera)
    const anchorX = Math.round(((footNdc.x + 1) * 0.5) * frameW)
    const anchorY = Math.round(((footNdc.y + 1) * 0.5) * frameH)

    const scratchCanvas = document.createElement("canvas")
    scratchCanvas.width = frameW
    scratchCanvas.height = frameH
    const scratchCtx = scratchCanvas.getContext("2d", { willReadFrequently: true })

    const mixer = new THREE.AnimationMixer(modelRoot)
    const physics = createModel3DPhysics(modelRoot, { partRoles: rigSanitize.partRoles })
    const rawPhys = payload.physics && typeof payload.physics === "object" ? payload.physics : {}
    const physicsOpts = {
      enabled: rawPhys.enabled !== false,
      clothStrength: Number.isFinite(Number(rawPhys.clothStrength)) ? Number(rawPhys.clothStrength) : 1.0,
      hairStrength: Number.isFinite(Number(rawPhys.hairStrength)) ? Number(rawPhys.hairStrength) : 1.0,
      skirtCollision: Number.isFinite(Number(rawPhys.skirtCollision)) ? Number(rawPhys.skirtCollision) : 1.0,
      hairCollision: Number.isFinite(Number(rawPhys.hairCollision)) ? Number(rawPhys.hairCollision) : 1.0,
      smoothPasses: Number.isFinite(Number(rawPhys.smoothPasses)) ? Number(rawPhys.smoothPasses) : 3,
    }
    const inspectClipping = createClippingInspector(skelInfo, propTips, norm.height)
    const exportSockets = payload.exportSockets !== false
    const socketProjector = exportSockets && skelInfo.bones.length
      ? createSocketProjector(skelInfo, camera, frameW, frameH, anchorX, anchorY, flipX, propTips)
      : null
    let clipSpecs = Array.isArray(payload.clips) && payload.clips.length
      ? payload.clips
      : [{ id: "idle", name: "idle", bytes: null, embeddedIndex: parsedModel.clips?.length ? 0 : -1, fps: 12, maxFrames: 1 }]
    if (
      clipSpecs.length === 1 &&
      !clipSpecs[0].bytes &&
      !clipSpecs[0].embeddedClipName &&
      !(clipSpecs[0].embeddedIndex >= 0) &&
      parsedModel.clips?.length > 1
    ) {
      clipSpecs = parsedModel.clips.map((c, idx) => ({
        id: String(c.name || "anim_" + idx).replace(/[^a-zA-Z0-9_-]+/g, "_"),
        name: String(c.name || "anim_" + idx),
        bytes: null,
        embeddedIndex: idx,
        embeddedClipName: c.name || "",
        fps: clipSpecs[0].fps || 16,
        maxFrames: clipSpecs[0].maxFrames || 64,
        events: clipSpecs[0].events || [],
      }))
    }

    const pageLimit = Math.min(4096, Math.max(1024, maxAtlasSize))
    const maxPageW = clipSpecs.length <= 4 ? Math.min(2048, pageLimit) : pageLimit
    packer = createStreamingAtlasPacker({ padding, maxPageWidth: maxPageW, maxPageHeight: pageLimit })

    const clips = []
    const warnings = []
    const clipDiagnostics = []
    const wantReviewSheet = payload.generateReviewSheet === true
    const reviewRows = []
    const vfxCanvases = wantReviewSheet ? new Map() : null
    let maxHandToHiltGap = 0
    let thumbAlignSum = 0
    let thumbAlignCount = 0
    const wantReviewIdxSet = new Set()
    if (wantReviewSheet) {
      const priorityRe = /^(stand|idle|run|walk|attack|action1a|action1b|action1c|action2)/i
      clipSpecs.forEach((s, idx) => { if (priorityRe.test(String(s.name || s.id || "")) && wantReviewIdxSet.size < 6) wantReviewIdxSet.add(idx) })
      clipSpecs.forEach((_, idx) => { if (wantReviewIdxSet.size < 6) wantReviewIdxSet.add(idx) })
    }
    let totalSampledFrames = 0
    let totalWeaponGroundClip = 0
    let totalWeaponBodyClip = 0
    let totalFrameEdgeClip = 0
    let totalSkirtPushFrames = 0
    let maxSkirtPush = 0
    let totalHairPushFrames = 0
    let maxHairPush = 0

    const captureCurrentFrame = async (frameName, time) => {
      renderer.clear()
      renderer.render(scene, camera)
      scratchCtx.save()
      scratchCtx.clearRect(0, 0, frameW, frameH)
      scratchCtx.imageSmoothingEnabled = true
      scratchCtx.imageSmoothingQuality = "high"
      if (flipX) {
        scratchCtx.translate(frameW, 0)
        scratchCtx.scale(-1, 1)
      }
      scratchCtx.drawImage(renderer.domElement, 0, 0, frameW, frameH)
      scratchCtx.restore()
      stylizeCanvasToFlat2D(scratchCtx, frameW, frameH, { shading, outlineMode, outlineWidth, outlineColor, interiorInk, flatness, sharpen })
      const trim = trimCanvasAlpha(scratchCanvas, trimAlpha)
      const edgeClipped = trim.cropX <= 1 || trim.cropY <= 1 || (trim.cropX + trim.w) >= frameW - 1 || (trim.cropY + trim.h) >= frameH - 1
      const placed = await packer.place(scratchCanvas, trim.cropX, trim.cropY, trim.w, trim.h)
      return {
        frame: {
          name: frameName,
          time: Number(time.toFixed(4)),
          page: placed.page,
          x: placed.x,
          y: placed.y,
          w: trim.w,
          h: trim.h,
          origW: trim.origW,
          origH: trim.origH,
          offsetX: trim.offsetX,
          offsetY: trim.offsetY,
        },
        edgeClipped,
      }
    }

    for (let clipIdx = 0; clipIdx < clipSpecs.length; clipIdx++) {
      const spec = clipSpecs[clipIdx]
      restoreRestPose(modelRoot, restMap)
      modelWrapper.position.copy(restWrapPos)
      physics?.reset()
      let boundClip = null
      if (spec.bytes && spec.ext) {
        try {
          const parsedAnim = await parseAssetBytes({ ext: spec.ext, bytes: spec.bytes })
          const srcClip = parsedAnim.clips?.[0]
          if (srcClip) {
            const bound = bindExternalClip(modelRoot, parsedAnim.root, srcClip, {
              mode: spec.retargetMode || "auto",
              name: spec.name || spec.id,
            })
            boundClip = bound.clip
          }
          disposeObject3D(parsedAnim.root)
        } catch (clipError) {
          warnings.push("动作「" + (spec.name || spec.id) + "」解析失败，已跳过：" + (clipError?.message || String(clipError)))
          continue
        }
      } else if (spec.embeddedClipName && Array.isArray(parsedModel.clips) && parsedModel.clips.length) {
        const want = String(spec.embeddedClipName).trim().toLowerCase()
        boundClip = parsedModel.clips.find((c) => String(c.name || "").trim().toLowerCase() === want)
          || parsedModel.clips.find((c) => String(c.name || "").trim().toLowerCase().includes(want))
          || parsedModel.clips[0]
      } else if (spec.embeddedIndex >= 0 && parsedModel.clips?.[spec.embeddedIndex]) {
        boundClip = parsedModel.clips[spec.embeddedIndex]
      } else if (!spec.bytes && parsedModel.clips?.length) {
        const want = String(spec.name || spec.id || "").trim().toLowerCase()
        boundClip = parsedModel.clips.find((c) => String(c.name || "").trim().toLowerCase() === want) || parsedModel.clips[0]
      }

      const fps = Math.min(60, Math.max(1, Number(spec.fps) || 16))
      const maxFrames = Math.min(360, Math.max(1, Math.round(Number(spec.maxFrames) || 120)))
      const framesMeta = []
      const socketTracks = {}
      const recordSockets = (t) => {
        if (!socketProjector) return
        const snap = socketProjector.sample(t)
        for (const [key, sample] of Object.entries(snap)) {
          if (!socketTracks[key]) socketTracks[key] = []
          socketTracks[key].push(sample)
        }
      }

      if (!boundClip || boundClip.duration <= 1e-4) {
        modelRoot.updateMatrixWorld(true)
        recordSockets(0)
        const captured = await captureCurrentFrame(spec.id + "_000", 0)
        framesMeta.push(captured.frame)
        clips.push({ id: spec.id, name: spec.name || spec.id, fps, duration: Number((1 / fps).toFixed(4)), frames: framesMeta, sockets: socketTracks })
        continue
      }

      const startT = Math.max(0, Math.min(boundClip.duration, Number(spec.startTime) || 0))
      const endT = spec.endTime !== null && Number.isFinite(spec.endTime)
        ? Math.max(startT + 1e-3, Math.min(boundClip.duration, Number(spec.endTime)))
        : boundClip.duration
      const span = Math.max(1e-3, endT - startT)
      const frameCount = Math.min(maxFrames, Math.max(2, Math.round(span * fps)))
      const actualFps = frameCount / span

      const action = mixer.clipAction(boundClip)
      action.reset()
      action.setLoop(THREE.LoopRepeat, Infinity)
      action.play()

      const useRealtimePhysics = Boolean(physics && physicsOpts.enabled && !clipHasMorphTracks(boundClip))
      const stepDt = 1 / Math.max(8, actualFps)
      if (useRealtimePhysics) {
        const preFrames = Math.min(6, frameCount)
        for (let w = preFrames; w > 0; w--) {
          const preT = ((frameCount - w) / frameCount) * span
          mixer.setTime(startT + preT)
          centerRootXZ()
          physics.step(stepDt, physicsOpts)
        }
      } else if (physics && !physicsOpts.enabled) {
        physics.restoreRestVertices()
      }

      let clipGroundClip = 0, clipBodyClip = 0, clipEdgeClip = 0, clipSkirtPush = 0, clipHairPush = 0
      let bladeDirYSum = 0, bladeDirYCount = 0
      const resolvedEvents = (Array.isArray(spec.events) ? spec.events : []).map((ev) => {
        let t = 0
        if (Number.isFinite(Number(ev?.time))) t = Number(ev.time)
        else if (Number.isFinite(Number(ev?.progress))) t = Number(ev.progress) * span
        else if (Number.isFinite(Number(ev?.frame))) t = (Number(ev.frame) / Math.max(1, frameCount)) * span
        return { name: String(ev?.name || ""), time: Math.max(0, Math.min(span, t)) }
      })
      const reviewPickSet = wantReviewIdxSet.has(clipIdx)
        ? new Set(pickReviewSampleIndices(frameCount, span, resolvedEvents))
        : null
      const hitEventTimes = resolvedEvents.filter((e) => /hit|slash/i.test(e.name)).map((e) => e.time)
      const rowFrames = reviewPickSet ? [] : null

      for (let i = 0; i < frameCount; i++) {
        const relTime = (i / frameCount) * span
        mixer.setTime(startT + relTime)
        centerRootXZ()
        const pStats = useRealtimePhysics ? physics.step(stepDt, physicsOpts) : null
        if (pStats) {
          if (pStats.skirtPushCount > 0) { clipSkirtPush++; totalSkirtPushFrames++; if (pStats.skirtMaxPush > maxSkirtPush) maxSkirtPush = pStats.skirtMaxPush }
          if (pStats.hairPushCount > 0) { clipHairPush++; totalHairPushFrames++; if (pStats.hairMaxPush > maxHairPush) maxHairPush = pStats.hairMaxPush }
        }
        const cStats = inspectClipping()
        if (cStats.groundClip) { clipGroundClip++; totalWeaponGroundClip++ }
        if (cStats.bodyClip) { clipBodyClip++; totalWeaponBodyClip++ }
        if (cStats.bladeDirY !== null) { bladeDirYSum += cStats.bladeDirY; bladeDirYCount++ }
        if (cStats.handToHiltGap > maxHandToHiltGap) maxHandToHiltGap = cStats.handToHiltGap
        if (cStats.thumbAlign !== null) { thumbAlignSum += cStats.thumbAlign; thumbAlignCount++ }
        const snap = socketProjector ? socketProjector.sample(relTime) : null
        if (snap) {
          for (const [key, sample] of Object.entries(snap)) {
            if (!socketTracks[key]) socketTracks[key] = []
            socketTracks[key].push(sample)
          }
        }
        const fName = spec.id + "_" + String(i).padStart(3, "0")
        const captured = await captureCurrentFrame(fName, relTime)
        if (captured.edgeClipped) { clipEdgeClip++; totalFrameEdgeClip++ }
        if (reviewPickSet && reviewPickSet.has(i)) {
          const clone = document.createElement("canvas")
          clone.width = frameW
          clone.height = frameH
          clone.getContext("2d").drawImage(scratchCanvas, 0, 0)
          const frameDt = span / Math.max(1, frameCount)
          const isHit = hitEventTimes.some((ht) => Math.abs(relTime - ht) <= frameDt * 0.75)
          rowFrames.push({ canvas: clone, relTime, sockets: snap || {}, isHit })
        }
        totalSampledFrames++
        framesMeta.push(captured.frame)
      }
      if (rowFrames && rowFrames.length) {
        reviewRows.push({ name: spec.name || spec.id, duration: span, events: resolvedEvents, frames: rowFrames })
      }

      clipDiagnostics.push({
        name: spec.name || spec.id,
        frames: frameCount,
        weaponGroundClipFrames: clipGroundClip,
        weaponBodyClipFrames: clipBodyClip,
        frameEdgeClipFrames: clipEdgeClip,
        skirtAntiClipActiveFrames: clipSkirtPush,
        hairAntiClipActiveFrames: clipHairPush,
        avgBladeDirY: bladeDirYCount ? Number((bladeDirYSum / bladeDirYCount).toFixed(2)) : null,
      })

      action.stop()
      mixer.uncacheAction(boundClip)
      clips.push({
        id: spec.id,
        name: spec.name || spec.id,
        fps: Number(actualFps.toFixed(3)),
        duration: Number(span.toFixed(4)),
        frames: framesMeta,
        sockets: socketTracks,
      })

      // Yield briefly between clips so UI stays responsive on large 60+ animation batches
      if ((clipIdx + 1) % 3 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }

    const vfxRegions = await renderVfxSpritesToAtlas(payload.vfx, packer, vfxCanvases)
    const pages = await packer.finish()
    if (!pages.length) {
      throw new Error("未能渲染出任何有效帧，请检查 3D 模型或动作文件格式")
    }
    let reviewSheetPngBytes = null
    if (wantReviewSheet && reviewRows.length) {
      reviewSheetPngBytes = await buildReviewContactSheetPng({
        rows: reviewRows,
        vfxLayers: Array.isArray(payload.vfxLayers) ? payload.vfxLayers : [],
        vfxCanvases: vfxCanvases || new Map(),
        frameW,
        frameH,
        anchorX,
        anchorY,
        flipX,
        tileSize: Math.min(256, Math.max(192, frameW)),
      })
    }
    for (const r of reviewRows) for (const f of r.frames || []) { f.canvas.width = 0; f.canvas.height = 0 }
    if (vfxCanvases) for (const c of vfxCanvases.values()) { c.width = 0; c.height = 0 }
    scratchCanvas.width = 0
    scratchCanvas.height = 0

    const physSummary = physics ? physics.summary() : { meshes: 0, skirtClusters: 0, hairClusters: 0 }
    return {
      atlasPngBytes: pages[0].pngBytes,
      atlasWidth: pages[0].width,
      atlasHeight: pages[0].height,
      pages,
      ...(reviewSheetPngBytes ? { reviewSheetPngBytes } : {}),
      frameWidth: frameW,
      frameHeight: frameH,
      anchorX: flipX ? frameW - anchorX : anchorX,
      anchorY,
      clips,
      vfxRegions,
      warnings,
      diagnostics: {
        physics: {
          ...physicsOpts,
          skirtClusters: physSummary.skirtClusters,
          hairClusters: physSummary.hairClusters,
          skirtPushFrames: totalSkirtPushFrames,
          maxSkirtPush,
          hairPushFrames: totalHairPushFrames,
          maxHairPush,
        },
        grip: {
          maxHandToHiltGap: Number(maxHandToHiltGap.toFixed(4)),
          avgBladeThumbAlign: thumbAlignCount ? Number((thumbAlignSum / thumbAlignCount).toFixed(3)) : null,
        },
        clipping: {
          totalSampledFrames,
          weaponGroundClipFrames: totalWeaponGroundClip,
          weaponBodyClipFrames: totalWeaponBodyClip,
          frameEdgeClipFrames: totalFrameEdgeClip,
        },
        perClip: clipDiagnostics,
      },
    }
  } finally {
    packer?.dispose?.()
    for (const mat of customMaterials) mat?.dispose?.()
    for (const tex of customTextures) tex?.dispose?.()
    if (modelWrapper) disposeObject3D(modelWrapper)
    renderer.dispose()
  }
}
