"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const http = require("node:http")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")

const { createRegistry } = require("../host/bootstrap.cjs")
const { loadExternalPlugins, verifyExternalPlugin } = require("../host/plugin-loader.cjs")
const { createServices } = require("../host/services.cjs")
const { importFiles } = require("../host/file-import.cjs")
const { compileDocument } = require("../core/document.cjs")
const { diagnoseDocument } = require("../core/diagnostics.cjs")
const { runBlueprint } = require("../core/engine.cjs")
const { compileBlueprintScript } = require("../sdk/bp-script.cjs")
const { createPluginHost } = require("../desktop/plugin-host.cjs")

const {
  createComfyLocalAdapter,
  createComfyCloudAdapter,
  probeComfyLocal,
  probeComfyCloud,
} = require("../examples/plugins/comfy-workflow/adapters.cjs")

const pluginsRoot = path.join(__dirname, "../examples/plugins")
const comfyPluginDir = path.join(pluginsRoot, "comfy-workflow")
const workflow = require("./fixtures/comfy-image.json")

test("ComfyUI does not exist in core registry and passes strict external plugin verification", () => {
  const coreRegistry = createRegistry()
  assert.equal(coreRegistry.nodes.has("comfy.workflow"), false, "comfy.workflow must not be bundled in core")
  assert.equal(coreRegistry.scriptAliases.has("comfy"), false, "bp.comfy alias must not be registered in core")

  const report = verifyExternalPlugin(comfyPluginDir)
  assert.equal(report.ok, true, "comfy-workflow plugin must pass strict verification: " + report.errors.join("; "))
  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.warnings, [])
  assert.deepEqual(report.nodeIds, ["comfy.workflow"])
})

test("ComfyUI external plugin loads in isolated worker_threads with inspectNode, matchJson, probes, and bp.comfy script support", async () => {
  const host = createPluginHost({ getPluginDirs: () => [pluginsRoot] })
  try {
    await host.reload({ allowExternal: false, trustedIds: ["comfy-workflow"], disabledIds: [] })
    const reg = host.getRegistry()
    assert.equal(reg.nodes.has("comfy.workflow"), true)
    assert.equal(reg.scriptAliases.get("comfy"), "comfy.workflow")

    const status = host.buildStatus({ allowExternal: false, trustedIds: ["comfy-workflow"], disabledIds: [] })
    const entry = status.external.find((item) => item.id === "comfy-workflow")
    assert.equal(entry?.status, "loaded")
    assert.deepEqual(entry?.probes.map((p) => p.id), ["local", "cloud"])
    assert.deepEqual(entry?.settings.map((s) => s.id), ["localUrl", "cloudUrl", "cloudApiKey"])

    // inspectNode across worker_threads for both API and editor workflow formats
    const apiView = await host.inspectNode("comfy.workflow", { workflow, workflowName: "demo" })
    assert.equal(apiView.nodes.length, 7)
    assert.ok(apiView.edges.length > 5)
    assert.equal(apiView.bindable, true)
    assert.ok(apiView.nodes.find((item) => item.id === "6")?.inputs.some((inp) => inp.name === "text" && !inp.linked))

    const editorView = await host.inspectNode("comfy.workflow", {
      workflow: { nodes: [{ id: 1, type: "KSampler", widgets_values: [42] }], links: [] },
      workflowName: "editor-demo",
    })
    assert.equal(editorView.bindable, false)
    assert.match(editorView.readonlyHint, /API Format/)

    // fileImport matchJson across worker_threads
    const imported = await importFiles(
      [
        new File([JSON.stringify(workflow)], "txt2img.json"),
        new File(['{"nodes":[{"id":"ordinary-record"}],"links":[]}'], "records.json"),
      ],
      reg,
      { openBlueprint: async () => ({}), registerFile: async (file) => file.name },
    )
    assert.deepEqual(imported.nodes, [
      { typeId: "comfy.workflow", name: "txt2img", config: { workflow, workflowName: "txt2img" } },
      { typeId: "file.json", config: { path: "records.json" } },
    ])

    // Catalog exposes cloneable fileImport.hasMatchJson without non-cloneable function
    const cat = reg.catalog()
    assert.doesNotThrow(() => structuredClone(cat))
    assert.equal(cat.registry["comfy.workflow"].fileImport?.hasMatchJson, true)

    // Dropping a valid Comfy workflow JSON onto comfy.workflow updates that node instead of creating a new one
    const targetedWorkflow = await importFiles(
      [new File([JSON.stringify(workflow)], "updated-flow.json")],
      reg,
      { openBlueprint: async () => ({}), registerFile: async (file) => file.name, target: { typeId: "comfy.workflow" } },
    )
    assert.deepEqual(targetedWorkflow.nodes, [])
    assert.deepEqual(targetedWorkflow.targetUpdate, {
      typeId: "comfy.workflow",
      name: "updated-flow",
      config: { workflow, workflowName: "updated-flow" },
      count: 1,
    })

    // Dropping an ordinary non-workflow JSON onto comfy.workflow does not hijack it; creates file.json instead
    const mismatchedJson = await importFiles(
      [new File(['{"hello":"world"}'], "plain.json")],
      reg,
      { openBlueprint: async () => ({}), registerFile: async (file) => file.name, target: { typeId: "comfy.workflow" } },
    )
    assert.equal(mismatchedJson.targetUpdate, undefined)
    assert.deepEqual(mismatchedJson.nodes, [{ typeId: "file.json", config: { path: "plain.json" } }])

    // Dropping a workflow JSON explicitly onto file.json fills file.json instead of creating comfy.workflow
    const jsonOnFileJson = await importFiles(
      [new File([JSON.stringify(workflow)], "txt2img.json")],
      reg,
      { openBlueprint: async () => ({}), registerFile: async (file) => file.name, target: { typeId: "file.json" } },
    )
    assert.deepEqual(jsonOnFileJson.nodes, [])
    assert.deepEqual(jsonOnFileJson.targetUpdate, {
      typeId: "file.json",
      config: { path: "txt2img.json" },
      count: 1,
    })

    // probePlugin across worker_threads (real localhost mock server + malformed key rejection)
    const server = http.createServer((req, res) => {
      if (req.url === "/system_stats") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ devices: [{ name: "RTX 4090" }] }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address()
    try {
      const localRes = await host.probePlugin("comfy-workflow", "local", { localUrl: "http://127.0.0.1:" + port })
      assert.equal(localRes.ok, true)
      assert.match(localRes.message, /RTX 4090/)

      const badCloud = await host.probePlugin("comfy-workflow", "cloud", { cloudApiKey: "comfyui-非法字符" })
      assert.equal(badCloud.ok, false)
      assert.match(badCloud.message, /Comfy Cloud API Key 格式有误/)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }

    // Missing plugin degrades cleanly in core while blocking execution
    const bpSource = [
      'export default workflow("生图测试", (bp) => {',
      '  bp.comfy("生成图", { backend: "local", workflow: ' + JSON.stringify(workflow) + ' })',
      "})",
    ].join("\n")
    const compiledWithPlugin = compileBlueprintScript(bpSource, reg)
    const coreReg = createRegistry()
    assert.throws(() => compileDocument(compiledWithPlugin, coreReg), /comfy-workflow/)
    const degraded = compileDocument(compiledWithPlugin, coreReg, { allowMissingPlugins: true })
    assert.equal(degraded.missingNodes.length, 1)
    assert.equal(degraded.missingNodes[0].typeId, "comfy.workflow")
    const issues = diagnoseDocument(compiledWithPlugin, coreReg)
    assert.ok(issues.some((i) => i.code === "missing-plugin"))
  } finally {
    await host.dispose()
  }
})

test("ComfyUI external plugin executes end-to-end via pluginConfig, bindings, readBinary and saveArtifact", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bp-comfy-e2e-"))
  let receivedPrompt = null
  const server = http.createServer(async (req, res) => {
    if (req.url === "/prompt" && req.method === "POST") {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      receivedPrompt = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ prompt_id: "p-e2e" }))
      return
    }
    if (req.url === "/history/p-e2e") {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({
        "p-e2e": {
          status: { status_str: "success" },
          outputs: { "9": { images: [{ filename: "render.png", subfolder: "", type: "output" }] } },
        },
      }))
      return
    }
    if (req.url?.startsWith("/view?")) {
      res.writeHead(200, { "Content-Type": "image/png" })
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  try {
    const loaded = loadExternalPlugins([pluginsRoot], { target: "cli" })
    const registry = createRegistry(loaded.plugins, { isolateExternal: true })
    const services = createServices({
      root: tmpDir,
      settings: {
        pluginConfigs: {
          "comfy-workflow": { localUrl: "http://127.0.0.1:" + port },
        },
      },
    })
    const doc = {
      formatVersion: 1,
      name: "comfy-e2e",
      variables: [],
      nodes: [
        { id: "start", typeId: "flow.start", version: 1, x: 0, y: 0, config: {} },
        {
          id: "comfy",
          typeId: "comfy.workflow",
          version: 1,
          x: 200,
          y: 0,
          config: {
            backend: "local",
            workflow,
            bindings: { "bind-prompt": { nodeId: "6", input: "text" } },
            "bind-prompt": "neon cyberpunk street",
          },
          custom: [{ id: "bind-prompt", label: "正向提示词.text", type: "Text", multiple: false }],
        },
        { id: "save", typeId: "file.save-image", version: 1, x: 440, y: 0, config: { path: "final.png" } },
      ],
      edges: [
        { from: { nodeId: "start", pinId: "done" }, to: { nodeId: "comfy", pinId: "in" } },
        { from: { nodeId: "comfy", pinId: "done" }, to: { nodeId: "save", pinId: "in" } },
        { from: { nodeId: "comfy", pinId: "image" }, to: { nodeId: "save", pinId: "image" } },
      ],
    }
    let outputImages = null
    await runBlueprint(doc, {
      registry,
      services,
      onEvent(event) {
        if (event.type === "node" && event.nodeId === "comfy" && event.state.phase === "completed") {
          outputImages = event.state.outputImages
        }
      },
    })
    assert.equal(receivedPrompt.prompt["6"].inputs.text, "neon cyberpunk street")
    assert.equal(workflow["6"].inputs.text, "mountain landscape at dusk")
    assert.equal(outputImages?.length, 1)
    assert.deepEqual(await fs.readFile(path.join(tmpDir, "final.png")), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  } finally {
    await new Promise((resolve) => server.close(resolve))
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
})

test("Comfy local and custom cloud adapters upload images, poll status and persist output artifacts", async () => {
  const saved = []
  const io = {
    readBinary: async () => new Uint8Array([9, 8, 7]),
    saveArtifact: async (name, bytes) => { saved.push([name, bytes.length]); return "/out/" + name },
  }
  const localFetch = async (url) => {
    if (url.endsWith("/upload/image")) return { ok: true, json: async () => ({ name: "up.png", subfolder: "" }) }
    if (url.endsWith("/prompt")) return { ok: true, json: async () => ({ prompt_id: "p-1" }) }
    if (url.includes("/history/p-1")) {
      return { ok: true, json: async () => ({ "p-1": { status: { status_str: "success" }, outputs: { "11": { images: [{ filename: "res.png", subfolder: "", type: "output" }] } } } }) }
    }
    if (url.includes("/view?")) return { ok: true, arrayBuffer: async () => new Uint8Array([4, 5, 6, 7]).buffer }
    throw new Error("unexpected url: " + url)
  }
  const local = createComfyLocalAdapter({ localUrl: "http://127.0.0.1:8188" }, io, localFetch)
  const handle = await local.submit({
    format: "api",
    workflow: { "1": { class_type: "LoadImage", inputs: { image: "old.png" } } },
    uploads: [{ nodeId: "1", input: "image", image: { kind: "image", path: "in.png" } }],
  }, new AbortController().signal)
  const notes = []
  await local.wait(handle, { signal: new AbortController().signal, report: (text) => notes.push(text) })
  const images = await local.images(handle, new AbortController().signal)
  assert.deepEqual(images, [{ kind: "image", path: "/out/res.png" }])
  assert.deepEqual(saved[0], ["res.png", 4])
  assert.ok(notes.length >= 1)

  await assert.rejects(local.submit({ format: "editor", workflow: {} }, new AbortController().signal), /API Format/)

  const cloudFetch = async (url) => {
    if (url === "https://cloud.example.test/run") {
      return { ok: true, json: async () => ({ id: "job-9", status: "queued", status_url: "https://cloud.example.test/jobs/job-9" }) }
    }
    if (url === "https://cloud.example.test/jobs/job-9") {
      return { ok: true, json: async () => ({ status: "completed", images: [{ filename: "cloud.png", dataBase64: "AQID" }] }) }
    }
    throw new Error("unexpected cloud url: " + url)
  }
  const cloud = createComfyCloudAdapter({ cloudUrl: "https://cloud.example.test/run", cloudApiKey: "ck-1" }, io, cloudFetch)
  const cloudHandle = await cloud.submit({ format: "api", workflow: {}, values: {}, bindings: {}, uploads: [] }, new AbortController().signal)
  await cloud.wait(cloudHandle, { signal: new AbortController().signal, report: () => {} })
  const cloudImages = await cloud.images(cloudHandle, new AbortController().signal)
  assert.deepEqual(cloudImages, [{ kind: "image", path: "/out/cloud.png" }])
})

test("official Comfy Cloud v2 handles assets, jobs, image deletion safety, and rejects malformed keys", async () => {
  const origin = "https://cloud.comfy.org"
  const poll = "/api/v2/jobs/job-1"
  const input = { kind: "image", path: "references/hero.png" }
  const wf = {
    "4": { class_type: "LoadImage", inputs: { image: input.path } },
    "5": { class_type: "TextEncodeQwenImage21", inputs: { prompt: "pose", negative_prompt: "blur" } },
  }
  const calls = []
  const options = { cloudApiKey: "cloud-test-key" }
  const fetchImpl = async (url, init) => {
    assert.equal(init.headers.Authorization, "Bearer cloud-test-key")
    calls.push(url)
    switch (url) {
      case origin + "/api/v2/assets":
        assert.equal(init.method, "POST")
        return Response.json({ id: "asset-1", hash: "blake3:example" }, { status: 201 })
      case origin + "/api/v2/jobs": {
        assert.equal(init.method, "POST")
        assert.ok(init.headers["Idempotency-Key"])
        const payload = JSON.parse(init.body)
        assert.equal(payload.extra_data?.api_key_comfy_org, "cloud-test-key")
        return Response.json({ status: "queued", urls: { self: poll } }, { status: 201 })
      }
      case origin + poll:
        return Response.json({ status: "succeeded", outputs: [
          { type: "video", name: "ignored.mp4" },
          { type: "image", name: "cloud/kf.png", url: origin + "/api/v2/assets/out-1/content" },
        ] })
      case origin + "/api/v2/assets/out-1/content":
        return new Response(new Uint8Array([4, 5, 6]))
      case origin + "/api/v2/jobs?limit=1":
        return Response.json({ jobs: [] })
      default:
        throw new Error("Unexpected request: " + url)
    }
  }
  const io = {
    readBinary: async () => new Uint8Array([1, 2]),
    saveArtifact: async (name) => "artifacts/" + name,
  }
  const adapter = createComfyCloudAdapter(options, io, fetchImpl)
  const signal = new AbortController().signal
  const job = await adapter.submit({
    format: "api", workflow: wf, uploads: [{ nodeId: "4", input: "image", image: input }],
  }, signal)
  assert.equal(wf["4"].inputs.image, input.path)
  await adapter.wait(job, { signal, report: () => {} })
  assert.deepEqual(await adapter.images(job, signal), [{ kind: "image", path: "artifacts/kf.png" }])
  assert.equal((await probeComfyCloud(options, { fetch: fetchImpl })).ok, true)
  await assert.rejects(probeComfyCloud(options, { fetch: async () => new Response(null, { status: 401 }) }), /HTTP 401/)
  // Official Comfy Cloud returns 501 for GET /api/v2/jobs listing; probe falls back to authenticated single-job lookup
  const cloud501Valid = await probeComfyCloud(options, {
    fetch: async (url) => {
      if (url.endsWith("/api/v2/jobs?limit=1")) return new Response(null, { status: 501 })
      if (url.endsWith("/api/v2/jobs/00000000-0000-0000-0000-000000000000")) return new Response(null, { status: 404 })
      throw new Error("Unexpected fallback probe url: " + url)
    },
  })
  assert.equal(cloud501Valid.ok, true)
  await assert.rejects(probeComfyCloud(options, {
    fetch: async (url) => {
      if (url.endsWith("/api/v2/jobs?limit=1")) return new Response(null, { status: 501 })
      if (url.endsWith("/api/v2/jobs/00000000-0000-0000-0000-000000000000")) return new Response(null, { status: 401 })
      throw new Error("Unexpected fallback probe url: " + url)
    },
  }), /HTTP 401/)
  assert.equal(calls.length, 5)

  // Delete safety: only deletes newly generated images when durableArtifacts is true
  const currentJob = "job-1"
  const generated = "00000001-1234-4abc-8def-0123456789ab"
  const retained = "00000002-1234-4abc-8def-0123456789ab"
  const reference = "00000003-1234-4abc-8def-0123456789ab"
  const oldImage = "00000004-1234-4abc-8def-0123456789ab"
  const imgEntry = (id, job_id = currentJob) => ({ type: "image", name: id + ".png", url: "/api/v2/assets/" + id + "/content", job_id, id })
  const outputs = [imgEntry(generated), imgEntry(retained), imgEntry(reference), imgEntry(oldImage, "older-job")]
  const deleted = []
  const delFetch = async (url, init) => {
    if (init.method === "POST") return Response.json({ id: currentJob, status: "succeeded", outputs, urls: { self: "/api/v2/jobs/" + currentJob } })
    if (init.method === "DELETE") {
      const id = url.split("/").at(-1)
      deleted.push(id)
      return new Response(null, { status: id === retained ? 409 : 204 })
    }
    return new Response(new Uint8Array([1, 2, 3]))
  }
  const delAdapter = createComfyCloudAdapter(options, { durableArtifacts: true, saveArtifact: async (n) => "local/" + n }, delFetch)
  const delHandle = await delAdapter.submit({
    format: "api",
    deleteCloudImages: true,
    workflow: { "4": { class_type: "LoadImage", inputs: { image: { __type: "core/ASSET", info: { id: reference } } } } },
  }, signal)
  await delAdapter.images(delHandle, signal)
  const virtualAdapter = createComfyCloudAdapter(options, { durableArtifacts: false, saveArtifact: async (n) => n }, delFetch)
  assert.match((await virtualAdapter.deleteImages(delHandle, signal)).warnings[0], /已保留云端副本/)
  assert.deepEqual(deleted, [])
  const cleanup = await delAdapter.deleteImages(delHandle, signal)
  assert.deepEqual(deleted, [generated, retained])
  assert.equal(cleanup.deleted, 1)
  assert.ok(cleanup.warnings.some((w) => w.includes("HTTP 409")))

  // Malformed API key rejected before sending any HTTP request
  const requests = []
  const spyFetch = async (url) => { requests.push(url); return new Response() }
  const badKey = "comfyui-测试内容"
  await assert.rejects(createComfyCloudAdapter({ cloudApiKey: badKey }, {}, spyFetch).submit({ format: "api", workflow: {} }), /Comfy Cloud API Key 格式有误/)
  await assert.rejects(probeComfyCloud({ cloudApiKey: badKey }, { fetch: spyFetch }), /Comfy Cloud API Key 格式有误/)
  assert.deepEqual(requests, [])

  const localProbe = await probeComfyLocal({ localUrl: "http://127.0.0.1:8188" }, {
    fetch: async () => ({ ok: true, json: async () => ({ devices: [{ name: "RTX 5090" }] }) }),
  })
  assert.equal(localProbe.ok, true)
  assert.match(localProbe.message, /RTX 5090/)
})

test("Comfy Cloud v2 and local adapters support uploading 3D File assets and downloading GLB outputs", async () => {
  const origin = "https://cloud.comfy.org"
  const uploadedContentTypes = []
  let submittedWorkflow = null
  const fetchImpl = async (url, init) => {
    if (url === origin + "/api/v2/assets" && init.method === "POST") {
      uploadedContentTypes.push(init.body.get("content_type"))
      return Response.json({ id: "asset-glb-1", hash: "blake3:glbhash" }, { status: 201 })
    }
    if (url === origin + "/api/v2/jobs" && init.method === "POST") {
      submittedWorkflow = JSON.parse(init.body).workflow
      return Response.json({ status: "queued", urls: { self: "/api/v2/jobs/job-3d" } }, { status: 201 })
    }
    if (url === origin + "/api/v2/jobs/job-3d") {
      return Response.json({
        status: "succeeded",
        outputs: [
          { type: "3d", name: "mesh/character_rigged.glb", url: origin + "/api/v2/assets/out-glb/content" },
        ],
      })
    }
    if (url === origin + "/api/v2/assets/out-glb/content") {
      return new Response(new Uint8Array([0x67, 0x6c, 0x54, 0x46]))
    }
    throw new Error("Unexpected url: " + url)
  }
  const saved = []
  const io = {
    readBinary: async () => new Uint8Array([0x67, 0x6c, 0x54, 0x46]),
    saveArtifact: async (name, bytes) => { saved.push([name, bytes.length]); return "artifacts/" + name },
  }
  const cloud = createComfyCloudAdapter({ cloudApiKey: "cloud-3d-key" }, io, fetchImpl)
  const signal = new AbortController().signal
  const handle = await cloud.submit({
    format: "api",
    workflow: { "1": { class_type: "UniRigLoadMesh", inputs: { file_path: "raw.glb" } } },
    uploads: [{ nodeId: "1", input: "file_path", kind: "file", asset: { kind: "file", path: "models/raw.glb" } }],
  }, signal)
  assert.deepEqual(uploadedContentTypes, ["model/gltf-binary"])
  assert.equal(submittedWorkflow["1"].inputs.file_path.__type, "core/ASSET")
  assert.equal(submittedWorkflow["1"].inputs.file_path.info.id, "asset-glb-1")
  await cloud.wait(handle, { signal, report: () => {} })
  const collected = await cloud.collectOutputs(handle, signal)
  assert.deepEqual(collected.images, [])
  assert.deepEqual(collected.files, [{ kind: "file", path: "artifacts/character_rigged.glb" }])
  assert.deepEqual(saved, [["character_rigged.glb", 4]])

  // Local ComfyUI 3D mesh string & object output collection
  const localFetch = async (url) => {
    if (url.endsWith("/prompt")) return { ok: true, json: async () => ({ prompt_id: "p-3d" }) }
    if (url.includes("/history/p-3d")) {
      return {
        ok: true,
        json: async () => ({
          "p-3d": {
            status: { status_str: "success" },
            outputs: { "16": { mesh: ["mesh/hero_mv.glb"] } },
          },
        }),
      }
    }
    if (url.includes("/view?")) return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
    throw new Error("Unexpected local url: " + url)
  }
  const local = createComfyLocalAdapter({ localUrl: "http://127.0.0.1:8188" }, io, localFetch)
  const localHandle = await local.submit({ format: "api", workflow: { "16": { class_type: "SaveGLB", inputs: {} } }, uploads: [] }, signal)
  await local.wait(localHandle, { signal, report: () => {} })
  const localOut = await local.collectOutputs(localHandle, signal)
  assert.deepEqual(localOut.files, [{ kind: "file", path: "artifacts/hero_mv.glb" }])
})
