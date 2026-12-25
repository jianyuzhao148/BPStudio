mod evolve;
mod mcp_server;
mod runner;
mod serve;

use bp_core::engine::{run_blueprint, CancelToken, NodeRunOptions, RunOptions};
use bp_core::ext_plugin::{verify_plugin_dir, verify_plugin_dir_live};
use bp_core::layout::apply_auto_layout;
use bp_core::live_tasks::{
    build_cli_run_record, now_epoch_ms, summarize_blueprint_preview_with_source, LiveTaskStore,
    LIVE_TASK_HEARTBEAT_MS,
};
use bp_core::script::{compile_blueprint_script, patch_blueprint_meta};
use bp_core::storage::atomic_write_string;
use bp_core::trigger_watch::{
    can_watch_natively, TriggerFireEvent, TriggerStateStore, TriggerWatchHandle,
    TriggerWatchOptions, WatchStatusSnapshot,
};
use bp_core::types::BlueprintDoc;
use runner::{
    apply_provider_auth_overrides, create_pause_handler, diagnose_blueprint_input,
    inspect_blueprint_input, load_cli_registry, load_runtime_settings_default,
    normalize_pinned_outputs, read_bp_script_file, resolve_abs_path, resolve_subgraph_id,
    run_blueprint_test_suite, BlueprintSourceInput, BlueprintTestSpec, LoadedCliRegistry,
    PausePolicy, RunTraceCollector,
};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use uuid::Uuid;

const USAGE: &str = "\
BP Studio 纯 Rust CLI / MCP / Web 调试桥 (bp-core) 用法：
  bp <蓝图.bp> [run 参数...]
  bp run <蓝图.bp> [--entry <入口节点ID> | --fn <子蓝图名或ID>] [--input <k>=<v>] [--inputs <json|@file>]
         [--only-node <节点ID> | --from <节点ID>] [--subgraph <子图ID>]
         [--pin <nodeId>=<json|@file>] [--pins <json|@file>]
         [--pause-policy interactive|approve|reject|fail] [--pause-comment <文本>] [--pause-answer <文本>]
         [--provider-auth <id>=<mode>] [--plugin-dir <目录>] [--no-default-plugins] [--demo] [--trace] [--json]
  bp test <测试规范.json> [--provider-auth <id>=<mode>] [--plugin-dir <目录>] [--no-default-plugins] [--json]
  bp evolve auto [已有蓝图.bp] --goal <一句需求> [--agent-provider ID] [--agent ID] [--assessment auto|exact|visual|interactive] [--host-trials] [--out 新目录] [--json]
    使用完整权限研究员自动设计验收、研发和冻结后换题。--host-trials 允许本机重复执行工作版的文件、插件、命令及模型操作。
  bp evolve 的 submit / step / explore / compete / resume / cycle / remember / rollback 可加 --full-researcher
    允许可信研究员及自改版本使用本机完整执行能力，含命令、文件、网络与已启用插件，可能产生费用。
  bp evolve cycle <种子.bp> --grant <本机授权.json> [--task <ID>] [--agent-provider <ID>] [--research-files <结果授权.json>] [--json]
  bp evolve init <种子.bp> --suite <用例.json> [--goal <目标>] [--budget <版本数>] [--timeout-ms <毫秒>] [--task <ID>] [--json]
  bp evolve submit <种子.bp> <候选.bp> [--role worker|researcher] [--parent <版本>] [--note <说明>] [--task <ID>] [--json]
  bp evolve step <种子.bp> [--researcher <版本>] [--parent <版本>] [--task <ID>] [--json]
  bp evolve explore <种子.bp> [--researcher <版本>] [--parent <版本>] [--rounds 5] [--width 3] [--patience 3] [--max-requests 64] [--agent-provider <ID>] [--task <ID>] [--json]
  bp evolve compete <种子.bp> [--researchers r0,r1] [--holdout <留出集.json>] [--parent w0] [--generations 2] [--mutations 1] [--repeats 2] [--rounds 2] [--width 2] [--max-requests 32] [--agent-provider <ID>] [--task <ID>] [--json]
    首次竞赛需研究员与独立留出集。每代在任研究员可提议自改。胜者默认用于后续 step、explore 与竞赛。Agent 竞赛和续跑需同一服务授权。
  bp evolve pause <种子.bp> <探索ID> [--task <ID>] [--json]
  bp evolve resume <种子.bp> <探索ID> [--agent-provider <ID>] [--task <ID>] [--json]
    explore 允许研究员读取当前工作记忆，自动修改候选源码、系统提示词和记忆。pause 在本轮后生效。
  bp evolve remember <种子.bp> <版本> --node <节点路径> --text <长期经验> --agent-provider <服务ID> [--task <ID>] [--json]
  bp evolve suggest <种子.bp> <版本> --node <节点路径> --observation <观察> --agent-provider <服务ID> [--task <ID>] [--json]
  bp evolve rollback <种子.bp> <版本> --node <节点路径> --to <记忆版本|empty> --agent-provider <服务ID> [--task <ID>] [--json]
    Agent 任务的 init、submit、step 都需 --agent-provider <服务ID>。init 可设 --max-agent-calls <1-128>，默认每次试验 16 次。
  bp evolve tree <种子.bp> [--task <ID>] [--json]
  bp evolve source <种子.bp> <版本> [--task <ID>] [--json]
  bp watch <蓝图.bp> [--state-file <状态文件>] [--max-concurrency <N>] [--provider-auth <id>=<mode>] [--plugin-dir <目录>] [--no-default-plugins] [--demo]
  bp catalog [--dts] [--json] [--group <分组>] [--node <typeId,...>] [--plugin-dir <目录>] [--no-default-plugins]
  bp diagnose <蓝图.bp> [--json] [--strict] [--plugin-dir <目录>] [--no-default-plugins]
  bp inspect <蓝图.bp> [--json] [--with-script] [--plugin-dir <目录>] [--no-default-plugins]
  bp layout <蓝图.bp> [--write|-w] [--json] [--plugin-dir <目录>] [--no-default-plugins]
  bp verify-plugin <插件目录...> [--json] [--static]
  bp mcp [--plugin-dir <目录>] [--no-default-plugins]
  bp serve [--port <端口>] [--dist <前端目录>] [--user-data <数据目录> | --ephemeral] [--open <蓝图.bp>] [--plugin-dir <目录>] [--no-default-plugins]";

struct ParsedArgs {
    flags: HashSet<String>,
    values: HashMap<String, Vec<String>>,
    positional: Vec<String>,
}

fn parse_flag_args(args: &[String], value_flags: &[&str]) -> Result<ParsedArgs, String> {
    let vf: HashSet<&str> = value_flags.iter().copied().collect();
    let mut flags = HashSet::new();
    let mut values: HashMap<String, Vec<String>> = HashMap::new();
    let mut positional = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            positional.extend_from_slice(&args[i + 1..]);
            break;
        }
        if arg.starts_with("--") {
            if let Some((k, v)) = arg.split_once('=') {
                values.entry(k.to_string()).or_default().push(v.to_string());
            } else if vf.contains(arg.as_str()) {
                i += 1;
                if i >= args.len() {
                    return Err(format!("参数缺少值：{}", arg));
                }
                values
                    .entry(arg.clone())
                    .or_default()
                    .push(args[i].clone());
            } else {
                flags.insert(arg.clone());
            }
        } else if arg.starts_with('-') && arg.len() > 1 {
            if vf.contains(arg.as_str()) {
                i += 1;
                if i >= args.len() {
                    return Err(format!("参数缺少值：{}", arg));
                }
                values
                    .entry(arg.clone())
                    .or_default()
                    .push(args[i].clone());
            } else {
                flags.insert(arg.clone());
            }
        } else {
            positional.push(arg.clone());
        }
        i += 1;
    }
    Ok(ParsedArgs {
        flags,
        values,
        positional,
    })
}

fn collect_plugin_dirs(parsed: &ParsedArgs) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(list) = parsed.values.get("--plugin-dir") {
        for raw in list {
            let t = raw.trim();
            if !t.is_empty() {
                if let Ok(p) = resolve_abs_path(t) {
                    dirs.push(p);
                }
            }
        }
    }
    if let Ok(env_dirs) = std::env::var("BP_STUDIO_PLUGIN_DIRS") {
        for part in std::env::split_paths(&env_dirs) {
            if !part.as_os_str().is_empty() {
                dirs.push(part);
            }
        }
    }
    let mut seen = HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));
    dirs
}

fn include_default_plugins(parsed: &ParsedArgs) -> bool {
    !parsed.flags.contains("--no-default-plugins")
}

fn load_cli_settings(parsed: &ParsedArgs) -> Result<bp_core::storage::ServiceSettingsRuntime, String> {
    let mut settings = load_runtime_settings_default();
    let overrides = parsed
        .values
        .get("--provider-auth")
        .cloned()
        .unwrap_or_default();
    apply_provider_auth_overrides(
        &mut settings,
        &overrides,
        parsed.flags.contains("--codex-cli"),
        parsed.flags.contains("--antigravity-cli"),
    )?;
    Ok(settings)
}

fn parse_pins(parsed: &ParsedArgs) -> Result<HashMap<String, Value>, String> {
    let mut out = HashMap::new();
    if let Some(bulk_list) = parsed.values.get("--pins") {
        for raw in bulk_list {
            let text = if let Some(path_str) = raw.strip_prefix('@') {
                let p = resolve_abs_path(path_str)?;
                std::fs::read_to_string(&p)
                    .map_err(|e| format!("无法读取 --pins 文件 {}：{}", p.display(), e))?
            } else {
                raw.clone()
            };
            let val: Value = serde_json::from_str(&text)
                .map_err(|e| format!("--pins 必须是合法 JSON 对象：{}", e))?;
            let Some(obj) = val.as_object() else {
                return Err("--pins 顶层必须是 JSON 对象（键为 nodeId）".to_string());
            };
            for (k, v) in obj {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    if let Some(kv_list) = parsed.values.get("--pin") {
        for raw in kv_list {
            let Some((k, v_raw)) = raw.split_once('=') else {
                return Err(format!("--pin 格式应为 <nodeId>=<json|@file>：{}", raw));
            };
            let key = k.trim();
            if key.is_empty() {
                return Err(format!("--pin 节点 ID 不能为空：{}", raw));
            }
            let text = if let Some(path_str) = v_raw.strip_prefix('@') {
                let p = resolve_abs_path(path_str)?;
                std::fs::read_to_string(&p)
                    .map_err(|e| format!("无法读取 --pin 文件 {}：{}", p.display(), e))?
            } else {
                v_raw.to_string()
            };
            let val = serde_json::from_str::<Value>(&text)
                .unwrap_or(Value::String(text));
            out.insert(key.to_string(), val);
        }
    }
    Ok(out)
}

fn parse_workflow_inputs(parsed: &ParsedArgs) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    if let Some(bulk_list) = parsed.values.get("--inputs") {
        for raw in bulk_list {
            let text = if let Some(path_str) = raw.strip_prefix('@') {
                let p = resolve_abs_path(path_str)?;
                std::fs::read_to_string(&p)
                    .map_err(|e| format!("无法读取 --inputs 文件 {}：{}", p.display(), e))?
            } else {
                raw.clone()
            };
            let val: Value = serde_json::from_str(&text)
                .map_err(|e| format!("--inputs 必须是合法 JSON 对象：{}", e))?;
            let Some(obj) = val.as_object() else {
                return Err("--inputs 顶层必须是 JSON 对象".to_string());
            };
            for (k, v) in obj {
                out.insert(k.clone(), v.clone());
            }
        }
    }
    if let Some(kv_list) = parsed.values.get("--input") {
        for raw in kv_list {
            let Some((k, v_raw)) = raw.split_once('=') else {
                return Err(format!("--input 格式应为 <key>=<value>：{}", raw));
            };
            let key = k.trim();
            if key.is_empty() {
                return Err(format!("--input 键名不能为空：{}", raw));
            }
            let val = serde_json::from_str::<Value>(v_raw)
                .unwrap_or_else(|_| Value::String(v_raw.to_string()));
            out.insert(key.to_string(), val);
        }
    }
    Ok(out)
}

pub fn build_catalog_payload(
    base: &Value,
    group: &str,
    node_ids: &[String],
    plugin_errors: &[String],
) -> Result<Value, String> {
    let mut group_by_node: HashMap<String, String> = HashMap::new();
    let categories_raw = base
        .get("categories")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    for entry in &categories_raw {
        if let Some(pair) = entry.as_array() {
            if let (Some(gname), Some(ids)) = (
                pair.first().and_then(|v| v.as_str()),
                pair.get(1).and_then(|v| v.as_array()),
            ) {
                for id in ids.iter().filter_map(|v| v.as_str()) {
                    group_by_node.insert(id.to_string(), gname.to_string());
                }
            }
        }
    }

    let wanted_nodes: HashSet<String> = node_ids
        .iter()
        .flat_map(|s| s.split(','))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let group_filter = group.trim().to_lowercase();

    let reg_obj = base
        .get("registry")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    let mut nodes = Map::new();
    for (id, manifest) in &reg_obj {
        let Some(m) = manifest.as_object() else {
            continue;
        };
        let node_group = group_by_node.get(id).cloned().unwrap_or_default();
        if !wanted_nodes.is_empty() && !wanted_nodes.contains(id) {
            continue;
        }
        if !group_filter.is_empty() && !node_group.to_lowercase().contains(&group_filter) {
            continue;
        }
        let mut item = Map::new();
        item.insert("id".into(), m.get("id").cloned().unwrap_or_else(|| json!(id)));
        item.insert("label".into(), m.get("label").cloned().unwrap_or_else(|| json!(id)));
        item.insert("group".into(), json!(node_group));
        item.insert("mode".into(), m.get("mode").cloned().unwrap_or_else(|| json!("action")));
        item.insert("version".into(), m.get("version").cloned().unwrap_or_else(|| json!(1)));
        for flag in ["entry", "hidden", "dynamicInputs", "editableWhenLocked"] {
            if m.get(flag).and_then(|v| v.as_bool()) == Some(true) {
                item.insert(flag.into(), Value::Bool(true));
            }
        }
        for copy_key in [
            "variableAccess",
            "subgraphRole",
            "trigger",
            "audit",
            "executionRequirements",
            "pluginId",
            "pluginSource",
        ] {
            if let Some(v) = m.get(copy_key).filter(|v| !v.is_null()) {
                item.insert(copy_key.into(), v.clone());
            }
        }
        if let Some(script) = m.get("script").and_then(|v| v.as_object()) {
            if let Some(alias) = script.get("alias").and_then(|v| v.as_str()) {
                item.insert("scriptAlias".into(), json!(format!("bp.{}", alias)));
            }
            if let Some(aliases) = script.get("aliases").and_then(|v| v.as_array()) {
                let prefixed: Vec<Value> = aliases
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(|a| json!(format!("bp.{}", a)))
                    .collect();
                if !prefixed.is_empty() {
                    item.insert("scriptAliases".into(), Value::Array(prefixed));
                }
            }
            if let Some(def_out) = script.get("defaultOutput").and_then(|v| v.as_str()) {
                item.insert("scriptDefaultOutput".into(), json!(def_out));
            }
            if let Some(pa) = script.get("paramAliases").and_then(|v| v.as_object()) {
                if !pa.is_empty() {
                    item.insert("scriptParamAliases".into(), Value::Object(pa.clone()));
                }
            }
            if let Some(ap) = script.get("aliasPresets").and_then(|v| v.as_object()) {
                if !ap.is_empty() {
                    item.insert("scriptAliasPresets".into(), Value::Object(ap.clone()));
                }
            }
        }
        item.insert("inputs".into(), m.get("inputs").cloned().unwrap_or_else(|| json!([])));
        item.insert("outputs".into(), m.get("outputs").cloned().unwrap_or_else(|| json!([])));
        item.insert("defaults".into(), m.get("defaults").cloned().unwrap_or_else(|| json!({})));
        item.insert("fields".into(), m.get("fields").cloned().unwrap_or_else(|| json!([])));
        nodes.insert(id.clone(), Value::Object(item));
    }

    if !wanted_nodes.is_empty() {
        let mut missing: Vec<String> = wanted_nodes
            .iter()
            .filter(|id| !nodes.contains_key(*id))
            .cloned()
            .collect();
        missing.sort();
        if !missing.is_empty() {
            return Err(format!("未找到节点定义：{}", missing.join(", ")));
        }
    }

    let mut wire_types = Map::new();
    if let Some(wt) = base.get("wireTypes").and_then(|v| v.as_object()) {
        for (id, arr) in wt {
            if let Some(a) = arr.as_array() {
                wire_types.insert(
                    id.clone(),
                    json!({
                        "slug": a.first().and_then(|v| v.as_str()).unwrap_or(""),
                        "label": a.get(1).and_then(|v| v.as_str()).unwrap_or(""),
                    }),
                );
            }
        }
    }

    let mut categories = Vec::new();
    for entry in &categories_raw {
        if let Some(pair) = entry.as_array() {
            if let (Some(gname), Some(ids)) = (
                pair.first().and_then(|v| v.as_str()),
                pair.get(1).and_then(|v| v.as_array()),
            ) {
                let kept: Vec<Value> = ids
                    .iter()
                    .filter(|v| v.as_str().map(|s| nodes.contains_key(s)).unwrap_or(false))
                    .cloned()
                    .collect();
                if !kept.is_empty() {
                    categories.push(json!([gname, kept]));
                }
            }
        }
    }

    Ok(json!({
        "sdkVersion": base.get("sdkVersion").cloned().unwrap_or_else(|| json!("0.2.0")),
        "wireTypes": wire_types,
        "variableTypes": base.get("variableTypes").cloned().unwrap_or_else(|| json!({})),
        "categories": categories,
        "nodes": nodes,
        "plugins": base.get("plugins").cloned().unwrap_or_else(|| json!([])),
        "pluginErrors": plugin_errors,
    }))
}

fn format_pins(pins: Option<&Vec<Value>>) -> String {
    let Some(list) = pins else {
        return "(无)".to_string();
    };
    if list.is_empty() {
        return "(无)".to_string();
    }
    list.iter()
        .map(|p| {
            let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let ty = p.get("type").and_then(|v| v.as_str()).unwrap_or("Any");
            let mul = if p.get("multiple").and_then(|v| v.as_bool()) == Some(true) {
                "*"
            } else {
                ""
            };
            format!("{}:{}{}", id, ty, mul)
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn format_catalog_text(payload: &Value) -> String {
    let mut lines = Vec::new();
    let sdk_ver = payload
        .get("sdkVersion")
        .and_then(|v| v.as_str())
        .unwrap_or("0.2.0");
    let nodes_map = payload
        .get("nodes")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    let wire_keys: Vec<&str> = payload
        .get("wireTypes")
        .and_then(|v| v.as_object())
        .map(|m| m.keys().map(|s| s.as_str()).collect())
        .unwrap_or_default();
    lines.push(format!(
        "BP Studio 节点目录 (SDK v{} · 共 {} 个节点)",
        sdk_ver,
        nodes_map.len()
    ));
    lines.push(format!("可用类型：{}", wire_keys.join(", ")));

    let mut emitted = HashSet::new();
    let emit_node = |lines: &mut Vec<String>, node: &Map<String, Value>| {
        let id = node.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let label = node.get("label").and_then(|v| v.as_str()).unwrap_or(id);
        let mut tags = vec![node
            .get("mode")
            .and_then(|v| v.as_str())
            .unwrap_or("action")
            .to_string()];
        if let Some(tier) = node
            .get("audit")
            .and_then(|v| v.get("tier"))
            .and_then(|v| v.as_str())
        {
            tags.push(tier.to_string());
        }
        if let Some(needs) = node.get("executionRequirements").and_then(Value::as_array) {
            for need in needs {
                if let Some(name) = need["capability"].as_str() {
                    let suffix = if need["skipInDemo"] == true { "（演示免除）" } else { "" };
                    tags.push(format!("需要 {name}{suffix}"));
                }
            }
        }
        if node.get("entry").and_then(|v| v.as_bool()) == Some(true) {
            tags.push("entry".to_string());
        }
        if node.get("dynamicInputs").and_then(|v| v.as_bool()) == Some(true) {
            tags.push("dynamicInputs".to_string());
        }
        if node.get("hidden").and_then(|v| v.as_bool()) == Some(true) {
            tags.push("internal".to_string());
        }
        let mut aliases = Vec::new();
        if let Some(a) = node.get("scriptAlias").and_then(|v| v.as_str()) {
            aliases.push(a.to_string());
        }
        if let Some(arr) = node.get("scriptAliases").and_then(|v| v.as_array()) {
            for a in arr.iter().filter_map(|v| v.as_str()) {
                aliases.push(a.to_string());
            }
        }
        let alias_note = if aliases.is_empty() {
            String::new()
        } else {
            format!(" · {}", aliases.join(" / "))
        };
        lines.push(format!(
            "  {} ({}{}) [{}]",
            id,
            label,
            alias_note,
            tags.join(", ")
        ));
        lines.push(format!(
            "    in : {}",
            format_pins(node.get("inputs").and_then(|v| v.as_array()))
        ));
        let def_out = node
            .get("scriptDefaultOutput")
            .and_then(|v| v.as_str())
            .map(|d| format!(" (default: {})", d))
            .unwrap_or_default();
        lines.push(format!(
            "    out: {}{}",
            format_pins(node.get("outputs").and_then(|v| v.as_array())),
            def_out
        ));
        if let Some(pa) = node.get("scriptParamAliases").and_then(|v| v.as_object()) {
            let pairs: Vec<String> = pa
                .iter()
                .filter_map(|(k, v)| v.as_str().map(|s| format!("{}->{}", k, s)))
                .collect();
            if !pairs.is_empty() {
                lines.push(format!("    paramAliases: {}", pairs.join(", ")));
            }
        }
    };

    if let Some(cats) = payload.get("categories").and_then(|v| v.as_array()) {
        for cat in cats {
            if let Some(pair) = cat.as_array() {
                let gname = pair.first().and_then(|v| v.as_str()).unwrap_or("其他");
                let Some(ids) = pair.get(1).and_then(|v| v.as_array()) else {
                    continue;
                };
                lines.push(String::new());
                lines.push(format!("[{}]", gname));
                for id in ids.iter().filter_map(|v| v.as_str()) {
                    if let Some(node) = nodes_map.get(id).and_then(|v| v.as_object()) {
                        emitted.insert(id.to_string());
                        emit_node(&mut lines, node);
                    }
                }
            }
        }
    }
    let leftovers: Vec<&Map<String, Value>> = nodes_map
        .iter()
        .filter(|(k, _)| !emitted.contains(*k))
        .filter_map(|(_, v)| v.as_object())
        .collect();
    if !leftovers.is_empty() {
        lines.push(String::new());
        lines.push("[其他]".to_string());
        for node in leftovers {
            emit_node(&mut lines, node);
        }
    }
    format!("{}\n", lines.join("\n"))
}

async fn cmd_verify_plugin(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &[])?;
    let as_json = parsed.flags.contains("--json");
    if parsed.positional.is_empty() {
        return Err("用法：bp verify-plugin <插件目录...> [--json]".to_string());
    }
    let mut results = Vec::new();
    for raw in &parsed.positional {
        let dir = resolve_abs_path(raw)?;
        if parsed.flags.contains("--static") {
            results.push(verify_plugin_dir(&dir));
        } else {
            results.push(verify_plugin_dir_live(&dir).await);
        }
    }
    let ok = results.iter().all(|r| r.ok);
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({ "ok": ok, "results": results }))
                .unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        for res in &results {
            let title = match &res.manifest {
                Some(m) => format!("{} ({} v{})", m.name, m.id, m.version),
                None => res.plugin_dir.clone(),
            };
            let nodes = res
                .node_count
                .map(|n| format!(" · 握手成功，{} 个节点", n))
                .unwrap_or_default();
            println!("{} {}{}", if res.ok { "[PASS]" } else { "[FAIL]" }, title, nodes);
            for w in &res.warnings {
                println!("  [WARN] {}", w);
            }
            for e in &res.errors {
                println!("  [ERR]  {}", e);
            }
        }
    }
    Ok(if ok { 0 } else { 1 })
}

async fn cmd_catalog(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &["--group", "--node", "--plugin-dir"])?;
    let as_dts = parsed.flags.contains("--dts");
    let as_json = parsed.flags.contains("--json");
    let group = parsed
        .values
        .get("--group")
        .and_then(|v| v.first())
        .map(|s| s.as_str())
        .unwrap_or("");
    let node_ids = parsed.values.get("--node").cloned().unwrap_or_default();
    let plugin_dirs = collect_plugin_dirs(&parsed);
    let loaded = load_cli_registry(
        &plugin_dirs,
        include_default_plugins(&parsed),
        as_json || as_dts,
    )
    .await;
    if as_dts {
        let dts = bp_core::dts::generate_bp_dts(&loaded.catalog);
        loaded.shutdown_plugins().await;
        if as_json {
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({ "format": "dts", "dts": dts }))
                    .unwrap_or_else(|_| "{}".to_string())
            );
        } else {
            print!("{}", dts);
        }
        return Ok(0);
    }
    let payload = build_catalog_payload(&loaded.catalog, group, &node_ids, &loaded.plugin_errors);
    loaded.shutdown_plugins().await;
    let payload = payload?;
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        print!("{}", format_catalog_text(&payload));
    }
    Ok(0)
}

async fn cmd_diagnose(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &["--plugin-dir"])?;
    let Some(file) = parsed.positional.first() else {
        return Err(
            "用法：bp diagnose <蓝图.bp> [--json] [--strict] [--plugin-dir <目录>] [--no-default-plugins]"
                .to_string(),
        );
    };
    let as_json = parsed.flags.contains("--json");
    let strict = parsed.flags.contains("--strict");
    let (resolved, cleaned) = read_bp_script_file(file).await?;
    let plugin_dirs = collect_plugin_dirs(&parsed);
    let input = BlueprintSourceInput {
        file: Some(resolved.clone()),
        source: cleaned,
    };
    let result = diagnose_blueprint_input(
        &input,
        strict,
        &plugin_dirs,
        include_default_plugins(&parsed),
    )
    .await;

    let ok = result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&result).unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        let status = if ok { "[PASS]" } else { "[FAIL]" };
        let errors = result
            .pointer("/summary/errors")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let warnings = result
            .pointer("/summary/warnings")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        println!(
            "{} {} (errors: {}, warnings: {}{})",
            status,
            resolved.display(),
            errors,
            warnings,
            if strict { ", strict" } else { "" }
        );
        if let Some(issues) = result.get("issues").and_then(|v| v.as_array()) {
            for issue in issues {
                let sev = issue
                    .get("severity")
                    .and_then(|v| v.as_str())
                    .unwrap_or("error");
                let tag = if sev == "error" { "ERR " } else { "WARN" };
                let mut loc_parts = Vec::new();
                if let Some(sg) = issue.get("subgraphId").and_then(|v| v.as_str()) {
                    if !sg.is_empty() {
                        loc_parts.push(format!("subgraph={}", sg));
                    }
                }
                if let Some(nid) = issue.get("nodeId").and_then(|v| v.as_str()) {
                    if !nid.is_empty() {
                        loc_parts.push(format!("node={}", nid));
                    }
                }
                let loc = if loc_parts.is_empty() {
                    String::new()
                } else {
                    format!("({}) ", loc_parts.join(" "))
                };
                let msg = issue.get("message").and_then(|v| v.as_str()).unwrap_or("");
                println!("  [{}] {}{}", tag, loc, msg);
            }
        }
    }
    Ok(if ok { 0 } else { 1 })
}

async fn cmd_inspect(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &["--plugin-dir"])?;
    let Some(file) = parsed.positional.first() else {
        return Err(
            "用法：bp inspect <蓝图.bp> [--json] [--with-script] [--plugin-dir <目录>] [--no-default-plugins]"
                .to_string(),
        );
    };
    let as_json = parsed.flags.contains("--json");
    let with_script = parsed.flags.contains("--with-script");
    let (resolved, cleaned) = read_bp_script_file(file).await?;
    let plugin_dirs = collect_plugin_dirs(&parsed);
    let input = BlueprintSourceInput {
        file: Some(resolved.clone()),
        source: cleaned,
    };
    let summary = inspect_blueprint_input(
        &input,
        with_script,
        &plugin_dirs,
        include_default_plugins(&parsed),
    )
    .await?;
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&summary).unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        let name = summary
            .get("name")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("未命名蓝图");
        let n_cnt = summary
            .get("nodeCount")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let e_cnt = summary
            .get("edgeCount")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let se = summary
            .pointer("/auditSummary/sideEffect")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let cost = summary
            .pointer("/auditSummary/cost")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let gate = summary
            .pointer("/auditSummary/gate")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let pure = summary
            .pointer("/auditSummary/pure")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        println!(
            "{} ({}) · {} 节点 / {} 连线 · 风险分布 [副作用:{} 成本:{} 门禁:{} 纯逻辑:{} 未知:{}]",
            name,
            resolved.display(),
            n_cnt,
            e_cnt,
            se,
            cost,
            gate,
            pure,
            summary["auditSummary"]["unknown"]
        );
        if let Some(nodes) = summary.get("nodes").and_then(|v| v.as_array()) {
            for n in nodes {
                let id = n.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let ty = n.get("typeId").and_then(|v| v.as_str()).unwrap_or("");
                let nm = n.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let tier = n["auditTiers"].as_array().map(|tiers| {
                    tiers.iter().filter_map(|v| v.as_str()).collect::<Vec<_>>().join(", ")
                }).unwrap_or_else(|| "unknown".into());
                let bp_mark = if n.get("breakpoint").and_then(|v| v.as_bool()) == Some(true) {
                    " [BP]"
                } else {
                    ""
                };
                println!("  - {} ({}) [{}]{} {}", id, ty, tier, bp_mark, nm);
                if let Some(sources) = n["auditSources"].as_array() {
                    for source in sources {
                        if let Some(target) = source.pointer("/fileTarget/description").and_then(Value::as_str) {
                            let scope = source["subgraphId"].as_str().unwrap_or("主图");
                            let node = source["nodeId"].as_str().unwrap_or(id);
                            println!("    {scope} / {node} · {target}");
                        }
                    }
                }
            }
        }
        if summary
            .pointer("/whiteboxSummary/hasOpaqueEscapeHatch")
            .and_then(|v| v.as_bool())
            == Some(true)
        {
            if let Some(items) = summary
                .pointer("/whiteboxSummary/opaqueExecNodes")
                .and_then(|v| v.as_array())
            {
                println!("白盒提醒：发现 {} 处黑盒逃生舱：", items.len());
                for item in items {
                    let nid = item.get("nodeId").and_then(|v| v.as_str()).unwrap_or("");
                    let code = item.get("code").and_then(|v| v.as_str()).unwrap_or("");
                    let msg = item.get("message").and_then(|v| v.as_str()).unwrap_or("");
                    println!("  ! [{}] {} · {}", code, nid, msg);
                }
            }
        }
        if let Some(sgs) = summary.get("subgraphs").and_then(|v| v.as_array()) {
            if !sgs.is_empty() {
                println!("子蓝图 ({}):", sgs.len());
                for sg in sgs {
                    println!(
                        "  - {} ({}) · {} 节点",
                        sg.get("id").and_then(|v| v.as_str()).unwrap_or(""),
                        sg.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                        sg.get("nodeCount").and_then(|v| v.as_u64()).unwrap_or(0)
                    );
                }
            }
        }
    }
    Ok(0)
}

async fn cmd_layout(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &["--plugin-dir"])?;
    let Some(file) = parsed.positional.first() else {
        return Err(
            "用法：bp layout <蓝图.bp> [--write|-w] [--json] [--plugin-dir <目录>] [--no-default-plugins]"
                .to_string(),
        );
    };
    let write_back = parsed.flags.contains("--write") || parsed.flags.contains("-w");
    let as_json = parsed.flags.contains("--json");
    let (resolved, cleaned) = read_bp_script_file(file).await?;
    let plugin_dirs = collect_plugin_dirs(&parsed);
    let loaded = load_cli_registry(
        &plugin_dirs,
        include_default_plugins(&parsed),
        !write_back || as_json,
    )
    .await;

    let compile_res = compile_blueprint_script(&cleaned, &loaded.registry.specs, true);
    if compile_res.is_err() {
        loaded.shutdown_plugins().await;
    }
    let mut doc: BlueprintDoc = compile_res?;
    apply_auto_layout(&mut doc.nodes, &doc.edges, &loaded.registry.specs);
    let mut sg_stats = Vec::new();
    for sg in &mut doc.subgraphs {
        apply_auto_layout(&mut sg.nodes, &sg.edges, &loaded.registry.specs);
        sg_stats.push(json!({ "id": sg.id, "nodes": sg.nodes.len() }));
    }
    loaded.shutdown_plugins().await;
    let stats = json!({
        "mainNodes": doc.nodes.len(),
        "subgraphs": sg_stats,
    });
    let serialized = patch_blueprint_meta(&cleaned, &doc);

    if write_back {
        atomic_write_string(&resolved, &serialized, ".bp-layout-").await?;
        if as_json {
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "ok": true,
                    "file": resolved.to_string_lossy(),
                    "written": true,
                    "stats": stats,
                }))
                .unwrap_or_else(|_| "{}".to_string())
            );
        } else {
            let sg_note = if doc.subgraphs.is_empty() {
                String::new()
            } else {
                format!("，含 {} 个子蓝图", doc.subgraphs.len())
            };
            println!(
                "[OK] 已自动排版并原子写回：{}（主图 {} 个节点{}）",
                resolved.display(),
                doc.nodes.len(),
                sg_note
            );
        }
    } else if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "ok": true,
                "file": resolved.to_string_lossy(),
                "written": false,
                "stats": stats,
                "doc": doc,
            }))
            .unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        print!("{}", serialized);
    }
    Ok(0)
}

async fn cmd_run(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(
        args,
        &[
            "--entry",
            "--fn",
            "--plugin-dir",
            "--provider-auth",
            "--input",
            "--inputs",
            "--only-node",
            "--from",
            "--subgraph",
            "--pin",
            "--pins",
            "--pause-policy",
            "--pause-comment",
            "--pause-answer",
        ],
    )?;
    let Some(file) = parsed.positional.first() else {
        return Err(
            "用法：bp run <蓝图.bp> [--entry <入口节点ID>|--fn <子蓝图名或ID>] [--input <k>=<v>] [--only-node <id>|--from <id>] [--pin <id>=<json>] [--pause-policy interactive|approve|reject|fail] [--trace] [--demo] [--json]"
                .to_string(),
        );
    };
    let as_json = parsed.flags.contains("--json");
    let demo = parsed.flags.contains("--demo");
    let include_trace = parsed.flags.contains("--trace");
    let entry_id = parsed
        .values
        .get("--entry")
        .and_then(|v| v.first())
        .cloned();
    let entry_fn = parsed
        .values
        .get("--fn")
        .and_then(|v| v.first())
        .cloned();
    let only_node = parsed
        .values
        .get("--only-node")
        .and_then(|v| v.first())
        .cloned();
    let from_node = parsed
        .values
        .get("--from")
        .and_then(|v| v.first())
        .cloned();
    if only_node.is_some() && from_node.is_some() {
        return Err("--only-node 与 --from 不能同时指定".to_string());
    }
    if entry_fn.is_some() && (only_node.is_some() || from_node.is_some() || entry_id.is_some()) {
        return Err("--fn 不能与 --entry / --only-node / --from 同时指定".to_string());
    }
    let subgraph_id = parsed
        .values
        .get("--subgraph")
        .and_then(|v| v.first())
        .cloned();
    let pause_policy = match parsed
        .values
        .get("--pause-policy")
        .and_then(|v| v.first())
    {
        Some(raw) => PausePolicy::parse(raw)?,
        None => PausePolicy::Interactive,
    };
    let pause_comment = parsed
        .values
        .get("--pause-comment")
        .and_then(|v| v.first())
        .cloned();
    let pause_answer = parsed
        .values
        .get("--pause-answer")
        .and_then(|v| v.first())
        .cloned();

    let workflow_inputs = parse_workflow_inputs(&parsed)?;
    let raw_pins = parse_pins(&parsed)?;
    let settings = load_cli_settings(&parsed)?;
    let (resolved, cleaned) = read_bp_script_file(file).await?;
    let workspace = resolved.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));

    let plugin_dirs = collect_plugin_dirs(&parsed);
    let loaded = load_cli_registry(&plugin_dirs, include_default_plugins(&parsed), as_json).await;
    let doc = match compile_blueprint_script(&cleaned, &loaded.registry.specs, false) {
        Ok(d) => d,
        Err(e) => {
            loaded.shutdown_plugins().await;
            return Err(e);
        }
    };
    let resolved_entry_fn = match entry_fn.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(target) => match resolve_subgraph_id(&doc, target) {
            Ok(id) => Some(id),
            Err(e) => {
                loaded.shutdown_plugins().await;
                return Err(e);
            }
        },
        None => None,
    };
    let pin_scope = resolved_entry_fn.as_deref().or(subgraph_id.as_deref());
    let pinned_outputs = match normalize_pinned_outputs(&raw_pins, &doc, &loaded.registry, pin_scope) {
        Ok(p) => p,
        Err(e) => {
            loaded.shutdown_plugins().await;
            return Err(e);
        }
    };
    let node_run = if let Some(ref nid) = only_node {
        Some(NodeRunOptions {
            node_id: nid.clone(),
            mode: "single".to_string(),
            subgraph_id: subgraph_id.clone(),
            snapshot: None,
            only_indices: None,
        })
    } else {
        from_node.as_ref().map(|nid| NodeRunOptions {
            node_id: nid.clone(),
            mode: "from".to_string(),
            subgraph_id: subgraph_id.clone(),
            snapshot: None,
            only_indices: None,
        })
    };

    let run_id = Uuid::new_v4().to_string();
    let task_id = format!("run:{}", run_id);
    let live_store = LiveTaskStore::new("cli", None, None);
    let preview = summarize_blueprint_preview_with_source(&doc, &loaded.registry.specs, resolved.parent(), Some(&resolved));
    let doc_name = if doc.name.trim().is_empty() {
        resolved
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("CLI 蓝图")
            .to_string()
    } else {
        doc.name.clone()
    };
    let file_str = resolved.to_string_lossy().to_string();
    let ws_str = workspace.to_string_lossy().to_string();
    let started_at = now_epoch_ms();
    let locked = doc.locked == Some(true);
    let runnable_total = doc
        .nodes
        .iter()
        .filter(|n| {
            !loaded
                .registry
                .specs
                .get(&n.type_id)
                .map(|s| s.entry)
                .unwrap_or(false)
        })
        .count()
        .max(1);

    let initial_rec = build_cli_run_record(
        &run_id,
        &doc_name,
        &file_str,
        &ws_str,
        "CLI 执行中…",
        "running",
        8,
        &preview,
        &[],
        locked,
        started_at,
    );
    live_store.upsert(&task_id, initial_rec).await;

    let cancel = CancelToken::new();
    let cancel_sig = cancel.clone();
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            cancel_sig.cancel();
        }
    });

    // Background heartbeat & remote `.stop` listener so Desktop/Web Dashboard can stop CLI runs
    let live_bg = live_store.clone();
    let cancel_bg = cancel.clone();
    let (finish_tx, mut finish_rx) = tokio::sync::oneshot::channel::<()>();
    let bg_handle = tokio::spawn(async move {
        let mut hb = tokio::time::interval(Duration::from_millis(LIVE_TASK_HEARTBEAT_MS));
        let mut poll = tokio::time::interval(Duration::from_millis(400));
        loop {
            tokio::select! {
                _ = &mut finish_rx => break,
                _ = hb.tick() => { live_bg.heartbeat_owned().await; }
                _ = poll.tick() => {
                    let stops = live_bg.poll_stop_requests().await;
                    if !stops.is_empty() {
                        cancel_bg.cancel();
                        break;
                    }
                }
            }
        }
    });

    let trace_collector = RunTraceCollector::with_primary_subgraph(resolved_entry_fn.clone());
    let trace_ev = trace_collector.clone();
    let completed_nodes = Arc::new(std::sync::Mutex::new(HashSet::<String>::new()));
    let active_nodes = Arc::new(std::sync::Mutex::new(HashSet::<String>::new()));
    let quiet = as_json;
    let live_ev = live_store.clone();
    let task_id_ev = task_id.clone();
    let run_id_ev = run_id.clone();
    let doc_name_ev = doc_name.clone();
    let file_ev = file_str.clone();
    let ws_ev = ws_str.clone();
    let preview_ev = preview.clone();
    let completed_c = completed_nodes.clone();
    let active_c = active_nodes.clone();

    let on_event = Arc::new(move |ev: Value| {
        trace_ev.record_event(&ev);
        let kind = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "log" => {
                if !quiet {
                    let level = ev.get("level").and_then(|v| v.as_str()).unwrap_or("info");
                    let msg = ev.get("message").and_then(|v| v.as_str()).unwrap_or("");
                    if !msg.is_empty() {
                        eprintln!("[{}] {}", level, msg);
                    }
                }
            }
            "node" => {
                let nid = ev.get("nodeId").and_then(|v| v.as_str()).unwrap_or("");
                let phase = ev.pointer("/state/phase").and_then(|v| v.as_str()).unwrap_or("");
                if !quiet && matches!(phase, "completed" | "failed") {
                    let preview_txt = ev
                        .pointer("/state/output")
                        .and_then(|v| v.as_str())
                        .or_else(|| ev.pointer("/state/error").and_then(|v| v.as_str()))
                        .unwrap_or("");
                    let pinned_tag = if ev
                        .pointer("/state/pinnedHit")
                        .and_then(|v| v.as_bool())
                        .or_else(|| ev.pointer("/state/pinned").and_then(|v| v.as_bool()))
                        == Some(true)
                    {
                        " [PIN]"
                    } else {
                        ""
                    };
                    if preview_txt.is_empty() {
                        eprintln!("[node:{}] {}{}", nid, phase, pinned_tag);
                    } else {
                        eprintln!("[node:{}] {}{} · {}", nid, phase, pinned_tag, preview_txt);
                    }
                }
                if ev.get("subgraphId").is_none() && !nid.is_empty() {
                    let mut done = completed_c.lock().unwrap();
                    let mut act = active_c.lock().unwrap();
                    match phase {
                        "completed" => {
                            done.insert(nid.to_string());
                            act.remove(nid);
                        }
                        "running" | "paused" => {
                            act.insert(nid.to_string());
                        }
                        "failed" => {
                            act.remove(nid);
                        }
                        _ => {}
                    }
                    let act_vec: Vec<String> = act.iter().cloned().collect();
                    let prog = ((((done.len() as f64)
                        + if act_vec.is_empty() { 0.0 } else { 0.35 })
                        / (runnable_total as f64))
                        * 100.0)
                        .round()
                        .clamp(8.0, 96.0) as u64;
                    let rec = build_cli_run_record(
                        &run_id_ev,
                        &doc_name_ev,
                        &file_ev,
                        &ws_ev,
                        &format!("执行中 · {}", nid),
                        if phase == "paused" { "paused" } else { "running" },
                        prog,
                        &preview_ev,
                        &act_vec,
                        locked,
                        started_at,
                    );
                    let store = live_ev.clone();
                    let tid = task_id_ev.clone();
                    tokio::spawn(async move {
                        store.upsert(&tid, rec).await;
                    });
                }
            }
            _ => {}
        }
    });

    let LoadedCliRegistry {
        registry,
        ext_processes,
        ..
    } = loaded;

    let started = Instant::now();
    let outcome = run_blueprint(
        &doc,
        Arc::new(registry),
        RunOptions {
            run_id: run_id.clone(),
            workspace: Some(workspace.clone()),
            demo,
            trigger_node_id: entry_id,
            entry_subgraph: resolved_entry_fn,
            node_run,
            pinned_outputs,
            workflow_inputs,
            exec_env_allowlist: settings.allowed_exec_env_vars,
            ai_providers: settings.ai_providers,
            ai_agents: settings.ai_agents,
            ai_skills: settings.ai_skills,
            ai_mcp_servers: settings.ai_mcp_servers,
            cancel,
            on_event,
            pause_handler: create_pause_handler(
                pause_policy,
                pause_comment,
                pause_answer,
                Some(trace_collector.clone()),
            ),
            ..RunOptions::for_file(Some(&resolved))
        },
    )
    .await;
    let duration_ms = started.elapsed().as_millis() as u64;

    let _ = finish_tx.send(());
    let _ = bg_handle.await;
    live_store.shutdown().await;
    for proc in &ext_processes {
        proc.shutdown().await;
    }

    let trace_snap = trace_collector.snapshot(duration_ms);

    match outcome {
        Ok(res) => {
            if as_json {
                let mut payload = json!({
                    "ok": true,
                    "file": resolved.to_string_lossy(),
                    "workspace": workspace.to_string_lossy(),
                    "workflowOutputs": res.workflow_outputs,
                    "failures": res.failures,
                    "engine": "bp-core-rust",
                });
                if include_trace {
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert(
                            "trace".to_string(),
                            serde_json::to_value(&trace_snap).unwrap_or(Value::Null),
                        );
                    }
                }
                println!(
                    "{}",
                    serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string())
                );
            } else {
                if !res.workflow_outputs.is_empty() {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&res.workflow_outputs)
                            .unwrap_or_else(|_| "{}".to_string())
                    );
                }
                if include_trace {
                    eprintln!(
                        "[trace] 总耗时 {} ms · 节点 {} 个（完成 {} / 失败 {} / Pin {} / 暂停 {}）",
                        trace_snap.duration_ms,
                        trace_snap.nodes.len(),
                        trace_snap.completed_node_ids.len(),
                        trace_snap.failed_node_ids.len(),
                        trace_snap.pinned_node_ids.len(),
                        trace_snap.pauses.len(),
                    );
                }
                if !res.failures.is_empty() {
                    eprintln!("[WARN] 流程结束，{} 个节点走了失败分支", res.failures.len());
                } else {
                    eprintln!("[OK] 流程执行完成 (bp-core-rust)");
                }
            }
            Ok(0)
        }
        Err(err) => {
            if as_json {
                let mut payload = json!({
                    "ok": false,
                    "file": resolved.to_string_lossy(),
                    "workspace": workspace.to_string_lossy(),
                    "error": err.message(),
                    "engine": "bp-core-rust",
                });
                if include_trace {
                    if let Some(obj) = payload.as_object_mut() {
                        obj.insert(
                            "trace".to_string(),
                            serde_json::to_value(&trace_snap).unwrap_or(Value::Null),
                        );
                    }
                }
                println!(
                    "{}",
                    serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".to_string())
                );
            } else {
                eprintln!("[FAIL] {}", err.message());
            }
            Ok(1)
        }
    }
}

async fn cmd_test(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &["--plugin-dir", "--provider-auth"])?;
    let Some(spec_file) = parsed.positional.first() else {
        return Err(
            "用法：bp test <测试规范.json> [--json] [--provider-auth <id>=<mode>] [--plugin-dir <目录>] [--no-default-plugins]"
                .to_string(),
        );
    };
    let as_json = parsed.flags.contains("--json");
    let resolved = resolve_abs_path(spec_file)?;
    let raw = tokio::fs::read_to_string(&resolved)
        .await
        .map_err(|e| format!("无法读取测试规范 {}：{}", resolved.display(), e))?;
    let spec: BlueprintTestSpec = serde_json::from_str(raw.strip_prefix('\u{feff}').unwrap_or(&raw))
        .map_err(|e| format!("测试规范 JSON 无效：{}", e))?;
    let plugin_dirs = collect_plugin_dirs(&parsed);
    let provider_auth = parsed
        .values
        .get("--provider-auth")
        .cloned()
        .unwrap_or_default();
    let suite = run_blueprint_test_suite(
        spec,
        resolved.parent(),
        &plugin_dirs,
        include_default_plugins(&parsed),
        &provider_auth,
    )
    .await?;

    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&suite).unwrap_or_else(|_| "{}".to_string())
        );
    } else {
        for case in &suite.results {
            println!(
                "{} {} ({} ms)",
                if case.passed { "[PASS]" } else { "[FAIL]" },
                case.name,
                case.duration_ms
            );
            for err in &case.assertion_errors {
                println!("  - {}", err);
            }
        }
        println!(
            "{} 共 {} 个用例：通过 {}，失败 {}",
            if suite.ok { "[OK]" } else { "[FAIL]" },
            suite.total,
            suite.passed,
            suite.failed
        );
    }
    Ok(if suite.ok { 0 } else { 1 })
}

async fn cmd_watch(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(
        args,
        &[
            "--state-file",
            "--max-concurrency",
            "--plugin-dir",
            "--provider-auth",
        ],
    )?;
    let Some(file) = parsed.positional.first() else {
        return Err(
            "用法：bp watch <蓝图.bp> [--state-file <状态文件>] [--max-concurrency <N>]"
                .to_string(),
        );
    };
    let demo = parsed.flags.contains("--demo");
    let settings = load_cli_settings(&parsed)?;
    let (resolved, cleaned) = read_bp_script_file(file).await?;
    let workspace = resolved.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    let state_file = match parsed.values.get("--state-file").and_then(|v| v.first()) {
        Some(sf) => resolve_abs_path(sf)?,
        None => workspace.join(".bpstudio-trigger-state.json"),
    };
    let max_global: usize = parsed
        .values
        .get("--max-concurrency")
        .and_then(|v| v.first())
        .and_then(|s| s.parse::<usize>().ok())
        .map(|n| n.clamp(1, 16))
        .unwrap_or(16);

    let plugin_dirs = collect_plugin_dirs(&parsed);
    let loaded = load_cli_registry(&plugin_dirs, include_default_plugins(&parsed), false).await;
    let doc = match compile_blueprint_script(&cleaned, &loaded.registry.specs, false) {
        Ok(d) => d,
        Err(e) => {
            loaded.shutdown_plugins().await;
            return Err(e);
        }
    };
    if !can_watch_natively(&doc, &loaded.registry.specs) {
        loaded.shutdown_plugins().await;
        return Err("当前蓝图不含可监听的触发器节点，或触发器所需扩展未通过 --plugin-dir 加载".to_string());
    }

    let LoadedCliRegistry {
        registry,
        ext_processes,
        ..
    } = loaded;
    let plugin_triggers = ext_processes.clone();
    let registry_arc = Arc::new(registry);
    let doc_arc = Arc::new(doc);
    let active_count = Arc::new(AtomicUsize::new(0));
    let active_cancels: Arc<Mutex<HashMap<String, CancelToken>>> =
        Arc::new(Mutex::new(HashMap::new()));

    let live_store = LiveTaskStore::new("cli", None, None);
    let watch_key_id = Uuid::new_v4().to_string();
    let watch_preview = summarize_blueprint_preview_with_source(&doc_arc, &registry_arc.specs, resolved.parent(), Some(&resolved));
    let watch_started_at = now_epoch_ms();
    let watch_name = if doc_arc.name.trim().is_empty() {
        resolved
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("CLI 监听")
            .to_string()
    } else {
        doc_arc.name.clone()
    };
    let file_str = resolved.to_string_lossy().to_string();
    let ws_str = workspace.to_string_lossy().to_string();
    let locked = doc_arc.locked == Some(true);

    let busy_counter = active_count.clone();
    let is_busy = Arc::new(move || busy_counter.load(Ordering::SeqCst) >= max_global);

    let live_status = live_store.clone();
    let wkey_s = watch_key_id.clone();
    let wname_s = watch_name.clone();
    let fstr_s = file_str.clone();
    let wstr_s = ws_str.clone();
    let prev_s = watch_preview.clone();
    let on_status = Arc::new(move |snap: WatchStatusSnapshot| {
        let store = live_status.clone();
        let wkey = wkey_s.clone();
        let wname = wname_s.clone();
        let fstr = fstr_s.clone();
        let wstr = wstr_s.clone();
        let prev = prev_s.clone();
        tokio::spawn(async move {
            let watch_id = format!("watch:{}", wkey);
            let sched_id = format!("sched:{}", wkey);
            if !snap.watching {
                store.remove(&watch_id).await;
                store.remove(&sched_id).await;
                return;
            }
            let event_trigs: Vec<_> = snap
                .triggers
                .iter()
                .filter(|t| t.kind != "schedule" && t.state != "idle")
                .collect();
            if let Some(first) = event_trigs.first() {
                store
                    .upsert(
                        &watch_id,
                        json!({
                            "kind": "watching",
                            "name": wname,
                            "file": fstr,
                            "workspace": wstr,
                            "statusText": if first.detail.is_empty() { format!("{} · 监听中", first.label) } else { first.detail.clone() },
                            "phase": "watching",
                            "progress": 100,
                            "nodeCount": prev.get("nodeCount").cloned().unwrap_or(json!(0)),
                            "locked": locked,
                            "startedAt": watch_started_at,
                            "preview": prev,
                        }),
                    )
                    .await;
            } else {
                store.remove(&watch_id).await;
            }
            let sched_trigs: Vec<_> = snap
                .triggers
                .iter()
                .filter(|t| t.kind == "schedule" && t.state != "idle")
                .collect();
            if let Some(first) = sched_trigs.first() {
                store
                    .upsert(
                        &sched_id,
                        json!({
                            "kind": "scheduled",
                            "name": wname,
                            "file": fstr,
                            "workspace": wstr,
                            "statusText": if first.detail.is_empty() { format!("{} · 定时中", first.label) } else { first.detail.clone() },
                            "phase": "scheduled",
                            "progress": 100,
                            "nodeCount": prev.get("nodeCount").cloned().unwrap_or(json!(0)),
                            "locked": locked,
                            "startedAt": watch_started_at,
                            "preview": prev,
                        }),
                    )
                    .await;
            } else {
                store.remove(&sched_id).await;
            }
        });
    });

    let reg_fire = registry_arc.clone();
    let doc_fire = doc_arc.clone();
    let ws_fire = workspace.clone();
    let env_allow = settings.allowed_exec_env_vars.clone();
    let ai_prov = settings.ai_providers.clone();
    let ai_ag = settings.ai_agents.clone();
    let ai_sk = settings.ai_skills.clone();
    let ai_mcp = settings.ai_mcp_servers.clone();
    let active_c = active_count.clone();
    let cancels_c = active_cancels.clone();
    let live_fire = live_store.clone();
    let wname_f = watch_name.clone();
    let fstr_f = file_str.clone();
    let wstr_f = ws_str.clone();
    let prev_f = watch_preview.clone();

    let on_fire = Arc::new(move |ev: TriggerFireEvent| {
        let reg = reg_fire.clone();
        let doc = doc_fire.clone();
        let ws = ws_fire.clone();
        let allow = env_allow.clone();
        let prov = ai_prov.clone();
        let ag = ai_ag.clone();
        let sk = ai_sk.clone();
        let mcp = ai_mcp.clone();
        let counter = active_c.clone();
        let cancels = cancels_c.clone();
        let store = live_fire.clone();
        let wname = wname_f.clone();
        let fstr = fstr_f.clone();
        let wstr = wstr_f.clone();
        let prev = prev_f.clone();
        Box::pin(async move {
            eprintln!(
                "[trigger] {} 触发 ({}) · run={}",
                ev.label,
                if ev.summary.is_empty() { &ev.kind } else { &ev.summary },
                ev.run_id
            );
            let cancel = CancelToken::new();
            counter.fetch_add(1, Ordering::SeqCst);
            cancels
                .lock()
                .await
                .insert(ev.run_id.clone(), cancel.clone());
            let run_task_id = format!("run:{}", ev.run_id);
            store
                .upsert(
                    &run_task_id,
                    build_cli_run_record(
                        &ev.run_id,
                        &wname,
                        &fstr,
                        &wstr,
                        &format!("触发执行 · {}", ev.label),
                        "running",
                        12,
                        &prev,
                        &[],
                        locked,
                        now_epoch_ms(),
                    ),
                )
                .await;
            let run_id_for_log = ev.run_id.clone();
            let outcome = run_blueprint(
                &doc,
                reg,
                RunOptions {
                    run_id: ev.run_id.clone(),
                    workspace: Some(ws),
                    demo,
                    trigger_node_id: Some(ev.node_id),
                    trigger_payload: Some(ev.payload),
                    exec_env_allowlist: allow,
                    ai_providers: prov,
                    ai_agents: ag,
                    ai_skills: sk,
                    ai_mcp_servers: mcp,
                    cancel,
                    on_event: Arc::new(move |e| {
                        if e.get("type").and_then(|v| v.as_str()) == Some("log") {
                            let lvl = e.get("level").and_then(|v| v.as_str()).unwrap_or("info");
                            let msg = e.get("message").and_then(|v| v.as_str()).unwrap_or("");
                            if !msg.is_empty() {
                                eprintln!("[run:{}][{}] {}", run_id_for_log, lvl, msg);
                            }
                        }
                    }),
                    ..RunOptions::for_file(Some(Path::new(&fstr)))
                },
            )
            .await;
            store.remove(&run_task_id).await;
            cancels.lock().await.remove(&ev.run_id);
            counter.fetch_sub(1, Ordering::SeqCst);
            match outcome {
                Ok(res) => eprintln!(
                    "[run:{}] 完成（失败分支: {}）",
                    ev.run_id,
                    res.failures.len()
                ),
                Err(err) => eprintln!("[run:{}] 失败：{}", ev.run_id, err.message()),
            }
        }) as bp_core::trigger_watch::FireFuture
    });

    let on_log = Arc::new(|msg: String, lvl: String| {
        eprintln!("[watch:{}] {}", lvl, msg);
    });

    let handle = match TriggerWatchHandle::start(
        &doc_arc,
        &registry_arc.specs,
        TriggerWatchOptions {
            watch_key: file_str.clone(),
            workspace: Some(workspace.clone()),
            allowed_env_vars: settings.allowed_exec_env_vars,
            state_store: Some(Arc::new(TriggerStateStore::new(state_file))),
            on_fire,
            on_status,
            on_log,
            is_busy,
            plugin_triggers,
            ..Default::default()
        },
    )
    .await
    {
        Ok(h) => h,
        Err(e) => {
            live_store.shutdown().await;
            for proc in &ext_processes {
                proc.shutdown().await;
            }
            return Err(e);
        }
    };

    let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let live_bg = live_store.clone();
    let cancels_bg = active_cancels.clone();
    let (finish_tx, mut finish_rx) = tokio::sync::oneshot::channel::<()>();
    let bg_handle = tokio::spawn(async move {
        let mut hb = tokio::time::interval(Duration::from_millis(LIVE_TASK_HEARTBEAT_MS));
        let mut poll = tokio::time::interval(Duration::from_millis(400));
        let mut shutdown_tx = Some(shutdown_tx);
        loop {
            tokio::select! {
                _ = &mut finish_rx => break,
                _ = hb.tick() => { live_bg.heartbeat_owned().await; }
                _ = poll.tick() => {
                    for (_tid, rec) in live_bg.poll_stop_requests().await {
                        let kind = rec.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                        if kind == "running" {
                            if let Some(rid) = rec.get("runId").and_then(|v| v.as_str()) {
                                if let Some(tok) = cancels_bg.lock().await.get(rid) {
                                    tok.cancel();
                                }
                            }
                        } else if matches!(kind, "watching" | "scheduled") {
                            if let Some(tx) = shutdown_tx.take() {
                                let _ = tx.send(());
                            }
                            return;
                        }
                    }
                }
            }
        }
    });

    eprintln!(
        "[watch] 已开始监听 {}（按 Ctrl+C 或通过看板远程停止）",
        resolved.display()
    );
    #[cfg(unix)]
    {
        let mut sigterm =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                eprintln!("\n[watch] 收到退出信号，正在停止监听与活动运行…");
            }
            _ = async {
                match sigterm.as_mut() {
                    Some(s) => { s.recv().await; }
                    None => std::future::pending::<()>().await,
                }
            } => {
                eprintln!("\n[watch] 收到终止信号，正在停止监听与活动运行…");
            }
            _ = &mut shutdown_rx => {
                eprintln!("\n[watch] 收到看板远程停止指令，正在停止监听与活动运行…");
            }
        }
    }
    #[cfg(not(unix))]
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            eprintln!("\n[watch] 收到退出信号，正在停止监听与活动运行…");
        }
        _ = &mut shutdown_rx => {
            eprintln!("\n[watch] 收到看板远程停止指令，正在停止监听与活动运行…");
        }
    }
    let _ = finish_tx.send(());
    let _ = bg_handle.await;
    let _ = handle.stop().await;
    for tok in active_cancels.lock().await.values() {
        tok.cancel();
    }
    live_store.shutdown().await;
    for proc in &ext_processes {
        proc.shutdown().await;
    }
    Ok(0)
}

async fn cmd_mcp(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(args, &["--plugin-dir"])?;
    let plugin_dirs = collect_plugin_dirs(&parsed);
    mcp_server::run_stdio_mcp_server(plugin_dirs, include_default_plugins(&parsed)).await
}

async fn cmd_serve(args: &[String]) -> Result<i32, String> {
    let parsed = parse_flag_args(
        args,
        &["--port", "--dist", "--user-data", "--open", "--plugin-dir"],
    )?;
    let port: u16 = parsed
        .values
        .get("--port")
        .and_then(|v| v.first())
        .map(|s| {
            s.parse::<u16>()
                .map_err(|_| format!("无效的 --port 值：{}", s))
        })
        .transpose()?
        .unwrap_or(45196);
    let dist_dir = parsed
        .values
        .get("--dist")
        .and_then(|v| v.first())
        .map(|s| resolve_abs_path(s))
        .transpose()?;
    let user_data_dir = parsed
        .values
        .get("--user-data")
        .and_then(|v| v.first())
        .map(|s| resolve_abs_path(s))
        .transpose()?;
    let open_file = parsed
        .values
        .get("--open")
        .and_then(|v| v.first())
        .map(|s| resolve_abs_path(s))
        .transpose()?;
    let plugin_dirs = collect_plugin_dirs(&parsed);
    serve::run_web_debug_server(serve::ServeOptions {
        port,
        dist_dir,
        user_data_dir,
        ephemeral: parsed.flags.contains("--ephemeral"),
        open_file,
        plugin_dirs,
        include_default_plugins: include_default_plugins(&parsed),
    })
    .await
}

fn main() -> ExitCode {
    if bp_core::evolution::child_entry() {
        return ExitCode::SUCCESS;
    }
    std::thread::Builder::new()
        .name("bp-cli-main".to_string())
        .stack_size(16 * 1024 * 1024)
        .spawn(|| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .thread_stack_size(16 * 1024 * 1024)
                .build()
                .expect("failed to build tokio runtime");
            rt.block_on(async_main())
        })
        .expect("failed to spawn bp-cli main thread")
        .join()
        .expect("bp-cli main thread panicked")
}

async fn async_main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = args.first().map(|s| s.as_str()) else {
        println!("{}", USAGE);
        return ExitCode::SUCCESS;
    };

    let res = match cmd {
        "-h" | "--help" | "help" => {
            println!("{}", USAGE);
            Ok(0)
        }
        "evolve" => evolve::command(&args[1..]).await,
        "verify-plugin" => cmd_verify_plugin(&args[1..]).await,
        "catalog" => cmd_catalog(&args[1..]).await,
        "diagnose" => cmd_diagnose(&args[1..]).await,
        "inspect" => cmd_inspect(&args[1..]).await,
        "layout" => cmd_layout(&args[1..]).await,
        "run" => cmd_run(&args[1..]).await,
        "test" => cmd_test(&args[1..]).await,
        "watch" => cmd_watch(&args[1..]).await,
        "mcp" => cmd_mcp(&args[1..]).await,
        "serve" => cmd_serve(&args[1..]).await,
        _ => cmd_run(&args).await,
    };

    match res {
        Ok(0) => ExitCode::SUCCESS,
        Ok(code) => ExitCode::from((code.clamp(1, 255)) as u8),
        Err(err) => {
            eprintln!("错误：{}", err);
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::handle_mcp_request;
    use crate::runner::{
        execute_blueprint_headless, run_blueprint_test_suite, BlueprintSourceInput,
        BlueprintTestSpec, ExecuteBlueprintParams, PausePolicy,
    };
    use crate::serve::{start_debug_server, ServeOptions};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    const SAMPLE_PAUSE_AND_PIN_BP: &str = r#"
export default workflow("审批与 Mock 测试流", {
  inputs: { item: "Text" },
  outputs: { status: "Text", summary: "Text" },
}, (bp, input) => {
  const ai = bp.agent("模拟 AI 审核", {
    id: "ai_node",
    prompt: input.item,
  })
  const review = bp.pause("人工核查门禁", {
    id: "review_gate",
    data: ai.response,
    note: "请确认是否放行",
  })
  if (review.approved) {
    const okMsg = bp.transform("拼装通过结果", { t: ai.response, c: review.comment }, ({ t, c }) => `${t}:${c || "ok"}`)
    return { status: "approved", summary: okMsg.text }
  } else {
    const rejMsg = bp.transform("拼装驳回结果", { c: review.comment }, ({ c }) => `rejected:${c || "no"}`)
    return { status: "rejected", summary: rejMsg.text }
  }
})
"#;

    #[tokio::test]
    async fn headless_run_supports_pin_mock_pause_policies_and_trace() {
        let mut pins = HashMap::new();
        pins.insert("ai_node".to_string(), json!({ "response": "mock-pass" }));

        let mut inputs = Map::new();
        inputs.insert("item".to_string(), json!("hero.glb"));

        // 1) Approve branch with pinned AI node
        let approved = execute_blueprint_headless(ExecuteBlueprintParams {
            input: BlueprintSourceInput {
                file: None,
                source: SAMPLE_PAUSE_AND_PIN_BP.to_string(),
            },
            entry: None,
            entry_fn: None,
            workflow_inputs: inputs.clone(),
            demo: false,
            only_node: None,
            from_node: None,
            subgraph_id: None,
            pins: pins.clone(),
            pause_policy: PausePolicy::Approve,
            pause_comment: Some("LGTM".to_string()),
            pause_answer: None,
            provider_auth: Vec::new(),
            codex_cli: false,
            antigravity_cli: false,
            plugin_dirs: Vec::new(),
            include_default_plugins: false,
            include_trace: true,
        })
        .await
        .expect("approved run ok");

        assert!(approved.ok, "approved run failed: {:?}", approved.error);
        assert_eq!(approved.workflow_outputs.get("status"), Some(&json!("approved")));
        let trace = approved.trace.expect("trace present");
        assert!(trace.pinned_node_ids.iter().any(|id| id == "ai_node"));
        assert!(trace.completed_node_ids.iter().any(|id| id == "review_gate"));
        assert_eq!(trace.pauses.len(), 1);
        assert_eq!(trace.pauses[0].node_id, "review_gate");
        assert_eq!(trace.pauses[0].decision, "resume");

        // 2) Reject branch
        let rejected = execute_blueprint_headless(ExecuteBlueprintParams {
            input: BlueprintSourceInput {
                file: None,
                source: SAMPLE_PAUSE_AND_PIN_BP.to_string(),
            },
            entry: None,
            entry_fn: None,
            workflow_inputs: inputs.clone(),
            demo: false,
            only_node: None,
            from_node: None,
            subgraph_id: None,
            pins: pins.clone(),
            pause_policy: PausePolicy::Reject,
            pause_comment: Some("重做".to_string()),
            pause_answer: None,
            provider_auth: Vec::new(),
            codex_cli: false,
            antigravity_cli: false,
            plugin_dirs: Vec::new(),
            include_default_plugins: false,
            include_trace: true,
        })
        .await
        .expect("rejected run ok");

        assert!(rejected.ok, "rejected run failed: {:?}", rejected.error);
        assert_eq!(rejected.workflow_outputs.get("status"), Some(&json!("rejected")));
        let rtrace = rejected.trace.expect("trace present");
        assert_eq!(rtrace.pauses[0].decision, "reject");

        // 3) Fail policy fails cleanly on pause
        let failed = execute_blueprint_headless(ExecuteBlueprintParams {
            input: BlueprintSourceInput {
                file: None,
                source: SAMPLE_PAUSE_AND_PIN_BP.to_string(),
            },
            entry: None,
            entry_fn: None,
            workflow_inputs: inputs,
            demo: false,
            only_node: None,
            from_node: None,
            subgraph_id: None,
            pins,
            pause_policy: PausePolicy::Fail,
            pause_comment: None,
            pause_answer: None,
            provider_auth: Vec::new(),
            codex_cli: false,
            antigravity_cli: false,
            plugin_dirs: Vec::new(),
            include_default_plugins: false,
            include_trace: true,
        })
        .await
        .expect("fail-policy run returns report");
        assert!(!failed.ok);
        assert!(failed.error.unwrap_or_default().contains("中断"));
    }

    #[tokio::test]
    async fn declarative_test_suite_asserts_both_branches() {
        let spec: BlueprintTestSpec = serde_json::from_value(json!({
            "source": SAMPLE_PAUSE_AND_PIN_BP,
            "cases": [
                {
                    "name": "approve branch passes",
                    "inputs": { "item": "asset_a" },
                    "pins": { "ai_node": { "response": "great" } },
                    "pausePolicy": "approve",
                    "pauseComment": "ok",
                    "expect": {
                        "ok": true,
                        "outputs": { "status": "approved" },
                        "nodesCompleted": ["ai_node", "review_gate"],
                        "pausesAt": ["review_gate"],
                        "maxFailures": 0
                    }
                },
                {
                    "name": "reject branch passes",
                    "inputs": { "item": "asset_b" },
                    "pins": { "ai_node": { "response": "bad" } },
                    "pausePolicy": "reject",
                    "pauseComment": "fix",
                    "expect": {
                        "ok": true,
                        "outputs": { "status": "rejected" },
                        "pausesAt": ["review_gate"]
                    }
                }
            ]
        }))
        .unwrap();
        let suite = run_blueprint_test_suite(spec, None, &[], false, &[])
            .await
            .expect("suite ran");
        assert!(suite.ok, "suite failed: {:?}", suite.results);
        assert_eq!(suite.total, 2);
        assert_eq!(suite.passed, 2);
    }

    #[tokio::test]
    async fn mcp_server_handles_initialize_tools_list_and_tool_calls() {
        let init = handle_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "test", "version": "1" } }
            }),
            &[],
            false,
        )
        .await
        .expect("init response");
        assert_eq!(init.pointer("/result/protocolVersion"), Some(&json!("2025-03-26")));
        assert_eq!(init.pointer("/result/serverInfo/name"), Some(&json!("bp-studio")));

        let list = handle_mcp_request(
            &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
            &[],
            false,
        )
        .await
        .expect("tools/list response");
        let tools = list.pointer("/result/tools").and_then(|v| v.as_array()).unwrap();
        let names: Vec<&str> = tools.iter().filter_map(|t| t.get("name").and_then(|v| v.as_str())).collect();
        for expected in ["bp_catalog", "bp_diagnose", "bp_inspect", "bp_layout", "bp_run", "bp_test", "bp_verify_plugin"] {
            assert!(names.contains(&expected), "missing MCP tool {}", expected);
        }

        // Notification must not produce a response
        assert!(handle_mcp_request(
            &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            &[],
            false
        )
        .await
        .is_none());

        // Call bp_diagnose on inline source
        let diag = handle_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "bp_diagnose",
                    "arguments": {
                        "source": SAMPLE_PAUSE_AND_PIN_BP,
                        "strict": true,
                        "includeDefaultPlugins": false
                    }
                }
            }),
            &[],
            false,
        )
        .await
        .expect("bp_diagnose response");
        assert_eq!(diag.pointer("/result/isError"), Some(&json!(false)));
        assert_eq!(diag.pointer("/result/structuredContent/ok"), Some(&json!(true)));

        // Call bp_run via MCP with pins + pausePolicy
        let run_resp = handle_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "bp_run",
                    "arguments": {
                        "source": SAMPLE_PAUSE_AND_PIN_BP,
                        "inputs": { "item": "mcp-test" },
                        "pins": { "ai_node": { "response": "mcp-mock" } },
                        "pausePolicy": "approve",
                        "includeDefaultPlugins": false
                    }
                }
            }),
            &[],
            false,
        )
        .await
        .expect("bp_run response");
        assert_eq!(run_resp.pointer("/result/isError"), Some(&json!(false)));
        assert_eq!(
            run_resp.pointer("/result/structuredContent/workflowOutputs/status"),
            Some(&json!("approved"))
        );
        assert!(run_resp
            .pointer("/result/structuredContent/trace/pinnedNodeIds")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().any(|x| x == "ai_node"))
            .unwrap_or(false));

        // bp_catalog defaults to compact bp.d.ts; explicit nodes returns full JSON schema
        let cat_dts = handle_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "bp_catalog",
                    "arguments": { "includeDefaultPlugins": false }
                }
            }),
            &[],
            false,
        )
        .await
        .expect("bp_catalog dts response");
        assert_eq!(cat_dts.pointer("/result/isError"), Some(&json!(false)));
        assert_eq!(cat_dts.pointer("/result/structuredContent/format"), Some(&json!("dts")));
        let dts_text = cat_dts
            .pointer("/result/content/0/text")
            .and_then(Value::as_str)
            .unwrap_or("");
        assert!(dts_text.contains("declare module \"bp\""));
        assert!(dts_text.contains("export function agent<T = string>"));

        let cat_json = handle_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "bp_catalog",
                    "arguments": { "nodes": ["ai.agent"], "includeDefaultPlugins": false }
                }
            }),
            &[],
            false,
        )
        .await
        .expect("bp_catalog json response");
        assert!(cat_json
            .pointer("/result/structuredContent/nodes/ai.agent")
            .is_some());

        // bp_run with fn directly unit-tests a TS v2 subgraph; bp_inspect reports whiteboxSummary
        let ts_v2_src = r#"
import { log, exec } from "bp"

function doubleAndLog(n: number) {
  const doubled = n * 2
  log("打印", { id: "log_d", value: doubled })
  return { result: doubled }
}

export default function main() {
  exec("套壳", { id: "bad_exec", cmd: ["codex", "exec", "hi"] })
  const r = doubleAndLog(5)
  return { result: r.result }
}
"#;
        let fn_run = handle_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "bp_run",
                    "arguments": {
                        "source": ts_v2_src,
                        "fn": "doubleAndLog",
                        "inputs": { "n": 21 },
                        "includeDefaultPlugins": false
                    }
                }
            }),
            &[],
            false,
        )
        .await
        .expect("bp_run fn response");
        assert_eq!(fn_run.pointer("/result/isError"), Some(&json!(false)));
        assert_eq!(
            fn_run
                .pointer("/result/structuredContent/workflowOutputs/result")
                .and_then(Value::as_f64),
            Some(42.0)
        );
        assert!(fn_run
            .pointer("/result/structuredContent/trace/completedNodeIds")
            .and_then(Value::as_array)
            .map(|a| a.iter().any(|x| x == "log_d"))
            .unwrap_or(false));

        let insp = handle_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 8,
                "method": "tools/call",
                "params": {
                    "name": "bp_inspect",
                    "arguments": {
                        "source": ts_v2_src,
                        "includeScript": true,
                        "includeDefaultPlugins": false
                    }
                }
            }),
            &[],
            false,
        )
        .await
        .expect("bp_inspect response");
        assert_eq!(
            insp.pointer("/result/structuredContent/whiteboxSummary/hasOpaqueEscapeHatch"),
            Some(&json!(true))
        );
        assert!(insp
            .pointer("/result/structuredContent/formattedScriptTs")
            .and_then(Value::as_str)
            .is_some_and(|s| s.contains("export default function")));

        // bp_test supports fn unit tests
        let fn_test = handle_mcp_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 9,
                "method": "tools/call",
                "params": {
                    "name": "bp_test",
                    "arguments": {
                        "source": ts_v2_src,
                        "includeDefaultPlugins": false,
                        "cases": [
                            {
                                "name": "unit-test-subgraph",
                                "fn": "doubleAndLog",
                                "inputs": { "n": 7 },
                                "expect": {
                                    "outputs": { "result": 14 },
                                    "nodesCompleted": ["log_d"]
                                }
                            }
                        ]
                    }
                }
            }),
            &[],
            false,
        )
        .await
        .expect("bp_test fn response");
        assert_eq!(fn_test.pointer("/result/isError"), Some(&json!(false)));
        assert_eq!(fn_test.pointer("/result/structuredContent/passed"), Some(&json!(1)));
    }

    #[tokio::test]
    async fn web_debug_server_rejects_ephemeral_explicit_data_dir() {
        let root = std::env::temp_dir().join(format!("bp-serve-conflict-{}", Uuid::new_v4()));
        let user_data_dir = root.join("profile");
        std::fs::create_dir_all(&user_data_dir).unwrap();
        let existing_file = user_data_dir.join("existing.txt");
        std::fs::write(&existing_file, "keep this file").unwrap();
        let index_file = root.join("index.html");
        std::fs::write(&index_file, "<!doctype html>").unwrap();

        let result = start_debug_server(ServeOptions {
            port: 0,
            dist_dir: Some(root.clone()),
            user_data_dir: Some(user_data_dir.clone()),
            ephemeral: true,
            open_file: None,
            plugin_dirs: Vec::new(),
            include_default_plugins: false,
        })
        .await;

        assert_eq!(
            result.err().as_deref(),
            Some("--ephemeral 与 --user-data 不能同时使用")
        );
        assert_eq!(std::fs::read_to_string(&existing_file).unwrap(), "keep this file");
        std::fs::remove_file(existing_file).unwrap();
        std::fs::remove_file(index_file).unwrap();
        std::fs::remove_dir(user_data_dir).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[tokio::test]
    async fn web_debug_server_serves_static_rpc_sse_and_blocks_evil_origin() {
        let tmp_dist = std::env::temp_dir().join(format!("bp-serve-dist-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp_dist).unwrap();
        std::fs::write(tmp_dist.join("index.html"), "<!doctype html><html><body>BP Debug</body></html>").unwrap();

        let (addr, shutdown_tx, handle) = start_debug_server(ServeOptions {
            port: 0,
            dist_dir: Some(tmp_dist.clone()),
            user_data_dir: None,
            ephemeral: true,
            open_file: None,
            plugin_dirs: Vec::new(),
            include_default_plugins: false,
        })
        .await
        .expect("start debug server");

        async fn send_http(addr: std::net::SocketAddr, req: &str) -> String {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            stream.write_all(req.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            stream.read_to_end(&mut buf).await.unwrap();
            String::from_utf8_lossy(&buf).into_owned()
        }

        // 1) Health check
        let health = send_http(addr, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert!(health.starts_with("HTTP/1.1 200"));
        assert!(health.contains("\"web-debug-bridge\""));

        // 2) Static index.html
        let index = send_http(addr, "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert!(index.starts_with("HTTP/1.1 200"));
        assert!(index.contains("BP Debug"));

        // 3) Evil Origin blocked with 403
        let evil = send_http(
            addr,
            "POST /api/bp-rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\nContent-Length: 2\r\n\r\n{}",
        )
        .await;
        assert!(evil.starts_with("HTTP/1.1 403"));

        // 4) RPC catalog works
        let rpc_body = json!({ "method": "catalog", "params": {} }).to_string();
        let rpc_req = format!(
            "POST /api/bp-rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            rpc_body.len(),
            rpc_body
        );
        let rpc_resp = send_http(addr, &rpc_req).await;
        assert!(rpc_resp.starts_with("HTTP/1.1 200"));
        let (_, body_part) = rpc_resp.split_once("\r\n\r\n").unwrap();
        let parsed: Value = serde_json::from_str(body_part).unwrap();
        assert_eq!(parsed.get("ok"), Some(&json!(true)));
        assert!(parsed
            .pointer("/result/registry")
            .and_then(|v| v.as_object())
            .map(|m| m.len())
            .unwrap_or(0)
            >= 60);

        // 5) Static traversal & symlink escape blocked with 403
        let trav = send_http(addr, "GET /../secret.txt HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
        assert!(trav.starts_with("HTTP/1.1 403"), "traversal should be 403: {trav}");
        #[cfg(unix)]
        {
            let outside_secret = std::env::temp_dir().join(format!("bp-serve-secret-{}", Uuid::new_v4()));
            std::fs::write(&outside_secret, "TOP_SECRET").unwrap();
            std::os::unix::fs::symlink(&outside_secret, tmp_dist.join("leak.txt")).unwrap();
            let sym = send_http(addr, "GET /leak.txt HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").await;
            assert!(sym.starts_with("HTTP/1.1 403"), "symlink escape should be 403: {sym}");
            let _ = std::fs::remove_file(&outside_secret);
        }

        // 6) reload-tab returns `{ ok: true, doc, file, ... }` matching external-sync.js contract
        let bp_file = tmp_dist.join("sample.bp");
        std::fs::write(&bp_file, "export default workflow(\"ReloadTest\", (bp) => { bp.log(\"Hi\", { value: \"v1\" }) })\n").unwrap();
        let open_body = json!({ "method": "open-blueprint-path", "params": { "tabId": "tab-reload", "filePath": bp_file } }).to_string();
        let open_req = format!(
            "POST /api/bp-rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            open_body.len(), open_body
        );
        let open_resp = send_http(addr, &open_req).await;
        assert!(open_resp.starts_with("HTTP/1.1 200"));
        let reload_body = json!({ "method": "reload-tab", "params": { "tabId": "tab-reload" } }).to_string();
        let reload_req = format!(
            "POST /api/bp-rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            reload_body.len(), reload_body
        );
        let reload_resp = send_http(addr, &reload_req).await;
        assert!(reload_resp.starts_with("HTTP/1.1 200"));
        let (_, reload_json_str) = reload_resp.split_once("\r\n\r\n").unwrap();
        let reload_parsed: Value = serde_json::from_str(reload_json_str).unwrap();
        assert_eq!(reload_parsed.pointer("/result/ok"), Some(&json!(true)));
        assert_eq!(reload_parsed.pointer("/result/doc/name"), Some(&json!("ReloadTest")));

        let _ = shutdown_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(3), handle).await;
        let _ = std::fs::remove_dir_all(&tmp_dist);
    }

    #[tokio::test]
    async fn cli_and_serve_reject_legacy_bp_js_files() {
        let dir = std::env::temp_dir().join(format!("bp-legacy-reject-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let legacy = dir.join("old.bp.js");
        std::fs::write(&legacy, r#"export default workflow("Old", (bp) => {})"#).unwrap();
        std::fs::write(dir.join("index.html"), "<!doctype html>").unwrap();

        let err = read_bp_script_file(legacy.to_str().unwrap()).await.unwrap_err();
        assert!(err.contains(".bp"), "unexpected read error: {}", err);

        let load_err = BlueprintSourceInput::load(Some(legacy.to_str().unwrap()), Some("export default workflow(\"Old\", (bp) => {})"))
            .await
            .unwrap_err();
        assert!(load_err.contains(".bp"), "unexpected inline load error: {}", load_err);

        let spec: BlueprintTestSpec = serde_json::from_value(json!({
            "file": "old.bp.js",
            "cases": [{ "name": "dummy" }]
        }))
        .unwrap();
        let suite_err = run_blueprint_test_suite(spec, Some(&dir), &[], false, &[])
            .await
            .unwrap_err();
        assert!(suite_err.contains(".bp"), "unexpected suite error: {}", suite_err);

        let serve_err = start_debug_server(ServeOptions {
            port: 0,
            dist_dir: Some(dir.clone()),
            user_data_dir: None,
            ephemeral: true,
            open_file: Some(legacy),
            plugin_dirs: Vec::new(),
            include_default_plugins: false,
        })
        .await
        .expect_err("serve --open must reject .bp.js");
        assert!(serve_err.contains(".bp"), "unexpected serve error: {}", serve_err);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
