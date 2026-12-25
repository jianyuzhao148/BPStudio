mod context;
mod preflight;
mod trace;
mod types;

pub use context::NodeContext;
pub use trace::*;
pub use types::*;

use crate::compiler::{compile_document, resolve_entry_node, CompileOptions, CompiledDocument, IndexedNode};
use crate::external::CallChain;
use crate::types::{ref_key, BlueprintDoc, NodeMode, PinRef, SubgraphDef};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use uuid::Uuid;

const MAX_EXEC_STEPS: usize = 10_000;

struct SharedRunState {
    recent_blueprints: Option<RecentBlueprintSource>,
    run_id: String,
    calls: CallChain,
    subgraph_depth: usize,
    subgraph_calls: Vec<(String, String)>,
    subgraph_id: Option<String>,
    root_doc: BlueprintDoc,
    compiled: CompiledDocument,
    registry: Arc<CoreRegistry>,
    workspace: Option<PathBuf>,
    imported_files: Vec<PathBuf>,
    demo: bool,
    trigger_payload: Option<Value>,
    exec_env_allowlist: Vec<String>,
    ai_providers: HashMap<String, AiProviderConfig>,
    ai_agents: HashMap<String, AiAgentProfile>,
    ai_skills: HashMap<String, SkillConfig>,
    ai_mcp_servers: HashMap<String, McpServerConfig>,
    call_id: Option<String>,
    replay_target_id: Option<String>,
    replay_inputs: HashMap<String, Vec<Value>>,
    replay_filter: Option<HashSet<usize>>,
    pinned_outputs: HashMap<String, Value>,
    workflow_inputs: Map<String, Value>,
    workflow_outputs: Mutex<Map<String, Value>>,
    subgraph_inputs: Map<String, Value>,
    subgraph_outputs: Mutex<Map<String, Value>>,
    variables: Mutex<HashMap<String, Value>>,
    var_revision: AtomicU64,
    sequence: AtomicU64,
    steps_counter: AtomicUsize,
    step_pause_pending: AtomicBool,
    visits: Mutex<HashMap<String, usize>>,
    failures: Mutex<Vec<Value>>,
    cancel: CancelToken,
    on_event: EventSink,
    pause_handler: Option<PauseHandler>,
}

impl SharedRunState {
    fn emit(&self, mut payload: Map<String, Value>) {
        let seq = self.sequence.fetch_add(1, Ordering::SeqCst) + 1;
        payload.insert("runId".to_string(), Value::String(self.run_id.clone()));
        payload.insert("sequence".to_string(), json!(seq));
        if let Some(ref sg_id) = self.subgraph_id {
            payload
                .entry("subgraphId".to_string())
                .or_insert_with(|| Value::String(sg_id.clone()));
        }
        if let Some(ref cid) = self.call_id {
            payload
                .entry("callId".to_string())
                .or_insert_with(|| Value::String(cid.clone()));
        }
        (self.on_event)(Value::Object(payload));
    }

    fn emit_log(&self, node_id: Option<&str>, activation_id: Option<&str>, level: &str, msg: &str) {
        let mut m = Map::new();
        m.insert("type".to_string(), Value::String("log".to_string()));
        if let Some(nid) = node_id {
            m.insert("nodeId".to_string(), Value::String(nid.to_string()));
        }
        if let Some(aid) = activation_id {
            m.insert("activationId".to_string(), Value::String(aid.to_string()));
        }
        m.insert("level".to_string(), Value::String(level.to_string()));
        m.insert("message".to_string(), Value::String(msg.to_string()));
        self.emit(m);
    }

    fn emit_edge(
        &self,
        kind: &str,
        from: &PinRef,
        to: &PinRef,
        preview: Option<String>,
        loop_path: &[Value],
    ) {
        let mut m = Map::new();
        m.insert("type".to_string(), Value::String("edge".to_string()));
        m.insert("kind".to_string(), Value::String(kind.to_string()));
        m.insert("from".to_string(), serde_json::to_value(from).unwrap_or(Value::Null));
        m.insert("to".to_string(), serde_json::to_value(to).unwrap_or(Value::Null));
        if let Some(p) = preview {
            m.insert("preview".to_string(), Value::String(p));
        }
        m.insert("loopPath".to_string(), Value::Array(loop_path.to_vec()));
        self.emit(m);
    }

    fn emit_node_trace(
        &self,
        node_id: &str,
        activation_id: &str,
        loop_path: &[Value],
        entry: Value,
    ) {
        let mut m = Map::new();
        m.insert("type".to_string(), Value::String("node-trace".to_string()));
        m.insert("nodeId".to_string(), Value::String(node_id.to_string()));
        m.insert(
            "activationId".to_string(),
            Value::String(activation_id.to_string()),
        );
        m.insert("loopPath".to_string(), Value::Array(loop_path.to_vec()));
        m.insert("entry".to_string(), entry);
        self.emit(m);
    }

    fn emit_node_state(
        &self,
        node_id: &str,
        activation_id: &str,
        loop_path: &[Value],
        state: Value,
    ) {
        let mut m = Map::new();
        m.insert("type".to_string(), Value::String("node".to_string()));
        m.insert("nodeId".to_string(), Value::String(node_id.to_string()));
        m.insert("activationId".to_string(), Value::String(activation_id.to_string()));
        m.insert("loopPath".to_string(), Value::Array(loop_path.to_vec()));
        m.insert("state".to_string(), state);
        self.emit(m);
    }

    fn resolve_pinned(&self, indexed: &IndexedNode) -> Option<(Map<String, Value>, Option<String>)> {
        let entry = self.pin_for(self.subgraph_id.as_deref(), indexed)?;
        let outputs = entry.get("outputs")?.as_object()?.clone();
        let next = entry.get("next").and_then(Value::as_str).map(str::to_owned);
        Some((outputs, next))
    }

    fn pin_for(&self, scope: Option<&str>, indexed: &IndexedNode) -> Option<&Map<String, Value>> {
        if indexed.spec.entry
            || indexed.spec.mode == NodeMode::Control
            || indexed.spec.subgraph_role.is_some()
        {
            return None;
        }
        let scope_key = match scope {
            Some(sg) => format!("{}\0{}", sg, indexed.node.id),
            None => indexed.node.id.clone(),
        };
        let entry = self.pinned_outputs.get(&scope_key)?.as_object()?;
        if entry.get("typeId").and_then(|v| v.as_str()) != Some(indexed.node.type_id.as_str()) {
            return None;
        }
        entry.get("outputs")?.as_object()?;
        Some(entry)
    }
}


fn activate_node(
    shared: Arc<SharedRunState>,
    node_id: String,
    frame: Arc<Mutex<ScopeData>>,
    mut pure_stack: HashSet<String>,
    active_exec: HashSet<String>,
) -> Pin<Box<dyn Future<Output = Result<NodeOutcome, ExecError>> + Send>> {
    Box::pin(async move {
        shared.cancel.check()?;
        let indexed = shared
            .compiled
            .nodes
            .get(&node_id)
            .ok_or_else(|| ExecError::Runtime(format!("找不到节点：{}", node_id)))?
            .clone();

        if indexed.spec.mode == NodeMode::Pure && !pure_stack.insert(node_id.clone()) {
            return Err(ExecError::Runtime(format!("检测到纯节点循环依赖：{}", node_id)));
        }

        let activation_id = Uuid::new_v4().to_string();
        let visit = {
            let mut v = shared.visits.lock().unwrap();
            let count = v.entry(node_id.clone()).or_insert(0);
            *count += 1;
            *count
        };
        let loop_path = frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        let started = Instant::now();

        // Check pinned output short-circuit
        if let Some((pinned_vals, pinned_next)) = shared.resolve_pinned(&indexed) {
            let previews: Map<String, Value> = pinned_vals
                .iter()
                .map(|(k, v)| (k.clone(), Value::String(preview_value(v))))
                .collect();
            let details: Map<String, Value> = pinned_vals
                .iter()
                .map(|(k, v)| (k.clone(), format_output_detail(v)))
                .collect();
            let images = collect_preview_images(&pinned_vals);
            shared.emit_node_trace(
                &node_id,
                &activation_id,
                &loop_path,
                json!({
                    "id": format!("{}-t1", activation_id),
                    "seq": 1,
                    "ts": now_epoch_ms(),
                    "elapsedMs": started.elapsed().as_millis() as u64,
                    "kind": "info",
                    "title": "命中锁定缓存 (Pin)",
                    "status": "completed",
                    "summary": "已跳过实际执行，直接复用锁定输出",
                }),
            );
            let steps: Vec<Value> = indexed
                .spec
                .steps
                .iter()
                .map(|s| json!({ "id": s.id, "label": s.label, "phase": "completed", "detail": "已使用锁定缓存" }))
                .collect();
            let mut state = json!({
                "phase": "completed",
                "active": steps.len() as i64 - 1,
                "complete": steps.len(),
                "visit": visit,
                "steps": steps,
                "outputs": previews,
                "outputDetails": details,
                "pinnedHit": true,
                "traceCount": 1,
                "elapsed": started.elapsed().as_secs_f64() * 1000.0,
            });
            if !images.is_empty() {
                state["outputImages"] = json!(images);
            }
            shared.emit_node_state(&node_id, &activation_id, &loop_path, state);
            return Ok(NodeOutcome {
                outputs: pinned_vals,
                next: pinned_next.or_else(|| {
                    if indexed.spec.mode == NodeMode::Pure {
                        None
                    } else {
                        Some("done".to_string())
                    }
                }),
                preview: None,
            });
        }

        let executor = shared
            .registry
            .executors
            .get(&indexed.node.type_id)
            .cloned()
            .ok_or_else(|| {
                ExecError::Runtime(format!("节点缺少原生执行器：{}", indexed.node.type_id))
            })?;

        let step_states: Vec<Map<String, Value>> = indexed
            .spec
            .steps
            .iter()
            .map(|s| {
                let mut m = Map::new();
                m.insert("id".to_string(), Value::String(s.id.clone()));
                m.insert("label".to_string(), Value::String(s.label.clone()));
                m.insert("phase".to_string(), Value::String("idle".to_string()));
                m
            })
            .collect();

        let mut ctx = NodeContext {
            shared: shared.clone(),
            indexed: &indexed,
            frame: frame.clone(),
            pure_stack,
            active_exec,
            activation_id: activation_id.clone(),
            started,
            trace_seq: AtomicUsize::new(0),
            captured_inputs: Mutex::new(HashMap::new()),
            blueprint_targets: Vec::new(),
            review_submitted: false,
            result_image: None,
            batch_failures: Mutex::new(None),
            step_states,
            active_step: -1,
            complete_steps: 0,
            visit,
        };
        ctx.emit_progress("running");

        let outcome = executor.run(&mut ctx).await;
        let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;

        match outcome {
            Ok(res) => {
                let previews: Map<String, Value> = res
                    .outputs
                    .iter()
                    .map(|(k, v)| (k.clone(), Value::String(preview_value(v))))
                    .collect();
                let details: Map<String, Value> = res
                    .outputs
                    .iter()
                    .map(|(k, v)| (k.clone(), format_output_detail(v)))
                    .collect();
                let images = collect_preview_images(&res.outputs);
                let mut output_preview = res
                    .preview
                    .as_ref()
                    .and_then(sanitize_output_preview);
                if output_preview.is_none() {
                    for val in res.outputs.values() {
                        if let Some(obj) = val.as_object() {
                            if obj.get("kind").and_then(|v| v.as_str()) == Some("preview") {
                                let mut normalized = obj.clone();
                                if let Some(fk) = obj
                                    .get("format")
                                    .or_else(|| obj.get("previewKind"))
                                    .cloned()
                                {
                                    normalized.insert("kind".to_string(), fk);
                                }
                                if let Some(san) = sanitize_output_preview(&Value::Object(normalized)) {
                                    output_preview = Some(san);
                                    break;
                                }
                            }
                        }
                    }
                }
                let batch_failures = ctx
                    .batch_failures
                    .lock()
                    .ok()
                    .and_then(|g| g.clone());
                let trace_count = ctx.trace_count();
                let mut state = json!({
                    "phase": "completed",
                    "active": ctx.active_step,
                    "complete": ctx.complete_steps,
                    "visit": ctx.visit,
                    "steps": ctx.step_states,
                    "elapsed": elapsed_ms,
                    "traceCount": trace_count,
                });
                if !previews.is_empty() {
                    state["outputs"] = Value::Object(previews);
                    state["outputDetails"] = Value::Object(details);
                }
                if !images.is_empty() {
                    state["outputImages"] = json!(images);
                }
                if let Some(op) = output_preview {
                    state["outputPreview"] = op;
                }
                if let Some(failed_indices) = batch_failures {
                    if !failed_indices.is_empty() {
                        state["batchFailures"] = json!({
                            "failedIndices": failed_indices,
                            "failedCount": failed_indices.len(),
                        });
                    }
                }
                if !res.outputs.is_empty() || indexed.spec.mode != NodeMode::Pure {
                    let vars_snap: Map<String, Value> = shared
                        .variables
                        .lock()
                        .map(|g| g.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                        .unwrap_or_default();
                    let inputs_snap: Map<String, Value> = ctx
                        .captured_inputs
                        .lock()
                        .map(|g| {
                            g.iter()
                                .map(|(k, v)| (k.clone(), Value::Array(v.clone())))
                                .collect()
                        })
                        .unwrap_or_default();
                    let cont_outputs: Vec<Value> = if loop_path.is_empty() && shared.subgraph_id.is_none() {
                        frame
                            .lock()
                            .map(|g| {
                                g.outputs
                                    .iter()
                                    .filter_map(|(nid, vals)| {
                                        let n = shared.compiled.nodes.get(nid)?;
                                        Some(json!({
                                            "nodeId": nid,
                                            "typeId": n.node.type_id,
                                            "version": n.node.version,
                                            "values": vals,
                                        }))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    let mut snap = json!({
                        "nodeId": node_id,
                        "typeId": indexed.node.type_id,
                        "version": indexed.node.version,
                        "subgraphId": shared.subgraph_id.clone().unwrap_or_default(),
                        "inputs": inputs_snap,
                        "variables": vars_snap,
                        "outputValues": res.outputs,
                        "outputNext": res.next,
                    });
                    if loop_path.is_empty() && shared.subgraph_id.is_none() {
                        snap["continuation"] = json!({
                            "outputs": cont_outputs,
                            "variables": vars_snap,
                        });
                    }
                    state["replaySnapshot"] = snap;
                }
                shared.emit_node_state(&node_id, &activation_id, &loop_path, state);
                Ok(res)
            }
            Err(err) => {
                let phase = match &err {
                    ExecError::LoopBreak => "completed",
                    ExecError::Cancelled => "stopped",
                    ExecError::Runtime(_) => "failed",
                };
                if phase == "failed" {
                    let msg = err.message();
                    ctx.trace(
                        "error",
                        "节点执行失败",
                        Some("failed"),
                        Some(&msg),
                        Some(&msg),
                        None,
                    );
                    shared.failures.lock().unwrap().push(json!({
                        "nodeId": node_id,
                        "activationId": activation_id,
                        "message": msg,
                    }));
                }
                let mut state = json!({
                    "phase": phase,
                    "active": ctx.active_step,
                    "complete": ctx.complete_steps,
                    "visit": ctx.visit,
                    "steps": ctx.step_states,
                    "elapsed": elapsed_ms,
                    "traceCount": ctx.trace_count(),
                });
                if phase == "failed" {
                    state["error"] = Value::String(err.message());
                }
                shared.emit_node_state(&node_id, &activation_id, &loop_path, state);
                Err(err)
            }
        }
    })
}

fn follow_exit(
    shared: Arc<SharedRunState>,
    from_node_id: String,
    exit_pin: String,
    frame: Arc<Mutex<ScopeData>>,
    active: HashSet<String>,
) -> Pin<Box<dyn Future<Output = Result<(), ExecError>> + Send>> {
    Box::pin(async move {
        shared.cancel.check()?;
        let key = ref_key(&from_node_id, &exit_pin);
        let targets = shared
            .compiled
            .output_edges
            .get(&key)
            .cloned()
            .unwrap_or_default();
        let loop_path = frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        for target in targets {
            shared.emit_edge(
                "exec",
                &PinRef {
                    node_id: from_node_id.clone(),
                    pin_id: exit_pin.clone(),
                },
                &target,
                None,
                &loop_path,
            );
            execute_node(shared.clone(), target.node_id, frame.clone(), active.clone()).await?;
        }
        Ok(())
    })
}

fn execute_node(
    shared: Arc<SharedRunState>,
    node_id: String,
    frame: Arc<Mutex<ScopeData>>,
    active: HashSet<String>,
) -> Pin<Box<dyn Future<Output = Result<(), ExecError>> + Send>> {
    Box::pin(async move {
        shared.cancel.check()?;
        let step_num = shared.steps_counter.fetch_add(1, Ordering::SeqCst) + 1;
        if active.contains(&node_id) || step_num > MAX_EXEC_STEPS {
            return Err(ExecError::Runtime(
                "检测到执行线循环或超过本次执行步数上限".to_string(),
            ));
        }
        let mut current = active;
        current.insert(node_id.clone());

        let indexed = shared
            .compiled
            .nodes
            .get(&node_id)
            .ok_or_else(|| ExecError::Runtime(format!("找不到节点：{}", node_id)))?
            .clone();

        // Breakpoint / Step-Over pre-execution suspension
        let is_bp = indexed.node.breakpoint == Some(true);
        let is_step = shared.step_pause_pending.swap(false, Ordering::SeqCst);
        if !indexed.spec.entry && (is_bp || is_step) {
            if let Some(handler) = shared.pause_handler.clone() {
                let pre_act = Uuid::new_v4().to_string();
                let label = indexed
                    .node
                    .name
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(&indexed.spec.label)
                    .to_string();
                let lp = frame
                    .lock()
                    .map(|g| g.loop_path.clone())
                    .unwrap_or_default();
                let req = PauseRequest {
                    allow_trigger_reply: false,
                    is_workflow_pause: false,
                    pause_id: Uuid::new_v4().to_string(),
                    run_id: shared.run_id.clone(),
                    node_id: node_id.clone(),
                    node_label: label.clone(),
                    activation_id: pre_act.clone(),
                    loop_path: lp.clone(),
                    reason: if is_bp { "breakpoint" } else { "step" }.to_string(),
                    title: format!("{} · {}", if is_bp { "节点断点" } else { "单步中断" }, label),
                    note: format!("执行即将进入「{}」，请确认后恢复执行。", label),
                    data: Value::Null,
                    data_type: None,
                    data_preview: String::new(),
                    editable: false,
                    has_reject_branch: false,
                    questions: Vec::new(),
                    subgraph_id: shared.subgraph_id.clone(),
                };
                let mut paused_evt = serde_json::to_value(&req)
                    .ok()
                    .and_then(|v| v.as_object().cloned())
                    .unwrap_or_default();
                paused_evt.insert("type".to_string(), Value::String("paused".to_string()));
                shared.emit(paused_evt);
                let decision = tokio::select! {
                    res = handler(req.clone()) => res.map_err(ExecError::Runtime)?,
                    _ = shared.cancel.cancelled() => return Err(ExecError::Cancelled),
                };
                if decision.step_over {
                    shared.step_pause_pending.store(true, Ordering::SeqCst);
                }
                let mut resumed_evt = Map::new();
                resumed_evt.insert("type".to_string(), Value::String("resumed".to_string()));
                resumed_evt.insert("pauseId".to_string(), Value::String(req.pause_id));
                resumed_evt.insert("nodeId".to_string(), Value::String(node_id.clone()));
                resumed_evt.insert("activationId".to_string(), Value::String(pre_act));
                resumed_evt.insert("action".to_string(), Value::String("resume".to_string()));
                shared.emit(resumed_evt);
            }
        }

        let res = match activate_node(
            shared.clone(),
            node_id.clone(),
            frame.clone(),
            HashSet::new(),
            current.clone(),
        )
        .await
        {
            Ok(outcome) => outcome,
            Err(ExecError::Runtime(msg)) => {
                let has_failed = shared
                    .compiled
                    .output_edges
                    .get(&ref_key(&node_id, "failed"))
                    .map(|v| !v.is_empty())
                    .unwrap_or(false);
                if !has_failed {
                    return Err(ExecError::Runtime(msg));
                }
                shared.emit_log(
                    Some(&node_id),
                    None,
                    "error",
                    &format!("{}。转入失败分支", msg),
                );
                let mut outputs = Map::new();
                if indexed
                    .ports
                    .outputs
                    .iter()
                    .any(|p| p.id == "error" && p.port_type == "Text")
                {
                    outputs.insert("error".to_string(), Value::String(msg.clone()));
                }
                if let Ok(mut g) = frame.lock() {
                    g.caught_error = msg;
                }
                NodeOutcome {
                    outputs,
                    next: Some("failed".to_string()),
                    preview: None,
                }
            }
            Err(other) => return Err(other),
        };

        {
            let mut g = frame.lock().unwrap();
            g.outputs.insert(node_id.clone(), res.outputs);
            g.pure_cache.clear();
        }

        if let Some(next_pin) = res.next {
            follow_exit(shared, node_id, next_pin, frame, current).await?;
        }
        Ok(())
    })
}

pub async fn run_blueprint(
    doc: &BlueprintDoc,
    registry: Arc<CoreRegistry>,
    options: RunOptions,
) -> Result<RunResult, ExecError> {
    let mut direct_subgraph_entry = false;
    let active_subgraph = if let Some(sg_id) = options
        .node_run
        .as_ref()
        .and_then(|nr| nr.subgraph_id.as_deref())
        .filter(|s| !s.is_empty())
    {
        Some(
            doc.subgraphs
                .iter()
                .find(|s| s.id == sg_id)
                .cloned()
                .ok_or_else(|| ExecError::Runtime(format!("找不到子蓝图：{}", sg_id)))?,
        )
    } else if let Some(target) = options
        .entry_subgraph
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if options.node_run.is_some() {
            return Err(ExecError::Runtime(
                "entry_subgraph (--fn) 不能与单节点运行 (node_run) 同时指定".to_string(),
            ));
        }
        let found = doc
            .subgraphs
            .iter()
            .find(|s| s.id == target)
            .or_else(|| doc.subgraphs.iter().find(|s| s.name == target))
            .cloned()
            .ok_or_else(|| {
                let avail: Vec<String> = doc
                    .subgraphs
                    .iter()
                    .map(|s| {
                        if s.name.is_empty() || s.name == s.id {
                            s.id.clone()
                        } else {
                            format!("{} ({})", s.id, s.name)
                        }
                    })
                    .collect();
                if avail.is_empty() {
                    ExecError::Runtime(format!(
                        "找不到子蓝图「{}」：当前蓝图未定义任何子蓝图",
                        target
                    ))
                } else {
                    ExecError::Runtime(format!(
                        "找不到子蓝图「{}」；可用子蓝图：{}",
                        target,
                        avail.join(", ")
                    ))
                }
            })?;
        direct_subgraph_entry = true;
        Some(found)
    } else {
        None
    };

    let target_doc = if let Some(ref sg) = active_subgraph {
        BlueprintDoc {
            format_version: doc.format_version,
            name: sg.name.clone(),
            description: sg.description.clone(),
            demo: doc.demo,
            locked: doc.locked,
            nodes: sg.nodes.clone(),
            edges: sg.edges.clone(),
            variables: sg.variables.clone(),
            comments: sg.comments.clone(),
            subgraphs: doc.subgraphs.clone(),
            inputs: sg.inputs.clone(),
            outputs: sg.outputs.clone(),
            plugins: doc.plugins.clone(),
            extra: Map::new(),
        }
    } else {
        doc.clone()
    };

    let compiled = compile_document(
        &target_doc,
        &registry.specs,
        CompileOptions {
            allow_missing_plugins: false,
            active_subgraph: active_subgraph.as_ref(),
            extra_types: Some(&registry.custom_types),
        },
    )
    .map_err(ExecError::Runtime)?;

    let mut vars = HashMap::new();
    for (id, v) in &compiled.variables {
        vars.insert(id.clone(), v.default_value.clone());
    }

    let mut replay_target_id: Option<String> = None;
    let mut replay_inputs: HashMap<String, Vec<Value>> = HashMap::new();
    let mut replay_filter: Option<HashSet<usize>> = None;
    let mut preseeded_outputs: HashMap<String, Map<String, Value>> = HashMap::new();

    if let Some(ref nr) = options.node_run {
        let target = compiled
            .nodes
            .get(&nr.node_id)
            .ok_or_else(|| ExecError::Runtime(format!("找不到节点：{}", nr.node_id)))?;
        let downstream = nr.mode == "from";
        if downstream {
            let has_exec_out = target.ports.outputs.iter().any(|p| p.port_type == "Exec");
            if active_subgraph.is_some()
                || target.spec.entry
                || target.spec.mode == NodeMode::Pure
                || !has_exec_out
            {
                return Err(ExecError::Runtime(
                    "请选择主蓝图执行节点在循环或调用之外的历史执行".to_string(),
                ));
            }
        } else if target.spec.entry
            || target.spec.subgraph_role.is_some()
            || target.spec.mode == NodeMode::Control
        {
            return Err(ExecError::Runtime("该节点不支持单独运行".to_string()));
        }

        if let Some(ref snap) = nr.snapshot {
            if let Some(cont_outs) = snap
                .pointer("/continuation/outputs")
                .and_then(|v| v.as_array())
            {
                for item in cont_outs {
                    let Some(nid) = item.get("nodeId").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let Some(vals) = item.get("values").and_then(|v| v.as_object()) else {
                        continue;
                    };
                    if let Some(prod) = compiled.nodes.get(nid) {
                        let type_ok = item
                            .get("typeId")
                            .and_then(|v| v.as_str())
                            .map(|t| t == prod.node.type_id)
                            .unwrap_or(true);
                        if type_ok {
                            preseeded_outputs.insert(nid.to_string(), vals.clone());
                        }
                    }
                }
            }
            let saved_vars = if downstream {
                snap.pointer("/continuation/variables")
            } else {
                snap.get("variables")
            };
            if let Some(obj) = saved_vars.and_then(|v| v.as_object()) {
                for (vid, vval) in obj {
                    if vars.contains_key(vid) {
                        vars.insert(vid.clone(), vval.clone());
                    }
                }
            }
            if let Some(inputs_obj) = snap.get("inputs").and_then(|v| v.as_object()) {
                for (pin_id, val) in inputs_obj {
                    if let Some(arr) = val.as_array() {
                        replay_inputs.insert(pin_id.clone(), arr.clone());
                    }
                }
            }
        }
        if let Some(ref indices) = nr.only_indices {
            if !indices.is_empty() {
                replay_filter = Some(indices.iter().copied().collect());
            }
        }
        replay_target_id = Some(nr.node_id.clone());
    }

    let entry_id = if let Some(ref nr) = options.node_run {
        nr.node_id.clone()
    } else {
        resolve_entry_node(&compiled, direct_subgraph_entry, options.trigger_node_id.as_deref())
            .map_err(ExecError::Runtime)?
            .node
            .id
            .clone()
    };

    let initial_subgraph_inputs = if direct_subgraph_entry {
        options.workflow_inputs.clone()
    } else {
        Map::new()
    };

    let shared = Arc::new(SharedRunState {
        run_id: options.run_id.clone(),
        recent_blueprints: options.recent_blueprints,
        calls: CallChain {
            depth: options.depth,
            active: options.active_blueprints,
        },
        subgraph_depth: 0,
        subgraph_calls: Vec::new(),
        subgraph_id: active_subgraph.as_ref().map(|s| s.id.clone()),
        root_doc: doc.clone(),
        compiled,
        registry,
        workspace: options.workspace.or_else(|| std::env::current_dir().ok()),
        imported_files: options.imported_files,
        demo: options.demo,
        trigger_payload: options.trigger_payload,
        exec_env_allowlist: options.exec_env_allowlist,
        ai_providers: options.ai_providers,
        ai_agents: options.ai_agents,
        ai_skills: options.ai_skills,
        ai_mcp_servers: options.ai_mcp_servers,
        call_id: options.call_id,
        replay_target_id,
        replay_inputs,
        replay_filter,
        pinned_outputs: options.pinned_outputs,
        workflow_inputs: options.workflow_inputs,
        workflow_outputs: Mutex::new(Map::new()),
        subgraph_inputs: initial_subgraph_inputs,
        subgraph_outputs: Mutex::new(Map::new()),
        variables: Mutex::new(vars),
        var_revision: AtomicU64::new(0),
        sequence: AtomicU64::new(0),
        steps_counter: AtomicUsize::new(0),
        step_pause_pending: AtomicBool::new(false),
        visits: Mutex::new(HashMap::new()),
        failures: Mutex::new(Vec::new()),
        cancel: options.cancel,
        on_event: options.on_event,
        pause_handler: options.pause_handler,
    });

    let single = options.node_run.as_ref().is_some_and(|nr| nr.mode != "from");
    shared.preflight(&entry_id, single)?;
    let root = ScopeData::root();
    if let Some(ref nr) = options.node_run {
        {
            let mut g = root.lock().unwrap();
            if active_subgraph.is_none() {
                for (nid, indexed) in &shared.compiled.nodes {
                    if nid == &nr.node_id {
                        continue;
                    }
                    if let Some((pinned_vals, _)) = shared.resolve_pinned(indexed) {
                        g.outputs.insert(nid.clone(), pinned_vals);
                    }
                }
            }
            for (nid, vals) in preseeded_outputs {
                g.outputs.entry(nid).or_insert(vals);
            }
        }
        if nr.mode == "from" {
            execute_node(shared.clone(), entry_id, root, HashSet::new()).await?;
        } else {
            let _ = activate_node(shared.clone(), entry_id, root, HashSet::new(), HashSet::new())
                .await?;
        }
    } else {
        execute_node(shared.clone(), entry_id, root, HashSet::new()).await?;
    }

    let failures = shared.failures.lock().unwrap().clone();
    let workflow_outputs = if direct_subgraph_entry {
        shared.subgraph_outputs.lock().unwrap().clone()
    } else {
        shared.workflow_outputs.lock().unwrap().clone()
    };
    Ok(RunResult {
        run_id: options.run_id,
        failures,
        workflow_outputs,
    })
}
