"use strict"
const { pin } = require("../sdk/node.cjs")

module.exports = {
  group: "变量",
  nodes: [
    {
      id: "data.variable.get", label: "取值", glyph: "variable", mode: "pure", width: 184, variableAccess: "get",
      audit: { tier: "pure", label: "读变量" },
      script: { alias: "varGet", defaultOutput: "value" },
      steps: [{ id: "read", label: "读取变量" }],
      async run(ctx) {
        const value = await ctx.step("read", () => ctx.getVariable(ctx.node.config.variableId))
        return { outputs: { value } }
      },
    },
    {
      id: "data.variable.set", label: "赋值", glyph: "variable", mode: "action", width: 194, variableAccess: "set",
      audit: { tier: "pure", label: "写变量" },
      script: { alias: "varSet", defaultOutput: "value" },
      inputs: [pin("in", "执行", "Exec", true)], outputs: [pin("done", "完成", "Exec")],
      steps: [{ id: "write", label: "更新变量" }],
      async run(ctx) {
        const value = await ctx.step("write", async () => {
          const input = await ctx.input("value")
          ctx.setVariable(ctx.node.config.variableId, input)
          return input
        })
        return { outputs: { value }, next: "done" }
      },
    },
  ],
}
