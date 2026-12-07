"use strict"
import { $, icon, escapeHtml, formatJsonBlock } from "./icons.js"
import {
  clearTabChildRuns,
  recordChildRunStart,
  recordChildRunEnd,
  recordChildNodeEvent,
  recordChildNodeTraceEvent,
  recordChildEdgeEvent,
} from "./child-runs.js"

const MAX_ACTIVATIONS = 50
const MAX_HISTORY_SNAPSHOTS = 200
const PULSE_MS = 900

function parseOverrideValue(pause, raw) {
  const type = pause.dataType
  if (type === "Text") return raw
  if (type === "Boolean") return raw === "true"
  if (type === "Number") {
    const num = Number(raw)
    if (!Number.isFinite(num) || !String(raw).trim()) throw new Error("核查修订值必须是有效数值")
    return num
  }
  return JSON.parse(raw)
}

function extractImageRefs(pause) {
  const refs = []
  const seen = new Set()
  const collect = (value) => {
    if (!value) return
    if (Array.isArray(value)) { value.forEach(collect); return }
    if (typeof value === "object" && value.kind === "image" && typeof value.path === "string" && !seen.has(value.path)) {
      seen.add(value.path)
      refs.push(value.path)
    }
  }
  collect(pause.data)
  for (const item of pause.snapshot?.upstream ?? []) collect(item.value)
  for (const item of pause.snapshot?.recent ?? []) {
    for (const out of Object.values(item.outputs ?? {})) collect(out.value)
  }
  return refs
}

export function createRuntime(store, canvas, callbacks) {
  let pulseTimer
  let diagTimer

  function refreshDiagnostics() {
    clearTimeout(diagTimer)
    diagTimer = setTimeout(async () => {
      const tab = store.activeTab
      if (!tab) return
      try {
        const issues = await store.bridge.diagnose?.(tab.graph) ?? []
        if (tab !== store.activeTab) return
        const errors = issues.filter((item) => item.severity === "error").length
        const warns = issues.filter((item) => item.severity === "warn").length
        const badge = $("diag-badge")
        if (badge) {
          badge.textContent = String(issues.length)
          badge.className = "diag-badge" + (errors ? " has-error" : warns ? " has-warn" : "")
        }
        const list = $("diagnostics")
        if (list) {
          list.innerHTML = issues.length
            ? issues.map((issue) =>
              '<div class="diag-row" role="button" tabindex="0"'
              + (issue.nodeId ? ' data-focus-node="' + escapeHtml(issue.nodeId) + '"' : "")
              + (issue.subgraphId ? ' data-focus-subgraph="' + escapeHtml(issue.subgraphId) + '"' : "") + '>'
              + '<span class="diag-tag ' + escapeHtml(issue.severity) + '">' + (issue.severity === "error" ? "错误" : "提示") + '</span>'
              + '<span>' + escapeHtml(issue.message) + '</span></div>'
            ).join("")
            : '<p class="empty" style="padding:8px 4px">当前蓝图没有静态编译错误或警告。</p>'
        }
      } catch {}
    }, 220)
  }

  function focusDiagnosticRow(row) {
    const sgId = row.dataset.focusSubgraph || ""
    const nodeId = row.dataset.focusNode || ""
    if (sgId) {
      if (store.scopeKey() !== sgId) callbacks.onNavigateSubgraph?.(sgId)
    } else if (store.subgraphStack.length) {
      callbacks.onExitSubgraph?.(0)
    }
    if (nodeId) canvas.focusNode(nodeId)
  }

  $("diagnostics").addEventListener("click", (event) => {
    if (String(window.getSelection?.() ?? "").length > 0) return
    const row = event.target.closest("[data-focus-node], [data-focus-subgraph]")
    if (row) focusDiagnosticRow(row)
  })
  $("diagnostics").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return
    const row = event.target.closest("[data-focus-node], [data-focus-subgraph]")
    if (!row) return
    event.preventDefault()
    focusDiagnosticRow(row)
  })
  for (const btn of document.querySelectorAll("[data-console-tab]")) {
    btn.addEventListener("click", () => store.showConsole(true, btn.dataset.consoleTab))
  }

  function schedulePulseRefresh() {
    clearTimeout(pulseTimer)
    const now = Date.now()
    let nextExpiry = Infinity
    const activeFlows = store.activeChildRun?.edgeFlows ?? store.edgeFlows
    for (const flow of activeFlows.values()) {
      if (flow.activeUntil > now && flow.activeUntil < nextExpiry) nextExpiry = flow.activeUntil
    }
    if (Number.isFinite(nextExpiry)) {
      pulseTimer = setTimeout(() => {
        canvas.drawWires()
        schedulePulseRefresh()
      }, Math.max(40, nextExpiry - now + 20))
    }
  }

  function recordNodeEvent(tab, event) {
    const scopeId = event.subgraphId ?? ""
    const key = store.nodeRunKey(event.nodeId, scopeId)
    let record = tab.nodeRuns.get(key)
    const existing = record?.history.find((item) => item.activationId === event.activationId)
    const entry = {
      ...event.state,
      activationId: event.activationId,
      loopPath: event.loopPath ?? [],
      subgraphId: scopeId,
      ...(existing?.traceEvents ? { traceEvents: existing.traceEvents } : {}),
      ...(existing?.traceTruncated ? { traceTruncated: existing.traceTruncated } : {}),
    }
    if (event.state.replaySnapshot) {
      const run = store.runsById.get(event.runId)
      entry.replayMode = run.nodeRun?.mode ?? (run.nodeRun ? "single" : null)
      const continuation = entry.replaySnapshot.continuation
      if (continuation) continuation.outputs = continuation.outputs.map((key) => run.outputs.get(key))
      tab.replayHistory.push({ runId: event.runId, entry })
      if (tab.replayHistory.length > MAX_HISTORY_SNAPSHOTS) tab.replayHistory.shift()
    }
    if (!record) {
      record = { latest: entry, history: [entry], selectedActivation: null }
      tab.nodeRuns.set(key, record)
    } else {
      const existingIndex = record.history.findIndex((item) => item.activationId === event.activationId)
      if (existingIndex >= 0) record.history[existingIndex] = entry
      else {
        record.history.push(entry)
        if (record.history.length > MAX_ACTIVATIONS) record.history.shift()
      }
      record.latest = entry
    }
  }

  function recordNodeTraceEvent(tab, event) {
    const scopeId = event.subgraphId ?? ""
    const key = store.nodeRunKey(event.nodeId, scopeId)
    let record = tab.nodeRuns.get(key)
    let target = record?.history.find((item) => item.activationId === event.activationId)
    if (!target) {
      target = {
        phase: "running",
        active: -1,
        complete: 0,
        visit: (record?.history.length ?? 0) + 1,
        steps: [],
        activationId: event.activationId,
        loopPath: event.loopPath ?? [],
        subgraphId: scopeId,
        traceEvents: [],
      }
      if (!record) {
        record = { latest: target, history: [target], selectedActivation: null }
        tab.nodeRuns.set(key, record)
      } else {
        record.history.push(target)
        if (record.history.length > MAX_ACTIVATIONS) record.history.shift()
        record.latest = target
      }
    }
    if (!Array.isArray(target.traceEvents)) target.traceEvents = []
    const existingIdx = event.entry?.id
      ? target.traceEvents.findIndex((item) => item.id === event.entry.id)
      : -1
    if (existingIdx >= 0) {
      target.traceEvents[existingIdx] = { ...target.traceEvents[existingIdx], ...event.entry }
      return
    }
    if (target.traceEvents.length >= 200) {
      target.traceTruncated = (target.traceTruncated ?? 0) + 1
      return
    }
    target.traceEvents.push(event.entry)
  }

  function recordEdgeEvent(tab, event) {
    const scopeId = event.subgraphId ?? ""
    const key = store.edgeFlowKey(event.from, event.to, scopeId)
    const previous = tab.edgeFlows.get(key)
    tab.edgeFlows.set(key, {
      kind: event.kind,
      count: (previous?.count ?? 0) + 1,
      preview: event.preview ?? previous?.preview,
      activeUntil: Date.now() + PULSE_MS,
      loopPath: event.loopPath ?? [],
    })
  }

  function renderRunHistory() {
    const el = $("run-history")
    if (!el) return
    const items = store.runHistory ?? []
    el.innerHTML = items.length
      ? items.map((item) => {
        const time = new Intl.DateTimeFormat("zh-CN", { timeStyle: "medium", hour12: false }).format(new Date(item.startedAt || Date.now()))
        const cls = item.phase === "completed" ? "good" : item.phase === "failed" ? "error" : "warn"
        const label = item.phase === "completed" ? "完成" : item.phase === "failed" ? "失败" : "停止"
        const tab = store.tabs.find((t) => t.id === item.tabId)
        const choices = tab?.replayHistory.filter((r) => r.runId === item.runId) ?? []
        const picker = choices.length ? '<select aria-label="选择节点执行记录">' + choices.map(({ entry }) => {
          const snap = entry.replaySnapshot
          const graph = snap.subgraphId ? tab.graph.subgraphs?.find((sg) => sg.id === snap.subgraphId) : tab.graph
          const node = graph?.nodes.find((n) => n.id === snap.nodeId)
          const label = node?.name || (node && store.specOf(node)?.label) || snap.nodeId
          const loop = entry.loopPath.map((s) => s.index).join("/")
          return '<option data-single="' + Boolean(node && store.canRunNode(node)) + '" data-from="'
            + Boolean(node && snap.continuation) + '" value="' + escapeHtml(entry.activationId) + '">' + escapeHtml(label + " · " + snap.nodeId
            + " · 第 " + entry.visit + " 次" + (loop ? " · 循环 [" + loop + "]" : "")
            + (entry.phase === "failed" ? " · 失败" : "")) + '</option>'
        }).join("") + '</select><button type="button" class="button secondary small" data-replay-run="'
          + escapeHtml(item.runId) + '">仅运行此节点</button><button type="button" class="button secondary small" data-mode="from" data-replay-run="'
          + escapeHtml(item.runId) + '">从此节点运行</button>' : ""
        return '<div class="history-row"><span class="log-time">' + escapeHtml(time) + '</span>'
          + '<span class="diag-tag ' + cls + '">' + label + '</span>'
          + '<strong>' + escapeHtml(item.name || "未命名蓝图") + '</strong>'
          + '<span class="muted">' + escapeHtml(item.message || "") + (item.elapsedMs ? " · " + item.elapsedMs + " ms" : "") + '</span>' + picker + '</div>'
      }).join("")
      : '<p class="empty" style="padding:8px 4px">还没有历史运行记录。</p>'
    for (const select of el.querySelectorAll("select")) updateReplayButtons(select)
  }

  function updateReplayButtons(select) {
    const option = select.selectedOptions[0]
    for (const button of select.parentElement.querySelectorAll("[data-replay-run]")) {
      button.disabled = option?.dataset[button.dataset.mode || "single"] !== "true"
    }
  }

  $("run-history").addEventListener("change", (event) => {
    if (event.target.matches("select")) updateReplayButtons(event.target)
  })

  $("run-history").addEventListener("click", (event) => {
    const button = event.target.closest("[data-replay-run]")
    if (!button) return
    const item = store.runHistory.find((r) => r.runId === button.dataset.replayRun)
    const tab = store.tabs.find((t) => t.id === item?.tabId)
    const activationId = button.parentElement.querySelector("select").value
    const record = tab?.replayHistory.find((r) => r.runId === item.runId && r.entry.activationId === activationId)
    if (!record) return store.toast("该执行记录已失效")
    if (tab !== store.activeTab) callbacks.selectTab(tab)
    const snap = record.entry.replaySnapshot
    if (snap.subgraphId && !store.getSubgraph(snap.subgraphId)) return store.toast("找不到历史执行所在的子蓝图")
    if (snap.subgraphId && store.scopeKey() !== snap.subgraphId) callbacks.onNavigateSubgraph(snap.subgraphId)
    if (!snap.subgraphId && store.scopeKey()) callbacks.onExitSubgraph(0)
    runNode(snap.nodeId, button.dataset.mode, record.entry)
  })

  function renderReviewBar() {
    const bar = $("review-bar")
    const pause = store.activePause
    if (!pause || !store.activeTab || !store.runsByTab.has(store.activeTab.id)) {
      bar.hidden = true
      bar.innerHTML = ""
      return
    }
    const isQuestion = pause.reason === "question"
    const childPrefix = pause.childRunName ? ((pause.childRunKind === "blueprint" ? "外部蓝图" : "子蓝图") + "「" + pause.childRunName + "」 · ") : ""
    const reasonBadge = isQuestion ? "Agent 提问"
      : pause.reason === "breakpoint" ? "节点断点"
      : pause.reason === "step" ? "单步中断" : "人工核查节点"
    if (isQuestion) {
      const questions = Array.isArray(pause.questions) && pause.questions.length
        ? pause.questions
        : [{ id: "q1", question: pause.note || "Agent 需要你的进一步确认", options: [], multiSelect: false, allowCustom: true }]
      const cardsHtml = questions.map((q, index) => {
        const heading = (questions.length > 1 ? (index + 1) + ". " : "") + q.question
        const optsHtml = Array.isArray(q.options) && q.options.length
          ? '<div class="review-option-list">' + q.options.map((opt) =>
            '<button type="button" class="review-option-pill" data-q-option="' + escapeHtml(opt)
            + '" data-q-id="' + escapeHtml(q.id) + '" data-q-multi="' + String(Boolean(q.multiSelect))
            + '" aria-pressed="false">' + escapeHtml(opt) + '</button>'
          ).join("") + '</div>'
          : ""
        const inputHtml = (q.allowCustom !== false || !q.options?.length)
          ? '<textarea class="review-q-input" data-q-input="' + escapeHtml(q.id)
            + '" rows="2" placeholder="' + escapeHtml(q.options?.length ? "可选：输入自定义回答或补充说明…（Ctrl/⌘+Enter 提交）" : "输入你的回答…（Ctrl/⌘+Enter 提交）")
            + '"></textarea>'
          : ""
        return '<div class="review-card review-question-card" data-question-card="' + escapeHtml(q.id) + '">'
          + '<h4><span>' + escapeHtml(heading) + '</span>'
          + (q.multiSelect ? '<span class="muted">可多选</span>' : (q.options?.length ? '<span class="muted">单选</span>' : "")) + '</h4>'
          + (q.context ? '<p class="hint">' + escapeHtml(q.context) + '</p>' : "")
          + optsHtml + inputHtml + '</div>'
      }).join("")
      bar.innerHTML = '<div class="review-head">'
        + '<div class="review-title-group"><span class="review-badge is-question">' + escapeHtml(reasonBadge) + '</span>'
        + '<strong>' + escapeHtml(childPrefix + pause.title) + '</strong></div>'
        + '<div class="review-actions">'
        + '<button type="button" id="review-resume" class="button approve small" data-review-action="resume">' + icon("check") + '提交回复并继续</button>'
        + '<button type="button" id="review-reject" class="button danger small" data-review-action="reject">' + icon("close") + '跳过此问题</button>'
        + '<button type="button" id="review-stop" class="button secondary small" data-review-action="stop">' + icon("stop") + '停止运行</button>'
        + '</div></div>'
        + (pause.note ? '<p class="review-note">' + escapeHtml(pause.note) + '</p>' : "")
        + '<div class="review-question-list">' + cardsHtml + '</div>'
      bar.hidden = false
      const firstInput = bar.querySelector(".review-q-input")
      if (firstInput && !questions[0]?.options?.length) firstInput.focus()
      return
    }
    const upstreamItems = pause.snapshot?.upstream ?? []
    const recentItems = pause.snapshot?.recent ?? []
    const variables = pause.snapshot?.variables ?? []

    let dataCard = ""
    if (pause.data !== undefined) {
      let editorHtml
      if (pause.editable) {
        if (pause.dataType === "Boolean") {
          editorHtml = '<select id="review-override"><option value="true"' + (pause.data ? " selected" : "")
            + '>true</option><option value="false"' + (!pause.data ? " selected" : "") + '>false</option></select>'
        } else if (pause.dataType === "Number") {
          editorHtml = '<input id="review-override" type="number" step="any" value="' + escapeHtml(pause.data) + '">'
        } else {
          editorHtml = '<textarea id="review-override" aria-label="修订核查数据">' + escapeHtml(formatJsonBlock(pause.data)) + '</textarea>'
        }
      } else {
        editorHtml = '<pre class="review-pre">' + escapeHtml(formatJsonBlock(pause.data)) + '</pre>'
      }
      dataCard = '<div class="review-card"><h4><span>核查数据' + (pause.editable ? "（可直接修订后继续）" : "") + '</span>'
        + (pause.dataType ? store.tag(pause.dataType) : "") + '</h4>' + editorHtml + '</div>'
    } else if (upstreamItems.length) {
      dataCard = '<div class="review-card"><h4><span>即将流入此节点的上游数据</span><span>' + upstreamItems.length + ' 项</span></h4>'
        + upstreamItems.map((item) =>
          '<div><div class="review-kv"><span>' + escapeHtml(item.nodeLabel) + "." + escapeHtml(item.pinId)
          + " → " + escapeHtml(item.toPinLabel) + '</span>' + store.tag(item.type) + '</div>'
          + '<pre class="review-pre">' + escapeHtml(formatJsonBlock(item.value)) + '</pre></div>'
        ).join("") + '</div>'
    } else if (recentItems.length) {
      dataCard = '<div class="review-card"><h4><span>最近上游节点产出</span><span>' + recentItems.length + ' 个节点</span></h4>'
        + recentItems.map((item) =>
          Object.entries(item.outputs).map(([pinId, info]) =>
            '<div><div class="review-kv"><span>' + escapeHtml(item.nodeLabel) + "." + escapeHtml(pinId) + '</span></div>'
            + '<pre class="review-pre">' + escapeHtml(formatJsonBlock(info.value)) + '</pre></div>'
          ).join("")
        ).join("") + '</div>'
    } else {
      dataCard = '<div class="review-card"><h4><span>上游数据</span></h4><p class="hint">当前节点前没有待展示的数据输出。</p></div>'
    }

    const sideSections = []
    if (pause.reason === "gate") {
      sideSections.push(
        '<div class="review-card"><h4><span>核查备注（可选）</span></h4>'
        + '<input id="review-comment" placeholder="记录核查意见，将输出到「核查备注」引脚…"></div>'
      )
    }
    if (variables.length) {
      sideSections.push(
        '<div class="review-card"><h4><span>当前蓝图变量</span><span>' + variables.length + ' 个</span></h4>'
        + variables.map((v) => '<div class="review-kv"><span>' + escapeHtml(v.name) + '</span><code title="'
          + escapeHtml(formatJsonBlock(v.value)) + '">' + escapeHtml(v.preview) + '</code></div>').join("")
        + '</div>'
      )
    }
    const rightCol = sideSections.length
      ? '<div style="display:grid;gap:8px">' + sideSections.join("") + '</div>'
      : '<div class="review-card"><h4><span>核查提示</span></h4><p class="hint">暂停期间你仍可自由缩放/拖动画布、点击上游节点查看每一步日志与输出，确认无误后再恢复执行。</p></div>'

    const images = extractImageRefs(pause)
    const mediaHtml = images.length
      ? '<div id="review-media" class="review-media">' + images.map((imgPath) => {
        const name = imgPath.split(/[\\/]/).pop() || imgPath
        return '<div class="review-thumb-card" data-media-path="' + escapeHtml(imgPath) + '"><span title="' + escapeHtml(imgPath) + '">🖼 ' + escapeHtml(name) + '</span></div>'
      }).join("") + '</div>'
      : ""

    bar.innerHTML = '<div class="review-head">'
      + '<div class="review-title-group"><span class="review-badge">' + escapeHtml(reasonBadge) + '</span>'
      + '<strong>' + escapeHtml(childPrefix + pause.title) + '</strong></div>'
      + '<div class="review-actions">'
      + '<button type="button" id="review-resume" class="button approve small" data-review-action="resume">' + icon("play") + '通过并继续</button>'
      + '<button type="button" id="review-step" class="button secondary small" data-review-action="step">' + icon("step") + '单步到下一节点</button>'
      + (pause.reason === "gate"
        ? '<button type="button" id="review-reject" class="button danger small" data-review-action="reject">' + icon("close")
          + "驳回" + '</button>'
        : "")
      + '<button type="button" id="review-stop" class="button secondary small" data-review-action="stop">' + icon("stop") + '停止运行</button>'
      + '</div></div>'
      + (pause.updateError ? '<p class="review-note" role="alert">无法应用画布修改：' + escapeHtml(pause.updateError) + '。请修正后再继续。</p>' : "")
      + (pause.reason === "gate" && !store.runsByTab.get(store.activeTab.id).nodeRun && !pause.callId
        ? '<p class="review-note">可在画布上接入后续节点。继续或驳回时，本次运行将按最新连线执行。</p>' : "")
      + (pause.note ? '<p class="review-note">' + escapeHtml(pause.note) + '</p>' : "")
      + mediaHtml
      + '<div class="review-grid">' + dataCard + rightCol + '</div>'
    bar.hidden = false
    if (images.length && store.bridge.readMediaPreview) {
      const tabId = store.activeTab.id
      const pauseId = pause.pauseId
      for (const imgPath of images) {
        store.bridge.readMediaPreview(tabId, imgPath).then((url) => {
          if (!url || store.activePause?.pauseId !== pauseId) return
          const card = bar.querySelector('[data-media-path="' + CSS.escape(imgPath) + '"]')
          if (card && !card.querySelector("img")) {
            const img = document.createElement("img")
            img.src = url
            img.alt = imgPath.split(/[\\/]/).pop() || "preview"
            card.prepend(img)
          }
        }).catch(() => {})
      }
    }
  }

  function finishRun(runEntry, phase, message) {
    if (!runEntry) return
    const tab = runEntry.tab
    const level = phase === "completed" ? "good" : phase === "failed" ? "error" : "info"
    tab.activePause = null
    if (tab === store.activeTab) store.activePause = null
    store.status(phase === "completed" ? "执行完成" : phase === "failed" ? "执行出错" : "已停止", level === "info" ? "" : level, tab)
    store.log(message, level, tab)
    if (store.runsByTab.get(tab.id) === runEntry) store.runsByTab.delete(tab.id)
    if (store.runsById.get(runEntry.id) === runEntry) store.runsById.delete(runEntry.id)
    const record = {
      runId: runEntry.id,
      tabId: tab.id,
      name: (tab.graph.name || store.tabName(tab)) + (runEntry.nodeRun ? " · " + runEntry.modeLabel + " · " + runEntry.nodeLabel : ""),
      phase,
      message,
      startedAt: runEntry.startedAt,
      elapsedMs: Math.round(performance.now() - runEntry.startedPerf),
    }
    store.persistTabRunCache(tab)
    Promise.resolve(store.bridge.recordRun?.(record)).then((list) => {
      if (Array.isArray(list)) {
        store.runHistory = list
        renderRunHistory()
      }
    }).catch(() => {})
    renderReviewBar()
    callbacks.render()
    callbacks.onDashboardChange?.()
  }

  $("review-bar").addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && event.target.matches?.(".review-q-input")) {
      event.preventDefault()
      $("review-resume")?.click()
    }
  })

  $("review-bar").addEventListener("click", (event) => {
    const optBtn = event.target.closest("[data-q-option]")
    if (optBtn) {
      const multi = optBtn.dataset.qMulti === "true"
      const next = optBtn.getAttribute("aria-pressed") !== "true"
      if (!multi && next) {
        const card = optBtn.closest("[data-question-card]")
        for (const sibling of card?.querySelectorAll("[data-q-option]") ?? []) {
          sibling.setAttribute("aria-pressed", "false")
        }
      }
      optBtn.setAttribute("aria-pressed", String(next))
      return
    }
    const button = event.target.closest("[data-review-action]")
    const currentRun = store.runsByTab.get(store.activeTab.id)
    if (!button || !currentRun || !store.activePause) return
    const mode = button.dataset.reviewAction
    const runId = currentRun.id
    const pause = store.activePause
    if (mode === "stop") {
      store.safe(() => store.bridge.stop(runId))()
      return
    }
    const comment = $("review-comment")?.value?.trim() ?? ""
    const decision = {
      pauseId: pause.pauseId,
      action: mode === "reject" ? "reject" : "resume",
      stepOver: mode === "step",
      comment,
    }
    if (pause.reason === "question" && decision.action === "resume") {
      const bar = $("review-bar")
      const questions = Array.isArray(pause.questions) && pause.questions.length ? pause.questions : [{ id: "q1" }]
      const answers = questions.map((q) => {
        const card = bar.querySelector('[data-question-card="' + CSS.escape(q.id) + '"]')
        const selected = [...(card?.querySelectorAll('[data-q-option][aria-pressed="true"]') ?? [])]
          .map((el) => el.dataset.qOption)
          .filter(Boolean)
        const text = card?.querySelector("[data-q-input]")?.value?.trim() ?? ""
        return { id: q.id, selected, text }
      })
      const hasAny = answers.some((item) => item.selected.length > 0 || item.text.length > 0)
      if (!hasAny) {
        store.toast("请先选择选项或输入你的回答（或点击「跳过此问题」）")
        return
      }
      decision.answers = answers
      decision.answer = answers.map((item) => [item.selected.join("、"), item.text].filter(Boolean).join(" · ")).filter(Boolean).join("\n")
    }
    if (pause.reason === "gate" && !currentRun.nodeRun && !pause.callId) decision.graph = store.doc
    if (decision.action === "resume" && pause.editable) {
      const overrideEl = $("review-override")
      if (overrideEl) {
        try {
          decision.overrideValue = parseOverrideValue(pause, overrideEl.value)
        } catch (error) {
          store.toast(error.message)
          return
        }
      }
    }
    store.safe(() => store.bridge.resume(runId, decision))()
  })

  store.bridge.onEvent((event) => {
    const runEntry = store.runsById.get(event.runId)
    if (!runEntry) return
    const tab = runEntry.tab
    if (event.type === "replay-output") {
      runEntry.outputs.set(event.key, event.record)
    } else if (event.type === "child-run-start") {
      recordChildRunStart(tab, event)
      callbacks.onDashboardChange?.()
    } else if (event.type === "child-run-end") {
      recordChildRunEnd(tab, event)
      if (tab === store.activeTab && store.activeChildRun?.callId === event.callId) {
        canvas.renderBreadcrumb?.()
      }
      callbacks.onDashboardChange?.()
    } else if (event.callId && event.type === "node") {
      const updated = recordChildNodeEvent(tab, event, store)
      if (updated?.node && tab === store.activeTab && store.scopeKey() === "child:" + event.callId) {
        canvas.refreshNodeProgress(updated.node)
        canvas.renderBreadcrumb?.()
      }
      if (updated?.node) callbacks.onNodeUpdate?.(tab, "child:" + event.callId, updated.node, event)
      callbacks.onDashboardChange?.()
    } else if (event.callId && event.type === "node-trace") {
      const updated = recordChildNodeTraceEvent(tab, event)
      if (updated?.node) callbacks.onNodeTrace?.(tab, "child:" + event.callId, updated.node, event)
    } else if (event.callId && event.type === "edge") {
      recordChildEdgeEvent(tab, event)
      if (tab === store.activeTab && store.scopeKey() === "child:" + event.callId) {
        canvas.drawWires()
        schedulePulseRefresh()
      }
    } else if (event.type === "node") {
      const scopeId = event.subgraphId ?? ""
      const scopeGraph = scopeId
        ? (tab.graph.subgraphs ?? []).find((sg) => sg.id === scopeId)
        : tab.graph
      const node = scopeGraph?.nodes?.find(({ id }) => id === event.nodeId)
      if (!node) return
      recordNodeEvent(tab, event)
      if (tab === store.activeTab && scopeId === store.scopeKey()) canvas.refreshNodeProgress(node)
      callbacks.onNodeUpdate?.(tab, scopeId, node, event)
      callbacks.onDashboardChange?.()
    } else if (event.type === "node-trace") {
      const scopeId = event.subgraphId ?? ""
      const scopeGraph = scopeId
        ? (tab.graph.subgraphs ?? []).find((sg) => sg.id === scopeId)
        : tab.graph
      const node = scopeGraph?.nodes?.find(({ id }) => id === event.nodeId)
      if (!node) return
      recordNodeTraceEvent(tab, event)
      callbacks.onNodeTrace?.(tab, scopeId, node, event)
    } else if (event.type === "edge") {
      const scopeId = event.subgraphId ?? ""
      recordEdgeEvent(tab, event)
      if (tab === store.activeTab && scopeId === store.scopeKey()) {
        canvas.drawWires()
        schedulePulseRefresh()
      }
    } else if (event.type === "paused") {
      tab.activePause = event
      if (event.callId) {
        const rec = tab.childRuns?.get(event.callId)
        if (rec) {
          rec.phase = "paused"
          if (event.nodeLabel) rec.activeNodeLabel = event.nodeLabel
        }
      }
      store.status(event.reason === "question" ? "等待回复 Agent 提问" : "等待人工核查", "paused", tab)
      if (tab === store.activeTab) {
        store.activePause = event
        if (event.callId) {
          callbacks.onNavigateChildRun?.(event.callId, event.nodeId)
        } else if (event.subgraphId && store.scopeKey() !== event.subgraphId) {
          callbacks.onNavigateSubgraph?.(event.subgraphId)
        } else if (!event.subgraphId && (store.subgraphStack.length || store.childRunStack.length)) {
          if (store.childRunStack.length) callbacks.onExitChildRun?.(0)
          else callbacks.onExitSubgraph?.(0)
        }
        store.setSelection([event.nodeId])
        store.selectedVariable = null
        store.selectedSubgraph = null
        store.inspectorTab = "progress"
        callbacks.render()
        renderReviewBar()
      } else {
        callbacks.renderTabs()
      }
      callbacks.onDashboardChange?.()
    } else if (event.type === "resumed") {
      tab.activePause = null
      if (event.callId) {
        const rec = tab.childRuns?.get(event.callId)
        if (rec && rec.phase === "paused") rec.phase = "running"
      }
      store.status(tab.graph.demo ? "演示运行中" : "运行中", "active", tab)
      if (tab === store.activeTab) {
        store.activePause = null
        if (store.isChildRunView) canvas.renderBreadcrumb?.()
        renderReviewBar()
      }
      callbacks.renderTabs()
      callbacks.onDashboardChange?.()
    } else if (event.type === "log") {
      store.log(event.message, event.level, tab)
    } else if (event.type === "finished") {
      finishRun(runEntry, event.phase, event.message)
    }
  })

  function runNode(nodeId, mode = "single", entry = store.getNodeActivation(nodeId), extra = null) {
    if (!store.activeTab) return
    if (store.runsByTab.has(store.activeTab.id)) return store.toast("此标签正在运行")
    const node = store.getNode(nodeId)
    if (!node) return store.toast("找不到历史执行对应的节点")
    if (mode === "from" && !entry?.replaySnapshot?.continuation) return store.toast("请选择可向后运行的历史执行")
    if (mode !== "from" && !store.canRunNode(node)) return store.toast("该节点无法单独运行")
    if (entry && !entry.replaySnapshot) return store.toast("这次执行没有可复用的输入记录")
    store.setSelection([nodeId])
    const label = node.name || store.specOf(node).label
    const iteration = entry?.loopPath?.map((step) => step.index).join("/")
    const onlyIndices = Array.isArray(extra?.onlyIndices) && extra.onlyIndices.length ? extra.onlyIndices : null
    const source = onlyIndices
      ? " · 仅重跑失败项 (" + onlyIndices.length + " 项)"
      : (entry ? " · 取自第 " + entry.visit + " 次执行" + (iteration ? " · 循环 [" + iteration + "]" : "") : "")
    return startRun({
      nodeId,
      mode,
      subgraphId: store.scopeKey(),
      snapshot: entry?.replaySnapshot,
      ...(onlyIndices ? { onlyIndices } : {}),
    }, label + source)
  }

  function retryFailedBatch(nodeId) {
    const entry = store.getNodeActivation(nodeId)
    const failedIndices = entry?.batchFailures?.failedIndices
    if (!Array.isArray(failedIndices) || !failedIndices.length) {
      store.toast("当前没有可重跑的失败项")
      return
    }
    return runNode(nodeId, "from", entry, { onlyIndices: failedIndices })
  }

  $("run").onclick = () => startRun()
  if ($("toggle-watch")) {
    $("toggle-watch").onclick = store.safe(async () => {
      const tab = store.activeTab
      if (!tab || !store.bridge.startWatch) return
      const watching = Boolean(tab.watchState?.watching)
      if (watching) {
        tab.watchState = await store.bridge.stopWatch(tab.id)
        store.toast("已停止后台触发监听")
        callbacks.updateHeader()
        callbacks.renderTabs()
        callbacks.render()
        callbacks.onDashboardChange?.()
        return
      }
      const status = await store.bridge.startWatch(tab.id, tab.graph)
      tab.watchState = status
      store.toast("已开启触发监听（" + (status?.triggers?.length ?? 0) + " 个触发器）")
      callbacks.updateHeader()
      callbacks.renderTabs()
      callbacks.render()
      callbacks.onDashboardChange?.()
    })
  }

  async function stopTabRun(tabId) {
    const existing = store.runsByTab.get(tabId)
    if (!existing) return
    await store.bridge.stop(existing.id)
  }

  async function stopTabWatch(tabId) {
    const tab = store.tabs.find((t) => t.id === tabId)
    if (!tab || !store.bridge.stopWatch) return
    tab.watchState = await store.bridge.stopWatch(tab.id)
    store.toast("已停止「" + store.tabName(tab) + "」的后台触发监听")
    callbacks.updateHeader()
    callbacks.renderTabs()
    if (tab === store.activeTab && store.activeView === "editor") callbacks.render()
    callbacks.onDashboardChange?.()
  }

  store.bridge.onTriggerEvent?.((event) => {
    const tab = store.tabs.find((t) => t.id === event.tabId)
    if (!tab) return
    if (event.type === "status") {
      tab.watchState = event.status
      if (tab === store.activeTab) {
        callbacks.updateHeader()
        const selected = store.getNode(store.selected)
        if (selected && store.specOf(selected)?.trigger && store.inspectorTab === "properties") callbacks.render()
      }
      callbacks.renderTabs()
      callbacks.onDashboardChange?.()
      return
    }
    if (event.type === "log") {
      store.log(event.message, event.level || "info", tab)
      return
    }
    if (event.type === "fired") {
      if (store.runsById.has(event.runId)) return
      const runEntry = {
        nodeRun: null,
        modeLabel: "自动触发",
        outputs: new Map(),
        nodeLabel: event.label || "触发器",
        id: event.runId,
        tab,
        startedAt: Date.now(),
        startedPerf: performance.now(),
      }
      store.runsByTab.set(tab.id, runEntry)
      store.runsById.set(runEntry.id, runEntry)
      tab.activePause = null
      tab.nodeRuns.clear()
      tab.edgeFlows.clear()
      clearTabChildRuns(tab)
      if (tab === store.activeTab && store.isChildRunView) callbacks.onExitChildRun?.(0)
      store.log("自动触发 · " + (event.label || "触发器") + (event.summary ? " · " + event.summary : ""), "info", tab)
      store.status("自动触发运行中", "active", tab)
      if (tab === store.activeTab && store.activeView === "editor") {
        store.activePause = null
        renderReviewBar()
        store.showConsole(true, "log")
        callbacks.render()
      } else {
        callbacks.renderTabs()
      }
      callbacks.onDashboardChange?.()
    }
  })

  function runFromTrigger(nodeId) {
    if (!store.activeTab) return
    if (store.runsByTab.has(store.activeTab.id)) return store.toast("此标签正在运行")
    const node = store.getNode(nodeId)
    if (!node || !store.specOf(node)?.trigger) return store.toast("找不到对应的触发器节点")
    const label = node.name || store.specOf(node).label
    return startRun(null, label, { nodeId: node.id, source: "manual" })
  }

  async function startRun(nodeRun = null, nodeLabel = "", trigger = null) {
    if (!store.activeTab || !store.doc) return
    if (store.activeView === "dashboard") callbacks.selectTab(store.activeTab)
    const existing = store.runsByTab.get(store.activeTab.id)
    if (existing) {
      await store.bridge.stop(existing.id)
      return
    }
    const modeLabel = nodeRun?.mode === "from" ? "从此节点运行" : nodeRun ? "仅运行此节点" : trigger ? "手动触发" : "运行"
    const runEntry = { nodeRun, modeLabel, outputs: new Map(), nodeLabel, id: crypto.randomUUID(), tab: store.activeTab, startedAt: Date.now(), startedPerf: performance.now() }
    store.runsByTab.set(store.activeTab.id, runEntry)
    store.runsById.set(runEntry.id, runEntry)
    store.activeTab.activePause = null
    store.activePause = null
    renderReviewBar()
    store.showConsole(true, "log")
    $("log").textContent = ""
    if (nodeRun) store.log(modeLabel + " · " + nodeLabel, "info")
    else if (trigger) store.log("手动测试触发器 · " + nodeLabel, "info")
    store.status(store.doc.demo ? "演示运行中" : "运行中", "active")
    if (nodeRun && nodeRun.mode !== "from") {
      const record = store.nodeRun(nodeRun.nodeId)
      if (record) record.selectedActivation = null
    } else {
      store.nodeRuns.clear()
      clearTabChildRuns(store.activeTab)
      if (store.isChildRunView) callbacks.onExitChildRun?.(0)
    }
    store.edgeFlows.clear()
    if (!store.getNode(store.selected)) store.setSelection([store.defaultSelectedNode(store.graph)])
    store.selectedVariable = null
    store.selectedSubgraph = null
    store.inspectorTab = "progress"
    callbacks.render()
    callbacks.onDashboardChange?.()
    try {
      await store.bridge.run(runEntry.tab.id, store.doc, runEntry.id, nodeRun, store.serializePins(runEntry.tab), trigger)
    } catch (error) {
      if (store.runsById.has(runEntry.id)) finishRun(runEntry, "failed", error.message)
    }
  }

  Promise.resolve(store.bridge.runHistory?.()).then((list) => {
    if (Array.isArray(list)) {
      store.runHistory = list
      renderRunHistory()
    }
  }).catch(() => {})

  return { runNode, runFromTrigger, retryFailedBatch, stopTabRun, stopTabWatch, finishRun, renderReviewBar, refreshDiagnostics, renderRunHistory }
}
