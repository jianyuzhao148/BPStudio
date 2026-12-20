use crate::documents::NativeDocuments;
use crate::live_sync::NativeLiveSync;
use crate::plugins::NativePluginManager;
use crate::settings::NativeServiceSettings;
use bp_core::host_runtime::HostRuntime;
use bp_core::replay_spill::ReplaySpillStore;
use bp_core::storage::NativeStores;
use bp_core::trigger_watch::TriggerStateStore;
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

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

pub struct AppState {
    #[allow(dead_code)]
    pub user_data_dir: PathBuf,
    pub window_visible: AtomicBool,
    pub dirty: AtomicBool,
    pub closing_confirmed: AtomicBool,
    pub stopping_for_exit: AtomicBool,
    pub runtime: Arc<HostRuntime>,
    pub stores: NativeStores,
    pub replay_spill: Arc<ReplaySpillStore>,
    pub trigger_state: Arc<TriggerStateStore>,
    pub settings: Arc<NativeServiceSettings>,
    pub plugins: Arc<NativePluginManager>,
    pub documents: Arc<NativeDocuments>,
    pub live_sync: Arc<NativeLiveSync>,
}

impl AppState {
    pub fn new(
        user_data_dir: PathBuf,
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
        let plugins = Arc::new(NativePluginManager::new(settings.clone()));
        let documents = Arc::new(NativeDocuments::new(&user_data_dir));
        Self {
            user_data_dir,
            window_visible: AtomicBool::new(true),
            dirty: AtomicBool::new(false),
            closing_confirmed: AtomicBool::new(false),
            stopping_for_exit: AtomicBool::new(false),
            runtime: HostRuntime::new(),
            stores,
            replay_spill,
            trigger_state,
            settings,
            plugins,
            documents,
            live_sync,
        }
    }

    pub fn total_active_runs(&self) -> usize {
        self.runtime.active_run_count()
    }

    pub fn total_active_watchers(&self) -> usize {
        self.runtime.active_watcher_count()
    }

    pub async fn stop_all_native_watchers(&self) {
        for tab_id in self.runtime.stop_all_watchers().await {
            self.live_sync.publish_watch_stopped(&tab_id).await;
        }
    }

    pub fn get_location(&self, tab_id: &str) -> Option<TabLocation> {
        self.documents.location(tab_id)
    }

    pub async fn has_native_tab_run(&self, tab_id: &str) -> bool {
        self.runtime.has_active_run_for_tab(tab_id).await
    }

    pub async fn cancel_all_native_runs(&self) {
        self.runtime.cancel_all_runs().await;
    }
}
