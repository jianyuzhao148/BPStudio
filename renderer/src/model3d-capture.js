"use strict"
import * as THREE from "three"
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js"
import { FBXLoader } from "three/addons/loaders/FBXLoader.js"
import { OBJLoader } from "three/addons/loaders/OBJLoader.js"
import { BVHLoader } from "three/addons/loaders/BVHLoader.js"
import { inspectSkeleton, bindExternalClip } from "./model3d-retarget.js"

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

function applyUnlitMaterials(root) {
  const created = []
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return
    const convert = (mat) => {
      const basic = new THREE.MeshBasicMaterial({
        color: mat.color ? mat.color.clone() : new THREE.Color(0xffffff),
        map: mat.map ?? null,
        alphaMap: mat.alphaMap ?? null,
        transparent: Boolean(mat.transparent),
        opacity: typeof mat.opacity === "number" ? mat.opacity : 1,
        alphaTest: typeof mat.alphaTest === "number" ? mat.alphaTest : 0,
        side: mat.side ?? THREE.FrontSide,
        vertexColors: Boolean(mat.vertexColors),
      })
      created.push(basic)
      return basic
    }
    obj.material = Array.isArray(obj.material) ? obj.material.map(convert) : convert(obj.material)
  })
  return created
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

export async function renderModel3dSequence(payload = {}) {
  const frameW = Math.min(1024, Math.max(64, Math.round(Number(payload.width) || 384)))
  const frameH = Math.min(1024, Math.max(64, Math.round(Number(payload.height) || 384)))
  const yawRad = ((Number.isFinite(payload.yawDeg) ? Number(payload.yawDeg) : 90) * Math.PI) / 180
  const pitchRad = ((Number.isFinite(payload.pitchDeg) ? Number(payload.pitchDeg) : 8) * Math.PI) / 180
  const zoom = Math.min(4, Math.max(0.25, Number(payload.zoom) || 1))
  const unlit = payload.unlit !== false
  const flipX = payload.flipX === true
  const padding = Number.isFinite(payload.padding) ? Number(payload.padding) : 4
  const maxAtlasSize = Number(payload.maxAtlasSize) || 4096
  const trimAlpha = payload.trimAlpha !== false

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true })
  renderer.setPixelRatio(1)
  renderer.setSize(frameW, frameH, false)
  renderer.outputColorSpace = THREE.SRGBColorSpace
  renderer.toneMapping = THREE.NeutralToneMapping ?? THREE.NoToneMapping
  renderer.toneMappingExposure = 1.0
  renderer.setClearColor(0x000000, 0)

  const scene = new THREE.Scene()
  const hemi = new THREE.HemisphereLight(0xffffff, 0x3b4054, 1.55)
  hemi.position.set(0, 6, 0)
  scene.add(hemi)
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.35)
  keyLight.position.set(2.8, 4.8, 4.5)
  scene.add(keyLight)
  const fillLight = new THREE.DirectionalLight(0xdce8ff, 0.75)
  fillLight.position.set(-3.2, 2.8, -3.5)
  scene.add(fillLight)

  let modelWrapper = null
  let unlitMats = []
  let packer = null
  try {
    const parsedModel = await parseAssetBytes(payload.model)
    const modelRoot = parsedModel.root
    const norm = normalizeModel(modelRoot)
    modelWrapper = norm.wrapper
    scene.add(modelWrapper)

    const skelInfo = inspectSkeleton(modelRoot)
    const restMap = captureRestPose(modelRoot)
    if (unlit) unlitMats = applyUnlitMaterials(modelRoot)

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
    const clipSpecs = Array.isArray(payload.clips) && payload.clips.length
      ? payload.clips
      : [{ id: "idle", name: "idle", bytes: null, embeddedIndex: parsedModel.clips?.length ? 0 : -1, fps: 12, maxFrames: 1 }]

    const pageLimit = Math.min(4096, Math.max(1024, maxAtlasSize))
    const maxPageW = clipSpecs.length <= 4 ? Math.min(2048, pageLimit) : pageLimit
    packer = createStreamingAtlasPacker({ padding, maxPageWidth: maxPageW, maxPageHeight: pageLimit })

    const clips = []
    const warnings = []

    const captureCurrentFrame = async (frameName, time) => {
      renderer.clear()
      renderer.render(scene, camera)
      scratchCtx.save()
      scratchCtx.clearRect(0, 0, frameW, frameH)
      if (flipX) {
        scratchCtx.translate(frameW, 0)
        scratchCtx.scale(-1, 1)
      }
      scratchCtx.drawImage(renderer.domElement, 0, 0, frameW, frameH)
      scratchCtx.restore()
      const trim = trimCanvasAlpha(scratchCanvas, trimAlpha)
      const placed = await packer.place(scratchCanvas, trim.cropX, trim.cropY, trim.w, trim.h)
      return {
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
      }
    }

    for (let clipIdx = 0; clipIdx < clipSpecs.length; clipIdx++) {
      const spec = clipSpecs[clipIdx]
      restoreRestPose(modelRoot, restMap)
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
      } else if (spec.embeddedIndex >= 0 && parsedModel.clips?.[spec.embeddedIndex]) {
        boundClip = parsedModel.clips[spec.embeddedIndex]
      }

      const fps = Math.min(60, Math.max(1, Number(spec.fps) || 16))
      const maxFrames = Math.min(360, Math.max(1, Math.round(Number(spec.maxFrames) || 120)))
      const framesMeta = []

      if (!boundClip || boundClip.duration <= 1e-4) {
        framesMeta.push(await captureCurrentFrame(spec.id + "_000", 0))
        clips.push({ id: spec.id, name: spec.name || spec.id, fps, duration: Number((1 / fps).toFixed(4)), frames: framesMeta })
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

      for (let i = 0; i < frameCount; i++) {
        const relTime = (i / frameCount) * span
        mixer.setTime(startT + relTime)
        modelRoot.updateMatrixWorld(true)
        const fName = spec.id + "_" + String(i).padStart(3, "0")
        framesMeta.push(await captureCurrentFrame(fName, relTime))
      }

      action.stop()
      mixer.uncacheAction(boundClip)
      clips.push({
        id: spec.id,
        name: spec.name || spec.id,
        fps: Number(actualFps.toFixed(3)),
        duration: Number(span.toFixed(4)),
        frames: framesMeta,
      })

      // Yield briefly between clips so UI stays responsive on large 60+ animation batches
      if ((clipIdx + 1) % 3 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }

    const pages = await packer.finish()
    if (!pages.length) {
      throw new Error("未能渲染出任何有效帧，请检查 3D 模型或动作文件格式")
    }
    scratchCanvas.width = 0
    scratchCanvas.height = 0

    return {
      atlasPngBytes: pages[0].pngBytes,
      atlasWidth: pages[0].width,
      atlasHeight: pages[0].height,
      pages,
      frameWidth: frameW,
      frameHeight: frameH,
      anchorX: flipX ? frameW - anchorX : anchorX,
      anchorY,
      clips,
      warnings,
    }
  } finally {
    packer?.dispose?.()
    for (const mat of unlitMats) mat?.dispose?.()
    if (modelWrapper) disposeObject3D(modelWrapper)
    renderer.dispose()
  }
}
