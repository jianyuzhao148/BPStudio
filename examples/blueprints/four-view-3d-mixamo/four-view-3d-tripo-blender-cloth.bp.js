export default workflow("Tripo 四视图建模 + 无头 Blender 布料与头发物理烘焙", (bp) => {
  const frontView = bp.readImage("前视图 (Front)", { filename: "views/front.png" })
  const backView = bp.readImage("后视图 (Back)", { filename: "views/back.png" })
  const leftView = bp.readImage("左视图 (Left)", { filename: "views/left.png" })
  const rightView = bp.readImage("右视图 (Right)", { filename: "views/right.png" })
  const enablePbr = bp.boolean("开启 PBR 贴图", {})
  const tripoRigged = bp.comfy("Comfy Cloud · Tripo 四视图建模与绑骨", { custom: [{"id":"frontImage","label":"前视图 (Front)","type":"Image","required":true,"multiple":false},{"id":"backImage","label":"后视图 (Back)","type":"Image","required":true,"multiple":false},{"id":"leftImage","label":"左视图 (Left)","type":"Image","required":true,"multiple":false},{"id":"rightImage","label":"右视图 (Right)","type":"Image","required":true,"multiple":false},{"id":"pbr","label":"开启 PBR 贴图","type":"Boolean","required":false,"multiple":false}], frontImage: frontView.image, backImage: backView.image, leftImage: leftView.image, rightImage: rightView.image, pbr: enablePbr.value, backend: "cloud", workflowName: "Tripo 3.1 四视图建 3D + PBR + Mixamo 绑骨", bindings: {"frontImage":{"nodeId":"1","input":"image"},"backImage":{"nodeId":"2","input":"image"},"leftImage":{"nodeId":"3","input":"image"},"rightImage":{"nodeId":"4","input":"image"},"pbr":{"nodeId":"10","input":"pbr"}}, workflow: {"1":{"class_type":"LoadImage","inputs":{"image":"views/front.png","upload":"image"},"_meta":{"title":"前视图 (Front)"}},"2":{"class_type":"LoadImage","inputs":{"image":"views/back.png","upload":"image"},"_meta":{"title":"后视图 (Back)"}},"3":{"class_type":"LoadImage","inputs":{"image":"views/left.png","upload":"image"},"_meta":{"title":"左视图 (Left)"}},"4":{"class_type":"LoadImage","inputs":{"image":"views/right.png","upload":"image"},"_meta":{"title":"右视图 (Right)"}},"10":{"class_type":"TripoMultiviewToModelNode","inputs":{"image":["1",0],"image_left":["3",0],"image_back":["2",0],"image_right":["4",0],"model_version":"v3.1-20260211","orientation":"default","texture":true,"pbr":true,"model_seed":42,"texture_seed":42,"texture_quality":"standard","texture_alignment":"original_image","face_limit":50000,"quad":false,"geometry_quality":"standard","smart_low_poly":false,"auto_size":false},"_meta":{"title":"Tripo 四视图生成 3D 模型"}},"20":{"class_type":"TripoRigNode","inputs":{"original_model_task_id":["10",1],"model_version":"v1.0-20240301","rig_type":"auto","spec":"mixamo","out_format":"glb"},"_meta":{"title":"Tripo 自动绑定 Mixamo 骨骼"}},"30":{"class_type":"SaveGLB","inputs":{"mesh":["20",2],"filename_prefix":"3d/tripo_character_mixamo_rigged"},"_meta":{"title":"保存 Tripo 绑骨 GLB 模型"}}} })
  try {
    const targetAnim = bp.fileRef("待模拟 Mixamo 动作", { path: "mixamo-animations/Walk.glb" })
    const clothBaked = bp.blenderClothSim("无头 Blender 裙摆与头发物理烘焙", { model: tripoRigged.file, animation: targetAnim.file, outputPath: "output/tripo_character_cloth_baked.glb" })
    bp.preview3d("3D 浏览布料与头发物理烘焙效果", { id: "preview_10", model: clothBaked.model, viewerHeight: 360 })
    const review = bp.pause("核查布料/头发物理与防穿模效果", { data: clothBaked.report, note: "请在上游 3D 预览卡片播放烘焙后的动画，旋转检查裙摆褶皱、发尾甩动、PBR 材质与防穿模效果。可锁定「Comfy Cloud · Tripo」节点缓存后，0 成本反复调节 Blender 布料预设（chibi_flared / cotton / silk / leather）或更换待模拟动作；满意后点「通过」保存清单。" })
    if (review.approved) {
      bp.writeJson("保存布料烘焙清单", { id: "write-json_12", document: clothBaked.report, path: "output/tripo-blender-cloth-manifest.json" })
    } else {
      bp.log("记录驳回意见", { id: "log_13", value: review.comment, label: "Blender 布料烘焙核查未通过" })
    }
  } catch (err) {
    bp.log("记录 Blender 物理烘焙异常", { id: "log_14", value: err, label: "无头 Blender 布料/头发解算失败" })
  }
  bp.draft(() => {
    const log_15 = bp.log("记录 Tripo 云端异常", { label: "Comfy Cloud Tripo 建模/绑骨失败" })
  })
  bp.wire("tripoRigged", "failed", "log_15", "in")
  bp.wire("tripoRigged", "error", "log_15", "value")
})
// @bp-meta {"positions":{"start":[0,0],"frontView":[0,160],"backView":[0,460],"leftView":[0,770],"rightView":[0,1070],"enablePbr":[0,1370],"targetAnim":[250,480],"tripoRigged":[250,0],"clothBaked":[550,310],"preview_10":[930,0],"review":[1340,0],"write-json_12":[1610,310],"log_13":[1610,0],"log_14":[930,380],"log_15":[550,0]},"plugins":[{"id":"comfy-workflow","name":"ComfyUI 工作流扩展","version":"1.1.2","namespace":"comfy","repository":"https://github.com/example/bp-plugin-comfy-workflow","nodeTypes":["comfy.workflow"]},{"id":"blender-cloth","name":"Blender 无头布料与头发物理模拟","version":"1.0.0","namespace":"blender","repository":"https://github.com/example/bp-plugin-blender-cloth","nodeTypes":["blender.cloth-sim"]},{"id":"model3d-viewer","name":"3D 模型与 Mixamo 动作浏览器","version":"1.1.2","namespace":"model3d","repository":"https://github.com/example/bp-plugin-model3d-viewer","nodeTypes":["model3d.preview"]}]}
