use bp_core::{
    catalog::create_hydrated_builtin_registry,
    engine::{run_blueprint, NodeRunOptions, RunOptions},
    ext_plugin::{worker_capability, StdioPluginProcess},
    types::{BlueprintDoc, ExecutionRequirement},
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

fn edge(from: &str, to: &str) -> Value {
    json!({"from":{"nodeId":from,"pinId":"done"},"to":{"nodeId":to,"pinId":"in"}})
}

#[tokio::test]
async fn missing_service_stops_before_first_node_and_respects_scope() {
    let mut registry = create_hydrated_builtin_registry();
    registry
        .specs
        .get_mut("debug.log")
        .unwrap()
        .execution_requirements
        .push(ExecutionRequirement {
            capability: "example.service".into(),
            skip_in_demo: true,
        });
    let registry = Arc::new(registry);
    let mut doc: BlueprintDoc = serde_json::from_value(json!({
        "formatVersion":1,
        "nodes":[{"id":"start","typeId":"flow.start"},{"id":"write","typeId":"file.write"},
                 {"id":"invoke","typeId":"flow.subgraph","config":{"subgraphId":"nested"}}],
        "edges":[edge("start","write"),edge("write","invoke")],
        "subgraphs":[{"id":"nested","name":"Nested","nodes":[
            {"id":"start","typeId":"subgraph.input"},{"id":"consumer","typeId":"debug.log"}],
            "edges":[edge("start","consumer")]}]
    }))
    .unwrap();
    let err = run_blueprint(
        &doc,
        registry.clone(),
        RunOptions {
            on_event: Arc::new(|_| panic!("execution started before preflight")),
            ..Default::default()
        },
    )
    .await
    .unwrap_err()
    .message();
    assert!(
        err.contains("nested / consumer") && err.contains("example.service"),
        "{err}"
    );

    doc.edges.clear();
    run_blueprint(&doc, registry.clone(), RunOptions::default())
        .await
        .unwrap();
    let single = || {
        Some(NodeRunOptions {
            node_id: "consumer".into(),
            subgraph_id: Some("nested".into()),
            ..Default::default()
        })
    };
    let err = run_blueprint(
        &doc,
        registry.clone(),
        RunOptions {
            node_run: single(),
            ..Default::default()
        },
    )
    .await
    .unwrap_err();
    assert!(err.message().contains("example.service"));
    run_blueprint(
        &doc,
        registry.clone(),
        RunOptions {
            node_run: single(),
            demo: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let mut opts = RunOptions {
        node_run: single(),
        ..Default::default()
    };
    opts.pinned_outputs.insert(
        "nested\0consumer".into(),
        json!({"typeId":"debug.log","outputs":{}}),
    );
    run_blueprint(&doc, registry, opts).await.unwrap();
}

#[tokio::test]
async fn headless_provider_receives_real_plugin_request_without_editor() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/plugins");
    let proc = StdioPluginProcess::spawn_from_dir(&root.join("protocol-probe"))
        .await
        .unwrap();
    let mut registry = create_hydrated_builtin_registry();
    proc.register_into(&mut registry);
    assert!(registry.specs["probe.preview"]
        .execution_requirements
        .is_empty());
    assert!(proc.web_bundle("../index").await.is_err());
    let doc: BlueprintDoc = serde_json::from_value(json!({
        "formatVersion":1,"name":"Headless",
        "nodes":[{"id":"start","typeId":"flow.start"},{"id":"export","typeId":"probe.compute",
            "config":{"path":"test.bin"}}],
        "edges":[edge("start","export")]
    })).unwrap();
    let mut registry = Arc::new(registry);
    let key = worker_capability("protocol-probe");
    let err = run_blueprint(&doc, registry.clone(), RunOptions::default())
        .await
        .unwrap_err()
        .message();
    assert!(err.contains(&key) && err.contains("export"), "{err}");
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join("test.bin"), b"fixture").unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    Arc::get_mut(&mut registry).unwrap().services.insert(
        key,
        Arc::new(move |payload| {
            tx.send(payload).unwrap();
            Box::pin(async { Err("provider reached".into()) })
        }),
    );
    let result = run_blueprint(
        &doc,
        registry,
        RunOptions {
            workspace: Some(dir.clone()),
            ..Default::default()
        },
    )
    .await;
    let request = rx
        .try_recv()
        .unwrap_or_else(|_| panic!("provider not called: {result:?}"));
    assert_eq!(request["request"]["names"][0], "test.bin");
    assert_eq!(request["files"][0]["__bpBytes"], "Zml4dHVyZQ==");
    proc.shutdown().await;
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn lazy_data_service_is_required_unless_input_is_replayed() {
    let mut registry = create_hydrated_builtin_registry();
    registry
        .specs
        .get_mut("data.add")
        .unwrap()
        .execution_requirements
        .push(ExecutionRequirement {
            capability: "pure.service".into(),
            skip_in_demo: false,
        });
    let doc:BlueprintDoc=serde_json::from_value(json!({
        "formatVersion":1,"nodes":[{"id":"s","typeId":"flow.start"},
          {"id":"sum","typeId":"data.add"},{"id":"log","typeId":"debug.log"}],
        "edges":[edge("s","log"),{"from":{"nodeId":"sum","pinId":"value"},"to":{"nodeId":"log","pinId":"value"}}]
    })).unwrap();
    let registry = Arc::new(registry);
    let err = run_blueprint(&doc, registry.clone(), RunOptions::default())
        .await
        .unwrap_err()
        .message();
    assert!(err.contains("pure.service"), "{err}");
    let node_run = Some(NodeRunOptions {
        node_id: "log".into(),
        snapshot: Some(json!({"inputs":{"value":[42]}})),
        ..Default::default()
    });
    run_blueprint(
        &doc,
        registry,
        RunOptions {
            node_run,
            ..Default::default()
        },
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn binary_preview_extensions_belong_to_the_loaded_plugin() {
    use bp_core::security::binary_mime_for_ext;
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/plugins");
    let mut registry = create_hydrated_builtin_registry();
    let first = StdioPluginProcess::spawn_from_dir(&root.join("protocol-probe"))
        .await
        .unwrap();
    let second = StdioPluginProcess::spawn_from_dir(&root.join("preview-probe"))
        .await
        .unwrap();
    first.register_into(&mut registry);
    second.register_into(&mut registry);
    let allowed = |ext, id| binary_mime_for_ext(ext, id, &registry.specs).is_some();
    assert!(allowed("txt", "protocol-probe"));
    assert!(allowed("json", "preview-probe"));
    assert!(!allowed("txt", "preview-probe"));
    assert!(!allowed("json", "protocol-probe"));
    assert!(!allowed("txt", "unloaded"));
    assert!(!allowed("exe", "protocol-probe"));
    first.shutdown().await;
    second.shutdown().await;
}

#[tokio::test]
async fn external_agents_cannot_inherit_the_parent_recent_provider() {
    let reg = Arc::new(create_hydrated_builtin_registry());
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(dir.join("child")).unwrap();
    let doc = bp_core::script::compile_blueprint_script(
        r#"export default workflow("Parent", (bp) => {
            bp.writeText("Write", {filename:"marker.txt", text:"probe"})
            bp.callBlueprint("Child", {path:"child/needs_recent.bp"})
        })"#,
        &reg.specs,
        false,
    )
    .unwrap();
    for mode in ["recent", "recent-review"] {
        std::fs::write(
            dir.join("child/needs_recent.bp"),
            format!(
                r#"
            export default workflow("Child", (bp) => {{
                bp.agent("Recent", {{prompt:"hello", blueprintTools:"{mode}"}})
            }})"#
            ),
        )
        .unwrap();
        for desktop in [false, true] {
            let mut options = RunOptions {
                workspace: Some(dir.clone()),
                ..Default::default()
            };
            if desktop {
                options.recent_blueprints = Some(Arc::new(|| (None, vec![])));
            }
            let result = run_blueprint(&doc, reg.clone(), options).await;
            assert!(!dir.join("marker.txt").exists(), "{mode} desktop={desktop}");
            let err = result.unwrap_err().message();
            assert!(
                err.contains("缺少执行能力")
                    && err.contains("child/needs_recent.bp")
                    && err.contains("最近蓝图"),
                "{err}"
            );
        }
    }
    std::fs::remove_dir_all(dir).unwrap();
}
