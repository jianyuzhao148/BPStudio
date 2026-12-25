#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if bp_core::evolution::child_entry() {
        return;
    }
    #[cfg(target_os = "windows")]
    if let Ok(port_raw) = std::env::var("BP_STUDIO_CDP_PORT") {
        let port = port_raw.trim();
        if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) {
            let arg = format!("--remote-debugging-port={}", port);
            let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
            if !existing.contains("--remote-debugging-port=") {
                let merged = if existing.trim().is_empty() {
                    arg
                } else {
                    format!("{} {}", existing.trim(), arg)
                };
                std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
            }
        }
    }
    bp_studio_lib::run();
}
