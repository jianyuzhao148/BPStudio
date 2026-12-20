use super::MAX_TRACE_TEXT;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn preview_value(val: &Value) -> String {
    match val {
        Value::Null => "null".to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.chars().count() > 48 {
                let head: String = trimmed.chars().take(48).collect();
                format!("{}…", head)
            } else {
                trimmed.to_string()
            }
        }
        Value::Array(arr) => format!("[{} 项]", arr.len()),
        Value::Object(map) => {
            if let Some(kind) = map.get("kind").and_then(|v| v.as_str()) {
                if let Some(p) = map.get("path").and_then(|v| v.as_str()) {
                    return format!("{}: {}", kind, p);
                }
            }
            format!("{{{} 字段}}", map.len())
        }
    }
}

pub(super) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn trim_trace_text(raw: &str, limit: usize) -> (String, bool, usize) {
    let total = raw.chars().count();
    if total <= limit {
        return (raw.to_string(), false, total);
    }
    let head: String = raw.chars().take(limit).collect();
    (
        format!("{}\n… [已截断，共 {} 字符]", head, total),
        true,
        total,
    )
}

pub fn sanitize_trace_data(value: &Value, depth: usize) -> Value {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
        Value::String(s) => Value::String(trim_trace_text(s, MAX_TRACE_TEXT).0),
        _ if depth >= 5 => {
            let s = serde_json::to_string(value).unwrap_or_default();
            Value::String(trim_trace_text(&s, 256).0)
        }
        Value::Array(arr) => {
            let cap = 60;
            let mut out: Vec<Value> = arr
                .iter()
                .take(cap)
                .map(|item| sanitize_trace_data(item, depth + 1))
                .collect();
            if arr.len() > cap {
                out.push(Value::String(format!("… 共 {} 项", arr.len())));
            }
            Value::Array(out)
        }
        Value::Object(map) => {
            let cap = 50;
            let mut out = Map::new();
            for (k, v) in map.iter().take(cap) {
                out.insert(k.clone(), sanitize_trace_data(v, depth + 1));
            }
            if map.len() > cap {
                out.insert(
                    "…".to_string(),
                    Value::String(format!("省略其余 {} 个字段", map.len() - cap)),
                );
            }
            Value::Object(out)
        }
    }
}

pub fn format_output_detail(value: &Value) -> Value {
    match value {
        Value::String(s) => {
            let (text, truncated, total_length) = trim_trace_text(s, MAX_TRACE_TEXT);
            json!({
                "kind": "text",
                "text": text,
                "truncated": truncated,
                "totalLength": total_length,
            })
        }
        _ => {
            let raw = serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string());
            let (text, truncated, total_length) = trim_trace_text(&raw, MAX_TRACE_TEXT);
            json!({
                "kind": "json",
                "text": text,
                "truncated": truncated,
                "totalLength": total_length,
            })
        }
    }
}

pub(super) fn collect_preview_images(outputs: &Map<String, Value>) -> Vec<String> {
    let mut imgs = Vec::new();
    let mut seen = HashSet::new();
    for val in outputs.values() {
        let items: Vec<&Value> = match val {
            Value::Array(arr) => arr.iter().take(3).collect(),
            other => vec![other],
        };
        for item in items {
            if imgs.len() >= 3 {
                return imgs;
            }
            if item.get("kind").and_then(|v| v.as_str()) == Some("image") {
                if let Some(p) = item.get("path").and_then(|v| v.as_str()) {
                    if !p.is_empty() && seen.insert(p.to_string()) {
                        imgs.push(p.to_string());
                    }
                }
            }
        }
    }
    imgs
}

pub fn sanitize_output_preview(raw: &Value) -> Option<Value> {
    let obj = raw.as_object()?;
    let kind = obj.get("kind").and_then(|v| v.as_str())?;
    let title: String = obj
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .chars()
        .take(80)
        .collect();
    match kind {
        "sandbox-html" => {
            let html = obj.get("html").and_then(|v| v.as_str()).unwrap_or("");
            if html.is_empty() || html.len() > 128 * 1024 {
                return None;
            }
            let height = obj
                .get("height")
                .and_then(|v| v.as_f64())
                .map(|h| (h.round() as i64).clamp(60, 520))
                .unwrap_or(160);
            Some(json!({
                "kind": "sandbox-html",
                "title": title,
                "html": html,
                "height": height,
            }))
        }
        "kv" => {
            let arr = obj.get("items").and_then(|v| v.as_array())?;
            let items: Vec<Value> = arr
                .iter()
                .take(24)
                .filter_map(|item| {
                    let m = item.as_object()?;
                    let lbl = m.get("label")?;
                    let lbl_s: String = match lbl {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    }
                    .chars()
                    .take(60)
                    .collect();
                    let val_s: String = match m.get("value") {
                        None | Some(Value::Null) => String::new(),
                        Some(Value::String(s)) => s.clone(),
                        Some(other) => other.to_string(),
                    }
                    .chars()
                    .take(240)
                    .collect();
                    Some(json!({ "label": lbl_s, "value": val_s }))
                })
                .collect();
            if items.is_empty() {
                return None;
            }
            Some(json!({ "kind": "kv", "title": title, "items": items }))
        }
        "table" => {
            let cols: Vec<String> = obj
                .get("columns")
                .and_then(|v| v.as_array())?
                .iter()
                .take(12)
                .map(|c| match c {
                    Value::String(s) => s.chars().take(40).collect(),
                    other => other.to_string().chars().take(40).collect(),
                })
                .collect();
            if cols.is_empty() {
                return None;
            }
            let raw_rows = obj.get("rows").and_then(|v| v.as_array())?;
            let rows: Vec<Value> = raw_rows
                .iter()
                .take(40)
                .map(|row| {
                    let cells: Vec<Value> = if let Some(arr) = row.as_array() {
                        arr.iter()
                            .take(cols.len())
                            .map(|cell| {
                                let s = match cell {
                                    Value::Null => String::new(),
                                    Value::String(st) => st.clone(),
                                    other => other.to_string(),
                                };
                                Value::String(s.chars().take(120).collect())
                            })
                            .collect()
                    } else if let Some(rmap) = row.as_object() {
                        cols.iter()
                            .map(|col| {
                                let s = match rmap.get(col) {
                                    None | Some(Value::Null) => String::new(),
                                    Some(Value::String(st)) => st.clone(),
                                    Some(other) => other.to_string(),
                                };
                                Value::String(s.chars().take(120).collect())
                            })
                            .collect()
                    } else {
                        Vec::new()
                    };
                    Value::Array(cells)
                })
                .collect();
            Some(json!({ "kind": "table", "title": title, "columns": cols, "rows": rows }))
        }
        kind if crate::types::is_valid_id(kind) => Some(sanitize_trace_data(raw, 0)),
        _ => None,
    }
}

