//! Pure-Rust stdio MCP Server (`bp mcp`) exposing BP Studio's authoring, diagnostics,
//! layout, inspection, headless execution/mocking, declarative testing, and plugin verification
//! directly to external AI Agents (Antigravity, Claude Code, Codex, Cursor, etc.).

use crate::build_catalog_payload;
use crate::runner::{
    diagnose_blueprint_input, execute_blueprint_headless, inspect_blueprint_input,
    layout_blueprint_file, load_cli_registry, resolve_abs_path, run_blueprint_test_suite,
    BlueprintSourceInput, BlueprintTestSpec, ExecuteBlueprintParams, PausePolicy,
};
use bp_core::ext_plugin::{verify_plugin_dir, verify_plugin_dir_live};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const SERVER_INSTRUCTIONS: &str = "\
BP Studio 原生蓝图（*.bp）TypeScript-first 编写与验证闭环：\
1. 先调用 bp_catalog（默认返回精简 bp.d.ts 类型声明；按需传 nodes/format=\"json\" 查完整节点字段 Schema）；\
2. 用标准 TypeScript 编写 .bp：`import { agent, fs, flow, pause, exec, archive, table } from \"bp\"`、`export default function main(...)`、`function sub(...)`（含副作用自动编译为可折叠子蓝图，纯函数自动保留为纯计算辅助）、`import child from \"./child.bp\"` 跨文件组合；\
   - 调用 Codex / Antigravity (agy) / Claude 请直接用 `agent<T>(\"步骤名\", { backend, cwd, access, prompt })`，不要用 `exec` 套壳调用 Agent CLI；\
   - 纯数据转换、过滤、聚合、路径拼接直接写标准 TS 表达式与语句，编译器自动折叠为零 I/O 沙箱节点，无需写 Python 脚本；\
3. 调用 bp_diagnose (strict=true) 做编译、类型推导与白盒体检直至 0 报错 0 告警；\
4. 调用 bp_layout (write=true) 原子更新 // @bp-meta 坐标；\
5. 调用 bp_run（支持 fn 单测任意子蓝图、pins 钉死昂贵 AI/GPU 节点、onlyNode/fromNode 局部重跑、pausePolicy=approve|reject 测试人工核查分支、trace 输出节点轨迹）或 bp_test 执行多用例回归断言。";

pub fn mcp_tool_definitions() -> Value {
    let t_catalog = json!({
        "name": "bp_catalog",
        "description": "查询 BP Studio 内置与已加载外部插件的节点目录。默认返回精简 TypeScript 类型声明 bp.d.ts（~4KB，最适合编写 .bp v2）；传 format=\"json\" 或指定 group/nodes 时返回详细引脚与配置 Schema JSON。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "format": {
                    "type": "string",
                    "enum": ["dts", "json"],
                    "description": "输出格式：\"dts\" 返回精简 bp.d.ts（未传 group/nodes 时默认），\"json\" 返回完整节点 Schema"
                },
                "group": { "type": "string", "description": "按分组名关键字过滤（可选，自动切换为 json 输出）" },
                "nodes": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "精准查询的节点 typeId 列表，例如 [\"ai.agent\", \"flow.pause\"]（可选，自动切换为 json 输出）"
                },
                "pluginDirs": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "额外扫描的外部插件目录（可选）"
                },
                "includeDefaultPlugins": {
                    "type": "boolean",
                    "description": "是否自动合并桌面端已信任插件目录，默认 true"
                }
            }
        }
    });
    let t_diagnose = json!({
        "name": "bp_diagnose",
        "description": "对 .bp 蓝图文件或内联源码执行静态编译、泛型类型推导、必填参数与反黑盒粒度体检。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "file": { "type": "string", "description": ".bp 文件路径（与 source 二选一）" },
                "source": { "type": "string", "description": "内联 .bp 源码（与 file 二选一）" },
                "strict": { "type": "boolean", "description": "是否将告警也视为失败，建议 true" },
                "pluginDirs": { "type": "array", "items": { "type": "string" } },
                "includeDefaultPlugins": { "type": "boolean" }
            }
        }
    });
    let t_inspect = json!({
        "name": "bp_inspect",
        "description": "编译并检视 .bp 蓝图结构：入口节点、入出参契约、风险分布（sideEffect/cost/gate/pure/unknown）、包含嵌套调用的 auditTiers 与 auditSources、文件操作目标 fileTarget、节点列表、子蓝图与诊断结果。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "file": { "type": "string", "description": ".bp 文件路径（与 source 二选一）" },
                "source": { "type": "string", "description": "内联 .bp 源码（与 file 二选一）" },
                "includeScript": { "type": "boolean", "description": "是否返回规范化反编译脚本与 lineMap" },
                "pluginDirs": { "type": "array", "items": { "type": "string" } },
                "includeDefaultPlugins": { "type": "boolean" }
            }
        }
    });
    let t_layout = json!({
        "name": "bp_layout",
        "description": "为主蓝图及所有子蓝图计算防重叠自动排版坐标，可选原子写回文件末尾 // @bp-meta（无损保留手写代码与注释）。",
        "inputSchema": {
            "type": "object",
            "required": ["file"],
            "properties": {
                "file": { "type": "string", "description": ".bp 文件路径" },
                "write": { "type": "boolean", "description": "是否原子写回文件，默认 true" },
                "pluginDirs": { "type": "array", "items": { "type": "string" } },
                "includeDefaultPlugins": { "type": "boolean" }
            }
        }
    });
    let t_run = json!({
        "name": "bp_run",
        "description": "无界面执行 .bp 蓝图并返回输出与完整节点级执行轨迹（trace）。支持 pins 钉死 Mock 节点、onlyNode/fromNode 局部重跑、pausePolicy=approve|reject 测试人工核查分支。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "file": { "type": "string", "description": ".bp 文件路径（与 source 二选一）" },
                "source": { "type": "string", "description": "内联 .bp 源码（与 file 二选一）" },
                "entry": { "type": "string", "description": "指定入口/触发器节点 ID（可选）" },
                "fn": { "type": "string", "description": "直接单元测试指定子蓝图（函数名或子图 ID），inputs 自动作为子蓝图入参，workflowOutputs 返回子蓝图输出（可选）" },
                "inputs": { "type": "object", "description": "蓝图顶层（或 fn 指定子蓝图）入参键值对（可选）" },
                "demo": { "type": "boolean", "description": "演示模式（可选）" },
                "onlyNode": { "type": "string", "description": "仅执行单个节点 ID（与 fromNode 互斥）" },
                "fromNode": { "type": "string", "description": "从指定节点开始向后执行（与 onlyNode 互斥）" },
                "subgraphId": { "type": "string", "description": "配合 onlyNode/fromNode 指定的子图 ID" },
                "pins": {
                    "type": "object",
                    "description": "按 nodeId（或 subgraphId:nodeId）锁定节点 Mock 输出，例如 {\"ai_check\": {\"response\": \"ok\", \"json\": {\"pass\": true}}}"
                },
                "pausePolicy": {
                    "type": "string",
                    "enum": ["approve", "reject", "fail"],
                    "description": "遇到 flow.pause / ask_user / 高危确认时的策略，默认 fail"
                },
                "pauseComment": { "type": "string", "description": "核查通过/驳回时附带的备注文本" },
                "pauseAnswer": { "type": "string", "description": "Agent 提问（ask_user）时的自动回答文本" },
                "providerAuth": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "模型鉴权覆盖列表，格式 <providerId>=<authMode>"
                },
                "includeTrace": { "type": "boolean", "description": "是否包含节点级轨迹 trace，默认 true" },
                "pluginDirs": { "type": "array", "items": { "type": "string" } },
                "includeDefaultPlugins": { "type": "boolean" }
            }
        }
    });
    let expect_schema = json!({
        "type": "object",
        "properties": {
            "ok": { "type": "boolean" },
            "outputs": { "type": "object" },
            "outputsContain": { "type": "object" },
            "nodesCompleted": { "type": "array", "items": { "type": "string" } },
            "nodesFailed": { "type": "array", "items": { "type": "string" } },
            "nodesNotExecuted": { "type": "array", "items": { "type": "string" } },
            "pausesAt": { "type": "array", "items": { "type": "string" } },
            "errorContains": { "type": "string" },
            "maxFailures": { "type": "integer" }
        }
    });
    let case_schema = json!({
        "type": "object",
        "required": ["name"],
        "properties": {
            "name": { "type": "string" },
            "entry": { "type": "string" },
            "fn": { "type": "string", "description": "直接单元测试指定子蓝图（函数名或子图 ID）" },
            "inputs": { "type": "object" },
            "demo": { "type": "boolean" },
            "onlyNode": { "type": "string" },
            "fromNode": { "type": "string" },
            "subgraphId": { "type": "string" },
            "pins": { "type": "object" },
            "pausePolicy": { "type": "string", "enum": ["approve", "reject", "fail"] },
            "pauseComment": { "type": "string" },
            "pauseAnswer": { "type": "string" },
            "expect": expect_schema
        }
    });
    let t_test = json!({
        "name": "bp_test",
        "description": "批量运行声明式蓝图测试用例（支持多分支输入、pins Mock、pausePolicy 与 outputs/nodesCompleted/nodesNotExecuted/pausesAt 断言），一键回归验证蓝图。",
        "inputSchema": {
            "type": "object",
            "required": ["cases"],
            "properties": {
                "file": { "type": "string", "description": "被测 .bp 文件路径（与 source 二选一）" },
                "source": { "type": "string", "description": "被测内联 .bp 源码（与 file 二选一）" },
                "pluginDirs": { "type": "array", "items": { "type": "string" } },
                "includeDefaultPlugins": { "type": "boolean" },
                "providerAuth": { "type": "array", "items": { "type": "string" } },
                "cases": {
                    "type": "array",
                    "description": "测试用例列表",
                    "items": case_schema
                }
            }
        }
    });
    let t_verify = json!({
        "name": "bp_verify_plugin",
        "description": "校验外部插件目录的 manifest.json v2 规范并执行 stdio JSON-RPC 2.0 实机握手。",
        "inputSchema": {
            "type": "object",
            "required": ["dirs"],
            "properties": {
                "dirs": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "待校验的插件目录列表"
                },
                "staticOnly": { "type": "boolean", "description": "是否仅做静态校验不启动子进程，默认 false" }
            }
        }
    });
    Value::Array(vec![
        t_catalog, t_diagnose, t_inspect, t_layout, t_run, t_test, t_verify,
    ])
}

fn str_list(args: &Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn merge_plugin_dirs(args: &Value, defaults: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
    let mut dirs = defaults.to_vec();
    for raw in str_list(args, "pluginDirs") {
        dirs.push(resolve_abs_path(&raw)?);
    }
    Ok(dirs)
}

fn resolve_include_default_plugins(args: &Value, default_flag: bool) -> bool {
    args.get("includeDefaultPlugins")
        .and_then(|v| v.as_bool())
        .unwrap_or(default_flag)
}

async fn dispatch_tool(
    name: &str,
    args: &Value,
    default_plugin_dirs: &[PathBuf],
    default_include_desktop_plugins: bool,
) -> Result<(Value, bool), String> {
    match name {
        "bp_catalog" => {
            let group = args.get("group").and_then(|v| v.as_str()).unwrap_or("");
            let nodes = str_list(args, "nodes");
            let format = args.get("format").and_then(|v| v.as_str());
            let want_dts = match format {
                Some("dts") => true,
                Some("json") => false,
                _ => group.trim().is_empty() && nodes.is_empty(),
            };
            let plugin_dirs = merge_plugin_dirs(args, default_plugin_dirs)?;
            let inc_def = resolve_include_default_plugins(args, default_include_desktop_plugins);
            let loaded = load_cli_registry(&plugin_dirs, inc_def, true).await;
            if want_dts {
                let dts = bp_core::dts::generate_bp_dts(&loaded.catalog);
                let plugin_errors = loaded.plugin_errors.clone();
                loaded.shutdown_plugins().await;
                return Ok((
                    json!({
                        "format": "dts",
                        "dts": dts,
                        "pluginErrors": plugin_errors,
                    }),
                    false,
                ));
            }
            let payload =
                build_catalog_payload(&loaded.catalog, group, &nodes, &loaded.plugin_errors);
            loaded.shutdown_plugins().await;
            Ok((payload?, false))
        }
        "bp_diagnose" => {
            let file = args.get("file").and_then(|v| v.as_str());
            let source = args.get("source").and_then(|v| v.as_str());
            let strict = args
                .get("strict")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let plugin_dirs = merge_plugin_dirs(args, default_plugin_dirs)?;
            let inc_def = resolve_include_default_plugins(args, default_include_desktop_plugins);
            let input = BlueprintSourceInput::load(file, source).await?;
            let result = diagnose_blueprint_input(&input, strict, &plugin_dirs, inc_def).await;
            Ok((result, false))
        }
        "bp_inspect" => {
            let file = args.get("file").and_then(|v| v.as_str());
            let source = args.get("source").and_then(|v| v.as_str());
            let include_script = args
                .get("includeScript")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let plugin_dirs = merge_plugin_dirs(args, default_plugin_dirs)?;
            let inc_def = resolve_include_default_plugins(args, default_include_desktop_plugins);
            let input = BlueprintSourceInput::load(file, source).await?;
            let result =
                inspect_blueprint_input(&input, include_script, &plugin_dirs, inc_def).await?;
            Ok((result, false))
        }
        "bp_layout" => {
            let file = args
                .get("file")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "bp_layout 需要必填参数 file".to_string())?;
            let write = args.get("write").and_then(|v| v.as_bool()).unwrap_or(true);
            let plugin_dirs = merge_plugin_dirs(args, default_plugin_dirs)?;
            let inc_def = resolve_include_default_plugins(args, default_include_desktop_plugins);
            let (mut payload, serialized) =
                layout_blueprint_file(file, write, &plugin_dirs, inc_def).await?;
            if !write {
                if let Some(obj) = payload.as_object_mut() {
                    obj.insert("script".into(), Value::String(serialized));
                }
            }
            Ok((payload, false))
        }
        "bp_run" => {
            let file = args.get("file").and_then(|v| v.as_str());
            let source = args.get("source").and_then(|v| v.as_str());
            let input = BlueprintSourceInput::load(file, source).await?;
            let entry = args
                .get("entry")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());
            let entry_fn = args
                .get("fn")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());
            let workflow_inputs: Map<String, Value> = args
                .get("inputs")
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            let demo = args.get("demo").and_then(|v| v.as_bool()).unwrap_or(false);
            let only_node = args
                .get("onlyNode")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());
            let from_node = args
                .get("fromNode")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());
            if only_node.is_some() && from_node.is_some() {
                return Err("onlyNode 与 fromNode 不能同时指定".to_string());
            }
            let subgraph_id = args
                .get("subgraphId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string());
            let pins: HashMap<String, Value> = args
                .get("pins")
                .and_then(|v| v.as_object())
                .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                .unwrap_or_default();
            let pause_policy = match args.get("pausePolicy").and_then(|v| v.as_str()) {
                Some(raw) => PausePolicy::parse(raw)?,
                None => PausePolicy::Fail,
            };
            let pause_comment = args
                .get("pauseComment")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let pause_answer = args
                .get("pauseAnswer")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let provider_auth = str_list(args, "providerAuth");
            let include_trace = args
                .get("includeTrace")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let plugin_dirs = merge_plugin_dirs(args, default_plugin_dirs)?;
            let inc_def = resolve_include_default_plugins(args, default_include_desktop_plugins);

            let report = execute_blueprint_headless(ExecuteBlueprintParams {
                input,
                entry,
                entry_fn,
                workflow_inputs,
                demo,
                only_node,
                from_node,
                subgraph_id,
                pins,
                pause_policy,
                pause_comment,
                pause_answer,
                provider_auth,
                codex_cli: false,
                antigravity_cli: false,
                plugin_dirs,
                include_default_plugins: inc_def,
                include_trace,
            })
            .await?;
            let is_err = !report.ok;
            let val = serde_json::to_value(&report).map_err(|e| e.to_string())?;
            Ok((val, is_err))
        }
        "bp_test" => {
            let spec: BlueprintTestSpec =
                serde_json::from_value(args.clone()).map_err(|e| format!("bp_test 参数无效：{}", e))?;
            let plugin_dirs = default_plugin_dirs.to_vec();
            let inc_def = resolve_include_default_plugins(args, default_include_desktop_plugins);
            let provider_auth = str_list(args, "providerAuth");
            let suite =
                run_blueprint_test_suite(spec, None, &plugin_dirs, inc_def, &provider_auth).await?;
            let is_err = !suite.ok;
            let val = serde_json::to_value(&suite).map_err(|e| e.to_string())?;
            Ok((val, is_err))
        }
        "bp_verify_plugin" => {
            let dirs = str_list(args, "dirs");
            if dirs.is_empty() {
                return Err("bp_verify_plugin 需要非空参数 dirs".to_string());
            }
            let static_only = args
                .get("staticOnly")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let mut results = Vec::new();
            for raw in &dirs {
                let p = resolve_abs_path(raw)?;
                if static_only {
                    results.push(verify_plugin_dir(&p));
                } else {
                    results.push(verify_plugin_dir_live(&p).await);
                }
            }
            let ok = results.iter().all(|r| r.ok);
            Ok((json!({ "ok": ok, "results": results }), !ok))
        }
        other => Err(format!("未知的 BP Studio MCP 工具：{}", other)),
    }
}

pub async fn handle_mcp_request(
    req: &Value,
    default_plugin_dirs: &[PathBuf],
    default_include_desktop_plugins: bool,
) -> Option<Value> {
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let id = req.get("id").cloned();
    // JSON-RPC notifications have no id and must not receive a response.
    if id.is_none() || method.starts_with("notifications/") {
        return None;
    }
    let id = id.unwrap();
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    let resp = match method {
        "initialize" => {
            let client_ver = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or("2024-11-05");
            let negotiated = match client_ver {
                "2024-11-05" | "2025-03-26" | "2025-06-18" => client_ver,
                _ => "2024-11-05",
            };
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": negotiated,
                    "capabilities": {
                        "tools": { "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "bp-studio",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": SERVER_INSTRUCTIONS
                }
            })
        }
        "ping" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {}
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": mcp_tool_definitions()
            }
        }),
        "tools/call" => {
            let tool_name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match dispatch_tool(
                tool_name,
                &arguments,
                default_plugin_dirs,
                default_include_desktop_plugins,
            )
            .await
            {
                Ok((payload, is_error)) => {
                    let text = if payload.get("format").and_then(|v| v.as_str()) == Some("dts") {
                        payload
                            .get("dts")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                            .unwrap_or_else(|| {
                                serde_json::to_string_pretty(&payload)
                                    .unwrap_or_else(|_| "{}".to_string())
                            })
                    } else {
                        serde_json::to_string_pretty(&payload)
                            .unwrap_or_else(|_| "{}".to_string())
                    };
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": text }],
                            "structuredContent": payload,
                            "isError": is_error
                        }
                    })
                }
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{ "type": "text", "text": err }],
                        "isError": true
                    }
                }),
            }
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": -32601,
                "message": format!("Method not found: {}", method)
            }
        }),
    };
    Some(resp)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FramingMode {
    Ndjson,
    ContentLength,
}

const MAX_MCP_BODY_BYTES: usize = 32 * 1024 * 1024;

fn parse_header_line(trimmed: &str) -> Option<(&str, &str)> {
    let (name, val) = trimmed.split_once(':')?;
    let name = name.trim();
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return None;
    }
    Some((name, val.trim()))
}

async fn read_next_message<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
) -> Result<Option<(Value, FramingMode)>, (String, FramingMode)> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .await
            .map_err(|e| (format!("读取 stdin 失败：{}", e), FramingMode::Ndjson))?;
        if n == 0 {
            return Ok(None);
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !trimmed.starts_with('{') && !trimmed.starts_with('[') {
            if let Some((first_name, first_val)) = parse_header_line(trimmed) {
                let mut content_len: Option<usize> = None;
                if first_name.eq_ignore_ascii_case("content-length") {
                    content_len = Some(first_val.parse::<usize>().map_err(|_| {
                        (
                            format!("无效的 Content-Length：{}", trimmed),
                            FramingMode::ContentLength,
                        )
                    })?);
                }
                loop {
                    let mut hdr = String::new();
                    let hn = reader.read_line(&mut hdr).await.map_err(|e| {
                        (format!("读取 MCP header 失败：{}", e), FramingMode::ContentLength)
                    })?;
                    let htrimmed = hdr.trim();
                    if hn == 0 || htrimmed.is_empty() {
                        break;
                    }
                    if let Some((hname, hval)) = parse_header_line(htrimmed) {
                        if hname.eq_ignore_ascii_case("content-length") {
                            content_len = Some(hval.parse::<usize>().map_err(|_| {
                                (
                                    format!("无效的 Content-Length：{}", htrimmed),
                                    FramingMode::ContentLength,
                                )
                            })?);
                        }
                    }
                }
                let len = content_len.ok_or_else(|| {
                    (
                        "MCP header 缺少 Content-Length".to_string(),
                        FramingMode::ContentLength,
                    )
                })?;
                if len > MAX_MCP_BODY_BYTES {
                    return Err((
                        format!("MCP 消息体超过上限 ({MAX_MCP_BODY_BYTES} 字节)"),
                        FramingMode::ContentLength,
                    ));
                }
                let mut buf = vec![0u8; len];
                reader.read_exact(&mut buf).await.map_err(|e| {
                    (format!("读取 MCP 消息体失败：{}", e), FramingMode::ContentLength)
                })?;
                let val: Value = serde_json::from_slice(&buf).map_err(|e| {
                    (format!("解析 MCP JSON 失败：{}", e), FramingMode::ContentLength)
                })?;
                return Ok(Some((val, FramingMode::ContentLength)));
            }
        }
        let val: Value = serde_json::from_str(trimmed)
            .map_err(|e| (format!("解析 MCP JSON 失败：{}", e), FramingMode::Ndjson))?;
        return Ok(Some((val, FramingMode::Ndjson)));
    }
}

async fn write_message<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    msg: &Value,
    mode: FramingMode,
) -> Result<(), String> {
    let body = serde_json::to_string(msg).map_err(|e| e.to_string())?;
    match mode {
        FramingMode::Ndjson => {
            writer
                .write_all(body.as_bytes())
                .await
                .map_err(|e| e.to_string())?;
            writer.write_all(b"\n").await.map_err(|e| e.to_string())?;
        }
        FramingMode::ContentLength => {
            let header = format!("Content-Length: {}\r\n\r\n", body.len());
            writer
                .write_all(header.as_bytes())
                .await
                .map_err(|e| e.to_string())?;
            writer
                .write_all(body.as_bytes())
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    writer.flush().await.map_err(|e| e.to_string())
}

pub async fn run_stdio_mcp_server(
    default_plugin_dirs: Vec<PathBuf>,
    default_include_desktop_plugins: bool,
) -> Result<i32, String> {
    let stdin = tokio::io::stdin();
    let mut reader = BufReader::new(stdin);
    let mut stdout = tokio::io::stdout();

    loop {
        match read_next_message(&mut reader).await {
            Ok(None) => break,
            Ok(Some((req, mode))) => {
                if let Some(resp) =
                    handle_mcp_request(&req, &default_plugin_dirs, default_include_desktop_plugins)
                        .await
                {
                    write_message(&mut stdout, &resp, mode).await?;
                }
            }
            Err((err, mode)) => {
                let err_resp = json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": {
                        "code": -32700,
                        "message": err
                    }
                });
                let _ = write_message(&mut stdout, &err_resp, mode).await;
            }
        }
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn read_next_message_case_insensitive_headers_and_error_framing() {
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let frame = format!(
            "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nCONTENT-LENGTH: {}\r\n\r\n{}",
            body.len(),
            body
        );
        let mut reader = BufReader::new(frame.as_bytes());
        let (val, mode) = read_next_message(&mut reader)
            .await
            .expect("parses multi-header case-insensitive Content-Length")
            .expect("message present");
        assert_eq!(mode, FramingMode::ContentLength);
        assert_eq!(val["method"], "ping");

        // Invalid JSON in a Content-Length frame preserves ContentLength framing on error.
        let bad_body = "{not-json";
        let bad_frame = format!("Content-Length: {}\r\n\r\n{}", bad_body.len(), bad_body);
        let mut bad_reader = BufReader::new(bad_frame.as_bytes());
        let (_, err_mode) = read_next_message(&mut bad_reader)
            .await
            .expect_err("invalid JSON fails");
        assert_eq!(err_mode, FramingMode::ContentLength);

        // Oversized Content-Length is rejected before allocating huge buffer.
        let huge = format!("Content-Length: {}\r\n\r\n", MAX_MCP_BODY_BYTES + 1);
        let mut huge_reader = BufReader::new(huge.as_bytes());
        let (msg, huge_mode) = read_next_message(&mut huge_reader)
            .await
            .expect_err("oversized body rejected");
        assert_eq!(huge_mode, FramingMode::ContentLength);
        assert!(msg.contains("上限"));
    }
}
