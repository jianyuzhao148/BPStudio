//! Keep diagnostics, file previews and the actual side effects in agreement.
use bp_core::{
    audit::analyze_at,
    catalog::create_hydrated_builtin_registry,
    diagnostics::{diagnose_document_at, diagnose_document_with_source},
    engine::{run_blueprint, CoreRegistry, NodeRunOptions, RunOptions},
    script::compile_blueprint_script,
    types::BlueprintDoc,
};
use serde_json::json;
use std::{fs, path::PathBuf, sync::Arc};
use uuid::Uuid;

struct Case {
    dir: PathBuf,
    reg: Arc<CoreRegistry>,
}

impl Case {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("bp-chain-{}", Uuid::new_v4()));
        fs::create_dir_all(dir.join("child")).unwrap();
        Self {
            dir: dir.canonicalize().unwrap(),
            reg: Arc::new(create_hydrated_builtin_registry()),
        }
    }

    fn doc(&self, source: &str) -> BlueprintDoc {
        fs::write(self.dir.join("root.bp"), source).unwrap();
        compile_blueprint_script(source, &self.reg.specs, false).unwrap()
    }

    fn options(&self) -> RunOptions {
        RunOptions {
            workspace: Some(self.dir.clone()),
            ..RunOptions::for_file(Some(&self.dir.join("root.bp")))
        }
    }

    async fn blocked(&self, doc: &BlueprintDoc, reason: &str) {
        let err = run_blueprint(doc, self.reg.clone(), self.options())
            .await
            .unwrap_err()
            .message();
        assert!(
            !self.dir.join("marker.txt").exists(),
            "parent already wrote a file: {err}"
        );
        assert!(err.contains(reason), "{err}");
        let issues = diagnose_document_with_source(
            doc,
            &self.reg.specs,
            Some(&self.dir),
            Some(&self.dir.join("root.bp")),
        );
        assert!(
            issues
                .iter()
                .any(|i| i.severity == "error" && i.message.contains(reason)),
            "{issues:?}"
        );
    }
}

impl Drop for Case {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn workflow(body: &str) -> String {
    format!(
        r#"export default workflow("Example", (bp) => {{
        {body}
    }})"#
    )
}

fn call(file: &str) -> String {
    format!(r#"bp.callBlueprint("Call", {{path:"{file}"}})"#)
}

const WRITE: &str = r#"bp.writeText("First", {filename:"marker.txt", text:"probe"})"#;

#[tokio::test]
async fn no_side_effect_before_direct_or_indirect_cycle() {
    for target in ["root.bp", "child/other.bp"] {
        let c = Case::new();
        let doc = c.doc(&workflow(&format!("{WRITE}\n{}", call(target))));
        fs::write(c.dir.join("child/other.bp"), workflow(&call("../root.bp"))).unwrap();
        c.blocked(&doc, "循环调用").await;
    }
}

#[tokio::test]
async fn nested_static_failures_are_reported_at_the_parent_call_before_writing() {
    for content in [
        None,
        Some("bad syntax".to_string()),
        Some(workflow(r#"bp.node("test.unavailable", "Missing", {})"#)),
    ] {
        let c = Case::new();
        let doc = c.doc(&workflow(&format!("{WRITE}\n{}", call("child/one.bp"))));
        fs::write(c.dir.join("child/one.bp"), workflow(&call("two.bp"))).unwrap();
        if let Some(text) = content {
            fs::write(c.dir.join("child/two.bp"), text).unwrap();
        }
        c.blocked(&doc, "two.bp").await;
        let issues = diagnose_document_at(&doc, &c.reg.specs, Some(&c.dir));
        assert!(issues
            .iter()
            .any(|i| i.node_id.as_deref() == Some("flow.call-blueprint")
                && i.message.contains("one.bp")
                && i.message.contains("two.bp")));
    }
}

#[tokio::test]
async fn five_local_subgraphs_do_not_use_up_external_depth() {
    let c = Case::new();
    let mut body = call("child/file.bp");
    let mut defs = String::new();
    for i in 0..5 {
        defs += &format!(
            r#"const s{i} = subgraph("S{i}", {{id:"s{i}",inputs:{{}},outputs:{{}}}}, (bp, input) => {{
            {body}
            return {{}}
        }})
        "#
        );
        body = format!(r#"bp.call("S{i}", s{i}, {{}})"#);
    }
    let doc = c.doc(&(defs + &workflow(&body)));
    fs::write(c.dir.join("child/file.bp"), workflow(WRITE)).unwrap();
    run_blueprint(&doc, c.reg.clone(), c.options())
        .await
        .unwrap();
    assert!(c.dir.join("child/marker.txt").is_file());
}

#[tokio::test]
async fn depth_is_per_branch_and_repeated_siblings_are_allowed() {
    let c = Case::new();
    for i in 1..=5 {
        let body = if i == 5 {
            WRITE.to_owned()
        } else {
            call(&format!("{}.bp", i + 1))
        };
        fs::write(c.dir.join(format!("child/{i}.bp")), workflow(&body)).unwrap();
    }
    let first = call("child/1.bp");
    let doc = c.doc(&workflow(&format!("{first}\n{first}")));
    run_blueprint(&doc, c.reg.clone(), c.options())
        .await
        .unwrap();
    assert!(c.dir.join("child/marker.txt").is_file());
    fs::write(c.dir.join("child/5.bp"), workflow(&call("6.bp"))).unwrap();
    fs::write(c.dir.join("child/6.bp"), workflow(WRITE)).unwrap();
    let doc = c.doc(&workflow(&format!(
        "{WRITE}\n{first}\n{}",
        call("child/6.bp")
    )));
    c.blocked(&doc, "深度").await;
}

#[tokio::test]
async fn empty_write_targets_never_replace_the_default_file() {
    for (name, action) in [
        (
            "compare-report.md",
            r#"bp.writeText("Write", {text:"probe", filename:""})"#,
        ),
        (
            "output.json",
            r#"bp.writeJson("Write", {document:{key:"probe"}, path:""})"#,
        ),
        ("output.json", r#"bp.writeJson("Write", {path:"   "})"#),
        ("output.json", r#"bp.writeJson("Write", {path:null})"#),
    ] {
        let c = Case::new();
        fs::write(c.dir.join(name), "original").unwrap();
        let doc = c.doc(&workflow(&format!("{WRITE}\n{action}")));
        let audit = analyze_at(&doc, &doc.nodes, &c.reg.specs, Some(&c.dir));
        let target = &json!(audit[&doc.nodes.last().unwrap().id].sources)[0]["fileTarget"];
        assert!(target["path"].is_null());
        assert!(target["description"].as_str().unwrap().contains("不能为空"));
        let result = run_blueprint(&doc, c.reg.clone(), c.options()).await;
        assert_eq!(fs::read_to_string(c.dir.join(name)).unwrap(), "original");
        assert!(result.is_err() && !c.dir.join("marker.txt").exists());
        let issues = diagnose_document_at(&doc, &c.reg.specs, Some(&c.dir));
        assert!(issues
            .iter()
            .any(|i| i.code.as_deref() == Some("file-target-invalid")));
    }
}

#[tokio::test]
async fn omitted_targets_use_catalog_defaults_but_empty_wires_do_not() {
    let c = Case::new();
    let doc = c.doc(&workflow(
        r#"bp.writeText("Write", {text:"default"})
        bp.writeJson("JSON", {document:{ok:true}})"#,
    ));
    let audit = analyze_at(&doc, &doc.nodes, &c.reg.specs, Some(&c.dir));
    run_blueprint(&doc, c.reg.clone(), c.options())
        .await
        .unwrap();
    for (id, name) in [
        ("file.write", "compare-report.md"),
        ("file.write-json", "output.json"),
    ] {
        assert_eq!(
            json!(audit[id].sources)[0]["fileTarget"]["path"],
            json!(c.dir.join(name))
        );
        assert!(c.dir.join(name).is_file());
    }
    let doc = c.doc(&workflow(
        r#"const empty = bp.text("Filename", {text:""})
        bp.writeText("Write", {filename:empty.text, text:"wrong"})"#,
    ));
    assert!(run_blueprint(&doc, c.reg.clone(), c.options())
        .await
        .is_err());
    assert_eq!(
        fs::read_to_string(c.dir.join("compare-report.md")).unwrap(),
        "default"
    );
}

#[tokio::test]
async fn dynamic_call_cannot_reenter_the_root_and_repeat_writes() {
    let c = Case::new();
    let counter = c.dir.join("counter.txt");
    fs::write(&counter, "base").unwrap();
    let doc = c.doc(&workflow(
        r#"const prev = bp.readText("Read", {path:"counter.txt"})
        bp.writeText("Write", {filename:"counter.txt", text:`${prev.text}X`})
        const dest = bp.text("Dest", {text:"./root.bp"})
        bp.callBlueprint("Call", {path:dest.text})"#,
    ));
    let error = run_blueprint(&doc, c.reg.clone(), c.options())
        .await
        .unwrap_err();
    assert!(error.message().contains("循环调用"), "{error:?}");
    // The target becomes available only after the initial write.
    assert_eq!(fs::read_to_string(counter).unwrap(), "baseX");
}

#[tokio::test]
async fn preflight_respects_single_node_pin_and_unconnected_drafts() {
    let c = Case::new();
    let mut doc = c.doc(&workflow(&format!("{WRITE}\n{}", call("missing.bp"))));
    c.blocked(&doc, "missing.bp").await;
    let mut single = c.options();
    single.node_run = Some(NodeRunOptions {
        node_id: "file.write".into(),
        ..Default::default()
    });
    run_blueprint(&doc, c.reg.clone(), single).await.unwrap();
    let mut pinned = c.options();
    pinned.pinned_outputs.insert(
        "flow.call-blueprint".into(),
        json!({"typeId":"flow.call-blueprint","outputs":{},"next":"done"}),
    );
    run_blueprint(&doc, c.reg.clone(), pinned).await.unwrap();
    doc.edges.retain(|e| e.to.node_id != "flow.call-blueprint");
    run_blueprint(&doc, c.reg.clone(), c.options())
        .await
        .unwrap();
}

#[tokio::test]
async fn replay_checks_the_recorded_target_instead_of_the_current_path() {
    let c = Case::new();
    let doc = c.doc(&workflow(&call("missing.bp")));
    fs::write(c.dir.join("child/saved.bp"), workflow(WRITE)).unwrap();
    let replay = |path: &str| {
        let mut opts = c.options();
        opts.node_run = Some(NodeRunOptions {
            node_id: "flow.call-blueprint".into(),
            snapshot: Some(json!({"inputs":{"path":[path]}})),
            ..Default::default()
        });
        opts
    };
    run_blueprint(&doc, c.reg.clone(), replay("child/saved.bp"))
        .await
        .unwrap();
    assert!(c.dir.join("child/marker.txt").is_file());
    let err = run_blueprint(&doc, c.reg.clone(), replay("root.bp"))
        .await
        .unwrap_err();
    assert!(err.message().contains("循环调用"), "{err:?}");
}

#[test]
fn open_root_identity_wins_over_older_disk_contents() {
    let c = Case::new();
    let doc = c.doc(&workflow(&call("./root.bp")));
    let file = c.dir.join("root.bp");
    fs::write(&file, workflow(WRITE)).unwrap();
    let issues = diagnose_document_with_source(&doc, &c.reg.specs, Some(&c.dir), Some(&file));
    assert!(issues.iter().any(|i| i.message.contains("循环调用")));
    let audit = bp_core::audit::analyze_with_source(
        &doc,
        &doc.nodes,
        &c.reg.specs,
        Some(&c.dir),
        Some(&file),
    );
    assert_eq!(audit["flow.call-blueprint"].tiers, ["unknown"]);
}

#[tokio::test]
async fn uncreated_components_before_parent_steps_do_not_hide_outside_writes() {
    let c = Case::new();
    let parent = c.doc(&workflow(&call("child/save.bp")));
    let output = c.dir.join("existing.txt");
    fs::write(&output, "before").unwrap();
    fs::write(
        c.dir.join("child/save.bp"),
        workflow(r#"bp.writeText("Save", {filename:"new/../../existing.txt",text:"after"})"#),
    )
    .unwrap();
    let audit = analyze_at(&parent, &parent.nodes, &c.reg.specs, Some(&c.dir));
    let target = &json!(audit["flow.call-blueprint"].sources)[0]["fileTarget"];
    assert_eq!(target["outsideBlueprintDir"], true);
    assert_eq!(target["path"], json!(output));
    assert_eq!(fs::read_to_string(&output).unwrap(), "before");
    run_blueprint(&parent, c.reg.clone(), c.options())
        .await
        .unwrap();
    assert_eq!(fs::read_to_string(&output).unwrap(), "after");
    assert!(!c.dir.join("child/new").exists());
}

#[cfg(unix)]
#[test]
fn parent_steps_resolve_existing_symlinks_in_filesystem_order() {
    let c = Case::new();
    fs::create_dir_all(c.dir.join("real/deep")).unwrap();
    std::os::unix::fs::symlink(c.dir.join("real/deep"), c.dir.join("child/link")).unwrap();
    let resolve = |path| {
        bp_core::security::resolve_workspace_io_path(path, Some(&c.dir.join("child")), &[], true)
            .unwrap()
    };
    assert_eq!(
        resolve("new/../link/out.txt"),
        c.dir.join("real/deep/out.txt")
    );
    assert_eq!(
        resolve("link/new/../../out.txt"),
        c.dir.join("real/out.txt")
    );
    assert_eq!(resolve("new/../out.txt"), c.dir.join("child/out.txt"));
}

#[tokio::test]
async fn invalid_child_gate_policy_never_inherits_parent_approval() {
    for policy in [json!("rejcet"), json!(" "), json!(null), json!(true)] {
        let c = Case::new();
        fs::write(
            c.dir.join("child/next.bp"),
            workflow(&format!("bp.pause(\"Review\",{{note:\"Check\"}})\n{WRITE}")),
        )
        .unwrap();
        let mut doc = c.doc(&workflow(&format!("{WRITE}\n{}", call("child/next.bp"))));
        doc.nodes
            .iter_mut()
            .find(|n| n.type_id == "flow.call-blueprint")
            .unwrap()
            .config
            .insert("pausePolicy".into(), policy);
        let mut options = c.options();
        options.pause_handler = Some(Arc::new(|req| {
            Box::pin(async move {
                Ok(bp_core::engine::ResumeDecision {
                    pause_id: req.pause_id,
                    action: "resume".into(),
                    ..Default::default()
                })
            })
        }));
        let result = run_blueprint(&doc, c.reg.clone(), options).await;
        assert!(!c.dir.join("child/marker.txt").exists());
        assert!(result.unwrap_err().message().contains("pausePolicy"));
        assert!(!c.dir.join("marker.txt").exists());
        assert!(diagnose_document_at(&doc, &c.reg.specs, Some(&c.dir))
            .iter()
            .any(|i| i.code.as_deref() == Some("invalid-pause-policy")));
    }
}

#[tokio::test]
async fn listed_review_checks_the_whole_list_before_the_first_write() {
    for bad in [
        None,
        Some("bad syntax".into()),
        Some(workflow(r#"bp.node("test.unavailable","Bad",{})"#)),
    ] {
        let c = Case::new();
        fs::write(c.dir.join("child/good.bp"), workflow(WRITE)).unwrap();
        if let Some(src) = bad {
            fs::write(c.dir.join("child/bad.bp"), src).unwrap();
        }
        let agent = r#"bp.agent("Dispatch", {prompt:"test",blueprintTools:"listed-review",blueprintPaths:["good.bp","bad.bp"]})"#;
        fs::write(c.dir.join("child/dispatch.bp"), workflow(agent)).unwrap();
        let doc = c.doc(&workflow(&format!(
            "{WRITE}\n{}",
            call("child/dispatch.bp")
        )));
        c.blocked(&doc, "bad.bp").await;
        assert!(!c.dir.join("child/marker.txt").exists());
    }
}

#[tokio::test]
async fn internal_depth_limit_applies_to_each_chain_before_writing() {
    let c = Case::new();
    let mut defs = String::new();
    let mut body = r#"bp.log("End", {value:"done"})"#.to_owned();
    for i in 0..17 {
        defs += &format!(
            r#"const s{i} = subgraph("S{i}", {{id:"s{i}",inputs:{{}},outputs:{{}}}}, (bp, input) => {{
                {body}
                return {{}}
            }})
            "#
        );
        body = format!(r#"bp.call("S{i}", s{i}, {{}})"#);
    }
    let ok = c.doc(&(defs.clone() + &workflow(r#"bp.call("Start",s15,{})"#)));
    run_blueprint(&ok, c.reg.clone(), c.options())
        .await
        .unwrap();
    for body in [
        "bp.call(\"Long\",s16,{})\nbp.call(\"Short\",s0,{})",
        "bp.call(\"Short\",s0,{})\nbp.call(\"Long\",s16,{})",
    ] {
        let doc = c.doc(&(defs.clone() + &workflow(&format!("{WRITE}\n{body}"))));
        c.blocked(&doc, "上限").await;
        let audit = analyze_at(&doc, &doc.nodes, &c.reg.specs, Some(&c.dir));
        assert!(audit.values().any(|a| a.tier == "unknown"));
    }
}

#[tokio::test]
async fn invalid_static_child_inputs_are_rejected_before_parent_writes() {
    let c = Case::new();
    fs::write(c.dir.join("child/next.bp"), workflow(WRITE)).unwrap();
    let action = r#"bp.callBlueprint("Call",{path:"child/next.bp",inputs:"[]"})"#;
    let doc = c.doc(&workflow(&format!("{WRITE}\n{action}")));
    c.blocked(&doc, "JSON 对象").await;
}

#[tokio::test]
async fn static_file_operation_errors_are_caught_before_any_mutation() {
    for (action, reason) in [
        (
            r#"bp.writeText("Save", {filename:"child",text:"bad"})"#,
            "目录",
        ),
        (r#"bp.writeJson("Save", {path:"child"})"#, "目录"),
        (
            r#"bp.syncDir("Sync", {source:"child",target:"new/../child"})"#,
            "源目录",
        ),
        (r#"bp.syncDir("Sync", {source:"child",target:"."})"#, "清空"),
        (
            r#"bp.syncDir("Sync", {source:"child",target:"dest",mode:"typo"})"#,
            "同步模式",
        ),
        (
            r#"bp.renameExt("Rename", {dir:"child",fromExt:"txt",toExt:".TXT"})"#,
            "扩展名",
        ),
        (
            r#"bp.renameExt("Rename", {dir:"child",fromExt:"txt",toExt:"bad/name"})"#,
            "扩展名",
        ),
    ] {
        let c = Case::new();
        fs::write(c.dir.join("child/data.txt"), "untouched").unwrap();
        let doc = c.doc(&workflow(&format!("{WRITE}\n{action}")));
        c.blocked(&doc, reason).await;
        assert_eq!(
            fs::read_to_string(c.dir.join("child/data.txt")).unwrap(),
            "untouched"
        );
    }
}

#[tokio::test]
async fn file_preflight_preserves_wires_and_directories_created_upstream() {
    let c = Case::new();
    let doc = c.doc(&workflow(
        r#"bp.writeText("Create", {filename:"src/a.txt", text:"content"})
        const dest = bp.text("Destination", {text:"new/../dst"})
        bp.syncDir("Copy", {source:"src", target:dest.text})
        bp.renameExt("Rename", {dir:"new/../dst", fromExt:"txt", toExt:"md"})"#,
    ));
    let issues = diagnose_document_at(&doc, &c.reg.specs, Some(&c.dir));
    assert!(!issues.iter().any(|i| i.severity == "error"), "{issues:?}");
    run_blueprint(&doc, c.reg.clone(), c.options())
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(c.dir.join("dst/a.md")).unwrap(),
        "content"
    );
    assert!(!c.dir.join("new").exists());
}

#[tokio::test]
async fn listed_review_skips_demo_and_effective_pins() {
    let c = Case::new();
    let doc = c.doc(&workflow(
        r#"bp.agent("Dispatch", {prompt:"test", blueprintTools:"listed-review", blueprintPaths:["missing.bp"]})"#,
    ));
    let mut demo = c.options();
    demo.demo = true;
    run_blueprint(&doc, c.reg.clone(), demo).await.unwrap();
    let mut pinned = c.options();
    pinned.pinned_outputs.insert(
        "ai.agent".into(),
        json!({"typeId":"ai.agent", "outputs":{}}),
    );
    run_blueprint(&doc, c.reg.clone(), pinned).await.unwrap();
}

#[tokio::test]
async fn unbound_subgraph_call_is_blocked_in_preflight_before_writes() {
    let c = Case::new();
    let doc: BlueprintDoc = serde_json::from_value(json!({
        "formatVersion": 1,
        "name": "UnboundSubgraph",
        "nodes": [
            { "id": "start", "typeId": "flow.start" },
            { "id": "write", "typeId": "file.write", "config": { "filename": "ran.txt", "text": "x" } },
            { "id": "call", "typeId": "flow.subgraph", "config": {} }
        ],
        "edges": [
            { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "write", "pinId": "in" } },
            { "from": { "nodeId": "write", "pinId": "done" }, "to": { "nodeId": "call", "pinId": "in" } }
        ]
    }))
    .unwrap();
    c.blocked(&doc, "未绑定有效子蓝图").await;
}

#[tokio::test]
async fn pure_node_cycle_returns_error_instead_of_recursing_forever() {
    let c = Case::new();
    let doc: BlueprintDoc = serde_json::from_value(json!({
        "formatVersion": 1,
        "name": "PureCycle",
        "nodes": [
            { "id": "start", "typeId": "flow.start" },
            { "id": "p1", "typeId": "text.template", "config": { "template": "{{a}}" } },
            { "id": "p2", "typeId": "text.template", "config": { "template": "{{b}}" } },
            { "id": "log", "typeId": "debug.log" }
        ],
        "edges": [
            { "from": { "nodeId": "start", "pinId": "done" }, "to": { "nodeId": "log", "pinId": "in" } },
            { "from": { "nodeId": "p1", "pinId": "text" }, "to": { "nodeId": "p2", "pinId": "b" } },
            { "from": { "nodeId": "p2", "pinId": "text" }, "to": { "nodeId": "p1", "pinId": "a" } },
            { "from": { "nodeId": "p1", "pinId": "text" }, "to": { "nodeId": "log", "pinId": "value" } }
        ]
    }))
    .unwrap();
    let err = run_blueprint(&doc, c.reg.clone(), c.options())
        .await
        .expect_err("pure cycle must return an error");
    assert!(err.message().contains("纯节点循环依赖"), "{}", err.message());
}

#[tokio::test]
async fn malformed_lookup_path_and_empty_arrow_body_do_not_panic() {
    let c = Case::new();
    let doc = c.doc(&workflow(
        r#"const j = bp.jsonParse("Data", { text: "{\"a\":1}" })
        const g1 = bp.jsonGet("BadDouble", { source: j.document, path: "[\"]" })
        const g2 = bp.jsonGet("BadSingle", { source: j.document, path: "[']" })
        bp.log("Out", { value: g1.value })
        bp.log("Out2", { value: g2.value })"#,
    ));
    run_blueprint(&doc, c.reg.clone(), c.options())
        .await
        .expect("single-quote bracket paths should not panic");

    let parse_err = compile_blueprint_script(
        r#"export default workflow("EmptyArrow", (bp) => { bp.transform("T", {}, x => ) })"#,
        &c.reg.specs,
        false,
    )
    .expect_err("empty arrow body must fail cleanly without panicking");
    assert!(parse_err.contains("箭头函数"), "{parse_err}");
}

#[tokio::test]
async fn rename_ext_handles_unicode_case_folding_and_skips_symlinks() {
    let c = Case::new();
    let sub = c.dir.join("child/unicode");
    fs::create_dir_all(&sub).unwrap();
    fs::write(sub.join("中.İ"), "turkish").unwrap();
    fs::write(sub.join("a.ẞ"), "eszett").unwrap();
    fs::write(sub.join("ok.TXT"), "ascii").unwrap();

    #[cfg(unix)]
    {
        let outside = c.dir.join("outside_victim");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "safe").unwrap();
        std::os::unix::fs::symlink(&outside, sub.join("link_out")).unwrap();
    }

    let doc = c.doc(&workflow(
        r#"bp.renameExt("RenameAscii", { dir: "child/unicode", fromExt: "txt", toExt: "md", recursive: true })
        bp.renameExt("RenameTurkish", { dir: "child/unicode", fromExt: "i̇", toExt: "out", recursive: false })
        bp.renameExt("RenameGerman", { dir: "child/unicode", fromExt: "ß", toExt: "de", recursive: false })"#,
    ));
    run_blueprint(&doc, c.reg.clone(), c.options())
        .await
        .expect("unicode rename_ext must not panic");

    assert!(sub.join("ok.md").is_file());
    assert!(sub.join("中.out").is_file());
    assert!(sub.join("a.de").is_file());
    #[cfg(unix)]
    {
        assert!(c.dir.join("outside_victim/keep.txt").is_file());
        assert!(!c.dir.join("outside_victim/keep.md").exists());
    }
}
