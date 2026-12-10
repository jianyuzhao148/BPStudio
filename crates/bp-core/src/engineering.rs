use crate::engine::{CoreRegistry, ExecError, NodeContext, NodeExecutor, NodeOutcome};
use crate::security::{filter_child_env, is_inside_dir};
use crate::types::{NodeMode, NodeSpec, PortSpec, StepSpec};
use async_trait::async_trait;
use flate2::read::DeflateDecoder;
use md5::{Digest as _, Md5};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::Command;

const DEFAULT_MAX_DIFF_CHARS: usize = 48 * 1024;
const MAX_ZIP_ENTRY_BYTES: u64 = 256 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES: u64 = 8 * 1024 * 1024 * 1024;
const ZIP_RATIO_FLOOR_BYTES: u64 = 512 * 1024 * 1024;
const MAX_ZIP_EXPANSION_RATIO: u64 = 20;

fn spec(
    id: &str,
    label: &str,
    style: &str,
    mode: NodeMode,
    inputs: Vec<PortSpec>,
    outputs: Vec<PortSpec>,
    steps: Vec<StepSpec>,
) -> NodeSpec {
    NodeSpec {
        id: id.to_string(),
        label: label.to_string(),
        version: 1,
        group: Some("工程自动化".to_string()),
        style: Some(style.to_string()),
        width: Some(200.0),
        mode,
        inputs,
        outputs,
        steps,
        ..NodeSpec::default()
    }
}

fn exec_in() -> PortSpec {
    PortSpec::multi("in", "执行", "Exec")
}

fn exec_done() -> PortSpec {
    PortSpec::new("done", "完成", "Exec")
}

fn split_list(raw: &str) -> Vec<String> {
    raw.split(|c| matches!(c, '\r' | '\n' | ',' | ';'))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn to_posix(rel: &Path) -> String {
    rel.to_string_lossy().replace('\\', "/")
}

fn normalize_excludes(list: &[String]) -> Vec<String> {
    list.iter()
        .map(|s| s.trim().replace('\\', "/").trim_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn matches_exclude(rel_posix: &str, entry_name: &str, excludes: &[String]) -> bool {
    excludes.iter().any(|rule| {
        entry_name == rule
            || rel_posix == rule
            || rel_posix
                .strip_prefix(rule.as_str())
                .map(|rest| rest.starts_with('/'))
                .unwrap_or(false)
    })
}

fn require_workspace(ctx: &NodeContext<'_>) -> Result<PathBuf, ExecError> {
    let ws = ctx
        .workspace_path()
        .ok_or_else(|| ExecError::Runtime("请先选择工作目录".to_string()))?;
    fs::canonicalize(&ws).map_err(|e| ExecError::Runtime(format!("工作目录无效：{}", e)))
}

fn resolve_existing_dir(base: &Path, input: &str, label: &str) -> Result<PathBuf, ExecError> {
    let candidate = base.join(input);
    let resolved = fs::canonicalize(&candidate)
        .map_err(|_| ExecError::Runtime(format!("{}不存在：{}", label, input)))?;
    if !is_inside_dir(base, &resolved) {
        return Err(ExecError::Runtime(format!(
            "{}越界，超出工作目录范围：{}",
            label, input
        )));
    }
    if !resolved.is_dir() {
        return Err(ExecError::Runtime(format!(
            "{}不是有效文件夹：{}",
            label, input
        )));
    }
    Ok(resolved)
}

fn resolve_target_dir(base: &Path, input: &str) -> Result<PathBuf, ExecError> {
    let candidate = base.join(input);
    let mut probe = candidate.as_path();
    let mut tail = Vec::new();
    while !probe.exists() {
        if let Some(name) = probe.file_name() {
            tail.push(name.to_os_string());
        } else {
            return Err(ExecError::Runtime(format!("目标目录无效：{}", input)));
        }
        probe = probe
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| ExecError::Runtime(format!("目标目录无效：{}", input)))?;
    }
    let mut resolved = fs::canonicalize(probe)
        .map_err(|_| ExecError::Runtime(format!("目标目录无效：{}", input)))?;
    for seg in tail.into_iter().rev() {
        resolved.push(seg);
    }
    if !is_inside_dir(base, &resolved) {
        return Err(ExecError::Runtime(format!(
            "目标目录越界，超出工作目录范围：{}",
            input
        )));
    }
    Ok(resolved)
}

fn collect_rel_files(root: &Path, dir: &Path, out: &mut HashSet<String>) -> Result<(), String> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| format!("读取目录失败：{}", e))?
        .filter_map(|e| e.ok())
        .collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(".blueprint-") {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            collect_rel_files(root, &path, out)?;
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                out.insert(to_posix(rel));
            }
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// 1. file.sync
// ---------------------------------------------------------------------------
struct FileSyncExec;

#[async_trait]
impl NodeExecutor for FileSyncExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("sync");
        let source = ctx
            .read_input("source")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("source").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_default()
            .trim()
            .to_string();
        let target = ctx
            .read_input("target")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("target").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_default()
            .trim()
            .to_string();
        if source.is_empty() {
            return Err(ExecError::Runtime("请设置源目录".to_string()));
        }
        if target.is_empty() {
            return Err(ExecError::Runtime("请设置目标目录".to_string()));
        }
        let mode = ctx
            .config_value("mode")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "replace".to_string());
        let exclude_raw = ctx
            .read_input("exclude")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("exclude").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_default();
        let prune_raw = ctx
            .read_input("pruneFrom")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| {
                ctx.config_value("pruneFrom")
                    .and_then(|v| v.as_str().map(|s| s.to_string()))
            })
            .unwrap_or_default();

        let base = require_workspace(ctx)?;
        let src_dir = resolve_existing_dir(&base, &source, "源目录")?;
        let dst_dir = resolve_target_dir(&base, &target)?;
        let rel_dst = dst_dir
            .strip_prefix(&base)
            .map(to_posix)
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ".".to_string());

        if mode == "replace" && dst_dir == base {
            return Err(ExecError::Runtime(
                "禁止以 replace 模式清空整个工作目录根路径".to_string(),
            ));
        }
        if dst_dir == src_dir
            || is_inside_dir(&src_dir, &dst_dir)
            || (mode == "replace" && is_inside_dir(&dst_dir, &src_dir))
        {
            return Err(ExecError::Runtime("源目录与目标目录不能相同或互相包含".to_string()));
        }

        let excludes = normalize_excludes(&split_list(&exclude_raw));
        let mut prune_set = HashSet::new();
        for ref_dir_str in split_list(&prune_raw) {
            let ref_dir = resolve_existing_dir(&base, &ref_dir_str, "冲突剔除目录")?;
            collect_rel_files(&ref_dir, &ref_dir, &mut prune_set).map_err(ExecError::Runtime)?;
        }

        let (copied, skipped, pruned) = if ctx.is_demo() {
            (0usize, 0usize, 0usize)
        } else {
            let cancel = ctx.cancel_token();
            let mode_c = mode.clone();
            let src_c = src_dir.clone();
            let dst_c = dst_dir.clone();
            tokio::task::spawn_blocking(move || -> Result<(usize, usize, usize), ExecError> {
                if mode_c == "replace" && dst_c.exists() {
                    fs::remove_dir_all(&dst_c)
                        .map_err(|e| ExecError::Runtime(format!("清空目标目录失败：{}", e)))?;
                }
                fs::create_dir_all(&dst_c)
                    .map_err(|e| ExecError::Runtime(format!("创建目标目录失败：{}", e)))?;

                let mut copied = 0usize;
                let mut skipped = 0usize;
                let mut pruned = 0usize;

                fn walk_copy(
                    src_root: &Path,
                    dst_root: &Path,
                    cur: &Path,
                    mode: &str,
                    excludes: &[String],
                    prune_set: &HashSet<String>,
                    cancel: &crate::engine::CancelToken,
                    copied: &mut usize,
                    skipped: &mut usize,
                    pruned: &mut usize,
                ) -> Result<(), ExecError> {
                    cancel.check()?;
                    let mut entries: Vec<_> = fs::read_dir(cur)
                        .map_err(|e| ExecError::Runtime(format!("读取源目录失败：{}", e)))?
                        .filter_map(|e| e.ok())
                        .collect();
                    entries.sort_by_key(|e| e.file_name());
                    for entry in entries {
                        let name = entry.file_name().to_string_lossy().to_string();
                        if name.starts_with(".blueprint-") {
                            continue;
                        }
                        let full = entry.path();
                        let rel = full.strip_prefix(src_root).unwrap_or(&full);
                        let rel_posix = to_posix(rel);
                        if matches_exclude(&rel_posix, &name, excludes) {
                            *skipped += 1;
                            continue;
                        }
                        let dest = dst_root.join(rel);
                        if full.is_dir() {
                            fs::create_dir_all(&dest)
                                .map_err(|e| ExecError::Runtime(format!("创建子目录失败：{}", e)))?;
                            walk_copy(
                                src_root, dst_root, &full, mode, excludes, prune_set, cancel,
                                copied, skipped, pruned,
                            )?;
                        } else if full.is_file() {
                            if prune_set.contains(&rel_posix) {
                                *pruned += 1;
                                continue;
                            }
                            if mode == "missing-only" && dest.exists() {
                                *skipped += 1;
                                continue;
                            }
                            if let Some(parent) = dest.parent() {
                                fs::create_dir_all(parent).map_err(|e| {
                                    ExecError::Runtime(format!("创建父目录失败：{}", e))
                                })?;
                            }
                            fs::copy(&full, &dest)
                                .map_err(|e| ExecError::Runtime(format!("复制文件失败：{}", e)))?;
                            *copied += 1;
                        }
                    }
                    Ok(())
                }

                walk_copy(
                    &src_c, &dst_c, &src_c, &mode_c, &excludes, &prune_set, &cancel, &mut copied,
                    &mut skipped, &mut pruned,
                )?;

                if mode_c != "replace" && !prune_set.is_empty() {
                    for rel in &prune_set {
                        let mut existing = dst_c.clone();
                        for seg in rel.split('/') {
                            existing.push(seg);
                        }
                        if existing.is_file() {
                            let _ = fs::remove_file(&existing);
                            pruned += 1;
                        }
                    }
                }
                Ok((copied, skipped, pruned))
            })
            .await
            .map_err(|e| ExecError::Runtime(format!("目录同步线程异常：{}", e)))??
        };

        let detail = format!("复制 {} · 跳过 {} · 剔除 {}", copied, skipped, pruned);
        ctx.finish_step("sync", Some(detail.clone()));
        ctx.log(&format!("同步目录 · {}（{}）", rel_dst, detail), "info");

        let mut out = Map::new();
        out.insert("copied".to_string(), json!(copied));
        out.insert("skipped".to_string(), json!(skipped));
        out.insert("pruned".to_string(), json!(pruned));
        out.insert("target".to_string(), Value::String(rel_dst));
        Ok(NodeOutcome::done(out))
    }
}

// ---------------------------------------------------------------------------
// 2. file.rename-ext
// ---------------------------------------------------------------------------
struct FileRenameExtExec;

#[async_trait]
impl NodeExecutor for FileRenameExtExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("rename");
        let dir = ctx
            .read_input("dir")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("dir").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_default()
            .trim()
            .to_string();
        let raw_from = ctx
            .read_input("fromExt")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("fromExt").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_default()
            .trim()
            .to_string();
        let raw_to = ctx
            .read_input("toExt")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("toExt").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_default()
            .trim()
            .to_string();

        if dir.is_empty() {
            return Err(ExecError::Runtime("请设置目标目录".to_string()));
        }
        if raw_from.is_empty()
            || raw_to.is_empty()
            || raw_from.contains('/')
            || raw_from.contains('\\')
            || raw_from.contains('\0')
            || raw_from.contains("..")
            || raw_to.contains('/')
            || raw_to.contains('\\')
            || raw_to.contains('\0')
            || raw_to.contains("..")
        {
            return Err(ExecError::Runtime(
                "扩展名格式无效：禁止包含路径分隔符或上级目录标记".to_string(),
            ));
        }

        let src_ext = if raw_from.starts_with('.') {
            raw_from.to_lowercase()
        } else {
            format!(".{}", raw_from.to_lowercase())
        };
        let dst_ext = if raw_to.starts_with('.') {
            raw_to.clone()
        } else {
            format!(".{}", raw_to)
        };
        if src_ext == dst_ext.to_lowercase() {
            return Err(ExecError::Runtime("原扩展名与目标扩展名相同".to_string()));
        }

        let recursive = ctx
            .config_value("recursive")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let overwrite = ctx
            .config_value("overwrite")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let demo = ctx.is_demo();

        let base = require_workspace(ctx)?;
        let target_dir = resolve_existing_dir(&base, &dir, "目标目录")?;

        let mut renamed = Vec::new();
        fn walk_rename(
            root: &Path,
            base: &Path,
            cur: &Path,
            src_ext: &str,
            dst_ext: &str,
            recursive: bool,
            overwrite: bool,
            demo: bool,
            out: &mut Vec<String>,
        ) -> Result<(), ExecError> {
            let mut entries: Vec<_> = fs::read_dir(cur)
                .map_err(|e| ExecError::Runtime(format!("读取目录失败：{}", e)))?
                .filter_map(|e| e.ok())
                .collect();
            entries.sort_by_key(|e| e.file_name());
            for entry in entries {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                let full = entry.path();
                if full.is_dir() {
                    if recursive {
                        walk_rename(
                            root, base, &full, src_ext, dst_ext, recursive, overwrite, demo, out,
                        )?;
                    }
                } else if full.is_file() && name.to_lowercase().ends_with(src_ext) {
                    let stem_len = name.len() - src_ext.len();
                    let next_name = format!("{}{}", &name[..stem_len], dst_ext);
                    let next_path = full.with_file_name(next_name);
                    if !is_inside_dir(base, &next_path) {
                        return Err(ExecError::Runtime("重命名目标越界".to_string()));
                    }
                    let exists = next_path.exists();
                    if exists && !overwrite {
                        continue;
                    }
                    if !demo {
                        if exists {
                            let _ = fs::remove_file(&next_path);
                        }
                        fs::rename(&full, &next_path)
                            .map_err(|e| ExecError::Runtime(format!("重命名失败：{}", e)))?;
                    }
                    if let Ok(rel) = next_path.strip_prefix(root) {
                        out.push(to_posix(rel));
                    }
                }
            }
            Ok(())
        }

        walk_rename(
            &target_dir,
            &base,
            &target_dir,
            &src_ext,
            &dst_ext,
            recursive,
            overwrite,
            demo,
            &mut renamed,
        )?;

        ctx.finish_step("rename", Some(format!("重命名 {} 个文件", renamed.len())));
        ctx.log(&format!("批量改后缀 · {} 个文件", renamed.len()), "info");

        let mut out = Map::new();
        out.insert("count".to_string(), json!(renamed.len()));
        out.insert("files".to_string(), json!(renamed));
        Ok(NodeOutcome::done(out))
    }
}

// ---------------------------------------------------------------------------
// 3. file.hash-manifest
// ---------------------------------------------------------------------------
struct FileHashManifestExec;

#[async_trait]
impl NodeExecutor for FileHashManifestExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("hash");
        let dir = ctx
            .read_input("dir")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("dir").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_else(|| ".".to_string());
        let dir = if dir.trim().is_empty() { ".".to_string() } else { dir.trim().to_string() };
        let algo = match ctx.config_value("algorithm").and_then(|v| v.as_str().map(|s| s.to_string())).as_deref() {
            Some("sha256") => "sha256",
            _ => "md5",
        };
        let exclude_raw = ctx
            .read_input("exclude")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("exclude").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_default();

        let base = require_workspace(ctx)?;
        let target_dir = resolve_existing_dir(&base, &dir, "扫描目录")?;
        let mut raw_ex = vec![".git".to_string(), ".svn".to_string()];
        raw_ex.extend(split_list(&exclude_raw));
        let excludes = normalize_excludes(&raw_ex);

        let mut manifest = Map::new();
        let mut count = 0usize;
        let mut total_bytes = 0u64;

        fn walk_hash(
            root: &Path,
            cur: &Path,
            algo: &str,
            excludes: &[String],
            manifest: &mut Map<String, Value>,
            count: &mut usize,
            total_bytes: &mut u64,
        ) -> Result<(), ExecError> {
            let mut entries: Vec<_> = fs::read_dir(cur)
                .map_err(|e| ExecError::Runtime(format!("读取目录失败：{}", e)))?
                .filter_map(|e| e.ok())
                .collect();
            entries.sort_by_key(|e| e.file_name());
            for entry in entries {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with(".blueprint-") {
                    continue;
                }
                let full = entry.path();
                let rel_posix = full
                    .strip_prefix(root)
                    .map(to_posix)
                    .unwrap_or_else(|_| name.clone());
                if matches_exclude(&rel_posix, &name, excludes) {
                    continue;
                }
                if full.is_dir() {
                    walk_hash(root, &full, algo, excludes, manifest, count, total_bytes)?;
                } else if full.is_file() {
                    let bytes = fs::read(&full)
                        .map_err(|e| ExecError::Runtime(format!("读取文件失败：{}", e)))?;
                    let digest = if algo == "sha256" {
                        hex::encode(Sha256::digest(&bytes))
                    } else {
                        hex::encode(Md5::digest(&bytes))
                    };
                    let size = bytes.len() as u64;
                    manifest.insert(rel_posix, json!({ "hash": digest, "size": size }));
                    *count += 1;
                    *total_bytes += size;
                }
            }
            Ok(())
        }

        walk_hash(
            &target_dir,
            &target_dir,
            algo,
            &excludes,
            &mut manifest,
            &mut count,
            &mut total_bytes,
        )?;

        ctx.finish_step("hash", Some(format!("{} 个文件 · {} B", count, total_bytes)));
        ctx.log(&format!("生成文件清单 · {} 个文件", count), "info");

        let mut out = Map::new();
        out.insert("manifest".to_string(), Value::Object(manifest));
        out.insert("count".to_string(), json!(count));
        out.insert("totalBytes".to_string(), json!(total_bytes));
        Ok(NodeOutcome::done(out))
    }
}

// ---------------------------------------------------------------------------
// 4. file.diff-manifest (Pure)
// ---------------------------------------------------------------------------
struct FileDiffManifestExec;

fn entry_hash(val: &Value) -> &str {
    val.get("hash")
        .or_else(|| val.get("md5"))
        .or_else(|| val.get("sha256"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
}

fn entry_size(val: &Value) -> u64 {
    val.get("size").and_then(|v| v.as_u64()).unwrap_or(0)
}

#[async_trait]
impl NodeExecutor for FileDiffManifestExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("diff");
        let old_val = ctx.read_input("oldManifest").await?;
        let new_val = ctx.read_input("newManifest").await?;
        let old_map: BTreeMap<String, Value> = old_val
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
            .into_iter()
            .collect();
        let new_map: BTreeMap<String, Value> = new_val
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
            .into_iter()
            .collect();

        let mut added = Vec::new();
        let mut changed = Vec::new();
        let mut removed = Vec::new();
        let mut rows = Vec::new();

        for (key, next_entry) in &new_map {
            match old_map.get(key) {
                None => {
                    added.push(key.clone());
                    rows.push(json!({
                        "path": key,
                        "status": "added",
                        "size": entry_size(next_entry),
                        "hash": entry_hash(next_entry),
                    }));
                }
                Some(prev_entry) => {
                    if entry_hash(prev_entry) != entry_hash(next_entry)
                        || entry_size(prev_entry) != entry_size(next_entry)
                    {
                        changed.push(key.clone());
                        rows.push(json!({
                            "path": key,
                            "status": "changed",
                            "size": entry_size(next_entry),
                            "hash": entry_hash(next_entry),
                        }));
                    }
                }
            }
        }
        for (key, prev_entry) in &old_map {
            if !new_map.contains_key(key) {
                removed.push(key.clone());
                rows.push(json!({
                    "path": key,
                    "status": "removed",
                    "size": entry_size(prev_entry),
                    "hash": entry_hash(prev_entry),
                }));
            }
        }

        let mut updated = added.clone();
        updated.extend(changed.clone());
        let count = updated.len();
        let has_changes = !updated.is_empty() || !removed.is_empty();

        let report = json!({
            "added": added,
            "changed": changed,
            "removed": removed,
            "updated": updated,
            "count": count,
            "hasChanges": has_changes,
            "rows": rows,
        });

        ctx.finish_step(
            "diff",
            Some(format!(
                "新增 {} · 修改 {} · 删除 {}",
                added.len(),
                changed.len(),
                removed.len()
            )),
        );

        let mut out = Map::new();
        out.insert("updated".to_string(), json!(updated));
        out.insert("added".to_string(), json!(added));
        out.insert("changed".to_string(), json!(changed));
        out.insert("removed".to_string(), json!(removed));
        out.insert("count".to_string(), json!(count));
        out.insert("hasChanges".to_string(), Value::Bool(has_changes));
        out.insert("rows".to_string(), Value::Array(rows));
        out.insert("report".to_string(), report);
        Ok(NodeOutcome::pure(out))
    }
}

// ---------------------------------------------------------------------------
// 5. file.verify-zip (1:1 port of inspectZipArchive with zip-bomb ratio limits)
// ---------------------------------------------------------------------------
fn read_u16_le(buf: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([buf[off], buf[off + 1]])
}

fn read_u32_le(buf: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([buf[off], buf[off + 1], buf[off + 2], buf[off + 3]])
}

pub fn inspect_zip_bytes(
    data: &[u8],
    required_entries: &[String],
    verify_crc: bool,
) -> Result<(usize, u64), String> {
    let size = data.len() as u64;
    if size < 22 {
        return Err("压缩包格式无效（文件过小）".to_string());
    }
    let tail_len = data.len().min(65557);
    let tail = &data[data.len() - tail_len..];
    let mut eocd_off = None;
    for i in (0..=tail.len().saturating_sub(22)).rev() {
        if read_u32_le(tail, i) == 0x0605_4b50 {
            let comment_len = read_u16_le(tail, i + 20) as usize;
            if i + 22 + comment_len == tail.len() {
                eocd_off = Some(i);
                break;
            }
        }
    }
    let eocd = eocd_off.ok_or_else(|| "无效的 ZIP / APK 文件（缺少 EOCD 目录尾）".to_string())?;
    let total_entries = read_u16_le(tail, eocd + 10) as usize;
    let cd_size = read_u32_le(tail, eocd + 12) as usize;
    let cd_offset = read_u32_le(tail, eocd + 16) as usize;
    if total_entries == 0xffff || cd_size == 0xffff_ffff || cd_offset == 0xffff_ffff {
        return Err("暂不支持 ZIP64 格式压缩包校验".to_string());
    }
    if cd_offset.saturating_add(cd_size) > data.len() {
        return Err("ZIP 中央目录越界，文件可能已损坏".to_string());
    }

    let cd = &data[cd_offset..cd_offset + cd_size];
    let max_total_uncomp =
        MAX_ZIP_TOTAL_BYTES.min(ZIP_RATIO_FLOOR_BYTES.max(size.saturating_mul(MAX_ZIP_EXPANSION_RATIO)));

    let mut entry_names = HashSet::new();
    let mut pos = 0usize;
    let mut count = 0usize;
    let mut total_uncomp = 0u64;

    while pos < cd.len() {
        if pos + 46 > cd.len() || read_u32_le(cd, pos) != 0x0201_4b50 {
            return Err(format!("ZIP 中央目录记录损坏（偏移 {}）", pos));
        }
        let method = read_u16_le(cd, pos + 10);
        let expected_crc = read_u32_le(cd, pos + 16);
        let comp_size = read_u32_le(cd, pos + 20) as usize;
        let uncomp_size = read_u32_le(cd, pos + 24) as u64;
        let name_len = read_u16_le(cd, pos + 28) as usize;
        let extra_len = read_u16_le(cd, pos + 30) as usize;
        let comment_len = read_u16_le(cd, pos + 32) as usize;
        let local_offset = read_u32_le(cd, pos + 42) as usize;
        if pos + 46 + name_len > cd.len() {
            return Err("ZIP 文件名越界".to_string());
        }
        let name = String::from_utf8_lossy(&cd[pos + 46..pos + 46 + name_len]).to_string();
        pos += 46 + name_len + extra_len + comment_len;
        entry_names.insert(name.clone());
        count += 1;

        if verify_crc && !name.ends_with('/') {
            if uncomp_size > MAX_ZIP_ENTRY_BYTES {
                return Err(format!("条目解压体积超过安全上限：{}", name));
            }
            total_uncomp = total_uncomp.saturating_add(uncomp_size);
            if total_uncomp > max_total_uncomp {
                return Err("压缩包累计解压体积超过安全上限，疑似异常压缩比，已中止校验".to_string());
            }
            if local_offset + 30 > data.len() {
                return Err(format!("条目本地头越界：{}", name));
            }
            if read_u32_le(data, local_offset) != 0x0403_4b50 {
                return Err(format!("条目本地头签名无效：{}", name));
            }
            let l_name_len = read_u16_le(data, local_offset + 26) as usize;
            let l_extra_len = read_u16_le(data, local_offset + 28) as usize;
            let data_pos = local_offset + 30 + l_name_len + l_extra_len;
            if data_pos.saturating_add(comp_size) > data.len() {
                return Err(format!("条目压缩数据越界：{}", name));
            }
            let compressed = &data[data_pos..data_pos + comp_size];
            let uncompressed: Vec<u8> = match method {
                0 => compressed.to_vec(),
                8 => {
                    let mut dec = DeflateDecoder::new(compressed);
                    let cap = (MAX_ZIP_ENTRY_BYTES.min(uncomp_size + 1)) as usize;
                    let mut buf = Vec::with_capacity((uncomp_size as usize).min(1024 * 1024));
                    let mut limited = dec.by_ref().take(cap as u64);
                    limited
                        .read_to_end(&mut buf)
                        .map_err(|e| format!("条目解压失败：{}（{}）", name, e))?;
                    buf
                }
                _ => return Err(format!("不支持的 ZIP 压缩方式 {}：{}", method, name)),
            };
            if uncompressed.len() as u64 != uncomp_size {
                return Err(format!("条目解压大小不匹配：{}", name));
            }
            if crc32fast::hash(&uncompressed) != expected_crc {
                return Err(format!("条目 CRC32 校验失败：{}", name));
            }
        }
    }

    if count != total_entries {
        return Err(format!(
            "ZIP 条目数量不一致（目录尾声明 {}，实际 {}）",
            total_entries, count
        ));
    }
    let missing: Vec<String> = required_entries
        .iter()
        .filter(|req| !entry_names.contains(*req))
        .cloned()
        .collect();
    if !missing.is_empty() {
        return Err(format!("压缩包缺少必含条目：{}", missing.join(", ")));
    }
    Ok((count, size))
}

struct FileVerifyZipExec;

#[async_trait]
impl NodeExecutor for FileVerifyZipExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("verify");
        let path_str = ctx
            .read_input("path")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("path").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_default()
            .trim()
            .to_string();
        if path_str.is_empty() {
            return Err(ExecError::Runtime("请设置要校验的压缩包路径".to_string()));
        }
        let req_raw = ctx
            .read_input("requiredEntries")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| {
                ctx.config_value("requiredEntries")
                    .and_then(|v| v.as_str().map(|s| s.to_string()))
            })
            .unwrap_or_default();
        let required_entries = split_list(&req_raw);
        let verify_crc = ctx
            .config_value("verifyCrc")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let bytes = ctx.read_workspace_bytes(&path_str).await?;
        let (entry_count, size) =
            inspect_zip_bytes(&bytes, &required_entries, verify_crc).map_err(ExecError::Runtime)?;

        ctx.finish_step("verify", Some(format!("{} 个条目 · {} B", entry_count, size)));
        ctx.log(&format!("校验压缩包通过 · {}（{} 个条目）", path_str, entry_count), "info");

        let mut out = Map::new();
        out.insert("valid".to_string(), Value::Bool(true));
        out.insert("entryCount".to_string(), json!(entry_count));
        out.insert("size".to_string(), json!(size));
        Ok(NodeOutcome::done(out))
    }
}

// ---------------------------------------------------------------------------
// 6. system.git (also reused by trigger.git)
// ---------------------------------------------------------------------------
pub struct GitOpResult {
    pub branch: String,
    pub head: String,
    pub before: String,
    pub changed: bool,
    pub dirty: bool,
    pub commits: Vec<Value>,
    pub files: Vec<Value>,
    pub diff_text: String,
    pub summary: String,
}

async fn run_git_cmd(
    cwd: &Path,
    args: &[&str],
    timeout_ms: u64,
    allowlist: &[String],
    cancel: &crate::engine::CancelToken,
) -> Result<String, ExecError> {
    cancel.check()?;
    let host_env: HashMap<String, String> = std::env::vars().collect();
    let mut safe_env = filter_child_env(&host_env, allowlist);
    safe_env.insert("GIT_OPTIONAL_LOCKS".to_string(), "0".to_string());

    let mut cmd = Command::new("git");
    cmd.arg("-c").arg("i18n.logOutputEncoding=UTF-8");
    for a in args {
        cmd.arg(a);
    }
    cmd.current_dir(cwd)
        .env_clear()
        .envs(&safe_env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let child = cmd
        .spawn()
        .map_err(|e| ExecError::Runtime(format!("无法启动 git：{}", e)))?;
    let output = tokio::select! {
        res = tokio::time::timeout(Duration::from_millis(timeout_ms.max(500)), child.wait_with_output()) => {
            match res {
                Ok(Ok(out)) => out,
                Ok(Err(e)) => return Err(ExecError::Runtime(format!("等待 git 失败：{}", e))),
                Err(_) => return Err(ExecError::Runtime(format!("Git 命令超时 ({} ms)", timeout_ms))),
            }
        }
        _ = cancel.cancelled() => return Err(ExecError::Cancelled),
    };

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if !output.status.success() {
        let msg = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("git 退出码 {}", output.status.code().unwrap_or(-1))
        };
        return Err(ExecError::Runtime(msg));
    }
    Ok(stdout)
}

async fn read_git_changes(
    cwd: &Path,
    before: &str,
    after: &str,
    timeout_ms: u64,
    allowlist: &[String],
    cancel: &crate::engine::CancelToken,
) -> Result<(Vec<Value>, Vec<Value>), ExecError> {
    let range = format!("{}..{}", before, after);
    let log_raw = run_git_cmd(
        cwd,
        &["log", "-z", "--format=%H%x00%s", &range, "--"],
        timeout_ms,
        allowlist,
        cancel,
    )
    .await?;
    let mut commits = Vec::new();
    let parts: Vec<&str> = log_raw.split('\0').collect();
    let mut i = 0;
    while i + 1 < parts.len() {
        if !parts[i].is_empty() {
            commits.push(json!({ "id": parts[i], "subject": parts[i + 1] }));
        }
        i += 2;
    }

    let diff_raw = run_git_cmd(
        cwd,
        &[
            "diff",
            "--no-ext-diff",
            "--name-status",
            "-z",
            "--find-renames",
            before,
            after,
            "--",
        ],
        timeout_ms,
        allowlist,
        cancel,
    )
    .await?;
    let mut files = Vec::new();
    let fields: Vec<&str> = diff_raw.split('\0').collect();
    let mut j = 0;
    while j < fields.len() {
        let status = fields[j];
        j += 1;
        if status.is_empty() {
            break;
        }
        let first = fields.get(j).copied().unwrap_or("");
        j += 1;
        if status.starts_with('R') || status.starts_with('C') {
            let second = fields.get(j).copied().unwrap_or("");
            j += 1;
            files.push(json!({ "status": status, "from": first, "path": second }));
        } else {
            files.push(json!({ "status": status, "path": first }));
        }
    }
    Ok((commits, files))
}

async fn read_git_diff_text(
    cwd: &Path,
    before: &str,
    after: &str,
    timeout_ms: u64,
    allowlist: &[String],
    cancel: &crate::engine::CancelToken,
) -> Result<String, ExecError> {
    if before.is_empty() || after.is_empty() || before == after {
        return Ok(String::new());
    }
    let raw = run_git_cmd(
        cwd,
        &[
            "diff",
            "--no-ext-diff",
            "--no-color",
            "--find-renames",
            before,
            after,
            "--",
            ".",
            ":!package-lock.json",
            ":!yarn.lock",
            ":!pnpm-lock.yaml",
            ":!Cargo.lock",
        ],
        timeout_ms,
        allowlist,
        cancel,
    )
    .await?;
    if raw.len() <= DEFAULT_MAX_DIFF_CHARS {
        return Ok(raw);
    }
    let clipped: String = raw.chars().take(DEFAULT_MAX_DIFF_CHARS).collect();
    Ok(format!(
        "{}\n\n… [BP Studio Git Diff 已截断：原长 {} 字符] …\n",
        clipped,
        raw.len()
    ))
}

pub async fn run_git_op(
    ctx: &NodeContext<'_>,
    repo_dir: &str,
    action: &str,
    base_ref: &str,
    timeout_ms: u64,
) -> Result<GitOpResult, ExecError> {
    let base = require_workspace(ctx)?;
    let cwd = resolve_existing_dir(&base, if repo_dir.is_empty() { "." } else { repo_dir }, "仓库目录")?;
    let allow = ctx.exec_env_allowlist();
    let cancel = ctx.cancel_token();

    let branch = run_git_cmd(&cwd, &["rev-parse", "--abbrev-ref", "HEAD"], timeout_ms, allow, &cancel)
        .await?
        .trim()
        .to_string();
    let before = run_git_cmd(&cwd, &["rev-parse", "HEAD"], timeout_ms, allow, &cancel)
        .await?
        .trim()
        .to_string();
    let mut head = before.clone();
    let mut commits = Vec::new();
    let mut files = Vec::new();
    let mut diff_text = String::new();

    if action == "pull" {
        if !ctx.is_demo() {
            run_git_cmd(&cwd, &["pull", "--ff-only"], timeout_ms, allow, &cancel).await?;
            head = run_git_cmd(&cwd, &["rev-parse", "HEAD"], timeout_ms, allow, &cancel)
                .await?
                .trim()
                .to_string();
            if before != head {
                let (c, f) = read_git_changes(&cwd, &before, &head, timeout_ms, allow, &cancel).await?;
                commits = c;
                files = f;
                diff_text = read_git_diff_text(&cwd, &before, &head, timeout_ms, allow, &cancel).await?;
            }
        }
    } else if action == "diff" {
        if base_ref.is_empty() {
            return Err(ExecError::Runtime("Git diff 模式需要设置对比基线提交（baseRef）".to_string()));
        }
        let resolved_base = run_git_cmd(&cwd, &["rev-parse", base_ref], timeout_ms, allow, &cancel)
            .await?
            .trim()
            .to_string();
        let (c, f) = read_git_changes(&cwd, &resolved_base, &head, timeout_ms, allow, &cancel).await?;
        commits = c;
        files = f;
        diff_text = read_git_diff_text(&cwd, &resolved_base, &head, timeout_ms, allow, &cancel).await?;
        let dirty = !run_git_cmd(&cwd, &["status", "--porcelain"], timeout_ms, allow, &cancel)
            .await?
            .trim()
            .is_empty();
        let changed = resolved_base != head;
        let short_base = &resolved_base[..resolved_base.len().min(10)];
        let short_head = &head[..head.len().min(10)];
        let summary = if changed {
            format!(
                "{} · {} → {}（{} 提交，{} 文件）",
                branch,
                short_base,
                short_head,
                commits.len(),
                files.len()
            )
        } else {
            format!("{} · 无提交变更（HEAD {}）", branch, short_head)
        };
        return Ok(GitOpResult {
            branch,
            head,
            before: resolved_base,
            changed,
            dirty,
            commits,
            files,
            diff_text,
            summary,
        });
    } else if action != "status" {
        return Err(ExecError::Runtime(format!("不支持的 Git 操作：{}", action)));
    }

    let dirty = !run_git_cmd(&cwd, &["status", "--porcelain"], timeout_ms, allow, &cancel)
        .await?
        .trim()
        .is_empty();
    let changed = before != head;
    let short_before = &before[..before.len().min(10)];
    let short_head = &head[..head.len().min(10)];
    let summary = if action == "pull" {
        if changed {
            format!(
                "{} 已更新 · {} → {}（{} 提交，{} 文件）",
                branch,
                short_before,
                short_head,
                commits.len(),
                files.len()
            )
        } else {
            format!("{} 已是最新 · HEAD {}", branch, short_head)
        }
    } else {
        format!(
            "{} · HEAD {}{}",
            branch,
            short_head,
            if dirty { "（工作区有修改）" } else { "（工作区干净）" }
        )
    };

    Ok(GitOpResult {
        branch,
        head,
        before,
        changed,
        dirty,
        commits,
        files,
        diff_text,
        summary,
    })
}

struct SystemGitExec;

#[async_trait]
impl NodeExecutor for SystemGitExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("git");
        let repo_dir = ctx
            .read_input("repoDir")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("repoDir").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_else(|| ".".to_string());
        let action = ctx
            .config_value("action")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_else(|| "status".to_string());
        let base_ref = ctx
            .read_input("baseRef")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("baseRef").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_default();
        let timeout_ms = ctx
            .config_value("timeoutMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(60_000);

        let res = run_git_op(ctx, repo_dir.trim(), &action, base_ref.trim(), timeout_ms).await?;
        ctx.finish_step("git", Some(res.summary.clone()));
        ctx.log(&format!("[git] {}", res.summary), "info");

        let mut out = Map::new();
        out.insert("branch".to_string(), Value::String(res.branch));
        out.insert("head".to_string(), Value::String(res.head));
        out.insert("before".to_string(), Value::String(res.before));
        out.insert("changed".to_string(), Value::Bool(res.changed));
        out.insert("dirty".to_string(), Value::Bool(res.dirty));
        out.insert("commits".to_string(), Value::Array(res.commits));
        out.insert("files".to_string(), Value::Array(res.files));
        out.insert("diffText".to_string(), Value::String(res.diff_text));
        out.insert("summary".to_string(), Value::String(res.summary));
        Ok(NodeOutcome::done(out))
    }
}

pub fn register_engineering_nodes(reg: &mut CoreRegistry) {
    let mut sync = spec(
        "file.sync",
        "同步目录",
        "file",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("source", "源目录", "Text"),
            PortSpec::new("target", "目标目录", "Text"),
            PortSpec::new("exclude", "排除规则", "Text"),
            PortSpec::new("pruneFrom", "冲突剔除目录", "Text"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("copied", "已复制", "Number"),
            PortSpec::new("skipped", "已跳过", "Number"),
            PortSpec::new("pruned", "已剔除", "Number"),
            PortSpec::new("target", "目标路径", "Text"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("sync", "同步目录文件")],
    );
    sync.defaults.insert("mode".to_string(), json!("replace"));
    reg.register(sync, Arc::new(FileSyncExec));

    let mut rename = spec(
        "file.rename-ext",
        "批量改后缀",
        "file",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("dir", "目标目录", "Text"),
            PortSpec::new("fromExt", "原后缀", "Text"),
            PortSpec::new("toExt", "新后缀", "Text"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("count", "重命名数", "Number"),
            PortSpec::new("files", "文件列表", "Text[]"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("rename", "批量重命名扩展名")],
    );
    rename.defaults.insert("recursive".to_string(), Value::Bool(true));
    rename.defaults.insert("overwrite".to_string(), Value::Bool(true));
    reg.register(rename, Arc::new(FileRenameExtExec));

    let mut hash = spec(
        "file.hash-manifest",
        "生成文件清单",
        "file",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("dir", "扫描目录", "Text"),
            PortSpec::new("exclude", "排除文件", "Text"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("manifest", "哈希清单", "JSON"),
            PortSpec::new("count", "文件数", "Number"),
            PortSpec::new("totalBytes", "总字节数", "Number"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("hash", "计算文件哈希清单")],
    );
    hash.defaults.insert("dir".to_string(), json!("."));
    hash.defaults.insert("algorithm".to_string(), json!("md5"));
    reg.register(hash, Arc::new(FileHashManifestExec));

    reg.register(
        spec(
            "file.diff-manifest",
            "对比文件清单",
            "data",
            NodeMode::Pure,
            vec![
                PortSpec::new("oldManifest", "旧清单", "JSON"),
                PortSpec::new("newManifest", "新清单", "JSON"),
            ],
            vec![
                PortSpec::new("updated", "新增与变更", "Text[]"),
                PortSpec::new("added", "新增列表", "Text[]"),
                PortSpec::new("changed", "修改列表", "Text[]"),
                PortSpec::new("removed", "删除列表", "Text[]"),
                PortSpec::new("count", "变更总数", "Number"),
                PortSpec::new("hasChanges", "是否有变更", "Boolean"),
                PortSpec::new("rows", "差异明细", "Record[]"),
                PortSpec::new("report", "差异报告", "JSON"),
            ],
            vec![StepSpec::new("diff", "比对新旧文件清单")],
        ),
        Arc::new(FileDiffManifestExec),
    );

    let mut verify = spec(
        "file.verify-zip",
        "校验压缩包",
        "file",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("path", "压缩包路径", "Text"),
            PortSpec::new("requiredEntries", "必含条目", "Text"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("valid", "是否有效", "Boolean"),
            PortSpec::new("entryCount", "条目数", "Number"),
            PortSpec::new("size", "文件大小", "Number"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("verify", "校验压缩包结构与完整性")],
    );
    verify.defaults.insert("verifyCrc".to_string(), Value::Bool(true));
    reg.register(verify, Arc::new(FileVerifyZipExec));

    let mut git = spec(
        "system.git",
        "Git 仓库操作",
        "agent",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("repoDir", "仓库目录", "Text"),
            PortSpec::new("baseRef", "对比基线提交", "Text"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("branch", "当前分支", "Text"),
            PortSpec::new("head", "当前提交", "Text"),
            PortSpec::new("before", "更新前提交", "Text"),
            PortSpec::new("changed", "是否有变更", "Boolean"),
            PortSpec::new("dirty", "工作区脏", "Boolean"),
            PortSpec::new("commits", "提交记录", "Record[]"),
            PortSpec::new("files", "变更文件", "Record[]"),
            PortSpec::new("diffText", "差异补丁", "Text"),
            PortSpec::new("summary", "摘要", "Text"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("git", "执行 Git 操作")],
    );
    git.defaults.insert("repoDir".to_string(), json!("."));
    git.defaults.insert("action".to_string(), json!("status"));
    git.defaults.insert("timeoutMs".to_string(), json!(60_000));
    reg.register(git, Arc::new(SystemGitExec));
}
