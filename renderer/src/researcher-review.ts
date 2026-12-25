import { escapeHtml as esc, formatJsonBlock } from "./icons"
import { parseOverrideValue } from "./review-bar"
import type { PauseQuestion, PauseRequest, ResumeDecision, StudioStore } from "./types"

// RSI runs outside the canvas. Keep its explicit pauses separate from the
// currently selected run, including when the evolution panel has been closed.
const pending = new Map<string, HTMLDialogElement>()

export function handleResearchEvent(store: StudioStore, event: Record<string, unknown>) {
  const run = String(event.researchRun)
  if (event.type === "research-finished") {
    for (const [key, dialog] of pending) if (key.startsWith(run + "/")) dialog.close()
    return
  }
  const req = event as PauseRequest
  const key = run + "/" + req.pauseId
  if (event.type === "resumed") return pending.get(key)?.close()
  if (event.type !== "paused" || pending.has(key)) return
  const questions: PauseQuestion[] = req.reason !== "question" ? [] : req.questions?.length ? req.questions
    : [{ id: "q1", question: req.note || "研究员需要你的回复", options: [], multiSelect: false, allowCustom: true }]
  const editable = req.editable && req.data !== undefined && !questions.length
  const dialog = document.createElement("dialog")
  dialog.className = "evo evo-question"
  dialog.setAttribute("aria-label", "研究员等待回复")
  dialog.innerHTML = `<form class="evo-setup">
    <h2>研究员 · ${esc(req.title || req.nodeLabel || "人工核查")}</h2>
    ${req.note && req.note !== questions[0]?.question ? `<p>${esc(req.note)}</p>` : ""}
    ${editable ? `<label>核查数据（可修订）<textarea name="override">${esc(formatJsonBlock(req.data))}</textarea></label>`
      : req.data != null ? `<pre>${esc(formatJsonBlock(req.data))}</pre>` : ""}
    ${req.review ? `<pre>${esc(formatJsonBlock(req.review))}</pre>` : ""}
    ${questions.map((q, i) => `<div><p>${esc(q.question)}</p><p>${esc(q.context || "")}</p>
      ${(q.options || []).map(option => `<label><input type="${q.multiSelect ? "checkbox" : "radio"}" name="q${i}" value="${esc(option)}">${esc(option)}</label>`).join("")}
      ${q.allowCustom !== false || !q.options?.length ? `<input name="reply${i}" placeholder="输入回答">` : ""}
    </div>`).join("")}
    ${!questions.length ? '<label>备注<input name="comment"></label>' : ""}
    <p class="evo-danger" role="alert"></p>
    <div class="evo-row"><button class="button secondary" type="button">拒绝</button>
    <button class="button primary" type="submit">${questions.length ? "回复并继续" : "通过并继续"}</button></div></form>`
  const form = dialog.querySelector("form")!
  const error = form.querySelector<HTMLElement>("[role=alert]")!
  async function submit(action: "reject" | "resume") {
    const data = new FormData(form)
    const decision: ResumeDecision = { pauseId: req.pauseId, action, comment: String(data.get("comment") || "") }
    if (action === "resume" && editable) {
      const value = String(data.get("override"))
      try {
        if (req.dataType === "Boolean" && !["true", "false"].includes(value)) throw new Error("请输入 true 或 false")
        if (value !== formatJsonBlock(req.data)) decision.overrideValue = parseOverrideValue(req, value)
      } catch (e) {
        error.textContent = String(e)
        return
      }
    }
    if (action === "resume" && questions.length) {
      const answers = questions.map((q, i) => ({
        id: q.id, selected: data.getAll("q" + i).map(String), text: String(data.get("reply" + i) || "").trim()
      }))
      if (!answers.some(a => a.selected.length || a.text)) {
        error.textContent = "请先选择或输入回答"
        return
      }
      decision.answers = answers
      decision.answer = answers.map(a => [...a.selected, a.text].filter(Boolean).join("、")).join("\n")
    }
    form.inert = true
    try {
      await store.bridge.resume(run, decision)
      dialog.close()
    } catch (e) {
      error.textContent = String(e)
      form.inert = false
    }
  }
  form.onsubmit = e => { e.preventDefault(); void submit("resume") }
  form.querySelector<HTMLButtonElement>('[type="button"]')!.onclick = () => void submit("reject")
  dialog.oncancel = e => { e.preventDefault(); if (!form.inert) void submit("reject") }
  dialog.onclose = () => { pending.delete(key); dialog.remove() }
  pending.set(key, dialog)
  document.body.append(dialog)
  dialog.showModal()
}
