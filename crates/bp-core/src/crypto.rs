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
    if let Ok(sealed) = fs::read(&key_path) {
        if let Some(raw) = dpapi_unprotect(&sealed) {
            if raw.len() == MASTER_KEY_LEN {
                return Some(hex::encode(raw));
            }
        }
    }
    let mut raw = [0u8; MASTER_KEY_LEN];
    rand::thread_rng().fill_bytes(&mut raw);
    let sealed = dpapi_protect(&raw)?;
    let tmp = user_data_dir.join(format!(".tauri-key-{}.tmp", std::process::id()));
    if fs::write(&tmp, &sealed).is_ok() {
        let _ = fs::remove_file(&key_path);
        if fs::rename(&tmp, &key_path).is_err() {
            let _ = fs::write(&key_path, &sealed);
            let _ = fs::remove_file(&tmp);
        }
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
    use std::os::unix::fs::PermissionsExt;

    let key_path = user_data_dir.join("tauri-master-key.bin");
    if let Ok(raw) = fs::read(&key_path) {
        if raw.len() == MASTER_KEY_LEN {
            return Some(hex::encode(raw));
        }
    }
    let mut raw = [0u8; MASTER_KEY_LEN];
    rand::thread_rng().fill_bytes(&mut raw);
    if fs::write(&key_path, &raw).is_ok() {
        let _ = fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600));
    }
    Some(hex::encode(raw))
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
