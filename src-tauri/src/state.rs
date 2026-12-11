use crate::documents::NativeDocuments;
use crate::live_sync::NativeLiveSync;
use crate::plugins::NativePluginManager;
use crate::settings::NativeServiceSettings;
use bp_core::engine::{CancelToken, ResumeDecision};
use bp_core::replay_spill::ReplaySpillStore;
use bp_core::storage::NativeStores;
use bp_core::trigger_watch::{TriggerStateStore, TriggerWatchHandle};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::sync::{oneshot, Mutex};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabLocation {
    #[allow(dead_code)]
    pub tab_id: String,
    #[allow(dead_code)]
    pub file: Option<String>,
    pub workspace: Option<String>,
    #[serde(default)]
    pub imported_files: Vec<String>,
}

pub struct NativeRunHandle {
    pub tab_id: String,
    pub cancel: CancelToken,
    pub pending_pause: Arc<Mutex<Option<(String, oneshot::Sender<ResumeDecision>)>>>,
}

pub struct AppState {
    #[allow(dead_code)]
    pub user_data_dir: PathBuf,
    pub app_root_dir: PathBuf,
    pub window_visible: AtomicBool,
    pub dirty: AtomicBool,
    pub closing_confirmed: AtomicBool,
    pub stopping_for_exit: AtomicBool,
    pub native_run_count: AtomicUsize,
    pub native_watcher_count: AtomicUsize,
    pub stores: NativeStores,
    pub replay_spill: Arc<ReplaySpillStore>,
    pub trigger_state: Arc<TriggerStateStore>,
    pub settings: Arc<NativeServiceSettings>,
    pub plugins: Arc<NativePluginManager>,
    pub documents: Arc<NativeDocuments>,
    pub live_sync: Arc<NativeLiveSync>,
    pub native_runs: Arc<Mutex<HashMap<String, NativeRunHandle>>>,
    pub native_watchers: Arc<Mutex<HashMap<String, Arc<TriggerWatchHandle>>>>,
}

impl AppState {
    pub fn new(
        user_data_dir: PathBuf,
        app_root_dir: PathBuf,
        master_key_hex: Option<String>,
        live_sync: Arc<NativeLiveSync>,
    ) -> Self {
        let stores = NativeStores::new(&user_data_dir);
        let replay_spill = Arc::new(ReplaySpillStore::new(user_data_dir.join("replay-spill")));
        let trigger_state = Arc::new(TriggerStateStore::new(
            user_data_dir.join("trigger-state.json"),
        ));
        let settings = Arc::new(NativeServiceSettings::new(
            user_data_dir.clone(),
            master_key_hex,
        ));
        let plugins = Arc::new(NativePluginManager::new(&settings));
        let documents = Arc::new(NativeDocuments::new(&user_data_dir));
        Self {
            user_data_dir,
            app_root_dir,
            window_visible: AtomicBool::new(true),
            dirty: AtomicBool::new(false),
            closing_confirmed: AtomicBool::new(false),
            stopping_for_exit: AtomicBool::new(false),
            native_run_count: AtomicUsize::new(0),
            native_watcher_count: AtomicUsize::new(0),
            stores,
            replay_spill,
            trigger_state,
            settings,
            plugins,
            documents,
            live_sync,
            native_runs: Arc::new(Mutex::new(HashMap::new())),
            native_watchers: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn total_active_runs(&self) -> usize {
        self.native_run_count.load(Ordering::SeqCst)
    }

    pub fn total_active_watchers(&self) -> usize {
        self.native_watcher_count.load(Ordering::SeqCst)
    }

    pub async fn stop_all_native_watchers(&self) {
        let handles: Vec<(String, Arc<TriggerWatchHandle>)> = {
            let mut g = self.native_watchers.lock().await;
            g.drain().collect()
        };
        self.native_watcher_count.store(0, Ordering::SeqCst);
        for (tab_id, handle) in handles {
            handle.stop().await;
            self.live_sync.publish_watch_stopped(&tab_id).await;
        }
    }

    pub fn get_location(&self, tab_id: &str) -> Option<TabLocation> {
        self.documents.location(tab_id)
    }

    pub async fn has_native_tab_run(&self, tab_id: &str) -> bool {
        let guard = self.native_runs.lock().await;
        guard.values().any(|h| h.tab_id == tab_id)
    }

    pub async fn cancel_all_native_runs(&self) {
        let guard = self.native_runs.lock().await;
        for handle in guard.values() {
            handle.cancel.cancel();
        }
    }
}
