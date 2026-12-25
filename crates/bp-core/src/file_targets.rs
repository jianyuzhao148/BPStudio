//! Output selection is shared by review, diagnosis, preflight and execution.
//! Only an omitted, unwired field may use its catalog default.
use crate::security::{is_inside_dir, resolve_workspace_io_path};
use crate::types::{NodeInstance, NodeSpec};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub(crate) fn input(type_id: &str) -> Option<&'static str> {
    match type_id {
        "file.write" => Some("filename"),
        "file.write-json" | "file.save-image" | "excel.write" | "csv.write" | "xml.save" => {
            Some("path")
        }
        "file.sync" | "file.archive" => Some("target"),
        "file.rename-ext" => Some("dir"),
        _ => None,
    }
}

pub(crate) fn parse(value: Option<&Value>) -> Result<&str, &'static str> {
    let path = value.and_then(Value::as_str).unwrap_or_default().trim();
    if path.is_empty() {
        Err("文件操作目标不能为空，请指定有效路径")
    } else if path.contains('\0') {
        Err("文件操作目标包含无效字符")
    } else {
        Ok(path)
    }
}

pub(crate) fn configured<'a>(
    node: &'a NodeInstance,
    spec: Option<&'a NodeSpec>,
    key: &str,
) -> Result<&'a str, &'static str> {
    parse(node.config.get(key).or_else(|| spec?.defaults.get(key)))
}

/// A directory used as a file (or the reverse) is a detectable conflict.
/// Non-existent paths may be produced by an earlier node.
pub(crate) fn resolve(type_id: &str, raw: &str, dir: Option<&Path>) -> Result<PathBuf, String> {
    let path = resolve_workspace_io_path(raw, dir, &[], true)?;
    if path.exists() {
        if matches!(type_id, "file.sync" | "file.rename-ext") {
            if !path.is_dir() {
                return Err(format!("路径不是目录：{raw}"));
            }
        } else if type_id != "file.archive" && path.is_dir() {
            return Err(format!("写入目标是目录，请指定文件名：{raw}"));
        }
    }
    Ok(path)
}

pub(crate) fn sync_mode(value: Option<&Value>) -> Result<&str, String> {
    match value {
        None => Ok("replace"),
        Some(Value::String(s)) if matches!(s.as_str(), "replace" | "merge" | "missing-only") => {
            Ok(s)
        }
        _ => Err("同步模式无效，可选值为 replace / merge / missing-only".into()),
    }
}

pub(crate) fn check_sync(
    base: Option<&Path>,
    source: Option<&Path>,
    target: &Path,
    mode: &str,
) -> Result<(), String> {
    if mode == "replace"
        && (target.parent().is_none() || base.is_some_and(|b| is_inside_dir(target, b)))
    {
        return Err("禁止以 replace 模式清空磁盘根目录、蓝图目录或其上级目录".into());
    }
    if source.is_some_and(|src| is_inside_dir(src, target) || is_inside_dir(target, src)) {
        return Err("源目录与目标目录不能相同或互相包含".into());
    }
    Ok(())
}

pub(crate) fn extension(value: &Value) -> Result<String, String> {
    let raw = value.as_str().unwrap_or_default().trim();
    if raw.is_empty() || raw == "." || raw.contains(['/', '\\', '\0']) || raw.contains("..") {
        return Err("扩展名格式无效，需非空且不能包含路径分隔符或上级目录标记".into());
    }
    Ok(if raw.starts_with('.') {
        raw.into()
    } else {
        format!(".{raw}")
    })
}

pub(crate) fn check_extensions(from: &str, to: &str) -> Result<(), String> {
    if from.to_lowercase() == to.to_lowercase() {
        return Err("原扩展名与目标扩展名相同".into());
    }
    Ok(())
}

/// `known` returns None for a live connection, and the effective config or
/// replay value (including explicit null) for a statically available input.
pub(crate) fn validate<'a>(
    type_id: &str,
    dir: Option<&Path>,
    known: impl Fn(&str) -> Option<&'a Value>,
) -> Result<(), String> {
    let Some(key) = input(type_id) else {
        return Ok(());
    };
    let resolved = |raw: &str| {
        if dir.is_none() && Path::new(raw).is_relative() {
            Ok(None)
        } else {
            resolve(type_id, raw, dir).map(Some)
        }
    };
    let raw = known(key).map(|v| parse(Some(v))).transpose()?;
    let target = raw.map(resolved).transpose()?.flatten();
    match type_id {
        "file.sync" => {
            let mode = sync_mode(known("mode"))?;
            let source = known("source")
                .map(|v| parse(Some(v)))
                .transpose()
                .map_err(|_| "请设置有效的源目录")?;
            if source.is_some() && source == raw {
                return Err("源目录与目标目录不能相同或互相包含".into());
            }
            let src = source.map(resolved).transpose()?.flatten();
            if let Some(dst) = target {
                let base = dir.and_then(|p| p.canonicalize().ok());
                check_sync(base.as_deref(), src.as_deref(), &dst, mode)?;
            }
        }
        "file.rename-ext" => {
            let from = known("fromExt").map(extension).transpose()?;
            let to = known("toExt").map(extension).transpose()?;
            if let (Some(from), Some(to)) = (from, to) {
                check_extensions(&from, &to)?;
            }
        }
        _ => {}
    }
    Ok(())
}
