use serde_json::{json, Value};
use std::path::Path;
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder};
use tokio::sync::oneshot;

fn apply_filters<R: tauri::Runtime>(
    mut builder: FileDialogBuilder<R>,
    params: &Value,
) -> FileDialogBuilder<R> {
    if let Some(title) = params.get("title").and_then(|v| v.as_str()) {
        if !title.trim().is_empty() {
            builder = builder.set_title(title);
        }
    }
    if let Some(default_path) = params.get("defaultPath").and_then(|v| v.as_str()) {
        if !default_path.trim().is_empty() {
            let p = Path::new(default_path);
            if p.is_dir() {
                builder = builder.set_directory(p);
            } else {
                if let Some(parent) = p.parent() {
                    if !parent.as_os_str().is_empty() && parent.is_dir() {
                        builder = builder.set_directory(parent);
                    }
                }
                if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                    builder = builder.set_file_name(name);
                }
            }
        }
    }
    if let Some(filters) = params.get("filters").and_then(|v| v.as_array()) {
        for f in filters {
            let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("Files");
            let exts: Vec<&str> = f
                .get("extensions")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect())
                .unwrap_or_default();
            if !exts.is_empty() {
                builder = builder.add_filter(name, &exts);
            }
        }
    }
    builder
}

pub(crate) async fn open_native_dialog(app: &AppHandle, params: &Value) -> Result<Value, String> {
    let props: Vec<&str> = params
        .get("properties")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect())
        .unwrap_or_default();
    let is_dir = props.contains(&"openDirectory");
    let is_multi = props.contains(&"multiSelections");

    let builder = apply_filters(app.dialog().file(), params);
    let (tx, rx) = oneshot::channel::<Vec<String>>();

    if is_dir {
        builder.pick_folder(move |folder| {
            let out = folder
                .and_then(|fp| fp.into_path().ok())
                .map(|p| vec![p.to_string_lossy().into_owned()])
                .unwrap_or_default();
            let _ = tx.send(out);
        });
    } else if is_multi {
        builder.pick_files(move |files| {
            let out = files
                .unwrap_or_default()
                .into_iter()
                .filter_map(|fp| fp.into_path().ok())
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            let _ = tx.send(out);
        });
    } else {
        builder.pick_file(move |file| {
            let out = file
                .and_then(|fp| fp.into_path().ok())
                .map(|p| vec![p.to_string_lossy().into_owned()])
                .unwrap_or_default();
            let _ = tx.send(out);
        });
    }

    let paths = rx.await.unwrap_or_default();
    Ok(json!({
        "canceled": paths.is_empty(),
        "filePaths": paths,
    }))
}

pub(crate) async fn save_native_dialog(app: &AppHandle, params: &Value) -> Result<Value, String> {
    let builder = apply_filters(app.dialog().file(), params);
    let (tx, rx) = oneshot::channel::<Option<String>>();

    builder.save_file(move |file| {
        let out = file
            .and_then(|fp| fp.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned());
        let _ = tx.send(out);
    });

    let file_path = rx.await.unwrap_or(None);
    Ok(json!({
        "canceled": file_path.is_none(),
        "filePath": file_path,
    }))
}

pub fn reveal_in_file_manager(target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", target.display()))
            .spawn()
            .map_err(|e| format!("无法打开资源管理器：{}", e))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(target)
            .spawn()
            .map_err(|e| format!("无法打开 Finder：{}", e))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = target.parent().unwrap_or(target);
        std::process::Command::new("xdg-open")
            .arg(dir)
            .spawn()
            .map_err(|e| format!("无法打开文件管理器：{}", e))?;
        Ok(())
    }
}

pub fn open_in_file_manager(target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(target)
            .spawn()
            .map_err(|e| format!("无法打开目录：{}", e))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("无法打开目录：{}", e))?;
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("无法打开目录：{}", e))?;
        Ok(())
    }
}

/// Launches the same CLI used by status checks and agent execution.
pub async fn launch_cli_login(provider_id: &str, cli_path: &str) -> Value {
    let is_agy = provider_id == "gemini" || cli_path.to_ascii_lowercase().contains("agy");
    let mut cmd = bp_core::cli_runners::provider_cli_command(cli_path, if is_agy { "agy" } else { "codex" });
    let bin = cmd.as_std().get_program().to_string_lossy().into_owned();
    let res = cmd
        .arg("login")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn();
    match res {
        Ok(child) => {
            match tokio::time::timeout(std::time::Duration::from_secs(120), child.wait_with_output())
                .await
            {
                Ok(Ok(out)) if out.status.success() => json!({
                    "ok": true,
                    "message": format!("{} 登录已完成", if is_agy { "Antigravity CLI" } else { "Codex CLI" }),
                }),
                Ok(Ok(out)) => {
                    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    json!({
                        "ok": false,
                        "message": if err.is_empty() {
                            format!("{} 登录退出码 {:?}", bin, out.status.code())
                        } else {
                            err.chars().take(240).collect::<String>()
                        },
                    })
                }
                Ok(Err(e)) => json!({ "ok": false, "message": format!("登录过程异常：{}", e) }),
                Err(_) => json!({ "ok": false, "message": "登录等待超时，请在终端完成登录后点击测试连接" }),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({
            "ok": false,
            "message": format!("找不到 {}，请安装对应 CLI 或在「CLI 命令路径」填写完整路径", bin),
        }),
        Err(e) => json!({
            "ok": false,
            "message": format!("无法启动 {} login：{}", bin, e),
        }),
    }
}

#[cfg(all(test, windows))]
#[tokio::test]
async fn desktop_login_and_status_accept_the_same_quoted_launcher() {
    let dir = std::env::temp_dir().join(format!("bp login {}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let shim = dir.join("codex.cmd");
    std::fs::write(&shim, concat!(
        "@echo off\r\n",
        "if \"%*\"==\"--version\" (echo codex-test & exit /b 0)\r\n",
        "if \"%*\"==\"login status\" (echo Logged in & exit /b 0)\r\n",
        "if \"%*\"==\"login\" exit /b 0\r\n",
        "exit /b 1\r\n",
    )).unwrap();
    let path = format!("\"{}\"", shim.display());
    let login = launch_cli_login("codex", &path).await;
    assert_eq!(login["ok"], true, "{login}");
    let probe = bp_core::cli_runners::probe_cli_provider("codex", &path).await;
    assert_eq!(probe["version"], "codex-test", "{probe}");
    assert_eq!(probe["loggedIn"], true, "{probe}");
    std::fs::remove_dir_all(dir).unwrap();
}
