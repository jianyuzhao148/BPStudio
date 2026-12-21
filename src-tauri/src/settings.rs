use bp_core::catalog::{builtin_catalog_ref, settings_presets_ref};
use bp_core::crypto::{decrypt_bpta1_value, encrypt_bpta1_secret};
use bp_core::engine::CoreRegistry;
use bp_core::ports::{infer_type_bindings, resolve_ports};
use bp_core::storage::{atomic_write_string, load_service_settings_runtime, ServiceSettingsRuntime};
use bp_core::types::{NodeInstance, SubgraphDef};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tokio::sync::Mutex;

const MCP_SECRET_PLACEHOLDER: &str = "__BP_MASKED_SECRET__";

#[cfg(test)]
pub fn builtin_catalog() -> Value {
    bp_core::catalog::builtin_catalog_value()
}

pub fn preset_models_for_provider(provider_id: &str) -> Vec<Value> {
    settings_presets_ref()
        .pointer(&format!("/providerPresets/{}/models", provider_id))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| {
                    if let Some(s) = m.as_str() {
                        Some(json!({ "id": s, "label": s }))
                    } else if m.is_object() {
                        Some(m.clone())
                    } else {
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn is_secret_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    [
        "key",
        "secret",
        "token",
        "password",
        "passwd",
        "credential",
        "authorization",
        "bearer",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn has_non_empty_env(keys: &[String]) -> bool {
    keys.iter()
        .any(|k| std::env::var(k).map(|v| !v.trim().is_empty()).unwrap_or(false))
}

fn clean_string_list(val: Option<&Value>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if let Some(arr) = val.and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let t = s.trim();
                if !t.is_empty() && seen.insert(t.to_string()) {
                    out.push(t.to_string());
                }
            }
        }
    }
    out
}

fn decode_secret_map(master_key: Option<&str>, map: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in map {
        if v.as_object()
            .and_then(|o| o.get("__bpSecret"))
            .and_then(|s| s.as_str())
            .is_some()
        {
            out.insert(k.clone(), Value::String(decrypt_bpta1_value(master_key, v)));
        } else {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

fn encode_secret_map(
    master_key: Option<&str>,
    map: &Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    for (k, v) in map {
        if is_secret_key(k) {
            if let Some(s) = v.as_str() {
                if !s.is_empty() {
                    let sealed = encrypt_bpta1_secret(master_key, s)?;
                    out.insert(k.clone(), json!({ "__bpSecret": sealed }));
                    continue;
                }
            }
        }
        out.insert(k.clone(), v.clone());
    }
    Ok(out)
}

fn redact_secret_map(map: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for (k, v) in map {
        if is_secret_key(k) {
            if let Some(s) = v.as_str() {
                if !s.trim().is_empty() {
                    out.insert(k.clone(), Value::String(MCP_SECRET_PLACEHOLDER.to_string()));
                    continue;
                }
            }
        }
        out.insert(k.clone(), v.clone());
    }
    out
}

fn restore_masked_map(next_map: &Map<String, Value>, old_map: Option<&Map<String, Value>>) -> Map<String, Value> {
    let Some(old) = old_map else {
        return next_map.clone();
    };
    let mut out = next_map.clone();
    for (k, v) in out.iter_mut() {
        if v.as_str() == Some(MCP_SECRET_PLACEHOLDER) {
            if let Some(prev) = old.get(k) {
                *v = prev.clone();
            }
        }
    }
    out
}

pub struct NativeServiceSettings {
    user_data_dir: PathBuf,
    settings_file: PathBuf,
    master_key_hex: Option<String>,
    write_lock: Mutex<()>,
}

impl NativeServiceSettings {
    pub fn new(user_data_dir: PathBuf, master_key_hex: Option<String>) -> Self {
        let settings_file = user_data_dir.join("service-settings.json");
        Self {
            user_data_dir,
            settings_file,
            master_key_hex,
            write_lock: Mutex::new(()),
        }
    }

    pub fn plugin_dirs(&self, rt: &ServiceSettingsRuntime) -> Vec<PathBuf> {
        let mut dirs = vec![rt.primary_plugin_dir(&self.user_data_dir)];
        if let Ok(extra) = std::env::var("BP_STUDIO_PLUGIN_DIRS") {
            for part in std::env::split_paths(&extra) {
                let path = PathBuf::from(part.to_string_lossy().trim());
                if !path.as_os_str().is_empty() && !dirs.contains(&path) {
                    dirs.push(path);
                }
            }
        }
        dirs
    }

    pub async fn plugin_dir_to_open(&self) -> Result<PathBuf, String> {
        let rt = self.runtime();
        let dir = rt.primary_plugin_dir(&self.user_data_dir);
        if rt.plugin_directory.is_none() {
            tokio::fs::create_dir_all(&dir)
                .await
                .map_err(|e| format!("无法创建插件目录：{}", e))?;
        } else if !dir.is_dir() {
            return Err(format!("插件目录不可用，请重新选择：{}", dir.display()));
        }
        Ok(dir)
    }

    pub fn runtime(&self) -> ServiceSettingsRuntime {
        load_service_settings_runtime(&self.user_data_dir, self.master_key_hex.as_deref())
    }

    fn read_decoded_state(&self) -> Value {
        let presets = settings_presets_ref();
        let default_settings = presets
            .get("defaultSettings")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let saved: Value = std::fs::read_to_string(&self.settings_file)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!({}));
        let mk = self.master_key_hex.as_deref();

        // Merge providers with defaults + decode secrets
        let mut providers_out = Map::new();
        let def_providers = default_settings
            .get("providers")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        let saved_providers = saved
            .get("providers")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();

        let mut all_ids: Vec<String> = def_providers.keys().cloned().collect();
        for id in saved_providers.keys() {
            if !all_ids.iter().any(|x| x == id) {
                all_ids.push(id.clone());
            }
        }

        for id in all_ids {
            let mut merged = def_providers
                .get(&id)
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            if let Some(entry) = saved_providers.get(&id).and_then(|v| v.as_object()) {
                for (k, v) in entry {
                    if k == "apiKey" {
                        merged.insert(k.clone(), Value::String(decrypt_bpta1_value(mk, v)));
                    } else if !v.is_null() {
                        merged.insert(k.clone(), v.clone());
                    }
                }
            }
            merged
                .entry("endpoint".to_string())
                .or_insert_with(|| Value::String(String::new()));
            merged
                .entry("model".to_string())
                .or_insert_with(|| Value::String(String::new()));
            merged
                .entry("apiKey".to_string())
                .or_insert_with(|| Value::String(String::new()));
            providers_out.insert(id, Value::Object(merged));
        }

        let agents = saved
            .get("agents")
            .filter(|v| v.is_array())
            .cloned()
            .or_else(|| default_settings.get("agents").cloned())
            .unwrap_or_else(|| json!([]));
        let skills = saved
            .get("skills")
            .filter(|v| v.is_array())
            .cloned()
            .unwrap_or_else(|| json!([]));

        let mcp_servers: Vec<Value> = saved
            .get("mcpServers")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let mut obj = item.as_object()?.clone();
                        if let Some(tok) = obj.get("authToken") {
                            let decoded = decrypt_bpta1_value(mk, tok);
                            obj.insert("authToken".to_string(), Value::String(decoded));
                        }
                        if let Some(env_map) = obj.get("env").and_then(|v| v.as_object()).cloned() {
                            obj.insert("env".to_string(), Value::Object(decode_secret_map(mk, &env_map)));
                        }
                        if let Some(hdr_map) = obj.get("headers").and_then(|v| v.as_object()).cloned() {
                            obj.insert("headers".to_string(), Value::Object(decode_secret_map(mk, &hdr_map)));
                        }
                        Some(Value::Object(obj))
                    })
                    .collect()
            })
            .unwrap_or_default();

        let saved_plugins = saved.get("plugins").and_then(|v| v.as_object());
        let plugins = json!({
            "directory": saved_plugins.and_then(|p| p.get("directory")).and_then(Value::as_str).unwrap_or(""),
            "allowExternal": saved_plugins.and_then(|p| p.get("allowExternal")).and_then(|v| v.as_bool()).unwrap_or(false),
            "trustedIds": clean_string_list(saved_plugins.and_then(|p| p.get("trustedIds"))),
            "disabledIds": clean_string_list(saved_plugins.and_then(|p| p.get("disabledIds"))),
        });

        let mut plugin_configs = Map::new();
        if let Some(raw_cfgs) = saved.get("pluginConfigs").and_then(|v| v.as_object()) {
            for (pid, cfg_val) in raw_cfgs {
                if let Some(cfg_obj) = cfg_val.as_object() {
                    plugin_configs.insert(pid.clone(), Value::Object(decode_secret_map(mk, cfg_obj)));
                }
            }
        }

        let saved_sec = saved.get("security").and_then(|v| v.as_object());
        let security = json!({
            "allowedExecEnvVars": clean_string_list(saved_sec.and_then(|s| s.get("allowedExecEnvVars"))),
        });

        json!({
            "providers": providers_out,
            "agents": agents,
            "skills": skills,
            "mcpServers": mcp_servers,
            "plugins": plugins,
            "pluginConfigs": plugin_configs,
            "security": security,
        })
    }

    fn sanitize_for_ui(&self, decoded: &Value) -> Value {
        let presets_map = settings_presets_ref()
            .get("providerPresets")
            .and_then(|v| v.as_object());

        let mut ui_providers = Map::new();
        if let Some(prov_map) = decoded.get("providers").and_then(|v| v.as_object()) {
            for (id, entry_val) in prov_map {
                let Some(entry) = entry_val.as_object() else { continue };
                let preset = presets_map.and_then(|m| m.get(id)).and_then(|v| v.as_object());
                let env_keys: Vec<String> = preset
                    .and_then(|p| p.get("envKeys"))
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let has_api_key = entry
                    .get("apiKey")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                let mut ui_entry = Map::new();
                ui_entry.insert("id".to_string(), Value::String(id.clone()));
                ui_entry.insert(
                    "label".to_string(),
                    Value::String(
                        preset
                            .and_then(|p| p.get("label"))
                            .and_then(|v| v.as_str())
                            .unwrap_or(id.as_str())
                            .to_string(),
                    ),
                );
                ui_entry.insert(
                    "endpoint".to_string(),
                    entry.get("endpoint").cloned().unwrap_or_else(|| Value::String(String::new())),
                );
                ui_entry.insert(
                    "model".to_string(),
                    entry.get("model").cloned().unwrap_or_else(|| Value::String(String::new())),
                );
                ui_entry.insert(
                    "defaultModel".to_string(),
                    Value::String(
                        preset
                            .and_then(|p| p.get("model"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                    ),
                );
                ui_entry.insert(
                    "models".to_string(),
                    preset
                        .and_then(|p| p.get("models"))
                        .cloned()
                        .unwrap_or_else(|| json!([])),
                );
                ui_entry.insert("hasApiKey".to_string(), Value::Bool(has_api_key));
                ui_entry.insert("hasEnvApiKey".to_string(), Value::Bool(has_non_empty_env(&env_keys)));
                if let Some(cli_auth) = preset.and_then(|p| p.get("cliAuth")) {
                    if !cli_auth.is_null() {
                        ui_entry.insert(
                            "authMode".to_string(),
                            entry.get("authMode").cloned().unwrap_or_else(|| Value::String("api-key".to_string())),
                        );
                        ui_entry.insert(
                            "cliPath".to_string(),
                            entry
                                .get("cliPath")
                                .cloned()
                                .or_else(|| cli_auth.get("defaultCliPath").cloned())
                                .unwrap_or_else(|| Value::String(id.clone())),
                        );
                        ui_entry.insert(
                            "sandbox".to_string(),
                            entry
                                .get("sandbox")
                                .cloned()
                                .or_else(|| cli_auth.get("defaultSandbox").cloned())
                                .unwrap_or_else(|| Value::String("read-only".to_string())),
                        );
                        ui_entry.insert("cliAuth".to_string(), cli_auth.clone());
                        ui_entry.insert(
                            "cliModels".to_string(),
                            preset
                                .and_then(|p| p.get("cliModels"))
                                .cloned()
                                .unwrap_or_else(|| json!([])),
                        );
                    }
                }
                ui_providers.insert(id.clone(), Value::Object(ui_entry));
            }
        }

        let ui_mcp: Vec<Value> = decoded
            .get("mcpServers")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let mut obj = item.as_object()?.clone();
                        let has_tok = obj
                            .remove("authToken")
                            .and_then(|v| v.as_str().map(|s| !s.trim().is_empty()))
                            .unwrap_or(false);
                        if let Some(env_map) = obj.get("env").and_then(|v| v.as_object()).cloned() {
                            obj.insert("env".to_string(), Value::Object(redact_secret_map(&env_map)));
                        }
                        if let Some(hdr_map) = obj.get("headers").and_then(|v| v.as_object()).cloned() {
                            obj.insert("headers".to_string(), Value::Object(redact_secret_map(&hdr_map)));
                        }
                        obj.insert("hasAuthToken".to_string(), Value::Bool(has_tok));
                        Some(Value::Object(obj))
                    })
                    .collect()
            })
            .unwrap_or_default();

        let mut safe_plugin_configs = Map::new();
        let mut plugin_config_secrets = Map::new();
        if let Some(cfgs) = decoded.get("pluginConfigs").and_then(|v| v.as_object()) {
            for (pid, cfg_val) in cfgs {
                let Some(cfg_obj) = cfg_val.as_object() else { continue };
                let mut safe_entry = Map::new();
                let mut sec_entry = Map::new();
                for (k, v) in cfg_obj {
                    if is_secret_key(k) {
                        let non_empty = v
                            .as_str()
                            .map(|s| !s.trim().is_empty())
                            .unwrap_or(!v.is_null() && v != &Value::Bool(false));
                        sec_entry.insert(k.clone(), Value::Bool(non_empty));
                    } else {
                        safe_entry.insert(k.clone(), v.clone());
                    }
                }
                if !safe_entry.is_empty() {
                    safe_plugin_configs.insert(pid.clone(), Value::Object(safe_entry));
                }
                if !sec_entry.is_empty() {
                    plugin_config_secrets.insert(pid.clone(), Value::Object(sec_entry));
                }
            }
        }

        json!({
            "providers": ui_providers,
            "agents": decoded.get("agents").cloned().unwrap_or_else(|| json!([])),
            "skills": decoded.get("skills").cloned().unwrap_or_else(|| json!([])),
            "mcpServers": ui_mcp,
            "plugins": decoded.get("plugins").cloned().unwrap_or_else(|| json!({ "allowExternal": false, "trustedIds": [], "disabledIds": [] })),
            "pluginConfigs": safe_plugin_configs,
            "pluginConfigSecrets": plugin_config_secrets,
            "security": decoded.get("security").cloned().unwrap_or_else(|| json!({ "allowedExecEnvVars": [] })),
        })
    }

    pub fn get_public(&self) -> Value {
        let decoded = self.read_decoded_state();
        self.sanitize_for_ui(&decoded)
    }

    pub async fn save_patch(&self, patch: &Value) -> Result<Value, String> {
        let _guard = self.write_lock.lock().await;
        let mut current = self.read_decoded_state();
        let mk = self.master_key_hex.as_deref();

        if let Some(patch_obj) = patch.as_object() {
            if let Some(patch_providers) = patch_obj.get("providers").and_then(|v| v.as_object()) {
                let cur_providers = current
                    .get_mut("providers")
                    .and_then(|v| v.as_object_mut())
                    .ok_or_else(|| "内部状态无效".to_string())?;
                for (id, p_val) in patch_providers {
                    let Some(p_obj) = p_val.as_object() else { continue };
                    let entry = cur_providers
                        .entry(id.clone())
                        .or_insert_with(|| json!({ "endpoint": "", "model": "", "apiKey": "" }));
                    if let Some(e_obj) = entry.as_object_mut() {
                        let prev_auth = e_obj.get("authMode").cloned();
                        let next_auth = p_obj.get("authMode").cloned();
                        if next_auth.is_some() && next_auth != prev_auth && !p_obj.contains_key("model") {
                            e_obj.insert("model".to_string(), Value::String(String::new()));
                        }
                        for (k, v) in p_obj {
                            if !v.is_null() {
                                e_obj.insert(k.clone(), v.clone());
                            }
                        }
                    }
                }
            }
            if let Some(agents) = patch_obj.get("agents").filter(|v| v.is_array()) {
                current["agents"] = agents.clone();
            }
            if let Some(skills) = patch_obj.get("skills").filter(|v| v.is_array()) {
                current["skills"] = skills.clone();
            }
            if let Some(next_mcp) = patch_obj.get("mcpServers").and_then(|v| v.as_array()) {
                let old_by_id: HashMap<String, Map<String, Value>> = current
                    .get("mcpServers")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|item| {
                                let obj = item.as_object()?;
                                let id = obj.get("id")?.as_str()?.to_string();
                                Some((id, obj.clone()))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let mut merged_mcp = Vec::new();
                for item in next_mcp {
                    let Some(mut obj) = item.as_object().cloned() else { continue };
                    let old = obj
                        .get("id")
                        .and_then(|v| v.as_str())
                        .and_then(|id| old_by_id.get(id));
                    if !obj.contains_key("authToken") {
                        if let Some(old_tok) = old.and_then(|o| o.get("authToken")) {
                            obj.insert("authToken".to_string(), old_tok.clone());
                        }
                    }
                    if let Some(Value::String(raw_args)) = obj.get("args").cloned() {
                        let parsed = bp_core::security::parse_command_args(&raw_args)
                            .into_iter()
                            .map(Value::String)
                            .collect();
                        obj.insert("args".to_string(), Value::Array(parsed));
                    }
                    if let Some(env_map) = obj.get("env").and_then(|v| v.as_object()).cloned() {
                        let old_env = old.and_then(|o| o.get("env")).and_then(|v| v.as_object());
                        obj.insert("env".to_string(), Value::Object(restore_masked_map(&env_map, old_env)));
                    } else if let Some(old_env) = old.and_then(|o| o.get("env")) {
                        obj.insert("env".to_string(), old_env.clone());
                    }
                    if let Some(hdr_map) = obj.get("headers").and_then(|v| v.as_object()).cloned() {
                        let old_hdr = old.and_then(|o| o.get("headers")).and_then(|v| v.as_object());
                        obj.insert("headers".to_string(), Value::Object(restore_masked_map(&hdr_map, old_hdr)));
                    } else if let Some(old_hdr) = old.and_then(|o| o.get("headers")) {
                        obj.insert("headers".to_string(), old_hdr.clone());
                    }
                    merged_mcp.push(Value::Object(obj));
                }
                current["mcpServers"] = Value::Array(merged_mcp);
            }
            if let Some(patch_plugins) = patch_obj.get("plugins").and_then(|v| v.as_object()) {
                let cur_p = current["plugins"].as_object().cloned().unwrap_or_default();
                let directory = if let Some(value) = patch_plugins.get("directory") {
                    let raw = value.as_str().ok_or("插件目录必须是路径字符串")?.trim();
                    let path = raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')).unwrap_or(raw);
                    if !path.is_empty() {
                        if !Path::new(path).is_absolute() {
                            return Err("请输入插件目录的绝对路径".into());
                        }
                        let _ = tokio::fs::read_dir(path).await.map_err(|e| {
                            format!("无法读取插件目录，请确认路径指向已有文件夹（{}）", e)
                        })?;
                    }
                    path
                } else {
                    cur_p.get("directory").and_then(Value::as_str).unwrap_or("")
                };
                let allow_ext = patch_plugins
                    .get("allowExternal")
                    .and_then(|v| v.as_bool())
                    .unwrap_or_else(|| cur_p.get("allowExternal").and_then(|v| v.as_bool()).unwrap_or(false));
                let trusted = if patch_plugins.contains_key("trustedIds") {
                    clean_string_list(patch_plugins.get("trustedIds"))
                } else {
                    clean_string_list(cur_p.get("trustedIds"))
                };
                let disabled = if patch_plugins.contains_key("disabledIds") {
                    clean_string_list(patch_plugins.get("disabledIds"))
                } else {
                    clean_string_list(cur_p.get("disabledIds"))
                };
                current["plugins"] = json!({
                    "directory": directory,
                    "allowExternal": allow_ext,
                    "trustedIds": trusted,
                    "disabledIds": disabled,
                });
            }
            if let Some(patch_cfgs) = patch_obj.get("pluginConfigs").and_then(|v| v.as_object()) {
                let cur_cfgs = current
                    .get_mut("pluginConfigs")
                    .and_then(|v| v.as_object_mut())
                    .ok_or_else(|| "内部状态无效".to_string())?;
                for (pid, cfg_val) in patch_cfgs {
                    let Some(cfg_obj) = cfg_val.as_object() else { continue };
                    let target = cur_cfgs
                        .entry(pid.clone())
                        .or_insert_with(|| Value::Object(Map::new()));
                    if let Some(t_obj) = target.as_object_mut() {
                        for (k, v) in cfg_obj {
                            if !v.is_null() {
                                t_obj.insert(k.clone(), v.clone());
                            }
                        }
                    }
                }
            }
            if let Some(patch_sec) = patch_obj.get("security").and_then(|v| v.as_object()) {
                let cur_s = current["security"].as_object().cloned().unwrap_or_default();
                let envs = if patch_sec.contains_key("allowedExecEnvVars") {
                    clean_string_list(patch_sec.get("allowedExecEnvVars"))
                } else {
                    clean_string_list(cur_s.get("allowedExecEnvVars"))
                };
                current["security"] = json!({
                    "allowedExecEnvVars": envs,
                });
            }
        }

        // Encrypt secrets in BPTA1 format before atomic disk write
        let mut encoded_providers = Map::new();
        if let Some(prov_map) = current.get("providers").and_then(|v| v.as_object()) {
            for (id, entry_val) in prov_map {
                let Some(mut obj) = entry_val.as_object().cloned() else { continue };
                let plain_key = obj
                    .get("apiKey")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let sealed = encrypt_bpta1_secret(mk, &plain_key)?;
                obj.insert("apiKey".to_string(), Value::String(sealed));
                encoded_providers.insert(id.clone(), Value::Object(obj));
            }
        }

        let mut encoded_mcp = Vec::new();
        if let Some(arr) = current.get("mcpServers").and_then(|v| v.as_array()) {
            for item in arr {
                let Some(mut obj) = item.as_object().cloned() else { continue };
                let plain_tok = obj
                    .get("authToken")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                obj.insert(
                    "authToken".to_string(),
                    Value::String(encrypt_bpta1_secret(mk, &plain_tok)?),
                );
                if let Some(env_map) = obj.get("env").and_then(|v| v.as_object()).cloned() {
                    obj.insert("env".to_string(), Value::Object(encode_secret_map(mk, &env_map)?));
                }
                if let Some(hdr_map) = obj.get("headers").and_then(|v| v.as_object()).cloned() {
                    obj.insert("headers".to_string(), Value::Object(encode_secret_map(mk, &hdr_map)?));
                }
                encoded_mcp.push(Value::Object(obj));
            }
        }

        let mut encoded_plugin_configs = Map::new();
        if let Some(cfgs) = current.get("pluginConfigs").and_then(|v| v.as_object()) {
            for (pid, cfg_val) in cfgs {
                if let Some(cfg_obj) = cfg_val.as_object() {
                    encoded_plugin_configs
                        .insert(pid.clone(), Value::Object(encode_secret_map(mk, cfg_obj)?));
                }
            }
        }

        let disk_payload = json!({
            "version": 2,
            "providers": encoded_providers,
            "agents": current.get("agents").cloned().unwrap_or_else(|| json!([])),
            "skills": current.get("skills").cloned().unwrap_or_else(|| json!([])),
            "mcpServers": encoded_mcp,
            "plugins": current.get("plugins").cloned().unwrap_or_else(|| json!({ "allowExternal": false, "trustedIds": [], "disabledIds": [] })),
            "pluginConfigs": encoded_plugin_configs,
            "security": current.get("security").cloned().unwrap_or_else(|| json!({ "allowedExecEnvVars": [] })),
        });

        let text = serde_json::to_string_pretty(&disk_payload).map_err(|e| e.to_string())?;
        atomic_write_string(&self.settings_file, &text, ".settings-").await?;
        Ok(self.sanitize_for_ui(&current))
    }

    pub fn builtin_plugin_status(&self, rt: &ServiceSettingsRuntime) -> Value {
        let catalog = builtin_catalog_ref();
        let builtin_plugins: Vec<Value> = catalog
            .get("plugins")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter(|p| p.get("source").and_then(|v| v.as_str()) == Some("builtin"))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        json!({
            "platform": "desktop",
            "sdkVersion": catalog.get("sdkVersion").cloned().unwrap_or_else(|| Value::String("0.2.0".to_string())),
            "pluginDirs": self.plugin_dirs(rt),
            "defaultPluginDir": self.user_data_dir.join("plugins"),
            "policy": {
                "directory": rt.plugin_directory,
                "allowExternal": rt.allow_external_plugins,
                "trustedIds": rt.trusted_plugin_ids,
                "disabledIds": rt.disabled_plugin_ids,
            },
            "builtin": builtin_plugins,
            "external": [],
            "errors": catalog.get("pluginErrors").cloned().unwrap_or_else(|| json!([])),
            "isolated": true,
            "workerThreadId": Value::Null,
        })
    }
}

/// Pure-Rust implementation of `core/subgraph-view.cjs` `inspectEmbeddedSubgraph`.
pub fn inspect_embedded_subgraph(
    subgraph_id: &str,
    subgraphs_val: Option<&Value>,
    registry: &CoreRegistry,
) -> Option<Value> {
    let subgraphs_arr = subgraphs_val?.as_array()?;
    let subgraphs: Vec<SubgraphDef> = subgraphs_arr
        .iter()
        .filter_map(|v| serde_json::from_value::<SubgraphDef>(v.clone()).ok())
        .collect();
    let graph = subgraphs.iter().find(|s| s.id == subgraph_id)?;
    let by_id: HashMap<&str, &NodeInstance> = graph
        .nodes
        .iter()
        .map(|n| (n.id.as_str(), n))
        .collect();
    let valid_edges: Vec<_> = graph
        .edges
        .iter()
        .filter(|e| by_id.contains_key(e.from.node_id.as_str()) && by_id.contains_key(e.to.node_id.as_str()))
        .cloned()
        .collect();
    let bindings = infer_type_bindings(
        &graph.nodes,
        &valid_edges,
        &graph.variables,
        &subgraphs,
        &registry.specs,
        Some(graph),
        None,
    );
    let vars_by_id: HashMap<&str, _> = graph.variables.iter().map(|v| (v.id.as_str(), v)).collect();
    let sgs_by_id: HashMap<&str, &SubgraphDef> = subgraphs.iter().map(|s| (s.id.as_str(), s)).collect();

    let mut view_nodes = Vec::new();
    let mut output_types: HashMap<(String, String), String> = HashMap::new();
    let fallback_spec = bp_core::types::NodeSpec::default();
    for (idx, node) in graph.nodes.iter().enumerate() {
        let spec = registry.specs.get(&node.type_id);
        let var_def = node
            .config
            .get("variableId")
            .and_then(|v| v.as_str())
            .and_then(|vid| vars_by_id.get(vid).copied());
        let target_sg = if spec.and_then(|s| s.subgraph_role.as_deref()) == Some("call") {
            node.config
                .get("subgraphId")
                .and_then(|v| v.as_str())
                .and_then(|sid| sgs_by_id.get(sid).copied())
        } else {
            Some(graph)
        };
        let ports = resolve_ports(
            node,
            spec.unwrap_or(&fallback_spec),
            var_def,
            bindings.get(&node.id).map(|s| s.as_str()),
            target_sg,
            None,
        );
        for p in &ports.outputs {
            output_types.insert((node.id.clone(), p.id.clone()), p.port_type.clone());
        }
        let pin_view = |p: &bp_core::types::PortSpec| {
            json!({
                "id": p.id,
                "name": if p.label.is_empty() { &p.id } else { &p.label },
                "suggestedType": p.port_type,
            })
        };
        let mut merged_cfg = spec.map(|s| s.defaults.clone()).unwrap_or_default();
        for (k, v) in &node.config {
            merged_cfg.insert(k.clone(), v.clone());
        }
        let field_labels: HashMap<&str, &str> = spec
            .map(|s| s.fields.iter().map(|f| (f.id.as_str(), f.label.as_str())).collect())
            .unwrap_or_default();
        let params: Vec<Value> = merged_cfg
            .into_iter()
            .map(|(k, v)| {
                let name = field_labels.get(k.as_str()).copied().unwrap_or(k.as_str());
                json!({ "name": name, "value": v })
            })
            .collect();
        view_nodes.push(json!({
            "id": node.id,
            "title": node.name.as_deref().filter(|s| !s.is_empty()).or_else(|| spec.map(|s| s.label.as_str())).unwrap_or(&node.type_id),
            "classType": node.type_id,
            "x": if node.x.is_finite() { node.x } else { ((idx % 4) * 220) as f64 },
            "y": if node.y.is_finite() { node.y } else { ((idx / 4) * 130) as f64 },
            "inputs": ports.inputs.iter().map(pin_view).collect::<Vec<_>>(),
            "outputs": ports.outputs.iter().map(pin_view).collect::<Vec<_>>(),
            "parameters": params,
        }));
    }

    let edges: Vec<Value> = valid_edges
        .iter()
        .map(|e| {
            let ty = output_types
                .get(&(e.from.node_id.clone(), e.from.pin_id.clone()))
                .cloned();
            json!({
                "from": e.from.node_id,
                "to": e.to.node_id,
                "fromPin": e.from.pin_id,
                "toPin": e.to.pin_id,
                "type": ty,
            })
        })
        .collect();

    Some(json!({
        "format": "blueprint",
        "bindable": false,
        "title": graph.name,
        "nodes": view_nodes,
        "edges": edges,
    }))
}

#[allow(dead_code)]
pub fn path_is_inside(base: &Path, target: &Path) -> bool {
    let Ok(real_base) = std::fs::canonicalize(base) else {
        return false;
    };
    let Ok(real_target) = std::fs::canonicalize(target) else {
        return false;
    };
    real_target.starts_with(&real_base)
}
