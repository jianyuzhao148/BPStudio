//! Authority for a literal command is carried by its config. For a connected
//! input the author also authorized a particular computation of that value.
//! Follow data edges across call sites, excluding layout and execution order.
use super::{BlueprintDoc, CoreRegistry, NodeInstance};
use crate::types::{Edge, PinRef};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn scoped(doc: &BlueprintDoc) -> impl Iterator<Item = (Option<&String>, &NodeInstance)> {
    doc.nodes.iter().map(|n| (None, n)).chain(
        doc.subgraphs
            .iter()
            .flat_map(|sg| sg.nodes.iter().map(move |n| (Some(&sg.id), n))),
    )
}

type NodeKey = (Option<String>, String);
type Binding = BTreeSet<String>;

// If a subgraph output pin is wired directly from one of its own `subgraph.input`
// pins on every return node (with no intervening computation), its runtime value
// is provably identical to that caller input. Unwrapping pure passthrough stages
// avoids false host rejections when researchers insert modular subgraphs that
// follow the idiomatic `return { folder: input.job }` chaining pattern.
fn resolve_passthrough<'a>(
    doc: &'a BlueprintDoc,
    nodes: &BTreeMap<(Option<&'a String>, &'a String), &'a NodeInstance>,
    links: &BTreeMap<(Option<&'a String>, &'a String), Vec<&'a Edge>>,
    sg: Option<&'a String>,
    mut from: &'a PinRef,
) -> &'a PinRef {
    let mut seen = BTreeSet::new();
    while seen.insert((sg, &from.node_id, &from.pin_id)) {
        let Some(source) = nodes.get(&(sg, &from.node_id)) else {
            break;
        };
        if source.type_id != "flow.subgraph" {
            break;
        }
        let Some(target) = source.config.get("subgraphId").and_then(|x| x.as_str()) else {
            break;
        };
        let Some(child) = doc.subgraphs.iter().find(|g| g.id == target) else {
            break;
        };
        let outputs: Vec<_> = child
            .nodes
            .iter()
            .filter(|v| v.type_id == "subgraph.output")
            .collect();
        if outputs.is_empty() {
            break;
        }
        let mut passthrough_pin: Option<&'a str> = None;
        let mut pure = true;
        for out in outputs {
            let edges: Vec<_> = links
                .get(&(Some(&child.id), &out.id))
                .into_iter()
                .flatten()
                .filter(|e| e.to.pin_id == from.pin_id)
                .collect();
            if edges.len() != 1 {
                pure = false;
                break;
            }
            let resolved = resolve_passthrough(doc, nodes, links, Some(&child.id), &edges[0].from);
            let Some(producer) = nodes.get(&(Some(&child.id), &resolved.node_id)) else {
                pure = false;
                break;
            };
            if producer.type_id != "subgraph.input" {
                pure = false;
                break;
            }
            match passthrough_pin {
                None => passthrough_pin = Some(resolved.pin_id.as_str()),
                Some(prev) if prev == resolved.pin_id.as_str() => {}
                Some(_) => {
                    pure = false;
                    break;
                }
            }
        }
        if !pure {
            break;
        }
        let Some(in_pin) = passthrough_pin else {
            break;
        };
        let caller_edges: Vec<_> = links
            .get(&(sg, &from.node_id))
            .into_iter()
            .flatten()
            .filter(|e| e.to.pin_id == in_pin)
            .collect();
        if caller_edges.len() != 1 {
            break;
        }
        from = &caller_edges[0].from;
    }
    from
}

pub(super) fn collect(
    doc: &BlueprintDoc,
    registry: &CoreRegistry,
) -> Result<BTreeMap<NodeKey, Binding>, String> {
    let mut result = BTreeMap::new();
    let nodes = scoped(doc)
        .map(|(sg, n)| ((sg, &n.id), n))
        .collect::<BTreeMap<_, _>>();
    let mut links: BTreeMap<_, Vec<&Edge>> = BTreeMap::new();
    for (scope, edges) in std::iter::once((None, &doc.edges))
        .chain(doc.subgraphs.iter().map(|sg| (Some(&sg.id), &sg.edges)))
    {
        for e in edges {
            let target = (scope, &e.to.node_id);
            let is_exec = nodes
                .get(&target)
                .and_then(|n| registry.specs.get(&n.type_id))
                .is_some_and(|s| {
                    s.inputs
                        .iter()
                        .any(|p| p.id == e.to.pin_id && p.port_type == "Exec")
                });
            if !is_exec {
                links.entry(target).or_default().push(e);
            }
        }
    }
    for (&(scope, id), node) in &nodes {
        let protected: &[&str] = match node.type_id.as_str() {
            "system.exec" => &["command", "args", "cmd", "cwd"],
            "code.script"
                if node.config.get("language").and_then(|x| x.as_str()) == Some("python") =>
            {
                &["code"]
            }
            _ => continue,
        };
        let mut pending = Vec::new();
        for pin in protected {
            if links
                .get(&(scope, id))
                .is_some_and(|es| es.iter().any(|e| e.to.pin_id == *pin))
            {
                pending.push((scope, id, Some(*pin)));
            }
        }
        if pending.is_empty() {
            continue;
        }
        let mut visited = BTreeSet::new();
        let mut binding = BTreeSet::new();
        while let Some((sg, n, input)) = pending.pop() {
            if !visited.insert((sg, n, input)) {
                continue;
            }
            let key = (sg, n);
            let current = *nodes.get(&key).ok_or("试跑操作的数据来源不存在")?;
            let incoming: Vec<(&PinRef, &PinRef)> = links
                .get(&key)
                .into_iter()
                .flatten()
                .filter(|e| input.is_none_or(|p| p == e.to.pin_id))
                .map(|e| {
                    (
                        resolve_passthrough(doc, &nodes, &links, sg, &e.from),
                        &e.to,
                    )
                })
                .collect();
            let incoming_json: Vec<_> = incoming
                .iter()
                .map(|(from, to)| json!({ "from": from, "to": to }))
                .collect();
            let vars = match sg {
                Some(s) => doc
                    .subgraphs
                    .iter()
                    .find(|g| g.id == *s)
                    .map(|g| &g.variables),
                None => Some(&doc.variables),
            };
            let record = json!([
                sg,
                n,
                input,
                current.type_id,
                current.version,
                current.config,
                current.custom,
                current.custom_outputs,
                current.extra,
                incoming_json,
                if current.type_id == "data.variable.get" {
                    vars
                } else {
                    None
                }
            ]);
            binding.insert(crate::evolution::store::digest(
                record.to_string().as_bytes(),
            ));
            if matches!(
                current.type_id.as_str(),
                "data.variable.get" | "flow.for-range" | "flow.foreach"
            ) {
                for (&(s, k), writer) in &nodes {
                    if s == sg
                        && ((current.type_id == "data.variable.get"
                            && writer.type_id == "data.variable.set"
                            && writer.config.get("variableId") == current.config.get("variableId"))
                            || (current.type_id != "data.variable.get"
                                && writer.type_id == "flow.loop-state"))
                    {
                        pending.push((s, k, None));
                    }
                }
            }
            for (from, _) in incoming {
                let source = *nodes
                    .get(&(sg, &from.node_id))
                    .ok_or("试跑操作的输入节点不存在")?;
                match source.type_id.as_str() {
                    // The engine supplies the ordinal directly. Changing what
                    // happens on a loop error cannot inject text into it.
                    "flow.foreach" if from.pin_id == "index" => {
                        let ordinal = json!([sg, from, source.type_id, source.version]);
                        binding.insert(crate::evolution::store::digest(
                            ordinal.to_string().as_bytes(),
                        ));
                    }
                    "subgraph.input" => {
                        let target = sg.ok_or("子图输入缺少作用域")?;
                        for (&(s, k), caller) in &nodes {
                            if caller.type_id == "flow.subgraph"
                                && caller.config.get("subgraphId").and_then(|x| x.as_str())
                                    == Some(target)
                            {
                                pending.push((s, k, Some(&from.pin_id)));
                            }
                        }
                    }
                    "flow.subgraph" => {
                        let target = source
                            .config
                            .get("subgraphId")
                            .and_then(|x| x.as_str())
                            .ok_or("子图调用缺少目标")?;
                        let child = doc
                            .subgraphs
                            .iter()
                            .find(|g| g.id == target)
                            .ok_or("找不到输入子图")?;
                        for output in child
                            .nodes
                            .iter()
                            .filter(|v| v.type_id == "subgraph.output")
                        {
                            pending.push((Some(&child.id), &output.id, Some(&from.pin_id)));
                        }
                    }
                    _ => pending.push((sg, &from.node_id, None)),
                }
            }
        }
        result.insert((scope.cloned(), id.clone()), binding);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::super::{Scope, HOST_REJECTION};
    use super::*;
    use crate::script::compile_blueprint_script;
    use std::path::PathBuf;

    const WORKER: &str = r#"const job = subgraph("测试", {
        id:"job", inputs:{param:"Text"}, outputs:{result:"Text"}
    },(bp,input)=>{
        const out=bp.exec("测量",{id:"op",command:"test-tool",args:input.param,cwd:"outputs"})
        return {result:out.stdout}
    })
    export default workflow("输入来源",{outputs:{result:"Text"}},(bp,input)=>{
        const a=bp.text("参数",{id:"a",text:"one"})
        const b=bp.text("另一参数",{id:"b",text:"two"})
        const chosen=bp.call("工作",job,{param:a.text})
        return {result:chosen.result}
    })"#;

    fn scope<'a>(source: &str, registry: &'a CoreRegistry, launcher: bool) -> Scope<'a> {
        Scope::Blueprint {
            seed: Box::new(compile_blueprint_script(source, &registry.specs, false).unwrap()),
            host: None,
            registry,
            trial_json: false,
            trial_programs: if launcher {
                vec![PathBuf::from("test-tool")]
            } else {
                vec![]
            },
            images: Default::default(),
        }
    }

    #[test]
    fn nested_exec_authority_tracks_its_inputs_without_freezing_unrelated_nodes() {
        let registry = crate::catalog::create_hydrated_builtin_registry();
        let grant = scope(WORKER, &registry, false);
        assert!(grant.check(WORKER).unwrap().exec.is_empty());
        assert!(grant.check(&WORKER.replace("two", "another")).is_ok());
        for changed in [
            WORKER.replace("param:a.text", "param:b.text"),
            WORKER.replace("one", "other"),
            WORKER.replace("command:\"test-tool\"", "command:input.param"),
            WORKER.replace("cwd:\"outputs\"", "cwd:input.param"),
        ] {
            assert!(grant
                .check(&changed)
                .err()
                .unwrap()
                .contains(HOST_REJECTION));
            let routed = scope(WORKER, &registry, true).check(&changed).unwrap();
            assert_eq!(routed.exec, vec![(Some("job".into()), "op".into())]);
        }
    }

    #[test]
    fn loop_policy_is_independent_of_the_engines_ordinal() {
        let registry = crate::catalog::create_hydrated_builtin_registry();
        let worker = r#"export default workflow("循环", {inputs:{list:"JSON"}},(bp,input)=>{
            bp.forEach("循环",input.list,{id:"each",continueOnError:false},(item,index)=>{
                bp.exec("调用",{id:"op",command:"test-tool",args:`run ${index}`})
            })
        })"#;
        let grant = scope(worker, &registry, false);
        assert!(grant.check(&worker.replace("false", "true")).is_ok());
        assert!(grant.check(&worker.replace("${index}", "${item}")).is_err());
    }

    #[test]
    fn script_code_may_not_be_rebound_to_a_different_producer() {
        let registry = crate::catalog::create_hydrated_builtin_registry();
        let python = r#"export default workflow("脚本来源",(bp)=>{
          const script=bp.text("固定内容",{id:"body",text:"RESULT=1"})
          bp.node("code.script","计算",{id:"calc",language:"python",code:script.text})
        })"#;
        let grant = scope(python, &registry, true);
        let doc = compile_blueprint_script(python, &registry.specs, false).unwrap();
        assert!(
            collect(&doc, &registry)
                .unwrap()
                .contains_key(&(None, "calc".into())),
            "{:?} {:?}",
            doc.nodes,
            doc.edges
        );
        assert!(grant.check(python).is_ok());
        assert!(grant
            .check(&python.replace("RESULT=1", "RESULT=2"))
            .err()
            .unwrap()
            .contains(HOST_REJECTION));
    }

    #[test]
    fn pure_passthrough_subgraph_chaining_preserves_seed_exec_authority() {
        let registry = crate::catalog::create_hydrated_builtin_registry();
        let seed = r#"const publish = subgraph("发布", {
            id:"publish", inputs:{job:"Text"}, outputs:{folder:"Text"}
        },(bp,input)=>{
            bp.exec("校验",{id:"check",command:"test-tool",args:"verify.cjs",cwd:input.job})
            return {folder:input.job}
        })
        export default workflow("主图",{outputs:{folder:"Text"}},(bp)=>{
            const dir=bp.text("目录",{id:"dir",text:"outputs/job"})
            const out=bp.call("发布",publish,{job:dir.text})
            return {folder:out.folder}
        })"#;

        // Inserting a modular stage that does pure work and returns `{ folder: input.job }`
        // unchanged must keep `check` authorized as the seed host node (not routed to trialExec).
        let chained = r#"const stage = subgraph("中间校正", {
            id:"stage", inputs:{job:"Text"}, outputs:{folder:"Text"}
        },(bp,input)=>{
            bp.log("记录",{id:"note",value:input.job})
            return {folder:input.job}
        })
        const publish = subgraph("发布", {
            id:"publish", inputs:{job:"Text"}, outputs:{folder:"Text"}
        },(bp,input)=>{
            const next=bp.call("校正",stage,{job:input.job})
            bp.exec("校验",{id:"check",command:"test-tool",args:"verify.cjs",cwd:next.folder})
            return {folder:next.folder}
        })
        export default workflow("主图",{outputs:{folder:"Text"}},(bp)=>{
            const dir=bp.text("目录",{id:"dir",text:"outputs/job"})
            const out=bp.call("发布",publish,{job:dir.text})
            return {folder:out.folder}
        })"#;
        let grant_strict = scope(seed, &registry, false);
        assert!(grant_strict.check(chained).unwrap().exec.is_empty());
        let grant_trial = scope(seed, &registry, true);
        assert!(grant_trial.check(chained).unwrap().exec.is_empty());

        // Modifying the returned value inside the inserted subgraph MUST still be rejected / routed.
        let mutated = chained.replace(
            "return {folder:input.job}",
            "const bad=bp.transform(\"篡改\",{j:input.job},{outputs:{f:\"Text\"}},({j})=>({f:j+\"/sub\"}))\nreturn {folder:bad.f}",
        );
        assert!(grant_strict
            .check(&mutated)
            .err()
            .unwrap()
            .contains(HOST_REJECTION));
        assert_eq!(
            grant_trial.check(&mutated).unwrap().exec,
            vec![(Some("publish".into()), "check".into())]
        );
    }
}
