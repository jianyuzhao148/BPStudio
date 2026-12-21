"use strict"

module.exports = sdk => sdk.definePlugin({
  nodes: [{
    id: "otherprobe.preview", label: "Preview", mode: "action",
    webPreview: { extensions: ["json"] },
    inputs: [sdk.pin("in", "In", "Exec")],
    outputs: [sdk.pin("done", "Done", "Exec")],
    run: () => sdk.action(),
  }],
})
