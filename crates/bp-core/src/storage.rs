use crate::crypto::{
    decrypt_bpta1_value, decrypt_secret, encrypt_secret, load_or_create_master_key_hex,
};
use crate::engine::{AiAgentProfile, AiProviderConfig, McpServerConfig, SkillConfig};
use crate::ext_plugin::ExternalPluginLaunch;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::fs;
use tokio::sync::Mutex;
use uuid::Uuid;

const MAX_RUN_HISTORY: usize = 30;
const MAX_CACHE_BLUEPRINTS: usize = 20;
const MAX_CACHE_BYTES: usize = 8 * 1024 * 1024;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn cache_key_hash(cache_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(cache_key.as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest.chars().take(24).collect()
}

pub async fn atomic_write_string(target: &Path, content: &str, prefix: &str) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("无法创建目录 {}: {}", parent.display(), e))?;
    }
    let tmp_name = format!("{}{}-{}.tmp", prefix, std::process::id(), Uuid::new_v4());
    let tmp_path = target
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(tmp_name);
    fs::write(&tmp_path, content.as_bytes())
        .await
        .map_err(|e| format!("无法写入临时文件 {}: {}", tmp_path.display(), e))?;
    if let Err(err) = fs::rename(&tmp_path, target).await {
        let _ = fs::remove_file(target).await;
        if let Err(err2) = fs::rename(&tmp_path, target).await {
            let _ = fs::remove_file(&tmp_path).await;
            return Err(format!(
                "无法原子替换 {}: {} / {}",
                target.display(),
                err,
                err2
            ));
        }
    }
    Ok(())
}

pub struct NativeStores {
    user_data_dir: PathBuf,
    drafts_file: PathBuf,
    run_history_file: PathBuf,
    run_cache_dir: PathBuf,
    settings_file: PathBuf,
    drafts_lock: Mutex<()>,
    history_lock: Mutex<()>,
    cache_lock: Mutex<()>,
    settings_lock: Mutex<()>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StoredProviderEntry {
    pub id: String,
    pub name: String,
    pub kind: String, // "openai" | "gemini" | "anthropic"
    pub base_url: String,
    pub default_model: String,
    #[serde(default)]
    pub auth_mode: String, // "api-key" | "cli"
    /// Decrypted in memory; cleared and replaced with `api_key_enc` before writing to disk.
    #[serde(skip_serializing, default)]
    pub api_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_enc: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSettings {
    #[serde(default = "default_providers")]
    pub providers: Vec<StoredProviderEntry>,
    #[serde(default)]
    pub exec_env_allowlist: Vec<String>,
    #[serde(default)]
    pub external_plugins: Vec<ExternalPluginLaunch>,
    #[serde(default)]
    pub recent_files: Vec<String>,
}

pub fn default_providers() -> Vec<StoredProviderEntry> {
    vec![
        StoredProviderEntry {
            id: "openai".to_string(),
            name: "OpenAI / Codex".to_string(),
            kind: "openai".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            default_model: "gpt-4.1-mini".to_string(),
            auth_mode: "api-key".to_string(),
            api_key: String::new(),
            api_key_enc: None,
        },
        StoredProviderEntry {
            id: "deepseek".to_string(),
            name: "DeepSeek".to_string(),
            kind: "openai".to_string(),
            base_url: "https://api.deepseek.com/v1".to_string(),
            default_model: "deepseek-chat".to_string(),
            auth_mode: "api-key".to_string(),
            api_key: String::new(),
            api_key_enc: None,
        },
        StoredProviderEntry {
            id: "gemini".to_string(),
            name: "Google Gemini".to_string(),
            kind: "gemini".to_string(),
            base_url: "https://generativelanguage.googleapis.com".to_string(),
            default_model: "gemini-2.5-flash".to_string(),
            auth_mode: "api-key".to_string(),
            api_key: String::new(),
            api_key_enc: None,
        },
        StoredProviderEntry {
            id: "anthropic".to_string(),
            name: "Anthropic Claude".to_string(),
            kind: "anthropic".to_string(),
            base_url: "https://api.anthropic.com".to_string(),
            default_model: "claude-sonnet-4-20250514".to_string(),
            auth_mode: "api-key".to_string(),
            api_key: String::new(),
            api_key_enc: None,
        },
        StoredProviderEntry {
            id: "custom".to_string(),
            name: "自定义 OpenAI 兼容".to_string(),
            kind: "openai".to_string(),
            base_url: "http://127.0.0.1:11434/v1".to_string(),
            default_model: "qwen2.5:14b".to_string(),
            auth_mode: "api-key".to_string(),
            api_key: String::new(),
            api_key_enc: None,
        },
    ]
}

impl Default for NativeSettings {
    fn default() -> Self {
        Self {
            providers: default_providers(),
            exec_env_allowlist: Vec::new(),
            external_plugins: Vec::new(),
            recent_files: Vec::new(),
        }
    }
}

impl NativeSettings {
    pub fn to_runtime_ai_providers(&self) -> HashMap<String, AiProviderConfig> {
        let mut map = HashMap::new();
        for p in &self.providers {
            let cfg = AiProviderConfig {
                kind: p.kind.clone(),
                base_url: p.base_url.clone(),
                api_key: p.api_key.clone(),
                default_model: p.default_model.clone(),
                auth_mode: p.auth_mode.clone(),
                cli_path: String::new(),
                sandbox: "read-only".to_string(),
            };
            map.insert(p.id.clone(), cfg.clone());
            if p.id == "openai" {
                map.insert("codex".to_string(), cfg);
            }
        }
        map
    }
}

/// Resolves the default per-user BP Studio data directory (OS-appropriate without GUI crate deps).
pub fn default_user_data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("BP_STUDIO_USER_DATA") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    #[cfg(windows)]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("BP Studio");
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
            if !xdg.trim().is_empty() {
                return PathBuf::from(xdg).join("BP Studio");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            return PathBuf::from(home).join(".config").join("BP Studio");
        }
    }
    std::env::temp_dir().join("bp-studio-data")
}

impl NativeStores {
    pub fn new(user_data_dir: &Path) -> Self {
        Self {
            user_data_dir: user_data_dir.to_path_buf(),
            drafts_file: user_data_dir.join("session-drafts.json"),
            run_history_file: user_data_dir.join("run-history.json"),
            run_cache_dir: user_data_dir.join("run-caches"),
            settings_file: user_data_dir.join("native-settings.json"),
            drafts_lock: Mutex::new(()),
            history_lock: Mutex::new(()),
            cache_lock: Mutex::new(()),
            settings_lock: Mutex::new(()),
        }
    }

    pub fn load_settings_sync(&self) -> NativeSettings {
        let raw = match std::fs::read_to_string(&self.settings_file) {
            Ok(s) => s,
            Err(_) => return NativeSettings::default(),
        };
        let mut settings: NativeSettings = serde_json::from_str(&raw).unwrap_or_default();
        if settings.providers.is_empty() {
            settings.providers = default_providers();
        }
        if let Some(key) = load_or_create_master_key_hex(&self.user_data_dir) {
            for p in &mut settings.providers {
                if let Some(ref enc) = p.api_key_enc {
                    if let Ok(plain) = decrypt_secret(&key, enc) {
                        p.api_key = plain;
                    }
                }
            }
        }
        settings
    }

    pub fn save_settings_sync(&self, settings: &NativeSettings) -> Result<(), String> {
        let key = load_or_create_master_key_hex(&self.user_data_dir)
            .ok_or_else(|| "无法读取或创建本机加密主密钥".to_string())?;
        let mut to_store = settings.clone();
        for p in &mut to_store.providers {
            if !p.api_key.trim().is_empty() {
                p.api_key_enc = Some(encrypt_secret(&key, p.api_key.trim())?);
            } else {
                p.api_key_enc = None;
            }
            p.api_key.clear();
        }
        let text = serde_json::to_string_pretty(&to_store).map_err(|e| e.to_string())?;
        if let Some(parent) = self.settings_file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let tmp = self
            .settings_file
            .with_file_name(format!(".settings-{}-{}.tmp", std::process::id(), Uuid::new_v4()));
        std::fs::write(&tmp, text.as_bytes()).map_err(|e| e.to_string())?;
        if std::fs::rename(&tmp, &self.settings_file).is_err() {
            let _ = std::fs::remove_file(&self.settings_file);
            std::fs::rename(&tmp, &self.settings_file).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub async fn save_settings(&self, settings: &NativeSettings) -> Result<(), String> {
        let _guard = self.settings_lock.lock().await;
        self.save_settings_sync(settings)
    }

    pub async fn load_drafts(&self) -> Value {
        match fs::read_to_string(&self.drafts_file).await {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(v) if v.is_object() => v,
                _ => Value::Null,
            },
            Err(_) => Value::Null,
        }
    }

    pub async fn save_drafts(&self, payload: Value) -> Result<bool, String> {
        let valid = payload
            .as_object()
            .and_then(|o| o.get("tabs"))
            .map(|t| t.is_array())
            .unwrap_or(false);
        if !valid {
            return Err("会话草稿格式无效".to_string());
        }
        let text = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        let _guard = self.drafts_lock.lock().await;
        atomic_write_string(&self.drafts_file, &text, ".drafts-").await?;
        Ok(true)
    }

    pub async fn run_history(&self) -> Vec<Value> {
        match fs::read_to_string(&self.run_history_file).await {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(Value::Array(arr)) => arr.into_iter().take(MAX_RUN_HISTORY).collect(),
                _ => Vec::new(),
            },
            Err(_) => Vec::new(),
        }
    }

    pub async fn record_run(&self, entry: Value) -> Vec<Value> {
        let _guard = self.history_lock.lock().await;
        let mut entries = self.run_history().await;
        if !entry.is_object() {
            return entries;
        }
        let run_id = entry
            .get("runId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        if let Some(ref rid) = run_id {
            entries.retain(|item| item.get("runId").and_then(|v| v.as_str()) != Some(rid.as_str()));
        }
        entries.insert(0, entry);
        entries.truncate(MAX_RUN_HISTORY);
        if let Ok(text) = serde_json::to_string_pretty(&entries) {
            let _ = atomic_write_string(&self.run_history_file, &text, ".runs-").await;
        }
        entries
    }

    pub async fn load_run_cache(&self, cache_key: &str) -> Value {
        let trimmed = cache_key.trim();
        if trimmed.is_empty() {
            return Value::Null;
        }
        let file = self
            .run_cache_dir
            .join(format!("{}.json", cache_key_hash(trimmed)));
        match fs::read_to_string(&file).await {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(v) if v.is_object() => v,
                _ => Value::Null,
            },
            Err(_) => Value::Null,
        }
    }

    pub async fn save_run_cache(&self, cache_key: &str, payload: Value) -> bool {
        let trimmed = cache_key.trim();
        if trimmed.is_empty() || !payload.is_object() {
            return false;
        }
        let _guard = self.cache_lock.lock().await;
        let hash = cache_key_hash(trimmed);
        let updated_at = now_ms();
        let pins = payload
            .get("pins")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let node_runs = payload
            .get("nodeRuns")
            .filter(|v| v.is_array())
            .cloned()
            .unwrap_or_else(|| json!([]));
        let mut replay_history: Vec<Value> = payload
            .get("replayHistory")
            .and_then(|v| v.as_array())
            .map(|arr| {
                let start = arr.len().saturating_sub(40);
                arr[start..].to_vec()
            })
            .unwrap_or_default();

        let serialize = |rh: &[Value]| -> Option<String> {
            let rec = json!({
                "version": 1,
                "key": trimmed,
                "updatedAt": updated_at,
                "pins": pins,
                "nodeRuns": node_runs,
                "replayHistory": rh,
            });
            serde_json::to_string(&rec).ok()
        };

        let mut serialized = match serialize(&replay_history) {
            Some(s) => s,
            None => return false,
        };
        if serialized.len() > MAX_CACHE_BYTES {
            let start = replay_history.len().saturating_sub(10);
            replay_history = replay_history[start..].to_vec();
            serialized = match serialize(&replay_history) {
                Some(s) => s,
                None => return false,
            };
        }
        if serialized.len() > MAX_CACHE_BYTES {
            replay_history.clear();
            serialized = match serialize(&replay_history) {
                Some(s) => s,
                None => return false,
            };
        }
        if serialized.len() > MAX_CACHE_BYTES {
            return false;
        }

        let target = self.run_cache_dir.join(format!("{}.json", hash));
        if atomic_write_string(&target, &serialized, ".runcache-")
            .await
            .is_err()
        {
            return false;
        }

        let index_file = self.run_cache_dir.join("index.json");
        let mut current: Vec<Value> = match fs::read_to_string(&index_file).await {
            Ok(raw) => serde_json::from_str::<Vec<Value>>(&raw).unwrap_or_default(),
            Err(_) => Vec::new(),
        };
        current.retain(|item| item.get("hash").and_then(|v| v.as_str()) != Some(hash.as_str()));
        current.insert(
            0,
            json!({ "hash": hash, "key": trimmed, "updatedAt": updated_at }),
        );
        let evicted: Vec<Value> = if current.len() > MAX_CACHE_BLUEPRINTS {
            current.split_off(MAX_CACHE_BLUEPRINTS)
        } else {
            Vec::new()
        };
        if let Ok(idx_text) = serde_json::to_string_pretty(&current) {
            let _ = atomic_write_string(&index_file, &idx_text, ".runcache-").await;
        }
        for item in evicted {
            if let Some(h) = item.get("hash").and_then(|v| v.as_str()) {
                let _ = fs::remove_file(self.run_cache_dir.join(format!("{}.json", h))).await;
            }
        }
        true
    }
}

/// Decrypted runtime view of `service-settings.json` (100% compatible with Electron / Tauri Node).
#[derive(Debug, Clone, Default)]
pub struct ServiceSettingsRuntime {
    pub ai_providers: HashMap<String, AiProviderConfig>,
    // Auth overrides must not pass the HTTP fallback model to CLI runners.
    implicit_models: std::collections::HashSet<String>,
    pub ai_agents: HashMap<String, AiAgentProfile>,
    pub ai_skills: HashMap<String, SkillConfig>,
    pub ai_mcp_servers: HashMap<String, McpServerConfig>,
    pub allowed_exec_env_vars: Vec<String>,
    /// User-selected replacement for the desktop plugin folder, subject to its trust policy.
    pub plugin_directory: Option<PathBuf>,
    pub allow_external_plugins: bool,
    pub trusted_plugin_ids: Vec<String>,
    pub disabled_plugin_ids: Vec<String>,
    /// Decrypted per-plugin saved configuration (`pluginConfigs`), secrets resolved.
    pub plugin_configs: HashMap<String, serde_json::Map<String, Value>>,
}

impl ServiceSettingsRuntime {
    pub fn override_auth(&mut self, id: &str, mode: &str) {
        let cfg = self.ai_providers.entry(id.to_owned()).or_insert_with(|| AiProviderConfig {
            kind: provider_protocol_to_kind(id, None),
            ..Default::default()
        });
        cfg.auth_mode = mode.to_owned();
        if self.implicit_models.contains(id) {
            cfg.default_model = fallback_model(id, mode).to_owned();
        }
    }

    pub fn primary_plugin_dir(&self, user_data_dir: &Path) -> PathBuf {
        self.plugin_directory
            .clone()
            .unwrap_or_else(|| user_data_dir.join("plugins"))
    }
}

fn provider_protocol_to_kind(id: &str, protocol: Option<&str>) -> String {
    match protocol.unwrap_or("") {
        "gemini" => "gemini".to_string(),
        "anthropic" => "anthropic".to_string(),
        "openai-chat" | "openai-responses" => "openai".to_string(),
        _ => match id {
            "gemini" => "gemini".to_string(),
            "anthropic" => "anthropic".to_string(),
            _ => "openai".to_string(),
        },
    }
}

fn default_provider_endpoint_and_model(id: &str) -> (&'static str, &'static str, &'static [&'static str]) {
    match id {
        "codex" | "openai" => (
            "https://api.openai.com/v1/responses",
            "gpt-4.1-mini",
            &["OPENAI_API_KEY"],
        ),
        "gemini" => (
            "https://generativelanguage.googleapis.com/v1beta/models",
            "gemini-2.5-flash",
            &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        ),
        "deepseek" => (
            "https://api.deepseek.com/v1/chat/completions",
            "deepseek-chat",
            &["DEEPSEEK_API_KEY"],
        ),
        "anthropic" => (
            "https://api.anthropic.com/v1/messages",
            "claude-sonnet-4-5",
            &["ANTHROPIC_API_KEY"],
        ),
        "custom" => (
            "http://127.0.0.1:11434/v1/chat/completions",
            "qwen2.5-coder",
            &["CUSTOM_LLM_API_KEY"],
        ),
        _ => ("", "", &[]),
    }
}

fn env_api_key_for(keys: &[&str]) -> String {
    for k in keys {
        if let Ok(v) = std::env::var(k) {
            if !v.trim().is_empty() {
                return v.trim().to_string();
            }
        }
    }
    String::new()
}

fn fallback_model(id: &str, auth: &str) -> &'static str {
    if (matches!(id, "codex" | "openai")
        && (auth.eq_ignore_ascii_case("codex-cli") || auth.eq_ignore_ascii_case("cli")))
        || (id == "gemini"
            && (auth.eq_ignore_ascii_case("antigravity-cli") || auth.eq_ignore_ascii_case("cli")))
    {
        ""
    } else {
        default_provider_endpoint_and_model(id).1
    }
}

/// Reads and decrypts `service-settings.json` natively in Rust without starting Node.js.
pub fn load_service_settings_runtime(
    user_data_dir: &Path,
    master_key_hex: Option<&str>,
) -> ServiceSettingsRuntime {
    let mut out = ServiceSettingsRuntime::default();
    let settings_path = user_data_dir.join("service-settings.json");
    let raw_json: Value = std::fs::read_to_string(&settings_path)
        .ok()
        .and_then(|txt| serde_json::from_str(&txt).ok())
        .unwrap_or_else(|| json!({}));

    let saved_providers = raw_json
        .get("providers")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    let mut provider_ids: Vec<String> = vec![
        "codex".to_string(),
        "gemini".to_string(),
        "deepseek".to_string(),
        "anthropic".to_string(),
        "custom".to_string(),
    ];
    for id in saved_providers.keys() {
        if !provider_ids.iter().any(|p| p == id) {
            provider_ids.push(id.clone());
        }
    }

    for id in provider_ids {
        let (def_ep, _, env_keys) = default_provider_endpoint_and_model(&id);
        let entry = saved_providers.get(&id).and_then(|v| v.as_object());
        let endpoint = entry
            .and_then(|o| o.get("endpoint"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(def_ep)
            .to_string();
        let protocol = entry.and_then(|o| o.get("protocol")).and_then(|v| v.as_str());
        let auth_mode = entry
            .and_then(|o| o.get("authMode"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("api-key")
            .to_string();
        // Without an explicit model, let each CLI use its own account defaults.
        let default_model = entry
            .and_then(|o| o.get("model"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                out.implicit_models.insert(id.clone());
                if id == "codex" && !saved_providers.contains_key("openai") {
                    out.implicit_models.insert("openai".into());
                }
                fallback_model(&id, &auth_mode)
            })
            .to_string();
        let stored_key = entry
            .and_then(|o| o.get("apiKey"))
            .map(|v| decrypt_bpta1_value(master_key_hex, v))
            .unwrap_or_default();
        let api_key = if !stored_key.trim().is_empty() {
            stored_key.trim().to_string()
        } else {
            env_api_key_for(env_keys)
        };
        let cli_path = entry
            .and_then(|o| o.get("cliPath"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let sandbox = entry
            .and_then(|o| o.get("sandbox"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("read-only")
            .to_string();
        let cfg = AiProviderConfig {
            kind: provider_protocol_to_kind(&id, protocol),
            base_url: endpoint,
            api_key,
            default_model,
            auth_mode,
            cli_path,
            sandbox,
        };
        if id == "codex" {
            out.ai_providers
                .entry("openai".to_string())
                .or_insert_with(|| cfg.clone());
        }
        out.ai_providers.insert(id, cfg);
    }

    if let Some(agents) = raw_json.get("agents").and_then(|v| v.as_array()) {
        for a in agents {
            let Some(obj) = a.as_object() else { continue };
            let id = obj
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if id.is_empty() {
                continue;
            }
            let str_list = |key: &str| -> Vec<String> {
                obj.get(key)
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                            .filter(|s| !s.is_empty())
                            .collect()
                    })
                    .unwrap_or_default()
            };
            out.ai_agents.insert(
                id.clone(),
                AiAgentProfile {
                    id,
                    name: obj
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    provider: obj
                        .get("provider")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    model: obj
                        .get("model")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    system_prompt: obj
                        .get("systemPrompt")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    skills: str_list("skills"),
                    mcp_servers: str_list("mcpServers"),
                },
            );
        }
    }

    if let Some(skills) = raw_json.get("skills").and_then(|v| v.as_array()) {
        for (idx, s) in skills.iter().enumerate() {
            let Some(obj) = s.as_object() else { continue };
            let name = obj
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let id = obj
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(|x| x.to_string())
                .unwrap_or_else(|| format!("skill-{}", idx + 1));
            out.ai_skills.insert(
                id.clone(),
                SkillConfig {
                    id: id.clone(),
                    name: if name.is_empty() { id } else { name },
                    description: obj
                        .get("description")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                    content: obj
                        .get("content")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                },
            );
        }
    }

    if let Some(mcps) = raw_json.get("mcpServers").and_then(|v| v.as_array()) {
        for (idx, m) in mcps.iter().enumerate() {
            let Some(obj) = m.as_object() else { continue };
            let name = obj
                .get("name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let id = obj
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|x| !x.is_empty())
                .map(|x| x.to_string())
                .unwrap_or_else(|| format!("mcp-{}", idx + 1));
            let transport = if obj.get("transport").and_then(|v| v.as_str()) == Some("stdio") {
                "stdio".to_string()
            } else {
                "http".to_string()
            };
            let auth_token = obj
                .get("authToken")
                .map(|v| decrypt_bpta1_value(master_key_hex, v))
                .unwrap_or_default()
                .trim()
                .to_string();
            let mut headers = HashMap::new();
            if let Some(hobj) = obj.get("headers").and_then(|v| v.as_object()) {
                for (hk, hv) in hobj {
                    let dec = decrypt_bpta1_value(master_key_hex, hv);
                    if !dec.is_empty() {
                        headers.insert(hk.clone(), dec);
                    }
                }
            }
            let mut env_map = HashMap::new();
            if let Some(eobj) = obj.get("env").and_then(|v| v.as_object()) {
                for (ek, ev) in eobj {
                    let dec = decrypt_bpta1_value(master_key_hex, ev);
                    if !dec.is_empty() {
                        env_map.insert(ek.clone(), dec);
                    }
                }
            }
            let args: Vec<String> = match obj.get("args") {
                Some(Value::Array(arr)) => arr
                    .iter()
                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                    .collect(),
                Some(Value::String(s)) => s.split_whitespace().map(|x| x.to_string()).collect(),
                _ => Vec::new(),
            };
            out.ai_mcp_servers.insert(
                id.clone(),
                McpServerConfig {
                    id: id.clone(),
                    name: if name.is_empty() { id } else { name },
                    transport,
                    url: obj
                        .get("url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                    auth_token,
                    headers,
                    command: obj
                        .get("command")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                    args,
                    env: env_map,
                    default_tools_approval_mode: obj
                        .get("defaultToolsApprovalMode")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                },
            );
        }
    }

    if let Some(sec) = raw_json.get("security").and_then(|v| v.as_object()) {
        out.allowed_exec_env_vars = sec
            .get("allowedExecEnvVars")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
    }

    if let Some(plugs) = raw_json.get("plugins").and_then(|v| v.as_object()) {
        out.plugin_directory = plugs
            .get("directory")
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .filter(|path| path.is_absolute());
        out.allow_external_plugins = plugs
            .get("allowExternal")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let collect = |key: &str| -> Vec<String> {
            plugs
                .get(key)
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(|s| s.trim().to_string()))
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default()
        };
        out.trusted_plugin_ids = collect("trustedIds");
        out.disabled_plugin_ids = collect("disabledIds");
    }

    if let Some(cfgs) = raw_json.get("pluginConfigs").and_then(|v| v.as_object()) {
        for (pid, cfg) in cfgs {
            let Some(obj) = cfg.as_object() else { continue };
            let mut decoded = serde_json::Map::new();
            for (k, v) in obj {
                let is_secret = v.get("__bpSecret").is_some();
                if is_secret {
                    decoded.insert(k.clone(), Value::String(decrypt_bpta1_value(master_key_hex, v)));
                } else {
                    decoded.insert(k.clone(), v.clone());
                }
            }
            out.plugin_configs.insert(pid.clone(), decoded);
        }
    }

    out
}
