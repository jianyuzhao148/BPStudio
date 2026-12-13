"use strict"
const { autoRigGlbToMixamo } = require("./autorig-glb.cjs")

const MODEL_EXT_RE = /\.(?:glb|gltf|fbx|obj)$/i
const ANIM_EXT_RE = /\.(?:fbx|glb|gltf|bvh)$/i

function cleanPath(value) {
  if (typeof value === "string") return value.trim()
  if (value && typeof value === "object" && typeof value.path === "string") return value.path.trim()
  return ""
}

function fileStem(filepath) {
  const base = String(filepath ?? "").split(/[\\/]/).pop() || ""
  return base.replace(/\.[^.]+$/, "") || base
}

function normalizeAnimations(items, excludePath) {
  const normalizedExclude = String(excludePath ?? "").replace(/\\/g, "/").toLowerCase()
  const seen = new Set()
  const out = []
  for (const raw of Array.isArray(items) ? items : []) {
    const filePath = cleanPath(raw)
    if (!filePath || !ANIM_EXT_RE.test(filePath)) continue
    const key = filePath.replace(/\\/g, "/").toLowerCase()
    if (key === normalizedExclude || seen.has(key)) continue
    seen.add(key)
    const label = (raw && typeof raw === "object" && typeof raw.name === "string" && raw.name.trim())
      ? raw.name.trim()
      : fileStem(filePath)
    out.push({ name: label, path: filePath })
  }
  out.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
  return out
}

module.exports = (sdk) => sdk.definePlugin({
  group: "3D 与骨骼动画（外部扩展）",
  nodes: [
    {
      id: "model3d.preview",
      webPreview: {
        extensions: ["glb", "gltf", "fbx", "obj", "bvh"]
      },
      label: "3D 模型与动作预览",
      glyph: "image",
      style: "file",
      color: "#4d96ff",
      mode: "action",
      width: 340,
      audit: { tier: "gate", label: "3D 动作预览" },
      script: { alias: "preview3d", defaultOutput: "summary" },
      inputs: [
        sdk.pin("in", "执行", "Exec", true),
        sdk.pin("model", "3D 模型", "File"),
        sdk.pin("animations", "动作文件列表", "File[]"),
        sdk.pin("rightHandProp", "右手武器/法器 (.glb)", "File"),
        sdk.pin("leftHandProp", "左手武器/副手 (.glb)", "File"),
      ],
      outputs: [
        sdk.pin("done", "完成", "Exec"),
        sdk.pin("model", "3D 模型", "File"),
        sdk.pin("animationNames", "动作列表", "Text[]"),
        sdk.pin("summary", "预览摘要", "JSON"),
      ],
      defaults: {
        modelPath: "",
        animationsDir: "",
        defaultAnimation: "",
        showSkeleton: false,
        showOutline: false,
        outlineWidth: 2.2,
        outlineColor: "#24191e",
        rightHandPropPath: "",
        leftHandPropPath: "",
        propGrip: "bottom",
        propScale: 0.68,
        propOffset: "0,0,0",
        propRotation: "0,0,0",
        viewerHeight: 300,
      },
      summary: { field: "defaultAnimation" },
      fileImport: { field: "modelPath", extensions: ["glb", "gltf", "fbx", "obj"] },
      fields: [
        sdk.field("modelPath", "默认 3D 模型路径（未连线时生效）", "Text", "file", {
          canvas: false,
          hint: "可直接连接上游 Comfy 绑骨节点输出的 File，或在此手动选择本地 .glb/.fbx 模型。",
        }),
        sdk.field("animationsDir", "Mixamo 动作目录（未连线时自动扫描）", "Text", "text", {
          canvas: false,
          placeholder: "例如 mixamo-animations",
          hint: "支持直接连接上游 file.list-dir 的 files 引脚；若未连线且填写此目录，将自动扫描目录下的 .fbx/.glb/.bvh 动作。",
        }),
        sdk.field("defaultAnimation", "默认播放动作名（可选）", "Text", "text", {
          canvas: true,
          placeholder: "留空默认播放首个动作，例如 Idle",
        }),
        sdk.field("showSkeleton", "初始显示骨骼", "Boolean", "select", {
          options: [[false, "隐藏骨骼"], [true, "显示骨骼"]],
          canvas: false,
        }),
        sdk.field("showOutline", "初始显示 2D 卡通描边", "Boolean", "select", {
          options: [[false, "关闭描边"], [true, "开启卡通描边"]],
          canvas: false,
        }),
        sdk.field("outlineWidth", "3D 描边粗细 (px)", "Number", "number", {
          canvas: false,
          hint: "实时卡通描边屏幕像素宽度（推荐 1.5 ~ 3.0 px）。",
        }),
        sdk.field("outlineColor", "3D 描边颜色", "Text", "text", {
          canvas: false,
          placeholder: "#24191e",
        }),
        sdk.field("rightHandPropPath", "右手武器/法器路径（未连线时生效）", "Text", "file", {
          extensions: ["glb", "gltf", "fbx", "obj"],
          canvas: false,
          hint: "自动刚性挂载到 RightHand 骨骼，随动作实时挥舞并支持 3D 描边。",
        }),
        sdk.field("leftHandPropPath", "左手武器/副手路径（未连线时生效）", "Text", "file", {
          extensions: ["glb", "gltf", "fbx", "obj"],
          canvas: false,
        }),
        sdk.field("propGrip", "武器握柄对齐方式", "Text", "select", {
          canvas: false,
          options: [
            ["bottom", "底部握柄（剑/斧/锤/魔杖）"],
            ["middle", "中段握持（长法杖/长枪）"],
            ["center", "中心挂载（盾牌/法球/书籍）"],
          ],
        }),
        sdk.field("propScale", "武器相对身高比例", "Number", "number", {
          canvas: false,
        }),
        sdk.field("propOffset", "武器位置偏移 (x,y,z)", "Text", "text", {
          canvas: false,
          placeholder: "0,0,0",
        }),
        sdk.field("propRotation", "武器角度旋转 (rx,ry,rz °)", "Text", "text", {
          canvas: false,
          placeholder: "-85,0,0",
          hint: "Mixamo 右手刀剑正握推荐 -85,0,0；反手握刀推荐 85,0,0；沿手指方向保持 0,0,0。",
        }),
        sdk.field("viewerHeight", "画布预览高度 (px)", "Number", "number", {
          canvas: false,
        }),
      ],
      preview: {
        kind: "model-3d",
        field: "modelPath",
        title: "3D 模型与动作预览",
        height: 280,
        emptyText: "运行蓝图或选择 .glb / .fbx 模型后，可在此 360° 浏览并切换 Mixamo 动作",
      },
      steps: sdk.describe(["model", "animations", "render"], ["解析 3D 模型", "装配 Mixamo 动作列表", "生成交互预览"]),
      async run(ctx) {
        const modelPath = await ctx.step("model", async () => {
          const wired = await ctx.input("model")
          const resolved = cleanPath(wired) || cleanPath(ctx.node.config.modelPath)
          if (!resolved) throw new Error("请连接上游 3D 模型输出，或在节点属性中指定 3D 模型文件 (.glb / .fbx)")
          if (!MODEL_EXT_RE.test(resolved)) {
            throw new Error("不支持的 3D 模型文件格式（需 .glb / .gltf / .fbx / .obj）：" + resolved)
          }
          return resolved
        }, (value) => fileStem(value))

        const animations = await ctx.step("animations", async () => {
          const wiredList = await ctx.input("animations")
          if (Array.isArray(wiredList) && wiredList.length) {
            return normalizeAnimations(wiredList, modelPath)
          }
          const dir = cleanPath(ctx.node.config.animationsDir)
          if (dir && typeof ctx.services?.listDir === "function") {
            try {
              const listed = await ctx.services.listDir(dir, "fbx,glb,gltf,bvh")
              return normalizeAnimations(listed?.files ?? [], modelPath)
            } catch (error) {
              ctx.log("扫描 Mixamo 动作目录失败（仍可浏览静止模型）：" + (error?.message || String(error)), "warn")
              return []
            }
          }
          return []
        }, (list) => list.length + " 个动作")

        const animationNames = animations.map((item) => item.name)
        const summary = await ctx.step("render", () => ({
          modelPath,
          modelName: fileStem(modelPath),
          animationCount: animations.length,
          animations: animationNames,
        }), (info) => info.modelName + " · " + info.animationCount + " 个动作")

        const parseVec3 = (raw) => {
          if (Array.isArray(raw) && raw.length >= 3) return raw.slice(0, 3).map((n) => Number(n) || 0)
          const nums = String(raw ?? "").split(/[,\s]+/).map(Number).filter(Number.isFinite)
          return nums.length >= 3 ? [nums[0], nums[1], nums[2]] : [0, 0, 0]
        }
        const props = []
        const rProp = cleanPath(await ctx.input("rightHandProp")) || cleanPath(ctx.node.config.rightHandPropPath)
        const lProp = cleanPath(await ctx.input("leftHandProp")) || cleanPath(ctx.node.config.leftHandPropPath)
        const propBase = {
          grip: String(ctx.node.config.propGrip || "bottom"),
          scale: Number.isFinite(Number(ctx.node.config.propScale)) ? Number(ctx.node.config.propScale) : 0.68,
          offset: parseVec3(ctx.node.config.propOffset),
          rotation: parseVec3(ctx.node.config.propRotation),
        }
        if (rProp && MODEL_EXT_RE.test(rProp)) props.push({ ...propBase, path: rProp, bone: "righthand" })
        if (lProp && MODEL_EXT_RE.test(lProp)) props.push({ ...propBase, path: lProp, bone: "lefthand" })

        const height = Number.isFinite(Number(ctx.node.config.viewerHeight))
          ? Math.min(640, Math.max(160, Math.round(Number(ctx.node.config.viewerHeight))))
          : 300
        const result = sdk.action({
          model: { kind: "file", path: modelPath },
          animationNames,
          summary: { ...summary, propCount: props.length },
        })
        result.preview = {
          kind: "model-3d",
          title: ctx.node.name || "3D 模型与 Mixamo 动作预览",
          modelPath,
          animations,
          props,
          defaultAnimation: cleanPath(ctx.node.config.defaultAnimation),
          showSkeleton: ctx.node.config.showSkeleton === true,
          showOutline: ctx.node.config.showOutline === true,
          outlineWidth: Number.isFinite(Number(ctx.node.config.outlineWidth)) ? Number(ctx.node.config.outlineWidth) : 2.2,
          outlineColor: String(ctx.node.config.outlineColor || "#24191e"),
          height,
        }
        return result
      },
    },
    {
      id: "model3d.autorig",
      label: "自动绑骨 (Mixamo 标准骨骼)",
      glyph: "agent",
      style: "data",
      color: "#57c5b6",
      mode: "action",
      width: 240,
      audit: { tier: "side-effect", label: "写出绑骨模型" },
      script: { alias: "autorig3d", defaultOutput: "model" },
      inputs: [
        sdk.pin("in", "执行", "Exec", true),
        sdk.pin("model", "待绑骨 3D 模型 (.glb)", "File"),
      ],
      outputs: [
        sdk.pin("done", "完成", "Exec"),
        sdk.pin("failed", "失败", "Exec"),
        sdk.pin("model", "已绑骨模型 (.glb)", "File"),
        sdk.pin("report", "骨骼报告", "JSON"),
        sdk.pin("error", "错误信息", "Text"),
      ],
      defaults: {
        modelPath: "",
        outputName: "character_mixamo_rigged.glb",
        previewSkeleton: true,
      },
      summary: { field: "outputName" },
      fields: [
        sdk.field("modelPath", "默认输入 .glb（未连线时生效）", "Text", "file", {
          extensions: ["glb"],
          canvas: false,
          hint: "直接连接上游 3D 生成节点输出的 File 引脚即可；本地 CPU 全开源自动拟合 Mixamo 22 骨并保留全部 PBR 贴图。",
        }),
        sdk.field("outputName", "输出文件名", "Text", "text", {
          canvas: true,
          placeholder: "character_mixamo_rigged.glb",
        }),
        sdk.field("previewSkeleton", "预览时默认显示骨骼", "Boolean", "select", {
          options: [[true, "显示骨骼"], [false, "隐藏骨骼"]],
          canvas: false,
        }),
      ],
      steps: sdk.describe(["read", "rig", "save"], ["读取 3D 网格", "拟合 Mixamo 骨骼与权重", "写出绑骨 GLB"]),
      async run(ctx) {
        const sourcePath = await ctx.step("read", async () => {
          const wired = await ctx.input("model")
          const resolved = cleanPath(wired) || cleanPath(ctx.node.config.modelPath)
          if (!resolved) throw new Error("请连接上游生成的 3D 模型 (.glb)，或在节点属性中指定文件")
          if (!/\.glb$/i.test(resolved)) throw new Error("自动绑骨当前仅支持二进制 .glb 格式：" + resolved)
          return resolved
        }, (value) => fileStem(value))

        const rigged = await ctx.step("rig", async () => {
          const rawBytes = await ctx.services.readBinary(sourcePath)
          return autoRigGlbToMixamo(rawBytes)
        }, (info) => info.boneCount + " 骨 · " + info.detectedPose)

        const outPath = await ctx.step("save", async () => {
          const rawName = cleanPath(ctx.node.config.outputName) || (fileStem(sourcePath) + "_mixamo_rigged.glb")
          const safeName = rawName.toLowerCase().endsWith(".glb") ? rawName : rawName + ".glb"
          return ctx.services.saveArtifact(safeName, rigged.bytes, ctx.signal)
        }, (value) => fileStem(value))

        const report = {
          sourcePath,
          outputPath: outPath,
          boneCount: rigged.boneCount,
          vertexCount: rigged.vertexCount,
          height: rigged.height,
          detectedPose: rigged.detectedPose,
          skeletonStandard: "Mixamo (mixamorig:*)",
        }
        const result = sdk.action({
          model: { kind: "file", path: outPath },
          report,
        })
        result.preview = {
          kind: "model-3d",
          title: (ctx.node.name || "Mixamo 绑骨结果") + " · " + rigged.detectedPose,
          modelPath: outPath,
          animations: [],
          showSkeleton: ctx.node.config.previewSkeleton !== false,
          height: 240,
        }
        return result
      },
    },
  ],
})
