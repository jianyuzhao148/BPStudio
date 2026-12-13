import css from "../../../plugin-web/viewer.css"
import { createModel3dViewer } from "./model3d-viewer.js"

window.pluginModule = ({ preview, config }, context) => {
  document.head.append(Object.assign(document.createElement("style"), { textContent: css }))
  const modelPath = config ? config[preview.field] : preview.modelPath
  if (!modelPath) {
    document.body.textContent = preview.emptyText || "请选择 3D 模型"
    return
  }
  return createModel3dViewer({ ...preview, modelPath }, context)
}
