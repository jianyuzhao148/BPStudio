"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const {
  SDK_VERSION,
  satisfiesSemver,
  validateManifest,
  sanitizeOutputPreview,
} = require("../sdk/plugin.cjs")
const { autoLayout } = require("../sdk/layout.js")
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
const sampleArchBlueprint = require("./fixtures/arch-room-area.blueprint.json")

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
    const file = path.join(root, "arch.blueprint.json")
    const locFile = path.join(root, "locations.json")
    await fs.writeFile(file, JSON.stringify(sampleArchBlueprint, null, 2))
    let activeRegistry = baseRegistry
    const docs = createDocuments({ file: locFile, getRegistry: () => activeRegistry })
    const tabId = randomUUID()
    const opened = await docs.openPath(tabId, file)
    assert.equal(opened.doc.nodes.find((n) => n.id === "room").config.roomName, "主卧")
    opened.doc.name = "已评审的建筑蓝图"
    await docs.save(tabId, opened.doc)
    const saved = JSON.parse(await fs.readFile(file, "utf8"))
    assert.equal(saved.name, "已评审的建筑蓝图")
    assert.equal(saved.nodes.find((n) => n.id === "room").config.width, 4.2)
    assert.equal(saved.edges.length, 2)
    assert.equal(saved.plugins[0].id, "arch-area-sample")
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

    // Security verifier catches eval, undeclared child_process, and namespace mismatch
    const unsafeReport = verifyExternalPlugin(unsafeDir)
    assert.equal(unsafeReport.ok, false)
    assert.ok(unsafeReport.errors.some((e) => e.includes("eval")))
    assert.ok(unsafeReport.errors.some((e) => e.includes("child_process")))
    assert.ok(unsafeReport.errors.some((e) => e.includes("命名空间")))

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
