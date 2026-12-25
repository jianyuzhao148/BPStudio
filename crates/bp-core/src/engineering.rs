use crate::engine::{CoreRegistry, ExecError, NodeContext, NodeExecutor, NodeOutcome};
use crate::file_targets;
use crate::security::{filter_child_env, is_inside_dir};
use crate::types::{NodeMode, NodeSpec, PortSpec, StepSpec};
use async_trait::async_trait;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use md5::{Digest as _, Md5};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Read, Write as _};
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
    raw.split(['\r', '\n', ',', ';'])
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

fn blueprint_dir(ctx: &NodeContext<'_>) -> Result<PathBuf, ExecError> {
    crate::security::resolve_dir_path(".", ctx.workspace_path().as_deref()).map_err(ExecError::Runtime)
}

fn resolve_existing_dir(base: &Path, input: &str, label: &str) -> Result<PathBuf, ExecError> {
    let candidate = base.join(input);
    let resolved = fs::canonicalize(&candidate)
        .map_err(|_| ExecError::Runtime(format!("{}不存在：{}", label, input)))?;
    if !resolved.is_dir() {
        return Err(ExecError::Runtime(format!(
            "{}不是有效文件夹：{}",
            label, input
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
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_rel_files(root, &path, out)?;
        } else if ft.is_file() {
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
        let source = ctx.read_input("source").await?;
        let source = file_targets::parse(source.as_ref())
            .map_err(|_| ExecError::Runtime("请设置有效的源目录".into()))?;
        let (_, dst_dir) = ctx.resolved_file_target().await?;
        let mode_value = ctx.config_value("mode");
        let mode = file_targets::sync_mode(mode_value.as_ref())
            .map_err(ExecError::Runtime)?.to_owned();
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

        let base = blueprint_dir(ctx)?;
        let src_dir = file_targets::resolve("file.sync", source, Some(&base))
            .map_err(ExecError::Runtime)?;
        if !src_dir.is_dir() {
            return Err(ExecError::Runtime(format!("源目录不存在：{source}")));
        }
        let rel_dst = dst_dir
            .strip_prefix(&base)
            .map(to_posix)
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| if dst_dir == base { ".".to_string() } else { to_posix(&dst_dir) });

        file_targets::check_sync(Some(&base), Some(&src_dir), &dst_dir, &mode)
            .map_err(ExecError::Runtime)?;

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

                #[allow(clippy::too_many_arguments)]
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
                        let Ok(ft) = entry.file_type() else {
                            continue;
                        };
                        if ft.is_symlink() {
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
                        if ft.is_dir() {
                            fs::create_dir_all(&dest)
                                .map_err(|e| ExecError::Runtime(format!("创建子目录失败：{}", e)))?;
                            walk_copy(
                                src_root, dst_root, &full, mode, excludes, prune_set, cancel,
                                copied, skipped, pruned,
                            )?;
                        } else if ft.is_file() {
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
        let (dir, target_dir) = ctx.resolved_file_target().await?;
        let from = ctx.read_input("fromExt").await?;
        let to = ctx.read_input("toExt").await?;
        let src_ext = file_targets::extension(from.as_ref().unwrap_or(&Value::Null))
            .map_err(ExecError::Runtime)?.to_lowercase();
        let dst_ext = file_targets::extension(to.as_ref().unwrap_or(&Value::Null))
            .map_err(ExecError::Runtime)?;
        file_targets::check_extensions(&src_ext, &dst_ext).map_err(ExecError::Runtime)?;

        let recursive = ctx
            .config_value("recursive")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let overwrite = ctx
            .config_value("overwrite")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let demo = ctx.is_demo();

        if !target_dir.is_dir() {
            return Err(ExecError::Runtime(format!("目标目录不存在：{dir}")));
        }

        let mut renamed = Vec::new();
        #[allow(clippy::too_many_arguments)]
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
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_symlink() {
                    continue;
                }
                let full = entry.path();
                if ft.is_dir() {
                    if recursive {
                        walk_rename(
                            root, base, &full, src_ext, dst_ext, recursive, overwrite, demo, out,
                        )?;
                    }
                } else if ft.is_file() {
                    let Some(stem) = name
                        .char_indices()
                        .rev()
                        .find(|&(idx, _)| idx > 0 && name[idx..].to_lowercase() == src_ext)
                        .map(|(idx, _)| &name[..idx])
                    else {
                        continue;
                    };
                    let next_name = format!("{}{}", stem, dst_ext);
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
            &target_dir,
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

        let base = blueprint_dir(ctx)?;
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
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_symlink() {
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
                if ft.is_dir() {
                    walk_hash(root, &full, algo, excludes, manifest, count, total_bytes)?;
                } else if ft.is_file() {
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
    let base = blueprint_dir(ctx)?;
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
        if base_ref.starts_with('-') {
            return Err(ExecError::Runtime(format!("无效的 Git 基线引用：{}", base_ref)));
        }
        let rev_spec = format!("{}^{{commit}}", base_ref);
        let resolved_base = run_git_cmd(
            &cwd,
            &["rev-parse", "--verify", "--end-of-options", &rev_spec],
            timeout_ms,
            allow,
            &cancel,
        )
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
        let short_base: String = resolved_base.chars().take(10).collect();
        let short_head: String = head.chars().take(10).collect();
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

// ---------------------------------------------------------------------------
// 7. file.ops (exists / copy / move / remove / mkdir)
// ---------------------------------------------------------------------------
fn copy_path_recursive(src: &Path, dst: &Path, overwrite: bool) -> Result<(), ExecError> {
    if src.is_dir() {
        fs::create_dir_all(dst).map_err(|e| ExecError::Runtime(format!("创建目录失败：{}", e)))?;
        for entry in fs::read_dir(src).map_err(|e| ExecError::Runtime(format!("读取目录失败：{}", e)))? {
            let entry = entry.map_err(|e| ExecError::Runtime(format!("遍历目录失败：{}", e)))?;
            let ft = entry.file_type().map_err(|e| ExecError::Runtime(e.to_string()))?;
            if ft.is_symlink() {
                continue;
            }
            let child_dst = dst.join(entry.file_name());
            copy_path_recursive(&entry.path(), &child_dst, overwrite)?;
        }
        Ok(())
    } else {
        if dst.exists() && !overwrite {
            return Ok(());
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| ExecError::Runtime(format!("创建父目录失败：{}", e)))?;
        }
        fs::copy(src, dst).map_err(|e| ExecError::Runtime(format!("复制文件失败：{}", e)))?;
        Ok(())
    }
}

struct FileOpsExec;

#[async_trait]
impl NodeExecutor for FileOpsExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("ops");
        let op = ctx
            .config_value("op")
            .and_then(|v| v.as_str().map(|s| s.trim().to_ascii_lowercase()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "exists".to_string());
        let raw_path = ctx
            .read_input("path")
            .await?
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .or_else(|| ctx.config_value("path").and_then(|v| v.as_str().map(|s| s.trim().to_string())))
            .unwrap_or_default();
        if raw_path.is_empty() {
            return Err(ExecError::Runtime("文件路径不能为空".to_string()));
        }
        let raw_target = ctx
            .read_input("target")
            .await?
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .or_else(|| {
                ctx.config_value("target")
                    .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            })
            .unwrap_or_default();
        let overwrite = ctx
            .config_value("overwrite")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let recursive = ctx
            .config_value("recursive")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let mut out = Map::new();
        match op.as_str() {
            "exists" => {
                if ctx.is_demo() {
                    out.insert("exists".into(), Value::Bool(true));
                    out.insert("isDir".into(), Value::Bool(false));
                    out.insert("isFile".into(), Value::Bool(true));
                    out.insert("size".into(), json!(0));
                    out.insert("path".into(), Value::String(raw_path));
                } else {
                    let resolved = crate::security::resolve_workspace_io_path(
                        &raw_path,
                        ctx.workspace_path().as_deref(),
                        &[],
                        true,
                    )
                    .map_err(ExecError::Runtime)?;
                    let meta = fs::metadata(&resolved).ok();
                    let exists = meta.is_some();
                    let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
                    let is_file = meta.as_ref().map(|m| m.is_file()).unwrap_or(false);
                    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
                    out.insert("exists".into(), Value::Bool(exists));
                    out.insert("isDir".into(), Value::Bool(is_dir));
                    out.insert("isFile".into(), Value::Bool(is_file));
                    out.insert("size".into(), json!(size));
                    out.insert("path".into(), Value::String(raw_path.clone()));
                }
                ctx.finish_step("ops", Some(format!("检查 {}", out["exists"])));
            }
            "mkdir" => {
                if !ctx.is_demo() {
                    let dst = ctx.resolve_workspace_path(&raw_path, true)?;
                    fs::create_dir_all(&dst)
                        .map_err(|e| ExecError::Runtime(format!("创建目录失败：{}", e)))?;
                }
                out.insert("exists".into(), Value::Bool(true));
                out.insert("isDir".into(), Value::Bool(true));
                out.insert("isFile".into(), Value::Bool(false));
                out.insert("size".into(), json!(0));
                out.insert("path".into(), Value::String(raw_path.clone()));
                ctx.finish_step("ops", Some(format!("已创建目录 {}", raw_path)));
            }
            "copy" | "move" => {
                if raw_target.is_empty() {
                    return Err(ExecError::Runtime("复制/移动操作必须填写 target 目标路径".to_string()));
                }
                if !ctx.is_demo() {
                    let src = ctx.resolve_workspace_path(&raw_path, false)?;
                    let dst = ctx.resolve_workspace_path(&raw_target, true)?;
                    if src == dst {
                        return Err(ExecError::Runtime("源路径与目标路径相同".to_string()));
                    }
                    if src.is_dir() && is_inside_dir(&src, &dst) {
                        return Err(ExecError::Runtime("目标目录不能位于源目录内部".to_string()));
                    }
                    if op == "move" {
                        if dst.exists() {
                            if !overwrite {
                                return Err(ExecError::Runtime(format!("目标已存在：{}", raw_target)));
                            }
                            if dst.is_dir() {
                                fs::remove_dir_all(&dst)
                                    .map_err(|e| ExecError::Runtime(format!("清理旧目标失败：{}", e)))?;
                            } else {
                                fs::remove_file(&dst)
                                    .map_err(|e| ExecError::Runtime(format!("清理旧目标失败：{}", e)))?;
                            }
                        }
                        if let Some(parent) = dst.parent() {
                            fs::create_dir_all(parent)
                                .map_err(|e| ExecError::Runtime(format!("创建父目录失败：{}", e)))?;
                        }
                        if fs::rename(&src, &dst).is_err() {
                            copy_path_recursive(&src, &dst, overwrite)?;
                            if src.is_dir() {
                                fs::remove_dir_all(&src)
                                    .map_err(|e| ExecError::Runtime(format!("移除源目录失败：{}", e)))?;
                            } else {
                                fs::remove_file(&src)
                                    .map_err(|e| ExecError::Runtime(format!("移除源文件失败：{}", e)))?;
                            }
                        }
                    } else {
                        copy_path_recursive(&src, &dst, overwrite)?;
                    }
                    let meta = fs::metadata(&dst).ok();
                    out.insert("exists".into(), Value::Bool(meta.is_some()));
                    out.insert("isDir".into(), Value::Bool(meta.as_ref().map(|m| m.is_dir()).unwrap_or(false)));
                    out.insert("isFile".into(), Value::Bool(meta.as_ref().map(|m| m.is_file()).unwrap_or(false)));
                    out.insert("size".into(), json!(meta.as_ref().map(|m| m.len()).unwrap_or(0)));
                } else {
                    out.insert("exists".into(), Value::Bool(true));
                    out.insert("isDir".into(), Value::Bool(false));
                    out.insert("isFile".into(), Value::Bool(true));
                    out.insert("size".into(), json!(0));
                }
                out.insert("path".into(), Value::String(raw_target.clone()));
                ctx.finish_step("ops", Some(format!("{} -> {}", raw_path, raw_target)));
            }
            "remove" => {
                if !ctx.is_demo() {
                    let dst = ctx.resolve_workspace_path(&raw_path, true)?;
                    let base = ctx.workspace_path().and_then(|p| p.canonicalize().ok());
                    if dst.parent().is_none() || base.as_deref().is_some_and(|b| is_inside_dir(&dst, b)) {
                        return Err(ExecError::Runtime("禁止删除磁盘根目录、蓝图目录或其上级目录".to_string()));
                    }
                    if dst.exists() {
                        if dst.is_dir() {
                            if recursive {
                                fs::remove_dir_all(&dst)
                                    .map_err(|e| ExecError::Runtime(format!("删除目录失败：{}", e)))?;
                            } else {
                                fs::remove_dir(&dst)
                                    .map_err(|e| ExecError::Runtime(format!("删除空目录失败：{}", e)))?;
                            }
                        } else {
                            fs::remove_file(&dst)
                                .map_err(|e| ExecError::Runtime(format!("删除文件失败：{}", e)))?;
                        }
                    }
                }
                out.insert("exists".into(), Value::Bool(false));
                out.insert("isDir".into(), Value::Bool(false));
                out.insert("isFile".into(), Value::Bool(false));
                out.insert("size".into(), json!(0));
                out.insert("path".into(), Value::String(raw_path.clone()));
                ctx.finish_step("ops", Some(format!("已删除 {}", raw_path)));
            }
            other => {
                return Err(ExecError::Runtime(format!(
                    "不支持的文件操作类型「{}」，可选值：exists | copy | move | remove | mkdir",
                    other
                )));
            }
        }
        Ok(NodeOutcome::done(out))
    }
}

// ---------------------------------------------------------------------------
// 8. file.archive (pure-Rust zip / unzip with zip-slip & zip-bomb guards)
// ---------------------------------------------------------------------------
fn write_zip_entries(entries: &[(String, Vec<u8>)]) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    let mut central: Vec<u8> = Vec::new();
    if entries.len() > u16::MAX as usize {
        return Err("ZIP 条目数超过 65535 上限".to_string());
    }
    for (name, raw) in entries {
        let name_bytes = name.as_bytes();
        if name_bytes.len() > u16::MAX as usize {
            return Err(format!("ZIP 条目名过长：{}", name));
        }
        let crc = crc32fast::hash(raw);
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
        enc.write_all(raw)
            .map_err(|e| format!("压缩条目 {} 失败：{}", name, e))?;
        let compressed = enc
            .finish()
            .map_err(|e| format!("完成压缩 {} 失败：{}", name, e))?;
        let (method, data): (u16, &[u8]) = if compressed.len() < raw.len() {
            (8, &compressed)
        } else {
            (0, raw)
        };
        let local_offset = out.len() as u32;
        let comp_len = data.len() as u32;
        let uncomp_len = raw.len() as u32;
        let name_len = name_bytes.len() as u16;
        // Local file header (UTF-8 flag 0x0800)
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0x0800u16.to_le_bytes());
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&comp_len.to_le_bytes());
        out.extend_from_slice(&uncomp_len.to_le_bytes());
        out.extend_from_slice(&name_len.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name_bytes);
        out.extend_from_slice(data);

        // Central directory header
        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0x0800u16.to_le_bytes());
        central.extend_from_slice(&method.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&comp_len.to_le_bytes());
        central.extend_from_slice(&uncomp_len.to_le_bytes());
        central.extend_from_slice(&name_len.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&local_offset.to_le_bytes());
        central.extend_from_slice(name_bytes);
    }
    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    let count = entries.len() as u16;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    Ok(out)
}

fn extract_zip_bytes(data: &[u8], dest_dir: &Path) -> Result<Vec<String>, String> {
    inspect_zip_bytes(data, &[], true)?;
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
    let eocd = eocd_off.ok_or_else(|| "无效的 ZIP 压缩包".to_string())?;
    let cd_size = read_u32_le(tail, eocd + 12) as usize;
    let cd_offset = read_u32_le(tail, eocd + 16) as usize;
    let cd = &data[cd_offset..cd_offset + cd_size];
    fs::create_dir_all(dest_dir).map_err(|e| format!("创建解压目录失败：{}", e))?;
    let canon_dest = fs::canonicalize(dest_dir).unwrap_or_else(|_| dest_dir.to_path_buf());

    let mut pos = 0usize;
    let mut extracted = Vec::new();
    while pos < cd.len() {
        let method = read_u16_le(cd, pos + 10);
        let comp_size = read_u32_le(cd, pos + 20) as usize;
        let uncomp_size = read_u32_le(cd, pos + 24) as u64;
        let name_len = read_u16_le(cd, pos + 28) as usize;
        let extra_len = read_u16_le(cd, pos + 30) as usize;
        let comment_len = read_u16_le(cd, pos + 32) as usize;
        let local_offset = read_u32_le(cd, pos + 42) as usize;
        let name = String::from_utf8_lossy(&cd[pos + 46..pos + 46 + name_len]).to_string();
        pos += 46 + name_len + extra_len + comment_len;

        // Zip-slip guard: forbid absolute paths, drive prefixes, and `..`
        let norm_name = name.replace('\\', "/");
        if norm_name.starts_with('/')
            || norm_name.contains(':')
            || norm_name.split('/').any(|seg| seg == "..")
        {
            return Err(format!("安全拦截：ZIP 条目包含非法路径穿越：{}", name));
        }
        let mut out_path = canon_dest.clone();
        for seg in norm_name.split('/').filter(|s| !s.is_empty()) {
            out_path.push(seg);
        }
        if !is_inside_dir(&canon_dest, &out_path) {
            return Err(format!("安全拦截：ZIP 解压路径越界：{}", name));
        }
        if norm_name.ends_with('/') {
            fs::create_dir_all(&out_path).map_err(|e| format!("创建目录失败：{}", e))?;
            continue;
        }
        let l_name_len = read_u16_le(data, local_offset + 26) as usize;
        let l_extra_len = read_u16_le(data, local_offset + 28) as usize;
        let data_pos = local_offset + 30 + l_name_len + l_extra_len;
        let compressed = &data[data_pos..data_pos + comp_size];
        let content: Vec<u8> = match method {
            0 => compressed.to_vec(),
            8 => {
                let mut dec = DeflateDecoder::new(compressed);
                let mut buf = Vec::with_capacity((uncomp_size as usize).min(1024 * 1024));
                dec.read_to_end(&mut buf)
                    .map_err(|e| format!("解压条目 {} 失败：{}", name, e))?;
                buf
            }
            _ => return Err(format!("不支持的 ZIP 压缩方式 {}：{}", method, name)),
        };
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{}", e))?;
        }
        fs::write(&out_path, &content).map_err(|e| format!("写入解压文件失败：{}", e))?;
        extracted.push(norm_name);
    }
    Ok(extracted)
}

fn collect_zip_source(root: &Path, cur: &Path, entries: &mut Vec<(String, Vec<u8>)>) -> Result<(), String> {
    if cur.is_file() {
        let name = cur
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("file")
            .to_string();
        let bytes = fs::read(cur).map_err(|e| format!("读取文件失败：{}", e))?;
        entries.push((name, bytes));
        return Ok(());
    }
    let mut items: Vec<_> = fs::read_dir(cur)
        .map_err(|e| format!("读取目录失败：{}", e))?
        .filter_map(|e| e.ok())
        .collect();
    items.sort_by_key(|e| e.file_name());
    for item in items {
        let ft = item.file_type().map_err(|e| e.to_string())?;
        if ft.is_symlink() {
            continue;
        }
        let full = item.path();
        if ft.is_dir() {
            collect_zip_source(root, &full, entries)?;
        } else if ft.is_file() {
            let rel = full
                .strip_prefix(root)
                .map(to_posix)
                .unwrap_or_else(|_| item.file_name().to_string_lossy().to_string());
            let bytes = fs::read(&full).map_err(|e| format!("读取文件失败：{}", e))?;
            entries.push((rel, bytes));
        }
    }
    Ok(())
}

struct FileArchiveExec;

#[async_trait]
impl NodeExecutor for FileArchiveExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("archive");
        let action = ctx
            .config_value("action")
            .and_then(|v| v.as_str().map(|s| s.trim().to_ascii_lowercase()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "zip".to_string());
        let source = ctx
            .read_input("source")
            .await?
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .or_else(|| {
                ctx.config_value("source")
                    .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            })
            .unwrap_or_default();
        let target = ctx
            .read_input("target")
            .await?
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .or_else(|| {
                ctx.config_value("target")
                    .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            })
            .unwrap_or_default();
        if source.is_empty() || target.is_empty() {
            return Err(ExecError::Runtime("打包/解压必须同时指定 source 与 target 路径".to_string()));
        }

        let mut out = Map::new();
        match action.as_str() {
            "zip" => {
                if ctx.is_demo() {
                    out.insert("path".into(), Value::String(target));
                    out.insert("entryCount".into(), json!(0));
                    out.insert("size".into(), json!(0));
                    out.insert("files".into(), Value::Array(Vec::new()));
                } else {
                    let src = ctx.resolve_workspace_path(&source, false)?;
                    let mut entries = Vec::new();
                    collect_zip_source(&src, &src, &mut entries).map_err(ExecError::Runtime)?;
                    let names: Vec<Value> = entries.iter().map(|(n, _)| Value::String(n.clone())).collect();
                    let bytes = write_zip_entries(&entries).map_err(ExecError::Runtime)?;
                    ctx.write_workspace_bytes(&target, &bytes).await?;
                    out.insert("path".into(), Value::String(target.clone()));
                    out.insert("entryCount".into(), json!(entries.len()));
                    out.insert("size".into(), json!(bytes.len()));
                    out.insert("files".into(), Value::Array(names));
                }
                ctx.finish_step("archive", Some(format!("已打包 {} 条目", out["entryCount"])));
            }
            "unzip" => {
                if ctx.is_demo() {
                    out.insert("path".into(), Value::String(target));
                    out.insert("entryCount".into(), json!(0));
                    out.insert("size".into(), json!(0));
                    out.insert("files".into(), Value::Array(Vec::new()));
                } else {
                    let bytes = ctx.read_workspace_bytes(&source).await?;
                    let dst = ctx.resolve_workspace_path(&target, true)?;
                    let extracted = extract_zip_bytes(&bytes, &dst).map_err(ExecError::Runtime)?;
                    let count = extracted.len();
                    let files: Vec<Value> = extracted.into_iter().map(Value::String).collect();
                    out.insert("path".into(), Value::String(target.clone()));
                    out.insert("entryCount".into(), json!(count));
                    out.insert("size".into(), json!(bytes.len()));
                    out.insert("files".into(), Value::Array(files));
                }
                ctx.finish_step("archive", Some(format!("已解压 {} 个文件", out["entryCount"])));
            }
            other => {
                return Err(ExecError::Runtime(format!(
                    "不支持的压缩操作「{}」，可选值：zip | unzip",
                    other
                )));
            }
        }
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

    let mut fops = spec(
        "file.ops",
        "文件操作",
        "file",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("path", "路径", "Text"),
            PortSpec::new("target", "目标路径", "Text"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("exists", "是否存在", "Boolean"),
            PortSpec::new("isDir", "是否目录", "Boolean"),
            PortSpec::new("isFile", "是否文件", "Boolean"),
            PortSpec::new("size", "字节数", "Number"),
            PortSpec::new("path", "结果路径", "Text"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("ops", "执行文件系统操作")],
    );
    fops.defaults.insert("op".to_string(), json!("exists"));
    fops.defaults.insert("overwrite".to_string(), Value::Bool(true));
    fops.defaults.insert("recursive".to_string(), Value::Bool(true));
    reg.register(fops, Arc::new(FileOpsExec));

    let mut archive = spec(
        "file.archive",
        "打包 / 解压 ZIP",
        "file",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("source", "源路径", "Text"),
            PortSpec::new("target", "目标路径", "Text"),
        ],
        vec![
            exec_done(),
            PortSpec::new("failed", "失败", "Exec"),
            PortSpec::new("path", "输出路径", "Text"),
            PortSpec::new("entryCount", "条目数", "Number"),
            PortSpec::new("size", "字节数", "Number"),
            PortSpec::new("files", "文件列表", "Text[]"),
            PortSpec::new("error", "错误信息", "Text"),
        ],
        vec![StepSpec::new("archive", "执行 ZIP 打包或解压")],
    );
    archive.defaults.insert("action".to_string(), json!("zip"));
    reg.register(archive, Arc::new(FileArchiveExec));
}
