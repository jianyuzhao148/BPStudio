use crate::script::ts_types::{TsProp, TsType};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Loc {
    pub line: usize,
    pub col: usize,
}

#[derive(Debug, Clone, PartialEq)]
enum TokKind {
    Ident(String),
    Keyword(String),
    Number(f64),
    Str(String),
    Regex(String),
    Template(Vec<RawTemplatePart>),
    Op(String),
    Punct(char),
    Other(char),
    Eof,
}

#[derive(Debug, Clone, PartialEq)]
enum RawTemplatePart {
    Text(String),
    Expr(String, Loc),
}

#[derive(Debug, Clone)]
struct Token {
    kind: TokKind,
    start: usize,
    end: usize,
    loc: Loc,
}

#[derive(Debug, Clone)]
pub enum TemplatePart {
    Text(String),
    Expr(Expr),
}

#[derive(Debug, Clone)]
pub struct Program {
    pub body: Vec<Stmt>,
}

#[derive(Debug, Clone)]
pub enum Pattern {
    Ident(String),
    Object(Vec<(String, String)>), // (key, alias)
    Array(Vec<String>),
}

#[derive(Debug, Clone)]
pub struct FnParam {
    pub name: String,
    pub ty: Option<TsType>,
    pub default: Option<Expr>,
}

#[derive(Debug, Clone)]
pub enum ObjProp {
    KeyVal(String, Expr, Loc),
    Spread(Expr, Loc),
}

#[derive(Debug, Clone)]
pub enum Stmt {
    ImportDecl {
        default: Option<String>,
        namespace: Option<String>,
        named: Vec<(String, String)>, // (imported, local)
        source: String,
        loc: Loc,
    },
    TypeDecl {
        name: String,
        ty: TsType,
        loc: Loc,
    },
    FnDecl {
        exported: bool,
        is_default: bool,
        name: String,
        params: Vec<FnParam>,
        return_type: Option<TsType>,
        body: Vec<Stmt>,
        raw_body: String,
        loc: Loc,
    },
    VarDecl {
        is_let: bool,
        target: Pattern,
        ty: Option<TsType>,
        init: Option<Expr>,
        loc: Loc,
    },
    AssignStmt {
        target: String,
        op: String,
        value: Expr,
        loc: Loc,
    },
    ExportDefault {
        expr: Expr,
        loc: Loc,
    },
    ExprStmt {
        expr: Expr,
        loc: Loc,
    },
    IfStmt {
        test: Expr,
        consequent: Vec<Stmt>,
        alternate: Option<Vec<Stmt>>,
        loc: Loc,
    },
    ForOfStmt {
        binding: Pattern,
        iterable: Expr,
        body: Vec<Stmt>,
        loc: Loc,
    },
    TryStmt {
        block: Vec<Stmt>,
        handler_param: Option<String>,
        handler: Vec<Stmt>,
        loc: Loc,
    },
    ReturnStmt {
        argument: Option<Expr>,
        loc: Loc,
    },
    BreakStmt {
        loc: Loc,
    },
}

#[derive(Debug, Clone)]
pub enum Expr {
    Literal {
        value: Value,
        loc: Loc,
    },
    Regex {
        raw: String,
        loc: Loc,
    },
    Undefined {
        loc: Loc,
    },
    Template {
        parts: Vec<TemplatePart>,
        loc: Loc,
    },
    Ident {
        name: String,
        loc: Loc,
    },
    Object {
        props: Vec<ObjProp>,
        loc: Loc,
    },
    Array {
        elements: Vec<Expr>,
        loc: Loc,
    },
    Spread {
        arg: Box<Expr>,
        loc: Loc,
    },
    Member {
        object: Box<Expr>,
        property: String,
        optional: bool,
        loc: Loc,
    },
    Index {
        object: Box<Expr>,
        index: Box<Expr>,
        optional: bool,
        loc: Loc,
    },
    Call {
        callee: Box<Expr>,
        type_args: Vec<TsType>,
        args: Vec<Expr>,
        loc: Loc,
    },
    NewExpr {
        callee: Box<Expr>,
        args: Vec<Expr>,
        loc: Loc,
    },
    ArrowFn {
        params: Vec<Pattern>,
        body: Vec<Stmt>,
        expr_body: Option<Box<Expr>>,
        raw_body: Option<String>,
        is_expr: bool,
        loc: Loc,
    },
    Unary {
        op: String,
        arg: Box<Expr>,
        loc: Loc,
    },
    Binary {
        op: String,
        left: Box<Expr>,
        right: Box<Expr>,
        loc: Loc,
    },
    Conditional {
        test: Box<Expr>,
        consequent: Box<Expr>,
        alternate: Box<Expr>,
        loc: Loc,
    },
}

impl Expr {
    pub fn loc(&self) -> Loc {
        match self {
            Expr::Literal { loc, .. }
            | Expr::Regex { loc, .. }
            | Expr::Undefined { loc }
            | Expr::Template { loc, .. }
            | Expr::Ident { loc, .. }
            | Expr::Object { loc, .. }
            | Expr::Array { loc, .. }
            | Expr::Spread { loc, .. }
            | Expr::Member { loc, .. }
            | Expr::Index { loc, .. }
            | Expr::Call { loc, .. }
            | Expr::NewExpr { loc, .. }
            | Expr::ArrowFn { loc, .. }
            | Expr::Unary { loc, .. }
            | Expr::Binary { loc, .. }
            | Expr::Conditional { loc, .. } => *loc,
        }
    }
}

fn syntax_err(msg: &str, loc: Loc) -> String {
    format!("蓝图脚本语法错误：{}（第 {} 行，第 {} 列）", msg, loc.line, loc.col)
}

fn is_ident_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_' || ch == '$' || (ch as u32) >= 128
}

fn is_ident_part(ch: char) -> bool {
    is_ident_start(ch) || ch.is_ascii_digit()
}

fn is_keyword(word: &str) -> bool {
    matches!(
        word,
        "const"
            | "let"
            | "var"
            | "if"
            | "else"
            | "for"
            | "return"
            | "break"
            | "try"
            | "catch"
            | "async"
            | "await"
            | "export"
            | "default"
            | "import"
            | "function"
            | "new"
            | "typeof"
            | "true"
            | "false"
            | "null"
            | "undefined"
    )
}

fn prev_allows_regex(prev: Option<&TokKind>) -> bool {
    match prev {
        None => true,
        Some(TokKind::Punct(c)) => matches!(
            c,
            '(' | '[' | '{' | ',' | ';' | ':' | '=' | '!' | '?' | '&' | '|' | '+' | '-' | '*' | '%' | '<' | '>'
        ),
        Some(TokKind::Op(_)) => true,
        Some(TokKind::Keyword(k)) => matches!(k.as_str(), "return" | "typeof" | "new" | "await"),
        _ => false,
    }
}

fn read_escape(chars: &[char], idx: &mut usize, loc: Loc) -> Result<char, String> {
    if *idx >= chars.len() {
        return Err(syntax_err("字符串转义未闭合", loc));
    }
    let ch = chars[*idx];
    *idx += 1;
    match ch {
        'n' => Ok('\n'),
        'r' => Ok('\r'),
        't' => Ok('\t'),
        '\\' => Ok('\\'),
        '\'' => Ok('\''),
        '"' => Ok('"'),
        '`' => Ok('`'),
        '$' => Ok('$'),
        '0' => Ok('\0'),
        'u' => {
            if *idx < chars.len() && chars[*idx] == '{' {
                *idx += 1;
                let mut hex_str = String::new();
                while *idx < chars.len() && chars[*idx] != '}' {
                    hex_str.push(chars[*idx]);
                    *idx += 1;
                }
                if *idx >= chars.len() {
                    return Err(syntax_err("Unicode 转义缺少闭合 }", loc));
                }
                *idx += 1;
                let cp = u32::from_str_radix(&hex_str, 16)
                    .map_err(|_| syntax_err(&format!("无效的 Unicode 转义：\\u{{{}}}", hex_str), loc))?;
                char::from_u32(cp)
                    .ok_or_else(|| syntax_err(&format!("无效的 Unicode 码点：{}", hex_str), loc))
            } else {
                if *idx + 4 > chars.len() {
                    return Err(syntax_err("无效的 \\uXXXX 转义", loc));
                }
                let hex_str: String = chars[*idx..*idx + 4].iter().collect();
                *idx += 4;
                let cp = u32::from_str_radix(&hex_str, 16)
                    .map_err(|_| syntax_err(&format!("无效的 Unicode 转义：\\u{}", hex_str), loc))?;
                char::from_u32(cp)
                    .ok_or_else(|| syntax_err(&format!("无效的 Unicode 码点：{}", hex_str), loc))
            }
        }
        'x' => {
            if *idx + 2 > chars.len() {
                return Err(syntax_err("无效的 \\xXX 转义", loc));
            }
            let hex_str: String = chars[*idx..*idx + 2].iter().collect();
            *idx += 2;
            let cp = u32::from_str_radix(&hex_str, 16)
                .map_err(|_| syntax_err(&format!("无效的十六进制转义：\\x{}", hex_str), loc))?;
            char::from_u32(cp)
                .ok_or_else(|| syntax_err(&format!("无效的字符码点：{}", hex_str), loc))
        }
        other => Ok(other),
    }
}

fn tokenize(source: &str) -> Result<Vec<Token>, String> {
    let mut chars: Vec<char> = Vec::with_capacity(source.len());
    let mut byte_offsets: Vec<usize> = Vec::with_capacity(source.len() + 1);
    for (b, c) in source.char_indices() {
        byte_offsets.push(b);
        chars.push(c);
    }
    byte_offsets.push(source.len());
    let len = chars.len();
    let mut i = 0usize;
    let mut line = 1usize;
    let mut col = 1usize;
    let mut tokens: Vec<Token> = Vec::new();

    let adv = |idx: &mut usize, ln: &mut usize, cl: &mut usize, count: usize| {
        for _ in 0..count {
            if *idx < len {
                if chars[*idx] == '\n' {
                    *ln += 1;
                    *cl = 1;
                } else {
                    *cl += 1;
                }
                *idx += 1;
            }
        }
    };

    while i < len {
        let ch = chars[i];
        if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' || ch == '\u{feff}' {
            adv(&mut i, &mut line, &mut col, 1);
            continue;
        }
        if ch == '/' && i + 1 < len && chars[i + 1] == '/' {
            while i < len && chars[i] != '\n' {
                adv(&mut i, &mut line, &mut col, 1);
            }
            continue;
        }
        if ch == '/' && i + 1 < len && chars[i + 1] == '*' {
            let start_loc = Loc { line, col };
            adv(&mut i, &mut line, &mut col, 2);
            let mut closed = false;
            while i + 1 < len {
                if chars[i] == '*' && chars[i + 1] == '/' {
                    adv(&mut i, &mut line, &mut col, 2);
                    closed = true;
                    break;
                }
                adv(&mut i, &mut line, &mut col, 1);
            }
            if !closed {
                return Err(syntax_err("块注释未闭合", start_loc));
            }
            continue;
        }

        let loc = Loc { line, col };
        let tok_start = byte_offsets[i];

        // Regex literal when '/' appears in expression-start position
        if ch == '/'
            && prev_allows_regex(tokens.last().map(|t| &t.kind))
            && (i + 1 >= len || (chars[i + 1] != '/' && chars[i + 1] != '*' && chars[i + 1] != '='))
        {
            let save_i = i;
            let save_line = line;
            let save_col = col;
            adv(&mut i, &mut line, &mut col, 1);
            let mut in_class = false;
            let mut closed = false;
            while i < len && chars[i] != '\n' {
                let c = chars[i];
                if c == '\\' {
                    let step = 2.min(len - i);
                    adv(&mut i, &mut line, &mut col, step);
                    continue;
                }
                if c == '[' {
                    in_class = true;
                } else if c == ']' {
                    in_class = false;
                } else if c == '/' && !in_class {
                    adv(&mut i, &mut line, &mut col, 1);
                    while i < len && chars[i].is_ascii_alphabetic() {
                        adv(&mut i, &mut line, &mut col, 1);
                    }
                    closed = true;
                    break;
                }
                adv(&mut i, &mut line, &mut col, 1);
            }
            if closed {
                let raw = source[tok_start..byte_offsets[i]].to_string();
                tokens.push(Token {
                    kind: TokKind::Regex(raw),
                    start: tok_start,
                    end: byte_offsets[i],
                    loc,
                });
                continue;
            }
            i = save_i;
            line = save_line;
            col = save_col;
        }

        // String literal
        if ch == '"' || ch == '\'' {
            let quote = ch;
            adv(&mut i, &mut line, &mut col, 1);
            let mut s = String::new();
            let mut closed = false;
            while i < len {
                let c = chars[i];
                if c == quote {
                    adv(&mut i, &mut line, &mut col, 1);
                    closed = true;
                    break;
                }
                if c == '\n' {
                    return Err(syntax_err("字符串字面量未闭合", loc));
                }
                if c == '\\' {
                    adv(&mut i, &mut line, &mut col, 1);
                    let prev = i;
                    let esc = read_escape(&chars, &mut i, loc)?;
                    col += i - prev;
                    s.push(esc);
                } else {
                    s.push(c);
                    adv(&mut i, &mut line, &mut col, 1);
                }
            }
            if !closed {
                return Err(syntax_err("字符串字面量未闭合", loc));
            }
            tokens.push(Token {
                kind: TokKind::Str(s),
                start: tok_start,
                end: byte_offsets[i],
                loc,
            });
            continue;
        }

        // Template literal (`...${expr}...`)
        if ch == '`' {
            adv(&mut i, &mut line, &mut col, 1);
            let mut parts: Vec<RawTemplatePart> = Vec::new();
            let mut buf = String::new();
            let mut closed = false;
            while i < len {
                let c = chars[i];
                if c == '`' {
                    adv(&mut i, &mut line, &mut col, 1);
                    closed = true;
                    break;
                }
                if c == '\\' {
                    adv(&mut i, &mut line, &mut col, 1);
                    let prev = i;
                    let esc = read_escape(&chars, &mut i, loc)?;
                    col += i - prev;
                    buf.push(esc);
                } else if c == '$' && i + 1 < len && chars[i + 1] == '{' {
                    if !buf.is_empty() {
                        parts.push(RawTemplatePart::Text(std::mem::take(&mut buf)));
                    }
                    adv(&mut i, &mut line, &mut col, 2);
                    let expr_loc = Loc { line, col };
                    let expr_byte_start = byte_offsets[i];
                    let mut depth = 1usize;
                    while i < len && depth > 0 {
                        let tc = chars[i];
                        if tc == '\'' || tc == '"' || tc == '`' {
                            let q = tc;
                            adv(&mut i, &mut line, &mut col, 1);
                            while i < len {
                                if chars[i] == '\\' {
                                    let step = 2.min(len - i);
                                    adv(&mut i, &mut line, &mut col, step);
                                    continue;
                                }
                                if chars[i] == q {
                                    adv(&mut i, &mut line, &mut col, 1);
                                    break;
                                }
                                adv(&mut i, &mut line, &mut col, 1);
                            }
                            continue;
                        }
                        if tc == '{' {
                            depth += 1;
                        } else if tc == '}' {
                            depth -= 1;
                            if depth == 0 {
                                break;
                            }
                        }
                        adv(&mut i, &mut line, &mut col, 1);
                    }
                    if depth != 0 {
                        return Err(syntax_err("模板字符串插值 ${...} 未闭合", expr_loc));
                    }
                    let expr_raw = source[expr_byte_start..byte_offsets[i]].to_string();
                    adv(&mut i, &mut line, &mut col, 1); // consume '}'
                    parts.push(RawTemplatePart::Expr(expr_raw, expr_loc));
                } else {
                    buf.push(c);
                    adv(&mut i, &mut line, &mut col, 1);
                }
            }
            if !closed {
                return Err(syntax_err("模板字符串未闭合", loc));
            }
            if !buf.is_empty() || parts.is_empty() {
                parts.push(RawTemplatePart::Text(buf));
            }
            tokens.push(Token {
                kind: TokKind::Template(parts),
                start: tok_start,
                end: byte_offsets[i],
                loc,
            });
            continue;
        }

        // Number
        if ch.is_ascii_digit() {
            let mut raw = String::new();
            if ch == '0' && i + 1 < len && (chars[i + 1] == 'x' || chars[i + 1] == 'X') {
                raw.push(chars[i]);
                raw.push(chars[i + 1]);
                adv(&mut i, &mut line, &mut col, 2);
                while i < len && (chars[i].is_ascii_hexdigit() || chars[i] == '_') {
                    if chars[i] != '_' {
                        raw.push(chars[i]);
                    }
                    adv(&mut i, &mut line, &mut col, 1);
                }
            } else {
                while i < len && (chars[i].is_ascii_digit() || chars[i] == '_') {
                    if chars[i] != '_' {
                        raw.push(chars[i]);
                    }
                    adv(&mut i, &mut line, &mut col, 1);
                }
                if i < len && chars[i] == '.' && (i + 1 >= len || chars[i + 1] != '.') {
                    raw.push('.');
                    adv(&mut i, &mut line, &mut col, 1);
                    while i < len && (chars[i].is_ascii_digit() || chars[i] == '_') {
                        if chars[i] != '_' {
                            raw.push(chars[i]);
                        }
                        adv(&mut i, &mut line, &mut col, 1);
                    }
                }
                if i < len && (chars[i] == 'e' || chars[i] == 'E') {
                    raw.push(chars[i]);
                    adv(&mut i, &mut line, &mut col, 1);
                    if i < len && (chars[i] == '+' || chars[i] == '-') {
                        raw.push(chars[i]);
                        adv(&mut i, &mut line, &mut col, 1);
                    }
                    while i < len && chars[i].is_ascii_digit() {
                        raw.push(chars[i]);
                        adv(&mut i, &mut line, &mut col, 1);
                    }
                }
            }
            let num = if let Some(hex_part) = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
                u64::from_str_radix(hex_part, 16)
                    .map(|v| v as f64)
                    .map_err(|_| syntax_err(&format!("无效数字：{}", raw), loc))?
            } else {
                raw.parse::<f64>()
                    .map_err(|_| syntax_err(&format!("无效数字：{}", raw), loc))?
            };
            tokens.push(Token {
                kind: TokKind::Number(num),
                start: tok_start,
                end: byte_offsets[i],
                loc,
            });
            continue;
        }

        // Identifier or keyword
        if is_ident_start(ch) {
            let mut word = String::new();
            while i < len && is_ident_part(chars[i]) {
                word.push(chars[i]);
                adv(&mut i, &mut line, &mut col, 1);
            }
            let kind = if is_keyword(&word) {
                TokKind::Keyword(word)
            } else {
                TokKind::Ident(word)
            };
            tokens.push(Token {
                kind,
                start: tok_start,
                end: byte_offsets[i],
                loc,
            });
            continue;
        }

        // Multi-char operators
        let rest: String = chars[i..(i + 3).min(len)].iter().collect();
        let multi = [
            "===", "!==", "...", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "**", "+=",
            "-=", "*=", "/=",
        ]
        .into_iter()
        .find(|op| rest.starts_with(op));
        if let Some(op) = multi {
            adv(&mut i, &mut line, &mut col, op.len());
            tokens.push(Token {
                kind: TokKind::Op(op.to_string()),
                start: tok_start,
                end: byte_offsets[i],
                loc,
            });
            continue;
        }

        if "(){}[],.:;+-*/%<>!=?&|^~".contains(ch) {
            adv(&mut i, &mut line, &mut col, 1);
            tokens.push(Token {
                kind: TokKind::Punct(ch),
                start: tok_start,
                end: byte_offsets[i],
                loc,
            });
            continue;
        }

        // Preserve any other char as Other so raw JS inside bp.transform(...) slices verbatim
        adv(&mut i, &mut line, &mut col, 1);
        tokens.push(Token {
            kind: TokKind::Other(ch),
            start: tok_start,
            end: byte_offsets[i],
            loc,
        });
    }

    tokens.push(Token {
        kind: TokKind::Eof,
        start: source.len(),
        end: source.len(),
        loc: Loc { line, col },
    });
    Ok(tokens)
}

struct Parser<'a> {
    source: &'a str,
    tokens: Vec<Token>,
    pos: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> &Token {
        self.tokens.get(self.pos).unwrap_or_else(|| self.tokens.last().unwrap())
    }

    fn peek_at(&self, offset: usize) -> &Token {
        self.tokens
            .get(self.pos + offset)
            .unwrap_or_else(|| self.tokens.last().unwrap())
    }

    fn next_tok(&mut self) -> Token {
        let tok = self.peek().clone();
        if self.pos + 1 < self.tokens.len() {
            self.pos += 1;
        }
        tok
    }

    fn is_punct(&self, ch: char) -> bool {
        matches!(self.peek().kind, TokKind::Punct(c) if c == ch)
    }

    fn is_kw(&self, kw: &str) -> bool {
        matches!(&self.peek().kind, TokKind::Keyword(k) if k == kw)
    }

    fn is_ident_word(&self, word: &str) -> bool {
        matches!(&self.peek().kind, TokKind::Ident(s) if s == word)
    }

    fn is_op(&self, op: &str) -> bool {
        matches!(&self.peek().kind, TokKind::Op(o) if o == op)
    }

    fn eat_punct(&mut self, ch: char) -> bool {
        if self.is_punct(ch) {
            self.next_tok();
            true
        } else {
            false
        }
    }

    fn eat_ident_word(&mut self, word: &str) -> bool {
        if self.is_ident_word(word) {
            self.next_tok();
            true
        } else {
            false
        }
    }

    fn expect_punct(&mut self, ch: char) -> Result<(), String> {
        if self.is_punct(ch) {
            self.next_tok();
            Ok(())
        } else {
            Err(syntax_err(&format!("期望符号 '{}'", ch), self.peek().loc))
        }
    }

    fn expect_ident_or_key(&mut self) -> Result<(String, Loc), String> {
        let tok = self.next_tok();
        match tok.kind {
            TokKind::Ident(s) | TokKind::Keyword(s) | TokKind::Str(s) => Ok((s, tok.loc)),
            _ => Err(syntax_err("期望标识符或属性名", tok.loc)),
        }
    }

    fn expect_str(&mut self) -> Result<(String, Loc), String> {
        let tok = self.next_tok();
        match tok.kind {
            TokKind::Str(s) => Ok((s, tok.loc)),
            _ => Err(syntax_err("期望字符串字面量", tok.loc)),
        }
    }

    fn parse_program(&mut self) -> Result<Program, String> {
        let mut body = Vec::new();
        while !matches!(self.peek().kind, TokKind::Eof) {
            if self.eat_punct(';') {
                continue;
            }
            body.push(self.parse_stmt()?);
        }
        Ok(Program { body })
    }

    fn parse_block(&mut self) -> Result<Vec<Stmt>, String> {
        self.expect_punct('{')?;
        let mut stmts = Vec::new();
        while !self.is_punct('}') && !matches!(self.peek().kind, TokKind::Eof) {
            if self.eat_punct(';') {
                continue;
            }
            stmts.push(self.parse_stmt()?);
        }
        self.expect_punct('}')?;
        Ok(stmts)
    }

    // --- TypeScript Type Parser ---

    fn parse_ts_type(&mut self) -> Result<TsType, String> {
        let _ = self.eat_punct('|');
        let first = self.parse_ts_postfix_type()?;
        if !self.is_punct('|') {
            return Ok(first);
        }
        let mut parts = vec![first];
        while self.eat_punct('|') {
            parts.push(self.parse_ts_postfix_type()?);
        }
        Ok(TsType::Union(parts))
    }

    fn parse_ts_postfix_type(&mut self) -> Result<TsType, String> {
        let mut ty = self.parse_ts_primary_type()?;
        while self.is_punct('[') && matches!(self.peek_at(1).kind, TokKind::Punct(']')) {
            self.next_tok();
            self.next_tok();
            ty = TsType::Array(Box::new(ty));
        }
        Ok(ty)
    }

    fn parse_ts_primary_type(&mut self) -> Result<TsType, String> {
        let tok = self.peek().clone();
        match &tok.kind {
            TokKind::Str(s) => {
                let s = s.clone();
                self.next_tok();
                Ok(TsType::Literal(Value::String(s)))
            }
            TokKind::Number(n) => {
                let n = *n;
                self.next_tok();
                Ok(TsType::Literal(serde_json::json!(n)))
            }
            TokKind::Keyword(k) if k == "true" => {
                self.next_tok();
                Ok(TsType::Literal(Value::Bool(true)))
            }
            TokKind::Keyword(k) if k == "false" => {
                self.next_tok();
                Ok(TsType::Literal(Value::Bool(false)))
            }
            TokKind::Keyword(k) if k == "null" => {
                self.next_tok();
                Ok(TsType::Literal(Value::Null))
            }
            TokKind::Keyword(k) if k == "undefined" => {
                self.next_tok();
                Ok(TsType::Named("undefined".into()))
            }
            TokKind::Punct('(') => {
                self.next_tok();
                let inner = self.parse_ts_type()?;
                self.expect_punct(')')?;
                Ok(inner)
            }
            TokKind::Punct('{') => {
                self.next_tok();
                let mut props = Vec::new();
                while !self.is_punct('}') && !matches!(self.peek().kind, TokKind::Eof) {
                    let (name, _) = self.expect_ident_or_key()?;
                    let optional = self.eat_punct('?');
                    self.expect_punct(':')?;
                    let prop_ty = self.parse_ts_type()?;
                    props.push(TsProp {
                        name,
                        optional,
                        ty: prop_ty,
                    });
                    if !self.eat_punct(',') && !self.eat_punct(';') {
                        if !self.is_punct('}') {
                            // Allow newline-separated interface fields without punctuation
                            continue;
                        }
                    }
                }
                self.expect_punct('}')?;
                Ok(TsType::Object(props))
            }
            TokKind::Ident(name) => {
                let name = name.clone();
                self.next_tok();
                if self.is_punct('<') {
                    self.next_tok();
                    let mut args = Vec::new();
                    while !self.is_punct('>') && !matches!(self.peek().kind, TokKind::Eof) {
                        args.push(self.parse_ts_type()?);
                        if !self.eat_punct(',') {
                            break;
                        }
                    }
                    self.expect_punct('>')?;
                    if name == "Array" && args.len() == 1 {
                        return Ok(TsType::Array(Box::new(args.remove(0))));
                    }
                    if name == "Record" {
                        return Ok(TsType::Named("JSON".into()));
                    }
                    if name == "Promise" && args.len() == 1 {
                        return Ok(args.remove(0));
                    }
                }
                Ok(TsType::Named(name))
            }
            _ => Err(syntax_err("无法解析 TypeScript 类型声明", tok.loc)),
        }
    }

    fn try_parse_generic_call_args(&mut self) -> Option<Vec<TsType>> {
        if !self.is_punct('<') {
            return None;
        }
        let save = self.pos;
        self.next_tok(); // '<'
        let mut args = Vec::new();
        while !self.is_punct('>') && !matches!(self.peek().kind, TokKind::Eof) {
            match self.parse_ts_type() {
                Ok(t) => args.push(t),
                Err(_) => {
                    self.pos = save;
                    return None;
                }
            }
            if !self.eat_punct(',') {
                break;
            }
        }
        if self.eat_punct('>') && self.is_punct('(') && !args.is_empty() {
            Some(args)
        } else {
            self.pos = save;
            None
        }
    }

    fn parse_pattern(&mut self) -> Result<Pattern, String> {
        if self.is_punct('{') {
            self.next_tok();
            let mut props = Vec::new();
            while !self.is_punct('}') && !matches!(self.peek().kind, TokKind::Eof) {
                let (key, _) = self.expect_ident_or_key()?;
                let alias = if self.eat_punct(':') {
                    let (a, _) = self.expect_ident_or_key()?;
                    a
                } else {
                    key.clone()
                };
                props.push((key, alias));
                if !self.eat_punct(',') {
                    break;
                }
            }
            self.expect_punct('}')?;
            return Ok(Pattern::Object(props));
        }
        if self.is_punct('[') {
            self.next_tok();
            let mut items = Vec::new();
            while !self.is_punct(']') && !matches!(self.peek().kind, TokKind::Eof) {
                let (name, _) = self.expect_ident_or_key()?;
                items.push(name);
                if !self.eat_punct(',') {
                    break;
                }
            }
            self.expect_punct(']')?;
            return Ok(Pattern::Array(items));
        }
        let (name, _) = self.expect_ident_or_key()?;
        Ok(Pattern::Ident(name))
    }

    fn parse_import_stmt(&mut self, loc: Loc) -> Result<Stmt, String> {
        self.next_tok(); // 'import'
        let mut default = None;
        let mut namespace = None;
        let mut named = Vec::new();

        // Optional `import type ...`
        let _ = self.eat_ident_word("type");

        if self.is_punct('*') {
            self.next_tok();
            if !self.eat_ident_word("as") {
                return Err(syntax_err("import * 后期望 as", self.peek().loc));
            }
            let (ns, _) = self.expect_ident_or_key()?;
            namespace = Some(ns);
        } else if self.is_punct('{') {
            named = self.parse_named_imports()?;
        } else if matches!(self.peek().kind, TokKind::Ident(_)) {
            let (def_name, _) = self.expect_ident_or_key()?;
            default = Some(def_name);
            if self.eat_punct(',') {
                if self.is_punct('*') {
                    self.next_tok();
                    if !self.eat_ident_word("as") {
                        return Err(syntax_err("import * 后期望 as", self.peek().loc));
                    }
                    let (ns, _) = self.expect_ident_or_key()?;
                    namespace = Some(ns);
                } else if self.is_punct('{') {
                    named = self.parse_named_imports()?;
                }
            }
        }
        if !self.eat_ident_word("from") {
            return Err(syntax_err("import 语句缺少 from \"...\"", self.peek().loc));
        }
        let (source, _) = self.expect_str()?;
        let _ = self.eat_punct(';');
        Ok(Stmt::ImportDecl {
            default,
            namespace,
            named,
            source,
            loc,
        })
    }

    fn parse_named_imports(&mut self) -> Result<Vec<(String, String)>, String> {
        self.expect_punct('{')?;
        let mut items = Vec::new();
        while !self.is_punct('}') && !matches!(self.peek().kind, TokKind::Eof) {
            let _ = self.eat_ident_word("type");
            let (orig, _) = self.expect_ident_or_key()?;
            let local = if self.eat_ident_word("as") {
                let (a, _) = self.expect_ident_or_key()?;
                a
            } else {
                orig.clone()
            };
            items.push((orig, local));
            if !self.eat_punct(',') {
                break;
            }
        }
        self.expect_punct('}')?;
        Ok(items)
    }

    fn parse_fn_decl(
        &mut self,
        exported: bool,
        is_default: bool,
        loc: Loc,
    ) -> Result<Stmt, String> {
        if self.is_kw("async") {
            self.next_tok();
        }
        if !self.is_kw("function") {
            return Err(syntax_err("期望 function 关键字", self.peek().loc));
        }
        self.next_tok();
        let name = if matches!(self.peek().kind, TokKind::Ident(_)) {
            let (n, _) = self.expect_ident_or_key()?;
            n
        } else {
            "main".to_string()
        };
        self.expect_punct('(')?;
        let mut params = Vec::new();
        while !self.is_punct(')') && !matches!(self.peek().kind, TokKind::Eof) {
            let (pname, _) = self.expect_ident_or_key()?;
            let _ = self.eat_punct('?');
            let ty = if self.eat_punct(':') {
                Some(self.parse_ts_type()?)
            } else {
                None
            };
            let default = if self.eat_punct('=') {
                Some(self.parse_expr()?)
            } else {
                None
            };
            params.push(FnParam {
                name: pname,
                ty,
                default,
            });
            if !self.eat_punct(',') {
                break;
            }
        }
        self.expect_punct(')')?;
        let return_type = if self.eat_punct(':') {
            Some(self.parse_ts_type()?)
        } else {
            None
        };
        let open_end = self.peek().end;
        let body = self.parse_block()?;
        let close_start = self
            .tokens
            .get(self.pos.saturating_sub(1))
            .map(|t| t.start)
            .unwrap_or(open_end);
        let raw_body = if close_start >= open_end {
            self.source[open_end..close_start].to_string()
        } else {
            String::new()
        };
        Ok(Stmt::FnDecl {
            exported,
            is_default,
            name,
            params,
            return_type,
            body,
            raw_body,
            loc,
        })
    }

    fn parse_stmt(&mut self) -> Result<Stmt, String> {
        let loc = self.peek().loc;

        if self.is_kw("import") {
            return self.parse_import_stmt(loc);
        }

        // TypeScript type alias: `type Foo = ...`
        if self.is_ident_word("type")
            && matches!(self.peek_at(1).kind, TokKind::Ident(_))
            && matches!(self.peek_at(2).kind, TokKind::Punct('='))
        {
            self.next_tok();
            let (name, _) = self.expect_ident_or_key()?;
            self.expect_punct('=')?;
            let ty = self.parse_ts_type()?;
            let _ = self.eat_punct(';');
            return Ok(Stmt::TypeDecl { name, ty, loc });
        }

        // TypeScript interface: `interface Foo { ... }`
        if self.is_ident_word("interface")
            && matches!(self.peek_at(1).kind, TokKind::Ident(_))
            && matches!(self.peek_at(2).kind, TokKind::Punct('{'))
        {
            self.next_tok();
            let (name, _) = self.expect_ident_or_key()?;
            let ty = self.parse_ts_primary_type()?;
            let _ = self.eat_punct(';');
            return Ok(Stmt::TypeDecl { name, ty, loc });
        }

        if self.is_kw("export") {
            self.next_tok();
            if self.is_kw("default") {
                self.next_tok();
                if self.is_kw("function")
                    || (self.is_kw("async") && matches!(self.peek_at(1).kind, TokKind::Keyword(ref k) if k == "function"))
                {
                    return self.parse_fn_decl(true, true, loc);
                }
                let expr = self.parse_expr()?;
                let _ = self.eat_punct(';');
                return Ok(Stmt::ExportDefault { expr, loc });
            }
            if self.is_kw("function")
                || (self.is_kw("async") && matches!(self.peek_at(1).kind, TokKind::Keyword(ref k) if k == "function"))
            {
                return self.parse_fn_decl(true, false, loc);
            }
            if self.is_ident_word("type") || self.is_ident_word("interface") {
                return self.parse_stmt();
            }
            return Err(syntax_err("仅支持 export default 或 export function / type / interface", self.peek().loc));
        }

        if self.is_kw("function")
            || (self.is_kw("async") && matches!(self.peek_at(1).kind, TokKind::Keyword(ref k) if k == "function"))
        {
            return self.parse_fn_decl(false, false, loc);
        }

        if self.is_kw("const") || self.is_kw("let") || self.is_kw("var") {
            let is_let = !self.is_kw("const");
            self.next_tok();
            let target = self.parse_pattern()?;
            let ty = if self.eat_punct(':') {
                Some(self.parse_ts_type()?)
            } else {
                None
            };
            let init = if self.eat_punct('=') {
                Some(self.parse_expr()?)
            } else {
                None
            };
            let _ = self.eat_punct(';');
            return Ok(Stmt::VarDecl {
                is_let,
                target,
                ty,
                init,
                loc,
            });
        }

        if self.is_kw("for") {
            self.next_tok();
            self.expect_punct('(')?;
            if self.is_kw("const") || self.is_kw("let") || self.is_kw("var") {
                self.next_tok();
            }
            let binding = self.parse_pattern()?;
            if self.eat_punct(':') {
                let _ = self.parse_ts_type()?;
            }
            if !self.eat_ident_word("of") {
                return Err(syntax_err("蓝图循环仅支持 for (const item of list) 语法", self.peek().loc));
            }
            let iterable = self.parse_expr()?;
            self.expect_punct(')')?;
            let body = if self.is_punct('{') {
                self.parse_block()?
            } else {
                vec![self.parse_stmt()?]
            };
            return Ok(Stmt::ForOfStmt {
                binding,
                iterable,
                body,
                loc,
            });
        }

        if self.is_kw("if") {
            self.next_tok();
            self.expect_punct('(')?;
            let test = self.parse_expr()?;
            self.expect_punct(')')?;
            let consequent = if self.is_punct('{') {
                self.parse_block()?
            } else {
                vec![self.parse_stmt()?]
            };
            let alternate = if self.is_kw("else") {
                self.next_tok();
                if self.is_punct('{') {
                    Some(self.parse_block()?)
                } else {
                    Some(vec![self.parse_stmt()?])
                }
            } else {
                None
            };
            return Ok(Stmt::IfStmt {
                test,
                consequent,
                alternate,
                loc,
            });
        }

        if self.is_kw("try") {
            self.next_tok();
            let block = self.parse_block()?;
            if !self.is_kw("catch") {
                return Err(syntax_err("try 语句缺少 catch 分支", self.peek().loc));
            }
            self.next_tok();
            let handler_param = if self.eat_punct('(') {
                let (name, _) = self.expect_ident_or_key()?;
                if self.eat_punct(':') {
                    let _ = self.parse_ts_type()?;
                }
                self.expect_punct(')')?;
                Some(name)
            } else {
                None
            };
            let handler = self.parse_block()?;
            return Ok(Stmt::TryStmt {
                block,
                handler_param,
                handler,
                loc,
            });
        }

        if self.is_kw("return") {
            self.next_tok();
            let argument = if self.is_punct(';') || self.is_punct('}') || matches!(self.peek().kind, TokKind::Eof) {
                None
            } else {
                Some(self.parse_expr()?)
            };
            let _ = self.eat_punct(';');
            return Ok(Stmt::ReturnStmt { argument, loc });
        }

        if self.is_kw("break") {
            self.next_tok();
            let _ = self.eat_punct(';');
            return Ok(Stmt::BreakStmt { loc });
        }

        // Assignment statement: `x = expr`, `x += expr`, etc.
        if let TokKind::Ident(ref target_name) = self.peek().kind {
            let assign_op = match &self.peek_at(1).kind {
                TokKind::Punct('=') => Some("=".to_string()),
                TokKind::Op(o) if matches!(o.as_str(), "+=" | "-=" | "*=" | "/=") => Some(o.clone()),
                _ => None,
            };
            if let Some(op) = assign_op {
                let target = target_name.clone();
                self.next_tok();
                self.next_tok();
                let value = self.parse_expr()?;
                let _ = self.eat_punct(';');
                return Ok(Stmt::AssignStmt {
                    target,
                    op,
                    value,
                    loc,
                });
            }
        }

        let expr = self.parse_expr()?;
        let _ = self.eat_punct(';');
        Ok(Stmt::ExprStmt { expr, loc })
    }

    fn parse_expr(&mut self) -> Result<Expr, String> {
        self.parse_expr_opts(false)
    }

    fn parse_expr_opts(&mut self, raw_fn_body: bool) -> Result<Expr, String> {
        if self.is_kw("await") {
            self.next_tok();
        }
        if let Some(arrow) = self.try_parse_arrow(raw_fn_body)? {
            return Ok(arrow);
        }
        self.parse_conditional()
    }

    fn capture_raw_block(&mut self) -> Result<String, String> {
        let open = self.next_tok();
        if !matches!(open.kind, TokKind::Punct('{')) {
            return Err(syntax_err("期望 '{'", open.loc));
        }
        let body_start = open.end;
        let mut depth = 1usize;
        while !matches!(self.peek().kind, TokKind::Eof) && depth > 0 {
            let t = self.next_tok();
            match t.kind {
                TokKind::Punct('{') => depth += 1,
                TokKind::Punct('}') => {
                    depth -= 1;
                    if depth == 0 {
                        return Ok(self.source[body_start..t.start].to_string());
                    }
                }
                _ => {}
            }
        }
        Err(syntax_err("代码块缺少闭合 }", open.loc))
    }

    fn capture_raw_expr(&mut self) -> Result<String, String> {
        let start_pos = self.pos;
        let start_loc = self.peek().loc;
        let expr_start = self.peek().start;
        let mut paren = 0usize;
        let mut bracket = 0usize;
        let mut brace = 0usize;
        while !matches!(self.peek().kind, TokKind::Eof) {
            if paren == 0
                && bracket == 0
                && brace == 0
                && matches!(self.peek().kind, TokKind::Punct(',') | TokKind::Punct(')'))
            {
                break;
            }
            let t = self.next_tok();
            match t.kind {
                TokKind::Punct('(') => paren += 1,
                TokKind::Punct(')') => paren = paren.saturating_sub(1),
                TokKind::Punct('[') => bracket += 1,
                TokKind::Punct(']') => bracket = bracket.saturating_sub(1),
                TokKind::Punct('{') => brace += 1,
                TokKind::Punct('}') => brace = brace.saturating_sub(1),
                _ => {}
            }
        }
        if self.pos == start_pos {
            return Err(syntax_err("箭头函数缺少表达式主体", start_loc));
        }
        let end_pos = self.tokens[self.pos - 1].end;
        if end_pos < expr_start {
            return Err(syntax_err("箭头函数缺少表达式主体", start_loc));
        }
        Ok(self.source[expr_start..end_pos].trim().to_string())
    }

    fn try_parse_arrow(&mut self, raw_fn_body: bool) -> Result<Option<Expr>, String> {
        let save = self.pos;
        let loc = self.peek().loc;
        let _ = if self.is_kw("async") {
            self.next_tok();
            true
        } else {
            false
        };

        // function(...) { ... }
        if self.is_kw("function") {
            self.next_tok();
            if matches!(self.peek().kind, TokKind::Ident(_)) {
                self.next_tok();
            }
            self.expect_punct('(')?;
            let mut params = Vec::new();
            while !self.is_punct(')') && !matches!(self.peek().kind, TokKind::Eof) {
                params.push(self.parse_pattern()?);
                if self.eat_punct(':') {
                    let _ = self.parse_ts_type()?;
                }
                if !self.eat_punct(',') {
                    break;
                }
            }
            self.expect_punct(')')?;
            if self.eat_punct(':') {
                let _ = self.parse_ts_type()?;
            }
            return Ok(Some(self.finish_arrow(params, loc, raw_fn_body)?));
        }

        // Single identifier: x => ...
        if matches!(self.peek().kind, TokKind::Ident(_))
            && matches!(self.peek_at(1).kind, TokKind::Op(ref o) if o == "=>")
        {
            let TokKind::Ident(name) = self.next_tok().kind else { unreachable!() };
            self.next_tok(); // =>
            return Ok(Some(self.finish_arrow(vec![Pattern::Ident(name)], loc, raw_fn_body)?));
        }

        // Parenthesized param list: (a: Type, b: Type) => ...
        if self.is_punct('(') {
            self.next_tok();
            let mut params = Vec::new();
            let mut valid = true;
            while !self.is_punct(')') && !matches!(self.peek().kind, TokKind::Eof) {
                match self.parse_pattern() {
                    Ok(p) => {
                        let _ = self.eat_punct('?');
                        if self.eat_punct(':') && self.parse_ts_type().is_err() {
                            valid = false;
                            break;
                        }
                        params.push(p);
                    }
                    Err(_) => {
                        valid = false;
                        break;
                    }
                }
                if !self.eat_punct(',') {
                    break;
                }
            }
            if valid && self.eat_punct(')') {
                if self.eat_punct(':') && self.parse_ts_type().is_err() {
                    valid = false;
                }
                if valid && self.is_op("=>") {
                    self.next_tok();
                    return Ok(Some(self.finish_arrow(params, loc, raw_fn_body)?));
                }
            }
        }

        self.pos = save;
        Ok(None)
    }

    fn finish_arrow(
        &mut self,
        params: Vec<Pattern>,
        loc: Loc,
        raw_fn_body: bool,
    ) -> Result<Expr, String> {
        if raw_fn_body {
            if self.is_punct('{') {
                let raw = self.capture_raw_block()?;
                return Ok(Expr::ArrowFn {
                    params,
                    body: Vec::new(),
                    expr_body: None,
                    raw_body: Some(raw),
                    is_expr: false,
                    loc,
                });
            }
            let raw = self.capture_raw_expr()?;
            return Ok(Expr::ArrowFn {
                params,
                body: Vec::new(),
                expr_body: None,
                raw_body: Some(raw),
                is_expr: true,
                loc,
            });
        }
        if self.is_punct('{') {
            let start_pos = self.pos;
            let open_end = self.peek().end;
            let body = self.parse_block()?;
            let close_start = self
                .tokens
                .get(self.pos.saturating_sub(1))
                .map(|t| t.start)
                .unwrap_or(open_end);
            let raw = if close_start >= open_end && self.pos > start_pos {
                Some(self.source[open_end..close_start].to_string())
            } else {
                None
            };
            Ok(Expr::ArrowFn {
                params,
                body,
                expr_body: None,
                raw_body: raw,
                is_expr: false,
                loc,
            })
        } else {
            let expr_start = self.peek().start;
            let expr = self.parse_expr()?;
            let expr_end = self
                .tokens
                .get(self.pos.saturating_sub(1))
                .map(|t| t.end)
                .unwrap_or(expr_start);
            let raw = if expr_end >= expr_start {
                Some(self.source[expr_start..expr_end].trim().to_string())
            } else {
                None
            };
            Ok(Expr::ArrowFn {
                params,
                body: Vec::new(),
                expr_body: Some(Box::new(expr)),
                raw_body: raw,
                is_expr: true,
                loc,
            })
        }
    }

    fn parse_conditional(&mut self) -> Result<Expr, String> {
        let test = self.parse_nullish()?;
        if self.eat_punct('?') {
            let loc = test.loc();
            let consequent = self.parse_expr()?;
            self.expect_punct(':')?;
            let alternate = self.parse_expr()?;
            return Ok(Expr::Conditional {
                test: Box::new(test),
                consequent: Box::new(consequent),
                alternate: Box::new(alternate),
                loc,
            });
        }
        Ok(test)
    }

    fn parse_nullish(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_or()?;
        while self.is_op("??") {
            let loc = self.next_tok().loc;
            let right = self.parse_or()?;
            left = Expr::Binary {
                op: "??".to_string(),
                left: Box::new(left),
                right: Box::new(right),
                loc,
            };
        }
        Ok(left)
    }

    fn parse_or(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_and()?;
        while self.is_op("||") {
            let loc = self.next_tok().loc;
            let right = self.parse_and()?;
            left = Expr::Binary {
                op: "||".to_string(),
                left: Box::new(left),
                right: Box::new(right),
                loc,
            };
        }
        Ok(left)
    }

    fn parse_and(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_equality()?;
        while self.is_op("&&") {
            let loc = self.next_tok().loc;
            let right = self.parse_equality()?;
            left = Expr::Binary {
                op: "&&".to_string(),
                left: Box::new(left),
                right: Box::new(right),
                loc,
            };
        }
        Ok(left)
    }

    fn parse_equality(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_comparison()?;
        while self.is_op("===") || self.is_op("!==") || self.is_op("==") || self.is_op("!=") {
            let tok = self.next_tok();
            let TokKind::Op(op) = tok.kind else { unreachable!() };
            let right = self.parse_comparison()?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
                loc: tok.loc,
            };
        }
        Ok(left)
    }

    fn parse_comparison(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_additive()?;
        while self.is_op("<=") || self.is_op(">=") || self.is_punct('<') || self.is_punct('>') {
            let tok = self.next_tok();
            let op = match tok.kind {
                TokKind::Op(o) => o,
                TokKind::Punct(c) => c.to_string(),
                _ => unreachable!(),
            };
            let right = self.parse_additive()?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
                loc: tok.loc,
            };
        }
        Ok(left)
    }

    fn parse_additive(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_multiplicative()?;
        while self.is_punct('+') || self.is_punct('-') {
            let tok = self.next_tok();
            let TokKind::Punct(c) = tok.kind else { unreachable!() };
            let right = self.parse_multiplicative()?;
            left = Expr::Binary {
                op: c.to_string(),
                left: Box::new(left),
                right: Box::new(right),
                loc: tok.loc,
            };
        }
        Ok(left)
    }

    fn parse_multiplicative(&mut self) -> Result<Expr, String> {
        let mut left = self.parse_unary()?;
        while self.is_punct('*') || self.is_punct('/') || self.is_punct('%') || self.is_op("**") {
            let tok = self.next_tok();
            let op = match tok.kind {
                TokKind::Punct(c) => c.to_string(),
                TokKind::Op(o) => o,
                _ => unreachable!(),
            };
            let right = self.parse_unary()?;
            left = Expr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
                loc: tok.loc,
            };
        }
        Ok(left)
    }

    fn parse_unary(&mut self) -> Result<Expr, String> {
        if self.is_punct('!') || self.is_punct('-') || self.is_punct('+') {
            let tok = self.next_tok();
            let TokKind::Punct(c) = tok.kind else { unreachable!() };
            let arg = self.parse_unary()?;
            return Ok(Expr::Unary {
                op: c.to_string(),
                arg: Box::new(arg),
                loc: tok.loc,
            });
        }
        if self.is_kw("typeof") {
            let loc = self.next_tok().loc;
            let arg = self.parse_unary()?;
            return Ok(Expr::Unary {
                op: "typeof".to_string(),
                arg: Box::new(arg),
                loc,
            });
        }
        if self.is_kw("new") {
            let loc = self.next_tok().loc;
            let mut callee = self.parse_primary()?;
            while self.eat_punct('.') {
                let (prop, ploc) = self.expect_ident_or_key()?;
                callee = Expr::Member {
                    object: Box::new(callee),
                    property: prop,
                    optional: false,
                    loc: ploc,
                };
            }
            let mut args = Vec::new();
            if self.eat_punct('(') {
                while !self.is_punct(')') && !matches!(self.peek().kind, TokKind::Eof) {
                    args.push(self.parse_expr()?);
                    if !self.eat_punct(',') {
                        break;
                    }
                }
                self.expect_punct(')')?;
            }
            return Ok(Expr::NewExpr {
                callee: Box::new(callee),
                args,
                loc,
            });
        }
        self.parse_postfix()
    }

    fn parse_postfix(&mut self) -> Result<Expr, String> {
        let mut expr = self.parse_primary()?;
        loop {
            if self.eat_punct('.') {
                let (prop, loc) = self.expect_ident_or_key()?;
                expr = Expr::Member {
                    object: Box::new(expr),
                    property: prop,
                    optional: false,
                    loc,
                };
            } else if self.is_op("?.") {
                let loc = self.next_tok().loc;
                if self.eat_punct('[') {
                    let idx = self.parse_expr()?;
                    self.expect_punct(']')?;
                    expr = Expr::Index {
                        object: Box::new(expr),
                        index: Box::new(idx),
                        optional: true,
                        loc,
                    };
                } else {
                    let (prop, ploc) = self.expect_ident_or_key()?;
                    expr = Expr::Member {
                        object: Box::new(expr),
                        property: prop,
                        optional: true,
                        loc: ploc,
                    };
                }
            } else if self.eat_punct('[') {
                let loc = expr.loc();
                let idx = self.parse_expr()?;
                self.expect_punct(']')?;
                expr = Expr::Index {
                    object: Box::new(expr),
                    index: Box::new(idx),
                    optional: false,
                    loc,
                };
            } else if let Some(type_args) = self.try_parse_generic_call_args() {
                let loc = self.next_tok().loc; // '('
                let mut args = Vec::new();
                while !self.is_punct(')') && !matches!(self.peek().kind, TokKind::Eof) {
                    args.push(self.parse_expr()?);
                    if !self.eat_punct(',') {
                        break;
                    }
                }
                self.expect_punct(')')?;
                expr = Expr::Call {
                    callee: Box::new(expr),
                    type_args,
                    args,
                    loc,
                };
            } else if self.is_punct('(') {
                let loc = self.next_tok().loc;
                let is_transform_call = matches!(
                    &expr,
                    Expr::Member { property, .. } if property == "transform"
                );
                let mut args = Vec::new();
                while !self.is_punct(')') && !matches!(self.peek().kind, TokKind::Eof) {
                    if self.is_op("...") {
                        let sloc = self.next_tok().loc;
                        let inner = self.parse_expr()?;
                        args.push(Expr::Spread {
                            arg: Box::new(inner),
                            loc: sloc,
                        });
                    } else {
                        args.push(self.parse_expr_opts(is_transform_call)?);
                    }
                    if !self.eat_punct(',') {
                        break;
                    }
                }
                self.expect_punct(')')?;
                expr = Expr::Call {
                    callee: Box::new(expr),
                    type_args: Vec::new(),
                    args,
                    loc,
                };
            } else if self.is_ident_word("as") {
                // TypeScript type assertion: `expr as SomeType` -> strip cleanly
                let save = self.pos;
                self.next_tok();
                if self.parse_ts_type().is_err() {
                    self.pos = save;
                    break;
                }
            } else {
                break;
            }
        }
        Ok(expr)
    }

    fn parse_primary(&mut self) -> Result<Expr, String> {
        let tok = self.next_tok();
        let loc = tok.loc;
        match tok.kind {
            TokKind::Number(n) => Ok(Expr::Literal {
                value: serde_json::json!(n),
                loc,
            }),
            TokKind::Str(s) => Ok(Expr::Literal {
                value: Value::String(s),
                loc,
            }),
            TokKind::Regex(raw) => Ok(Expr::Regex { raw, loc }),
            TokKind::Template(raw_parts) => {
                let has_expr = raw_parts
                    .iter()
                    .any(|p| matches!(p, RawTemplatePart::Expr(_, _)));
                if !has_expr {
                    let s: String = raw_parts
                        .into_iter()
                        .filter_map(|p| match p {
                            RawTemplatePart::Text(t) => Some(t),
                            _ => None,
                        })
                        .collect();
                    return Ok(Expr::Literal {
                        value: Value::String(s),
                        loc,
                    });
                }
                let mut parts = Vec::new();
                for rp in raw_parts {
                    match rp {
                        RawTemplatePart::Text(t) => parts.push(TemplatePart::Text(t)),
                        RawTemplatePart::Expr(expr_src, _eloc) => {
                            let sub_tokens = tokenize(&expr_src)?;
                            let mut sub_parser = Parser {
                                source: &expr_src,
                                tokens: sub_tokens,
                                pos: 0,
                            };
                            let expr = sub_parser.parse_expr()?;
                            parts.push(TemplatePart::Expr(expr));
                        }
                    }
                }
                Ok(Expr::Template { parts, loc })
            }
            TokKind::Keyword(ref k) if k == "true" => Ok(Expr::Literal {
                value: Value::Bool(true),
                loc,
            }),
            TokKind::Keyword(ref k) if k == "false" => Ok(Expr::Literal {
                value: Value::Bool(false),
                loc,
            }),
            TokKind::Keyword(ref k) if k == "null" => Ok(Expr::Literal {
                value: Value::Null,
                loc,
            }),
            TokKind::Keyword(ref k) if k == "undefined" => Ok(Expr::Undefined { loc }),
            TokKind::Ident(name) => Ok(Expr::Ident { name, loc }),
            TokKind::Punct('(') => {
                let inner = self.parse_expr()?;
                self.expect_punct(')')?;
                Ok(inner)
            }
            TokKind::Punct('[') => {
                let mut elements = Vec::new();
                while !self.is_punct(']') && !matches!(self.peek().kind, TokKind::Eof) {
                    if self.is_op("...") {
                        let sloc = self.next_tok().loc;
                        let inner = self.parse_expr()?;
                        elements.push(Expr::Spread {
                            arg: Box::new(inner),
                            loc: sloc,
                        });
                    } else {
                        elements.push(self.parse_expr()?);
                    }
                    if !self.eat_punct(',') {
                        break;
                    }
                }
                self.expect_punct(']')?;
                Ok(Expr::Array { elements, loc })
            }
            TokKind::Punct('{') => {
                let mut props = Vec::new();
                while !self.is_punct('}') && !matches!(self.peek().kind, TokKind::Eof) {
                    if self.is_op("...") {
                        let sloc = self.next_tok().loc;
                        let inner = self.parse_expr()?;
                        props.push(ObjProp::Spread(inner, sloc));
                    } else {
                        let (key, kloc) = self.expect_ident_or_key()?;
                        let val = if self.eat_punct(':') {
                            self.parse_expr()?
                        } else {
                            Expr::Ident {
                                name: key.clone(),
                                loc: kloc,
                            }
                        };
                        props.push(ObjProp::KeyVal(key, val, kloc));
                    }
                    if !self.eat_punct(',') {
                        break;
                    }
                }
                self.expect_punct('}')?;
                Ok(Expr::Object { props, loc })
            }
            _ => Err(syntax_err("无法解析的表达式", loc)),
        }
    }
}

pub fn parse_blueprint_script(source: &str) -> Result<Program, String> {
    let tokens = tokenize(source)?;
    let mut parser = Parser {
        source,
        tokens,
        pos: 0,
    };
    parser.parse_program()
}
