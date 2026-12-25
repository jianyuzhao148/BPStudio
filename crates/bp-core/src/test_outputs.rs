//! Output assertions shared by bp test and isolated evolution trials.
use serde_json::{Map, Value};

fn json_equal(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => {
            a == b || (a.as_f64().is_some() && a.as_f64() == b.as_f64())
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b.iter()).all(|(x, y)| json_equal(x, y))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, v)| b.get(k).is_some_and(|bv| json_equal(v, bv)))
        }
        _ => actual == expected,
    }
}

fn value_contains(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::String(a), Value::String(e)) => a.contains(e.as_str()),
        (Value::Object(a), Value::Object(e)) => e
            .iter()
            .all(|(k, v)| a.get(k).map(|av| value_contains(av, v)).unwrap_or(false)),
        (Value::Array(a), Value::Array(e)) => {
            e.iter().all(|ev| a.iter().any(|av| value_contains(av, ev)))
        }
        _ => json_equal(actual, expected),
    }
}

pub fn check(
    actual_outputs: &Map<String, Value>,
    exact: Option<&Map<String, Value>>,
    contains: Option<&Map<String, Value>>,
) -> Vec<String> {
    let mut errs = vec![];
    if let Some(expected_outs) = exact {
        for (k, v) in expected_outs {
            match actual_outputs.get(k) {
                Some(actual) if json_equal(actual, v) => {}
                Some(actual) => errs.push(format!(
                    "输出字段「{}」不匹配：期望 {}，实际 {}",
                    k, v, actual
                )),
                None => errs.push(format!("缺少输出字段「{}」（期望 {}）", k, v)),
            }
        }
    }
    if let Some(expected_contains) = contains {
        for (k, v) in expected_contains {
            match actual_outputs.get(k) {
                Some(actual) if value_contains(actual, v) => {}
                Some(actual) => errs.push(format!(
                    "输出字段「{}」不包含预期内容：期望包含 {}，实际 {}",
                    k, v, actual
                )),
                None => errs.push(format!("缺少输出字段「{}」（期望包含 {}）", k, v)),
            }
        }
    }
    errs
}
