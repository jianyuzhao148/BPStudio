"use strict"
const {
  checkCodexCliStatus,
  loginCodexCli,
  createCodexCliRunner,
  readCodexCachedModels,
  readCodexCachedModelsSync,
} = require("./codex-cli.cjs")
const {
  checkAntigravityCliStatus,
  loginAntigravityCli,
  createAntigravityCliRunner,
  readAntigravitySettingsModels,
  readAntigravitySettingsModelsSync,
} = require("./antigravity-cli.cjs")

const CLI_SERVICES = new Map([
  ["codex-cli", {
    authMode: "codex-cli",
    providerId: "codex",
    createRunner: createCodexCliRunner,
    checkStatus: checkCodexCliStatus,
    login: loginCodexCli,
    readModels: readCodexCachedModels,
    readModelsSync: readCodexCachedModelsSync,
  }],
  ["antigravity-cli", {
    authMode: "antigravity-cli",
    providerId: "gemini",
    createRunner: createAntigravityCliRunner,
    checkStatus: checkAntigravityCliStatus,
    login: loginAntigravityCli,
    readModels: readAntigravitySettingsModels,
    readModelsSync: readAntigravitySettingsModelsSync,
  }],
])

function registerCliService(descriptor) {
  if (!descriptor || typeof descriptor.authMode !== "string" || !descriptor.authMode.trim()) {
    throw new Error("registerCliService 需要提供有效的 authMode")
  }
  CLI_SERVICES.set(descriptor.authMode.trim(), descriptor)
  return descriptor
}

function getCliServiceByMode(authMode) {
  return CLI_SERVICES.get(authMode) ?? null
}

function getCliServiceByProvider(providerId) {
  for (const desc of CLI_SERVICES.values()) {
    if (desc.providerId === providerId) return desc
  }
  return null
}

function listCliServices() {
  return [...CLI_SERVICES.values()]
}

function buildCliProbeMap() {
  return Object.fromEntries(listCliServices().map((d) => [d.authMode, d.checkStatus]))
}

function buildCliModelReaderMap() {
  return Object.fromEntries(listCliServices().map((d) => [d.authMode, d.readModels]))
}

function readAllCliCachedModelsSync() {
  return Object.fromEntries(listCliServices().map((d) => [d.authMode, d.readModelsSync?.() ?? []]))
}

module.exports = {
  registerCliService,
  getCliServiceByMode,
  getCliServiceByProvider,
  listCliServices,
  buildCliProbeMap,
  buildCliModelReaderMap,
  readAllCliCachedModelsSync,
}
