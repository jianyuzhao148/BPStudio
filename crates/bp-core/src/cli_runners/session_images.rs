//! Only trust fresh files from session IDs reported by the runner protocol.
//! Never follow paths in a reply, log URI, or tool argument.
use crate::ai_http::generated;
use crate::engine::{CancelToken, ExecError, NodeContext};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use tokio::fs;
use uuid::Uuid;

pub(super) struct SessionImages {
    root: Option<PathBuf>,
    provider: &'static str,
    started: SystemTime,
    sessions: Vec<Uuid>,
    called: bool,
}

impl SessionImages {
    pub(super) fn codex(env: &HashMap<String, String>, cwd: Option<&Path>) -> Self {
        let home = match env.get("CODEX_HOME").filter(|s| !s.trim().is_empty()) {
            Some(s) if Path::new(s).is_absolute() => Some(PathBuf::from(s)),
            Some(s) => cwd
                .map(Path::to_owned)
                .or_else(|| std::env::current_dir().ok())
                .map(|p| p.join(s)),
            None => std::env::home_dir().map(|p| p.join(".codex")),
        };
        Self::new(home.map(|home| home.join("generated_images")), "Codex")
    }

    pub(super) fn antigravity() -> Self {
        let root = std::env::home_dir().map(|home| home.join(".gemini/antigravity-cli/brain"));
        Self::new(root, "Antigravity")
    }

    fn new(root: Option<PathBuf>, provider: &'static str) -> Self {
        Self {
            root,
            provider,
            started: SystemTime::now(),
            sessions: Vec::new(),
            called: false,
        }
    }

    fn record(&mut self, id: &Value) {
        if let Some(id) = id.as_str().and_then(|id| Uuid::parse_str(id).ok()) {
            if !self.sessions.contains(&id) {
                self.sessions.push(id);
            }
        }
    }

    pub(super) fn observe_agy(&mut self, event: &Value) {
        let kind = event
            .get("event")
            .or_else(|| event.get("type"))
            .and_then(Value::as_str);
        match kind {
            Some("init") if self.sessions.is_empty() => self.record(&event["conversation_id"]),
            Some("step_update") => {
                let step = event
                    .get("step_update")
                    .or_else(|| event.get("step"))
                    .unwrap_or(event);
                if step["tool_name"] == "generate_image" || step["step_type"] == "generate_image" {
                    self.called = true;
                }
                if step["tool_name"] == "invoke_subagent" {
                    if let Some(agents) = step
                        .pointer("/subagent_info/subagents")
                        .and_then(Value::as_array)
                    {
                        for agent in agents {
                            if agent["type_name"] == "image-generator" {
                                self.called = true;
                                self.record(&agent["conversation_id"]);
                            }
                        }
                    }
                }
            }
            Some("result") if self.sessions.is_empty() => {
                self.record(&event["result"]["conversation_id"])
            }
            _ => {}
        }
    }

    pub(super) fn observe(&mut self, event: &Value) {
        if event["type"] == "thread.started" && self.sessions.is_empty() {
            self.record(&event["thread_id"]);
        }
        let item = &event["item"];
        if event["type"] == "item.completed"
            && (item["type"] == "image_generation"
                || (item["type"] == "tool_call" && item["tool"] == "image_generation"))
        {
            self.called = true;
        }
    }

    pub(super) fn called(&self) -> bool {
        self.called
    }

    pub(super) async fn collect(
        &self,
        ctx: &NodeContext<'_>,
        turn: u64,
        cancel: &CancelToken,
    ) -> Result<Vec<PathBuf>, ExecError> {
        if self.provider == "Antigravity" && !self.called {
            return Ok(Vec::new());
        }
        let provider = self.provider;
        let files = match self.files().await {
            Ok(files) => files,
            Err(e) => {
                // Optional image discovery must not break unrelated text requests.
                ctx.log(&format!("读取 {provider} 会话图片失败：{e}"), "warn");
                Vec::new()
            }
        };
        let mut images = Vec::new();
        for path in files {
            cancel.check()?;
            match cache_image(&path).await {
                Ok(Some(image)) => images.push(image),
                Ok(None) => ctx.log(&format!("已跳过格式不符的 {provider} 图片"), "warn"),
                Err(e) => return Err(ExecError::Runtime(format!("缓存 {provider} 图片失败：{e}"))),
            }
        }
        if self.called || !images.is_empty() {
            let ok = !images.is_empty();
            ctx.trace_with_turn(
                "tool",
                &format!("{provider} 生图"),
                Some(if ok { "completed" } else { "failed" }),
                Some(turn),
                Some(&format!("取得 {} 张生成图片", images.len())),
                None,
                Some(json!({ "images": images })),
            );
        }
        Ok(images)
    }

    async fn files(&self) -> io::Result<Vec<PathBuf>> {
        let Some(root) = &self.root else {
            return Ok(Vec::new());
        };
        if self.sessions.is_empty() || !is_directory(root).await? {
            return Ok(Vec::new());
        }
        let mut files = Vec::new();
        for session in &self.sessions {
            let dir = root.join(session.to_string());
            if !is_directory(&dir).await? {
                continue;
            }
            let mut entries = fs::read_dir(&dir).await?;
            while let Some(entry) = entries.next_entry().await? {
                let path = entry.path();
                match image_mime(&path) {
                    Some("image/png" | "image/gif") => {}
                    Some(_) if self.provider == "Antigravity" => {}
                    _ => continue,
                }
                let meta = entry.metadata().await?;
                let modified = meta.modified()?;
                if meta.is_file() && modified >= self.started {
                    files.push((modified, path));
                }
            }
        }
        files.sort_unstable();
        Ok(files.into_iter().map(|(_, path)| path).collect())
    }
}

async fn is_directory(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path).await {
        Ok(meta) if meta.is_dir() => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
        _ => Err(io::Error::other("生图目录无效或为链接")),
    }
}

fn image_mime(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "gif" => Some("image/gif"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

async fn cache_image(source: &Path) -> io::Result<Option<PathBuf>> {
    let Some(mime) = image_mime(source) else {
        return Ok(None);
    };
    generated::cache(fs::File::open(source).await?, mime).await
}
