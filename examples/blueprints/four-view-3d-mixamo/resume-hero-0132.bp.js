const stage1_acquire_3d = subgraph("阶段 1 · 获取或 Tripo 3.1 建模 3D 角色与武器", {
  id: "stage1_acquire_3d",
  inputs: { plan: "JSON" },
  outputs: { characterModel: "File", rightWeaponModel: "File", leftWeaponModel: "File" },
}, (bp, input) => {
  const needTripo = bp.jsonGet("判断是否需要四视图 Tripo 建模", { source: input.plan, path: "needTripo" })
  const dualWield = bp.jsonGet("判断是否双持武器", { source: input.plan, path: "dualWield" })
  const existingWeapon = bp.jsonGet("提取已有武器路径", { source: input.plan, path: "existingWeaponGlb" })

  if (needTripo.value) {
    const enablePbr = bp.boolean("开启 PBR 贴图", { value: false })
    const frontView = bp.readImage("角色前视图 (Front · 点此选图)", { filename: "views/front.png" })
    const backView = bp.readImage("角色后视图 (Back · 点此选图)", { filename: "views/back.png" })
    const leftView = bp.readImage("角色左视图 (Left · 点此选图)", { filename: "views/left.png" })
    const rightView = bp.readImage("角色右视图 (Right · 点此选图)", { filename: "views/right.png" })

    const hasWeaponFile = bp.transform("检查是否已有武器 3D 模型", { path: existingWeapon.text }, ({ path }) => ({
      reuse: Boolean(String(path || "").trim()),
      file: { kind: "file", path: String(path || "").trim() },
    }))
    const reuseWeapon = bp.jsonGet("判断复用武器模型", { source: hasWeaponFile.json, path: "reuse" })

    const weaponView = bp.readImage("主手武器图 (Weapon · 点此选图)", { filename: "views/weapon.png" })
    // readImage 按需取值，必须在首次云端调用前实际读取本轮所需的参考图。
    if (reuseWeapon.value) {
      bp.log("复用已有道具模型", { value: existingWeapon.text })
    } else {
      bp.log("建模前核对道具参考图", { value: weaponView.image })
    }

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

    if (reuseWeapon.value) {
      const rightRef = bp.jsonGet("提取复用主手武器", { source: hasWeaponFile.json, path: "file" })
      const leftPack = bp.transform("解析复用副手武器", { rightFile: rightRef.value, dual: dualWield.value }, ({ rightFile, dual }) => {
        if (dual && rightFile && rightFile.path) return { kind: "file", path: rightFile.path }
        return { kind: "file", path: "" }
      })
      return { characterModel: tripoChar.file, rightWeaponModel: rightRef.value, leftWeaponModel: leftPack.result }
    } else {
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
      const leftTripo = bp.transform("解析双持副手武器引用", { rightModel: tripoWeapon.file, dual: dualWield.value }, ({ rightModel, dual }) => {
        if (dual && rightModel && rightModel.path) return { kind: "file", path: rightModel.path }
        return { kind: "file", path: "" }
      })
      return { characterModel: tripoChar.file, rightWeaponModel: tripoWeapon.file, leftWeaponModel: leftTripo.result }
    }
  } else {
    const reused3d = bp.transform("封装已有 3D 角色与武器模型引用", { plan: input.plan }, ({ plan }) => {
      const p = plan || {}
      let leftPath = ""
      if (p.dualWield && p.existingWeaponGlb) leftPath = p.existingWeaponGlb
      return {
        charFile: { kind: "file", path: p.existingRiggedGlb || "" },
        rightFile: { kind: "file", path: p.existingWeaponGlb || "" },
        leftFile: { kind: "file", path: leftPath },
      }
    })
    const charRef = bp.jsonGet("提取已有角色模型", { source: reused3d.json, path: "charFile" })
    const rightRef = bp.jsonGet("提取已有主手武器", { source: reused3d.json, path: "rightFile" })
    const leftRef = bp.jsonGet("提取已有副手武器", { source: reused3d.json, path: "leftFile" })
    return { characterModel: charRef.value, rightWeaponModel: rightRef.value, leftWeaponModel: leftRef.value }
  }
})

const stage2_iterative_polish_loop = subgraph("阶段 2 · 多职业自适应精修、自动布料物理与视觉评审闭环", {
  id: "stage2_iterative_polish_loop",
  inputs: {
    plan: "JSON",
    characterModel: "File",
    rightWeaponModel: "File",
    leftWeaponModel: "File",
    priorFeedback: "JSON",
  },
  outputs: { fixedModel: "File", polishReport: "JSON" },
}, (bp, input) => {
  const modeMeta = bp.transform("解析精修模式与初始调参状态", {
    plan: input.plan,
    characterModel: input.characterModel,
    rightWeaponModel: input.rightWeaponModel,
    leftWeaponModel: input.leftWeaponModel,
    priorFeedback: input.priorFeedback,
  }, ({ plan, characterModel, rightWeaponModel, leftWeaponModel, priorFeedback }) => {
    const p = plan || {}
    const fb = priorFeedback || {}
    const cid = p.characterId || "hero"
    const mode = String(p.polishMode || "auto-loop").trim().toLowerCase()
    const outRoot = p.outputRoot || ("output/universal-" + cid)
    const qaDir = outRoot + "/qa"
    const inChar = (characterModel && characterModel.path) || p.existingRiggedGlb || ""
    const inWeaponR = (rightWeaponModel && rightWeaponModel.path) || p.existingWeaponGlb || ""
    const inWeaponL = (leftWeaponModel && leftWeaponModel.path) || ""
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
      reuseGlb: inChar,
      inChar,
      inWeaponR,
      inWeaponL,
      maxRounds: Number(p.maxOptimizeRounds) || 3,
      initLoopState: {
        round: 0,
        passed: false,
        fixedGlbPath: outRoot + "/" + cid + "_polished.glb",
        tuning: fb.lastTuning || {},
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
        let inputModel = m.inChar
        if (st.round > 0 && st.usedTaFix) inputModel = m.outBlend
        return {
          cfgPath: m.cfgPath,
          qaJson: m.qaJson,
          qaDir: m.qaDir,
          blenderExe: m.blenderExe,
          blenderArgs: "--background --python-exit-code 1 --python blender-scripts/universal_character_pipeline.py -- --config " + m.cfgPath,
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
            tuning: st.tuning || {},
          },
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
        sheets: qaShots.images,
      }, ({ plan, qa, state, round, sheets }) => {
        if (!Array.isArray(sheets) || !sheets.some(img => img && img.name === "qa-contact-sheet.png")) {
          throw new Error("本轮缺少 qa-contact-sheet.png，已停止视觉评审。请检查 Blender 渲染日志。")
        }
        const p = plan || {}
        const st = state || {}
        return [
          "你是极其严格的 3D 角色动作与物理视觉评审总监（第 " + round + " 轮）。请结合附带的 3x4 多姿势审图拼图与数值报告，逐项审视：",
          "1. 武器握持贴合与比例（是否过大/过钝/脱手）",
          "2. 副手（左手）姿态自然度（是否垂腕、僵直、穿胸）",
          "3. 三连击衔接（combo_1 末帧 vs combo_2 首帧，combo_2 末帧 vs combo_3 首帧，是否无缝）",
          "4. 动作力量感（蓄力、前冲/跃起、挥斩弧度）",
          "5. 穿模与出框检查（头部、躯干、地面、画幅顶边）",
          "6. 头发/头饰流苏/裙摆布料 120Hz 物理飘动自然度与防穿腿效果",
          "7. 上轮人工反馈：" + (st.humanComment || "无"),
          "职业/体型：" + (p.weaponClass || "one_hand_blade") + " / " + (p.bodyType || "auto"),
          "只根据所附图片和报告评审，不运行命令、不另行生成素材。仅输出 JSON 对象，必填 passed（布尔）、score（数字）、nextAction、defects（字符串数组）、summary（字符串）。无修模指令时省略 taInstructions，需要修模时用一段字符串说明。",
          "数值报告：" + JSON.stringify(qa || {}),
          "当前调参：" + JSON.stringify(st.tuning || {}),
          "路由规则：若仅需武器比例/手腕角度/跳跃幅度/前冲距离/安全间隙/布料物理强度微调，nextAction 填 \"tune_params\" 并给出 tuningPatch（weaponScaleMul/leftSupinateOffsetDeg/leftElbowOffsetDeg/lungeMul/leapMul/headClearanceMul/floorMarginMul/physicsStrengthMul）；若有网格粘连/脏权重缺陷填 \"ta_mesh_fix\" 并给出 taInstructions；全部达标且 maxSeamMm <= 0.15 则 passed=true, nextAction=\"pass\"。",
        ].join("\n")
      })

      const critic = bp.agent("多模态视觉质检评审员 (Critic)", {
        prompt: criticPrompt.text,
        images: qaShots.images,
        outputFormat: "json-schema",
        outputSchema: "{\"type\":\"object\",\"required\":[\"passed\",\"score\",\"nextAction\",\"defects\",\"summary\"],\"properties\":{\"passed\":{\"type\":\"boolean\"},\"score\":{\"type\":\"number\"},\"nextAction\":{\"type\":\"string\",\"enum\":[\"pass\",\"tune_params\",\"ta_mesh_fix\"]},\"defects\":{\"type\":\"array\",\"items\":{\"type\":\"string\"}},\"tuningPatch\":{\"type\":\"object\"},\"taInstructions\":{\"type\":[\"string\",\"array\"],\"items\":{\"type\":\"string\"}},\"summary\":{\"type\":\"string\"}}}",
      })

      const decision = bp.transform("合并评审结论与参数补丁", {
        verdict: critic.json,
        qa: qaDoc.document,
        state,
        round,
        meta: modeMeta.json,
      }, ({ verdict, qa, state, round, meta }) => {
        const v = verdict || {}
        if (Array.isArray(v.taInstructions)) v.taInstructions = v.taInstructions.join("\n").trim()
        const q = qa || {}
        const st = state || {}
        let seamVal = 0
        if (q.maxSeamMm != null) seamVal = Number(q.maxSeamMm)
        const isDone = Boolean(v.passed) && seamVal <= 0.15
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
        blenderArgs: "--background --python-exit-code 1 --python blender-scripts/universal_character_pipeline.py -- --config " + m.cfgPath,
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
        "- 角色 ID / 职业 / 体型：" + (p.characterId || "hero") + " / " + (p.weaponClass || "one_hand_blade") + " / " + (p.bodyType || "auto"),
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

export default workflow("hero · 01:32 续跑（复用两份 GLB）", {
  description: "无需准备任何外部 JSON！直接在画布选四视图/武器图（或填已有 GLB）、选职业/主题色/缩放即可一键完成：Tripo 3D 建模绑骨 → 自动布料/头发/头饰 120Hz 物理 → 多模态视觉评审闭环打磨 → 标准 Spine 4.1 资产输出。",
  inputs: {
    characterId: "Text",
    weaponClass: "Text",
    bodyType: "Text",
    vfxTheme: "Text",
    heroScale: "Number",
    enablePhysics: "Boolean",
    polishMode: "Text",
    existingRiggedGlb: "Text",
    existingWeaponGlb: "Text",
  },
  outputs: {
    deliveryManifest: "JSON",
    skeletonFile: "File",
    atlasFile: "File",
    textureFile: "File",
  },
}, (bp, input) => {
  // === 左侧直观画布面板：直接点选图片与参数，无需任何外部 JSON ===
  const uiCharId = bp.text("1. 角色名称 (characterId)", { text: "hero-resume-0132" })
  const uiWeaponClass = bp.text("2. 职业 (one_hand_blade | greatsword_polearm | staff_caster | dual_blade)", { text: "one_hand_blade" })
  const uiBodyType = bp.text("3. 体型 (auto 自动识别 | chibi | adult)", { text: "auto" })
  const uiVfxTheme = bp.text("4. 特效色 (purple_lotus | frost_moon | crimson_flame | arcane_gold | jade_wind)", { text: "purple_lotus" })
  const uiHeroScale = bp.number("5. Spine 缩放 (Q版建议 1.15，成比例 1.0)", { value: 1.0 })
  const uiEnablePhysics = bp.boolean("6. 自动布料 / 头发 / 头饰 120Hz 物理", { value: true })
  const uiPolishMode = bp.text("7. 精修模式 (auto-loop 闭环 | procedural 快速 | agent | skip)", { text: "auto-loop" })
  const uiExistingChar = bp.text("8. 已有绑骨模型 .glb（留空则自动用四视图 Tripo 建模）", { text: "output/recovery-0132/character.glb" })
  const uiExistingWeapon = bp.text("9. 已有武器模型 .glb（留空则自动用武器图 Tripo 建模）", { text: "output/recovery-0132/prop.glb" })

  const resolvedPlan = bp.transform("合并画布参数与内置多职业预设（零外部 JSON）", {
    inId: input.characterId, uiId: uiCharId.text,
    inCls: input.weaponClass, uiCls: uiWeaponClass.text,
    inBody: input.bodyType, uiBody: uiBodyType.text,
    inTheme: input.vfxTheme, uiTheme: uiVfxTheme.text,
    inScale: input.heroScale, uiScale: uiHeroScale.value,
    inPhys: input.enablePhysics, uiPhys: uiEnablePhysics.value,
    inMode: input.polishMode, uiMode: uiPolishMode.text,
    inCharGlb: input.existingRiggedGlb, uiCharGlb: uiExistingChar.text,
    inWeapGlb: input.existingWeaponGlb, uiWeapGlb: uiExistingWeapon.text,
  }, (x) => {
    const pickTxt = (a, b, fb) => String(a || "").trim() || String(b || "").trim() || fb
    const cid = pickTxt(x.inId, x.uiId, "hero")
    const wClass = pickTxt(x.inCls, x.uiCls, "one_hand_blade")
    const bType = pickTxt(x.inBody, x.uiBody, "auto")
    const themeName = pickTxt(x.inTheme, x.uiTheme, "purple_lotus")
    const polishMode = pickTxt(x.inMode, x.uiMode, "auto-loop")
    const existingRiggedGlb = pickTxt(x.inCharGlb, x.uiCharGlb, "")
    const existingWeaponGlb = pickTxt(x.inWeapGlb, x.uiWeapGlb, "")
    const scaleRaw = Number(x.inScale) > 0 && Number(x.inScale) || Number(x.uiScale) || 1.0
    const physOn = x.inPhys != null && Boolean(x.inPhys) || (x.inPhys == null && x.uiPhys !== false)

    const clsMap = {
      one_hand_blade: { dualWield: false, vfxPreset: "blade_combo", fps: 24, hits: [0.39, 0.61, 0.31, 0.43, 0.47] },
      greatsword_polearm: { dualWield: false, vfxPreset: "greatsword_polearm", fps: 22, hits: [0.44, 0.62, 0.34, 0.46, 0.52] },
      staff_caster: { dualWield: false, vfxPreset: "arcane_mage", fps: 22, hits: [0.42, 0.58, 0.34, 0.45, 0.52] },
      dual_blade: { dualWield: true, vfxPreset: "dual_assassin", fps: 24, hits: [0.38, 0.60, 0.30, 0.42, 0.46] },
    }
    const themeMap = {
      purple_lotus: { vfxColor: "#c984ff", outlineColor: "#24191e" },
      frost_moon: { vfxColor: "#66dcff", outlineColor: "#16212c" },
      crimson_flame: { vfxColor: "#ff6a4d", outlineColor: "#2b1616" },
      arcane_gold: { vfxColor: "#ffd866", outlineColor: "#282016" },
      jade_wind: { vfxColor: "#5cf2b4", outlineColor: "#152620" },
    }
    const cls = clsMap[wClass] || clsMap.one_hand_blade
    const theme = themeMap[themeName] || themeMap.purple_lotus
    const h = cls.hits
    const clip = (n, fps, maxFrames, hitAt) => ({ source: n, spineName: n, fps, maxFrames, events: hitAt != null && [{ name: "hit", progress: hitAt }] || [] })
    const animations = [
      clip("idle", 14, 28, null), clip("run", 18, 24, null), clip("hurt", 18, 22, null),
      clip("attack", cls.fps, 28, h[0]), clip("combo_1", cls.fps, 24, h[1]), clip("combo_2", cls.fps, 24, h[2]),
      clip("combo_3", cls.fps, 34, h[3]), clip("skill", 20, 30, h[4]), clip("victory", 14, 28, null),
    ]
    const outRoot = "output/universal-" + cid
    const spineOutDir = outRoot + "/spine-" + cid
    let zoom = 0.88
    if (bType === "adult") zoom = 0.84
    if (bType === "chibi") zoom = 0.90
    return {
      characterId: cid, weaponClass: wClass, bodyType: bType, vfxTheme: themeName,
      dualWield: cls.dualWield, polishMode, existingRiggedGlb, existingWeaponGlb,
      needTripo: !existingRiggedGlb, blenderExe: "E:\\Blender 5.1\\blender.exe",
      outputRoot: outRoot, spineOutDir,
      manifestPath: spineOutDir + "/delivery-manifest.json",
      feedbackPath: outRoot + "/human-feedback.json",
      maxOptimizeRounds: 3,
      physics: { enabled: physOn, autoRigClothHairHeadpiece: physOn, strength: 1.0 },
      animationConfig: { events: { hit: {} }, animations },
      renderConfig: {
        skeletonName: cid, frameSize: 448, heroScale: scaleRaw, viewAngle: "custom",
        yawDeg: 55, pitchDeg: 4, zoom, shading: "flat2d", outlineMode: "tinted",
        outlineWidth: 2, outlineColor: theme.outlineColor, interiorInk: 0.22,
        flatness: 0.65, sharpen: 0.58, physicsEnabled: false,
        vfxPreset: cls.vfxPreset, vfxColor: theme.vfxColor,
      },
    }
  })

  const feedbackPath = bp.jsonGet("提取历史人工反馈路径", { source: resolvedPlan.json, path: "feedbackPath" })
  const priorFeedback = bp.readJson("读取上次人工反馈与调参记忆（若无自动跳过）", { path: feedbackPath.text, allowMissing: true })

  try {
    const assets3d = bp.call("阶段 1 · 获取或 Tripo 3.1 建模 3D 角色与武器", stage1_acquire_3d, {
      plan: resolvedPlan.json,
    })

    const polished = bp.call("阶段 2 · 多职业自适应精修、自动布料物理与视觉评审闭环", stage2_iterative_polish_loop, {
      plan: resolvedPlan.json,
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
        pipeline: "Universal Zero-JSON 3D -> Auto Cloth/Hair Physics & Visual QA Loop -> Spine 4.1",
        characterId: (plan && plan.characterId) || "hero",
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
// @bp-meta {"plugins":[{"id":"model3d-viewer","name":"3D 模型与 Mixamo 动作浏览器","namespace":"model3d","nodeTypes":["model3d.preview"],"repository":"https://github.com/example/bp-plugin-model3d-viewer","version":"1.1.2"},{"id":"spine-viewer","name":"Spine 4.1 骨骼资源与 3D 转 Spine 扩展","namespace":"spine","nodeTypes":["spine.export-from-3d","spine.preview"],"repository":"https://github.com/example/bp-plugin-spine-viewer","version":"1.3.0"},{"id":"comfy-workflow","name":"ComfyUI 工作流扩展","namespace":"comfy","nodeTypes":["comfy.workflow"],"repository":"https://github.com/example/bp-plugin-comfy-workflow","version":"1.1.2"}],"positions":{"animCfg":[2040,280],"assets3d":[1080,0],"catch":[3990,250],"debug.log":[4240,0],"deliveryManifest":[3160,0],"fb3d":[2310,0],"feedbackPath":[570,0],"file.write-json":[3710,370],"file.write-json_2":[3990,0],"file.write-json_3":[2730,0],"finalFb":[3710,0],"finalGate":[3440,0],"manifestPath":[3440,280],"polished":[1350,0],"preview3d":[1630,0],"priorFeedback":[830,0],"renderCfg":[2040,550],"resolvedPlan":[290,0],"review3d":[2040,0],"spineDir":[2040,830],"spineExport":[2310,370],"spineView":[2730,250],"start":[0,0],"uiBodyType":[0,530],"uiCharId":[0,150],"uiEnablePhysics":[0,1080],"uiExistingChar":[0,1460],"uiExistingWeapon":[0,1640],"uiHeroScale":[0,900],"uiPolishMode":[0,1270],"uiVfxTheme":[0,710],"uiWeaponClass":[0,340],"wf_out":[2730,610]},"subgraphs":{"stage1_acquire_3d":{"positions":{"backView":[1550,680],"branch":[500,0],"branch_2":[1300,0],"branch_3":[2110,0],"charRef":[1040,280],"debug.log":[1550,0],"debug.log_2":[1550,250],"dualWield":[2110,460],"enablePbr":[1550,1240],"existingWeapon":[500,180],"frontView":[1550,490],"hasWeaponFile":[760,0],"leftPack":[2360,0],"leftRef":[1040,830],"leftTripo":[2660,150],"leftView":[1550,860],"needTripo":[250,0],"reuseWeapon":[1040,0],"reused3d":[760,370],"rightRef":[2110,180],"rightRef_2":[1040,550],"rightView":[1550,1050],"sg_in":[0,0],"sg_out":[2660,0],"sg_out_2":[2940,0],"sg_out_3":[1300,180],"tripoChar":[1810,0],"tripoWeapon":[2360,370],"weaponView":[1300,340]}},"stage2_iterative_polish_loop":{"positions":{"agentPrompt":[1590,0],"agentRef":[2160,0],"ai.agent":[4070,0],"branch":[790,0],"branch_2":[3560,0],"branch_3":[3820,150],"branch_4":[1040,310],"branch_5":[1310,0],"cfgPath":[1590,1560],"critic":[3270,0],"criticPrompt":[2980,0],"decision":[2700,280],"exeArgs":[1870,2450],"exePath":[1870,2180],"fFile":[1590,1840],"fRef":[1870,1620],"fRep":[1590,2110],"file.write-json":[1870,430],"file.write-json_2":[1870,670],"finalLoopPack":[1310,550],"fixedRef":[2700,670],"flow.break":[3820,0],"flow.loop-state":[3270,430],"initSt":[790,460],"isAgent":[1040,490],"isAutoLoop":[530,0],"isDone":[3270,610],"isProc":[790,740],"loopRes":[1040,0],"maxR":[790,180],"modeMeta":[250,0],"needTa":[3560,180],"nextSt":[2980,550],"procPack":[1310,920],"qaDoc":[2440,150],"qaPath":[2160,1470],"qaReport":[2440,370],"qaShots":[2700,0],"rArgs":[1870,1350],"rCfg":[1590,730],"rCfgPath":[1590,1010],"rDoc":[1870,1900],"rExe":[1870,1070],"rQaDir":[2440,590],"rQaJson":[2160,1190],"roundPrep":[1310,180],"runCfg":[1590,1280],"sg_in":[0,0],"sg_out":[1870,920],"sg_out_2":[2980,400],"sg_out_3":[2440,0],"sg_out_4":[2160,700],"skipPack":[1590,370],"system.exec":[2160,370],"system.exec_2":[2160,860],"taAgent":[1870,0],"taMsg":[3820,340]}}}}
