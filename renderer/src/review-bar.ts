import { $, icon, escapeHtml, formatJsonBlock } from "./icons"
import { getViewingRun } from "./run-instances"
import type { PauseQuestion, PauseRequest, ResumeDecision, StudioStore } from "./types"

export function parseOverrideValue(pause: PauseRequest, raw: string): unknown {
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

function extractImageRefs(pause: PauseRequest): string[] {
  const refs: string[] = []
  const seen = new Set<string>()
  const collect = (value: unknown) => {
    if (!value) return
    if (Array.isArray(value)) { value.forEach(collect); return }
    if (typeof value === "object") {
      const obj = value as { kind?: string; path?: unknown }
      if (obj.kind === "image" && typeof obj.path === "string" && !seen.has(obj.path)) {
        seen.add(obj.path)
        refs.push(obj.path)
      }
    }
  }
  collect(pause.data)
  for (const item of pause.snapshot?.upstream ?? []) collect(item.value)
  for (const item of pause.snapshot?.recent ?? []) {
    for (const out of Object.values(item.outputs ?? {})) collect(out.value)
  }
  return refs
}

export function createReviewBar(store: StudioStore) {
  function renderReviewBar(): void {
    const bar = $("review-bar")!
    const pause = store.activePause
    const viewingRun = getViewingRun(store.activeTab)
    const activeViewing = Boolean(viewingRun && store.runsById.has(viewingRun.id))
    if (!pause || !store.activeTab || !activeViewing) {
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
      const questions: PauseQuestion[] = Array.isArray(pause.questions) && pause.questions.length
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
        + '<strong>' + escapeHtml(childPrefix + (pause.title || "")) + '</strong></div>'
        + '<div class="review-actions">'
        + '<button type="button" id="review-resume" class="button approve small" data-review-action="resume">' + icon("check") + '提交回复并继续</button>'
        + '<button type="button" id="review-reject" class="button danger small" data-review-action="reject">' + icon("close") + '跳过此问题</button>'
        + '<button type="button" id="review-stop" class="button secondary small" data-review-action="stop">' + icon("stop") + '停止运行</button>'
        + '</div></div>'
        + (pause.note ? '<p class="review-note">' + escapeHtml(pause.note) + '</p>' : "")
        + '<div class="review-question-list">' + cardsHtml + '</div>'
      bar.hidden = false
      const firstInput = bar.querySelector<HTMLTextAreaElement>(".review-q-input")
      if (firstInput && !questions[0]?.options?.length) firstInput.focus()
      return
    }
    const upstreamItems = pause.snapshot?.upstream ?? []
    const recentItems = pause.snapshot?.recent ?? []
    const variables = pause.snapshot?.variables ?? []

    let dataCard = ""
    if (pause.data !== undefined) {
      let editorHtml: string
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

    const sideSections: string[] = []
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
      + '<strong>' + escapeHtml(childPrefix + (pause.title || "")) + '</strong></div>'
      + '<div class="review-actions">'
      + '<button type="button" id="review-resume" class="button approve small" data-review-action="resume">' + icon("play") + '通过并继续</button>'
      + '<button type="button" id="review-step" class="button secondary small" data-review-action="step">' + icon("step") + '单步到下一节点</button>'
      + (pause.reason === "gate"
        ? '<button type="button" id="review-reject" class="button danger small" data-review-action="reject">' + icon("close") + '驳回</button>'
        : "")
      + '<button type="button" id="review-stop" class="button secondary small" data-review-action="stop">' + icon("stop") + '停止运行</button>'
      + '</div></div>'
      + (pause.updateError ? '<p class="review-note" role="alert">无法应用画布修改：' + escapeHtml(pause.updateError) + '。请修正后再继续。</p>' : "")
      + (pause.reason === "gate" && !viewingRun?.nodeRun && !pause.callId && store.activeRunsForTab(store.activeTab.id).length <= 1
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

  $("review-bar")!.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement | null
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && target?.matches?.(".review-q-input")) {
      event.preventDefault()
      $("review-resume")?.click()
    }
  })

  $("review-bar")!.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null
    const optBtn = target?.closest<HTMLElement>("[data-q-option]")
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
    const button = target?.closest<HTMLElement>("[data-review-action]")
    const currentRun = getViewingRun(store.activeTab)
    if (!button || !currentRun || !store.runsById.has(currentRun.id) || !store.activePause || !store.activeTab) return
    const mode = button.dataset.reviewAction
    const runId = currentRun.id
    const pause = store.activePause
    if (mode === "stop") {
      store.safe(async () => { await store.bridge.stop(runId) })()
      return
    }
    const comment = ($("review-comment") as HTMLInputElement | null)?.value?.trim() ?? ""
    const decision: ResumeDecision = {
      pauseId: pause.pauseId,
      action: mode === "reject" ? "reject" : "resume",
      stepOver: mode === "step",
      comment,
    }
    if (pause.reason === "question" && decision.action === "resume") {
      const bar = $("review-bar")!
      const questions = Array.isArray(pause.questions) && pause.questions.length ? pause.questions : [{ id: "q1" }]
      const answers = questions.map((q) => {
        const card = bar.querySelector('[data-question-card="' + CSS.escape(q.id) + '"]')
        const selected = [...(card?.querySelectorAll<HTMLElement>('[data-q-option][aria-pressed="true"]') ?? [])]
          .map((el) => el.dataset.qOption ?? "")
          .filter(Boolean)
        const text = card?.querySelector<HTMLTextAreaElement>("[data-q-input]")?.value?.trim() ?? ""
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
    if (pause.reason === "gate" && !currentRun.nodeRun && !pause.callId && store.activeRunsForTab(store.activeTab.id).length <= 1) decision.graph = store.doc
    if (decision.action === "resume" && pause.editable) {
      const overrideEl = $("review-override") as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null
      if (overrideEl) {
        try {
          decision.overrideValue = parseOverrideValue(pause, overrideEl.value)
        } catch (error) {
          store.toast((error as Error).message)
          return
        }
      }
    }
    store.safe(async () => { await store.bridge.resume(runId, decision) })()
  })

  return { renderReviewBar }
}
