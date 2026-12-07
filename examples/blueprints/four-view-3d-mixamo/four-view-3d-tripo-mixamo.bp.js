export default workflow("Tripo 四视图建模与自动绑骨 (Mixamo)", (bp) => {
  const frontView = bp.readImage("前视图 (Front)", { filename: "views/front.png" })
  const backView = bp.readImage("后视图 (Back)", { filename: "views/back.png" })
  const leftView = bp.readImage("左视图 (Left)", { filename: "views/left.png" })
  const rightView = bp.readImage("右视图 (Right)", { filename: "views/right.png" })
  const enablePbr = bp.boolean("开启 PBR 贴图", { value: false })

  try {
    const tripoRigged = bp.node("comfy.workflow", "Comfy Cloud · Tripo 四视图建模与绑骨", {
      backend: "cloud",
      workflowName: "Tripo 3.1 四视图建 3D + Tripo 自动绑定 Mixamo 骨骼",
      workflow: {
        "1": { class_type: "LoadImage", inputs: { image: "views/front.png", upload: "image" }, _meta: { title: "前视图 (Front)" } },
        "2": { class_type: "LoadImage", inputs: { image: "views/back.png", upload: "image" }, _meta: { title: "后视图 (Back)" } },
        "3": { class_type: "LoadImage", inputs: { image: "views/left.png", upload: "image" }, _meta: { title: "左视图 (Left)" } },
        "4": { class_type: "LoadImage", inputs: { image: "views/right.png", upload: "image" }, _meta: { title: "右视图 (Right)" } },
        "10": {
          class_type: "TripoMultiviewToModelNode",
          inputs: {
            image: ["1", 0],
            image_left: ["3", 0],
            image_back: ["2", 0],
            image_right: ["4", 0],
            model_version: "v3.1-20260211",
            orientation: "default",
            texture: true,
            pbr: false,
            model_seed: 42,
            texture_seed: 42,
            texture_quality: "standard",
            texture_alignment: "original_image",
            face_limit: 50000,
            quad: false,
            geometry_quality: "standard",
            smart_low_poly: false,
            auto_size: false,
          },
          _meta: { title: "Tripo 四视图生成 3D 模型" },
        },
        "20": {
          class_type: "TripoRigNode",
          inputs: {
            original_model_task_id: ["10", 1],
            model_version: "v1.0-20240301",
            rig_type: "auto",
            spec: "mixamo",
            out_format: "glb",
          },
          _meta: { title: "Tripo 自动绑定 Mixamo 骨骼" },
        },
        "30": {
          class_type: "SaveGLB",
          inputs: {
            mesh: ["20", 2],
            filename_prefix: "3d/tripo_character_mixamo_rigged",
          },
          _meta: { title: "保存 Tripo 绑骨 GLB 模型" },
        },
      },
      bindings: {
        frontImage: { nodeId: "1", input: "image" },
        backImage: { nodeId: "2", input: "image" },
        leftImage: { nodeId: "3", input: "image" },
        rightImage: { nodeId: "4", input: "image" },
        pbr: { nodeId: "10", input: "pbr" },
      },
      custom: [
        { id: "frontImage", label: "前视图 (Front)", type: "Image", required: true, multiple: false },
        { id: "backImage", label: "后视图 (Back)", type: "Image", required: true, multiple: false },
        { id: "leftImage", label: "左视图 (Left)", type: "Image", required: true, multiple: false },
        { id: "rightImage", label: "右视图 (Right)", type: "Image", required: true, multiple: false },
        { id: "pbr", label: "开启 PBR 贴图", type: "Boolean", required: false, multiple: false },
      ],
      frontImage: frontView.image,
      backImage: backView.image,
      leftImage: leftView.image,
      rightImage: rightView.image,
      pbr: enablePbr.value,
    })

    const animLib = bp.listDir("扫描 Mixamo 动作库目录", {
      dir: "mixamo-animations",
      extensions: "fbx,glb,gltf,bvh",
    })

    const viewer = bp.node("model3d.preview", "蓝图内 Tripo 3D 与 Mixamo 动作浏览", {
      model: tripoRigged.file,
      animations: animLib.files,
      defaultAnimation: "Walk",
      showSkeleton: false,
      viewerHeight: 340,
    })

    const review = bp.pause("核查 Tripo 建模与绑骨效果", {
      data: viewer.summary,
      note: "请在上游「蓝图内 Tripo 3D 与 Mixamo 动作浏览」卡片切换多套动作并旋转检查贴图、骨骼与蒙皮权重（可点「原色」/「骨骼」/「放大」查看）；满意后点击「通过」保存清单，推荐同时锁定上游 Comfy 节点缓存以便 0 成本反复换动作。",
    })

    if (review.approved) {
      bp.writeJson("保存 Tripo 角色与动作清单", {
        document: viewer.summary,
        path: "output/tripo-character-rig-manifest.json",
      })
    } else {
      bp.log("记录驳回意见", {
        label: "Tripo 角色核查未通过",
        value: review.comment,
      })
    }
  } catch (tripoErr) {
    bp.log("记录 Tripo 云端异常", {
      label: "Comfy Cloud Tripo 建模/绑骨失败",
      value: tripoErr,
    })
  }
})
// @bp-meta {"positions":{"start":[0,0],"frontView":[0,150],"backView":[0,340],"leftView":[0,530],"rightView":[0,710],"enablePbr":[0,900],"tripoRigged":[250,0],"animLib":[550,0],"viewer":[810,0],"review":[1230,0],"write-json_11":[1500,0],"log_12":[1500,250],"log_13":[550,280]},"plugins":[{"id":"comfy-workflow","name":"ComfyUI 工作流扩展","version":"1.1.1","namespace":"comfy","repository":"https://github.com/example/bp-plugin-comfy-workflow","nodeTypes":["comfy.workflow"]},{"id":"model3d-viewer","name":"3D 模型与 Mixamo 动作浏览器","version":"1.1.2","namespace":"model3d","repository":"https://github.com/example/bp-plugin-model3d-viewer","nodeTypes":["model3d.preview"]}]}
