"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const { checkDependencies, checkHostInputs } = require("./check-architecture.cjs")

const core = (...dependencies) => ({ packages: [{ name: "bp-core", dependencies }] })

test("拒绝改名的桌面依赖和反向依赖", () => {
  for (const name of ["tauri-plugin-dialog", "wry", "bp-cli", "bp-studio"]) {
    assert.throws(() => checkDependencies(core({ name, rename: "helper" }), {}), /bp-core 禁止依赖/)
  }
})

test("拒绝主程序引入行业依赖，包括 npm 别名", () => {
  assert.throws(() => checkDependencies(core(), { devDependencies: { scene: "npm:three@latest" } }), /行业依赖/)
  assert.throws(() => checkDependencies(core(), { dependencies: { "@mediapipe/tasks-vision": "*" } }), /行业依赖/)
})

test("宿主构建禁止直接捆绑插件源码或其依赖", () => {
  checkHostInputs(["renderer/src/main.js", "tauri/bridge.js", "node_modules/@tauri-apps/api/core.js", "node_modules/shared/index.js"])
  for (const file of ["examples/plugins/sample/web/preview.js", "examples/plugin-web/module.js", "node_modules/three/index.js", "node_modules/a/node_modules/three/index.js"]) {
    assert.throws(() => checkHostInputs([file]), /边界外/)
  }
})
