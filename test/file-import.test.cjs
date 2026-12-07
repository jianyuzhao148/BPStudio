"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const path = require("node:path")
const os = require("node:os")
const { randomUUID } = require("node:crypto")
const { createRegistry } = require("../host/bootstrap.cjs")
const { createServices } = require("../host/services.cjs")
const { importFiles } = require("../host/file-import.cjs")
const { createDocuments } = require("../desktop/documents.cjs")
const { importLocalFiles } = require("../desktop/import-files.cjs")
const { readPreviewBytes } = require("../desktop/media-preview.cjs")

const registry = createRegistry()
const blueprintScript = 'export default workflow("Imported", { noStart: true }, (bp) => {})\n'
const browserFile = (name, content = "") => new File([content], name)

test("desktop previews can read binary resources only in the workspace or from selected files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bpstudio-preview-"))
  try {
    const workspace = path.join(root, "project")
    await fs.mkdir(workspace)
    const inside = path.join(workspace, "character.skel")
    const outside = path.join(root, "character.png")
    const artifactRoot = path.join(root, "artifacts")
    await fs.writeFile(inside, Buffer.from([1, 0, 2]))
    await fs.writeFile(outside, Buffer.from([3, 0, 4]))
    assert.deepEqual((await readPreviewBytes("character.skel", { workspace }, artifactRoot, 24)).bytes, Buffer.from([1, 0, 2]))
    assert.equal(await readPreviewBytes("../character.png", { workspace }, artifactRoot, 24), null)
    assert.equal(await readPreviewBytes(outside, { workspace }, artifactRoot, 24), null)
    const selected = await fs.realpath(outside)
    const granted = { workspace, importedFiles: [selected] }
    assert.deepEqual((await readPreviewBytes(outside, granted, artifactRoot, 24)).bytes, Buffer.from([3, 0, 4]))
    assert.equal(await readPreviewBytes("character.png", granted, artifactRoot, 24), null)
    assert.deepEqual((await readPreviewBytes("character.png", granted, artifactRoot, 24, true)).bytes, Buffer.from([3, 0, 4]))
    assert.equal(await readPreviewBytes("../character.png", granted, artifactRoot, 24, true), null)
    assert.equal(await readPreviewBytes("character.png", { workspace, importedFiles: [selected, path.join(root, "other", "character.png")] }, artifactRoot, 24, true), null)
    assert.equal(await readPreviewBytes("character.skel", { workspace }, artifactRoot, 0), null)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("blueprints sharing a workspace keep artifacts separate without hiding other .bps files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bpstudio-artifact-scope-"))
  try {
    const paths = [path.join(root, "one", "抠图.bp.js"), path.join(root, "two", "抠图.bp.js")]
    for (const file of paths) {
      await fs.mkdir(path.dirname(file))
      await fs.writeFile(file, blueprintScript)
    }
    const [first, second] = paths.map((file) => createServices({ root, artifactScope: { file } }))
    const before = await first.snapshotWorkspace()
    const [firstImage, secondImage, repeatedImage] = await Promise.all([
      first.saveArtifact("cutout.png", Buffer.from([1])),
      second.saveArtifact("cutout.png", Buffer.from([2])),
      createServices({ root, artifactScope: { file: paths[0] } }).saveArtifact("cutout.png", Buffer.from([3])),
    ])
    const artifactRoot = path.join(await fs.realpath(root), ".bps", "artifacts")
    assert.equal(path.dirname(path.dirname(firstImage)), artifactRoot)
    assert.equal(path.dirname(path.dirname(secondImage)), artifactRoot)
    assert.notEqual(path.dirname(firstImage), path.dirname(secondImage))
    assert.equal(path.dirname(firstImage), path.dirname(repeatedImage))
    assert.notEqual(firstImage, repeatedImage)
    assert.deepEqual(await fs.readFile(firstImage), Buffer.from([1]))
    assert.deepEqual((await readPreviewBytes(secondImage, { workspace: root }, null, 24)).bytes, Buffer.from([2]))

    const releaseScript = path.join(root, ".bps", "release.py")
    await fs.writeFile(releaseScript, "# Project script")
    const legacyFolder = path.join(root, ".bpstudio-outputs")
    await fs.mkdir(legacyFolder)
    const legacyImage = path.join(legacyFolder, "legacy.png")
    await fs.writeFile(legacyImage, Buffer.from([4]))
    assert.deepEqual(await first.readBinary(legacyImage), new Uint8Array([4]))
    const listed = await first.listDir({ recursive: true, extensions: ["png", "py"] })
    assert.deepEqual(listed.files.map(({ path }) => path), [await fs.realpath(releaseScript)])
    assert.deepEqual((await first.diffWorkspace(before)).changes, [{ kind: "create", path: ".bps/release.py" }])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("one file batch opens .bp.js blueprints and creates configured nodes for the remaining file types", async () => {
  const workflow = { "1": { class_type: "SaveImage", inputs: {} } }
  const files = [
    browserFile("blueprint.BP.JS", blueprintScript),
    browserFile("preview.PNG"), browserFile("tab.xlsm"), browserFile("data.xml"), browserFile("notes.md"),
    browserFile("records.json", '{"nodes":[{"id":"ordinary-record"}],"links":[]}'),
    browserFile("workflow.json", JSON.stringify(workflow)), browserFile("attachment.bin"),
    browserFile("invalid.bp.js", "workflow("),
  ]
  const result = await importFiles(files, registry, {
    openBlueprint: (file, _text, doc) => ({ file: file.name, name: doc.name, nodes: doc.nodes.length }),
    registerFile: (file) => file.name,
  })
  assert.deepEqual(result.projects, [{ file: "blueprint.BP.JS", name: "Imported", nodes: 0 }])
  assert.deepEqual(result.nodes, [
    { typeId: "file.image", config: { filename: "preview.PNG" } },
    { typeId: "excel.read", config: { path: "tab.xlsm" } },
    { typeId: "xml.load", config: { path: "data.xml" } },
    { typeId: "file.read", config: { path: "notes.md" } },
    { typeId: "file.json", config: { path: "records.json" } },
    { typeId: "file.json", config: { path: "workflow.json" } },
    { typeId: "file.reference", config: { path: "attachment.bin" } },
  ])
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].name, "invalid.bp.js")
  assert.doesNotThrow(() => structuredClone(registry.catalog()))
})

test("desktop imports use the existing document loader and grant reads to selected files only", async (t) => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "bpstudio-import-"))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const workspace = path.join(folder, "workspace")
  await fs.mkdir(workspace)
  const docFile = path.join(folder, "project.bp.js")
  const asset = path.join(folder, "notes.txt")
  const other = path.join(folder, "other.txt")
  await Promise.all([
    fs.writeFile(docFile, "\uFEFF" + blueprintScript),
    fs.writeFile(asset, "dropped text"),
    fs.writeFile(other, "unselected"),
  ])
  const documents = createDocuments({ file: path.join(folder, "locations.json"), registry,
    openDialog: async () => ({ filePaths: [workspace] }) })
  const tabId = randomUUID()
  await documents.chooseWorkspace(tabId)
  const selection = [docFile, asset].map((filename) => ({ filename }))
  const first = await importLocalFiles(tabId, selection, registry, documents)
  assert.deepEqual(first.errors, [])
  assert.equal(first.projects[0].doc.name, "Imported")
  assert.equal(first.projects[0].file, await fs.realpath(docFile))
  assert.equal((await importLocalFiles(tabId, selection, registry, documents)).projects[0].tabId, first.projects[0].tabId)
  const canonicalAsset = first.nodes[0].config.path
  const location = documents.location(tabId)
  assert.equal(location.workspace, await fs.realpath(workspace))
  assert.deepEqual(location.importedFiles, [canonicalAsset])
  const services = createServices({ root: location.workspace, importedFiles: location.importedFiles })
  assert.equal(await services.readText(canonicalAsset), "dropped text")
  assert.deepEqual(await services.file(canonicalAsset), { kind: "file", path: canonicalAsset })
  await assert.rejects(services.readText(other), /超出当前工作目录/)
  await assert.rejects(services.writeText(canonicalAsset, "overwrite"), /超出当前工作目录/)

  const targeted = await importLocalFiles(tabId, [{ filename: asset }], registry, documents, {
    target: { typeId: "file.read" },
  })
  assert.deepEqual(targeted.errors, [])
  assert.deepEqual(targeted.nodes, [])
  assert.deepEqual(targeted.targetUpdate, {
    typeId: "file.read",
    config: { path: canonicalAsset },
    count: 1,
  })
})

test("dropping matching files onto an existing node updates that node instead of creating a new one", async () => {
  const opts = (target) => ({
    openBlueprint: (file, _text, doc) => ({ file: file.name, name: doc.name, nodes: doc.nodes.length }),
    registerFile: (file) => file.name,
    target,
  })

  // 1. Matching image dropped onto file.image (case-insensitive)
  const imgHit = await importFiles([browserFile("Hero.PNG")], registry, opts({ typeId: "file.image" }))
  assert.deepEqual(imgHit.nodes, [])
  assert.deepEqual(imgHit.targetUpdate, { typeId: "file.image", config: { filename: "Hero.PNG" }, count: 1 })

  // 2. Mismatched text dropped onto file.image falls back to creating file.read
  const imgMiss = await importFiles([browserFile("notes.txt")], registry, opts({ typeId: "file.image" }))
  assert.equal(imgMiss.targetUpdate, undefined)
  assert.deepEqual(imgMiss.nodes, [{ typeId: "file.read", config: { path: "notes.txt" } }])

  // 3. Multi-file drop onto file.image: first matching fills target, extras create nodes without data loss
  const multi = await importFiles(
    [browserFile("a.webp"), browserFile("b.jpg"), browserFile("sheet.xlsx")],
    registry,
    opts({ typeId: "file.image" }),
  )
  assert.deepEqual(multi.targetUpdate, { typeId: "file.image", config: { filename: "a.webp" }, count: 1 })
  assert.deepEqual(multi.nodes, [
    { typeId: "file.image", config: { filename: "b.jpg" } },
    { typeId: "excel.read", config: { path: "sheet.xlsx" } },
  ])

  // 4. file.reference (fallback: true) accepts any non-blueprint file, while .bp.js still opens as blueprint
  const refHit = await importFiles(
    [browserFile("blueprint.bp.js", blueprintScript), browserFile("photo.png")],
    registry,
    opts({ typeId: "file.reference" }),
  )
  assert.equal(refHit.projects.length, 1)
  assert.deepEqual(refHit.nodes, [])
  assert.deepEqual(refHit.targetUpdate, { typeId: "file.reference", config: { path: "photo.png" }, count: 1 })

  const refNoExt = await importFiles([browserFile("Makefile")], registry, opts({ typeId: "file.reference" }))
  assert.deepEqual(refNoExt.nodes, [])
  assert.deepEqual(refNoExt.targetUpdate, { typeId: "file.reference", config: { path: "Makefile" }, count: 1 })

  // 5. Field-level extensions (file.verify-zip) accept .zip on node drop without hijacking blank-canvas drops
  const zipOnNode = await importFiles([browserFile("release.zip")], registry, opts({ typeId: "file.verify-zip" }))
  assert.deepEqual(zipOnNode.nodes, [])
  assert.deepEqual(zipOnNode.targetUpdate, { typeId: "file.verify-zip", config: { path: "release.zip" }, count: 1 })

  const zipOnBlank = await importFiles([browserFile("release.zip")], registry, opts(null))
  assert.equal(zipOnBlank.targetUpdate, undefined)
  assert.deepEqual(zipOnBlank.nodes, [{ typeId: "file.reference", config: { path: "release.zip" } }])

  // 6. Wired fields in excludedFields are skipped so dropping does not silently write a shadowed config field
  const wiredTarget = await importFiles(
    [browserFile("notes.md")],
    registry,
    opts({ typeId: "file.read", excludedFields: ["path"] }),
  )
  assert.equal(wiredTarget.targetUpdate, undefined)
  assert.deepEqual(wiredTarget.nodes, [{ typeId: "file.read", config: { path: "notes.md" } }])

  // 7. Non-file node (data.text, file.save-image) never swallows dropped files
  const saveTarget = await importFiles([browserFile("pic.png")], registry, opts({ typeId: "file.save-image" }))
  assert.equal(saveTarget.targetUpdate, undefined)
  assert.deepEqual(saveTarget.nodes, [{ typeId: "file.image", config: { filename: "pic.png" } }])
})

test("multi-file-field and single-extension external plugins match target drops cleanly", async () => {
  const { createPluginSdk } = require("../sdk/plugin.cjs")
  const sdk = createPluginSdk()
  const spinePlugin = require("../examples/plugins/spine-viewer/index.cjs")(sdk)
  const model3dPlugin = require("../examples/plugins/model3d-viewer/index.cjs")(sdk)
  const extRegistry = createRegistry([spinePlugin, model3dPlugin])
  const baseOpts = (target) => ({
    openBlueprint: async () => ({}),
    registerFile: async (file) => file.name,
    target,
  })

  // Spine node accepts both .skel and .atlas in a single drop
  const spineRes = await importFiles(
    [browserFile("hero.skel"), browserFile("hero.atlas"), browserFile("preview.png")],
    extRegistry,
    baseOpts({ typeId: "spine.viewer-4.1" }),
  )
  assert.deepEqual(spineRes.targetUpdate, {
    typeId: "spine.viewer-4.1",
    config: { skeleton: "hero.skel", atlas: "hero.atlas" },
    count: 2,
  })
  assert.deepEqual(spineRes.nodes, [{ typeId: "file.image", config: { filename: "preview.png" } }])

  // model3d.autorig accepts only .glb; .fbx falls back to creating model3d.preview
  const glbHit = await importFiles([browserFile("char.glb")], extRegistry, baseOpts({ typeId: "model3d.autorig" }))
  assert.deepEqual(glbHit.targetUpdate, { typeId: "model3d.autorig", config: { modelPath: "char.glb" }, count: 1 })
  assert.deepEqual(glbHit.nodes, [])

  const fbxMiss = await importFiles([browserFile("anim.fbx")], extRegistry, baseOpts({ typeId: "model3d.autorig" }))
  assert.equal(fbxMiss.targetUpdate, undefined)
  assert.deepEqual(fbxMiss.nodes, [{ typeId: "model3d.preview", config: { modelPath: "anim.fbx" } }])

  const fbxHit = await importFiles([browserFile("anim.fbx")], extRegistry, baseOpts({ typeId: "model3d.preview" }))
  assert.deepEqual(fbxHit.targetUpdate, { typeId: "model3d.preview", config: { modelPath: "anim.fbx" }, count: 1 })
  assert.deepEqual(fbxHit.nodes, [])
})

test("catalog exposes cloneable fileImport metadata and renderer file-drop rules match MIME types accurately", async () => {
  const catalog = registry.catalog()
  assert.doesNotThrow(() => structuredClone(catalog))
  assert.equal(catalog.registry["file.image"].fileImport.field, "filename")
  assert.ok(catalog.registry["file.image"].fileImport.extensions.includes("png"))
  assert.equal(catalog.registry["file.reference"].fileImport.fallback, true)

  const { collectNodeFileRules, mimeMatchesRules } = await import("../renderer/src/file-drop.js")
  const imageRules = collectNodeFileRules(catalog.registry["file.image"])
  const readRules = collectNodeFileRules(catalog.registry["file.read"])
  const refRules = collectNodeFileRules(catalog.registry["file.reference"])
  const zipRules = collectNodeFileRules(catalog.registry["file.verify-zip"])
  const saveRules = collectNodeFileRules(catalog.registry["file.save-image"])

  assert.equal(saveRules, null)
  assert.equal(mimeMatchesRules("image/png", imageRules), true)
  assert.equal(mimeMatchesRules("text/plain", imageRules), false)
  assert.equal(mimeMatchesRules("application/json", imageRules), false)
  assert.equal(mimeMatchesRules("text/plain", readRules), true)
  assert.equal(mimeMatchesRules("application/vnd.ms-excel", readRules), true)
  assert.equal(mimeMatchesRules("image/png", readRules), false)
  assert.equal(mimeMatchesRules("image/png", refRules), true)
  assert.equal(mimeMatchesRules("application/zip", zipRules), true)
  assert.equal(mimeMatchesRules("image/png", zipRules), false)
  // Empty MIME (browser hides extension on dragover) remains potentially compatible
  assert.equal(mimeMatchesRules("", zipRules), true)
  assert.equal(collectNodeFileRules(catalog.registry["file.read"], new Set(["path"])), null)
})
