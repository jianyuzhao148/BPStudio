use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default)]
pub struct WorkspaceAccess {
    pub workspace: Option<PathBuf>,
    pub imported_files: Vec<PathBuf>,
    pub runtime_output_files: Vec<PathBuf>,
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

pub fn binary_mime_for_ext(
    ext: &str,
    plugin_id: &str,
    specs: &HashMap<String, crate::types::NodeSpec>,
) -> Option<&'static str> {
    let allowed = specs.values()
        .filter(|node| node.plugin_id.as_deref() == Some(plugin_id))
        .filter_map(|node| node.web_preview.as_ref())
        .any(|preview| preview.extensions.iter().any(|e| e.eq_ignore_ascii_case(ext)));
    if !allowed || ext.is_empty() {
        return None;
    }
    Some(match ext {
        "txt" => "text/plain",
        "json" => "application/json",
        _ => media_mime_for_ext(ext).unwrap_or("application/octet-stream"),
    })
}

pub fn normalize_cmp(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let owned: std::borrow::Cow<'_, str> = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        std::borrow::Cow::Owned(format!(r"\\{rest}"))
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        std::borrow::Cow::Borrowed(rest)
    } else {
        raw
    };
    #[cfg(windows)]
    {
        owned.replace('/', "\\").to_lowercase()
    }
    #[cfg(not(windows))]
    {
        owned.into_owned()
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
    let runtime_outputs: Vec<PathBuf> = access
        .runtime_output_files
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
    let in_runtime_outputs = runtime_outputs
        .iter()
        .any(|p| normalize_cmp(p) == resolved_cmp);
    let in_artifacts = is_inside_dir(&resolved_artifact_root, &resolved);
    let file_granted = in_runtime_outputs || (is_abs && (in_imported || in_artifacts));

    if !in_workspace && !file_granted && !matched_registered {
        return None;
    }

    let meta = fs::metadata(&resolved).ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    Some(resolved)
}

/// Absolute paths are explicit. Relative paths use the blueprint parent, or process cwd for drafts.
/// Preview grants are checked separately in resolve_authorized_preview_path.
pub fn resolve_dir_path(dir: &str, base: Option<&Path>) -> Result<PathBuf, String> {
    let dir = if dir.trim().is_empty() { "." } else { dir.trim() };
    let path = resolve_workspace_io_path(dir, base, &[], false)?;
    if !path.is_dir() {
        return Err(format!("不是有效目录：{}", dir));
    }
    Ok(path)
}

pub fn resolve_workspace_io_path(
    file_path: &str,
    workspace: Option<&Path>,
    _imported_files: &[PathBuf],
    for_write: bool,
) -> Result<PathBuf, String> {
    let trimmed = file_path.trim();
    if trimmed.is_empty() {
        return Err("文件路径不能为空".to_string());
    }
    let req = Path::new(trimmed);
    let candidate = if req.is_absolute() {
        req.to_path_buf()
    } else {
        let base = match workspace {
            Some(path) => path.to_path_buf(),
            None => std::env::current_dir().map_err(|e| format!("无法读取当前目录：{}", e))?,
        };
        base.join(req)
    };

    if for_write {
        resolve_output_path(&candidate).map_err(|e| format!("无法解析写入路径 {trimmed}：{e}"))
    } else {
        let resolved = fs::canonicalize(&candidate).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                format!("ENOENT: 找不到文件 {}", trimmed)
            } else {
                format!("无法读取路径 {}：{}", trimmed, e)
            }
        })?;
        Ok(resolved)
    }
}

/// Resolve existing prefixes before handling `..`. A missing directory may be
/// cancelled by a parent step, exposing an existing symlink further along.
fn resolve_output_path(candidate: &Path) -> std::io::Result<PathBuf> {
    use std::io::{Error, ErrorKind};
    use std::path::Component;

    let absolute = if candidate.is_absolute() {
        candidate.to_owned()
    } else {
        std::env::current_dir()?.join(candidate)
    };
    for ancestor in absolute.ancestors() {
        let mut resolved = match fs::canonicalize(ancestor) {
            Ok(path) => path,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        let suffix = absolute.strip_prefix(ancestor).expect("ancestor is a prefix");
        for part in suffix.components() {
            if resolved.exists() && !resolved.is_dir() {
                return Err(Error::new(ErrorKind::NotADirectory, "上级路径不是目录"));
            }
            match part {
                Component::ParentDir => { resolved.pop(); }
                Component::Normal(name) => {
                    resolved.push(name);
                    match fs::symlink_metadata(&resolved) {
                        Ok(_) => resolved = fs::canonicalize(&resolved)?,
                        Err(e) if e.kind() == ErrorKind::NotFound => {}
                        Err(e) => return Err(e),
                    }
                }
                _ => {}
            }
        }
        return Ok(resolved);
    }
    Err(Error::new(ErrorKind::NotFound, "找不到有效的上级目录"))
}

/// Strips sensitive API keys / tokens from child process environments unless explicitly allowlisted.
pub fn filter_child_env(
    source: &HashMap<String, String>,
    allowlist: &[String],
) -> HashMap<String, String> {
    static KEY_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    static PREFIX_RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let key_re = KEY_RE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)(?:^|_)(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|ACCESS_?KEY|CLIENT_SECRET|AUTH_TOKEN|BEARER|CREDENTIAL|COOKIE|SESSION_KEY)(?:$|_)",
        )
        .unwrap()
    });
    let prefix_re = PREFIX_RE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)^(?:OPENAI|ANTHROPIC|DEEPSEEK|GEMINI|GOOGLE_API|AWS_SECRET|AWS_SESSION|AWS_ACCESS|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|NPM_TOKEN|HF_TOKEN|HUGGINGFACE_TOKEN|AZURE_.*KEY|STRIPE_.*KEY|SLACK_.*TOKEN)",
        )
        .unwrap()
    });
    let mut out = HashMap::new();
    for (k, v) in source {
        let allowed = allowlist.iter().any(|a| a.eq_ignore_ascii_case(k));
        let looks_secret = key_re.is_match(k) || prefix_re.is_match(k);
        if allowed || !looks_secret {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecRiskReport {
    pub risky: bool,
    pub reasons: Vec<String>,
}

pub fn command_base_name(command: &str) -> String {
    let raw = command.trim().trim_matches(|c| c == '"' || c == '\'');
    if raw.is_empty() {
        return String::new();
    }
    let last = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".com", ".ps1", ".sh"] {
        if let Some(stem) = last.strip_suffix(ext) {
            return stem.to_string();
        }
    }
    last
}

/// 1:1 port of `sdk/exec-safety.cjs` `classifyExecRisk` for high-risk command human-confirmation gates.
pub fn classify_exec_risk(command: &str, args: &str) -> ExecRiskReport {
    let base = command_base_name(command);
    if base.is_empty() {
        return ExecRiskReport {
            risky: false,
            reasons: Vec::new(),
        };
    }
    let mut reasons: Vec<String> = Vec::new();
    let push_unique = |list: &mut Vec<String>, msg: String| {
        if !list.contains(&msg) {
            list.push(msg);
        }
    };

    let destructive = [
        "rm", "del", "erase", "rmdir", "rd", "format", "diskpart", "mkfs", "dd", "shred", "cipher",
        "shutdown", "reboot", "poweroff", "halt", "reg", "regedit", "sc", "net", "bcdedit",
        "takeown", "icacls", "chown",
    ];
    let shells = [
        "cmd", "powershell", "pwsh", "bash", "sh", "zsh", "fish", "wsl", "mshta", "wscript",
        "cscript",
    ];

    if destructive.contains(&base.as_str()) {
        push_unique(&mut reasons, format!("高危系统/删除命令（{}）", base));
    }
    if shells.contains(&base.as_str()) {
        push_unique(&mut reasons, format!("Shell 解释器直接执行（{}）", base));
    }
    if base == "chmod" {
        let r777 = regex::Regex::new(r"(?:^|\s)777(?:\s|$)").unwrap();
        let r_rec = regex::Regex::new(r"(?:^|\s)-[a-zA-Z]*R").unwrap();
        if r777.is_match(args) || r_rec.is_match(args) {
            push_unique(&mut reasons, "大范围权限修改（chmod）".to_string());
        }
    }
    if base == "git" {
        if regex::Regex::new(r"(?i)\breset\b[^\n]*--hard\b").unwrap().is_match(args) {
            push_unique(&mut reasons, "Git 硬重置（git reset --hard）".to_string());
        }
        if regex::Regex::new(r"(?i)\bclean\b[^\n]*-[a-zA-Z]*[fd]").unwrap().is_match(args) {
            push_unique(&mut reasons, "Git 清理未追踪文件（git clean）".to_string());
        }
        if regex::Regex::new(r"(?i)\bpush\b[^\n]*(?:--force(?:-with-lease)?|(?:^|\s)-f(?:\s|$))")
            .unwrap()
            .is_match(args)
        {
            push_unique(&mut reasons, "Git 强制推送（git push --force）".to_string());
        }
    }
    if matches!(base.as_str(), "npm" | "pnpm" | "yarn")
        && regex::Regex::new(r"(?i)\bpublish\b").unwrap().is_match(args)
    {
        push_unique(&mut reasons, format!("包发布操作（{} publish）", base));
    }
    if base == "docker"
        && regex::Regex::new(r"(?i)\b(?:rm|rmi|system\s+prune)\b").unwrap().is_match(args)
        && regex::Regex::new(r"(?i)(?:--force|--all|(?:^|\s)-f(?:\s|$))")
            .unwrap()
            .is_match(args)
    {
        push_unique(&mut reasons, "Docker 强制清理命令".to_string());
    }
    if matches!(base.as_str(), "curl" | "wget")
        && regex::Regex::new(r"(?i)\|\s*(?:sh|bash|zsh|pwsh|powershell)\b")
            .unwrap()
            .is_match(args)
    {
        push_unique(&mut reasons, "远程脚本管道执行风险".to_string());
    }
    if regex::Regex::new(
        r"(?i)\b(?:rm\s+-[a-zA-Z]*r[a-zA-Z]*f|rm\s+-[a-zA-Z]*f[a-zA-Z]*r|del\s+/[sqf]|rmdir\s+/s|remove-item\b[^\n]*-recurse|format\s+[a-z]:)\b",
    )
    .unwrap()
    .is_match(args)
    {
        push_unique(&mut reasons, "参数包含递归删除/格式化指令".to_string());
    }

    ExecRiskReport {
        risky: !reasons.is_empty(),
        reasons,
    }
}

/// Splits a CLI argument string respecting single/double quotes without invoking a shell.
pub fn parse_command_args(raw: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut has_token = false;
    let mut chars = raw.chars().peekable();

    while let Some(ch) = chars.next() {
        match quote {
            Some(q) => {
                if ch == q {
                    quote = None;
                } else if ch == '\\' && q == '"' {
                    if let Some(&next) = chars.peek() {
                        if next == '"' || next == '\\' {
                            current.push(chars.next().unwrap());
                        } else {
                            current.push(ch);
                        }
                    } else {
                        current.push(ch);
                    }
                } else {
                    current.push(ch);
                }
            }
            None => {
                if ch.is_whitespace() {
                    if has_token {
                        args.push(std::mem::take(&mut current));
                        has_token = false;
                    }
                } else if ch == '"' || ch == '\'' {
                    quote = Some(ch);
                    has_token = true;
                } else {
                    current.push(ch);
                    has_token = true;
                }
            }
        }
    }
    if has_token {
        args.push(current);
    }
    args
}

/// Checks whether a Python executable name is an allowed standard Python binary.
pub fn is_allowed_python_bin(python_bin: &str) -> bool {
    let raw = python_bin.trim();
    if raw.is_empty() {
        return true;
    }
    let base = command_base_name(raw);
    regex::Regex::new(r"(?i)^(?:python(?:\d+(?:\.\d+)*)?|py|pypy\d*)$")
        .unwrap()
        .is_match(&base)
}

/// 1:1 port of `sdk/exec-safety.cjs` `classifyScriptRisk` for Python script human-confirmation gates.
pub fn classify_script_risk(language: &str, code: &str, python_bin: &str) -> ExecRiskReport {
    if language != "python" {
        return ExecRiskReport {
            risky: false,
            reasons: Vec::new(),
        };
    }
    let mut reasons: Vec<String> = Vec::new();
    let push_unique = |list: &mut Vec<String>, msg: String| {
        if !list.contains(&msg) {
            list.push(msg);
        }
    };
    if !python_bin.trim().is_empty() && !is_allowed_python_bin(python_bin) {
        push_unique(
            &mut reasons,
            format!("非标准 Python 可执行文件（{}）", python_bin.trim()),
        );
    }
    if regex::Regex::new(r"\b(?:subprocess|pty|os\.system|os\.popen|os\.spawn\w*|os\.exec\w*)\b")
        .unwrap()
        .is_match(code)
    {
        push_unique(
            &mut reasons,
            "调用系统子进程或 Shell 命令（subprocess / os.system）".to_string(),
        );
    }
    if regex::Regex::new(
        r"\b(?:shutil\.rmtree|os\.remove|os\.unlink|os\.rmdir|os\.removedirs|os\.chmod|os\.chown)\b",
    )
    .unwrap()
    .is_match(code)
        || regex::Regex::new(r"\.(?:unlink|rmdir|write_text|write_bytes)\s*\(")
            .unwrap()
            .is_match(code)
        || regex::Regex::new(r#"\bopen\s*\([^)]*["'][wax+][^"']*["']"#)
            .unwrap()
            .is_match(code)
    {
        push_unique(&mut reasons, "包含文件写入、删除或权限修改操作".to_string());
    }
    if regex::Regex::new(r"\.\.[\\/]").unwrap().is_match(code) {
        push_unique(&mut reasons, "脚本路径包含上级目录穿越（..）".to_string());
    }
    if regex::Regex::new(r"\b(?:ctypes|cffi|importlib|__import__)\b")
        .unwrap()
        .is_match(code)
        || regex::Regex::new(r"\b(?:eval|exec)\s*\(").unwrap().is_match(code)
    {
        push_unique(
            &mut reasons,
            "包含动态导入、动态代码执行或原生 FFI 调用".to_string(),
        );
    }
    if regex::Regex::new(r"\b(?:socket|urllib|http\.client|requests|httpx|aiohttp)\b")
        .unwrap()
        .is_match(code)
    {
        push_unique(&mut reasons, "包含网络访问模块调用".to_string());
    }
    ExecRiskReport {
        risky: !reasons.is_empty(),
        reasons,
    }
}
