use super::*;

mod bootstrap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;

const AGENTS: &str = include_str!("../../../../fixtures/evolution/agents.bp");
const CASES: &str = include_str!("../../../../fixtures/evolution/agents.bp-test.json");
const EXPLORER: &str = include_str!("../../../../fixtures/evolution/explorer.bp");

#[test]
fn full_researcher_uses_real_workspace_and_agent_tools_without_granting_workers_access() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    lab.write("worker.bp", SEED);
    lab.write("suite.json", SUITE);
    lab.write("probe.json", r#"{"marker":"FULL_TEST_INPUT"}"#);
    let read = r#"const config = bp.readJson("读取项目", { path: "probe.json" })"#;
    lab.write("r.bp", &RESEARCHER.replace("const plan =", &format!(r#"{read}
  bp.agent("研究", {{ id: "principal", provider: "custom", agentId: "inline", systemPrompt: "FULL_ONLY", blueprintTools: "workspace", prompt: "检查工具", context: config.document }})
  const plan ="#)));
    lab.init();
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
    assert!(server.requests.lock().unwrap().is_empty());
    lab.run(
        &[
            "remember",
            "r0",
            "--node",
            "principal",
            "--text",
            "FULL_RESEARCH_NOTE",
            "--full-researcher",
        ],
        0,
    );
    let step = lab.run(&["step", "--researcher", "r1", "--full-researcher"], 0);
    assert_eq!(step["task"]["best"], "w1");
    assert_eq!(step["task"]["versions"][3]["researcherCalls"], 1);
    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    assert!(requests[0]["messages"]
        .to_string()
        .contains("FULL_TEST_INPUT"));
    assert!(requests[0]["messages"]
        .to_string()
        .contains("FULL_RESEARCH_NOTE"));
    assert!(requests[0]["tools"].to_string().contains("run_blueprint"));
    // A stored task is never a grant for a later invocation.
    lab.run(&["step", "--researcher", "r0"], 1);
    lab.run(
        &[
            "explore",
            "--researcher",
            "r0",
            "--full-researcher",
            "--max-requests",
            "1",
        ],
        0,
    );
    assert_eq!(server.requests.lock().unwrap().len(), 2);
    lab.run(&["tree"], 0);
    lab.write(
        "unsafe.bp",
        &SEED.replace("(bp, input) => {", &format!("(bp, input) => {{\n  {read}")),
    );
    lab.run(&["submit", "unsafe.bp", "--full-researcher"], 2);
}

#[test]
fn full_researcher_can_discover_and_probe_nodes_from_an_unconfigured_agent() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    lab.write("worker.bp", SEED);
    lab.write("suite.json", SUITE);
    lab.write("native.bp", &EXPLORER.replace("蓝图研究员", "PROBE_NATIVE"));
    lab.init();
    lab.run(
        &[
            "submit",
            "native.bp",
            "--role",
            "researcher",
            "--full-researcher",
        ],
        0,
    );
    let result = lab.run(&["step", "--researcher", "r0", "--full-researcher"], 0);
    assert_eq!(result["task"]["best"], "w1");
    assert_eq!(result["task"]["versions"][2]["researcherCalls"], 2);
    assert!(!lab.0.join("only-check.json").exists());
    let data: Value =
        serde_json::from_slice(&fs::read(lab.0.join("executed.json")).unwrap()).unwrap();
    assert_eq!(data["marker"], "from-model");
    let requests = server.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let tools = requests[0]["tools"].to_string();
    assert!(tools.contains("rsi_catalog") && tools.contains("rsi_probe"));
    let results: Vec<Value> = requests[1]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| serde_json::from_str(m["content"].as_str().unwrap()).unwrap())
        .collect();
    assert_eq!(results[0]["node"]["id"], "file.write-json");
    assert_eq!(results[1]["executed"], false);
    assert_eq!(results[2]["outputs"]["value"]["marker"], "from-model");
}

fn probe_reply(first: bool) -> Value {
    if !first {
        let revised = SEED.replace("text.trim()", "text.trim().toLowerCase()");
        return json!({"role":"assistant","content":json!([{"source":revised,"note":"normalize"}]).to_string()});
    }
    let source = r#"export default workflow("试验", {inputs:{sample:"JSON"},outputs:{value:"JSON"}}, (bp,input)=>{
  bp.writeJson("写入实验数据", {path:"executed.json",document:input.sample})
  return {value:input.sample}
})"#;
    let call = |id: &str, name: &str, args: Value| json!({"id":id,"type":"function","function":{"name":name,"arguments":args.to_string()}});
    json!({"role":"assistant","content":null,"tool_calls":[
        call("lookup","rsi_catalog",json!({"node":"file.write-json"})),
        call("check","rsi_probe",json!({"source":source.replace("executed.json","only-check.json"),"checkOnly":true})),
        call("run","rsi_probe",json!({"source":source,"inputs":{"sample":{"marker":"from-model"}}}))
    ]})
}

fn hypotheses(messages: &[Value]) -> String {
    let prompt = messages.last().unwrap()["content"].as_str().unwrap();
    let context: Value =
        serde_json::from_str(prompt.split_once("上下文数据:\n").unwrap().1).unwrap();
    if context["mode"] == "evolveResearcher" {
        return json!([{"note":"revise planner","prompts":{"planner":"蓝图研究员 EVOLVED"},
            "memories":{"planner":"SEARCH_NOTE"}}])
        .to_string();
    }
    if messages[0]["content"].as_str().unwrap().contains("EVOLVED") {
        return json!([{"note":"generalize","memories":{"grip":"GRIP_V1"}}]).to_string();
    }
    let revised = AGENTS.replace("const movement =", "const clean = bp.transform(\"整理描述\", {brief:input.brief}, ({brief})=>brief.trim())\n  const movement =")
        .replace("prompt: input.brief", "prompt: clean.text");
    if context["round"] == 1 {
        json!([
            {"note":"sword","memories":{"grip":"SWORD_ONLY"}},
            {"note":"shield","prompts":{"grip":"判断角色使用左手还是右手 SHIELD_ONLY"}},
            {"note":"structure","source":revised}
        ])
    } else {
        json!([{"note":"combine","source":revised,
            "prompts":{"grip":"判断角色使用左手还是右手 COMBINED"},
            "memories":{"grip":"GRIP_V1","review":"CHECK"}}])
    }
    .to_string()
}

// Real HTTP and the unmodified ai.agent executor, with deterministic local replies.
struct Server {
    addr: std::net::SocketAddr,
    requests: Arc<Mutex<Vec<Value>>>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Drop for Server {
    fn drop(&mut self) {
        let _ = TcpStream::connect(self.addr);
        if let Some(t) = self.thread.take() {
            t.join().unwrap();
        }
    }
}
impl Server {
    fn new(lab: &Lab) -> Self {
        Self::with_errors(lab, vec![])
    }

    fn with_errors(lab: &Lab, errors: Vec<(u16, u64)>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let out = requests.clone();
        lab.write("worker.bp", AGENTS);
        lab.write("suite.json", CASES);
        lab.write("service-settings.json",&json!({
            "providers":{"custom":{"model":"text-test","authMode":"api-key","endpoint":format!("http://{addr}/v1/chat/completions")}},
            "agents":[{"id":"profile","provider":"custom","systemPrompt":"PROFILE_ONLY"}]
        }).to_string());
        let thread = thread::spawn(move || {
            let mut errors = errors.into_iter();
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut reader = BufReader::new(&stream);
                let mut size = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap() == 0 {
                        return;
                    }
                    if let Some(n) = line.to_lowercase().strip_prefix("content-length:") {
                        size = n.trim().parse().unwrap();
                    }
                    if line == "\r\n" {
                        break;
                    }
                }
                let mut bytes = vec![0u8; size];
                reader.read_exact(&mut bytes).unwrap();
                let request: Value = serde_json::from_slice(&bytes).unwrap();
                if let Some((status, after)) = errors.next() {
                    out.lock().unwrap().push(request);
                    write!(stream, "HTTP/1.1 {status} Error\r\nConnection: close\r\nRetry-After: {after}\r\nContent-Length: 0\r\n\r\n").unwrap();
                    continue;
                }
                let messages = request["messages"].as_array().unwrap();
                let sys = messages[0]["content"].as_str().unwrap();
                let content = &messages.last().unwrap()["content"];
                let sword = content.as_str().is_some_and(|s| s.contains('剑'));
                let proposal = if content.is_array() {
                    if messages.len() == 2 {
                        json!({"readResults":[{"id":"current/job/large.json","pointer":"/items","start":1,"count":1}]}).to_string()
                    } else if messages[1]["content"]
                        .as_str()
                        .unwrap()
                        .replace(' ', "")
                        .contains("\"mode\":\"evolveResearcher\"")
                    {
                        let next = if messages[1].to_string().contains("EDITED") {
                            "蓝图研究员 NEXT2"
                        } else {
                            "蓝图研究员 NEXT"
                        };
                        json!([{"note":"improve","prompts":{"planner":next}}]).to_string()
                    } else if messages[1].to_string().contains("REJECT_HOST_TEST") {
                        let source = super::cycle::WORKER.replace("const field",
                            "bp.exec(\"unexpected\", { id: \"other\", command:\"not-a-program\" })\n  const field");
                        json!([{"note":"extra","source":source}]).to_string()
                    } else {
                        json!([{"note":"worker","source":super::cycle::WORKER.replace("\"base\"","\"baseB\"")}]).to_string()
                    }
                } else if sys.contains("蓝图研究员") {
                    hypotheses(messages)
                } else {
                    json!([{"source":AGENTS,"note":"proposal"}]).to_string()
                };
                let reply = if content.is_array()
                    || sys.contains("PROPOSE_CODE")
                    || sys.contains("蓝图研究员")
                {
                    &proposal
                } else if sys.contains("修订此节点") {
                    "经验草稿"
                } else if sys.contains("主要动作") {
                    if sword {
                        "突刺"
                    } else {
                        "格挡"
                    }
                } else if sys.contains("左手还是右手") {
                    if !(sys.contains("GRIP_V1")
                        || sword && sys.contains("SWORD_ONLY")
                        || !sword && sys.contains("SHIELD_ONLY"))
                    {
                        "未知"
                    } else if sword {
                        "右手"
                    } else {
                        "左手"
                    }
                } else {
                    "完整"
                };
                let message = if sys.contains("自主研发研究员") || sys.contains("独立验收员") {
                    bootstrap::reply(content, out.lock().unwrap().len())
                } else if sys.contains("PROBE_NATIVE") {
                    probe_reply(messages.len() == 2)
                } else {
                    json!({"role":"assistant","content":reply})
                };
                out.lock().unwrap().push(request);
                let response = json!({"choices":[{"message":message}]}).to_string();
                write!(stream,"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",response.len(),response).unwrap();
            }
        });
        Self {
            addr,
            requests,
            thread: Some(thread),
        }
    }
}

fn agent(lab: &Lab, args: &[&str], status: i32) -> Value {
    let args = [args, &["--agent-provider", "custom"]].concat();
    lab.run(&args, status)
}

#[test]
fn authorized_http_retries_charge_each_request_and_respect_the_deadline() {
    let lab = Lab::new();
    let server = Server::with_errors(&lab, vec![(429, 0), (503, 0)]);
    let baseline = agent(
        &lab,
        &["init", "--suite", "suite.json", "--max-agent-calls", "8"],
        0,
    );
    assert_eq!(baseline["task"]["versions"][0]["agentCalls"], 8);
    assert_eq!(baseline["task"]["versions"][0]["agentRetries"], 2);
    assert_eq!(server.requests.lock().unwrap().len(), 8);
    for (errors, expected) in [
        (vec![(401, 0)], 1),
        (vec![(429, 3600)], 1),
        (vec![(500, 0), (503, 0), (429, 0)], 2),
    ] {
        let lab = Lab::new();
        let server = Server::with_errors(&lab, errors);
        agent(
            &lab,
            &["init", "--suite", "suite.json", "--max-agent-calls", "2"],
            1,
        );
        assert_eq!(server.requests.lock().unwrap().len(), expected);
    }
}

#[test]
fn live_research_carries_host_rejections_across_tasks_without_running_the_proposal() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    let j = super::cycle::JUDGE.replace(
        "print(json.dumps",
        r#"
out=p("outputs/job")
out.mkdir(parents=True)
(out/"large.json").write_text(json.dumps(dict(items=[0,1],review="REJECT_HOST_TEST")))
(out/"frame.png").write_bytes(b"\x89PNG\r\n\x1a\nTEST")
print(json.dumps"#,
    );
    let mut g = super::cycle::grant(&lab, EXPLORER, &j);
    g["editScope"] = json!("blueprint");
    for k in ["editableNode", "suffixPattern", "maxBytes"] {
        g.as_object_mut().unwrap().remove(k);
    }
    g["generations"] = json!(1);
    lab.write(
        "files.json",
        r#"{"attach":["*/frame.png","*/large.json#/review"],"inspect":["*/large.json"],"fromStart":true}"#,
    );
    for id in ["before", "after"] {
        lab.write("grant.json", &g.to_string());
        let outcome = agent(
            &lab,
            &[
                "cycle",
                "--task",
                id,
                "--grant",
                "grant.json",
                "--research-files",
                "files.json",
            ],
            0,
        );
        assert_eq!(outcome["task"]["cycle"]["runs"], 1);
        g["startFrom"] =
            json!({"task":id,"workerSha256":bp_core::crypto::sha256_hex(super::cycle::WORKER)});
    }
    let log = server.requests.lock().unwrap();
    assert_eq!(log.len(), 12);
    for (i, record) in log.iter().enumerate().step_by(2) {
        let text = record["messages"][1]["content"][0]["text"]
            .as_str()
            .unwrap();
        assert!(text.contains("fixedHostOperations") && text.contains("system.exec"));
        assert_eq!(text.contains("admissionRejected"), i >= 6);
        assert!(!text.contains("not-a-program"));
    }
}

#[test]
fn live_research_http_follows_the_verified_edit_for_both_competitors() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    let j = super::cycle::JUDGE
        .replace("first='B' in s", "first=False")
        .replace(
            "print(json.dumps",
            r#"
out=p("outputs/job")
out.mkdir(parents=True)
label="BASE_FRAME" if s=="base" else "EDITED"
(out/"large.json").write_text(json.dumps(dict(items=["PRIVATE",label],review=label)))
(out/"frame.png").write_bytes(b"\x89PNG\r\n\x1a\n"+label.encode())
print(json.dumps"#,
        );
    let mut g = super::cycle::grant(&lab, EXPLORER, &j);
    g["retainResearch"] = json!(true);
    g["holdout"]["cases"][0]["inputs"]["partition"] = json!("HOLDOUT_SECRET");
    lab.write("grant.json", &g.to_string());
    lab.write(
        "files.json",
        r#"{"attach":["*/frame.png","*/large.json#/review"],"inspect":["*/large.json"]}"#,
    );
    let result = agent(
        &lab,
        &[
            "cycle",
            "--grant",
            "grant.json",
            "--research-files",
            "files.json",
        ],
        0,
    );
    assert_eq!(result["task"]["best"], "w0");
    assert_eq!(
        result["task"]["competitions"][1]["history"][0]["entries"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let log = server.requests.lock().unwrap();
    assert_eq!(log.len(), 12);
    for i in [6, 8, 10] {
        let request = &log[i]["messages"][1]["content"];
        let prompt = request[0]["text"].as_str().unwrap();
        assert!(prompt.contains("EDITED") && !prompt.contains("BASE_FRAME"));
        assert_ne!(request[1], log[0]["messages"][1]["content"][1]);
        assert_eq!(request[1], log[6]["messages"][1]["content"][1]);
        if i == 6 {
            assert!(prompt.contains("workerSource") && prompt.contains("baseB"));
            assert!(prompt.contains("failed") && prompt.contains("second"));
            assert!(prompt.contains("evidence") && prompt.contains("next"));
        } else {
            assert!(prompt.contains("baseB") && prompt.contains("researchSourceSha256"));
        }
        for secret in ["PRIVATE", "HOLDOUT_SECRET"] {
            assert!(!log[i..=i + 1]
                .iter()
                .any(|r| r.to_string().contains(secret)));
        }
    }
}

#[test]
fn cycle_research_files_travel_with_real_http_and_lazy_reads_cost_calls() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    let j = format!(
        r#"import pathlib,base64
out=pathlib.Path("outputs/job")
out.mkdir(parents=True)
(out/"frame.png").write_bytes(base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFAAH/6FyuzgAAAABJRU5ErkJggg=="))
(out/"large.json").write_text('{{"items":["DO_NOT_SEND","SELECTED"],"review":"OBSERVED"}}')
(out/"private.txt").write_text("NEVER_SEND")
{}"#,
        super::cycle::JUDGE
    );
    let mut g = super::cycle::grant(&lab, EXPLORER, &j);
    g["generations"] = json!(1);
    // One inspection and the final paid response exactly exhaust the
    // research budget. The already reserved worker trials must still run.
    g["maxRequests"] = json!(2);
    g["holdout"]["cases"][0]["inputs"]["partition"] = json!("HOLDOUT_SECRET");
    lab.write("grant.json", &g.to_string());
    // An invalid pointer must not send an empty request. Repair the manifest
    // at this generation boundary without recharging the real baseline.
    lab.write("bad.json", r#"{"attach":["*/large.json#/missing"]}"#);
    agent(
        &lab,
        &[
            "cycle",
            "--grant",
            "grant.json",
            "--research-files",
            "bad.json",
        ],
        1,
    );
    assert!(server.requests.lock().unwrap().is_empty());
    agent(&lab, &["cycle", "--grant", "grant.json"], 1);
    lab.write(
        "files.json",
        &json!({"attach":["*/frame.png","*/large.json#/review"],"inspect":["*/large.json"]})
            .to_string(),
    );
    let value = agent(
        &lab,
        &[
            "cycle",
            "--grant",
            "grant.json",
            "--research-files",
            "files.json",
        ],
        0,
    );
    let generation = &value["task"]["competitions"][0]["history"][0];
    assert_eq!(generation["revisionCalls"], 2, "{generation}");
    assert_eq!(generation["entries"][0]["trials"][0]["requests"], 2);
    assert_eq!(value["task"]["best"], "w1");
    assert_eq!(value["task"]["cycle"]["runs"], 5);
    let log = server.requests.lock().unwrap();
    assert_eq!(log.len(), 6);
    for pair in log.chunks_exact(2) {
        let first = &pair[0]["messages"][1]["content"];
        assert!(first[1]["image_url"]["url"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,iVBOR"));
        assert!(first[0]["text"].as_str().unwrap().contains("OBSERVED"));
        assert!(!pair[0].to_string().contains("SELECTED"));
        assert!(pair[1].to_string().contains("SELECTED"));
        for secret in [
            "HOLDOUT_SECRET",
            "NEVER_SEND",
            "DO_NOT_SEND",
            "test-only-provider-key",
        ] {
            assert!(!json!(pair).to_string().contains(secret));
        }
    }
    assert_eq!(
        log[2]["messages"][1]["content"][1],
        log[4]["messages"][1]["content"][1]
    );
    drop(log);
    // An explicitly linked successor still uses a fresh baseline. Only the
    // named public files of archived runs are available for comparison.
    g["startFrom"] = json!({"task":"default","workerSha256":bp_core::crypto::sha256_hex(
        &fs::read_to_string(value["bestFile"].as_str().unwrap()).unwrap()
    )});
    lab.write("grant.json", &g.to_string());
    lab.write(
        "files.json",
        &json!({
            "attach":["*/frame.png"],"inspect":["*/large.json"],
            "fromStart":true,"previous":["*/large.json#/review"],
            "inspectPrevious":["*/frame.png"]
        })
        .to_string(),
    );
    agent(
        &lab,
        &[
            "cycle",
            "--grant",
            "grant.json",
            "--task",
            "linked",
            "--research-files",
            "files.json",
        ],
        0,
    );
    let log = server.requests.lock().unwrap();
    let prompt = log[6]["messages"][1]["content"][0]["text"]
        .as_str()
        .unwrap();
    assert!(prompt.contains("OBSERVED"));
    assert!(prompt.contains("previous-0-1/run-0002/job/frame.png"));
    assert!(!prompt.contains("HOLDOUT_SECRET") && !prompt.contains("DO_NOT_SEND"));
}

#[test]
fn researcher_changes_own_prompt_and_notes_then_competes_from_identical_worker_memory() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    lab.write("r.bp", EXPLORER);
    lab.write(
        "holdout.json",
        &CASES
            .replace("角色", "SECRET_HOLDOUT")
            .replace("持剑动作", "HIDDEN_CASE"),
    );
    agent(&lab, &["init", "--suite", "suite.json"], 0);
    agent(&lab, &["submit", "r.bp", "--role", "researcher"], 0);
    agent(
        &lab,
        &[
            "remember",
            "w0",
            "--node",
            "movement",
            "--text",
            "WORKER_PINNED",
        ],
        0,
    );
    agent(
        &lab,
        &[
            "remember",
            "r0",
            "--node",
            "planner",
            "--text",
            "ORIGINAL_STRATEGY",
        ],
        0,
    );
    let args = [
        "compete",
        "--researchers",
        "r1",
        "--parent",
        "w1",
        "--holdout",
        "holdout.json",
        "--generations",
        "1",
        "--rounds",
        "1",
        "--width",
        "1",
        "--max-requests",
        "7",
    ];
    lab.run(&args, 1);
    let offset = server.requests.lock().unwrap().len();
    let result = agent(&lab, &args, 0);
    let task = &result["task"];
    assert_eq!(task["champion"], "r2", "{result}");
    assert_eq!(task["best"], "w0");
    assert_eq!(task["versions"][4]["agents"]["planner"]["memory"], "m2");
    assert_eq!(task["memories"][2]["role"], "researcher");
    assert!(task["memories"][2]["parent"].is_null());
    assert_eq!(task["memories"][2]["forVersion"], "r2");
    assert_eq!(task["versions"][3]["agents"]["planner"]["memory"], "m1");
    let c = &task["competitions"][0];
    assert_eq!(c["baselineCalls"], 6);
    let g = &c["history"][0];
    assert_eq!(g["revisionCalls"], 1);
    for (i, e) in g["entries"].as_array().unwrap().iter().enumerate() {
        assert_eq!(e["summary"]["verifiedGain"], i + 1);
        assert_eq!(e["summary"]["requests"], 26);
        for trial in e["trials"].as_array().unwrap() {
            assert_eq!(trial["requests"], 7);
            assert_eq!(trial["validationCalls"], 6);
        }
    }
    let requests = server.requests.lock().unwrap().clone();
    let mut inputs = vec![];
    assert_eq!(requests.len() - offset, 6 + 1 + 2 * 2 * 13);
    for r in &requests[offset..] {
        let sys = r["messages"][0]["content"].as_str().unwrap();
        if sys.contains("蓝图研究员") {
            let u = r["messages"][1]["content"].as_str().unwrap();
            assert!(!u.contains("SECRET_HOLDOUT") && !u.contains("HIDDEN_CASE"));
            let ctx: Value =
                serde_json::from_str(u.split_once("上下文数据:\n").unwrap().1).unwrap();
            if ctx["mode"] == "explore" {
                assert_eq!(ctx["agents"]["movement"]["memory"], "WORKER_PINNED");
                assert_eq!(sys.contains("SEARCH_NOTE"), sys.contains("EVOLVED"));
                inputs.push(ctx);
            } else {
                assert_eq!(ctx["agents"]["planner"]["memory"], "ORIGINAL_STRATEGY");
                assert!(ctx["source"].as_str().unwrap().contains("bp.agent"));
            }
        } else {
            assert!(!sys.contains("SEARCH_NOTE") && !sys.contains("ORIGINAL_STRATEGY"));
        }
    }
    assert_eq!(inputs.len(), 4);
    assert!(inputs.iter().all(|ctx| *ctx == inputs[0]));
}

#[test]
fn explore_combines_structure_prompt_and_per_agent_memory_on_the_winning_branch() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    agent(&lab, &["init", "--suite", "suite.json"], 0);
    lab.write("explorer.bp", EXPLORER);
    agent(&lab, &["submit", "explorer.bp", "--role", "researcher"], 0);
    lab.run(&["explore", "--researcher", "r0"], 1);
    let report = agent(&lab, &["explore", "--researcher", "r0"], 0);
    let task = &report["task"];
    let run = &task["explorations"][0];
    assert_eq!(run["state"], "perfect");
    assert_eq!(run["requests"], 26);
    assert_eq!(run["history"][0]["added"], json!(["w1", "w2", "w3"]));
    assert_eq!(run["history"][1]["parent"], "w1");
    assert_eq!(task["best"], "w4");
    let versions = &task["versions"];
    assert_eq!(versions[2]["score"], 1);
    assert_eq!(versions[2]["agents"]["grip"]["memory"], "m0");
    assert_eq!(versions[3]["decision"], "regression");
    assert!(versions[3]["agents"]["grip"]["memory"].is_null());
    assert_eq!(versions[5]["score"], 2);
    assert_eq!(
        versions[5]["exploration"],
        json!({"run":"x0","round":2,"source":true,"prompts":["grip"],"memories":["grip","review"]})
    );
    assert_eq!(versions[5]["agents"]["grip"]["memory"], "m1");
    assert_eq!(versions[5]["agents"]["review"]["memory"], "m2");
    assert!(versions[5]["agents"]["movement"]["memory"].is_null());
    assert!(task["memories"][1]["parent"].is_null()); // changed responsibility
    assert_eq!(task["memories"][1]["forVersion"], "w4");
    assert_eq!(task["memories"][1]["text"], "GRIP_V1");
    let winner = lab.run(&["source", "w4"], 0);
    let source = winner["source"].as_str().unwrap();
    assert!(source.contains("COMBINED") && source.contains("整理描述"));
    assert!(!source.contains("GRIP_V1"));
    assert_eq!(fs::read_to_string(lab.0.join("worker.bp")).unwrap(), AGENTS);
    let seen = server.requests.lock().unwrap().clone();
    assert_eq!(seen.len(), 32);
    for i in [6, 25] {
        let content = seen[i].to_string();
        assert!(
            !content.contains("向前突刺")
                && !content.contains("向上格挡")
                && !content.contains("expect")
        );
    }
    assert!(seen[25].to_string().contains("SWORD_ONLY"));
    let ctx: Value = serde_json::from_str(
        seen[25]["messages"][1]["content"]
            .as_str()
            .unwrap()
            .split_once("上下文数据:\n")
            .unwrap()
            .1,
    )
    .unwrap();
    assert_eq!(ctx["feedback"]["w1"]["gained"], json!(["持剑动作"]));
    assert_eq!(ctx["feedback"]["w2"]["gained"], json!(["持盾动作"]));
    assert_eq!(ctx["agents"]["grip"]["memory"], "SWORD_ONLY");
    assert!(seen[26..]
        .iter()
        .all(|r| !r.to_string().contains("SWORD_ONLY")));
    agent(&lab, &["rollback", "w4", "--node", "grip", "--to", "m0"], 1);
}

#[test]
fn total_request_cap_counts_research_and_incomplete_regressions() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    agent(&lab, &["init", "--suite", "suite.json"], 0);
    lab.write("explorer.bp", EXPLORER);
    agent(&lab, &["submit", "explorer.bp", "--role", "researcher"], 0);
    for (i, limit, code) in [(0, "1", 0), (1, "2", 2)] {
        let report = agent(
            &lab,
            &["explore", "--researcher", "r0", "--max-requests", limit],
            code,
        );
        let run = &report["task"]["explorations"][i];
        assert_eq!(run["state"], "requestLimit");
        assert_eq!(run["requests"], i + 1);
        assert_eq!(report["task"]["best"], "w0");
    }
    assert_eq!(server.requests.lock().unwrap().len(), 9);
}

#[test]
fn memory_drafts_and_researcher_notes_do_not_leak_into_workers() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    agent(&lab, &["init", "--suite", "suite.json"], 0);
    let draft = agent(
        &lab,
        &[
            "suggest",
            "w0",
            "--node",
            "grip",
            "--observation",
            "角色朝向很重要",
        ],
        0,
    );
    assert_eq!(draft["text"], "经验草稿");
    let tree = lab.run(&["tree"], 0);
    assert_eq!(tree["task"]["memories"], json!([]));
    lab.write("r.bp",r#"export default workflow("提案", {inputs:{context:"JSON"},outputs:{proposals:"JSON"}}, (bp,input)=>{
        const grip = bp.agent("规划", {provider:"custom", systemPrompt:"PROPOSE_CODE", prompt:"提出可测试的修改",context:input.context, outputFormat:"json"})
        return {proposals:grip.json}
    })"#);
    agent(&lab, &["submit", "r.bp", "--role", "researcher"], 0);
    agent(
        &lab,
        &[
            "remember",
            "r0",
            "--node",
            "grip",
            "--text",
            "RESEARCH_ONLY",
        ],
        0,
    );
    let report = agent(&lab, &["step", "--researcher", "r1"], 0);
    assert_eq!(report["task"]["versions"][3]["proposedBy"], "r1");
    assert_eq!(report["task"]["versions"][3]["researcherCalls"], 1);
    assert!(report["task"]["versions"][3]["agents"]["grip"]["memory"].is_null());
    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 14);
    assert!(!requests[6].to_string().contains("持剑"));
    assert!(requests[7].to_string().contains("RESEARCH_ONLY"));
    assert!(requests[8..]
        .iter()
        .all(|r| !r.to_string().contains("RESEARCH_ONLY")));
}

#[test]
fn subgraph_instances_have_distinct_agent_memory() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    lab.write("worker.bp",r#"const shared=subgraph("分析",{id:"shared",inputs:{msg:"Text"},outputs:{result:"Text"}},(bp,input)=>{
        const inner=bp.agent("审校",{provider:"custom",systemPrompt:"校验",prompt:input.msg})
        return {result:inner.response}
    })
    export default workflow("复用",{inputs:{brief:"Text"},outputs:{a:"Text",b:"Text"}},(bp,input)=>{
        const left=bp.call("左",shared,{msg:input.brief})
        const right=bp.call("右",shared,{msg:input.brief})
        return {a:left.result,b:right.result}
    })"#);
    lab.write("suite.json",r#"{"cases":[{"name":"重复调用","inputs":{"brief":"内容"},"expect":{"outputs":{"a":"完整","b":"完整"}}}]}"#);
    agent(&lab, &["init", "--suite", "suite.json"], 0);
    let report = agent(
        &lab,
        &[
            "remember",
            "w0",
            "--node",
            "left/shared/inner",
            "--text",
            "LEFT_ONLY",
        ],
        0,
    );
    let agents = &report["task"]["versions"][1]["agents"];
    assert_eq!(agents["left/shared/inner"]["memory"], "m0");
    assert!(agents["right/shared/inner"]["memory"].is_null());
    let seen = server.requests.lock().unwrap().clone();
    assert_eq!(seen.len(), 4);
    assert!(seen[2].to_string().contains("LEFT_ONLY"));
    assert!(!seen[3].to_string().contains("LEFT_ONLY"));
}

#[test]
fn isolated_http_agents_inherit_fork_and_rollback_independently() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    let baseline = agent(&lab, &["init", "--suite", "suite.json"], 0);
    assert_eq!(baseline["task"]["versions"][0]["agentCalls"], 6);
    assert_eq!(baseline["task"]["versions"][0]["score"], 0);
    lab.run(
        &["remember", "w0", "--node", "grip", "--text", "no-consent"],
        1,
    );
    let first = agent(
        &lab,
        &["remember", "w0", "--node", "grip", "--text", "GRIP_V1"],
        0,
    );
    assert_eq!(first["task"]["best"], "w1");
    assert_eq!(first["task"]["versions"][1]["score"], 2);
    agent(
        &lab,
        &["remember", "w1", "--node", "movement", "--text", "MOVE_V1"],
        0,
    );
    agent(
        &lab,
        &["remember", "w2", "--node", "grip", "--text", "GRIP_V2"],
        0,
    );
    agent(&lab, &["rollback", "w3", "--node", "grip", "--to", "m1"], 1);
    let report = agent(&lab, &["rollback", "w3", "--node", "grip", "--to", "m0"], 0);
    let tree = &report["task"]["versions"];
    assert_eq!(tree[4]["agents"]["grip"]["memory"], "m0");
    assert_eq!(tree[4]["agents"]["movement"]["memory"], "m1");
    assert_eq!(tree[3]["agents"]["grip"]["memory"], "m2");
    assert_eq!(tree[4]["score"], 2);
    assert_eq!(tree[4]["digest"], tree[0]["digest"]);
    assert_eq!(report["task"]["memories"][2]["parent"], "m0");
    let requests = server.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 30);
    for (index, request) in requests.iter().enumerate() {
        assert_eq!(request["model"], "text-test");
        let messages = request["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 2, "no history replay");
        let sys = messages[0]["content"].as_str().unwrap();
        assert_eq!(sys.contains("MOVE_V1"), index >= 12 && index % 3 == 0);
        assert_eq!(
            sys.contains("GRIP_V1"),
            matches!(index / 6, 1 | 2 | 4) && index % 3 == 1
        );
        assert_eq!(sys.contains("GRIP_V2"), index / 6 == 3 && index % 3 == 1);
    }
    let fork = agent(&lab, &["submit", "worker.bp", "--parent", "w0"], 0);
    assert!(fork["task"]["versions"][5]["agents"]["grip"]["memory"].is_null());
    lab.write("changed.bp", &AGENTS.replace("判断角色", "重新判断角色"));
    let changed = agent(&lab, &["submit", "changed.bp", "--parent", "w4"], 0);
    let next = &changed["task"]["versions"][6]["agents"];
    assert!(next["grip"]["memory"].is_null());
    assert_eq!(next["movement"]["memory"], "m1");
    let cleared = agent(
        &lab,
        &["rollback", "w4", "--node", "movement", "--to", "empty"],
        0,
    );
    assert!(cleared["task"]["versions"][7]["agents"]["movement"]["memory"].is_null());
    assert_eq!(
        cleared["task"]["versions"][7]["agents"]["grip"]["memory"],
        "m0"
    );
    assert!(!cleared.to_string().contains("test-only-provider-key"));
    let path = PathBuf::from(cleared["bestFile"].as_str().unwrap());
    let mut task = cleared["task"].clone();
    task["memories"][0]["text"] = json!("corrupted");
    fs::write(path.parent().unwrap().join("task.json"), task.to_string()).unwrap();
    lab.run(&["tree"], 1);
}

#[test]
fn agent_contract_prevents_unauthorized_requests_and_caps_calls() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    lab.run(&["init", "--suite", "suite.json"], 1);
    for config in [
        "blueprintTools:\"workspace\"",
        "approveForMe:true",
        "mcpServers:[\"external\"]",
        "skills:[\"files\"]",
        "model:\"unknown\"",
        "agentId:\"unknown\"",
        "interactionMode:\"ask-when-needed\"",
    ] {
        lab.write(
            "worker.bp",
            &AGENTS.replacen("id: \"review\"", &format!("id: \"review\", {config}"), 1),
        );
        agent(&lab, &["init", "--suite", "suite.json"], 1);
    }
    assert!(server.requests.lock().unwrap().is_empty());
    lab.write("worker.bp", AGENTS);
    agent(
        &lab,
        &["init", "--suite", "suite.json", "--max-agent-calls", "2"],
        1,
    );
    assert_eq!(server.requests.lock().unwrap().len(), 2);
    lab.write(
        "worker.bp",
        &AGENTS.replacen("id: \"grip\"", "id: \"grip\", agentId: \"profile\"", 1),
    );
    agent(&lab, &["init", "--suite", "suite.json"], 0);
    let requests = server.requests.lock().unwrap().clone();
    assert!(requests[3].to_string().contains("PROFILE_ONLY"));
    assert!(!requests[2].to_string().contains("PROFILE_ONLY"));
    let settings = fs::read_to_string(lab.0.join("service-settings.json")).unwrap();
    lab.write(
        "service-settings.json",
        &settings.replace("text-test", "wrong-model"),
    );
    agent(&lab, &["submit", "worker.bp"], 1);
    assert_eq!(server.requests.lock().unwrap().len(), 8);
}
