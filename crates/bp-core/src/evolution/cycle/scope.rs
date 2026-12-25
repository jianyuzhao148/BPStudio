//! Admission for the two kinds of explicit local grant. Text grants are never
//! upgraded implicitly. A blueprint grant trusts data flow through the pinned
//! host operations; it is not a sandbox for hostile programs.
use super::super::{agents, explore, isolated};
use super::{CoreRegistry, Grant, Host};
use crate::ai_http::trial_images::TrialImages;
use crate::types::{BlueprintDoc, NodeInstance};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
mod bindings;

pub(super) const HOST_REJECTION: &str = "候选请求种子未授权的宿主操作";

#[derive(Default)]
pub(super) struct Policy {
    pub images: TrialImages,
    pub exec: Vec<(Option<String>, String)>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum EditScope {
    #[default]
    Text,
    Blueprint,
}

pub(super) enum Scope<'a> {
    Text {
        prefix: String,
        tail: String,
        pattern: regex::Regex,
        max: usize,
    },
    Blueprint {
        seed: Box<BlueprintDoc>,
        registry: &'a CoreRegistry,
        host: Option<&'a Host>,
        trial_json: bool,
        trial_programs: Vec<PathBuf>,
        images: TrialImages,
    },
}

fn nodes(doc: &BlueprintDoc) -> impl Iterator<Item = &NodeInstance> {
    doc.nodes
        .iter()
        .chain(doc.subgraphs.iter().flat_map(|s| &s.nodes))
}

fn requires_seed(
    node: &NodeInstance,
    registry: &CoreRegistry,
    trial_json: bool,
    assets: bool,
) -> bool {
    !isolated::allowed(node, registry)
        && node.type_id != "ai.agent"
        && !(assets && matches!(node.type_id.as_str(), "file.image" | "file.save-image"))
        && !(trial_json && matches!(node.type_id.as_str(), "file.json" | "file.write-json"))
}

impl<'a> Scope<'a> {
    // Report the admitted trial programs but omit launcher arguments,
    // dependency paths, provider settings, and evaluator configuration.
    pub(super) fn public_scope(&self) -> Value {
        match self {
            Self::Text { max, .. } => {
                json!({"mode":"text", "maxBytes":max, "workerMemories":false})
            }
            Self::Blueprint {
                seed,
                registry,
                trial_json,
                trial_programs,
                images,
                ..
            } => {
                let mut counts = BTreeMap::new();
                for n in nodes(seed)
                    .filter(|n| requires_seed(n, registry, *trial_json, images.assets.is_some()))
                {
                    *counts.entry(&n.type_id).or_insert(0usize) += 1;
                }
                let mut info = json!({
                    "mode":"blueprint", "trialJson":trial_json, "workerMemories":false,
                    "fixedHostOperations":counts,
                    "hostPolicy":"外部命令等宿主操作按种子逐个匹配，类型和配置须相同。保留 system.exec 命令、参数和工作目录的输入来源以及种子 Python 脚本的代码来源。"
                });
                if let Some(a) = &images.assets {
                    info["trialAssets"] = json!({
                        "provider":a.provider, "model":a.model,
                        "contract":"可按需新增 bp.agent，agentId=inline、outputFormat=image，使用上述 provider/model，prompt 为生图或编辑请求，images 为 Image[]。generatedImage 是返回的 Image，可用 bp.saveImage 写入本次 outputs 内的图片路径。bp.readImage 或 {kind:'image',path:绝对路径} 可引用已固定的原图和本次 outputs 内的素材或渲染图。图像返回后须由工作蓝图决定如何使用。"
                    });
                }
                if !trial_programs.is_empty() {
                    info["trialExec"] = json!(trial_programs);
                    info["hostPolicy"] = json!("新增命令或更改命令、参数、工作目录及其输入来源时，system.exec 通过 trialExec 调用获准的程序。cwd 须在本次 outputs 内。种子 Python 脚本的代码来源须保留。其他宿主操作沿用种子授权。");
                }
                info
            }
        }
    }
    pub(super) fn bind(
        g: &Grant,
        source: &str,
        doc: &BlueprintDoc,
        registry: &'a CoreRegistry,
        host: Option<&'a Host>,
    ) -> Result<Self, String> {
        if matches!(g.edit_scope, EditScope::Blueprint) {
            if g.editable_node.is_some() || g.suffix_pattern.is_some() || g.max_bytes.is_some() {
                return Err("整图授权与单节点文本授权不可混用".into());
            }
            let mut images = pinned_seed_images(doc, &g.dependencies);
            images.assets = g.trial_assets.clone();
            let mut trial_programs = Vec::new();
            if let Some(launcher) = &g.trial_exec {
                if launcher.programs.is_empty()
                    || std::iter::once(&launcher.executable)
                        .chain(&launcher.programs)
                        .any(|p| !p.is_absolute() || !g.dependencies.contains_key(p))
                    || launcher
                        .args
                        .iter()
                        .map(std::path::Path::new)
                        .any(|p| p.is_absolute() && !g.dependencies.contains_key(p))
                {
                    return Err(
                        "试跑启动器和允许的程序必须由 dependencies 固定绝对路径和摘要".into(),
                    );
                }
                trial_programs.clone_from(&launcher.programs);
            }
            return Ok(Self::Blueprint {
                seed: Box::new(doc.clone()),
                registry,
                host,
                trial_json: g.trial_json,
                trial_programs,
                images,
            });
        }
        if g.trial_json
            || g.trial_exec.is_some()
            || g.trial_assets.is_some()
            || g.accept_long_transform_warning
        {
            return Err("产物目录与长脚本建议选项仅适用于整图授权".into());
        }
        let (Some(id), Some(pattern), Some(max)) =
            (&g.editable_node, &g.suffix_pattern, g.max_bytes)
        else {
            return Err("文本授权缺少目标、匹配规则或字节上限".into());
        };
        if !(1..=16384).contains(&max) {
            return Err("授权长度无效".into());
        }
        let text = doc
            .nodes
            .iter()
            .find(|n| &n.id == id && n.type_id == "data.text")
            .and_then(|n| n.config.get("text"))
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty())
            .ok_or("授权目标必须是主图中有默认文本的 data.text 节点")?;
        let literal = json!(text).to_string();
        let mut matches = source.match_indices(&literal);
        let (offset, _) = matches.next().ok_or("目标必须是标准双引号文本字面量")?;
        if matches.next().is_some() {
            return Err("目标文本不唯一，拒绝含糊授权".into());
        }
        let (prefix, tail) = source.split_at(offset + literal.len() - 1);
        // A literal in a comment or in another field cannot grant permission.
        let mut expected = doc.clone();
        let node = expected.nodes.iter_mut().find(|n| &n.id == id).unwrap();
        node.config
            .insert("text".into(), json!(format!("{text}probe")));
        let probe = crate::script::compile_blueprint_script(
            &format!("{prefix}probe{tail}"),
            &registry.specs,
            false,
        )?;
        if expected != probe {
            return Err("授权位置并非独立的目标文本".into());
        }
        Ok(Self::Text {
            prefix: prefix.into(),
            tail: tail.into(),
            max,
            pattern: regex::Regex::new(&format!(r"\A(?:{pattern})\z"))
                .map_err(|e| e.to_string())?,
        })
    }
    pub(super) fn prepare(
        &self,
        source: String,
        prompts: &BTreeMap<String, String>,
    ) -> Result<String, String> {
        let edited = match self {
            Self::Text { .. } if !prompts.is_empty() => {
                return Err("当前文本授权不含 Agent 配置".into())
            }
            Self::Blueprint {
                registry,
                host,
                seed,
                images,
                ..
            } if !prompts.is_empty() => explore::rewrite(
                &source,
                prompts,
                registry,
                host.map(|h| &h.setup),
                Some((seed, &mut images.clone())),
            )?,
            _ => source,
        };
        self.check(&edited)?;
        Ok(edited)
    }
    pub(super) fn check(&self, source: &str) -> Result<Policy, String> {
        let mut pins = Policy::default();
        match self {
            Self::Text {
                prefix,
                tail,
                pattern,
                max,
            } => {
                let extra = source
                    .strip_prefix(prefix)
                    .and_then(|s| s.strip_suffix(tail))
                    .ok_or("候选修改了授权范围以外的源码")?;
                if !extra.is_empty()
                    && (extra.len() > *max
                        || extra.chars().any(|c| {
                            c.is_control() || matches!(c, '"' | '\\' | '\x60' | '$' | '{' | '}')
                        })
                        || !pattern.is_match(extra))
                {
                    return Err("追加文本超出授权字符集或长度".into());
                }
            }
            Self::Blueprint {
                seed,
                registry,
                host,
                trial_json,
                trial_programs,
                images,
            } => {
                let mut candidate =
                    crate::script::compile_blueprint_script(source, &registry.specs, false)?;
                if candidate.plugins != seed.plugins || candidate.demo != seed.demo {
                    return Err("候选变更了宿主插件或演示模式".into());
                }
                // Keep the same externally visible contract for every evaluation.
                let ports = |p: &[crate::types::PortSpec]| {
                    p.iter()
                        .map(|x| (x.id.clone(), x.port_type.clone()))
                        .collect::<BTreeMap<_, _>>()
                };
                if ports(&candidate.inputs) != ports(&seed.inputs)
                    || ports(&candidate.outputs) != ports(&seed.outputs)
                {
                    return Err("候选改变了基线的输入输出 ID 或类型".into());
                }
                // Check the original data flow before preparing agent nodes for
                // inference. A new source for executable text is a new operation.
                let previous = bindings::collect(seed, registry)?;
                let current = bindings::collect(&candidate, registry)?;
                pins.images = images.clone();
                agents::prepare_with_seed(
                    &mut candidate,
                    host.map(|h| &h.setup),
                    Some(seed),
                    Some(&mut pins.images),
                )?;
                // A seed operation can only authorize one node. Compare its
                // actual executable inputs as well as its static configuration.
                let mut prior: Vec<_> = bindings::scoped(seed)
                    .filter(|(_, n)| {
                        requires_seed(n, registry, *trial_json, images.assets.is_some())
                    })
                    .collect();
                for (scope, node) in bindings::scoped(&candidate) {
                    if !requires_seed(node, registry, *trial_json, images.assets.is_some()) {
                        continue;
                    }
                    let Some(index) = prior.iter().position(|(old_scope, n)| {
                        n.type_id == node.type_id
                            && n.config == node.config
                            && n.version == node.version
                            && n.extra == node.extra
                            && n.custom == node.custom
                            && n.custom_outputs == node.custom_outputs
                            && previous.get(&(old_scope.cloned(), n.id.clone()))
                                == current.get(&(scope.cloned(), node.id.clone()))
                    }) else {
                        if node.type_id == "system.exec" && !trial_programs.is_empty() {
                            if let Some(program) = node
                                .config
                                .get("command")
                                .and_then(Value::as_str)
                                .filter(|p| !p.is_empty())
                            {
                                if !trial_programs
                                    .iter()
                                    .any(|p| p.as_path() == std::path::Path::new(program))
                                {
                                    return Err(format!(
                                        "{HOST_REJECTION} {} (system.exec)",
                                        node.id
                                    ));
                                }
                            }
                            pins.exec.push((scope.cloned(), node.id.clone()));
                            continue;
                        }
                        return Err(format!("{HOST_REJECTION} {} ({})", node.id, node.type_id));
                    };
                    prior.swap_remove(index);
                }
            }
        }
        Ok(pins)
    }
}

// A script, interpreter or other locked dependency is never an image grant.
// Require the seed itself to declare the file and already send images to AI.
fn pinned_seed_images(
    doc: &BlueprintDoc,
    dependencies: &BTreeMap<std::path::PathBuf, String>,
) -> TrialImages {
    let mut pins = TrialImages::default();
    let uses_images = std::iter::once((&doc.nodes, &doc.edges))
        .chain(doc.subgraphs.iter().map(|s| (&s.nodes, &s.edges)))
        .any(|(ns, es)| {
            es.iter().any(|e| {
                e.to.pin_id == "images"
                    && ns
                        .iter()
                        .any(|n| n.type_id == "ai.agent" && n.id == e.to.node_id)
            })
        });
    if !uses_images {
        return pins;
    }
    for node in nodes(doc).filter(|n| n.type_id == "file.image") {
        let Some(name) = node.config.get("filename").and_then(Value::as_str) else {
            continue;
        };
        let file = std::path::Path::new(name.trim());
        if let Some(hash) = dependencies.get(file) {
            if let Ok(path) = file.canonicalize() {
                pins.files.insert(path, hash.clone());
            }
        }
    }
    pins
}

#[test]
fn only_explicitly_pinned_input_images_can_be_reused_by_new_nodes() {
    let registry = crate::catalog::create_hydrated_builtin_registry();
    let file = std::env::temp_dir().join(format!("{}.png", uuid::Uuid::new_v4()));
    let sibling = file.with_extension("txt");
    std::fs::write(&file, b"input").unwrap();
    std::fs::write(&sibling, b"other").unwrap();
    let source = r#"export default workflow("图像授权",{outputs:{result:"Text"}},(bp,input)=>{
        const pic=bp.readImage("输入",{id:"art",filename:ORIGINAL})
        const agent=bp.agent("审阅",{id:"review",agentId:"inline",provider:"custom",model:"test",prompt:"check",images:[pic.image]})
        return { result:agent.response }
    })"#.replace("ORIGINAL",&json!(file.to_string_lossy().replace('\\',"/")).to_string());
    let seed = crate::script::compile_blueprint_script(&source, &registry.specs, false).unwrap();
    let mut deps = BTreeMap::from([(sibling.clone(), "unrelated".to_string())]);
    assert!(pinned_seed_images(&seed, &deps).files.is_empty());
    deps.insert(file.clone(), "pinned".to_string());
    let images = pinned_seed_images(&seed, &deps);
    assert_eq!(images.files.len(), 1);
    assert_eq!(images.files[&file.canonicalize().unwrap()], "pinned");
    let mut no_images = seed.clone();
    no_images.edges.retain(|e| e.to.pin_id != "images");
    assert!(pinned_seed_images(&no_images, &deps).files.is_empty());
    std::fs::remove_file(&file).unwrap();
    std::fs::remove_file(&sibling).unwrap();
}
