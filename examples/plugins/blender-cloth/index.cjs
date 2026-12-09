"use strict"
const fs = require("node:fs")
const path = require("node:path")
const { resolveBlenderBinary, probeBlender } = require("./blender-detect.cjs")

const MODEL_EXT_RE = /\.(?:glb|gltf|fbx)$/i
const ANIM_EXT_RE = /\.(?:fbx|glb|gltf|bvh)$/i
const SCRIPT_PATH = path.join(__dirname, "sim_cloth_hair.py")

function cleanPath(value) {
  if (typeof value === "string") return value.trim()
  if (value && typeof value === "object" && typeof value.path === "string") return value.path.trim()
  return ""
}

function fileStem(filepath) {
  const base = String(filepath ?? "").split(/[\\/]/).pop() || ""
  return base.replace(/\.[^.]+$/, "") || base
}

function normalizeRelOutput(raw, fallback) {
  const clean = String(raw ?? "").trim().replace(/\\/g, "/")
  if (!clean) return fallback
  return /\.glb$/i.test(clean) ? clean : (clean.replace(/\.[^/.]+$/, "") + ".glb")
}

module.exports = (sdk) => sdk.definePlugin({
  group: "Blender 无头物理与材质（外部扩展）",
  settings: [
    {
      id: "blenderPath",
      label: "本地 Blender 可执行文件路径（留空自动探测）",
      type: "Text",
      editor: "text",
      default: "",
      placeholder: "例如 C:\\Program Files\\Blender Foundation\\Blender 4.3\\blender.exe",
    },
  ],
  probes: [
    { id: "checkBlender", label: "检测本地 Blender", run: probeBlender },
  ],
  nodes: [
    {
      id: "blender.cloth-sim",
      label: "Blender 布料与头发物理烘焙",
      glyph: "agent",
      style: "data",
      color: "#ff8c42",
      mode: "action",
      width: 300,
      audit: { tier: "side-effect", label: "Blender 无头布料解算" },
      script: { alias: "blenderClothSim", defaultOutput: "model" },
      inputs: [
        sdk.pin("in", "执行", "Exec", true),
        sdk.pin("model", "绑骨 3D 模型 (.glb)", "File"),
        sdk.pin("animation", "Mixamo 动作 (可选)", "File"),
        sdk.pin("fps", "模拟帧率 (FPS)", "Number"),
      ],
      outputs: [
        sdk.pin("done", "完成", "Exec"),
        sdk.pin("failed", "失败", "Exec"),
        sdk.pin("model", "烘焙后模型 (.glb)", "File"),
        sdk.pin("report", "物理烘焙报告", "JSON"),
        sdk.pin("error", "错误信息", "Text"),
      ],
      defaults: {
        modelPath: "",
        animationPath: "",
        outputPath: "output/character_cloth_baked.glb",
        partMode: "auto",
        skirtParts: "skirt,dress,cloth,coat,cape,ribbon,sash",
        hairParts: "hair,ponytail,bangs,hat,pom",
        enableSkirtCloth: true,
        enableHairPhysics: true,
        clothPreset: "chibi_flared",
        enhanceMaterials: true,
        fps: 24,
        preRollFrames: 8,
        qualitySteps: 8,
        collisionDistance: 0.015,
        maxFrames: 160,
        maxMorphKeys: 32,
        timeoutSeconds: 300,
      },
      summary: {
        field: "clothPreset",
        map: {
          silk: "丝绸飘带预设",
          cotton: "棉布裙摆预设",
          chibi_flared: "Q 版蓬蓬裙预设",
          leather: "硬挺披风预设",
        },
      },
      fields: [
        sdk.field("modelPath", "默认 3D 模型路径（未连线时生效）", "Text", "file", {
          extensions: ["glb", "gltf", "fbx"],
          canvas: false,
          hint: "支持直接连接上游 Tripo / 开源自动绑骨节点输出的 .glb，也支持多部件拆件后的 .glb。",
        }),
        sdk.field("animationPath", "默认 Mixamo 动作路径（可选，未连线时生效）", "Text", "file", {
          extensions: ["fbx", "glb", "bvh"],
          canvas: false,
          hint: "留空时将模拟模型内嵌动作；指定外部 Mixamo .fbx/.glb 时自动重定向骨骼并解算布料与头发物理。",
        }),
        sdk.field("outputPath", "烘焙输出路径 (.glb)", "Text", "text", {
          canvas: false,
          placeholder: "output/character_cloth_baked.glb",
        }),
        sdk.field("clothPreset", "布料物理预设", "Text", "select", {
          options: [
            ["chibi_flared", "Q 版蓬蓬裙 / 厚毛边（推荐）"],
            ["cotton", "常规棉布裙摆（自然褶皱）"],
            ["silk", "轻盈丝绸 / 长飘带"],
            ["leather", "硬挺外套 / 披风"],
          ],
          canvas: true,
        }),
        sdk.field("partMode", "部件识别方式", "Text", "select", {
          options: [
            ["auto", "自动（多部件按名匹配 / 单网格按骨骼空间自动分区）"],
            ["parts", "仅按部件名匹配（适合 Tripo 拆件模型）"],
            ["regions", "强制按 Mixamo 骨骼空间自动分区"],
          ],
          canvas: true,
        }),
        sdk.field("enableSkirtCloth", "启用裙摆 / 飘带布料物理", "Boolean", "select", {
          options: [[true, "开启"], [false, "关闭"]],
          canvas: true,
        }),
        sdk.field("enableHairPhysics", "启用头发 / 帽球物理", "Boolean", "select", {
          options: [[true, "开启"], [false, "关闭"]],
          canvas: true,
        }),
        sdk.field("enhanceMaterials", "增强实时 PBR 材质（布料 Sheen / 头发高光）", "Boolean", "select", {
          options: [[true, "开启"], [false, "关闭"]],
          canvas: true,
        }),
        sdk.field("skirtParts", "裙摆 / 飘带子网格关键词（逗号分隔）", "Text", "text", {
          canvas: false,
        }),
        sdk.field("hairParts", "头发 / 帽球子网格关键词（逗号分隔）", "Text", "text", {
          canvas: false,
        }),
        sdk.field("fps", "物理模拟帧率 (FPS)", "Number", "number", {
          canvas: false,
        }),
        sdk.field("preRollFrames", "预热垂落帧数", "Number", "number", {
          canvas: false,
        }),
        sdk.field("qualitySteps", "布料解算质量步数 (3–25)", "Number", "number", {
          canvas: false,
        }),
        sdk.field("collisionDistance", "身体碰撞安全间距 (m)", "Number", "number", {
          canvas: false,
        }),
        sdk.field("maxFrames", "最大模拟帧数上限", "Number", "number", {
          canvas: false,
        }),
        sdk.field("maxMorphKeys", "最大形态键采样数（控制 GLB 体积）", "Number", "number", {
          canvas: false,
        }),
        sdk.field("timeoutSeconds", "最长解算超时 (秒)", "Number", "number", {
          canvas: false,
        }),
      ],
      steps: sdk.describe(
        ["prepare", "simulate", "collect"],
        ["准备 Blender 物理任务", "无头 Blender 布料/头发解算与烘焙", "读取烘焙报告与产物"]
      ),
      async run(ctx) {
        const cfg = ctx.node.config || {}
        const job = await ctx.step("prepare", async () => {
          const modelPath = cleanPath(await ctx.input("model")) || cleanPath(cfg.modelPath)
          if (!modelPath) {
            throw new Error("请连接上游绑骨 3D 模型输出，或在节点属性中指定 .glb / .fbx 文件")
          }
          if (!MODEL_EXT_RE.test(modelPath)) {
            throw new Error("不支持的 3D 模型格式（需 .glb / .gltf / .fbx）：" + modelPath)
          }
          const animationPath = cleanPath(await ctx.input("animation")) || cleanPath(cfg.animationPath)
          if (animationPath && !ANIM_EXT_RE.test(animationPath)) {
            throw new Error("不支持的动作文件格式（需 .fbx / .glb / .gltf / .bvh）：" + animationPath)
          }
          const wiredFps = await ctx.input("fps")
          const fps = Math.min(60, Math.max(8, Math.round(Number(wiredFps ?? cfg.fps) || 24)))
          const outputPath = normalizeRelOutput(cfg.outputPath, "output/" + fileStem(modelPath) + "_cloth_baked.glb")
          const reportPath = outputPath.replace(/\.glb$/i, ".cloth-report.json")
          const scriptRel = ".bpstudio-blender/sim_cloth_hair.py"
          const jobRel = ".bpstudio-blender/job-" + Date.now() + ".json"
          const blenderBin = resolveBlenderBinary(ctx.pluginConfig?.blenderPath)

          const payload = {
            modelPath,
            animationPath,
            outputPath,
            reportPath,
            partMode: String(cfg.partMode || "auto"),
            skirtParts: String(cfg.skirtParts || "skirt,dress,cloth,coat,cape,ribbon,sash"),
            hairParts: String(cfg.hairParts || "hair,ponytail,bangs,hat,pom"),
            enableSkirtCloth: cfg.enableSkirtCloth !== false,
            enableHairPhysics: cfg.enableHairPhysics !== false,
            clothPreset: String(cfg.clothPreset || "chibi_flared"),
            enhanceMaterials: cfg.enhanceMaterials !== false,
            fps,
            preRollFrames: Math.min(48, Math.max(0, Math.round(Number(cfg.preRollFrames) || 8))),
            qualitySteps: Math.min(25, Math.max(3, Math.round(Number(cfg.qualitySteps) || 8))),
            collisionDistance: Math.min(0.08, Math.max(0.002, Number(cfg.collisionDistance) || 0.015)),
            maxFrames: Math.min(480, Math.max(8, Math.round(Number(cfg.maxFrames) || 160))),
            maxMorphKeys: Math.min(120, Math.max(4, Math.round(Number(cfg.maxMorphKeys) || 32))),
          }

          let scriptFile = scriptRel
          let jobFile = jobRel
          if (!ctx.services?.demo) {
            if (typeof ctx.services?.writeBinary !== "function" || typeof ctx.services?.exec !== "function") {
              throw new Error("当前宿主缺少本地文件写入或命令执行能力（请在桌面版或 CLI 环境运行 Blender 物理模拟）")
            }
            const enc = new TextEncoder()
            const pySource = fs.readFileSync(SCRIPT_PATH, "utf8")
            scriptFile = await ctx.services.writeBinary(scriptRel, enc.encode(pySource))
            jobFile = await ctx.services.writeBinary(jobRel, enc.encode(JSON.stringify(payload, null, 2)))
          }

          return { blenderBin, scriptFile, jobFile, payload }
        }, (info) => fileStem(info.payload.modelPath) + " · " + info.payload.clothPreset)

        if (ctx.services?.demo) {
          const demoReport = {
            demo: true,
            blenderVersion: "demo",
            ...job.payload,
            simulatedMeshes: ["CharacterMesh"],
            colliderCount: 11,
            skirtVertices: 840,
            hairVertices: 520,
            frameRange: [1, 30],
            sampledMorphFrames: 16,
            bakedShapeKeys: 16,
          }
          return sdk.action({
            model: { kind: "file", path: job.payload.outputPath },
            report: demoReport,
            error: "",
          })
        }

        const timeoutMs = Math.min(1800, Math.max(30, Number(cfg.timeoutSeconds) || 300)) * 1000
        await ctx.step("simulate", async () => {
          const res = await ctx.services.exec({
            command: job.blenderBin,
            args: [
              "--background",
              "--factory-startup",
              "--python-exit-code",
              "1",
              "--python",
              job.scriptFile,
              "--",
              job.jobFile,
            ],
            timeoutMs,
            onLine(line, isErr) {
              if (line.startsWith("[BP_BLENDER]")) {
                ctx.log(line.replace(/^\[BP_BLENDER\]\s*/, ""), "info")
              } else if (isErr && /error|exception|traceback/i.test(line)) {
                ctx.log("Blender: " + line, "warn")
              }
            },
          })
          if (res?.exitCode !== 0) {
            const tail = String(res?.stderr || res?.stdout || "").trim().slice(-800)
            const isScriptFailure = /Traceback|Error:\s*script failed|\[BP_BLENDER\]/i.test(tail)
            const hint = isScriptFailure
              ? "\n提示：Blender 已成功启动（" + job.blenderBin + "），但无头解算脚本执行出错，请查看上方错误堆栈。"
              : "\n提示：未能启动 Blender（" + job.blenderBin + "）。请确认本机已安装 Blender 3.6/4.x/5.x，并在「扩展管理 → Blender 无头布料与头发物理模拟」里配置正确的 blender.exe 路径。"
            throw new Error(
              "无头 Blender 布料模拟失败（exitCode=" + String(res?.exitCode) + "）。"
              + (tail ? "\n" + tail : "")
              + hint
            )
          }
          return res
        }, () => "Blender 解算完成")

        const report = await ctx.step("collect", async () => {
          const raw = await ctx.services.readText(job.payload.reportPath)
          return JSON.parse(raw)
        }, (info) => (info.bakedShapeKeys || 0) + " 个形态键 · " + (info.colliderCount || 0) + " 个碰撞体")

        return sdk.action({
          model: { kind: "file", path: job.payload.outputPath },
          report,
          error: "",
        })
      },
    },
  ],
})
