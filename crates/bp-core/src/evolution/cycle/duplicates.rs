//! An optional index of work already tried. Only finalized generations are
//! shared. No contestant learns a current opponent's proposal or grade.
use super::*;
use std::collections::BTreeMap;

#[derive(Default)]
pub(super) struct Index {
    by_source: BTreeMap<String, String>,
    completed: BTreeMap<String, usize>,
}

impl Scope<'_> {
    fn fingerprint(&self, source: &str) -> Result<String, String> {
        let Scope::Blueprint { registry, .. } = self else {
            // The only mutable bytes in a text grant are literal data.
            return Ok(digest(source.as_bytes()));
        };
        let mut doc = crate::script::compile_blueprint_script(source, &registry.specs, false)?;
        doc.comments.clear();
        for sg in &mut doc.subgraphs {
            sg.comments.clear();
        }
        for node in doc
            .nodes
            .iter_mut()
            .chain(doc.subgraphs.iter_mut().flat_map(|g| &mut g.nodes))
        {
            node.x = 0.0;
            node.y = 0.0;
            node.pin_labels = None;
        }
        // Preserve all literal contents, ports, edges, IDs and script bodies.
        let mut normalized = serde_json::to_value(doc).map_err(|e| e.to_string())?;
        normalized.sort_all_objects();
        Ok(digest(normalized.to_string().as_bytes()))
    }
}

#[test]
fn normalized_graph_ignores_layout_and_comments_but_preserves_text() {
    let registry = crate::catalog::create_hydrated_builtin_registry();
    let bp = r#"export default workflow("测试", {outputs:{text:"Text"}},(bp,input)=>{
        const field = bp.text("工作文本",{id:"field",text:"a b"})
        return {text:field.text}
    })"#;
    let scope = Scope::Blueprint {
        seed: Box::new(
            crate::script::compile_blueprint_script(bp, &registry.specs, false).unwrap(),
        ),
        host: None,
        registry: &registry,
        trial_json: false,
        trial_programs: vec![],
        images: Default::default(),
    };
    let key = scope.fingerprint(bp).unwrap();
    let moved = format!("// comment\n{bp}\n// @bp-meta {{\"positions\":{{\"field\":[99,102]}}}}\n");
    assert_eq!(key, scope.fingerprint(&moved).unwrap());
    assert_ne!(key, scope.fingerprint(&bp.replace("a b", "ab")).unwrap());
}

impl Runner<'_> {
    fn candidate_key(&self, source: &str) -> Result<String, String> {
        let hash = digest(source.as_bytes());
        if let Some(key) = self.candidates.lock().unwrap().by_source.get(&hash) {
            return Ok(key.clone());
        }
        let key = self.scope.fingerprint(source)?;
        self.candidates
            .lock()
            .unwrap()
            .by_source
            .insert(hash, key.clone());
        Ok(key)
    }

    pub(super) fn freeze_candidates(&self, task: &Task) -> Result<(), String> {
        if !self.grant.skip_repeated_candidates {
            return Ok(());
        }
        let attempts = task
            .competitions
            .iter()
            .filter(|c| c.state == competition::State::Completed)
            .flat_map(|c| &c.history)
            .flat_map(|g| &g.entries)
            .filter_map(|e| e.trials.first())
            .flat_map(|trial| &trial.attempts);
        for a in attempts {
            let Some(run) = a.run else { continue };
            let folder = self.path(run);
            // Transient worker and evaluator failures should remain retryable.
            if a.score.is_none()
                && !std::fs::read_to_string(folder.join("failure.txt"))
                    .is_ok_and(|s| s.starts_with("严格诊断失败"))
            {
                continue;
            }
            let cached = self
                .candidates
                .lock()
                .unwrap()
                .by_source
                .get(&a.source_digest)
                .cloned();
            let key = if let Some(key) = cached {
                key
            } else {
                let source = super::super::read_source(&folder.join("candidate.bp"))?;
                if digest(source.as_bytes()) != a.source_digest {
                    return Err("历史试跑源码与记录不符".into());
                }
                self.candidate_key(&source)?
            };
            self.candidates
                .lock()
                .unwrap()
                .completed
                .entry(key)
                .or_insert(run);
        }
        Ok(())
    }

    // Only proposal admission calls this. Initial measurements, explicit
    // imports and independent verification never go through this function.
    pub(in crate::evolution) fn check_repetition(
        &self,
        ctrl: &Controller<'_>,
        task: &Task,
        source: &str,
    ) -> Result<(), String> {
        if !self.grant.skip_repeated_candidates {
            return Ok(());
        }
        let key = self.candidate_key(source)?;
        if let Some(run) = self.candidates.lock().unwrap().completed.get(&key) {
            return Err(format!(
                "与已结算的 run-{run:04} 工作拓扑和配置相同，跳过重复试跑"
            ));
        }
        for prior in task
            .versions
            .iter()
            .chain(ctrl.research.iter())
            .filter(|v| v.role == Role::Worker)
        {
            if self.candidate_key(&ctrl.store.read(prior)?)? == key {
                return Err(format!(
                    "与 {} 的工作拓扑和配置相同，跳过重复试跑",
                    prior.id
                ));
            }
        }
        Ok(())
    }
}
