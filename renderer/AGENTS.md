# 编辑器界面

- 源码按职责拆分为 `renderer/src/` 下的模块，`npm run renderer:build` 生成 `renderer/studio.js`，`npm run tauri:frontend` 构建包含桥接脚本和沙箱页面的 `tauri-dist/`，供桌面端与 `bp serve` 加载。单文件上限 **900 行**，新增较大交互或视图时优先新建同目录子模块而非回填巨石文件。
- 核心模块职责地图（修改前按职责落位，勿跨界堆砌；`package.json` 声明 ESM 模块模式供构建与桥接测试复用）：
  - 入口与状态：`main.js`（启动挂载、快捷键与顶栏菜单绑定）、`state.js`（多标签文档状态、选择集、撤销栈、运行缓存与 Pin 管理）、`tabs.js`（多标签切换、右键菜单、保存/关闭与窗口退出编排）、`external-sync.js`（本地 `.bp` 外部修改实时重载、脏编辑冲突/删档/语法错误横幅与运行结束后延迟同步）、`file-drop.js`（画布文件拖放匹配与自动导入编排）、`subgraphs.js`（子蓝图创建、折叠与递归环检测）、`icons.js`（SVG 图标、安全转义、贝塞尔连线与通用格式化）、`app-menu.js`（可访问应用菜单栏）、`docks.js`（面板拖拽分割与剪贴板复制）。
  - 画布与预览：`audit.js`（展示 Rust 返回的风险分级和来源、传递上下游依赖计算、审阅视图引脚折叠、纯字面量内联折叠与可选「自动隐藏引线」同向 `Exec+Data` 管道合并，默认关闭）、`graph-view.js`（主图/子图视图投影与切换辅助）、`canvas-render.js`（视口变换、节点/连线/注释渲染与聚焦）、`canvas-actions.js`（连线规划、上下文/引脚菜单、节点增删、剪贴板、折叠子图、行内重命名）、`canvas.js`（指针拖拽、悬停传递依赖聚焦、框选、边缘平移与事件装配）、`node-content.js`（画布内联控件、图片/产出预览挂载与生命周期回收）、`node-fields.js`（节点动态可见字段解析与控件读值）、`preview-host.js`（受控 `sandbox-html` / `kv` / `table` 通用预览与插件预览容器）、`plugin-frame.js` 和 `plugin-sandbox.js`（隔离加载插件模块）、`frame-worker.js`（独立离屏计算服务入口）。
  - 属性与库：`inspector-fields.js`（节点/变量/子蓝图签名表单 HTML 渲染与动态引脚类型选择）、`inspector.js`（节点库、列表切换、事件委托与配置同步）。
  - 源码与弹窗：`script-view.js`（画布右侧非阻塞 `.bp` 源码抽屉、基于 `lineMap` 的精准双向高亮、点击代码行聚焦画布节点与 `@bp-meta` 切换）、`subgraph-dialog.js`（子图 SVG 检视与参数绑定）、`plugin-profiles.js`（插件多账号/多配置项编辑器渲染与交互）、`settings-renderers.js`（各设置页签纯渲染，含「安全策略」）、`dialogs.js`（设置弹窗事件编排与关闭确认）。
  - 白盒与运行：`trace-view.js`（增量 DOM 进度面板、统一 Diff 着色与宽屏白盒透视弹窗）、`child-runs.js`（子蓝图/外部蓝图嵌套调用树与只读下钻视图）、`run-instances.js`（单标签多并发运行实例切换与状态管理）、`runtime.js`（运行态、Pin 锁定、断点核查与缓存持久化）。
  - 总览看板：`dashboard.js`（固定首位「看板」Tab：正在执行 / 正在监听 / 正在定时三分区、SVG 微缩蓝图缩略图、Audit-First 风险徽章与边缘流光状态同步）。
- 画布和属性表单通过 `window.blueprint` 获取 Rust 返回的节点风险、看板摘要、引脚、连线规划、兼容引脚和自动布局。表现层负责采集拖拽目标与节点尺寸、应用编辑结果和刷新显示。
- **防排版偏移与交互抖动**：高频节点进度/轨迹刷新必须使用增量 DOM 补丁（保留滚动与折叠状态），不要整块重建 `#node-progress-panel`；改动 `.canvas-bar`、`.canvas-bottom`、`.settings-tabs` 等浮动/绝对定位 DOM 结构时，必须同步检查 `renderer/studio.css` 并在真实 Web 浏览器实测。
- 文件操作、子图检视、服务设置、草稿持久化、运行缓存、运行与取消统一通过 `window.blueprint`。变更后按[根目录验证优先级](../AGENTS.md#ai-自动化验证优先级)构建前端，优先在 Web 端测试真实入口与边界状态。涉及浏览器调试传输时，另用本次构建的 CLI 运行 `npm run ui:verify`（通过 `BP_VERIFY_BINARY` 指定可执行文件路径）。
