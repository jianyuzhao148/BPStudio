//! `.bp` v2 TypeScript-first namespace resolution, capability mapping, and static effect analysis.

use crate::script::parser::{Expr, ObjProp, Stmt};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct ResolvedCapability {
    pub type_id: String,
    pub preset_config: Vec<(String, Value)>,
    pub default_output_override: Option<String>,
    pub is_map_foreach: bool,
    pub is_v2_agent: bool,
    pub is_pure_node: bool,
}

/// Resolves a direct imported function from `"bp"` (e.g. `agent`, `pause`, `exec`, `log`).
pub fn resolve_direct_bp_fn(name: &str) -> Option<ResolvedCapability> {
    match name {
        "agent" => Some(ResolvedCapability {
            type_id: "ai.agent".into(),
            preset_config: Vec::new(),
            default_output_override: None,
            is_map_foreach: false,
            is_v2_agent: true,
            is_pure_node: false,
        }),
        "pause" | "review" => Some(ResolvedCapability {
            type_id: "flow.pause".into(),
            preset_config: Vec::new(),
            default_output_override: None,
            is_map_foreach: false,
            is_v2_agent: false,
            is_pure_node: false,
        }),
        "exec" => Some(ResolvedCapability {
            type_id: "system.exec".into(),
            preset_config: Vec::new(),
            default_output_override: None,
            is_map_foreach: false,
            is_v2_agent: false,
            is_pure_node: false,
        }),
        "log" => Some(ResolvedCapability {
            type_id: "debug.log".into(),
            preset_config: Vec::new(),
            default_output_override: None,
            is_map_foreach: false,
            is_v2_agent: false,
            is_pure_node: false,
        }),
        "assert" => Some(ResolvedCapability {
            type_id: "debug.assert".into(),
            preset_config: Vec::new(),
            default_output_override: None,
            is_map_foreach: false,
            is_v2_agent: false,
            is_pure_node: false,
        }),
        "delay" => Some(ResolvedCapability {
            type_id: "flow.delay".into(),
            preset_config: Vec::new(),
            default_output_override: None,
            is_map_foreach: false,
            is_v2_agent: false,
            is_pure_node: false,
        }),
        "now" => Some(ResolvedCapability {
            type_id: "data.now".into(),
            preset_config: Vec::new(),
            default_output_override: Some("text".into()),
            is_map_foreach: false,
            is_v2_agent: false,
            is_pure_node: true,
        }),
        _ => None,
    }
}

/// Returns true if `name` is a built-in `"bp"` namespace object (`fs`, `flow`, `http`, `git`, `archive`, `table`, `xml`).
pub fn is_bp_namespace(name: &str) -> bool {
    matches!(
        name,
        "fs" | "flow" | "http" | "git" | "archive" | "table" | "xml"
    )
}

/// Resolves `<namespace>.<method>` for `"bp"` v2 namespaces.
pub fn resolve_namespace_method(ns: &str, method: &str) -> Option<ResolvedCapability> {
    let cap = |tid: &str| ResolvedCapability {
        type_id: tid.into(),
        preset_config: Vec::new(),
        default_output_override: None,
        is_map_foreach: false,
        is_v2_agent: false,
        is_pure_node: false,
    };
    let cap_cfg = |tid: &str, key: &str, val: Value| ResolvedCapability {
        type_id: tid.into(),
        preset_config: vec![(key.into(), val)],
        default_output_override: None,
        is_map_foreach: false,
        is_v2_agent: false,
        is_pure_node: false,
    };
    match (ns, method) {
        // fs.*
        ("fs", "read" | "readText") => Some(cap("file.read")),
        ("fs", "write" | "writeText") => Some(cap("file.write")),
        ("fs", "readJson") => Some(cap("file.json")),
        ("fs", "writeJson") => Some(cap("file.write-json")),
        ("fs", "list" | "listDir") => Some(cap("file.list-dir")),
        ("fs", "sync" | "syncDir") => Some(cap("file.sync")),
        ("fs", "renameExt") => Some(cap("file.rename-ext")),
        ("fs", "hash" | "hashManifest") => Some(cap("file.hash-manifest")),
        ("fs", "diff" | "diffManifest") => Some(ResolvedCapability {
            is_pure_node: true,
            ..cap("file.diff-manifest")
        }),
        ("fs", "readImage") => Some(ResolvedCapability {
            is_pure_node: true,
            ..cap("file.image")
        }),
        ("fs", "saveImage") => Some(cap("file.save-image")),
        ("fs", "ref" | "fileRef") => Some(ResolvedCapability {
            is_pure_node: true,
            ..cap("file.reference")
        }),
        ("fs", "exists") => Some(ResolvedCapability {
            default_output_override: Some("exists".into()),
            ..cap_cfg("file.ops", "op", json!("exists"))
        }),
        ("fs", "mkdir") => Some(ResolvedCapability {
            default_output_override: Some("path".into()),
            ..cap_cfg("file.ops", "op", json!("mkdir"))
        }),
        ("fs", "copy") => Some(ResolvedCapability {
            default_output_override: Some("path".into()),
            ..cap_cfg("file.ops", "op", json!("copy"))
        }),
        ("fs", "move") => Some(ResolvedCapability {
            default_output_override: Some("path".into()),
            ..cap_cfg("file.ops", "op", json!("move"))
        }),
        ("fs", "remove" | "rm") => Some(ResolvedCapability {
            default_output_override: Some("path".into()),
            ..cap_cfg("file.ops", "op", json!("remove"))
        }),

        // archive.*
        ("archive", "zip") => Some(cap_cfg("file.archive", "action", json!("zip"))),
        ("archive", "unzip") => Some(cap_cfg("file.archive", "action", json!("unzip"))),
        ("archive", "verify" | "verifyZip") => Some(cap("file.verify-zip")),

        // table.*
        ("table", "readCsv") => Some(cap("csv.read")),
        ("table", "writeCsv") => Some(cap("csv.write")),
        ("table", "readExcel") => Some(cap("excel.read")),
        ("table", "writeExcel") => Some(cap("excel.write")),

        // xml.*
        ("xml", "read" | "load") => Some(cap("xml.load")),
        ("xml", "write" | "save") => Some(cap("xml.save")),

        // http.*
        ("http", "request") => Some(cap("net.http")),
        ("http", "get") => Some(cap_cfg("net.http", "method", json!("GET"))),
        ("http", "post") => Some(cap_cfg("net.http", "method", json!("POST"))),
        ("http", "put") => Some(cap_cfg("net.http", "method", json!("PUT"))),
        ("http", "patch") => Some(cap_cfg("net.http", "method", json!("PATCH"))),
        ("http", "delete") => Some(cap_cfg("net.http", "method", json!("DELETE"))),

        // git.*
        ("git", "status") => Some(cap_cfg("system.git", "action", json!("status"))),
        ("git", "pull") => Some(cap_cfg("system.git", "action", json!("pull"))),
        ("git", "diff") => Some(cap_cfg("system.git", "action", json!("diff"))),

        // flow.*
        ("flow", "map") => Some(ResolvedCapability {
            type_id: "flow.foreach".into(),
            preset_config: Vec::new(),
            default_output_override: Some("results".into()),
            is_map_foreach: true,
            is_v2_agent: false,
            is_pure_node: false,
        }),
        ("flow", "forEach") => Some(cap("flow.foreach")),
        ("flow", "forRange") => Some(cap("flow.for-range")),
        ("flow", "parallel") => Some(cap("flow.parallel")),
        ("flow", "retry") => Some(cap("flow.retry")),
        ("flow", "delay") => Some(cap("flow.delay")),
        ("flow", "pause") => Some(cap("flow.pause")),
        ("flow", "callBlueprint") => Some(cap("flow.call-blueprint")),
        ("flow", "onGit") => Some(cap("trigger.git")),
        ("flow", "onCron") => Some(cap("trigger.cron")),
        ("flow", "setLoopState") => Some(cap("flow.loop-state")),
        _ => None,
    }
}

/// Maps v2 ergonomic parameter names onto canonical node pin/config IDs.
pub fn map_v2_param_alias<'a>(type_id: &str, key: &'a str) -> &'a str {
    match (type_id, key) {
        ("file.sync", "from" | "src") => "source",
        ("file.sync", "to" | "dst") => "target",
        ("file.ops", "from" | "src") => "path",
        ("file.ops", "to" | "dst") => "target",
        ("file.archive", "from" | "src") => "source",
        ("file.archive", "to" | "dst") => "target",
        ("file.list-dir", "ext") => "extensions",
        ("flow.retry", "attempts") => "maxAttempts",
        ("ai.agent", "profile") => "agentId",
        _ => key,
    }
}

/// Computes which top-level `FnDecl` functions transitively invoke any blueprint effect
/// (so effectful functions become `SubgraphDef`, while pure functions become JS sandbox helpers).
pub fn classify_effectful_functions(
    fns: &[(String, &[Stmt])],
    effect_roots: &HashSet<String>,
) -> HashSet<String> {
    let mut effectful: HashSet<String> = HashSet::new();
    let fn_names: HashSet<&str> = fns.iter().map(|(n, _)| n.as_str()).collect();
    let mut calls_by_fn: HashMap<&str, HashSet<String>> = HashMap::new();

    for (name, body) in fns {
        let mut called = HashSet::new();
        let mut direct_effect = false;
        scan_stmts_effects(body, effect_roots, &fn_names, &mut called, &mut direct_effect);
        if direct_effect {
            effectful.insert(name.clone());
        }
        calls_by_fn.insert(name.as_str(), called);
    }

    // Fixed-point propagation: if `foo` calls an effectful `bar`, `foo` is also effectful.
    loop {
        let mut changed = false;
        for (name, _) in fns {
            if effectful.contains(name) {
                continue;
            }
            if let Some(called) = calls_by_fn.get(name.as_str()) {
                if called.iter().any(|c| effectful.contains(c)) {
                    effectful.insert(name.clone());
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    effectful
}

fn scan_expr_effects(
    expr: &Expr,
    effect_roots: &HashSet<String>,
    fn_names: &HashSet<&str>,
    called_fns: &mut HashSet<String>,
    has_effect: &mut bool,
) {
    match expr {
        Expr::Call { callee, args, .. } => {
            match callee.as_ref() {
                Expr::Ident { name, .. } => {
                    if effect_roots.contains(name) {
                        *has_effect = true;
                    }
                    if fn_names.contains(name.as_str()) {
                        called_fns.insert(name.clone());
                    }
                }
                Expr::Member { object, .. } => {
                    if let Expr::Ident { name, .. } = object.as_ref() {
                        if effect_roots.contains(name) {
                            *has_effect = true;
                        }
                    } else {
                        scan_expr_effects(object, effect_roots, fn_names, called_fns, has_effect);
                    }
                }
                other => scan_expr_effects(other, effect_roots, fn_names, called_fns, has_effect),
            }
            for a in args {
                scan_expr_effects(a, effect_roots, fn_names, called_fns, has_effect);
            }
        }
        Expr::Member { object, .. } => {
            scan_expr_effects(object, effect_roots, fn_names, called_fns, has_effect);
        }
        Expr::Index { object, index, .. } => {
            scan_expr_effects(object, effect_roots, fn_names, called_fns, has_effect);
            scan_expr_effects(index, effect_roots, fn_names, called_fns, has_effect);
        }
        Expr::Array { elements, .. } => {
            for e in elements {
                scan_expr_effects(e, effect_roots, fn_names, called_fns, has_effect);
            }
        }
        Expr::Spread { arg, .. } | Expr::Unary { arg, .. } => {
            scan_expr_effects(arg, effect_roots, fn_names, called_fns, has_effect);
        }
        Expr::Object { props, .. } => {
            for p in props {
                match p {
                    ObjProp::Spread(e, _) => {
                        scan_expr_effects(e, effect_roots, fn_names, called_fns, has_effect)
                    }
                    ObjProp::KeyVal(_, v, _) => {
                        scan_expr_effects(v, effect_roots, fn_names, called_fns, has_effect)
                    }
                }
            }
        }
        Expr::Template { parts, .. } => {
            for p in parts {
                if let crate::script::parser::TemplatePart::Expr(e) = p {
                    scan_expr_effects(e, effect_roots, fn_names, called_fns, has_effect);
                }
            }
        }
        Expr::Binary { left, right, .. } => {
            scan_expr_effects(left, effect_roots, fn_names, called_fns, has_effect);
            scan_expr_effects(right, effect_roots, fn_names, called_fns, has_effect);
        }
        Expr::Conditional {
            test,
            consequent,
            alternate,
            ..
        } => {
            scan_expr_effects(test, effect_roots, fn_names, called_fns, has_effect);
            scan_expr_effects(consequent, effect_roots, fn_names, called_fns, has_effect);
            scan_expr_effects(alternate, effect_roots, fn_names, called_fns, has_effect);
        }
        Expr::NewExpr { callee, args, .. } => {
            scan_expr_effects(callee, effect_roots, fn_names, called_fns, has_effect);
            for a in args {
                scan_expr_effects(a, effect_roots, fn_names, called_fns, has_effect);
            }
        }
        Expr::ArrowFn {
            body, expr_body, ..
        } => {
            if let Some(e) = expr_body {
                scan_expr_effects(e, effect_roots, fn_names, called_fns, has_effect);
            }
            scan_stmts_effects(body, effect_roots, fn_names, called_fns, has_effect);
        }
        Expr::Literal { .. }
        | Expr::Regex { .. }
        | Expr::Undefined { .. }
        | Expr::Ident { .. } => {}
    }
}

fn scan_stmts_effects(
    stmts: &[Stmt],
    effect_roots: &HashSet<String>,
    fn_names: &HashSet<&str>,
    called_fns: &mut HashSet<String>,
    has_effect: &mut bool,
) {
    for stmt in stmts {
        match stmt {
            Stmt::VarDecl { init, .. } => {
                if let Some(e) = init {
                    scan_expr_effects(e, effect_roots, fn_names, called_fns, has_effect);
                }
            }
            Stmt::AssignStmt { value, .. } => {
                scan_expr_effects(value, effect_roots, fn_names, called_fns, has_effect);
            }
            Stmt::ExprStmt { expr, .. } => {
                scan_expr_effects(expr, effect_roots, fn_names, called_fns, has_effect);
            }
            Stmt::IfStmt {
                test,
                consequent,
                alternate,
                ..
            } => {
                scan_expr_effects(test, effect_roots, fn_names, called_fns, has_effect);
                scan_stmts_effects(consequent, effect_roots, fn_names, called_fns, has_effect);
                if let Some(alt) = alternate {
                    scan_stmts_effects(alt, effect_roots, fn_names, called_fns, has_effect);
                }
            }
            Stmt::ForOfStmt { iterable, body, .. } => {
                scan_expr_effects(iterable, effect_roots, fn_names, called_fns, has_effect);
                scan_stmts_effects(body, effect_roots, fn_names, called_fns, has_effect);
            }
            Stmt::TryStmt { block, handler, .. } => {
                scan_stmts_effects(block, effect_roots, fn_names, called_fns, has_effect);
                scan_stmts_effects(handler, effect_roots, fn_names, called_fns, has_effect);
            }
            Stmt::ReturnStmt { argument, .. } => {
                if let Some(e) = argument {
                    scan_expr_effects(e, effect_roots, fn_names, called_fns, has_effect);
                }
            }
            Stmt::FnDecl { body, .. } => {
                scan_stmts_effects(body, effect_roots, fn_names, called_fns, has_effect);
            }
            Stmt::BreakStmt { .. }
            | Stmt::ImportDecl { .. }
            | Stmt::TypeDecl { .. }
            | Stmt::ExportDefault { .. } => {}
        }
    }
}

/// Returns true if an expression invokes any effect root in `effect_roots`.
pub fn expr_has_effect(expr: &Expr, effect_roots: &HashSet<String>) -> bool {
    let empty = HashSet::new();
    let mut called = HashSet::new();
    let mut has = false;
    scan_expr_effects(expr, effect_roots, &empty, &mut called, &mut has);
    has
}

/// Returns true if a statement invokes any effect root in `effect_roots`.
pub fn stmt_has_effect(stmt: &Stmt, effect_roots: &HashSet<String>) -> bool {
    let empty = HashSet::new();
    let mut called = HashSet::new();
    let mut has = false;
    scan_stmts_effects(std::slice::from_ref(stmt), effect_roots, &empty, &mut called, &mut has);
    has
}
