# Web 浏览器宿主

- 负责浏览器端 `window.blueprint` 桥接与原生 `.bp.js` 打开/下载（`bridge.js`）、Web Worker 执行器与嵌套隔离 JS 沙箱（`worker.js`）、IndexedDB 草稿与 8 MB 上限运行缓存（含 `localStorage` 异常回退，`drafts.js`）以及浏览器文件选择/下载（`files.js`）；**禁止直接导入 `plugins/` 或 `renderer/`**。
- **零 `node:*` 闭包约束**：从 `web/bridge.js` 与 `web/worker.js` 出发的全部相对依赖闭包均会被打包进浏览器，严禁引入任何 `node:*` 模块（由 `test/architecture.test.cjs` 递归自动检查）。
- **`window.blueprint` 双宿主 1:1 契约**：`web/bridge.js` 暴露的 `window.blueprint` 方法键集合必须与 `desktop/preload.cjs` 完全一致；仅桌面支持的能力（如本地 CLI 登录、系统文件管理器、Python 子进程）需返回清晰友好的中文降级提示。
- 单文件上限 **950 行**；修改后必须运行 `npm run web:build` 并在真实浏览器中验证。
