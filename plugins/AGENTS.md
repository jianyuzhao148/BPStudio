# 节点插件

- 每个插件在自身模块中单一声明节点 ID、版本、类型、连接容量、摘要规则、`audit` 物理风险分级（`side-effect` / `cost` / `gate` / `pure`，可选 `inlineable` 与 `byConfig`）、`script` 蓝图脚本契约（可选 `alias` / `aliases` / `defaultOutput` / `paramAliases`）、属性、静态诊断、子图检视（可选）和步骤，不拆分双份元数据。执行函数只使用声明输入与上下文提供的依赖。
- 静态必填与业务校验必须通过 `field(..., { required })` 或节点级 `diagnose(ctx)` 声明，禁止在 `core/diagnostics.cjs` 按 `typeId` 硬编码规则。按插件契约注册后，`cli.cjs catalog` 与 `cli.cjs diagnose` 会自动同步，无需手动维护节点清单文档；若引入全新的通用编排范式，同步检查 `skills/bp-blueprint-author/SKILL.md` 与 `docs/AI_AUTHORING.md`。
- 优先使用 `T`、`T[]`、`Any` 等泛型引脚避免按数据类型复制同类节点；与另一个插件协作时，通过显式的引脚类型、资源引用或服务合同。给媒体、API 或本地运行时新增接入时，先确定需要注入哪些宿主能力与产物契约。
