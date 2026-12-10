//! Built-in localhost AI testing & introspection server (`--debug-port <PORT>`).
//!
//! Strictly binds to `127.0.0.1` only when explicitly enabled via CLI flag.
//! Provides:
//! - `GET  /debug/health`     -> liveness + catalog node count
//! - `GET  /debug/state`      -> full Studio state JSON
//! - `GET  /debug/tree`       -> semantic UI & canvas node bounding-box tree
//! - `POST /debug/action`     -> programmatic editor/runtime actions
//! - `GET  /debug/screenshot` -> native OS window screenshot PNG

use crate::model::{dispatch_debug_action, StudioModel};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub fn spawn_debug_server(
    port: u16,
    model: Arc<Mutex<StudioModel>>,
    rt: tokio::runtime::Handle,
) {
    let rt_inner = rt.clone();
    rt.spawn(async move {
        let addr = format!("127.0.0.1:{}", port);
        let listener = match TcpListener::bind(&addr).await {
            Ok(l) => {
                eprintln!("[bp-ui] AI debug server listening on http://{}", addr);
                l
            }
            Err(err) => {
                eprintln!("[bp-ui] failed to bind debug server on {}: {}", addr, err);
                return;
            }
        };

        loop {
            match listener.accept().await {
                Ok((stream, _)) => {
                    let m = model.clone();
                    let h = rt_inner.clone();
                    tokio::spawn(async move {
                        let _ = handle_http_client(stream, m, h).await;
                    });
                }
                Err(err) => {
                    eprintln!("[bp-ui] debug accept error: {}", err);
                }
            }
        }
    });
}

async fn handle_http_client(
    mut stream: TcpStream,
    model: Arc<Mutex<StudioModel>>,
    rt: tokio::runtime::Handle,
) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end;

    loop {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_header_end(&buf) {
            header_end = pos;
            break;
        }
        if buf.len() > 1024 * 1024 {
            return Ok(());
        }
    }

    let head_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head_str.lines();
    let req_line = lines.next().unwrap_or("");
    let mut req_parts = req_line.split_whitespace();
    let method = req_parts.next().unwrap_or("GET");
    let full_path = req_parts.next().unwrap_or("/");
    let path = full_path.split('?').next().unwrap_or(full_path);

    let mut content_len = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse().unwrap_or(0);
            }
        }
    }

    let body_start = header_end + 4;
    while buf.len() < body_start + content_len && buf.len() < 4 * 1024 * 1024 {
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body_bytes = if body_start <= buf.len() {
        &buf[body_start..buf.len().min(body_start + content_len)]
    } else {
        &[]
    };

    match (method, path) {
        ("GET", "/debug/health") => {
            let count = model.lock().unwrap().registry.specs.len();
            write_json_response(
                &mut stream,
                200,
                &json!({
                    "ok": true,
                    "app": "bp-studio-gpui",
                    "catalogCount": count,
                }),
            )
            .await
        }
        ("GET", "/debug/state") => {
            let payload = model.lock().unwrap().build_debug_state_json();
            write_json_response(&mut stream, 200, &payload).await
        }
        ("GET", "/debug/tree") => {
            let payload = model.lock().unwrap().build_debug_tree_json();
            write_json_response(&mut stream, 200, &payload).await
        }
        ("POST", "/debug/action") => {
            let parsed: Result<Value, _> = serde_json::from_slice(body_bytes);
            match parsed {
                Ok(val) => match dispatch_debug_action(&model, &rt, &val) {
                    Ok(res) => write_json_response(&mut stream, 200, &res).await,
                    Err(err) => {
                        write_json_response(&mut stream, 400, &json!({ "ok": false, "error": err }))
                            .await
                    }
                },
                Err(err) => {
                    write_json_response(
                        &mut stream,
                        400,
                        &json!({ "ok": false, "error": format!("JSON 解析失败：{}", err) }),
                    )
                    .await
                }
            }
        }
        ("GET", "/debug/screenshot") => match capture_native_window_png() {
            Ok(png_bytes) => {
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    png_bytes.len()
                );
                stream.write_all(header.as_bytes()).await?;
                stream.write_all(&png_bytes).await
            }
            Err(err) => {
                write_json_response(&mut stream, 503, &json!({ "ok": false, "error": err })).await
            }
        },
        _ => {
            write_json_response(
                &mut stream,
                404,
                &json!({ "ok": false, "error": format!("Unknown debug route {} {}", method, path) }),
            )
            .await
        }
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

async fn write_json_response(
    stream: &mut TcpStream,
    status: u16,
    body: &Value,
) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let header = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        status,
        reason,
        bytes.len()
    );
    stream.write_all(header.as_bytes()).await?;
    stream.write_all(&bytes).await
}

/// Captures the current process's primary native GUI window into PNG bytes for AI visual checks.
#[cfg(windows)]
pub fn capture_native_window_png() -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
    use windows_sys::Win32::Graphics::Gdi::{
        CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
        ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    };
    use windows_sys::Win32::Storage::Xps::PrintWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowRect, GetWindowThreadProcessId, IsWindowVisible,
    };

    struct FindCtx {
        pid: u32,
        found: HWND,
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam as *mut FindCtx);
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut win_pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut win_pid);
        if win_pid == ctx.pid {
            let mut rect: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut rect) != 0
                && (rect.right - rect.left) >= 200
                && (rect.bottom - rect.top) >= 150
            {
                ctx.found = hwnd;
                return 0;
            }
        }
        1
    }

    unsafe {
        let mut ctx = FindCtx {
            pid: std::process::id(),
            found: std::ptr::null_mut(),
        };
        EnumWindows(Some(enum_proc), &mut ctx as *mut FindCtx as LPARAM);
        if ctx.found.is_null() {
            return Err("未找到可见的原生 BP Studio 窗口".to_string());
        }

        let mut rect: RECT = std::mem::zeroed();
        if GetWindowRect(ctx.found, &mut rect) == 0 {
            return Err("无法读取窗口尺寸".to_string());
        }
        let width = (rect.right - rect.left).max(1) as usize;
        let height = (rect.bottom - rect.top).max(1) as usize;

        let hdc_screen = GetDC(std::ptr::null_mut());
        let hdc_mem = CreateCompatibleDC(hdc_screen);
        let hbm = CreateCompatibleBitmap(hdc_screen, width as i32, height as i32);
        let old = SelectObject(hdc_mem, hbm as _);

        // PW_RENDERFULLCONTENT = 2 captures DirectComposition / DX12 / GPUI GPU swapchains
        let ok = PrintWindow(ctx.found, hdc_mem, 2);
        if ok == 0 {
            let _ = PrintWindow(ctx.found, hdc_mem, 0);
        }

        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = width as i32;
        bmi.bmiHeader.biHeight = -(height as i32); // top-down
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;

        let mut bgra = vec![0u8; width * height * 4];
        GetDIBits(
            hdc_mem,
            hbm,
            0,
            height as u32,
            bgra.as_mut_ptr() as _,
            &mut bmi,
            DIB_RGB_COLORS,
        );

        SelectObject(hdc_mem, old);
        DeleteObject(hbm as _);
        DeleteDC(hdc_mem);
        ReleaseDC(std::ptr::null_mut(), hdc_screen);

        // Convert BGRA -> RGBA
        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }

        let mut png_out = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut png_out, width as u32, height as u32);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            let mut writer = enc.write_header().map_err(|e| e.to_string())?;
            writer.write_image_data(&bgra).map_err(|e| e.to_string())?;
        }
        Ok(png_out)
    }
}

#[cfg(not(windows))]
pub fn capture_native_window_png() -> Result<Vec<u8>, String> {
    Err("当前平台暂未启用原生窗口截图，请使用 /debug/tree 与 /debug/state".to_string())
}
