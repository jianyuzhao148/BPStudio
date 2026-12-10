use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default)]
pub struct WorkspaceAccess {
    pub workspace: Option<PathBuf>,
    pub imported_files: Vec<PathBuf>,
    pub artifact_root: Option<PathBuf>,
}

pub fn media_mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        "avif" => Some("image/avif"),
        "ico" => Some("image/x-icon"),
        "tiff" | "tif" => Some("image/tiff"),
        "heic" => Some("image/heic"),
        "heif" => Some("image/heif"),
        _ => None,
    }
}

pub fn binary_mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "glb" => Some("model/gltf-binary"),
        "gltf" => Some("model/gltf+json"),
        "fbx" | "skel" => Some("application/octet-stream"),
        "obj" | "bvh" | "atlas" | "txt" => Some("text/plain"),
        "json" => Some("application/json"),
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

pub fn normalize_cmp(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    #[cfg(windows)]
    {
        stripped.replace('/', "\\").to_lowercase()
    }
    #[cfg(not(windows))]
    {
        stripped.to_string()
    }
}

pub fn is_inside_dir(base: &Path, target: &Path) -> bool {
    let b = normalize_cmp(base);
    let t = normalize_cmp(target);
    if t == b {
        return true;
    }
    let sep = if cfg!(windows) { '\\' } else { '/' };
    let prefix = if b.ends_with(sep) {
        b
    } else {
        format!("{}{}", b, sep)
    };
    t.starts_with(&prefix)
}

fn registered_file_by_name(file_path: &str, imported_files: &[PathBuf]) -> Option<PathBuf> {
    if file_path == "."
        || file_path == ".."
        || file_path.contains('/')
        || file_path.contains('\\')
        || file_path.contains(':')
    {
        return None;
    }
    let mut matches = imported_files.iter().filter(|p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .map(|n| {
                if cfg!(windows) {
                    n.eq_ignore_ascii_case(file_path)
                } else {
                    n == file_path
                }
            })
            .unwrap_or(false)
    });
    let first = matches.next()?;
    if matches.next().is_some() {
        return None;
    }
    Some(first.clone())
}

pub fn resolve_authorized_preview_path(
    file_path: &str,
    access: &WorkspaceAccess,
    max_bytes: u64,
    allow_registered_names: bool,
) -> Option<PathBuf> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let req_path = Path::new(trimmed);
    let is_abs = req_path.is_absolute();
    let workspace = access
        .workspace
        .as_deref()
        .and_then(|w| fs::canonicalize(w).ok());
    let imported: Vec<PathBuf> = access
        .imported_files
        .iter()
        .filter_map(|p| fs::canonicalize(p).ok())
        .collect();
    let artifact_root = access
        .artifact_root
        .clone()
        .unwrap_or_else(|| std::env::temp_dir().join("bpstudio-artifacts"));
    let resolved_artifact_root = fs::canonicalize(&artifact_root).unwrap_or(artifact_root);

    let candidate = if is_abs {
        Some(req_path.to_path_buf())
    } else {
        workspace.as_ref().map(|base| base.join(req_path))
    };

    let mut target = candidate.as_deref().and_then(|p| fs::canonicalize(p).ok());
    let mut matched_registered = false;

    if target.is_none() && !is_abs && allow_registered_names {
        if let Some(reg) = registered_file_by_name(trimmed, &access.imported_files) {
            if let Ok(canon) = fs::canonicalize(&reg) {
                target = Some(canon);
                matched_registered = true;
            }
        }
    }

    let resolved = target?;
    let in_workspace = workspace
        .as_ref()
        .map(|base| is_inside_dir(base, &resolved))
        .unwrap_or(false);
    let resolved_cmp = normalize_cmp(&resolved);
    let in_imported = imported.iter().any(|p| normalize_cmp(p) == resolved_cmp);
    let in_artifacts = is_inside_dir(&resolved_artifact_root, &resolved);
    let file_granted = is_abs && (in_imported || in_artifacts);

    if !in_workspace && !file_granted && !matched_registered {
        return None;
    }

    let meta = fs::metadata(&resolved).ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    Some(resolved)
}

/// Resolves a read/write path strictly inside the workspace (or explicitly imported files for reads).
pub fn resolve_workspace_io_path(
    file_path: &str,
    workspace: Option<&Path>,
    imported_files: &[PathBuf],
    for_write: bool,
) -> Result<PathBuf, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("文件路径不能为空".to_string());
    }
    let req = Path::new(trimmed);
    let base = workspace
        .map(|w| fs::canonicalize(w).unwrap_or_else(|_| w.to_path_buf()))
        .ok_or_else(|| "尚未设置蓝图工作目录，无法读写本地文件".to_string())?;

    let candidate = if req.is_absolute() {
        req.to_path_buf()
    } else {
        base.join(req)
    };

    if for_write {
        // Resolve the deepest existing ancestor to prevent symlink escapes.
        let mut probe = candidate.as_path();
        let mut tail: Vec<std::ffi::OsString> = Vec::new();
        while !probe.exists() {
            if let Some(name) = probe.file_name() {
                tail.push(name.to_os_string());
            } else {
                break;
            }
            match probe.parent() {
                Some(p) if !p.as_os_str().is_empty() => probe = p,
                _ => break,
            }
        }
        let mut resolved = fs::canonicalize(probe).unwrap_or_else(|_| probe.to_path_buf());
        for part in tail.into_iter().rev() {
            if part == ".." {
                resolved.pop();
            } else if part != "." {
                resolved.push(part);
            }
        }
        if !is_inside_dir(&base, &resolved) {
            return Err(format!("禁止写入工作目录之外的路径：{}", trimmed));
        }
        Ok(resolved)
    } else {
        let resolved = fs::canonicalize(&candidate).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("ENOENT: 找不到文件 {}", trimmed)
            } else {
                format!("无法读取路径 {}：{}", trimmed, e)
            }
        })?;
        let in_ws = is_inside_dir(&base, &resolved);
        let cmp = normalize_cmp(&resolved);
        let in_imported = imported_files.iter().any(|f| {
            fs::canonicalize(f)
                .map(|c| normalize_cmp(&c) == cmp)
                .unwrap_or(false)
        });
        if !in_ws && !in_imported {
            return Err(format!("禁止读取工作目录之外的路径：{}", trimmed));
        }
        Ok(resolved)
    }
}

/// Strips sensitive API keys / tokens from child process environments unless explicitly allowlisted.
pub fn filter_child_env(
    source: &HashMap<String, String>,
    allowlist: &[String],
) -> HashMap<String, String> {
    let secret_hints = [
        "KEY", "TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL", "AUTH", "COOKIE", "SESSION",
    ];
    let mut out = HashMap::new();
    for (k, v) in source {
        let upper = k.to_ascii_uppercase();
        let allowed = allowlist.iter().any(|a| a.eq_ignore_ascii_case(k));
        let looks_secret = secret_hints.iter().any(|h| upper.contains(h));
        if allowed || !looks_secret {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}
