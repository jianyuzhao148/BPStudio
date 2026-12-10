"use strict"
const { existsSync, statSync } = require("node:fs")
const path = require("node:path")

const legacyName = "Blueprint Studio"

function reuseLegacyProfile(app) {
  const appData = app.getPath("appData")
  const userData = app.getPath("userData")
  if (app.commandLine.hasSwitch("user-data-dir") || userData !== path.join(appData, app.name)) return

  const legacyPath = path.join(appData, legacyName)
  if (existsSync(userData) || !statSync(legacyPath, { throwIfNoEntry: false })?.isDirectory()) return

  if (app.getPath("sessionData") === userData) app.setPath("sessionData", legacyPath)
  app.setPath("userData", legacyPath)
  // Electron initializes the macOS and Linux credential stores with the startup app name.
  app.name = legacyName
}

function enforceSingleInstance(app, onSecondInstance) {
  if (typeof app?.requestSingleInstanceLock !== "function") return true
  const acquired = app.requestSingleInstanceLock()
  if (!acquired) {
    app.quit?.()
    return false
  }
  app.on?.("second-instance", (event, argv, workingDirectory) => {
    onSecondInstance?.(event, argv, workingDirectory)
  })
  return true
}

module.exports = { reuseLegacyProfile, enforceSingleInstance }
