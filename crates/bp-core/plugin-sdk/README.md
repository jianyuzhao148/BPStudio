# BP Studio 多语言外部插件 SDK

BP Studio 的纯 Rust 核心（`bp-core`）通过 **语言无关的双向 NDJSON JSON-RPC 2.0（`stdin`/`stdout`）** 宿主协议加载任意编程语言编写的外部插件（Python、Rust、Go、Node.js、C# 等），插件在独立子进程中运行。通过 `host.*` 发起的文件、网络、命令和计算请求受清单中的 `permissions` 约束。子进程本身拥有本机程序的权限，应仅加载信任的插件。

## 目录说明

- `node/` — 内置的 Node.js 插件侧适配器（由 `bp-core` 在遇到经典 `.cjs` `definePlugin` 插件时按需解包启动，启用这类插件时需要本机 Node.js）。
- `python/bp_plugin_sdk.py` — 零第三方依赖的 Python 3 参考 SDK，可直接复制到 Python 插件目录。标准输入输出使用 UTF-8，适用于带中文名称和引脚的插件。

运行时和清单写法见 [插件规范](../../../docs/PLUGINS.md)。

## 协议概览（任何语言均可直接实现）

每行一条 UTF-8 JSON-RPC 2.0 消息（NDJSON），`stdout` 仅用于协议帧，日志请输出到 `stderr`。二进制数据统一使用 `{"__bpBytes": "<base64>"}` 编码。

### 宿主 → 插件请求

| 方法 | 说明 |
| --- | --- |
| `plugin.manifest` | 启动握手，返回 `{ id, name, version, description, namespace, permissions, group, nodes, types, settings, probes, triggers }` |
| `plugin.execute` | 执行节点，参数含 `{ execId, nodeId, typeId, config, inputs, pluginConfig, permissions, workspace, trigger, ... }`（`workspace` 为蓝图所在目录，未声明 `fs`/`exec` 权限时为 `null`），返回 `{ outputs, next?, preview? }` |
| `plugin.inspect` | 动态检视节点配置（如解析资源文件并推导自定义引脚） |
| `plugin.probe` | 连通性探测（服务设置面板「测试连接」） |
| `plugin.matchFile` | 文件拖入蓝图时匹配 JSON 内容 |
| `plugin.triggerStart` | 启动自定义后台触发器监听 |
| `plugin.triggerReview` | 在原监听上转发核查/提问（需 `review` 权限与入口 `triggerReview: true`；Node 适配器提供 `onReview`，Python 参考 SDK 提供 `tctx.on_review(fn)`） |
| `plugin.shutdown` | 优雅退出 |

### 宿主 → 插件通知（无 `id`）

- `plugin.cancel` (`{ execId }`) — 取消运行中的节点
- `plugin.triggerStop` (`{ watchId }`) — 停止指定后台触发器
- `plugin.reviewClose` (`{ pauseId }`) — 通知原监听撤销或关闭对应核查请求

### 插件 → 宿主通知（无 `id`）

- `log` (`{ execId, message, level }`)
- `step` (`{ execId, stepId, phase: "running"|"detail"|"completed", detail? }`)
- `trace` (`{ execId, entry }`)
- `trigger.fire` (`{ watchId, payload }`)
- `trigger.status` (`{ watchId, patch }`)
- `trigger.log` (`{ watchId, message, level }`)

### 插件 → 宿主回调请求（受 `manifest.json` `permissions` 严格拦截）

| 方法 | 所需权限 | 说明 |
| --- | --- | --- |
| `host.readText` / `host.readBinary` | `fs` | 按绝对路径或相对蓝图文件的路径读取 |
| `host.writeText` / `host.writeBinary` | `fs` | 按指定路径写入文件 |
| `host.listDir` | `fs` | 列出指定目录文件 |
| `host.saveArtifact` | `fs` | 持久化运行产物文件 |
| `host.exec` | `exec` | 在指定目录执行外部命令 |
| `host.http` | `network` | 发起 HTTP 请求 |
| `host.runWorker` | `ui`，非空文件列表另需 `fs` | 节点声明 `executionRequirements: [{ "capability": "web:<插件 ID>" }]`，传入 `{request, files}`，由本插件的 `web-dist/worker.js` 处理 |

## 可选预览与执行服务

预览入口为 `web-dist/preview.js`，计算入口为 `web-dist/worker.js`。仅提供预览的节点无需声明执行能力。读取预览文件需要 `ui`、`fs` 和节点的 `webPreview.extensions`。

需要计算服务的节点声明自身的 `web:<插件 ID>`。Node 适配器使用 `ctx.services.runWorker(request, paths, ctx.signal)`，Python SDK 使用 `ctx.services.run_worker(request, files=None)`。传入的路径列表由宿主按顺序读取授权文件，计算模块收到按相同顺序排列的字节数组。详见[执行能力声明](../../../docs/PLUGINS.md#节点执行能力)。

## 验证插件

```bash
bp verify-plugin ./path/to/your-plugin --static
bp verify-plugin ./path/to/your-plugin
```
