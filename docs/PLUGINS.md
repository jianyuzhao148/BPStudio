# BP Studio 扩展插件规范与生态治理

BP Studio 采用**「纯 Rust 核心与通用标准库集中维护，垂直行业扩展语言无关、去中心化独立维护」**的生态边界。

## 一、核心边界与贡献准则

- **主仓库只维护**：
  - 纯 Rust 核心执行引擎、图编译器、静态诊断、`.bp.js` 脚本编解码与 61 个通用标准库（`crates/bp-core/`）
  - 零 Node 依赖纯 Rust CLI（`crates/bp-cli/`，产出 `bp` 二进制）
  - 纯 Rust Tauri v2 桌面宿主与通用画布/白盒审阅层（`src-tauri/`、`tauri/`、`renderer/`）
  - 多语言插件参考 SDK（`crates/bp-core/plugin-sdk/`）
- **主仓库不合并垂直行业节点**（例如建筑 BIM/CAD、量化金融、医疗影像、特定行业 ERP、ComfyUI、Spine 等）。
- **核心维护者只负责契约与安全校验，不审核第三方行业业务逻辑正确性**。垂直行业扩展应由领域作者在独立仓库维护，不限编程语言（Python、Rust、Go、Node.js、C# 等），通过 `bp verify-plugin` 实机握手校验即可接入。

## 二、行业扩展三层推荐路径

在决定编写外部节点插件前，推荐按成本与风险由低到高选择：

| 层级 | 方式 | 适用场景 | 维护成本与安全性 |
|---|---|---|---|
| **L1** | **子蓝图 / 模板包 + Skills** | 用内置通用节点（Excel、HTTP、文件、AI Agent）编排行业流程 | 零代码、桌面/CLI 全端通用、无外部代码风险 |
| **L2** | **MCP Server / CLI / HTTP 桥接** | 已有 Python/C#/Revit/Rhino/Blender/ERP 工具链，需要接入蓝图 | 无需维护插件，直接复用内置 `ai.agent`（MCP）或 `system.exec` / `net.http` |
| **L3** | **多语言独立外部节点插件** | 需要自定义引脚类型（如 `arch.RoomSpec`）、专用校验、自定义触发器或沙箱可视化预览 | 独立仓库维护、任意语言实现、经 `bp verify-plugin` 校验 |

## 三、外部插件目录结构与 `manifest.json` v2 规范

外部插件放在独立的插件目录下（桌面端默认扫描应用数据目录下的 `plugins/`，也支持通过环境变量 `BP_STUDIO_PLUGIN_DIRS` 或 CLI 参数 `--plugin-dir` 指定）。

```text
my-plugin/
├── manifest.json
└── plugin.py          # 或 index.cjs / 编译后的原生二进制
```

`manifest.json` 示例（支持任意语言）：

```json
{
  "manifestVersion": 2,
  "id": "arch-area-sample",
  "name": "建筑空间算量示例",
  "version": "1.0.0",
  "description": "演示如何在独立仓库中开发建筑行业自定义类型、节点与沙箱平面图预览。",
  "author": "Community Author",
  "license": "MIT",
  "entry": "index.cjs",
  "namespace": "arch",
  "sdkVersion": "^0.2.0",
  "engines": {
    "bpStudio": "^0.1.0"
  },
  "targets": ["desktop", "cli"],
  "permissions": ["ui"],
  "repository": "https://github.com/example/bp-plugin-arch-area-sample"
}
```

如果插件使用 Python、Go、Rust 等语言，可通过 `command` + `args` 或直接将 `entry` 指向 `.py` / 可执行二进制：

```json
{
  "manifestVersion": 2,
  "id": "py-cad-helper",
  "name": "Python CAD 助手",
  "version": "1.0.0",
  "entry": "plugin.py",
  "protocol": "stdio-jsonrpc",
  "namespace": "cad",
  "sdkVersion": "^0.2.0",
  "targets": ["desktop", "cli"],
  "permissions": ["fs"]
}
```

### 字段约束

- `id`：必填，小写字母开头，仅含 `a-z`、`0-9`、`-`、`.`。
- `version`：必填，合法的 SemVer 版本号（如 `1.0.0`）。
- `entry` / `command`：必填至少一项；相对路径严格限制在插件目录以内，禁止路径穿越。
- `namespace`：必填（或默认取 `id`）。**外部插件的所有节点与自定义类型 ID 必须以 `<namespace>.` 开头**，严禁占用核心保留命名空间（`flow`、`trigger`、`data`、`file`、`excel`、`xml`、`text`、`json`、`debug`、`net`、`system`、`code`、`ai`、`subgraph`）。
- `sdkVersion` / `engines.bpStudio`：SemVer 兼容范围，不兼容时宿主拒绝加载。
- `targets`：声明支持的运行端（`desktop`、`cli`）。
- `permissions`：显式声明所需宿主能力，允许值：`fs`、`network`、`exec`、`ai`、`ui`。**宿主在运行时按 `manifest.permissions` 强拦截所有 `host.*` 回调请求，未声明即拒绝**。
- `repository`：推荐填写公开仓库 URL；其他用户未安装扩展打开蓝图时，编辑器会自动展示此来源信息。

## 四、双向 `stdio JSON-RPC 2.0` 协议与多语言 SDK

BP Studio 核心（`crates/bp-core/src/ext_plugin.rs`）通过 **双向 NDJSON JSON-RPC 2.0（`stdin`/`stdout`）** 与独立子进程中的外部插件通信，**核心本身零 Node.js 运行时依赖**：

- **任意语言原生接入**：只需读写 `stdin`/`stdout` 每行一条 JSON-RPC 2.0 帧即可（协议完整规范见 [crates/bp-core/plugin-sdk/README.md](../crates/bp-core/plugin-sdk/README.md)）。
- **Python 参考 SDK**：零第三方依赖的 [crates/bp-core/plugin-sdk/python/bp_plugin_sdk.py](../crates/bp-core/plugin-sdk/python/bp_plugin_sdk.py) 提供 `serve_plugin(...)`、`pin`、`field`、`action`、二进制 `{ "__bpBytes": "<base64>" }` 自动编解码、线程安全 `ctx.services.*` 宿主回调与自定义触发器上下文。
- **经典 `.cjs` 兼容适配器**：遇到导出 `(sdk) => sdk.definePlugin(...)` 的 `.cjs` 插件时，`bp-core` 会按需解包内嵌的插件侧 Node 适配器（`crates/bp-core/plugin-sdk/node/`）在子进程中桥接至同一双向 JSON-RPC 协议，现有 `.cjs` 插件无需改动即可原生运行。

### 双向 RPC 能力矩阵

1. **宿主 → 插件请求**：
   - `plugin.manifest`：握手声明 `nodes`、`types`、`settings`、`probes`、`triggers`、`group`
   - `plugin.execute`：执行节点，接收 `execId`、`nodeId`、`typeId`、`config`、`inputs`、`pluginConfig`、`permissions`、`workspace`、`trigger`，返回 `{ outputs, next?, preview? }`
   - `plugin.inspect`：动态检视节点配置（如解析 ComfyUI/Spine 资源并生成自定义引脚与只读子图）
   - `plugin.probe`：连通性测试（设置面板「测试连接」）
   - `plugin.matchFile`：文件拖入画布时的 JSON 内容匹配与节点创建/更新
   - `plugin.triggerStart` / 通知 `plugin.triggerStop`：自定义后台触发器生命周期
   - 通知 `plugin.cancel` / 请求 `plugin.shutdown`：取消执行与优雅退出
2. **插件 → 宿主通知**：
   - `log`、`step`（`running`/`detail`/`completed`）、`trace`
   - `trigger.fire`、`trigger.status`、`trigger.log`
3. **插件 → 宿主受控回调（严格受 `manifest.permissions` 与工作区边界拦截）**：
   - `fs`：`host.readText`、`host.readBinary`、`host.writeText`、`host.writeBinary`、`host.listDir`、`host.saveArtifact`
   - `exec`：`host.exec`
   - `network`：`host.http`
   - `ui`：`host.renderModel3dFrames`（桌面端 WebGL 离屏序列帧渲染桥）

### 声明式扩展能力

外部插件可通过 `plugin.manifest`（或各语言 SDK 的 `definePlugin`）统一声明：

1. **`settings`（声明式配置与加密密钥）**：标记 `secret: true` 的字段在本地经 AES-256-GCM（`BPTA1`）加密持久化，运行时仅将**当前插件自身**解密后的配置注入 `pluginConfig`，严禁跨插件读取凭据。
2. **`probes`（连通性探测）**：自动在桌面端「扩展插件」面板生成测试按钮，经独立子进程执行。
3. **`triggers`（自定义后台触发器）**：配合 `entry: true, trigger: { kind: "<kind>" }` 的入口节点与 `plugin.triggerStart`，无需修改 `bp-core::trigger_watch` 即可在桌面端与 `bp watch` 中接入 Telegram、Webhook、消息队列等自定义触发器并享受 4 种并发策略（`queue` / `parallel` / `keyed` / `skip`）。
4. **`audit`（Audit-First 物理风险分级）**：支持 `audit: { tier: "side-effect" | "cost" | "gate" | "pure", label, inlineable?, byConfig? }`，未声明时宿主按 `permissions` 自动兜底分级。
5. **`script`（原生 `.bp.js` 脚本契约）**：支持声明 `script: { alias, aliases?, defaultOutput?, paramAliases? }`，注册后 `bp catalog` 与 `.bp.js` 编解码器自动识别（例如 `bp.comfy`、`bp.onTelegramMessage`、`bp.export3dToSpine`）。
6. **`types`（自定义引脚与变量类型）**：声明的 `<namespace>.<Type>` 类型自动注册到图编译器与目录，支持数组变体 `<namespace>.<Type>[]`。
7. **`fileImport`（拖放文件导入与 `matchJson`）**：支持按扩展名或动态 `matchJson` 自动匹配拖入蓝图的文件。

参考范例见 [fixtures/plugins/arch-area-sample/](../fixtures/plugins/arch-area-sample/) 以及 [examples/plugins/](../examples/plugins/)（ComfyUI、Spine、3D 模型与动作、Blender 布料模拟、Telegram Bot）。

## 五、通用沙箱预览协议（不修改 `renderer/`）

插件禁止修改主渲染层源码。需要自定义展示时，可使用声明式预览协议：

1. **静态/配置预览**（节点 `preview` 字段）：`sandbox-html`、`kv`、`table`、`model-3d`。
2. **运行时产物预览**（节点返回 `{ outputs, preview }`）：
   - `sandbox-html`：在 `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` 中完全隔离渲染（无 `allow-same-origin`、无网络、无法访问 `window.blueprint`）。
   - `kv` / `table`：结构化键值与表格卡片。
   - `model-3d`：经受控二进制预览通道离线加载 `.glb`/`.gltf`/`.fbx`/`.obj`/`.bvh` 并在 WebGL 视口交互预览。

## 六、蓝图依赖与缺失扩展降级

- 保存包含外部插件节点的蓝图时，系统自动将依赖元信息写入 `.bp.js` 末尾 `// @bp-meta` 的 `plugins` 数组。
- 未安装对应扩展打开蓝图时，编辑器以虚线告警占位卡无损渲染节点并展示扩展来源，允许继续查看、移动与保存；运行前严格校验并阻止执行，直到安装并信任所需扩展。

## 七、安全策略与自动化校验（CI）

- **默认受限模式与子进程隔离**：桌面版默认 `plugins.allowExternal = false`，扫描发现插件后仅读取 `manifest.json` 展示权限与来源，不启动插件子进程；经用户显式信任后由 `bp-core::ext_plugin` 在独立子进程中运行，并按白名单剥离敏感环境变量。
- **运行时能力强拦截（Deny-by-default）**：未声明对应 `permissions`（`fs`/`network`/`exec`/`ai`/`ui`）的 `host.*` 回调请求一律在 Rust 宿主层直接拒绝；所有 `fs` 读写严格校验工作区边界防止路径穿越。
- **自动化实机握手校验器**：

```bash
# 默认执行 manifest.json 静态校验 + 启动子进程完成 plugin.manifest 实机握手
bp verify-plugin fixtures/plugins/arch-area-sample examples/plugins/comfy-workflow examples/plugins/spine-viewer

# 仅执行静态 manifest 校验（不启动子进程）
bp verify-plugin ./my-plugin --static

# 输出机器可读 JSON（用于 CI 自动审核）
bp verify-plugin fixtures/plugins/arch-area-sample --json
```

也可通过 `npm run plugin:verify -- <plugin-dir>` 调用同一 Rust CLI 校验器。
