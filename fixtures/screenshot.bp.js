export default workflow("截图对比", { demo: true }, (bp) => {
  const reference = bp.readImage("设计图", { filename: "design.png" })
  const actual = bp.readImage("运行截图", { filename: "runtime.png" })
  const list = bp.list({ images: [reference.image, actual.image] })
  const agent = bp.agent({ agentId: "agent-codex", agentName: "Codex 代码助手", provider: "codex", maxSteps: 8, prompt: "比较两张截图并列出布局差异。", images: list.items })
  bp.writeText({ id: "write", filename: "compare-report.md", text: agent.response })
})
// @bp-meta {"positions":{"start":[0,26],"reference":[0,191],"actual":[0,365],"list":[243,252],"agent":[456,91],"write":[706,279]}}
