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
})
