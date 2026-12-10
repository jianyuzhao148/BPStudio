//! Language-agnostic out-of-process external plugin host using NDJSON JSON-RPC 2.0 over stdio.
//!
//! External plugins (written in Rust, Python, Go, or any language) communicate over stdin/stdout:
//! - Request:  `{"jsonrpc":"2.0","id":1,"method":"plugin.manifest","params":{}}`
//! - Response: `{"jsonrpc":"2.0","id":1,"result":{"id":"...","name":"...","version":"...","nodes":[...]}}`
//! - Request:  `{"jsonrpc":"2.0","id":2,"method":"plugin.execute","params":{"typeId":"...","nodeId":"...","config":{},"inputs":{},"workspace":"..."}}`
//! - Response: `{"jsonrpc":"2.0","id":2,"result":{"outputs":{},"next":"done","logs":["..."]}}`
//! - Request:  `{"jsonrpc":"2.0","id":3,"method":"plugin.shutdown","params":{}}`

use crate::engine::{CoreRegistry, ExecError, NodeContext, NodeExecutor, NodeOutcome};
use crate::security::filter_child_env;
use crate::types::NodeSpec;
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalPluginLaunch {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<PathBuf>,
    #[serde(default)]
    pub env_allowlist: Vec<String>,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_timeout_ms() -> u64 {
    30_000
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalPluginManifest {
    pub id: String,
    pub name: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(default)]
    pub nodes: Vec<NodeSpec>,
}

fn default_version() -> String {
    "0.1.0".to_string()
}

struct StdioRpcTransport {
    _child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

pub struct StdioPluginProcess {
    pub manifest: ExternalPluginManifest,
    timeout_ms: u64,
    next_id: AtomicU64,
    transport: Mutex<StdioRpcTransport>,
}

impl StdioPluginProcess {
    /// Spawns a plugin subprocess with filtered environment and fetches its `plugin.manifest`.
    pub async fn spawn(launch: ExternalPluginLaunch) -> Result<Arc<Self>, String> {
        let host_env: HashMap<String, String> = std::env::vars().collect();
        let safe_env = filter_child_env(&host_env, &launch.env_allowlist);

        let mut cmd = Command::new(&launch.command);
        cmd.args(&launch.args)
            .env_clear()
            .envs(&safe_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(dir) = &launch.cwd {
            cmd.current_dir(dir);
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动外部插件进程「{}」：{}", launch.command, e))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法打开外部插件标准输入".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法打开外部插件标准输出".to_string())?;

        let proc = Arc::new(Self {
            manifest: ExternalPluginManifest {
                id: String::new(),
                name: String::new(),
                version: default_version(),
                namespace: None,
                nodes: Vec::new(),
            },
            timeout_ms: launch.timeout_ms.clamp(500, 300_000),
            next_id: AtomicU64::new(1),
            transport: Mutex::new(StdioRpcTransport {
                _child: child,
                stdin,
                stdout: BufReader::new(stdout),
            }),
        });

        let raw_manifest = proc.rpc_call("plugin.manifest", json!({})).await?;
        let mut manifest: ExternalPluginManifest = serde_json::from_value(raw_manifest)
            .map_err(|e| format!("外部插件 manifest 格式无效：{}", e))?;
        if manifest.id.trim().is_empty() {
            return Err("外部插件 manifest 缺少 id".to_string());
        }
        let group_name = format!("插件 · {}", manifest.name);
        for spec in &mut manifest.nodes {
            if spec.group.is_none() {
                spec.group = Some(group_name.clone());
            }
            if spec.style.is_none() {
                spec.style = Some("agent".to_string());
            }
        }

        // Rebuild Arc with immutable manifest cleanly
        let transport = match Arc::try_unwrap(proc) {
            Ok(p) => p.transport,
            Err(_) => unreachable!(),
        };
        Ok(Arc::new(Self {
            manifest,
            timeout_ms: launch.timeout_ms.clamp(500, 300_000),
            next_id: AtomicU64::new(2),
            transport,
        }))
    }

    pub async fn rpc_call(&self, method: &str, params: Value) -> Result<Value, String> {
        let req_id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let req = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&req).map_err(|e| e.to_string())?;
        line.push('\n');

        let mut guard = self.transport.lock().await;
        guard
            .stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("向插件发送请求失败：{}", e))?;
        guard
            .stdin
            .flush()
            .await
            .map_err(|e| format!("刷新插件 stdin 失败：{}", e))?;

        let mut response_line = String::new();
        let read_res = tokio::time::timeout(
            Duration::from_millis(self.timeout_ms),
            guard.stdout.read_line(&mut response_line),
        )
        .await;
        match read_res {
            Err(_) => return Err(format!("外部插件调用 {} 超时 ({} ms)", method, self.timeout_ms)),
            Ok(Err(e)) => return Err(format!("读取外部插件响应失败：{}", e)),
            Ok(Ok(0)) => return Err("外部插件进程已提前退出".to_string()),
            Ok(Ok(_)) => {}
        }

        let resp: Value = serde_json::from_str(response_line.trim())
            .map_err(|e| format!("外部插件 JSON-RPC 响应解析失败：{}", e))?;
        if let Some(err_obj) = resp.get("error").filter(|v| !v.is_null()) {
            let msg = err_obj
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("外部插件返回未知错误");
            return Err(msg.to_string());
        }
        Ok(resp.get("result").cloned().unwrap_or(Value::Null))
    }

    pub async fn shutdown(&self) {
        let _ = self.rpc_call("plugin.shutdown", json!({})).await;
    }

    /// Registers every node advertised by this external plugin directly into `CoreRegistry`.
    pub fn register_into(self: &Arc<Self>, registry: &mut CoreRegistry) {
        for spec in &self.manifest.nodes {
            let exec = Arc::new(ExternalPluginNodeExecutor {
                plugin: self.clone(),
                type_id: spec.id.clone(),
                is_pure: spec.mode == crate::types::NodeMode::Pure,
            });
            registry.register(spec.clone(), exec);
        }
    }
}

struct ExternalPluginNodeExecutor {
    plugin: Arc<StdioPluginProcess>,
    type_id: String,
    is_pure: bool,
}

#[async_trait]
impl NodeExecutor for ExternalPluginNodeExecutor {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let mut inputs = Map::new();
        let port_ids: Vec<String> = ctx
            .indexed
            .ports
            .inputs
            .iter()
            .filter(|p| p.port_type != "Exec")
            .map(|p| p.id.clone())
            .collect();
        for pid in port_ids {
            if let Some(v) = ctx.read_input(&pid).await? {
                inputs.insert(pid, v);
            }
        }
        let params = json!({
            "typeId": self.type_id,
            "nodeId": ctx.indexed.node.id,
            "config": ctx.indexed.node.config,
            "inputs": inputs,
            "workspace": ctx.workspace_path().map(|p| p.to_string_lossy().to_string()),
            "demo": ctx.is_demo(),
        });

        let cancel = ctx.cancel_token();
        let res = tokio::select! {
            r = self.plugin.rpc_call("plugin.execute", params) => r.map_err(ExecError::Runtime)?,
            _ = cancel.cancelled() => return Err(ExecError::Cancelled),
        };

        if let Some(logs) = res.get("logs").and_then(|v| v.as_array()) {
            for entry in logs {
                if let Some(s) = entry.as_str() {
                    ctx.log(s, "info");
                }
            }
        }

        let outputs = res
            .get("outputs")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if self.is_pure {
            return Ok(NodeOutcome::pure(outputs));
        }
        let next = res
            .get("next")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| Some("done".to_string()));
        Ok(NodeOutcome { outputs, next })
    }
}
