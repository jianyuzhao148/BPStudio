use crate::security::is_inside_dir;
use crate::types::NodeSpec;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const SDK_VERSION: &str = "0.2.0";
pub const ENGINE_VERSION: &str = "0.1.0";

pub const RESERVED_NAMESPACES: &[&str] = &[
    "flow", "trigger", "data", "file", "csv", "excel", "xml", "text", "json", "debug", "net",
    "system", "code", "ai", "subgraph",
];

pub const PLUGIN_PERMISSIONS: &[&str] = &["fs", "network", "exec", "ai", "ui", "review"];
pub const PLUGIN_TARGETS: &[&str] = &["desktop", "web", "cli"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Semver {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: String,
}

pub fn parse_semver(raw: &str) -> Option<Semver> {
    let trimmed = raw.trim();
    let (core, pre) = match trimmed.split_once('-') {
        Some((c, p)) => (c, p.to_string()),
        None => (trimmed, String::new()),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    if !pre.is_empty()
        && !pre
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return None;
    }
    Some(Semver {
        major,
        minor,
        patch,
        prerelease: pre,
    })
}

fn cmp_semver(a: &Semver, b: &Semver) -> std::cmp::Ordering {
    (a.major, a.minor, a.patch)
        .cmp(&(b.major, b.minor, b.patch))
        .then_with(|| match (a.prerelease.is_empty(), b.prerelease.is_empty()) {
            (true, false) => std::cmp::Ordering::Greater,
            (false, true) => std::cmp::Ordering::Less,
            _ => a.prerelease.cmp(&b.prerelease),
        })
}

fn satisfies_comparator(ver: &Semver, token: &str) -> bool {
    let clean = token.trim();
    if clean.is_empty() || clean == "*" {
        return true;
    }
    if let Some(rest) = clean.strip_prefix('^') {
        let Some(base) = parse_semver(rest) else {
            return false;
        };
        if cmp_semver(ver, &base) == std::cmp::Ordering::Less {
            return false;
        }
        let upper = if base.major > 0 {
            Semver {
                major: base.major + 1,
                minor: 0,
                patch: 0,
                prerelease: String::new(),
            }
        } else if base.minor > 0 {
            Semver {
                major: 0,
                minor: base.minor + 1,
                patch: 0,
                prerelease: String::new(),
            }
        } else {
            Semver {
                major: 0,
                minor: 0,
                patch: base.patch + 1,
                prerelease: String::new(),
            }
        };
        return cmp_semver(ver, &upper) == std::cmp::Ordering::Less;
    }
    if let Some(rest) = clean.strip_prefix('~') {
        let Some(base) = parse_semver(rest) else {
            return false;
        };
        if cmp_semver(ver, &base) == std::cmp::Ordering::Less {
            return false;
        }
        let upper = Semver {
            major: base.major,
            minor: base.minor + 1,
            patch: 0,
            prerelease: String::new(),
        };
        return cmp_semver(ver, &upper) == std::cmp::Ordering::Less;
    }
    let (op, rest) = if let Some(r) = clean.strip_prefix(">=") {
        (">=", r)
    } else if let Some(r) = clean.strip_prefix("<=") {
        ("<=", r)
    } else if let Some(r) = clean.strip_prefix('>') {
        (">", r)
    } else if let Some(r) = clean.strip_prefix('<') {
        ("<", r)
    } else if let Some(r) = clean.strip_prefix('=') {
        ("=", r)
    } else {
        ("=", clean)
    };
    let Some(base) = parse_semver(rest) else {
        return false;
    };
    let ord = cmp_semver(ver, &base);
    match op {
        ">=" => ord != std::cmp::Ordering::Less,
        "<=" => ord != std::cmp::Ordering::Greater,
        ">" => ord == std::cmp::Ordering::Greater,
        "<" => ord == std::cmp::Ordering::Less,
        _ => ord == std::cmp::Ordering::Equal,
    }
}

pub fn satisfies_semver(version: &str, range: &str) -> bool {
    let Some(parsed) = parse_semver(version) else {
        return false;
    };
    if range.trim().is_empty() {
        return false;
    }
    range.split("||").any(|branch| {
        let parts: Vec<&str> = branch.split_whitespace().collect();
        !parts.is_empty() && parts.iter().all(|tok| satisfies_comparator(&parsed, tok))
    })
}

pub fn is_reserved_namespace(ns: &str) -> bool {
    let root = ns.split('.').next().unwrap_or("");
    RESERVED_NAMESPACES.contains(&root)
}

fn is_valid_id_pattern(s: &str, max_seg: usize) -> bool {
    if s.is_empty() {
        return false;
    }
    s.split('.').all(|seg| {
        let bytes = seg.as_bytes();
        bytes.len() >= 2
            && bytes.len() <= max_seg
            && bytes[0].is_ascii_lowercase()
            && bytes[1..]
                .iter()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginDiskManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub namespace: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub entry: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub targets: Vec<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub sdk_version: String,
    #[serde(default)]
    pub repository: String,
    #[serde(default)]
    pub protocol: String, // "stdio-jsonrpc" | "auto"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestCheckResult {
    pub ok: bool,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    pub manifest: Option<PluginDiskManifest>,
}

/// Validates a `manifest.json` v2 object against BP Studio's plugin contract (`docs/PLUGINS.md`).
/// Supports both traditional `entry` files and language-agnostic `command` + `args` executables.
pub fn validate_disk_manifest(
    raw: &Value,
    strict: bool,
    fallback_id: Option<&str>,
) -> ManifestCheckResult {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let Some(obj) = raw.as_object() else {
        return ManifestCheckResult {
            ok: false,
            errors: vec!["manifest.json 必须是 JSON 对象".to_string()],
            warnings,
            manifest: None,
        };
    };

    let entry = obj
        .get("entry")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let command = obj
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    let args: Vec<String> = obj
        .get("args")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    if entry.is_empty() && command.is_empty() {
        errors.push("manifest.json 缺少有效的 entry 或 command 字段".to_string());
    }

    let id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| if !strict { fallback_id.map(|s| s.to_string()) } else { None })
        .unwrap_or_default();
    if id.is_empty() {
        errors.push("manifest.json 缺少有效的 id 字段".to_string());
    } else if strict && !is_valid_id_pattern(&id, 49) {
        errors.push(format!(
            "插件 id 格式无效（需小写字母开头，仅含 a-z、0-9、-、.）：{}",
            id
        ));
    }

    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or_else(|| {
            if !strict {
                Some(if id.is_empty() {
                    "未命名扩展".to_string()
                } else {
                    id.clone()
                })
            } else {
                None
            }
        })
        .unwrap_or_default();
    if name.is_empty() {
        errors.push("manifest.json 缺少有效的 name 字段".to_string());
    }

    let mut version = obj
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if version.is_empty() {
        if strict {
            errors.push("manifest.json 缺少有效的 SemVer version 字段（如 1.0.0）".to_string());
        } else {
            version = "0.0.0".to_string();
            warnings.push("manifest.json 未声明 version，已按 0.0.0 处理".to_string());
        }
    } else if parse_semver(&version).is_none() {
        errors.push(format!("插件 version 不是有效的 SemVer 版本号：{}", version));
    }

    let declared_ns = obj
        .get("namespace")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    let namespace = if !declared_ns.is_empty() {
        if !is_valid_id_pattern(declared_ns, 33) {
            errors.push(format!(
                "插件 namespace 格式无效（需小写字母开头，仅含 a-z、0-9、-、.）：{}",
                declared_ns
            ));
        }
        declared_ns.to_string()
    } else if !id.is_empty() {
        if strict {
            warnings.push(format!("manifest.json 未显式声明 namespace，已默认使用 {}", id));
        }
        id.clone()
    } else {
        String::new()
    };
    if !namespace.is_empty() && is_reserved_namespace(&namespace) {
        errors.push(format!(
            "插件 namespace「{}」占用了核心保留前缀，请改用独立命名空间",
            namespace
        ));
    }

    let sdk_version = obj
        .get("sdkVersion")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if !sdk_version.is_empty() && !satisfies_semver(SDK_VERSION, &sdk_version) {
        errors.push(format!(
            "插件要求 sdkVersion {}，与当前宿主 SDK {} 不兼容",
            sdk_version, SDK_VERSION
        ));
    }
    if let Some(eng_range) = raw
        .pointer("/engines/bpStudio")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !satisfies_semver(ENGINE_VERSION, eng_range) {
            errors.push(format!(
                "插件要求 engines.bpStudio {}，与当前引擎 {} 不兼容",
                eng_range, ENGINE_VERSION
            ));
        }
    }

    let targets: Vec<String> = match obj.get("targets").and_then(|v| v.as_array()) {
        Some(arr) => {
            let mut out = Vec::new();
            for item in arr {
                if let Some(t) = item.as_str().map(str::trim) {
                    if !PLUGIN_TARGETS.contains(&t) {
                        errors.push(format!("未知插件 target：{}", t));
                    } else if !out.iter().any(|x| x == t) {
                        out.push(t.to_string());
                    }
                }
            }
            if out.is_empty() {
                vec!["desktop".to_string(), "cli".to_string()]
            } else {
                out
            }
        }
        None => vec!["desktop".to_string(), "cli".to_string()],
    };

    let permissions: Vec<String> = match obj.get("permissions").and_then(|v| v.as_array()) {
        Some(arr) => {
            let mut out = Vec::new();
            for item in arr {
                if let Some(p) = item.as_str().map(str::trim) {
                    if !PLUGIN_PERMISSIONS.contains(&p) {
                        errors.push(format!(
                            "未知插件权限「{}」（允许：{}）",
                            p,
                            PLUGIN_PERMISSIONS.join(", ")
                        ));
                    } else if !out.iter().any(|x| x == p) {
                        out.push(p.to_string());
                    }
                }
            }
            out
        }
        None => Vec::new(),
    };

    let description = obj
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let repository = obj
        .get("repository")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let protocol = obj
        .get("protocol")
        .and_then(|v| v.as_str())
        .unwrap_or("auto")
        .to_string();

    let ok = errors.is_empty();
    let manifest = if ok {
        Some(PluginDiskManifest {
            id,
            name,
            version,
            namespace,
            description,
            entry,
            command,
            args,
            targets,
            permissions,
            sdk_version,
            repository,
            protocol,
        })
    } else {
        None
    };
    ManifestCheckResult {
        ok,
        errors,
        warnings,
        manifest,
    }
}

/// Validates that all nodes advertised by an external plugin respect its namespace boundary.
pub fn validate_plugin_node_specs(nodes: &[NodeSpec], namespace: &str) -> Result<(), Vec<String>> {
    let mut errs = Vec::new();
    let prefix = format!("{}.", namespace);
    let mut seen = HashSet::new();
    for spec in nodes {
        let id = spec.id.trim();
        if id.is_empty() {
            errs.push("外部插件声明了空节点 ID".to_string());
            continue;
        }
        if !seen.insert(id.to_string()) {
            errs.push(format!("外部插件重复声明节点 ID：{}", id));
        }
        let root = id.split('.').next().unwrap_or("");
        if RESERVED_NAMESPACES.contains(&root) {
            errs.push(format!(
                "外部插件节点「{}」禁止占用核心保留前缀「{}」",
                id, root
            ));
        } else if !namespace.is_empty() && !id.starts_with(&prefix) {
            errs.push(format!(
                "外部插件节点「{}」必须以声明命名空间「{}」为前缀",
                id, prefix
            ));
        }
    }
    if errs.is_empty() {
        Ok(())
    } else {
        Err(errs)
    }
}

// ============================================================================
// Interpreter discovery (GUI apps on macOS launch with a minimal PATH)
// ============================================================================

fn interpreter_candidates(name: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let env_key = match name {
        "node" => Some("BP_STUDIO_NODE_BIN"),
        "python3" | "python" => Some("BP_STUDIO_PYTHON_BIN"),
        _ => None,
    };
    if let Some(k) = env_key {
        if let Ok(v) = std::env::var(k) {
            if !v.trim().is_empty() {
                out.push(PathBuf::from(v.trim()));
            }
        }
    }
    let exe = if cfg!(windows) { format!("{}.exe", name) } else { name.to_string() };
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            out.push(dir.join(&exe));
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let h = PathBuf::from(home);
            for rel in [".local/opt/node/bin", ".volta/bin", ".fnm/current/bin", ".local/bin", ".cargo/bin"] {
                out.push(h.join(rel).join(&exe));
            }
            if let Ok(rd) = std::fs::read_dir(h.join(".nvm/versions/node")) {
                let mut vers: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
                vers.sort();
                for v in vers.into_iter().rev() {
                    out.push(v.join("bin").join(&exe));
                }
            }
        }
        for dir in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
            out.push(PathBuf::from(dir).join(&exe));
        }
    }
    out
}

/// Resolves an interpreter binary (`node`, `python3`, ...) even when the host process has a minimal PATH.
pub fn resolve_interpreter(name: &str) -> String {
    for cand in interpreter_candidates(name) {
        if cand.is_file() {
            return cand.to_string_lossy().to_string();
        }
    }
    name.to_string()
}

// ============================================================================
// Embedded Node.js plugin SDK runner (plugin-side adapter, NOT part of the core)
// ============================================================================

const NODE_SDK_FILES: &[(&str, &str)] = &[
    ("node.cjs", include_str!("../../plugin-sdk/node/node.cjs")),
    ("sdk.cjs", include_str!("../../plugin-sdk/node/sdk.cjs")),
    ("runner.cjs", include_str!("../../plugin-sdk/node/runner.cjs")),
];

/// Materializes the embedded Node.js plugin SDK runner into a content-addressed cache directory.
pub fn ensure_node_runner() -> Result<PathBuf, String> {
    let mut joined = String::new();
    for (name, src) in NODE_SDK_FILES {
        joined.push_str(name);
        joined.push_str(src);
    }
    let digest = crate::crypto::sha256_hex(&joined);
    let dir = std::env::temp_dir()
        .join("bp-studio-plugin-runtime")
        .join(format!("node-{}", &digest[..16]));
    let runner = dir.join("runner.cjs");
    if runner.is_file() {
        return Ok(runner);
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建插件运行时目录：{}", e))?;
    for (name, src) in NODE_SDK_FILES {
        let tmp = dir.join(format!(
            ".{}.{}.{}.tmp",
            name,
            std::process::id(),
            Uuid::new_v4().simple()
        ));
        std::fs::write(&tmp, src).map_err(|e| format!("无法写入插件运行时：{}", e))?;
        let dest = dir.join(name);
        if std::fs::rename(&tmp, &dest).is_err() {
            let _ = std::fs::remove_file(&tmp);
            if !dest.is_file() {
                return Err(format!("无法写入插件运行时：{}", name));
            }
        }
    }
    Ok(runner)
}

// The Node module loader rejects verbatim Windows drive paths. Keep the canonical
// path for containment checks and convert it only when passing arguments to Node.
fn node_argument(path: &Path) -> String {
    let value = path.to_string_lossy();
    #[cfg(windows)]
    if let Some(std::path::Component::Prefix(prefix)) = path.components().next() {
        match prefix.kind() {
            std::path::Prefix::VerbatimDisk(_) => {
                return value.strip_prefix(r"\\?\").unwrap_or(&value).to_owned();
            }
            std::path::Prefix::VerbatimUNC(_, _) => {
                if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
                    return format!(r"\\{rest}");
                }
            }
            _ => {}
        }
    }
    value.into_owned()
}

/// Resolves a plugin directory + validated `PluginDiskManifest` into a safe `ExternalPluginLaunch`.
/// - `command` + `args`: any native executable / script in any language speaking stdio JSON-RPC 2.0
/// - `.py` / `.sh` / native binary `entry`: launched directly (must speak the protocol)
/// - `.js` / `.cjs` / `.mjs` `entry`: loaded through the embedded Node SDK runner (`definePlugin` API),
///   unless `protocol: "stdio-jsonrpc"` declares that the script speaks the raw protocol itself.
pub fn resolve_plugin_launch(
    plugin_dir: &Path,
    manifest: &PluginDiskManifest,
) -> Result<ExternalPluginLaunch, String> {
    let canon_dir = std::fs::canonicalize(plugin_dir)
        .map_err(|e| format!("无法访问插件目录 {}：{}", plugin_dir.display(), e))?;

    let base = ExternalPluginLaunch {
        cwd: Some(canon_dir.clone()),
        timeout_ms: default_timeout_ms(),
        expected_namespace: Some(manifest.namespace.clone()),
        permissions: manifest.permissions.clone(),
        plugin_id: Some(manifest.id.clone()),
        ..Default::default()
    };

    if !manifest.command.is_empty() {
        let mut cmd_str = manifest.command.clone();
        if cmd_str.starts_with("./")
            || cmd_str.starts_with(".\\")
            || cmd_str.contains('/')
            || cmd_str.contains('\\')
        {
            let candidate = canon_dir.join(&cmd_str);
            let real = std::fs::canonicalize(&candidate)
                .map_err(|_| format!("找不到插件可执行命令：{}", manifest.command))?;
            if !is_inside_dir(&canon_dir, &real) {
                return Err("插件可执行命令超出插件目录范围".to_string());
            }
            cmd_str = real.to_string_lossy().to_string();
        } else if matches!(cmd_str.as_str(), "node" | "python3" | "python") {
            cmd_str = resolve_interpreter(&cmd_str);
        }
        return Ok(ExternalPluginLaunch {
            command: cmd_str,
            args: manifest.args.clone(),
            ..base
        });
    }

    let entry_path = canon_dir.join(&manifest.entry);
    if !is_inside_dir(&canon_dir, &entry_path) {
        return Err("插件入口超出插件目录范围".to_string());
    }
    let real_entry = std::fs::canonicalize(&entry_path)
        .map_err(|_| format!("找不到插件入口文件：{}", manifest.entry))?;
    if !is_inside_dir(&canon_dir, &real_entry) {
        return Err("插件入口符号链接超出插件目录范围".to_string());
    }

    let ext = real_entry
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let entry_str = real_entry.to_string_lossy().to_string();
    let raw_protocol = manifest.protocol == "stdio-jsonrpc";
    let (command, mut args) = match ext.as_str() {
        "py" => {
            let py = resolve_interpreter(if cfg!(windows) { "python" } else { "python3" });
            (py, vec!["-X".into(), "utf8".into(), "-u".into(), entry_str])
        }
        "js" | "cjs" | "mjs" if raw_protocol => (resolve_interpreter("node"), vec![node_argument(&real_entry)]),
        "js" | "cjs" | "mjs" => {
            let runner = ensure_node_runner()?;
            (
                resolve_interpreter("node"),
                vec![node_argument(&runner), node_argument(&real_entry)],
            )
        }
        "sh" => ("sh".to_string(), vec![entry_str]),
        _ => (entry_str, Vec::new()),
    };
    args.extend(manifest.args.iter().cloned());

    Ok(ExternalPluginLaunch {
        command,
        args,
        ..base
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginVerifyReport {
    pub ok: bool,
    pub plugin_dir: String,
    pub manifest: Option<PluginDiskManifest>,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    /// Number of nodes successfully advertised by the live plugin process (only when `live` verification ran).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_count: Option<usize>,
}

/// Static verification: manifest v2 contract + path safety (no process spawned).
pub fn verify_plugin_dir(dir: &Path) -> PluginVerifyReport {
    let dir_str = dir.to_string_lossy().to_string();
    let manifest_path = dir.join("manifest.json");
    let raw_text = match std::fs::read_to_string(&manifest_path) {
        Ok(t) => t,
        Err(e) => {
            return PluginVerifyReport {
                ok: false,
                plugin_dir: dir_str,
                manifest: None,
                errors: vec![format!("无法读取 manifest.json：{}", e)],
                warnings: Vec::new(),
                node_count: None,
            };
        }
    };
    let cleaned = raw_text.strip_prefix('\u{feff}').unwrap_or(&raw_text);
    let parsed: Value = match serde_json::from_str(cleaned) {
        Ok(v) => v,
        Err(e) => {
            return PluginVerifyReport {
                ok: false,
                plugin_dir: dir_str,
                manifest: None,
                errors: vec![format!("manifest.json 解析失败：{}", e)],
                warnings: Vec::new(),
                node_count: None,
            };
        }
    };
    let fallback_id = dir.file_name().and_then(|s| s.to_str());
    let mut checked = validate_disk_manifest(&parsed, true, fallback_id);
    if let Some(ref mf) = checked.manifest {
        if let Err(err) = resolve_plugin_launch(dir, mf) {
            checked.ok = false;
            checked.errors.push(err);
        }
    }
    PluginVerifyReport {
        ok: checked.ok,
        plugin_dir: dir_str,
        manifest: checked.manifest,
        errors: checked.errors,
        warnings: checked.warnings,
        node_count: None,
    }
}


#[derive(Debug, Clone)]
pub struct DiscoveredPluginEntry {
    pub dir: PathBuf,
    pub manifest: PluginDiskManifest,
    pub launch: ExternalPluginLaunch,
    pub warnings: Vec<String>,
}

/// Scans one or more plugin directories (each may itself be a plugin dir or contain child plugin dirs).
pub fn discover_plugin_dirs(
    dirs: &[PathBuf],
    target: &str,
) -> (Vec<DiscoveredPluginEntry>, Vec<String>) {
    let mut found = Vec::new();
    let mut errors = Vec::new();
    let mut seen_roots: HashSet<PathBuf> = HashSet::new();

    let mut inspect = |plugin_root: PathBuf| {
        let canon = std::fs::canonicalize(&plugin_root).unwrap_or(plugin_root.clone());
        if !seen_roots.insert(canon.clone()) {
            return;
        }
        let mf_path = canon.join("manifest.json");
        if !mf_path.is_file() {
            return;
        }
        let raw_text = match std::fs::read_to_string(&mf_path) {
            Ok(t) => t,
            Err(e) => {
                errors.push(format!("{}：无法读取 manifest.json ({})", canon.display(), e));
                return;
            }
        };
        let cleaned = raw_text.strip_prefix('\u{feff}').unwrap_or(&raw_text);
        let parsed: Value = match serde_json::from_str(cleaned) {
            Ok(v) => v,
            Err(e) => {
                errors.push(format!("{}：manifest.json 无效 ({})", canon.display(), e));
                return;
            }
        };
        let fallback_id = canon.file_name().and_then(|s| s.to_str());
        let checked = validate_disk_manifest(&parsed, false, fallback_id);
        let Some(mf) = checked.manifest else {
            errors.push(format!("{}: {}", canon.display(), checked.errors.join("；")));
            return;
        };
        if !target.is_empty() && !mf.targets.iter().any(|t| t == target) {
            return;
        }
        match resolve_plugin_launch(&canon, &mf) {
            Ok(launch) => found.push(DiscoveredPluginEntry {
                dir: canon,
                manifest: mf,
                launch,
                warnings: checked.warnings,
            }),
            Err(e) => errors.push(format!("{}: {}", canon.display(), e)),
        }
    };

    for dir in dirs {
        if !dir.exists() {
            continue;
        }
        if dir.join("manifest.json").is_file() {
            inspect(dir.clone());
            continue;
        }
        if let Ok(rd) = std::fs::read_dir(dir) {
            let mut children: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
            children.sort();
            for p in children {
                if p.is_dir() && p.join("manifest.json").is_file() {
                    inspect(p);
                }
            }
        }
    }

    (found, errors)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalPluginLaunch {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<PathBuf>,
    #[serde(default)]
    pub env_allowlist: Vec<String>,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    /// When set (e.g. from `manifest.json`), enforces that all advertised nodes stay within `<ns>.*`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_namespace: Option<String>,
    /// Declared capability permissions (`fs`, `network`, `exec`, `ai`, `ui`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub permissions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
}

pub(super) fn default_timeout_ms() -> u64 {
    30_000
}

