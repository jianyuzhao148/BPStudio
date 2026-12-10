"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fsSync = require("node:fs")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const { createDocuments } = require("../desktop/documents.cjs")
const { createBlueprintFileWatcher } = require("../desktop/file-watcher.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { atomicWriteFile } = require("../host/atomic-write.cjs")
const { compileBlueprintScript, decompileBlueprintToScript } = require("../sdk/bp-script.cjs")

const sampleSource = fsSync.readFileSync(path.join(__dirname, "fixtures/variables.bp.js"), "utf8")
const registry = createRegistry()
const sampleDoc = compileBlueprintScript(sampleSource, registry)

function makeVariantSource(name, defaultValue = "默认") {
  const doc = structuredClone(sampleDoc)
  doc.name = name
  if (doc.variables?.[0]) doc.variables[0].defaultValue = defaultValue
  return decompileBlueprintToScript(doc, registry, { includeMeta: true })
}

function waitFor(predicate, timeoutMs = 4000, stepMs = 25) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const tick = () => {
      try {
        const value = predicate()
        if (value) { resolve(value); return }
      } catch (error) {
        reject(error)
        return
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error("等待外部文件监听事件超时 (" + timeoutMs + "ms)"))
        return
      }
      setTimeout(tick, stepMs)
    }
    tick()
  })
}

test("blueprint file watcher live-detects direct write, atomic rename, suppresses self-saves, and cleans up handles", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bpstudio-watch-"))
  const locFile = path.join(root, "locations.json")
  const fileA = path.join(root, "alpha.bp.js")
  const fileB = path.join(root, "beta.bp.js")
  const tabA = randomUUID()
  const tabB = randomUUID()
  let watcher
  try {
    await fs.writeFile(fileA, makeVariantSource("初始蓝图", "v1"), "utf8")
    await fs.writeFile(fileB, makeVariantSource("第二张蓝图", "b1"), "utf8")

    const documents = createDocuments({ file: locFile, registry })
    const events = []
    watcher = createBlueprintFileWatcher({
      documents,
      onChange: (event) => events.push(event),
      debounceMs: 60,
      retryDelayMs: 40,
      maxRetries: 3,
      pollIntervalMs: 0, // Pure fs.watch test — proves real-time OS watch works without polling!
    })

    const openedA = await documents.openPath(tabA, fileA)
    const openedB = await documents.openPath(tabB, fileB)
    assert.equal(openedA.doc.name, "初始蓝图")
    assert.equal(openedB.doc.name, "第二张蓝图")
    assert.equal(watcher.watchedDirCount(), 1, "同目录多个标签应共享同一个目录 watcher")
    assert.equal(watcher.watchedTabCount(), 2)

    // 1. Direct external writeFile modification
    await fs.writeFile(fileA, makeVariantSource("外部直接修改", "v2"), "utf8")
    const ev1 = await waitFor(() => events.find((e) => e.tabId === tabA && e.kind === "modified" && e.doc.name === "外部直接修改"))
    assert.equal(ev1.doc.variables[0].defaultValue, "v2")
    assert.ok(ev1.digest)
    assert.equal(await watcher.acknowledge(tabA, ev1.digest, ev1.revision), true)

    // Out-of-order stale acknowledge must be rejected
    assert.equal(await watcher.acknowledge(tabA, openedA.digest, ev1.revision - 1), false)

    // 2. External atomicWriteFile (temp + rename) modification
    await atomicWriteFile(fileA, makeVariantSource("外部原子重命名修改", "v3"), { prefix: ".ext-" })
    const ev2 = await waitFor(() => events.find((e) => e.tabId === tabA && e.kind === "modified" && e.doc.name === "外部原子重命名修改"))
    assert.equal(ev2.doc.variables[0].defaultValue, "v3")
    assert.equal(await watcher.acknowledge(tabA, ev2.digest, ev2.revision), true)

    // 3. Self-save via documents.save() must NOT emit spurious external-change events
    const countBeforeSelfSave = events.length
    const editedDoc = structuredClone(ev2.doc)
    editedDoc.name = "编辑器内部保存"
    editedDoc.variables[0].defaultValue = "v4"
    await documents.save(tabA, editedDoc)
    await new Promise((resolve) => setTimeout(resolve, 260))
    assert.equal(events.length, countBeforeSelfSave, "编辑器自身保存不应触发外部修改事件")

    // 4. Forgetting tabs releases directory watcher cleanly
    await documents.forget(tabA)
    assert.equal(watcher.watchedTabCount(), 1)
    assert.equal(watcher.watchedDirCount(), 1)
    await documents.forget(tabB)
    assert.equal(watcher.watchedTabCount(), 0)
    assert.equal(watcher.watchedDirCount(), 0)
  } finally {
    watcher?.dispose()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("watcher handles external syntax errors, recovery, deletion, revert, force-save, reload, and startup sync", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bpstudio-watch-edge-"))
  const locFile = path.join(root, "locations.json")
  const fileA = path.join(root, "workflow.bp.js")
  const tabA = randomUUID()
  let watcher
  let watcher2
  try {
    const v1Text = makeVariantSource("版本一", "v1")
    await fs.writeFile(fileA, v1Text, "utf8")

    const documents = createDocuments({ file: locFile, registry })
    const events = []
    watcher = createBlueprintFileWatcher({
      documents,
      onChange: (event) => events.push(event),
      debounceMs: 50,
      retryDelayMs: 30,
      maxRetries: 2,
      pollIntervalMs: 0,
    })

    const opened = await documents.openPath(tabA, fileA)

    // 1. External syntax error emits kind: "error" without corrupting baseline digest
    await fs.writeFile(fileA, "export default workflow(broken syntax {{{", "utf8")
    const errEv = await waitFor(() => events.find((e) => e.tabId === tabA && e.kind === "error"))
    assert.ok(errEv.message.length > 0)
    assert.equal(documents.location(tabA).digest, opened.digest)

    // 2. Fixing the file back to original content emits kind: "reverted"
    await fs.writeFile(fileA, v1Text, "utf8")
    const revEv = await waitFor(() => events.find((e) => e.tabId === tabA && e.kind === "reverted"))
    assert.equal(revEv.digest, opened.digest)

    // 3. External deletion emits kind: "deleted"; force save restores it to disk
    await fs.unlink(fileA)
    const delEv = await waitFor(() => events.find((e) => e.tabId === tabA && e.kind === "deleted"))
    assert.equal(delEv.file, opened.file)

    await assert.rejects(documents.save(tabA, opened.doc), /外部改动/)
    const restored = await documents.save(tabA, opened.doc, false, { force: true })
    assert.equal(restored.file, opened.file)
    assert.ok(fsSync.existsSync(fileA))

    // 4. External modification while tab is dirty: normal save rejects, openPath flags externallyModified, reload updates digest
    await fs.writeFile(fileA, makeVariantSource("外部新版", "v5"), "utf8")
    const modEv = await waitFor(() => events.find((e) => e.tabId === tabA && e.kind === "modified" && e.doc.name === "外部新版"))
    assert.equal(modEv.doc.name, "外部新版")
    await assert.rejects(documents.save(tabA, opened.doc), /外部改动/)

    const reopened = await documents.openPath(randomUUID(), fileA)
    assert.equal(reopened.tabId, tabA)
    assert.equal(reopened.alreadyOpen, true)
    assert.equal(reopened.externallyModified, true)
    assert.equal(reopened.doc.name, "外部新版")

    const reloaded = await documents.reload(tabA)
    assert.equal(reloaded.ok, true)
    assert.equal(reloaded.doc.name, "外部新版")
    assert.equal(documents.location(tabA).digest, modEv.digest)

    // 5. Simulate app restart: file changes while BP Studio is closed -> syncTabFiles detects it on startup
    watcher.dispose()
    watcher = null
    await fs.writeFile(fileA, makeVariantSource("离线外部修改", "v6"), "utf8")

    const docsAfterRestart = createDocuments({ file: locFile, registry })
    await docsAfterRestart.restore()
    watcher2 = createBlueprintFileWatcher({
      documents: docsAfterRestart,
      onChange: () => {},
      debounceMs: 50,
      pollIntervalMs: 0,
    })
    const initialEvents = await watcher2.syncTabFiles([tabA])
    assert.equal(initialEvents.length, 1)
    assert.equal(initialEvents[0].kind, "modified")
    assert.equal(initialEvents[0].tabId, tabA)
    assert.equal(initialEvents[0].doc.name, "离线外部修改")
    assert.equal(initialEvents[0].doc.variables[0].defaultValue, "v6")
  } finally {
    watcher?.dispose()
    watcher2?.dispose()
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("renderer createExternalSync live-reloads clean tabs, protects dirty tabs, and defers running tabs", async () => {
  const { createExternalSync } = await import("../renderer/src/external-sync.js")
  const ackCalls = []
  const toasts = []
  const logs = []
  let renders = 0
  let bgChanges = 0

  const baseDoc = {
    formatVersion: 1,
    name: "初始图",
    variables: [{ id: "v1", name: "msg", type: "Text", defaultValue: "hi" }],
    nodes: [
      { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {}, custom: [] },
      { id: "n1", typeId: "data.text", version: 1, x: 240, y: 0, config: { value: "old" }, custom: [] },
    ],
    edges: [],
    subgraphs: [],
    comments: [],
  }

  const makeTab = (id, doc) => ({
    id,
    graph: structuredClone(doc),
    file: "C:/work/demo.bp.js",
    workspace: "C:/work",
    savedText: JSON.stringify(doc),
    auditMode: true,
    selected: "n1",
    selectedVariable: null,
    selectedSubgraph: null,
    selectedEdge: -1,
    subgraphStack: [],
    history: [],
    redoHistory: [],
    pinnedOutputs: new Map([["n1", { nodeId: "n1", typeId: "data.text", outputs: { value: "old" } }]]),
    watchState: { watching: false, triggers: [] },
    externalChange: null,
  })

  const tab = makeTab(randomUUID(), baseDoc)
  let reloadDoc = null

  const store = {
    tabs: [tab],
    activeTab: tab,
    activeView: "editor",
    doc: tab.graph,
    graph: tab.graph,
    auditMode: true,
    libraryOpen: false,
    isChildRunView: false,
    drag: null,
    view: { x: 120, y: 45, scale: 0.85 },
    selected: "n1",
    selectedNodes: new Set(["n1"]),
    selectedVariable: null,
    selectedSubgraph: null,
    selectedEdge: -1,
    runsByTab: new Map(),
    bridge: {
      acknowledgeTabSync: async (tabId, digest, revision) => { ackCalls.push({ tabId, digest, revision }); return true },
      reloadTab: async (tabId) => ({ ok: true, tabId, doc: structuredClone(reloadDoc), file: tab.file, workspace: tab.workspace }),
      syncTabFiles: async () => [],
    },
    dirty: (t) => JSON.stringify(t.graph) !== t.savedText,
    tabName: (t) => t.graph.name,
    syncScope() { store.graph = store.doc; tab.graph = store.doc },
    getNode: (id) => store.graph.nodes.find((n) => n.id === id),
    getVariable: (id) => store.graph.variables.find((v) => v.id === id),
    getSubgraph: (id) => store.doc.subgraphs.find((s) => s.id === id),
    defaultSelectedNode: (g) => g?.nodes?.[0]?.id ?? null,
    setSelection(ids) {
      const list = ids.filter((id) => store.getNode(id))
      store.selectedNodes = new Set(list)
      store.selected = list[0] ?? null
    },
    hasTriggers: () => false,
    saveGraph() {},
    log: (msg, level) => logs.push({ msg, level }),
    toast: (msg) => toasts.push(msg),
    safe: (fn) => fn,
  }

  const canvas = { clearMediaCache() {}, resetConnection() {} }
  const sync = createExternalSync(store, canvas, {}, {
    render: () => { renders += 1 },
    onBackgroundChange: () => { bgChanges += 1 },
  })

  // 1. Clean tab auto-reloads in real time, preserves camera & selection, acknowledges digest
  const v2Doc = structuredClone(baseDoc)
  v2Doc.name = "实时更新图"
  v2Doc.nodes[1].config.value = "new"
  sync.handleExternalEvent({
    tabId: tab.id,
    kind: "modified",
    file: tab.file,
    workspace: tab.workspace,
    doc: v2Doc,
    digest: "digest-v2",
    revision: 1,
    hadBaseline: true,
    initial: false,
  })
  assert.equal(tab.graph.name, "实时更新图")
  assert.equal(store.doc.nodes[1].config.value, "new")
  assert.equal(store.dirty(tab), false)
  assert.deepEqual(store.view, { x: 120, y: 45, scale: 0.85 }, "自动重载不应重置视口缩放与位置")
  assert.equal(store.selected, "n1", "仍然存在的选中节点应保持选中")
  assert.equal(tab.history.length, 1, "旧版本应记入撤销栈")
  assert.equal(renders, 1)
  assert.deepEqual(ackCalls, [{ tabId: tab.id, digest: "digest-v2", revision: 1 }])

  // 2. Dirty tab must NOT overwrite local unsaved edits; raises conflict instead
  store.doc.nodes[1].config.value = "local-unsaved"
  assert.equal(store.dirty(tab), true)
  const v3Doc = structuredClone(v2Doc)
  v3Doc.nodes[1].config.value = "external-v3"
  sync.handleExternalEvent({
    tabId: tab.id,
    kind: "modified",
    file: tab.file,
    workspace: tab.workspace,
    doc: v3Doc,
    digest: "digest-v3",
    revision: 2,
    hadBaseline: true,
    initial: false,
  })
  assert.equal(store.doc.nodes[1].config.value, "local-unsaved", "有未保存修改时绝不能静默覆盖")
  assert.equal(tab.externalChange?.kind, "conflict")
  assert.equal(ackCalls.length, 1, "冲突未解决前不应确认新 digest")

  // Manual reload resolves conflict and loads disk version
  reloadDoc = v3Doc
  const ok = await sync.reloadTabFromDisk(tab, { confirmDirty: false })
  assert.equal(ok, true)
  assert.equal(store.doc.nodes[1].config.value, "external-v3")
  assert.equal(store.dirty(tab), false)
  assert.equal(tab.externalChange, null)

  // 3. Running clean tab defers auto-reload until run finishes
  store.runsByTab.set(tab.id, { id: "run-1", tab })
  const v4Doc = structuredClone(v3Doc)
  v4Doc.nodes[1].config.value = "external-v4"
  reloadDoc = v4Doc
  sync.handleExternalEvent({
    tabId: tab.id,
    kind: "modified",
    file: tab.file,
    workspace: tab.workspace,
    doc: v4Doc,
    digest: "digest-v4",
    revision: 3,
    hadBaseline: true,
    initial: false,
  })
  assert.equal(store.doc.nodes[1].config.value, "external-v3", "运行期间暂不替换当前图")
  assert.equal(tab.externalChange?.kind, "pending-run")
  assert.equal(tab.externalChange?.pendingAutoReload, true)

  store.runsByTab.delete(tab.id)
  sync.handleRunFinished(tab)
  await waitFor(() => store.doc.nodes[1].config.value === "external-v4")
  assert.equal(tab.externalChange, null)
  assert.ok(bgChanges >= 1)
  assert.ok(toasts.length >= 2)
  assert.ok(logs.length >= 2)
})
