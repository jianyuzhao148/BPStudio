import css from "../../../plugin-web/viewer.css"
import { createSpriteAnimViewer } from "./sprite-anim-viewer.js"
import { createSkeleton2dViewer } from "./skeleton2d-viewer.js"

window.pluginModule = ({ preview }, context) => {
  document.head.append(Object.assign(document.createElement("style"), { textContent: css }))
  if (preview.kind === "sprite-anim") return createSpriteAnimViewer(preview, context)
  if (preview.kind === "skeleton-2d") return createSkeleton2dViewer(preview, context)
  throw new Error("无法识别动画预览")
}
