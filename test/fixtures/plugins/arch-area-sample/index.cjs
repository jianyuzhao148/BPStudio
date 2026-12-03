"use strict"

function escapeText(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[ch])
}

module.exports = (sdk) => sdk.definePlugin({
  group: "建筑示例",
  types: [
    {
      id: "arch.RoomSpec",
      slug: "arch-room",
      label: "房间参数",
      color: "#57c5b6",
      accepts: (v) => sdk.asRecord(v) && typeof v.area === "number" && typeof v.perimeter === "number",
    },
  ],
  nodes: [
    {
      id: "arch.room-area",
      label: "房间面积与周长",
      glyph: "layout",
      style: "data",
      mode: "pure",
      width: 248,
      inputs: [
        sdk.pin("roomName", "房间名称", "Text"),
        sdk.pin("width", "面宽 (m)", "Number"),
        sdk.pin("depth", "进深 (m)", "Number"),
      ],
      outputs: [
        sdk.pin("spec", "房间参数", "arch.RoomSpec"),
        sdk.pin("area", "净面积 (㎡)", "Number"),
        sdk.pin("summary", "算量摘要", "Text"),
      ],
      defaults: { roomName: "主卧", width: 4.2, depth: 3.6 },
      fields: [
        sdk.field("roomName", "房间名称", "Text", "text"),
        sdk.field("width", "面宽 (m)", "Number", "text"),
        sdk.field("depth", "进深 (m)", "Number", "text"),
      ],
      summary: { field: "roomName", fallback: "房间算量" },
      async run(ctx) {
        const roomName = String(await ctx.input("roomName", ctx.node.config.roomName) || "未命名房间").trim()
        const width = Number(await ctx.input("width", ctx.node.config.width))
        const depth = Number(await ctx.input("depth", ctx.node.config.depth))
        if (!Number.isFinite(width) || !Number.isFinite(depth) || width <= 0 || depth <= 0) {
          throw new Error("面宽和进深必须为正数")
        }
        const area = Number((width * depth).toFixed(2))
        const perimeter = Number((2 * (width + depth)).toFixed(2))
        const spec = { roomName, width, depth, area, perimeter }
        const summary = roomName + "：" + width + "m × " + depth + "m = " + area + " ㎡（周长 " + perimeter + " m）"
        const ratio = Math.min(1.8, Math.max(0.55, width / depth))
        const rectW = Math.round(ratio >= 1 ? 140 : 140 * ratio)
        const rectH = Math.round(ratio >= 1 ? 140 / ratio : 140)
        const x = Math.round((220 - rectW) / 2)
        const y = Math.round((120 - rectH) / 2)
        const svg = '<svg viewBox="0 0 220 120" xmlns="http://www.w3.org/2000/svg">'
          + '<rect x="' + x + '" y="' + y + '" width="' + rectW + '" height="' + rectH + '" rx="4" fill="#182a2a" stroke="#57c5b6" stroke-width="2"/>'
          + '<text x="110" y="56" text-anchor="middle" fill="#e8f6f4" font-size="13" font-weight="600">' + escapeText(roomName) + '</text>'
          + '<text x="110" y="75" text-anchor="middle" fill="#8adfd3" font-size="11">' + area + ' ㎡ · ' + width + '×' + depth + 'm</text>'
          + '</svg>'
        return {
          outputs: { spec, area, summary },
          preview: {
            kind: "sandbox-html",
            title: "平面示意图",
            height: 132,
            html: svg,
          },
        }
      },
    },
  ],
})
