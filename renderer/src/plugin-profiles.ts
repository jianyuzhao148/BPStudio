import { escapeHtml } from "./icons"
import type { FieldSpec } from "./types"

// Only public fields belong in the list. Secrets use the host's encrypted
// top-level plugin settings and stay attached to an immutable profile ID.
export function renderProfiles(
  field: FieldSpec,
  saved: Record<string, unknown>,
  secrets: Record<string, boolean>,
): string {
  const text = escapeHtml
  const raw = saved[field.id]
  const profiles = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
  function row(profile: Record<string, unknown>): string {
    const stored = secrets[field.id + "Secret_" + String(profile.id ?? "")]
    const input = (key: string, label: string, required = false) =>
      '<label class="field"><span>' + text(label) + '</span><input type="text" data-profile-field="'
      + text(key) + '" value="' + text(profile[key] ?? "") + '"' + (required ? " required" : "") + '></label>'
    return '<div class="entity-form" data-profile-id="' + text(profile.id) + '">'
      + input("name", field.nameLabel || "名称", true)
      + '<label class="field"><span>' + text(field.secretLabel || "密钥") + '</span>'
      + '<input type="password" data-profile-secret autocomplete="off" '
      + (stored ? 'placeholder="已保存，留空保持不变"' : "required") + '></label>'
      + (field.fields ?? []).map((item) => input(item.id, item.label || item.id)).join("")
      + '<div class="dialog-actions"><button type="button" class="button secondary small" data-remove-profile>移除</button></div></div>'
  }
  return '<div class="entity-form" data-profiles="' + text(field.id) + '"><h3>' + text(field.label) + '</h3>'
    + (field.hint ? '<p class="hint">' + text(field.hint) + '</p>' : "")
    + profiles.map(row).join("")
    + '<template>' + row({ id: "" }) + '</template>'
    + '<button type="button" class="button secondary small" data-add-profile>＋ ' + text(field.addLabel || "添加") + '</button></div>'
}

export function editProfile(target: HTMLElement): boolean {
  const add = target.closest<HTMLElement>("[data-add-profile]")
  if (add) {
    const group = add.closest<HTMLElement>("[data-profiles]")
    const tmpl = group?.querySelector<HTMLTemplateElement>("template")
    const row = tmpl?.content.firstElementChild?.cloneNode(true) as HTMLElement | undefined
    if (!row) return true
    row.dataset.profileId = crypto.randomUUID()
    add.before(row)
    row.querySelector<HTMLInputElement>("input")?.focus()
    return true
  }
  const remove = target.closest<HTMLElement>("[data-remove-profile]")
  if (!remove) return false
  remove.closest("[data-profile-id]")?.remove()
  return true
}

export function collectProfiles(
  form: ParentNode,
  saved: Record<string, unknown> | undefined,
  entry: Record<string, unknown>,
): void {
  for (const group of form.querySelectorAll<HTMLElement>("[data-profiles]")) {
    const key = group.dataset.profiles ?? ""
    const names = new Set<string>()
    const rows = [...group.querySelectorAll<HTMLElement>("[data-profile-id]")].map((row) => {
      const id = row.dataset.profileId ?? ""
      const item: Record<string, string> = { id }
      for (const el of row.querySelectorAll<HTMLInputElement>("[data-profile-field]")) {
        item[el.dataset.profileField ?? ""] = el.value.trim()
      }
      if (!item.name || names.has(item.name)) throw new Error("请填写不重复的名称")
      names.add(item.name)
      const secret = row.querySelector<HTMLInputElement>("[data-profile-secret]")
      const value = secret?.value.trim() ?? ""
      if (value) entry[key + "Secret_" + id] = value
      else if (secret?.required) throw new Error("请填写新增账号的密钥")
      return item
    })
    const prevList = Array.isArray(saved?.[key]) ? (saved?.[key] as Array<{ id: string }>) : []
    for (const old of prevList) {
      if (!rows.some((item) => item.id === old.id)) entry[key + "Secret_" + old.id] = ""
    }
    entry[key] = rows
  }
}
