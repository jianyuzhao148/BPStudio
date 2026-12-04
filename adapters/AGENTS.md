# 共享格式适配器

- `adapters/` 负责跨端通用的数据格式编解码（如 Excel 读写、XML 解析与序列化），供 `host/services.cjs` 与 `web/worker.js` 共同复用。
- **严格可移植边界**：仅允许依赖 `adapters/`、`sdk/` 以及白名单内的可移植第三方格式库（当前为 `exceljs`、`fast-xml-parser`，受 `test/architecture.test.cjs` 校验），严禁导入 `node:*`、`fs` 或任何宿主模块。
- 单文件上限 **950 行**；新增格式读写能力需同时验证桌面/Node 与浏览器 Worker 两条路径。
