//! Exercise the shipping CLI, the real Agent runner and image consumers with
//! isolated provider homes and a local HTTP stub. No external model requests.
use serde_json::{json, Value};
use std::{fs, path::PathBuf, process::Command};

const EXAMPLE: &str = include_str!("../../../fixtures/agent-images.bp");
const GEMINI: &str = include_str!("../../../fixtures/agent-images-gemini.bp");
const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const FAKE: &str = r#"#!/usr/bin/env python3
import base64, json, os, pathlib, sys, uuid
png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=')
mode = os.environ['FAKE_MODE']
if '--input-format' in sys.argv:
    assert '--sandbox' in sys.argv and '--mode=plan' in sys.argv and '--model' not in sys.argv
    prompt = json.loads(sys.stdin.readline())['message']['content']
    assert 'image-generator' in prompt
    root = pathlib.Path.home() / '.gemini' / 'antigravity-cli' / 'brain'
    parent, child, other = [str(uuid.uuid4()) for _ in range(3)]
    print(json.dumps(dict(event='init',conversation_id=parent)))
    for name in (parent, child, other):
        (root / name).mkdir(parents=True)
    (root / other / 'wrong.png').write_bytes(png)
    (root / child / '.user_uploaded').mkdir()
    (root / child / '.user_uploaded' / 'wrong.png').write_bytes(png)
    if mode == 'direct':
        (root / parent / 'art.png').write_bytes(png)
        step = dict(tool_name='generate_image')
    else:
        agents = [dict(type_name='image-generator', conversation_id=child),
                  dict(type_name='reviewer', conversation_id=other),
                  dict(type_name='image-generator', conversation_id='../' + other)]
        step = dict(tool_name='invoke_subagent', subagent_info=dict(subagents=agents))
        if mode != 'capacity':
            (root / child / 'art.png').write_bytes(png)
    print(json.dumps(dict(event='step_update',step_update=step)))
    text = '503 UNAVAILABLE' if mode == 'capacity' else str(root / other / 'wrong.png')
    print(json.dumps(dict(event='result',result=dict(conversation_id=parent,
        status='ERROR' if mode == 'error' else 'SUCCESS',response=text))),flush=True)
    sys.exit(0)
prompt = sys.stdin.read()
assert '--ephemeral' in sys.argv and 'read-only' in sys.argv
if mode == 'asset':
    assert sys.argv[sys.argv.index('-m')+1]=='fake-image'
    assert '--ignore-user-config' in sys.argv and '--no-subagents' in sys.argv
    assert 'shell_tool' in sys.argv and pathlib.Path.cwd().name=='outputs'
    if '-i' in sys.argv:
        assert pathlib.Path(sys.argv[sys.argv.index('-i')+1]).read_bytes()==png
else:
    assert '-m' not in sys.argv
home = pathlib.Path(os.environ['CODEX_HOME'])
thread = str(uuid.uuid4())
folder = home / 'generated_images' / thread
folder.mkdir(parents=True)
print(json.dumps(dict(type='thread.started', thread_id=thread)))
def completed(**item):
    print(json.dumps(dict(type='item.completed', item=item)))
other = folder.parent / str(uuid.uuid4())
other.mkdir()
(other / 'unrelated.png').write_bytes(png)
(folder / 'bad.png').write_text('broken')
(folder / 'truncated.png').write_bytes(png[:-4])
stale = folder / 'old.png'
stale.write_bytes(png)
os.utime(stale, (1000000000, 1000000000))
reply = '![pretend](' + str(other / 'unrelated.png') + ')'
if mode in ('images','asset') or (mode == 'repair' and not (home / 'called').exists()):
    (folder / 'a.png').write_bytes(png)
    (folder / 'b.gif').write_bytes(base64.b64decode('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='))
    completed(type='tool_call', tool='image_generation')
    reply = 'ready'
elif mode == 'repair':
    reply = '{"ok":true}'
elif mode == 'missing':
    completed(type='tool_call', tool='image_generation')
elif mode == 'forged':
    print(json.dumps(dict(type='thread.started', thread_id='../' + other.name)))
    completed(type='image_generation', saved_path=str(other / 'unrelated.png'))
completed(type='agent_message', text=reply)
with (home / 'called').open('a') as log:
    log.write('1')
"#;

struct Lab(PathBuf);
impl Drop for Lab {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Lab {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("bp agent {}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let script = root.join("fake.py");
        fs::write(&script, FAKE).unwrap();
        #[cfg(windows)]
        let launcher = {
            let cmd = root.join("fake.cmd");
            let py = bp_core::ext_plugin::resolve_interpreter("python");
            fs::write(
                &cmd,
                format!("@echo off\r\n\"{py}\" -X utf8 \"%~dp0fake.py\" %*\r\n"),
            )
            .unwrap();
            cmd
        };
        #[cfg(unix)]
        let launcher = {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            script
        };
        let settings = json!({"providers":{
            "codex":{"authMode":"api-key","cliPath":launcher},
            "gemini":{"authMode":"api-key","cliPath":launcher}
        }});
        fs::write(root.join("service-settings.json"), settings.to_string()).unwrap();
        Self(root)
    }

    fn run(&self, source: &str, mode: &str, args: &[&str]) -> Value {
        fs::write(self.0.join("draw.bp"), source).unwrap();
        let out = Command::new(env!("CARGO_BIN_EXE_bp"))
            .current_dir(&self.0)
            .env("BP_STUDIO_USER_DATA", &self.0)
            .env("CODEX_HOME", &self.0)
            .env("USERPROFILE", &self.0)
            .env("HOME", &self.0)
            .env_remove("GEMINI_AUTH_MODE")
            .env_remove("GEMINI_API_KEY")
            .env_remove("GOOGLE_API_KEY")
            .env_remove("CODEX_AUTH_MODE")
            .env("TEMP", &self.0)
            .env("TMP", &self.0)
            .env("TMPDIR", &self.0)
            .env("FAKE_MODE", mode)
            .args([
                "run",
                "draw.bp",
                "--no-default-plugins",
                "--json",
                "--trace",
                "--pause-policy",
                "approve",
            ])
            .args(args)
            .output()
            .unwrap();
        let result: Value =
            serde_json::from_slice(&out.stdout).unwrap_or_else(|_| panic!("{out:?}"));
        assert_eq!(result["ok"], out.status.success(), "{result}");
        result
    }
}

const CLI: &[&str] = &["--provider-auth", "codex=codex-cli"];

#[test]
fn cycle_assets_require_pinned_service_and_keep_edits_in_the_trial() {
    use bp_core::crypto::sha256_hex;
    let lab = Lab::new();
    let read = |name: &str| fs::read_to_string(lab.0.join(name)).unwrap();
    let mut settings: Value = serde_json::from_str(&read("service-settings.json")).unwrap();
    let cli = PathBuf::from(settings["providers"]["codex"]["cliPath"].as_str().unwrap());
    settings["providers"]["codex"]["model"] = json!("fake-image");
    settings["providers"]["codex"]["authMode"] = json!("codex-cli");
    settings["providers"]["custom"] = json!({"endpoint":"http://127.0.0.1:1/v1","model":"local"});
    fs::write(lab.0.join("service-settings.json"), settings.to_string()).unwrap();
    let judge = r#"import pathlib,json
p=pathlib.Path
assert p('outputs/a.png').read_bytes()==p('outputs/b.png').read_bytes()
print(json.dumps(dict(training=dict(saved=True),holdout=dict(saved=True),feedback="ok")))
"#;
    let researcher = include_str!("../../../fixtures/evolution/researcher.bp");
    fs::write(lab.0.join("research.bp"), researcher).unwrap();
    fs::write(lab.0.join("check.py"), judge).unwrap();
    let python = Command::new(if cfg!(windows) { "python" } else { "python3" })
        .args(["-c", "import sys;print(sys.executable)"])
        .output()
        .unwrap();
    let suite = |s: &str| json!({"cases":[{"name":"saved","inputs":{"group":s},"expect":{"outputs":{"pass":true}}}]});
    let mut grant = json!({"editScope":"blueprint","goal":"image","training":suite("train"),"holdout":suite("hold"),
        "interpreter":String::from_utf8(python.stdout).unwrap().trim(),"judge":lab.0.join("check.py"),
        "judgeSha256":sha256_hex(judge),"researcher":lab.0.join("research.bp"),"researcherSha256":sha256_hex(researcher),
        "maxRuns":1,"timeoutMs":30000,"generations":1,"patience":1,"rounds":1,"repeats":2,"maxRequests":4,
        "dependencies":{(cli.to_str().unwrap()):sha256_hex(&fs::read_to_string(&cli).unwrap())}});
    let source = r#"export default workflow("assets",{outputs:{reply:"Text"}},(bp)=>{
      const a=bp.agent("draw",{id:"first",agentId:"inline",provider:"codex",model:"fake-image",outputFormat:"image",prompt:"draw"})
      const f=bp.saveImage("save",{id:"save",image:a.generatedImage,path:"outputs/a.png"})
      const b=bp.agent("edit",{id:"second",agentId:"inline",provider:"codex",model:"fake-image",outputFormat:"image",prompt:"edit",images:[f.saved]})
      bp.saveImage("variant",{id:"variant",image:b.generatedImage,path:"outputs/b.png"})
      return {reply:b.response}
    })"#;
    let run = |id: &str, bp: &str, g: &Value, pass: bool| {
        let mut g = g.clone();
        g["seedSha256"] = json!(sha256_hex(bp));
        fs::write(lab.0.join("worker.bp"), bp).unwrap();
        fs::write(lab.0.join("grant.json"), g.to_string()).unwrap();
        let result = Command::new(env!("CARGO_BIN_EXE_bp"))
            .current_dir(&lab.0)
            .env("BP_STUDIO_USER_DATA", &lab.0)
            .env("CODEX_HOME", &lab.0)
            .env("FAKE_MODE", "asset")
            .env("HOME", &lab.0)
            .env("USERPROFILE", &lab.0)
            .env_remove("CODEX_AUTH_MODE")
            .args([
                "evolve",
                "cycle",
                "worker.bp",
                "--task",
                id,
                "--grant",
                "grant.json",
                "--agent-provider",
                "custom",
                "--json",
            ])
            .output()
            .unwrap();
        assert_eq!(
            result.status.success(),
            pass,
            "{id}: {} {}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
    };
    run("unapproved", source, &grant, false);
    grant["trialAssets"] = json!({"provider":"codex","model":"fake-image","cliPath":cli});
    run(
        "wrong-model",
        &source.replace("fake-image", "other"),
        &grant,
        false,
    );
    assert!(!lab.0.join("called").exists());
    run("allowed", source, &grant, true);
    assert_eq!(read("called"), "11");
    run(
        "escape",
        &source.replace("outputs/b.png", "bad.png"),
        &grant,
        false,
    );
    assert!(!lab.0.join("bad.png").exists());
}

#[test]
fn antigravity_collects_only_image_tool_sessions_and_propagates_failure() {
    let args = ["--provider-auth", "gemini=antigravity-cli"];
    for mode in ["direct", "subagent", "capacity", "error"] {
        let lab = Lab::new();
        let run = lab.run(GEMINI, mode, &args);
        let saved = lab.0.join(".bpstudio-outputs/gemini-boat.png");
        if matches!(mode, "capacity" | "error") {
            assert_eq!(run["ok"], false, "{run}");
            assert!(!saved.exists());
            if mode == "capacity" {
                assert!(run["error"].as_str().unwrap().contains("503"));
            }
            continue;
        }
        assert_eq!(run["ok"], true, "{run}");
        let out = &run["workflowOutputs"];
        assert_eq!(out["generated"], true);
        assert_eq!(out["images"], json!([out["first"]]));
        assert_eq!(out["first"]["mime"], "image/png");
        let path = PathBuf::from(out["first"]["path"].as_str().unwrap());
        assert!(path.starts_with(lab.0.join("bpstudio-artifacts")));
        assert_eq!(fs::read(saved).unwrap(), fs::read(path).unwrap());
    }
}

// A one-shot generateContent endpoint inspecting exactly what the CLI sends.
fn gemini_http(source: &str, response: Value) -> (Value, String, Value) {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::time::{Duration, Instant};

    let lab = Lab::new();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/v1beta/models", listener.local_addr().unwrap());
    let settings = json!({"providers":{"gemini":{"endpoint":url,"authMode":"api-key"}}});
    fs::write(lab.0.join("service-settings.json"), settings.to_string()).unwrap();
    let handle = std::thread::spawn(move || {
        let started = Instant::now();
        let (mut socket, _) = loop {
            if let Ok(pair) = listener.accept() {
                break pair;
            }
            assert!(
                started.elapsed() < Duration::from_secs(12),
                "no HTTP request"
            );
            std::thread::sleep(Duration::from_millis(10));
        };
        socket.set_nonblocking(false).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut reader = BufReader::new(&socket);
        let mut request = String::new();
        reader.read_line(&mut request).unwrap();
        let mut len = 0;
        for header in reader.by_ref().lines() {
            let header = header.unwrap();
            if header.is_empty() {
                break;
            }
            if let Some(n) = header.to_ascii_lowercase().strip_prefix("content-length:") {
                len = n.trim().parse().unwrap();
            }
        }
        let mut body = vec![0; len];
        reader.read_exact(&mut body).unwrap();
        let response = response.to_string();
        write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
        (request, serde_json::from_slice::<Value>(&body).unwrap())
    });
    let run = lab.run(source, "", &[]);
    let (request, body) = handle.join().unwrap();
    let saved = lab.0.join(".bpstudio-outputs/gemini-boat.png");
    if run["ok"] == true {
        let out = &run["workflowOutputs"];
        assert_eq!(out["generated"], true);
        assert_eq!(out["first"], out["images"][0]);
        assert_eq!(
            fs::read(saved).unwrap(),
            fs::read(out["first"]["path"].as_str().unwrap()).unwrap()
        );
        assert!(!run.to_string().contains(PNG));
    } else {
        assert!(!saved.exists());
    }
    (run, request, body)
}

#[test]
fn gemini_api_requests_image_output_and_discards_thoughts_and_invalid_parts() {
    let image = json!({"mimeType":"image/png","data":PNG});
    let response = json!({"candidates":[{"content":{"parts":[
        {"thought":true,"inlineData":image}, {"text":"ready"},
        {"inlineData":{"mimeType":"image/jpeg","data":PNG}},
        {"inlineData":{"mimeType":"image/png","data":"!"}},
        {"inlineData":image}, {"inline_data":{"mime_type":"image/png","data":PNG}}
    ]}}]});
    let (run, request, body) = gemini_http(GEMINI, response);
    assert_eq!(run["ok"], true, "{run}");
    assert!(request.contains("/v1beta/models/gemini-3.1-flash-image:generateContent"));
    assert_eq!(
        body["generationConfig"]["responseModalities"],
        json!(["TEXT", "IMAGE"])
    );
    assert!(body.get("tools").is_none());
    assert_eq!(
        run["workflowOutputs"]["images"].as_array().unwrap().len(),
        2
    );
    assert_eq!(run["workflowOutputs"]["reply"], "ready");
}

#[test]
fn gemini_api_keeps_explicit_model_and_optional_images_with_tools() {
    let source = GEMINI.replace("outputFormat: \"image\"",
        "outputFormat: \"text\", model: \"models/my-image-model\", interactionMode: \"ask-when-needed\"");
    let response = json!({"candidates":[{"content":{"parts":[
        {"inlineData":{"mimeType":"image/png","data":PNG}}
    ]}}]});
    let (run, request, body) = gemini_http(&source, response);
    assert_eq!(run["ok"], true, "{run}");
    assert!(request.contains("/v1beta/models/my-image-model:generateContent"));
    assert!(body.get("generationConfig").is_none());
    assert!(body.pointer("/tools/0/functionDeclarations/0").is_some());
}

#[test]
fn gemini_api_fails_preflight_without_credentials_and_reports_blocked_images() {
    let lab = Lab::new();
    let missing = lab.run(GEMINI, "", &[]);
    assert_eq!(missing["trace"]["completedNodeIds"], json!([]), "{missing}");
    assert!(missing["error"].as_str().unwrap().contains("API Key"));
    let (run, _, _) = gemini_http(GEMINI, json!({"promptFeedback":{"blockReason":"SAFETY"}}));
    assert_eq!(run["ok"], false);
    assert!(run["error"].as_str().unwrap().contains("SAFETY"));
}

#[test]
fn codex_images_pass_through_review_save_and_pin_without_another_call() {
    let lab = Lab::new();
    let run = lab.run(EXAMPLE, "images", CLI);
    assert_eq!(run["ok"], true, "{run}");
    let out = &run["workflowOutputs"];
    assert_eq!(out["generated"], true);
    assert_eq!(out["reply"], "ready");
    assert_eq!(out["images"].as_array().unwrap().len(), 2);
    assert_eq!(out["first"], out["images"][0]);
    assert_eq!(out["first"]["mime"], "image/png");
    assert_eq!(out["images"][1]["mime"], "image/gif");
    assert_eq!(
        run["trace"]["nodes"][1]["outputs"]["hasResultImage"],
        "false"
    );
    let saved = lab.0.join(".bpstudio-outputs/boat.png");
    let bytes = fs::read(out["first"]["path"].as_str().unwrap()).unwrap();
    assert_eq!(fs::read(&saved).unwrap(), bytes);
    fs::remove_file(&saved).unwrap();
    fs::remove_dir_all(lab.0.join("generated_images")).unwrap();
    let pin = json!({"generatedImage":out["first"],"generatedImages":out["images"],"hasGeneratedImage":true});
    let replay = lab.run(EXAMPLE, "missing", &["--pin", &format!("art={pin}")]);
    assert_eq!(replay["trace"]["pinnedNodeIds"], json!(["art"]), "{replay}");
    assert_eq!(fs::read(saved).unwrap(), bytes);
    assert_eq!(fs::read_to_string(lab.0.join("called")).unwrap(), "1");
}

#[test]
fn missing_image_and_unsupported_provider_fail_without_saving_or_retrying() {
    let lab = Lab::new();
    let no_cli = lab.run(EXAMPLE, "missing", &[]);
    assert!(no_cli["error"].as_str().unwrap().contains("Codex CLI"));
    assert_eq!(no_cli["trace"]["completedNodeIds"], json!([]));
    assert!(!lab.0.join("called").exists());
    let demo = lab.run(EXAMPLE, "missing", &["--demo"]);
    assert_eq!(demo["workflowOutputs"]["first"]["demo"], true, "{demo}");
    assert!(!lab.0.join("called").exists());
    let missing = lab.run(EXAMPLE, "missing", CLI);
    assert!(missing["error"]
        .as_str()
        .unwrap()
        .contains("未获取到生成图片"));
    assert_eq!(fs::read_to_string(lab.0.join("called")).unwrap(), "1");
    assert!(!lab.0.join(".bpstudio-outputs/boat.png").exists());
}

#[test]
fn text_ignores_forged_paths_and_json_repair_keeps_initial_images() {
    let lab = Lab::new();
    let source = r#"export default workflow("Optional", {
        outputs: { images: "Image[]", generated: "Boolean", reply: "Text" }
    }, (bp) => {
        const a = bp.agent("Art", { provider:"codex", prompt:"draw", outputFormat:"text" })
        return { images: a.generatedImages, generated: a.hasGeneratedImage, reply: a.response }
    })"#;
    let run = lab.run(source, "forged", CLI);
    assert_eq!(run["workflowOutputs"]["generated"], false, "{run}");
    assert_eq!(run["workflowOutputs"]["images"], json!([]));
    assert!(run["workflowOutputs"]["reply"]
        .as_str()
        .unwrap()
        .contains("pretend"));
    let auto = lab.run(source, "images", CLI);
    assert_eq!(auto["workflowOutputs"]["generated"], true, "{auto}");
    let lab = Lab::new();
    let repair = lab.run(&source.replace("\"text\"", "\"json\""), "repair", CLI);
    assert_eq!(
        repair["workflowOutputs"]["reply"], "{\"ok\":true}",
        "{repair}"
    );
    assert_eq!(
        repair["workflowOutputs"]["images"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(fs::read_to_string(lab.0.join("called")).unwrap(), "11");
}
