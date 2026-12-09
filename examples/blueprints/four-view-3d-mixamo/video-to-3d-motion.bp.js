export default workflow("视频人物动作转 3D 模型动作", (bp) => {
  const targetModel = bp.fileRef("目标 3D 绑骨模型 (.glb / .fbx)", { path: "output/tripo_character_cloth_baked.glb" })
  try {
    const sourceVideo = bp.fileRef("人物动作视频 (.mp4 / .webm / .mov)", { path: "videos/dance.mp4" })
    const extracted = bp.videoToMotion("离线提取视频全身 3D 动作 (.bvh)", { video: sourceVideo.file, model: targetModel.file })
    const motionList = bp.list("组装视频动作列表", { images: extracted.motion })
    bp.preview3d("3D 模型动作实时预览与调试", { id: "viewer", model: targetModel.file, animations: motionList.items, viewerHeight: 360 })
    const review = bp.pause("核查视频动作映射效果", { data: extracted.report, note: "请在「3D 模型动作实时预览与调试」卡片中旋转、拖动时间轴或点击「放大」核查动作还原与脚底接地效果（也可在视口内继续点「动捕」或「视频提动作」实时微调）；满意后点击「通过」保存动作报告。" })
    if (review.approved) {
      bp.writeJson("保存动作提取报告", { id: "write-json_8", document: extracted.report, path: "output/video-motion-report.json" })
    } else {
      bp.log("记录驳回与调参建议", { id: "log_9", value: review.comment, label: "视频动作核查未通过" })
    }
  } catch (err) {
    bp.log("记录视频提取失败", { id: "log_10", value: err, label: "视频人物动作提取失败" })
  }
})
// @bp-meta {"positions":{"start":[0,0],"sourceVideo":[0,150],"targetModel":[0,340],"extracted":[250,0],"motionList":[600,250],"viewer":[860,0],"review":[1280,0],"write-json_8":[1550,0],"log_9":[1550,250],"log_10":[600,0]},"plugins":[{"id":"model3d-viewer","name":"3D 模型与 Mixamo 动作浏览器","version":"1.1.2","namespace":"model3d","repository":"https://github.com/example/bp-plugin-model3d-viewer","nodeTypes":["model3d.video-motion","model3d.preview"]}]}
