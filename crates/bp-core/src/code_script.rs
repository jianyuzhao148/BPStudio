use crate::engine::{
    preview_value, CoreRegistry, ExecError, NodeContext, NodeExecutor, NodeOutcome, PauseRequest,
};
use crate::security::{classify_script_risk, filter_child_env, is_allowed_python_bin};
use crate::types::{NodeMode, NodeSpec, PortSpec, StepSpec};
use async_trait::async_trait;
use boa_engine::{Context, Source};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use uuid::Uuid;

const RESULT_MARKER: &str = "__BP_STUDIO_PY_RESULT__:";

const PYTHON_HARNESS: &str = "\
import json, sys, io, contextlib
payload = json.loads(sys.stdin.read() or '{}')
INPUT = payload.get('input')
INPUTS = payload.get('inputs') or {}
RESULT = None
_logs = []
def log(*args):
    _logs.append(' '.join(str(a) for a in args))
_buf = io.StringIO()
_code = payload.get('code') or ''
_env = {'INPUT': INPUT, 'INPUTS': INPUTS, 'RESULT': RESULT, 'log': log, 'json': json}
with contextlib.redirect_stdout(_buf):
    exec(compile(_code, 'bp-script.py', 'exec'), _env)
_printed = _buf.getvalue()
if _printed:
    _logs.extend(_printed.splitlines())
sys.stdout.write('__BP_STUDIO_PY_RESULT__:' + json.dumps({'result': _env.get('RESULT'), 'logs': _logs}, ensure_ascii=False, default=str))";

pub struct ScriptOutput {
    pub result: Value,
    pub json: Value,
    pub text: String,
    pub stdout: String,
}

fn normalize_script_output(value: Option<Value>, stdout_lines: Vec<String>) -> ScriptOutput {
    let stdout = stdout_lines.join("\n");
    match value {
        None | Some(Value::Null) => ScriptOutput {
            result: Value::Null,
            json: Value::Null,
            text: String::new(),
            stdout,
        },
        Some(Value::String(s)) => {
            let parsed_json = serde_json::from_str::<Value>(&s)
                .unwrap_or_else(|_| Value::String(s.clone()));
            ScriptOutput {
                result: Value::String(s.clone()),
                json: parsed_json,
                text: s,
                stdout,
            }
        }
        Some(Value::Number(n)) => {
            let text = if let Some(f) = n.as_f64() {
                if f.is_finite() && f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                    (f as i64).to_string()
                } else {
                    n.to_string()
                }
            } else {
                n.to_string()
            };
            ScriptOutput {
                result: Value::Number(n.clone()),
                json: Value::Number(n),
                text,
                stdout,
            }
        }
        Some(Value::Bool(b)) => ScriptOutput {
            result: Value::Bool(b),
            json: Value::Bool(b),
            text: if b { "true" } else { "false" }.to_string(),
            stdout,
        },
        Some(other) => {
            let text = serde_json::to_string_pretty(&other).unwrap_or_default();
            ScriptOutput {
                result: other.clone(),
                json: other,
                text,
                stdout,
            }
        }
    }
}

/// Pure-Rust JavaScript sandbox powered by `boa_engine` — zero Node.js dependency.
pub fn run_js_in_sandbox(
    code: &str,
    input: Option<Value>,
    inputs: Map<String, Value>,
) -> Result<ScriptOutput, String> {
    evaluate_js(code, input, inputs, None)
}

// An authorized trial runs in a separately supervised worker. The waiting
// node owns the sender and drops it on timeout, cancellation or task abort.
fn evaluate_js(
    code: &str,
    input: Option<Value>,
    inputs: Map<String, Value>,
    stop: Option<tokio::sync::oneshot::Receiver<()>>,
) -> Result<ScriptOutput, String> {
    let payload = json!({
        "hasInput": input.is_some(),
        "input": input.unwrap_or(Value::Null),
        "inputs": Value::Object(inputs),
    });
    let payload_str = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
    let safe_payload_literal = serde_json::to_string(&payload_str)
        .map_err(|e| e.to_string())?
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");

    // A direct call in strict mode also binds 'this' to undefined. Going
    // through Function.prototype.call enters Boa's synchronous native path
    // and prevents the outer interpreter from yielding during the script.
    let wrapped = format!(
        r#""use strict";
(() => {{
  const __parsed = JSON.parse({payload});
  const __input = __parsed.hasInput ? __parsed.input : undefined;
  const __inputs = __parsed.inputs;
  const __logs = [];
  const __log = (...args) => {{
    if (__logs.length >= 200) return;
    __logs.push(args.map((item) => {{
      if (typeof item === "string") return item;
      try {{ return JSON.stringify(item); }} catch {{ return String(item); }}
    }}).join(" "));
  }};
  const __console = Object.freeze({{ log: __log, info: __log, warn: __log, error: __log }});
  const __fn = function(input, inputs, log, console) {{
{code}
  }};
  const __val = __fn(__input, __inputs, __log, __console);
  if (__val && typeof __val.then === "function") {{
    throw new Error("__BP_PROMISE_UNSUPPORTED__");
  }}
  if (__val === undefined) return JSON.stringify({{ kind: "undefined", logs: __logs }});
  try {{
    return JSON.stringify({{ kind: "json", value: __val, logs: __logs }});
  }} catch {{
    return JSON.stringify({{ kind: "string", value: String(__val), logs: __logs }});
  }}
}})()"#,
        payload = safe_payload_literal,
        code = code
    );

    let mut js_ctx = Context::default();
    let source = Source::from_bytes(wrapped.as_bytes());
    let value = if let Some(stop) = stop {
        // Boa's async interpreter yields periodically. Total work is bounded
        // by the worker deadline. Recursion and stack checks stay enabled.
        tokio::runtime::Handle::current().block_on(async {
            let evaluate = async {
                let script = boa_engine::Script::parse(source, None, &mut js_ctx)?;
                script.evaluate_async_with_budget(&mut js_ctx, 16_384).await
            };
            tokio::select! {
                biased;
                _ = stop => None,
                result = evaluate => Some(result),
            }
        }).ok_or("JS 试跑已取消")?
    } else {
        js_ctx.runtime_limits_mut().set_loop_iteration_limit(2_000_000);
        js_ctx.eval(source)
    };
    let val = value.map_err(|err| {
        let msg = err.to_string();
        if msg.contains("__BP_PROMISE_UNSUPPORTED__") {
            "JS 沙箱脚本仅支持同步数据变换，不支持返回 Promise".to_string()
        } else {
            format!("JS 脚本执行错误：{}", msg)
        }
    })?;
    let raw_out = val
        .to_string(&mut js_ctx)
        .map_err(|e| format!("无法读取脚本返回值：{}", e))?
        .to_std_string_escaped();

    let envelope: Value =
        serde_json::from_str(&raw_out).map_err(|e| format!("脚本输出解析失败：{}", e))?;
    let logs: Vec<String> = envelope
        .get("logs")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let kind = envelope.get("kind").and_then(|v| v.as_str()).unwrap_or("undefined");
    let value = if kind == "undefined" {
        None
    } else {
        envelope.get("value").cloned()
    };
    Ok(normalize_script_output(value, logs))
}

#[allow(clippy::too_many_arguments)]
async fn run_python_script(
    code: &str,
    input: Option<Value>,
    inputs: Map<String, Value>,
    cwd: Option<PathBuf>,
    allowlist: &[String],
    python_bin: &str,
    timeout_ms: u64,
    cancel: &crate::engine::CancelToken,
) -> Result<ScriptOutput, ExecError> {
    cancel.check()?;
    let bin = if python_bin.trim().is_empty() {
        "python"
    } else {
        python_bin.trim()
    };
    if !is_allowed_python_bin(bin) {
        return Err(ExecError::Runtime(format!(
            "安全限制：Python 脚本节点仅允许使用标准 Python 可执行文件（python / python3 / py），已拒绝「{}」",
            bin
        )));
    }
    let timeout = timeout_ms.clamp(500, 120_000);
    let host_env: HashMap<String, String> = std::env::vars().collect();
    let mut safe_env = filter_child_env(&host_env, allowlist);
    safe_env.insert("PYTHONUTF8".to_string(), "1".to_string());
    safe_env.insert("PYTHONIOENCODING".to_string(), "utf-8".to_string());

    let mut cmd = Command::new(bin);
    cmd.arg("-I")
        .arg("-c")
        .arg(PYTHON_HARNESS)
        .env_clear()
        .envs(&safe_env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    crate::net_exec::trial::clear_policy(&mut cmd);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            ExecError::Runtime(format!("找不到 Python 可执行文件「{}」", bin))
        } else {
            ExecError::Runtime(format!("无法启动 Python 脚本：{}", err))
        }
    })?;

    if let Some(mut stdin) = child.stdin.take() {
        let payload = json!({
            "code": code,
            "input": input.unwrap_or(Value::Null),
            "inputs": Value::Object(inputs),
        });
        let bytes = serde_json::to_vec(&payload).unwrap_or_default();
        let _ = stdin.write_all(&bytes).await;
        let _ = stdin.shutdown().await;
    }

    let output = tokio::select! {
        res = tokio::time::timeout(Duration::from_millis(timeout), child.wait_with_output()) => {
            match res {
                Ok(Ok(out)) => out,
                Ok(Err(e)) => return Err(ExecError::Runtime(format!("等待 Python 进程失败：{}", e))),
                Err(_) => return Err(ExecError::Runtime(format!("Python 脚本执行超时 ({} ms)", timeout))),
            }
        }
        _ = cancel.cancelled() => return Err(ExecError::Cancelled),
    };

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if !output.status.success() {
        let detail = if !stderr.trim().is_empty() {
            stderr.trim()
        } else if !stdout.trim().is_empty() {
            stdout.trim()
        } else {
            "未知错误"
        };
        return Err(ExecError::Runtime(format!(
            "Python 脚本执行失败 (退出码 {:?})：{}",
            output.status.code(),
            detail
        )));
    }

    let idx = stdout
        .rfind(RESULT_MARKER)
        .ok_or_else(|| ExecError::Runtime("Python 脚本未返回有效结果标记".to_string()))?;
    let raw_json = &stdout[idx + RESULT_MARKER.len()..];
    let parsed: Value = serde_json::from_str(raw_json)
        .map_err(|e| ExecError::Runtime(format!("无法解析 Python 脚本返回值：{}", e)))?;
    let logs: Vec<String> = parsed
        .get("logs")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .take(200)
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    Ok(normalize_script_output(parsed.get("result").cloned(), logs))
}

struct CodeScriptExec;

pub(crate) const TRIAL_JS_TIMEOUT: &str = "BP_STUDIO_TRIAL_JS_TIMEOUT_MS";

fn js_execution(configured: u64, trial: Option<u64>) -> (u64, bool) {
    // Only the default JS timeout may use the authorized worker time.
    // The supervisor still owns the entire process-tree deadline.
    match (configured, trial) {
        (5_000, Some(ms @ 100..=7_200_000)) => (ms, true),
        _ => (configured.clamp(100, 30_000), false),
    }
}

#[test]
fn authorized_default_js_timeout_does_not_extend_other_nodes() {
    assert_eq!(js_execution(5_000, None), (5_000, false));
    assert_eq!(js_execution(5_000, Some(75_000)), (75_000, true));
    assert_eq!(js_execution(5_000, Some(0)), (5_000, false));
    assert_eq!(js_execution(900, Some(75_000)), (900, false));
    assert_eq!(js_execution(90_000, None), (30_000, false));
}

#[tokio::test]
async fn trial_interpreter_yields_on_cancellation_and_preserves_results() {
    let (sender, stop) = tokio::sync::oneshot::channel();
    let result = tokio::task::spawn_blocking(move || {
        evaluate_js("return input + 1", Some(json!(41)), Map::new(), Some(stop))
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(result.result, json!(42));
    drop(sender);

    let (sender, stop) = tokio::sync::oneshot::channel();
    let job = tokio::task::spawn_blocking(move || {
        evaluate_js(
            "let i=0; while(i<3000000) i++; return i",
            None,
            Map::new(),
            Some(stop),
        )
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    drop(sender);
    let error = tokio::time::timeout(Duration::from_secs(2), job)
        .await
        .unwrap()
        .unwrap()
        .err()
        .unwrap();
    assert_eq!(error, "JS 试跑已取消");
}

#[async_trait]
impl NodeExecutor for CodeScriptExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("run");
        let language = match ctx
            .config_value("language")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .as_deref()
        {
            Some("python") => "python",
            _ => "javascript",
        };
        let code = ctx
            .read_input("code")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("code").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_default()
            .trim()
            .to_string();
        if code.is_empty() {
            return Err(ExecError::Runtime("请填写脚本代码".to_string()));
        }
        let input = ctx.read_input("input").await?;
        let mut inputs = Map::new();
        let custom_ports = ctx.indexed.node.custom.clone();
        for port in custom_ports {
            let val = ctx.read_input(&port.id).await?.unwrap_or(Value::Null);
            inputs.insert(port.id.clone(), val.clone());
            if !port.label.is_empty() && !inputs.contains_key(&port.label) {
                inputs.insert(port.label.clone(), val);
            }
        }
        let default_timeout = if language == "python" { 15_000 } else { 5_000 };
        let timeout_ms = ctx
            .config_value("timeoutMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(default_timeout);
        let (timeout_ms, supervised_js) = if language == "python" {
            (timeout_ms, false)
        } else {
            js_execution(timeout_ms, std::env::var(TRIAL_JS_TIMEOUT).ok().and_then(|s| s.parse().ok()))
        };
        let python_bin = ctx
            .config_value("pythonBin")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "python".to_string());
        let track_files = ctx
            .config_value("trackFileChanges")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let mut snap_data = json!({
            "language": language,
            "timeoutMs": timeout_ms,
            "code": code,
        });
        if language == "python" {
            snap_data["pythonBin"] = Value::String(python_bin.clone());
        }
        if let Some(ref inp) = input {
            snap_data["input"] = inp.clone();
        }
        if !inputs.is_empty() {
            snap_data["inputs"] = Value::Object(inputs.clone());
        }
        ctx.trace(
            "input",
            "脚本输入快照",
            Some("completed"),
            Some(&format!("{} · {} 字符代码", language, code.chars().count())),
            None,
            Some(snap_data),
        );

        if language == "python" && !ctx.is_demo() {
            let confirm = ctx
                .config_value("confirmBeforeRun")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let risk = classify_script_risk(language, &code, &python_bin);
            if confirm || risk.risky {
                let note = if risk.risky {
                    format!(
                        "命中高危 Python 脚本规则：{}。请核对脚本代码与解释器后再放行。",
                        risk.reasons.join("；")
                    )
                } else {
                    "节点已开启「执行前人工确认」，请核对以下 Python 脚本后再放行。".to_string()
                };
                let data = json!({
                    "language": language,
                    "pythonBin": python_bin,
                    "code": code,
                    "risks": risk.reasons,
                });
                let title = format!(
                    "{} · {}",
                    if risk.risky { "安全确认" } else { "执行确认" },
                    ctx.indexed
                        .node
                        .name
                        .as_deref()
                        .unwrap_or(&ctx.indexed.spec.label)
                );
                let req = PauseRequest {
                    allow_trigger_reply: false,
                    is_workflow_pause: false,
                    pause_id: Uuid::new_v4().to_string(),
                    run_id: String::new(),
                    node_id: ctx.indexed.node.id.clone(),
                    node_label: ctx
                        .indexed
                        .node
                        .name
                        .clone()
                        .unwrap_or_else(|| ctx.indexed.spec.label.clone()),
                    activation_id: ctx.activation_id.clone(),
                    loop_path: Vec::new(),
                    reason: "gate".to_string(),
                    title,
                    note,
                    data_preview: preview_value(&data),
                    data,
                    data_type: Some("JSON".to_string()),
                    editable: false,
                    has_reject_branch: ctx.has_output_edge("failed"),
                    questions: Vec::new(),
                    subgraph_id: None,
                };
                let decision = ctx.pause(req).await?;
                if decision.action == "reject" {
                    let suffix = if decision.comment.is_empty() {
                        String::new()
                    } else {
                        format!("：{}", decision.comment)
                    };
                    return Err(ExecError::Runtime(format!(
                        "已拒绝执行 Python 脚本{}",
                        suffix
                    )));
                }
            }
        }

        let res = if language == "python" {
            if ctx.is_demo() {
                ScriptOutput {
                    result: Value::Null,
                    json: Value::Null,
                    text: "[demo] Python 脚本已跳过".to_string(),
                    stdout: String::new(),
                }
            } else {
                let ws_before = if track_files {
                    ctx.snapshot_workspace()
                } else {
                    None
                };
                let py_res = run_python_script(
                    &code,
                    input,
                    inputs,
                    ctx.workspace_path(),
                    ctx.exec_env_allowlist(),
                    &python_bin,
                    timeout_ms,
                    &ctx.cancel_token(),
                )
                .await;
                ctx.emit_workspace_diff(ws_before);
                py_res?
            }
        } else {
            let code_c = code.clone();
            let timeout = timeout_ms;
            let cancel = ctx.cancel_token();
            // Keep the sender here, outside the blocking task. Dropping a Tokio
            // JoinHandle by itself would leave a running interpreter behind.
            let (_lifetime, stop) = if supervised_js {
                let (tx, rx) = tokio::sync::oneshot::channel();
                (Some(tx), Some(rx))
            } else {
                (None, None)
            };
            let handle = tokio::task::spawn_blocking(move || evaluate_js(&code_c, input, inputs, stop));
            tokio::select! {
                res = tokio::time::timeout(Duration::from_millis(timeout), handle) => {
                    match res {
                        Ok(Ok(Ok(out))) => out,
                        Ok(Ok(Err(e))) => return Err(ExecError::Runtime(e)),
                        Ok(Err(join_err)) => return Err(ExecError::Runtime(format!("脚本沙箱异常：{}", join_err))),
                        Err(_) => return Err(ExecError::Runtime(format!("JS 脚本执行超时 ({} ms)，节点 {}", timeout, ctx.indexed.node.id))),
                    }
                }
                _ = cancel.cancelled() => return Err(ExecError::Cancelled),
            }
        };

        if !res.stdout.is_empty() {
            let clipped: String = res.stdout.chars().take(500).collect();
            ctx.log(&format!("[code.script] {}", clipped), "info");
        }
        let trace_detail = if !res.stdout.is_empty() {
            Some(res.stdout.as_str())
        } else if !res.text.is_empty() {
            Some(res.text.as_str())
        } else {
            None
        };
        ctx.trace(
            "output",
            &format!("{} 脚本执行完成", language),
            Some("completed"),
            Some(&format!("返回值 {} 字符", res.text.chars().count())),
            trace_detail,
            None,
        );
        let step_detail = if res.text.is_empty() {
            "执行完成".to_string()
        } else {
            res.text.chars().take(60).collect()
        };
        ctx.finish_step("run", Some(step_detail));

        let mut out = Map::new();
        let result_obj = res.result.as_object().cloned();
        out.insert("result".to_string(), res.result);
        out.insert("json".to_string(), res.json);
        out.insert("text".to_string(), Value::String(res.text));
        out.insert("stdout".to_string(), Value::String(res.stdout));
        for port in &ctx.indexed.node.custom_outputs {
            if matches!(
                port.id.as_str(),
                "done" | "failed" | "error" | "result" | "json" | "text" | "stdout"
            ) {
                continue;
            }
            let raw = result_obj
                .as_ref()
                .and_then(|obj| obj.get(&port.id))
                .cloned()
                .unwrap_or(Value::Null);
            let coerced = if port.port_type == "Text" {
                match raw {
                    Value::String(s) => Value::String(s),
                    Value::Null => Value::String(String::new()),
                    Value::Number(n) => Value::String(n.to_string()),
                    Value::Bool(b) => Value::String(b.to_string()),
                    other => Value::String(
                        serde_json::to_string(&other).unwrap_or_default(),
                    ),
                }
            } else {
                raw
            };
            out.insert(port.id.clone(), coerced);
        }
        Ok(NodeOutcome::done(out))
    }
}

pub fn register_code_script(reg: &mut CoreRegistry) {
    let mut script = NodeSpec {
        id: "code.script".to_string(),
        label: "脚本变换".to_string(),
        version: 1,
        group: Some("系统与自动化".to_string()),
        style: Some("data".to_string()),
        width: Some(204.0),
        mode: NodeMode::Action,
        dynamic_inputs: true,
        dynamic_outputs: true,
        inputs: vec![
            PortSpec::multi("in", "执行", "Exec"),
            PortSpec::new("input", "主输入", "Any"),
            PortSpec::new("code", "脚本代码", "Text"),
        ],
        outputs: vec![
            PortSpec::new("done", "完成", "Exec"),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("result", "返回值", "Any"),
            PortSpec::new("json", "结构化结果", "JSON"),
            PortSpec::new("text", "文本输出", "Text"),
            PortSpec::new("stdout", "日志输出", "Text"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        steps: vec![StepSpec::new("run", "执行脚本变换")],
        ..NodeSpec::default()
    };
    script.defaults.insert("language".to_string(), json!("javascript"));
    script.defaults.insert("code".to_string(), json!("return input"));
    script.defaults.insert("timeoutMs".to_string(), json!(5000));
    script.defaults.insert("pythonBin".to_string(), json!("python"));
    reg.register(script, Arc::new(CodeScriptExec));
}
