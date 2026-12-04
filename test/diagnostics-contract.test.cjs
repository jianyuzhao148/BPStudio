"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const { createRegistry } = require("../host/bootstrap.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { pin, field, action, describe } = require("../sdk/node.cjs")
const { validatePluginDefinition } = require("../sdk/plugin.cjs")

const node = (id, typeId, config = {}) => ({ id, typeId, version: 1, x: 0, y: 0, config, custom: [] })
const edge = (from, fromPin, to, toPin) => ({ from: { nodeId: from, pinId: fromPin }, to: { nodeId: to, pinId: toPin } })

test("field required and plugin diagnose(ctx) contract work for builtin and external plugins with fault isolation", () => {
  const customPlugin = {
    group: "外部诊断测试",
    meta: { id: "diag-demo", name: "诊断演示插件", version: "1.0.0", source: "external", namespace: "diagdemo" },
    nodes: [
      {
        id: "diagdemo.rule",
        label: "校验演示节点",
        mode: "action",
        inputs: [pin("in", "执行", "Exec", true), pin("token", "令牌", "Text")],
        outputs: [pin("done", "完成", "Exec")],
        defaults: { mode: "local", token: "", limit: 5 },
        fields: [
          field("mode", "模式", "Text", "select", { options: [["local", "本地"], ["remote", "远程"]] }),
          field("token", "访问令牌", "Text", "text", { when: ["mode", "remote"], required: "远程模式必须填写令牌" }),
        ],
        steps: describe(["run"], ["执行"]),
        diagnose({ config }) {
          if (Number(config.limit) <= 0) return [{ severity: "error", message: "上限必须大于 0", code: "bad-limit" }]
          return []
        },
        async run() { return action() },
      },
      {
        id: "diagdemo.crash",
        label: "异常诊断节点",
        mode: "action",
        inputs: [pin("in", "执行", "Exec", true)],
        outputs: [pin("done", "完成", "Exec")],
        steps: describe(["run"], ["执行"]),
        diagnose() { throw new Error("boom from external diagnose") },
        async run() { return action() },
      },
    ],
  }

  const registry = createRegistry([customPlugin], { isolateExternal: true })

  // Catalog must remain structuredClone-safe (no diagnose function leaked)
  const cat = registry.catalog()
  assert.equal(typeof cat.registry["diagdemo.rule"].diagnose, "undefined")
  assert.doesNotThrow(() => structuredClone(cat))

  // Local mode does not trigger remote-only required field; limit <= 0 triggers custom error; crashing plugin is isolated
  const doc1 = {
    formatVersion: 1,
    name: "diag-test-1",
    nodes: [
      node("start", "flow.start"),
      node("r1", "diagdemo.rule", { mode: "local", token: "", limit: 0 }),
      node("r2", "diagdemo.rule", { mode: "remote", token: "", limit: 3 }),
      node("r3", "diagdemo.rule", { mode: "remote", token: "", limit: 3 }),
      node("tok", "data.text", { text: "abc" }),
      node("badjson", "json.parse", { text: "{ broken" }),
      node("crash", "diagdemo.crash"),
    ],
    edges: [
      edge("start", "done", "r1", "in"),
      edge("tok", "text", "r3", "token"),
    ],
  }

  const issues = diagnoseDocument(doc1, registry)
  assert.ok(issues.some((i) => i.nodeId === "r1" && i.severity === "error" && i.code === "bad-limit"))
  assert.ok(!issues.some((i) => i.nodeId === "r1" && i.message.includes("令牌")), "inactive when field must not warn")
  assert.ok(issues.some((i) => i.nodeId === "r2" && i.severity === "warn" && i.message.includes("远程模式必须填写令牌")))
  assert.ok(!issues.some((i) => i.nodeId === "r3" && i.message.includes("令牌")), "wired input satisfies required field")
  assert.ok(issues.some((i) => i.nodeId === "badjson" && i.severity === "error" && i.message.includes("不是合法的 JSON 文本")))
  assert.ok(issues.some((i) => i.nodeId === "crash" && i.severity === "warn" && i.code === "plugin-diagnose-error"))
})

test("validatePluginDefinition rejects non-function diagnose hooks", () => {
  const bad = validatePluginDefinition({
    group: "Bad",
    nodes: [{
      id: "ext.bad",
      label: "Bad",
      mode: "pure",
      inputs: [],
      outputs: [],
      diagnose: "not-a-fn",
      run() { return { outputs: {} } },
    }],
  }, { namespace: "ext", namespaceEnforced: true })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((e) => e.includes("diagnose")))
})
