# 共享协议层（SDK）

- `sdk/` 是整个项目的最底层协议层，**仅允许依赖 `sdk/` 自身**，严禁依赖 `node:*`、`core/`、`plugins/`、`host/` 或界面模块，确保同时可被 Node.js、浏览器主线程与 Web Worker 直接加载。
- 跨层共享的纯函数规则必须且只在此处维护一份单一真源：
  - `ports.js`：引脚容量、泛型推导、类型兼容与摘要格式化；
  - `layout.js`：纯函数分层防重叠自动排版；
  - `node.cjs`：插件节点声明辅助（`pin`、`field`、`action`、`describe`、`previewValue`）；
  - `plugin.cjs` / `index.cjs`：外部扩展版本化契约与 manifest 校验；
  - `json-contract.cjs`：结构化 JSON 提取与 JSON Schema 校验；
  - `exec-safety.cjs`：本地命令高危分类与子进程敏感环境变量脱敏。
- 单文件上限 **950 行**；改动协议或校验行为时同步覆盖对应单元测试，并保持历史蓝图文档向后兼容。
