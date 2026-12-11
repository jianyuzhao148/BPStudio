export default workflow("资源清单 AI 质检与发布审批 Demo", {
  description: "演示循环聚合、AI 质检（可 Pin Mock）与人工核查审批双分支的完整白盒蓝图",
  inputs: {
    targetName: "Text",
    items: "Text[]",
  },
  outputs: {
    status: "Text",
    summary: "Text",
    report: "JSON",
  },
}, (bp, input) => {
  // 1. 宏观控制边界：逐项规范化资源清单并通过循环原生 state 聚合
  const batch_check = bp.forEach("逐项校验资源命名", input.items, {
    id: "batch_check",
    concurrency: 1,
    initialState: [],
  }, (item, index, state) => {
    const normalized = bp.transform("检查单项资源格式", { item, index, state }, ({ item, index, state }) => {
      const name = String(item || "").trim()
      const valid = /\.(png|jpg|glb|fbx|json|atlas)$/i.test(name) && !/\s/.test(name)
      return [...(state || []), { index, name, valid }]
    })
    bp.setLoopState("累加质检清单", normalized.result)
  })

  // 2. 纯内存变换：整理清单统计并构造 AI 审阅输入
  const manifest_summary = bp.transform("汇总清单并构造提示词", {
    targetName: input.targetName,
    entries: batch_check.finalState,
  }, ({ targetName, entries }) => {
    const list = Array.isArray(entries) ? entries : []
    const invalid = list.filter((e) => !e.valid).map((e) => e.name)
    return {
      targetName,
      total: list.length,
      validCount: list.length - invalid.length,
      invalid,
      prompt: `请审阅资源包 ${targetName}（共 ${list.length} 项，命名异常 ${invalid.length} 项：${invalid.join(", ") || "无"}），给出是否建议放行与评分。`,
    }
  })

  // 3. 成本边界（🟡）：AI 质检（测试时可通过 --pin / pins 零成本 Mock）
  const ai_review = bp.agent("AI 风险评估", {
    id: "ai_review",
    prompt: manifest_summary.text,
    outputFormat: "json-schema",
    outputSchema: '{"type":"object","properties":{"pass":{"type":"boolean"},"score":{"type":"number"},"reason":{"type":"string"}},"required":["pass","score","reason"]}',
  })

  // 4. 人工介入边界（🟣）：发布前人工核查门禁（测试时可用 pausePolicy=approve|reject 覆盖双分支）
  const human_gate = bp.pause("发布前人工核查", {
    id: "human_gate",
    data: ai_review.response,
    note: "请复核 AI 质检报告，确认无误后点击通过放行，否则驳回并填写整改意见。",
  })

  if (human_gate.approved) {
    const approve_report = bp.transform("生成放行发布报告", {
      manifest: manifest_summary.json,
      aiReport: ai_review.json,
      comment: human_gate.comment,
    }, ({ manifest, aiReport, comment }) => ({
      status: "released",
      targetName: manifest?.targetName || "",
      total: manifest?.total || 0,
      aiScore: aiReport?.score ?? null,
      aiPass: aiReport?.pass ?? null,
      reviewerComment: comment || "OK",
    }))
    bp.log("记录放行日志", {
      id: "log_approved",
      value: approve_report.text,
      label: "RELEASED",
    })
    return {
      status: "released",
      summary: `已放行发布：${approve_report.text}`,
      report: approve_report.json,
    }
  } else {
    const reject_report = bp.transform("生成驳回整改单", {
      manifest: manifest_summary.json,
      aiReport: ai_review.json,
      comment: human_gate.comment,
    }, ({ manifest, aiReport, comment }) => ({
      status: "rejected",
      targetName: manifest?.targetName || "",
      invalid: manifest?.invalid || [],
      aiScore: aiReport?.score ?? null,
      reviewerComment: comment || "人工驳回",
    }))
    bp.log("记录驳回日志", {
      id: "log_rejected",
      value: reject_report.text,
      label: "REJECTED",
    })
    return {
      status: "rejected",
      summary: `已驳回发布：${reject_report.text}`,
      report: reject_report.json,
    }
  }
})
// @bp-meta {"positions":{"ai_review":[770,0],"approve_report":[1330,0],"batch_check":[210,0],"flow.loop-state":[770,370],"human_gate":[1060,0],"log_approved":[1610,0],"log_rejected":[1610,250],"manifest_summary":[480,0],"normalized":[480,370],"reject_report":[1330,370],"start":[0,0],"text":[1610,740],"text_2":[1610,1170],"tpl":[1610,490],"tpl_2":[1610,920],"wf_out":[1900,0],"wf_out_2":[1900,150]}}
