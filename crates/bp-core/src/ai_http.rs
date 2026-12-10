use crate::engine::{
    AiProviderConfig, CancelToken, CoreRegistry, ExecError, NodeContext, NodeExecutor, NodeOutcome,
};
use crate::types::{NodeInstance, NodeMode, NodeSpec, PortSpec, StepSpec};
use async_trait::async_trait;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone)]
struct ChatTurn {
    role: String,
    content: String,
}

fn strip_code_fence(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let after_lang = rest.find('\n').map(|i| &rest[i + 1..]).unwrap_or(rest);
        if let Some(inner) = after_lang.strip_suffix("```") {
            return inner.trim().to_string();
        }
    }
    trimmed.to_string()
}

fn extract_json_value(text: &str) -> Result<Value, String> {
    let candidate = strip_code_fence(text);
    if let Ok(v) = serde_json::from_str::<Value>(&candidate) {
        return Ok(v);
    }
    // Fallback: locate outermost {...} or [...]
    if let (Some(s), Some(e)) = (candidate.find('{'), candidate.rfind('}')) {
        if e > s {
            if let Ok(v) = serde_json::from_str::<Value>(&candidate[s..=e]) {
                return Ok(v);
            }
        }
    }
    if let (Some(s), Some(e)) = (candidate.find('['), candidate.rfind(']')) {
        if e > s {
            if let Ok(v) = serde_json::from_str::<Value>(&candidate[s..=e]) {
                return Ok(v);
            }
        }
    }
    Err("响应不是合法的 JSON 格式".to_string())
}

fn validate_basic_schema(value: &Value, schema: &Value) -> Result<(), String> {
    if let Some(expected_type) = schema.get("type").and_then(|v| v.as_str()) {
        let ok = match expected_type {
            "object" => value.is_object(),
            "array" => value.is_array(),
            "string" => value.is_string(),
            "number" => value.is_number(),
            "integer" => value.is_i64() || value.is_u64(),
            "boolean" => value.is_boolean(),
            "null" => value.is_null(),
            _ => true,
        };
        if !ok {
            return Err(format!("JSON 根类型不符合 Schema 要求（需要 {}）", expected_type));
        }
    }
    if let (Some(obj), Some(req_arr)) = (
        value.as_object(),
        schema.get("required").and_then(|v| v.as_array()),
    ) {
        for req in req_arr {
            if let Some(key) = req.as_str() {
                if !obj.contains_key(key) {
                    return Err(format!("JSON 缺少必填字段：{}", key));
                }
            }
        }
    }
    Ok(())
}

fn parse_incoming_history(context: Option<&Value>) -> Vec<ChatTurn> {
    let Some(Value::Object(map)) = context else {
        return Vec::new();
    };
    let arr = map
        .get("messages")
        .or_else(|| map.get("history"))
        .and_then(|v| v.as_array());
    let Some(items) = arr else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let role = item.get("role")?.as_str()?.to_string();
            let content = item.get("content")?.as_str()?.to_string();
            if matches!(role.as_str(), "user" | "assistant") && !content.is_empty() {
                Some(ChatTurn { role, content })
            } else {
                None
            }
        })
        .collect()
}

fn default_provider_config(provider_id: &str) -> AiProviderConfig {
    match provider_id {
        "deepseek" => AiProviderConfig {
            kind: "openai".to_string(),
            base_url: "https://api.deepseek.com/v1".to_string(),
            api_key: std::env::var("DEEPSEEK_API_KEY").unwrap_or_default(),
            default_model: "deepseek-chat".to_string(),
            auth_mode: "api-key".to_string(),
        },
        "gemini" => AiProviderConfig {
            kind: "gemini".to_string(),
            base_url: "https://generativelanguage.googleapis.com".to_string(),
            api_key: std::env::var("GEMINI_API_KEY")
                .or_else(|_| std::env::var("GOOGLE_API_KEY"))
                .unwrap_or_default(),
            default_model: "gemini-2.5-flash".to_string(),
            auth_mode: "api-key".to_string(),
        },
        "anthropic" => AiProviderConfig {
            kind: "anthropic".to_string(),
            base_url: "https://api.anthropic.com".to_string(),
            api_key: std::env::var("ANTHROPIC_API_KEY").unwrap_or_default(),
            default_model: "claude-sonnet-4-20250514".to_string(),
            auth_mode: "api-key".to_string(),
        },
        _ => AiProviderConfig {
            kind: "openai".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            api_key: std::env::var("OPENAI_API_KEY").unwrap_or_default(),
            default_model: "gpt-4o-mini".to_string(),
            auth_mode: "api-key".to_string(),
        },
    }
}

async fn invoke_provider_http(
    cfg: &AiProviderConfig,
    model: &str,
    system_prompt: &str,
    turns: &[ChatTurn],
    cancel: &CancelToken,
) -> Result<String, ExecError> {
    if cfg.api_key.trim().is_empty() {
        return Err(ExecError::Runtime(format!(
            "模型服务（{}）未配置 API Key",
            cfg.kind
        )));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| ExecError::Runtime(format!("创建 AI HTTP 客户端失败：{}", e)))?;

    let base = cfg.base_url.trim_end_matches('/');
    let response = match cfg.kind.as_str() {
        "gemini" => {
            let url = format!(
                "{}/v1beta/models/{}:generateContent?key={}",
                base, model, cfg.api_key
            );
            let contents: Vec<Value> = turns
                .iter()
                .map(|t| {
                    json!({
                        "role": if t.role == "assistant" { "model" } else { "user" },
                        "parts": [{ "text": t.content }],
                    })
                })
                .collect();
            let mut body = json!({ "contents": contents });
            if !system_prompt.trim().is_empty() {
                body["systemInstruction"] = json!({ "parts": [{ "text": system_prompt }] });
            }
            let req = client.post(&url).json(&body);
            let resp = tokio::select! {
                r = req.send() => r.map_err(|e| ExecError::Runtime(format!("Gemini 请求失败：{}", e)))?,
                _ = cancel.cancelled() => return Err(ExecError::Cancelled),
            };
            let st = resp.status();
            let txt = resp
                .text()
                .await
                .map_err(|e| ExecError::Runtime(format!("读取 Gemini 响应失败：{}", e)))?;
            if !st.is_success() {
                return Err(ExecError::Runtime(format!("Gemini HTTP {}：{}", st.as_u16(), txt)));
            }
            let parsed: Value = serde_json::from_str(&txt)
                .map_err(|e| ExecError::Runtime(format!("解析 Gemini 响应失败：{}", e)))?;
            parsed
                .pointer("/candidates/0/content/parts/0/text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        }
        "anthropic" => {
            let url = format!("{}/v1/messages", base);
            let messages: Vec<Value> = turns
                .iter()
                .map(|t| json!({ "role": t.role, "content": t.content }))
                .collect();
            let mut body = json!({
                "model": model,
                "max_tokens": 4096,
                "messages": messages,
            });
            if !system_prompt.trim().is_empty() {
                body["system"] = Value::String(system_prompt.to_string());
            }
            let req = client
                .post(&url)
                .header("x-api-key", &cfg.api_key)
                .header("anthropic-version", "2023-06-01")
                .json(&body);
            let resp = tokio::select! {
                r = req.send() => r.map_err(|e| ExecError::Runtime(format!("Anthropic 请求失败：{}", e)))?,
                _ = cancel.cancelled() => return Err(ExecError::Cancelled),
            };
            let st = resp.status();
            let txt = resp
                .text()
                .await
                .map_err(|e| ExecError::Runtime(format!("读取 Anthropic 响应失败：{}", e)))?;
            if !st.is_success() {
                return Err(ExecError::Runtime(format!(
                    "Anthropic HTTP {}：{}",
                    st.as_u16(),
                    txt
                )));
            }
            let parsed: Value = serde_json::from_str(&txt)
                .map_err(|e| ExecError::Runtime(format!("解析 Anthropic 响应失败：{}", e)))?;
            parsed
                .pointer("/content/0/text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        }
        _ => {
            // OpenAI / Codex API / DeepSeek / Custom OpenAI-compatible
            let url = format!("{}/chat/completions", base);
            let mut messages: Vec<Value> = Vec::new();
            if !system_prompt.trim().is_empty() {
                messages.push(json!({ "role": "system", "content": system_prompt }));
            }
            for t in turns {
                messages.push(json!({ "role": t.role, "content": t.content }));
            }
            let body = json!({
                "model": model,
                "messages": messages,
            });
            let req = client
                .post(&url)
                .bearer_auth(&cfg.api_key)
                .json(&body);
            let resp = tokio::select! {
                r = req.send() => r.map_err(|e| ExecError::Runtime(format!("OpenAI 兼容接口请求失败：{}", e)))?,
                _ = cancel.cancelled() => return Err(ExecError::Cancelled),
            };
            let st = resp.status();
            let txt = resp
                .text()
                .await
                .map_err(|e| ExecError::Runtime(format!("读取模型响应失败：{}", e)))?;
            if !st.is_success() {
                return Err(ExecError::Runtime(format!(
                    "模型接口 HTTP {}：{}",
                    st.as_u16(),
                    txt
                )));
            }
            let parsed: Value = serde_json::from_str(&txt)
                .map_err(|e| ExecError::Runtime(format!("解析模型响应失败：{}", e)))?;
            parsed
                .pointer("/choices/0/message/content")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string()
        }
    };
    Ok(response)
}

/// Checks whether a specific `ai.agent` node can execute purely in Rust HTTP mode
/// (no CLI subscription auth, no MCP tools, no Skills, no blueprintTools, no interactive Q&A).
pub fn can_ai_node_run_natively(
    node: &NodeInstance,
    providers: &HashMap<String, AiProviderConfig>,
) -> bool {
    if node.type_id != "ai.agent" {
        return true;
    }
    let has_skills = node
        .config
        .get("skills")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    let has_mcp = node
        .config
        .get("mcpServers")
        .and_then(|v| v.as_array())
        .map(|a| !a.is_empty())
        .unwrap_or(false);
    let bp_tools = node
        .config
        .get("blueprintTools")
        .and_then(|v| v.as_str())
        .unwrap_or("off");
    let interaction = node
        .config
        .get("interactionMode")
        .and_then(|v| v.as_str())
        .unwrap_or("autonomous");
    if has_skills || has_mcp || bp_tools != "off" || interaction != "autonomous" {
        return false;
    }
    let provider_id = node
        .config
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("codex");
    if let Some(cfg) = providers.get(provider_id) {
        cfg.auth_mode != "cli" && !cfg.api_key.trim().is_empty()
    } else {
        false
    }
}

struct AiAgentHttpExec;
#[async_trait]
impl NodeExecutor for AiAgentHttpExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("prepare");
        let prompt = ctx
            .read_input("prompt")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        if prompt.trim().is_empty() {
            return Err(ExecError::Runtime("AI Agent 缺少提示词".to_string()));
        }
        let incoming_ctx = ctx.read_input("context").await?;
        let mut history = parse_incoming_history(incoming_ctx.as_ref());
        let system_prompt = ctx
            .config_value("systemPrompt")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        let output_format = ctx
            .config_value("outputFormat")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "text".to_string());
        let output_schema_text = ctx
            .config_value("outputSchema")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default();
        let repair_attempts = ctx
            .config_value("repairAttempts")
            .and_then(|v| v.as_u64())
            .unwrap_or(2) as usize;
        let provider_id = ctx
            .config_value("provider")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "codex".to_string());
        let provider_cfg = ctx
            .ai_provider(&provider_id)
            .cloned()
            .unwrap_or_else(|| default_provider_config(&provider_id));
        let model = ctx
            .config_value("model")
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| provider_cfg.default_model.clone());
        ctx.finish_step("prepare", Some(format!("提示词 {} 字符", prompt.chars().count())));

        ctx.begin_step("capabilities");
        ctx.finish_step("capabilities", Some(format!("{} / {}", provider_id, model)));

        ctx.begin_step("invoke");
        let mut turns = history.clone();
        turns.push(ChatTurn {
            role: "user".to_string(),
            content: prompt.clone(),
        });

        let parsed_schema: Option<Value> = if output_format == "json-schema" && !output_schema_text.trim().is_empty() {
            Some(
                serde_json::from_str(&output_schema_text)
                    .map_err(|e| ExecError::Runtime(format!("outputSchema JSON 无效：{}", e)))?,
            )
        } else {
            None
        };

        let cancel = ctx.cancel_token();
        let mut final_text = String::new();
        let mut final_json = Value::Null;
        let mut attempts = 0usize;
        let max_tries = if output_format == "text" { 1 } else { 1 + repair_attempts };

        for attempt in 0..max_tries {
            attempts = attempt + 1;
            let raw_reply = if ctx.is_demo() {
                if output_format == "text" {
                    format!("[演示 Rust Agent 回复] {}", prompt.chars().take(60).collect::<String>())
                } else {
                    json!({ "ok": true, "demo": true }).to_string()
                }
            } else {
                invoke_provider_http(&provider_cfg, &model, &system_prompt, &turns, &cancel).await?
            };

            if output_format == "text" {
                final_text = raw_reply;
                if let Ok(v) = extract_json_value(&final_text) {
                    final_json = v;
                }
                break;
            }

            let validation = extract_json_value(&raw_reply).and_then(|v| {
                if let Some(ref schema) = parsed_schema {
                    validate_basic_schema(&v, schema)?;
                }
                Ok(v)
            });

            match validation {
                Ok(valid_val) => {
                    final_text = raw_reply;
                    final_json = valid_val;
                    break;
                }
                Err(err_msg) => {
                    if attempt + 1 >= max_tries {
                        return Err(ExecError::Runtime(format!(
                            "输出格式契约校验失败（已重试 {} 次）：{}",
                            attempt, err_msg
                        )));
                    }
                    ctx.log(
                        &format!("输出契约校验未通过，触发第 {} 次自动修复：{}", attempt + 1, err_msg),
                        "warn",
                    );
                    turns.push(ChatTurn {
                        role: "assistant".to_string(),
                        content: raw_reply,
                    });
                    turns.push(ChatTurn {
                        role: "user".to_string(),
                        content: format!(
                            "你的上一次输出未通过校验：{}。请仅输出修正后的合法 JSON。",
                            err_msg
                        ),
                    });
                }
            }
        }
        ctx.finish_step("invoke", Some(format!("{} 字符", final_text.chars().count())));

        ctx.begin_step("publish");
        history.push(ChatTurn {
            role: "user".to_string(),
            content: prompt,
        });
        history.push(ChatTurn {
            role: "assistant".to_string(),
            content: final_text.clone(),
        });
        let next_context = json!({
            "version": 1,
            "messages": history.iter().map(|t| json!({ "role": t.role, "content": t.content })).collect::<Vec<_>>(),
        });
        let trace = json!({
            "engine": "bp-core-rust-http",
            "provider": provider_id,
            "model": model,
            "attempts": attempts,
        });
        ctx.finish_step("publish", None);

        let mut out = Map::new();
        out.insert("response".to_string(), Value::String(final_text));
        out.insert("json".to_string(), final_json);
        if ctx.has_output_edge("context") {
            out.insert("context".to_string(), next_context);
        }
        out.insert("trace".to_string(), trace);
        Ok(NodeOutcome::done(out))
    }
}

pub fn register_ai_agent(reg: &mut CoreRegistry) {
    let mut agent = NodeSpec {
        id: "ai.agent".to_string(),
        label: "AI Agent".to_string(),
        version: 1,
        group: Some("AI 与智能体".to_string()),
        style: Some("agent".to_string()),
        glyph: Some("agent".to_string()),
        width: Some(214.0),
        audit_tier: Some("ai".to_string()),
        audit_label: Some("AI 推理".to_string()),
        mode: NodeMode::Action,
        dynamic_inputs: true,
        inputs: vec![
            PortSpec::multi("in", "执行", "Exec"),
            PortSpec::new("prompt", "提示词", "Text"),
            PortSpec::new("images", "图片", "Image[]"),
            PortSpec::new("context", "上下文", "JSON"),
        ],
        outputs: vec![
            PortSpec::new("done", "完成", "Exec"),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("response", "响应文本", "Text"),
            PortSpec::new("json", "结构化 JSON", "JSON"),
            PortSpec::new("context", "上下文", "JSON"),
            PortSpec::new("trace", "执行轨迹", "JSON"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        steps: vec![
            StepSpec::new("prepare", "收集输入与配置"),
            StepSpec::new("capabilities", "装配 Skills 与 MCP"),
            StepSpec::new("invoke", "推理与工具循环"),
            StepSpec::new("publish", "输出响应与轨迹"),
        ],
        ..NodeSpec::default()
    };
    agent.defaults.insert("provider".to_string(), json!("codex"));
    agent.defaults.insert("outputFormat".to_string(), json!("text"));
    agent.defaults.insert("repairAttempts".to_string(), json!(2));
    reg.register(agent, Arc::new(AiAgentHttpExec));
}
