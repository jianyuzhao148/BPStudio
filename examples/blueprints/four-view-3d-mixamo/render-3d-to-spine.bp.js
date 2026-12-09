export default workflow("3D 模型与动作渲染为 Spine 4.1", (bp) => {
  const animLib = bp.listDir("扫描 Mixamo 动作库目录", { dir: "mixamo-animations", extensions: "fbx,glb,gltf,bvh" })
  try {
    const modelRef = bp.fileRef("选择 3D 绑骨角色模型 (.glb)", { path: "output/tripo_character_mixamo_rigged.glb" })
    const spineConfig = bp.jsonParse("自定义 Spine 动作名与事件", { text: "{\n  \"events\": {\n    \"footstep\": { \"string\": \"\" },\n    \"attack_hit\": { \"int\": 1, \"float\": 1.0, \"string\": \"hit\" },\n    \"jump_takeoff\": { \"string\": \"sfx_jump\" },\n    \"jump_land\": { \"string\": \"sfx_land\" }\n  },\n  \"animations\": [\n    {\n      \"source\": \"Idle\",\n      \"spineName\": \"idle\",\n      \"events\": []\n    },\n    {\n      \"source\": \"Walk\",\n      \"spineName\": \"run\",\n      \"events\": [\n        { \"name\": \"footstep\", \"progress\": 0.25, \"string\": \"left\" },\n        { \"name\": \"footstep\", \"progress\": 0.75, \"string\": \"right\" }\n      ]\n    },\n    {\n      \"source\": \"Wave\",\n      \"spineName\": \"skill_greet\",\n      \"events\": [\n        { \"name\": \"attack_hit\", \"progress\": 0.45, \"int\": 100, \"string\": \"wave_vfx\" }\n      ]\n    },\n    {\n      \"source\": \"Jump\",\n      \"spineName\": \"jump\",\n      \"events\": [\n        { \"name\": \"jump_takeoff\", \"progress\": 0.18 },\n        { \"name\": \"jump_land\", \"progress\": 0.85 }\n      ]\n    }\n  ]\n}" })
    const exported = bp.node("spine.export-from-3d", "渲染 3D 动作为 Spine 4.1 资源", { model: modelRef.file, animations: animLib.files, animationConfig: spineConfig.document, skeletonName: "tripo_hero", frameSize: 512, zoom: 1.12, pitchDeg: 2, fps: 16, maxFrames: 96, shading: "flat2d", outlineMode: "tinted", outlineWidth: 2, outlineColor: "#24191e", interiorInk: 0.24, sharpen: 0.6, exportSockets: true, vfxPreset: "none", vfxColor: "#ffd866" })
    const spineView = bp.node("spine.preview", "Spine 动画与事件展示", { skeletonFile: exported.skeletonFile, atlasFile: exported.atlasFile, textureFile: exported.textureFile, defaultAnimation: "run" })
    const review = bp.pause("核查 Spine 动作与事件效果", { data: spineView.summary, note: "请在上游「Spine 动画与事件展示」节点卡片内切换自定义 Spine 动作名、点击事件标签核查触发帧与脚底原点线（支持「放大」全屏检视）；满意后点击「通过」保存导出清单。最终 Spine 文件已输出至 output/spine/<角色名>.{json,atlas,png}，可直接导入 Spine 4.1 编辑器或游戏引擎。" })
    if (review.approved) {
      bp.writeJson("保存 Spine 导出清单", { id: "write-json_8", document: exported.asset, path: "output/spine/export-manifest.json" })
    } else {
      bp.log("记录驳回意见", { id: "log_9", value: review.comment, label: "Spine 导出核查未通过" })
    }
  } catch (err) {
    bp.log("记录 Spine 渲染异常", { id: "log_10", value: err, label: "3D 转 Spine 导出失败" })
  }
})
// @bp-meta {"positions":{"start":[0,0],"animLib":[210,0],"modelRef":[210,280],"spineConfig":[210,460],"exported":[480,0],"spineView":[900,0],"review":[1330,0],"write-json_8":[1600,0],"log_9":[1600,250],"log_10":[900,960]},"plugins":[{"id":"spine-viewer","name":"Spine 4.1 骨骼资源与 3D 转 Spine 扩展","version":"1.3.0","namespace":"spine","repository":"https://github.com/example/bp-plugin-spine-viewer","nodeTypes":["spine.export-from-3d","spine.preview"]}]}
