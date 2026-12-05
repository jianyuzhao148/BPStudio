export default workflow("Codex 询问今天天气", { variables: [{ id: "29cf0fae-a222-4247-a5e7-85b1101e8961", name: "新变量", type: "Text", defaultValue: "" }] }, (bp) => {
  const prompt = bp.text("提示词", { text: "今天天气怎么样？如果你无法直接联网获取实时定位，请说明原因并给出通用的查看天气方式与出行建议。" })
  try {
    const codex = bp.agent("Codex 天气助手", {
      agentId: "agent-codex",
      agentName: "Codex 代码助手",
      provider: "codex",
      systemPrompt: "你是一个简洁友好的助手，请直接用中文回答用户的问题。",
      maxSteps: 4,
      prompt: prompt.text,
    })
    const review = bp.pause({ id: "0db1514f-3b7d-4c34-a0bb-b716d4f65518", data: codex.response, note: "请核查上游结果，确认无误后继续执行。" })
    if (review.approved) {
      bp.varSet({ id: "fc4b9303-2a1c-4891-94ba-9341ef6a5822", variableId: "29cf0fae-a222-4247-a5e7-85b1101e8961", value: review.value })
      bp.log("输出 Codex 回复", { id: "log_ok", value: codex.response, label: "Codex 回复", level: "good" })
    }
  } catch (err) {
    bp.log("输出错误信息", { id: "log_err", value: err, label: "调用失败", level: "error" })
  }
})
// @bp-meta {"positions":{"start":[10,40],"prompt":[10,210],"codex":[300,60],"log_ok":[860,-60],"log_err":[660,240],"0db1514f-3b7d-4c34-a0bb-b716d4f65518":[580,-210],"fc4b9303-2a1c-4891-94ba-9341ef6a5822":[820,-290]},"comments":[{"id":"comment-codex-weather","title":"Codex 天气问答（支持订阅认证 / API Key）","x":-20,"y":-30,"width":890,"height":440}]}
