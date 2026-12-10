# 宿主装配与运行时服务

- 本目录包含两类模块，边界严格受 `test/architecture.test.cjs` 递归闭包校验，单文件上限 **950 行**：
  - **浏览器 Worker 可移植模块**（被 `web/bridge.js` 或 `web/worker.js` 可达）：`bootstrap.cjs`、`providers.cjs`、`agent-providers.cjs`、`agent-runtime.cjs`、`mcp.cjs`、`skills.cjs`、`probes.cjs`、`file-import.cjs`、`schedule-watcher.cjs` 等，**绝对禁止导入 `node:*`**。
  - **仅桌面 / CLI 本地模块**：`services.cjs`、`atomic-write.cjs`、`cli-runner-base.cjs`、`cli-services.cjs`、`codex-cli.cjs`、`antigravity-cli.cjs`、`mcp-stdio.cjs`、`plugin-loader.cjs`、`engineering-ops.cjs`、`script-runner.cjs`、`workspace-diff.cjs`、`trigger-runner.cjs`、`live-tasks.cjs`。
- **AI Agent 模块分工**：新增模型厂商预设或协议适配器写入 `agent-providers.cjs`；上下文压缩、结构化输出 Verifier Loop 与多轮工具调度维护在 `agent-runtime.cjs`；本机 CLI 订阅执行器分别维护在 `codex-cli.cjs` / `antigravity-cli.cjs`，保持被动无损事件流透视（不篡改默认提示词）。
- **本地执行安全红线**：
  - 全目录禁止使用 `spawn(..., { shell: true })`；
  - `services.cjs` 的本地命令与受控脚本子进程必须经由 `sdk/exec-safety.cjs` 的 `filterChildEnv` 剥离敏感环境变量，并严格校验 `cwd` 位于当前工作目录或 `settings.security.allowedExecDirs` 白名单内。
- 新增内置插件时在 `bootstrap.cjs` 注册并补齐 `meta` 元数据；切勿把业务节点逻辑直接写进 `services.cjs`。
