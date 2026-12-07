"use strict"

// Generic 2D rigged skeleton animation evaluator (FK, 1/2-bone IK, Transform constraints,
// weighted skinned meshes, FFD deform, Bezier curves, multi-page atlas UV mapping).

const DEG_TO_RAD = Math.PI / 180
const RAD_TO_DEG = 180 / Math.PI

function evalBezier38(cx1, cy1, cx2, cy2, percent) {
  let lo = 0, hi = 1, u = percent
  for (let i = 0; i < 12; i++) {
    u = (lo + hi) * 0.5
    const inv = 1 - u
    const x = 3 * inv * inv * u * cx1 + 3 * inv * u * u * cx2 + u * u * u
    if (x < percent) lo = u
    else hi = u
  }
  const inv = 1 - u
  return 3 * inv * inv * u * cy1 + 3 * inv * u * u * cy2 + u * u * u
}

function evalBezier4x(t0, v0, cx1, cy1, cx2, cy2, t1, v1, time) {
  let lo = 0, hi = 1, u = 0.5
  for (let i = 0; i < 12; i++) {
    u = (lo + hi) * 0.5
    const inv = 1 - u
    const t = inv * inv * inv * t0 + 3 * inv * inv * u * cx1 + 3 * inv * u * u * cx2 + u * u * u * t1
    if (t < time) lo = u
    else hi = u
  }
  const inv = 1 - u
  return inv * inv * inv * v0 + 3 * inv * inv * u * cy1 + 3 * inv * u * u * cy2 + u * u * u * v1
}

function findFrameIndex(frames, time) {
  let lo = 0, hi = frames.length - 2
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (frames[mid + 1].time <= time) lo = mid + 1
    else hi = mid - 1
  }
  return lo
}

function sampleChannels(frames, time) {
  if (!frames.length) return null
  if (time <= frames[0].time || frames.length === 1) return frames[0].values
  const last = frames[frames.length - 1]
  if (time >= last.time) return last.values
  const idx = findFrameIndex(frames, time)
  const f0 = frames[idx]
  const f1 = frames[idx + 1]
  const curve = f0.curve
  if (curve?.type === "stepped") return f0.values
  const dt = Math.max(1e-6, f1.time - f0.time)
  const rawPct = Math.min(1, Math.max(0, (time - f0.time) / dt))
  const out = new Array(f0.values.length)
  if (curve?.type === "bezier4x" && Array.isArray(curve.beziers)) {
    for (let c = 0; c < out.length; c++) {
      const b = curve.beziers[c]
      out[c] = b ? evalBezier4x(f0.time, f0.values[c], b[0], b[1], b[2], b[3], f1.time, f1.values[c], time)
        : (f0.values[c] + (f1.values[c] - f0.values[c]) * rawPct)
    }
    return out
  }
  const pct = curve?.type === "bezier38" ? evalBezier38(curve.cx1, curve.cy1, curve.cx2, curve.cy2, rawPct) : rawPct
  for (let c = 0; c < out.length; c++) {
    out[c] = f0.values[c] + (f1.values[c] - f0.values[c]) * pct
  }
  return out
}

function mapAtlasUv(uNorm, vNorm, region, pageW, pageH) {
  const pw = Math.max(1, pageW)
  const ph = Math.max(1, pageH)
  const deg = ((region.rotate || 0) % 360 + 360) % 360
  if (deg === 90) {
    return [(region.x + vNorm * region.h) / pw, (region.y + (1 - uNorm) * region.w) / ph]
  }
  if (deg === 180) {
    return [(region.x + (1 - uNorm) * region.w) / pw, (region.y + (1 - vNorm) * region.h) / ph]
  }
  if (deg === 270) {
    return [(region.x + (1 - vNorm) * region.h) / pw, (region.y + uNorm * region.w) / ph]
  }
  return [(region.x + uNorm * region.w) / pw, (region.y + vNorm * region.h) / ph]
}

function updateBoneWorld(bone, parent) {
  const rx = (bone.rotation + bone.shearX) * DEG_TO_RAD
  const ry = (bone.rotation + 90 + bone.shearY) * DEG_TO_RAD
  const la = Math.cos(rx) * bone.scaleX
  const lb = Math.cos(ry) * bone.scaleY
  const lc = Math.sin(rx) * bone.scaleX
  const ld = Math.sin(ry) * bone.scaleY

  if (!parent) {
    bone.a = la; bone.b = lb; bone.worldX = bone.x
    bone.c = lc; bone.d = ld; bone.worldY = bone.y
    return
  }

  let pa = parent.a, pb = parent.b, pc = parent.c, pd = parent.d
  bone.worldX = pa * bone.x + pb * bone.y + parent.worldX
  bone.worldY = pc * bone.x + pd * bone.y + parent.worldY

  const mode = bone.inherit || 0
  if (mode === 0) { // Normal
    bone.a = pa * la + pb * lc
    bone.b = pa * lb + pb * ld
    bone.c = pc * la + pd * lc
    bone.d = pc * lb + pd * ld
  } else if (mode === 1) { // OnlyTranslation
    bone.a = la; bone.b = lb; bone.c = lc; bone.d = ld
  } else if (mode === 2) { // NoRotationOrReflection
    let s = pa * pa + pc * pc
    let prx = 0
    if (s > 1e-4) {
      s = Math.abs(pa * pd - pb * pc) / s
      pa /= parent.scaleX || 1
      pc /= parent.scaleX || 1
      pb = pc * s
      pd = pa * s
      prx = Math.atan2(pc, pa) * RAD_TO_DEG
    } else {
      pa = 0; pc = 0; prx = 90 - Math.atan2(pd, pb) * RAD_TO_DEG
    }
    const rxx = (bone.rotation + bone.shearX - prx) * DEG_TO_RAD
    const ryy = (bone.rotation + bone.shearY - prx + 90) * DEG_TO_RAD
    const nla = Math.cos(rxx) * bone.scaleX, nlb = Math.cos(ryy) * bone.scaleY
    const nlc = Math.sin(rxx) * bone.scaleX, nld = Math.sin(ryy) * bone.scaleY
    bone.a = pa * nla - pb * nlc; bone.b = pa * nlb - pb * nld
    bone.c = pc * nla + pd * nlc; bone.d = pc * nlb + pd * nld
  } else if (mode === 3 || mode === 4) { // NoScale / NoScaleOrReflection
    const cos = Math.cos(bone.rotation * DEG_TO_RAD), sin = Math.sin(bone.rotation * DEG_TO_RAD)
    let za = pa * cos + pb * sin, zc = pc * cos + pd * sin
    let s = Math.sqrt(za * za + zc * zc)
    if (s > 1e-5) s = 1 / s
    za *= s; zc *= s
    s = Math.sqrt(za * za + zc * zc)
    const flip = mode === 3 && (pa * pd - pb * pc < 0) ? -1 : 1
    const r = Math.PI * 0.5 + Math.atan2(zc, za)
    const zb = Math.cos(r) * s * flip, zd = Math.sin(r) * s * flip
    const shx = bone.shearX * DEG_TO_RAD, shy = (90 + bone.shearY) * DEG_TO_RAD
    const sla = Math.cos(shx) * bone.scaleX, slb = Math.cos(shy) * bone.scaleY
    const slc = Math.sin(shx) * bone.scaleX, sld = Math.sin(shy) * bone.scaleY
    bone.a = za * sla + zb * slc; bone.b = za * slb + zb * sld
    bone.c = zc * sla + zd * slc; bone.d = zc * slb + zd * sld
  } else {
    bone.a = pa * la + pb * lc; bone.b = pa * lb + pb * ld
    bone.c = pc * la + pd * lc; bone.d = pc * lb + pd * ld
  }
}

function updateSubtree(bones, rootIdx) {
  updateBoneWorld(bones[rootIdx], bones[rootIdx].parent >= 0 ? bones[bones[rootIdx].parent] : null)
  for (let i = rootIdx + 1; i < bones.length; i++) {
    const p = bones[i].parent
    if (p >= rootIdx) updateBoneWorld(bones[i], bones[p])
  }
}

function applyIk1(bone, bones, targetX, targetY, compress, stretch, uniform, mix) {
  const parent = bone.parent >= 0 ? bones[bone.parent] : null
  const pa = parent ? parent.a : 1, pb = parent ? parent.b : 0, pc = parent ? parent.c : 0, pd = parent ? parent.d : 1
  const px = parent ? parent.worldX : 0, py = parent ? parent.worldY : 0
  const det = pa * pd - pb * pc
  if (Math.abs(det) < 1e-6) return
  const invDet = 1 / det
  const lx = ((targetX - px) * pd - (targetY - py) * pb) * invDet - bone.x
  const ly = ((targetY - py) * pa - (targetX - px) * pc) * invDet - bone.y
  let rot = Math.atan2(ly, lx) * RAD_TO_DEG - bone.shearX - bone.rotation
  rot = ((rot + 180) % 360 + 360) % 360 - 180
  bone.rotation += rot * mix
  if (compress || stretch) {
    const len = bone.length * bone.scaleX
    if (len > 1e-4) {
      const dist = Math.hypot(lx, ly)
      if ((compress && dist < len) || (stretch && dist > len)) {
        const s = (dist / len - 1) * mix + 1
        bone.scaleX *= s
        if (uniform) bone.scaleY *= s
      }
    }
  }
  updateSubtree(bones, bone.index)
}

function applyIk2(parentBone, childBone, bones, targetX, targetY, bendDir, stretch, softness, mix) {
  const gp = parentBone.parent >= 0 ? bones[parentBone.parent] : null
  const pa = gp ? gp.a : 1, pb = gp ? gp.b : 0, pc = gp ? gp.c : 0, pd = gp ? gp.d : 1
  const gpx = gp ? gp.worldX : 0, gpy = gp ? gp.worldY : 0
  const det = pa * pd - pb * pc
  if (Math.abs(det) < 1e-6) return
  const invDet = 1 / det
  const tx = ((targetX - gpx) * pd - (targetY - gpy) * pb) * invDet - parentBone.x
  const ty = ((targetY - gpy) * pa - (targetX - gpx) * pc) * invDet - parentBone.y
  const l1 = Math.max(1e-4, Math.hypot(childBone.x * parentBone.scaleX, childBone.y * parentBone.scaleY))
  const l2 = Math.max(1e-4, childBone.length * childBone.scaleX)
  let dd = tx * tx + ty * ty
  let dist = Math.sqrt(dd)
  if (softness > 0 && dist > 1e-4) {
    const soft = softness
    const maxLen = l1 + l2
    const minSoft = maxLen - soft
    if (dist > minSoft) {
      dist = minSoft + soft * (1 - Math.exp(-(dist - minSoft) / soft))
      dd = dist * dist
    }
  }
  const cosAngle = Math.min(1, Math.max(-1, (dd - l1 * l1 - l2 * l2) / (2 * l1 * l2)))
  let a2 = Math.acos(cosAngle) * bendDir
  const s = l2 * Math.sin(a2)
  const c = l1 + l2 * Math.cos(a2)
  let a1 = Math.atan2(ty, tx) - Math.atan2(s, c)
  const baseA1 = Math.atan2(childBone.y, childBone.x)
  let d1 = (a1 - baseA1) * RAD_TO_DEG - parentBone.rotation
  d1 = ((d1 + 180) % 360 + 360) % 360 - 180
  let d2 = a2 * RAD_TO_DEG - childBone.rotation
  d2 = ((d2 + 180) % 360 + 360) % 360 - 180
  parentBone.rotation += d1 * mix
  childBone.rotation += d2 * mix
  if (stretch && dist > l1 + l2 && l1 + l2 > 1e-4) {
    const sx = (dist / (l1 + l2) - 1) * mix + 1
    parentBone.scaleX *= sx
  }
  updateSubtree(bones, parentBone.index)
}

function applyTransformConstraint(tc, bones, mixes) {
  const target = bones[tc.target]
  if (!target) return
  const [mixRotate, mixX, mixY, mixScaleX, mixScaleY, mixShearY] = mixes
  if (!mixRotate && !mixX && !mixY && !mixScaleX && !mixScaleY && !mixShearY) return
  for (const bIdx of tc.bones) {
    const bone = bones[bIdx]
    if (!bone) continue
    if (tc.local) {
      if (mixRotate) bone.rotation += (tc.relative ? target.rotation + tc.offsetRotation : target.rotation + tc.offsetRotation - bone.rotation) * mixRotate
      if (mixX) bone.x += (tc.relative ? target.x + tc.offsetX : target.x + tc.offsetX - bone.x) * mixX
      if (mixY) bone.y += (tc.relative ? target.y + tc.offsetY : target.y + tc.offsetY - bone.y) * mixY
      if (mixScaleX) bone.scaleX += (tc.relative ? (target.scaleX - 1 + tc.offsetScaleX) : (target.scaleX + tc.offsetScaleX - bone.scaleX)) * mixScaleX
      if (mixScaleY) bone.scaleY += (tc.relative ? (target.scaleY - 1 + tc.offsetScaleY) : (target.scaleY + tc.offsetScaleY - bone.scaleY)) * mixScaleY
      if (mixShearY) bone.shearY += (tc.relative ? target.shearY + tc.offsetShearY : target.shearY + tc.offsetShearY - bone.shearY) * mixShearY
      updateSubtree(bones, bone.index)
    } else {
      const ta = target.a, tb = target.b, tc2 = target.c, td = target.d
      if (mixX || mixY) {
        const tx = ta * tc.offsetX + tb * tc.offsetY + target.worldX
        const ty = tc2 * tc.offsetX + td * tc.offsetY + target.worldY
        bone.worldX += (tc.relative ? tx : (tx - bone.worldX)) * mixX
        bone.worldY += (tc.relative ? ty : (ty - bone.worldY)) * mixY
      }
      if (mixRotate) {
        const tRot = Math.atan2(tc2, ta)
        const bRot = Math.atan2(bone.c, bone.a)
        let diff = tRot + tc.offsetRotation * DEG_TO_RAD - (tc.relative ? 0 : bRot)
        diff = ((diff + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI
        const cos = Math.cos(diff * mixRotate), sin = Math.sin(diff * mixRotate)
        const a = bone.a, b = bone.b, c = bone.c, d = bone.d
        bone.a = cos * a - sin * c; bone.b = cos * b - sin * d
        bone.c = sin * a + cos * c; bone.d = sin * b + cos * d
      }
    }
  }
}

function resolveSkinAttachment(skeleton, activeSkin, slotIndex, attName) {
  if (!attName) return null
  if (activeSkin) {
    const found = activeSkin.attachments.get(slotIndex)?.get(attName)
    if (found) return found
  }
  return skeleton.skins[0]?.attachments.get(slotIndex)?.get(attName) || null
}

function sampleDeform(frames, time) {
  if (!frames.length) return null
  if (time <= frames[0].time || frames.length === 1) return frames[0]
  const last = frames[frames.length - 1]
  if (time >= last.time) return last
  const idx = findFrameIndex(frames, time)
  const f0 = frames[idx], f1 = frames[idx + 1]
  if (f0.curve?.type === "stepped") return f0
  const dt = Math.max(1e-6, f1.time - f0.time)
  const rawPct = Math.min(1, Math.max(0, (time - f0.time) / dt))
  const pct = f0.curve?.type === "bezier38" ? evalBezier38(f0.curve.cx1, f0.curve.cy1, f0.curve.cx2, f0.curve.cy2, rawPct)
    : (f0.curve?.type === "bezier4x" && f0.curve.beziers?.[0]
      ? evalBezier4x(f0.time, 0, f0.curve.beziers[0][0], f0.curve.beziers[0][1], f0.curve.beziers[0][2], f0.curve.beziers[0][3], f1.time, 1, time)
      : rawPct)
  return { blend: true, f0, f1, pct }
}

function deformOffsetAt(deformSample, idx) {
  if (!deformSample) return 0
  if (!deformSample.blend) {
    const arr = deformSample.vertices
    if (!arr) return 0
    const j = idx - deformSample.start
    return j >= 0 && j < arr.length ? arr[j] : 0
  }
  const { f0, f1, pct } = deformSample
  const v0 = f0.vertices && idx >= f0.start && idx < f0.start + f0.vertices.length ? f0.vertices[idx - f0.start] : 0
  const v1 = f1.vertices && idx >= f1.start && idx < f1.start + f1.vertices.length ? f1.vertices[idx - f1.start] : 0
  return v0 + (v1 - v0) * pct
}

export function createSkeleton2dRuntime(skeleton, atlas) {
  const skinByName = new Map(skeleton.skins.map((s) => [s.name, s]))
  const animByName = new Map(skeleton.animations.map((a) => [a.name, a]))
  const bones = skeleton.bones.map((b) => ({ ...b, a: 1, b: 0, c: 0, d: 1, worldX: 0, worldY: 0 }))
  const slots = skeleton.slots.map((s) => ({ ...s, r: s.color[0], g: s.color[1], b: s.color[2], a: s.color[3], attachment: s.attachmentName }))

  function resetToSetup() {
    for (let i = 0; i < bones.length; i++) {
      const src = skeleton.bones[i], dst = bones[i]
      dst.x = src.x; dst.y = src.y; dst.rotation = src.rotation
      dst.scaleX = src.scaleX; dst.scaleY = src.scaleY
      dst.shearX = src.shearX; dst.shearY = src.shearY; dst.inherit = src.inherit
    }
    for (let i = 0; i < slots.length; i++) {
      const src = skeleton.slots[i], dst = slots[i]
      dst.r = src.color[0]; dst.g = src.color[1]; dst.b = src.color[2]; dst.a = src.color[3]
      dst.attachment = src.attachmentName
    }
  }

  function evaluate(animName, time, skinName = "") {
    resetToSetup()
    const anim = animByName.get(animName) || null
    const activeSkin = (skinName && skinByName.get(skinName)) || skeleton.skins[0] || null
    const drawOrder = slots.map((_, i) => i)
    const activeDeforms = new Map()
    const ikMixOverrides = new Map()
    const tcMixOverrides = new Map()

    if (anim) {
      for (const tl of anim.boneTimelines) {
        const bone = bones[tl.boneIndex]
        const base = skeleton.bones[tl.boneIndex]
        if (!bone || !base || !tl.frames.length) continue
        const vals = sampleChannels(tl.frames, time)
        if (!vals) continue
        if (tl.type === "rotate") bone.rotation = base.rotation + vals[0]
        else if (tl.type === "translate") { bone.x = base.x + vals[0]; bone.y = base.y + vals[1] }
        else if (tl.type === "translatex") bone.x = base.x + vals[0]
        else if (tl.type === "translatey") bone.y = base.y + vals[0]
        else if (tl.type === "scale") { bone.scaleX = base.scaleX * vals[0]; bone.scaleY = base.scaleY * vals[1] }
        else if (tl.type === "scalex") bone.scaleX = base.scaleX * vals[0]
        else if (tl.type === "scaley") bone.scaleY = base.scaleY * vals[0]
        else if (tl.type === "shear") { bone.shearX = base.shearX + vals[0]; bone.shearY = base.shearY + vals[1] }
        else if (tl.type === "shearx") bone.shearX = base.shearX + vals[0]
        else if (tl.type === "sheary") bone.shearY = base.shearY + vals[0]
        else if (tl.type === "inherit") bone.inherit = Math.round(vals[0])
      }

      for (const tl of anim.slotTimelines) {
        const slot = slots[tl.slotIndex]
        if (!slot || !tl.frames.length) continue
        if (tl.type === "attachment") {
          if (time >= tl.frames[0].time) {
            let best = tl.frames[0]
            for (let i = 1; i < tl.frames.length; i++) {
              if (tl.frames[i].time <= time + 1e-5) best = tl.frames[i]
              else break
            }
            slot.attachment = best.name
          }
        } else {
          const vals = sampleChannels(tl.frames, time)
          if (!vals) continue
          if (tl.type === "rgba" || tl.type === "rgba2") { [slot.r, slot.g, slot.b, slot.a] = vals }
          else if (tl.type === "rgb" || tl.type === "rgb2") { [slot.r, slot.g, slot.b] = vals }
          else if (tl.type === "alpha") { slot.a = vals[0] }
        }
      }

      for (const tl of anim.ikTimelines) {
        if (!tl.frames.length) continue
        const idx = time <= tl.frames[0].time ? 0 : (time >= tl.frames[tl.frames.length - 1].time ? tl.frames.length - 1 : findFrameIndex(tl.frames, time))
        ikMixOverrides.set(tl.index, tl.frames[idx])
      }
      for (const tl of anim.transformTimelines) {
        const vals = sampleChannels(tl.frames, time)
        if (vals) tcMixOverrides.set(tl.index, vals)
      }
      for (const tl of anim.deformTimelines) {
        const sample = sampleDeform(tl.frames, time)
        if (sample) activeDeforms.set(tl.slotIndex + "|" + tl.attachmentName, sample)
      }
      if (anim.drawOrder.length && time >= anim.drawOrder[0].time) {
        let best = anim.drawOrder[0]
        for (let i = 1; i < anim.drawOrder.length; i++) {
          if (anim.drawOrder[i].time <= time + 1e-5) best = anim.drawOrder[i]
          else break
        }
        if (best.offsets.length) {
          const placed = new Array(slots.length).fill(-1)
          const unchanged = []
          let origIdx = 0
          for (const { slotIndex, offset } of best.offsets) {
            while (origIdx < slotIndex) unchanged.push(origIdx++)
            const targetPos = Math.min(slots.length - 1, Math.max(0, origIdx + offset))
            placed[targetPos] = origIdx++
          }
          while (origIdx < slots.length) unchanged.push(origIdx++)
          let ui = 0
          for (let i = 0; i < slots.length; i++) {
            drawOrder[i] = placed[i] >= 0 ? placed[i] : unchanged[ui++]
          }
        }
      }
    }

    // 1. Forward Kinematics
    for (let i = 0; i < bones.length; i++) {
      updateBoneWorld(bones[i], bones[i].parent >= 0 ? bones[bones[i].parent] : null)
    }

    // 2. Constraints (ordered by constraint.order)
    const constraints = [
      ...(skeleton.ikConstraints || []).map((c, idx) => ({ kind: "ik", idx, order: c.order, data: c })),
      ...(skeleton.transformConstraints || []).map((c, idx) => ({ kind: "tc", idx, order: c.order, data: c })),
    ].sort((a, b) => a.order - b.order)

    for (const item of constraints) {
      if (item.kind === "ik") {
        const ik = item.data
        const ov = ikMixOverrides.get(item.idx)
        const mix = ov ? ov.mix : ik.mix
        if (mix <= 1e-4) continue
        const target = bones[ik.target]
        if (!target) continue
        const bend = ov ? ov.bendDirection : ik.bendDirection
        const comp = ov ? ov.compress : ik.compress
        const str = ov ? ov.stretch : ik.stretch
        const soft = ov ? ov.softness : ik.softness
        if (ik.bones.length === 1 && bones[ik.bones[0]]) {
          applyIk1(bones[ik.bones[0]], bones, target.worldX, target.worldY, comp, str, ik.uniform, mix)
        } else if (ik.bones.length >= 2 && bones[ik.bones[0]] && bones[ik.bones[1]]) {
          applyIk2(bones[ik.bones[0]], bones[ik.bones[1]], bones, target.worldX, target.worldY, bend, str, soft, mix)
        }
      } else {
        const tc = item.data
        const mixes = tcMixOverrides.get(item.idx) || [tc.mixRotate, tc.mixX, tc.mixY, tc.mixScaleX, tc.mixScaleY, tc.mixShearY]
        applyTransformConstraint(tc, bones, mixes)
      }
    }

    // 3. Emit textured triangles batched by (pageIndex, blendMode)
    const batches = []
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    const pushVerts = (pageIndex, blendMode, pma, verts, tris) => {
      let cur = batches[batches.length - 1]
      if (!cur || cur.pageIndex !== pageIndex || cur.blendMode !== blendMode || cur.verts.length / 8 + verts.length / 8 > 65000) {
        cur = { pageIndex, blendMode, pma, verts: [], indices: [] }
        batches.push(cur)
      }
      const baseV = cur.verts.length / 8
      for (let i = 0; i < verts.length; i += 8) {
        const vx = verts[i], vy = verts[i + 1]
        if (vx < minX) minX = vx
        if (vy < minY) minY = vy
        if (vx > maxX) maxX = vx
        if (vy > maxY) maxY = vy
        cur.verts.push(vx, vy, verts[i + 2], verts[i + 3], verts[i + 4], verts[i + 5], verts[i + 6], verts[i + 7])
      }
      for (let i = 0; i < tris.length; i++) cur.indices.push(baseV + tris[i])
    }

    for (const sIdx of drawOrder) {
      const slot = slots[sIdx]
      if (!slot || slot.a <= 1e-4 || !slot.attachment) continue
      const att = resolveSkinAttachment(skeleton, activeSkin, sIdx, slot.attachment)
      if (!att || (att.type !== "region" && att.type !== "mesh")) continue
      const region = atlas.regions.get(att.path) || atlas.regions.get(att.name)
      if (!region) continue
      const page = atlas.pages[region.pageIndex] || { width: 1024, height: 1024, pma: false }
      const pma = Boolean(page.pma)
      const a = slot.a * (att.color?.[3] ?? 1)
      if (a <= 1e-4) continue
      const r = slot.r * (att.color?.[0] ?? 1) * (pma ? a : 1)
      const g = slot.g * (att.color?.[1] ?? 1) * (pma ? a : 1)
      const b = slot.b * (att.color?.[2] ?? 1) * (pma ? a : 1)

      if (att.type === "region") {
        const bone = bones[slot.boneIndex]
        if (!bone) continue
        const origW = Math.max(1, region.origW), origH = Math.max(1, region.origH)
        const lx1 = (-att.width * 0.5 + (region.offsetX / origW) * att.width) * att.scaleX
        const ly1 = (-att.height * 0.5 + (region.offsetY / origH) * att.height) * att.scaleY
        const lx2 = lx1 + (region.w / origW) * att.width * att.scaleX
        const ly2 = ly1 + (region.h / origH) * att.height * att.scaleY
        const rad = att.rotation * DEG_TO_RAD, cos = Math.cos(rad), sin = Math.sin(rad)
        const corners = [[lx1, ly1, 0, 1], [lx1, ly2, 0, 0], [lx2, ly2, 1, 0], [lx2, ly1, 1, 1]]
        const verts = []
        for (const [cx, cy, un, vn] of corners) {
          const rx = cx * cos - cy * sin + att.x
          const ry = cx * sin + cy * cos + att.y
          const wx = rx * bone.a + ry * bone.b + bone.worldX
          const wy = rx * bone.c + ry * bone.d + bone.worldY
          const [tu, tv] = mapAtlasUv(un, vn, region, page.width, page.height)
          verts.push(wx, wy, tu, tv, r, g, b, a)
        }
        pushVerts(region.pageIndex, slot.blendMode, pma, verts, [0, 1, 2, 0, 2, 3])
      } else if (att.type === "mesh" && att.triangles?.length) {
        const deform = activeDeforms.get(sIdx + "|" + slot.attachment)
          || (att.linkedFrom?.inheritTimelines ? activeDeforms.get(sIdx + "|" + att.linkedFrom.parent) : null)
        const origW = Math.max(1, region.origW), origH = Math.max(1, region.origH)
        const topOff = origH - region.offsetY - region.h
        const verts = []

        if (!att.weighted) {
          const bone = bones[slot.boneIndex]
          if (!bone) continue
          const vc = att.vertexCount
          for (let v = 0; v < vc; v++) {
            const vx = att.vertices[v * 2] + deformOffsetAt(deform, v * 2)
            const vy = att.vertices[v * 2 + 1] + deformOffsetAt(deform, v * 2 + 1)
            const wx = vx * bone.a + vy * bone.b + bone.worldX
            const wy = vx * bone.c + vy * bone.d + bone.worldY
            const lu = (att.uvs[v * 2] * origW - region.offsetX) / region.w
            const lv = (att.uvs[v * 2 + 1] * origH - topOff) / region.h
            const [tu, tv] = mapAtlasUv(lu, lv, region, page.width, page.height)
            verts.push(wx, wy, tu, tv, r, g, b, a)
          }
        } else {
          const vc = att.vertexCount
          let bi = 0, wi = 0, di = 0
          for (let v = 0; v < vc; v++) {
            const bc = att.bones[bi++] || 0
            let wx = 0, wy = 0
            for (let k = 0; k < bc; k++) {
              const bone = bones[att.bones[bi++]]
              const vx = att.weights[wi++] + deformOffsetAt(deform, di++)
              const vy = att.weights[wi++] + deformOffsetAt(deform, di++)
              const weight = att.weights[wi++]
              if (bone) {
                wx += (vx * bone.a + vy * bone.b + bone.worldX) * weight
                wy += (vx * bone.c + vy * bone.d + bone.worldY) * weight
              }
            }
            const lu = (att.uvs[v * 2] * origW - region.offsetX) / region.w
            const lv = (att.uvs[v * 2 + 1] * origH - topOff) / region.h
            const [tu, tv] = mapAtlasUv(lu, lv, region, page.width, page.height)
            verts.push(wx, wy, tu, tv, r, g, b, a)
          }
        }
        pushVerts(region.pageIndex, slot.blendMode, pma, verts, att.triangles)
      }
    }

    const boneLines = bones.map((b) => ({
      x0: b.worldX,
      y0: b.worldY,
      x1: b.worldX + b.length * b.a,
      y1: b.worldY + b.length * b.c,
      px: b.parent >= 0 ? bones[b.parent].worldX : b.worldX,
      py: b.parent >= 0 ? bones[b.parent].worldY : b.worldY,
      hasParent: b.parent >= 0,
    }))

    const validBounds = Number.isFinite(minX) && Number.isFinite(maxX) && maxX > minX && maxY > minY
    return {
      batches,
      boneLines,
      bounds: validBounds ? { minX, minY, maxX, maxY } : null,
    }
  }

  return { skeleton, atlas, evaluate }
}
