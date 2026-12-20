function nextIndex(key: string, index: number, length: number): number {
  if (key === "Home") return 0
  if (key === "End") return length - 1
  const offset = key === "ArrowDown" || key === "ArrowRight" ? 1 : -1
  return (index + offset + length) % length
}

export function initAppMenu(menuBar: HTMLElement, onOpen?: (popup: HTMLElement) => void): void {
  const triggers = [...menuBar.querySelectorAll<HTMLButtonElement>("[aria-haspopup='menu']")]
  const popups = new Map<HTMLButtonElement, HTMLElement>(
    triggers
      .map((trigger) => [trigger, document.getElementById(trigger.getAttribute("aria-controls") ?? "")] as const)
      .filter((pair): pair is readonly [HTMLButtonElement, HTMLElement] => Boolean(pair[1])),
  )
  const commands = new Map<HTMLButtonElement, HTMLButtonElement>(
    [...menuBar.querySelectorAll<HTMLButtonElement>("[data-menu-action]")]
      .map((item) => [item, document.getElementById(item.dataset.menuAction ?? "") as HTMLButtonElement | null] as const)
      .filter((pair): pair is readonly [HTMLButtonElement, HTMLButtonElement] => Boolean(pair[1])),
  )
  let openTrigger: HTMLButtonElement | null = null

  function items(trigger: HTMLButtonElement): HTMLButtonElement[] {
    return [...(popups.get(trigger)?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
  }

  function syncItems(): void {
    if (!openTrigger) return
    for (const item of items(openTrigger)) {
      const command = commands.get(item)
      if (!command) continue
      const forced = item.dataset.menuDisabled === "true"
      item.setAttribute("aria-disabled", String(forced || command.disabled))
      if (item.dataset.menuState) {
        item.setAttribute("aria-checked", command.getAttribute(item.dataset.menuState) ?? "false")
      }
    }
  }

  function setTabStop(trigger: HTMLButtonElement): void {
    for (const button of triggers) button.tabIndex = button === trigger ? 0 : -1
  }

  function close(restoreFocus = false): void {
    if (!openTrigger) return
    const trigger = openTrigger
    openTrigger = null
    trigger.setAttribute("aria-expanded", "false")
    const popup = popups.get(trigger)
    if (popup) popup.hidden = true
    if (restoreFocus) trigger.focus()
  }

  function open(trigger: HTMLButtonElement, index = 0): void {
    close()
    openTrigger = trigger
    setTabStop(trigger)
    trigger.setAttribute("aria-expanded", "true")
    const popup = popups.get(trigger)
    if (!popup) return
    onOpen?.(popup)
    popup.hidden = false
    syncItems()
    items(trigger).at(index)?.focus()
  }

  menuBar.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>("button")
    if (!button) return
    if (popups.has(button)) {
      if (openTrigger === button) close(true)
      else open(button)
      return
    }

    syncItems()
    if (button.getAttribute("aria-disabled") === "true") {
      event.stopPropagation()
      return
    }
    close(menuBar.contains(document.activeElement))
    commands.get(button)?.click()
  }, { capture: true })

  menuBar.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const key = event.key
    const target = event.target as HTMLElement | null
    const trigger = openTrigger ?? (target instanceof HTMLButtonElement ? target : null)
    if (!trigger || !popups.has(trigger)) return
    const popup = popups.get(trigger)!
    const popupFocused = Boolean(target && popup.contains(target))

    if (key === "Tab") {
      if (openTrigger) close(popupFocused)
      return
    }
    if (key === "Escape" && openTrigger) {
      event.stopPropagation()
      close(true)
      return
    }
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return
    event.preventDefault()

    if (popupFocused && !["ArrowLeft", "ArrowRight"].includes(key)) {
      const entries = items(trigger)
      if (!entries.length) return
      entries[nextIndex(key, entries.indexOf(target as HTMLButtonElement), entries.length)]?.focus()
      return
    }
    if (key === "ArrowDown" || key === "ArrowUp") {
      open(trigger, key === "ArrowDown" ? 0 : -1)
      return
    }
    const next = triggers[nextIndex(key, triggers.indexOf(trigger), triggers.length)]
    if (!next) return
    if (openTrigger) open(next)
    else next.focus()
  })

  document.addEventListener("focusin", (event) => {
    const target = event.target as HTMLElement | null
    if (target instanceof HTMLButtonElement && popups.has(target)) setTabStop(target)
    if (!target || !menuBar.contains(target)) close()
  })
  document.addEventListener("pointerdown", (event) => {
    const target = event.target as Node | null
    if (!target || !menuBar.contains(target)) close()
  })
  window.addEventListener("blur", () => close())

  const observer = new MutationObserver(syncItems)
  for (const command of commands.values()) {
    observer.observe(command, { attributeFilter: ["disabled", "aria-pressed", "aria-expanded"] })
  }
}
