pub mod ai_http;
pub mod builtins;
pub mod code_script;
pub mod compiler;
pub mod cron;
pub mod crypto;
pub mod diagnostics;
pub mod engine;
pub mod engineering;
pub mod ext_plugin;
pub mod formats;
pub mod layout;
pub mod net_exec;
pub mod ports;
pub mod script;
pub mod security;
pub mod storage;
pub mod triggers;
pub mod types;
pub mod watcher;

#[cfg(test)]
mod tests {
    use crate::builtins::create_builtin_registry;
    use crate::compiler::{compile_document, CompileOptions};
    use crate::cron::parse_cron;
    use crate::crypto::load_or_create_master_key_hex;
    use crate::diagnostics::diagnose_document;
    use crate::engine::{run_blueprint, CancelToken, ResumeDecision, RunOptions};
    use crate::ports::{infer_type_bindings, types_compatible};
    use crate::security::{filter_child_env, is_inside_dir, resolve_authorized_preview_path, WorkspaceAccess};
    use crate::storage::NativeStores;
    use crate::types::BlueprintDoc;
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use uuid::Uuid;

    #[test]
    fn ports_generics_and_array_compatibility_match_sdk() {
        assert!(types_compatible("Exec", "Exec"));
        assert!(!types_compatible("Exec", "Text"));
        assert!(types_compatible("Text", "Any"));
        assert!(types_compatible("Text[]", "Any[]"));
        assert!(!types_compatible("Text", "Any[]"));
        assert!(types_compatible("Number[]", "T[]"));
        assert!(!types_compatible("Number", "T[]"));
    }

    #[test]
    fn cron_parser_matches_vixie_semantics() {
        let sched = parse_cron("*/15 9-17 * * 1-5").expect("valid cron");
        assert!(sched.matches(0, 9, 10, 6, 1));
        assert!(sched.matches(30, 17, 10, 6, 5));
        assert!(!sched.matches(5, 9, 10, 6, 1));
        assert!(!sched.matches(0, 10, 10, 6, 0));
        assert!(parse_cron("invalid cron").is_err());
    }

    #[test]
    fn compiler_infers_generic_foreach_and_diagnostics_detects_subgraph_cycle() {
        let reg = create_builtin_registry();
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "泛型与子图环检测",
            "nodes": [
                { "id": "s", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "t", "typeId": "data.text", "version": 1, "x": 0, "y": 100, "config": { "text": "a\nb" } },
                { "id": "sp", "typeId": "text.split", "version": 1, "x": 100, "y": 100, "config": { "separator": "\\n" } },
                { "id": "fe", "typeId": "flow.foreach", "version": 1, "x": 240, "y": 0, "config": {} }
            ],
            "edges": [
                { "from": { "nodeId": "s", "pinId": "done" }, "to": { "nodeId": "fe", "pinId": "in" } },
                { "from": { "nodeId": "t", "pinId": "text" }, "to": { "nodeId": "sp", "pinId": "text" } },
                { "from": { "nodeId": "sp", "pinId": "items" }, "to": { "nodeId": "fe", "pinId": "items" } }
            ],
            "subgraphs": [
                {
                    "id": "sg_a",
                    "name": "A",
                    "inputs": [],
                    "outputs": [],
                    "nodes": [
                        { "id": "in_a", "typeId": "subgraph.input", "version": 1, "x": 0, "y": 0, "config": {} },
                        { "id": "call_b", "typeId": "flow.subgraph", "version": 1, "x": 120, "y": 0, "config": { "subgraphId": "sg_b" } }
                    ],
                    "edges": [{ "from": { "nodeId": "in_a", "pinId": "done" }, "to": { "nodeId": "call_b", "pinId": "in" } }]
                },
                {
                    "id": "sg_b",
                    "name": "B",
                    "inputs": [],
                    "outputs": [],
                    "nodes": [
                        { "id": "in_b", "typeId": "subgraph.input", "version": 1, "x": 0, "y": 0, "config": {} },
                        { "id": "call_a", "typeId": "flow.subgraph", "version": 1, "x": 120, "y": 0, "config": { "subgraphId": "sg_a" } }
                    ],
                    "edges": [{ "from": { "nodeId": "in_b", "pinId": "done" }, "to": { "nodeId": "call_a", "pinId": "in" } }]
                }
            ]
        })).unwrap();

        let bindings = infer_type_bindings(&doc.nodes, &doc.edges, &doc.variables, &doc.subgraphs, &reg.specs, None, Some(&doc));
        assert_eq!(bindings.get("fe").map(|s| s.as_str()), Some("Text"));

        let compiled = compile_document(&doc, &reg.specs, CompileOptions::default()).expect("compile ok");
        assert_eq!(compiled.bindings.get("fe").map(|s| s.as_str()), Some("Text"));

        let issues = diagnose_document(&doc, &reg.specs);
        assert!(issues.iter().any(|i| i.code.as_deref() == Some("subgraph-cycle")));
    }

    #[tokio::test]
    async fn engine_executes_loop_state_file_io_and_human_pause_natively_in_rust() {
        let reg = Arc::new(create_builtin_registry());
        let ws = std::env::temp_dir().join(format!("bp-core-engine-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&ws).unwrap();

        // Loop 0..4 summing indices via native loopState, then pause with overrideValue, then write JSON to workspace
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "纯Rust引擎闭环测试",
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "zero", "typeId": "data.number", "version": 1, "x": 0, "y": 120, "config": { "value": 0 } },
                { "id": "loop", "typeId": "flow.for-range", "version": 1, "x": 180, "y": 0, "config": { "start": 1, "end": 5, "step": 1 } },
                { "id": "add", "typeId": "data.add", "version": 1, "x": 380, "y": 120, "config": { "op": "+" } },
                { "id": "set_state", "typeId": "flow.loop-state", "version": 1, "x": 400, "y": 0, "config": {} },
                { "id": "gate", "typeId": "flow.pause", "version": 1, "x": 620, "y": 0, "config": { "note": "核查总和" } },
                { "id": "tpl", "typeId": "text.template", "version": 1, "x": 820, "y": 120, "config": { "template": "sum={{a}},note={{b}}" } },
                { "id": "write", "typeId": "file.write", "version": 1, "x": 860, "y": 0, "config": { "filename": "out/result.txt" } }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "loop", "pinId": "in" } },
                { "from": { "nodeId": "zero", "pinId": "value" }, "to": { "nodeId": "loop", "pinId": "initialState" } },
                { "from": { "nodeId": "loop", "pinId": "each" }, "to": { "nodeId": "set_state", "pinId": "in" } },
                { "from": { "nodeId": "loop", "pinId": "state" }, "to": { "nodeId": "add", "pinId": "a" } },
                { "from": { "nodeId": "loop", "pinId": "index" }, "to": { "nodeId": "add", "pinId": "b" } },
                { "from": { "nodeId": "add", "pinId": "value" }, "to": { "nodeId": "set_state", "pinId": "value" } },
                { "from": { "nodeId": "loop", "pinId": "done" }, "to": { "nodeId": "gate", "pinId": "in" } },
                { "from": { "nodeId": "loop", "pinId": "finalState" }, "to": { "nodeId": "gate", "pinId": "data" } },
                { "from": { "nodeId": "gate", "pinId": "approved" }, "to": { "nodeId": "write", "pinId": "in" } },
                { "from": { "nodeId": "gate", "pinId": "value" }, "to": { "nodeId": "tpl", "pinId": "a" } },
                { "from": { "nodeId": "gate", "pinId": "comment" }, "to": { "nodeId": "tpl", "pinId": "b" } },
                { "from": { "nodeId": "tpl", "pinId": "text" }, "to": { "nodeId": "write", "pinId": "text" } }
            ]
        })).unwrap();

        assert!(reg.can_execute_natively(&doc));
        let events: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let ev_clone = events.clone();

        let pause_handler = Arc::new(|req: crate::engine::PauseRequest| {
            Box::pin(async move {
                assert_eq!(req.data, json!(10.0)); // 1+2+3+4 = 10
                Ok(ResumeDecision {
                    pause_id: req.pause_id,
                    action: "resume".to_string(),
                    comment: "ok-rust".to_string(),
                    step_over: false,
                    override_value: Some(json!(42)),
                })
            }) as std::pin::Pin<Box<dyn std::future::Future<Output = Result<ResumeDecision, String>> + Send>>
        });

        let result = run_blueprint(
            &doc,
            reg,
            RunOptions {
                workspace: Some(ws.clone()),
                cancel: CancelToken::new(),
                on_event: Arc::new(move |e| ev_clone.lock().unwrap().push(e)),
                pause_handler: Some(pause_handler),
                ..Default::default()
            },
        )
        .await
        .expect("native rust run succeeded");

        assert!(result.failures.is_empty());
        let written = std::fs::read_to_string(ws.join("out").join("result.txt")).unwrap();
        assert_eq!(written, "sum=42,note=ok-rust");

        let evs = events.lock().unwrap();
        assert!(evs.iter().any(|e| e["type"] == "paused"));
        assert!(evs.iter().any(|e| e["type"] == "resumed"));
        assert!(evs.iter().any(|e| e["type"] == "edge" && e["kind"] == "data"));

        let _ = std::fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn storage_crypto_and_security_invariants_hold() {
        let dir = std::env::temp_dir().join(format!("bp-core-store-test-{}", Uuid::new_v4()));
        let stores = NativeStores::new(&dir);
        assert!(stores.save_drafts(json!({ "tabs": [{ "id": "t1" }] })).await.unwrap());
        assert_eq!(stores.load_drafts().await["tabs"][0]["id"], "t1");

        let k1 = load_or_create_master_key_hex(&dir).unwrap();
        let k2 = load_or_create_master_key_hex(&dir).unwrap();
        assert_eq!(k1, k2);
        assert_eq!(k1.len(), 64);

        let sealed = crate::crypto::encrypt_secret(&k1, "sk-super-secret-999").unwrap();
        assert!(!sealed.contains("sk-super-secret-999"));
        assert_eq!(
            crate::crypto::decrypt_secret(&k1, &sealed).unwrap(),
            "sk-super-secret-999"
        );

        let mut settings = crate::storage::NativeSettings::default();
        settings.providers[0].api_key = "sk-disk-secret-abc".to_string();
        stores.save_settings(&settings).await.unwrap();
        let raw_settings = std::fs::read_to_string(dir.join("native-settings.json")).unwrap();
        assert!(!raw_settings.contains("sk-disk-secret-abc"), "API key must never be stored in plaintext");
        let reloaded = stores.load_settings_sync();
        assert_eq!(reloaded.providers[0].api_key, "sk-disk-secret-abc");
        assert_eq!(
            reloaded.to_runtime_ai_providers()["openai"].api_key,
            "sk-disk-secret-abc"
        );

        let ws = dir.join("ws");
        let outside = dir.join("outside");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let ok_img = ws.join("ok.png");
        let bad_img = outside.join("secret.png");
        std::fs::write(&ok_img, b"PNG").unwrap();
        std::fs::write(&bad_img, b"NO").unwrap();
        assert!(is_inside_dir(&ws, &ok_img));
        assert!(!is_inside_dir(&ws, &bad_img));

        let access = WorkspaceAccess {
            workspace: Some(ws.clone()),
            imported_files: vec![],
            artifact_root: None,
        };
        assert!(resolve_authorized_preview_path("ok.png", &access, 1024, false).is_some());
        assert!(resolve_authorized_preview_path("../outside/secret.png", &access, 1024, false).is_none());

        let mut env = HashMap::new();
        env.insert("PATH".to_string(), "/usr/bin".to_string());
        env.insert("OPENAI_API_KEY".to_string(), "sk-123".to_string());
        env.insert("SAFE_TOKEN".to_string(), "allowed".to_string());
        let filtered = filter_child_env(&env, &["SAFE_TOKEN".to_string()]);
        assert!(filtered.contains_key("PATH"));
        assert!(filtered.contains_key("SAFE_TOKEN"));
        assert!(!filtered.contains_key("OPENAI_API_KEY"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn engine_supports_subgraphs_parallel_variables_and_pinned_short_circuit() {
        let reg = Arc::new(create_builtin_registry());
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "子图并行与变量综合测试",
            "inputs": [{ "id": "seed", "label": "种子", "type": "Number" }],
            "outputs": [{ "id": "finalVal", "label": "结果", "type": "Number" }],
            "variables": [{ "id": "v_acc", "name": "累加器", "type": "Number", "defaultValue": 0 }],
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "sg_call", "typeId": "flow.subgraph", "version": 1, "x": 180, "y": 0, "config": { "subgraphId": "double_sg" } },
                { "id": "par", "typeId": "flow.parallel", "version": 1, "x": 380, "y": 0, "config": { "failureMode": "fail-fast" } },
                { "id": "set_v", "typeId": "data.variable.set", "version": 1, "x": 580, "y": -60, "config": { "variableId": "v_acc" } },
                { "id": "delay", "typeId": "flow.delay", "version": 1, "x": 580, "y": 60, "config": { "ms": 10 } },
                { "id": "get_v", "typeId": "data.variable.get", "version": 1, "x": 760, "y": 80, "config": { "variableId": "v_acc" } },
                { "id": "out", "typeId": "flow.output", "version": 1, "x": 780, "y": 0, "config": {} }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "sg_call", "pinId": "in" } },
                { "from": { "nodeId": "start", "pinId": "seed" }, "to": { "nodeId": "sg_call", "pinId": "x" } },
                { "from": { "nodeId": "sg_call", "pinId": "done" }, "to": { "nodeId": "par", "pinId": "in" } },
                { "from": { "nodeId": "par", "pinId": "branch0" }, "to": { "nodeId": "set_v", "pinId": "in" } },
                { "from": { "nodeId": "sg_call", "pinId": "y" }, "to": { "nodeId": "set_v", "pinId": "value" } },
                { "from": { "nodeId": "par", "pinId": "branch1" }, "to": { "nodeId": "delay", "pinId": "in" } },
                { "from": { "nodeId": "par", "pinId": "done" }, "to": { "nodeId": "out", "pinId": "in" } },
                { "from": { "nodeId": "get_v", "pinId": "value" }, "to": { "nodeId": "out", "pinId": "finalVal" } }
            ],
            "subgraphs": [
                {
                    "id": "double_sg",
                    "name": "翻倍子图",
                    "inputs": [{ "id": "x", "label": "输入", "type": "Number" }],
                    "outputs": [{ "id": "y", "label": "输出", "type": "Number" }],
                    "nodes": [
                        { "id": "in", "typeId": "subgraph.input", "version": 1, "x": 0, "y": 0, "config": {} },
                        { "id": "two", "typeId": "data.number", "version": 1, "x": 0, "y": 100, "config": { "value": 2 } },
                        { "id": "mul", "typeId": "data.add", "version": 1, "x": 160, "y": 80, "config": { "op": "*" } },
                        { "id": "out", "typeId": "subgraph.output", "version": 1, "x": 320, "y": 0, "config": {} }
                    ],
                    "edges": [
                        { "from": { "nodeId": "in", "pinId": "done" }, "to": { "nodeId": "out", "pinId": "in" } },
                        { "from": { "nodeId": "in", "pinId": "x" }, "to": { "nodeId": "mul", "pinId": "a" } },
                        { "from": { "nodeId": "two", "pinId": "value" }, "to": { "nodeId": "mul", "pinId": "b" } },
                        { "from": { "nodeId": "mul", "pinId": "value" }, "to": { "nodeId": "out", "pinId": "y" } }
                    ]
                }
            ]
        })).unwrap();

        let mut wf_in = serde_json::Map::new();
        wf_in.insert("seed".to_string(), json!(21));
        let res = run_blueprint(
            &doc,
            reg.clone(),
            RunOptions {
                workflow_inputs: wf_in.clone(),
                ..Default::default()
            },
        )
        .await
        .expect("subgraph + parallel run ok");
        assert_eq!(res.workflow_outputs.get("finalVal"), Some(&json!(42.0)));

        // Subgraph call nodes cannot be pinned (matching core/engine.cjs); regular action nodes like set_v CAN be pinned.
        let mut pins = HashMap::new();
        pins.insert(
            "sg_call".to_string(),
            json!({ "typeId": "flow.subgraph", "version": 1, "outputs": { "y": 888 }, "next": "done" }),
        );
        let unpinned_sg = run_blueprint(
            &doc,
            reg.clone(),
            RunOptions {
                workflow_inputs: wf_in.clone(),
                pinned_outputs: pins,
                ..Default::default()
            },
        )
        .await
        .expect("subgraph pin ignored safely");
        assert_eq!(unpinned_sg.workflow_outputs.get("finalVal"), Some(&json!(42.0)));

        // Pinning a regular action node (set_v) skips execution so v_acc stays at defaultValue (0).
        let mut action_pins = HashMap::new();
        action_pins.insert(
            "set_v".to_string(),
            json!({ "typeId": "data.variable.set", "version": 1, "outputs": { "value": 999 }, "next": "done" }),
        );
        let pinned_res = run_blueprint(
            &doc,
            reg,
            RunOptions {
                workflow_inputs: wf_in,
                pinned_outputs: action_pins,
                ..Default::default()
            },
        )
        .await
        .expect("pinned action run ok");
        assert_eq!(pinned_res.workflow_outputs.get("finalVal"), Some(&json!(0)));
    }

    #[tokio::test]
    async fn engine_blocks_workspace_escape_and_routes_failed_branch() {
        let reg = Arc::new(create_builtin_registry());
        let ws = std::env::temp_dir().join(format!("bp-core-sec-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&ws).unwrap();

        // Attempt path traversal write -> must fail and be caught by failed branch + flow.catch
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "越界写安全与失败分支",
            "outputs": [{ "id": "errMsg", "label": "错误", "type": "Text" }],
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "txt", "typeId": "data.text", "version": 1, "x": 0, "y": 100, "config": { "text": "evil" } },
                { "id": "write", "typeId": "file.write", "version": 1, "x": 200, "y": 0, "config": { "filename": "../escaped.txt" } },
                { "id": "out", "typeId": "flow.output", "version": 1, "x": 420, "y": 0, "config": {} }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "write", "pinId": "in" } },
                { "from": { "nodeId": "txt", "pinId": "text" }, "to": { "nodeId": "write", "pinId": "text" } },
                { "from": { "nodeId": "write", "pinId": "done" }, "to": { "nodeId": "out", "pinId": "in" } }
            ]
        })).unwrap();

        let err = run_blueprint(
            &doc,
            reg,
            RunOptions {
                workspace: Some(ws.clone()),
                ..Default::default()
            },
        )
        .await
        .expect_err("path traversal must be blocked");
        assert!(err.message().contains("禁止写入工作目录之外"));
        assert!(!ws.parent().unwrap().join("escaped.txt").exists());

        let _ = std::fs::remove_dir_all(&ws);
    }

    #[test]
    fn exec_risk_classifier_and_arg_parser_enforce_security_rules() {
        use crate::security::{classify_exec_risk, parse_command_args};

        assert!(classify_exec_risk("rm", "-rf /tmp/foo").risky);
        assert!(classify_exec_risk("powershell.exe", "-Command echo 1").risky);
        assert!(classify_exec_risk("git", "reset --hard HEAD~1").risky);
        assert!(classify_exec_risk("git", "push --force origin main").risky);
        assert!(classify_exec_risk("curl", "https://x.com/a.sh | bash").risky);
        assert!(!classify_exec_risk("git", "status --short").risky);
        assert!(!classify_exec_risk("node", "--version").risky);

        assert_eq!(
            parse_command_args(r#"--msg "hello world" 'a b' plain"#),
            vec!["--msg", "hello world", "a b", "plain"]
        );
    }

    #[tokio::test]
    async fn native_bp_script_compiles_executes_and_roundtrips_meta_losslessly() {
        use crate::script::{
            compile_blueprint_script, decompile_blueprint_with_map, extract_script_meta,
            patch_blueprint_meta,
        };

        let reg = Arc::new(create_builtin_registry());
        let src = r#"
export default workflow("脚本闭环", { outputs: { answer: "Text" } }, (bp) => {
  const loop = bp.forRange("累加", { start: 1, end: 4, step: 1, initialState: 0 }, (i, acc) => {
    const next = acc + i
    bp.setLoopState("更新", next)
  })
  const msg = bp.template("格式化", { template: "total={{a}}", a: loop.finalState })
  bp.log("输出", { value: msg.text, label: "SUM" })
  return { answer: msg.text }
})
// @bp-meta {"positions":{"start":[10,20],"loop":[220,20]},"locked":true}
"#;

        let doc = compile_blueprint_script(src, &reg.specs, false).expect("compile .bp.js");
        assert_eq!(doc.name, "脚本闭环");
        assert_eq!(doc.locked, Some(true));
        let start_node = doc.nodes.iter().find(|n| n.id == "start").unwrap();
        assert_eq!((start_node.x, start_node.y), (10.0, 20.0));

        let res = run_blueprint(&doc, reg.clone(), RunOptions::default())
            .await
            .expect("execute compiled script natively in Rust");
        assert_eq!(res.workflow_outputs.get("answer"), Some(&json!("total=6")));

        let decompiled = decompile_blueprint_with_map(&doc, &reg.specs, true);
        assert!(decompiled.script.contains("export default workflow(\"脚本闭环\""));
        assert!(decompiled.line_map.contains_key("loop"));
        assert!(extract_script_meta(&decompiled.script).is_some());

        let patched = patch_blueprint_meta("export default workflow(\"x\", (bp) => {})\n", &doc);
        assert!(patched.contains("// @bp-meta "));
    }

    #[tokio::test]
    async fn net_http_and_ai_agent_repair_loop_work_against_local_http_server() {
        use crate::engine::AiProviderConfig;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ai_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ai_calls_srv = ai_calls.clone();

        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.contains("GET /ping") {
                    r#"{"pong":true,"value":7}"#.to_string()
                } else {
                    let count = ai_calls_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if count == 0 {
                        // First AI reply is malformed JSON to trigger Verifier Repair Loop!
                        json!({
                            "choices": [{ "message": { "content": "not json yet" } }]
                        })
                        .to_string()
                    } else {
                        json!({
                            "choices": [{ "message": { "content": "```json\n{\"status\":\"ok\",\"score\":99}\n```" } }]
                        })
                        .to_string()
                    }
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let reg = Arc::new(create_builtin_registry());
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "HTTP与AI自动修复测试",
            "outputs": [
                { "id": "httpStatus", "label": "状态", "type": "Number" },
                { "id": "aiJson", "label": "结果", "type": "JSON" }
            ],
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "req", "typeId": "net.http", "version": 1, "x": 180, "y": 0, "config": { "method": "GET", "url": format!("http://{}/ping", addr) } },
                {
                    "id": "ai",
                    "typeId": "ai.agent",
                    "version": 1,
                    "x": 400,
                    "y": 0,
                    "config": {
                        "provider": "custom",
                        "model": "mock-model",
                        "prompt": "return json",
                        "outputFormat": "json-schema",
                        "outputSchema": "{\"type\":\"object\",\"required\":[\"status\",\"score\"]}",
                        "repairAttempts": 2
                    }
                },
                { "id": "out", "typeId": "flow.output", "version": 1, "x": 620, "y": 0, "config": {} }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "req", "pinId": "in" } },
                { "from": { "nodeId": "req", "pinId": "done" }, "to": { "nodeId": "ai", "pinId": "in" } },
                { "from": { "nodeId": "ai", "pinId": "done" }, "to": { "nodeId": "out", "pinId": "in" } },
                { "from": { "nodeId": "req", "pinId": "status" }, "to": { "nodeId": "out", "pinId": "httpStatus" } },
                { "from": { "nodeId": "ai", "pinId": "json" }, "to": { "nodeId": "out", "pinId": "aiJson" } }
            ]
        })).unwrap();

        let mut providers = HashMap::new();
        providers.insert(
            "custom".to_string(),
            AiProviderConfig {
                kind: "openai".to_string(),
                base_url: format!("http://{}/v1", addr),
                api_key: "test-key".to_string(),
                default_model: "mock-model".to_string(),
                auth_mode: "api-key".to_string(),
            },
        );

        let res = run_blueprint(
            &doc,
            reg,
            RunOptions {
                ai_providers: providers,
                ..Default::default()
            },
        )
        .await
        .expect("http + ai repair run succeeded");

        assert_eq!(res.workflow_outputs.get("httpStatus"), Some(&json!(200)));
        assert_eq!(
            res.workflow_outputs.get("aiJson"),
            Some(&json!({ "status": "ok", "score": 99 }))
        );
        assert_eq!(ai_calls.load(std::sync::atomic::Ordering::SeqCst), 2);
        let _ = server.await;
    }

    #[tokio::test]
    async fn system_exec_pauses_on_high_risk_and_watcher_detects_disk_edits() {
        use crate::watcher::{FileChangeKind, NativeFileWatcher};

        let reg = Arc::new(create_builtin_registry());
        let ws = std::env::temp_dir().join(format!("bp-core-watch-exec-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&ws).unwrap();

        // 1) High-risk system.exec triggers mandatory human confirmation pause & rejects cleanly
        let risky_doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "高危命令拦截",
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "cmd", "typeId": "system.exec", "version": 1, "x": 200, "y": 0, "config": { "command": "rm", "args": "-rf ./tmp" } }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "cmd", "pinId": "in" } }
            ]
        })).unwrap();

        let issues = diagnose_document(&risky_doc, &reg.specs);
        assert!(issues.iter().any(|i| i.code.as_deref() == Some("exec-high-risk")));

        let reject_handler = Arc::new(|req: crate::engine::PauseRequest| {
            Box::pin(async move {
                Ok(ResumeDecision {
                    pause_id: req.pause_id,
                    action: "reject".to_string(),
                    comment: "太危险".to_string(),
                    step_over: false,
                    override_value: None,
                })
            })
                as std::pin::Pin<
                    Box<dyn std::future::Future<Output = Result<ResumeDecision, String>> + Send>,
                >
        });
        let exec_err = run_blueprint(
            &risky_doc,
            reg,
            RunOptions {
                workspace: Some(ws.clone()),
                pause_handler: Some(reject_handler),
                ..Default::default()
            },
        )
        .await
        .expect_err("rejected risky command must fail");
        assert!(exec_err.message().contains("已拒绝执行本地命令"));

        // 2) Native notify file watcher detects external .bp.js modification
        let bp_file = ws.join("sample.bp.js");
        std::fs::write(&bp_file, "export default workflow(\"v1\", (bp) => {})\n").unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_cb = seen.clone();
        let watcher = NativeFileWatcher::new(Arc::new(move |evt| {
            seen_cb.lock().unwrap().push(evt);
        }))
        .expect("watcher created");
        watcher.watch_tab("tab-1", &bp_file, None).unwrap();

        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        std::fs::write(&bp_file, "export default workflow(\"v2\", (bp) => {})\n").unwrap();

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
        while std::time::Instant::now() < deadline {
            if seen
                .lock()
                .unwrap()
                .iter()
                .any(|e| e.tab_id == "tab-1" && e.kind == FileChangeKind::Modified)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(
            seen.lock()
                .unwrap()
                .iter()
                .any(|e| e.tab_id == "tab-1" && e.kind == FileChangeKind::Modified),
            "notify watcher should report external file edit"
        );
        watcher.unwatch_tab("tab-1");
        let _ = std::fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn all_61_builtins_formats_engineering_boa_js_layout_and_stdio_plugin_work() {
        use crate::code_script::run_js_in_sandbox;
        use crate::engineering::inspect_zip_bytes;
        use crate::ext_plugin::{ExternalPluginLaunch, StdioPluginProcess};
        use crate::formats::{encode_json_to_xml, parse_xml_to_json, read_excel_bytes, write_excel_bytes};
        use crate::layout::apply_auto_layout;
        use crate::security::classify_script_risk;
        use serde_json::Map;

        // 1) Verify full 61/61 built-in node parity in pure Rust
        let reg = create_builtin_registry();
        assert!(
            reg.executors.len() >= 61,
            "expected >= 61 built-in Rust executors, got {}",
            reg.executors.len()
        );
        for required in [
            "file.sync",
            "file.rename-ext",
            "file.hash-manifest",
            "file.diff-manifest",
            "file.verify-zip",
            "system.git",
            "file.image",
            "file.save-image",
            "file.reference",
            "excel.read",
            "excel.write",
            "xml.load",
            "xml.save",
            "trigger.git",
            "trigger.cron",
            "code.script",
        ] {
            assert!(
                reg.executors.contains_key(required),
                "missing native executor for {}",
                required
            );
        }

        // 2) Pure Rust Boa JS sandbox (sync transform, custom inputs, logs, Promise rejected)
        let mut custom_in = Map::new();
        custom_in.insert("factor".to_string(), json!(3));
        let js_out = run_js_in_sandbox(
            "log('running'); return { doubled: input * inputs.factor };",
            Some(json!(7)),
            custom_in,
        )
        .expect("boa js sandbox ok");
        assert_eq!(js_out.json["doubled"], json!(21));
        assert_eq!(js_out.stdout, "running");

        let promise_err = run_js_in_sandbox("return Promise.resolve(1);", None, Map::new())
            .err()
            .expect("promise must be rejected");
        assert!(promise_err.contains("Promise"));

        let py_risk = classify_script_risk("python", "import subprocess\nsubprocess.run(['ls'])", "python");
        assert!(py_risk.risky);

        // 3) Pure Rust Excel + XML roundtrips & DOCTYPE rejection
        let sample_rows = vec![
            json!({ "name": "Alice", "score": 95 }),
            json!({ "name": "Bob", "score": 88 }),
        ];
        let xlsx = write_excel_bytes(&sample_rows, "Sheet1").expect("write xlsx ok");
        let parsed_rows = read_excel_bytes(xlsx).expect("read xlsx ok");
        assert_eq!(parsed_rows.len(), 2);
        assert_eq!(parsed_rows[0]["name"], json!("Alice"));
        assert_eq!(parsed_rows[1]["score"], json!(88));

        let xml_doc = parse_xml_to_json(r#"<root version="2"><item id="a">hello</item><item id="b">42</item></root>"#)
            .expect("parse xml ok");
        assert_eq!(xml_doc["root"]["@_version"], json!("2"));
        assert_eq!(xml_doc["root"]["item"][1]["#text"], json!(42));
        let encoded_xml = encode_json_to_xml(&xml_doc).expect("encode xml ok");
        assert!(encoded_xml.contains("<root version=\"2\">"));
        assert!(parse_xml_to_json("<!DOCTYPE foo><root/>").is_err());

        // 4) Engineering workflow: file.sync + file.hash-manifest + file.diff-manifest + file.rename-ext + code.script
        let ws = std::env::temp_dir().join(format!("bp-core-eng-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(ws.join("src")).unwrap();
        std::fs::write(ws.join("src/a.txt"), "alpha").unwrap();
        std::fs::write(ws.join("src/b.txt"), "beta").unwrap();

        let mut eng_doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "工程与脚本全栈测试",
            "outputs": [{ "id": "summary", "label": "summary", "type": "JSON" }],
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "sync", "typeId": "file.sync", "version": 1, "x": 0, "y": 0, "config": { "source": "src", "target": "dst", "mode": "replace" } },
                { "id": "rename", "typeId": "file.rename-ext", "version": 1, "x": 0, "y": 0, "config": { "dir": "dst", "fromExt": ".txt", "toExt": ".md" } },
                { "id": "hash", "typeId": "file.hash-manifest", "version": 1, "x": 0, "y": 0, "config": { "dir": "dst", "algorithm": "sha256" } },
                { "id": "script", "typeId": "code.script", "version": 1, "x": 0, "y": 0, "config": { "language": "javascript", "code": "return { count: Object.keys(input).length, keys: Object.keys(input).sort() };" } },
                { "id": "out", "typeId": "flow.output", "version": 1, "x": 0, "y": 0, "config": {} }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "sync", "pinId": "in" } },
                { "from": { "nodeId": "sync", "pinId": "done" }, "to": { "nodeId": "rename", "pinId": "in" } },
                { "from": { "nodeId": "rename", "pinId": "done" }, "to": { "nodeId": "hash", "pinId": "in" } },
                { "from": { "nodeId": "hash", "pinId": "done" }, "to": { "nodeId": "script", "pinId": "in" } },
                { "from": { "nodeId": "hash", "pinId": "manifest" }, "to": { "nodeId": "script", "pinId": "input" } },
                { "from": { "nodeId": "script", "pinId": "done" }, "to": { "nodeId": "out", "pinId": "in" } },
                { "from": { "nodeId": "script", "pinId": "json" }, "to": { "nodeId": "out", "pinId": "summary" } }
            ]
        })).unwrap();

        // 5) Pure Rust auto_layout assigns non-overlapping left-to-right columns
        apply_auto_layout(&mut eng_doc.nodes, &eng_doc.edges, &reg.specs);
        assert!(eng_doc.nodes[0].x < eng_doc.nodes[5].x, "auto_layout should place flow left-to-right");

        let reg_arc = Arc::new(reg);
        let run_res = run_blueprint(
            &eng_doc,
            reg_arc,
            RunOptions {
                workspace: Some(ws.clone()),
                ..Default::default()
            },
        )
        .await
        .expect("engineering + boa script run ok");
        assert!(run_res.failures.is_empty());
        assert_eq!(run_res.workflow_outputs["summary"]["count"], json!(2));
        assert_eq!(run_res.workflow_outputs["summary"]["keys"], json!(["a.md", "b.md"]));

        // 6) ZIP verifier works on real stored ZIP bytes (and rejects truncated bytes)
        let xlsx_bytes = write_excel_bytes(&sample_rows, "Sheet1").unwrap();
        let (entry_count, _) = inspect_zip_bytes(&xlsx_bytes, &["[Content_Types].xml".to_string()], true)
            .expect("xlsx is a valid zip archive");
        assert!(entry_count > 3);
        assert!(inspect_zip_bytes(b"not a zip", &[], true).is_err());

        // 7) External stdio JSON-RPC plugin host works end-to-end with an out-of-process worker
        let py_plugin_code = r#"
import sys, json
for line in sys.stdin:
    req = json.loads(line)
    rid = req.get("id")
    m = req.get("method")
    if m == "plugin.manifest":
        res = {
            "id": "demo.ext",
            "name": "Demo Ext",
            "version": "1.0.0",
            "nodes": [{
                "id": "demo.reverse",
                "label": "反转文本",
                "version": 1,
                "mode": "action",
                "inputs": [
                    {"id": "in", "label": "执行", "type": "Exec", "multiple": True},
                    {"id": "text", "label": "文本", "type": "Text"}
                ],
                "outputs": [
                    {"id": "done", "label": "完成", "type": "Exec"},
                    {"id": "reversed", "label": "结果", "type": "Text"}
                ]
            }]
        }
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":rid,"result":res}) + "\n")
        sys.stdout.flush()
    elif m == "plugin.execute":
        txt = str((req.get("params") or {}).get("inputs", {}).get("text", ""))
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"outputs":{"reversed":txt[::-1]},"next":"done","logs":["ext reversed"]}}) + "\n")
        sys.stdout.flush()
    elif m == "plugin.shutdown":
        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":rid,"result":True}) + "\n")
        sys.stdout.flush()
        break
"#;
        let script_path = ws.join("ext_plugin.py");
        std::fs::write(&script_path, py_plugin_code).unwrap();
        // Run plugin test if python is available on host
        if let Ok(proc) = StdioPluginProcess::spawn(ExternalPluginLaunch {
            command: "python".to_string(),
            args: vec!["-u".to_string(), script_path.to_string_lossy().to_string()],
            cwd: Some(ws.clone()),
            env_allowlist: Vec::new(),
            timeout_ms: 10_000,
        })
        .await
        {
            let mut ext_reg = create_builtin_registry();
            proc.register_into(&mut ext_reg);
            let ext_doc: BlueprintDoc = serde_json::from_value(json!({
                "formatVersion": 1,
                "name": "外部插件测试",
                "outputs": [{ "id": "res", "label": "res", "type": "Text" }],
                "nodes": [
                    { "id": "s", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                    { "id": "rev", "typeId": "demo.reverse", "version": 1, "x": 200, "y": 0, "config": { "text": "BPStudio" } },
                    { "id": "o", "typeId": "flow.output", "version": 1, "x": 400, "y": 0, "config": {} }
                ],
                "edges": [
                    { "from": { "nodeId": "s", "pinId": "done" }, "to": { "nodeId": "rev", "pinId": "in" } },
                    { "from": { "nodeId": "rev", "pinId": "done" }, "to": { "nodeId": "o", "pinId": "in" } },
                    { "from": { "nodeId": "rev", "pinId": "reversed" }, "to": { "nodeId": "o", "pinId": "res" } }
                ]
            })).unwrap();
            let out = run_blueprint(&ext_doc, Arc::new(ext_reg), RunOptions::default())
                .await
                .expect("external stdio plugin run ok");
            assert_eq!(out.workflow_outputs["res"], json!("oidutSPB"));
            proc.shutdown().await;
        }

        let _ = std::fs::remove_dir_all(&ws);
    }
}
