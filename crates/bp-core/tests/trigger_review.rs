use bp_core::{
    catalog::create_hydrated_builtin_registry,
    engine::PauseRequest,
    ext_plugin::StdioPluginProcess,
    trigger_watch::{TriggerWatchHandle, TriggerWatchOptions},
    types::BlueprintDoc,
};
use serde_json::json;
use std::{fs, path::Path, sync::Arc, time::Duration};

#[tokio::test]
async fn trigger_review_roundtrip_through_node_sdk() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/plugins/telegram-chat");
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&dir).unwrap();
    fs::copy(root.join("manifest.json"), dir.join("manifest.json")).unwrap();
    // The real plugin and SDK run in a child process. Replace only Telegram's transport.
    fs::write(dir.join("index.cjs"), r#"
const original = require(ENTRY)
module.exports = sdk => {
  const plugin = original(sdk)
  const watch = plugin.triggers['telegram-message']
  const chat = {id:-10}, from = {id:45}
  const queue = [{update_id:1,message:{chat,from,message_id:2,text:'hello'}}]
  let id = 5
  async function fetch(url, options) {
    const body = JSON.parse(options.body)
    let result = true
    if (url.endsWith('/getUpdates')) {
      await new Promise(resolve=>setTimeout(resolve,20))
      result = queue.splice(0)
    } else if (url.endsWith('/sendMessage')) {
      const message = {chat,message_id:++id}
      result = message
      if (id===6) queue.push({update_id:id,message:{chat,from,text:'channels=beta',reply_to_message:message}})
      else queue.push({update_id:id,callback_query:{id:'yes',from,message,data:body.reply_markup.inline_keyboard[0][0].callback_data}})
    }
    return {ok:true,json:async()=>({ok:true,result})}
  }
  plugin.triggers['telegram-message'] = (item,opts)=>watch(item,{...opts,fetch,pluginConfig:{botToken:'123:fake',allowedChatIds:'-10'}})
  return plugin
}
"#.replace("ENTRY",&json!(root.join("index.cjs")).to_string())).unwrap();
    let proc = StdioPluginProcess::spawn_from_dir(&dir).await.unwrap();
    let mut registry = create_hydrated_builtin_registry();
    proc.register_into(&mut registry);
    let doc: BlueprintDoc = serde_json::from_value(json!({"formatVersion":1,"nodes":[
        {"id":"receive","typeId":"telegram.on-message","config":{"triggerReview":true,"requireMention":false}}
    ],"edges":[]})).unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let handle = TriggerWatchHandle::start(
        &doc,
        &registry.specs,
        TriggerWatchOptions {
            plugin_triggers: vec![proc.clone()],
            on_fire: Arc::new(move |ev| {
                tx.send(ev).unwrap();
                Box::pin(async {})
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let limit = Duration::from_secs(5);
    let ev = tokio::time::timeout(limit, rx.recv())
        .await
        .unwrap()
        .unwrap();
    let reviewer = ev.reviewer.unwrap();
    let mut request = PauseRequest {
        pause_id: "gate".into(),
        editable: true,
        data: json!({"channels":"alpha"}),
        ..Default::default()
    };
    assert!(reviewer.review(&ev.payload, &request).await.is_err());
    request.allow_trigger_reply = true;
    let decision = tokio::time::timeout(limit, reviewer.review(&ev.payload, &request))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(decision.action, "resume");
    assert_eq!(decision.override_value, Some(json!({"channels":"beta"})));
    assert!(rx.try_recv().is_err());
    handle.stop().await;
    assert!(reviewer.review(&ev.payload, &request).await.is_err());
    proc.shutdown().await;
    fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn trigger_review_roundtrip_through_python_sdk() {
    let sdk_src = Path::new(env!("CARGO_MANIFEST_DIR")).join("plugin-sdk/python/bp_plugin_sdk.py");
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&dir).unwrap();
    fs::copy(&sdk_src, dir.join("bp_plugin_sdk.py")).unwrap();
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_string_pretty(&json!({
            "manifestVersion": 2,
            "id": "py-review-test",
            "name": "Python Review Test",
            "version": "1.0.0",
            "namespace": "pyrev",
            "permissions": ["review"],
            "command": "python3",
            "args": ["plugin.py"]
        }))
        .unwrap(),
    )
    .unwrap();
    let cancelled_flag = dir.join("cancelled.txt");
    fs::write(
        dir.join("plugin.py"),
        format!(
            r#"
import os, threading
from bp_plugin_sdk import serve_plugin, pin

CANCEL_FLAG = {flag}

def start_driver(item, ctx):
    def handle_review(payload, request, cancel_event):
        if request.get("pauseId") == "cancel-me":
            if cancel_event.wait(3.0):
                with open(CANCEL_FLAG, "w", encoding="utf-8") as fh:
                    fh.write("closed")
                return {{"action": "reject"}}
            return {{"action": "resume"}}
        return {{
            "action": "resume",
            "overrideValue": {{"channels": "py-beta", "from": payload.get("sender")}},
        }}

    ctx.on_review(handle_review)

    def fire_once():
        ctx.fire({{"sender": "alice", "text": "hi"}})

    threading.Thread(target=fire_once, daemon=True).start()

serve_plugin({{
    "id": "py-review-test",
    "namespace": "pyrev",
    "permissions": ["review"],
    "nodes": [{{
        "id": "pyrev.on-msg",
        "label": "On Message",
        "category": "触发器",
        "inputs": [],
        "outputs": [pin("next", "触发", "Exec"), pin("text", "文本", "Text")],
        "trigger": {{"kind": "py-msg", "outputs": {{"text": "text"}}}},
    }}],
    "triggers": {{"py-msg": start_driver}},
}})
"#,
            flag = json!(cancelled_flag.to_string_lossy().to_string())
        ),
    )
    .unwrap();

    let proc = StdioPluginProcess::spawn_from_dir(&dir).await.unwrap();
    let mut registry = create_hydrated_builtin_registry();
    proc.register_into(&mut registry);
    let doc: BlueprintDoc = serde_json::from_value(json!({
        "formatVersion": 1,
        "nodes": [{"id": "receive", "typeId": "pyrev.on-msg", "config": {"triggerReview": true}}],
        "edges": []
    }))
    .unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let handle = TriggerWatchHandle::start(
        &doc,
        &registry.specs,
        TriggerWatchOptions {
            plugin_triggers: vec![proc.clone()],
            on_fire: Arc::new(move |ev| {
                tx.send(ev).unwrap();
                Box::pin(async {})
            }),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let limit = Duration::from_secs(5);
    let ev = tokio::time::timeout(limit, rx.recv()).await.unwrap().unwrap();
    let reviewer = ev.reviewer.unwrap();

    // 1. Disallowed pause requests must be rejected before calling the plugin.
    let mut request = PauseRequest {
        pause_id: "py-gate".into(),
        editable: true,
        data: json!({"channels": "alpha"}),
        ..Default::default()
    };
    assert!(reviewer.review(&ev.payload, &request).await.is_err());

    // 2. Authorized review roundtrip through Python SDK on_review.
    request.allow_trigger_reply = true;
    let decision = tokio::time::timeout(limit, reviewer.review(&ev.payload, &request))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(decision.action, "resume");
    assert_eq!(
        decision.override_value,
        Some(json!({"channels": "py-beta", "from": "alice"}))
    );

    // 3. Dropping an in-flight review sends plugin.reviewClose and signals cancel_event.
    let cancel_req = PauseRequest {
        pause_id: "cancel-me".into(),
        allow_trigger_reply: true,
        ..Default::default()
    };
    let res = tokio::time::timeout(
        Duration::from_millis(200),
        reviewer.review(&ev.payload, &cancel_req),
    )
    .await;
    assert!(res.is_err(), "cancel-me handler should block until reviewClose");
    // Wait briefly for the Close Drop guard's plugin.reviewClose notification to reach Python.
    let mut saw_cancel = false;
    for _ in 0..30 {
        if cancelled_flag.is_file() {
            saw_cancel = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(saw_cancel, "Python SDK on_review cancel_event should be set by plugin.reviewClose");

    handle.stop().await;
    assert!(reviewer.review(&ev.payload, &request).await.is_err());
    proc.shutdown().await;
    fs::remove_dir_all(dir).unwrap();
}
