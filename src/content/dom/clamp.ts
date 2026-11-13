export interface ClampStyleEntry {
  element: HTMLElement
  props: Array<{ name: string; value: string; priority: string }>
}

export type ClampInspectResult =
  | { kind: "none-needed" }
  | { kind: "unlocked"; snapshot: ClampStyleEntry[] }
  | { kind: "unreleasable"; reason: string }

const MAX_INSPECT_DEPTH = 12
const MAX_UNLOCK_ANCESTORS = 5
const LOCK_ATTR = "data-st-clamp-unlocked"

export class ClampManager {
  private readonly entries = new Map<HTMLElement, ClampStyleEntry>()

  inspectAndUnlock(anchor: Element): ClampInspectResult {
    const candidates: Array<{ el: HTMLElement; props: string[] }> = []
    let curr: Element | null = anchor
    let depth = 0

    while (curr && depth < MAX_INSPECT_DEPTH) {
      if (curr.tagName === "BODY" || curr.tagName === "HTML") break
      if (curr instanceof HTMLElement) {
        const style = globalThis.getComputedStyle(curr)
        const position = style.position
        const clamp = style.getPropertyValue("-webkit-line-clamp")
        const isWebkitClamp = clamp !== "" && clamp !== "none"
        const hasHiddenOverflow = style.overflow === "hidden" || style.overflowY === "hidden"
        const maxH = Number.parseFloat(style.maxHeight)
        const lineH = Number.parseFloat(style.lineHeight) || 20
        const isTightMaxHeight =
          hasHiddenOverflow && Number.isFinite(maxH) && maxH > 0 && maxH <= lineH * 6
        const isClippedNowrap =
          style.whiteSpace === "nowrap" && (hasHiddenOverflow || style.textOverflow === "ellipsis")

        if (isWebkitClamp || isTightMaxHeight || isClippedNowrap) {
          if (position === "fixed" || position === "sticky") {
            return { kind: "unreleasable", reason: `fixed-ancestor:${position}` }
          }
          const props: string[] = []
          if (isWebkitClamp) props.push("-webkit-line-clamp", "overflow")
          if (isTightMaxHeight) props.push("max-height", "overflow", "overflow-y")
          if (isClippedNowrap) props.push("white-space", "text-overflow", "overflow")
          candidates.push({ el: curr, props: Array.from(new Set(props)) })
        }
      }
      curr = curr.parentElement
      depth += 1
    }

    if (candidates.length === 0) {
      return { kind: "none-needed" }
    }

    if (candidates.length > MAX_UNLOCK_ANCESTORS) {
      return { kind: "unreleasable", reason: "too-many-clamped-ancestors" }
    }

    const applied: ClampStyleEntry[] = []
    for (const candidate of candidates) {
      if (this.entries.has(candidate.el)) {
        applied.push(this.entries.get(candidate.el)!)
        continue
      }
      const savedProps: ClampStyleEntry["props"] = []
      for (const name of candidate.props) {
        savedProps.push({
          name,
          value: candidate.el.style.getPropertyValue(name),
          priority: candidate.el.style.getPropertyPriority(name),
        })
        if (name === "-webkit-line-clamp") {
          candidate.el.style.setProperty("-webkit-line-clamp", "unset", "important")
        } else if (name === "max-height") {
          candidate.el.style.setProperty("max-height", "none", "important")
        } else if (name === "white-space") {
          candidate.el.style.setProperty("white-space", "normal", "important")
        } else if (name === "text-overflow") {
          candidate.el.style.setProperty("text-overflow", "clip", "important")
        } else if (name === "overflow" || name === "overflow-y") {
          candidate.el.style.setProperty(name, "visible", "important")
        }
      }
      candidate.el.setAttribute(LOCK_ATTR, "1")
      const entry: ClampStyleEntry = { element: candidate.el, props: savedProps }
      this.entries.set(candidate.el, entry)
      applied.push(entry)
    }

    return { kind: "unlocked", snapshot: applied }
  }

  restoreAll(): void {
    for (const entry of this.entries.values()) {
      for (const prop of entry.props) {
        if (prop.value === "") {
          entry.element.style.removeProperty(prop.name)
        } else {
          entry.element.style.setProperty(prop.name, prop.value, prop.priority)
        }
      }
      entry.element.removeAttribute(LOCK_ATTR)
    }
    this.entries.clear()
  }

  get trackedCount(): number {
    return this.entries.size
  }
}
