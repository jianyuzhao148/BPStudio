"use strict"

export function nodeFields(store, node, bindings = store.getBindings()) {
  const { fields, defaults } = store.registry[node.typeId]
  const config = { ...defaults, ...node.config }
  const implicit = store.pins(node, "in", bindings)
    .filter((port) => port.type !== "Exec" && !fields.some((field) => field.id === port.id))
    .map((port) => {
      if (!port.multiple && ["Text", "Number"].includes(port.type)) return { ...port, editor: "text" }
      if (!port.multiple && port.type === "Boolean") {
        return { ...port, editor: "select", options: [[true, "真"], [false, "假"]] }
      }
      return { ...port, editor: "linked" }
    })
  return [...fields, ...implicit].filter(({ when }) => !when || config[when[0]] === when[1])
}

export function readControl(input) {
  if (input.dataset.fieldType === "Boolean") return input.value === "true"
  if (input.dataset.fieldType === "Number") {
    const number = Number(input.value)
    return Number.isFinite(number) && input.value.trim() ? number : input.value
  }
  return input.value
}
