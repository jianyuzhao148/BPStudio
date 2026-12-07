"use strict"
const { asRecord, pin, field, action, describe } = require("../sdk/node.cjs")

const execIn = pin("in", "执行", "Exec", true)
const done = pin("done", "完成", "Exec")
const configs = (ctx, key, fallback) => ctx.node.config[key] ?? fallback

function splitList(raw) {
  return String(raw ?? "")
    .split(/[\r\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B"
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + " MiB"
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " KiB"
  return bytes + " B"
}

function entryHash(entry) {
  if (!asRecord(entry)) return ""
  if (typeof entry.hash === "string") return entry.hash
  if (typeof entry.md5 === "string") return entry.md5
  if (typeof entry.sha256 === "string") return entry.sha256
  return ""
}

function entrySize(entry) {
  if (!asRecord(entry)) return 0
  return Number.isFinite(entry.size) ? entry.size : 0
}

module.exports = {
  group: "工程自动化",
  nodes: [
    {
      id: "file.sync", label: "同步目录", glyph: "file", style: "file", mode: "action", width: 202,
      audit: { tier: "side-effect", label: "写入磁盘" },
      script: { alias: "syncDir", defaultOutput: "target" },
      inputs: [
        execIn,
        pin("source", "源目录", "Text"),
        pin("target", "目标目录", "Text"),
        pin("exclude", "排除规则", "Text"),
        pin("pruneFrom", "冲突剔除目录", "Text"),
      ],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("copied", "已复制", "Number"),
        pin("skipped", "已跳过", "Number"),
        pin("pruned", "已剔除", "Number"),
        pin("target", "目标路径", "Text"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: { source: "", target: "", mode: "replace", exclude: "", pruneFrom: "" },
      summary: { field: "target", fallback: "同步目录文件" },
      fields: [
        field("source", "源目录（相对工作目录）", "Text", "text", { required: "尚未设置源目录" }),
        field("target", "目标目录（相对工作目录）", "Text", "text", { required: "尚未设置目标目录" }),
        field("mode", "同步模式", "Text", "select", {
          options: [
            ["replace", "清空目标后完整同步"],
            ["merge", "覆盖合并（保留目标多余文件）"],
            ["missing-only", "仅补齐目标缺失文件"],
          ],
        }),
        field("exclude", "排除名/路径（逗号或换行分隔）", "Text", "text"),
        field("pruneFrom", "剔除同名冲突参考目录（逗号分隔，可选）", "Text", "text"),
      ],
      steps: describe(["sync"], ["同步目录文件"]),
      async run(ctx) {
        const res = await ctx.step("sync", async () => {
          if (!ctx.services.syncDir) throw new Error("目录同步节点仅支持在桌面版或 CLI 环境中运行")
          const source = String((await ctx.input("source")) ?? configs(ctx, "source", "")).trim()
          const target = String((await ctx.input("target")) ?? configs(ctx, "target", "")).trim()
          if (!source) throw new Error("请设置源目录")
          if (!target) throw new Error("请设置目标目录")
          const mode = configs(ctx, "mode", "replace")
          const exclude = splitList((await ctx.input("exclude")) ?? configs(ctx, "exclude", ""))
          const pruneFrom = splitList((await ctx.input("pruneFrom")) ?? configs(ctx, "pruneFrom", ""))
          return ctx.services.syncDir({ source, target, mode, exclude, pruneFrom }, ctx.signal)
        }, (out) => "复制 " + out.copied + " · 跳过 " + out.skipped + (out.pruned ? " · 剔除 " + out.pruned : ""))
        ctx.log("同步目录 · " + res.target + "（复制 " + res.copied + "，跳过 " + res.skipped + "，剔除 " + res.pruned + "）")
        return {
          ...action({ copied: res.copied, skipped: res.skipped, pruned: res.pruned, target: res.target }),
          preview: {
            kind: "kv",
            title: "目录同步结果",
            items: [
              { label: "模式", value: configs(ctx, "mode", "replace") },
              { label: "目标目录", value: res.target },
              { label: "已复制", value: String(res.copied) },
              { label: "已跳过", value: String(res.skipped) },
              { label: "冲突剔除", value: String(res.pruned) },
            ],
          },
        }
      },
    },
    {
      id: "file.rename-ext", label: "批量改后缀", glyph: "file", style: "file", mode: "action", width: 192,
      audit: { tier: "side-effect", label: "修改文件" },
      script: { alias: "renameExt", defaultOutput: "files" },
      inputs: [
        execIn,
        pin("dir", "目标目录", "Text"),
        pin("fromExt", "原后缀", "Text"),
        pin("toExt", "新后缀", "Text"),
      ],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("count", "重命名数", "Number"),
        pin("files", "文件列表", "Text[]"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: { dir: "", fromExt: "", toExt: "", recursive: true, overwrite: true },
      summary: { field: "dir", fallback: "批量修改文件扩展名" },
      fields: [
        field("dir", "目录（相对工作目录）", "Text", "text", { required: "尚未设置目标目录" }),
        field("fromExt", "原扩展名（如 .txt）", "Text", "text", { required: "尚未设置原扩展名" }),
        field("toExt", "目标扩展名（如 .md）", "Text", "text", { required: "尚未设置目标扩展名" }),
        field("recursive", "递归处理子目录", "Boolean", "select", { options: [[true, "包含子目录"], [false, "仅当前目录"]] }),
        field("overwrite", "目标已存在时覆盖", "Boolean", "select", { options: [[true, "覆盖"], [false, "跳过"]] }),
      ],
      steps: describe(["rename"], ["批量重命名扩展名"]),
      async run(ctx) {
        const res = await ctx.step("rename", async () => {
          if (!ctx.services.renameExt) throw new Error("批量改后缀节点仅支持在桌面版或 CLI 环境中运行")
          const dir = String((await ctx.input("dir")) ?? configs(ctx, "dir", "")).trim()
          const fromExt = String((await ctx.input("fromExt")) ?? configs(ctx, "fromExt", "")).trim()
          const toExt = String((await ctx.input("toExt")) ?? configs(ctx, "toExt", "")).trim()
          if (!dir) throw new Error("请设置目标目录")
          if (!fromExt || !toExt) throw new Error("请设置原扩展名和目标扩展名")
          const recursive = configs(ctx, "recursive", true) !== false
          const overwrite = configs(ctx, "overwrite", true) !== false
          return ctx.services.renameExt({ dir, fromExt, toExt, recursive, overwrite }, ctx.signal)
        }, (out) => "重命名 " + out.count + " 个文件")
        ctx.log("批量改后缀 · " + res.count + " 个文件")
        return {
          ...action({ count: res.count, files: res.files }),
          preview: {
            kind: "kv",
            title: "批量改后缀",
            items: [
              { label: "已重命名", value: res.count + " 个文件" },
              ...(res.files.length ? [{ label: "示例", value: res.files.slice(0, 3).join(", ") }] : []),
            ],
          },
        }
      },
    },
    {
      id: "file.hash-manifest", label: "生成文件清单", glyph: "code", style: "file", mode: "action", width: 202,
      audit: { tier: "pure", label: "只读哈希" },
      script: { alias: "hashManifest", defaultOutput: "manifest" },
      inputs: [
        execIn,
        pin("dir", "扫描目录", "Text"),
        pin("exclude", "排除文件", "Text"),
      ],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("manifest", "哈希清单", "JSON"),
        pin("count", "文件数", "Number"),
        pin("totalBytes", "总字节数", "Number"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: { dir: ".", algorithm: "md5", exclude: "" },
      summary: { field: "dir", fallback: "计算目录哈希清单" },
      fields: [
        field("dir", "目录（相对工作目录）", "Text", "text"),
        field("algorithm", "哈希算法", "Text", "select", { options: [["md5", "MD5"], ["sha256", "SHA-256"]] }),
        field("exclude", "排除文件名/路径（逗号或换行分隔）", "Text", "text"),
      ],
      steps: describe(["hash"], ["计算文件哈希清单"]),
      async run(ctx) {
        const res = await ctx.step("hash", async () => {
          if (!ctx.services.hashManifest) throw new Error("生成文件清单节点仅支持在桌面版或 CLI 环境中运行")
          const dir = String((await ctx.input("dir")) ?? configs(ctx, "dir", ".")).trim() || "."
          const algorithm = configs(ctx, "algorithm", "md5") === "sha256" ? "sha256" : "md5"
          const exclude = splitList((await ctx.input("exclude")) ?? configs(ctx, "exclude", ""))
          return ctx.services.hashManifest({ dir, algorithm, exclude }, ctx.signal)
        }, (out) => out.count + " 个文件 · " + formatBytes(out.totalBytes))
        ctx.log("生成文件清单 · " + res.count + " 个文件（" + formatBytes(res.totalBytes) + "）")
        return {
          ...action({ manifest: res.manifest, count: res.count, totalBytes: res.totalBytes }),
          preview: {
            kind: "kv",
            title: "文件哈希清单",
            items: [
              { label: "算法", value: (configs(ctx, "algorithm", "md5") || "md5").toUpperCase() },
              { label: "文件数量", value: String(res.count) },
              { label: "总大小", value: formatBytes(res.totalBytes) },
            ],
          },
        }
      },
    },
    {
      id: "file.diff-manifest", label: "对比文件清单", glyph: "code", style: "data", mode: "pure", width: 196,
      audit: { tier: "pure", label: "纯对比" },
      script: { alias: "diffManifest", defaultOutput: "report" },
      inputs: [
        pin("oldManifest", "旧清单", "JSON"),
        pin("newManifest", "新清单", "JSON"),
      ],
      outputs: [
        pin("updated", "新增与变更", "Text[]"),
        pin("added", "新增列表", "Text[]"),
        pin("changed", "修改列表", "Text[]"),
        pin("removed", "删除列表", "Text[]"),
        pin("count", "变更总数", "Number"),
        pin("hasChanges", "是否有变更", "Boolean"),
        pin("rows", "差异明细", "Record[]"),
        pin("report", "差异报告", "JSON"),
      ],
      steps: describe(["diff"], ["比对新旧文件清单"]),
      async run(ctx) {
        const res = await ctx.step("diff", async () => {
          const rawOld = await ctx.input("oldManifest")
          const rawNew = await ctx.input("newManifest")
          const oldMap = asRecord(rawOld) ? rawOld : {}
          const newMap = asRecord(rawNew) ? rawNew : {}
          const added = []
          const changed = []
          const removed = []
          const rows = []
          for (const key of Object.keys(newMap).sort()) {
            const nextEntry = newMap[key]
            const prevEntry = oldMap[key]
            if (!prevEntry) {
              added.push(key)
              rows.push({ path: key, status: "added", size: entrySize(nextEntry), hash: entryHash(nextEntry) })
            } else if (entryHash(prevEntry) !== entryHash(nextEntry) || entrySize(prevEntry) !== entrySize(nextEntry)) {
              changed.push(key)
              rows.push({ path: key, status: "changed", size: entrySize(nextEntry), hash: entryHash(nextEntry) })
            }
          }
          for (const key of Object.keys(oldMap).sort()) {
            if (!Object.prototype.hasOwnProperty.call(newMap, key)) {
              removed.push(key)
              rows.push({ path: key, status: "removed", size: entrySize(oldMap[key]), hash: entryHash(oldMap[key]) })
            }
          }
          const updated = [...added, ...changed]
          const hasChanges = updated.length > 0 || removed.length > 0
          return {
            updated,
            added,
            changed,
            removed,
            count: updated.length,
            hasChanges,
            rows,
            report: { added, changed, removed, updated, count: updated.length, hasChanges, rows },
          }
        }, (out) => "新增 " + out.added.length + " · 修改 " + out.changed.length + " · 删除 " + out.removed.length)
        return {
          outputs: res,
          preview: res.rows.length
            ? {
                kind: "table",
                title: "清单差异（" + res.rows.length + " 项）",
                columns: ["status", "path", "size"],
                rows: res.rows.slice(0, 40).map((row) => [row.status, row.path, formatBytes(row.size)]),
              }
            : {
                kind: "kv",
                title: "清单差异",
                items: [{ label: "结果", value: "无文件变更" }],
              },
        }
      },
    },
    {
      id: "file.verify-zip", label: "校验压缩包", glyph: "file", style: "file", mode: "action", width: 202,
      audit: { tier: "pure", label: "只读校验" },
      script: { alias: "verifyZip", defaultOutput: "valid" },
      inputs: [
        execIn,
        pin("path", "压缩包路径", "Text"),
        pin("requiredEntries", "必含条目", "Text"),
      ],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("valid", "是否有效", "Boolean"),
        pin("entryCount", "条目数", "Number"),
        pin("size", "文件大小", "Number"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: { path: "", requiredEntries: "", verifyCrc: true },
      summary: { field: "path", fallback: "校验 ZIP 压缩包完整性" },
      fields: [
        field("path", "ZIP 压缩包路径（相对工作目录）", "Text", "file", { extensions: ["zip"], required: "尚未设置文件路径" }),
        field("requiredEntries", "必须包含的内部路径（逗号分隔，如 manifest.json）", "Text", "text"),
        field("verifyCrc", "校验条目数据与 CRC32", "Boolean", "select", { options: [[true, "完整校验（解压 + CRC32）"], [false, "仅检查目录结构"]] }),
      ],
      steps: describe(["verify"], ["校验压缩包结构与完整性"]),
      async run(ctx) {
        const res = await ctx.step("verify", async () => {
          if (!ctx.services.verifyZip) throw new Error("校验压缩包节点仅支持在桌面版或 CLI 环境中运行")
          const targetPath = String((await ctx.input("path")) ?? configs(ctx, "path", "")).trim()
          if (!targetPath) throw new Error("请设置要校验的压缩包路径")
          const requiredEntries = splitList((await ctx.input("requiredEntries")) ?? configs(ctx, "requiredEntries", ""))
          const verifyCrc = configs(ctx, "verifyCrc", true) !== false
          return ctx.services.verifyZip({ path: targetPath, requiredEntries, verifyCrc }, ctx.signal)
        }, (out) => out.entryCount + " 个条目 · " + formatBytes(out.size))
        ctx.log("校验压缩包通过 · " + res.path + "（" + res.entryCount + " 个条目，" + formatBytes(res.size) + "）")
        return {
          ...action({ valid: res.valid, entryCount: res.entryCount, size: res.size }),
          preview: {
            kind: "kv",
            title: "压缩包校验通过",
            items: [
              { label: "文件", value: res.path },
              { label: "条目数", value: String(res.entryCount) },
              { label: "文件大小", value: formatBytes(res.size) },
            ],
          },
        }
      },
    },
    {
      id: "system.git", label: "Git 仓库操作", glyph: "console", style: "agent", mode: "action", width: 202,
      script: { alias: "git", defaultOutput: "summary" },
      audit: {
        tier: "pure",
        label: "Git 只读",
        byConfig: {
          field: "action",
          map: {
            status: { tier: "pure", label: "Git 只读" },
            diff: { tier: "pure", label: "Git 只读" },
            pull: { tier: "side-effect", label: "Git 拉取" },
          },
        },
      },
      inputs: [
        execIn,
        pin("repoDir", "仓库目录", "Text"),
        pin("baseRef", "对比基线提交", "Text"),
      ],
      outputs: [
        done,
        pin("failed", "失败", "Exec"),
        pin("branch", "当前分支", "Text"),
        pin("head", "当前提交", "Text"),
        pin("before", "更新前提交", "Text"),
        pin("changed", "是否有变更", "Boolean"),
        pin("dirty", "工作区脏", "Boolean"),
        pin("commits", "提交记录", "Record[]"),
        pin("files", "变更文件", "Record[]"),
        pin("diffText", "差异补丁", "Text"),
        pin("summary", "摘要", "Text"),
        pin("error", "错误信息", "Text"),
      ],
      defaults: { repoDir: ".", action: "status", baseRef: "", timeoutMs: 60000 },
      summary: { field: "action", map: { status: "Git 状态快照", pull: "Git Pull (--ff-only)", diff: "Git 提交对比" }, fallback: "Git 操作" },
      fields: [
        field("repoDir", "仓库目录（相对工作目录）", "Text", "text"),
        field("action", "操作类型", "Text", "select", {
          options: [
            ["status", "状态快照（分支 / HEAD / 工作区）"],
            ["pull", "拉取更新（git pull --ff-only）"],
            ["diff", "对比基线提交（commits 与文件列表）"],
          ],
        }),
        field("baseRef", "对比基线提交（diff 模式必填，如 HEAD~1）", "Text", "text", { when: ["action", "diff"], required: "diff 模式尚未设置对比基线提交" }),
        field("timeoutMs", "超时 (ms)", "Number", "text"),
      ],
      steps: describe(["git"], ["执行 Git 操作"]),
      async run(ctx) {
        const res = await ctx.step("git", async () => {
          if (!ctx.services.git) throw new Error("Git 节点仅支持在桌面版或 CLI 环境中运行")
          const repoDir = String((await ctx.input("repoDir")) ?? configs(ctx, "repoDir", ".")).trim() || "."
          const op = configs(ctx, "action", "status")
          const baseRef = String((await ctx.input("baseRef")) ?? configs(ctx, "baseRef", "")).trim()
          const timeoutMs = Number(configs(ctx, "timeoutMs", 60000)) || 60000
          return ctx.services.git({ repoDir, action: op, baseRef, timeoutMs }, ctx.signal)
        }, (out) => out.summary)
        ctx.log("[git] " + res.summary)
        return {
          ...action({
            branch: res.branch,
            head: res.head,
            before: res.before,
            changed: res.changed,
            dirty: res.dirty,
            commits: res.commits,
            files: res.files,
            diffText: String(res.diffText ?? ""),
            summary: res.summary,
          }),
          preview: {
            kind: "kv",
            title: "Git · " + (res.branch || "detached"),
            items: [
              { label: "HEAD", value: res.head.slice(0, 12) },
              { label: "状态", value: res.summary },
              { label: "工作区", value: res.dirty ? "有未提交修改" : "干净" },
              ...(res.commits.length ? [{ label: "提交数", value: String(res.commits.length) }] : []),
              ...(res.files.length ? [{ label: "变更文件", value: String(res.files.length) }] : []),
            ],
          },
        }
      },
    },
  ],
}
