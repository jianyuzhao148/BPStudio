"use strict"
const { Registry } = require("../core/registry.cjs")
const { flow, data, files, agents } = require("../plugins/core.cjs")
const { plugin: comfy } = require("../plugins/comfy.cjs")
const variables = require("../plugins/variables.cjs")

function createRegistry(extraPlugins = []) {
  return new Registry([flow, data, files, agents, comfy, variables, ...extraPlugins])
}

module.exports = { createRegistry }
