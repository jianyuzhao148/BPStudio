//! Language-agnostic out-of-process external plugin host: bidirectional NDJSON JSON-RPC 2.0 over stdio.
//!
//! Any language (Rust, Python, Go, Node.js, C#, ...) can implement a BP Studio external plugin by
//! placing a `manifest.json` (v2) in a plugin directory and speaking the protocol documented in
//! `docs/PLUGINS.md`. Reference SDKs live in `crates/bp-core/plugin-sdk/` (Node.js runner for the
//! `definePlugin` API, Python helper module).
//!
//! Host -> plugin requests: `plugin.manifest`, `plugin.execute`, `plugin.inspect`, `plugin.probe`,
//! `plugin.matchFile`, `plugin.triggerStart`, `plugin.triggerReview`, `plugin.shutdown`;
//! notifications: `plugin.cancel`, `plugin.triggerStop`, `plugin.reviewClose`.
//! Plugin -> host notifications: `log`, `step`, `trace`, `trigger.fire`, `trigger.status`, `trigger.log`;
//! requests: `host.readText`, `host.readBinary`, `host.writeText`, `host.writeBinary`, `host.listDir`,
//! `host.saveArtifact`, `host.exec`, `host.http`, `host.runWorker`.
//!
//! Hard contract & security boundaries enforced by Rust `bp-core`:
//! - Strict `manifest.json` v2 validation (ID pattern, SemVer, `sdkVersion`, `targets`, `permissions`)
//! - Reserved core namespace protection (plugins cannot shadow `flow.*`, `ai.*`, `system.*`, etc.)
//! - Entry/command path traversal & symlink escape prevention
//! - Separate OS process with a scrubbed environment (`filter_child_env`)
//! - Every host service is gated by declared `permissions` (`fs`, `network`, `exec`, `ai`, `ui`, `review`).
//!   Files use blueprint-relative or absolute paths. Permissions are not an OS sandbox.

use crate::engine::{
    sanitize_output_preview, CancelToken, CoreRegistry, ExecError, NodeContext, NodeExecutor,
    NodeOutcome,
};
use crate::security::{filter_child_env, is_inside_dir, parse_command_args, resolve_workspace_io_path};
use crate::types::NodeSpec;
use async_trait::async_trait;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot, Mutex};
use uuid::Uuid;

pub const SDK_VERSION: &str = "0.2.0";
pub const ENGINE_VERSION: &str = "0.1.0";

pub const RESERVED_NAMESPACES: &[&str] = &[
    "flow", "trigger", "data", "file", "excel", "xml", "text", "json", "debug", "net", "system",
    "code", "ai", "subgraph",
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
    ("ports.js", include_str!("../plugin-sdk/node/ports.js")),
    ("node.cjs", include_str!("../plugin-sdk/node/node.cjs")),
    ("sdk.cjs", include_str!("../plugin-sdk/node/sdk.cjs")),
    ("runner.cjs", include_str!("../plugin-sdk/node/runner.cjs")),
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

/// Live verification: static checks + actually spawns the plugin, performs the `plugin.manifest`
/// handshake and validates every advertised node against the namespace contract.
pub async fn verify_plugin_dir_live(dir: &Path) -> PluginVerifyReport {
    let mut report = verify_plugin_dir(dir);
    if !report.ok {
        return report;
    }
    match StdioPluginProcess::spawn_from_dir(dir).await {
        Ok(proc) => {
            let count = proc.manifest.nodes.len();
            if count == 0 {
                report
                    .warnings
                    .push("插件握手成功，但没有声明任何节点".to_string());
            }
            report.node_count = Some(count);
            proc.shutdown().await;
        }
        Err(e) => {
            report.ok = false;
            report.errors.push(format!("插件进程握手失败：{}", e));
        }
    }
    report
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

fn default_timeout_ms() -> u64 {
    30_000
}

// ============================================================================
// Runtime plugin manifest (returned by the `plugin.manifest` handshake)
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalPluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub namespace: Option<String>,
    pub group: String,
    pub description: String,
    pub permissions: Vec<String>,
    /// Normalized node specs registered into the core registry.
    pub nodes: Vec<NodeSpec>,
    /// Raw JSON node declarations (full UI metadata: fields, summary, glyph, fileImport, ...).
    pub raw_nodes: Vec<Value>,
    /// Custom wire types `{ id, slug, label, color }`.
    pub types: Vec<Value>,
    /// Declarative settings form `[{ id, label, type, editor, secret, default }]`.
    pub settings: Vec<Value>,
    /// Connectivity probes `[{ id, label }]`.
    pub probes: Vec<Value>,
    /// Custom trigger driver kinds implemented by this plugin.
    pub triggers: Vec<String>,
}

/// Converts a raw plugin node declaration into a core `NodeSpec` (UI metadata hydrated via catalog rules).
pub fn normalize_plugin_node(raw: &Value, plugin_id: &str, group: &str) -> Result<NodeSpec, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "插件节点声明必须是 JSON 对象".to_string())?;
    let id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "插件节点缺少 id".to_string())?
        .to_string();
    let mut stripped = obj.clone();
    for k in ["fields", "audit", "trigger", "script", "summary", "fileImport", "steps", "group"] {
        stripped.remove(k);
    }
    let mut spec: NodeSpec = serde_json::from_value(Value::Object(stripped))
        .map_err(|e| format!("插件节点 {} 声明无效：{}", id, e))?;
    if spec.execution_requirements.iter().any(|r| r.capability.trim().is_empty()) {
        return Err(format!("插件节点 {id} 声明了空的执行能力"));
    }
    if spec.label.trim().is_empty() {
        spec.label = id.clone();
    }
    let mut tmp = CoreRegistry::new();
    tmp.specs.insert(id.clone(), spec);
    let mut entry = obj.clone();
    entry.insert("pluginId".into(), json!(plugin_id));
    let mut reg_map = Map::new();
    reg_map.insert(id.clone(), Value::Object(entry));
    tmp.hydrate_metadata_from_catalog(&json!({ "registry": reg_map }));
    let mut spec = tmp
        .specs
        .remove(&id)
        .ok_or_else(|| "插件节点规范化失败".to_string())?;
    if spec.group.is_none() {
        spec.group = Some(group.to_string());
    }
    if spec.style.is_none() {
        spec.style = Some(if spec.trigger { "trigger" } else { "agent" }.to_string());
    }
    spec.plugin_id = Some(plugin_id.to_string());
    Ok(spec)
}

fn parse_runtime_manifest(raw: &Value) -> Result<ExternalPluginManifest, String> {
    let obj = raw
        .as_object()
        .ok_or_else(|| "外部插件 manifest 必须是 JSON 对象".to_string())?;
    let s = |k: &str| obj.get(k).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let arr = |k: &str| obj.get(k).and_then(|v| v.as_array()).cloned().unwrap_or_default();
    let id = s("id");
    if id.is_empty() {
        return Err("外部插件 manifest 缺少 id".to_string());
    }
    let name = if s("name").is_empty() { id.clone() } else { s("name") };
    let group = if s("group").is_empty() {
        format!("插件 · {}", name)
    } else {
        s("group")
    };
    let raw_nodes = arr("nodes");
    let mut nodes = Vec::new();
    for rn in &raw_nodes {
        nodes.push(normalize_plugin_node(rn, &id, &group)?);
    }
    let triggers: Vec<String> = match obj.get("triggers") {
        Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(|x| x.to_string())).collect(),
        Some(Value::Object(m)) => m.keys().cloned().collect(),
        _ => Vec::new(),
    };
    Ok(ExternalPluginManifest {
        id,
        name,
        version: if s("version").is_empty() { "0.0.0".into() } else { s("version") },
        namespace: obj
            .get("namespace")
            .and_then(|v| v.as_str())
            .filter(|x| !x.trim().is_empty())
            .map(|x| x.to_string()),
        group,
        description: s("description"),
        permissions: arr("permissions")
            .iter()
            .filter_map(|v| v.as_str().map(|x| x.to_string()))
            .collect(),
        nodes,
        raw_nodes,
        types: arr("types"),
        settings: arr("settings"),
        probes: arr("probes"),
        triggers,
    })
}

// ============================================================================
// Bidirectional JSON-RPC 2.0 transport
// ============================================================================

/// Each plugin owns a distinct worker namespace.
pub fn worker_capability(plugin_id: &str) -> String {
    format!("web:{plugin_id}")
}

/// Live notification streamed by the plugin during `plugin.execute`.
#[derive(Debug, Clone)]
pub enum ExecNotification {
    Log { message: String, level: String },
    Step { step_id: String, phase: String, detail: Option<String> },
    Trace(Value),
}

/// Host-side capability scope for a single plugin node execution.
#[derive(Clone)]
pub struct ExecServices {
    pub workspace: Option<PathBuf>,
    pub imported_files: Vec<PathBuf>,
    pub demo: bool,
    pub env_allowlist: Vec<String>,
    pub artifact_group: String,
    pub cancel: CancelToken,
    worker_service: Option<crate::engine::ExecutionService>,
    notif: mpsc::UnboundedSender<ExecNotification>,
}

/// Callbacks wired from a plugin trigger driver into the core trigger scheduler.
#[derive(Clone)]
pub struct TriggerSinks {
    pub fire: Arc<dyn Fn(Value) + Send + Sync>,
    pub status: Arc<dyn Fn(Value) + Send + Sync>,
    pub log: Arc<dyn Fn(String, String) + Send + Sync>,
}

type PendingMap = HashMap<u64, oneshot::Sender<Result<Value, String>>>;

struct PluginShared {
    label: std::sync::RwLock<String>,
    stdin: Mutex<ChildStdin>,
    child: std::sync::Mutex<Option<Child>>,
    pending: std::sync::Mutex<PendingMap>,
    execs: std::sync::Mutex<HashMap<String, ExecServices>>,
    watches: std::sync::Mutex<HashMap<String, TriggerSinks>>,
    permissions: std::sync::RwLock<HashSet<String>>,
    alive: AtomicBool,
    next_id: AtomicU64,
    stderr_tail: std::sync::Mutex<VecDeque<String>>,
}

impl PluginShared {
    fn kill_child_sync(&self) {
        if let Ok(mut g) = self.child.lock() {
            if let Some(mut c) = g.take() {
                let _ = c.start_kill();
            }
        }
    }

    fn has_perm(&self, p: &str) -> bool {
        self.permissions.read().map(|g| g.contains(p)).unwrap_or(false)
    }

    fn stderr_hint(&self) -> String {
        let g = self.stderr_tail.lock().map(|g| g.iter().cloned().collect::<Vec<_>>()).unwrap_or_default();
        let joined = g.join("\n");
        if joined.trim().is_empty() {
            String::new()
        } else {
            format!("：{}", joined.chars().rev().take(600).collect::<String>().chars().rev().collect::<String>())
        }
    }

    async fn write_message(&self, msg: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(msg).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut g = self.stdin.lock().await;
        g.write_all(line.as_bytes())
            .await
            .map_err(|e| format!("向插件发送消息失败：{}", e))?;
        g.flush().await.map_err(|e| format!("刷新插件 stdin 失败：{}", e))
    }

    async fn notify(&self, method: &str, params: Value) {
        let _ = self
            .write_message(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))
            .await;
    }

    async fn request(&self, method: &str, params: Value, timeout: Option<Duration>) -> Result<Value, String> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(format!("外部插件进程已退出{}", self.stderr_hint()));
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if let Err(e) = self
            .write_message(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await
        {
            self.pending.lock().unwrap().remove(&id);
            return Err(e);
        }
        let res = match timeout {
            Some(d) => match tokio::time::timeout(d, rx).await {
                Ok(r) => r,
                Err(_) => {
                    self.pending.lock().unwrap().remove(&id);
                    return Err(format!("外部插件调用 {} 超时 ({} ms)", method, d.as_millis()));
                }
            },
            None => rx.await,
        };
        res.unwrap_or_else(|_| Err(format!("外部插件进程已提前退出{}", self.stderr_hint())))
    }

    fn fail_all_pending(&self) {
        let hint = self.stderr_hint();
        let drained: Vec<_> = self.pending.lock().unwrap().drain().collect();
        for (_, tx) in drained {
            let _ = tx.send(Err(format!("外部插件进程已提前退出{}", hint)));
        }
    }

    fn handle_notification(&self, method: &str, params: &Value) {
        let exec_id = params.get("execId").and_then(|v| v.as_str()).unwrap_or("");
        let watch_id = params.get("watchId").and_then(|v| v.as_str()).unwrap_or("");
        let s = |k: &str| params.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        match method {
            "log" | "step" | "trace" => {
                let svc = self.execs.lock().unwrap().get(exec_id).cloned();
                if let Some(svc) = svc {
                    let n = match method {
                        "log" => ExecNotification::Log {
                            message: s("message"),
                            level: if s("level").is_empty() { "info".into() } else { s("level") },
                        },
                        "step" => ExecNotification::Step {
                            step_id: s("stepId"),
                            phase: s("phase"),
                            detail: params.get("detail").and_then(|v| v.as_str()).map(|x| x.to_string()),
                        },
                        _ => ExecNotification::Trace(params.get("entry").cloned().unwrap_or(Value::Null)),
                    };
                    let _ = svc.notif.send(n);
                }
            }
            "trigger.fire" | "trigger.status" | "trigger.log" => {
                let sinks = self.watches.lock().unwrap().get(watch_id).cloned();
                if let Some(sinks) = sinks {
                    match method {
                        "trigger.fire" => (sinks.fire)(params.get("payload").cloned().unwrap_or_else(|| json!({}))),
                        "trigger.status" => (sinks.status)(params.get("patch").cloned().unwrap_or_else(|| json!({}))),
                        _ => (sinks.log)(s("message"), if s("level").is_empty() { "info".into() } else { s("level") }),
                    }
                }
            }
            _ => {}
        }
    }
}

fn spawn_reader(shared: Arc<PluginShared>, stdout: ChildStdout) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let method = msg.get("method").and_then(|v| v.as_str()).map(|s| s.to_string());
            let id = msg.get("id").cloned();
            match (method, id) {
                (Some(m), Some(id)) if !id.is_null() => {
                    // Plugin -> host service request
                    let sh = Arc::clone(&shared);
                    let params = msg.get("params").cloned().unwrap_or(Value::Null);
                    tokio::spawn(async move {
                        let res = serve_host_request(&sh, &m, &params).await;
                        let reply = match res {
                            Ok(v) => json!({ "jsonrpc": "2.0", "id": id, "result": v }),
                            Err(e) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": e } }),
                        };
                        let _ = sh.write_message(&reply).await;
                    });
                }
                (Some(m), _) => {
                    let params = msg.get("params").cloned().unwrap_or(Value::Null);
                    shared.handle_notification(&m, &params);
                }
                (None, Some(id)) => {
                    let Some(num) = id.as_u64() else { continue };
                    let tx = shared.pending.lock().unwrap().remove(&num);
                    if let Some(tx) = tx {
                        if let Some(err) = msg.get("error").filter(|v| !v.is_null()) {
                            let m = err
                                .get("message")
                                .and_then(|v| v.as_str())
                                .unwrap_or("外部插件返回未知错误")
                                .to_string();
                            let _ = tx.send(Err(m));
                        } else {
                            let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                        }
                    }
                }
                _ => {}
            }
        }
        shared.alive.store(false, Ordering::SeqCst);
        shared.fail_all_pending();
    });
}

fn spawn_stderr_collector(shared: Arc<PluginShared>, stderr: ChildStderr) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if let Ok(mut g) = shared.stderr_tail.lock() {
                        g.push_back(line.trim_end().to_string());
                        while g.len() > 20 {
                            g.pop_front();
                        }
                    }
                }
            }
        }
    });
}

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

async fn serve_host_request(shared: &PluginShared, method: &str, params: &Value) -> Result<Value, String> {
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

// ============================================================================
// Plugin process handle
// ============================================================================

pub struct StdioPluginProcess {
    pub manifest: ExternalPluginManifest,
    root: Option<PathBuf>,
    pub permissions: HashSet<String>,
    timeout_ms: u64,
    shared: Arc<PluginShared>,
    plugin_config: std::sync::RwLock<Map<String, Value>>,
}

impl Drop for StdioPluginProcess {
    fn drop(&mut self) {
        self.shared.kill_child_sync();
    }
}

impl StdioPluginProcess {
    /// Loads `manifest.json` v2 from `plugin_dir`, validates contract & security, and spawns the plugin process.
    pub async fn spawn_from_dir(plugin_dir: &Path) -> Result<Arc<Self>, String> {
        let report = verify_plugin_dir(plugin_dir);
        if !report.ok {
            return Err(format!("插件校验失败：{}", report.errors.join("；")));
        }
        let mf = report.manifest.ok_or_else(|| "插件 manifest 缺失".to_string())?;
        let launch = resolve_plugin_launch(plugin_dir, &mf)?;
        Self::spawn(launch).await
    }

    /// Spawns a plugin subprocess (any language) with a scrubbed environment and performs the
    /// `plugin.manifest` handshake, enforcing namespace isolation.
    pub async fn spawn(launch: ExternalPluginLaunch) -> Result<Arc<Self>, String> {
        let host_env: HashMap<String, String> = std::env::vars().collect();
        let mut safe_env = filter_child_env(&host_env, &launch.env_allowlist);
        safe_env.insert("BP_STUDIO_PLUGIN_PROTOCOL".into(), "1".into());

        let mut cmd = Command::new(&launch.command);
        cmd.args(&launch.args)
            .env_clear()
            .envs(&safe_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(dir) = &launch.cwd {
            cmd.current_dir(dir);
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动外部插件进程「{}」：{}", launch.command, e))?;
        let stdin = child.stdin.take().ok_or_else(|| "无法打开外部插件标准输入".to_string())?;
        let stdout = child.stdout.take().ok_or_else(|| "无法打开外部插件标准输出".to_string())?;
        let stderr = child.stderr.take();

        let declared: HashSet<String> = launch
            .permissions
            .iter()
            .filter(|p| PLUGIN_PERMISSIONS.contains(&p.as_str()))
            .cloned()
            .collect();
        let shared = Arc::new(PluginShared {
            label: std::sync::RwLock::new(launch.plugin_id.clone().unwrap_or_else(|| launch.command.clone())),
            stdin: Mutex::new(stdin),
            child: std::sync::Mutex::new(Some(child)),
            pending: std::sync::Mutex::new(HashMap::new()),
            execs: std::sync::Mutex::new(HashMap::new()),
            watches: std::sync::Mutex::new(HashMap::new()),
            permissions: std::sync::RwLock::new(declared.clone()),
            alive: AtomicBool::new(true),
            next_id: AtomicU64::new(1),
            stderr_tail: std::sync::Mutex::new(VecDeque::new()),
        });
        struct SpawnKillGuard(Option<Arc<PluginShared>>);
        impl Drop for SpawnKillGuard {
            fn drop(&mut self) {
                if let Some(shared) = self.0.take() {
                    shared.kill_child_sync();
                }
            }
        }
        let mut kill_guard = SpawnKillGuard(Some(Arc::clone(&shared)));
        spawn_reader(Arc::clone(&shared), stdout);
        if let Some(se) = stderr {
            spawn_stderr_collector(Arc::clone(&shared), se);
        }

        let timeout_ms = launch.timeout_ms.clamp(500, 300_000);
        let raw_manifest = shared
            .request(
                "plugin.manifest",
                json!({ "sdkVersion": SDK_VERSION, "engineVersion": ENGINE_VERSION, "protocol": 1 }),
                Some(Duration::from_millis(timeout_ms)),
            )
            .await?;
        let manifest = parse_runtime_manifest(&raw_manifest)?;
        if let Some(ref pid) = launch.plugin_id {
            if &manifest.id != pid {
                return Err(format!("外部插件握手 id「{}」与 manifest.json 声明的「{}」不一致", manifest.id, pid));
            }
        }

        let effective_ns = launch
            .expected_namespace
            .clone()
            .or_else(|| manifest.namespace.clone())
            .unwrap_or_default();
        if !effective_ns.is_empty() && is_reserved_namespace(&effective_ns) {
            return Err(format!("外部插件命名空间「{}」占用了核心保留前缀", effective_ns));
        }
        if let Err(errs) = validate_plugin_node_specs(&manifest.nodes, &effective_ns) {
            return Err(errs.join("；"));
        }
        for t in &manifest.types {
            if let Some(tid) = t.get("id").and_then(|v| v.as_str()) {
                if !effective_ns.is_empty() && !tid.starts_with(&format!("{}.", effective_ns)) {
                    return Err(format!("外部插件类型「{}」必须以命名空间「{}.」为前缀", tid, effective_ns));
                }
            }
        }

        // Effective permissions: the validated disk manifest is authoritative. Programmatic launches
        // without a disk manifest (tests / embedding) fall back to the handshake declaration.
        let mut perm_set = if launch.plugin_id.is_some() || !declared.is_empty() {
            declared
        } else {
            manifest
                .permissions
                .iter()
                .filter(|p| PLUGIN_PERMISSIONS.contains(&p.as_str()))
                .cloned()
                .collect()
        };
        perm_set.retain(|p| PLUGIN_PERMISSIONS.contains(&p.as_str()));
        *shared.permissions.write().unwrap() = perm_set.clone();
        *shared.label.write().unwrap() = manifest.name.clone();

        let mut manifest = manifest;
        for spec in &mut manifest.nodes {
            spec.plugin_id = Some(manifest.id.clone());
            if !perm_set.contains("ui") || !perm_set.contains("fs") {
                spec.web_preview = None;
            }
            if spec.audit_tier.is_none() {
                spec.audit_tier = Some(
                    if perm_set.contains("exec") || perm_set.contains("fs") || perm_set.contains("network") {
                        "side-effect".to_string()
                    } else if perm_set.contains("ai") {
                        "cost".to_string()
                    } else {
                        "unknown".to_string()
                    },
                );
            }
        }

        let own = worker_capability(&manifest.id);
        for req in manifest.nodes.iter().flat_map(|n| &n.execution_requirements) {
            if req.capability.starts_with("web:") && (req.capability != own || !perm_set.contains("ui")) {
                return Err(format!("插件 {} 仅可通过 ui 权限声明自身的 {own}", manifest.id));
            }
        }
        let defaults = settings_defaults(&manifest.settings);
        kill_guard.0 = None;
        Ok(Arc::new(Self {
            manifest,
            root: launch.cwd,
            permissions: perm_set,
            timeout_ms,
            shared,
            plugin_config: std::sync::RwLock::new(defaults),
        }))
    }

    /// Only the two packaged entry points of an enabled UI extension are readable.
    pub async fn web_bundle(&self, entry: &str) -> Result<String, String> {
        if !self.has_permission("ui") || !matches!(entry, "preview" | "worker") {
            return Err("插件界面入口未授权".into());
        }
        let root = self.root.as_ref().ok_or("插件目录缺失")?;
        let file = root.join("web-dist").join(format!("{entry}.js"));
        let real = tokio::fs::canonicalize(&file).await.map_err(|_| format!("插件 {} 未安装 {entry} 模块", self.manifest.id))?;
        if real != file || !real.starts_with(root) {
            return Err("插件界面入口路径无效".into());
        }
        tokio::fs::read_to_string(real).await.map_err(|e| e.to_string())
    }

    pub fn has_permission(&self, perm: &str) -> bool {
        self.permissions.contains(perm)
    }

    pub fn is_alive(&self) -> bool {
        self.shared.alive.load(Ordering::SeqCst)
    }

    /// Updates the saved plugin configuration (merged over declared `settings` defaults).
    pub fn set_plugin_config(&self, saved: &Map<String, Value>) {
        let mut cfg = settings_defaults(&self.manifest.settings);
        for (k, v) in saved {
            cfg.insert(k.clone(), v.clone());
        }
        *self.plugin_config.write().unwrap() = cfg;
    }

    pub fn plugin_config(&self) -> Map<String, Value> {
        self.plugin_config.read().unwrap().clone()
    }

    /// Raw request (bounded by the handshake timeout).
    pub async fn rpc_call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.shared
            .request(method, params, Some(Duration::from_millis(self.timeout_ms)))
            .await
    }

    /// Optional read-only / bindable subgraph inspection (`plugin.inspect`).
    pub async fn inspect_node(&self, type_id: &str, config: &Value) -> Result<Value, String> {
        self.rpc_call("plugin.inspect", json!({ "typeId": type_id, "config": config })).await
    }

    /// Connectivity test probe (`plugin.probe`). Saved plugin config is merged over `settings` overrides.
    pub async fn run_probe(&self, probe_id: &str, settings: &Value) -> Result<Value, String> {
        let mut cfg = self.plugin_config();
        if let Some(o) = settings.as_object() {
            for (k, v) in o {
                cfg.insert(k.clone(), v.clone());
            }
        }
        self.rpc_call("plugin.probe", json!({ "probeId": probe_id, "settings": cfg })).await
    }

    /// Asks the plugin whether a dropped JSON file should become one of its nodes (`fileImport.matchJson`).
    pub async fn match_json_file(&self, type_id: &str, filename: &str, json_value: &Value) -> Option<Value> {
        let res = self
            .rpc_call(
                "plugin.matchFile",
                json!({ "typeId": type_id, "filename": filename, "json": json_value }),
            )
            .await
            .ok()?;
        if res.is_null() {
            None
        } else {
            Some(res)
        }
    }

    /// A review is bound to the originating watch, never a plugin named by the Agent.
    pub(crate) async fn trigger_review(
        &self,
        watch_id: &str,
        payload: &Value,
        req: &crate::engine::PauseRequest,
    ) -> Result<crate::engine::ResumeDecision, String> {
        if !req.allow_trigger_reply || !self.has_permission("review")
            || !self.shared.watches.lock().unwrap().contains_key(watch_id) {
            return Err("当前监听未授权交互核查".into());
        }
        struct Close(Arc<PluginShared>, String);
        impl Drop for Close {
            fn drop(&mut self) {
                let shared = self.0.clone();
                let pause = self.1.clone();
                tokio::spawn(async move {
                    shared.notify("plugin.reviewClose", json!({"pauseId":pause})).await;
                });
            }
        }
        let _close = Close(self.shared.clone(), req.pause_id.clone());
        let result = self.shared.request(
            "plugin.triggerReview",
            json!({"watchId":watch_id, "payload":payload, "request":req}),
            Some(Duration::from_secs(620)),
        ).await?;
        if !self.shared.watches.lock().unwrap().contains_key(watch_id) {
            return Ok(crate::engine::ResumeDecision {
                pause_id: req.pause_id.clone(),
                action: "reject".into(),
                ..Default::default()
            });
        }
        let mut decision: crate::engine::ResumeDecision =
            serde_json::from_value(result).map_err(|_| "核查答复格式无效")?;
        if decision.pause_id != req.pause_id || !matches!(decision.action.as_str(),"resume" | "reject") {
            return Err("核查答复不匹配".into());
        }
        decision.step_over = false;
        if !req.editable { decision.override_value = None; }
        Ok(decision)
    }

    /// Starts a plugin-implemented custom trigger driver.
    #[allow(clippy::too_many_arguments)]
    pub async fn start_trigger(
        &self,
        watch_id: &str,
        kind: &str,
        node_id: &str,
        type_id: &str,
        label: &str,
        config: &Map<String, Value>,
        workspace: Option<&Path>,
        sinks: TriggerSinks,
    ) -> Result<(), String> {
        self.shared.watches.lock().unwrap().insert(watch_id.to_string(), sinks);
        let res = self
            .rpc_call(
                "plugin.triggerStart",
                json!({
                    "watchId": watch_id,
                    "kind": kind,
                    "nodeId": node_id,
                    "typeId": type_id,
                    "label": label,
                    "config": config,
                    "pluginConfig": self.plugin_config(),
                    "workspace": workspace.map(|p| p.to_string_lossy().to_string()),
                }),
            )
            .await;
        if res.is_err() {
            self.shared.watches.lock().unwrap().remove(watch_id);
        }
        res.map(|_| ())
    }

    pub async fn stop_trigger(&self, watch_id: &str) {
        self.shared.watches.lock().unwrap().remove(watch_id);
        self.shared
            .notify("plugin.triggerStop", json!({ "watchId": watch_id }))
            .await;
    }

    pub fn advertises_node(&self, type_id: &str) -> bool {
        self.manifest.nodes.iter().any(|n| n.id == type_id)
    }

    pub async fn shutdown(&self) {
        if self.is_alive() {
            let _ = self
                .shared
                .request("plugin.shutdown", json!({}), Some(Duration::from_millis(1500)))
                .await;
        }
        let child = self.shared.child.lock().ok().and_then(|mut g| g.take());
        if let Some(mut c) = child {
            let _ = tokio::time::timeout(Duration::from_millis(800), c.wait()).await;
            let _ = c.kill().await;
        }
    }

    /// Registers every validated node advertised by this external plugin directly into `CoreRegistry`.
    pub fn register_into(self: &Arc<Self>, registry: &mut CoreRegistry) {
        for t in &self.manifest.types {
            if let Some(tid) = t.get("id").and_then(|v| v.as_str()) {
                registry.register_type(tid);
            }
        }
        for spec in &self.manifest.nodes {
            let exec = Arc::new(ExternalPluginNodeExecutor {
                plugin: self.clone(),
                type_id: spec.id.clone(),
                is_pure: spec.mode == crate::types::NodeMode::Pure,
            });
            registry.register(spec.clone(), exec);
        }
    }

    /// Full UI catalog entries for this plugin (raw declarations + plugin provenance).
    pub fn catalog_entries(&self) -> Vec<(String, Value)> {
        self.manifest
            .raw_nodes
            .iter()
            .filter_map(|raw| {
                let mut obj = raw.as_object()?.clone();
                let id = obj.get("id")?.as_str()?.to_string();
                obj.insert("pluginId".into(), json!(self.manifest.id));
                obj.insert("pluginSource".into(), json!("external"));
                if let Some(spec) = self.manifest.nodes.iter().find(|n| n.id == id) {
                    if !obj.contains_key("audit") {
                        if let Some(ref t) = spec.audit_tier {
                            obj.insert("audit".into(), json!({ "tier": t, "label": spec.audit_label.clone().unwrap_or_else(|| t.clone()) }));
                        }
                    }
                    obj.entry("group".to_string()).or_insert_with(|| json!(self.manifest.group));
                    obj.entry("version".to_string()).or_insert_with(|| json!(spec.version));
                    obj.entry("mode".to_string()).or_insert_with(|| json!("action"));
                    obj.entry("inputs".to_string()).or_insert_with(|| json!([]));
                    obj.entry("outputs".to_string()).or_insert_with(|| json!([]));
                    obj.entry("fields".to_string()).or_insert_with(|| json!([]));
                    obj.entry("defaults".to_string()).or_insert_with(|| json!({}));
                }
                Some((id, Value::Object(obj)))
            })
            .collect()
    }

    /// Merges this plugin's nodes, wire types, category and provenance into a UI catalog value.
    pub fn merge_into_catalog(&self, catalog: &mut Value) {
        let entries = self.catalog_entries();
        if let Some(reg) = catalog.get_mut("registry").and_then(|v| v.as_object_mut()) {
            for (id, entry) in &entries {
                reg.insert(id.clone(), entry.clone());
            }
        }
        if let Some(wt) = catalog.get_mut("wireTypes").and_then(|v| v.as_object_mut()) {
            for t in &self.manifest.types {
                if let Some(tid) = t.get("id").and_then(|v| v.as_str()) {
                    let slug = t.get("slug").and_then(|v| v.as_str()).unwrap_or(tid);
                    let label = t.get("label").and_then(|v| v.as_str()).unwrap_or(tid);
                    let color = t.get("color").and_then(|v| v.as_str()).unwrap_or("#9aa4b2");
                    wt.insert(tid.to_string(), json!([slug, label, color]));
                }
            }
        }
        if !entries.is_empty() {
            let visible: Vec<Value> = entries
                .iter()
                .filter(|(_, e)| e.get("hidden").and_then(|v| v.as_bool()) != Some(true))
                .map(|(id, _)| json!(id))
                .collect();
            if let Some(cats) = catalog.get_mut("categories").and_then(|v| v.as_array_mut()) {
                cats.push(json!([self.manifest.group, visible]));
            }
        }
        if let Some(plugs) = catalog.get_mut("plugins").and_then(|v| v.as_array_mut()) {
            plugs.push(json!({
                "id": self.manifest.id,
                "name": self.manifest.name,
                "version": self.manifest.version,
                "source": "external",
                "namespace": self.manifest.namespace,
                "permissions": self.manifest.permissions,
            }));
        }
    }
}

fn settings_defaults(settings: &[Value]) -> Map<String, Value> {
    let mut m = Map::new();
    for f in settings {
        if let (Some(id), Some(d)) = (f.get("id").and_then(|v| v.as_str()), f.get("default")) {
            m.insert(id.to_string(), d.clone());
        }
    }
    m
}

fn artifact_group_for(doc_name: &str) -> String {
    let label: String = doc_name
        .chars()
        .map(|c| if ".<>:\"/\\|?*".contains(c) || c.is_control() { '_' } else { c })
        .take(40)
        .collect::<String>()
        .trim()
        .to_string();
    let label = if label.is_empty() { "蓝图".to_string() } else { label };
    let digest = crate::crypto::sha256_hex(doc_name);
    format!("{}-{}", label, &digest[..12])
}

struct ExternalPluginNodeExecutor {
    plugin: Arc<StdioPluginProcess>,
    type_id: String,
    is_pure: bool,
}

#[async_trait]
impl NodeExecutor for ExternalPluginNodeExecutor {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        let mut inputs = Map::new();
        let port_ids: Vec<String> = ctx
            .indexed
            .ports
            .inputs
            .iter()
            .filter(|p| p.port_type != "Exec")
            .map(|p| p.id.clone())
            .collect();
        for pid in port_ids {
            if let Some(v) = ctx.read_input(&pid).await? {
                inputs.insert(pid, v);
            }
        }
        let fs_like = self.plugin.has_permission("fs") || self.plugin.has_permission("exec");
        let workspace_val = if fs_like {
            ctx.workspace_path()
                .map(|p| Value::String(p.to_string_lossy().to_string()))
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let exec_id = Uuid::new_v4().to_string();
        let (tx, mut rx) = mpsc::unbounded_channel::<ExecNotification>();
        let cancel = ctx.cancel_token();
        self.plugin.shared.execs.lock().unwrap().insert(
            exec_id.clone(),
            ExecServices {
                workspace: ctx.workspace_path(),
                imported_files: ctx.imported_files().to_vec(),
                demo: ctx.is_demo(),
                env_allowlist: ctx.exec_env_allowlist().to_vec(),
                artifact_group: artifact_group_for(ctx.document_name()),
                cancel: cancel.clone(),
                worker_service: {
                    let key = worker_capability(&self.plugin.manifest.id);
                    ctx.indexed.spec.execution_requirements.iter()
                        .find(|r| r.capability == key && !(r.skip_in_demo && ctx.is_demo()))
                        .and_then(|_| ctx.registry_arc().services.get(&key).cloned())
                },
                notif: tx,
            },
        );
        let mut perms: Vec<&String> = self.plugin.permissions.iter().collect();
        perms.sort();
        let is_trigger = ctx.indexed.spec.trigger;
        let trigger_val = if is_trigger {
            ctx.trigger_payload()
                .map(|p| json!({ "nodeId": ctx.indexed.node.id, "payload": p }))
                .unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        let params = json!({
            "execId": exec_id,
            "typeId": self.type_id,
            "nodeId": ctx.indexed.node.id,
            "nodeName": ctx.indexed.node.name,
            "config": ctx.indexed.node.config,
            "custom": ctx.indexed.node.custom,
            "inputs": inputs,
            "workspace": workspace_val,
            "permissions": perms,
            "demo": ctx.is_demo(),
            "pluginConfig": self.plugin.plugin_config(),
            "runId": ctx.run_id(),
            "activationId": ctx.activation_id,
            "document": { "name": ctx.document_name(), "demo": ctx.is_demo() },
            "trigger": trigger_val,
        });

        let ws_before = if fs_like { ctx.snapshot_workspace() } else { None };
        let shared = Arc::clone(&self.plugin.shared);
        struct ExecGuard {
            shared: Arc<PluginShared>,
            exec_id: String,
            completed: bool,
        }
        impl Drop for ExecGuard {
            fn drop(&mut self) {
                if let Ok(mut g) = self.shared.execs.lock() {
                    g.remove(&self.exec_id);
                }
                if !self.completed {
                    if let Ok(handle) = tokio::runtime::Handle::try_current() {
                        let shared = Arc::clone(&self.shared);
                        let exec_id = self.exec_id.clone();
                        handle.spawn(async move {
                            shared.notify("plugin.cancel", json!({ "execId": exec_id })).await;
                        });
                    }
                }
            }
        }
        let mut exec_guard = ExecGuard {
            shared: Arc::clone(&shared),
            exec_id: exec_id.clone(),
            completed: false,
        };
        let fut = shared.request("plugin.execute", params, None);
        tokio::pin!(fut);
        let outcome: Result<Value, ExecError> = loop {
            tokio::select! {
                res = &mut fut => break res.map_err(ExecError::Runtime),
                Some(n) = rx.recv() => apply_exec_notification(ctx, n),
                _ = cancel.cancelled() => {
                    shared.notify("plugin.cancel", json!({ "execId": exec_id })).await;
                    break Err(ExecError::Cancelled);
                }
            }
        };
        exec_guard.completed = true;
        drop(exec_guard);
        while let Ok(n) = rx.try_recv() {
            apply_exec_notification(ctx, n);
        }
        ctx.emit_workspace_diff(ws_before);
        let res = outcome?;

        if let Some(logs) = res.get("logs").and_then(|v| v.as_array()) {
            for entry in logs {
                if let Some(s) = entry.as_str() {
                    ctx.log(s, "info");
                }
            }
        }
        if let Some(traces) = res.get("traces").and_then(|v| v.as_array()) {
            for t in traces.iter().take(40) {
                apply_exec_notification(ctx, ExecNotification::Trace(t.clone()));
            }
        }

        let outputs = res
            .get("outputs")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        for k in outputs.keys() {
            let declared = ctx
                .indexed
                .ports
                .outputs
                .iter()
                .any(|p| &p.id == k && p.port_type != "Exec");
            if !declared {
                return Err(ExecError::Runtime(format!("未声明的数据输出：{}", k)));
            }
        }
        let preview = if self.plugin.has_permission("ui") {
            res.get("preview").and_then(sanitize_output_preview)
        } else {
            None
        };
        if self.is_pure {
            return Ok(NodeOutcome::pure(outputs).with_preview(preview));
        }
        let next = res
            .get("next")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| Some("done".to_string()));
        Ok(NodeOutcome { outputs, next, preview })
    }
}

fn apply_exec_notification(ctx: &mut NodeContext<'_>, n: ExecNotification) {
    match n {
        ExecNotification::Log { message, level } => ctx.log(&message, &level),
        ExecNotification::Step { step_id, phase, detail } => match phase.as_str() {
            "running" => {
                ctx.begin_step(&step_id);
                if let Some(d) = detail {
                    ctx.set_step_detail(&step_id, d);
                }
            }
            "detail" => {
                if let Some(d) = detail {
                    ctx.set_step_detail(&step_id, d);
                }
            }
            "completed" => ctx.finish_step(&step_id, detail),
            _ => {}
        },
        ExecNotification::Trace(t) => {
            let kind = t.get("kind").and_then(|v| v.as_str()).unwrap_or("info");
            let title = t.get("title").and_then(|v| v.as_str()).unwrap_or("插件步骤");
            let status = t.get("status").and_then(|v| v.as_str());
            let summary = t.get("summary").and_then(|v| v.as_str());
            let detail = t.get("detail").or_else(|| t.get("text")).and_then(|v| v.as_str());
            ctx.trace(kind, title, status, summary, detail, t.get("data").cloned());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
