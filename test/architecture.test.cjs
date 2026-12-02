"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")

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

test("SDK, core, plugins, adapters, host, desktop/web and renderer enforce architecture boundaries", () => {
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

  const portableHostFiles = new Set(["providers.cjs", "agent-runtime.cjs", "mcp.cjs", "skills.cjs", "probes.cjs"])
  for (const entry of listCodeFiles("host")) {
    const file = path.join(root, "host", entry)
    for (const specifier of readImports(file)) {
      if (specifier.startsWith(".")) {
        const resolved = path.relative(root, path.resolve(path.dirname(file), specifier)).split(path.sep)[0]
        assert.ok(["host", "core", "plugins", "adapters", "sdk"].includes(resolved),
          "host/" + entry + " crosses boundary: " + specifier)
      }
      if (portableHostFiles.has(entry)) {
        assert.ok(!specifier.startsWith("node:"), "host/" + entry + " must stay browser-Worker portable: " + specifier)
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

  const studio = fs.readFileSync(path.join(root, "renderer/studio.js"), "utf8")
  assert.deepEqual(readImports(path.join(root, "renderer/studio.js")), [])
  assert.match(studio, /window\.blueprint/)

  const html = fs.readFileSync(path.join(root, "renderer/index.html"), "utf8")
  assert.deepEqual([...html.matchAll(/<script\s+src="([^"]+)"/g)].map((match) => match[1]), ["../sdk/ports.js", "../sdk/layout.js", "studio.js"])
})
