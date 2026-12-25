import { escapeHtml as esc, formatJsonBlock, icon } from "./icons"
import { qualityView, type Rubric, type QualityReview } from "./quality-review"
import { openEvolution } from "./evolution"
import type { StudioStore, StudioTab } from "./types"

interface Model { name: string; provider: string; model: string; agent: string }
interface Evidence { review?: QualityReview; rows: { name: string; passed: boolean; errors: string[] }[]; actual: unknown[] }
interface Attempt { round: string; version?: string; score?: number; note?: string; error?: string; evidence?: Evidence }
interface Report {
  state: string; verified: boolean; requests: number; goal: string; directory: string; error?: string
  review?: Rubric; reviewDigest?: string; interface?: unknown; training?: unknown; fixedOutputs?: unknown; originalScore?: number; promotions?: number
  bestFile?: string; best?: { id: string; score: number; total: number; digest: string }
  attempts: Attempt[]; replay?: { passed: boolean; evidence: Evidence }
  transfer?: { review?: QualityReview; goal: string; case: { inputs: unknown; expect: { outputs: unknown } }
    passed?: boolean; runs: number; actual?: unknown; errors?: string[] }
}
interface Session {
  run: string; goal: string; model: string; running: boolean; requests: number
  steps: string[]; stage: string; report?: Report; error?: string; update?: () => void
}
const sessions = new WeakMap<StudioTab, Session>()
const byRun = new Map<string, Session>()
const stages = [["plan", "建立验收"], ["build", "研发与实测"], ["replay", "冻结复跑"], ["transfer", "换题验证"]]

export function autoProgress(event: Record<string, unknown>): void {
  const session = byRun.get(String(event.researchRun))
  if (!session || event.type !== "research-progress") return
  session.requests = Number(event.requests)
  session.steps.push(String(event.message))
  if (event.stage !== "review") session.stage = String(event.stage)
  session.update?.()
}

function detail(label: string, value: unknown) {
  return `<details><summary>${esc(label)}</summary><pre>${esc(formatJsonBlock(value))}</pre></details>`
}

function result(r: Report): string {
  const record = (label: string, e?: Evidence) => e?.review
    ? `<details><summary>${esc(label)}</summary>${qualityView(r.review, e.review)}</details>`
    : detail(label, e)
  const b = r.best
  const t = r.transfer
  const verdict: Record<string, string> = {
    verified: "同一份蓝图通过了新需求", transferFailed: "原题通过，新题首次执行未通过", replayFailed: "冻结后重跑未通过",
    partial: "已保留当前最佳版，仍有未通过的用例", blocked: "进化遇到阻碍", cancelled: "已停止进化",
  }
  return `<section class="auto-outcome">
    <h2 class="${r.verified ? "evo-pass" : "evo-danger"}">${esc(verdict[r.state] || r.state)}</h2>
    ${r.error ? `<p class="evo-danger">${esc(r.error)}</p>` : ""}
    ${b ? `<p>${r.originalScore != null ? "原版 " + r.originalScore + "/" + b.total + "　→　" : ""}最佳版 ${esc(b.id)} · ${b.score}/${b.total} ${r.review ? "达标分" : "通过"}　${r.promotions || 0} 次晋级　${r.replay ? "复跑" + (r.replay.passed ? "通过" : "失败") : "未复跑"}</p>` : ""}
    ${t ? `<div class="auto-transfer">
      <strong>同类新需求 · ${t.runs ? "首次执行" : "尚未执行"}</strong><p>${esc(t.goal)}</p>
      ${qualityView(r.review,t.review)}
      <dl>${(t.review ? [["输入",t.case.inputs]] : [["输入", t.case.inputs],["预期", t.case.expect.outputs],["实测", t.actual]]).map(([k,v]) =>
        `<dt>${esc(k)}</dt><dd>${esc(formatJsonBlock(v))}</dd>`).join("")}</dl>
      ${t.errors?.length ? `<p class="evo-danger">${esc(t.errors.join(" · "))}</p>` : ""}
    </div>` : ""}
    ${r.training ? detail("验收用例与公开接口", { ...r.training as object, interface: r.interface, fixedOutputs: r.fixedOutputs, review: r.review, reviewDigest: r.reviewDigest }) : ""}
    ${r.attempts.map(a => record([a.version || a.round, a.error ? "未通过" : a.score + "/" + b?.total, a.note || a.error].join(" · "), a.evidence)).join("")}
    ${r.replay ? record("冻结复跑记录", r.replay.evidence) : ""}
    ${detail("会话目录与源码指纹", { directory: r.directory, best: r.bestFile, sha256: b?.digest })}
  </section>`
}

export function openAutoEvolution(store: StudioStore, openFile: (path: string) => Promise<void>): void {
  const tab = store.activeTab
  if (!tab) return
  const dialog = document.createElement("dialog")
  dialog.className = "evo auto-evo"
  dialog.setAttribute("aria-label", "蓝图进化")
  const snapshotLabel = tab.graph.nodes.every(n => n.typeId === "flow.start") && !tab.graph.inputs?.length && !tab.graph.outputs?.length && !tab.graph.subgraphs?.length && !tab.graph.variables?.length
    ? "从空蓝图开始" : (store.dirty(tab) ? "当前画布 · 含未保存编辑" : "当前画布")
  dialog.innerHTML = `<header><strong>蓝图进化</strong><span>${esc(tab.graph.name)}</span>
    <button type="button" class="button secondary small" data-manual>高级任务与版本</button>
    <button type="button" class="icon-btn" aria-label="关闭蓝图进化" data-close>${icon("close")}</button></header>
    <div class="auto-body"></div><footer role="status"></footer>`
  document.body.append(dialog)
  dialog.showModal()
  const find = <T extends HTMLElement = HTMLElement>(sel: string) => dialog.querySelector<T>(sel)!
  const body = find(".auto-body")
  const footer = find("footer")
  const manual = find<HTMLButtonElement>("[data-manual]")
  const originalTab = tab
  let active = sessions.get(tab)
  find("[data-close]").onclick = () => dialog.close()
  manual.onclick = () => { dialog.close(); openEvolution(store) }
  dialog.onclose = () => {
    if (active?.update === update) active.update = undefined
    dialog.remove()
  }

  function timeline(stage: string, done = false) {
    const index = stages.findIndex(s => s[0] === (["baseline","evaluate"].includes(stage) ? "build" : stage === "verify" ? "transfer" : stage))
    return `<ol class="auto-stages">${stages.map(([, label], i) =>
      `<li class="${done || i < index ? "done" : i === index ? "current" : ""}"><b>${done || i < index ? "✓" : i + 1}</b>${label}</li>`).join("")}</ol>`
  }
  function update() {
    if (!dialog.open || !active) return
    const s = active
    manual.disabled = s.running
    if (s.running) {
      if (!body.querySelector("[data-steps]")) {
        body.innerHTML = `<div data-timeline></div><h2>${esc(s.goal)}</h2><p class="muted">${esc(s.model)}</p>
          <ol class="auto-log" data-steps aria-live="polite"></ol>
          <div class="evo-row"><span>关闭窗口后可从原标签重新查看</span>
            <button class="button secondary" data-stop>停止进化</button></div>`
        const stop = find<HTMLButtonElement>("[data-stop]")
        stop.onclick = async () => {
          stop.disabled = true
          try {
            const stopped = await store.bridge.stop(s.run)
            if (!stopped) throw new Error("会话正在准备或已结束")
            stop.textContent = "正在停止…"
          } catch (e) { stop.disabled = false; store.toast(String(e)) }
        }
      }
      find("[data-timeline]").innerHTML = timeline(s.stage)
      const log = find("[data-steps]")
      for (const text of s.steps.slice(log.childElementCount)) {
        const li = document.createElement("li")
        li.textContent = text
        log.append(li)
      }
      log.scrollTop = log.scrollHeight
      footer.textContent = "研究中 · 已记录 " + s.requests + " 次模型请求"
      return
    }
    const r = s.report
    body.innerHTML = `${timeline(s.stage, r?.verified)}<p class="muted">${esc(s.goal)}</p>
      ${r ? result(r) : `<p class="evo-danger">${esc(s.error)}</p>`}
      <div class="evo-row"><button class="button secondary" data-again>新需求</button>
        ${r?.bestFile ? '<button class="button primary" data-open>打开最佳蓝图</button>' : ""}</div>`
    footer.textContent = s.model + (r ? " · " + r.requests + " 次模型请求 · 结果保存在独立目录" : "")
    find("[data-again]").onclick = () => {
      if (store.activeTab && store.activeTab !== originalTab) {
        sessions.delete(store.activeTab)
        dialog.close()
        openAutoEvolution(store, openFile)
        return
      }
      sessions.delete(originalTab)
      active = undefined
      void setup(s.goal)
    }
    if (r?.bestFile) {
      const open = find("[data-open]")
      if (store.activeTab?.file === r.bestFile) open.textContent = "查看最佳蓝图"
      open.onclick = store.safe(async () => {
        if (store.activeTab?.file !== r.bestFile) await openFile(r.bestFile!)
        dialog.close()
      })
    }
  }

  async function setup(goal = "") {
    manual.disabled = false
    body.innerHTML = `<form>
      <div class="auto-origin"><span>${esc(snapshotLabel)}</span>使用启动时的快照，结果另存为新蓝图</div>
      <h2>你希望蓝图完成什么？</h2>
      <textarea name="goal" aria-label="一句需求" placeholder="描述目标、输入和你希望得到的结果" required maxlength="2048"></textarea>
      ${timeline("")}
      <div class="auto-options">
        <label>研究员<select name="model" aria-label="研究员模型"><option>正在读取本机配置…</option></select></label>
        <label>验收方式<select name="assessment" aria-label="验收方式"><option value="auto">研究员自动选择</option><option value="visual">视觉与审美</option><option value="interactive">交互试玩</option><option value="exact">精确输出</option></select></label>
        <label>工作版评测<select name="mode"><option value="isolated">独立进程 · 纯计算</option><option value="native">本机 · 含模型、文件和插件</option></select></label>
      </div>
      <div class="evo-research"><strong>完整权限</strong><span>研究员可读写本机文件、执行命令、联网、调用模型和插件，可能接触测试数据、产生费用或不可撤销的改动。视觉和试玩验收会离线运行作品，并把截图发给所选模型。<span data-warning hidden>本机评测会对每个用例重复执行工作版，副作用也会重复。</span></span></div>
      <div class="evo-row"><span>最多 6 版 · 每次研究限 10 分钟 · 总计 128 次模型请求</span>
        <button type="submit" class="button primary" disabled>开始自进化</button></div>
    </form>`
    const input = find<HTMLTextAreaElement>("[name=goal]")
    input.value = goal
    input.focus()
    const mode = find<HTMLSelectElement>("[name=mode]")
    mode.onchange = () => {find("[data-warning]").hidden = mode.value !== "native"}
    footer.textContent = "看图和试玩需本机 Chrome 或 Edge 以及支持图片的模型。CLI 按启动次数计，内部调用及插件费用另计。"
    const models = find<HTMLSelectElement>("[name=model]")
    try {
      const options = await store.bridge.evolution(originalTab.id, "", { action: "autoOptions" }) as Model[]
      if (!dialog.open) return
      const pretty = (m: Model) => [m.name, m.model].filter(Boolean).join(" · ")
      models.replaceChildren(...options.map((m,i) => new Option(pretty(m), String(i))))
      if (!options.length) { footer.textContent = "未找到可用模型，请先在服务设置中配置模型密钥或已登录的 CLI。"; return }
      find<HTMLButtonElement>("[type=submit]").disabled = false
      find("form").onsubmit = event => {
        event.preventDefault()
        const goal = input.value.trim()
        if (!goal || active?.running) { input.focus(); return }
        const m = options[Number(models.value)]
        const run = crypto.randomUUID()
        const session: Session = { goal, model: pretty(m), stage: "plan", steps: ["已捕获当前画布快照"], run: "research-" + run, running: true, requests: 0, update }
        active = session
        sessions.set(originalTab, session)
        byRun.set(session.run, session)
        const request = { action: "auto", run, goal, assessment: find<HTMLSelectElement>("[name=assessment]").value, agent: m.agent, provider: m.provider, native: mode.value === "native", snapshot: structuredClone(originalTab.graph) }
        update()
        void store.bridge.evolution(originalTab.id, "", request).then(async value => {
          const r = session.report = value as Report
          if (r.verified && r.bestFile && dialog.open && store.activeTab === originalTab) {
            try {
              await openFile(r.bestFile)
              if (store.activeTab && store.activeTab !== originalTab) sessions.set(store.activeTab, session)
            } catch (e) { store.toast("最佳蓝图已保存，打开失败 " + String(e)) }
          }
        }).catch(e => { session.error = String(e) }).finally(() => {
          session.running = false
          byRun.delete(session.run)
          session.update?.()
          if (!session.update) store.toast(session.report?.verified ? "蓝图已通过换题验证" : "进化已结束，可回原标签查看结果")
        })
      }
    } catch (e) { footer.textContent = String(e) }
  }
  if (active) { active.update = update; update() }
  else void setup()
}
