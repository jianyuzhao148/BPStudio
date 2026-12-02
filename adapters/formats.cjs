"use strict"
const { asRecord } = require("../sdk/node.cjs")

function firstSheetRows(workbook) {
  const sheet = workbook.worksheets[0]
  if (!sheet) return []
  const headers = Array.from(sheet.getRow(1).values).slice(1).map((value) => value ? String(value).trim() : "")
  const names = headers.filter(Boolean)
  if (new Set(names).size !== names.length) throw new Error("Excel 表头中有重名列")
  const rows = []
  sheet.eachRow({ includeEmpty: false }, (row, index) => {
    if (index === 1) return
    rows.push(Object.fromEntries(headers.flatMap((name, column) => {
      if (!name) return []
      const value = row.getCell(column + 1).value
      return [[name, asRecord(value) && Object.hasOwn(value, "result") ? value.result : value]]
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

function parseXml(text) {
  const { XMLParser, XMLValidator } = require("fast-xml-parser")
  if (/<!DOCTYPE/i.test(text)) throw new Error("不支持包含 DOCTYPE 的 XML")
  const validation = XMLValidator.validate(text)
  if (validation !== true) throw new Error("XML 格式错误：" + validation.err.msg)
  return new XMLParser({ ignoreAttributes: false, processEntities: false }).parse(text)
}

function encodeXml(document) {
  const { XMLBuilder } = require("fast-xml-parser")
  if (!asRecord(document)) throw new Error("请连接 XML 文档")
  return new XMLBuilder({ ignoreAttributes: false, format: true }).build(document)
}

module.exports = { firstSheetRows, writeRowsToWorkbook, parseXml, encodeXml }
