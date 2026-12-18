# 2D 瓦片地图双蓝图生产套件（轻盈二次元奇幻 · 64×64 Dual-Grid · 双预设）

按正规游戏公司「**瓦片资产线与关卡地图线解耦、逻辑数据与视觉表现分离**」的工业标准打造的两套 BP Studio 蓝图，**零改动 `bp-core`**，仅依赖现有 [`comfy-workflow`](../../plugins/comfy-workflow/README.md) 外部插件与 **Python 3 + Pillow + NumPy**（无需预装任何外部地图软件即可直接跑通编译与 1:1 视觉 QA）。

| 蓝图 | 职责 | 回归测试套件 |
| :--- | :--- | :--- |
| [`tileset-factory.bp`](tileset-factory.bp) | **资产线（低频）**：规格拆解 → 灰盒占位 + 风格锚点 → 门禁 A → ComfyUI（本地/云端）批量生成无缝丝滑地表、3/4 平顶岩柱与纯底道具、**`idle`/`depleted` 两态可交互物**（含 BiRefNet 抠图与回退）→ 宽羽化 16 块 Dual-Grid 合成 + 2 px Extrude → ~1.1 px 同色相细线与柔影 → **零 GPU 3 张通用 VFX 贴图** → 多模态 QA 闭环 → 门禁 B → 多引擎导出 + 分项目记忆 | [`tileset-factory.bp-test.json`](tileset-factory.bp-test.json) |
| [`level-map-pipeline.bp`](level-map-pipeline.bp) | **关卡线（高频）**：AI 语义起稿（自动导出 `.ldtk`/`.tmx`）或直接读取手刷 `.ldtk`/`.tmx`（支持 `bp.onGit` 监听提交）→ 可选经 `bp.callBlueprint` 自动补齐缺失生态资产 → 硬性关卡 Lint（BFS 连通性含全部可交互物 / 3–4 格路宽 / 实体 Schema）→ Dual-Grid 展开 + `cliff` 自动摆 3/4 岩柱 + 稀疏成簇撒道具 + 碰撞矩形合并 → 带薄雾/光晕/星芒的 3 张 QA 渲染 → 门禁 → 增量同步发布 | [`level-map-pipeline.bp-test.json`](level-map-pipeline.bp-test.json) |

---

## 1. 内置美术与几何硬契约

全部脚本、Skill 提示词、QA 标尺与导出器共享同一份契约（[`scripts/style_contract.py`](scripts/style_contract.py)）：

- **视角**：俯视 3/4（低俯角约 30°–35°，严格正交无透视变形、**严禁地平线与天空**）。地表母图强制严格 90° 顶视以保证任意方向无缝。
- **美术风格**：现代东亚精简 2D 二次元奇幻探索大地图——**轻盈、空灵、克制、雾感粉彩薄水粉/喷枪渐变**（**非 Q 版、非卡通粗描边、非像素风**；双线性采样、禁 Mipmap）。
- **内置双预设（`stylePreset`）**：
  - **`misty_violet`（冷调蓝紫迷雾 · 默认）**：草地 `#7A89C4` / 通路 `#A0A4D2` / 石板 `#9598BE` / 水体 `#6F99C2` / 台地 `#6E6782`；细线 `#463F57`（`1.1 px`）；柔影 `#3A3456`（`alpha=48`）；道具含 `mesa_pillar_01`、`glow_mushroom_01`、`crystal_fern_01`、`ether_coral_01`、`flat_stone_01`；交互物含 `iron_ore_01`、`fallen_log_01`、`ether_sprout_01`。
  - **`sunlit_meadow`（暖色柔雾晴日 · 同款轻盈非 Q 版）**：草地 `#96AE8F` / 通路 `#CFC4A8` / 石板 `#C2BDB2` / 水体 `#84B2BC` / 台地 `#8E847C`；细线 `#4B463F`（`1.1 px`）；柔影 `#3E3C34`（`alpha=46`）；道具含 `mesa_pillar_01`、`slender_cypress_01`、`meadow_reed_01`、`sun_crystal_01`、`flat_stone_01`；交互物含 `iron_ore_01`、`fallen_log_01`、`herb_bloom_01`。
- **图底分离与呼吸留白**：
  - **地表**：完全无描边、极丝滑低对比（`stdLum ≈ 0.01–0.085`），为 **60%–70% 空旷呼吸留白**服务；`cliff`（`intValue=4`）在关卡编译时自动叠加底部雾化融合的 3/4 平顶岩柱 `mesa_pillar_01` 构成立体边界。
  - **2D 道具**：统一约 `1.1 px` 同色相柔细描边 + 极淡同色相扁平椭圆接触阴影（纵横比 `0.36`）+ **全局统一雾化调色、底部 40% 环境遮蔽（AO）与顶部柔光提亮**（直接烘焙进导出的 PNG，让独立文生图素材融进同一层生态雾气）。
- **两态可交互物（`assets/interactables/`）与通用 VFX（`assets/fx/`）**：
  - 每个交互物默认生成 **`idle`（可采集/活跃）** 与 **`depleted`（已采集/平静空座，`0.58×` 高度）** 两张同视角精灵（可通过画布参数 `generateInteractables = off` 关闭），并在 `qa_03_scale_readability.png` 第 2 行并排对比。
  - [`scripts/gen_common_vfx.py`](scripts/gen_common_vfx.py) 零 GPU 生成 **4 张**白色 RGBA 可染色贴图：`fx_soft_glow.png`（128×128 Additive 光晕）、`fx_sparkle_star.png`（64×64 Additive 四角星芒）、`fx_mist_patch.png`（256×256 Alpha 薄雾片）、`fx_ground_stain.png`（256×128 Alpha 柔和地面暗斑贴花）。
  - 关卡 `LevelDraft` / `level-ir.json` 与导出产物统一携带 `interactables`（`Interactable` 实体 + 交互半径）与 `vfxAnchors`（`VfxAnchor` 锚点 + 颜色/半径/强度），Godot 4 自动分入 `GroundVfx` / `YSortProps` / `AboveVfx` 三层。
- **物理比例**：`64×64 px = 1 m`；道路宽 **3–4 格（192–256 px）**；人物/敌人为 6.5–7.5 头身真人比例（3D 烘焙 2D 多方向序列帧 `192×192 ~ 256×256`，视觉高 **2.5–3 格 = 160–192 px**，QA 默认标尺 `176 px`）。
- **宽羽化 16 块双网格（Dual-Grid）**：
  - 视觉网格相对逻辑网格偏移 **`(-32, -32) px`**，四角位掩码 `TL=1, TR=2, BL=4, BR=8`，输出 `4×4` 共 16 块 RGBA 透明过渡层并自动做 **`extrude = 2 px`（`margin = 2, spacing = 4`）** 打包。

---

## 2. 外部应用联动选择

默认同时输出 4 种格式（`targetEngines = ldtk,tiled,godot4,unity_meta`），**全部由 Python 纯文件生成，不装任何外部软件也能完整运行与审图**：

1. **LDtk（`.ldtk` 1.5.3 · 推荐手改）**：含 `IntGrid`、`Entities`、`Interactable`、`VfxAnchor` 与 `(-32, -32)` 偏移图层；支持手改后以 `sourceMode = external_file` 无损回读。
2. **Tiled（`.tsx` + `.tmx`）**：自带 `offsetx="-32" offsety="-32"`、合并碰撞层 `Collisions`、实体层 `Entities`（含交互物与特效锚点）。
3. **引擎直出骨架**：`godot4/`（`TileSet .tres`、`TileMapLayer .tscn` 含 `GroundVfx`/`YSortProps`/`AboveVfx`、`dual_grid_loader.gd`）与 `unity_meta/`（`DualGridImportManifest.json` 与 `DualGridLayerView.cs`）。

---

## 3. ComfyUI（本地 / 云端）配置与工作流

1. 在 BP Studio 桌面端安装并启用 [`examples/plugins/comfy-workflow`](../../plugins/comfy-workflow/README.md)，填写 `localUrl`（默认 `http://127.0.0.1:8188`）或 `cloudUrl` / `cloudApiKey`。
2. 在 `tileset-factory.bp` 左侧参数面板中：
   - `stylePreset` 默认 **`misty_violet`**（改为 `sunlit_meadow` 即可切至暖色柔雾非 Q 版；`brief` 留空会自动填入对应预设描述）。
   - `artSource` 默认 **`comfy_cloud`**（可切 `comfy_local` / `existing_dir` / 离线 `procedural_only`）。
   - `ckptName` 默认 **`flux1-dev-fp8.safetensors`**（`EmptySD3LatentImage` + `FluxGuidance=3.5` + `cfg=1.0`，纯原生 FLUX.1 Dev，无需 Redux/IP-Adapter 节点）。
   - `useBiRefNet` 默认 **`on`**（原生 `LoadBackgroundRemovalModel` → `RemoveBackground` → `InvertMask` → `JoinImageWithAlpha`，已包裹 `try/catch`，缺失模型时自动回退至原图 + Python 抠底）。
   - `generateInteractables` 默认 **`on`**（为 3 件交互物各生成 `idle` 与 `depleted` 两态；设 `off` 跳过）。
   - `skipExisting` 默认 **`on`**（断点续跑：自动跳过 `02_raw/` 中已有有效 `rec_*.json` 的地表/道具/交互物，不重复扣费）。
   - `forceRegenIds` 默认留空（配合 `skipExisting = on` 精准重跑单项或整类，逗号分隔，例如 `grass,dirt_road,water,cliff`、`mesa_pillar_01`、`iron_ore_01:idle`、`terrains`、`props` 或 `all`）。
3. 独立工作流模板位于 [`workflows/`](workflows/)：`style_anchor_api.json`、`terrain_master_api.json`、`prop_isolated_api.json`、`prop_birefnet_matting_api.json` 及备用 `sdxl_checkpoint_backup_api.json`。

---

## 4. 诊断、排版与零成本回归测试

在 BP Studio 仓库根目录执行（如已安装全局 `bp`，可去掉 `target\debug\` 前缀）：

```sh
# 1. 严格静态诊断（零错误、零告警）
bp diagnose examples/blueprints/tilemap-2d-studio/tileset-factory.bp --plugin-dir examples/plugins --no-default-plugins --strict --json
bp diagnose examples/blueprints/tilemap-2d-studio/level-map-pipeline.bp --plugin-dir examples/plugins --no-default-plugins --strict --json

# 2. 自动排版主图与全部子图
bp layout examples/blueprints/tilemap-2d-studio/tileset-factory.bp --plugin-dir examples/plugins --no-default-plugins --write
bp layout examples/blueprints/tilemap-2d-studio/level-map-pipeline.bp --plugin-dir examples/plugins --no-default-plugins --write

# 3. 零成本 Mock 多分支回归测试
bp test examples/blueprints/tilemap-2d-studio/tileset-factory.bp-test.json --no-default-plugins --json
bp test examples/blueprints/tilemap-2d-studio/level-map-pipeline.bp-test.json --no-default-plugins --json
```
