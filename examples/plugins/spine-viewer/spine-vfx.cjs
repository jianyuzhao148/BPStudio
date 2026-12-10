"use strict"

const VALID_PRESETS = new Set(["glow", "orb", "magic_circle", "slash", "spark", "flame", "sakura", "sakura_burst"])
const PRESET_ALIASES = {
  star: "glow",
  glint: "glow",
  flare: "glow",
  halo: "glow",
  ring: "magic_circle",
  rune: "magic_circle",
  circle: "magic_circle",
  mandala: "magic_circle",
  array: "magic_circle",
  lotus_circle: "magic_circle",
  arc: "slash",
  crescent: "slash",
  wave: "slash",
  sword_slash: "slash",
  burst: "spark",
  hit: "spark",
  impact: "spark",
  shards: "spark",
  fire: "flame",
  sphere: "orb",
  crystal: "orb",
  petal: "sakura",
  petals: "sakura",
  cherry: "sakura",
  blossom: "sakura",
  cherry_blossom: "sakura",
  falling_petals: "sakura",
  luoying: "sakura",
  petal_burst: "sakura_burst",
  cherry_burst: "sakura_burst",
}
const VALID_SOCKETS = new Set(["socket_root", "socket_hand_r", "socket_hand_l", "socket_weapon_r", "socket_weapon_l", "socket_head"])
const VALID_BLENDS = new Set(["normal", "additive", "multiply", "screen"])

function normalizeMode(raw) {
  const m = String(raw || "always").trim().toLowerCase()
  if (m === "always" || m === "loop") return "always"
  if (m === "on_anim" || m === "anim" || m === "animation") return "on_anim"
  if (m === "on_event" || m === "event") return "on_event"
  if (m === "on_event_or_anim" || m === "event_or_anim") return "on_event_or_anim"
  return "always"
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function round2(n) {
  return Number((Number.isFinite(n) ? n : 0).toFixed(2))
}

function round4(n) {
  return Number((Number.isFinite(n) ? n : 0).toFixed(4))
}

function normalizeHex6(raw, fallback = "ffffff") {
  const clean = String(raw ?? "").trim().replace(/^#/, "")
  if (/^[0-9a-f]{6}$/i.test(clean)) return clean.toLowerCase()
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return (clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]).toLowerCase()
  }
  return fallback
}

function hexRgba(rgb6, alpha01) {
  const a = clamp(Math.round(clamp(alpha01, 0, 1) * 255), 0, 255).toString(16).padStart(2, "0")
  return rgb6 + a
}

function sanitizeId(raw, fallback) {
  const s = String(raw ?? "").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "")
  return s || fallback
}

function buildPresetLayers(presetName, themeColor = "#ffd866") {
  const color = "#" + normalizeHex6(themeColor, "ffd866")
  const p = String(presetName || "none").trim().toLowerCase()
  if (!p || p === "none") return []
  if (p === "mage_staff") {
    return [
      { id: "staff_glow", preset: "glow", socket: "socket_weapon_r", layer: "front", blend: "additive", mode: "always", color, size: 176, scale: 0.72, pulse: 0.24, spin: 45, alpha: 0.92 },
      { id: "cast_circle", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_anim", animPattern: "cast|magic|spell|skill|attack|wave", color, size: 256, scale: 1.25, scaleY: 0.36, spin: 120, alpha: 0.85 },
      { id: "cast_spark", preset: "spark", socket: "socket_weapon_r", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "attack_hit", animPattern: "cast|magic|spell|skill|attack", color, size: 192, scale: 1.05, spin: -160, alpha: 0.96 },
    ]
  }
  if (p === "sword_slash") {
    return [
      { id: "blade_glow", preset: "glow", socket: "socket_weapon_r", layer: "front", blend: "additive", mode: "always", color, size: 160, scale: 0.34, pulse: 0.16, alpha: 0.68 },
      { id: "attack_slash", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "Hit", animPattern: "attack|action1|slash|skill", color, size: 256, offsetX: 54, offsetY: 112, scaleX: 1.35, scaleY: 1.15, rotation: -15, spin: -160, alpha: 0.96, duration: 0.20 },
      { id: "hit_spark", preset: "spark", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event", eventName: "Hit", color: "#ffe49e", size: 192, offsetX: 88, offsetY: 118, scale: 0.78, spin: 90, alpha: 0.95, duration: 0.16 },
    ]
  }
  if (p === "floating_orb") {
    return [
      { id: "artifact_halo", preset: "glow", socket: "socket_root", layer: "front", blend: "additive", mode: "always", color, size: 192, offsetX: 88, offsetY: 225, scale: 0.78, bobY: 14, pulse: 0.22, spin: -45, alpha: 0.80 },
      { id: "artifact_orb", preset: "orb", socket: "socket_root", layer: "front", blend: "normal", mode: "always", color, size: 160, offsetX: 88, offsetY: 225, scale: 0.52, bobY: 14, spin: 24, alpha: 1.0 },
      { id: "cast_circle", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_anim", animPattern: "cast|magic|spell|skill|attack|wave", color, size: 256, scale: 1.22, scaleY: 0.36, spin: 110, alpha: 0.84 },
    ]
  }
  if (p === "flame_weapon") {
    const fCol = themeColor && themeColor !== "#ffd866" ? color : "#ff7833"
    return [
      { id: "flame_aura", preset: "glow", socket: "socket_weapon_r", layer: "front", blend: "additive", mode: "always", color: fCol, size: 176, scale: 0.86, pulse: 0.22, alpha: 0.76 },
      { id: "weapon_flame", preset: "flame", socket: "socket_weapon_r", layer: "front", blend: "additive", mode: "always", color: fCol, size: 176, scale: 0.76, pulse: 0.28, alpha: 0.95 },
    ]
  }
  if (p === "blade_combo") {
    return [
      { id: "skill_circle", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_anim", animPattern: "combo|skill|victory|action1|action2|win", color, size: 256, offsetX: 0, offsetY: 4, scaleX: 1.32, scaleY: 0.36, spin: 120, alpha: 0.88 },
      { id: "ambient_petal_back", preset: "sakura", socket: "socket_root", layer: "back", blend: "normal", mode: "always", color, size: 176, offsetX: -18, offsetY: 168, scale: 0.90, driftX: -115, driftY: -225, swayX: 28, phase: 0.12, spin: -48, alpha: 0.78 },
      { id: "ambient_petal_front", preset: "sakura", socket: "socket_root", layer: "front", blend: "normal", mode: "always", color: "#ffd1ea", size: 176, offsetX: 34, offsetY: 162, scale: 0.98, driftX: -125, driftY: -245, swayX: 34, phase: 0.52, spin: -56, alpha: 0.84 },
      { id: "slash_horiz_outer", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo_1|skill|action1a|action2", color, size: 288, offsetX: 88, offsetY: 108, scaleX: 1.72, scaleY: 1.38, rotation: -10, spin: -210, alpha: 0.98, duration: 0.22 },
      { id: "slash_horiz_core", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo_1|skill|action1a|action2", color: "#fff3c4", size: 240, offsetX: 96, offsetY: 108, scaleX: 1.38, scaleY: 0.95, rotation: -6, spin: -230, alpha: 0.95, duration: 0.16 },
      { id: "slash_rising_outer", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_2|action1b", color, size: 296, offsetX: 88, offsetY: 122, scaleX: 1.76, scaleY: 1.48, rotation: -52, spin: 240, alpha: 0.98, duration: 0.24 },
      { id: "slash_rising_core", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_2|action1b", color: "#fff6cc", size: 248, offsetX: 94, offsetY: 124, scaleX: 1.42, scaleY: 1.05, rotation: -48, spin: 260, alpha: 0.96, duration: 0.17 },
      { id: "slash_cleave_outer", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_3|action1c", color, size: 304, offsetX: 92, offsetY: 124, scaleX: 1.85, scaleY: 1.62, rotation: 38, spin: -260, alpha: 1.0, duration: 0.26 },
      { id: "slash_cleave_core", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_3|action1c", color: "#fff0b8", size: 256, offsetX: 98, offsetY: 118, scaleX: 1.48, scaleY: 1.18, rotation: 42, spin: -280, alpha: 0.98, duration: 0.18 },
      { id: "slam_shockwave", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_3|action1c", color: "#f6c4ff", size: 256, offsetX: 98, offsetY: 8, scaleX: 1.65, scaleY: 0.42, spin: 180, alpha: 0.95, duration: 0.28 },
      { id: "hit_spark", preset: "spark", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo|skill|action1|action2", color: "#ffe99e", size: 224, offsetX: 118, offsetY: 102, scaleX: 1.12, scaleY: 1.12, spin: 120, alpha: 1.0, duration: 0.18 },
      { id: "slash_petal_burst", preset: "sakura_burst", socket: "socket_root", layer: "front", blend: "normal", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo|skill|action1|action2", color, size: 256, offsetX: 92, offsetY: 116, scale: 1.28, driftX: 118, driftY: -72, spin: -115, alpha: 0.96, duration: 0.42 },
    ]
  }
  if (p === "greatsword_polearm") {
    return [
      { id: "weapon_ember", preset: "glow", socket: "socket_weapon_r", layer: "front", blend: "additive", mode: "always", color, size: 160, scale: 0.44, pulse: 0.18, alpha: 0.72 },
      { id: "heavy_circle", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_anim", animPattern: "combo|skill|victory|action1|action2|win", color, size: 256, offsetX: 0, offsetY: 4, scaleX: 1.45, scaleY: 0.38, spin: 96, alpha: 0.86 },
      { id: "heavy_sweep_outer", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo_1|skill|action1a|action2", color, size: 304, offsetX: 96, offsetY: 110, scaleX: 1.92, scaleY: 1.45, rotation: -8, spin: -195, alpha: 0.98, duration: 0.26 },
      { id: "heavy_sweep_core", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo_1|skill|action1a|action2", color: "#fff2c2", size: 256, offsetX: 102, offsetY: 110, scaleX: 1.52, scaleY: 1.02, rotation: -4, spin: -210, alpha: 0.95, duration: 0.18 },
      { id: "heavy_thrust_outer", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_2|action1b", color, size: 304, offsetX: 108, offsetY: 122, scaleX: 1.95, scaleY: 1.15, rotation: -38, spin: 210, alpha: 0.98, duration: 0.24 },
      { id: "heavy_cleave_outer", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_3|action1c", color, size: 320, offsetX: 98, offsetY: 128, scaleX: 2.05, scaleY: 1.76, rotation: 42, spin: -270, alpha: 1.0, duration: 0.28 },
      { id: "heavy_cleave_core", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_3|action1c", color: "#fff4c6", size: 256, offsetX: 104, offsetY: 122, scaleX: 1.62, scaleY: 1.24, rotation: 46, spin: -285, alpha: 0.98, duration: 0.20 },
      { id: "ground_shatter", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_2|combo_3|action1b|action1c", color, size: 288, offsetX: 108, offsetY: 6, scaleX: 1.82, scaleY: 0.44, spin: 190, alpha: 0.96, duration: 0.30 },
      { id: "heavy_spark", preset: "spark", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo|skill|action1|action2", color: "#ffe799", size: 240, offsetX: 124, offsetY: 106, scale: 1.24, spin: 130, alpha: 1.0, duration: 0.20 },
    ]
  }
  if (p === "arcane_mage") {
    return [
      { id: "staff_star", preset: "glow", socket: "socket_weapon_r", layer: "front", blend: "additive", mode: "always", color, size: 184, scale: 0.72, pulse: 0.24, spin: 55, alpha: 0.92 },
      { id: "arcane_orb_halo", preset: "glow", socket: "socket_root", layer: "back", blend: "additive", mode: "always", color, size: 176, offsetX: -54, offsetY: 215, scale: 0.66, bobY: 12, pulse: 0.20, spin: -48, alpha: 0.76 },
      { id: "arcane_orb", preset: "orb", socket: "socket_root", layer: "front", blend: "normal", mode: "always", color, size: 144, offsetX: -54, offsetY: 215, scale: 0.44, bobY: 12, spin: 28, alpha: 0.96 },
      { id: "ritual_circle", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_anim", animPattern: "attack|combo|skill|cast|victory|action1|action2|win", color, size: 288, offsetX: 0, offsetY: 6, scaleX: 1.48, scaleY: 0.38, spin: 135, alpha: 0.92 },
      { id: "spell_wave", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo_1|combo_2|skill|action1a|action1b|action2", color, size: 272, offsetX: 104, offsetY: 126, scaleX: 1.56, scaleY: 1.25, rotation: -18, spin: -190, alpha: 0.95, duration: 0.22 },
      { id: "meteor_burst", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_3|skill|action1c|action2", color: "#fff2c6", size: 288, offsetX: 108, offsetY: 12, scaleX: 1.72, scaleY: 0.45, spin: 210, alpha: 0.95, duration: 0.30 },
      { id: "arcane_spark", preset: "spark", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo|skill|cast|action1|action2", color: "#fff2bd", size: 240, offsetX: 118, offsetY: 126, scale: 1.18, spin: -160, alpha: 1.0, duration: 0.20 },
    ]
  }
  if (p === "dual_assassin") {
    return [
      { id: "twin_glow_r", preset: "glow", socket: "socket_weapon_r", layer: "front", blend: "additive", mode: "always", color, size: 144, scale: 0.36, pulse: 0.18, alpha: 0.74 },
      { id: "twin_glow_l", preset: "glow", socket: "socket_weapon_l", layer: "front", blend: "additive", mode: "always", color, size: 144, scale: 0.36, pulse: 0.18, alpha: 0.74 },
      { id: "shadow_circle", preset: "magic_circle", socket: "socket_root", layer: "back", blend: "additive", mode: "on_anim", animPattern: "combo|skill|victory|action1|action2|win", color, size: 256, offsetX: 0, offsetY: 4, scaleX: 1.28, scaleY: 0.34, spin: 165, alpha: 0.84 },
      { id: "cross_slash_a", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo_1|skill|action1a|action2", color, size: 272, offsetX: 86, offsetY: 110, scaleX: 1.68, scaleY: 1.32, rotation: -22, spin: -240, alpha: 0.98, duration: 0.20 },
      { id: "cross_slash_b", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo_2|skill|action1b|action2", color: "#fff2c6", size: 256, offsetX: 90, offsetY: 116, scaleX: 1.62, scaleY: 1.28, rotation: 34, spin: 250, alpha: 0.96, duration: 0.20 },
      { id: "cyclone_finisher", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_3|action1c", color, size: 304, offsetX: 90, offsetY: 116, scaleX: 1.92, scaleY: 1.56, rotation: 12, spin: -310, alpha: 1.0, duration: 0.26 },
      { id: "cyclone_core", preset: "slash", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "combo_3|action1c", color: "#fff6cc", size: 256, offsetX: 94, offsetY: 116, scaleX: 1.48, scaleY: 1.16, rotation: 18, spin: -320, alpha: 0.98, duration: 0.18 },
      { id: "assassin_spark", preset: "spark", socket: "socket_root", layer: "front", blend: "additive", mode: "on_event_or_anim", eventName: "hit", animPattern: "attack|combo|skill|action1|action2", color: "#ffe99e", size: 224, offsetX: 112, offsetY: 110, scale: 1.15, spin: 160, alpha: 1.0, duration: 0.17 },
    ]
  }
  return []
}

function parseVfxConfigInput(rawInput) {
  if (rawInput == null || rawInput === "") return []
  let parsed = rawInput
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim()
    if (!trimmed) return []
    try {
      parsed = JSON.parse(trimmed)
    } catch (err) {
      throw new Error("Spine 特效配置 JSON 解析失败：" + (err?.message || String(err)))
    }
  }
  if (Array.isArray(parsed)) return parsed
  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.layers)) return parsed.layers
    if (Array.isArray(parsed.vfx)) return parsed.vfx
  }
  return []
}

function resolveVfxPlan({ vfxPreset = "none", vfxConfig = null, vfxColor = "#ffd866" } = {}) {
  const customList = parseVfxConfigInput(vfxConfig)
  const rawList = (vfxPreset === "custom" || (customList.length > 0 && (!vfxPreset || vfxPreset === "none")))
    ? customList
    : buildPresetLayers(vfxPreset, vfxColor)

  const layers = []
  const captureRequests = []
  const warnings = []
  const seenRegions = new Set()

  for (let i = 0; i < rawList.length && layers.length < 16; i++) {
    const item = rawList[i]
    if (!item || typeof item !== "object") continue
    const id = sanitizeId(item.id || item.name || item.preset || item.type, "fx_" + i)
    const rawPreset = String(item.preset || item.type || item.shape || item.kind || item.style || "").trim().toLowerCase()
    const mappedPreset = PRESET_ALIASES[rawPreset] || rawPreset
    const imagePath = typeof item.imagePath === "string" ? item.imagePath.trim() : ""
    let preset = "glow"
    if (VALID_PRESETS.has(mappedPreset)) {
      preset = mappedPreset
    } else if (!imagePath && rawPreset) {
      warnings.push("特效层「" + id + "」的 preset \"" + rawPreset + "\" 无法识别，已回退为 glow（合法值：glow/orb/magic_circle/slash/spark/flame/sakura/sakura_burst）")
    }
    const color = "#" + normalizeHex6(item.color || vfxColor, "ffd866")
    const size = clamp(Math.round(Number(item.size) || 224), 48, 384)
    const regionName = "vfx_" + id + "_" + i
    const rawSocket = String(item.socket || item.bone || "").trim().toLowerCase()
    const socket = VALID_SOCKETS.has(rawSocket) ? rawSocket : "socket_weapon_r"
    const blend = VALID_BLENDS.has(String(item.blend || "").toLowerCase())
      ? String(item.blend).toLowerCase()
      : (preset === "orb" || preset === "sakura" || preset === "sakura_burst" || imagePath ? "normal" : "additive")
    const rawLayer = String(item.layer || item.order || "").trim().toLowerCase()
    const layer = rawLayer === "back" ? "back" : "front"
    const mode = normalizeMode(item.mode ?? item.trigger ?? "always")
    const animPattern = typeof item.animPattern === "string" && item.animPattern.trim()
      ? item.animPattern.trim()
      : (Array.isArray(item.animations) ? item.animations.map((s) => String(s || "").trim()).filter(Boolean).join("|") : "")
    const eventName = typeof (item.eventName ?? item.event) === "string" ? String(item.eventName ?? item.event).trim() : ""
    const scaleX = clamp(Number(item.scaleX ?? item.scale) || 1, 0.08, 4)
    const scaleY = clamp(Number(item.scaleY ?? item.scale) || scaleX, 0.08, 4)
    const offsetX = Number(item.offsetX ?? item.x) || 0
    const offsetY = Number(item.offsetY ?? item.y) || 0
    const driftX = Number(item.driftX) || 0
    const driftY = Number(item.driftY) || 0
    const swayX = Number(item.swayX) || 0
    const phase = ((Number(item.phase) || 0) % 1 + 1) % 1
    const spin = Number(item.spin ?? item.spinSpeed) || 0
    const alpha = clamp(Number(item.alpha ?? item.opacity ?? 0.9), 0, 1)
    const pulseRaw = item.pulse === true ? 0.18 : Number(item.pulse)
    const pulse = clamp(Number.isFinite(pulseRaw) ? pulseRaw : 0, 0, 0.8)
    const duration = clamp(Number(item.duration) || 0.22, 0.08, 0.8)

    if ((preset === "slash" || preset === "spark" || preset === "sakura_burst") && mode === "always") {
      warnings.push("特效层「" + id + "」(" + preset + ") 被设为 always 常驻，待机/跑动画面会出现常驻爆发特效；应改为 on_event 或 on_event_or_anim")
    }
    if (preset === "magic_circle" && (mode === "always" || layer !== "back")) {
      warnings.push("特效层「" + id + "」(magic_circle) 应置于 layer:\"back\" 且 mode:\"on_anim\"，避免常驻或遮挡角色主体")
    }
    if ((socket === "socket_weapon_r" || socket === "socket_weapon_l") && Math.hypot(offsetX, offsetY) > 24) {
      warnings.push("特效层「" + id + "」挂在 " + socket + " 但偏移过大 (" + offsetX + "," + offsetY + ")，会导致特效飘离刀尖；大范围刀光建议改挂 socket_root")
    }

    layers.push({
      id,
      boneName: "vfx_" + i + "_" + id,
      slotName: "vfx_" + i + "_" + id,
      regionName,
      preset,
      imagePath,
      color,
      tintHex6: imagePath ? normalizeHex6(item.tint || "ffffff", "ffffff") : "ffffff",
      size,
      socket,
      blend,
      layer,
      mode,
      animPattern,
      eventName,
      offsetX,
      offsetY,
      driftX,
      driftY,
      swayX,
      phase,
      rotation: Number(item.rotation) || 0,
      scaleX,
      scaleY,
      bobY: Number(item.bobY) || 0,
      pulse,
      spin,
      alpha,
      duration,
    })

    if (!seenRegions.has(regionName)) {
      seenRegions.add(regionName)
      captureRequests.push({
        regionName,
        preset,
        color,
        size,
        imagePath,
        screenAlpha: item.screenAlpha === true,
      })
    }
  }

  return { layers, captureRequests, warnings }
}

function unwrapAngles(samples) {
  if (!samples.length) return []
  const out = [samples[0].rot || 0]
  for (let i = 1; i < samples.length; i++) {
    let cur = samples[i].rot || 0
    const prev = out[i - 1]
    while (cur - prev > 180) cur -= 360
    while (cur - prev < -180) cur += 360
    out.push(cur)
  }
  return out
}

function matchesAnimPattern(animName, pattern) {
  if (!pattern) return false
  try {
    return new RegExp(pattern, "i").test(String(animName || ""))
  } catch {
    return String(animName || "").toLowerCase().includes(String(pattern).toLowerCase())
  }
}

function buildLoopingVfxTimelines(fx, duration, unitScale) {
  const dur = Math.max(0.1, duration)
  const boneTl = {}
  const slotTl = {}

  const hasDrift = Math.abs(fx.driftX) > 0.5 || Math.abs(fx.driftY) > 0.5
  if (hasDrift) {
    const phase = clamp(Number(fx.phase) || 0, 0, 0.999)
    const dx = (fx.driftX || 0) * unitScale
    const dy = (fx.driftY || 0) * unitScale
    const sway = (fx.swayX || 0) * unitScale
    const evalPos = (p) => ({
      x: round2((p - 0.5) * dx + Math.sin((p + phase) * Math.PI * 2) * sway),
      y: round2((p - 0.5) * dy),
    })
    const evalAlpha = (p) => {
      if (p <= 0.001 || p >= 0.999) return 0
      if (p < 0.16) return fx.alpha * (p / 0.16)
      if (p > 0.78) return fx.alpha * Math.max(0, (1 - p) / 0.22)
      return fx.alpha * (0.90 + 0.10 * Math.sin(p * Math.PI * 3))
    }

    const uWrap = phase > 0.02 && phase < 0.98 ? 1 - phase : -1
    const sampleUs = []
    const steps = 10
    for (let s = 0; s <= steps; s++) sampleUs.push(s / steps)
    if (uWrap > 0) {
      const eps = 0.004
      sampleUs.push(Math.max(0.001, uWrap - eps), uWrap)
    }
    const uniqUs = [...new Set(sampleUs.map((u) => Number(u.toFixed(4))))].sort((a, b) => a - b)

    const transKeys = []
    const rgbaKeys = []
    const scaleKeys = []
    for (let k = 0; k < uniqUs.length; k++) {
      const u = uniqUs[k]
      const time = round4(u * dur)
      const isBeforeWrap = uWrap > 0 && Math.abs(u - Math.max(0.001, uWrap - 0.004)) < 1e-4
      const isAtWrap = uWrap > 0 && Math.abs(u - uWrap) < 1e-4
      let p
      if (isBeforeWrap) p = 1.0
      else if (isAtWrap) p = 0.0
      else if (u >= 0.9999 && uWrap < 0) p = 1.0
      else p = (u + phase) % 1

      const pos = evalPos(p)
      const a = isBeforeWrap || isAtWrap ? 0 : evalAlpha(p)
      transKeys.push({ time, x: pos.x, y: pos.y, ...(isBeforeWrap ? { curve: "stepped" } : {}) })
      rgbaKeys.push({ time, color: hexRgba(fx.tintHex6, a) })
      if (fx.preset === "sakura") {
        const sx = round2(0.92 + 0.14 * Math.sin((p + phase) * Math.PI * 4))
        const sy = round2(0.94 + 0.08 * Math.cos((p + phase) * Math.PI * 3))
        scaleKeys.push({ time, x: sx, y: sy })
      }
    }
    boneTl.translate = transKeys
    if (scaleKeys.length) boneTl.scale = scaleKeys
    if (Math.abs(fx.spin) > 1) {
      const totalDeg = clamp(fx.spin * dur, -180, 180)
      boneTl.rotate = [
        { time: 0, value: 0 },
        { time: round4(dur * 0.5), value: round2(totalDeg * 0.5) },
        { time: round4(dur), value: round2(totalDeg) },
      ]
    }
    slotTl.attachment = [{ time: 0, name: fx.regionName }]
    slotTl.rgba = rgbaKeys
    return { boneTl, slotTl }
  }

  if (Math.abs(fx.bobY) > 0.1) {
    const amp = fx.bobY * unitScale
    boneTl.translate = [
      { time: 0, x: 0, y: 0 },
      { time: round4(dur * 0.25), x: 0, y: round2(amp) },
      { time: round4(dur * 0.5), x: 0, y: 0 },
      { time: round4(dur * 0.75), x: 0, y: round2(-amp) },
      { time: round4(dur), x: 0, y: 0 },
    ]
  }

  if (Math.abs(fx.spin) > 1) {
    const totalDeg = Math.round((fx.spin * dur) / 90) * 90 || (fx.spin > 0 ? 90 : -90)
    const steps = Math.max(2, Math.min(8, Math.ceil(Math.abs(totalDeg) / 90)))
    const rotKeys = []
    for (let s = 0; s <= steps; s++) {
      rotKeys.push({ time: round4((s / steps) * dur), value: round2((s / steps) * totalDeg) })
    }
    boneTl.rotate = rotKeys
  }

  if (fx.pulse > 0.01) {
    const hi = round2(1 + fx.pulse)
    const lo = round2(Math.max(0.5, 1 - fx.pulse * 0.55))
    boneTl.scale = [
      { time: 0, x: 1, y: 1 },
      { time: round4(dur * 0.25), x: hi, y: hi },
      { time: round4(dur * 0.5), x: 1, y: 1 },
      { time: round4(dur * 0.75), x: lo, y: lo },
      { time: round4(dur), x: 1, y: 1 },
    ]
  }

  const baseA = fx.alpha
  const hiA = clamp(baseA * 1.12, 0, 1)
  const loA = clamp(baseA * 0.72, 0, 1)
  slotTl.attachment = [{ time: 0, name: fx.regionName }]
  slotTl.rgba = [
    { time: 0, color: hexRgba(fx.tintHex6, baseA) },
    { time: round4(dur * 0.35), color: hexRgba(fx.tintHex6, hiA) },
    { time: round4(dur * 0.7), color: hexRgba(fx.tintHex6, loA) },
    { time: round4(dur), color: hexRgba(fx.tintHex6, baseA) },
  ]
  return { boneTl, slotTl }
}

function buildBurstVfxTimelines(fx, duration, triggerTimes, unitScale = 1) {
  const dur = Math.max(0.1, duration)
  const boneTl = {}
  const slotTl = {}
  const burstLen = clamp(Number(fx.duration) || 0.22, 0.08, Math.min(0.65, dur * 0.72))
  const rawTimes = triggerTimes.length ? triggerTimes.slice().sort((a, b) => a - b) : [round4(dur * 0.45)]

  const attKeys = [{ time: 0, name: null }]
  const rgbaKeys = [{ time: 0, color: hexRgba(fx.tintHex6, 0) }]
  const scaleKeys = [{ time: 0, x: 0.45, y: 0.45 }]
  const rotKeys = Math.abs(fx.spin) > 1 ? [] : null
  const hasBurstDrift = Math.abs(fx.driftX) > 0.5 || Math.abs(fx.driftY) > 0.5
  const transKeys = hasBurstDrift ? [{ time: 0, x: 0, y: 0 }] : null
  const bdx = (fx.driftX || 0) * unitScale
  const bdy = (fx.driftY || 0) * unitScale
  const sweep = clamp(fx.spin * 0.42, -160, 160)

  let lastEnd = 0
  for (const rawT of rawTimes) {
    const t0 = clamp(rawT, Math.max(0.02, lastEnd + 0.01), Math.max(0.04, dur - 0.04))
    const tStart = round4(Math.max(lastEnd, t0 - Math.min(0.028, burstLen * 0.16)))
    const tPeak = round4(Math.min(dur, t0 + Math.min(0.032, burstLen * 0.18)))
    const tEnd = round4(Math.min(dur, tStart + burstLen))
    if (tEnd <= tStart + 1e-4) continue
    if (tStart > 0.001) {
      rgbaKeys.push({ time: tStart, color: hexRgba(fx.tintHex6, Math.min(1, fx.alpha * 0.65)) })
    } else {
      rgbaKeys[0].color = hexRgba(fx.tintHex6, Math.min(1, fx.alpha * 0.65))
    }
    attKeys.push({ time: tStart, name: fx.regionName })
    attKeys.push({ time: tEnd, name: null })
    rgbaKeys.push({ time: tPeak, color: hexRgba(fx.tintHex6, fx.alpha) })
    rgbaKeys.push({ time: tEnd, color: hexRgba(fx.tintHex6, 0) })
    scaleKeys.push({ time: tStart, x: 0.72, y: 0.72 })
    scaleKeys.push({ time: tPeak, x: 1.20, y: 1.20 })
    scaleKeys.push({ time: tEnd, x: 1.32, y: 1.32 })
    if (transKeys) {
      transKeys.push({ time: tStart, x: 0, y: 0 })
      transKeys.push({ time: tPeak, x: round2(bdx * 0.45), y: round2(bdy * 0.30) })
      transKeys.push({ time: tEnd, x: round2(bdx), y: round2(bdy) })
    }
    if (rotKeys) {
      rotKeys.push({ time: tStart, value: round2(-sweep * 0.45) })
      rotKeys.push({ time: tPeak, value: 0 })
      rotKeys.push({ time: tEnd, value: round2(sweep * 0.55) })
    }
    lastEnd = tEnd
  }
  if (lastEnd < dur - 0.001) rgbaKeys.push({ time: round4(dur), color: hexRgba(fx.tintHex6, 0) })

  slotTl.attachment = attKeys
  slotTl.rgba = rgbaKeys
  boneTl.scale = scaleKeys
  if (transKeys && transKeys.length) boneTl.translate = transKeys
  if (rotKeys && rotKeys.length) boneTl.rotate = rotKeys
  return { boneTl, slotTl }
}

function applySocketsAndVfxToSpineDoc({
  spineDoc,
  captureResult,
  plannedAnimations = [],
  vfxLayers = [],
  exportSockets = true,
}) {
  const frameH = Math.round(captureResult.frameHeight || 384)
  const unitScale = frameH / 512
  const planById = new Map(plannedAnimations.map((p) => [p.id, p]))
  const regionByName = new Map((captureResult.vfxRegions ?? []).map((r) => [r.name, r]))

  // 1. Discover all projected socket bone names present across clips
  const socketNames = new Set()
  if (exportSockets !== false) {
    socketNames.add("socket_root")
    for (const clip of captureResult.clips ?? []) {
      for (const k of Object.keys(clip.sockets || {})) socketNames.add(k)
    }
  }
  for (const fx of vfxLayers) {
    if (fx.socket) socketNames.add(fx.socket)
  }

  const orderedSockets = ["socket_root", "socket_hand_r", "socket_hand_l", "socket_weapon_r", "socket_weapon_l", "socket_head"]
    .filter((k) => socketNames.has(k))
  for (const name of orderedSockets) {
    if (!spineDoc.bones.some((b) => b.name === name)) {
      spineDoc.bones.push({ name, parent: "root" })
    }
  }

  // 2. Register VFX child bones, back/front slots (with Additive/Normal blend), and default skin region attachments
  const backSlots = []
  const frontSlots = []
  const activeLayers = []
  for (const fx of vfxLayers) {
    const region = regionByName.get(fx.regionName)
    if (!region) continue
    activeLayers.push({ fx, region })
    const parentSocket = socketNames.has(fx.socket) ? fx.socket : "socket_root"
    const needsPerspParent = Math.abs(fx.scaleX - fx.scaleY) > 0.05 && Math.abs(fx.spin) > 1
    if (needsPerspParent) {
      // Split perspective squash (parent) from spin rotation (child) so ground magic circles stay flat on the floor
      const perspBone = fx.boneName + "_persp"
      spineDoc.bones.push({
        name: perspBone,
        parent: parentSocket,
        x: round2(fx.offsetX * unitScale),
        y: round2(fx.offsetY * unitScale),
        scaleX: round2(fx.scaleX * unitScale),
        scaleY: round2(fx.scaleY * unitScale),
      })
      spineDoc.bones.push({
        name: fx.boneName,
        parent: perspBone,
        rotation: round2(fx.rotation),
      })
    } else {
      spineDoc.bones.push({
        name: fx.boneName,
        parent: parentSocket,
        x: round2(fx.offsetX * unitScale),
        y: round2(fx.offsetY * unitScale),
        rotation: round2(fx.rotation),
        scaleX: round2(fx.scaleX * unitScale),
        scaleY: round2(fx.scaleY * unitScale),
      })
    }
    const slotDef = {
      name: fx.slotName,
      bone: fx.boneName,
      ...(fx.blend !== "normal" ? { blend: fx.blend } : {}),
      ...(fx.mode === "always" ? { attachment: fx.regionName, color: hexRgba(fx.tintHex6, fx.alpha) } : {}),
    }
    if (fx.layer === "back") backSlots.push(slotDef)
    else frontSlots.push(slotDef)

    spineDoc.skins[0].attachments[fx.slotName] = {
      [fx.regionName]: {
        width: Math.round(region.origW || region.w || fx.size),
        height: Math.round(region.origH || region.h || fx.size),
      },
    }
  }
  if (backSlots.length || frontSlots.length) {
    const charSlot = spineDoc.slots.find((s) => s.name === "character")
    const otherSlots = spineDoc.slots.filter((s) => s.name !== "character")
    spineDoc.slots = [...backSlots, ...(charSlot ? [charSlot] : []), ...frontSlots, ...otherSlots]
  }

  // 3. Emit per-clip 2D socket bone trajectories + VFX timelines into every Spine animation
  for (const clip of captureResult.clips ?? []) {
    const plan = planById.get(clip.id)
    const spineName = plan?.spineName || clip.name || clip.id
    const animBody = spineDoc.animations[spineName]
    if (!animBody) continue
    const duration = Math.max(1e-3, Number(clip.duration) || 0.5)
    if (!animBody.bones) animBody.bones = {}
    if (!animBody.slots) animBody.slots = {}

    // 3a. 2D socket bone timelines projected from live 3D hand / weapon / head bones
    // Use curve: "stepped" so sockets lock pixel-exact to the discrete character sprite frames during fast swings
    for (const sockName of orderedSockets) {
      if (sockName === "socket_root") continue
      const samples = clip.sockets?.[sockName]
      if (!Array.isArray(samples) || !samples.length) continue
      const unwrapped = unwrapAngles(samples)
      const translate = samples.map((s, idx) => ({
        time: round4(s.time),
        x: round2(s.x),
        y: round2(s.y),
        ...(idx < samples.length - 1 ? { curve: "stepped" } : {}),
      }))
      const rotate = samples.map((s, idx) => ({
        time: round4(s.time),
        value: round2(unwrapped[idx]),
        ...(idx < samples.length - 1 ? { curve: "stepped" } : {}),
      }))
      const lastS = samples[samples.length - 1]
      if (duration > lastS.time + 1e-4) {
        if (translate.length) translate[translate.length - 1].curve = "stepped"
        if (rotate.length) rotate[rotate.length - 1].curve = "stepped"
        translate.push({ time: round4(duration), x: round2(lastS.x), y: round2(lastS.y) })
        rotate.push({ time: round4(duration), value: round2(unwrapped[unwrapped.length - 1]) })
      }
      animBody.bones[sockName] = { translate, rotate }
    }

    // 3b. Procedural / event-driven / animation-driven Spine 4.1 VFX timelines
    const evList = Array.isArray(animBody.events) ? animBody.events : []
    for (const { fx } of activeLayers) {
      if (fx.mode === "always") {
        const { boneTl, slotTl } = buildLoopingVfxTimelines(fx, duration, unitScale)
        if (Object.keys(boneTl).length) animBody.bones[fx.boneName] = boneTl
        animBody.slots[fx.slotName] = slotTl
      } else if (fx.mode === "on_anim") {
        if (matchesAnimPattern(spineName, fx.animPattern)) {
          const { boneTl, slotTl } = buildLoopingVfxTimelines(fx, duration, unitScale)
          if (Object.keys(boneTl).length) animBody.bones[fx.boneName] = boneTl
          animBody.slots[fx.slotName] = slotTl
        } else {
          animBody.slots[fx.slotName] = { attachment: [{ time: 0, name: null }] }
        }
      } else if (fx.mode === "on_event" || fx.mode === "on_event_or_anim") {
        const allowByAnim = !fx.animPattern || matchesAnimPattern(spineName, fx.animPattern)
        const evTarget = fx.eventName ? fx.eventName.toLowerCase() : ""
        const matchedEvTimes = (evTarget && allowByAnim)
          ? evList.filter((e) => String(e.name || "").toLowerCase() === evTarget).map((e) => e.time)
          : []
        const byAnim = fx.mode === "on_event_or_anim" && matchesAnimPattern(spineName, fx.animPattern)
        if (matchedEvTimes.length > 0 || byAnim) {
          const { boneTl, slotTl } = buildBurstVfxTimelines(fx, duration, matchedEvTimes, unitScale)
          if (Object.keys(boneTl).length) animBody.bones[fx.boneName] = boneTl
          animBody.slots[fx.slotName] = slotTl
        } else {
          animBody.slots[fx.slotName] = { attachment: [{ time: 0, name: null }] }
        }
      }
    }

    if (!Object.keys(animBody.bones).length) delete animBody.bones
  }

  return {
    socketNames: orderedSockets,
    vfxLayerIds: activeLayers.map((a) => a.fx.id),
  }
}

module.exports = {
  resolveVfxPlan,
  applySocketsAndVfxToSpineDoc,
}
