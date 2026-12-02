"use strict"
import { $, escapeHtml } from "./icons.js"

function curve(start, end) {
  const handle = Math.max(31, Math.abs(end.x - start.x) * .44)
  return "M" + start.x + "," + start.y + " C" + (start.x + handle) + "," + start.y
    + " " + (end.x - handle) + "," + end.y + " " + end.x + "," + end.y
}

export function createDialogs(store, callbacks) {
  let subState = null
  let subPan = null

  function currentBoundPin(node, internalNodeId, inputName) {
    const bindings = node?.config?.bindings ?? {}
    for (const [pinId, target] of Object.entries(bindings)) {
      if (target?.nodeId === internalNodeId && target?.input === inputName) return pinId
    }
    return null
  }

  function applySubViewBox() {
    if (!subState) return
    const svg = $("subgraph-canvas").querySelector("svg")
    if (!svg) return
    const { x, y, w, h } = subState.box
    svg.setAttribute("viewBox", [x, y, w, h].map((n) => n.toFixed(1)).join(" "))
  }

  function renderSubgraphSidebar() {
    const sidebar = $("subgraph-inspector")
    if (!subState) return
    const { node, view, selectedId } = subState
    const internal = view.nodes.find((item) => item.id === selectedId)
    if (!internal) {
      sidebar.innerHTML = '<p class="empty">点击左侧子图中的节点，查看其内部参数'
        + (view.bindable ? "并一键绑定为外层蓝图的输入引脚。" : "。") + '</p>'
        + (!view.bindable ? '<p class="hint">当前为编辑器格式子图（只读预览）。如需绑定参数并提交执行，请从 ComfyUI 导出 API Format JSON。</p>' : "")
      return
    }
    const inputs = internal.inputs ?? []
    const bindable = view.bindable && Boolean(node) && Boolean(store.registry[node.typeId]?.dynamicInputs)
    sidebar.innerHTML = '<h3>' + escapeHtml(internal.title) + '</h3>'
      + '<p class="type-id">#' + escapeHtml(internal.id) + (internal.classType ? " · " + escapeHtml(internal.classType) : "") + '</p>'
      + '<div style="margin-top:12px">'
      + (inputs.length ? inputs.map((inp) => {
        const boundPinId = bindable ? currentBoundPin(node, internal.id, inp.name) : null
        const preview = inp.linked ? "来自内部连线" : JSON.stringify(inp.value)
        return '<div class="subgraph-param"><div class="subgraph-param-head"><strong>' + escapeHtml(inp.name) + '</strong>'
          + store.tag(inp.suggestedType ?? "Text") + '</div>'
          + '<code title="' + escapeHtml(preview) + '">' + escapeHtml(preview) + '</code>'
          + (bindable && !inp.linked
            ? (boundPinId
              ? '<button type="button" class="button secondary small" data-sub-unbind="' + escapeHtml(boundPinId) + '">已绑定 · 解除引脚</button>'
              : '<button type="button" class="button secondary small" data-sub-bind="' + escapeHtml(inp.name)
                + '" data-sub-type="' + escapeHtml(inp.suggestedType ?? "Text") + '">暴露为输入引脚</button>')
            : "")
          + '</div>'
      }).join("") : '<p class="empty">此内部节点没有可配置参数。</p>')
      + '</div>'
  }

  function renderSubgraphSvg() {
    if (!subState) return
    const { view, selectedId } = subState
    const width = 165
    const height = 46
    const byId = new Map(view.nodes.map((node) => [node.id, node]))
    const edges = view.edges.map(({ from, to }) => {
      const start = byId.get(from)
      const end = byId.get(to)
      if (!start || !end) return ""
      return '<path class="sub-edge" d="' + curve({ x: start.x + width, y: start.y + height / 2 },
        { x: end.x, y: end.y + height / 2 }) + '"/>'
    })
    const cards = view.nodes.map((node) => {
      const chars = Array.from(node.title)
      const title = chars.slice(0, 19).join("") + (chars.length > 19 ? "…" : "")
      const selected = node.id === selectedId
      return '<g class="sub-node-group' + (selected ? " selected" : "") + '" data-sub-node="' + escapeHtml(node.id)
        + '" transform="translate(' + node.x + " " + node.y + ')"><title>' + escapeHtml(node.title) + '</title>'
        + '<rect class="sub-node" width="' + width + '" height="' + height + '" rx="9"/>'
        + '<circle class="sub-node-accent" cx="13" cy="23" r="3"/>'
        + '<text x="25" y="28">' + escapeHtml(title) + '</text></g>'
    })
    const { x, y, w, h } = subState.box
    $("subgraph-canvas").innerHTML = '<svg viewBox="' + [x, y, w, h].join(" ") + '" role="img" aria-label="子图节点与连线">'
      + edges.join("") + cards.join("") + '</svg>'
  }

  function showSubgraph(node, view) {
    if (!view) return
    const width = 165
    const height = 46
    const bounds = view.nodes.reduce((box, item) => ({
      minX: Math.min(box.minX, item.x), minY: Math.min(box.minY, item.y),
      maxX: Math.max(box.maxX, item.x + width), maxY: Math.max(box.maxY, item.y + height),
    }), { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity })
    const initialBox = {
      x: bounds.minX - 36,
      y: bounds.minY - 28,
      w: Math.max(240, bounds.maxX - bounds.minX + 72),
      h: Math.max(160, bounds.maxY - bounds.minY + 56),
    }
    subState = { node, view, initialBox, box: { ...initialBox }, selectedId: view.nodes[0]?.id ?? null }
    $("subgraph-title").textContent = view.title || "子图预览"
    $("subgraph-count").textContent = view.nodes.length + " 个节点 · " + view.edges.length + " 条连线 · "
      + (view.format === "api" ? "API Format（支持参数绑定）" : "编辑器格式（只读）")
    renderSubgraphSvg()
    renderSubgraphSidebar()
    $("subgraph-dialog").showModal()
  }

  const subCanvas = $("subgraph-canvas")
  subCanvas.addEventListener("pointerdown", (event) => {
    if (!subState || event.button !== 0) return
    const card = event.target.closest("[data-sub-node]")
    if (card) {
      subState.selectedId = card.dataset.subNode
      renderSubgraphSvg()
      renderSubgraphSidebar()
      return
    }
    subPan = { x: event.clientX, y: event.clientY, box: { ...subState.box }, pointer: event.pointerId }
    subCanvas.classList.add("panning")
    subCanvas.setPointerCapture(event.pointerId)
  })
  subCanvas.addEventListener("pointermove", (event) => {
    if (!subPan || !subState) return
    const rect = subCanvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const dx = (event.clientX - subPan.x) * (subPan.box.w / rect.width)
    const dy = (event.clientY - subPan.y) * (subPan.box.h / rect.height)
    subState.box.x = subPan.box.x - dx
    subState.box.y = subPan.box.y - dy
    applySubViewBox()
  })
  const stopSubPan = () => { subPan = null; subCanvas.classList.remove("panning") }
  subCanvas.addEventListener("pointerup", stopSubPan)
  subCanvas.addEventListener("pointercancel", stopSubPan)
  subCanvas.addEventListener("wheel", (event) => {
    if (!subState) return
    event.preventDefault()
    const factor = Math.exp(event.deltaY * .0014)
    const rect = subCanvas.getBoundingClientRect()
    const rx = (event.clientX - rect.left) / Math.max(1, rect.width)
    const ry = (event.clientY - rect.top) / Math.max(1, rect.height)
    const nextW = Math.min(subState.initialBox.w * 4, Math.max(160, subState.box.w * factor))
    const nextH = nextW * (subState.box.h / subState.box.w)
    subState.box.x += (subState.box.w - nextW) * rx
    subState.box.y += (subState.box.h - nextH) * ry
    subState.box.w = nextW
    subState.box.h = nextH
    applySubViewBox()
  }, { passive: false })

  $("subgraph-reset").onclick = () => {
    if (!subState) return
    subState.box = { ...subState.initialBox }
    applySubViewBox()
  }
  $("close-subgraph").onclick = () => $("subgraph-dialog").close()

  $("subgraph-inspector").addEventListener("click", (event) => {
    if (!subState?.node) return
    const bindBtn = event.target.closest("[data-sub-bind]")
    const unbindBtn = event.target.closest("[data-sub-unbind]")
    const node = store.getNode(subState.node.id)
    if (!node) return
    if (bindBtn) {
      const internal = subState.view.nodes.find((item) => item.id === subState.selectedId)
      if (!internal) return
      const inputName = bindBtn.dataset.subBind
      const pinType = bindBtn.dataset.subType || "Text"
      const pinId = "bind-" + crypto.randomUUID().slice(0, 8)
      store.checkpoint()
      node.custom.push(store.pin(pinId, internal.title + "." + inputName, pinType, false))
      node.config.bindings = { ...(node.config.bindings ?? {}), [pinId]: { nodeId: internal.id, input: inputName } }
      store.saveGraph()
      callbacks.render()
      renderSubgraphSidebar()
      store.toast("已将 #" + internal.id + "." + inputName + " 绑定为输入引脚")
    } else if (unbindBtn) {
      const pinId = unbindBtn.dataset.subUnbind
      store.checkpoint()
      node.custom = node.custom.filter((port) => port.id !== pinId)
      store.graph.edges = store.graph.edges.filter(({ to }) => to.nodeId !== node.id || to.pinId !== pinId)
      if (node.config.bindings) {
        const next = { ...node.config.bindings }
        delete next[pinId]
        node.config.bindings = next
      }
      delete node.config[pinId]
      store.saveGraph()
      callbacks.render()
      renderSubgraphSidebar()
      store.toast("已解除子图参数绑定")
    }
  })

  function setKeyBadge(element, hasStored, hasEnv) {
    element.className = "key-badge" + (hasStored || hasEnv ? " ok" : "")
    element.textContent = hasStored ? "已保存密钥" : hasEnv ? "使用环境变量" : "未配置"
  }

  async function openSettingsDialog() {
    const current = await store.bridge.settings()
    const isWeb = store.bridge.platform === "web"
    $("settings-platform-hint").textContent = isWeb
      ? "Web 版设置保存在当前浏览器，直连外部服务需要目标端允许 CORS 或通过本地代理。"
      : "桌面版 API Key 通过系统密钥链加密保存，工作进程在本地发起请求。"
    $("set-codex-endpoint").value = current.codex.endpoint ?? ""
    $("set-codex-model").value = current.codex.model ?? ""
    $("set-codex-key").value = ""
    $("clear-codex-key").checked = false
    setKeyBadge($("codex-key-status"), current.codex.hasApiKey, current.codex.hasEnvApiKey)
    $("set-comfy-local").value = current.comfy.localUrl ?? ""
    $("set-comfy-cloud").value = current.comfy.cloudUrl ?? ""
    $("set-comfy-key").value = ""
    $("clear-comfy-key").checked = false
    setKeyBadge($("comfy-key-status"), current.comfy.hasCloudApiKey, current.comfy.hasEnvCloudApiKey)
    $("settings-dialog").showModal()
  }

  $("close-settings").onclick = () => $("settings-dialog").close()
  $("settings-form").addEventListener("submit", store.safe(async (event) => {
    event.preventDefault()
    const codexKeyInput = $("set-codex-key").value.trim()
    const comfyKeyInput = $("set-comfy-key").value.trim()
    const patch = {
      codex: {
        endpoint: $("set-codex-endpoint").value.trim(),
        model: $("set-codex-model").value.trim(),
        ...($("clear-codex-key").checked ? { apiKey: "" } : codexKeyInput ? { apiKey: codexKeyInput } : {}),
      },
      comfy: {
        localUrl: $("set-comfy-local").value.trim(),
        cloudUrl: $("set-comfy-cloud").value.trim(),
        ...($("clear-comfy-key").checked ? { cloudApiKey: "" } : comfyKeyInput ? { cloudApiKey: comfyKeyInput } : {}),
      },
    }
    await store.bridge.saveSettings(patch)
    $("settings-dialog").close()
    store.toast("服务设置已保存")
  }))

  async function askCloseDialog({ heading, message, discardLabel, saveLabel }) {
    const dialog = $("close-tab-dialog")
    if (dialog.open) return "cancel"
    $("close-tab-heading").textContent = heading
    $("close-tab-message").textContent = message
    $("close-tab-discard").textContent = discardLabel
    $("close-tab-save").textContent = saveLabel
    return new Promise((resolve) => {
      dialog.returnValue = "cancel"
      dialog.addEventListener("close", () => resolve(dialog.returnValue), { once: true })
      dialog.showModal()
    })
  }

  function confirmUnsavedTab(name) {
    return askCloseDialog({
      heading: "保存修改？",
      message: "「" + name + "」有未保存的修改。",
      discardLabel: "关闭草稿",
      saveLabel: "保存并关闭",
    })
  }

  function confirmWindowClose(dirtyCount) {
    return askCloseDialog({
      heading: "退出蓝图工坊？",
      message: "当前有 " + dirtyCount + " 个标签存在未保存修改。",
      discardLabel: "不保存退出",
      saveLabel: "逐个保存并退出",
    })
  }

  return { showSubgraph, openSettingsDialog, confirmUnsavedTab, confirmWindowClose }
}
