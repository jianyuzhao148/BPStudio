"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { buildRenderer } = require("../scripts/build-renderer.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { RESERVED_NAMESPACES, validateAuditContract, validateScriptContract } = require("../sdk/plugin.cjs")

const root = path.join(__dirname, "..")
const importsPattern = /(?:\brequire\(\s*|\b(?:import|export)\s+(?:[\w*\s{},]+?)\bfrom\s+|\bimport\(\s*|(?:^|\n)\s*import\s+)["']([^"']+)["']/g
const portable = { sdk: ["sdk"], core: ["core", "sdk"], plugins: ["plugins", "sdk"] }
const adapterAllowedPackages = new Set(["exceljs", "fast-xml-parser"])
const rendererVendorAllowlist = new Map([
  ["model3d-retarget.js", (spec) => spec === "three" || spec.startsWith("three/addons/")],
  ["model3d-rig-sanitize.js", (spec) => spec === "three"],
  ["model3d-props.js", (spec) => spec === "three"],
  ["model3d-physics.js", (spec) => spec === "three"],
  ["model3d-stylize2d.js", (spec) => spec === "three"],
  ["model3d-viewer.js", (spec) => spec === "three" || spec.startsWith("three/addons/")],
  ["model3d-capture.js", (spec) => spec === "three" || spec.startsWith("three/addons/")],
  ["model3d-mocap-solver.js", (spec) => spec === "three"],
  ["model3d-mocap.js", (spec) => spec === "@mediapipe/tasks-vision"],
  ["model3d-bvh-export.js", (spec) => spec === "three"],
])

function listCodeFiles(folder) {
  return fs.readdirSync(path.join(root, folder), { recursive: true }).filter((name) => /\.(?:c?js)$/i.test(name))
}

function readImports(file) {
  return [...fs.readFileSync(file, "utf8").matchAll(importsPattern)].map((match) => match[1])
}

function resolveLocalModule(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier)
  const candidates = [base, base + ".cjs", base + ".js", path.join(base, "index.cjs"), path.join(base, "index.js")]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  return null
}

function collectReachableClosure(entryFiles) {
  const visited = new Set()
  const queue = entryFiles.map((rel) => path.join(root, rel))
  while (queue.length) {
    const file = queue.pop()
    if (!file || visited.has(file)) continue
    visited.add(file)
    for (const specifier of readImports(file)) {
      if (!specifier.startsWith(".")) continue
      const target = resolveLocalModule(file, specifier)
      if (target && !visited.has(target)) queue.push(target)
    }
  }
  return [...visited]
}

function extractBlueprintObjectKeys(file, startPattern) {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/)
  const startIdx = lines.findIndex((line) => startPattern.test(line))
  assert.ok(startIdx >= 0, "找不到 window.blueprint 定义：" + path.relative(root, file))
  const keys = []
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^\}(?:\)|\s*;|\s*$)/.test(line)) break
    const match = line.match(/^  (?:async\s+)?([A-Za-z_$][\w$]*)\s*(?::|\(|,|\r?$)/)
    if (match) keys.push(match[1])
  }
  return keys.sort()
}

test("SDK, core, plugins, adapters, host, desktop/web and renderer enforce architecture boundaries", async () => {
  for (const [folder, allowed] of Object.entries(portable)) {
    for (const entry of listCodeFiles(folder)) {
      const file = path.join(root, folder, entry)
      for (const specifier of readImports(file)) {
        const resolved = path.relative(root, path.resolve(path.dirname(file), specifier)).split(path.sep)[0]
        assert.ok(specifier.startsWith(".") && allowed.includes(resolved),
          folder + "/" + entry + " crosses the portable dependency boundary: " + specifier)
        if (folder === "plugins" && resolved === "plugins") {
          assert.fail("插件间共享能力应从 SDK 获取：" + entry + " -> " + specifier)
        }
      }
    }
  }

  for (const entry of listCodeFiles("adapters")) {
    const file = path.join(root, "adapters", entry)
    for (const specifier of readImports(file)) {
      if (specifier.startsWith(".")) {
        const resolved = path.relative(root, path.resolve(path.dirname(file), specifier)).split(path.sep)[0]
        assert.ok(["adapters", "sdk"].includes(resolved), "adapters/" + entry + " crosses boundary: " + specifier)
      } else {
        assert.ok(adapterAllowedPackages.has(specifier), "adapters/" + entry + " uses disallowed dependency: " + specifier)
      }
    }
  }

  for (const entry of listCodeFiles("host")) {
    const file = path.join(root, "host", entry)
    for (const specifier of readImports(file)) {
      if (specifier.startsWith(".")) {
        const resolved = path.relative(root, path.resolve(path.dirname(file), specifier)).split(path.sep)[0]
        assert.ok(["host", "core", "plugins", "adapters", "sdk"].includes(resolved),
          "host/" + entry + " crosses boundary: " + specifier)
      }
    }
  }

  for (const folder of ["desktop", "web", "tauri"]) {
    for (const entry of listCodeFiles(folder)) {
      const file = path.join(root, folder, entry)
      for (const specifier of readImports(file)) {
        if (!specifier.startsWith(".")) continue
        const resolved = path.relative(root, path.resolve(path.dirname(file), specifier)).split(path.sep)[0]
        assert.notEqual(resolved, "plugins", folder + "/" + entry + " must not couple directly to plugins: " + specifier)
        assert.notEqual(resolved, "renderer", folder + "/" + entry + " must not import renderer: " + specifier)
      }
    }
  }

  const rendererSrcFiles = listCodeFiles("renderer/src")
  assert.ok(rendererSrcFiles.length >= 5, "renderer/src should stay modular")
  let usesBridge = false
  for (const entry of rendererSrcFiles) {
    const file = path.join(root, "renderer/src", entry)
    const content = fs.readFileSync(file, "utf8")
    if (/window\.blueprint\b/.test(content)) usesBridge = true
    assert.ok(!/\bbridge\.comfy(?:View)?\b/.test(content),
      "renderer/src/" + entry + " must use generic bridge APIs instead of plugin-specific comfy methods")
    assert.ok(!/\bbridge\.login(?:Codex|Antigravity)\b/.test(content),
      "renderer/src/" + entry + " must use generic bridge.loginProvider instead of provider-specific login methods")
    assert.ok(!/spine-viewer|spine-4\.1/.test(content),
      "renderer/src/" + entry + " must not couple to vertical Spine plugin")
    assert.ok(!/\bcomfy\b/i.test(content),
      "renderer/src/" + entry + " must not couple to external Comfy plugin")
    for (const specifier of readImports(file)) {
      const allowedVendor = rendererVendorAllowlist.get(entry)
      const ok = specifier.startsWith("./") || Boolean(allowedVendor?.(specifier))
      assert.ok(ok, "renderer/src/" + entry + " may only import sibling modules: " + specifier)
    }
  }
  assert.ok(usesBridge, "renderer/src must communicate with host via window.blueprint")

  const desktopMainSrc = fs.readFileSync(path.join(root, "desktop/main.cjs"), "utf8")
  assert.ok(!/plugin-loader\.cjs/.test(desktopMainSrc),
    "desktop/main.cjs must isolate external plugin loading through desktop/plugin-host.cjs instead of importing host/plugin-loader.cjs directly")

  const studioPath = path.join(root, "renderer/studio.js")
  if (!fs.existsSync(studioPath)) await buildRenderer()
  const studio = fs.readFileSync(studioPath, "utf8")
  assert.deepEqual(readImports(studioPath), [])
  assert.match(studio, /window\.blueprint/)

  for (const coreFile of ["core/diagnostics.cjs", "core/document.cjs", "core/engine.cjs", "cli.cjs"]) {
    const src = fs.readFileSync(path.join(root, coreFile), "utf8")
    assert.ok(!/\.typeId\s*===\s*["']/.test(src) && !/\.includes\(\s*\w+\.typeId\s*\)/.test(src),
      coreFile + " must not hardcode plugin node typeIds; declare contract metadata in plugins instead")
  }

  const registry = createRegistry()
  assert.equal(registry.nodes.has("comfy.workflow"), false, "核心注册表不应内置垂直扩展节点 comfy.workflow")
  for (const folder of ["core", "plugins", "host", "desktop", "web"]) {
    for (const entry of listCodeFiles(folder)) {
      const content = fs.readFileSync(path.join(root, folder, entry), "utf8")
      assert.ok(!/\bcomfy\b/i.test(content), folder + "/" + entry + " 不应硬编码外部 Comfy 扩展耦合")
    }
  }
  const reservedSet = new Set(RESERVED_NAMESPACES)
  for (const [nodeId, spec] of registry.nodes) {
    const pluginMeta = registry.nodePlugin.get(nodeId)
    if (pluginMeta?.source === "builtin" && pluginMeta?.tier === "core") {
      const rootNs = nodeId.split(".")[0]
      assert.ok(reservedSet.has(rootNs),
        "核心内置节点 " + nodeId + " 的根命名空间 " + rootNs + " 必须同步登记在 sdk/plugin.cjs 的 RESERVED_NAMESPACES 中")
    }
    assert.deepEqual(validateAuditContract(spec.audit, nodeId), [], "内置节点 audit 契约无效：" + nodeId)
    assert.deepEqual(validateScriptContract(spec.script, nodeId, { allowReserved: true }), [], "内置节点 script 契约无效：" + nodeId)
  }

  for (const entry of listCodeFiles("sdk").filter((name) => name.startsWith("bp-script"))) {
    const src = fs.readFileSync(path.join(root, "sdk", entry), "utf8")
    assert.ok(!/\bconst\s+(?:SCRIPT_ALIASES|DEFAULT_OUTPUT_PIN|PARAM_KEY_SYNONYMS)\s*=/.test(src),
      "sdk/" + entry + " 不应硬编码节点脚本别名表；请在各插件节点定义中声明 script 契约")
    assert.ok(!/\bmethod\s*===\s*["']python["']/.test(src),
      "sdk/" + entry + " 不应硬编码特定别名预设（如 python）；请在插件节点中声明 script.aliasPresets")
  }

  const html = fs.readFileSync(path.join(root, "renderer/index.html"), "utf8")
  assert.deepEqual([...html.matchAll(/<script\s+src="([^"]+)"/g)].map((match) => match[1]), ["../sdk/ports.js", "../sdk/layout.js", "studio.js"])
})

test("Web bridge & worker transitive dependency closure stays free of node:* imports", () => {
  const webClosure = collectReachableClosure(["web/bridge.js", "web/worker.js"])
  assert.ok(webClosure.length >= 10, "Web closure should include host/core/plugins/sdk modules")
  for (const file of webClosure) {
    const rel = path.relative(root, file).replace(/\\/g, "/")
    for (const specifier of readImports(file)) {
      assert.ok(!specifier.startsWith("node:"),
        "Web 可达模块禁止导入 Node 内置模块：" + rel + " -> " + specifier)
    }
  }
})

test("Desktop preload, Web bridge, and Tauri bridge expose an identical window.blueprint API contract", () => {
  const desktopKeys = extractBlueprintObjectKeys(
    path.join(root, "desktop/preload.cjs"),
    /contextBridge\.exposeInMainWorld\(\s*["']blueprint["']\s*,\s*\{/
  )
  const webKeys = extractBlueprintObjectKeys(
    path.join(root, "web/bridge.js"),
    /^window\.blueprint\s*=\s*\{/
  )
  const tauriKeys = extractBlueprintObjectKeys(
    path.join(root, "tauri/bridge.js"),
    /^window\.blueprint\s*=\s*\{/
  )
  assert.ok(desktopKeys.length >= 30, "window.blueprint should declare full bridge API")
  assert.deepEqual(webKeys, desktopKeys,
    "桌面端 desktop/preload.cjs 与 Web 端 web/bridge.js 的 window.blueprint 方法契约必须 1:1 对齐")
  assert.deepEqual(tauriKeys, desktopKeys,
    "Tauri 端 tauri/bridge.js 与桌面端 desktop/preload.cjs 的 window.blueprint 方法契约必须 1:1 对齐")
})

test("Host subprocesses and system.exec preserve security boundary invariants", () => {
  for (const entry of listCodeFiles("host")) {
    const file = path.join(root, "host", entry)
    const content = fs.readFileSync(file, "utf8")
    assert.ok(!/\bshell\s*:\s*true\b/.test(content),
      "host/" + entry + " 禁止开启子进程 shell: true 以防止命令注入")
  }
  const servicesSrc = fs.readFileSync(path.join(root, "host/services.cjs"), "utf8")
  assert.match(servicesSrc, /\bfilterChildEnv\s*\(/, "host/services.cjs 必须通过 filterChildEnv 剥离敏感环境变量")
  assert.match(servicesSrc, /\bisInsideDir\s*\(/, "host/services.cjs 必须校验工作目录与白名单边界")

  for (const hostMod of ["host/engineering-ops.cjs", "host/workspace-diff.cjs", "host/mcp-stdio.cjs", "host/script-runner.cjs"]) {
    const src = fs.readFileSync(path.join(root, hostMod), "utf8")
    assert.match(src, /\bfilterChildEnv\s*\(/, hostMod + " 子进程必须通过 filterChildEnv 剥离敏感环境变量")
  }
  for (const cliMod of ["host/codex-cli.cjs", "host/antigravity-cli.cjs"]) {
    const src = fs.readFileSync(path.join(root, cliMod), "utf8")
    assert.match(src, /\b(?:buildSafeCliEnv|filterChildEnv)\s*\(/, cliMod + " 必须通过 buildSafeCliEnv / filterChildEnv 剥离敏感环境变量")
  }

  const automationSrc = fs.readFileSync(path.join(root, "plugins/automation.cjs"), "utf8")
  assert.match(automationSrc, /\bclassifyExecRisk\s*\(/, "plugins/automation.cjs 必须对 system.exec 做高危命令风险检测")
  assert.match(automationSrc, /\bclassifyScriptRisk\s*\(/, "plugins/automation.cjs 必须对 code.script Python 脚本做高危风险检测")
  assert.match(automationSrc, /\bctx\.pause\s*\(/, "plugins/automation.cjs 必须对高危命令与脚本触发人工暂停确认")
})

test("Source modules obey single-file line-count ceilings to prevent monolith drift", () => {
  const folderLimits = {
    "renderer/src": 900,
    sdk: 950,
    core: 950,
    plugins: 950,
    adapters: 950,
    host: 950,
    desktop: 950,
    web: 950,
    tauri: 950,
  }
  const ratchetOverrides = {
    "core/engine.cjs": 1000,
  }
  const violations = []
  for (const [folder, defaultLimit] of Object.entries(folderLimits)) {
    for (const entry of listCodeFiles(folder)) {
      const file = path.join(root, folder, entry)
      const rel = (folder + "/" + entry).replace(/\\/g, "/")
      const limit = ratchetOverrides[rel] ?? defaultLimit
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).length
      if (lines > limit) {
        violations.push(rel + " (" + lines + " 行 > 上限 " + limit + " 行)")
      }
    }
  }
  const cliLines = fs.readFileSync(path.join(root, "cli.cjs"), "utf8").split(/\r?\n/).length
  if (cliLines > 950) violations.push("cli.cjs (" + cliLines + " 行 > 上限 950 行)")
  assert.deepEqual(violations, [], "以下源码文件超出单文件行数红线，请按职责拆分子模块：\n" + violations.join("\n"))
})
