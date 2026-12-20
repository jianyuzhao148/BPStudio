use rand::RngCore;
use std::fs;
use std::path::Path;

const MASTER_KEY_LEN: usize = 32;

/// Loads or creates a per-user 32-byte master key for AES-256-GCM secret encryption.
/// On Windows, the key file is sealed with Win32 DPAPI (`CryptProtectData`).
/// On macOS/Linux, the key file is stored with strict `0600` owner-only permissions.
pub fn load_or_create_master_key_hex(user_data_dir: &Path) -> Option<String> {
    if fs::create_dir_all(user_data_dir).is_err() {
        return None;
    }
    #[cfg(windows)]
    {
        load_or_create_windows_dpapi(user_data_dir)
    }
    #[cfg(not(windows))]
    {
        load_or_create_unix_key(user_data_dir)
    }
}

#[cfg(windows)]
fn load_or_create_windows_dpapi(user_data_dir: &Path) -> Option<String> {
    let key_path = user_data_dir.join("tauri-master-key.dpapi");
    match fs::read(&key_path) {
        Ok(sealed) => {
            let raw = dpapi_unprotect(&sealed)?;
            if raw.len() == MASTER_KEY_LEN {
                return Some(hex::encode(raw));
            }
            return None;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    let mut raw = [0u8; MASTER_KEY_LEN];
    rand::thread_rng().fill_bytes(&mut raw);
    let sealed = dpapi_protect(&raw)?;
    let tmp = user_data_dir.join(format!(
        ".tauri-key-{}-{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    if fs::write(&tmp, &sealed).is_err() {
        return None;
    }
    if fs::rename(&tmp, &key_path).is_err() {
        let _ = fs::remove_file(&tmp);
        if let Ok(existing) = fs::read(&key_path) {
            let unsealed = dpapi_unprotect(&existing)?;
            if unsealed.len() == MASTER_KEY_LEN {
                return Some(hex::encode(unsealed));
            }
        }
        return None;
    }
    Some(hex::encode(raw))
}

#[cfg(windows)]
fn dpapi_protect(plain: &[u8]) -> Option<Vec<u8>> {
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: plain.len() as u32,
        pbData: plain.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };
    let ok = unsafe {
        CryptProtectData(
            &input,
            ptr::null(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return None;
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData as _);
    }
    Some(bytes)
}

#[cfg(windows)]
fn dpapi_unprotect(sealed: &[u8]) -> Option<Vec<u8>> {
    use std::ptr;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let input = CRYPT_INTEGER_BLOB {
        cbData: sealed.len() as u32,
        pbData: sealed.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };
    let ok = unsafe {
        CryptUnprotectData(
            &input,
            ptr::null_mut(),
            ptr::null(),
            ptr::null_mut(),
            ptr::null(),
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut output,
        )
    };
    if ok == 0 || output.pbData.is_null() {
        return None;
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData as _);
    }
    Some(bytes)
}

#[cfg(not(windows))]
fn load_or_create_unix_key(user_data_dir: &Path) -> Option<String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let key_path = user_data_dir.join("tauri-master-key.bin");
    match fs::read(&key_path) {
        Ok(raw) => {
            if raw.len() == MASTER_KEY_LEN {
                return Some(hex::encode(raw));
            }
            return None;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    let mut raw = [0u8; MASTER_KEY_LEN];
    rand::thread_rng().fill_bytes(&mut raw);
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&key_path)
    {
        Ok(mut f) => {
            if f.write_all(&raw).is_err() {
                let _ = fs::remove_file(&key_path);
                return None;
            }
            Some(hex::encode(raw))
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            let existing = fs::read(&key_path).ok()?;
            (existing.len() == MASTER_KEY_LEN).then(|| hex::encode(existing))
        }
        Err(_) => None,
    }
}

/// Encrypts a UTF-8 secret with AES-256-GCM using the 32-byte hex master key.
/// Output format: `v1:<base64(nonce12)>:<base64(ciphertext+tag)>`.
pub fn encrypt_secret(master_key_hex: &str, plaintext: &str) -> Result<String, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::Engine as _;

    let key_bytes = hex::decode(master_key_hex.trim())
        .map_err(|e| format!("主密钥格式无效：{}", e))?;
    if key_bytes.len() != MASTER_KEY_LEN {
        return Err("主密钥长度必须为 32 字节".to_string());
    }
    let cipher = Aes256Gcm::new_from_slice(&key_bytes)
        .map_err(|e| format!("初始化加密器失败：{}", e))?;
    let mut nonce_bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ct = cipher
        .encrypt(nonce, plaintext.as_bytes())
        .map_err(|_| "加密凭据失败".to_string())?;
    let b64 = base64::engine::general_purpose::STANDARD;
    Ok(format!("v1:{}:{}", b64.encode(nonce_bytes), b64.encode(ct)))
}

/// Decrypts a `v1:<nonce>:<ciphertext>` secret produced by `encrypt_secret`.
pub fn decrypt_secret(master_key_hex: &str, sealed: &str) -> Result<String, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::Engine as _;

    let mut parts = sealed.trim().splitn(3, ':');
    let ver = parts.next().unwrap_or("");
    let nonce_b64 = parts.next().ok_or_else(|| "密文缺少 nonce".to_string())?;
    let ct_b64 = parts.next().ok_or_else(|| "密文缺少负载".to_string())?;
    if ver != "v1" {
        return Err(format!("不支持的密文版本：{}", ver));
    }
    let key_bytes = hex::decode(master_key_hex.trim())
        .map_err(|e| format!("主密钥格式无效：{}", e))?;
    if key_bytes.len() != MASTER_KEY_LEN {
        return Err("主密钥长度必须为 32 字节".to_string());
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let nonce_bytes = b64
        .decode(nonce_b64)
        .map_err(|e| format!("nonce 解码失败：{}", e))?;
    let ct = b64
        .decode(ct_b64)
        .map_err(|e| format!("密文解码失败：{}", e))?;
    if nonce_bytes.len() != 12 {
        return Err("nonce 长度无效".to_string());
    }
    let cipher = Aes256Gcm::new_from_slice(&key_bytes)
        .map_err(|e| format!("初始化解密器失败：{}", e))?;
    let plain = cipher
        .decrypt(Nonce::from_slice(&nonce_bytes), ct.as_ref())
        .map_err(|_| "凭据解密校验失败".to_string())?;
    String::from_utf8(plain).map_err(|e| format!("解密结果不是有效 UTF-8：{}", e))
}

const BPTA1_MAGIC: &[u8] = b"BPTA1";

/// Encrypts a UTF-8 secret into the exact `desktop/settings.cjs` + `tauri/runtime-host.cjs`
/// `safeStorage` format: `"enc:" + base64("BPTA1" || iv[12] || tag[16] || ciphertext)`.
/// Falls back to `"plain:" + base64(utf8)` only when no master key is available.
pub fn encrypt_bpta1_secret(master_key_hex: Option<&str>, plaintext: &str) -> Result<String, String> {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::Engine as _;

    if plaintext.is_empty() {
        return Ok(String::new());
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let Some(key_hex) = master_key_hex.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(format!("plain:{}", b64.encode(plaintext.as_bytes())));
    };
    let key_bytes = hex::decode(key_hex).map_err(|e| format!("主密钥格式无效：{}", e))?;
    if key_bytes.len() != MASTER_KEY_LEN {
        return Err("主密钥长度必须为 32 字节".to_string());
    }
    let cipher = Aes256Gcm::new_from_slice(&key_bytes)
        .map_err(|e| format!("初始化加密器失败：{}", e))?;
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let ct_with_tag = cipher
        .encrypt(Nonce::from_slice(&iv), plaintext.as_bytes())
        .map_err(|_| "加密凭据失败".to_string())?;
    if ct_with_tag.len() < 16 {
        return Err("加密输出长度无效".to_string());
    }
    let split_at = ct_with_tag.len() - 16;
    let (ciphertext, tag) = ct_with_tag.split_at(split_at);
    let mut framed = Vec::with_capacity(BPTA1_MAGIC.len() + 12 + 16 + ciphertext.len());
    framed.extend_from_slice(BPTA1_MAGIC);
    framed.extend_from_slice(&iv);
    framed.extend_from_slice(tag);
    framed.extend_from_slice(ciphertext);
    Ok(format!("enc:{}", b64.encode(framed)))
}

/// Decrypts a stored secret string from `service-settings.json` (`enc:...`, `plain:...`, or legacy plain).
pub fn decrypt_bpta1_secret(master_key_hex: Option<&str>, stored: &str) -> String {
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};
    use base64::Engine as _;

    if stored.is_empty() {
        return String::new();
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    if let Some(rest) = stored.strip_prefix("enc:") {
        let Some(key_hex) = master_key_hex.map(str::trim).filter(|s| !s.is_empty()) else {
            return String::new();
        };
        let Ok(key_bytes) = hex::decode(key_hex) else {
            return String::new();
        };
        if key_bytes.len() != MASTER_KEY_LEN {
            return String::new();
        }
        let Ok(buf) = b64.decode(rest.trim()) else {
            return String::new();
        };
        if buf.len() < BPTA1_MAGIC.len() + 12 + 16 || &buf[..BPTA1_MAGIC.len()] != BPTA1_MAGIC {
            return String::new();
        }
        let offset = BPTA1_MAGIC.len();
        let iv = &buf[offset..offset + 12];
        let tag = &buf[offset + 12..offset + 28];
        let enc = &buf[offset + 28..];
        let mut combined = Vec::with_capacity(enc.len() + tag.len());
        combined.extend_from_slice(enc);
        combined.extend_from_slice(tag);
        let Ok(cipher) = Aes256Gcm::new_from_slice(&key_bytes) else {
            return String::new();
        };
        return cipher
            .decrypt(Nonce::from_slice(iv), combined.as_ref())
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .unwrap_or_default();
    }
    if let Some(rest) = stored.strip_prefix("plain:") {
        return b64
            .decode(rest.trim())
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .unwrap_or_default();
    }
    stored.to_string()
}

/// Computes lowercase hex SHA-256 digest of a UTF-8 string.
pub fn sha256_hex(text: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex::encode(hasher.finalize())
}

/// Decodes either a direct secret string or `{ "__bpSecret": "..." }` wrapper used in `service-settings.json`.
pub fn decrypt_bpta1_value(master_key_hex: Option<&str>, value: &serde_json::Value) -> String {
    if let Some(obj) = value.as_object() {
        if let Some(inner) = obj.get("__bpSecret").and_then(|v| v.as_str()) {
            return decrypt_bpta1_secret(master_key_hex, inner);
        }
    }
    value
        .as_str()
        .map(|s| decrypt_bpta1_secret(master_key_hex, s))
        .unwrap_or_default()
}
