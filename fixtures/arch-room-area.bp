export default workflow("建筑房间算量示例", (bp) => {
  const room = bp.pure("arch.room-area", { roomName: "主卧", width: 4.2, depth: 3.6 })
  bp.log({ id: "log", label: "算量结果", value: room.summary })
})
// @bp-meta {"positions":{"start":[0,40],"room":[220,140],"log":[520,40]},"plugins":[{"id":"arch-area-sample","name":"建筑空间算量示例","version":"1.0.0","namespace":"arch","repository":"https://github.com/example/bp-plugin-arch-area-sample","nodeTypes":["arch.room-area"]}]}
