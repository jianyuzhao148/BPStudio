//! One disposable process per trial. The child receives bytes, never host settings,
// plugin registries, pins, file paths or handles to the experiment store.
use super::agents::{self, Host, Setup};
use super::memory::{inherit, Catalog};
use super::model::*;
use crate::catalog::create_hydrated_builtin_registry;
use crate::engine::{run_blueprint, CoreRegistry, RunOptions};
use crate::types::{BlueprintDoc, NodeInstance, PortSpec};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::io::{BufRead, Read, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const CHILD: &str = "--bp-isolated-trial";
const LIMIT: u64 = 5 * 1024 * 1024;

#[derive(Serialize, Deserialize)]
pub enum Job {
    Replay {
        source: String,
        inputs: Map<String, Value>,
    },
    Prepare {
        source: String,
        prompts: std::collections::BTreeMap<String, String>,
    },
    Worker {
        source: String,
        suite: Suite,
        interface: Option<Interface>,
    },
    Researcher {
        source: String,
        context: Option<Value>,
    },
}

#[derive(Serialize, Deserialize)]
pub enum Outcome {
    Outputs(Map<String, Value>),
    Prepared(String),
    Batch(Vec<Value>),
    Evaluated(Interface, Vec<ResultRow>),
    Researcher(Vec<Proposal>),
    Rejected(Decision, String),
}

fn compact(s: &str) -> String {
    s.chars().take(480).collect()
}

pub(super) fn allowed(n: &NodeInstance, registry: &CoreRegistry) -> bool {
    // Read-only file nodes are classified as pure in normal runs. Positive
    // capability admission is essential even after the ordinary risk audit.
    let id = n.type_id.as_str();
    let safe = matches!(
        id,
        "flow.start"
            | "flow.output"
            | "flow.subgraph"
            | "subgraph.input"
            | "subgraph.output"
            | "flow.if"
            | "flow.foreach"
            | "flow.loop-state"
            | "flow.break"
            | "flow.sequence"
            | "flow.parallel"
            | "flow.for-range"
            | "flow.delay"
            | "flow.retry"
            | "flow.catch"
            | "data.text"
            | "data.number"
            | "data.boolean"
            | "data.select"
            | "data.length"
            | "data.list"
            | "data.add"
            | "data.greater"
            | "data.convert"
            | "data.variable.get"
            | "data.variable.set"
            | "debug.log"
            | "debug.assert"
            | "text.template"
            | "text.regex"
            | "text.split"
            | "text.join"
            | "json.get"
            | "json.parse"
            | "json.stringify"
            | "code.script"
    );
    safe && n.breakpoint != Some(true)
        && (id != "code.script" || n.config.get("language").is_none_or(|v| v == "javascript"))
        && crate::types::resolve_audit_tier(n, registry.specs.get(id)) == "pure"
}

fn checked(
    source: &str,
    reg: &CoreRegistry,
    setup: Option<&Setup>,
) -> Result<(BlueprintDoc, Interface), String> {
    validate_payload(source, "")?;
    let mut doc = crate::script::compile_blueprint_script(
        source.trim_start_matches('\u{feff}'),
        &reg.specs,
        false,
    )?;
    agents::prepare(&mut doc, setup)?;
    // Check *every* definition before any analysis that can resolve external files.
    for (scope, nodes) in std::iter::once(("主图", &doc.nodes))
        .chain(doc.subgraphs.iter().map(|sg| (sg.id.as_str(), &sg.nodes)))
    {
        for n in nodes {
            let agent = setup.is_some()
                && n.type_id == "ai.agent"
                && crate::types::resolve_audit_tier(n, reg.specs.get("ai.agent")) == "cost";
            if !agent && !allowed(n, reg) {
                return Err(format!(
                    "隔离执行拒绝 {scope}/{} ({})，仅允许内置纯计算和已授权的文本 Agent，且不能有断点",
                    n.id, n.type_id
                ));
            }
        }
    }
    if doc.demo == Some(true)
        || !doc.plugins.is_empty()
        || !doc.nodes.iter().any(|n| n.type_id == "flow.start")
    {
        return Err("需要有手动入口、无插件依赖的非演示蓝图".into());
    }
    let risks = crate::audit::analyze_with_source(&doc, &doc.nodes, &reg.specs, None, None);
    if let Some((id, audit)) = risks.iter().find(|(_, a)| {
        a.tiers.is_empty()
            || a.tiers
                .iter()
                .any(|tier| tier != "pure" && !(tier == "cost" && setup.is_some()))
    }) {
        return Err(format!("节点 {id} 风险未获准 {:?}", audit.tiers));
    }
    if let Some(issue) = crate::diagnostics::diagnose_document_at(&doc, &reg.specs, None).first() {
        return Err(format!("严格诊断未通过：{}", issue.message));
    }
    let ports = |list: &[PortSpec]| {
        list.iter()
            .map(|p| (p.id.clone(), p.port_type.clone()))
            .collect()
    };
    let contract = Interface {
        inputs: ports(&doc.inputs),
        outputs: ports(&doc.outputs),
    };
    Ok((doc, contract))
}

async fn run(
    doc: &BlueprintDoc,
    reg: &Arc<CoreRegistry>,
    inputs: Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    let result = run_blueprint(
        doc,
        reg.clone(),
        RunOptions {
            workflow_inputs: inputs,
            workspace: Some(std::env::current_dir().map_err(|e| e.to_string())?),
            ..Default::default()
        },
    )
    .await
    .map_err(|e| e.message())?;
    if let Some(failure) = result.failures.first() {
        return Err(format!("执行出现失败分支：{failure}"));
    }
    Ok(result.workflow_outputs)
}

async fn evaluate(job: Job, setup: Option<Setup>) -> Result<Outcome, String> {
    let mut reg = create_hydrated_builtin_registry();
    let source = match &job {
        Job::Replay { source, .. }
        | Job::Worker { source, .. }
        | Job::Researcher { source, .. } => source.clone(),
        Job::Prepare { source, prompts } => {
            super::explore::rewrite(source, prompts, &reg, setup.as_ref(), None)?
        }
    };
    let (doc, contract) = match checked(&source, &reg, setup.as_ref()) {
        Ok(ok) => ok,
        Err(e) => return Ok(Outcome::Rejected(Decision::Blocked, compact(&e))),
    };
    if let Some(setup) = setup {
        let catalog = agents::catalog(&doc, &setup)?;
        send(&json!({"ready":catalog}))?;
        reg.services.insert(
            "ai:restricted-text".into(),
            Arc::new(|request| {
                Box::pin(async move {
                    // The single-threaded child performs one complete pipe exchange at a time.
                    send(&json!({"infer":request}))?;
                    receive()
                })
            }),
        );
    }
    let reg = Arc::new(reg);
    match job {
        Job::Replay { inputs, .. } => run(&doc, &reg, inputs).await.map(Outcome::Outputs),
        Job::Prepare { .. } => Ok(Outcome::Prepared(source)),
        Job::Worker {
            suite, interface, ..
        } => {
            suite.validate()?;
            if interface.as_ref().is_some_and(|i| i != &contract) {
                return Err("候选改变了基线的输入输出 ID 或类型".into());
            }
            let mut rows = vec![];
            for case in suite.cases {
                let e = case.expect;
                if case.inputs.keys().any(|k| !contract.inputs.contains_key(k))
                    || [e.outputs.as_ref(), e.outputs_contain.as_ref()]
                        .into_iter()
                        .flatten()
                        .any(|m| m.keys().any(|k| !contract.outputs.contains_key(k)))
                {
                    return Err(format!("用例「{}」引用了未声明的输入输出", case.name));
                }
                let actual = run(&doc, &reg, case.inputs)
                    .await
                    .map_err(|err| format!("{}：{err}", case.name))?;
                let errors = crate::test_outputs::check(
                    &actual,
                    e.outputs.as_ref(),
                    e.outputs_contain.as_ref(),
                );
                rows.push(ResultRow {
                    name: case.name,
                    passed: errors.is_empty(),
                    errors: errors.iter().take(2).map(|s| compact(s)).collect(),
                });
            }
            Ok(Outcome::Evaluated(contract, rows))
        }
        Job::Researcher { context, .. } => {
            check_interface(&contract)?;
            let Some(ctx) = context else {
                return Ok(Outcome::Researcher(vec![]));
            };
            let exploring = ctx["mode"] == "explore" || ctx["mode"] == "evolveResearcher";
            let outputs = run(&doc, &reg, Map::from_iter([("context".into(), ctx)])).await?;
            proposals(exploring, outputs)
        }
    }
}

pub(super) fn check_interface(contract: &Interface) -> Result<(), String> {
    if contract.inputs.len() != 1
        || contract.outputs.len() != 1
        || contract.inputs.get("context").map(String::as_str) != Some("JSON")
        || contract.outputs.get("proposals").map(String::as_str) != Some("JSON")
    {
        return Err("研究员蓝图接口应为 context: JSON → proposals: JSON".into());
    }
    Ok(())
}

pub(super) fn proposals(
    exploring: bool,
    mut outputs: Map<String, Value>,
) -> Result<Outcome, String> {
    if exploring {
        let items = outputs
            .remove("proposals")
            .and_then(|v| match v {
                Value::Array(a) => Some(a),
                _ => None,
            })
            .ok_or("研究员应返回提案数组")?;
        if items.len() > MAX_BATCH {
            return Err(format!("一次最多提交 {MAX_BATCH} 个方案"));
        }
        return Ok(Outcome::Batch(items));
    }
    let proposals: Vec<Proposal> =
        serde_json::from_value(outputs.remove("proposals").unwrap_or_default())
            .map_err(|e| format!("研究员输出 proposals 无效：{e}"))?;
    if proposals.len() > MAX_BATCH {
        return Err(format!("一次最多提交 {MAX_BATCH} 个方案"));
    }
    for p in &proposals {
        validate_payload(&p.source, &p.note)?;
    }
    Ok(Outcome::Researcher(proposals))
}

fn send(value: &Value) -> Result<(), String> {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{value}")
        .and_then(|_| out.flush())
        .map_err(|_| "隔离通道写入失败".into())
}

fn receive() -> Result<Value, String> {
    let mut buf = String::new();
    std::io::stdin()
        .lock()
        .take(LIMIT + 1)
        .read_line(&mut buf)
        .map_err(|_| "隔离通道读取失败")?;
    serde_json::from_str(&buf).map_err(|_| "隔离通道消息无效".into())
}

/// Called before normal host initialization in both binaries. A child has no
/// path to run further jobs, access credentials, load plugins or open a window.
pub fn child_entry() -> bool {
    if std::env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new(CHILD)) {
        return false;
    }
    let result = std::thread::Builder::new()
        .stack_size(16 * 1024 * 1024)
        .spawn(|| -> Result<Outcome, String> {
            let mut input = receive()?;
            let setup = input
                .get_mut("setup")
                .map(|s| serde_json::from_value(s.take()))
                .transpose()
                .map_err(|e| e.to_string())?;
            let job = serde_json::from_value(if setup.is_some() {
                input["job"].take()
            } else {
                input
            })
            .map_err(|e| e.to_string())?;
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| e.to_string())?
                .block_on(evaluate(job, setup))
        })
        .ok()
        .and_then(|h| h.join().ok())
        .unwrap_or_else(|| Err("试验进程异常退出".into()));
    let out = result.unwrap_or_else(|e| Outcome::Rejected(Decision::Failed, compact(&e)));
    let _ = serde_json::to_writer(std::io::stdout().lock(), &out);
    true
}

pub struct Session<'a> {
    pub results: Option<Arc<super::cycle::results::Packet>>,
    pub host: Option<&'a Host>,
    pub task: &'a Task,
    pub agents: Catalog,
    pub calls: usize,
    pub retries: usize,
    pub fixed_nodes: bool,
}

impl Session<'_> {
    pub(super) fn bind_agents(&mut self, fresh: Catalog) -> Result<(), String> {
        if self.fixed_nodes
            && (self.agents.len() != fresh.len()
                || self.agents.iter().any(|(id, old)| {
                    fresh
                        .get(id)
                        .is_none_or(|new| new.signature != old.signature)
                }))
        {
            return Err("Agent 职责或配置已变，请先提交新的蓝图分支".into());
        }
        self.agents = inherit(fresh, &self.agents);
        Ok(())
    }

    async fn exchange(
        &mut self,
        child: &mut tokio::process::Child,
        mut bytes: Vec<u8>,
    ) -> Result<Outcome, String> {
        let mut stdin = child.stdin.take().ok_or("无法写入隔离进程")?;
        let mut stdout = BufReader::new(child.stdout.take().ok_or("无法读取隔离进程")?);
        let mut ready = false;
        bytes.push(b'\n');
        stdin
            .write_all(&bytes)
            .await
            .map_err(|_| "发送隔离任务失败")?;
        loop {
            let mut buf = Vec::new();
            (&mut stdout)
                .take(LIMIT + 1)
                .read_until(b'\n', &mut buf)
                .await
                .map_err(|_| "读取隔离结果失败")?;
            if buf.len() as u64 > LIMIT {
                return Err("隔离结果超限".into());
            }
            let mut value: Value =
                serde_json::from_slice(&buf).map_err(|_| "隔离进程返回无效结果")?;
            if let Some(catalog) = value.get_mut("ready") {
                if ready || self.host.is_none() {
                    return Err("未授权的 Agent 初始化".into());
                }
                ready = true;
                let fresh: Catalog =
                    serde_json::from_value(catalog.take()).map_err(|_| "节点列表无效")?;
                self.bind_agents(fresh)?;
            } else if let Some(req) = value.get_mut("infer") {
                let host = self.host.filter(|_| ready).ok_or("未授权的模型调用")?;
                if self.calls >= host.setup.policy.max_calls {
                    return Err("达到单次试验的模型请求上限".into());
                }
                if self.calls >= super::explore::available_requests(self.task) {
                    return Err("达到自主探索的模型请求总上限".into());
                }
                let response = host
                    .infer(
                        self.task,
                        &self.agents,
                        req.take(),
                        self.results.as_deref(),
                        &mut self.calls,
                        &mut self.retries,
                    )
                    .await?;
                let mut reply = serde_json::to_vec(&response).map_err(|_| "模型响应编码失败")?;
                reply.push(b'\n');
                stdin
                    .write_all(&reply)
                    .await
                    .map_err(|_| "模型响应传输失败")?;
            } else {
                let result: Outcome =
                    serde_json::from_value(value).map_err(|_| "隔离结果格式无效")?;
                if !child.wait().await.is_ok_and(|s| s.success()) {
                    return Err("隔离进程异常退出".into());
                }
                return Ok(result);
            }
        }
    }

    pub async fn execute(&mut self, job: Job, dir: &Path) -> Result<Outcome, String> {
        let mut input = serde_json::to_value(job).map_err(|e| e.to_string())?;
        if let Some(host) = self.host {
            input = json!({"job":input,"setup":host.setup});
        }
        let bytes = serde_json::to_vec(&input).map_err(|e| e.to_string())?;
        if bytes.len() > LIMIT as usize {
            return Err("隔离任务超过 5 MiB".into());
        }
        let mut cmd =
            tokio::process::Command::new(std::env::current_exe().map_err(|e| e.to_string())?);
        cmd.arg(CHILD)
            .env_clear()
            .current_dir(dir)
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            cmd.creation_flags(0x08000000);
            if let Some(root) = std::env::var_os("SystemRoot") {
                cmd.env("SystemRoot", root);
            }
        }
        let mut child = cmd.spawn().map_err(|e| format!("无法启动隔离进程：{e}"))?;
        let timeout_ms = self.task.timeout_ms;
        let output = tokio::time::timeout(
            Duration::from_millis(timeout_ms),
            self.exchange(&mut child, bytes),
        )
        .await;
        if !matches!(output, Ok(Ok(_))) {
            let _ = child.kill().await;
        }
        Ok(match output {
            Err(_) => Outcome::Rejected(Decision::Timeout, format!("隔离执行超过 {timeout_ms} ms")),
            Ok(Err(e)) => Outcome::Rejected(Decision::Failed, compact(&e)),
            Ok(Ok(out)) => out,
        })
    }
}
