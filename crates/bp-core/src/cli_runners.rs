//! Pure-Rust native CLI Agent runners for **Codex CLI** (`codex exec --json`) and
//! **Antigravity CLI** (`agy --input-format stream-json --output-format stream-json`).
//!
//! Zero-Degradation Whitebox principles:
//! - Never injects arbitrary boilerplate system prompts (passes user prompt & explicit skills verbatim)
//! - Strips conflicting API keys (`OPENAI_API_KEY`/`CODEX_API_KEY` for Codex, `GEMINI_API_KEY`/`GOOGLE_API_KEY` for Antigravity)
//! - Streams native JSONL / `stream-json` telemetry passively into `ctx.trace(...)` in real time
//! - Supports Antigravity bidirectional `stream-json` `ask_question` interactive Q&A via `ctx.pause`

/// Scoped to an isolated public reference lookup. Receives a completed search event.
pub(crate) const LIVE_SEARCH: &str = "ai:live-search";

use crate::agent_tools::{
    build_skills_prompt, execute_ask_user_tool, execute_list_blueprints_tool,
    execute_run_blueprint_tool, ASK_USER_TOOL_NAME, LIST_BLUEPRINTS_TOOL_NAME,
    RUN_BLUEPRINT_TOOL_NAME,
};
use crate::ai_http::{ChatTurn, ModelResponse};
use crate::engine::{CancelToken, ExecError, McpServerConfig, NodeContext, SkillConfig};
use crate::agent_tools::research;
use crate::mcp_bridge::{BridgeToolCall, LocalMcpBridge};
use crate::security::filter_child_env;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

mod session_images;

const SAFE_SANDBOX_MODES: &[&str] = &["read-only", "workspace-write"];
const SAFE_MCP_APPROVAL_MODES: &[&str] = &["approve", "reject"];

#[derive(Debug, Clone, Copy, Default)]
pub struct CodexBridgeOptions<'a> {
    pub interaction_mode: &'a str,
    pub blueprint_tools_mode: &'a str,
    pub blueprint_tools_dir: &'a str,
}

// Windows CreateProcess only infers .exe, whereas npm installs .cmd launchers.
// Only search absolute directories, never the blueprint's working directory.
#[cfg(windows)]
fn windows_cli_program(name: &str, dirs: impl Iterator<Item = PathBuf>) -> PathBuf {
    let path = Path::new(name);
    if path.file_name() != Some(path.as_os_str()) {
        return path.to_owned();
    }
    for dir in dirs.filter(|dir| dir.is_absolute()) {
        let candidate = dir.join(path);
        if path.extension().is_some() {
            if candidate.is_file() {
                return candidate;
            }
        } else {
            for ext in ["exe", "cmd"] {
                let file = candidate.with_extension(ext);
                if file.is_file() {
                    return file;
                }
            }
        }
    }
    path.to_owned()
}

/// Fast filesystem-only check whether a CLI binary exists on explicit path or PATH (zero subprocess cost).
pub fn is_cli_program_available(cli_path: &str, default_name: &str) -> bool {
    let raw = cli_path.trim();
    let name = raw
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(raw);
    let name = if name.is_empty() { default_name } else { name };
    let path = Path::new(name);
    if path.file_name() != Some(path.as_os_str()) {
        return path.is_file();
    }
    #[cfg(windows)]
    {
        let path_env = std::env::var_os("PATH").unwrap_or_default();
        let npm = std::env::var_os("APPDATA").map(|root| PathBuf::from(root).join("npm"));
        let found = windows_cli_program(name, std::env::split_paths(&path_env).chain(npm));
        found.is_absolute() && found.is_file()
    }
    #[cfg(not(windows))]
    {
        let path_env = std::env::var_os("PATH").unwrap_or_default();
        std::env::split_paths(&path_env)
            .filter(|dir| dir.is_absolute())
            .any(|dir| dir.join(path).is_file())
    }
}

/// Shared launcher for desktop login, status probes and headless agent runs.
pub fn provider_cli_command(cli_path: &str, default_name: &str) -> Command {
    let raw = cli_path.trim();
    let name = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(raw);
    let name = if name.is_empty() { default_name } else { name };
    #[cfg(windows)]
    let name = {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let npm = std::env::var_os("APPDATA").map(|root| PathBuf::from(root).join("npm"));
        windows_cli_program(name, std::env::split_paths(&path).chain(npm))
    };
    let mut command = Command::new(name);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    command.kill_on_drop(true);
    command
}

fn build_cli_env(
    strip_keys: &[&str],
    allowed_env_vars: &[String],
    extra: &HashMap<String, String>,
) -> HashMap<String, String> {
    let host_env: HashMap<String, String> = std::env::vars().collect();
    let mut env = filter_child_env(&host_env, allowed_env_vars);
    for k in strip_keys {
        env.remove(*k);
    }
    for (k, v) in extra {
        env.insert(k.clone(), v.clone());
    }
    env
}

pub fn build_combined_cli_prompt(
    system_prompt: &str,
    skills: &[SkillConfig],
    turns: &[ChatTurn],
) -> String {
    let mut sections = Vec::new();
    let skills_block = build_skills_prompt(skills);
    if !system_prompt.trim().is_empty() {
        sections.push(system_prompt.trim().to_string());
    }
    if !skills_block.is_empty() {
        sections.push(skills_block);
    }
    if turns.len() > 1 {
        let mut hist = Vec::new();
        for t in &turns[..turns.len() - 1] {
            let tag = if t.role == "assistant" { "Assistant" } else { "User" };
            hist.push(format!("[{}]\n{}", tag, t.content));
        }
        sections.push(format!("以下是此前多轮对话历史：\n\n{}", hist.join("\n\n")));
    }
    if let Some(last) = turns.last() {
        sections.push(last.content.clone());
    }
    sections.join("\n\n")
}

fn sanitize_toml_key(raw: &str, idx: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        format!("bp_mcp_{}", idx + 1)
    } else {
        format!("bp_{}", trimmed)
    }
}

#[allow(clippy::too_many_arguments)]
pub fn build_codex_exec_args(
    model: &str,
    sandbox: &str,
    approve_for_me: bool,
    cwd: Option<&Path>,
    image_paths: &[PathBuf],
    output_file: Option<&Path>,
    mcp_servers: &[McpServerConfig],
    mcp_env_out: &mut HashMap<String, String>,
) -> Vec<String> {
    let policy = if SAFE_SANDBOX_MODES.contains(&sandbox) {
        sandbox
    } else {
        "read-only"
    };
    let mut args = vec![
        "exec".into(),
        "--skip-git-repo-check".into(),
        "--ephemeral".into(),
        "--color".into(),
        "never".into(),
        "--json".into(),
    ];
    if approve_for_me && policy == "workspace-write" {
        args.push("--approve-for-me".into());
    } else {
        args.push("-s".into());
        args.push(policy.into());
    }
    if let Some(dir) = cwd {
        args.push("-C".into());
        args.push(dir.to_string_lossy().to_string());
    }
    if !model.trim().is_empty() {
        args.push("-m".into());
        args.push(model.trim().to_string());
    }
    if let Some(out_f) = output_file {
        args.push("-o".into());
        args.push(out_f.to_string_lossy().to_string());
    }
    for img in image_paths {
        args.push("-i".into());
        args.push(img.to_string_lossy().to_string());
    }
    for (idx, srv) in mcp_servers.iter().enumerate() {
        let key = sanitize_toml_key(if !srv.id.is_empty() { &srv.id } else { &srv.name }, idx);
        if srv.transport == "stdio" && !srv.command.trim().is_empty() {
            args.push("-c".into());
            args.push(format!(
                "mcp_servers.{}.command={}",
                key,
                serde_json::to_string(&srv.command).unwrap_or_else(|_| "\"\"".into())
            ));
            if !srv.args.is_empty() {
                let arr: Vec<String> = srv
                    .args
                    .iter()
                    .map(|a| serde_json::to_string(a).unwrap_or_else(|_| "\"\"".into()))
                    .collect();
                args.push("-c".into());
                args.push(format!("mcp_servers.{}.args=[{}]", key, arr.join(",")));
            }
            if SAFE_MCP_APPROVAL_MODES.contains(&srv.default_tools_approval_mode.as_str()) {
                args.push("-c".into());
                args.push(format!(
                    "mcp_servers.{}.default_tools_approval_mode={}",
                    key,
                    serde_json::to_string(&srv.default_tools_approval_mode)
                        .unwrap_or_else(|_| "\"\"".into())
                ));
            }
        } else if srv.transport == "http" && !srv.url.trim().is_empty() {
            // A local workflow tool can wait for human input and long-running child graphs.
            if matches!(srv.id.as_str(), "bp_blueprint_tools" | "ask_user" | "bp_research") {
                args.push("-c".into());
                args.push(format!("mcp_servers.{}.tool_timeout_sec=14400", key));
            }
            args.push("-c".into());
            args.push(format!(
                "mcp_servers.{}.url={}",
                key,
                serde_json::to_string(&srv.url).unwrap_or_else(|_| "\"\"".into())
            ));
            if !srv.auth_token.is_empty() {
                let env_var = format!(
                    "BP_MCP_BEARER_{}",
                    key.to_ascii_uppercase()
                        .chars()
                        .map(|c| if c.is_ascii_alphanumeric() || c == '_' { c } else { '_' })
                        .collect::<String>()
                );
                args.push("-c".into());
                args.push(format!(
                    "mcp_servers.{}.bearer_token_env_var={}",
                    key,
                    serde_json::to_string(&env_var).unwrap_or_else(|_| "\"\"".into())
                ));
                mcp_env_out.insert(env_var, srv.auth_token.clone());
            }
            if SAFE_MCP_APPROVAL_MODES.contains(&srv.default_tools_approval_mode.as_str()) {
                args.push("-c".into());
                args.push(format!(
                    "mcp_servers.{}.default_tools_approval_mode={}",
                    key,
                    serde_json::to_string(&srv.default_tools_approval_mode)
                        .unwrap_or_else(|_| "\"\"".into())
                ));
            }
        }
    }
    args.push("-".into());
    args
}

#[allow(clippy::too_many_arguments)]
pub async fn run_codex_cli(
    ctx: &mut NodeContext<'_>,
    cwd: Option<&Path>,
    cli_path: &str,
    model: &str,
    sandbox: &str,
    approve_for_me: bool,
    prompt_text: &str,
    image_paths: &[PathBuf],
    mcp_servers: &[McpServerConfig],
    bridge_opts: CodexBridgeOptions<'_>,
    timeout_ms: u64,
    turn_num: u64,
    cancel: &CancelToken,
) -> Result<ModelResponse, ExecError> {
    // Trial image generation uses the explicitly pinned CLI only. Do not load
    // personal MCP servers or give an image prompt access to a command shell.
    let trial = crate::ai_http::trial_images::TrialImages::active()?;
    let trial = trial.as_ref().filter(|policy| policy.assets.is_some());
    if let Some(policy) = trial {
        let grant = policy.assets.as_ref().unwrap();
        if Path::new(cli_path) != grant.cli_path || model != grant.model
            || sandbox != "read-only" || approve_for_me || !mcp_servers.is_empty()
            || bridge_opts.interaction_mode == "ask-when-needed"
            || !matches!(bridge_opts.blueprint_tools_mode, "" | "off")
            || ctx.config_value("outputFormat").as_ref().and_then(Value::as_str) != Some("image")
        {
            return Err(ExecError::Runtime("试跑生图的 CLI、模型或工具与授权不一致".into()));
        }
        for path in image_paths {
            policy.read(path).await?;
        }
    }
    let cwd = trial.and_then(|policy| policy.outputs.as_deref()).or(cwd);
    let (bridge_tx, mut bridge_rx) = mpsc::unbounded_channel::<BridgeToolCall>();
    let mut bridges: Vec<LocalMcpBridge> = Vec::new();
    let mut effective_mcp: Vec<McpServerConfig> = mcp_servers.to_vec();

    if trial.is_none() && research::enabled(ctx) {
        let bridge = LocalMcpBridge::start_with_sender(research::bridge(), bridge_tx.clone())
            .await
            .map_err(ExecError::Runtime)?;
        effective_mcp.push(bridge.mcp_server_config());
        bridges.push(bridge);
    }
    if bridge_opts.interaction_mode == "ask-when-needed" {
        match LocalMcpBridge::start_ask_user(bridge_tx.clone()).await {
            Ok(b) => {
                effective_mcp.push(b.mcp_server_config());
                bridges.push(b);
            }
            Err(e) => {
                ctx.log(&format!("启动本地 ask_user MCP 桥失败：{}", e), "warn");
            }
        }
    }
    if !bridge_opts.blueprint_tools_mode.is_empty() && bridge_opts.blueprint_tools_mode != "off" {
        match LocalMcpBridge::start_blueprint_tools(bridge_tx.clone()).await {
            Ok(b) => {
                effective_mcp.push(b.mcp_server_config());
                bridges.push(b);
            }
            Err(e) => {
                ctx.log(&format!("启动本地蓝图调度 MCP 桥失败：{}", e), "warn");
            }
        }
    }
    drop(bridge_tx);
    let mut has_bridges = !bridges.is_empty();

    let out_file = std::env::temp_dir().join(format!("bp-codex-out-{}.txt", uuid::Uuid::new_v4()));
    let mut mcp_env = HashMap::new();
    let mut args = build_codex_exec_args(
        model,
        sandbox,
        approve_for_me,
        cwd,
        image_paths,
        Some(&out_file),
        &effective_mcp,
        &mut mcp_env,
    );
    let search = ctx.registry_arc().services.get(LIVE_SEARCH).cloned().filter(|_| trial.is_none());
    if search.is_some() {
        args.insert(0, "--search".into());
    }
    if trial.is_some() {
        args.splice(1..1, ["--ignore-user-config", "--no-subagents", "--disable", "shell_tool"].map(str::to_owned));
    }
    // A standalone Codex CLI cannot reuse its parent desktop process's
    // Windows package registration. Keep the requested CLI sandbox policy.
    let env = build_cli_env(
        &[
            "OPENAI_API_KEY",
            "CODEX_API_KEY",
            "CODEX_WINDOWS_REGISTERED_CORE",
            "CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY",
        ],
        ctx.exec_env_allowlist(),
        &mcp_env,
    );

    let mut cmd = provider_cli_command(cli_path, "codex");
    let mut generated = session_images::SessionImages::codex(&env, cwd);
    cmd.args(&args)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(ref dir) = cwd {
        cmd.current_dir(dir);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            for b in bridges {
                b.close().await;
            }
            return Err(ExecError::Runtime(format!(
                "无法启动 Codex CLI（{}）：{}。请先安装 @openai/codex 或在设置中填写正确路径",
                cmd.as_std().get_program().to_string_lossy(), e
            )));
        }
    };

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(prompt_text.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            let _ = child.kill().await;
            for b in bridges {
                b.close().await;
            }
            return Err(ExecError::Runtime("无法读取 Codex CLI 输出".to_string()));
        }
    };
    let mut stderr_opt = child.stderr.take();
    let stderr_task = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(ref mut se) = stderr_opt {
            use tokio::io::AsyncReadExt;
            let _ = se.read_to_string(&mut buf).await;
        }
        buf
    });

    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    let mut messages: Vec<String> = Vec::new();
    let mut thoughts: Vec<String> = Vec::new();
    let mut last_error = None;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms.clamp(1_000, 7_200_000));

    loop {
        line.clear();
        tokio::select! {
            r = reader.read_line(&mut line) => {
                match r {
                    Ok(0) => break,
                    Ok(_) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(ev) = serde_json::from_str::<Value>(trimmed) {
                            generated.observe(&ev);
                            if let Some(signal) = &search {
                                if ev["type"] == "item.completed"
                                    && matches!(ev["item"]["type"].as_str(), Some("web_search" | "web_search_call" | "webSearch"))
                                {
                                    let _ = signal(ev["item"].clone()).await;
                                }
                            }
                            if let Some(msg) = codex_event_error(&ev) {
                                last_error = Some(msg.chars().take(400).collect::<String>());
                            }
                            handle_codex_jsonl_event(ctx, &ev, turn_num, &mut messages, &mut thoughts);
                        }
                    }
                    Err(_) => break,
                }
            }
            maybe_call = bridge_rx.recv(), if has_bridges => {
                if let Some(call) = maybe_call {
                    let result = dispatch_codex_bridge_call(
                        ctx,
                        &call.tool_name,
                        &call.arguments,
                        bridge_opts,
                        turn_num,
                    ).await;
                    let _ = call.reply_tx.send(result);
                } else {
                    has_bridges = false;
                }
            }
            _ = tokio::time::sleep_until(deadline) => {
                let _ = child.kill().await;
                let _ = tokio::fs::remove_file(&out_file).await;
                for b in bridges {
                    b.close().await;
                }
                return Err(ExecError::Runtime(format!("Codex CLI 执行超时（{} ms）", timeout_ms)));
            }
            _ = cancel.cancelled() => {
                let _ = child.kill().await;
                let _ = tokio::fs::remove_file(&out_file).await;
                for b in bridges {
                    b.close().await;
                }
                return Err(ExecError::Cancelled);
            }
        }
    }

    let status = tokio::select! {
        s = child.wait() => s.map_err(|e| ExecError::Runtime(format!("等待 Codex CLI 失败：{}", e))),
        _ = tokio::time::sleep_until(deadline) => {
            let _ = child.kill().await;
            let _ = tokio::fs::remove_file(&out_file).await;
            for b in bridges {
                b.close().await;
            }
            return Err(ExecError::Runtime(format!("Codex CLI 执行超时（{} ms）", timeout_ms)));
        }
        _ = cancel.cancelled() => {
            let _ = child.kill().await;
            let _ = tokio::fs::remove_file(&out_file).await;
            for b in bridges {
                b.close().await;
            }
            return Err(ExecError::Cancelled);
        }
    };
    for b in bridges {
        b.close().await;
    }
    let status = status?;
    let stderr_txt = stderr_task.await.unwrap_or_default();
    let file_text = tokio::fs::read_to_string(&out_file).await.ok();
    let _ = tokio::fs::remove_file(&out_file).await;

    let final_text = file_text
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| messages.join("\n").trim().to_string());

    if !status.success()
        && (final_text.is_empty()
            || generated.called()
            || ctx.config_value("outputFormat").as_ref().and_then(Value::as_str) == Some("image"))
    {
        let reason = last_error.as_deref().unwrap_or_else(|| stderr_txt.trim());
        let reason = if reason.is_empty() { "未返回错误详情" } else { reason };
        return Err(ExecError::Runtime(format!(
            "Codex CLI 执行失败（{}）：{}",
            status,
            reason.chars().take(400).collect::<String>()
        )));
    }

    let generated_images = if status.success() {
        generated.collect(ctx, turn_num, cancel).await?
    } else {
        Vec::new()
    };
    Ok(ModelResponse {
        generated_images,
        text: final_text,
        thinking: if thoughts.is_empty() {
            None
        } else {
            Some(thoughts.join("\n"))
        },
    })
}

async fn dispatch_codex_bridge_call(
    ctx: &mut NodeContext<'_>,
    tool_name: &str,
    arguments: &Value,
    opts: CodexBridgeOptions<'_>,
    turn_num: u64,
) -> Result<String, String> {
    let started = Instant::now();
    ctx.trace_with_turn(
        "tool",
        &format!("Codex 调用 {}", tool_name),
        Some("running"),
        Some(turn_num),
        Some("通过本地 MCP 桥执行"),
        None,
        Some(arguments.clone()),
    );
    let outcome = match tool_name {
        research::CATALOG | research::PROBE => research::execute(ctx, tool_name, arguments)
            .await
            .map_err(|e| e.message()),
        ASK_USER_TOOL_NAME => execute_ask_user_tool(ctx, arguments)
            .await
            .map_err(|e| e.message()),
        LIST_BLUEPRINTS_TOOL_NAME => {
            let val = execute_list_blueprints_tool(
                ctx,
                opts.blueprint_tools_mode,
                opts.blueprint_tools_dir,
                arguments,
            );
            Ok(serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string()))
        }
        RUN_BLUEPRINT_TOOL_NAME => {
            execute_run_blueprint_tool(ctx, opts.blueprint_tools_mode, arguments)
                .await
                .map(|val| serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string()))
                .map_err(|e| e.message())
        }
        other => Err(format!("未知工具：{}", other)),
    };
    let elapsed_ms = started.elapsed().as_millis();
    match &outcome {
        Ok(text) => {
            ctx.trace_with_turn(
                "tool",
                &format!("Codex 调用 {}", tool_name),
                Some("completed"),
                Some(turn_num),
                Some(&format!("完成 ({}ms)", elapsed_ms)),
                Some(&text.chars().take(1200).collect::<String>()),
                None,
            );
        }
        Err(err) => {
            ctx.trace_with_turn(
                "tool",
                &format!("Codex 调用 {}", tool_name),
                Some("failed"),
                Some(turn_num),
                Some(err),
                None,
                None,
            );
        }
    }
    outcome
}

fn codex_event_error(ev: &Value) -> Option<&str> {
    if !matches!(ev.get("type")?.as_str()?, "error" | "turn.failed") {
        return None;
    }
    [ev.pointer("/error/message"), ev.get("message"), ev.get("error")]
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .find(|s| !s.is_empty())
}

fn handle_codex_jsonl_event(
    ctx: &mut NodeContext<'_>,
    ev: &Value,
    turn_num: u64,
    messages: &mut Vec<String>,
    thoughts: &mut Vec<String>,
) {
    let ev_type = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let item = ev.get("item").and_then(|v| v.as_object());
    match ev_type {
        "item.completed" | "item.updated" => {
            let Some(item) = item else { return };
            let itype = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match itype {
                "reasoning" => {
                    if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                        if ev_type == "item.completed" && !t.trim().is_empty() {
                            thoughts.push(t.to_string());
                            ctx.trace_with_turn(
                                "reasoning",
                                "Codex 思考",
                                Some("completed"),
                                Some(turn_num),
                                Some(&format!("{} 字符", t.chars().count())),
                                Some(t),
                                None,
                            );
                        }
                    }
                }
                "command_execution" => {
                    let cmd = item.get("command").and_then(|v| v.as_str()).unwrap_or("");
                    let out = item.get("aggregated_output").and_then(|v| v.as_str());
                    let st = if ev_type == "item.completed" { "completed" } else { "running" };
                    ctx.trace_with_turn(
                        "tool",
                        &format!("命令 · {}", cmd.chars().take(60).collect::<String>()),
                        Some(st),
                        Some(turn_num),
                        Some(cmd),
                        out,
                        Some(json!({ "command": cmd, "exitCode": item.get("exit_code") })),
                    );
                }
                "mcp_tool_call" => {
                    let tool = item.get("tool").and_then(|v| v.as_str()).unwrap_or("mcp");
                    let st = if ev_type == "item.completed" { "completed" } else { "running" };
                    ctx.trace_with_turn(
                        "tool",
                        &format!("MCP · {}", tool),
                        Some(st),
                        Some(turn_num),
                        Some(tool),
                        None,
                        Some(Value::Object(item.clone())),
                    );
                }
                "agent_message" if ev_type == "item.completed" => {
                    if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                        if !t.trim().is_empty() {
                            messages.push(t.to_string());
                        }
                    }
                }
                _ => {}
            }
        }
        "error" | "turn.failed" => {
            let msg = codex_event_error(ev).unwrap_or("Codex CLI 错误");
            ctx.trace_with_turn("info", "Codex 告警", Some("failed"), Some(turn_num), Some(msg), Some(msg), None);
        }
        _ => {}
    }
}

pub fn build_antigravity_exec_args(
    model: &str,
    sandbox: &str,
    approve_for_me: bool,
) -> Vec<String> {
    let mode = if sandbox == "workspace-write" {
        if approve_for_me { "auto" } else { "accept-edits" }
    } else {
        "plan"
    };
    let mut args = vec!["--sandbox".into(), format!("--mode={}", mode)];
    if !model.trim().is_empty() {
        args.push("--model".into());
        args.push(model.trim().to_string());
    }
    args.push("--input-format".into());
    args.push("stream-json".into());
    args.push("--output-format".into());
    args.push("stream-json".into());
    args
}

fn agy_user_message(content: &str) -> Value {
    // agy 1.5 uses event, older versions use type.
    json!({"event":"user","type":"user","message":{"role":"user","content":content}})
}

fn agy_result_text(ev: &Value) -> Option<&str> {
    ev.pointer("/result/response")
        .or_else(|| ev.get("result").filter(|v| v.is_string()))
        .or_else(|| ev.get("text"))
        .and_then(Value::as_str)
}

#[test]
fn agy_stream_envelopes() {
    let msg = agy_user_message("hello");
    assert_eq!(msg["event"], "user");
    assert_eq!(msg["type"], "user");
    assert_eq!(msg["message"]["content"], "hello");
    assert_eq!(agy_result_text(&json!({"event":"result","result":{"response":"ok"}})), Some("ok"));
    assert_eq!(agy_result_text(&json!({"type":"result","result":"ok"})), Some("ok"));
}

#[allow(clippy::too_many_arguments)]
pub async fn run_antigravity_cli(
    ctx: &mut NodeContext<'_>,
    cwd: Option<&Path>,
    cli_path: &str,
    model: &str,
    sandbox: &str,
    approve_for_me: bool,
    prompt_text: &str,
    timeout_ms: u64,
    turn_num: u64,
    cancel: &CancelToken,
) -> Result<ModelResponse, ExecError> {
    let args = build_antigravity_exec_args(model, sandbox, approve_for_me);
    let env = build_cli_env(
        &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        ctx.exec_env_allowlist(),
        &HashMap::new(),
    );
    let mut cmd = provider_cli_command(cli_path, "agy");
    cmd.args(&args)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(ref dir) = cwd {
        cmd.current_dir(dir);
    }
    let mut generated = session_images::SessionImages::antigravity();
    let mut child = cmd.spawn().map_err(|e| {
        ExecError::Runtime(format!(
            "无法启动 Antigravity CLI（{}）：{}。请先安装 agy 或在设置中填写正确路径",
            cmd.as_std().get_program().to_string_lossy(), e
        ))
    })?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| ExecError::Runtime("无法打开 Antigravity CLI stdin".to_string()))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| ExecError::Runtime("无法打开 Antigravity CLI stdout".to_string()))?;
    let mut stderr_opt = child.stderr.take();
    let stderr_task = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(ref mut se) = stderr_opt {
            use tokio::io::AsyncReadExt;
            let _ = se.read_to_string(&mut buf).await;
        }
        buf
    });

    // Send initial user message as stream-json line
    let init_msg = agy_user_message(prompt_text);
    let mut init_line = serde_json::to_string(&init_msg).unwrap_or_default();
    init_line.push('\n');
    let _ = stdin.write_all(init_line.as_bytes()).await;
    let _ = stdin.flush().await;

    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    let mut final_text = String::new();
    let mut thoughts: Vec<String> = Vec::new();
    let mut denied_actions: Vec<String> = Vec::new();
    let mut result_error = None;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms.clamp(1_000, 7_200_000));

    loop {
        line.clear();
        let read_res = tokio::select! {
            r = reader.read_line(&mut line) => r,
            _ = tokio::time::sleep_until(deadline) => {
                let _ = child.kill().await;
                return Err(ExecError::Runtime(format!("Antigravity CLI 执行超时（{} ms）", timeout_ms)));
            }
            _ = cancel.cancelled() => {
                let _ = child.kill().await;
                return Err(ExecError::Cancelled);
            }
        };
        match read_res {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(ev) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                generated.observe_agy(&ev);
                let ev_type = ev.get("event").or_else(|| ev.get("type")).and_then(Value::as_str).unwrap_or("");
                match ev_type {
                    "step_update" => {
                        let step = ev.get("step_update").or_else(|| ev.get("step")).unwrap_or(&ev);
                        let title = step
                            .get("title")
                            .or_else(|| step.get("name"))
                            .or_else(|| step.get("step_type"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("步骤更新");
                        let st = match step.get("status").or_else(|| step.get("state")).and_then(Value::as_str) {
                            Some("DONE") => "completed",
                            Some("ACTIVE") | None => "running",
                            Some(other) => other,
                        };
                        ctx.trace_with_turn("tool", title, Some(st), Some(turn_num), Some(title), None, Some(step.clone()));
                    }
                    "thinking" | "thought" => {
                        if let Some(t) = ev.get("text").or_else(|| ev.get("content")).and_then(|v| v.as_str()) {
                            thoughts.push(t.to_string());
                            ctx.trace_with_turn("reasoning", "Antigravity 思考", Some("completed"), Some(turn_num), None, Some(t), None);
                        }
                    }
                    "ask_question" => {
                        // Bidirectional stream-json interactive question!
                        let answer = execute_ask_user_tool(ctx, &ev).await?;
                        let reply = agy_user_message(&answer);
                        let mut rline = serde_json::to_string(&reply).unwrap_or_default();
                        rline.push('\n');
                        let _ = stdin.write_all(rline.as_bytes()).await;
                        let _ = stdin.flush().await;
                    }
                    "assistant" | "message" => {
                        if let Some(t) = ev
                            .pointer("/message/content")
                            .or_else(|| ev.get("text"))
                            .or_else(|| ev.get("content"))
                            .and_then(|v| v.as_str())
                        {
                            if !t.trim().is_empty() {
                                final_text = t.to_string();
                            }
                        }
                    }
                    "result" => {
                        if let Some(error) = ev.pointer("/result/error").and_then(Value::as_str).filter(|e| !e.is_empty()) {
                            result_error = Some(error.chars().take(400).collect::<String>());
                        }
                        if let Some(state) = ev.pointer("/result/status").and_then(Value::as_str) {
                            if matches!(state, "ERROR" | "CANCELLED" | "FAILED") && result_error.is_none() {
                                result_error = Some(state.to_owned());
                            }
                        }
                        if let Some(t) = agy_result_text(&ev) {
                            if !t.trim().is_empty() {
                                final_text = t.to_string();
                            }
                        }
                        if let Some(arr) = ev.pointer("/result/denied_actions").or_else(|| ev.get("denied_actions")).and_then(Value::as_array) {
                            for d in arr {
                                if let Some(s) = d.as_str() {
                                    denied_actions.push(s.to_string());
                                } else {
                                    denied_actions.push(d.to_string());
                                }
                            }
                        }
                        break;
                    }
                    _ => {}
                }
            }
            Err(_) => break,
        }
    }

    drop(stdin);
    let status = tokio::select! {
        s = child.wait() => s.map_err(|e| ExecError::Runtime(format!("等待 Antigravity CLI 失败：{}", e)))?,
        _ = tokio::time::sleep_until(deadline) => {
            let _ = child.kill().await;
            return Err(ExecError::Runtime(format!("Antigravity CLI 执行超时（{} ms）", timeout_ms)));
        }
        _ = cancel.cancelled() => {
            let _ = child.kill().await;
            return Err(ExecError::Cancelled);
        }
    };
    let stderr_txt = stderr_task.await.unwrap_or_default();
    if let Some(error) = result_error {
        return Err(ExecError::Runtime(format!("Antigravity CLI 执行失败：{error}")));
    }
    let require_image = ctx.config_value("outputFormat").as_ref().and_then(Value::as_str) == Some("image");
    if final_text.trim().is_empty() || generated.called() || require_image {
        if final_text.trim().is_empty() && !denied_actions.is_empty() {
            return Err(ExecError::Runtime(format!(
                "Antigravity CLI 因沙箱权限被拒绝：{}",
                denied_actions.join("；")
            )));
        }
        if !status.success() {
            return Err(ExecError::Runtime(format!(
                "Antigravity CLI 执行失败 (退出码 {:?})：{}",
                status.code(),
                stderr_txt.trim().chars().take(400).collect::<String>()
            )));
        }
    }

    Ok(ModelResponse {
        generated_images: generated.collect(ctx, turn_num, cancel).await?,
        text: final_text.trim().to_string(),
        thinking: if thoughts.is_empty() {
            None
        } else {
            Some(thoughts.join("\n"))
        },
    })
}

/// Pure-Rust native runner for **Claude Code CLI** (`claude -p --output-format json`).
#[allow(clippy::too_many_arguments)]
pub async fn run_claude_cli(
    ctx: &mut NodeContext<'_>,
    cwd: Option<&Path>,
    cli_path: &str,
    model: &str,
    sandbox: &str,
    approve_for_me: bool,
    prompt_text: &str,
    timeout_ms: u64,
    turn_num: u64,
    cancel: &CancelToken,
) -> Result<ModelResponse, ExecError> {
    let mut args = vec!["-p".into(), "--output-format".into(), "json".into()];
    if !model.trim().is_empty() {
        args.push("--model".into());
        args.push(model.trim().to_string());
    }
    if sandbox == "workspace-write" {
        if approve_for_me {
            args.push("--permission-mode".into());
            args.push("bypassPermissions".into());
        } else {
            args.push("--permission-mode".into());
            args.push("acceptEdits".into());
        }
    } else {
        args.push("--permission-mode".into());
        args.push("plan".into());
    }
    let env = build_cli_env(
        &["ANTHROPIC_API_KEY"],
        ctx.exec_env_allowlist(),
        &HashMap::new(),
    );
    let mut cmd = provider_cli_command(cli_path, "claude");
    cmd.args(&args)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    let mut child = cmd.spawn().map_err(|e| {
        ExecError::Runtime(format!(
            "无法启动 Claude CLI（{}）：{}。请先安装 Claude Code CLI 或配置 ANTHROPIC_API_KEY",
            cmd.as_std().get_program().to_string_lossy(),
            e
        ))
    })?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(prompt_text.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }
    let deadline = Duration::from_millis(timeout_ms.clamp(1_000, 7_200_000));
    let output = tokio::select! {
        res = tokio::time::timeout(deadline, child.wait_with_output()) => match res {
            Ok(Ok(out)) => out,
            Ok(Err(e)) => return Err(ExecError::Runtime(format!("等待 Claude CLI 失败：{}", e))),
            Err(_) => return Err(ExecError::Runtime(format!("Claude CLI 执行超时（{} ms）", timeout_ms))),
        },
        _ = cancel.cancelled() => return Err(ExecError::Cancelled),
    };
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !output.status.success() {
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(ExecError::Runtime(format!(
            "Claude CLI 执行失败（{}）：{}",
            output.status,
            detail.chars().take(400).collect::<String>()
        )));
    }
    let text = serde_json::from_str::<Value>(&stdout)
        .ok()
        .and_then(|v| {
            v.get("result")
                .or_else(|| v.get("text"))
                .or_else(|| v.pointer("/message/content"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or(stdout);
    ctx.trace_with_turn(
        "tool",
        "Claude CLI 完成",
        Some("completed"),
        Some(turn_num),
        Some(&format!("{} 字符", text.chars().count())),
        None,
        None,
    );
    Ok(ModelResponse {
        generated_images: Vec::new(),
        text: text.trim().to_string(),
        thinking: None,
    })
}

/// Probes Codex CLI or Antigravity CLI installation & login status natively in Rust.
pub async fn probe_cli_provider(provider_id: &str, cli_path: &str) -> Value {
    let started = Instant::now();
    let is_agy = provider_id == "gemini" || cli_path.to_ascii_lowercase().contains("agy");
    let default_name = if is_agy { "agy" } else { "codex" };
    let mut cmd = provider_cli_command(cli_path, default_name);
    let ver = tokio::time::timeout(
        Duration::from_secs(8),
        cmd.arg("--version").output(),
    )
    .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    let Ok(Ok(out)) = ver else {
        return json!({
            "ok": false,
            "installed": false,
            "loggedIn": false,
            "latencyMs": latency_ms,
            "message": format!("未检测到 {}（{}），请检查 CLI 命令路径", if is_agy { "Antigravity CLI" } else { "Codex CLI" }, cmd.as_std().get_program().to_string_lossy()),
        });
    };
    let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if is_agy {
        return json!({
            "ok": out.status.success(),
            "installed": true,
            "loggedIn": out.status.success(),
            "version": version,
            "latencyMs": latency_ms,
            "message": if out.status.success() {
                format!("Antigravity CLI 已就绪（{}）", version)
            } else {
                "Antigravity CLI 返回异常状态".to_string()
            },
        });
    }
    let login = tokio::time::timeout(
        Duration::from_secs(10),
        provider_cli_command(cli_path, default_name).args(["login", "status"]).output(),
    )
    .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    match login {
        Ok(Ok(lout)) => {
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&lout.stdout),
                String::from_utf8_lossy(&lout.stderr)
            );
            let logged_in = lout.status.success()
                && !combined.to_ascii_lowercase().contains("not logged in")
                && !combined.to_ascii_lowercase().contains("logged out");
            json!({
                "ok": logged_in,
                "installed": true,
                "loggedIn": logged_in,
                "version": version,
                "latencyMs": latency_ms,
                "message": if logged_in {
                    format!("Codex CLI 已登录就绪（{}）", version)
                } else {
                    format!("Codex CLI 已安装（{}），但尚未登录", version)
                },
            })
        }
        _ => json!({
            "ok": false,
            "installed": true,
            "loggedIn": false,
            "version": version,
            "latencyMs": latency_ms,
            "message": "检测 Codex CLI 登录状态超时",
        }),
    }
}

#[cfg(test)]
mod codex_tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn windows_cli_finds_npm_shims_and_preserves_explicit_paths() {
        let dir = std::env::temp_dir().join(format!("bp CLI {}", uuid::Uuid::new_v4()));
        let npm = dir.join("npm");
        std::fs::create_dir_all(&npm).unwrap();
        let shim = npm.join("codex.cmd");
        let native = npm.join("codex.exe");
        let later = dir.join("codex.exe");
        std::fs::write(&shim, "").unwrap();
        std::fs::write(&later, "").unwrap();
        let resolve = |name| windows_cli_program(name, [npm.clone(), dir.clone()].into_iter());
        assert_eq!(resolve("codex"), shim);
        assert_eq!(resolve("codex.cmd"), shim);
        assert_eq!(resolve("custom-cli"), Path::new("custom-cli"));
        assert_eq!(resolve(later.to_str().unwrap()), later);
        std::fs::write(&native, "").unwrap();
        assert_eq!(resolve("codex"), native);
        assert_eq!(resolve("codex.cmd"), shim);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn codex_failure_reads_structured_stdout_errors() {
        for event in [
            json!({"type":"error","message":"unsupported model"}),
            json!({"type":"turn.failed","error":{"message":"unsupported model"}}),
        ] {
            assert_eq!(codex_event_error(&event), Some("unsupported model"));
        }
        assert_eq!(codex_event_error(&json!({"type":"turn.completed"})), None);
    }

    #[test]
    fn codex_cli_omits_model_unless_configured() {
        let dir = std::env::temp_dir().join(format!("bp-cli-model-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        for (auth, model, expected) in [
            ("codex-cli", "", ""),
            ("codex-cli", "my-model", "my-model"),
            ("api-key", "", "gpt-4.1-mini"),
        ] {
            let saved = json!({"providers":{"codex":{"authMode":auth,"model":model}}});
            std::fs::write(dir.join("service-settings.json"), saved.to_string()).unwrap();
            let mut rt = crate::storage::load_service_settings_runtime(&dir, None);
            let selected = &rt.ai_providers["codex"].default_model;
            assert_eq!(selected, expected);
            let args = build_codex_exec_args(
                selected, "read-only", false, None, &[], None, &[], &mut HashMap::new(),
            );
            assert_eq!(args.iter().any(|arg| arg == "-m"), !expected.is_empty());
            for provider in ["codex", "openai"] {
                rt.override_auth(provider, "codex-cli");
                assert_eq!(rt.ai_providers[provider].default_model, model);
                rt.override_auth(provider, "api-key");
                assert_eq!(
                    rt.ai_providers[provider].default_model,
                    if model.is_empty() { "gpt-4.1-mini" } else { model }
                );
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
