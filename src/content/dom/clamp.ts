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

function hasClippingOverflow(style: CSSStyleDeclaration): boolean {
  return (
    style.overflow === "hidden" ||
    style.overflowY === "hidden" ||
    style.overflow === "clip" ||
    style.overflowY === "clip"
  )
}

function resolveLineHeightPx(style: CSSStyleDeclaration): number {
  const parsed = Number.parseFloat(style.lineHeight)
  if (Number.isFinite(parsed) && parsed > 0) return parsed
  const fontSize = Number.parseFloat(style.fontSize)
  return Number.isFinite(fontSize) && fontSize > 0 ? fontSize * 1.4 : 20
}

function isVerticallyClipped(el: HTMLElement, style: CSSStyleDeclaration, maxLinesFactor: number): boolean {
  if (!hasClippingOverflow(style)) return false
  const lineH = resolveLineHeightPx(style)
  return el.clientHeight > 0 && el.clientHeight <= lineH * maxLinesFactor && el.scrollHeight > el.clientHeight + 2
}

export class ClampManager {
  private readonly entries = new Map<HTMLElement, ClampStyleEntry>()

  inspectAndUnlock(anchor: Element): ClampInspectResult {
    const candidates: Array<{ el: HTMLElement; props: string[]; display: string }> = []
    let curr: Element | null = anchor
    let depth = 0

    while (curr && depth < MAX_INSPECT_DEPTH) {
      if (curr.tagName === "BODY" || curr.tagName === "HTML") break
      if (curr instanceof HTMLElement) {
        const style = globalThis.getComputedStyle(curr)
        const position = style.position
        const webkitClamp = style.getPropertyValue("-webkit-line-clamp")
        const stdClamp = style.getPropertyValue("line-clamp")
        const maxLines = style.getPropertyValue("max-lines")
        const isWebkitClamp = webkitClamp !== "" && webkitClamp !== "none"
        const isStdClamp = stdClamp !== "" && stdClamp !== "none"
        const isMaxLines = maxLines !== "" && maxLines !== "none"
        const hasHiddenOverflow = hasClippingOverflow(style)
        const maxH = Number.parseFloat(style.maxHeight)
        const lineH = resolveLineHeightPx(style)
        const isTightMaxHeight =
          hasHiddenOverflow && Number.isFinite(maxH) && maxH > 0 && maxH <= lineH * 6
        const isOverflowingHeight = isVerticallyClipped(curr, style, 8)
        const isClippedNowrap =
          style.whiteSpace === "nowrap" && (hasHiddenOverflow || style.textOverflow === "ellipsis")

        if (isWebkitClamp || isStdClamp || isMaxLines || isTightMaxHeight || isOverflowingHeight || isClippedNowrap) {
          if (position === "fixed" || position === "sticky") {
            return { kind: "unreleasable", reason: `fixed-ancestor:${position}` }
          }
          const props: string[] = []
          if (isWebkitClamp) props.push("-webkit-line-clamp", "overflow", "overflow-y")
          if (isStdClamp) props.push("line-clamp", "overflow", "overflow-y")
          if (isMaxLines) props.push("max-lines", "overflow", "overflow-y")
          if (
            (isWebkitClamp || isStdClamp) &&
            (style.display === "-webkit-box" || style.display === "-webkit-inline-box")
          ) {
            props.push("display")
          }
          if (isTightMaxHeight) props.push("max-height", "overflow", "overflow-y")
          if (isOverflowingHeight) props.push("height", "max-height", "overflow", "overflow-y")
          if (isClippedNowrap) props.push("white-space", "text-overflow", "overflow")
          candidates.push({ el: curr, props: Array.from(new Set(props)), display: style.display })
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

    const applied = candidates.map((candidate) =>
      this.unlockElementProps(candidate.el, candidate.props, candidate.display),
    )

    return { kind: "unlocked", snapshot: applied }
  }

  /**
   * Checks rendered ancestors right after inserting `.st-bilingual-wrapper` and releases
   * tight fixed-height clipping (`height` + `overflow: hidden/clip`) that only overflows
   * once translation lines are mounted.
   */
  unlockOverflowAfterRender(anchor: Element): void {
    let curr: Element | null = anchor
    let depth = 0

    while (curr && depth < MAX_INSPECT_DEPTH) {
      if (curr.tagName === "BODY" || curr.tagName === "HTML") break
      if (curr instanceof HTMLElement) {
        const style = globalThis.getComputedStyle(curr)
        if (style.position === "fixed" || style.position === "sticky") break
        if (isVerticallyClipped(curr, style, 10)) {
          this.unlockElementProps(
            curr,
            ["height", "max-height", "overflow", "overflow-y"],
            style.display,
          )
        }
      }
      curr = curr.parentElement
      depth += 1
    }
  }

  private unlockElementProps(
    el: HTMLElement,
    propNames: readonly string[],
    computedDisplay: string,
  ): ClampStyleEntry {
    let entry = this.entries.get(el)
    if (!entry) {
      entry = { element: el, props: [] }
      this.entries.set(el, entry)
    }

    for (const name of propNames) {
      if (entry.props.some((saved) => saved.name === name)) continue
      entry.props.push({
        name,
        value: el.style.getPropertyValue(name),
        priority: el.style.getPropertyPriority(name),
      })

      if (name === "-webkit-line-clamp" || name === "line-clamp" || name === "max-lines") {
        el.style.setProperty(name, "none", "important")
      } else if (name === "display") {
        el.style.setProperty(
          "display",
          computedDisplay === "-webkit-inline-box" ? "inline-block" : "block",
          "important",
        )
      } else if (name === "height") {
        el.style.setProperty("height", "auto", "important")
      } else if (name === "max-height") {
        el.style.setProperty("max-height", "none", "important")
      } else if (name === "white-space") {
        el.style.setProperty("white-space", "normal", "important")
      } else if (name === "text-overflow") {
        el.style.setProperty("text-overflow", "clip", "important")
      } else if (name === "overflow" || name === "overflow-y") {
        el.style.setProperty(name, "visible", "important")
      }
    }

    el.setAttribute(LOCK_ATTR, "1")
    return entry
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
