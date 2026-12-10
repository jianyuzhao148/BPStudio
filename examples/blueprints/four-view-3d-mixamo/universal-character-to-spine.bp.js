const stage1_views_and_3d = subgraph("阶段 1 · 视图标准化与 3D 角色/武器建模", {
  id: "stage1_views_and_3d",
  inputs: { plan: "JSON", runViewPrep: "Boolean", runTripo: "Boolean" },
  outputs: { characterModel: "File", rightWeaponModel: "File", leftWeaponModel: "File" },
}, (bp, input) => {
  const prepCmd = bp.transform("构建四视图白底标准化命令", { plan: input.plan }, ({ plan }) => {
    const p = plan || {}
    const v = p.views || {}
    const w = p.weapons || {}
    const parts = [
      "blender-scripts/prepare_4views_white_bg.py",
      "--output-dir", v.preparedDir || (p.outputRoot + "/views-prepared"),
      "--size", "1024",
    ]
    if (v.front) parts.push("--front", v.front)
    if (v.back) parts.push("--back", v.back)
    if (v.left) parts.push("--left", v.left)
    if (v.right) parts.push("--right", v.right)
    if (w.rightImage) parts.push("--weapon", w.rightImage)
    if (w.leftImage) parts.push("--weapon-left", w.leftImage)
    return { command: p.pythonExe || "python", args: parts.join(" ") }
  })

  if (input.runViewPrep) {
    const pCmd = bp.jsonGet("提取 Python 路径", { source: prepCmd.json, path: "command" })
    const pArgs = bp.jsonGet("提取视图标准化参数", { source: prepCmd.json, path: "args" })
    bp.exec("四视图与武器图纯白底 1024 对齐", {
      command: pCmd.text,
      args: pArgs.text,
      timeoutMs: 120000,
    })
  }

  if (input.runTripo) {
    const enablePbr = bp.boolean("开启 PBR 贴图", { value: false })
    const frontView = bp.readImage("角色前视图 (Front)", { filename: "views/front.png" })
    const backView = bp.readImage("角色后视图 (Back)", { filename: "views/back.png" })
    const leftView = bp.readImage("角色左视图 (Left)", { filename: "views/left.png" })
    const rightView = bp.readImage("角色右视图 (Right)", { filename: "views/right.png" })
    const weaponView = bp.readImage("主手武器参考图", { filename: "views/weapon.png" })

    const tripoChar = bp.node("comfy.workflow", "Comfy Cloud · Tripo 3.1 四视图建角色并绑 Mixamo 骨", {
      custom: [
        { id: "frontImage", label: "前视图", type: "Image", required: true, multiple: false },
        { id: "backImage", label: "后视图", type: "Image", required: true, multiple: false },
        { id: "leftImage", label: "左视图", type: "Image", required: true, multiple: false },
        { id: "rightImage", label: "右视图", type: "Image", required: true, multiple: false },
        { id: "pbr", label: "开启 PBR", type: "Boolean", required: false, multiple: false },
      ],
      frontImage: frontView.image,
      backImage: backView.image,
      leftImage: leftView.image,
      rightImage: rightView.image,
      pbr: enablePbr.value,
      backend: "cloud",
      workflowName: "Tripo 3.1 四视图建 3D + 自动绑定 Mixamo 骨骼",
      bindings: {
        frontImage: { nodeId: "1", input: "image" },
        backImage: { nodeId: "2", input: "image" },
        leftImage: { nodeId: "3", input: "image" },
        rightImage: { nodeId: "4", input: "image" },
        pbr: { nodeId: "10", input: "pbr" },
      },
      workflow: {
        "1": { class_type: "LoadImage", inputs: { image: "views/front.png", upload: "image" }, _meta: { title: "前视图" } },
        "2": { class_type: "LoadImage", inputs: { image: "views/back.png", upload: "image" }, _meta: { title: "后视图" } },
        "3": { class_type: "LoadImage", inputs: { image: "views/left.png", upload: "image" }, _meta: { title: "左视图" } },
        "4": { class_type: "LoadImage", inputs: { image: "views/right.png", upload: "image" }, _meta: { title: "右视图" } },
        "10": { class_type: "TripoMultiviewToModelNode", inputs: { image: ["1", 0], image_left: ["3", 0], image_back: ["2", 0], image_right: ["4", 0], model_version: "v3.1-20260211", orientation: "default", texture: true, pbr: false, model_seed: 42, texture_seed: 42, texture_quality: "standard", texture_alignment: "original_image", face_limit: 50000, quad: false, geometry_quality: "standard", smart_low_poly: false, auto_size: false }, _meta: { title: "Tripo 四视图生成 3D 角色" } },
        "20": { class_type: "TripoRigNode", inputs: { original_model_task_id: ["10", 1], model_version: "v1.0-20240301", rig_type: "auto", spec: "mixamo", out_format: "glb" }, _meta: { title: "Tripo 自动绑定 Mixamo 骨骼" } },
        "30": { class_type: "SaveGLB", inputs: { mesh: ["20", 2], filename_prefix: "3d/universal_char_mixamo_rigged" }, _meta: { title: "保存角色绑骨 GLB" } },
      },
    })

    const tripoWeapon = bp.node("comfy.workflow", "Comfy Cloud · Tripo 3.1 单图建主手 3D 武器", {
      custom: [
        { id: "weaponImage", label: "武器参考图", type: "Image", required: true, multiple: false },
        { id: "pbr", label: "开启 PBR", type: "Boolean", required: false, multiple: false },
      ],
      weaponImage: weaponView.image,
      pbr: enablePbr.value,
      backend: "cloud",
      workflowName: "Tripo 3.1 单图生成静态 3D 武器 (.glb)",
      bindings: {
        weaponImage: { nodeId: "1", input: "image" },
        pbr: { nodeId: "10", input: "pbr" },
      },
      workflow: {
        "1": { class_type: "LoadImage", inputs: { image: "views/weapon.png", upload: "image" }, _meta: { title: "武器参考图" } },
        "10": { class_type: "TripoImageToModelNode", inputs: { image: ["1", 0], model_version: "v3.1-20260211", orientation: "default", texture: true, pbr: false, model_seed: 42, texture_seed: 42, texture_quality: "standard", texture_alignment: "original_image", face_limit: 30000, quad: false, geometry_quality: "standard", smart_low_poly: false, auto_size: false }, _meta: { title: "Tripo 单图生成 3D 武器" } },
        "20": { class_type: "SaveGLB", inputs: { mesh: ["10", 2], filename_prefix: "3d/universal_weapon" }, _meta: { title: "保存武器 GLB" } },
      },
    })

    const leftReuse = bp.transform("解析副手武器引用", { plan: input.plan, rightModel: tripoWeapon.file }, ({ plan, rightModel }) => {
      const dual = Boolean(plan && plan.classPreset && plan.classPreset.dualWield)
      const explicit = (plan && plan.weapons && plan.weapons.existingLeftGlb) || ""
      if (explicit) return { kind: "file", path: explicit }
      if (dual && rightModel && rightModel.path) return { kind: "file", path: rightModel.path }
      return { kind: "file", path: "" }
    })
    return { characterModel: tripoChar.file, rightWeaponModel: tripoWeapon.file, leftWeaponModel: leftReuse.result }
  } else {
    const reused = bp.transform("复用配置中已有的角色与武器 3D 模型", { plan: input.plan }, ({ plan }) => {
      const p = plan || {}
      const w = p.weapons || {}
      const dual = Boolean(p.classPreset && p.classPreset.dualWield)
      let leftPath = w.existingLeftGlb || ""
      if (!leftPath && dual) leftPath = w.existingRightGlb || ""
      return {
        charFile: { kind: "file", path: p.existingRiggedGlb || "" },
        rightFile: { kind: "file", path: w.existingRightGlb || "" },
        leftFile: { kind: "file", path: leftPath },
      }
    })
    const charRef = bp.jsonGet("提取已有角色模型引用", { source: reused.json, path: "charFile" })
    const rightRef = bp.jsonGet("提取已有主手武器引用", { source: reused.json, path: "rightFile" })
    const leftRef = bp.jsonGet("提取已有副手武器引用", { source: reused.json, path: "leftFile" })
    return { characterModel: charRef.value, rightWeaponModel: rightRef.value, leftWeaponModel: leftRef.value }
  }
})

const stage2_iterative_polish_loop = subgraph("阶段 2 · 多职业自适应精修、布料物理与视觉评审闭环", {
  id: "stage2_iterative_polish_loop",
  inputs: {
    plan: "JSON",
    polishMode: "Text",
    characterModel: "File",
    rightWeaponModel: "File",
    leftWeaponModel: "File",
    priorFeedback: "JSON",
  },
  outputs: { fixedModel: "File", polishReport: "JSON" },
}, (bp, input) => {
  const modeMeta = bp.transform("解析精修模式与初始调参状态", {
    plan: input.plan,
    polishMode: input.polishMode,
    characterModel: input.characterModel,
    rightWeaponModel: input.rightWeaponModel,
    leftWeaponModel: input.leftWeaponModel,
    priorFeedback: input.priorFeedback,
  }, ({ plan, polishMode, characterModel, rightWeaponModel, leftWeaponModel, priorFeedback }) => {
    const p = plan || {}
    const fb = priorFeedback || {}
    const cid = p.characterId || "character"
    const mode = String(polishMode || "procedural").trim().toLowerCase()
    const outRoot = p.outputRoot || ("output/universal-" + cid)
    const qaDir = outRoot + "/qa"
    const inChar = (characterModel && characterModel.path) || p.existingRiggedGlb || ""
    const inWeaponR = (rightWeaponModel && rightWeaponModel.path) || (p.weapons && p.weapons.existingRightGlb) || ""
    const inWeaponL = (leftWeaponModel && leftWeaponModel.path) || (p.weapons && p.weapons.existingLeftGlb) || ""
    return {
      isAutoLoop: mode === "auto-loop",
      isProcedural: mode === "procedural",
      isAgent: mode === "agent",
      blenderExe: p.blenderExe || "E:\\Blender 5.1\\blender.exe",
      outRoot,
      qaDir,
      cfgPath: outRoot + "/blender-run-config.json",
      qaJson: outRoot + "/qa-report.json",
      qaSheet: qaDir + "/qa-contact-sheet.png",
      outBlend: outRoot + "/" + cid + "_polished.blend",
      outGlb: outRoot + "/" + cid + "_polished.glb",
      reuseGlb: p.existingPolishedGlb || inChar,
      inChar,
      inWeaponR,
      inWeaponL,
      maxRounds: Number(p.maxOptimizeRounds) || 3,
      initLoopState: {
        round: 0,
        passed: false,
        fixedGlbPath: outRoot + "/" + cid + "_polished.glb",
        tuning: fb.lastTuning || p.initialTuning || {},
        humanComment: fb.comment || "",
        history: [],
        lastQa: null,
        lastVerdict: null,
      },
    }
  })

  const isAutoLoop = bp.jsonGet("判断闭环自动打磨分支", { source: modeMeta.json, path: "isAutoLoop" })
  const isProc = bp.jsonGet("判断单轮程序化精修分支", { source: modeMeta.json, path: "isProcedural" })
  const isAgent = bp.jsonGet("判断直调 TA Agent 分支", { source: modeMeta.json, path: "isAgent" })

  if (isAutoLoop.value) {
    const maxR = bp.jsonGet("提取最大迭代轮数", { source: modeMeta.json, path: "maxRounds" })
    const initSt = bp.jsonGet("提取闭环初始状态", { source: modeMeta.json, path: "initLoopState" })

    const loopRes = bp.forRange("视觉评审 + 调参/修模闭环迭代", {
      start: 1,
      end: maxR.number,
      step: 1,
      initialState: initSt.value,
    }, (round, state) => {
      const roundPrep = bp.transform("拼装本轮 Blender 调参配置与命令", {
        meta: modeMeta.json,
        plan: input.plan,
        round,
        state,
      }, ({ meta, plan, round, state }) => {
        const m = meta || {}
        const p = plan || {}
        const st = state || {}
        const tuning = st.tuning || {}
        let inputModel = m.inChar
        if (st.round > 0 && st.usedTaFix) inputModel = m.outBlend
        return {
          cfgPath: m.cfgPath,
          qaJson: m.qaJson,
          qaDir: m.qaDir,
          blenderExe: m.blenderExe,
          blenderArgs: "--background --python blender-scripts/universal_character_pipeline.py -- --config " + m.cfgPath,
          runConfig: {
            input: inputModel,
            weapon_right: m.inWeaponR,
            weapon_left: m.inWeaponL,
            weapon_class: p.weaponClass || "one_hand_blade",
            body_type: p.bodyType || "auto",
            physics: p.physics || { enabled: true, autoRigClothHairHeadpiece: true, strength: 1.0 },
            out_blend: m.outBlend,
            out_glb: m.outGlb,
            qa_json: m.qaJson,
            qa_sheet: m.qaSheet,
            tuning,
          },
          roundLabel: "第 " + round + " 轮自动优化",
        }
      })

      const rCfg = bp.jsonGet("提取本轮运行配置", { source: roundPrep.json, path: "runConfig" })
      const rCfgPath = bp.jsonGet("提取本轮配置路径", { source: roundPrep.json, path: "cfgPath" })
      const rExe = bp.jsonGet("提取 Blender 可执行路径", { source: roundPrep.json, path: "blenderExe" })
      const rArgs = bp.jsonGet("提取 Blender 执行参数", { source: roundPrep.json, path: "blenderArgs" })
      const rQaJson = bp.jsonGet("提取本轮 QA 报告路径", { source: roundPrep.json, path: "qaJson" })
      const rQaDir = bp.jsonGet("提取本轮审图目录", { source: roundPrep.json, path: "qaDir" })

      bp.writeJson("写出本轮 Blender 调参配置", { document: rCfg.value, path: rCfgPath.text })
      bp.exec("运行 Blender 烘焙（含自动布料/头发/头饰物理）并渲染 3x4 审图拼图", {
        command: rExe.text,
        args: rArgs.text,
        timeoutMs: 300000,
      })
      const qaDoc = bp.readJson("读取本轮数值质检报告", { path: rQaJson.text })
      const qaShots = bp.listDir("载入本轮 3x4 审图拼图", { dir: rQaDir.text, extensions: "png" })

      const criticPrompt = bp.transform("拼装严格视觉评审员指令", {
        plan: input.plan,
        qa: qaDoc.document,
        state,
        round,
      }, ({ plan, qa, state, round }) => {
        const p = plan || {}
        const st = state || {}
        return [
          "你是极其严格的 3D 角色动作与物理视觉评审总监（第 " + round + " 轮）。请结合附带的 3x4 多姿势审图拼图与下方数值报告，对以下 7 项逐一审视打分：",
          "1. 武器握持贴合与比例（是否过大/过钝/脱手）",
          "2. 副手（左手）姿态自然度（是否垂腕、僵直、穿胸或贴肚皮）",
          "3. 三连击衔接（combo_1 末帧 vs combo_2 首帧，combo_2 末帧 vs combo_3 首帧，是否无缝顺滑）",
          "4. 动作力量感（蓄力、前冲/跃起、挥斩弧度）",
          "5. 穿模与出框检查（头部、躯干、地面、画幅顶边）",
          "6. 头发/头饰流苏/裙摆布料 120Hz 物理飘动自然度与防穿腿效果",
          "7. 上轮人工或历史反馈：" + (st.humanComment || "无"),
          "",
          "角色职业/体型：" + (p.weaponClass || "one_hand_blade") + " / " + (p.bodyType || "auto"),
          "本轮数值报告：" + JSON.stringify(qa || {}),
          "当前调参：" + JSON.stringify(st.tuning || {}),
          "",
          "路由规则：若仅需武器比例/手腕角度/跳跃幅度/前冲距离/安全间隙/布料物理强度微调，nextAction 填 \"tune_params\" 并给出 tuningPatch（支持 weaponScaleMul/leftSupinateOffsetDeg/leftElbowOffsetDeg/lungeMul/leapMul/headClearanceMul/floorMarginMul/physicsStrengthMul）；若存在网格粘连/脏权重等几何缺陷，填 \"ta_mesh_fix\" 并给出 taInstructions；全部达标且 maxSeamMm <= 0.15 则 passed=true, nextAction=\"pass\"。",
        ].join("\n")
      })

      const critic = bp.agent("多模态视觉质检评审员 (Critic)", {
        prompt: criticPrompt.text,
        images: qaShots.images,
        outputFormat: "json-schema",
        outputSchema: "{\"type\":\"object\",\"required\":[\"passed\",\"score\",\"nextAction\",\"defects\",\"summary\"],\"properties\":{\"passed\":{\"type\":\"boolean\"},\"score\":{\"type\":\"number\"},\"nextAction\":{\"type\":\"string\",\"enum\":[\"pass\",\"tune_params\",\"ta_mesh_fix\"]},\"defects\":{\"type\":\"array\",\"items\":{\"type\":\"string\"}},\"tuningPatch\":{\"type\":\"object\"},\"taInstructions\":{\"type\":\"string\"},\"summary\":{\"type\":\"string\"}}}",
      })

      const decision = bp.transform("合并评审结论与参数补丁", {
        verdict: critic.json,
        qa: qaDoc.document,
        state,
        round,
        meta: modeMeta.json,
      }, ({ verdict, qa, state, round, meta }) => {
        const v = verdict || {}
        const q = qa || {}
        const st = state || {}
        let seamVal = 0
        if (q.maxSeamMm != null) seamVal = Number(q.maxSeamMm)
        const seamOk = seamVal <= 0.15
        const isDone = Boolean(v.passed) && seamOk
        const needTa = !isDone && v.nextAction === "ta_mesh_fix"
        const nextTuning = Object.assign({}, st.tuning || {}, v.tuningPatch || {})
        const hist = Array.isArray(st.history) && st.history.slice() || []
        hist.push({ round, score: v.score || 0, nextAction: v.nextAction || "pass", defects: v.defects || [], summary: v.summary || "" })
        return {
          isDone,
          needTa,
          taPrompt: [
            "请启用 $blender-director 在 Blender 5.1 中修复视觉评审员指出的结构性网格/权重缺陷：",
            "- 工程文件：" + (meta && meta.outBlend),
            "- 缺陷清单：" + JSON.stringify(v.defects || []),
            "- 修复指令：" + (v.taInstructions || v.summary || "请修复权重与手部粘连并原地保存 .blend"),
          ].join("\n"),
          nextState: {
            round,
            passed: isDone,
            usedTaFix: needTa,
            fixedGlbPath: q.fixedGlbPath || (meta && meta.outGlb) || "",
            tuning: nextTuning,
            humanComment: st.humanComment || "",
            history: hist,
            lastQa: q,
            lastVerdict: v,
          },
        }
      })

      const isDone = bp.jsonGet("判断本轮是否质检通过", { source: decision.json, path: "isDone" })
      const needTa = bp.jsonGet("判断是否升级 TA 修模", { source: decision.json, path: "needTa" })
      const nextSt = bp.jsonGet("提取下轮迭代状态", { source: decision.json, path: "nextState" })

      bp.setLoopState("更新闭环迭代状态", nextSt.value)

      if (isDone.value) {
        bp.break()
      } else if (needTa.value) {
        const taMsg = bp.jsonGet("提取 TA 结构修复指令", { source: decision.json, path: "taPrompt" })
        bp.agent("Blender TA 结构缺陷修复专家", {
          prompt: taMsg.text,
          images: qaShots.images,
          agentId: "agent-blender-ta",
          agentName: "Blender 3D 精修专家",
          approveForMe: true,
          maxSteps: 12,
        })
      }
    })

    const finalLoopPack = bp.transform("汇总闭环迭代终态成品", { finalState: loopRes.finalState, meta: modeMeta.json }, ({ finalState, meta }) => {
      const st = finalState || {}
      return {
        file: { kind: "file", path: st.fixedGlbPath || (meta && meta.outGlb) || "" },
        report: {
          mode: "auto-loop",
          roundsExecuted: st.round || 0,
          qaPassed: Boolean(st.passed),
          tuningApplied: st.tuning || {},
          history: st.history || [],
          lastQa: st.lastQa || {},
          lastVerdict: st.lastVerdict || {},
          fixedGlbPath: st.fixedGlbPath || (meta && meta.outGlb) || "",
          qaSheetPath: (meta && meta.qaSheet) || "",
          summary: (st.lastVerdict && st.lastVerdict.summary) || (st.lastQa && st.lastQa.summary) || "闭环自动优化完成",
        },
      }
    })
    const fFile = bp.jsonGet("提取闭环终态 GLB", { source: finalLoopPack.json, path: "file" })
    const fRep = bp.jsonGet("提取闭环终态报告", { source: finalLoopPack.json, path: "report" })
    return { fixedModel: fFile.value, polishReport: fRep.value }
  } else if (isProc.value) {
    const procPack = bp.transform("组装单轮程序化 Blender 运行配置", { meta: modeMeta.json, plan: input.plan }, ({ meta, plan }) => {
      const m = meta || {}
      const p = plan || {}
      return {
        cfgPath: m.cfgPath,
        qaJson: m.qaJson,
        blenderExe: m.blenderExe,
        blenderArgs: "--background --python blender-scripts/universal_character_pipeline.py -- --config " + m.cfgPath,
        runConfig: {
          input: m.inChar,
          weapon_right: m.inWeaponR,
          weapon_left: m.inWeaponL,
          weapon_class: p.weaponClass || "one_hand_blade",
          body_type: p.bodyType || "auto",
          physics: p.physics || { enabled: true, autoRigClothHairHeadpiece: true, strength: 1.0 },
          out_blend: m.outBlend,
          out_glb: m.outGlb,
          qa_json: m.qaJson,
          qa_sheet: m.qaSheet,
          tuning: (m.initLoopState && m.initLoopState.tuning) || {},
        },
      }
    })
    const runCfg = bp.jsonGet("提取程序化运行配置", { source: procPack.json, path: "runConfig" })
    const cfgPath = bp.jsonGet("提取运行配置路径", { source: procPack.json, path: "cfgPath" })
    const exePath = bp.jsonGet("提取 Blender 路径", { source: procPack.json, path: "blenderExe" })
    const exeArgs = bp.jsonGet("提取 Blender 参数", { source: procPack.json, path: "blenderArgs" })
    const qaPath = bp.jsonGet("提取 QA 报告路径", { source: procPack.json, path: "qaJson" })

    bp.writeJson("写出 Blender 通用参数配置", { document: runCfg.value, path: cfgPath.text })
    bp.exec("执行 Blender 多职业自适应精修与布料/头发/头饰物理烘焙", {
      command: exePath.text,
      args: exeArgs.text,
      timeoutMs: 300000,
    })
    const qaReport = bp.readJson("读取 3D 无缝连击、物理与穿模质检报告", { path: qaPath.text })
    const fixedRef = bp.transform("组装程序化精修成品引用", { qa: qaReport.document, meta: modeMeta.json }, ({ qa, meta }) => ({
      kind: "file",
      path: (qa && qa.fixedGlbPath) || (meta && meta.outGlb) || "",
    }))
    return { fixedModel: fixedRef.result, polishReport: qaReport.document }
  } else if (isAgent.value) {
    const agentPrompt = bp.transform("构建直调 TA Agent 精修指令", { plan: input.plan, meta: modeMeta.json }, ({ plan, meta }) => {
      const p = plan || {}
      const m = meta || {}
      return [
        "请启用 $blender-director 统筹，按通用多职业规范在 Blender 5.1 完成角色精修、布料/头发/头饰物理烘焙并导出 60fps 全动作 .glb。",
        "- 角色 ID / 职业 / 体型：" + (p.characterId || "character") + " / " + (p.weaponClass || "one_hand_blade") + " / " + (p.bodyType || "auto"),
        "- 输入模型：" + m.inChar + "，主手武器：" + m.inWeaponR + "，副手武器：" + (m.inWeaponL || "无"),
        "- 目标输出：" + m.outGlb + " 与 " + m.outBlend,
        "- 硬标准：按实测骨骼比例烘焙握拳与自然旋后副手、combo_1->combo_2->combo_3 无缝三连击（接缝 <=0.1mm）、跨段连续 120Hz 布料/头发/头饰物理、0 穿头/穿地。",
      ].join("\n")
    })
    const taAgent = bp.agent("Blender 多职业 3D 精修专家", {
      prompt: agentPrompt.text,
      agentId: "agent-blender-ta",
      agentName: "Blender 3D 精修专家",
      approveForMe: true,
      maxSteps: 16,
      outputFormat: "json-schema",
      outputSchema: "{\"type\":\"object\",\"required\":[\"fixedGlbPath\",\"blendPath\",\"animationsBaked\",\"qaPassed\",\"summary\"],\"properties\":{\"fixedGlbPath\":{\"type\":\"string\"},\"blendPath\":{\"type\":\"string\"},\"animationsBaked\":{\"type\":\"array\",\"items\":{\"type\":\"string\"}},\"qaPassed\":{\"type\":\"boolean\"},\"summary\":{\"type\":\"string\"}}}",
    })
    const agentRef = bp.transform("提取 Agent 精修成品引用", { res: taAgent.json, meta: modeMeta.json }, ({ res, meta }) => ({
      kind: "file",
      path: (res && res.fixedGlbPath) || (meta && meta.outGlb) || "",
    }))
    return { fixedModel: agentRef.result, polishReport: taAgent.json }
  } else {
    const skipPack = bp.transform("复用已有精修模型并生成跳过报告", { meta: modeMeta.json, plan: input.plan }, ({ meta, plan }) => ({
      file: { kind: "file", path: (meta && meta.reuseGlb) || "" },
      report: {
        ok: true,
        qaPassed: true,
        weaponClass: (plan && plan.weaponClass) || "one_hand_blade",
        bodyType: (plan && plan.bodyType) || "auto",
        fixedGlbPath: (meta && meta.reuseGlb) || "",
        summary: "已跳过 Blender 重跑，直接复用已有精修全动作 GLB 模型。",
      },
    }))
    const fRef = bp.jsonGet("提取复用模型文件", { source: skipPack.json, path: "file" })
    const rDoc = bp.jsonGet("提取跳过精修报告", { source: skipPack.json, path: "report" })
    return { fixedModel: fRef.value, polishReport: rDoc.value }
  }
})

export default workflow("通用多职业 3D 角色转 Spine 4.1 闭环资产工作流", {
  description: "完全游戏无关的单配置驱动多职业（单手刃/重剑长枪/法杖/双刃）+ 多体型（Q版/成比例）3D 建模、自动布料/头发/头饰 120Hz 物理、多模态视觉评审闭环打磨与标准 Spine 4.1 资产输出工作流。",
  inputs: {
    characterSpecPath: "Text",
    runViewPrep: "Boolean",
    runTripo: "Boolean",
    polishMode: "Text",
  },
  outputs: {
    deliveryManifest: "JSON",
    skeletonFile: "File",
    atlasFile: "File",
    textureFile: "File",
  },
}, (bp, input) => {
  const defaultCfgPath = bp.text("角色规格单路径（换新角色只改这里）", { text: "templates/character-spec.example.json" })
  const cfgPathResolved = bp.transform("解析最终角色规格路径", { inputPath: input.characterSpecPath, fallback: defaultCfgPath.text }, ({ inputPath, fallback }) => ({
    path: String(inputPath || "").trim() || fallback,
  }))
  const cfgPathText = bp.jsonGet("获取规格路径文本", { source: cfgPathResolved.json, path: "path" })

  const charSpec = bp.readJson("读取角色规格单 (character-spec.json)", { path: cfgPathText.text })
  const presetLib = bp.readJson("读取多职业武器与特效预设库", { path: "templates/weapon-presets.json" })

  const resolvedPlan = bp.transform("合并职业 / 体型 / 物理 / 特效预设生成标准资产规格", {
    spec: charSpec.document,
    presets: presetLib.document,
    runViewPrepIn: input.runViewPrep,
    runTripoIn: input.runTripo,
    polishModeIn: input.polishMode,
  }, ({ spec, presets, runViewPrepIn, runTripoIn, polishModeIn }) => {
    const s = spec || {}
    const lib = presets || {}
    const wClass = s.weaponClass || "one_hand_blade"
    const bType = s.bodyType || "auto"
    const themeName = s.vfxTheme || "purple_lotus"
    const cls = (lib.weaponClasses && lib.weaponClasses[wClass]) || Object.values(lib.weaponClasses || {})[0] || {}
    const bodyKey = bType === "adult" && "adult" || "chibi"
    const body = (lib.bodyProfiles && lib.bodyProfiles[bodyKey]) || Object.values(lib.bodyProfiles || {})[0] || {}
    const theme = (lib.vfxThemes && lib.vfxThemes[themeName]) || { vfxColor: "#c984ff", outlineColor: "#24191e" }
    const ov = s.overrides || {}
    const characterId = s.characterId || s.heroId || "character"
    const outRoot = s.outputRoot || ("output/universal-" + characterId)
    const spineOutDir = outRoot + "/spine-" + characterId

    function pick(a, b, fb) {
      if (a != null) return a
      if (b != null) return b
      return fb
    }
    const specAnimCfg = s.animationConfig || {}
    const animations = pick(specAnimCfg.animations, pick(s.animations, cls.animations, []), [])
    const events = pick(specAnimCfg.events, pick(s.events, cls.events, {}), {})
    const physIn = s.physics || {}
    const physics = {
      enabled: physIn.enabled !== false,
      autoRigClothHairHeadpiece: physIn.autoRigClothHairHeadpiece !== false,
      strength: Number(pick(physIn.strength, body.physicsStrength, 1.0)) || 1.0,
    }
    let defaultAnim = s.defaultAnimation || cls.defaultAnimation || "combo_1"
    if (animations.length && !animations.some((a) => (a.spineName || a.source) === defaultAnim)) {
      defaultAnim = animations[0].spineName || animations[0].source || "idle"
    }
    return {
      characterId,
      displayName: s.displayName || characterId,
      weaponClass: wClass,
      bodyType: bType,
      vfxTheme: themeName,
      classPreset: cls,
      defaultAnimation: defaultAnim,
      physics,
      blenderExe: s.blenderExe || "E:\\Blender 5.1\\blender.exe",
      pythonExe: s.pythonExe || "E:\\Python314\\python.exe",
      views: s.views || {},
      weapons: s.weapons || {},
      existingRiggedGlb: s.existingRiggedGlb || "",
      existingPolishedGlb: s.existingPolishedGlb || "",
      outputRoot: outRoot,
      spineOutDir,
      manifestPath: spineOutDir + "/delivery-manifest.json",
      feedbackPath: outRoot + "/human-feedback.json",
      maxOptimizeRounds: Number(s.maxOptimizeRounds) || 3,
      initialTuning: s.tuning || {},
      runViewPrep: Boolean(runViewPrepIn),
      runTripo: Boolean(runTripoIn),
      polishMode: String(polishModeIn || "auto-loop").trim() || "auto-loop",
      animationConfig: {
        events,
        animations,
      },
      renderConfig: {
        skeletonName: characterId,
        frameSize: pick(ov.frameSize, body.frameSize, 448),
        heroScale: pick(ov.heroScale, body.heroScale, 1.0),
        viewAngle: "custom",
        yawDeg: pick(ov.yawDeg, body.yawDeg, 55),
        pitchDeg: pick(ov.pitchDeg, body.pitchDeg, 4),
        zoom: pick(ov.zoom, body.zoom, 0.90),
        shading: pick(ov.shading, null, "flat2d"),
        outlineMode: pick(ov.outlineMode, null, "tinted"),
        outlineWidth: pick(ov.outlineWidth, null, 2),
        outlineColor: pick(ov.outlineColor, theme.outlineColor, "#24191e"),
        interiorInk: pick(ov.interiorInk, null, 0.22),
        flatness: pick(ov.flatness, null, 0.65),
        sharpen: pick(ov.sharpen, null, 0.58),
        physicsEnabled: false,
        vfxPreset: pick(ov.vfxPreset, cls.vfxPreset, "blade_combo"),
        vfxColor: pick(ov.vfxColor, theme.vfxColor, "#c984ff"),
      },
    }
  })

  const flagViewPrep = bp.jsonGet("提取视图标准化开关", { source: resolvedPlan.json, path: "runViewPrep" })
  const flagTripo = bp.jsonGet("提取 Tripo 建模开关", { source: resolvedPlan.json, path: "runTripo" })
  const flagPolish = bp.jsonGet("提取精修执行模式", { source: resolvedPlan.json, path: "polishMode" })
  const feedbackPath = bp.jsonGet("提取历史人工反馈路径", { source: resolvedPlan.json, path: "feedbackPath" })
  const priorFeedback = bp.readJson("读取上次人工反馈与调参记忆（若无自动跳过）", { path: feedbackPath.text, allowMissing: true })

  try {
    const assets3d = bp.call("阶段 1 · 视图标准化与 3D 建模", stage1_views_and_3d, {
      plan: resolvedPlan.json,
      runViewPrep: flagViewPrep.value,
      runTripo: flagTripo.value,
    })

    const polished = bp.call("阶段 2 · 多职业自适应精修、布料物理与视觉评审闭环", stage2_iterative_polish_loop, {
      plan: resolvedPlan.json,
      polishMode: flagPolish.text,
      characterModel: assets3d.characterModel,
      rightWeaponModel: assets3d.rightWeaponModel,
      leftWeaponModel: assets3d.leftWeaponModel,
      priorFeedback: priorFeedback.document,
    })

    const preview3d = bp.node("model3d.preview", "阶段 3 · 3D 实时核查（握持 / 副手 / 无缝三连击 / 布料物理）", {
      model: polished.fixedModel,
      defaultAnimation: "combo_1",
      showOutline: true,
      outlineWidth: 2,
      viewerHeight: 360,
    })

    const review3d = bp.pause("人工核查 3D 闭环优化成果（通过导出 Spine，驳回自动沉淀修改意见）", {
      data: polished.polishReport,
      note: "请检查 3D 实时预览与闭环质检报告（含布料/头发/头饰物理与接缝数据）。满意点「通过」导出标准 Spine 4.1 资产；若还有细节问题，在备注里写修改意见（如「刀缩小一点、布料摆动大一点」）并点「驳回」，意见会自动写入 human-feedback.json 供下轮闭环续跑。",
    })

    if (review3d.approved) {
      const animCfg = bp.jsonGet("提取标准动作配置", { source: resolvedPlan.json, path: "animationConfig" })
      const renderCfg = bp.jsonGet("提取渲染、缩放与职业特效配置", { source: resolvedPlan.json, path: "renderConfig" })
      const spineDir = bp.jsonGet("提取 Spine 输出目录", { source: resolvedPlan.json, path: "spineOutDir" })
      const manifestPath = bp.jsonGet("提取交付清单路径", { source: resolvedPlan.json, path: "manifestPath" })

      const spineExport = bp.node("spine.export-from-3d", "阶段 4 · 导出单页标准 Spine 4.1 资产（原生缩放骨 + 多职业方向特效）", {
        model: polished.fixedModel,
        animationConfig: animCfg.value,
        renderConfig: renderCfg.value,
        outputDir: spineDir.text,
        fps: 24,
        maxFrames: 36,
        includeUnmapped: false,
      })

      const spineView = bp.node("spine.preview", "阶段 5 · 画布内实时播放 Spine 4.1 成品", {
        skeletonFile: spineExport.skeletonFile,
        atlasFile: spineExport.atlasFile,
        textureFile: spineExport.textureFile,
        defaultAnimation: "combo_1",
        viewerHeight: 380,
      })

      const deliveryManifest = bp.transform("汇总通用多职业 Spine 4.1 资产清单", {
        plan: resolvedPlan.json,
        polish: polished.polishReport,
        preview3d: preview3d.summary,
        spineAsset: spineExport.asset,
        spinePreview: spineView.summary,
      }, ({ plan, polish, preview3d, spineAsset, spinePreview }) => ({
        pipeline: "Universal Game-Agnostic 3D -> Auto Cloth/Hair Physics & Visual QA Loop -> Spine 4.1",
        characterId: (plan && plan.characterId) || "character",
        weaponClass: (plan && plan.weaponClass) || "one_hand_blade",
        bodyType: (plan && plan.bodyType) || "auto",
        vfxTheme: (plan && plan.vfxTheme) || "purple_lotus",
        heroScale: (spineAsset && spineAsset.heroScale) || (plan && plan.renderConfig && plan.renderConfig.heroScale) || 1,
        blenderPolish: polish || {},
        model3dSummary: preview3d || {},
        exportedSpine: spineAsset || {},
        spinePreview: spinePreview || {},
      }))

      const finalGate = bp.pause("人工终审：验收 Spine 4.1 连击衔接、布料物理、缩放与特效", {
        data: deliveryManifest.json,
        note: "请在上游画布播放器验证三连击衔接、布料/头发飘动、贴地缩放与方向特效；点「通过」保存标准 Spine 4.1 资产清单；点「驳回」会把备注写入 human-feedback.json 供下轮继续优化。",
      })

      if (finalGate.approved) {
        bp.writeJson("写出多职业 Spine 资产交付清单", { document: deliveryManifest.json, path: manifestPath.text })
        return {
          deliveryManifest: deliveryManifest.json,
          skeletonFile: spineExport.skeletonFile,
          atlasFile: spineExport.atlasFile,
          textureFile: spineExport.textureFile,
        }
      } else {
        const finalFb = bp.transform("封装 Spine 终审驳回反馈", { comment: finalGate.comment, polish: polished.polishReport }, ({ comment, polish }) => ({
          stage: "spine-final-review",
          comment: comment || "",
          lastTuning: (polish && polish.tuningApplied) || {},
          lastVerdict: (polish && polish.lastVerdict) || {},
        }))
        bp.writeJson("持久化 Spine 终审修改意见供下轮续跑", { document: finalFb.json, path: feedbackPath.text })
      }
    } else {
      const fb3d = bp.transform("封装 3D 核查驳回反馈", { comment: review3d.comment, polish: polished.polishReport }, ({ comment, polish }) => ({
        stage: "3d-review",
        comment: comment || "",
        lastTuning: (polish && polish.tuningApplied) || {},
        lastVerdict: (polish && polish.lastVerdict) || {},
      }))
      bp.writeJson("持久化 3D 驳回意见供下轮续跑", { document: fb3d.json, path: feedbackPath.text })
    }
  } catch (err) {
    bp.log("记录通用角色资产流水线异常", { label: "流水线失败", value: err })
  }
})
// @bp-meta {"positions":{"start":[0,0],"defaultCfgPath":[0,150],"cfgPathResolved":[290,0],"cfgPathText":[570,0],"charSpec":[830,0],"presetLib":[1090,0],"resolvedPlan":[290,370],"flagViewPrep":[830,430],"flagTripo":[830,710],"flagPolish":[1090,460],"feedbackPath":[570,280],"priorFeedback":[830,220],"assets3d":[1090,220],"polished":[1360,0],"preview3d":[1640,0],"review3d":[2060,0],"animCfg":[2060,280],"renderCfg":[2060,550],"spineDir":[2060,830],"manifestPath":[3450,280],"spineExport":[2330,370],"spineView":[2740,250],"deliveryManifest":[3170,0],"finalGate":[3450,0],"write-json_25":[3720,370],"wf_out":[2740,610],"finalFb":[3720,0],"write-json_28":[4010,180],"fb3d":[2330,0],"write-json_30":[2740,0],"catch":[4010,0],"log_32":[4260,0]},"plugins":[{"id":"model3d-viewer","name":"3D 模型与 Mixamo 动作浏览器","version":"1.1.2","namespace":"model3d","repository":"https://github.com/example/bp-plugin-model3d-viewer","nodeTypes":["model3d.preview"]},{"id":"spine-viewer","name":"Spine 4.1 骨骼资源与 3D 转 Spine 扩展","version":"1.3.0","namespace":"spine","repository":"https://github.com/example/bp-plugin-spine-viewer","nodeTypes":["spine.export-from-3d","spine.preview"]},{"id":"comfy-workflow","name":"ComfyUI 工作流扩展","version":"1.1.2","namespace":"comfy","repository":"https://github.com/example/bp-plugin-comfy-workflow","nodeTypes":["comfy.workflow"]}],"subgraphs":{"stage1_views_and_3d":{"positions":{"sg_in":[0,0],"prepCmd":[250,0],"branch":[530,0],"pCmd":[530,180],"pArgs":[530,460],"exec_6":[790,0],"branch_2":[1060,0],"enablePbr":[1060,180],"frontView":[1060,370],"backView":[1060,560],"leftView":[1060,740],"rightView":[1060,930],"weaponView":[1310,760],"tripoChar":[1310,370],"tripoWeapon":[1600,0],"leftReuse":[1900,0],"sg_out":[2180,0],"reused":[1310,0],"charRef":[1600,400],"rightRef":[1600,670],"leftRef":[1600,950],"sg_out_2":[1900,370]}},"stage2_iterative_polish_loop":{"positions":{"sg_in":[0,0],"modeMeta":[250,0],"isAutoLoop":[530,0],"isProc":[790,740],"isAgent":[1040,490],"branch":[790,0],"maxR":[790,180],"initSt":[790,460],"loopRes":[1040,0],"roundPrep":[1310,180],"rCfg":[1590,730],"rCfgPath":[1590,1010],"rExe":[1870,1560],"rArgs":[1870,1840],"rQaJson":[2160,1190],"rQaDir":[2440,590],"write-json_17":[1870,370],"exec_18":[2160,520],"qaDoc":[2440,150],"qaShots":[2700,0],"criticPrompt":[2980,0],"critic":[3270,0],"decision":[2700,280],"isDone":[3270,550],"needTa":[3560,180],"nextSt":[2980,520],"loop-state_27":[3270,370],"branch_2":[3560,0],"break_29":[3820,0],"branch_3":[3820,150],"taMsg":[3820,340],"agent_32":[4070,0],"finalLoopPack":[1310,550],"fFile":[1590,1840],"fRep":[1590,2110],"sg_out":[1870,860],"branch_4":[1040,310],"procPack":[1310,920],"runCfg":[1590,1280],"cfgPath":[1590,1560],"exePath":[1870,2120],"exeArgs":[1870,2390],"qaPath":[2160,1470],"write-json_44":[1870,610],"exec_45":[2160,860],"qaReport":[2440,370],"fixedRef":[2700,670],"sg_out_2":[2980,370],"branch_5":[1310,0],"agentPrompt":[1590,0],"taAgent":[1870,0],"agentRef":[2160,0],"sg_out_3":[2440,0],"skipPack":[1590,370],"fRef":[1870,1010],"rDoc":[1870,1290],"sg_out_4":[2160,370]}}}}
