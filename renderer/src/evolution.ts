import { copyPlainText } from "./docks"
import { escapeHtml as esc, icon } from "./icons"
import { competitionForm, competitionHistory, type Competition } from "./researcher-competition"
import type { StudioStore } from "./store-types"
import type { PortSpec } from "./types"

type Role = "worker" | "researcher"
interface Policy { provider: string; model: string; maxCalls: number }
interface Memory { id: string; parent: string | null; text: string; fromVersion: string }
interface Agent { name: string; memory: string | null }
interface Change { run: string; round: number; source: boolean; prompts: string[]; memories: string[] }
interface Search {
  id: string; researcher: string; state: string; rounds: number; width: number; patience: number
  requests: number; maxRequests: number; nextParent: string; checkpoint: number; error: string | null
  history: { parent: string; bestBefore: string; bestAfter: string; added: string[]; skipped: string[] }[]
}
interface Version {
  id: string
  role: Role
  parent: string | null
  proposedBy: string | null
  comparedTo: string | null
  decision: string
  note: string
  error: string | null
  durationMs: number
  agents: Record<string, Agent>
  agentCalls: number
  researcherCalls: number
  exploration: Change | null
  score: number | null
  rows: { name: string; passed: boolean; errors: string[] }[]
}
interface Report {
  remaining: number
  bestFile: string
  added: string[]
  task: {
    id: string; goal: string; best: string; versions: Version[]; timeoutMs: number
    suite: { cases: unknown[] }; agentPolicy: Policy | null; memories: Memory[]
    explorations: Search[]
    champion: string | null; competitions: Competition[]; holdout: { cases: unknown[] } | null
  }
}

const descriptions: Record<string, string> = {
  baseline: "基线", promoted: "晋级", retained: "保留分支", regression: "出现回归",
  registered: "接口通过", blocked: "已阻止", failed: "执行失败", timeout: "超时",
}

const states: Record<string, string> = {
  running: "进行中", paused: "已暂停", interrupted: "意外中断", perfect: "用例全部通过",
  budget: "版本预算用完", requestLimit: "已达请求上限", stalled: "连续多轮未提升",
  roundLimit: "已达轮数上限", exhausted: "研究员没有新方案", failed: "探索失败",
}

function history(task: Report["task"]) {
  return task.explorations.slice().reverse().map((s, i) => `
    <details class="evo-history" ${i ? "" : "open"}>
      <summary>探索 ${esc(s.id)} · ${esc(states[s.state])} · ${s.history.length}/${s.rounds} 轮${s.requests || task.agentPolicy ? ` · ${s.requests}/${s.maxRequests} 次请求` : ""}</summary>
      <div class="evo-results">
        <small>研究员 ${esc(s.researcher)}　每轮最多 ${s.width} 版　连续 ${s.patience} 轮未晋级时停止</small>
        ${s.history.map((r, n) => `<div>第 ${n + 1} 轮　${esc(r.parent)} → ${esc(r.added.join("、") || "无新增版本")}　最佳 ${esc(r.bestBefore)} → <b>${esc(r.bestAfter)}</b></div>
          ${r.skipped.map(reason => `<div class="evo-danger">跳过 · ${esc(reason)}</div>`).join("")}`).join("")}
        ${s.error ? `<p class="evo-danger">${esc(s.error)}</p>` : ""}
        ${s.state === "running" && !i ? `<button data-watch class="button secondary small">查看进度与暂停</button>` : ""}
        ${s.state === "paused" && !i ? s.checkpoint === task.versions.length ?
          `<button data-resume class="button primary small">从 ${esc(s.nextParent)} 续跑 ${esc(s.id)}</button>` :
          "暂停后已有新提交，请从工作版本开始新探索。" : ""}
      </div>
    </details>`).join("")
}

function sample(ports: PortSpec[] = []) {
  return Object.fromEntries(ports.map(p => [p.id, p.type === "Number" ? 0 : p.type === "Boolean" ? false : p.type === "JSON" ? {} : ""]))
}

function tree(versions: Version[], parent: string | null, selected: string, best: string): string {
  const rows = versions.filter(v => v.parent === parent).map(v => `
    <li><button type="button" data-version="${esc(v.id)}" aria-pressed="${selected === v.id}">
      <span><b>${esc(v.id)}</b> ${esc(descriptions[v.decision])} ${best === v.id ? "<em>最佳</em>" : ""}</span>
      <span>${v.score === null ? "" : v.score + "/" + v.rows.length}</span>
      <small>${esc(v.note || "未填写说明")}</small></button>
      ${tree(versions, v.id, selected, best)}
    </li>`)
  return rows.length ? "<ul>" + rows.join("") + "</ul>" : ""
}

export function openEvolution(store: StudioStore): void {
  const tab = store.activeTab
  if (!tab?.file || store.dirty(tab)) {
    store.toast("请先保存当前蓝图，再创建或打开进化任务")
    return
  }
  const dialog = document.createElement("dialog")
  dialog.className = "evo"
  dialog.setAttribute("aria-label", "蓝图进化")
  dialog.innerHTML = `
    <header><strong>蓝图进化</strong><span title="${esc(tab.file)}">${esc(tab.graph.name)}</span>
      <label>任务 ID <input name="task" value="default" maxlength="48" spellcheck="false"></label>
      <button class="button secondary small" data-open>打开任务</button>
      <button class="icon-btn" aria-label="关闭蓝图进化" data-close>${icon("close")}</button></header>
    <div class="evo-research" role="note"><strong>研究员 · 完整权限</strong><span>启动提案、探索或竞赛后，研究员及其自改版本可按本机配置读写文件、执行命令、联网、调用模型和插件，可能接触测试数据、产生费用或不可逆更改。仅运行可信研究员。单次研究限 10 分钟、128 次模型请求。工作版仍按原策略隔离。</span></div>
    <div class="evo-approval" hidden></div>
    <div class="evo-row evo-progress" hidden><span role="status"></span><button data-pause class="button secondary small">本轮后暂停</button></div>
    <div class="evo-main"></div>
    <footer role="status" aria-live="polite"></footer>`
  document.body.append(dialog)
  const el = <T extends HTMLElement = HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!
  const main = el(".evo-main")
  const approval = el(".evo-approval")
  const progress = el(".evo-progress")
  const pause = el<HTMLButtonElement>("[data-pause]")
  const status = el("footer")
  const field = (name: string) => el<HTMLInputElement>(`[name="${name}"]`)
  const openButton = el<HTMLButtonElement>("[data-open]")
  let taskId = "default"
  let selectedResearcher = ""
  let busy = false
  let editing = false
  let policy: Policy | null = null
  let authorized = false
  const info = (text: string, error = false) => {
    status.textContent = text
    status.classList.toggle("evo-danger", error)
  }
  const request = <T>(payload: Record<string, unknown>, editRole?: Role): Promise<T> => {
    const action = String(payload.action)
    const researcherEdit = (action === "submit" && payload.role === "researcher")
      || (["remember", "rollback"].includes(action) && editRole === "researcher")
    if (policy && !["tree", "source", "init", "pause"].includes(String(payload.action))) {
      if (!authorized && !researcherEdit) throw new Error("请先在上方勾选授权，确认工作版模型服务与费用上限。")
      payload.agentProvider = policy.provider
    }
    if (researcherEdit || ["step", "explore", "compete", "resume"].includes(action)) {
      payload.fullResearcher = true
    }
    return store.bridge.evolution(tab.id, taskId, payload) as Promise<T>
  }
  function watch(run: string, start?: Record<string, unknown>) {
    const league = run.startsWith("c")
    void act("正在运行。关闭此窗口不会请求暂停。", async () => {
      if (start && policy && !authorized) throw new Error("请先在上方勾选授权，确认工作版模型服务与费用上限。")
      progress.hidden = false
      pause.disabled = true
      pause.textContent = league ? "本代后暂停" : "本轮后暂停"
      const line = el(".evo-progress span")
      line.textContent = league ? "正在评测留出基线…" : "正在准备探索…"
      let done = false
      let pending = false
      let requested = false
      pause.onclick = async () => {
        pause.disabled = requested = true
        try {
          await request({ action: "pause", run })
          pause.textContent = "已请求暂停"
        } catch (e) {
          pause.disabled = requested = false
          info(String(e), true)
        }
      }
      const check = async () => {
        if (pending || done || !dialog.open) return
        pending = true
        try {
          const result = await request<Report>({ action: "tree" })
          const { task } = result
          const c = task.competitions.find(x => x.id === run)
          if (!done && c?.state === "running") {
            const g = c.history[c.history.length - 1]
            line.textContent = `${c.id} · 第 ${c.history.length || 1}/${c.generations} 代　${g ? `已评测 ${g.entries.length}/${g.participants.length} 位研究员` : "正在准备自改"}　当前在任 ${task.champion || c.roster[0]}`
            pause.disabled = requested
          }
          const s = task.explorations.find(x => x.id === run)
          if (!done && s?.state === "running") {
            line.textContent = `${s.id} · ${s.researcher} 正在探索　已记录 ${s.history.length}/${s.rounds} 轮　当前最佳 ${task.best}`
              + (policy || s.requests ? `　已记录 ${s.requests}/${s.maxRequests} 次请求` : "")
            pause.disabled = requested
          }
          return result
        } catch (e) {
          if (!done) line.textContent = "读取进度失败，正在重试…"
        } finally { pending = false }
      }
      const timer = start ? window.setInterval(check, 650) : undefined
      try {
        let result: Report | undefined
        if (start) {
          result = await request<Report>(start)
        } else {
          while (dialog.open) {
            result = await check()
            if (result && ![...result.task.explorations, ...result.task.competitions].some(x => x.id === run && x.state === "running")) break
            await new Promise(resolve => window.setTimeout(resolve, 800))
          }
        }
        if (dialog.open && result) {
          if (league) selectedResearcher = result.task.champion || ""
          await show(result, result.task.best)
        }
      } finally {
        done = true
        window.clearInterval(timer)
        progress.hidden = true
      }
    })
  }
  async function act(message: string, fn: () => Promise<void>) {
    if (busy) return
    busy = true
    approval.inert = true
    main.inert = true
    field("task").disabled = true
    openButton.disabled = true
    info(message)
    try {
      await fn()
    } catch (e) {
      info(e instanceof Error ? e.message : String(e), true)
    } finally {
      busy = false
      approval.inert = false
      main.inert = false
      field("task").disabled = editing
      openButton.disabled = editing
    }
  }
  const upload = (button: string, target: string, accept: string) => {
    el(button).onclick = () => {
      const picker = document.createElement("input")
      picker.type = "file"
      picker.accept = accept
      picker.onchange = () => void act("正在读取文件…", async () => {
        const file = picker.files?.[0]
        if (file) field(target).value = await file.text()
        info(file?.name || "")
      })
      picker.click()
    }
  }
  function create() {
    policy = null
    authorized = false
    approval.hidden = true
    const providers = Object.values(store.settingsSnapshot?.providers ?? {})
      .filter(p => !p.authMode || p.authMode === "api-key")
    main.innerHTML = `<form class="evo-setup">
      <h2>建立基线</h2>
      <p>从已保存的蓝图开始。工作版候选在独立进程中测试。研究员使用蓝图所在目录和各节点配置的模型。</p>
      <label>进化目标<input name="goal" required maxlength="400" value="通过更多用例并保留原有通过项"></label>
      <div class="evo-row">
        <label>候选版本预算<input name="budget" type="number" min="1" max="256" required value="32"></label>
        <label>工作版超时（毫秒）<input name="timeout" type="number" min="100" max="60000" required value="10000"></label>
      </div>
      <div class="evo-row">
        <label>工作版模型服务<select name="provider">
          <option value="">工作版仅纯计算</option>
          ${providers.map(p => `<option value="${esc(p.id)}">${esc(p.id)} · ${esc(p.model || p.defaultModel || "未配置模型")}</option>`).join("")}
        </select></label>
        <label>每次工作版试验的请求上限<input name="calls" type="number" min="1" max="128" required value="16" disabled></label>
      </div>
      <div class="evo-approval" data-consent hidden><label><input name="consent" type="checkbox">授权本任务发送提示、输入和节点记忆至所选服务，可能产生费用。工作版仅支持文本推理。</label></div>
      <div class="evo-row"><strong>固定测试集</strong><button type="button" data-import class="button secondary small">导入 .bp-test.json</button></div>
      <textarea aria-label="固定测试集" name="suite" spellcheck="false" required></textarea>
      <div class="evo-row"><span>用例在任务期间固定。更换目标或测试集时请使用新任务 ID。</span>
        <button class="button primary">创建并测试基线</button></div>
    </form>`
    field("suite").value = JSON.stringify({ cases: [{ name: "基本用例", inputs: sample(tab!.graph.inputs), expect: { outputs: sample(tab!.graph.outputs) } }] }, null, 2)
    upload("[data-import]", "suite", ".json")
    field("provider").onchange = () => {
      const active = !!field("provider").value
      field("calls").disabled = !active
      el("[data-consent]").hidden = !active
      field("consent").required = active
      field("consent").checked = false
      field("timeout").max = active ? "600000" : "60000"
      if (active && field("timeout").value === "10000") field("timeout").value = "120000"
      if (!active && Number(field("timeout").value) > 60000) field("timeout").value = "10000"
    }
    el("form").onsubmit = event => {
      event.preventDefault()
      void act("正在独立进程中运行基线…", async () => {
        taskId = field("task").value.trim()
        const data = await request<Report>({
          action: "init", goal: field("goal").value, budget: Number(field("budget").value),
          timeoutMs: Number(field("timeout").value), suite: JSON.parse(field("suite").value),
          ...(field("provider").value ? { agentProvider: field("provider").value, maxAgentCalls: Number(field("calls").value) } : {}),
        })
        authorized = field("consent").checked
        await show(data, data.task.best)
      })
    }
    info("填写预期输出，或导入已有用例。文件将保存在蓝图旁的 .bps/evolution 目录。")
  }

  async function show(data: Report, selected: string) {
    const { task } = data
    const v = task.versions.find(item => item.id === selected)!
    const researchers = task.versions.filter(item => item.role === "researcher" && !item.error)
    const { source } = await request<{ source: string }>({ action: "source", version: v.id })
    policy = task.agentPolicy
    approval.hidden = !policy
    if (policy) {
      approval.innerHTML = `<label><input type="checkbox" name="allow" ${authorized ? "checked" : ""}>
        授权工作版评测及记忆提炼将输入和节点记忆发送至 ${esc(policy.provider)} / ${esc(policy.model)}，可能产生费用</label>
        <span>每次工作版试验 ≤ ${policy.maxCalls} 次请求</span>`
      field("allow").onchange = () => {
        authorized = field("allow").checked
        if (authorized && status.textContent?.startsWith("请先在上方勾选授权")) info("已授权本次任务的模型调用。")
      }
    }
    editing = false
    field("task").value = task.id
    const disabled = !data.remaining || v.error ? "disabled" : ""
    const latest = task.explorations[task.explorations.length - 1]
    const league = task.competitions[task.competitions.length - 1]
    if (!selectedResearcher && task.champion) selectedResearcher = task.champion
    const change = v.exploration
    const meta = [
      descriptions[v.decision], v.parent && "父版 " + v.parent, v.proposedBy && "研究员 " + v.proposedBy,
      v.comparedTo && "对照 " + v.comparedTo, v.durationMs + " ms",
      policy && v.agentCalls + " 次模型请求", v.researcherCalls && "本批提案另用 " + v.researcherCalls + " 次请求",
      change && `${change.run} 第 ${change.round} ${v.role === "worker" ? "轮" : "代"}`, change?.source && "源码",
      change?.prompts.length && "提示词 " + change.prompts.join("、"),
      change?.memories.length && "记忆 " + change.memories.join("、"),
    ].filter(Boolean).join("  ·  ")
    main.innerHTML = `
      <div class="evo-summary"><b>${esc(task.goal)}</b><span>最佳 ${esc(task.best)}</span><span>剩余预算 ${data.remaining} 版</span></div>
      <div class="evo-split">
        <aside><h3>工作蓝图</h3>${tree(task.versions.filter(x => x.role === "worker"), null, selected, task.best)}
          <h3>研究员蓝图</h3>
          ${researchers.length ? `<button data-compete class="button secondary small">L4 · 研究员竞赛…</button>` : ""}
          ${tree(task.versions.filter(x => x.role === "researcher"), null, selected, task.champion || "")}
          ${!researchers.length ? `<button data-register class="button secondary small" ${data.remaining ? "" : "disabled"}>＋ 登记研究员</button>` : ""}
        </aside>
        <section>
          <div class="evo-row"><h2>${esc(v.id)}　${esc(v.note || "未填写说明")}</h2>
            <button data-fork class="button primary small" ${disabled}>从此版本分支</button></div>
          <div class="muted">${esc(meta)}</div>
          ${competitionHistory(task.competitions, task.versions.length)}
          ${history(task)}
          ${v.error ? `<p class="evo-danger">${esc(v.error)}</p>` : ""}
          ${v.rows.length ? `<details open><summary>用例通过　${v.score} / ${v.rows.length}</summary>
            <div class="evo-results">${v.rows.map(row => `<div class="${row.passed ? "evo-pass" : "evo-danger"}">
              ${row.passed ? "✓" : "×"}　${esc(row.name)} <small>${esc(row.errors.join(" / "))}</small></div>`).join("")}</div>
          </details>` : ""}
          ${Object.keys(v.agents).length ? `<div class="evo-memories">
            <strong>Agent 长期记忆</strong>
            ${Object.entries(v.agents).map(([node,a]) => `<div class="evo-row">
              <span><b>${esc(a.name)}</b> <code>${esc(node)}</code></span>
              <button class="button secondary small" data-memory="${esc(node)}">${esc(a.memory ?? "空记忆")} · 查看与修改</button>
            </div>`).join("")}
          </div>` : ""}
          ${researchers.length && v.role === "worker" ? `<div class="evo-row evo-step"><label>研究员
            <select name="researcher">${researchers.map(r => `<option value="${esc(r.id)}" ${r.id === selectedResearcher ? "selected" : ""}>${esc(r.id)} · ${esc(r.note)}</option>`).join("")}</select></label>
            <button class="button secondary small" data-step ${disabled}>生成并测试候选</button>
            <button class="button primary small" data-explore ${disabled}>自主探索…</button></div>
            ${policy ? `<p class="muted">单步生成最多 4 份候选。自主探索可设置多轮预算，自动修改源码、系统提示词和记忆。</p>` : ""}` : ""}
          <div class="evo-row"><strong>版本源码</strong><button data-copy class="button secondary small">复制源码</button></div>
          <pre>${esc(source)}</pre>
          <details><summary>固定测试集</summary><pre>${esc(JSON.stringify(task.suite, null, 2))}</pre></details>
          ${task.holdout ? `<details><summary>固定留出集</summary><pre>${esc(JSON.stringify(task.holdout, null, 2))}</pre></details>` : ""}
        </section>
      </div>`
    for (const btn of main.querySelectorAll<HTMLButtonElement>("[data-version]")) {
      btn.onclick = () => void act("读取版本…", () => show(data, btn.dataset.version!))
    }
    el("[data-fork]").onclick = () => draft(v.role, v.id, source)
    if (researchers.length) el("[data-compete]").onclick = compete
    if (main.querySelector("[data-continue-league]")) {
      el("[data-continue-league]").onclick = () => watch(league.id, { action: "resume", run: league.id })
    }
    if (main.querySelector("[data-follow-league]")) el("[data-follow-league]").onclick = () => watch(league.id)
    if (main.querySelector("[data-resume]")) {
      el("[data-resume]").onclick = () => watch(latest.id, { action: "resume", run: latest.id })
    }
    if (main.querySelector("[data-watch]")) el("[data-watch]").onclick = () => watch(latest.id)
    for (const btn of main.querySelectorAll<HTMLButtonElement>("[data-memory]")) {
      btn.onclick = () => memory(btn.dataset.memory!)
    }
    if (!researchers.length) el("[data-register]").onclick = () => draft("researcher", null, "")
    if (main.querySelector("[data-step]")) {
      const picker = el<HTMLSelectElement>("[name=researcher]")
      picker.onchange = () => { selectedResearcher = picker.value }
      el("[data-explore]").onclick = () => explore(picker.value)
      el("[data-step]").onclick = () => void act("研究员正在生成方案，每次最多 4 份…", async () => {
        const report = await request<Report>({ action: "step", parent: v.id, researcher: picker.value })
        await show(report, report.added.includes(report.task.best) ? report.task.best : report.added[0])
      })
    }
    el("[data-copy]").onclick = async () => info(await copyPlainText(source) ? "已复制源码" : "请选中源码手动复制")
    el('[aria-pressed="true"]').scrollIntoView({ block: "nearest" })
    info("最佳版本文件　" + data.bestFile)

    function beginEdit() {
      editing = true
      field("task").disabled = true
      openButton.disabled = true
    }

    function compete() {
      beginEdit()
      const start = task.champion || (v.role === "researcher" && !v.error ? v.id : selectedResearcher || researchers[0].id)
      const workers = task.versions.filter(x => x.role === "worker" && !x.error)
      main.innerHTML = competitionForm(researchers, workers, start, task.champion, !!task.holdout, true)
      if (!task.holdout) upload("[data-import]", "holdout", ".json")
      const opponents = Array.from(main.querySelectorAll<HTMLInputElement>("[name=opponent]"))
      const entrants = () => [field("incumbent").value, ...opponents.filter(x => x.checked && !x.disabled).map(x => x.value)]
      const num = (name: string) => Number(field(name).value)
      const refresh = () => {
        for (const box of opponents) {
          box.disabled = box.value === field("incumbent").value
          if (box.disabled) box.checked = false
        }
        {
          const seats = entrants().length + num("mutations") + 1
          const workerLimit = policy?.maxCalls ?? 0
          const bound = workerLimit + num("generations") * (128 + seats * num("repeats") * (num("requests") + workerLimit))
          el("[data-cost]").textContent = `含留出评测、自改和全部复测，按最多 ${seats} 位参赛者保守估计上限 ${bound} 次模型请求。CLI 按启动次数计，内部调用及插件费用另计。`
        }
      }
      refresh()
      el("form").oninput = refresh
      el("[data-back]").onclick = () => void act("读取版本…", () => show(data, selected))
      el("form").onsubmit = event => {
        event.preventDefault()
        let holdout: unknown
        if (!task.holdout) {
          try { holdout = JSON.parse(field("holdout").value.trim()) }
          catch { info("留出集 JSON 无效，请检查内容。", true); return }
        }
        watch("c" + task.competitions.length, {
          action: "compete", researchers: entrants(), parent: field("parent").value, holdout,
          generations: num("generations"), mutations: num("mutations"), repeats: num("repeats"),
          rounds: num("rounds"), width: num("width"), maxRequests: num("requests"),
        })
      }
      info("优先比较稳定新增的留出用例，再比较训练改进、不同通过组合与请求数。平分时保留在任研究员。")
    }

    function explore(researcher: string) {
      beginEdit()
      main.innerHTML = `<form class="evo-setup">
        <h2>自主探索 · ${esc(researcher)} 从 ${esc(v.id)} 开始</h2>
        <p>每轮由研究员提出多种方案，控制器逐一跑固定测试。只有多通过用例且保留所有旧通过项的版本才会晋级。</p>
        <div class="evo-row">
          <label>最多轮数<input name="rounds" type="number" min="1" max="32" required value="5"></label>
          <label>每轮最多候选数<input name="width" type="number" min="1" max="4" required value="3"></label>
        </div>
        <div class="evo-row">
          <label>连续几轮未晋级后停止<input name="patience" type="number" min="1" max="32" required value="3"></label>
          <label>本次探索模型请求上限<input name="requests" type="number" min="1" max="4096" required value="64"></label>
        </div>
        <p>任务剩余 ${data.remaining} 个版本。全部用例通过、预算用完或研究员没有新方案时会提前结束。可以在一轮结束后暂停。</p>
        <p class="muted">研究员可以查看训练输入、源码和节点经验。模型请求上限包含提案和回归。CLI 按启动次数计，内部调用及插件费用另计。</p>
        <div class="evo-row"><button type="button" class="button secondary" data-back>返回版本</button>
          <button class="button primary">开始自主探索</button></div>
      </form>`
      el("[data-back]").onclick = () => void act("读取版本…", () => show(data, selected))
      el("form").onsubmit = event => {
        event.preventDefault()
        watch("x" + task.explorations.length, {
          action: "explore", researcher, parent: v.id, rounds: Number(field("rounds").value),
          width: Number(field("width").value), patience: Number(field("patience").value),
          maxRequests: Number(field("requests").value),
        })
      }
      info("探索会保留所有已测试版本。暂停后继续同一次探索会沿用剩余预算。")
    }

    function memory(node: string) {
      beginEdit()
      const agent = v.agents[node]
      const history: Memory[] = []
      let cursor = agent.memory
      while (cursor) {
        const record = task.memories.find(m => m.id === cursor)!
        history.push(record)
        cursor = record.parent
      }
      const action = v.role === "worker" ? "测试" : "登记"
      main.innerHTML = `<form class="evo-setup evo-memory-form">
        <h2>${esc(agent.name)} · 长期记忆</h2>
        <p>从 ${esc(v.id)} 分支，仅修改 ${esc(node)}。当前使用 ${esc(agent.memory ?? "空记忆")}。新内容将完整替换该节点的经验，在本地明文保存。</p>
        <div class="evo-row">
          <label>历史快照<select name="snapshot">
            ${history.map(m => `<option value="${esc(m.id)}">${esc(m.id)} · 从 ${esc(m.fromVersion)} 写入</option>`).join("")}
            <option value="empty">空记忆</option>
          </select></label>
          <button type="button" class="button secondary" data-rollback disabled>回滚并${action}</button>
        </div>
        <pre class="evo-note"></pre>
        <div class="evo-row" ${policy ? "" : "hidden"}>
          <label>观察到的现象（可选）<input name="observation" maxlength="1024" placeholder="例如，侧身时易混淆左右手"></label>
          <button type="button" class="button secondary" data-suggest ${disabled}>提炼草稿 · 1 次请求</button>
        </div>
        <div data-preview hidden>
          <div class="evo-row"><strong>模型草稿</strong><button type="button" class="button secondary small" data-adopt>填入下方编辑框</button></div>
          <pre class="evo-note"></pre>
        </div>
        <strong>新记忆全文</strong>
        <textarea name="memory" aria-label="新记忆全文" required placeholder="只保留可以复用的经验，去除具体答案、个人信息和密钥"></textarea>
        <div class="evo-row"><button type="button" class="button secondary" data-back>返回版本</button>
          <button class="button primary" ${disabled}>保存新记忆并${action}</button></div>
      </form>`
      field("memory").value = history[0]?.text ?? ""
      const preview = () => {
        const id = field("snapshot").value
        el(".evo-note").textContent = history.find(m => m.id === id)?.text ?? "此节点没有长期记忆。"
        el<HTMLButtonElement>("[data-rollback]").disabled = !!disabled || id === (agent.memory ?? "empty")
      }
      field("snapshot").onchange = preview
      preview()
      el("[data-back]").onclick = () => void act("读取版本…", () => show(data, selected))
      el("[data-suggest]").onclick = () => void act("正在提炼经验草稿…", async () => {
        const result = await request<{ text: string }>({ action: "suggest", parent: v.id, node, observation: field("observation").value })
        el("[data-preview]").hidden = false
        el("[data-preview] pre").textContent = result.text
        el("[data-adopt]").onclick = () => {
          field("memory").value = result.text
          el("[data-preview]").hidden = true
          field("memory").focus()
        }
        info("草稿尚未保存。请审阅全文，确认没有测试答案和敏感信息。")
      })
      const commit = (payload: Record<string, unknown>) => void act("正在创建独立版本…", async () => {
        const report = await request<Report>({ ...payload, parent: v.id, node }, v.role)
        await show(report, report.added[0])
      })
      el("[data-rollback]").onclick = () => commit({ action: "rollback", to: field("snapshot").value })
      el("form").onsubmit = event => {
        event.preventDefault()
        commit({ action: "remember", text: field("memory").value })
      }
      info((policy ? "提炼会将观察和当前长期记忆发送到工作版配置的模型。" : "") + "保存或回滚会消耗一个版本预算，其他节点保持原样。")
    }

    function draft(role: Role, parent: string | null, initial: string) {
      beginEdit()
      main.innerHTML = `<form class="evo-setup">
        <h2>${parent ? "从 " + esc(parent) + " 创建分支" : "登记研究员蓝图"}</h2>
        <p>${role === "worker" ? "保持输入输出接口一致。只要旧用例退步，即使总分提升也会保留原最佳版本。" :
          "研究员使用 context: JSON → proposals: JSON 接口。登记只做静态检查。运行时沿用本机普通蓝图的能力和节点配置。"}</p>
        <label>方案说明<input name="note" placeholder="写下要验证的假设" maxlength="250"></label>
        <div class="evo-row"><strong>候选源码</strong><button data-import type="button" class="button secondary small">导入 .bp</button></div>
        <textarea spellcheck="false" aria-label="候选源码" name="code" required></textarea>
        <div class="evo-row"><button class="button secondary" data-back type="button">取消</button>
          <button class="button primary">${role === "worker" ? "提交并测试" : "检查并登记"}</button></div>
      </form>`
      field("code").value = initial
      upload("[data-import]", "code", ".bp")
      el("[data-back]").onclick = () => void act("读取版本…", () => show(data, selected))
      el("form").onsubmit = event => {
        event.preventDefault()
        void act("正在检查候选…", async () => {
          const report = await request<Report>({ action: "submit", role, parent, note: field("note").value, source: field("code").value })
          await show(report, report.added[0])
        })
      }
      info("提交将使用 1 个版本预算，失败版本也会归档。")
    }
  }
  const load = () => void act("载入进化任务…", async () => {
    const id = field("task").value.trim()
    const previous = taskId
    taskId = id
    try {
      const report = await request<Report | null>({ action: "tree" })
      if (id !== previous) { selectedResearcher = ""; authorized = false }
      if (report) await show(report, report.task.best)
      else create()
    } catch (e) { field("task").value = taskId = previous; throw e }
  })
  field("task").oninput = () => {
    if (!main.querySelector(".evo-split")) return
    main.inert = field("task").value.trim() !== taskId
    info(main.inert ? "点击「打开任务」切换到新 ID，或恢复原 ID 继续操作。" : "当前任务　" + taskId)
  }
  field("task").onkeydown = event => {
    if (event.key === "Enter") { event.preventDefault(); void load() }
  }
  openButton.onclick = () => { if (!editing) void load() }
  el("[data-close]").onclick = () => dialog.close()
  dialog.onclose = () => dialog.remove()
  dialog.showModal()
  void load()
}
