# Electron 桌面宿主

- 负责桌面窗口、IPC 通道、原生 `.bp.js` 蓝图读写与最近文件（`documents.cjs`）、加密凭据（`settings.cjs`）、草稿持久化（`drafts.cjs`）、运行缓存 LRU（`run-cache.cjs`）、工作线程（`worker.cjs`）和受控文件对话框；**禁止直接导入 `plugins/` 或 `renderer/`**。
- **`window.blueprint` 双宿主 1:1 契约**：任何在 `desktop/preload.cjs` 新增、删除或重命名的 `window.blueprint` 方法，必须同步在 `web/bridge.js` 实现对应接口（桌面专属能力在 Web 端返回明确降级结果），由 `test/architecture.test.cjs` 自动校验。
- 所有磁盘持久化文件（蓝图、设置、草稿、历史、Run Cache）统一复用 `host/atomic-write.cjs` 原子写入；运行 Worker 剥离敏感环境变量并通过初始化消息传递凭据（禁止把明文密钥放入 `workerData`），不向渲染进程回传密钥。
- 单文件上限 **950 行**；涉及窗口关闭、凭据存储、Run Cache 或 IPC 变更时补充或运行对应宿主测试。
