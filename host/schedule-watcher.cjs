"use strict"
const {
  parseCronExpression,
  matchesCron,
  cronMinuteKey,
  nextCronTime,
  describeScheduleConfig,
} = require("../sdk/triggers.cjs")

function createScheduleTriggerDriver({ minIntervalMs = 5000, cronPollMs = 10000 } = {}) {
  return (item, ctx) => {
    const cfg = item.config
    const mode = cfg.mode === "cron" ? "cron" : "interval"
    const schedule = describeScheduleConfig(cfg)
    let tick = 0

    if (mode === "interval") {
      const intervalMs = Math.max(minIntervalMs, Math.round((Number(cfg.intervalSec) || 300) * 1000))
      ctx.updateStatus({
        state: "watching",
        error: null,
        detail: schedule + " · 等待触发",
      })
      const timer = setInterval(() => {
        if (ctx.signal?.aborted) return
        tick += 1
        const nowIso = new Date(ctx.nowFn().getTime()).toISOString()
        ctx.updateStatus({
          state: "watching",
          lastCheckAt: nowIso,
          error: null,
          detail: schedule + " · 第 " + tick + " 次触发",
        })
        void ctx.fire({ schedule, tick })
      }, intervalMs)
      timer.unref?.()
      ctx.addTimer(timer)
      return
    }

    const parsed = parseCronExpression(cfg.cron)
    if (!parsed.ok) {
      ctx.updateStatus({
        state: "error",
        error: parsed.error,
        detail: "Cron 配置无效：" + parsed.error,
      })
      return
    }

    let lastMinuteKey = ""
    const updateNextDetail = (now) => {
      const next = nextCronTime(parsed, now)
      return schedule + (next ? (" · 下次 " + next.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })) : "")
    }
    ctx.updateStatus({
      state: "watching",
      error: null,
      detail: updateNextDetail(ctx.nowFn()),
    })

    const checkCron = () => {
      if (ctx.signal?.aborted) return
      const now = ctx.nowFn()
      const key = cronMinuteKey(now)
      const nowIso = now.toISOString()
      if (key !== lastMinuteKey && matchesCron(parsed, now)) {
        lastMinuteKey = key
        tick += 1
        ctx.updateStatus({
          state: "watching",
          lastCheckAt: nowIso,
          error: null,
          detail: schedule + " · 第 " + tick + " 次命中",
        })
        void ctx.fire({ schedule, tick })
        return
      }
      ctx.updateStatus({
        state: "watching",
        lastCheckAt: nowIso,
        error: null,
        detail: updateNextDetail(now),
      })
    }

    const timer = setInterval(checkCron, Math.max(20, cronPollMs))
    timer.unref?.()
    ctx.addTimer(timer)
  }
}

module.exports = { createScheduleTriggerDriver }
