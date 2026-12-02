"use strict"
const { asRecord } = require("../sdk/node.cjs")

function slugify(value, fallback = "skill") {
  const clean = String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-").replace(/^-+|-+$/g, "")
  return clean || fallback
}

function parseSkillMarkdown(markdown, fallbackId = "skill") {
  const text = String(markdown ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n")
  let name = ""
  let description = ""
  let content = text.trim()
  const frontmatter = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)
  if (frontmatter) {
    for (const line of frontmatter[1].split("\n")) {
      const match = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
      if (!match) continue
      const key = match[1].toLowerCase()
      const value = match[2].trim().replace(/^["']|["']$/g, "")
      if (key === "name") name = value
      else if (key === "description") description = value
    }
    content = frontmatter[2].trim()
  }
  const finalName = name || fallbackId
  return {
    id: slugify(fallbackId || finalName, "skill"),
    name: finalName,
    description,
    content,
  }
}

function normalizeSkill(raw, index = 0) {
  if (!asRecord(raw)) return null
  const name = typeof raw.name === "string" ? raw.name.trim() : ""
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : slugify(name, "skill-" + (index + 1))
  if (!name && !id) return null
  return {
    id,
    name: name || id,
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    content: typeof raw.content === "string" ? raw.content.trim() : "",
    source: typeof raw.source === "string" ? raw.source : "settings",
  }
}

function buildSkillsPrompt(skills) {
  if (!Array.isArray(skills) || !skills.length) return ""
  const blocks = skills.map((skill) => {
    const header = '<skill id="' + skill.id + '" name="' + skill.name + '"'
      + (skill.description ? ' description="' + skill.description + '"' : "") + ">"
    return header + "\n" + (skill.content || "(无附加指令)") + "\n</skill>"
  })
  return "以下是已挂载的 Skills 指导规范，请在本次任务中严格遵循：\n\n" + blocks.join("\n\n")
}

module.exports = { parseSkillMarkdown, normalizeSkill, buildSkillsPrompt }
