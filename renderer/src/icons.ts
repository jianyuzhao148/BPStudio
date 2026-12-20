import type { NodeSpec } from "./types"

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T

export const isMac = typeof navigator !== "undefined"
  && /Mac|iPhone|iPad|iPod/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent)

export const deleteShortcutLabel = isMac ? "⌘⌫" : "Delete"

export function isDeleteShortcut(event: KeyboardEvent | null | undefined): boolean {
  if (!event || event.altKey || event.shiftKey) return false
  if (event.key === "Delete" && !event.ctrlKey && (!event.metaKey || isMac)) return true
  if (isMac && event.metaKey && !event.ctrlKey && event.key === "Backspace") return true
  return false
}

export const glyphs: Record<string, string> = {
  grid: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m0-9h12"/>',
  dashboard: '<rect x="3" y="3" width="7.5" height="7.5" rx="1.6"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.6"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.6"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.6"/>',
  variable: '<path d="M9 4H7a2 2 0 0 0-2 2v4l-2 2 2 2v4a2 2 0 0 0 2 2h2m6-16h2a2 2 0 0 1 2 2v4l2 2-2 2v4a2 2 0 0 1-2 2h-2M10 10l4 4m0-4-4 4"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4.5 4.5"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  minus: '<path d="M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  play: '<path d="m8 5 12 7-12 7z"/>',
  pause: '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
  step: '<path d="M5 12h11m-4-4 4 4-4 4M19 6v12"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 5v2"/>',
  unlock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0m-4 8v2"/>',
  file: '<path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10z"/><path d="M13 3v7h7M8 14h8m-8 3h5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  save: '<path d="M12 3v12m-4-4 4 4 4-4M4 15v5h16v-5"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="9" r="1.5"/><path d="m4 17 5-5 3 3 3-4 5 6"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  flow: '<path d="M5 17V7m0 5h9m0 0 4-5m-4 5 4 5"/><circle cx="19" cy="6" r="1.5"/><circle cx="19" cy="18" r="1.5"/>',
  loop: '<path d="M6 9h13l-3-3m2 9H5l3 3M5 15V9m14 0v6"/>',
  math: '<path d="M4 8h8M8 4v8m6 3h6m-6 4h6"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 10v10"/>',
  code: '<path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-13-2 16"/>',
  agent: '<path d="M12 2.5 14.4 9l6.6 3-6.6 3-2.4 6.5L9.5 15 3 12l6.5-3z"/><path d="M19.5 3v4m-2-2h4"/>',
  undo: '<path d="M8 5 3 10l5 5m-5-5h11a5 5 0 0 1 0 10h-3"/>',
  redo: '<path d="m16 5 5 5-5 5m5-5H10a5 5 0 0 0 0 10h3"/>',
  fit: '<path d="M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
  console: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  clear: '<path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/>',
  link: '<path d="M10 8 8.4 6.4a3.6 3.6 0 0 0-5.1 5.1l3 3a3.6 3.6 0 0 0 5.1 0m2.6 1.5 1.6 1.6a3.6 3.6 0 0 0 5.1-5.1l-3-3a3.6 3.6 0 0 0-5.1 0M9 15l6-6"/>',
  cursor: '<path d="m5 3 14 10-7 1-3 7z"/>',
  layout: '<rect x="3" y="4" width="6" height="5" rx="1"/><rect x="15" y="4" width="6" height="5" rx="1"/><rect x="15" y="15" width="6" height="5" rx="1"/><path d="M9 6.5h6M12 6.5v11h3"/>',
  comment: '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M7 9h10M7 13h6"/>',
  snap: '<path d="M4 9h16M4 15h16M9 4v16M15 4v16"/>',
  shield: '<path d="M12 3 5 6v6c0 4.5 3 7.7 7 9 4-1.3 7-4.5 7-9V6l-7-3Z"/><path d="m9 12 2 2 4-4"/>',
  shieldLock: '<path d="M12 3 5 6v6c0 4.5 3 7.7 7 9 4-1.3 7-4.5 7-9V6l-7-3Z"/><rect x="9" y="11" width="6" height="4.5" rx="1"/><path d="M10.2 11V9.6a1.8 1.8 0 0 1 3.6 0V11"/>',
  wireBundle: '<path d="M3 7h4c2.5 0 3 5 5.5 5H21M3 17h4c2.5 0 3-5 5.5-5"/><circle cx="17.5" cy="12" r="2.2"/>',
  alert: '<path d="M10.3 3.9 1.8 18.2A2 2 0 0 0 3.5 21h17a2 2 0 0 0 1.7-2.8L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4m0 4h.01"/>',
  branch: '<circle cx="6" cy="6" r="2.2"/><circle cx="18" cy="8" r="2.2"/><circle cx="6" cy="18" r="2.2"/><path d="M6 8.2v7.6M18 10.2c0 4-4 5.6-12 5.6"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  radar: '<circle cx="12" cy="12" r="2"/><path d="M8.5 8.5a5 5 0 0 0 0 7m7-7a5 5 0 0 1 0 7M5.5 5.5a9.2 9.2 0 0 0 0 13m13-13a9.2 9.2 0 0 1 0 13"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6L20 9"/><path d="M20 4v5h-5"/>',
}

export const phaseLabels: Record<string, string> = {
  idle: "待运行",
  running: "进行中",
  paused: "等待核查",
  completed: "已完成",
  failed: "失败",
  stopped: "已停止",
}

export function icon(name?: string): string {
  return '<svg class="i" viewBox="0 0 24 24" aria-hidden="true">' + (glyphs[name ?? ""] ?? glyphs.grid) + '</svg>'
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char] ?? char)
}

export function validHexColor(color: unknown): string {
  return typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color.trim()) ? color.trim() : ""
}

export function tile(def: Partial<NodeSpec> | null | undefined): string {
  const custom = validHexColor(def?.color)
  const styleAttr = custom ? ' style="--tint:' + custom + '"' : ""
  return '<span class="tile ' + escapeHtml(def?.style ?? "data") + '"' + styleAttr + '>' + icon(def?.glyph) + '</span>'
}

export function formatDuration(time: number): string {
  return time < 1000 ? Math.round(time) + " ms" : (time / 1000).toFixed(1) + " s"
}

export function formatJsonBlock(value: unknown): string {
  if (value === undefined) return ""
  if (typeof value === "string") return value
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}

export function curve(start: { x: number; y: number }, end: { x: number; y: number }): string {
  const handle = Math.max(31, Math.abs(end.x - start.x) * .44)
  return "M" + start.x + "," + start.y + " C" + (start.x + handle) + "," + start.y
    + " " + (end.x - handle) + "," + end.y + " " + end.x + "," + end.y
}
