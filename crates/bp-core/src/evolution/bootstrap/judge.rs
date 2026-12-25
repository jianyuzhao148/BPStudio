use super::super::model::{Case, Interface, ResultRow};
use super::review::Rubric;
use super::*;
use crate::engine::{run_blueprint, CancelToken};
use crate::types::PortSpec;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Deserialize, Serialize)]
pub(super) struct Plan {
    #[serde(flatten)]
    pub contract: Interface,
    #[serde(default, rename = "fixedOutputs")]
    pub fixed: Map<String, Value>,
    #[serde(default)]
    pub review: Option<Rubric>,
    pub cases: Vec<Case>,
}
#[derive(Deserialize, Serialize)]
pub(super) struct NewCase {
    pub goal: String,
    pub case: Case,
}

pub(super) fn interface(doc: &BlueprintDoc) -> Interface {
    let ports = |ps: &[PortSpec]| {
        ps.iter()
            .map(|p| (p.id.clone(), p.port_type.clone()))
            .collect()
    };
    Interface {
        inputs: ports(&doc.inputs),
        outputs: ports(&doc.outputs),
    }
}

fn check_ports(ports: &BTreeMap<String, String>, data: &Map<String, Value>) -> Result<(), String> {
    if ports.len() != data.len() || ports.is_empty() {
        return Err("请提供非空且完整的输入、输出，勿增减字段".into());
    }
    for (id, ty) in ports {
        let v = data.get(id).ok_or_else(|| format!("缺少字段 {id}"))?;
        let valid = match ty.as_str() {
            "Number" => v.is_number(),
            "Text" => v.is_string(),
            "Boolean" => v.is_boolean(),
            "JSON" => true,
            "Record" => v.is_object(),
            "Image" | "File" => v.is_object() || v.is_string(),
            other if other.ends_with("[]") => v.is_array(),
            _ => !v.is_null(),
        };
        if id.trim().is_empty() || ty.trim().is_empty() || !valid {
            return Err(format!("字段 {id} 应符合类型 {ty}"));
        }
    }
    Ok(())
}

// Compare content, not a case label, the JSON field order or the spelling of a number.
fn equivalent(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(a, b)| equivalent(a, b))
        }
        (Value::Object(x), Value::Object(y)) => same(x, y),
        _ => a == b,
    }
}
fn same(x: &Map<String, Value>, y: &Map<String, Value>) -> bool {
    x.len() == y.len()
        && x.iter()
            .all(|(k, v)| y.get(k).is_some_and(|b| equivalent(v, b)))
}

fn validate_case(api: &Interface, c: &mut Case, review: Option<&Rubric>) -> Result<(), String> {
    // New goals may fail on the original. Task::decide protects every
    // previously passing case, including ones not marked required.
    c.required = false;
    if c.expect.outputs_contain.is_some() {
        return Err("请给出精确的 outputs".into());
    }
    check_ports(&api.inputs, &c.inputs)?;
    let out = c.expect.outputs.as_ref().ok_or("必须给出 outputs")?;
    if let Some(r) = review {
        if out.contains_key(&r.output)
            || out.keys().any(|k| !api.outputs.contains_key(k))
            || c.expect.ok == Some(false)
            || c.expect.max_failures.unwrap_or(0) != 0
        {
            return Err("不能预设作品或声明失败，只对其他公开字段填写确定的输出断言".into());
        }
        if out.is_empty() {
            return Ok(());
        }
        let ports = api
            .outputs
            .iter()
            .filter(|(k, _)| out.contains_key(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        return check_ports(&ports, out);
    }
    check_ports(&api.outputs, out)
}

fn check_fixed(c: &Case, fixed: &Map<String, Value>) -> Result<(), String> {
    for (id, value) in fixed {
        if !c
            .expect
            .outputs
            .as_ref()
            .and_then(|o| o.get(id))
            .is_some_and(|v| equivalent(v, value))
        {
            return Err(format!("预期值与固定输出 {id} 的约定不符"));
        }
    }
    Ok(())
}

pub(super) struct Contract {
    pub api: Interface,
    pub suite: Suite,
    pub fixed: Map<String, Value>,
    pub review: Option<Rubric>,
}

pub(super) fn planning(input: Value, existing: &Interface, mode: &str) -> Result<Contract, String> {
    let mut p: Plan = serde_json::from_value(input).map_err(|e| e.to_string())?;
    if let Some(r) = &p.review {
        r.validate(&p.contract, mode)?;
        if p.cases.len() != 2 {
            return Err("质量评审需要两个不同的代表性输入".into());
        }
    } else if matches!(mode, "visual" | "interactive") {
        return Err("本次必须生成 review 量表和实际作品输出".into());
    }
    if (!existing.inputs.is_empty() && p.contract.inputs != existing.inputs)
        || (!existing.outputs.is_empty() && p.contract.outputs != existing.outputs)
    {
        return Err("保留原图已声明的所有输入和输出 ID 与类型".into());
    }
    if !(2..=8).contains(&p.cases.len()) {
        return Err("需要 2 至 8 个互异的验收样本".into());
    }
    for i in 0..p.cases.len() {
        validate_case(&p.contract, &mut p.cases[i], p.review.as_ref())?;
        check_fixed(&p.cases[i], &p.fixed)?;
        if p.cases[..i]
            .iter()
            .any(|c| same(&c.inputs, &p.cases[i].inputs))
        {
            return Err("训练输入重复".into());
        }
    }
    if p.review.is_none()
        && p.cases.iter().all(|c| {
            same(
                c.expect.outputs.as_ref().unwrap(),
                p.cases[0].expect.outputs.as_ref().unwrap(),
            )
        })
    {
        return Err("验收无法识别固定答案，请设计能区分不同输出的一组输入".into());
    }
    let suite = Suite {
        file: Some("best.bp".into()),
        cases: p.cases,
    };
    if let Some(r) = &p.review {
        if suite.cases[0].name.trim() == suite.cases[1].name.trim()
            || suite
                .cases
                .iter()
                .any(|c| c.name.trim().is_empty() || c.name.len() > 256)
        {
            return Err("请使用不同的非空样本名称".into());
        }
        r.milestones(&suite.cases).validate()?;
    } else {
        suite.validate()?;
    }
    Ok(Contract {
        api: p.contract,
        suite,
        fixed: p.fixed,
        review: p.review,
    })
}

pub(super) fn new_case(
    input: Value,
    task: &Task,
    fixed: &Map<String, Value>,
    review: Option<&Rubric>,
) -> Result<NewCase, String> {
    let mut t: NewCase = serde_json::from_value(input).map_err(|e| e.to_string())?;
    if t.goal.trim().is_empty() || t.goal.trim() == task.goal.trim() || t.goal.len() > 4096 {
        return Err("需要另一个具体的新需求".into());
    }
    validate_case(&task.interface, &mut t.case, review)?;
    if t.case.name.trim().is_empty() || t.case.name.len() > 256 {
        return Err("需要具体的新样本名称".into());
    }
    check_fixed(&t.case, fixed)?;
    if task
        .suite
        .cases
        .iter()
        .any(|c| same(&c.inputs, &t.case.inputs))
    {
        return Err("换题输入与训练重复，请重新命题".into());
    }
    if review.is_none() {
        Suite {
            file: None,
            cases: vec![t.case.clone()],
        }
        .validate()?;
    }
    Ok(t)
}

#[derive(Serialize)]
pub(super) struct Evidence {
    pub rows: Vec<ResultRow>,
    pub actual: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<Value>,
    #[serde(skip)]
    pub frames: Vec<Vec<u8>>,
}

impl Evidence {
    pub fn passed(&self) -> bool {
        !self.rows.is_empty() && self.rows.iter().all(|r| r.passed)
    }
}

impl Run<'_> {
    pub(super) fn compile(&self, source: &str) -> Result<BlueprintDoc, String> {
        super::super::model::validate_payload(source, "")?;
        crate::script::compile_blueprint_script(source, &self.rt.registry.specs, false)
    }

    pub(super) fn layout(&self, source: &str) -> Result<String, String> {
        let mut doc = self.compile(source)?;
        let specs = &self.rt.registry.specs;
        crate::layout::apply_auto_layout(&mut doc.nodes, &doc.edges, specs);
        for s in &mut doc.subgraphs {
            crate::layout::apply_auto_layout(&mut s.nodes, &s.edges, specs)
        }
        Ok(crate::script::patch_blueprint_meta(source, &doc))
    }

    // Only explicit native trials use the host environment. No worker gets
    // researcher services, memories, Pin outputs or the planning conversation.
    async fn execute(
        &self,
        task: &Task,
        source: &str,
        doc: &BlueprintDoc,
        case: &Case,
        dir: &Path,
    ) -> Result<Map<String, Value>, String> {
        if !self.native {
            let mut session = Session {
                results: None,
                host: None,
                task,
                agents: Catalog::new(),
                calls: 0,
                retries: 0,
                fixed_nodes: false,
            };
            let job = Job::Replay {
                source: source.into(),
                inputs: case.inputs.clone(),
            };
            let outcome = tokio::select! {
                biased;
                _ = self.rt.stop.cancelled()=>return Err("已取消".into()),
                result=session.execute(job,dir)=>result?
            };
            return match outcome {
                Outcome::Outputs(v) => Ok(v),
                Outcome::Rejected(_, err) => Err(err),
                _ => Err("试跑输出无效".into()),
            };
        }
        let mut registry = (*self.rt.registry).clone();
        ResearcherRuntime::bind_budget(&mut registry, self.calls.clone(), MAX_REQUESTS - 1, false);
        let cancel = CancelToken::new();
        let opts = self
            .rt
            .options(dir.to_owned(), case.inputs.clone(), cancel.clone());
        let result = self
            .wait(
                cancel,
                Box::pin(run_blueprint(doc, Arc::new(registry), opts)),
                600,
            )
            .await?;
        if let Some(f) = result.failures.first() {
            return Err(format!("执行失败：{f}"));
        }
        Ok(result.workflow_outputs)
    }

    pub(super) fn check_mode(&self, doc: &BlueprintDoc) -> Result<(), String> {
        if !self.native {
            let reg = crate::catalog::create_hydrated_builtin_registry();
            if !doc.plugins.is_empty()
                || doc
                    .nodes
                    .iter()
                    .chain(doc.subgraphs.iter().flat_map(|s| s.nodes.iter()))
                    .any(|n| !super::super::isolated::allowed(n, &reg))
            {
                return Err("隔离评测只允许内置纯计算和 JavaScript。文件、模型、插件及核查节点需选择本机评测。".into());
            }
        }
        Ok(())
    }

    pub(super) async fn measure(
        &self,
        task: &Task,
        source: &str,
        api: &Interface,
        cases: &[Case],
        label: &str,
        review: Option<&Rubric>,
        goal: &str,
    ) -> Result<Evidence, String> {
        let doc = self.compile(source)?;
        if interface(&doc) != *api {
            return Err("草稿与固定接口不一致，请严格遵循输入、输出 ID 和类型".into());
        }
        if doc.demo == Some(true) || !doc.nodes.iter().any(|n| n.type_id == "flow.start") {
            return Err("正式评测需要非演示蓝图和手动入口".into());
        }
        self.check_mode(&doc)?;
        let mut result = Evidence {
            rows: vec![],
            actual: vec![],
            review: None,
            frames: vec![],
        };
        for (i, c) in cases.iter().enumerate() {
            self.check()?;
            let dir = self.dir.join(format!("{label}-{}", i + 1));
            fs::create_dir(&dir).map_err(io)?;
            if let Some(issue) = crate::diagnostics::diagnose_document_with_source(
                &doc,
                &self.rt.registry.specs,
                Some(&dir),
                None,
            )
            .iter()
            .find(|x| x.severity == "error" || !self.native)
            {
                return Err(format!("诊断未通过：{}", issue.message));
            }
            fs::write(dir.join("trial.bp"), source).map_err(io)?;
            let observed = self.execute(task, source, &doc, c, &dir).await;
            self.check()?;
            let (actual, errors) = match observed {
                Ok(out) => {
                    let errors = crate::test_outputs::check(&out, c.expect.outputs.as_ref(), None);
                    (Value::Object(out), errors)
                }
                Err(err) => (Value::Null, vec![err]),
            };
            result.actual.push(actual);
            result.rows.push(ResultRow {
                name: c.name.clone(),
                passed: errors.is_empty(),
                errors: errors
                    .into_iter()
                    .map(|s| s.chars().take(1024).collect())
                    .collect(),
            });
        }
        if let Some(r) = review {
            self.review(goal, r, cases, label, &mut result).await?;
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn example() -> Value {
        json!({"inputs":{"x":"Number"},"outputs":{"y":"Number"},"cases":[
            {"name":"a","inputs":{"x":2},"expect":{"outputs":{"y":3}}},
            {"name":"b","inputs":{"x":4},"expect":{"outputs":{"y":5}}}
        ]})
    }
    #[test]
    fn keeps_fixed_fields_in_the_contract_without_disclosing_computed_answers() {
        let mut v = example();
        v["outputs"]["tag"] = json!("Text");
        v["fixedOutputs"] = json!({"tag":"Studio-A"});
        for c in v["cases"].as_array_mut().unwrap() {
            c["expect"]["outputs"]["tag"] = json!("Studio-A");
        }
        let Contract { suite, fixed, .. } =
            planning(v.clone(), &Interface::default(), "auto").unwrap();
        assert_eq!(json!(fixed), json!({"tag":"Studio-A"}));
        let mut wrong = suite.cases[0].clone();
        wrong
            .expect
            .outputs
            .as_mut()
            .unwrap()
            .insert("tag".into(), json!("invented"));
        assert!(check_fixed(&wrong, &fixed).is_err());
        v["fixedOutputs"]["y"] = json!(3);
        assert!(planning(v, &Interface::default(), "auto").is_err());
    }

    #[test]
    fn visual_contract_requires_observable_dimensions_and_distinct_inputs() {
        let mut v = example();
        v["outputs"] = json!({"art":"Text"});
        for row in v["cases"].as_array_mut().unwrap() {
            row["expect"]["outputs"] = json!({});
        }
        v["review"] = json!({"format":"html","output":"art","criteria":["clarity","theme","contrast"],"actions":[]});
        let check = |v: &Value, mode| planning(v.clone(), &Interface::default(), mode).is_ok();
        assert!(check(&v, "visual"));
        assert!(!check(&v, "exact"));
        assert!(!check(&example(), "visual"));
        assert!(!check(&v, "interactive"));
        v["review"]["interactive"] = json!(true);
        v["review"]["actions"] = json!([{"kind":"wait","ms":250},{"kind":"wait","ms":200}]);
        assert!(!check(&v, "interactive"));
        v["review"]["actions"] =
            json!([{"kind":"click","x":20,"y":20},{"kind":"key","key":"Enter"}]);
        assert!(check(&v, "interactive"));
        v["cases"][0]["expect"]["outputs"] = json!({"art":"looks great"});
        assert!(!check(&v, "interactive"));
        v["cases"][0]["expect"]["outputs"] = json!({});
        v["review"]["actions"][0]["x"] = json!(960);
        assert!(!check(&v, "interactive"));
    }

    #[test]
    fn rejects_duplicate_and_vacuous_criteria() {
        for path in ["/cases/1/inputs/x", "/cases/1/expect/outputs/y"] {
            let mut v = example();
            *v.pointer_mut(path).unwrap() = if path.contains("inputs") {
                json!(2.0)
            } else {
                json!(3)
            };
            assert!(planning(v, &Interface::default(), "auto").is_err());
        }
        assert!(planning(example(), &Interface::default(), "auto").is_ok());
    }
}
