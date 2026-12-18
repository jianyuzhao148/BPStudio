export default workflow("单张照片 → 骨架确认 → 蒙皮 GLB", (bp) => {
  const photo = bp.readImage("选择单张照片", { filename: "photo.png" })
  const args = bp.transform("准备单图建模参数", { photo: photo.image }, ({ photo }) => {
    return "pipeline.py mesh " + JSON.stringify(photo.path)
  })
  const mesh = bp.exec("Stable Fast 3D · 生成带贴图的网格", {
    command: "python", args: args.result, timeoutMs: 3600000, trackFileChanges: false,
  })
  const skeleton = bp.exec("UniRig · 预测骨架 FBX", {
    command: "python", args: `pipeline.py skeleton ${mesh.stdout}`, timeoutMs: 3600000, trackFileChanges: false,
  })
  const review = bp.pause("确认骨架后再计算蒙皮", {
    data: skeleton.stdout,
    note: "在 Blender 中导入下列 FBX，核对四肢、尾部与关节位置。如有修正，将网格和骨架一起导出并覆盖同一 FBX，再点通过。驳回将结束本次运行。",
  })
  if (review.approved) {
    const skin = bp.exec("UniRig · 读取已确认的骨架并计算权重", {
      command: "python", args: `pipeline.py skin ${mesh.stdout}`, timeoutMs: 3600000, trackFileChanges: false,
    })
    const model = bp.exec("合并原始材质与蒙皮并校验 GLB", {
      command: "python", args: `pipeline.py export ${skin.stdout}`, timeoutMs: 3600000, trackFileChanges: false,
    })
    bp.log("显示成品路径", { label: "带贴图和蒙皮的 GLB", value: model.stdout })
  } else {
    bp.log("保留骨架并结束", { label: "骨架已驳回", value: review.comment })
  }
})
// @bp-meta {"positions":{"start":[0,0],"photo":[0,150],"args":[250,0],"mesh":[530,0],"skeleton":[1070,0],"tpl":[800,0],"review":[1340,0],"skin":[1610,250],"tpl_2":[1340,280],"model":[2140,0],"tpl_3":[1880,0],"log_12":[2410,0],"log_13":[1610,0]}}
