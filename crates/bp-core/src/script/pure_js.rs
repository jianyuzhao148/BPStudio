//! Pure-JS AST emitter and lexical free-variable analyzer for `.bp` v2.
//! Used to fold contiguous pure TS statements and inline pure expressions into
//! zero-I/O embedded `code.script` (JS sandbox) nodes cleanly with all TS types stripped.

use crate::script::parser::{Expr, FnParam, ObjProp, Pattern, Stmt, TemplatePart};
use std::collections::HashSet;

fn is_valid_js_ident(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

fn emit_pattern(pat: &Pattern) -> String {
    match pat {
        Pattern::Ident(s) => s.clone(),
        Pattern::Array(items) => format!("[{}]", items.join(", ")),
        Pattern::Object(props) => {
            let parts: Vec<String> = props
                .iter()
                .map(|(k, alias)| {
                    if k == alias {
                        k.clone()
                    } else {
                        format!("{}: {}", k, alias)
                    }
                })
                .collect();
            format!("{{ {} }}", parts.join(", "))
        }
    }
}

pub fn pattern_bound_names(pat: &Pattern) -> Vec<String> {
    match pat {
        Pattern::Ident(s) => vec![s.clone()],
        Pattern::Array(items) => items.clone(),
        Pattern::Object(props) => props.iter().map(|(_, alias)| alias.clone()).collect(),
    }
}

fn escape_template_text(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('`', "\\`")
        .replace("${", "\\${")
}

pub fn emit_js_expr(expr: &Expr) -> String {
    match expr {
        Expr::Literal { value, .. } => serde_json::to_string(value).unwrap_or_else(|_| "null".into()),
        Expr::Regex { raw, .. } => raw.clone(),
        Expr::Undefined { .. } => "undefined".to_string(),
        Expr::Ident { name, .. } => name.clone(),
        Expr::Template { parts, .. } => {
            let mut out = String::from("`");
            for p in parts {
                match p {
                    TemplatePart::Text(t) => out.push_str(&escape_template_text(t)),
                    TemplatePart::Expr(e) => {
                        out.push_str("${");
                        out.push_str(&emit_js_expr(e));
                        out.push('}');
                    }
                }
            }
            out.push('`');
            out
        }
        Expr::Array { elements, .. } => {
            let parts: Vec<String> = elements.iter().map(emit_js_expr).collect();
            format!("[{}]", parts.join(", "))
        }
        Expr::Spread { arg, .. } => format!("...{}", emit_js_expr(arg)),
        Expr::Object { props, .. } => {
            let parts: Vec<String> = props
                .iter()
                .map(|p| match p {
                    ObjProp::Spread(e, _) => format!("...{}", emit_js_expr(e)),
                    ObjProp::KeyVal(k, v, _) => {
                        let key = if is_valid_js_ident(k) {
                            k.clone()
                        } else {
                            serde_json::to_string(k).unwrap_or_else(|_| format!("\"{}\"", k))
                        };
                        format!("{}: {}", key, emit_js_expr(v))
                    }
                })
                .collect();
            format!("({{ {} }})", parts.join(", "))
        }
        Expr::Member {
            object,
            property,
            optional,
            ..
        } => {
            let op = if *optional { "?." } else { "." };
            format!("{}{}{}", emit_js_expr(object), op, property)
        }
        Expr::Index {
            object,
            index,
            optional,
            ..
        } => {
            let op = if *optional { "?.[" } else { "[" };
            format!("{}{}{}]", emit_js_expr(object), op, emit_js_expr(index))
        }
        Expr::Call { callee, args, .. } => {
            let a: Vec<String> = args.iter().map(emit_js_expr).collect();
            format!("{}({})", emit_js_expr(callee), a.join(", "))
        }
        Expr::NewExpr { callee, args, .. } => {
            let a: Vec<String> = args.iter().map(emit_js_expr).collect();
            format!("new {}({})", emit_js_expr(callee), a.join(", "))
        }
        Expr::ArrowFn {
            params,
            body,
            expr_body,
            raw_body,
            is_expr,
            ..
        } => {
            let p: Vec<String> = params.iter().map(emit_pattern).collect();
            if *is_expr {
                if let Some(e) = expr_body {
                    format!("(({}) => {})", p.join(", "), emit_js_expr(e))
                } else if let Some(raw) = raw_body {
                    format!("(({}) => ({}))", p.join(", "), raw)
                } else {
                    format!("(({}) => undefined)", p.join(", "))
                }
            } else if !body.is_empty() {
                let stmts: Vec<String> = body.iter().map(emit_js_stmt).collect();
                format!("(({}) => {{ {} }})", p.join(", "), stmts.join("\n"))
            } else if let Some(raw) = raw_body {
                format!("(({}) => {{ {} }})", p.join(", "), raw)
            } else {
                format!("(({}) => {{}})", p.join(", "))
            }
        }
        Expr::Unary { op, arg, .. } => {
            if op == "typeof" {
                format!("(typeof {})", emit_js_expr(arg))
            } else {
                format!("({}{})", op, emit_js_expr(arg))
            }
        }
        Expr::Binary {
            op, left, right, ..
        } => format!("({} {} {})", emit_js_expr(left), op, emit_js_expr(right)),
        Expr::Conditional {
            test,
            consequent,
            alternate,
            ..
        } => format!(
            "({} ? {} : {})",
            emit_js_expr(test),
            emit_js_expr(consequent),
            emit_js_expr(alternate)
        ),
    }
}

pub fn emit_js_stmt(stmt: &Stmt) -> String {
    match stmt {
        Stmt::VarDecl {
            is_let,
            target,
            init,
            ..
        } => {
            let kw = if *is_let { "let" } else { "const" };
            match init {
                Some(e) => format!("{} {} = {};", kw, emit_pattern(target), emit_js_expr(e)),
                None => format!("{} {};", kw, emit_pattern(target)),
            }
        }
        Stmt::AssignStmt {
            target, op, value, ..
        } => format!("{} {} {};", target, op, emit_js_expr(value)),
        Stmt::ExprStmt { expr, .. } => format!("{};", emit_js_expr(expr)),
        Stmt::IfStmt {
            test,
            consequent,
            alternate,
            ..
        } => {
            let then_s: Vec<String> = consequent.iter().map(emit_js_stmt).collect();
            if let Some(alt) = alternate {
                let else_s: Vec<String> = alt.iter().map(emit_js_stmt).collect();
                format!(
                    "if ({}) {{\n{}\n}} else {{\n{}\n}}",
                    emit_js_expr(test),
                    then_s.join("\n"),
                    else_s.join("\n")
                )
            } else {
                format!("if ({}) {{\n{}\n}}", emit_js_expr(test), then_s.join("\n"))
            }
        }
        Stmt::ForOfStmt {
            binding,
            iterable,
            body,
            ..
        } => {
            let b: Vec<String> = body.iter().map(emit_js_stmt).collect();
            format!(
                "for (const {} of {}) {{\n{}\n}}",
                emit_pattern(binding),
                emit_js_expr(iterable),
                b.join("\n")
            )
        }
        Stmt::TryStmt {
            block,
            handler_param,
            handler,
            ..
        } => {
            let b: Vec<String> = block.iter().map(emit_js_stmt).collect();
            let h: Vec<String> = handler.iter().map(emit_js_stmt).collect();
            let p = handler_param
                .as_deref()
                .map(|s| format!("({})", s))
                .unwrap_or_default();
            format!("try {{\n{}\n}} catch {} {{\n{}\n}}", b.join("\n"), p, h.join("\n"))
        }
        Stmt::ReturnStmt { argument, .. } => match argument {
            Some(e) => format!("return {};", emit_js_expr(e)),
            None => "return;".to_string(),
        },
        Stmt::BreakStmt { .. } => "break;".to_string(),
        Stmt::FnDecl {
            name, params, body, ..
        } => emit_js_helper_fn(name, params, body),
        Stmt::ImportDecl { .. } | Stmt::TypeDecl { .. } | Stmt::ExportDefault { .. } => {
            String::new()
        }
    }
}

pub fn emit_js_helper_fn(name: &str, params: &[FnParam], body: &[Stmt]) -> String {
    let ps: Vec<String> = params
        .iter()
        .map(|p| match &p.default {
            Some(d) => format!("{} = {}", p.name, emit_js_expr(d)),
            None => p.name.clone(),
        })
        .collect();
    let bs: Vec<String> = body.iter().map(emit_js_stmt).collect();
    format!("function {}({}) {{\n{}\n}}", name, ps.join(", "), bs.join("\n"))
}

// --- Lexical Free-Variable Collection ---

pub fn collect_free_idents_expr(
    expr: &Expr,
    locals: &HashSet<String>,
    out: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    match expr {
        Expr::Literal { .. } | Expr::Regex { .. } | Expr::Undefined { .. } => {}
        Expr::Ident { name, .. } => {
            if !locals.contains(name) && seen.insert(name.clone()) {
                out.push(name.clone());
            }
        }
        Expr::Template { parts, .. } => {
            for p in parts {
                if let TemplatePart::Expr(e) = p {
                    collect_free_idents_expr(e, locals, out, seen);
                }
            }
        }
        Expr::Array { elements, .. } => {
            for e in elements {
                collect_free_idents_expr(e, locals, out, seen);
            }
        }
        Expr::Spread { arg, .. } => collect_free_idents_expr(arg, locals, out, seen),
        Expr::Object { props, .. } => {
            for p in props {
                match p {
                    ObjProp::Spread(e, _) => collect_free_idents_expr(e, locals, out, seen),
                    ObjProp::KeyVal(_, v, _) => collect_free_idents_expr(v, locals, out, seen),
                }
            }
        }
        Expr::Member { object, .. } => collect_free_idents_expr(object, locals, out, seen),
        Expr::Index { object, index, .. } => {
            collect_free_idents_expr(object, locals, out, seen);
            collect_free_idents_expr(index, locals, out, seen);
        }
        Expr::Call { callee, args, .. } | Expr::NewExpr { callee, args, .. } => {
            collect_free_idents_expr(callee, locals, out, seen);
            for a in args {
                collect_free_idents_expr(a, locals, out, seen);
            }
        }
        Expr::ArrowFn {
            params,
            body,
            expr_body,
            ..
        } => {
            let mut inner = locals.clone();
            for p in params {
                for n in pattern_bound_names(p) {
                    inner.insert(n);
                }
            }
            if let Some(e) = expr_body {
                collect_free_idents_expr(e, &inner, out, seen);
            }
            collect_free_idents_stmts(body, &mut inner, out, seen);
        }
        Expr::Unary { arg, .. } => collect_free_idents_expr(arg, locals, out, seen),
        Expr::Binary { left, right, .. } => {
            collect_free_idents_expr(left, locals, out, seen);
            collect_free_idents_expr(right, locals, out, seen);
        }
        Expr::Conditional {
            test,
            consequent,
            alternate,
            ..
        } => {
            collect_free_idents_expr(test, locals, out, seen);
            collect_free_idents_expr(consequent, locals, out, seen);
            collect_free_idents_expr(alternate, locals, out, seen);
        }
    }
}

pub fn collect_free_idents_stmts(
    stmts: &[Stmt],
    locals: &mut HashSet<String>,
    out: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    for stmt in stmts {
        match stmt {
            Stmt::VarDecl { target, init, .. } => {
                if let Some(e) = init {
                    collect_free_idents_expr(e, locals, out, seen);
                }
                for n in pattern_bound_names(target) {
                    locals.insert(n);
                }
            }
            Stmt::AssignStmt { target, value, .. } => {
                if !locals.contains(target) && seen.insert(target.clone()) {
                    out.push(target.clone());
                }
                collect_free_idents_expr(value, locals, out, seen);
            }
            Stmt::ExprStmt { expr, .. } => collect_free_idents_expr(expr, locals, out, seen),
            Stmt::IfStmt {
                test,
                consequent,
                alternate,
                ..
            } => {
                collect_free_idents_expr(test, locals, out, seen);
                let mut t_loc = locals.clone();
                collect_free_idents_stmts(consequent, &mut t_loc, out, seen);
                if let Some(alt) = alternate {
                    let mut f_loc = locals.clone();
                    collect_free_idents_stmts(alt, &mut f_loc, out, seen);
                }
            }
            Stmt::ForOfStmt {
                binding,
                iterable,
                body,
                ..
            } => {
                collect_free_idents_expr(iterable, locals, out, seen);
                let mut b_loc = locals.clone();
                for n in pattern_bound_names(binding) {
                    b_loc.insert(n);
                }
                collect_free_idents_stmts(body, &mut b_loc, out, seen);
            }
            Stmt::TryStmt {
                block,
                handler_param,
                handler,
                ..
            } => {
                let mut b_loc = locals.clone();
                collect_free_idents_stmts(block, &mut b_loc, out, seen);
                let mut h_loc = locals.clone();
                if let Some(p) = handler_param {
                    h_loc.insert(p.clone());
                }
                collect_free_idents_stmts(handler, &mut h_loc, out, seen);
            }
            Stmt::ReturnStmt { argument, .. } => {
                if let Some(e) = argument {
                    collect_free_idents_expr(e, locals, out, seen);
                }
            }
            Stmt::FnDecl {
                name, params, body, ..
            } => {
                locals.insert(name.clone());
                let mut fn_loc = locals.clone();
                for p in params {
                    if let Some(d) = &p.default {
                        collect_free_idents_expr(d, locals, out, seen);
                    }
                    fn_loc.insert(p.name.clone());
                }
                collect_free_idents_stmts(body, &mut fn_loc, out, seen);
            }
            Stmt::BreakStmt { .. }
            | Stmt::ImportDecl { .. }
            | Stmt::TypeDecl { .. }
            | Stmt::ExportDefault { .. } => {}
        }
    }
}

/// Collects all identifier names written via `AssignStmt` inside a statement list.
pub fn collect_assigned_targets(stmts: &[Stmt], out: &mut HashSet<String>) {
    for stmt in stmts {
        match stmt {
            Stmt::AssignStmt { target, .. } => {
                out.insert(target.clone());
            }
            Stmt::IfStmt {
                consequent,
                alternate,
                ..
            } => {
                collect_assigned_targets(consequent, out);
                if let Some(alt) = alternate {
                    collect_assigned_targets(alt, out);
                }
            }
            Stmt::ForOfStmt { body, .. } => collect_assigned_targets(body, out),
            Stmt::TryStmt { block, handler, .. } => {
                collect_assigned_targets(block, out);
                collect_assigned_targets(handler, out);
            }
            _ => {}
        }
    }
}

/// Collects direct member property accesses `ident.prop` for free (non-local) identifiers in an expression.
pub fn collect_member_props_expr(
    expr: &Expr,
    locals: &HashSet<String>,
    out: &mut std::collections::HashMap<String, Vec<String>>,
) {
    match expr {
        Expr::Literal { .. } | Expr::Regex { .. } | Expr::Undefined { .. } | Expr::Ident { .. } => {}
        Expr::Member {
            object, property, ..
        } => {
            if let Expr::Ident { name, .. } = object.as_ref() {
                if !locals.contains(name) {
                    let list = out.entry(name.clone()).or_default();
                    if !list.iter().any(|p| p == property) {
                        list.push(property.clone());
                    }
                }
            } else {
                collect_member_props_expr(object, locals, out);
            }
        }
        Expr::Template { parts, .. } => {
            for p in parts {
                if let TemplatePart::Expr(e) = p {
                    collect_member_props_expr(e, locals, out);
                }
            }
        }
        Expr::Array { elements, .. } => {
            for e in elements {
                collect_member_props_expr(e, locals, out);
            }
        }
        Expr::Spread { arg, .. } => collect_member_props_expr(arg, locals, out),
        Expr::Object { props, .. } => {
            for p in props {
                match p {
                    ObjProp::Spread(e, _) => collect_member_props_expr(e, locals, out),
                    ObjProp::KeyVal(_, v, _) => collect_member_props_expr(v, locals, out),
                }
            }
        }
        Expr::Index { object, index, .. } => {
            collect_member_props_expr(object, locals, out);
            collect_member_props_expr(index, locals, out);
        }
        Expr::Call { callee, args, .. } | Expr::NewExpr { callee, args, .. } => {
            collect_member_props_expr(callee, locals, out);
            for a in args {
                collect_member_props_expr(a, locals, out);
            }
        }
        Expr::ArrowFn {
            params,
            body,
            expr_body,
            ..
        } => {
            let mut inner = locals.clone();
            for p in params {
                for n in pattern_bound_names(p) {
                    inner.insert(n);
                }
            }
            if let Some(e) = expr_body {
                collect_member_props_expr(e, &inner, out);
            }
            collect_member_props_stmts(body, &mut inner, out);
        }
        Expr::Unary { arg, .. } => collect_member_props_expr(arg, locals, out),
        Expr::Binary { left, right, .. } => {
            collect_member_props_expr(left, locals, out);
            collect_member_props_expr(right, locals, out);
        }
        Expr::Conditional {
            test,
            consequent,
            alternate,
            ..
        } => {
            collect_member_props_expr(test, locals, out);
            collect_member_props_expr(consequent, locals, out);
            collect_member_props_expr(alternate, locals, out);
        }
    }
}

pub fn collect_member_props_stmts(
    stmts: &[Stmt],
    locals: &mut HashSet<String>,
    out: &mut std::collections::HashMap<String, Vec<String>>,
) {
    for stmt in stmts {
        match stmt {
            Stmt::VarDecl { target, init, .. } => {
                if let Some(e) = init {
                    collect_member_props_expr(e, locals, out);
                }
                for n in pattern_bound_names(target) {
                    locals.insert(n);
                }
            }
            Stmt::AssignStmt { value, .. } => collect_member_props_expr(value, locals, out),
            Stmt::ExprStmt { expr, .. } => collect_member_props_expr(expr, locals, out),
            Stmt::IfStmt {
                test,
                consequent,
                alternate,
                ..
            } => {
                collect_member_props_expr(test, locals, out);
                let mut t_loc = locals.clone();
                collect_member_props_stmts(consequent, &mut t_loc, out);
                if let Some(alt) = alternate {
                    let mut f_loc = locals.clone();
                    collect_member_props_stmts(alt, &mut f_loc, out);
                }
            }
            Stmt::ForOfStmt {
                binding,
                iterable,
                body,
                ..
            } => {
                collect_member_props_expr(iterable, locals, out);
                let mut b_loc = locals.clone();
                for n in pattern_bound_names(binding) {
                    b_loc.insert(n);
                }
                collect_member_props_stmts(body, &mut b_loc, out);
            }
            Stmt::TryStmt {
                block,
                handler_param,
                handler,
                ..
            } => {
                let mut b_loc = locals.clone();
                collect_member_props_stmts(block, &mut b_loc, out);
                let mut h_loc = locals.clone();
                if let Some(p) = handler_param {
                    h_loc.insert(p.clone());
                }
                collect_member_props_stmts(handler, &mut h_loc, out);
            }
            Stmt::ReturnStmt { argument, .. } => {
                if let Some(e) = argument {
                    collect_member_props_expr(e, locals, out);
                }
            }
            Stmt::FnDecl {
                name, params, body, ..
            } => {
                locals.insert(name.clone());
                let mut fn_loc = locals.clone();
                for p in params {
                    if let Some(d) = &p.default {
                        collect_member_props_expr(d, locals, out);
                    }
                    fn_loc.insert(p.name.clone());
                }
                collect_member_props_stmts(body, &mut fn_loc, out);
            }
            Stmt::BreakStmt { .. }
            | Stmt::ImportDecl { .. }
            | Stmt::TypeDecl { .. }
            | Stmt::ExportDefault { .. } => {}
        }
    }
}
