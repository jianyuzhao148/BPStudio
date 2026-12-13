"use strict"
import * as THREE from "three"

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function parseHexColor(raw, fallback = [36, 25, 30]) {
  const clean = String(raw ?? "").trim().replace(/^#/, "")
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ]
  }
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ]
  }
  return fallback
}

function createToonGradientTexture() {
  // Bright 2-band anime cel ramp (clean soft shadow step, zero dark muddy 3D falloff)
  const data = new Uint8Array([
    198, 198, 198, 255,
    255, 255, 255, 255,
    255, 255, 255, 255,
  ])
  const tex = new THREE.DataTexture(data, 3, 1, THREE.RGBAFormat)
  tex.minFilter = THREE.NearestFilter
  tex.magFilter = THREE.NearestFilter
  tex.generateMipmaps = false
  tex.needsUpdate = true
  return tex
}

export function applyCaptureMaterials(root, shading = "unlit") {
  const mode = String(shading || "unlit").toLowerCase()
  if (mode === "lit") return { materials: [], textures: [] }

  const createdMats = []
  const createdTex = []
  const gradientMap = mode === "toon" ? createToonGradientTexture() : null
  if (gradientMap) createdTex.push(gradientMap)

  const convert = (mat) => {
    if (!mat) return mat
    if (mode === "toon") {
      const toon = new THREE.MeshToonMaterial({
        color: mat.color ? mat.color.clone() : new THREE.Color(0xffffff),
        map: mat.map ?? null,
        alphaMap: mat.alphaMap ?? null,
        gradientMap,
        transparent: Boolean(mat.transparent),
        opacity: typeof mat.opacity === "number" ? mat.opacity : 1,
        alphaTest: typeof mat.alphaTest === "number" ? mat.alphaTest : 0,
        side: mat.side ?? THREE.FrontSide,
        vertexColors: Boolean(mat.vertexColors),
      })
      createdMats.push(toon)
      return toon
    }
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
    createdMats.push(basic)
    return basic
  }

  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return
    obj.material = Array.isArray(obj.material) ? obj.material.map(convert) : convert(obj.material)
  })
  return { materials: createdMats, textures: createdTex }
}

export function enhanceModelTexturesForSharpness(root, renderer) {
  if (!root || !renderer?.capabilities?.getMaxAnisotropy) return
  const maxAniso = Math.min(16, Math.max(1, renderer.capabilities.getMaxAnisotropy()))
  const seen = new Set()
  const boost = (tex) => {
    if (!tex || seen.has(tex)) return
    seen.add(tex)
    tex.anisotropy = maxAniso
    if (tex.generateMipmaps !== false) {
      tex.minFilter = THREE.LinearMipmapLinearFilter
      tex.magFilter = THREE.LinearFilter
    }
    tex.needsUpdate = true
  }
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material]
    for (const m of mats) {
      if (!m) continue
      boost(m.map)
      boost(m.normalMap)
      boost(m.roughnessMap)
      boost(m.metalnessMap)
      boost(m.emissiveMap)
    }
  })
}

function bilateralFlatPass(src, dst, w, h, x0, y0, x1, y1, sigmaColor) {
  // Tight 3-tap separable edge-preserving filter: removes JPEG/3D clay speckles without blurring 1-2px eyes & gold trim
  const mid = new Uint8ClampedArray(src.length)
  mid.set(src)
  dst.set(src)
  const inv2Sigma2 = 1 / (2 * sigmaColor * sigmaColor)
  const lut = new Float32Array(1024)
  for (let i = 0; i < 1024; i++) {
    lut[i] = Math.exp(-(i * 64) * inv2Sigma2)
  }

  // Horizontal 3-tap pass: src -> mid
  for (let y = y0; y <= y1; y++) {
    const row = y * w * 4
    for (let x = x0; x <= x1; x++) {
      const idx = row + x * 4
      if (src[idx + 3] < 16) continue
      const cr = src[idx], cg = src[idx + 1], cb = src[idx + 2]
      let sr = cr, sg = cg, sb = cb, sw = 1.0
      for (let d = -1; d <= 1; d += 2) {
        const nx = x + d
        if (nx < 0 || nx >= w) continue
        const ni = row + nx * 4
        if (src[ni + 3] < 96) continue
        const dr = src[ni] - cr, dg = src[ni + 1] - cg, db = src[ni + 2] - cb
        const bin = (dr * dr + dg * dg + db * db) >> 6
        const wt = 0.62 * (bin < 1024 ? lut[bin] : 0)
        sr += src[ni] * wt; sg += src[ni + 1] * wt; sb += src[ni + 2] * wt; sw += wt
      }
      const invW = 1 / sw
      mid[idx] = Math.round(sr * invW)
      mid[idx + 1] = Math.round(sg * invW)
      mid[idx + 2] = Math.round(sb * invW)
    }
  }

  // Vertical 3-tap pass: mid -> dst
  for (let y = y0; y <= y1; y++) {
    const row = y * w * 4
    for (let x = x0; x <= x1; x++) {
      const idx = row + x * 4
      if (mid[idx + 3] < 16) continue
      const cr = mid[idx], cg = mid[idx + 1], cb = mid[idx + 2]
      let sr = cr, sg = cg, sb = cb, sw = 1.0
      for (let d = -1; d <= 1; d += 2) {
        const ny = y + d
        if (ny < 0 || ny >= h) continue
        const ni = (ny * w + x) * 4
        if (mid[ni + 3] < 96) continue
        const dr = mid[ni] - cr, dg = mid[ni + 1] - cg, db = mid[ni + 2] - cb
        const bin = (dr * dr + dg * dg + db * db) >> 6
        const wt = 0.62 * (bin < 1024 ? lut[bin] : 0)
        sr += mid[ni] * wt; sg += mid[ni + 1] * wt; sb += mid[ni + 2] * wt; sw += wt
      }
      const invW = 1 / sw
      dst[idx] = Math.round(sr * invW)
      dst[idx + 1] = Math.round(sg * invW)
      dst[idx + 2] = Math.round(sb * invW)
    }
  }
}

function unsharpMaskPass(work, w, h, x0, y0, x1, y1, amount) {
  if (amount <= 0.01) return
  const snap = new Uint8ClampedArray(work)
  const stride = w * 4
  const gain = amount * 1.15
  const yStart = Math.max(1, y0)
  const yEnd = Math.min(h - 2, y1)
  const xStart = Math.max(1, x0)
  const xEnd = Math.min(w - 2, x1)

  for (let y = yStart; y <= yEnd; y++) {
    const row = y * stride
    for (let x = xStart; x <= xEnd; x++) {
      const i = row + x * 4
      if (snap[i + 3] < 200) continue
      // Only sharpen interior pixels with opaque 4-neighbors to prevent transparent-edge dark halos
      const l = i - 4, r = i + 4, u = i - stride, d = i + stride
      if (snap[l + 3] < 180 || snap[r + 3] < 180 || snap[u + 3] < 180 || snap[d + 3] < 180) continue
      const ul = u - 4, ur = u + 4, dl = d - 4, dr = d + 4
      for (let c = 0; c < 3; c++) {
        const center = snap[i + c]
        const blur = (
          center * 4
          + (snap[l + c] + snap[r + c] + snap[u + c] + snap[d + c]) * 2
          + snap[ul + c] + snap[ur + c] + snap[dl + c] + snap[dr + c]
        ) * 0.0625
        const diff = center - blur
        if (Math.abs(diff) <= 1.8) continue
        const boost = clamp(diff * gain, -42, 42)
        work[i + c] = clamp(Math.round(center + boost), 0, 255)
      }
    }
  }
}

export function stylizeCanvasToFlat2D(ctx, w, h, options = {}) {
  const mode = String(options.shading || "unlit").toLowerCase()
  const flatness = clamp(Number(options.flatness ?? (mode === "flat2d" ? 0.72 : mode === "toon" ? 0.45 : 0)), 0, 1)
  const rawOutlineWidth = clamp(Number(options.outlineWidth ?? 0), 0, 6)
  const rawOutlineMode = String(options.outlineMode || "").trim().toLowerCase()
  const outlineMode = (rawOutlineMode === "none" || rawOutlineMode === "outer" || rawOutlineMode === "both" || rawOutlineMode === "tinted")
    ? rawOutlineMode
    : (rawOutlineWidth > 0.05 ? "both" : "none")

  const outlineWidth = outlineMode === "none" ? 0 : rawOutlineWidth
  const tintedOutline = outlineMode === "tinted"
  const wantsInterior = outlineMode === "both" || outlineMode === "tinted"
  const defaultInterior = mode === "flat2d" ? 0.24 : mode === "toon" ? 0.18 : 0.16
  const interiorInk = wantsInterior
    ? clamp(Number(options.interiorInk ?? defaultInterior), 0, 1)
    : 0
  const sharpen = clamp(Number(options.sharpen ?? (mode === "flat2d" || mode === "toon" ? 0.55 : 0.25)), 0, 1.5)
  if (flatness <= 0.01 && outlineWidth <= 0.05 && interiorInk <= 0.01 && sharpen <= 0.01) return

  const img = ctx.getImageData(0, 0, w, h)
  const data = img.data

  // Find tight opaque bounding box to keep pixel processing fast (~1-2ms per frame)
  let minX = w, minY = h, maxX = -1, maxY = -1
  for (let y = 0; y < h; y++) {
    const row = y * w * 4
    for (let x = 0; x < w; x++) {
      if (data[row + x * 4 + 3] > 8) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < minX) return

  const pad = Math.ceil(outlineWidth) + 2
  const x0 = Math.max(0, minX - pad)
  const y0 = Math.max(0, minY - pad)
  const x1 = Math.min(w - 1, maxX + pad)
  const y1 = Math.min(h - 1, maxY + pad)

  // 1. Light single-pass 3-tap micro-bilateral filter cleans JPEG/clay noise while preserving 1-2px eyes & gold trim
  let work = data
  if (flatness > 0.08) {
    const tmp = new Uint8ClampedArray(data.length)
    const sigmaC = 13 + flatness * 12
    bilateralFlatPass(data, tmp, w, h, x0, y0, x1, y1, sigmaC)
    data.set(tmp)
    work = data
  }

  // 2. Lift muddy 3D shadows + boost anime vibrancy + soft cel luminance stepping
  if (flatness > 0.01) {
    const lift = flatness * 16
    const satBoost = 1 + flatness * 0.20
    const contrast = 1 + flatness * 0.06
    const stepCount = Math.max(5, Math.round(12 - flatness * 6)) // 6..12 soft tonal bands
    const stepMix = flatness * 0.42

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = (y * w + x) * 4
        if (work[i + 3] < 8) continue
        let r = work[i], g = work[i + 1], b = work[i + 2]
        // Lift deep baked AO without blowing out highlights
        const lum = 0.299 * r + 0.587 * g + 0.114 * b
        const shadowFactor = 1 - clamp(lum / 210, 0, 1)
        r += lift * shadowFactor
        g += lift * shadowFactor
        b += lift * shadowFactor

        // Gentle contrast around midtone + saturation boost for clean 2D game color readability
        const lum2 = 0.299 * r + 0.587 * g + 0.114 * b
        r = lum2 + (r - lum2) * satBoost
        g = lum2 + (g - lum2) * satBoost
        b = lum2 + (b - lum2) * satBoost
        r = 128 + (r - 128) * contrast
        g = 128 + (g - 128) * contrast
        b = 128 + (b - 128) * contrast

        // Soft cel luminance quantization flattens spherical 3D shading gradients into clean anime planes
        if (stepMix > 0.01 && lum2 > 8) {
          const normL = clamp(lum2 / 255, 0, 1)
          const qL = Math.round(normL * stepCount) / stepCount
          const targetL = (normL * (1 - stepMix) + qL * stepMix) * 255
          const ratio = clamp(targetL / Math.max(1, lum2), 0.72, 1.32)
          r *= ratio; g *= ratio; b *= ratio
        }

        work[i] = clamp(Math.round(r), 0, 255)
        work[i + 1] = clamp(Math.round(g), 0, 255)
        work[i + 2] = clamp(Math.round(b), 0, 255)
      }
    }
  }

  // 2b. Edge-aware anime Unsharp Mask restores razor-sharp eyes, hair locks, and clothing embroidery
  if (sharpen > 0.01) {
    unsharpMaskPass(work, w, h, x0, y0, x1, y1, sharpen)
  }

  // 3. Subtle interior anime ink crease accent along strong color boundaries
  if (interiorInk > 0.01) {
    const snap = new Uint8ClampedArray(work)
    const [ir, ig, ib] = parseHexColor(options.outlineColor, [36, 25, 30])
    for (let y = Math.max(1, y0); y <= Math.min(h - 2, y1); y++) {
      for (let x = Math.max(1, x0); x <= Math.min(w - 2, x1); x++) {
        const i = (y * w + x) * 4
        if (snap[i + 3] < 200) continue
        const l = i - 4, r = i + 4, u = i - w * 4, d = i + w * 4
        if (snap[l + 3] < 180 || snap[r + 3] < 180 || snap[u + 3] < 180 || snap[d + 3] < 180) continue
        const gx = Math.abs(snap[r] - snap[l]) + Math.abs(snap[r + 1] - snap[l + 1]) + Math.abs(snap[r + 2] - snap[l + 2])
        const gy = Math.abs(snap[d] - snap[u]) + Math.abs(snap[d + 1] - snap[u + 1]) + Math.abs(snap[d + 2] - snap[u + 2])
        const edge = Math.hypot(gx, gy)
        if (edge > 105) {
          const t = clamp(((edge - 105) / 240) * interiorInk, 0, 0.5)
          const tr = tintedOutline ? Math.round(snap[i] * 0.28 + ir * 0.35) : ir
          const tg = tintedOutline ? Math.round(snap[i + 1] * 0.26 + ig * 0.35) : ig
          const tb = tintedOutline ? Math.round(snap[i + 2] * 0.30 + ib * 0.35) : ib
          work[i] = Math.round(snap[i] * (1 - t) + tr * t)
          work[i + 1] = Math.round(snap[i + 1] * (1 - t) + tg * t)
          work[i + 2] = Math.round(snap[i + 2] * (1 - t) + tb * t)
        }
      }
    }
  }

  // 4. Crisp anti-aliased Euclidean 2D anime ink silhouette outline (solid or adaptive tinted ink)
  if (outlineWidth > 0.05) {
    const [or, og, ob] = parseHexColor(options.outlineColor, [36, 25, 30])
    const rad = Math.ceil(outlineWidth + 1)
    const rad2 = (outlineWidth + 0.85) * (outlineWidth + 0.85)
    const snap = new Uint8ClampedArray(work)

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = (y * w + x) * 4
        const curA = snap[i + 3]
        if (curA >= 245) continue

        let minD2 = 1e9
        let nearIdx = -1
        for (let dy = -rad; dy <= rad; dy++) {
          const ny = y + dy
          if (ny < 0 || ny >= h) continue
          const row = ny * w * 4
          for (let dx = -rad; dx <= rad; dx++) {
            const nx = x + dx
            if (nx < 0 || nx >= w) continue
            const d2 = dx * dx + dy * dy
            if (d2 > rad2 || d2 >= minD2) continue
            const ni = row + nx * 4
            if (snap[ni + 3] >= 128) {
              minD2 = d2
              nearIdx = ni
            }
          }
        }
        if (minD2 < 1e9) {
          const dist = Math.sqrt(minD2)
          const outAlpha = clamp(outlineWidth + 0.55 - dist, 0, 1)
          if (outAlpha > 0.01) {
            let lr = or, lg = og, lb = ob
            if (tintedOutline && nearIdx >= 0) {
              lr = clamp(Math.round(snap[nearIdx] * 0.28 + or * 0.24), 0, 255)
              lg = clamp(Math.round(snap[nearIdx + 1] * 0.25 + og * 0.24), 0, 255)
              lb = clamp(Math.round(snap[nearIdx + 2] * 0.30 + ob * 0.24), 0, 255)
            }
            // Composite foreground pixel OVER the ink outline so semi-transparent anti-aliased borders stay silky
            const fgA = curA / 255
            const bgA = outAlpha
            const finalA = fgA + bgA * (1 - fgA)
            if (finalA > 1e-4) {
              work[i] = Math.round((snap[i] * fgA + lr * bgA * (1 - fgA)) / finalA)
              work[i + 1] = Math.round((snap[i + 1] * fgA + lg * bgA * (1 - fgA)) / finalA)
              work[i + 2] = Math.round((snap[i + 2] * fgA + lb * bgA * (1 - fgA)) / finalA)
              work[i + 3] = clamp(Math.round(finalA * 255), 0, 255)
            }
          }
        }
      }
    }
  }

  ctx.putImageData(img, 0, 0)
}

function ensureSmoothNormalAttribute(geometry) {
  if (!geometry?.attributes?.position) return null
  if (geometry.attributes.aSmoothNormal) return geometry.attributes.aSmoothNormal
  if (!geometry.attributes.normal) geometry.computeVertexNormals()
  const pos = geometry.attributes.position
  const norm = geometry.attributes.normal
  const count = pos.count
  const buckets = new Map()
  const sums = []
  const ids = new Int32Array(count)
  for (let i = 0; i < count; i++) {
    const key = Math.round(pos.getX(i) * 1000) + "," + Math.round(pos.getY(i) * 1000) + "," + Math.round(pos.getZ(i) * 1000)
    let id = buckets.get(key)
    if (id === undefined) {
      id = sums.length / 3
      buckets.set(key, id)
      sums.push(norm.getX(i), norm.getY(i), norm.getZ(i))
    } else {
      sums[id * 3] += norm.getX(i)
      sums[id * 3 + 1] += norm.getY(i)
      sums[id * 3 + 2] += norm.getZ(i)
    }
    ids[i] = id
  }
  const smooth = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) {
    const b = ids[i] * 3
    const nx = sums[b], ny = sums[b + 1], nz = sums[b + 2]
    const len = Math.hypot(nx, ny, nz) || 1
    smooth[i * 3] = nx / len
    smooth[i * 3 + 1] = ny / len
    smooth[i * 3 + 2] = nz / len
  }
  const attr = new THREE.BufferAttribute(smooth, 3)
  geometry.setAttribute("aSmoothNormal", attr)
  return attr
}

export function createModel3dOutlineOverlay(modelRoot, options = {}) {
  const uniforms = {
    uOutlinePx: { value: clamp(Number(options.widthPx ?? 2.2), 0.5, 6) },
    uViewport: { value: new THREE.Vector2(640, 480) },
  }
  const [r, g, b] = parseHexColor(options.color, [36, 25, 30])
  const outlineMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(r / 255, g / 255, b / 255),
    side: THREE.BackSide,
    depthWrite: true,
    toneMapped: false,
  })
  outlineMat.customProgramCacheKey = () => "bp_smooth_outline_v1"
  outlineMat.onBeforeCompile = (shader) => {
    shader.uniforms.uOutlinePx = uniforms.uOutlinePx
    shader.uniforms.uViewport = uniforms.uViewport
    shader.vertexShader = shader.vertexShader
      .replace(
        "void main() {",
        "attribute vec3 aSmoothNormal;\nuniform float uOutlinePx;\nuniform vec2 uViewport;\nvoid main() {",
      )
      .replace(
        "#include <project_vertex>",
        [
          "#include <project_vertex>",
          "vec3 oSmooth = aSmoothNormal;",
          "#ifdef USE_SKINNING",
          "  oSmooth = vec4( skinMatrix * vec4( oSmooth, 0.0 ) ).xyz;",
          "#endif",
          "vec3 oViewNorm = normalize( ( modelViewMatrix * vec4( oSmooth, 0.0 ) ).xyz );",
          "vec4 oClipNorm = projectionMatrix * vec4( oViewNorm, 0.0 );",
          "vec2 oClipDir = length( oClipNorm.xy ) > 1e-5 ? normalize( oClipNorm.xy ) : vec2( 0.0 );",
          "gl_Position.xy += oClipDir * ( uOutlinePx * 2.0 / max( uViewport, vec2( 1.0 ) ) ) * gl_Position.w;",
        ].join("\n"),
      )
  }

  const hullPairs = []
  const targets = []
  modelRoot.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry?.attributes?.position || obj.userData?.__bpOutlineHull) return
    targets.push(obj)
  })
  for (const src of targets) {
    ensureSmoothNormalAttribute(src.geometry)
    let hull
    if (src.isSkinnedMesh && src.skeleton) {
      hull = new THREE.SkinnedMesh(src.geometry, outlineMat)
      hull.bindMode = src.bindMode
      hull.bind(src.skeleton, src.bindMatrix.clone())
      hull.bindMatrixInverse.copy(src.bindMatrixInverse)
    } else {
      hull = new THREE.Mesh(src.geometry, outlineMat)
    }
    if (Array.isArray(src.morphTargetInfluences)) {
      hull.morphTargetDictionary = src.morphTargetDictionary
      hull.morphTargetInfluences = src.morphTargetInfluences
    }
    hull.name = (src.name || "mesh") + "__outline"
    hull.userData.__bpOutlineHull = true
    hull.frustumCulled = src.frustumCulled
    hull.renderOrder = -1
    hull.visible = options.visible === true
    if (src.parent) {
      hull.position.copy(src.position)
      hull.quaternion.copy(src.quaternion)
      hull.scale.copy(src.scale)
      src.parent.add(hull)
    }
    hullPairs.push({ src, hull })
  }

  return {
    setVisible(flag) {
      const show = Boolean(flag)
      for (const { hull } of hullPairs) hull.visible = show
    },
    setViewport(w, h) {
      uniforms.uViewport.value.set(Math.max(1, Number(w) || 1), Math.max(1, Number(h) || 1))
    },
    setStyle({ color, widthPx } = {}) {
      if (color) {
        const [cr, cg, cb] = parseHexColor(color, [36, 25, 30])
        outlineMat.color.setRGB(cr / 255, cg / 255, cb / 255)
      }
      if (Number.isFinite(Number(widthPx))) {
        uniforms.uOutlinePx.value = clamp(Number(widthPx), 0.5, 6)
      }
    },
    dispose() {
      for (const { hull } of hullPairs) hull.removeFromParent()
      hullPairs.length = 0
      outlineMat.dispose()
    },
  }
}
