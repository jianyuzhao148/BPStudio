"use strict"
import * as THREE from "three"
import { normalizeBoneKey } from "./model3d-retarget.js"

const DEG2RAD = Math.PI / 180
const RAD2DEG = 180 / Math.PI

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function parseHexRgb(raw, fallback = [255, 216, 102]) {
  const clean = String(raw ?? "").trim().replace(/^#/, "")
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)]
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

function rgbaStr(r, g, b, a) {
  return "rgba(" + clamp(Math.round(r), 0, 255) + "," + clamp(Math.round(g), 0, 255) + "," + clamp(Math.round(b), 0, 255) + "," + clamp(a, 0, 1).toFixed(3) + ")"
}

function resolvePropBone(skelInfo, rawBone) {
  const key = normalizeBoneKey(rawBone || "righthand")
  const bMap = skelInfo?.boneByKey
  if (!bMap) return null
  if (bMap.has(key)) return bMap.get(key)
  if (key === "rightweapon" || key === "weaponr") return bMap.get("righthand") ?? bMap.get("rightforearm") ?? null
  if (key === "leftweapon" || key === "weaponl") return bMap.get("lefthand") ?? bMap.get("leftforearm") ?? null
  return bMap.get("righthand") ?? bMap.get("hips") ?? skelInfo.bones?.[0] ?? null
}

function parseVec3(raw, fallback = [0, 0, 0]) {
  if (Array.isArray(raw) && raw.length >= 3) {
    return [Number(raw[0]) || 0, Number(raw[1]) || 0, Number(raw[2]) || 0]
  }
  if (typeof raw === "string" && raw.trim()) {
    const nums = raw.split(/[,\s]+/).map(Number).filter(Number.isFinite)
    if (nums.length >= 3) return [nums[0], nums[1], nums[2]]
  }
  return fallback
}

function computeHandGripMount(skelInfo, bone, charHeight) {
  const boneKey = normalizeBoneKey(bone?.name || "")
  const isRight = boneKey === "righthand" || boneKey === "rightweapon" || boneKey === "weaponr"
  const isLeft = boneKey === "lefthand" || boneKey === "leftweapon" || boneKey === "weaponl"
  if (!isRight && !isLeft) {
    return { palmLocal: new THREE.Vector3(), localQuat: new THREE.Quaternion(), isHand: false }
  }

  const bMap = skelInfo?.boneByKey ?? new Map()
  const boneWorldPos = bone.getWorldPosition(new THREE.Vector3())
  const boneWorldQuat = bone.getWorldQuaternion(new THREE.Quaternion())
  const boneWorldInv = bone.matrixWorld.clone().invert()

  // 1. Auto-locate palm center in bone local space so weapon hilt sits inside the hand, not the wrist
  let palmLocal = null
  const prefix = isRight ? "righthand" : "lefthand"
  const knuckle = bMap.get(prefix + "middle1") ?? bMap.get(prefix + "index1") ?? bMap.get(prefix + "ring1")
  if (knuckle) {
    const kWorld = knuckle.getWorldPosition(new THREE.Vector3())
    palmLocal = kWorld.applyMatrix4(boneWorldInv).multiplyScalar(0.58)
  } else if (Array.isArray(skelInfo?.skinnedMeshes)) {
    const tmp = new THREE.Vector3()
    const sum = new THREE.Vector3()
    let minY = Infinity, maxY = -Infinity, cnt = 0
    for (const mesh of skelInfo.skinnedMeshes) {
      const skel = mesh?.skeleton
      const posAttr = mesh?.geometry?.attributes?.position
      const idxAttr = mesh?.geometry?.attributes?.skinIndex
      const wgtAttr = mesh?.geometry?.attributes?.skinWeight
      if (!skel || !posAttr || !idxAttr || !wgtAttr) continue
      const jIdx = skel.bones.indexOf(bone)
      if (jIdx < 0) continue
      for (let v = 0; v < posAttr.count; v++) {
        let w = 0
        if (idxAttr.getX(v) === jIdx) w += wgtAttr.getX(v)
        if (idxAttr.getY(v) === jIdx) w += wgtAttr.getY(v)
        if (idxAttr.getZ(v) === jIdx) w += wgtAttr.getZ(v)
        if (idxAttr.getW(v) === jIdx) w += wgtAttr.getW(v)
        if (w < 0.45) continue
        tmp.fromBufferAttribute(posAttr, v).applyMatrix4(mesh.matrixWorld).applyMatrix4(boneWorldInv)
        sum.add(tmp)
        if (tmp.y < minY) minY = tmp.y
        if (tmp.y > maxY) maxY = tmp.y
        cnt++
      }
    }
    if (cnt >= 8 && Number.isFinite(minY) && maxY > minY) {
      sum.divideScalar(cnt)
      palmLocal = new THREE.Vector3(sum.x, minY + (maxY - minY) * 0.46, sum.z)
    }
  }
  if (!palmLocal) {
    const s = bone.getWorldScale(new THREE.Vector3())
    const avgS = Math.max(1e-4, (Math.abs(s.x) + Math.abs(s.y) + Math.abs(s.z)) / 3)
    palmLocal = new THREE.Vector3(0, (charHeight * 0.038) / avgS, 0)
  }

  // 2. Canonical forehand sword basis in world space:
  //    +Y_grip = thumbW (blade extends out thumb side — matches Mixamo Sword & Shield mocap)
  //    +Z_grip = fingerW (cutting edge faces knuckles / striking direction along forearm->hand)
  //    +X_grip = flatW = thumbW x fingerW (right-handed flat blade side)
  const forearm = bMap.get(isRight ? "rightforearm" : "leftforearm")
  const fingerW = new THREE.Vector3(isRight ? -1 : 1, 0, 0)
  if (forearm) {
    const fPos = forearm.getWorldPosition(new THREE.Vector3())
    const delta = boneWorldPos.clone().sub(fPos)
    if (delta.lengthSq() > 1e-8) fingerW.copy(delta).normalize()
  }
  const fwd = (skelInfo?.forwardDir ? skelInfo.forwardDir.clone() : new THREE.Vector3(0, 0, 1)).normalize()
  const thumbW = fwd.clone().addScaledVector(fingerW, -fwd.dot(fingerW))
  if (thumbW.lengthSq() < 1e-6) thumbW.set(0, 1, 0).addScaledVector(fingerW, -fingerW.y)
  thumbW.normalize()
  const flatW = new THREE.Vector3().crossVectors(thumbW, fingerW).normalize()
  const orthoFingerW = new THREE.Vector3().crossVectors(flatW, thumbW).normalize()
  const basisMat = new THREE.Matrix4().makeBasis(flatW, thumbW, orthoFingerW)
  const worldGripQuat = new THREE.Quaternion().setFromRotationMatrix(basisMat)
  const localQuat = boneWorldQuat.clone().invert().multiply(worldGripQuat)
  return { palmLocal, localQuat, isHand: true }
}

export async function attachPropsToSkeleton(modelRoot, skelInfo, props, parseAssetBytes, charHeight = 1.8) {
  const attached = []
  const propTips = new Map()
  if (!Array.isArray(props) || !props.length || !modelRoot || !skelInfo?.bones?.length) {
    return { attached, propTips }
  }

  modelRoot.updateMatrixWorld(true)
  const boneScaleVec = new THREE.Vector3()

  for (let i = 0; i < props.length; i++) {
    const spec = props[i]
    if (!spec?.bytes || !spec?.ext) continue
    const bone = resolvePropBone(skelInfo, spec.bone || "righthand")
    if (!bone) continue

    const parsed = await parseAssetBytes({ ext: spec.ext, bytes: spec.bytes })
    const propRoot = parsed?.root
    if (!propRoot) continue

    propRoot.updateMatrixWorld(true)
    const box = new THREE.Box3().setFromObject(propRoot)
    const size = new THREE.Vector3()
    const center = new THREE.Vector3()
    if (!box.isEmpty()) {
      box.getSize(size)
      box.getCenter(center)
    } else {
      size.set(0.2, 1, 0.2)
    }

    // Align longest geometric axis of the weapon to +Y so grip / shaft / tip conventions stay universal
    const gripMount = computeHandGripMount(skelInfo, bone, charHeight)
    const palmMount = new THREE.Group()
    palmMount.name = "__bp_prop_palm_" + i
    palmMount.position.copy(gripMount.palmLocal)
    palmMount.quaternion.copy(gripMount.localQuat)

    const holder = new THREE.Group()
    holder.name = "__bp_prop_" + i
    const alignGroup = new THREE.Group()
    let majorLen = size.y
    if (size.x >= size.y && size.x >= size.z) {
      majorLen = size.x
      alignGroup.rotation.z = Math.PI * 0.5
    } else if (size.z >= size.y && size.z >= size.x) {
      majorLen = size.z
      alignGroup.rotation.x = -Math.PI * 0.5
    }
    propRoot.position.set(-center.x, -center.y, -center.z)
    alignGroup.add(propRoot)

    // Recompute aligned bounds; "top" flips the aligned major axis 180 deg so the handle lands at bottom and blade tip always points +Y
    const grip = String(spec.grip || "bottom").toLowerCase()
    const flipGroup = new THREE.Group()
    flipGroup.add(alignGroup)
    if (grip === "top") flipGroup.rotation.z = Math.PI
    flipGroup.updateMatrixWorld(true)
    const aBox = new THREE.Box3().setFromObject(flipGroup)
    const aSize = new THREE.Vector3()
    aBox.getSize(aSize)
    const heightSpan = Math.max(1e-4, aSize.y || majorLen)
    let gripY = aBox.min.y + heightSpan * 0.14 // sword / hammer / wand hilt near grip end
    if (grip === "middle" || grip === "staff") gripY = aBox.min.y + heightSpan * 0.45
    else if (grip === "center" || grip === "orb" || grip === "shield") gripY = (aBox.min.y + aBox.max.y) * 0.5
    flipGroup.position.y -= gripY

    // Normalize weapon length relative to character height and compensate for parent bone world scale
    const desiredScale = clamp(Number(spec.scale) || 0.68, 0.05, 4.0)
    const normFactor = (charHeight * desiredScale) / heightSpan
    bone.getWorldScale(boneScaleVec)
    const parentScale = Math.max(1e-4, (Math.abs(boneScaleVec.x) + Math.abs(boneScaleVec.y) + Math.abs(boneScaleVec.z)) / 3)
    const localScale = normFactor / parentScale

    const rotDeg = parseVec3(spec.rotation, [0, 0, 0])
    const offNorm = parseVec3(spec.offset, [0, 0, 0])
    holder.scale.setScalar(localScale)
    holder.rotation.set(rotDeg[0] * DEG2RAD, rotDeg[1] * DEG2RAD, rotDeg[2] * DEG2RAD)
    holder.position.set(
      (offNorm[0] * charHeight) / parentScale,
      (offNorm[1] * charHeight) / parentScale,
      (offNorm[2] * charHeight) / parentScale,
    )
    holder.add(flipGroup)

    // Place invisible tip marker at weapon's distal end (+Y top) for exact 2D Spine VFX socket tracking
    const tipMarker = new THREE.Object3D()
    tipMarker.name = "__bp_prop_tip_" + i
    tipMarker.position.set(0, aBox.max.y - gripY, 0)
    holder.add(tipMarker)

    palmMount.add(holder)
    bone.add(palmMount)
    const boneKey = normalizeBoneKey(bone.name)
    const slotKey = boneKey.includes("left") ? "socket_weapon_l" : "socket_weapon_r"
    propTips.set(slotKey, { base: holder, tip: tipMarker, palm: palmMount, bone, isHand: gripMount.isHand })
    attached.push({ holder, palmMount, root: propRoot, bone, slotKey })
  }

  modelRoot.updateMatrixWorld(true)
  return { attached, propTips }
}

export async function loadAndAttachPreviewProps(modelRoot, skelInfo, props, readFile, parseAssetBytes, charHeight, isDisposed) {
  if (!Array.isArray(props) || !props.length || !skelInfo?.bones?.length) return null
  const loaded = []
  for (const spec of props) {
    if (!spec?.path) continue
    const raw = await readFile(spec.path).catch(() => null)
    if (isDisposed?.()) return null
    if (raw?.bytes) loaded.push({ ...spec, ext: raw.ext || "glb", bytes: raw.bytes })
  }
  if (!loaded.length) return null
  return attachPropsToSkeleton(modelRoot, skelInfo, loaded, parseAssetBytes, charHeight)
}

export function createSocketProjector(skelInfo, camera, frameW, frameH, anchorX, anchorY, flipX, propTips) {
  const bMap = skelInfo?.boneByKey ?? new Map()
  const vA = new THREE.Vector3()
  const vB = new THREE.Vector3()
  const effectiveAnchorX = flipX ? frameW - anchorX : anchorX

  function projectPoint(worldPos) {
    vA.copy(worldPos).project(camera)
    let px = ((vA.x + 1) * 0.5) * frameW
    const py = ((vA.y + 1) * 0.5) * frameH
    if (flipX) px = frameW - px
    return { x: Number((px - effectiveAnchorX).toFixed(2)), y: Number((py - anchorY).toFixed(2)) }
  }

  function projectSocket(originObj, dirEndObj, fallbackParentObj) {
    if (!originObj) return null
    originObj.getWorldPosition(vA)
    const p0 = projectPoint(vA)
    let rot = 0
    if (dirEndObj) {
      dirEndObj.getWorldPosition(vB)
      const p1 = projectPoint(vB)
      const dx = p1.x - p0.x
      const dy = p1.y - p0.y
      if (dx * dx + dy * dy > 1.5) rot = Math.atan2(dy, dx) * RAD2DEG
    } else if (fallbackParentObj) {
      fallbackParentObj.getWorldPosition(vB)
      const pParent = projectPoint(vB)
      const dx = p0.x - pParent.x
      const dy = p0.y - pParent.y
      if (dx * dx + dy * dy > 1.5) rot = Math.atan2(dy, dx) * RAD2DEG
    }
    return { x: p0.x, y: p0.y, rot: Number(rot.toFixed(2)) }
  }

  const rHand = bMap.get("righthand") ?? bMap.get("rightforearm")
  const rFore = bMap.get("rightforearm") ?? bMap.get("rightarm")
  const lHand = bMap.get("lefthand") ?? bMap.get("leftforearm")
  const lFore = bMap.get("leftforearm") ?? bMap.get("leftarm")
  const head = bMap.get("head") ?? bMap.get("neck")
  const neck = bMap.get("neck") ?? bMap.get("spine2")
  const rProp = propTips?.get("socket_weapon_r") ?? null
  const lProp = propTips?.get("socket_weapon_l") ?? null

  return {
    sample(time) {
      const t = Number(Math.max(0, Number(time) || 0).toFixed(4))
      const out = { socket_root: { time: t, x: 0, y: 0, rot: 0 } }
      const hr = projectSocket(rProp?.palm ?? rHand, null, rFore)
      if (hr) out.socket_hand_r = { time: t, ...hr }
      const hl = projectSocket(lProp?.palm ?? lHand, null, lFore)
      if (hl) out.socket_hand_l = { time: t, ...hl }
      const hd = projectSocket(head, null, neck)
      if (hd) out.socket_head = { time: t, ...hd }

      if (rProp) {
        const tip = projectSocket(rProp.tip, null, rProp.base)
        if (tip) out.socket_weapon_r = { time: t, ...tip }
      } else if (hr) {
        // Default virtual weapon tip extends gently beyond right hand along forearm vector
        const rad = hr.rot * DEG2RAD
        const ext = Math.round(frameH * 0.085)
        out.socket_weapon_r = {
          time: t,
          x: Number((hr.x + Math.cos(rad) * ext).toFixed(2)),
          y: Number((hr.y + Math.sin(rad) * ext).toFixed(2)),
          rot: hr.rot,
        }
      }
      if (lProp) {
        const tipL = projectSocket(lProp.tip, null, lProp.base)
        if (tipL) out.socket_weapon_l = { time: t, ...tipL }
      }
      return out
    },
  }
}

function paintProceduralVfx(ctx, size, preset, hexColor) {
  const [r, g, b] = parseHexRgb(hexColor, [255, 216, 102])
  const cx = size * 0.5
  const cy = size * 0.5
  const R = size * 0.44
  ctx.clearRect(0, 0, size, size)

  if (preset === "glow") {
    // Refined jewel-like star glint (tight halo + crisp razor rays, never a muddy solid circle)
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 0.62)
    grad.addColorStop(0, "rgba(255,255,255,0.96)")
    grad.addColorStop(0.24, rgbaStr(Math.min(255, r + 70), Math.min(255, g + 70), Math.min(255, b + 70), 0.72))
    grad.addColorStop(0.58, rgbaStr(r, g, b, 0.24))
    grad.addColorStop(1, rgbaStr(r, g, b, 0))
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, size, size)
    ctx.save()
    ctx.translate(cx, cy)
    for (let k = 0; k < 4; k++) {
      ctx.rotate(Math.PI * 0.25)
      const primary = k % 2 === 0
      const len = primary ? R * 0.96 : R * 0.48
      const wid = primary ? R * 0.042 : R * 0.026
      const sg = ctx.createLinearGradient(-len, 0, len, 0)
      sg.addColorStop(0, rgbaStr(r, g, b, 0))
      sg.addColorStop(0.38, rgbaStr(Math.min(255, r + 50), Math.min(255, g + 50), Math.min(255, b + 50), primary ? 0.82 : 0.5))
      sg.addColorStop(0.5, "rgba(255,255,255,0.98)")
      sg.addColorStop(0.62, rgbaStr(Math.min(255, r + 50), Math.min(255, g + 50), Math.min(255, b + 50), primary ? 0.82 : 0.5))
      sg.addColorStop(1, rgbaStr(r, g, b, 0))
      ctx.fillStyle = sg
      ctx.beginPath()
      ctx.moveTo(-len, 0)
      ctx.quadraticCurveTo(0, -wid, len, 0)
      ctx.quadraticCurveTo(0, wid, -len, 0)
      ctx.fill()
    }
    ctx.restore()
    return
  }

  if (preset === "orb") {
    // Floating luminous anime crystal artifact (opaque core + glossy highlight + outer halo ring)
    const halo = ctx.createRadialGradient(cx, cy, R * 0.35, cx, cy, R)
    halo.addColorStop(0, rgbaStr(r, g, b, 0.65))
    halo.addColorStop(0.6, rgbaStr(r, g, b, 0.25))
    halo.addColorStop(1, rgbaStr(r, g, b, 0))
    ctx.fillStyle = halo
    ctx.fillRect(0, 0, size, size)

    const coreR = R * 0.52
    const core = ctx.createRadialGradient(cx - coreR * 0.28, cy - coreR * 0.3, coreR * 0.08, cx, cy, coreR)
    core.addColorStop(0, "rgba(255,255,255,1)")
    core.addColorStop(0.38, rgbaStr(Math.min(255, r + 50), Math.min(255, g + 50), Math.min(255, b + 50), 1))
    core.addColorStop(0.85, rgbaStr(r * 0.78, g * 0.78, b * 0.78, 1))
    core.addColorStop(1, rgbaStr(r * 0.32, g * 0.32, b * 0.32, 1))
    ctx.fillStyle = core
    ctx.beginPath()
    ctx.arc(cx, cy, coreR, 0, Math.PI * 2)
    ctx.fill()

    // Crisp golden orbit ring + specular glint
    ctx.strokeStyle = rgbaStr(255, 255, 255, 0.85)
    ctx.lineWidth = Math.max(2, size * 0.022)
    ctx.beginPath()
    ctx.ellipse(cx, cy, R * 0.78, R * 0.28, -0.35, 0, Math.PI * 2)
    ctx.stroke()
    ctx.fillStyle = "rgba(255,255,255,0.95)"
    ctx.beginPath()
    ctx.ellipse(cx - coreR * 0.3, cy - coreR * 0.32, coreR * 0.2, coreR * 0.12, -0.5, 0, Math.PI * 2)
    ctx.fill()
    return
  }

  if (preset === "magic_circle") {
    // High-craft 8-petal arcane lotus mandala with hollow center, double engraved rune rings & crescent glyphs
    const ringBloom = ctx.createRadialGradient(cx, cy, R * 0.42, cx, cy, R)
    ringBloom.addColorStop(0, rgbaStr(r, g, b, 0.04))
    ringBloom.addColorStop(0.55, rgbaStr(r, g, b, 0.24))
    ringBloom.addColorStop(0.84, rgbaStr(Math.min(255, r + 50), Math.min(255, g + 40), Math.min(255, b + 60), 0.36))
    ringBloom.addColorStop(1, rgbaStr(r, g, b, 0))
    ctx.fillStyle = ringBloom
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill()

    const bright = rgbaStr(Math.min(255, r + 80), Math.min(255, g + 75), Math.min(255, b + 85), 0.96)
    const goldTint = rgbaStr(Math.min(255, r + 95), Math.min(255, g + 80), Math.min(255, b + 20), 0.88)
    ctx.save()
    ctx.translate(cx, cy)

    // Outer engraved concentric rings + segmented orbital arcs
    ctx.strokeStyle = bright
    ctx.lineWidth = Math.max(2.2, size * 0.017)
    ctx.beginPath(); ctx.arc(0, 0, R * 0.91, 0, Math.PI * 2); ctx.stroke()
    ctx.lineWidth = Math.max(1.2, size * 0.009)
    ctx.strokeStyle = goldTint
    ctx.beginPath(); ctx.arc(0, 0, R * 0.82, 0, Math.PI * 2); ctx.stroke()
    ctx.beginPath(); ctx.arc(0, 0, R * 0.42, 0, Math.PI * 2); ctx.stroke()
    ctx.beginPath(); ctx.arc(0, 0, R * 0.24, 0, Math.PI * 2); ctx.stroke()

    // 24 outer rune ticks + 8 cardinal brackets
    for (let k = 0; k < 24; k++) {
      const ang = (k * Math.PI * 2) / 24
      const major = k % 3 === 0
      ctx.strokeStyle = major ? "rgba(255,255,255,0.92)" : goldTint
      ctx.lineWidth = Math.max(1.2, size * (major ? 0.012 : 0.007))
      ctx.beginPath()
      ctx.moveTo(Math.cos(ang) * R * 0.825, Math.sin(ang) * R * 0.825)
      ctx.lineTo(Math.cos(ang) * R * (major ? 0.94 : 0.905), Math.sin(ang) * R * (major ? 0.94 : 0.905))
      ctx.stroke()
    }

    // 8-petal glowing lotus mandala geometry (layered front/back petals)
    for (let k = 0; k < 8; k++) {
      ctx.save()
      ctx.rotate((k * Math.PI) / 4)
      const pGrad = ctx.createLinearGradient(0, -R * 0.26, 0, -R * 0.80)
      pGrad.addColorStop(0, rgbaStr(r, g, b, 0.06))
      pGrad.addColorStop(0.65, rgbaStr(Math.min(255, r + 45), Math.min(255, g + 35), Math.min(255, b + 55), 0.34))
      pGrad.addColorStop(1, "rgba(255,255,255,0.72)")
      ctx.fillStyle = pGrad
      ctx.strokeStyle = k % 2 === 0 ? "rgba(255,255,255,0.90)" : bright
      ctx.lineWidth = Math.max(1.3, size * 0.01)
      ctx.beginPath()
      ctx.moveTo(0, -R * 0.24)
      ctx.bezierCurveTo(R * 0.20, -R * 0.42, R * 0.16, -R * 0.66, 0, -R * 0.80)
      ctx.bezierCurveTo(-R * 0.16, -R * 0.66, -R * 0.20, -R * 0.42, 0, -R * 0.24)
      ctx.fill()
      ctx.stroke()
      // Inner vein & glowing diamond tip
      ctx.beginPath(); ctx.moveTo(0, -R * 0.30); ctx.lineTo(0, -R * 0.72); ctx.stroke()
      ctx.fillStyle = "rgba(255,255,255,0.95)"
      ctx.beginPath(); ctx.arc(0, -R * 0.82, Math.max(2, size * 0.014), 0, Math.PI * 2); ctx.fill()
      ctx.restore()
    }

    // Inner 8-point arcane star filigree
    ctx.strokeStyle = rgbaStr(255, 245, 220, 0.85)
    ctx.lineWidth = Math.max(1.2, size * 0.008)
    for (let s = 0; s < 2; s++) {
      ctx.beginPath()
      for (let k = 0; k <= 4; k++) {
        const ang = (s * Math.PI) / 4 + (k * Math.PI) / 2
        const px = Math.cos(ang) * R * 0.42
        const py = Math.sin(ang) * R * 0.42
        if (k === 0) ctx.moveTo(px, py)
        else ctx.lineTo(px, py)
      }
      ctx.stroke()
    }
    ctx.restore()
    return
  }

  if (preset === "slash") {
    // Commercial anime multi-ribbon sword crescent wave with razor edge, speed streaks & trailing motes
    ctx.save()
    ctx.translate(cx, cy)

    // 1. Soft outer violet/theme aura halo around the sweep
    const aura = ctx.createRadialGradient(-R * 0.06, 0, R * 0.36, 0, 0, R * 1.04)
    aura.addColorStop(0, rgbaStr(r, g, b, 0))
    aura.addColorStop(0.58, rgbaStr(r * 0.72, g * 0.55, Math.min(255, b + 35), 0.34))
    aura.addColorStop(0.84, rgbaStr(Math.min(255, r + 40), Math.min(255, g + 35), Math.min(255, b + 55), 0.55))
    aura.addColorStop(1, rgbaStr(r, g, b, 0))
    ctx.fillStyle = aura
    ctx.beginPath()
    ctx.arc(0, 0, R * 1.02, -Math.PI * 0.74, Math.PI * 0.56, false)
    ctx.arc(-R * 0.18, R * 0.04, R * 0.58, Math.PI * 0.50, -Math.PI * 0.70, true)
    ctx.closePath()
    ctx.fill()

    // 2. Sculpted tapered anime crescent ribbon body (sharp tail at -0.72pi -> bold sweep -> pointed head at +0.52pi)
    const bodyGrad = ctx.createRadialGradient(-R * 0.14, 0, R * 0.40, 0, 0, R * 0.96)
    bodyGrad.addColorStop(0, rgbaStr(r, g, b, 0))
    bodyGrad.addColorStop(0.45, rgbaStr(r, g, b, 0.58))
    bodyGrad.addColorStop(0.76, rgbaStr(Math.min(255, r + 80), Math.min(255, g + 75), Math.min(255, b + 80), 0.94))
    bodyGrad.addColorStop(0.92, "rgba(255,255,255,0.98)")
    bodyGrad.addColorStop(1, rgbaStr(r, g, b, 0))
    ctx.fillStyle = bodyGrad
    ctx.beginPath()
    ctx.arc(0, 0, R * 0.94, -Math.PI * 0.72, Math.PI * 0.52, false)
    ctx.arc(-R * 0.26, R * 0.03, R * 0.72, Math.PI * 0.48, -Math.PI * 0.68, true)
    ctx.closePath()
    ctx.fill()

    // 3. Secondary bright hot inner crescent highlight
    const hotGrad = ctx.createLinearGradient(0, -R * 0.9, 0, R * 0.9)
    hotGrad.addColorStop(0, rgbaStr(r, g, b, 0))
    hotGrad.addColorStop(0.35, "rgba(255,245,255,0.92)")
    hotGrad.addColorStop(0.68, "rgba(255,255,255,1)")
    hotGrad.addColorStop(1, rgbaStr(r, g, b, 0))
    ctx.strokeStyle = hotGrad
    ctx.lineWidth = Math.max(3, size * 0.032)
    ctx.lineCap = "round"
    ctx.beginPath()
    ctx.arc(0, 0, R * 0.89, -Math.PI * 0.54, Math.PI * 0.44, false)
    ctx.stroke()

    // 4. Concentric anime motion speed-lines inside the slash wake
    for (let s = 0; s < 5; s++) {
      const rr = R * (0.64 + s * 0.058)
      const a0 = -Math.PI * (0.66 - s * 0.04)
      const a1 = Math.PI * (0.32 + s * 0.04)
      ctx.strokeStyle = s >= 3 ? "rgba(255,255,255,0.72)" : rgbaStr(Math.min(255, r + 65), Math.min(255, g + 60), Math.min(255, b + 70), 0.55)
      ctx.lineWidth = Math.max(1.0, size * (0.008 + (s % 2) * 0.004))
      ctx.beginPath(); ctx.arc(-R * 0.08 * (1 - s * 0.18), 0, rr, a0, a1, false); ctx.stroke()
    }

    // 5. Trailing luminous diamond energy sparks along the outer wake
    const motes = [
      [-0.62, 0.88, 0.045], [-0.48, 0.96, 0.055], [-0.34, 0.72, 0.04], [-0.18, 0.99, 0.06],
      [-0.04, 0.66, 0.038], [0.12, 0.98, 0.052], [0.26, 0.78, 0.046], [0.38, 0.94, 0.062],
      [-0.56, 0.76, 0.032], [0.46, 0.86, 0.048], [0.04, 0.84, 0.036], [-0.24, 0.82, 0.042],
    ]
    for (let m = 0; m < motes.length; m++) {
      const ang = motes[m][0] * Math.PI
      const rad = motes[m][1] * R
      const sz = motes[m][2] * R
      const mx = Math.cos(ang) * rad
      const my = Math.sin(ang) * rad
      ctx.save()
      ctx.translate(mx, my)
      ctx.rotate(ang + Math.PI * 0.5)
      ctx.fillStyle = m % 3 === 0 ? "rgba(255,255,255,0.96)" : rgbaStr(Math.min(255, r + 80), Math.min(255, g + 70), Math.min(255, b + 40), 0.9)
      ctx.beginPath()
      ctx.moveTo(0, -sz * 1.4); ctx.lineTo(sz * 0.55, 0); ctx.lineTo(0, sz * 1.4); ctx.lineTo(-sz * 0.55, 0)
      ctx.closePath(); ctx.fill()
      ctx.restore()
    }
    ctx.restore()
    return
  }

  if (preset === "sakura" || preset === "sakura_burst") {
    // Authentic notched anime cherry-blossom petals with soft pink-white gradient, delicate vein & soft glow
    const drawSakuraPetal = (px, py, len, wid, rot, fold, pAlpha) => {
      ctx.save()
      ctx.translate(px, py)
      ctx.rotate(rot)
      ctx.scale(1, Math.max(0.45, fold))
      ctx.globalAlpha = pAlpha
      // Soft outer sakura halo
      const halo = ctx.createRadialGradient(0, 0, len * 0.1, 0, 0, len * 0.95)
      halo.addColorStop(0, rgbaStr(Math.min(255, r + 40), Math.min(255, g + 30), Math.min(255, b + 35), 0.35))
      halo.addColorStop(1, rgbaStr(r, g, b, 0))
      ctx.fillStyle = halo
      ctx.beginPath(); ctx.arc(0, 0, len * 0.95, 0, Math.PI * 2); ctx.fill()
      // Notched heart-shaped sakura petal body (base at +len*0.52 -> curved lobes -> V-notch at -len*0.52)
      const pg = ctx.createLinearGradient(0, len * 0.52, 0, -len * 0.56)
      pg.addColorStop(0, rgbaStr(Math.max(180, r), Math.max(105, Math.round(g * 0.78)), Math.max(145, Math.round(b * 0.88)), 0.98))
      pg.addColorStop(0.55, rgbaStr(Math.min(255, r + 26), Math.min(255, g + 34), Math.min(255, b + 32), 0.96))
      pg.addColorStop(1, "rgba(255,248,252,0.98)")
      ctx.fillStyle = pg
      ctx.beginPath()
      ctx.moveTo(0, len * 0.52)
      ctx.bezierCurveTo(wid * 0.92, len * 0.26, wid * 0.98, -len * 0.28, wid * 0.26, -len * 0.54)
      ctx.lineTo(0, -len * 0.34)
      ctx.lineTo(-wid * 0.26, -len * 0.54)
      ctx.bezierCurveTo(-wid * 0.98, -len * 0.28, -wid * 0.92, len * 0.26, 0, len * 0.52)
      ctx.closePath()
      ctx.fill()
      // Crisp luminous sakura petal rim & faint inner vein
      ctx.strokeStyle = "rgba(255,255,255,0.68)"
      ctx.lineWidth = Math.max(0.8, len * 0.055)
      ctx.stroke()
      ctx.strokeStyle = rgbaStr(r, Math.round(g * 0.65), Math.round(b * 0.78), 0.36)
      ctx.lineWidth = Math.max(0.7, len * 0.04)
      ctx.beginPath(); ctx.moveTo(0, len * 0.42); ctx.lineTo(0, -len * 0.22); ctx.stroke()
      ctx.restore()
    }
    if (preset === "sakura") {
      // Graceful floating cluster of 5 hand-angled petals + soft luminous sakura pollen specks
      const specs = [
        [-0.44, -0.34, 0.28, 0.19, -0.58, 0.88, 0.96],
        [0.36, -0.18, 0.24, 0.16, 0.72, 0.74, 0.92],
        [-0.06, 0.08, 0.31, 0.21, -0.22, 0.94, 0.98],
        [-0.42, 0.42, 0.21, 0.15, 1.05, 0.68, 0.86],
        [0.44, 0.36, 0.25, 0.17, -1.12, 0.82, 0.90],
      ]
      for (const [ox, oy, sl, sw, rot, fold, pa] of specs) {
        drawSakuraPetal(cx + ox * R, cy + oy * R, sl * R, sw * R, rot, fold, pa)
      }
      const dots = [[-0.18, -0.48, 0.042], [0.52, -0.42, 0.036], [0.16, 0.48, 0.040], [-0.56, 0.08, 0.034]]
      for (const [dx, dy, dr] of dots) {
        const dg = ctx.createRadialGradient(cx + dx * R, cy + dy * R, 0, cx + dx * R, cy + dy * R, dr * R * 2.2)
        dg.addColorStop(0, "rgba(255,244,250,0.95)")
        dg.addColorStop(0.5, rgbaStr(r, g, b, 0.5))
        dg.addColorStop(1, rgbaStr(r, g, b, 0))
        ctx.fillStyle = dg
        ctx.beginPath(); ctx.arc(cx + dx * R, cy + dy * R, dr * R * 2.2, 0, Math.PI * 2); ctx.fill()
      }
      return
    }
    // "sakura_burst": radial flurry of 11 fluttering sakura petals & rose pollen bursting along slash!
    for (let k = 0; k < 11; k++) {
      const ang = -1.35 + (k / 10) * 2.75
      const rad = R * (0.34 + (k % 3) * 0.22)
      const px = cx + Math.cos(ang) * rad
      const py = cy + Math.sin(ang) * rad
      const sl = R * (0.19 + (k % 3) * 0.045)
      drawSakuraPetal(px, py, sl, sl * 0.66, ang + (k % 2 ? 0.55 : -0.45), 0.72 + (k % 3) * 0.11, 0.92)
    }
    return
  }

  if (preset === "flame") {
    // Layered anime magic spirit flame
    const drawDrop = (scaleX, scaleY, yOff, alpha, col) => {
      ctx.save()
      ctx.translate(cx, cy + yOff)
      const fg = ctx.createRadialGradient(0, R * 0.12 * scaleY, 0, 0, 0, R * scaleY)
      fg.addColorStop(0, col)
      fg.addColorStop(1, rgbaStr(r, g, b, 0))
      ctx.fillStyle = fg
      ctx.globalAlpha = alpha
      ctx.beginPath()
      ctx.moveTo(0, -R * 0.92 * scaleY)
      ctx.bezierCurveTo(R * 0.75 * scaleX, -R * 0.1 * scaleY, R * 0.68 * scaleX, R * 0.72 * scaleY, 0, R * 0.78 * scaleY)
      ctx.bezierCurveTo(-R * 0.68 * scaleX, R * 0.72 * scaleY, -R * 0.75 * scaleX, -R * 0.1 * scaleY, 0, -R * 0.92 * scaleY)
      ctx.fill()
      ctx.restore()
    }
    drawDrop(0.95, 1.0, 0, 0.88, rgbaStr(r, g, b, 0.95))
    drawDrop(0.62, 0.74, R * 0.12, 0.95, rgbaStr(Math.min(255, r + 90), Math.min(255, g + 90), Math.min(255, b + 50), 1))
    drawDrop(0.32, 0.45, R * 0.24, 1.0, "rgba(255,255,255,1)")
    return
  }

  // Default "spark": anisotropic anime sword-clash impact flash + flying diamond energy shards
  const sg = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 0.58)
  sg.addColorStop(0, "rgba(255,255,255,1)")
  sg.addColorStop(0.32, rgbaStr(Math.min(255, r + 70), Math.min(255, g + 60), Math.min(255, b + 50), 0.86))
  sg.addColorStop(0.7, rgbaStr(r, g, b, 0.28))
  sg.addColorStop(1, rgbaStr(r, g, b, 0))
  ctx.fillStyle = sg
  ctx.fillRect(0, 0, size, size)
  ctx.save()
  ctx.translate(cx, cy)
  // Razor anisotropic cross impact flares (primary long slash clash + secondary perpendicular)
  const flares = [
    { ang: -0.28, len: R * 1.02, wid: R * 0.065, col: "rgba(255,255,255,0.98)" },
    { ang: 1.29, len: R * 0.72, wid: R * 0.052, col: "rgba(255,255,255,0.90)" },
    { ang: 0.48, len: R * 0.56, wid: R * 0.036, col: rgbaStr(Math.min(255, r + 75), Math.min(255, g + 70), Math.min(255, b + 40), 0.88) },
    { ang: -1.06, len: R * 0.52, wid: R * 0.032, col: rgbaStr(r, g, b, 0.82) },
  ]
  for (const f of flares) {
    ctx.save()
    ctx.rotate(f.ang)
    ctx.fillStyle = f.col
    ctx.beginPath()
    ctx.moveTo(-f.len, 0); ctx.quadraticCurveTo(0, -f.wid, f.len, 0); ctx.quadraticCurveTo(0, f.wid, -f.len, 0)
    ctx.fill()
    ctx.restore()
  }
  // Flying directional diamond energy shards radiating outward from clash point
  for (let k = 0; k < 10; k++) {
    const ang = (k * Math.PI * 2) / 10 + (k % 2 ? 0.14 : -0.09)
    const dist = R * (0.44 + (k % 3) * 0.17)
    const sLen = R * (0.14 + (k % 2) * 0.07)
    const sWid = R * 0.032
    ctx.save()
    ctx.rotate(ang)
    ctx.translate(dist, 0)
    ctx.fillStyle = k % 2 === 0 ? "rgba(255,255,255,0.95)" : rgbaStr(Math.min(255, r + 80), Math.min(255, g + 60), Math.min(255, b + 20), 0.9)
    ctx.beginPath()
    ctx.moveTo(sLen, 0); ctx.lineTo(0, sWid); ctx.lineTo(-sLen * 0.65, 0); ctx.lineTo(0, -sWid)
    ctx.closePath(); ctx.fill()
    ctx.restore()
  }
  ctx.restore()
}

function applyScreenBlackToAlpha(ctx, w, h) {
  const img = ctx.getImageData(0, 0, w, h)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    const maxC = Math.max(d[i], d[i + 1], d[i + 2])
    const a = Math.min(d[i + 3], maxC)
    d[i + 3] = a
    if (a > 0 && a < 255) {
      const boost = 255 / a
      d[i] = Math.min(255, Math.round(d[i] * boost))
      d[i + 1] = Math.min(255, Math.round(d[i + 1] * boost))
      d[i + 2] = Math.min(255, Math.round(d[i + 2] * boost))
    }
  }
  ctx.putImageData(img, 0, 0)
}

async function decodeImageBytesToCanvas(bytes, mime = "image/png", maxSize = 256, screenAlpha = false) {
  const blob = new Blob([bytes], { type: mime })
  const url = URL.createObjectURL(blob)
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error("无法解码自定义特效图片"))
      el.src = url
    })
    const scale = Math.min(1, maxSize / Math.max(1, img.naturalWidth, img.naturalHeight))
    const w = Math.max(8, Math.round(img.naturalWidth * scale))
    const h = Math.max(8, Math.round(img.naturalHeight * scale))
    const cvs = document.createElement("canvas")
    cvs.width = w
    cvs.height = h
    const ctx = cvs.getContext("2d", { willReadFrequently: true })
    ctx.drawImage(img, 0, 0, w, h)
    if (screenAlpha) applyScreenBlackToAlpha(ctx, w, h)
    return cvs
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function renderVfxSpritesToAtlas(vfxSpecs, packer, keepCanvases = null) {
  const regions = []
  if (!Array.isArray(vfxSpecs) || !vfxSpecs.length || !packer) return regions

  const seen = new Set()
  for (let i = 0; i < vfxSpecs.length; i++) {
    const spec = vfxSpecs[i]
    if (!spec || typeof spec !== "object") continue
    const regionName = String(spec.regionName || ("vfx_" + i)).trim()
    if (!regionName || seen.has(regionName)) continue
    seen.add(regionName)

    let cvs = null
    if (spec.imageBytes && spec.imageBytes.length) {
      cvs = await decodeImageBytesToCanvas(
        spec.imageBytes,
        spec.imageMime || "image/png",
        clamp(Math.round(Number(spec.size) || 256), 32, 512),
        spec.screenAlpha === true,
      )
    } else {
      const size = clamp(Math.round(Number(spec.size) || 192), 48, 384)
      cvs = document.createElement("canvas")
      cvs.width = size
      cvs.height = size
      const ctx = cvs.getContext("2d")
      paintProceduralVfx(ctx, size, String(spec.preset || "glow").toLowerCase(), spec.color || "#ffd866")
    }

    const placed = await packer.place(cvs, 0, 0, cvs.width, cvs.height)
    regions.push({
      name: regionName,
      page: placed.page,
      x: placed.x,
      y: placed.y,
      w: cvs.width,
      h: cvs.height,
      origW: cvs.width,
      origH: cvs.height,
      offsetX: 0,
      offsetY: 0,
    })
    if (keepCanvases instanceof Map) {
      keepCanvases.set(regionName, cvs)
    } else {
      cvs.width = 0
      cvs.height = 0
    }
  }
  return regions
}
