//! Exercise the real process boundary. All fixtures are local and use a
//! deterministic, non-network researcher so CI also runs on CPU-only hosts.
use super::*;
use bp_core::crypto::sha256_hex;

fn stepping_stone() -> String {
    AGENT.replace("(generation+1)", "ctx.generation").replace(
        r#"const x = generation===0 ? "A" : generation===1 ? "B" : "BC""#,
        r#"const x = ctx.target==="research" && ctx.source.includes('"baseA"') &&
           ctx.evidence==="observed-A" && ctx.failed.includes("first") ? "BC" : "A""#,
    )
}

#[test]
fn live_research_branch_survives_pause_and_both_contestants_use_its_evidence() {
    let lab = Lab::new();
    let j = JUDGE
        .replace(
            "print(json.dumps",
            r#"if p.cwd().name=='run-0005': (p.cwd().parent/'pause-cycle').touch()
print(json.dumps"#,
        )
        .replace(r#"feedback="next""#, r#"feedback="observed-"+s[4:]"#);
    let mut g = grant(&lab, &stepping_stone(), &j);
    g["retainResearch"] = json!(true);
    lab.write("grant.json", &g.to_string());
    let args = ["cycle", "--grant", "grant.json"];
    let first = lab.run(&args, 0);
    let root = lab.0.join(".bps/evolution/worker.bp/task-default");
    let branch = &first["task"]["cycle"]["researchBase"];
    assert_eq!(first["task"]["cycle"]["state"], "paused");
    assert_eq!(first["task"]["best"], "w0");
    assert_eq!(first["task"]["champion"], "r0");
    assert_eq!(
        fs::read_to_string(first["bestFile"].as_str().unwrap()).unwrap(),
        WORKER
    );
    assert!(fs::read_to_string(first["researchFile"].as_str().unwrap())
        .unwrap()
        .contains("\"baseA\""));
    assert_eq!(branch["measurements"][0]["run"], 2);
    assert_eq!(branch["measurements"][1]["run"], 3);
    let path = root.join("run-0003/evidence.json");
    let body = fs::read(&path).unwrap();
    let mut bad = body.clone();
    bad.push(b' ');
    fs::write(&path, bad).unwrap();
    lab.run(&args, 1);
    assert!(!root.join("run-0006").exists());
    fs::write(path, body).unwrap();
    let result = lab.run(&args, 0);
    let task = &result["task"];
    assert_eq!(task["competitions"][1]["researchBase"], *branch);
    assert_eq!(task["competitions"][1]["parent"], "w0");
    assert_eq!(task["best"], "w1");
    assert_eq!(task["cycle"]["state"], "perfect");
    assert!(task["cycle"]["researchBase"].is_null() && result["researchFile"].is_null());
    for n in 6..=9 {
        assert!(
            fs::read_to_string(root.join(format!("run-{n:04}/candidate.bp")))
                .unwrap()
                .contains("\"baseBC\"")
        );
    }
}

#[test]
fn live_research_can_bridge_a_tradeoff_without_promoting_it_or_carrying_scores() {
    let lab = Lab::new();
    let judge = JUDGE
        .replace(
            "first='B' in s, second='BC' in s",
            "first=s!='baseA', second=s!='base'",
        )
        .replace(r#"feedback="next""#, r#"feedback="observed-"+s[4:]"#);
    let mut g = grant(&lab, &stepping_stone(), &judge);
    g["generations"] = json!(1);
    g["retainResearch"] = json!(true);
    lab.write("grant.json", &g.to_string());
    let first = lab.run(&["cycle", "--grant", "grant.json"], 0);
    assert_eq!(first["task"]["best"], "w0");
    let branch = &first["task"]["cycle"]["researchBase"];
    assert_eq!(branch["training"], json!([true, false, true]));
    let args = ["cycle", "--grant", "grant.json", "--task", "child"];
    g["startFrom"] = json!({"task":"default","workerSha256":sha256_hex(WORKER),"researchSha256":sha256_hex("unknown")});
    lab.write("grant.json", &g.to_string());
    lab.run(&args, 1);
    let dir = lab.0.join(".bps/evolution/worker.bp/task-child");
    assert!(!dir.join("run-0001").exists());
    g["startFrom"]["researchSha256"] = branch["sourceSha256"].clone();
    lab.write("grant.json", &g.to_string());
    let next = lab.run(&args, 0);
    let t = &next["task"];
    assert_eq!(t["cycle"]["runs"], 6);
    assert_eq!(t["cycle"]["state"], "perfect");
    assert_eq!(t["versions"][0]["score"], 2);
    assert_eq!(
        t["competitions"][0]["researchBase"]["measurements"][0]["run"],
        2
    );
    assert_eq!(
        fs::read_to_string(dir.join("run-0001/candidate.bp")).unwrap(),
        WORKER
    );
    assert_eq!(
        fs::read_to_string(dir.join("run-0002/candidate.bp")).unwrap(),
        fs::read_to_string(first["researchFile"].as_str().unwrap()).unwrap()
    );
    assert!(fs::read_to_string(next["bestFile"].as_str().unwrap())
        .unwrap()
        .contains("\"baseBC\""));
}

#[test]
fn live_research_can_measure_baseline_with_the_same_intersection_as_candidates() {
    let lab = Lab::new();
    let j = JUDGE.replace(
        "first='B' in s",
        "first=p.cwd().name=='run-0001' or 'B' in s",
    );
    let mut g = grant(&lab, AGENT, &j);
    g["repeatBaseline"] = json!(true);
    g["generations"] = json!(1);
    g["maxRuns"] = json!(6);
    lab.write("grant.json", &g.to_string());
    let report = lab.run(&["cycle", "--grant", "grant.json"], 0);
    let task = &report["task"];
    assert_eq!(task["versions"][0]["score"], 1);
    assert_eq!(
        task["competitions"][0]["baseline"],
        json!([true, false, false])
    );
    assert_eq!(task["cycle"]["runs"], 6);
    assert_eq!(task["best"], "w1");
    assert_eq!(
        task["versions"].as_array().unwrap().last().unwrap()["score"],
        2
    );
    let history = lab.run(&["tree"], 0);
    assert_eq!(history["task"]["versions"][0]["score"], 1);
}

#[test]
fn live_research_skips_prior_generation_work_but_preserves_independent_replays() {
    let lab = Lab::new();
    let j = JUDGE.replace("first='B' in s", "first=False").replace(
        "print(json.dumps",
        "if p.cwd().name=='run-0005': (p.cwd().parent/'pause-cycle').touch()\nprint(json.dumps",
    );
    let mut g = grant(&lab, AGENT, &j);
    g["skipRepeatedCandidates"] = json!(true);
    lab.write("grant.json", &g.to_string());
    let args = ["cycle", "--grant", "grant.json"];
    let first = lab.run(&args, 0);
    assert_eq!(first["task"]["cycle"]["state"], "paused");
    assert_eq!(first["task"]["cycle"]["runs"], 5);
    let report = lab.run(&args, 0);
    let task = &report["task"];
    assert_eq!(task["cycle"]["runs"], 5);
    let trial = &task["competitions"][1]["history"][0]["entries"][0]["trials"][0];
    assert_eq!(trial["candidates"], 0);
    assert!(trial["skipped"].to_string().contains("run-0002"));
}

#[test]
fn live_research_multiple_edits_and_mutations_reserve_only_finalist_replays() {
    let researcher = AGENT
        .replace(
            r#"return [{note:"迭代",source:ctx.source.replace("const generation = "+generation,"const generation = "+(generation+1))}]"#,
            r#"return [1,2].map(i=>({note:"迭代",source:ctx.source.replace("const generation = "+generation,"const generation = "+i)}))"#,
        )
        .replace(
            r#"return [{note:"试跑",source:ctx.seedSource.replace('"base"', '"base'+x+'"')}]"#,
            r#"const suffix=["X","Y","Z"][generation]
    return ["A","B"].map(v=>({note:"试跑",source:ctx.seedSource.replace('"base"', '"base'+suffix+v+'"')}))"#,
        );
    for (budget, expected) in [(9, 1), (10, 10)] {
        let lab = Lab::new();
        let mut g = grant(&lab, &researcher, JUDGE);
        g["generations"] = json!(1);
        g["width"] = json!(2);
        g["mutations"] = json!(2);
        g["maxRuns"] = json!(budget);
        lab.write("grant.json", &g.to_string());
        let result = lab.run(&["cycle", "--grant", "grant.json"], 0);
        let task = &result["task"];
        assert_eq!(task["cycle"]["runs"], expected);
        if budget == 9 {
            assert_eq!(task["cycle"]["state"], "budget");
            continue;
        }
        assert_eq!(task["best"], "w1");
        let c = &task["competitions"][0];
        assert_eq!(c["width"], 2);
        assert_eq!(c["mutations"], 2);
        let entries = c["history"][0]["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 3);
        for e in entries {
            let trials = &e["trials"];
            assert_eq!(trials[0]["candidates"], 2);
            assert_eq!(trials[1]["candidates"], 1);
            assert_eq!(trials[1]["replayOf"], trials[0]["attempts"][1]["run"]);
        }
    }
}

#[test]
fn live_research_never_makes_a_net_loss_the_shared_parent() {
    let lab = Lab::new();
    let j = JUDGE.replace(
        "first='B' in s, second='BC' in s",
        "first=s=='base', second=s!='base', third=s=='base', fourth=s=='base'",
    );
    let mut g = grant(&lab, AGENT, &j);
    g["retainResearch"] = json!(true);
    g["generations"] = json!(1);
    for group in ["training", "holdout"] {
        let cases = g[group]["cases"].as_array_mut().unwrap();
        for name in ["third", "fourth"] {
            let mut case = cases[1].clone();
            case["name"] = json!(name);
            case["inputs"]["id"] = json!(name);
            cases.push(case);
        }
    }
    lab.write("grant.json", &g.to_string());
    let report = lab.run(&["cycle", "--grant", "grant.json"], 0);
    let task = &report["task"];
    assert_eq!(task["versions"][0]["score"], 4);
    assert_eq!(task["cycle"]["runs"], 5);
    assert_eq!(task["best"], "w0");
    assert!(task["cycle"]["researchBase"].is_null() && report["researchFile"].is_null());
}

#[test]
fn live_research_keeps_the_verified_parent_on_equal_rank() {
    let lab = Lab::new();
    let j = JUDGE.replace("first='B' in s", "first=False");
    let researcher = AGENT.replace(
        "const x = generation===0",
        r#"if(ctx.target==="research") return [{note:"alternate",source:ctx.source.replace('"baseA"', '"baseAA"')}]
    const x = generation===0"#,
    );
    let mut g = grant(&lab, &researcher, &j);
    g["retainResearch"] = json!(true);
    lab.write("grant.json", &g.to_string());
    let report = lab.run(&["cycle", "--grant", "grant.json"], 0);
    let task = &report["task"];
    let first = &task["competitions"][1]["researchBase"];
    assert_eq!(first["measurements"][0]["run"], 2);
    assert!(task["cycle"]["runs"].as_u64().unwrap() > 5);
    assert_eq!(task["cycle"]["researchBase"], *first);
    assert_eq!(task["best"], "w0");
}

#[test]
fn live_research_never_inherits_a_one_off_gain_or_a_required_failure() {
    for marks in [
        "if replay: marks['second']=True",
        "marks['original']=False",
        "if replay: raise Exception('fail')",
    ] {
        let lab = Lab::new();
        let judge = JUDGE.replace(
            "print(json.dumps",
            &format!("replay=p.cwd().name in ('run-0003','run-0005')\nif s!='base':\n    {marks}\nprint(json.dumps"),
        );
        let mut g = grant(&lab, &stepping_stone(), &judge);
        g["generations"] = json!(1);
        g["retainResearch"] = json!(true);
        lab.write("grant.json", &g.to_string());
        let report = lab.run(&["cycle", "--grant", "grant.json"], 0);
        assert_eq!(report["task"]["best"], "w0");
        assert!(
            report["researchFile"].is_null() && report["task"]["cycle"]["researchBase"].is_null()
        );
    }
}

#[test]
fn baseline_pause_resume_is_bound_to_an_explicit_unchanged_grant() {
    use std::{thread, time::Duration};
    let lab = Lab::new();
    let mut g = grant(
        &lab,
        AGENT,
        &format!("import time\ntime.sleep(.25)\n{JUDGE}"),
    );
    g["maxRuns"] = json!(5);
    lab.write("grant.json", &g.to_string());
    let mut proc = Command::new(env!("CARGO_BIN_EXE_bp"))
        .current_dir(&lab.0)
        .env("BP_STUDIO_USER_DATA", &lab.0)
        .args(["evolve", "cycle", "worker.bp", "--grant", "grant.json"])
        .spawn()
        .unwrap();
    let dir = lab.0.join(".bps/evolution/worker.bp/task-default");
    for _ in 0..400 {
        if dir.join("run-0001").is_dir() {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
    lab.run(&["pause", "cycle"], 0);
    assert!(proc.wait().unwrap().success());
    let t = lab.run(&["tree"], 0);
    assert_eq!(t["task"]["cycle"]["state"], "paused");
    assert_eq!(t["task"]["cycle"]["runs"], 1);
    lab.write("grant.json", &format!("{g}\n"));
    lab.run(&["cycle", "--grant", "grant.json"], 1);
    lab.write("grant.json", &g.to_string());
    let t = lab.run(&["cycle", "--grant", "grant.json"], 0);
    assert_eq!(t["task"]["best"], "w1");
    assert_eq!(t["task"]["cycle"]["runs"], 5);
}

pub(super) const WORKER: &str = r#"export default workflow("授权测试", {
  outputs: { result: "Text" }
}, (bp, input) => {
  const field = bp.text("工作文本", { id: "field", text: "base" })
  return { result: field.text }
})
"#;
const AGENT: &str = r#"export default workflow("研究员", {
  inputs:{ context:"JSON" }, outputs:{ proposals:"JSON" }
}, (bp,input)=>{
  const plan=bp.transform("研究",{ctx:input.context},({ctx})=>{
    const generation = 0
    if(ctx.mode==="evolveResearcher") return [{note:"迭代",source:ctx.source.replace("const generation = "+generation,"const generation = "+(generation+1))}]
    const x = generation===0 ? "A" : generation===1 ? "B" : "BC"
    return [{note:"试跑",source:ctx.seedSource.replace('"base"', '"base'+x+'"')}]
  })
  return {proposals:plan.json}
})
"#;
pub(super) const JUDGE: &str = r#"import json, pathlib
p=pathlib.Path
report=json.loads(p('report.json').read_text(encoding='utf8'))
s=report['workflowOutputs']['result']
assert report['ok'] and p('candidate.bp').is_file()
marks=dict(original=s.startswith('base'), first='B' in s, second='BC' in s)
print(json.dumps(dict(training=marks,holdout=marks,feedback="next")))
"#;
pub(super) fn grant(l: &Lab, r: &str, j: &str) -> Value {
    l.write("worker.bp", WORKER);
    l.write("r.bp", r);
    l.write("judge.py", j);
    let cmd = if cfg!(windows) { "python" } else { "python3" };
    let python = Command::new(cmd)
        .args(["-c", "import sys;print(sys.executable)"])
        .output()
        .unwrap();
    let suite = |group: &str| {
        let cases=["original","first","second"].map(|name|
        json!({"name":name,"required":name=="original","inputs":{"id":name,"partition":group},"expect":{"outputs":{"pass":true}}}));
        json!({"cases":cases})
    };
    let g = json!({"seedSha256":sha256_hex(WORKER),"editableNode":"field","suffixPattern":"[A-Z]+","maxBytes":32,
        "judge":l.0.join("judge.py"),"judgeSha256":sha256_hex(j),"researcher":l.0.join("r.bp"),"researcherSha256":sha256_hex(r),
        "interpreter":String::from_utf8(python.stdout).unwrap().trim(),"goal":"保留旧功能","training":suite("train"),
        "holdout":suite("hold"),"maxRuns":9,"timeoutMs":15000,"generations":2,"patience":2,"rounds":1,"repeats":2,"maxRequests":4});
    l.write("grant.json", &g.to_string());
    g
}

fn graph_grant(lab: &Lab, researcher: &str) -> Value {
    let mut g = grant(lab, researcher, JUDGE);
    g["editScope"] = json!("blueprint");
    for key in ["editableNode", "suffixPattern", "maxBytes"] {
        g.as_object_mut().unwrap().remove(key);
    }
    lab.write("grant.json", &g.to_string());
    g
}

#[test]
fn full_researcher_in_cycle_gets_project_files_and_trial_information() {
    let lab = Lab::new();
    let agent = AGENT.replace(
        "const plan=",
        r#"bp.writeJson("查看试跑", {path:"study.json",document:input.context})
  const plan="#,
    );
    let mut g = grant(&lab, &agent, JUDGE);
    g["generations"] = json!(1);
    lab.write("grant.json", &g.to_string());
    let result = lab.run(&["cycle", "--grant", "grant.json", "--full-researcher"], 0);
    assert_eq!(result["task"]["best"], "w1");
    let context: Value =
        serde_json::from_slice(&fs::read(lab.0.join("study.json")).unwrap()).unwrap();
    assert_eq!(context["editScope"]["mode"], "text");
    assert!(std::path::Path::new(context["resultDir"].as_str().unwrap()).is_dir());
    lab.run(&["cycle", "--grant", "grant.json"], 1);
}

#[test]
fn successor_cycle_replays_the_pinned_winner_under_its_own_grant() {
    let lab = Lab::new();
    let mut g = grant(&lab, AGENT, JUDGE);
    g["generations"] = json!(1);
    lab.write("grant.json", &g.to_string());
    let result = lab.run(&["cycle", "--grant", "grant.json"], 0);
    assert_eq!(result["task"]["best"], "w1");
    let winner = fs::read_to_string(result["bestFile"].as_str().unwrap()).unwrap();
    let signature = sha256_hex(&winner);
    let path = lab.0.join(".bps/evolution/worker.bp");
    let original = fs::read(path.join("task-default/task.json")).unwrap();
    let args = ["cycle", "--grant", "grant.json", "--task", "feedback"];
    g["startFrom"] = json!({"task":"default","workerSha256":sha256_hex(WORKER)});
    lab.write("grant.json", &g.to_string());
    lab.run(&args, 1);
    g["startFrom"]["workerSha256"] = json!(signature);
    g["suffixPattern"] = json!("A+");
    lab.write("grant.json", &g.to_string());
    lab.run(&args, 1);
    assert!(!path.join("task-feedback/run-0001").exists());
    g["suffixPattern"] = json!("[A-Z]+");
    g["maxRuns"] = json!(1);
    g["goal"] = json!("new observations");
    lab.write("grant.json", &g.to_string());
    let next = lab.run(&args, 0);
    assert_eq!(next["task"]["cycle"]["startFrom"], g["startFrom"]);
    assert_eq!(next["task"]["versions"][0]["digest"], signature);
    assert_eq!(next["task"]["cycle"]["runs"], 1);
    assert!(path.join("task-feedback/run-0001/evidence.json").is_file());
    assert_eq!(
        fs::read_to_string(path.join("task-feedback/run-0001/candidate.bp")).unwrap(),
        winner
    );
    assert_eq!(
        fs::read(path.join("task-default/task.json")).unwrap(),
        original
    );
    assert_eq!(fs::read_to_string(lab.0.join("worker.bp")).unwrap(), WORKER);
}

#[test]
fn live_verification_replays_frozen_bytes_and_inherits_the_verified_worker() {
    let lab = Lab::new();
    // Each call would produce a different .bp. Generation 2 can improve only
    // if it sees the promoted source and completed training observations.
    let r = AGENT.replace("const x = generation===0 ? \"A\" : generation===1 ? \"B\" : \"BC\"",
        r#"const x = ctx.source.includes('"baseB') && ctx.previous && JSON.stringify(ctx.previous).includes('next') ? "BC" : "B""#)
        .replace("ctx.seedSource.replace", "('// ' + Math.random() + '\\n' + ctx.seedSource).replace");
    graph_grant(&lab, &r);
    let result = lab.run(&["cycle", "--grant", "grant.json"], 0);
    let task = &result["task"];
    assert_eq!(task["best"], "w2", "{task}");
    assert_eq!(task["competitions"][1]["parent"], "w1");
    let root = lab.0.join(".bps/evolution/worker.bp/task-default");
    for c in task["competitions"].as_array().unwrap() {
        for entry in c["history"][0]["entries"].as_array().unwrap() {
            let trials = &entry["trials"];
            let a = trials[0]["finalistRun"].as_u64().unwrap();
            let b = trials[1]["finalistRun"].as_u64().unwrap();
            assert_ne!(a, b);
            assert_eq!(trials[1]["replayOf"], a);
            assert_eq!(trials[1]["requests"], 0);
            let source = |i| fs::read(root.join(format!("run-{i:04}/candidate.bp"))).unwrap();
            assert_eq!(source(a), source(b));
            assert!(root.join(format!("run-{b:04}/evidence.json")).exists());
        }
    }
    assert_eq!(lab.run(&["tree"], 0)["task"]["best"], "w2");
}

#[test]
fn replay_requires_common_gains_and_never_reuses_the_first_measurement() {
    for scenario in [
        "if replay: marks['original']=False",
        "if replay: marks['first']=False; marks['second']=True",
        "if replay: raise ValueError('failed validation')",
        "if replay: held['original']=False",
    ] {
        let lab = Lab::new();
        let j = JUDGE.replace("print(json.dumps", &format!(
            "replay=p.cwd().name in ('run-0003','run-0005')\nheld=marks.copy()\n{scenario}\nprint(json.dumps"
        )).replace("holdout=marks","holdout=held");
        let mut g = grant(&lab, &AGENT.replace("? \"A\"", "? \"B\""), &j);
        g["generations"] = json!(1);
        lab.write("grant.json", &g.to_string());
        let t = lab.run(&["cycle", "--grant", "grant.json"], 0);
        assert_eq!(t["task"]["best"], "w0", "{scenario}");
        assert_eq!(t["task"]["cycle"]["runs"], 5);
        for e in t["task"]["competitions"][0]["history"][0]["entries"]
            .as_array()
            .unwrap()
        {
            assert_eq!(e["summary"]["eligible"], false, "{scenario}");
        }
    }
}

#[test]
fn graph_trials_rewire_and_replace_nodes_across_generations() {
    let lab = Lab::new();
    let agent = AGENT.replace(
        r#"ctx.seedSource.replace('"base"', '"base'+x+'"')"#,
        r#"ctx.seedSource.replace('const field = bp.text("工作文本", { id: "field", text: "base" })','const revised = bp.text("研究员节点", { id: "revised", text: "base'+x+'" })').replace("result: field.text","result: revised.text")"#,
    );
    assert_ne!(agent, AGENT);
    graph_grant(&lab, &agent);
    let result = lab.run(&["cycle", "--grant", "grant.json"], 0);
    assert_eq!(result["task"]["cycle"]["state"], "perfect", "{result}");
    assert_eq!(result["task"]["best"], "w2");
    let source = fs::read_to_string(result["bestFile"].as_str().unwrap()).unwrap();
    assert!(source.contains("result: revised.text") && !source.contains("const field"));
    assert_eq!(fs::read_to_string(lab.0.join("worker.bp")).unwrap(), WORKER);
}

#[test]
fn live_incumbent_can_test_changes_when_no_challenger_registers() {
    let lab = Lab::new();
    let mut lines: Vec<_> = AGENT.lines().collect();
    let revision = lines
        .iter_mut()
        .find(|line| line.contains("evolveResearcher"))
        .unwrap();
    *revision = r#"    if(ctx.mode==="evolveResearcher") return []"#;
    let mut g = graph_grant(&lab, &lines.join("\n").replace(r#"? "A""#, r#"? "BC""#));
    g["generations"] = json!(1);
    lab.write("grant.json", &g.to_string());
    let result = lab.run(&["cycle", "--grant", "grant.json"], 0);
    assert_eq!(result["task"]["cycle"]["runs"], 3);
    assert_eq!(result["task"]["best"], "w1");
    assert_eq!(result["task"]["champion"], "r0");
    let generation = &result["task"]["competitions"][0]["history"][0];
    assert_eq!(generation["participants"], json!(["r0"]));
    assert!(generation["skipped"][0]
        .as_str()
        .unwrap()
        .contains("未注册挑战者"));
    assert_eq!(lab.run(&["tree"], 0)["task"]["best"], "w1");
}

#[test]
fn trial_json_grant_checks_resolved_dynamic_paths_in_the_worker() {
    for (name, allowed) in [
        ("ok.json", true),
        ("../other.json", false),
        ("bad.txt", false),
    ] {
        let lab = Lab::new();
        let insertion = r#"ctx.seedSource.replace("return { result:", 'const filename=bp.text("路径", {id:"filename", text:"outputs/NAME"})\n  bp.writeJson("保存", {id:"save",path:filename.text,document:{value:1}})\n  return { result:').replace"#.replace("NAME",name);
        let agent = AGENT.replace("ctx.seedSource.replace", &insertion);
        let mut g = graph_grant(&lab, &agent);
        g["trialJson"] = json!(true);
        g["generations"] = json!(1);
        lab.write("grant.json", &g.to_string());
        let result = lab.run(&["cycle", "--grant", "grant.json"], 0);
        let dir = lab.0.join(".bps/evolution/worker.bp/task-default/run-0002");
        assert!(dir.join("outputs").is_dir(), "{result}");
        assert_eq!(dir.join("outputs").join(name).exists(), allowed, "{result}");
        if allowed {
            assert!(dir.join("evidence.json").is_file(), "{result}");
        } else {
            assert!(
                fs::read_to_string(dir.join("failure.txt"))
                    .unwrap()
                    .contains("outputs"),
                "{result}"
            );
        }
    }
}

#[test]
fn trial_exec_routes_only_granted_commands_inside_the_trial_outputs() {
    let lab = Lab::new();
    let python = graph_grant(&lab, AGENT)["interpreter"]
        .as_str()
        .unwrap()
        .to_string();
    let sha = Command::new(&python).args(["-c","import hashlib,sys;print(hashlib.sha256(open(sys.executable,'rb').read()).hexdigest())"]).output().unwrap();
    let hash = String::from_utf8(sha.stdout).unwrap().trim().to_owned();
    let launcher = r#"import sys,pathlib
folder,program,*args=sys.argv[1:]
assert pathlib.Path(folder).name=='outputs'
assert pathlib.Path(program).resolve()==pathlib.Path(sys.executable).resolve()
assert args==['trial','one','two']
(pathlib.Path(folder)/'routed.txt').write_text('ok')
"#;
    lab.write("launcher.py", launcher);
    let path = lab.0.join("launcher.py");
    for (id, command, cwd) in [
        ("valid", python.as_str(), "outputs"),
        ("outside", python.as_str(), "."),
        ("unknown", "not-an-interpreter", "outputs"),
    ] {
        let insertion = r#"ctx.seedSource.replace("const field", 'const where = bp.text("dir",{id:"where",text:"DIR"})\n  bp.exec("trial",{id:"try",command:"PROGRAM",args:"trial one two",cwd:where.text})\n  const field').replace"#.replace("DIR",cwd).replace("PROGRAM",&command.replace('\\',"/"));
        let agent = AGENT.replace("ctx.seedSource.replace", &insertion);
        let mut g = graph_grant(&lab, &agent);
        g["generations"] = json!(1);
        g["trialExec"] = json!({"executable":python,"args":["-I","-B",path],"programs":[python]});
        let args = ["cycle", "--grant", "grant.json", "--task", id];
        lab.write("grant.json", &g.to_string());
        lab.run(&args, 1);
        g["dependencies"] =
            json!({python.clone():hash,path.to_str().unwrap():sha256_hex(launcher)});
        lab.write("grant.json", &g.to_string());
        let report = lab.run(&args, 0);
        let dir = lab
            .0
            .join(format!(".bps/evolution/worker.bp/task-{id}/run-0002"));
        let routed = dir.join("outputs/routed.txt");
        match id {
            "valid" => {
                assert!(routed.exists(), "{report}");
                assert_eq!(fs::read_to_string(routed).unwrap(), "ok");
                assert!(dir.join("evidence.json").exists());
            }
            "outside" => {
                assert!(!routed.exists());
                assert!(fs::read_to_string(dir.join("failure.txt"))
                    .unwrap()
                    .contains("outputs"));
            }
            _ => assert_eq!(report["task"]["cycle"]["runs"], 1, "{report}"),
        }
    }
}

#[test]
fn graph_grants_are_explicit_and_cannot_introduce_host_operations() {
    let lab = Lab::new();
    let r = AGENT.replace(
        "ctx.seedSource.replace",
        r#"ctx.seedSource.replace("const field", 'bp.exec("unexpected", { id: "other", command:"not-a-program" })\n  const field').replace"#,
    );
    let mut g = graph_grant(&lab, &r);
    g["editableNode"] = json!("field");
    lab.write("grant.json", &g.to_string());
    lab.run(&["cycle", "--grant", "grant.json"], 1);
    graph_grant(&lab, &r);
    let result = lab.run(&["cycle", "--grant", "grant.json"], 0);
    assert_eq!(result["task"]["cycle"]["runs"], 1);
    assert_eq!(result["task"]["best"], "w0");
    let trial = &result["task"]["competitions"][0]["history"][0]["entries"][0]["trials"][0];
    assert!(
        trial["skipped"][0].as_str().unwrap().contains("宿主操作"),
        "{trial}"
    );
}

#[test]
fn continuous_real_trials_select_worker_and_researcher_and_rebase() {
    let lab = Lab::new();
    grant(&lab, AGENT, JUDGE);
    let result = lab.run(&["cycle", "--grant", "grant.json"], 0);
    let task = &result["task"];
    assert_eq!(task["cycle"]["state"], "perfect", "{task}");
    // The new incumbent proposes the already promoted source twice in
    // generation 2. Both duplicates are rejected before launching a worker.
    assert_eq!(task["cycle"]["runs"], 7);
    assert_eq!(
        task["competitions"][1]["history"][0]["entries"][0]["trials"][0]["candidates"],
        0
    );
    assert_eq!(task["best"], "w2");
    assert_eq!(task["champion"], "r2");
    assert!(result["bestFile"]
        .as_str()
        .unwrap()
        .ends_with("candidate.bp"));
    assert_eq!(task["competitions"][1]["parent"], "w1");
    assert_eq!(task["competitions"][1]["history"][0]["incumbent"], "r1");
    assert_eq!(fs::read_to_string(lab.0.join("worker.bp")).unwrap(), WORKER);
    assert!(fs::read_to_string(result["bestFile"].as_str().unwrap())
        .unwrap()
        .contains("baseBC"));
    assert_eq!(lab.run(&["tree"], 0)["task"]["best"], "w2");
    lab.run(&["explore"], 1);
    lab.run(&["cycle", "--grant", "grant.json"], 1);
}

#[test]
fn unauthorized_changes_never_reach_runner_and_locked_files_fail_closed() {
    let lab = Lab::new();
    let r = AGENT.replace(
        "ctx.seedSource.replace",
        "ctx.seedSource.replace('工作文本','另一节点').replace",
    );
    let mut g = grant(&lab, &r, JUDGE);
    g["generations"] = json!(1);
    lab.write("grant.json", &g.to_string());
    lab.write("judge.py", "raise RuntimeError()");
    lab.run(&["cycle", "--grant", "grant.json"], 1);
    lab.write("judge.py", JUDGE);
    let t = lab.run(&["cycle", "--grant", "grant.json"], 0);
    assert_eq!(t["task"]["best"], "w0");
    assert_eq!(t["task"]["cycle"]["runs"], 1);
    for e in t["task"]["competitions"][0]["history"][0]["entries"]
        .as_array()
        .unwrap()
    {
        for trial in e["trials"].as_array().unwrap() {
            assert_eq!(trial["candidates"], 0)
        }
    }
}

#[test]
fn no_promotion_on_training_only_gain_or_insufficient_budget() {
    for budget in [4, 5] {
        let lab = Lab::new();
        let mut g = grant(
            &lab,
            AGENT,
            &JUDGE.replace(
                "holdout=marks",
                "holdout=dict(original=True,first=False,second=False)",
            ),
        );
        g["maxRuns"] = json!(budget);
        lab.write("grant.json", &g.to_string());
        let result = lab.run(&["cycle", "--grant", "grant.json"], 0);
        let t = &result["task"];
        assert_eq!(t["best"], "w0");
        assert_eq!(t["cycle"]["state"], "budget");
        assert_eq!(t["cycle"]["runs"], if budget == 4 { 1 } else { 5 });
    }
}

#[test]
fn live_error_reaches_next_proposal_and_record_without_leaking_paths() {
    let lab = Lab::new();
    let insertion = r#"if(ctx.round===1) return [{note:"bad path",source:ctx.seedSource.replace("const field",'bp.writeJson("trial",{id:"bad",path:"outside.json",document:{value:1}})\n  const field')}]
    const x = ctx.workerMemories===false && ctx.feedback.w1.error.includes("bad") &&
      ctx.recent[0].error.includes("outputs") ? "BC" : "A""#;
    let r = AGENT.replace(
        r#"const x = generation===0 ? "A" : generation===1 ? "B" : "BC""#,
        insertion,
    );
    let mut g = graph_grant(&lab, &r);
    g["trialJson"] = json!(true);
    g["trialJsUsesWorkerTimeout"] = json!(true);
    g["rounds"] = json!(2);
    g["generations"] = json!(1);
    lab.write("grant.json", &g.to_string());
    let result = lab.run(&["cycle", "--grant", "grant.json"], 0);
    let entries = result["task"]["competitions"][0]["history"][0]["entries"]
        .as_array()
        .unwrap();
    assert_eq!(result["task"]["cycle"]["state"], "perfect", "{entries:?}");
    for e in entries {
        let attempts = e["trials"][0]["attempts"].as_array().unwrap();
        let feedback = attempts[0]["feedback"].as_str().unwrap();
        assert!(
            feedback.contains("bad")
                && feedback.contains("outputs")
                && !feedback.contains("bp-evo-"),
            "{feedback}"
        );
        assert_eq!(attempts[1]["score"], 3);
    }
}
