# BP Studio

BP Studio 是本地运行的蓝图编排和审阅工具。AI 编写 `.bp`，人类审阅风险、控制执行并局部调试。桌面端、CLI、MCP 与浏览器调试桥共用 Rust 核心。行业节点、专用预览和离屏计算按需安装。

## 设计核心与理念

1. **`.bp` 唯一原生蓝图格式（零图语法降智 + 单文件无损持久化）**
   - 直接让 AI 手写数百行分离存储 `nodes[]`/`edges[]` 的私有 JSON 会产生严重的图语法税，且对 Git Diff 与人工审阅极不友好；
   - BP Studio 以**受限声明式蓝图脚本（`*.bp`）**作为桌面端、CLI 与本地浏览器调试桥共用的原生蓝图格式：AI 用接近 JS/TS 母语的语法写清晰管线与 `bp.transform` 纯变换，加载时 100% 确定性地编译为内存执行图 IR，画布保存时通过末尾单行 `// @bp-meta {...}` 无损持久化坐标、注释框、断点、引脚别名、锁定状态、未连草稿与扩展依赖，确保**代码、画布与执行 100% 同构不撒谎**。

2. **Audit-First 白盒审阅台（10 秒扫清风险与成本）**
   - 打开已有蓝图默认进入**白盒审阅视图（含结构锁定）**（`Shift+A` 可随时解锁并切换至完整编辑视图；新建空白蓝图默认解锁编辑）：锁定画布结构防误触（仅常量参数可编辑，子图支持只读检视），默认收起左侧节点库以最大化审阅视野、自动隐藏未连接冗余引脚、将纯字面量输入节点内联折叠为消费卡片内的编辑芯片、悬停任意节点即时高亮完整上下游传递依赖链；默认完整显示全部连线，并可在「视图」菜单或画布工具栏按需开启**自动隐藏引线**（将同向 `Exec + Data` 数据线合并为可点击展开的数据胶囊并弱化非焦点数据线）；同时支持按 `Shift+C` 同屏打开非阻塞 `.bp` 源码抽屉（与画布节点双向高亮、点击代码行直接定位对应画布节点）；
   - Rust 核心分析副作用、AI/GPU 成本、人工核查或触发、纯计算和未知风险。折叠子图和静态调用的外部 `.bp` 会保留多类风险，悬停可查看来源。选中节点后，属性面板会列出文件写入、覆盖、删除和目录同步的目标，标明目录外或运行时才能确定的路径。动态调用、缺失定义或循环调用会标为风险未知。Pin 状态单独展示。
   - 严格诊断会逐层检查静态调用和 Agent 指定的蓝图清单。可达调用的文件缺失、编译失败、循环、超深和无效核查策略会在父图首个节点运行前报错。写入目标只有在未接线且省略字段时才使用默认值，传入空路径会停止写入。详见[运行前核对外部调用和文件目标](docs/AI_AUTHORING.md#运行前核对外部调用和文件目标)。

3. **确定性骨架 + 概率性器官 & 颗粒度「四边界法则」**
   - 节点按**副作用 / 成本与随机 / 人工检视 / 宏观控制**四条边界切分：纯内存数据加工统一收口进物理无 I/O 沙箱 `bp.transform`（`code.script` JS 模式），不拆成微操蜘蛛网；同时静态诊断自动告警过长或混合多项副作用的黑盒 Python 脚本；
   - 循环跨轮状态与记忆通过循环节点原生 `initialState` / `state` / `finalState` + `flow.loop-state` 在局部作用域显式传递，摆脱隐形的全局 `Get/Set` 变量传送门。

4. **站在巨人肩膀上 + 无损被动白盒（Zero-Degradation Whitebox）**
   - 桌面/CLI 下直接挂载本机成熟的编程 Agent（**Codex CLI** / **Antigravity CLI**，使用订阅额度与原生工具链），同时支持 **OpenAI / Gemini / DeepSeek / Anthropic Claude / 自定义兼容 API + 统一 Skills & MCP**。
   - **绝不为了白盒化而篡改默认提示词或拆碎 Agent 原生推理循环（零降智）**：通过被动订阅引擎与 CLI 原生事件流，实时透视输入快照、思考过程、工具调用参数与耗时、以及精确归因到节点的工作区真实文件变更 Diff。

5. **IDE 级调试体验与本地安全边界**
   - 内建**节点断点（`F9`）**、**人工核查闸门（`flow.pause`）**、**持久化运行缓存（Run Cache）**、**节点输出锁定（Pin Output）**、**从此节点向后重跑**与**批量任务「仅重跑失败项」**，重启应用后仍可直接锁定上游 AI/生图产出反复调试下游；
   - 文件和目录可通过变量传入绝对路径，相对路径以蓝图所在目录为基准，未保存时使用进程当前目录。受控子进程使用过滤后的环境变量，高风险命令和 Python 脚本可触发确认。外部插件在独立进程中运行，通过 `manifest.permissions` 申请 BP Studio 提供的宿主能力。

---

## 核心能力

- **Audit-First 蓝图审阅台、多蓝图看板与自动排版**：白盒审阅视图集成结构锁定（折叠未连引脚、纯常量内联芯片、悬停依赖聚焦、风险徽章与顶栏筛选，按 `Shift+A` 一键解锁切换完整编辑视图）、可选「自动隐藏引线」（默认关闭，开启后合并同向 `Exec+Data` 数据线）、泛型类型推导（`T` / `T[]` / `Any`）、`Ctrl+Shift+L` 自动布局（画布与 CLI 共用 Rust 算法）、内嵌可复用子蓝图（`flow.subgraph`，`Ctrl+G` 折叠）以及多蓝图实时监控看板（Dashboard）。
- **原生 `.bp` 蓝图脚本编解码器**：Rust 语法解析、静态图编译与单文件无损往返序列化（末尾 `// @bp-meta` 保留布局/断点/注释/锁定/缺失插件依赖），支持 `workflow`、`subgraph`、`bp.*` 别名与 `bp.node(...)`/`bp.pure(...)` 扩展调用、`bp.transform` 箭头函数、`bp.forEach`/`bp.forRange` 循环原生状态、`bp.parallel`、`bp.retry`、`if/else`、`try/catch`、`bp.draft`/`bp.wire` 与双入口触发器。桌面端支持打开、保存和拖拽导入，CLI 可直接校验、排版和执行脚本。
- **无损实时 AI 白盒透视、上下文防护、结构化契约与交互提问**：默认零系统提示词透传，宽屏白盒检视弹窗实时展示思考、工具调用、输入快照与工作区 Diff；API 模式内置超长工具输出头尾压缩与预算保护；`ai.agent` 支持按需启用 `json` / `json-schema` 输出契约与 Verifier 自动修复循环、通过 `context` 引脚显式流转多轮记忆，以及按需开启 `interactionMode: "ask-when-needed"`（遇疑问自动通过 `ctx.pause(reason: "question")` 暂停弹出选项/回答卡片——API 内置 `ask_user` 工具、Codex CLI 挂本地鉴权 MCP 桥、Antigravity CLI 保持双向 `stream-json` 会话，用户回复后在原上下文继续执行）。
- **双/多入口与后台触发器监听**：主蓝图可并存手动入口（`flow.start`）与自动触发器（`trigger.git`、`trigger.cron` 及插件自定义触发器驱动），支持画布一键「开启监听」与 `bp watch` 常驻运行。
- **持久化 Run Cache、Pin Output 与批量容错**：桌面端在本地保存节点产出与快照，一键锁定节点输出跳过昂贵上游重跑；`flow.parallel` 与 `flow.foreach`（1–16 有界并发 + `continueOnError` + 循环原生 `state`）支持画布一键**仅重跑失败项**。
- **受控脚本胶水、多模态与插件生态**：内置沙箱 JS 纯变换 / 受控 Python 进程（含高危确认、工作区 Diff 与黑盒粒度诊断）、Excel/XML/JSON/图片对称读写，以及支持命名空间隔离、独立子进程加载、宿主回调权限校验、声明式配置与连通性探测、声明式 `audit` 风险分级与沙箱自定义预览的外部扩展体系（详见 [docs/PLUGINS.md](docs/PLUGINS.md)）。

---

## 快速启动与打包

源码构建需要 Rust 工具链与 Node.js 22 或更新版本。桌面端和已编译的 `bp` 可独立启动，外部插件及 Python 脚本节点按需使用自己的运行时。

```sh
npm ci
npm run tauri:dev          # 构建前端并启动开发窗口
npm run tauri:build        # 构建当前平台的桌面安装包
```

单独构建 CLI 可运行 `cargo build -p bp-cli`。在没有编辑器的环境中，执行前会检查所选路径需要的服务，缺少可选预览不影响运行。

使用本机 Codex CLI 时，在「工具 → Agent / 服务 → 模型服务」选择「Codex 登录认证」，先点击「检测登录状态」。Windows 下保留命令名 `codex` 即可，BP Studio 会依次在 PATH 和 `%APPDATA%\npm` 中查找 `codex.exe` 或 `codex.cmd`。也可在「Codex CLI 命令路径」指定完整路径。登录、状态检测和蓝图执行共用该设置。

### 外部插件与仓库验证

外部业务插件与业务蓝图可放在任意本地目录或独立仓库中自行构建和维护。在桌面端打开「工具 → 扩展插件」，选择包含插件的目录（或单个含 `manifest.json` 的插件目录），点击「保存并扫描」，核对权限后再逐个点击「信任并启用」。更新插件后点击「重新扫描」即可，详见[插件目录与信任设置](docs/PLUGINS.md)。桌面宿主可为包含 `web-dist/worker.js` 的插件提供离屏计算服务，默认 CLI、MCP 和浏览器调试桥不提供该服务。

在本仓库运行 `npm ci` 和 `npm run architecture:check` 即可验证全部主程序能力。检查覆盖依赖、构建、Rust 测试、插件协议与浏览器调试桥，不依赖任何外部业务插件。环境要求及人工验收见[架构回归检查](docs/ARCHITECTURE.md#架构回归检查)。

## AI 搭蓝图、MCP 与浏览器调试

在源码仓库运行 `npm run cli:install` 可安装独立的 `bp`。安装器会打印安装路径和 MCP 配置示例。若安装目录尚未加入 `PATH`，可先用绝对路径调用。要从 AI 客户端使用同一套工具，将该二进制注册为 stdio MCP 服务，启动参数为 `mcp`。

```sh
bp catalog --node ai.agent,flow.pause,flow.foreach --json
bp diagnose fixtures/asset-release-demo.bp --strict --json
bp inspect fixtures/asset-release-demo.bp --json
bp layout fixtures/asset-release-demo.bp --json
bp test fixtures/asset-release-demo.bp-test.json --no-default-plugins --json
bp verify-plugin fixtures/plugins/arch-area-sample
```

上面的排版命令输出结果。需要将坐标写回蓝图时加 `--write`。示例测试通过预设 AI 输出覆盖人工通过、驳回、无人值守阻断和局部重跑。

```sh
npm run tauri:frontend
bp serve --ephemeral --no-default-plugins
```

在浏览器打开终端打印的本地地址即可调试画布与 Rust 引擎。运行 `npm run ui:verify` 可检查资源、RPC 和运行事件流，需先用 `cargo build -p bp-cli` 生成 CLI。命令选项、测试用例格式及桌面与浏览器能力见 [蓝图编写指南](docs/AI_AUTHORING.md)。

---

## 文档与维护入口

- [从一句需求开始蓝图进化](docs/EVOLUTION.md) · 在空画布或已有蓝图上选择「运行 → 蓝图进化」，让研究员自主编写、实测、改进并换题验证。可按精确输出、真实画面或交互试玩验收。CLI 使用 `bp evolve auto [已有蓝图.bp] --goal "需求"`。高级任务保留自主探索和 L4 研究员竞赛。

- 修改准则与分层约束：[AGENTS.md](AGENTS.md)
- 系统架构与模块边界：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [架构决策记录](docs/ARCHITECTURE_DECISIONS.md) · [插件 SDK](crates/bp-core/plugin-sdk/README.md)
- AI 编写蓝图与蓝图脚本指南：[docs/AI_AUTHORING.md](docs/AI_AUTHORING.md) / [skills/bp-blueprint-author/SKILL.md](skills/bp-blueprint-author/SKILL.md)
- 外部扩展开发规范：[docs/PLUGINS.md](docs/PLUGINS.md)
