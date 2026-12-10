# crates/bp-ui 修改准则

`crates/bp-ui` 是 BP Studio 完全脱离 WebView / Electron / Node.js 的纯 Rust 原生桌面编辑器，基于 Zed 同款 GPU UI 框架 `gpui` (v0.3) 与纯 Rust 核心引擎 `crates/bp-core`。

## 依赖边界

- 仅依赖 `bp-core`、`gpui`、`gpui_platform` 及标准原生系统能力（文件对话框 `rfd`、本地调试通道等）。
- 严禁依赖 Tauri、WebView、Electron、`node:*` 或 JS 前端产物。
- 所有核心业务逻辑（图编译、诊断、自动布局、`.bp.js` 编译/反编译、节点执行、安全校验、外部 stdio 插件协议）必须位于 `crates/bp-core`，`bp-ui` 只负责视图状态、交互和 GPU 绘制。

## AI 自动化测试约定

- `model.rs` 保持无头可测试（不依赖 GPU 窗口即可在 `cargo test -p bp-ui` 中完整验证编辑、布局、脚本反编译、蓝图执行和人工暂停恢复闭环）。
- 启动时传入 `--debug-port <PORT>` 会开启仅监听 `127.0.0.1` 的自省与自动化接口：
  - `GET /debug/health`
  - `GET /debug/state`
  - `GET /debug/tree`（结构化控件与画布节点边界树，含 `testId`）
  - `POST /debug/action`（可编程触发任意编辑器与运行操作）
  - `GET /debug/screenshot`（原生窗口截图 PNG）
