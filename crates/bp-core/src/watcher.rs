use crate::security::normalize_cmp;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileChangeKind {
    Modified,
    Deleted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeEvent {
    pub kind: FileChangeKind,
    pub tab_id: String,
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

pub type FileChangeCallback = Arc<dyn Fn(FileChangeEvent) + Send + Sync>;

#[derive(Debug, Clone)]
struct WatchedTab {
    tab_id: String,
    file: PathBuf,
    file_key: String,
    dir: PathBuf,
    last_digest: Option<String>,
}

pub fn sha256_text(text: &str) -> String {
    let mut h = Sha256::new();
    h.update(text.as_bytes());
    hex::encode(h.finalize())
}

pub struct NativeFileWatcher {
    tabs: Arc<Mutex<HashMap<String, WatchedTab>>>,
    watched_dirs: Mutex<HashSet<PathBuf>>,
    watcher: Mutex<Option<RecommendedWatcher>>,
}

impl NativeFileWatcher {
    pub fn new(on_change: FileChangeCallback) -> Result<Self, String> {
        let tabs: Arc<Mutex<HashMap<String, WatchedTab>>> = Arc::new(Mutex::new(HashMap::new()));
        let tabs_cb = tabs.clone();

        let watcher = RecommendedWatcher::new(
            move |res: notify::Result<Event>| {
                let Ok(event) = res else { return };
                if event.paths.is_empty() {
                    return;
                }
                let changed_keys: HashSet<String> =
                    event.paths.iter().map(|p| normalize_cmp(p)).collect();

                let candidates: Vec<WatchedTab> = {
                    let guard = tabs_cb.lock().unwrap();
                    guard
                        .values()
                        .filter(|t| changed_keys.contains(&t.file_key))
                        .cloned()
                        .collect()
                };

                for item in candidates {
                    match fs::read_to_string(&item.file) {
                        Ok(text) => {
                            let next_digest = sha256_text(&text);
                            let changed = {
                                let mut guard = tabs_cb.lock().unwrap();
                                if let Some(entry) = guard.get_mut(&item.tab_id) {
                                    if entry.last_digest.as_deref() == Some(next_digest.as_str()) {
                                        false
                                    } else {
                                        entry.last_digest = Some(next_digest.clone());
                                        true
                                    }
                                } else {
                                    false
                                }
                            };
                            if changed {
                                on_change(FileChangeEvent {
                                    kind: FileChangeKind::Modified,
                                    tab_id: item.tab_id,
                                    file: item.file.to_string_lossy().into_owned(),
                                    disk_digest: Some(next_digest),
                                    text: Some(text),
                                });
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                            let should_emit = {
                                let mut guard = tabs_cb.lock().unwrap();
                                if let Some(entry) = guard.get_mut(&item.tab_id) {
                                    if entry.last_digest.is_some() {
                                        entry.last_digest = None;
                                        true
                                    } else {
                                        false
                                    }
                                } else {
                                    false
                                }
                            };
                            if should_emit {
                                on_change(FileChangeEvent {
                                    kind: FileChangeKind::Deleted,
                                    tab_id: item.tab_id,
                                    file: item.file.to_string_lossy().into_owned(),
                                    disk_digest: None,
                                    text: None,
                                });
                            }
                        }
                        Err(_) => {}
                    }
                }
            },
            Config::default(),
        )
        .map_err(|e| format!("初始化原生文件监听器失败：{}", e))?;

        Ok(Self {
            tabs,
            watched_dirs: Mutex::new(HashSet::new()),
            watcher: Mutex::new(Some(watcher)),
        })
    }

    pub fn watch_tab(&self, tab_id: &str, file: &Path, known_digest: Option<String>) -> Result<(), String> {
        let canon = fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
        let dir = canon
            .parent()
            .map(|p| p.to_path_buf())
            .ok_or_else(|| "无法解析被监听文件的父目录".to_string())?;
        let digest = known_digest.or_else(|| fs::read_to_string(&canon).ok().map(|s| sha256_text(&s)));
        let item = WatchedTab {
            tab_id: tab_id.to_string(),
            file_key: normalize_cmp(&canon),
            file: canon,
            dir: dir.clone(),
            last_digest: digest,
        };
        {
            let mut guard = self.tabs.lock().unwrap();
            guard.insert(tab_id.to_string(), item);
        }
        let mut dirs = self.watched_dirs.lock().unwrap();
        if dirs.insert(dir.clone()) {
            if let Some(ref mut w) = *self.watcher.lock().unwrap() {
                let _ = w.watch(&dir, RecursiveMode::NonRecursive);
            }
        }
        Ok(())
    }

    pub fn unwatch_tab(&self, tab_id: &str) {
        let removed_dir = {
            let mut guard = self.tabs.lock().unwrap();
            let removed = guard.remove(tab_id);
            removed.and_then(|item| {
                let still_used = guard.values().any(|t| t.dir == item.dir);
                if still_used { None } else { Some(item.dir) }
            })
        };
        if let Some(dir) = removed_dir {
            let mut dirs = self.watched_dirs.lock().unwrap();
            if dirs.remove(&dir) {
                if let Some(ref mut w) = *self.watcher.lock().unwrap() {
                    let _ = w.unwatch(&dir);
                }
            }
        }
    }

    pub fn acknowledge_digest(&self, tab_id: &str, digest: &str) {
        if let Ok(mut guard) = self.tabs.lock() {
            if let Some(entry) = guard.get_mut(tab_id) {
                entry.last_digest = Some(digest.to_string());
            }
        }
    }
}
