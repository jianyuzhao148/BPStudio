"use strict"
const { asRecord } = require("./node.cjs")
const { parseBlueprintScript } = require("./bp-script-parser.cjs")
const {
  sanitizeId,
  compileError,
  lookupSpec,
  resolveScriptAlias,
  primaryAliasForNode,
  applyLayoutToDoc,
  extractScriptMeta,
  buildScriptMeta,
  applyScriptMeta,
  patchBlueprintMeta,
} = require("./bp-script-aliases.cjs")
const { createScopeBuilder } = require("./bp-script-scope.cjs")
const { decompileBlueprintToScript, decompileBlueprintWithMap } = require("./bp-script-decompile.cjs")

function parsePinTypeMap(objExpr, evalStatic, scopeLabel = "子蓝图") {
  const pins = []
  if (!objExpr) return pins
  if (objExpr.type !== "ObjectExpression") {
    throw compileError(scopeLabel + " inputs/outputs 必须是对象字面量 { pinId: \"Type\" }", objExpr.loc)
  }
  for (const prop of objExpr.properties) {
    const val = evalStatic(prop.value)
    if (!val.ok) throw compileError(scopeLabel + "引脚类型必须是静态字符串或对象", prop.loc)
    if (typeof val.value === "string") {
      pins.push({ id: sanitizeId(prop.key, "pin"), label: prop.key, type: val.value })
    } else if (asRecord(val.value) && typeof val.value.type === "string") {
      pins.push({
        id: sanitizeId(prop.key, "pin"),
        label: String(val.value.label || prop.key),
        type: val.value.type,
      })
    } else {
      throw compileError(scopeLabel + "引脚「" + prop.key + "」缺少有效类型定义", prop.loc)
    }
  }
  return pins
}

function compileSubgraphDeclaration(callExpr, varName, registry, subgraphDefs, topEnv, { allowMissingPlugins = false } = {}) {
  const args = callExpr.args
  let idx = 0
  let name = varName || "子蓝图"
  if (args[idx]?.type === "Literal" && typeof args[idx].value === "string") {
    name = args[idx++].value
  }
  let sigObj = null
  if (args[idx]?.type === "ObjectExpression") sigObj = args[idx++]
  const fn = args[idx]
  if (!fn || fn.type !== "Function" || !Array.isArray(fn.body)) {
    throw compileError("subgraph(...) 缺少函数体 (bp, input) => { ... }", callExpr.loc)
  }

  const builder = createScopeBuilder(registry, { isSubgraph: true, subgraphDefs, allowMissingPlugins })
  let sgId = sanitizeId(varName || name, "sg_" + (subgraphDefs.size + 1))
  let inputs = []
  let outputs = []
  let variables = []
  let inputNodeId = "sg_in"
  let outputNodeId = "sg_out"
  let noInput = false
  if (sigObj) {
    for (const prop of sigObj.properties) {
      if (prop.key === "id") {
        const val = builder.evalStatic(prop.value, topEnv)
        if (val.ok && typeof val.value === "string") sgId = sanitizeId(val.value, sgId)
      } else if (prop.key === "inputs") {
        inputs = parsePinTypeMap(prop.value, (e) => builder.evalStatic(e, topEnv))
      } else if (prop.key === "outputs") {
        outputs = parsePinTypeMap(prop.value, (e) => builder.evalStatic(e, topEnv))
      } else if (prop.key === "variables") {
        const val = builder.evalStatic(prop.value, topEnv)
        if (val.ok && Array.isArray(val.value)) variables = structuredClone(val.value)
      } else if (prop.key === "inputId") {
        const val = builder.evalStatic(prop.value, topEnv)
        if (val.ok && typeof val.value === "string") inputNodeId = val.value
      } else if (prop.key === "outputId") {
        const val = builder.evalStatic(prop.value, topEnv)
        if (val.ok && typeof val.value === "string") outputNodeId = val.value
      } else if (prop.key === "noInput") {
        const val = builder.evalStatic(prop.value, topEnv)
        if (val.ok && val.value === true) noInput = true
      }
    }
  }

  let inputNode = null
  let inputSpec = null
  if (!noInput) {
    const created = builder.addNode("subgraph.input", { id: inputNodeId }, callExpr.loc)
    inputNode = created.node
    inputSpec = created.spec
  }
  const env = new Map(topEnv)
  const bpName = fn.params[0]?.kind === "ident" ? fn.params[0].name : "bp"
  env.set(bpName, { kind: "bp" })
  if (inputNode) {
    if (fn.params[1]?.kind === "ident") {
      env.set(fn.params[1].name, { kind: "node", node: inputNode, spec: inputSpec })
    } else if (fn.params[1]?.kind === "object") {
      for (const prop of fn.params[1].props) {
        env.set(prop.alias, { kind: "pin", nodeId: inputNode.id, pinId: prop.key, typeId: "subgraph.input" })
      }
    }
  }

  let outputCount = 0
  const handleReturn = (retStmt, curEnv, tails) => {
    const outNode = builder.addNode("subgraph.output", { id: outputNodeId }, retStmt.loc).node
    outputCount++
    builder.connectTails(tails, outNode.id)
    if (retStmt.argument?.type === "ObjectExpression") {
      for (const prop of retStmt.argument.properties) {
        const ref = builder.resolveValueRef(prop.value, curEnv)
        builder.addEdge(ref.nodeId, ref.pinId, outNode.id, prop.key)
      }
    }
  }

  const startTails = inputNode ? [{ nodeId: inputNode.id, pinId: "done" }] : []
  const endTails = builder.compileStatements(fn.body, env, startTails, { onReturn: handleReturn })
  if (!outputCount && inputNode && endTails.length && !noInput) {
    const outNode = builder.addNode("subgraph.output", { id: outputNodeId }, callExpr.loc).node
    builder.connectTails(endTails, outNode.id)
  }

  return {
    id: sgId,
    name,
    inputs,
    outputs,
    variables,
    nodes: builder.nodes,
    edges: builder.edges,
  }
}

function compileBlueprintScript(source, registry, options = {}) {
  const allowMissingPlugins = options.allowMissingPlugins === true
  const scriptMeta = extractScriptMeta(source)
  const ast = parseBlueprintScript(source)
  const topEnv = new Map()
  const subgraphDefs = new Map()
  const subgraphs = []
  let workflowCall = null
  const staticHelper = createScopeBuilder(registry, { allowMissingPlugins })

  for (const stmt of ast.body) {
    if (stmt.type === "VariableDeclaration" && stmt.init.type === "CallExpression"
        && stmt.init.callee.type === "Identifier" && stmt.init.callee.name === "subgraph") {
      const sg = compileSubgraphDeclaration(stmt.init, stmt.target.kind === "ident" ? stmt.target.name : "", registry, subgraphDefs, topEnv, { allowMissingPlugins })
      subgraphDefs.set(sg.id, sg)
      subgraphs.push(sg)
      if (stmt.target.kind === "ident") topEnv.set(stmt.target.name, { kind: "subgraph", id: sg.id, sg })
      continue
    }
    if (stmt.type === "VariableDeclaration" && stmt.target.kind === "ident") {
      const staticVal = staticHelper.evalStatic(stmt.init, topEnv)
      if (staticVal.ok) {
        topEnv.set(stmt.target.name, { kind: "static", value: staticVal.value })
        continue
      }
    }
    const expr = stmt.type === "ExportDefault" ? stmt.expression
      : stmt.type === "ExpressionStatement" ? stmt.expression : null
    if (expr?.type === "CallExpression" && expr.callee.type === "Identifier" && expr.callee.name === "subgraph") {
      const sg = compileSubgraphDeclaration(expr, "", registry, subgraphDefs, topEnv, { allowMissingPlugins })
      subgraphDefs.set(sg.id, sg)
      subgraphs.push(sg)
      continue
    }
    if (expr?.type === "CallExpression" && expr.callee.type === "Identifier" && expr.callee.name === "workflow") {
      if (workflowCall) throw compileError("蓝图脚本只能包含一个顶层 workflow(...) 定义", expr.loc)
      workflowCall = expr
      continue
    }
    throw compileError("顶层仅支持常量声明、subgraph(...) 与 workflow(...)", stmt.loc)
  }

  if (!workflowCall) throw compileError("蓝图脚本缺少顶层 workflow(\"名称\", (bp) => { ... }) 定义")

  const wArgs = workflowCall.args
  let wIdx = 0
  let docName = "未命名蓝图"
  if (wArgs[wIdx]?.type === "Literal" && typeof wArgs[wIdx].value === "string") docName = wArgs[wIdx++].value
  let docOptions = {}
  let docOptionsExpr = null
  if (wArgs[wIdx]?.type === "ObjectExpression") {
    docOptionsExpr = wArgs[wIdx++]
    const val = staticHelper.evalStatic(docOptionsExpr, topEnv)
    if (val.ok && asRecord(val.value)) docOptions = val.value
  }
  const wFn = wArgs[wIdx]
  if (!wFn || wFn.type !== "Function" || !Array.isArray(wFn.body)) {
    throw compileError("workflow(...) 缺少函数体 (bp) => { ... }", workflowCall.loc)
  }

  let docInputs = []
  let docOutputs = []
  if (docOptionsExpr) {
    for (const prop of docOptionsExpr.properties) {
      if (prop.key === "inputs") {
        docInputs = parsePinTypeMap(prop.value, (e) => staticHelper.evalStatic(e, topEnv), "蓝图")
      } else if (prop.key === "outputs") {
        docOutputs = parsePinTypeMap(prop.value, (e) => staticHelper.evalStatic(e, topEnv), "蓝图")
      }
    }
  }
  const docDescription = typeof docOptions.description === "string" && docOptions.description.trim()
    ? docOptions.description.trim()
    : ""
  const variables = Array.isArray(docOptions.variables) ? structuredClone(docOptions.variables) : []
  const builder = createScopeBuilder(registry, { isSubgraph: false, subgraphDefs, variables, allowMissingPlugins })
  const env = new Map(topEnv)
  const bpParamName = wFn.params[0]?.kind === "ident" ? wFn.params[0].name : "bp"
  env.set(bpParamName, { kind: "bp" })

  const isTriggerOrAuxMethod = (method) => {
    if (method === "draft" || method === "wire" || method === "onTrigger") return true
    const typeId = resolveScriptAlias(registry, method)
    return Boolean(typeId && lookupSpec(registry, typeId)?.trigger)
  }

  const hasNonTriggerStmt = wFn.body.some((stmt) => {
    const expr = stmt.type === "ExpressionStatement" ? stmt.expression
      : stmt.type === "VariableDeclaration" ? stmt.init : null
    const isTrigOrAux = expr?.type === "CallExpression"
      && expr.callee.type === "MemberExpression"
      && expr.callee.object.type === "Identifier"
      && expr.callee.object.name === bpParamName
      && isTriggerOrAuxMethod(expr.callee.property)
    return !isTrigOrAux
  })

  let startNode = null
  let startSpec = null
  let startTails = []
  if (docOptions.noStart !== true && (hasNonTriggerStmt || !wFn.body.length)) {
    const startId = typeof docOptions.startId === "string" && docOptions.startId ? docOptions.startId : "start"
    const created = builder.addNode("flow.start", { id: startId }, workflowCall.loc)
    startNode = created.node
    startSpec = created.spec
    startTails = [{ nodeId: startNode.id, pinId: "done" }]
  }
  if (startNode && wFn.params[1]) {
    if (wFn.params[1].kind === "ident") {
      env.set(wFn.params[1].name, { kind: "node", node: startNode, spec: startSpec })
    } else if (wFn.params[1].kind === "object") {
      for (const prop of wFn.params[1].props) {
        env.set(prop.alias, { kind: "pin", nodeId: startNode.id, pinId: prop.key, typeId: "flow.start" })
      }
    }
  }

  const outputNodeId = typeof docOptions.outputId === "string" && docOptions.outputId ? docOptions.outputId : "wf_out"
  let workflowOutputCount = 0
  const handleWorkflowReturn = (retStmt, curEnv, tails) => {
    const outNode = builder.addNode("flow.output", { id: outputNodeId }, retStmt.loc).node
    workflowOutputCount++
    builder.connectTails(tails, outNode.id)
    if (retStmt.argument?.type === "ObjectExpression") {
      for (const prop of retStmt.argument.properties) {
        const ref = builder.resolveValueRef(prop.value, curEnv)
        builder.addEdge(ref.nodeId, ref.pinId, outNode.id, prop.key)
      }
    }
  }

  const endTails = builder.compileStatements(wFn.body, env, startTails, { onReturn: handleWorkflowReturn })
  if (!workflowOutputCount && docOutputs.length && startNode && endTails.length) {
    const outNode = builder.addNode("flow.output", { id: outputNodeId }, workflowCall.loc).node
    builder.connectTails(endTails, outNode.id)
  }

  const doc = {
    formatVersion: 1,
    name: docName,
    ...(docDescription ? { description: docDescription } : {}),
    ...(docOptions.demo === true ? { demo: true } : {}),
    ...(docInputs.length ? { inputs: docInputs } : {}),
    ...(docOutputs.length ? { outputs: docOutputs } : {}),
    variables,
    subgraphs,
    nodes: builder.nodes,
    edges: builder.edges,
  }

  if (scriptMeta) {
    applyScriptMeta(doc, scriptMeta, { forceLayout: options.forceLayout === true })
  }
  if (options.layout !== false) {
    const preserveCoords = !options.forceLayout && Boolean(scriptMeta?.positions)
    applyLayoutToDoc(doc, registry, { preserveExistingCoords: preserveCoords })
  }
  if (registry?.collectRequiredPlugins) {
    const requiredPlugins = registry.collectRequiredPlugins(doc)
    if (requiredPlugins.length) doc.plugins = requiredPlugins
  }
  return doc
}

module.exports = {
  parseBlueprintScript,
  compileBlueprintScript,
  decompileBlueprintToScript,
  decompileBlueprintWithMap,
  patchBlueprintMeta,
  applyLayoutToDoc,
  resolveScriptAlias,
  primaryAliasForNode,
  extractScriptMeta,
  buildScriptMeta,
}
