use crate::engine::{CoreRegistry, ExecError, NodeContext, NodeExecutor, NodeOutcome};
use crate::security::media_mime_for_ext;
use crate::types::{NodeMode, NodeSpec, PortSpec, StepSpec};
use async_trait::async_trait;
use calamine::{open_workbook_auto_from_rs, Data, Reader};
use quick_xml::events::{BytesDecl, BytesEnd, BytesStart, BytesText, Event};
use quick_xml::{Reader as XmlReader, Writer as XmlWriter};
use rust_xlsxwriter::Workbook;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::io::Cursor;
use std::path::Path;
use std::sync::Arc;

fn spec(
    id: &str,
    label: &str,
    style: &str,
    mode: NodeMode,
    inputs: Vec<PortSpec>,
    outputs: Vec<PortSpec>,
    steps: Vec<StepSpec>,
) -> NodeSpec {
    NodeSpec {
        id: id.to_string(),
        label: label.to_string(),
        version: 1,
        group: Some("文件与格式".to_string()),
        style: Some(style.to_string()),
        width: Some(172.0),
        mode,
        inputs,
        outputs,
        steps,
        ..NodeSpec::default()
    }
}

fn exec_in() -> PortSpec {
    PortSpec::multi("in", "执行", "Exec")
}

fn exec_done() -> PortSpec {
    PortSpec::new("done", "完成", "Exec")
}

// ---------------------------------------------------------------------------
// 1. file.image (Pure)
// ---------------------------------------------------------------------------
struct FileImageExec;

#[async_trait]
impl NodeExecutor for FileImageExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("path");
        let path_str = ctx
            .config_value("filename")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default()
            .trim()
            .to_string();
        ctx.finish_step(
            "path",
            Some(
                if path_str.is_empty() {
                    "未设置文件".to_string()
                } else {
                    path_str.clone()
                },
            ),
        );

        ctx.begin_step("reference");
        let image = if ctx.is_demo() || path_str.is_empty() {
            json!({ "kind": "image", "path": path_str })
        } else {
            let resolved = ctx.resolve_workspace_path(&path_str, false)?;
            if let Some(policy) = crate::ai_http::trial_images::TrialImages::for_node(ctx)? {
                if !policy.can_read(&resolved) {
                    return Err(ExecError::Runtime("试跑图片来源不在授权范围".into()));
                }
            }
            let ext = resolved
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_lowercase();
            let mime = media_mime_for_ext(&ext).unwrap_or("application/octet-stream");
            let name = resolved
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&path_str)
                .to_string();
            json!({
                "kind": "image",
                "path": path_str,
                "name": name,
                "mime": mime,
            })
        };
        ctx.finish_step("reference", None);

        let mut out = Map::new();
        out.insert("image".to_string(), image);
        Ok(NodeOutcome::pure(out))
    }
}

// ---------------------------------------------------------------------------
// 2. file.save-image
// ---------------------------------------------------------------------------
struct FileSaveImageExec;

#[async_trait]
impl NodeExecutor for FileSaveImageExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("input");
        let image = ctx
            .read_input("image")
            .await?
            .ok_or_else(|| ExecError::Runtime("保存图片需要连接图片输入".to_string()))?;
        ctx.finish_step("input", None);

        ctx.begin_step("write");
        let out_path = ctx.write_target().await?;

        let saved = if ctx.is_demo() {
            json!({ "kind": "image", "path": out_path })
        } else {
            let src_path = image
                .get("path")
                .and_then(|v| v.as_str())
                .or_else(|| image.as_str())
                .ok_or_else(|| ExecError::Runtime("图片输入缺少源路径".to_string()))?;
            let bytes = if let Some(policy) = crate::ai_http::trial_images::TrialImages::for_node(ctx)? {
                let target = ctx.resolve_workspace_path(&out_path, true)?;
                if !policy.is_output(&target) {
                    return Err(ExecError::Runtime("试跑保存图片仅能写入本次 outputs 中的图片文件".into()));
                }
                policy.read(&ctx.resolve_workspace_path(src_path,false)?).await?
            } else {
                ctx.read_workspace_bytes(src_path).await?
            };
            ctx.write_workspace_bytes(&out_path, &bytes).await?;
            json!({ "kind": "image", "path": out_path, "size": bytes.len() })
        };

        ctx.finish_step("write", Some(out_path.clone()));
        ctx.log(&format!("保存图片 · {}", out_path), "info");

        let mut out = Map::new();
        out.insert("saved".to_string(), saved);
        Ok(NodeOutcome::done(out))
    }
}

// ---------------------------------------------------------------------------
// 3. file.reference (Pure)
// ---------------------------------------------------------------------------
struct FileReferenceExec;

#[async_trait]
impl NodeExecutor for FileReferenceExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("reference");
        let path_str = ctx
            .config_value("path")
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .unwrap_or_default()
            .trim()
            .to_string();
        let name = Path::new(&path_str)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(&path_str)
            .to_string();
        let file_ref = json!({
            "kind": "file",
            "path": path_str,
            "name": name,
        });
        ctx.finish_step("reference", Some(path_str.clone()));
        let mut out = Map::new();
        out.insert("file".to_string(), file_ref);
        Ok(NodeOutcome::pure(out))
    }
}

// ---------------------------------------------------------------------------
// 4 & 5. excel.read / excel.write (calamine + rust_xlsxwriter)
// ---------------------------------------------------------------------------
fn cell_to_json(cell: &Data) -> Value {
    match cell {
        Data::Empty => Value::Null,
        Data::String(s) => Value::String(s.clone()),
        Data::Int(i) => json!(i),
        Data::Float(f) => {
            if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                json!(*f as i64)
            } else {
                json!(f)
            }
        }
        Data::Bool(b) => Value::Bool(*b),
        Data::DateTime(dt) => json!(dt.as_f64()),
        Data::DateTimeIso(s) | Data::DurationIso(s) => Value::String(s.clone()),
        Data::Error(e) => Value::String(format!("{:?}", e)),
    }
}

pub fn read_excel_bytes(bytes: Vec<u8>) -> Result<Vec<Value>, String> {
    let cursor = Cursor::new(bytes);
    let mut wb =
        open_workbook_auto_from_rs(cursor).map_err(|e| format!("读取 Excel 失败：{}", e))?;
    let sheet_names = wb.sheet_names().to_vec();
    let Some(first) = sheet_names.first() else {
        return Ok(Vec::new());
    };
    let range = wb
        .worksheet_range(first)
        .map_err(|e| format!("读取工作表失败：{}", e))?;
    let mut rows_iter = range.rows();
    let Some(header_row) = rows_iter.next() else {
        return Ok(Vec::new());
    };
    let headers: Vec<String> = header_row
        .iter()
        .map(|cell| match cell_to_json(cell) {
            Value::Null => String::new(),
            Value::String(s) => s.trim().to_string(),
            other => other.to_string(),
        })
        .collect();
    let mut seen = HashSet::new();
    for h in &headers {
        if !h.is_empty() && !seen.insert(h.clone()) {
            return Err("Excel 表头中有重名列".to_string());
        }
    }

    let mut out = Vec::new();
    for row in rows_iter {
        if row.iter().all(|c| matches!(c, Data::Empty)) {
            continue;
        }
        let mut obj = Map::new();
        for (idx, h) in headers.iter().enumerate() {
            if h.is_empty() {
                continue;
            }
            let val = row.get(idx).map(cell_to_json).unwrap_or(Value::Null);
            obj.insert(h.clone(), val);
        }
        out.push(Value::Object(obj));
    }
    Ok(out)
}

pub fn write_excel_bytes(rows: &[Value], sheet_name: &str) -> Result<Vec<u8>, String> {
    let mut headers = Vec::new();
    let mut seen = HashSet::new();
    for row in rows {
        let Some(obj) = row.as_object() else {
            return Err("写入 Excel 需要数据行列表".to_string());
        };
        for key in obj.keys() {
            if seen.insert(key.clone()) {
                headers.push(key.clone());
            }
        }
    }

    let mut wb = Workbook::new();
    let sheet = wb.add_worksheet();
    sheet
        .set_name(sheet_name)
        .map_err(|e| format!("设置工作表名称失败：{}", e))?;

    for (col, h) in headers.iter().enumerate() {
        sheet
            .write_string(0, col as u16, h)
            .map_err(|e| format!("写入表头失败：{}", e))?;
    }
    for (r_idx, row) in rows.iter().enumerate() {
        let obj = row.as_object().unwrap();
        let row_num = (r_idx + 1) as u32;
        for (c_idx, key) in headers.iter().enumerate() {
            let col_num = c_idx as u16;
            match obj.get(key) {
                None | Some(Value::Null) => {
                    sheet.write_string(row_num, col_num, "").map_err(|e| e.to_string())?;
                }
                Some(Value::String(s)) => {
                    sheet.write_string(row_num, col_num, s).map_err(|e| e.to_string())?;
                }
                Some(Value::Bool(b)) => {
                    sheet.write_boolean(row_num, col_num, *b).map_err(|e| e.to_string())?;
                }
                Some(Value::Number(n)) => {
                    if let Some(f) = n.as_f64() {
                        sheet.write_number(row_num, col_num, f).map_err(|e| e.to_string())?;
                    } else {
                        sheet
                            .write_string(row_num, col_num, n.to_string())
                            .map_err(|e| e.to_string())?;
                    }
                }
                Some(other) => {
                    sheet
                        .write_string(row_num, col_num, serde_json::to_string(other).unwrap_or_default())
                        .map_err(|e| e.to_string())?;
                }
            }
        }
    }
    wb.save_to_buffer()
        .map_err(|e| format!("生成 Excel 二进制失败：{}", e))
}

struct ExcelReadExec;

#[async_trait]
impl NodeExecutor for ExcelReadExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("path");
        let path_str = ctx
            .read_input("path")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("path").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_else(|| "data.xlsx".to_string());
        ctx.finish_step("path", Some(path_str.clone()));

        ctx.begin_step("read");
        let rows = if ctx.is_demo() {
            Vec::new()
        } else {
            let bytes = ctx.read_workspace_bytes(&path_str).await?;
            read_excel_bytes(bytes).map_err(ExecError::Runtime)?
        };
        ctx.finish_step("read", Some(format!("{} 行", rows.len())));

        let mut out = Map::new();
        out.insert("rows".to_string(), Value::Array(rows));
        Ok(NodeOutcome::done(out))
    }
}

struct ExcelWriteExec;

#[async_trait]
impl NodeExecutor for ExcelWriteExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("input");
        let rows = ctx
            .read_input("rows")
            .await?
            .and_then(|v| v.as_array().cloned())
            .unwrap_or_default();
        ctx.finish_step("input", Some(format!("{} 行", rows.len())));

        ctx.begin_step("write");
        let path_str = ctx.write_target().await?;

        if !ctx.is_demo() {
            let bytes = write_excel_bytes(&rows, "Sheet1").map_err(ExecError::Runtime)?;
            ctx.write_workspace_bytes(&path_str, &bytes).await?;
        }
        ctx.finish_step("write", Some(path_str.clone()));
        ctx.log(&format!("写入 Excel · {}", path_str), "info");
        Ok(NodeOutcome::done(Map::new()))
    }
}

// ---------------------------------------------------------------------------
// 6 & 7. xml.load / xml.save (quick-xml, matching fast-xml-parser JSON shape)
// ---------------------------------------------------------------------------
struct XmlElementFrame {
    name: String,
    attrs: Map<String, Value>,
    children: Map<String, Value>,
    text: String,
}

fn push_child(map: &mut Map<String, Value>, key: String, val: Value) {
    match map.get_mut(&key) {
        None => {
            map.insert(key, val);
        }
        Some(Value::Array(arr)) => {
            arr.push(val);
        }
        Some(existing) => {
            let prev = existing.take();
            *existing = Value::Array(vec![prev, val]);
        }
    }
}

fn parse_scalar_xml(raw: &str) -> Value {
    let trimmed = raw.trim();
    if trimmed == "true" {
        return Value::Bool(true);
    }
    if trimmed == "false" {
        return Value::Bool(false);
    }
    if let Ok(i) = trimmed.parse::<i64>() {
        if trimmed == i.to_string() {
            return json!(i);
        }
    }
    if let Ok(f) = trimmed.parse::<f64>() {
        if f.is_finite() && (!trimmed.starts_with('0') || trimmed == "0" || trimmed.starts_with("0.")) {
            return json!(f);
        }
    }
    Value::String(trimmed.to_string())
}

fn finalize_frame(frame: XmlElementFrame) -> Value {
    let text = frame.text.trim();
    if frame.attrs.is_empty() && frame.children.is_empty() {
        if text.is_empty() {
            return Value::String(String::new());
        }
        return parse_scalar_xml(text);
    }
    let mut obj = frame.attrs;
    for (k, v) in frame.children {
        obj.insert(k, v);
    }
    if !text.is_empty() {
        obj.insert("#text".to_string(), parse_scalar_xml(text));
    }
    Value::Object(obj)
}

pub fn parse_xml_to_json(xml_text: &str) -> Result<Value, String> {
    if regex::Regex::new(r"(?i)<!DOCTYPE").unwrap().is_match(xml_text) {
        return Err("不支持包含 DOCTYPE 的 XML".to_string());
    }
    let mut reader = XmlReader::from_str(xml_text);
    let mut stack: Vec<XmlElementFrame> = Vec::new();
    let mut root = Map::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = e.name().as_ref().to_string();
                let mut attrs = Map::new();
                for attr in e.attributes().flatten() {
                    let k = format!("@_{}", attr.key.as_ref());
                    let v = attr
                        .normalized_value(quick_xml::XmlVersion::default())
                        .map(|s| s.into_owned())
                        .unwrap_or_else(|_| attr.value.to_string());
                    attrs.insert(k, Value::String(v));
                }
                stack.push(XmlElementFrame {
                    name,
                    attrs,
                    children: Map::new(),
                    text: String::new(),
                });
            }
            Ok(Event::Empty(e)) => {
                let name = e.name().as_ref().to_string();
                let mut attrs = Map::new();
                for attr in e.attributes().flatten() {
                    let k = format!("@_{}", attr.key.as_ref());
                    let v = attr
                        .normalized_value(quick_xml::XmlVersion::default())
                        .map(|s| s.into_owned())
                        .unwrap_or_else(|_| attr.value.to_string());
                    attrs.insert(k, Value::String(v));
                }
                let val = finalize_frame(XmlElementFrame {
                    name: name.clone(),
                    attrs,
                    children: Map::new(),
                    text: String::new(),
                });
                if let Some(parent) = stack.last_mut() {
                    push_child(&mut parent.children, name, val);
                } else {
                    push_child(&mut root, name, val);
                }
            }
            Ok(Event::Text(e)) => {
                let txt = e.as_ref();
                if let Some(cur) = stack.last_mut() {
                    cur.text.push_str(txt);
                }
            }
            Ok(Event::CData(e)) => {
                let txt = e.as_ref();
                if let Some(cur) = stack.last_mut() {
                    cur.text.push_str(txt);
                }
            }
            Ok(Event::GeneralRef(e)) => {
                if let Some(cur) = stack.last_mut() {
                    if let Ok(Some(ch)) = e.resolve_char_ref() {
                        cur.text.push(ch);
                    } else if let Some(resolved) =
                        quick_xml::escape::resolve_predefined_entity(e.as_ref())
                    {
                        cur.text.push_str(resolved);
                    } else {
                        cur.text.push('&');
                        cur.text.push_str(e.as_ref());
                        cur.text.push(';');
                    }
                }
            }
            Ok(Event::End(e)) => {
                let end_name = e.name().as_ref().to_string();
                let frame = stack
                    .pop()
                    .ok_or_else(|| format!("XML 格式错误：多余的闭合标签 </{}>", end_name))?;
                if frame.name != end_name {
                    return Err(format!(
                        "XML 格式错误：标签不匹配 <{}> 与 </{}>",
                        frame.name, end_name
                    ));
                }
                let name = frame.name.clone();
                let val = finalize_frame(frame);
                if let Some(parent) = stack.last_mut() {
                    push_child(&mut parent.children, name, val);
                } else {
                    push_child(&mut root, name, val);
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(err) => return Err(format!("XML 格式错误：{}", err)),
        }
    }
    if !stack.is_empty() {
        return Err(format!("XML 格式错误：标签 <{}> 未闭合", stack.last().unwrap().name));
    }
    Ok(Value::Object(root))
}

fn write_xml_node(
    writer: &mut XmlWriter<Cursor<Vec<u8>>>,
    tag: &str,
    val: &Value,
) -> Result<(), String> {
    match val {
        Value::Array(items) => {
            for item in items {
                write_xml_node(writer, tag, item)?;
            }
            Ok(())
        }
        Value::Object(map) => {
            let mut elem = BytesStart::new(tag);
            let mut children: Vec<(&String, &Value)> = Vec::new();
            let mut text_val: Option<&Value> = None;
            for (k, v) in map {
                if let Some(attr_name) = k.strip_prefix("@_") {
                    let attr_str = match v {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    elem.push_attribute((attr_name, attr_str.as_str()));
                } else if k == "#text" {
                    text_val = Some(v);
                } else {
                    children.push((k, v));
                }
            }
            if children.is_empty() && text_val.is_none() {
                writer
                    .write_event(Event::Empty(elem))
                    .map_err(|e| e.to_string())?;
                return Ok(());
            }
            writer
                .write_event(Event::Start(elem))
                .map_err(|e| e.to_string())?;
            if let Some(tv) = text_val {
                let s = match tv {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                };
                writer
                    .write_event(Event::Text(BytesText::new(&s)))
                    .map_err(|e| e.to_string())?;
            }
            for (k, v) in children {
                write_xml_node(writer, k, v)?;
            }
            writer
                .write_event(Event::End(BytesEnd::new(tag)))
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        Value::Null => {
            writer
                .write_event(Event::Empty(BytesStart::new(tag)))
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        scalar => {
            let s = match scalar {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            writer
                .write_event(Event::Start(BytesStart::new(tag)))
                .map_err(|e| e.to_string())?;
            writer
                .write_event(Event::Text(BytesText::new(&s)))
                .map_err(|e| e.to_string())?;
            writer
                .write_event(Event::End(BytesEnd::new(tag)))
                .map_err(|e| e.to_string())?;
            Ok(())
        }
    }
}

pub fn encode_json_to_xml(document: &Value) -> Result<String, String> {
    let Some(obj) = document.as_object() else {
        return Err("请连接 XML 文档".to_string());
    };
    let mut writer = XmlWriter::new_with_indent(Cursor::new(Vec::new()), b' ', 2);
    writer
        .write_event(Event::Decl(BytesDecl::new("1.0", Some("UTF-8"), None)))
        .map_err(|e| e.to_string())?;
    for (k, v) in obj {
        if k.starts_with('?') {
            continue;
        }
        write_xml_node(&mut writer, k, v)?;
    }
    let bytes = writer.into_inner().into_inner();
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

struct XmlLoadExec;

#[async_trait]
impl NodeExecutor for XmlLoadExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("path");
        let path_str = ctx
            .read_input("path")
            .await?
            .and_then(|v| v.as_str().map(|s| s.to_string()))
            .or_else(|| ctx.config_value("path").and_then(|v| v.as_str().map(|s| s.to_string())))
            .unwrap_or_else(|| "document.xml".to_string());
        ctx.finish_step("path", Some(path_str.clone()));

        ctx.begin_step("parse");
        let doc = if ctx.is_demo() {
            json!({})
        } else {
            let text = ctx.read_workspace_text(&path_str).await?;
            parse_xml_to_json(text.trim_start_matches('\u{feff}')).map_err(ExecError::Runtime)?
        };
        ctx.finish_step("parse", None);

        let mut out = Map::new();
        out.insert("document".to_string(), doc);
        Ok(NodeOutcome::done(out))
    }
}

struct XmlSaveExec;

#[async_trait]
impl NodeExecutor for XmlSaveExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("write");
        let doc = ctx
            .read_input("document")
            .await?
            .ok_or_else(|| ExecError::Runtime("请连接 XML 文档".to_string()))?;
        let out_path = ctx.write_target().await?;
        let xml_text = encode_json_to_xml(&doc).map_err(ExecError::Runtime)?;
        ctx.write_workspace_text(&out_path, &xml_text).await?;
        ctx.finish_step("write", Some(out_path.clone()));
        ctx.log(&format!("保存 XML · {}", out_path), "info");
        Ok(NodeOutcome::done(Map::new()))
    }
}

// ---------------------------------------------------------------------------
// 8 & 9. csv.read / csv.write (RFC 4180 pure Rust CSV)
// ---------------------------------------------------------------------------
fn parse_csv_rows(raw: &str, delim: char) -> (Vec<String>, Vec<Value>) {
    let text = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let mut table: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(ch);
            }
        } else if ch == '"' && field.is_empty() {
            in_quotes = true;
        } else if ch == delim {
            row.push(std::mem::take(&mut field));
        } else if ch == '\r' || ch == '\n' {
            if ch == '\r' && chars.peek() == Some(&'\n') {
                chars.next();
            }
            row.push(std::mem::take(&mut field));
            if !(row.len() == 1 && row[0].is_empty()) {
                table.push(std::mem::take(&mut row));
            } else {
                row.clear();
            }
        } else {
            field.push(ch);
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        table.push(row);
    }
    if table.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let headers: Vec<String> = table[0]
        .iter()
        .enumerate()
        .map(|(idx, h)| {
            let t = h.trim();
            if t.is_empty() {
                format!("col_{}", idx + 1)
            } else {
                t.to_string()
            }
        })
        .collect();
    let mut rows = Vec::with_capacity(table.len().saturating_sub(1));
    for r in table.into_iter().skip(1) {
        let mut obj = Map::new();
        for (i, h) in headers.iter().enumerate() {
            let v = r.get(i).cloned().unwrap_or_default();
            obj.insert(h.clone(), Value::String(v));
        }
        rows.push(Value::Object(obj));
    }
    (headers, rows)
}

fn format_csv_cell(raw: &str, delim: char) -> String {
    if raw.contains(delim) || raw.contains('"') || raw.contains('\n') || raw.contains('\r') {
        format!("\"{}\"", raw.replace('"', "\"\""))
    } else {
        raw.to_string()
    }
}

fn encode_csv_rows(rows: &[Value], delim: char) -> String {
    let mut headers: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for r in rows {
        if let Some(obj) = r.as_object() {
            for k in obj.keys() {
                if seen.insert(k.clone()) {
                    headers.push(k.clone());
                }
            }
        }
    }
    if headers.is_empty() {
        return String::new();
    }
    let mut lines = Vec::with_capacity(rows.len() + 1);
    lines.push(
        headers
            .iter()
            .map(|h| format_csv_cell(h, delim))
            .collect::<Vec<_>>()
            .join(&delim.to_string()),
    );
    for r in rows {
        let obj = r.as_object();
        let cells: Vec<String> = headers
            .iter()
            .map(|h| {
                let txt = match obj.and_then(|o| o.get(h)) {
                    None | Some(Value::Null) => String::new(),
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Bool(b)) => if *b { "true" } else { "false" }.to_string(),
                    Some(Value::Number(n)) => n.to_string(),
                    Some(other) => other.to_string(),
                };
                format_csv_cell(&txt, delim)
            })
            .collect();
        lines.push(cells.join(&delim.to_string()));
    }
    lines.join("\n") + "\n"
}

struct CsvReadExec;

#[async_trait]
impl NodeExecutor for CsvReadExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("read");
        let path = ctx
            .read_input("path")
            .await?
            .and_then(|v| v.as_str().map(|s| s.trim().to_string()))
            .or_else(|| ctx.config_value("path").and_then(|v| v.as_str().map(|s| s.trim().to_string())))
            .unwrap_or_default();
        if path.is_empty() {
            return Err(ExecError::Runtime("请设置 CSV 文件路径".to_string()));
        }
        let delim = ctx
            .config_value("delimiter")
            .and_then(|v| v.as_str().and_then(|s| s.chars().next()))
            .unwrap_or(',');
        let (headers, rows) = if ctx.is_demo() {
            (Vec::new(), Vec::new())
        } else {
            let text = ctx.read_workspace_text(&path).await?;
            parse_csv_rows(&text, delim)
        };
        let count = rows.len();
        ctx.finish_step("read", Some(format!("{} 行", count)));
        let mut out = Map::new();
        out.insert("rows".into(), Value::Array(rows));
        out.insert("headers".into(), Value::Array(headers.into_iter().map(Value::String).collect()));
        out.insert("count".into(), json!(count));
        Ok(NodeOutcome::done(out))
    }
}

struct CsvWriteExec;

#[async_trait]
impl NodeExecutor for CsvWriteExec {
    async fn run(&self, ctx: &mut NodeContext<'_>) -> Result<NodeOutcome, ExecError> {
        ctx.begin_step("write");
        let rows = match ctx.read_input("rows").await? {
            Some(Value::Array(arr)) => arr,
            _ => Vec::new(),
        };
        let out_path = ctx.write_target().await?;
        let delim = ctx
            .config_value("delimiter")
            .and_then(|v| v.as_str().and_then(|s| s.chars().next()))
            .unwrap_or(',');
        let text = encode_csv_rows(&rows, delim);
        ctx.write_workspace_text(&out_path, &text).await?;
        ctx.finish_step("write", Some(format!("{} 行 -> {}", rows.len(), out_path)));
        Ok(NodeOutcome::done(Map::new()))
    }
}

pub fn register_format_nodes(reg: &mut CoreRegistry) {
    let mut fimg = spec(
        "file.image",
        "读取图片",
        "file",
        NodeMode::Pure,
        vec![],
        vec![PortSpec::new("image", "图片", "Image")],
        vec![
            StepSpec::new("path", "解析文件名"),
            StepSpec::new("reference", "准备图片引用"),
        ],
    );
    fimg.defaults.insert("filename".to_string(), json!(""));
    reg.register(fimg, Arc::new(FileImageExec));

    let mut fsaveimg = spec(
        "file.save-image",
        "保存图片",
        "file",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("image", "图片", "Image"),
            PortSpec::new("path", "路径", "Text"),
        ],
        vec![exec_done(), PortSpec::new("saved", "已保存", "Image")],
        vec![
            StepSpec::new("input", "读取图片引用"),
            StepSpec::new("write", "保存图片文件"),
        ],
    );
    fsaveimg.defaults.insert("path".to_string(), json!("output.png"));
    reg.register(fsaveimg, Arc::new(FileSaveImageExec));

    reg.register(
        spec(
            "file.reference",
            "文件引用",
            "file",
            NodeMode::Pure,
            vec![],
            vec![PortSpec::new("file", "文件", "File")],
            vec![StepSpec::new("reference", "准备文件引用")],
        ),
        Arc::new(FileReferenceExec),
    );

    let mut exr = spec(
        "excel.read",
        "读取 Excel",
        "excel",
        NodeMode::Action,
        vec![exec_in(), PortSpec::new("path", "路径", "Text")],
        vec![exec_done(), PortSpec::new("rows", "数据行", "Record[]")],
        vec![
            StepSpec::new("path", "解析工作簿路径"),
            StepSpec::new("read", "读取表头和数据行"),
        ],
    );
    exr.defaults.insert("path".to_string(), json!("data.xlsx"));
    reg.register(exr, Arc::new(ExcelReadExec));

    let mut exw = spec(
        "excel.write",
        "写入 Excel",
        "excel",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("rows", "数据行", "Record[]"),
            PortSpec::new("path", "路径", "Text"),
        ],
        vec![exec_done()],
        vec![
            StepSpec::new("input", "校验数据行"),
            StepSpec::new("write", "写入工作簿"),
        ],
    );
    exw.defaults.insert("path".to_string(), json!("output.xlsx"));
    reg.register(exw, Arc::new(ExcelWriteExec));

    let mut xmll = spec(
        "xml.load",
        "加载 XML",
        "xml",
        NodeMode::Action,
        vec![exec_in(), PortSpec::new("path", "路径", "Text")],
        vec![exec_done(), PortSpec::new("document", "文档", "XML")],
        vec![
            StepSpec::new("path", "解析文件路径"),
            StepSpec::new("parse", "解析 XML 文档"),
        ],
    );
    xmll.defaults.insert("path".to_string(), json!("document.xml"));
    reg.register(xmll, Arc::new(XmlLoadExec));

    let mut xmls = spec(
        "xml.save",
        "保存 XML",
        "xml",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("document", "文档", "XML"),
            PortSpec::new("path", "路径", "Text"),
        ],
        vec![exec_done()],
        vec![StepSpec::new("write", "保存 XML")],
    );
    xmls.defaults.insert("path".to_string(), json!("output.xml"));
    reg.register(xmls, Arc::new(XmlSaveExec));

    let mut csvr = spec(
        "csv.read",
        "读取 CSV",
        "excel",
        NodeMode::Action,
        vec![exec_in(), PortSpec::new("path", "路径", "Text")],
        vec![
            exec_done(),
            PortSpec::new("rows", "数据行", "Record[]"),
            PortSpec::new("headers", "表头", "Text[]"),
            PortSpec::new("count", "行数", "Number"),
        ],
        vec![StepSpec::new("read", "解析 CSV 表格")],
    );
    csvr.defaults.insert("path".to_string(), json!("data.csv"));
    csvr.defaults.insert("delimiter".to_string(), json!(","));
    reg.register(csvr, Arc::new(CsvReadExec));

    let mut csvw = spec(
        "csv.write",
        "写入 CSV",
        "excel",
        NodeMode::Action,
        vec![
            exec_in(),
            PortSpec::new("rows", "数据行", "Record[]"),
            PortSpec::new("path", "路径", "Text"),
        ],
        vec![exec_done()],
        vec![StepSpec::new("write", "写入 CSV 表格")],
    );
    csvw.defaults.insert("path".to_string(), json!("output.csv"));
    csvw.defaults.insert("delimiter".to_string(), json!(","));
    reg.register(csvw, Arc::new(CsvWriteExec));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xml_roundtrip_preserves_entities_char_refs_and_overflow_scalars() {
        let input = json!({
            "root": {
                "note": "A & B < C > \"D\" 'E'",
                "huge": "0.1e999",
                "zero": 0,
                "frac": 0.25
            }
        });
        let xml = encode_json_to_xml(&input).expect("serialize xml");
        let parsed = parse_xml_to_json(&xml).expect("parse xml");
        assert_eq!(parsed["root"]["note"], json!("A & B < C > \"D\" 'E'"));
        assert_eq!(parsed["root"]["huge"], json!("0.1e999"));
        assert_eq!(parsed["root"]["zero"], json!(0));
        assert_eq!(parsed["root"]["frac"], json!(0.25));

        let with_refs = parse_xml_to_json("<root><text>Hi&#x20;&#x4E2D;&#10;End</text></root>")
            .expect("parse numeric char refs");
        assert_eq!(with_refs["root"]["text"], json!("Hi 中\nEnd"));
    }
}
