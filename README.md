# BP Studio

**面向本地工程与多模态生产管线的 AI 确定性编排与 Audit-First 白盒审阅 IDE。**

BP Studio 基于 **纯 Rust 核心（`bp-core` + `bp-cli`）+ Tauri v2 轻量桌面端** 构建。它**不是**鼓励人工拖拽的低代码平台，而是为解决「AI 随手写的自动化脚本对人类而言是黑盒、副作用与成本不透明、长链路多模态管线难局部调试」而设计的本地优先（Local-First）可视化控制面：日常由 AI 编写，人类在画布中 10 秒审阅边界、打断点、锁缓存并可控执行。

---

## 设计核心与理念

1. **`.bp.js` 唯一原生蓝图格式（零图语法降智 + 单文件无损持久化）**
   - 直接让 AI 手写数百行分离存储 `nodes[]`/`edges[]` 的私有 JSON 会产生严重的图语法税，且对 Git Diff 与人工审阅极不友好；
   - BP Studio 以**受限声明式蓝图脚本（`*.bp.js`）**作为桌面端、Web 端与 CLI 的唯一原生蓝图文件格式：AI 用接近 JS/TS 母语的语法写清晰管线与 `bp.transform` 纯变换，加载时 100% 确定性地编译为内存执行图 IR，画布保存时通过末尾单行 `// @bp-meta {...}` 无损持久化坐标、注释框、断点、引脚别名、锁定状态、未连草稿与扩展依赖，确保**代码、画布与执行 100% 同构不撒谎**。

2. **Audit-First 白盒审阅台（10 秒扫清风险与成本）**
   - 打开已有蓝图默认进入**白盒审阅视图（含结构锁定）**（`Shift+A` 可随时解锁并切换至完整编辑视图；新建空白蓝图默认解锁编辑）：锁定画布结构防误触（仅常量参数可编辑，子图支持只读检视），默认收起左侧节点库以最大化审阅视野、自动隐藏未连接冗余引脚、将纯字面量输入节点内联折叠为消费卡片内的编辑芯片、悬停任意节点即时高亮完整上下游传递依赖链；默认完整显示全部连线，并可在「视图」菜单或画布工具栏按需开启**自动隐藏引线**（将同向 `Exec + Data` 数据线合并为可点击展开的数据胶囊并弱化非焦点数据线）；同时支持按 `Shift+C` 同屏打开非阻塞 `.bp.js` 源码抽屉（与画布节点双向高亮、点击代码行直接定位对应画布节点）；
   - 每个节点卡片与看板卡片均带有清晰的物理分级徽章——**🔴 副作用**（写磁盘/本地命令/Git 写入/HTTP/Python）、**🟡 AI / GPU 消耗**（推理/生图/已锁缓存）、**🟣 人工核查 / 触发**、**🟢 纯确定性**，画布顶栏一键按风险层级筛选高亮，主标题优先展示业务意图名。

3. **确定性骨架 + 概率性器官 & 颗粒度「四边界法则」**
   - 节点按**副作用 / 成本与随机 / 人工检视 / 宏观控制**四条边界切分：纯内存数据加工统一收口进物理无 I/O 沙箱 `bp.transform`（`code.script` JS 模式），不拆成微操蜘蛛网；同时静态诊断自动告警过长或混合多项副作用的黑盒 Python 脚本；
   - 循环跨轮状态与记忆通过循环节点原生 `initialState` / `state` / `finalState` + `flow.loop-state` 在局部作用域显式传递，摆脱隐形的全局 `Get/Set` 变量传送门。

4. **站在巨人肩膀上 + 无损被动白盒（Zero-Degradation Whitebox）**
   - 桌面/CLI 下直接挂载本机成熟的编程 Agent（**Codex CLI** / **Antigravity CLI**，使用订阅额度与原生工具链），同时支持 **OpenAI / Gemini / DeepSeek / Anthropic Claude / 自定义兼容 API + 统一 Skills & MCP**。
   - **绝不为了白盒化而篡改默认提示词或拆碎 Agent 原生推理循环（零降智）**：通过被动订阅引擎与 CLI 原生事件流，实时透视输入快照、思考过程、工具调用参数与耗时、以及精确归因到节点的工作区真实文件变更 Diff。

5. **IDE 级调试体验与本地安全边界**
   - 内建**节点断点（`F9`）**、**人工核查闸门（`flow.pause`）**、**持久化运行缓存（Run Cache）**、**节点输出锁定（Pin Output）**、**从此节点向后重跑**与**批量任务「仅重跑失败项」**，重启应用后仍可直接锁定上游 AI/生图产出反复调试下游；
   - 文件读写严格限制在工作目录内；本地子进程自动剥离敏感密钥环境变量；高危命令与 Python 高危系统调用自动触发人工暂停确认；外部扩展在独立 Worker 线程按 `manifest.permissions` 强制收口能力。

---

## 核心能力

- **Audit-First 蓝图审阅台、多蓝图看板与自动排版**：白盒审阅视图集成结构锁定（折叠未连引脚、纯常量内联芯片、悬停依赖聚焦、红/黄/紫/绿物理风险徽章与顶栏筛选，按 `Shift+A` 一键解锁切换完整编辑视图）、可选「自动隐藏引线」（默认关闭，开启后合并同向 `Exec+Data` 数据线）、泛型类型推导（`T` / `T[]` / `Any`）、`Ctrl+Shift+L` 防重叠自动布局、内嵌可复用子蓝图（`flow.subgraph`，`Ctrl+G` 折叠）以及多蓝图实时监控看板（Dashboard）。
- **原生 `.bp.js` 蓝图脚本编解码器**：零外部依赖 AST 解析、静态图编译与单文件无损往返序列化（末尾 `// @bp-meta` 保留布局/断点/注释/锁定/缺失插件依赖），支持 `workflow`、`subgraph`、`bp.*` 别名与 `bp.node(...)`/`bp.pure(...)` 扩展调用、`bp.transform` 箭头函数、`bp.forEach`/`bp.forRange` 循环原生状态、`bp.parallel`、`bp.retry`、`if/else`、`try/catch`、`bp.draft`/`bp.wire` 与双入口触发器；桌面版、Web 版打开/保存/拖拽与 CLI 全部原生读写 `.bp.js`。
- **无损实时 AI 白盒透视、上下文防护、结构化契约与交互提问**：默认零系统提示词透传，宽屏白盒检视弹窗实时展示思考、工具调用、输入快照与工作区 Diff；API 模式内置超长工具输出头尾压缩与预算保护；`ai.agent` 支持按需启用 `json` / `json-schema` 输出契约与 Verifier 自动修复循环、通过 `context` 引脚显式流转多轮记忆，以及按需开启 `interactionMode: "ask-when-needed"`（遇疑问自动通过 `ctx.pause(reason: "question")` 暂停弹出选项/回答卡片——API 内置 `ask_user` 工具、Codex CLI 挂本地鉴权 MCP 桥、Antigravity CLI 保持双向 `stream-json` 会话，用户回复后在原上下文继续执行）。
- **双/多入口与后台触发器监听**：主蓝图可并存手动入口（`flow.start`）与自动触发器（`trigger.git`、`trigger.cron` 及插件自定义触发器驱动），支持画布一键「开启监听」与 `npm run cli -- watch` 常驻运行。
- **持久化 Run Cache、Pin Output 与批量容错**：桌面磁盘 LRU / Web IndexedDB 持久化节点产出与快照，一键锁定节点输出跳过昂贵上游重跑；`flow.parallel` 与 `flow.foreach`（1–16 有界并发 + `continueOnError` + 循环原生 `state`）支持画布一键**仅重跑失败项**。
- **受控脚本胶水、多模态与插件生态**：内置沙箱 JS 纯变换 / 受控 Python 进程（含高危确认、工作区 Diff 与黑盒粒度诊断）、Excel/XML/JSON/图片对称读写，以及支持命名空间隔离、Worker 线程加载、运行时权限收口、声明式配置与连通性探测、声明式 `audit` 风险分级与沙箱自定义预览的外部扩展体系（含独立解耦的 ComfyUI 工作流与 Spine 骨骼示例扩展，详见 [docs/PLUGINS.md](docs/PLUGINS.md)）。

---

## 快速启动与打包

需要 Rust 工具链（`cargo`）以及 Node.js（仅用于 `esbuild` 打包前端 `renderer/` 与 `tauri/bridge.js`，运行时完全零 Node 依赖）：

```sh
npm ci                     # 安装前端打包依赖 (esbuild / three / @tauri-apps/api)
npm run tauri:frontend     # 构建 Tauri 前端产物到 tauri-dist/
cargo test --workspace     # 运行纯 Rust 核心与桌面宿主单测
cargo build --workspace    # 构建 bp-studio 桌面端与 bp 纯 Rust CLI
./start-bpstudio.command   # 一键构建并启动 BP Studio (Tauri v2)
npm run tauri:build        # 打包当前平台原生桌面安装包
```

## AI 搭蓝图与纯 Rust CLI 工具链

外部 AI（Codex / Antigravity / Claude Code 等）或脚本可通过纯 Rust CLI `bp`（或 `npm run cli --`）完成「查契约 → 直接编写 `.bp.js` → 静态体检 → 自动排版 → 执行」闭环（完整规范见 [docs/AI_AUTHORING.md](docs/AI_AUTHORING.md) 与 [skills/bp-blueprint-author/SKILL.md](skills/bp-blueprint-author/SKILL.md)）：

```sh
# 1. 查询最新节点、风险分级（audit）与 bp.* 脚本别名（支持 --group / --node / --plugin-dir）
./target/debug/bp catalog
./target/debug/bp catalog --node ai.agent,code.script,flow.foreach --json

# 2. 静态编译与图诊断（--strict 将告警也视为失败）
./target/debug/bp diagnose fixtures/screenshot.bp.js --json --strict

# 3. 自动排版主图与全部子蓝图，并原子更新 .bp.js 尾部的 // @bp-meta 坐标
./target/debug/bp layout fixtures/screenshot.bp.js --write

# 4. 无界面运行蓝图 / 启动常驻触发器监听 / 校验多语言外部插件
./target/debug/bp run fixtures/variables.bp.js --workspace .
./target/debug/bp watch <含触发器的蓝图.bp.js> --workspace <工作目录>
./target/debug/bp verify-plugin fixtures/plugins/arch-area-sample
```

---

## 文档与维护入口

- 修改准则与分层约束：[AGENTS.md](AGENTS.md)
- 系统架构与模块边界：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- AI 编写蓝图与蓝图脚本指南：[docs/AI_AUTHORING.md](docs/AI_AUTHORING.md) / [skills/bp-blueprint-author/SKILL.md](skills/bp-blueprint-author/SKILL.md)
- 外部扩展开发规范：[docs/PLUGINS.md](docs/PLUGINS.md)
