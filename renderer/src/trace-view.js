"use strict"
import { $, icon, escapeHtml, formatDuration, phaseLabels, formatJsonBlock } from "./icons.js"
import { copyPlainText } from "./docks.js"
import { createOutputPreviewHandle } from "./preview-host.js"
import { renderBlueprintCallTraceBody } from "./child-runs.js"

const TRACE_KIND_LABELS = {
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

const TRACE_STATUS_LABELS = {
  running: "进行中",
  completed: "完成",
  failed: "失败",
}

function formatLoopLabel(entry) {
  const iter = entry.loopPath?.length
    ? " · 循环 [" + entry.loopPath.map((s) => s.index).join("/") + "]"
    : ""
  return "第 " + entry.visit + " 次" + iter
}

function formatOffset(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ""
  if (ms < 1000) return "+" + Math.round(ms) + "ms"
  return "+" + (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + "s"
}

function renderDiffHtml(text) {
  return String(text ?? "").split(/\r?\n/).map((line) => {
    const escaped = escapeHtml(line)
    if (line.startsWith("@@")) return '<span class="diff-hunk">' + escaped + "</span>"
    if (line.startsWith("+") && !line.startsWith("+++")) return '<span class="diff-add">' + escaped + "</span>"
    if (line.startsWith("-") && !line.startsWith("---")) return '<span class="diff-del">' + escaped + "</span>"
    return escaped
  }).join("\n")
}

function copyToClipboard(text, store, label = "内容") {
  const value = String(text ?? "")
  if (!value) { store.toast("没有可复制的" + label); return }
  void copyPlainText(value).then((ok) => {
    store.toast(ok ? ("已复制" + label) : "复制失败，请手动选中复制")
  })
}

function createTraceCardElement(entry, { compact = false, defaultOpen = false } = {}) {
  const isBlueprintCall = entry?.data?.blueprintCall === true
  const details = document.createElement("details")
  const effectiveStatus = isBlueprintCall ? (entry.data?.phase || entry.status) : entry.status
  details.className = "trace-item trace-kind-" + (entry.kind || "info")
    + (effectiveStatus ? " trace-status-" + effectiveStatus : "")
    + (isBlueprintCall ? " trace-blueprint-call" : "")
  details.dataset.traceId = entry.id || String(entry.seq || "")
  if (defaultOpen || (isBlueprintCall && (effectiveStatus === "running" || effectiveStatus === "paused"))) {
    details.open = true
  }

  const kindLabel = isBlueprintCall
    ? (entry.data?.targetKind === "blueprint" ? "外部蓝图" : "子蓝图")
    : (TRACE_KIND_LABELS[entry.kind] || entry.kind || "追踪")
  const statusBadge = effectiveStatus
    ? '<span class="trace-status-pill status-' + escapeHtml(effectiveStatus) + '">' + escapeHtml(TRACE_STATUS_LABELS[effectiveStatus] || phaseLabels[effectiveStatus] || effectiveStatus) + "</span>"
    : ""
  const offset = formatOffset(entry.elapsedMs)
  const summaryText = entry.summary ? '<span class="trace-item-summary">' + escapeHtml(entry.summary) + "</span>" : ""

  const summary = document.createElement("summary")
  summary.className = "trace-item-head"
  summary.innerHTML = '<span class="trace-kind-badge kind-' + escapeHtml(entry.kind || "info") + '">' + escapeHtml(kindLabel) + "</span>"
    + '<strong class="trace-item-title">' + escapeHtml(entry.title || kindLabel) + "</strong>"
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
  const sections = []

  if (entry.kind === "file" && Array.isArray(entry.data?.changes) && entry.data.changes.length) {
    sections.push(
      '<div class="trace-file-list">' + entry.data.changes.map((c) =>
        '<div class="trace-file-row"><span class="trace-file-kind">' + escapeHtml(c.kind || "update") + "</span><code>" + escapeHtml(c.path || "") + "</code></div>"
      ).join("") + "</div>"
    )
  }

  if (entry.data !== undefined && entry.kind !== "file") {
    const args = entry.data?.arguments
    const cmd = entry.data?.command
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
      const rawData = formatJsonBlock(entry.data)
      if (rawData && rawData !== "{}") {
        sections.push(
          '<div class="trace-block"><div class="trace-block-head"><span>结构化数据</span><button type="button" class="button secondary small" data-trace-copy="data">复制</button></div>'
          + '<pre class="trace-pre" data-trace-copy-src="data">' + escapeHtml(rawData) + "</pre></div>"
        )
      }
    }
  }

  if (entry.detail) {
    const isDiff = entry.kind === "file"
    const label = entry.kind === "reasoning" ? "思考内容"
      : entry.kind === "tool" ? "工具输出"
      : isDiff ? "变更 Diff"
      : entry.kind === "error" ? "错误详情"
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

function outputsSignature(entry) {
  if (!entry?.outputs) return ""
  return JSON.stringify([entry.outputs, entry.outputDetails ? Object.keys(entry.outputDetails) : [], entry.outputImages ?? []])
}

function buildOutputsMarkup(current) {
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

function buildStepElement(step, index) {
  const glyphByPhase = { completed: "check", failed: "close", stopped: "stop" }
  const li = document.createElement("li")
  li.className = "progress-step phase-" + step.phase
  if (step.phase === "running") li.setAttribute("aria-current", "step")
  const stepGlyph = glyphByPhase[step.phase]
  li.innerHTML = '<span class="step-marker" aria-hidden="true">' + (stepGlyph ? icon(stepGlyph) : index + 1) + "</span>"
    + '<div class="step-content"><div class="step-heading"><strong>' + escapeHtml(step.label) + "</strong>"
    + '<span class="step-status">' + escapeHtml(phaseLabels[step.phase] || step.phase) + "</span></div>"
    + '<p class="step-detail"' + (step.detail ? "" : " hidden") + ">" + escapeHtml(step.detail || "") + "</p></div>"
  return li
}

function patchStepElement(li, step, index) {
  const glyphByPhase = { completed: "check", failed: "close", stopped: "stop" }
  li.className = "progress-step phase-" + step.phase
  if (step.phase === "running") li.setAttribute("aria-current", "step")
  else li.removeAttribute("aria-current")
  const marker = li.querySelector(".step-marker")
  const nextMarker = glyphByPhase[step.phase] ? icon(glyphByPhase[step.phase]) : String(index + 1)
  if (marker && marker.dataset.markerKey !== (step.phase + ":" + index)) {
    marker.dataset.markerKey = step.phase + ":" + index
    marker.innerHTML = nextMarker
  }
  const statusEl = li.querySelector(".step-status")
  const nextStatus = phaseLabels[step.phase] || step.phase
  if (statusEl && statusEl.textContent !== nextStatus) statusEl.textContent = nextStatus
  const detailEl = li.querySelector(".step-detail")
  if (detailEl) {
    const nextDetail = step.detail || ""
    detailEl.hidden = !nextDetail
    if (detailEl.textContent !== nextDetail) detailEl.textContent = nextDetail
  }
}

export function createTraceView(store, callbacks = {}) {
  const dialog = $("trace-dialog")
  let modalOutputPreviewHandle = null
  function disposeModalPreview() {
    if (!modalOutputPreviewHandle) return
    modalOutputPreviewHandle.dispose()
    modalOutputPreviewHandle = null
  }
  const modalState = {
    open: false,
    tabId: null,
    scopeId: "",
    nodeId: null,
    activationId: null,
    activeTab: "timeline",
    renderedCount: 0,
  }

  function hydrateDialogImages(container, tabId) {
    for (const imgEl of container.querySelectorAll("img[data-trace-img]")) {
      const imgPath = imgEl.dataset.traceImg
      if (!imgPath || imgEl.dataset.loaded) continue
      imgEl.dataset.loaded = "1"
      Promise.resolve(store.bridge.readMediaPreview?.(tabId, imgPath))
        .then((url) => {
          if (!imgEl.isConnected) return
          const caption = imgEl.parentElement?.querySelector(".trace-img-status")
          if (url) {
            imgEl.src = url
            imgEl.hidden = false
            if (caption) caption.hidden = true
          } else if (caption) {
            caption.textContent = "演示/不可预览"
          }
        })
        .catch(() => {
          const caption = imgEl.parentElement?.querySelector(".trace-img-status")
          if (caption && imgEl.isConnected) caption.textContent = "图片不可预览"
        })
    }
  }

  function renderPanelShell(panel, node) {
    const def = store.specOf(node)
    const record = store.nodeRun(node.id)
    const current = store.getNodeActivation(node.id)
    const activationKey = current?.activationId || "__idle__"
    panel.dataset.mountedNodeId = node.id
    panel.dataset.mountedActivation = activationKey
    panel.dataset.renderedTraces = "0"
    panel.dataset.outputsSig = ""

    const steps = current?.steps ?? def.steps.map(({ label }) => ({ label, phase: "idle" }))
    const phase = current?.phase ?? "idle"
    const total = def.steps.length
    const complete = current?.complete ?? 0

    panel.innerHTML = ""

    const summary = document.createElement("section")
    summary.className = "progress-summary phase-" + phase
    summary.innerHTML = '<div class="progress-summary-title"><strong>执行进度</strong><span class="progress-state">' + escapeHtml(phaseLabels[phase] || phase) + "</span></div>"
      + (total ? '<div class="progress-rail" role="progressbar" aria-valuemin="0" aria-valuemax="' + total + '" aria-valuenow="' + complete
        + '"><span style="--progress:' + (100 * complete / total) + '%"></span></div>' : "")
      + '<div class="progress-meta"><span data-meta-count>' + escapeHtml(complete + " / " + steps.length + " 步") + "</span>"
      + '<span data-meta-visit' + (current?.visit > 1 ? "" : " hidden") + ">" + (current?.visit > 1 ? "第 " + current.visit + " 次执行" : "") + "</span>"
      + '<span data-meta-elapsed' + (current?.elapsed !== undefined ? "" : " hidden") + ">" + (current?.elapsed !== undefined ? escapeHtml(formatDuration(current.elapsed)) : "") + "</span></div>"
    panel.appendChild(summary)

    const iterWrap = document.createElement("div")
    iterWrap.className = "field progress-iterations"
    iterWrap.hidden = !(record && record.history.length > 1)
    iterWrap.innerHTML = '<label class="label-line" for="progress-iteration"><span>执行轨迹</span><span class="muted" data-iter-count></span></label>'
      + '<span class="select-wrap"><select id="progress-iteration"></select>' + icon("chevron") + "</span>"
    panel.appendChild(iterWrap)

    const actions = document.createElement("div")
    actions.className = "progress-actions"
    const hasTraceOrOutput = Boolean(
      (current?.traceEvents?.length)
      || (current?.outputs && Object.keys(current.outputs).length)
      || current?.outputPreview
      || current?.error
    )
    const isPinned = store.isNodePinned(node.id)
    const canPin = store.canPinNode(node)
    actions.innerHTML = (store.canRunNode(node)
      ? '<button type="button" class="button secondary small" data-run-node title="使用所选执行的连线输入和当前配置运行，文件及服务操作会实际执行">仅运行此节点</button>'
      : "")
      + '<button type="button" class="button secondary small" data-run-from hidden title="使用所选执行的输入和变量，沿命中的执行线运行">从此节点运行</button>'
      + '<button type="button" class="button secondary small retry-failed-btn" data-retry-failed hidden title="仅重跑上次批量执行中失败的那些项，跳过已成功项">仅重跑失败项</button>'
      + (canPin
        ? '<button type="button" class="button secondary small" data-toggle-pin aria-pressed="' + String(isPinned) + '" title="锁定当前节点输出，下次全流程运行时跳过执行并直接复用缓存">'
          + (isPinned ? "解除锁定" : "锁定输出") + "</button>"
        : "")
      + '<button type="button" class="button secondary small" data-open-trace="timeline"' + (hasTraceOrOutput ? "" : " hidden") + '>展开白盒检视</button>'
    panel.appendChild(actions)

    const pinNotice = document.createElement("p")
    pinNotice.className = "pin-notice"
    pinNotice.hidden = !isPinned
    pinNotice.textContent = "已锁定输出缓存：运行时将跳过此节点，直接把缓存结果传入下游。"
    panel.appendChild(pinNotice)

    const errEl = document.createElement("p")
    errEl.className = "hint progress-error"
    errEl.hidden = !current?.error
    errEl.textContent = current?.error || ""
    panel.appendChild(errEl)

    const traceSection = document.createElement("section")
    traceSection.className = "progress-trace-box"
    traceSection.hidden = !(current?.traceEvents?.length)
    traceSection.innerHTML = '<div class="progress-trace-head"><h4>实时工作透视 <span class="muted" data-trace-count></span></h4>'
      + '<button type="button" class="button secondary small" data-open-trace="timeline">宽屏检视</button></div>'
      + '<div class="trace-stream" data-trace-stream></div>'
    panel.appendChild(traceSection)

    const outputsBox = document.createElement("div")
    outputsBox.className = "progress-outputs"
    outputsBox.hidden = !(current?.outputs && Object.keys(current.outputs).length)
    panel.appendChild(outputsBox)

    const ol = document.createElement("ol")
    ol.className = "progress-steps"
    ol.setAttribute("aria-label", "执行步骤")
    steps.forEach((step, idx) => ol.appendChild(buildStepElement(step, idx)))
    panel.appendChild(ol)

    patchPanelInPlace(panel, node)
  }

  function patchPanelInPlace(panel, node) {
    const def = store.specOf(node)
    const record = store.nodeRun(node.id)
    const current = store.getNodeActivation(node.id)
    const steps = current?.steps ?? def.steps.map(({ label }) => ({ label, phase: "idle" }))
    const phase = current?.phase ?? "idle"
    const total = def.steps.length
    const complete = current?.complete ?? 0

    const summary = panel.querySelector(".progress-summary")
    if (summary) {
      summary.className = "progress-summary phase-" + phase
      const st = summary.querySelector(".progress-state")
      const nextSt = phaseLabels[phase] || phase
      if (st && st.textContent !== nextSt) st.textContent = nextSt
      const rail = summary.querySelector(".progress-rail")
      if (rail && total) {
        rail.setAttribute("aria-valuenow", String(complete))
        const bar = rail.querySelector("span")
        if (bar) bar.style.setProperty("--progress", (100 * complete / total) + "%")
      }
      const countEl = summary.querySelector("[data-meta-count]")
      if (countEl) countEl.textContent = complete + " / " + steps.length + " 步"
      const visitEl = summary.querySelector("[data-meta-visit]")
      if (visitEl) {
        visitEl.hidden = !(current?.visit > 1)
        if (current?.visit > 1) visitEl.textContent = "第 " + current.visit + " 次执行"
      }
      const elapsedEl = summary.querySelector("[data-meta-elapsed]")
      if (elapsedEl) {
        elapsedEl.hidden = current?.elapsed === undefined
        if (current?.elapsed !== undefined) elapsedEl.textContent = formatDuration(current.elapsed)
      }
    }

    const iterWrap = panel.querySelector(".progress-iterations")
    if (iterWrap) {
      const showIter = Boolean(record && record.history.length > 1)
      iterWrap.hidden = !showIter
      if (showIter) {
        const countEl = iterWrap.querySelector("[data-iter-count]")
        if (countEl) countEl.textContent = "共 " + record.history.length + " 次"
        const select = iterWrap.querySelector("#progress-iteration")
        if (select) {
          const sig = record.history.map((e) => e.activationId + ":" + e.phase).join("|")
          if (select.dataset.sig !== sig) {
            select.dataset.sig = sig
            select.innerHTML = record.history.map((entry) =>
              '<option value="' + escapeHtml(entry.activationId) + '"' + (entry.activationId === current?.activationId ? " selected" : "") + ">"
              + escapeHtml(formatLoopLabel(entry) + " · " + (phaseLabels[entry.phase] || entry.phase)) + "</option>"
            ).join("")
          } else if (current?.activationId && select.value !== current.activationId) {
            select.value = current.activationId
          }
        }
      }
    }

    const isRunningTab = store.runsByTab.has(store.activeTab.id)
    const runNodeBtn = panel.querySelector("[data-run-node]")
    if (runNodeBtn) runNodeBtn.disabled = isRunningTab || Boolean(current && !current.replaySnapshot)
    const runFromBtn = panel.querySelector("[data-run-from]")
    if (runFromBtn) {
      runFromBtn.hidden = !current?.replaySnapshot?.continuation
      runFromBtn.disabled = isRunningTab
    }
    const retryFailedBtn = panel.querySelector("[data-retry-failed]")
    if (retryFailedBtn) {
      const failedCount = current?.batchFailures?.failedIndices?.length ?? 0
      const canRetryFailed = failedCount > 0 && Boolean(current?.replaySnapshot?.continuation)
      retryFailedBtn.hidden = !canRetryFailed
      retryFailedBtn.disabled = isRunningTab
      if (canRetryFailed) retryFailedBtn.textContent = "仅重跑失败项 (" + failedCount + ")"
    }
    const pinBtn = panel.querySelector("[data-toggle-pin]")
    const isPinned = store.isNodePinned(node.id)
    if (pinBtn) {
      const hasRawOutputs = Boolean(current?.replaySnapshot?.outputValues && Object.keys(current.replaySnapshot.outputValues).length)
      pinBtn.hidden = !isPinned && !hasRawOutputs
      pinBtn.disabled = isRunningTab
      pinBtn.setAttribute("aria-pressed", String(isPinned))
      pinBtn.textContent = isPinned ? "解除锁定" : "锁定输出"
    }
    const pinNotice = panel.querySelector(".pin-notice")
    if (pinNotice) pinNotice.hidden = !isPinned
    const openTraceBtn = panel.querySelector('.progress-actions [data-open-trace]')
    const traceEvents = current?.traceEvents ?? []
    const hasOutputs = Boolean((current?.outputs && Object.keys(current.outputs).length) || current?.outputPreview)
    if (openTraceBtn) {
      openTraceBtn.hidden = !(traceEvents.length || hasOutputs || current?.error)
    }

    const errEl = panel.querySelector(".progress-error")
    if (errEl) {
      errEl.hidden = !current?.error
      if (errEl.textContent !== (current?.error || "")) errEl.textContent = current?.error || ""
    }

    syncTraceStream(panel, traceEvents, current?.traceTruncated ?? 0)

    const outputsBox = panel.querySelector(".progress-outputs")
    if (outputsBox) {
      const sig = outputsSignature(current)
      outputsBox.hidden = !hasOutputs
      if (hasOutputs && panel.dataset.outputsSig !== sig) {
        panel.dataset.outputsSig = sig
        outputsBox.innerHTML = buildOutputsMarkup(current)
      }
    }

    const ol = panel.querySelector(".progress-steps")
    if (ol) {
      const items = ol.children
      if (items.length !== steps.length) {
        ol.innerHTML = ""
        steps.forEach((step, idx) => ol.appendChild(buildStepElement(step, idx)))
      } else {
        steps.forEach((step, idx) => patchStepElement(items[idx], step, idx))
      }
    }
  }

  function upsertTraceCard(container, entry, options) {
    const traceId = entry.id || String(entry.seq || "")
    const existing = traceId ? container.querySelector(':scope > [data-trace-id="' + CSS.escape(traceId) + '"]') : null
    if (existing) {
      const next = createTraceCardElement(entry, { ...options, defaultOpen: existing.open })
      existing.replaceWith(next)
      return false
    }
    container.appendChild(createTraceCardElement(entry, options))
    return true
  }

  function syncTraceStream(panel, traceEvents, truncatedCount, updatedEntry = null) {
    const traceSection = panel.querySelector(".progress-trace-box")
    const stream = panel.querySelector("[data-trace-stream]")
    if (!traceSection || !stream) return
    traceSection.hidden = !traceEvents.length
    if (!traceEvents.length) return
    const countEl = traceSection.querySelector("[data-trace-count]")
    if (countEl) {
      countEl.textContent = "(" + traceEvents.length + (truncatedCount ? " · 已省略 " + truncatedCount + " 条" : "") + ")"
    }
    const already = Number(panel.dataset.renderedTraces || 0)
    if (already > traceEvents.length) {
      stream.innerHTML = ""
      panel.dataset.renderedTraces = "0"
    }
    if (updatedEntry?.id) {
      const existing = stream.querySelector(':scope > [data-trace-id="' + CSS.escape(updatedEntry.id) + '"]')
      if (existing) {
        upsertTraceCard(stream, updatedEntry, { compact: true })
        return
      }
    }
    const startIdx = Number(panel.dataset.renderedTraces || 0)
    if (startIdx >= traceEvents.length) return
    const wasNearBottom = (stream.scrollHeight - stream.scrollTop - stream.clientHeight) < 32
    const frag = document.createDocumentFragment()
    for (let i = startIdx; i < traceEvents.length; i++) {
      frag.appendChild(createTraceCardElement(traceEvents[i], { compact: true }))
    }
    stream.appendChild(frag)
    panel.dataset.renderedTraces = String(traceEvents.length)
    if (wasNearBottom) stream.scrollTop = stream.scrollHeight
  }

  function updateProgressPanel(panel, node) {
    if (!panel || !node) return
    const current = store.getNodeActivation(node.id)
    const activationKey = current?.activationId || "__idle__"
    if (panel.dataset.mountedNodeId !== node.id || panel.dataset.mountedActivation !== activationKey) {
      renderPanelShell(panel, node)
    } else {
      patchPanelInPlace(panel, node)
    }
  }

  function appendTraceToPanel(panel, node, entry) {
    if (!panel || !node) return
    const current = store.getNodeActivation(node.id)
    if (!current || current.activationId !== panel.dataset.mountedActivation) {
      updateProgressPanel(panel, node)
      return
    }
    syncTraceStream(panel, current.traceEvents ?? [], current.traceTruncated ?? 0, entry)
    const openTraceBtn = panel.querySelector('.progress-actions [data-open-trace]')
    if (openTraceBtn) openTraceBtn.hidden = false
  }

  // ---- Wide Whitebox Trace Modal ----
  function resolveModalActivation() {
    const tab = store.tabs.find((t) => t.id === modalState.tabId) ?? store.activeTab
    if (!tab || !modalState.nodeId) return { tab: null, node: null, activation: null }
    if (typeof modalState.scopeId === "string" && modalState.scopeId.startsWith("child:")) {
      const rec = tab.childRuns?.get(modalState.scopeId.slice(6))
      const node = rec?.graphSnapshot?.nodes?.find((n) => n.id === modalState.nodeId) ?? null
      const record = rec?.nodeRuns?.get(modalState.nodeId)
      const activation = (modalState.activationId && record?.history?.find((e) => e.activationId === modalState.activationId))
        || record?.latest || null
      return { tab, node, activation }
    }
    const scopeGraph = modalState.scopeId
      ? (tab.graph.subgraphs ?? []).find((sg) => sg.id === modalState.scopeId)
      : tab.graph
    const node = scopeGraph?.nodes?.find((n) => n.id === modalState.nodeId) ?? null
    const key = store.nodeRunKey(modalState.nodeId, modalState.scopeId)
    const record = tab.nodeRuns.get(key)
    const activation = (modalState.activationId && record?.history?.find((e) => e.activationId === modalState.activationId))
      || record?.latest
      || null
    return { tab, node, activation }
  }

  function renderModalHeader(node, activation) {
    if (!dialog) return
    const titleEl = $("trace-dialog-title")
    const metaEl = $("trace-dialog-meta")
    const label = node ? (node.name || store.specOf(node)?.label || node.id) : (modalState.nodeId || "节点")
    if (titleEl) titleEl.textContent = "白盒工作透视 · " + label
    if (metaEl) {
      const parts = []
      if (node?.typeId) parts.push(node.typeId)
      if (activation?.phase) parts.push(phaseLabels[activation.phase] || activation.phase)
      if (activation?.visit) parts.push(formatLoopLabel(activation))
      if (activation?.elapsed !== undefined) parts.push(formatDuration(activation.elapsed))
      const traceCount = activation?.traceEvents?.length ?? 0
      if (traceCount) parts.push(traceCount + " 条轨迹事件")
      metaEl.textContent = parts.join(" · ")
    }
    for (const btn of dialog.querySelectorAll("[data-trace-tab]")) {
      btn.setAttribute("aria-selected", String(btn.dataset.traceTab === modalState.activeTab))
    }
  }

  function renderModalInputTab(container, tab, activation) {
    disposeModalPreview()
    const inputEvt = (activation?.traceEvents ?? []).find((e) => e.kind === "input")
    if (!inputEvt?.data) {
      container.innerHTML = '<p class="empty" style="padding:18px">本次执行没有记录到输入组装快照。</p>'
      return
    }
    const d = inputEvt.data
    const isAgentShape = Boolean(d && typeof d === "object" && (d.agentName || d.provider || d.prompt !== undefined || d.systemPrompt !== undefined))
    const blocks = []
    const addTextBlock = (id, title, text) => {
      if (text === undefined || text === null || text === "") return
      blocks.push(
        '<section class="trace-section"><div class="trace-block-head"><h4>' + escapeHtml(title) + '</h4>'
        + '<button type="button" class="button secondary small" data-trace-copy="' + escapeHtml(id) + '">复制</button></div>'
        + '<pre class="trace-pre trace-pre-lg" data-trace-copy-src="' + escapeHtml(id) + '">' + escapeHtml(formatJsonBlock(text)) + "</pre></section>"
      )
    }

    if (isAgentShape) {
      const kv = [
        ["Agent", d.agentName],
        ["模型服务", d.provider],
        ["认证方式", d.authMode],
        ["模型", d.model || "默认"],
        ["Skills", Array.isArray(d.skills) && d.skills.length ? d.skills.map((s) => s.name || s.id).join(", ") : "无"],
        ["MCP 服务", Array.isArray(d.mcpServers) && d.mcpServers.length ? d.mcpServers.join(", ") : "无"],
        ...(d.memoryMessages ? [["记忆上下文", d.memoryMessages + " 条历史消息（" + Math.ceil(d.memoryMessages / 2) + " 轮）"]] : []),
        ...(typeof d.emitContext === "boolean" ? [["上下文输出", d.emitContext ? "已连接（输出更新后记忆）" : "未连接（仅内存，不落盘）"]] : []),
      ].filter(([, val]) => val !== undefined && val !== "")
      blocks.push(
        '<div class="trace-kv-grid">' + kv.map(([k, v]) =>
          '<div class="trace-kv-cell"><span>' + escapeHtml(k) + "</span><strong>" + escapeHtml(String(v)) + "</strong></div>"
        ).join("") + "</div>"
      )
      addTextBlock("sys", "System Prompt（系统提示词）", d.systemPrompt)
      addTextBlock("prompt", "Prompt（任务提示词）", d.prompt)
      if (d.context !== undefined) addTextBlock("context", "Context（上下文 JSON）", d.context)
      if (d.extras && Object.keys(d.extras).length) addTextBlock("extras", "附加自定义输入", d.extras)
      if (Array.isArray(d.images) && d.images.length) {
        blocks.push(
          '<section class="trace-section"><div class="trace-block-head"><h4>输入图片（' + d.images.length + ' 张）</h4></div>'
          + '<div class="trace-image-grid">' + d.images.map((p) =>
            '<figure class="trace-image-card"><img hidden data-trace-img="' + escapeHtml(p) + '" alt="' + escapeHtml(p) + '">'
            + '<span class="trace-img-status">读取图片中…</span><figcaption title="' + escapeHtml(p) + '">' + escapeHtml(String(p).split(/[\\/]/).pop() || p) + "</figcaption></figure>"
          ).join("") + "</div></section>"
        )
      }
    } else if (d && typeof d === "object" && !Array.isArray(d)) {
      const scalarKv = []
      const complexBlocks = []
      for (const [k, v] of Object.entries(d)) {
        if (v === undefined || v === null) continue
        if ((typeof v === "string" && v.length <= 80 && !v.includes("\n")) || typeof v === "number" || typeof v === "boolean") {
          scalarKv.push([k, String(v)])
        } else {
          complexBlocks.push([k, v])
        }
      }
      if (scalarKv.length) {
        blocks.push(
          '<div class="trace-kv-grid">' + scalarKv.map(([k, v]) =>
            '<div class="trace-kv-cell"><span>' + escapeHtml(k) + "</span><strong>" + escapeHtml(v) + "</strong></div>"
          ).join("") + "</div>"
        )
      }
      for (const [k, v] of complexBlocks) addTextBlock("in-" + k, k, v)
      if (!blocks.length) addTextBlock("raw", "输入快照", d)
    } else {
      addTextBlock("raw", "输入快照", d)
    }
    container.innerHTML = blocks.join("")
    hydrateDialogImages(container, tab.id)
  }

  function renderModalOutputsTab(container, tab, activation) {
    disposeModalPreview()
    const details = activation?.outputDetails
    const previews = activation?.outputs
    const keys = details ? Object.keys(details) : (previews ? Object.keys(previews) : [])
    const images = activation?.outputImages ?? []
    const hasOutputPreview = Boolean(activation?.outputPreview)
    if (!keys.length && !images.length && !activation?.error && !hasOutputPreview) {
      container.innerHTML = '<p class="empty" style="padding:18px">本次执行尚无输出数据。</p>'
      return
    }
    const blocks = []
    if (activation?.error) {
      blocks.push(
        '<section class="trace-section"><div class="trace-block-head"><h4>运行错误</h4><button type="button" class="button secondary small" data-trace-copy="err">复制</button></div>'
        + '<pre class="trace-pre trace-pre-error" data-trace-copy-src="err">' + escapeHtml(activation.error) + "</pre></section>"
      )
    }
    if (hasOutputPreview) {
      blocks.push('<section class="trace-section"><div class="trace-block-head"><h4>节点自定义预览</h4></div><div data-trace-output-preview></div></section>')
    }
    for (const key of keys) {
      const info = details?.[key]
      const text = info ? info.text : String(previews?.[key] ?? "")
      const meta = info ? ("（" + (info.kind === "json" ? "JSON" : "文本") + " · " + info.totalLength + " 字符" + (info.truncated ? " · 已截断至 16KB" : "") + "）") : ""
      blocks.push(
        '<section class="trace-section"><div class="trace-block-head"><h4>' + escapeHtml(key) + ' <span class="muted">' + escapeHtml(meta) + '</span></h4>'
        + '<button type="button" class="button secondary small" data-trace-copy="out-' + escapeHtml(key) + '">复制</button></div>'
        + '<pre class="trace-pre trace-pre-lg" data-trace-copy-src="out-' + escapeHtml(key) + '">' + escapeHtml(text) + "</pre></section>"
      )
    }
    if (images.length) {
      blocks.push(
        '<section class="trace-section"><div class="trace-block-head"><h4>输出图片（' + images.length + ' 张）</h4></div>'
        + '<div class="trace-image-grid">' + images.map((p) =>
          '<figure class="trace-image-card"><img hidden data-trace-img="' + escapeHtml(p) + '" alt="' + escapeHtml(p) + '">'
          + '<span class="trace-img-status">读取图片中…</span><figcaption title="' + escapeHtml(p) + '">' + escapeHtml(String(p).split(/[\\/]/).pop() || p) + "</figcaption></figure>"
        ).join("") + "</div></section>"
      )
    }
    container.innerHTML = blocks.join("")
    if (hasOutputPreview) {
      const slot = container.querySelector("[data-trace-output-preview]")
      const previewSpec = (activation.outputPreview?.kind === "model-3d" || activation.outputPreview?.kind === "sprite-anim" || activation.outputPreview?.kind === "skeleton-2d")
        ? { ...activation.outputPreview, height: Math.max(460, Number(activation.outputPreview.height) || 460) }
        : activation.outputPreview
      const handle = createOutputPreviewHandle(previewSpec, {
        bridge: store.bridge,
        tabId: tab?.id ?? "",
      })
      if (slot && handle) {
        modalOutputPreviewHandle = handle
        slot.append(handle.root)
      }
    }
    hydrateDialogImages(container, tab.id)
  }

  function renderModalContent(fullReset = false) {
    if (!dialog || !modalState.open) return
    const body = $("trace-dialog-body")
    if (!body) return
    const { tab, node, activation } = resolveModalActivation()
    renderModalHeader(node, activation)

    const expandBtns = dialog.querySelectorAll("[data-trace-expand-all], [data-trace-collapse-all]")
    for (const btn of expandBtns) btn.hidden = modalState.activeTab !== "timeline"

    if (modalState.activeTab === "input") {
      modalState.renderedCount = 0
      renderModalInputTab(body, tab, activation)
      return
    }
    if (modalState.activeTab === "outputs") {
      modalState.renderedCount = 0
      renderModalOutputsTab(body, tab, activation)
      return
    }

    const events = activation?.traceEvents ?? []
    if (!events.length) {
      modalState.renderedCount = 0
      body.innerHTML = '<p class="empty" style="padding:18px">暂无实时工作轨迹事件。运行 AI Agent 节点时，此处会实时流式展示每轮推理与工具调用。</p>'
      return
    }
    let list = body.querySelector(".trace-modal-timeline")
    if (fullReset || !list || modalState.renderedCount > events.length) {
      body.innerHTML = ""
      list = document.createElement("div")
      list.className = "trace-modal-timeline"
      body.appendChild(list)
      modalState.renderedCount = 0
    }
    if (modalState.renderedCount < events.length) {
      const wasNearBottom = (body.scrollHeight - body.scrollTop - body.clientHeight) < 40
      const frag = document.createDocumentFragment()
      for (let i = modalState.renderedCount; i < events.length; i++) {
        const evt = events[i]
        const autoOpen = evt.kind === "tool" || evt.kind === "error" || evt.kind === "file" || evt.kind === "message"
        frag.appendChild(createTraceCardElement(evt, { compact: false, defaultOpen: autoOpen }))
      }
      list.appendChild(frag)
      modalState.renderedCount = events.length
      if (wasNearBottom) body.scrollTop = body.scrollHeight
    }
  }

  function openTraceDialog(node, initialTab = "timeline") {
    if (!dialog || !node) return
    const current = store.getNodeActivation(node.id)
    modalState.open = true
    modalState.tabId = store.activeTab.id
    modalState.scopeId = store.scopeKey()
    modalState.nodeId = node.id
    modalState.activationId = current?.activationId ?? null
    modalState.activeTab = initialTab
    modalState.renderedCount = 0
    renderModalContent(true)
    if (!dialog.open) dialog.showModal()
  }

  function handleNodeTrace(tab, scopeId, nodeId, activationId, entry) {
    if (!modalState.open) return
    if (modalState.tabId !== tab.id || modalState.scopeId !== scopeId || modalState.nodeId !== nodeId) return
    if (modalState.activationId && modalState.activationId !== activationId) return
    if (!modalState.activationId) modalState.activationId = activationId
    if (modalState.activeTab === "timeline") {
      const list = $("trace-dialog-body")?.querySelector(".trace-modal-timeline")
      if (list && entry?.id && list.querySelector(':scope > [data-trace-id="' + CSS.escape(entry.id) + '"]')) {
        upsertTraceCard(list, entry, { compact: false })
        const { node, activation } = resolveModalActivation()
        renderModalHeader(node, activation)
      } else {
        renderModalContent(false)
      }
    } else {
      const { node, activation } = resolveModalActivation()
      renderModalHeader(node, activation)
      if (modalState.activeTab === "input") renderModalContent(true)
    }
  }

  function handleNodeUpdate(tab, scopeId, nodeId, activationId) {
    if (!modalState.open) return
    if (modalState.tabId !== tab.id || modalState.scopeId !== scopeId || modalState.nodeId !== nodeId) return
    if (modalState.activationId && modalState.activationId !== activationId) return
    if (!modalState.activationId) modalState.activationId = activationId
    const { node, activation } = resolveModalActivation()
    renderModalHeader(node, activation)
    if (modalState.activeTab === "outputs") renderModalContent(true)
  }

  function copyOutputPin(node, pinId) {
    const current = store.getNodeActivation(node.id)
    const text = current?.outputDetails?.[pinId]?.text ?? current?.outputs?.[pinId] ?? ""
    copyToClipboard(text, store, "输出「" + pinId + "」")
  }

  function handleCopyClick(target) {
    const drillBtn = target.closest("[data-open-child-run]")
    if (drillBtn) {
      if (dialog?.open) dialog.close()
      callbacks.onOpenChildRun?.(drillBtn.dataset.openChildRun)
      return true
    }
    const srcBtn = target.closest("[data-open-child-source]")
    if (srcBtn) {
      if (dialog?.open) dialog.close()
      callbacks.onOpenChildSource?.(srcBtn.dataset.openChildSource)
      return true
    }
    const copyBtn = target.closest("[data-trace-copy]")
    if (!copyBtn) return false
    const key = copyBtn.dataset.traceCopy
    const host = copyBtn.closest(".trace-block, .trace-section")
    const src = host?.querySelector('[data-trace-copy-src="' + CSS.escape(key) + '"]')
    if (src) copyToClipboard(src.textContent || "", store)
    return true
  }

  if (dialog) {
    dialog.addEventListener("close", () => {
      modalState.open = false
      disposeModalPreview()
    })
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) { dialog.close(); return }
      if (handleCopyClick(event.target)) return
      const tabBtn = event.target.closest("[data-trace-tab]")
      if (tabBtn) {
        modalState.activeTab = tabBtn.dataset.traceTab
        renderModalContent(true)
        return
      }
      if (event.target.closest("[data-trace-expand-all]")) {
        for (const d of dialog.querySelectorAll(".trace-modal-timeline details")) d.open = true
        return
      }
      if (event.target.closest("[data-trace-collapse-all]")) {
        for (const d of dialog.querySelectorAll(".trace-modal-timeline details")) d.open = false
        return
      }
      if (event.target.closest("[data-trace-copy-all]")) {
        const { node, activation } = resolveModalActivation()
        const payload = {
          nodeId: modalState.nodeId,
          typeId: node?.typeId,
          phase: activation?.phase,
          elapsedMs: activation?.elapsed,
          traceEvents: activation?.traceEvents ?? [],
          outputs: activation?.outputDetails ?? activation?.outputs ?? {},
          error: activation?.error ?? null,
        }
        copyToClipboard(JSON.stringify(payload, null, 2), store, "完整轨迹 JSON")
        return
      }
      if (event.target.closest("#close-trace-dialog")) {
        dialog.close()
      }
    })
  }

  return {
    updateProgressPanel,
    appendTraceToPanel,
    openTraceDialog,
    handleNodeTrace,
    handleNodeUpdate,
    copyOutputPin,
    handleCopyClick,
  }
}
