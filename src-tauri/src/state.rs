use crate::runtime::RuntimeBridge;
use crate::storage::NativeStores;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::{Arc, RwLock};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabLocation {
    pub tab_id: String,
    #[allow(dead_code)]
    pub file: Option<String>,
    pub workspace: Option<String>,
    #[serde(default)]
    pub imported_files: Vec<String>,
}

pub struct AppState {
    #[allow(dead_code)]
    pub user_data_dir: PathBuf,
    pub app_root_dir: PathBuf,
    pub dirty: AtomicBool,
    pub closing_confirmed: AtomicBool,
    pub stopping_for_exit: AtomicBool,
    pub active_runs: AtomicUsize,
    pub active_watchers: AtomicUsize,
    pub locations: RwLock<HashMap<String, TabLocation>>,
    pub stores: NativeStores,
    pub runtime: Arc<RuntimeBridge>,
}

impl AppState {
    pub fn new(user_data_dir: PathBuf, app_root_dir: PathBuf, runtime: Arc<RuntimeBridge>) -> Self {
        let stores = NativeStores::new(&user_data_dir);
        Self {
            user_data_dir,
            app_root_dir,
            dirty: AtomicBool::new(false),
            closing_confirmed: AtomicBool::new(false),
            stopping_for_exit: AtomicBool::new(false),
            active_runs: AtomicUsize::new(0),
            active_watchers: AtomicUsize::new(0),
            locations: RwLock::new(HashMap::new()),
            stores,
            runtime,
        }
    }

    pub fn update_locations(&self, items: Vec<TabLocation>) {
        if let Ok(mut guard) = self.locations.write() {
            guard.clear();
            for item in items {
                guard.insert(item.tab_id.clone(), item);
            }
        }
    }

    pub fn get_location(&self, tab_id: &str) -> Option<TabLocation> {
        self.locations
            .read()
            .ok()
            .and_then(|guard| guard.get(tab_id).cloned())
    }
}
