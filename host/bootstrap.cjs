"use strict"
const { Registry } = require("../core/registry.cjs")
const { flow, literals, data, files, agents } = require("../plugins/core.cjs")
const utils = require("../plugins/utils.cjs")
const text = require("../plugins/text.cjs")
const automation = require("../plugins/automation.cjs")
const { plugin: comfy } = require("../plugins/comfy.cjs")
const variables = require("../plugins/variables.cjs")
const spine = require("../plugins/spine.cjs")

function createRegistry(extraPlugins = []) {
  return new Registry([flow, literals, utils, data, text, files, automation, agents, comfy, variables, spine, ...extraPlugins])
}

module.exports = { createRegistry }
