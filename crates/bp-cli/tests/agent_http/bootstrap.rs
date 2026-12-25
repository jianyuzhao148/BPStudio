use super::*;

pub(super) fn reply(content: &Value, index: usize) -> Value {
    let content = if content.is_array() {
        &content[0]["text"]
    } else {
        content
    };
    let ctx: Value = serde_json::from_str(
        content
            .as_str()
            .unwrap()
            .split_once("上下文数据:\n")
            .unwrap()
            .1,
    )
    .unwrap();
    if ctx["goal"] == "play" || ctx["goal"] == "new palette" {
        return play_reply(&ctx, index);
    }
    let sample = |name: &str, text: &str, clean: &str| {
        json!({
            "name":name, "inputs":{"text":text}, "expect":{"outputs":{"clean":clean}}
        })
    };
    let first = sample("strip", "  hello  ", "hello");
    let answer = match ctx["stage"].as_str().unwrap() {
        "plan" if ctx["goal"] == "look up" && ctx["research"].is_null() => {
            json!({"lookup":"What is the standard for trimming whitespace?"})
        }
        "sources" => {
            assert_eq!(ctx.as_object().unwrap().len(), 2);
            assert_eq!(
                ctx["question"],
                "What is the standard for trimming whitespace?"
            );
            json!({"searchObserved":true, "sources":[{"url":"https://127.0.0.1/","quote":"a claim about whitespace","reason":"claimed relevance"}]})
        }
        "plan" => json!({"inputs":{"text":"Text"} ,"outputs":{"clean":"Text"},
            "cases":[first,sample("case","MoOn","moon")]}),
        "build" => {
            let source = if ctx["bestSource"].is_null() {
                SEED.to_owned()
            } else {
                SEED.replace("text.trim()", "text.trim().toLowerCase()")
            };
            let source = if ctx["goal"] == "save" {
                with_file(&source)
            } else {
                source
            };
            json!({"note":"normalize","source":source})
        }
        "transfer" => {
            let case = match ctx["goal"].as_str().unwrap() {
                "repeat" => first,
                "wrong" => sample("new", " TeST ", "TeST"),
                _ => sample("new", " TeST ", "test"),
            };
            json!({"goal":"Normalize a new label","case":case})
        }
        _ => unreachable!(),
    };
    json!({"role":"assistant","content":answer.to_string()})
}

fn play_reply(ctx: &Value, index: usize) -> Value {
    let sample = |text: &str| json!({"name":text,"inputs":{"text":text},"expect":{"outputs":{}}});
    let answer = match ctx["stage"].as_str().unwrap() {
        "plan" => json!({"inputs":{"text":"Text"},"outputs":{"clean":"Text"},"review":{
            "format":"html","output":"clean","interactive":true,
            "actions":[{"kind":"key","key":"a"},{"kind":"key","key":"b"}],
            "criteria":["palette","contrast","response"]},
            "cases":[sample("crimson"),sample("seagreen")]}),
        "build" => {
            let html = r#""<body style='background:"+text+"'><h1 style='color:white'>Ready</h1><script>onkeydown=e=>document.body.style.background=e.key=='a'?'black':'blue'</script></body>""#;
            let html = if ctx["round"] == 2 {
                html.replace("Ready", "Ready to play")
            } else if ctx["round"] == 3 {
                html.replace("Ready", "Play now")
            } else {
                html.into()
            };
            json!({"source":SEED.replace("text.trim()", &html),"note":"change the interface"})
        }
        "review" => {
            let samples=ctx["samples"].as_array().unwrap().iter().map(|s|{
                let score=if index==3 && s["inputs"]["text"]=="crimson"{1}else if index==8{2}else{4};
                let missing=if index==3 && s["inputs"]["text"]=="seagreen" {json!(["required label missing"])} else {json!([])};
                json!({"missing":missing,"ratings":[{"score":score,"evidence":"visible in first frame"},{"score":3,"evidence":"clear title"},{"score":3,"evidence":"background reacts to keys"}],"advice":"improve contrast"})
            }).collect::<Vec<_>>();
            json!({"samples":samples})
        }
        "transfer" => json!({"goal":"new palette","case":sample("darkorange")}),
        _ => unreachable!(),
    };
    json!({"role":"assistant","content":answer.to_string()})
}

#[test]
fn interactive_review_uses_pixels_reverses_order_and_trains_on_critiques() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    lab.write("worker.bp", SEED);
    let available = bp_observer::available().is_some();
    let result = lab.run(
        &[
            "auto",
            "--goal",
            "play",
            "--assessment",
            "interactive",
            "--agent-provider",
            "custom",
            "--out",
            "play",
        ],
        if available { 0 } else { 2 },
    );
    if !available {
        assert!(result["error"].as_str().unwrap().contains("离屏采集"));
        return;
    }
    assert_eq!(result["verified"], true);
    assert_eq!(result["originalScore"], 0);
    let attempts = result["attempts"].as_array().unwrap();
    assert_eq!(attempts.len(), 4);
    assert_eq!(
        attempts[2]["firstPass"]["review"]["samples"][0]["assessment"]["scores"][0],
        3
    );
    assert_eq!(
        attempts[2]["evidence"]["review"]["samples"][0]["assessment"]["scores"][0],
        2
    );
    assert_eq!(result["replay"]["digest"], attempts[3]["digest"]);
    assert_eq!(result["transfer"]["digest"], attempts[3]["digest"]);
    assert_eq!(
        attempts[1]["evidence"]["review"]["samples"][0]["assessment"]["disagreements"],
        json!(["palette"])
    );
    let other = &attempts[1]["evidence"]["review"]["samples"][1]["assessment"];
    assert_eq!(other["scores"][0], 2);
    assert!(other["problems"][0]
        .as_str()
        .unwrap()
        .contains("required label missing"));
    assert_eq!(result["best"]["score"], 18);
    assert_eq!(result["transfer"]["runs"], 1);
    assert_eq!(
        result["transfer"]["review"]["samples"][0]["shots"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    let requests = server.requests.lock().unwrap();
    let content = |i: usize| &requests[i]["messages"][1]["content"];
    assert_eq!(content(2).as_array().unwrap().len(), 7);
    assert_eq!(content(2)[1], content(3)[4]);
    assert_ne!(content(2)[1], content(2)[2]);
    assert!(content(4)[0]["text"]
        .as_str()
        .unwrap()
        .contains("improve contrast"));
    assert!(content(9)[0]["text"]
        .as_str()
        .unwrap()
        .contains("复测未通过"));
    for i in [2, 3, 5, 6, 7, 8, 10, 11, 12, 13, 15, 16] {
        assert!(content(i)[1]["image_url"]["url"]
            .as_str()
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert!(!content(i)[0]["text"]
            .as_str()
            .unwrap()
            .contains("workflow("));
        assert!(!requests[i]
            .get("tools")
            .is_some_and(|t| t.to_string().contains("rsi_probe")));
    }
}

#[test]
fn auto_builds_from_blank_preserves_original_and_verifies_only_the_frozen_version() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    lab.write("worker.bp", SEED);
    let output = Command::new(env!("CARGO_BIN_EXE_bp"))
        .current_dir(&lab.0)
        .env("BP_STUDIO_USER_DATA", &lab.0)
        .env("CUSTOM_LLM_API_KEY", "test-only-provider-key")
        .args([
            "evolve",
            "auto",
            "--goal",
            "trim and lowercase",
            "--agent-provider",
            "custom",
            "--out",
            "blank",
            "--json",
        ])
        .output()
        .unwrap();
    let blank: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(output.status.success(), "{blank}");
    assert_eq!(blank["origin"], "blank");
    assert_eq!(blank["drafts"], 2);
    assert!(!lab.0.join("blank/original.bp").exists());
    {
        let req = server.requests.lock().unwrap();
        assert_eq!(req.len(), 4);
        assert!(req[0].to_string().contains("rsi_probe"));
        assert!(req[2].to_string().contains("moon"));
        for forbidden in [
            "bestSource",
            "rsi_probe",
            "moon",
            "workflow(",
            "test-only-provider-key",
        ] {
            assert!(!req[3].to_string().contains(forbidden), "{forbidden}");
        }
    }
    let existing = lab.run(
        &[
            "auto",
            "--goal",
            "trim and lowercase",
            "--agent-provider",
            "custom",
            "--out",
            "existing",
            "--host-trials",
        ],
        0,
    );
    assert_eq!(existing["origin"], "existing");
    assert_eq!(existing["originalScore"], 1);
    assert_eq!(existing["drafts"], 1);
    for file in ["worker.bp", "existing/original.bp"] {
        assert_eq!(fs::read_to_string(lab.0.join(file)).unwrap(), SEED);
    }
    for r in [&blank, &existing] {
        assert_eq!(r["verified"], true);
        assert_eq!(r["best"]["score"], 2);
        assert_eq!(r["best"]["id"], "w1");
        assert_eq!(r["best"]["digest"], r["replay"]["digest"]);
        assert_eq!(r["replay"]["digest"], r["transfer"]["digest"]);
        assert_eq!(r["transfer"]["runs"], 1);
        assert_eq!(r["transfer"]["actual"]["clean"], "test");
        let dir = PathBuf::from(r["directory"].as_str().unwrap());
        for suite in ["train.bp-test.json", "transfer.bp-test.json"] {
            let out = Command::new(env!("CARGO_BIN_EXE_bp"))
                .current_dir(&dir)
                .args(["test", suite, "--no-default-plugins"])
                .output()
                .unwrap();
            assert!(out.status.success(), "{out:?}");
        }
    }
}

fn with_file(source: &str) -> String {
    source.replace(
        "  return { clean:",
        "  bp.writeJson(\"记录\", {path:\"executed.json\",document:value.json})\n  return { clean:",
    )
}

#[test]
fn host_trials_use_a_fresh_directory_and_never_remove_effects_to_fit_isolation() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    lab.write("worker.bp", &with_file(SEED));
    let denied = lab.run(
        &[
            "auto",
            "--goal",
            "save",
            "--agent-provider",
            "custom",
            "--out",
            "isolated",
        ],
        2,
    );
    assert_eq!(denied["state"], "blocked");
    assert!(denied["error"].as_str().unwrap().contains("本机评测"));
    assert!(server.requests.lock().unwrap().is_empty());
    let report = lab.run(
        &[
            "auto",
            "--goal",
            "save",
            "--agent-provider",
            "custom",
            "--out",
            "native",
            "--host-trials",
        ],
        0,
    );
    assert_eq!(report["verified"], true);
    for dir in ["original-1", "draft-1-2", "replay-1", "transfer-1"] {
        assert!(
            lab.0
                .join("native")
                .join(dir)
                .join("executed.json")
                .is_file(),
            "{dir}"
        );
    }
    assert!(!lab.0.join("executed.json").exists());
    assert_eq!(report["transfer"]["actual"]["clean"], "test");
}

#[test]
fn lookup_is_separate_and_untrusted_search_claims_are_discarded() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    lab.write("worker.bp", SEED);
    let report = lab.run(
        &[
            "auto",
            "--goal",
            "look up",
            "--agent-provider",
            "custom",
            "--out",
            "lookup",
        ],
        0,
    );
    assert_eq!(report["research"]["state"], "unconfirmed");
    assert_eq!(report["research"]["searchObserved"], false);
    assert_eq!(report["training"]["research"]["sources"], json!([]));
    let requests = server.requests.lock().unwrap();
    assert!(requests[1]["tools"].is_null());
    assert!(!requests[1].to_string().contains("text.trim()"));
    assert!(requests[2].to_string().contains("unconfirmed"));
}

#[test]
fn auto_refuses_reused_inputs_and_does_not_train_on_a_missed_transfer() {
    let lab = Lab::new();
    let server = Server::new(&lab);
    lab.write("worker.bp", SEED);
    for goal in ["repeat", "wrong"] {
        let r = lab.run(
            &[
                "auto",
                "--goal",
                goal,
                "--agent-provider",
                "custom",
                "--out",
                goal,
            ],
            2,
        );
        assert_eq!(r["verified"], false);
        assert_eq!(r["replay"]["passed"], true);
        if goal == "repeat" {
            assert_eq!(r["state"], "blocked");
            assert!(r.get("transfer").is_none());
            assert_eq!(r["requests"], 5);
        } else {
            assert_eq!(r["state"], "transferFailed");
            assert_eq!(r["transfer"]["runs"], 1);
            assert_eq!(r["transfer"]["actual"]["clean"], "test");
            assert_eq!(r["requests"], 3);
        }
    }
    assert_eq!(server.requests.lock().unwrap().len(), 8);
}
