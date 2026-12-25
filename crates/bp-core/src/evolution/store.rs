//! A single atomic manifest per task. Sources are immutable content-addressed files.
//! A crash before the rename can leave an unreferenced file, never a half-published tree.
use super::model::*;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};
use uuid::Uuid;

pub fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn io(e: std::io::Error) -> String {
    format!("进化任务存储错误：{e}")
}

fn regular(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => Ok(true),
        Ok(_) => Err(format!("拒绝非常规文件 {}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(io(e)),
    }
}

pub fn read_source(path: &Path) -> Result<String, String> {
    if !crate::is_blueprint_path(path)
        || !regular(path)?
        || fs::metadata(path).map_err(io)?.len() > MAX_SOURCE as u64
    {
        return Err("请选择存在的 .bp 文件，最大 512 KiB".into());
    }
    let mut s = fs::read_to_string(path).map_err(io)?;
    if s.starts_with('\u{feff}') {
        s.remove(0);
    }
    Ok(s)
}

fn directory(path: &Path, create: bool) -> Result<bool, String> {
    if create {
        if let Err(e) = fs::create_dir(path) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(io(e));
            }
        }
    }
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() && !m.is_symlink() && !reparse(&m) => Ok(true),
        Ok(_) => Err(format!("进化目录不能是链接或文件 {}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(io(e)),
    }
}

#[cfg(windows)]
pub(super) fn reparse(m: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    m.file_attributes() & 0x400 != 0
}
#[cfg(not(windows))]
pub(super) fn reparse(_: &fs::Metadata) -> bool {
    false
}

pub struct Store {
    pub dir: PathBuf,
    _lock: Option<fs::File>,
    scratch: Option<Mutex<HashMap<String, String>>>,
}

impl Store {
    // Each competing researcher gets a private, disposable version tree.
    pub fn detached() -> Self {
        Self {
            dir: PathBuf::new(),
            _lock: None,
            scratch: Some(Mutex::default()),
        }
    }

    pub fn writer_active(&self) -> Result<bool, String> {
        let path = self.dir.join("write.lock");
        if !regular(&path)? {
            return Ok(false);
        }
        let file = fs::File::open(path).map_err(io)?;
        match file.try_lock_shared() {
            Ok(()) => Ok(false),
            Err(fs::TryLockError::WouldBlock) => Ok(true),
            Err(fs::TryLockError::Error(e)) => Err(io(e)),
        }
    }

    // Pause signals are independent of the single-writer manifest lock. Never
    // build a path from a request string. The index comes from the loaded tree.
    pub fn request_pause(&self, index: &str) -> Result<(), String> {
        self.write_atomic(&self.dir.join(format!("pause-{index}")), b"pause")
    }

    pub fn take_pause(&self, index: &str) -> Result<bool, String> {
        if self.scratch.is_some() {
            return Ok(false);
        }
        let path = self.dir.join(format!("pause-{index}"));
        if !regular(&path)? {
            return Ok(false);
        }
        fs::remove_file(path).map_err(io)?;
        Ok(true)
    }

    pub fn open(seed: &Path, id: &str, create: bool, mutate: bool) -> Result<Option<Self>, String> {
        if !crate::is_blueprint_path(seed) || !regular(seed)? {
            return Err("需要已保存的 .bp 文件".into());
        }
        if id.is_empty()
            || id.len() > 48
            || !id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        {
            return Err("任务 ID 仅允许 1 至 48 个小写字母、数字、短横线或下划线".into());
        }
        let seed = fs::canonicalize(seed).map_err(io)?;
        let mut dir = seed.parent().ok_or("缺少蓝图目录")?.to_owned();
        let name = seed.file_name().ok_or("缺少蓝图名")?;
        for part in [
            ".bps".as_ref(),
            "evolution".as_ref(),
            name,
            std::ffi::OsStr::new(&format!("task-{id}")),
        ] {
            dir.push(part);
            if !directory(&dir, create)? {
                return Ok(None);
            }
        }
        let lock = if mutate {
            let p = dir.join("write.lock");
            regular(&p)?;
            let f = fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(p)
                .map_err(io)?;
            f.try_lock().map_err(|_| "此进化任务正在写入，请稍后重试")?;
            Some(f)
        } else {
            None
        };
        Ok(Some(Self {
            dir,
            _lock: lock,
            scratch: None,
        }))
    }

    pub fn load(&self, id: &str) -> Result<Option<Task>, String> {
        let path = self.dir.join("task.json");
        if !regular(&path)? {
            return Ok(None);
        }
        let task: Task =
            serde_json::from_reader(std::io::BufReader::new(fs::File::open(path).map_err(io)?))
                .map_err(|e| format!("任务清单损坏：{e}"))?;
        if !matches!(task.schema, 1 | 2) || task.id != id || task.versions.is_empty() {
            return Err("任务 ID 或清单版本不匹配".into());
        }
        task.validate()?;
        Ok(Some(task))
    }

    pub fn read(&self, version: &Version) -> Result<String, String> {
        if let Some(map) = &self.scratch {
            return map
                .lock()
                .unwrap()
                .get(&version.digest)
                .cloned()
                .ok_or("缺少竞赛版本".into());
        }
        if version.digest.len() != 64 || !version.digest.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err("版本指纹格式错误".into());
        }
        let s = read_source(&self.dir.join(format!("{}.bp", version.digest)))?;
        if digest(s.as_bytes()) != version.digest {
            return Err(format!("版本 {} 的源码已被改动", version.id));
        }
        Ok(s)
    }

    pub fn archive(&self, source: &str) -> Result<String, String> {
        let key = digest(source.as_bytes());
        if let Some(map) = &self.scratch {
            map.lock().unwrap().insert(key.clone(), source.to_owned());
            return Ok(key);
        }
        let file = self.dir.join(format!("{key}.bp"));
        if regular(&file)? {
            if read_source(&file)? != source {
                return Err("已归档的源码被修改".into());
            }
        } else {
            self.write_atomic(&file, source.as_bytes())?;
        }
        Ok(key)
    }

    pub fn save(&self, task: &Task) -> Result<(), String> {
        task.validate_for_store(self.scratch.is_some())?;
        if self.scratch.is_some() {
            return Ok(());
        }
        let body = serde_json::to_vec_pretty(task).map_err(|e| e.to_string())?;
        self.write_atomic(&self.dir.join("task.json"), &body)
    }

    pub(super) fn write_atomic(&self, path: &Path, bytes: &[u8]) -> Result<(), String> {
        let temp = self.dir.join(format!(".{}.tmp", Uuid::new_v4()));
        let mut file = fs::File::create_new(&temp).map_err(io)?;
        let saved = file.write_all(bytes).and_then(|_| file.sync_all());
        drop(file);
        if let Err(e) = saved.and_then(|_| fs::rename(&temp, path)) {
            let _ = fs::remove_file(temp);
            return Err(io(e));
        }
        Ok(())
    }
}

pub struct Scratch(pub PathBuf);
impl Scratch {
    pub fn create() -> Result<Self, String> {
        let dir = std::env::temp_dir().join(format!("bp-trial-{}", Uuid::new_v4()));
        fs::create_dir(&dir).map_err(io)?;
        Ok(Self(dir))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}
