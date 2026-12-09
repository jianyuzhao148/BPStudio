"use strict"
const { autoRigGlbToMixamo } = require("./autorig-glb.cjs")

const MODEL_EXT_RE = /\.(?:glb|gltf|fbx|obj)$/i
const ANIM_EXT_RE = /\.(?:fbx|glb|gltf|bvh)$/i
const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v|mkv|ogv)$/i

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
      audit: { tier: "pure", label: "Mixamo 绑骨" },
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
    {
      id: "model3d.video-motion",
      label: "视频提取 3D 动作 (.bvh)",
      glyph: "agent",
      style: "file",
      color: "#38c996",
      mode: "action",
      width: 280,
      audit: { tier: "pure", label: "视频提动作" },
      script: { alias: "videoToMotion", defaultOutput: "motion" },
      inputs: [
        sdk.pin("in", "执行", "Exec", true),
        sdk.pin("video", "人物动作视频", "File"),
        sdk.pin("model", "预览 3D 模型（可选）", "File"),
      ],
      outputs: [
        sdk.pin("done", "完成", "Exec"),
        sdk.pin("failed", "失败", "Exec"),
        sdk.pin("motion", "动作文件 (.bvh)", "File"),
        sdk.pin("report", "提取报告", "JSON"),
        sdk.pin("error", "错误信息", "Text"),
      ],
      defaults: {
        videoPath: "",
        modelPath: "",
        outputName: "video_motion.bvh",
        fps: 30,
        startSec: 0,
        endSec: 0,
        mirror: false,
        rootMotion: true,
        smoothness: 0.5,
      },
      summary: { field: "outputName" },
      fileImport: { field: "videoPath", extensions: ["mp4", "webm", "mov", "m4v", "mkv"] },
      fields: [
        sdk.field("videoPath", "人物视频路径（未连线时生效）", "Text", "file", {
          extensions: ["mp4", "webm", "mov", "m4v", "mkv"],
          canvas: false,
          hint: "选择包含人物全身动作的本地视频，离线提取 33 点 3D 姿态并导出通用 Mixamo 标准 .bvh 动作。",
        }),
        sdk.field("modelPath", "预览 3D 模型路径（可选）", "Text", "file", {
          extensions: ["glb", "gltf", "fbx"],
          canvas: false,
          hint: "连接或指定已绑骨 3D 模型后，提取完成可直接在节点卡片中预览模型播放该视频动作。",
        }),
        sdk.field("outputName", "输出动作文件名 (.bvh)", "Text", "text", {
          canvas: true,
          placeholder: "video_motion.bvh",
        }),
        sdk.field("fps", "提取帧率 (FPS)", "Number", "number", {
          canvas: false,
          hint: "推荐 30 fps（与主流视频帧率对齐，范围 5 ~ 60）。",
        }),
        sdk.field("startSec", "起始时间 (秒)", "Number", "number", {
          canvas: false,
        }),
        sdk.field("endSec", "结束时间 (秒，0=全程)", "Number", "number", {
          canvas: false,
        }),
        sdk.field("mirror", "镜像左右动作", "Boolean", "select", {
          options: [[false, "还原视频原始左右"], [true, "左右镜像翻转"]],
          canvas: false,
        }),
        sdk.field("rootMotion", "启用根位移与下蹲接地", "Boolean", "select", {
          options: [[true, "开启（下蹲接地 + 侧移/跳跃）"], [false, "原地旋转（仅保留下蹲接地）"]],
          canvas: false,
        }),
        sdk.field("smoothness", "平滑度 (0~1)", "Number", "number", {
          canvas: false,
          hint: "默认 0.48；动作很快时可调低（如 0.25），抖动明显时可调高（如 0.7）。",
        }),
      ],
      steps: sdk.describe(["read", "extract", "save"], ["校验输入视频", "提取全身 3D 姿态", "写出 Mixamo BVH"]),
      async run(ctx) {
        const videoPath = await ctx.step("read", async () => {
          const wired = await ctx.input("video")
          const resolved = cleanPath(wired) || cleanPath(ctx.node.config.videoPath)
          if (!resolved) throw new Error("请连接上游视频文件，或在节点属性中选择人物视频 (.mp4 / .webm / .mov)")
          if (!VIDEO_EXT_RE.test(resolved)) {
            throw new Error("不支持的视频格式（需 .mp4 / .webm / .mov / .m4v / .mkv）：" + resolved)
          }
          return resolved
        }, (value) => fileStem(value))

        const previewModel = cleanPath(await ctx.input("model")) || cleanPath(ctx.node.config.modelPath)
        const fps = Math.min(60, Math.max(5, Math.round(Number(ctx.node.config.fps) || 24)))
        const startSec = Math.max(0, Number(ctx.node.config.startSec) || 0)
        const endSec = Math.max(0, Number(ctx.node.config.endSec) || 0)
        const mirror = ctx.node.config.mirror === true
        const rootMotion = ctx.node.config.rootMotion !== false
        const smoothness = Number.isFinite(Number(ctx.node.config.smoothness)) ? Number(ctx.node.config.smoothness) : 0.48

        const extracted = await ctx.step("extract", async () => {
          if (ctx.services?.demo) {
            return {
              name: fileStem(videoPath),
              bvhText: [
                "HIERARCHY",
                "ROOT mixamorigHips",
                "{",
                "  OFFSET 0.0000 0.9500 0.0000",
                "  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation",
                "  End Site",
                "  {",
                "    OFFSET 0.0000 0.2000 0.0000",
                "  }",
                "}",
                "MOTION",
                "Frames: 2",
                "Frame Time: " + (1 / fps).toFixed(6),
                "0.0000 0.0000 0.0000 0.0000 0.0000 0.0000",
                "0.0000 0.0000 0.0000 0.0000 0.0000 0.0000",
                "",
              ].join("\n"),
              fps,
              duration: Number((1 / fps).toFixed(4)),
              frameCount: 2,
              trackedFrames: 2,
              fullBodyFrames: 2,
              boneCount: 22,
            }
          }
          if (typeof ctx.services?.renderModel3dFrames !== "function") {
            throw new Error("当前运行环境不支持视频动作提取（请在桌面版或 Web 浏览器版 BP Studio 中运行）")
          }
          return ctx.services.renderModel3dFrames({
            task: "video-to-motion",
            videoPath,
            name: fileStem(videoPath),
            fps,
            startSec,
            endSec,
            mirror,
            rootMotion,
            smoothness,
          }, ctx.signal)
        }, (info) => info.frameCount + " 帧 · " + info.fps + "fps")

        const outPath = await ctx.step("save", async () => {
          const rawName = cleanPath(ctx.node.config.outputName) || (fileStem(videoPath) + ".bvh")
          const safeName = rawName.toLowerCase().endsWith(".bvh") ? rawName : rawName + ".bvh"
          const bytes = new TextEncoder().encode(String(extracted.bvhText || ""))
          return ctx.services.saveArtifact(safeName, bytes, ctx.signal)
        }, (value) => fileStem(value))

        const report = {
          sourceVideo: videoPath,
          outputPath: outPath,
          fps: extracted.fps,
          duration: extracted.duration,
          frameCount: extracted.frameCount,
          trackedFrames: extracted.trackedFrames,
          fullBodyFrames: extracted.fullBodyFrames,
          boneCount: extracted.boneCount,
          format: "BVH (Mixamo mixamorig:*)",
        }
        const result = sdk.action({
          motion: { kind: "file", path: outPath },
          report,
        })
        if (previewModel && MODEL_EXT_RE.test(previewModel)) {
          result.preview = {
            kind: "model-3d",
            title: (ctx.node.name || "视频动作预览") + " · " + extracted.frameCount + " 帧",
            modelPath: previewModel,
            animations: [{ name: fileStem(outPath), path: outPath }],
            defaultAnimation: fileStem(outPath),
            height: 280,
          }
        }
        return result
      },
    },
  ],
})
