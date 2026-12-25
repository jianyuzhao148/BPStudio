use crate::compiler::{compile_document, find_declared_plugin, CompileOptions};
use crate::external::CallChain;
use crate::ports::{infer_type_bindings, is_generic_type, resolve_ports, types_compatible};
use crate::types::{
    ref_key, BlueprintDoc, DiagnosticIssue, Edge, FieldSpec, NodeInstance, NodeSpec, SubgraphDef,
    VariableDef,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;

fn is_field_active(field: &FieldSpec, config: &serde_json::Map<String, Value>) -> bool {
    let Some(ref key) = field.when_key else {
        return true;
    };
    let actual = config.get(key);
    field
        .when_values
        .iter()
        .any(|expected| actual == Some(expected))
}

fn is_missing_required(val: Option<&Value>) -> bool {
    match val {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.trim().is_empty(),
        _ => false,
    }
}

pub(crate) fn extract_exec_invocation(
    cfg: &serde_json::Map<String, Value>,
) -> (String, String, Vec<String>) {
    if let Some(arr) = cfg.get("cmd").and_then(Value::as_array) {
        let parts: Vec<String> = arr
            .iter()
            .filter_map(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                Value::Bool(b) => Some(b.to_string()),
                _ => None,
            })
            .collect();
        if let Some((first, rest)) = parts.split_first() {
            if !first.trim().is_empty() {
                return (first.clone(), rest.join(" "), rest.to_vec());
            }
        }
    }
    let cmd = cfg
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let args = cfg
        .get("args")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let argv = crate::security::parse_command_args(&args);
    (cmd, args, argv)
}

#[allow(clippy::too_many_arguments)]
fn diagnose_exec_escape_hatches(
    cmd: &str,
    args: &str,
    argv: &[String],
    dir: Option<&Path>,
    scope_prefix: &str,
    label: &str,
    node_id: &str,
    sg_id_opt: &Option<String>,
    issues: &mut Vec<DiagnosticIssue>,
) {
    let base = crate::security::command_base_name(cmd);
    if base.is_empty() {
        return;
    }

    static AGENT_CLI_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let agent_cli_re = AGENT_CLI_RE.get_or_init(|| {
        regex::Regex::new(
            r#"(?i)(?:^|[\s;&|(`'"])(?:codex(?:\.exe|\.cmd)?|agy(?:\.exe|\.cmd)?|claude(?:\.exe|\.cmd)?)(?:\s|$|['"])"#,
        )
        .unwrap()
    });

    let is_shell = matches!(
        base.as_str(),
        "bash" | "sh" | "zsh" | "fish" | "pwsh" | "powershell" | "cmd" | "wsl"
    );
    let is_python = base == "py"
        || base.starts_with("python")
        || base.starts_with("pypy");
    let is_node = matches!(base.as_str(), "node" | "deno" | "bun");

    // 1. Direct or shell-wrapped managed AI CLI invocation (codex / agy / claude)
    let wrapped_agent_cli = if matches!(base.as_str(), "codex" | "agy" | "claude") {
        Some(base.clone())
    } else if is_shell && agent_cli_re.is_match(args) {
        let low = args.to_ascii_lowercase();
        if low.contains("codex") {
            Some("codex".to_string())
        } else if low.contains("agy") {
            Some("agy".to_string())
        } else {
            Some("claude".to_string())
        }
    } else {
        None
    };

    if let Some(cli_name) = wrapped_agent_cli {
        let suggested_backend = match cli_name.as_str() {
            "agy" => "agy",
            "claude" => "claude",
            _ => "codex",
        };
        issues.push(DiagnosticIssue {
            severity: "warn".to_string(),
            code: Some("exec-wraps-agent-cli".to_string()),
            node_id: Some(node_id.to_string()),
            subgraph_id: sg_id_opt.clone(),
            message: format!(
                "{}「{}」检测到通过本地命令直接调用 {} CLI，请改用内置 agent({{ backend: \"{}\", cwd, access }}) 节点以获得白盒轨迹、Schema 校验、成本审计与 Pin 缓存",
                scope_prefix, label, cli_name, suggested_backend
            ),
        });
        return;
    }

    // 2. Shell wrapping inline multi-step orchestration or embedded python/node script
    if is_shell {
        let has_inline_flag = argv.iter().any(|a| {
            matches!(
                a.to_ascii_lowercase().as_str(),
                "-c" | "-lc" | "-cl" | "-ec" | "-ce" | "/c" | "-command"
            )
        });
        static INLINE_SCRIPT_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        let inline_script_re = INLINE_SCRIPT_RE.get_or_init(|| {
            regex::Regex::new(r"(?i)(?:&&|\|\||\n|<<|\bpython3?\s+-(?:c|m)\b|\bnode\s+-e\b|\bpython3?\s+\S+\.py\b)").unwrap()
        });
        if has_inline_flag && (inline_script_re.is_match(args) || args.len() > 120) {
            issues.push(DiagnosticIssue {
                severity: "warn".to_string(),
                code: Some("exec-blackbox-shell".to_string()),
                node_id: Some(node_id.to_string()),
                subgraph_id: sg_id_opt.clone(),
                message: format!(
                    "{}「{}」检测到 Shell 内联多步编排或嵌入脚本，纯计算请直接写成 .bp 顶层 TS 语句（自动沙箱化），多步骤流程请拆分为 function 子蓝图或 import 外部 .bp",
                    scope_prefix, label
                ),
            });
            return;
        }
    }

    // 3. Inline python -c / node -e blackbox script
    if (is_python && argv.iter().any(|a| a == "-c"))
        || (is_node && argv.iter().any(|a| a == "-e" || a == "--eval"))
    {
        issues.push(DiagnosticIssue {
            severity: "warn".to_string(),
            code: Some("exec-blackbox-script".to_string()),
            node_id: Some(node_id.to_string()),
            subgraph_id: sg_id_opt.clone(),
            message: format!(
                "{}「{}」检测到内联 {} 脚本逃生舱，纯计算请直接写在 .bp 中（内置 JS 沙箱自动执行），多步骤操作请拆分为 function 子蓝图与内置节点",
                scope_prefix, label, base
            ),
        });
        return;
    }

    // 4. External .py / .sh / .ps1 script inspection when local file is accessible
    if is_python || is_shell {
        let script_arg = argv.iter().find(|a| {
            let low = a.to_ascii_lowercase();
            !a.starts_with('-')
                && (low.ends_with(".py")
                    || low.ends_with(".sh")
                    || low.ends_with(".bash")
                    || low.ends_with(".ps1"))
        });
        if let Some(script_rel) = script_arg {
            if let Some(base_dir) = dir {
                let candidate = if Path::new(script_rel).is_absolute() {
                    Path::new(script_rel).to_path_buf()
                } else {
                    base_dir.join(script_rel)
                };
                if let Ok(meta) = std::fs::metadata(&candidate) {
                    if meta.is_file() && meta.len() <= 256 * 1024 {
                        if let Ok(src) = std::fs::read_to_string(&candidate) {
                            if agent_cli_re.is_match(&src) {
                                issues.push(DiagnosticIssue {
                                    severity: "warn".to_string(),
                                    code: Some("exec-wraps-agent-cli".to_string()),
                                    node_id: Some(node_id.to_string()),
                                    subgraph_id: sg_id_opt.clone(),
                                    message: format!(
                                        "{}「{}」调用的外部脚本「{}」内部直接调用了托管 AI CLI，请改用内置 agent 节点编排以保留白盒审计与 Pin 缓存",
                                        scope_prefix, label, script_rel
                                    ),
                                });
                                return;
                            }
                            let lines = src
                                .lines()
                                .filter(|l| {
                                    let t = l.trim();
                                    !t.is_empty() && !t.starts_with('#')
                                })
                                .count();
                            let mut signals = Vec::new();
                            if regex::Regex::new(r"(?i)\bopen\s*\([^)]*['\x22][wa+]|\bwrite_text\s*\(|\bwrite_bytes\s*\(|\bshutil\.(?:copy|move|rmtree)\b")
                                .unwrap()
                                .is_match(&src)
                            {
                                signals.push("磁盘写入");
                            }
                            if regex::Regex::new(r"(?i)\b(?:requests|urllib|httpx|aiohttp|curl|wget)\b")
                                .unwrap()
                                .is_match(&src)
                            {
                                signals.push("网络请求");
                            }
                            if regex::Regex::new(r"(?i)\b(?:subprocess|os\.system|os\.popen)\b")
                                .unwrap()
                                .is_match(&src)
                            {
                                signals.push("子进程调用");
                            }
                            if lines > 60 || signals.len() >= 2 {
                                let detail = if !signals.is_empty() {
                                    signals.join(" + ")
                                } else {
                                    format!("{} 行", lines)
                                };
                                issues.push(DiagnosticIssue {
                                    severity: "warn".to_string(),
                                    code: Some("exec-blackbox-script".to_string()),
                                    node_id: Some(node_id.to_string()),
                                    subgraph_id: sg_id_opt.clone(),
                                    message: format!(
                                        "{}「{}」调用的外部脚本「{}」过长或混合多项外部副作用（{}），建议拆分为 function 子蓝图与内置节点以保留白盒审阅与局部重跑",
                                        scope_prefix, label, script_rel, detail
                                    ),
                                });
                            }
                        }
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn diagnose_scope(
    nodes: &[NodeInstance],
    edges: &[Edge],
    variables: &[VariableDef],
    root_doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    subgraphs: &crate::subgraphs::Index<'_>,
    active_subgraph: Option<&SubgraphDef>,
    dir: Option<&Path>,
) -> Vec<DiagnosticIssue> {
    let mut issues = Vec::new();
    let sg_id_opt = active_subgraph.map(|s| s.id.clone());
    let scope_prefix = active_subgraph
        .map(|s| format!("子蓝图「{}」：", s.name))
        .unwrap_or_default();

    let vars_map: HashMap<&str, &VariableDef> =
        variables.iter().map(|v| (v.id.as_str(), v)).collect();
    let bindings = infer_type_bindings(
        nodes,
        edges,
        variables,
        &root_doc.subgraphs,
        specs,
        active_subgraph,
        Some(root_doc),
    );
    let incoming_pins: HashSet<String> = edges
        .iter()
        .map(|e| ref_key(&e.to.node_id, &e.to.pin_id))
        .collect();

    let entry_label = if active_subgraph.is_some() {
        "子蓝图输入"
    } else {
        "开始"
    };
    let starts: Vec<&NodeInstance> = nodes
        .iter()
        .filter(|n| {
            specs
                .get(&n.type_id)
                .map(|s| {
                    s.entry
                        && if active_subgraph.is_some() {
                            s.subgraph_role.as_deref() == Some("input")
                        } else {
                            s.subgraph_role.is_none()
                        }
                })
                .unwrap_or(false)
        })
        .collect();

    if active_subgraph.is_some() {
        if starts.is_empty() {
            issues.push(DiagnosticIssue {
                severity: "error".to_string(),
                code: None,
                node_id: None,
                subgraph_id: sg_id_opt.clone(),
                message: format!("{}缺少「{}」节点，无法运行", scope_prefix, entry_label),
            });
        } else if starts.len() > 1 {
            for s in &starts[1..] {
                issues.push(DiagnosticIssue {
                    severity: "error".to_string(),
                    code: None,
                    node_id: Some(s.id.clone()),
                    subgraph_id: sg_id_opt.clone(),
                    message: format!(
                        "{}存在多个「{}」节点，请只保留一个",
                        scope_prefix, entry_label
                    ),
                });
            }
        }
        for node in nodes {
            if let Some(s) = specs.get(&node.type_id) {
                if s.trigger {
                    issues.push(DiagnosticIssue {
                        severity: "error".to_string(),
                        code: None,
                        node_id: Some(node.id.clone()),
                        subgraph_id: sg_id_opt.clone(),
                        message: format!(
                            "{}触发器节点只能放在主蓝图中，不能放在子蓝图内",
                            scope_prefix
                        ),
                    });
                }
                if s.workflow_role.is_some() {
                    issues.push(DiagnosticIssue {
                        severity: "error".to_string(),
                        code: None,
                        node_id: Some(node.id.clone()),
                        subgraph_id: sg_id_opt.clone(),
                        message: format!("{}主蓝图入口/出口节点不能放在子蓝图内", scope_prefix),
                    });
                }
            }
        }
    } else {
        let manual_starts: Vec<&NodeInstance> = starts
            .iter()
            .copied()
            .filter(|n| !specs.get(&n.type_id).map(|s| s.trigger).unwrap_or(false))
            .collect();
        if starts.is_empty() {
            issues.push(DiagnosticIssue {
                severity: "error".to_string(),
                code: None,
                node_id: None,
                subgraph_id: None,
                message: format!("缺少「{}」或触发器入口节点，无法运行", entry_label),
            });
        } else if manual_starts.len() > 1 {
            for s in &manual_starts[1..] {
                issues.push(DiagnosticIssue {
                    severity: "error".to_string(),
                    code: None,
                    node_id: Some(s.id.clone()),
                    subgraph_id: None,
                    message: format!("存在多个「{}」节点，请只保留一个", entry_label),
                });
            }
        }
    }

    let mut has_missing_plugin = false;
    let node_by_id: HashMap<&str, &NodeInstance> =
        nodes.iter().map(|n| (n.id.as_str(), n)).collect();

    for node in nodes {
        let Some(spec) = specs.get(&node.type_id) else {
            has_missing_plugin = true;
            let declared = find_declared_plugin(root_doc, &node.type_id);
            let hint = declared
                .map(|d| {
                    let name = d.name.as_deref().unwrap_or(&d.id);
                    let ver = d
                        .version
                        .as_deref()
                        .map(|v| format!(" v{}", v))
                        .unwrap_or_default();
                    format!("（需要扩展「{}」{}）", name, ver)
                })
                .unwrap_or_default();
            issues.push(DiagnosticIssue {
                severity: "error".to_string(),
                code: Some("missing-plugin".to_string()),
                node_id: Some(node.id.clone()),
                subgraph_id: sg_id_opt.clone(),
                message: format!("{}缺少节点插件：{}{}", scope_prefix, node.type_id, hint),
            });
            continue;
        };

        let label = node
            .name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(&spec.label);

        let mut merged_cfg = spec.defaults.clone();
        for (k, v) in &node.config {
            merged_cfg.insert(k.clone(), v.clone());
        }

        for f in &spec.fields {
            let Some(ref req) = f.required else { continue };
            if !is_field_active(f, &merged_cfg) {
                continue;
            }
            if node.type_id == "system.exec"
                && f.id == "command"
                && (incoming_pins.contains(&ref_key(&node.id, "cmd"))
                    || merged_cfg
                        .get("cmd")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty()))
            {
                continue;
            }
            if req.allow_wire && incoming_pins.contains(&ref_key(&node.id, &f.id)) {
                continue;
            }
            if !is_missing_required(merged_cfg.get(&f.id)) {
                continue;
            }
            let msg = req
                .message
                .as_deref()
                .filter(|m| !m.trim().is_empty())
                .map(|m| m.trim().to_string())
                .unwrap_or_else(|| format!("尚未设置{}", f.label));
            issues.push(DiagnosticIssue {
                severity: if req.severity.as_deref() == Some("error") {
                    "error".to_string()
                } else {
                    "warn".to_string()
                },
                code: req.code.clone(),
                node_id: Some(node.id.clone()),
                subgraph_id: sg_id_opt.clone(),
                message: format!("{}「{}」{}", scope_prefix, label, msg),
            });
        }

        if spec.subgraph_role.as_deref() == Some("call") {
            let target_sg = merged_cfg
                .get("subgraphId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if target_sg.is_empty() || !subgraphs.by_id.contains_key(target_sg) {
                issues.push(DiagnosticIssue {
                    severity: "error".to_string(),
                    code: Some("missing-subgraph".to_string()),
                    node_id: Some(node.id.clone()),
                    subgraph_id: sg_id_opt.clone(),
                    message: format!("{}「{}」未绑定有效子蓝图", scope_prefix, label),
                });
            } else if subgraphs.too_deep.contains(target_sg) {
                issues.push(DiagnosticIssue {
                    severity: "error".into(),
                    code: Some("subgraph-depth-exceeded".into()),
                    node_id: Some(node.id.clone()),
                    subgraph_id: sg_id_opt.clone(),
                    message: format!(
                        "{scope_prefix}「{label}」{}",
                        crate::subgraphs::depth_message()
                    ),
                });
            }
        }

        if spec.variable_access.is_some() {
            let vid = merged_cfg
                .get("variableId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if vid.is_empty() || !vars_map.contains_key(vid) {
                issues.push(DiagnosticIssue {
                    severity: "error".to_string(),
                    code: Some("missing-variable".to_string()),
                    node_id: Some(node.id.clone()),
                    subgraph_id: sg_id_opt.clone(),
                    message: format!("{}「{}」引用了不存在的变量", scope_prefix, label),
                });
            }
        }

        if node.type_id == "system.exec" {
            let (cmd, args, argv) = extract_exec_invocation(&merged_cfg);
            let risk = crate::security::classify_exec_risk(&cmd, &args);
            if risk.risky {
                issues.push(DiagnosticIssue {
                    severity: "warn".to_string(),
                    code: Some("exec-high-risk".to_string()),
                    node_id: Some(node.id.clone()),
                    subgraph_id: sg_id_opt.clone(),
                    message: format!(
                        "{}「{}」检测到高危本地命令（{}），运行时将自动暂停等待人工确认",
                        scope_prefix,
                        label,
                        risk.reasons.join("；")
                    ),
                });
            }
            diagnose_exec_escape_hatches(
                &cmd,
                &args,
                &argv,
                dir,
                &scope_prefix,
                label,
                &node.id,
                &sg_id_opt,
                &mut issues,
            );
        }

        if node.type_id == "code.script" {
            let raw_lang = merged_cfg
                .get("language")
                .and_then(|v| v.as_str())
                .unwrap_or("javascript");
            let language = if raw_lang == "python" {
                "python"
            } else {
                "javascript"
            };
            let code = merged_cfg
                .get("code")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let python_bin = merged_cfg
                .get("pythonBin")
                .and_then(|v| v.as_str())
                .unwrap_or("python");
            let non_empty_lines = code
                .lines()
                .filter(|line| {
                    let t = line.trim();
                    !t.is_empty() && !t.starts_with("//") && !t.starts_with('#')
                })
                .count();
            let risk = crate::security::classify_script_risk(language, code, python_bin);
            if risk.risky {
                issues.push(DiagnosticIssue {
                    severity: "warn".to_string(),
                    code: Some("script-high-risk".to_string()),
                    node_id: Some(node.id.clone()),
                    subgraph_id: sg_id_opt.clone(),
                    message: format!(
                        "{}「{}」检测到高危 Python 脚本操作（{}），运行时将自动暂停等待人工确认",
                        scope_prefix,
                        label,
                        risk.reasons.join("；")
                    ),
                });
            }
            if language == "python" {
                static DISK_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
                static NET_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
                static EXEC_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
                let disk_re = DISK_RE.get_or_init(|| {
                    regex::RegexBuilder::new(
                        r"\bopen\s*\([^)]*['\x22][wa+]|\bwrite_text\s*\(|\bwrite_bytes\s*\(|\bshutil\.(?:copy|move|rmtree)\b",
                    )
                    .case_insensitive(true)
                    .build()
                    .unwrap()
                });
                let net_re = NET_RE.get_or_init(|| {
                    regex::RegexBuilder::new(r"\b(?:requests|urllib|httpx|aiohttp|http\.client)\b")
                        .case_insensitive(true)
                        .build()
                        .unwrap()
                });
                let exec_re = EXEC_RE.get_or_init(|| {
                    regex::RegexBuilder::new(r"\b(?:subprocess|os\.system|os\.popen)\b")
                        .case_insensitive(true)
                        .build()
                        .unwrap()
                });
                let mut boundary_signals: Vec<&str> = Vec::new();
                if disk_re.is_match(code) {
                    boundary_signals.push("磁盘写入");
                }
                if net_re.is_match(code) {
                    boundary_signals.push("网络请求");
                }
                if exec_re.is_match(code) {
                    boundary_signals.push("外部命令");
                }
                if non_empty_lines > 60 || boundary_signals.len() >= 2 {
                    let detail = if !boundary_signals.is_empty() {
                        boundary_signals.join(" + ")
                    } else {
                        format!("{} 行", non_empty_lines)
                    };
                    issues.push(DiagnosticIssue {
                        severity: "warn".to_string(),
                        code: Some("script-blackbox-granularity".to_string()),
                        node_id: Some(node.id.clone()),
                        subgraph_id: sg_id_opt.clone(),
                        message: format!(
                            "{}「{}」Python 脚本过长或混合多项外部副作用（{}），建议按「四边界法则」拆分为独立蓝图节点以便白盒审计与局部缓存",
                            scope_prefix, label, detail
                        ),
                    });
                }
            } else if non_empty_lines > 80 {
                issues.push(DiagnosticIssue {
                    severity: "warn".to_string(),
                    code: Some("script-long-transform".to_string()),
                    node_id: Some(node.id.clone()),
                    subgraph_id: sg_id_opt.clone(),
                    message: format!(
                        "{}「{}」JS 纯变换脚本较长（{} 行），建议拆分为清晰的阶段节点或子蓝图以提升可读性",
                        scope_prefix, label, non_empty_lines
                    ),
                });
            }
        }

        if node.type_id == "ai.agent" {
            let output_format = merged_cfg
                .get("outputFormat")
                .and_then(|v| v.as_str())
                .unwrap_or("text");
            if output_format == "json-schema" {
                let schema_val = merged_cfg
                    .get("schema")
                    .filter(|v| !v.is_null())
                    .or_else(|| merged_cfg.get("outputSchema"));
                match schema_val {
                    Some(Value::Object(_)) => {}
                    Some(Value::String(s)) if !s.trim().is_empty() => {
                        if serde_json::from_str::<Value>(s.trim()).is_err() {
                            issues.push(DiagnosticIssue {
                                severity: "error".to_string(),
                                code: Some("invalid-output-schema".to_string()),
                                node_id: Some(node.id.clone()),
                                subgraph_id: sg_id_opt.clone(),
                                message: format!(
                                    "{}「{}」的 outputSchema 不是合法的 JSON Schema",
                                    scope_prefix, label
                                ),
                            });
                        }
                    }
                    _ => {
                        issues.push(DiagnosticIssue {
                            severity: "warn".to_string(),
                            code: Some("invalid-output-schema".to_string()),
                            node_id: Some(node.id.clone()),
                            subgraph_id: sg_id_opt.clone(),
                            message: format!(
                                "{}「{}」已开启 JSON Schema 校验，但尚未填写 Schema 定义",
                                scope_prefix, label
                            ),
                        });
                    }
                }
            }
        }
        let known = |key: &str| {
            if incoming_pins.contains(&ref_key(&node.id, key)) {
                None
            } else {
                Some(merged_cfg.get(key).unwrap_or(&Value::Null))
            }
        };
        if let Err(message) = crate::file_targets::validate(&node.type_id, dir, known) {
            issues.push(DiagnosticIssue {
                severity: "error".into(),
                code: Some("file-target-invalid".into()),
                node_id: Some(node.id.clone()),
                subgraph_id: sg_id_opt.clone(),
                message: format!("{scope_prefix}「{label}」{message}"),
            });
        }
        if node.type_id == "flow.call-blueprint" {
            let path_wired = incoming_pins.contains(&ref_key(&node.id, "path"));
            let raw_path = merged_cfg
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            if !path_wired {
                if raw_path.is_empty() {
                    issues.push(DiagnosticIssue {
                        severity: "error".to_string(),
                        code: Some("blueprint-path-invalid".to_string()),
                        node_id: Some(node.id.clone()),
                        subgraph_id: sg_id_opt.clone(),
                        message: format!(
                            "{}「{}」尚未填写目标 .bp 路径（或请通过 path 引脚动态连线）",
                            scope_prefix, label
                        ),
                    });
                } else if !crate::is_blueprint_path(raw_path) {
                    issues.push(DiagnosticIssue {
                        severity: "error".to_string(),
                        code: Some("blueprint-path-invalid".to_string()),
                        node_id: Some(node.id.clone()),
                        subgraph_id: sg_id_opt.clone(),
                        message: format!(
                            "{}「{}」的目标路径「{}」必须以 .bp 结尾",
                            scope_prefix, label, raw_path
                        ),
                    });
                }
            }
            for (code, error) in [
                (
                    "invalid-blueprint-inputs",
                    crate::external::inputs(merged_cfg.get("inputs")).err(),
                ),
                (
                    "invalid-pause-policy",
                    crate::external::pause_policy(merged_cfg.get("pausePolicy")).err(),
                ),
            ] {
                if let Some(message) = error {
                    issues.push(DiagnosticIssue {
                        severity: "error".into(),
                        code: Some(code.into()),
                        node_id: Some(node.id.clone()),
                        subgraph_id: sg_id_opt.clone(),
                        message: format!("{scope_prefix}「{label}」{message}"),
                    });
                }
            }
        }
    }

    if !has_missing_plugin {
        for edge in edges {
            let Some(from_node) = node_by_id.get(edge.from.node_id.as_str()) else {
                continue;
            };
            let Some(to_node) = node_by_id.get(edge.to.node_id.as_str()) else {
                continue;
            };
            let Some(from_spec) = specs.get(&from_node.type_id) else {
                continue;
            };
            let Some(to_spec) = specs.get(&to_node.type_id) else {
                continue;
            };
            let from_var = from_node
                .config
                .get("variableId")
                .and_then(|v| v.as_str())
                .and_then(|id| vars_map.get(id).copied());
            let to_var = to_node
                .config
                .get("variableId")
                .and_then(|v| v.as_str())
                .and_then(|id| vars_map.get(id).copied());
            let from_sg = if from_spec.subgraph_role.as_deref() == Some("call") {
                from_node
                    .config
                    .get("subgraphId")
                    .and_then(|v| v.as_str())
                    .and_then(|id| subgraphs.by_id.get(id).copied())
            } else {
                active_subgraph
            };
            let to_sg = if to_spec.subgraph_role.as_deref() == Some("call") {
                to_node
                    .config
                    .get("subgraphId")
                    .and_then(|v| v.as_str())
                    .and_then(|id| subgraphs.by_id.get(id).copied())
            } else {
                active_subgraph
            };
            let wf_doc = if active_subgraph.is_some() {
                None
            } else {
                Some(root_doc)
            };

            let fp = resolve_ports(
                from_node,
                from_spec,
                from_var,
                bindings.get(&from_node.id).map(|s| s.as_str()),
                from_sg,
                wf_doc,
            );
            let tp = resolve_ports(
                to_node,
                to_spec,
                to_var,
                bindings.get(&to_node.id).map(|s| s.as_str()),
                to_sg,
                wf_doc,
            );
            let out_p = fp.outputs.iter().find(|p| p.id == edge.from.pin_id);
            let in_p = tp.inputs.iter().find(|p| p.id == edge.to.pin_id);
            if let (Some(op), Some(ip)) = (out_p, in_p) {
                if !types_compatible(&op.port_type, &ip.port_type)
                    || (is_generic_type(&op.port_type)
                        && is_generic_type(&ip.port_type)
                        && op.port_type == "T[]"
                        && ip.port_type == "T")
                {
                    issues.push(DiagnosticIssue {
                        severity: "error".to_string(),
                        code: Some("type-mismatch".to_string()),
                        node_id: Some(to_node.id.clone()),
                        subgraph_id: sg_id_opt.clone(),
                        message: format!(
                            "{}连线类型不兼容：{}.{} ({}) -> {}.{} ({})",
                            scope_prefix,
                            from_node.id,
                            op.id,
                            op.port_type,
                            to_node.id,
                            ip.id,
                            ip.port_type
                        ),
                    });
                }
            }
        }
    }

    issues
}

pub fn diagnose_document(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
) -> Vec<DiagnosticIssue> {
    diagnose_local(doc, specs, None)
}

fn diagnose_local(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    dir: Option<&Path>,
) -> Vec<DiagnosticIssue> {
    let mut issues = Vec::new();
    let subgraphs = crate::subgraphs::Index::new(doc, specs);

    if let Err(err) = compile_document(
        doc,
        specs,
        CompileOptions {
            allow_missing_plugins: true,
            active_subgraph: None,
            extra_types: None,
        },
    ) {
        issues.push(DiagnosticIssue {
            severity: "error".to_string(),
            code: Some("compile-error".to_string()),
            node_id: None,
            subgraph_id: None,
            message: err,
        });
    }

    issues.extend(diagnose_scope(
        &doc.nodes,
        &doc.edges,
        &doc.variables,
        doc,
        specs,
        &subgraphs,
        None,
        dir,
    ));

    for sg in &doc.subgraphs {
        if subgraphs.cyclic.contains(sg.id.as_str()) {
            issues.push(DiagnosticIssue {
                severity: "error".to_string(),
                code: Some("subgraph-cycle".to_string()),
                node_id: None,
                subgraph_id: Some(sg.id.clone()),
                message: format!("子蓝图「{}」存在递归循环调用", sg.name),
            });
        }
        issues.extend(diagnose_scope(
            &sg.nodes,
            &sg.edges,
            &sg.variables,
            doc,
            specs,
            &subgraphs,
            Some(sg),
            dir,
        ));
    }

    issues
}

// Host-aware diagnostics use the same resolution as Agent dispatch. Keep
// diagnose_document available for callers with no filesystem context.
pub fn diagnose_document_at(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    dir: Option<&Path>,
) -> Vec<DiagnosticIssue> {
    diagnose_document_with_source(doc, specs, dir, None)
}

/// Use the open document as the root even when the on-disk file is stale.
pub fn diagnose_document_with_source(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    dir: Option<&Path>,
    file: Option<&Path>,
) -> Vec<DiagnosticIssue> {
    diagnose_chain(doc, specs, dir, &CallChain::root(file))
}

fn diagnose_chain(
    doc: &BlueprintDoc,
    specs: &HashMap<String, NodeSpec>,
    dir: Option<&Path>,
    chain: &CallChain,
) -> Vec<DiagnosticIssue> {
    let mut issues = diagnose_local(doc, specs, dir);
    let mut check = |nodes: &[NodeInstance], edges: &[Edge], scope: Option<&str>| {
        let wired: HashSet<String> = edges
            .iter()
            .map(|e| ref_key(&e.to.node_id, &e.to.pin_id))
            .collect();
        for node in nodes {
            if node.type_id == "ai.agent"
                && node
                    .config
                    .get("blueprintTools")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.trim().eq_ignore_ascii_case("listed-review"))
            {
                let paths = node.config.get("blueprintPaths").unwrap_or(&Value::Null);
                if let Err(error) = crate::agent_tools::listed::load(dir, paths, specs) {
                    issues.push(DiagnosticIssue {
                        severity: "error".into(),
                        code: Some("blueprint-path-invalid".into()),
                        node_id: Some(node.id.clone()),
                        subgraph_id: scope.map(str::to_owned),
                        message: error.message(),
                    });
                }
            } else if node.type_id == "flow.call-blueprint"
                && !wired.contains(&ref_key(&node.id, "path"))
            {
                let raw = node
                    .config
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if raw.is_empty() || !crate::is_blueprint_path(raw) {
                    continue;
                }
                if dir.is_none() && Path::new(raw).is_relative() {
                    continue;
                }
                match chain.load(dir, raw, specs, false) {
                    Err(message) => issues.push(DiagnosticIssue {
                        severity: "error".into(),
                        code: Some("blueprint-path-invalid".into()),
                        node_id: Some(node.id.clone()),
                        subgraph_id: scope.map(str::to_owned),
                        message: format!("外部蓝图「{raw}」：{message}"),
                    }),
                    Ok((file, next, child)) => {
                        // Keep the click target in the open document. The message
                        // carries the file and node at every level of the call.
                        for mut issue in diagnose_chain(&child, specs, file.parent(), &next) {
                            let at = issue.node_id.as_deref().unwrap_or("主图");
                            issue.message = format!("外部蓝图「{raw}」/ {at}：{}", issue.message);
                            issue.node_id = Some(node.id.clone());
                            issue.subgraph_id = scope.map(str::to_owned);
                            issues.push(issue);
                        }
                    }
                }
            }
        }
    };
    check(&doc.nodes, &doc.edges, None);
    for sg in &doc.subgraphs {
        check(&sg.nodes, &sg.edges, Some(&sg.id));
    }
    issues
}
