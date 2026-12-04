# BP Studio AI 搭蓝图指南

BP Studio 的蓝图文件（`*.blueprint.json`）是声明式 JSON 契约，适合由 AI（Codex、Antigravity、Claude Code 等）按需求编写与修改，再由人类在桌面/Web 画布中审查、断点调试、人工核查与运行。

## 标准四步闭环

编写或修改任何 `.blueprint.json` 时，严格按以下 4 步执行：

1. **查契约（禁止猜测节点与引脚名）**
   ```sh
   # 导出完整节点与引脚契约（支持挂载外部插件）
   npm run cli -- catalog --json [--plugin-dir <外部插件目录>]

   # 按分组或节点 ID 精准查询，节省上下文
   npm run cli -- catalog --group 流程控制 --json
   npm run cli -- catalog --node ai.agent,flow.pause,file.sync --json
   ```
2. **编写/修改蓝图 JSON**
   - 节点坐标可全部先写 `x: 0, y: 0`，无需手工推算布局。
   - 严格使用 `catalog` 返回的 `id`（`typeId`）、`inputs[].id`、`outputs[].id` 与 `fields[].id`（`config` 字段）。
3. **静态诊断自查（闭环修复）**
   ```sh
   # 默认：存在 error 返回退出码 1；存在 warn 返回 0
   npm run cli -- diagnose <蓝图文件.json> --json [--plugin-dir <目录>]

   # 严格模式：任何 error 或 warn 都返回退出码 1
   npm run cli -- diagnose <蓝图文件.json> --json --strict [--plugin-dir <目录>]
   ```
   若 `ok` 为 `false`，根据 `issues` 中的 `nodeId` / `subgraphId` / `message` 修正并复查，直至通过。
4. **自动排版（主图 + 子蓝图同步整理）**
   ```sh
   # 默认输出排版后的 JSON 到 stdout（安全预览）
   npm run cli -- layout <蓝图文件.json> [--plugin-dir <目录>]

   # 原子写回原文件（同时排版主图与所有 subgraphs，并同步外部插件依赖声明）
   npm run cli -- layout <蓝图文件.json> --write [--plugin-dir <目录>]
   ```

---

## 蓝图 JSON 核心结构（`formatVersion: 1`）

```json
{
  "formatVersion": 1,
  "name": "示例流程",
  "variables": [
    { "id": "var_report", "name": "报告", "type": "Text", "defaultValue": "" }
  ],
  "subgraphs": [],
  "nodes": [
    {
      "id": "start",
      "typeId": "flow.start",
      "version": 1,
      "x": 0,
      "y": 0,
      "config": {},
      "custom": []
    }
  ],
  "edges": [
    {
      "from": { "nodeId": "start", "pinId": "done" },
      "to": { "nodeId": "next_node", "pinId": "in" }
    }
  ]
}
```

### 关键约束
- **节点 ID 规则**：仅使用字母、数字、下划线、点、连字符（`/^[\w.-]{1,100}$/`），同一作用域内唯一。
- **入口节点**：主蓝图必须且只能有一个 `flow.start`；子蓝图内必须且只能有一个 `subgraph.input`，并用 `subgraph.output` 返回结果。
- **执行流 vs 数据流**：
  - `action` / `control` 节点必须接通 `Exec` 执行线才会运行；
  - `pure` 节点无 `Exec` 引脚，按需被下游拉取计算。
- **变量读写**：使用 `data.variable.get` / `data.variable.set`，在 `config.variableId` 中填写 `variables[].id`。
- **外部扩展插件**：所有命令均支持重复传入 `--plugin-dir <目录>` 或设置环境变量 `BP_STUDIO_PLUGIN_DIRS`。

## 流程设计建议（确定性骨架 + 概率性器官）
- **能确定就别交给 AI**：扫描目录、哈希对比、同步文件、读写 Excel/XML/JSON、条件分支、循环重试优先用确定性节点。
- **数据胶水优先用 `code.script`**：需要做数组过滤、字段映射、统计聚合或复杂格式转换时，优先用 `code.script`（JS 安全沙箱双端通用，Python 隔离进程支持桌面/CLI）并配合动态自定义输入引脚，比拼接大量细碎运算节点更清晰可控。
- **结构化输出靠契约，自由文本零格式税**：把 `ai.agent` 用于真正需要模糊判断、代码修改或多模态理解的环节，不强行拆碎 Agent 内部思考循环；仅当下游需要消费固定字段时开启 `outputFormat: "json"` 或 `"json-schema"` + `outputSchema`（引擎内置 Verifier 自动修复循环）并连接 `failed` 兜底分支。
- **并发与批量容错**：多路独立分支使用 `flow.parallel`（`fail-fast` 或 `settle-all`）；大批量文件/图片/条目处理在 `flow.foreach` 中配置 `concurrency` 与 `continueOnError: true`，单条失败不拖垮整批，并支持在画布中直接「仅重跑失败项」。
- **安全边界与人工核查**：在不可逆落盘、发布或需要肉眼审图的位置插入 `flow.pause`（支持修订字段与 `approved`/`rejected` 分支）。`system.exec` 默认限制 `cwd` 在当前工作目录内并自动剥离敏感密钥环境变量，命中高危命令会自动暂停确认；若确需跨目录或透传特定环境变量，由用户在「设置 → 安全策略」中配置白名单。

## 契约与文档同步说明
- 本指南与 `skills/bp-blueprint-author/SKILL.md` **不维护静态全量节点清单**，新增节点、引脚或字段时由 `npm run cli -- catalog` 直接从插件注册表实时输出。
- 当改动涉及蓝图格式、CLI 命令参数、诊断契约或新的通用编排范式时，须按根目录 `AGENTS.md` 约定同步更新本指南与 `skills/bp-blueprint-author/SKILL.md`。
