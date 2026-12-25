//! Bounded search over worker source, system prompts and per-instance notes.
//! Only the controller can create lineage, admit changes or promote a worker.
use super::agents::{self, Setup};
use super::memory::{self, Memory};
use super::model::{validate_payload, Action, Decision, Proposal, Role, Task, MAX_BATCH};
use super::store::digest;
use super::{append, researcher_context, trial, Bindings, Controller, Job, Outcome, Session};
use crate::engine::CoreRegistry;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Change {
    pub run: String,
    pub round: usize,
    pub source: bool,
    pub prompts: Vec<String>,
    pub memories: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    Running,
    Paused,
    Interrupted,
    Perfect,
    Budget,
    RequestLimit,
    Stalled,
    RoundLimit,
    Exhausted,
    Failed,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Round {
    pub parent: String,
    pub best_before: String,
    pub best_after: String,
    pub researcher_calls: usize,
    #[serde(default, skip_serializing_if = "super::model::is_zero")]
    pub researcher_retries: usize,
    pub added: Vec<String>,
    pub skipped: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Search {
    pub id: String,
    pub researcher: String,
    pub rounds: usize,
    pub width: usize,
    pub patience: usize,
    pub max_requests: usize,
    pub requests: usize,
    #[serde(default, skip_serializing_if = "super::model::is_zero")]
    pub retry_requests: usize,
    pub next_parent: String,
    pub state: State,
    pub history: Vec<Round>,
    pub error: Option<String>,
    pub checkpoint: usize,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Candidate {
    note: String,
    source: Option<String>,
    #[serde(default)]
    prompts: BTreeMap<String, String>,
    #[serde(default)]
    memories: BTreeMap<String, String>,
}

pub fn validate(task: &Task) -> Result<(), String> {
    let mut recorded = HashSet::new();
    for (index, s) in task.explorations.iter().enumerate() {
        if s.id != format!("x{index}")
            || !(1..=32).contains(&s.rounds)
            || !(1..=MAX_BATCH).contains(&s.width)
            || !(1..=32).contains(&s.patience)
            || !(1..=4096).contains(&s.max_requests)
            || s.history.len() > s.rounds
            || s.requests > s.max_requests
        {
            return Err(
                "探索需为 1–32 轮，每轮 1–4 份方案，停滞阈值 1–32 轮，请求总上限 1–4096 次".into(),
            );
        }
        task.parent(Role::Researcher, Some(&s.researcher))?;
        task.parent(Role::Worker, Some(&s.next_parent))?;
        if s.state == State::Running && index + 1 != task.explorations.len() {
            return Err("只有最近的探索可以运行".into());
        }
        let mut requests = 0usize;
        let mut retry_requests = 0usize;
        for (i, r) in s.history.iter().enumerate() {
            task.parent(Role::Worker, Some(&r.parent))?;
            task.parent(Role::Worker, Some(&r.best_before))?;
            if r.added.len() > s.width
                || r.researcher_calls > s.max_requests
                || r.researcher_calls > task.researcher_limit()
                || r.researcher_retries > r.researcher_calls
            {
                return Err("轮次预算损坏".into());
            }
            requests += r.researcher_calls;
            retry_requests += r.researcher_retries;
            let mut best = &r.best_before;
            for (n, id) in r.added.iter().enumerate() {
                let v = task.version(id)?;
                if !recorded.insert(id)
                    || v.role != Role::Worker
                    || v.researcher_calls != if n == 0 { r.researcher_calls } else { 0 }
                    || v.compared_to.as_ref() != Some(best)
                    || v.proposed_by.as_ref() != Some(&s.researcher)
                    || v.parent.as_ref() != Some(&r.parent)
                    || !v
                        .exploration
                        .as_ref()
                        .is_some_and(|c| c.run == s.id && c.round == i + 1)
                {
                    return Err("探索版本来源不一致".into());
                }
                if v.decision == Decision::Promoted {
                    best = &v.id;
                }
                requests += v.agent_calls;
                retry_requests += v.agent_retries;
            }
            if best != &r.best_after {
                return Err("探索轮次最佳版本不一致".into());
            }
        }
        if requests != s.requests
            || retry_requests != s.retry_requests
            || s.retry_requests > s.requests
        {
            return Err("探索请求记录不一致".into());
        }
    }
    if task
        .versions
        .iter()
        .any(|v| v.role == Role::Worker && v.exploration.is_some() && !recorded.contains(&v.id))
    {
        return Err("探索候选缺少对应轮次".into());
    }
    Ok(())
}

pub fn available_requests(task: &Task) -> usize {
    task.explorations
        .last()
        .filter(|s| s.state == State::Running)
        .map_or(usize::MAX, |s| s.max_requests.saturating_sub(s.requests))
}

// Patches target stable node paths and
// round-trip through the native script compiler, never text offsets.
pub fn rewrite(
    source: &str,
    prompts: &BTreeMap<String, String>,
    reg: &CoreRegistry,
    setup: Option<&Setup>,
    seed: Option<(
        &crate::types::BlueprintDoc,
        &mut crate::ai_http::trial_images::TrialImages,
    )>,
) -> Result<String, String> {
    if prompts.is_empty() {
        return Ok(source.to_owned());
    }
    let setup = setup.ok_or("纯计算任务不能修改 Agent")?;
    let doc = crate::script::compile_blueprint_script(source, &reg.specs, false)?;
    let mut check = doc.clone();
    let (base, pins) = seed.unzip();
    agents::prepare_with_seed(&mut check, Some(setup), base, pins)?;
    let catalog = agents::catalog(&check, setup)?;
    apply_prompts(doc, prompts, reg, &catalog)
}

pub(super) fn apply_prompts(
    mut doc: crate::types::BlueprintDoc,
    prompts: &BTreeMap<String, String>,
    reg: &CoreRegistry,
    catalog: &memory::Catalog,
) -> Result<String, String> {
    for (path, text) in prompts {
        if !catalog.contains_key(path) {
            return Err(format!("没有 Agent 节点 {path}"));
        }
        let segments: Vec<_> = path
            .split('/')
            .map(|s| s.replace("~1", "/").replace("~0", "~"))
            .collect();
        let id = segments.last().ok_or("无效节点路径")?;
        let nodes = if segments.len() == 1 {
            &mut doc.nodes
        } else {
            let sg = &segments[segments.len() - 2];
            let suffix = format!("/{}/{}", memory::key(&[], sg), memory::key(&[], id));
            if catalog
                .keys()
                .any(|other| other.ends_with(&suffix) && prompts.get(other) != Some(text))
            {
                return Err("共享子图的系统提示词需对所有调用位置指定相同的修改".into());
            }
            &mut doc
                .subgraphs
                .iter_mut()
                .find(|s| s.id == *sg)
                .ok_or("子图不存在")?
                .nodes
        };
        let node = nodes
            .iter_mut()
            .find(|n| n.id == *id && n.type_id == "ai.agent")
            .ok_or("提示词目标不是 Agent")?;
        node.config.insert("systemPrompt".into(), json!(text));
    }
    Ok(crate::script::decompile_blueprint_to_script(
        &doc, &reg.specs, true,
    ))
}

fn last(task: &Task) -> &Search {
    task.explorations.last().expect("search initialized")
}
fn active(task: &mut Task) -> &mut Search {
    task.explorations.last_mut().expect("search initialized")
}

pub(super) fn notes(task: &Task, parent: &super::Version) -> Result<Value, String> {
    let mut nodes = BTreeMap::new();
    for (id, agent) in &parent.agents {
        let text = agent
            .memory
            .as_deref()
            .map(|mid| task.memory(mid))
            .transpose()?
            .map(|m| &m.text);
        nodes.insert(
            id,
            json!({"name":agent.name,"memoryId":agent.memory,"memory":text}),
        );
    }
    Ok(json!(nodes))
}

fn context(controller: &Controller<'_>, task: &Task) -> Result<Value, String> {
    let search = last(task);
    let parent = task.version(&search.next_parent)?;
    let mut ctx = researcher_context(controller, task, &parent.id)?;
    let parent = controller.edit_base(parent);
    let previous = search.history.iter().rev().take(3).collect::<Vec<_>>();
    // Report per-branch gains/losses without sending assertion errors, actual
    // values, expected values or siblings' private note contents to the planner.
    let mut feedback = BTreeMap::new();
    for round in &previous {
        let base = controller.edit_base(task.version(&round.parent)?);
        for id in &round.added {
            let v = task.version(id)?;
            let mut gained = Vec::new();
            let mut lost = Vec::new();
            for (old, new) in base.rows.iter().zip(&v.rows) {
                if !old.passed && new.passed {
                    gained.push(&new.name);
                } else if old.passed && !new.passed {
                    lost.push(&new.name);
                }
            }
            feedback.insert(
                id,
                json!({"change":v.exploration, "gained":gained, "lost":lost,
                  "error":super::cycle::results::worker_error(&json!(v.error)),
                  "evidence":controller.live.map(|h|h.feedback(&v.digest))}),
            );
        }
    }
    ctx["mode"] = json!("explore");
    ctx["round"] = json!(search.history.len() + 1);
    ctx["best"] = json!(task.best);
    ctx["limit"] = json!(search.width.min(task.remaining()));
    ctx["requestsLeft"] = json!(available_requests(task));
    ctx["agents"] = notes(task, parent)?;
    ctx["history"] = json!(previous);
    ctx["feedback"] = json!(feedback);
    ctx["score"] = json!(parent.score);
    ctx["caseCount"] = json!(task.suite.cases.len());
    Ok(ctx)
}

pub(super) struct Prepared {
    pub proposal: Proposal,
    pub bindings: Bindings,
    pub memories: Vec<Memory>,
}

pub(super) async fn prepare(
    controller: &Controller<'_>,
    task: &Task,
    parent: &super::Version,
    run: &str,
    round: usize,
    value: Value,
) -> Result<Prepared, String> {
    let candidate: Candidate = serde_json::from_value(value)
        .map_err(|_| "方案字段无效，仅接受 note、source、prompts、memories")?;
    let original = controller.store.read(parent)?;
    let source = candidate
        .source
        .unwrap_or_else(|| original.clone())
        .trim_start_matches('\u{feff}')
        .to_owned();
    validate_payload(&source, &candidate.note)?;
    if candidate.note.trim().is_empty() {
        return Err("提案需要说明假设".into());
    }
    if candidate.prompts.len() > 8
        || candidate.memories.len() > 8
        || candidate
            .prompts
            .values()
            .any(|v| v.trim().is_empty() || v.len() > 8192)
    {
        return Err("提示词与记忆每类最多修改 8 个节点，单项需有内容且最多 8192 字节".into());
    }
    for text in candidate.memories.values() {
        memory::check_text(text)?;
    }
    let change = Change {
        run: run.to_owned(),
        round,
        source: source != original,
        prompts: candidate.prompts.keys().cloned().collect(),
        memories: candidate.memories.keys().cloned().collect(),
    };
    let mut session = Session {
        results: None,
        host: controller.host,
        task,
        agents: parent.agents.clone(),
        calls: 0,
        retries: 0,
        fixed_nodes: false,
    };
    let source = if let (Some(live), Role::Worker) = (controller.live, parent.role) {
        if !candidate.memories.is_empty() {
            return Err("工作蓝图的独立 CLI 进程未接入长期记忆存储，不能静默丢弃记忆提案".into());
        }
        let edited = live.prepare_edit(source, &candidate.prompts)?;
        live.check_repetition(controller, task, &edited)?;
        edited
    } else {
        let job = Job::Prepare {
            source,
            prompts: candidate.prompts,
        };
        let outcome = if parent.role == Role::Researcher {
            controller.research(job, &mut session).await?
        } else {
            trial(job, &mut session).await?
        };
        match outcome {
            Outcome::Prepared(s) => s,
            Outcome::Rejected(_, e) => return Err(e),
            _ => return Err("候选预检失败".into()),
        }
    };
    validate_payload(&source, &candidate.note)?;
    let mut agents = session.agents;
    let target = format!(
        "{}{}",
        if parent.role == Role::Worker {
            "w"
        } else {
            "r"
        },
        task.versions
            .iter()
            .filter(|v| v.role == parent.role)
            .count()
    );
    let mut memories = Vec::new();
    for (node, text) in candidate.memories {
        let agent = agents
            .get_mut(&node)
            .ok_or_else(|| format!("记忆目标不存在 {node}"))?;
        if agent
            .memory
            .as_deref()
            .map(|mid| task.memory(mid))
            .transpose()?
            .is_some_and(|m| m.text == text)
        {
            continue;
        }
        let id = format!("m{}", task.memories.len() + memories.len());
        memories.push(Memory {
            id: id.clone(),
            role: parent.role,
            node,
            signature: agent.signature.clone(),
            from_version: parent.id.clone(),
            for_version: Some(target.clone()),
            parent: agent.memory.clone(),
            digest: digest(text.as_bytes()),
            text,
        });
        agent.memory = Some(id);
    }
    let signature = digest(source.as_bytes());
    let content = |id: &Option<String>| {
        id.as_ref()
            .and_then(|id| {
                memories
                    .iter()
                    .chain(task.memories.iter())
                    .find(|m| m.id == *id)
            })
            .map(|m| m.digest.as_str())
    };
    if task
        .versions
        .iter()
        .chain(controller.research.iter())
        .any(|v| {
            v.role == parent.role
                && v.digest == signature
                && v.agents.len() == agents.len()
                && agents.iter().all(|(k, a)| {
                    v.agents.get(k).is_some_and(|b| {
                        b.signature == a.signature && content(&a.memory) == content(&b.memory)
                    })
                })
        })
    {
        return Err("同一源码与记忆组合已试验".into());
    }
    Ok(Prepared {
        proposal: Proposal {
            source,
            note: candidate.note,
        },
        bindings: Bindings {
            agents,
            change: Some(change),
        },
        memories,
    })
}

fn stop(task: &Task) -> Option<State> {
    if task.version(&task.best).ok()?.score == Some(task.suite.cases.len()) {
        Some(State::Perfect)
    } else if task.remaining() == 0 {
        Some(State::Budget)
    } else if available_requests(task) == 0 {
        Some(State::RequestLimit)
    } else {
        None
    }
}

async fn round(
    controller: &Controller<'_>,
    task: &mut Task,
    added: &mut Vec<String>,
) -> Result<Option<State>, String> {
    let s = last(task);
    let parent = s.next_parent.clone();
    let researcher = task.version(&s.researcher)?;
    let id = researcher.id.clone();
    let job = Job::Researcher {
        source: controller.store.read(researcher)?,
        context: Some(context(controller, task)?),
    };
    let before = task.best.clone();
    let attempts: Vec<&super::Version> = s
        .history
        .iter()
        .flat_map(|r| &r.added)
        .filter_map(|id| task.version(id).ok())
        .collect();
    let mut session = Session {
        results: match controller.live {
            Some(live) => live.research(controller.edit_base(task.version(&parent)?), &attempts)?,
            None => None,
        },
        host: controller.host,
        task,
        agents: researcher.agents.clone(),
        calls: 0,
        retries: 0,
        fixed_nodes: true,
    };
    let outcome = controller.research(job, &mut session).await?;
    let calls = session.calls;
    let retries = session.retries;
    let s = active(task);
    s.requests += calls;
    s.retry_requests += retries;
    s.history.push(Round {
        parent: parent.clone(),
        best_before: before.clone(),
        best_after: before.clone(),
        researcher_calls: calls,
        researcher_retries: retries,
        added: vec![],
        skipped: vec![],
    });
    controller.store.save(task)?;
    let proposals = match outcome {
        Outcome::Batch(items) => items,
        Outcome::Rejected(_, err) => return Err(err),
        _ => return Err("研究员没有返回方案数组".into()),
    };
    if proposals.is_empty() {
        return Ok(Some(State::Exhausted));
    }
    let width = last(task).width;
    let mut first = true;
    for (index, value) in proposals.into_iter().enumerate() {
        match stop(task) {
            // The last allowed model call may return a complete proposal.
            // Live verification spends a separate, pre-reserved trial slot.
            Some(State::RequestLimit) if controller.live.is_some() => {}
            Some(_) => break,
            None => {}
        }
        if index >= width {
            active(task)
                .history
                .last_mut()
                .unwrap()
                .skipped
                .push("超出本轮候选上限".into());
            break;
        }
        let search = last(task);
        let candidate = match prepare(
            controller,
            task,
            controller.edit_base(task.version(&parent)?),
            &search.id,
            search.history.len(),
            value,
        )
        .await
        {
            Ok(candidate) => candidate,
            Err(err) => {
                let reason: String = err.chars().take(240).collect();
                active(task)
                    .history
                    .last_mut()
                    .unwrap()
                    .skipped
                    .push(format!("方案 {}：{reason}", index + 1));
                continue;
            }
        };
        task.memories.extend(candidate.memories);
        append(
            controller,
            task,
            Role::Worker,
            Some(parent.clone()),
            Some((&id, if first { calls } else { 0 })),
            candidate.proposal,
            Some(candidate.bindings),
        )
        .await?;
        first = false;
        added.push(task.versions.last().unwrap().id.clone());
    }
    // A tie can be a stepping stone. Explore a new non-regressing sibling
    // after a flat round. A promotion always becomes the next starting point.
    let s = last(task);
    let next = if before == task.best {
        s.history
            .last()
            .unwrap()
            .added
            .iter()
            .filter_map(|id| task.version(id).ok())
            .find(|v| v.decision == Decision::Retained)
            .map(|v| v.id.clone())
    } else {
        None
    };
    active(task).next_parent = next.unwrap_or_else(|| task.best.clone());
    if let Some(reason) = stop(task) {
        return Ok(Some(reason));
    }
    let s = last(task);
    if s.history
        .iter()
        .rev()
        .take_while(|r| r.best_after == r.best_before)
        .count()
        >= s.patience
    {
        return Ok(Some(State::Stalled));
    }
    Ok(None)
}

pub async fn run(
    controller: &Controller<'_>,
    task: &mut Task,
    action: Action,
    added: &mut Vec<String>,
) -> Result<(), String> {
    match action {
        Action::Explore {
            researcher,
            parent,
            rounds,
            width,
            patience,
            max_requests,
        } => {
            let parent = task
                .parent(Role::Worker, parent.as_deref())?
                .ok_or("缺少工作版本")?;
            task.parent(Role::Researcher, Some(&researcher))?;
            if task.remaining() == 0 {
                return Err("已用完本任务的候选版本预算".into());
            }
            let id = format!("x{}", task.explorations.len());
            task.explorations.push(Search {
                id,
                researcher,
                next_parent: parent,
                rounds: rounds.unwrap_or(5),
                width: width.unwrap_or(3),
                patience: patience.unwrap_or(3),
                max_requests: max_requests.unwrap_or(64),
                requests: 0,
                retry_requests: 0,
                history: vec![],
                state: State::Running,
                error: None,
                checkpoint: task.versions.len(),
            });
        }
        Action::Resume { run } => {
            let len = task.versions.len();
            let s = task.explorations.last_mut().ok_or("没有可续跑的探索")?;
            if s.id != run || s.state != State::Paused || s.checkpoint != len {
                return Err("只能续跑最近已暂停且没有其他提交的探索".into());
            }
            s.state = State::Running;
        }
        _ => unreachable!(),
    }
    let run = last(task).id.clone();
    controller.store.take_pause(&run)?;
    controller.store.save(task)?;
    let state = loop {
        if let Some(reason) = stop(task) {
            break reason;
        }
        if last(task).history.len() >= last(task).rounds {
            break State::RoundLimit;
        }
        if controller.store.take_pause(&run)? {
            break State::Paused;
        }
        match round(controller, task, added).await {
            Ok(Some(reason)) => break reason,
            Ok(None) => controller.store.save(task)?,
            Err(e) => {
                active(task).error = Some(e.chars().take(480).collect());
                break State::Failed;
            }
        }
    };
    let len = task.versions.len();
    let s = active(task);
    s.state = state;
    s.checkpoint = len;
    controller.store.save(task)
}
