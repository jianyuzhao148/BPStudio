---
name: bp-blueprint-author
description: 使用 BP Studio CLI 闭环（catalog -> 编写 JSON -> diagnose -> layout --write）安全创建或修改 .blueprint.json 蓝图文件。
---

# BP Studio 蓝图编写与修改规范

当你创建、修改或修复 BP Studio 的 `.blueprint.json` 蓝图文件时，严格遵循以下闭环流程：

## 1. 先查契约，严禁凭记忆猜节点与引脚 ID

在动手写 JSON 前，使用 CLI 查询准确节点定义（若涉及外部扩展，附加 `--plugin-dir <目录>`）：

```sh
# 查看所有可用节点摘要
npm run cli -- catalog

# 精准查看目标节点的完整引脚与配置 Schema
npm run cli -- catalog --node flow.start,ai.agent,flow.pause --json
```

规则：
- 只使用 `catalog` 中真实存在的 `typeId`、输入/输出 `pinId` 与 `config` 字段名；
- 变量节点使用 `data.variable.get` / `data.variable.set`（通过 `config.variableId` 关联 `variables[].id`）；
- 子蓝图调用使用 `flow.subgraph`（`config.subgraphId`），子蓝图内部入口/出口使用 `subgraph.input` / `subgraph.output`。

## 2. 按“确定性骨架 + 概率性器官”编排节点

- 文件扫描、同步、哈希差分、Excel/XML/JSON 读写、条件分支、循环重试优先使用确定性节点；
- 复杂数据清洗、字段重排、批量过滤与格式转换优先使用 `code.script`（JS 沙箱全平台通用，Python 隔离进程支持桌面/CLI），避免串联过多琐碎的文本/JSON 胶水节点；
- 模糊判断、多模态审图、复杂代码/文本推理使用 `ai.agent` 节点，不要人为拆碎 AI 内部思考循环；若下游需要稳定结构化字段，为 `ai.agent` 配置 `outputFormat`（`"json"` / `"json-schema"`）与 `outputSchema` 并接入 `failed` 兜底分支，自由文本场景保持默认 `text`（零格式税）；
- 互不依赖的多路任务使用 `flow.parallel`（按需选择 `fail-fast` 或 `settle-all`）；大批量独立任务在 `flow.foreach` 中配置 `concurrency`（并发度）与 `continueOnError: true`（单项容错），便于运行后在 UI 中一键「仅重跑失败项」；
- 在不可逆落盘、发布或需要肉眼审图的位置插入 `flow.pause` 人工核查节点；使用 `system.exec` 时注意其默认限制在当前工作目录内且过滤敏感密钥环境变量，命中高危命令会自动暂停等待人工确认（也可显式开启 `confirmBeforeRun: true`）；
- 节点坐标统一先填 `x: 0, y: 0`，交给第 4 步自动排版。

## 3. 写完必跑静态诊断，报错必须闭环修完

```sh
npm run cli -- diagnose <蓝图文件.json> --json
```

需要零警告交付时附加 `--strict`。若 `ok` 为 `false`，根据 `issues` 逐条修复直至通过。

## 4. 自动排版并原子写回

```sh
npm run cli -- layout <蓝图文件.json> --write
```

该命令会自动排版主蓝图和全部 `subgraphs`，并在使用外部插件时同步 `doc.plugins`。完成后再跑一次 `diagnose` 确认最终文件无误。
