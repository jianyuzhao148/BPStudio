"use strict"
const { parentPort, workerData } = require("node:worker_threads")
const { runBlueprint } = require("../core/engine.cjs")
const { createRegistry } = require("../host/bootstrap.cjs")
const { loadExternalPlugins } = require("../host/plugin-loader.cjs")
const { createServices } = require("../host/services.cjs")

const { doc, id, singleNode, pinnedOutputs = null, workspace, importedFiles, settings, pluginDirs = [], trustPolicy = null } = workerData
const abort = new AbortController()
let pendingResume = null

parentPort.on("message", (message) => {
  if (message === "cancel") {
    abort.abort()
    return
  }
  if (message?.type === "resume" && pendingResume && pendingResume.pauseId === message.pauseId) {
    const resume = pendingResume.resolve
    pendingResume = null
    resume(message)
  }
})

function waitForResume(pauseInfo, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new Error("运行已停止")); return }
    const onAbort = () => {
      if (pendingResume?.pauseId === pauseInfo.pauseId) pendingResume = null
      reject(signal.reason ?? new Error("运行已停止"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    pendingResume = {
      pauseId: pauseInfo.pauseId,
      resolve(decision) {
        signal.removeEventListener("abort", onAbort)
        resolve(decision)
      },
    }
  })
}

async function main() {
  let phase, message
  try {
    const external = loadExternalPlugins(pluginDirs, { target: "desktop", trustPolicy })
    const result = await runBlueprint(doc, {
      runId: id,
      nodeRun: singleNode,
      pinnedOutputs,
      shareReplayOutputs: true,
      captureInputs: true,
      registry: createRegistry(external.plugins, { isolateExternal: true, pluginErrors: external.errors }),
      services: createServices({ root: workspace, demo: doc.demo === true, importedFiles, settings }),
      signal: abort.signal,
      waitForResume,
      onEvent: (event) => parentPort.postMessage(event),
    })
    phase = "completed"
    message = singleNode?.mode === "from" ? "从此节点运行完成" + (result.failures.length ? " · " + result.failures.length + " 个节点走了失败分支" : "")
      : singleNode ? "单节点运行完成" : result.failures.length ? "流程结束 · " + result.failures.length + " 个节点走了失败分支"
      : doc.demo ? "演示完成 · 使用模拟文件服务" : "流程完成"
  } catch (error) {
    phase = abort.signal.aborted ? "stopped" : "failed"
    message = abort.signal.aborted ? "运行已停止" : error.message
  } finally {
    parentPort.postMessage({ type: "finished", runId: id, phase, message })
    parentPort.close()
  }
}
main()
