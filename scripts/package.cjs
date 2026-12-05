"use strict"
const { packager } = require("@electron/packager")
const path = require("node:path")
const root = path.resolve(__dirname, "..")

packager({
  dir: root, out: path.join(root, "release"),
  platform: process.platform, arch: process.arch,
  icon: path.join(root, "renderer", "bp-studio"),
  appBundleId: "com.electron.blueprint-studio",
  electronVersion: require("electron/package.json").version,
  asar: true, overwrite: true, prune: true,
  ignore: [
    /^\/(?:\.git|release|test|qa-profile|web-dist|docs|skills|scripts|web|examples)($|\/)/,
    /^\/renderer\/src($|\/)/,
    /\/AGENTS\.md$/,
    /^\/[^/]+\.md$/,
  ],
}).then((paths) => paths.forEach((item) => console.log(item)))
  .catch((error) => { console.error(error.message); process.exitCode = 1 })
