//! Describe potential changes without reading input values or executing a node.
use super::has_wired_input;
use crate::security::{is_inside_dir, resolve_workspace_io_path};
use crate::types::{Edge, NodeInstance, NodeSpec};
use serde::Serialize;
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileTarget {
    operation: &'static str,
    path: Option<String>,
    outside_blueprint_dir: Option<bool>,
    may_overwrite: bool,
    may_delete: bool,
    pub(super) description: String,
    // Confirmation notes may also be sent to a trigger. Keep local paths out.
    #[serde(skip)]
    pub(super) notice: String,
}

pub(super) fn describe(
    node: &NodeInstance,
    spec: Option<&NodeSpec>,
    edges: &[Edge],
    dir: Option<&Path>,
) -> Option<FileTarget> {
    let config = |key: &str| node.config.get(key).or_else(|| spec?.defaults.get(key));
    let text = |key: &str| config(key).and_then(|v| v.as_str());
    let wired = |key: &str| has_wired_input(edges, &node.id, key);
    let key = if node.type_id == "file.ops" {
        match text("op").unwrap_or("exists") {
            "exists" => return None,
            "copy" | "move" => "target",
            _ => "path",
        }
    } else {
        crate::file_targets::input(&node.type_id)?
    };
    let (operation, mut notice, may_overwrite, may_delete) = match node.type_id.as_str() {
        "file.ops" => match text("op").unwrap_or("exists") {
            "copy" => {
                let overwrite = config("overwrite").and_then(|v| v.as_bool()).unwrap_or(true);
                ("copy", "复制文件/目录，可能覆盖目标".into(), overwrite, false)
            }
            "move" => {
                let overwrite = config("overwrite").and_then(|v| v.as_bool()).unwrap_or(true);
                ("move", "移动文件/目录，将移除源路径".into(), overwrite, true)
            }
            "remove" => ("delete", "删除文件或目录".into(), false, true),
            "mkdir" => ("mkdir", "创建目录".into(), false, false),
            _ => return None,
        },
        "file.archive" => match text("action").unwrap_or("zip") {
            "unzip" => ("unzip", "解压 ZIP，可能覆盖目标目录内同名文件".into(), true, false),
            _ => ("zip", "打包 ZIP，可能覆盖目标压缩包".into(), true, false),
        },
        "file.rename-ext" => {
            let overwrite = config("overwrite")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let label = if overwrite {
                "批量改后缀，可能删除并覆盖同名文件"
            } else {
                "批量改后缀，跳过同名文件"
            };
            ("rename", label.into(), overwrite, overwrite)
        }
        "file.sync" => {
            let mode = text("mode").unwrap_or("replace");
            let prune =
                wired("pruneFrom") || text("pruneFrom").is_some_and(|v| !v.trim().is_empty());
            let mut label = match mode {
                "replace" => "同步目录，先清空目标目录".to_string(),
                "missing-only" => "同步目录，仅补缺失文件".to_string(),
                _ => "合并目录，可能覆盖同名文件".to_string(),
            };
            if mode != "replace" && prune {
                label.push_str("，可能删除冲突文件");
            }
            (
                "sync",
                label,
                mode != "missing-only",
                mode == "replace" || prune,
            )
        }
        _ => ("write", "写入文件，可能覆盖旧文件".into(), true, false),
    };
    // A wire wins over the configured fallback, including editable literal nodes.
    let (path, outside_blueprint_dir) = match crate::file_targets::configured(node, spec, key) {
        _ if wired(key) => {
            notice.push_str(" · 目标动态，运行时确定");
            (None, None)
        }
        Err(message) => {
            notice = message.to_owned();
            (None, None)
        }
        Ok(raw) => {
            let base = dir.and_then(|d| d.canonicalize().ok());
            let resolved = if base.is_some() || Path::new(raw).is_absolute() {
                resolve_workspace_io_path(raw, base.as_deref(), &[], true).ok()
            } else {
                None
            };
            let outside = base
                .as_deref()
                .zip(resolved.as_deref())
                .map(|(b, p)| !is_inside_dir(b, p));
            match outside {
                Some(true) => notice.push_str(" · 蓝图目录外"),
                None => notice.push_str(" · 目录范围未知"),
                Some(false) => {}
            }
            (
                Some(
                    resolved
                        .unwrap_or_else(|| raw.into())
                        .to_string_lossy()
                        .into_owned(),
                ),
                outside,
            )
        }
    };
    let description = match &path {
        Some(path) => format!("{notice} · {path}"),
        None => notice.clone(),
    };
    Some(FileTarget {
        operation,
        path,
        outside_blueprint_dir,
        may_overwrite,
        may_delete,
        description,
        notice,
    })
}

#[cfg(test)]
mod tests {
    use crate::audit::{analyze_at, summarize};
    use crate::catalog::create_hydrated_builtin_registry;
    use crate::types::BlueprintDoc;
    use serde_json::json;

    #[test]
    fn writes_use_the_child_directory_and_wires_override_static_fallbacks() {
        let reg = create_hydrated_builtin_registry();
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(dir.join("child")).unwrap();
        let dir = dir.canonicalize().unwrap();
        std::fs::write(
            dir.join("child/save.bp"),
            r#"export default workflow("Save", (bp) => {
            bp.writeText("Save", {filename:"../new/out.txt",text:"text"})
        })"#,
        )
        .unwrap();
        let doc: BlueprintDoc = serde_json::from_value(json!({
            "formatVersion":1, "nodes":[
                {"id":"invoke","typeId":"flow.call-blueprint","config":{"path":"child/save.bp"}},
                {"id":"value","typeId":"data.text"},
                {"id":"wired","typeId":"file.write","config":{"filename":"ignore.txt"}},
                {"id":"json","typeId":"file.write-json"},
                {"id":"xml","typeId":"xml.save"},
                {"id":"image","typeId":"file.save-image"},
                {"id":"excel","typeId":"excel.write"}
            ], "edges":[{"from":{"nodeId":"value","pinId":"text"},"to":{"nodeId":"wired","pinId":"filename"}}]
        })).unwrap();
        let audit = analyze_at(&doc, &doc.nodes, &reg.specs, Some(&dir));
        let target = |id: &str| json!(audit[id].sources[0])["fileTarget"].clone();
        assert_eq!(target("invoke")["path"], json!(dir.join("new/out.txt")));
        assert_eq!(target("invoke")["outsideBlueprintDir"], true);
        assert_eq!(target("invoke")["mayOverwrite"], true);
        assert!(!dir.join("new").exists());
        assert!(target("wired")["path"].is_null());
        assert!(target("wired")["outsideBlueprintDir"].is_null());
        for (id, ext) in [
            ("json", "json"),
            ("xml", "xml"),
            ("image", "png"),
            ("excel", "xlsx"),
        ] {
            assert_eq!(target(id)["path"], json!(dir.join(format!("output.{ext}"))));
            assert_eq!(target(id)["outsideBlueprintDir"], false);
        }
        let summary = json!(summarize(&doc.nodes, &audit)).to_string();
        assert!(summary.contains("蓝图目录外") && summary.contains("目标动态"));
        assert!(!summary.contains("ignore.txt"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sync_and_rename_report_distinct_overwrite_and_deletion_modes() {
        let reg = create_hydrated_builtin_registry();
        let dir = std::env::current_dir().unwrap();
        for (ty, config, overwrite, delete, label) in [
            ("file.sync", json!({"target":"out"}), true, true, "先清空"),
            (
                "file.sync",
                json!({"target":"out","mode":"merge"}),
                true,
                false,
                "合并",
            ),
            (
                "file.sync",
                json!({"target":"out","mode":"missing-only"}),
                false,
                false,
                "补缺失",
            ),
            (
                "file.sync",
                json!({"target":"out","mode":"missing-only","pruneFrom":"refs"}),
                false,
                true,
                "删除冲突",
            ),
            (
                "file.rename-ext",
                json!({"dir":"out"}),
                true,
                true,
                "删除并覆盖",
            ),
            (
                "file.rename-ext",
                json!({"dir":"out","overwrite":false}),
                false,
                false,
                "跳过",
            ),
        ] {
            let doc: BlueprintDoc = serde_json::from_value(json!({
                "formatVersion":1,"edges":[],"nodes":[{"id":"action","typeId":ty,"config":config}]
            }))
            .unwrap();
            let audit = analyze_at(&doc, &doc.nodes, &reg.specs, Some(&dir));
            let target = &json!(audit["action"].sources[0])["fileTarget"];
            assert_eq!(target["mayOverwrite"], overwrite);
            assert_eq!(target["mayDelete"], delete);
            assert!(target["description"].as_str().unwrap().contains(label));
        }
    }
}
