//! TypeScript type AST utilities for `.bp` v2:
//! - Maps TS type annotations (`string`, `number`, `Image`, `{ ... }`, `T[]`, aliases) to BP wire types.
//! - Compiles TS generic type arguments (`agent<{ pass: boolean; score: number }>`) to JSON Schema.
//! - Strips lightweight TS parameter/variable type annotations when lifting pure blocks into `boa_engine`.

use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq)]
pub struct TsProp {
    pub name: String,
    pub optional: bool,
    pub ty: TsType,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TsType {
    Named(String),
    Array(Box<TsType>),
    Object(Vec<TsProp>),
    Union(Vec<TsType>),
    Literal(Value),
}

fn resolve_alias<'a>(
    ty: &'a TsType,
    aliases: &'a HashMap<String, TsType>,
    seen: &mut HashSet<String>,
) -> &'a TsType {
    match ty {
        TsType::Named(name) => {
            if let Some(target) = aliases.get(name) {
                if seen.insert(name.clone()) {
                    return resolve_alias(target, aliases, seen);
                }
            }
            ty
        }
        other => other,
    }
}

pub fn ts_type_to_wire_type(ty: &TsType, aliases: &HashMap<String, TsType>) -> String {
    let mut seen = HashSet::new();
    match resolve_alias(ty, aliases, &mut seen) {
        TsType::Named(name) => match name.as_str() {
            "string" | "Text" => "Text".to_string(),
            "number" | "Number" | "integer" => "Number".to_string(),
            "boolean" | "Boolean" => "Boolean".to_string(),
            "Image" => "Image".to_string(),
            "File" => "File".to_string(),
            "XML" => "XML".to_string(),
            "Record" => "Record".to_string(),
            "JSON" | "object" => "JSON".to_string(),
            "any" | "unknown" | "Any" | "void" => "Any".to_string(),
            other => other.to_string(),
        },
        TsType::Array(inner) => {
            let elem = ts_type_to_wire_type(inner, aliases);
            match elem.as_str() {
                "Image" => "Image[]".to_string(),
                "File" => "File[]".to_string(),
                "Record" => "Record[]".to_string(),
                "Text" => "Text[]".to_string(),
                "Number" => "Number[]".to_string(),
                "Boolean" => "Boolean[]".to_string(),
                "JSON" => "JSON".to_string(),
                "Any" => "Any[]".to_string(),
                other => format!("{}[]", other),
            }
        }
        TsType::Object(_) => "JSON".to_string(),
        TsType::Literal(v) => match v {
            Value::String(_) => "Text".to_string(),
            Value::Number(_) => "Number".to_string(),
            Value::Bool(_) => "Boolean".to_string(),
            _ => "Any".to_string(),
        },
        TsType::Union(items) => {
            let non_null: Vec<&TsType> = items
                .iter()
                .filter(|t| !matches!(t, TsType::Named(n) if n == "null" || n == "undefined") && !matches!(t, TsType::Literal(Value::Null)))
                .collect();
            if non_null.len() == 1 {
                return ts_type_to_wire_type(non_null[0], aliases);
            }
            if !non_null.is_empty() && non_null.iter().all(|t| matches!(t, TsType::Literal(Value::String(_)))) {
                return "Text".to_string();
            }
            if !non_null.is_empty() && non_null.iter().all(|t| matches!(t, TsType::Literal(Value::Number(_)))) {
                return "Number".to_string();
            }
            "Any".to_string()
        }
    }
}

pub fn is_image_type(ty: &TsType, aliases: &HashMap<String, TsType>) -> bool {
    let mut seen = HashSet::new();
    matches!(resolve_alias(ty, aliases, &mut seen), TsType::Named(n) if n == "Image")
}

pub fn is_image_array_type(ty: &TsType, aliases: &HashMap<String, TsType>) -> bool {
    let mut seen = HashSet::new();
    match resolve_alias(ty, aliases, &mut seen) {
        TsType::Array(inner) => is_image_type(inner, aliases),
        TsType::Named(n) if n == "Image[]" => true,
        _ => false,
    }
}

pub fn is_text_type(ty: &TsType, aliases: &HashMap<String, TsType>) -> bool {
    let mut seen = HashSet::new();
    matches!(resolve_alias(ty, aliases, &mut seen), TsType::Named(n) if n == "Text" || n == "string")
}

pub fn is_generic_json_type(ty: &TsType, aliases: &HashMap<String, TsType>) -> bool {
    let mut seen = HashSet::new();
    matches!(resolve_alias(ty, aliases, &mut seen), TsType::Named(n) if n == "JSON" || n == "Record" || n == "object" || n == "any" || n == "Any")
}

pub fn ts_type_to_json_schema(ty: &TsType, aliases: &HashMap<String, TsType>) -> Value {
    let mut seen = HashSet::new();
    ts_type_to_schema_inner(ty, aliases, &mut seen)
}

fn ts_type_to_schema_inner(
    ty: &TsType,
    aliases: &HashMap<String, TsType>,
    seen: &mut HashSet<String>,
) -> Value {
    match ty {
        TsType::Named(name) => {
            if let Some(target) = aliases.get(name) {
                if seen.insert(name.clone()) {
                    let res = ts_type_to_schema_inner(target, aliases, seen);
                    seen.remove(name);
                    return res;
                }
            }
            match name.as_str() {
                "string" | "Text" => json!({ "type": "string" }),
                "number" | "Number" => json!({ "type": "number" }),
                "integer" => json!({ "type": "integer" }),
                "boolean" | "Boolean" => json!({ "type": "boolean" }),
                "null" => json!({ "type": "null" }),
                "object" | "Record" | "JSON" => json!({ "type": "object" }),
                _ => json!({}),
            }
        }
        TsType::Array(inner) => {
            json!({
                "type": "array",
                "items": ts_type_to_schema_inner(inner, aliases, seen)
            })
        }
        TsType::Object(props) => {
            let mut prop_map = Map::new();
            let mut required = Vec::new();
            for p in props {
                prop_map.insert(p.name.clone(), ts_type_to_schema_inner(&p.ty, aliases, seen));
                if !p.optional {
                    required.push(Value::String(p.name.clone()));
                }
            }
            let mut obj = Map::new();
            obj.insert("type".to_string(), Value::String("object".to_string()));
            obj.insert("properties".to_string(), Value::Object(prop_map));
            if !required.is_empty() {
                obj.insert("required".to_string(), Value::Array(required));
            }
            Value::Object(obj)
        }
        TsType::Literal(v) => json!({ "const": v }),
        TsType::Union(items) => {
            if !items.is_empty() && items.iter().all(|t| matches!(t, TsType::Literal(_))) {
                let vals: Vec<Value> = items
                    .iter()
                    .filter_map(|t| match t {
                        TsType::Literal(v) => Some(v.clone()),
                        _ => None,
                    })
                    .collect();
                return json!({ "enum": vals });
            }
            let subs: Vec<Value> = items
                .iter()
                .map(|t| ts_type_to_schema_inner(t, aliases, seen))
                .collect();
            json!({ "anyOf": subs })
        }
    }
}

/// Returns property names if a TS type resolves to an object literal type.
pub fn object_prop_names(ty: &TsType, aliases: &HashMap<String, TsType>) -> Option<Vec<(String, String)>> {
    let mut seen = HashSet::new();
    match resolve_alias(ty, aliases, &mut seen) {
        TsType::Object(props) => Some(
            props
                .iter()
                .map(|p| (p.name.clone(), ts_type_to_wire_type(&p.ty, aliases)))
                .collect(),
        ),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_ts_object_and_union_to_json_schema() {
        let mut aliases = HashMap::new();
        aliases.insert(
            "Status".to_string(),
            TsType::Union(vec![
                TsType::Literal(json!("ok")),
                TsType::Literal(json!("fail")),
            ]),
        );
        let report = TsType::Object(vec![
            TsProp { name: "pass".into(), optional: false, ty: TsType::Named("boolean".into()) },
            TsProp { name: "score".into(), optional: false, ty: TsType::Named("number".into()) },
            TsProp { name: "status".into(), optional: true, ty: TsType::Named("Status".into()) },
            TsProp {
                name: "issues".into(),
                optional: false,
                ty: TsType::Array(Box::new(TsType::Named("string".into()))),
            },
        ]);
        let schema = ts_type_to_json_schema(&report, &aliases);
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["required"], json!(["pass", "score", "issues"]));
        assert_eq!(schema["properties"]["pass"]["type"], "boolean");
        assert_eq!(schema["properties"]["status"]["enum"], json!(["ok", "fail"]));
        assert_eq!(schema["properties"]["issues"]["items"]["type"], "string");
    }
}
