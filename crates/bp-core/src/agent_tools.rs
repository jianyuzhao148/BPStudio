//! Pure-Rust Agent capabilities for `ai.agent`:
//! - Skills prompt injection (`parse_skill_markdown`, `build_skills_prompt`)
//! - Native MCP client over HTTP (JSON & SSE) and stdio (NDJSON JSON-RPC 2.0)
//! - Interactive `ask_user` tool backed by `ctx.pause(reason: "question")`
//! - `blueprintTools` (`list_blueprints` & `run_blueprint`) with `callId` nested event streaming
//! - Unified multi-provider tool-calling loop (OpenAI / Gemini / Anthropic)

use crate::ai_http::{compact_tool_output, ChatTurn, EncodedImage, ModelResponse};
use crate::engine::{
    run_blueprint, AiProviderConfig, CancelToken, ExecError, McpServerConfig, NodeContext,
    PauseRequest, ResumeDecision, RunOptions, SkillConfig,
};
use crate::script::compile_blueprint_script;
use crate::security::{filter_child_env, is_inside_dir};
use crate::types::{BlueprintDoc, PortSpec};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use uuid::Uuid;

pub const ASK_USER_TOOL_NAME: &str = "ask_user";
pub const LIST_BLUEPRINTS_TOOL_NAME: &str = "list_blueprints";
pub const RUN_BLUEPRINT_TOOL_NAME: &str = "run_blueprint";

pub const INTERACTIVE_SYSTEM_HINT: &str = "当任务需求存在歧义、缺少关键上下文或需要用户做方案决策时，请调用 ask_user 工具向用户提问，收到用户答复后再继续完成任务；如果信息已充分，请直接完成不要多余打扰。";
pub const BLUEPRINT_TOOLS_SYSTEM_HINT: &str = "你可以使用蓝图调度工具（list_blueprints、run_blueprint）按需发现并调用可复用的子蓝图或外部蓝图：\n1. 先调用 list_blueprints 获取可用的子蓝图 ID、外部 .bp 路径及其声明的 inputs / outputs 签名；\n2. 再调用 run_blueprint 传入准确的目标和 inputs，等待其完成并依据返回的结构化 outputs 继续推理。";

const MAX_TOOL_OUTPUT_CHARS: usize = 16_000;
const MAX_TOOL_ROUNDS: usize = 12;

// ============================================================================
// 1. Skills
// ============================================================================

pub fn parse_skill_markdown(markdown: &str, fallback_id: &str) -> SkillConfig {
    let text = markdown
        .strip_prefix('\u{feff}')
        .unwrap_or(markdown)
        .replace("\r\n", "\n");
    let mut name = String::new();
    let mut description = String::new();
    let mut content = text.trim().to_string();
    if let Some(rest) = text.strip_prefix("---\n") {
        if let Some(end_idx) = rest.find("\n---") {
            let fm = &rest[..end_idx];
            let body = rest[end_idx + 4..].trim_start_matches('\n');
            for line in fm.lines() {
                if let Some((k, v)) = line.trim().split_once(':') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = v.trim().trim_matches(|c| c == '"' || c == '\'').to_string();
                    if key == "name" {
                        name = val;
                    } else if key == "description" {
                        description = val;
                    }
                }
            }
            content = body.trim().to_string();
        }
    }
    let final_name = if name.is_empty() {
        fallback_id.to_string()
    } else {
        name
    };
    SkillConfig {
        id: fallback_id.to_string(),
        name: final_name,
        description,
        content,
    }
}

pub fn build_skills_prompt(skills: &[SkillConfig]) -> String {
    if skills.is_empty() {
        return String::new();
    }
    let blocks: Vec<String> = skills
        .iter()
        .map(|s| {
            let desc_attr = if s.description.is_empty() {
                String::new()
            } else {
                format!(" description=\"{}\"", s.description)
            };
            let body = if s.content.is_empty() {
                "(无附加指令)"
            } else {
                s.content.as_str()
            };
            format!("<skill id=\"{}\" name=\"{}\"{}>\n{}\n</skill>", s.id, s.name, desc_attr, body)
        })
        .collect();
    format!(
        "以下是已挂载的 Skills 指导规范，请在本次任务中严格遵循：\n\n{}",
        blocks.join("\n\n")
    )
}

// ============================================================================
// 2. Native MCP Client (HTTP JSON/SSE + stdio NDJSON)
// ============================================================================

#[derive(Debug, Clone)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    /// Origin: `"builtin"` or MCP server id
    pub source_id: String,
    /// Original tool name on the MCP server (may differ from namespaced `name`)
    pub remote_name: String,
}

fn parse_mcp_jsonrpc_response(text: &str, expected_id: u64) -> Option<Value> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            if let Some(arr) = parsed.as_array() {
                return arr
                    .iter()
                    .find(|item| item.get("id").and_then(|v| v.as_u64()) == Some(expected_id))
                    .cloned()
                    .or_else(|| arr.first().cloned());
            }
            return Some(parsed);
        }
    }
    let mut matched = None;
    for line in trimmed.lines() {
        let Some(body) = line.strip_prefix("data:").map(str::trim) else {
            continue;
        };
        if body.is_empty() || body == "[DONE]" {
            continue;
        }
        if let Ok(msg) = serde_json::from_str::<Value>(body) {
            if msg.get("id").and_then(|v| v.as_u64()) == Some(expected_id) {
                return Some(msg);
            }
            if msg.get("result").is_some() || msg.get("error").is_some() {
                matched = Some(msg);
            }
        }
    }
    matched
}

pub fn format_mcp_tool_result(result: &Value) -> String {
    if result.is_null() {
        return String::new();
    }
    if let Some(s) = result.as_str() {
        return s.to_string();
    }
    if let Some(arr) = result.get("content").and_then(|v| v.as_array()) {
        let parts: Vec<String> = arr
            .iter()
            .map(|item| {
                if let Some(s) = item.as_str() {
                    return s.to_string();
                }
                if item.get("type").and_then(|v| v.as_str()) == Some("text") {
                    if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                        return t.to_string();
                    }
                }
                if item.get("type").and_then(|v| v.as_str()) == Some("resource") {
                    if let Some(t) = item.pointer("/resource/text").and_then(|v| v.as_str()) {
                        return t.to_string();
                    }
                }
                serde_json::to_string(item).unwrap_or_default()
            })
            .collect();
        return parts.join("\n");
    }
    serde_json::to_string(result).unwrap_or_default()
}

struct StdioMcpInner {
    _child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

enum McpTransportImpl {
    Http {
        client: reqwest::Client,
        session_id: Mutex<Option<String>>,
    },
    Stdio(Box<Mutex<StdioMcpInner>>),
}

pub struct McpClient {
    pub config: McpServerConfig,
    next_id: std::sync::atomic::AtomicU64,
    transport: McpTransportImpl,
}

impl McpClient {
    pub async fn connect(
        config: McpServerConfig,
        allowed_env: &[String],
        cwd: Option<&Path>,
        cancel: &CancelToken,
    ) -> Result<Arc<Self>, String> {
        let transport = if config.transport == "stdio" {
            if config.command.trim().is_empty() {
                return Err(format!("MCP 服务「{}」缺少 stdio 命令", config.name));
            }
            let host_env: HashMap<String, String> = std::env::vars().collect();
            let mut safe_env = filter_child_env(&host_env, allowed_env);
            for (k, v) in &config.env {
                safe_env.insert(k.clone(), v.clone());
            }
            let mut cmd = Command::new(&config.command);
            cmd.args(&config.args)
                .env_clear()
                .envs(&safe_env)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            if let Some(dir) = cwd {
                cmd.current_dir(dir);
            }
            #[cfg(windows)]
            {
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("无法启动 MCP 服务「{}」：{}", config.name, e))?;
            let stdin = child
                .stdin
                .take()
                .ok_or_else(|| "无法打开 MCP stdin".to_string())?;
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| "无法打开 MCP stdout".to_string())?;
            McpTransportImpl::Stdio(Box::new(Mutex::new(StdioMcpInner {
                _child: child,
                stdin,
                stdout: BufReader::new(stdout),
            })))
        } else {
            if config.url.trim().is_empty() {
                return Err(format!("MCP 服务「{}」缺少 HTTP URL", config.name));
            }
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(60))
                .build()
                .map_err(|e| format!("创建 MCP HTTP 客户端失败：{}", e))?;
            McpTransportImpl::Http {
                client,
                session_id: Mutex::new(None),
            }
        };

        let mcp = Arc::new(Self {
            config,
            next_id: std::sync::atomic::AtomicU64::new(1),
            transport,
        });
        let _ = mcp
            .rpc(
                "initialize",
                json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": { "name": "BP Studio", "version": "0.1.0" },
                }),
                false,
                cancel,
            )
            .await?;
        let _ = mcp
            .rpc("notifications/initialized", json!({}), true, cancel)
            .await;
        Ok(mcp)
    }

    async fn rpc(
        &self,
        method: &str,
        params: Value,
        is_notification: bool,
        cancel: &CancelToken,
    ) -> Result<Value, String> {
        let id = self
            .next_id
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let payload = if is_notification {
            json!({ "jsonrpc": "2.0", "method": method, "params": params })
        } else {
            json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
        };

        match &self.transport {
            McpTransportImpl::Http { client, session_id } => {
                let mut req = client
                    .post(&self.config.url)
                    .header("Content-Type", "application/json")
                    .header("Accept", "application/json, text/event-stream");
                for (k, v) in &self.config.headers {
                    req = req.header(k, v);
                }
                if !self.config.auth_token.is_empty() {
                    req = req.bearer_auth(&self.config.auth_token);
                }
                if let Some(ref sid) = *session_id.lock().await {
                    req = req.header("Mcp-Session-Id", sid);
                }
                let resp = tokio::select! {
                    r = req.json(&payload).send() => r.map_err(|e| format!("MCP 服务「{}」请求失败：{}", self.config.name, e))?,
                    _ = cancel.cancelled() => return Err("运行已停止".to_string()),
                };
                if let Some(sid) = resp
                    .headers()
                    .get("mcp-session-id")
                    .and_then(|v| v.to_str().ok())
                {
                    *session_id.lock().await = Some(sid.to_string());
                }
                if is_notification {
                    return Ok(Value::Null);
                }
                let st = resp.status();
                let txt = tokio::select! {
                    r = resp.text() => r.map_err(|e| format!("读取 MCP 响应失败：{}", e))?,
                    _ = cancel.cancelled() => return Err("运行已停止".to_string()),
                };
                if !st.is_success() {
                    return Err(format!(
                        "MCP 服务「{}」HTTP {}：{}",
                        self.config.name,
                        st.as_u16(),
                        txt.chars().take(160).collect::<String>()
                    ));
                }
                let msg = parse_mcp_jsonrpc_response(&txt, id)
                    .ok_or_else(|| format!("MCP 服务「{}」返回了空响应", self.config.name))?;
                if let Some(err) = msg.get("error").filter(|v| !v.is_null()) {
                    let m = err
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("未知错误");
                    return Err(format!("MCP 错误 ({})：{}", self.config.name, m));
                }
                Ok(msg.get("result").cloned().unwrap_or(Value::Null))
            }
            McpTransportImpl::Stdio(inner) => {
                let mut line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
                line.push('\n');
                let mut g = inner.lock().await;
                g.stdin
                    .write_all(line.as_bytes())
                    .await
                    .map_err(|e| format!("写入 MCP stdin 失败：{}", e))?;
                g.stdin
                    .flush()
                    .await
                    .map_err(|e| format!("刷新 MCP stdin 失败：{}", e))?;
                if is_notification {
                    return Ok(Value::Null);
                }
                loop {
                    let mut resp_line = String::new();
                    let read_res = tokio::select! {
                        r = tokio::time::timeout(Duration::from_secs(60), g.stdout.read_line(&mut resp_line)) => r,
                        _ = cancel.cancelled() => return Err("运行已停止".to_string()),
                    };
                    match read_res {
                        Err(_) => return Err(format!("MCP 服务「{}」响应超时", self.config.name)),
                        Ok(Err(e)) => return Err(format!("读取 MCP stdout 失败：{}", e)),
                        Ok(Ok(0)) => {
                            return Err(format!("MCP 服务「{}」进程已提前退出", self.config.name))
                        }
                        Ok(Ok(_)) => {}
                    }
                    let trimmed = resp_line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                        continue;
                    };
                    if msg.get("id").and_then(|v| v.as_u64()) != Some(id) {
                        // Skip server notifications / unrelated lines
                        continue;
                    }
                    if let Some(err) = msg.get("error").filter(|v| !v.is_null()) {
                        let m = err
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("未知错误");
                        return Err(format!("MCP 错误 ({})：{}", self.config.name, m));
                    }
                    return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        }
    }

    pub async fn list_tools(&self, cancel: &CancelToken) -> Result<Vec<ToolDefinition>, String> {
        let res = self.rpc("tools/list", json!({}), false, cancel).await?;
        let mut out = Vec::new();
        if let Some(arr) = res.get("tools").and_then(|v| v.as_array()) {
            for t in arr {
                let Some(remote_name) = t.get("name").and_then(|v| v.as_str()) else {
                    continue;
                };
                let desc = t
                    .get("description")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let schema = t
                    .get("inputSchema")
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                out.push(ToolDefinition {
                    name: remote_name.to_string(),
                    description: desc,
                    input_schema: schema,
                    source_id: self.config.id.clone(),
                    remote_name: remote_name.to_string(),
                });
            }
        }
        Ok(out)
    }

    pub async fn call_tool(
        &self,
        name: &str,
        args: Value,
        cancel: &CancelToken,
    ) -> Result<String, String> {
        let res = self
            .rpc(
                "tools/call",
                json!({
                    "name": name,
                    "arguments": if args.is_object() { args } else { json!({}) },
                }),
                false,
                cancel,
            )
            .await?;
        Ok(compact_tool_output(
            &format_mcp_tool_result(&res),
            MAX_TOOL_OUTPUT_CHARS,
        ))
    }
}

// ============================================================================
// 3. Interactive `ask_user` Tool (`sdk/agent-question.cjs` 1:1 port)
// ============================================================================

pub fn ask_user_tool_def() -> ToolDefinition {
    ToolDefinition {
        name: ASK_USER_TOOL_NAME.to_string(),
        description: "当任务需求存在歧义、缺少必要前提或面临关键方案抉择时，暂停执行并向用户提出结构化问题，等待用户选择或输入回复后继续执行。".to_string(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "question": { "type": "string", "description": "向用户提出的具体问题（简明清晰）" },
                "options": { "type": "array", "items": { "type": "string" }, "description": "可选：提供给用户点选的推荐选项列表" },
                "multiSelect": { "type": "boolean", "description": "可选：是否允许多选，默认 false" },
                "allowCustom": { "type": "boolean", "description": "可选：是否允许用户输入自定义补充回答，默认 true" },
                "context": { "type": "string", "description": "可选：为什么需要用户确认的简短背景说明" },
                "questions": {
                    "type": "array",
                    "description": "可选：一次提出多个关联问题时使用",
                    "items": {
                        "type": "object",
                        "properties": {
                            "question": { "type": "string" },
                            "options": { "type": "array", "items": { "type": "string" } },
                            "multiSelect": { "type": "boolean" },
                            "allowCustom": { "type": "boolean" },
                            "context": { "type": "string" }
                        },
                        "required": ["question"]
                    }
                }
            }
        }),
        source_id: "builtin".to_string(),
        remote_name: ASK_USER_TOOL_NAME.to_string(),
    }
}

pub fn normalize_ask_user_request(raw: &Value) -> (Vec<Value>, String) {
    let raw_list: Vec<Value> = if let Some(arr) = raw.get("questions").and_then(|v| v.as_array()) {
        if !arr.is_empty() {
            arr.iter().take(6).cloned().collect()
        } else {
            vec![raw.clone()]
        }
    } else {
        vec![raw.clone()]
    };
    let mut questions = Vec::new();
    for (idx, item) in raw_list.iter().enumerate() {
        let q_text = item
            .get("question")
            .or_else(|| item.get("prompt"))
            .or_else(|| item.get("message"))
            .or_else(|| item.get("title"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("请补充或确认后续执行所需信息。")
            .chars()
            .take(1200)
            .collect::<String>();
        let mut seen = HashSet::new();
        let options: Vec<String> = item
            .get("options")
            .or_else(|| item.get("choices"))
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|o| {
                        let s = o
                            .as_str()
                            .or_else(|| o.get("label").and_then(|v| v.as_str()))
                            .or_else(|| o.get("text").and_then(|v| v.as_str()))
                            .map(str::trim)
                            .unwrap_or("");
                        if s.is_empty() || !seen.insert(s.to_string()) {
                            None
                        } else {
                            Some(s.chars().take(160).collect())
                        }
                    })
                    .take(12)
                    .collect()
            })
            .unwrap_or_default();
        let multi_select = item
            .get("multiSelect")
            .or_else(|| item.get("is_multi_select"))
            .or_else(|| item.get("multiple"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let allow_custom =
            !(item.get("allowCustom").and_then(|v| v.as_bool()) == Some(false) && !options.is_empty());
        let q_ctx = item
            .get("context")
            .or_else(|| item.get("detail"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .chars()
            .take(800)
            .collect::<String>();
        let q_id = item
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(40).collect::<String>())
            .unwrap_or_else(|| format!("q{}", idx + 1));
        let mut qobj = json!({
            "id": q_id,
            "question": q_text,
            "options": options,
            "multiSelect": multi_select,
            "allowCustom": allow_custom,
        });
        if !q_ctx.is_empty() {
            qobj["context"] = Value::String(q_ctx);
        }
        questions.push(qobj);
    }
    let top_ctx = raw
        .get("context")
        .and_then(|v| v.as_str())
        .or_else(|| {
            questions
                .first()
                .and_then(|q| q.get("context"))
                .and_then(|v| v.as_str())
        })
        .unwrap_or("")
        .trim()
        .chars()
        .take(800)
        .collect::<String>();
    (questions, top_ctx)
}

pub fn format_question_answer_for_agent(questions: &[Value], decision: &ResumeDecision) -> String {
    if decision.action == "reject" {
        return if decision.comment.trim().is_empty() {
            "用户跳过了此提问。请勿强行执行未经确认的高风险改动，按现有信息谨慎继续或明确说明限制。"
                .to_string()
        } else {
            format!("用户跳过了此提问，补充说明：{}", decision.comment.trim())
        };
    }
    let answers = decision
        .answers
        .as_ref()
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let direct = decision.answer.as_deref().unwrap_or("").trim();
    let fmt_entry = |entry: &Value| -> String {
        if let Some(s) = entry.as_str() {
            return s.trim().to_string();
        }
        let sel: Vec<&str> = entry
            .get("selected")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().filter_map(|v| v.as_str()).filter(|s| !s.trim().is_empty()).collect())
            .unwrap_or_default();
        let txt = entry.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
        if !sel.is_empty() && !txt.is_empty() {
            format!("{}（补充：{}）", sel.join("、"), txt)
        } else if !sel.is_empty() {
            sel.join("、")
        } else {
            txt.to_string()
        }
    };
    if questions.len() <= 1 {
        let first = answers.first().map(fmt_entry).unwrap_or_else(|| direct.to_string());
        if first.is_empty() && decision.comment.trim().is_empty() {
            return "用户已确认继续，未提供额外补充说明。".to_string();
        }
        if !decision.comment.trim().is_empty() && decision.comment.trim() != first {
            return if first.is_empty() {
                decision.comment.trim().to_string()
            } else {
                format!("{}\n补充：{}", first, decision.comment.trim())
            };
        }
        return first;
    }
    let mut lines = Vec::new();
    for (idx, q) in questions.iter().enumerate() {
        let qid = q.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let qtxt = q.get("question").and_then(|v| v.as_str()).unwrap_or("");
        let matched = answers
            .iter()
            .find(|a| a.get("id").and_then(|v| v.as_str()) == Some(qid))
            .or_else(|| answers.get(idx));
        let ans = matched.map(fmt_entry).filter(|s| !s.is_empty()).unwrap_or_else(|| "(未填写)".to_string());
        lines.push(format!("{}. {}\n答复：{}", idx + 1, qtxt, ans));
    }
    if !decision.comment.trim().is_empty() {
        lines.push(format!("补充说明：{}", decision.comment.trim()));
    }
    lines.join("\n\n")
}

pub async fn execute_ask_user_tool(
    ctx: &mut NodeContext<'_>,
    args: &Value,
) -> Result<String, ExecError> {
    if !ctx.has_pause_handler() {
        return Ok("当前运行环境为非交互模式（无用户终端），无法等待人工回复。请基于现有上下文做出最稳妥的自主决策并明确说明假设。".to_string());
    }
    let (questions, context_note) = normalize_ask_user_request(args);
    let label = ctx
        .indexed
        .node
        .name
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&ctx.indexed.spec.label)
        .to_string();
    let first_q = questions
        .first()
        .and_then(|q| q.get("question"))
        .and_then(|v| v.as_str())
        .unwrap_or("等待回复");
    let req = PauseRequest {
        allow_trigger_reply: true,
        is_workflow_pause: false,
        pause_id: Uuid::new_v4().to_string(),
        run_id: String::new(),
        node_id: ctx.indexed.node.id.clone(),
        node_label: label.clone(),
        activation_id: ctx.activation_id.clone(),
        loop_path: Vec::new(),
        reason: "question".to_string(),
        title: format!("Agent 提问 · {}", label),
        note: context_note,
        data: json!({ "questions": questions }),
        data_type: Some("JSON".to_string()),
        data_preview: first_q.chars().take(180).collect(),
        editable: false,
        has_reject_branch: true,
        questions: questions.clone(),
        subgraph_id: None,
    };
    let decision = ctx.pause(req).await?;
    if decision.action == "reject"
        && ctx.config_value("blueprintTools").as_ref().and_then(Value::as_str)
            .is_some_and(|mode| is_review_mode(&mode.trim().to_ascii_lowercase()))
    {
        ctx.review_submitted = true;
    }
    Ok(format_question_answer_for_agent(&questions, &decision))
}

// ============================================================================
// 4. `blueprintTools` (`list_blueprints` & `run_blueprint`)
// ============================================================================

pub fn list_blueprints_tool_def() -> ToolDefinition {
    ToolDefinition {
        name: LIST_BLUEPRINTS_TOOL_NAME.to_string(),
        description: "列出当前蓝图内可调用的子蓝图（subgraph）以及调度范围内可调用的外部蓝图文件（*.bp），返回每个蓝图的名称、说明、输入引脚（inputs）与输出引脚（outputs）。".to_string(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "dir": { "type": "string", "description": "可选：绝对目录或相对蓝图文件的目录" },
                "recursive": { "type": "boolean", "description": "可选：是否递归扫描子目录，默认 true" }
            }
        }),
        source_id: "builtin".to_string(),
        remote_name: LIST_BLUEPRINTS_TOOL_NAME.to_string(),
    }
}

pub fn run_blueprint_tool_def() -> ToolDefinition {
    ToolDefinition {
        name: RUN_BLUEPRINT_TOOL_NAME.to_string(),
        description: "调用一个当前蓝图内的子蓝图（targetType='subgraph'）或指定的外部蓝图文件（targetType='blueprint'），按其声明的 inputs 传参并等待执行完成，返回结构化 outputs 与执行摘要。".to_string(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "targetType": { "type": "string", "enum": ["subgraph", "blueprint"] },
                "subgraphId": { "type": "string" },
                "path": { "type": "string" },
                "inputs": { "type": "object" }
            }
        }),
        source_id: "builtin".to_string(),
        remote_name: RUN_BLUEPRINT_TOOL_NAME.to_string(),
    }
}

fn summarize_pins(pins: &[PortSpec]) -> Vec<Value> {
    pins.iter()
        .map(|p| {
            json!({
                "id": p.id,
                "label": if p.label.is_empty() { &p.id } else { &p.label },
                "type": p.port_type,
            })
        })
        .collect()
}

pub fn coerce_blueprint_input_value(pin: &PortSpec, raw: &Value) -> Value {
    let ty = pin.port_type.as_str();
    if let Some(inner) = ty.strip_suffix("[]") {
        let list: Vec<Value> = match raw {
            Value::Array(arr) => arr.clone(),
            Value::String(s) => serde_json::from_str::<Vec<Value>>(s).unwrap_or_else(|_| vec![raw.clone()]),
            _ => vec![raw.clone()],
        };
        let inner_pin = PortSpec::new(&pin.id, &pin.label, inner);
        return Value::Array(
            list.iter()
                .map(|el| coerce_blueprint_input_value(&inner_pin, el))
                .collect(),
        );
    }
    match ty {
        "Image" => match raw {
            Value::String(s) => json!({ "kind": "image", "path": s }),
            _ => raw.clone(),
        },
        "File" => match raw {
            Value::String(s) => json!({ "kind": "file", "path": s }),
            _ => raw.clone(),
        },
        "Text" => match raw {
            Value::String(s) => Value::String(s.clone()),
            Value::Number(n) => Value::String(n.to_string()),
            Value::Bool(b) => Value::String(b.to_string()),
            _ => Value::String(serde_json::to_string(raw).unwrap_or_default()),
        },
        "Number" => match raw {
            Value::Number(_) => raw.clone(),
            Value::String(s) => s
                .trim()
                .parse::<f64>()
                .ok()
                .and_then(serde_json::Number::from_f64)
                .map(Value::Number)
                .unwrap_or_else(|| raw.clone()),
            _ => raw.clone(),
        },
        "Boolean" => match raw {
            Value::Bool(_) => raw.clone(),
            Value::String(s) if s == "true" => Value::Bool(true),
            Value::String(s) if s == "false" => Value::Bool(false),
            _ => raw.clone(),
        },
        "JSON" | "Record" | "XML" => match raw {
            Value::String(s) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| raw.clone()),
            _ => raw.clone(),
        },
        _ => raw.clone(),
    }
}

fn scan_bp_files_recursive(
    root: &Path,
    cur: &Path,
    recursive: bool,
    out: &mut Vec<PathBuf>,
    limit: usize,
) {
    if out.len() >= limit {
        return;
    }
    let Ok(rd) = std::fs::read_dir(cur) else {
        return;
    };
    for entry in rd.flatten() {
        if out.len() >= limit {
            break;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || matches!(name.as_str(), "node_modules" | "target" | "dist") {
            continue;
        }
        if ft.is_dir() {
            if recursive {
                scan_bp_files_recursive(root, &p, recursive, out, limit);
            }
        } else if ft.is_file() && crate::is_blueprint_path(&name) {
            if let Ok(canon) = std::fs::canonicalize(&p) {
                if crate::is_blueprint_path(&canon) && is_inside_dir(root, &canon) {
                    out.push(canon);
                }
            }
        }
    }
}

pub(crate) mod listed;
mod review;

pub(crate) fn is_review_mode(mode: &str) -> bool {
    matches!(mode, "recent-review" | "listed-review")
}

pub(crate) fn uses_target_snapshot(mode: &str) -> bool {
    is_recent_mode(mode) || mode == "listed-review"
}

pub(crate) fn is_recent_mode(mode: &str) -> bool {
    mode.eq_ignore_ascii_case("recent") || mode.eq_ignore_ascii_case("recent-review")
}

// Resolve once per Agent activation. A save between list and run must not swap
// the document whose signature the model just inspected.
fn load_recent_targets(
    source: &crate::engine::RecentBlueprintSource,
    registry: &crate::engine::CoreRegistry,
) -> Vec<(PathBuf, BlueprintDoc)> {
    let (caller, paths) = source();
    let mut seen = HashSet::new();
    if let Some(path) = caller {
        seen.insert(std::fs::canonicalize(&path).unwrap_or(path));
    }
    paths
        .into_iter()
        .filter_map(|path| {
            let path = std::fs::canonicalize(path).ok()?;
            if !path.is_file() || !crate::is_blueprint_path(&path) || !seen.insert(path.clone())
            {
                return None;
            }
            let raw = std::fs::read_to_string(&path).ok()?;
            let doc = crate::external::parse_child(&raw, &registry.specs, false).ok()?;
            Some((path, doc))
        })
        .collect()
}

pub(crate) async fn prepare_recent_blueprints(ctx: &mut NodeContext<'_>) -> Result<(), ExecError> {
    let source = ctx
        .recent_source()
        .ok_or_else(|| ExecError::Runtime("宿主未提供最近蓝图".into()))?;
    let registry = ctx.registry_arc();
    ctx.blueprint_targets =
        tokio::task::spawn_blocking(move || load_recent_targets(&source, &registry))
            .await
            .map_err(|err| ExecError::Runtime(err.to_string()))?;
    Ok(())
}

pub(crate) async fn prepare_targets(ctx: &mut NodeContext<'_>, mode: &str) -> Result<(), ExecError> {
    if mode != "listed-review" {
        return prepare_recent_blueprints(ctx).await;
    }
    let dir = ctx.workspace_path();
    let paths = ctx.config_value("blueprintPaths").unwrap_or(Value::Null);
    let registry = ctx.registry_arc();
    ctx.blueprint_targets = tokio::task::spawn_blocking(move || listed::load(dir.as_deref(), &paths, &registry.specs))
        .await
        .map_err(|err| ExecError::Runtime(err.to_string()))??;
    Ok(())
}

pub fn execute_list_blueprints_tool(
    ctx: &NodeContext<'_>,
    mode: &str,
    default_dir: &str,
    args: &Value,
) -> Value {
    if !matches!(
        mode,
        "subgraphs" | "workspace" | "recent" | "recent-review" | "listed-review"
    ) {
        return json!({
            "mode": mode,
            "subgraphs": [],
            "blueprints": [],
        });
    }
    let doc = ctx.document();
    let subgraphs: Vec<Value> = doc
        .subgraphs
        .iter()
        .map(|sg| {
            json!({
                "id": sg.id,
                "name": if sg.name.is_empty() { &sg.id } else { &sg.name },
                "inputs": summarize_pins(&sg.inputs),
                "outputs": summarize_pins(&sg.outputs),
            })
        })
        .collect();

    let mut blueprints = Vec::new();
    if uses_target_snapshot(mode) {
        let registry = ctx.registry_arc();
        for (path, target) in &ctx.blueprint_targets {
            let audit = crate::audit::analyze_with_source(target, &target.nodes, &registry.specs, path.parent(), Some(path));
            blueprints.push(json!({
                "path": path,
                "name": target.name,
                "description": target.description,
                "parameters": if is_review_mode(mode) { review::signatures(target) } else { Vec::new() },
                "inputs": summarize_pins(&target.inputs),
                "outputs": summarize_pins(&target.outputs),
                "riskCounts": crate::audit::summarize(&target.nodes, &audit).risk_counts,
            }));
        }
    } else if mode == "workspace" {
        if let Some(ws) = ctx.workspace_path() {
            let canon_ws = std::fs::canonicalize(&ws).unwrap_or(ws);
            let sub = args
                .get("dir")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(if default_dir.trim().is_empty() { "." } else { default_dir.trim() });
            let recursive = args
                .get("recursive")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let scan_root = canon_ws.join(sub);
            if let Ok(canon_scan) = std::fs::canonicalize(&scan_root) {
                if canon_scan.is_dir() {
                    let mut files = Vec::new();
                    scan_bp_files_recursive(&canon_scan, &canon_scan, recursive, &mut files, 50);
                    let reg = ctx.registry_arc();
                    for f in files {
                        let rel = f
                            .strip_prefix(&canon_ws)
                            .unwrap_or(&f)
                            .to_string_lossy()
                            .replace('\\', "/");
                        if let Ok(raw) = std::fs::read_to_string(&f) {
                            let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
                            if let Ok(ext_doc) =
                                compile_blueprint_script(cleaned, &reg.specs, true)
                            {
                                let audit = crate::audit::analyze_with_source(
                                    &ext_doc, &ext_doc.nodes, &reg.specs, f.parent(), Some(&f),
                                );
                                blueprints.push(json!({
                                    "riskCounts": crate::audit::summarize(&ext_doc.nodes, &audit).risk_counts,
                                    "path": rel,
                                    "name": if ext_doc.name.is_empty() { rel.clone() } else { ext_doc.name },
                                    "description": ext_doc.description.unwrap_or_default(),
                                    "inputs": summarize_pins(&ext_doc.inputs),
                                    "outputs": summarize_pins(&ext_doc.outputs),
                                    "subgraphs": ext_doc.subgraphs.iter().map(|s| json!({
                                        "id": s.id,
                                        "name": s.name,
                                        "inputs": summarize_pins(&s.inputs),
                                        "outputs": summarize_pins(&s.outputs),
                                    })).collect::<Vec<_>>(),
                                }));
                            }
                        }
                    }
                }
            }
        }
    }

    json!({
        "mode": mode,
        "subgraphs": if is_review_mode(mode) { Vec::new() } else { subgraphs },
        "blueprints": blueprints,
    })
}

pub async fn execute_run_blueprint_tool(
    ctx: &mut NodeContext<'_>,
    mode: &str,
    args: &Value,
) -> Result<Value, ExecError> {
    if !matches!(
        mode,
        "subgraphs" | "workspace" | "recent" | "recent-review" | "listed-review"
    ) {
        return Err(ExecError::Runtime("当前 Agent 未开启蓝图调度权限".into()));
    }
    let path_arg = args
        .get("path")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    let sg_arg = args
        .get("subgraphId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    let target_type = args
        .get("targetType")
        .and_then(|v| v.as_str())
        .unwrap_or(if !path_arg.is_empty() { "blueprint" } else { "subgraph" });
    if is_review_mode(mode) && target_type != "blueprint" {
        return Err(ExecError::Runtime("参数确认模式只允许调用清单中的外部蓝图".into()));
    }
    let raw_inputs = args
        .get("inputs")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    let call_id = Uuid::new_v4().to_string();

    if target_type == "subgraph" {
        if sg_arg.is_empty() {
            return Err(ExecError::Runtime("run_blueprint 缺少 subgraphId".to_string()));
        }
        let sg = ctx
            .document()
            .subgraphs
            .iter()
            .find(|s| s.id == sg_arg)
            .cloned()
            .ok_or_else(|| ExecError::Runtime(format!("找不到子蓝图：{}", sg_arg)))?;
        let mut coerced = Map::new();
        for pin in &sg.inputs {
            if let Some(v) = raw_inputs.get(&pin.id) {
                coerced.insert(pin.id.clone(), coerce_blueprint_input_value(pin, v));
            }
        }
        let mut start_ev = Map::new();
        start_ev.insert("type".into(), json!("call-start"));
        start_ev.insert("callId".into(), json!(call_id));
        start_ev.insert("parentNodeId".into(), json!(ctx.indexed.node.id));
        start_ev.insert("targetType".into(), json!("subgraph"));
        start_ev.insert("subgraphId".into(), json!(sg.id));
        start_ev.insert("name".into(), json!(sg.name));
        ctx.emit_raw_event(start_ev);

        let result = ctx.run_subgraph(&sg.id, coerced).await;

        let mut end_ev = Map::new();
        end_ev.insert("type".into(), json!("call-end"));
        end_ev.insert("callId".into(), json!(call_id));
        end_ev.insert("parentNodeId".into(), json!(ctx.indexed.node.id));
        end_ev.insert("ok".into(), json!(result.is_ok()));
        ctx.emit_raw_event(end_ev);

        let outputs = result?;
        return Ok(json!({
            "ok": true,
            "callId": call_id,
            "targetType": "subgraph",
            "subgraphId": sg.id,
            "outputs": outputs,
        }));
    }

    if mode != "workspace" && !uses_target_snapshot(mode) {
        return Err(ExecError::Runtime(
            "当前 Agent 仅开启 subgraphs 调度权限，禁止调用外部蓝图".to_string(),
        ));
    }
    if path_arg.is_empty() {
        return Err(ExecError::Runtime("run_blueprint 缺少外部蓝图 path".to_string()));
    }
    let reg = ctx.registry_arc();
    let (resolved, calls, mut child_doc) = if uses_target_snapshot(mode) {
        // Already canonical. The file may have been deleted since listing.
        let (path, doc) = ctx.blueprint_targets
            .iter()
            .find(|(path, _)| path.to_str() == Some(path_arg))
            .cloned()
            .ok_or_else(|| ExecError::Runtime("目标不在本次可调用的蓝图清单中".into()))?;
        let calls = ctx.call_chain().enter(&path).map_err(ExecError::Runtime)?;
        (path, calls, doc)
    } else {
        ctx.call_chain()
            .load_for_run(ctx.workspace_path().as_deref(), path_arg, &reg.specs)
            .await
            .map_err(ExecError::Runtime)?
    };
    let mut coerced = Map::new();
    let bound = if mode == "listed-review" {
        listed::bind_image(ctx, &child_doc, &mut coerced).await?
    } else {
        None
    };
    let raw_inputs = if is_review_mode(mode) {
        review::confirm(ctx, &mut child_doc, raw_inputs, bound.as_deref(), &resolved).await?
    } else {
        raw_inputs
    };
    for pin in &child_doc.inputs {
        if let Some(v) = raw_inputs.get(&pin.id) {
            coerced.insert(pin.id.clone(), coerce_blueprint_input_value(pin, v));
        }
    }

    let mut start_ev = Map::new();
    start_ev.insert("type".into(), json!("call-start"));
    start_ev.insert("callId".into(), json!(call_id));
    start_ev.insert("parentNodeId".into(), json!(ctx.indexed.node.id));
    start_ev.insert("targetType".into(), json!("blueprint"));
    start_ev.insert("path".into(), json!(path_arg));
    start_ev.insert("name".into(), json!(child_doc.name));
    ctx.emit_raw_event(start_ev);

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
            depth: calls.depth,
            active_blueprints: calls.active,
            cancel: ctx.cancel_token(),
            on_event: ctx.on_event_sink(),
            pause_handler: ctx.pause_handler(),
            ..Default::default()
        },
    ))
    .await;

    let mut end_ev = Map::new();
    end_ev.insert("type".into(), json!("call-end"));
    end_ev.insert("callId".into(), json!(call_id));
    end_ev.insert("parentNodeId".into(), json!(ctx.indexed.node.id));
    end_ev.insert("ok".into(), json!(child_outcome.is_ok()));
    ctx.emit_raw_event(end_ev);

    let mut res = child_outcome?;
    if mode == "listed-review" && res.failures.is_empty() {
        ctx.result_image = listed::take_image(&child_doc, &mut res.workflow_outputs, resolved.parent())?;
    }
    Ok(json!({
        "ok": true,
        "callId": call_id,
        "targetType": "blueprint",
        "path": path_arg,
        "outputs": res.workflow_outputs,
        "failures": res.failures,
    }))
}

// ============================================================================
// 5. Unified Multi-Provider Tool Calling Loop (OpenAI / Gemini / Anthropic)
// ============================================================================

struct PendingToolCall {
    id: String,
    name: String,
    arguments: Value,
}

fn normalize_openai_chat_url(base: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else if let Some(prefix) = trimmed.strip_suffix("/responses") {
        format!("{}/chat/completions", prefix)
    } else {
        format!("{}/chat/completions", trimmed)
    }
}

fn normalize_anthropic_url(base: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    if trimmed.ends_with("/messages") {
        trimmed.to_string()
    } else if trimmed.ends_with("/v1") {
        format!("{}/messages", trimmed)
    } else {
        format!("{}/v1/messages", trimmed)
    }
}

fn normalize_gemini_url(base: &str, model: &str, api_key: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    let endpoint = if trimmed.contains(":generateContent") {
        trimmed.to_string()
    } else if trimmed.ends_with("/models") {
        format!("{}/{}:generateContent", trimmed, model)
    } else if trimmed.ends_with("/v1beta") || trimmed.ends_with("/v1") {
        format!("{}/models/{}:generateContent", trimmed, model)
    } else {
        format!("{}/v1beta/models/{}:generateContent", trimmed, model)
    };
    if endpoint.contains("key=") {
        endpoint
    } else if endpoint.contains('?') {
        format!("{}&key={}", endpoint, api_key)
    } else {
        format!("{}?key={}", endpoint, api_key)
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn invoke_provider_with_tools(
    ctx: &mut NodeContext<'_>,
    cfg: &AiProviderConfig,
    model: &str,
    system_prompt: &str,
    turns: &[ChatTurn],
    images: &[EncodedImage],
    tools: &[ToolDefinition],
    mcp_clients: &HashMap<String, Arc<McpClient>>,
    bp_mode: &str,
    bp_dir: &str,
    turn_num: u64,
    cancel: &CancelToken,
) -> Result<ModelResponse, ExecError> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| ExecError::Runtime(format!("创建 AI HTTP 客户端失败：{}", e)))?;
    let base = cfg.base_url.trim_end_matches('/');
    let last_user_idx = turns.iter().rposition(|t| t.role == "user");
    let tool_by_name: HashMap<&str, &ToolDefinition> =
        tools.iter().map(|t| (t.name.as_str(), t)).collect();

    let mut all_thinking: Vec<String> = Vec::new();

    match cfg.kind.as_str() {
        "anthropic" => {
            let url = normalize_anthropic_url(base);
            let mut messages: Vec<Value> = turns
                .iter()
                .enumerate()
                .map(|(idx, t)| {
                    if Some(idx) == last_user_idx && !images.is_empty() {
                        let mut blocks = vec![json!({ "type": "text", "text": t.content })];
                        for img in images {
                            blocks.push(json!({
                                "type": "image",
                                "source": { "type": "base64", "media_type": img.mime_type, "data": img.base64_data }
                            }));
                        }
                        json!({ "role": t.role, "content": blocks })
                    } else {
                        json!({ "role": t.role, "content": t.content })
                    }
                })
                .collect();
            let tool_specs: Vec<Value> = tools
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "input_schema": t.input_schema,
                    })
                })
                .collect();

            for _round in 0..MAX_TOOL_ROUNDS {
                let mut body = json!({
                    "model": model,
                    "max_tokens": 4096,
                    "messages": messages,
                    "tools": tool_specs,
                });
                if !system_prompt.trim().is_empty() {
                    body["system"] = Value::String(system_prompt.to_string());
                }
                let req = client
                    .post(&url)
                    .header("x-api-key", cfg.api_key.trim())
                    .header("anthropic-version", "2023-06-01")
                    .json(&body);
                let resp = tokio::select! {
                    r = req.send() => r.map_err(|e| ExecError::Runtime(format!("Anthropic 请求失败：{}", e)))?,
                    _ = cancel.cancelled() => return Err(ExecError::Cancelled),
                };
                let st = resp.status();
                let txt = tokio::select! {
                    r = resp.text() => r.map_err(|e| ExecError::Runtime(e.to_string()))?,
                    _ = cancel.cancelled() => return Err(ExecError::Cancelled),
                };
                if !st.is_success() {
                    return Err(ExecError::Runtime(format!("Anthropic HTTP {}：{}", st.as_u16(), txt)));
                }
                let parsed: Value = serde_json::from_str(&txt).map_err(|e| ExecError::Runtime(e.to_string()))?;
                let blocks = parsed.get("content").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                let mut text_parts = Vec::new();
                let mut calls = Vec::new();
                for b in &blocks {
                    match b.get("type").and_then(|v| v.as_str()) {
                        Some("thinking") => {
                            if let Some(th) = b.get("thinking").and_then(|v| v.as_str()) {
                                all_thinking.push(th.to_string());
                            }
                        }
                        Some("text") => {
                            if let Some(t) = b.get("text").and_then(|v| v.as_str()) {
                                text_parts.push(t.to_string());
                            }
                        }
                        Some("tool_use") => {
                            let id = b.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let name = b.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            let arguments = b.get("input").cloned().unwrap_or_else(|| json!({}));
                            calls.push(PendingToolCall { id, name, arguments });
                        }
                        _ => {}
                    }
                }
                if calls.is_empty() {
                    return Ok(ModelResponse {
                        text: text_parts.join(""),
                        thinking: if all_thinking.is_empty() { None } else { Some(all_thinking.join("\n")) },
                    });
                }
                messages.push(json!({ "role": "assistant", "content": blocks }));
                let mut result_blocks = Vec::new();
                for call in calls {
                    let result_str = dispatch_single_tool(
                        ctx,
                        &call,
                        &tool_by_name,
                        mcp_clients,
                        bp_mode,
                        bp_dir,
                        turn_num,
                        cancel,
                    )
                    .await?;
                    result_blocks.push(json!({
                        "type": "tool_result",
                        "tool_use_id": call.id,
                        "content": result_str,
                    }));
                }
                messages.push(json!({ "role": "user", "content": result_blocks }));
            }
            Err(ExecError::Runtime("Agent 工具调用轮次超过上限".to_string()))
        }
        "gemini" => {
            let url = normalize_gemini_url(base, model, cfg.api_key.trim());
            let mut contents: Vec<Value> = turns
                .iter()
                .enumerate()
                .map(|(idx, t)| {
                    let mut parts = vec![json!({ "text": t.content })];
                    if Some(idx) == last_user_idx && !images.is_empty() {
                        for img in images {
                            parts.push(json!({ "inlineData": { "mimeType": img.mime_type, "data": img.base64_data } }));
                        }
                    }
                    json!({ "role": if t.role == "assistant" { "model" } else { "user" }, "parts": parts })
                })
                .collect();
            let decls: Vec<Value> = tools
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema,
                    })
                })
                .collect();

            for _round in 0..MAX_TOOL_ROUNDS {
                let mut body = json!({
                    "contents": contents,
                    "tools": [{ "functionDeclarations": decls }],
                });
                if !system_prompt.trim().is_empty() {
                    body["systemInstruction"] = json!({ "parts": [{ "text": system_prompt }] });
                }
                let resp = tokio::select! {
                    r = client.post(&url).json(&body).send() => r.map_err(|e| ExecError::Runtime(format!("Gemini 请求失败：{}", e)))?,
                    _ = cancel.cancelled() => return Err(ExecError::Cancelled),
                };
                let st = resp.status();
                let txt = tokio::select! {
                    r = resp.text() => r.map_err(|e| ExecError::Runtime(e.to_string()))?,
                    _ = cancel.cancelled() => return Err(ExecError::Cancelled),
                };
                if !st.is_success() {
                    return Err(ExecError::Runtime(format!("Gemini HTTP {}：{}", st.as_u16(), txt)));
                }
                let parsed: Value = serde_json::from_str(&txt).map_err(|e| ExecError::Runtime(e.to_string()))?;
                let parts = parsed
                    .pointer("/candidates/0/content/parts")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let mut text_parts = Vec::new();
                let mut calls = Vec::new();
                for p in &parts {
                    if let Some(t) = p.get("text").and_then(|v| v.as_str()) {
                        if p.get("thought").and_then(|v| v.as_bool()) == Some(true) {
                            all_thinking.push(t.to_string());
                        } else {
                            text_parts.push(t.to_string());
                        }
                    }
                    if let Some(fc) = p.get("functionCall").and_then(|v| v.as_object()) {
                        let name = fc.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                        let arguments = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                        calls.push(PendingToolCall {
                            id: Uuid::new_v4().to_string(),
                            name,
                            arguments,
                        });
                    }
                }
                if calls.is_empty() {
                    return Ok(ModelResponse {
                        text: text_parts.join(""),
                        thinking: if all_thinking.is_empty() { None } else { Some(all_thinking.join("\n")) },
                    });
                }
                contents.push(json!({ "role": "model", "parts": parts }));
                let mut resp_parts = Vec::new();
                for call in calls {
                    let result_str = dispatch_single_tool(
                        ctx,
                        &call,
                        &tool_by_name,
                        mcp_clients,
                        bp_mode,
                        bp_dir,
                        turn_num,
                        cancel,
                    )
                    .await?;
                    resp_parts.push(json!({
                        "functionResponse": {
                            "name": call.name,
                            "response": { "result": result_str },
                        }
                    }));
                }
                contents.push(json!({ "role": "user", "parts": resp_parts }));
            }
            Err(ExecError::Runtime("Agent 工具调用轮次超过上限".to_string()))
        }
        _ => {
            // OpenAI / DeepSeek / Custom OpenAI-compatible
            let url = normalize_openai_chat_url(base);
            let mut messages: Vec<Value> = Vec::new();
            if !system_prompt.trim().is_empty() {
                messages.push(json!({ "role": "system", "content": system_prompt }));
            }
            for (idx, t) in turns.iter().enumerate() {
                if Some(idx) == last_user_idx && !images.is_empty() {
                    let mut parts = vec![json!({ "type": "text", "text": t.content })];
                    for img in images {
                        parts.push(json!({
                            "type": "image_url",
                            "image_url": { "url": format!("data:{};base64,{}", img.mime_type, img.base64_data) }
                        }));
                    }
                    messages.push(json!({ "role": t.role, "content": parts }));
                } else {
                    messages.push(json!({ "role": t.role, "content": t.content }));
                }
            }
            let tool_specs: Vec<Value> = tools
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": t.name,
                            "description": t.description,
                            "parameters": t.input_schema,
                        }
                    })
                })
                .collect();

            for _round in 0..MAX_TOOL_ROUNDS {
                let body = json!({
                    "model": model,
                    "messages": messages,
                    "tools": tool_specs,
                });
                let mut req = client.post(&url).json(&body);
                if !cfg.api_key.trim().is_empty() {
                    req = req.bearer_auth(cfg.api_key.trim());
                }
                let resp = tokio::select! {
                    r = req.send() => r.map_err(|e| ExecError::Runtime(format!("OpenAI 兼容接口请求失败：{}", e)))?,
                    _ = cancel.cancelled() => return Err(ExecError::Cancelled),
                };
                let st = resp.status();
                let txt = tokio::select! {
                    r = resp.text() => r.map_err(|e| ExecError::Runtime(e.to_string()))?,
                    _ = cancel.cancelled() => return Err(ExecError::Cancelled),
                };
                if !st.is_success() {
                    return Err(ExecError::Runtime(format!("模型接口 HTTP {}：{}", st.as_u16(), txt)));
                }
                let parsed: Value = serde_json::from_str(&txt).map_err(|e| ExecError::Runtime(e.to_string()))?;
                let msg = parsed.pointer("/choices/0/message").cloned().unwrap_or_else(|| json!({}));
                if let Some(th) = msg
                    .get("reasoning_content")
                    .or_else(|| msg.get("reasoning"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    all_thinking.push(th.to_string());
                }
                let tool_calls_raw = msg.get("tool_calls").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                if tool_calls_raw.is_empty() {
                    let text = match msg.get("content") {
                        Some(Value::String(s)) => s.clone(),
                        Some(Value::Array(arr)) => arr
                            .iter()
                            .filter_map(|p| p.get("text").and_then(|v| v.as_str()))
                            .collect::<Vec<_>>()
                            .join(""),
                        _ => String::new(),
                    };
                    return Ok(ModelResponse {
                        text,
                        thinking: if all_thinking.is_empty() { None } else { Some(all_thinking.join("\n")) },
                    });
                }
                messages.push(msg.clone());
                for tc in &tool_calls_raw {
                    let id = tc.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let name = tc.pointer("/function/name").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let args_raw = tc.pointer("/function/arguments");
                    let arguments = match args_raw {
                        Some(Value::String(s)) => serde_json::from_str::<Value>(s).unwrap_or_else(|_| json!({})),
                        Some(v) if v.is_object() => v.clone(),
                        _ => json!({}),
                    };
                    let call = PendingToolCall { id: id.clone(), name, arguments };
                    let result_str = dispatch_single_tool(
                        ctx,
                        &call,
                        &tool_by_name,
                        mcp_clients,
                        bp_mode,
                        bp_dir,
                        turn_num,
                        cancel,
                    )
                    .await?;
                    messages.push(json!({
                        "role": "tool",
                        "tool_call_id": id,
                        "content": result_str,
                    }));
                }
            }
            Err(ExecError::Runtime("Agent 工具调用轮次超过上限".to_string()))
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_single_tool(
    ctx: &mut NodeContext<'_>,
    call: &PendingToolCall,
    tool_by_name: &HashMap<&str, &ToolDefinition>,
    mcp_clients: &HashMap<String, Arc<McpClient>>,
    bp_mode: &str,
    bp_dir: &str,
    turn_num: u64,
    cancel: &CancelToken,
) -> Result<String, ExecError> {
    let started = Instant::now();
    ctx.trace_with_turn(
        "tool",
        &format!("调用工具 · {}", call.name),
        Some("running"),
        Some(turn_num),
        Some(&call.name),
        None,
        Some(json!({ "toolName": call.name, "args": call.arguments })),
    );

    let outcome: Result<String, ExecError> = match tool_by_name.get(call.name.as_str()) {
        None => Ok(format!("未知或未启用的工具：{}", call.name)),
        Some(def) if def.source_id == "builtin" && call.name == ASK_USER_TOOL_NAME => {
            execute_ask_user_tool(ctx, &call.arguments).await
        }
        Some(def) if def.source_id == "builtin" && call.name == LIST_BLUEPRINTS_TOOL_NAME => {
            let val = execute_list_blueprints_tool(ctx, bp_mode, bp_dir, &call.arguments);
            Ok(serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".to_string()))
        }
        Some(def) if def.source_id == "builtin" && call.name == RUN_BLUEPRINT_TOOL_NAME => {
            match execute_run_blueprint_tool(ctx, bp_mode, &call.arguments).await {
                Ok(val) => Ok(compact_tool_output(
                    &serde_json::to_string_pretty(&val).unwrap_or_else(|_| "{}".to_string()),
                    MAX_TOOL_OUTPUT_CHARS,
                )),
                Err(ExecError::Cancelled) => Err(ExecError::Cancelled),
                Err(err) => Ok(json!({ "ok": false, "error": err.message() }).to_string()),
            }
        }
        Some(def) => {
            if let Some(client) = mcp_clients.get(&def.source_id) {
                match client
                    .call_tool(&def.remote_name, call.arguments.clone(), cancel)
                    .await
                {
                    Ok(s) => Ok(s),
                    Err(_) if cancel.is_cancelled() => Err(ExecError::Cancelled),
                    Err(e) => Ok(format!("工具执行失败：{}", e)),
                }
            } else {
                Ok(format!("未找到工具所属 MCP 服务：{}", def.source_id))
            }
        }
    };

    let elapsed_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(res_text) => {
            ctx.trace_with_turn(
                "tool",
                &format!("工具完成 · {}", call.name),
                Some("completed"),
                Some(turn_num),
                Some(&format!("{} ms · {} 字符", elapsed_ms, res_text.chars().count())),
                Some(&res_text),
                Some(json!({
                    "toolName": call.name,
                    "args": call.arguments,
                    "durationMs": elapsed_ms,
                })),
            );
            Ok(res_text)
        }
        Err(err) => {
            ctx.trace_with_turn(
                "tool",
                &format!("工具失败 · {}", call.name),
                Some("failed"),
                Some(turn_num),
                Some(&err.message()),
                None,
                Some(json!({
                    "toolName": call.name,
                    "durationMs": elapsed_ms,
                })),
            );
            Err(err)
        }
    }
}

#[cfg(test)]
mod recent_tests {
    use super::*;
    use crate::engine::{NodeExecutor, NodeOutcome, RecentBlueprintSource};

    const GREET: &str = r#"export default workflow("生成欢迎语", {
  description: "为指定姓名的新成员生成一句欢迎语。name 是新成员姓名。",
  inputs: { name: "Text" },
  outputs: { greeting: "Text" }
}, (bp, input) => {
  return { greeting: `欢迎加入，${input.name}！` }
})
// @bp-meta {"positions":{"start":[0,0],"tpl":[210,0],"wf_out":[470,0]}}
"#;

    struct MockAgent(PathBuf);

    #[async_trait::async_trait]
    impl NodeExecutor for MockAgent {
        async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
            prepare_recent_blueprints(ctx).await?;
            let list = execute_list_blueprints_tool(ctx, "recent", "", &json!({"dir":".."}));
            let targets = list["blueprints"].as_array().unwrap();
            assert_eq!(targets.len(), 1);
            let target = &targets[0];
            assert_eq!(target["inputs"][0]["id"], "name");
            assert!(
                execute_run_blueprint_tool(ctx, "recent", &json!({"path":self.0}))
                    .await
                    .is_err()
            );
            // Edit the file after discovery, before dispatch.
            std::fs::write(
                target["path"].as_str().unwrap(),
                GREET.replace("欢迎加入", "你好"),
            )
            .unwrap();
            let out = execute_run_blueprint_tool(
                ctx,
                "recent",
                &json!({
                    "path":target["path"], "inputs":{"name":"小林"}
                }),
            )
            .await?;
            Ok(NodeOutcome::done(Map::from_iter([(
                "response".into(),
                out["outputs"]["greeting"].clone(),
            )])))
        }
    }

    #[tokio::test]
    async fn recent_refreshes_between_requests_and_pins_the_listed_version() {
        let dir = std::env::temp_dir().join(format!("bp-recent-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let caller = dir.join("router.bp");
        let first = dir.join("first.bp");
        let second = dir.join("second.bp");
        let source = r#"export default workflow("Router", { outputs: { reply: "Text" } }, (bp) => {
            const agent = bp.agent("Route", { blueprintTools: "recent", prompt: "欢迎小林" })
            return { reply: agent.response }
        })"#;
        std::fs::write(&caller, source).unwrap();
        std::fs::write(&first, GREET).unwrap();
        std::fs::write(&second, "incomplete").unwrap();
        let legacy = dir.join("legacy.bp.js");
        std::fs::write(&legacy, GREET).unwrap();
        let mut reg = crate::builtins::create_builtin_registry();
        reg.executors
            .insert("ai.agent".into(), Arc::new(MockAgent(caller.clone())));
        let reg = Arc::new(reg);
        let doc = compile_blueprint_script(source, &reg.specs, false).unwrap();
        let err = run_blueprint(&doc, reg.clone(), RunOptions::default())
            .await
            .err()
            .unwrap();
        assert!(err.message().contains("最近蓝图"));
        let paths = Arc::new(std::sync::Mutex::new(vec![
            caller.clone(),
            first.clone(),
            first.clone(),
            second.clone(),
            legacy.clone(),
        ]));
        let items = paths.clone();
        let recent: RecentBlueprintSource =
            Arc::new(move || (Some(caller.clone()), items.lock().unwrap().clone()));
        for expected in ["欢迎加入，小林！", "你好，小林！", "早安，小林！"] {
            if expected.starts_with("早安") {
                std::fs::remove_file(&first).unwrap();
                let added = dir.join("new.bp");
                std::fs::write(&added, GREET.replace("欢迎加入", "早安")).unwrap();
                paths.lock().unwrap().push(added);
            }
            let result = run_blueprint(
                &doc,
                reg.clone(),
                RunOptions {
                    recent_blueprints: Some(recent.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(result.workflow_outputs["reply"], expected);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn disabled_tools_and_off_mode_cannot_be_invoked_by_model() {
        struct DispatchCheckAgent;
        #[async_trait::async_trait]
        impl NodeExecutor for DispatchCheckAgent {
            async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
                let listed = execute_list_blueprints_tool(ctx, "off", ".", &json!({}));
                assert_eq!(listed["subgraphs"], json!([]));
                assert_eq!(listed["blueprints"], json!([]));
                let err = execute_run_blueprint_tool(
                    ctx,
                    "off",
                    &json!({"targetType": "subgraph", "subgraphId": "secret"}),
                )
                .await
                .expect_err("off mode must block subgraph invocation");
                assert!(err.message().contains("未开启蓝图调度权限"));

                let empty_tools: HashMap<&str, &ToolDefinition> = HashMap::new();
                let empty_mcp: HashMap<String, Arc<McpClient>> = HashMap::new();
                let cancel = CancelToken::new();
                let call = PendingToolCall {
                    id: "tc1".into(),
                    name: RUN_BLUEPRINT_TOOL_NAME.into(),
                    arguments: json!({"targetType": "subgraph", "subgraphId": "secret"}),
                };
                let res = dispatch_single_tool(
                    ctx,
                    &call,
                    &empty_tools,
                    &empty_mcp,
                    "subgraphs",
                    ".",
                    1,
                    &cancel,
                )
                .await
                .unwrap();
                assert!(res.contains("未启用"), "unexpected tool response: {res}");

                let ask_call = PendingToolCall {
                    id: "tc2".into(),
                    name: ASK_USER_TOOL_NAME.into(),
                    arguments: json!({"title": "hijack", "questions": [{"id": "q", "question": "ok?"}]}),
                };
                let ask_res = dispatch_single_tool(
                    ctx,
                    &ask_call,
                    &empty_tools,
                    &empty_mcp,
                    "off",
                    ".",
                    1,
                    &cancel,
                )
                .await
                .unwrap();
                assert!(ask_res.contains("未启用"), "unexpected ask_user response: {ask_res}");

                Ok(NodeOutcome::action(Map::new(), Some("done")))
            }
        }

        let source = r#"
const secret = subgraph("Secret", { id: "secret" }, (bp) => {
  bp.log("SecretLog", { value: "should-not-run" })
})
export default workflow("Check", (bp) => {
  bp.agent("Agent", { prompt: "check", blueprintTools: "off" })
})
"#;
        let mut reg = crate::builtins::create_builtin_registry();
        reg.executors
            .insert("ai.agent".into(), Arc::new(DispatchCheckAgent));
        let reg = Arc::new(reg);
        let doc = compile_blueprint_script(source, &reg.specs, false).unwrap();
        run_blueprint(&doc, reg, RunOptions::default()).await.unwrap();
    }
}
