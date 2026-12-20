use super::{ExecServices, PluginShared};
use crate::engine::CancelToken;
use crate::security::{filter_child_env, is_inside_dir, parse_command_args, resolve_workspace_io_path};
use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;
use uuid::Uuid;

// ============================================================================
// Host services exposed to plugins (`host.*` requests), gated by declared permissions
// ============================================================================

/// Binary payloads cross the JSON channel as `{ "__bpBytes": "<base64>" }`.
pub fn encode_bytes(bytes: &[u8]) -> Value {
    json!({ "__bpBytes": base64::engine::general_purpose::STANDARD.encode(bytes) })
}

pub fn decode_bytes(v: &Value) -> Result<Vec<u8>, String> {
    match v {
        Value::Object(m) if m.contains_key("__bpBytes") => base64::engine::general_purpose::STANDARD
            .decode(m.get("__bpBytes").and_then(|x| x.as_str()).unwrap_or(""))
            .map_err(|e| format!("二进制数据解码失败：{}", e)),
        Value::String(s) => Ok(s.as_bytes().to_vec()),
        Value::Array(a) => Ok(a.iter().filter_map(|x| x.as_u64().map(|n| n as u8)).collect()),
        Value::Null => Ok(Vec::new()),
        _ => Err("无效的二进制数据".to_string()),
    }
}

fn require_perm(shared: &PluginShared, perm: &str, method: &str) -> Result<(), String> {
    if shared.has_perm(perm) {
        Ok(())
    } else {
        Err(format!(
            "插件未在 manifest.permissions 中声明「{}」权限，禁止调用 {}",
            perm, method
        ))
    }
}

fn exec_scope(shared: &PluginShared, params: &Value) -> Result<ExecServices, String> {
    let id = params.get("execId").and_then(|v| v.as_str()).unwrap_or("");
    shared
        .execs
        .lock()
        .unwrap()
        .get(id)
        .cloned()
        .ok_or_else(|| "该宿主服务只能在节点执行期间调用".to_string())
}

fn read_path(params: &Value, key: &str) -> Result<String, String> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "请设置文件路径".to_string())
}

fn canonical_string(p: &Path) -> String {
    std::fs::canonicalize(p)
        .unwrap_or_else(|_| p.to_path_buf())
        .to_string_lossy()
        .to_string()
}

fn is_artifact_rel(rel: &Path) -> bool {
    let norm = format!("/{}/", rel.to_string_lossy().replace('\\', "/").to_ascii_lowercase());
    norm.contains("/.bps/artifacts/") || norm.contains("/.bpstudio-outputs/")
}

async fn read_workspace_bytes(params: &Value, key: &str, shared: &PluginShared) -> Result<Vec<u8>, String> {
    let scope = exec_scope(shared, params)?;
    let rel = read_path(params, key)?;
    let target = resolve_workspace_io_path(&rel, scope.workspace.as_deref(), &scope.imported_files, false)?;
    tokio::fs::read(&target)
        .await
        .map_err(|e| format!("读取文件失败（{}）：{}", rel, e))
}

async fn write_workspace_bytes(params: &Value, bytes: &[u8], shared: &PluginShared) -> Result<Value, String> {
    let scope = exec_scope(shared, params)?;
    let rel = read_path(params, "path")?;
    if scope.demo {
        return Ok(json!(rel));
    }
    let target = resolve_workspace_io_path(&rel, scope.workspace.as_deref(), &scope.imported_files, true)?;
    if let Some(parent) = target.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("无法创建目录：{}", e))?;
    }
    let tmp = target.with_extension(format!("bpwrite-{}.tmp", Uuid::new_v4()));
    tokio::fs::write(&tmp, bytes)
        .await
        .map_err(|e| format!("写入文件失败：{}", e))?;
    if let Err(first_err) = tokio::fs::rename(&tmp, &target).await {
        let _ = tokio::fs::remove_file(&target).await;
        if let Err(second_err) = tokio::fs::rename(&tmp, &target).await {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(format!("写入文件失败：{}（重试：{}）", first_err, second_err));
        }
    }
    Ok(json!(canonical_string(&target)))
}

fn list_dir_sync(base: &Path, current: &Path, exts: &HashSet<String>, recursive: bool, files: &mut Vec<Value>, images: &mut Vec<Value>) {
    const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "tiff", "tif", "avif", "heic", "heif", "ico"];
    let Ok(rd) = std::fs::read_dir(current) else { return };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let full = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(".blueprint-") {
            continue;
        }
        if let Ok(rel) = full.strip_prefix(base) {
            if is_artifact_rel(rel) {
                continue;
            }
        }
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            if recursive {
                list_dir_sync(base, &full, exts, recursive, files, images);
            }
            continue;
        }
        if !ft.is_file() {
            continue;
        }
        let ext = full
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if !exts.is_empty() && !exts.contains(&ext) {
            continue;
        }
        let Ok(canon) = std::fs::canonicalize(&full) else { continue };
        if !is_inside_dir(base, &canon) {
            continue;
        }
        let p = canon.to_string_lossy().to_string();
        files.push(json!({ "kind": "file", "path": p }));
        if IMAGE_EXTS.contains(&ext.as_str()) {
            images.push(json!({ "kind": "image", "path": p }));
        }
    }
}

async fn host_exec(shared: &PluginShared, params: &Value) -> Result<Value, String> {
    let scope = exec_scope(shared, params)?;
    let command = params
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "请填写要执行的命令".to_string())?
        .to_string();
    if scope.demo {
        return Ok(json!({
            "stdout": "",
            "stderr": "",
            "exitCode": 0,
            "demo": true,
        }));
    }
    let args: Vec<String> = match params.get("args") {
        Some(Value::Array(a)) => a.iter().map(|v| v.as_str().map(|s| s.to_string()).unwrap_or_else(|| v.to_string())).collect(),
        Some(Value::String(s)) => parse_command_args(s),
        _ => Vec::new(),
    };
    let cwd = match params.get("cwd").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => Some(resolve_workspace_io_path(c, scope.workspace.as_deref(), &scope.imported_files, false)?),
        None => scope.workspace.clone(),
    };
    let timeout_ms = params.get("timeoutMs").and_then(|v| v.as_u64()).unwrap_or(30_000).clamp(100, 3_600_000);
    let host_env: HashMap<String, String> = std::env::vars().collect();
    let env = filter_child_env(&host_env, &scope.env_allowlist);
    let mut cmd = Command::new(&command);
    cmd.args(&args)
        .env_clear()
        .envs(&env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(ref d) = cwd {
        cmd.current_dir(d);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let child = cmd
        .spawn()
        .map_err(|e| format!("无法启动命令「{}」：{}", command, e))?;
    let wait = tokio::time::timeout(Duration::from_millis(timeout_ms), child.wait_with_output());
    let out = tokio::select! {
        r = wait => r,
        _ = scope.cancel.cancelled() => return Err("运行已停止".to_string()),
    };
    let out = out
        .map_err(|_| format!("命令执行超时 ({} ms)", timeout_ms))?
        .map_err(|e| format!("命令执行失败：{}", e))?;
    Ok(json!({
        "stdout": String::from_utf8_lossy(&out.stdout),
        "stderr": String::from_utf8_lossy(&out.stderr),
        "exitCode": out.status.code().unwrap_or(-1),
    }))
}

async fn host_http(params: &Value, cancel: Option<CancelToken>) -> Result<Value, String> {
    let url = params.get("url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("HTTP 请求地址必须以 http:// 或 https:// 开头".to_string());
    }
    let method = params.get("method").and_then(|v| v.as_str()).unwrap_or("GET").to_ascii_uppercase();
    let timeout_ms = params.get("timeoutMs").and_then(|v| v.as_u64()).unwrap_or(15_000).max(100);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{}", e))?;
    let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| format!("无效 HTTP 方法：{}", method))?;
    let mut req = client.request(m, &url);
    let mut has_ct = false;
    if let Some(h) = params.get("headers").and_then(|v| v.as_object()) {
        for (k, v) in h {
            if k.eq_ignore_ascii_case("content-type") {
                has_ct = true;
            }
            req = req.header(k, v.as_str().map(|s| s.to_string()).unwrap_or_else(|| v.to_string()));
        }
    }
    if !matches!(method.as_str(), "GET" | "HEAD") {
        match params.get("body") {
            None | Some(Value::Null) => {}
            Some(Value::String(s)) if s.is_empty() => {}
            Some(Value::String(s)) => req = req.body(s.clone()),
            Some(other) => {
                if !has_ct {
                    req = req.header("Content-Type", "application/json");
                }
                req = req.body(serde_json::to_string(other).unwrap_or_default());
            }
        }
    }
    let send = req.send();
    let resp = match cancel {
        Some(ref tok) => tokio::select! {
            r = send => r,
            _ = tok.cancelled() => return Err("运行已停止".to_string()),
        },
        None => send.await,
    }
    .map_err(|e| {
        if e.is_timeout() {
            format!("HTTP 请求超时 ({} ms)", timeout_ms)
        } else {
            format!("HTTP 请求失败：{}", e)
        }
    })?;
    let status = resp.status();
    let text = match cancel {
        Some(tok) => tokio::select! {
            r = resp.text() => r.unwrap_or_default(),
            _ = tok.cancelled() => return Err("运行已停止".to_string()),
        },
        None => resp.text().await.unwrap_or_default(),
    };
    if !status.is_success() {
        return Err(format!(
            "HTTP {} {}{}",
            status.as_u16(),
            status.canonical_reason().unwrap_or(""),
            if text.is_empty() { String::new() } else { format!(" · {}", text.chars().take(140).collect::<String>()) }
        ));
    }
    Ok(json!({ "status": status.as_u16(), "text": text }))
}

fn base_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(path)
        .to_string()
}

/// Files resolved relative to the blueprint directory (or explicit absolute paths) travel directly to the isolated worker.
async fn host_run_worker(shared: &PluginShared, params: &Value) -> Result<Value, String> {
    let scope = exec_scope(shared, params)?;
    let handler = scope.worker_service.ok_or("当前节点未声明或未提供插件计算服务")?;
    let mut files = Vec::new();
    if let Some(paths) = params.get("files").and_then(Value::as_array) {
        if !paths.is_empty() {
            require_perm(shared, "fs", "host.runWorker.files")?;
        }
        for item in paths {
            let path = item.as_str().ok_or("文件路径无效")?;
            let target = resolve_workspace_io_path(path, scope.workspace.as_deref(), &scope.imported_files, false)?;
            let bytes = tokio::fs::read(target).await.map_err(|e| format!("读取文件失败（{path}）：{e}"))?;
            files.push(encode_bytes(&bytes));
        }
    }
    let payload = json!({"request":params["request"], "files":files});
    tokio::select! {
        r = handler(payload) => r,
        _ = scope.cancel.cancelled() => Err("运行已停止".to_string()),
    }
}

pub(super) async fn serve_host_request(shared: &PluginShared, method: &str, params: &Value) -> Result<Value, String> {
    match method {
        "host.readText" => {
            require_perm(shared, "fs", method)?;
            let b = read_workspace_bytes(params, "path", shared).await?;
            Ok(json!(String::from_utf8_lossy(&b)))
        }
        "host.readBinary" => {
            require_perm(shared, "fs", method)?;
            let b = read_workspace_bytes(params, "path", shared).await?;
            Ok(encode_bytes(&b))
        }
        "host.writeText" => {
            require_perm(shared, "fs", method)?;
            let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
            write_workspace_bytes(params, text.as_bytes(), shared).await
        }
        "host.writeBinary" => {
            require_perm(shared, "fs", method)?;
            let bytes = decode_bytes(params.get("bytes").unwrap_or(&Value::Null))?;
            write_workspace_bytes(params, &bytes, shared).await
        }
        "host.listDir" => {
            require_perm(shared, "fs", method)?;
            let scope = exec_scope(shared, params)?;
            let dir = params.get("dir").and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(".");
            let target = crate::security::resolve_dir_path(dir, scope.workspace.as_deref())?;
            let exts: HashSet<String> = match params.get("extensions") {
                Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str()).map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase()).filter(|s| !s.is_empty()).collect(),
                Some(Value::String(s)) => s.split(',').map(|x| x.trim().trim_start_matches('.').to_ascii_lowercase()).filter(|x| !x.is_empty()).collect(),
                _ => HashSet::new(),
            };
            let recursive = params.get("recursive").and_then(|v| v.as_bool()).unwrap_or(false);
            let (files, images) = tokio::task::spawn_blocking(move || {
                let mut files = Vec::new();
                let mut images = Vec::new();
                list_dir_sync(&target, &target, &exts, recursive, &mut files, &mut images);
                (files, images)
            })
            .await
            .map_err(|e| e.to_string())?;
            Ok(json!({ "files": files, "images": images }))
        }
        "host.saveArtifact" => {
            require_perm(shared, "fs", method)?;
            let scope = exec_scope(shared, params)?;
            let bytes = decode_bytes(params.get("bytes").unwrap_or(&Value::Null))?;
            let raw_name = params.get("filename").and_then(|v| v.as_str()).unwrap_or("artifact.bin");
            let clean: String = base_name(raw_name)
                .chars()
                .map(|c| if "<>:\"/\\|?*".contains(c) { '_' } else { c })
                .collect();
            if scope.demo {
                return Ok(json!(format!("[demo] {}", clean)));
            }
            let (stem, ext) = match clean.rfind('.') {
                Some(i) if i > 0 => (clean[..i].to_string(), clean[i..].to_string()),
                _ => (clean.clone(), String::new()),
            };
            let folder = match scope.workspace {
                Some(w) => w.join(".bps").join("artifacts").join(&scope.artifact_group),
                None => std::env::temp_dir().join("bpstudio-artifacts").join(&scope.artifact_group),
            };
            tokio::fs::create_dir_all(&folder).await.map_err(|e| format!("无法创建产物目录：{}", e))?;
            let target = folder.join(format!("{}-{}{}", stem, &Uuid::new_v4().simple().to_string()[..8], ext));
            tokio::fs::write(&target, &bytes).await.map_err(|e| format!("写入产物失败：{}", e))?;
            Ok(json!(canonical_string(&target)))
        }
        "host.exec" => {
            require_perm(shared, "exec", method)?;
            host_exec(shared, params).await
        }
        "host.http" => {
            require_perm(shared, "network", method)?;
            let scope = exec_scope(shared, params)?;
            if scope.demo {
                return Ok(json!({ "status": 200, "text": "", "demo": true }));
            }
            host_http(params, Some(scope.cancel)).await
        }
        "host.runWorker" => {
            require_perm(shared, "ui", method)?;
            host_run_worker(shared, params).await
        }
        other => Err(format!("未知宿主服务：{}", other)),
    }
}


#[cfg(test)]
mod tests {
    use super::*;
    use super::super::*;
    use tokio::sync::Mutex;
    use std::collections::{HashMap, VecDeque};
    use std::sync::atomic::{AtomicBool, AtomicU64};
    use crate::engine::CancelToken;

    fn test_shared_with_perms(perms: &[&str], exec: Option<(&str, ExecServices)>) -> PluginShared {
        let mut child = Command::new(if cfg!(windows) { "cmd" } else { "sh" })
            .args(if cfg!(windows) { &["/C", "exit 0"][..] } else { &["-c", "exit 0"][..] })
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn dummy child");
        let stdin = child.stdin.take().expect("stdin");
        let mut execs = HashMap::new();
        if let Some((id, svc)) = exec {
            execs.insert(id.to_string(), svc);
        }
        PluginShared {
            label: std::sync::RwLock::new("test-plugin".into()),
            stdin: Mutex::new(stdin),
            child: std::sync::Mutex::new(Some(child)),
            pending: std::sync::Mutex::new(HashMap::new()),
            execs: std::sync::Mutex::new(execs),
            watches: std::sync::Mutex::new(HashMap::new()),
            permissions: std::sync::RwLock::new(perms.iter().map(|s| s.to_string()).collect()),
            alive: AtomicBool::new(true),
            next_id: AtomicU64::new(1),
            stderr_tail: std::sync::Mutex::new(VecDeque::new()),
        }
    }

    #[tokio::test]
    async fn host_callbacks_require_active_exec_id_and_honor_demo_mode() {
        let tmp = std::env::temp_dir().join(format!("bp-host-scope-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let (tx, _rx) = mpsc::unbounded_channel();
        let demo_svc = ExecServices {
            workspace: Some(tmp.clone()),
            imported_files: Vec::new(),
            demo: true,
            env_allowlist: Vec::new(),
            artifact_group: "demo-test".into(),
            cancel: CancelToken::new(),
            worker_service: None,
            notif: tx,
        };
        let shared = test_shared_with_perms(&["fs", "exec", "network"], Some(("demo-exec", demo_svc)));

        // Omitting execId must be rejected even when plugin supplies its own `workspace`
        for (method, params) in [
            ("host.writeText", json!({ "workspace": tmp, "path": "escape.txt", "text": "pwn" })),
            ("host.readText", json!({ "workspace": tmp, "path": "escape.txt" })),
            ("host.listDir", json!({ "workspace": tmp, "dir": "." })),
            ("host.saveArtifact", json!({ "workspace": tmp, "filename": "a.bin", "bytes": "abc" })),
            ("host.exec", json!({ "workspace": tmp, "command": "echo", "args": ["hi"] })),
            ("host.http", json!({ "url": "http://127.0.0.1:1/nope" })),
        ] {
            let err = match serve_host_request(&shared, method, &params).await {
                Err(e) => e,
                Ok(v) => panic!("{method} without execId must fail, got {v}"),
            };
            assert!(err.contains("节点执行期间"), "{method}: {err}");
        }
        assert!(!tmp.join("escape.txt").exists());

        // Demo mode must short-circuit side-effect callbacks without touching disk/process/network
        let saved = serve_host_request(
            &shared,
            "host.saveArtifact",
            &json!({ "execId": "demo-exec", "filename": "out.bin", "bytes": "abc" }),
        )
        .await
        .expect("demo saveArtifact");
        assert!(saved.as_str().unwrap_or("").contains("[demo]"));
        assert!(!tmp.join(".bps").exists());

        let exec_res = serve_host_request(
            &shared,
            "host.exec",
            &json!({ "execId": "demo-exec", "command": "nonexistent-binary-xyz" }),
        )
        .await
        .expect("demo exec");
        assert_eq!(exec_res["demo"], json!(true));

        let http_res = serve_host_request(
            &shared,
            "host.http",
            &json!({ "execId": "demo-exec", "url": "http://127.0.0.1:1/nope" }),
        )
        .await
        .expect("demo http");
        assert_eq!(http_res["demo"], json!(true));

        shared.kill_child_sync();
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
