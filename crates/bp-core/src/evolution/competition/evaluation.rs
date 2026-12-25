use super::*;
use crate::evolution::memory::Memory;
use crate::evolution::model::Proposal;
use crate::evolution::trial;

const MAX_PREVIOUS_COMPETITIONS: usize = 6;
const MAX_PREVIOUS_BYTES: usize = 24 * 1024;
const MAX_PREVIOUS_FEEDBACK_CHARS: usize = 2048;

fn bounded_feedback(text: &str) -> String {
    if text.chars().count() <= MAX_PREVIOUS_FEEDBACK_CHARS {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(MAX_PREVIOUS_FEEDBACK_CHARS).collect();
    out.push_str("…[已截断]");
    out
}

// Both researchers receive the same public training observations. The winner's
// source and memory come from the parent version, never from an unverified run.
fn previous_training(task: &Task) -> Option<serde_json::Value> {
    let mut history = Vec::new();
    let mut bytes = 2usize; // "[]"
    for (id, e) in task
        .competitions
        .iter()
        .rev()
        .filter(|c| c.state == State::Completed)
        .take(MAX_PREVIOUS_COMPETITIONS)
        .filter_map(|c| Some((&c.id, c.history.last()?)))
        .flat_map(|(id, g)| g.entries.iter().map(move |e| (id, e)))
    {
        let Some(first) = e.trials.first() else {
            continue;
        };
        let first_feedback: std::collections::HashMap<Option<usize>, &str> = first
            .attempts
            .iter()
            .map(|a| (a.run, a.feedback.as_str()))
            .collect();
        let training = e
            .trials
            .iter()
            .map(|trial| {
                let is_replay = trial.replay_of.is_some();
                let attempts = trial
                    .attempts
                    .iter()
                    .map(|a| {
                        let same_as_original = is_replay
                            && a.score.is_some()
                            && first_feedback.get(&trial.replay_of) == Some(&a.feedback.as_str());
                        let mut row = json!({
                            "sourceSha256": a.source_digest,
                            "run": a.run,
                            "score": a.score,
                        });
                        if !same_as_original {
                            row["feedback"] = json!(bounded_feedback(&a.feedback));
                        }
                        row
                    })
                    .collect::<Vec<_>>();
                let mut item = json!({
                    "replay": is_replay,
                    "scores": trial.attempts.iter().map(|a| a.score).collect::<Vec<_>>(),
                    "attempts": attempts,
                });
                if !is_replay && trial.attempts.len() > 1 {
                    if let Some(last) = trial.attempts.last() {
                        item["observation"] = json!(bounded_feedback(&last.feedback));
                    }
                }
                item
            })
            .collect::<Vec<_>>();
        let entry = json!({
            "competition": id,
            "strategy": first.note,
            "skipped": first.skipped,
            "training": training,
        });
        let entry_bytes = serde_json::to_vec(&entry).map_or(usize::MAX, |v| v.len()) + 1;
        if !history.is_empty() && bytes.saturating_add(entry_bytes) > MAX_PREVIOUS_BYTES {
            break;
        }
        bytes = bytes.saturating_add(entry_bytes);
        history.push(entry);
    }
    (!history.is_empty()).then(|| json!(history))
}

// Strip global ancestry, previous search results and unrelated memories. Both
// starting graphs retain exactly the source, profile signatures and notes
// pinned by the user. No contestant can infer another's position from IDs.
fn root(task: &Task, v: &Version, memories: &mut Vec<Memory>) -> Result<Version, String> {
    let mut copy = v.clone();
    copy.id = if v.role == Role::Worker { "w0" } else { "r0" }.into();
    copy.parent = None;
    copy.proposed_by = None;
    copy.compared_to = None;
    copy.exploration = None;
    copy.researcher_calls = 0;
    copy.agent_calls = 0;
    copy.note = String::new();
    if v.role == Role::Worker {
        copy.decision = Decision::Baseline;
    }
    for a in copy.agents.values_mut() {
        if let Some(id) = &a.memory {
            let mut m = task.memory(id)?.clone();
            m.id = format!("m{}", memories.len());
            m.parent = None;
            m.from_version = copy.id.clone();
            m.for_version = None;
            a.memory = Some(m.id.clone());
            memories.push(m);
        }
    }
    Ok(copy)
}

pub(super) async fn evaluate(
    controller: &Controller<'_>,
    task: &Task,
    worker: &Version,
    suite: &Suite,
) -> Result<(Result<Vec<bool>, String>, usize, usize), String> {
    if let Some(live) = controller.live {
        return Ok((live.validation(&worker.digest, suite), 0, 0));
    }
    let mut session = Session {
        results: None,
        host: controller.host,
        task,
        agents: worker.agents.clone(),
        calls: 0,
        retries: 0,
        fixed_nodes: true,
    };
    let outcome = trial(
        Job::Worker {
            source: controller.store.read(worker)?,
            suite: suite.clone(),
            interface: Some(task.interface.clone()),
        },
        &mut session,
    )
    .await?;
    let result = match outcome {
        Outcome::Evaluated(_, rows) => Ok(rows.iter().map(|row| row.passed).collect()),
        // Avoid forwarding held-out case names or error details to a researcher.
        Outcome::Rejected(kind, _) => Err(format!(
            "留出集执行失败（{kind:?}），请核对接口、模型和单次请求上限"
        )),
        _ => Err("留出集未返回成绩".into()),
    };
    Ok((result, session.calls, session.retries))
}

pub(super) async fn contest(
    controller: &Controller<'_>,
    task: &Task,
    c: &Competition,
    researcher: &str,
    frozen: Option<&Trial>,
) -> Result<Trial, String> {
    let store = Store::detached();
    let mut memories = vec![];
    let base = root(task, task.version(&c.parent)?, &mut memories)?;
    let r = root(task, task.version(researcher)?, &mut memories)?;
    for v in [&base, &r] {
        store.archive(&controller.store.read(v)?)?;
    }
    if let Some(v) = &controller.research {
        store.archive(&controller.store.read(v)?)?;
    }
    let mut sandbox = Task {
        cycle: None,
        id: "contest".into(),
        schema: task.schema,
        goal: task.goal.clone(),
        // One researcher registration and exactly the allowed worker slots.
        budget: 1 + c.rounds * c.width,
        timeout_ms: task.timeout_ms,
        agent_policy: task.agent_policy.clone(),
        full_researcher: task.full_researcher,
        interface: task.interface.clone(),
        suite: task.suite.clone(),
        suite_digest: task.suite_digest.clone(),
        versions: vec![base, r],
        best: "w0".into(),
        initial_memories: memories.len(),
        memories,
        explorations: vec![],
        champion: None,
        holdout: None,
        competitions: vec![],
    };
    let local = Controller {
        researcher: controller.researcher,
        live: controller.live,
        research: controller.research.clone(),
        store: &store,
        host: controller.host,
        previous: controller.live.and_then(|_| previous_training(task)),
    };
    let mut added = vec![];
    let mut replay_of = None;
    let (state, requests, retry_requests, error, skipped) = if let Some(first) = frozen {
        // Never ask a stochastic researcher to regenerate the same edit. A flat
        // measured trial may still be repeated, but cannot become a winner
        // based on a lucky replay. Unmeasured attempts have nothing to verify.
        if let Some(attempt) = first.verification_target() {
            let mut archived = sandbox.versions[0].clone();
            archived.digest = attempt.source_digest.clone();
            let source = controller.store.read(&archived)?;
            replay_of = attempt.run;
            eprintln!(
                "[cycle] verify {researcher} run-{:04} {}",
                replay_of.unwrap(),
                &archived.digest[..12]
            );
            append(
                &local,
                &mut sandbox,
                Role::Worker,
                Some("w0".into()),
                None,
                Proposal {
                    source,
                    note: first.note.clone(),
                },
                None,
            )
            .await?;
            added.push(sandbox.versions.last().unwrap().id.clone());
            (explore::State::RoundLimit, 0, 0, None, vec![])
        } else {
            (
                explore::State::Exhausted,
                0,
                0,
                None,
                vec!["没有可独立复测的实测候选".into()],
            )
        }
    } else {
        explore::run(
            &local,
            &mut sandbox,
            Action::Explore {
                researcher: "r0".into(),
                parent: None,
                rounds: Some(c.rounds),
                patience: Some(c.rounds),
                width: Some(c.width),
                max_requests: Some(c.max_requests),
            },
            &mut added,
        )
        .await?;
        let search = &sandbox.explorations[0];
        if controller.live.is_some() {
            for v in sandbox
                .versions
                .iter()
                .skip(2)
                .filter(|v| v.score.is_some())
            {
                controller.store.archive(&store.read(v)?)?;
            }
        }
        (
            search.state,
            search.requests,
            search.retry_requests,
            search.error.clone(),
            search
                .history
                .iter()
                .flat_map(|round| round.skipped.iter().cloned())
                .collect(),
        )
    };
    let start = &sandbox.versions[0];
    let best = sandbox.version(&sandbox.best)?;
    let train_gain = best.score.unwrap() - start.score.unwrap();
    // Distinct, non-regressing pass sets, never a count of source edits,
    // comments, reformattings, or model-authored claims of novelty.
    let plans = sandbox
        .versions
        .iter()
        .skip(2)
        .filter(|v| {
            v.score > start.score
                && start
                    .rows
                    .iter()
                    .zip(&v.rows)
                    .all(|(a, b)| !a.passed || b.passed)
        })
        .map(|v| {
            start
                .rows
                .iter()
                .zip(&v.rows)
                .enumerate()
                .filter_map(|(i, (a, b))| (!a.passed && b.passed).then_some(i))
                .collect()
        })
        .collect();
    let mut record = Trial {
        replay_of,
        training_gains: controller.live.map(|_| {
            start
                .rows
                .iter()
                .zip(&best.rows)
                .enumerate()
                .filter_map(|(i, (a, b))| (!a.passed && b.passed).then_some(i))
                .collect()
        }),
        skipped,
        attempts: controller
            .live
            .map(|h| {
                sandbox
                    .versions
                    .iter()
                    .skip(2)
                    .map(|v| h.attempt(v))
                    .collect()
            })
            .unwrap_or_default(),
        finalist: None,
        finalist_run: None,
        state,
        requests,
        validation_calls: 0,
        retry_requests,
        candidates: added.len(),
        plans,
        train_gain,
        holdout: c.baseline.clone(),
        note: if controller.live.is_some() && train_gain == 0 {
            // Match verification_target even when a later proposal, rather
            // than the first, supplied the retained measurement.
            sandbox
                .versions
                .iter()
                .skip(2)
                .filter(|v| v.score.is_some())
                .max_by_key(|v| v.score)
                .or_else(|| sandbox.versions.get(2))
                .map(|v| v.note.clone())
                .unwrap_or_default()
        } else {
            best.note.clone()
        },
        error,
    };
    if train_gain > 0 && record.error.is_none() {
        // No holdout queries while searching. Only the elected training
        // finalist gets one independent evaluation, with the same per-job cap.
        let (result, calls, val_retries) =
            evaluate(&local, &sandbox, best, task.holdout.as_ref().unwrap()).await?;
        record.validation_calls = calls;
        record.retry_requests += val_retries;
        match result {
            Ok(rows) => {
                record.holdout = rows;
                if let Some(live) = controller.live {
                    record.finalist = Some(best.digest.clone());
                    record.finalist_run = Some(live.run_number(&best.digest)?);
                }
            }
            Err(e) => {
                record.error = Some(e);
                record.holdout.clear();
            }
        }
    }
    Ok(record)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::evolution::cycle::Attempt;
    use crate::evolution::model::Interface;

    fn sample_competition(id: &str, run: usize, fb: &str, replay_fb: &str) -> Competition {
        let first = Trial {
            replay_of: None,
            training_gains: Some(vec![]),
            skipped: vec![],
            attempts: vec![Attempt {
                source_digest: format!("src-{id}"),
                run: Some(run),
                score: Some(11),
                feedback: fb.into(),
                evidence_sha256: None,
            }],
            finalist: None,
            finalist_run: None,
            requests: 1,
            validation_calls: 0,
            retry_requests: 0,
            candidates: 1,
            state: explore::State::RoundLimit,
            plans: BTreeSet::new(),
            train_gain: 0,
            holdout: vec![],
            note: format!("strategy-{id}"),
            error: None,
        };
        let replay = Trial {
            replay_of: Some(run),
            training_gains: Some(vec![]),
            skipped: vec![],
            attempts: vec![Attempt {
                source_digest: format!("src-{id}"),
                run: Some(run + 1),
                score: Some(11),
                feedback: replay_fb.into(),
                evidence_sha256: None,
            }],
            finalist: None,
            finalist_run: None,
            requests: 0,
            validation_calls: 0,
            retry_requests: 0,
            candidates: 1,
            state: explore::State::RoundLimit,
            plans: BTreeSet::new(),
            train_gain: 0,
            holdout: vec![],
            note: format!("strategy-{id}"),
            error: None,
        };
        Competition {
            id: id.into(),
            parent: "w0".into(),
            research_base: None,
            roster: vec!["r0".into()],
            generations: 1,
            mutations: 0,
            repeats: 2,
            rounds: 1,
            width: 1,
            max_requests: 4,
            holdout_digest: "h".into(),
            baseline: vec![],
            baseline_calls: 0,
            state: State::Completed,
            history: vec![Generation {
                incumbent: "r0".into(),
                revision_calls: 0,
                skipped: vec![],
                participants: vec!["r0".into()],
                entries: vec![Entry {
                    researcher: "r0".into(),
                    trials: vec![first, replay],
                    summary: Score::default(),
                }],
                winner: Some("r0".into()),
            }],
            checkpoint: 0,
            error: None,
        }
    }

    #[test]
    fn previous_training_is_windowed_bounded_and_deduplicates_identical_replays() {
        let huge = "x".repeat(4000);
        let mut competitions = Vec::new();
        for i in 0..10 {
            let id = format!("c{i}");
            let fb = if i == 9 {
                format!("latest-feedback-{huge}")
            } else {
                format!("older-{i}-{huge}")
            };
            let replay_fb = if i == 8 { "changed-on-replay" } else { &fb };
            competitions.push(sample_competition(&id, i * 2 + 1, &fb, replay_fb));
        }
        let task = Task {
            cycle: None,
            schema: 2,
            id: "t".into(),
            goal: "g".into(),
            budget: 10,
            timeout_ms: 1000,
            suite: Suite {
                file: None,
                cases: vec![],
            },
            suite_digest: "s".into(),
            interface: Interface::default(),
            best: "w0".into(),
            versions: vec![],
            agent_policy: None,
            full_researcher: false,
            memories: vec![],
            initial_memories: 0,
            explorations: vec![],
            champion: None,
            holdout: None,
            competitions,
        };
        let value = previous_training(&task).unwrap();
        let arr = value.as_array().unwrap();
        assert!(!arr.is_empty() && arr.len() <= MAX_PREVIOUS_COMPETITIONS);
        assert!(serde_json::to_vec(&value).unwrap().len() <= MAX_PREVIOUS_BYTES);
        // Newest competition c9 comes first; identical replay omits duplicate feedback.
        assert_eq!(arr[0]["competition"], "c9");
        assert!(arr[0]["training"][0]["attempts"][0]["feedback"]
            .as_str()
            .unwrap()
            .contains("…[已截断]"));
        assert!(arr[0]["training"][1]["attempts"][0]
            .get("feedback")
            .is_none());
        // c8 replay had different feedback, so it is preserved.
        assert_eq!(arr[1]["competition"], "c8");
        assert_eq!(
            arr[1]["training"][1]["attempts"][0]["feedback"],
            "changed-on-replay"
        );
    }
}
