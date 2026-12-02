"use strict"
const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")
const { reuseLegacyProfile } = require("../desktop/profile.cjs")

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
