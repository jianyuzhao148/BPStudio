"use strict"
const path = require("node:path")
const os = require("node:os")

const { selectBot, withBot } = require("./bots.cjs")
const { watchMessages, messageEntry } = require("./message-trigger.cjs")
const { requireBotToken } = require("./helpers.cjs")

module.exports = (sdk) => sdk.definePlugin({
  group: "Telegram",
  settings: [{
    id: "botToken", label: "默认 Bot · BotFather Token", type: "Text", editor: "text", secret: true, default: "",
  }, {
    id: "allowedChatIds", label: "默认 Bot · 聊天 ID 白名单（逗号分隔，留空不限制）", type: "Text",
    editor: "text", default: "",
  }, {
    id: "bots", label: "其他 Bot", editor: "profiles", default: [],
    addLabel: "添加 Bot", nameLabel: "Bot 名称", secretLabel: "BotFather Token",
    fields: [{ id: "allowedChatIds", label: "聊天 ID 白名单（逗号分隔，留空不限制）" }],
    hint: "名称可修改。更换 Token 或白名单后，请重新开启对应监听。",
  }, {
    id: "python", label: "已安装 Telethon 的 Python 解释器", type: "Text",
    editor: "text", default: "python",
  }],
  probes: [{
    id: "bot-get-me",
    label: "检测所有 Bot 连通性",
    async run(config, { fetch: request = globalThis.fetch, signal }) {
      const profiles = [...(config.bots ?? [])]
      if (config.botToken || !profiles.length) profiles.unshift({ id: "", name: "默认 Bot" })
      const results = await Promise.all(profiles.map(async ({ id, name }) => {
        try {
          const token = requireBotToken(selectBot(config, id))
          const res = await request("https://api.telegram.org/bot" + token + "/getMe", {
            method: "GET", redirect: "error", signal,
          })
          const data = await res.json()
          if (!res.ok || !data?.ok || !data.result) throw new Error()
          const me = data.result
          return { ok: true, message: name + " → @" + (me.username || me.first_name || me.id) }
        } catch {
          return { ok: false, message: name + " 连接失败，请检查 Token 和网络" }
        }
      }))
      return { ok: results.every(r => r.ok), message: results.map(r => r.message).join("；") }
    },
  }],
  triggers: { "telegram-message": watchMessages },
  nodes: [...[messageEntry(sdk), ...require("./bot-api.cjs")(sdk)].map(node => withBot(sdk, node)), {
    id: "telegram.ask-bot", label: "与 Telegram Bot 对话", mode: "action",
    glyph: "comment", style: "data", audit: { tier: "side-effect", label: "向 Telegram 发消息" },
    script: { alias: "telegramAskBot", defaultOutput: "reply" },
    inputs: [sdk.pin("in", "执行", "Exec", true), sdk.pin("bot", "Bot 用户名", "Text"), sdk.pin("text", "消息", "Text")],
    outputs: [
      sdk.pin("done", "收到回复", "Exec"), sdk.pin("failed", "失败", "Exec"),
      sdk.pin("reply", "回复文本或媒体说明", "Text"), sdk.pin("messageId", "回复消息 ID", "Number"),
      sdk.pin("error", "错误", "Text"),
    ],
    defaults: { bot: "", text: "/start", timeout: 30 },
    fields: [
      sdk.field("bot", "Bot 用户名", "Text", "text", { required: true }),
      sdk.field("text", "消息", "Text", "textarea", { required: true }),
      sdk.field("timeout", "等待回复秒数（1–300）", "Number", "number"),
    ],
    async run(ctx) {
      const cfg = ctx.node.config
      const bot = String(await ctx.input("bot") ?? cfg.bot ?? "").trim().replace(/^@/, "")
      const text = String(await ctx.input("text") ?? cfg.text ?? "")
      const timeout = Number(cfg.timeout ?? 30)
      if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(bot)) throw new Error("请填写 Bot 用户名")
      if (!text.trim() || text.length > 4096) throw new Error("请填写 1–4096 个字符的消息")
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300) throw new Error("等待回复秒数应为 1–300 的整数")
      const result = await ctx.services.exec({
        command: ctx.pluginConfig.python || "python",
        args: ["-I", "-X", "utf8", path.join(__dirname, "chat.py"), "ask", os.homedir(), bot, text, String(timeout)],
        timeoutMs: (timeout + 45) * 1000,
      }, ctx.signal)
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Telegram 客户端执行失败")
      return sdk.action(JSON.parse(result.stdout))
    },
  }],
})
