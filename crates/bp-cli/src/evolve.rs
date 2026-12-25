use super::parse_flag_args;
use bp_core::evolution::{self, Action, Role};
use serde_json::Value;
use std::path::Path;

async fn auto(args: &[String]) -> Result<i32, String> {
    use evolution::bootstrap::{self, Request};
    let keys = [
        "--goal",
        "--agent-provider",
        "--agent",
        "--out",
        "--assessment",
    ];
    let p = parse_flag_args(args, &keys)?;
    if p.positional.len() > 1
        || p.flags
            .iter()
            .any(|k| !matches!(k.as_str(), "--json" | "--host-trials"))
        || p.values
            .iter()
            .any(|(k, v)| !keys.contains(&k.as_str()) || v.len() != 1)
    {
        return Err("用法：bp evolve auto [已有蓝图.bp] --goal 需求 [--agent-provider ID] [--agent ID] [--assessment auto|exact|visual|interactive] [--host-trials] [--out 新目录] [--json]".into());
    }
    let option = |key: &str| {
        p.values
            .get(key)
            .and_then(|v| v.first())
            .cloned()
            .unwrap_or_default()
    };
    let request = Request {
        goal: option("--goal"),
        assessment: option("--assessment"),
        provider: option("--agent-provider"),
        agent: option("--agent"),
        native: p.flags.contains("--host-trials"),
    };
    if request.goal.trim().is_empty() {
        return Err("使用 --goal 提供一句需求".into());
    }
    let path = p.positional.first().map(Path::new);
    let source = path.map(evolution::read_source).transpose()?;
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    let workspace = path
        .and_then(Path::parent)
        .map_or(cwd.clone(), |dir| cwd.join(dir));
    let out = option("--out");
    eprintln!(
        "{} {}",
        format!(
            "{} 质量评测会离线渲染作品、模拟操作并将截图发给评审模型。",
            bootstrap::WARNING
        ),
        if request.native {
            "本机评测会对每个样本真实执行工作版，可能重复产生副作用。"
        } else {
            "工作版使用独立进程评测。"
        }
    );
    let loaded = crate::runner::load_cli_registry(&[], true, true).await;
    let mut rt = evolution::ResearcherRuntime::in_workspace(
        workspace,
        std::sync::Arc::new(loaded.registry.clone()),
        crate::runner::load_runtime_settings_default(),
    );
    rt.observer = bp_observer::available();
    if !p.flags.contains("--json") {
        rt.pause = crate::runner::create_pause_handler(
            crate::runner::PausePolicy::Interactive,
            None,
            None,
            None,
        );
    }
    let result = bootstrap::start(
        &rt,
        request,
        source,
        (!out.is_empty()).then(|| Path::new(&out)),
    )
    .await;
    loaded.shutdown_plugins().await;
    let r = result?;
    if p.flags.contains("--json") {
        println!(
            "{}",
            serde_json::to_string_pretty(&r).map_err(|e| e.to_string())?
        );
    } else {
        println!(
            "{} · 模型请求 {} · 目录 {}",
            r["state"],
            r["requests"],
            r["directory"].as_str().unwrap_or("")
        );
        if let Some(err) = r["error"].as_str() {
            eprintln!("{err}")
        }
        if let Some(path) = r["bestFile"].as_str() {
            println!(
                "最佳版 {} · 通过 {}/{} · {path}",
                r["best"]["id"], r["best"]["score"], r["best"]["total"]
            );
        }
        if let Some(goal) = r["transfer"]["goal"].as_str() {
            println!(
                "换题 {goal} · 通过 {} · 实测 {}",
                r["transfer"]["passed"], r["transfer"]["actual"]
            );
        }
    }
    Ok(if r["verified"] == true { 0 } else { 2 })
}

pub async fn command(args: &[String]) -> Result<i32, String> {
    if args.first().is_some_and(|a| a == "auto") {
        return auto(&args[1..]).await;
    }
    let usage = "用法：bp evolve auto|cycle|init|submit|step|explore|compete|pause|resume|suggest|remember|rollback|tree|source <种子.bp> …，详见 bp --help";
    let Some(action) = args.first() else {
        return Err(usage.into());
    };
    let (keys, count): (&[&str], usize) = match action.as_str() {
        "cycle" => (
            &["--task", "--grant", "--agent-provider", "--research-files"],
            1,
        ),
        "init" => (
            &[
                "--task",
                "--suite",
                "--goal",
                "--budget",
                "--timeout-ms",
                "--agent-provider",
                "--max-agent-calls",
            ],
            1,
        ),
        "submit" => (
            &["--task", "--role", "--parent", "--note", "--agent-provider"],
            2,
        ),
        "step" => (
            &["--task", "--parent", "--researcher", "--agent-provider"],
            1,
        ),
        "explore" => (
            &[
                "--task",
                "--parent",
                "--researcher",
                "--agent-provider",
                "--rounds",
                "--width",
                "--patience",
                "--max-requests",
            ],
            1,
        ),
        "compete" => (
            &[
                "--task",
                "--parent",
                "--researchers",
                "--holdout",
                "--generations",
                "--mutations",
                "--repeats",
                "--rounds",
                "--width",
                "--max-requests",
                "--agent-provider",
            ],
            1,
        ),
        "pause" => (&["--task"], 2),
        "resume" => (&["--task", "--agent-provider"], 2),
        "remember" => (&["--task", "--node", "--text", "--agent-provider"], 2),
        "suggest" => (
            &["--task", "--node", "--observation", "--agent-provider"],
            2,
        ),
        "rollback" => (&["--task", "--node", "--to", "--agent-provider"], 2),
        "tree" => (&["--task"], 1),
        "source" => (&["--task"], 2),
        _ => return Err(usage.into()),
    };
    let p = parse_flag_args(&args[1..], keys)?;
    let full = p.flags.contains("--full-researcher");
    if p.positional.len() != count
        || p.flags
            .iter()
            .any(|f| f != "--json" && f != "--full-researcher")
        || (full
            && !matches!(
                action.as_str(),
                "submit"
                    | "step"
                    | "explore"
                    | "compete"
                    | "resume"
                    | "cycle"
                    | "remember"
                    | "rollback"
            ))
        || p.values
            .iter()
            .any(|(k, v)| !keys.contains(&k.as_str()) || v.len() != 1)
    {
        return Err(usage.into());
    }
    let opt = |k: &str| p.values.get(k).and_then(|v| v.first()).cloned();
    let required = |k: &str| opt(k).ok_or_else(|| format!("缺少 {k}"));
    let number = |k: &str| {
        opt(k)
            .map(|v| v.parse::<usize>())
            .transpose()
            .map_err(|_| format!("{k} 需要整数"))
    };
    let seed = Path::new(&p.positional[0]);
    let task = opt("--task").unwrap_or_else(|| "default".to_owned());
    if full {
        eprintln!("完整研究员（含自改版本）可按本机配置读写文件、执行命令、联网、调用插件和模型，可能访问测试数据、产生费用或不可逆更改。请仅运行可信研究员。");
    }
    let make_researcher = |reg: &bp_core::engine::CoreRegistry| {
        let mut rt = evolution::ResearcherRuntime::new(
            seed,
            std::sync::Arc::new(reg.clone()),
            crate::runner::load_runtime_settings_default(),
        )?;
        if !p.flags.contains("--json") {
            rt.pause = crate::runner::create_pause_handler(
                crate::runner::PausePolicy::Interactive,
                None,
                None,
                None,
            );
        }
        Ok::<_, String>(rt)
    };
    if action == "cycle" {
        let grant = required("--grant")?;
        let registry = crate::runner::load_cli_registry(&[], true, true).await;
        let researcher = match full
            .then(|| make_researcher(&registry.registry))
            .transpose()
        {
            Ok(rt) => rt,
            Err(err) => {
                registry.shutdown_plugins().await;
                return Err(err);
            }
        };
        let result = evolution::cycle::run_with_researcher(
            seed,
            &task,
            Path::new(&grant),
            opt("--research-files").as_deref().map(Path::new),
            &registry.registry,
            opt("--agent-provider").as_deref(),
            crate::runner::load_runtime_settings_default,
            researcher.as_ref(),
        )
        .await;
        registry.shutdown_plugins().await;
        let value = result?;
        if p.flags.contains("--json") {
            println!(
                "{}",
                serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?
            );
        } else {
            println!(
                "{} · {} · 最佳版本 {}",
                value["task"]["cycle"]["state"], value["task"]["best"], value["bestFile"]
            );
        }
        return Ok(0);
    }
    let req = match action.as_str() {
        "init" => {
            let suite = std::fs::read_to_string(required("--suite")?)
                .map_err(|e| format!("读取测试用例失败：{e}"))?;
            Action::Init {
                max_agent_calls: opt("--max-agent-calls")
                    .map(|s| s.parse())
                    .transpose()
                    .map_err(|_| "--max-agent-calls 需要整数")?,
                goal: opt("--goal").unwrap_or_else(|| "通过更多用例并保留原有通过项".into()),
                suite: serde_json::from_str(suite.trim_start_matches('\u{feff}'))
                    .map_err(|e| format!("进化用例格式无效：{e}"))?,
                budget: opt("--budget")
                    .map(|v| v.parse())
                    .transpose()
                    .map_err(|_| "--budget 需要整数")?,
                timeout_ms: opt("--timeout-ms")
                    .map(|v| v.parse())
                    .transpose()
                    .map_err(|_| "--timeout-ms 需要整数")?,
            }
        }
        "submit" => Action::Submit {
            parent: opt("--parent"),
            role: match opt("--role").as_deref() {
                None | Some("worker") => Role::Worker,
                Some("researcher") => Role::Researcher,
                _ => return Err("--role 需要 worker 或 researcher".into()),
            },
            source: evolution::read_source(Path::new(&p.positional[1]))?,
            note: opt("--note").unwrap_or_else(|| {
                Path::new(&p.positional[1])
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned()
            }),
        },
        "compete" => Action::Compete {
            researchers: opt("--researchers")
                .map(|s| s.split(',').map(|r| r.trim().to_owned()).collect())
                .unwrap_or_default(),
            holdout: opt("--holdout")
                .map(|p| {
                    let raw =
                        std::fs::read_to_string(p).map_err(|e| format!("读取留出集失败：{e}"))?;
                    serde_json::from_str(raw.trim_start_matches('\u{feff}'))
                        .map_err(|e| format!("留出集格式无效：{e}"))
                })
                .transpose()?,
            parent: opt("--parent"),
            generations: number("--generations")?,
            mutations: number("--mutations")?,
            repeats: number("--repeats")?,
            rounds: number("--rounds")?,
            width: number("--width")?,
            max_requests: number("--max-requests")?,
        },
        "explore" => Action::Explore {
            researcher: opt("--researcher").unwrap_or_default(),
            parent: opt("--parent"),
            rounds: number("--rounds")?,
            width: number("--width")?,
            patience: number("--patience")?,
            max_requests: number("--max-requests")?,
        },
        "pause" => Action::Pause {
            run: p.positional[1].clone(),
        },
        "resume" => Action::Resume {
            run: p.positional[1].clone(),
        },
        "step" => Action::Step {
            researcher: opt("--researcher").unwrap_or_default(),
            parent: opt("--parent"),
        },
        "source" => Action::Source {
            version: p.positional[1].clone(),
        },
        "suggest" => Action::Suggest {
            parent: p.positional[1].clone(),
            node: required("--node")?,
            observation: required("--observation")?,
        },
        "remember" => Action::Remember {
            parent: p.positional[1].clone(),
            node: required("--node")?,
            text: required("--text")?,
        },
        "rollback" => Action::Rollback {
            parent: p.positional[1].clone(),
            node: required("--node")?,
            to: required("--to")?,
        },
        _ => Action::Tree,
    };
    let loaded = if full {
        Some(crate::runner::load_cli_registry(&[], true, true).await)
    } else {
        None
    };
    let researcher = match loaded
        .as_ref()
        .map(|l| make_researcher(&l.registry))
        .transpose()
    {
        Ok(rt) => rt,
        Err(err) => {
            if let Some(loaded) = loaded {
                loaded.shutdown_plugins().await;
            }
            return Err(err);
        }
    };
    let result = evolution::dispatch_with_researcher(
        seed,
        &task,
        req,
        opt("--agent-provider").as_deref(),
        crate::runner::load_runtime_settings_default,
        researcher.as_ref(),
    )
    .await;
    if let Some(loaded) = loaded {
        loaded.shutdown_plugins().await;
    }
    let result = result?;
    if result.is_null() {
        return Err("任务不存在，请先执行 bp evolve init".into());
    }
    if p.flags.contains("--json") {
        println!(
            "{}",
            serde_json::to_string_pretty(&result).map_err(|e| e.to_string())?
        );
    } else if action == "pause" {
        println!("已请求在本轮或本代结束后暂停 {}", p.positional[1]);
    } else if action == "source" {
        print!("{}", result["source"].as_str().unwrap_or_default());
    } else if action == "suggest" {
        println!("{}", result["text"].as_str().unwrap_or_default());
    } else {
        print_summary(&result);
    }
    // A rejected trial is archived too, but callers can detect the failure.
    let rejected = result["task"]["versions"]
        .as_array()
        .is_some_and(|versions| {
            versions.iter().any(|v| {
                !v["error"].is_null()
                    && result["added"]
                        .as_array()
                        .is_some_and(|a| a.contains(&v["id"]))
            })
        });
    let competition =
        action == "compete" || (action == "resume" && p.positional[1].starts_with('c'));
    let failed = matches!(action.as_str(), "explore" | "compete" | "resume")
        && result["task"][if competition {
            "competitions"
        } else {
            "explorations"
        }]
        .as_array()
        .and_then(|a| a.last())
        .is_some_and(|s| s["state"] == "failed");
    Ok(if rejected || failed { 2 } else { 0 })
}

fn print_summary(result: &Value) {
    let task = &result["task"];
    println!(
        "{} · {} · 剩余版本预算 {}",
        task["id"].as_str().unwrap_or_default(),
        task["goal"].as_str().unwrap_or_default(),
        result["remaining"]
    );
    let Some(versions) = task["versions"].as_array() else {
        return;
    };
    let policy = &task["agentPolicy"];
    if let Some(id) = policy["provider"].as_str() {
        println!(
            "模型服务 {id} / {} · 每次试验最多 {} 次请求",
            policy["model"].as_str().unwrap_or_default(),
            policy["maxCalls"]
        );
    }
    if let Some(c) = task["competitions"].as_array().and_then(|a| a.last()) {
        println!(
            "研究员竞赛 {} · {} · 工作起点 {} · 在任 {} · {}",
            c["id"].as_str().unwrap_or_default(),
            c["state"].as_str().unwrap_or_default(),
            c["parent"].as_str().unwrap_or_default(),
            task["champion"].as_str().unwrap_or("待定"),
            c["error"].as_str().unwrap_or_default()
        );
        for (i, g) in c["history"].as_array().into_iter().flatten().enumerate() {
            println!(
                "  第 {} 代 · {} → {} · 自改请求 {}",
                i + 1,
                g["incumbent"].as_str().unwrap_or_default(),
                g["winner"].as_str().unwrap_or("未决"),
                g["revisionCalls"]
            );
            for e in g["entries"].as_array().into_iter().flatten() {
                let score = &e["summary"];
                println!(
                    "    {} · 稳定新增留出 {} · 最少新增训练 {} · 可复现路线 {} · 请求 {}",
                    e["researcher"].as_str().unwrap_or_default(),
                    score["verifiedGain"],
                    score["minTrainGain"],
                    score["routes"],
                    score["requests"]
                );
            }
            for skip in g["skipped"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                println!("    跳过 · {skip}");
            }
        }
    }
    if let Some(s) = task["explorations"].as_array().and_then(|a| a.last()) {
        let state = match s["state"].as_str().unwrap_or_default() {
            "running" => "运行中",
            "paused" => "已暂停",
            "interrupted" => "意外中断",
            "perfect" => "全部用例通过",
            "budget" => "版本预算用完",
            "requestLimit" => "已达请求上限",
            "stalled" => "连续多轮未晋级",
            "roundLimit" => "已达轮数上限",
            "exhausted" => "研究员没有新方案",
            _ => "探索失败",
        };
        println!(
            "探索 {} · {} · 已运行 {}/{} 轮 · 请求 {}/{} {}",
            s["id"].as_str().unwrap_or_default(),
            state,
            s["history"].as_array().map_or(0, Vec::len),
            s["rounds"],
            s["requests"],
            s["maxRequests"],
            s["error"].as_str().unwrap_or_default()
        );
        for (index, round) in s["history"].as_array().into_iter().flatten().enumerate() {
            let added = round["added"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("、");
            println!(
                "  第 {} 轮 · 从 {} 生成 {} · 最佳 {} → {}",
                index + 1,
                round["parent"].as_str().unwrap_or_default(),
                if added.is_empty() { "0 份" } else { &added },
                round["bestBefore"].as_str().unwrap_or_default(),
                round["bestAfter"].as_str().unwrap_or_default()
            );
            for skip in round["skipped"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                println!("    跳过 · {skip}");
            }
        }
    }
    for v in versions {
        let decision = match v["decision"].as_str().unwrap_or_default() {
            "baseline" => "基线",
            "promoted" => "晋级",
            "retained" => "保留分支",
            "regression" => "出现回归",
            "registered" => "研究员已登记",
            "timeout" => "超时",
            "blocked" => "已阻止",
            _ => "失败",
        };
        let tag = if v["id"] == task["best"] { "★" } else { " " };
        let score = v["score"]
            .as_u64()
            .map(|s| format!("{s}/{}", v["rows"].as_array().map_or(0, Vec::len)))
            .unwrap_or_else(|| "-".into());
        let mut provenance = String::new();
        if let Some(researcher) = v["proposedBy"].as_str() {
            provenance.push_str(&format!("  研究员 {researcher}"));
            if let Some(n) = v["researcherCalls"].as_u64().filter(|n| *n > 0) {
                provenance.push_str(&format!("（本批提案 {n} 次请求）"));
            }
        }
        if let Some(target) = v["comparedTo"].as_str() {
            provenance.push_str(&format!("  对照 {target}"));
        }
        println!(
            "{tag} {} ← {}  {decision}  {score}{provenance}  {}  {}",
            v["id"].as_str().unwrap_or("-"),
            v["parent"].as_str().unwrap_or("根"),
            v["note"].as_str().unwrap_or(""),
            v["error"].as_str().unwrap_or("")
        );
        if let Some(agents) = v["agents"].as_object().filter(|a| !a.is_empty()) {
            let refs = agents
                .iter()
                .map(|(id, a)| format!("{id}={}", a["memory"].as_str().unwrap_or("empty")))
                .collect::<Vec<_>>();
            println!("    {} 次请求 · {}", v["agentCalls"], refs.join("  "));
        }
    }
    println!(
        "最佳版本 {}",
        result["bestFile"].as_str().unwrap_or_default()
    );
}
