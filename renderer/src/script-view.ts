import { $, escapeHtml } from "./icons"
import { copyPlainText } from "./docks"
import type { StudioStore } from "./types"

const TOKEN_RE = /(\/\/[^\n]*|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\bbp\.[A-Za-z_$][\w$]*|\b(?:export|default|const|let|var|return|if|else|try|catch|break|true|false|null|undefined|workflow|subgraph)\b|\b\d+(?:\.\d+)?\b)/g

interface LineMapEntry {
  line: number
  scopeId?: string | null
  nodeIds: string[]
}

function highlightLine(line: string): string {
  let html = ""
  let last = 0
  TOKEN_RE.lastIndex = 0
  for (const match of line.matchAll(TOKEN_RE)) {
    const start = match.index ?? 0
    if (start > last) html += escapeHtml(line.slice(last, start))
    const tok = match[0]
    let cls = "bp-tok-kw"
    if (tok.startsWith("//")) cls = "bp-tok-comment"
    else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith("`")) cls = "bp-tok-str"
    else if (tok.startsWith("bp.")) cls = "bp-tok-api"
    else if (/^\d/.test(tok)) cls = "bp-tok-num"
    html += '<span class="' + cls + '">' + escapeHtml(tok) + "</span>"
    last = start + tok.length
  }
  if (last < line.length) html += escapeHtml(line.slice(last))
  return html || "&nbsp;"
}

export interface ScriptViewApi {
  open: () => Promise<void>
  close: () => void
  toggle: () => Promise<void>
  isOpen: () => boolean
  refresh: () => Promise<void>
  syncHighlight: (opts?: { scroll?: boolean }) => number
}

export function createScriptView(
  store: StudioStore,
  callbacks: { onFocusNode?: (scopeId: string, nodeId: string) => void } = {},
): ScriptViewApi {
  const drawer = $("script-drawer")
  const titleEl = $("script-drawer-title")
  const metaEl = $("script-drawer-meta")
  const bodyEl = $("script-drawer-body")
  const includeMetaEl = $<HTMLInputElement>("script-include-meta")
  const copyBtn = $("copy-script-source")
  const closeBtn = $("close-script-drawer")
  const toggleBtn = $("view-script")
  let currentScript = ""
  let currentLineMap: LineMapEntry[] = []
  let lineCount = 0
  let renderSeq = 0

  function isOpen(): boolean {
    return Boolean(drawer && !drawer.hidden)
  }

  function syncToggleButton(): void {
    toggleBtn?.setAttribute("aria-pressed", String(isOpen()))
  }

  function updateMetaSummary(matchedCount: number): void {
    if (!metaEl || !store.doc) return
    const selectedNode = store.selected ? store.getNode(store.selected) : null
    const nodeCount = store.doc.nodes?.length ?? 0
    const sgCount = store.doc.subgraphs?.length ?? 0
    const parts = [
      lineCount + " 行",
      nodeCount + " 节点",
      ...(sgCount ? [sgCount + " 子图"] : []),
      ...(selectedNode && matchedCount > 0 ? ["已定位「" + store.nodeName(selectedNode) + "」"] : []),
    ]
    metaEl.textContent = parts.join(" · ")
  }

  function syncHighlight({ scroll = true } = {}): number {
    if (!bodyEl || !isOpen()) return 0
    const activeScope = store.activeSubgraph?.id ?? null
    const selectedSet = store.selectedNodes?.size
      ? store.selectedNodes
      : new Set(store.selected ? [store.selected] : [])
    const matchedLines = new Set<number>()
    if (selectedSet.size) {
      for (const entry of currentLineMap) {
        if ((entry.scopeId ?? null) !== activeScope) continue
        if (entry.nodeIds.some((id) => selectedSet.has(id))) {
          matchedLines.add(entry.line)
        }
      }
    }
    let firstRow: HTMLElement | null = null
    for (const row of bodyEl.querySelectorAll<HTMLElement>(".script-line")) {
      const lineNum = Number(row.dataset.line)
      const hit = matchedLines.has(lineNum)
      row.classList.toggle("is-selected", hit)
      if (hit && !firstRow) firstRow = row
    }
    updateMetaSummary(matchedLines.size)
    if (scroll && firstRow) {
      firstRow.scrollIntoView({ block: "nearest" })
    }
    return matchedLines.size
  }

  async function renderScript(): Promise<void> {
    if (!drawer || !bodyEl || !store.doc || !isOpen()) return
    const seq = ++renderSeq
    const includeMeta = Boolean(includeMetaEl?.checked)
    const tab = store.activeTab
    const fileLabel = tab?.file ? (tab.file.split(/[\\/]/).pop() ?? "") : ((store.doc.name || "未命名蓝图") + ".bp")
    if (titleEl) titleEl.textContent = fileLabel
    if (metaEl && !currentScript) metaEl.textContent = "正在生成 .bp 源码…"

    let scriptText = ""
    let lineMap: LineMapEntry[] = []
    try {
      const formatted = await store.bridge.formatScript(structuredClone(store.doc), { includeMeta, withMap: true })
      if (formatted && typeof formatted === "object") {
        scriptText = String(formatted.script ?? "")
        lineMap = Array.isArray(formatted.lineMap) ? formatted.lineMap : []
      } else {
        scriptText = String(formatted ?? "")
      }
    } catch (error) {
      if (seq !== renderSeq) return
      currentScript = ""
      currentLineMap = []
      lineCount = 0
      if (metaEl) metaEl.textContent = "无法生成源码：" + (error?.message || String(error))
      bodyEl.innerHTML = '<div class="script-error">' + escapeHtml(error?.message || String(error)) + "</div>"
      return
    }
    if (seq !== renderSeq) return

    currentScript = scriptText
    currentLineMap = lineMap
    const lines = currentScript.replace(/\r?\n$/, "").split(/\r?\n/)
    lineCount = lines.length
    const byLine = new Map<number, LineMapEntry>()
    for (const entry of currentLineMap) {
      if (entry && Number.isInteger(entry.line) && Array.isArray(entry.nodeIds) && entry.nodeIds.length) {
        byLine.set(entry.line, entry)
      }
    }

    const rows = lines.map((line, index) => {
      const lineNum = index + 1
      const mapped = byLine.get(lineNum)
      const isMetaLine = line.trimStart().startsWith("// @bp-meta ")
      const primaryNodeId = mapped?.nodeIds?.[0] ?? ""
      const scopeAttr = mapped ? ' data-scope-id="' + escapeHtml(mapped.scopeId ?? "") + '"' : ""
      const nodeAttr = primaryNodeId ? ' data-node-id="' + escapeHtml(primaryNodeId) + '"' : ""
      const titleAttr = primaryNodeId && mapped ? ' title="点击定位画布节点（' + escapeHtml(mapped.nodeIds.join(", ")) + '）"' : ""
      const cls = "script-line" + (primaryNodeId ? " is-linked" : "") + (isMetaLine ? " is-meta" : "")
      return '<div class="' + cls + '" data-line="' + lineNum + '"' + scopeAttr + nodeAttr + titleAttr + ">"
        + '<span class="script-ln">' + lineNum + "</span>"
        + '<code class="script-code">' + highlightLine(line) + "</code>"
        + "</div>"
    }).join("")

    const prevScrollTop = bodyEl.scrollTop
    bodyEl.innerHTML = '<div class="script-code-view" role="region" aria-label=".bp 源码">' + rows + "</div>"
    const matched = syncHighlight({ scroll: false })
    if (matched > 0) {
      const targetRow = bodyEl.querySelector(".script-line.is-selected")
      targetRow?.scrollIntoView({ block: "center" })
    } else {
      bodyEl.scrollTop = prevScrollTop
    }
  }

  async function open(): Promise<void> {
    if (!drawer || !store.activeTab || !store.doc) return
    drawer.hidden = false
    syncToggleButton()
    await renderScript()
  }

  function close(): void {
    if (!drawer || drawer.hidden) return
    drawer.hidden = true
    syncToggleButton()
  }

  async function toggle(): Promise<void> {
    if (isOpen()) close()
    else await open()
  }

  if (includeMetaEl) {
    includeMetaEl.addEventListener("change", () => { void renderScript() })
  }
  if (copyBtn) {
    copyBtn.addEventListener("click", store.safe(async () => {
      if (!currentScript) {
        store.toast("当前没有可复制的 .bp 源码")
        return
      }
      const ok = await copyPlainText(currentScript)
      if (!ok) throw new Error("复制失败，请手动选中后按 Ctrl+C")
      const count = currentScript.replace(/\r?\n$/, "").split(/\r?\n/).length
      store.toast("已复制 .bp 源码（" + count + " 行）")
    }))
  }
  if (closeBtn) {
    closeBtn.addEventListener("click", close)
  }
  if (bodyEl) {
    bodyEl.addEventListener("click", (event) => {
      if (String(window.getSelection?.() ?? "").length > 0) return
      const row = (event.target as HTMLElement | null)?.closest<HTMLElement>(".script-line[data-node-id]")
      if (!row) return
      const scopeId = row.dataset.scopeId || ""
      const nodeId = row.dataset.nodeId
      if (nodeId) callbacks.onFocusNode?.(scopeId, nodeId)
    })
  }

  syncToggleButton()
  return { open, close, toggle, isOpen, refresh: renderScript, syncHighlight }
}
