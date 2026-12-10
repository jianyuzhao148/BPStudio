"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { reuseLegacyProfile, enforceSingleInstance } = require("../desktop/profile.cjs")

test("desktop product rename keeps the existing profile and respects profile overrides", async (t) => {
  const appData = await fs.mkdtemp(path.join(os.tmpdir(), "bp-studio-profile-"))
  const previous = path.join(appData, "Blueprint Studio")
  const current = path.join(appData, "BP Studio")
  t.after(async () => {
    for (const folder of [previous, current]) {
      await fs.rmdir(folder).catch((error) => { if (error.code !== "ENOENT") throw error })
    }
    await fs.rmdir(appData)
  })

  function start(userData = current, hasOverride = false) {
    const paths = { appData, userData, sessionData: userData }
    const app = {
      name: "BP Studio",
      commandLine: { hasSwitch: (name) => hasOverride && name === "user-data-dir" },
      getPath: (name) => paths[name],
      setPath: (name, value) => { paths[name] = value },
    }
    reuseLegacyProfile(app)
    return { userData: paths.userData, sessionData: paths.sessionData, name: app.name }
  }

  assert.deepEqual(start(), { userData: current, sessionData: current, name: "BP Studio" })
  await fs.mkdir(previous)
  assert.deepEqual(start(), { userData: previous, sessionData: previous, name: "Blueprint Studio" })
  assert.deepEqual(start(current, true), { userData: current, sessionData: current, name: "BP Studio" })
  await fs.mkdir(current)
  assert.deepEqual(start(), { userData: current, sessionData: current, name: "BP Studio" })
})

test("enforceSingleInstance keeps only one Electron desktop instance and forwards second-instance focus", () => {
  let secondInstanceHandler = null
  let focused = 0
  let quitCalls = 0
  const primaryApp = {
    requestSingleInstanceLock: () => true,
    on: (event, fn) => { if (event === "second-instance") secondInstanceHandler = fn },
    quit: () => { quitCalls += 1 },
  }
  assert.equal(enforceSingleInstance(primaryApp, () => { focused += 1 }), true)
  assert.equal(quitCalls, 0)
  assert.equal(typeof secondInstanceHandler, "function")
  secondInstanceHandler({}, ["--arg"], "F:\\BPStudio")
  assert.equal(focused, 1)

  let secondaryQuitCalls = 0
  let secondaryHandlerRegistered = false
  const secondaryApp = {
    requestSingleInstanceLock: () => false,
    on: () => { secondaryHandlerRegistered = true },
    quit: () => { secondaryQuitCalls += 1 },
  }
  assert.equal(enforceSingleInstance(secondaryApp, () => { focused += 1 }), false)
  assert.equal(secondaryQuitCalls, 1)
  assert.equal(secondaryHandlerRegistered, false)
})
