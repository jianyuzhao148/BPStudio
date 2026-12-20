//! Shared identity, depth and loading rules for cross-file calls.
use crate::script::compile_blueprint_script;
use crate::types::{BlueprintDoc, NodeSpec};
use crate::{is_blueprint_path, MAX_EXTERNAL_BLUEPRINT_DEPTH};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Clone, Default)]
pub(crate) struct CallChain {
    // The root has depth zero, even when its file is known.
    pub depth: usize,
    pub active: HashSet<PathBuf>,
}

impl CallChain {
    pub fn root(file: Option<&Path>) -> Self {
        let active = file
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| p.canonicalize().unwrap_or_else(|_| p.to_path_buf()))
            .into_iter()
            .collect();
        Self { depth: 0, active }
    }

    // Only the current branch is active. Siblings can share a target.
    pub fn enter(&self, path: &Path) -> Result<Self, String> {
        if self.active.contains(path) {
            return Err(format!("检测到外部蓝图循环调用：{}", path.display()));
        }
        if self.depth >= MAX_EXTERNAL_BLUEPRINT_DEPTH {
            return Err(format!(
                "外部蓝图嵌套调用深度超过上限 ({MAX_EXTERNAL_BLUEPRINT_DEPTH})"
            ));
        }
        let mut next = self.clone();
        next.depth += 1;
        next.active.insert(path.to_path_buf());
        Ok(next)
    }

    fn resolve(&self, dir: Option<&Path>, raw: &str) -> Result<(PathBuf, Self), String> {
        let raw = raw.trim();
        if !is_blueprint_path(raw) {
            return Err(format!("外部蓝图必须是 .bp 文件：{raw}"));
        }
        let file = crate::security::resolve_workspace_io_path(raw, dir, &[], false)?;
        if !file.is_file() || !is_blueprint_path(&file) {
            return Err(format!("目标路径「{raw}」不是有效的 .bp 文件"));
        }
        let next = self.enter(&file)?;
        Ok((file, next))
    }

    pub async fn load_for_run(
        &self,
        dir: Option<&Path>,
        raw: &str,
        specs: &HashMap<String, NodeSpec>,
    ) -> Result<(PathBuf, Self, BlueprintDoc), String> {
        let (file, next) = self.resolve(dir, raw)?;
        let src = tokio::fs::read_to_string(&file)
            .await
            .map_err(|e| format!("无法读取外部蓝图「{raw}」：{e}"))?;
        let doc = parse_child(&src, specs, false).map_err(|e| format!("外部蓝图「{raw}」：{e}"))?;
        Ok((file, next, doc))
    }

    pub fn load(
        &self,
        dir: Option<&Path>,
        raw: &str,
        specs: &HashMap<String, NodeSpec>,
        allow_missing: bool,
    ) -> Result<(PathBuf, Self, BlueprintDoc), String> {
        let (file, next) = self.resolve(dir, raw)?;
        let src = std::fs::read_to_string(&file)
            .map_err(|e| format!("无法读取外部蓝图「{raw}」：{e}"))?;
        let doc = parse_child(&src, specs, allow_missing)?;
        Ok((file, next, doc))
    }
}

pub(crate) fn has_manual_entry(doc: &BlueprintDoc) -> bool {
    doc.nodes.iter().any(|n| n.type_id == "flow.start")
}

pub(crate) fn parse_child(
    src: &str,
    specs: &HashMap<String, NodeSpec>,
    allow_missing: bool,
) -> Result<BlueprintDoc, String> {
    let doc = compile_blueprint_script(src.trim_start_matches('\u{feff}'), specs, allow_missing)?;
    // Review still needs the known risks of an incomplete document.
    if !allow_missing && !has_manual_entry(&doc) {
        return Err("目标外部蓝图缺少可调用的手动入口（flow.start）".into());
    }
    Ok(doc)
}

/// Only a missing policy inherits implicitly. An invalid value must never
/// turn into automatic approval via the caller's pause handler.
#[derive(Clone, Copy)]
pub(crate) enum PausePolicy {
    Inherit,
    Approve,
    Reject,
    Fail,
}

pub(crate) fn pause_policy(value: Option<&Value>) -> Result<PausePolicy, String> {
    let Some(value) = value else {
        return Ok(PausePolicy::Inherit);
    };
    match value
        .as_str()
        .map(|s| s.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("inherit") => Ok(PausePolicy::Inherit),
        Some("approve") => Ok(PausePolicy::Approve),
        Some("reject") => Ok(PausePolicy::Reject),
        Some("fail") => Ok(PausePolicy::Fail),
        _ => Err("pausePolicy 无效，可选值为 inherit / approve / reject / fail".into()),
    }
}

pub(crate) fn inputs(value: Option<&Value>) -> Result<Map<String, Value>, String> {
    let invalid = || "「调用外部蓝图」的 inputs 必须是 JSON 对象".to_string();
    match value {
        None | Some(Value::Null) => Ok(Map::new()),
        Some(Value::Object(map)) => Ok(map.clone()),
        Some(Value::String(s)) if s.trim().is_empty() => Ok(Map::new()),
        Some(Value::String(s)) => serde_json::from_str(s).map_err(|_| invalid()),
        _ => Err(invalid()),
    }
}
