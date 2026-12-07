"use strict"
const {
  cleanPath,
  fileStem,
  joinPosix,
  resolveSiblingPath,
  sanitizeSkeletonName,
  normalizeAvailableFiles,
  normalizeAnimationPlan,
  buildSpine41Atlas,
  buildSpine41Json,
  parseSpineAtlas,
  parseSpineJsonForPreview,
} = require("./spine-format.cjs")
const { parseSkeletonBinary } = require("./spine-binary.cjs")

const MODEL_EXT_RE = /\.(?:glb|gltf|fbx|obj)$/i

const VIEW_ANGLE_YAW = {
  "side-right": 90,
  "three-quarter": 45,
  front: 0,
  "side-left": -90,
}

const DEFAULT_ANIMATION_CONFIG = JSON.stringify({
  events: {
    footstep: { string: "" },
    attack_hit: { int: 1, float: 1.0, string: "hit" },
  },
  animations: [
    { source: "Idle", spineName: "idle", fps: 12, events: [] },
    {
      source: "Walk",
      spineName: "run",
      fps: 16,
      events: [
        { name: "footstep", progress: 0.25, string: "left" },
        { name: "footstep", progress: 0.75, string: "right" },
      ],
    },
  ],
}, null, 2)

function encodeUtf8(text) {
  return new TextEncoder().encode(String(text ?? ""))
}

function resolveYawDeg(config) {
  const preset = String(config?.viewAngle || "side-right")
  if (preset !== "custom" && Object.prototype.hasOwnProperty.call(VIEW_ANGLE_YAW, preset)) {
    return VIEW_ANGLE_YAW[preset]
  }
  const num = Number(config?.yawDeg)
  return Number.isFinite(num) ? num : 90
}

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
        sdk.field("skeleton", "骨骼文件 (.skel / .json)", "Text", "file", { extensions: ["skel", "json"], required: "请选择 Spine 4.1 的骨骼文件" }),
        sdk.field("atlas", "图集文件 (.atlas)", "Text", "file", { extensions: ["atlas"], required: "请选择 Spine 4.1 的图集文件" }),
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
    {
      id: "spine.export-from-3d",
      label: "3D 模型与动作渲染为 Spine",
      glyph: "image",
      style: "file",
      color: "#f59e0b",
      mode: "action",
      width: 340,
      audit: { tier: "side-effect", label: "渲染 Spine 资源" },
      script: { alias: "export3dToSpine", defaultOutput: "asset" },
      inputs: [
        sdk.pin("in", "执行", "Exec", true),
        sdk.pin("model", "3D 绑骨模型", "File"),
        sdk.pin("animations", "3D 动作文件列表", "File[]"),
        sdk.pin("animationConfig", "Spine 动作与事件配置", "JSON"),
        sdk.pin("fps", "采样帧率 (FPS)", "Number"),
        sdk.pin("outputDir", "输出目录", "Text"),
      ],
      outputs: [
        sdk.pin("done", "完成", "Exec"),
        sdk.pin("failed", "失败", "Exec"),
        sdk.pin("skeletonFile", "Spine 骨骼 (.json)", "File"),
        sdk.pin("atlasFile", "Spine 图集 (.atlas)", "File"),
        sdk.pin("textureFile", "精灵图集 (.png)", "File"),
        sdk.pin("asset", "Spine 资源清单", "JSON"),
        sdk.pin("animations", "Spine 动作名列表", "Text[]"),
        sdk.pin("error", "错误信息", "Text"),
      ],
      defaults: {
        modelPath: "",
        animationsDir: "",
        skeletonName: "hero",
        outputDir: "output/spine",
        spineVersion: "4.1.24",
        viewAngle: "side-right",
        yawDeg: 90,
        pitchDeg: 8,
        zoom: 1,
        frameSize: 384,
        fps: 24,
        maxFrames: 120,
        shading: "unlit",
        flipX: false,
        includeUnmapped: true,
        animationConfig: DEFAULT_ANIMATION_CONFIG,
      },
      summary: { field: "skeletonName" },
      fields: [
        sdk.field("skeletonName", "Spine 角色名（输出文件名前缀）", "Text", "text", {
          canvas: true,
          placeholder: "hero",
          hint: "将输出 <角色名>.json、.atlas 与 .png 三个标准 Spine 资源文件。",
        }),
        sdk.field("outputDir", "输出目录（未连线时生效）", "Text", "text", {
          canvas: true,
          placeholder: "output/spine",
        }),
        sdk.field("viewAngle", "2D 渲染机位朝向", "Text", "select", {
          canvas: true,
          options: [
            ["side-right", "横版朝右 (90°)"],
            ["three-quarter", "斜侧 3/4 (45°)"],
            ["front", "正面 (0°)"],
            ["side-left", "横版朝左 (-90°)"],
            ["custom", "自定义偏航角"],
          ],
        }),
        sdk.field("frameSize", "单帧分辨率 (px)", "Number", "select", {
          canvas: false,
          options: [
            [256, "256 × 256（轻量）"],
            [384, "384 × 384（推荐）"],
            [512, "512 × 512（高清）"],
          ],
        }),
        sdk.field("fps", "采样帧率 (FPS)", "Number", "number", {
          canvas: true,
          hint: "全局采样帧率（1~60，支持在卡片直接修改或连线数值节点）。若动作 JSON 里某动作单独写了 \"fps\"，则优先生效。",
        }),
        sdk.field("maxFrames", "单动作最大帧数上限", "Number", "number", {
          canvas: false,
          hint: "防止高帧率长动作超出图集尺寸；例如 30fps × 3 秒建议设为 120 以上。",
        }),
        sdk.field("shading", "渲染着色模式", "Text", "select", {
          canvas: false,
          options: [
            ["unlit", "原色（无 3D 阴影，贴合 2D 质感）"],
            ["lit", "3D 柔和灯光"],
          ],
        }),
        sdk.field("spineVersion", "Spine JSON 版本", "Text", "select", {
          canvas: false,
          options: [
            ["4.1.24", "Spine 4.1 (4.1.24)"],
            ["4.2.00", "Spine 4.2 (4.2.00)"],
          ],
        }),
        sdk.field("yawDeg", "自定义水平偏航角 (°)", "Number", "number", {
          canvas: false,
          hint: "仅当「2D 渲染机位朝向」选择「自定义偏航角」时生效。",
        }),
        sdk.field("pitchDeg", "俯仰角 (°)", "Number", "number", {
          canvas: false,
        }),
        sdk.field("zoom", "镜头缩放倍率", "Number", "number", {
          canvas: false,
        }),
        sdk.field("flipX", "水平镜像翻转", "Boolean", "select", {
          canvas: false,
          options: [[false, "不翻转"], [true, "水平镜像"]],
        }),
        sdk.field("includeUnmapped", "动作导出范围", "Boolean", "select", {
          canvas: true,
          options: [
            [true, "导出目录全部动作（配置清单优先重命名/加事件）"],
            [false, "仅导出配置清单中的动作"],
          ],
        }),
        sdk.field("modelPath", "默认 3D 模型路径（未连线时生效）", "Text", "file", {
          extensions: ["glb", "gltf", "fbx", "obj"],
          canvas: false,
        }),
        sdk.field("animationsDir", "默认动作目录（未连线时生效）", "Text", "text", {
          canvas: false,
          placeholder: "mixamo-animations",
        }),
        sdk.field("animationConfig", "默认 Spine 动作名与事件 JSON（未连线时生效）", "Text", "textarea", {
          canvas: false,
          hint: "支持 events（顶层事件定义）与 animations（source 源动作、spineName 自定义 Spine 动作名、fps、events 列表；事件时间支持 time 秒 / progress 0~1 / frame 帧号及 int/float/string 参数）。",
        }),
      ],
      steps: sdk.describe(
        ["prepare", "render", "pack", "write"],
        ["解析模型与动作事件配置", "离屏渲染 3D 序列图集", "生成 Spine 骨骼与图集", "写出 Spine 资源文件"],
      ),
      async run(ctx) {
        const cfg = ctx.node.config || {}
        const prepared = await ctx.step("prepare", async () => {
          const wiredModel = await ctx.input("model")
          const modelPath = cleanPath(wiredModel) || cleanPath(cfg.modelPath)
          if (!modelPath) throw new Error("请连接上游 3D 绑骨模型，或在节点属性中选择 .glb/.fbx 模型")
          if (!MODEL_EXT_RE.test(modelPath)) {
            throw new Error("不支持的 3D 模型格式（需 .glb / .gltf / .fbx / .obj）：" + modelPath)
          }

          let availableFiles = []
          const wiredAnims = await ctx.input("animations")
          if (Array.isArray(wiredAnims) && wiredAnims.length) {
            availableFiles = normalizeAvailableFiles(wiredAnims, modelPath)
          } else {
            const dir = cleanPath(cfg.animationsDir)
            if (dir && typeof ctx.services?.listDir === "function") {
              try {
                const listed = await ctx.services.listDir(dir, "fbx,glb,gltf,bvh")
                availableFiles = normalizeAvailableFiles(listed?.files ?? [], modelPath)
              } catch (error) {
                ctx.log("扫描 3D 动作目录失败：" + (error?.message || String(error)), "warn")
              }
            }
          }

          const wiredFps = await ctx.input("fps")
          const effectiveFps = Math.min(60, Math.max(1, Number(wiredFps ?? cfg.fps) || 24))
          const wiredConfig = await ctx.input("animationConfig")
          const rawConfig = wiredConfig !== undefined && wiredConfig !== null && wiredConfig !== ""
            ? wiredConfig
            : cfg.animationConfig
          const plan = normalizeAnimationPlan(availableFiles, rawConfig, {
            fps: effectiveFps,
            maxFrames: cfg.maxFrames,
            includeUnmapped: cfg.includeUnmapped !== false,
          })
          for (const warn of plan.warnings) ctx.log(warn, "warn")

          const wiredOutDir = await ctx.input("outputDir")
          const outputDir = cleanPath(wiredOutDir) || cleanPath(cfg.outputDir) || "output/spine"
          const skeletonName = sanitizeSkeletonName(cfg.skeletonName || fileStem(modelPath), "hero")
          return { modelPath, outputDir, skeletonName, effectiveFps, ...plan }
        }, (info) => info.planned.length + " 个动作 · " + info.effectiveFps + "fps · " + Object.keys(info.globalEvents).length + " 类事件")

        const captureResult = await ctx.step("render", async () => {
          if (typeof ctx.services?.renderModel3dFrames !== "function") {
            throw new Error("当前运行环境不支持 3D 离屏渲染，请在 BP Studio 桌面端或浏览器 Web 版运行此节点")
          }
          const frameSize = Math.min(1024, Math.max(64, Math.round(Number(cfg.frameSize) || 384)))
          const res = await ctx.services.renderModel3dFrames({
            modelPath: prepared.modelPath,
            width: frameSize,
            height: frameSize,
            yawDeg: resolveYawDeg(cfg),
            pitchDeg: Number.isFinite(Number(cfg.pitchDeg)) ? Number(cfg.pitchDeg) : 8,
            zoom: Number.isFinite(Number(cfg.zoom)) ? Number(cfg.zoom) : 1,
            unlit: cfg.shading !== "lit",
            flipX: cfg.flipX === true,
            padding: 4,
            maxAtlasSize: 4096,
            trimAlpha: true,
            clips: prepared.planned.map((item) => ({
              id: item.id,
              name: item.spineName,
              path: item.path,
              embeddedClipName: item.embeddedClipName,
              fps: item.fps,
              maxFrames: item.maxFrames,
              startTime: item.startTime,
              endTime: item.endTime,
              retargetMode: item.retargetMode,
            })),
          }, ctx.signal)
          for (const warn of res?.warnings ?? []) ctx.log(warn, "warn")
          return res
        }, (res) => {
          const pages = Array.isArray(res.pages) && res.pages.length ? res.pages.length : 1
          return pages > 1 ? pages + " 页图集（每页 ≤4096）" : (res.atlasWidth + "×" + res.atlasHeight + " 图集")
        })

        const packed = await ctx.step("pack", () => {
          const pages = Array.isArray(captureResult.pages) && captureResult.pages.length
            ? captureResult.pages
            : [{ index: 0, width: captureResult.atlasWidth, height: captureResult.atlasHeight, pngBytes: captureResult.atlasPngBytes }]
          const textureFilenames = pages.map((_, idx) => (
            idx === 0 ? prepared.skeletonName + ".png" : prepared.skeletonName + "_" + (idx + 1) + ".png"
          ))
          const atlasText = buildSpine41Atlas(textureFilenames, captureResult)
          const built = buildSpine41Json({
            skeletonName: prepared.skeletonName,
            spineVersion: cfg.spineVersion || "4.1.24",
            defaultFps: prepared.effectiveFps,
            captureResult,
            plannedAnimations: prepared.planned,
            globalEvents: prepared.globalEvents,
          })
          return { pages, textureFilenames, atlasText, ...built }
        }, (info) => info.animationNames.length + " 动作 · " + info.totalFrames + " 帧 · " + info.pages.length + " 页图集 · " + info.eventNames.length + " 事件")

        const written = await ctx.step("write", async () => {
          if (typeof ctx.services?.writeBinary !== "function") {
            throw new Error("当前宿主缺少二进制文件写入能力 (writeBinary)")
          }
          const atlasRel = joinPosix(prepared.outputDir, prepared.skeletonName + ".atlas")
          const jsonRel = joinPosix(prepared.outputDir, prepared.skeletonName + ".json")

          const pngPaths = []
          for (let i = 0; i < packed.pages.length; i++) {
            const page = packed.pages[i]
            const pngRel = joinPosix(prepared.outputDir, packed.textureFilenames[i])
            const pngBytes = page.pngBytes instanceof Uint8Array
              ? page.pngBytes
              : new Uint8Array(page.pngBytes)
            pngPaths.push(await ctx.services.writeBinary(pngRel, pngBytes, ctx.signal))
          }
          const jsonText = JSON.stringify(packed.spineDoc, null, 2) + "\n"
          const atlasPath = await ctx.services.writeBinary(atlasRel, encodeUtf8(packed.atlasText), ctx.signal)
          const jsonPath = await ctx.services.writeBinary(jsonRel, encodeUtf8(jsonText), ctx.signal)
          return { pngPath: pngPaths[0], pngPaths, atlasPath, jsonPath }
        }, (info) => info.jsonPath)

        const asset = {
          version: String(cfg.spineVersion || "4.1.24"),
          skeletonName: prepared.skeletonName,
          skeleton: written.jsonPath,
          atlas: written.atlasPath,
          texture: written.pngPath,
          textures: written.pngPaths,
          pageCount: written.pngPaths.length,
          atlasSize: { width: captureResult.atlasWidth, height: captureResult.atlasHeight },
          atlasPages: packed.pages.map((p, i) => ({ file: written.pngPaths[i], width: p.width, height: p.height })),
          frameSize: { width: captureResult.frameWidth, height: captureResult.frameHeight },
          anchor: { x: captureResult.anchorX, y: captureResult.anchorY },
          totalFrames: packed.totalFrames,
          animations: packed.animationNames,
          events: packed.eventNames,
          animationDetails: packed.previewAnimations.map((a) => ({
            name: a.name,
            fps: a.fps,
            duration: a.duration,
            frameCount: a.frames.length,
            events: a.events,
          })),
        }

        const result = sdk.action({
          skeletonFile: { kind: "file", path: written.jsonPath },
          atlasFile: { kind: "file", path: written.atlasPath },
          textureFile: { kind: "file", path: written.pngPath },
          asset,
          animations: packed.animationNames,
        })
        result.preview = {
          kind: "sprite-anim",
          title: (ctx.node.name || "Spine 导出预览") + " · " + prepared.skeletonName + (written.pngPaths.length > 1 ? " (" + written.pngPaths.length + " 页)" : ""),
          atlasPath: written.pngPath,
          atlasPaths: written.pngPaths,
          atlasWidth: captureResult.atlasWidth,
          atlasHeight: captureResult.atlasHeight,
          frameWidth: captureResult.frameWidth,
          frameHeight: captureResult.frameHeight,
          anchorX: captureResult.anchorX,
          anchorY: captureResult.anchorY,
          animations: packed.previewAnimations,
          defaultAnimation: packed.animationNames[0] || "",
          height: 240,
        }
        return result
      },
    },
    {
      id: "spine.preview",
      label: "Spine 动画展示",
      glyph: "image",
      style: "file",
      color: "#ec4899",
      mode: "action",
      width: 350,
      audit: { tier: "gate", label: "Spine 展示" },
      script: { alias: "previewSpine", defaultOutput: "summary" },
      inputs: [
        sdk.pin("in", "执行", "Exec", true),
        sdk.pin("skeletonFile", "Spine 骨骼 (.skel / .json)", "File"),
        sdk.pin("atlasFile", "Spine 图集 (.atlas)", "File"),
        sdk.pin("textureFile", "精灵图集 (.png)", "File"),
      ],
      outputs: [
        sdk.pin("done", "完成", "Exec"),
        sdk.pin("skeletonFile", "Spine 骨骼 (.skel / .json)", "File"),
        sdk.pin("atlasFile", "Spine 图集 (.atlas)", "File"),
        sdk.pin("textureFile", "精灵图集 (.png)", "File"),
        sdk.pin("animations", "动作名列表", "Text[]"),
        sdk.pin("events", "事件名列表", "Text[]"),
        sdk.pin("summary", "Spine 摘要", "JSON"),
      ],
      defaults: {
        skeletonPath: "",
        atlasPath: "",
        texturePath: "",
        defaultAnimation: "",
        defaultSkin: "",
        viewerHeight: 340,
      },
      summary: { field: "defaultAnimation" },
      fields: [
        sdk.field("skeletonPath", "Spine 骨骼文件 (.skel / .json，未连线时生效)", "Text", "file", {
          extensions: ["skel", "json"],
          canvas: false,
          hint: "支持 Spine 3.8 / 4.0 / 4.1 / 4.2 的二进制 .skel 与 .json 骨骼文件；可直接连接上游导出节点，或手动选择本地 .skel/.json（自动匹配同目录 .atlas / .atlas.txt 与贴图 .png）。",
        }),
        sdk.field("atlasPath", "Spine 图集文件 (.atlas / .atlas.txt，留空自动匹配)", "Text", "file", {
          extensions: ["atlas", "txt"],
          canvas: false,
        }),
        sdk.field("texturePath", "精灵图集图片 (.png，留空按 .atlas 自动匹配)", "Text", "file", {
          extensions: ["png", "webp", "jpg"],
          canvas: false,
        }),
        sdk.field("defaultAnimation", "默认播放动作名（可选）", "Text", "text", {
          canvas: true,
          placeholder: "留空播放首个动作，例如 idle / run",
        }),
        sdk.field("defaultSkin", "默认皮肤名（多皮肤骨骼可选）", "Text", "text", {
          canvas: false,
        }),
        sdk.field("viewerHeight", "画布展示高度 (px)", "Number", "number", {
          canvas: false,
        }),
      ],
      steps: sdk.describe(["locate", "parse", "render"], ["定位 Spine 文件", "解析骨骼图集与事件", "生成画布动画展示"]),
      async run(ctx) {
        const cfg = ctx.node.config || {}
        const paths = await ctx.step("locate", async () => {
          const skeletonPath = cleanPath(await ctx.input("skeletonFile")) || cleanPath(cfg.skeletonPath)
          if (!skeletonPath) throw new Error("请连接上游 Spine 导出节点，或在属性中选择 Spine 骨骼文件 (.skel / .json)")
          if (!/\.(?:skel|json|bytes)$/i.test(skeletonPath)) {
            throw new Error("Spine 动画展示仅支持 .skel 或 .json 格式骨骼文件：" + skeletonPath)
          }
          const wiredAtlas = cleanPath(await ctx.input("atlasFile"))
          const explicitAtlas = wiredAtlas || cleanPath(cfg.atlasPath)
          const stem = fileStem(skeletonPath).replace(/\.skel$/i, "")
          const atlasCandidates = explicitAtlas
            ? [explicitAtlas]
            : [
                resolveSiblingPath(skeletonPath, stem + ".atlas"),
                resolveSiblingPath(skeletonPath, stem + ".atlas.txt"),
              ]
          const wiredTex = cleanPath(await ctx.input("textureFile"))
          const explicitTexture = wiredTex || cleanPath(cfg.texturePath)
          return { skeletonPath, atlasCandidates, explicitTexture }
        }, (info) => fileStem(info.skeletonPath))

        const parsed = await ctx.step("parse", async () => {
          if (typeof ctx.services?.readText !== "function") {
            throw new Error("当前宿主缺少文本读取能力 (readText)")
          }
          let atlasPath = paths.atlasCandidates[0]
          let atlasRaw = ""
          let lastAtlasErr = null
          for (const cand of paths.atlasCandidates) {
            try {
              atlasRaw = await ctx.services.readText(cand)
              atlasPath = cand
              lastAtlasErr = null
              break
            } catch (err) {
              lastAtlasErr = err
            }
          }
          if (lastAtlasErr) {
            throw new Error("无法读取配套图集文件（" + paths.atlasCandidates.join(" 或 ") + "）：" + (lastAtlasErr?.message || String(lastAtlasErr)) + "。如果文件在当前工作目录外，请在「图集文件」里手动重新选择一次，或将工作目录切到该目录。")
          }

          const atlas = parseSpineAtlas(atlasRaw)
          const pageNames = atlas.pageFilenames?.length ? atlas.pageFilenames : [atlas.pageFilename || (fileStem(atlasPath) + ".png")]
          const texturePaths = pageNames.map((fn, idx) => (
            idx === 0 && paths.explicitTexture ? paths.explicitTexture : resolveSiblingPath(atlasPath, fn)
          ))
          const texturePath = texturePaths[0]

          const isBinary = /\.(?:skel|bytes)$/i.test(paths.skeletonPath)
          let model
          if (isBinary) {
            if (typeof ctx.services?.readBinary !== "function") {
              throw new Error("当前宿主缺少二进制读取能力 (readBinary)，无法解析 .skel 文件")
            }
            const rawBytes = await ctx.services.readBinary(paths.skeletonPath)
            const skel = parseSkeletonBinary(rawBytes)
            model = {
              format: "skel",
              version: skel.version,
              fps: skel.fps,
              boneCount: skel.bones.length,
              slotCount: skel.slots.length,
              skinCount: skel.skins.length,
              skins: skel.skins.map((s) => s.name),
              frameWidth: Math.round(skel.width || atlas.atlasWidth),
              frameHeight: Math.round(skel.height || atlas.atlasHeight),
              anchorX: Number((-skel.x).toFixed(2)),
              anchorY: Number((-skel.y).toFixed(2)),
              animationNames: skel.animations.map((a) => a.name),
              eventNames: skel.events.map((e) => e.name),
              animationDetails: skel.animations.map((a) => ({
                name: a.name,
                duration: a.duration,
                events: a.events,
              })),
            }
          } else {
            const jsonRaw = await ctx.services.readText(paths.skeletonPath)
            let spineDoc
            try {
              spineDoc = JSON.parse(jsonRaw.replace(/^\uFEFF/, ""))
            } catch (error) {
              throw new Error("Spine 骨骼 JSON 解析失败：" + (error?.message || String(error)))
            }
            const parsedJson = parseSpineJsonForPreview(spineDoc, atlas)
            const skins = Array.isArray(spineDoc?.skins)
              ? spineDoc.skins.map((s) => s?.name || "default")
              : Object.keys(spineDoc?.skins || { default: {} })
            model = {
              format: "json",
              ...parsedJson,
              skins,
              animationDetails: parsedJson.previewAnimations.map((a) => ({
                name: a.name,
                fps: a.fps,
                duration: a.duration,
                frameCount: a.frames.length,
                events: a.events,
              })),
            }
          }
          return { atlas, atlasPath, texturePath, texturePaths, model }
        }, (info) => "Spine " + info.model.version + " (" + info.model.format + ") · " + info.model.boneCount + " 骨 · " + info.model.animationNames.length + " 动作")

        const summary = await ctx.step("render", () => ({
          format: parsed.model.format,
          version: parsed.model.version,
          fps: parsed.model.fps,
          skeleton: paths.skeletonPath,
          atlas: parsed.atlasPath,
          texture: parsed.texturePath,
          textures: parsed.texturePaths,
          pageCount: parsed.texturePaths.length,
          atlasSize: { width: parsed.atlas.atlasWidth, height: parsed.atlas.atlasHeight },
          frameSize: { width: parsed.model.frameWidth, height: parsed.model.frameHeight },
          anchor: { x: parsed.model.anchorX, y: parsed.model.anchorY },
          boneCount: parsed.model.boneCount,
          slotCount: parsed.model.slotCount,
          skinCount: parsed.model.skinCount,
          skins: parsed.model.skins,
          animations: parsed.model.animationNames,
          events: parsed.model.eventNames,
          animationDetails: parsed.model.animationDetails,
        }), (info) => info.animations.length + " 动作 · " + info.events.length + " 事件")

        const height = Number.isFinite(Number(cfg.viewerHeight))
          ? Math.min(640, Math.max(160, Math.round(Number(cfg.viewerHeight))))
          : 340
        const defaultAnim = cleanPath(cfg.defaultAnimation) || parsed.model.animationNames[0] || ""
        const defaultSkin = cleanPath(cfg.defaultSkin)

        const result = sdk.action({
          skeletonFile: { kind: "file", path: paths.skeletonPath },
          atlasFile: { kind: "file", path: parsed.atlasPath },
          textureFile: { kind: "file", path: parsed.texturePath },
          animations: parsed.model.animationNames,
          events: parsed.model.eventNames,
          summary,
        })
        result.preview = {
          kind: "skeleton-2d",
          title: (ctx.node.name || "Spine 动画展示") + " · " + fileStem(paths.skeletonPath) + " (Spine " + parsed.model.version + ")",
          skeletonPath: paths.skeletonPath,
          atlasTextPath: parsed.atlasPath,
          atlasPath: parsed.texturePath,
          atlasPaths: parsed.texturePaths,
          defaultAnimation: defaultAnim,
          defaultSkin,
          height,
        }
        return result
      },
    },
  ],
})
