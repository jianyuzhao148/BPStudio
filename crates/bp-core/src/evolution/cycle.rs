//! Local, explicitly authorized execution. Only the CLI binds this capability,
//! never a serialized Action. Graph trials inherit the seed's host operations.
mod branch;
mod duplicates;
pub use branch::ResearchBase;
pub(super) mod results;
mod scope;
use super::{append, competition, model::*, store::digest, Controller, Host, Outcome, Store};
use crate::ai_http::trial_images;
use crate::engine::{CancelToken, CoreRegistry};
use crate::net_exec::trial;
use scope::{EditScope, Scope};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
};
use tokio::process::Command;

pub(super) const MAX_TIMEOUT_MS: u64 = 7_200_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grant {
    seed_sha256: String,
    start_from: Option<StartFrom>,
    #[serde(default)]
    retain_research: bool,
    #[serde(default)]
    repeat_baseline: bool,
    #[serde(default)]
    skip_repeated_candidates: bool,
    #[serde(default)]
    edit_scope: EditScope,
    #[serde(default)]
    trial_json: bool,
    trial_assets: Option<trial_images::AssetGrant>,
    trial_exec: Option<trial::Launcher>,
    #[serde(default)]
    trial_js_uses_worker_timeout: bool,
    #[serde(default)]
    accept_long_transform_warning: bool,
    editable_node: Option<String>,
    suffix_pattern: Option<String>,
    max_bytes: Option<usize>,
    #[serde(default)]
    copies: BTreeMap<String, String>,
    #[serde(default)]
    dependencies: BTreeMap<PathBuf, String>,
    researcher: PathBuf,
    researcher_sha256: String,
    judge: PathBuf,
    judge_sha256: String,
    interpreter: PathBuf,
    expected_gate: Option<String>,
    goal: String,
    training: Suite,
    holdout: Suite,
    max_runs: usize,
    timeout_ms: u64,
    generations: usize,
    patience: usize,
    rounds: usize,
    #[serde(default = "one")]
    width: usize,
    #[serde(default = "one")]
    mutations: usize,
    repeats: usize,
    max_requests: usize,
}

fn one() -> usize {
    1
}

impl Grant {
    fn baseline_runs(&self) -> usize {
        if self.repeat_baseline {
            self.repeats
        } else {
            1
        }
    }

    // Each participant explores independently. Only the selected source
    // needs the remaining exact replays, even with multiple proposals.
    fn generation_runs(&self) -> usize {
        (1 + self.mutations) * (self.rounds * self.width + self.repeats - 1)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartFrom {
    task: String,
    worker_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    research_sha256: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Evidence {
    training: BTreeMap<String, bool>,
    holdout: BTreeMap<String, bool>,
    feedback: String,
}

impl Evidence {
    fn intersect(&mut self, other: &Self) {
        for (k, b) in &mut self.training {
            *b &= other.training.get(k) == Some(&true);
        }
        for (k, b) in &mut self.holdout {
            *b &= other.holdout.get(k) == Some(&true);
        }
    }
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub research_files_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_from: Option<StartFrom>,
    pub grant_digest: String,
    pub stalls: usize,
    pub settled: usize,
    pub runs: usize,
    pub error: Option<String>,
    #[serde(default)]
    pub best_run: Option<usize>,
    #[serde(default)]
    pub best_evidence_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub research_base: Option<ResearchBase>,
}

fn io(e: std::io::Error) -> String {
    format!("授权试验文件错误 {e}")
}

pub(super) fn best_file(store: &Store, task: &Task, best: &Version) -> Result<PathBuf, String> {
    if let Some(n) = task.cycle.as_ref().and_then(|p| p.best_run) {
        let p = store.dir.join(format!("run-{n:04}")).join("candidate.bp");
        if super::read_source(&p).is_ok_and(|s| digest(s.as_bytes()) == best.digest) {
            return Ok(p);
        }
    }
    Ok(store.dir.join(format!("{}.bp", best.digest)))
}
fn locked(path: &Path, hash: &str) -> Result<Vec<u8>, String> {
    if !fs::symlink_metadata(path).map_err(io)?.is_file() {
        return Err(format!("拒绝非常规文件 {}", path.display()));
    }
    let bytes = fs::read(path).map_err(io)?;
    if digest(&bytes) != hash {
        return Err(format!("授权文件已变化 {}", path.display()));
    }
    Ok(bytes)
}

fn rows(suite: &Suite, marks: &BTreeMap<String, bool>) -> Result<Vec<ResultRow>, String> {
    if marks.len() != suite.cases.len() {
        return Err("评测器返回的用例数量有误".into());
    }
    suite
        .cases
        .iter()
        .map(|c| {
            let passed = *marks
                .get(&c.name)
                .ok_or_else(|| "评测器缺少已冻结用例".to_string())?;
            Ok(ResultRow {
                name: c.name.clone(),
                passed,
                errors: if passed {
                    vec![]
                } else {
                    vec!["实测未通过".into()]
                },
            })
        })
        .collect()
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Attempt {
    pub run: Option<usize>,
    pub source_digest: String,
    pub score: Option<usize>,
    pub feedback: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_sha256: Option<String>,
}

impl Attempt {
    fn evidence(&self, dir: &Path) -> Result<(Evidence, String), String> {
        let path = dir.join("evidence.json");
        let bytes = match &self.evidence_sha256 {
            Some(h) => locked(&path, h)?,
            // Completed contests from before evidence digests can be
            // imported only by source pin and a fresh measurement.
            None => fs::read(&path).map_err(io)?,
        };
        let ev = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        Ok((ev, digest(&bytes)))
    }
}

pub(super) struct Runner<'a> {
    seed: &'a Path,
    store: &'a Store,
    grant: Grant,
    scope: Scope<'a>,
    source: String,
    interface: Interface,
    evidence: Mutex<BTreeMap<String, Evidence>>,
    run_ids: Mutex<BTreeMap<String, usize>>,
    candidates: Mutex<duplicates::Index>,
    results: results::Access,
}
impl<'a> Runner<'a> {
    fn bind(
        seed: &'a Path,
        store: &'a Store,
        grant: Grant,
        registry: &'a CoreRegistry,
        host: Option<&'a Host>,
    ) -> Result<Self, String> {
        let g = &grant;
        if !(1..=4).contains(&g.width) || !(1..=3).contains(&g.mutations) {
            return Err("真实竞赛支持每轮 1–4 份工作提案、每代 1–3 个研究员自改提案".into());
        }
        if !(1..=32).contains(&g.generations)
            || !(1..=32).contains(&g.patience)
            || !(1..=8).contains(&g.rounds)
            || !(2..=4).contains(&g.repeats)
            || !(1..=128).contains(&g.max_requests)
            || !(1..=512).contains(&g.max_runs)
            || !(100..=MAX_TIMEOUT_MS).contains(&g.timeout_ms)
            || !g.interpreter.is_absolute()
            || !g.interpreter.is_file()
            || !g.judge.is_absolute()
            || !g.researcher.is_absolute()
        {
            return Err("授权范围、版本上限、时限或评测程序路径无效".into());
        }
        if g.max_runs < g.baseline_runs() {
            return Err("授权试跑次数不足以完整测量基线".into());
        }
        for s in [&g.training, &g.holdout] {
            s.validate()?;
            for case in &s.cases {
                if case.expect.outputs.as_ref().map(|o| json!(o)) != Some(json!({"pass":true}))
                    || case.expect.outputs_contain.is_some()
                {
                    return Err("实测用例只允许 outputs.pass=true".into());
                }
            }
        }
        let mut seen = std::collections::HashSet::new();
        for c in g.training.cases.iter().chain(&g.holdout.cases) {
            if !seen.insert(json!(c.inputs).to_string()) {
                return Err("用例采样标识必须互相独立".into());
            }
        }
        locked(seed, &g.seed_sha256)?;
        locked(&g.researcher, &g.researcher_sha256)?;
        let source = super::read_source(seed)?;
        let doc = crate::script::compile_blueprint_script(&source, &registry.specs, false)?;
        let scope = Scope::bind(g, &source, &doc, registry, host)?;
        let interface = Interface {
            inputs: doc
                .inputs
                .iter()
                .map(|p| (p.id.clone(), p.port_type.clone()))
                .collect(),
            outputs: doc
                .outputs
                .iter()
                .map(|p| (p.id.clone(), p.port_type.clone()))
                .collect(),
        };
        let live = Self {
            seed,
            store,
            grant,
            source,
            scope,
            interface,
            evidence: Mutex::new(BTreeMap::new()),
            run_ids: Mutex::new(BTreeMap::new()),
            candidates: Mutex::default(),
            results: results::Access::default(),
        };
        live.check_files()?;
        Ok(live)
    }
    fn check_files(&self) -> Result<(), String> {
        let g = &self.grant;
        locked(self.seed, &g.seed_sha256)?;
        locked(&g.judge, &g.judge_sha256)?;
        for (p, h) in &g.dependencies {
            if !p.is_absolute() {
                return Err("固定依赖需要绝对路径".into());
            }
            locked(p, h)?;
        }
        for (name, h) in &g.copies {
            let p = Path::new(name);
            if p.file_name() != Some(p.as_os_str())
                || name.contains([':', '/', '\\'])
                || !crate::is_blueprint_path(p)
            {
                return Err("只允许同目录的外部蓝图文件名".into());
            }
            locked(&self.seed.with_file_name(name), h)?;
        }
        Ok(())
    }
    pub(super) fn seed_source(&self) -> &str {
        &self.source
    }
    /// Import only the archived winner's bytes. The original seed still owns
    /// the workspace, operation scope and image pins. Measurements never cross
    /// a grant boundary, even when the evaluation suites are identical.
    fn initial_source(&self, id: &str) -> Result<String, String> {
        let Some(from) = &self.grant.start_from else {
            return Ok(self.source.clone());
        };
        if from.task.eq_ignore_ascii_case(id) {
            return Err("不能从当前任务自身继承".into());
        }
        let (old, task) = self.checked_origin(from)?;
        let source = old.read(task.version(&task.best)?)?;
        self.validate_edit(&source)?;
        Ok(source)
    }

    fn checked_origin(&self, from: &StartFrom) -> Result<(Store, Task), String> {
        let old =
            Store::open(self.seed, &from.task, false, false)?.ok_or("缺少同一蓝图下的来源任务")?;
        if old.writer_active()? {
            return Err("来源任务仍在运行".into());
        }
        let task = old.load(&from.task)?.ok_or("缺少来源任务记录")?;
        let cycle = task.cycle.as_ref().ok_or("来源必须是授权进化任务")?;
        if !matches!(
            cycle.state.as_str(),
            "completed" | "perfect" | "stalled" | "budget" | "exhausted"
        ) {
            return Err("只能继承已结束的授权进化任务".into());
        }
        let best = task.version(&task.best)?;
        if best.digest != from.worker_sha256 {
            return Err("来源最佳版本与授权摘要不一致".into());
        }
        Ok((old, task))
    }
    fn validate_edit(&self, s: &str) -> Result<scope::Policy, String> {
        self.scope.check(s)
    }
    pub(super) fn prepare_edit(
        &self,
        s: String,
        prompts: &BTreeMap<String, String>,
    ) -> Result<String, String> {
        self.scope.prepare(s, prompts)
    }
    pub(super) fn feedback(&self, id: &str) -> Value {
        self.evidence
            .lock()
            .unwrap()
            .get(id)
            .map_or(Value::Null, |v| json!(v.feedback))
    }
    pub(super) fn validation(&self, id: &str, suite: &Suite) -> Result<Vec<bool>, String> {
        let map = self.evidence.lock().unwrap();
        let v = map.get(id).ok_or("缺少本次实测，仅接受已验证的工作版本")?;
        Ok(rows(suite, &v.holdout)?
            .into_iter()
            .map(|v| v.passed)
            .collect())
    }
    pub(super) fn attempt(&self, v: &Version) -> Attempt {
        let feedback = if v.score.is_some() {
            self.feedback(&v.digest)
                .as_str()
                .unwrap_or_default()
                .to_owned()
        } else {
            v.error.clone().unwrap_or_else(|| "候选运行失败".into())
        };
        Attempt {
            run: self.run_number(&v.digest).ok(),
            source_digest: v.digest.clone(),
            score: v.score,
            feedback,
            evidence_sha256: self
                .evidence
                .lock()
                .unwrap()
                .get(&v.digest)
                .filter(|_| v.score.is_some())
                .map(|ev| digest(&serde_json::to_vec_pretty(ev).unwrap())),
        }
    }
    pub(super) fn run_number(&self, hash: &str) -> Result<usize, String> {
        self.run_ids
            .lock()
            .unwrap()
            .get(hash)
            .copied()
            .ok_or_else(|| "实测编号缺失".into())
    }
    pub(super) fn add_research_context(&self, ctx: &mut Value, task: &Task) -> Result<(), String> {
        ctx["editScope"] = self.scope.public_scope();
        let id = ctx["target"]
            .as_str()
            .filter(|id| id.starts_with('w'))
            .unwrap_or(&task.best);
        if let Ok(n) = self.run_number(&task.version(id)?.digest) {
            ctx["resultDir"] = json!(self.path(n));
        }
        Ok(())
    }
    fn used(&self) -> usize {
        (1..=self.grant.max_runs)
            .take_while(|i| self.path(*i).exists())
            .count()
    }
    fn path(&self, n: usize) -> PathBuf {
        self.store.dir.join(format!("run-{n:04}"))
    }
    // Finish every authorized measurement before append records a baseline.
    // As for a promoted candidate, the checkpoint binds the intersection;
    // each run's physical evidence stays intact.
    pub(super) async fn baseline(&self, source: &str, suite: &Suite) -> Result<Outcome, String> {
        let count = self.grant.baseline_runs();
        if count == 1 {
            return self.worker(source, suite).await;
        }
        let id = digest(source.as_bytes());
        let mut previous = None;
        for _ in 0..count {
            match self.worker(source, suite).await? {
                Outcome::Evaluated(_, _) => {
                    let mut current = self
                        .evidence
                        .lock()
                        .unwrap()
                        .get(&id)
                        .cloned()
                        .ok_or("基线缺少实跑证据")?;
                    if let Some(ref prior) = previous {
                        current.intersect(prior);
                    }
                    previous = Some(current);
                }
                failed => return Ok(failed),
            }
        }
        let stable = previous.ok_or("基线缺少独立测量")?;
        let train = rows(suite, &stable.training)?;
        self.evidence.lock().unwrap().insert(id, stable);
        Ok(Outcome::Evaluated(self.interface.clone(), train))
    }

    pub(super) async fn worker(&self, s: &str, suite: &Suite) -> Result<Outcome, String> {
        let pins = self.validate_edit(s)?;
        self.check_files()?;
        let n = self.used() + 1;
        if n > self.grant.max_runs {
            return Err("授权试跑预算已耗尽".into());
        }
        let dir = self.path(n);
        fs::create_dir(&dir).map_err(io)?;
        let hash = digest(s.as_bytes());
        self.run_ids.lock().unwrap().insert(hash.clone(), n);
        self.evidence.lock().unwrap().remove(&hash);
        eprintln!("[cycle] trial {n}/{} {}", self.grant.max_runs, &hash[..12]);
        let result = self.execute(s, &dir, &pins).await;
        match result {
            Ok(v) => {
                let train = rows(suite, &v.training)?;
                rows(&self.grant.holdout, &v.holdout)?;
                if v.feedback.len() > 2048 {
                    return Err("评测反馈过长".into());
                }
                self.store.write_atomic(
                    &dir.join("evidence.json"),
                    &serde_json::to_vec_pretty(&v).unwrap(),
                )?;
                self.evidence.lock().unwrap().insert(hash, v);
                Ok(Outcome::Evaluated(self.interface.clone(), train))
            }
            Err(err) => {
                self.store
                    .write_atomic(&dir.join("failure.txt"), err.as_bytes())?;
                Ok(Outcome::Rejected(
                    Decision::Failed,
                    results::public_failure(&dir, &err),
                ))
            }
        }
    }
    async fn execute(
        &self,
        source: &str,
        dir: &Path,
        pins: &scope::Policy,
    ) -> Result<Evidence, String> {
        let g = &self.grant;
        for (name, hash) in &g.copies {
            fs::write(
                dir.join(name),
                locked(&self.seed.with_file_name(name), hash)?,
            )
            .map_err(io)?;
        }
        fs::write(dir.join("candidate.bp"), source).map_err(io)?;
        let started = crate::live_tasks::now_epoch_ms();
        fs::write(dir.join("request.json"), json!({"started":started,"digest":digest(source.as_bytes()),"training":g.training,"holdout":g.holdout}).to_string()).map_err(io)?;
        let cli = std::env::current_exe().map_err(io)?;
        let mut diagnose = Command::new(&cli);
        trial::clear_policy(&mut diagnose);
        diagnose.args(["diagnose", "candidate.bp", "--strict", "--json"]);
        let (ok, log, err) = command(diagnose, dir, "diagnose", 30000).await?;
        fs::write(dir.join("diagnostics.json"), &log).map_err(io)?;
        if !ok && !(g.accept_long_transform_warning && only_length_advice(&log)) {
            return Err(format!("严格诊断失败 {log} {err}"));
        }
        self.check_files()?;
        let mut worker = Command::new(&cli);
        trial::clear_policy(&mut worker);
        if g.trial_js_uses_worker_timeout {
            worker.env(
                crate::code_script::TRIAL_JS_TIMEOUT,
                g.timeout_ms.to_string(),
            );
        }
        let mut images = pins.images.clone();
        if g.trial_json || !pins.exec.is_empty() || images.assets.is_some() {
            let output = dir.join("outputs");
            fs::create_dir(&output).map_err(io)?;
            let outputs = fs::canonicalize(output).map_err(io)?;
            if images.assets.is_some() {
                images.outputs = Some(outputs.clone());
            }
            if g.trial_json {
                worker.env(trial::JSON_ROOT, &outputs);
            }
            if !pins.exec.is_empty() {
                let route = trial::Routing {
                    launcher: g.trial_exec.clone().ok_or("缺少隔离试跑启动器")?,
                    nodes: pins.exec.clone(),
                    outputs,
                };
                worker.env(
                    trial::ENV,
                    serde_json::to_string(&route).map_err(|e| e.to_string())?,
                );
            }
        }
        if images.assets.is_some() || !images.recipients.is_empty() {
            worker.env(
                trial_images::ENV,
                serde_json::to_string(&images).map_err(|e| e.to_string())?,
            );
        }
        worker.args([
            "run",
            "candidate.bp",
            "--pause-policy",
            "fail",
            "--trace",
            "--json",
        ]);
        let (ok, report, err) = command(worker, dir, "run", g.timeout_ms).await?;
        fs::write(dir.join("report.json"), &report).map_err(io)?;
        fs::write(dir.join("stderr.log"), &err).map_err(io)?;
        let result: Value =
            serde_json::from_str(&report).map_err(|_| format!("工作蓝图未返回报告 {err}"))?;
        accept_report(ok, &result, g.expected_gate.as_deref())?;
        self.check_files()?;
        if fs::read(dir.join("candidate.bp")).map_err(io)? != source.as_bytes() {
            return Err("运行期间候选源码被修改".into());
        }
        let mut judge = Command::new(&g.interpreter);
        trial::clear_policy(&mut judge);
        judge.arg(&g.judge);
        let (ok, out, err) = command(judge, dir, "judge", 60000).await?;
        if !ok {
            return Err(format!("评测器失败 {err}"));
        }
        serde_json::from_str(&out).map_err(|e| format!("评测结果无效 {e}"))
    }
}

fn only_length_advice(log: &str) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(log) else {
        return false;
    };
    v["pluginErrors"].as_array().is_some_and(Vec::is_empty)
        && v["issues"].as_array().is_some_and(|issues| {
            !issues.is_empty()
                && issues
                    .iter()
                    .all(|i| i["severity"] == "warn" && i["code"] == "script-long-transform")
        })
}

#[test]
fn long_transform_advice_never_excuses_other_issues() {
    let mut v =
        json!({"pluginErrors":[],"issues":[{"severity":"warn","code":"script-long-transform"}]});
    assert!(only_length_advice(&v.to_string()));
    v["pluginErrors"] = json!(["error"]);
    assert!(!only_length_advice(&v.to_string()));
    v["pluginErrors"] = json!([]);
    v["issues"][0]["severity"] = json!("error");
    assert!(!only_length_advice(&v.to_string()));
    v["issues"][0]["severity"] = json!("warn");
    v["issues"]
        .as_array_mut()
        .unwrap()
        .push(json!({"severity":"warn","code":"other"}));
    assert!(!only_length_advice(&v.to_string()));
    assert!(!only_length_advice("invalid"));
}

fn accept_report(ok: bool, result: &Value, gate: Option<&str>) -> Result<(), String> {
    let error = result["error"].as_str().unwrap_or_default();
    if ok && result["ok"] == true && result["failures"].as_array().is_none_or(|v| v.is_empty()) {
        return Ok(());
    }
    if let Some(gate) = gate {
        if !ok
            && result["ok"] == false
            && error.ends_with("处触发中断，但当前运行环境不支持人工恢复")
            && result["trace"]["nodes"].as_array().is_some_and(|nodes| {
                nodes
                    .iter()
                    .any(|n| n["nodeId"] == gate && n["phase"] == "failed" && n["error"] == error)
            })
        {
            // Report-only handoff. Never send a decision to the gate.
            return Ok(());
        }
    }
    Err(format!("工作流程未到达受权评测点 {error}"))
}

async fn command(
    mut cmd: Command,
    dir: &Path,
    name: &str,
    timeout: u64,
) -> Result<(bool, String, String), String> {
    cmd.current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let (status, out, err) =
        crate::net_exec::command_tree::run(cmd, name, timeout, CancelToken::new())
            .await
            .map_err(|e| e.message())?;
    Ok((status.success(), out, err))
}

// A research win alone is insufficient to release a worker. Check the
// individual run artifacts before inheriting a stable version.
fn settle(task: &mut Task, live: &Runner<'_>) -> Result<(), String> {
    let c = task.competitions.last().ok_or("没有竞赛")?;
    if c.state != competition::State::Completed {
        return Err("竞赛未完成".into());
    }
    let generation = c.history.last().unwrap();
    let winner = generation.winner.as_ref().ok_or("没有优胜者")?;
    let entry = generation
        .entries
        .iter()
        .find(|e| &e.researcher == winner)
        .ok_or("优胜者不存在")?;
    let t = &entry.trials[0];
    let mut improved = false;
    if let Some(id) = &t.finalist {
        if entry.summary.eligible
            && entry
                .trials
                .iter()
                .all(|tr| tr.finalist.as_ref() == Some(id))
        {
            let mut v = task.version(&task.best)?.clone();
            v.digest = id.clone();
            let src = live.store.read(&v)?;
            live.validate_edit(&src)?;
            // Equal source digests may have different measured outcomes.
            // Bind the result to the winner's own trials, not the last writer.
            let mut stable: Option<Evidence> = None;
            let mut seen = std::collections::BTreeSet::new();
            for tr in &entry.trials {
                let run = tr.finalist_run.ok_or("入围版本无试跑编号")?;
                if !seen.insert(run)
                    || run == 0
                    || run > live.used()
                    || (t.training_gains.is_some()
                        && seen.len() > 1
                        && tr.replay_of != t.finalist_run)
                {
                    return Err("入围版本缺少独立复测或源码记录不一致".into());
                }
                let dir = live.path(run);
                if super::read_source(&dir.join("candidate.bp"))? != src {
                    return Err("入围证据与源码不符".into());
                }
                let a = tr
                    .attempts
                    .iter()
                    .find(|a| a.run == Some(run) && &a.source_digest == id)
                    .ok_or("入围版本与试跑记录不符")?;
                let (ev, _) = a.evidence(&dir)?;
                let train = rows(&task.suite, &ev.training)?;
                let gains: Vec<_> = task
                    .version(&c.parent)?
                    .rows
                    .iter()
                    .zip(&train)
                    .enumerate()
                    .filter_map(|(i, (a, b))| (!a.passed && b.passed).then_some(i))
                    .collect();
                if task.decide(&train)? != Decision::Promoted
                    || gains.len() != tr.train_gain
                    || tr
                        .training_gains
                        .as_ref()
                        .is_some_and(|reported| reported != &gains)
                {
                    return Err("入围训练证据与竞赛不符".into());
                }
                if rows(&live.grant.holdout, &ev.holdout)?
                    .iter()
                    .map(|r| r.passed)
                    .ne(tr.holdout.iter().copied())
                {
                    return Err("留出证据与竞赛不符".into());
                }
                if let Some(old) = &mut stable {
                    old.intersect(&ev);
                } else {
                    stable = Some(ev)
                }
            }
            let ev = stable.ok_or("缺少优胜版本证据")?;
            v.rows = rows(&task.suite, &ev.training)?;
            if task.decide(&v.rows)? != Decision::Promoted {
                let p = task.cycle.as_mut().unwrap();
                p.stalls += 1;
                p.settled = task.competitions.len();
                p.runs = live.used();
                return live.store.save(task);
            }
            live.evidence.lock().unwrap().insert(id.clone(), ev);
            task.cycle.as_mut().unwrap().best_run = t.finalist_run;
            v.score = Some(v.rows.iter().filter(|row| row.passed).count());
            v.parent = Some(task.best.clone());
            v.compared_to = v.parent.clone();
            v.id = format!(
                "w{}",
                task.versions
                    .iter()
                    .filter(|v| v.role == Role::Worker)
                    .count()
            );
            v.proposed_by = Some(winner.clone());
            v.created_at = crate::live_tasks::now_epoch_ms();
            v.duration_ms = 0;
            v.note = t.note.clone();
            v.decision = Decision::Promoted;
            task.best = v.id.clone();
            task.versions.push(v);
            improved = true;
        }
    }
    let next = if live.grant.retain_research && !improved {
        live.select_research(task)?
    } else {
        None
    };
    let p = task.cycle.as_mut().unwrap();
    p.research_base = next;
    p.stalls = if improved { 0 } else { p.stalls + 1 };
    p.settled = task.competitions.len();
    p.runs = live.used();
    live.checkpoint(task)
}

impl Runner<'_> {
    // Keep the intersection of repeated measurements across a resume,
    // even when two researchers proposed identical source text.
    fn checkpoint(&self, task: &mut Task) -> Result<(), String> {
        let v = task.version(&task.best)?;
        let ev = self.evidence.lock().unwrap();
        let current = ev.get(&v.digest).ok_or("缺少当前工作起点的实测证据")?;
        let bytes = serde_json::to_vec(current).map_err(|e| e.to_string())?;
        let path = self.store.dir.join(format!("evidence-{}.json", v.id));
        self.store.write_atomic(&path, &bytes)?;
        let p = task.cycle.as_mut().unwrap();
        p.best_evidence_digest = Some(digest(&bytes));
        p.runs = self.used();
        self.store.save(task)
    }
}

async fn drive(ctrl: &Controller<'_>, task: &mut Task) -> Result<&'static str, String> {
    let live = ctrl.live.unwrap();
    let g = &live.grant;
    let mut added = vec![];
    if !task.versions.iter().any(|v| v.role == Role::Researcher) {
        locked(&g.researcher, &g.researcher_sha256)?;
        append(
            ctrl,
            task,
            Role::Researcher,
            None,
            None,
            Proposal {
                source: super::read_source(&g.researcher)?,
                note: "授权研究员".into(),
            },
            None,
        )
        .await?;
    }
    task.parent(Role::Researcher, Some("r0"))?;
    loop {
        if task.cycle.as_ref().unwrap().settled < task.competitions.len() {
            match task.competitions.last().unwrap().state {
                competition::State::Completed => settle(task, live)?,
                competition::State::Exhausted => return Ok("exhausted"),
                competition::State::Failed => {
                    return Err(task
                        .competitions
                        .last()
                        .unwrap()
                        .error
                        .clone()
                        .unwrap_or_else(|| "竞赛失败".into()))
                }
                competition::State::Running | competition::State::Interrupted => {
                    // Interrupted attempts stay charged. Never promote a partial result.
                    task.competitions.last_mut().unwrap().state = competition::State::Interrupted;
                    task.cycle.as_mut().unwrap().settled = task.competitions.len();
                    ctrl.store.save(task)?;
                }
                competition::State::Paused => return Ok("paused"),
            }
        }
        if ctrl.store.take_pause("cycle")? {
            return Ok("paused");
        }
        if task.version(&task.best)?.score == Some(task.suite.cases.len()) {
            return Ok("perfect");
        }
        if task.competitions.len() >= g.generations {
            return Ok("completed");
        }
        if task.cycle.as_ref().unwrap().stalls >= g.patience {
            return Ok("stalled");
        }
        // One search per participant followed by exact-source reruns.
        if live.used() + g.generation_runs() > g.max_runs {
            return Ok("budget");
        }
        let parent = task.best.clone();
        let iteration = Controller {
            researcher: ctrl.researcher,
            store: ctrl.store,
            host: ctrl.host,
            live: ctrl.live,
            previous: None,
            research: live.research_version(task)?,
        };
        if let Some(branch) = &task.cycle.as_ref().unwrap().research_base {
            eprintln!(
                "[cycle] edit {} run-{:04}, compare {parent}",
                &branch.source_sha256[..12],
                branch.run()?
            );
        }
        live.freeze_candidates(task)?;
        live.freeze_results(task)?;
        let researcher = task.champion.clone().unwrap_or_else(|| "r0".into());
        eprintln!(
            "[cycle] generation {} / {}, worker {parent}, researcher {researcher}",
            task.competitions.len() + 1,
            g.generations
        );
        competition::run(
            &iteration,
            task,
            Action::Compete {
                researchers: vec![researcher],
                parent: Some(parent),
                holdout: Some(g.holdout.clone()),
                generations: Some(1),
                mutations: Some(g.mutations),
                repeats: Some(g.repeats),
                width: Some(g.width),
                rounds: Some(g.rounds),
                max_requests: Some(g.max_requests),
            },
            &mut added,
        )
        .await?;
    }
}

/// This entry point is intentionally absent from the Web/desktop Action enum.
/// A grant is as privileged as running its pinned workflow and evaluator locally.
pub async fn run(
    seed: &Path,
    id: &str,
    grant_path: &Path,
    registry: &CoreRegistry,
    provider: Option<&str>,
    settings: impl FnOnce() -> crate::storage::ServiceSettingsRuntime,
) -> Result<Value, String> {
    run_with_files(seed, id, grant_path, None, registry, provider, settings).await
}

/// Separate, explicit consent to disclose named training artifacts to the
/// locked researcher provider. Never inferred from worker file privileges.
pub async fn run_with_files(
    seed: &Path,
    id: &str,
    grant_path: &Path,
    files: Option<&Path>,
    registry: &CoreRegistry,
    provider: Option<&str>,
    settings: impl FnOnce() -> crate::storage::ServiceSettingsRuntime,
) -> Result<Value, String> {
    run_with_researcher(
        seed, id, grant_path, files, registry, provider, settings, None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn run_with_researcher(
    seed: &Path,
    id: &str,
    grant_path: &Path,
    files: Option<&Path>,
    registry: &CoreRegistry,
    provider: Option<&str>,
    settings: impl FnOnce() -> crate::storage::ServiceSettingsRuntime,
    researcher: Option<&super::ResearcherRuntime>,
) -> Result<Value, String> {
    if researcher.is_some() && files.is_some() {
        return Err("完整研究员可直接读取本机产物。--research-files 专用于绑定模型的受限研究员，不能与 --full-researcher 同用".into());
    }
    let bytes = fs::read(grant_path).map_err(io)?;
    let signature = digest(&bytes);
    let grant: Grant = serde_json::from_slice(&bytes).map_err(|e| format!("授权文件无效 {e}"))?;
    let store = Store::open(seed, id, true, true)?.ok_or("无法创建授权任务")?;
    let host = if let Some(id) = provider {
        let settings = settings();
        if let Some(assets) = &grant.trial_assets {
            assets.validate(&settings, &grant.dependencies)?;
        }
        Some(Host::new(settings, id, grant.max_requests)?)
    } else {
        if grant.trial_assets.is_some() {
            return Err("试跑素材授权须同时指定研究员模型服务".into());
        }
        None
    };
    let mut live = Runner::bind(seed, &store, grant, registry, host.as_ref())?;
    if files.is_some() && host.is_none() {
        return Err("研究结果文件需要已授权的模型服务".into());
    }
    let files_digest = live.results.configure(files)?;
    let g = &live.grant;
    let policy = host.as_ref().map(|h| h.setup.policy.clone());
    let controller = Controller {
        researcher,
        store: &store,
        research: None,
        host: host.as_ref(),
        live: Some(&live),
        previous: None,
    };
    let mut task = if let Some(mut task) = store.load(id)? {
        if task.full_researcher != researcher.is_some() {
            return Err("连续进化的研究员权限模式发生变化，请使用相同模式继续或新建任务".into());
        }
        let p = task.cycle.as_mut().ok_or("当前任务不使用真实试跑")?;
        if p.grant_digest != signature
            || p.start_from != g.start_from
            || task.agent_policy != policy
            || task.suite.digest() != g.training.digest()
        {
            return Err("授权或服务已变化，请新建任务".into());
        }
        if !matches!(p.state.as_str(), "paused" | "running" | "failed") {
            return Err("这次授权已结束，请读取进化树".into());
        }
        if p.research_files_digest != files_digest {
            // A bad selector can fail before generation creation. Permit
            // explicit correction there, never midway through a comparison.
            let enable = p.state == "paused" && p.research_files_digest.is_none();
            let repair = p.state == "failed" && p.research_files_digest.is_some();
            if files_digest.is_none() || !(enable || repair) || p.settled != task.competitions.len()
            {
                return Err(
                    "研究文件授权变化，只能在代际暂停点首次接入，或在代际失败时修正清单".into(),
                );
            }
            p.research_files_digest = files_digest;
        }
        p.state = "running".into();
        p.error = None;
        for n in 1..=live.used() {
            let dir = live.path(n);
            if !dir.join("evidence.json").exists() {
                continue;
            }
            let src = super::read_source(&dir.join("candidate.bp"))?;
            live.validate_edit(&src)?;
            let v: Evidence =
                serde_json::from_slice(&fs::read(dir.join("evidence.json")).map_err(io)?)
                    .map_err(|e| e.to_string())?;
            live.run_ids
                .lock()
                .unwrap()
                .insert(digest(src.as_bytes()), n);
            live.evidence
                .lock()
                .unwrap()
                .insert(digest(src.as_bytes()), v);
        }
        let v = task.version(&task.best)?;
        live.validate_edit(&store.read(v)?)?;
        if let Some(hash) = &task.cycle.as_ref().unwrap().best_evidence_digest {
            let bytes = locked(&store.dir.join(format!("evidence-{}.json", v.id)), hash)?;
            let ev: Evidence = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            if rows(&g.training, &ev.training)?
                .iter()
                .map(|r| r.passed)
                .ne(v.rows.iter().map(|r| r.passed))
            {
                return Err("工作起点的实测成绩与任务不符".into());
            }
            live.evidence.lock().unwrap().insert(v.digest.clone(), ev);
        }
        live.reconcile_research(&mut task)?;
        task
    } else {
        let initial = live.initial_source(id)?;
        let branch = live.import_research()?;
        let mut task = Task {
            schema: if host.is_some() { 2 } else { 1 },
            full_researcher: researcher.is_some(),
            id: id.into(),
            goal: g.goal.clone(),
            // Initial researcher, then all revisions and at most one
            // promoted worker per generation.
            budget: 1 + g.generations * (g.mutations + 1),
            timeout_ms: if host.is_some() { g.timeout_ms } else { 30000 },
            suite: g.training.clone(),
            suite_digest: g.training.digest(),
            interface: Interface::default(),
            best: String::new(),
            versions: vec![],
            agent_policy: policy,
            memories: vec![],
            explorations: vec![],
            champion: None,
            holdout: None,
            competitions: vec![],
            initial_memories: 0,
            cycle: Some(Progress {
                state: "running".into(),
                research_files_digest: files_digest,
                start_from: g.start_from.clone(),
                grant_digest: signature,
                stalls: 0,
                settled: 0,
                runs: 0,
                error: None,
                best_run: None,
                best_evidence_digest: None,
                research_base: None,
            }),
        };
        task.validate()?;
        append(
            &controller,
            &mut task,
            Role::Worker,
            None,
            None,
            Proposal {
                source: initial,
                note: "真实运行基线".into(),
            },
            None,
        )
        .await?;
        if let Some(source) = branch {
            live.remeasure(&mut task, &source).await?;
        }
        task
    };
    if task.cycle.as_ref().unwrap().best_run.is_none() {
        let n = live.run_number(&task.version(&task.best)?.digest)?;
        task.cycle.as_mut().unwrap().best_run = Some(n);
    }
    live.checkpoint(&mut task)?;
    let result = drive(&controller, &mut task).await;
    let p = task.cycle.as_mut().unwrap();
    p.state = result.as_ref().copied().unwrap_or("failed").into();
    p.runs = live.used();
    p.error = result.as_ref().err().cloned();
    store.save(&task)?;
    result?;
    let best = task.version(&task.best)?;
    let best_file = best_file(&store, &task, best)?;
    let mut report =
        json!({"task":task,"bestFile":best_file,"remaining":task.remaining(),"added":[]});
    if let Some(v) = live.research_version(&task)? {
        report["researchFile"] = json!(store.dir.join(format!("{}.bp", v.digest)));
    }
    Ok(report)
}
