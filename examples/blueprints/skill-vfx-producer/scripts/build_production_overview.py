"""Deterministic interactive HTML Production Overview Dashboard generator.

Aggregates:
  - Executive Producer breakdown (materials, expanded motion prompts, 5-layer hierarchy, Unity/UE resource checklist)
  - Expert 1 (3D Model Rig + Wind-Force Cloth Physics) deliverables
  - Expert 2 (3D Aerial/Grounded Motion) deliverables
  - Expert 3 (Multi-Engine Layered VFX) deliverables, meshes & 8 semantic textures
  - Expert 4 (Scene Compositor) joint QA contact sheet, hero closeup, Unity/UE5/Godot scripts & 1-click preview launcher

Writes:
  - overview/index.html (self-contained dark-studio interactive dashboard)
  - overview/overview-summary.json (structured summary + canvas table preview payload)

Usage:
    python scripts/build_production_overview.py --config <overview-config.json>
"""

import argparse
import html
import json
import os


def esc(v):
    return html.escape(str(v if v is not None else ""), quote=True)


def rel_url(target_path, base_dir):
    if not target_path:
        return ""
    norm = str(target_path).replace("\\", "/")
    if norm.startswith(("http://", "https://", "data:", "file://")):
        return norm
    try:
        abs_base = os.path.abspath(base_dir)
        if os.path.isabs(target_path) and os.path.exists(target_path):
            return os.path.relpath(os.path.abspath(target_path), abs_base).replace("\\", "/")
        cwd = os.getcwd()
        bp_root = os.path.abspath(os.path.join(cwd, ".."))
        for root in (
            cwd,
            os.path.join(bp_root, "skill-scene-compositor"),
            os.path.join(bp_root, "blender-multi-agent-3d"),
            os.path.join(bp_root, "blender-3d-motion-studio"),
            os.path.join(bp_root, "multi-engine-vfx-studio"),
        ):
            cand = os.path.abspath(os.path.join(root, target_path))
            if os.path.exists(cand):
                return os.path.relpath(cand, abs_base).replace("\\", "/")
        abs_target = os.path.abspath(target_path)
        return os.path.relpath(abs_target, abs_base).replace("\\", "/")
    except ValueError:
        return norm


def build_html(payload, out_dir):
    plan = payload.get("productionPlan") or {}
    contract = payload.get("sceneContract") or {}
    char_res = payload.get("characterTrack") or {}
    vfx_res = payload.get("vfxTrack") or {}
    comp_res = payload.get("compositeResult") or {}

    skill_id = payload.get("skillId") or "skill_vfx_01"
    project_id = payload.get("projectId") or "proj_storm"
    rough_prompt = payload.get("roughPrompt") or ""
    target_engines = payload.get("targetEngines") or []
    breakdown_md = plan.get("breakdownMarkdown") or ""
    materials = plan.get("materialsTable") or []
    layers_plan = plan.get("vfxLayers") or []
    checklist = plan.get("resourceChecklist") or {}
    motion_prompt_zh = plan.get("motionPromptZh") or ""
    motion_prompt_en = plan.get("motionPromptEn") or ""
    key_focus = plan.get("keyVisualNotes") or ""

    vfx_runs = vfx_res.get("layers") or []
    comp_manifest = comp_res.get("compositeManifest") or {}
    comp_qa = comp_res.get("qaReport") or {}
    comp_scripts = comp_manifest.get("engineScripts") or {}
    launcher_bat = comp_res.get("launcherScriptPath") or comp_scripts.get("godotLauncherBat") or ""
    sheet_path = (comp_res.get("qaContactSheet") or {}).get("path") or comp_qa.get("contactSheetPath") or ""
    hero_path = (comp_res.get("qaHeroCloseup") or {}).get("path") or comp_qa.get("heroCloseupPath") or ""

    comp_score = comp_qa.get("score", 0)
    front_fade = comp_qa.get("frontFadeFactor") or (comp_manifest.get("readability") or {}).get("frontFadeFactor") or 0.38
    lev_h = (contract.get("character") or {}).get("levitationHeightM", 0.0)
    weapon_path = char_res.get("weaponModelPath") or ""
    weapon_delivery_row = (
        f'\n          <tr><td class="strong">武器道具模型 (.glb)</td><td><code>{esc(weapon_path)}</code></td></tr>'
        if weapon_path else ""
    )
    eye_r = (contract.get("vortex") or {}).get("eyeRadiusM", 1.15)
    core_count = sum(1 for l in layers_plan if l.get("isCore"))
    reuse_plan = plan.get("reusePlan") or {}
    char_reuse = reuse_plan.get("character") or {}
    reuse_banner = (
        f"角色复用策略：<strong>{esc(char_reuse.get('strategy', 'create'))}</strong>"
        + (f"（<code>{esc(char_reuse.get('sourcePath'))}</code>）" if char_reuse.get("sourcePath") else "")
        + (f" — {esc(char_reuse.get('reason'))}" if char_reuse.get("reason") else "")
        + (f" ｜ 特效策略：{esc(reuse_plan.get('vfxSummary'))}" if reuse_plan.get("vfxSummary") else "")
    ) if reuse_plan else ""

    rev_hist = payload.get("revisionHistory") or []
    rev_rows = "".join(
        f"<tr><td class='strong'>R{esc(r.get('round', i))}</td>"
        f"<td>{esc(r.get('feedback', ''))}</td>"
        f"<td><code>{esc(', '.join(r.get('targets') or []))}</code></td>"
        f"<td class='muted'>{esc('、'.join(r.get('preserved') or []))}</td>"
        f"<td>{esc(r.get('summary', ''))}</td></tr>"
        for i, r in enumerate(rev_hist, 1) if isinstance(r, dict)
    )
    rev_card_html = (
        f"""<div class="card" style="border-color:rgba(124,108,255,.55);">
          <h2>增量局部修订记录（共 {len(rev_hist)} 轮 · 未改动环节原封不动保留）</h2>
          <table>
            <thead><tr><th style="width:60px;">轮次</th><th>修改意见</th><th style="width:180px;">仅重跑目标</th><th>保持原样（跳过）</th><th>修订摘要</th></tr></thead>
            <tbody>{rev_rows}</tbody>
          </table>
        </div>"""
        if rev_rows else ""
    )

    mat_rows = "".join(
        f"<tr><td class='strong'>{esc(m.get('asset'))}</td><td>{esc(m.get('description'))}</td><td><span class='badge'>{esc(m.get('owner', 'VFX'))}</span></td></tr>"
        for m in materials
    ) or "<tr><td colspan='3' class='muted'>见完整策划说明书</td></tr>"

    layer_cards = []
    run_by_id = {str(r.get("id") or ""): r for r in vfx_runs if isinstance(r, dict)}
    for idx, lp in enumerate(layers_plan, 1):
        lid = str(lp.get("id") or f"layer_{idx}")
        rr = run_by_id.get(lid) or {}
        is_core = bool(lp.get("isCore"))
        st = rr.get("status") or "ready"
        badge_cls = "badge core" if is_core else "badge"
        st_cls = "pill ok" if st in ("delivered", "ready", "completed") else "pill warn"
        layer_cards.append(
            f"""<div class="card layer-card {'core-border' if is_core else ''}">
              <div class="card-head">
                <div><span class="layer-num">L{esc(lp.get('layerIndex', idx))}</span> <strong>{esc(lp.get('name', lid))}</strong></div>
                <div><span class="{badge_cls}">{'核心轮廓层' if is_core else '氛围/辅助层'}</span> <span class="{st_cls}">{esc(st)}</span></div>
              </div>
              <p class="desc">{esc(lp.get('brief', ''))}</p>
              <div class="meta-grid">
                <div><span>网格角色</span><code>{esc(lp.get('meshRole', 'all'))}</code></div>
                <div><span>前景透明系数</span><code>{esc(lp.get('frontFadeFactor', 0.38))}</code></div>
                <div><span>并发槽位</span><code>{esc(lp.get('stageSlot', lid))}</code></div>
                <div><span>语义贴图</span><code>{esc(lp.get('textureRolesCsv', '-'))}</code></div>
              </div>
            </div>"""
        )

    def list_items(arr):
        if not arr:
            return "<li class='muted'>暂无</li>"
        return "".join(f"<li>{esc(x)}</li>" for x in arr)

    sheet_img_html = (
        f'<img src="{esc(rel_url(sheet_path, out_dir))}" alt="Composite Multi-Angle Contact Sheet" class="preview-img" onerror="this.style.display=\'none\'">'
        if sheet_path else "<div class='img-placeholder'>运行 Godot 渲染后显示合体多视角拼图</div>"
    )
    hero_img_html = (
        f'<img src="{esc(rel_url(hero_path, out_dir))}" alt="Composite Hero Closeup" class="preview-img" onerror="this.style.display=\'none\'">'
        if hero_path else "<div class='img-placeholder'>运行 Godot 渲染后显示正面英雄特写</div>"
    )

    plan_json_pretty = json.dumps(payload, ensure_ascii=False, indent=2)

    return f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BP Studio 技能特效制作总览 · {esc(skill_id)}</title>
<style>
  :root {{
    --bg: #0b101b; --panel: #121a2b; --panel2: #172238; --border: #253452;
    --text: #e8f1ff; --muted: #8ea4c8; --accent: #4dd4ff; --accent2: #7c6cff;
    --ok: #3ad29f; --warn: #ffb84d;
  }}
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: radial-gradient(circle at top right, #162440 0%, var(--bg) 52%); color: var(--text); line-height: 1.55; }}
  header {{ padding: 22px 30px; border-bottom: 1px solid var(--border); background: rgba(11,16,27,0.88); position: sticky; top: 0; z-index: 10; backdrop-filter: blur(10px); display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 16px; }}
  h1 {{ margin: 0; font-size: 20px; letter-spacing: .3px; }}
  .sub {{ color: var(--muted); font-size: 13px; margin-top: 4px; }}
  .tabs {{ display: flex; gap: 8px; flex-wrap: wrap; }}
  .tab-btn {{ background: var(--panel); color: var(--muted); border: 1px solid var(--border); padding: 8px 14px; border-radius: 8px; cursor: pointer; font-size: 13px; transition: .15s; }}
  .tab-btn.active, .tab-btn:hover {{ background: linear-gradient(135deg, rgba(77,212,255,.18), rgba(124,108,255,.22)); color: #fff; border-color: var(--accent); }}
  main {{ max-width: 1360px; margin: 0 auto; padding: 24px 28px 64px; }}
  .tab-pane {{ display: none; }}
  .tab-pane.active {{ display: block; }}
  .kpi-row {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; margin-bottom: 22px; }}
  .kpi {{ background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }}
  .kpi .k-label {{ color: var(--muted); font-size: 12px; }}
  .kpi .k-val {{ font-size: 24px; font-weight: 700; margin-top: 4px; color: var(--accent); }}
  .kpi .k-sub {{ font-size: 12px; color: var(--muted); margin-top: 2px; }}
  .grid-2 {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 18px; margin-bottom: 20px; }}
  .grid-3 {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 16px; margin-bottom: 20px; }}
  .card {{ background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 18px 20px; margin-bottom: 16px; }}
  .core-border {{ border-color: rgba(77,212,255,.55); box-shadow: 0 0 0 1px rgba(77,212,255,.15) inset; }}
  .card h2, .card h3 {{ margin: 0 0 12px; font-size: 16px; }}
  .card-head {{ display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 8px; flex-wrap: wrap; }}
  .layer-num {{ display: inline-block; background: rgba(77,212,255,.18); color: var(--accent); border: 1px solid rgba(77,212,255,.45); border-radius: 6px; padding: 1px 7px; font-size: 12px; font-weight: 700; margin-right: 6px; }}
  .badge {{ font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--panel2); border: 1px solid var(--border); color: var(--muted); }}
  .badge.core {{ background: rgba(77,212,255,.15); color: var(--accent); border-color: rgba(77,212,255,.5); }}
  .pill {{ font-size: 11px; padding: 2px 8px; border-radius: 999px; font-weight: 600; }}
  .pill.ok {{ background: rgba(58,210,159,.18); color: var(--ok); }}
  .pill.warn {{ background: rgba(255,184,77,.18); color: var(--warn); }}
  table {{ width: 100%; border-collapse: collapse; font-size: 13px; }}
  th, td {{ text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }}
  th {{ color: var(--muted); font-weight: 600; background: rgba(255,255,255,.02); }}
  .strong {{ font-weight: 600; color: #fff; white-space: nowrap; }}
  .muted {{ color: var(--muted); }}
  .prompt-box {{ background: var(--panel2); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; font-size: 13px; white-space: pre-wrap; margin-bottom: 10px; }}
  .meta-grid {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; font-size: 12px; margin-top: 10px; }}
  .meta-grid span {{ display: block; color: var(--muted); font-size: 11px; }}
  code {{ font-family: Consolas, monospace; color: #b9dcff; background: rgba(255,255,255,.04); padding: 1px 5px; border-radius: 4px; word-break: break-all; }}
  .callout {{ border-left: 3px solid var(--accent); background: rgba(77,212,255,.08); padding: 12px 14px; border-radius: 0 8px 8px 0; font-size: 13px; }}
  .preview-img {{ width: 100%; border-radius: 8px; border: 1px solid var(--border); display: block; background: #070b12; }}
  .img-placeholder {{ padding: 48px 16px; text-align: center; border: 1px dashed var(--border); border-radius: 8px; color: var(--muted); font-size: 13px; }}
  ul {{ margin: 6px 0 0; padding-left: 18px; font-size: 13px; }}
  li {{ margin-bottom: 4px; }}
  pre.raw {{ background: #070b12; border: 1px solid var(--border); border-radius: 8px; padding: 14px; overflow: auto; max-height: 460px; font-size: 12px; color: #b9dcff; }}
  .btn {{ background: var(--accent); color: #05101d; border: none; border-radius: 7px; padding: 7px 12px; font-weight: 700; cursor: pointer; font-size: 12px; }}
  .btn:hover {{ opacity: .9; }}
</style>
</head>
<body>
<header>
  <div>
    <h1>BP Studio 技能特效全管线总览 · {esc(skill_id)}</h1>
    <div class="sub">项目 <code>{esc(project_id)}</code> · 目标引擎 <code>{esc(', '.join(target_engines))}</code> · 原始提示词：「{esc(rough_prompt)}」</div>
  </div>
  <nav class="tabs">
    <button class="tab-btn active" onclick="switchTab('overview', this)">1. 合体总览</button>
    <button class="tab-btn" onclick="switchTab('plan', this)">2. 总管拆解方案</button>
    <button class="tab-btn" onclick="switchTab('experts', this)">3. 四大专家产出</button>
    <button class="tab-btn" onclick="switchTab('delivery', this)">4. Unity / UE5 / Godot 交付</button>
  </nav>
</header>

<main>
  <section id="tab-overview" class="tab-pane active">
    <div class="kpi-row">
      <div class="kpi"><div class="k-label">合体视觉质检评分</div><div class="k-val">{esc(comp_score)} / 100</div><div class="k-sub">路由：{esc(comp_qa.get('route', 'pass'))}</div></div>
      <div class="kpi"><div class="k-label">特效层级数（核心层）</div><div class="k-val">{len(layers_plan)} 层（{core_count} 核心）</div><div class="k-sub">由内向外分层独立可控</div></div>
      <div class="kpi"><div class="k-label">前景特效透明衰减</div><div class="k-val">{esc(front_fade)}</div><div class="k-sub">≤0.45 保证人物清晰可见</div></div>
      <div class="kpi"><div class="k-label">角色高度 / 核心净空</div><div class="k-val">{esc(lev_h)}m / R={esc(eye_r)}m</div><div class="k-sub">角色与特效空间标尺一致</div></div>
    </div>

    <div class="callout" style="margin-bottom:18px;">
      <strong>关键视觉可读性提示：</strong>{esc(key_focus or '前景半透明特效层已降低透明度，确保角色面部与关键施法姿态清晰可读。')}
    </div>
    {f'<div class="callout" style="margin-bottom:18px;border-left-color:var(--ok);background:rgba(58,210,159,.08);"><strong>记忆检索与资产复用决策：</strong>{reuse_banner}</div>' if reuse_banner else ''}
    {rev_card_html}

    <div class="grid-2">
      <div class="card">
        <h2>合体多视角质检拼图（多视角 / 关键节拍）</h2>
        {sheet_img_html}
        <p class="sub" style="margin-top:8px;">文件：<code>{esc(sheet_path or '未生成')}</code></p>
      </div>
      <div class="card">
        <h2>正面英雄特写（核查人物姿态与前景透明度）</h2>
        {hero_img_html}
        <p class="sub" style="margin-top:8px;">实时 3D 合体舞台（按 <code>1-5</code> 独立开关 5 层特效、<code>C</code> 切机位、<code>Space</code> 重播）：</p>
        <div class="prompt-box" id="launcher-cmd">{esc(launcher_bat or '请先运行合体专家生成启动脚本')}</div>
        <button class="btn" onclick="copyText('launcher-cmd')">复制实时预览启动脚本路径</button>
      </div>
    </div>
  </section>

  <section id="tab-plan" class="tab-pane">
    <div class="card">
      <h2>一、需要生成的素材清单</h2>
      <table>
        <thead><tr><th style="width:160px;">素材</th><th>具体表现</th><th style="width:120px;">负责专家</th></tr></thead>
        <tbody>{mat_rows}</tbody>
      </table>
    </div>

    <div class="grid-2">
      <div class="card">
        <h2>二、人物动作生成提示词（中文专业扩写）</h2>
        <div class="prompt-box" id="prompt-zh">{esc(motion_prompt_zh)}</div>
        <button class="btn" onclick="copyText('prompt-zh')">复制中文动作提示词</button>
      </div>
      <div class="card">
        <h2>HY-Motion / 3D 动作英文提示词</h2>
        <div class="prompt-box" id="prompt-en">{esc(motion_prompt_en)}</div>
        <button class="btn" onclick="copyText('prompt-en')">复制英文动作提示词</button>
      </div>
    </div>

    <div class="card">
      <h2>三、由内向外五层特效结构</h2>
      {''.join(layer_cards)}
    </div>

    <div class="card">
      <h2>四、Unity / UE / Godot 基础美术资源清单</h2>
      <div class="grid-3">
        <div class="card" style="margin:0;"><h3>模型类</h3><ul>{list_items(checklist.get('models'))}</ul></div>
        <div class="card" style="margin:0;"><h3>贴图类</h3><ul>{list_items(checklist.get('textures'))}</ul></div>
        <div class="card" style="margin:0;"><h3>动作类</h3><ul>{list_items(checklist.get('motions'))}</ul></div>
      </div>
    </div>

    <div class="card">
      <h2>总管完整策划说明书（Markdown 原文）</h2>
      <div class="prompt-box">{esc(breakdown_md)}</div>
    </div>
  </section>

  <section id="tab-experts" class="tab-pane">
    <div class="grid-2">
      <div class="card">
        <div class="card-head"><h2>专家 1 · 3D 模型与强上升风场物理</h2><span class="pill ok">{esc(char_res.get('physicsStatus') or char_res.get('rigStatus') or 'ready')}</span></div>
        <div class="meta-grid">
          <div><span>基础绑骨模型</span><code>{esc(char_res.get('riggedModelPath', '-'))}</code></div>
          <div><span>风场烘焙成品</span><code>{esc(char_res.get('finalCharacterPath', '-'))}</code></div>
          <div><span>外部风场类型</span><code>{esc((plan.get('clothWindForce') or {}).get('type', 'tornado_updraft'))}</code></div>
          <div><span>上升风速 / 涡流</span><code>{esc((plan.get('clothWindForce') or {}).get('updraftSpeedMps', 14.0))} m/s / {esc((plan.get('clothWindForce') or {}).get('vortexStrength', 8.5))}</code></div>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><h2>专家 2 · 3D 动作（悬空 W 形三段动作）</h2><span class="pill ok">{esc(char_res.get('motionStatus') or 'ready')}</span></div>
        <div class="meta-grid">
          <div><span>姿态模式</span><code>{esc((contract.get('character') or {}).get('poseMode', 'aerial'))}</code></div>
          <div><span>悬浮高度</span><code>{esc(lev_h)} m</code></div>
          <div><span>带动作模型输出</span><code>{esc(char_res.get('motionModelPath', '-'))}</code></div>
          <div><span>动作段列表</span><code>{esc(', '.join(checklist.get('motions') or ['起飞', '空中W形循环', '落地收势']))}</code></div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>专家 3 · 多引擎分层 VFX 产出（共 {len(vfx_runs)} 批）</h2>
      {''.join(layer_cards)}
    </div>

    <div class="card">
      <div class="card-head"><h2>专家 4 · 合体合成与联合视觉质检</h2><span class="pill ok">{esc(comp_res.get('status') or 'composited')}</span></div>
      <p>{esc(comp_manifest.get('taSummary') or (comp_qa.get('lastVerdict') or {}).get('summary') or '合体装配与联合审图完成。')}</p>
    </div>
  </section>

  <section id="tab-delivery" class="tab-pane">
    <div class="card">
      <h2>跨引擎合体一键装配脚本与目录</h2>
      <table>
        <thead><tr><th>引擎 / 交付项</th><th>路径</th></tr></thead>
        <tbody>
          <tr><td class="strong">Godot 4 实时交互预览 (.bat)</td><td><code>{esc(launcher_bat)}</code></td></tr>
          <tr><td class="strong">Godot 4 合体工程目录</td><td><code>{esc(comp_scripts.get('godotStageDir', '-'))}</code></td></tr>
          <tr><td class="strong">Unity URP/HDRP 一键装配脚本 (.cs)</td><td><code>{esc(comp_scripts.get('unitySetupScript', '-'))}</code></td></tr>
          <tr><td class="strong">UE5 Niagara + Sequencer 导入脚本 (.py)</td><td><code>{esc(comp_scripts.get('ue5ImportScript', '-'))}</code></td></tr>
          <tr><td class="strong">最终风场物理烘焙角色 (.glb)</td><td><code>{esc(char_res.get('finalCharacterPath', '-'))}</code></td></tr>{weapon_delivery_row}
          <tr><td class="strong">跨专家场景标尺契约 (.json)</td><td><code>{esc(payload.get('sceneContractPath', '-'))}</code></td></tr>
        </tbody>
      </table>
    </div>
    <div class="card">
      <h2>全链路白盒汇总数据 (JSON)</h2>
      <pre class="raw">{esc(plan_json_pretty)}</pre>
    </div>
  </section>
</main>

<script>
function switchTab(id, btn) {{
  document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('tab-' + id).classList.add('active');
  if (btn) btn.classList.add('active');
}}
function copyText(elId) {{
  const el = document.getElementById(elId);
  if (!el) return;
  navigator.clipboard?.writeText(el.innerText || '');
}}
</script>
</body>
</html>
"""


def main():
    parser = argparse.ArgumentParser(description="Build interactive HTML skill production overview dashboard")
    parser.add_argument("--config", required=True)
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    out_html = os.path.abspath(cfg["outHtmlPath"])
    out_summary = os.path.abspath(cfg["outSummaryPath"])
    out_dir = os.path.dirname(out_html)
    os.makedirs(out_dir, exist_ok=True)

    html_doc = build_html(cfg, out_dir)
    with open(out_html, "w", encoding="utf-8", newline="\n") as hf:
        hf.write(html_doc)

    vfx_track_obj = cfg.get("vfxTrack") or {}
    vfx_layers = vfx_track_obj.get("layers") or []
    logical_layers = vfx_track_obj.get("logicalLayers") or (cfg.get("productionPlan") or {}).get("vfxLayers") or vfx_layers
    char_res = cfg.get("characterTrack") or {}
    comp_res = cfg.get("compositeResult") or {}
    comp_qa = comp_res.get("qaReport") or {}
    comp_lm = comp_qa.get("lastMetrics") or {}
    rework_hist = cfg.get("reworkHistory") or []
    rev_hist = cfg.get("revisionHistory") or []
    run_mode = cfg.get("runMode") or ("incremental_revision" if rev_hist else "full")

    rows = [
        ["专家 1 · 3D 建模绑骨", char_res.get("rigStatus", "ready"), char_res.get("riggedModelPath", "-")],
    ]
    w_status = char_res.get("weaponStatus") or ""
    w_path = char_res.get("weaponModelPath") or ""
    if w_path or (w_status and w_status != "none"):
        rows.append(["专家 1 · 武器道具与挂点", w_status or "prop_ready", w_path or "-"])
    rows.extend([
        ["专家 2 · 3D 角色动作", char_res.get("motionStatus", "ready"), char_res.get("motionModelPath", "-")],
        ["专家 1 · 次级物理动态", char_res.get("physicsStatus", "ready"), char_res.get("finalCharacterPath", "-")],
    ])
    for l in vfx_layers:
        rows.append([
            f"专家 3 · VFX L{l.get('layerIndex', '?')} {l.get('name', l.get('id', ''))}",
            l.get("status", "delivered"),
            l.get("deliveryDir") or l.get("vfxId") or "-",
        ])
    rows.append([
        "专家 4 · 合体演出与联合 QA",
        f"{comp_res.get('status', 'composited')} (评分 {comp_qa.get('score', 0)}, 粒子 {comp_lm.get('particleSystemCount', 0)}, Shader {comp_lm.get('shaderMaterialCount', 0)}, 降级={comp_lm.get('fallbackUsed', False)})",
        comp_res.get("launcherScriptPath") or "-",
    ])

    summary = {
        "skillId": cfg.get("skillId") or "",
        "projectId": cfg.get("projectId") or "",
        "overviewHtmlPath": out_html.replace("\\", "/"),
        "launcherScriptPath": comp_res.get("launcherScriptPath") or "",
        "compositeScore": comp_qa.get("score", 0),
        "vfxLayerCount": len(logical_layers),
        "fallbackUsed": bool(comp_lm.get("fallbackUsed", False)),
        "particleSystemCount": int(comp_lm.get("particleSystemCount", 0)),
        "shaderMaterialCount": int(comp_lm.get("shaderMaterialCount", 0)),
        "reworkRoundsExecuted": len(rework_hist),
        "revisionRoundsExecuted": len(rev_hist),
        "runMode": run_mode,
        "canvasPreview": {
            "kind": "table",
            "title": f"技能特效全管线总览 · {cfg.get('skillId', '')}",
            "columns": ["专家与环节", "状态", "核心产物"],
            "rows": rows,
        },
    }
    with open(out_summary, "w", encoding="utf-8") as sf:
        json.dump(summary, sf, ensure_ascii=False, indent=2)
    print(json.dumps({"overviewHtmlPath": summary["overviewHtmlPath"], "rowCount": len(rows)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
