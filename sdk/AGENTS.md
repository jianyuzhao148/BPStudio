# 共享协议层（SDK）

- `sdk/` 是整个项目的最底层协议层，**仅允许依赖 `sdk/` 自身**，严禁依赖 `node:*`、`core/`、`plugins/`、`host/` 或界面模块，确保同时可被 Node.js、浏览器主线程与 Web Worker 直接加载。
- 跨层共享的纯函数规则必须且只在此处维护一份单一真源：
  - `ports.js`：引脚容量、泛型推导、类型兼容、核心执行引脚真源（`CORE_EXEC_PINS` / `EXEC_PIN_HINTS`）、缺失节点占位构造（`buildMissingNodeSpec`）与摘要格式化；
  - `layout.js`：纯函数分层防重叠自动排版；
  - `node.cjs`：插件节点声明辅助（`pin`、`field`、`action`、`describe`、`previewValue`）；
  - `plugin.cjs` / `index.cjs`：外部扩展版本化契约、manifest、`preview` / `audit` / `script` 声明校验；
  - `json-contract.cjs`：结构化 JSON 提取与 JSON Schema 校验；
  - `agent-context.cjs`：可移植的 Agent 多轮记忆上下文协议、归一化、预算裁剪与 CLI 历史提示词格式化；
  - `triggers.cjs`：可移植的 5 段 Cron 表达式解析/匹配、触发器节点提取与计划规则描述；
  - `preview.cjs`：可移植的蓝图微缩图几何/状态摘要（无敏感配置，供桌面与 Web 看板缩略图共享）；
  - `exec-safety.cjs`：本地命令高危分类与子进程敏感环境变量脱敏；
  - `bp-script-parser.cjs` / `bp-script-aliases.cjs` / `bp-script-control.cjs` / `bp-script-scope.cjs` / `bp-script-decompile.cjs` / `bp-script.cjs`：零依赖原生 `.bp.js` 蓝图脚本词法/语法解析、插件驱动的静态图编译、控制流与通用触发器块编解码及单文件无损序列化（末尾 `// @bp-meta` 保留布局、注释、引脚别名、锁定与插件依赖）。
- 单文件上限 **950 行**；改动协议或校验行为时同步覆盖对应单元测试，并确保 `.bp.js` 单文件无损往返编解码稳定可靠。
