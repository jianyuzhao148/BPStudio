use super::*;
use crate::compiler::{compile_document, resolve_entry_node, CompileOptions, IndexedNode};
use crate::security::resolve_workspace_io_path;
use crate::storage::atomic_write_string;
use crate::types::{ref_key, BlueprintDoc, PinRef, SubgraphDef};
use crate::workspace_diff::{
    capture_workspace_snapshot, diff_workspace_snapshot, workspace_diff_to_trace_data,
    WorkspaceSnapshot,
};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use uuid::Uuid;

pub struct NodeContext<'a> {
    pub(super) shared: Arc<SharedRunState>,
    pub indexed: &'a IndexedNode,
    pub(super) frame: Arc<Mutex<ScopeData>>,
    pub(super) pure_stack: HashSet<String>,
    pub(super) active_exec: HashSet<String>,
    pub activation_id: String,
    pub(super) started: Instant,
    pub(super) trace_seq: AtomicUsize,
    pub(super) captured_inputs: Mutex<HashMap<String, Vec<Value>>>,
    pub(crate) blueprint_targets: Vec<(PathBuf, BlueprintDoc)>,
    pub(crate) review_submitted: bool,
    pub(crate) result_image: Option<Value>,
    pub(super) batch_failures: Mutex<Option<Vec<usize>>>,
    pub(super) step_states: Vec<Map<String, Value>>,
    pub(super) active_step: i64,
    pub(super) complete_steps: usize,
    pub(super) visit: usize,
}

impl<'a> NodeContext<'a> {
    pub fn document_name(&self) -> &str {
        &self.shared.root_doc.name
    }

    pub fn document(&self) -> &BlueprintDoc {
        &self.shared.root_doc
    }

    pub fn active_subgraph(&self) -> Option<&SubgraphDef> {
        self.shared
            .subgraph_id
            .as_deref()
            .and_then(|id| self.shared.compiled.subgraphs.get(id))
    }

    pub fn config_value(&self, key: &str) -> Option<Value> {
        self.indexed
            .node
            .config
            .get(key)
            .cloned()
            .or_else(|| self.indexed.spec.defaults.get(key).cloned())
    }

    pub fn is_demo(&self) -> bool {
        self.shared.demo
    }

    pub fn cancel_token(&self) -> CancelToken {
        self.shared.cancel.clone()
    }

    pub fn workspace_path(&self) -> Option<PathBuf> {
        self.shared.workspace.clone()
    }

    pub fn exec_env_allowlist(&self) -> &[String] {
        &self.shared.exec_env_allowlist
    }

    pub fn ai_provider(&self, id: &str) -> Option<&AiProviderConfig> {
        self.shared.ai_providers.get(id)
    }

    /// Static call sites identify an instance even when a definition is reused.
    pub fn subgraph_calls(&self) -> &[(String, String)] {
        &self.shared.subgraph_calls
    }

    pub fn ai_agent(&self, id: &str) -> Option<&AiAgentProfile> {
        self.shared.ai_agents.get(id)
    }

    pub fn has_output_edge(&self, pin_id: &str) -> bool {
        let key = ref_key(&self.indexed.node.id, pin_id);
        self.shared
            .compiled
            .output_edges
            .get(&key)
            .map(|v| !v.is_empty())
            .unwrap_or(false)
    }

    pub fn port_type(&self, side: &str, pin_id: &str) -> Option<String> {
        let list = if side == "in" {
            &self.indexed.ports.inputs
        } else {
            &self.indexed.ports.outputs
        };
        list.iter()
            .find(|p| p.id == pin_id)
            .map(|p| p.port_type.clone())
    }

    pub fn log(&self, message: &str, level: &str) {
        self.shared
            .emit_log(Some(&self.indexed.node.id), Some(&self.activation_id), level, message);
    }

    pub fn trace(
        &self,
        kind: &str,
        title: &str,
        status: Option<&str>,
        summary: Option<&str>,
        detail: Option<&str>,
        data: Option<Value>,
    ) {
        self.trace_with_turn(kind, title, status, None, summary, detail, data);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn trace_with_turn(
        &self,
        kind: &str,
        title: &str,
        status: Option<&str>,
        turn: Option<u64>,
        summary: Option<&str>,
        detail: Option<&str>,
        data: Option<Value>,
    ) {
        let prev = self.trace_seq.load(Ordering::SeqCst);
        if prev >= MAX_TRACE_EVENTS {
            return;
        }
        let seq = self.trace_seq.fetch_add(1, Ordering::SeqCst) + 1;
        if seq > MAX_TRACE_EVENTS {
            return;
        }
        let norm_kind = match kind {
            "input" | "turn" | "reasoning" | "tool" | "message" | "file" | "output" | "error"
            | "info" => kind,
            _ => "info",
        };
        let mut entry = Map::new();
        entry.insert(
            "id".to_string(),
            Value::String(format!("{}-t{}", self.activation_id, seq)),
        );
        entry.insert("seq".to_string(), json!(seq));
        entry.insert("ts".to_string(), json!(now_epoch_ms()));
        entry.insert(
            "elapsedMs".to_string(),
            json!(self.started.elapsed().as_millis() as u64),
        );
        entry.insert("kind".to_string(), Value::String(norm_kind.to_string()));
        let clipped_title: String = title.chars().take(160).collect();
        entry.insert("title".to_string(), Value::String(clipped_title));
        if let Some(st) = status {
            if matches!(st, "running" | "completed" | "failed") {
                entry.insert("status".to_string(), Value::String(st.to_string()));
            }
        }
        if let Some(t) = turn {
            entry.insert("turn".to_string(), json!(t));
        }
        if let Some(sum) = summary {
            if !sum.is_empty() {
                let clipped_sum: String = sum.chars().take(320).collect();
                entry.insert("summary".to_string(), Value::String(clipped_sum));
            }
        }
        if let Some(det) = detail {
            if !det.is_empty() {
                let (trimmed, _, _) = trim_trace_text(det, MAX_TRACE_TEXT);
                entry.insert("detail".to_string(), Value::String(trimmed));
            }
        }
        if let Some(d) = data {
            entry.insert("data".to_string(), sanitize_trace_data(&d, 0));
        }
        let loop_path = self
            .frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        self.shared.emit_node_trace(
            &self.indexed.node.id,
            &self.activation_id,
            &loop_path,
            Value::Object(entry),
        );
    }

    pub fn trace_count(&self) -> usize {
        self.trace_seq.load(Ordering::SeqCst).min(MAX_TRACE_EVENTS)
    }

    pub fn replay_filter(&self) -> Option<HashSet<usize>> {
        if self.shared.replay_target_id.as_deref() == Some(self.indexed.node.id.as_str()) {
            self.shared.replay_filter.clone()
        } else {
            None
        }
    }

    pub fn set_batch_failures(&self, failed_indices: Vec<usize>) {
        if let Ok(mut g) = self.batch_failures.lock() {
            if failed_indices.is_empty() {
                *g = None;
            } else {
                *g = Some(failed_indices);
            }
        }
    }

    pub fn report_step(&mut self, detail: String) {
        if self.active_step >= 0 {
            let idx = self.active_step as usize;
            if let Some(st) = self.step_states.get_mut(idx) {
                st.insert("detail".to_string(), Value::String(detail));
                self.emit_progress("running");
            }
        }
    }

    pub async fn run_foreach_batch(
        &mut self,
        exit_pin: &str,
        work_items: Vec<(usize, Value)>,
        concurrency: usize,
        continue_on_error: bool,
        state_box: LoopStateBox,
        is_filtered: bool,
    ) -> Result<(Vec<(usize, Value, String)>, Vec<Value>), ExecError> {
        self.shared.cancel.check()?;
        let total = work_items.len();
        if total == 0 {
            self.report_step("无需处理的项目".to_string());
            return Ok((Vec::new(), Vec::new()));
        }
        let workers = concurrency.clamp(1, 16).min(total);
        let work = Arc::new(work_items);
        let cursor = Arc::new(AtomicUsize::new(0));
        let finished = Arc::new(AtomicUsize::new(0));
        let broke = Arc::new(AtomicBool::new(false));
        let batch_cancel = CancelToken::new();
        let fatal_error: Arc<Mutex<Option<ExecError>>> = Arc::new(Mutex::new(None));
        let failures: Arc<Mutex<Vec<(usize, Value, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let collected: Arc<Mutex<Vec<(usize, Value)>>> = Arc::new(Mutex::new(Vec::new()));

        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            let shared = self.shared.clone();
            let frame = self.frame.clone();
            let active_exec = self.active_exec.clone();
            let node_id = self.indexed.node.id.clone();
            let activation_id = self.activation_id.clone();
            let exit_pin_s = exit_pin.to_string();
            let work_c = work.clone();
            let cursor_c = cursor.clone();
            let finished_c = finished.clone();
            let broke_c = broke.clone();
            let batch_cancel_c = batch_cancel.clone();
            let fatal_c = fatal_error.clone();
            let failures_c = failures.clone();
            let collected_c = collected.clone();
            let state_c = state_box.clone();

            handles.push(tokio::spawn(async move {
                loop {
                    if shared.cancel.is_cancelled()
                        || batch_cancel_c.is_cancelled()
                        || broke_c.load(Ordering::SeqCst)
                    {
                        break;
                    }
                    let pos = cursor_c.fetch_add(1, Ordering::SeqCst);
                    if pos >= work_c.len() {
                        break;
                    }
                    let (idx, ref item) = work_c[pos];
                    let mut iter_out = Map::new();
                    iter_out.insert("item".to_string(), item.clone());
                    iter_out.insert("index".to_string(), json!(idx));
                    if state_c.tracks() {
                        iter_out.insert("state".to_string(), state_c.get());
                    }
                    let mut lp = frame
                        .lock()
                        .map(|g| g.loop_path.clone())
                        .unwrap_or_default();
                    lp.push(json!({ "nodeId": node_id, "index": idx }));
                    let slot = Arc::new(Mutex::new(None));
                    let child = ScopeData::child_with_result(
                        frame.clone(),
                        lp.clone(),
                        Some(state_c.clone()),
                        Some(slot.clone()),
                    );
                    child
                        .lock()
                        .unwrap()
                        .outputs
                        .insert(node_id.clone(), iter_out);

                    let res = tokio::select! {
                        r = follow_exit(
                            shared.clone(),
                            node_id.clone(),
                            exit_pin_s.clone(),
                            child,
                            active_exec.clone(),
                        ) => r,
                        _ = batch_cancel_c.cancelled() => Err(ExecError::Cancelled),
                    };
                    finished_c.fetch_add(1, Ordering::SeqCst);
                    match res {
                        Ok(()) => {
                            if let Ok(mut sg) = slot.lock() {
                                if let Some(val) = sg.take() {
                                    if let Ok(mut cg) = collected_c.lock() {
                                        cg.push((idx, val));
                                    }
                                }
                            }
                        }
                        Err(ExecError::LoopBreak) => {
                            broke_c.store(true, Ordering::SeqCst);
                            break;
                        }
                        Err(ExecError::Cancelled) => {
                            break;
                        }
                        Err(ExecError::Runtime(msg)) => {
                            if continue_on_error {
                                shared.emit_log(
                                    Some(&node_id),
                                    Some(&activation_id),
                                    "warn",
                                    &format!("ForEach 第 {} 项失败（已隔离继续）：{}", idx + 1, msg),
                                );
                                shared.emit_node_trace(
                                    &node_id,
                                    &activation_id,
                                    &lp,
                                    json!({
                                        "id": format!("{}-err-{}", activation_id, idx),
                                        "seq": idx + 1,
                                        "ts": now_epoch_ms(),
                                        "elapsedMs": 0,
                                        "kind": "error",
                                        "status": "failed",
                                        "title": format!("第 {} 项失败", idx + 1),
                                        "summary": msg.chars().take(120).collect::<String>(),
                                        "detail": trim_trace_text(&msg, MAX_TRACE_TEXT).0,
                                        "data": { "index": idx },
                                    }),
                                );
                                if let Ok(mut fg) = failures_c.lock() {
                                    fg.push((idx, item.clone(), msg));
                                }
                            } else {
                                if let Ok(mut fe) = fatal_c.lock() {
                                    if fe.is_none() {
                                        *fe = Some(ExecError::Runtime(msg));
                                    }
                                }
                                batch_cancel_c.cancel();
                                break;
                            }
                        }
                    }
                }
            }));
        }

        for h in handles {
            let _ = h.await;
        }
        self.shared.cancel.check()?;
        if let Ok(mut fe) = fatal_error.lock() {
            if let Some(err) = fe.take() {
                return Err(err);
            }
        }
        let mut out = failures
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        out.sort_by_key(|(idx, _, _)| *idx);
        let done_count = finished.load(Ordering::SeqCst);
        let mut msg = format!(
            "{}{} / {} 项",
            if is_filtered { "仅重跑失败项 · " } else { "" },
            done_count,
            total
        );
        if workers > 1 {
            msg.push_str(&format!(" · {} 并发", workers));
        }
        if !out.is_empty() {
            msg.push_str(&format!(" · 失败 {}", out.len()));
        }
        self.report_step(msg);
        let mut results_pairs = collected.lock().map(|g| g.clone()).unwrap_or_default();
        results_pairs.sort_by_key(|(idx, _)| *idx);
        let results: Vec<Value> = results_pairs.into_iter().map(|(_, v)| v).collect();
        Ok((out, results))
    }

    pub fn snapshot_workspace(&self) -> Option<WorkspaceSnapshot> {
        self.snapshot_dir(self.shared.workspace.as_deref())
    }

    pub fn snapshot_dir(&self, dir: Option<&std::path::Path>) -> Option<WorkspaceSnapshot> {
        if self.shared.demo {
            return None;
        }
        let ws = dir?;
        Some(capture_workspace_snapshot(ws))
    }

    pub fn emit_workspace_diff(&self, before: Option<WorkspaceSnapshot>) {
        let Some(snap) = before else {
            return;
        };
        if let WorkspaceSnapshot::Skipped { reason } = &snap {
            self.trace(
                "info",
                "跳过工作区变更追踪",
                Some("completed"),
                Some(reason),
                None,
                None,
            );
            return;
        }
        let Some(diff) = diff_workspace_snapshot(&snap) else {
            return;
        };
        let title = format!("工作区文件变更 ({})", diff.changes.len());
        let detail_opt = if diff.diff_text.is_empty() {
            None
        } else {
            Some(diff.diff_text.as_str())
        };
        self.trace(
            "file",
            &title,
            Some("completed"),
            Some(&diff.summary),
            detail_opt,
            Some(workspace_diff_to_trace_data(&diff)),
        );
    }

    pub fn get_variable(&self, var_id: &str) -> Result<Value, ExecError> {
        let guard = self.shared.variables.lock().unwrap();
        guard
            .get(var_id)
            .cloned()
            .ok_or_else(|| ExecError::Runtime(format!("找不到变量：{}", var_id)))
    }

    pub fn set_variable(&self, var_id: &str, val: Value) -> Result<(), ExecError> {
        let mut guard = self.shared.variables.lock().unwrap();
        if !guard.contains_key(var_id) {
            return Err(ExecError::Runtime(format!("找不到变量：{}", var_id)));
        }
        guard.insert(var_id.to_string(), val);
        self.shared.var_revision.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    pub fn set_loop_state(&self, val: Value) -> Result<(), ExecError> {
        let state_box = self
            .frame
            .lock()
            .ok()
            .and_then(|g| g.loop_state.clone())
            .ok_or_else(|| ExecError::Runtime("「更新循环状态」只能在循环体内执行".to_string()))?;
        state_box.set(val);
        self.shared.var_revision.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    pub fn set_branch_result(&self, val: Value) -> Result<(), ExecError> {
        let mut cursor = Some(self.frame.clone());
        while let Some(scope_arc) = cursor {
            let (slot, next_parent) = {
                let g = scope_arc.lock().unwrap();
                (g.result_slot.clone(), g.parent.clone())
            };
            if let Some(slot) = slot {
                if let Ok(mut sg) = slot.lock() {
                    *sg = Some(val);
                }
                return Ok(());
            }
            cursor = next_parent;
        }
        Err(ExecError::Runtime(
            "返回值输出只能在循环（forEach/forRange）、并行（parallel）或重试（retry）体内使用"
                .to_string(),
        ))
    }

    pub fn get_caught_error(&self) -> String {
        self.frame
            .lock()
            .map(|g| g.caught_error.clone())
            .unwrap_or_default()
    }

    pub fn workflow_inputs(&self) -> Map<String, Value> {
        self.shared.workflow_inputs.clone()
    }

    pub fn ai_skills(&self) -> &HashMap<String, SkillConfig> {
        &self.shared.ai_skills
    }

    pub fn ai_mcp_servers(&self) -> &HashMap<String, McpServerConfig> {
        &self.shared.ai_mcp_servers
    }

    pub fn ai_providers_map(&self) -> &HashMap<String, AiProviderConfig> {
        &self.shared.ai_providers
    }

    pub fn ai_agents_map(&self) -> &HashMap<String, AiAgentProfile> {
        &self.shared.ai_agents
    }

    pub fn has_pause_handler(&self) -> bool {
        self.shared.pause_handler.is_some()
    }

    pub fn pause_handler(&self) -> Option<PauseHandler> {
        self.shared.pause_handler.clone()
    }

    pub fn registry_arc(&self) -> Arc<CoreRegistry> {
        self.shared.registry.clone()
    }

    pub fn on_event_sink(&self) -> EventSink {
        self.shared.on_event.clone()
    }

    pub fn emit_raw_event(&self, payload: Map<String, Value>) {
        self.shared.emit(payload);
    }

    pub fn run_id(&self) -> &str {
        &self.shared.run_id
    }

    pub(crate) fn recent_source(&self) -> Option<RecentBlueprintSource> {
        self.shared.recent_blueprints.clone()
    }

    pub fn depth(&self) -> usize {
        self.shared.calls.depth
    }

    pub(crate) fn call_chain(&self) -> &CallChain {
        &self.shared.calls
    }

    pub fn call_id(&self) -> Option<&str> {
        self.shared.call_id.as_deref()
    }

    pub fn subgraph_id(&self) -> Option<&str> {
        self.shared.subgraph_id.as_deref()
    }

    pub fn active_blueprints(&self) -> &HashSet<PathBuf> {
        &self.shared.calls.active
    }

    pub fn set_workflow_outputs(&self, outputs: Map<String, Value>) {
        if let Ok(mut g) = self.shared.workflow_outputs.lock() {
            *g = outputs;
        }
    }

    pub fn subgraph_inputs(&self) -> Map<String, Value> {
        self.shared.subgraph_inputs.clone()
    }

    pub fn set_subgraph_outputs(&self, outputs: Map<String, Value>) {
        if let Ok(mut g) = self.shared.subgraph_outputs.lock() {
            *g = outputs;
        }
    }

    pub(super) fn emit_progress(&self, phase: &str) {
        let loop_path = self
            .frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        self.shared.emit_node_state(
            &self.indexed.node.id,
            &self.activation_id,
            &loop_path,
            json!({
                "phase": phase,
                "active": self.active_step,
                "complete": self.complete_steps,
                "visit": self.visit,
                "steps": self.step_states,
            }),
        );
    }

    pub fn begin_step(&mut self, step_id: &str) {
        if let Some(pos) = self
            .step_states
            .iter()
            .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(step_id))
        {
            self.active_step = pos as i64;
            self.step_states[pos].insert("phase".to_string(), Value::String("running".to_string()));
            self.emit_progress("running");
        }
    }

    pub fn set_step_detail(&mut self, step_id: &str, detail: String) {
        if let Some(pos) = self
            .step_states
            .iter()
            .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(step_id))
        {
            self.step_states[pos].insert("detail".to_string(), Value::String(detail));
            self.emit_progress("running");
        }
    }

    pub fn finish_step(&mut self, step_id: &str, detail: Option<String>) {
        if let Some(pos) = self
            .step_states
            .iter()
            .position(|s| s.get("id").and_then(|v| v.as_str()) == Some(step_id))
        {
            self.step_states[pos].insert("phase".to_string(), Value::String("completed".to_string()));
            if let Some(d) = detail {
                self.step_states[pos].insert("detail".to_string(), Value::String(d));
            }
            self.complete_steps = self
                .step_states
                .iter()
                .filter(|s| s.get("phase").and_then(|v| v.as_str()) == Some("completed"))
                .count();
            self.emit_progress("running");
        }
    }

    pub async fn sleep(&self, ms: u64) -> Result<(), ExecError> {
        self.shared.cancel.check()?;
        if ms == 0 {
            return Ok(());
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(ms)) => Ok(()),
            _ = self.shared.cancel.cancelled() => Err(ExecError::Cancelled),
        }
    }

    pub(crate) async fn write_target(&self) -> Result<String, ExecError> {
        self.resolved_file_target().await.map(|(raw, _)| raw)
    }

    /// Keep the configured spelling for node output pins. Directory operations
    /// must use the resolved path, including cancellation of missing components.
    pub(crate) async fn resolved_file_target(&self) -> Result<(String, PathBuf), ExecError> {
        let key = crate::file_targets::input(&self.indexed.node.type_id)
            .ok_or_else(|| ExecError::Runtime("未声明文件操作目标".into()))?;
        let value = self.read_input(key).await?;
        let raw = crate::file_targets::parse(value.as_ref())
            .map_err(|message| ExecError::Runtime(message.into()))?;
        let resolved = crate::file_targets::resolve(
            &self.indexed.node.type_id, raw, self.shared.workspace.as_deref(),
        ).map_err(ExecError::Runtime)?;
        Ok((raw.to_owned(), resolved))
    }

    pub async fn read_input(&self, pin_id: &str) -> Result<Option<Value>, ExecError> {
        self.shared.cancel.check()?;
        let port = self
            .indexed
            .ports
            .inputs
            .iter()
            .find(|p| p.id == pin_id && p.port_type != "Exec")
            .ok_or_else(|| {
                ExecError::Runtime(format!("缺少数据输入：{}.{}", self.indexed.spec.label, pin_id))
            })?;

        let key = ref_key(&self.indexed.node.id, pin_id);
        let sources = self
            .shared
            .compiled
            .input_edges
            .get(&key)
            .cloned()
            .unwrap_or_default();

        if self.shared.replay_target_id.as_deref() == Some(self.indexed.node.id.as_str()) {
            if let Some(cached_vals) = self.shared.replay_inputs.get(pin_id) {
                if let Ok(mut g) = self.captured_inputs.lock() {
                    g.insert(pin_id.to_string(), cached_vals.clone());
                }
                if port.multiple.unwrap_or(false) {
                    return Ok(Some(Value::Array(cached_vals.clone())));
                }
                return Ok(cached_vals.first().cloned());
            }
        }

        if port.multiple.unwrap_or(false) {
            let mut vals = Vec::new();
            for src in &sources {
                if let Some(v) = self.read_from_source(src, pin_id).await? {
                    vals.push(v);
                }
            }
            if !sources.is_empty() {
                if let Ok(mut g) = self.captured_inputs.lock() {
                    g.insert(pin_id.to_string(), vals.clone());
                }
            }
            return Ok(Some(Value::Array(vals)));
        }

        if let Some(src) = sources.first() {
            let val = self.read_from_source(src, pin_id).await?;
            if let Some(ref v) = val {
                if let Ok(mut g) = self.captured_inputs.lock() {
                    g.insert(pin_id.to_string(), vec![v.clone()]);
                }
            }
            return Ok(val);
        }

        Ok(self.config_value(pin_id))
    }

    async fn read_from_source(
        &self,
        source: &PinRef,
        target_pin_id: &str,
    ) -> Result<Option<Value>, ExecError> {
        let producer = self
            .shared
            .compiled
            .nodes
            .get(&source.node_id)
            .ok_or_else(|| ExecError::Runtime(format!("找不到上游节点：{}", source.node_id)))?;

        let value = if producer.spec.mode == NodeMode::Pure {
            let rev = self.shared.var_revision.load(Ordering::SeqCst);
            let cached = self.frame.lock().ok().and_then(|g| {
                g.pure_cache
                    .get(&source.node_id)
                    .filter(|(r, _)| *r == rev)
                    .map(|(_, out)| out.clone())
            });
            let outputs = if let Some(out) = cached {
                out
            } else {
                let res = activate_node(
                    self.shared.clone(),
                    source.node_id.clone(),
                    self.frame.clone(),
                    self.pure_stack.clone(),
                    self.active_exec.clone(),
                )
                .await?;
                if let Ok(mut g) = self.frame.lock() {
                    g.pure_cache
                        .insert(source.node_id.clone(), (rev, res.outputs.clone()));
                }
                res.outputs
            };
            outputs.get(&source.pin_id).cloned()
        } else {
            let mut cursor = Some(self.frame.clone());
            let mut found = None;
            while let Some(scope_arc) = cursor {
                let (hit, next_parent) = {
                    let g = scope_arc.lock().unwrap();
                    let h = g
                        .outputs
                        .get(&source.node_id)
                        .and_then(|m| m.get(&source.pin_id).cloned());
                    (h, g.parent.clone())
                };
                if hit.is_some() {
                    found = hit;
                    break;
                }
                cursor = next_parent;
            }
            found
        };

        if let Some(ref val) = value {
            let loop_path = self
                .frame
                .lock()
                .map(|g| g.loop_path.clone())
                .unwrap_or_default();
            self.shared.emit_edge(
                "data",
                source,
                &PinRef {
                    node_id: self.indexed.node.id.clone(),
                    pin_id: target_pin_id.to_string(),
                },
                Some(preview_value(val)),
                &loop_path,
            );
        }
        Ok(value)
    }

    pub async fn dispatch_branch(&self, exit_pin: &str) -> Result<(), ExecError> {
        follow_exit(
            self.shared.clone(),
            self.indexed.node.id.clone(),
            exit_pin.to_string(),
            self.frame.clone(),
            self.active_exec.clone(),
        )
        .await
    }

    pub async fn run_loop_iteration(
        &self,
        exit_pin: &str,
        index: i64,
        iter_outputs: Map<String, Value>,
        state_box: LoopStateBox,
    ) -> Result<(bool, Option<Value>), ExecError> {
        self.shared.cancel.check()?;
        let mut lp = self
            .frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        lp.push(json!({ "nodeId": self.indexed.node.id, "index": index }));
        let slot = Arc::new(Mutex::new(None));
        let child = ScopeData::child_with_result(
            self.frame.clone(),
            lp,
            Some(state_box),
            Some(slot.clone()),
        );
        child
            .lock()
            .unwrap()
            .outputs
            .insert(self.indexed.node.id.clone(), iter_outputs);

        match follow_exit(
            self.shared.clone(),
            self.indexed.node.id.clone(),
            exit_pin.to_string(),
            child,
            self.active_exec.clone(),
        )
        .await
        {
            Ok(()) => {
                let val = slot.lock().ok().and_then(|mut g| g.take());
                Ok((true, val))
            }
            Err(ExecError::LoopBreak) => {
                let val = slot.lock().ok().and_then(|mut g| g.take());
                Ok((false, val))
            }
            Err(e) => Err(e),
        }
    }

    pub async fn run_parallel(
        &self,
        exits: Vec<String>,
        fail_fast: bool,
    ) -> Result<ParallelOutcome, ExecError> {
        let mut set = tokio::task::JoinSet::new();
        for exit in exits {
            let shared = self.shared.clone();
            let node_id = self.indexed.node.id.clone();
            let lp = self
                .frame
                .lock()
                .map(|g| g.loop_path.clone())
                .unwrap_or_default();
            let slot = Arc::new(Mutex::new(None));
            let child =
                ScopeData::child_with_result(self.frame.clone(), lp, None, Some(slot.clone()));
            let active = self.active_exec.clone();
            set.spawn(async move {
                let res = follow_exit(shared, node_id, exit.clone(), child, active).await;
                let val = slot.lock().ok().and_then(|mut g| g.take()).unwrap_or(Value::Null);
                (exit, res, val)
            });
        }

        let mut errors = Vec::new();
        let mut results = Vec::new();
        while let Some(joined) = set.join_next().await {
            match joined {
                Ok((exit, Ok(()), val)) => {
                    results.push((exit, val));
                }
                Ok((_, Err(ExecError::Cancelled), _)) => {
                    set.abort_all();
                    return Err(ExecError::Cancelled);
                }
                Ok((exit, Err(e), _)) => {
                    errors.push((exit, e.message()));
                    if fail_fast {
                        set.abort_all();
                        return Ok(ParallelOutcome {
                            ok: false,
                            errors,
                            results: Vec::new(),
                        });
                    }
                }
                Err(join_err) => {
                    errors.push(("parallel".to_string(), join_err.to_string()));
                    if fail_fast {
                        set.abort_all();
                        return Ok(ParallelOutcome {
                            ok: false,
                            errors,
                            results: Vec::new(),
                        });
                    }
                }
            }
        }
        Ok(ParallelOutcome {
            ok: errors.is_empty(),
            errors,
            results,
        })
    }

    pub async fn try_branch(
        &self,
        exit_pin: &str,
        attempt: i64,
        iter_outputs: Map<String, Value>,
    ) -> Result<Result<Option<Value>, String>, ExecError> {
        self.shared.cancel.check()?;
        let mut lp = self
            .frame
            .lock()
            .map(|g| g.loop_path.clone())
            .unwrap_or_default();
        lp.push(json!({ "nodeId": self.indexed.node.id, "index": attempt }));
        let slot = Arc::new(Mutex::new(None));
        let child = ScopeData::child_with_result(self.frame.clone(), lp, None, Some(slot.clone()));
        child
            .lock()
            .unwrap()
            .outputs
            .insert(self.indexed.node.id.clone(), iter_outputs);

        match follow_exit(
            self.shared.clone(),
            self.indexed.node.id.clone(),
            exit_pin.to_string(),
            child,
            self.active_exec.clone(),
        )
        .await
        {
            Ok(()) => {
                let val = slot.lock().ok().and_then(|mut g| g.take());
                Ok(Ok(val))
            }
            Err(ExecError::Cancelled) => Err(ExecError::Cancelled),
            Err(ExecError::LoopBreak) => Err(ExecError::LoopBreak),
            Err(ExecError::Runtime(msg)) => Ok(Err(msg)),
        }
    }

    pub async fn run_subgraph(
        &self,
        subgraph_id: &str,
        inputs: Map<String, Value>,
    ) -> Result<Map<String, Value>, ExecError> {
        let subgraph_depth = crate::subgraphs::next_depth(self.shared.subgraph_depth)
            .map_err(ExecError::Runtime)?;
        let sg = self
            .shared
            .compiled
            .subgraphs
            .get(subgraph_id)
            .cloned()
            .ok_or_else(|| ExecError::Runtime(format!("找不到子蓝图：{}", subgraph_id)))?;
        let compiled_sg = compile_document(
            &self.shared.root_doc,
            &self.shared.registry.specs,
            CompileOptions {
                allow_missing_plugins: false,
                active_subgraph: Some(&sg),
                extra_types: Some(&self.shared.registry.custom_types),
            },
        )
        .map_err(ExecError::Runtime)?;

        let mut vars = HashMap::new();
        for (id, v) in &compiled_sg.variables {
            vars.insert(id.clone(), v.default_value.clone());
        }

        let mut subgraph_calls = self.shared.subgraph_calls.clone();
        subgraph_calls.push((self.indexed.node.id.clone(), sg.id.clone()));
        let sg_shared = Arc::new(SharedRunState {
            run_id: self.shared.run_id.clone(),
            recent_blueprints: self.shared.recent_blueprints.clone(),
            calls: self.shared.calls.clone(),
            subgraph_depth,
            subgraph_calls,
            subgraph_id: Some(sg.id.clone()),
            root_doc: self.shared.root_doc.clone(),
            compiled: compiled_sg,
            registry: self.shared.registry.clone(),
            workspace: self.shared.workspace.clone(),
            imported_files: self.shared.imported_files.clone(),
            demo: self.shared.demo,
            trigger_payload: self.shared.trigger_payload.clone(),
            exec_env_allowlist: self.shared.exec_env_allowlist.clone(),
            ai_providers: self.shared.ai_providers.clone(),
            ai_agents: self.shared.ai_agents.clone(),
            ai_skills: self.shared.ai_skills.clone(),
            ai_mcp_servers: self.shared.ai_mcp_servers.clone(),
            call_id: self.shared.call_id.clone(),
            replay_target_id: None,
            replay_inputs: HashMap::new(),
            replay_filter: None,
            pinned_outputs: self.shared.pinned_outputs.clone(),
            workflow_inputs: Map::new(),
            workflow_outputs: Mutex::new(Map::new()),
            subgraph_inputs: inputs,
            subgraph_outputs: Mutex::new(Map::new()),
            variables: Mutex::new(vars),
            var_revision: AtomicU64::new(0),
            sequence: AtomicU64::new(self.shared.sequence.load(Ordering::SeqCst)),
            steps_counter: AtomicUsize::new(0),
            step_pause_pending: AtomicBool::new(false),
            visits: Mutex::new(HashMap::new()),
            failures: Mutex::new(Vec::new()),
            cancel: self.shared.cancel.clone(),
            on_event: self.shared.on_event.clone(),
            pause_handler: self.shared.pause_handler.clone(),
        });

        let entry = resolve_entry_node(&sg_shared.compiled, true, None)
            .map_err(ExecError::Runtime)?
            .node
            .id
            .clone();
        sg_shared.preflight(&entry, false)?;
        let root_scope = ScopeData::root();
        execute_node(sg_shared.clone(), entry, root_scope, HashSet::new()).await?;
        let out = sg_shared.subgraph_outputs.lock().unwrap().clone();
        Ok(out)
    }

    pub async fn pause(&mut self, mut req: PauseRequest) -> Result<ResumeDecision, ExecError> {
        self.shared.cancel.check()?;
        let handler = self.shared.pause_handler.clone().ok_or_else(|| {
            ExecError::Runtime(format!(
                "流程在「{}」处触发中断，但当前运行环境不支持人工恢复",
                req.node_label
            ))
        })?;
        if req.run_id.is_empty() {
            req.run_id = self.shared.run_id.clone();
        }
        if req.loop_path.is_empty() {
            req.loop_path = self
                .frame
                .lock()
                .map(|g| g.loop_path.clone())
                .unwrap_or_default();
        }
        req.subgraph_id = self.shared.subgraph_id.clone();

        self.emit_progress("paused");
        let mut paused_evt = serde_json::to_value(&req)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        paused_evt.insert("type".to_string(), Value::String("paused".to_string()));
        self.shared.emit(paused_evt);
        self.log(&format!("已中断，等待人工核查 · {}", req.title), "info");

        let decision = tokio::select! {
            res = handler(req.clone()) => res.map_err(ExecError::Runtime)?,
            _ = self.shared.cancel.cancelled() => return Err(ExecError::Cancelled),
        };

        let action = if decision.action == "reject" {
            "reject"
        } else {
            "resume"
        };
        let step_over = action == "resume" && decision.step_over;
        self.shared
            .step_pause_pending
            .store(step_over, Ordering::SeqCst);

        let mut resumed_evt = Map::new();
        resumed_evt.insert("type".to_string(), Value::String("resumed".to_string()));
        resumed_evt.insert("pauseId".to_string(), Value::String(req.pause_id));
        resumed_evt.insert("nodeId".to_string(), Value::String(req.node_id));
        resumed_evt.insert("activationId".to_string(), Value::String(req.activation_id));
        resumed_evt.insert("action".to_string(), Value::String(action.to_string()));
        resumed_evt.insert("comment".to_string(), Value::String(decision.comment.clone()));
        resumed_evt.insert("stepOver".to_string(), Value::Bool(step_over));
        self.shared.emit(resumed_evt);
        self.emit_progress("running");

        Ok(decision)
    }

    // A cycle worker is a separate process. Apply its grant to the resolved
    // path, including paths computed at runtime and in external blueprints.
    fn check_trial_json(&self, target: &std::path::Path) -> Result<(), ExecError> {
        if matches!(self.indexed.node.type_id.as_str(), "file.json" | "file.write-json") {
            if let Some(root) = std::env::var_os(crate::net_exec::trial::JSON_ROOT) {
                let root = PathBuf::from(root);
                let root = std::fs::canonicalize(&root).unwrap_or(root);
                if !crate::security::is_inside_dir(&root, target)
                    || !target.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
                {
                    return Err(ExecError::Runtime(format!(
                        "授权试跑的 JSON 读写仅能访问本次 outputs 目录内的 JSON 文件：{}",
                        target.display()
                    )));
                }
            }
        }
        Ok(())
    }

    pub async fn read_workspace_text(&self, file_path: &str) -> Result<String, ExecError> {
        if self.shared.demo {
            return Ok(format!("[演示读取 {}]", file_path));
        }
        let target = resolve_workspace_io_path(
            file_path,
            self.shared.workspace.as_deref(),
            &self.shared.imported_files,
            false,
        )
        .map_err(ExecError::Runtime)?;
        self.check_trial_json(&target)?;
        tokio::fs::read_to_string(&target)
            .await
            .map_err(|e| ExecError::Runtime(format!("读取文件失败：{}", e)))
    }

    pub async fn write_workspace_text(&self, file_path: &str, text: &str) -> Result<(), ExecError> {
        if self.shared.demo {
            return Ok(());
        }
        let target = resolve_workspace_io_path(
            file_path,
            self.shared.workspace.as_deref(),
            &self.shared.imported_files,
            true,
        )
        .map_err(ExecError::Runtime)?;
        self.check_trial_json(&target)?;
        let existed = target.exists();
        atomic_write_string(&target, text, ".bpwrite-")
            .await
            .map_err(ExecError::Runtime)?;
        let rel = self
            .shared
            .workspace
            .as_deref()
            .and_then(|ws| {
                let canon_ws = std::fs::canonicalize(ws).unwrap_or_else(|_| ws.to_path_buf());
                target.strip_prefix(&canon_ws).ok().or_else(|| target.strip_prefix(ws).ok())
            })
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| file_path.replace('\\', "/"));
        let kind = if existed { "update" } else { "create" };
        self.trace(
            "file",
            &format!("{}文件 · {}", if existed { "更新" } else { "写入" }, rel),
            Some("completed"),
            Some(&format!("{} 字符", text.chars().count())),
            None,
            Some(json!({
                "mode": "write",
                "changes": [{ "kind": kind, "path": rel }],
                "totalChanges": 1,
            })),
        );
        Ok(())
    }

    pub fn imported_files(&self) -> &[PathBuf] {
        &self.shared.imported_files
    }

    pub fn trigger_payload(&self) -> Option<&Value> {
        self.shared.trigger_payload.as_ref()
    }

    pub fn resolve_workspace_path(
        &self,
        file_path: &str,
        for_write: bool,
    ) -> Result<PathBuf, ExecError> {
        resolve_workspace_io_path(
            file_path,
            self.shared.workspace.as_deref(),
            &self.shared.imported_files,
            for_write,
        )
        .map_err(ExecError::Runtime)
    }

    pub async fn read_workspace_bytes(&self, file_path: &str) -> Result<Vec<u8>, ExecError> {
        let target = self.resolve_workspace_path(file_path, false)?;
        tokio::fs::read(&target)
            .await
            .map_err(|e| ExecError::Runtime(format!("读取文件失败：{}", e)))
    }

    pub async fn write_workspace_bytes(
        &self,
        file_path: &str,
        bytes: &[u8],
    ) -> Result<(), ExecError> {
        if self.shared.demo {
            return Ok(());
        }
        let target = self.resolve_workspace_path(file_path, true)?;
        let existed = target.exists();
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| ExecError::Runtime(format!("创建目录失败：{}", e)))?;
        }
        let tmp = target.with_file_name(format!(
            ".bpwrite-{}-{}",
            Uuid::new_v4(),
            target
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
        ));
        tokio::fs::write(&tmp, bytes)
            .await
            .map_err(|e| ExecError::Runtime(format!("写入临时文件失败：{}", e)))?;
        if let Err(first_err) = tokio::fs::rename(&tmp, &target).await {
            let _ = tokio::fs::remove_file(&target).await;
            if let Err(second_err) = tokio::fs::rename(&tmp, &target).await {
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(ExecError::Runtime(format!(
                    "保存文件失败：{}（重试：{}）",
                    first_err, second_err
                )));
            }
        }
        let canon_target = std::fs::canonicalize(&target).unwrap_or_else(|_| target.clone());
        let (rel, outside_blueprint_dir) = match self.shared.workspace.as_deref() {
            Some(ws) => {
                let canon_ws = std::fs::canonicalize(ws).unwrap_or_else(|_| ws.to_path_buf());
                if let Ok(stripped) = canon_target.strip_prefix(&canon_ws) {
                    (stripped.to_string_lossy().replace('\\', "/"), false)
                } else if let Ok(stripped) = target.strip_prefix(ws) {
                    (stripped.to_string_lossy().replace('\\', "/"), false)
                } else {
                    (canon_target.to_string_lossy().replace('\\', "/"), true)
                }
            }
            None => (file_path.replace('\\', "/"), false),
        };
        let kind = if existed { "update" } else { "create" };
        let title_prefix = match (existed, outside_blueprint_dir) {
            (true, true) => "更新目录外文件",
            (false, true) => "写入目录外文件",
            (true, false) => "更新文件",
            (false, false) => "写入文件",
        };
        self.trace(
            "file",
            &format!("{} · {}", title_prefix, rel),
            Some("completed"),
            Some(&format!("{} 字节", bytes.len())),
            None,
            Some(json!({
                "mode": "write",
                "outsideBlueprintDir": outside_blueprint_dir,
                "changes": [{ "kind": kind, "path": rel }],
                "totalChanges": 1,
            })),
        );
        Ok(())
    }
}

