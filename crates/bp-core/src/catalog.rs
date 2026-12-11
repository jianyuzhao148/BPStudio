//! Single source of truth for BP Studio's builtin 61-node standard library catalog
//! and default AI provider presets, embedded directly inside `bp-core` with zero JS build dependency.

use crate::builtins::create_builtin_registry;
use crate::engine::CoreRegistry;
use serde_json::{json, Value};
use std::sync::OnceLock;

pub const BUILTIN_CATALOG_RAW: &str = include_str!("../data/builtin-catalog.json");
pub const SETTINGS_PRESETS_RAW: &str = include_str!("../data/settings-presets.json");

pub fn builtin_catalog_ref() -> &'static Value {
    static CACHE: OnceLock<Value> = OnceLock::new();
    CACHE.get_or_init(|| serde_json::from_str(BUILTIN_CATALOG_RAW).unwrap_or_else(|_| json!({})))
}

pub fn settings_presets_ref() -> &'static Value {
    static CACHE: OnceLock<Value> = OnceLock::new();
    CACHE.get_or_init(|| serde_json::from_str(SETTINGS_PRESETS_RAW).unwrap_or_else(|_| json!({})))
}

pub fn builtin_catalog_value() -> Value {
    builtin_catalog_ref().clone()
}

pub fn settings_presets_value() -> Value {
    settings_presets_ref().clone()
}

/// Creates the 61-node builtin `CoreRegistry` pre-hydrated with complete form fields,
/// dynamic `audit.byConfig` risk tiers, script aliases, and file-import metadata.
pub fn create_hydrated_builtin_registry() -> CoreRegistry {
    let mut reg = create_builtin_registry();
    reg.hydrate_metadata_from_catalog(builtin_catalog_ref());
    reg
}
