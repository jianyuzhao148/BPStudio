//! Per-process policy for new image recipients in an authorized worker.
use crate::engine::{ExecError, NodeContext};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

pub(crate) const ENV: &str = "BP_STUDIO_TRIAL_IMAGE_PINS";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AssetGrant {
    pub provider: String,
    pub model: String,
    pub cli_path: PathBuf,
}

impl AssetGrant {
    pub(crate) fn validate(
        &self,
        settings: &crate::storage::ServiceSettingsRuntime,
        dependencies: &BTreeMap<PathBuf, String>,
    ) -> Result<(), String> {
        let service = settings
            .ai_providers
            .get(&self.provider)
            .ok_or("试跑图像服务未配置")?;
        if !self.cli_path.is_absolute()
            || !dependencies.contains_key(&self.cli_path)
            || self.provider != "codex"
            || self.model.trim().is_empty()
            || !matches!(service.auth_mode.as_str(), "codex-cli" | "cli")
            || Path::new(&service.cli_path) != self.cli_path
            || service.default_model != self.model
        {
            return Err("trialAssets 需要匹配已配置的 Codex CLI 和模型，程序绝对路径及摘要须列入 dependencies".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(crate) struct TrialImages {
    pub files: BTreeMap<PathBuf, String>,
    pub recipients: Vec<(Option<String>, String)>,
    pub assets: Option<AssetGrant>,
    pub outputs: Option<PathBuf>,
}

impl TrialImages {
    pub(crate) fn active() -> Result<Option<Self>, ExecError> {
        let Some(raw) = std::env::var_os(ENV) else {
            return Ok(None);
        };
        let grant: Self = serde_json::from_str(raw.to_str().unwrap_or_default())
            .map_err(|_| ExecError::Runtime("试跑图像授权无效".into()))?;
        if grant.assets.is_some() != grant.outputs.is_some()
            || grant.outputs.as_ref().is_some_and(|dir| {
                !dir.is_absolute() || dir.canonicalize().ok().as_ref() != Some(dir)
            })
        {
            return Err(ExecError::Runtime("试跑图像输出目录无效".into()));
        }
        Ok(Some(grant))
    }

    pub(crate) fn for_node(ctx: &NodeContext<'_>) -> Result<Option<Self>, ExecError> {
        let Some(grant) = Self::active()? else {
            return Ok(None);
        };
        let scope = ctx.subgraph_calls().last().map(|(_, id)| id.as_str());
        let applies = grant.assets.is_some()
            || grant
                .recipients
                .iter()
                .any(|(sg, id)| sg.as_deref() == scope && id == &ctx.indexed.node.id);
        Ok(applies.then_some(grant))
    }

    pub(crate) fn is_output(&self, path: &Path) -> bool {
        self.outputs
            .as_ref()
            .is_some_and(|root| path.starts_with(root))
            && path
                .file_name()
                .is_some_and(|s| !s.to_string_lossy().contains(':'))
            && path.extension().and_then(|s| s.to_str()).is_some_and(|s| {
                matches!(
                    s.to_ascii_lowercase().as_str(),
                    "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp"
                )
            })
    }

    pub(crate) fn can_read(&self, path: &Path) -> bool {
        self.files.contains_key(path) || self.is_output(path)
    }

    pub(crate) async fn read(&self, file: &Path) -> Result<Vec<u8>, ExecError> {
        if !self.can_read(file) {
            return Err(ExecError::Runtime(
                "试跑 Agent 请求了授权原图和本次输出目录之外的文件".into(),
            ));
        }
        let bytes = tokio::fs::read(file)
            .await
            .map_err(|e| ExecError::Runtime(format!("读取试跑原图失败：{e}")))?;
        if self.files.contains_key(file) {
            self.check(Some(file), &bytes)?;
        }
        Ok(bytes)
    }

    pub(super) fn check(
        &self,
        path: Option<&std::path::Path>,
        bytes: &[u8],
    ) -> Result<(), ExecError> {
        let hash = hex::encode(Sha256::digest(bytes));
        let ok = match path {
            Some(path) => self.files.get(path) == Some(&hash),
            None => self.files.values().any(|h| h == &hash),
        };
        if !ok {
            return Err(ExecError::Runtime("试跑 Agent 输入与已授权原图不符".into()));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn both_path_and_content_must_match_the_image_grant() {
        let mut g = TrialImages::default();
        let path = PathBuf::from("input.png");
        g.files
            .insert(path.clone(), hex::encode(Sha256::digest(b"original")));
        assert!(g.check(Some(&path), b"original").is_ok());
        assert!(g.check(None, b"original").is_ok());
        assert!(g.check(Some(&path), b"changed").is_err());
        assert!(g.check(None, b"changed").is_err());
        assert!(g
            .check(Some(std::path::Path::new("different.png")), b"original")
            .is_err());
    }
}
