use bp_core::audit::{analyze, analyze_with_source};
use bp_core::catalog::{builtin_catalog_value, create_hydrated_builtin_registry};
use bp_core::diagnostics::{diagnose_document, diagnose_document_with_source};
use bp_core::dts::generate_bp_dts;
use bp_core::engine::{run_blueprint, CoreRegistry, PauseHandler, ResumeDecision, RunOptions};
use bp_core::script::{compile_blueprint_script, decompile_blueprint_to_ts};
use bp_core::storage::load_service_settings_runtime;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::sync::Arc;
use uuid::Uuid;

fn build_registry() -> Arc<CoreRegistry> {
    Arc::new(create_hydrated_builtin_registry())
}

fn temp_dir(prefix: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("{}-{}", prefix, Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[tokio::test]
async fn ts_v2_full_workflow_compiles_diagnoses_executes_and_roundtrips() {
    let reg = build_registry();
    let src = r#"
import { agent, flow, pause, log } from "bp"

type ScoreReport = {
  pass: boolean
  score: number
  tags?: string[]
}

function normalizeLabel(s: string): string {
  return s.trim().toUpperCase()
}

function evaluateItem(label: string, bonus = 5) {
  const clean = normalizeLabel(label)
  const check = agent<ScoreReport>("审阅条目", {
    id: "ai_eval",
    backend: "codex",
    prompt: `评估 ${clean}`,
  })
  const finalScore = (check.score ?? 0) + bonus
  return {
    label: clean,
    score: finalScore,
    passed: check.pass && finalScore >= 80,
  }
}

export default function main(items: string[] = [" alpha ", "beta", "gamma"], autoApprove = true) {
  const normalized = items.map((x) => x.trim()).filter((x) => x.length > 0)

  const mapped = flow.map("批量评估", normalized, { concurrency: 2 }, (item) => {
    const r = evaluateItem(item, 10)
    return r
  })

  const [p0, p1, p2, p3] = flow.parallel("四路并发聚合", [
    () => {
      const a = log("路0", { value: mapped.length })
      return a.value
    },
    () => {
      const b = log("路1", { value: "B" })
      return b.value
    },
    () => {
      const c = log("路2", { value: 42 })
      return c.value
    },
    () => {
      const d = log("路3", { value: true })
      return d.value
    },
  ])

  let verdict = "pending"
  if (autoApprove) {
    const gate = pause("人工终审", { data: mapped, note: "检查分数" })
    if (gate.approved) {
      verdict = "shipped"
    } else {
      verdict = "rejected"
    }
  } else {
    verdict = "skipped"
  }

  const retried = flow.retry("重试读取", { attempts: 2, delayMs: 10 }, (attempt) => {
    const logged = log("尝试", { value: attempt })
    return logged.value
  })

  return {
    count: p0,
    tag: p1,
    magic: p2,
    ok: p3,
    verdict,
    retried,
    results: mapped,
  }
}
"#;

    let doc = compile_blueprint_script(src, &reg.specs, false).expect("TS v2 must compile");
    assert_eq!(doc.name, "main");
    // Only effectful `evaluateItem` becomes a subgraph; pure `normalizeLabel` stays inlined helper.
    assert_eq!(doc.subgraphs.len(), 1);
    assert_eq!(doc.subgraphs[0].id, "evaluateItem");

    // Verify `agent<ScoreReport>` compiled JSON Schema onto the ai.agent node inside the subgraph.
    let ai_node = doc.subgraphs[0]
        .nodes
        .iter()
        .find(|n| n.id == "ai_eval")
        .expect("ai_eval node in subgraph");
    assert_eq!(
        ai_node.config.get("outputFormat").and_then(Value::as_str),
        Some("json-schema")
    );
    let schema_val = ai_node
        .config
        .get("outputSchema")
        .expect("outputSchema must be generated from ScoreReport");
    let schema_obj = if let Some(s) = schema_val.as_str() {
        serde_json::from_str::<Value>(s).unwrap()
    } else {
        schema_val.clone()
    };
    assert_eq!(schema_obj.pointer("/properties/pass/type"), Some(&json!("boolean")));
    assert_eq!(schema_obj.pointer("/properties/score/type"), Some(&json!("number")));
    assert_eq!(schema_obj.pointer("/properties/tags/type"), Some(&json!("array")));

    // Static diagnostics must report 0 errors and 0 warnings.
    let issues = diagnose_document(&doc, &reg.specs);
    assert!(
        issues.is_empty(),
        "expected 0 diagnostics for clean TS v2 blueprint, got: {:?}",
        issues
    );

    // Execute with Pin mock on `evaluateItem\0ai_eval` and auto-approve pause handler.
    let mut pins = HashMap::new();
    pins.insert(
        "evaluateItem\0ai_eval".to_string(),
        json!({
            "typeId": "ai.agent",
            "outputs": {
                "response": "{\"pass\":true,\"score\":85}",
                "json": { "pass": true, "score": 85, "tags": ["ok"] }
            }
        }),
    );
    let approve: PauseHandler = Arc::new(|req| {
        Box::pin(async move {
            Ok(ResumeDecision {
                pause_id: req.pause_id,
                action: "resume".to_string(),
                ..Default::default()
            })
        })
    });

    let res = run_blueprint(
        &doc,
        reg.clone(),
        RunOptions {
            pinned_outputs: pins,
            pause_handler: Some(approve),
            ..Default::default()
        },
    )
    .await
    .expect("TS v2 workflow must execute cleanly");

    assert_eq!(res.workflow_outputs.get("count").and_then(Value::as_f64), Some(3.0));
    assert_eq!(res.workflow_outputs.get("tag"), Some(&json!("B")));
    assert_eq!(res.workflow_outputs.get("magic").and_then(Value::as_f64), Some(42.0));
    assert_eq!(res.workflow_outputs.get("ok"), Some(&json!(true)));
    assert_eq!(res.workflow_outputs.get("verdict"), Some(&json!("shipped")));
    assert_eq!(res.workflow_outputs.get("retried").and_then(Value::as_f64), Some(1.0));

    // Deterministic order preserved even with concurrency: 2!
    let mapped = res
        .workflow_outputs
        .get("results")
        .and_then(Value::as_array)
        .expect("mapped array");
    assert_eq!(mapped.len(), 3);
    assert_eq!(mapped[0].get("label"), Some(&json!("ALPHA")));
    assert_eq!(mapped[1].get("label"), Some(&json!("BETA")));
    assert_eq!(mapped[2].get("label"), Some(&json!("GAMMA")));
    assert_eq!(mapped[0].get("score").and_then(Value::as_f64), Some(95.0));
    assert_eq!(mapped[0].get("passed"), Some(&json!(true)));

    // Decompile to TS and re-compile to verify lossless round-trip validity.
    let ts_roundtrip = decompile_blueprint_to_ts(&doc, &reg.specs, false);
    assert!(ts_roundtrip.contains("import * as bp from \"bp\""));
    let doc2 = compile_blueprint_script(&ts_roundtrip, &reg.specs, false)
        .expect("decompiled TS must compile back cleanly");
    assert_eq!(doc2.subgraphs.len(), 1);
}

#[tokio::test]
async fn ts_v2_external_bp_import_and_agent_image_generic() {
    let reg = build_registry();
    let dir = temp_dir("bp-v2-ext-import");
    let child_path = dir.join("child.bp");
    let parent_path = dir.join("parent.bp");

    let child_src = r#"
import { fs } from "bp"

export default function child(file = "out.txt", body = "hello-child") {
  fs.write("写子文件", { path: file, text: body })
  return { written: file }
}
"#;
    let parent_src = r#"
import { agent } from "bp"
import child from "./child.bp"

export default function parent() {
  const res = child({ file: "note.txt", body: "from-parent" })
  const img = agent<Image>("生成示例图", {
    id: "gen_img",
    backend: "agy",
    prompt: "a minimal paper boat",
  })
  return { written: res.written, hasImage: img.hasGeneratedImage }
}
"#;
    fs::write(&child_path, child_src).unwrap();
    fs::write(&parent_path, parent_src).unwrap();

    let doc = compile_blueprint_script(parent_src, &reg.specs, false).expect("parent compiles");
    let gen_node = doc.nodes.iter().find(|n| n.id == "gen_img").unwrap();
    assert_eq!(
        gen_node.config.get("outputFormat").and_then(Value::as_str),
        Some("image")
    );
    assert_eq!(
        gen_node.config.get("backend").and_then(Value::as_str),
        Some("agy")
    );
    assert_ne!(
        gen_node.config.get("agentId").and_then(Value::as_str),
        Some("agent-codex")
    );

    // Cross-file whitebox audit propagates side-effect from child.bp!
    let audits = analyze_with_source(&doc, &doc.nodes, &reg.specs, Some(&dir), Some(&parent_path));
    let call_node = doc
        .nodes
        .iter()
        .find(|n| n.type_id == "flow.call-blueprint")
        .expect("import child from ./child.bp compiles to flow.call-blueprint");
    assert!(
        audits[&call_node.id]
            .tiers
            .iter()
            .any(|t| t == "side-effect"),
        "child.bp side-effect must propagate to parent import call: {:?}",
        audits[&call_node.id].tiers
    );

    // Execute parent with gen_img pinned so child.bp actually writes note.txt.
    let mut pins = HashMap::new();
    pins.insert(
        "gen_img".to_string(),
        json!({
            "typeId": "ai.agent",
            "outputs": {
                "generatedImage": { "kind": "image", "path": "demo.png" },
                "hasGeneratedImage": true
            }
        }),
    );
    let res = run_blueprint(
        &doc,
        reg.clone(),
        RunOptions {
            workspace: Some(dir.clone()),
            pinned_outputs: pins,
            ..RunOptions::for_file(Some(&parent_path))
        },
    )
    .await
    .expect("parent executes");
    assert_eq!(res.workflow_outputs.get("written"), Some(&json!("note.txt")));
    assert_eq!(res.workflow_outputs.get("hasImage"), Some(&json!(true)));
    assert_eq!(fs::read_to_string(dir.join("note.txt")).unwrap(), "from-parent");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn ai_agent_sandbox_loading_and_write_access_audit() {
    let reg = build_registry();
    let dir = temp_dir("bp-v2-sandbox");
    let settings_file = dir.join("service-settings.json");
    fs::write(
        &settings_file,
        serde_json::to_string_pretty(&json!({
            "providers": {
                "codex": {
                    "authMode": "codex-cli",
                    "sandbox": "workspace-write",
                    "defaultModel": "gpt-5.4"
                },
                "gemini": {
                    "authMode": "antigravity-cli",
                    "sandbox": "read-only"
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let runtime = load_service_settings_runtime(&dir, None);
    assert_eq!(
        runtime.ai_providers.get("codex").map(|p| p.sandbox.as_str()),
        Some("workspace-write")
    );
    assert_eq!(
        runtime.ai_providers.get("gemini").map(|p| p.sandbox.as_str()),
        Some("read-only")
    );

    // Audit check: access="write" & "full-auto" must be flagged as side-effect + cost.
    let src = r#"
import { agent } from "bp"

export default function auditAgents() {
  agent("只读分析", { id: "a_read", backend: "codex", access: "read", prompt: "analyze" })
  agent("写入修改", { id: "a_write", backend: "codex", access: "write", cwd: "./src", prompt: "fix" })
  agent("全自动", { id: "a_auto", backend: "claude", access: "full-auto", prompt: "refactor" })
}
"#;
    let doc = compile_blueprint_script(src, &reg.specs, false).unwrap();
    let audits = analyze(&doc, &doc.nodes, &reg.specs);
    assert!(audits["a_read"].tiers.contains(&"cost".to_string()));
    assert!(!audits["a_read"].tiers.contains(&"side-effect".to_string()));
    assert!(audits["a_write"].tiers.contains(&"side-effect".to_string()));
    assert!(audits["a_write"].tiers.contains(&"cost".to_string()));
    assert!(audits["a_auto"].tiers.contains(&"side-effect".to_string()));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn universal_file_ops_archive_csv_and_exec_argv() {
    let reg = build_registry();
    let dir = temp_dir("bp-v2-primitives");

    let src = r#"
import { fs, archive, table, exec } from "bp"

export default function main() {
  fs.mkdir("建目录", { path: "work/sub" })
  fs.write("写原文件", { path: "work/sub/hello.txt", text: "hi, bp studio!" })
  const ex1 = fs.exists("检查存在", { path: "work/sub/hello.txt" })
  fs.copy("复制文件", { from: "work/sub/hello.txt", to: "work/copy.txt", overwrite: true })
  fs.move("移动文件", { from: "work/copy.txt", to: "work/moved.txt", overwrite: true })

  const zipped = archive.zip("打包目录", { from: "work", to: "bundle.zip" })
  const unzipped = archive.unzip("解压检验", { from: "bundle.zip", to: "restored" })
  const restoredText = fs.read("读回解压内容", { path: "restored/sub/hello.txt" })

  fs.remove("清理原目录", { path: "work", recursive: true })
  const ex2 = fs.exists("检查已删", { path: "work" })

  table.writeCsv("写CSV", {
    path: "data.csv",
    rows: [
      { name: "Alpha, Inc.", note: "line1\nline2", score: 98 },
      { name: "Beta \"B\"", note: "ok", score: 75 },
    ],
  })
  const csv = table.readCsv("读CSV", { path: "data.csv" })

  const gitVer = exec("查询Git版本", { cmd: ["git", "--version"] })

  return {
    existedBefore: ex1.exists,
    existedAfter: ex2.exists,
    zipEntries: zipped.entryCount,
    unzipEntries: unzipped.entryCount,
    restoredText: restoredText.text,
    csvCount: csv.count,
    firstRowName: csv.rows[0].name,
    secondRowName: csv.rows[1].name,
    gitExit: gitVer.exitCode,
  }
}
"#;

    let doc = compile_blueprint_script(src, &reg.specs, false).expect("primitives compile");
    let issues = diagnose_document_with_source(&doc, &reg.specs, Some(&dir), None);
    assert!(issues.is_empty(), "expected 0 issues, got: {:?}", issues);

    // Whitebox audit tracks file targets for csv.write, file.ops, and file.archive.
    let audits = analyze_with_source(&doc, &doc.nodes, &reg.specs, Some(&dir), None);
    let audits_json = serde_json::to_value(&audits).unwrap();
    let has_csv_target = audits_json
        .as_object()
        .unwrap()
        .values()
        .any(|a| {
            a.get("sources")
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.iter().any(|s| {
                        s.pointer("/fileTarget/path")
                            .and_then(Value::as_str)
                            .is_some_and(|p| p.ends_with("data.csv"))
                    })
                })
        });
    assert!(has_csv_target, "csv.write must emit whitebox fileTarget");

    let res = run_blueprint(
        &doc,
        reg.clone(),
        RunOptions {
            workspace: Some(dir.clone()),
            ..Default::default()
        },
    )
    .await
    .expect("primitives execute");

    assert_eq!(res.workflow_outputs.get("existedBefore"), Some(&json!(true)));
    assert_eq!(res.workflow_outputs.get("existedAfter"), Some(&json!(false)));
    assert_eq!(res.workflow_outputs.get("zipEntries"), Some(&json!(2)));
    assert_eq!(res.workflow_outputs.get("unzipEntries"), Some(&json!(2)));
    assert_eq!(
        res.workflow_outputs.get("restoredText"),
        Some(&json!("hi, bp studio!"))
    );
    assert_eq!(res.workflow_outputs.get("csvCount"), Some(&json!(2)));
    assert_eq!(
        res.workflow_outputs.get("firstRowName"),
        Some(&json!("Alpha, Inc."))
    );
    assert_eq!(
        res.workflow_outputs.get("secondRowName"),
        Some(&json!("Beta \"B\""))
    );
    assert_eq!(res.workflow_outputs.get("gitExit"), Some(&json!(0)));

    // Verify root-deletion guard refuses to remove workspace ancestor.
    let danger_src = r#"
import { fs } from "bp"
export default function danger() {
  fs.remove("删上级", { path: "..", recursive: true })
}
"#;
    let danger_doc = compile_blueprint_script(danger_src, &reg.specs, false).unwrap();
    let err = run_blueprint(
        &danger_doc,
        reg.clone(),
        RunOptions {
            workspace: Some(dir.clone()),
            ..Default::default()
        },
    )
    .await
    .expect_err("deleting parent/ancestor dir must be rejected");
    assert!(
        err.message().contains("拒绝") || err.message().contains("保护") || err.message().contains("根"),
        "unexpected error: {}",
        err.message()
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn anti_escape_hatch_diagnostics_and_unknown_audit() {
    let reg = build_registry();
    let dir = temp_dir("bp-v2-diag");

    // Create a large multi-side-effect Python script to test external script inspection.
    let mut big_py = String::from("import os, subprocess, requests\n");
    for i in 0..70 {
        big_py.push_str(&format!("x_{i} = {i}\n"));
    }
    big_py.push_str("requests.get('https://example.com')\nopen('a.txt', 'w').write('x')\n");
    fs::write(dir.join("big_pipeline.py"), &big_py).unwrap();

    let src = r#"
import { exec } from "bp"

export default function escapeHatches() {
  exec("套壳Codex", { id: "e_codex", cmd: ["codex", "exec", "fix bug"] })
  exec("套壳Agy", { id: "e_agy", command: "bash", args: "-lc \"agy chat hello\"" })
  exec("套壳Claude", { id: "e_claude", cmd: ["claude", "-p", "summarize"] })
  exec("复杂Shell", { id: "e_shell", command: "bash", args: "-lc \"ls && mkdir out && echo ok > out/a.txt\"" })
  exec("黑盒Python", { id: "e_py", cmd: ["python3", "big_pipeline.py"] })
  exec("单职责Git", { id: "e_git", cmd: ["git", "--version"] })
}
"#;

    let doc = compile_blueprint_script(src, &reg.specs, false).unwrap();
    let bp_file = dir.join("test.bp");
    let issues = diagnose_document_with_source(&doc, &reg.specs, Some(&dir), Some(&bp_file));

    let has_code = |nid: &str, code: &str| {
        issues
            .iter()
            .any(|i| i.node_id.as_deref() == Some(nid) && i.code.as_deref() == Some(code))
    };

    assert!(has_code("e_codex", "exec-wraps-agent-cli"), "{:?}", issues);
    assert!(has_code("e_agy", "exec-wraps-agent-cli"), "{:?}", issues);
    assert!(has_code("e_claude", "exec-wraps-agent-cli"), "{:?}", issues);
    assert!(has_code("e_shell", "exec-blackbox-shell"), "{:?}", issues);
    assert!(has_code("e_py", "exec-blackbox-script"), "{:?}", issues);
    assert!(
        !issues.iter().any(|i| i.node_id.as_deref() == Some("e_git")),
        "clean deterministic git --version must have 0 issues: {:?}",
        issues
    );

    let audits = analyze_with_source(&doc, &doc.nodes, &reg.specs, Some(&dir), Some(&bp_file));
    assert!(audits["e_shell"].tiers.contains(&"unknown".to_string()));
    assert!(audits["e_py"].tiers.contains(&"unknown".to_string()));
    assert!(!audits["e_git"].tiers.contains(&"unknown".to_string()));
    assert!(audits["e_git"].tiers.contains(&"side-effect".to_string()));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn direct_subgraph_entry_execution_and_bp_dts_generation() {
    let reg = build_registry();
    let src = r#"
import { log } from "bp"

function scoreItem(x: number, boost = 10) {
  const total = x + boost
  log("记录得分", { id: "log_score", value: total })
  return { total }
}

export default function main() {
  const r = scoreItem(1, 2)
  return { out: r.total }
}
"#;

    let doc = compile_blueprint_script(src, &reg.specs, false).unwrap();

    // Execute `scoreItem` directly via `entry_subgraph`, relying on default `boost = 10`.
    let mut inputs = Map::new();
    inputs.insert("x".to_string(), json!(5));
    let res = run_blueprint(
        &doc,
        reg.clone(),
        RunOptions {
            entry_subgraph: Some("scoreItem".to_string()),
            workflow_inputs: inputs,
            ..Default::default()
        },
    )
    .await
    .expect("direct subgraph execution must succeed");

    assert_eq!(
        res.workflow_outputs.get("total").and_then(Value::as_f64),
        Some(15.0)
    );

    // Clean TS v2 doc without graph-level variables decompiles to `export default function` and round-trips.
    let ts_out = decompile_blueprint_to_ts(&doc, &reg.specs, false);
    assert!(ts_out.contains("export default function"), "got:\n{}", ts_out);
    let doc_rt = compile_blueprint_script(&ts_out, &reg.specs, false)
        .expect("decompiled TS function form must compile back cleanly");
    assert_eq!(doc_rt.subgraphs.len(), 1);

    // Verify bp.d.ts generation including external plugin module declarations.
    let mut catalog = builtin_catalog_value();
    if let Some(reg_obj) = catalog.get_mut("registry").and_then(Value::as_object_mut) {
        reg_obj.insert(
            "demo.render".to_string(),
            json!({
                "id": "demo.render",
                "label": "示例渲染",
                "pluginId": "demo-ext",
                "pluginSource": "external",
                "audit": { "tier": "cost" },
                "inputs": [
                    { "id": "exec", "type": "Exec" },
                    { "id": "scene", "type": "File" }
                ],
                "outputs": [
                    { "id": "done", "type": "Exec" },
                    { "id": "image", "type": "Image" }
                ]
            }),
        );
    }
    let dts = generate_bp_dts(&catalog);
    assert!(dts.len() < 12_000, "bp.d.ts should remain compact, got {} bytes", dts.len());
    assert!(dts.contains("declare module \"bp\""));
    assert!(dts.contains("export function agent<T = string>"));
    assert!(dts.contains("export namespace archive"));
    assert!(dts.contains("export namespace table"));
    assert!(dts.contains("declare module \"bp/plugins/demo-ext\""));
    assert!(dts.contains("export function render("));
}
