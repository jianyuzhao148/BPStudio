export default workflow("Tripo 单图生成 3D 武器并挂手预览", (bp) => {
  const weaponImage = bp.readImage("武器参考图（纯白底正交单图）", {
    filename: "skins/purple-lotus/weapons/purple-lotus-blade-tripo.png",
  })
  const enablePbr = bp.boolean("开启 PBR 贴图", { value: false })
  const charModel = bp.fileRef("待试戴角色 3D 绑骨模型 (.glb)", {
    path: "output/purple_lotus_rigged.glb",
  })
  const animLib = bp.listDir("扫描 Mixamo 动作库目录", {
    dir: "mixamo-animations",
    extensions: "fbx,glb,gltf,bvh",
  })

  try {
    const tripoWeapon = bp.node("comfy.workflow", "Comfy Cloud · Tripo 3.1 单图建 3D 武器", {
      backend: "cloud",
      workflowName: "Tripo 3.1 单图生成静态 3D 武器 (.glb，不绑骨)",
      workflow: {
        "1": {
          class_type: "LoadImage",
          inputs: { image: "skins/purple-lotus/weapons/purple-lotus-blade-tripo.png", upload: "image" },
          _meta: { title: "武器参考图" },
        },
        "10": {
          class_type: "TripoImageToModelNode",
          inputs: {
            image: ["1", 0],
            model_version: "v3.1-20260211",
            orientation: "default",
            texture: true,
            pbr: false,
            model_seed: 42,
            texture_seed: 42,
            texture_quality: "standard",
            texture_alignment: "original_image",
            face_limit: 30000,
            quad: false,
            geometry_quality: "standard",
            smart_low_poly: false,
            auto_size: false,
          },
          _meta: { title: "Tripo 单图生成 3D 武器模型" },
        },
        "20": {
          class_type: "SaveGLB",
          inputs: {
            mesh: ["10", 2],
            filename_prefix: "3d/tripo_purple_lotus_blade",
          },
          _meta: { title: "保存 3D 武器 GLB 模型" },
        },
      },
      bindings: {
        weaponImage: { nodeId: "1", input: "image" },
        pbr: { nodeId: "10", input: "pbr" },
      },
      custom: [
        { id: "weaponImage", label: "武器参考图", type: "Image", required: true, multiple: false },
        { id: "pbr", label: "开启 PBR 贴图", type: "Boolean", required: false, multiple: false },
      ],
      weaponImage: weaponImage.image,
      pbr: enablePbr.value,
    })

    const weaponOnlyView = bp.node("model3d.preview", "单独检视生成的 3D 武器", {
      model: tripoWeapon.file,
      showSkeleton: false,
      showOutline: true,
      outlineWidth: 2,
      outlineColor: "#24191e",
      viewerHeight: 280,
    })

    const mountedView = bp.node("model3d.preview", "角色右手挂刀实时动作预览", {
      model: charModel.file,
      rightHandProp: tripoWeapon.file,
      animations: animLib.files,
      defaultAnimation: "Walk",
      propGrip: "bottom",
      propScale: 0.74,
      propOffset: "0,0,0",
      propRotation: "-85,0,0",
      showSkeleton: false,
      showOutline: true,
      outlineWidth: 2,
      outlineColor: "#24191e",
      viewerHeight: 360,
    })

    const review = bp.pause("核查 Tripo 3D 武器与右手握持效果", {
      data: mountedView.summary,
      note: "请在上游两个 3D 卡片核查武器造型与角色挥刀时的握持方向（若 Tripo 导出刀刃朝反，可在「角色右手挂刀实时动作预览」把武器角度旋转调为 -85,180,0 或 85,0,0）；满意后点「通过」保存武器路径清单。",
    })

    if (review.approved) {
      const report = bp.transform("整理 3D 武器清单", {
        weaponSummary: weaponOnlyView.summary,
        mountedSummary: mountedView.summary,
      }, ({ weaponSummary, mountedSummary }) => {
        const ws = weaponSummary || {}
        const ms = mountedSummary || {}
        return {
          weaponPath: ws.modelPath || "",
          mountedCharacter: ms.modelPath || "",
          propCount: ms.propCount || 0,
          recommendedGrip: { propGrip: "bottom", propScale: 0.74, propRotation: "-85,0,0" },
        }
      })
      bp.writeJson("保存 3D 武器清单", {
        document: report.json,
        path: "output/tripo-weapon-manifest.json",
      })
    } else {
      bp.log("记录武器驳回意见", {
        label: "Tripo 3D 武器核查未通过",
        value: review.comment,
      })
    }
  } catch (err) {
    bp.log("记录 Tripo 武器建模异常", {
      label: "Tripo 单图 3D 武器流水线失败",
      value: err,
    })
  }
})
// @bp-meta {"positions":{"start":[0,0],"weaponImage":[210,280],"enablePbr":[210,460],"charModel":[770,310],"animLib":[210,0],"tripoWeapon":[470,0],"weaponOnlyView":[770,0],"mountedView":[1190,0],"review":[1610,0],"report":[1880,250],"write-json_11":[2160,180],"log_12":[1880,0],"catch":[2160,0],"log_14":[2410,0]},"plugins":[{"id":"comfy-workflow","name":"ComfyUI 工作流扩展","version":"1.1.2","namespace":"comfy","repository":"https://github.com/example/bp-plugin-comfy-workflow","nodeTypes":["comfy.workflow"]},{"id":"model3d-viewer","name":"3D 模型与 Mixamo 动作浏览器","version":"1.1.2","namespace":"model3d","repository":"https://github.com/example/bp-plugin-model3d-viewer","nodeTypes":["model3d.preview"]}]}
