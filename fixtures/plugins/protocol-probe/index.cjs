"use strict"

// No network or external tools. Exercise the real Node adapter and host callbacks.
module.exports = sdk => sdk.definePlugin({
  triggers: {
    "probe-event"(_item, { fire, onReview }) {
      onReview((payload, request) => ({
        action: "resume",
        overrideValue: { original: request.data.value, reply: payload.text },
      }))
      fire({ text: "updated" })
    },
  },
  nodes: [{
    id: "probe.event", label: "Event", mode: "action", entry: true,
    trigger: { kind: "probe-event" },
    script: { alias: "onProbeEvent" },
    inputs: [], outputs: [sdk.pin("done", "Done", "Exec"), sdk.pin("text", "Text", "Text")],
    run: ctx => sdk.action({ text: ctx.trigger.payload.text }),
  }, {
    id: "probe.preview", label: "Preview", mode: "action",
    script: { alias: "probePreview" },
    webPreview: { extensions: ["txt"] },
    inputs: [sdk.pin("in", "In", "Exec"), sdk.pin("text", "Text", "Text")],
    outputs: [sdk.pin("done", "Done", "Exec")],
    fileImport: {
      matchJson(data, filename) {
        if (typeof data?.text !== "string") return null
        return { name: filename, config: { text: data.text } }
      },
    },
    inspect: config => ({ title: config.text, nodes: [], edges: [] }),
    run: () => sdk.action(),
  }, {
    id: "probe.compute", label: "Compute", mode: "action",
    executionRequirements: [{ capability: "web:protocol-probe" }],
    inputs: [sdk.pin("in", "In", "Exec")],
    outputs: [sdk.pin("done", "Done", "Exec")],
    async run(ctx) {
      const path = ctx.node.config.path
      await ctx.services.runWorker({ names: [path] }, [path], ctx.signal)
      return sdk.action()
    },
  }],
})
