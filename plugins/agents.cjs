"use strict"
const { pin, field, action, describe, withWorkspaceDiff } = require("../sdk/node.cjs")
const { parseSchemaText } = require("../sdk/json-contract.cjs")
const { parseAgentContext } = require("../sdk/agent-context.cjs")
const { normalizeAskUserRequest, formatQuestionAnswerForAgent } = require("../sdk/agent-question.cjs")

const execIn = pin("in", "执行", "Exec", true)
const done = pin("done", "完成", "Exec")
const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

module.exports = {
  group: "AI 与自动化",
  nodes: [
    {
      id: "ai.agent", label: "AI Agent", glyph: "agent", style: "agent", mode: "action", width: 214, dynamicInputs: true,
      audit: { tier: "cost", label: "AI 推理" },
      script: { alias: "agent", defaultOutput: "response" },
      inputs: [execIn, pin("prompt", "提示词", "Text"), pin("images", "图片", "Image[]"), pin("context", "上下文", "JSON")],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("response", "响应文本", "Text"),
        pin("json", "结构化 JSON", "JSON"),
        pin("context", "上下文", "JSON"),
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
        interactionMode: "autonomous",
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
        field("provider", "底层模型服务", "Text", "provider-select", {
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
          cliAuthOnly: true,
          canvas: true,
          options: [[false, "关闭"], [true, "开启（需允许写入工作目录）"]],
        }),
        field("interactionMode", "遇疑问向用户提问", "Text", "select", {
          options: [
            ["autonomous", "关闭（默认，无人值守自主完成）"],
            ["ask-when-needed", "开启（允许中途暂停并向用户提问）"],
          ],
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
        field("context", "上下文 / 记忆", "JSON", "linked"),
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
          const emitContext = typeof ctx.isOutputConnected === "function"
            ? ctx.isOutputConnected("context")
            : Boolean(ctx.hasOutputEdge?.("context"))
          const extras = {}
          for (const port of ctx.node.custom) extras[port.id] = await ctx.input(port.id)
          const cfg = ctx.node.config
          const inline = cfg.agentId === "inline"
          const requestedInteraction = cfg.interactionMode === "ask-when-needed" ? "ask-when-needed" : "autonomous"
          const canAskUser = requestedInteraction === "ask-when-needed" && ctx.canPause === true
          if (requestedInteraction === "ask-when-needed" && !ctx.canPause) {
            ctx.log("当前运行环境不支持人工交互（如无头 CLI 或后台触发器），Agent 将跳过提问直接自主完成", "warn")
          }
          return {
            agentId: inline ? "inline" : (cfg.agentId || undefined),
            provider: inline ? (cfg.provider || "codex") : undefined,
            model: cfg.model?.trim() || undefined,
            systemPrompt: cfg.systemPrompt || undefined,
            skills: Array.isArray(cfg.skills) ? cfg.skills : [],
            mcpServers: Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [],
            approveForMe: cfg.approveForMe === true,
            interactionMode: canAskUser ? "ask-when-needed" : "autonomous",
            maxSteps: cfg.maxSteps ?? 8,
            outputFormat: cfg.outputFormat || "text",
            outputSchema: cfg.outputSchema || "",
            repairAttempts: cfg.repairAttempts ?? 2,
            emitContext,
            prompt,
            images,
            context,
            extras,
          }
        }, (value) => {
          const historyCount = parseAgentContext(value.context).history.length
          return "提示词 " + value.prompt.length + " 字符 · " + value.images.length + " 张图片"
            + (historyCount ? " · 记忆 " + historyCount + " 条" : "")
        })

        let capabilitySummary = ""
        await ctx.step("capabilities", () => {
          if (!ctx.services.agents?.run) throw new Error("宿主尚未配置统一 Agent 运行时")
          const plan = ctx.services.agents.resolvePlan?.(request)
          capabilitySummary = plan
            ? plan.agentName + " (" + plan.providerId + ") · " + plan.skillIds.length + " Skills · " + plan.mcpServerIds.length + " MCP"
            : "准备完成"
        }, () => capabilitySummary)

        const trackFileChanges = configs(ctx, "trackFileChanges", true) !== false
        let questionCount = 0
        const onAskUser = request.interactionMode === "ask-when-needed"
          ? async (rawQuestion) => {
            questionCount++
            const normalized = normalizeAskUserRequest(rawQuestion)
            const firstQ = normalized.questions[0]?.question || "Agent 需要你的确认或补充信息"
            const agentLabel = ctx.node.name || ctx.node.config.agentName || "AI Agent"
            const detail = normalized.questions.map((q, idx) =>
              (normalized.questions.length > 1 ? (idx + 1) + ". " : "") + q.question
              + (q.options.length ? "\n选项：" + q.options.join(" / ") : "")
            ).join("\n\n")
            ctx.trace?.({
              kind: "info",
              status: "running",
              title: "Agent 向用户提问 #" + questionCount,
              summary: firstQ.slice(0, 120),
              detail,
              data: { questions: normalized.questions },
            })
            const decision = await ctx.pause({
              reason: "question",
              title: "Agent 提问 · " + agentLabel,
              note: normalized.context || "Agent 在执行过程中遇到需要你确认的问题，提交答复后将在原上下文继续执行。",
              questions: normalized.questions,
              hasRejectBranch: true,
            })
            const formatted = formatQuestionAnswerForAgent(normalized, decision)
            ctx.trace?.({
              kind: "info",
              status: decision.action === "reject" ? "failed" : "completed",
              title: decision.action === "reject" ? "用户跳过提问 #" + questionCount : "用户已回复 #" + questionCount,
              summary: formatted.slice(0, 140),
              detail: formatted,
              data: {
                action: decision.action,
                ...(decision.answers ? { answers: decision.answers } : {}),
                ...(decision.answer ? { answer: decision.answer } : {}),
                ...(decision.comment ? { comment: decision.comment } : {}),
              },
            })
            return {
              action: decision.action,
              answer: formatted,
              answers: decision.answers,
              rawAnswer: decision.answer,
              comment: decision.comment,
            }
          }
          : undefined
        const result = await ctx.step("invoke", async (report) => withWorkspaceDiff(ctx, trackFileChanges, () =>
          ctx.services.agents.run(request, ctx.signal, {
            report,
            log: ctx.log,
            onTrace: (entry) => ctx.trace?.(entry),
            onAskUser,
            onSkills: (list) => { if (list.length) report("已加载 " + list.length + " 个 Skill") },
            onMcpReady: ({ servers, tools }) => { if (servers.length) report("已连接 " + servers.length + " 个 MCP · " + tools.length + " 工具") },
          })
        ), (out) => (out.trace?.turns ?? 1) + " 轮推理 · " + (out.trace?.toolCalls?.length ?? 0) + " 次工具调用"
          + (questionCount ? " · 提问 " + questionCount + " 次" : "")
          + (out.trace?.repairs?.length ? " · 修复 " + out.trace.repairs.length + " 次" : ""))

        await ctx.step("publish", () => ctx.log((result.trace?.agentName || "AI Agent") + " · " + result.response))
        const outputs = { response: result.response, json: result.json ?? null, trace: result.trace ?? {} }
        if (request.emitContext && result.context !== undefined) outputs.context = result.context
        return action(outputs)
      },
    },
  ],
}
