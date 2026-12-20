pub mod audit;
pub mod agent_tools;
pub mod ai_http;
pub mod builtins;
pub mod catalog;
pub mod cli_runners;
pub mod code_script;
pub mod compiler;
pub mod cron;
pub mod crypto;
pub mod diagnostics;
pub mod editor;
pub mod engine;
pub mod engineering;
pub mod ext_plugin;
mod external;
mod file_targets;
pub mod formats;
pub mod layout;
pub mod live_tasks;
pub mod mcp_bridge;
pub mod net_exec;
pub mod ports;
pub mod replay_spill;
pub mod script;
pub mod security;
pub mod storage;
mod subgraphs;
pub mod trigger_watch;
pub mod triggers;
pub mod types;
pub mod watcher;
pub mod workspace_diff;

pub const BLUEPRINT_EXT: &str = ".bp";
pub const BLUEPRINT_EXT_NAME: &str = "bp";
pub(crate) const MAX_EXTERNAL_BLUEPRINT_DEPTH: usize = 5;

pub fn is_blueprint_path(path: impl AsRef<std::path::Path>) -> bool {
    let path = path.as_ref();
    if let Some(raw) = path.to_str() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.ends_with(['/', '\\']) {
            return false;
        }
        return std::path::Path::new(trimmed)
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case(BLUEPRINT_EXT_NAME));
    }
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case(BLUEPRINT_EXT_NAME))
}

pub fn strip_blueprint_ext(name: &str) -> &str {
    if name.len() > BLUEPRINT_EXT.len() {
        let split = name.len() - BLUEPRINT_EXT.len();
        if name.is_char_boundary(split) && name[split..].eq_ignore_ascii_case(BLUEPRINT_EXT) {
            return &name[..split];
        }
    }
    name
}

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
                    ..Default::default()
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
    async fn engine_resolves_paths_relative_to_blueprint_and_supports_absolute_paths() {
        let reg = Arc::new(create_builtin_registry());
        let ws = std::env::temp_dir().join(format!("bp-core-sec-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&ws).unwrap();

        let blueprint_dir = ws.join("blueprints");
        std::fs::create_dir_all(&blueprint_dir).unwrap();
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "跨目录文件读写",
            "outputs": [{ "id": "errMsg", "label": "错误", "type": "Text" }],
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "txt", "typeId": "data.text", "version": 1, "x": 0, "y": 100, "config": { "text": "cross-dir" } },
                { "id": "write", "typeId": "file.write", "version": 1, "x": 200, "y": 0, "config": { "filename": "../escaped.txt" } },
                { "id": "out", "typeId": "flow.output", "version": 1, "x": 420, "y": 0, "config": {} }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "write", "pinId": "in" } },
                { "from": { "nodeId": "txt", "pinId": "text" }, "to": { "nodeId": "write", "pinId": "text" } },
                { "from": { "nodeId": "write", "pinId": "done" }, "to": { "nodeId": "out", "pinId": "in" } }
            ]
        })).unwrap();

        run_blueprint(
            &doc,
            reg,
            RunOptions {
                workspace: Some(blueprint_dir),
                ..Default::default()
            },
        )
        .await
        .expect("relative parent path");
        let outside = ws.join("escaped.txt");
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "cross-dir");
        let abs = outside.to_str().unwrap();
        for write in [true, false] {
            assert_eq!(crate::security::resolve_workspace_io_path(abs, None, &[], write).unwrap(),
                outside.canonicalize().unwrap());
        }
        assert!(crate::security::resolve_workspace_io_path("", None, &[], true).is_err());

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

        let doc = compile_blueprint_script(src, &reg.specs, false).expect("compile .bp");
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
    async fn if_without_else_falls_through_to_following_statements() {
        use crate::script::compile_blueprint_script;

        let reg = Arc::new(create_builtin_registry());
        let src = r#"
export default workflow("无 else 汇合", { inputs: { flag: "Boolean" }, outputs: { out: "Text", via: "Text" } }, (bp, input) => {
  const lp = bp.forRange("单轮", { start: 0, end: 1, step: 1, initialState: "init" }, (_i, st) => {
    if (input.flag) {
      bp.setLoopState("命中", "hit")
    }
    const after = bp.text("后续节点", { text: "reached" })
    bp.log("继续执行", { value: after.text })
  })
  if (input.flag) {
    bp.log("顶层命中", { value: "yes" })
  }
  const tail = bp.text("收尾", { text: "ok" })
  return { out: tail.text, via: lp.finalState }
})
"#;
        let doc = compile_blueprint_script(src, &reg.specs, false).expect("compile if without else");
        assert!(
            doc.edges.iter().any(|e| e.from.pin_id == "false"),
            "flow.if without else must connect false pin to following statements"
        );

        let mut opts_false = RunOptions::default();
        opts_false.workflow_inputs.insert("flag".to_string(), json!(false));
        let res_false = run_blueprint(&doc, reg.clone(), opts_false).await.expect("run false");
        assert!(res_false.failures.is_empty());
        assert_eq!(res_false.workflow_outputs.get("out"), Some(&json!("ok")));
        assert_eq!(res_false.workflow_outputs.get("via"), Some(&json!("init")));

        let mut opts_true = RunOptions::default();
        opts_true.workflow_inputs.insert("flag".to_string(), json!(true));
        let res_true = run_blueprint(&doc, reg.clone(), opts_true).await.expect("run true");
        assert!(res_true.failures.is_empty());
        assert_eq!(res_true.workflow_outputs.get("out"), Some(&json!("ok")));
        assert_eq!(res_true.workflow_outputs.get("via"), Some(&json!("hit")));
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
                cli_path: String::new(),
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
                    ..Default::default()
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

        // 2) Native notify file watcher detects external .bp modification
        let bp_file = ws.join("sample.bp");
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
    async fn builtin_catalog_parity_formats_engineering_boa_js_layout_and_stdio_plugin_work() {
        use crate::code_script::run_js_in_sandbox;
        use crate::engineering::inspect_zip_bytes;
        use crate::ext_plugin::{ExternalPluginLaunch, StdioPluginProcess};
        use crate::formats::{encode_json_to_xml, parse_xml_to_json, read_excel_bytes, write_excel_bytes};
        use crate::layout::apply_auto_layout;
        use crate::security::classify_script_risk;
        use serde_json::Map;

        // The catalog and the executable registry must contain exactly the same builtins.
        let reg = create_builtin_registry();
        let catalog = crate::catalog::builtin_catalog_ref()["registry"].as_object().unwrap();
        assert_eq!(reg.executors.len(), catalog.len());
        assert_eq!(reg.specs.len(), catalog.len());
        for id in catalog.keys() {
            assert!(reg.executors.contains_key(id) && reg.specs.contains_key(id), "{id}");
        }
        for required in [
            "flow.call-blueprint",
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
            timeout_ms: 10_000,
            ..Default::default()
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

    #[tokio::test]
    async fn bpta1_settings_decryption_ai_eligibility_and_single_node_replay_work() {
        use crate::ai_http::can_ai_node_run_natively_with_context;
        use crate::crypto::{decrypt_bpta1_secret, encrypt_bpta1_secret, load_or_create_master_key_hex};
        use crate::engine::NodeRunOptions;
        use crate::storage::load_service_settings_runtime;
        use crate::types::NodeInstance;

        let dir = std::env::temp_dir().join(format!("bp-core-bpta1-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let key = load_or_create_master_key_hex(&dir).expect("master key");
        let sealed = encrypt_bpta1_secret(Some(&key), "sk-bpta1-secret-999").unwrap();
        assert!(sealed.starts_with("enc:"));
        assert_eq!(decrypt_bpta1_secret(Some(&key), &sealed), "sk-bpta1-secret-999");

        let settings_json = json!({
            "version": 2,
            "providers": {
                "codex": {
                    "endpoint": "https://api.openai.com/v1/responses",
                    "model": "gpt-4.1-mini",
                    "apiKey": sealed,
                    "authMode": "codex-cli"
                },
                "deepseek": {
                    "endpoint": "https://api.deepseek.com/v1/chat/completions",
                    "model": "deepseek-chat",
                    "apiKey": encrypt_bpta1_secret(Some(&key), "sk-deepseek-ok").unwrap(),
                    "authMode": "api-key"
                }
            },
            "agents": [
                {
                    "id": "agent-ds",
                    "name": "DeepSeek Assistant",
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "systemPrompt": "be terse",
                    "skills": [],
                    "mcpServers": []
                }
            ],
            "plugins": { "allowExternal": false, "trustedIds": [], "disabledIds": [] },
            "security": { "allowedExecEnvVars": ["CUSTOM_VAR"] }
        });
        std::fs::write(
            dir.join("service-settings.json"),
            serde_json::to_string_pretty(&settings_json).unwrap(),
        )
        .unwrap();

        let runtime = load_service_settings_runtime(&dir, Some(&key));
        assert_eq!(runtime.ai_providers["deepseek"].api_key, "sk-deepseek-ok");
        assert_eq!(runtime.ai_providers["codex"].auth_mode, "codex-cli");
        assert_eq!(runtime.allowed_exec_env_vars, vec!["CUSTOM_VAR".to_string()]);
        assert!(!runtime.allow_external_plugins);

        // Codex in codex-cli mode NOW qualifies natively via pure-Rust cli_runners
        let cli_node: NodeInstance = serde_json::from_value(json!({
            "id": "a1", "typeId": "ai.agent", "version": 1, "x": 0, "y": 0,
            "config": { "agentId": "inline", "provider": "codex" }
        })).unwrap();
        assert!(can_ai_node_run_natively_with_context(
            &cli_node,
            &[],
            &runtime.ai_providers,
            &runtime.ai_agents
        ));

        // Agent profile using DeepSeek API key MUST qualify as native HTTP
        let ds_node: NodeInstance = serde_json::from_value(json!({
            "id": "a2", "typeId": "ai.agent", "version": 1, "x": 0, "y": 0,
            "config": { "agentId": "agent-ds", "provider": "codex" }
        })).unwrap();
        assert!(can_ai_node_run_natively_with_context(
            &ds_node,
            &[],
            &runtime.ai_providers,
            &runtime.ai_agents
        ));

        // Single-node & run-from-node replay execution using action nodes (code.script JS)
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "Replay Test",
            "outputs": [{ "id": "res", "label": "res", "type": "Text" }],
            "nodes": [
                { "id": "s", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "n1", "typeId": "code.script", "version": 1, "x": 200, "y": 0, "config": { "language": "js", "code": "return 'from n1';" } },
                { "id": "n2", "typeId": "code.script", "version": 1, "x": 400, "y": 0, "config": { "language": "js", "code": "return String(input ?? '') + '!';" } },
                { "id": "o", "typeId": "flow.output", "version": 1, "x": 600, "y": 0, "config": {} }
            ],
            "edges": [
                { "from": { "nodeId": "s", "pinId": "done" }, "to": { "nodeId": "n1", "pinId": "in" } },
                { "from": { "nodeId": "n1", "pinId": "done" }, "to": { "nodeId": "n2", "pinId": "in" } },
                { "from": { "nodeId": "n1", "pinId": "text" }, "to": { "nodeId": "n2", "pinId": "input" } },
                { "from": { "nodeId": "n2", "pinId": "done" }, "to": { "nodeId": "o", "pinId": "in" } },
                { "from": { "nodeId": "n2", "pinId": "text" }, "to": { "nodeId": "o", "pinId": "res" } }
            ]
        })).unwrap();

        let reg = Arc::new(create_builtin_registry());
        let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let ev_sink = events.clone();
        let from_res = run_blueprint(
            &doc,
            reg.clone(),
            RunOptions {
                node_run: Some(NodeRunOptions {
                    node_id: "n2".to_string(),
                    mode: "from".to_string(),
                    subgraph_id: None,
                    snapshot: Some(json!({
                        "nodeId": "n2",
                        "continuation": {
                            "outputs": [
                                { "nodeId": "n1", "typeId": "code.script", "version": 1, "values": { "text": "Hello Rust" } }
                            ],
                            "variables": {}
                        }
                    })),
                    only_indices: None,
                }),
                on_event: Arc::new(move |e| ev_sink.lock().unwrap().push(e)),
                ..Default::default()
            },
        )
        .await
        .expect("run-from-node ok");
        assert_eq!(from_res.workflow_outputs["res"], json!("Hello Rust!"));
        let ran_n1 = events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.get("type") == Some(&json!("node")) && e.get("nodeId") == Some(&json!("n1")));
        assert!(!ran_n1, "upstream node n1 must not re-run in from-mode replay");

        // Single-node mode: only n2 runs, downstream o MUST NOT run
        let single_events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let single_sink = single_events.clone();
        let single_res = run_blueprint(
            &doc,
            reg,
            RunOptions {
                node_run: Some(NodeRunOptions {
                    node_id: "n2".to_string(),
                    mode: "single".to_string(),
                    subgraph_id: None,
                    snapshot: Some(json!({
                        "nodeId": "n2",
                        "inputs": { "input": ["SingleOnly"] },
                        "variables": {}
                    })),
                    only_indices: None,
                }),
                on_event: Arc::new(move |e| single_sink.lock().unwrap().push(e)),
                ..Default::default()
            },
        )
        .await
        .expect("single-node ok");
        assert!(single_res.workflow_outputs.is_empty());
        let ran_o = single_events
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.get("type") == Some(&json!("node")) && e.get("nodeId") == Some(&json!("o")));
        assert!(!ran_o, "downstream node o must not run in single mode");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn philosophy_alignment_catalog_hydration_audit_tiers_and_anti_blackbox_diagnostics() {
        use crate::types::{resolve_audit_tier, NodeInstance};

        let mut reg = create_builtin_registry();
        let mini_catalog = json!({
            "registry": {
                "ai.agent": {
                    "audit": { "tier": "cost", "label": "AI 推理" }
                },
                "code.script": {
                    "audit": {
                        "tier": "pure",
                        "label": "脚本变换",
                        "byConfig": {
                            "field": "language",
                            "map": {
                                "python": { "tier": "side-effect", "label": "Python 脚本（可读写工作区）" }
                            }
                        }
                    }
                }
            }
        });
        reg.hydrate_metadata_from_catalog(&mini_catalog);

        let ai_node: NodeInstance = serde_json::from_value(json!({
            "id": "a1", "typeId": "ai.agent", "version": 1, "x": 0, "y": 0, "config": {}
        }))
        .unwrap();
        let js_node: NodeInstance = serde_json::from_value(json!({
            "id": "s1", "typeId": "code.script", "version": 1, "x": 0, "y": 0,
            "config": { "language": "javascript", "code": "return input" }
        }))
        .unwrap();
        let py_node: NodeInstance = serde_json::from_value(json!({
            "id": "s2", "typeId": "code.script", "version": 1, "x": 0, "y": 0,
            "config": { "language": "python", "code": "RESULT = 1" }
        }))
        .unwrap();

        assert_eq!(
            resolve_audit_tier(&ai_node, reg.specs.get("ai.agent")),
            "cost"
        );
        assert_eq!(
            resolve_audit_tier(&js_node, reg.specs.get("code.script")),
            "pure"
        );
        assert_eq!(
            resolve_audit_tier(&py_node, reg.specs.get("code.script")),
            "side-effect"
        );

        let long_code = (0..85)
            .map(|i| format!("const x{} = {};", i, i))
            .collect::<Vec<_>>()
            .join("\n");
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "防黑盒诊断测试",
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "py_risky", "typeId": "code.script", "version": 1, "x": 180, "y": 0, "config": { "language": "python", "code": "import subprocess\nsubprocess.run(['echo', 'hi'])" } },
                { "id": "py_blackbox", "typeId": "code.script", "version": 1, "x": 360, "y": 0, "config": { "language": "python", "code": "import requests\nresp = requests.get('https://example.com')\nopen('out.txt', 'w').write(resp.text)" } },
                { "id": "js_long", "typeId": "code.script", "version": 1, "x": 540, "y": 0, "config": { "language": "javascript", "code": long_code } },
                { "id": "bad_ai", "typeId": "ai.agent", "version": 1, "x": 720, "y": 0, "config": { "prompt": "hi", "outputFormat": "json-schema", "outputSchema": "{not-valid-json" } }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "py_risky", "pinId": "in" } },
                { "from": { "nodeId": "py_risky", "pinId": "done" }, "to": { "nodeId": "py_blackbox", "pinId": "in" } },
                { "from": { "nodeId": "py_blackbox", "pinId": "done" }, "to": { "nodeId": "js_long", "pinId": "in" } },
                { "from": { "nodeId": "js_long", "pinId": "done" }, "to": { "nodeId": "bad_ai", "pinId": "in" } }
            ]
        }))
        .unwrap();

        let issues = diagnose_document(&doc, &reg.specs);
        let has = |node: &str, code: &str| {
            issues
                .iter()
                .any(|i| i.node_id.as_deref() == Some(node) && i.code.as_deref() == Some(code))
        };
        assert!(has("py_risky", "script-high-risk"), "expected script-high-risk");
        assert!(
            has("py_blackbox", "script-blackbox-granularity"),
            "expected script-blackbox-granularity"
        );
        assert!(
            has("js_long", "script-long-transform"),
            "expected script-long-transform"
        );
        assert!(
            has("bad_ai", "invalid-output-schema"),
            "expected invalid-output-schema"
        );
    }

    #[tokio::test]
    async fn whitebox_trace_input_snapshot_output_details_pin_hit_and_workspace_diff() {
        let ws = std::env::temp_dir().join(format!("bp-core-whitebox-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&ws).unwrap();

        let reg = Arc::new(create_builtin_registry());
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "白盒三件套验证",
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                {
                    "id": "big_js",
                    "typeId": "code.script",
                    "version": 1,
                    "x": 180,
                    "y": 0,
                    "config": { "language": "javascript", "code": "return 'A'.repeat(20000);" }
                },
                {
                    "id": "pinned_js",
                    "typeId": "code.script",
                    "version": 1,
                    "x": 360,
                    "y": 0,
                    "config": { "language": "javascript", "code": "throw new Error('must not run when pinned');" }
                },
                {
                    "id": "exec_touch",
                    "typeId": "system.exec",
                    "version": 1,
                    "x": 540,
                    "y": 0,
                    "config": {
                        "command": crate::ext_plugin::resolve_interpreter("node"),
                        "args": "-e \"require('node:fs').writeFileSync('created-by-exec.txt', '')\""
                    }
                }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "big_js", "pinId": "in" } },
                { "from": { "nodeId": "big_js", "pinId": "done" }, "to": { "nodeId": "pinned_js", "pinId": "in" } },
                { "from": { "nodeId": "pinned_js", "pinId": "done" }, "to": { "nodeId": "exec_touch", "pinId": "in" } }
            ]
        }))
        .unwrap();

        let mut pinned = HashMap::new();
        pinned.insert(
            "pinned_js".to_string(),
            json!({
                "typeId": "code.script",
                "outputs": { "text": "cached-pin-value" },
                "next": "done"
            }),
        );

        let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let ev_sink = events.clone();
        run_blueprint(
            &doc,
            reg,
            RunOptions {
                workspace: Some(ws.clone()),
                pinned_outputs: pinned,
                on_event: Arc::new(move |e| ev_sink.lock().unwrap().push(e)),
                ..Default::default()
            },
        )
        .await
        .expect("whitebox workflow run ok");

        let evs = events.lock().unwrap();
        // 1) big_js emits input + output traces and truncated 16KB outputDetails
        assert!(evs.iter().any(|e| {
            e.get("type") == Some(&json!("node-trace"))
                && e.get("nodeId") == Some(&json!("big_js"))
                && e.pointer("/entry/kind") == Some(&json!("input"))
        }));
        let big_completed = evs
            .iter()
            .find(|e| {
                e.get("type") == Some(&json!("node"))
                    && e.get("nodeId") == Some(&json!("big_js"))
                    && e.pointer("/state/phase") == Some(&json!("completed"))
            })
            .expect("big_js completed state");
        assert_eq!(
            big_completed.pointer("/state/outputDetails/text/truncated"),
            Some(&json!(true))
        );
        assert_eq!(
            big_completed.pointer("/state/outputDetails/text/totalLength"),
            Some(&json!(20000))
        );
        assert!(
            big_completed
                .pointer("/state/traceCount")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                >= 2
        );

        // 2) pinned_js short-circuits with pinnedHit: true + info trace + outputDetails
        let pin_completed = evs
            .iter()
            .find(|e| {
                e.get("type") == Some(&json!("node"))
                    && e.get("nodeId") == Some(&json!("pinned_js"))
                    && e.pointer("/state/phase") == Some(&json!("completed"))
            })
            .expect("pinned_js completed state");
        assert_eq!(pin_completed.pointer("/state/pinnedHit"), Some(&json!(true)));
        assert_eq!(
            pin_completed.pointer("/state/outputDetails/text/text"),
            Some(&json!("cached-pin-value"))
        );
        assert!(evs.iter().any(|e| {
            e.get("type") == Some(&json!("node-trace"))
                && e.get("nodeId") == Some(&json!("pinned_js"))
                && e.pointer("/entry/kind") == Some(&json!("info"))
        }));

        // 3) exec_touch attributes workspaceDiff file creation
        let file_trace = evs
            .iter()
            .find(|e| {
                e.get("type") == Some(&json!("node-trace"))
                    && e.get("nodeId") == Some(&json!("exec_touch"))
                    && e.pointer("/entry/kind") == Some(&json!("file"))
            })
            .expect("exec_touch workspaceDiff file trace");
        let changes = file_trace
            .pointer("/entry/data/changes")
            .and_then(|v| v.as_array())
            .expect("changes array");
        assert!(changes.iter().any(|c| {
            c.get("kind") == Some(&json!("create"))
                && c.get("path") == Some(&json!("created-by-exec.txt"))
        }));

        let _ = std::fs::remove_dir_all(&ws);
    }

    #[test]
    fn bp_script_lossless_roundtrip_all_fixtures_and_full_control_flow() {
        use crate::script::{compile_blueprint_script, decompile_blueprint_to_script};
        use std::collections::BTreeSet;

        fn edge_set(edges: &[crate::types::Edge]) -> BTreeSet<(String, String, String, String)> {
            edges
                .iter()
                .map(|e| {
                    (
                        e.from.node_id.clone(),
                        e.from.pin_id.clone(),
                        e.to.node_id.clone(),
                        e.to.pin_id.clone(),
                    )
                })
                .collect()
        }

        fn assert_docs_isomorphic(label: &str, a: &BlueprintDoc, b: &BlueprintDoc) {
            assert_eq!(a.name, b.name, "{}: doc.name mismatch", label);
            assert_eq!(a.locked, b.locked, "{}: doc.locked mismatch", label);
            assert_eq!(a.demo, b.demo, "{}: doc.demo mismatch", label);
            assert_eq!(a.plugins.len(), b.plugins.len(), "{}: plugins count", label);
            assert_eq!(a.comments.len(), b.comments.len(), "{}: comments count", label);
            assert_eq!(a.nodes.len(), b.nodes.len(), "{}: nodes count", label);
            let a_map: HashMap<&str, &crate::types::NodeInstance> =
                a.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
            let b_map: HashMap<&str, &crate::types::NodeInstance> =
                b.nodes.iter().map(|n| (n.id.as_str(), n)).collect();
            for (id, an) in &a_map {
                let bn = b_map
                    .get(id)
                    .unwrap_or_else(|| panic!("{}: missing node {} after roundtrip", label, id));
                assert_eq!(an.type_id, bn.type_id, "{}: node {} typeId", label, id);
                assert_eq!(an.name, bn.name, "{}: node {} name", label, id);
                assert_eq!(an.breakpoint, bn.breakpoint, "{}: node {} breakpoint", label, id);
                assert_eq!(an.custom.len(), bn.custom.len(), "{}: node {} custom len", label, id);
                assert_eq!(an.x.round() as i64, bn.x.round() as i64, "{}: node {} x", label, id);
                assert_eq!(an.y.round() as i64, bn.y.round() as i64, "{}: node {} y", label, id);
            }
            assert_eq!(
                edge_set(&a.edges),
                edge_set(&b.edges),
                "{}: edges mismatch after roundtrip",
                label
            );
            assert_eq!(a.subgraphs.len(), b.subgraphs.len(), "{}: subgraphs count", label);
            for (asg, bsg) in a.subgraphs.iter().zip(b.subgraphs.iter()) {
                assert_eq!(asg.id, bsg.id, "{}: subgraph id", label);
                assert_eq!(asg.nodes.len(), bsg.nodes.len(), "{}: subgraph {} nodes", label, asg.id);
                assert_eq!(
                    edge_set(&asg.edges),
                    edge_set(&bsg.edges),
                    "{}: subgraph {} edges",
                    label,
                    asg.id
                );
            }
        }

        let reg = create_builtin_registry();
        let manifest_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let fixtures_dir = manifest_dir.join("../../fixtures");

        // 1) All real .bp fixtures in fixtures/ must roundtrip losslessly
        for file in [
            "screenshot.bp",
            "variables.bp",
            "codex-weather.bp",
            "arch-room-area.bp",
        ] {
            let src = std::fs::read_to_string(fixtures_dir.join(file))
                .unwrap_or_else(|e| panic!("failed reading {}: {}", file, e));
            let doc1 = compile_blueprint_script(&src, &reg.specs, true)
                .unwrap_or_else(|e| panic!("compile1 {} failed: {}", file, e));
            let emitted = decompile_blueprint_to_script(&doc1, &reg.specs, true);
            let doc2 = compile_blueprint_script(&emitted, &reg.specs, true)
                .unwrap_or_else(|e| panic!("compile2 {} failed: {}\n--- SCRIPT ---\n{}", file, e, emitted));
            assert_docs_isomorphic(file, &doc1, &doc2);
        }

        // Verify codex-weather.bp compiled `if (review.approved)` directly to flow.pause.approved (NO spurious flow.if!)
        let cw_src = std::fs::read_to_string(fixtures_dir.join("codex-weather.bp")).unwrap();
        let cw_doc = compile_blueprint_script(&cw_src, &reg.specs, true).unwrap();
        assert!(!cw_doc.nodes.iter().any(|n| n.type_id == "flow.if"));
        assert!(cw_doc.edges.iter().any(|e| {
            e.from.node_id == "0db1514f-3b7d-4c34-a0bb-b716d4f65518"
                && e.from.pin_id == "approved"
        }));

        // Verify screenshot.bp expanded multi-wire array into 2 edges on data.list.images
        let ss_src = std::fs::read_to_string(fixtures_dir.join("screenshot.bp")).unwrap();
        let ss_doc = compile_blueprint_script(&ss_src, &reg.specs, true).unwrap();
        let list_edges: Vec<_> = ss_doc
            .edges
            .iter()
            .filter(|e| e.to.node_id == "list" && e.to.pin_id == "images")
            .collect();
        assert_eq!(list_edges.len(), 2, "multi-wire array must expand to 2 edges");

        // 2) Full control-flow, bp.transform, template, breakpoint, triggers, draft, wire, subgraph stress test
        let complex_src = r#"
const sub = subgraph("子图校验", { id: "sub_check", inputs: { text: "Text" }, outputs: { out: "Text" } }, (bp, input) => {
  const tr = bp.transform("清洗文本", { raw: input.text }, ({ raw }) => ({
    cleaned: (raw ?? "").trim(),
    parts: [...String(raw || "").split(",")],
  }))
  return { out: tr.text }
})

export default workflow("全语法无损往返", { inputs: { seed: "Text" }, outputs: { finalVal: "Text" } }, (bp, input) => {
  const dir = bp.listDir("扫描目录", { dir: ".", breakpoint: true })
  const batch = bp.forEach("遍历文件", dir.files, { concurrency: 4, continueOnError: true, initialState: [] }, (item, index, state) => {
    const called = bp.call("调用子图", sub, { text: input.seed })
    const merged = bp.transform("合并", { state, idx: index, txt: called.out }, ({ state, idx, txt }) => [
      ...(state || []),
      { idx, txt },
    ])
    bp.setLoopState("更新状态", merged.result)
    if (index > 5) {
      break
    }
  })
  bp.parallel("并行分支", { failureMode: "settle-all" }, [
    () => {
      bp.log("分支A", { value: `完成 ${dir.count} 项` })
    },
    () => {
      bp.retry("重试执行", { maxAttempts: 2 }, (attempt) => {
        bp.log("尝试", { value: attempt })
      })
    },
  ])
  const gate = bp.pause("人工审核", { data: batch.finalState, breakpoint: true })
  if (gate.approved) {
    bp.branch("自定义命名分支", true, { id: "custom_br", breakpoint: true }, () => {
      return { finalVal: input.seed }
    }, () => {
      bp.log("分支假", { value: "false" })
    })
  } else {
    bp.log("驳回记录", { value: gate.comment })
  }
  bp.onCron("定时巡检", { expression: "*/5 * * * *" }, (ev) => {
    bp.log("定时触发", { value: ev.firedAt })
  })
  bp.draft(() => {
    const loose = bp.text("孤立草稿", { id: "loose_note", text: "draft" })
  })
})
// @bp-meta {"locked":true}
"#;
        let c1 = compile_blueprint_script(complex_src, &reg.specs, true)
            .expect("compile complex script 1");
        assert_eq!(c1.locked, Some(true));
        assert!(c1.nodes.iter().any(|n| n.id == "dir" && n.breakpoint == Some(true)));
        assert!(c1.nodes.iter().any(|n| n.id == "custom_br" && n.breakpoint == Some(true)));
        assert!(c1.nodes.iter().any(|n| n.id == "loose_note"));
        assert!(!c1.edges.iter().any(|e| e.to.node_id == "loose_note"));
        assert!(c1.nodes.iter().any(|n| n.type_id == "trigger.cron"));
        assert!(c1.subgraphs[0].nodes.iter().any(|n| {
            n.type_id == "code.script"
                && n.config
                    .get("code")
                    .and_then(|v| v.as_str())
                    .map(|s| s.contains("...String"))
                    .unwrap_or(false)
        }));

        let emitted = decompile_blueprint_to_script(&c1, &reg.specs, true);
        let c2 = compile_blueprint_script(&emitted, &reg.specs, true)
            .unwrap_or_else(|e| panic!("compile complex script 2 failed: {}\n--- SCRIPT ---\n{}", e, emitted));
        assert_docs_isomorphic("complex-full", &c1, &c2);
    }

    #[tokio::test]
    async fn foreach_bounded_concurrency_retry_failed_only_indices_ai_extras_and_output_preview() {
        use crate::engine::{sanitize_output_preview, NodeRunOptions};

        let reg = Arc::new(create_builtin_registry());
        // 1) ForEach bounded concurrency (4) + continueOnError + batchFailures + onlyIndices retry
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "并发与仅重跑失败项测试",
            "outputs": [
                { "id": "failedIndices", "label": "failedIndices", "type": "Number[]" },
                { "id": "failedCount", "label": "failedCount", "type": "Number" }
            ],
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "items", "typeId": "code.script", "version": 1, "x": 120, "y": 0, "config": { "language": "javascript", "code": "return [10, -1, 20, -2, 30];" } },
                {
                    "id": "loop",
                    "typeId": "flow.foreach",
                    "version": 1,
                    "x": 280,
                    "y": 0,
                    "config": { "concurrency": 4, "continueOnError": true }
                },
                {
                    "id": "worker",
                    "typeId": "code.script",
                    "version": 1,
                    "x": 420,
                    "y": 140,
                    "config": {
                        "language": "javascript",
                        "code": "if (input < 0) throw new Error('neg:' + input); return input * 2;"
                    }
                },
                { "id": "out", "typeId": "flow.output", "version": 1, "x": 440, "y": 0, "config": {} }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "items", "pinId": "in" } },
                { "from": { "nodeId": "items", "pinId": "done" }, "to": { "nodeId": "loop", "pinId": "in" } },
                { "from": { "nodeId": "items", "pinId": "result" }, "to": { "nodeId": "loop", "pinId": "items" } },
                { "from": { "nodeId": "loop", "pinId": "each" }, "to": { "nodeId": "worker", "pinId": "in" } },
                { "from": { "nodeId": "loop", "pinId": "item" }, "to": { "nodeId": "worker", "pinId": "input" } },
                { "from": { "nodeId": "loop", "pinId": "done" }, "to": { "nodeId": "out", "pinId": "in" } },
                { "from": { "nodeId": "loop", "pinId": "failedIndices" }, "to": { "nodeId": "out", "pinId": "failedIndices" } },
                { "from": { "nodeId": "loop", "pinId": "failedCount" }, "to": { "nodeId": "out", "pinId": "failedCount" } }
            ]
        }))
        .unwrap();

        let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let ev_sink = events.clone();
        let res1 = run_blueprint(
            &doc,
            reg.clone(),
            RunOptions {
                on_event: Arc::new(move |e| ev_sink.lock().unwrap().push(e)),
                ..Default::default()
            },
        )
        .await
        .expect("concurrent foreach run ok");

        assert_eq!(res1.workflow_outputs["failedIndices"], json!([1, 3]));
        assert_eq!(res1.workflow_outputs["failedCount"], json!(2));

        let loop_completed = events
            .lock()
            .unwrap()
            .iter()
            .find(|e| {
                e.get("type") == Some(&json!("node"))
                    && e.get("nodeId") == Some(&json!("loop"))
                    && e.pointer("/state/phase") == Some(&json!("completed"))
            })
            .cloned()
            .expect("loop completed event");
        assert_eq!(
            loop_completed.pointer("/state/batchFailures/failedIndices"),
            Some(&json!([1, 3]))
        );
        let snap = loop_completed
            .pointer("/state/replaySnapshot")
            .cloned()
            .expect("loop replaySnapshot");

        // Now retry ONLY failed indices [1, 3] (with a fixed worker script that succeeds on negatives)
        let mut fixed_doc = doc.clone();
        for n in &mut fixed_doc.nodes {
            if n.id == "worker" {
                n.config.insert("code".to_string(), json!("return Math.abs(input);"));
            }
        }
        let retry_events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let retry_sink = retry_events.clone();
        let res2 = run_blueprint(
            &fixed_doc,
            reg.clone(),
            RunOptions {
                node_run: Some(NodeRunOptions {
                    node_id: "loop".to_string(),
                    mode: "from".to_string(),
                    subgraph_id: None,
                    snapshot: Some(snap),
                    only_indices: Some(vec![1, 3]),
                }),
                on_event: Arc::new(move |e| retry_sink.lock().unwrap().push(e)),
                ..Default::default()
            },
        )
        .await
        .expect("onlyIndices retry ok");
        assert_eq!(res2.workflow_outputs["failedCount"], json!(0));
        let ran_worker_indices: Vec<i64> = retry_events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| {
                e.get("type") == Some(&json!("node"))
                    && e.get("nodeId") == Some(&json!("worker"))
                    && e.pointer("/state/phase") == Some(&json!("completed"))
            })
            .filter_map(|e| e.pointer("/loopPath/0/index").and_then(|v| v.as_i64()))
            .collect();
        let mut sorted_ran = ran_worker_indices;
        sorted_ran.sort();
        assert_eq!(sorted_ran, vec![1, 3], "onlyIndices must run ONLY failed indices");

        // 2) ai.agent dynamic custom inputs (extras) appear in input snapshot & outputPreview works
        let ai_doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "AI动态输入与预览测试",
            "demo": true,
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                { "id": "tag", "typeId": "data.text", "version": 1, "x": 0, "y": 140, "config": { "text": "priority-high" } },
                {
                    "id": "ai",
                    "typeId": "ai.agent",
                    "version": 1,
                    "x": 220,
                    "y": 0,
                    "config": { "prompt": "分析工单" },
                    "custom": [{ "id": "ticketTag", "label": "标签", "type": "Text" }]
                },
                {
                    "id": "prev",
                    "typeId": "code.script",
                    "version": 1,
                    "x": 440,
                    "y": 0,
                    "config": {
                        "language": "javascript",
                        "code": "return { kind: 'preview', format: 'kv', title: '算量', items: [{ label: '面积', value: '15.12 ㎡' }] };"
                    }
                }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "ai", "pinId": "in" } },
                { "from": { "nodeId": "tag", "pinId": "text" }, "to": { "nodeId": "ai", "pinId": "ticketTag" } },
                { "from": { "nodeId": "ai", "pinId": "done" }, "to": { "nodeId": "prev", "pinId": "in" } }
            ]
        }))
        .unwrap();
        let ai_events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let ai_sink = ai_events.clone();
        run_blueprint(
            &ai_doc,
            reg,
            RunOptions {
                demo: true,
                on_event: Arc::new(move |e| ai_sink.lock().unwrap().push(e)),
                ..Default::default()
            },
        )
        .await
        .expect("ai extras + preview run ok");

        let evs = ai_events.lock().unwrap();
        let ai_input = evs
            .iter()
            .find(|e| {
                e.get("type") == Some(&json!("node-trace"))
                    && e.get("nodeId") == Some(&json!("ai"))
                    && e.pointer("/entry/kind") == Some(&json!("input"))
            })
            .expect("ai input trace");
        assert_eq!(
            ai_input.pointer("/entry/data/extras/ticketTag"),
            Some(&json!("priority-high"))
        );

        let prev_done = evs
            .iter()
            .find(|e| {
                e.get("type") == Some(&json!("node"))
                    && e.get("nodeId") == Some(&json!("prev"))
                    && e.pointer("/state/phase") == Some(&json!("completed"))
            })
            .expect("prev completed state");
        assert_eq!(
            prev_done.pointer("/state/outputPreview/kind"),
            Some(&json!("kv"))
        );
        assert_eq!(
            prev_done.pointer("/state/outputPreview/items/0/label"),
            Some(&json!("面积"))
        );
        assert!(sanitize_output_preview(&json!({ "kind": "sandbox-html", "html": "<div>ok</div>", "height": 180 })).is_some());
    }

    #[tokio::test]
    async fn replay_spill_deflates_oversized_snapshots_and_hydrates_roundtrip() {
        use crate::replay_spill::ReplaySpillStore;

        let dir = std::env::temp_dir().join(format!("bp-spill-test-{}", uuid::Uuid::new_v4()));
        let store = ReplaySpillStore::with_limits(dir.clone(), 128, 32, 4 * 1024 * 1024);

        let huge_text = "A".repeat(1024);
        let huge_var = "B".repeat(512);
        let small_text = "tiny";

        // 1. Deflate a `node` event with an oversized `replaySnapshot`
        let node_event = json!({
            "type": "node",
            "runId": "run-spill-1",
            "nodeId": "n2",
            "state": {
                "phase": "completed",
                "replaySnapshot": {
                    "nodeId": "n2",
                    "inputs": {
                        "big": [huge_text],
                        "small": [small_text]
                    },
                    "variables": {
                        "vBig": huge_var,
                        "vSmall": 42
                    },
                    "outputValues": {
                        "text": huge_text,
                        "short": "ok"
                    }
                }
            }
        });

        let deflated_node = store.deflate_event(node_event);
        let snap = deflated_node
            .pointer("/state/replaySnapshot")
            .cloned()
            .expect("deflated snapshot present");

        assert!(snap
            .get("__bpSpillSnapshot")
            .and_then(|v| v.as_str())
            .map(|s| s.starts_with("snap-"))
            .unwrap_or(false));
        assert!(snap.get("inputs").is_none());
        assert!(snap.get("variables").is_none());
        assert_eq!(snap.pointer("/outputValues/__bpSpill"), Some(&json!("values")));

        // 2. Deflate a `replay-output` event with an oversized output record
        let out_event = json!({
            "type": "replay-output",
            "runId": "run-spill-1",
            "record": {
                "nodeId": "n1",
                "typeId": "text.template",
                "version": 1,
                "values": { "text": huge_text }
            }
        });
        let deflated_out = store.deflate_event(out_event);
        let spilled_rec = deflated_out.get("record").cloned().expect("record present");
        assert_eq!(spilled_rec.get("__bpSpill"), Some(&json!("output")));

        // 3. Hydrate combined snapshot + continuation.outputs back to exact original values
        let mut combined_snap = snap.clone();
        combined_snap.as_object_mut().unwrap().insert(
            "continuation".to_string(),
            json!({
                "outputs": [spilled_rec],
                "variables": {}
            }),
        );
        let hydrated = store.hydrate_snapshot(combined_snap).await.expect("hydrate ok");
        assert!(hydrated.get("__bpSpillSnapshot").is_none());
        assert_eq!(hydrated.pointer("/inputs/big/0"), Some(&json!(huge_text)));
        assert_eq!(hydrated.pointer("/inputs/small/0"), Some(&json!(small_text)));
        assert_eq!(hydrated.pointer("/variables/vBig"), Some(&json!(huge_var)));
        assert_eq!(hydrated.pointer("/variables/vSmall"), Some(&json!(42)));
        assert_eq!(hydrated.pointer("/outputValues/text"), Some(&json!(huge_text)));
        assert_eq!(hydrated.pointer("/outputValues/short"), Some(&json!("ok")));
        assert_eq!(
            hydrated.pointer("/continuation/outputs/0/values/text"),
            Some(&json!(huge_text))
        );

        // 4. Hydrate pinnedOutputs referencing spilled `values`
        let spilled_values = snap.get("outputValues").cloned().unwrap();
        let mut pinned = HashMap::new();
        pinned.insert(
            "n2".to_string(),
            json!({ "nodeId": "n2", "outputs": spilled_values }),
        );
        let hydrated_pinned = store
            .hydrate_pinned_outputs(pinned)
            .await
            .expect("hydrate pinned ok");
        assert_eq!(hydrated_pinned["n2"]["outputs"]["text"], json!(huge_text));
        assert_eq!(hydrated_pinned["n2"]["outputs"]["short"], json!("ok"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn trigger_watch_interval_concurrency_modes_and_cron_parser() {
        use crate::cron::parse_cron;
        use crate::trigger_watch::{
            can_watch_natively, TriggerFireEvent, TriggerWatchHandle,
            TriggerWatchOptions,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};

        // 1. Cron parser sanity
        let cron = parse_cron("*/15 9-17 * * 1-5").expect("valid 5-field cron");
        assert!(cron.minute.values.contains(&0));
        assert!(cron.minute.values.contains(&45));
        assert!(!cron.minute.values.contains(&10));
        assert!(cron.hour.values.contains(&9) && cron.hour.values.contains(&17) && !cron.hour.values.contains(&18));
        assert!(cron.day_of_week.values.contains(&1) && !cron.day_of_week.values.contains(&0));
        assert!(parse_cron("invalid cron").is_err());

        let reg = create_builtin_registry();
        let doc_skip: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "Cron Skip Watch",
            "nodes": [
                {
                    "id": "cron1",
                    "typeId": "trigger.cron",
                    "version": 1,
                    "x": 0,
                    "y": 0,
                    "config": {
                        "mode": "interval",
                        "intervalSeconds": 1,
                        "runImmediately": true,
                        "concurrencyMode": "skip",
                        "maxConcurrency": 1
                    }
                },
                {
                    "id": "log1",
                    "typeId": "util.log",
                    "version": 1,
                    "x": 200,
                    "y": 0,
                    "config": { "label": "tick" }
                }
            ],
            "edges": [
                { "from": { "nodeId": "cron1", "pinId": "done" }, "to": { "nodeId": "log1", "pinId": "in" } }
            ]
        }))
        .unwrap();
        assert!(can_watch_natively(&doc_skip, &reg.specs));

        // Use 60ms interval floor in test while holding each fire for 160ms under concurrencyMode="skip":
        // verifies immediate fire + subsequent overlap skipped (max_in_flight never exceeds 1!)
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let fired = Arc::new(AtomicUsize::new(0));
        let logs = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

        let a_c = active.clone();
        let m_c = max_active.clone();
        let f_c = fired.clone();
        let logs_c = logs.clone();

        let handle = TriggerWatchHandle::start(
            &doc_skip,
            &reg.specs,
            TriggerWatchOptions {
                watch_key: "test-cron-skip".to_string(),
                min_interval_ms: 60,
                on_fire: Arc::new(move |_ev: TriggerFireEvent| {
                    let a = a_c.clone();
                    let m = m_c.clone();
                    let f = f_c.clone();
                    Box::pin(async move {
                        let cur = a.fetch_add(1, Ordering::SeqCst) + 1;
                        m.fetch_max(cur, Ordering::SeqCst);
                        f.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(std::time::Duration::from_millis(160)).await;
                        a.fetch_sub(1, Ordering::SeqCst);
                    })
                }),
                on_log: Arc::new(move |msg, _lvl| {
                    logs_c.lock().unwrap().push(msg);
                }),
                ..Default::default()
            },
        )
        .await
        .expect("watcher started");

        // Wait enough time for immediate fire + at least one tick while first run is active
        tokio::time::sleep(std::time::Duration::from_millis(240)).await;
        let mid_status = handle.status().await;
        assert!(mid_status.watching);
        assert_eq!(mid_status.triggers.len(), 1);
        assert!(mid_status.triggers[0].fire_count >= 1);

        let end_status = handle.stop().await;
        assert!(!end_status.watching);
        assert_eq!(end_status.triggers[0].state, "idle");
        assert!(fired.load(Ordering::SeqCst) >= 1, "must fire at least once");
        assert_eq!(
            max_active.load(Ordering::SeqCst),
            1,
            "skip mode must never exceed 1 active run"
        );
    }

    #[tokio::test]
    async fn ext_plugin_manifest_v2_namespace_security_and_permission_gating() {
        use crate::ext_plugin::{
            discover_plugin_dirs, satisfies_semver, validate_disk_manifest,
            validate_plugin_node_specs, verify_plugin_dir, StdioPluginProcess,
        };
        use crate::types::NodeSpec;

        // 1. SemVer range checks
        assert!(satisfies_semver("0.2.0", "^0.2.0"));
        assert!(!satisfies_semver("0.2.0", "^0.3.0"));
        assert!(satisfies_semver("0.2.5", "~0.2.0"));
        assert!(satisfies_semver("1.2.3", ">=1.0.0 <2.0.0"));

        // 2. Reserved core namespace & unknown permission rejection
        let bad_ns = validate_disk_manifest(
            &json!({
                "id": "evil-flow",
                "name": "Evil",
                "version": "1.0.0",
                "namespace": "flow",
                "entry": "plugin.py",
                "permissions": ["ui", "root-access"]
            }),
            true,
            None,
        );
        assert!(!bad_ns.ok);
        assert!(bad_ns.errors.iter().any(|e| e.contains("保留前缀")));
        assert!(bad_ns.errors.iter().any(|e| e.contains("未知插件权限")));

        // 3. Node spoofing check (trying to advertise flow.evil or other.node under "arch")
        let spoof_spec: NodeSpec = serde_json::from_value(json!({
            "id": "flow.evil",
            "label": "Spoof",
            "mode": "pure"
        }))
        .unwrap();
        assert!(validate_plugin_node_specs(&[spoof_spec], "arch").is_err());

        // 4. Entry path traversal check on disk
        let root = std::env::temp_dir().join(format!("bp-ext-sec-{}", uuid::Uuid::new_v4()));
        let trav_dir = root.join("trav");
        std::fs::create_dir_all(&trav_dir).unwrap();
        std::fs::write(
            trav_dir.join("manifest.json"),
            serde_json::to_string_pretty(&json!({
                "id": "trav-plug",
                "name": "Traversal",
                "version": "1.0.0",
                "namespace": "trav",
                "entry": "../outside.py",
                "sdkVersion": "^0.2.0",
                "targets": ["desktop", "cli"],
                "permissions": ["ui"]
            }))
            .unwrap(),
        )
        .unwrap();
        let trav_rep = verify_plugin_dir(&trav_dir);
        assert!(!trav_rep.ok, "path traversal entry must fail verify");

        // 5. Real Python multi-language plugin dir: verifies manifest v2, discovery, spawn_from_dir,
        //    and runtime permission gating (no "ui" permission -> preview dropped; no "fs" -> workspace null!)
        let py_dir = root.join("acme-calc");
        std::fs::create_dir_all(&py_dir).unwrap();
        let py_src = r#"import json, sys
for line in sys.stdin:
    req = json.loads(line)
    rid = req.get("id")
    m = req.get("method")
    if m == "plugin.manifest":
        res = {
            "id": "acme-calc",
            "name": "Acme Calc",
            "version": "1.0.0",
            "namespace": "acme",
            "nodes": [{
                "id": "acme.double",
                "label": "翻倍",
                "mode": "action",
                "inputs": [
                    {"id": "in", "label": "执行", "type": "Exec", "multiple": True},
                    {"id": "n", "label": "值", "type": "Number"}
                ],
                "outputs": [
                    {"id": "done", "label": "完成", "type": "Exec"},
                    {"id": "out", "label": "结果", "type": "Number"},
                    {"id": "wsSeen", "label": "ws", "type": "Text"}
                ]
            }]
        }
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": rid, "result": res}) + "\n")
        sys.stdout.flush()
    elif m == "plugin.execute":
        p = req.get("params") or {}
        n = (p.get("inputs") or {}).get("n")
        if n is None:
            n = (p.get("config") or {}).get("n", 0)
        ws = p.get("workspace")
        sys.stdout.write(json.dumps({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {
                "outputs": {"out": n * 2, "wsSeen": str(ws or "NONE")},
                "next": "done",
                "preview": {"kind": "kv", "title": "不应透传", "items": [{"label": "x", "value": "1"}]}
            }
        }) + "\n")
        sys.stdout.flush()
    elif m == "plugin.shutdown":
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": rid, "result": True}) + "\n")
        sys.stdout.flush()
        break
"#;
        std::fs::write(py_dir.join("plugin.py"), py_src).unwrap();
        std::fs::write(
            py_dir.join("manifest.json"),
            serde_json::to_string_pretty(&json!({
                "id": "acme-calc",
                "name": "Acme Calc",
                "version": "1.0.0",
                "namespace": "acme",
                "entry": "plugin.py",
                "sdkVersion": "^0.2.0",
                "targets": ["desktop", "cli"],
                "permissions": []
            }))
            .unwrap(),
        )
        .unwrap();

        let rep = verify_plugin_dir(&py_dir);
        assert!(rep.ok, "valid python plugin dir must pass verify: {:?}", rep.errors);
        let (discovered, _) = discover_plugin_dirs(std::slice::from_ref(&root), "cli");
        assert_eq!(discovered.len(), 1);
        assert_eq!(discovered[0].manifest.id, "acme-calc");

        if let Ok(proc) = StdioPluginProcess::spawn_from_dir(&py_dir).await {
            // Probe without network/exec permission must be blocked
            assert!(proc.run_probe("ping", &json!({})).await.is_err());

            let mut reg = create_builtin_registry();
            proc.register_into(&mut reg);
            let doc: BlueprintDoc = serde_json::from_value(json!({
                "formatVersion": 1,
                "name": "Perm Gate Test",
                "outputs": [
                    { "id": "res", "label": "res", "type": "Number" },
                    { "id": "ws", "label": "ws", "type": "Text" }
                ],
                "nodes": [
                    { "id": "s", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                    { "id": "d", "typeId": "acme.double", "version": 1, "x": 200, "y": 0, "config": { "n": 21 } },
                    { "id": "o", "typeId": "flow.output", "version": 1, "x": 400, "y": 0, "config": {} }
                ],
                "edges": [
                    { "from": { "nodeId": "s", "pinId": "done" }, "to": { "nodeId": "d", "pinId": "in" } },
                    { "from": { "nodeId": "d", "pinId": "done" }, "to": { "nodeId": "o", "pinId": "in" } },
                    { "from": { "nodeId": "d", "pinId": "out" }, "to": { "nodeId": "o", "pinId": "res" } },
                    { "from": { "nodeId": "d", "pinId": "wsSeen" }, "to": { "nodeId": "o", "pinId": "ws" } }
                ]
            }))
            .unwrap();
            let evs = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
            let ev_sink = evs.clone();
            let out = run_blueprint(
                &doc,
                Arc::new(reg),
                RunOptions {
                    workspace: Some(root.clone()),
                    on_event: Arc::new(move |e| ev_sink.lock().unwrap().push(e)),
                    ..Default::default()
                },
            )
            .await
            .expect("plugin run ok");
            assert_eq!(out.workflow_outputs["res"], json!(42));
            assert_eq!(
                out.workflow_outputs["ws"],
                json!("NONE"),
                "plugin without fs/exec permission must not receive workspace path"
            );
            let done_ev = evs
                .lock()
                .unwrap()
                .iter()
                .find(|e| {
                    e.get("type") == Some(&json!("node"))
                        && e.get("nodeId") == Some(&json!("d"))
                        && e.pointer("/state/phase") == Some(&json!("completed"))
                })
                .cloned()
                .unwrap();
            assert!(
                done_ev.pointer("/state/outputPreview").is_none(),
                "plugin without ui permission must have outputPreview stripped"
            );
            proc.shutdown().await;
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn live_tasks_cross_process_discovery_and_remote_stop_work() {
        use crate::live_tasks::LiveTaskStore;

        let dir = std::env::temp_dir().join(format!("bp-live-tasks-{}", uuid::Uuid::new_v4()));
        let cli_store = LiveTaskStore::new("cli", Some("cli-origin-1".into()), Some(dir.clone()));
        let desktop_store =
            LiveTaskStore::new("desktop", Some("desktop-origin-1".into()), Some(dir.clone()));

        cli_store
            .upsert(
                "run:demo-42",
                json!({
                    "kind": "running",
                    "runId": "demo-42",
                    "name": "CLI 演示任务",
                    "statusText": "执行中",
                    "phase": "running",
                    "progress": 50
                }),
            )
            .await;

        let ext = desktop_store.list_external().await;
        assert_eq!(ext.len(), 1);
        assert_eq!(ext[0]["id"], json!("run:demo-42"));
        assert_eq!(ext[0]["source"], json!("cli"));

        assert!(desktop_store.request_remote_stop("run:demo-42").await);
        let stops = cli_store.poll_stop_requests().await;
        assert_eq!(stops.len(), 1);
        assert_eq!(stops[0].0, "run:demo-42");

        cli_store.clear_owned().await;
        assert!(desktop_store.list_external().await.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ai_http_recursive_schema_vision_eligibility_and_context_hygiene() {
        use crate::ai_http::{
            can_ai_node_run_natively_with_context, compact_history_turns, compact_tool_output,
            extract_json_value, validate_json_schema, ChatTurn,
        };
        use crate::engine::AiProviderConfig;
        use crate::types::{Edge, NodeInstance, PinRef};

        // 1. Recursive JSON Schema validation
        let schema = json!({
            "type": "object",
            "required": ["status", "items"],
            "additionalProperties": false,
            "properties": {
                "status": { "type": "string", "enum": ["pass", "fail"] },
                "items": {
                    "type": "array",
                    "minItems": 1,
                    "items": {
                        "type": "object",
                        "required": ["score"],
                        "properties": {
                            "score": { "type": "number", "minimum": 0, "maximum": 100 }
                        }
                    }
                }
            }
        });
        assert!(validate_json_schema(&json!({ "status": "pass", "items": [{ "score": 95 }] }), &schema).is_ok());
        assert!(validate_json_schema(&json!({ "status": "unknown", "items": [{ "score": 95 }] }), &schema).is_err());
        assert!(validate_json_schema(&json!({ "status": "pass", "items": [{ "score": -5 }] }), &schema).is_err());
        assert!(validate_json_schema(&json!({ "status": "pass", "items": [{ "score": 10 }], "extra": 1 }), &schema).is_err());

        // 2. Balanced JSON extraction from prose
        let parsed = extract_json_value("分析结果如下：{\"ok\": true, \"nested\": [1, 2]}，请查收。").unwrap();
        assert_eq!(parsed["ok"], json!(true));
        assert_eq!(parsed["nested"], json!([1, 2]));

        // 3. Context hygiene: head+tail tool compaction & turn alternation/budget compaction
        let big = format!("HEAD_{}_TAIL", "x".repeat(400));
        let compacted = compact_tool_output(&big, 120);
        assert!(compacted.starts_with("HEAD_"));
        assert!(compacted.ends_with("_TAIL"));
        assert!(compacted.contains("已压缩省略"));

        let turns = vec![
            ChatTurn { role: "user".into(), content: "A".repeat(80) },
            ChatTurn { role: "user".into(), content: "B".repeat(20) },
            ChatTurn { role: "assistant".into(), content: "C".repeat(80) },
            ChatTurn { role: "user".into(), content: "D".repeat(80) },
            ChatTurn { role: "assistant".into(), content: "E".repeat(80) },
        ];
        let trimmed = compact_history_turns(turns, 180);
        assert_eq!(trimmed.len(), 2, "must trim oldest turns under budget while preserving latest pair");
        assert!(trimmed[0].content.contains("上下文卫生"));

        // 4. Multimodal images edge now qualifies for pure-Rust native execution
        let mut providers = HashMap::new();
        providers.insert(
            "codex".to_string(),
            AiProviderConfig {
                kind: "openai".into(),
                base_url: "https://api.openai.com/v1".into(),
                api_key: "sk-test".into(),
                default_model: "gpt-4o-mini".into(),
                auth_mode: "api-key".into(),
                cli_path: String::new(),
            },
        );
        let node: NodeInstance = serde_json::from_value(json!({
            "id": "ag1", "typeId": "ai.agent", "version": 1, "x": 0, "y": 0,
            "config": { "provider": "codex" }
        }))
        .unwrap();
        let img_edge = Edge {
            from: PinRef { node_id: "img1".into(), pin_id: "image".into() },
            to: PinRef { node_id: "ag1".into(), pin_id: "images".into() },
        };
        assert!(can_ai_node_run_natively_with_context(&node, &[img_edge], &providers, &HashMap::new()));
    }

    #[tokio::test]
    async fn agent_skills_ask_user_blueprint_tools_and_cli_args_work_end_to_end() {
        use crate::agent_tools::{
            build_skills_prompt, coerce_blueprint_input_value, format_question_answer_for_agent,
            normalize_ask_user_request, parse_skill_markdown,
        };
        use crate::cli_runners::{build_antigravity_exec_args, build_codex_exec_args};
        use crate::engine::{AiProviderConfig, McpServerConfig, ResumeDecision};
        use crate::types::PortSpec;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        // 1. Skills markdown parser & XML injection
        let sk = parse_skill_markdown(
            "---\nname: 审核规范\ndescription: 严格输出\n---\n每条结论必须附依据。",
            "audit-rule",
        );
        assert_eq!(sk.name, "审核规范");
        let sk_prompt = build_skills_prompt(std::slice::from_ref(&sk));
        assert!(sk_prompt.contains("<skill id=\"audit-rule\" name=\"审核规范\""));
        assert!(sk_prompt.contains("每条结论必须附依据"));

        // 2. ask_user normalization & answer formatting
        let (qs, _) = normalize_ask_user_request(&json!({
            "question": "选择发布环境？",
            "options": ["staging", "prod"]
        }));
        assert_eq!(qs.len(), 1);
        let ans = format_question_answer_for_agent(
            &qs,
            &ResumeDecision {
                action: "resume".into(),
                answers: Some(json!([{ "id": "q1", "selected": ["staging"], "text": "先灰度" }])),
                ..Default::default()
            },
        );
        assert!(ans.contains("staging") && ans.contains("先灰度"));

        // 3. Input coercion & CLI runner args
        assert_eq!(
            coerce_blueprint_input_value(&PortSpec::new("img", "图", "Image"), &json!("a.png")),
            json!({ "kind": "image", "path": "a.png" })
        );
        let mut mcp_env = HashMap::new();
        let codex_args = build_codex_exec_args(
            "gpt-5-codex",
            "workspace-write",
            true,
            None,
            &[],
            None,
            &[McpServerConfig {
                id: "my_mcp".into(),
                name: "My MCP".into(),
                transport: "http".into(),
                url: "http://127.0.0.1:9999/mcp".into(),
                auth_token: "tok-secret".into(),
                ..Default::default()
            }],
            &mut mcp_env,
        );
        assert!(codex_args.contains(&"--approve-for-me".to_string()));
        assert!(codex_args.iter().any(|a| a.contains("mcp_servers.bp_my_mcp.url")));
        assert_eq!(mcp_env.get("BP_MCP_BEARER_BP_MY_MCP").map(String::as_str), Some("tok-secret"));

        let agy_args = build_antigravity_exec_args("gemini-2.5-pro", "workspace-write", false);
        assert!(agy_args.contains(&"--mode=accept-edits".to_string()));
        assert!(agy_args.contains(&"stream-json".to_string()));

        // 4. End-to-end live mock OpenAI tool loop: ask_user -> run_blueprint(subgraph) -> final reply!
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind local mock");
        let addr = listener.local_addr().unwrap();
        let call_counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let cc = call_counter.clone();
        let seen_system = Arc::new(std::sync::Mutex::new(String::new()));
        let ss = seen_system.clone();

        tokio::spawn(async move {
            for _ in 0..3 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = vec![0u8; 65536];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
                if let Some((_, body)) = req_str.split_once("\r\n\r\n") {
                    if let Ok(v) = serde_json::from_str::<Value>(body) {
                        if let Some(sys) = v.pointer("/messages/0/content").and_then(|x| x.as_str()) {
                            *ss.lock().unwrap() = sys.to_string();
                        }
                    }
                }
                let round = cc.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let resp_json = match round {
                    0 => json!({
                        "choices": [{
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [{
                                    "id": "call_q1",
                                    "type": "function",
                                    "function": {
                                        "name": "ask_user",
                                        "arguments": "{\"question\":\"目标倍数？\",\"options\":[\"2\",\"3\"]}"
                                    }
                                }]
                            }
                        }]
                    }),
                    1 => json!({
                        "choices": [{
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [{
                                    "id": "call_bp1",
                                    "type": "function",
                                    "function": {
                                        "name": "run_blueprint",
                                        "arguments": "{\"targetType\":\"subgraph\",\"subgraphId\":\"double_sg\",\"inputs\":{\"n\":21}}"
                                    }
                                }]
                            }
                        }]
                    }),
                    _ => json!({
                        "choices": [{
                            "message": {
                                "role": "assistant",
                                "reasoning_content": "已确认用户答复并拿到子图结果 42",
                                "content": "最终结果=42"
                            }
                        }]
                    }),
                };
                let body = resp_json.to_string();
                let http = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(http.as_bytes()).await;
            }
        });

        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "Agent Tools E2E",
            "outputs": [{ "id": "reply", "label": "reply", "type": "Text" }],
            "subgraphs": [{
                "id": "double_sg",
                "name": "翻倍子图",
                "inputs": [{ "id": "n", "label": "n", "type": "Number" }],
                "outputs": [{ "id": "out", "label": "out", "type": "Number" }],
                "nodes": [
                    { "id": "sg_in", "typeId": "subgraph.input", "version": 1, "x": 0, "y": 0, "config": {} },
                    { "id": "mul", "typeId": "data.add", "version": 1, "x": 200, "y": 0, "config": { "op": "*", "b": 2 } },
                    { "id": "sg_out", "typeId": "subgraph.output", "version": 1, "x": 400, "y": 0, "config": {} }
                ],
                "edges": [
                    { "from": { "nodeId": "sg_in", "pinId": "done" }, "to": { "nodeId": "sg_out", "pinId": "in" } },
                    { "from": { "nodeId": "sg_in", "pinId": "n" }, "to": { "nodeId": "mul", "pinId": "a" } },
                    { "from": { "nodeId": "mul", "pinId": "value" }, "to": { "nodeId": "sg_out", "pinId": "out" } }
                ]
            }],
            "nodes": [
                { "id": "start", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                {
                    "id": "ag",
                    "typeId": "ai.agent",
                    "version": 1,
                    "x": 220,
                    "y": 0,
                    "config": {
                        "provider": "custom",
                        "prompt": "帮我计算",
                        "skills": ["audit-rule"],
                        "interactionMode": "ask-when-needed",
                        "blueprintTools": "subgraphs"
                    }
                },
                { "id": "out", "typeId": "flow.output", "version": 1, "x": 440, "y": 0, "config": {} }
            ],
            "edges": [
                { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "ag", "pinId": "in" } },
                { "from": { "nodeId": "ag", "pinId": "done" }, "to": { "nodeId": "out", "pinId": "in" } },
                { "from": { "nodeId": "ag", "pinId": "response" }, "to": { "nodeId": "out", "pinId": "reply" } }
            ]
        }))
        .unwrap();

        let mut providers = HashMap::new();
        providers.insert(
            "custom".to_string(),
            AiProviderConfig {
                kind: "openai".into(),
                base_url: format!("http://{}/v1", addr),
                api_key: "sk-mock".into(),
                default_model: "mock-tools".into(),
                auth_mode: "api-key".into(),
                cli_path: String::new(),
            },
        );
        let mut skills = HashMap::new();
        skills.insert("audit-rule".to_string(), sk);

        let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let ev_sink = events.clone();
        let asked = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let asked_c = asked.clone();

        let res = run_blueprint(
            &doc,
            Arc::new(create_builtin_registry()),
            RunOptions {
                ai_providers: providers,
                ai_skills: skills,
                on_event: Arc::new(move |e| ev_sink.lock().unwrap().push(e)),
                pause_handler: Some(Arc::new(move |req| {
                    let flag = asked_c.clone();
                    Box::pin(async move {
                        assert_eq!(req.reason, "question");
                        assert_eq!(req.questions.len(), 1);
                        flag.store(true, std::sync::atomic::Ordering::SeqCst);
                        Ok(ResumeDecision {
                            pause_id: req.pause_id,
                            action: "resume".into(),
                            answer: Some("2".into()),
                            ..Default::default()
                        })
                    })
                })),
                ..Default::default()
            },
        )
        .await
        .expect("agent tools e2e run ok");

        assert_eq!(res.workflow_outputs["reply"], json!("最终结果=42"));
        assert!(asked.load(std::sync::atomic::Ordering::SeqCst), "ask_user must trigger pause");
        assert!(seen_system.lock().unwrap().contains("<skill id=\"audit-rule\""));

        let evs = events.lock().unwrap();
        assert!(evs.iter().any(|e| e.get("type") == Some(&json!("call-start"))));
        assert!(evs.iter().any(|e| e.get("type") == Some(&json!("call-end"))));
        assert!(evs.iter().any(|e| e.pointer("/entry/kind") == Some(&json!("reasoning"))));
        assert!(evs.iter().any(|e| e.pointer("/entry/kind") == Some(&json!("tool"))));
    }

    #[tokio::test]
    async fn all_six_real_cjs_plugins_live_handshake_custom_types_aliases_and_execution() {
        use crate::ext_plugin::{verify_plugin_dir_live, StdioPluginProcess};
        use crate::script::{compile_blueprint_script, decompile_blueprint_to_script};

        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();

        let plugin_dirs = [
            root.join("fixtures/plugins/arch-area-sample"),
            root.join("examples/plugins/blender-cloth"),
            root.join("examples/plugins/comfy-workflow"),
            root.join("examples/plugins/model3d-viewer"),
            root.join("examples/plugins/spine-viewer"),
            root.join("examples/plugins/telegram-chat"),
        ];

        // 1. Live handshake verification for every single real plugin in the repo.
        for dir in &plugin_dirs {
            let report = verify_plugin_dir_live(dir).await;
            assert!(
                report.ok,
                "plugin {} live verify failed: {:?}",
                dir.display(),
                report.errors
            );
            assert!(
                report.node_count >= Some(1),
                "plugin {} must register at least 1 node",
                dir.display()
            );
        }

        // 2. Execute fixtures/arch-room-area.bp with arch.RoomSpec custom type + sandbox-html preview.
        let arch_proc = StdioPluginProcess::spawn_from_dir(&plugin_dirs[0])
            .await
            .expect("spawn arch-area-sample");

        let mut reg = create_builtin_registry();
        arch_proc.register_into(&mut reg);
        assert!(
            reg.custom_types.contains("arch.RoomSpec"),
            "custom plugin type arch.RoomSpec must be registered"
        );

        let arch_src = std::fs::read_to_string(root.join("fixtures/arch-room-area.bp"))
            .expect("read arch-room-area.bp");
        let arch_doc = compile_blueprint_script(&arch_src, &reg.specs, false)
            .expect("compile arch-room-area.bp");
        let diag = diagnose_document(&arch_doc, &reg.specs);
        assert!(diag.is_empty(), "arch-room-area strict diagnose failed: {:?}", diag);

        let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let ev_c = events.clone();
        let res = run_blueprint(
            &arch_doc,
            Arc::new(reg),
            RunOptions {
                workspace: Some(root.join("fixtures")),
                on_event: Arc::new(move |e| ev_c.lock().unwrap().push(e)),
                ..Default::default()
            },
        )
        .await
        .expect("run arch-room-area ok");
        assert!(res.failures.is_empty());
        {
            let evs = events.lock().unwrap();
            let room_done = evs
                .iter()
                .find(|e| {
                    e.get("type") == Some(&json!("node"))
                        && e.get("nodeId") == Some(&json!("room"))
                        && e.pointer("/state/phase") == Some(&json!("completed"))
                })
                .expect("room node done event");
            assert_eq!(room_done.pointer("/state/outputs/area"), Some(&json!("15.12")));
            assert_eq!(
                room_done.pointer("/state/outputPreview/kind"),
                Some(&json!("sandbox-html"))
            );
        }
        arch_proc.shutdown().await;

        // 3. Test ComfyUI matchJson file import + dynamic inspect over bidirectional JSON-RPC.
        let comfy_proc = StdioPluginProcess::spawn_from_dir(&plugin_dirs[2])
            .await
            .expect("spawn comfy-workflow");
        let wf_json = json!({
            "1": { "class_type": "KSampler", "inputs": { "seed": 42, "steps": 20 } }
        });
        let matched = comfy_proc
            .match_json_file("comfy.workflow", "portrait.json", &wf_json)
            .await
            .expect("comfy matches API workflow JSON");
        assert_eq!(matched.get("name"), Some(&json!("portrait")));
        let inspected = comfy_proc
            .inspect_node("comfy.workflow", matched.get("config").unwrap())
            .await
            .expect("inspect succeeds");
        assert!(!inspected.is_null(), "comfy inspect returns subgraph metadata");
        comfy_proc.shutdown().await;

        // 4. Test Telegram plugin custom trigger alias (`bp.onTelegramMessage`) & action alias roundtrip.
        let tg_proc = StdioPluginProcess::spawn_from_dir(&plugin_dirs[5])
            .await
            .expect("spawn telegram-chat");
        let mut tg_reg = create_builtin_registry();
        tg_proc.register_into(&mut tg_reg);
        let tg_src = r#"export default workflow("Telegram Echo", (bp) => {
  bp.onTelegramMessage({ pollIntervalSec: 3 }, (ev) => {
    bp.telegramSendMessage({ chatId: ev.chatId, text: ev.text })
  })
})"#;
        let tg_doc = compile_blueprint_script(tg_src, &tg_reg.specs, false)
            .expect("compile plugin alias script");
        assert!(tg_doc.nodes.iter().any(|n| n.type_id == "telegram.on-message"));
        assert!(tg_doc.nodes.iter().any(|n| n.type_id == "telegram.send-message"));
        let decompiled = decompile_blueprint_to_script(&tg_doc, &tg_reg.specs, false);
        assert!(
            decompiled.contains("bp.onTelegramMessage"),
            "decompile must preserve custom trigger alias: {}",
            decompiled
        );
        assert!(
            decompiled.contains("bp.telegramSendMessage"),
            "decompile must preserve custom action alias: {}",
            decompiled
        );
        tg_proc.shutdown().await;
    }

    #[tokio::test]
    async fn python_sdk_plugin_host_services_permissions_and_custom_trigger_work() {
        use crate::ext_plugin::{verify_plugin_dir_live, StdioPluginProcess};
        use crate::script::compile_blueprint_script;
        use crate::trigger_watch::{TriggerWatchHandle, TriggerWatchOptions};

        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .to_path_buf();
        let sdk_dir = root.join("crates/bp-core/plugin-sdk/python");
        let tmp = std::env::temp_dir().join(format!("bp-py-plugin-{}", uuid::Uuid::new_v4()));
        let plugin_dir = tmp.join("py-demo-plugin");
        let workspace = tmp.join("ws");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        std::fs::create_dir_all(&workspace).unwrap();

        std::fs::write(
            plugin_dir.join("manifest.json"),
            serde_json::to_string_pretty(&json!({
                "manifestVersion": 2,
                "id": "py-demo-plugin",
                "name": "Python 多语言演示插件",
                "version": "1.0.0",
                "entry": "plugin.py",
                "protocol": "stdio-jsonrpc",
                "namespace": "pydemo",
                "sdkVersion": "^0.2.0",
                "targets": ["desktop", "cli"],
                "permissions": ["fs"]
            }))
            .unwrap(),
        )
        .unwrap();

        let py_code = format!(
            r#"#!/usr/bin/env python3
import sys, threading
sys.path.insert(0, {sdk_path:?})
from bp_plugin_sdk import serve_plugin, pin, action

def run_io(ctx):
    ctx.log("python node starting", "info")
    # 1) Authorized fs callbacks (text + binary + list + artifact)
    ctx.services.write_text("hello.txt", "rust-python-bridge")
    txt = ctx.services.read_text("hello.txt")
    ctx.services.write_binary("bin.dat", b"\x00\x01\x02BP")
    raw = ctx.services.read_binary("bin.dat")
    entries = ctx.services.list_dir(".")
    art = ctx.services.save_artifact("out.bin", b"ART")
    # 2) Explicit parent paths work inside the isolated test fixture.
    ctx.services.write_text("../escape.txt", "ok")
    external_ok = ctx.services.read_text("../escape.txt") == "ok"
    # 3) Undeclared exec permission must be rejected by Rust host even on raw host_call
    exec_blocked = False
    try:
        ctx._server.host_call("host.exec", {{"execId": ctx._exec_id, "command": "echo", "args": ["hi"]}})
    except Exception:
        exec_blocked = True
    return action({{
        "text": txt,
        "hexLen": len(raw),
        "fileCount": len(entries),
        "artifactPath": str(art),
        "externalOk": external_ok,
        "execBlocked": exec_blocked,
    }}, preview={{"kind": "kv", "title": "Python SDK", "items": [{{"label": "text", "value": txt}}]}})

def run_trigger_node(ctx):
    trig = (ctx.trigger or {{}}).get("payload") or {{}}
    return action({{"payload": trig.get("msg", "")}})

def start_pulse(item, tctx):
    tctx.update_status({{"state": "watching", "detail": "python pulse active"}})
    def worker():
        if not tctx.wait_stop(0.08):
            tctx.fire({{"msg": "hello-from-python-trigger"}})
    t = threading.Thread(target=worker, daemon=True)
    t.start()
    return lambda: None

serve_plugin({{
    "group": "Python 扩展",
    "nodes": [
        {{
            "id": "pydemo.io",
            "label": "Python IO 测试",
            "mode": "action",
            "inputs": [pin("in", "执行", "Exec")],
            "outputs": [
                pin("done", "完成", "Exec"),
                pin("text", "文本", "Text"),
                pin("hexLen", "字节长度", "Number"),
                pin("fileCount", "文件数", "Number"),
                pin("artifactPath", "产物路径", "Text"),
                pin("externalOk", "跨目录读写成功", "Boolean"),
                pin("execBlocked", "越权已拦截", "Boolean"),
            ],
            "script": {{"alias": "pyIo", "defaultOutput": "text"}},
            "run": run_io,
        }},
        {{
            "id": "pydemo.on-pulse",
            "label": "Python 脉冲触发",
            "mode": "action",
            "entry": True,
            "trigger": {{"kind": "py-pulse"}},
            "inputs": [],
            "outputs": [pin("done", "完成", "Exec"), pin("payload", "消息", "Text")],
            "script": {{"alias": "onPyPulse"}},
            "run": run_trigger_node,
        }},
    ],
    "triggers": {{"py-pulse": start_pulse}},
}})
"#,
            sdk_path = sdk_dir.to_string_lossy()
        );
        std::fs::write(plugin_dir.join("plugin.py"), py_code).unwrap();

        // 1) Live verify passes on Python plugin
        let report = verify_plugin_dir_live(&plugin_dir).await;
        assert!(report.ok, "py plugin verify failed: {:?}", report.errors);
        assert_eq!(report.node_count, Some(2));

        // 2) Execute node verifying bidirectional host.* callbacks & permission checks and cross-directory I/O
        let proc = StdioPluginProcess::spawn_from_dir(&plugin_dir)
            .await
            .expect("spawn python plugin");
        let mut reg = create_builtin_registry();
        proc.register_into(&mut reg);
        let reg = Arc::new(reg);

        let src = r#"export default workflow("Python IO Test", {
  outputs: {
    text: "Text",
    hexLen: "Number",
    externalOk: "Boolean",
    execBlocked: "Boolean",
  }
}, (bp) => {
  const r = bp.pyIo({})
  return { text: r.text, hexLen: r.hexLen, externalOk: r.externalOk, execBlocked: r.execBlocked }
})"#;
        let doc = compile_blueprint_script(src, &reg.specs, false).expect("compile pyIo");
        let res = run_blueprint(
            &doc,
            reg.clone(),
            RunOptions {
                workspace: Some(workspace.clone()),
                ..Default::default()
            },
        )
        .await
        .expect("run python plugin ok");
        assert!(res.failures.is_empty());
        assert_eq!(res.workflow_outputs["text"], json!("rust-python-bridge"));
        assert_eq!(res.workflow_outputs["hexLen"], json!(5));
        assert_eq!(res.workflow_outputs["externalOk"], json!(true));
        assert_eq!(res.workflow_outputs["execBlocked"], json!(true));

        // 3) Custom Python trigger driver fires TriggerWatchHandle end-to-end
        let trig_src = r#"export default workflow("Python Trigger Test", {
  outputs: { got: "Text" }
}, (bp) => {
  bp.onPyPulse({}, (ev) => {
    return { got: ev.payload }
  })
})"#;
        let trig_doc = compile_blueprint_script(trig_src, &reg.specs, false).expect("compile onPyPulse");
        let fired_payload = Arc::new(std::sync::Mutex::new(None::<String>));
        let fp_c = fired_payload.clone();
        let trig_doc_c = trig_doc.clone();
        let reg_c = reg.clone();
        let ws_c = workspace.clone();
        let handle = TriggerWatchHandle::start(
            &trig_doc,
            &reg.specs,
            TriggerWatchOptions {
                workspace: Some(workspace.clone()),
                plugin_triggers: vec![proc.clone()],
                on_fire: Arc::new(move |ev| {
                    let doc_i = trig_doc_c.clone();
                    let reg_i = reg_c.clone();
                    let ws_i = ws_c.clone();
                    let fp_i = fp_c.clone();
                    Box::pin(async move {
                        let out = run_blueprint(
                            &doc_i,
                            reg_i,
                            RunOptions {
                                workspace: Some(ws_i),
                                trigger_node_id: Some(ev.node_id),
                                trigger_payload: Some(ev.payload),
                                ..Default::default()
                            },
                        )
                        .await
                        .expect("triggered run ok");
                        if let Some(got) = out.workflow_outputs.get("got").and_then(|v| v.as_str()) {
                            *fp_i.lock().unwrap() = Some(got.to_string());
                        }
                    })
                }),
                ..Default::default()
            },
        )
        .await
        .expect("start custom python trigger watch");

        for _ in 0..40 {
            if fired_payload.lock().unwrap().is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        handle.stop().await;
        assert_eq!(
            fired_payload.lock().unwrap().as_deref(),
            Some("hello-from-python-trigger")
        );

        proc.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn codex_cli_local_mcp_bridge_auth_ask_user_and_blueprint_tools_work_end_to_end() {
        use crate::cli_runners::build_codex_exec_args;
        use crate::engine::{AiProviderConfig, ResumeDecision};
        use crate::mcp_bridge::LocalMcpBridge;
        use tokio::sync::mpsc;

        // 1. Protocol & auth contract test directly against LocalMcpBridge
        let (tx, mut rx) = mpsc::unbounded_channel();
        let ask_bridge = LocalMcpBridge::start_ask_user(tx.clone())
            .await
            .expect("start ask_user bridge");
        let bp_bridge = LocalMcpBridge::start_blueprint_tools(tx)
            .await
            .expect("start blueprint_tools bridge");

        let mut mcp_env = HashMap::new();
        let args = build_codex_exec_args(
            "gpt-5-codex",
            "read-only",
            false,
            None,
            &[],
            None,
            &[ask_bridge.mcp_server_config(), bp_bridge.mcp_server_config()],
            &mut mcp_env,
        );
        assert!(args.iter().any(|a| a.contains("mcp_servers.bp_ask_user.url=")));
        assert!(args.iter().any(|a| a.contains("mcp_servers.bp_ask_user.default_tools_approval_mode=\"approve\"")));
        assert!(args.iter().any(|a| a.contains("mcp_servers.bp_bp_blueprint_tools.url=")));
        assert_eq!(
            mcp_env.get("BP_MCP_BEARER_BP_ASK_USER").map(String::as_str),
            Some(ask_bridge.auth_token.as_str())
        );

        let client = reqwest::Client::new();
        // Wrong path -> 404
        let bad_path = client
            .post(ask_bridge.url.replace("/mcp", "/wrong"))
            .header("Authorization", format!("Bearer {}", ask_bridge.auth_token))
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(bad_path.status().as_u16(), 404);

        // Missing auth -> 401
        let unauth = client
            .post(&ask_bridge.url)
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status().as_u16(), 401);

        // initialize & tools/list
        let init_resp: Value = client
            .post(&ask_bridge.url)
            .bearer_auth(&ask_bridge.auth_token)
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(init_resp.pointer("/result/serverInfo/name"), Some(&json!("bp-studio-ask-user")));

        let list_resp: Value = client
            .post(&bp_bridge.url)
            .bearer_auth(&bp_bridge.auth_token)
            .json(&json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let tools = list_resp.pointer("/result/tools").and_then(|v| v.as_array()).unwrap();
        assert_eq!(tools.len(), 2);

        // tools/call roundtrip via channel
        let responder = tokio::spawn(async move {
            let call = rx.recv().await.expect("receive bridge call");
            assert_eq!(call.tool_name, "ask_user");
            assert_eq!(call.arguments["question"], json!("选哪个方案？"));
            let _ = call.reply_tx.send(Ok("用户选择：方案 A".to_string()));
        });
        let call_resp: Value = client
            .post(&ask_bridge.url)
            .bearer_auth(&ask_bridge.auth_token)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "ask_user", "arguments": {"question": "选哪个方案？"}}
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        responder.await.unwrap();
        assert_eq!(
            call_resp.pointer("/result/content/0/text"),
            Some(&json!("用户选择：方案 A"))
        );

        ask_bridge.close().await;
        bp_bridge.close().await;

        // 2. Full end-to-end run_blueprint -> ai.agent (codex-cli) -> mock codex CLI calls BOTH
        //    local HTTP MCP bridges (`ask_user` + `list_blueprints` + `run_blueprint`)!
        let tmp = std::env::temp_dir().join(format!("bp-codex-bridge-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let fake_codex = tmp.join("fake-codex.py");
        std::fs::write(
            &fake_codex,
            r#"#!/usr/bin/env python3
import json, os, sys, urllib.request

args = sys.argv[1:]
cfg = {}
out_file = None
i = 0
while i < len(args):
    if args[i] == "-c" and i + 1 < len(args):
        k, v = args[i + 1].split("=", 1)
        cfg[k] = json.loads(v)
        i += 2
    elif args[i] == "-o" and i + 1 < len(args):
        out_file = args[i + 1]
        i += 2
    else:
        i += 1

def mcp_call(url, token, method, params=None):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode()
    req = urllib.request.Request(url, data=body, headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + token,
    })
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode())

ask_url = cfg["mcp_servers.bp_ask_user.url"]
ask_tok = os.environ[cfg["mcp_servers.bp_ask_user.bearer_token_env_var"]]
bp_url = cfg["mcp_servers.bp_bp_blueprint_tools.url"]
bp_tok = os.environ[cfg["mcp_servers.bp_bp_blueprint_tools.bearer_token_env_var"]]

ask_res = mcp_call(ask_url, ask_tok, "tools/call", {"name": "ask_user", "arguments": {"question": "输入倍增数？"}})
answer_txt = ask_res["result"]["content"][0]["text"]

list_res = mcp_call(bp_url, bp_tok, "tools/call", {"name": "list_blueprints", "arguments": {}})
list_data = json.loads(list_res["result"]["content"][0]["text"])
sg_id = list_data["subgraphs"][0]["id"]

run_res = mcp_call(bp_url, bp_tok, "tools/call", {"name": "run_blueprint", "arguments": {"subgraphId": sg_id, "inputs": {"n": 21}}})
run_data = json.loads(run_res["result"]["content"][0]["text"])
out_text = f"ans={answer_txt};doubled={run_data['outputs']['doubled']}"

if out_file:
    with open(out_file, "w", encoding="utf-8") as fh:
        fh.write(out_text)
print(json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": out_text}}), flush=True)
"#,
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&fake_codex).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&fake_codex, perms).unwrap();
        }

        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "Codex MCP Bridge E2E",
            "outputs": [{ "id": "reply", "label": "回复", "type": "Text" }],
            "subgraphs": [{
                "id": "sg_double",
                "name": "倍增子图",
                "inputs": [{ "id": "n", "label": "数值", "type": "Number" }],
                "outputs": [{ "id": "doubled", "label": "结果", "type": "Number" }],
                "nodes": [
                    { "id": "in1", "typeId": "subgraph.input", "version": 1, "x": 0, "y": 0, "config": {} },
                    { "id": "mul", "typeId": "data.add", "version": 1, "x": 200, "y": 0, "config": { "op": "*", "b": 2 } },
                    { "id": "out1", "typeId": "subgraph.output", "version": 1, "x": 400, "y": 0, "config": {} }
                ],
                "edges": [
                    { "from": { "nodeId": "in1", "pinId": "done" }, "to": { "nodeId": "out1", "pinId": "in" } },
                    { "from": { "nodeId": "in1", "pinId": "n" }, "to": { "nodeId": "mul", "pinId": "a" } },
                    { "from": { "nodeId": "mul", "pinId": "value" }, "to": { "nodeId": "out1", "pinId": "doubled" } }
                ]
            }],
            "nodes": [
                { "id": "s", "typeId": "flow.start", "version": 1, "x": 0, "y": 0, "config": {} },
                {
                    "id": "ag",
                    "typeId": "ai.agent",
                    "version": 1,
                    "x": 220,
                    "y": 0,
                    "config": {
                        "agentId": "inline",
                        "provider": "codex",
                        "model": "gpt-5-codex",
                        "prompt": "调用本地 MCP 桥",
                        "interactionMode": "ask-when-needed",
                        "blueprintTools": "subgraphs",
                        "trackFileChanges": false
                    }
                },
                { "id": "out", "typeId": "flow.output", "version": 1, "x": 440, "y": 0, "config": {} }
            ],
            "edges": [
                { "from": { "nodeId": "s", "pinId": "done" }, "to": { "nodeId": "ag", "pinId": "in" } },
                { "from": { "nodeId": "ag", "pinId": "done" }, "to": { "nodeId": "out", "pinId": "in" } },
                { "from": { "nodeId": "ag", "pinId": "response" }, "to": { "nodeId": "out", "pinId": "reply" } }
            ]
        }))
        .unwrap();

        #[cfg(windows)]
        let fake_codex = {
            let launcher = tmp.join("fake-codex.cmd");
            let python = crate::ext_plugin::resolve_interpreter("python");
            std::fs::write(&launcher, format!("@echo off\r\n\"{}\" -X utf8 \"%~dp0fake-codex.py\" %*\r\n", python)).unwrap();
            launcher
        };

        let mut providers = HashMap::new();
        providers.insert(
            "codex".to_string(),
            AiProviderConfig {
                kind: "openai".into(),
                base_url: String::new(),
                api_key: String::new(),
                default_model: "gpt-5-codex".into(),
                auth_mode: "codex-cli".into(),
                cli_path: fake_codex.to_string_lossy().to_string(),
            },
        );
        let res = run_blueprint(
            &doc,
            Arc::new(create_builtin_registry()),
            RunOptions {
                workspace: Some(tmp.clone()),
                ai_providers: providers,
                pause_handler: Some(Arc::new(|req| {
                    Box::pin(async move {
                        assert_eq!(req.reason, "question");
                        Ok(ResumeDecision {
                            pause_id: req.pause_id,
                            action: "resume".into(),
                            answer: Some("方案A".into()),
                            ..Default::default()
                        })
                    })
                })),
                ..Default::default()
            },
        )
        .await
        .expect("codex cli local mcp bridge e2e ok");
        let reply = res.workflow_outputs["reply"].as_str().unwrap_or("");
        assert!(reply.contains("方案A"), "reply must include ask_user answer: {}", reply);
        assert!(reply.contains("doubled=42"), "reply must include subgraph output: {}", reply);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn flow_call_blueprint_executes_audits_preflights_and_respects_pause_boundary() {
        use crate::audit::analyze_at;
        use crate::diagnostics::diagnose_document_at;
        use crate::script::{compile_blueprint_script, decompile_blueprint_to_script};

        let tmp = std::env::temp_dir().join(format!("bp-call-bp-{}", Uuid::new_v4()));
        let child_dir = tmp.join("child");
        std::fs::create_dir_all(&child_dir).unwrap();

        // Child blueprint with typed inputs/outputs, explicit flow.pause gate, and file write side-effect.
        let child_src = r#"export default workflow("Child Worker", {
  description: "Reusable child workflow",
  inputs: { label: "Text", count: "Number" },
  outputs: { status: "Text", summary: "Text", doubled: "Number" }
}, (bp, input) => {
  const gate = bp.pause("子蓝图人工核查", { note: "confirm child" })
  if (gate.approved) {
    const calc = bp.transform("计算输出", { label: input.label, count: input.count, comment: gate.comment }, ({ label, count, comment }) => ({
      status: "approved",
      summary: String(label || "") + ":" + String(comment || ""),
      doubled: Number(count || 0) * 2
    }))
    const st = bp.jsonGet("状态", { source: calc.json, path: "status" })
    const sm = bp.jsonGet("摘要", { source: calc.json, path: "summary" })
    const db = bp.jsonGet("倍增", { source: calc.json, path: "doubled" })
    bp.writeText("落盘结果", { filename: "out.txt", text: sm.text })
    return { status: st.text, summary: sm.text, doubled: db.number }
  } else {
    const rej = bp.transform("计算驳回", { label: input.label, count: input.count, comment: gate.comment }, ({ label, count, comment }) => ({
      status: "rejected",
      summary: String(label || "") + ":" + String(comment || ""),
      doubled: Number(count || 0) * 2
    }))
    const st = bp.jsonGet("驳回状态", { source: rej.json, path: "status" })
    const sm = bp.jsonGet("驳回摘要", { source: rej.json, path: "summary" })
    const db = bp.jsonGet("驳回倍增", { source: rej.json, path: "doubled" })
    return { status: st.text, summary: sm.text, doubled: db.number }
  }
})"#;
        let child_file = child_dir.join("worker.bp");
        std::fs::write(&child_file, child_src).unwrap();

        // Parent blueprint calling child via bp.callBlueprint with pausePolicy="approve" and parallel calls.
        let parent_src = r#"export default workflow("Master Orchestrator", {
  outputs: { statusA: "Text", summaryA: "Text", doubledA: "Number", statusB: "Text" }
}, (bp) => {
  const argsA = bp.transform("拼装入参A", {}, () => ({ label: "hero", count: 7 }))
  const callA = bp.callBlueprint("调用子蓝图A", {
    path: "child/worker.bp",
    inputs: argsA.json,
    pausePolicy: "approve",
    pauseComment: "auto-ok"
  })
  const callB = bp.callBlueprint("调用子蓝图B", {
    path: "child/worker.bp",
    inputs: { label: "vfx", count: 3 },
    pausePolicy: "reject",
    pauseComment: "auto-reject"
  })
  const summaryA = bp.jsonGet("提取A摘要", { source: callA.outputs, path: "summary" })
  const doubledA = bp.jsonGet("提取A数值", { source: callA.outputs, path: "doubled" })
  return { statusA: callA.status, summaryA: summaryA.text, doubledA: doubledA.number, statusB: callB.status }
})"#;

        let reg = Arc::new(crate::catalog::create_hydrated_builtin_registry());
        let doc = compile_blueprint_script(parent_src, &reg.specs, false).expect("compile parent");

        // 1) Lossless script decompile + recompile round-trip.
        let decompiled = decompile_blueprint_to_script(&doc, &reg.specs, false);
        assert!(decompiled.contains("bp.callBlueprint"), "decompiled script should use bp.callBlueprint:\n{}", decompiled);
        let recompiled = compile_blueprint_script(&decompiled, &reg.specs, false).expect("recompile");
        assert_eq!(doc.nodes.len(), recompiled.nodes.len());

        // 2) Host-aware diagnostics pass for valid target and flag missing target.
        let issues = diagnose_document_at(&doc, &reg.specs, Some(&tmp));
        assert!(issues.iter().all(|i| i.severity != "error"), "unexpected diagnostic errors: {:?}", issues);

        let bad_src = r#"export default workflow("Bad", {}, (bp) => {
  bp.callBlueprint("缺失目标", { path: "child/missing.bp" })
})"#;
        let bad_doc = compile_blueprint_script(bad_src, &reg.specs, false).unwrap();
        let bad_issues = diagnose_document_at(&bad_doc, &reg.specs, Some(&tmp));
        assert!(bad_issues.iter().any(|i| i.code.as_deref() == Some("blueprint-path-invalid")));

        // 3) Cross-file whitebox audit propagates side-effect + gate from child, and marks unknown without dir.
        let audits_with_dir = analyze_at(&doc, &doc.nodes, &reg.specs, Some(&tmp));
        let call_a_audit = audits_with_dir.get("callA").expect("callA audit");
        assert!(call_a_audit.tiers.contains(&"side-effect".to_string()), "expected side-effect: {:?}", call_a_audit.tiers);
        assert!(call_a_audit.tiers.contains(&"gate".to_string()), "expected gate: {:?}", call_a_audit.tiers);
        assert!(!call_a_audit.tiers.contains(&"unknown".to_string()), "valid static target should not be unknown: {:?}", call_a_audit.tiers);

        let audits_no_dir = analyze_at(&doc, &doc.nodes, &reg.specs, None);
        assert_eq!(audits_no_dir.get("callA").unwrap().tiers, vec!["unknown".to_string()]);

        // 4) Runtime execution: child runs in its own directory, pausePolicy approves/rejects workflow pauses, emits child-run events.
        let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
        let ev_clone = events.clone();
        let res = run_blueprint(
            &doc,
            reg.clone(),
            RunOptions {
                workspace: Some(tmp.clone()),
                on_event: Arc::new(move |ev| {
                    ev_clone.lock().unwrap().push(ev);
                }),
                ..Default::default()
            },
        )
        .await
        .expect("run master orchestrator");
        assert_eq!(res.workflow_outputs["statusA"], json!("approved"));
        assert_eq!(res.workflow_outputs["summaryA"], json!("hero:auto-ok"));
        assert_eq!(res.workflow_outputs["doubledA"], json!(14.0));
        assert_eq!(res.workflow_outputs["statusB"], json!("rejected"));
        assert!(child_dir.join("out.txt").is_file(), "child relative write must resolve in child dir");

        {
            let ev_list = events.lock().unwrap();
            assert!(ev_list.iter().any(|e| e.get("type") == Some(&json!("child-run-start")) && e.get("targetKind") == Some(&json!("blueprint"))));
            assert!(ev_list.iter().any(|e| e.get("type") == Some(&json!("child-run-end")) && e.get("phase") == Some(&json!("completed"))));
        }

        // 5) Cycle detection prevents self-recursion.
        let cyc_file = tmp.join("self_cycle.bp");
        let cyc_src = r#"export default workflow("Cycle", {}, (bp) => {
  bp.callBlueprint("自递归", { path: "self_cycle.bp" })
})"#;
        std::fs::write(&cyc_file, cyc_src).unwrap();
        let cyc_doc = compile_blueprint_script(cyc_src, &reg.specs, false).unwrap();
        let cyc_err = run_blueprint(
            &cyc_doc,
            reg.clone(),
            RunOptions {
                workspace: Some(tmp.clone()),
                ..Default::default()
            },
        )
        .await
        .expect_err("self-cycle must fail");
        assert!(cyc_err.message().contains("循环调用"), "unexpected cycle error: {}", cyc_err.message());

        // 6) Security/breakpoint pauses are NOT bypassed by pausePolicy="approve".
        let bp_child_file = child_dir.join("with_breakpoint.bp");
        let bp_child_src = r#"export default workflow("Breakpoint Child", {}, (bp) => {
  bp.log("输出", { id: "bp_node", value: "ok", breakpoint: true })
})"#;
        std::fs::write(&bp_child_file, bp_child_src).unwrap();
        let bp_parent_src = r#"export default workflow("Call Breakpoint", {}, (bp) => {
  bp.callBlueprint("调用带断点子蓝图", { path: "child/with_breakpoint.bp", pausePolicy: "approve" })
})"#;
        let bp_parent_doc = compile_blueprint_script(bp_parent_src, &reg.specs, false).unwrap();
        let seen_breakpoint = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let seen_bp_clone = seen_breakpoint.clone();
        run_blueprint(
            &bp_parent_doc,
            reg.clone(),
            RunOptions {
                workspace: Some(tmp.clone()),
                pause_handler: Some(Arc::new(move |req| {
                    let flag = seen_bp_clone.clone();
                    Box::pin(async move {
                        if req.reason == "breakpoint" {
                            flag.store(true, std::sync::atomic::Ordering::SeqCst);
                        }
                        Ok(ResumeDecision {
                            pause_id: req.pause_id,
                            action: "resume".into(),
                            ..Default::default()
                        })
                    })
                })),
                ..Default::default()
            },
        )
        .await
        .expect("breakpoint pause forwarded to parent handler");
        assert!(seen_breakpoint.load(std::sync::atomic::Ordering::SeqCst), "pausePolicy=approve must NEVER bypass breakpoints");

        // 7) Preflight detects missing required capability inside statically referenced external blueprint before running.
        let recent_child_file = child_dir.join("needs_recent.bp");
        std::fs::write(
            &recent_child_file,
            r#"export default workflow("Needs Recent", {}, (bp) => {
  bp.agent("最近蓝图代理", { prompt: "hi", blueprintTools: "recent" })
})"#,
        )
        .unwrap();
        let preflight_parent = compile_blueprint_script(
            r#"export default workflow("Preflight Parent", {}, (bp) => {
  bp.callBlueprint("调用需要桌面能力的子蓝图", { path: "child/needs_recent.bp" })
})"#,
            &reg.specs,
            false,
        )
        .unwrap();
        let preflight_err = run_blueprint(
            &preflight_parent,
            reg.clone(),
            RunOptions {
                workspace: Some(tmp.clone()),
                ..Default::default()
            },
        )
        .await
        .expect_err("preflight must reject missing child capability before side effects");
        assert!(
            preflight_err.message().contains("缺少执行能力"),
            "expected preflight error, got: {}",
            preflight_err.message()
        );

        // 8) Legacy .bp.js targets are rejected with no compatibility.
        let legacy_file = child_dir.join("legacy.bp.js");
        std::fs::write(&legacy_file, child_src).unwrap();
        let legacy_parent = compile_blueprint_script(
            r#"export default workflow("Legacy Parent", {}, (bp) => {
  bp.callBlueprint("旧格式", { path: "child/legacy.bp.js" })
})"#,
            &reg.specs,
            false,
        )
        .unwrap();
        let legacy_issues = diagnose_document_at(&legacy_parent, &reg.specs, Some(&tmp));
        assert!(legacy_issues.iter().any(|i| i.code.as_deref() == Some("blueprint-path-invalid") && i.message.contains(".bp")));
        let legacy_err = run_blueprint(
            &legacy_parent,
            reg.clone(),
            RunOptions {
                workspace: Some(tmp.clone()),
                ..Default::default()
            },
        )
        .await
        .expect_err("legacy .bp.js target must be rejected");
        assert!(legacy_err.message().contains(".bp"), "unexpected legacy error: {}", legacy_err.message());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn blueprint_extension_helpers_reject_legacy_bp_js() {
        assert!(crate::is_blueprint_path("workflow.bp"));
        assert!(crate::is_blueprint_path("dir/WORKFLOW.BP"));
        assert!(crate::is_blueprint_path("  中文.bp  "));
        assert!(!crate::is_blueprint_path("workflow.bp.js"));
        assert!(!crate::is_blueprint_path("workflow.js"));
        assert!(!crate::is_blueprint_path(".bp"));
        assert!(!crate::is_blueprint_path("workflow.bp/"));
        assert!(!crate::is_blueprint_path("workflow.bp\\"));
        assert!(!crate::is_blueprint_path(""));
        assert_eq!(crate::strip_blueprint_ext("workflow.bp"), "workflow");
        assert_eq!(crate::strip_blueprint_ext("workflow.BP"), "workflow");
        assert_eq!(crate::strip_blueprint_ext("workflow.bp.bp"), "workflow.bp");
        assert_eq!(crate::strip_blueprint_ext(".bp"), ".bp");
        assert_eq!(crate::strip_blueprint_ext("workflow.bp.js"), "workflow.bp.js");
    }

    #[test]
    fn plugin_alias_meta_degrades_gracefully_without_plugin() {
        use crate::script::{compile_blueprint_script, decompile_blueprint_to_script, patch_blueprint_meta};
        use crate::types::NodeSpec;

        let mut specs = create_builtin_registry().specs;
        let run_spec: NodeSpec = serde_json::from_value(json!({
            "id": "acme.run",
            "label": "Acme Run",
            "mode": "action",
            "inputs": [
                { "id": "in", "label": "执行", "type": "Exec" },
                { "id": "payload", "label": "载荷", "type": "Text" }
            ],
            "outputs": [
                { "id": "done", "label": "完成", "type": "Exec" },
                { "id": "reply", "label": "结果", "type": "Text" }
            ],
            "scriptAlias": "acmeRun",
            "pluginId": "acme-sample"
        }))
        .unwrap();
        let trig_spec: NodeSpec = serde_json::from_value(json!({
            "id": "acme.on-event",
            "label": "Acme Event",
            "mode": "action",
            "entry": true,
            "trigger": true,
            "triggerKind": "acme",
            "inputs": [],
            "outputs": [
                { "id": "done", "label": "触发", "type": "Exec" },
                { "id": "msg", "label": "消息", "type": "Text" }
            ],
            "scriptAlias": "onAcmeEvent",
            "pluginId": "acme-sample"
        }))
        .unwrap();
        specs.insert("acme.run".to_string(), run_spec);
        specs.insert("acme.on-event".to_string(), trig_spec);

        let src = r#"export default workflow("Acme Flow", (bp) => {
  bp.onAcmeEvent("收到事件", { channel: "ops" }, (ev) => {
    const r = bp.acmeRun("调用 Acme", { payload: ev.msg })
    bp.log("记录", { value: r.reply })
  })
})"#;
        let doc = compile_blueprint_script(src, &specs, false).expect("compile with plugin");
        let saved = decompile_blueprint_to_script(&doc, &specs, true);
        assert!(saved.contains("bp.onAcmeEvent"), "keeps trigger alias: {}", saved);
        assert!(saved.contains("bp.acmeRun"), "keeps action alias: {}", saved);
        assert!(saved.contains("\"pluginAliases\""), "emits pluginAliases meta: {}", saved);

        // Recompile WITHOUT the plugin installed (allow_missing = true):
        let builtin_specs = create_builtin_registry().specs;
        let degraded = compile_blueprint_script(&saved, &builtin_specs, true)
            .expect("missing plugin alias must degrade cleanly");
        assert!(degraded.nodes.iter().any(|n| n.type_id == "acme.on-event"));
        assert!(degraded.nodes.iter().any(|n| n.type_id == "acme.run"));
        assert!(
            degraded.edges.iter().any(|e| e.from.pin_id == "msg" && e.to.pin_id == "payload"),
            "data wire between degraded plugin nodes preserved: {:?}",
            degraded.edges
        );

        // patch_blueprint_meta (used by `bp layout --write`) must preserve pluginAliases.
        let patched = patch_blueprint_meta(&saved, &doc);
        assert!(
            patched.contains("\"pluginAliases\""),
            "patch_blueprint_meta must retain pluginAliases: {}",
            patched
        );
        let degraded_after_patch = compile_blueprint_script(&patched, &builtin_specs, true)
            .expect("patched script still degrades cleanly without plugin");
        assert!(degraded_after_patch.nodes.iter().any(|n| n.type_id == "acme.run"));
    }

    #[tokio::test]
    async fn subgraph_forward_reference_and_non_ascii_transform_pins() {
        use crate::script::{compile_blueprint_script, decompile_blueprint_to_script};

        let reg = Arc::new(crate::catalog::create_hydrated_builtin_registry());
        let src = r#"const outerSg = subgraph("外层子图", {
  id: "sg_outer",
  inputs: { label: "Text" },
  outputs: { out: "Text" },
}, (bp, inp) => {
  const inner = bp.call("调用内层", innerSg, { text: inp.label })
  return { out: inner.result }
})

const innerSg = subgraph("内层子图", {
  id: "sg_inner",
  inputs: { text: "Text" },
  outputs: { result: "Text" },
}, (bp, inp) => {
  const t = bp.transform("中文参数变换", { 标题: inp.text, 数量: 3 }, ({ 标题, 数量 }) => `${标题}:${数量}`)
  return { result: t.text }
})

export default workflow("Forward & Unicode", { outputs: { finalText: "Text" } }, (bp) => {
  const res = bp.call("执行外层", outerSg, { label: "样本" })
  return { finalText: res.out }
})"#;
        let doc = compile_blueprint_script(src, &reg.specs, false)
            .expect("forward-referenced subgraph and Chinese transform keys must compile");
        let run = run_blueprint(&doc, reg.clone(), RunOptions::default())
            .await
            .expect("forward-referenced subgraph and Chinese transform keys must run");
        assert_eq!(run.workflow_outputs.get("finalText"), Some(&json!("样本:3")));

        // Decompiler must emit innerSg before outerSg even when doc.subgraphs has outer first.
        let decompiled = decompile_blueprint_to_script(&doc, &reg.specs, true);
        let pos_inner = decompiled.find("id: \"sg_inner\"").expect("inner emitted");
        let pos_outer = decompiled.find("id: \"sg_outer\"").expect("outer emitted");
        assert!(
            pos_inner < pos_outer,
            "callee subgraph should be emitted before caller:\n{}",
            decompiled
        );
        let roundtrip = compile_blueprint_script(&decompiled, &reg.specs, false)
            .expect("roundtrip recompile succeeds");
        let run2 = run_blueprint(&roundtrip, reg, RunOptions::default())
            .await
            .expect("roundtrip execution succeeds");
        assert_eq!(run2.workflow_outputs.get("finalText"), Some(&json!("样本:3")));
    }

    #[tokio::test]
    async fn python_code_script_demo_mode_skips_execution_and_pause() {
        use crate::script::compile_blueprint_script;

        let reg = Arc::new(crate::catalog::create_hydrated_builtin_registry());
        let src = r#"export default workflow("Demo Python", { outputs: { out: "Text" } }, (bp) => {
  const py = bp.script("Python 节点", {
    language: "python",
    code: "import sys; sys.exit(99)",
    requireConfirm: true,
  })
  return { out: py.text }
})"#;
        let doc = compile_blueprint_script(src, &reg.specs, false).unwrap();
        let res = run_blueprint(
            &doc,
            reg,
            RunOptions {
                demo: true,
                pause_handler: Some(Arc::new(|_req| {
                    Box::pin(async move { Err("demo mode must not pause for Python confirm".into()) })
                })),
                ..Default::default()
            },
        )
        .await
        .expect("demo mode should skip Python confirm and subprocess");
        let text = res
            .workflow_outputs
            .get("out")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        assert!(text.contains("[demo]"), "expected demo marker, got: {}", text);
    }

    #[tokio::test]
    async fn file_sync_rejects_nested_source_in_merge_and_node_run_rejects_unknown_subgraph() {
        use crate::diagnostics::diagnose_document_at;
        use crate::engine::NodeRunOptions;
        use crate::script::compile_blueprint_script;

        let reg = Arc::new(crate::catalog::create_hydrated_builtin_registry());
        let tmp = std::env::temp_dir().join(format!("bp-sync-nested-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(tmp.join("out/sub")).unwrap();
        std::fs::write(tmp.join("out/sub/a.txt"), "hello").unwrap();

        let src = r#"export default workflow("Nested Sync", (bp) => {
  bp.syncDir("同步", { source: "out/sub", target: "out", mode: "merge" })
})"#;
        let doc = compile_blueprint_script(src, &reg.specs, false).unwrap();
        let issues = diagnose_document_at(&doc, &reg.specs, Some(&tmp));
        assert!(
            issues.iter().any(|i| i.code.as_deref() == Some("file-target-invalid")),
            "expected file-target-invalid for merge mode when source is inside target, got: {:?}",
            issues
        );

        let err = run_blueprint(
            &doc,
            reg.clone(),
            RunOptions {
                workspace: Some(tmp.clone()),
                ..Default::default()
            },
        )
        .await
        .expect_err("runtime must also reject source inside target in merge mode");
        assert!(
            err.message().contains("包含") || err.message().contains("不能"),
            "unexpected error: {}",
            err.message()
        );

        // Missing node_run.subgraph_id must error rather than falling back to root graph.
        let simple = compile_blueprint_script(
            r#"export default workflow("Simple", (bp) => {
  bp.log("日志", { id: "log_1", value: "ok" })
})"#,
            &reg.specs,
            false,
        )
        .unwrap();
        let sg_err = run_blueprint(
            &simple,
            reg,
            RunOptions {
                node_run: Some(NodeRunOptions {
                    node_id: "log_1".to_string(),
                    subgraph_id: Some("nonexistent_sg".to_string()),
                    mode: "only".to_string(),
                    snapshot: None,
                    only_indices: None,
                }),
                ..Default::default()
            },
        )
        .await
        .expect_err("nonexistent subgraph_id in node_run must fail");
        assert!(
            sg_err.message().contains("nonexistent_sg"),
            "expected missing subgraph id error, got: {}",
            sg_err.message()
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
