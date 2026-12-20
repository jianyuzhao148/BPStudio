import type { FieldSpec, NodeInstance, StudioStore } from "./types"

export function nodeFields(store: StudioStore, node: NodeInstance): FieldSpec[] {
  const { fields = [], defaults = {}, pluginId } = store.specOf(node)
  const config: Record<string, unknown> = { ...defaults, ...node.config }
  const implicit: FieldSpec[] = store.pins(node, "in")
    .filter((port) => port.type !== "Exec" && !fields.some((field) => field.id === port.id))
    .map((port): FieldSpec => {
      if (!port.multiple && ["Text", "Number"].includes(port.type)) return { ...port, editor: "text" }
      if (!port.multiple && port.type === "Boolean") {
        return { ...port, editor: "select", options: [[true, "真"], [false, "假"]] }
      }
      return { ...port, editor: "linked" }
    })
  const visibleFields: FieldSpec[] = fields.map((field) => {
    if (!field.pluginProfiles) return field
    const rawProfiles = pluginId ? store.settingsSnapshot?.pluginConfigs?.[pluginId]?.[field.pluginProfiles] : undefined
    const profiles = Array.isArray(rawProfiles) ? (rawProfiles as Array<{ id: string; name: string }>) : []
    const options: Array<[unknown, string] | string> = [
      ...(field.options ?? []),
      ...profiles.map((p): [string, string] => [p.id, p.name]),
    ]
    const current = config[field.id]
    if (current && !options.some((opt) => (Array.isArray(opt) ? opt[0] : opt) === current)) {
      options.push([current, "账号不存在，请重新选择"])
    }
    return { ...field, options }
  })
  return [...visibleFields, ...implicit].filter(({ when, agentProvider, cliAuthOnly }) => {
    if (when && (Array.isArray(when[1]) ? !when[1].includes(config[when[0]]) : config[when[0]] !== when[1])) return false
    if (!agentProvider && !cliAuthOnly) return true
    const provider = config.agentId === "inline"
      ? String(config.provider || "codex")
      : store.settingsSnapshot?.agents?.find((agent) => agent.id === config.agentId)?.provider
    if (cliAuthOnly) {
      return Boolean(provider && store.settingsSnapshot?.providers?.[provider]?.cliAuth)
    }
    return Array.isArray(agentProvider) ? Boolean(provider && agentProvider.includes(provider)) : provider === agentProvider
  })
}

export function readControl(input: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): unknown {
  if (input instanceof HTMLInputElement && input.type === "checkbox") return Boolean(input.checked)
  if (input.dataset.fieldType === "Boolean") return input.value === "true"
  if (input.dataset.fieldType === "Number" || input.type === "number") {
    const number = Number(input.value)
    return Number.isFinite(number) && input.value.trim() ? number : input.value
  }
  if (input.dataset.fieldEditor === "json") {
    const raw = input.value.trim()
    if (!raw) return ""
    try { return JSON.parse(raw) } catch { return input.value }
  }
  return input.value
}
