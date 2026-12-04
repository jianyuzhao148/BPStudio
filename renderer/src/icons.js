"use strict"

export const $ = (id) => document.getElementById(id)

export const glyphs = {
  grid: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m0-9h12"/>',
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
  alert: '<path d="M10.3 3.9 1.8 18.2A2 2 0 0 0 3.5 21h17a2 2 0 0 0 1.7-2.8L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4m0 4h.01"/>',
  puzzle: '<path d="M19 11h-1a2 2 0 1 1 0-4h1V5a1 1 0 0 0-1-1h-4v1a2 2 0 1 1-4 0V4H6a1 1 0 0 0-1 1v4h1a2 2 0 1 1 0 4H5v5a1 1 0 0 0 1 1h5v-1a2 2 0 1 1 4 0v1h3a1 1 0 0 0 1-1v-7Z"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
}

export const phaseLabels = {
  idle: "待运行",
  running: "进行中",
  paused: "等待核查",
  completed: "已完成",
  failed: "失败",
  stopped: "已停止",
}

export function icon(name) {
  return '<svg class="i" viewBox="0 0 24 24" aria-hidden="true">' + (glyphs[name] ?? glyphs.grid) + '</svg>'
}

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char])
}

export function tile(def) {
  return '<span class="tile ' + escapeHtml(def.style ?? "data") + '">' + icon(def.glyph) + '</span>'
}

export function formatDuration(time) {
  return time < 1000 ? Math.round(time) + " ms" : (time / 1000).toFixed(1) + " s"
}

export function edgeKey(from, to) {
  return from.nodeId + "\0" + from.pinId + "\0" + to.nodeId + "\0" + to.pinId
}
