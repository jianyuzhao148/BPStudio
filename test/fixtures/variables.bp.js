export default workflow("变量读写示例", { demo: true, variables: [{ id: "report-title", name: "报告标题", type: "Text", defaultValue: "初始标题" }] }, (bp) => {
  const get = bp.varGet({ variableId: "report-title" })
  bp.writeText("写入默认值", { id: "before", text: get.value, filename: "before.txt" })
  bp.varSet({ id: "set", variableId: "report-title", value: "已更新的标题" })
  bp.writeText("写入新值", { id: "after", text: get.value, filename: "after.txt" })
})
// @bp-meta {"positions":{"start":[0,0],"before":[200,0],"set":[440,0],"after":[700,0],"get":[0,230]}}
