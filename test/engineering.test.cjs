"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const zlib = require("node:zlib")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { crc32, inspectZipArchive } = require("../host/engineering-ops.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")

function node(id, typeId, config = {}) {
  return { id, typeId, version: 1, x: 0, y: 0, config, custom: [] }
}

function edge(fromNode, fromPin, toNode, toPin) {
  return { from: { nodeId: fromNode, pinId: fromPin }, to: { nodeId: toNode, pinId: toPin } }
}

function makeZipBuffer(entries) {
  const localParts = []
  const cdParts = []
  let offset = 0
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8")
    const raw = Buffer.from(entry.data)
    const method = entry.deflate ? 8 : 0
    const comp = entry.deflate ? zlib.deflateRawSync(raw) : raw
    const checksum = crc32(raw)

    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(comp.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    nameBuf.copy(local, 30)
    localParts.push(local, comp)

    const cd = Buffer.alloc(46 + nameBuf.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0, 14)
    cd.writeUInt32LE(checksum, 16)
    cd.writeUInt32LE(comp.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    nameBuf.copy(cd, 46)
    cdParts.push(cd)

    offset += local.length + comp.length
  }
  const cdBuf = Buffer.concat(cdParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

test("file.sync supports replace, missing-only, exclude, pruneFrom and workspace boundary checks", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-eng-sync-"))
  try {
    await fs.mkdir(path.join(root, "src/res/login"), { recursive: true })
    await fs.mkdir(path.join(root, "src/vcrcdn"), { recursive: true })
    await fs.mkdir(path.join(root, "src/scripts"), { recursive: true })
    await fs.mkdir(path.join(root, "flavor/res/login"), { recursive: true })
    await fs.writeFile(path.join(root, "src/res/login/icon_logo.png"), "base-logo")
    await fs.writeFile(path.join(root, "src/res/hero.png"), "hero-bytes")
    await fs.writeFile(path.join(root, "src/vcrcdn/intro.mp4"), "video")
    await fs.writeFile(path.join(root, "src/scripts/main.lua"), "print(1)")
    await fs.writeFile(path.join(root, "flavor/res/login/icon_logo.png"), "channel-logo")

    // Pre-existing file in merge-target to verify missing-only preserves it
    await fs.mkdir(path.join(root, "missingTarget/res"), { recursive: true })
    await fs.writeFile(path.join(root, "missingTarget/res/hero.png"), "already-encrypted")

    const doc = {
      formatVersion: 1,
      name: "sync-test",
      nodes: [
        node("start", "flow.start"),
        node("syncReplace", "file.sync", { source: "src", target: "out", mode: "replace", exclude: "vcrcdn", pruneFrom: "flavor" }),
        node("syncMissing", "file.sync", { source: "src", target: "missingTarget", mode: "missing-only", exclude: "vcrcdn", pruneFrom: "flavor" }),
      ],
      edges: [
        edge("start", "done", "syncReplace", "in"),
        edge("syncReplace", "done", "syncMissing", "in"),
      ],
    }

    const events = []
    await runBlueprint(doc, {
      registry: createRegistry(),
      services: createServices({ root }),
      onEvent: (ev) => events.push(ev),
    })

    // replace mode copied hero.png & main.lua, excluded vcrcdn, pruned icon_logo.png
    assert.equal(await fs.readFile(path.join(root, "out/res/hero.png"), "utf8"), "hero-bytes")
    assert.equal(await fs.readFile(path.join(root, "out/scripts/main.lua"), "utf8"), "print(1)")
    await assert.rejects(fs.access(path.join(root, "out/vcrcdn/intro.mp4")))
    await assert.rejects(fs.access(path.join(root, "out/res/login/icon_logo.png")))

    // missing-only preserved pre-existing hero.png while filling main.lua
    assert.equal(await fs.readFile(path.join(root, "missingTarget/res/hero.png"), "utf8"), "already-encrypted")
    assert.equal(await fs.readFile(path.join(root, "missingTarget/scripts/main.lua"), "utf8"), "print(1)")

    const replaceDone = events.findLast((ev) => ev.type === "node" && ev.nodeId === "syncReplace" && ev.state?.phase === "completed")
    assert.equal(replaceDone.state.outputPreview?.kind, "kv")

    // Boundary check: escaping workspace fails
    const badDoc = {
      formatVersion: 1,
      name: "escape",
      nodes: [
        node("start", "flow.start"),
        node("bad", "file.sync", { source: "src", target: "../outside", mode: "replace" }),
      ],
      edges: [edge("start", "done", "bad", "in")],
    }
    await assert.rejects(runBlueprint(badDoc, { registry: createRegistry(), services: createServices({ root }) }), /超出当前工作目录/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("file.rename-ext, file.hash-manifest and file.diff-manifest compose into a manifest pipeline", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-eng-manifest-"))
  try {
    await fs.mkdir(path.join(root, "v1/src/sub"), { recursive: true })
    await fs.writeFile(path.join(root, "v1/src/main.lua"), "return 1")
    await fs.writeFile(path.join(root, "v1/src/sub/util.lua"), "return 2")
    await fs.writeFile(path.join(root, "v1/src/keep.txt"), "same")
    await fs.writeFile(path.join(root, "v1/src/removed.txt"), "bye")

    await fs.mkdir(path.join(root, "v2/src/sub"), { recursive: true })
    await fs.writeFile(path.join(root, "v2/src/main.luac"), "return 1")
    await fs.writeFile(path.join(root, "v2/src/sub/util.luac"), "return 2-changed")
    await fs.writeFile(path.join(root, "v2/src/keep.txt"), "same")
    await fs.writeFile(path.join(root, "v2/src/added.png"), "new-asset")

    const doc = {
      formatVersion: 1,
      name: "manifest-diff",
      nodes: [
        node("start", "flow.start"),
        node("ren", "file.rename-ext", { dir: "v1/src", fromExt: ".lua", toExt: ".luac" }),
        node("m1", "file.hash-manifest", { dir: "v1", algorithm: "md5" }),
        node("m2", "file.hash-manifest", { dir: "v2", algorithm: "md5" }),
        node("diff", "file.diff-manifest"),
        node("out", "file.write-json", { path: "diff-result.json" }),
      ],
      edges: [
        edge("start", "done", "ren", "in"),
        edge("ren", "done", "m1", "in"),
        edge("m1", "done", "m2", "in"),
        edge("m1", "manifest", "diff", "oldManifest"),
        edge("m2", "manifest", "diff", "newManifest"),
        edge("m2", "done", "out", "in"),
        edge("diff", "report", "out", "document"),
      ],
    }

    const events = []
    await runBlueprint(doc, {
      registry: createRegistry(),
      services: createServices({ root }),
      onEvent: (ev) => events.push(ev),
    })

    // Rename converted both lua files
    assert.equal(await fs.readFile(path.join(root, "v1/src/main.luac"), "utf8"), "return 1")
    assert.equal(await fs.readFile(path.join(root, "v1/src/sub/util.luac"), "utf8"), "return 2")

    // Diff detected 1 added, 1 changed, 1 removed
    const report = JSON.parse(await fs.readFile(path.join(root, "diff-result.json"), "utf8"))
    assert.equal(report.count, 2)
    assert.equal(report.hasChanges, true)
    assert.deepEqual(
      report.rows.map((r) => [r.status, r.path]),
      [
        ["added", "src/added.png"],
        ["changed", "src/sub/util.luac"],
        ["removed", "src/removed.txt"],
      ],
    )

    const diffDone = events.findLast((ev) => ev.type === "node" && ev.nodeId === "diff" && ev.state?.phase === "completed")
    assert.equal(diffDone.state.outputPreview?.kind, "table")
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("file.verify-zip validates valid ZIP/APK archives and catches missing entries or CRC corruption", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-eng-zip-"))
  try {
    const validBuf = makeZipBuffer([
      { name: "AndroidManifest.xml", data: "<manifest/>", deflate: true },
      { name: "assets/hello.txt", data: "hello world", deflate: false },
    ])
    await fs.writeFile(path.join(root, "demo.apk"), validBuf)

    // Corrupt a byte inside the stored file payload to break CRC32
    const corruptBuf = Buffer.from(validBuf)
    const idx = corruptBuf.indexOf("hello world")
    assert.ok(idx > 0)
    corruptBuf[idx] ^= 0xff
    await fs.writeFile(path.join(root, "corrupt.apk"), corruptBuf)

    const okDoc = {
      formatVersion: 1,
      name: "zip-ok",
      nodes: [
        node("start", "flow.start"),
        node("verify", "file.verify-zip", { path: "demo.apk", requiredEntries: "AndroidManifest.xml, assets/hello.txt", verifyCrc: true }),
      ],
      edges: [edge("start", "done", "verify", "in")],
    }
    const events = []
    await runBlueprint(okDoc, {
      registry: createRegistry(),
      services: createServices({ root }),
      onEvent: (ev) => events.push(ev),
    })
    const doneEvent = events.findLast((ev) => ev.type === "node" && ev.nodeId === "verify" && ev.state?.phase === "completed")
    assert.equal(doneEvent.state.outputPreview?.kind, "kv")

    // Missing required entry should fail
    const missingDoc = {
      formatVersion: 1,
      name: "zip-missing",
      nodes: [
        node("start", "flow.start"),
        node("verify", "file.verify-zip", { path: "demo.apk", requiredEntries: "META-INF/CERT.RSA" }),
      ],
      edges: [edge("start", "done", "verify", "in")],
    }
    await assert.rejects(runBlueprint(missingDoc, { registry: createRegistry(), services: createServices({ root }) }), /缺少必含条目.*CERT\.RSA/)

    // Corrupted payload should fail CRC32
    const corruptDoc = {
      formatVersion: 1,
      name: "zip-corrupt",
      nodes: [
        node("start", "flow.start"),
        node("verify", "file.verify-zip", { path: "corrupt.apk", verifyCrc: true }),
      ],
      edges: [edge("start", "done", "verify", "in")],
    }
    await assert.rejects(runBlueprint(corruptDoc, { registry: createRegistry(), services: createServices({ root }) }), /CRC32 校验失败/)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("inspectZipArchive allows large normal-ratio archives while blocking zip bombs", async () => {
  const root = await fs.mkdtemp(path.join(process.cwd(), ".blueprint-eng-zipbomb-"))
  try {
    // Normal-ratio archive larger than ratioFloorBytes should pass
    const normalPath = path.join(root, "normal.apk")
    await fs.writeFile(normalPath, makeZipBuffer([
      { name: "AndroidManifest.xml", data: "<manifest/>", deflate: true },
      { name: "assets/blob.bin", data: Buffer.alloc(8192, 0x5a), deflate: false },
    ]))
    const normalRes = await inspectZipArchive(normalPath, {
      requiredEntries: ["AndroidManifest.xml"],
      verifyCrc: true,
      ratioFloorBytes: 2048,
      maxTotalBytes: 1024 * 1024,
      maxExpansionRatio: 20,
    })
    assert.equal(normalRes.valid, true)
    assert.equal(normalRes.entryCount, 2)

    // High expansion ratio zip bomb above ratioFloorBytes should be rejected
    const bombPath = path.join(root, "bomb.zip")
    await fs.writeFile(bombPath, makeZipBuffer([
      { name: "zeros.bin", data: Buffer.alloc(128 * 1024, 0), deflate: true },
    ]))
    await assert.rejects(
      inspectZipArchive(bombPath, {
        verifyCrc: true,
        ratioFloorBytes: 2048,
        maxTotalBytes: 1024 * 1024,
        maxExpansionRatio: 20,
      }),
      /疑似异常压缩比/,
    )

    // Exceeding absolute maxTotalBytes should also be rejected
    await assert.rejects(
      inspectZipArchive(normalPath, {
        verifyCrc: true,
        ratioFloorBytes: 1024,
        maxTotalBytes: 4096,
        maxExpansionRatio: 20,
      }),
      /累计解压体积超过安全上限/,
    )
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("system.git runs with injected git service and diagnostics flag unconfigured engineering nodes", async () => {
  const registry = createRegistry()
  const diagDoc = {
    formatVersion: 1,
    name: "diag-check",
    nodes: [
      node("start", "flow.start"),
      node("s", "file.sync", {}),
      node("r", "file.rename-ext", {}),
      node("z", "file.verify-zip", {}),
    ],
    edges: [],
  }
  const issues = diagnoseDocument(diagDoc, registry)
  const warns = issues.filter((i) => i.severity === "warn")
  assert.equal(warns.length, 6)
  assert.deepEqual([...new Set(warns.map((i) => i.nodeId))].sort(), ["r", "s", "z"])

  const gitDoc = {
    formatVersion: 1,
    name: "git-mock",
    nodes: [
      node("start", "flow.start"),
      node("git", "system.git", { repoDir: "core", action: "pull" }),
      node("log", "debug.log", { label: "git" }),
    ],
    edges: [
      edge("start", "done", "git", "in"),
      edge("git", "done", "log", "in"),
      edge("git", "summary", "log", "value"),
    ],
  }
  const services = createServices({ demo: true })
  services.git = async ({ repoDir, action }) => ({
    branch: "main",
    head: "abcdef1234567890",
    before: "1111111234567890",
    changed: true,
    dirty: false,
    commits: [{ id: "abcdef1234567890", subject: "feat: build" }],
    files: [{ status: "M", path: "app/build.gradle" }],
    summary: repoDir + " (" + action + ") updated",
  })
  const events = []
  await runBlueprint(gitDoc, { registry, services, onEvent: (ev) => events.push(ev) })
  const gitDone = events.findLast((ev) => ev.type === "node" && ev.nodeId === "git" && ev.state?.phase === "completed")
  assert.equal(gitDone.state.outputPreview?.kind, "kv")
  assert.equal(gitDone.state.outputs.head, "abcdef1234567890")
})
