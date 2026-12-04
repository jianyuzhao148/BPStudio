"use strict"
const { asRecord, own, pin, action, describe, field } = require("../sdk/node.cjs")

function suggestInputType(name, value) {
  if (typeof value === "boolean") return "Boolean"
  if (typeof value === "number") return "Number"
  if (typeof value === "string") {
    if (/(?:image|mask|photo|img)/i.test(name) || /\.(?:png|jpe?g|webp|bmp|gif)$/i.test(value)) return "Image"
    return "Text"
  }
  return "JSON"
}

function inspectWorkflow(workflow) {
  if (!asRecord(workflow)) throw new Error("Comfy 工作流必须是 JSON 对象")
  if (Array.isArray(workflow.nodes)) {
    const nodes = workflow.nodes.map((node, index) => ({
      id: String(node.id),
      title: String(node.title ?? node.type ?? node.id),
      classType: String(node.type ?? ""),
      x: Number.isFinite(node.pos?.[0]) ? node.pos[0] : index % 4 * 185,
      y: Number.isFinite(node.pos?.[1]) ? node.pos[1] : Math.floor(index / 4) * 98,
      inputs: (Array.isArray(node.widgets_values) ? node.widgets_values : []).map((value, widgetIndex) => ({
        name: "widget_" + widgetIndex,
        value,
        linked: false,
        suggestedType: suggestInputType("widget_" + widgetIndex, value),
      })),
    }))
    const edges = (Array.isArray(workflow.links) ? workflow.links : []).flatMap((link) => {
      const pair = Array.isArray(link) ? [link[1], link[3]] : [link?.origin_id, link?.target_id]
      return pair.every((end) => end !== undefined) ? [{ from: String(pair[0]), to: String(pair[1]) }] : []
    })
    if (!nodes.length) throw new Error("Comfy 工作流没有节点")
    return { format: "editor", bindable: false, nodes, edges }
  }
  const prompt = asRecord(workflow.prompt) ? workflow.prompt : workflow
  const entries = Object.entries(prompt)
  if (!entries.length || !entries.every(([, node]) => typeof node?.class_type === "string" && asRecord(node.inputs))) {
    throw new Error("请选择 ComfyUI 的工作流 JSON 或 API Format JSON")
  }
  const keys = new Set(entries.map(([id]) => id))
  const edges = entries.flatMap(([id, node]) => Object.values(node.inputs).flatMap((value) =>
    Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && keys.has(value[0])
      && Number.isInteger(value[1]) ? [{ from: value[0], to: id }] : []))
  const remaining = new Set(keys)
  const placed = new Set()
  const layout = new Map()
  for (let column = 0; remaining.size; column++) {
    const ready = [...remaining].filter((id) => edges.every((edge) => edge.to !== id || placed.has(edge.from)))
    const batch = ready.length ? ready : [...remaining]
    batch.forEach((id, row) => {
      layout.set(id, [column * 192, row * 85])
      remaining.delete(id)
      placed.add(id)
    })
  }
  const nodes = entries.map(([id, node]) => {
    const [x, y] = layout.get(id)
    const inputs = Object.entries(node.inputs).map(([name, value]) => {
      const linked = Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && keys.has(value[0])
        && Number.isInteger(value[1])
      return { name, value: linked ? null : value, linked, suggestedType: suggestInputType(name, value) }
    })
    return { id, title: String(node._meta?.title ?? node.class_type), classType: node.class_type, x, y, inputs }
  })
  return { format: "api", bindable: true, nodes, edges }
}

function applyWorkflowBindings(workflow, format, bindings, values) {
  const cloned = structuredClone(workflow)
  const uploads = []
  let applied = 0
  if (format !== "api" || !asRecord(bindings)) return { workflow: cloned, uploads, applied }
  const prompt = asRecord(cloned.prompt) ? cloned.prompt : cloned
  for (const [pinId, target] of Object.entries(bindings)) {
    if (!asRecord(target) || typeof target.nodeId !== "string" || typeof target.input !== "string") continue
    if (!own(values, pinId) || values[pinId] === undefined) continue
    const internalNode = prompt[target.nodeId]
    if (!asRecord(internalNode) || !asRecord(internalNode.inputs)) {
      throw new Error("工作流参数映射失效：找不到内部节点 #" + target.nodeId)
    }
    const value = values[pinId]
    if (value?.kind === "image" && typeof value.path === "string") {
      uploads.push({ nodeId: target.nodeId, input: target.input, image: value })
      internalNode.inputs[target.input] = value.path
    } else {
      internalNode.inputs[target.input] = value
    }
    applied++
  }
  return { workflow: cloned, uploads, applied }
}

function matchWorkflowFile(payload, filename) {
  if (!asRecord(payload)) return null
  const prompt = asRecord(payload.prompt) ? payload.prompt : payload
  const nodes = Object.values(prompt)
  const api = nodes.length > 0 && nodes.every((node) => typeof node?.class_type === "string" && asRecord(node.inputs))
  const editor = Array.isArray(payload.links) && Array.isArray(payload.nodes) && payload.nodes.length > 0
    && payload.nodes.every((node) => node?.id != null && typeof node.type === "string")
  if (!api && !editor) return null
  const name = filename.replace(/\.json$/i, "")
  return { name, config: { workflow: payload, workflowName: name } }
}

const plugin = {
  group: "生成工作流",
  nodes: [{
    id: "comfy.workflow", label: "Comfy 工作流", glyph: "agent", style: "data", mode: "action", width: 220, dynamicInputs: true,
    inputs: [pin("in", "执行", "Exec", true)],
    outputs: [
      pin("done", "完成", "Exec"), pin("failed", "失败", "Exec"),
      pin("image", "生成图", "Image"), pin("images", "图片列表", "Image[]"),
      pin("error", "错误信息", "Text"),
    ],
    defaults: { backend: "local", bindings: {}, deleteCloudImages: false },
    summary: { field: "backend", map: { local: "本地 GPU · ComfyUI", cloud: "Comfy Cloud" } },
    fileImport: { matchJson: matchWorkflowFile },
    inspect(config) {
      if (!config?.workflow) return null
      return { title: config.workflowName || "Comfy 工作流", ...inspectWorkflow(config.workflow) }
    },
    fields: [
      field("backend", "执行目标", "Text", "select", { options: [["local", "本地 GPU · ComfyUI"], ["cloud", "Comfy Cloud"]] }),
      field("deleteCloudImages", "下载后删除云端生成图", "Boolean", "select", {
        options: [[false, "关闭"], [true, "开启"]], when: ["backend", "cloud"], canvas: true,
      }),
      field("workflow", "工作流", "Text", "subgraph", { fileTitle: "导入 Comfy 工作流", required: { message: "尚未导入 Comfy 工作流 JSON", allowWire: false } }),
    ],
    steps: describe(["prepare", "submit", "watch", "results"], ["准备工作流", "提交任务", "等待生成", "收集输出"]),
    async run(ctx) {
      const job = await ctx.step("prepare", async () => {
        const workflow = ctx.node.config.workflow
        if (!workflow) throw new Error("请先导入 Comfy 工作流")
        const view = inspectWorkflow(workflow)
        const backendId = ctx.node.config.backend ?? "local"
        const backend = ctx.services.comfy?.get(backendId)
        if (!backend) throw new Error(backendId === "cloud" ? "宿主尚未配置 Comfy Cloud 执行器" : "宿主尚未配置本地 ComfyUI 执行器")
        const values = {}
        for (const port of ctx.node.custom) values[port.id] = await ctx.input(port.id)
        const bindings = asRecord(ctx.node.config.bindings) ? ctx.node.config.bindings : {}
        const patched = applyWorkflowBindings(workflow, view.format, bindings, values)
        return {
          backend,
          deleteCloudImages: backendId === "cloud" && !ctx.document.demo && ctx.node.config.deleteCloudImages === true,
          workflow: patched.workflow,
          rawWorkflow: workflow,
          values,
          bindings,
          uploads: patched.uploads,
          applied: patched.applied,
          format: view.format,
          runId: ctx.runId,
        }
      }, (result) => (result.format === "api" ? "API 工作流" : "编辑器工作流")
        + (result.applied ? " · 已映射 " + result.applied + " 个参数" : ""))
      const handle = await ctx.step("submit", () => job.backend.submit(job, ctx.signal))
      await ctx.step("watch", (report) => job.backend.wait(handle, { signal: ctx.signal, report }))
      const images = await ctx.step("results", async (report) => {
        const list = await job.backend.images(handle, ctx.signal)
        if (!job.deleteCloudImages || !list.length) return list
        if (!job.backend.deleteImages) {
          ctx.log("当前 Comfy Cloud 执行器不支持清理云端生成图", "warn")
          return list
        }
        report("已下载 " + list.length + " 张图片，正在清理云端生成图")
        try {
          const { deleted, absent, warnings } = await job.backend.deleteImages(handle, ctx.signal)
          if (deleted) ctx.log("已删除 " + deleted + " 张云端生成图")
          if (absent) ctx.log(absent + " 张云端生成图已不存在")
          for (const warning of warnings) ctx.log(warning, "warn")
        } catch {
          ctx.signal.throwIfAborted()
          ctx.log("云端生成图清理失败，已下载的图片可以继续使用", "warn")
        }
        return list
      }, (list) => list.length + " 张图片")
      return action(images.length ? { image: images[0], images } : { images })
    },
  }],
}

module.exports = { inspectWorkflow, applyWorkflowBindings, plugin }
