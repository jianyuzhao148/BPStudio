//! Shared generateContent transport for plain requests and function calls.
use super::{
    generated, AiProviderConfig, CancelToken, ChatTurn, EncodedImage, ExecError, ModelResponse,
};
use base64::Engine as _;
use serde_json::{json, Value};
use std::io::Cursor;

pub(crate) struct GeminiRequest {
    url: String,
    body: Value,
}

impl GeminiRequest {
    pub fn new(
        cfg: &AiProviderConfig,
        model: &str,
        system: &str,
        turns: &[ChatTurn],
        images: &[EncodedImage],
        require_image: bool,
    ) -> Result<Self, ExecError> {
        if cfg.api_key.trim().is_empty() && !super::is_localhost_url(&cfg.base_url) {
            return Err(ExecError::Runtime("Gemini API 未配置 API Key".into()));
        }
        let url = super::normalize_gemini_url(
            &cfg.base_url,
            model.trim_start_matches("models/"),
            cfg.api_key.trim(),
        );
        let last_user = turns.iter().rposition(|t| t.role == "user");
        let contents: Vec<_> = turns.iter().enumerate().map(|(idx, turn)| {
            let mut parts = vec![json!({ "text": turn.content })];
            if Some(idx) == last_user {
                parts.extend(images.iter().map(|img| json!({
                    "inlineData": {"mimeType": img.mime_type, "data": img.base64_data}
                })));
            }
            json!({"role": if turn.role == "assistant" { "model" } else { "user" }, "parts": parts})
        }).collect();
        let mut body = json!({ "contents": contents });
        if !system.trim().is_empty() {
            body["systemInstruction"] = json!({ "parts": [{ "text": system }] });
        }
        if require_image {
            body["generationConfig"] = json!({"responseModalities":["TEXT","IMAGE"]});
        }
        Ok(Self { url, body })
    }

    pub fn set_tools(&mut self, declarations: Vec<Value>) {
        self.body["tools"] = json!([{ "functionDeclarations": declarations }]);
    }

    pub fn append_tool_turn(&mut self, parts: Vec<Value>, replies: Vec<Value>) {
        let contents = self.body["contents"]
            .as_array_mut()
            .expect("Gemini contents");
        // Keep thought signatures and inline data verbatim across tool calls.
        let mut turn = json!({"role":"model"});
        turn["parts"] = Value::Array(parts);
        contents.push(turn);
        contents.push(json!({"role":"user","parts":replies}));
    }

    pub async fn send(
        &self,
        client: &reqwest::Client,
        cancel: &CancelToken,
        collect_images: bool,
    ) -> Result<(ModelResponse, Vec<Value>), ExecError> {
        self.send_with_hint(client, cancel, collect_images, &mut None).await
    }

    pub(super) async fn send_with_hint(
        &self,
        client: &reqwest::Client,
        cancel: &CancelToken,
        collect_images: bool,
        retry: &mut Option<super::RetryHint>,
    ) -> Result<(ModelResponse, Vec<Value>), ExecError> {
        let response = tokio::select! {
            r = client.post(&self.url).json(&self.body).send() =>
                r.map_err(|e| ExecError::Runtime(format!("Gemini 请求失败：{}", e.without_url())))?,
            _ = cancel.cancelled() => return Err(ExecError::Cancelled),
        };
        let status = response.status();
        *retry = super::RetryHint::from_response(&response);
        let bytes = tokio::select! {
            r = response.bytes() => r.map_err(|e| ExecError::Runtime(format!("读取 Gemini 响应失败：{}", e.without_url())))?,
            _ = cancel.cancelled() => return Err(ExecError::Cancelled),
        };
        if !status.is_success() {
            let detail = String::from_utf8_lossy(&bytes)
                .chars()
                .take(800)
                .collect::<String>();
            return Err(ExecError::Runtime(format!(
                "Gemini HTTP {}：{detail}",
                status.as_u16()
            )));
        }
        let mut result: Value = serde_json::from_slice(&bytes)
            .map_err(|e| ExecError::Runtime(format!("解析 Gemini 响应失败：{e}")))?;
        drop(bytes);
        let parts = result
            .pointer_mut("/candidates/0/content/parts")
            .and_then(Value::as_array_mut)
            .map(std::mem::take)
            .unwrap_or_default();
        let mut text = String::new();
        let mut thoughts = Vec::new();
        let mut generated_images = Vec::new();
        for part in &parts {
            cancel.check()?;
            let content = part["text"].as_str().unwrap_or_default();
            if part["thought"] == true {
                if !content.is_empty() {
                    thoughts.push(content);
                }
                continue;
            }
            text.push_str(content);
            if !collect_images {
                continue;
            }
            let Some(data) = part.get("inlineData").or_else(|| part.get("inline_data")) else {
                continue;
            };
            let mime = data
                .get("mimeType")
                .or_else(|| data.get("mime_type"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !mime.starts_with("image/") {
                continue;
            }
            let encoded = data["data"].as_str().unwrap_or_default();
            let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(encoded) else {
                continue;
            };
            if let Some(path) = generated::cache(Cursor::new(raw), mime)
                .await
                .map_err(|e| ExecError::Runtime(format!("缓存 Gemini 图片失败：{e}")))?
            {
                generated_images.push(path);
            }
        }
        if self.body.get("generationConfig").is_some()
            && generated_images.is_empty()
            && text.is_empty()
        {
            if let Some(reason) = result
                .pointer("/promptFeedback/blockReason")
                .or_else(|| result.pointer("/candidates/0/finishReason"))
                .and_then(Value::as_str)
                .filter(|s| *s != "STOP")
            {
                return Err(ExecError::Runtime(format!("Gemini 未生成图片（{reason}）")));
            }
        }
        let thinking = (!thoughts.is_empty()).then(|| thoughts.join("\n"));
        Ok((
            ModelResponse {
                text,
                thinking,
                generated_images,
            },
            parts,
        ))
    }
}
