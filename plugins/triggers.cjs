"use strict"
const { pin, field, action, describe } = require("../sdk/node.cjs")
const {
  validateCronExpression,
  describeScheduleConfig,
  triggerConcurrencyDefaults,
  triggerConcurrencyFields,
} = require("../sdk/triggers.cjs")

const done = pin("done", "触发", "Exec")
const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

module.exports = {
  group: "触发器",
  nodes: [
    {
      id: "trigger.git", label: "Git 分支触发", glyph: "branch", style: "trigger", mode: "action", width: 224,
      script: { alias: "onGit" },
      audit: {
        tier: "gate",
        label: "Git 触发",
        byConfig: {
          field: "watchMode",
          map: {
            "remote-pull": { tier: "side-effect", label: "触发+拉取" },
          },
        },
      },
      entry: true,
      trigger: { kind: "git-branch" },
      inputs: [],
      outputs: [
        done,
        pin("source", "来源", "Text"),
        pin("branch", "分支", "Text"),
        pin("before", "旧提交", "Text"),
        pin("after", "新提交", "Text"),
        pin("commits", "提交记录", "Record[]"),
        pin("files", "变更文件", "Record[]"),
        pin("diff", "差异补丁", "Text"),
        pin("event", "触发事件", "JSON"),
      ],
      defaults: {
        repoDir: ".",
        branch: "",
        watchMode: "remote",
        intervalSec: 60,
        manualBaseRef: "HEAD~1",
        ...triggerConcurrencyDefaults({ concurrencyMode: "queue", maxConcurrency: 2 }),
      },
      summary: {
        field: "watchMode",
        map: {
          remote: "远端分支只读监听",
          "remote-pull": "远端更新自动拉取",
          local: "本地分支变化监听",
        },
        fallback: "Git 分支监听",
      },
      fields: [
        field("repoDir", "仓库目录（相对工作目录或白名单路径）", "Text", "text"),
        field("branch", "监听分支（留空为当前分支）", "Text", "text"),
        field("watchMode", "监测方式", "Text", "select", {
          options: [
            ["remote", "远端只读检测（git fetch，不改工作区）"],
            ["remote-pull", "远端更新自动拉取（干净工作区才 pull）"],
            ["local", "本地分支变化（git pull / commit 后触发）"],
          ],
        }),
        field("intervalSec", "检测间隔（秒，≥10）", "Number", "text"),
        field("manualBaseRef", "手动运行对比基线（如 HEAD~1）", "Text", "text"),
        ...triggerConcurrencyFields({ defaultMode: "queue" }),
      ],
      diagnose({ config }) {
        const sec = Number(config.intervalSec)
        if (!Number.isFinite(sec) || sec < 10) {
          return [{ severity: "error", code: "invalid-interval", message: "检测间隔必须是 ≥ 10 的有效秒数" }]
        }
        return []
      },
      steps: describe(["collect", "dispatch"], ["采集分支变更", "触发下游执行"]),
      async run(ctx) {
        const cfg = {
          repoDir: String(configs(ctx, "repoDir", ".") || ".").trim() || ".",
          branch: String(configs(ctx, "branch", "") || "").trim(),
          watchMode: String(configs(ctx, "watchMode", "remote") || "remote"),
          manualBaseRef: String(configs(ctx, "manualBaseRef", "HEAD~1") || "HEAD~1").trim(),
        }
        const incoming = ctx.trigger?.source === "trigger" && ctx.trigger.payload ? ctx.trigger.payload : null
        const data = await ctx.step("collect", async () => {
          if (incoming) {
            return {
              source: "trigger",
              branch: String(incoming.branch ?? cfg.branch),
              before: String(incoming.before ?? ""),
              after: String(incoming.after ?? incoming.head ?? ""),
              commits: Array.isArray(incoming.commits) ? incoming.commits : [],
              files: Array.isArray(incoming.files) ? incoming.files : [],
              diff: String(incoming.diff ?? incoming.diffText ?? ""),
              summary: String(incoming.summary ?? ""),
              firedAt: String(incoming.firedAt ?? ctx.trigger.firedAt ?? new Date().toISOString()),
            }
          }
          if (ctx.services.demo || typeof ctx.services.git !== "function") {
            const now = new Date().toISOString()
            return {
              source: "manual",
              branch: cfg.branch || "main",
              before: "0000000",
              after: "demo-head",
              commits: [{ id: "demo-head", subject: "示例手动触发快照" }],
              files: [],
              diff: "",
              summary: "手动演示触发 · " + (cfg.branch || "main"),
              firedAt: now,
            }
          }
          let res
          if (cfg.manualBaseRef) {
            try {
              res = await ctx.services.git({ repoDir: cfg.repoDir, action: "diff", baseRef: cfg.manualBaseRef, timeoutMs: 60000 }, ctx.signal)
            } catch {
              res = await ctx.services.git({ repoDir: cfg.repoDir, action: "status", timeoutMs: 60000 }, ctx.signal)
            }
          } else {
            res = await ctx.services.git({ repoDir: cfg.repoDir, action: "status", timeoutMs: 60000 }, ctx.signal)
          }
          return {
            source: "manual",
            branch: res.branch || cfg.branch,
            before: res.before || "",
            after: res.head || "",
            commits: Array.isArray(res.commits) ? res.commits : [],
            files: Array.isArray(res.files) ? res.files : [],
            diff: String(res.diffText ?? ""),
            summary: res.summary || "",
            firedAt: new Date().toISOString(),
          }
        }, (out) => (out.source === "trigger" ? "自动触发 · " : "手动触发 · ") + (out.branch || "HEAD")
          + (out.after ? " @" + out.after.slice(0, 8) : ""))

        const event = {
          kind: "git-branch",
          source: data.source,
          watchMode: cfg.watchMode,
          repoDir: cfg.repoDir,
          branch: data.branch,
          before: data.before,
          after: data.after,
          commits: data.commits,
          files: data.files,
          diffLength: data.diff.length,
          firedAt: data.firedAt,
        }
        await ctx.step("dispatch", () => ctx.log(
          "[Git触发/" + (data.source === "trigger" ? "自动" : "手动") + "] "
          + (data.summary || (data.branch + " · " + data.commits.length + " 提交 · " + data.files.length + " 文件"))
        ))
        return {
          ...action({
            source: data.source,
            branch: data.branch,
            before: data.before,
            after: data.after,
            commits: data.commits,
            files: data.files,
            diff: data.diff,
            event,
          }),
          preview: {
            kind: "kv",
            title: "Git 触发 · " + (data.branch || "HEAD"),
            items: [
              { label: "触发来源", value: data.source === "trigger" ? "自动监测命中" : "手动测试" },
              { label: "提交变化", value: data.before && data.after ? (data.before.slice(0, 8) + " → " + data.after.slice(0, 8)) : (data.after.slice(0, 8) || "-") },
              { label: "新增提交", value: String(data.commits.length) },
              { label: "变更文件", value: String(data.files.length) },
            ],
          },
        }
      },
    },
    {
      id: "trigger.cron", label: "定时触发", glyph: "clock", style: "trigger", mode: "action", width: 214,
      audit: { tier: "gate", label: "定时触发" },
      script: { alias: "onCron" },
      entry: true,
      trigger: { kind: "schedule" },
      inputs: [],
      outputs: [
        done,
        pin("source", "来源", "Text"),
        pin("firedAt", "触发时间", "Text"),
        pin("schedule", "计划规则", "Text"),
        pin("tick", "累计次数", "Number"),
        pin("event", "触发事件", "JSON"),
      ],
      defaults: {
        mode: "interval",
        intervalSec: 300,
        cron: "*/5 * * * *",
        ...triggerConcurrencyDefaults({ concurrencyMode: "queue", maxConcurrency: 4 }),
      },
      summary: {
        field: "mode",
        map: {
          interval: "固定间隔定时触发",
          cron: "Cron 表达式定时触发",
        },
        fallback: "定时触发",
      },
      fields: [
        field("mode", "定时方式", "Text", "select", {
          options: [
            ["interval", "固定间隔（秒）"],
            ["cron", "Cron 表达式（5 段）"],
          ],
        }),
        field("intervalSec", "间隔秒数（≥5）", "Number", "text", { when: ["mode", "interval"] }),
        field("cron", "Cron 表达式（分 时 日 月 周）", "Text", "text", {
          when: ["mode", "cron"],
          required: "请填写 5 段 Cron 表达式（如 */5 * * * *）",
        }),
        ...triggerConcurrencyFields({ defaultMode: "queue" }),
      ],
      diagnose({ config }) {
        if (config.mode === "cron") {
          const checked = validateCronExpression(config.cron)
          if (!checked.ok) return [{ severity: "error", code: "invalid-cron", message: checked.error }]
          return []
        }
        const sec = Number(config.intervalSec)
        if (!Number.isFinite(sec) || sec < 5) {
          return [{ severity: "error", code: "invalid-interval", message: "间隔秒数必须是 ≥ 5 的有效数值" }]
        }
        return []
      },
      steps: describe(["prepare", "dispatch"], ["读取触发时间", "触发下游执行"]),
      async run(ctx) {
        const cfg = {
          mode: configs(ctx, "mode", "interval") === "cron" ? "cron" : "interval",
          intervalSec: Number(configs(ctx, "intervalSec", 300)) || 300,
          cron: String(configs(ctx, "cron", "*/5 * * * *") ?? "").trim(),
        }
        const incoming = ctx.trigger?.source === "trigger" && ctx.trigger.payload ? ctx.trigger.payload : null
        const data = await ctx.step("prepare", () => {
          const schedule = describeScheduleConfig(cfg)
          if (incoming) {
            return {
              source: "trigger",
              firedAt: String(incoming.firedAt ?? ctx.trigger.firedAt ?? new Date().toISOString()),
              schedule: String(incoming.schedule ?? schedule),
              tick: Number.isFinite(Number(incoming.tick)) ? Number(incoming.tick) : 1,
            }
          }
          return {
            source: "manual",
            firedAt: new Date().toISOString(),
            schedule,
            tick: 1,
          }
        }, (out) => (out.source === "trigger" ? "定时触发 #" + out.tick : "手动触发") + " · " + out.schedule)

        const event = {
          kind: "schedule",
          mode: cfg.mode,
          source: data.source,
          schedule: data.schedule,
          firedAt: data.firedAt,
          tick: data.tick,
        }
        await ctx.step("dispatch", () => ctx.log(
          "[定时触发/" + (data.source === "trigger" ? "自动 #" + data.tick : "手动") + "] " + data.schedule + " · " + data.firedAt
        ))
        return {
          ...action({
            source: data.source,
            firedAt: data.firedAt,
            schedule: data.schedule,
            tick: data.tick,
            event,
          }),
          preview: {
            kind: "kv",
            title: "定时触发",
            items: [
              { label: "触发来源", value: data.source === "trigger" ? ("自动第 " + data.tick + " 次") : "手动测试" },
              { label: "计划规则", value: data.schedule },
              { label: "触发时间", value: data.firedAt.replace("T", " ").slice(0, 19) },
            ],
          },
        }
      },
    },
  ],
}
