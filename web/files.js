"use strict"

function pickFiles({ accept, directory, multiple = false } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement("input")
    input.type = "file"
    input.multiple = multiple
    if (accept) input.accept = accept
    if (directory) input.webkitdirectory = true
    input.hidden = true
    const finish = (files) => { input.remove(); resolve(files) }
    input.addEventListener("change", () => finish([...input.files]), { once: true })
    input.addEventListener("cancel", () => finish([]), { once: true })
    document.body.append(input)
    input.click()
  })
}

function safeName(value) {
  return String(value).split(/[\\/]/).pop().replace(/[<>:"|?*]/g, "_")
}

function download(filename, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }))
  const link = document.createElement("a")
  link.href = url
  link.download = safeName(filename)
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

module.exports = { pickFiles, safeName, download }
