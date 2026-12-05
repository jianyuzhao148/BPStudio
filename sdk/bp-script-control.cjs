"use strict"
const { sanitizeId, compileError } = require("./bp-script-aliases.cjs")

function createControlCompilers({
  isSubgraph,
  subgraphDefs,
  addNode,
  addEdge,
  connectTails,
  evalStatic,
  resolveValueRef,
  applyParamObject,
  extractMetaFromObj,
  compileStatements,
}) {
  function compileTransformCall(args, env, tails, preferredId, loc) {
    let idx = 0
    let name = ""
    if (args[idx]?.type === "Literal" && typeof args[idx].value === "string") {
      name = args[idx++].value
    }
    let bindingsArg = null
    let fnArg = null
    if (args[idx]?.type === "Function") {
      fnArg = args[idx]
    } else {
      bindingsArg = args[idx++]
      fnArg = args[idx]
    }
    if (!fnArg || fnArg.type !== "Function" || typeof fnArg.rawBody !== "string") {
      throw compileError("bp.transform 的最后一个参数必须是箭头函数或函数表达式", loc)
    }

    const custom = []
    const wirePairs = []
    let usesObjectBindings = false
    if (bindingsArg) {
      if (bindingsArg.type === "ObjectExpression") {
        usesObjectBindings = true
        for (const prop of bindingsArg.properties) {
          const pinId = sanitizeId(prop.key, "in")
          custom.push({ id: pinId, label: prop.key, type: "Any" })
          wirePairs.push({ pinId, ref: resolveValueRef(prop.value, env) })
        }
      } else {
        wirePairs.push({ pinId: "input", ref: resolveValueRef(bindingsArg, env) })
      }
    }

    let prelude = ""
    const firstParam = fnArg.params[0]
    if (firstParam) {
      if (firstParam.kind === "object") {
        const destruct = firstParam.props.map((p) => p.key === p.alias ? p.key : (p.key + ": " + p.alias)).join(", ")
        prelude = "const { " + destruct + " } = " + (usesObjectBindings ? "inputs" : "(input ?? {})") + "\n"
      } else if (firstParam.kind === "ident") {
        if (usesObjectBindings) {
          if (firstParam.name !== "inputs") prelude = "const " + firstParam.name + " = inputs\n"
        } else if (firstParam.name !== "input") {
          prelude = "const " + firstParam.name + " = input\n"
        }
      }
    }
    const rawBody = fnArg.rawBody.trim()
    const code = prelude + (fnArg.isExpression ? ("return (\n" + rawBody + "\n)") : rawBody)

    const { node, spec } = addNode("code.script", {
      id: preferredId || "transform",
      name: name || "纯数据变换",
      config: { language: "javascript", code },
      custom,
    }, loc)
    connectTails(tails, node.id)
    for (const pair of wirePairs) addEdge(pair.ref.nodeId, pair.ref.pinId, node.id, pair.pinId)
    return { node, spec, nextTails: [{ nodeId: node.id, pinId: "done" }] }
  }

  function compileLoopCall(kind, args, env, tails, preferredId, loc) {
    let idx = 0
    let name = ""
    if (args[idx]?.type === "Literal" && typeof args[idx].value === "string") {
      name = args[idx++].value
    }
    let itemsExpr = null
    if (kind === "forEach") {
      itemsExpr = args[idx++]
      if (!itemsExpr) throw compileError("bp.forEach 缺少列表参数", loc)
    }
    let optsObj = null
    let fnArg = args[idx]
    if (fnArg && fnArg.type === "ObjectExpression") {
      optsObj = fnArg
      fnArg = args[idx + 1]
    }
    if (!fnArg || fnArg.type !== "Function" || !Array.isArray(fnArg.body)) {
      throw compileError("bp." + kind + " 缺少循环体箭头函数 (...) => { ... }", loc)
    }

    const meta = extractMetaFromObj(optsObj, env)
    const typeId = kind === "forEach" ? "flow.foreach" : "flow.for-range"
    const { node, spec } = addNode(typeId, {
      id: meta.id || preferredId || (kind === "forEach" ? "foreach" : "for_range"),
      name: meta.name || name,
      breakpoint: meta.breakpoint,
    }, loc)
    connectTails(tails, node.id)
    if (itemsExpr && !(itemsExpr.type === "Literal" && itemsExpr.value === undefined)) {
      const itemsRef = resolveValueRef(itemsExpr, env, { expectArray: true })
      addEdge(itemsRef.nodeId, itemsRef.pinId, node.id, "items")
    }
    applyParamObject(node, spec, optsObj, env)

    const bodyEnv = new Map(env)
    const paramPins = kind === "forEach" ? ["item", "index", "state"] : ["index", "state"]
    fnArg.params.forEach((param, i) => {
      if (param.kind === "ident" && paramPins[i]) {
        bodyEnv.set(param.name, { kind: "pin", nodeId: node.id, pinId: paramPins[i], typeId })
      }
    })
    compileStatements(fnArg.body, bodyEnv, [{ nodeId: node.id, pinId: "each" }])
    return { node, spec, nextTails: [{ nodeId: node.id, pinId: "done" }] }
  }

  function compileParallelCall(args, env, tails, preferredId, loc) {
    let idx = 0
    let name = ""
    if (args[idx]?.type === "Literal" && typeof args[idx].value === "string") {
      name = args[idx++].value
    }
    let optsObj = null
    let branchesArg = args[idx]
    if (branchesArg && branchesArg.type === "ObjectExpression") {
      optsObj = branchesArg
      branchesArg = args[idx + 1]
    }
    if (!branchesArg || branchesArg.type !== "ArrayExpression") {
      throw compileError("bp.parallel 需要传入分支函数数组 [() => { ... }, ...]", loc)
    }
    if (branchesArg.elements.length > 3) {
      throw compileError("单个 bp.parallel 最多支持 3 路并行分支（更多并行请嵌套 bp.parallel）", loc)
    }
    const meta = extractMetaFromObj(optsObj, env)
    const { node, spec } = addNode("flow.parallel", {
      id: meta.id || preferredId || "parallel",
      name: meta.name || name,
      breakpoint: meta.breakpoint,
    }, loc)
    connectTails(tails, node.id)
    applyParamObject(node, spec, optsObj, env)
    branchesArg.elements.forEach((branchFn, bIdx) => {
      if (branchFn.type !== "Function" || !Array.isArray(branchFn.body)) {
        throw compileError("bp.parallel 的每个分支必须是 () => { ... }", branchFn.loc)
      }
      compileStatements(branchFn.body, new Map(env), [{ nodeId: node.id, pinId: "branch" + bIdx }])
    })
    return { node, spec, nextTails: [{ nodeId: node.id, pinId: "done" }] }
  }

  function compileRetryCall(args, env, tails, preferredId, loc) {
    let idx = 0
    let name = ""
    if (args[idx]?.type === "Literal" && typeof args[idx].value === "string") {
      name = args[idx++].value
    }
    let optsObj = null
    let fnArg = args[idx]
    if (fnArg && fnArg.type === "ObjectExpression") {
      optsObj = fnArg
      fnArg = args[idx + 1]
    }
    if (!fnArg || fnArg.type !== "Function" || !Array.isArray(fnArg.body)) {
      throw compileError("bp.retry 需要传入重试体函数 (attempt) => { ... }", loc)
    }
    const meta = extractMetaFromObj(optsObj, env)
    const { node, spec } = addNode("flow.retry", {
      id: meta.id || preferredId || "retry",
      name: meta.name || name,
      breakpoint: meta.breakpoint,
    }, loc)
    connectTails(tails, node.id)
    applyParamObject(node, spec, optsObj, env)
    const bodyEnv = new Map(env)
    if (fnArg.params[0]?.kind === "ident") {
      bodyEnv.set(fnArg.params[0].name, { kind: "pin", nodeId: node.id, pinId: "attempt", typeId: "flow.retry" })
    }
    compileStatements(fnArg.body, bodyEnv, [{ nodeId: node.id, pinId: "try" }])
    return { node, spec, nextTails: [{ nodeId: node.id, pinId: "done" }] }
  }

  function compileTriggerCall(typeId, methodLabel, args, env, preferredId, loc) {
    if (isSubgraph) throw compileError("子蓝图内禁止声明触发器 " + methodLabel, loc)
    let idx = 0
    let name = ""
    if (args[idx]?.type === "Literal" && typeof args[idx].value === "string") {
      name = args[idx++].value
    }
    let optsObj = null
    let fnArg = args[idx]
    if (fnArg && fnArg.type === "ObjectExpression") {
      optsObj = fnArg
      fnArg = args[idx + 1]
    }
    if (!fnArg || fnArg.type !== "Function" || !Array.isArray(fnArg.body)) {
      throw compileError("bp." + methodLabel + " 缺少触发回调 (event) => { ... }", loc)
    }
    const meta = extractMetaFromObj(optsObj, env)
    const { node, spec } = addNode(typeId, {
      id: meta.id || preferredId || sanitizeId(methodLabel, typeId.split(".").pop() || "trigger"),
      name: meta.name || name,
      breakpoint: meta.breakpoint,
      version: meta.version,
    }, loc)
    applyParamObject(node, spec, optsObj, env)
    const bodyEnv = new Map(env)
    if (fnArg.params[0]?.kind === "ident") {
      bodyEnv.set(fnArg.params[0].name, { kind: "node", node, spec })
    }
    const triggerOutPin = (spec.outputs ?? []).find((p) => p.type === "Exec")?.id || "done"
    compileStatements(fnArg.body, bodyEnv, [{ nodeId: node.id, pinId: triggerOutPin }])
    return { node, spec, nextTails: [], isTrigger: true }
  }

  function compileSubgraphCall(args, env, tails, preferredId, loc) {
    let idx = 0
    let name = ""
    if (args.length >= 2 && args[0]?.type === "Literal" && typeof args[0].value === "string"
        && (args[1]?.type === "Identifier" || (args[1]?.type === "Literal" && typeof args[1].value === "string"))) {
      name = args[idx++].value
    }
    const targetExpr = args[idx++]
    const inputsObj = args[idx]
    let sgId = ""
    if (targetExpr?.type === "Identifier" && env.has(targetExpr.name) && env.get(targetExpr.name)?.kind === "subgraph") {
      sgId = env.get(targetExpr.name).id
    } else {
      const staticId = evalStatic(targetExpr, env)
      if (staticId.ok && typeof staticId.value === "string") sgId = staticId.value
    }
    if (!sgId || !subgraphDefs.has(sgId)) {
      throw compileError("bp.call 引用了未定义的子蓝图：" + (sgId || "(空)"), loc)
    }
    const sg = subgraphDefs.get(sgId)
    const meta = extractMetaFromObj(inputsObj, env)
    const { node, spec } = addNode("flow.subgraph", {
      id: meta.id || preferredId || ("call_" + sgId),
      name: meta.name || name || sg.name,
      config: { subgraphId: sgId },
      breakpoint: meta.breakpoint,
    }, loc)
    connectTails(tails, node.id)
    applyParamObject(node, spec, inputsObj, env, sg.inputs)
    return { node, spec, nextTails: [{ nodeId: node.id, pinId: "done" }] }
  }

  function compileBranchCall(args, env, tails, preferredId, loc, stmtOpts = {}) {
    let idx = 0
    let name = ""
    if (args.length >= 3 && args[0]?.type === "Literal" && typeof args[0].value === "string") {
      name = args[idx++].value
    }
    const condExpr = args[idx++]
    let optsObj = null
    if (args[idx]?.type === "ObjectExpression") optsObj = args[idx++]
    const thenFn = args[idx++]
    const elseFn = args[idx]
    if (!condExpr || !thenFn || thenFn.type !== "Function" || !Array.isArray(thenFn.body)) {
      throw compileError("bp.branch 需要条件表达式和分支函数 () => { ... }", loc)
    }
    const meta = extractMetaFromObj(optsObj, env)
    const { node, spec } = addNode("flow.if", {
      id: meta.id || preferredId || "branch",
      name: meta.name || name,
      breakpoint: meta.breakpoint,
    }, loc)
    connectTails(tails, node.id)
    const staticCond = evalStatic(condExpr, env)
    if (staticCond.ok && typeof staticCond.value === "boolean") {
      node.config.value = staticCond.value
    } else {
      const condRef = resolveValueRef(condExpr, env)
      addEdge(condRef.nodeId, condRef.pinId, node.id, "value")
    }
    const thenTails = compileStatements(thenFn.body, new Map(env), [{ nodeId: node.id, pinId: "true" }], stmtOpts)
    const elseTails = elseFn?.type === "Function" && Array.isArray(elseFn.body)
      ? compileStatements(elseFn.body, new Map(env), [{ nodeId: node.id, pinId: "false" }], stmtOpts)
      : []
    return { node, spec, nextTails: [...thenTails, ...elseTails] }
  }

  function compileDraftCall(args, env, loc) {
    const fnArg = args[0]
    if (!fnArg || fnArg.type !== "Function" || !Array.isArray(fnArg.body)) {
      throw compileError("bp.draft 需要传入函数体 () => { ... }", loc)
    }
    for (const stmt of fnArg.body) {
      compileStatements([stmt], env, [])
    }
    return { node: null, spec: null, nextTails: [], isAuxiliary: true }
  }

  function compileWireCall(args, env, loc) {
    if (args.length === 4) {
      const vals = args.map((a) => evalStatic(a, env))
      if (vals.every((v) => v.ok && typeof v.value === "string")) {
        addEdge(vals[0].value, vals[1].value, vals[2].value, vals[3].value)
        return { node: null, spec: null, nextTails: [], isAuxiliary: true }
      }
    }
    throw compileError('bp.wire 需要 4 个字符串参数：bp.wire("fromNode", "fromPin", "toNode", "toPin")', loc)
  }

  return {
    compileTransformCall,
    compileLoopCall,
    compileParallelCall,
    compileRetryCall,
    compileTriggerCall,
    compileSubgraphCall,
    compileBranchCall,
    compileDraftCall,
    compileWireCall,
  }
}

module.exports = { createControlCompilers }
