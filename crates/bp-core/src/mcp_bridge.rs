//! Pure-Rust ephemeral loopback HTTP MCP server (`127.0.0.1:0/mcp`) with bearer-token
//! authentication for mounting BP Studio's native `ask_user` and `blueprintTools`
//! (`list_blueprints`, `run_blueprint`) capabilities into external CLI Agents such as Codex CLI.
//!
//! 1:1 protocol parity with the original `ask-user-mcp` & `blueprint-tool-mcp` bridges:
//! - Only accepts `/mcp` with exact `Authorization: Bearer <token>` (404 / 401 otherwise)
//! - Supports `DELETE /mcp` (204), `POST /mcp` (405 otherwise), body cap 512 KB (413)
//! - Handles JSON-RPC 2.0 `initialize`, `ping`, `notifications/initialized`,
//!   `notifications/cancelled`, `tools/list`, and `tools/call`
//! - Forwards `tools/call` over an async `mpsc` channel so the caller's execution loop can run
//!   `execute_ask_user_tool` / `execute_list_blueprints_tool` / `execute_run_blueprint_tool`
//!   directly on `&mut NodeContext<'_>` without lifetime constraints or deadlocks.

use crate::agent_tools::{
    ask_user_tool_def, list_blueprints_tool_def, run_blueprint_tool_def, ToolDefinition,
    ASK_USER_TOOL_NAME, LIST_BLUEPRINTS_TOOL_NAME, RUN_BLUEPRINT_TOOL_NAME,
};
use crate::engine::McpServerConfig;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot, watch};
use uuid::Uuid;

const MAX_BODY_BYTES: usize = 512 * 1024;
const MAX_HEADER_BYTES: usize = 64 * 1024;

#[derive(Debug)]
pub struct BridgeToolCall {
    pub server_id: String,
    pub tool_name: String,
    pub arguments: Value,
    pub reply_tx: oneshot::Sender<Result<String, String>>,
}

#[derive(Debug, Clone)]
pub struct BridgeToolSpec {
    pub definition: ToolDefinition,
    pub read_only_hint: bool,
    pub idempotent_hint: bool,
}

#[derive(Debug, Clone)]
pub struct LocalMcpBridgeConfig {
    pub id: String,
    pub display_name: String,
    pub server_info_name: String,
    pub tools: Vec<BridgeToolSpec>,
}

pub struct LocalMcpBridge {
    pub id: String,
    pub display_name: String,
    pub url: String,
    pub auth_token: String,
    shutdown_tx: watch::Sender<bool>,
    task: Option<tokio::task::JoinHandle<()>>,
}

struct BridgeShared {
    id: String,
    server_info_name: String,
    expected_auth: String,
    tools: Vec<BridgeToolSpec>,
    tool_names: Vec<String>,
    call_tx: mpsc::UnboundedSender<BridgeToolCall>,
    shutdown_rx: watch::Receiver<bool>,
}

impl LocalMcpBridge {
    pub async fn start_with_sender(
        config: LocalMcpBridgeConfig,
        call_tx: mpsc::UnboundedSender<BridgeToolCall>,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("无法绑定本地 MCP 桥接端口：{}", e))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("无法获取本地 MCP 桥接地址：{}", e))?
            .port();
        let url = format!("http://127.0.0.1:{}/mcp", port);
        // Two v4 UUIDs (64 hex chars, 244 random bits) — zero extra crypto crates.
        let auth_token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let expected_auth = format!("Bearer {}", auth_token);
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

        let tool_names = config
            .tools
            .iter()
            .map(|t| t.definition.name.clone())
            .collect();
        let shared = Arc::new(BridgeShared {
            id: config.id.clone(),
            server_info_name: config.server_info_name,
            expected_auth,
            tools: config.tools,
            tool_names,
            call_tx,
            shutdown_rx: shutdown_rx.clone(),
        });

        let task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        let shared_c = shared.clone();
                        tokio::spawn(async move {
                            let _ = handle_connection(stream, shared_c).await;
                        });
                    }
                }
            }
        });

        Ok(Self {
            id: config.id,
            display_name: config.display_name,
            url,
            auth_token,
            shutdown_tx,
            task: Some(task),
        })
    }

    pub async fn start_ask_user(
        call_tx: mpsc::UnboundedSender<BridgeToolCall>,
    ) -> Result<Self, String> {
        Self::start_with_sender(
            LocalMcpBridgeConfig {
                id: ASK_USER_TOOL_NAME.to_string(),
                display_name: "BP Studio 用户交互".to_string(),
                server_info_name: "bp-studio-ask-user".to_string(),
                tools: vec![BridgeToolSpec {
                    definition: ask_user_tool_def(),
                    read_only_hint: true,
                    idempotent_hint: false,
                }],
            },
            call_tx,
        )
        .await
    }

    pub async fn start_blueprint_tools(
        call_tx: mpsc::UnboundedSender<BridgeToolCall>,
    ) -> Result<Self, String> {
        Self::start_with_sender(
            LocalMcpBridgeConfig {
                id: "bp_blueprint_tools".to_string(),
                display_name: "BP Studio 蓝图调度".to_string(),
                server_info_name: "bp-studio-blueprint-tools".to_string(),
                tools: vec![
                    BridgeToolSpec {
                        definition: list_blueprints_tool_def(),
                        read_only_hint: true,
                        idempotent_hint: true,
                    },
                    BridgeToolSpec {
                        definition: run_blueprint_tool_def(),
                        read_only_hint: false,
                        idempotent_hint: false,
                    },
                ],
            },
            call_tx,
        )
        .await
    }

    pub fn mcp_server_config(&self) -> McpServerConfig {
        McpServerConfig {
            id: self.id.clone(),
            name: self.display_name.clone(),
            transport: "http".to_string(),
            url: self.url.clone(),
            auth_token: self.auth_token.clone(),
            default_tools_approval_mode: "approve".to_string(),
            ..Default::default()
        }
    }

    pub async fn close(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(t) = self.task.take() {
            let _ = tokio::time::timeout(std::time::Duration::from_millis(500), t).await;
        }
    }
}

impl Drop for LocalMcpBridge {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(t) = self.task.take() {
            t.abort();
        }
    }
}

async fn write_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    body: Option<&[u8]>,
) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {} {}\r\n", status, reason);
    if let Some(bytes) = body {
        head.push_str("Content-Type: application/json; charset=utf-8\r\n");
        head.push_str(&format!("Content-Length: {}\r\n", bytes.len()));
    } else {
        head.push_str("Content-Length: 0\r\n");
    }
    head.push_str("Connection: close\r\n\r\n");
    stream.write_all(head.as_bytes()).await?;
    if let Some(bytes) = body {
        stream.write_all(bytes).await?;
    }
    stream.flush().await
}

async fn write_json(stream: &mut TcpStream, status: u16, reason: &str, payload: &Value) {
    let bytes = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let _ = write_response(stream, status, reason, Some(&bytes)).await;
}

async fn read_chunked_body<R: AsyncBufReadExt + AsyncReadExt + Unpin>(
    reader: &mut R,
) -> Result<Vec<u8>, u16> {
    let mut out = Vec::new();
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await.map_err(|_| 400u16)?;
        if n == 0 {
            return Err(400);
        }
        let size_hex = line.trim().split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16).map_err(|_| 400u16)?;
        if size == 0 {
            // Drain trailing CRLF
            let mut trailer = String::new();
            let _ = reader.read_line(&mut trailer).await;
            break;
        }
        if out.len().saturating_add(size) > MAX_BODY_BYTES {
            return Err(413);
        }
        let start = out.len();
        out.resize(start + size, 0);
        reader
            .read_exact(&mut out[start..])
            .await
            .map_err(|_| 400u16)?;
        let mut crlf = [0u8; 2];
        reader.read_exact(&mut crlf).await.map_err(|_| 400u16)?;
    }
    Ok(out)
}

async fn handle_connection(stream: TcpStream, shared: Arc<BridgeShared>) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream);
    let mut request_line = String::new();
    let n = reader.read_line(&mut request_line).await?;
    if n == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.trim_end().split_whitespace().collect();
    if parts.len() < 2 {
        let mut s = reader.into_inner();
        write_json(&mut s, 400, "Bad Request", &json!({ "error": "Bad Request" })).await;
        return Ok(());
    }
    let http_method = parts[0].to_string();
    let target = parts[1].to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    let mut header_bytes = request_line.len();
    loop {
        let mut hline = String::new();
        let hn = reader.read_line(&mut hline).await?;
        if hn == 0 || hline == "\r\n" || hline == "\n" {
            break;
        }
        header_bytes += hn;
        if header_bytes > MAX_HEADER_BYTES {
            let mut s = reader.into_inner();
            write_json(
                &mut s,
                431,
                "Request Header Fields Too Large",
                &json!({ "error": "Headers Too Large" }),
            )
            .await;
            return Ok(());
        }
        if let Some((k, v)) = hline.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    if target != "/mcp" {
        let mut s = reader.into_inner();
        write_json(&mut s, 404, "Not Found", &json!({ "error": "Not Found" })).await;
        return Ok(());
    }
    if headers.get("authorization").map(String::as_str) != Some(shared.expected_auth.as_str()) {
        let mut s = reader.into_inner();
        write_json(
            &mut s,
            401,
            "Unauthorized",
            &json!({ "error": "Unauthorized" }),
        )
        .await;
        return Ok(());
    }
    if http_method == "DELETE" {
        let mut s = reader.into_inner();
        let _ = write_response(&mut s, 204, "No Content", None).await;
        return Ok(());
    }
    if http_method != "POST" {
        let mut s = reader.into_inner();
        write_json(
            &mut s,
            405,
            "Method Not Allowed",
            &json!({ "error": "Method Not Allowed" }),
        )
        .await;
        return Ok(());
    }

    let is_chunked = headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);
    let body_bytes = if is_chunked {
        match read_chunked_body(&mut reader).await {
            Ok(b) => b,
            Err(413) => {
                let mut s = reader.into_inner();
                write_json(
                    &mut s,
                    413,
                    "Payload Too Large",
                    &json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": { "code": -32700, "message": "Payload Too Large" }
                    }),
                )
                .await;
                return Ok(());
            }
            Err(_) => {
                let mut s = reader.into_inner();
                write_json(
                    &mut s,
                    400,
                    "Bad Request",
                    &json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": { "code": -32700, "message": "Invalid chunked body" }
                    }),
                )
                .await;
                return Ok(());
            }
        }
    } else {
        let content_len = headers
            .get("content-length")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0);
        if content_len > MAX_BODY_BYTES {
            let mut s = reader.into_inner();
            write_json(
                &mut s,
                413,
                "Payload Too Large",
                &json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": "Payload Too Large" }
                }),
            )
            .await;
            return Ok(());
        }
        let mut buf = vec![0u8; content_len];
        if content_len > 0 && reader.read_exact(&mut buf).await.is_err() {
            let mut s = reader.into_inner();
            write_json(
                &mut s,
                400,
                "Bad Request",
                &json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": "Truncated request body" }
                }),
            )
            .await;
            return Ok(());
        }
        buf
    };

    let mut stream = reader.into_inner();
    let text = String::from_utf8_lossy(&body_bytes);
    let body: Value = if text.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str(text.trim()) {
            Ok(v) => v,
            Err(_) => {
                write_json(
                    &mut stream,
                    400,
                    "Bad Request",
                    &json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": { "code": -32700, "message": "Invalid JSON" }
                    }),
                )
                .await;
                return Ok(());
            }
        }
    };

    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let method = body
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let params = body.get("params").cloned().unwrap_or_else(|| json!({}));

    match method {
        "notifications/initialized" | "notifications/cancelled" => {
            let _ = write_response(&mut stream, 202, "Accepted", None).await;
        }
        "initialize" => {
            let proto = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("2024-11-05");
            write_json(
                &mut stream,
                200,
                "OK",
                &json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "protocolVersion": proto,
                        "capabilities": { "tools": {} },
                        "serverInfo": {
                            "name": shared.server_info_name,
                            "version": "1.0.0",
                        },
                    },
                }),
            )
            .await;
        }
        "ping" => {
            write_json(
                &mut stream,
                200,
                "OK",
                &json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
            )
            .await;
        }
        "tools/list" => {
            let tools: Vec<Value> = shared
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "name": t.definition.name,
                        "description": t.definition.description,
                        "inputSchema": t.definition.input_schema,
                        "annotations": {
                            "readOnlyHint": t.read_only_hint,
                            "destructiveHint": false,
                            "idempotentHint": t.idempotent_hint,
                            "openWorldHint": false,
                        },
                    })
                })
                .collect();
            write_json(
                &mut stream,
                200,
                "OK",
                &json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "tools": tools },
                }),
            )
            .await;
        }
        "tools/call" => {
            let tool_name = params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !shared.tool_names.iter().any(|n| n == &tool_name) {
                write_json(
                    &mut stream,
                    200,
                    "OK",
                    &json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "isError": true,
                            "content": [{ "type": "text", "text": format!("未知工具：{}", tool_name) }],
                        },
                    }),
                )
                .await;
                return Ok(());
            }
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let (reply_tx, reply_rx) = oneshot::channel();
            if shared
                .call_tx
                .send(BridgeToolCall {
                    server_id: shared.id.clone(),
                    tool_name: tool_name.clone(),
                    arguments,
                    reply_tx,
                })
                .is_err()
            {
                write_json(
                    &mut stream,
                    200,
                    "OK",
                    &json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "isError": true,
                            "content": [{ "type": "text", "text": "MCP 桥接宿主已关闭" }],
                        },
                    }),
                )
                .await;
                return Ok(());
            }

            let mut shutdown_rx = shared.shutdown_rx.clone();
            let outcome = tokio::select! {
                r = reply_rx => match r {
                    Ok(res) => res,
                    Err(_) => Err("工具调用已中断".to_string()),
                },
                _ = async {
                    while shutdown_rx.changed().await.is_ok() {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                } => Err("运行已停止".to_string()),
            };

            match outcome {
                Ok(text) => {
                    let final_text = if text.trim().is_empty() && tool_name == ASK_USER_TOOL_NAME {
                        "用户已确认继续。".to_string()
                    } else {
                        text
                    };
                    write_json(
                        &mut stream,
                        200,
                        "OK",
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": final_text }],
                            },
                        }),
                    )
                    .await;
                }
                Err(err) => {
                    let prefix = if tool_name == ASK_USER_TOOL_NAME {
                        "向用户提问已中断："
                    } else if tool_name == LIST_BLUEPRINTS_TOOL_NAME
                        || tool_name == RUN_BLUEPRINT_TOOL_NAME
                    {
                        "蓝图工具调用失败："
                    } else {
                        "工具调用失败："
                    };
                    write_json(
                        &mut stream,
                        200,
                        "OK",
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "isError": true,
                                "content": [{ "type": "text", "text": format!("{}{}", prefix, err) }],
                            },
                        }),
                    )
                    .await;
                }
            }
        }
        other => {
            write_json(
                &mut stream,
                200,
                "OK",
                &json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": format!("Method not found: {}", other) },
                }),
            )
            .await;
        }
    }
    Ok(())
}
