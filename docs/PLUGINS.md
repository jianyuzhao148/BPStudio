# BP Studio 扩展插件规范与生态治理

BP Studio 采用**「纯 Rust 核心与通用标准库集中维护，垂直行业扩展语言无关、去中心化独立维护」**的生态边界。

## 一、核心边界与贡献准则

- **平台维护范围**：
  - 纯 Rust 核心执行引擎、图编译器、静态诊断、`.bp` 脚本编解码与 62 个内置标准库节点（含 `flow.call-blueprint`）。当前清单可用 `bp catalog --no-default-plugins --json` 查询，定义位于 [内置 Catalog](../crates/bp-core/data/builtin-catalog.json)
  - 纯 Rust CLI、stdio MCP 和本地浏览器调试桥（`crates/bp-cli/`，产出 `bp` 二进制）
  - 纯 Rust Tauri v2 桌面宿主与通用画布/白盒审阅层（`src-tauri/`、`tauri/`、`renderer/`）
  - [多语言插件参考 SDK](../crates/bp-core/plugin-sdk/README.md)
- **行业节点独立交付**。[BPStudio-RES](https://github.com/jianyuzhao148/BPStudio-RES) 在 `plugins/` 提供可单独安装的插件。插件侧共享源码位于该仓库的 `plugin-web/`，宿主构建不包含行业模块。
- **核心维护者只负责契约与安全校验，不审核第三方行业业务逻辑正确性**。垂直行业扩展应由领域作者在独立仓库维护，不限编程语言（Python、Rust、Go、Node.js、C# 等），通过 `bp verify-plugin` 实机握手校验即可接入。

## 二、行业扩展三层推荐路径

在决定编写外部节点插件前，推荐按成本与风险由低到高选择：

| 层级 | 方式 | 适用场景 | 维护成本与安全性 |
|---|---|---|---|
| **L1** | **子蓝图 / 模板包 + Skills** | 用内置通用节点（Excel、HTTP、文件、AI Agent）编排行业流程 | 复用内置节点，按蓝图声明审查副作用 |
| **L2** | **MCP Server / CLI / HTTP 桥接** | 已有 Python/C#/Revit/Rhino/Blender/ERP 工具链，需要接入蓝图 | 无需维护插件，直接复用内置 `ai.agent`（MCP）或 `system.exec` / `net.http` |
| **L3** | **多语言独立外部节点插件** | 需要自定义引脚类型（如 `arch.RoomSpec`）、专用校验、自定义触发器或沙箱可视化预览 | 独立仓库维护、任意语言实现、经 `bp verify-plugin` 校验 |

## 三、外部插件目录结构与 `manifest.json` v2 规范

在桌面端打开「工具 → 扩展插件」，手动输入已有文件夹的绝对路径，或点击「浏览…」选择文件夹。可直接选择资源仓库的 `plugins/`，也可以选择单个含 `manifest.json` 的插件目录。扫描只检查所选目录或其直接子目录。

点击「保存并扫描」会立即重载插件并刷新节点库。首次使用时，请核对插件来源和权限，逐个点击「信任并启用」。切换目录保留原有的按 ID 信任、禁用和允许全部加载设置。更新插件后点击「重新扫描」。

主目录保存在本机 `service-settings.json` 的 `plugins.directory`。点击「打开当前目录」可定位已保存的文件夹。清空路径后保存或点击「恢复默认」会切回应用数据目录下的 `plugins/`，原文件保留在各自的位置。桌面端仍会追加扫描 `BP_STUDIO_PLUGIN_DIRS` 中的目录，同 ID 只取先发现的有效插件。

CLI 和 MCP 默认按桌面信任策略加载主目录中适用 `cli` 的插件。用 `--no-default-plugins` 关闭这项扫描。CLI 的 `--plugin-dir <目录>` 和 `BP_STUDIO_PLUGIN_DIRS` 属于显式指定的目录，优先加载，请只指定可信来源。浏览器调试桥使用 CLI 的插件加载规则。Web 页只显示扫描路径，修改目录或信任策略后可点击「重新扫描」同步。

```text
my-plugin/
├── manifest.json
├── plugin.py          # 或 index.cjs / 编译后的原生二进制
└── web-dist/          # 按需提供，随插件分发
    ├── preview.js     # 专用预览
    └── worker.js      # 离屏计算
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

- **版本标记**使用 `"manifestVersion": 2`。当前宿主校验清单字段、入口、命名空间及兼容范围，`manifestVersion` 数值本身尚未用于拒载。
- **标识**包括 `id`、`name` 和 SemVer `version`。`id` 以小写字母开头，可使用小写字母、数字、连字符和点分段。
- **启动方式**为 `entry`，或优先使用 `command` 与 `args`。插件目录中的入口或带路径的命令须通过目录边界校验。可执行文件名称也可由系统查找；对应平台需具备该运行时。直接实现 JSON-RPC 的 JavaScript 入口请设置 `"protocol": "stdio-jsonrpc"`。
- **命名空间**由 `namespace` 指定，省略时取 `id`。运行时声明的节点和自定义类型 ID 以 `<namespace>.` 开头。核心保留前缀包括 `flow`、`trigger`、`data`、`file`、`excel`、`xml`、`text`、`json`、`debug`、`net`、`system`、`code`、`ai` 和 `subgraph`。
- **兼容范围**可填写 `sdkVersion` 与 `engines.bpStudio`。已声明但不兼容的范围会被拒绝。
- **运行端**由 `targets` 声明，允许值为 `desktop`、`cli`、`web`（当前宿主按 `desktop` 与 `cli` 过滤）。需要在本地浏览器调试桥发现的插件应包含 `cli`。
- **宿主权限**由 `permissions` 声明。可用的标记为 `fs`、`network`、`exec`、`ai`、`ui`、`review`。其中 `ai` 参与默认风险分级，当前没有对应的宿主 AI 回调。
- **来源地址**可填入 `repository`。缺失扩展的蓝图可据此提示来源。


## 四、双向 `stdio JSON-RPC 2.0` 协议与多语言 SDK

BP Studio 核心（`crates/bp-core/src/ext_plugin.rs`）通过 **双向 NDJSON JSON-RPC 2.0（`stdin`/`stdout`）** 与独立子进程中的外部插件通信，**核心本身零 Node.js 运行时依赖**：

- **任意语言原生接入**：只需读写 `stdin`/`stdout` 每行一条 JSON-RPC 2.0 帧即可（协议完整规范见 [crates/bp-core/plugin-sdk/README.md](../crates/bp-core/plugin-sdk/README.md)）。
- **Python 参考 SDK**：零第三方依赖的 [crates/bp-core/plugin-sdk/python/bp_plugin_sdk.py](../crates/bp-core/plugin-sdk/python/bp_plugin_sdk.py) 提供 `serve_plugin(...)`、`pin`、`field`、`action`、二进制 `{ "__bpBytes": "<base64>" }` 自动编解码、线程安全 `ctx.services.*` 宿主回调与自定义触发器上下文。
- **经典 `.cjs` 兼容适配器**：遇到导出 `(sdk) => sdk.definePlugin(...)` 的 `.cjs` 插件时，`bp-core` 会按需解包内嵌的插件侧 Node 适配器（`crates/bp-core/plugin-sdk/node/`）在子进程中桥接至同一双向 JSON-RPC 协议。运行这类示例需确保宿主能找到 Node.js。

### 双向 RPC 能力矩阵

1. **宿主 → 插件请求**：
   - `plugin.manifest`：握手声明 `id`、`name`、`version`、`description`、`namespace`、`permissions`、`group`、`nodes`、`types`、`settings`、`probes`、`triggers`
   - `plugin.triggerReview`：在原监听上携带 `watchId`、原始 `payload` 和暂停 `request`。声明 `review` 且入口配置 `triggerReview: true` 才可用。Node 触发器用 `onReview(async (payload, request, signal) => ...)`、Python 参考 SDK 用 `tctx.on_review(lambda payload, request, cancel_event: ...)` 注册，核实原发起人后返回 `{action:"resume", overrideValue}`、问题答复或 `{action:"reject"}`。SDK 回填 `pauseId`。收到 `plugin.reviewClose` 或停止监听时应响应 `signal` / `cancel_event`，撤销未完成的核查。此权限可以批准执行，只授予可信插件。
   - `plugin.execute`：执行节点，接收 `execId`、`nodeId`、`typeId`、`config`、`inputs`、`pluginConfig`、`permissions`、`workspace`（蓝图所在目录，未声明 `fs`/`exec` 时为 `null`）、`trigger`，返回 `{ outputs, next?, preview? }`
   - `plugin.inspect`：动态检视节点配置（如解析 ComfyUI/Spine 资源并生成自定义引脚与只读子图）
   - `plugin.probe`：连通性测试（设置面板「测试连接」）
   - `plugin.matchFile`：文件拖入画布时的 JSON 内容匹配与节点创建/更新
   - `plugin.triggerStart`：启动自定义后台触发器监听
   - `plugin.shutdown`：优雅退出
2. **宿主 → 插件通知（无 `id`）**：
   - `plugin.cancel`（`{ execId }`）、`plugin.triggerStop`（`{ watchId }`）、`plugin.reviewClose`（`{ pauseId }`）
3. **插件 → 宿主通知（无 `id`）**：
   - `log`、`step`（`running`/`detail`/`completed`）、`trace`
   - `trigger.fire`、`trigger.status`、`trigger.log`
4. **插件 → 宿主受控回调（严格受 `manifest.permissions` 约束）**：
   - `fs`：`host.readText`、`host.readBinary`、`host.writeText`、`host.writeBinary`、`host.listDir`、`host.saveArtifact`
   - `exec`：`host.exec`
   - `network`：`host.http`
   - `ui` 允许加载插件预览和调用 `host.runWorker`，读取文件另需 `fs`。

### 声明式扩展能力

外部插件可通过 `plugin.manifest`（或各语言 SDK 的 `definePlugin`）统一声明：

1. **`settings`（声明式配置与加密密钥）**：标记 `secret: true` 的字段在本地经 AES-256-GCM（`BPTA1`）加密持久化，运行时仅将**当前插件自身**解密后的配置注入 `pluginConfig`，严禁跨插件读取凭据。
   - 桌面端可用 `{ id: "accounts", editor: "profiles", label: "账号", default: [], fields: [{ id: "region", label: "地区" }] }` 声明多账号。账号公开字段是 `pluginConfig.accounts` 中的 `{ id, name, region }`，额外字段仅用于非敏感文本。每项的一份密钥单独存于顶层 `pluginConfig["accountsSecret_" + id]`，按现有密钥规则加密和隐藏。账号标识由桌面端生成，改名时保持不变。节点的 select 字段可添加 `pluginProfiles: "accounts"`，自动在静态 options 后追加本插件的账号选项。删除后需由插件拒绝失效 ID。
2. **`probes`（连通性探测）**：自动在桌面端「扩展插件」面板生成测试按钮，经独立子进程执行。
3. **`triggers`（自定义后台触发器）**：配合 `entry: true, trigger: { kind: "<kind>" }` 的入口节点与 `plugin.triggerStart`，无需修改 `bp-core::trigger_watch` 即可在桌面端与 `bp watch` 中接入 Telegram、Webhook、消息队列等自定义触发器并享受 4 种并发策略（`queue` / `parallel` / `keyed` / `skip`）。
4. **`audit`（Audit-First 物理风险分级）**：支持 `audit: { tier: "side-effect" | "cost" | "gate" | "pure", label, inlineable?, byConfig? }`，未声明时宿主按 `permissions` 推断副作用或 AI 成本，无法推断时标记为 `unknown`。纯计算插件应显式声明 `pure`。
5. **`script`（原生 `.bp` 脚本契约）**：支持声明 `script: { alias, aliases?, defaultOutput?, paramAliases? }`，注册后 `bp catalog` 与 `.bp` 编解码器自动识别（例如 `bp.comfy`、`bp.onTelegramMessage`、`bp.export3dToSpine`）。
6. **`types`（自定义引脚与变量类型）**：声明的 `<namespace>.<Type>` 类型自动注册到图编译器与目录，支持数组变体 `<namespace>.<Type>[]`。
7. **`fileImport`（拖放文件导入与 `matchJson`）**：支持按扩展名或动态 `matchJson` 自动匹配拖入蓝图的文件。

本地示例见 [建筑算量测试插件](../fixtures/plugins/arch-area-sample/) 和 [协议测试插件](../fixtures/plugins/protocol-probe/)。实际业务插件见 [BPStudio-RES 的插件目录](https://github.com/jianyuzhao148/BPStudio-RES/tree/main/plugins)。

### 节点执行能力

在插件握手返回的节点定义上声明必需服务，例如下面的 JSON 字段。

```json
{
  "executionRequirements": [
    { "capability": "web:spine-viewer" }
  ]
}
```

仅当演示模式有独立实现时才设置 `skipInDemo`，默认值为 `false`。只返回可选预览的节点省略此字段。

计算模块在 `web-dist/worker.js` 中定义 `window.pluginModule = async ({ request, files }) => result`。插件节点声明自身的 `web:<插件 ID>` 能力，使用 `ctx.services.runWorker(request, paths, ctx.signal)` 或 Python 的 `ctx.services.run_worker(request, files=None)`。宿主按顺序读取授权文件，计算模块收到对应的 Uint8Array 数组。旧版专用渲染回调已移除，依赖它的插件需同时迁移计算实现和调用端。桌面加载模块后才注册服务，默认 CLI 和浏览器调试桥执行这类节点会在预检时报告缺失能力。

宿主可通过 `CoreRegistry.services` 注入同名异步处理器。服务名区分大小写。内置桌面实现由独立离屏 WebView 提供。默认 CLI、MCP 和浏览器调试宿主没有该服务。缺失的必需服务会阻止当前蓝图启动，错误包含图、节点 ID、类型和能力名。

## 五、通用沙箱预览协议（不修改 `renderer/`）

插件禁止修改主渲染层源码。需要自定义展示时，可使用声明式预览协议：

1. **静态/配置预览**可在节点的 `preview` 中声明通用类型或插件自定义类型。
2. **运行时产物预览**（节点返回 `{ outputs, preview }`）：
   - `sandbox-html`：在 `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` 中完全隔离渲染（无 `allow-same-origin`、无网络、无法访问 `window.blueprint`）。
   - `kv` / `table`：结构化键值与表格卡片。
   - 自定义类型使用稳定 ID。宿主按节点所属插件加载 `web-dist/preview.js`，在独立的沙箱 iframe 内调用 `window.pluginModule({ preview, config }, context)`。返回值包含 DOM 元素 `root` 和可选的 `dispose()`。模块需自行打包依赖，无法直接访问宿主桥或网络。

自定义预览由节点所属插件提供。仅返回其他插件的预览类型不会加载对方的代码。读取预览文件需要清单同时声明 `ui` 和 `fs`，并在节点声明中提供 `webPreview`。例如：

```json
{
  "webPreview": {
    "extensions": ["json", "skel", "atlas", "txt", "png", "jpg", "jpeg", "webp"],
    "companionSources": ["json", "skel"],
    "companionSuffixes": ["atlas", "atlas.txt"]
  }
}
```

`context.bridge.readBinaryPreview(null, path)` 只能请求预览或配置中列出的路径。宿主按已加载插件汇总允许的扩展名，并检查文件授权与大小。桌面导入源文件时按后缀顺序查找同名配套文件，也支持直接选择配套文件。最多解析 4 MiB 的文本，逐行识别同目录图片文件名，跳过符号链接。

从 BPStudio-RES 仓库根目录运行 `npm ci` 和 `npm run plugins:build`。生成目录 `web-dist/` 由 Git 忽略，分发时须包含在对应插件目录中。共享源码 `plugin-web/` 只在构建时使用。

## 六、蓝图依赖与缺失扩展降级

- 保存包含外部插件节点的蓝图时，系统自动将依赖元信息写入 `.bp` 末尾 `// @bp-meta` 的 `plugins` 数组，并将用到的插件脚本别名写入 `pluginAliases` 映射。
- 未安装对应扩展打开蓝图时（无论节点以 `bp.node`/`bp.pure`/`bp.onTrigger` 还是以已记录在 `pluginAliases` 中的 `bp.<alias>` 编写），编辑器均以虚线告警占位卡无损渲染节点并展示扩展来源，允许继续查看、移动与保存；运行前严格校验并阻止执行，直到安装并信任所需扩展。

## 七、安全策略与自动化校验（CI）

- **桌面信任策略**默认采用受限模式（`plugins.allowExternal = false`）。扫描只发现插件，获准加载的插件才会启动。启动时宿主过滤子进程环境变量。
- **宿主回调**需要清单声明相应权限。宿主提供的文件接口接受绝对路径，相对路径基于蓝图文件所在目录。独立进程有本机程序的权限，所以只加载信任的插件。
- **验证命令**默认启动插件并握手，使用 `--static` 只校验清单。握手成功不代表预览或计算模块已安装。在 BPStudio-RES 中运行 `npm run check` 检查 Web 构建产物与独立加载，实际交互和离屏计算还需桌面验证。

```bash
# 默认执行 manifest.json 静态校验 + 启动子进程完成 plugin.manifest 实机握手
bp verify-plugin fixtures/plugins/arch-area-sample fixtures/plugins/protocol-probe

# 仅执行静态 manifest 校验（不启动子进程）
bp verify-plugin ./my-plugin --static

# 输出机器可读 JSON（用于 CI 自动审核）
bp verify-plugin fixtures/plugins/arch-area-sample --json
```

也可通过 `npm run plugin:verify -- <plugin-dir>` 调用同一 Rust CLI 校验器。
