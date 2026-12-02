# 编辑器界面

- 源码按职责拆分为 `renderer/src/` 下的模块，通过 `npm run renderer:build` 生成 `renderer/studio.js`，供桌面与 Web 共同加载。
- 画布和属性表单直接消费共享的 `window.blueprintPorts` 与注册目录声明，不在界面中硬编码特定业务插件的宿主方法。
- 文件操作、子图检视、服务设置、草稿持久化、运行与取消统一通过 `window.blueprint`。保持 Web 和桌面两套宿主返回的数据结构兼容。
- 每个标签持有自己的图、撤销栈、运行轨迹、流向状态和保存状态。变更后运行 `npm run web:build` 并在 Web 浏览器测试真实入口与边界状态。
