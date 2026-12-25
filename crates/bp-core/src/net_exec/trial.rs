//! Only the explicitly authorized cycle worker sets this policy. The launcher
//! owns isolation. The engine never falls back to executing a routed command.
use crate::engine::{ExecError, NodeContext};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tokio::process::Command;

pub(crate) const ENV: &str = "BP_STUDIO_TRIAL_EXEC";
pub(crate) const JSON_ROOT: &str = "BP_STUDIO_TRIAL_JSON_ROOT";

/// A trial policy belongs to one BP worker only. Never inherit a parent
/// invocation's policy or forward it through a child environment allowlist.
pub(crate) fn clear_policy(cmd: &mut Command) {
    for key in [
        ENV,
        JSON_ROOT,
        crate::ai_http::trial_images::ENV,
        crate::code_script::TRIAL_JS_TIMEOUT,
    ] {
        cmd.env_remove(key);
    }
}

#[test]
fn worker_drops_inherited_trial_settings_before_applying_its_own() {
    let mut child = Command::new("test-child");
    for name in [
        ENV,
        JSON_ROOT,
        crate::ai_http::trial_images::ENV,
        crate::code_script::TRIAL_JS_TIMEOUT,
    ] {
        child.env(name, "stale");
    }
    clear_policy(&mut child);
    let entries = child.as_std().get_envs().collect::<Vec<_>>();
    assert_eq!(entries.len(), 4);
    assert!(entries.iter().all(|(_, v)| v.is_none()));
    child.env(JSON_ROOT, "current");
    assert_eq!(
        child
            .as_std()
            .get_envs()
            .filter(|(_, v)| v.is_some())
            .count(),
        1
    );
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Launcher {
    pub executable: PathBuf,
    #[serde(default)]
    pub args: Vec<String>,
    pub programs: Vec<PathBuf>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Routing {
    pub launcher: Launcher,
    pub outputs: PathBuf,
    pub nodes: Vec<(Option<String>, String)>,
}

impl Routing {
    fn command(&self, program: &str, cwd: &Path) -> Result<Command, ExecError> {
        let dir = cwd
            .canonicalize()
            .map_err(|e| ExecError::Runtime(e.to_string()))?;
        let outputs = self
            .outputs
            .canonicalize()
            .unwrap_or_else(|_| self.outputs.clone());
        if !crate::security::is_inside_dir(&outputs, &dir) || !dir.is_dir() {
            return Err(ExecError::Runtime(
                "新增试跑命令的工作目录必须位于本次 outputs 内".into(),
            ));
        }
        let program = self
            .launcher
            .programs
            .iter()
            .find(|p| p.as_path() == Path::new(program))
            .ok_or_else(|| ExecError::Runtime("新增试跑命令未获授权".into()))?;
        let mut cmd = Command::new(&self.launcher.executable);
        cmd.current_dir(
            self.launcher
                .executable
                .parent()
                .ok_or_else(|| ExecError::Runtime("试跑启动器路径无效".into()))?,
        )
        .args(&self.launcher.args)
        .arg(dir)
        .arg(program);
        Ok(cmd)
    }
}

pub(super) fn command(
    ctx: &NodeContext<'_>,
    program: &str,
    cwd: &Path,
) -> Result<Command, ExecError> {
    if let Some(raw) = std::env::var_os(ENV) {
        let route: Routing = serde_json::from_str(raw.to_str().unwrap_or_default())
            .map_err(|_| ExecError::Runtime("试跑命令授权无效".into()))?;
        let scope = ctx.subgraph_id();
        if route
            .nodes
            .iter()
            .any(|(sg, id)| sg.as_deref() == scope && id == &ctx.indexed.node.id)
        {
            return route.command(program, cwd);
        }
    }
    let mut cmd = Command::new(program);
    cmd.current_dir(cwd);
    Ok(cmd)
}
