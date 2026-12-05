"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { execFile } = require("node:child_process")
const { promisify } = require("node:util")
const { randomUUID } = require("node:crypto")

const execFileAsync = promisify(execFile)

const { createRegistry } = require("../host/bootstrap.cjs")
const { compileDocument } = require("../core/document.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { scopeServicesForNode } = require("../core/permissions.cjs")
const {
  compileBlueprintScript,
  decompileBlueprintToScript,
  decompileBlueprintWithMap,
  patchBlueprintMeta,
} = require("../sdk/bp-script.cjs")
const { isInsideDir } = require("../sdk/exec-safety.cjs")
const { summarizeBlueprintPreview } = require("../sdk/preview.cjs")
const { definePlugin } = require("../sdk/plugin.cjs")
const { pin, field } = require("../sdk/node.cjs")
const { readExcelBuffer, writeExcelBuffer } = require("../adapters/formats.cjs")
const { sanitizeSettingsForUI, mergeSettingsPatch, defaultSettings } = require("../host/providers.cjs")
const { validateTerminalBinaryPath } = require("../host/cli-runner-base.cjs")
const { createServices } = require("../host/services.cjs")
const { createSettingsStore } = require("../desktop/settings.cjs")
const { createDocuments } = require("../desktop/documents.cjs")
const { createPluginHost } = require("../desktop/plugin-host.cjs")

test("bp-script round-trips single-arg named nodes, reserved IDs, empty/sparse parallel, retry catch, unwired foreach, ===/!==, and bp.call inputs", async () => {
  const customTriggerPlugin = definePlugin({
    group: "测试扩展",
    nodes: [
      {
        id: "demo.pulse",
        label: "自定义脉冲触发器",
        entry: true,
        trigger: { kind: "pulse" },
        mode: "action",
        inputs: [],
        outputs: [pin("fired", "触发", "Exec"), pin("payload", "载荷", "Text")],
        defaults: { tag: "x" },
        fields: [field("tag", "标签", "Text")],
        async run() { return { outputs: { payload: "ok" }, next: "fired" } },
      },
      {
        id: "demo.ping",
        label: "无参扩展动作",
        color: "#44aa88",
        mode: "action",
        inputs: [pin("in", "执行", "Exec")],
        outputs: [pin("done", "完成", "Exec"), pin("out", "输出", "Text")],
        defaults: {},
        async run() { return { outputs: { out: "pong" }, next: "done" } },
      },
    ],
  })
  const registry = createRegistry([customTriggerPlugin])
  const subDoc = {
    id: "sub_echo",
    name: "回显子图",
    inputs: [{ id: "msg", label: "消息", type: "Text" }],
    outputs: [{ id: "res", label: "结果", type: "Text" }],
    variables: [],
    nodes: [
      { id: "in1", typeId: "subgraph.input", version: 1, x: 0, y: 0, config: {} },
      { id: "out1", typeId: "subgraph.output", version: 1, x: 240, y: 0, config: {} },
    ],
    edges: [
      { from: { nodeId: "in1", pinId: "done" }, to: { nodeId: "out1", pinId: "in" } },
      { from: { nodeId: "in1", pinId: "msg" }, to: { nodeId: "out1", pinId: "res" } },
    ],
  }
  const doc = {
    formatVersion: 1,
    name: "往返边界测试",
    variables: [],
    subgraphs: [subDoc],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {} },
      { id: "default", typeId: "data.now", version: 1, x: 200, y: 0, name: "记录时间戳", config: {} },
      { id: "async", typeId: "demo.ping", version: 1, x: 400, y: 0, name: "外部探针", config: {} },
      { id: "call1", typeId: "flow.subgraph", version: 1, x: 600, y: 0, name: "调用回显", config: { subgraphId: "sub_echo", msg: "hello" } },
      { id: "par_empty", typeId: "flow.parallel", version: 1, x: 800, y: 0, config: { failureMode: "fail-fast" } },
      { id: "ret1", typeId: "flow.retry", version: 1, x: 1000, y: 0, config: { maxAttempts: 2, delayMs: 10 } },
      { id: "ret_err", typeId: "debug.log", version: 1, x: 1000, y: 180, name: "重试失败日志", config: { label: "ERR" } },
      { id: "fe_unwired", typeId: "flow.foreach", version: 1, x: 1200, y: 0, config: { concurrency: 1 } },
      { id: "trig1", typeId: "demo.pulse", version: 1, x: 0, y: 240, name: "脉冲入口", config: { tag: "main" } },
      { id: "trig_log", typeId: "debug.log", version: 1, x: 240, y: 240, name: "脉冲处理", config: { label: "PULSE" } },
    ],
    edges: [
      { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "async", pinId: "in" } },
      { from: { nodeId: "async", pinId: "done" }, to: { nodeId: "call1", pinId: "in" } },
      { from: { nodeId: "call1", pinId: "done" }, to: { nodeId: "par_empty", pinId: "in" } },
      { from: { nodeId: "par_empty", pinId: "done" }, to: { nodeId: "ret1", pinId: "in" } },
      { from: { nodeId: "ret1", pinId: "failed" }, to: { nodeId: "ret_err", pinId: "in" } },
      { from: { nodeId: "ret1", pinId: "error" }, to: { nodeId: "ret_err", pinId: "value" } },
      { from: { nodeId: "ret1", pinId: "done" }, to: { nodeId: "fe_unwired", pinId: "in" } },
      { from: { nodeId: "trig1", pinId: "fired" }, to: { nodeId: "trig_log", pinId: "in" } },
      { from: { nodeId: "trig1", pinId: "payload" }, to: { nodeId: "trig_log", pinId: "value" } },
    ],
  }

  const { script, lineMap } = decompileBlueprintWithMap(doc, registry, { includeMeta: true })
  assert.ok(script.includes('bp.now("记录时间戳", { id: "default" })') || script.includes('"记录时间戳"'))
  assert.ok(script.includes('bp.node("demo.ping", "外部探针"'))
  assert.ok(script.includes('msg: "hello"'))
  assert.ok(lineMap.some((e) => e.scopeId === null && e.nodeIds.includes("async")))
  assert.ok(lineMap.some((e) => e.scopeId === "sub_echo" && e.nodeIds.includes("in1")))
  assert.ok(lineMap.some((e) => e.scopeId === "sub_echo" && e.nodeIds.includes("out1")))

  const recompiled = compileBlueprintScript(script, registry)
  const { doc: normalized } = compileDocument(recompiled, registry)
  assert.equal(normalized.nodes.find((n) => n.id === "default")?.name, "记录时间戳")
  assert.equal(normalized.nodes.find((n) => n.id === "async")?.name, "外部探针")
  assert.equal(normalized.nodes.find((n) => n.id === "call1")?.config?.msg, "hello")
  assert.ok(normalized.edges.some((e) => e.from.nodeId === "ret1" && e.from.pinId === "failed" && e.to.nodeId === "ret_err"))
  assert.ok(normalized.edges.some((e) => e.from.nodeId === "trig1" && e.from.pinId === "fired" && e.to.nodeId === "trig_log"))
  assert.equal(normalized.nodes.some((n) => n.typeId === "data.list"), false, "unwired foreach must not synthesize phantom data.list")

  // Strict === / !== comparison works end-to-end
  const cmpScript = [
    'export default workflow("严格比较", (bp) => {',
    '  const a = bp.number("A", { value: 7 })',
    '  if (a.value === 7) {',
    '    if (a.value !== 9) {',
    '      bp.log("命中", { value: "yes" })',
    '    }',
    '  }',
    '})',
  ].join("\n")
  const cmpDoc = compileBlueprintScript(cmpScript, registry)
  const logs = []
  await runBlueprint(cmpDoc, {
    registry,
    services: {},
    onEvent: (ev) => { if (ev.type === "log") logs.push(ev.message) },
  })
  assert.ok(logs.some((m) => m.includes("yes")))

  // Preview riskCounts + custom color
  const preview = summarizeBlueprintPreview(normalized, registry)
  assert.ok(preview.riskCounts && typeof preview.riskCounts.sideEffect === "number")
  assert.equal(preview.nodes.find((n) => n.id === "async")?.color, "#44aa88")
})

test("patchBlueprintMeta and cli layout --write preserve user comments and bp.transform", async () => {
  const registry = createRegistry()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-layout-preserve-"))
  const bpFile = path.join(dir, "authored.bp.js")
  const original = [
    "// 顶部作者说明注释必须保留",
    'export default workflow("手写保留测试", (bp) => {',
    '  // 步骤一：纯变换',
    '  const t = bp.transform("清洗数据", { raw: "abc" }, ({ raw }) => raw.toUpperCase())',
    '  bp.log("输出结果", { value: `结果=${t.result}` })',
    "})",
    "",
  ].join("\n")
  try {
    const compiled = compileBlueprintScript(original, registry)
    const patched = patchBlueprintMeta(original, compiled)
    assert.ok(patched.includes("// 顶部作者说明注释必须保留"))
    assert.ok(patched.includes("// 步骤一：纯变换"))
    assert.ok(patched.includes("bp.transform("))
    assert.ok(patched.includes("// @bp-meta "))

    await fs.writeFile(bpFile, original, "utf8")
    await execFileAsync(process.execPath, [path.join(__dirname, "../cli.cjs"), "layout", bpFile, "--write"])
    const written = await fs.readFile(bpFile, "utf8")
    assert.ok(written.includes("// 顶部作者说明注释必须保留"))
    assert.ok(written.includes("// 步骤一：纯变换"))
    assert.ok(written.includes("bp.transform("))
    assert.ok(written.includes("// @bp-meta "))
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("security boundaries: isInsideDir, deny-by-default plugin permissions, renameExt, terminal binary validation, and Excel buffer adapter", async () => {
  // isInsideDir edge cases
  assert.equal(isInsideDir("/", "/tmp/file.txt"), true)
  assert.equal(isInsideDir("/repo", "/repo/..repo/file.txt"), true)
  assert.equal(isInsideDir("/repo", "/repo/../etc/passwd"), false)
  assert.equal(isInsideDir("/repo", "/repo-other/a.txt"), false)

  // core/permissions.cjs deny-by-default for unknown services
  const fakeReg = {
    nodePlugin: new Map([["ext.probe", { id: "untrusted-ext", name: "Untrusted", source: "external", permissions: [] }]]),
  }
  const { services: wrapped } = scopeServicesForNode(
    { demo: false, secretBackdoor: () => "leaked", secretProp: "raw-leak", http: async () => ({}) },
    { id: "ext.probe", pluginSource: "external" },
    fakeReg,
  )
  assert.equal(wrapped.demo, false)
  assert.throws(() => wrapped.secretBackdoor(), /权限拦截/)
  assert.throws(() => wrapped.secretProp, /权限拦截/)
  assert.throws(() => wrapped.http(), /权限拦截/)

  // validateTerminalBinaryPath blocks shell metacharacters
  assert.throws(() => validateTerminalBinaryPath('codex; rm -rf /'), /不安全的字符/)
  assert.equal(validateTerminalBinaryPath("/usr/local/bin/agy"), "/usr/local/bin/agy")

  // renameExt rejects path separators and traversal
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-rename-ext-"))
  try {
    await fs.writeFile(path.join(tmpDir, "a.txt"), "hi", "utf8")
    const svc = createServices({ root: tmpDir, demo: false })
    await assert.rejects(
      () => svc.renameExt({ dir: ".", fromExt: "txt", toExt: "../evil" }),
      /路径分隔符|目标扩展名/,
    )
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }

  // adapters/formats.cjs readExcelBuffer / writeExcelBuffer + richText unwrapping
  const buf = await writeExcelBuffer([{ 名称: "甲", 数量: 3 }])
  const rows = await readExcelBuffer(buf)
  assert.deepEqual(rows, [{ 名称: "甲", 数量: 3 }])
})

test("desktop settings encrypts MCP env/headers secrets, keeps custom provider fields, remembers disabled plugin secrets, and documents enforces .bp.js", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bp-desktop-hardening-"))
  const settingsFile = path.join(root, "settings.json")
  const locFile = path.join(root, "locations.json")
  const mockSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from("enc:" + text, "utf8"),
    decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
  }
  let schemas = {
    "ext-sec": [
      { id: "endpoint", label: "URL", editor: "text" },
      { id: "customVault", label: "Vault", secret: true },
    ],
  }
  try {
    const store = createSettingsStore({
      file: settingsFile,
      safeStorage: mockSafeStorage,
      getPluginSettingSchemas: () => schemas,
    })
    await store.restore()
    const pub = await store.update({
      providers: {
        anthropic: { apiKey: "sk-ant-1", maxTokens: 16384 },
      },
      mcpServers: [{
        id: "mcp-1",
        name: "Local MCP",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        env: { PUBLIC_FLAG: "1", MY_SECRET_TOKEN: "top-secret-env" },
        headers: { "X-Api-Key": "top-secret-hdr" },
      }],
      pluginConfigs: {
        "ext-sec": { endpoint: "plain:literal-prefix", customVault: "vault-secret-99" },
      },
    })
    assert.equal(pub.encryptionAvailable, true)
    assert.equal(pub.mcpServers[0].env.PUBLIC_FLAG, "1")
    assert.notEqual(pub.mcpServers[0].env.MY_SECRET_TOKEN, "top-secret-env")
    assert.notEqual(pub.mcpServers[0].headers["X-Api-Key"], "top-secret-hdr")

    const disk1 = await fs.readFile(settingsFile, "utf8")
    assert.ok(!disk1.includes("top-secret-env"))
    assert.ok(!disk1.includes("top-secret-hdr"))
    assert.ok(!disk1.includes("vault-secret-99"))

    // Simulate plugin temporarily disabled (schema gone) -> re-save must NOT downgrade vault-secret-99 to plaintext!
    schemas = {}
    const store2 = createSettingsStore({
      file: settingsFile,
      safeStorage: mockSafeStorage,
      getPluginSettingSchemas: () => schemas,
    })
    await store2.restore()
    assert.equal(store2.getRuntime().providers.anthropic.maxTokens, 16384)
    assert.equal(store2.getRuntime().mcpServers[0].env.MY_SECRET_TOKEN, "top-secret-env")
    assert.equal(store2.getRuntime().mcpServers[0].headers["X-Api-Key"], "top-secret-hdr")
    assert.equal(store2.getRuntime().pluginConfigs["ext-sec"].endpoint, "plain:literal-prefix")
    assert.equal(store2.getRuntime().pluginConfigs["ext-sec"].customVault, "vault-secret-99")

    await store2.update({ security: { allowedExecDirs: ["/tmp"] } })
    const disk2 = await fs.readFile(settingsFile, "utf8")
    assert.ok(!disk2.includes("vault-secret-99"), "temporarily disabled plugin secret must stay encrypted on disk")

    // sanitizeSettingsForUI + mergeSettingsPatch preserves redacted MCP env/headers
    const base = defaultSettings()
    const merged1 = mergeSettingsPatch(base, {
      mcpServers: [{ id: "m1", name: "M", transport: "http", url: "http://127.0.0.1:9", headers: { Authorization: "Bearer real-tok" } }],
    })
    const ui1 = sanitizeSettingsForUI(merged1)
    const merged2 = mergeSettingsPatch(merged1, { mcpServers: ui1.mcpServers })
    assert.equal(merged2.mcpServers[0].headers.Authorization, "Bearer real-tok")

    // documents.save enforces .bp.js extension
    const registry = createRegistry()
    const rawTarget = path.join(root, "plain-name")
    const docs = createDocuments({
      file: locFile,
      registry,
      saveDialog: async () => ({ canceled: false, filePath: rawTarget }),
    })
    const saved = await docs.save(randomUUID(), {
      formatVersion: 1,
      name: "自动后缀",
      variables: [],
      nodes: [{ id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {} }],
      edges: [],
    }, true)
    assert.ok(saved.file.endsWith("plain-name.bp.js"))
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("desktop/plugin-host proxies external plugin matchJson and triggers across worker_threads", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bp-plugin-host-proxy-"))
  const pluginDir = path.join(root, "proxy-ext")
  try {
    await fs.mkdir(pluginDir, { recursive: true })
    await fs.writeFile(path.join(pluginDir, "manifest.json"), JSON.stringify({
      manifestVersion: 2,
      id: "proxy-ext",
      name: "Proxy Test Plugin",
      version: "1.0.0",
      entry: "index.cjs",
      namespace: "prx",
      sdkVersion: "^0.2.0",
      targets: ["desktop"],
      permissions: [],
    }))
    await fs.writeFile(path.join(pluginDir, "index.cjs"), [
      '"use strict"',
      "module.exports = (sdk) => sdk.definePlugin({",
      '  group: "Proxy",',
      "  triggers: {",
      '    "prx-tick": (item, ctx) => {',
      '      ctx.updateStatus({ state: "watching", detail: "proxied-ok" })',
      '      setTimeout(() => { if (!ctx.signal.aborted) ctx.fire({ msg: "hello-proxy" }) }, 15)',
      "    },",
      "  },",
      "  nodes: [{",
      '    id: "prx.tick",',
      '    label: "代理触发器",',
      "    entry: true,",
      '    trigger: { kind: "prx-tick" },',
      '    mode: "action",',
      "    inputs: [],",
      '    outputs: [sdk.pin("done", "完成", "Exec")],',
      "    fileImport: {",
      '      field: "payload",',
      '      matchJson: (data) => data && data.__prx === true ? { name: "ImportedPrx", config: { payload: data } } : null,',
      "    },",
      '    async run() { return { outputs: {}, next: "done" } },',
      "  }],",
      "})",
    ].join("\n"))

    const host = createPluginHost({ getPluginDirs: () => [root] })
    try {
      await host.reload({ allowExternal: false, trustedIds: ["proxy-ext"], disabledIds: [] })
      const reg = host.getRegistry()
      const spec = reg.nodes.get("prx.tick")
      assert.equal(typeof spec.fileImport?.matchJson, "function")
      const matched = await spec.fileImport.matchJson({ __prx: true }, "sample.json")
      assert.equal(matched?.name, "ImportedPrx")

      const driver = reg.triggerDrivers.get("prx-tick")
      assert.equal(typeof driver, "function")
      const abort = new AbortController()
      const fired = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout waiting for proxied trigger")), 3000)
        void driver(
          { nodeId: "t1", typeId: "prx.tick", kind: "prx-tick", label: "代理触发器", config: {} },
          {
            workspace: root,
            signal: abort.signal,
            updateStatus: () => {},
            log: () => {},
            fire: (payload) => { clearTimeout(timer); resolve(payload) },
          },
        ).catch(reject)
      })
      abort.abort()
      assert.equal(fired.msg, "hello-proxy")
    } finally {
      await host.dispose()
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
