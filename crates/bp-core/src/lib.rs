pub mod builtins;
pub mod compiler;
pub mod cron;
pub mod crypto;
pub mod diagnostics;
pub mod engine;
pub mod ports;
pub mod security;
pub mod storage;
pub mod types;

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
}
