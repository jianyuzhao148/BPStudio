function nextIndex(key, index, length) {
  if (key === "Home") return 0
  if (key === "End") return length - 1
  const offset = key === "ArrowDown" || key === "ArrowRight" ? 1 : -1
  return (index + offset + length) % length
}

export function initAppMenu(menuBar, onOpen) {
  const triggers = [...menuBar.querySelectorAll("[aria-haspopup='menu']")]
  const popups = new Map(triggers.map((trigger) => [trigger, document.getElementById(trigger.getAttribute("aria-controls"))]))
  const commands = new Map([...menuBar.querySelectorAll("[data-menu-action]")]
    .map((item) => [item, document.getElementById(item.dataset.menuAction)]))
  let openTrigger = null

  function items(trigger) {
    return [...popups.get(trigger).querySelectorAll("button")]
  }

  function syncItems() {
    if (!openTrigger) return
    for (const item of items(openTrigger)) {
      const command = commands.get(item)
      if (!command) continue
      const forced = item.dataset.menuDisabled === "true"
      item.setAttribute("aria-disabled", String(forced || command.disabled))
      if (item.dataset.menuState) {
        item.setAttribute("aria-checked", command.getAttribute(item.dataset.menuState))
      }
    }
  }

  function setTabStop(trigger) {
    for (const button of triggers) button.tabIndex = button === trigger ? 0 : -1
  }

  function close(restoreFocus = false) {
    if (!openTrigger) return
    const trigger = openTrigger
    openTrigger = null
    trigger.setAttribute("aria-expanded", "false")
    popups.get(trigger).hidden = true
    if (restoreFocus) trigger.focus()
  }

  function open(trigger, index = 0) {
    close()
    openTrigger = trigger
    setTabStop(trigger)
    trigger.setAttribute("aria-expanded", "true")
    const popup = popups.get(trigger)
    onOpen?.(popup)
    popup.hidden = false
    syncItems()
    items(trigger).at(index).focus()
  }

  menuBar.addEventListener("click", (event) => {
    const button = event.target.closest("button")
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
    const trigger = openTrigger ?? event.target
    if (!popups.has(trigger)) return
    const popupFocused = popups.get(trigger).contains(event.target)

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
      entries[nextIndex(key, entries.indexOf(event.target), entries.length)].focus()
      return
    }
    if (key === "ArrowDown" || key === "ArrowUp") {
      open(trigger, key === "ArrowDown" ? 0 : -1)
      return
    }
    const next = triggers[nextIndex(key, triggers.indexOf(trigger), triggers.length)]
    if (openTrigger) open(next)
    else next.focus()
  })

  document.addEventListener("focusin", (event) => {
    if (popups.has(event.target)) setTabStop(event.target)
    if (!menuBar.contains(event.target)) close()
  })
  document.addEventListener("pointerdown", (event) => {
    if (!menuBar.contains(event.target)) close()
  })
  window.addEventListener("blur", () => close())

  const observer = new MutationObserver(syncItems)
  for (const command of commands.values()) {
    observer.observe(command, { attributeFilter: ["disabled", "aria-pressed", "aria-expanded"] })
  }
}
