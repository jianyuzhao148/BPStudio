# ComfyUI 工作流外部扩展（独立解耦范例）

本目录演示如何将 ComfyUI 工作流（本地 GPU / 官方 Comfy Cloud v2 / 自定义云端端点）作为独立的外部扩展包维护在 BP Studio 核心之外：

- **节点 ID**：`comfy.workflow`（脚本别名 `bp.comfy`）
- **文件导入**：拖入 ComfyUI API Format / Editor Format 工作流 `.json` 自动识别并创建节点
- **子图与参数绑定**：通过 `inspect(config)` 暴露内部子图并在画布中绑定输入引脚（支持 `Image` 图片与 `File` 3D 模型如 `.glb`/`.fbx` 上传）
- **多形态输出**：支持收集生成图片（`image` / `images`）以及 3D 模型与通用文件产物（`file` / `files` / `outputs`，如 `.glb`、`.fbx`、`.obj`），产出 3D 模型时自动提供画布内 3D 预览
- **独立配置与加密密钥**：在「工具 → Agent / 服务 → 扩展插件」中填写本地地址、云端地址与 API Key（经系统密钥链加密保存），并支持一键测试连接

## 校验与安装

```bash
# 校验外部扩展契约与安全红线
npm run plugin:verify -- examples/plugins/comfy-workflow

# 通过 CLI 加载本扩展
npm run cli -- catalog --plugin-dir examples/plugins
```

桌面端：点击「工具 → Agent / 服务 → 扩展插件 → 打开插件目录」，将本目录复制到插件目录后重新扫描并信任启用即可。
