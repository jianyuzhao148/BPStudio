"use strict"

const KEYWORDS = new Set([
  "const", "let", "var", "if", "else", "return", "break",
  "try", "catch", "async", "await", "export", "default",
  "function", "true", "false", "null", "undefined",
])

const MULTI_OPS = [
  "===", "!==", "=>", "==", "!=", "<=", ">=", "&&", "||", "??",
]

const SINGLE_PUNCT = new Set("(){}[],.:;+-*/%<>!=")

function isIdentStart(ch) {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || ch === "_" || ch === "$" || code >= 128
}

function isIdentPart(ch) {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return isIdentStart(ch) || (code >= 48 && code <= 57)
}

function createSyntaxError(message, loc) {
  const suffix = loc ? "（第 " + loc.line + " 行，第 " + loc.col + " 列）" : ""
  const err = new Error("蓝图脚本语法错误：" + message + suffix)
  err.loc = loc ?? null
  return err
}

function readEscape(source, index, loc) {
  if (index >= source.length) throw createSyntaxError("字符串转义未闭合", loc)
  const ch = source[index]
  if (ch === "n") return { value: "\n", next: index + 1 }
  if (ch === "r") return { value: "\r", next: index + 1 }
  if (ch === "t") return { value: "\t", next: index + 1 }
  if (ch === "\\") return { value: "\\", next: index + 1 }
  if (ch === "'") return { value: "'", next: index + 1 }
  if (ch === '"') return { value: '"', next: index + 1 }
  if (ch === "`") return { value: "`", next: index + 1 }
  if (ch === "$") return { value: "$", next: index + 1 }
  if (ch === "0") return { value: "\0", next: index + 1 }
  if (ch === "u") {
    if (source[index + 1] === "{") {
      const end = source.indexOf("}", index + 2)
      if (end < 0) throw createSyntaxError("Unicode 转义缺少闭合 }", loc)
      const hex = source.slice(index + 2, end)
      const cp = parseInt(hex, 16)
      if (!Number.isFinite(cp)) throw createSyntaxError("无效的 Unicode 转义：\\u{" + hex + "}", loc)
      return { value: String.fromCodePoint(cp), next: end + 1 }
    }
    const hex = source.slice(index + 1, index + 5)
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw createSyntaxError("无效的 Unicode 转义：\\u" + hex, loc)
    return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 5 }
  }
  if (ch === "x") {
    const hex = source.slice(index + 1, index + 3)
    if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw createSyntaxError("无效的十六进制转义：\\x" + hex, loc)
    return { value: String.fromCharCode(parseInt(hex, 16)), next: index + 3 }
  }
  return { value: ch, next: index + 1 }
}

function tokenize(source) {
  const tokens = []
  let i = 0
  let line = 1
  let col = 1
  const len = source.length

  const advance = (count = 1) => {
    for (let k = 0; k < count; k++) {
      if (source[i] === "\n") { line++; col = 1 } else { col++ }
      i++
    }
  }

  while (i < len) {
    const ch = source[i]
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\uFEFF") {
      advance()
      continue
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < len && source[i] !== "\n") advance()
      continue
    }
    if (ch === "/" && source[i + 1] === "*") {
      const startLoc = { line, col }
      advance(2)
      let closed = false
      while (i < len) {
        if (source[i] === "*" && source[i + 1] === "/") {
          advance(2)
          closed = true
          break
        }
        advance()
      }
      if (!closed) throw createSyntaxError("多行注释未闭合", startLoc)
      continue
    }

    const start = i
    const loc = { line, col }

    if (ch === "'" || ch === '"') {
      const quote = ch
      advance()
      let value = ""
      let closed = false
      while (i < len) {
        const cur = source[i]
        if (cur === quote) {
          advance()
          closed = true
          break
        }
        if (cur === "\n" || cur === "\r") throw createSyntaxError("字符串缺少闭合引号", loc)
        if (cur === "\\") {
          advance()
          const esc = readEscape(source, i, { line, col })
          value += esc.value
          advance(esc.next - i)
          continue
        }
        value += cur
        advance()
      }
      if (!closed) throw createSyntaxError("字符串缺少闭合引号", loc)
      tokens.push({ type: "string", value, start, end: i, loc })
      continue
    }

    if (ch === "`") {
      advance()
      const parts = []
      let buf = ""
      let closed = false
      while (i < len) {
        const cur = source[i]
        if (cur === "`") {
          advance()
          parts.push({ kind: "text", value: buf })
          closed = true
          break
        }
        if (cur === "\\") {
          advance()
          const esc = readEscape(source, i, { line, col })
          buf += esc.value
          advance(esc.next - i)
          continue
        }
        if (cur === "$" && source[i + 1] === "{") {
          parts.push({ kind: "text", value: buf })
          buf = ""
          advance(2)
          const exprStart = i
          let depth = 1
          while (i < len && depth > 0) {
            const c = source[i]
            if (c === "'" || c === '"' || c === "`") {
              const q = c
              advance()
              while (i < len) {
                if (source[i] === "\\") { advance(2); continue }
                if (source[i] === q) { advance(); break }
                advance()
              }
              continue
            }
            if (c === "{") depth++
            else if (c === "}") {
              depth--
              if (depth === 0) break
            }
            advance()
          }
          if (depth !== 0) throw createSyntaxError("模板字符串插值 ${...} 未闭合", loc)
          const exprText = source.slice(exprStart, i)
          advance()
          parts.push({ kind: "expr", raw: exprText, loc: { line, col } })
          continue
        }
        buf += cur
        advance()
      }
      if (!closed) throw createSyntaxError("模板字符串缺少闭合反引号", loc)
      tokens.push({ type: "template", parts, start, end: i, loc })
      continue
    }

    if ((ch >= "0" && ch <= "9") || (ch === "." && source[i + 1] >= "0" && source[i + 1] <= "9")) {
      let raw = ""
      while (i < len && ((source[i] >= "0" && source[i] <= "9") || source[i] === "_")) {
        if (source[i] !== "_") raw += source[i]
        advance()
      }
      if (source[i] === "." && source[i + 1] !== ".") {
        raw += "."
        advance()
        while (i < len && ((source[i] >= "0" && source[i] <= "9") || source[i] === "_")) {
          if (source[i] !== "_") raw += source[i]
          advance()
        }
      }
      if (source[i] === "e" || source[i] === "E") {
        raw += source[i]
        advance()
        if (source[i] === "+" || source[i] === "-") { raw += source[i]; advance() }
        while (i < len && source[i] >= "0" && source[i] <= "9") { raw += source[i]; advance() }
      }
      const num = Number(raw)
      if (!Number.isFinite(num)) throw createSyntaxError("无效数字字面量：" + raw, loc)
      tokens.push({ type: "number", value: num, start, end: i, loc })
      continue
    }

    if (isIdentStart(ch)) {
      let ident = ""
      while (i < len && isIdentPart(source[i])) {
        ident += source[i]
        advance()
      }
      tokens.push({
        type: KEYWORDS.has(ident) ? "keyword" : "ident",
        value: ident,
        start,
        end: i,
        loc,
      })
      continue
    }

    let matchedOp = null
    for (const op of MULTI_OPS) {
      if (source.startsWith(op, i)) {
        matchedOp = op
        break
      }
    }
    if (matchedOp) {
      advance(matchedOp.length)
      tokens.push({ type: "punct", value: matchedOp, start, end: i, loc })
      continue
    }

    if (SINGLE_PUNCT.has(ch)) {
      advance()
      tokens.push({ type: "punct", value: ch, start, end: i, loc })
      continue
    }

    throw createSyntaxError("无法识别的字符 '" + ch + "'", loc)
  }

  tokens.push({ type: "eof", value: "", start: len, end: len, loc: { line, col } })
  return tokens
}

function parseBlueprintScript(source) {
  const text = String(source ?? "").replace(/^\uFEFF/, "")
  const tokens = tokenize(text)
  let pos = 0

  const peek = (offset = 0) => tokens[Math.min(pos + offset, tokens.length - 1)]
  const next = () => tokens[pos++]
  const match = (type, value) => {
    const t = peek()
    if (t.type !== type || (value !== undefined && t.value !== value)) return null
    return next()
  }
  const expect = (type, value, desc) => {
    const t = peek()
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      throw createSyntaxError("期望 " + (desc || value || type) + "，实际遇到 " + (t.value || t.type), t.loc)
    }
    return next()
  }

  function skipSemicolons() {
    while (match("punct", ";")) {}
  }

  function captureRawBlock(openToken) {
    const bodyStart = openToken.end
    let depth = 1
    while (peek().type !== "eof" && depth > 0) {
      const t = next()
      if (t.type === "punct" && t.value === "{") depth++
      else if (t.type === "punct" && t.value === "}") {
        depth--
        if (depth === 0) {
          return {
            raw: text.slice(bodyStart, t.start),
            start: openToken.start,
            end: t.end,
          }
        }
      }
    }
    throw createSyntaxError("代码块缺少闭合 }", openToken.loc)
  }

  function captureRawExpression(stopValues) {
    const first = peek()
    const exprStart = first.start
    let paren = 0
    let bracket = 0
    let brace = 0
    while (peek().type !== "eof") {
      const t = peek()
      if (paren === 0 && bracket === 0 && brace === 0 && t.type === "punct" && stopValues.has(t.value)) {
        break
      }
      next()
      if (t.type === "punct") {
        if (t.value === "(") paren++
        else if (t.value === ")") paren--
        else if (t.value === "[") bracket++
        else if (t.value === "]") bracket--
        else if (t.value === "{") brace++
        else if (t.value === "}") brace--
      }
    }
    const endPos = pos > 0 ? tokens[pos - 1].end : exprStart
    return {
      raw: text.slice(exprStart, endPos).trim(),
      start: exprStart,
      end: endPos,
    }
  }

  function parseParamList() {
    expect("punct", "(")
    const params = []
    while (!match("punct", ")")) {
      if (peek().type === "punct" && peek().value === "{") {
        next()
        const props = []
        while (!match("punct", "}")) {
          const key = expect("ident", undefined, "解构参数名")
          let alias = key.value
          if (match("punct", ":")) {
            alias = expect("ident", undefined, "别名").value
          }
          props.push({ key: key.value, alias })
          if (!match("punct", ",")) {
            expect("punct", "}")
            break
          }
        }
        params.push({ kind: "object", props })
      } else {
        const id = expect("ident", undefined, "参数名")
        params.push({ kind: "ident", name: id.value })
      }
      if (!match("punct", ",")) {
        expect("punct", ")")
        break
      }
    }
    return params
  }

  function looksLikeArrowAfterParen() {
    let idx = pos
    if (tokens[idx]?.type === "keyword" && tokens[idx]?.value === "async") idx++
    if (tokens[idx]?.type === "ident" && tokens[idx + 1]?.type === "punct" && tokens[idx + 1]?.value === "=>") {
      return true
    }
    if (tokens[idx]?.type !== "punct" || tokens[idx]?.value !== "(") return false
    let depth = 0
    for (let k = idx; k < tokens.length; k++) {
      const t = tokens[k]
      if (t.type === "punct" && t.value === "(") depth++
      else if (t.type === "punct" && t.value === ")") {
        depth--
        if (depth === 0) {
          return tokens[k + 1]?.type === "punct" && tokens[k + 1]?.value === "=>"
        }
      }
    }
    return false
  }

  function parseFunctionExpression({ rawBody = false } = {}) {
    const startTok = peek()
    const isAsync = Boolean(match("keyword", "async"))
    let params
    if (match("keyword", "function")) {
      if (peek().type === "ident") next()
      params = parseParamList()
      const open = expect("punct", "{")
      if (rawBody) {
        const captured = captureRawBlock(open)
        return {
          type: "Function",
          async: isAsync,
          params,
          isExpression: false,
          rawBody: captured.raw,
          loc: startTok.loc,
        }
      }
      const body = parseBlockBody(open)
      return { type: "Function", async: isAsync, params, isExpression: false, body, loc: startTok.loc }
    }
    if (peek().type === "ident" && peek(1).type === "punct" && peek(1).value === "=>") {
      const id = next()
      params = [{ kind: "ident", name: id.value }]
    } else {
      params = parseParamList()
    }
    expect("punct", "=>")
    if (peek().type === "punct" && peek().value === "{") {
      const open = next()
      if (rawBody) {
        const captured = captureRawBlock(open)
        return {
          type: "Function",
          async: isAsync,
          params,
          isExpression: false,
          rawBody: captured.raw,
          loc: startTok.loc,
        }
      }
      const body = parseBlockBody(open)
      return { type: "Function", async: isAsync, params, isExpression: false, body, loc: startTok.loc }
    }
    if (rawBody) {
      const captured = captureRawExpression(new Set([",", ")", "}", "]", ";"]))
      return {
        type: "Function",
        async: isAsync,
        params,
        isExpression: true,
        rawBody: captured.raw,
        loc: startTok.loc,
      }
    }
    const expr = parseExpression()
    return {
      type: "Function",
      async: isAsync,
      params,
      isExpression: true,
      body: [{ type: "ReturnStatement", argument: expr, loc: expr.loc }],
      loc: startTok.loc,
    }
  }

  function parseBlockBody(openTok) {
    const stmts = []
    while (peek().type !== "eof" && !(peek().type === "punct" && peek().value === "}")) {
      skipSemicolons()
      if (peek().type === "punct" && peek().value === "}") break
      stmts.push(parseStatement())
      skipSemicolons()
    }
    expect("punct", "}", "闭合 }（匹配第 " + openTok.loc.line + " 行）")
    return stmts
  }

  function parseBlock() {
    const open = expect("punct", "{")
    return parseBlockBody(open)
  }

  function parseStatement() {
    const t = peek()
    if (t.type === "keyword" && t.value === "export") {
      next()
      expect("keyword", "default")
      const expr = parseExpression()
      skipSemicolons()
      return { type: "ExportDefault", expression: expr, loc: t.loc }
    }
    if (t.type === "keyword" && (t.value === "const" || t.value === "let" || t.value === "var")) {
      next()
      let target
      if (match("punct", "{")) {
        const props = []
        while (!match("punct", "}")) {
          const key = expect("ident", undefined, "解构属性名")
          let alias = key.value
          if (match("punct", ":")) alias = expect("ident", undefined, "变量名").value
          props.push({ key: key.value, alias })
          if (!match("punct", ",")) {
            expect("punct", "}")
            break
          }
        }
        target = { kind: "object", props }
      } else {
        const id = expect("ident", undefined, "变量名")
        target = { kind: "ident", name: id.value }
      }
      expect("punct", "=")
      const init = parseExpression()
      skipSemicolons()
      return { type: "VariableDeclaration", target, init, loc: t.loc }
    }
    if (t.type === "keyword" && t.value === "if") {
      next()
      expect("punct", "(")
      const test = parseExpression()
      expect("punct", ")")
      const consequent = peek().type === "punct" && peek().value === "{" ? parseBlock() : [parseStatement()]
      let alternate = null
      if (match("keyword", "else")) {
        alternate = peek().type === "punct" && peek().value === "{" ? parseBlock() : [parseStatement()]
      }
      return { type: "IfStatement", test, consequent, alternate, loc: t.loc }
    }
    if (t.type === "keyword" && t.value === "try") {
      next()
      const block = parseBlock()
      expect("keyword", "catch")
      let param = null
      if (match("punct", "(")) {
        param = expect("ident", undefined, "异常变量名").value
        expect("punct", ")")
      }
      const handler = parseBlock()
      return { type: "TryStatement", block, param, handler, loc: t.loc }
    }
    if (t.type === "keyword" && t.value === "return") {
      next()
      if (peek().type === "punct" && (peek().value === ";" || peek().value === "}")) {
        skipSemicolons()
        return { type: "ReturnStatement", argument: null, loc: t.loc }
      }
      const argument = parseExpression()
      skipSemicolons()
      return { type: "ReturnStatement", argument, loc: t.loc }
    }
    if (t.type === "keyword" && t.value === "break") {
      next()
      skipSemicolons()
      return { type: "BreakStatement", loc: t.loc }
    }
    const expr = parseExpression()
    skipSemicolons()
    return { type: "ExpressionStatement", expression: expr, loc: t.loc }
  }

  function parseExpression() {
    return parseNullishOr()
  }

  function parseNullishOr() {
    let left = parseLogicalAnd()
    while (peek().type === "punct" && (peek().value === "||" || peek().value === "??")) {
      const op = next().value
      const right = parseLogicalAnd()
      left = { type: "BinaryExpression", operator: op, left, right, loc: left.loc }
    }
    return left
  }

  function parseLogicalAnd() {
    let left = parseEquality()
    while (peek().type === "punct" && peek().value === "&&") {
      const op = next().value
      const right = parseEquality()
      left = { type: "BinaryExpression", operator: op, left, right, loc: left.loc }
    }
    return left
  }

  function parseEquality() {
    let left = parseComparison()
    while (peek().type === "punct" && ["===", "!==", "==", "!="].includes(peek().value)) {
      const op = next().value
      const right = parseComparison()
      left = { type: "BinaryExpression", operator: op, left, right, loc: left.loc }
    }
    return left
  }

  function parseComparison() {
    let left = parseAdditive()
    while (peek().type === "punct" && ["<", "<=", ">", ">="].includes(peek().value)) {
      const op = next().value
      const right = parseAdditive()
      left = { type: "BinaryExpression", operator: op, left, right, loc: left.loc }
    }
    return left
  }

  function parseAdditive() {
    let left = parseMultiplicative()
    while (peek().type === "punct" && (peek().value === "+" || peek().value === "-")) {
      const op = next().value
      const right = parseMultiplicative()
      left = { type: "BinaryExpression", operator: op, left, right, loc: left.loc }
    }
    return left
  }

  function parseMultiplicative() {
    let left = parseUnary()
    while (peek().type === "punct" && ["*", "/", "%"].includes(peek().value)) {
      const op = next().value
      const right = parseUnary()
      left = { type: "BinaryExpression", operator: op, left, right, loc: left.loc }
    }
    return left
  }

  function parseUnary() {
    const t = peek()
    if (t.type === "keyword" && t.value === "await") {
      next()
      return parseUnary()
    }
    if (t.type === "punct" && (t.value === "!" || t.value === "-" || t.value === "+")) {
      next()
      const argument = parseUnary()
      return { type: "UnaryExpression", operator: t.value, argument, loc: t.loc }
    }
    return parseCallAndMember()
  }

  function isTransformCall(callee) {
    return callee?.type === "MemberExpression"
      && !callee.computed
      && callee.property === "transform"
  }

  function parseCallAndMember() {
    let expr = parsePrimary()
    for (;;) {
      if (match("punct", ".")) {
        const prop = peek()
        if (prop.type !== "ident" && prop.type !== "keyword") {
          throw createSyntaxError("期望属性名", prop.loc)
        }
        next()
        expr = { type: "MemberExpression", object: expr, property: prop.value, computed: false, loc: expr.loc }
        continue
      }
      if (match("punct", "[")) {
        const prop = parseExpression()
        expect("punct", "]")
        expr = { type: "MemberExpression", object: expr, property: prop, computed: true, loc: expr.loc }
        continue
      }
      if (match("punct", "(")) {
        const rawTransformFn = isTransformCall(expr)
        const args = []
        while (!match("punct", ")")) {
          if (rawTransformFn && (looksLikeArrowAfterParen() || (peek().type === "keyword" && peek().value === "function"))) {
            args.push(parseFunctionExpression({ rawBody: true }))
          } else {
            args.push(parseExpression())
          }
          if (!match("punct", ",")) {
            expect("punct", ")")
            break
          }
        }
        expr = { type: "CallExpression", callee: expr, args, loc: expr.loc }
        continue
      }
      break
    }
    return expr
  }

  function parsePrimary() {
    const t = peek()
    if (looksLikeArrowAfterParen() || (t.type === "keyword" && (t.value === "function" || (t.value === "async" && peek(1).value === "function")))) {
      return parseFunctionExpression({ rawBody: false })
    }
    if (t.type === "string") {
      next()
      return { type: "Literal", value: t.value, loc: t.loc }
    }
    if (t.type === "number") {
      next()
      return { type: "Literal", value: t.value, loc: t.loc }
    }
    if (t.type === "keyword" && (t.value === "true" || t.value === "false")) {
      next()
      return { type: "Literal", value: t.value === "true", loc: t.loc }
    }
    if (t.type === "keyword" && t.value === "null") {
      next()
      return { type: "Literal", value: null, loc: t.loc }
    }
    if (t.type === "keyword" && t.value === "undefined") {
      next()
      return { type: "Literal", value: undefined, loc: t.loc }
    }
    if (t.type === "template") {
      next()
      const hasExpr = t.parts.some((p) => p.kind === "expr")
      if (!hasExpr) {
        return { type: "Literal", value: t.parts.map((p) => p.value).join(""), loc: t.loc }
      }
      const parsedParts = t.parts.map((part) => {
        if (part.kind === "text") return part
        const inner = parseBlueprintScript(part.raw)
        if (inner.body.length !== 1 || inner.body[0].type !== "ExpressionStatement") {
          throw createSyntaxError("模板字符串插值仅支持单个表达式", part.loc)
        }
        return { kind: "expr", expression: inner.body[0].expression, loc: part.loc }
      })
      return { type: "TemplateLiteral", parts: parsedParts, loc: t.loc }
    }
    if (t.type === "ident") {
      next()
      return { type: "Identifier", name: t.value, loc: t.loc }
    }
    if (match("punct", "(")) {
      const expr = parseExpression()
      expect("punct", ")")
      return expr
    }
    if (match("punct", "[")) {
      const elements = []
      while (!match("punct", "]")) {
        elements.push(parseExpression())
        if (!match("punct", ",")) {
          expect("punct", "]")
          break
        }
      }
      return { type: "ArrayExpression", elements, loc: t.loc }
    }
    if (match("punct", "{")) {
      const properties = []
      while (!match("punct", "}")) {
        const keyTok = peek()
        let key
        let shorthand = false
        if (keyTok.type === "ident" || keyTok.type === "keyword") {
          next()
          key = keyTok.value
          if (peek().type !== "punct" || peek().value !== ":") {
            shorthand = true
          }
        } else if (keyTok.type === "string" || keyTok.type === "number") {
          next()
          key = String(keyTok.value)
        } else {
          throw createSyntaxError("对象字面量缺少属性键名", keyTok.loc)
        }
        let value
        if (shorthand) {
          value = { type: "Identifier", name: key, loc: keyTok.loc }
        } else {
          expect("punct", ":")
          value = parseExpression()
        }
        properties.push({ key, value, loc: keyTok.loc })
        if (!match("punct", ",")) {
          expect("punct", "}")
          break
        }
      }
      return { type: "ObjectExpression", properties, loc: t.loc }
    }
    throw createSyntaxError("意外的标记 '" + (t.value || t.type) + "'", t.loc)
  }

  const body = []
  while (peek().type !== "eof") {
    skipSemicolons()
    if (peek().type === "eof") break
    body.push(parseStatement())
    skipSemicolons()
  }
  return { type: "Program", body }
}

module.exports = {
  tokenize,
  parseBlueprintScript,
}
