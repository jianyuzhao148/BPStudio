use super::*;

const SELF: &str = include_str!("../../../../fixtures/evolution/self-researcher.bp");
const HOLDOUT: &str = include_str!("../../../../fixtures/evolution/worker.holdout.json");

#[test]
fn full_researcher_can_revise_itself_and_evaluate_its_successors() {
    let lab = Lab::new();
    lab.init();
    lab.write("holdout.json", HOLDOUT);
    lab.write(
        "r.bp",
        &SELF.replace(
            "const plan =",
            r#"bp.readJson("查看输入", {path: "suite.json"})
  const plan ="#,
        ),
    );
    lab.run(
        &[
            "submit",
            "r.bp",
            "--role",
            "researcher",
            "--full-researcher",
        ],
        0,
    );
    let report = lab.run(
        &[
            "compete",
            "--researchers",
            "r0",
            "--holdout",
            "holdout.json",
            "--rounds",
            "1",
            "--full-researcher",
        ],
        0,
    );
    assert_eq!(report["task"]["champion"], "r2");
    assert_eq!(lab.run(&["tree"], 0)["task"]["best"], "w0");
}

#[test]
fn a_larger_gain_cannot_replace_a_researcher_while_losing_a_verified_case() {
    let lab = Lab::new();
    prepare(
        &lab,
        &SELF.replace("const breadth = 0", "const breadth = 1"),
    );
    lab.write(
        "other.bp",
        &SELF
            .replace("const breadth = 0", "const breadth = 2")
            .replace(
                r#"g, " ").toLowerCase()"#,
                r#"g, " ").replace(/^[A-Z][a-z]* [A-Z]+$/, s => s.toLowerCase())"#,
            ),
    );
    lab.run(
        &[
            "submit",
            "other.bp",
            "--role",
            "researcher",
            "--parent",
            "r0",
        ],
        0,
    );
    let result = lab.run(
        &[
            "compete",
            "--researchers",
            "r0,r1",
            "--holdout",
            "holdout.json",
            "--mutations",
            "0",
            "--generations",
            "1",
            "--rounds",
            "1",
            "--width",
            "1",
        ],
        0,
    );
    let g = &result["task"]["competitions"][0]["history"][0];
    assert_eq!(g["entries"][0]["summary"]["verifiedGain"], 1);
    assert_eq!(g["entries"][1]["summary"]["verifiedGain"], 2);
    assert_eq!(g["winner"], "r0");
}
fn prepare(lab: &Lab, r: &str) -> PathBuf {
    let report = lab.init();
    lab.write("holdout.json", HOLDOUT);
    lab.write("r.bp", r);
    lab.run(&["submit", "r.bp", "--role", "researcher"], 0);
    PathBuf::from(report["bestFile"].as_str().unwrap()).with_file_name("task.json")
}

#[test]
fn self_evolution_resumes_across_processes_and_only_promotes_researchers() {
    use std::{process::Stdio, thread, time::Duration};
    let lab = Lab::new();
    let manifest = prepare(
        &lab,
        &SELF.replace("const plan =", "bp.delay({ms:160})\n  const plan ="),
    );
    let child = Command::new(env!("CARGO_BIN_EXE_bp"))
        .current_dir(&lab.0)
        .args([
            "evolve",
            "compete",
            "worker.bp",
            "--researchers",
            "r0",
            "--holdout",
            "holdout.json",
            "--rounds",
            "1",
            "--json",
        ])
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    for _ in 0..300 {
        if fs::read_to_string(&manifest)
            .unwrap()
            .contains("\"running\"")
        {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(lab.run(&["pause", "c0"], 0)["pauseRequested"], true);
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let first: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(first["task"]["competitions"][0]["state"], "paused");
    assert_eq!(first["task"]["champion"], "r1");
    lab.write("holdout.json", "{}");
    let result = lab.run(&["resume", "c0"], 0);
    let task = &result["task"];
    let c = &task["competitions"][0];
    assert_eq!(task["champion"], "r2");
    assert_eq!(task["best"], "w0");
    assert_eq!(c["history"][1]["incumbent"], "r1");
    assert_eq!(c["history"][1]["winner"], "r2");
    assert_eq!(c["history"][1]["entries"][2]["summary"]["verifiedGain"], 3);
    assert_eq!(task["versions"][3]["parent"], "r1");
    assert_eq!(task["versions"][3]["proposedBy"], "r1");
    assert_eq!(task["versions"].as_array().unwrap().len(), 4);
    assert_eq!(result["remaining"], 3);
    assert_eq!(task["explorations"], json!([]));
    lab.run(&["resume", "c0"], 1);
    let report = lab.run(&["explore"], 0);
    assert_eq!(report["task"]["versions"][4]["proposedBy"], "r2");
    assert_eq!(report["task"]["versions"][4]["score"], 4);
    let mut tampered = report["task"].clone();
    tampered["champion"] = json!("r0");
    fs::write(&manifest, tampered.to_string()).unwrap();
    lab.run(&["tree"], 1);
    let mut tampered = report["task"].clone();
    tampered["competitions"][0]["history"][0]["entries"][0]["summary"]["verifiedGain"] = json!(4);
    fs::write(manifest, tampered.to_string()).unwrap();
    lab.run(&["tree"], 1);
}

#[test]
fn rejects_unfair_setups_and_prefers_distinct_reproducible_routes_on_equal_scores() {
    let lab = Lab::new();
    prepare(
        &lab,
        &SELF.replace("const breadth = 0", "const breadth = 2"),
    );
    lab.write("alt.bp", RESEARCHER);
    lab.run(
        &["submit", "alt.bp", "--role", "researcher", "--parent", "r0"],
        0,
    );
    lab.run(&["compete", "--researchers", "r0,r1"], 1);
    lab.run(
        &[
            "compete",
            "--researchers",
            "r0,r1",
            "--holdout",
            "suite.json",
        ],
        1,
    );
    for (arg, bad) in [
        ("--generations", "0"),
        ("--repeats", "1"),
        ("--mutations", "4"),
        ("--parent", "r0"),
        ("--max-requests", "0"),
    ] {
        lab.run(
            &[
                "compete",
                "--researchers",
                "r0,r1",
                "--holdout",
                "holdout.json",
                arg,
                bad,
            ],
            1,
        );
    }
    lab.run(
        &[
            "compete",
            "--researchers",
            "r0,r0",
            "--holdout",
            "holdout.json",
        ],
        1,
    );
    let result = lab.run(
        &[
            "compete",
            "--researchers",
            "r0,r1",
            "--holdout",
            "holdout.json",
            "--mutations",
            "0",
            "--generations",
            "1",
        ],
        0,
    );
    let g = &result["task"]["competitions"][0]["history"][0];
    assert_eq!(g["entries"][0]["summary"]["verifiedGain"], 3);
    assert_eq!(g["entries"][1]["summary"]["verifiedGain"], 3);
    assert_eq!(g["entries"][0]["summary"]["routes"], 1);
    assert_eq!(g["entries"][1]["summary"]["routes"], 3);
    assert_eq!(g["winner"], "r1");
    lab.write("holdout.json", &HOLDOUT.replace("RIVER", "STREAM"));
    lab.run(
        &[
            "compete",
            "--researchers",
            "r0",
            "--holdout",
            "holdout.json",
        ],
        1,
    );
    let report = lab.run(
        &[
            "compete",
            "--researchers",
            "r0",
            "--mutations",
            "0",
            "--generations",
            "1",
        ],
        0,
    );
    assert_eq!(
        report["task"]["competitions"][1]["roster"],
        json!(["r1", "r0"])
    );
    assert_eq!(report["task"]["champion"], "r1");
}

#[test]
fn training_only_improvements_and_invalid_revisions_cannot_take_over() {
    let lab = Lab::new();
    prepare(
        &lab,
        r#"export default workflow("竞赛",{inputs:{context:"JSON"},outputs:{proposals:"JSON"}},(bp,input)=>{
        const p=bp.transform("无效自改",{ctx:input.context},({ctx})=>ctx.mode==="evolveResearcher"?
            [{note:"修改规则",budget:500},{note:"越权",source:ctx.source.replace("const p=",'bp.readText({path:"worker.bp"})\n const p=')}]:[])
        return {proposals:p.json}
    })"#,
    );
    lab.write("alt.bp",r#"export default workflow("窄策略",{inputs:{context:"JSON"},outputs:{proposals:"JSON"}},(bp,input)=>{
        const p=bp.transform("仅处理首字母大写",{ctx:input.context},({ctx})=>[
            {note:"首字母",source:ctx.source.replace("text.trim()", "text.trim().replace(/^[A-Z][a-z]+$/,s=>s.toLowerCase())")}
        ])
        return {proposals:p.json}
    })"#);
    lab.run(
        &["submit", "alt.bp", "--role", "researcher", "--parent", "r0"],
        0,
    );
    let result = lab.run(
        &[
            "compete",
            "--researchers",
            "r0,r1",
            "--holdout",
            "holdout.json",
            "--mutations",
            "2",
            "--generations",
            "1",
            "--rounds",
            "1",
        ],
        0,
    );
    let g = &result["task"]["competitions"][0]["history"][0];
    assert_eq!(g["skipped"].as_array().unwrap().len(), 2);
    assert_eq!(result["added"], json!([]));
    assert_eq!(g["entries"][1]["summary"]["minTrainGain"], 1);
    assert_eq!(g["entries"][1]["summary"]["verifiedGain"], 0);
    assert_eq!(result["task"]["champion"], "r0");
}
