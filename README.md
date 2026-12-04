# BP Studio

**面向本地工程与多模态生产管线的 AI 确定性编排与白盒调试 IDE。**

BP Studio 参考 Unreal Engine 蓝图交互，提供跨平台 Electron 桌面应用、同源 Web 静态版以及 Node.js CLI。它**不是**面向业务人员的低代码拖拽平台，而是为解决「AI 时代流程不可控、Agent 工作过程黑盒化、长链路多模态管线难调试」而设计的本地优先（Local-First）可视化控制面。

---

## 设计核心与理念

1. **确定性骨架 + 概率性器官（Deterministic Skeleton + Probabilistic Organs）**
   - 文件扫描、目录同步、哈希差分、Excel/XML/JSON 读写、条件路由、并发控制、循环重试与本地构建命令全部交给**确定性节点**；
   - 模糊判断、多模态审图、复杂代码修改与推理交给 **`ai.agent` 节点**；
   - 既保留 AI 的自治智能，又把关键边界、失败回退与不可逆落盘牢牢锁在确定性流程骨架上。

2. **站在巨人肩膀上 + 无损被动白盒（Zero-Degradation Whitebox）**
   - 桌面/CLI 下直接挂载本机成熟的编程 Agent（**Codex CLI** / **Antigravity CLI**，使用订阅额度与原生工具链），同时支持 **OpenAI / Gemini / DeepSeek / Anthropic Claude / 自定义兼容 API + 统一 Skills & MCP**。
   - **绝不为了白盒化而篡改默认提示词或拆碎 Agent 原生推理循环（零降智）**：BP Studio 通过被动订阅引擎与 CLI 原生事件流，实时透视输入快照、思考过程、工具调用参数与耗时、以及工作区真实文件变更 Diff。

3. **AI 搭蓝图，人做架构师与审查官（Shared IR）**
   - `.blueprint.json` 是可读、可 Git Diff 的人机共享中间表示（Shared IR）：日常由外部 AI（如 Codex / Antigravity）通过内置 CLI 闭环（`catalog` → 编写 → `diagnose` → `layout --write`）生成和修改蓝图；
   - 人类在可视化画布中一眼审阅拓扑结构、检查静态诊断与高危命令告警、设置断点与人工审批闸门、按需微调并执行。

4. **IDE 级调试体验：省 Token、省 GPU、可复现**
   - 针对 AI 推理与多模态生图耗时昂贵的现实，内建**节点断点（`F9`）**、**人工核查闸门（`flow.pause`）**、**持久化运行缓存（Run Cache）**、**节点输出锁定（Pin Output）**、**从此节点向后重跑**与**批量任务「仅重跑失败项」**，重启应用后仍可直接锁定上游 AI 产出反复调试下游。

5. **本地工程安全边界**
   - 文件读写严格限制在工作目录内；`system.exec` 默认锁定在当前工作目录并自动剥离敏感密钥环境变量（可在「设置 → 安全策略」配置目录与环境变量白名单），命中高危命令自动触发人工暂停确认。

---

## 核心能力

- **UE 风格蓝图画布与自动排版**：引脚容量与泛型类型推导（`T` / `T[]` / `Any`）、`Ctrl+Shift+L` 防重叠分层自动布局、多选框选、复制粘贴、画布右键搜索建节点、注释分组框、10px 网格吸附与内嵌可复用子蓝图（`flow.subgraph`，支持框选按 `Ctrl+G` 一键折叠）。
- **无损实时 AI 白盒透视**：右侧增量进度面板与宽屏白盒检视弹窗实时展示推理轮次、原生思考内容、MCP/CLI 工具调用状态、完整输入快照与节点输出；`ai.agent` 与 `system.exec` 默认自动记录工作区文件变更 Diff（Git 统一 Diff 优先，非 Git 轻量目录扫描兜底，大目录自动保护跳过）。
- **AI 上下文防护与结构化输出契约**：API 模式下自动对超长 MCP 工具输出做头尾压缩与历史上下文预算保护；`ai.agent` 支持按需启用 `json` / `json-schema` 输出契约与自动修复循环（默认 `text` 模式零格式税），确保下游确定性节点稳定消费。
- **持久化 Run Cache 与 Pin Output**：每次运行自动持久化节点产出、轨迹与快照（桌面存磁盘 LRU，Web 存 IndexedDB）；任意节点可一键锁定输出缓存，后续运行直接跳过真实推理/生图并喂给下游，支持单节点刷新与引脚粒度放宽重跑。
- **并发执行与批量容错**：支持 `flow.parallel` 多路并发分支（`fail-fast` / `settle-all`）与 `flow.foreach` 有界并发（1–16）及单项失败隔离（`continueOnError`），运行结束后支持一键**仅重跑失败项**并保留原始索引。
- **受控脚本胶水与多模态管线**：内置 `code.script`（JS 安全沙箱全平台通用 / Python 隔离受控进程支持桌面与 CLI），替代冗长的文本/JSON 拼接链；内置 ComfyUI 本地 GPU 与 Comfy Cloud 执行器、子图内部节点参数一键绑定，以及文本/图片/JSON/XML/Excel 对称读写。
- **中断、人工核查与安全边界**：任意执行节点支持 `F9` 断点与单步执行；`flow.pause` 支持在画布中核查上游数据/图片预览、在线修订并走 `approved` / `rejected` 分支；`system.exec` 内置目录边界、敏感环境变量脱敏与高危命令暂停确认。
- **独立插件与扩展生态**：垂直行业能力支持独立仓库发布、命名空间隔离、受限信任策略、缺失插件占位降级、沙箱自定义预览与 `npm run plugin:verify` 自动校验（详见 [docs/PLUGINS.md](docs/PLUGINS.md)）。

---

## 快速启动与打包

安装 Node.js 22 或以上版本，在项目目录运行：

```sh
npm ci
npm start                  # 启动 Electron 桌面版
npm test                   # 运行测试与架构依赖边界检查
npm run renderer:build     # 构建渲染层 bundle (renderer/studio.js)
npm run web:build          # 构建同源静态 Web 站点到 web-dist/
npm run web:serve          # 本地预览 Web 版
npm run package            # 打包当前平台桌面分发目录到 release/
```

## AI 搭蓝图与 CLI 工具链

外部 AI（Codex / Antigravity / Claude Code 等）或脚本可通过统一 CLI 完成「查契约 → 写蓝图 → 静态体检 → 自动排版 → 执行」闭环（完整规范见 [docs/AI_AUTHORING.md](docs/AI_AUTHORING.md) 与 [skills/bp-blueprint-author/SKILL.md](skills/bp-blueprint-author/SKILL.md)）：

```sh
# 1. 查询最新节点、引脚与配置 Schema（支持 --group / --node / --plugin-dir）
npm run cli -- catalog --json
npm run cli -- catalog --node ai.agent,code.script,flow.parallel --json

# 2. 对蓝图做静态诊断（--strict 将警告也视为失败）
npm run cli -- diagnose test/fixtures/screenshot.blueprint.json --json --strict

# 3. 自动排版主图与所有子蓝图，并原子写回
npm run cli -- layout test/fixtures/screenshot.blueprint.json --write

# 4. 无界面运行蓝图
npm run cli -- test/fixtures/screenshot.blueprint.json
```

---

## 文档与维护入口

- 修改准则与分层约束：[AGENTS.md](AGENTS.md)
- 系统架构与模块边界：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)（静态边界检查位于 [test/architecture.test.cjs](test/architecture.test.cjs)）
- AI 编写蓝图指南：[docs/AI_AUTHORING.md](docs/AI_AUTHORING.md) / [skills/bp-blueprint-author/SKILL.md](skills/bp-blueprint-author/SKILL.md)
- 外部扩展开发规范：[docs/PLUGINS.md](docs/PLUGINS.md)
