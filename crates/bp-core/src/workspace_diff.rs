use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::UNIX_EPOCH;

const DEFAULT_MAX_FILES: usize = 4_000;
const MAX_DIFF_TEXT: usize = 16_384;
const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".bps",
    "__pycache__",
    ".venv",
    "venv",
    ".idea",
    ".vscode",
];

#[derive(Debug, Clone)]
pub struct FileStamp {
    size: u64,
    mtime_ms: u128,
}

#[derive(Debug, Clone)]
pub struct GitDirtyEntry {
    xy: String,
    kind: String,
    size: u64,
    mtime_ms: u128,
}

#[derive(Debug, Clone)]
pub enum WorkspaceSnapshot {
    Git {
        root: PathBuf,
        head: Option<String>,
        dirty: HashMap<String, GitDirtyEntry>,
    },
    Fs {
        root: PathBuf,
        max_files: usize,
        files: HashMap<String, FileStamp>,
    },
    Skipped {
        reason: String,
    },
}

#[derive(Debug, Clone)]
pub struct WorkspaceChange {
    pub kind: String, // "create" | "update" | "delete"
    pub path: String,
}

#[derive(Debug, Clone)]
pub struct WorkspaceDiff {
    pub mode: String,
    pub summary: String,
    pub diff_text: String,
    pub changes: Vec<WorkspaceChange>,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    Some(FileStamp {
        size: meta.len(),
        mtime_ms,
    })
}

fn run_git(root: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(root);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd.output().ok()?;
    if out.status.success() {
        Some(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        None
    }
}

fn read_git_status_map(root: &Path) -> Option<HashMap<String, GitDirtyEntry>> {
    let raw = run_git(
        root,
        &[
            "-c",
            "core.quotepath=false",
            "status",
            "--porcelain=v1",
            "-uall",
        ],
    )?;
    let mut map = HashMap::new();
    for line in raw.lines() {
        if line.len() < 4 {
            continue;
        }
        let xy = line[..2].to_string();
        let mut rel = line[3..].trim().to_string();
        if let Some((_, dest)) = rel.split_once(" -> ") {
            rel = dest.trim().to_string();
        }
        rel = rel.trim_matches('"').replace('\\', "/");
        if rel.is_empty() {
            continue;
        }
        let kind = if xy == "??" || xy.contains('A') {
            "create"
        } else if xy.contains('D') {
            "delete"
        } else {
            "update"
        };
        let stamp = file_stamp(&root.join(&rel)).unwrap_or(FileStamp {
            size: 0,
            mtime_ms: 0,
        });
        map.insert(
            rel,
            GitDirtyEntry {
                xy,
                kind: kind.to_string(),
                size: stamp.size,
                mtime_ms: stamp.mtime_ms,
            },
        );
    }
    Some(map)
}

fn scan_fs(root: &Path, max_files: usize) -> Result<HashMap<String, FileStamp>, ()> {
    let mut out = HashMap::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if IGNORED_DIRS.iter().any(|ig| *ig == name) {
                    continue;
                }
                stack.push(path);
            } else if ft.is_file() {
                if out.len() >= max_files {
                    return Err(());
                }
                if let Ok(rel) = path.strip_prefix(root) {
                    let rel_str = rel.to_string_lossy().replace('\\', "/");
                    if let Some(st) = file_stamp(&path) {
                        out.insert(rel_str, st);
                    }
                }
            }
        }
    }
    Ok(out)
}

pub fn capture_workspace_snapshot(root: &Path) -> WorkspaceSnapshot {
    let resolved = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    if !resolved.is_dir() {
        return WorkspaceSnapshot::Skipped {
            reason: "工作目录不存在".to_string(),
        };
    }
    if let Some(dirty) = read_git_status_map(&resolved) {
        let head = run_git(&resolved, &["rev-parse", "--verify", "HEAD"])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        return WorkspaceSnapshot::Git {
            root: resolved,
            head,
            dirty,
        };
    }
    match scan_fs(&resolved, DEFAULT_MAX_FILES) {
        Ok(files) => WorkspaceSnapshot::Fs {
            root: resolved,
            max_files: DEFAULT_MAX_FILES,
            files,
        },
        Err(()) => WorkspaceSnapshot::Skipped {
            reason: format!(
                "非 Git 工作区文件数超过 {}，已自动跳过扫描防卡顿",
                DEFAULT_MAX_FILES
            ),
        },
    }
}

pub fn diff_workspace_snapshot(before: &WorkspaceSnapshot) -> Option<WorkspaceDiff> {
    match before {
        WorkspaceSnapshot::Skipped { .. } => None,
        WorkspaceSnapshot::Git { root, head, dirty } => {
            let after_dirty = read_git_status_map(root)?;
            let mut changes = Vec::new();
            for (path, cur) in &after_dirty {
                match dirty.get(path) {
                    None => changes.push(WorkspaceChange {
                        kind: cur.kind.clone(),
                        path: path.clone(),
                    }),
                    Some(prev) => {
                        if prev.xy != cur.xy
                            || prev.size != cur.size
                            || prev.mtime_ms != cur.mtime_ms
                        {
                            changes.push(WorkspaceChange {
                                kind: cur.kind.clone(),
                                path: path.clone(),
                            });
                        }
                    }
                }
            }
            for path in dirty.keys() {
                if !after_dirty.contains_key(path) {
                    let exists = root.join(path).exists();
                    changes.push(WorkspaceChange {
                        kind: if exists { "update" } else { "delete" }.to_string(),
                        path: path.clone(),
                    });
                }
            }
            changes.sort_by(|a, b| a.path.cmp(&b.path));
            if changes.is_empty() {
                return None;
            }
            let tracked: Vec<String> = changes
                .iter()
                .filter(|c| {
                    c.kind != "create"
                        || after_dirty
                            .get(&c.path)
                            .map(|e| e.xy != "??")
                            .unwrap_or(false)
                })
                .take(20)
                .map(|c| c.path.clone())
                .collect();
            let mut diff_text = String::new();
            if !tracked.is_empty() {
                let mut args = vec!["-c", "core.quotepath=false", "diff"];
                if head.is_some() {
                    args.push("HEAD");
                }
                args.push("--unified=2");
                args.push("--");
                let refs: Vec<&str> = tracked.iter().map(|s| s.as_str()).collect();
                args.extend(refs);
                if let Some(txt) = run_git(root, &args) {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        diff_text = trimmed.chars().take(MAX_DIFF_TEXT).collect();
                    }
                }
            }
            let summary = format_summary(&changes, "（Git）");
            Some(WorkspaceDiff {
                mode: "git".to_string(),
                summary,
                diff_text,
                changes,
            })
        }
        WorkspaceSnapshot::Fs {
            root,
            max_files,
            files,
        } => {
            let after = scan_fs(root, *max_files).ok()?;
            let mut changes = Vec::new();
            for (path, cur) in &after {
                match files.get(path) {
                    None => changes.push(WorkspaceChange {
                        kind: "create".to_string(),
                        path: path.clone(),
                    }),
                    Some(prev) => {
                        if prev.size != cur.size || prev.mtime_ms != cur.mtime_ms {
                            changes.push(WorkspaceChange {
                                kind: "update".to_string(),
                                path: path.clone(),
                            });
                        }
                    }
                }
            }
            for path in files.keys() {
                if !after.contains_key(path) {
                    changes.push(WorkspaceChange {
                        kind: "delete".to_string(),
                        path: path.clone(),
                    });
                }
            }
            changes.sort_by(|a, b| a.path.cmp(&b.path));
            if changes.is_empty() {
                return None;
            }
            let summary = format_summary(&changes, "");
            let diff_text = changes
                .iter()
                .take(100)
                .map(|c| {
                    let sym = match c.kind.as_str() {
                        "create" => "+",
                        "delete" => "-",
                        _ => "~",
                    };
                    format!("{} {}", sym, c.path)
                })
                .collect::<Vec<_>>()
                .join("\n");
            Some(WorkspaceDiff {
                mode: "fs".to_string(),
                summary,
                diff_text,
                changes,
            })
        }
    }
}

fn format_summary(changes: &[WorkspaceChange], suffix: &str) -> String {
    let created = changes.iter().filter(|c| c.kind == "create").count();
    let updated = changes.iter().filter(|c| c.kind == "update").count();
    let deleted = changes.iter().filter(|c| c.kind == "delete").count();
    let mut parts = Vec::new();
    if created > 0 {
        parts.push(format!("新增 {}", created));
    }
    if updated > 0 {
        parts.push(format!("修改 {}", updated));
    }
    if deleted > 0 {
        parts.push(format!("删除 {}", deleted));
    }
    format!("{}{}", parts.join(" · "), suffix)
}

pub fn workspace_diff_to_trace_data(diff: &WorkspaceDiff) -> Value {
    let list: Vec<Value> = diff
        .changes
        .iter()
        .take(100)
        .map(|c| json!({ "kind": c.kind, "path": c.path }))
        .collect();
    json!({
        "mode": diff.mode,
        "changes": list,
        "totalChanges": diff.changes.len(),
    })
}
