use crate::state::{AppState, TabLocation};
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};

const MAX_MEDIA_BYTES: u64 = 10 * 1024 * 1024;
const MAX_BINARY_BYTES: u64 = 64 * 1024 * 1024;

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

fn canonicalize_lossless(path: &Path) -> Option<PathBuf> {
    fs::canonicalize(path).ok()
}

fn normalize_cmp(path: &Path) -> String {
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

fn registered_file_by_name(file_path: &str, imported_files: &[String]) -> Option<String> {
    if file_path == "."
        || file_path == ".."
        || file_path.contains('/')
        || file_path.contains('\\')
        || file_path.contains(':')
    {
        return None;
    }
    let mut matches = imported_files.iter().filter(|f| {
        Path::new(f)
            .file_name()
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
    loc: Option<&TabLocation>,
    max_bytes: u64,
    allow_registered_names: bool,
) -> Option<PathBuf> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let req_path = Path::new(trimmed);
    let is_abs = req_path.is_absolute();
    let workspace = loc
        .and_then(|l| l.workspace.as_deref())
        .and_then(|w| canonicalize_lossless(Path::new(w)));
    let imported: Vec<PathBuf> = loc
        .map(|l| {
            l.imported_files
                .iter()
                .filter_map(|f| canonicalize_lossless(Path::new(f)))
                .collect()
        })
        .unwrap_or_default();

    let artifact_root = {
        let dir = std::env::temp_dir().join("bpstudio-artifacts");
        canonicalize_lossless(&dir).unwrap_or(dir)
    };

    let candidate = if is_abs {
        Some(req_path.to_path_buf())
    } else {
        workspace.as_ref().map(|base| base.join(req_path))
    };

    let mut target = candidate.as_deref().and_then(canonicalize_lossless);
    let mut matched_registered = false;

    if target.is_none() && !is_abs && allow_registered_names {
        if let Some(imported_strs) = loc.map(|l| l.imported_files.as_slice()) {
            if let Some(reg) = registered_file_by_name(trimmed, imported_strs) {
                if let Some(canon) = canonicalize_lossless(Path::new(&reg)) {
                    target = Some(canon);
                    matched_registered = true;
                }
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
    let in_artifacts = is_inside_dir(&artifact_root, &resolved);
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

pub fn build_media_preview_url(state: &AppState, tab_id: &str, file_path: &str) -> Option<String> {
    let loc = state.get_location(tab_id);
    let resolved = resolve_authorized_preview_path(file_path, loc.as_ref(), MAX_MEDIA_BYTES, false)?;
    let ext = resolved
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    media_mime_for_ext(&ext)?;

    let encoded_tab = utf8_percent_encode(tab_id, NON_ALPHANUMERIC).to_string();
    let encoded_path = utf8_percent_encode(file_path, NON_ALPHANUMERIC).to_string();
    #[cfg(windows)]
    {
        Some(format!(
            "http://bpmedia.localhost/{}?p={}",
            encoded_tab, encoded_path
        ))
    }
    #[cfg(not(windows))]
    {
        Some(format!(
            "bpmedia://localhost/{}?p={}",
            encoded_tab, encoded_path
        ))
    }
}

pub fn handle_bpmedia_request(
    state: &AppState,
    uri: &tauri::http::Uri,
) -> tauri::http::Response<Vec<u8>> {
    let not_found = || {
        tauri::http::Response::builder()
            .status(404)
            .body(Vec::new())
            .unwrap()
    };

    let tab_raw = uri.path().trim_start_matches('/');
    let tab_id = match percent_decode_str(tab_raw).decode_utf8() {
        Ok(s) => s.into_owned(),
        Err(_) => return not_found(),
    };
    let query = match uri.query() {
        Some(q) => q,
        None => return not_found(),
    };
    let file_encoded = match query.split('&').find_map(|pair| pair.strip_prefix("p=")) {
        Some(v) => v,
        None => return not_found(),
    };
    let file_path = match percent_decode_str(file_encoded).decode_utf8() {
        Ok(s) => s.into_owned(),
        Err(_) => return not_found(),
    };

    let loc = state.get_location(&tab_id);
    let resolved =
        match resolve_authorized_preview_path(&file_path, loc.as_ref(), MAX_MEDIA_BYTES, false) {
            Some(p) => p,
            None => return not_found(),
        };
    let ext = match resolved.extension().and_then(|e| e.to_str()) {
        Some(e) => e.to_ascii_lowercase(),
        None => return not_found(),
    };
    let mime = match media_mime_for_ext(&ext) {
        Some(m) => m,
        None => return not_found(),
    };
    let bytes = match fs::read(&resolved) {
        Ok(b) => b,
        Err(_) => return not_found(),
    };

    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", mime)
        .header("Cache-Control", "no-store")
        .header("Access-Control-Allow-Origin", "*")
        .body(bytes)
        .unwrap()
}

pub fn read_binary_preview_framed(state: &AppState, tab_id: &str, file_path: &str) -> Vec<u8> {
    let loc = state.get_location(tab_id);
    let resolved =
        match resolve_authorized_preview_path(file_path, loc.as_ref(), MAX_BINARY_BYTES, true) {
            Some(p) => p,
            None => return Vec::new(),
        };
    let ext = match resolved.extension().and_then(|e| e.to_str()) {
        Some(e) => e.to_ascii_lowercase(),
        None => return Vec::new(),
    };
    let mime = match binary_mime_for_ext(&ext) {
        Some(m) => m,
        None => return Vec::new(),
    };
    let name = resolved
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("asset")
        .to_string();
    let bytes = match fs::read(&resolved) {
        Ok(b) => b,
        Err(_) => return Vec::new(),
    };
    let header = json!({ "name": name, "ext": ext, "mime": mime }).to_string();
    let header_bytes = header.as_bytes();
    let mut framed = Vec::with_capacity(4 + header_bytes.len() + bytes.len());
    framed.extend_from_slice(&(header_bytes.len() as u32).to_le_bytes());
    framed.extend_from_slice(header_bytes);
    framed.extend_from_slice(&bytes);
    framed
}

pub fn read_mocap_asset_bytes(state: &AppState, filename: &str) -> Result<Vec<u8>, String> {
    let safe = filename.trim();
    if safe != "vision_wasm_internal.wasm" && safe != "pose_landmarker_full.task" {
        return Err(format!("未授权的动捕资源：{}", safe));
    }
    let candidates = [
        state.app_root_dir.join("renderer").join("mocap").join(safe),
        state.app_root_dir.join("tauri-dist").join("mocap").join(safe),
    ];
    for candidate in candidates {
        if let Ok(bytes) = fs::read(&candidate) {
            return Ok(bytes);
        }
    }
    Err(format!("找不到动捕资源文件：{}", safe))
}
