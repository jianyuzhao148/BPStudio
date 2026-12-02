# 蓝图工坊（BPStudio）

蓝图工坊是一套参考 Unreal Engine 蓝图交互、面向通用自动化的可视化编程工具，提供跨平台 Electron 桌面应用与同源 Web 静态版，核心执行引擎也可通过 Node.js CLI 调用。

## 启动和打包

安装 Node.js 22 或以上版本，在项目目录（本机为 `F:\BPStudio`）运行：

```sh
npm ci
npm start
npm test
npm run renderer:build
npm run web:build
npm run web:serve
npm run package
npm run cli -- examples/screenshot.blueprint.json
```

`npm run package` 为当前操作系统与架构构建可分发目录，产物位于 `release/`。`npm run web:build` 先构建 `renderer/studio.js`，再输出可部署静态站点到 `web-dist/`。

## 核心能力

- **蓝图画布与流向反馈**：拖动引脚建线与改接、引脚容量与泛型类型推导（`T` / `T[]` / `Any`），运行时同时展示连线执行脉冲、数据流向预览标签与节点内部步骤进度，并可在进度面板按循环迭代次序回看执行轨迹与输出预览。
- **蓝图变量**：支持文本、数值、布尔、图片、文件、记录、列表、XML 与 JSON 变量，拖入画布创建「取值」「赋值」节点，每次运行从保存的默认值初始化。
- **基础节点与混合导入**：覆盖文本、图片、JSON、XML、Excel（`.xlsx` / `.xlsm`）的读写操作与二元运算、数值比较、条件分支、通用 `ForEach` / `Break` 流程控制。支持一次拖入多个文件：蓝图打开为标签、资源在落点生成节点并支持一次撤销、单文件出错独立提示。
- **多标签与持久化**：各标签独立维护文件位置、工作目录、撤销栈与修改状态。桌面版支持原子写入、外部改动检测、磁盘草稿持久化与关闭未保存窗口拦截；Web 版使用 IndexedDB 缓存草稿并支持下载导出。
- **CodexAgent 与 Comfy 工作流**：支持在顶部「服务设置」配置 CodexAgent API、本地 GPU ComfyUI 地址与 Comfy Cloud 地址（桌面版通过系统密钥链加密保存密钥，也支持 `OPENAI_API_KEY` / `COMFY_CLOUD_API_KEY` 环境变量）。导入 Comfy 工作流（拖入、导入文件或属性面板导入 JSON）后可在可缩放平移的子图弹窗中点击内部节点，一键将内部参数绑定为外层输入引脚。

## 模块边界

项目维护入口是 [AGENTS.md](AGENTS.md)，完整架构与依赖约束见 [架构说明](docs/ARCHITECTURE.md)，静态边界检查已纳入 `npm test`（`test/architecture.test.cjs`）。
