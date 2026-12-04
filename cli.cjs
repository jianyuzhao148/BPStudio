"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const readline = require("node:readline")
const { randomUUID } = require("node:crypto")
const { createRegistry } = require("./host/bootstrap.cjs")
const { loadExternalPlugins, verifyExternalPlugin } = require("./host/plugin-loader.cjs")
const { createServices } = require("./host/services.cjs")
const { runBlueprint } = require("./core/engine.cjs")
const { diagnoseDocument } = require("./core/diagnostics.cjs")
const { autoLayout } = require("./sdk/layout.js")
const { asRecord } = require("./sdk/node.cjs")

const USAGE = [
  "BP Studio CLI 用法：",
  "  npm run cli -- <蓝图文件.json> [--codex-cli] [--antigravity-cli] [--plugin-dir <目录>]",
  "  npm run cli -- run <蓝图文件.json> [--codex-cli] [--antigravity-cli] [--plugin-dir <目录>]",
  "  npm run cli -- catalog [--json] [--group <分组>] [--node <typeId,...>] [--plugin-dir <目录>]",
  "  npm run cli -- diagnose <蓝图文件.json> [--json] [--strict] [--plugin-dir <目录>]",
  "  npm run cli -- layout <蓝图文件.json> [--write|-w] [--json] [--plugin-dir <目录>]",
  "  npm run cli -- verify-plugin <插件目录...> [--json]",
].join("\n")

function collectPluginDirs(args) {
  const dirs = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--plugin-dir" && args[i + 1]) {
      dirs.push(args[++i])
    } else if (arg.startsWith("--plugin-dir=")) {
      dirs.push(arg.slice("--plugin-dir=".length))
    }
  }
  if (process.env.BP_STUDIO_PLUGIN_DIRS) {
    dirs.push(...process.env.BP_STUDIO_PLUGIN_DIRS.split(path.delimiter).filter(Boolean))
  }
  return [...new Set(dirs.map((d) => String(d).trim()).filter(Boolean))]
}

function parseFlagArgs(args, valueFlags = new Set()) {
  const flags = new Set()
  const values = new Map()
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--") {
      positional.push(...args.slice(i + 1))
      break
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=")
      if (eq > 0) {
        const key = arg.slice(0, eq)
        const val = arg.slice(eq + 1)
        const list = values.get(key) ?? []
        list.push(val)
        values.set(key, list)
      } else if (valueFlags.has(arg)) {
        if (i + 1 >= args.length) throw new Error("参数缺少值：" + arg)
        const list = values.get(arg) ?? []
        list.push(args[++i])
        values.set(arg, list)
      } else {
        flags.add(arg)
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      flags.add(arg)
    } else {
      positional.push(arg)
    }
  }
  return { flags, values, positional }
}

function loadCliRegistry(pluginDirs, { quietWarnings = false } = {}) {
  const external = pluginDirs.length
    ? loadExternalPlugins(pluginDirs, { target: "cli" })
    : { plugins: [], errors: [] }
  if (!quietWarnings) {
    for (const err of external.errors) {
      process.stderr.write("[插件告警] " + (err.pluginId || err.dir) + "：" + err.message + "\n")
    }
  }
  return createRegistry(external.plugins, { isolateExternal: true, pluginErrors: external.errors })
}

async function atomicWriteText(filePath, text) {
  const resolved = path.resolve(filePath)
  const dir = path.dirname(resolved)
  await fs.mkdir(dir, { recursive: true })
  const temp = path.join(dir, ".bp-layout-" + randomUUID() + ".tmp")
  let renamed = false
  try {
    await fs.writeFile(temp, text, { encoding: "utf8", flag: "wx" })
    await fs.rename(temp, resolved)
    renamed = true
  } finally {
    if (!renamed) await fs.rm(temp, { force: true }).catch(() => {})
  }
}

function buildCatalogPayload(registry, { group = "", nodeIds = [] } = {}) {
  const base = registry.catalog()
  const groupByNode = new Map()
  for (const [groupName, ids] of registry.groups.entries()) {
    for (const id of ids) groupByNode.set(id, groupName)
  }

  const wantedNodes = new Set(
    nodeIds
      .flatMap((entry) => String(entry).split(","))
      .map((s) => s.trim())
      .filter(Boolean)
  )
  const groupFilter = String(group || "").trim().toLowerCase()

  const nodes = {}
  for (const [id, manifest] of Object.entries(base.registry)) {
    const nodeGroup = groupByNode.get(id) ?? ""
    if (wantedNodes.size && !wantedNodes.has(id)) continue
    if (groupFilter && !nodeGroup.toLowerCase().includes(groupFilter)) continue
    nodes[id] = {
      id: manifest.id,
      label: manifest.label,
      group: nodeGroup,
      mode: manifest.mode,
      version: manifest.version ?? 1,
      ...(manifest.entry ? { entry: true } : {}),
      ...(manifest.hidden ? { hidden: true } : {}),
      ...(manifest.variableAccess ? { variableAccess: manifest.variableAccess } : {}),
      ...(manifest.subgraphRole ? { subgraphRole: manifest.subgraphRole } : {}),
      ...(manifest.dynamicInputs ? { dynamicInputs: true } : {}),
      inputs: manifest.inputs ?? [],
      outputs: manifest.outputs ?? [],
      defaults: manifest.defaults ?? {},
      fields: manifest.fields ?? [],
      ...(manifest.pluginId ? { pluginId: manifest.pluginId } : {}),
      ...(manifest.pluginSource ? { pluginSource: manifest.pluginSource } : {}),
    }
  }

  if (wantedNodes.size) {
    const missing = [...wantedNodes].filter((id) => !Object.hasOwn(nodes, id))
    if (missing.length) throw new Error("未找到节点定义：" + missing.join(", "))
  }

  const categories = base.categories
    .map(([name, ids]) => [name, ids.filter((id) => Object.hasOwn(nodes, id))])
    .filter(([, ids]) => ids.length > 0)

  return {
    sdkVersion: base.sdkVersion,
    wireTypes: Object.fromEntries(
      Object.entries(base.wireTypes).map(([id, [slug, label]]) => [id, { slug, label }])
    ),
    variableTypes: base.variableTypes,
    categories,
    nodes,
    plugins: base.plugins,
    pluginErrors: base.pluginErrors,
  }
}

function formatPins(pins) {
  if (!Array.isArray(pins) || !pins.length) return "(无)"
  return pins.map((p) => p.id + ":" + p.type + (p.multiple ? "*" : "")).join(", ")
}

function formatCatalogText(payload) {
  const lines = []
  const byGroup = new Map()
  for (const node of Object.values(payload.nodes)) {
    const key = node.group || "其他"
    if (!byGroup.has(key)) byGroup.set(key, [])
    byGroup.get(key).push(node)
  }
  lines.push("BP Studio 节点目录 (SDK v" + payload.sdkVersion + " · 共 " + Object.keys(payload.nodes).length + " 个节点)")
  lines.push("可用类型：" + Object.keys(payload.wireTypes).join(", "))
  for (const [groupName, list] of byGroup.entries()) {
    lines.push("")
    lines.push("[" + groupName + "]")
    for (const node of list) {
      const tags = [node.mode]
      if (node.entry) tags.push("entry")
      if (node.dynamicInputs) tags.push("dynamicInputs")
      if (node.hidden) tags.push("internal")
      lines.push("  " + node.id + " (" + node.label + ") [" + tags.join(", ") + "]")
      lines.push("    in : " + formatPins(node.inputs))
      lines.push("    out: " + formatPins(node.outputs))
    }
  }
  return lines.join("\n") + "\n"
}

async function diagnoseBlueprintFile(file, registry, { strict = false } = {}) {
  const resolved = path.resolve(file)
  const rawText = await fs.readFile(resolved, "utf8")
  let doc
  try {
    doc = JSON.parse(rawText.replace(/^\uFEFF/, ""))
  } catch (error) {
    const issues = [{ severity: "error", code: "invalid-json", message: "JSON 解析失败：" + error.message }]
    return {
      ok: false,
      file: resolved,
      strict,
      summary: { errors: 1, warnings: 0, total: 1 },
      pluginErrors: registry.pluginErrors.map((e) => ({ ...e })),
      issues,
    }
  }
  const issues = diagnoseDocument(doc, registry)
  const errors = issues.filter((item) => item.severity === "error").length
  const warnings = issues.filter((item) => item.severity === "warn").length
  const ok = errors === 0 && (!strict || warnings === 0)
  return {
    ok,
    file: resolved,
    strict,
    summary: { errors, warnings, total: issues.length },
    pluginErrors: registry.pluginErrors.map((e) => ({ ...e })),
    issues,
  }
}

function formatDiagnoseText(result) {
  const lines = []
  const status = result.ok ? "[PASS]" : "[FAIL]"
  lines.push(
    status + " " + result.file
    + " (errors: " + result.summary.errors + ", warnings: " + result.summary.warnings
    + (result.strict ? ", strict" : "") + ")"
  )
  for (const issue of result.issues) {
    const tag = issue.severity === "error" ? "ERR " : "WARN"
    const loc = [
      issue.subgraphId ? "subgraph=" + issue.subgraphId : "",
      issue.nodeId ? "node=" + issue.nodeId : "",
    ].filter(Boolean).join(" ")
    lines.push("  [" + tag + "] " + (loc ? "(" + loc + ") " : "") + issue.message)
  }
  return lines.join("\n") + "\n"
}

function layoutBlueprintDocument(rawDoc, registry) {
  if (!asRecord(rawDoc) || !Array.isArray(rawDoc.nodes) || !Array.isArray(rawDoc.edges)) {
    throw new Error("蓝图文档结构无效：需要包含 nodes 和 edges 数组")
  }
  const doc = structuredClone(rawDoc)
  const applyScope = (scope) => {
    const { positions } = autoLayout(scope, registry.nodes)
    let updated = 0
    for (const node of scope.nodes) {
      const pos = positions.get(node.id)
      if (pos) {
        node.x = pos.x
        node.y = pos.y
        updated++
      }
    }
    return updated
  }

  const mainNodes = applyScope(doc)
  const subgraphStats = []
  for (const sg of doc.subgraphs ?? []) {
    if (!asRecord(sg) || !Array.isArray(sg.nodes) || !Array.isArray(sg.edges)) continue
    const count = applyScope(sg)
    subgraphStats.push({ id: sg.id || "", name: sg.name || "", nodes: count })
  }

  const requiredPlugins = registry.collectRequiredPlugins(doc)
  if (requiredPlugins.length) {
    doc.plugins = requiredPlugins
  }

  return {
    doc,
    stats: {
      mainNodes,
      subgraphs: subgraphStats,
    },
  }
}

function createCliPauseHandler() {
  if (!process.stdin.isTTY) return undefined
  return (pauseInfo, signal) => new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    const onAbort = () => { rl.close(); reject(signal.reason ?? new Error("运行已停止")) }
    signal.addEventListener("abort", onAbort, { once: true })
    process.stdout.write("\n[中断核查] " + pauseInfo.title + "\n")
    if (pauseInfo.note) process.stdout.write("说明：" + pauseInfo.note + "\n")
    if (pauseInfo.dataPreview) process.stdout.write("数据：" + pauseInfo.dataPreview + "\n")
    const prompt = pauseInfo.hasRejectBranch
      ? "按 Enter 通过并继续，输入 r 驳回，Ctrl+C 停止 > "
      : "按 Enter 继续执行，Ctrl+C 停止 > "
    rl.question(prompt, (answer) => {
      signal.removeEventListener("abort", onAbort)
      rl.close()
      resolve({ action: answer.trim().toLowerCase() === "r" ? "reject" : "resume" })
    })
  })
}

async function runCli(argv = process.argv.slice(2)) {
  const args = [...argv]
  const cmd = args[0]

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(USAGE + "\n")
    return 0
  }

  if (cmd === "verify-plugin") {
    const asJson = args.includes("--json")
    const targets = args.slice(1).filter((arg) => !arg.startsWith("-"))
    if (!targets.length) throw new Error("用法：npm run cli -- verify-plugin <插件目录> [--json]")
    const results = targets.map((dir) => verifyExternalPlugin(path.resolve(dir)))
    const ok = results.every((res) => res.ok)
    if (asJson) {
      process.stdout.write(JSON.stringify({ ok, results }, null, 2) + "\n")
    } else {
      for (const res of results) {
        const title = res.manifest ? (res.manifest.name + " (" + res.manifest.id + " v" + res.manifest.version + ")") : res.pluginDir
        process.stdout.write((res.ok ? "[PASS] " : "[FAIL] ") + title + "\n")
        for (const warn of res.warnings) process.stdout.write("  [WARN] " + warn + "\n")
        for (const err of res.errors) process.stdout.write("  [ERR]  " + err + "\n")
      }
    }
    return ok ? 0 : 1
  }

  if (cmd === "catalog") {
    const { flags, values } = parseFlagArgs(args.slice(1), new Set(["--plugin-dir", "--group", "--node"]))
    const asJson = flags.has("--json")
    const pluginDirs = collectPluginDirs(args.slice(1))
    const registry = loadCliRegistry(pluginDirs, { quietWarnings: asJson })
    const payload = buildCatalogPayload(registry, {
      group: values.get("--group")?.[0] ?? "",
      nodeIds: values.get("--node") ?? [],
    })
    if (asJson) {
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n")
    } else {
      process.stdout.write(formatCatalogText(payload))
    }
    return 0
  }

  if (cmd === "diagnose") {
    const { flags, positional } = parseFlagArgs(args.slice(1), new Set(["--plugin-dir"]))
    const file = positional[0]
    if (!file) throw new Error("用法：npm run cli -- diagnose <蓝图文件.json> [--json] [--strict] [--plugin-dir <目录>]")
    const asJson = flags.has("--json")
    const strict = flags.has("--strict")
    const pluginDirs = collectPluginDirs(args.slice(1))
    const registry = loadCliRegistry(pluginDirs, { quietWarnings: asJson })
    const result = await diagnoseBlueprintFile(file, registry, { strict })
    if (asJson) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    } else {
      process.stdout.write(formatDiagnoseText(result))
    }
    return result.ok ? 0 : 1
  }

  if (cmd === "layout") {
    const { flags, positional } = parseFlagArgs(args.slice(1), new Set(["--plugin-dir"]))
    const file = positional[0]
    if (!file) throw new Error("用法：npm run cli -- layout <蓝图文件.json> [--write|-w] [--json] [--plugin-dir <目录>]")
    const writeBack = flags.has("--write") || flags.has("-w")
    const asJson = flags.has("--json")
    const pluginDirs = collectPluginDirs(args.slice(1))
    const registry = loadCliRegistry(pluginDirs, { quietWarnings: !writeBack || asJson })
    const resolved = path.resolve(file)
    const input = JSON.parse((await fs.readFile(resolved, "utf8")).replace(/^\uFEFF/, ""))
    const { doc, stats } = layoutBlueprintDocument(input, registry)
    const serialized = JSON.stringify(doc, null, 2) + "\n"
    if (writeBack) {
      await atomicWriteText(resolved, serialized)
      if (asJson) {
        process.stdout.write(JSON.stringify({ ok: true, file: resolved, written: true, stats }, null, 2) + "\n")
      } else {
        const sgNote = stats.subgraphs.length ? "，含 " + stats.subgraphs.length + " 个子蓝图" : ""
        process.stdout.write("[OK] 已自动排版并原子写回：" + resolved + "（主图 " + stats.mainNodes + " 个节点" + sgNote + "）\n")
      }
    } else {
      process.stdout.write(serialized)
    }
    return 0
  }

  const runArgs = cmd === "run" ? args.slice(1) : args
  const { flags, positional } = parseFlagArgs(runArgs, new Set(["--plugin-dir"]))
  const useCodexCli = flags.has("--codex-cli") || process.env.CODEX_AUTH_MODE === "codex-cli"
  const useAntigravityCli = flags.has("--antigravity-cli") || process.env.GEMINI_AUTH_MODE === "antigravity-cli"
  const pluginDirs = collectPluginDirs(runArgs)
  const file = positional[0]
  if (!file) throw new Error(USAGE)
  const input = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""))
  const registry = loadCliRegistry(pluginDirs)
  const abort = new AbortController()
  process.once("SIGINT", () => abort.abort())
  const providerOverrides = {}
  if (useCodexCli) providerOverrides.codex = { authMode: "codex-cli" }
  if (useAntigravityCli) providerOverrides.gemini = { authMode: "antigravity-cli" }
  const settings = Object.keys(providerOverrides).length ? { providers: providerOverrides } : undefined
  await runBlueprint(input, {
    registry,
    services: createServices({ root: path.dirname(path.resolve(file)), demo: input.demo === true, settings }),
    signal: abort.signal,
    waitForResume: createCliPauseHandler(),
    onEvent: (event) => { if (event.type === "log") process.stdout.write(event.message + "\n") },
  })
  return 0
}

if (require.main === module) {
  runCli().then((code) => {
    if (code) process.exitCode = code
  }).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = {
  USAGE,
  collectPluginDirs,
  parseFlagArgs,
  buildCatalogPayload,
  formatCatalogText,
  diagnoseBlueprintFile,
  formatDiagnoseText,
  layoutBlueprintDocument,
  atomicWriteText,
  runCli,
}
