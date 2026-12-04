"use strict"
const { pin, field, action, describe } = require("../sdk/node.cjs")
const { parseSchemaText } = require("../sdk/json-contract.cjs")

const execIn = pin("in", "执行", "Exec", true)
const done = pin("done", "完成", "Exec")
const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

module.exports = {
  group: "AI 与自动化",
  nodes: [
    {
      id: "ai.agent", label: "AI Agent", glyph: "agent", style: "agent", mode: "action", width: 214, dynamicInputs: true,
      inputs: [execIn, pin("prompt", "提示词", "Text"), pin("images", "图片", "Image[]"), pin("context", "上下文", "JSON")],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("response", "响应文本", "Text"),
        pin("json", "结构化 JSON", "JSON"),
        pin("trace", "执行轨迹", "JSON"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: {
        agentId: "agent-codex",
        agentName: "Codex 代码助手",
        provider: "codex",
        model: "",
        systemPrompt: "",
        skills: [],
        mcpServers: [],
        approveForMe: false,
        maxSteps: 8,
        outputFormat: "text",
        outputSchema: "",
        repairAttempts: 2,
        trackFileChanges: true,
        prompt: "",
      },
      summary: { field: "agentName", fallback: "AI Agent" },
      fields: [
        field("agentId", "Agent 配置", "Text", "agent-profile"),
        field("provider", "底层模型服务", "Text", "select", {
          when: ["agentId", "inline"],
          options: [
            ["codex", "OpenAI / Codex"],
            ["gemini", "Google Gemini / Antigravity"],
            ["deepseek", "DeepSeek"],
            ["anthropic", "Anthropic Claude"],
            ["custom", "自定义 OpenAI 兼容"],
          ],
        }),
        field("model", "覆盖模型（可选）", "Text", "model-select"),
        field("systemPrompt", "附加系统提示词", "Text", "textarea"),
        field("skills", "附加 Skills", "JSON", "skill-picker"),
        field("mcpServers", "附加 MCP 服务", "JSON", "mcp-picker"),
        field("approveForMe", "自动审批（CLI 订阅模式）", "Boolean", "select", {
          agentProvider: ["codex", "gemini"],
          canvas: true,
          options: [[false, "关闭"], [true, "开启（需允许写入工作目录）"]],
        }),
        field("outputFormat", "输出格式契约", "Text", "select", {
          options: [
            ["text", "自由文本（默认，零格式税）"],
            ["json", "合法 JSON"],
            ["json-schema", "JSON Schema 严格校验"],
          ],
        }),
        field("outputSchema", "JSON Schema 约束", "Text", "textarea", { when: ["outputFormat", "json-schema"] }),
        field("repairAttempts", "契约失败自动修复次数", "Number", "select", {
          when: ["outputFormat", ["json", "json-schema"]],
          options: [
            [0, "不自动修复（直接走失败分支）"],
            [1, "最多 1 次"],
            [2, "最多 2 次"],
            [3, "最多 3 次"],
          ],
        }),
        field("trackFileChanges", "工作区变更追踪", "Boolean", "select", {
          options: [[true, "开启（自动记录工作区变更 Diff）"], [false, "关闭"]],
        }),
        field("prompt", "提示词", "Text", "textarea", { canvas: "text", required: "提示词为空且未连接输入" }),
        field("images", "图片输入", "Image[]", "linked"),
        field("context", "上下文数据", "JSON", "linked"),
      ],
      diagnose({ config }) {
        if (config.outputFormat !== "json-schema") return []
        const parsed = parseSchemaText(config.outputSchema)
        if (!parsed.ok) return [{ severity: "error", code: "invalid-output-schema", message: parsed.error }]
        return []
      },
      steps: describe(["prepare", "capabilities", "invoke", "publish"], ["收集输入与配置", "装配 Skills 与 MCP", "推理与工具循环", "输出响应与轨迹"]),
      async run(ctx) {
        const request = await ctx.step("prepare", async () => {
          const prompt = await ctx.input("prompt")
          if (!prompt?.trim()) throw new Error("AI Agent 缺少提示词")
          const images = (await ctx.input("images")) ?? []
          const context = await ctx.input("context")
          const extras = {}
          for (const port of ctx.node.custom) extras[port.id] = await ctx.input(port.id)
          const cfg = ctx.node.config
          const inline = cfg.agentId === "inline"
          return {
            agentId: inline ? "inline" : (cfg.agentId || undefined),
            provider: inline ? (cfg.provider || "codex") : undefined,
            model: cfg.model?.trim() || undefined,
            systemPrompt: cfg.systemPrompt || undefined,
            skills: Array.isArray(cfg.skills) ? cfg.skills : [],
            mcpServers: Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [],
            approveForMe: cfg.approveForMe === true,
            maxSteps: cfg.maxSteps ?? 8,
            outputFormat: cfg.outputFormat || "text",
            outputSchema: cfg.outputSchema || "",
            repairAttempts: cfg.repairAttempts ?? 2,
            prompt,
            images,
            context,
            extras,
          }
        }, (value) => "提示词 " + value.prompt.length + " 字符 · " + value.images.length + " 张图片")

        let capabilitySummary = ""
        await ctx.step("capabilities", () => {
          if (!ctx.services.agents?.run) throw new Error("宿主尚未配置统一 Agent 运行时")
          const plan = ctx.services.agents.resolvePlan?.(request)
          capabilitySummary = plan
            ? plan.agentName + " (" + plan.providerId + ") · " + plan.skillIds.length + " Skills · " + plan.mcpServerIds.length + " MCP"
            : "准备完成"
        }, () => capabilitySummary)

        const trackFileChanges = configs(ctx, "trackFileChanges", true) !== false
        const result = await ctx.step("invoke", async (report) => {
          let beforeSnap = null
          if (trackFileChanges && ctx.services.snapshotWorkspace) {
            try { beforeSnap = await ctx.services.snapshotWorkspace(ctx.signal) } catch {}
          }
          try {
            return await ctx.services.agents.run(request, ctx.signal, {
              report,
              log: ctx.log,
              onTrace: (entry) => ctx.trace?.(entry),
              onSkills: (list) => { if (list.length) report("已加载 " + list.length + " 个 Skill") },
              onMcpReady: ({ servers, tools }) => { if (servers.length) report("已连接 " + servers.length + " 个 MCP · " + tools.length + " 工具") },
            })
          } finally {
            if (beforeSnap && ctx.services.diffWorkspace && !ctx.signal?.aborted) {
              try {
                const diff = await ctx.services.diffWorkspace(beforeSnap, ctx.signal)
                if (diff?.skipped && diff.reason) {
                  ctx.trace?.({
                    kind: "info",
                    title: "工作区变更追踪已跳过",
                    summary: diff.reason,
                  })
                } else if (diff && !diff.skipped && diff.changes?.length) {
                  ctx.trace?.({
                    kind: "file",
                    status: "completed",
                    title: "工作区文件变更 (" + diff.changes.length + ")",
                    summary: diff.summary || ("变更 " + diff.changes.length + " 个文件"),
                    detail: diff.diffText || "",
                    data: {
                      mode: diff.mode,
                      changes: diff.changes.slice(0, 100),
                      totalChanges: diff.changes.length,
                    },
                  })
                }
              } catch {}
            }
          }
        }, (out) => (out.trace?.turns ?? 1) + " 轮推理 · " + (out.trace?.toolCalls?.length ?? 0) + " 次工具调用"
          + (out.trace?.repairs?.length ? " · 修复 " + out.trace.repairs.length + " 次" : ""))

        await ctx.step("publish", () => ctx.log((result.trace?.agentName || "AI Agent") + " · " + result.response))
        return action({ response: result.response, json: result.json ?? null, trace: result.trace ?? {} })
      },
    },
  ],
}
