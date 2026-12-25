use crate::engine::{
    preview_value, CoreRegistry, ExecError, NodeContext, NodeExecutor, NodeOutcome, PauseRequest,
};
use crate::security::{
    classify_exec_risk, filter_child_env, is_inside_dir, media_mime_for_ext, parse_command_args,
};
use crate::types::{NodeMode, NodeSpec, PortSpec, StepSpec};
use async_trait::async_trait;
use chrono::Local;
use reqwest::Method;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use uuid::Uuid;

fn spec(
    id: &str,
    label: &str,
    mode: NodeMode,
    inputs: Vec<PortSpec>,
    outputs: Vec<PortSpec>,
    steps: Vec<StepSpec>,
) -> NodeSpec {
    let (group, style, width) = match id {
        "net.http" | "system.exec" => ("系统与自动化", "agent", 196.0),
        "file.list-dir" => ("系统与自动化", "file", 188.0),
        "debug.log" | "debug.assert" => ("调试与工具", "flow", 176.0),
        _ => ("调试与工具", "data", 174.0),
    };
    NodeSpec {
        id: id.to_string(),
        label: label.to_string(),
        version: 1,
        group: Some(group.to_string()),
        style: Some(style.to_string()),
        width: Some(width),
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

fn stringify_val(val: Option<&Value>) -> String {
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

// --- net.http ---

struct NetHttpExec;
#[async_trait]
impl NodeExecutor for NetHttpExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("request");
        let url = stringify_val(ctx.read_input("url").await?.as_ref())
            .trim()
            .to_string();
        if url.is_empty() {
            return Err(ExecError::Runtime("请设置 HTTP 请求地址".to_string()));
        }
        let method_str = ctx
            .config_value("method")
            .and_then(|v| v.as_str().map(|s| s.to_ascii_uppercase()))
            .unwrap_or_else(|| "GET".to_string());
        let timeout_ms = ctx
            .config_value("timeoutMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(15000)
            .clamp(500, 300_000);
        let headers_val = ctx.read_input("headers").await?;
        let body_val = ctx.read_input("body").await?;
        let mut req_snap = json!({
            "method": method_str,
            "url": url,
            "timeoutMs": timeout_ms,
        });
        if let Some(ref h) = headers_val {
            if !h.is_null() {
                req_snap["headers"] = h.clone();
            }
        }
        if let Some(ref b) = body_val {
            if !b.is_null() {
                req_snap["body"] = b.clone();
            }
        }
        ctx.trace(
            "input",
            &format!("HTTP {} 请求快照", method_str),
            Some("completed"),
            Some(&url),
            None,
            Some(req_snap),
        );

        let (status, text) = if ctx.is_demo() {
            (200u16, json!({ "demo": true, "method": method_str, "url": url }).to_string())
        } else {
            let method = Method::from_bytes(method_str.as_bytes())
                .map_err(|_| ExecError::Runtime(format!("不支持的 HTTP 方法：{}", method_str)))?;
            let client = reqwest::Client::builder()
                .timeout(Duration::from_millis(timeout_ms))
                .build()
                .map_err(|e| ExecError::Runtime(format!("初始化 HTTP 客户端失败：{}", e)))?;
            let mut req = client.request(method.clone(), &url);
            let mut has_content_type = false;
            if let Some(Value::Object(hmap)) = headers_val {
                for (k, v) in hmap {
                    if k.eq_ignore_ascii_case("content-type") {
                        has_content_type = true;
                    }
                    let vs = stringify_val(Some(&v));
                    req = req.header(k, vs);
                }
            }
            if method != Method::GET && method != Method::HEAD {
                if let Some(body) = body_val {
                    match body {
                        Value::String(s) => {
                            req = req.body(s);
                        }
                        Value::Null => {}
                        other => {
                            if !has_content_type {
                                req = req.header("Content-Type", "application/json");
                            }
                            req = req.body(serde_json::to_string(&other).unwrap_or_default());
                        }
                    }
                }
            }

            let cancel = ctx.cancel_token();
            let resp = tokio::select! {
                res = req.send() => res.map_err(|e| ExecError::Runtime(format!("HTTP 请求失败：{}", e)))?,
                _ = cancel.cancelled() => return Err(ExecError::Cancelled),
            };
            let st = resp.status().as_u16();
            let txt = tokio::select! {
                res = resp.text() => res.map_err(|e| ExecError::Runtime(format!("读取 HTTP 响应失败：{}", e)))?,
                _ = cancel.cancelled() => return Err(ExecError::Cancelled),
            };
            (st, txt)
        };
        ctx.finish_step("request", Some(format!("HTTP {}", status)));

        ctx.begin_step("response");
        let parsed_json = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
        ctx.trace(
            "output",
            &format!("HTTP {} 响应", status),
            Some(if (200..400).contains(&status) {
                "completed"
            } else {
                "failed"
            }),
            Some(&format!("{} 字符", text.chars().count())),
            Some(&text),
            None,
        );
        ctx.finish_step("response", Some(format!("{} 字符", text.chars().count())));

        let mut out = Map::new();
        out.insert("status".to_string(), json!(status));
        out.insert("text".to_string(), Value::String(text));
        out.insert("json".to_string(), parsed_json);
        Ok(NodeOutcome::done(out))
    }
}

// --- file.list-dir ---

fn collect_dir_entries(
    base: &Path,
    dir: &Path,
    exts: &[String],
    recursive: bool,
    files: &mut Vec<Value>,
    images: &mut Vec<Value>,
) -> Result<(), String> {
    let entries = std::fs::read_dir(dir).map_err(|e| format!("读取目录失败：{}", e))?;
    let mut items: Vec<_> = entries.filter_map(|e| e.ok()).collect();
    items.sort_by_key(|e| e.path());

    for entry in items {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let p = entry.path();
        let Ok(canon) = std::fs::canonicalize(&p) else {
            continue;
        };
        if !is_inside_dir(base, &canon) {
            continue;
        }
        if ft.is_dir() {
            if recursive {
                let name = canon
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("");
                if name.starts_with('.') || name == "node_modules" || name == "target" {
                    continue;
                }
                collect_dir_entries(base, &canon, exts, recursive, files, images)?;
            }
            continue;
        }
        if !ft.is_file() {
            continue;
        }
        let ext = canon
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if !exts.is_empty() && !exts.iter().any(|e| e == &ext) {
            continue;
        }
        let path_str = canon.to_string_lossy().into_owned();
        let name = canon
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        files.push(json!({ "kind": "file", "path": path_str, "name": name }));
        if media_mime_for_ext(&ext).is_some() {
            images.push(json!({ "kind": "image", "path": path_str, "name": name }));
        }
    }
    Ok(())
}

struct FileListDirExec;
#[async_trait]
impl NodeExecutor for FileListDirExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("scan");
        let dir_raw = stringify_val(ctx.read_input("dir").await?.as_ref());
        let dir_str = if dir_raw.trim().is_empty() {
            ".".to_string()
        } else {
            dir_raw.trim().to_string()
        };
        let ext_raw = stringify_val(ctx.read_input("extensions").await?.as_ref());
        let exts: Vec<String> = ext_raw
            .split(|c: char| c == ',' || c == ';' || c.is_whitespace())
            .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect();
        let recursive = ctx
            .config_value("recursive")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut files = Vec::new();
        let mut images = Vec::new();
        if !ctx.is_demo() {
            let canon = crate::security::resolve_dir_path(&dir_str, ctx.workspace_path().as_deref())
                .map_err(ExecError::Runtime)?;
            collect_dir_entries(&canon, &canon, &exts, recursive, &mut files, &mut images)
                .map_err(ExecError::Runtime)?;
        }
        let count = files.len();
        ctx.finish_step("scan", Some(format!("{} 个文件 · {} 张图片", count, images.len())));
        let mut out = Map::new();
        out.insert("files".to_string(), Value::Array(files));
        out.insert("images".to_string(), Value::Array(images));
        out.insert("count".to_string(), json!(count));
        Ok(NodeOutcome::done(out))
    }
}

// --- system.exec ---

// A decoding error must never close the pipe while the child is still writing.
async fn read_command_output(pipe: impl AsyncRead + Unpin) -> std::io::Result<String> {
    let mut reader = BufReader::new(pipe);
    let mut output = String::new();
    let mut line = Vec::new();
    let mut first = true;
    while reader.read_until(b'\n', &mut line).await? != 0 {
        if !first {
            output.push('\n');
        }
        first = false;
        if line.last() == Some(&b'\n') {
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
        }
        output.push_str(&decode_command_line(&line));
        line.clear();
    }
    Ok(output)
}

fn decode_command_line(bytes: &[u8]) -> std::borrow::Cow<'_, str> {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.into();
    }
    #[cfg(windows)]
    if let Some(text) = encoding_rs::GBK.decode_without_bom_handling_and_without_replacement(bytes) {
        return text;
    }
    String::from_utf8_lossy(bytes)
}

#[tokio::test]
async fn command_output_keeps_reading_after_non_utf8() {
    let bytes = b"\r\n\xff\r\n\xd6\xd0\xce\xc4\nend\n\n";
    let output = read_command_output(&bytes[..]).await.unwrap();
    assert!(output.starts_with("\n\u{fffd}\n"));
    assert!(output.ends_with("\nend\n"));
    #[cfg(windows)]
    assert!(output.contains("\n中文\n"));
    assert_eq!(read_command_output("中文\r\nOK".as_bytes()).await.unwrap(), "中文\nOK");
}

pub(crate) mod command_tree;
pub(crate) mod trial;

fn command_timeout_ms(value: Option<Value>) -> u64 {
    // Script literals are f64, while editor defaults may be JSON integers.
    value
        .and_then(|v| v.as_f64())
        .filter(|ms| *ms >= 0.0 && ms.fract() == 0.0 && *ms < u64::MAX as f64)
        .map(|ms| ms as u64)
        .unwrap_or(30_000)
        .max(500)
}

#[test]
fn command_timeout_accepts_script_and_editor_numbers() {
    for value in [json!(7_200_000.0), json!(7_200_000)] {
        assert_eq!(command_timeout_ms(Some(value)), 7_200_000);
    }
    assert_eq!(command_timeout_ms(Some(json!(60_000.0))), 60_000);
    assert_eq!(command_timeout_ms(Some(json!(0.0))), 500);
    assert_eq!(command_timeout_ms(None), 30_000);
    assert_eq!(command_timeout_ms(Some(json!(-1))), 30_000);
}

struct SystemExecExec;
#[async_trait]
impl NodeExecutor for SystemExecExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("exec");
        let cmd_array: Option<Vec<String>> = ctx
            .read_input("cmd")
            .await?
            .or_else(|| ctx.config_value("cmd"))
            .and_then(|v| match v {
                Value::Array(arr) if !arr.is_empty() => {
                    let parts: Vec<String> = arr
                        .into_iter()
                        .map(|item| stringify_val(Some(&item)))
                        .collect();
                    if parts.first().is_some_and(|s| !s.trim().is_empty()) {
                        Some(parts)
                    } else {
                        None
                    }
                }
                _ => None,
            });
        let (command, args_str, parsed_args) = if let Some(parts) = cmd_array {
            let prog = parts[0].trim().to_string();
            let argv = parts[1..].to_vec();
            let joined = argv.join(" ");
            (prog, joined, argv)
        } else {
            let command = stringify_val(ctx.read_input("command").await?.as_ref())
                .trim()
                .to_string();
            if command.is_empty() {
                return Err(ExecError::Runtime("请填写要执行的命令（command 或 cmd 数组）".to_string()));
            }
            let args_str = stringify_val(ctx.read_input("args").await?.as_ref())
                .trim()
                .to_string();
            let parsed_args = parse_command_args(&args_str);
            (command, args_str, parsed_args)
        };
        let cwd_str = stringify_val(ctx.read_input("cwd").await?.as_ref())
            .trim()
            .to_string();
        let timeout_ms = command_timeout_ms(ctx.config_value("timeoutMs"));
        let confirm = ctx
            .config_value("confirmBeforeRun")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let track_files = ctx
            .config_value("trackFileChanges")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let full_cmd = if args_str.is_empty() {
            command.clone()
        } else {
            format!("{} {}", command, args_str)
        };
        ctx.trace(
            "input",
            "本地命令输入快照",
            Some("completed"),
            Some(&full_cmd),
            None,
            Some(json!({
                "command": full_cmd,
                "cwd": if cwd_str.is_empty() { "(蓝图所在目录，草稿使用进程当前目录)" } else { &cwd_str },
                "timeoutMs": timeout_ms,
            })),
        );

        let risk = classify_exec_risk(&command, &args_str);
        if confirm || risk.risky {
            let note = if risk.risky {
                format!(
                    "命中高危命令规则：{}。请核对命令、参数与执行目录后再放行。",
                    risk.reasons.join("；")
                )
            } else {
                "节点已开启「执行前人工确认」，请核对以下命令与参数后再放行。".to_string()
            };
            let label = ctx
                .indexed
                .node
                .name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("本地命令")
                .to_string();
            let req = PauseRequest {
                allow_trigger_reply: false,
                is_workflow_pause: false,
                pause_id: Uuid::new_v4().to_string(),
                run_id: String::new(),
                node_id: ctx.indexed.node.id.clone(),
                node_label: label.clone(),
                activation_id: ctx.activation_id.clone(),
                loop_path: Vec::new(),
                reason: "gate".to_string(),
                title: format!(
                    "{} · {}",
                    if risk.risky { "安全确认" } else { "执行确认" },
                    label
                ),
                note,
                data: json!({
                    "command": command,
                    "args": args_str,
                    "cwd": if cwd_str.is_empty() { "(蓝图所在目录，草稿使用进程当前目录)" } else { &cwd_str },
                    "risks": risk.reasons,
                }),
                data_type: Some("JSON".to_string()),
                data_preview: format!("{} {}", command, args_str).trim().to_string(),
                editable: false,
                has_reject_branch: ctx.has_output_edge("failed"),
                questions: Vec::new(),
                subgraph_id: None,
            };
            let decision = ctx.pause(req).await?;
            if decision.action == "reject" {
                return Err(ExecError::Runtime(format!(
                    "已拒绝执行本地命令{}",
                    if decision.comment.is_empty() {
                        String::new()
                    } else {
                        format!("：{}", decision.comment)
                    }
                )));
            }
        }

        if ctx.is_demo() {
            ctx.finish_step("exec", Some("退出码 0（演示）".to_string()));
            let mut out = Map::new();
            out.insert("stdout".to_string(), Value::String(format!("[演示执行] {} {}", command, args_str)));
            out.insert("stderr".to_string(), Value::String(String::new()));
            out.insert("exitCode".to_string(), json!(0));
            return Ok(NodeOutcome::done(out));
        }

        let exec_cwd = crate::security::resolve_dir_path(&cwd_str, ctx.workspace_path().as_deref())
            .map_err(ExecError::Runtime)?;

        let env_raw: HashMap<String, String> = std::env::vars().collect();
        let safe_env = filter_child_env(&env_raw, ctx.exec_env_allowlist());
        let ws_before = if track_files {
            ctx.snapshot_dir(Some(&exec_cwd))
        } else {
            None
        };
        ctx.trace(
            "tool",
            &format!("执行命令 · {}", command),
            Some("running"),
            Some(&full_cmd),
            None,
            Some(json!({
                "command": full_cmd,
                "cwd": exec_cwd.to_string_lossy(),
            })),
        );

        let mut cmd = trial::command(ctx, &command, &exec_cwd)?;
        cmd.args(&parsed_args)
            .env_clear()
            .envs(&safe_env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        trial::clear_policy(&mut cmd);
        let result = command_tree::run(cmd, &command, timeout_ms, ctx.cancel_token()).await;
        ctx.emit_workspace_diff(ws_before);
        let (status, stdout, stderr) = result?;
        let code = status.code().unwrap_or(-1);
        let combined_detail = match (stdout.trim().is_empty(), stderr.trim().is_empty()) {
            (false, true) => Some(stdout.clone()),
            (true, false) => Some(stderr.clone()),
            (false, false) => Some(format!("{}\n--- stderr ---\n{}", stdout, stderr)),
            (true, true) => None,
        };
        ctx.trace(
            "tool",
            &format!("命令结束 · 退出码 {}", code),
            Some(if code == 0 { "completed" } else { "failed" }),
            Some(&format!(
                "stdout {} 字符 · stderr {} 字符",
                stdout.chars().count(),
                stderr.chars().count()
            )),
            combined_detail.as_deref(),
            Some(json!({ "command": full_cmd, "exitCode": code })),
        );
        ctx.finish_step("exec", Some(format!("退出码 {}", code)));

        if code != 0 {
            let tail: Vec<&str> = stderr
                .lines()
                .filter(|l| !l.trim().is_empty())
                .rev()
                .take(12)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect();
            let suffix = if tail.is_empty() {
                String::new()
            } else {
                format!("：\n{}", tail.join("\n"))
            };
            return Err(ExecError::Runtime(format!("命令退出码 {}{}", code, suffix)));
        }

        let mut out = Map::new();
        out.insert("stdout".to_string(), Value::String(stdout));
        out.insert("stderr".to_string(), Value::String(stderr));
        out.insert("exitCode".to_string(), json!(code));
        Ok(NodeOutcome::done(out))
    }
}

// --- Utils & Debug Nodes (plugins/utils.cjs) ---

struct DebugLogExec;
#[async_trait]
impl NodeExecutor for DebugLogExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let value = ctx.read_input("value").await?;
        let prefix = stringify_val(ctx.read_input("label").await?.as_ref());
        let level = ctx
            .config_value("level")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "info".to_string());
        let formatted = stringify_val(value.as_ref());
        let parts: Vec<&str> = [prefix.as_str(), formatted.as_str()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect();
        let text = if parts.is_empty() {
            "(空日志)".to_string()
        } else {
            parts.join(" · ")
        };
        ctx.begin_step("log");
        ctx.log(&text, &level);
        ctx.finish_step(
            "log",
            Some(
                value
                    .as_ref()
                    .map(preview_value)
                    .unwrap_or_else(|| text.clone()),
            ),
        );
        let mut out = Map::new();
        if let Some(v) = value {
            out.insert("value".to_string(), v);
        }
        Ok(NodeOutcome::done(out))
    }
}

struct DebugAssertExec;
#[async_trait]
impl NodeExecutor for DebugAssertExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("check");
        let ok = ctx
            .read_input("condition")
            .await?
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let msg = stringify_val(ctx.read_input("message").await?.as_ref());
        let msg = if msg.is_empty() {
            "断言条件不成立".to_string()
        } else {
            msg
        };
        if !ok {
            return Err(ExecError::Runtime(msg));
        }
        ctx.log(&format!("断言通过 · {}", msg), "good");
        ctx.finish_step("check", None);
        Ok(NodeOutcome::done(Map::new()))
    }
}

struct DataSelectExec;
#[async_trait]
impl NodeExecutor for DataSelectExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("select");
        let cond = ctx
            .read_input("condition")
            .await?
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let val = if cond {
            ctx.read_input("whenTrue").await?
        } else {
            ctx.read_input("whenFalse").await?
        };
        ctx.finish_step("select", None);
        let mut out = Map::new();
        if let Some(v) = val {
            out.insert("value".to_string(), v);
        }
        Ok(NodeOutcome::pure(out))
    }
}

struct DataLengthExec;
#[async_trait]
impl NodeExecutor for DataLengthExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("count");
        let len = match ctx.read_input("value").await? {
            Some(Value::Array(a)) => a.len(),
            Some(Value::String(s)) => s.chars().count(),
            Some(Value::Object(m)) => m.len(),
            _ => 0,
        };
        ctx.finish_step("count", Some(len.to_string()));
        let mut out = Map::new();
        out.insert("length".to_string(), json!(len));
        Ok(NodeOutcome::pure(out))
    }
}

struct DataNowExec;
#[async_trait]
impl NodeExecutor for DataNowExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("now");
        let fmt = ctx
            .config_value("format")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "YYYY-MM-DD_HH-mm-ss".to_string());
        let now = Local::now();
        let text = match fmt.as_str() {
            "ISO" => now.to_utc().to_rfc3339(),
            "YYYY-MM-DD" => now.format("%Y-%m-%d").to_string(),
            "YYYY-MM-DD HH:mm:ss" => now.format("%Y-%m-%d %H:%M:%S").to_string(),
            _ => now.format("%Y-%m-%d_%H-%M-%S").to_string(),
        };
        let ts = now.timestamp_millis();
        ctx.finish_step("now", Some(text.clone()));
        let mut out = Map::new();
        out.insert("text".to_string(), Value::String(text));
        out.insert("timestamp".to_string(), json!(ts));
        Ok(NodeOutcome::pure(out))
    }
}

pub fn register_net_exec_and_utils(reg: &mut CoreRegistry) {
    let mut http = spec(
        "net.http",
        "HTTP 请求",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("url", "请求地址", "Text"),
            PortSpec::new("body", "请求体", "Any"),
            PortSpec::new("headers", "请求头", "JSON"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("status", "状态码", "Number"),
            PortSpec::new("text", "响应文本", "Text"),
            PortSpec::new("json", "响应 JSON", "JSON"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("request", "发送 HTTP 请求"), StepSpec::new("response", "解析响应")],
    );
    http.defaults.insert("method".to_string(), json!("GET"));
    http.defaults.insert("timeoutMs".to_string(), json!(15000));
    reg.register(http, Arc::new(NetHttpExec));

    let mut list_dir = spec(
        "file.list-dir",
        "扫描目录",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("dir", "相对目录", "Text"),
            PortSpec::new("extensions", "扩展名过滤", "Text"),
        ],
        vec![
            exec_done(),
            PortSpec::new("files", "文件列表", "File[]"),
            PortSpec::new("images", "图片列表", "Image[]"),
            PortSpec::new("count", "数量", "Number"),
        ],
        vec![StepSpec::new("scan", "扫描目录文件")],
    );
    list_dir.defaults.insert("dir".to_string(), json!("."));
    list_dir.defaults.insert("recursive".to_string(), Value::Bool(false));
    reg.register(list_dir, Arc::new(FileListDirExec));

    let mut sys_exec = spec(
        "system.exec",
        "本地命令",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("command", "命令", "Text"),
            PortSpec::new("args", "参数", "Text"),
            PortSpec::new("cmd", "命令数组", "JSON"),
            PortSpec::new("cwd", "执行目录", "Text"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("stdout", "标准输出", "Text"),
            PortSpec::new("stderr", "标准错误", "Text"),
            PortSpec::new("exitCode", "退出码", "Number"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("exec", "执行本地命令")],
    );
    sys_exec.defaults.insert("timeoutMs".to_string(), json!(30000));
    sys_exec
        .defaults
        .insert("confirmBeforeRun".to_string(), Value::Bool(false));
    reg.register(sys_exec, Arc::new(SystemExecExec));

    let mut dlog = spec(
        "debug.log",
        "打印日志",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("value", "数据", "T"),
            PortSpec::new("label", "前缀", "Text"),
        ],
        vec![exec_done(), PortSpec::new("value", "数据", "T")],
        vec![StepSpec::new("log", "输出日志")],
    );
    dlog.defaults.insert("level".to_string(), json!("info"));
    reg.register(dlog, Arc::new(DebugLogExec));

    let mut dassert = spec(
        "debug.assert",
        "断言校验",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("condition", "条件", "Boolean"),
            PortSpec::new("message", "失败信息", "Text"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("check", "校验断言条件")],
    );
    dassert.defaults.insert("condition".to_string(), Value::Bool(true));
    dassert
        .defaults
        .insert("message".to_string(), json!("断言条件不成立"));
    reg.register(dassert, Arc::new(DebugAssertExec));

    let mut dsel = spec(
        "data.select",
        "条件选择",
        NodeMode::Pure,
        vec![
            PortSpec::new("condition", "条件", "Boolean"),
            PortSpec::new("whenTrue", "成立值", "T"),
            PortSpec::new("whenFalse", "不成立值", "T"),
        ],
        vec![PortSpec::new("value", "结果", "T")],
        vec![StepSpec::new("select", "按条件取值")],
    );
    dsel.defaults.insert("condition".to_string(), Value::Bool(false));
    reg.register(dsel, Arc::new(DataSelectExec));

    reg.register(
        spec(
            "data.length",
            "计算长度",
            NodeMode::Pure,
            vec![PortSpec::new("value", "列表/文本", "Any")],
            vec![PortSpec::new("length", "长度", "Number")],
            vec![StepSpec::new("count", "统计数量")],
        ),
        Arc::new(DataLengthExec),
    );

    let mut dnow = spec(
        "data.now",
        "当前时间",
        NodeMode::Pure,
        vec![],
        vec![
            PortSpec::new("text", "时间文本", "Text"),
            PortSpec::new("timestamp", "时间戳", "Number"),
        ],
        vec![StepSpec::new("now", "读取当前时间")],
    );
    dnow.defaults
        .insert("format".to_string(), json!("YYYY-MM-DD_HH-mm-ss"));
    reg.register(dnow, Arc::new(DataNowExec));
}
