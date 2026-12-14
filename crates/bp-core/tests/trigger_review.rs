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
