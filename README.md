# BP Studio

BP Studio 是一套参考 Unreal Engine 蓝图交互、面向通用自动化的可视化编程工具，提供跨平台 Electron 桌面应用与同源 Web 静态版，核心执行引擎也可通过 Node.js CLI 调用。

## 启动和打包

安装 Node.js 22 或以上版本，在项目目录（本机为 `F:\BPStudio`）运行：

```sh
npm ci
npm start
npm test
npm run renderer:build
npm run web:build
npm run web:serve
npm run package
npm run cli -- examples/screenshot.blueprint.json
```

`npm run package` 为当前操作系统与架构构建可分发目录，产物位于 `release/`。`npm run web:build` 先构建 `renderer/studio.js`，再输出可部署静态站点到 `web-dist/`。

## 核心能力

- **UE 风格蓝图画布与自动布局**：拖动引脚建线与改接、引脚容量与泛型类型推导（`T` / `T[]` / `Any`）；支持 `Ctrl+Shift+L` 一键自动布局美化（纯函数防重叠分层排版）、`Shift+拖动` 框选多选、`Ctrl+C/V/D` 复制粘贴、画布右键快速搜索建节点、双击原地重命名、`C` 键注释分组框与 10px 网格吸附。
- **实时流向、静态诊断与多标签并发**：运行时同时展示连线执行脉冲、数据流向预览标签与节点步骤进度，支持按循环迭代回看与多标签独立并发运行；底部面板集成「运行日志」「问题诊断（点击定位节点）」与「运行历史」。
- **中断与人工核查**：支持任意执行节点断点（选中按 `F9` 或在属性面板勾选，执行到达该节点前自动暂停）以及泛型「人工核查」节点（`flow.pause`）。中断后画布保持可交互状态，核查面板展示完整上游产出、受控图片缩略图预览与当前变量，支持修订数据、填写备注并选择「通过并继续」「单步到下一节点」「驳回」或「停止运行」。
- **完整的自动化节点与扩展生态**：内置通用日志与调试节点（`打印日志`、`断言校验`、`条件选择`、`计算长度`、`当前时间`）、文本模板/正则/拆分/合并、JSON 常量解析/取字段/序列化、类型转换、`顺序执行`/`次数循环`/`延时等待`/`失败重试`、`HTTP 请求`、`扫描目录`、桌面受控`本地命令`、文本/图片/JSON/XML/Excel 对称读写，以及可复用的内嵌子蓝图（`flow.subgraph`）。垂直行业扩展支持独立仓库发布、命名空间隔离、受限信任策略、缺失插件占位降级、沙箱自定义预览与 `npm run plugin:verify` 自动校验（详见 [docs/PLUGINS.md](docs/PLUGINS.md)）。
- **蓝图变量**：支持文本、数值、布尔、图片、文件、记录、列表、XML 与 JSON 变量，拖入画布创建「取值」「赋值」节点，每次运行从保存的默认值初始化。
- **多标签与持久化**：各标签独立维护文件位置、工作目录、撤销栈、运行状态与修改状态。「文件 → 最近文件」最多显示 10 个最近打开的蓝图，新建蓝图首次保存后也会加入。桌面版自动移除失效路径并重新读取磁盘文件，Web 版打开浏览器缓存的蓝图副本。桌面版还支持原子写入、外部改动检测、磁盘草稿和运行历史持久化，以及关闭前提示保存修改。Web 版使用 IndexedDB 缓存草稿并支持下载导出。
- **多厂商 AI Agent（统一 Skills & MCP）与 Comfy 工作流**：通过顶部「工具 → Agent / 服务」打开管理面板，创建基于 **OpenAI/Codex、DeepSeek、Anthropic Claude 或自定义 OpenAI 兼容模型** 的可复用 Agent，统一挂载 **Skills**（含桌面/CLI 自动发现工作目录 `skills/*/SKILL.md`）与 **MCP 服务**（跨端 HTTP Streamable MCP + 桌面/CLI 本地 Stdio MCP），并支持一键**测试连接与浏览 MCP 工具清单**；通过画布「AI Agent」（`ai.agent`）节点调用并输出完整轨迹（历史 `CodexAgent` 蓝图加载时自动迁移）。桌面版所有密钥经系统密钥链加密保存。导入 Comfy 工作流后可在可缩放平移的子图弹窗中点击内部节点，一键将内部参数绑定为外层输入引脚。

## 模块边界

项目维护入口是 [AGENTS.md](AGENTS.md)，完整架构与依赖约束见 [架构说明](docs/ARCHITECTURE.md)，静态边界检查已纳入 `npm test`（`test/architecture.test.cjs`）。
