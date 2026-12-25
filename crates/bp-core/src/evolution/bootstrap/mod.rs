//! Agent-led bootstrap. The model owns the hypothesis and test design. The
//! controller owns the immutable cases, version decisions and fresh replay.
mod agent;
mod judge;
pub mod observation;
mod references;
mod review;
use super::{
    model::{Interface, Proposal},
    store::digest,
    Catalog, Controller, Job, Outcome, ResearcherRuntime, Role, Scratch, Session, Store, Suite,
    Task,
};
use crate::engine::{CancelToken, ExecError, RunResult};
use crate::types::BlueprintDoc;
pub use agent::choices;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::{
    fs,
    future::Future,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

const MAX_REQUESTS: usize = 128;
const ATTEMPTS: usize = 6;
pub const WARNING: &str =
    "研究员可读写本机文件、执行命令、联网、调用模型和插件，可能接触测试数据、产生费用或不可撤销的改动。";

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Request {
    pub goal: String,
    pub agent: String,
    pub provider: String,
    pub native: bool,
    pub assessment: String,
}

struct Run<'a> {
    rt: &'a ResearcherRuntime,
    dir: PathBuf,
    model: agent::Model,
    calls: Arc<AtomicUsize>,
    native: bool,
    assessment: String,
    lookup_facts: Value,
}

fn io(e: std::io::Error) -> String {
    format!("进化会话文件错误：{e}")
}
fn save(path: &Path, item: &Value) -> Result<(), String> {
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    fs::write(
        &temp,
        serde_json::to_vec_pretty(item).map_err(|e| e.to_string())?,
    )
    .map_err(io)?;
    fs::rename(temp, path).map_err(io)
}

pub(super) async fn rpc(rt: &ResearcherRuntime, request: &Value) -> Result<Value, String> {
    let doc: BlueprintDoc = serde_json::from_value(request["snapshot"].clone())
        .map_err(|e| format!("当前画布快照无效：{e}"))?;
    let source = crate::script::decompile_blueprint_to_script(&doc, &rt.registry.specs, true);
    let opts = serde_json::from_value(request.clone()).map_err(|e| format!("进化请求无效：{e}"))?;
    start(rt, opts, Some(source), None).await
}

pub async fn start(
    rt: &ResearcherRuntime,
    request: Request,
    source: Option<String>,
    out: Option<&Path>,
) -> Result<Value, String> {
    let goal = request.goal.trim();
    if goal.is_empty() || goal.len() > 2048 {
        return Err("请填写需求，最长 2048 字节".into());
    }
    let assessment = if request.assessment.is_empty() {
        "auto"
    } else {
        &request.assessment
    };
    if !matches!(assessment, "auto" | "exact" | "interactive" | "visual") {
        return Err("评测类型无效".into());
    }
    let model = choices(&rt.settings)
        .into_iter()
        .find(|c| {
            (request.provider.is_empty() || request.provider == c.provider)
                && (request.agent.is_empty() || request.agent == c.agent)
        })
        .ok_or("没有可用的研究员模型。请在服务设置里配置模型密钥或已登录的本机 CLI。")?;
    let dir = out.map(Path::to_owned).unwrap_or_else(|| {
        rt.workspace
            .join(".bps")
            .join("rsi")
            .join(uuid::Uuid::new_v4().to_string())
    });
    if let Some(parent) = dir.parent() {
        fs::create_dir_all(parent).map_err(io)?
    }
    fs::create_dir(&dir).map_err(|e| format!("请使用新的会话目录 {}：{e}", dir.display()))?;
    let dir = dir.canonicalize().map_err(io)?;
    let mut run = Run {
        rt,
        dir: dir.clone(),
        model,
        native: request.native,
        assessment: assessment.to_string(),
        lookup_facts: Value::Null,
        calls: Arc::new(AtomicUsize::new(0)),
    };
    let mut report = json!({"goal":goal,"directory":dir,"model":run.model,"native":request.native,"attempts":[],"state":"preparing","verified":false,"requests":0});
    let result = run.drive(goal, source, &mut report).await;
    if let Err(err) = result {
        report["state"] = json!(if run.rt.stop.is_cancelled() {
            "cancelled"
        } else {
            "blocked"
        });
        report["error"] = json!(err);
    }
    run.persist(&mut report)?;
    Ok(report)
}

impl Run<'_> {
    fn check(&self) -> Result<(), String> {
        if self.rt.stop.is_cancelled() {
            return Err("用户已停止本次进化".into());
        }
        Ok(())
    }
    async fn wait(
        &self,
        cancel: CancelToken,
        f: impl Future<Output = Result<RunResult, ExecError>>,
        seconds: u64,
    ) -> Result<RunResult, String> {
        tokio::pin!(f);
        let error = tokio::select! {
            biased;
            _=self.rt.stop.cancelled()=>"已取消",
            result=&mut f=>return result.map_err(|e|e.message()),
            _=tokio::time::sleep(Duration::from_secs(seconds))=>"执行超时",
        };
        cancel.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(2), f).await;
        Err(error.into())
    }
    fn persist(&self, r: &mut Value) -> Result<(), String> {
        r["requests"] = json!(self.calls.load(Ordering::SeqCst));
        save(&self.dir.join("report.json"), r)
    }
    fn phase(&self, r: &mut Value, stage: &str, message: &str) -> Result<(), String> {
        self.check()?;
        r["state"] = json!(stage);
        self.persist(r)?;
        self.notify(stage, message);
        Ok(())
    }
    fn notify(&self, stage: &str, message: &str) {
        if let Some(send) = &self.rt.events {
            send(
                json!({"type":"research-progress","stage":stage,"message":message,"requests":self.calls.load(Ordering::SeqCst),"directory":self.dir}),
            );
        }
    }

    async fn criteria(
        &self,
        goal: &str,
        source: &Option<String>,
        api: &Interface,
        r: &mut Value,
    ) -> Result<judge::Contract, String> {
        let mut error = String::new();
        let mut n = 1;
        while n <= 3 {
            self.phase(r, "plan", &format!("研究员正在设计验收用例 · 第 {n} 次"))?;
            let prompt = json!({"stage":"plan","goal":goal,"existing":api,"source":source,"hostTrials":self.native,"assessment":self.assessment,"correction":error,"research":r["research"]});
            let answer = self.ask("plan", agent::PLAN, prompt).await;
            if let Some(query) = answer.as_ref().ok().and_then(|v| v["lookup"].as_str()) {
                if r["research"].is_null() {
                    self.phase(r, "plan", "正在检索公开验收依据")?;
                    let research = self.references(query.trim()).await;
                    let note = match research["state"].as_str() {
                        Some("verifiedSources") => "已比对资料原文，研究员正在设计验收",
                        Some("consulted") => "已记录搜索工具访问的网址，正文尚未独立核验",
                        _ => "未能核验公开资料，本次按经验设计验收",
                    };
                    r["research"] = research;
                    self.phase(r, "plan", note)?;
                    continue;
                }
            }
            n += 1;
            match answer.and_then(|v| judge::planning(v, api, &self.assessment)) {
                Ok(valid) => return Ok(valid),
                Err(e) => error = e,
            }
        }
        Err(format!("未能建立有效的验收用例：{error}"))
    }

    async fn drive(
        &mut self,
        goal: &str,
        source: Option<String>,
        r: &mut Value,
    ) -> Result<(), String> {
        let mut existing = Interface::default();
        let mut original = None;
        if let Some(text) = source {
            let doc = self.compile(&text)?;
            existing = judge::interface(&doc);
            if doc.nodes.iter().any(|n| n.type_id != "flow.start")
                || !doc.variables.is_empty()
                || !doc.subgraphs.is_empty()
                || !doc.inputs.is_empty()
                || !doc.outputs.is_empty()
            {
                // Never incentivize deleting a plugin or a review step to make
                // the original fit the isolated evaluator.
                self.check_mode(&doc)?;
                fs::write(self.dir.join("original.bp"), &text).map_err(io)?;
                original = Some(text);
            }
        }
        r["origin"] = json!(if original.is_some() {
            "existing"
        } else {
            "blank"
        });
        let judge::Contract {
            api,
            suite,
            fixed,
            review,
        } = self.criteria(goal, &original, &existing, r).await?;
        let review = review.as_ref();
        r["fixedOutputs"] = json!(fixed);
        r["interface"] = json!(api);
        r["training"] = json!(suite);
        if !r["research"].is_null() {
            r["training"]["research"] = r["research"].clone();
            // No researcher rationale, quotes or arbitrary page text goes to
            // the visual judges. Process evidence is separate from the art.
            let research = &r["research"];
            let urls = |key: &str| {
                research[key]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|s| s["url"].as_str())
                    .collect::<Vec<_>>()
            };
            self.lookup_facts = json!({"searchObserved":research["searchObserved"], "textMatched":urls("sources"), "consulted":urls("consulted")});
        }
        let evaluation = if let Some(rubric) = review {
            let plan = json!({"goal":goal,"interface":api,"fixedOutputs":fixed,"cases":suite.cases,"review":rubric,"research":r["research"]});
            r["review"] = json!(rubric);
            r["reviewDigest"] = json!(digest(plan.to_string().as_bytes()));
            save(&self.dir.join("review-plan.json"), &plan)?;
            if self.rt.observer.is_none() {
                return Err(
                    "质量未确认，未找到可用的 Chrome、Edge 或 Chromium 离屏采集服务".into(),
                );
            }
            rubric.milestones(&suite.cases)
        } else {
            save(&self.dir.join("train.bp-test.json"), &json!(suite))?;
            suite.clone()
        };
        let mut task = super::new_task(
            "default",
            goal.into(),
            evaluation,
            Some(ATTEMPTS),
            None,
            None,
            true,
        )?;
        let seed = self.dir.join("seed.bp");
        let mut store = None;
        let mut benchmark = original.is_some() && api == existing;
        let mut feedback = vec![];
        let mut images = Vec::new();
        let mut drafts = 0;
        let mut tried = std::collections::HashSet::new();
        let mut best = original.clone();
        let mut draft = None;
        let mut perfect = false;
        let mut quality_replay = None;
        while benchmark || drafts < ATTEMPTS {
            let is_original = benchmark;
            let name = if benchmark {
                "original".to_owned()
            } else {
                format!("draft-{}", drafts + 1)
            };
            let proposal = if benchmark {
                benchmark = false;
                self.phase(r, "baseline", "运行当前画布，记录原版表现")?;
                Ok(Proposal {
                    source: original.clone().unwrap(),
                    note: "原始画布快照".into(),
                })
            } else {
                // Reserve both visual ballots on the draft, replay and transfer,
                // and one independent transfer prompt.
                let reserve = if review.is_some() { 7 } else { 2 };
                if self.calls.load(Ordering::SeqCst) >= MAX_REQUESTS - reserve {
                    break;
                }
                drafts += 1;
                self.phase(
                    r,
                    "build",
                    &format!("研究员正在研发第 {drafts} 版 · 最多 {ATTEMPTS} 版"),
                )?;
                let context = json!({"stage":"build","goal":goal,"interface":api,"fixedOutputs":fixed,"review":review,"round":drafts,
                    "bestSource":best,"lastDraft":draft,"trainingInputs":suite.cases.iter().map(|c|&c.inputs).collect::<Vec<_>>(),
                    "feedback":feedback,"execution":if self.native{"本机评测，独立目录，按宿主能力调用节点，禁止重放外部发布操作"}else{"独立进程，只允许内置纯计算和 JavaScript，不使用文件、插件、模型或命令"}});
                self.ask_with_images("build", agent::BUILD, context, &images)
                    .await
                    .and_then(|v| serde_json::from_value::<Proposal>(v).map_err(|e| e.to_string()))
                    .and_then(|mut p| {
                        super::model::validate_payload(&p.source, &p.note)?;
                        // Keep a rejected source available to the next research call.
                        // A line number alone cannot reconstruct a generated UI.
                        p.source = self.layout(&p.source).inspect_err(|_| {
                            draft = Some(p.source.clone());
                        })?;
                        Ok(p)
                    })
            };
            self.check()?;
            let started = Instant::now();
            let attempt = match proposal {
                Err(err) => json!({"round":name,"error":err}),
                Ok(p) => {
                    let hash = digest(p.source.as_bytes());
                    if !is_original {
                        fs::write(self.dir.join(format!("{name}.bp")), &p.source).map_err(io)?;
                    }
                    draft = Some(p.source.clone());
                    if !tried.insert(hash.clone()) {
                        json!({"round":name,"error":"已经试过相同的源码，请换一种方案"})
                    } else {
                        self.phase(
                            r,
                            "evaluate",
                            &format!("实测 {name} · {} 项固定用例", task.suite.cases.len()),
                        )?;
                        match self
                            .measure(&task, &p.source, &api, &suite.cases, &name, review, goal)
                            .await
                        {
                            Err(err) => json!({"round":name,"error":err}),
                            Ok(mut ev) => {
                                // Subjective ratings can disagree even with identical pixels.
                                // Re-run the immutable source before recording a perfect
                                // score. Otherwise the version tree cannot improve on it.
                                let mut first_pass = None;
                                if review.is_some() && ev.passed() {
                                    self.phase(
                                        r,
                                        "replay",
                                        "候选版首次达标，正在新目录重跑并重新看图",
                                    )?;
                                    let mut second = self
                                        .measure(
                                            &task,
                                            &p.source,
                                            &api,
                                            &suite.cases,
                                            &format!("replay-{name}"),
                                            review,
                                            goal,
                                        )
                                        .await?;
                                    if second.passed() {
                                        second.frames.clear();
                                        quality_replay = Some((hash.clone(), second));
                                    } else {
                                        self.notify(
                                            "review",
                                            "复测有未达标项，保留两次证据并按复测结果继续改进",
                                        );
                                        ev.frames.clear();
                                        first_pass = Some(std::mem::replace(&mut ev, second));
                                    }
                                }
                                images = std::mem::take(&mut ev.frames);
                                if let Some(reason) =
                                    ev.review.as_ref().and_then(|v| v["unavailable"].as_str())
                                {
                                    r["attempts"]
                                        .as_array_mut()
                                        .unwrap()
                                        .push(json!({"round":name,"error":reason,"evidence":ev,"firstPass":first_pass}));
                                    return Err(format!("质量未确认，{reason}"));
                                }
                                if store.is_none() {
                                    fs::write(&seed, &p.source).map_err(io)?;
                                    store = Store::open(&seed, "default", true, true)?;
                                }
                                let store = store.as_ref().ok_or("无法创建版本树")?;
                                let ctrl = Controller {
                                    store,
                                    researcher: None,
                                    host: None,
                                    live: None,
                                    research: None,
                                    previous: None,
                                };
                                let parent = (!task.best.is_empty()).then(|| task.best.clone());
                                let outcome = Outcome::Evaluated(api.clone(), ev.rows.clone());
                                super::record(
                                    &ctrl,
                                    &mut task,
                                    Role::Worker,
                                    parent,
                                    None,
                                    p,
                                    None,
                                    Some((outcome, started)),
                                )
                                .await?;
                                let v = task.versions.last().unwrap();
                                if is_original {
                                    r["originalScore"] = json!(v.score)
                                }
                                let winner = task.version(&task.best)?;
                                best = Some(store.read(winner)?);
                                perfect = winner.score == Some(task.suite.cases.len());
                                r["best"] = json!({"id":winner.id,"score":winner.score,"total":task.suite.cases.len(),"digest":winner.digest});
                                let mut record = json!({"round":name,"version":v.id,"note":v.note,"score":v.score,"decision":v.decision,"digest":hash,"evidence":ev});
                                if let Some(initial) = first_pass {
                                    record["firstPass"] = json!(initial);
                                    record["note"] = json!(format!(
                                        "首次达标，复测未通过，按复测结果计分。{}",
                                        v.note
                                    ));
                                }
                                record
                            }
                        }
                    }
                }
            };
            self.check()?;
            feedback.push(json!({"round":name,"error":attempt.get("error"),"note":attempt.get("note"),"score":attempt.get("score"),"results":attempt.pointer("/evidence/rows"),"review":attempt.pointer("/evidence/review/feedback")}));
            r["attempts"].as_array_mut().unwrap().push(attempt);
            self.persist(r)?;
            if perfect {
                break;
            }
        }
        r["drafts"] = json!(drafts);
        if task.best.is_empty() {
            return Err(format!(
                "没有可评测的版本。{}",
                feedback
                    .last()
                    .and_then(|v| v["error"].as_str())
                    .unwrap_or("请检查研究员配置")
            ));
        }
        let store = store.as_ref().unwrap();
        let winner = task.version(&task.best)?;
        let frozen = store.read(winner)?;
        let path = self.dir.join("best.bp");
        fs::write(&path, &frozen).map_err(io)?;
        r["bestFile"] = json!(path);
        r["promotions"] = json!(task
            .versions
            .iter()
            .filter(|v| v.decision == super::Decision::Promoted)
            .count());
        if !perfect {
            r["state"] = json!("partial");
            return Ok(());
        }
        let read = || -> Result<String, String> {
            let text = super::read_source(&path)?;
            if digest(text.as_bytes()) != winner.digest {
                return Err("冻结后的蓝图已改变，停止验证".into());
            }
            Ok(text)
        };
        let mut replay = if let Some((confirmed, evidence)) = quality_replay {
            if confirmed != winner.digest || read()? != frozen {
                return Err("复测版本与冻结的蓝图不一致".into());
            }
            evidence
        } else {
            self.phase(r, "replay", "已冻结最佳版，正在新目录重跑原需求")?;
            self.measure(&task, &read()?, &api, &suite.cases, "replay", review, goal)
                .await?
        };
        replay.frames.clear();
        let passed = replay.passed();
        r["replay"] = json!({"passed":passed,"digest":winner.digest,"evidence":replay});
        if !passed {
            r["state"] = json!("replayFailed");
            return Ok(());
        }
        let mut issue = String::new();
        for n in 1..=3 {
            self.phase(r, "transfer", &format!("生成同类新需求 · 第 {n} 次"))?;
            let prompt = json!({"stage":"transfer","goal":goal,"interface":api,"fixedOutputs":fixed,"review":review,"excludedInputs":suite.cases.iter().map(|c|&c.inputs).collect::<Vec<_>>(),"correction":issue});
            let transfer = match self
                .ask("transfer", agent::TRANSFER, prompt)
                .await
                .and_then(|v| judge::new_case(v, &task, &fixed, review))
            {
                Ok(value) => value,
                Err(e) => {
                    issue = e;
                    continue;
                }
            };
            let suite = Suite {
                file: Some("best.bp".into()),
                cases: vec![transfer.case.clone()],
            };
            if let Some(rubric) = review {
                save(
                    &self.dir.join("transfer-review.json"),
                    &json!({"goal":transfer.goal,"case":transfer.case,"review":rubric}),
                )?;
            } else {
                save(&self.dir.join("transfer.bp-test.json"), &json!(suite))?;
            }
            r["transfer"] =
                json!({"goal":transfer.goal,"case":transfer.case,"digest":winner.digest,"runs":0});
            self.phase(r, "verify", "首次换题实测 · 只替换工作蓝图公开输入")?;
            let source = read()?;
            r["transfer"]["runs"] = json!(1);
            self.persist(r)?;
            let test = self
                .measure(
                    &task,
                    &source,
                    &api,
                    &suite.cases,
                    "transfer",
                    review,
                    &transfer.goal,
                )
                .await?;
            read()?;
            let reused = review.is_some()
                && replay
                    .actual
                    .iter()
                    .any(|s| s["fingerprint"] == test.actual[0]["fingerprint"]);
            let passed = test.passed() && !reused;
            if let Some(details) = test.review {
                r["transfer"]["review"] = details;
            }
            r["transfer"]["actual"] = test.actual[0].clone();
            r["transfer"]["passed"] = json!(passed);
            let mut errors = test
                .rows
                .iter()
                .flat_map(|row| row.errors.iter().cloned())
                .collect::<Vec<_>>();
            if reused {
                errors.push("换题与原题画面完全相同，未证明适配新输入".into())
            }
            errors.sort();
            errors.dedup();
            r["transfer"]["errors"] = json!(errors);
            r["verified"] = json!(passed);
            r["state"] = json!(if passed { "verified" } else { "transferFailed" });
            return Ok(());
        }
        Err(format!("未能生成不同的新需求：{issue}"))
    }
}
