use crate::engine::{
    preview_value, run_blueprint, CoreRegistry, ExecError, LoopStateBox, NodeContext, NodeExecutor,
    NodeOutcome, PauseHandler, PauseRequest, ResumeDecision, RunOptions,
};
use crate::script::compile_blueprint_script;
use crate::types::{NodeMode, NodeSpec, PortSpec, StepSpec};
use async_trait::async_trait;
use regex::RegexBuilder;
use serde_json::{json, Map, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

fn default_meta_for_id(id: &str) -> (&'static str, &'static str, f64, bool) {
    if id.starts_with("flow.") || id.starts_with("subgraph.") {
        let hidden = matches!(id, "flow.output" | "flow.subgraph" | "subgraph.input" | "subgraph.output");
        let style = if id.contains("foreach") || id.contains("for-range") || id.contains("loop") || id.contains("retry") {
            "loop"
        } else {
            "flow"
        };
        return ("流程控制", style, 186.0, hidden);
    }
    if id.starts_with("data.variable.") {
        return ("变量", "variable", 188.0, true);
    }
    if id.starts_with("data.") {
        return ("基础数据", "data", 172.0, false);
    }
    if id.starts_with("text.") || id.starts_with("json.") {
        let style = if id.starts_with("json.") { "xml" } else { "data" };
        return ("文本与 JSON", style, 182.0, false);
    }
    if id.starts_with("file.") {
        return ("文件与格式", "file", 184.0, false);
    }
    if id.starts_with("excel.") {
        return ("文件与格式", "excel", 172.0, false);
    }
    if id.starts_with("xml.") {
        return ("文件与格式", "xml", 172.0, false);
    }
    if id.starts_with("trigger.") {
        return ("触发器", "trigger", 218.0, false);
    }
    if id.starts_with("debug.") {
        return ("调试与工具", "flow", 176.0, false);
    }
    ("通用", "agent", 196.0, false)
}

fn spec(
    id: &str,
    label: &str,
    mode: NodeMode,
    inputs: Vec<PortSpec>,
    outputs: Vec<PortSpec>,
    steps: Vec<StepSpec>,
) -> NodeSpec {
    let (group, style, width, hidden) = default_meta_for_id(id);
    NodeSpec {
        id: id.to_string(),
        label: label.to_string(),
        version: 1,
        group: Some(group.to_string()),
        style: Some(style.to_string()),
        width: Some(width),
        hidden,
        mode,
        inputs,
        outputs,
        steps,
        ..NodeSpec::default()
    }
}

fn exec_in() -> PortSpec {
    PortSpec::multi("in", "执行", "Exec")
}

fn exec_done() -> PortSpec {
    PortSpec::new("done", "完成", "Exec")
}

fn stringify_inline(val: Option<&Value>) -> String {
    match val {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => {
            if let Some(f) = n.as_f64() {
                if f.is_finite() && f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                    return (f as i64).to_string();
                }
            }
            n.to_string()
        }
        Some(Value::Bool(b)) => if *b { "true" } else { "false" }.to_string(),
        Some(other) => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn unescape_sep(raw: &str) -> String {
    raw.replace("\\n", "\n")
        .replace("\\t", "\t")
        .replace("\\r", "\r")
}

fn strip_fence(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest.find('\n').map(|i| &rest[i + 1..]).unwrap_or(rest);
        if let Some(inner) = after_lang.strip_suffix("```") {
            return inner.trim().to_string();
        }
    }
    trimmed.to_string()
}

fn lookup_path<'a>(root: &'a Value, expr: &str) -> Option<&'a Value> {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return Some(root);
    }
    let mut cur = root;
    let mut i = 0;
    let bytes = trimmed.as_bytes();
    while i < bytes.len() {
        if bytes[i] == b'.' {
            i += 1;
            continue;
        }
        if bytes[i] == b'[' {
            i += 1;
            let start = i;
            while i < bytes.len() && bytes[i] != b']' {
                i += 1;
            }
            let raw = trimmed[start..i].trim();
            if i < bytes.len() && bytes[i] == b']' {
                i += 1;
            }
            if (raw.starts_with('"') && raw.ends_with('"'))
                || (raw.starts_with('\'') && raw.ends_with('\''))
            {
                let key = &raw[1..raw.len().saturating_sub(1)];
                cur = cur.as_object()?.get(key)?;
            } else if let Ok(idx) = raw.parse::<usize>() {
                cur = cur.as_array()?.get(idx)?;
            } else {
                return None;
            }
        } else {
            let start = i;
            while i < bytes.len() && bytes[i] != b'.' && bytes[i] != b'[' {
                i += 1;
            }
            let key = &trimmed[start..i];
            cur = cur.as_object()?.get(key)?;
        }
    }
    Some(cur)
}

fn as_f64(val: Option<&Value>, fallback: f64) -> f64 {
    match val {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(fallback),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(fallback),
        Some(Value::Bool(b)) => if *b { 1.0 } else { 0.0 },
        _ => fallback,
    }
}

fn as_bool(val: Option<&Value>, fallback: bool) -> bool {
    match val {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Some(Value::String(s)) => {
            let t = s.trim().to_ascii_lowercase();
            !t.is_empty() && t != "false" && t != "0" && t != "null" && t != "undefined"
        }
        Some(Value::Null) => false,
        Some(_) => true,
        None => fallback,
    }
}

// --- Flow Control Executors ---

struct FlowStartExec;
#[async_trait]
impl NodeExecutor for FlowStartExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("init");
        let name = ctx.document_name().to_string();
        ctx.log(&format!("开始执行 · {}", name), "info");
        let raw = ctx.workflow_inputs();
        let mut out = Map::new();
        for p in &ctx.document().inputs {
            if let Some(v) = raw.get(&p.id) {
                out.insert(p.id.clone(), v.clone());
            }
        }
        ctx.finish_step("init", None);
        ctx.begin_step("dispatch");
        ctx.finish_step("dispatch", None);
        Ok(NodeOutcome::done(out))
    }
}

struct FlowOutputExec;
#[async_trait]
impl NodeExecutor for FlowOutputExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("exit");
        let mut values = Map::new();
        let pins = ctx.document().outputs.clone();
        for p in pins {
            if let Some(v) = ctx.read_input(&p.id).await? {
                values.insert(p.id, v);
            }
        }
        ctx.set_workflow_outputs(values);
        ctx.finish_step("exit", None);
        Ok(NodeOutcome::action(Map::new(), None))
    }
}

struct FlowIfExec;
#[async_trait]
impl NodeExecutor for FlowIfExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("condition");
        let v = as_bool(ctx.read_input("value").await?.as_ref(), false);
        ctx.finish_step("condition", None);
        ctx.begin_step("branch");
        ctx.log(
            &format!("条件分支 · {}", if v { "成立" } else { "不成立" }),
            "info",
        );
        ctx.finish_step("branch", None);
        Ok(NodeOutcome::action(
            Map::new(),
            Some(if v { "true" } else { "false" }),
        ))
    }
}

struct FlowForEachExec;
#[async_trait]
impl NodeExecutor for FlowForEachExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("input");
        let items: Vec<Value> = match ctx.read_input("items").await? {
            Some(Value::Array(arr)) => arr,
            _ => Vec::new(),
        };
        let initial = ctx.read_input("initialState").await?;
        let tracks = initial.is_some()
            || ctx.has_output_edge("state")
            || ctx.has_output_edge("finalState");
        let state_box = LoopStateBox::new(tracks, initial.unwrap_or(Value::Null));
        let concurrency = (as_f64(ctx.config_value("concurrency").as_ref(), 1.0).floor() as i64)
            .clamp(1, 16) as usize;
        let continue_on_error = as_bool(ctx.config_value("continueOnError").as_ref(), false);
        let filter = ctx.replay_filter().filter(|s| !s.is_empty());
        let work_queue: Vec<(usize, Value)> = items
            .into_iter()
            .enumerate()
            .filter(|(idx, _)| filter.as_ref().map(|f| f.contains(idx)).unwrap_or(true))
            .collect();
        ctx.finish_step("input", Some(format!("{} 项", work_queue.len())));

        ctx.begin_step("loop");
        let mut failed_items = Vec::new();
        let mut failed_indices_val = Vec::new();
        let mut failed_indices_usize = Vec::new();
        let mut errors = Vec::new();

        if concurrency == 1 && !continue_on_error && filter.is_none() {
            let total = work_queue.len();
            for (idx, item) in work_queue {
                ctx.report_step(format!("第 {} / {} 项", idx + 1, total));
                let mut iter_out = Map::new();
                iter_out.insert("item".to_string(), item);
                iter_out.insert("index".to_string(), json!(idx));
                if state_box.tracks() {
                    iter_out.insert("state".to_string(), state_box.get());
                }
                if !ctx
                    .run_loop_iteration("each", idx as i64, iter_out, state_box.clone())
                    .await?
                {
                    break;
                }
            }
            ctx.finish_step("loop", Some(format!("{} 项 · 全部成功", total)));
        } else {
            let total = work_queue.len();
            let batch_fails = ctx
                .run_foreach_batch(
                    "each",
                    work_queue,
                    concurrency,
                    continue_on_error,
                    state_box.clone(),
                    filter.is_some(),
                )
                .await?;
            for (idx, item, msg) in batch_fails {
                failed_items.push(item);
                failed_indices_val.push(json!(idx));
                failed_indices_usize.push(idx);
                errors.push(Value::String(format!("#{}: {}", idx + 1, msg)));
            }
            let summary = format!(
                "{}{} 项{}",
                if filter.is_some() { "重跑 " } else { "" },
                total,
                if errors.is_empty() {
                    " · 全部成功".to_string()
                } else {
                    format!(" · 失败 {} 项", errors.len())
                }
            );
            ctx.finish_step("loop", Some(summary));
        }

        ctx.set_batch_failures(failed_indices_usize);
        ctx.begin_step("done");
        ctx.finish_step("done", None);
        let mut out = Map::new();
        if state_box.tracks() {
            let final_s = state_box.get();
            out.insert("state".to_string(), final_s.clone());
            out.insert("finalState".to_string(), final_s);
        }
        out.insert("failedItems".to_string(), Value::Array(failed_items));
        out.insert("failedIndices".to_string(), Value::Array(failed_indices_val));
        out.insert("failedCount".to_string(), json!(errors.len()));
        out.insert("errors".to_string(), Value::Array(errors));
        Ok(NodeOutcome::done(out))
    }
}

struct FlowForRangeExec;
#[async_trait]
impl NodeExecutor for FlowForRangeExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let start = as_f64(ctx.read_input("start").await?.as_ref(), 0.0);
        let end = as_f64(ctx.read_input("end").await?.as_ref(), 5.0);
        let step = as_f64(ctx.read_input("step").await?.as_ref(), 1.0);
        if !step.is_finite() || step == 0.0 {
            return Err(ExecError::Runtime("步长不能为 0".to_string()));
        }
        let initial = ctx.read_input("initialState").await?;
        let tracks = initial.is_some()
            || ctx.has_output_edge("state")
            || ctx.has_output_edge("finalState");
        let state_box = LoopStateBox::new(tracks, initial.unwrap_or(Value::Null));

        ctx.begin_step("loop");
        let mut count = 0usize;
        let mut val = start;
        while if step > 0.0 { val < end } else { val > end } {
            count += 1;
            if count > 5000 {
                return Err(ExecError::Runtime("次数循环超过单次上限 (5000)".to_string()));
            }
            let mut iter_out = Map::new();
            iter_out.insert("index".to_string(), json!(val));
            if state_box.tracks() {
                iter_out.insert("state".to_string(), state_box.get());
            }
            if !ctx
                .run_loop_iteration("each", val as i64, iter_out, state_box.clone())
                .await?
            {
                break;
            }
            val += step;
        }
        ctx.finish_step("loop", None);
        ctx.begin_step("done");
        ctx.finish_step("done", None);
        let mut out = Map::new();
        if state_box.tracks() {
            let final_s = state_box.get();
            out.insert("state".to_string(), final_s.clone());
            out.insert("finalState".to_string(), final_s);
        }
        Ok(NodeOutcome::done(out))
    }
}

struct FlowLoopStateExec;
#[async_trait]
impl NodeExecutor for FlowLoopStateExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("update");
        let next = ctx.read_input("value").await?.unwrap_or(Value::Null);
        ctx.set_loop_state(next.clone())?;
        ctx.finish_step("update", None);
        let mut out = Map::new();
        out.insert("value".to_string(), next);
        Ok(NodeOutcome::done(out))
    }
}

struct FlowBreakExec;
#[async_trait]
impl NodeExecutor for FlowBreakExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("stop");
        ctx.finish_step("stop", None);
        Err(ExecError::LoopBreak)
    }
}

struct FlowPauseExec;
#[async_trait]
impl NodeExecutor for FlowPauseExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("collect");
        let data = ctx.read_input("data").await?;
        let note = ctx
            .read_input("note")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "请核查上游结果，确认无误后继续执行。".to_string());
        let data_type = ctx.port_type("in", "data");
        let editable = data.is_some()
            && matches!(
                data_type.as_deref(),
                Some("Text" | "Number" | "Boolean" | "JSON" | "Record" | "Record[]" | "XML")
            );
        ctx.finish_step(
            "collect",
            Some(if data.is_some() {
                "已捕获上游数据".to_string()
            } else {
                "无附加数据".to_string()
            }),
        );

        ctx.begin_step("review");
        let label = ctx
            .indexed
            .node
            .name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("人工核查")
            .to_string();
        let req = PauseRequest {
            allow_trigger_reply: true,
            is_workflow_pause: true,
            pause_id: Uuid::new_v4().to_string(),
            run_id: String::new(),
            node_id: ctx.indexed.node.id.clone(),
            node_label: label.clone(),
            activation_id: ctx.activation_id.clone(),
            loop_path: Vec::new(),
            reason: "gate".to_string(),
            title: format!("人工核查 · {}", label),
            note,
            data_preview: data.as_ref().map(preview_value).unwrap_or_default(),
            data: data.clone().unwrap_or(Value::Null),
            data_type,
            editable,
            has_reject_branch: ctx.has_output_edge("rejected"),
            questions: Vec::new(),
            subgraph_id: None,
        };
        let decision = ctx.pause(req).await?;
        ctx.finish_step(
            "review",
            Some(if decision.action == "reject" {
                "人工驳回".to_string()
            } else {
                "人工通过".to_string()
            }),
        );

        ctx.begin_step("proceed");
        ctx.finish_step("proceed", None);

        let mut out = Map::new();
        out.insert("comment".to_string(), Value::String(decision.comment.clone()));
        if decision.action == "reject" {
            if !ctx.has_output_edge("rejected") {
                return Err(ExecError::Runtime(format!(
                    "人工核查已驳回{}",
                    if decision.comment.is_empty() {
                        String::new()
                    } else {
                        format!("：{}", decision.comment)
                    }
                )));
            }
            if let Some(d) = data {
                out.insert("value".to_string(), d);
            }
            return Ok(NodeOutcome::action(out, Some("rejected")));
        }
        if let Some(final_val) = decision.override_value.or(data) {
            out.insert("value".to_string(), final_val);
        }
        Ok(NodeOutcome::action(out, Some("approved")))
    }
}

struct FlowSequenceExec;
#[async_trait]
impl NodeExecutor for FlowSequenceExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("seq");
        for exit in ["then0", "then1", "then2"] {
            if ctx.has_output_edge(exit) {
                ctx.dispatch_branch(exit).await?;
            }
        }
        ctx.finish_step("seq", None);
        Ok(NodeOutcome::action(Map::new(), None))
    }
}

struct FlowParallelExec;
#[async_trait]
impl NodeExecutor for FlowParallelExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let fail_fast = ctx
            .config_value("failureMode")
            .and_then(|v| v.as_str().map(|s| s != "settle-all"))
            .unwrap_or(true);
        let exits: Vec<String> = ["branch0", "branch1", "branch2"]
            .into_iter()
            .filter(|e| ctx.has_output_edge(e))
            .map(|e| e.to_string())
            .collect();
        ctx.begin_step("parallel");
        let outcome = if exits.is_empty() {
            crate::engine::ParallelOutcome {
                ok: true,
                errors: Vec::new(),
            }
        } else {
            ctx.run_parallel(exits.clone(), fail_fast).await?
        };
        ctx.finish_step(
            "parallel",
            Some(if outcome.ok {
                format!("{} 路全部完成", exits.len())
            } else {
                format!("失败 {} 路", outcome.errors.len())
            }),
        );
        ctx.begin_step("join");
        ctx.finish_step("join", None);
        if outcome.ok {
            let mut out = Map::new();
            out.insert("errors".to_string(), Value::Array(Vec::new()));
            return Ok(NodeOutcome::done(out));
        }
        let err_list: Vec<Value> = outcome
            .errors
            .iter()
            .map(|(ex, msg)| Value::String(format!("{}: {}", ex, msg)))
            .collect();
        let summary = outcome
            .errors
            .iter()
            .map(|(ex, msg)| format!("{}: {}", ex, msg))
            .collect::<Vec<_>>()
            .join("；");
        if ctx.has_output_edge("failed") {
            let mut out = Map::new();
            out.insert("errors".to_string(), Value::Array(err_list));
            out.insert("error".to_string(), Value::String(summary));
            return Ok(NodeOutcome::action(out, Some("failed")));
        }
        Err(ExecError::Runtime(format!("并行分支失败：{}", summary)))
    }
}

struct FlowDelayExec;
#[async_trait]
impl NodeExecutor for FlowDelayExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let ms = as_f64(ctx.read_input("ms").await?.as_ref(), 1000.0).max(0.0) as u64;
        ctx.begin_step("wait");
        ctx.sleep(ms).await?;
        ctx.finish_step("wait", Some(format!("{} ms", ms)));
        Ok(NodeOutcome::done(Map::new()))
    }
}

struct FlowRetryExec;
#[async_trait]
impl NodeExecutor for FlowRetryExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let max_attempts = (as_f64(ctx.read_input("maxAttempts").await?.as_ref(), 3.0) as i64)
            .clamp(1, 20);
        let delay_ms = as_f64(ctx.read_input("delayMs").await?.as_ref(), 500.0).max(0.0) as u64;
        ctx.begin_step("retry");
        let mut last_err = String::new();
        let mut succeeded = false;
        let mut final_attempt = 0;
        for attempt in 1..=max_attempts {
            final_attempt = attempt;
            let mut iter_out = Map::new();
            iter_out.insert("attempt".to_string(), json!(attempt));
            match ctx.try_branch("try", attempt, iter_out).await? {
                Ok(()) => {
                    succeeded = true;
                    break;
                }
                Err(msg) => {
                    last_err = msg;
                    ctx.log(&format!("第 {} 次尝试失败：{}", attempt, last_err), "warn");
                    if attempt < max_attempts && delay_ms > 0 {
                        ctx.sleep(delay_ms).await?;
                    }
                }
            }
        }
        ctx.finish_step("retry", None);
        if succeeded {
            let mut out = Map::new();
            out.insert("attempt".to_string(), json!(final_attempt));
            return Ok(NodeOutcome::done(out));
        }
        if ctx.has_output_edge("failed") {
            let mut out = Map::new();
            out.insert("attempt".to_string(), json!(final_attempt));
            out.insert("error".to_string(), Value::String(last_err));
            return Ok(NodeOutcome::action(out, Some("failed")));
        }
        Err(ExecError::Runtime(if last_err.is_empty() {
            "重试失败".to_string()
        } else {
            last_err
        }))
    }
}

struct FlowCatchExec;
#[async_trait]
impl NodeExecutor for FlowCatchExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("catch");
        let err = ctx.get_caught_error();
        ctx.finish_step("catch", None);
        let mut out = Map::new();
        out.insert("error".to_string(), Value::String(err));
        Ok(NodeOutcome::done(out))
    }
}

struct FlowSubgraphExec;
#[async_trait]
impl NodeExecutor for FlowSubgraphExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let sg_id = ctx
            .config_value("subgraphId")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        if sg_id.is_empty() {
            return Err(ExecError::Runtime("请先为「子蓝图调用」选择子蓝图 ID".to_string()));
        }
        let sg = ctx
            .document()
            .subgraphs
            .iter()
            .find(|s| s.id == sg_id)
            .cloned()
            .ok_or_else(|| ExecError::Runtime(format!("找不到子蓝图：{}", sg_id)))?;
        let mut inputs = Map::new();
        for p in &sg.inputs {
            if let Some(v) = ctx.read_input(&p.id).await? {
                inputs.insert(p.id.clone(), v);
            }
        }
        ctx.begin_step("call");
        let outputs = ctx.run_subgraph(&sg_id, inputs).await?;
        ctx.finish_step("call", Some(sg.name));
        Ok(NodeOutcome::done(outputs))
    }
}

const MAX_EXTERNAL_BLUEPRINT_DEPTH: usize = 5;

fn now_ms_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn value_to_object_map(val: Option<Value>) -> Result<Map<String, Value>, ExecError> {
    match val {
        None | Some(Value::Null) => Ok(Map::new()),
        Some(Value::Object(m)) => Ok(m),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Ok(Map::new());
            }
            match serde_json::from_str::<Value>(trimmed) {
                Ok(Value::Object(m)) => Ok(m),
                _ => Err(ExecError::Runtime(
                    "「调用外部蓝图」的 inputs 必须是 JSON 对象".to_string(),
                )),
            }
        }
        Some(_) => Err(ExecError::Runtime(
            "「调用外部蓝图」的 inputs 必须是 JSON 对象".to_string(),
        )),
    }
}

struct FlowCallBlueprintExec;
#[async_trait]
impl NodeExecutor for FlowCallBlueprintExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        if ctx.depth() >= MAX_EXTERNAL_BLUEPRINT_DEPTH {
            return Err(ExecError::Runtime(format!(
                "外部蓝图嵌套调用深度超过上限 ({})",
                MAX_EXTERNAL_BLUEPRINT_DEPTH
            )));
        }

        ctx.begin_step("load");
        let raw_path = ctx
            .read_input("path")
            .await?
            .or_else(|| ctx.config_value("path"))
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .unwrap_or_default();
        if raw_path.is_empty() {
            return Err(ExecError::Runtime(
                "请先为「调用外部蓝图」指定目标 .bp 路径".to_string(),
            ));
        }
        if !crate::is_blueprint_path(&raw_path) {
            return Err(ExecError::Runtime(format!(
                "「调用外部蓝图」只支持 .bp 文件，当前路径：{}",
                raw_path
            )));
        }

        let resolved = ctx.resolve_workspace_path(&raw_path, false)?;
        let canon = std::fs::canonicalize(&resolved).unwrap_or_else(|_| resolved.clone());
        if !crate::is_blueprint_path(&canon) {
            return Err(ExecError::Runtime(format!(
                "「调用外部蓝图」只支持 .bp 文件，当前路径：{}",
                raw_path
            )));
        }
        let mut next_active = ctx.active_blueprints().clone();
        if !next_active.insert(canon.clone()) {
            return Err(ExecError::Runtime(format!(
                "检测到外部蓝图循环调用：{}",
                raw_path
            )));
        }

        let raw_src = tokio::fs::read_to_string(&resolved).await.map_err(|e| {
            ExecError::Runtime(format!("无法读取外部蓝图 {}：{}", raw_path, e))
        })?;
        let cleaned = raw_src.strip_prefix('\u{feff}').unwrap_or(&raw_src);
        let reg = ctx.registry_arc();
        let child_doc =
            compile_blueprint_script(cleaned, &reg.specs, false).map_err(ExecError::Runtime)?;
        if !child_doc.nodes.iter().any(|n| n.type_id == "flow.start") {
            return Err(ExecError::Runtime(format!(
                "目标外部蓝图 {} 缺少可调用的手动入口（flow.start）",
                raw_path
            )));
        }

        let mut merged_inputs = value_to_object_map(ctx.config_value("inputs"))?;
        let dynamic_inputs = value_to_object_map(ctx.read_input("inputs").await?)?;
        for (k, v) in dynamic_inputs {
            merged_inputs.insert(k, v);
        }
        let mut coerced = Map::new();
        for pin in &child_doc.inputs {
            if let Some(v) = merged_inputs.get(&pin.id) {
                coerced.insert(
                    pin.id.clone(),
                    crate::agent_tools::coerce_blueprint_input_value(pin, v),
                );
            }
        }

        let child_name = if child_doc.name.trim().is_empty() {
            resolved
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&raw_path)
                .to_string()
        } else {
            child_doc.name.clone()
        };
        ctx.finish_step("load", Some(child_name.clone()));

        let pause_policy = ctx
            .config_value("pausePolicy")
            .and_then(|v| v.as_str().map(|s| s.trim().to_ascii_lowercase()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "inherit".to_string());
        let pause_comment = ctx
            .config_value("pauseComment")
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        let fail_on_child_failures = ctx
            .config_value("failOnChildFailures")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let parent_pause = ctx.pause_handler();
        let child_pause: Option<PauseHandler> = match pause_policy.as_str() {
            "approve" | "reject" | "fail" => {
                let policy_owned = pause_policy.clone();
                let comment_owned = pause_comment.clone();
                let child_name_owned = child_name.clone();
                Some(Arc::new(move |req: PauseRequest| {
                    let policy = policy_owned.clone();
                    let comment = comment_owned.clone();
                    let cname = child_name_owned.clone();
                    let parent = parent_pause.clone();
                    Box::pin(async move {
                        if req.is_workflow_pause {
                            match policy.as_str() {
                                "approve" => {
                                    return Ok(ResumeDecision {
                                        pause_id: req.pause_id,
                                        action: "resume".to_string(),
                                        comment,
                                        ..Default::default()
                                    });
                                }
                                "reject" => {
                                    return Ok(ResumeDecision {
                                        pause_id: req.pause_id,
                                        action: "reject".to_string(),
                                        comment,
                                        ..Default::default()
                                    });
                                }
                                _ => {
                                    return Err(format!(
                                        "外部蓝图「{}」触发人工核查「{}」，但 pausePolicy=fail 禁止暂停",
                                        cname, req.title
                                    ));
                                }
                            }
                        }
                        if let Some(h) = parent {
                            h(req).await
                        } else {
                            Err(format!(
                                "外部蓝图「{}」触发「{}」，当前运行环境未提供暂停处理器",
                                cname, req.title
                            ))
                        }
                    })
                }))
            }
            _ => parent_pause,
        };

        let call_id = Uuid::new_v4().to_string();
        let file_str = canon.to_string_lossy().to_string();
        let started_ms = now_ms_u64();
        let started_inst = Instant::now();

        let mut start_ev = Map::new();
        start_ev.insert("type".into(), json!("child-run-start"));
        start_ev.insert("callId".into(), json!(call_id));
        start_ev.insert("parentNodeId".into(), json!(ctx.indexed.node.id));
        start_ev.insert("parentActivationId".into(), json!(ctx.activation_id));
        if let Some(sg) = ctx.subgraph_id() {
            start_ev.insert("parentScopeId".into(), json!(sg));
        }
        if let Some(pcid) = ctx.call_id() {
            start_ev.insert("parentCallId".into(), json!(pcid));
        }
        start_ev.insert("targetKind".into(), json!("blueprint"));
        start_ev.insert("name".into(), json!(child_name));
        start_ev.insert("file".into(), json!(file_str));
        start_ev.insert("relPath".into(), json!(raw_path));
        start_ev.insert("inputs".into(), Value::Object(coerced.clone()));
        start_ev.insert(
            "graphSnapshot".into(),
            serde_json::to_value(&child_doc).unwrap_or(Value::Null),
        );
        start_ev.insert("totalNodes".into(), json!(child_doc.nodes.len()));
        start_ev.insert("startedAt".into(), json!(started_ms));
        ctx.emit_raw_event(start_ev);

        ctx.begin_step("run");
        ctx.trace(
            "tool",
            &format!("调用外部蓝图 · {}", child_name),
            Some("running"),
            Some(&raw_path),
            None,
            Some(json!({
                "callId": call_id,
                "targetKind": "blueprint",
                "file": file_str,
                "relPath": raw_path,
                "name": child_name,
            })),
        );

        let child_outcome = Box::pin(run_blueprint(
            &child_doc,
            reg,
            RunOptions {
                run_id: ctx.run_id().to_string(),
                workspace: resolved.parent().map(Path::to_path_buf),
                imported_files: ctx.imported_files().to_vec(),
                demo: ctx.is_demo(),
                workflow_inputs: coerced,
                exec_env_allowlist: ctx.exec_env_allowlist().to_vec(),
                ai_providers: ctx.ai_providers_map().clone(),
                ai_agents: ctx.ai_agents_map().clone(),
                ai_skills: ctx.ai_skills().clone(),
                ai_mcp_servers: ctx.ai_mcp_servers().clone(),
                call_id: Some(call_id.clone()),
                depth: ctx.depth() + 1,
                active_blueprints: next_active,
                cancel: ctx.cancel_token(),
                on_event: ctx.on_event_sink(),
                pause_handler: child_pause,
                ..Default::default()
            },
        ))
        .await;

        let elapsed_ms = started_inst.elapsed().as_millis() as u64;
        let finished_ms = now_ms_u64();

        match child_outcome {
            Ok(res) => {
                let child_failed = fail_on_child_failures && !res.failures.is_empty();
                let err_msg = if child_failed {
                    let first_msg = res
                        .failures
                        .first()
                        .and_then(|v| v.get("message").and_then(Value::as_str))
                        .unwrap_or("子节点执行失败");
                    format!(
                        "外部蓝图「{}」存在 {} 项失败：{}",
                        child_name,
                        res.failures.len(),
                        first_msg
                    )
                } else {
                    String::new()
                };

                let mut end_ev = Map::new();
                end_ev.insert("type".into(), json!("child-run-end"));
                end_ev.insert("callId".into(), json!(call_id));
                end_ev.insert(
                    "phase".into(),
                    json!(if child_failed { "failed" } else { "completed" }),
                );
                end_ev.insert("durationMs".into(), json!(elapsed_ms));
                end_ev.insert("outputs".into(), Value::Object(res.workflow_outputs.clone()));
                if !err_msg.is_empty() {
                    end_ev.insert("error".into(), json!(err_msg));
                }
                end_ev.insert("finishedAt".into(), json!(finished_ms));
                ctx.emit_raw_event(end_ev);

                if child_failed {
                    ctx.trace(
                        "tool",
                        &format!("外部蓝图失败 · {}", child_name),
                        Some("failed"),
                        Some(&err_msg),
                        None,
                        Some(json!({
                            "callId": call_id,
                            "targetKind": "blueprint",
                            "file": file_str,
                            "relPath": raw_path,
                            "name": child_name,
                            "failures": res.failures,
                        })),
                    );
                    return Err(ExecError::Runtime(err_msg));
                }

                let status = res
                    .workflow_outputs
                    .get("status")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        if res.failures.is_empty() {
                            "completed".to_string()
                        } else {
                            "completed_with_failures".to_string()
                        }
                    });
                ctx.finish_step("run", Some(format!("{} ({})", child_name, status)));
                ctx.trace(
                    "tool",
                    &format!("外部蓝图完成 · {}", child_name),
                    Some("completed"),
                    Some(&status),
                    None,
                    Some(json!({
                        "callId": call_id,
                        "targetKind": "blueprint",
                        "file": file_str,
                        "relPath": raw_path,
                        "name": child_name,
                        "status": status,
                    })),
                );
                let mut out = Map::new();
                out.insert("outputs".to_string(), Value::Object(res.workflow_outputs));
                out.insert("status".to_string(), Value::String(status));
                out.insert("failures".to_string(), Value::Array(res.failures));
                out.insert("error".to_string(), Value::String(String::new()));
                Ok(NodeOutcome::done(out))
            }
            Err(err) => {
                let msg = err.message();
                let mut end_ev = Map::new();
                end_ev.insert("type".into(), json!("child-run-end"));
                end_ev.insert("callId".into(), json!(call_id));
                end_ev.insert(
                    "phase".into(),
                    json!(if matches!(err, ExecError::Cancelled) {
                        "stopped"
                    } else {
                        "failed"
                    }),
                );
                end_ev.insert("durationMs".into(), json!(elapsed_ms));
                end_ev.insert("error".into(), json!(msg));
                end_ev.insert("finishedAt".into(), json!(finished_ms));
                ctx.emit_raw_event(end_ev);

                ctx.trace(
                    "tool",
                    &format!("外部蓝图异常 · {}", child_name),
                    Some("failed"),
                    Some(&msg),
                    None,
                    Some(json!({
                        "callId": call_id,
                        "targetKind": "blueprint",
                        "file": file_str,
                        "relPath": raw_path,
                        "name": child_name,
                    })),
                );
                Err(err)
            }
        }
    }
}

struct SubgraphInputExec;
#[async_trait]
impl NodeExecutor for SubgraphInputExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("enter");
        let outputs = ctx.subgraph_inputs();
        ctx.finish_step("enter", None);
        Ok(NodeOutcome::done(outputs))
    }
}

struct SubgraphOutputExec;
#[async_trait]
impl NodeExecutor for SubgraphOutputExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("exit");
        let mut outputs = Map::new();
        if let Some(sg) = ctx.active_subgraph().cloned() {
            for p in sg.outputs {
                if let Some(v) = ctx.read_input(&p.id).await? {
                    outputs.insert(p.id, v);
                }
            }
        }
        ctx.set_subgraph_outputs(outputs);
        ctx.finish_step("exit", None);
        Ok(NodeOutcome::action(Map::new(), None))
    }
}

// --- Variables & Data Executors ---

struct VarGetExec;
#[async_trait]
impl NodeExecutor for VarGetExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("read");
        let vid = ctx
            .config_value("variableId")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        let val = ctx.get_variable(&vid)?;
        ctx.finish_step("read", None);
        let mut out = Map::new();
        out.insert("value".to_string(), val);
        Ok(NodeOutcome::pure(out))
    }
}

struct VarSetExec;
#[async_trait]
impl NodeExecutor for VarSetExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("write");
        let vid = ctx
            .config_value("variableId")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        let val = ctx.read_input("value").await?.unwrap_or(Value::Null);
        ctx.set_variable(&vid, val.clone())?;
        ctx.finish_step("write", None);
        let mut out = Map::new();
        out.insert("value".to_string(), val);
        Ok(NodeOutcome::done(out))
    }
}

struct DataTextExec;
#[async_trait]
impl NodeExecutor for DataTextExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("value");
        let text = stringify_inline(ctx.config_value("text").as_ref());
        ctx.finish_step("value", Some(format!("{} 字符", text.chars().count())));
        let mut out = Map::new();
        out.insert("text".to_string(), Value::String(text));
        Ok(NodeOutcome::pure(out))
    }
}

struct DataNumberExec;
#[async_trait]
impl NodeExecutor for DataNumberExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("value");
        let num = as_f64(ctx.config_value("value").as_ref(), 0.0);
        if !num.is_finite() {
            return Err(ExecError::Runtime("请输入有效数值".to_string()));
        }
        ctx.finish_step("value", Some(num.to_string()));
        let mut out = Map::new();
        out.insert("value".to_string(), json!(num));
        Ok(NodeOutcome::pure(out))
    }
}

struct DataBooleanExec;
#[async_trait]
impl NodeExecutor for DataBooleanExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("value");
        let b = as_bool(ctx.config_value("value").as_ref(), true);
        ctx.finish_step("value", Some(if b { "成立" } else { "不成立" }.to_string()));
        let mut out = Map::new();
        out.insert("value".to_string(), Value::Bool(b));
        Ok(NodeOutcome::pure(out))
    }
}

struct DataAddExec;
#[async_trait]
impl NodeExecutor for DataAddExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("read");
        let a = as_f64(ctx.read_input("a").await?.as_ref(), 0.0);
        let b = as_f64(ctx.read_input("b").await?.as_ref(), 0.0);
        ctx.finish_step("read", None);
        ctx.begin_step("add");
        let op = ctx
            .config_value("op")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "+".to_string());
        let val = match op.as_str() {
            "+" => a + b,
            "-" => a - b,
            "*" => a * b,
            "/" => {
                if b == 0.0 {
                    return Err(ExecError::Runtime("除数不能为 0".to_string()));
                }
                a / b
            }
            "%" => {
                if b == 0.0 {
                    return Err(ExecError::Runtime("取模除数不能为 0".to_string()));
                }
                a % b
            }
            "min" => a.min(b),
            "max" => a.max(b),
            other => return Err(ExecError::Runtime(format!("不支持的运算符：{}", other))),
        };
        ctx.finish_step("add", Some(val.to_string()));
        let mut out = Map::new();
        out.insert("value".to_string(), json!(val));
        Ok(NodeOutcome::pure(out))
    }
}

struct DataGreaterExec;
#[async_trait]
impl NodeExecutor for DataGreaterExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("compare");
        let a = as_f64(ctx.read_input("a").await?.as_ref(), 0.0);
        let b = as_f64(ctx.read_input("b").await?.as_ref(), 0.0);
        let op = ctx
            .config_value("op")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| ">".to_string());
        let res = match op.as_str() {
            ">" => a > b,
            ">=" => a >= b,
            "<" => a < b,
            "<=" => a <= b,
            "==" => (a - b).abs() == 0.0,
            "!=" => (a - b).abs() != 0.0,
            other => return Err(ExecError::Runtime(format!("不支持的比较方式：{}", other))),
        };
        ctx.finish_step("compare", Some(if res { "成立" } else { "不成立" }.to_string()));
        let mut out = Map::new();
        out.insert("value".to_string(), Value::Bool(res));
        Ok(NodeOutcome::pure(out))
    }
}

struct DataListExec;
#[async_trait]
impl NodeExecutor for DataListExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("read");
        let items = match ctx.read_input("images").await? {
            Some(Value::Array(arr)) => arr,
            _ => Vec::new(),
        };
        ctx.finish_step("read", None);
        ctx.begin_step("list");
        ctx.finish_step("list", Some(format!("{} 项", items.len())));
        let mut out = Map::new();
        out.insert("items".to_string(), Value::Array(items));
        Ok(NodeOutcome::pure(out))
    }
}

struct DataConvertExec;
#[async_trait]
impl NodeExecutor for DataConvertExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("convert");
        let val = ctx.read_input("value").await?;
        let text = stringify_inline(val.as_ref());
        let number = as_f64(val.as_ref(), 0.0);
        let boolean = as_bool(val.as_ref(), false);
        ctx.finish_step("convert", None);
        let mut out = Map::new();
        out.insert("text".to_string(), Value::String(text));
        out.insert("number".to_string(), json!(number));
        out.insert("boolean".to_string(), Value::Bool(boolean));
        Ok(NodeOutcome::pure(out))
    }
}

// --- Text & JSON Executors ---

struct TextTemplateExec;
#[async_trait]
impl NodeExecutor for TextTemplateExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("render");
        let tpl = stringify_inline(ctx.read_input("template").await?.as_ref());
        let mut vars = Map::new();
        if let Some(v) = ctx.read_input("a").await? {
            vars.insert("a".to_string(), v);
        }
        if let Some(v) = ctx.read_input("b").await? {
            vars.insert("b".to_string(), v);
        }
        let custom_pins = ctx.indexed.node.custom.clone();
        for p in custom_pins {
            if let Some(v) = ctx.read_input(&p.id).await? {
                vars.insert(p.id.clone(), v.clone());
                if !p.label.is_empty() {
                    vars.insert(p.label, v);
                }
            }
        }
        let root_val = Value::Object(vars.clone());
        let re = regex::Regex::new(r"\{\{\s*([^}]+?)\s*\}\}").unwrap();
        let rendered = re
            .replace_all(&tpl, |caps: &regex::Captures| {
                let key = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                if let Some(v) = vars.get(key) {
                    return stringify_inline(Some(v));
                }
                if let Some(v) = lookup_path(&root_val, key) {
                    return stringify_inline(Some(v));
                }
                caps.get(0).map(|m| m.as_str()).unwrap_or("").to_string()
            })
            .into_owned();
        ctx.finish_step("render", Some(format!("{} 字符", rendered.chars().count())));
        let mut out = Map::new();
        out.insert("text".to_string(), Value::String(rendered));
        Ok(NodeOutcome::pure(out))
    }
}

struct TextRegexExec;
#[async_trait]
impl NodeExecutor for TextRegexExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("regex");
        let input = stringify_inline(ctx.read_input("text").await?.as_ref());
        let pattern = stringify_inline(ctx.read_input("pattern").await?.as_ref());
        if pattern.is_empty() {
            return Err(ExecError::Runtime("请填写正则表达式".to_string()));
        }
        let flags = stringify_inline(ctx.config_value("flags").as_ref());
        let mode = ctx
            .config_value("mode")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "extract".to_string());
        let re = RegexBuilder::new(&pattern)
            .case_insensitive(flags.contains('i'))
            .multi_line(flags.contains('m'))
            .dot_matches_new_line(flags.contains('s'))
            .build()
            .map_err(|e| ExecError::Runtime(format!("正则表达式无效：{}", e)))?;

        let matches: Vec<Value> = re
            .captures_iter(&input)
            .map(|c| {
                let s = c
                    .get(1)
                    .or_else(|| c.get(0))
                    .map(|m| m.as_str())
                    .unwrap_or("");
                Value::String(s.to_string())
            })
            .collect();
        let matched = !matches.is_empty();
        let result = if mode == "replace" {
            let replacement = stringify_inline(ctx.read_input("replacement").await?.as_ref());
            if flags.contains('g') {
                re.replace_all(&input, replacement.as_str()).into_owned()
            } else {
                re.replace(&input, replacement.as_str()).into_owned()
            }
        } else {
            matches
                .first()
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        };
        ctx.finish_step(
            "regex",
            Some(if matched {
                format!("匹配 {} 处", matches.len())
            } else {
                "未匹配".to_string()
            }),
        );
        let mut out = Map::new();
        out.insert("matched".to_string(), Value::Bool(matched));
        out.insert("result".to_string(), Value::String(result));
        out.insert("matches".to_string(), Value::Array(matches));
        Ok(NodeOutcome::pure(out))
    }
}

struct TextSplitExec;
#[async_trait]
impl NodeExecutor for TextSplitExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("split");
        let text = stringify_inline(ctx.read_input("text").await?.as_ref());
        let sep_raw = ctx
            .read_input("separator")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "\\n".to_string());
        let sep = unescape_sep(&sep_raw);
        let trim = as_bool(ctx.config_value("trim").as_ref(), true);
        let items: Vec<Value> = text
            .split(&sep)
            .filter_map(|part| {
                if trim {
                    let t = part.trim();
                    if t.is_empty() {
                        None
                    } else {
                        Some(Value::String(t.to_string()))
                    }
                } else {
                    Some(Value::String(part.to_string()))
                }
            })
            .collect();
        ctx.finish_step("split", Some(format!("{} 项", items.len())));
        let mut out = Map::new();
        out.insert("items".to_string(), Value::Array(items));
        Ok(NodeOutcome::pure(out))
    }
}

struct TextJoinExec;
#[async_trait]
impl NodeExecutor for TextJoinExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("join");
        let items = match ctx.read_input("items").await? {
            Some(Value::Array(arr)) => arr,
            _ => Vec::new(),
        };
        let sep_raw = ctx
            .read_input("separator")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "\\n".to_string());
        let sep = unescape_sep(&sep_raw);
        let joined = items
            .iter()
            .map(|v| stringify_inline(Some(v)))
            .collect::<Vec<_>>()
            .join(&sep);
        ctx.finish_step("join", Some(format!("{} 字符", joined.chars().count())));
        let mut out = Map::new();
        out.insert("text".to_string(), Value::String(joined));
        Ok(NodeOutcome::pure(out))
    }
}

struct JsonGetExec;
#[async_trait]
impl NodeExecutor for JsonGetExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("get");
        let mut src = ctx.read_input("source").await?.unwrap_or(Value::Null);
        if let Value::String(ref s) = src {
            let stripped = strip_fence(s);
            if stripped.starts_with('{') || stripped.starts_with('[') {
                if let Ok(parsed) = serde_json::from_str::<Value>(&stripped) {
                    src = parsed;
                }
            }
        }
        let path_expr = stringify_inline(ctx.read_input("path").await?.as_ref());
        let found_val = lookup_path(&src, &path_expr).cloned();
        let found = found_val.is_some();
        ctx.finish_step("get", Some(if found { "已提取" } else { "未找到" }.to_string()));
        let mut out = Map::new();
        out.insert("found".to_string(), Value::Bool(found));
        out.insert(
            "text".to_string(),
            Value::String(if found {
                stringify_inline(found_val.as_ref())
            } else {
                String::new()
            }),
        );
        if let Some(ref v) = found_val {
            out.insert("value".to_string(), v.clone());
            if let Some(n) = match v {
                Value::Number(num) => num.as_f64(),
                Value::String(s) if !s.trim().is_empty() => s.trim().parse::<f64>().ok(),
                _ => None,
            } {
                if n.is_finite() {
                    out.insert("number".to_string(), json!(n));
                }
            }
        }
        Ok(NodeOutcome::pure(out))
    }
}

struct JsonParseExec;
#[async_trait]
impl NodeExecutor for JsonParseExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("parse");
        let raw = ctx
            .read_input("text")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "{}".to_string());
        let parsed: Value = serde_json::from_str(&strip_fence(&raw))
            .map_err(|e| ExecError::Runtime(format!("JSON 解析失败：{}", e)))?;
        ctx.finish_step("parse", None);
        let mut out = Map::new();
        out.insert("document".to_string(), parsed);
        Ok(NodeOutcome::pure(out))
    }
}

struct JsonStringifyExec;
#[async_trait]
impl NodeExecutor for JsonStringifyExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("encode");
        let val = ctx.read_input("value").await?.unwrap_or(Value::Null);
        let pretty = as_bool(ctx.config_value("pretty").as_ref(), true);
        let text = if pretty {
            serde_json::to_string_pretty(&val)
        } else {
            serde_json::to_string(&val)
        }
        .map_err(|e| ExecError::Runtime(e.to_string()))?;
        ctx.finish_step("encode", Some(format!("{} 字符", text.chars().count())));
        let mut out = Map::new();
        out.insert("text".to_string(), Value::String(text));
        Ok(NodeOutcome::pure(out))
    }
}

// --- File Executors ---

struct FileReadExec;
#[async_trait]
impl NodeExecutor for FileReadExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("read");
        let p = stringify_inline(ctx.read_input("path").await?.as_ref());
        let text = ctx.read_workspace_text(&p).await?;
        ctx.finish_step("read", Some(format!("{} 字符", text.chars().count())));
        let mut out = Map::new();
        out.insert("text".to_string(), Value::String(text));
        Ok(NodeOutcome::done(out))
    }
}

struct FileWriteExec;
#[async_trait]
impl NodeExecutor for FileWriteExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("input");
        let text = match ctx.read_input("text").await? {
            Some(Value::String(s)) => s,
            _ => return Err(ExecError::Runtime("写入文本需要连接文本输入".to_string())),
        };
        ctx.finish_step("input", Some(format!("{} 字符", text.chars().count())));
        let p = ctx
            .read_input("filename")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "compare-report.md".to_string());
        ctx.begin_step("write");
        ctx.write_workspace_text(&p, &text).await?;
        ctx.log(
            &format!("写入文本{} · {}", if ctx.is_demo() { "（演示）" } else { "" }, p),
            "info",
        );
        ctx.finish_step("write", Some(p));
        Ok(NodeOutcome::done(Map::new()))
    }
}

struct FileJsonExec;
#[async_trait]
impl NodeExecutor for FileJsonExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let allow_missing = as_bool(ctx.config_value("allowMissing").as_ref(), false);
        ctx.begin_step("read");
        let p = stringify_inline(ctx.read_input("path").await?.as_ref());
        let doc = match ctx.read_workspace_text(&p).await {
            Ok(raw) => {
                let cleaned = raw.trim_start_matches('\u{feff}');
                serde_json::from_str::<Value>(cleaned)
                    .map_err(|e| ExecError::Runtime(format!("JSON 解析失败：{}", e)))?
            }
            Err(ExecError::Runtime(msg)) if allow_missing && msg.starts_with("ENOENT:") => {
                ctx.log(&format!("JSON 文件尚不存在，返回空对象 {{}} · {}", p), "info");
                json!({})
            }
            Err(e) => return Err(e),
        };
        ctx.finish_step("read", None);
        let mut out = Map::new();
        out.insert("document".to_string(), doc);
        Ok(NodeOutcome::done(out))
    }
}

struct FileWriteJsonExec;
#[async_trait]
impl NodeExecutor for FileWriteJsonExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let doc = ctx.read_input("document").await?.unwrap_or(Value::Null);
        let p = ctx
            .read_input("path")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "output.json".to_string());
        ctx.begin_step("write");
        let text = serde_json::to_string_pretty(&doc).map_err(|e| ExecError::Runtime(e.to_string()))?;
        ctx.write_workspace_text(&p, &text).await?;
        ctx.log(
            &format!("写入 JSON{} · {}", if ctx.is_demo() { "（演示）" } else { "" }, p),
            "info",
        );
        ctx.finish_step("write", Some(p));
        Ok(NodeOutcome::done(Map::new()))
    }
}

pub fn create_builtin_registry() -> CoreRegistry {
    let mut reg = CoreRegistry::new();

    // Flow control
    let mut start = spec(
        "flow.start",
        "开始",
        NodeMode::Action,
        vec![],
        vec![exec_done()],
        vec![StepSpec::new("init", "初始化"), StepSpec::new("dispatch", "发出执行信号")],
    );
    start.entry = true;
    start.workflow_role = Some("input".to_string());
    reg.register(start, Arc::new(FlowStartExec));

    let mut wf_out = spec(
        "flow.output",
        "蓝图输出",
        NodeMode::Action,
        vec![exec_in()],
        vec![],
        vec![StepSpec::new("exit", "返回蓝图输出")],
    );
    wf_out.workflow_role = Some("output".to_string());
    reg.register(wf_out, Arc::new(FlowOutputExec));

    let mut flow_if = spec(
        "flow.if",
        "条件分支",
        NodeMode::Action,
        vec![exec_in(), PortSpec::new("value", "条件", "Boolean")],
        vec![PortSpec::new("true", "成立", "Exec"), PortSpec::new("false", "不成立", "Exec")],
        vec![StepSpec::new("condition", "读取条件"), StepSpec::new("branch", "选择出口")],
    );
    flow_if.defaults.insert("value".to_string(), Value::Bool(false));
    reg.register(flow_if, Arc::new(FlowIfExec));

    let mut foreach = spec(
        "flow.foreach",
        "ForEach 循环",
        NodeMode::Control,
        vec![
            exec_in(),
            PortSpec::new("items", "列表", "T[]"),
            PortSpec::new("initialState", "初始状态", "Any"),
        ],
        vec![
            PortSpec::new("each", "每一项", "Exec"),
            exec_done(),
            PortSpec::new("item", "当前项", "T"),
            PortSpec::new("index", "索引", "Number"),
            PortSpec::new("state", "当前状态", "Any"),
            PortSpec::new("finalState", "最终状态", "Any"),
            PortSpec::new("failedItems", "失败项列表", "T[]"),
            PortSpec::new("failedIndices", "失败索引", "Number[]"),
            PortSpec::new("failedCount", "失败数量", "Number"),
            PortSpec::new("errors", "错误列表", "Text[]"),
        ],
        vec![
            StepSpec::new("input", "读取列表"),
            StepSpec::new("loop", "执行循环项"),
            StepSpec::new("done", "结束循环"),
        ],
    );
    foreach.defaults.insert("concurrency".to_string(), json!(1));
    foreach.defaults.insert("continueOnError".to_string(), Value::Bool(false));
    reg.register(foreach, Arc::new(FlowForEachExec));

    let mut for_range = spec(
        "flow.for-range",
        "次数循环",
        NodeMode::Control,
        vec![
            exec_in(),
            PortSpec::new("start", "起始", "Number"),
            PortSpec::new("end", "结束(不含)", "Number"),
            PortSpec::new("step", "步长", "Number"),
            PortSpec::new("initialState", "初始状态", "Any"),
        ],
        vec![
            PortSpec::new("each", "每次", "Exec"),
            exec_done(),
            PortSpec::new("index", "当前值", "Number"),
            PortSpec::new("state", "当前状态", "Any"),
            PortSpec::new("finalState", "最终状态", "Any"),
        ],
        vec![StepSpec::new("loop", "按范围循环"), StepSpec::new("done", "结束循环")],
    );
    for_range.defaults.insert("start".to_string(), json!(0));
    for_range.defaults.insert("end".to_string(), json!(5));
    for_range.defaults.insert("step".to_string(), json!(1));
    reg.register(for_range, Arc::new(FlowForRangeExec));

    reg.register(
        spec(
            "flow.loop-state",
            "更新循环状态",
            NodeMode::Control,
            vec![exec_in(), PortSpec::new("value", "新状态", "Any")],
            vec![exec_done(), PortSpec::new("value", "新状态", "Any")],
            vec![StepSpec::new("update", "更新当前循环状态")],
        ),
        Arc::new(FlowLoopStateExec),
    );

    reg.register(
        spec(
            "flow.break",
            "Break",
            NodeMode::Control,
            vec![exec_in()],
            vec![],
            vec![StepSpec::new("stop", "结束当前循环")],
        ),
        Arc::new(FlowBreakExec),
    );

    reg.register(
        spec(
            "flow.pause",
            "人工核查",
            NodeMode::Action,
            vec![
                exec_in(),
                PortSpec::new("data", "核查数据", "T"),
                PortSpec::new("note", "核查说明", "Text"),
            ],
            vec![
                PortSpec::new("approved", "通过", "Exec"),
                PortSpec::new("rejected", "驳回", "Exec"),
                PortSpec::new("value", "核查数据", "T"),
                PortSpec::new("comment", "核查备注", "Text"),
            ],
            vec![
                StepSpec::new("collect", "收集核查数据"),
                StepSpec::new("review", "等待人工确认"),
                StepSpec::new("proceed", "恢复流转"),
            ],
        ),
        Arc::new(FlowPauseExec),
    );

    reg.register(
        spec(
            "flow.sequence",
            "顺序执行",
            NodeMode::Control,
            vec![exec_in()],
            vec![
                PortSpec::new("then0", "步骤 1", "Exec"),
                PortSpec::new("then1", "步骤 2", "Exec"),
                PortSpec::new("then2", "步骤 3", "Exec"),
            ],
            vec![StepSpec::new("seq", "按顺序触发分支")],
        ),
        Arc::new(FlowSequenceExec),
    );

    let mut parallel = spec(
        "flow.parallel",
        "并行执行",
        NodeMode::Control,
        vec![exec_in()],
        vec![
            PortSpec::new("branch0", "并行 1", "Exec"),
            PortSpec::new("branch1", "并行 2", "Exec"),
            PortSpec::new("branch2", "并行 3", "Exec"),
            PortSpec::new("done", "汇合完成", "Exec"),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("errors", "错误列表", "Text[]"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("parallel", "并发执行各分支"), StepSpec::new("join", "汇合结果")],
    );
    parallel.defaults.insert("failureMode".to_string(), json!("fail-fast"));
    reg.register(parallel, Arc::new(FlowParallelExec));

    let mut delay = spec(
        "flow.delay",
        "延时等待",
        NodeMode::Action,
        vec![exec_in(), PortSpec::new("ms", "毫秒", "Number")],
        vec![exec_done()],
        vec![StepSpec::new("wait", "等待延时")],
    );
    delay.defaults.insert("ms".to_string(), json!(1000));
    reg.register(delay, Arc::new(FlowDelayExec));

    let mut retry = spec(
        "flow.retry",
        "失败重试",
        NodeMode::Control,
        vec![
            exec_in(),
            PortSpec::new("maxAttempts", "最大次数", "Number"),
            PortSpec::new("delayMs", "间隔(ms)", "Number"),
        ],
        vec![
            PortSpec::new("try", "尝试执行", "Exec"),
            exec_done(),
            PortSpec::new("failed", "最终失败", "Exec"),
            PortSpec::new("attempt", "当前次数", "Number"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("retry", "尝试执行与重试")],
    );
    retry.defaults.insert("maxAttempts".to_string(), json!(3));
    retry.defaults.insert("delayMs".to_string(), json!(500));
    reg.register(retry, Arc::new(FlowRetryExec));

    reg.register(
        spec(
            "flow.catch",
            "捕获异常",
            NodeMode::Action,
            vec![exec_in()],
            vec![exec_done(), PortSpec::new("error", "错误信息", "Text")],
            vec![StepSpec::new("catch", "捕获失败分支错误")],
        ),
        Arc::new(FlowCatchExec),
    );

    let mut sg_call = spec(
        "flow.subgraph",
        "子蓝图调用",
        NodeMode::Action,
        vec![exec_in()],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("call", "执行子蓝图")],
    );
    sg_call.subgraph_role = Some("call".to_string());
    reg.register(sg_call, Arc::new(FlowSubgraphExec));

    let mut bp_call = spec(
        "flow.call-blueprint",
        "调用外部蓝图",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("path", "蓝图路径", "Text"),
            PortSpec::new("inputs", "入参对象", "JSON"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("outputs", "输出对象", "JSON"),
            PortSpec::new("status", "状态", "Text"),
            PortSpec::new("failures", "失败明细", "JSON"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![
            StepSpec::new("load", "加载并编译目标蓝图"),
            StepSpec::new("run", "执行外部蓝图"),
        ],
    );
    bp_call.defaults.insert("path".to_string(), json!(""));
    bp_call.defaults.insert("inputs".to_string(), json!({}));
    bp_call
        .defaults
        .insert("pausePolicy".to_string(), json!("inherit"));
    bp_call
        .defaults
        .insert("pauseComment".to_string(), json!(""));
    bp_call
        .defaults
        .insert("failOnChildFailures".to_string(), json!(true));
    bp_call.audit_tier = Some("unknown".to_string());
    reg.register(bp_call, Arc::new(FlowCallBlueprintExec));

    let mut sg_in = spec(
        "subgraph.input",
        "子蓝图输入",
        NodeMode::Action,
        vec![],
        vec![exec_done()],
        vec![StepSpec::new("enter", "接收子蓝图输入")],
    );
    sg_in.entry = true;
    sg_in.subgraph_role = Some("input".to_string());
    reg.register(sg_in, Arc::new(SubgraphInputExec));

    let mut sg_out = spec(
        "subgraph.output",
        "子蓝图输出",
        NodeMode::Action,
        vec![exec_in()],
        vec![],
        vec![StepSpec::new("exit", "返回子蓝图输出")],
    );
    sg_out.subgraph_role = Some("output".to_string());
    reg.register(sg_out, Arc::new(SubgraphOutputExec));

    // Variables
    let mut vget = spec(
        "data.variable.get",
        "取值",
        NodeMode::Pure,
        vec![],
        vec![],
        vec![StepSpec::new("read", "读取变量")],
    );
    vget.variable_access = Some("get".to_string());
    reg.register(vget, Arc::new(VarGetExec));

    let mut vset = spec(
        "data.variable.set",
        "赋值",
        NodeMode::Action,
        vec![exec_in()],
        vec![exec_done()],
        vec![StepSpec::new("write", "更新变量")],
    );
    vset.variable_access = Some("set".to_string());
    reg.register(vset, Arc::new(VarSetExec));

    // Data & literals
    reg.register(
        spec(
            "data.text",
            "文本 / 提示词",
            NodeMode::Pure,
            vec![],
            vec![PortSpec::new("text", "文本", "Text")],
            vec![StepSpec::new("value", "输出文本")],
        ),
        Arc::new(DataTextExec),
    );
    reg.register(
        spec(
            "data.number",
            "数值",
            NodeMode::Pure,
            vec![],
            vec![PortSpec::new("value", "数值", "Number")],
            vec![StepSpec::new("value", "输出数值")],
        ),
        Arc::new(DataNumberExec),
    );
    reg.register(
        spec(
            "data.boolean",
            "布尔值",
            NodeMode::Pure,
            vec![],
            vec![PortSpec::new("value", "布尔", "Boolean")],
            vec![StepSpec::new("value", "输出布尔值")],
        ),
        Arc::new(DataBooleanExec),
    );

    let mut add = spec(
        "data.add",
        "二元运算",
        NodeMode::Pure,
        vec![PortSpec::new("a", "A", "Number"), PortSpec::new("b", "B", "Number")],
        vec![PortSpec::new("value", "结果", "Number")],
        vec![StepSpec::new("read", "读取操作数"), StepSpec::new("add", "计算结果")],
    );
    add.defaults.insert("op".to_string(), json!("+"));
    reg.register(add, Arc::new(DataAddExec));

    let mut cmp = spec(
        "data.greater",
        "数值比较",
        NodeMode::Pure,
        vec![PortSpec::new("a", "A", "Number"), PortSpec::new("b", "B", "Number")],
        vec![PortSpec::new("value", "结果", "Boolean")],
        vec![StepSpec::new("compare", "比较数值")],
    );
    cmp.defaults.insert("op".to_string(), json!(">"));
    reg.register(cmp, Arc::new(DataGreaterExec));

    reg.register(
        spec(
            "data.list",
            "组装列表",
            NodeMode::Pure,
            vec![PortSpec::multi("images", "元素", "T")],
            vec![PortSpec::new("items", "列表", "T[]")],
            vec![StepSpec::new("read", "读取输入元素"), StepSpec::new("list", "组装列表")],
        ),
        Arc::new(DataListExec),
    );

    reg.register(
        spec(
            "data.convert",
            "类型转换",
            NodeMode::Pure,
            vec![PortSpec::new("value", "输入值", "Any")],
            vec![
                PortSpec::new("text", "文本", "Text"),
                PortSpec::new("number", "数值", "Number"),
                PortSpec::new("boolean", "布尔", "Boolean"),
            ],
            vec![StepSpec::new("convert", "转换类型")],
        ),
        Arc::new(DataConvertExec),
    );

    // Text & JSON
    let mut tpl = spec(
        "text.template",
        "文本模板",
        NodeMode::Pure,
        vec![
            PortSpec::new("template", "模板", "Text"),
            PortSpec::new("a", "a", "Any"),
            PortSpec::new("b", "b", "Any"),
        ],
        vec![PortSpec::new("text", "结果文本", "Text")],
        vec![StepSpec::new("render", "渲染模板")],
    );
    tpl.dynamic_inputs = true;
    tpl.defaults.insert("template".to_string(), json!("{{a}}"));
    reg.register(tpl, Arc::new(TextTemplateExec));

    let mut rx = spec(
        "text.regex",
        "正则处理",
        NodeMode::Pure,
        vec![
            PortSpec::new("text", "输入文本", "Text"),
            PortSpec::new("pattern", "正则", "Text"),
            PortSpec::new("replacement", "替换为", "Text"),
        ],
        vec![
            PortSpec::new("matched", "是否匹配", "Boolean"),
            PortSpec::new("result", "结果文本", "Text"),
            PortSpec::new("matches", "匹配列表", "Text[]"),
        ],
        vec![StepSpec::new("regex", "执行正则处理")],
    );
    rx.defaults.insert("mode".to_string(), json!("extract"));
    rx.defaults.insert("flags".to_string(), json!("g"));
    reg.register(rx, Arc::new(TextRegexExec));

    let mut split = spec(
        "text.split",
        "拆分文本",
        NodeMode::Pure,
        vec![PortSpec::new("text", "文本", "Text"), PortSpec::new("separator", "分隔符", "Text")],
        vec![PortSpec::new("items", "文本列表", "Text[]")],
        vec![StepSpec::new("split", "拆分为列表")],
    );
    split.defaults.insert("separator".to_string(), json!("\\n"));
    split.defaults.insert("trim".to_string(), Value::Bool(true));
    reg.register(split, Arc::new(TextSplitExec));

    let mut join = spec(
        "text.join",
        "合并文本",
        NodeMode::Pure,
        vec![PortSpec::new("items", "列表", "Any[]"), PortSpec::new("separator", "连接符", "Text")],
        vec![PortSpec::new("text", "结果文本", "Text")],
        vec![StepSpec::new("join", "合并列表文本")],
    );
    join.defaults.insert("separator".to_string(), json!("\\n"));
    reg.register(join, Arc::new(TextJoinExec));

    reg.register(
        spec(
            "json.get",
            "JSON 取字段",
            NodeMode::Pure,
            vec![PortSpec::new("source", "JSON / 对象", "Any"), PortSpec::new("path", "字段路径", "Text")],
            vec![
                PortSpec::new("value", "字段值", "Any"),
                PortSpec::new("text", "文本值", "Text"),
                PortSpec::new("number", "数值", "Number"),
                PortSpec::new("found", "是否存在", "Boolean"),
            ],
            vec![StepSpec::new("get", "读取字段")],
        ),
        Arc::new(JsonGetExec),
    );

    let mut jparse = spec(
        "json.parse",
        "JSON 常量 / 解析",
        NodeMode::Pure,
        vec![PortSpec::new("text", "JSON 文本", "Text")],
        vec![PortSpec::new("document", "JSON", "JSON")],
        vec![StepSpec::new("parse", "解析 JSON")],
    );
    jparse.defaults.insert("text".to_string(), json!("{}"));
    reg.register(jparse, Arc::new(JsonParseExec));

    let mut jstr = spec(
        "json.stringify",
        "转 JSON 文本",
        NodeMode::Pure,
        vec![PortSpec::new("value", "任意数据", "Any")],
        vec![PortSpec::new("text", "JSON 文本", "Text")],
        vec![StepSpec::new("encode", "序列化 JSON")],
    );
    jstr.defaults.insert("pretty".to_string(), Value::Bool(true));
    reg.register(jstr, Arc::new(JsonStringifyExec));

    // Files
    reg.register(
        spec(
            "file.read",
            "读取文本",
            NodeMode::Action,
            vec![exec_in(), PortSpec::new("path", "路径", "Text")],
            vec![exec_done(), PortSpec::new("text", "正文", "Text")],
            vec![StepSpec::new("read", "读取文本")],
        ),
        Arc::new(FileReadExec),
    );

    let mut fwrite = spec(
        "file.write",
        "写入文本",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("text", "内容", "Text"),
            PortSpec::new("filename", "输出路径", "Text"),
        ],
        vec![exec_done()],
        vec![StepSpec::new("input", "检查文本输入"), StepSpec::new("write", "写入文本文件")],
    );
    fwrite.defaults.insert("filename".to_string(), json!("compare-report.md"));
    reg.register(fwrite, Arc::new(FileWriteExec));

    let mut fjson = spec(
        "file.json",
        "读取 JSON",
        NodeMode::Action,
        vec![exec_in(), PortSpec::new("path", "路径", "Text")],
        vec![exec_done(), PortSpec::new("document", "文档", "JSON")],
        vec![StepSpec::new("read", "读取并解析 JSON")],
    );
    fjson.defaults.insert("allowMissing".to_string(), Value::Bool(false));
    reg.register(fjson, Arc::new(FileJsonExec));

    let mut fwjson = spec(
        "file.write-json",
        "写入 JSON",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("document", "文档", "JSON"),
            PortSpec::new("path", "路径", "Text"),
        ],
        vec![exec_done()],
        vec![StepSpec::new("write", "格式化并保存 JSON")],
    );
    fwjson.defaults.insert("path".to_string(), json!("output.json"));
    reg.register(fwjson, Arc::new(FileWriteJsonExec));

    crate::net_exec::register_net_exec_and_utils(&mut reg);
    crate::ai_http::register_ai_agent(&mut reg);
    crate::engineering::register_engineering_nodes(&mut reg);
    crate::formats::register_format_nodes(&mut reg);
    crate::triggers::register_trigger_nodes(&mut reg);
    crate::code_script::register_code_script(&mut reg);

    reg
}
