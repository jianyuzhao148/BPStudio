import { escapeHtml as esc } from "./icons"

interface Score {
  minTrainGain: number; verifiedGain: number; routes: number; requests: number; eligible: boolean
}
interface Entry {
  researcher: string; summary: Score
  trials: { note: string; error: string | null; trainGain: number; holdout: boolean[]; candidates: number }[]
}
export interface Competition {
  id: string; parent: string; roster: string[]; state: string; error: string | null; checkpoint: number
  generations: number; mutations: number; rounds: number; width: number; repeats: number; maxRequests: number
  baseline: boolean[]; baselineCalls: number
  history: {
    incumbent: string; winner: string | null; participants: string[]; revisionCalls: number
    skipped: string[]; entries: Entry[]
  }[]
}
interface Choice { id: string; note: string }
const states: Record<string, string> = {
  completed: "已完成", exhausted: "没有新对手", paused: "已暂停", running: "进行中",
  interrupted: "意外中断", failed: "竞赛失败",
}

export function competitionHistory(runs: Competition[], count: number) {
  return runs.slice().reverse().map((c, i) => `
    <details class="evo-history evo-contest" ${i === 0 ? "open" : ""}>
      <summary>研究员竞赛 ${esc(c.id)} · ${esc(states[c.state])} · ${c.history.length}/${c.generations} 代</summary>
      <div class="evo-results">
        <small>统一起点 ${esc(c.parent)}　留出基线 ${c.baseline.filter(Boolean).length}/${c.baseline.length}　每人 ${c.repeats} 次复测 × ${c.rounds} 轮 × ${c.width} 份方案</small>
        ${c.history.map((g, j) => `
          <div class="evo-row"><b>第 ${j+1} 代　${esc(g.incumbent)} → ${esc(g.winner || "待定")}</b><small>自改请求 ${g.revisionCalls} 次</small></div>
          <table>
            <thead><tr><th>研究员</th><th>留出稳定新增</th><th>训练最少新增</th><th>可复现路线</th><th>请求</th></tr></thead>
            <tbody>${g.entries.map(e => `<tr class="${g.winner === e.researcher ? "evo-pass" : ""}">
              <td>${esc(e.researcher)} ${g.winner === e.researcher ? "✓" : ""}</td>
              <td>+${e.summary.verifiedGain}</td><td>+${e.summary.minTrainGain}</td>
              <td>${e.summary.routes}</td><td>${e.summary.requests}</td>
            </tr>`).join("")}</tbody>
          </table>
          <details><summary>逐次复测记录</summary>
          ${g.entries.map(e => e.trials.map((t, k) => `<div>${esc(e.researcher)} 第 ${k+1} 次 · ${t.candidates} 份候选 · 训练 +${t.trainGain} ·
            ${t.error ? `<span class="evo-danger">${esc(t.error)}</span>` : `留出 ${t.holdout.filter(Boolean).length}/${t.holdout.length}　${esc(t.note || "沿用起点")}`}</div>`).join("")).join("")}
          </details>
          ${g.skipped.map(s => `<div class="evo-danger">跳过 · ${esc(s)}</div>`).join("")}
        `).join("")}
        ${c.error ? `<p class="evo-danger">${esc(c.error)}</p>` : ""}
        ${!i && c.state === "paused" ? (c.checkpoint === count ? `<button data-continue-league class="button primary small">续跑竞赛 ${esc(c.id)}</button>` : "暂停后已有新提交，请新开竞赛。") : ""}
        ${!i && c.state === "running" ? `<button data-follow-league class="button secondary small">查看竞赛与暂停</button>` : ""}
      </div>
    </details>`).join("")
}

export function competitionForm(researchers: Choice[], workers: Choice[], initial: string, champion: string | null, frozen: boolean, model: boolean) {
  const number = (label: string, name: string, min: number, max: number, value: number) =>
    `<label>${label}<input type="number" name="${name}" required min="${min}" max="${max}" value="${value}"></label>`
  return `<form class="evo-setup evo-league">
    <h2>L4 · 研究员竞赛</h2>
    <p>每代由在任研究员提出自己的改版。各研究员从同一工作版及其记忆独立探索，仅用各次最佳结果参加留出评测。冠军将负责下一代自改，正式工作版保持不变。</p>
    <div class="evo-row">
      <label>共同工作起点<select name="parent">${workers.map(w => `<option value="${esc(w.id)}">${esc(w.id)} · ${esc(w.note)}</option>`).join("")}</select></label>
      <label>在任研究员<select name="incumbent" ${champion ? "disabled" : ""}>${researchers.map(r => `<option value="${esc(r.id)}" ${r.id === initial ? "selected" : ""}>${esc(r.id)} · ${esc(r.note)}</option>`).join("")}</select></label>
    </div>
    ${researchers.length > 1 ? `<div class="evo-opponents"><strong>另选对手（最多 3 位）</strong>
      ${researchers.map(r => `<label><input type="checkbox" value="${esc(r.id)}" name="opponent">${esc(r.id)} · ${esc(r.note)}</label>`).join("")}</div>` : ""}
    <div class="evo-row">
      ${number("进化代数", "generations", 1, 8, 2)}
      ${number("每代自改方案数", "mutations", 0, 3, 1)}
      ${number("每人复测次数", "repeats", 2, 4, 2)}
    </div>
    <div class="evo-row">
      ${number("每次探索轮数", "rounds", 1, 8, 2)}
      ${number("每轮最多候选数", "width", 1, 4, 2)}
      ${model ? number("每次探索请求上限", "requests", 1, 4096, 32) : ""}
    </div>
    ${model ? `<div class="evo-approval" data-cost></div>` : ""}
    ${frozen ? `<p>沿用本任务首次竞赛的固定留出集。更换留出集需要新任务。</p>` : `
      <div class="evo-row"><strong>独立留出集</strong><button type="button" data-import class="button secondary small">导入留出集</button></div>
      <textarea name="holdout" aria-label="独立留出集" spellcheck="false" required placeholder="粘贴 .bp-test.json 内容，输入需与训练集不同。首次竞赛后固定。"></textarea>`}
    <div class="evo-row"><button type="button" data-back class="button secondary">返回版本</button>
      <button class="button primary">开始研究员竞赛</button></div>
  </form>`
}
