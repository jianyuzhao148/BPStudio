//! A one-use, offline Chromium profile per artifact. Only pixels and browser
//! observations leave this adapter. No editor, user browser or JS driver.
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use bp_core::evolution::bootstrap::observation::*;
use futures_util::{SinkExt, StreamExt};
use image::{DynamicImage, ImageFormat, RgbImage};
use process_wrap::tokio::{ChildWrapper, CommandWrap};
use serde_json::{json, Value};
use std::{
    env,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    process::Command,
    time::{sleep, timeout},
};
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

fn browser() -> Option<PathBuf> {
    let mut paths = vec![];
    #[cfg(windows)]
    for root in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(env::var_os)
    {
        for exe in [
            "Google/Chrome/Application/chrome.exe",
            "Microsoft/Edge/Application/msedge.exe",
            "Chromium/Application/chrome.exe",
        ] {
            paths.push(PathBuf::from(&root).join(exe));
        }
    }
    #[cfg(not(windows))]
    for file in [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/snap/bin/chromium",
    ] {
        paths.push(PathBuf::from(file));
    }
    paths.into_iter().find(|p| p.is_file())
}

pub fn available() -> Option<Observer> {
    let exe = browser()?;
    Some(Arc::new(move |req| {
        let exe = exe.clone();
        Box::pin(async move {
            timeout(Duration::from_secs(70), capture(&exe, req))
                .await
                .map_err(|_| "画面采集超时".to_owned())?
        })
    }))
}

struct Profile {
    dir: PathBuf,
    child: Box<dyn ChildWrapper>,
}
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
        let dir = self.dir.clone();
        // Chrome may still be closing its profile handles on Windows.
        tokio::task::spawn_blocking(move || {
            for _ in 0..12 {
                if std::fs::remove_dir_all(&dir).is_ok() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        });
    }
}

fn issue(e: impl std::fmt::Display) -> String {
    format!("离屏浏览器错误：{e}")
}
struct Page {
    socket: WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>,
    session: Option<String>,
    child_session: Option<String>,
    frame_id: Value,
    seq: u64,
    errors: Vec<String>,
}
impl Page {
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        self.seq += 1;
        let mut req = json!({"id":self.seq,"method":method,"params":params});
        if let Some(s) = &self.session {
            req["sessionId"] = json!(s)
        }
        self.socket
            .send(Message::Text(req.to_string().into()))
            .await
            .map_err(issue)?;
        while let Some(msg) = self.socket.next().await {
            let Message::Text(data) = msg.map_err(issue)? else {
                continue;
            };
            let v: Value = serde_json::from_str(&data).map_err(issue)?;
            if v["id"] == self.seq {
                if let Some(error) = v.get("error") {
                    return Err(issue(format!("{method}: {error}")));
                }
                return Ok(v["result"].clone());
            }
            if v["method"] == "Runtime.exceptionThrown" && self.errors.len() < 4 {
                let d = &v["params"]["exceptionDetails"];
                let error = d["exception"]["description"]
                    .as_str()
                    .or(d["text"].as_str())
                    .unwrap_or("脚本异常");
                self.errors.push(error.chars().take(240).collect());
            }
        }
        Err("离屏浏览器已退出".into())
    }
    async fn load(&mut self, content: &str) -> Result<(), String> {
        self.call("Browser.setDownloadBehavior", json!({"behavior":"deny"}))
            .await?;
        // Chromium creates the initial tab asynchronously. A second tab can
        // lose its keyboard target when that initial tab finishes starting.
        let target = loop {
            let list = self.call("Target.getTargets", json!({})).await?;
            if let Some(blank) = list["targetInfos"].as_array().and_then(|tabs| {
                tabs.iter()
                    .find(|tab| tab["type"] == "page" && tab["url"] == "about:blank")
            }) {
                break blank.clone();
            }
            sleep(Duration::from_millis(40)).await;
        };
        let attached = self
            .call(
                "Target.attachToTarget",
                json!({"targetId":target["targetId"],"flatten":true}),
            )
            .await?;
        self.session = Some(
            attached["sessionId"]
                .as_str()
                .ok_or("无法创建离屏会话")?
                .into(),
        );
        self.call("Page.enable", json!({})).await?;
        self.call("Runtime.enable", json!({})).await?;
        self.call("Network.enable", json!({})).await?;
        self.call(
            "Network.emulateNetworkConditions",
            json!({"offline":true,"latency":0,"downloadThroughput":0,"uploadThroughput":0}),
        )
        .await?;
        self.call(
            "Network.setBlockedURLs",
            json!({"urls":["http://*","https://*","file://*","ws://*","wss://*"]}),
        )
        .await?;
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({"width":WIDTH,"height":HEIGHT,"deviceScaleFactor":1,"mobile":false}),
        )
        .await?;
        let escaped = content
            .replace('&', "&amp;")
            .replace('"', "&quot;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        let html = format!(
            r#"<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data:; frame-src about:; base-uri 'none'; form-action 'none'"><style>body{{margin:0}}iframe{{border:0;width:100vw;height:100vh;display:block}}</style><iframe autofocus title="Artifact" sandbox="allow-scripts" srcdoc="{escaped}"></iframe>"#
        );
        self.call(
            "Page.navigate",
            json!({"url":format!("data:text/html;charset=utf-8;base64,{}",B64.encode(html))}),
        )
        .await?;
        self.call("Page.bringToFront", json!({})).await?;
        sleep(Duration::from_millis(400)).await;
        // Autofocus alone can race loading large SVG-heavy documents. Target
        // only the host wrapper, never click into a candidate to acquire focus.
        self.call(
            "Emulation.setFocusEmulationEnabled",
            json!({"enabled":true}),
        )
        .await?;
        let doc = self.call("DOM.getDocument", json!({"depth":0})).await?;
        let frame = self
            .call(
                "DOM.querySelector",
                json!({"nodeId":doc["root"]["nodeId"],"selector":"iframe"}),
            )
            .await?;
        if frame["nodeId"].as_i64().unwrap_or(0) <= 0 {
            return Err("离屏作品未加载".into());
        }
        self.call("DOM.focus", json!({"nodeId":frame["nodeId"]}))
            .await?;
        let node = self
            .call("DOM.describeNode", json!({"nodeId":frame["nodeId"]}))
            .await?;
        self.frame_id = node["node"]["frameId"].clone();
        // A sandboxed srcdoc can run in a separate renderer. Input is
        // dispatched via the top tab, but observed inside that renderer.
        let top = self.session.take();
        let tabs = self.call("Target.getTargets", json!({})).await?;
        if tabs["targetInfos"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|t| t["type"] == "iframe" && t["targetId"] == self.frame_id)
        {
            let attached = self
                .call(
                    "Target.attachToTarget",
                    json!({"targetId":self.frame_id,"flatten":true}),
                )
                .await?;
            self.child_session = attached["sessionId"].as_str().map(str::to_owned);
            self.session = self.child_session.clone();
            self.call("Runtime.enable", json!({})).await?;
            self.call("Page.enable", json!({})).await?;
        }
        self.session = top;
        Ok(())
    }

    async fn child_call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let top = self.session.clone();
        if self.child_session.is_some() {
            self.session = self.child_session.clone();
        }
        let result = self.call(method, params).await;
        self.session = top;
        result
    }

    async fn key_count(&mut self, context: u64) -> Result<u64, String> {
        let v=self.child_call("Runtime.evaluate",json!({"contextId":context,"expression":"globalThis.received","returnByValue":true})).await?;
        v["result"]["value"]
            .as_u64()
            .ok_or_else(|| "不能确认作品的键盘事件".into())
    }

    async fn keyboard_target(&mut self) -> Result<u64, String> {
        let world = self
            .child_call(
                "Page.createIsolatedWorld",
                json!({"frameId":self.frame_id,"worldName":"bp-input"}),
            )
            .await?;
        let context = world["executionContextId"]
            .as_u64()
            .ok_or("无法建立键盘监听")?;
        self.child_call("Runtime.evaluate",json!({"contextId":context,"expression":"if(globalThis.received === undefined) { globalThis.received = 0; addEventListener('keydown', e => { if(e.isTrusted) globalThis.received++ }, true) }"})).await?;
        for _ in 0..3 {
            let check=self.child_call("Runtime.evaluate",json!({"contextId":context,"expression":"document.hasFocus()","returnByValue":true})).await?;
            if check["result"]["value"] == true {
                return Ok(context);
            }
            self.call("Page.bringToFront", json!({})).await?;
            self.call(
                "Runtime.evaluate",
                json!({"expression":"frames[0].focus()","userGesture":true}),
            )
            .await?;
            sleep(Duration::from_millis(60)).await;
        }
        Err("键盘焦点未进入作品，无法判定按键效果".into())
    }

    async fn act(&mut self, a: &Action) -> Result<(), String> {
        match a {
            Action::Wait { ms } => sleep(Duration::from_millis(*ms as u64)).await,
            Action::Key { key, hold } => {
                let (name, code, id) = match key.as_str() {
                    "Space" => (" ", "Space".to_owned(), 32),
                    "ArrowLeft" => (key.as_str(), key.clone(), 37),
                    "ArrowUp" => (key.as_str(), key.clone(), 38),
                    "ArrowRight" => (key.as_str(), key.clone(), 39),
                    "ArrowDown" => (key.as_str(), key.clone(), 40),
                    "Enter" => (key.as_str(), key.clone(), 13),
                    "Escape" => (key.as_str(), key.clone(), 27),
                    "Tab" => (key.as_str(), key.clone(), 9),
                    _ => {
                        let b = key.as_bytes()[0].to_ascii_uppercase();
                        (
                            key.as_str(),
                            format!(
                                "{}{}",
                                if b.is_ascii_digit() { "Digit" } else { "Key" },
                                b as char
                            ),
                            b,
                        )
                    }
                };
                let context = self.keyboard_target().await?;
                let before = self.key_count(context).await?;
                for ty in ["keyDown", "keyUp"] {
                    self.call("Input.dispatchKeyEvent",json!({"type":ty,"key":name,"code":code,"windowsVirtualKeyCode":id,"text":if ty=="keyDown"&&name.len()==1{name}else{""}})).await?;
                    if ty == "keyDown" {
                        sleep(Duration::from_millis((*hold).max(35) as u64)).await;
                    }
                }
                if self.key_count(context).await? <= before {
                    return Err("离屏按键没有送达作品，停止本次测量".into());
                }
            }
            Action::Click { x, y } | Action::Drag { x, y, .. } => {
                self.call(
                    "Input.dispatchMouseEvent",
                    json!({"type":"mouseMoved","x":x,"y":y}),
                )
                .await?;
                self.call("Input.dispatchMouseEvent",json!({"type":"mousePressed","x":x,"y":y,"button":"left","buttons":1,"clickCount":1})).await?;
                let (mut ex, mut ey) = (*x as i32, *y as i32);
                if let Action::Drag { to_x, to_y, .. } = a {
                    for i in 1..=10 {
                        ex = *x as i32 + (*to_x as i32 - *x as i32) * i / 10;
                        ey = *y as i32 + (*to_y as i32 - *y as i32) * i / 10;
                        self.call(
                            "Input.dispatchMouseEvent",
                            json!({"type":"mouseMoved","x":ex,"y":ey,"button":"left","buttons":1}),
                        )
                        .await?;
                        sleep(Duration::from_millis(20)).await;
                    }
                }
                self.call("Input.dispatchMouseEvent",json!({"type":"mouseReleased","x":ex,"y":ey,"button":"left","buttons":0,"clickCount":1})).await?;
            }
        }
        sleep(Duration::from_millis(180)).await;
        Ok(())
    }

    async fn frame(&mut self, previous: &mut Option<RgbImage>) -> Result<Frame, String> {
        let result = self
            .call(
                "Page.captureScreenshot",
                json!({"format":"png","fromSurface":true}),
            )
            .await?;
        let png = B64
            .decode(result["data"].as_str().ok_or("没有截取到画面")?)
            .map_err(issue)?;
        let img = image::load_from_memory_with_format(&png, ImageFormat::Png).map_err(issue)?;
        if img.width() != WIDTH as u32 || img.height() != HEIGHT as u32 {
            return Err("截图尺寸不一致".into());
        }
        let rgb = img.into_rgb8();
        let diff = |a: &image::Rgb<u8>, b: &image::Rgb<u8>| {
            a.0.iter().zip(&b.0).any(|(x, y)| x.abs_diff(*y) > 12)
        };
        let changed_pixels = previous
            .as_ref()
            .map(|p| {
                p.pixels()
                    .zip(rgb.pixels())
                    .filter(|(a, b)| diff(a, b))
                    .count()
            })
            .unwrap_or(0);
        let blank = rgb
            .pixels()
            .filter(|p| diff(p, rgb.get_pixel(0, 0)))
            .take(150)
            .count()
            < 150;
        let mut thumb = std::io::Cursor::new(Vec::new());
        let small = image::imageops::thumbnail(&rgb, 240, 150);
        DynamicImage::ImageRgb8(small)
            .write_to(&mut thumb, ImageFormat::Png)
            .map_err(issue)?;
        *previous = Some(rgb);
        Ok(Frame {
            png,
            thumbnail: B64.encode(thumb.into_inner()),
            changed_pixels,
            blank,
        })
    }
}

fn contact_sheets(frames: &[Frame]) -> Result<Vec<Vec<u8>>, String> {
    if frames.len() <= 4 {
        return Ok(frames.iter().map(|f| f.png.clone()).collect());
    }
    frames
        .chunks(4)
        .map(|chunk| {
            if chunk.len() == 1 {
                return Ok(chunk[0].png.clone());
            }
            let mut page = RgbImage::new(
                WIDTH as u32 * 2,
                HEIGHT as u32 * chunk.len().div_ceil(2) as u32,
            );
            for (i, f) in chunk.iter().enumerate() {
                let img = image::load_from_memory_with_format(&f.png, ImageFormat::Png)
                    .map_err(issue)?
                    .into_rgb8();
                image::imageops::replace(
                    &mut page,
                    &img,
                    (i % 2) as i64 * WIDTH as i64,
                    (i / 2) as i64 * HEIGHT as i64,
                );
            }
            let mut buf = std::io::Cursor::new(Vec::new());
            DynamicImage::ImageRgb8(page)
                .write_to(&mut buf, ImageFormat::Png)
                .map_err(issue)?;
            Ok(buf.into_inner())
        })
        .collect()
}

async fn capture(exe: &Path, req: Request) -> Result<Capture, String> {
    if req.actions.len() > 12 || req.actions.iter().any(|a| !a.valid()) {
        return Err("无效的交互序列".into());
    }
    let dir = env::temp_dir().join(format!("bp-observe-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).map_err(issue)?;
    let mut command = Command::new(exe);
    command
        .arg(format!("--user-data-dir={}", dir.display()))
        .args([
            "--headless=new",
            "--remote-debugging-port=0",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-extensions",
            "--disable-sync",
            "--mute-audio",
            "about:blank",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let mut wrapped = CommandWrap::from(command);
    #[cfg(windows)]
    wrapped
        .wrap(process_wrap::tokio::CreationFlags(0x08000000))
        .wrap(process_wrap::tokio::JobObject);
    #[cfg(unix)]
    wrapped.wrap(process_wrap::tokio::ProcessGroup::leader());
    let mut profile = Profile {
        dir,
        child: wrapped.spawn().map_err(issue)?,
    };
    let address = loop {
        if let Ok(data) = tokio::fs::read_to_string(profile.dir.join("DevToolsActivePort")).await {
            let mut it = data.lines();
            if let (Some(port), Some(path)) =
                (it.next().and_then(|p| p.parse::<u16>().ok()), it.next())
            {
                if path.starts_with("/devtools/browser/") {
                    break format!("ws://127.0.0.1:{port}{path}");
                }
            }
        }
        if profile
            .child
            .inner_mut()
            .try_wait()
            .map_err(issue)?
            .is_some()
        {
            return Err("浏览器启动后提前退出".into());
        }
        sleep(Duration::from_millis(60)).await;
    };
    let (socket, _) = connect_async(address).await.map_err(issue)?;
    let mut page = Page {
        socket,
        session: None,
        child_session: None,
        frame_id: Value::Null,
        seq: 0,
        errors: vec![],
    };
    let content = match req.format {
        Format::Html => req.content,
        Format::Svg | Format::Image => {
            let data = if req.format == Format::Svg {
                format!("data:image/svg+xml;base64,{}", B64.encode(req.content))
            } else {
                req.content
            };
            if !data.starts_with("data:image/") || data.contains(['"', '<', '>']) {
                return Err("无效的图像数据".into());
            }
            format!(
                r#"<!doctype html><style>body{{margin:0;background:#eee}}img{{display:block;width:100vw;height:100vh;object-fit:contain}}</style><img src="{data}">"#
            )
        }
    };
    page.load(&content).await?;
    let mut previous = None;
    let mut frames = vec![page.frame(&mut previous).await?];
    for a in &req.actions {
        page.act(a).await?;
        frames.push(page.frame(&mut previous).await?);
    }
    let _ = profile.child.start_kill();
    let _ = profile.child.inner_mut().wait().await;
    let (frames, sheets) =
        tokio::task::spawn_blocking(move || contact_sheets(&frames).map(|s| (frames, s)))
            .await
            .map_err(issue)??;
    Ok(Capture {
        frames,
        sheets,
        errors: page.errors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn no_motion_and_keyboard_only_are_distinguishable() {
        let Some(observe) = available() else { return };
        let capture=observe(Request{format:Format::Html,content:r#"<!doctype html><h1>Play</h1><script>onkeydown=e=>{if(e.key=="2")document.body.style.background='blue'}</script>"#.into(),actions:["1","2","3","4"].into_iter().map(|key| Action::Key{key:key.into(),hold:0}).collect()}).await.unwrap();
        assert!(capture.errors.is_empty(), "{:?}", capture.errors);
        assert_eq!(capture.frames.len(), 5);
        assert_eq!(capture.sheets.len(), 2);
        assert_eq!(capture.frames[1].changed_pixels, 0);
        assert!(capture.frames[2].changed_pixels > 200000);
        assert_eq!(capture.frames[3].changed_pixels, 0);
    }
    #[tokio::test]
    async fn offline_html_renders_and_accepts_input() {
        let Some(observe) = available() else { return };
        let capture=observe(Request{format:Format::Html,content:r#"<!doctype html><button style="width:300px;height:200px" onclick="document.body.style.background='red'">Play</button><script>onkeydown=()=>document.body.style.background='blue'</script>"#.into(),actions:vec![Action::Click{x:100,y:80},Action::Key{key:"ArrowRight".into(),hold:50}]}).await.unwrap();
        assert!(capture.errors.is_empty(), "{:?}", capture.errors);
        assert_eq!(capture.frames.len(), 3);
        assert!(!capture.frames[0].blank);
        for f in &capture.frames[1..] {
            assert!(f.changed_pixels > 200000, "{}", f.changed_pixels);
        }
    }
}
