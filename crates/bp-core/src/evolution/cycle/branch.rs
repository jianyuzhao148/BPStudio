//! An optional research parent for live contests. Only training data can
//! select it. The official comparison and its holdout never move with it.
use super::*;
use std::collections::BTreeSet;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResearchBase {
    pub(super) source_sha256: String,
    measurements: Vec<Measurement>,
    training: Vec<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Measurement {
    run: usize,
    evidence_sha256: String,
}

impl ResearchBase {
    pub(super) fn run(&self) -> Result<usize, String> {
        self.measurements
            .first()
            .map(|m| m.run)
            .ok_or_else(|| "研究分支没有试跑记录".into())
    }

    // An experiment may trade one case for another. Never make all
    // contestants start from less stable coverage than the official parent.
    fn rank(&self, best: &Version, suite: &Suite) -> Option<(usize, usize)> {
        if self.source_sha256 == best.digest
            || self.training.len() != suite.cases.len()
            || self
                .training
                .iter()
                .zip(&suite.cases)
                .any(|(ok, c)| c.required && !ok)
        {
            return None;
        }
        let passed = self.training.iter().filter(|v| **v).count();
        let gains = self
            .training
            .iter()
            .zip(&best.rows)
            .filter(|(ok, old)| **ok && !old.passed)
            .count();
        (passed >= best.score?).then_some((passed, gains))
    }

    fn read(
        &self,
        store: &Store,
        best: &Version,
        suite: &Suite,
    ) -> Result<(String, Evidence), String> {
        let mut version = best.clone();
        version.digest = self.source_sha256.clone();
        let source = store.read(&version)?;
        let mut first = None;
        let mut seen = BTreeSet::new();
        for m in &self.measurements {
            if m.run == 0 || !seen.insert(m.run) {
                return Err("研究分支复测编号无效".into());
            }
            let dir = store.dir.join(format!("run-{:04}", m.run));
            if super::super::read_source(&dir.join("candidate.bp"))? != source {
                return Err("研究分支与试跑源码不一致".into());
            }
            let ev: Evidence =
                serde_json::from_slice(&locked(&dir.join("evidence.json"), &m.evidence_sha256)?)
                    .map_err(|e| e.to_string())?;
            if rows(suite, &ev.training)?
                .iter()
                .map(|r| r.passed)
                .ne(self.training.iter().copied())
            {
                return Err("研究分支训练证据不一致".into());
            }
            first.get_or_insert(ev);
        }
        Ok((source, first.ok_or("缺少研究分支训练证据")?))
    }

    fn verify_origin(&self, store: &Store, task: &Task) -> Result<(), String> {
        let p = task.cycle.as_ref().ok_or("缺少授权任务记录")?;
        if self.measurements.len() == 1 {
            if p.start_from
                .as_ref()
                .and_then(|s| s.research_sha256.as_ref())
                == Some(&self.source_sha256)
                && p.best_run.and_then(|n| n.checked_add(1)) == Some(self.measurements[0].run)
            {
                return Ok(());
            }
            return Err("跨任务研究起点未锁定".into());
        }
        let original = self.run()?;
        for c in task
            .competitions
            .iter()
            .filter(|c| c.state == competition::State::Completed)
        {
            for e in &c.history.last().ok_or("缺失竞赛记录")?.entries {
                if e.trials.first().and_then(|t| t.verification_target()?.run) == Some(original)
                    && repeated(store, &task.suite, c, e)?.as_ref() == Some(self)
                {
                    return Ok(());
                }
            }
        }
        Err("研究起点缺少同源独立复测".into())
    }
}

// Check only the source selected for exact replay. Other attempts cannot
// inherit its measurements, even when several contestants submit the same text.
fn repeated(
    store: &Store,
    suite: &Suite,
    c: &competition::Competition,
    e: &competition::Entry,
) -> Result<Option<ResearchBase>, String> {
    if c.state != competition::State::Completed || e.trials.len() != c.repeats || c.repeats < 2 {
        return Ok(None);
    }
    let Some(first) = e.trials[0].verification_target() else {
        return Ok(None);
    };
    let original = first.run.ok_or("实测试跑编号缺失")?;
    let mut result = ResearchBase {
        source_sha256: first.source_digest.clone(),
        measurements: vec![],
        training: vec![],
    };
    for (index, tr) in e.trials.iter().enumerate() {
        if tr.error.is_some() || (index != 0 && tr.replay_of != Some(original)) {
            return Ok(None);
        }
        let Some(a) = tr.verification_target() else {
            return Ok(None);
        };
        if a.source_digest != first.source_digest {
            return Ok(None);
        }
        let run = a.run.ok_or("实测试跑编号缺失")?;
        let dir = store.dir.join(format!("run-{run:04}"));
        let (ev, evidence_sha256) = a.evidence(&dir)?;
        let mask: Vec<_> = rows(suite, &ev.training)?
            .iter()
            .map(|r| r.passed)
            .collect();
        if a.score != Some(mask.iter().filter(|v| **v).count()) || ev.feedback != a.feedback {
            return Err("研究候选的训练记录与试跑不符".into());
        }
        if index == 0 {
            result.training = mask
        } else if result.training != mask {
            return Ok(None);
        }
        result.measurements.push(Measurement {
            run,
            evidence_sha256,
        });
    }
    Ok(Some(result))
}

impl Runner<'_> {
    // Older checkpoints could keep a net loss if the branch solved one new
    // case. Validate its archived evidence before retiring the shared pointer.
    pub(super) fn reconcile_research(&self, task: &mut Task) -> Result<(), String> {
        let Some(branch) = task.cycle.as_ref().and_then(|p| p.research_base.as_ref()) else {
            return Ok(());
        };
        let best = task.version(&task.best)?;
        if best
            .score
            .is_some_and(|n| branch.training.iter().filter(|ok| **ok).count() < n)
        {
            branch.verify_origin(self.store, task)?;
            branch.read(self.store, best, &task.suite)?;
            task.cycle.as_mut().unwrap().research_base = None;
        }
        Ok(())
    }

    pub(super) fn select_research(&self, task: &Task) -> Result<Option<ResearchBase>, String> {
        let c = task.competitions.last().ok_or("缺少研究竞赛")?;
        let best = task.version(&task.best)?;
        let mut selected = task.cycle.as_ref().and_then(|p| p.research_base.clone());
        let mut rank = selected.as_ref().and_then(|b| b.rank(best, &task.suite));
        for entry in &c.history.last().ok_or("研究竞赛未结算")?.entries {
            let Some(candidate) = repeated(self.store, &task.suite, c, entry)? else {
                continue;
            };
            let Some(score) = candidate.rank(best, &task.suite) else {
                continue;
            };
            if Some(score) > rank {
                let (source, _) = candidate.read(self.store, best, &task.suite)?;
                self.validate_edit(&source)?;
                rank = Some(score);
                selected = Some(candidate);
            }
        }
        Ok(selected)
    }

    pub(super) fn research_version(&self, task: &Task) -> Result<Option<Version>, String> {
        let Some(branch) = task.cycle.as_ref().and_then(|p| p.research_base.as_ref()) else {
            return Ok(None);
        };
        let best = task.version(&task.best)?;
        if !self.grant.retain_research
            || branch.rank(best, &task.suite).is_none()
            || branch.measurements.iter().any(|p| p.run > self.used())
        {
            return Err("研究分支与授权或正式对照不符".into());
        }
        branch.verify_origin(self.store, task)?;
        let (source, ev) = branch.read(self.store, best, &task.suite)?;
        self.validate_edit(&source)?;
        let mut v = best.clone();
        v.id = "research".into();
        v.digest = branch.source_sha256.clone();
        v.rows = rows(&task.suite, &ev.training)?;
        v.score = Some(v.rows.iter().filter(|r| r.passed).count());
        self.evidence.lock().unwrap().insert(v.digest.clone(), ev);
        Ok(Some(v))
    }

    pub(super) fn import_research(&self) -> Result<Option<String>, String> {
        let Some(origin) = &self.grant.start_from else {
            return Ok(None);
        };
        let Some(pin) = &origin.research_sha256 else {
            return Ok(None);
        };
        if !self.grant.retain_research
            || pin == &origin.worker_sha256
            || self.grant.max_runs <= self.grant.baseline_runs()
        {
            return Err("研究起点需开启 retainResearch，独立源码及一次额外实跑预算".into());
        }
        let (store, task) = self.checked_origin(origin)?;
        let best = task.version(&task.best)?;
        let mut found = task
            .cycle
            .as_ref()
            .and_then(|p| p.research_base.clone())
            .filter(|b| &b.source_sha256 == pin);
        if found.is_none() {
            // Migration from a completed contest predating research branches.
            'find: for c in task
                .competitions
                .iter()
                .rev()
                .filter(|c| c.state == competition::State::Completed)
            {
                for e in &c.history.last().ok_or("缺少来源竞赛")?.entries {
                    if e.trials
                        .first()
                        .and_then(|t| t.verification_target())
                        .is_some_and(|a| &a.source_digest == pin)
                    {
                        if let Some(branch) = repeated(&store, &task.suite, c, e)? {
                            found = Some(branch);
                            break 'find;
                        }
                    }
                }
            }
        }
        let branch = found
            .filter(|b| b.rank(best, &task.suite).is_some())
            .ok_or("来源未找到可复现的研究版本")?;
        branch.verify_origin(&store, &task)?;
        let (source, _) = branch.read(&store, best, &task.suite)?;
        self.validate_edit(&source)?;
        Ok(Some(source))
    }

    pub(super) async fn remeasure(&self, task: &mut Task, source: &str) -> Result<(), String> {
        let best = task.version(&task.best)?;
        if best.score == Some(task.suite.cases.len()) {
            return Ok(());
        }
        let Outcome::Evaluated(_, measured) = self.worker(source, &task.suite).await? else {
            eprintln!("[cycle] research baseline failed; retaining official comparison");
            return Ok(());
        };
        let hash = self.store.archive(source)?;
        let run = self.run_number(&hash)?;
        let evidence_sha256 = digest(&fs::read(self.path(run).join("evidence.json")).map_err(io)?);
        let branch = ResearchBase {
            source_sha256: hash,
            measurements: vec![Measurement {
                run,
                evidence_sha256,
            }],
            training: measured.into_iter().map(|r| r.passed).collect(),
        };
        if branch.rank(best, &task.suite).is_some() {
            task.cycle.as_mut().unwrap().research_base = Some(branch);
        }
        Ok(())
    }
}
