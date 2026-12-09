"use strict"
const { createServer } = require("node:http")
const { readFile } = require("node:fs/promises")
const path = require("node:path")

const built = path.join(__dirname, "../web-dist")
const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".task": "application/octet-stream",
}
const port = Number(process.argv[2] ?? 45193)
createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1")
  const raw = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "")
  const safeSubpath = !raw.includes("/") || /^mocap\/[^/]+$/.test(raw)
  if (!raw || raw.includes("..") || raw.includes("\\") || !safeSubpath) {
    response.writeHead(404).end()
    return
  }
  const mime = MIME_BY_EXT[path.extname(raw).toLowerCase()]
  if (!mime) { response.writeHead(404).end(); return }
  try {
    const data = await readFile(path.join(built, raw))
    response.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" }).end(data)
  } catch (error) {
    if (error.code === "ENOENT" && raw !== "index.html") {
      response.writeHead(404).end()
      return
    }
    response.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" }).end("请先运行 npm run web:build")
  }
}).listen(port, "127.0.0.1", () => console.log("BP Studio Web 预览 http://127.0.0.1:" + port))
