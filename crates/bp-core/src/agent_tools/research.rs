//! Only a researcher run bound by its host receives these tools. A probe
//! executes a draft in the ordinary engine without creating a scored version.
use super::{compact_tool_output, ToolDefinition, MAX_TOOL_OUTPUT_CHARS};
use crate::engine::{run_blueprint, ExecError, NodeContext, RunOptions};
use crate::mcp_bridge::{BridgeToolSpec, LocalMcpBridgeConfig};
use crate::script::{compile_blueprint_script, compiler::primary_alias_for_type};
use serde_json::{json, Value};

pub(crate) const REQUEST: &str = "ai:research-request";
pub(crate) const CATALOG: &str = "rsi_catalog";
pub(crate) const PROBE: &str = "rsi_probe";
pub(crate) const HINT: &str = "你可自主使用 rsi_catalog 查询当前宿主的内置节点和插件，用 rsi_probe 编译或实际执行原生 .bp 草稿，查看结果后自行调整。草稿可使用文件、命令、网络、模型与已启用的插件，执行会产生真实副作用。试跑不计为正式晋级。研究完成后按当前工作流的输出契约返回提案。";

pub(crate) fn enabled(ctx: &NodeContext<'_>) -> bool {
    ctx.depth() == 0 && !ctx.is_demo() && ctx.registry_arc().services.contains_key(REQUEST)
}

pub(crate) fn definitions() -> [ToolDefinition; 2] {
    let tool = |name: &str, description: &str, input_schema| ToolDefinition {
        name: name.into(),
        remote_name: name.into(),
        source_id: "builtin".into(),
        description: description.into(),
        input_schema,
    };
    [
        tool(
            CATALOG,
            "列出当前可用的蓝图节点和别名，传 node 可查看单个节点的参数、引脚和能力要求。",
            json!({
                "type":"object","properties":{"node":{"type":"string","description":"节点类型 ID，例如 file.json"}}
            }),
        ),
        tool(
            PROBE,
            r#"在项目目录内试跑完整原生蓝图并返回工作流输出，真实执行副作用。checkOnly=true 只编译诊断。示例 export default workflow("查看项目", {outputs:{result:"JSON"}}, (bp,input)=>{ const f=bp.readJson("读取",{path:"data.json"}) return {result:f.document} })"#,
            json!({
                "type":"object","required":["source"],"properties":{
                    "source":{"type":"string","description":"完整 .bp 源码"},
                    "inputs":{"type":"object","description":"可选的工作流输入"},
                    "checkOnly":{"type":"boolean","description":"仅编译和诊断，不执行"}
                }
            }),
        ),
    ]
}

pub(crate) fn bridge() -> LocalMcpBridgeConfig {
    LocalMcpBridgeConfig {
        id: "bp_research".into(),
        display_name: "BP Studio 研究员".into(),
        server_info_name: "bp-studio-research".into(),
        tools: definitions()
            .into_iter()
            .map(|definition| BridgeToolSpec {
                read_only_hint: definition.name == CATALOG,
                idempotent_hint: definition.name == CATALOG,
                definition,
            })
            .collect(),
    }
}

fn catalog(ctx: &NodeContext<'_>, args: &Value) -> Value {
    let registry = ctx.registry_arc();
    if let Some(id) = args["node"].as_str().filter(|s| !s.is_empty()) {
        return match registry.specs.get(id) {
            Some(spec) => {
                json!({"node":spec, "alias":spec.script_alias.as_deref().or_else(|| primary_alias_for_type(id))})
            }
            None => json!({"error":format!("未找到节点 {id}")}),
        };
    }
    let mut nodes: Vec<_> = registry.specs.values().collect();
    nodes.sort_by_key(|s| &s.id);
    json!(nodes
        .into_iter()
        .map(|s| json!({"id":s.id,"name":s.label,
        "alias":s.script_alias.as_deref().or_else(||primary_alias_for_type(&s.id))}))
        .collect::<Vec<_>>())
}

async fn probe(ctx: &NodeContext<'_>, args: &Value) -> Result<Value, ExecError> {
    let source = args["source"]
        .as_str()
        .ok_or_else(|| ExecError::Runtime("缺少 .bp 源码".into()))?;
    let check_only = match args.get("checkOnly") {
        Some(Value::Bool(v)) => *v,
        None => false,
        _ => return Err(ExecError::Runtime("checkOnly 需要布尔值".into())),
    };
    let inputs = match args.get("inputs") {
        Some(Value::Object(v)) => v.clone(),
        None => Default::default(),
        _ => return Err(ExecError::Runtime("inputs 需要对象".into())),
    };
    let registry = ctx.registry_arc();
    let doc =
        compile_blueprint_script(source, &registry.specs, false).map_err(ExecError::Runtime)?;
    let workspace = ctx.workspace_path();
    let issues = crate::diagnostics::diagnose_document_with_source(
        &doc,
        &registry.specs,
        workspace.as_deref(),
        None,
    );
    let ok = !issues.iter().any(|i| i.severity == "error");
    if check_only || !ok {
        return Ok(json!({"ok":ok, "executed":false, "issues":issues}));
    }
    let result = Box::pin(run_blueprint(
        &doc,
        registry,
        RunOptions {
            run_id: ctx.run_id().to_owned(),
            call_id: Some(uuid::Uuid::new_v4().to_string()),
            workspace,
            workflow_inputs: inputs,
            imported_files: ctx.imported_files().to_vec(),
            exec_env_allowlist: ctx.exec_env_allowlist().to_vec(),
            ai_providers: ctx.ai_providers_map().clone(),
            ai_agents: ctx.ai_agents_map().clone(),
            ai_skills: ctx.ai_skills().clone(),
            ai_mcp_servers: ctx.ai_mcp_servers().clone(),
            recent_blueprints: ctx.recent_source(),
            depth: ctx.depth() + 1,
            active_blueprints: ctx.active_blueprints().clone(),
            cancel: ctx.cancel_token(),
            on_event: ctx.on_event_sink(),
            pause_handler: ctx.pause_handler(),
            ..Default::default()
        },
    ))
    .await?;
    Ok(
        json!({"ok": result.failures.is_empty(), "executed":true, "issues":issues,
        "outputs":result.workflow_outputs, "failures":result.failures}),
    )
}

pub(crate) async fn execute(
    ctx: &NodeContext<'_>,
    name: &str,
    args: &Value,
) -> Result<String, ExecError> {
    if !enabled(ctx) {
        return Err(ExecError::Runtime("当前运行没有研究员权限".into()));
    }
    let output = match name {
        CATALOG => catalog(ctx, args),
        PROBE => match probe(ctx, args).await {
            Ok(v) => v,
            Err(ExecError::Cancelled) => return Err(ExecError::Cancelled),
            Err(err) => json!({"ok":false, "error":err.message()}),
        },
        _ => return Err(ExecError::Runtime("未知研究工具".into())),
    };
    Ok(compact_tool_output(
        &output.to_string(),
        MAX_TOOL_OUTPUT_CHARS,
    ))
}
