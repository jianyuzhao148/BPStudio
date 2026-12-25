//! A host capability, never deserialized from a blueprint or task. Only the
//! researcher uses this registry. Worker trials retain their original policy.
use super::{
    agents, explore, isolated, memory, model::Interface, store::digest, Controller, Decision, Job,
    Outcome, Session,
};
use crate::engine::{
    run_blueprint, CancelToken, CoreRegistry, EventSink, PauseHandler, RecentBlueprintSource,
    RunOptions,
};
use crate::storage::ServiceSettingsRuntime;
use crate::types::{BlueprintDoc, PortSpec};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

pub struct ResearcherRuntime {
    pub(super) registry: Arc<CoreRegistry>,
    pub(super) workspace: PathBuf,
    pub(super) settings: ServiceSettingsRuntime,
    pub observer: Option<super::bootstrap::observation::Observer>,
    pub recent: Option<RecentBlueprintSource>,
    pub pause: Option<PauseHandler>,
    pub(super) stop: CancelToken,
    pub(super) events: Option<EventSink>,
}

impl Controller<'_> {
    pub(super) async fn research(
        &self,
        job: Job,
        session: &mut Session<'_>,
    ) -> Result<Outcome, String> {
        let Some(runtime) = self.researcher else {
            return super::trial(job, session).await;
        };
        if matches!(job, Job::Worker { .. } | Job::Replay { .. }) {
            return Err("工作版不能使用研究员运行环境".into());
        }
        let cancel = CancelToken::new();
        let counter = Arc::new(AtomicUsize::new(0));
        // A pure worker can time out in milliseconds. A full researcher may
        // run a CLI session, use several tools or wait for a review.
        let timeout = std::time::Duration::from_secs(600);
        let outcome = {
            let future = runtime.evaluate(job, session, counter.clone(), cancel.clone(), self.live);
            tokio::pin!(future);
            tokio::select! {
                biased;
                _ = runtime.stop.cancelled() => {
                    cancel.cancel();
                    Outcome::Rejected(Decision::Failed,"研究员已停止".into())
                }
                result = &mut future => result.unwrap_or_else(|error| Outcome::Rejected(Decision::Failed, error)),
                _ = tokio::time::sleep(timeout) => {
                    cancel.cancel();
                    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), &mut future).await;
                    Outcome::Rejected(Decision::Timeout, "研究员执行超时".into())
                }
            }
        };
        session.calls = counter.load(Ordering::SeqCst);
        Ok(outcome)
    }
}

impl ResearcherRuntime {
    pub fn new(
        seed: &Path,
        registry: Arc<CoreRegistry>,
        settings: ServiceSettingsRuntime,
    ) -> Result<Self, String> {
        let workspace = seed
            .canonicalize()
            .map_err(|e| e.to_string())?
            .parent()
            .ok_or("工作蓝图缺少目录")?
            .to_owned();
        Ok(Self::in_workspace(workspace, registry, settings))
    }

    pub fn in_workspace(
        workspace: PathBuf,
        registry: Arc<CoreRegistry>,
        settings: ServiceSettingsRuntime,
    ) -> Self {
        Self {
            registry,
            workspace,
            settings,
            observer: None,
            recent: None,
            pause: None,
            stop: CancelToken::new(),
            events: None,
        }
    }

    /// Bind a fresh run for questions and ordinary engine review gates. The
    /// browser cannot supply the registry, work directory or a resume handle.
    pub async fn rpc(
        mut self,
        seed: &str,
        params: &Value,
        runtime: &crate::host_runtime::HostRuntime,
        emit: EventSink,
    ) -> Result<Value, String> {
        let tab = params["tabId"].as_str().ok_or("缺少标签")?.to_owned();
        let auto = params["request"]["action"] == "auto";
        let id = if auto {
            uuid::Uuid::parse_str(params["request"]["run"].as_str().unwrap_or(""))
                .map_err(|_| "无效的会话编号")?
        } else {
            uuid::Uuid::new_v4()
        };
        let run_id = format!("research-{id}");
        let (stop, pending) = runtime.begin_run(run_id.clone(), tab).await?;
        self.stop = stop;
        self.pause = Some(crate::host_runtime::make_pause_handler(pending, None));
        let id = run_id.clone();
        let sender = emit.clone();
        self.events = Some(Arc::new(move |mut evt| {
            if evt["type"] == "paused"
                || evt["type"] == "resumed"
                || evt["type"] == "research-progress"
            {
                evt["researchRun"] = json!(id);
                sender(evt);
            }
        }));
        let result = if auto {
            super::bootstrap::rpc(&self, &params["request"]).await
        } else {
            super::rpc_with_researcher(seed, params, || self.settings.clone(), Some(&self)).await
        };
        runtime.finish_run(&run_id).await;
        emit(json!({"type":"research-finished","researchRun":run_id}));
        result
    }

    pub(super) fn bind_budget(
        registry: &mut CoreRegistry,
        calls: Arc<AtomicUsize>,
        max: usize,
        research: bool,
    ) {
        registry.services.insert(
            if research {
                crate::agent_tools::research::REQUEST
            } else {
                "ai:budget"
            }
            .into(),
            Arc::new(move |_| {
                let charged = calls.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                    (n < max).then_some(n + 1)
                });
                Box::pin(async move {
                    charged
                        .map(|_| Value::Null)
                        .map_err(|_| "已达研究员模型请求上限".to_owned())
                })
            }),
        );
    }

    pub(super) fn options(
        &self,
        workspace: PathBuf,
        inputs: Map<String, Value>,
        cancel: CancelToken,
    ) -> RunOptions {
        let settings = &self.settings;
        RunOptions {
            workspace: Some(workspace),
            workflow_inputs: inputs,
            recent_blueprints: self.recent.clone(),
            pause_handler: self.pause.clone(),
            on_event: self.events.clone().unwrap_or_else(|| Arc::new(|_| {})),
            ai_agents: settings.ai_agents.clone(),
            ai_providers: settings.ai_providers.clone(),
            ai_mcp_servers: settings.ai_mcp_servers.clone(),
            ai_skills: settings.ai_skills.clone(),
            exec_env_allowlist: settings.allowed_exec_env_vars.clone(),
            cancel,
            ..Default::default()
        }
    }

    fn catalog(&self, doc: &BlueprintDoc) -> Result<memory::Catalog, String> {
        let profiles = self
            .settings
            .ai_agents
            .iter()
            .map(|(id, p)| (id.clone(), digest(p.system_prompt.as_bytes())))
            .collect();
        agents::catalog_for(doc, &profiles)
    }

    async fn evaluate(
        &self,
        job: Job,
        session: &mut Session<'_>,
        calls: Arc<AtomicUsize>,
        cancel: CancelToken,
        live: Option<&super::cycle::Runner<'_>>,
    ) -> Result<Outcome, String> {
        let (mut source, context, edits) = match job {
            Job::Researcher { source, context } => (source, context, None),
            Job::Prepare { source, prompts } => (source, None, Some(prompts)),
            Job::Worker { .. } | Job::Replay { .. } => {
                return Err("工作版不能使用研究员运行环境".into())
            }
        };
        let compile =
            |s: &str| crate::script::compile_blueprint_script(s, &self.registry.specs, false);
        let mut doc = compile(&source)?;
        if let Some(prompts) = edits.as_ref().filter(|p| !p.is_empty()) {
            let nodes = self.catalog(&doc)?;
            source = explore::apply_prompts(doc, prompts, &self.registry, &nodes)?;
            doc = compile(&source)?;
        }
        let ports = |list: &[PortSpec]| {
            list.iter()
                .map(|p| (p.id.clone(), p.port_type.clone()))
                .collect()
        };
        isolated::check_interface(&Interface {
            inputs: ports(&doc.inputs),
            outputs: ports(&doc.outputs),
        })?;
        if doc.demo == Some(true) || !doc.nodes.iter().any(|n| n.type_id == "flow.start") {
            return Ok(Outcome::Rejected(
                Decision::Blocked,
                "研究员需要非演示蓝图和手动入口".into(),
            ));
        }
        if let Some(issue) = crate::diagnostics::diagnose_document_with_source(
            &doc,
            &self.registry.specs,
            Some(&self.workspace),
            None,
        )
        .into_iter()
        .find(|i| i.severity == "error")
        {
            return Ok(Outcome::Rejected(Decision::Blocked, issue.message));
        }
        session.bind_agents(self.catalog(&doc)?)?;
        if edits.is_some() {
            return Ok(Outcome::Prepared(source));
        }
        let Some(mut context) = context else {
            return Ok(Outcome::Researcher(vec![]));
        };
        let exploring = context["mode"] == "explore" || context["mode"] == "evolveResearcher";
        context["workspace"] = json!(self.workspace);
        if let Some(runner) = live {
            runner.add_research_context(&mut context, session.task)?;
        }
        context["trainingInputs"] = json!(session
            .task
            .suite
            .cases
            .iter()
            .map(|c| json!({"name":c.name,"inputs":c.inputs}))
            .collect::<Vec<_>>());
        let mut registry = (*self.registry).clone();
        let mut notes = BTreeMap::new();
        for (path, agent) in &session.agents {
            if let Some(id) = &agent.memory {
                let m = session.task.memory(id)?;
                if m.signature != agent.signature
                    || &m.node != path
                    || m.role != super::Role::Researcher
                {
                    return Err("研究员记忆与节点不匹配".into());
                }
                notes.insert(path.clone(), m.text.clone());
            }
        }
        let max = session
            .task
            .researcher_limit()
            .min(explore::available_requests(session.task));
        Self::bind_budget(&mut registry, calls, max, true);
        if !notes.is_empty() {
            registry.services.insert(
                "ai:node-memory".into(),
                Arc::new(move |input| {
                    let calls: Vec<(String, String)> =
                        serde_json::from_value(input["calls"].clone()).unwrap_or_default();
                    let id = memory::key(&calls, input["node"].as_str().unwrap_or_default());
                    let note = json!(notes.get(&id));
                    Box::pin(async move { Ok(note) })
                }),
            );
        }
        let opts = self.options(
            self.workspace.clone(),
            Map::from_iter([("context".into(), context)]),
            cancel,
        );
        let result = run_blueprint(&doc, Arc::new(registry), opts)
            .await
            .map_err(|e| e.message())?;
        if let Some(err) = result.failures.first() {
            return Err(format!("研究员执行出现失败分支：{err}"));
        }
        isolated::proposals(exploring, result.workflow_outputs)
    }
}
