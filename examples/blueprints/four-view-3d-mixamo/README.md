# 四视图生成 3D + 全开源 Mixamo 自动绑骨 + 蓝图内动作浏览

本目录提供一套完整的 **BP Studio 原生蓝图（`.bp.js`）**、配套 **官方 Comfy Cloud API 工作流模板（全开源模型）** 以及 **开箱即用的 Mixamo 动作预览演示资源**。

---

## 一、文件清单

- [`four-view-3d-mixamo.bp.js`](four-view-3d-mixamo.bp.js)：主生产蓝图（4 视图输入 → 官方 Comfy Cloud 原生开源 `Pixal3D + TRELLIS.2` 四视图自动抠图 + 可选 PBR 建模贴图 → 人工核查闸门 → 本地全开源 `model3d.autorig` 自动拟合 Mixamo 22 骨骼与蒙皮权重 → 扫描 `mixamo-animations/` 动作库 → 蓝图画布内实时切换 Mixamo 动作 360° 浏览 → 输出清单）。
- [`four-view-3d-tripo-mixamo.bp.js`](four-view-3d-tripo-mixamo.bp.js)：Comfy Cloud 官方 Tripo 3.1 四视图建模 + Tripo 自动绑骨（Mixamo）+ 蓝图内 3D 动作浏览工作流。
- [`render-3d-to-spine.bp.js`](render-3d-to-spine.bp.js)：3D 绑骨模型 + Mixamo 动作离屏渲染为标准 **Spine 4.1 资源**（`.json` + `.atlas` + `.png`），支持自定义每个动作导出后的 **Spine 动作名** 与 **自定义事件关键帧**（`time`/`progress`/`frame` + `int`/`float`/`string`），并在画布内实时预览精灵序列与事件触发。
- [`preview-mixamo-demo.bp.js`](preview-mixamo-demo.bp.js)：零 API Key 离线体验蓝图，直接加载 `demo-assets/` 中的 Mixamo 标准绑骨角色与 4 套示例动作（`Idle` / `Walk` / `Wave` / `Jump`）。
- `mixamo-animations/`：已内置 4 套开箱即用的 Mixamo 示例动作（`Idle.glb` / `Walk.glb` / `Wave.glb` / `Jump.glb`），可随时把从 Mixamo.com 下载的 `.fbx`（Without Skin）扔进此目录自动识别。
- `workflows/`（标准 ComfyUI API Format JSON，可在蓝图节点「查看子图」中一键替换导入）：
  - `01-pixal3d-4view-pbr-api.json`：**默认内嵌**，100% 官方 Comfy Cloud 原生核心节点 + 全开源模型（`BiRefNet` + `DINOv3` + `Pixal3D Multi-View` + `TRELLIS.2` PBR），零第三方自定义节点，标准版官方 Comfy Cloud 开箱即跑；
  - `01-hunyuan3d-2mv-native-api.json`：纯 ComfyUI 原生核心节点 `Hunyuan3D-2.0 MV` 四视图白模工作流（`hunyuan3d-dit-v2-mv_fp16.safetensors`）；
  - `01-hunyuan3d-2mv-paint-api.json` / `02-unirig-mia-mixamo-api.json`：供自建本地 GPU 或 Comfy Cloud Custom Builds 安装 `ComfyUI-Hunyuan3DWrapper` / `ComfyUI-UniRig` 后使用的可选工作流。

---

## 二、快速上手步骤

### 第 1 步：在 BP Studio 启用两个外部扩展

1. 打开 BP Studio 桌面版 → 顶部菜单 **「工具 → 扩展插件 → 打开插件目录」**；
2. 将仓库中的两个扩展目录复制进去：
   - `examples/plugins/comfy-workflow`（支持 Comfy Cloud v2 3D 模型上传与 `.glb/.fbx` 拉取）
   - `examples/plugins/model3d-viewer`（提供蓝图内 WebGL 3D 与 Mixamo 动作浏览器）
3. 点击「重新扫描」并信任启用上述两个扩展；
4. 在 **「工具 → Agent / 服务 → 扩展插件 → ComfyUI 工作流扩展」** 中填入你的官方 **Comfy Cloud API Key**，点「测试云端」确认认证通过（地址留空默认即官方 `https://cloud.comfy.org`）。

### 第 2 步：官方 Comfy Cloud 环境准备（全开源模型）

主蓝图默认采用 **方案 A（全开源）**，在官方 Comfy Cloud 的 **Custom Builds** 中配置以下两个开源节点包与权重即可：

| 用途 | 开源自定义节点包 | 开源模型权重 | 协议提示 |
|---|---|---|---|
| 四视图几何 + PBR 贴图 | `kijai/ComfyUI-Hunyuan3DWrapper` | `hunyuan3d-dit-v2-mv-fp16.safetensors` + `tencent/Hunyuan3D-2` (`hunyuan3d-paint-v2-0-turbo`) | 腾讯 Hunyuan3D 社区开源协议（<100万 MAU 免费商用；不含 EU/UK/KR） |
| 自动绑骨（直出 Mixamo 骨骼） | `PozzettiAndrea/ComfyUI-UniRig` | 内置自动拉取 **Make-It-Animatable (MIA)** 权重与无头 Blender | GPL-3.0 封装 + CVPR 2025 开源权重 |

> **零自定义节点快速验证**：如果你暂时只想先在标准版 Comfy Cloud 跑四视图白模，点击主蓝图第 1 个 Comfy 节点的 **「工作流 → 导入」**，直接换成 `workflows/01-hunyuan3d-2mv-native-api.json` 并重新绑定 4 个 `LoadImage` 引脚即可。
> **若你的 Custom Build 节点名/参数版本略有差异**：在 Comfy Cloud 网页端搭好/打开工作流后导出 **API Format JSON**，在 BP Studio 节点里一键替换导入并在「查看子图」点击绑定输入引脚即可无缝衔接。

### 第 3 步：准备四视图输入

将工作目录指向你的项目文件夹（或本目录），在 `views/` 下放入 4 张角色正交四视图（建议透明背景 PNG，角色为 **A-Pose 或 T-Pose**，比例居中对齐）：

```text
views/
├── front.png   # 正面
├── back.png    # 背面
├── left.png    # 左侧面
└── right.png   # 右侧面
```

---

## 三、Mixamo 免费动作下载与组织清单（无需烘焙）

本方案采用**蓝图内客户端实时骨骼驱动与重定向**，无需把所有动作烘焙进同一个 `.glb` 文件：

1. 访问 [Adobe Mixamo](https://www.mixamo.com/)（免费账号即可下载全部官方动作库）；
2. 在左侧随便选中任意人形角色（如 `Y Bot` / `X Bot`）后，切换到 **Animations** 标签搜索动作；
3. 点击 **Download** 时按以下统一参数导出：
   - **Format**：`FBX Binary (.fbx)`
   - **Skin**：**`Without Skin`**（强烈推荐！体积仅几百 KB，纯骨骼动画轨）
   - **Frames per Second**：`30`
   - **Keyframe Reduction**：`none`
   - 若动作是位移类（如 Walk / Run），建议勾选 **`In Place`**（原地循环，浏览时角色不会跑出视野）。
4. 将下载好的 `.fbx` 文件放进工作目录下的 `mixamo-animations/` 文件夹，按直观中文或英文命名即可（文件名会自动成为蓝图下拉框里的动作名）：

```text
mixamo-animations/
├── Idle.fbx            # 待机呼吸（搜索: Breathing Idle / Happy Idle）
├── Walk.fbx            # 原地行走（搜索: Walking，勾选 In Place）
├── Run.fbx             # 原地奔跑（搜索: Running，勾选 In Place）
├── Jump.fbx            # 跳跃（搜索: Jump）
├── Wave.fbx            # 挥手打招呼（搜索: Waving）
├── Attack_Slash.fbx    # 挥砍攻击（搜索: Sword And Shield Slash）
└── Dance.fbx           # 舞蹈测试（搜索: Hip Hop Dancing，检验蒙皮极限变形）
```

> **也支持 `.glb` / `.bvh` 动作文件**：任何带 Mixamo / 标准人形骨骼命名的动画文件放入该目录都会被自动识别。

---

## 四、蓝图内浏览与「零算力换动作」工作流技巧

1. **画布内直接交互**：运行结束后，「蓝图内 3D 与 Mixamo 动作浏览」节点卡片会直接显示 WebGL 3D 视口：
   - **鼠标左键拖动**：360° 旋转视角；**滚轮**：缩放；**右键拖动**：平移（不会误触拖动蓝图节点）；
   - **顶部动作栏**：点击 `◀` / `▶` 或下拉框即可秒切 `mixamo-animations/` 里的所有 Mixamo 动作；
   - **绑定模式切换**：默认 `自动匹配`（MIA 输出的 Mixamo 骨骼自动直连并按髋部高度归一化位移；非 Mixamo 骨骼自动切换 `姿态重定向`），也可手动一键切换 `Mixamo 直连` / `姿态重定向` 对比效果；
   - **调试与宽屏**：支持时间轴拖动、0.25x–2x 倍速、循环开关、显示/隐藏骨骼（`SkeletonHelper`）、线框切换，点击右上角 **「放大」** 可在宽屏弹窗里全尺寸检视。
2. **用「锁定输出（Pin）」省云端算力**：
   - 第 1 步建模满意后，选中「四视图生成带贴图 3D」节点 → 右侧「执行进度」点击 **「锁定输出」**；
   - 第 2 步绑骨满意后，同样锁定「自动绑骨」节点；
   - 之后你随时往 `mixamo-animations/` 扔进新的 Mixamo `.fbx` 动作，直接点击运行蓝图，上游两个 Comfy Cloud 节点全部跳过复用缓存，**0 秒、0 算力**刷新所有新动作到蓝图浏览器！
