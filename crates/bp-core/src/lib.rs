pub mod audit;
pub mod agent_tools;
pub mod ai_http;
pub mod builtins;
pub mod catalog;
pub mod cli_runners;
pub mod code_script;
pub mod compiler;
pub mod cron;
pub mod crypto;
pub mod diagnostics;
pub mod dts;
pub mod editor;
pub mod engine;
pub mod evolution;
pub mod engineering;
pub mod ext_plugin;
mod external;
mod file_targets;
pub mod formats;
pub mod host_runtime;
pub mod layout;
pub mod live_tasks;
pub mod mcp_bridge;
pub mod net_exec;
pub mod ports;
pub mod replay_spill;
pub mod script;
pub mod security;
pub mod storage;
mod subgraphs;
pub mod test_outputs;
pub mod trigger_watch;
pub mod triggers;
pub mod types;
pub mod watcher;
pub mod workspace_diff;

pub const BLUEPRINT_EXT: &str = ".bp";
pub const BLUEPRINT_EXT_NAME: &str = "bp";
pub(crate) const MAX_EXTERNAL_BLUEPRINT_DEPTH: usize = 5;

pub fn is_blueprint_path(path: impl AsRef<std::path::Path>) -> bool {
    let path = path.as_ref();
    if let Some(raw) = path.to_str() {
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.ends_with(['/', '\\']) {
            return false;
        }
        return std::path::Path::new(trimmed)
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case(BLUEPRINT_EXT_NAME));
    }
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case(BLUEPRINT_EXT_NAME))
}

pub fn strip_blueprint_ext(name: &str) -> &str {
    if name.len() > BLUEPRINT_EXT.len() {
        let split = name.len() - BLUEPRINT_EXT.len();
        if name.is_char_boundary(split) && name[split..].eq_ignore_ascii_case(BLUEPRINT_EXT) {
            return &name[..split];
        }
    }
    name
}


#[cfg(test)]
mod lib_tests;
