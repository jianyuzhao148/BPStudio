"use strict"
const { packager } = require("@electron/packager")
const path = require("node:path")
const root = path.resolve(__dirname, "..")

packager({
  dir: root, out: path.join(root, "release"), name: "Blueprint Studio",
  platform: process.platform, arch: process.arch,
  electronVersion: require("electron/package.json").version,
  asar: true, overwrite: true, prune: true,
  ignore: [/^\/(release|test|qa-profile|web-dist)($|\/)/],
}).then((paths) => paths.forEach((item) => console.log(item)))
  .catch((error) => { console.error(error.message); process.exitCode = 1 })
