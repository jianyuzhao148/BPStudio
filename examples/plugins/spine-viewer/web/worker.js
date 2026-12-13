import { renderModel3dSequence } from "./model3d-capture.js"

// Paths are resolved by the host. Reassemble the domain-specific inputs locally.
window.pluginModule = ({ request, files }) => {
  const asset = (index) => {
    if (index == null) return { bytes: null, ext: "" }
    const name = request.names[index]
    return { name, ext: name.split(".").pop().toLowerCase(), bytes: files[index] }
  }
  return renderModel3dSequence({
    ...request,
    model: asset(request.model),
    clips: request.clips.map(({ file, ...clip }) => ({
      embeddedIndex: -1, ...asset(file), ...clip,
    })),
    props: request.props.map(({ file, ...prop }) => ({ ...asset(file), ...prop })),
    vfx: request.vfx.map(({ file, ...item }) => {
      if (file == null) return item
      const { bytes, ext } = asset(file)
      const imageMime = ext === "webp" ? "image/webp" : /jpe?g/.test(ext) ? "image/jpeg" : "image/png"
      return { ...item, imageBytes: bytes, imageMime }
    }),
  })
}
