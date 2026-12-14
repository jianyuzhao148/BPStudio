"use strict"
const { requireBotToken } = require("./helpers.cjs")

const polling = new Set()

function claimPolling(token) {
  if (polling.has(token)) throw new Error("此 Bot 已有消息监听器或收信任务")
  polling.add(token)
  return () => polling.delete(token)
}

function selectBot(config, id = "") {
  if (id === "") return { botToken: config?.botToken, allowedChatIds: config?.allowedChatIds }
  const profile = config?.bots?.find((bot) => bot.id === id)
  if (!profile) throw new Error("所选 Bot 已移除或不存在，请重新选择")
  return { botToken: config["botsSecret_" + id], allowedChatIds: profile.allowedChatIds }
}

// Keep credentials out of the graph. An incoming botId wire takes precedence
// over the node's selection so a shared reply branch can follow the sender.
function withBot(sdk, node) {
  const receive = node.entry || node.id === "telegram.receive-message"
  return {
    ...node,
    defaults: { ...node.defaults, botId: "" },
    fields: [sdk.field("botId", "Bot 账号", "Text", "select", {
      options: [["", "默认 Bot"]], pluginProfiles: "bots",
    }), ...node.fields],
    inputs: node.entry ? node.inputs : [...node.inputs, sdk.pin("botId", "Bot 账号", "Text")],
    outputs: receive ? [...node.outputs, sdk.pin("botId", "Bot 账号", "Text")] : node.outputs,
    async run(ctx) {
      const wired = node.entry ? undefined : await ctx.input("botId")
      const botId = wired ?? ctx.node.config.botId ?? ""
      const pluginConfig = selectBot(ctx.pluginConfig, botId)
      const release = node.id === "telegram.receive-message" && claimPolling(requireBotToken(pluginConfig))
      try {
        const result = await node.run({ ...ctx, pluginConfig })
        if (receive) result.outputs.botId = botId
        return result
      } finally {
        if (release) release()
      }
    },
  }
}

module.exports = { selectBot, withBot, claimPolling }
