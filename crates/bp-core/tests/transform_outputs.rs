use bp_core::catalog::create_hydrated_builtin_registry;
use bp_core::compiler::{compile_document, CompileOptions};
use bp_core::diagnostics::diagnose_document_at;
use bp_core::engine::{run_blueprint, RunOptions};
use bp_core::script::{compile_blueprint_script, decompile_blueprint_to_script};
use serde_json::json;
use std::sync::Arc;

#[tokio::test]
async fn bp_transform_multi_output_pins_execute_and_roundtrip_without_json_get() {
    let reg = Arc::new(create_hydrated_builtin_registry());
    let src = r#"export default workflow("Multi-Output Transform", {
  inputs: { name: "Text", factor: "Number" },
  outputs: { outDir: "Text", doubled: "Number", summary: "JSON" }
}, (bp, input) => {
  const { outDir, doubled, summary } = bp.transform(
    "计算计划",
    { name: input.name, factor: input.factor },
    {
      id: "plan_node",
      outputs: { outDir: "Text", doubled: "Number", summary: "JSON" }
    },
    ({ name, factor }) => ({
      outDir: "dist/" + name,
      doubled: Number(factor) * 2,
      summary: { name, ok: true }
    })
  )
  return { outDir, doubled, summary }
})"#;

    let doc = compile_blueprint_script(src, &reg.specs, false).expect("compile multi-output transform");
    let issues = diagnose_document_at(&doc, &reg.specs, None);
    assert!(issues.is_empty(), "strict diagnose must be clean: {:?}", issues);
    assert!(
        !doc.nodes.iter().any(|n| n.type_id == "json.get"),
        "should not need any json.get nodes"
    );
    let plan = doc.nodes.iter().find(|n| n.id == "plan_node").expect("custom id preserved");
    assert_eq!(plan.custom_outputs.len(), 3);

    let mut opts = RunOptions::default();
    opts.workflow_inputs.insert("name".into(), json!("hero"));
    opts.workflow_inputs.insert("factor".into(), json!(7));
    let res = run_blueprint(&doc, reg.clone(), opts).await.expect("run ok");
    assert_eq!(res.workflow_outputs["outDir"], json!("dist/hero"));
    assert_eq!(res.workflow_outputs["doubled"], json!(14));
    assert_eq!(res.workflow_outputs["summary"], json!({ "name": "hero", "ok": true }));

    // Lossless roundtrip via decompile -> compile -> execute.
    let decompiled = decompile_blueprint_to_script(&doc, &reg.specs, true);
    assert!(
        decompiled.contains("outputs: { outDir: \"Text\", doubled: \"Number\", summary: \"JSON\" }"),
        "decompiled script should emit concise outputs map:\n{}",
        decompiled
    );
    let doc2 = compile_blueprint_script(&decompiled, &reg.specs, false).expect("recompile ok");
    let mut opts2 = RunOptions::default();
    opts2.workflow_inputs.insert("name".into(), json!("mage"));
    opts2.workflow_inputs.insert("factor".into(), json!(5));
    let res2 = run_blueprint(&doc2, reg, opts2).await.expect("roundtrip run ok");
    assert_eq!(res2.workflow_outputs["outDir"], json!("dist/mage"));
    assert_eq!(res2.workflow_outputs["doubled"], json!(10));
    assert_eq!(res2.workflow_outputs["summary"], json!({ "name": "mage", "ok": true }));
}

#[test]
fn custom_outputs_reject_exec_type_and_non_dynamic_nodes() {
    let reg = create_hydrated_builtin_registry();

    // Exec pin in customOutputs must be rejected.
    let bad_exec = compile_blueprint_script(
        r#"export default workflow("Bad Exec", (bp) => {
  bp.transform("非法", {}, { outputs: { trigger: "Exec" } }, () => ({ trigger: 1 }))
})"#,
        &reg.specs,
        false,
    )
    .expect("script compiles into doc before validation");
    let err = compile_document(&bad_exec, &reg.specs, CompileOptions::default())
        .expect_err("Exec custom output must be rejected");
    assert!(err.contains("引脚声明无效"), "{err}");

    // Node without dynamicOutputs must reject customOutputs.
    let mut doc = compile_blueprint_script(
        r#"export default workflow("Non Dynamic", (bp) => {
  bp.log("日志", { id: "log_1", value: "hi" })
})"#,
        &reg.specs,
        false,
    )
    .unwrap();
    doc.nodes
        .iter_mut()
        .find(|n| n.id == "log_1")
        .unwrap()
        .custom_outputs
        .push(bp_core::types::PortSpec::new("extra", "Extra", "Text"));
    let err2 = compile_document(&doc, &reg.specs, CompileOptions::default())
        .expect_err("non-dynamic node must reject customOutputs");
    assert!(err2.contains("自定义输出引脚无效"), "{err2}");
}
