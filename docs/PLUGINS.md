# BP Studio 扩展插件规范与生态治理

BP Studio 采用**「核心引擎与通用标准库集中维护，垂直行业扩展去中心化独立维护」**的生态边界。

## 一、核心边界与贡献准则

- **主仓库只维护**：
  - 执行引擎与编译诊断（`core/`）
  - 版本化插件协议（`sdk/`）
  - 通用画布、受控预览宿主与宿主桥（`renderer/`、`host/`、`desktop/`、`web/`、`cli.cjs`）
  - 跨行业通用标准库节点（流程控制、循环、变量、文本/JSON/Excel/XML、HTTP/目录/命令、AI Agent/Skills/MCP）
- **主仓库不合并垂直行业节点**（例如建筑 BIM/CAD、量化金融、医疗影像、特定行业 ERP 等）。
- **核心维护者只负责契约与安全校验，不审核第三方行业业务逻辑正确性**。垂直行业扩展应由领域作者在独立仓库维护，通过自动化校验器（`npm run plugin:verify`）验证协议合规后即可在社区索引登记。

## 二、行业扩展三层推荐路径

在决定编写原生 JS 节点插件前，推荐按成本与风险由低到高选择：

| 层级 | 方式 | 适用场景 | 跨端与安全性 |
|---|---|---|---|
| **L1** | **子蓝图 / 模板包 + Skills** | 用内置通用节点（Excel、HTTP、文件、AI Agent）编排行业流程 | 零代码、Web/桌面/CLI 全端通用、无本机代码执行风险 |
| **L2** | **MCP Server / CLI / HTTP 桥接** | 已有 Python/C#/Revit/Rhino/Blender/ERP 工具链，需要接入蓝图 | 无需维护 JS 插件，直接复用现有 `ai.agent`（MCP）或 `system.exec` / `net.http` |
| **L3** | **独立 SDK 原生节点插件** | 需要自定义引脚类型（如 `arch.RoomSpec`）、专用校验或沙箱可视化预览 | 独立仓库维护，遵循本规范并通过 `npm run plugin:verify` |

## 三、外部插件目录结构与 `manifest.json` 规范

外部插件放在独立的插件目录下（桌面端默认扫描 `userData/plugins/`，也支持通过环境变量 `BP_STUDIO_PLUGIN_DIRS` 或 CLI 参数 `--plugin-dir` 指定）。

```text
arch-area-sample/
├── manifest.json
└── index.cjs
```

`manifest.json` 示例：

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

### 字段约束

- `id`：必填，小写字母开头，仅含 `a-z`、`0-9`、`-`、`.`。
- `version`：必填，合法的 SemVer 版本号（如 `1.0.0`）。
- `entry`：必填，相对于插件目录的入口文件路径，禁止跳出插件目录。
- `namespace`：必填（或默认取 `id`）。**外部插件的所有节点 ID 必须以 `<namespace>.` 开头**，且严禁占用核心保留命名空间（`flow`、`trigger`、`data`、`file`、`excel`、`xml`、`text`、`json`、`debug`、`net`、`system`、`code`、`ai`、`subgraph`）。
- `sdkVersion` / `engines.bpStudio`：SemVer 兼容范围，不兼容时宿主会拒绝加载并给出清晰提示。
- `targets`：声明支持的运行端，允许值：`desktop`、`web`、`cli`。若声明包含 `"web"`，静态安全审计会强制禁止导入 `node:*` 内置模块。
- `permissions`：显式声明所需宿主能力，允许值：`fs`、`network`、`exec`、`ai`、`ui`。**不仅是静态文档，引擎运行时会按 `manifest.permissions` 通过代理强制拦截未声明的 `ctx.services` 调用**。
- `repository`：推荐填写公开仓库 URL；当其他用户打开包含该插件节点的蓝图但未安装时，编辑器会自动展示此来源信息。

## 四、使用注入式 SDK 编写插件入口

外部插件独立于 BP Studio 主仓库存放，**推荐导出接收 `sdk` 的工厂函数**，无需关心宿主相对路径：

```js
"use strict"

module.exports = (sdk) => sdk.definePlugin({
  group: "建筑示例",
  types: [
    {
      id: "arch.RoomSpec",
      slug: "arch-room",
      label: "房间参数",
      color: "#57c5b6",
      accepts: (v) => sdk.asRecord(v) && typeof v.area === "number",
    },
  ],
  nodes: [
    {
      id: "arch.room-area",
      label: "房间面积估算",
      mode: "pure",
      inputs: [sdk.pin("width", "面宽 (m)", "Number"), sdk.pin("depth", "进深 (m)", "Number")],
      outputs: [sdk.pin("spec", "房间参数", "arch.RoomSpec"), sdk.pin("area", "面积 (㎡)", "Number")],
      defaults: { width: 4.2, depth: 3.6 },
      async run(ctx) {
        const width = Number(await ctx.input("width", ctx.node.config.width))
        const depth = Number(await ctx.input("depth", ctx.node.config.depth))
        const area = Number((width * depth).toFixed(2))
        return {
          outputs: { spec: { width, depth, area }, area },
          preview: {
            kind: "kv",
            title: "算量结果",
            items: [{ label: "净面积", value: area + " ㎡" }],
          },
        }
      },
    },
  ],
})
```

完整参考见 [test/fixtures/plugins/arch-area-sample/index.cjs](../test/fixtures/plugins/arch-area-sample/index.cjs) 以及从核心完全解耦的垂直行业范例 [examples/plugins/comfy-workflow/](../examples/plugins/comfy-workflow/) 与 [examples/plugins/spine-viewer/](../examples/plugins/spine-viewer/)。

### 声明式插件配置、连接探测、加密密钥库与自定义触发器驱动

外部插件可在 `definePlugin({ ... })` 中声明：

1. **`settings`（声明式配置与加密密钥）**：
   - 声明后自动出现在桌面/Web「扩展插件」面板中供用户填写；
   - 标记 `secret: true` 的字段在桌面端经 Electron `safeStorage` 加密持久化，永不向渲染层回传明文；
   - 运行时仅将**当前插件自身**的配置注入到 `ctx.pluginConfig`，禁止跨插件读取其他扩展密钥。
2. **`probes`（扩展服务连通性探测）**：
   - 插件可声明 `probes: [{ id: "local", label: "测试本地", run: async (config, { fetch, signal }) => ({ ok: true, message: "..." }) }]`；
   - 声明后自动在「扩展插件」面板的配置表单中渲染测试按钮，点击时经隔离插件 Worker 执行并严格按 `manifest.permissions` 校验网络权限、仅注入当前插件自身配置。
3. **`triggers`（可扩展触发器驱动）**：
   - 插件可导出 `triggers: { "<kind>": (item, { workspace, fire, updateStatus, log, onStop }) => cleanupFn }`，配合带 `entry: true, trigger: { kind: "<kind>" }` 的入口节点，无需修改 `host/trigger-runner.cjs` 即可接入 Webhook、文件监听或消息队列等自定义触发器。
4. **`audit`（Audit-First 物理风险分级声明，可选）**：
   - 节点可声明 `audit: { tier: "side-effect" | "cost" | "gate" | "pure", label: "短标签", inlineable?: boolean, byConfig?: { field, map } }`，由 `plugin:verify` 与注册表自动校验并透传给 Audit-First 白盒审阅台与 `cli catalog`，用于卡片风险徽章、顶栏筛选和纯字面量折叠；未声明时渲染层自动按 `mode` 兜底分级。
5. **`script`（原生 `.bp.js` 脚本契约声明，可选）**：
   - 外部插件节点无需修改编译器，即可通过 `bp.node("<namespace>.<id>", ...)` / `bp.pure("<namespace>.<id>", ...)` 或自定义触发器 `bp.onTrigger("<namespace>.<id>", ..., (ev) => { ... })` 调用；
   - 如需提供更友好的脚本体验，还可在节点定义中直接声明 `script: { alias?: "myNode", aliases?: [...], aliasPresets?: { "<alias>": { ...defaults } }, defaultOutput?: "result", paramAliases?: { ... } }`（禁止抢占保留脚本方法名，冲突时自动事务隔离），注册后 `cli catalog` 与 `.bp.js` 编解码器即刻生效。
6. **外观、字段编辑器与自定义类型扩展**：
   - 节点样式 `style` 内置值：`flow`、`file`、`data`、`agent`、`trigger`、`excel`、`xml`；如需自定义主题色，可直接声明 `color: "#rrggbb"`（画布卡片、图标瓦片与看板缩略图自动生效）。
   - 图标 `glyph` 可选值：`grid`、`variable`、`search`、`play`、`pause`、`step`、`stop`、`lock`、`file`、`folder`、`save`、`image`、`list`、`flow`、`loop`、`math`、`table`、`code`、`agent`、`link`、`layout`、`comment`、`shield`、`alert`、`branch`、`clock`、`radar`。
   - 字段 `editor` 支持：`text`、`textarea`、`number`、`checkbox`（或 `boolean`）、`select`、`code`、`json`、`file`、`linked`、`subgraph`；自定义类型支持声明 `editable?: boolean`（允许在 `flow.pause` 人工核查中修订）与 `preview?: (value) => string`（自定义摘要格式）。
   - 子图节点可通过 `inspect(config)` 返回 `{ title, format, bindable, readonlyHint?, nodes, edges }` 与 `fileImport.matchJson` 接入通用子图预览与参数绑定。

## 五、通用沙箱预览协议（不修改 `renderer/`）

插件禁止修改主渲染层源码。需要自定义展示时，可使用以下通用声明式预览协议：

1. **静态/配置预览**（节点定义 `preview` 字段）：
   - `{ kind: "sandbox-html", field: "html", height: 150, title: "预览" }` 或 `{ kind: "sandbox-html", template: "<svg>...</svg>", height: 150 }`
   - `{ kind: "kv", title: "配置摘要", fields: [{ id: "width", label: "面宽" }] }`
   - `{ kind: "table", title: "数据表", field: "rowsJson", columns: ["列1", "列2"] }`
   - `{ kind: "model-3d", field: "modelPath", height: 280, title: "3D 模型预览" }`
2. **运行时产物预览**（节点 `run()` 返回 `{ outputs, preview }`，同时展示在画布节点卡片与白盒透视「完整输出」标签中）：
   - `kind: "sandbox-html"`：`{ kind: "sandbox-html", title, html, height }`，在 `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">`（无 `allow-same-origin`、无网络、无法访问 `window.blueprint`）中隔离渲染。
   - `kind: "kv"`：`{ kind: "kv", title, items: [{ label, value }] }`
   - `kind: "table"`：`{ kind: "table", title, columns: [...], rows: [[...]] }`
   - `kind: "model-3d"`：`{ kind: "model-3d", title, modelPath, animations?: [{ name, path }], defaultAnimation?, showSkeleton?, height }`，经受控 `readBinaryPreview` 通道离线加载 `.glb`/`.gltf`/`.fbx`/`.obj`/`.bvh` 并在 WebGL 视口中交互预览与切换骨骼动作。

## 六、蓝图依赖与缺失扩展降级

- 保存包含外部插件节点的蓝图时，系统会自动把外部插件元信息写入 `.bp.js` 末尾 `// @bp-meta` 的 `plugins` 数组（纯内置蓝图不生成该字段）。
- 他人未安装对应扩展就打开该蓝图时：
  - **编辑器不会崩溃或丢弃节点/连线**，会以虚线告警占位卡渲染节点、在属性面板展示原始只读参数与所需扩展仓库，并在「问题诊断」中提示缺失插件；
  - 仍可正常移动、查看或保存蓝图；
  - 点击「运行」时引擎严格校验并阻止执行，直到安装并信任所需扩展。

## 七、安全策略与自动化校验（CI）

- **默认受限模式与进程/线程隔离**：桌面版默认 `plugins.allowExternal = false`，扫描发现插件后仅读取 `manifest.json` 展示权限与来源，不执行插件代码；经用户显式信任后，桌面端通过 `desktop/plugin-host.cjs` + `desktop/plugin-worker.cjs` 在独立的 `worker_threads` 线程中加载、诊断、检视、探测、`matchJson` 导入与代理触发器驱动（崩溃时自动重启恢复，且剥离敏感环境变量），Electron 主进程永不直接 `require()` 第三方插件代码。
- **运行时权限强制收口**：`core/permissions.cjs` 在执行外部插件节点时基于 `manifest.permissions` 包装 `ctx.services`，未声明对应权限（如 `fs` / `network` / `exec` / `ai`）或未列在安全白名单中的宿主服务访问均默认拒绝（deny-by-default），且外部节点无法读取全局 `pluginConfigs` 或 `workerData` 中的凭据。
- **冲突隔离**：外部插件按事务装配，若与已有节点/类型/触发器冲突，仅隔离报错该插件，不影响主程序与其他插件运行。
- **自动化校验器**：

```bash
# 本地或社区索引仓库 CI 中执行
npm run plugin:verify -- test/fixtures/plugins/arch-area-sample examples/plugins/spine-viewer examples/plugins/comfy-workflow

# 输出机器可读 JSON（用于 GitHub Actions 自动审核）
npm run plugin:verify -- test/fixtures/plugins/arch-area-sample --json
```

校验器自动检查：Manifest 严格字段、SemVer 版本兼容、路径越界、核心保留命名空间保护、命名空间前缀一致性、注册表无冲突、`catalog()` 可克隆性，以及 `eval`/`new Function`/`require("electron")`/Web 目标禁用 `node:*`/未声明权限（含 `child_process` 缺 `exec`、未声明的 `ctx.services.*` 调用）等静态安全扫描。

## 八、社区索引清单格式建议（`community-plugins.json`）

后续维护独立社区索引仓库时，每条记录仅需登记元信息并由 CI 跑 `plugin:verify`：

```json
[
  {
    "id": "arch-area-sample",
    "name": "建筑空间算量示例",
    "namespace": "arch",
    "repository": "https://github.com/example/bp-plugin-arch-area-sample",
    "targets": ["desktop", "cli"],
    "permissions": ["ui"],
    "category": "建筑与工程",
    "verifiedContract": true
  }
]
```
