"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fsSync = require("node:fs")
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const {
  SDK_VERSION,
  satisfiesSemver,
  validateManifest,
  validatePluginDefinition,
  sanitizeOutputPreview,
} = require("../sdk/plugin.cjs")
const { autoLayout } = require("../sdk/layout.js")
const { compileBlueprintScript } = require("../sdk/bp-script.cjs")
const { compileDocument } = require("../core/document.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { loadExternalPlugins, discoverExternalPlugins, verifyExternalPlugin } = require("../host/plugin-loader.cjs")
const { createServices } = require("../host/services.cjs")
const { createDocuments } = require("../desktop/documents.cjs")
const { createSettingsStore } = require("../desktop/settings.cjs")

const samplePluginsRoot = path.join(__dirname, "fixtures/plugins")
const samplePluginDir = path.join(samplePluginsRoot, "arch-area-sample")
const sampleArchSource = fsSync.readFileSync(path.join(__dirname, "fixtures/arch-room-area.bp.js"), "utf8")
const sampleArchBlueprint = compileBlueprintScript(sampleArchSource, createRegistry(), { allowMissingPlugins: true })

test("SDK SemVer range checker and strict manifest validator enforce contract and namespaces", () => {
  assert.equal(satisfiesSemver("0.2.0", "^0.2.0"), true)
  assert.equal(satisfiesSemver("0.2.5", "^0.2.0"), true)
  assert.equal(satisfiesSemver("0.3.0", "^0.2.0"), false)
  assert.equal(satisfiesSemver("1.4.0", ">=1.2.0 <2.0.0"), true)
  assert.equal(satisfiesSemver("2.0.0", ">=1.2.0 <2.0.0"), false)

  const ok = validateManifest({
    id: "arch-bim",
    name: "BIM 工具包",
    version: "1.0.0",
    entry: "index.cjs",
    namespace: "arch",
    sdkVersion: "^" + SDK_VERSION,
    permissions: ["fs", "ui"],
    targets: ["desktop", "cli"],
    repository: "https://github.com/example/arch-bim",
  }, { strict: true })
  assert.equal(ok.ok, true)
  assert.equal(ok.errors.length, 0)

  const badReserved = validateManifest({
    id: "hijack",
    name: "Hijack",
    version: "1.0.0",
    entry: "index.cjs",
    namespace: "flow",
    permissions: ["root"],
    sdkVersion: "^9.0.0",
  }, { strict: true })
  assert.equal(badReserved.ok, false)
  assert.ok(badReserved.errors.some((e) => e.includes("保留命名空间")))
  assert.ok(badReserved.errors.some((e) => e.includes("未知权限")))
  assert.ok(badReserved.errors.some((e) => e.includes("SDK")))

  // trigger and code are reserved; spine and comfy are decoupled and available for external plugins
  for (const ns of ["trigger", "code"]) {
    const res = validateManifest({ id: "bad-" + ns, name: "Bad", version: "1.0.0", entry: "index.cjs", namespace: ns }, { strict: true })
    assert.equal(res.ok, false, ns + " must be reserved")
  }
  const spineManifest = validateManifest({
    id: "spine-viewer", name: "Spine", version: "1.0.0", entry: "index.cjs", namespace: "spine", sdkVersion: "^" + SDK_VERSION, permissions: ["fs", "ui"],
  }, { strict: true })
  assert.equal(spineManifest.ok, true)
  const comfyManifest = validateManifest({
    id: "comfy-workflow", name: "ComfyUI", version: "1.0.0", entry: "index.cjs", namespace: "comfy", sdkVersion: "^" + SDK_VERSION, permissions: ["network", "fs"],
  }, { strict: true })
  assert.equal(comfyManifest.ok, true)
})

test("reference industry plugin passes strict verification, loads via injected SDK, and emits sandbox preview", async () => {
  const report = verifyExternalPlugin(samplePluginDir)
  assert.equal(report.ok, true, "Expected sample plugin to pass: " + report.errors.join("; "))
  assert.deepEqual(report.nodeIds, ["arch.room-area"])
  assert.deepEqual(report.typeIds, ["arch.RoomSpec"])
  assert.equal(report.warnings.length, 0)

  const loaded = loadExternalPlugins([samplePluginsRoot], { target: "cli" })
  assert.ok(loaded.plugins.some((p) => p.meta?.id === "arch-area-sample"))
  assert.equal(loaded.errors.length, 0)

  const registry = createRegistry(loaded.plugins, { isolateExternal: true })
  assert.doesNotThrow(() => structuredClone(registry.catalog()))
  assert.ok(registry.nodes.has("arch.room-area"))
  assert.ok(registry.types.has("arch.RoomSpec"))

  const compiled = compileDocument({
    ...sampleArchBlueprint,
    plugins: undefined,
  }, registry)
  assert.equal(compiled.doc.plugins.length, 1)
  assert.equal(compiled.doc.plugins[0].id, "arch-area-sample")
  assert.deepEqual(compiled.doc.plugins[0].nodeTypes, ["arch.room-area"])

  const events = []
  await runBlueprint(compiled.doc, {
    registry,
    services: createServices({ demo: true }),
    onEvent: (event) => events.push(event),
  })
  const logEvent = events.find((e) => e.type === "log" && e.message.includes("15.12"))
  assert.ok(logEvent, "Expected calculated room area log")
  const roomDone = events.find((e) => e.type === "node" && e.nodeId === "room" && e.state?.phase === "completed")
  assert.equal(roomDone?.state?.outputPreview?.kind, "sandbox-html")
  assert.match(roomDone?.state?.outputPreview?.html ?? "", /<svg/)

  assert.equal(sanitizeOutputPreview({ kind: "sandbox-html", html: "x".repeat(200 * 1024) }), null)
  assert.equal(sanitizeOutputPreview({ kind: "unknown", html: "<p>hi</p>" }), null)
  assert.equal(sanitizeOutputPreview({ kind: "sandbox-html", html: "<p>ok</p>", height: 999 }).height, 520)
})

test("missing external plugin degrades gracefully in editor open/save/diagnose/layout while blocking execution", async () => {
  const baseRegistry = createRegistry()

  assert.throws(
    () => compileDocument(sampleArchBlueprint, baseRegistry),
    /建筑空间算量示例.*github\.com\/example\/bp-plugin-arch-area-sample/,
  )

  const tolerant = compileDocument(sampleArchBlueprint, baseRegistry, { allowMissingPlugins: true })
  assert.equal(tolerant.missingNodes.length, 1)
  assert.equal(tolerant.missingNodes[0].typeId, "arch.room-area")
  assert.equal(tolerant.missingPlugins[0].id, "arch-area-sample")
  assert.equal(tolerant.doc.nodes.find((n) => n.id === "room").config.width, 4.2)
  assert.equal(tolerant.doc.edges.length, 2)
  assert.equal(tolerant.doc.plugins[0].id, "arch-area-sample")

  const issues = diagnoseDocument(sampleArchBlueprint, baseRegistry)
  const missingIssue = issues.find((item) => item.code === "missing-plugin")
  assert.ok(missingIssue)
  assert.equal(missingIssue.nodeId, "room")
  assert.equal(missingIssue.plugin?.id, "arch-area-sample")

  const layout = autoLayout(tolerant.doc, baseRegistry.nodes)
  assert.equal(layout.positions.size, 3)

  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-test-missing-"))
  try {
    const file = path.join(root, "arch.bp.js")
    const locFile = path.join(root, "locations.json")
    await fs.writeFile(file, sampleArchSource)
    let activeRegistry = baseRegistry
    const docs = createDocuments({ file: locFile, getRegistry: () => activeRegistry })
    const tabId = randomUUID()
    const opened = await docs.openPath(tabId, file)
    assert.equal(opened.doc.nodes.find((n) => n.id === "room").config.roomName, "主卧")
    opened.doc.name = "已评审的建筑蓝图"
    await docs.save(tabId, opened.doc)
    const savedText = await fs.readFile(file, "utf8")
    assert.match(savedText, /^export default workflow\("已评审的建筑蓝图"/)
    const saved = compileBlueprintScript(savedText, baseRegistry, { allowMissingPlugins: true })
    assert.equal(saved.name, "已评审的建筑蓝图")
    assert.equal(saved.nodes.find((n) => n.id === "room").config.width, 4.2)
    assert.equal(saved.edges.length, 2)
    assert.equal(saved.plugins[0].id, "arch-area-sample")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("opening a blueprint with a missing plugin preserves its connected custom inputs", async () => {
  const registry = createRegistry()
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-test-missing-pins-"))
  try {
    const file = path.join(root, "matting.bp.js")
    await fs.writeFile(file, `export default workflow("抠图", (bp) => {
      const source = bp.readImage("读取原图", { filename: "source.png" })
      const matte = bp.node("comfy.workflow", "抠图", {
        custom: [{ id: "img", label: "输入图片", type: "Image", required: true, multiple: false }],
        img: source.image,
      })
      bp.saveImage("保存透明图", { image: matte.image, path: "result.png" })
    })`)
    const docs = createDocuments({ file: path.join(root, "locations.json"), registry })
    const tabId = randomUUID()
    const opened = await docs.openPath(tabId, file)
    const compiled = compileDocument(opened.doc, registry, { allowMissingPlugins: true })
    assert.equal(compiled.missingNodes.length, 1)
    assert.deepEqual(compiled.nodes.get("matte").ports.in.map(({ id, type, label }) => [id, type, label]), [
      ["in", "Exec", "in"],
      ["img", "Image", "输入图片"],
    ])
    assert.equal(compiled.inputEdges.get("matte\0img").length, 1)
    assert.throws(() => compileDocument(opened.doc, registry), /找不到节点插件：comfy\.workflow/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("trust policy enforces restricted mode by default and isolates colliding or unsafe plugins", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-test-policy-"))
  try {
    const pluginsDir = path.join(root, "plugins")
    const goodDir = path.join(pluginsDir, "safe-pack")
    const collideDir = path.join(pluginsDir, "collide-pack")
    const unsafeDir = path.join(pluginsDir, "unsafe-pack")
    await fs.mkdir(goodDir, { recursive: true })
    await fs.mkdir(collideDir, { recursive: true })
    await fs.mkdir(unsafeDir, { recursive: true })

    const marker = path.join(root, "executed.flag")
    await fs.writeFile(path.join(goodDir, "manifest.json"), JSON.stringify({
      id: "safe-pack", name: "Safe Pack", version: "1.0.0", entry: "index.cjs",
      namespace: "safe", sdkVersion: "^0.2.0", permissions: ["fs"], targets: ["desktop", "cli"],
    }))
    await fs.writeFile(path.join(goodDir, "index.cjs"),
      'const fs = require("node:fs")\n'
      + 'fs.writeFileSync(' + JSON.stringify(marker) + ', "ran")\n'
      + 'module.exports = (sdk) => sdk.definePlugin({ group: "安全包", nodes: [{ id: "safe.ping", label: "Ping", mode: "pure", outputs: [sdk.pin("ok", "结果", "Text")], async run() { return { outputs: { ok: "pong" } } } }] })\n')

    await fs.writeFile(path.join(collideDir, "manifest.json"), JSON.stringify({
      id: "collide-pack", name: "Collide", version: "1.0.0", entry: "index.cjs",
      namespace: "safe", sdkVersion: "^0.2.0", permissions: [], targets: ["desktop", "cli"],
    }))
    await fs.writeFile(path.join(collideDir, "index.cjs"),
      'module.exports = (sdk) => sdk.definePlugin({ group: "冲突包", nodes: [{ id: "safe.ping", label: "Dup", mode: "pure", outputs: [sdk.pin("ok", "结果", "Text")], async run() { return { outputs: { ok: "dup" } } } }] })\n')

    await fs.writeFile(path.join(unsafeDir, "manifest.json"), JSON.stringify({
      id: "unsafe-pack", name: "Unsafe", version: "1.0.0", entry: "index.cjs",
      namespace: "unsafe", sdkVersion: "^0.2.0", permissions: [], targets: ["desktop", "cli"],
    }))
    await fs.writeFile(path.join(unsafeDir, "index.cjs"),
      'const cp = require("node:child_process")\n'
      + 'module.exports = (sdk) => sdk.definePlugin({ group: "危险包", nodes: [{ id: "wrong.id", label: "Bad", mode: "pure", async run() { eval("1+1"); return { outputs: {} } } }] })\n')

    // Restricted mode: discovers metadata WITHOUT executing plugin JS
    const restricted = loadExternalPlugins([pluginsDir], {
      target: "desktop",
      trustPolicy: { allowExternal: false, trustedIds: [], disabledIds: [] },
    })
    assert.equal(restricted.plugins.length, 0)
    assert.equal(restricted.entries.every((e) => e.status === "untrusted"), true)
    await assert.rejects(fs.access(marker))

    // Explicit trust loads safe-pack only, disabledIds blocks it again
    const trusted = loadExternalPlugins([pluginsDir], {
      target: "desktop",
      trustPolicy: { allowExternal: false, trustedIds: ["safe-pack", "collide-pack"], disabledIds: [] },
    })
    assert.equal(trusted.plugins.length, 2)
    assert.equal(await fs.readFile(marker, "utf8"), "ran")

    // Registry isolates duplicate node ID from collide-pack without crashing
    const reg = createRegistry(trusted.plugins, { isolateExternal: true, pluginErrors: trusted.errors })
    assert.ok(reg.nodes.has("safe.ping"))
    assert.ok(reg.pluginErrors.some((err) => err.message.includes("节点已注册")))

    const disabled = loadExternalPlugins([pluginsDir], {
      target: "desktop",
      trustPolicy: { allowExternal: true, trustedIds: [], disabledIds: ["safe-pack", "collide-pack", "unsafe-pack"] },
    })
    assert.equal(disabled.plugins.length, 0)
    assert.equal(disabled.entries.every((e) => e.status === "disabled"), true)

    // Security verifier catches eval and undeclared child_process BEFORE executing unsafe JS
    const unsafeReport = verifyExternalPlugin(unsafeDir)
    assert.equal(unsafeReport.ok, false)
    assert.ok(unsafeReport.errors.some((e) => e.includes("eval")))
    assert.ok(unsafeReport.errors.some((e) => e.includes("child_process")))

    // Namespace mismatch is verified cleanly on a safe plugin without executing unsafe code
    const wrongNsDir = path.join(pluginsDir, "wrong-ns-pack")
    await fs.mkdir(wrongNsDir, { recursive: true })
    await fs.writeFile(path.join(wrongNsDir, "manifest.json"), JSON.stringify({
      id: "wrong-ns-pack", name: "错命名空间包", version: "1.0.0", namespace: "wrongns",
      sdkVersion: "^0.2.0", permissions: [], entry: "index.cjs",
    }))
    await fs.writeFile(path.join(wrongNsDir, "index.cjs"),
      'module.exports = (sdk) => sdk.definePlugin({ group: "错命名空间", nodes: [{ id: "other.id", label: "Other", mode: "pure", async run() { return { outputs: {} } } }] })\n')
    const wrongNsReport = verifyExternalPlugin(wrongNsDir)
    assert.equal(wrongNsReport.ok, false)
    assert.ok(wrongNsReport.errors.some((e) => e.includes("命名空间")))
    await fs.rm(wrongNsDir, { recursive: true, force: true })

    // Discover API never loads JS
    const disc = discoverExternalPlugins([pluginsDir])
    assert.equal(disc.discovered.length, 3)

    // Settings store persists plugin trust policy cleanly
    const settingsFile = path.join(root, "settings.json")
    const store = createSettingsStore({ file: settingsFile })
    await store.restore()
    assert.equal(store.getPublic().plugins.allowExternal, false)
    await store.update({ plugins: { allowExternal: true, trustedIds: ["safe-pack"], disabledIds: ["unsafe-pack"] } })
    const reloaded = createSettingsStore({ file: settingsFile })
    await reloaded.restore()
    assert.deepEqual(reloaded.getPublic().plugins, {
      allowExternal: true,
      trustedIds: ["safe-pack"],
      disabledIds: ["unsafe-pack"],
    })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("Runtime permission scoping enforces manifest.permissions and isolates declarative pluginConfig & secrets", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-test-perms-"))
  try {
    const pluginsDir = path.join(root, "plugins")
    const noPermDir = path.join(pluginsDir, "no-perm")
    const fsSecretDir = path.join(pluginsDir, "fs-secret")
    await fs.mkdir(noPermDir, { recursive: true })
    await fs.mkdir(fsSecretDir, { recursive: true })
    await fs.writeFile(path.join(root, "hello.txt"), "secret-file-body", "utf8")

    await fs.writeFile(path.join(noPermDir, "manifest.json"), JSON.stringify({
      id: "no-perm", name: "No Perm", version: "1.0.0", entry: "index.cjs",
      namespace: "noperm", sdkVersion: "^0.2.0", permissions: [], targets: ["desktop", "cli"],
    }))
    await fs.writeFile(path.join(noPermDir, "index.cjs"), [
      "module.exports = (sdk) => sdk.definePlugin({",
      "  group: '无权限包',",
      "  nodes: [{",
      "    id: 'noperm.probe', label: 'Probe', mode: 'pure',",
      "    outputs: [sdk.pin('res', '结果', 'JSON')],",
      "    async run(ctx) {",
      "      const blocked = {}",
      "      for (const key of ['readText', 'http', 'exec', 'agents', 'pluginConfigs']) {",
      "        try {",
      "          const member = ctx.services[key]",
      "          if (typeof member === 'function') await member()",
      "          blocked[key] = false",
      "        } catch (e) { blocked[key] = e.message }",
      "      }",
      "      return { outputs: { res: { blocked, ownConfig: ctx.pluginConfig } } }",
      "    },",
      "  }],",
      "})",
    ].join("\n"))

    await fs.writeFile(path.join(fsSecretDir, "manifest.json"), JSON.stringify({
      id: "fs-secret", name: "FS Secret", version: "1.0.0", entry: "index.cjs",
      namespace: "fssec", sdkVersion: "^0.2.0", permissions: ["fs"], targets: ["desktop", "cli"],
    }))
    await fs.writeFile(path.join(fsSecretDir, "index.cjs"), [
      "module.exports = (sdk) => sdk.definePlugin({",
      "  group: '有FS权限包',",
      "  settings: [",
      "    { id: 'baseUrl', label: '服务地址', default: 'https://default.local' },",
      "    { id: 'apiToken', label: 'API 令牌', secret: true },",
      "  ],",
      "  nodes: [{",
      "    id: 'fssec.read', label: 'Read', mode: 'pure',",
      "    outputs: [sdk.pin('res', '结果', 'JSON')],",
      "    async run(ctx) {",
      "      const text = await ctx.services.readText('hello.txt')",
      "      let httpBlocked = false",
      "      try { await ctx.services.http({ url: 'http://127.0.0.1' }) } catch { httpBlocked = true }",
      "      return { outputs: { res: { text, httpBlocked, cfg: ctx.pluginConfig } } }",
      "    },",
      "  }],",
      "})",
    ].join("\n"))

    const loaded = loadExternalPlugins([pluginsDir], { target: "cli" })
    assert.equal(loaded.errors.length, 0)
    const registry = createRegistry(loaded.plugins, { isolateExternal: true })

    // Settings store encrypts secret plugin setting & masks it from getPublic()
    const settingsFile = path.join(root, "settings.json")
    const store = createSettingsStore({ file: settingsFile, getPluginSettingSchemas: () => registry.pluginSettingSchemas() })
    await store.restore()
    await store.update({
      pluginConfigs: {
        "fs-secret": { baseUrl: "https://erp.internal", apiToken: "tok-super-secret" },
      },
    })
    const uiPublic = store.getPublic()
    assert.equal(uiPublic.pluginConfigs["fs-secret"].baseUrl, "https://erp.internal")
    assert.equal(uiPublic.pluginConfigs["fs-secret"].apiToken, undefined)
    assert.equal(uiPublic.pluginConfigSecrets["fs-secret"].apiToken, true)

    const store2 = createSettingsStore({ file: settingsFile, getPluginSettingSchemas: () => registry.pluginSettingSchemas() })
    await store2.restore()
    const runtimeSettings = store2.getRuntime()
    assert.equal(runtimeSettings.pluginConfigs["fs-secret"].apiToken, "tok-super-secret")

    const services = createServices({ root, settings: runtimeSettings })
    const results = new Map()
    await runBlueprint({
      formatVersion: 1,
      name: "perm-test",
      variables: [],
      nodes: [
        { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {} },
        { id: "np", typeId: "noperm.probe", version: 1, x: 100, y: 0, config: {} },
        { id: "fs", typeId: "fssec.read", version: 1, x: 100, y: 120, config: {} },
        { id: "log1", typeId: "debug.log", version: 1, x: 300, y: 0, config: { label: "np" } },
        { id: "log2", typeId: "debug.log", version: 1, x: 300, y: 120, config: { label: "fs" } },
      ],
      edges: [
        { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "log1", pinId: "in" } },
        { from: { nodeId: "np", pinId: "res" }, to: { nodeId: "log1", pinId: "value" } },
        { from: { nodeId: "log1", pinId: "done" }, to: { nodeId: "log2", pinId: "in" } },
        { from: { nodeId: "fs", pinId: "res" }, to: { nodeId: "log2", pinId: "value" } },
      ],
    }, {
      registry,
      services,
      captureInputs: true,
      onEvent: (e) => {
        if (e.type === "node" && e.state?.replaySnapshot?.outputValues?.res) {
          results.set(e.nodeId, e.state.replaySnapshot.outputValues.res)
        }
      },
    })

    const npOut = results.get("np")
    for (const key of ["readText", "http", "exec", "agents", "pluginConfigs"]) {
      assert.match(String(npOut.blocked[key]), /权限拦截/, "no-perm plugin must be blocked from " + key)
    }
    assert.deepEqual(npOut.ownConfig, {}, "no-perm plugin must NOT see another plugin's pluginConfig")

    const fsOut = results.get("fs")
    assert.equal(fsOut.text, "secret-file-body")
    assert.equal(fsOut.httpBlocked, true)
    assert.deepEqual(fsOut.cfg, { baseUrl: "https://erp.internal", apiToken: "tok-super-secret" })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("desktop/plugin-host isolates external plugins in worker_threads, rejects electron/web-node:* violations, and verifies standalone spine-viewer", async () => {
  const { threadId: mainThreadId } = require("node:worker_threads")
  const { createPluginHost } = require("../desktop/plugin-host.cjs")

  // 1. Standalone examples/plugins/spine-viewer passes strict plugin verification and runs cleanly
  const spineDir = path.join(__dirname, "..", "examples/plugins/spine-viewer")
  const spineReport = verifyExternalPlugin(spineDir)
  assert.equal(spineReport.ok, true, "spine-viewer example should pass strict verify: " + spineReport.errors.join("; "))
  assert.deepEqual(spineReport.nodeIds, ["spine.viewer-4.1", "spine.export-from-3d", "spine.preview"])

  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-test-host-"))
  try {
    // 2. Audit rejects require("electron") and node:* when targets includes "web"
    const electronBadDir = path.join(root, "bad-electron")
    const webNodeBadDir = path.join(root, "bad-web-node")
    await fs.mkdir(electronBadDir, { recursive: true })
    await fs.mkdir(webNodeBadDir, { recursive: true })

    await fs.writeFile(path.join(electronBadDir, "manifest.json"), JSON.stringify({
      id: "bad-electron", name: "Bad Electron", version: "1.0.0", entry: "index.cjs",
      namespace: "badelec", sdkVersion: "^0.2.0", permissions: [], targets: ["desktop"],
    }))
    await fs.writeFile(path.join(electronBadDir, "index.cjs"),
      'const { app } = require("electron")\nmodule.exports = (sdk) => sdk.definePlugin({ group: "Bad", nodes: [{ id: "badelec.x", label: "X", mode: "pure", async run() { return { outputs: {} } } }] })\n')
    const elecReport = verifyExternalPlugin(electronBadDir)
    assert.equal(elecReport.ok, false)
    assert.ok(elecReport.errors.some((e) => e.includes("electron")))

    await fs.writeFile(path.join(webNodeBadDir, "manifest.json"), JSON.stringify({
      id: "bad-web-node", name: "Bad Web", version: "1.0.0", entry: "index.cjs",
      namespace: "badweb", sdkVersion: "^0.2.0", permissions: ["fs"], targets: ["desktop", "web"],
    }))
    await fs.writeFile(path.join(webNodeBadDir, "index.cjs"),
      'const fs = require("node:fs")\nmodule.exports = (sdk) => sdk.definePlugin({ group: "Bad", nodes: [{ id: "badweb.x", label: "X", mode: "pure", async run() { return { outputs: {} } } }] })\n')
    const webNodeReport = verifyExternalPlugin(webNodeBadDir)
    assert.equal(webNodeReport.ok, false)
    assert.ok(webNodeReport.errors.some((e) => e.includes("web") && e.includes("node:")))

    // 3. createPluginHost loads samplePluginsRoot in an isolated worker_thread (never mainThread)
    const host = createPluginHost({ getPluginDirs: () => [samplePluginsRoot] })
    try {
      const restricted = await host.reload({ allowExternal: false, trustedIds: [], disabledIds: [] })
      assert.equal(restricted.threadId, null)
      assert.equal(host.getRegistry().nodes.has("arch.room-area"), false)

      const loaded = await host.reload({ allowExternal: false, trustedIds: ["arch-area-sample"], disabledIds: [] })
      assert.ok(Number.isInteger(loaded.threadId) && loaded.threadId !== mainThreadId, "external plugins must run in a separate worker_thread")
      assert.equal(host.getRegistry().nodes.has("arch.room-area"), true)

      const status = host.buildStatus({ allowExternal: false, trustedIds: ["arch-area-sample"], disabledIds: [] })
      assert.equal(status.isolated, true)
      assert.equal(status.workerThreadId, loaded.threadId)

      const diag = await host.diagnose(sampleArchBlueprint)
      assert.deepEqual(diag, [])
    } finally {
      await host.dispose()
    }

    // 4. validatePluginDefinition rejects malformed probes & plugin-worker denies fetch without network permission
    const badProbes = validatePluginDefinition(
      { group: "P", probes: [{ id: "p1", label: "Test", run: "not-a-fn" }], nodes: [] },
      { namespace: "p", namespaceEnforced: true },
      { strict: true },
    )
    assert.equal(badProbes.ok, false)
    assert.ok(badProbes.errors.some((e) => e.includes("probes") || e.includes("探测项")))

    const noNetDir = path.join(root, "no-net-probe")
    await fs.mkdir(noNetDir, { recursive: true })
    await fs.writeFile(path.join(noNetDir, "manifest.json"), JSON.stringify({
      id: "no-net-probe", name: "NoNet", version: "1.0.0", entry: "index.cjs",
      namespace: "nonet", sdkVersion: "^0.2.0", permissions: [], targets: ["desktop"],
    }))
    await fs.writeFile(path.join(noNetDir, "index.cjs"), [
      '"use strict"',
      'module.exports = (sdk) => sdk.definePlugin({',
      '  group: "NoNet",',
      '  probes: [{ id: "ping", label: "Ping", async run(_cfg, { fetch }) { await fetch("http://127.0.0.1:1"); return { ok: true } } }],',
      '  nodes: [{ id: "nonet.x", label: "X", mode: "pure", async run() { return { outputs: {} } } }],',
      '})',
    ].join("\n"))
    const noNetHost = createPluginHost({ getPluginDirs: () => [root] })
    try {
      await noNetHost.reload({ allowExternal: false, trustedIds: ["no-net-probe"], disabledIds: [] })
      const probeRes = await noNetHost.probePlugin("no-net-probe", "ping", {})
      assert.equal(probeRes.ok, false)
      assert.match(probeRes.message, /权限拦截/)
    } finally {
      await noNetHost.dispose()
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
