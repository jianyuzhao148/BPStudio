use super::agents::Policy;
use super::memory::{Catalog, Memory};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};

pub const MAX_SOURCE: usize = 512 * 1024;
pub const MAX_BATCH: usize = 4;
pub const DEFAULT_BUDGET: usize = 32;
pub const DEFAULT_TIMEOUT_MS: u64 = 10000;

// The host binds the seed via a CLI argument or an open tab. No arbitrary output
// directory, executable, plugin directory or test override can come from a proposal.
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Action {
    Init {
        goal: String,
        suite: Suite,
        budget: Option<usize>,
        timeout_ms: Option<u64>,
        max_agent_calls: Option<usize>,
    },
    Submit {
        role: Role,
        parent: Option<String>,
        source: String,
        note: String,
    },
    Step {
        #[serde(default)]
        researcher: String,
        parent: Option<String>,
    },
    Explore {
        #[serde(default)]
        researcher: String,
        parent: Option<String>,
        rounds: Option<usize>,
        width: Option<usize>,
        patience: Option<usize>,
        max_requests: Option<usize>,
    },
    Compete {
        #[serde(default)]
        researchers: Vec<String>,
        parent: Option<String>,
        holdout: Option<Suite>,
        generations: Option<usize>,
        mutations: Option<usize>,
        repeats: Option<usize>,
        rounds: Option<usize>,
        width: Option<usize>,
        max_requests: Option<usize>,
    },
    Pause {
        run: String,
    },
    Resume {
        run: String,
    },
    Remember {
        parent: String,
        node: String,
        text: String,
    },
    Suggest {
        parent: String,
        node: String,
        observation: String,
    },
    Rollback {
        parent: String,
        node: String,
        to: String,
    },
    Tree,
    Source {
        version: String,
    },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Suite {
    // Optional bp-test.json hint. We always bind the immutable version ourselves.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    pub cases: Vec<Case>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Case {
    pub name: String,
    #[serde(default)]
    pub inputs: Map<String, Value>,
    #[serde(default)]
    pub required: bool,
    pub expect: Expect,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Expect {
    pub outputs: Option<Map<String, Value>>,
    pub outputs_contain: Option<Map<String, Value>>,
    pub ok: Option<bool>,
    pub max_failures: Option<usize>,
}

impl Suite {
    pub fn digest(&self) -> String {
        super::store::digest(&serde_json::to_vec(self).expect("suite is JSON"))
    }

    pub fn validate(&self) -> Result<(), String> {
        if !(1..=128).contains(&self.cases.len())
            || serde_json::to_vec(self).unwrap().len() > 1024 * 1024
        {
            return Err("测试需有 1 至 128 条用例，大小不超过 1 MiB".into());
        }
        let mut names = HashSet::new();
        for case in &self.cases {
            let e = &case.expect;
            if case.name.trim().is_empty()
                || case.name.len() > 256
                || !names.insert(case.name.trim())
            {
                return Err("用例名不能为空或重复，最多 256 字节".into());
            }
            if e.ok == Some(false)
                || e.max_failures.unwrap_or(0) != 0
                || [e.outputs.as_ref(), e.outputs_contain.as_ref()]
                    .iter()
                    .all(|v| v.is_none_or(|m| m.is_empty()))
            {
                return Err(format!(
                    "用例「{}」需要成功执行、零失败及非空 outputs 或 outputsContain 断言",
                    case.name
                ));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Copy, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    Worker,
    Researcher,
}

#[derive(Debug, Copy, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Decision {
    Baseline,
    Promoted,
    Retained,
    Regression,
    Registered,
    Blocked,
    Failed,
    Timeout,
}

impl Decision {
    pub fn usable(self) -> bool {
        !matches!(self, Self::Blocked | Self::Failed | Self::Timeout)
    }
}

#[derive(Default, Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Interface {
    pub inputs: BTreeMap<String, String>,
    pub outputs: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResultRow {
    pub name: String,
    pub passed: bool,
    pub errors: Vec<String>,
}

pub(super) fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub id: String,
    pub role: Role,
    pub parent: Option<String>,
    // A researcher that proposed a change is not its parent in the version tree.
    pub proposed_by: Option<String>,
    pub compared_to: Option<String>,
    pub note: String,
    pub digest: String,
    pub decision: Decision,
    pub score: Option<usize>,
    pub rows: Vec<ResultRow>,
    pub error: Option<String>,
    pub created_at: u64,
    pub duration_ms: u64,
    #[serde(default)]
    pub agents: Catalog,
    #[serde(default)]
    pub agent_calls: usize,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub agent_retries: usize,
    #[serde(default)]
    pub researcher_calls: usize,
    #[serde(default)]
    pub exploration: Option<super::explore::Change>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cycle: Option<super::cycle::Progress>,
    pub schema: u32,
    pub id: String,
    pub goal: String,
    pub budget: usize,
    pub timeout_ms: u64,
    pub suite: Suite,
    // Includes every initial input, even explicit history supplied as JSON.
    pub suite_digest: String,
    pub interface: Interface,
    pub best: String,
    pub versions: Vec<Version>,
    #[serde(default)]
    pub agent_policy: Option<Policy>,
    /// Historical accounting only. Never authorizes execution on reload.
    #[serde(default)]
    pub full_researcher: bool,
    #[serde(default)]
    pub memories: Vec<Memory>,
    #[serde(default)]
    pub explorations: Vec<super::explore::Search>,
    #[serde(default)]
    pub champion: Option<String>,
    #[serde(default)]
    pub holdout: Option<Suite>,
    #[serde(default)]
    pub competitions: Vec<super::competition::Competition>,
    // Only a private replay can start from pre-existing notes. Never accept
    // this exemption from a persisted task or user-supplied request.
    #[serde(skip)]
    pub(super) initial_memories: usize,
}

impl Task {
    pub(super) fn researcher_limit(&self) -> usize {
        if self.full_researcher {
            128
        } else {
            self.agent_policy.as_ref().map_or(0, |p| p.max_calls)
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        self.validate_for_store(false)
    }

    pub(super) fn validate_for_store(&self, detached: bool) -> Result<(), String> {
        self.suite.validate()?;
        self.validate_memory()?;
        super::explore::validate(self)?;
        super::competition::validate(self)?;
        if self.suite_digest != self.suite.digest() {
            return Err("固定测试集已改变，请新建任务".into());
        }
        // A detached contest inherits the validated parent task's timeout,
        // but does not carry its cycle progress or execution authority.
        let max_timeout = if self.agent_policy.is_some() && (self.cycle.is_some() || detached) {
            super::cycle::MAX_TIMEOUT_MS
        } else if self.agent_policy.is_some() {
            600_000
        } else {
            60_000
        };
        if self.goal.trim().is_empty()
            || self.goal.len() > 2048
            || !(1..=256).contains(&self.budget)
            || !(100..=max_timeout).contains(&self.timeout_ms)
            || self.versions.len() > self.budget + 1
        {
            return Err(format!(
                "请填写进化目标，预算为 1 至 256 个版本，超时为 100 至 {max_timeout} 毫秒"
            ));
        }
        let mut workers = 0;
        let mut researchers = 0;
        let mut seen = BTreeMap::new();
        let mut best: Option<&Version> = None;
        for v in &self.versions {
            let (prefix, count) = match v.role {
                Role::Worker => ("w", &mut workers),
                Role::Researcher => ("r", &mut researchers),
            };
            let previous = best.map(|b| &b.id);
            let expected_comparison = if v.role == Role::Worker {
                previous
            } else {
                None
            };
            if v.id != format!("{prefix}{count}")
                || (best.is_none() && v.role != Role::Worker)
                || (v.role == Role::Worker && v.parent.is_some() != best.is_some())
                || v.parent
                    .as_ref()
                    .is_some_and(|id| seen.get(id) != Some(&v.role))
                || v.proposed_by
                    .as_ref()
                    .is_some_and(|id| seen.get(id) != Some(&Role::Researcher))
                || v.compared_to.as_ref() != expected_comparison
                || v.error.is_some() == v.decision.usable()
            {
                return Err(format!("版本 {} 的来源或状态无效", v.id));
            }
            *count += 1;
            if v.decision.usable() {
                seen.insert(v.id.clone(), v.role);
            }
            if v.role == Role::Worker && v.decision.usable() {
                if v.score != Some(v.rows.iter().filter(|r| r.passed).count())
                    || v.decision != self.compare(&v.rows, best)?
                {
                    return Err(format!("版本 {} 的评测记录不一致", v.id));
                }
                if matches!(v.decision, Decision::Baseline | Decision::Promoted) {
                    best = Some(v);
                }
            } else if v.score.is_some()
                || !v.rows.is_empty()
                || (v.decision.usable() && v.decision != Decision::Registered)
            {
                return Err("无效的版本评测状态".into());
            }
        }
        if !self.versions.is_empty() && best.map(|b| &b.id) != Some(&self.best) {
            return Err("最佳版本与评测记录不匹配".into());
        }
        Ok(())
    }
    pub fn version(&self, id: &str) -> Result<&Version, String> {
        self.versions
            .iter()
            .find(|v| v.id == id)
            .ok_or_else(|| format!("未找到版本 {id}"))
    }

    pub fn parent(&self, role: Role, id: Option<&str>) -> Result<Option<String>, String> {
        if role == Role::Researcher
            && !self
                .versions
                .iter()
                .any(|v| v.role == role && v.decision.usable())
            && id.is_none()
        {
            return Ok(None);
        }
        let id = match (role, id) {
            (_, Some(id)) => id,
            (Role::Worker, None) => &self.best,
            (Role::Researcher, None) => return Err("请指定研究员父版本".into()),
        };
        let parent = self.version(id)?;
        if parent.role != role || !parent.decision.usable() {
            return Err(format!("父版本 {id} 角色不匹配或不可运行"));
        }
        Ok(Some(id.to_owned()))
    }

    pub fn remaining(&self) -> usize {
        self.budget
            .saturating_sub(self.versions.len().saturating_sub(1))
    }

    pub fn decide(&self, rows: &[ResultRow]) -> Result<Decision, String> {
        let best = if self.versions.is_empty() {
            None
        } else {
            Some(self.version(&self.best)?)
        };
        self.compare(rows, best)
    }

    fn compare(&self, rows: &[ResultRow], incumbent: Option<&Version>) -> Result<Decision, String> {
        if rows.len() != self.suite.cases.len()
            || rows
                .iter()
                .zip(&self.suite.cases)
                .any(|(r, c)| r.name != c.name)
        {
            return Err("实验结果与冻结用例不匹配".into());
        }
        let required_failed = rows
            .iter()
            .zip(&self.suite.cases)
            .any(|(r, c)| c.required && !r.passed);
        let Some(incumbent) = incumbent else {
            if required_failed {
                return Err("基线未通过全部必过用例".into());
            }
            return Ok(Decision::Baseline);
        };
        // Compete against the global incumbent even if the proposal branched
        // from an older, weaker version.
        if required_failed
            || incumbent
                .rows
                .iter()
                .zip(rows)
                .any(|(old, new)| old.passed && !new.passed)
        {
            return Ok(Decision::Regression);
        }
        Ok(
            if rows.iter().filter(|r| r.passed).count()
                > incumbent.score.ok_or("最佳版本缺少成绩")?
            {
                Decision::Promoted
            } else {
                Decision::Retained
            },
        )
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Proposal {
    pub source: String,
    pub note: String,
}

pub fn validate_payload(source: &str, note: &str) -> Result<(), String> {
    if source.trim().is_empty() || source.len() > MAX_SOURCE || note.len() > 1024 {
        return Err("蓝图源码不能为空，最大 512 KiB，说明最大 1024 字节".into());
    }
    Ok(())
}
