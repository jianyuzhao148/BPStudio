import { Channel, invoke } from "@tauri-apps/api/core"

// Private channel for the offscreen service. No editor state or broadcast events.
const tasks = new Channel()
window.blueprint = {
  onTask(handler) {
    tasks.onmessage = handler
    return invoke("bp_register_frames", { tasks })
  },
  finishTask: (requestId, response) => invoke("bp_finish_frame", { requestId, response }),
}
