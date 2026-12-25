import { escapeHtml as esc } from "./icons"

export interface Rubric {
  output: string
  interactive: boolean
  criteria: string[]
  actions: { kind: string; x?: number; y?: number; key?: string; hold?: number; ms?: number; to_x?: number; to_y?: number }[]
}

interface Rating { score: number; evidence: string }
interface Sample {
  case: string
  shots: { step: number; thumbnail: string; file: string; changedPixels: number }[]
  assessment: {
    scores: number[]
    disagreements: string[]
    problems: string[]
    reviews: { ratings: Rating[]; advice: string }[]
  }
}

export interface QualityReview { samples: Sample[]; unavailable?: string }

function actionLabel(a: Rubric["actions"][number]): string {
  if (a.kind === "key") return a.key + (a.hold ? " 按住 " + a.hold + " ms" : "")
  if (a.kind === "wait") return "等待 " + a.ms + " ms"
  const point = "(" + a.x + ", " + a.y + ")"
  return a.kind === "drag" ? "拖动 " + point + " → (" + a.to_x + ", " + a.to_y + ")" : "点击 " + point
}

function sampleView(s: Sample, rubric: Rubric): string {
  const a = s.assessment
  return `<section class="quality-sample">
    <strong>${esc(s.case)}</strong>
    <div class="quality-frames">${s.shots.map(shot => `
      <figure title="${esc(shot.file)}">
        <img alt="${esc(s.case)} · 第 ${shot.step} 步" loading="lazy" src="data:image/png;base64,${esc(shot.thumbnail)}">
        <figcaption>${shot.step ? "第 " + shot.step + " 步 · " + shot.changedPixels + " 像素变化" : "初始画面"}</figcaption>
      </figure>`).join("")}</div>
    ${a.problems.map(p => `<p class="evo-danger">${esc(p)}</p>`).join("")}
    ${a.disagreements.length ? `<p class="evo-danger">评审有分歧 · ${esc(a.disagreements.join("、"))}</p>` : ""}
    ${a.reviews.length === 2 ? rubric.criteria.map((name, i) => `
      <details><summary><b class="${a.scores[i] >= 3 ? "evo-pass" : "evo-danger"}">${a.reviews.map(v => v.ratings[i].score).join(" / ")}</b>　${esc(name)}</summary>
      ${a.reviews.map((v, j) => `<p>评审 ${j + 1}　${esc(v.ratings[i].evidence)}</p>`).join("")}</details>`).join("") : ""}
    ${a.reviews.map((v, i) => v.advice ? `<p>建议 ${i+1}　${esc(v.advice)}</p>` : "").join("")}
  </section>`
}

export function qualityView(rubric?: Rubric, review?: QualityReview): string {
  if (!review || !rubric) return ""
  return `<div class="quality-view">
    <p class="muted">${rubric.interactive ? "交互试玩" : "视觉评审"} · 每项展示两次评分，满分 4，均达到 3 分才通过</p>
    ${rubric.actions.length ? `<p>${esc(rubric.actions.map(actionLabel).join(" → "))}</p>` : ""}
    ${review.unavailable ? `<p class="evo-danger">${esc(review.unavailable)}</p>` : ""}
    ${review.samples.map(s => sampleView(s, rubric)).join("")}
  </div>`
}
