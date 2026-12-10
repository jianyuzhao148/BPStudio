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
