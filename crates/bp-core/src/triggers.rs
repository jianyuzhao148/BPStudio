use crate::cron::parse_cron;
use crate::engine::{CoreRegistry, ExecError, NodeContext, NodeExecutor, NodeOutcome};
use crate::engineering::run_git_op;
use crate::types::{NodeMode, NodeSpec, PortSpec, StepSpec};
use async_trait::async_trait;
use chrono::Utc;
use serde_json::{json, Map, Value};
use std::sync::Arc;

fn exec_done() -> PortSpec {
    PortSpec::new("done", "触发", "Exec")
}

struct TriggerGitExec;

#[async_trait]
impl NodeExecutor for TriggerGitExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("collect");
        let repo_dir = ctx
            .config_value("repoDir")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| ".".to_string());
        let cfg_branch = ctx
            .config_value("branch")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        let watch_mode = ctx
            .config_value("watchMode")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "remote".to_string());
        let manual_base_ref = ctx
            .config_value("manualBaseRef")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "HEAD~1".to_string());

        let (source, branch, before, after, commits, files, diff, summary, fired_at) =
            if let Some(incoming) = ctx.trigger_payload().and_then(|v| v.as_object()) {
                (
                    "trigger".to_string(),
                    incoming
                        .get("branch")
                        .and_then(|v| v.as_str())
                        .unwrap_or(&cfg_branch)
                        .to_string(),
                    incoming
                        .get("before")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    incoming
                        .get("after")
                        .or_else(|| incoming.get("head"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    incoming
                        .get("commits")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default(),
                    incoming
                        .get("files")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default(),
                    incoming
                        .get("diff")
                        .or_else(|| incoming.get("diffText"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    incoming
                        .get("summary")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    incoming
                        .get("firedAt")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| Utc::now().to_rfc3339()),
                )
            } else if ctx.is_demo() || ctx.workspace_path().is_none() {
                let br = if cfg_branch.is_empty() {
                    "main".to_string()
                } else {
                    cfg_branch.clone()
                };
                (
                    "manual".to_string(),
                    br.clone(),
                    "0000000".to_string(),
                    "demo-head".to_string(),
                    vec![json!({ "id": "demo-head", "subject": "示例手动触发快照" })],
                    Vec::new(),
                    String::new(),
                    format!("手动演示触发 · {}", br),
                    Utc::now().to_rfc3339(),
                )
            } else {
                let res = if !manual_base_ref.trim().is_empty() {
                    match run_git_op(ctx, repo_dir.trim(), "diff", manual_base_ref.trim(), 60_000)
                        .await
                    {
                        Ok(r) => r,
                        Err(_) => run_git_op(ctx, repo_dir.trim(), "status", "", 60_000).await?,
                    }
                } else {
                    run_git_op(ctx, repo_dir.trim(), "status", "", 60_000).await?
                };
                (
                    "manual".to_string(),
                    if res.branch.is_empty() {
                        cfg_branch.clone()
                    } else {
                        res.branch
                    },
                    res.before,
                    res.head,
                    res.commits,
                    res.files,
                    res.diff_text,
                    res.summary,
                    Utc::now().to_rfc3339(),
                )
            };

        let short_after = &after[..after.len().min(8)];
        let collect_detail = format!(
            "{} · {}{}",
            if source == "trigger" { "自动触发" } else { "手动触发" },
            if branch.is_empty() { "HEAD" } else { &branch },
            if short_after.is_empty() {
                String::new()
            } else {
                format!(" @{}", short_after)
            }
        );
        ctx.finish_step("collect", Some(collect_detail));

        let event = json!({
            "kind": "git-branch",
            "source": source,
            "watchMode": watch_mode,
            "repoDir": repo_dir,
            "branch": branch,
            "before": before,
            "after": after,
            "commits": commits,
            "files": files,
            "diffLength": diff.len(),
            "firedAt": fired_at,
        });

        ctx.begin_step("dispatch");
        let log_summary = if !summary.is_empty() {
            summary
        } else {
            format!("{} · {} 提交 · {} 文件", branch, commits.len(), files.len())
        };
        ctx.log(
            &format!(
                "[Git触发/{}] {}",
                if source == "trigger" { "自动" } else { "手动" },
                log_summary
            ),
            "info",
        );
        ctx.finish_step("dispatch", None);

        let mut out = Map::new();
        out.insert("source".to_string(), Value::String(source));
        out.insert("branch".to_string(), Value::String(branch));
        out.insert("before".to_string(), Value::String(before));
        out.insert("after".to_string(), Value::String(after));
        out.insert("commits".to_string(), Value::Array(commits));
        out.insert("files".to_string(), Value::Array(files));
        out.insert("diff".to_string(), Value::String(diff));
        out.insert("event".to_string(), event);
        Ok(NodeOutcome::done(out))
    }
}

struct TriggerCronExec;

#[async_trait]
impl NodeExecutor for TriggerCronExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("prepare");
        let mode = match ctx.config_value("mode").and_then(|v| v.as_str().map(|s| s.to_string())).as_deref() {
            Some("cron") => "cron",
            _ => "interval",
        };
        let interval_sec = ctx
            .config_value("intervalSec")
            .and_then(|v| v.as_u64())
            .unwrap_or(300);
        let cron_expr = ctx
            .config_value("cron")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "*/5 * * * *".to_string());

        if mode == "cron" {
            parse_cron(&cron_expr).map_err(ExecError::Runtime)?;
        }

        let default_schedule = if mode == "cron" {
            format!("Cron {}", cron_expr.trim())
        } else {
            format!("每 {} 秒", interval_sec)
        };

        let (source, fired_at, schedule, tick) =
            if let Some(incoming) = ctx.trigger_payload().and_then(|v| v.as_object()) {
                (
                    "trigger".to_string(),
                    incoming
                        .get("firedAt")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| Utc::now().to_rfc3339()),
                    incoming
                        .get("schedule")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or(default_schedule),
                    incoming.get("tick").and_then(|v| v.as_u64()).unwrap_or(1),
                )
            } else {
                (
                    "manual".to_string(),
                    Utc::now().to_rfc3339(),
                    default_schedule,
                    1u64,
                )
            };

        ctx.finish_step(
            "prepare",
            Some(format!(
                "{} · {}",
                if source == "trigger" {
                    format!("定时触发 #{}", tick)
                } else {
                    "手动触发".to_string()
                },
                schedule
            )),
        );

        let event = json!({
            "kind": "schedule",
            "mode": mode,
            "source": source,
            "schedule": schedule,
            "firedAt": fired_at,
            "tick": tick,
        });

        ctx.begin_step("dispatch");
        ctx.log(
            &format!(
                "[定时触发/{}] {} · {}",
                if source == "trigger" {
                    format!("自动 #{}", tick)
                } else {
                    "手动".to_string()
                },
                schedule,
                fired_at
            ),
            "info",
        );
        ctx.finish_step("dispatch", None);

        let mut out = Map::new();
        out.insert("source".to_string(), Value::String(source));
        out.insert("firedAt".to_string(), Value::String(fired_at));
        out.insert("schedule".to_string(), Value::String(schedule));
        out.insert("tick".to_string(), json!(tick));
        out.insert("event".to_string(), event);
        Ok(NodeOutcome::done(out))
    }
}

pub fn register_trigger_nodes(reg: &mut CoreRegistry) {
    let mut tgit = NodeSpec {
        id: "trigger.git".to_string(),
        label: "Git 分支触发".to_string(),
        version: 1,
        group: Some("触发器".to_string()),
        style: Some("trigger".to_string()),
        width: Some(224.0),
        mode: NodeMode::Action,
        entry: true,
        trigger: true,
        inputs: vec![],
        outputs: vec![
            exec_done(),
            PortSpec::new("source", "来源", "Text"),
            PortSpec::new("branch", "分支", "Text"),
            PortSpec::new("before", "旧提交", "Text"),
            PortSpec::new("after", "新提交", "Text"),
            PortSpec::new("commits", "提交记录", "Record[]"),
            PortSpec::new("files", "变更文件", "Record[]"),
            PortSpec::new("diff", "差异补丁", "Text"),
            PortSpec::new("event", "触发事件", "JSON"),
        ],
        steps: vec![
            StepSpec::new("collect", "采集分支变更"),
            StepSpec::new("dispatch", "触发下游执行"),
        ],
        ..NodeSpec::default()
    };
    tgit.defaults.insert("repoDir".to_string(), json!("."));
    tgit.defaults.insert("watchMode".to_string(), json!("remote"));
    tgit.defaults.insert("intervalSec".to_string(), json!(60));
    tgit.defaults.insert("manualBaseRef".to_string(), json!("HEAD~1"));
    reg.register(tgit, Arc::new(TriggerGitExec));

    let mut tcron = NodeSpec {
        id: "trigger.cron".to_string(),
        label: "定时触发".to_string(),
        version: 1,
        group: Some("触发器".to_string()),
        style: Some("trigger".to_string()),
        width: Some(214.0),
        mode: NodeMode::Action,
        entry: true,
        trigger: true,
        inputs: vec![],
        outputs: vec![
            exec_done(),
            PortSpec::new("source", "来源", "Text"),
            PortSpec::new("firedAt", "触发时间", "Text"),
            PortSpec::new("schedule", "计划规则", "Text"),
            PortSpec::new("tick", "累计次数", "Number"),
            PortSpec::new("event", "触发事件", "JSON"),
        ],
        steps: vec![
            StepSpec::new("prepare", "读取触发时间"),
            StepSpec::new("dispatch", "触发下游执行"),
        ],
        ..NodeSpec::default()
    };
    tcron.defaults.insert("mode".to_string(), json!("interval"));
    tcron.defaults.insert("intervalSec".to_string(), json!(300));
    tcron.defaults.insert("cron".to_string(), json!("*/5 * * * *"));
    reg.register(tcron, Arc::new(TriggerCronExec));
}
