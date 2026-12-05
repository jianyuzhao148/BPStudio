"use strict"
const { asRecord } = require("../sdk/node.cjs")

function unwrapExcelCell(value) {
  if (!asRecord(value)) return value
  if (Object.hasOwn(value, "result")) return unwrapExcelCell(value.result)
  if (Array.isArray(value.richText)) {
    return value.richText.map((part) => String(part?.text ?? "")).join("")
  }
  if (typeof value.text === "string" && typeof value.hyperlink === "string") {
    return value.text
  }
  return value
}

function firstSheetRows(workbook, { sheetIndex = 0 } = {}) {
  const sheet = workbook.worksheets[sheetIndex] ?? workbook.worksheets[0]
  if (!sheet) return []
  const headers = Array.from(sheet.getRow(1).values).slice(1).map((value) => {
    const raw = unwrapExcelCell(value)
    return raw ? String(raw).trim() : ""
  })
  const names = headers.filter(Boolean)
  if (new Set(names).size !== names.length) throw new Error("Excel 表头中有重名列")
  const rows = []
  sheet.eachRow({ includeEmpty: false }, (row, index) => {
    if (index === 1) return
    rows.push(Object.fromEntries(headers.flatMap((name, column) => {
      if (!name) return []
      return [[name, unwrapExcelCell(row.getCell(column + 1).value)]]
    })))
  })
  return rows
}

function writeRowsToWorkbook(workbook, rows, sheetName = "Sheet1") {
  if (!Array.isArray(rows) || !rows.every(asRecord)) throw new Error("写入 Excel 需要数据行列表")
  const headers = []
  const seen = new Set()
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key)
        headers.push(key)
      }
    }
  }
  const sheet = workbook.addWorksheet(sheetName)
  if (headers.length) {
    sheet.addRow(headers)
    for (const row of rows) sheet.addRow(headers.map((key) => row[key] ?? ""))
  }
  return workbook
}

async function readExcelBuffer(bytes, options = {}) {
  const ExcelJS = require("exceljs")
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(bytes)
  return firstSheetRows(workbook, options)
}

async function writeExcelBuffer(rows, sheetName = "Sheet1") {
  const ExcelJS = require("exceljs")
  const workbook = writeRowsToWorkbook(new ExcelJS.Workbook(), rows, sheetName)
  const raw = await workbook.xlsx.writeBuffer()
  return raw instanceof Uint8Array ? raw : new Uint8Array(raw)
}

let cachedXmlParser = null
let cachedXmlBuilder = null

function parseXml(text) {
  const { XMLParser, XMLValidator } = require("fast-xml-parser")
  if (/<!DOCTYPE/i.test(text)) throw new Error("不支持包含 DOCTYPE 的 XML")
  const validation = XMLValidator.validate(text)
  if (validation !== true) throw new Error("XML 格式错误：" + validation.err.msg)
  cachedXmlParser ??= new XMLParser({ ignoreAttributes: false, processEntities: false })
  return cachedXmlParser.parse(text)
}

function encodeXml(document) {
  const { XMLBuilder } = require("fast-xml-parser")
  if (!asRecord(document)) throw new Error("请连接 XML 文档")
  cachedXmlBuilder ??= new XMLBuilder({ ignoreAttributes: false, format: true })
  return cachedXmlBuilder.build(document)
}

const formatAdapters = new Map([
  ["excel", { read: readExcelBuffer, write: writeExcelBuffer }],
  ["xml", { read: parseXml, write: encodeXml }],
])

function registerFormatAdapter(id, adapter) {
  if (typeof id !== "string" || !id.trim() || !asRecord(adapter)) {
    throw new Error("注册格式适配器需要提供有效的 id 与 adapter 对象")
  }
  formatAdapters.set(id.trim().toLowerCase(), adapter)
}

function getFormatAdapter(id) {
  return formatAdapters.get(String(id ?? "").trim().toLowerCase()) ?? null
}

module.exports = {
  firstSheetRows,
  writeRowsToWorkbook,
  readExcelBuffer,
  writeExcelBuffer,
  parseXml,
  encodeXml,
  registerFormatAdapter,
  getFormatAdapter,
}
