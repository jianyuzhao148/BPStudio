//! Keep concrete plugin identities out of production host dispatch and UI code.
use std::{fs, path::Path};

/// Removes `#[cfg(test)]` items (modules/functions) using brace balancing so CRLF,
/// arbitrary module names, and mid-file test blocks are handled safely.
fn strip_cfg_test_items(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let rest = &text[i..];
        if rest.starts_with("#[cfg(test)]") {
            let mut j = i + "#[cfg(test)]".len();
            // Skip until the opening `{` or `;` of the annotated item.
            let mut found_brace = false;
            while j < bytes.len() {
                let b = bytes[j];
                if b == b'{' {
                    found_brace = true;
                    break;
                }
                if b == b';' {
                    j += 1;
                    break;
                }
                j += 1;
            }
            if found_brace {
                let mut depth = 0usize;
                while j < bytes.len() {
                    if bytes[j] == b'/' && j + 1 < bytes.len() && bytes[j + 1] == b'/' {
                        j += 2;
                        while j < bytes.len() && bytes[j] != b'\n' {
                            j += 1;
                        }
                        continue;
                    }
                    if bytes[j] == b'r' && j + 1 < bytes.len() && (bytes[j + 1] == b'"' || bytes[j + 1] == b'#') {
                        let mut k = j + 1;
                        let mut hashes = 0usize;
                        while k < bytes.len() && bytes[k] == b'#' {
                            hashes += 1;
                            k += 1;
                        }
                        if k < bytes.len() && bytes[k] == b'"' {
                            k += 1;
                            while k < bytes.len() {
                                if bytes[k] == b'"' {
                                    let mut h = 0usize;
                                    while h < hashes && k + 1 + h < bytes.len() && bytes[k + 1 + h] == b'#' {
                                        h += 1;
                                    }
                                    if h == hashes {
                                        k += 1 + hashes;
                                        break;
                                    }
                                }
                                k += 1;
                            }
                            j = k;
                            continue;
                        }
                    }
                    match bytes[j] {
                        b'{' => depth += 1,
                        b'}' => {
                            depth -= 1;
                            if depth == 0 {
                                j += 1;
                                break;
                            }
                        }
                        b'\'' if j + 2 < bytes.len() && bytes[j + 2] == b'\'' => {
                            j += 3;
                            continue;
                        }
                        b'\'' if j + 3 < bytes.len() && bytes[j + 1] == b'\\' && bytes[j + 3] == b'\'' => {
                            j += 4;
                            continue;
                        }
                        b'"' => {
                            j += 1;
                            while j < bytes.len() {
                                if bytes[j] == b'\\' {
                                    j += 2;
                                    continue;
                                }
                                if bytes[j] == b'"' {
                                    break;
                                }
                                j += 1;
                            }
                        }
                        _ => {}
                    }
                    j += 1;
                }
            }
            i = j;
        } else {
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn check_file(path: &Path, forbidden: &[String]) {
    let text = fs::read_to_string(path).unwrap();
    let production = if path.extension().and_then(|s| s.to_str()) == Some("rs") {
        strip_cfg_test_items(&text)
    } else {
        text
    };
    for name in forbidden {
        assert!(
            !production.contains(name),
            "{} references plugin detail {name}",
            path.display()
        );
    }
}

fn check_sources(dir: &Path, forbidden: &[String]) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            check_sources(&path, forbidden);
        } else if matches!(
            path.extension().and_then(|s| s.to_str()),
            Some("rs" | "js" | "ts" | "html" | "json")
        ) {
            check_file(&path, forbidden);
        }
    }
}

#[test]
fn hosts_do_not_dispatch_by_plugin_id_or_embed_vertical_libraries() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut forbidden = vec![
        "host.renderModel3dFrames".into(),
        "@mediapipe/".into(),
        "from \"three".into(),
        "from 'three".into(),
    ];
    // Dynamically collect fixture plugin IDs so production code never hardcodes concrete plugins.
    let fixtures_plugins = root.join("fixtures/plugins");
    let mut fixture_ids = Vec::new();
    for entry in fs::read_dir(&fixtures_plugins).unwrap() {
        let manifest_path = entry.unwrap().path().join("manifest.json");
        if manifest_path.is_file() {
            let manifest: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(&manifest_path).unwrap()).unwrap();
            if let Some(id) = manifest.get("id").and_then(|v| v.as_str()) {
                fixture_ids.push(id.to_string());
            }
        }
    }
    assert!(!fixture_ids.is_empty(), "expected at least one fixture plugin manifest");
    for id in fixture_ids {
        forbidden.extend([format!("\"{id}\""), format!("'{id}'"), format!("web:{id}")]);
    }
    for dir in [
        "crates/bp-core/src",
        "crates/bp-core/data",
        "crates/bp-cli/src",
        "src-tauri/src",
        "renderer/src",
        "tauri",
    ] {
        check_sources(&root.join(dir), &forbidden);
    }
    check_file(&root.join("renderer/index.html"), &forbidden);
}

#[test]
fn core_has_no_desktop_dependencies() {
    let manifest = include_str!("../Cargo.toml");
    for name in ["tauri", "wry", "tao", "webview2", "egui", "gpui", "qt"] {
        let dep = regex::Regex::new(&format!(
            r#"(?m)^\s*{name}\s*=|package\s*=\s*"{name}"|dependencies\.{name}\]"#
        ))
        .unwrap();
        assert!(!dep.is_match(manifest), "GUI dependency in bp-core: {name}");
    }
}
