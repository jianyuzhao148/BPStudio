"use strict"
import { $, icon, escapeHtml, edgeKey } from "./icons.js"

const MAX_ACTIVATIONS = 50
const PULSE_MS = 900

function formatInspectValue(value) {
  if (value === undefined) return ""
  if (typeof value === "string") return value
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}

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

export function createRuntime(store, canvas, callbacks) {
  let pulseTimer

  function schedulePulseRefresh() {
    clearTimeout(pulseTimer)
    const now = Date.now()
    let nextExpiry = Infinity
    for (const flow of store.edgeFlows.values()) {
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
    const entry = { ...event.state, activationId: event.activationId, loopPath: event.loopPath ?? [] }
    let record = tab.nodeRuns.get(event.nodeId)
    if (!record) {
      record = { latest: entry, history: [entry], selectedActivation: null }
      tab.nodeRuns.set(event.nodeId, record)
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

  function recordEdgeEvent(tab, event) {
    const key = edgeKey(event.from, event.to)
    const previous = tab.edgeFlows.get(key)
    tab.edgeFlows.set(key, {
      kind: event.kind,
      count: (previous?.count ?? 0) + 1,
      preview: event.preview ?? previous?.preview,
      activeUntil: Date.now() + PULSE_MS,
      loopPath: event.loopPath ?? [],
    })
  }

  function renderReviewBar() {
    const bar = $("review-bar")
    const pause = store.activePause
    if (!pause || store.activeRun?.tab !== store.activeTab) {
      bar.hidden = true
      bar.innerHTML = ""
      return
    }
    const reasonBadge = pause.reason === "breakpoint" ? "节点断点"
      : pause.reason === "step" ? "单步中断" : "人工核查节点"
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
          editorHtml = '<textarea id="review-override" aria-label="修订核查数据">' + escapeHtml(formatInspectValue(pause.data)) + '</textarea>'
        }
      } else {
        editorHtml = '<pre class="review-pre">' + escapeHtml(formatInspectValue(pause.data)) + '</pre>'
      }
      dataCard = '<div class="review-card"><h4><span>核查数据' + (pause.editable ? "（可直接修订后继续）" : "") + '</span>'
        + (pause.dataType ? store.tag(pause.dataType) : "") + '</h4>' + editorHtml + '</div>'
    } else if (upstreamItems.length) {
      dataCard = '<div class="review-card"><h4><span>即将流入此节点的上游数据</span><span>' + upstreamItems.length + ' 项</span></h4>'
        + upstreamItems.map((item) =>
          '<div><div class="review-kv"><span>' + escapeHtml(item.nodeLabel) + "." + escapeHtml(item.pinId)
          + " → " + escapeHtml(item.toPinLabel) + '</span>' + store.tag(item.type) + '</div>'
          + '<pre class="review-pre">' + escapeHtml(formatInspectValue(item.value)) + '</pre></div>'
        ).join("") + '</div>'
    } else if (recentItems.length) {
      dataCard = '<div class="review-card"><h4><span>最近上游节点产出</span><span>' + recentItems.length + ' 个节点</span></h4>'
        + recentItems.map((item) =>
          Object.entries(item.outputs).map(([pinId, info]) =>
            '<div><div class="review-kv"><span>' + escapeHtml(item.nodeLabel) + "." + escapeHtml(pinId) + '</span></div>'
            + '<pre class="review-pre">' + escapeHtml(formatInspectValue(info.value)) + '</pre></div>'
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
          + escapeHtml(formatInspectValue(v.value)) + '">' + escapeHtml(v.preview) + '</code></div>').join("")
        + '</div>'
      )
    }
    const rightCol = sideSections.length
      ? '<div style="display:grid;gap:8px">' + sideSections.join("") + '</div>'
      : '<div class="review-card"><h4><span>核查提示</span></h4><p class="hint">暂停期间你仍可自由缩放/拖动画布、点击上游节点查看每一步日志与输出，确认无误后再恢复执行。</p></div>'

    bar.innerHTML = '<div class="review-head">'
      + '<div class="review-title-group"><span class="review-badge">' + escapeHtml(reasonBadge) + '</span>'
      + '<strong>' + escapeHtml(pause.title) + '</strong></div>'
      + '<div class="review-actions">'
      + '<button type="button" id="review-resume" class="button approve small" data-review-action="resume">' + icon("play") + '通过并继续</button>'
      + '<button type="button" id="review-step" class="button secondary small" data-review-action="step">' + icon("step") + '单步到下一节点</button>'
      + (pause.reason === "gate"
        ? '<button type="button" id="review-reject" class="button danger small" data-review-action="reject">' + icon("close")
          + (pause.hasRejectBranch ? "驳回（走驳回分支）" : "驳回并终止") + '</button>'
        : "")
      + '<button type="button" id="review-stop" class="button secondary small" data-review-action="stop">' + icon("stop") + '停止运行</button>'
      + '</div></div>'
      + (pause.note ? '<p class="review-note">' + escapeHtml(pause.note) + '</p>' : "")
      + '<div class="review-grid">' + dataCard + rightCol + '</div>'
    bar.hidden = false
  }

  function finishRun(phase, message) {
    if (!store.activeRun) return
    const tab = store.activeRun.tab
    const level = phase === "completed" ? "good" : phase === "failed" ? "error" : "info"
    tab.activePause = null
    if (tab === store.activeTab) store.activePause = null
    store.status(phase === "completed" ? "执行完成" : phase === "failed" ? "执行出错" : "已停止", level === "info" ? "" : level, tab)
    store.log(message, level, tab)
    store.activeRun = null
    renderReviewBar()
    callbacks.updateHeader()
    callbacks.renderTabs()
  }

  $("review-bar").addEventListener("click", (event) => {
    const button = event.target.closest("[data-review-action]")
    if (!button || !store.activeRun || !store.activePause) return
    const mode = button.dataset.reviewAction
    const runId = store.activeRun.id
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
    if (!store.activeRun || event.runId !== store.activeRun.id) return
    const tab = store.activeRun.tab
    if (event.type === "node") {
      const node = tab.graph.nodes.find(({ id }) => id === event.nodeId)
      if (!node) return
      recordNodeEvent(tab, event)
      if (tab === store.activeTab) canvas.refreshNodeProgress(node)
    } else if (event.type === "edge") {
      recordEdgeEvent(tab, event)
      if (tab === store.activeTab) {
        canvas.drawWires()
        schedulePulseRefresh()
      }
    } else if (event.type === "paused") {
      tab.activePause = event
      store.status("等待人工核查", "paused", tab)
      if (tab === store.activeTab) {
        store.activePause = event
        store.selected = event.nodeId
        store.selectedVariable = null
        store.inspectorTab = "progress"
        callbacks.render()
        renderReviewBar()
      } else {
        callbacks.renderTabs()
      }
    } else if (event.type === "resumed") {
      tab.activePause = null
      store.status(tab.graph.demo ? "演示运行中" : "运行中", "active", tab)
      if (tab === store.activeTab) {
        store.activePause = null
        renderReviewBar()
      }
      callbacks.renderTabs()
    } else if (event.type === "log") {
      store.log(event.message, event.level, tab)
    } else if (event.type === "finished") {
      finishRun(event.phase, event.message)
    }
  })

  $("run").onclick = async () => {
    if (store.activeRun) {
      if (store.activeRun.tab === store.activeTab) await store.bridge.stop(store.activeRun.id)
      return
    }
    store.activeRun = { id: crypto.randomUUID(), tab: store.activeTab }
    store.activeTab.activePause = null
    store.activePause = null
    renderReviewBar()
    store.showConsole(true)
    $("log").textContent = ""
    store.status(store.graph.demo ? "演示运行中" : "运行中", "active")
    store.nodeRuns.clear()
    store.edgeFlows.clear()
    if (!store.getNode(store.selected)) store.selected = store.defaultSelectedNode(store.graph)
    store.selectedVariable = null
    store.inspectorTab = "progress"
    callbacks.render()
    try {
      await store.bridge.run(store.activeRun.tab.id, store.graph, store.activeRun.id)
    } catch (error) {
      if (store.activeRun) finishRun("failed", error.message)
    }
  }

  return { finishRun, renderReviewBar }
}
