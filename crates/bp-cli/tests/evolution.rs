//! Run the shipping CLI so every trial uses the real isolated child entry point.
use serde_json::{json, Value};
use std::{fs, path::PathBuf, process::Command};

const SEED: &str = include_str!("../../../fixtures/evolution/worker.bp");
const SUITE: &str = include_str!("../../../fixtures/evolution/worker.bp-test.json");
const RESEARCHER: &str = include_str!("../../../fixtures/evolution/researcher.bp");

struct Lab(PathBuf);
impl Drop for Lab {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
impl Lab {
    fn new() -> Self {
        let lab = Self(std::env::temp_dir().join(format!("bp-evo-{}", uuid::Uuid::new_v4())));
        fs::create_dir(&lab.0).unwrap();
        lab.write("worker.bp", SEED);
        lab.write("suite.json", SUITE);
        lab.write("r.bp", RESEARCHER);
        lab
    }
    fn write(&self, path: &str, content: &str) {
        fs::write(self.0.join(path), content).unwrap();
    }
    fn run(&self, args: &[&str], code: i32) -> Value {
        let out = Command::new(env!("CARGO_BIN_EXE_bp"))
            .current_dir(&self.0)
            .env("BP_STUDIO_USER_DATA", &self.0)
            .env("CUSTOM_LLM_API_KEY", "test-only-provider-key")
            .args(["evolve", args[0], "worker.bp"])
            .args(&args[1..])
            .arg("--json")
            .output()
            .unwrap();
        assert_eq!(
            out.status.code(),
            Some(code),
            "{args:?} stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        if code == 1 {
            return Value::Null;
        }
        serde_json::from_slice(&out.stdout).unwrap()
    }
    fn init(&self) -> Value {
        self.run(&["init", "--suite", "suite.json", "--budget", "6"], 0)
    }
}

mod agent_http;
mod competition;
mod cycle;

#[test]
fn autonomous_search_pauses_between_rounds_and_resumes_from_the_best() {
    use std::{process::Stdio, thread, time::Duration};
    let lab = Lab::new();
    let baseline = lab.init();
    let manifest =
        PathBuf::from(baseline["bestFile"].as_str().unwrap()).with_file_name("task.json");
    lab.write(
        "r.bp",
        &RESEARCHER.replace("const plan =", "bp.delay({ms:600})\n  const plan ="),
    );
    lab.run(&["submit", "r.bp", "--role", "researcher"], 0);
    for (arg, val) in [
        ("--width", "5"),
        ("--rounds", "33"),
        ("--patience", "0"),
        ("--max-requests", "4097"),
    ] {
        lab.run(&["explore", "--researcher", "r0", arg, val], 1);
    }
    let child = Command::new(env!("CARGO_BIN_EXE_bp"))
        .current_dir(&lab.0)
        .args([
            "evolve",
            "explore",
            "worker.bp",
            "--researcher",
            "r0",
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
    let reply = lab.run(&["pause", "x0"], 0);
    assert_eq!(reply["pauseRequested"], true);
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let first: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(first["task"]["best"], "w1");
    assert_eq!(first["task"]["explorations"][0]["state"], "paused");
    lab.run(&["pause", "x0"], 1);
    let report = lab.run(&["resume", "x0"], 0);
    let run = &report["task"]["explorations"][0];
    assert_eq!(run["state"], "perfect");
    assert_eq!(run["history"][1]["parent"], "w1");
    assert_eq!(run["history"][1]["bestAfter"], "w3");
    assert_eq!(report["added"], json!(["w3"]));
    assert_eq!(report["task"]["best"], "w3");
    assert_eq!(
        report["task"]["suiteDigest"],
        baseline["task"]["suiteDigest"]
    );
    lab.run(&["resume", "x0"], 1);
}

#[test]
fn invalid_duplicate_and_disallowed_plans_do_not_block_valid_siblings_or_spend_versions() {
    let lab = Lab::new();
    lab.init();
    lab.write("r.bp",r#"export default workflow("混合提案",{inputs:{context:"JSON"},outputs:{proposals:"JSON"}},(bp,input)=>{
        const plan = bp.transform("提出方案",{c:input.context},({c})=>[
            {note:"修改用例", suite:{}},
            {note:"打开文件",source:c.source.replace("const value =", 'bp.readText({path:"worker.bp"})\n const value =')},
            {note:"重复",source:c.source},
            {note:"平分路线",source:c.source+" \n"}
        ])
        return {proposals:plan.json}
    })"#);
    lab.run(&["submit", "r.bp", "--role", "researcher"], 0);
    let report = lab.run(
        &[
            "explore",
            "--researcher",
            "r0",
            "--width",
            "4",
            "--patience",
            "2",
        ],
        0,
    );
    let run = &report["task"]["explorations"][0];
    assert_eq!(run["state"], "stalled");
    assert_eq!(run["history"][1]["parent"], "w1");
    assert_eq!(report["added"], json!(["w1", "w2"]));
    assert_eq!(report["remaining"], 3);
    assert_eq!(report["task"]["best"], "w0");
    let skipped = &run["history"][0]["skipped"];
    for (i, reason) in ["字段无效", "file.read", "已试验"].iter().enumerate() {
        assert!(skipped[i].as_str().unwrap().contains(reason), "{skipped}");
    }
    let report = lab.run(
        &[
            "explore",
            "--researcher",
            "r0",
            "--rounds",
            "1",
            "--width",
            "1",
        ],
        0,
    );
    assert_eq!(report["task"]["explorations"][1]["state"], "roundLimit");
    assert_eq!(report["added"], json!([]));
}

#[test]
fn independent_researcher_tree_branches_and_competes_with_current_best() {
    let lab = Lab::new();
    let initial = lab.init();
    assert_eq!(initial["task"]["versions"][0]["score"], 1);
    lab.run(&["init", "--suite", "suite.json"], 1);
    lab.write("suite.json", "{}"); // An edit to the original must not change the trial.
    lab.run(&["submit", "r.bp", "--role", "researcher"], 0);
    lab.run(
        &["submit", "r.bp", "--role", "researcher", "--parent", "w0"],
        1,
    );
    let registered = lab.run(
        &["submit", "r.bp", "--role", "researcher", "--parent", "r0"],
        0,
    );
    assert_eq!(registered["task"]["versions"][2]["parent"], "r0");
    lab.run(&["step", "--researcher", "w0"], 1);
    let report = lab.run(&["step", "--researcher", "r1"], 0);
    assert_eq!(report["added"], json!(["w1", "w2"]));
    assert_eq!(report["task"]["best"], "w1");
    let branch = &report["task"]["versions"][4];
    assert_eq!(branch["parent"], "w0");
    assert_eq!(branch["proposedBy"], "r1");
    assert_eq!(branch["comparedTo"], "w1");
    assert_eq!(branch["decision"], "regression");
    // A branch that regressed is still eligible as a future parent.
    let report = lab.run(&["step", "--researcher", "r0", "--parent", "w2"], 0);
    assert_eq!(report["task"]["best"], "w3");
    let winner = &report["task"]["versions"][5];
    assert_eq!(winner["parent"], "w2");
    assert_eq!(winner["score"], 4);
    assert_eq!(winner["decision"], "promoted");
    assert_eq!(winner["proposedBy"], "r0");
    lab.run(&["submit", "worker.bp", "--parent", "w0"], 0);
    lab.run(&["submit", "worker.bp"], 1);
    let tree = lab.run(&["tree"], 0);
    assert_eq!(tree["remaining"], 0);
    assert_eq!(tree["task"]["best"], "w3");
    assert_eq!(tree["task"]["suiteDigest"], initial["task"]["suiteDigest"]);
    assert_eq!(fs::read_to_string(lab.0.join("worker.bp")).unwrap(), SEED);
    lab.write("worker.bp", "changed after creation");
    assert_eq!(lab.run(&["source", "w0"], 0)["source"], SEED);
    assert_eq!(
        lab.run(&["source", "w3"], 0)["source"],
        fs::read_to_string(tree["bestFile"].as_str().unwrap()).unwrap()
    );
}

#[test]
fn rejects_dormant_io_agents_broken_code_changed_interfaces_and_timeouts() {
    let lab = Lab::new();
    lab.run(
        &["init", "--suite", "suite.json", "--timeout-ms", "1500"],
        0,
    );
    let hidden = r#"const hidden = subgraph("Hidden", {id:"hidden",inputs:{},outputs:{}}, (bp, input) => {
        const file = bp.readText("Read", {path:"worker.bp"})
        return {}
    })
    "#;
    for (candidate, decision, detail) in [
        (format!("{hidden}{SEED}"), "blocked", "file.read"),
        (
            SEED.replace(
                "const value =",
                "bp.agent({prompt:\"test\"})\n  const value =",
            ),
            "blocked",
            "ai.agent",
        ),
        ("invalid".into(), "blocked", ""),
        (SEED.replace("clean:", "other:"), "failed", "输入输出"),
        (
            SEED.replace("const value =", "bp.delay({ms:12000})\n  const value ="),
            "timeout",
            "1500",
        ),
    ] {
        lab.write("bad.bp", &candidate);
        let tree = lab.run(&["submit", "bad.bp"], 2);
        let v = tree["task"]["versions"].as_array().unwrap().last().unwrap();
        assert_eq!(v["decision"], decision, "{v}");
        assert!(v["error"].as_str().unwrap().contains(detail), "{v}");
        assert_eq!(tree["task"]["best"], "w0");
    }
    lab.run(&["submit", "worker.bp", "--parent", "w1"], 1);
    let result = lab.run(&["submit", "worker.bp"], 0);
    assert_eq!(result["task"]["versions"][6]["decision"], "retained");
}

#[test]
fn three_explicit_contexts_start_from_the_same_snapshot_in_every_case_and_branch() {
    let lab = Lab::new();
    // A pure transform stands in for three agents. No provider, file or live
    // session is available to this trial. A local mutation must never leak.
    let worker = SEED.replace("text: \"Text\"", "text: \"JSON\"").replace(
        "text.trim()",
        r#"{
          text.rig.messages.push("local")
          return [text.rig, text.pose, text.review].map(x => x.messages.length).join(",")
        }"#,
    );
    lab.write("worker.bp", &worker);
    let history = json!({
        "rig":{"messages":["start"]},
        "pose":{"messages":[]},
        "review":{"messages":["a","b","c"]}
    });
    let case = |name: &str| {
        json!({
            "name": name, "required": true, "inputs":{"text":history},
            "expect":{"outputs":{"clean":"2,0,3"}}
        })
    };
    let suite = json!({"cases":[case("first"),case("repeat")]});
    lab.write("suite.json", &suite.to_string());
    let first = lab.init();
    for _ in 0..2 {
        let report = lab.run(&["submit", "worker.bp", "--parent", "w0"], 0);
        let task = &report["task"];
        assert_eq!(task["suiteDigest"], first["task"]["suiteDigest"]);
        assert_eq!(task["suite"]["cases"][0]["inputs"]["text"], history);
        assert_eq!(
            task["versions"].as_array().unwrap().last().unwrap()["score"],
            2
        );
    }
}

#[test]
fn fails_closed_on_invalid_baseline_and_changed_archives() {
    let lab = Lab::new();
    lab.run(&["tree", "--task", "../bad"], 1);
    lab.write("wrong.json", &SUITE.replace("  hello  ", "x"));
    lab.run(&["init", "--suite", "wrong.json"], 1);
    lab.run(&["tree"], 1);
    let tree = lab.init();
    let source = PathBuf::from(tree["bestFile"].as_str().unwrap());
    let manifest = source.parent().unwrap().join("task.json");
    let original = fs::read(&manifest).unwrap();
    fs::write(source, "changed").unwrap();
    lab.run(&["submit", "r.bp", "--role", "researcher"], 1);
    assert_eq!(fs::read(&manifest).unwrap(), original);
    let mut task = tree["task"].clone();
    task["suite"]["cases"][0]["inputs"]["text"] = json!("replaced");
    fs::write(&manifest, task.to_string()).unwrap();
    lab.run(&["source", "w0"], 1);
}
