"use strict"
const { createServer } = require("node:http")
const { readFile } = require("node:fs/promises")
const path = require("node:path")

const built = path.join(__dirname, "../web-dist")
const types = {
  "index.html": "text/html; charset=utf-8",
  "bp-studio.png": "image/png",
  "studio.css": "text/css; charset=utf-8",
  "studio.js": "text/javascript; charset=utf-8",
  "spine-4.1.js": "text/javascript; charset=utf-8",
  "ports.js": "text/javascript; charset=utf-8",
  "layout.js": "text/javascript; charset=utf-8",
  "browser-bridge.js": "text/javascript; charset=utf-8",
  "browser-worker.js": "text/javascript; charset=utf-8",
}
const port = Number(process.argv[2] ?? 45193)
createServer(async (request, response) => {
  const url = new URL(request.url, "http://127.0.0.1")
  const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1)
  if (!Object.hasOwn(types, file)) { response.writeHead(404).end(); return }
  try {
    const data = await readFile(path.join(built, file))
    response.writeHead(200, { "Content-Type": types[file], "Cache-Control": "no-store" }).end(data)
  } catch {
    response.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" }).end("请先运行 npm run web:build")
  }
}).listen(port, "127.0.0.1", () => console.log("BP Studio Web 预览 http://127.0.0.1:" + port))
