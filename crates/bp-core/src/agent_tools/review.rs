//! One-run overrides. Keep the listed document and the source file immutable.
use super::*;

struct Parameter {
    pin: PortSpec,
    literal: Option<(usize, &'static str)>,
    default: Value,
}

fn parameters(doc: &BlueprintDoc) -> Vec<Parameter> {
    let mut params: Vec<_> = doc
        .inputs
        .iter()
        .map(|pin| Parameter {
            pin: pin.clone(),
            literal: None,
            default: Value::Null,
        })
        .collect();
    for (index, node) in doc.nodes.iter().enumerate() {
        let Some(name) = node.name.as_deref().filter(|n| !n.trim().is_empty()) else {
            continue;
        };
        if doc.inputs.iter().any(|pin| pin.id == node.id)
            || !doc.edges.iter().any(|edge| edge.from.node_id == node.id)
        {
            continue;
        }
        let (key, ty, fallback) = match node.type_id.as_str() {
            "data.text" => ("text", "Text", json!("")),
            "data.boolean" => ("value", "Boolean", json!(true)),
            "data.number" => ("value", "Number", json!(0)),
            _ => continue,
        };
        let default = node.config.get(key).cloned().unwrap_or(fallback);
        // Avoid treating arbitrary files, templates or embedded credentials as options.
        let label = format!("{} {}", node.id, name).to_lowercase();
        if [
            "token", "password", "secret", "apikey", "api_key", "api-key", "密钥", "密码", "凭据",
        ]
        .iter()
        .any(|word| label.contains(word))
            || !simple_literal(&default)
        {
            continue;
        }
        params.push(Parameter {
            pin: PortSpec::new(&node.id, name, ty),
            literal: Some((index, key)),
            default,
        });
    }
    params
}

fn simple_literal(v: &Value) -> bool {
    match v {
        Value::String(s) => {
            s.chars().count() <= 80
                && s.chars()
                    .all(|c| c.is_alphanumeric() || " _-.,，".contains(c))
                && !s.trim_start().starts_with('-')
        }
        _ => v.is_number() || v.is_boolean(),
    }
}

pub(super) fn signatures(doc: &BlueprintDoc) -> Vec<Value> {
    let pins: Vec<_> = parameters(doc)
        .into_iter()
        .filter(|p| p.literal.is_some())
        .map(|p| p.pin)
        .collect();
    summarize_pins(&pins)
}

fn apply(
    doc: &mut BlueprintDoc,
    params: &[Parameter],
    values: &Value,
) -> Result<Map<String, Value>, ExecError> {
    let Some(obj) = values.as_object() else {
        return Err(ExecError::Runtime("参数应为 JSON 对象".into()));
    };
    if obj.len() != params.len() {
        return Err(ExecError::Runtime("参数数量不匹配，已停止调用".into()));
    }
    let mut inputs = Map::new();
    for p in params {
        let id = &p.pin.id;
        let Some(v) = obj.get(id) else {
            return Err(ExecError::Runtime(format!("缺少参数 {id}，未执行")));
        };
        let valid = match p.pin.port_type.as_str() {
            "Text" => v.as_str().is_some_and(|s| !s.trim().is_empty()),
            "Boolean" => v.is_boolean(),
            "Number" => v.is_number(),
            "Record" => v.is_object(),
            t if t.ends_with("[]") => v.is_array(),
            _ => !v.is_null(),
        };
        if !valid || (p.literal.is_some() && !simple_literal(v)) {
            return Err(ExecError::Runtime(format!(
                "参数 {id} 缺失或格式无效，未执行"
            )));
        }
        if let Some((index, field)) = p.literal {
            doc.nodes[index].config.insert(field.to_owned(), v.clone());
        } else {
            inputs.insert(id.clone(), v.clone());
        }
    }
    Ok(inputs)
}

pub(super) async fn confirm(
    ctx: &mut NodeContext<'_>,
    doc: &mut BlueprintDoc,
    proposed: Map<String, Value>,
    bound_image: Option<&str>,
    file: &Path,
) -> Result<Map<String, Value>, ExecError> {
    let mut params = parameters(doc);
    params.retain(|p| Some(p.pin.id.as_str()) != bound_image);
    if let Some(key) = proposed
        .keys()
        .find(|k| !params.iter().any(|p| p.pin.id == **k))
    {
        return Err(ExecError::Runtime(format!("未知参数 {key}，未执行")));
    }
    let reg = ctx.registry_arc();
    let audit = crate::audit::analyze_with_source(doc, &doc.nodes, &reg.specs, file.parent(), Some(file));
    let risks = json!(crate::audit::summarize(&doc.nodes, &audit).risk_counts);
    let mut note = format!(
        "副作用 {} · 费用 {} · 核查 {} · 未知 {}。仅对本次运行生效。",
        risks["sideEffect"], risks["cost"], risks["gate"], risks["unknown"]
    );
    let effects = doc
        .nodes
        .iter()
        .filter(|n| audit.get(&n.id).is_some_and(|a| a.tier != "pure"))
        .map(|n| n.name.as_deref().unwrap_or(&n.type_id))
        .take(12)
        .collect::<Vec<_>>();
    if !effects.is_empty() {
        note.push_str(&format!("\n需留意的步骤：{}", effects.join("、")));
    }
    for warning in doc
        .nodes
        .iter()
        .flat_map(|n| &audit[&n.id].sources)
        .filter_map(|s| s.review_notice())
        .take(12)
    {
        note.push('\n');
        note.extend(warning.chars().take(crate::audit::SOURCE_LENGTH));
    }
    if let Some(id) = bound_image {
        note.push_str(&format!("\n{id} · 使用本次请求的图片（不可替换）"));
    }
    let mut values = Map::new();
    for p in &params {
        let pin = &p.pin;
        let value = proposed
            .get(&pin.id)
            .filter(|v| !v.is_null())
            .map(|v| coerce_blueprint_input_value(pin, v))
            .unwrap_or_else(|| p.default.clone());
        note.push_str(&format!("\n{} · {} ({})", pin.id, pin.label, pin.port_type));
        if p.literal.is_some() && p.default != value {
            note.push_str(&format!("，原值 {}", p.default));
        }
        values.insert(pin.id.clone(), value);
    }
    let data = Value::Object(values);
    if std::mem::replace(&mut ctx.review_submitted, true) {
        return Err(ExecError::Runtime(
            "本轮已提交过核查，请等待用户发起新请求".into(),
        ));
    }
    let decision = ctx
        .pause(PauseRequest {
            pause_id: Uuid::new_v4().to_string(),
            run_id: ctx.run_id().into(),
            node_id: ctx.indexed.node.id.clone(),
            node_label: "调用前确认".into(),
            activation_id: ctx.activation_id.clone(),
            title: format!("确认执行「{}」", doc.name),
            note,
            reason: "gate".into(),
            editable: !params.is_empty(),
            data_type: Some("JSON".into()),
            data: data.clone(),
            data_preview: data.to_string(),
            allow_trigger_reply: true,
            ..Default::default()
        })
        .await?;
    if decision.action != "resume" {
        return Err(ExecError::Runtime("用户已取消此次调用，不得重试".into()));
    }
    apply(
        doc,
        &params,
        decision.override_value.as_ref().unwrap_or(&data),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::{NodeExecutor, NodeOutcome};

    struct TestAgent;
    #[async_trait::async_trait]
    impl NodeExecutor for TestAgent {
        async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
            let mode = ctx.config_value("blueprintTools").unwrap();
            let mode = mode.as_str().unwrap();
            prepare_targets(ctx, mode).await?;
            let list = execute_list_blueprints_tool(ctx, mode, "", &json!({}));
            assert_eq!(list["blueprints"].as_array().unwrap().len(), 1);
            assert_eq!(list["subgraphs"], json!([]));
            assert_eq!(list["blueprints"][0]["riskCounts"]["sideEffect"], 1);
            assert_eq!(list["blueprints"][0]["riskCounts"]["unknown"], 0);
            let workspace = execute_list_blueprints_tool(ctx, "workspace", "", &json!({}));
            let child = workspace["blueprints"]
                .as_array()
                .unwrap()
                .iter()
                .find(|bp| bp["path"] == "candidates/child.bp")
                .unwrap();
            assert_eq!(child["riskCounts"], list["blueprints"][0]["riskCounts"]);
            let invalid =
                execute_run_blueprint_tool(ctx, "workspace", &json!({"path":"legacy.bp.js"})).await;
            assert!(invalid.unwrap_err().message().contains("必须是 .bp 文件"));
            if mode == "listed-review" {
                let dir = ctx.workspace_path().unwrap();
                let other = dir.join("other.bp").canonicalize().unwrap();
                let denied = execute_run_blueprint_tool(ctx, mode, &json!({"path":other})).await;
                assert!(denied.unwrap_err().message().contains("清单"));
                std::fs::remove_file(dir.join("candidates/child.bp")).unwrap();
            }
            let target = &list["blueprints"][0];
            assert_eq!(target["parameters"][0]["id"], "channels");
            let args = json!({"path":target["path"],"inputs":{"channels":"alpha"}});
            let outcome = execute_run_blueprint_tool(ctx, mode, &args).await;
            assert!(execute_run_blueprint_tool(ctx, mode, &args).await.is_err());
            let response = match outcome {
                Ok(v) => v["outputs"]["answer"].clone(),
                Err(e) => {
                    assert!(e.message().contains("取消"));
                    json!("cancelled")
                }
            };
            Ok(NodeOutcome::done(Map::from_iter([(
                "response".to_owned(),
                response,
            )])))
        }
    }

    #[tokio::test]
    async fn review_precedes_child_and_overrides_only_one_invocation() {
        for mode in ["recent-review", "listed-review"] {
            check_review(mode).await;
        }
    }

    async fn check_review(mode: &str) {
        let mut registry = crate::catalog::create_hydrated_builtin_registry();
        registry
            .executors
            .insert("ai.agent".into(), Arc::new(TestAgent));
        let registry = Arc::new(registry);
        let dir = std::env::temp_dir().join(format!("review-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("candidates/child.bp");
        let child = r#"export default workflow("Child",{inputs:{name:"Text"},outputs:{answer:"Text"}},(bp,input)=>{
          bp.callBlueprint("Nested", {path:"nested/write.bp"})
          const channel = bp.text("发布渠道",{id:"channels",text:"demo"})
          const review = bp.pause("再次核查",{data:channel.text,note:"确认渠道"})
          return {answer:review.value}
        })"#;
        std::fs::create_dir_all(dir.join("candidates/nested")).unwrap();
        std::fs::write(
            dir.join("candidates/nested/write.bp"),
            r#"export default workflow("Write",(bp)=>{
            bp.writeText("Write",{filename:"marker.txt",text:"approved"})
        })"#,
        )
        .unwrap();
        std::fs::write(&file, child).unwrap();
        std::fs::write(dir.join("other.bp"), child).unwrap();
        std::fs::write(dir.join("legacy.bp.js"), child).unwrap();
        let router = compile_blueprint_script(
            &r#"export default workflow("Router",{outputs:{reply:"Text"}},(bp)=>{
          const ag=bp.agent("Router",{blueprintTools:"recent-review",blueprintPaths:["candidates/child.bp","./candidates/child.bp"],prompt:"test"})
          return {reply:ag.response}
        })"#
            .replace("recent-review", mode),
            &registry.specs,
            false,
        )
        .unwrap();
        for approved in [false, true] {
            std::fs::write(&file, child).unwrap();
            let f = file.clone();
            let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let c = count.clone();
            let result = run_blueprint(
                &router,
                registry.clone(),
                RunOptions {
                    workspace: Some(dir.clone()),
                    recent_blueprints: if mode == "recent-review" {
                        Some(Arc::new(move || (None, vec![f.clone()])))
                    } else {
                        None
                    },
                    pause_handler: Some(Arc::new(move |req| {
                        assert!(req.allow_trigger_reply);
                        let index = c.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let value = if index == 0 {
                            assert!(
                                req.note.contains("副作用 1") && req.note.contains("未知 0"),
                                "{}",
                                req.note
                            );
                            assert!(req.note.contains("write.bp") && req.note.contains("可能覆盖"));
                            assert!(!req.note.contains("marker.txt"));
                            assert_eq!(req.data, json!({"name":null,"channels":"alpha"}));
                            json!({"name":"A","channels":"beta"})
                        } else {
                            assert_eq!(req.data, json!("beta"));
                            assert!(req.editable);
                            json!("gamma")
                        };
                        Box::pin(async move {
                            Ok(ResumeDecision {
                                pause_id: req.pause_id,
                                action: if approved { "resume" } else { "reject" }.into(),
                                override_value: Some(value),
                                ..Default::default()
                            })
                        })
                    })),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(
                result.workflow_outputs["reply"],
                if approved { "gamma" } else { "cancelled" }
            );
            assert_eq!(
                count.load(std::sync::atomic::Ordering::SeqCst),
                if approved { 2 } else { 1 }
            );
            assert_eq!(dir.join("candidates/nested/marker.txt").exists(), approved);
            if mode == "recent-review" {
                assert_eq!(std::fs::read_to_string(&file).unwrap(), child);
            }
        }
        if mode == "listed-review" {
            assert!(
                listed::load(Some(&dir), &json!(["candidates/child.bp"]), &registry.specs).is_err()
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn renamed_override_key_returns_error_instead_of_panicking() {
        let mut doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion": 1,
            "name": "Target",
            "inputs": [{ "id": "query", "label": "Query", "type": "Text" }],
            "nodes": [{ "id": "start", "typeId": "flow.start" }],
            "edges": []
        }))
        .unwrap();
        let params = parameters(&doc);
        let err = apply(&mut doc, &params, &json!({ "renamed": "hello" }))
            .expect_err("missing expected key must fail cleanly");
        assert!(err.message().contains("缺少参数 query"));
    }
}
