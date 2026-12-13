"use strict"
import { $, icon, escapeHtml, validHexColor } from "./icons.js"
import { renderDashboardChildRunTreeHtml } from "./child-runs.js"

const STYLE_COLORS = {
  flow: "#ff987e",
  file: "#86baf8",
  data: "#beabff",
  agent: "#ff9e89",
  trigger: "#f5bd60",
  excel: "#8dd6b1",
  xml: "#ebbf87",
  missing: "#f6c473",
}

const SECTION_META = {
  running: {
    key: "running",
    title: "正在执行",
    desc: "正在本端或桌面端 / CLI / Web 实时跑流的蓝图，青绿边缘流光标识活跃状态",
    dotColor: "#75c7b5",
    statusLabel: "执行中",
    emptyHint: "暂无正在执行的蓝图 · 打开任意蓝图点击「运行」后会以青绿流光实时显示在这里",
  },
  watching: {
    key: "watching",
    title: "正在监听",
    desc: "Git 分支变化及插件自定义事件触发器持续守护中，琥珀金边缘流光提示在线监听",
    dotColor: "#f5bd60",
    statusLabel: "监听中",
    emptyHint: "暂无正在监听的触发器 · 在含事件触发器节点的蓝图中点击「开启监听」后会以琥珀流光常驻显示",
  },
  scheduled: {
    key: "scheduled",
    title: "正在定时",
    desc: "按固定间隔或 5 段 Cron 计划待命执行，靛紫边缘流光标识周期任务",
    dotColor: "#a79af4",
    statusLabel: "定时中",
    emptyHint: "暂无正在定时的蓝图 · 在含「定时触发」节点的蓝图中点击「开启监听」后会以靛紫流光按计划执行",
  },
  recent: {
    key: "recent",
    title: "最近",
    desc: "已打开与最近使用过的蓝图，点击缩略图直接切换或打开标签",
    dotColor: "#827e91",
    statusLabel: "待命",
    emptyHint: "暂无最近蓝图 · 点击右上角「+ 新建蓝图」或「打开文件…」开始创作",
  },
}

function formatElapsed(ms) {
  const sec = Math.max(0, ms / 1000)
  if (sec < 60) return "已耗时 " + sec.toFixed(1) + "s"
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return "已耗时 " + m + "m " + String(s).padStart(2, "0") + "s"
}

function formatRelativeTime(timestamp) {
  if (!timestamp || !Number.isFinite(timestamp)) return "最近打开"
  const diffSec = Math.max(0, Math.round((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return "刚刚编辑"
  if (diffSec < 3600) return Math.floor(diffSec / 60) + " 分钟前"
  if (diffSec < 86400) return Math.floor(diffSec / 3600) + " 小时前"
  const days = Math.floor(diffSec / 86400)
  if (days < 7) return days + " 天前"
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" }).format(new Date(timestamp))
}

function shortenPath(raw) {
  if (!raw) return "未保存草稿"
  const normalized = String(raw).replace(/\\/g, "/")
  const parts = normalized.split("/").filter(Boolean)
  if (parts.length <= 3) return normalized
  return "…/" + parts.slice(-3).join("/")
}

function stripBlueprintExt(filename) {
  return String(filename || "").replace(/\.bp\.js$/i, "") || "未命名蓝图"
}

function normalizePathKey(raw) {
  return raw ? String(raw).replace(/\\/g, "/").toLowerCase() : ""
}

function sourceBadgeLabel(source) {
  return source === "desktop" ? "桌面端" : source === "cli" ? "CLI" : source === "web" ? "Web" : "外部"
}

export function createDashboard(store, callbacks) {
  const root = $("dashboard-view")
  let activeFilter = "all"
  let searchTerm = ""
  let lastStructKey = ""
  let renderTimer = null
  let elapsedTimer = null

  function buildTabPreview(tab) {
    const rawNodes = tab.graph?.nodes ?? []
    const rawEdges = tab.graph?.edges ?? []
    const nodeById = new Map()
    const nodes = []
    const summary = store.previewAudit(tab.graph, scheduleRender)
    for (const node of rawNodes) {
      nodeById.set(node.id, node)
      const spec = store.specOf(node)
      const inCount = (spec?.inputs?.length ?? 0) + (node.custom?.length ?? 0)
      const outCount = spec?.outputs?.length ?? 0
      if (nodes.length < 64) {
        const customColor = validHexColor(spec?.color)
        nodes.push({
          id: node.id,
          x: Math.round(Number(node.x) || 0),
          y: Math.round(Number(node.y) || 0),
          w: Math.round(Number(spec?.width) || 200),
          h: 58 + Math.max(1, inCount, outCount) * 26,
          style: spec?.style || (spec?.missing ? "missing" : "data"),
          ...(customColor ? { color: customColor } : {}),
          triggerKind: spec?.trigger?.kind || null,
        })
      }
    }
    const kept = new Set(nodes.map((n) => n.id))
    const edges = []
    for (const edge of rawEdges) {
      if (edges.length >= 128) break
      const from = edge?.from?.nodeId
      const to = edge?.to?.nodeId
      if (!kept.has(from) || !kept.has(to)) continue
      const fromNode = nodeById.get(from)
      const fromPin = fromNode && store.specOf(fromNode)?.outputs?.find((p) => p.id === edge.from.pinId)
      edges.push({ from, to, exec: fromPin?.type === "Exec" })
    }
    return {
      name: tab.graph?.name || "",
      locked: tab.graph?.locked === true || tab.auditMode === true,
      demo: tab.graph?.demo === true,
      nodeCount: rawNodes.length,
      riskCounts: summary?.riskCounts,
      riskSources: summary?.riskSources,
      nodes,
      edges,
    }
  }

  function renderRiskPills(preview) {
    const rc = preview?.riskCounts ?? {}
    if (!preview?.nodeCount) return ""
    const pill = (tier, count, label) => {
      if (!count) return ""
      const title = [label, ...(Array.isArray(preview.riskSources?.[tier]) ? preview.riskSources[tier] : [])].join("\n")
      return '<span class="bp-dash-risk tier-' + tier + '" title="' + escapeHtml(title) + '"><i></i>' + count + " " + label + "</span>"
    }
    const count = key => Number.isSafeInteger(rc[key]) && rc[key] >= 0 && rc[key] <= preview.nodeCount ? rc[key] : null
    const complete = ["sideEffect", "cost", "gate", "unknown", "pure"].every(key => count(key) !== null)
    const pills = pill("side-effect", count("sideEffect"), "副作用") + pill("cost", count("cost"), "AI/GPU")
      + pill("gate", count("gate"), "核查") + pill("unknown", complete ? rc.unknown : preview.nodeCount, "风险未知")
    if (!pills && rc.pure !== preview.nodeCount) return pill("unknown", preview.nodeCount, "风险未知")
    return pills || '<span class="bp-dash-risk tier-pure" title="全部为纯确定性节点"><i></i>纯确定性</span>'
  }

  function thumbSignature(preview, activeNodeIds) {
    if (!preview?.nodes?.length) return "empty"
    const rc = preview.riskCounts
    const rSig = JSON.stringify([rc, preview.riskSources])
    const nSig = preview.nodes.map((n) => n.id + ":" + n.x + "," + n.y + (activeNodeIds?.has(n.id) ? "*" : "")).join(";")
    const eSig = preview.edges.length
    return preview.locked + "|" + preview.nodeCount + "|" + eSig + "|" + rSig + "|" + nSig
  }

  function renderMiniGraphSvg(preview, sectionKey, activeNodeIds) {
    const nodes = preview?.nodes ?? []
    const edges = preview?.edges ?? []
    if (!nodes.length) {
      return '<svg viewBox="0 0 268 86" class="bp-dash-svg" aria-hidden="true">'
        + '<rect x="108" y="31" width="52" height="24" rx="5" fill="#1b1d28" stroke="#36384a" stroke-dasharray="3 3"/>'
        + '<rect x="116" y="41" width="36" height="3" rx="1.5" fill="#52556b"/></svg>'
    }
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const n of nodes) {
      minX = Math.min(minX, n.x)
      minY = Math.min(minY, n.y)
      maxX = Math.max(maxX, n.x + n.w)
      maxY = Math.max(maxY, n.y + n.h)
    }
    const rawW = Math.max(1, maxX - minX)
    const rawH = Math.max(1, maxY - minY)
    const padSpanW = Math.max(rawW, 720)
    const padSpanH = Math.max(rawH, 240)
    const padX = 14
    const padY = 10
    const scale = Math.min((268 - padX * 2) / padSpanW, (86 - padY * 2) / padSpanH, 0.23)
    const drawW = rawW * scale
    const drawH = rawH * scale
    const offX = (268 - drawW) / 2 - minX * scale
    const offY = (86 - drawH) / 2 - minY * scale

    const boxById = new Map()
    const mappedNodes = nodes.map((n) => {
      const w = Math.max(6, n.w * scale)
      const h = Math.max(4.5, n.h * scale)
      const x = n.x * scale + offX
      const y = n.y * scale + offY
      const color = validHexColor(n.color)
        || (n.triggerKind === "schedule" ? "#a79af4" : (STYLE_COLORS[n.style] ?? STYLE_COLORS.data))
      const active = Boolean(activeNodeIds?.has(n.id))
      const item = { id: n.id, x, y, w, h, color, active }
      boxById.set(n.id, item)
      return item
    })

    const wireColor = sectionKey === "running" ? "#75c7b5"
      : sectionKey === "watching" ? "#f5bd60"
      : sectionKey === "scheduled" ? "#a79af4"
      : "#4a4d62"

    const wiresHtml = edges.map((e) => {
      const src = boxById.get(e.from)
      const dst = boxById.get(e.to)
      if (!src || !dst) return ""
      const x1 = src.x + src.w
      const y1 = src.y + src.h * 0.5
      const x2 = dst.x
      const y2 = dst.y + dst.h * 0.5
      const dx = Math.max(8, Math.abs(x2 - x1) * 0.45)
      const d = "M " + x1.toFixed(1) + " " + y1.toFixed(1)
        + " C " + (x1 + dx).toFixed(1) + " " + y1.toFixed(1)
        + ", " + (x2 - dx).toFixed(1) + " " + y2.toFixed(1)
        + ", " + x2.toFixed(1) + " " + y2.toFixed(1)
      const live = sectionKey !== "recent" && (
        sectionKey === "running"
          ? (src.active || dst.active || e.exec)
          : src.active
      )
      const stroke = live ? wireColor : (e.exec ? "#66627c" : "#43465a")
      return '<path d="' + d + '" fill="none" stroke="' + stroke + '" stroke-width="' + (live ? "1.8" : "1.2")
        + '" stroke-opacity="' + (live ? "0.95" : "0.72") + '"' + (live ? ' class="bp-wire-live"' : "") + "/>"
    }).join("")

    const nodesHtml = mappedNodes.map((n) => {
      const rx = Math.min(3.2, n.h * 0.28)
      const barH = Math.max(1.6, Math.min(4.5, n.h * 0.3))
      const lineW = Math.max(4, n.w - 8)
      return "<g>"
        + (n.active ? '<rect x="' + (n.x - 1.8).toFixed(1) + '" y="' + (n.y - 1.8).toFixed(1)
          + '" width="' + (n.w + 3.6).toFixed(1) + '" height="' + (n.h + 3.6).toFixed(1)
          + '" rx="' + (rx + 1.4).toFixed(1) + '" fill="none" stroke="' + n.color + '" stroke-opacity="0.55" stroke-width="1.4"/>' : "")
        + '<rect x="' + n.x.toFixed(1) + '" y="' + n.y.toFixed(1)
        + '" width="' + n.w.toFixed(1) + '" height="' + n.h.toFixed(1)
        + '" rx="' + rx.toFixed(1) + '" fill="#1b1d28" stroke="' + (n.active ? n.color : "#343748")
        + '" stroke-width="' + (n.active ? "1.2" : "0.9") + '"/>'
        + '<rect x="' + n.x.toFixed(1) + '" y="' + n.y.toFixed(1)
        + '" width="' + n.w.toFixed(1) + '" height="' + barH.toFixed(1)
        + '" rx="' + Math.min(1.8, barH * 0.45).toFixed(1) + '" fill="' + n.color + '" fill-opacity="0.9"/>'
        + (n.h >= 10 && n.w >= 14
          ? '<rect x="' + (n.x + 4).toFixed(1) + '" y="' + (n.y + barH + 3).toFixed(1)
            + '" width="' + lineW.toFixed(1) + '" height="2" rx="1" fill="#6d7087" fill-opacity="0.68"/>'
          : "")
        + "</g>"
    }).join("")

    return '<svg viewBox="0 0 268 86" class="bp-dash-svg" aria-hidden="true">' + wiresHtml + nodesHtml + "</svg>"
  }

  function computeRunningStats(runSource, graph) {
    const activeNodeIds = new Set()
    let activeLabel = ""
    let stepText = ""
    let completedNodes = 0
    let activeStepRatio = 0
    for (const node of graph?.nodes ?? []) {
      const run = runSource?.nodeRuns?.get(node.id)?.latest
      if (!run) continue
      if (run.phase === "completed") {
        completedNodes += 1
      } else if (run.phase === "running" || run.phase === "paused") {
        activeNodeIds.add(node.id)
        if (!activeLabel) {
          const spec = store.specOf(node)
          activeLabel = node.name || spec?.label || node.id
          const total = spec?.steps?.length || run.steps?.length || 0
          const activeStep = run.steps?.[run.active]?.label
          if (activeStep) stepText = activeStep
          if (total > 0) activeStepRatio = Math.min(0.95, ((run.complete || 0) + 0.35) / total)
        }
      }
    }
    const runnableTotal = Math.max(1, (graph?.nodes ?? []).filter((n) => !store.specOf(n)?.entry).length)
    const progress = Math.max(8, Math.min(96, Math.round(((completedNodes + activeStepRatio) / runnableTotal) * 100)))
    return { activeNodeIds, activeLabel, stepText, progress }
  }

  function collectSections() {
    const running = []
    const watching = []
    const scheduled = []
    const recent = []
    const openFileKeys = new Set()

    for (const tab of store.tabs) {
      const preview = buildTabPreview(tab)
      const name = store.tabName(tab)
      const pathText = tab.file ? shortenPath(tab.file) : (tab.workspace ? shortenPath(tab.workspace) + " · 草稿" : (tab.graph?.demo ? "内置演示蓝图" : "未保存草稿"))
      const locked = tab.graph?.locked === true || tab.auditMode === true
      if (tab.file) openFileKeys.add(normalizePathKey(tab.file))

      const activeRuns = store.activeRunsForTab(tab.id)
      for (const runEntry of activeRuns) {
        const stats = computeRunningStats(runEntry, tab.graph)
        const childTreeHtml = renderDashboardChildRunTreeHtml(runEntry, tab.id, runEntry.id)
        const childTreeSig = (runEntry.childRunOrder ?? []).map((cid) => {
          const rec = runEntry.childRuns?.get(cid)
          return rec ? (cid + ":" + rec.phase + ":" + rec.completedNodes + ":" + (rec.activeNodeLabel || "")) : ""
        }).join("|")
        const statusText = runEntry.activePause
          ? ((runEntry.activePause.reason === "question" ? "等待回复提问 · " : "等待人工核查 · ") + runEntry.activePause.title)
          : stats.activeLabel
            ? ("执行中 · " + stats.activeLabel + (stats.stepText ? " · " + stats.stepText : ""))
            : (runEntry.modeLabel ? runEntry.modeLabel + "中…" : "正在执行…")
        const showSeq = activeRuns.length > 1 || Boolean(runEntry.triggerKind)
        const cardName = showSeq ? (name + " · #" + runEntry.seq) : name
        const cardPath = runEntry.summary && runEntry.summary !== runEntry.modeLabel
          ? (runEntry.summary + " · " + pathText)
          : pathText
        running.push({
          cardKey: "run:" + runEntry.id,
          sectionKey: "running",
          tabId: tab.id,
          runId: runEntry.id,
          name: cardName,
          pathText: cardPath,
          nodeCount: preview.nodeCount,
          locked,
          statusText,
          metaRight: formatElapsed(performance.now() - runEntry.startedPerf),
          elapsedRunId: runEntry.id,
          progress: stats.progress,
          preview,
          activeNodeIds: stats.activeNodeIds,
          thumbSig: thumbSignature(preview, stats.activeNodeIds),
          childTreeHtml,
          childTreeSig,
          quickOp: "stop-run",
          quickLabel: "停止",
        })
      }

      if (tab.watchState?.watching) {
        const triggers = tab.watchState.triggers ?? []
        const formatTriggerMeta = (list, defaultIdle, pluralLabel, verb) => {
          const fires = list.reduce((sum, t) => sum + (t.fireCount || 0), 0)
          const active = list.reduce((sum, t) => sum + (t.activeCount || 0), 0)
          const pending = list.reduce((sum, t) => sum + (t.pendingCount || 0), 0)
          if (active > 0 || pending > 0) {
            const cap = list.length === 1 && list[0].maxConcurrency > 1 ? ("/" + list[0].maxConcurrency) : ""
            return "并发 " + active + cap + (pending > 0 ? " · 排队 " + pending : "")
          }
          return fires > 0 ? (verb + " " + fires + " 次") : (list.length > 1 ? list.length + pluralLabel : defaultIdle)
        }
        const eventTriggers = triggers.filter((t) => t.kind !== "schedule" && t.state !== "idle")
        if (eventTriggers.length) {
          const primary = eventTriggers[0]
          const activeIds = new Set(eventTriggers.map((t) => t.nodeId))
          watching.push({
            cardKey: "watch:" + tab.id,
            sectionKey: "watching",
            tabId: tab.id,
            name,
            pathText,
            nodeCount: preview.nodeCount,
            locked,
            statusText: primary.detail || (primary.label + " · 监听中"),
            metaRight: formatTriggerMeta(eventTriggers, "监听待命", " 个监听器", "累计触发"),
            preview,
            activeNodeIds: activeIds,
            thumbSig: thumbSignature(preview, activeIds),
            quickOp: "stop-watch",
            quickLabel: "停止监听",
          })
        }
        const schedTriggers = triggers.filter((t) => t.kind === "schedule" && t.state !== "idle")
        if (schedTriggers.length) {
          const primary = schedTriggers[0]
          const activeIds = new Set(schedTriggers.map((t) => t.nodeId))
          scheduled.push({
            cardKey: "sched:" + tab.id,
            sectionKey: "scheduled",
            tabId: tab.id,
            name,
            pathText,
            nodeCount: preview.nodeCount,
            locked,
            statusText: primary.detail || (primary.label + " · 定时中"),
            metaRight: formatTriggerMeta(schedTriggers, "等待触发", " 个定时任务", "已运行"),
            preview,
            activeNodeIds: activeIds,
            thumbSig: thumbSignature(preview, activeIds),
            quickOp: "stop-watch",
            quickLabel: "停止定时",
          })
        }
      }

      const recentStatus = activeRuns.length > 1 ? (activeRuns.length + " 个并发运行中")
        : activeRuns.length === 1 ? "当前运行中"
        : tab.watchState?.watching ? "后台监听中"
        : store.dirty(tab) ? "已打开 · 有未保存修改"
        : locked ? "已打开 · 已锁定"
        : tab.graph?.demo ? "演示蓝图 · 已打开"
        : "已打开标签"
      recent.push({
        cardKey: "open:" + tab.id,
        sectionKey: "recent",
        tabId: tab.id,
        name,
        pathText,
        nodeCount: preview.nodeCount,
        locked,
        statusText: recentStatus,
        metaRight: tab.file ? "本地已打开" : "已打开标签",
        preview,
        activeNodeIds: null,
        thumbSig: thumbSignature(preview, null),
        quickOp: "open-tab",
        quickLabel: "切换标签",
      })
    }

    for (const task of store.externalLiveTasks ?? []) {
      if (!task?.id) continue
      const sourceBadge = sourceBadgeLabel(task.source)
      const preview = task.preview ?? null
      const activeIds = new Set(Array.isArray(task.activeNodeIds) ? task.activeNodeIds : [])
      const basePath = task.file ? shortenPath(task.file) : (task.workspace ? shortenPath(task.workspace) : (sourceBadge + " 进程任务"))
      const pathText = task.summary && task.summary !== basePath ? (task.summary + " · " + basePath) : basePath
      const sectionKey = task.kind === "scheduled" ? "scheduled" : task.kind === "watching" ? "watching" : "running"
      const target = sectionKey === "running" ? running : sectionKey === "watching" ? watching : scheduled
      const startedAt = Number(task.startedAt) || Date.now()
      const useElapsed = sectionKey === "running" && !task.metaRight
      target.push({
        cardKey: "ext:" + task.id,
        sectionKey,
        externalTaskId: task.id,
        externalSource: task.source || "cli",
        sourceBadge,
        name: task.name || "未命名蓝图",
        pathText,
        nodeCount: preview?.nodeCount ?? task.nodeCount ?? 0,
        locked: task.locked === true || preview?.locked === true,
        statusText: task.statusText || (sectionKey === "running" ? "正在执行…" : sectionKey === "scheduled" ? "定时中" : "监听中"),
        metaRight: useElapsed ? formatElapsed(Date.now() - startedAt) : (task.metaRight || (sourceBadge + " 运行中")),
        ...(useElapsed ? { elapsedStart: startedAt } : {}),
        ...(sectionKey === "running" && typeof task.progress === "number" ? { progress: task.progress } : {}),
        preview,
        activeNodeIds: activeIds,
        thumbSig: thumbSignature(preview, activeIds),
        quickOp: task.canStop === false ? "" : "stop-external",
        quickLabel: sectionKey === "running" ? "停止" : (sectionKey === "scheduled" ? "停止定时" : "停止监听"),
      })
    }

    for (const entry of store.recentFilesCache ?? []) {
      const detailKey = normalizePathKey(entry.detail)
      const nameKey = normalizePathKey(entry.name)
      if (detailKey && openFileKeys.has(detailKey)) continue
      if (store.bridge.platform === "web" && nameKey && store.tabs.some((t) => normalizePathKey(t.file) === nameKey)) continue
      const preview = entry.preview ?? null
      const name = (preview?.name && preview.name.trim()) ? preview.name.trim() : stripBlueprintExt(entry.name)
      const locked = preview?.locked === true
      const nodeCount = preview?.nodeCount ?? 0
      recent.push({
        cardKey: "recent:" + entry.id,
        sectionKey: "recent",
        recentId: entry.id,
        name,
        pathText: shortenPath(entry.detail || entry.name),
        nodeCount,
        locked,
        statusText: locked ? "最近记录 · 已锁定" : "最近记录",
        metaRight: formatRelativeTime(entry.updatedAt),
        preview,
        activeNodeIds: null,
        thumbSig: thumbSignature(preview, null),
        quickOp: "open-recent",
        quickLabel: "立即打开",
      })
    }

    return [
      { ...SECTION_META.running, items: running },
      { ...SECTION_META.watching, items: watching },
      { ...SECTION_META.scheduled, items: scheduled },
      { ...SECTION_META.recent, items: recent },
    ]
  }

  function renderCard(item, meta) {
    const isActive = meta.key !== "recent"
    const wrapCls = "bp-dash-card-wrap " + (isActive ? ("is-active state-" + meta.key) : "is-idle")
    const dataAttrs = 'data-card-key="' + escapeHtml(item.cardKey) + '"'
      + (item.tabId ? ' data-open-tab="' + escapeHtml(item.tabId) + '"' : "")
      + (item.runId ? ' data-open-run="' + escapeHtml(item.runId) + '"' : "")
      + (item.recentId ? ' data-open-recent="' + escapeHtml(item.recentId) + '"' : "")
      + (item.externalTaskId ? ' data-open-external="' + escapeHtml(item.externalTaskId) + '"' : "")
    const quickAttrs = 'data-quick-op="' + escapeHtml(item.quickOp) + '"'
      + (item.tabId ? ' data-tab-id="' + escapeHtml(item.tabId) + '"' : "")
      + (item.runId ? ' data-run-id="' + escapeHtml(item.runId) + '"' : "")
      + (item.recentId ? ' data-recent-id="' + escapeHtml(item.recentId) + '"' : "")
      + (item.externalTaskId ? ' data-external-id="' + escapeHtml(item.externalTaskId) + '"' : "")
    return '<article class="' + wrapCls + '" ' + dataAttrs + ' data-thumb-sig="' + escapeHtml(item.thumbSig) + '"'
      + (item.childTreeSig ? ' data-child-tree-sig="' + escapeHtml(item.childTreeSig) + '"' : "")
      + ' tabindex="0" role="button" aria-label="打开蓝图 ' + escapeHtml(item.name) + '">'
      + '<div class="bp-dash-card-inner">'
      + '<div class="bp-dash-thumb">'
      + renderMiniGraphSvg(item.preview, meta.key, item.activeNodeIds)
      + '<div class="bp-dash-top-left">'
      + '<span class="bp-dash-badge state-' + meta.key + '"><i class="' + (isActive ? "bp-pulse-dot" : "") + '"></i>' + escapeHtml(meta.statusLabel) + '</span>'
      + (item.sourceBadge ? '<span class="bp-dash-source src-' + escapeHtml(item.externalSource || "cli") + '" title="来自 ' + escapeHtml(item.sourceBadge) + ' 进程">' + escapeHtml(item.sourceBadge) + '</span>' : "")
      + '</div>'
      + '<div class="bp-dash-top-right">'
      + (item.locked ? '<span class="bp-dash-lock" title="白盒审阅视图已锁定（仅常量可编辑）">' + icon("lock") + '</span>' : "")
      + (item.quickOp ? '<button type="button" class="bp-dash-quick" ' + quickAttrs + '>' + escapeHtml(item.quickLabel) + '</button>' : "")
      + '</div>'
      + (typeof item.progress === "number"
        ? '<div class="bp-dash-progress"><span data-dash-progress style="width:' + item.progress + '%"></span></div>'
        : "")
      + '</div>'
      + '<div class="bp-dash-body">'
      + '<div class="bp-dash-head-block">'
      + '<div class="bp-dash-title-row"><h3 data-dash-name title="' + escapeHtml(item.name) + '">' + escapeHtml(item.name) + '</h3>'
      + '<span class="bp-dash-nodes">' + (item.nodeCount ? item.nodeCount + " 节点" : "蓝图") + '</span></div>'
      + '<p class="bp-dash-path" data-dash-path title="' + escapeHtml(item.pathText) + '">' + escapeHtml(item.pathText) + '</p>'
      + '<div class="bp-dash-risks" data-dash-risks>' + renderRiskPills(item.preview) + '</div>'
      + '</div>'
      + '<div class="bp-dash-foot">'
      + '<span class="bp-dash-status' + (isActive ? " is-live state-" + meta.key : "") + '" data-dash-status title="' + escapeHtml(item.statusText) + '">' + escapeHtml(item.statusText) + '</span>'
      + '<span class="bp-dash-meta" data-dash-meta'
      + (item.elapsedRunId ? ' data-elapsed-run="' + escapeHtml(item.elapsedRunId) + '"' : "")
      + (item.elapsedStart ? ' data-elapsed-start="' + Math.round(item.elapsedStart) + '"' : "")
      + '>' + escapeHtml(item.metaRight) + '</span>'
      + '</div>'
      + (meta.key === "running" ? '<div class="bp-dash-child-slot" data-dash-children>' + (item.childTreeHtml || "") + '</div>' : "")
      + '</div></div></article>'
  }

  function ensureShell() {
    if (!root || root.dataset.mounted === "true") return
    root.dataset.mounted = "true"
    root.innerHTML = '<div class="dash-shell">'
      + '<div class="dash-toolbar">'
      + '<div class="dash-filters" id="dash-filters" role="tablist" aria-label="看板状态筛选">'
      + '<button type="button" class="dash-pill active" data-dash-filter="all" role="tab" aria-selected="true">全部看板</button>'
      + '<button type="button" class="dash-pill" data-dash-filter="running" role="tab" aria-selected="false"><i class="dot-running bp-pulse-dot"></i>正在执行 <span class="dash-pill-count count-running" data-filter-count="running">0</span></button>'
      + '<button type="button" class="dash-pill" data-dash-filter="watching" role="tab" aria-selected="false"><i class="dot-watching bp-pulse-dot"></i>正在监听 <span class="dash-pill-count count-watching" data-filter-count="watching">0</span></button>'
      + '<button type="button" class="dash-pill" data-dash-filter="scheduled" role="tab" aria-selected="false"><i class="dot-scheduled bp-pulse-dot"></i>正在定时 <span class="dash-pill-count count-scheduled" data-filter-count="scheduled">0</span></button>'
      + '<button type="button" class="dash-pill" data-dash-filter="recent" role="tab" aria-selected="false"><i class="dot-recent"></i>最近 <span class="dash-pill-count count-recent" data-filter-count="recent">0</span></button>'
      + '</div>'
      + '<div class="dash-tools">'
      + '<label class="dash-search">' + icon("search") + '<input id="dashboard-search" type="text" placeholder="搜索蓝图名称、路径或触发状态…" autocomplete="off"></label>'
      + '<button type="button" class="button primary small" id="dash-open-file">打开蓝图…</button>'
      + '<button type="button" class="button secondary small" id="dash-new-file">+ 新建蓝图</button>'
      + '</div></div>'
      + '<div id="dash-sections" class="dash-sections"></div>'
      + '<footer class="dash-legend">'
      + '<div class="dash-legend-items">'
      + '<span><i class="dot-running"></i>青绿流光：正在执行</span>'
      + '<span><i class="dot-watching"></i>琥珀流光：正在监听（事件触发器）</span>'
      + '<span><i class="dot-scheduled"></i>靛紫流光：正在定时（Cron / 间隔）</span>'
      + '<span><i class="dot-recent-ring"></i>静默描边：最近打开 / 待命</span>'
      + '</div>'
      + '<span class="dash-legend-tip">点击任意缩略图卡片即可直接切换或打开对应蓝图</span>'
      + '</footer></div>'

    $("dash-filters").addEventListener("click", (event) => {
      const btn = event.target.closest("[data-dash-filter]")
      if (!btn) return
      activeFilter = btn.dataset.dashFilter
      lastStructKey = ""
      render()
    })
    $("dashboard-search").addEventListener("input", (event) => {
      searchTerm = event.target.value
      lastStructKey = ""
      render()
    })
    $("dash-open-file").addEventListener("click", store.safe(() => callbacks.onOpenFile?.()))
    $("dash-new-file").addEventListener("click", () => callbacks.onNewFile?.())
    $("dash-sections").addEventListener("click", (event) => {
      const childRow = event.target.closest("[data-open-child-call]")
      if (childRow) {
        event.stopPropagation()
        const tab = store.tabs.find((t) => t.id === childRow.dataset.openChildTab)
        if (tab) callbacks.onOpenChildRun?.(tab, childRow.dataset.openChildCall, childRow.dataset.openChildRun || "")
        return
      }
      const quick = event.target.closest("[data-quick-op]")
      if (quick) {
        event.stopPropagation()
        const op = quick.dataset.quickOp
        if (op === "stop-run" && (quick.dataset.runId || quick.dataset.tabId)) {
          store.safe(() => callbacks.onStopRun?.(quick.dataset.runId || quick.dataset.tabId))()
        } else if (op === "stop-watch" && quick.dataset.tabId) store.safe(() => callbacks.onStopWatch?.(quick.dataset.tabId))()
        else if (op === "open-tab" && quick.dataset.tabId) {
          const tab = store.tabs.find((t) => t.id === quick.dataset.tabId)
          if (tab) callbacks.onOpenTab?.(tab)
        } else if (op === "open-recent" && quick.dataset.recentId) {
          store.safe(() => callbacks.onOpenRecent?.(quick.dataset.recentId))()
        } else if (op === "stop-external" && quick.dataset.externalId) {
          store.safe(() => callbacks.onStopExternalTask?.(quick.dataset.externalId))()
        }
        return
      }
      const card = event.target.closest("[data-card-key]")
      if (!card) return
      if (card.dataset.openTab) {
        const tab = store.tabs.find((t) => t.id === card.dataset.openTab)
        if (tab) callbacks.onOpenTab?.(tab, card.dataset.openRun || "")
      } else if (card.dataset.openRecent) {
        store.safe(() => callbacks.onOpenRecent?.(card.dataset.openRecent))()
      } else if (card.dataset.openExternal) {
        const task = (store.externalLiveTasks ?? []).find((t) => t.id === card.dataset.openExternal)
        if (task) store.safe(() => callbacks.onOpenExternalTask?.(task))()
      }
    })
    $("dash-sections").addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return
      if (event.target.closest("button")) return
      const childRow = event.target.closest("[data-open-child-call]")
      if (childRow) {
        event.preventDefault()
        childRow.click()
        return
      }
      const card = event.target.closest("[data-card-key]")
      if (!card) return
      event.preventDefault()
      card.click()
    })
  }

  function updateLiveSummary(sections) {
    const runCount = sections[0].items.length
    const watchCount = sections[1].items.length
    const schedCount = sections[2].items.length
    const pill = $("topbar-live-summary")
    if (!pill) return
    const parts = []
    if (runCount) parts.push(runCount + " 执行中")
    if (watchCount) parts.push(watchCount + " 监听中")
    if (schedCount) parts.push(schedCount + " 定时中")
    if (!parts.length) {
      pill.hidden = true
      return
    }
    const dotClass = runCount ? "dot-running" : watchCount ? "dot-watching" : "dot-scheduled"
    pill.innerHTML = '<i class="' + dotClass + ' bp-pulse-dot"></i><span>' + escapeHtml(parts.join(" · ")) + "</span>"
    pill.hidden = false
  }

  function activeBadgeCount() {
    let count = store.runsById.size + (store.externalLiveTasks?.length ?? 0)
    for (const tab of store.tabs) {
      if (tab.watchState?.watching) {
        const triggers = tab.watchState.triggers ?? []
        if (triggers.some((t) => t.kind !== "schedule" && t.state !== "idle")) count += 1
        if (triggers.some((t) => t.kind === "schedule" && t.state !== "idle")) count += 1
      }
    }
    return count
  }

  function hasAnyRunning() {
    return store.runsById.size > 0 || (store.externalLiveTasks ?? []).some((t) => t.kind === "running")
  }

  function syncElapsedTimer() {
    const needTick = store.activeView === "dashboard" && hasAnyRunning()
    if (needTick && !elapsedTimer) {
      elapsedTimer = setInterval(() => {
        if (store.activeView !== "dashboard" || !hasAnyRunning()) {
          syncElapsedTimer()
          return
        }
        const host = $("dash-sections")
        if (!host) return
        for (const el of host.querySelectorAll("[data-elapsed-run]")) {
          const runEntry = store.runsById.get(el.dataset.elapsedRun)
          if (runEntry) el.textContent = formatElapsed(performance.now() - runEntry.startedPerf)
        }
        const now = Date.now()
        for (const el of host.querySelectorAll("[data-elapsed-start]")) {
          const startedAt = Number(el.dataset.elapsedStart)
          if (Number.isFinite(startedAt)) el.textContent = formatElapsed(now - startedAt)
        }
      }, 400)
    } else if (!needTick && elapsedTimer) {
      clearInterval(elapsedTimer)
      elapsedTimer = null
    }
  }

  function render() {
    ensureShell()
    const sections = collectSections()
    updateLiveSummary(sections)
    syncElapsedTimer()
    if (!root || store.activeView !== "dashboard") return

    for (const sec of sections) {
      const badge = root.querySelector('[data-filter-count="' + sec.key + '"]')
      if (badge) badge.textContent = String(sec.items.length)
    }
    for (const pill of root.querySelectorAll("[data-dash-filter]")) {
      const selected = pill.dataset.dashFilter === activeFilter
      pill.classList.toggle("active", selected)
      pill.setAttribute("aria-selected", String(selected))
    }

    const q = searchTerm.trim().toLowerCase()
    const visible = sections
      .filter((s) => activeFilter === "all" || activeFilter === s.key)
      .map((s) => ({
        ...s,
        items: q
          ? s.items.filter((item) =>
            item.name.toLowerCase().includes(q)
            || item.pathText.toLowerCase().includes(q)
            || item.statusText.toLowerCase().includes(q)
            || (item.sourceBadge || "").toLowerCase().includes(q))
          : s.items,
      }))
      .filter((s) => !q || s.items.length > 0)

    const structKey = activeFilter + "::" + q + "::" + visible.map((s) =>
      s.key + "(" + s.items.length + ")=" + s.items.map((i) => i.cardKey).join(",")
    ).join("|")

    const container = $("dash-sections")
    if (!container) return

    if (structKey === lastStructKey) {
      for (const sec of visible) {
        for (const item of sec.items) {
          const card = container.querySelector('[data-card-key="' + CSS.escape(item.cardKey) + '"]')
          if (!card) continue
          const nameEl = card.querySelector("[data-dash-name]")
          if (nameEl && nameEl.textContent !== item.name) {
            nameEl.textContent = item.name
            nameEl.title = item.name
          }
          const pathEl = card.querySelector("[data-dash-path]")
          if (pathEl && pathEl.textContent !== item.pathText) {
            pathEl.textContent = item.pathText
            pathEl.title = item.pathText
          }
          const st = card.querySelector("[data-dash-status]")
          if (st && st.textContent !== item.statusText) {
            st.textContent = item.statusText
            st.title = item.statusText
          }
          const meta = card.querySelector("[data-dash-meta]")
          if (meta && meta.textContent !== item.metaRight) meta.textContent = item.metaRight
          const prog = card.querySelector("[data-dash-progress]")
          if (prog && typeof item.progress === "number") prog.style.width = item.progress + "%"
          if (card.dataset.thumbSig !== item.thumbSig) {
            card.dataset.thumbSig = item.thumbSig
            const oldSvg = card.querySelector(".bp-dash-svg")
            if (oldSvg) oldSvg.outerHTML = renderMiniGraphSvg(item.preview, sec.key, item.activeNodeIds)
            const risksEl = card.querySelector("[data-dash-risks]")
            if (risksEl) risksEl.innerHTML = renderRiskPills(item.preview)
          }
          if (sec.key === "running" && (card.dataset.childTreeSig || "") !== (item.childTreeSig || "")) {
            card.dataset.childTreeSig = item.childTreeSig || ""
            const slot = card.querySelector("[data-dash-children]")
            if (slot) slot.innerHTML = item.childTreeHtml || ""
          }
        }
      }
      return
    }
    lastStructKey = structKey

    if (!visible.length) {
      container.innerHTML = '<div class="dash-empty-search">未找到匹配「' + escapeHtml(searchTerm) + '」的蓝图</div>'
      return
    }

    container.innerHTML = visible.map((sec) => {
      const isRecent = sec.key === "recent"
      const body = sec.items.length
        ? '<div class="dash-grid' + (isRecent ? " is-recent" : "") + '">' + sec.items.map((item) => renderCard(item, sec)).join("") + "</div>"
        : '<div class="dash-empty-bar">' + escapeHtml(sec.emptyHint) + "</div>"
      return '<section class="dash-section">'
        + '<div class="dash-section-head">'
        + '<i class="dot-' + sec.key + (sec.items.length && !isRecent ? " bp-pulse-dot" : "") + '"></i>'
        + '<h2>' + escapeHtml(sec.title) + '</h2>'
        + '<span class="dash-section-count">' + sec.items.length + '</span>'
        + '<span class="dash-section-desc">' + escapeHtml(sec.desc) + '</span>'
        + '</div>'
        + body
        + '</section>'
    }).join("")
  }

  function scheduleRender() {
    if (renderTimer) return
    renderTimer = setTimeout(() => {
      renderTimer = null
      render()
    }, 60)
  }

  function focusSearch() {
    const input = $("dashboard-search")
    if (input) {
      input.focus()
      input.select()
    }
  }

  function clearSearch() {
    const input = $("dashboard-search")
    if (!input || !searchTerm) return false
    searchTerm = ""
    input.value = ""
    lastStructKey = ""
    render()
    return true
  }

  return {
    render,
    scheduleRender,
    activeBadgeCount,
    focusSearch,
    clearSearch,
  }
}
