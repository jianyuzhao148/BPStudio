"use strict"
const {
  sanitizeId,
  compileError,
  lookupSpec,
  resolveScriptAlias,
  paramAliasesForNode,
  defaultDataOutputPin,
} = require("./bp-script-aliases.cjs")
const { createControlCompilers } = require("./bp-script-control.cjs")

const COMPARISON_OPS = new Set([">", ">=", "<", "<=", "==", "!=", "===", "!=="])
const ARITHMETIC_OPS = new Set(["+", "-", "*", "/", "%"])
const ALWAYS_META_KEYS = new Set(["id", "breakpoint", "custom"])
const OPTIONAL_META_KEYS = new Set(["name", "version"])

function specDeclaresParam(spec, key) {
  if (!spec) return false
  if ((spec.inputs ?? []).some((p) => p.type !== "Exec" && p.id === key)) return true
  if ((spec.fields ?? []).some((f) => f.id === key)) return true
  if (spec.defaults && Object.prototype.hasOwnProperty.call(spec.defaults, key)) return true
  return false
}

function createScopeBuilder(registry, { isSubgraph = false, subgraphDefs = new Map(), variables = [], allowMissingPlugins = false } = {}) {
  const nodes = []
  const edges = []
  const usedIds = new Set()
  const nodeMap = new Map()
  const edgeKeys = new Set()
  let seq = 0

  function allocId(preferred, fallbackPrefix = "node") {
    const base = sanitizeId(preferred, fallbackPrefix + "_" + (++seq))
    if (!usedIds.has(base)) {
      usedIds.add(base)
      return base
    }
    let idx = 2
    while (usedIds.has(base + "_" + idx)) idx++
    const next = base + "_" + idx
    usedIds.add(next)
    return next
  }

  function makeFallbackSpec(typeId, mode = "action") {
    return {
      id: typeId,
      label: typeId,
      mode,
      version: 1,
      inputs: mode === "action" ? [{ id: "in", label: "执行", type: "Exec", multiple: true }] : [],
      outputs: mode === "action" ? [{ id: "done", label: "完成", type: "Exec" }] : [],
      fields: [],
      defaults: {},
      dynamicInputs: true,
      missing: true,
    }
  }

  function addNode(typeId, { id, name, config = {}, custom = [], breakpoint, version, fallbackMode } = {}, loc) {
    let spec = lookupSpec(registry, typeId)
    if (!spec) {
      if (!allowMissingPlugins) throw compileError("未知节点类型：" + typeId, loc)
      spec = makeFallbackSpec(typeId, fallbackMode || "action")
    }
    const nodeId = allocId(id, typeId.split(".").pop() || "node")
    const mergedConfig = { ...structuredClone(spec.defaults ?? {}), ...config }
    const node = {
      id: nodeId,
      typeId,
      version: Number.isFinite(version) ? version : (spec.version ?? 1),
      x: 0,
      y: 0,
      config: mergedConfig,
      custom: Array.isArray(custom) ? structuredClone(custom) : [],
      ...(name ? { name } : {}),
      ...(breakpoint === true ? { breakpoint: true } : {}),
    }
    nodes.push(node)
    nodeMap.set(nodeId, { node, spec })
    return { node, spec }
  }

  function addEdge(fromNodeId, fromPinId, toNodeId, toPinId) {
    const key = fromNodeId + "\0" + fromPinId + "\0" + toNodeId + "\0" + toPinId
    if (edgeKeys.has(key)) return
    edgeKeys.add(key)
    edges.push({
      from: { nodeId: fromNodeId, pinId: fromPinId },
      to: { nodeId: toNodeId, pinId: toPinId },
    })
  }

  function connectTails(tails, toNodeId, toPinId = "in") {
    for (const tail of tails) {
      if (tail?.nodeId && tail?.pinId) addEdge(tail.nodeId, tail.pinId, toNodeId, toPinId)
    }
  }

  function evalStatic(expr, env) {
    if (!expr) return { ok: true, value: undefined }
    if (expr.type === "Literal") return { ok: true, value: expr.value }
    if (expr.type === "UnaryExpression") {
      const inner = evalStatic(expr.argument, env)
      if (!inner.ok) return { ok: false }
      if (expr.operator === "-") return { ok: true, value: -inner.value }
      if (expr.operator === "+") return { ok: true, value: +inner.value }
      if (expr.operator === "!") return { ok: true, value: !inner.value }
      return { ok: false }
    }
    if (expr.type === "ArrayExpression") {
      const out = []
      for (const el of expr.elements) {
        const res = evalStatic(el, env)
        if (!res.ok) return { ok: false }
        out.push(res.value)
      }
      return { ok: true, value: out }
    }
    if (expr.type === "ObjectExpression") {
      const out = {}
      for (const prop of expr.properties) {
        const res = evalStatic(prop.value, env)
        if (!res.ok) return { ok: false }
        out[prop.key] = res.value
      }
      return { ok: true, value: out }
    }
    if (expr.type === "Identifier" && env && env.has(expr.name)) {
      const binding = env.get(expr.name)
      if (binding?.kind === "static") return { ok: true, value: binding.value }
    }
    return { ok: false }
  }

  function boxLiteral(value, loc) {
    if (typeof value === "string") {
      const { node } = addNode("data.text", { id: "lit_text", config: { text: value } }, loc)
      return { kind: "pin", nodeId: node.id, pinId: "text", typeId: "data.text" }
    }
    if (typeof value === "number") {
      const { node } = addNode("data.number", { id: "lit_num", config: { value } }, loc)
      return { kind: "pin", nodeId: node.id, pinId: "value", typeId: "data.number" }
    }
    if (typeof value === "boolean") {
      const { node } = addNode("data.boolean", { id: "lit_bool", config: { value } }, loc)
      return { kind: "pin", nodeId: node.id, pinId: "value", typeId: "data.boolean" }
    }
    const text = JSON.stringify(value ?? null)
    const { node } = addNode("json.parse", { id: "lit_json", config: { text } }, loc)
    return { kind: "pin", nodeId: node.id, pinId: "document", typeId: "json.parse" }
  }

  function buildListRef(elements, env, loc) {
    const { node } = addNode("data.list", { id: "list" }, loc)
    for (const el of elements) {
      const ref = resolveValueRef(el, env)
      addEdge(ref.nodeId, ref.pinId, node.id, "images")
    }
    return { kind: "pin", nodeId: node.id, pinId: "items", typeId: "data.list" }
  }

  function resolveValueRef(expr, env, { expectArray = false } = {}) {
    if (!expr) throw compileError("表达式为空")
    if (expr.type === "ArrayExpression" && expectArray) {
      return buildListRef(expr.elements, env, expr.loc)
    }
    const staticRes = evalStatic(expr, env)
    if (staticRes.ok) return boxLiteral(staticRes.value, expr.loc)

    if (expr.type === "Identifier") {
      const binding = env.get(expr.name)
      if (!binding) throw compileError("未定义的变量或步骤引用：" + expr.name, expr.loc)
      if (binding.kind === "pin") return binding
      if (binding.kind === "node") {
        const sg = binding.spec.subgraphRole === "call" ? subgraphDefs.get(binding.node.config?.subgraphId) : null
        const pinId = defaultDataOutputPin(binding.spec, sg)
        if (!pinId) throw compileError("节点「" + binding.node.id + "」没有可默认引用的数据输出引脚，请显式指定引脚名", expr.loc)
        return { kind: "pin", nodeId: binding.node.id, pinId, typeId: binding.node.typeId }
      }
      throw compileError("「" + expr.name + "」不能作为数据引脚引用", expr.loc)
    }

    if (expr.type === "MemberExpression" && !expr.computed) {
      if (expr.object.type === "Identifier" && env.has(expr.object.name)) {
        const binding = env.get(expr.object.name)
        if (binding.kind === "node") {
          return { kind: "pin", nodeId: binding.node.id, pinId: expr.property, typeId: binding.node.typeId }
        }
        if (binding.kind === "pin") {
          const { node } = addNode("json.get", { id: "get_" + expr.property, config: { path: expr.property } }, expr.loc)
          addEdge(binding.nodeId, binding.pinId, node.id, "source")
          return { kind: "pin", nodeId: node.id, pinId: "value", typeId: "json.get" }
        }
      }
      const parentRef = resolveValueRef(expr.object, env)
      const { node } = addNode("json.get", { id: "get_" + expr.property, config: { path: expr.property } }, expr.loc)
      addEdge(parentRef.nodeId, parentRef.pinId, node.id, "source")
      return { kind: "pin", nodeId: node.id, pinId: "value", typeId: "json.get" }
    }

    if (expr.type === "ArrayExpression") {
      return buildListRef(expr.elements, env, expr.loc)
    }

    if (expr.type === "TemplateLiteral") {
      const custom = []
      const refs = []
      let tpl = ""
      let idx = 0
      for (const part of expr.parts) {
        if (part.kind === "text") {
          tpl += part.value
        } else {
          const pinId = "v" + (idx++)
          custom.push({ id: pinId, label: pinId, type: "Any" })
          refs.push({ pinId, ref: resolveValueRef(part.expression, env) })
          tpl += "{{" + pinId + "}}"
        }
      }
      const { node } = addNode("text.template", { id: "tpl", config: { template: tpl }, custom }, expr.loc)
      for (const { pinId, ref } of refs) addEdge(ref.nodeId, ref.pinId, node.id, pinId)
      return { kind: "pin", nodeId: node.id, pinId: "text", typeId: "text.template" }
    }

    if (expr.type === "BinaryExpression" && COMPARISON_OPS.has(expr.operator)) {
      const leftRef = resolveValueRef(expr.left, env)
      const rightRef = resolveValueRef(expr.right, env)
      const normalizedOp = expr.operator === "===" ? "==" : expr.operator === "!==" ? "!=" : expr.operator
      const { node } = addNode("data.greater", { id: "cmp", config: { op: normalizedOp } }, expr.loc)
      addEdge(leftRef.nodeId, leftRef.pinId, node.id, "a")
      addEdge(rightRef.nodeId, rightRef.pinId, node.id, "b")
      return { kind: "pin", nodeId: node.id, pinId: "value", typeId: "data.greater" }
    }

    if (expr.type === "BinaryExpression" && ARITHMETIC_OPS.has(expr.operator)) {
      const leftRef = resolveValueRef(expr.left, env)
      const rightRef = resolveValueRef(expr.right, env)
      const { node } = addNode("data.add", { id: "calc", config: { op: expr.operator } }, expr.loc)
      addEdge(leftRef.nodeId, leftRef.pinId, node.id, "a")
      addEdge(rightRef.nodeId, rightRef.pinId, node.id, "b")
      return { kind: "pin", nodeId: node.id, pinId: "value", typeId: "data.add" }
    }

    if (expr.type === "UnaryExpression" && expr.operator === "!") {
      const inner = resolveValueRef(expr.argument, env)
      const { node } = addNode("data.select", { id: "not" }, expr.loc)
      const falseLit = boxLiteral(false, expr.loc)
      const trueLit = boxLiteral(true, expr.loc)
      addEdge(inner.nodeId, inner.pinId, node.id, "condition")
      addEdge(falseLit.nodeId, falseLit.pinId, node.id, "whenTrue")
      addEdge(trueLit.nodeId, trueLit.pinId, node.id, "whenFalse")
      return { kind: "pin", nodeId: node.id, pinId: "value", typeId: "data.select" }
    }

    if (expr.type === "CallExpression") {
      const callRes = compileCallExpression(expr, env, [], null, { pureOnly: true })
      const sg = callRes.spec.subgraphRole === "call" ? subgraphDefs.get(callRes.node.config?.subgraphId) : null
      const pinId = defaultDataOutputPin(callRes.spec, sg)
      if (!pinId) throw compileError("表达式调用「" + callRes.node.typeId + "」没有数据输出", expr.loc)
      return { kind: "pin", nodeId: callRes.node.id, pinId, typeId: callRes.node.typeId }
    }

    throw compileError("不支持的表达式类型：" + expr.type, expr.loc)
  }

  function applyParamObject(node, spec, objExpr, env, extraTargetPins = null) {
    if (!objExpr) return
    if (objExpr.type !== "ObjectExpression") {
      throw compileError("节点参数必须是对象字面量 {...}", objExpr.loc)
    }
    const inputPinsById = new Map((spec.inputs ?? []).filter((p) => p.type !== "Exec").map((p) => [p.id, p]))
    if (spec.variableAccess === "set") {
      inputPinsById.set("value", { id: "value", label: "值", type: "Any" })
    }
    for (const customPin of node.custom ?? []) {
      if (customPin?.id) inputPinsById.set(customPin.id, customPin)
    }
    const inputIds = new Set(inputPinsById.keys())
    const fieldIds = new Set([...(spec.fields ?? []).map((f) => f.id), ...Object.keys(spec.defaults ?? {})])
    if (spec.variableAccess) fieldIds.add("variableId")
    if (spec.variableAccess === "set") fieldIds.add("value")
    if (extraTargetPins) {
      for (const p of extraTargetPins) {
        inputIds.add(p.id)
        inputPinsById.set(p.id, p)
        if (!p.multiple) fieldIds.add(p.id)
      }
    }
    const synonyms = paramAliasesForNode(spec)

    for (const prop of objExpr.properties) {
      const rawKey = prop.key
      if (ALWAYS_META_KEYS.has(rawKey)) continue
      if (OPTIONAL_META_KEYS.has(rawKey) && !inputIds.has(rawKey) && !fieldIds.has(rawKey)) continue
      if (rawKey === "inputs" && prop.value.type === "ObjectExpression" && spec.dynamicInputs) {
        for (const dynProp of prop.value.properties) {
          const pinId = sanitizeId(dynProp.key, "in")
          if (!node.custom.some((p) => p.id === pinId) && !inputIds.has(pinId)) {
            node.custom.push({ id: pinId, label: dynProp.key, type: "Any" })
          }
          const ref = resolveValueRef(dynProp.value, env)
          addEdge(ref.nodeId, ref.pinId, node.id, pinId)
        }
        continue
      }
      const key = synonyms[rawKey] ?? rawKey
      const targetPort = inputPinsById.get(key)
      if (targetPort?.multiple === true && prop.value.type === "ArrayExpression") {
        for (const el of prop.value.elements) {
          const ref = resolveValueRef(el, env)
          addEdge(ref.nodeId, ref.pinId, node.id, key)
        }
        continue
      }
      const expectArray = Boolean(targetPort && typeof targetPort.type === "string" && targetPort.type.endsWith("[]"))
      if (expectArray && prop.value.type === "ArrayExpression") {
        const ref = resolveValueRef(prop.value, env, { expectArray: true })
        addEdge(ref.nodeId, ref.pinId, node.id, key)
        continue
      }
      const staticVal = evalStatic(prop.value, env)
      if (staticVal.ok) {
        if (spec.missing) {
          node.config[key] = staticVal.value
          continue
        }
        if (fieldIds.has(key)) {
          node.config[key] = staticVal.value
          continue
        }
        if (inputIds.has(key)) {
          const litRef = boxLiteral(staticVal.value, prop.loc)
          addEdge(litRef.nodeId, litRef.pinId, node.id, key)
          continue
        }
        if (spec.dynamicInputs) {
          const pinId = sanitizeId(key, "in")
          if (!node.custom.some((p) => p.id === pinId)) {
            node.custom.push({ id: pinId, label: key, type: "Any" })
          }
          const litRef = boxLiteral(staticVal.value, prop.loc)
          addEdge(litRef.nodeId, litRef.pinId, node.id, pinId)
          continue
        }
        node.config[key] = staticVal.value
        continue
      }

      const ref = resolveValueRef(prop.value, env)
      if (inputIds.has(key) || spec.missing) {
        addEdge(ref.nodeId, ref.pinId, node.id, key)
      } else if (spec.dynamicInputs) {
        const pinId = sanitizeId(key, "in")
        if (!node.custom.some((p) => p.id === pinId)) {
          node.custom.push({ id: pinId, label: key, type: "Any" })
        }
        addEdge(ref.nodeId, ref.pinId, node.id, pinId)
      } else {
        throw compileError("节点「" + spec.id + "」不存在可连线的输入引脚：" + key, prop.loc)
      }
    }
  }

  function extractMetaFromObj(objExpr, env, spec = null) {
    const meta = {}
    if (!objExpr || objExpr.type !== "ObjectExpression") return meta
    for (const prop of objExpr.properties) {
      const isMeta = ALWAYS_META_KEYS.has(prop.key)
        || (OPTIONAL_META_KEYS.has(prop.key) && !specDeclaresParam(spec, prop.key))
      if (isMeta) {
        const val = evalStatic(prop.value, env)
        if (val.ok) meta[prop.key] = val.value
      }
    }
    return meta
  }

  const control = createControlCompilers({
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
  })

  function compileCallExpression(expr, env, tails, preferredId, { pureOnly = false, stmtOpts = {} } = {}) {
    if (expr.type !== "CallExpression" || expr.callee.type !== "MemberExpression" || expr.callee.computed) {
      throw compileError("仅支持通过 bp.<方法>(...) 调用蓝图节点", expr.loc)
    }
    const bpVar = expr.callee.object
    if (bpVar.type !== "Identifier" || env.get(bpVar.name)?.kind !== "bp") {
      throw compileError("未知调用对象：" + (bpVar.name || "(表达式)") + "，请使用 bp.<节点方法>(...)", expr.loc)
    }
    const method = expr.callee.property
    const args = expr.args

    if (method === "draft") return control.compileDraftCall(args, env, expr.loc)
    if (method === "wire") return control.compileWireCall(args, env, expr.loc)
    if (method === "branch") return control.compileBranchCall(args, env, tails, preferredId, expr.loc, stmtOpts)
    if (method === "transform") return control.compileTransformCall(args, env, tails, preferredId, expr.loc)
    if (method === "forEach" || method === "forRange") return control.compileLoopCall(method, args, env, tails, preferredId, expr.loc)
    if (method === "parallel") return control.compileParallelCall(args, env, tails, preferredId, expr.loc)
    if (method === "retry") return control.compileRetryCall(args, env, tails, preferredId, expr.loc)
    if (method === "call") return control.compileSubgraphCall(args, env, tails, preferredId, expr.loc)
    if (method === "onTrigger") {
      const staticType = evalStatic(args[0], env)
      if (!staticType.ok || typeof staticType.value !== "string") {
        throw compileError("bp.onTrigger 第一个参数必须是静态触发器节点 typeId 字符串", expr.loc)
      }
      return control.compileTriggerCall(staticType.value, "onTrigger", args.slice(1), env, preferredId, expr.loc)
    }

    let typeId
    let argStart = 0
    const isPureCall = method === "pure"
    if (method === "node" || isPureCall) {
      const staticType = evalStatic(args[0], env)
      if (!staticType.ok || typeof staticType.value !== "string") {
        throw compileError("bp." + method + " 第一个参数必须是静态节点 typeId 字符串", expr.loc)
      }
      typeId = staticType.value
      argStart = 1
    } else {
      typeId = resolveScriptAlias(registry, method)
      if (!typeId) {
        throw compileError("未知蓝图节点方法 bp." + method + "（扩展节点请用 bp.node(\"<typeId>\", ...)）", expr.loc)
      }
      if (lookupSpec(registry, typeId)?.trigger && args[args.length - 1]?.type === "Function") {
        return control.compileTriggerCall(typeId, method, args, env, preferredId, expr.loc)
      }
    }

    let name = ""
    let paramsObj = null
    let singleArg = null
    const rest = args.slice(argStart)
    if (rest.length === 1) {
      if (rest[0].type === "ObjectExpression") paramsObj = rest[0]
      else singleArg = rest[0]
    } else if (rest.length >= 2) {
      if (rest[0].type === "Literal" && typeof rest[0].value === "string") {
        name = rest[0].value
        if (rest[1].type === "ObjectExpression") paramsObj = rest[1]
        else singleArg = rest[1]
      } else {
        throw compileError("bp." + method + " 参数格式应为 (名称?, { ...配置或输入 })", expr.loc)
      }
    }

    const resolvedSpec = lookupSpec(registry, typeId)
    const meta = extractMetaFromObj(paramsObj, env, resolvedSpec)
    const aliasPreset = resolvedSpec?.script?.aliasPresets?.[method]
    const initConfig = aliasPreset && typeof aliasPreset === "object" ? structuredClone(aliasPreset) : {}
    const { node, spec } = addNode(typeId, {
      id: meta.id || preferredId,
      name: meta.name || name,
      config: initConfig,
      custom: Array.isArray(meta.custom) ? meta.custom : [],
      breakpoint: meta.breakpoint,
      version: meta.version,
      fallbackMode: isPureCall ? "pure" : "action",
    }, expr.loc)

    if (pureOnly && spec.mode !== "pure") {
      throw compileError("动作节点「" + typeId + "」不能内嵌在数据表达式中，请拆为独立语句", expr.loc)
    }
    if (spec.mode !== "pure" && !spec.entry) connectTails(tails, node.id)

    if (paramsObj) {
      applyParamObject(node, spec, paramsObj, env)
    } else if (singleArg) {
      const firstIn = (spec.inputs ?? []).find((p) => p.type !== "Exec")
      if (!firstIn) throw compileError("节点「" + typeId + "」不接受位置参数", singleArg.loc)
      const staticVal = evalStatic(singleArg, env)
      const fieldIds = new Set([...(spec.fields ?? []).map((f) => f.id), ...Object.keys(spec.defaults ?? {})])
      if (staticVal.ok && fieldIds.has(firstIn.id)) {
        node.config[firstIn.id] = staticVal.value
      } else {
        const ref = resolveValueRef(singleArg, env)
        addEdge(ref.nodeId, ref.pinId, node.id, firstIn.id)
      }
    }

    if (spec.mode === "pure") return { node, spec, nextTails: tails }
    const defaultExit = (spec.outputs ?? []).some((p) => p.id === "done" && p.type === "Exec")
      ? "done"
      : (spec.outputs ?? []).find((p) => p.type === "Exec")?.id ?? null
    return {
      node,
      spec,
      nextTails: defaultExit ? [{ nodeId: node.id, pinId: defaultExit }] : [],
    }
  }

  function detectPauseBranchCondition(testExpr, env) {
    let negated = false
    let inner = testExpr
    if (inner.type === "UnaryExpression" && inner.operator === "!") {
      negated = true
      inner = inner.argument
    }
    if (inner.type === "MemberExpression" && !inner.computed && inner.object.type === "Identifier") {
      const binding = env.get(inner.object.name)
      if (binding?.kind === "node" && binding.node.typeId === "flow.pause"
          && (inner.property === "approved" || inner.property === "rejected")) {
        const isApproved = inner.property === "approved"
        const wantApproved = negated ? !isApproved : isApproved
        return {
          pauseNodeId: binding.node.id,
          thenPin: wantApproved ? "approved" : "rejected",
          elsePin: wantApproved ? "rejected" : "approved",
        }
      }
    }
    return null
  }

  function compileStatements(stmts, env, startTails, { onReturn, collectFailable } = {}) {
    let tails = [...startTails]
    for (const stmt of stmts) {
      if (stmt.type === "VariableDeclaration") {
        const preferredId = stmt.target.kind === "ident" ? stmt.target.name : null
        const init = stmt.init
        if (init.type === "CallExpression" && init.callee.type === "MemberExpression"
            && init.callee.object.type === "Identifier" && env.get(init.callee.object.name)?.kind === "bp") {
          const res = compileCallExpression(init, env, tails, preferredId)
          if (!res.node || !res.spec) {
            throw compileError("bp." + init.callee.property + " 不返回节点，不能赋值给变量", stmt.loc)
          }
          if (collectFailable && (
            (res.spec.outputs ?? []).some((p) => p.id === "failed" && p.type === "Exec")
            || (allowMissingPlugins && res.spec.missing === true && res.spec.mode !== "pure")
          )) {
            collectFailable.push(res)
          }
          if (!res.isTrigger) tails = res.nextTails
          if (stmt.target.kind === "ident") {
            env.set(stmt.target.name, { kind: "node", node: res.node, spec: res.spec })
          } else {
            for (const prop of stmt.target.props) {
              env.set(prop.alias, { kind: "pin", nodeId: res.node.id, pinId: prop.key, typeId: res.node.typeId })
            }
          }
          continue
        }
        const staticVal = evalStatic(init, env)
        if (staticVal.ok && stmt.target.kind === "ident") {
          env.set(stmt.target.name, { kind: "static", value: staticVal.value })
          continue
        }
        const ref = resolveValueRef(init, env)
        if (stmt.target.kind === "ident") {
          env.set(stmt.target.name, ref)
        } else {
          for (const prop of stmt.target.props) {
            const { node } = addNode("json.get", { id: "get_" + prop.alias, config: { path: prop.key } }, stmt.loc)
            addEdge(ref.nodeId, ref.pinId, node.id, "source")
            env.set(prop.alias, { kind: "pin", nodeId: node.id, pinId: "value", typeId: "json.get" })
          }
        }
        continue
      }

      if (stmt.type === "ExpressionStatement") {
        const res = compileCallExpression(stmt.expression, env, tails, null, { stmtOpts: { onReturn, collectFailable } })
        if (collectFailable && res.spec && (
          (res.spec.outputs ?? []).some((p) => p.id === "failed" && p.type === "Exec")
          || (allowMissingPlugins && res.spec.missing === true && res.spec.mode !== "pure")
        )) {
          collectFailable.push(res)
        }
        if (!res.isTrigger && !res.isAuxiliary) tails = res.nextTails
        continue
      }

      if (stmt.type === "IfStatement") {
        const pauseCond = detectPauseBranchCondition(stmt.test, env)
        let thenStart
        let elseStart
        if (pauseCond) {
          thenStart = [{ nodeId: pauseCond.pauseNodeId, pinId: pauseCond.thenPin }]
          elseStart = [{ nodeId: pauseCond.pauseNodeId, pinId: pauseCond.elsePin }]
        } else {
          const staticCond = evalStatic(stmt.test, env)
          const { node: ifNode } = addNode("flow.if", { id: "branch" }, stmt.loc)
          connectTails(tails, ifNode.id)
          if (staticCond.ok && typeof staticCond.value === "boolean") {
            ifNode.config.value = staticCond.value
          } else {
            const condRef = resolveValueRef(stmt.test, env)
            addEdge(condRef.nodeId, condRef.pinId, ifNode.id, "value")
          }
          thenStart = [{ nodeId: ifNode.id, pinId: "true" }]
          elseStart = [{ nodeId: ifNode.id, pinId: "false" }]
        }
        const thenTails = compileStatements(stmt.consequent, new Map(env), thenStart, { onReturn, collectFailable })
        const elseTails = stmt.alternate
          ? compileStatements(stmt.alternate, new Map(env), elseStart, { onReturn, collectFailable })
          : (pauseCond ? [] : elseStart)
        tails = [...thenTails, ...elseTails]
        continue
      }

      if (stmt.type === "TryStatement") {
        const failable = []
        const tryEnv = new Map(env)
        const tryTails = compileStatements(stmt.block, tryEnv, tails, { onReturn, collectFailable: failable })
        if (!failable.length) {
          throw compileError("try 代码块内没有带 failed 出口的动作节点", stmt.loc)
        }
        for (const [k, v] of tryEnv.entries()) {
          if (!env.has(k) && (v?.kind === "node" || v?.kind === "pin")) env.set(k, v)
        }
        let failStarts = failable.map((item) => ({ nodeId: item.node.id, pinId: "failed" }))
        const catchEnv = new Map(tryEnv)
        if (stmt.param) {
          const singleErrSource = failable.length === 1
            ? failable.find((item) =>
              (item.spec.outputs ?? []).some((p) => p.id === "error" && p.type === "Text")
              || (allowMissingPlugins && item.spec.missing === true)
            )
            : null
          if (singleErrSource) {
            catchEnv.set(stmt.param, { kind: "pin", nodeId: singleErrSource.node.id, pinId: "error", typeId: singleErrSource.node.typeId })
          } else if (lookupSpec(registry, "flow.catch")) {
            const { node: catchNode } = addNode("flow.catch", { id: "catch" }, stmt.loc)
            connectTails(failStarts, catchNode.id)
            failStarts = [{ nodeId: catchNode.id, pinId: "done" }]
            catchEnv.set(stmt.param, { kind: "pin", nodeId: catchNode.id, pinId: "error", typeId: "flow.catch" })
          } else {
            const fallbackSource = [...failable].reverse().find((item) =>
              (item.spec.outputs ?? []).some((p) => p.id === "error" && p.type === "Text")
              || (allowMissingPlugins && item.spec.missing === true)
            )
            if (fallbackSource) {
              catchEnv.set(stmt.param, { kind: "pin", nodeId: fallbackSource.node.id, pinId: "error", typeId: fallbackSource.node.typeId })
            }
          }
        }
        const catchTails = compileStatements(stmt.handler, catchEnv, failStarts, { onReturn, collectFailable })
        tails = [...tryTails, ...catchTails]
        continue
      }

      if (stmt.type === "BreakStatement") {
        const { node } = addNode("flow.break", { id: "break" }, stmt.loc)
        connectTails(tails, node.id)
        tails = []
        continue
      }

      if (stmt.type === "ReturnStatement") {
        if (typeof onReturn === "function") {
          onReturn(stmt, env, tails)
          tails = []
          continue
        }
        throw compileError("return 语句只能出现在 workflow(...) 或 subgraph(...) 函数体内", stmt.loc)
      }

      throw compileError("不支持的语句类型：" + stmt.type, stmt.loc)
    }
    return tails
  }

  return {
    nodes,
    edges,
    usedIds,
    addNode,
    addEdge,
    connectTails,
    evalStatic,
    resolveValueRef,
    compileStatements,
  }
}

module.exports = { createScopeBuilder }
