use crate::runtime::RuntimeBridge;
use bp_core::builtins::create_builtin_registry;
use bp_core::engine::{CancelToken, CoreRegistry, ResumeDecision};
use bp_core::storage::NativeStores;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use tokio::sync::{oneshot, Mutex};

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

pub struct NativeRunHandle {
    pub cancel: CancelToken,
    pub pending_pause: Arc<Mutex<Option<(String, oneshot::Sender<ResumeDecision>)>>>,
}

pub struct AppState {
    #[allow(dead_code)]
    pub user_data_dir: PathBuf,
    pub app_root_dir: PathBuf,
    pub dirty: AtomicBool,
    pub closing_confirmed: AtomicBool,
    pub stopping_for_exit: AtomicBool,
    pub active_runs: AtomicUsize,
    pub native_run_count: AtomicUsize,
    pub active_watchers: AtomicUsize,
    pub locations: RwLock<HashMap<String, TabLocation>>,
    pub stores: NativeStores,
    pub core_registry: Arc<CoreRegistry>,
    pub native_runs: Arc<Mutex<HashMap<String, NativeRunHandle>>>,
    pub runtime: Arc<RuntimeBridge>,
}

impl AppState {
    pub fn new(user_data_dir: PathBuf, app_root_dir: PathBuf, runtime: Arc<RuntimeBridge>) -> Self {
        let stores = NativeStores::new(&user_data_dir);
        let core_registry = Arc::new(create_builtin_registry());
        Self {
            user_data_dir,
            app_root_dir,
            dirty: AtomicBool::new(false),
            closing_confirmed: AtomicBool::new(false),
            stopping_for_exit: AtomicBool::new(false),
            active_runs: AtomicUsize::new(0),
            native_run_count: AtomicUsize::new(0),
            active_watchers: AtomicUsize::new(0),
            locations: RwLock::new(HashMap::new()),
            stores,
            core_registry,
            native_runs: Arc::new(Mutex::new(HashMap::new())),
            runtime,
        }
    }

    pub fn total_active_runs(&self) -> usize {
        self.active_runs.load(Ordering::SeqCst) + self.native_run_count.load(Ordering::SeqCst)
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

    pub async fn cancel_all_native_runs(&self) {
        let guard = self.native_runs.lock().await;
        for handle in guard.values() {
            handle.cancel.cancel();
        }
    }
}
