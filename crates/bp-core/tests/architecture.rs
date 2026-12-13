//! Keep concrete plugin identities out of production host dispatch and UI code.
use std::{fs, path::Path};

fn check_sources(dir: &Path, forbidden: &[String]) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            check_sources(&path, forbidden);
        } else if matches!(
            path.extension().and_then(|s| s.to_str()),
            Some("rs" | "js" | "html")
        ) {
            let text = fs::read_to_string(&path).unwrap();
            // The core's fixture tests intentionally load real plugins.
            let production = text.split("#[cfg(test)]\nmod tests {").next().unwrap();
            for name in forbidden {
                assert!(
                    !production.contains(name),
                    "{} references plugin detail {name}",
                    path.display()
                );
            }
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
    ];
    for entry in fs::read_dir(root.join("examples/plugins")).unwrap() {
        let file = entry.unwrap().path().join("manifest.json");
        if file.is_file() {
            let manifest: serde_json::Value =
                serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
            let id = manifest["id"].as_str().unwrap();
            forbidden.extend([format!("\"{id}\""), format!("'{id}'"), format!("web:{id}")]);
        }
    }
    for dir in [
        "crates/bp-core/src",
        "crates/bp-cli/src",
        "src-tauri/src",
        "renderer/src",
        "tauri",
    ] {
        check_sources(&root.join(dir), &forbidden);
    }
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
