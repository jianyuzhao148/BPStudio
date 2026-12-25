//! Generates compact TypeScript declarations (`bp.d.ts`) from the live catalog
//! (builtin standard library + any loaded external plugins) so external AI agents
//! see exact types, options, and authoring idioms in ~3KB instead of 70KB of UI metadata.

use serde_json::Value;
use std::collections::BTreeMap;

fn wire_to_ts(ty: &str) -> String {
    match ty {
        "Text" => "string".into(),
        "Text[]" => "string[]".into(),
        "Number" => "number".into(),
        "Number[]" => "number[]".into(),
        "Boolean" => "boolean".into(),
        "Boolean[]" => "boolean[]".into(),
        "Any" => "any".into(),
        "Any[]" => "any[]".into(),
        "JSON" => "Record<string, any>".into(),
        "Record" => "Record<string, any>".into(),
        "Record[]" => "Record<string, any>[]".into(),
        other => other.to_string(),
    }
}

fn safe_ts_ident(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '$' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty()
        || cleaned
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_digit())
    {
        format!("_{}", cleaned)
    } else {
        cleaned
    }
}

/// Renders compact `bp.d.ts` declarations for the built-in `"bp"` v2 standard library
/// plus all loaded external plugins in `catalog`.
pub fn generate_bp_dts(catalog: &Value) -> String {
    let mut out = String::from(
r#"// BP Studio Native TypeScript Blueprint Declarations (bp.d.ts)
// Idioms:
//   - `export default function main(arg = "default") { ... return { ... } }` -> workflow entry, inputs & outputs
//   - `function sub(x: Image) { ... }` -> auto-compiled to collapsible Subgraph when calling bp effects; pure helper otherwise
//   - `import sub from "./sub.bp"` -> static cross-file blueprint call (full whitebox risk propagation)
//   - Plain TS logic between bp calls is automatically folded into zero-I/O JS sandbox nodes (no manual transforms, no python escape hatch)
//   - For Codex / Antigravity (`agy`) / Claude CLI agents, ALWAYS use `agent<T>({ backend, cwd, access })` (never shell out via `exec`)

declare type Text = string;
declare type Number = number;
declare type Boolean = boolean;
declare type JSON = Record<string, any>;
declare type XML = Record<string, any>;
declare interface Image { kind: "image"; path: string; name?: string; mime?: string; }
declare interface File { kind: "file"; path: string; name?: string; }

declare module "bp" {
  export type AgentBackend = "auto" | "codex" | "agy" | "claude" | "gemini" | "deepseek" | "anthropic" | "custom";
  export type AgentAccess = "read" | "write" | "full-auto";
  export type AgentAuthMode = "inherit" | "auto" | "cli" | "api-key";

  export interface AgentOptions {
    /** Managed AI backend: "auto" picks ready API/CLI; "codex" / "agy" / "claude" run local CLI or API. */
    backend?: AgentBackend;
    /** Optional saved agent profile ID (omit for inline backend). */
    profile?: string;
    model?: string;
    prompt: string;
    systemPrompt?: string;
    /** Working directory for CLI agents (relative to blueprint dir or absolute). */
    cwd?: string;
    /** Filesystem/tool permission for CLI agents: "read" (default), "write", or "full-auto". */
    access?: AgentAccess;
    authMode?: AgentAuthMode;
    timeoutMs?: number;
    images?: Image[];
    context?: JSON;
    blueprintImage?: Image;
    /** Optional JSON Schema object (or pass TypeScript generic `agent<MyType>(...)`). */
    schema?: JSON;
    repairAttempts?: 0 | 1 | 2 | 3;
    trackFileChanges?: boolean;
    tools?: {
      askUser?: boolean;
      blueprints?: string[];
      blueprintTools?: "off" | "subgraphs" | "workspace" | "recent" | "recent-review" | "listed-review";
    };
    skills?: string[];
    mcpServers?: string[];
  }

  /**
   * Managed AI Agent node (cost + trace + Pin mock + JSON Schema auto-repair + native image gen).
   * - `agent("...", opts)` -> returns `string` (`.response`, `.json`, `.context`, `.trace`, `.generatedImage`, `.generatedImages`)
   * - `agent<{ pass: boolean; score: number }>("...", opts)` -> compiles TS type to JSON Schema & returns typed object
   * - `agent<Image>("...", opts)` -> native Codex/Gemini image generation returning `Image`
   */
  export function agent<T = string>(name: string, opts: AgentOptions): T;

  /** Human-in-the-loop approval gate. Branch with `if (review.approved) { ... } else { ... }`. */
  export function pause<T = any>(name: string, opts: { data?: T; note?: string }): {
    approved: boolean;
    rejected: boolean;
    value: T;
    comment: string;
  };

  /**
   * Deterministic local executable invocation (e.g. `["cargo", "build"]`, `["ffmpeg", ...]`).
   * Prefer `cmd: string[]` over shell strings. Do NOT wrap `codex`/`agy`/`claude` or multi-step python/bash scripts.
   */
  export function exec(name: string, opts: {
    cmd?: string[];
    command?: string;
    args?: string;
    cwd?: string;
    timeoutMs?: number;
    confirmBeforeRun?: boolean;
    trackFileChanges?: boolean;
  }): { stdout: string; stderr: string; exitCode: number };

  export function log<T = any>(name: string, opts: { value?: T; label?: string; level?: "info" | "good" | "warn" | "error" }): { value: T };
  export function assert(name: string, opts: { condition: boolean; message?: string }): void;
  export function delay(name: string, opts: { ms: number }): void;
  export function now(opts?: { format?: "YYYY-MM-DD_HH-mm-ss" | "YYYY-MM-DD HH:mm:ss" | "YYYY-MM-DD" | "ISO" }): { text: string; timestamp: number };

  export namespace fs {
    export function read(name: string, opts: { path: string }): { text: string };
    export function write(name: string, opts: { path: string; text: string }): void;
    export function readJson(name: string, opts: { path: string; allowMissing?: boolean }): { document: JSON };
    export function writeJson(name: string, opts: { path: string; document: JSON }): void;
    export function list(name: string, opts?: { dir?: string; ext?: string[] | string; recursive?: boolean }): { files: File[]; images: Image[]; count: number };
    export function exists(name: string, opts: { path: string }): { exists: boolean; isDir: boolean; isFile: boolean; size: number; path: string };
    export function mkdir(name: string, opts: { path: string }): { path: string };
    export function copy(name: string, opts: { from: string; to: string; overwrite?: boolean }): { path: string };
    export function move(name: string, opts: { from: string; to: string; overwrite?: boolean }): { path: string };
    export function remove(name: string, opts: { path: string; recursive?: boolean }): { path: string };
    export function sync(name: string, opts: { from: string; to: string; mode?: "replace" | "merge" | "missing-only"; exclude?: string; pruneFrom?: string }): { copied: number; skipped: number; pruned: number; target: string };
    export function renameExt(name: string, opts: { dir: string; fromExt: string; toExt: string; recursive?: boolean; overwrite?: boolean }): { count: number; files: string[] };
    export function hash(name: string, opts?: { dir?: string; algorithm?: "md5" | "sha256"; exclude?: string }): { manifest: JSON; count: number; totalBytes: number };
    export function diff(opts: { oldManifest: JSON; newManifest: JSON }): { updated: string[]; added: string[]; changed: string[]; removed: string[]; count: number; hasChanges: boolean; rows: Record<string, any>[]; report: JSON };
    export function readImage(name: string, opts: { path: string }): { image: Image };
    export function saveImage(name: string, opts: { image: Image; path: string }): { saved: Image };
    export function ref(name: string, opts: { path: string }): { file: File };
  }

  export namespace archive {
    export function zip(name: string, opts: { from: string; to: string }): { path: string; entryCount: number; size: number; files: string[] };
    export function unzip(name: string, opts: { from: string; to: string }): { path: string; entryCount: number; size: number; files: string[] };
    export function verify(name: string, opts: { path: string; requiredEntries?: string; verifyCrc?: boolean }): { valid: boolean; entryCount: number; size: number };
  }

  export namespace table {
    export function readCsv(name: string, opts: { path: string; delimiter?: string }): { rows: Record<string, any>[]; headers: string[]; count: number };
    export function writeCsv(name: string, opts: { path: string; rows: Record<string, any>[]; delimiter?: string }): void;
    export function readExcel(name: string, opts: { path: string }): { rows: Record<string, any>[] };
    export function writeExcel(name: string, opts: { path: string; rows: Record<string, any>[] }): void;
  }

  export namespace xml {
    export function read(name: string, opts: { path: string }): { document: XML };
    export function write(name: string, opts: { path: string; document: XML }): void;
  }

  export namespace http {
    export function get(name: string, opts: { url: string; headers?: JSON; timeoutMs?: number }): { status: number; text: string; json: JSON };
    export function post(name: string, opts: { url: string; body?: any; headers?: JSON; timeoutMs?: number }): { status: number; text: string; json: JSON };
    export function put(name: string, opts: { url: string; body?: any; headers?: JSON; timeoutMs?: number }): { status: number; text: string; json: JSON };
    export function patch(name: string, opts: { url: string; body?: any; headers?: JSON; timeoutMs?: number }): { status: number; text: string; json: JSON };
    export function del(name: string, opts: { url: string; headers?: JSON; timeoutMs?: number }): { status: number; text: string; json: JSON };
    export function request(name: string, opts: { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; url: string; body?: any; headers?: JSON; timeoutMs?: number }): { status: number; text: string; json: JSON };
  }

  export namespace git {
    export function status(name: string, opts?: { repoDir?: string; timeoutMs?: number }): { branch: string; head: string; dirty: boolean; summary: string };
    export function pull(name: string, opts?: { repoDir?: string; timeoutMs?: number }): { branch: string; head: string; before: string; changed: boolean; summary: string };
    export function diff(name: string, opts: { repoDir?: string; baseRef: string; timeoutMs?: number }): { commits: Record<string, any>[]; files: Record<string, any>[]; diffText: string; summary: string };
  }

  export namespace flow {
    /** Concurrent / fault-tolerant batch map returning collected array in original order. */
    export function map<T, R>(name: string, items: T[], opts: { concurrency?: 1 | 2 | 3 | 4 | 8 | 16; continueOnError?: boolean }, fn: (item: T, index: number) => R): R[];
    export function forEach<T, S = any>(name: string, items: T[], opts: { concurrency?: 1 | 2 | 3 | 4 | 8 | 16; continueOnError?: boolean; initialState?: S }, fn: (item: T, index: number, state: S) => any): { finalState: S; results: any[]; failedItems: T[]; failedCount: number; errors: string[] };
    export function forRange<S = any>(name: string, opts: { start?: number; end: number; step?: number; initialState?: S }, fn: (index: number, state: S) => any): { finalState: S; results: any[] };
    /** Up to 16 parallel branches returning a destructurable tuple of branch return values. */
    export function parallel<T extends any[]>(name: string, branches: { [K in keyof T]: () => T[K] }): T;
    export function parallel<T extends any[]>(name: string, opts: { failureMode?: "fail-fast" | "settle-all" }, branches: { [K in keyof T]: () => T[K] }): T;
    export function retry<R>(name: string, opts: { attempts?: number; maxAttempts?: number; delayMs?: number }, fn: (attempt: number) => R): R;
    export function callBlueprint(name: string, opts: { path: string; inputs?: JSON; pausePolicy?: "inherit" | "approve" | "reject" | "fail"; failOnChildFailures?: boolean }): { outputs: JSON; status: string; failures: JSON };
    export function onGit(name: string, opts: { repoDir?: string; branch?: string; watchMode?: "remote" | "remote-pull" | "local"; intervalSec?: number; concurrencyMode?: "queue" | "parallel" | "skip"; maxConcurrency?: number }, handler: (ev: any) => void): void;
    export function onCron(name: string, opts: { mode?: "interval" | "cron"; intervalSec?: number; cron?: string; concurrencyMode?: "queue" | "parallel" | "skip"; maxConcurrency?: number }, handler: (ev: any) => void): void;
    export function onTrigger(typeId: string, name: string, opts: JSON, handler: (ev: any) => void): void;
  }
}
"#,
    );

    // Emit external plugin modules dynamically from live catalog
    let mut by_plugin: BTreeMap<String, Vec<(&str, &serde_json::Map<String, Value>)>> = BTreeMap::new();
    if let Some(reg) = catalog.get("registry").or_else(|| catalog.get("nodes")).and_then(Value::as_object) {
        for (id, entry) in reg {
            let Some(obj) = entry.as_object() else { continue };
            let src = obj.get("pluginSource").and_then(Value::as_str).unwrap_or("builtin");
            if src == "builtin" {
                continue;
            }
            let pid = obj
                .get("pluginId")
                .and_then(Value::as_str)
                .unwrap_or("external")
                .to_string();
            by_plugin.entry(pid).or_default().push((id.as_str(), obj));
        }
    }

    for (pid, nodes) in by_plugin {
        out.push_str(&format!("\ndeclare module \"bp/plugins/{}\" {{\n", pid));
        for (type_id, obj) in nodes {
            let method = type_id
                .split('.')
                .next_back()
                .map(safe_ts_ident)
                .unwrap_or_else(|| safe_ts_ident(type_id));
            let label = obj.get("label").and_then(Value::as_str).unwrap_or(type_id);
            let tier = obj
                .get("audit")
                .and_then(|v| v.get("tier"))
                .and_then(Value::as_str)
                .unwrap_or("side-effect");
            let mut in_fields = Vec::new();
            if let Some(ins) = obj.get("inputs").and_then(Value::as_array) {
                for p in ins {
                    let id = p.get("id").and_then(Value::as_str).unwrap_or("");
                    let ty = p.get("type").and_then(Value::as_str).unwrap_or("Any");
                    if id.is_empty() || ty == "Exec" {
                        continue;
                    }
                    in_fields.push(format!("{}?: {}", safe_ts_ident(id), wire_to_ts(ty)));
                }
            }
            let mut out_fields = Vec::new();
            if let Some(outs) = obj.get("outputs").and_then(Value::as_array) {
                for p in outs {
                    let id = p.get("id").and_then(Value::as_str).unwrap_or("");
                    let ty = p.get("type").and_then(Value::as_str).unwrap_or("Any");
                    if id.is_empty() || ty == "Exec" {
                        continue;
                    }
                    out_fields.push(format!("{}: {}", safe_ts_ident(id), wire_to_ts(ty)));
                }
            }
            out.push_str(&format!(
                "  /** {} ({} · {}) */\n  export function {}(name: string, opts?: {{ {} }}): {{ {} }};\n",
                label,
                type_id,
                tier,
                method,
                in_fields.join("; "),
                out_fields.join("; ")
            ));
        }
        out.push_str("}\n");
    }

    out
}
