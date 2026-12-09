"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { importFiles } = require("../host/file-import.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const {
  compileBlueprintScript,
  decompileBlueprintToScript,
} = require("../sdk/bp-script.cjs")
const { validatePluginDefinition } = require("../sdk/plugin.cjs")
const { buildCatalogPayload, runCli } = require("../cli.cjs")

const registry = createRegistry()

function captureStdout(fn) {
  const chunks = []
  const origWrite = process.stdout.write
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true }
  return Promise.resolve()
    .then(fn)
    .then((code) => ({ code, stdout: chunks.join("") }))
    .finally(() => { process.stdout.write = origWrite })
}

test("All builtin nodes declare audit metadata and expose audit + scriptAlias in CLI catalog", () => {
  const validTiers = new Set(["side-effect", "cost", "gate", "pure"])
  for (const [id, spec] of registry.nodes.entries()) {
    assert.ok(spec.audit && typeof spec.audit === "object", "内置节点缺少 audit 元信息：" + id)
    assert.ok(validTiers.has(spec.audit.tier), "节点 audit.tier 非法：" + id + " -> " + spec.audit.tier)
    assert.ok(typeof spec.audit.label === "string" && spec.audit.label.trim().length > 0, "节点缺少 audit.label：" + id)
  }
  const catalog = buildCatalogPayload(registry)
  assert.equal(catalog.nodes["ai.agent"].audit.tier, "cost")
  assert.equal(catalog.nodes["ai.agent"].scriptAlias, "bp.agent")
  assert.equal(catalog.nodes["file.write"].audit.tier, "side-effect")
  assert.equal(catalog.nodes["code.script"].audit.tier, "pure")
  assert.equal(catalog.nodes["code.script"].audit.byConfig.map.python.tier, "side-effect")
  assert.equal(catalog.nodes["flow.pause"].audit.tier, "gate")
  assert.equal(catalog.nodes["data.text"].audit.inlineable, true)
})

test("code.script diagnostics warn on blackbox monolithic Python scripts and oversized JS transforms", () => {
  const pythonMixedDoc = {
    formatVersion: 1,
    name: "python-blackbox",
    variables: [],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      {
        id: "py",
        typeId: "code.script",
        version: 1,
        x: 240,
        y: 0,
        config: {
          language: "python",
          code: "import requests\nopen('a.txt', 'w').write('x')\nRESULT = requests.get('https://example.com').text",
        },
        custom: [],
      },
    ],
    edges: [{ from: { nodeId: "start", pinId: "done" }, to: { nodeId: "py", pinId: "in" } }],
  }
  const pyIssues = diagnoseDocument(pythonMixedDoc, registry)
  assert.ok(pyIssues.some((i) => i.code === "script-blackbox-granularity"), "混合磁盘写入与网络请求的 Python 应触发黑盒粒度告警")

  const cleanJsDoc = {
    formatVersion: 1,
    name: "clean-js",
    variables: [],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      {
        id: "js",
        typeId: "code.script",
        version: 1,
        x: 240,
        y: 0,
        config: { language: "javascript", code: "return (input || []).filter(Boolean)" },
        custom: [],
      },
    ],
    edges: [{ from: { nodeId: "start", pinId: "done" }, to: { nodeId: "js", pinId: "in" } }],
  }
  assert.deepEqual(diagnoseDocument(cleanJsDoc, registry), [])

  const longJsDoc = structuredClone(cleanJsDoc)
  longJsDoc.nodes[1].config.code = Array.from({ length: 85 }, (_, i) => "const v" + i + " = " + i).join("\n") + "\nreturn v0"
  const jsIssues = diagnoseDocument(longJsDoc, registry)
  assert.ok(jsIssues.some((i) => i.code === "script-long-transform"), "超长 JS 脚本应提示拆分")
})

test("flow.foreach and flow.for-range carry scoped loop state via flow.loop-state without global variables", async () => {
  const script = `
    export default workflow("循环原生状态累加", (bp) => {
      const loop = bp.forEach("累加元素", [10, 20, 30], { initialState: [] }, (item, index, state) => {
        const next = bp.transform("追加项", { state, item, index }, ({ state, item, index }) => {
          return [...state, { index, doubled: item * 2 }]
        })
        bp.setLoopState("更新状态", next.result)
      })
      const range = bp.forRange("范围求和", { start: 1, end: 5, step: 1, initialState: 0 }, (i, acc) => {
        const sum = bp.transform("累加", { acc, i }, ({ acc, i }) => acc + i)
        bp.setLoopState("写回和", sum.result)
      })
      bp.log("输出汇总", { value: loop.finalState, label: "LIST" })
      bp.log("输出求和", { value: range.finalState, label: "SUM" })
    })
  `
  const doc = compileBlueprintScript(script, registry)
  const issues = diagnoseDocument(doc, registry)
  assert.deepEqual(issues, [], "编译出的蓝图应零诊断问题：" + JSON.stringify(issues))

  const logs = []
  await runBlueprint(doc, {
    registry,
    services: createServices({ root: process.cwd(), demo: true }),
    onEvent: (ev) => { if (ev.type === "log") logs.push(ev.message) },
  })
  assert.ok(logs.some((m) => m.includes("LIST") && m.includes('"doubled":60')), "ForEach finalState 应完整保留各轮累加：" + logs.join(" | "))
  assert.ok(logs.some((m) => m.includes("SUM") && m.includes("10")), "ForRange finalState 应为 1+2+3+4=10：" + logs.join(" | "))
})

test("flow.loop-state outside a loop fails with clear error", async () => {
  const doc = compileBlueprintScript(`
    workflow("循环外更新状态", (bp) => {
      bp.setLoopState("非法调用", 42)
    })
  `, registry)
  await assert.rejects(
    () => runBlueprint(doc, { registry, services: createServices({ root: process.cwd(), demo: true }) }),
    /更新循环状态必须位于循环中/
  )
})

test("bp-script compiles pause/if-else, try/catch, parallel, retry, templates, subgraphs and triggers and executes end-to-end", async () => {
  const script = `
    const formatSub = subgraph("格式化子图", {
      id: "fmt_sub",
      inputs: { tag: "Text", count: "Number" },
      outputs: { summary: "Text" },
    }, (bp, inp) => {
      const msg = bp.transform("拼接摘要", { tag: inp.tag, count: inp.count }, ({ tag, count }) => tag + ":" + count)
      return { summary: msg.text }
    })

    export default workflow("综合蓝图脚本验证", (bp) => {
      const called = bp.call("调用格式化", formatSub, { tag: "batch", count: 3 })
      const gate = bp.pause("人工审核", { data: called.summary, note: "确认摘要" })
      if (gate.approved) {
        const par = bp.parallel("并行日志", { failureMode: "fail-fast" }, [
          () => { bp.log("分支 A", { value: \`通过：\${gate.value}\`, label: "BRANCH_A" }) },
          () => { bp.log("分支 B", { value: gate.comment, label: "BRANCH_B" }) },
        ])
        bp.log("并行完成", { value: par.errors, label: "PAR_DONE" })
      } else {
        bp.log("已驳回", { value: gate.comment, label: "REJECTED" })
      }

      try {
        bp.assert("故意触发异常", { condition: false, message: "模拟校验失败" })
      } catch (err) {
        bp.log("兜底捕获", { value: err, label: "CAUGHT" })
      }

      bp.onCron("定时巡检入口", { mode: "interval", intervalSec: 60 }, (ev) => {
        bp.log("定时触发", { value: ev.schedule, label: "CRON" })
      })
    })
  `
  const doc = compileBlueprintScript(script, registry)
  const issues = diagnoseDocument(doc, registry)
  assert.deepEqual(issues, [], "综合脚本应通过严格诊断：" + JSON.stringify(issues))
  assert.equal(doc.subgraphs.length, 1)
  assert.ok(doc.nodes.some((n) => n.typeId === "trigger.cron"), "应生成双入口定时触发器")

  const logs = []
  await runBlueprint(doc, {
    registry,
    services: createServices({ root: process.cwd(), demo: true }),
    waitForResume: async () => ({ action: "resume", comment: "LGTM" }),
    onEvent: (ev) => { if (ev.type === "log") logs.push(ev.message) },
  })
  assert.ok(logs.some((m) => m.includes("BRANCH_A") && m.includes("通过：batch:3")), "应执行 approved 分支与子蓝图：" + logs.join(" | "))
  assert.ok(logs.some((m) => m.includes("BRANCH_B") && m.includes("LGTM")))
  assert.ok(logs.some((m) => m.includes("CAUGHT") && m.includes("模拟校验失败")), "应捕获 try/catch failed 出口：" + logs.join(" | "))
})

test("external plugins declare script aliases, defaultOutput, paramAliases and custom triggers for .bp.js seamlessly", async () => {
  const customPlugin = {
    meta: { id: "demo-ext", name: "自定义扩展", version: "1.0.0", source: "external", namespace: "demo" },
    group: "自定义扩展",
    nodes: [
      {
        id: "demo.scale",
        label: "倍率计算",
        mode: "pure",
        audit: { tier: "pure", label: "扩展计算" },
        script: { alias: "demoScale", defaultOutput: "total", paramAliases: { count: "n" } },
        inputs: [{ id: "n", label: "数量", type: "Number" }],
        outputs: [{ id: "raw", label: "原值", type: "Number" }, { id: "total", label: "总计", type: "Number" }],
        defaults: { n: 1 },
        async run(ctx) {
          const n = Number(await ctx.input("n", ctx.node.config.n))
          return { outputs: { raw: n, total: n * 10 } }
        },
      },
      {
        id: "demo.webhook",
        label: "Webhook 触发",
        mode: "action",
        entry: true,
        trigger: { kind: "demo-webhook" },
        audit: { tier: "gate", label: "Webhook 触发" },
        script: { alias: "onDemoWebhook" },
        outputs: [{ id: "done", label: "触发", type: "Exec" }, { id: "body", label: "载荷", type: "Text" }],
        async run() { return { outputs: { body: "hook-ok" }, next: "done" } },
      },
      {
        id: "demo.raw-trigger",
        label: "无别名自定义触发",
        mode: "action",
        entry: true,
        trigger: { kind: "demo-raw" },
        audit: { tier: "gate", label: "自定义触发" },
        outputs: [{ id: "done", label: "触发", type: "Exec" }, { id: "event", label: "事件", type: "Text" }],
        async run() { return { outputs: { event: "raw-ok" }, next: "done" } },
      },
    ],
  }
  const extRegistry = createRegistry([customPlugin], { isolateExternal: true })
  assert.deepEqual(extRegistry.pluginErrors, [])

  const catalog = buildCatalogPayload(extRegistry)
  assert.equal(catalog.nodes["demo.scale"].scriptAlias, "bp.demoScale")
  assert.equal(catalog.nodes["demo.webhook"].scriptAlias, "bp.onDemoWebhook")

  const script = `
    export default workflow("扩展脚本验证", (bp) => {
      const scaled = bp.demoScale("放大", { count: 4 })
      bp.log("输出", { value: scaled, label: "EXT" })

      bp.onDemoWebhook("收钩子", {}, (ev) => {
        bp.log("钩子日志", { value: ev.body, label: "HOOK" })
      })

      bp.onTrigger("demo.raw-trigger", "通用触发", {}, (ev) => {
        bp.log("通用触发日志", { value: ev.event, label: "RAW" })
      })
    })
  `
  const doc = compileBlueprintScript(script, extRegistry)
  assert.deepEqual(diagnoseDocument(doc, extRegistry), [])

  const logs = []
  await runBlueprint(doc, {
    registry: extRegistry,
    services: createServices({ root: process.cwd(), demo: true }),
    onEvent: (ev) => { if (ev.type === "log") logs.push(ev.message) },
  })
  assert.ok(logs.some((m) => m.includes("EXT") && m.includes("40")), "defaultOutput + paramAliases 应生效：" + logs.join(" | "))

  // 往返反编译应保持自定义别名触发器与通用 bp.onTrigger
  const roundtrip = decompileBlueprintToScript(doc, extRegistry, { includeMeta: true })
  assert.match(roundtrip, /bp\.onDemoWebhook\(/)
  assert.match(roundtrip, /bp\.onTrigger\("demo\.raw-trigger"/)
  const recompiled = compileBlueprintScript(roundtrip, extRegistry)
  assert.equal(recompiled.nodes.length, doc.nodes.length)
  assert.equal(recompiled.edges.length, doc.edges.length)

  // 插件契约校验器应拦截非法 audit.tier 与抢占保留脚本方法名
  const badAudit = validatePluginDefinition({
    group: "非法扩展",
    nodes: [{
      id: "demo.bad",
      label: "坏节点",
      mode: "pure",
      audit: { tier: "invalid-tier", label: "" },
      script: { alias: "parallel" },
      async run() { return { outputs: {} } },
    }],
  }, { namespace: "demo" })
  assert.equal(badAudit.ok, false)
  assert.ok(badAudit.errors.some((e) => e.includes("audit.tier")))
  assert.ok(badAudit.errors.some((e) => e.includes("保留脚本方法名")))
})

test("decompileBlueprintToScript round-trips native .bp.js fixtures and full editor metadata losslessly", async () => {
  for (const fixture of ["codex-weather.bp.js", "screenshot.bp.js", "variables.bp.js", "arch-room-area.bp.js"]) {
    const rawText = await fs.readFile(path.join(__dirname, "fixtures", fixture), "utf8")
    const doc = compileBlueprintScript(rawText, registry, { allowMissingPlugins: true })
    const script = decompileBlueprintToScript(doc, registry, { includeMeta: true })
    assert.match(script, /export default workflow\(/)
    const recompiled = compileBlueprintScript(script, registry, { allowMissingPlugins: true })
    assert.equal(recompiled.name, doc.name, fixture + " name 应一致")
    assert.equal(recompiled.nodes.length, doc.nodes.length, fixture + " 节点数量应一致")
    assert.equal(recompiled.edges.length, doc.edges.length, fixture + " 连线数量应一致")
    if (fixture !== "arch-room-area.bp.js") {
      const errors = diagnoseDocument(recompiled, registry).filter((i) => i.severity === "error")
      assert.deepEqual(errors, [], fixture + " 往返编译不应有 error：" + JSON.stringify(errors))
    } else {
      assert.equal(recompiled.plugins[0].id, "arch-area-sample")
    }
  }

  // 完整编辑器元数据（锁定、注释框、断点、引脚重命名、坐标、草稿孤立节点、残余连线、子蓝图、变量、自定义引脚、缺失插件）无损往返
  const richDoc = {
    formatVersion: 1,
    name: "完整往返校验",
    locked: true,
    variables: [{ id: "v1", name: "标题", type: "Text", defaultValue: "初值" }],
    comments: [{ id: "c1", title: "核心审阅区", x: -10, y: -20, width: 600, height: 320 }],
    plugins: [{ id: "ext-demo", name: "演示扩展", version: "1.0.0", namespace: "ext", nodeTypes: ["ext.custom"] }],
    subgraphs: [
      {
        id: "sg_fmt",
        name: "子图A",
        inputs: [{ id: "raw", label: "原始输入", type: "Text" }],
        outputs: [{ id: "res", label: "输出结果", type: "Text" }],
        variables: [],
        comments: [{ id: "sc1", title: "子图注释", x: 0, y: 0, width: 300, height: 150 }],
        nodes: [
          { id: "sg_in", typeId: "subgraph.input", version: 1, x: 10, y: 20, config: {}, custom: [] },
          { id: "sg_out", typeId: "subgraph.output", version: 1, x: 310, y: 20, config: {}, custom: [] },
        ],
        edges: [
          { from: { nodeId: "sg_in", pinId: "done" }, to: { nodeId: "sg_out", pinId: "in" } },
          { from: { nodeId: "sg_in", pinId: "raw" }, to: { nodeId: "sg_out", pinId: "res" } },
        ],
      },
    ],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 12, y: 34, config: {}, custom: [] },
      {
        id: "tpl1",
        typeId: "text.template",
        version: 1,
        name: "模板拼接",
        x: 220,
        y: 120,
        breakpoint: true,
        pinLabels: { out: { text: "拼接结果" } },
        config: { template: "{{k}}" },
        custom: [{ id: "k", label: "键", type: "Text", multiple: false }],
      },
      { id: "orphan_draft", typeId: "debug.log", version: 1, name: "未连线草稿", x: 520, y: 300, config: { label: "draft" }, custom: [] },
      { id: "missing_ext", typeId: "ext.custom", version: 1, x: 520, y: 120, config: { foo: 123 }, custom: [] },
    ],
    edges: [
      { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "missing_ext", pinId: "in" } },
    ],
  }
  const savedScript = decompileBlueprintToScript(richDoc, registry, { includeMeta: true })
  const restored = compileBlueprintScript(savedScript, registry, { allowMissingPlugins: true })
  assert.equal(restored.locked, true)
  assert.deepEqual(restored.variables, richDoc.variables)
  assert.deepEqual(restored.comments, richDoc.comments)
  assert.equal(restored.plugins[0].id, "ext-demo")
  assert.equal(restored.subgraphs[0].inputs[0].label, "原始输入")
  assert.deepEqual(restored.subgraphs[0].comments, richDoc.subgraphs[0].comments)
  assert.equal(restored.subgraphs[0].nodes.find((n) => n.id === "sg_out").x, 310)
  const restoredTpl = restored.nodes.find((n) => n.id === "tpl1")
  assert.equal(restoredTpl.breakpoint, true)
  assert.deepEqual(restoredTpl.pinLabels, { out: { text: "拼接结果" } })
  assert.deepEqual(restoredTpl.custom, [{ id: "k", label: "键", type: "Text", multiple: false }])
  assert.equal(restoredTpl.x, 220)
  assert.equal(restoredTpl.y, 120)
  assert.ok(restored.nodes.some((n) => n.id === "orphan_draft"))
  assert.equal(restored.nodes.find((n) => n.id === "missing_ext").config.foo, 123)
  assert.equal(restored.edges.length, 1)
})

test("CLI diagnose, layout and run work natively with .bp.js files and reject non-script JSON", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-script-cli-"))
  try {
    const bpFile = path.join(dir, "pipeline.bp.js")
    const rawJsonFile = path.join(dir, "plain.json")
    await fs.writeFile(bpFile, `
      export default workflow("CLI 脚本测试", (bp) => {
        const res = bp.transform("计算平方", 7, (n) => n * n)
        bp.log("打印结果", { value: res.result, label: "SQ" })
      })
    `, "utf8")
    await fs.writeFile(rawJsonFile, JSON.stringify({ hello: "world" }), "utf8")

    const diag = await captureStdout(() => runCli(["diagnose", bpFile, "--strict", "--json"]))
    assert.equal(diag.code, 0)
    assert.equal(JSON.parse(diag.stdout).ok, true)

    const badDiag = await captureStdout(() => runCli(["diagnose", rawJsonFile, "--json"]))
    assert.equal(badDiag.code, 1)
    assert.equal(JSON.parse(badDiag.stdout).issues[0].code, "script-compile-error")

    const lay = await captureStdout(() => runCli(["layout", bpFile, "--write", "--json"]))
    assert.equal(lay.code, 0)
    assert.equal(JSON.parse(lay.stdout).written, true)
    assert.match(await fs.readFile(bpFile, "utf8"), /\/\/ @bp-meta /)

    const runRes = await captureStdout(() => runCli(["run", bpFile, "--workspace", dir]))
    assert.equal(runRes.code, 0)
    assert.match(runRes.stdout, /SQ.*49/)

    // 验证 host/file-import.cjs 可直接导入 .bp.js 并透传源码
    const imported = await importFiles(
      [{ name: "pipeline.bp.js", text: () => fs.readFile(bpFile, "utf8") }],
      registry,
      {
        openBlueprint: async (file, text, payload) => ({ name: file.name, text, doc: payload }),
        registerFile: async () => "",
      }
    )
    assert.equal(imported.errors.length, 0)
    assert.equal(imported.projects.length, 1)
    assert.equal(imported.projects[0].doc.name, "CLI 脚本测试")
    assert.match(imported.projects[0].text, /export default workflow\(/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("multi-failable try/catch converges errors via flow.catch for first/second failures, nested catches, and lossless round-trip", async () => {
  const script = `
    const failingSub = subgraph("可能失败的子图", {
      id: "sub_may_fail",
      inputs: { failFirst: "Boolean" },
      outputs: { ok: "Boolean" },
    }, (bp, input) => {
      bp.assert("模拟子图失败", { condition: !input.failFirst, message: "Antigravity CLI 执行失败：empty conversation id" })
      return { ok: true }
    })

    export default workflow("多节点 try-catch 回归验证", {
      inputs: { failFirst: "Boolean", failSecond: "Boolean" },
      outputs: { caught: "Text" },
    }, (bp, input) => {
      const loop = bp.forRange("单轮循环", { start: 1, end: 2, initialState: { caught: "none" } }, (index, state) => {
        try {
          const runCore = bp.call("调用核心子图", failingSub, { failFirst: input.failFirst })
          const stepRes = bp.script("后续脚本变换", {
            custom: [{ id: "ok", label: "ok", type: "Any" }, { id: "failSecond", label: "failSecond", type: "Any" }],
            ok: runCore.ok,
            failSecond: input.failSecond,
            code: "if (inputs.failSecond) throw new Error('第二阶段脚本失败'); return { caught: 'ok' }",
          })
          bp.setLoopState("记录成功状态", stepRes.json)
        } catch (err) {
          const errPlan = bp.script("汇总异常状态", {
            custom: [{ id: "err", label: "err", type: "Any" }],
            err: err,
            code: "return { caught: 'CAUGHT:' + String(inputs.err || '') }",
          })
          bp.setLoopState("记录异常状态", errPlan.json)
        }
      })
      const caughtText = bp.jsonGet("取最终状态", { source: loop.finalState, path: "caught" })
      return { caught: caughtText.text }
    })
  `

  const doc = compileBlueprintScript(script, registry)
  const issues = diagnoseDocument(doc, registry)
  assert.deepEqual(issues, [], "多节点 try/catch 应零诊断错误：" + JSON.stringify(issues))
  assert.ok(doc.nodes.some((n) => n.typeId === "flow.catch" && n.id === "catch"), "多 failable try 应生成 flow.catch 汇合节点")

  // Case 1: 第一个 failable 节点（bp.call）失败，后续 bp.script 从未执行，catch(err) 不得报「脚本变换 的输出尚不可用」
  const resFirst = await runBlueprint(doc, {
    registry,
    services: createServices({ root: process.cwd(), demo: true }),
    workflowInputs: { failFirst: true, failSecond: false },
  })
  assert.equal(resFirst.outputs.caught, "CAUGHT:Antigravity CLI 执行失败：empty conversation id")

  // Case 2: 第一个成功、第二个 failable 节点（bp.script）失败，catch(err) 应捕获第二个节点的错误
  const resSecond = await runBlueprint(doc, {
    registry,
    services: createServices({ root: process.cwd(), demo: true }),
    workflowInputs: { failFirst: false, failSecond: true },
  })
  assert.match(resSecond.outputs.caught, /^CAUGHT:.*第二阶段脚本失败/)

  // Case 3: 全部成功
  const resOk = await runBlueprint(doc, {
    registry,
    services: createServices({ root: process.cwd(), demo: true }),
    workflowInputs: { failFirst: false, failSecond: false },
  })
  assert.equal(resOk.outputs.caught, "ok")

  // Case 4: 无损往返反编译应还原为干净的 try/catch（不泄漏 bp.wire）
  const roundtrip = decompileBlueprintToScript(doc, registry, { includeMeta: true })
  assert.doesNotMatch(roundtrip, /bp\.wire\(/, "多节点 try/catch 往返不应退化为 bp.wire：\n" + roundtrip)
  assert.doesNotMatch(roundtrip, /bp\.catchError\(/, "自动生成的 flow.catch 应折叠回 try/catch：\n" + roundtrip)
  const recompiled = compileBlueprintScript(roundtrip, registry)
  assert.equal(recompiled.nodes.length, doc.nodes.length)
  assert.equal(recompiled.edges.length, doc.edges.length)
  const resRoundtrip = await runBlueprint(recompiled, {
    registry,
    services: createServices({ root: process.cwd(), demo: true }),
    workflowInputs: { failFirst: true, failSecond: false },
  })
  assert.equal(resRoundtrip.outputs.caught, "CAUGHT:Antigravity CLI 执行失败：empty conversation id")

  // Case 5: 嵌套 try/catch 与 flow.retry 直接返回 failed 出口时，内外层 err 均互不覆盖
  const nestedDoc = compileBlueprintScript(`
    export default workflow("嵌套 try-catch 与 retry 汇合", { outputs: { summary: "Text" } }, (bp) => {
      const loop = bp.forRange("单次", { start: 0, end: 1, initialState: "" }, () => {
        try {
          bp.retry("重试失败", { maxAttempts: 1, delayMs: 0 }, () => {
            bp.assert("内抛", { condition: false, message: "OUTER_RETRY_ERR" })
          })
          bp.script("不会执行", { code: "return 1" })
        } catch (outerErr) {
          try {
            bp.assert("内层第一失败", { condition: false, message: "INNER_ERR" })
            bp.script("内层不会执行", { code: "return 2" })
          } catch (innerErr) {
            const combined = bp.transform("拼接双层错误", { outerErr, innerErr }, ({ outerErr, innerErr }) => outerErr + " | " + innerErr)
            bp.setLoopState("写回", combined.text)
          }
        }
      })
      return { summary: loop.finalState }
    })
  `, registry)
  const nestedRes = await runBlueprint(nestedDoc, {
    registry,
    services: createServices({ root: process.cwd(), demo: true }),
  })
  assert.equal(nestedRes.outputs.summary, "OUTER_RETRY_ERR | INNER_ERR")
})
