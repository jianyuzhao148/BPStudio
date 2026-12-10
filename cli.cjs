"use strict"
const fs = require("node:fs/promises")
const path = require("node:path")
const readline = require("node:readline")
const { atomicWriteFile } = require("./host/atomic-write.cjs")
const { createRegistry } = require("./host/bootstrap.cjs")
const { loadExternalPlugins, verifyExternalPlugin } = require("./host/plugin-loader.cjs")
const { createServices } = require("./host/services.cjs")
const { createNodeBlueprintLoader } = require("./host/blueprint-loader.cjs")
const { createTriggerStateStore, createTriggerWatcher } = require("./host/trigger-runner.cjs")
const { createLiveTaskStore } = require("./host/live-tasks.cjs")
const { runBlueprint } = require("./core/engine.cjs")
const { diagnoseDocument } = require("./core/diagnostics.cjs")
const { asRecord } = require("./sdk/node.cjs")
const { summarizeBlueprintPreview } = require("./sdk/preview.cjs")
const { MAX_GLOBAL_CONCURRENT_RUNS, clampTriggerConcurrency } = require("./sdk/triggers.cjs")
const {
  compileBlueprintScript,
  patchBlueprintMeta,
  applyLayoutToDoc,
} = require("./sdk/bp-script.cjs")

const USAGE = [
  "BP Studio CLI 用法：",
  "  npm run cli -- <蓝图.bp.js> [--workspace <目录>] [--entry <入口节点ID>] [--provider-auth <id>=<mode>] [--codex-cli] [--antigravity-cli] [--plugin-dir <目录>]",
  "  npm run cli -- run <蓝图.bp.js> [--workspace <目录>] [--entry <入口节点ID>] [--provider-auth <id>=<mode>] [--codex-cli] [--antigravity-cli] [--plugin-dir <目录>]",
  "  npm run cli -- watch <蓝图.bp.js> [--workspace <目录>] [--state-file <状态文件>] [--max-concurrency <N>] [--provider-auth <id>=<mode>] [--codex-cli] [--antigravity-cli] [--plugin-dir <目录>]",
  "  npm run cli -- catalog [--json] [--group <分组>] [--node <typeId,...>] [--plugin-dir <目录>]",
  "  npm run cli -- diagnose <蓝图.bp.js> [--json] [--strict] [--plugin-dir <目录>]",
  "  npm run cli -- layout <蓝图.bp.js> [--write|-w] [--json] [--plugin-dir <目录>]",
  "  npm run cli -- verify-plugin <插件目录...> [--json]",
].join("\n")

function resolveCliProviderOverrides(flags, values) {
  const providerOverrides = {}
  if (flags.has("--codex-cli") || process.env.CODEX_AUTH_MODE === "codex-cli") {
    providerOverrides.codex = { authMode: "codex-cli" }
  }
  if (flags.has("--antigravity-cli") || process.env.GEMINI_AUTH_MODE === "antigravity-cli") {
    providerOverrides.gemini = { authMode: "antigravity-cli" }
  }
  for (const entry of values.get("--provider-auth") ?? []) {
    const raw = String(entry ?? "").trim()
    const eq = raw.indexOf("=")
    if (eq <= 0 || eq >= raw.length - 1) {
      throw new Error("--provider-auth 格式应为 <providerId>=<authMode>（例如 codex=codex-cli）")
    }
    const providerId = raw.slice(0, eq).trim()
    const authMode = raw.slice(eq + 1).trim()
    providerOverrides[providerId] = { authMode }
  }
  return Object.keys(providerOverrides).length ? { providers: providerOverrides } : undefined
}

async function loadBlueprintInput(file, registry, options = {}) {
  const resolved = path.resolve(file)
  const rawText = (await fs.readFile(resolved, "utf8")).replace(/^\uFEFF/, "")
  return compileBlueprintScript(rawText, registry, options)
}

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
      if (valueFlags.has(arg)) {
        if (i + 1 >= args.length) throw new Error("参数缺少值：" + arg)
        const list = values.get(arg) ?? []
        list.push(args[++i])
        values.set(arg, list)
      } else {
        flags.add(arg)
      }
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
  await atomicWriteFile(filePath, text, { encoding: "utf8", prefix: ".bp-layout-" })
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
      ...(manifest.editableWhenLocked ? { editableWhenLocked: true } : {}),
      ...(manifest.trigger ? { trigger: manifest.trigger } : {}),
      ...(manifest.audit ? { audit: manifest.audit } : {}),
      ...(manifest.script?.alias ? { scriptAlias: "bp." + manifest.script.alias } : {}),
      ...(Array.isArray(manifest.script?.aliases) && manifest.script.aliases.length
        ? { scriptAliases: manifest.script.aliases.map((a) => "bp." + a) }
        : {}),
      ...(manifest.script?.defaultOutput ? { scriptDefaultOutput: manifest.script.defaultOutput } : {}),
      ...(manifest.script?.paramAliases && Object.keys(manifest.script.paramAliases).length
        ? { scriptParamAliases: manifest.script.paramAliases }
        : {}),
      ...(manifest.script?.aliasPresets && Object.keys(manifest.script.aliasPresets).length
        ? { scriptAliasPresets: manifest.script.aliasPresets }
        : {}),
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
      if (node.audit?.tier) tags.push(node.audit.tier)
      if (node.entry) tags.push("entry")
      if (node.dynamicInputs) tags.push("dynamicInputs")
      if (node.hidden) tags.push("internal")
      const aliasList = [node.scriptAlias, ...(node.scriptAliases ?? [])].filter(Boolean)
      const aliasNote = aliasList.length ? " · " + aliasList.join(" / ") : ""
      lines.push("  " + node.id + " (" + node.label + aliasNote + ") [" + tags.join(", ") + "]")
      lines.push("    in : " + formatPins(node.inputs))
      lines.push("    out: " + formatPins(node.outputs) + (node.scriptDefaultOutput ? " (default: " + node.scriptDefaultOutput + ")" : ""))
      if (node.scriptParamAliases) {
        const pairs = Object.entries(node.scriptParamAliases).map(([k, v]) => k + "->" + v).join(", ")
        if (pairs) lines.push("    paramAliases: " + pairs)
      }
    }
  }
  return lines.join("\n") + "\n"
}

async function diagnoseBlueprintFile(file, registry, { strict = false } = {}) {
  const resolved = path.resolve(file)
  const rawText = await fs.readFile(resolved, "utf8")
  let doc
  try {
    const cleaned = rawText.replace(/^\uFEFF/, "")
    doc = compileBlueprintScript(cleaned, registry, { allowMissingPlugins: true })
  } catch (error) {
    const issues = [{
      severity: "error",
      code: "script-compile-error",
      message: error.message,
    }]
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
  const stats = applyLayoutToDoc(doc, registry)
  const requiredPlugins = registry.collectRequiredPlugins(doc)
  if (requiredPlugins.length) doc.plugins = requiredPlugins
  return { doc, stats }
}

function createCliPauseHandler() {
  if (!process.stdin.isTTY) return undefined
  return (pauseInfo, signal) => new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    const onAbort = () => { rl.close(); reject(signal.reason ?? new Error("运行已停止")) }
    signal.addEventListener("abort", onAbort, { once: true })
    const done = (decision) => {
      signal.removeEventListener("abort", onAbort)
      rl.close()
      resolve(decision)
    }
    if (pauseInfo.reason === "question" && Array.isArray(pauseInfo.questions) && pauseInfo.questions.length) {
      process.stdout.write("\n[Agent 提问] " + pauseInfo.title + "\n")
      if (pauseInfo.note) process.stdout.write("说明：" + pauseInfo.note + "\n")
      const answers = []
      const askNext = (idx) => {
        if (idx >= pauseInfo.questions.length) {
          done({
            action: "resume",
            answers,
            answer: answers.map((item) => [item.selected.join("、"), item.text].filter(Boolean).join(" · ")).filter(Boolean).join("\n"),
          })
          return
        }
        const q = pauseInfo.questions[idx]
        process.stdout.write("\n" + (pauseInfo.questions.length > 1 ? (idx + 1) + ". " : "") + q.question + "\n")
        if (q.options?.length) {
          q.options.forEach((opt, i) => process.stdout.write("  [" + (i + 1) + "] " + opt + "\n"))
        }
        const prompt = q.options?.length
          ? "输入编号" + (q.multiSelect ? "（多选用逗号分隔）" : "") + "或直接输入回答，输入 skip 跳过 > "
          : "输入你的回答，输入 skip 跳过 > "
        rl.question(prompt, (raw) => {
          const text = raw.trim()
          if (text.toLowerCase() === "skip") {
            done({ action: "reject" })
            return
          }
          const selected = []
          let customText = text
          if (q.options?.length && /^[0-9,\s]+$/.test(text)) {
            const picked = text.split(/[,\s]+/).map((n) => Number(n) - 1)
              .filter((n) => Number.isInteger(n) && n >= 0 && n < q.options.length)
            if (picked.length) {
              for (const n of (q.multiSelect ? [...new Set(picked)] : [picked[0]])) selected.push(q.options[n])
              customText = ""
            }
          }
          answers.push({ id: q.id, selected, text: customText })
          askNext(idx + 1)
        })
      }
      askNext(0)
      return
    }
    process.stdout.write("\n[中断核查] " + pauseInfo.title + "\n")
    if (pauseInfo.note) process.stdout.write("说明：" + pauseInfo.note + "\n")
    if (pauseInfo.dataPreview) process.stdout.write("数据：" + pauseInfo.dataPreview + "\n")
    const prompt = pauseInfo.hasRejectBranch
      ? "按 Enter 通过并继续，输入 r 驳回，Ctrl+C 停止 > "
      : "按 Enter 继续执行，Ctrl+C 停止 > "
    rl.question(prompt, (answer) => {
      done({ action: answer.trim().toLowerCase() === "r" ? "reject" : "resume" })
    })
  })
}

function createCliRunReporter({ liveStore, runId, doc, registry, file, workspace, summary = "" }) {
  const preview = summarizeBlueprintPreview(doc, registry)
  const runnableTotal = Math.max(1, (doc?.nodes ?? []).filter((n) => !registry?.nodes?.get(n.typeId)?.entry).length)
  const completedSet = new Set()
  const activeMap = new Map()
  const startedAt = Date.now()
  const name = doc?.name || path.basename(file).replace(/\.bp\.js$/i, "")
  let phase = "running"
  let statusText = summary ? ("执行中 · " + summary) : "CLI 执行中…"
  let progress = 8
  let lastPush = 0
  const push = (force = false) => {
    const now = Date.now()
    if (!force && now - lastPush < 250) return
    lastPush = now
    void liveStore.upsert({
      id: "run:" + runId,
      kind: "running",
      runId,
      name,
      file,
      workspace,
      summary,
      statusText,
      phase,
      progress,
      nodeCount: preview.nodeCount,
      locked: doc?.locked === true,
      startedAt,
      preview,
      activeNodeIds: [...activeMap.keys()],
    })
  }
  push(true)
  return {
    onEvent(ev) {
      if (!ev || ev.callId) return
      if (ev.type === "node" && !ev.subgraphId) {
        const node = (doc?.nodes ?? []).find((n) => n.id === ev.nodeId)
        const spec = node ? registry?.nodes?.get(node.typeId) : null
        const label = node?.name || spec?.label || ev.nodeId
        const p = ev.state?.phase
        if (p === "completed") { completedSet.add(ev.nodeId); activeMap.delete(ev.nodeId) }
        else if (p === "running" || p === "paused") {
          const stepLabel = ev.state?.steps?.[ev.state.active]?.label || ""
          activeMap.set(ev.nodeId, label + (stepLabel ? " · " + stepLabel : ""))
        } else if (p === "failed") activeMap.delete(ev.nodeId)
        const firstActive = activeMap.values().next().value
        if (phase !== "paused") statusText = firstActive ? ("执行中 · " + firstActive) : (summary ? ("执行中 · " + summary) : "CLI 执行中…")
        progress = Math.max(8, Math.min(96, Math.round(((completedSet.size + (activeMap.size ? 0.35 : 0)) / runnableTotal) * 100)))
        push(p === "completed" || p === "failed")
      } else if (ev.type === "paused") {
        phase = "paused"
        statusText = (ev.reason === "question" ? "等待回复提问 · " : "等待人工核查 · ") + (ev.title || "")
        push(true)
      } else if (ev.type === "resumed") {
        phase = "running"
        const firstActive = activeMap.values().next().value
        statusText = firstActive ? ("执行中 · " + firstActive) : "CLI 执行中…"
        push(true)
      }
    },
    finish: () => liveStore.remove("run:" + runId),
  }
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
    if (!file) throw new Error("用法：npm run cli -- diagnose <蓝图.bp.js> [--json] [--strict] [--plugin-dir <目录>]")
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
    if (!file) throw new Error("用法：npm run cli -- layout <蓝图.bp.js> [--write|-w] [--json] [--plugin-dir <目录>]")
    const writeBack = flags.has("--write") || flags.has("-w")
    const asJson = flags.has("--json")
    const pluginDirs = collectPluginDirs(args.slice(1))
    const registry = loadCliRegistry(pluginDirs, { quietWarnings: !writeBack || asJson })
    const resolved = path.resolve(file)
    const rawText = (await fs.readFile(resolved, "utf8")).replace(/^\uFEFF/, "")
    const input = compileBlueprintScript(rawText, registry, { allowMissingPlugins: true, layout: false })
    const { doc, stats } = layoutBlueprintDocument(input, registry)
    const serialized = patchBlueprintMeta(rawText, doc)
    if (writeBack) {
      await atomicWriteText(resolved, serialized)
      if (asJson) {
        process.stdout.write(JSON.stringify({ ok: true, file: resolved, written: true, stats }, null, 2) + "\n")
      } else {
        const sgNote = stats.subgraphs.length ? "，含 " + stats.subgraphs.length + " 个子蓝图" : ""
        process.stdout.write("[OK] 已自动排版并原子写回：" + resolved + "（主图 " + stats.mainNodes + " 个节点" + sgNote + "）\n")
      }
    } else if (asJson) {
      process.stdout.write(JSON.stringify({ ok: true, file: resolved, written: false, stats, doc }, null, 2) + "\n")
    } else {
      process.stdout.write(serialized)
    }
    return 0
  }

  if (cmd === "watch") {
    const watchArgs = args.slice(1)
    const { flags, values, positional } = parseFlagArgs(watchArgs, new Set(["--plugin-dir", "--workspace", "--state-file", "--max-concurrency", "--provider-auth"]))
    const file = positional[0]
    if (!file) throw new Error("用法：npm run cli -- watch <蓝图.bp.js> [--workspace <目录>] [--state-file <状态文件>] [--max-concurrency <N>]")
    const resolved = path.resolve(file)
    const workspace = values.get("--workspace")?.[0] ? path.resolve(values.get("--workspace")[0]) : path.dirname(resolved)
    const stateFile = values.get("--state-file")?.[0]
      ? path.resolve(values.get("--state-file")[0])
      : path.join(workspace, ".bpstudio-trigger-state.json")
    const maxGlobalConcurrency = values.get("--max-concurrency")?.[0] !== undefined
      ? clampTriggerConcurrency(values.get("--max-concurrency")[0], MAX_GLOBAL_CONCURRENT_RUNS)
      : MAX_GLOBAL_CONCURRENT_RUNS
    const registry = loadCliRegistry(collectPluginDirs(watchArgs))
    const input = await loadBlueprintInput(resolved, registry)
    const settings = resolveCliProviderOverrides(flags, values)
    const stateStore = createTriggerStateStore({ file: stateFile })
    const activeRuns = new Map()
    let runSeq = 0
    let stopResolve = null
    let shutdown = () => {}
    const donePromise = new Promise((resolve) => { stopResolve = resolve })
    const watchKeyId = crypto.randomUUID()
    const preview = summarizeBlueprintPreview(input, registry)
    const watchStartedAt = Date.now()
    const watchName = input.name || path.basename(resolved).replace(/\.bp\.js$/i, "")
    const liveStore = createLiveTaskStore({
      source: "cli",
      onStopRequested: (entry) => {
        if (entry.kind === "running" && entry.runId && activeRuns.has(entry.runId)) {
          activeRuns.get(entry.runId).abort(new Error("已被看板远程停止"))
        } else if (entry.kind === "watching" || entry.kind === "scheduled") {
          shutdown()
        }
      },
    })
    const syncWatchLive = (status) => {
      if (!status?.watching) {
        void liveStore.remove("watch:" + watchKeyId)
        void liveStore.remove("sched:" + watchKeyId)
        return
      }
      const triggers = status.triggers ?? []
      const formatMeta = (list, idle, plural, verb) => {
        const fires = list.reduce((s, t) => s + (t.fireCount || 0), 0)
        const active = list.reduce((s, t) => s + (t.activeCount || 0), 0)
        const pending = list.reduce((s, t) => s + (t.pendingCount || 0), 0)
        if (active > 0 || pending > 0) {
          const cap = list.length === 1 && list[0].maxConcurrency > 1 ? ("/" + list[0].maxConcurrency) : ""
          return "并发 " + active + cap + (pending > 0 ? " · 排队 " + pending : "")
        }
        return fires > 0 ? (verb + " " + fires + " 次") : (list.length > 1 ? list.length + plural : idle)
      }
      const eventTrigs = triggers.filter((t) => t.kind !== "schedule" && t.state !== "idle")
      if (eventTrigs.length) {
        void liveStore.upsert({
          id: "watch:" + watchKeyId,
          kind: "watching",
          name: watchName,
          file: resolved,
          workspace,
          statusText: eventTrigs[0].detail || (eventTrigs[0].label + " · 监听中"),
          metaRight: formatMeta(eventTrigs, "监听待命", " 个监听器", "累计触发"),
          phase: "watching",
          nodeCount: preview.nodeCount,
          locked: input.locked === true,
          startedAt: watchStartedAt,
          preview,
          activeNodeIds: eventTrigs.map((t) => t.nodeId),
        })
      } else {
        void liveStore.remove("watch:" + watchKeyId)
      }
      const schedTrigs = triggers.filter((t) => t.kind === "schedule" && t.state !== "idle")
      if (schedTrigs.length) {
        void liveStore.upsert({
          id: "sched:" + watchKeyId,
          kind: "scheduled",
          name: watchName,
          file: resolved,
          workspace,
          statusText: schedTrigs[0].detail || (schedTrigs[0].label + " · 定时中"),
          metaRight: formatMeta(schedTrigs, "等待触发", " 个定时任务", "已运行"),
          phase: "watching",
          nodeCount: preview.nodeCount,
          locked: input.locked === true,
          startedAt: watchStartedAt,
          preview,
          activeNodeIds: schedTrigs.map((t) => t.nodeId),
        })
      } else {
        void liveStore.remove("sched:" + watchKeyId)
      }
    }
    const watcher = createTriggerWatcher({
      doc: input,
      registry,
      watchKey: resolved,
      workspace,
      stateStore,
      managedRuns: true,
      isBusy: () => activeRuns.size >= maxGlobalConcurrency,
      onStatus: syncWatchLive,
      onLog: (message) => process.stdout.write("[watch] " + message + "\n"),
      onFire: (event) => {
        const seq = ++runSeq
        const runId = event.runId || crypto.randomUUID()
        const controller = new AbortController()
        activeRuns.set(runId, controller)
        const summary = event.payload?.summary || event.payload?.schedule || event.label || ""
        const reporter = createCliRunReporter({ liveStore, runId, doc: input, registry, file: resolved, workspace, summary })
        const tag = "[trigger #" + seq + "] "
        process.stdout.write(tag + event.label + " 已触发" + (event.payload?.summary ? " · " + event.payload.summary : "") + "\n")
        void (async () => {
          try {
            const blueprintLoader = createNodeBlueprintLoader({ root: workspace, registry, currentFile: resolved })
            await runBlueprint(input, {
              runId,
              registry,
              blueprintLoader,
              trigger: event,
              services: createServices({ root: workspace, demo: input.demo === true, settings, artifactScope: { file: resolved } }),
              signal: controller.signal,
              onEvent: (ev) => {
                reporter.onEvent(ev)
                if (ev.type === "log") process.stdout.write("[#" + seq + "] " + ev.message + "\n")
              },
            })
            process.stdout.write(tag + "执行完成\n")
          } catch (error) {
            const msg = controller.signal.aborted ? "运行已停止" : (error?.message || String(error))
            process.stderr.write(tag + "执行失败：" + msg + "\n")
          } finally {
            activeRuns.delete(runId)
            await reporter.finish()
            void watcher.notifyRunFinished(runId)
          }
        })()
      },
    })
    shutdown = () => {
      watcher.stop()
      for (const controller of activeRuns.values()) {
        controller.abort(new Error("CLI 监听已停止"))
      }
      activeRuns.clear()
      stopResolve?.()
    }
    process.once("SIGINT", shutdown)
    process.once("SIGTERM", shutdown)
    try {
      const status = await watcher.start()
      syncWatchLive(status)
      process.stdout.write("[watch] 已启动监听（" + status.triggers.length + " 个触发器，按 Ctrl+C 停止）\n")
      await donePromise
    } finally {
      await liveStore.dispose()
    }
    return 0
  }

  const runArgs = cmd === "run" ? args.slice(1) : args
  const { flags, values, positional } = parseFlagArgs(runArgs, new Set(["--plugin-dir", "--workspace", "--entry", "--provider-auth"]))
  const pluginDirs = collectPluginDirs(runArgs)
  const file = positional[0]
  if (!file) throw new Error(USAGE)
  const resolved = path.resolve(file)
  const workspace = values.get("--workspace")?.[0] ? path.resolve(values.get("--workspace")[0]) : path.dirname(resolved)
  const entryNodeId = values.get("--entry")?.[0]?.trim() || ""
  const registry = loadCliRegistry(pluginDirs)
  const input = await loadBlueprintInput(resolved, registry)
  const runId = crypto.randomUUID()
  const abort = new AbortController()
  const onSig = () => abort.abort(new Error("CLI 运行已停止"))
  process.once("SIGINT", onSig)
  process.once("SIGTERM", onSig)
  const settings = resolveCliProviderOverrides(flags, values)
  const blueprintLoader = createNodeBlueprintLoader({ root: workspace, registry, currentFile: resolved })
  const liveStore = createLiveTaskStore({
    source: "cli",
    onStopRequested: () => abort.abort(new Error("已被看板远程停止")),
  })
  const reporter = createCliRunReporter({ liveStore, runId, doc: input, registry, file: resolved, workspace })
  try {
    await runBlueprint(input, {
      runId,
      registry,
      blueprintLoader,
      trigger: entryNodeId ? { nodeId: entryNodeId, source: "manual" } : null,
      services: createServices({ root: workspace, demo: input.demo === true, settings, artifactScope: { file: resolved } }),
      signal: abort.signal,
      waitForResume: createCliPauseHandler(),
      onEvent: (event) => {
        reporter.onEvent(event)
        if (event.type === "log") process.stdout.write(event.message + "\n")
      },
    })
  } finally {
    process.off("SIGINT", onSig)
    process.off("SIGTERM", onSig)
    await reporter.finish()
    await liveStore.dispose()
  }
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
  loadBlueprintInput,
  runCli,
}
