"use strict"

module.exports = (sdk) => sdk.definePlugin({
  group: "动画（外部扩展）",
  nodes: [
    {
      id: "spine.viewer-4.1",
      label: "Spine 4.1 资源节点",
      glyph: "image",
      style: "file",
      mode: "pure",
      width: 260,
      outputs: [
        sdk.pin("asset", "Spine 资源", "JSON"),
        sdk.pin("animations", "动画名列表", "Text[]"),
      ],
      defaults: { skeleton: "", atlas: "", textures: {} },
      fields: [
        sdk.field("skeleton", "骨骼文件 (.skel / .json)", "Text", "file", { required: "请选择 Spine 4.1 的骨骼文件" }),
        sdk.field("atlas", "图集文件 (.atlas)", "Text", "file", { required: "请选择 Spine 4.1 的图集文件" }),
      ],
      preview: {
        kind: "kv",
        fields: [
          { id: "skeleton", label: "骨骼" },
          { id: "atlas", label: "图集" },
        ],
      },
      async run(ctx) {
        const { skeleton, atlas, textures } = ctx.node.config
        if (!skeleton || !atlas) throw new Error("请选择 Spine 4.1 的骨骼和图集文件")
        let animations = []
        let spineVersion = "4.1"
        if (/\.json$/i.test(String(skeleton)) && typeof ctx.services?.readText === "function") {
          try {
            const raw = await ctx.services.readText(skeleton)
            const parsed = JSON.parse(raw)
            if (parsed?.skeleton?.spine) spineVersion = String(parsed.skeleton.spine)
            if (parsed?.animations && typeof parsed.animations === "object") {
              animations = Object.keys(parsed.animations)
            }
          } catch {}
        }
        const asset = { version: spineVersion, skeleton, atlas, textures: textures ?? {}, animations }
        return {
          outputs: { asset, animations },
          preview: {
            kind: "kv",
            title: "Spine " + spineVersion + " 资源",
            items: [
              { label: "骨骼", value: String(skeleton) },
              { label: "图集", value: String(atlas) },
              { label: "动画数", value: String(animations.length) },
            ],
          },
        }
      },
    },
  ],
})
