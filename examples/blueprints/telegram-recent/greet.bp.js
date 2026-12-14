export default workflow("生成欢迎语", {
  description: "为指定姓名的新成员生成一句欢迎语。name 是新成员姓名。",
  inputs: { name: "Text" },
  outputs: { greeting: "Text" }
}, (bp, input) => {
  return { greeting: `欢迎加入，${input.name}！` }
})
// @bp-meta {"positions":{"start":[0,0],"tpl":[210,0],"wf_out":[470,0]}}
