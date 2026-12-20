import { icon, escapeHtml, phaseLabels, formatJsonBlock } from "./icons"
import { copyPlainText } from "./docks"
import { renderBlueprintCallTraceBody } from "./child-runs"
import type { NodeActivation, StudioStore, TraceEntry } from "./types"

const TRACE_KIND_LABELS: Record<string, string> = {
  input: "输入快照",
  turn: "推理轮次",
  reasoning: "思考过程",
  tool: "工具调用",
  message: "阶段输出",
  file: "文件变更",
  output: "最终输出",
  error: "错误",
  info: "追踪",
}

const TRACE_STATUS_LABELS: Record<string, string> = {
  running: "进行中",
  completed: "完成",
  failed: "失败",
}

export interface TraceStepView {
  label?: string
  phase?: string
  detail?: string
}

export function formatLoopLabel(entry: NodeActivation): string {
  const iter = entry.loopPath?.length
    ? " · 循环 [" + entry.loopPath.map((s) => s.index).join("/") + "]"
    : ""
  return "第 " + (entry.visit ?? 1) + " 次" + iter
}

function formatOffset(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return ""
  if (ms < 1000) return "+" + Math.round(ms) + "ms"
  return "+" + (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + "s"
}

function renderDiffHtml(text: unknown): string {
  return String(text ?? "").split(/\r?\n/).map((line) => {
    const escaped = escapeHtml(line)
    if (line.startsWith("@@")) return '<span class="diff-hunk">' + escaped + "</span>"
    if (line.startsWith("+") && !line.startsWith("+++")) return '<span class="diff-add">' + escaped + "</span>"
    if (line.startsWith("-") && !line.startsWith("---")) return '<span class="diff-del">' + escaped + "</span>"
    return escaped
  }).join("\n")
}

export function copyToClipboard(text: unknown, store: StudioStore, label = "内容"): void {
  const value = String(text ?? "")
  if (!value) { store.toast("没有可复制的" + label); return }
  void copyPlainText(value).then((ok) => {
    store.toast(ok ? ("已复制" + label) : "复制失败，请手动选中复制")
  })
}

export function createTraceCardElement(entry: TraceEntry, { compact = false, defaultOpen = false } = {}): HTMLDetailsElement {
  const data = entry?.data
  const isBlueprintCall = data?.blueprintCall === true
  const details = document.createElement("details")
  const effectiveStatus = String(isBlueprintCall ? (data?.phase || entry.status || "") : (entry.status || ""))
  const kind = entry.kind || "info"
  details.className = "trace-item trace-kind-" + kind
    + (effectiveStatus ? " trace-status-" + effectiveStatus : "")
    + (isBlueprintCall ? " trace-blueprint-call" : "")
  details.dataset.traceId = entry.id || String(entry.seq || "")
  if (defaultOpen || (isBlueprintCall && (effectiveStatus === "running" || effectiveStatus === "paused"))) {
    details.open = true
  }

  const kindLabel = isBlueprintCall
    ? (data?.targetKind === "blueprint" ? "外部蓝图" : "子蓝图")
    : (TRACE_KIND_LABELS[kind] || kind || "追踪")
  const statusBadge = effectiveStatus
    ? '<span class="trace-status-pill status-' + escapeHtml(effectiveStatus) + '">' + escapeHtml(TRACE_STATUS_LABELS[effectiveStatus] || phaseLabels[effectiveStatus] || effectiveStatus) + "</span>"
    : ""
  const outsideBadge = kind === "file" && data?.outsideBlueprintDir === true
    ? '<span class="trace-file-outside" title="此文件位于当前蓝图目录外">目录外</span>'
    : ""
  const offset = formatOffset(entry.elapsedMs)
  const summaryText = entry.summary ? '<span class="trace-item-summary">' + escapeHtml(entry.summary) + "</span>" : ""

  const summary = document.createElement("summary")
  summary.className = "trace-item-head"
  summary.innerHTML = '<span class="trace-kind-badge kind-' + escapeHtml(kind) + '">' + escapeHtml(kindLabel) + "</span>"
    + '<strong class="trace-item-title">' + escapeHtml(entry.title || kindLabel) + "</strong>"
    + outsideBadge
    + statusBadge
    + (offset ? '<span class="trace-offset">' + escapeHtml(offset) + "</span>" : "")
    + summaryText

  details.appendChild(summary)

  const body = document.createElement("div")
  body.className = "trace-item-body"
  if (isBlueprintCall) {
    body.innerHTML = renderBlueprintCallTraceBody(entry, { compact })
    details.appendChild(body)
    return details
  }
  const sections: string[] = []

  if (kind === "file" && Array.isArray(data?.changes) && data.changes.length) {
    const changes = data.changes as Array<{ kind?: string; path?: string }>
    sections.push(
      '<div class="trace-file-list">' + changes.map((c) =>
        '<div class="trace-file-row"><span class="trace-file-kind">' + escapeHtml(c.kind || "update") + "</span>"
        + outsideBadge + "<code>" + escapeHtml(c.path || "") + "</code></div>"
      ).join("") + "</div>"
    )
  }

  if (data !== undefined && kind !== "file") {
    const args = data?.arguments
    const cmd = data?.command
    if (cmd) {
      sections.push(
        '<div class="trace-block"><div class="trace-block-head"><span>执行命令</span><button type="button" class="button secondary small" data-trace-copy="cmd">复制</button></div>'
        + '<pre class="trace-pre" data-trace-copy-src="cmd">' + escapeHtml(String(cmd)) + "</pre></div>"
      )
    }
    if (args !== undefined) {
      const argText = formatJsonBlock(args)
      sections.push(
        '<div class="trace-block"><div class="trace-block-head"><span>调用参数</span><button type="button" class="button secondary small" data-trace-copy="args">复制</button></div>'
        + '<pre class="trace-pre" data-trace-copy-src="args">' + escapeHtml(argText) + "</pre></div>"
      )
    }
    if (!cmd && args === undefined && !compact) {
      const rawData = formatJsonBlock(data)
      if (rawData && rawData !== "{}") {
        sections.push(
          '<div class="trace-block"><div class="trace-block-head"><span>结构化数据</span><button type="button" class="button secondary small" data-trace-copy="data">复制</button></div>'
          + '<pre class="trace-pre" data-trace-copy-src="data">' + escapeHtml(rawData) + "</pre></div>"
        )
      }
    }
  }

  if (entry.detail) {
    const isDiff = kind === "file"
    const label = kind === "reasoning" ? "思考内容"
      : kind === "tool" ? "工具输出"
      : isDiff ? "变更 Diff"
      : kind === "error" ? "错误详情"
      : "内容"
    sections.push(
      '<div class="trace-block"><div class="trace-block-head"><span>' + escapeHtml(label) + '</span><button type="button" class="button secondary small" data-trace-copy="detail">复制</button></div>'
      + '<pre class="trace-pre' + (isDiff ? " trace-pre-diff" : "") + '" data-trace-copy-src="detail">' + (isDiff ? renderDiffHtml(entry.detail) : escapeHtml(entry.detail)) + "</pre></div>"
    )
  }

  if (!sections.length) {
    sections.push('<p class="muted trace-empty-detail">' + escapeHtml(entry.summary || "无附加详情") + "</p>")
  }

  body.innerHTML = sections.join("")
  details.appendChild(body)
  return details
}

export function outputsSignature(entry: NodeActivation | null): string {
  if (!entry?.outputs) return ""
  return JSON.stringify([entry.outputs, entry.outputDetails ? Object.keys(entry.outputDetails) : [], entry.outputImages ?? []])
}

export function buildOutputsMarkup(current: NodeActivation | null): string {
  if (!current?.outputs || !Object.keys(current.outputs).length) return ""
  return '<div class="progress-outputs-head"><h4>输出数据</h4>'
    + '<button type="button" class="button secondary small" data-open-trace="outputs">完整查看</button></div>'
    + Object.entries(current.outputs).map(([key, preview]) => {
      const detail = current.outputDetails?.[key]
      const lenHint = detail && detail.totalLength > 48 ? " · " + detail.totalLength + " 字符" : ""
      return '<div class="output-row">'
        + '<span class="output-key">' + escapeHtml(key) + "</span>"
        + '<code title="' + escapeHtml(preview) + '">' + escapeHtml(preview) + "</code>"
        + '<span class="output-row-actions">'
        + '<button type="button" class="icon-mini" data-copy-output="' + escapeHtml(key) + '" title="复制完整输出' + escapeHtml(lenHint) + '">复制</button>'
        + "</span></div>"
    }).join("")
}

export function buildStepElement(step: TraceStepView, index: number): HTMLLIElement {
  const glyphByPhase: Record<string, string> = { completed: "check", failed: "close", stopped: "stop" }
  const phase = step.phase || "idle"
  const li = document.createElement("li")
  li.className = "progress-step phase-" + phase
  if (phase === "running") li.setAttribute("aria-current", "step")
  const stepGlyph = glyphByPhase[phase]
  li.innerHTML = '<span class="step-marker" aria-hidden="true">' + (stepGlyph ? icon(stepGlyph) : index + 1) + "</span>"
    + '<div class="step-content"><div class="step-heading"><strong>' + escapeHtml(step.label || "") + "</strong>"
    + '<span class="step-status">' + escapeHtml(phaseLabels[phase] || phase) + "</span></div>"
    + '<p class="step-detail"' + (step.detail ? "" : " hidden") + ">" + escapeHtml(step.detail || "") + "</p></div>"
  return li
}

export function patchStepElement(li: Element, step: TraceStepView, index: number): void {
  const glyphByPhase: Record<string, string> = { completed: "check", failed: "close", stopped: "stop" }
  const phase = step.phase || "idle"
  li.className = "progress-step phase-" + phase
  if (phase === "running") li.setAttribute("aria-current", "step")
  else li.removeAttribute("aria-current")
  const marker = li.querySelector<HTMLElement>(".step-marker")
  const nextMarker = glyphByPhase[phase] ? icon(glyphByPhase[phase]) : String(index + 1)
  if (marker && marker.dataset.markerKey !== (phase + ":" + index)) {
    marker.dataset.markerKey = phase + ":" + index
    marker.innerHTML = nextMarker
  }
  const statusEl = li.querySelector(".step-status")
  const nextStatus = phaseLabels[phase] || phase
  if (statusEl && statusEl.textContent !== nextStatus) statusEl.textContent = nextStatus
  const detailEl = li.querySelector<HTMLElement>(".step-detail")
  if (detailEl) {
    const nextDetail = step.detail || ""
    detailEl.hidden = !nextDetail
    if (detailEl.textContent !== nextDetail) detailEl.textContent = nextDetail
  }
}
