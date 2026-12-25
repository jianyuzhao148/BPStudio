//! Host-neutral experiments. The controller owns tests and admission. Researchers
//! can return proposed source, but cannot change the task, score or release policy.
mod agents;
pub mod bootstrap;
mod competition;
pub mod cycle;
mod explore;
mod isolated;
mod memory;
mod researcher;
pub use researcher::ResearcherRuntime;
mod model;
mod store;
#[cfg(test)]
mod tests;

use agents::Host;
pub use isolated::child_entry;
use isolated::{Job, Outcome, Session};
use memory::{Catalog, Edit};
use model::{validate_payload, Proposal};
pub use model::{Action, Decision, Role, Suite, Task, Version, DEFAULT_BUDGET, DEFAULT_TIMEOUT_MS};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Instant;
pub use store::read_source;
use store::{Scratch, Store};

struct Controller<'a> {
    researcher: Option<&'a ResearcherRuntime>,
    store: &'a Store,
    host: Option<&'a Host>,
    live: Option<&'a cycle::Runner<'a>>,
    // Frozen before a live contest. Never expose a sibling's in-flight search.
    previous: Option<Value>,
    // An alternate editing base only. Comparisons always use Task.best.
    research: Option<Version>,
}

impl Controller<'_> {
    fn edit_base<'a>(&'a self, v: &'a Version) -> &'a Version {
        if v.role == Role::Worker && v.id == "w0" {
            self.research.as_ref().unwrap_or(v)
        } else {
            v
        }
    }
}

struct Bindings {
    agents: Catalog,
    change: Option<explore::Change>,
}

async fn trial(job: Job, session: &mut Session<'_>) -> Result<Outcome, String> {
    let scratch = Scratch::create()?;
    session.execute(job, &scratch.0).await
}

async fn append(
    controller: &Controller<'_>,
    task: &mut Task,
    role: Role,
    parent: Option<String>,
    proposer: Option<(&str, usize)>,
    proposal: Proposal,
    edited: Option<Bindings>,
) -> Result<(), String> {
    record(
        controller, task, role, parent, proposer, proposal, edited, None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn record(
    controller: &Controller<'_>,
    task: &mut Task,
    role: Role,
    parent: Option<String>,
    proposer: Option<(&str, usize)>,
    proposal: Proposal,
    edited: Option<Bindings>,
    measured: Option<(Outcome, Instant)>,
) -> Result<(), String> {
    let store = controller.store;
    if task.remaining() == 0 {
        return Err("已用完本任务的候选版本预算".into());
    }
    let initial = task.versions.is_empty();
    let fixed_nodes = edited.is_some();
    let exploration = edited.as_ref().and_then(|b| b.change.clone());
    let inherited = match (edited, parent.as_deref()) {
        (Some(c), _) => c.agents,
        (None, Some(id)) => task.version(id)?.agents.clone(),
        _ => Catalog::new(),
    };
    let source = proposal.source.trim_start_matches('\u{feff}').to_owned();
    validate_payload(&source, &proposal.note)?;
    let serial = task.versions.iter().filter(|v| v.role == role).count();
    let prefix = if role == Role::Worker { "w" } else { "r" };
    let mut version = Version {
        id: format!("{prefix}{serial}"),
        role,
        parent,
        proposed_by: proposer.map(|(id, _)| id.to_owned()),
        researcher_calls: proposer.map_or(0, |(_, calls)| calls),
        exploration,
        compared_to: (!initial && role == Role::Worker).then(|| task.best.clone()),
        note: proposal.note,
        digest: String::new(),
        decision: Decision::Failed,
        score: None,
        rows: vec![],
        error: None,
        created_at: crate::live_tasks::now_epoch_ms(),
        duration_ms: 0,
        agents: Catalog::new(),
        agent_calls: 0,
        agent_retries: 0,
    };
    let job = match role {
        Role::Worker => Job::Worker {
            source: source.clone(),
            suite: task.suite.clone(),
            interface: (!initial).then(|| task.interface.clone()),
        },
        Role::Researcher => Job::Researcher {
            source: source.clone(),
            context: None,
        },
    };
    let now = measured.as_ref().map_or_else(Instant::now, |(_, t)| *t);
    let mut session = Session {
        results: None,
        host: controller.host,
        task,
        agents: inherited,
        calls: 0,
        retries: 0,
        fixed_nodes,
    };
    let outcome = if let Some((result, _)) = measured {
        if role != Role::Worker {
            return Err("只能记录工作版实测结果".into());
        }
        result
    } else {
        match (controller.live, role) {
            (Some(runner), Role::Worker) if initial => {
                runner.baseline(&source, &task.suite).await?
            }
            (Some(runner), Role::Worker) => runner.worker(&source, &task.suite).await?,
            (_, Role::Researcher) => controller.research(job, &mut session).await?,
            _ => trial(job, &mut session).await?,
        }
    };
    version.agent_calls = session.calls;
    version.agent_retries = session.retries;
    version.agents = session.agents;
    match outcome {
        Outcome::Evaluated(contract, rows) => {
            version.decision = task.decide(&rows)?;
            version.score = Some(rows.iter().filter(|r| r.passed).count());
            version.rows = rows;
            if initial {
                task.interface = contract;
            }
            if matches!(version.decision, Decision::Baseline | Decision::Promoted) {
                task.best = version.id.clone();
            }
        }
        Outcome::Researcher(_) => version.decision = Decision::Registered,
        Outcome::Batch(_) | Outcome::Prepared(_) | Outcome::Outputs(_) => {
            return Err("试验返回了不匹配的结果类型".into())
        }
        Outcome::Rejected(kind, err) => {
            if initial {
                return Err(format!("无法建立基线：{err}"));
            }
            version.decision = kind;
            version.error = Some(err);
        }
    }
    version.duration_ms = now.elapsed().as_millis() as u64;
    version.digest = store.archive(&source)?;
    if version.exploration.is_some() && role == Role::Worker {
        let search = task.explorations.last_mut().ok_or("缺少探索记录")?;
        let round = search.history.last_mut().ok_or("缺少轮次记录")?;
        round.added.push(version.id.clone());
        round.best_after = task.best.clone();
        search.requests += version.agent_calls;
        search.retry_requests += version.agent_retries;
    }
    task.versions.push(version);
    store.save(task)
}

fn researcher_context(
    controller: &Controller<'_>,
    task: &Task,
    parent: &str,
) -> Result<Value, String> {
    let store = controller.store;
    let target = controller.edit_base(task.version(parent)?);
    // Do not expose the suite or the storage path to proposal code.
    let recent: Vec<_> = task
        .versions
        .iter()
        .rev()
        .take(12)
        .map(|v| {
            json!({
                "id": v.id, "role": v.role, "parent": v.parent,
                "proposedBy": v.proposed_by, "comparedTo": v.compared_to,
                "score": v.score, "note": v.note, "decision": v.decision,
                "error": cycle::results::worker_error(&json!(v.error))
            })
        })
        .collect();
    let mut ctx = json!({
        "goal": task.goal, "target": target.id, "source": store.read(target)?,
        "failed": target.rows.iter().filter(|r| !r.passed).map(|r| &r.name).collect::<Vec<_>>(),
        "recent": recent, "limit": task.remaining().min(model::MAX_BATCH)
    });
    if let Some(live) = controller.live {
        ctx["workerMemories"] = json!(false);
        if target.id != parent {
            ctx["researchSourceSha256"] = json!(target.digest);
            ctx["comparison"] = json!(parent);
        }
        ctx["evidence"] = live.feedback(&target.digest);
        ctx["seedSource"] = json!(live.seed_source());
        if let Some(previous) = &controller.previous {
            ctx["previous"] = previous.clone();
        }
    }
    Ok(ctx)
}

fn new_task(
    id: &str,
    goal: String,
    suite: Suite,
    budget: Option<usize>,
    timeout_ms: Option<u64>,
    host: Option<&Host>,
    full_researcher: bool,
) -> Result<Task, String> {
    let task = Task {
        cycle: None,
        full_researcher,
        schema: if host.is_some() { 2 } else { 1 },
        agent_policy: host.map(|h| h.setup.policy.clone()),
        memories: vec![],
        explorations: vec![],
        champion: None,
        holdout: None,
        competitions: vec![],
        initial_memories: 0,
        id: id.to_owned(),
        goal,
        budget: budget.unwrap_or(DEFAULT_BUDGET),
        timeout_ms: timeout_ms.unwrap_or(if host.is_some() {
            120_000
        } else {
            DEFAULT_TIMEOUT_MS
        }),
        suite_digest: suite.digest(),
        suite,
        interface: Default::default(),
        best: String::new(),
        versions: vec![],
    };
    task.validate()?;
    Ok(task)
}

async fn generate(
    controller: &Controller<'_>,
    task: &Task,
    id: &str,
    parent: &str,
) -> Result<(Vec<Proposal>, usize), String> {
    let store = controller.store;
    let researcher = task.version(id)?;
    if researcher.role != Role::Researcher || researcher.decision != Decision::Registered {
        return Err("请选择已验证接口的研究员版本".into());
    }
    let context = researcher_context(controller, task, parent)?;
    let mut session = Session {
        results: None,
        host: controller.host,
        task,
        agents: researcher.agents.clone(),
        calls: 0,
        retries: 0,
        fixed_nodes: true,
    };
    match controller
        .research(
            Job::Researcher {
                source: store.read(researcher)?,
                context: Some(context),
            },
            &mut session,
        )
        .await?
    {
        Outcome::Researcher(items) if items.is_empty() => Err("研究员没有提出新方案".into()),
        Outcome::Researcher(items) if items.len() > task.remaining() => {
            Err("研究员提案数量超过剩余版本预算".into())
        }
        Outcome::Researcher(items) => Ok((items, session.calls)),
        Outcome::Rejected(_, err) => Err(format!("研究员运行失败：{err}")),
        _ => Err("无效的研究员结果".into()),
    }
}

/// CLI and both UI hosts share the same task serialization, selection policy
/// and fail-closed process launcher. Only the host may bind a file to a request.
pub async fn dispatch(
    seed: &Path,
    id: &str,
    action: Action,
    provider: Option<&str>,
    settings: impl FnOnce() -> crate::storage::ServiceSettingsRuntime,
) -> Result<Value, String> {
    dispatch_with_researcher(seed, id, action, provider, settings, None).await
}

pub async fn dispatch_with_researcher(
    seed: &Path,
    id: &str,
    action: Action,
    provider: Option<&str>,
    settings: impl FnOnce() -> crate::storage::ServiceSettingsRuntime,
    researcher: Option<&ResearcherRuntime>,
) -> Result<Value, String> {
    let create = matches!(action, Action::Init { .. });
    let mutate = !matches!(
        action,
        Action::Tree | Action::Source { .. } | Action::Pause { .. }
    );
    let store = Store::open(seed, id, create, mutate)?;
    let mut existing = match &store {
        Some(s) => s.load(id)?,
        None => None,
    };
    if existing.is_none() && matches!(action, Action::Tree) {
        return Ok(Value::Null);
    }
    let store = store.ok_or("请先创建进化任务")?;
    if let Some(p) = existing.as_mut().and_then(|t| t.cycle.as_mut()) {
        if p.state == "running" && !store.writer_active()? && !mutate {
            p.state = "interrupted".into();
        }
        p.runs = (1..=512)
            .take_while(|i| store.dir.join(format!("run-{i:04}")).is_dir())
            .count();
    }
    if mutate && existing.as_ref().is_some_and(|t| t.cycle.is_some()) {
        return Err("授权任务仅能通过 bp evolve cycle 使用原授权继续".into());
    }
    // A running record can outlive a crashed host. Never resume its partially
    // accounted requests, even if all prior candidates were checkpointed.
    if let Some(last) = existing.as_mut().and_then(|t| t.explorations.last_mut()) {
        if last.state == explore::State::Running && (mutate || !store.writer_active()?) {
            last.state = explore::State::Interrupted;
        }
    }
    if let Some(last) = existing.as_mut().and_then(|t| t.competitions.last_mut()) {
        if last.state == competition::State::Running && (mutate || !store.writer_active()?) {
            last.state = competition::State::Interrupted;
        }
    }
    if let Action::Pause { run } = &action {
        if run == "cycle"
            && store.writer_active()?
            && (existing
                .as_ref()
                .and_then(|t| t.cycle.as_ref())
                .is_some_and(|c| c.state == "running")
                || (existing.is_none() && store.dir.join("run-0001").is_dir()))
        {
            store.request_pause(run)?;
            return Ok(json!({"run":run,"pauseRequested":true}));
        }
        let task = existing.as_ref().ok_or("请先创建进化任务")?;
        if task.cycle.is_some() {
            return Err("请用 pause <种子.bp> cycle 暂停活动的授权任务".into());
        }
        let running = task
            .explorations
            .iter()
            .any(|s| s.id == *run && s.state == explore::State::Running)
            || task
                .competitions
                .iter()
                .any(|s| s.id == *run && s.state == competition::State::Running);
        if !running {
            return Err("当前没有这次正在运行的探索或竞赛".into());
        }
        store.request_pause(run)?;
        return Ok(json!({"run":run,"pauseRequested":true}));
    }
    let policy = existing.as_ref().and_then(|t| t.agent_policy.as_ref());
    let max_calls = match &action {
        Action::Init {
            max_agent_calls, ..
        } => {
            if max_agent_calls.is_some() && provider.is_none() {
                return Err("请先授权模型服务".into());
            }
            max_agent_calls.unwrap_or(16)
        }
        _ => policy.map_or(16, |p| p.max_calls),
    };
    let host = if mutate {
        provider
            .map(|id| Host::new(settings(), id, max_calls))
            .transpose()?
    } else {
        None
    };
    if mutate && !create && policy != host.as_ref().map(|h| &h.setup.policy) {
        return Err(
            "请显式授权与任务一致的模型服务（--agent-provider），并检查地址和默认模型是否改变"
                .into(),
        );
    }
    let controller = Controller {
        researcher,
        live: None,
        previous: None,
        research: None,
        store: &store,
        host: host.as_ref(),
    };
    if let Some(task) = &existing {
        if mutate {
            store.read(task.version(&task.best)?)?;
        }
    }
    let (mut task, action) = match action {
        Action::Init {
            goal,
            suite,
            budget,
            timeout_ms,
            ..
        } => {
            if existing.is_some() {
                return Err("任务已存在，请使用其他任务 ID 或继续当前任务".into());
            }
            let mut task = new_task(
                id,
                goal,
                suite,
                budget,
                timeout_ms,
                host.as_ref(),
                researcher.is_some(),
            )?;
            append(
                &controller,
                &mut task,
                Role::Worker,
                None,
                None,
                Proposal {
                    source: read_source(seed)?,
                    note: "初始蓝图".into(),
                },
                None,
            )
            .await?;
            (task, Action::Tree)
        }
        other => (existing.ok_or("请先创建进化任务")?, other),
    };
    if mutate && researcher.is_some() {
        task.full_researcher = true;
    }
    let mut added = if create {
        vec![task.best.clone()]
    } else {
        vec![]
    };
    let mut action = action;
    if let Action::Step { researcher, .. } | Action::Explore { researcher, .. } = &mut action {
        if researcher.is_empty() {
            *researcher = task
                .champion
                .clone()
                .ok_or("请指定研究员或先通过竞赛选出研究员")?;
        }
    }
    match action {
        Action::Tree => {}
        request @ Action::Compete { .. } => {
            competition::run(&controller, &mut task, request, &mut added).await?;
        }
        Action::Resume { run } if run.starts_with('c') => {
            competition::run(&controller, &mut task, Action::Resume { run }, &mut added).await?;
        }
        request @ (Action::Explore { .. } | Action::Resume { .. }) => {
            explore::run(&controller, &mut task, request, &mut added).await?;
        }
        Action::Pause { .. } => unreachable!(),
        Action::Suggest {
            parent,
            node,
            observation,
        } => {
            let host = controller.host.ok_or("请先授权模型服务")?;
            let text = host.suggest(&task, &parent, &node, &observation).await?;
            return Ok(json!({"text":text,"agentCalls":1}));
        }
        Action::Source { version } => {
            let v = task.version(&version)?;
            return Ok(json!({"version":version,"source":store.read(v)?}));
        }
        Action::Submit {
            role,
            parent,
            source,
            note,
        } => {
            let parent = task.parent(role, parent.as_deref())?;
            if let Some(id) = &parent {
                store.read(task.version(id)?)?;
            }
            append(
                &controller,
                &mut task,
                role,
                parent,
                None,
                Proposal { source, note },
                None,
            )
            .await?;
            added.push(task.versions.last().unwrap().id.clone());
        }
        Action::Step { researcher, parent } => {
            if task.remaining() == 0 {
                return Err("已用完本任务的候选版本预算".into());
            }
            let parent = task
                .parent(Role::Worker, parent.as_deref())?
                .ok_or("缺少工作蓝图父版本")?;
            let (proposals, calls) = generate(&controller, &task, &researcher, &parent).await?;
            // Charge generation once, on the first archived proposal of the batch.
            for (index, proposal) in proposals.into_iter().enumerate() {
                append(
                    &controller,
                    &mut task,
                    Role::Worker,
                    Some(parent.clone()),
                    Some((&researcher, if index == 0 { calls } else { 0 })),
                    proposal,
                    None,
                )
                .await?;
                added.push(task.versions.last().unwrap().id.clone());
            }
        }
        change @ (Action::Remember { .. } | Action::Rollback { .. }) => {
            let (parent, node, edit) = match change {
                Action::Remember { parent, node, text } => (parent, node, Edit::Write(text)),
                Action::Rollback { parent, node, to } => (parent, node, Edit::Restore(to)),
                _ => unreachable!(),
            };
            let base = task.version(&parent)?;
            let source = store.read(base)?;
            let role = base.role;
            let (agents, note) = task.edit_memory(&parent, &node, edit)?;
            append(
                &controller,
                &mut task,
                role,
                Some(parent),
                None,
                Proposal { source, note },
                Some(Bindings {
                    agents,
                    change: None,
                }),
            )
            .await?;
            added.push(task.versions.last().unwrap().id.clone());
        }
        Action::Init { .. } => unreachable!(),
    }
    let best = task.version(&task.best)?;
    let _ = store.read(best)?;
    Ok(json!({
        "task": task, "remaining": task.remaining(), "added": added,
        "bestFile": cycle::best_file(&store,&task,best)?
    }))
}

pub async fn rpc(
    seed: &str,
    params: &Value,
    settings: impl FnOnce() -> crate::storage::ServiceSettingsRuntime,
) -> Result<Value, String> {
    rpc_with_researcher(seed, params, settings, None).await
}

pub async fn rpc_with_researcher(
    seed: &str,
    params: &Value,
    settings: impl FnOnce() -> crate::storage::ServiceSettingsRuntime,
    researcher: Option<&ResearcherRuntime>,
) -> Result<Value, String> {
    let mut request = params["request"].clone();
    let enabled = request
        .as_object_mut()
        .and_then(|o| o.remove("fullResearcher"));
    let researcher = match enabled {
        Some(Value::Bool(true)) => Some(researcher.ok_or("当前宿主未提供完整研究员运行环境")?),
        Some(Value::Bool(false)) | None => None,
        _ => return Err("fullResearcher 必须是布尔值".into()),
    };
    let provider = request
        .as_object_mut()
        .and_then(|o| o.remove("agentProvider"));
    let action = serde_json::from_value(request).map_err(|e| format!("进化请求无效：{e}"))?;
    dispatch_with_researcher(
        Path::new(seed),
        params["task"].as_str().unwrap_or("default"),
        action,
        provider.as_ref().and_then(Value::as_str),
        settings,
        researcher,
    )
    .await
}
