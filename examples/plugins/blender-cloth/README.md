# Blender 无头布料与头发物理模拟扩展 (`blender-cloth`)

脱离 Unity / UE 游戏引擎，通过本机无头 Blender CLI（`blender --background --factory-startup`）在 BP Studio 蓝图内自动完成：

1. **导入绑骨 3D 角色**（支持 Tripo 3.1 / 开源 TRELLIS.2 + Mixamo 自动绑骨 `.glb`，兼容多部件拆件模型与单网格整模）。
2. **可选 Mixamo 外部动作重定向**：导入 `.fbx / .glb / .bvh` 动作并兼容 `mixamorig:` 命名与 Q 版身高比例。
3. **自动骨骼胶囊碰撞体**：直接根据 Mixamo 骨骼在头、胸、肩、胯、左右大腿与小腿挂胶囊碰撞体，防止裙摆与头发穿模。
4. **布料 / 头发物理模拟**：支持 `silk`（丝绸飘带）、`cotton`（棉布裙摆）、`chibi_flared`（Q 版蓬蓬裙/厚毛边）、`leather`（硬挺披风）四种预设与预热帧。
5. **实时材质增强**：针对头发、布料部件自动配置 glTF 2.0 兼容的 `Sheen`（布料丝绒）与 `Anisotropic`（头发高光）Principled BSDF 参数。
6. **烘焙回 `.glb`**：支持 **形态键烘焙（`shape_keys`）**（带逆蒙皮增量，同时保留骨骼与真实布料褶皱）及 **次级物理骨骼烘焙（`bones`）**，输出可直接接入 `model3d.preview` 和 `spine.export-from-3d`。

## 环境要求

- 本机安装免费开源的 **Blender 3.6 LTS / 4.x**（推荐 4.2 LTS 或 4.3+，下载地址：https://www.blender.org/download/）。
- 如未加入系统 `PATH`，在 BP Studio「工具 → Agent / 服务 → 扩展插件 → Blender 无头布料与头发物理模拟」设置里填入 `blender.exe` 路径，并点击「检测本地 Blender」。

从仓库根目录运行 `bp verify-plugin examples/plugins/blender-cloth` 验证插件握手。此扩展使用 Node.js 加载，并在执行 `blender.cloth-sim` 时调用本机 Blender。桌面安装步骤见 [插件规范](../../../docs/PLUGINS.md)。
