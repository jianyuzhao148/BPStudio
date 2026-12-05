"use strict"
const { IMAGE_EXTS, pin, field, action, describe } = require("../sdk/node.cjs")

const execIn = pin("in", "执行", "Exec", true)
const done = pin("done", "完成", "Exec")
const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

module.exports = {
  group: "文件与格式",
  nodes: [
    {
      id: "file.image", label: "读取图片", glyph: "image", style: "file", mode: "pure", width: 172,
      audit: { tier: "pure", label: "只读图片" },
      script: { alias: "readImage", paramAliases: { path: "filename" } },
      inputs: [], outputs: [pin("image", "图片", "Image")],
      defaults: { filename: "" },
      summary: { field: "filename" },
      fields: [field("filename", "图片路径", "Text", "file", { canvas: "image", required: "尚未设置图片路径" })],
      fileImport: { field: "filename", extensions: [...IMAGE_EXTS] },
      steps: describe(["path", "reference"], ["解析文件名", "准备图片引用"]),
      async run(ctx) {
        const path = await ctx.step("path", () => configs(ctx, "filename", ""), (value) => value || "未设置文件")
        const image = await ctx.step("reference", () => ctx.services.image(path))
        return { outputs: { image } }
      },
    },
    {
      id: "file.save-image", label: "保存图片", glyph: "image", style: "file", mode: "action", width: 172,
      audit: { tier: "side-effect", label: "写入磁盘" },
      script: { alias: "saveImage" },
      inputs: [execIn, pin("image", "图片", "Image"), pin("path", "路径", "Text")],
      outputs: [done, pin("saved", "已保存", "Image")],
      defaults: { path: "output.png" },
      summary: { field: "path" },
      fields: [field("path", "输出路径")],
      steps: describe(["input", "write"], ["读取图片引用", "保存图片文件"]),
      async run(ctx) {
        const image = await ctx.step("input", async () => {
          const value = await ctx.input("image")
          if (!value) throw new Error("保存图片需要连接图片输入")
          return value
        })
        const path = (await ctx.input("path")) || configs(ctx, "path", "output.png")
        const saved = await ctx.step("write", async () => {
          const output = await ctx.services.saveImage(image, path, ctx.signal)
          ctx.log("保存图片" + (ctx.services.demo ? "（演示）" : "") + " · " + output.path)
          return output
        }, (result) => result.path)
        return action({ saved })
      },
    },
    {
      id: "file.read", label: "读取文本", glyph: "file", style: "file", mode: "action", width: 168,
      audit: { tier: "pure", label: "只读文件" },
      script: { alias: "readText" },
      inputs: [execIn, pin("path", "路径", "Text")],
      outputs: [done, pin("text", "正文", "Text")],
      summary: { field: "path" },
      fields: [field("path", "文件路径", "Text", "file", { required: "尚未设置文件路径" })],
      fileImport: { field: "path", extensions: ["txt", "md", "markdown", "log", "csv", "tsv", "yaml", "yml", "toml", "ini"] },
      steps: describe(["read"], ["读取文本"]),
      async run(ctx) {
        const text = await ctx.step("read", async () => ctx.services.readText(await ctx.input("path")), (value) => value.length + " 字符")
        return action({ text })
      },
    },
    {
      id: "file.write", label: "写入文本", glyph: "file", style: "file", mode: "action", width: 168,
      audit: { tier: "side-effect", label: "写入磁盘" },
      script: { alias: "writeText", paramAliases: { path: "filename", content: "text" } },
      inputs: [execIn, pin("text", "内容", "Text"), pin("filename", "输出路径", "Text")],
      outputs: [done],
      defaults: { filename: "compare-report.md" },
      summary: { field: "filename" },
      fields: [field("filename", "输出路径"), field("text", "写入内容", "Text", "textarea")],
      steps: describe(["input", "write"], ["检查文本输入", "写入文本文件"]),
      async run(ctx) {
        const text = await ctx.step("input", async () => {
          const value = await ctx.input("text")
          if (typeof value !== "string") throw new Error("写入文本需要连接文本输入")
          return value
        }, (value) => value.length + " 字符")
        const path = (await ctx.input("filename")) || configs(ctx, "filename", "compare-report.md")
        await ctx.step("write", async () => {
          await ctx.services.writeText(path, text, ctx.signal)
          ctx.log("写入文本" + (ctx.services.demo ? "（演示）" : "") + " · " + path)
        }, () => path)
        return action()
      },
    },
    {
      id: "file.json", label: "读取 JSON", glyph: "code", style: "xml", mode: "action", width: 168,
      audit: { tier: "pure", label: "只读文件" },
      script: { alias: "readJson" },
      inputs: [execIn, pin("path", "路径", "Text")],
      outputs: [done, pin("document", "文档", "JSON")],
      defaults: { allowMissing: false },
      summary: { field: "path" },
      fields: [
        field("path", "JSON 路径", "Text", "file", { required: "尚未设置文件路径" }),
        field("allowMissing", "文件不存在时", "Boolean", "select", {
          options: [[false, "报错中断（默认）"], [true, "返回空对象 {}（适合首次读取记忆）"]],
        }),
      ],
      fileImport: { field: "path", extensions: ["json"] },
      steps: describe(["read"], ["读取并解析 JSON"]),
      async run(ctx) {
        const allowMissing = configs(ctx, "allowMissing", false) === true
        const document = await ctx.step("read", async (report) => {
          const targetPath = await ctx.input("path")
          let text
          try {
            text = await ctx.services.readText(targetPath)
          } catch (error) {
            if (allowMissing && error?.code === "ENOENT") {
              report("文件尚不存在，返回空对象 {}")
              ctx.log("JSON 文件尚不存在，返回空对象 {} · " + targetPath)
              return {}
            }
            throw error
          }
          return JSON.parse(text.replace(/^\uFEFF/, ""))
        })
        return action({ document })
      },
    },
    {
      id: "file.write-json", label: "写入 JSON", glyph: "code", style: "xml", mode: "action", width: 168,
      audit: { tier: "side-effect", label: "写入磁盘" },
      script: { alias: "writeJson", paramAliases: { data: "document", json: "document" } },
      inputs: [execIn, pin("document", "文档", "JSON"), pin("path", "路径", "Text")],
      outputs: [done],
      defaults: { path: "output.json" },
      summary: { field: "path" },
      fields: [field("path", "输出路径")],
      steps: describe(["write"], ["格式化并保存 JSON"]),
      async run(ctx) {
        const document = await ctx.input("document")
        const path = (await ctx.input("path")) || configs(ctx, "path", "output.json")
        await ctx.step("write", async () => {
          await ctx.services.writeText(path, JSON.stringify(document, null, 2), ctx.signal)
          ctx.log("写入 JSON" + (ctx.services.demo ? "（演示）" : "") + " · " + path)
        }, () => path)
        return action()
      },
    },
    {
      id: "excel.read", label: "读取 Excel", glyph: "table", style: "excel", mode: "action", width: 168,
      audit: { tier: "pure", label: "只读文件" },
      script: { alias: "readExcel" },
      inputs: [execIn, pin("path", "路径", "Text")],
      outputs: [done, pin("rows", "数据行", "Record[]")],
      defaults: { path: "data.xlsx" },
      summary: { field: "path" },
      fields: [field("path", "工作簿路径", "Text", "file", { required: "尚未设置文件路径" })],
      fileImport: { field: "path", extensions: ["xlsx", "xlsm"] },
      steps: describe(["path", "read"], ["解析工作簿路径", "读取表头和数据行"]),
      async run(ctx) {
        const path = await ctx.step("path", () => ctx.input("path"), (value) => value)
        const rows = await ctx.step("read", () => ctx.services.readExcel(path), (value) => value.length + " 行")
        return action({ rows })
      },
    },
    {
      id: "excel.write", label: "写入 Excel", glyph: "table", style: "excel", mode: "action", width: 168,
      audit: { tier: "side-effect", label: "写入磁盘" },
      script: { alias: "writeExcel" },
      inputs: [execIn, pin("rows", "数据行", "Record[]"), pin("path", "路径", "Text")],
      outputs: [done],
      defaults: { path: "output.xlsx" },
      summary: { field: "path" },
      fields: [field("path", "输出工作簿路径")],
      steps: describe(["input", "write"], ["校验数据行", "写入工作簿"]),
      async run(ctx) {
        const rows = await ctx.step("input", async () => (await ctx.input("rows")) ?? [], (value) => value.length + " 行")
        const path = (await ctx.input("path")) || configs(ctx, "path", "output.xlsx")
        await ctx.step("write", async () => {
          await ctx.services.writeExcel(path, rows, ctx.signal)
          ctx.log("写入 Excel" + (ctx.services.demo ? "（演示）" : "") + " · " + path)
        }, () => path)
        return action()
      },
    },
    {
      id: "xml.load", label: "加载 XML", glyph: "code", style: "xml", mode: "action", width: 168,
      audit: { tier: "pure", label: "只读文件" },
      script: { alias: "readXml" },
      inputs: [execIn, pin("path", "路径", "Text")],
      outputs: [done, pin("document", "文档", "XML")],
      defaults: { path: "document.xml" },
      summary: { field: "path" },
      fields: [field("path", "XML 路径", "Text", "file", { required: "尚未设置文件路径" })],
      fileImport: { field: "path", extensions: ["xml"] },
      steps: describe(["path", "parse"], ["解析文件路径", "解析 XML 文档"]),
      async run(ctx) {
        const path = await ctx.step("path", () => ctx.input("path"), (value) => value)
        const document = await ctx.step("parse", () => ctx.services.readXml(path))
        return action({ document })
      },
    },
    {
      id: "xml.save", label: "保存 XML", glyph: "code", style: "xml", mode: "action", width: 168,
      audit: { tier: "side-effect", label: "写入磁盘" },
      script: { alias: "writeXml", paramAliases: { doc: "document" } },
      inputs: [execIn, pin("document", "文档", "XML"), pin("path", "路径", "Text")],
      outputs: [done],
      defaults: { path: "output.xml" },
      summary: { field: "path" },
      fields: [field("path", "输出路径")],
      steps: describe(["write"], ["保存 XML"]),
      async run(ctx) {
        const outPath = (await ctx.input("path")) || configs(ctx, "path", "output.xml")
        await ctx.step("write", async () => ctx.services.writeXml(outPath, await ctx.input("document"), ctx.signal))
        return action()
      },
    },
    {
      id: "file.reference", label: "文件引用", glyph: "file", style: "file", mode: "pure", width: 168,
      audit: { tier: "pure", label: "只读引用", inlineable: true },
      script: { alias: "fileRef" },
      inputs: [], outputs: [pin("file", "文件", "File")],
      summary: { field: "path" },
      fields: [field("path", "文件路径", "Text", "file", { required: "尚未设置文件路径" })],
      fileImport: { field: "path", fallback: true },
      steps: describe(["reference"], ["准备文件引用"]),
      async run(ctx) {
        const file = await ctx.step("reference", () => ctx.services.file(configs(ctx, "path", "")))
        return { outputs: { file } }
      },
    },
  ],
}
