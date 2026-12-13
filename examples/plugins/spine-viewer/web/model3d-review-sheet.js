"use strict"

function matchesAnimPattern(animName, pattern) {
  if (!pattern) return false
  try {
    return new RegExp(pattern, "i").test(String(animName || ""))
  } catch {
    return String(animName || "").toLowerCase().includes(String(pattern).toLowerCase())
  }
}

function evalVfxLayerAtTime(fx, animName, relTime, duration, eventTimes) {
  const mode = String(fx.mode || "always").toLowerCase()
  const baseAlpha = Number.isFinite(Number(fx.alpha)) ? Number(fx.alpha) : 0.9
  const spin = Number(fx.spin) || 0
  if (mode === "always") {
    return { active: true, alpha: baseAlpha, scaleMul: 1, rotDelta: spin * relTime }
  }
  if (mode === "on_anim") {
    if (!matchesAnimPattern(animName, fx.animPattern)) return { active: false }
    return { active: true, alpha: baseAlpha, scaleMul: 1, rotDelta: spin * relTime }
  }
  if (mode === "on_event" || mode === "on_event_or_anim") {
    const matched = fx.eventName
      ? (eventTimes || []).filter((e) => e.name === fx.eventName).map((e) => e.time)
      : []
    const byAnim = mode === "on_event_or_anim" && matchesAnimPattern(animName, fx.animPattern)
    if (!matched.length && !byAnim) return { active: false }
    const triggerTimes = matched.length ? matched : [duration * 0.45]
    const burstLen = Math.min(0.45, Math.max(0.08, Number(fx.duration) || 0.22))
    const sweep = Math.max(-160, Math.min(160, spin * 0.42))
    for (const t0 of triggerTimes) {
      const tStart = Math.max(0, t0 - Math.min(0.045, burstLen * 0.22))
      const tPeak = Math.min(duration, t0 + Math.min(0.03, burstLen * 0.16))
      const tEnd = Math.min(duration, tStart + burstLen)
      if (relTime >= tStart - 1e-4 && relTime <= tEnd + 1e-4) {
        const u = relTime <= tPeak
          ? (relTime - tStart) / Math.max(1e-4, tPeak - tStart)
          : 1 - (relTime - tPeak) / Math.max(1e-4, tEnd - tPeak)
        const alpha = Math.max(0.18, baseAlpha * Math.max(0, Math.min(1, u)))
        const p = (relTime - tStart) / Math.max(1e-4, tEnd - tStart)
        const scaleMul = 0.65 + p * 0.55
        const rotDelta = -sweep * 0.45 + p * sweep
        return { active: true, alpha, scaleMul, rotDelta }
      }
    }
    return { active: false }
  }
  return { active: false }
}

function drawVfxLayerOnTile(ctx, fx, vfxCvs, sockets, tileSize, frameW, frameH, anchorX, anchorY, flipX, state) {
  if (!vfxCvs || !state?.active) return
  const scaleToTile = tileSize / Math.max(1, frameH)
  const unitScale = (frameH / 512) * scaleToTile
  const effAnchorX = (flipX ? frameW - anchorX : anchorX) * (tileSize / Math.max(1, frameW))
  const effAnchorY = tileSize - anchorY * scaleToTile
  const sock = sockets?.[fx.socket] || { x: 0, y: 0, rot: 0 }
  const sx = effAnchorX + (Number(sock.x) || 0) * (tileSize / Math.max(1, frameW))
  const sy = effAnchorY - (Number(sock.y) || 0) * scaleToTile
  const sockRot = -(Number(sock.rot) || 0) * (Math.PI / 180)

  const ox = (Number(fx.offsetX) || 0) * unitScale
  const oy = -(Number(fx.offsetY) || 0) * unitScale
  const scX = (Number(fx.scaleX ?? fx.scale) || 1) * unitScale * state.scaleMul
  const scY = (Number(fx.scaleY ?? fx.scale) || scX) * unitScale * state.scaleMul
  const rotRad = -((Number(fx.rotation) || 0) + state.rotDelta) * (Math.PI / 180)
  const needsPersp = Math.abs((Number(fx.scaleX ?? fx.scale) || 1) - (Number(fx.scaleY ?? fx.scale) || 1)) > 0.05 && Math.abs(Number(fx.spin) || 0) > 1

  ctx.save()
  if (fx.blend === "additive") ctx.globalCompositeOperation = "lighter"
  else if (fx.blend === "screen") ctx.globalCompositeOperation = "screen"
  else if (fx.blend === "multiply") ctx.globalCompositeOperation = "multiply"
  ctx.globalAlpha = Math.max(0, Math.min(1, state.alpha))
  ctx.translate(sx, sy)
  if (fx.socket !== "socket_root") ctx.rotate(sockRot)
  ctx.translate(ox, oy)
  if (needsPersp) {
    ctx.scale(scX, scY)
    ctx.rotate(rotRad)
  } else {
    ctx.rotate(rotRad)
    ctx.scale(scX, scY)
  }
  ctx.drawImage(vfxCvs, -vfxCvs.width * 0.5, -vfxCvs.height * 0.5)
  ctx.restore()
}

export function pickReviewSampleIndices(frameCount, duration, eventTimes) {
  if (frameCount <= 4) return Array.from({ length: frameCount }, (_, i) => i)
  const picks = new Set([0, Math.floor(frameCount * 0.3), Math.floor(frameCount * 0.6), frameCount - 1])
  if (Array.isArray(eventTimes) && eventTimes.length && duration > 1e-4) {
    const hitEv = eventTimes.find((e) => /hit|slash/i.test(e.name)) || eventTimes[0]
    const hitIdx = Math.max(0, Math.min(frameCount - 1, Math.round((hitEv.time / duration) * frameCount)))
    // Replace closest non-zero pick with exact hit frame
    let best = -1, bestDist = Infinity
    for (const p of picks) {
      if (p === 0) continue
      const d = Math.abs(p - hitIdx)
      if (d < bestDist) { bestDist = d; best = p }
    }
    if (best >= 0 && !picks.has(hitIdx)) { picks.delete(best); picks.add(hitIdx) }
  }
  return [...picks].sort((a, b) => a - b).slice(0, 4)
}

export async function buildReviewContactSheetPng({
  rows,
  vfxLayers = [],
  vfxCanvases = new Map(),
  frameW,
  frameH,
  anchorX,
  anchorY,
  flipX = false,
  tileSize = 224,
}) {
  if (!Array.isArray(rows) || !rows.length) return null
  const cols = 5 // 4 composited sequence frames + 1 right-hand 2.5x hand-grip close-up
  const pad = 6
  const headerH = 26
  const sheetW = cols * tileSize + (cols + 1) * pad
  const sheetH = headerH + rows.length * (tileSize + pad) + pad

  const canvas = document.createElement("canvas")
  canvas.width = sheetW
  canvas.height = sheetH
  const ctx = canvas.getContext("2d")
  ctx.fillStyle = "#11121a"
  ctx.fillRect(0, 0, sheetW, sheetH)

  ctx.fillStyle = "#e2e8f0"
  ctx.font = "bold 13px sans-serif"
  ctx.fillText("COMPOSITED REVIEW SHEET (Real Spine Additive VFX + Cyan Ground Line + Right Column 2.5x Hand-Grip Close-Up)", pad, 18)

  const backLayers = vfxLayers.filter((l) => l.layer === "back")
  const frontLayers = vfxLayers.filter((l) => l.layer !== "back")
  const groundYInTile = tileSize - anchorY * (tileSize / Math.max(1, frameH))

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]
    const ty = headerH + r * (tileSize + pad)
    const frames = row.frames || []
    let zoomCandidate = frames[0] || null

    for (let c = 0; c < 4; c++) {
      const tx = pad + c * (tileSize + pad)
      ctx.fillStyle = "#1a1c28"
      ctx.fillRect(tx, ty, tileSize, tileSize)
      ctx.strokeStyle = "#2e3248"
      ctx.lineWidth = 1
      ctx.strokeRect(tx + 0.5, ty + 0.5, tileSize - 1, tileSize - 1)

      const item = frames[c]
      if (!item?.canvas) continue
      if (item.isHit || (!zoomCandidate?.isHit && c === Math.min(2, frames.length - 1))) zoomCandidate = item

      ctx.save()
      ctx.beginPath(); ctx.rect(tx, ty, tileSize, tileSize); ctx.clip()
      ctx.translate(tx, ty)

      // Ground baseline
      ctx.strokeStyle = "rgba(56, 189, 248, 0.55)"
      ctx.setLineDash([4, 3])
      ctx.beginPath(); ctx.moveTo(0, groundYInTile); ctx.lineTo(tileSize, groundYInTile); ctx.stroke()
      ctx.setLineDash([])

      // Back VFX layers (e.g., ground lotus magic circle)
      for (const fx of backLayers) {
        const st = evalVfxLayerAtTime(fx, row.name, item.relTime, row.duration, row.events)
        drawVfxLayerOnTile(ctx, fx, vfxCanvases.get(fx.regionName), item.sockets, tileSize, frameW, frameH, anchorX, anchorY, flipX, st)
      }

      // Character + 3D weapon frame
      ctx.drawImage(item.canvas, 0, 0, frameW, frameH, 0, 0, tileSize, tileSize)

      // Front VFX layers (e.g., slash crescent, hit spark, blade tip glint)
      for (const fx of frontLayers) {
        const st = evalVfxLayerAtTime(fx, row.name, item.relTime, row.duration, row.events)
        drawVfxLayerOnTile(ctx, fx, vfxCanvases.get(fx.regionName), item.sockets, tileSize, frameW, frameH, anchorX, anchorY, flipX, st)
      }

      // Label badge
      const tag = row.name + " · " + item.relTime.toFixed(2) + "s" + (item.isHit ? " [HIT]" : "")
      ctx.fillStyle = item.isHit ? "rgba(192, 38, 211, 0.85)" : "rgba(15, 23, 42, 0.78)"
      ctx.fillRect(0, 0, Math.min(tileSize, tag.length * 7.4 + 12), 18)
      ctx.fillStyle = "#f8fafc"
      ctx.font = "bold 11px sans-serif"
      ctx.fillText(tag, 6, 13)
      ctx.restore()
    }

    // Column 5: 2.5x Hand + Weapon Grip Close-Up centered on socket_hand_r
    const zx = pad + 4 * (tileSize + pad)
    ctx.fillStyle = "#161822"
    ctx.fillRect(zx, ty, tileSize, tileSize)
    ctx.strokeStyle = "#c084fc"
    ctx.lineWidth = 1.5
    ctx.strokeRect(zx + 0.5, ty + 0.5, tileSize - 1, tileSize - 1)
    if (zoomCandidate?.canvas) {
      const effAX = flipX ? frameW - anchorX : anchorX
      const hr = zoomCandidate.sockets?.socket_hand_r || { x: 0, y: frameH * 0.35 }
      const handPxX = effAX + (Number(hr.x) || 0)
      const handPxY = frameH - (anchorY + (Number(hr.y) || 0))
      const cropSize = Math.round(Math.min(frameW, frameH) / 2.5)
      const sx = Math.max(0, Math.min(frameW - cropSize, Math.round(handPxX - cropSize * 0.5)))
      const sy = Math.max(0, Math.min(frameH - cropSize, Math.round(handPxY - cropSize * 0.5)))

      ctx.save()
      ctx.beginPath(); ctx.rect(zx, ty, tileSize, tileSize); ctx.clip()
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(zoomCandidate.canvas, sx, sy, cropSize, cropSize, zx, ty, tileSize, tileSize)
      // Crosshair on projected palm center
      const cx = zx + ((handPxX - sx) / cropSize) * tileSize
      const cy = ty + ((handPxY - sy) / cropSize) * tileSize
      ctx.strokeStyle = "rgba(244, 63, 94, 0.85)"
      ctx.lineWidth = 1.2
      ctx.beginPath(); ctx.moveTo(cx - 8, cy); ctx.lineTo(cx + 8, cy); ctx.moveTo(cx, cy - 8); ctx.lineTo(cx, cy + 8); ctx.stroke()
      ctx.fillStyle = "rgba(88, 28, 135, 0.85)"
      ctx.fillRect(zx, ty, tileSize, 18)
      ctx.fillStyle = "#f5d0fe"
      ctx.font = "bold 11px sans-serif"
      ctx.fillText("2.5x GRIP · " + row.name + " (" + zoomCandidate.relTime.toFixed(2) + "s)", zx + 6, ty + 13)
      ctx.restore()
    }
  }

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"))
  canvas.width = 0
  canvas.height = 0
  if (!blob) return null
  return new Uint8Array(await blob.arrayBuffer())
}
