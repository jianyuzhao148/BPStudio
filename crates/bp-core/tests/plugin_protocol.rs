use bp_core::{
    builtins::create_builtin_registry,
    diagnostics::diagnose_document,
    engine::{run_blueprint, RunOptions},
    ext_plugin::{verify_plugin_dir_live, StdioPluginProcess},
    script::{compile_blueprint_script, decompile_blueprint_to_script},
};
use serde_json::{json, Value};
use std::sync::Arc;

#[tokio::test]
async fn fixture_plugins_handshake_and_custom_type_execution() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let plugins = root.join("fixtures/plugins");
    for name in ["arch-area-sample", "protocol-probe", "preview-probe"] {
        let report = verify_plugin_dir_live(&plugins.join(name)).await;
        assert!(report.ok, "{name} handshake failed: {:?}", report.errors);
        assert!(
            report.node_count >= Some(1),
            "{name} did not register nodes"
        );
    }

    let arch_proc = StdioPluginProcess::spawn_from_dir(&plugins.join("arch-area-sample"))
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
    let arch_doc =
        compile_blueprint_script(&arch_src, &reg.specs, false).expect("compile arch-room-area.bp");
    let diag = diagnose_document(&arch_doc, &reg.specs);
    assert!(
        diag.is_empty(),
        "arch-room-area strict diagnose failed: {:?}",
        diag
    );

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
        assert_eq!(
            room_done.pointer("/state/outputs/area"),
            Some(&json!("15.12"))
        );
        assert_eq!(
            room_done.pointer("/state/outputPreview/kind"),
            Some(&json!("sandbox-html"))
        );
    }
    arch_proc.shutdown().await;
}

#[tokio::test]
async fn plugin_json_import_inspection_and_script_aliases_roundtrip() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/plugins/protocol-probe");
    let plugin = StdioPluginProcess::spawn_from_dir(&dir).await.unwrap();
    let matched = plugin
        .match_json_file("probe.preview", "item.json", &json!({"text": "hello"}))
        .await
        .unwrap();
    assert_eq!(matched["name"], "item.json");
    let inspected = plugin
        .inspect_node("probe.preview", &matched["config"])
        .await
        .unwrap();
    assert_eq!(inspected["title"], "hello");
    assert!(plugin
        .match_json_file("probe.preview", "item.json", &json!({}))
        .await
        .is_none());

    let mut reg = create_builtin_registry();
    plugin.register_into(&mut reg);
    let source = r#"export default workflow("Echo", (bp) => {
  bp.onProbeEvent({}, (ev) => {
    bp.probePreview({ text: ev.text })
  })
})"#;
    let doc = compile_blueprint_script(source, &reg.specs, false).unwrap();
    assert!(doc.nodes.iter().any(|n| n.type_id == "probe.event"));
    assert!(doc.nodes.iter().any(|n| n.type_id == "probe.preview"));
    let script = decompile_blueprint_to_script(&doc, &reg.specs, false);
    assert!(script.contains("bp.onProbeEvent"), "{script}");
    assert!(script.contains("bp.probePreview"), "{script}");
    plugin.shutdown().await;
}
