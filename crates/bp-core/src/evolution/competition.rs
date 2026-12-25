//! Researcher selection is controller-owned. Contestants only see their own
//! private L3 search. Only its frozen finalist reaches the held-out suite.
use super::explore;
use super::model::{Action, Decision, Role, Suite, Task, Version};
use super::{append, Controller, Job, Outcome, Session, Store};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeSet, HashSet};

mod evaluation;
use evaluation::{contest, evaluate};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    Running,
    Paused,
    Interrupted,
    Completed,
    Exhausted,
    Failed,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Competition {
    pub id: String,
    pub parent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub research_base: Option<super::cycle::ResearchBase>,
    pub roster: Vec<String>,
    pub generations: usize,
    pub mutations: usize,
    pub repeats: usize,
    pub rounds: usize,
    pub width: usize,
    pub max_requests: usize,
    pub holdout_digest: String,
    pub baseline: Vec<bool>,
    pub baseline_calls: usize,
    pub state: State,
    pub history: Vec<Generation>,
    pub checkpoint: usize,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Generation {
    pub incumbent: String,
    pub revision_calls: usize,
    pub skipped: Vec<String>,
    pub participants: Vec<String>,
    pub entries: Vec<Entry>,
    pub winner: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub researcher: String,
    pub trials: Vec<Trial>,
    pub summary: Score,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trial {
    /// Live verification re-executes this run's immutable source in a new directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay_of: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub training_gains: Option<Vec<usize>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attempts: Vec<super::cycle::Attempt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finalist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finalist_run: Option<usize>,
    pub requests: usize,
    pub validation_calls: usize,
    #[serde(default, skip_serializing_if = "super::model::is_zero")]
    pub retry_requests: usize,
    pub candidates: usize,
    pub state: explore::State,
    pub plans: BTreeSet<Vec<usize>>,
    pub train_gain: usize,
    pub holdout: Vec<bool>,
    pub note: String,
    pub error: Option<String>,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Score {
    pub eligible: bool,
    pub verified_gain: usize,
    pub min_train_gain: usize,
    pub routes: usize,
    pub requests: usize,
    #[serde(default, skip_serializing_if = "super::model::is_zero")]
    pub retry_requests: usize,
}

impl Entry {
    fn check_replays(&self) -> bool {
        let Some(first) = self.trials.first() else {
            return true;
        };
        if first.training_gains.is_none() {
            // Offline contests and manifests written before frozen verification.
            return self
                .trials
                .iter()
                .all(|t| t.replay_of.is_none() && t.training_gains.is_none());
        }
        let mut runs = HashSet::new();
        if first.replay_of.is_some()
            || first
                .attempts
                .iter()
                .filter_map(|a| a.run)
                .any(|n| !runs.insert(n))
        {
            return false;
        }
        let frozen = first.verification_target();
        self.trials.iter().skip(1).all(|t| {
            t.training_gains.is_some() && t.requests == 0 && match frozen {
                None => t.replay_of.is_none() && t.attempts.is_empty() && t.candidates == 0,
                Some(original) => t.replay_of == original.run && t.candidates == 1
                    && matches!(t.attempts.as_slice(), [a] if a.source_digest == original.source_digest
                        && a.run.is_some_and(|n| runs.insert(n))),
            }
        })
    }

    fn score(&self, c: &Competition) -> Score {
        let mut score = Score::default();
        let mut routes = self
            .trials
            .first()
            .map(|t| t.plans.clone())
            .unwrap_or_default();
        for t in &self.trials {
            score.requests += t.requests + t.validation_calls;
            score.retry_requests += t.retry_requests;
            routes.retain(|p| t.plans.contains(p));
        }
        score.routes = routes.len();
        score.min_train_gain = self.trials.iter().map(|t| t.train_gain).min().unwrap_or(0);
        // Two different sets of passing cases can have the same count.
        // In a live contest rank only gains reproduced by the frozen candidate.
        if let Some(first) = self.trials.first().and_then(|t| t.training_gains.as_ref()) {
            score.min_train_gain = first
                .iter()
                .filter(|i| {
                    self.trials
                        .iter()
                        .all(|t| t.training_gains.as_ref().is_some_and(|g| g.contains(i)))
                })
                .count();
        }
        if self.trials.len() == c.repeats
            && self.trials.iter().all(|t| {
                t.error.is_none()
                    && t.holdout.len() == c.baseline.len()
                    && c.baseline
                        .iter()
                        .zip(&t.holdout)
                        .all(|(old, new)| !old || *new)
            })
        {
            score.verified_gain = c
                .baseline
                .iter()
                .enumerate()
                .filter(|(i, old)| !**old && self.trials.iter().all(|t| t.holdout[*i]))
                .count();
            score.eligible = score.verified_gain > 0 && score.min_train_gain > 0;
        }
        score
    }

    fn rank(&self) -> (usize, usize, usize, std::cmp::Reverse<usize>) {
        let s = &self.summary;
        (
            s.verified_gain,
            s.min_train_gain,
            s.routes,
            // Exclude involuntary upstream 429/5xx retries from tie-breaking
            // while keeping them counted in total billed `requests`.
            std::cmp::Reverse(s.requests.saturating_sub(s.retry_requests)),
        )
    }
}

impl Trial {
    pub(super) fn verification_target(&self) -> Option<&super::cycle::Attempt> {
        self.attempts
            .iter()
            .filter(|a| a.score.is_some() && a.run.is_some())
            .filter(|a| self.finalist_run.is_none() || self.finalist_run == a.run)
            .max_by_key(|a| a.score)
    }
}

impl Generation {
    fn select(&self, c: &Competition) -> String {
        let Some(first) = self.entries.first() else {
            return self.incumbent.clone();
        };
        // Never replace the incumbent just because its evaluator failed.
        if first.trials.iter().any(|t| t.error.is_some()) {
            return self.incumbent.clone();
        }
        let mut best = first;
        for candidate in self.entries.iter().skip(1) {
            let keeps = (0..c.baseline.len()).all(|i| {
                !first.trials.iter().all(|t| t.holdout.get(i) == Some(&true))
                    || candidate
                        .trials
                        .iter()
                        .all(|t| t.holdout.get(i) == Some(&true))
            });
            if candidate.summary.eligible
                && keeps
                && (!best.summary.eligible || candidate.rank() > best.rank())
            {
                best = candidate;
            }
        }
        best.researcher.clone()
    }
}

fn check_holdout(task: &Task, suite: &Suite) -> Result<(), String> {
    suite.validate()?;
    for (i, case) in suite.cases.iter().enumerate() {
        if task
            .suite
            .cases
            .iter()
            .chain(&suite.cases[..i])
            .any(|old| old.inputs == case.inputs)
        {
            return Err("留出集必须使用独立输入，不能与训练集或其他留出用例重复".into());
        }
    }
    Ok(())
}

impl Competition {
    fn check(&self, task: &Task) -> Result<(), String> {
        if !(1..=8).contains(&self.generations)
            || self.mutations > 3
            || !(2..=4).contains(&self.repeats)
            || !(1..=8).contains(&self.rounds)
            || !(1..=4).contains(&self.width)
            || !(1..=4096).contains(&self.max_requests)
            || self.roster.is_empty()
            || self.roster.len() > 4
            || self.roster.len() + self.mutations < 2
            || self.roster.iter().collect::<HashSet<_>>().len() != self.roster.len()
        {
            return Err("需 1–4 位不同研究员，每代 0–3 个自改提案，合计至少 2 位。支持 1–8 代、2–4 次复测、每次 1–8 轮、每轮 1–4 份方案、探索请求上限 1–4096".into());
        }
        task.parent(Role::Worker, Some(&self.parent))?;
        for r in &self.roster {
            task.parent(Role::Researcher, Some(r))?;
        }
        Ok(())
    }
}

pub fn validate(task: &Task) -> Result<(), String> {
    let mut champion: Option<&String> = None;
    let max_calls = task.agent_policy.as_ref().map_or(0, |p| p.max_calls);
    if let Some(s) = &task.holdout {
        check_holdout(task, s)?;
    }
    let fingerprint = task.holdout.as_ref().map(Suite::digest);
    for (i, c) in task.competitions.iter().enumerate() {
        c.check(task)?;
        let suite = task.holdout.as_ref().ok_or("竞赛缺少留出集")?;
        if c.id != format!("c{i}")
            || Some(&c.holdout_digest) != fingerprint.as_ref()
            || c.baseline.len() != suite.cases.len()
            || c.baseline_calls > max_calls
            || c.baseline
                .iter()
                .zip(&suite.cases)
                .any(|(p, case)| case.required && !p)
            || c.history.len() > c.generations
            || (c.state == State::Completed && c.history.len() != c.generations)
            || champion.is_some_and(|r| r != &c.roster[0])
            || (c.state == State::Running && i + 1 != task.competitions.len())
        {
            return Err("研究员竞赛起点、评测集或预算不一致".into());
        }
        for (n, g) in c.history.iter().enumerate() {
            if champion.unwrap_or(&c.roster[0]) != &g.incumbent
                || g.revision_calls > task.researcher_limit()
                || g.participants.first() != Some(&g.incumbent)
                || g.participants.len() > c.roster.len() + 1 + c.mutations
                || g.participants.iter().collect::<HashSet<_>>().len() != g.participants.len()
                || g.entries.len() > g.participants.len()
                || (g.winner.is_none()
                    && (n + 1 < c.history.len()
                        || matches!(c.state, State::Completed | State::Paused)))
            {
                return Err("研究员竞赛代际记录损坏".into());
            }
            for id in &g.participants {
                task.parent(Role::Researcher, Some(id))?;
            }
            for (id, entry) in g.participants.iter().zip(&g.entries) {
                if id != &entry.researcher
                    || !entry.check_replays()
                    || entry.trials.len() > c.repeats
                    || (g.winner.is_some() && entry.trials.len() != c.repeats)
                    || entry.trials.iter().any(|t| {
                        t.candidates > c.rounds * c.width
                            || t.training_gains.as_ref().is_some_and(|g| {
                                g.len() != t.train_gain
                                    || g.windows(2).any(|p| p[0] >= p[1])
                                    || g.iter().any(|i| *i >= task.suite.cases.len())
                            })
                            || t.validation_calls > max_calls
                            || t.requests > c.max_requests
                            || t.retry_requests > t.requests + t.validation_calls
                            || t.train_gain > task.suite.cases.len()
                            || (t.error.is_none() && t.holdout.len() != c.baseline.len())
                            || t.plans.len() > t.candidates
                            || t.plans
                                .iter()
                                .flatten()
                                .any(|k| *k >= task.suite.cases.len())
                    })
                    || entry.summary != entry.score(c)
                {
                    return Err("研究员复测成绩或请求记录不一致".into());
                }
            }
            if let Some(w) = &g.winner {
                let expected: Vec<_> = std::iter::once(&g.incumbent)
                    .chain(c.roster.iter().filter(|id| *id != &g.incumbent))
                    .chain(
                        task.versions
                            .iter()
                            .filter(|v| {
                                v.decision == Decision::Registered
                                    && v.exploration.as_ref().is_some_and(|change| {
                                        change.run == c.id && change.round == n + 1
                                    })
                            })
                            .map(|v| &v.id),
                    )
                    .collect();
                if expected.into_iter().ne(&g.participants)
                    || g.entries.len() != g.participants.len()
                    || (g.entries.len() < 2 && task.cycle.is_none())
                    || g.entries[0].trials.iter().any(|t| t.error.is_some())
                    || *w != g.select(c)
                {
                    return Err("研究员晋级记录与对照成绩不一致".into());
                }
                champion = Some(w);
            }
        }
    }
    if champion != task.champion.as_ref() {
        return Err("当前研究员与竞赛记录不一致".into());
    }
    for v in task.versions.iter().filter(|v| v.role == Role::Researcher) {
        if let Some(change) = &v.exploration {
            let c = task
                .competitions
                .iter()
                .find(|c| c.id == change.run)
                .ok_or("研究员缺少来源竞赛")?;
            let g = c
                .history
                .get(change.round.wrapping_sub(1))
                .ok_or("研究员缺少来源代")?;
            if v.parent.as_ref() != Some(&g.incumbent) || v.proposed_by != v.parent {
                return Err("研究员自改来源不一致".into());
            }
        }
    }
    Ok(())
}

fn last(task: &Task) -> &Competition {
    task.competitions.last().expect("competition started")
}
fn active(task: &mut Task) -> &mut Competition {
    task.competitions.last_mut().expect("competition started")
}
fn generation(task: &mut Task) -> &mut Generation {
    active(task).history.last_mut().expect("generation started")
}

async fn revise(
    controller: &Controller<'_>,
    task: &mut Task,
    added: &mut Vec<String>,
) -> Result<(), String> {
    let c = last(task);
    let id = c.id.clone();
    let n = c.history.len();
    let parent = c.history[n - 1].incumbent.clone();
    let limit = c.mutations.min(task.remaining());
    if limit == 0 {
        return Ok(());
    }
    let r = task.version(&parent)?;
    let source = controller.store.read(r)?;
    // Only training outcomes and aggregate costs inform self-revision. The
    // judge's dataset, responses and per-case decisions stay out of context.
    let previous: Vec<_> = task
        .competitions
        .iter()
        .rev()
        .flat_map(|c| c.history.iter().rev())
        .filter(|g| g.winner.is_some())
        .take(3)
        .map(|g| {
            json!({"winner":g.winner,"entries":g.entries.iter().map(|e|json!({
            "researcher":e.researcher,"minTrainGain":e.summary.min_train_gain,
            "routes":e.summary.routes,"requests":e.summary.requests,
            "strategy":e.trials.first().map(|t| &t.note),
            "skipped":e.trials.first().map(|t| &t.skipped),
            "observations":e.trials.first().map(|t| t.attempts.iter().take(2).map(|a|&a.feedback).collect::<Vec<_>>())
        })).collect::<Vec<_>>()})
        })
        .collect();
    let generation_index = if controller.live.is_some() {
        task.competitions.len()
    } else {
        n
    };
    let mut context = json!({"mode":"evolveResearcher","goal":task.goal,"generation":generation_index,
        "target":parent, "source":source,"agents":explore::notes(task,r)?,
        "previous":previous,"limit":limit,"rounds":c.rounds,"width":c.width,"maxRequests":c.max_requests});
    // The revision edits its own source. Give it the same worker and public
    // training evidence the upcoming search will use, separately from that source.
    let worker = controller.edit_base(task.version(&c.parent)?);
    if let Some(live) = controller.live {
        context["failed"] = json!(worker
            .rows
            .iter()
            .filter(|row| !row.passed)
            .map(|row| &row.name)
            .collect::<Vec<_>>());
        context["evidence"] = live.feedback(&worker.digest);
        context["feedback"] = json!({
            "workerSource":controller.store.read(worker)?,
            "workerSourceSha256":worker.digest, "workerScore":worker.score,
            "workerTarget":worker.id, "comparison":c.parent
        });
    }
    let mut session = Session {
        results: match controller.live {
            Some(live) => live.research(worker, &[])?,
            None => None,
        },
        host: controller.host,
        task,
        agents: r.agents.clone(),
        calls: 0,
        retries: 0,
        fixed_nodes: true,
    };
    let result = controller
        .research(
            Job::Researcher {
                source,
                context: Some(context),
            },
            &mut session,
        )
        .await?;
    let calls = session.calls;
    generation(task).revision_calls = calls;
    let proposals = match result {
        Outcome::Batch(items) => items,
        Outcome::Rejected(_, e) => return Err(format!("研究员自改失败：{e}")),
        _ => return Err("研究员自改没有返回提案数组".into()),
    };
    for (i, value) in proposals.into_iter().take(limit).enumerate() {
        let candidate =
            match explore::prepare(controller, task, task.version(&parent)?, &id, n, value).await {
                Ok(candidate) => candidate,
                Err(e) => {
                    generation(task).skipped.push(format!(
                        "方案 {}：{}",
                        i + 1,
                        e.chars().take(240).collect::<String>()
                    ));
                    continue;
                }
            };
        task.memories.extend(candidate.memories);
        append(
            controller,
            task,
            Role::Researcher,
            Some(parent.clone()),
            Some((&parent, if i == 0 { calls } else { 0 })),
            candidate.proposal,
            Some(candidate.bindings),
        )
        .await?;
        let v = task.versions.last().unwrap();
        let child = v.id.clone();
        added.push(child.clone());
        if v.decision == Decision::Registered {
            generation(task).participants.push(child);
        } else {
            generation(task)
                .skipped
                .push(format!("{child} 接口或权限检查未通过"));
        }
    }
    Ok(())
}

async fn play(
    controller: &Controller<'_>,
    task: &mut Task,
    added: &mut Vec<String>,
) -> Result<State, String> {
    loop {
        let c = last(task);
        if c.history.len() >= c.generations {
            return Ok(State::Completed);
        }
        if controller.store.take_pause(&c.id)? {
            return Ok(State::Paused);
        }
        let parent = task.champion.clone().unwrap_or_else(|| c.roster[0].clone());
        let mut participants = vec![parent.clone()];
        participants.extend(c.roster.iter().filter(|r| **r != parent).cloned());
        let initial_count = participants.len();
        active(task).history.push(Generation {
            incumbent: parent,
            participants,
            revision_calls: 0,
            skipped: vec![],
            entries: vec![],
            winner: None,
        });
        revise(controller, task, added).await?;
        let participants = generation(task).participants.clone();
        if participants.len() < 2
            || (last(task).roster.len() == 1 && participants.len() == initial_count)
        {
            if controller.live.is_none() {
                return Ok(State::Exhausted);
            }
            // A failed revision does not invalidate the incumbent's worker
            // experiments. Retain the incumbent, with no head-to-head result.
            generation(task)
                .skipped
                .push("未注册挑战者，仅评测在任研究员的工作候选".into());
        }
        controller.store.save(task)?;
        for researcher in participants {
            generation(task).entries.push(Entry {
                researcher: researcher.clone(),
                trials: vec![],
                summary: Score::default(),
            });
            let index = generation(task).entries.len() - 1;
            let repeats = last(task).repeats;
            for i in 0..repeats {
                let c = last(task);
                let frozen = controller
                    .live
                    .and_then(|_| c.history.last().unwrap().entries[index].trials.first());
                let trial = contest(controller, task, last(task), &researcher, frozen).await?;
                generation(task).entries[index].trials.push(trial);
                let c = last(task);
                let summary = c.history.last().unwrap().entries[index].score(c);
                generation(task).entries[index].summary = summary;
                if controller.live.is_some() || i + 1 == repeats {
                    controller.store.save(task)?;
                }
            }
        }
        let c = last(task);
        let g = c.history.last().unwrap();
        if g.entries[0].trials.iter().any(|t| t.error.is_some()) {
            return Err("在任研究员复测失败，本代不晋级，请检查模型、预算和评测记录".into());
        }
        let winner = g.select(c);
        generation(task).winner = Some(winner.clone());
        task.champion = Some(winner);
        controller.store.save(task)?;
    }
}

pub async fn run(
    controller: &Controller<'_>,
    task: &mut Task,
    action: Action,
    added: &mut Vec<String>,
) -> Result<(), String> {
    match action {
        Action::Compete {
            mut researchers,
            parent,
            holdout,
            generations,
            mutations,
            repeats,
            rounds,
            width,
            max_requests,
        } => {
            if let Some(champion) = &task.champion {
                researchers.retain(|id| id != champion);
                researchers.insert(0, champion.clone());
            }
            let suite = match (&task.holdout, holdout) {
                (Some(old), Some(new)) if old.digest() != new.digest() => {
                    return Err("留出集已经固定，更换时请新建任务".into())
                }
                (Some(old), _) => old.clone(),
                (_, Some(new)) => new,
                _ => return Err("首次研究员竞赛需提供独立留出集".into()),
            };
            check_holdout(task, &suite)?;
            let mut c = Competition {
                id: format!("c{}", task.competitions.len()),
                parent: parent.unwrap_or_else(|| "w0".into()),
                research_base: task.cycle.as_ref().and_then(|p| p.research_base.clone()),
                roster: researchers,
                generations: generations.unwrap_or(2),
                mutations: mutations.unwrap_or(1),
                repeats: repeats.unwrap_or(2),
                rounds: rounds.unwrap_or(2),
                width: width.unwrap_or(2),
                max_requests: max_requests.unwrap_or(32),
                holdout_digest: suite.digest(),
                baseline: vec![],
                baseline_calls: 0,
                history: vec![],
                state: State::Running,
                checkpoint: task.versions.len(),
                error: None,
            };
            c.check(task)?;
            if task.remaining() == 0 && c.roster.len() < 2 {
                return Err("没有剩余版本预算供研究员自改".into());
            }
            let base = task.version(&c.parent)?;
            if base
                .rows
                .iter()
                .zip(&task.suite.cases)
                .any(|(row, case)| case.required && !row.passed)
            {
                return Err("工作起点未通过全部必过用例，请选择其他工作版本".into());
            }
            if base.score == Some(task.suite.cases.len()) {
                return Err("工作起点已通过全部训练用例，请选择仍有改进空间的工作版本".into());
            }
            for id in &c.roster {
                controller.store.read(task.version(id)?)?;
            }
            let (baseline, calls, _) = evaluate(controller, task, base, &suite).await?;
            c.baseline = baseline?;
            c.baseline_calls = calls;
            if c.baseline
                .iter()
                .zip(&suite.cases)
                .any(|(p, case)| case.required && !p)
            {
                return Err("起点未通过留出集的必过用例".into());
            }
            task.holdout = Some(suite);
            task.competitions.push(c);
        }
        Action::Resume { run } => {
            let c = task.competitions.last_mut().ok_or("没有可续跑的竞赛")?;
            if c.id != run || c.state != State::Paused || c.checkpoint != task.versions.len() {
                return Err("只能续跑最近已暂停且没有新增提交的竞赛".into());
            }
            c.state = State::Running;
        }
        _ => unreachable!(),
    }
    controller.store.take_pause(&last(task).id)?;
    controller.store.save(task)?;
    let state = match play(controller, task, added).await {
        Ok(s) => s,
        Err(e) => {
            active(task).error = Some(e.chars().take(480).collect());
            State::Failed
        }
    };
    let len = task.versions.len();
    let c = active(task);
    c.state = state;
    c.checkpoint = len;
    controller.store.save(task)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transient_retry_requests_do_not_penalize_rank_tie_breaking() {
        let comp = Competition {
            id: "c0".into(),
            parent: "w0".into(),
            research_base: None,
            roster: vec!["r0".into(), "r1".into()],
            generations: 1,
            mutations: 0,
            repeats: 2,
            rounds: 1,
            width: 1,
            max_requests: 8,
            holdout_digest: "h".into(),
            baseline: vec![false],
            baseline_calls: 0,
            state: State::Running,
            history: vec![],
            checkpoint: 0,
            error: None,
        };
        let make_trial = |requests: usize, retry_requests: usize| Trial {
            replay_of: None,
            training_gains: None,
            skipped: vec![],
            attempts: vec![],
            finalist: None,
            finalist_run: None,
            requests,
            validation_calls: 0,
            retry_requests,
            candidates: 1,
            state: explore::State::RoundLimit,
            plans: BTreeSet::from([vec![0]]),
            train_gain: 1,
            holdout: vec![true],
            note: "ok".into(),
            error: None,
        };
        let mut incumbent = Entry {
            researcher: "r0".into(),
            trials: vec![make_trial(3, 0), make_trial(3, 0)],
            summary: Score::default(),
        };
        incumbent.summary = incumbent.score(&comp);
        // Challenger made fewer real requests (2 + 2 = 4 vs 6), even though 4
        // transient 429/5xx retries pushed its total billed requests to 8.
        let mut challenger = Entry {
            researcher: "r1".into(),
            trials: vec![make_trial(5, 3), make_trial(3, 1)],
            summary: Score::default(),
        };
        challenger.summary = challenger.score(&comp);
        assert_eq!(challenger.summary.requests, 8);
        assert_eq!(challenger.summary.retry_requests, 4);
        assert!(challenger.rank() > incumbent.rank());

        let gen = Generation {
            incumbent: "r0".into(),
            revision_calls: 0,
            skipped: vec![],
            participants: vec!["r0".into(), "r1".into()],
            entries: vec![incumbent, challenger],
            winner: None,
        };
        assert_eq!(gen.select(&comp), "r1");

        // Legacy manifests without `retryRequests` remain compatible and omit zero fields.
        let legacy: Score = serde_json::from_str(
            r#"{"eligible":true,"verifiedGain":1,"minTrainGain":1,"routes":1,"requests":4}"#,
        )
        .unwrap();
        assert_eq!(legacy.retry_requests, 0);
        assert!(!serde_json::to_string(&legacy)
            .unwrap()
            .contains("retryRequests"));
    }
}
