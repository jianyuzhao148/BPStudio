import { $ } from "./icons"
import type { StudioStore } from "./types"

const STORAGE_KEY = "bpstudio.dockSizes"

interface DockSizes {
  library?: number
  inspector?: number
  console?: number
  subgraph?: number
}

interface SplitterDragState {
  pointerId: number
  startX: number
  startY: number
  startSize: number
}

interface SplitterOptions {
  key: keyof DockSizes
  cssVar: string
  resetLabel: string
  measure: () => number
  compute: (state: SplitterDragState, event: PointerEvent) => number
}

function readSavedSizes(): DockSizes {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === "object" ? (parsed as DockSizes) : {}
  } catch {
    return {}
  }
}

function writeSavedSizes(sizes: DockSizes): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(sizes))
  } catch {}
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

export async function copyPlainText(text: unknown): Promise<boolean> {
  const value = String(text ?? "")
  if (!value) return false
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value)
      return true
    } catch {}
  }
  const area = document.createElement("textarea")
  area.value = value
  area.setAttribute("readonly", "")
  area.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0"
  document.body.append(area)
  area.select()
  let copied = false
  try { copied = document.execCommand("copy") } catch {}
  area.remove()
  return copied
}

export function extractConsoleText(store: StudioStore): string {
  if (store.consoleTab === "diag") {
    const rows = [...document.querySelectorAll("#diagnostics .diag-row")]
    if (rows.length) {
      return rows.map((row) => [...row.querySelectorAll("span")].map((el) => (el.textContent ?? "").trim()).filter(Boolean).join(" ")).join("\n")
    }
    return $("diagnostics")?.innerText?.trim() ?? ""
  }
  if (store.consoleTab === "history") {
    const rows = [...document.querySelectorAll("#run-history .history-row")]
    if (rows.length) {
      return rows.map((row) => [...row.children].map((el) => (el.textContent ?? "").trim()).filter(Boolean).join(" · ")).join("\n")
    }
    return $("run-history")?.innerText?.trim() ?? ""
  }
  const rows = [...document.querySelectorAll("#log .log-row")]
  if (rows.length) {
    return rows.map((row) => [...row.children].map((el) => (el.textContent ?? "").trim()).filter(Boolean).join(" ")).join("\n")
  }
  return $("log")?.innerText?.trim() ?? ""
}

export function initDocks(store: StudioStore): void {
  const rootStyle = document.documentElement.style
  const saved = readSavedSizes()

  const applyVar = (name: string, px: number | null | undefined) => {
    if (typeof px === "number" && Number.isFinite(px) && px > 0) rootStyle.setProperty(name, px + "px")
    else rootStyle.removeProperty(name)
  }

  applyVar("--library-width", saved.library)
  applyVar("--inspector-width", saved.inspector)
  applyVar("--console-height", saved.console)
  applyVar("--subgraph-sidebar-width", saved.subgraph)

  function bindSplitter(id: string, options: SplitterOptions): void {
    const handle = $(id)
    if (!handle) return
    let dragState: SplitterDragState | null = null

    handle.addEventListener("dblclick", () => {
      delete saved[options.key]
      writeSavedSizes(saved)
      applyVar(options.cssVar, null)
      store.toast(options.resetLabel)
    })

    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return
      event.preventDefault()
      dragState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startSize: options.measure(),
      }
      handle.classList.add("dragging")
      document.body.classList.add("dock-resizing")
      handle.setPointerCapture(event.pointerId)
    })

    handle.addEventListener("pointermove", (event) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return
      const next = options.compute(dragState, event)
      saved[options.key] = next
      applyVar(options.cssVar, next)
    })

    const stopDrag = (event: PointerEvent) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return
      if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId)
      dragState = null
      handle.classList.remove("dragging")
      document.body.classList.remove("dock-resizing")
      writeSavedSizes(saved)
    }
    handle.addEventListener("pointerup", stopDrag)
    handle.addEventListener("pointercancel", stopDrag)
  }

  bindSplitter("resize-library", {
    key: "library",
    cssVar: "--library-width",
    resetLabel: "已恢复节点库默认宽度",
    measure: () => document.querySelector(".library")?.getBoundingClientRect().width || 216,
    compute: (state, event) => {
      const wsWidth = document.querySelector(".workspace")?.getBoundingClientRect().width || window.innerWidth
      const inspectorWidth = document.querySelector(".inspector")?.getBoundingClientRect().width || 293
      const maxWidth = Math.max(200, Math.min(480, wsWidth - inspectorWidth - 260))
      return clamp(state.startSize + (event.clientX - state.startX), 156, maxWidth)
    },
  })

  bindSplitter("resize-inspector", {
    key: "inspector",
    cssVar: "--inspector-width",
    resetLabel: "已恢复属性面板默认宽度",
    measure: () => document.querySelector(".inspector")?.getBoundingClientRect().width || 293,
    compute: (state, event) => {
      const wsWidth = document.querySelector(".workspace")?.getBoundingClientRect().width || window.innerWidth
      const libraryWidth = document.body.classList.contains("library-collapsed")
        ? 0
        : (document.querySelector(".library")?.getBoundingClientRect().width || 216)
      const maxWidth = Math.max(240, Math.min(560, wsWidth - libraryWidth - 260))
      return clamp(state.startSize - (event.clientX - state.startX), 210, maxWidth)
    },
  })

  bindSplitter("resize-console", {
    key: "console",
    cssVar: "--console-height",
    resetLabel: "已恢复输出面板默认高度",
    measure: () => {
      const el = document.querySelector(".console")
      return el?.classList.contains("collapsed") ? 42 : (el?.getBoundingClientRect().height || 158)
    },
    compute: (state, event) => {
      const editorHeight = document.querySelector(".editor")?.getBoundingClientRect().height || window.innerHeight
      const maxHeight = Math.max(120, editorHeight - 150)
      const next = clamp(state.startSize - (event.clientY - state.startY), 84, maxHeight)
      if (!store.consoleOpen && next > 64) store.showConsole(true)
      return next
    },
  })

  bindSplitter("resize-subgraph", {
    key: "subgraph",
    cssVar: "--subgraph-sidebar-width",
    resetLabel: "已恢复子图参数栏默认宽度",
    measure: () => $("subgraph-inspector")?.getBoundingClientRect().width || 290,
    compute: (state, event) => {
      const layoutWidth = document.querySelector(".subgraph-layout")?.getBoundingClientRect().width || 900
      const maxWidth = Math.max(240, Math.min(540, layoutWidth - 280))
      return clamp(state.startSize - (event.clientX - state.startX), 200, maxWidth)
    },
  })
}
