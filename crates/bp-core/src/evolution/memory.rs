//! Long-term notes belong to an agent instance, never to a provider account.
//! A change forks a whole blueprint version, but replaces just one reference.
use super::model::{Role, Task};
use super::store::digest;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub type Catalog = BTreeMap<String, Agent>;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Agent {
    pub name: String,
    pub profile: Option<String>,
    pub signature: String,
    pub memory: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Memory {
    pub id: String,
    pub role: Role,
    pub node: String,
    pub signature: String,
    pub from_version: String,
    #[serde(default)]
    pub for_version: Option<String>,
    pub parent: Option<String>,
    pub text: String,
    pub digest: String,
}

pub enum Edit {
    Write(String),
    Restore(String),
}

pub(super) fn check_text(text: &str) -> Result<(), String> {
    if text.trim().is_empty() || text.len() > 8192 {
        return Err("长期记忆需有内容，最多 8192 字节。清空请回滚至 empty".into());
    }
    Ok(())
}

impl Task {
    pub fn memory(&self, id: &str) -> Result<&Memory, String> {
        self.memories
            .iter()
            .find(|m| m.id == id)
            .ok_or_else(|| format!("未找到记忆版本 {id}"))
    }

    pub fn edit_memory(
        &mut self,
        parent: &str,
        node: &str,
        change: Edit,
    ) -> Result<(Catalog, String), String> {
        let base = self.version(parent)?;
        self.parent(base.role, Some(parent))?;
        let role = base.role;
        let mut catalog = base.agents.clone();
        let agent = catalog.get_mut(node).ok_or("该版本没有这个 Agent 节点")?;
        let note = match change {
            Edit::Write(text) => {
                check_text(&text)?;
                let id = format!("m{}", self.memories.len());
                let item = Memory {
                    id: id.clone(),
                    node: node.into(),
                    role,
                    signature: agent.signature.clone(),
                    from_version: parent.into(),
                    for_version: None,
                    parent: agent.memory.clone(),
                    digest: digest(text.as_bytes()),
                    text,
                };
                self.memories.push(item);
                agent.memory = Some(id.clone());
                format!("更新 {node} 的长期记忆 → {id}")
            }
            Edit::Restore(target) => {
                if agent.memory.as_deref().unwrap_or("empty") == target {
                    return Err("该节点已使用所选记忆".into());
                }
                let mut cursor = agent.memory.as_deref();
                while let Some(id) = cursor {
                    if id == target {
                        break;
                    }
                    cursor = self.memory(id)?.parent.as_deref();
                }
                if cursor.is_none() && target != "empty" {
                    return Err("只能回滚到本节点当前记忆的祖先或 empty".into());
                }
                agent.memory = cursor.map(str::to_owned);
                format!("回滚 {node} 的长期记忆 → {target}")
            }
        };
        Ok((catalog, note))
    }

    pub fn validate_memory(&self) -> Result<(), String> {
        if let Some(policy) = &self.agent_policy {
            if self.schema != 2
                || !(1..=128).contains(&policy.max_calls)
                || self.memories.len().saturating_sub(self.initial_memories)
                    > self.budget.saturating_mul(8)
            {
                return Err("Agent 任务格式或请求预算无效".into());
            }
        } else if self.full_researcher {
            if self.schema != 1
                || self.memories.len().saturating_sub(self.initial_memories)
                    > self.budget.saturating_mul(8)
                || self
                    .memories
                    .iter()
                    .any(|m| m.role != super::Role::Researcher)
                || self.versions.iter().any(|v| {
                    v.role == super::Role::Worker
                        && (!v.agents.is_empty() || v.agent_calls != 0 || v.agent_retries != 0)
                })
            {
                return Err("纯计算工作版不能使用研究员权限".into());
            }
        } else if self.schema != 1
            || !self.memories.is_empty()
            || self.versions.iter().any(|v| {
                !v.agents.is_empty()
                    || v.agent_calls > 0
                    || v.agent_retries > 0
                    || v.researcher_calls > 0
            })
        {
            return Err("纯计算任务不能包含 Agent 状态".into());
        } else {
            return Ok(());
        }
        for (index, m) in self.memories.iter().enumerate() {
            check_text(&m.text)?;
            let base = self.version(&m.from_version)?;
            let prior = base
                .agents
                .get(&m.node)
                .filter(|a| a.signature == m.signature);
            if let Some(target) = &m.for_version {
                let v = self.version(target)?;
                if v.parent.as_ref() != Some(&m.from_version)
                    || v.role != base.role
                    || v.agents.get(&m.node).and_then(|a| a.memory.as_ref()) != Some(&m.id)
                    || !v
                        .exploration
                        .as_ref()
                        .is_some_and(|c| c.memories.contains(&m.node))
                {
                    return Err("自动记忆没有对应的候选版本".into());
                }
            } else if prior.is_none() {
                return Err("记忆来源节点不存在".into());
            }
            // A private competition replay starts from an existing snapshot
            // with no earlier versions or accessible ancestor notes.
            let root = index < self.initial_memories
                && base.parent.is_none()
                && prior.and_then(|a| a.memory.as_ref()) == Some(&m.id);
            if m.id != format!("m{index}")
                || m.role != base.role
                || (if root {
                    None
                } else {
                    prior.and_then(|a| a.memory.as_ref())
                }) != m.parent.as_ref()
                || m.digest != digest(m.text.as_bytes())
                || m.parent
                    .as_ref()
                    .is_some_and(|id| !self.memories[..index].iter().any(|old| old.id == *id))
            {
                return Err("长期记忆内容或版本链损坏".into());
            }
        }
        for v in &self.versions {
            if v.agent_calls > self.agent_policy.as_ref().map_or(0, |p| p.max_calls)
                || v.researcher_calls > self.researcher_limit()
                || v.agent_retries > v.agent_calls
            {
                return Err("Agent 请求次数超限".into());
            }
            for (key, agent) in &v.agents {
                if let Some(id) = &agent.memory {
                    let m = self.memory(id)?;
                    if m.role != v.role || m.node != *key || m.signature != agent.signature {
                        return Err("节点引用了其他角色或职责的记忆".into());
                    }
                }
            }
        }
        Ok(())
    }
}

// JSON Pointer escaping keeps paths unambiguous even for authored IDs containing '/'.
pub fn key(calls: &[(String, String)], id: &str) -> String {
    calls
        .iter()
        .flat_map(|(call, sg)| [call.as_str(), sg.as_str()])
        .chain([id])
        .map(|part| part.replace('~', "~0").replace('/', "~1"))
        .collect::<Vec<_>>()
        .join("/")
}

pub fn inherit(mut fresh: Catalog, parent: &Catalog) -> Catalog {
    for (id, agent) in &mut fresh {
        agent.memory = parent
            .get(id)
            .filter(|p| p.signature == agent.signature)
            .and_then(|p| p.memory.clone());
    }
    fresh
}
