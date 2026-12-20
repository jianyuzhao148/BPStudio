import { $ } from "./icons"
import type { PortSide, StudioStore } from "./types"

export function createCanvasRenamer(
  store: StudioStore,
  deps: { render: () => void; renderComments: () => void },
) {
  function startInlineRename(nodeId: string): void {
    const node = store.getNode(nodeId)
    const span = $("node-" + nodeId)?.querySelector(".node-title-text > span")
    if (!node || !span || store.specOf(node).variableAccess) return
    const input = document.createElement("input")
    input.className = "node-title-input"
    input.value = store.nodeName(node)
    span.replaceWith(input)
    input.focus()
    input.select()
    let finished = false
    const finish = (commit: boolean) => {
      if (finished) return
      finished = true
      const next = input.value.trim()
      if (commit && next !== store.nodeName(node)) {
        store.checkpoint()
        const spec = store.specOf(node)
        if (spec.subgraphRole === "call") {
          const sg = store.getSubgraph(String(node.config?.subgraphId ?? ""))
          if (sg && next) store.renameSubgraph(sg, next)
        } else if (next && next !== spec.label) {
          node.name = next
        } else {
          delete node.name
        }
        store.saveGraph()
      }
      deps.render()
    }
    input.addEventListener("blur", () => finish(true))
    input.addEventListener("keydown", (event) => {
      event.stopPropagation()
      if (event.key === "Enter") finish(true)
      else if (event.key === "Escape") finish(false)
    })
  }

  function startPinRename(nodeId: string, side: PortSide, pinId: string): void {
    const node = store.getNode(nodeId)
    const card = $("node-" + nodeId)
    if (!node || !card) return
    const span = [...card.querySelectorAll<HTMLElement>(".pin-label")].find((el) =>
      el.dataset.pinLabelSide === side && el.dataset.pinLabelPin === pinId)
    if (!span) return
    const port = store.pins(node, side).find((item) => item.id === pinId)
    if (!port) return
    const input = document.createElement("input")
    input.className = "pin-label-input"
    input.maxLength = 40
    input.value = port.label
    input.placeholder = store.defaultPinLabel(node, side, pinId) || port.label
    span.replaceWith(input)
    input.focus()
    input.select()
    let finished = false
    const finish = (commit: boolean) => {
      if (finished) return
      finished = true
      if (commit) {
        const before = store.snapshotDoc()
        if (store.renamePin(node, side, pinId, input.value)) {
          store.checkpoint(before)
          store.saveGraph()
        }
      }
      deps.render()
    }
    input.addEventListener("blur", () => finish(true))
    input.addEventListener("keydown", (event) => {
      event.stopPropagation()
      if (event.key === "Enter") finish(true)
      else if (event.key === "Escape") finish(false)
    })
  }

  function startCommentRename(commentId: string): void {
    const comment = (store.graph?.comments ?? []).find((c) => c.id === commentId)
    const span = $("comment-" + commentId)?.querySelector("[data-comment-title]")
    if (!comment || !span) return
    const input = document.createElement("input")
    input.className = "node-title-input"
    input.value = comment.title || ""
    span.replaceWith(input)
    input.focus()
    input.select()
    let finished = false
    const finish = (commit: boolean) => {
      if (finished) return
      finished = true
      if (commit) {
        store.checkpoint()
        comment.title = input.value.trim() || "分组注释"
        store.saveGraph()
      }
      deps.renderComments()
    }
    input.addEventListener("blur", () => finish(true))
    input.addEventListener("keydown", (event) => {
      event.stopPropagation()
      if (event.key === "Enter") finish(true)
      else if (event.key === "Escape") finish(false)
    })
  }

  return { startInlineRename, startPinRename, startCommentRename }
}
