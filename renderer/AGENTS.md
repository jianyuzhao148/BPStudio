# 编辑器界面

- 源码按职责拆分为 `renderer/src/` 下的模块，经 `npm run renderer:build` 输出 `renderer/studio.js` 供桌面与 Web 共同加载。单文件上限 **900 行**（由 `test/architecture.test.cjs` 机械校验），新增较大交互或视图时优先新建同目录子模块而非回填巨石文件。
- 核心模块职责地图（修改前按职责落位，勿跨界堆砌）：
  - 画布：`canvas-render.js`（视口变换、节点/连线/注释渲染与聚焦）、`canvas-actions.js`（连线规划、上下文/引脚菜单、节点增删、剪贴板、折叠子图、行内重命名）、`canvas.js`（指针拖拽、框选、边缘平移与事件装配）。
  - 属性与库：`inspector-fields.js`（节点/变量/子蓝图签名表单 HTML 渲染）、`inspector.js`（节点库、列表切换、事件委托与配置同步）。
  - 弹窗：`subgraph-dialog.js`（子图 SVG 检视与参数绑定）、`settings-renderers.js`（各设置页签纯渲染，含「安全策略」）、`dialogs.js`（设置弹窗事件编排与关闭确认）。
  - 白盒与运行：`trace-view.js`（增量 DOM 进度面板与宽屏白盒透视弹窗）、`runtime.js`（运行态、Pin 锁定、断点核查与缓存持久化）。
- 画布和属性表单直接消费共享的 `window.blueprintPorts` 与注册目录声明，不在界面中硬编码特定业务插件的宿主方法。
- **防排版偏移与交互抖动**：高频节点进度/轨迹刷新必须使用增量 DOM 补丁（保留滚动与折叠状态），不要整块重建 `#node-progress-panel`；改动 `.canvas-bar`、`.canvas-bottom`、`.settings-tabs` 等浮动/绝对定位 DOM 结构时，必须同步检查 `renderer/studio.css` 并在真实 Web 浏览器实测。
- 文件操作、子图检视、服务设置、草稿持久化、运行缓存、运行与取消统一通过 `window.blueprint`。保持 Web 和桌面两套宿主返回的数据结构兼容。变更后运行 `npm run web:build` 并在 Web 浏览器测试真实入口与边界状态。
