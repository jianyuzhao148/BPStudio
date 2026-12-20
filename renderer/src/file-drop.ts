import type { DropTargetState, NodeInstance, NodeSpec, StudioStore } from "./types"

export interface NodeFileRules {
  extensions: Set<string>
  hasMatchJson: boolean
  fallback: boolean
}

const MIME_TO_EXTS: Readonly<Record<string, string[]>> = Object.freeze({
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/jpg": ["jpg", "jpeg"],
  "image/webp": ["webp"],
  "image/gif": ["gif"],
  "image/bmp": ["bmp"],
  "image/x-ms-bmp": ["bmp"],
  "image/svg+xml": ["svg"],
  "image/tiff": ["tif", "tiff"],
  "image/avif": ["avif"],
  "image/heic": ["heic"],
  "image/heif": ["heif"],
  "image/x-icon": ["ico"],
  "image/vnd.microsoft.icon": ["ico"],
  "application/json": ["json"],
  "text/json": ["json"],
  "application/xml": ["xml"],
  "text/xml": ["xml"],
  "text/plain": ["txt", "log", "md", "markdown", "yaml", "yml", "toml", "ini", "csv", "tsv"],
  "text/markdown": ["md", "markdown"],
  "text/x-markdown": ["md", "markdown"],
  "text/csv": ["csv"],
  "text/tab-separated-values": ["tsv"],
  "text/yaml": ["yaml", "yml"],
  "application/x-yaml": ["yaml", "yml"],
  "application/yaml": ["yaml", "yml"],
  "application/toml": ["toml"],
  "text/toml": ["toml"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
  "application/vnd.ms-excel.sheet.macroenabled.12": ["xlsm"],
  "application/vnd.ms-excel": ["xlsx", "xlsm", "csv"],
  "application/zip": ["zip"],
  "application/x-zip-compressed": ["zip"],
  "multipart/x-zip": ["zip"],
})

const IMAGE_EXT_SET = new Set([
  "png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "tiff", "tif", "avif", "heic", "heif", "ico",
])

const KNOWN_EXT_SET = new Set(Object.values(MIME_TO_EXTS).flat())

function normalizeExt(ext: unknown): string {
  return String(ext ?? "").trim().toLowerCase().replace(/^\./, "")
}

export function collectNodeFileRules(
  spec: NodeSpec | null | undefined,
  excludedFields: Set<string> = new Set(),
): NodeFileRules | null {
  if (!spec || typeof spec !== "object" || spec.missing) return null
  const extensions = new Set<string>()
  const addExts = (fieldId: string | undefined, list: unknown) => {
    if (typeof fieldId !== "string" || !fieldId || excludedFields.has(fieldId)) return
    if (!Array.isArray(list)) return
    for (const raw of list) {
      const ext = normalizeExt(raw)
      if (ext) extensions.add(ext)
    }
  }
  if (spec.fileImport?.field && Array.isArray(spec.fileImport.extensions)) {
    addExts(spec.fileImport.field, spec.fileImport.extensions)
  }
  for (const field of spec.fields ?? []) {
    if (field?.editor === "file" && Array.isArray(field.extensions)) {
      addExts(field.id, field.extensions)
    }
  }
  const hasMatchJson = Boolean(spec.fileImport?.hasMatchJson)
  const fallback = spec.fileImport?.fallback === true
    && typeof spec.fileImport.field === "string"
    && Boolean(spec.fileImport.field)
    && !excludedFields.has(spec.fileImport.field)
  if (!hasMatchJson && !fallback && !extensions.size) return null
  return { extensions, hasMatchJson, fallback }
}

export function wiredFileFields(store: StudioStore, node: NodeInstance): string[] {
  const spec = store.specOf(node)
  if (!spec || spec.missing) return []
  const candidates: string[] = []
  if (typeof spec.fileImport?.field === "string" && spec.fileImport.field) {
    candidates.push(spec.fileImport.field)
  }
  for (const field of spec.fields ?? []) {
    if (field?.editor === "file" && typeof field.id === "string" && field.id) {
      candidates.push(field.id)
    }
  }
  const wired: string[] = []
  const seen = new Set<string>()
  for (const fieldId of candidates) {
    if (seen.has(fieldId)) continue
    seen.add(fieldId)
    if (store.edgesAt({ nodeId: node.id, pinId: fieldId, side: "in" }).length > 0) {
      wired.push(fieldId)
    }
  }
  return wired
}

export function mimeMatchesRules(mime: unknown, rules: NodeFileRules | null | undefined): boolean {
  if (!rules) return false
  if (rules.fallback) return true
  const type = String(mime ?? "").trim().toLowerCase()
  if (!type || type === "application/octet-stream") return true
  const mapped = MIME_TO_EXTS[type]
  if (mapped) {
    if (rules.hasMatchJson && mapped.includes("json")) return true
    if (mapped.some((ext) => rules.extensions.has(ext))) return true
    if (type === "text/plain") {
      for (const ext of rules.extensions) {
        if (!KNOWN_EXT_SET.has(ext)) return true
      }
    }
    return false
  }
  if (type.startsWith("image/")) {
    for (const ext of rules.extensions) {
      if (IMAGE_EXT_SET.has(ext)) return true
    }
    return false
  }
  for (const ext of rules.extensions) {
    if (!KNOWN_EXT_SET.has(ext)) return true
  }
  return false
}

export function dragoverMatchesRules(dataTransfer: DataTransfer | null | undefined, rules: NodeFileRules | null | undefined): boolean {
  if (!rules) return false
  if (rules.fallback) return true
  const rawItems = dataTransfer?.items
  if (!rawItems || !rawItems.length) return true
  const fileItems: DataTransferItem[] = []
  for (let i = 0; i < rawItems.length; i++) {
    if (rawItems[i]?.kind === "file") fileItems.push(rawItems[i])
  }
  if (!fileItems.length) return true
  return fileItems.some((item) => mimeMatchesRules(item.type, rules))
}

export function resolveDropTargetNode(
  store: StudioStore,
  viewport: HTMLElement | null | undefined,
  targetEl: EventTarget | null,
): DropTargetState | null {
  if (!(targetEl instanceof Element) || store.activeView !== "editor" || !store.activeTab || !store.graph || store.isChildRunView) {
    return null
  }
  if (!viewport?.contains(targetEl)) return null
  const card = targetEl.closest<HTMLElement>("[data-card]")
  if (!card) return null
  const node = store.getNode(card.dataset.card)
  if (!node || !store.canEditNodeConfig(node)) return null
  const excludedFields = wiredFileFields(store, node)
  const rules = collectNodeFileRules(store.specOf(node), new Set(excludedFields))
  if (!rules) return null
  return { node, card, rules, excludedFields }
}
