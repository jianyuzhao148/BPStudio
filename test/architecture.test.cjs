"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { buildRenderer } = require("../scripts/build-renderer.cjs")

const root = path.join(__dirname, "..")
const importsPattern = /(?:\brequire\(\s*|\bfrom\s+|\bimport\(\s*)["']([^"']+)["']/g
const portable = { sdk: ["sdk"], core: ["core", "sdk"], plugins: ["plugins", "sdk"] }
const adapterAllowedPackages = new Set(["exceljs", "fast-xml-parser"])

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

  for (const folder of ["desktop", "web"]) {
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
    for (const specifier of readImports(file)) {
      assert.ok(specifier.startsWith("./"), "renderer/src/" + entry + " may only import sibling modules: " + specifier)
    }
  }
  assert.ok(usesBridge, "renderer/src must communicate with host via window.blueprint")

  const studioPath = path.join(root, "renderer/studio.js")
  if (!fs.existsSync(studioPath)) await buildRenderer()
  const studio = fs.readFileSync(studioPath, "utf8")
  assert.deepEqual(readImports(studioPath), [])
  assert.match(studio, /window\.blueprint/)

  const diagnosticsSource = fs.readFileSync(path.join(root, "core/diagnostics.cjs"), "utf8")
  assert.ok(!/\.typeId\s*===\s*["']/.test(diagnosticsSource) && !/\.includes\(\s*\w+\.typeId\s*\)/.test(diagnosticsSource),
    "core/diagnostics.cjs must not hardcode plugin node typeIds; declare required fields or diagnose(ctx) in plugins instead")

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

test("Desktop preload and Web bridge expose an identical window.blueprint API contract", () => {
  const desktopKeys = extractBlueprintObjectKeys(
    path.join(root, "desktop/preload.cjs"),
    /contextBridge\.exposeInMainWorld\(\s*["']blueprint["']\s*,\s*\{/
  )
  const webKeys = extractBlueprintObjectKeys(
    path.join(root, "web/bridge.js"),
    /^window\.blueprint\s*=\s*\{/
  )
  assert.ok(desktopKeys.length >= 30, "window.blueprint should declare full bridge API")
  assert.deepEqual(webKeys, desktopKeys,
    "桌面端 desktop/preload.cjs 与 Web 端 web/bridge.js 的 window.blueprint 方法契约必须 1:1 对齐")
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

  const automationSrc = fs.readFileSync(path.join(root, "plugins/automation.cjs"), "utf8")
  assert.match(automationSrc, /\bclassifyExecRisk\s*\(/, "plugins/automation.cjs 必须对 system.exec 做高危命令风险检测")
  assert.match(automationSrc, /\bctx\.pause\s*\(/, "plugins/automation.cjs 必须对高危命令触发人工暂停确认")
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
  assert.deepEqual(violations, [], "以下源码文件超出单文件行数红线，请按职责拆分子模块：\n" + violations.join("\n"))
})
