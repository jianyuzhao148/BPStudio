use super::*;

pub(crate) fn resolve(dir: Option<&Path>, paths: &Value) -> Result<Vec<PathBuf>, String> {
    let entries = paths
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or("blueprintPaths 需要非空的蓝图路径数组")?;
    let mut seen = HashSet::new();
    let mut targets = Vec::new();
    let mut errors = Vec::new();
    for (index, entry) in entries.iter().enumerate() {
        let raw = entry.as_str().unwrap_or_default().trim();
        let fail = |msg: &str| format!("blueprintPaths 第 {} 项「{}」：{}", index + 1, raw, msg);
        if !crate::is_blueprint_path(raw) {
            errors.push(fail("需要 .bp 文件路径"));
            continue;
        }
        let path = Path::new(raw);
        let full = if path.is_absolute() {
            path.to_owned()
        } else if let Some(dir) = dir {
            dir.join(path)
        } else {
            errors.push(fail("相对路径需要蓝图所在目录"));
            continue;
        };
        match full.canonicalize() {
            Ok(p) if p.is_file() && crate::is_blueprint_path(&p) => {
                if seen.insert(p.clone()) {
                    targets.push(p);
                }
            }
            Ok(_) => errors.push(fail("目标不是 .bp 文件")),
            Err(e) => errors.push(fail(&format!(
                "路径不可用，请检查文件是否已移动或改名。{e}"
            ))),
        }
    }
    if errors.is_empty() {
        Ok(targets)
    } else {
        Err(errors.join("\n"))
    }
}

pub(super) fn load(
    dir: Option<&Path>,
    paths: &Value,
    specs: &HashMap<String, crate::types::NodeSpec>,
) -> Result<Vec<(PathBuf, BlueprintDoc)>, ExecError> {
    let mut targets = Vec::new();
    for path in resolve(dir, paths).map_err(ExecError::Runtime)? {
        let err =
            |msg: String| ExecError::Runtime(format!("无法加载指定蓝图 {}：{msg}", path.display()));
        let source = std::fs::read_to_string(&path).map_err(|e| err(e.to_string()))?;
        let doc = compile_blueprint_script(source.trim_start_matches('\u{feff}'), specs, false)
            .map_err(err)?;
        if !doc.nodes.iter().any(|n| n.type_id == "flow.start") {
            return Err(err("缺少可调用的开始节点".into()));
        }
        targets.push((path, doc));
    }
    Ok(targets)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostics::diagnose_document_at;

    #[test]
    fn configured_paths_detect_renames_without_recent_files() {
        let registry = crate::builtins::create_builtin_registry();
        let dir = std::env::temp_dir().join(format!("bp-listed-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("child.bp");
        std::fs::write(&file, r#"export default workflow("Child", {}, (bp) => {})"#).unwrap();
        let legacy = dir.join("legacy.bp.js");
        std::fs::write(&legacy, r#"export default workflow("Legacy", {}, (bp) => {})"#).unwrap();
        let router = compile_blueprint_script(
            r#"export default workflow("Router", {}, (bp) => {
                bp.agent("Dispatch", {id:"dispatch", prompt:"test", blueprintTools:"listed-review", blueprintPaths:["child.bp"]})
            })"#,
            &registry.specs,
            false,
        ).unwrap();
        let check = || diagnose_document_at(&router, &registry.specs, Some(&dir));
        assert!(!check()
            .iter()
            .any(|i| i.code.as_deref() == Some("blueprint-path-invalid")));
        assert_eq!(
            load(None, &json!([file]), &registry.specs).unwrap().len(),
            1
        );
        assert!(resolve(Some(&dir), &json!([])).is_err());
        assert!(resolve(Some(&dir), &json!("child.bp")).is_err());
        assert!(resolve(Some(&dir), &json!(["legacy.bp.js"])).is_err());
        std::fs::rename(&file, dir.join("renamed.bp")).unwrap();
        assert!(check()
            .iter()
            .any(|i| i.code.as_deref() == Some("blueprint-path-invalid")
                && i.node_id.as_deref() == Some("dispatch")
                && i.message.contains("child.bp")));
        assert!(resolve(Some(&dir), &json!(["renamed.bp", "child.bp"])).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}

// The bound argument stays outside the model and the editable review payload.
pub(super) async fn bind_image(
    ctx: &NodeContext<'_>,
    doc: &BlueprintDoc,
    inputs: &mut Map<String, Value>,
) -> Result<Option<String>, ExecError> {
    let mut pins = doc.inputs.iter().filter(|p| p.port_type == "Image");
    let Some(pin) = pins.next() else {
        return Ok(None);
    };
    if pins.next().is_some() {
        return Err(ExecError::Runtime(
            "指定蓝图模式只支持单个 Image 输入".into(),
        ));
    }
    let value = ctx
        .read_input("blueprintImage")
        .await?
        .unwrap_or(Value::Null);
    let raw = value
        .get("path")
        .and_then(Value::as_str)
        .filter(|p| !p.trim().is_empty())
        .ok_or_else(|| ExecError::Runtime("缺少本次请求的图片，请附图后重试".into()))?;
    let path = ctx.resolve_workspace_path(raw, false)?;
    if !path.is_file() {
        return Err(ExecError::Runtime("输入图片不可用，请重新附图".into()));
    }
    inputs.insert(pin.id.clone(), json!({"kind":"image","path":path}));
    Ok(Some(pin.id.clone()))
}

pub(super) fn take_image(
    doc: &BlueprintDoc,
    outputs: &mut Map<String, Value>,
    dir: Option<&Path>,
) -> Result<Option<Value>, ExecError> {
    let mut first = None;
    for pin in doc.outputs.iter().filter(|p| p.port_type == "Image") {
        let image = outputs
            .insert(pin.id.clone(), json!({"kind":"image"}))
            .unwrap_or_default();
        let raw = image
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| ExecError::Runtime("目标蓝图未返回有效图片".into()))?;
        let path = crate::security::resolve_workspace_io_path(raw, dir, &[], false)
            .map_err(ExecError::Runtime)?;
        if !path.is_file() {
            return Err(ExecError::Runtime("目标蓝图返回的图片不存在".into()));
        }
        if first.is_none() {
            first = Some(json!({"kind":"image","path":path}));
        }
    }
    Ok(first)
}

#[cfg(test)]
mod attachment_tests {
    use super::*;
    use crate::engine::{NodeExecutor, NodeOutcome};

    struct Dispatch;
    #[async_trait::async_trait]
    impl NodeExecutor for Dispatch {
        async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
            let mode = "listed-review";
            prepare_targets(ctx, mode).await?;
            let path = &ctx.blueprint_targets[0].0.clone();
            let spoof = json!({"path":path,"inputs":{"source":"other.png"}});
            assert!(execute_run_blueprint_tool(ctx, mode, &spoof).await.is_err());
            let result = execute_run_blueprint_tool(ctx, mode, &json!({"path":path})).await;
            if ctx.workflow_inputs().contains_key("photo") {
                assert_eq!(result?["outputs"]["cutout"], json!({"kind":"image"}));
                assert!(ctx.result_image.as_ref().unwrap()["path"]
                    .as_str()
                    .unwrap()
                    .ends_with("attached.png"));
            } else {
                assert!(result.is_err());
                assert!(ctx.result_image.is_none());
            }
            Ok(NodeOutcome::done(Map::from_iter([(
                "response".into(),
                json!("ok"),
            )])))
        }
    }

    #[tokio::test]
    async fn attachment_cannot_be_replaced_and_paths_stay_out_of_review() {
        let dir = std::env::temp_dir().join(format!("bp-image-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("attached.png"), b"fixture").unwrap();
        std::fs::write(dir.join("image.bp"),r#"export default workflow("Pass", {inputs:{source:"Image"},outputs:{cutout:"Image"}},(bp,input)=>{
          return {cutout:input.source}
        })"#).unwrap();
        let mut registry = crate::builtins::create_builtin_registry();
        registry
            .executors
            .insert("ai.agent".into(), Arc::new(Dispatch));
        let router=compile_blueprint_script(r#"export default workflow("Route",{inputs:{photo:"Image"},outputs:{answer:"Text"}},(bp,input)=>{
          const agent=bp.agent("Dispatch",{prompt:"test",blueprintTools:"listed-review",blueprintPaths:["image.bp"],blueprintImage:input.photo})
          return {answer:agent.response}
        })"#,&registry.specs,false).unwrap();
        let registry = Arc::new(registry);
        for attached in [true, false] {
            let mut opts = RunOptions {
                workspace: Some(dir.clone()),
                ..Default::default()
            };
            if attached {
                opts.workflow_inputs.insert(
                    "photo".into(),
                    json!({"kind":"image","path":"attached.png"}),
                );
            }
            opts.pause_handler = Some(Arc::new(move |req| {
                assert!(attached && !req.editable && req.allow_trigger_reply);
                assert_eq!(req.data, json!({}));
                assert!(req.note.contains("本次请求的图片"));
                Box::pin(async move {
                    Ok(ResumeDecision {
                        pause_id: req.pause_id,
                        action: "resume".into(),
                        ..Default::default()
                    })
                })
            }));
            let result = run_blueprint(&router, registry.clone(), opts)
                .await
                .unwrap();
            assert_eq!(result.workflow_outputs["answer"], "ok");
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
