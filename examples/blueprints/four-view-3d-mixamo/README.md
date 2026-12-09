# 四视图生成 3D + 全开源 Mixamo 自动绑骨 + 蓝图内动作浏览

本目录提供一套完整的 **BP Studio 原生蓝图（`.bp.js`）**、配套 **官方 Comfy Cloud API 工作流模板（全开源模型）** 以及 **开箱即用的 Mixamo 动作预览演示资源**。

---

## 一、文件清单

- [`four-view-3d-tripo-mixamo.bp.js`](four-view-3d-tripo-mixamo.bp.js)：Comfy Cloud 官方 **Tripo 3.1 四视图一体建模 + Mixamo 自动绑骨** + 蓝图内 3D 动作、武器挂件、实时布料/头发物理与卡通描边浏览工作流。
- [`image-to-3d-weapon-tripo.bp.js`](image-to-3d-weapon-tripo.bp.js)：Comfy Cloud 官方 **Tripo 3.1 单图生成静态 3D 武器（`.glb`，不绑骨）** 并直接挂载到角色右手上做实时挥刀动作预览与清单保存。
- [`render-3d-to-spine.bp.js`](render-3d-to-spine.bp.js)：3D 绑骨模型（支持可选左右手 3D 武器挂件）+ Mixamo 动作离屏渲染为标准 **2D 扁平描边 Spine 4.1 资源**（`.json` + `.atlas` + `.png`），支持 2×超采样锐化、4 种 2D 描边模式、自动导出 2D 手部/武器挂点骨骼（`socket_*`）与一键 `Additive` 光效/法阵/刀光/浮空法器预设。
- [`ai-auto-weapon-vfx-spine.bp.js`](ai-auto-weapon-vfx-spine.bp.js)：**AI 全自动导演蓝图**——默认已挂载右手 3D 武士刀（`demo-assets/weapons/anime-katana.glb`，正握角 `-85,0,0`），只需填写一句话角色与武器/特效设定，由 `ai.agent` 自动筛选 Mixamo 动作、编排事件关键帧与 Spine `Additive` 特效 JSON，直接渲染合成完整的带特效 Spine 4.1 成品并实时预览。
- [`dual-agent-model-review.bp.js`](dual-agent-model-review.bp.js)：**双 Agent 互审与迭代精修蓝图**——内置一套刻意不完善的初版渲染/武器/动作/特效草案与 5 项完美验收标准，针对你最新生成的 3D 绑骨模型（`output/purple_lotus_rigged.glb`），循环执行「真实离屏渲染 → Agent B 视觉质检挑刺打分 → Agent A 反审 B 的意见并落地修订 → 下轮实渲复核」，双 Agent 均保留跨轮多轮对话记忆，达标（≥92 分且 0 阻断缺陷）自动提前收敛并高清导出 512px Spine 4.1。
- `demo-assets/weapons/`：内置两把二次元比例 3D 刀武器模型，开箱即挂（右手刀剑正握推荐 `propGrip: "bottom"`、`propRotation: "-85,0,0"`、`propScale: 0.72`）：
  - `anime-katana.glb`：绯金曲刃武士刀 / 太刀；
  - `fantasy-blade.glb`：苍炎翼护手幻想宽刃大刀。
- [`video-to-3d-motion.bp.js`](video-to-3d-motion.bp.js)：本地人物视频（`.mp4/.webm/.mov`）离线提取全身 3D 动作并导出通用 Mixamo `.bvh`，直接在画布 3D 视口中映射播放、核查并保存提取报告。
- `mixamo-animations/`：存放 Mixamo 动作文件（`.fbx` / `.glb` / `.bvh`），自动识别为动作列表。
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
