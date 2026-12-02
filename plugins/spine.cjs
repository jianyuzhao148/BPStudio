"use strict"
const { field, pin } = require("../sdk/node.cjs")

module.exports = {
  group: "动画",
  nodes: [{
    id: "spine.viewer-4.1", label: "Spine 4.1 查看器", glyph: "image", style: "file", mode: "pure", width: 284,
    outputs: [pin("asset", "Spine 资源", "JSON")],
    defaults: { skeleton: "", atlas: "", textures: {} },
    fields: [
      field("skeleton", "骨骼文件", "Text", "file", { canvas: false }),
      field("atlas", "图集文件", "Text", "file", { canvas: false }),
    ],
    preview: { kind: "spine-4.1", version: "4.1", extensions: ["skel", "json", "atlas", "png", "webp", "jpg", "jpeg"] },
    async run(ctx) {
      const { skeleton, atlas, textures } = ctx.node.config
      if (!skeleton || !atlas) throw new Error("请选择 Spine 4.1 的骨骼和图集文件")
      return { outputs: { asset: { version: "4.1", skeleton, atlas, textures: textures ?? {} } } }
    },
  }],
}
