"use strict"

async function stopRuns(workers, graceMs = 1500) {
  await Promise.all(workers.map(async (worker) => {
    let timer
    let onExit
    try {
      const exited = new Promise((resolve) => {
        onExit = () => resolve(true)
        worker.once("exit", onExit)
        timer = setTimeout(() => resolve(false), graceMs)
      })
      worker.postMessage("cancel")
      if (!await exited) await worker.terminate()
    } finally {
      clearTimeout(timer)
      worker.off("exit", onExit)
    }
  }))
}

module.exports = { stopRuns }
