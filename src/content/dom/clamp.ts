import { BLOCK_DISPLAY_VALUES, INLINE_BOX_DISPLAY_VALUES } from "./filter"

export interface ClampStyleEntry {
  element: HTMLElement
  props: Array<{ name: string; value: string; priority: string }>
  owners: Set<Element>
  initialStyleAttr: string | null
  lastWrittenStyleAttr: string | null
  externallyMutated: boolean
}

export type ClampInspectResult =
  | { kind: "none-needed" }
  | { kind: "unlocked"; snapshot: ClampStyleEntry[] }
  | { kind: "unreleasable"; reason: string }

export interface ClampUnlockCandidate {
  el: HTMLElement
  props: string[]
  display: string
}

export interface LineHeightNormalizeTarget {
  el: HTMLElement
  updates: ReadonlyArray<readonly [string, string]>
}

export type ClampInspectionPlan =
  | { kind: "none-needed" }
  | { kind: "unreleasable"; reason: string }
  | {
      kind: "unlockable"
      candidates: ClampUnlockCandidate[]
      lineHeightTargets: LineHeightNormalizeTarget[]
      sharedAncestors?: HTMLElement[]
    }

const MAX_INSPECT_DEPTH = 12
const MAX_UNLOCK_ANCESTORS = 5
const LOCK_ATTR = "data-st-clamp-unlocked"
const CLIP_OVERFLOW_VALUES = new Set(["hidden", "clip"])
const OVERFLOW_LOCK_PROPS = ["overflow", "overflow-x", "overflow-y"] as const
const BLOATED_LINE_HEIGHT_RATIO = 1.85
const BLOATED_LINE_HEIGHT_MIN_PX = 26
const BLOATED_LINE_HEIGHT_MAX_RATIO = 5
const NORMALIZED_LINE_HEIGHT_FACTOR = 1.45
const NORMALIZED_LINE_HEIGHT_VALUE = String(NORMALIZED_LINE_HEIGHT_FACTOR)
const COMPACT_LINE_HEIGHT_PADDING_RATIO = 0.45
const COMPACT_LINE_HEIGHT_MAX_PAD_PX = 4.5

export interface ClampInspectOptions {
  compactLineHeightPadding?: boolean
}

const UNLOCK_PROP_VALUES: Readonly<Record<string, string>> = {
  "-webkit-line-clamp": "none",
  "line-clamp": "none",
  "max-lines": "none",
  height: "auto",
  "max-height": "none",
  "white-space": "normal",
  "text-overflow": "clip",
  overflow: "visible",
  "overflow-x": "visible",
  "overflow-y": "visible",
}

function expandUnlockPropNames(propNames: readonly string[]): string[] {
  const expanded: string[] = []
  const pushUnique = (name: string): void => {
    if (!expanded.includes(name)) expanded.push(name)
  }
  for (const name of propNames) {
    if (name === "overflow" || name === "overflow-x" || name === "overflow-y") {
      // Expand shorthand before longhands so snapshot-before-write and restore order stay lossless
      for (const axisProp of OVERFLOW_LOCK_PROPS) {
        pushUnique(axisProp)
      }
    } else {
      pushUnique(name)
    }
  }
  return expanded
}

function hasClippingOverflow(style: CSSStyleDeclaration): boolean {
  return CLIP_OVERFLOW_VALUES.has(style.overflow) || CLIP_OVERFLOW_VALUES.has(style.overflowY)
}

function hasAnyClippingOverflow(style: CSSStyleDeclaration): boolean {
  return hasClippingOverflow(style) || CLIP_OVERFLOW_VALUES.has(style.overflowX)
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

function hasBlockChildElement(el: HTMLElement): boolean {
  for (const child of Array.from(el.children)) {
    if (BLOCK_DISPLAY_VALUES.has(globalThis.getComputedStyle(child).display)) {
      return true
    }
  }
  return false
}

function buildBloatedLineHeightUpdates(
  el: HTMLElement,
  style: CSSStyleDeclaration,
  compactPadding: boolean,
): ReadonlyArray<readonly [string, string]> | null {
  if (!BLOCK_DISPLAY_VALUES.has(style.display) && !INLINE_BOX_DISPLAY_VALUES.has(style.display)) {
    return null
  }
  if (hasBlockChildElement(el)) return null

  const fontSize = Number.parseFloat(style.fontSize)
  const lineHeightPx = Number.parseFloat(style.lineHeight)
  if (!Number.isFinite(fontSize) || !Number.isFinite(lineHeightPx) || fontSize <= 0) {
    return null
  }
  if (
    lineHeightPx < fontSize * BLOATED_LINE_HEIGHT_RATIO ||
    lineHeightPx < BLOATED_LINE_HEIGHT_MIN_PX ||
    lineHeightPx > fontSize * BLOATED_LINE_HEIGHT_MAX_RATIO
  ) {
    return null
  }

  const existingPadTop = Number.parseFloat(style.paddingTop) || 0
  const existingPadBottom = Number.parseFloat(style.paddingBottom) || 0
  const rawContentHeight =
    el.clientHeight > 0
      ? Math.max(0, el.clientHeight - existingPadTop - existingPadBottom)
      : Number.parseFloat(style.height)
  if (
    Number.isFinite(rawContentHeight) &&
    rawContentHeight > 0 &&
    rawContentHeight > lineHeightPx * 1.65 &&
    !hasClippingOverflow(style)
  ) {
    return null
  }

  const targetLineHeight = fontSize * NORMALIZED_LINE_HEIGHT_FACTOR
  const rawHalfExtra = Math.max(0, Math.round(((lineHeightPx - targetLineHeight) / 2) * 10) / 10)
  if (rawHalfExtra <= 0) return null
  const halfExtra = compactPadding
    ? Math.min(
        COMPACT_LINE_HEIGHT_MAX_PAD_PX,
        Math.round(rawHalfExtra * COMPACT_LINE_HEIGHT_PADDING_RATIO * 10) / 10,
      )
    : rawHalfExtra

  const updates: Array<[string, string]> = [
    ["line-height", NORMALIZED_LINE_HEIGHT_VALUE],
    ["padding-top", `${existingPadTop + halfExtra}px`],
    ["padding-bottom", `${existingPadBottom + halfExtra}px`],
  ]
  if (style.height !== "" && style.height !== "auto") {
    updates.push(["height", "auto"])
  }
  return updates
}

export class ClampManager {
  private readonly entries = new Map<HTMLElement, ClampStyleEntry>()
  private readonly normalizedLineHeightEls = new Set<HTMLElement>()

  /**
   * Pure read phase: inspects ancestor clamping and bloated single-line row heights
   * without mutating inline styles, allowing callers to batch layout reads before writes.
   */
  inspect(anchor: Element, inspectOptions: ClampInspectOptions = {}): ClampInspectionPlan {
    const candidates: ClampUnlockCandidate[] = []
    const lineHeightTargets: LineHeightNormalizeTarget[] = []
    const sharedAncestors: HTMLElement[] = []
    let curr: Element | null = anchor
    let depth = 0

    while (curr && depth < MAX_INSPECT_DEPTH) {
      if (curr.tagName === "BODY" || curr.tagName === "HTML") break
      if (curr instanceof HTMLElement) {
        if (this.entries.has(curr)) {
          sharedAncestors.push(curr)
        }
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
          style.whiteSpace === "nowrap" && (hasAnyClippingOverflow(style) || style.textOverflow === "ellipsis")

        if (isWebkitClamp || isStdClamp || isMaxLines || isTightMaxHeight || isOverflowingHeight || isClippedNowrap) {
          if (position === "fixed" || position === "sticky") {
            return { kind: "unreleasable", reason: `fixed-ancestor:${position}` }
          }
          const props: string[] = []
          if (isWebkitClamp) props.push("-webkit-line-clamp", "overflow")
          if (isStdClamp) props.push("line-clamp", "overflow")
          if (isMaxLines) props.push("max-lines", "overflow")
          if (
            (isWebkitClamp || isStdClamp) &&
            (style.display === "-webkit-box" || style.display === "-webkit-inline-box")
          ) {
            props.push("display")
          }
          if (isTightMaxHeight) props.push("max-height", "overflow")
          if (isOverflowingHeight) props.push("height", "max-height", "overflow")
          if (isClippedNowrap) props.push("white-space", "text-overflow", "overflow")
          candidates.push({ el: curr, props: Array.from(new Set(props)), display: style.display })
        }

        if (
          depth <= 1 &&
          position !== "fixed" &&
          position !== "sticky" &&
          !this.normalizedLineHeightEls.has(curr)
        ) {
          const lineHeightUpdates = buildBloatedLineHeightUpdates(
            curr,
            style,
            inspectOptions.compactLineHeightPadding ?? false,
          )
          if (lineHeightUpdates) {
            lineHeightTargets.push({ el: curr, updates: lineHeightUpdates })
          }
        }
      }
      curr = curr.parentElement
      depth += 1
    }

    if (candidates.length === 0 && lineHeightTargets.length === 0 && sharedAncestors.length === 0) {
      return { kind: "none-needed" }
    }

    if (candidates.length > MAX_UNLOCK_ANCESTORS) {
      return { kind: "unreleasable", reason: "too-many-clamped-ancestors" }
    }

    return { kind: "unlockable", candidates, lineHeightTargets, sharedAncestors }
  }

  /** Pure write phase: applies a previously computed `ClampInspectionPlan` to live DOM styles. */
  applyPlan(plan: ClampInspectionPlan, owner?: Element): ClampInspectResult {
    if (plan.kind === "none-needed" || plan.kind === "unreleasable") {
      return plan
    }

    const applied: ClampStyleEntry[] = plan.candidates.map((candidate) =>
      this.unlockElementProps(candidate.el, candidate.props, candidate.display, owner),
    )
    if (plan.sharedAncestors) {
      for (const anc of plan.sharedAncestors) {
        const existing = this.entries.get(anc)
        if (existing) {
          existing.owners.add(owner ?? anc)
          if (!applied.includes(existing)) {
            applied.push(existing)
          }
        }
      }
    }
    for (const target of plan.lineHeightTargets) {
      if (this.normalizedLineHeightEls.has(target.el)) {
        const existing = this.entries.get(target.el)
        if (existing) {
          existing.owners.add(owner ?? target.el)
          applied.push(existing)
        }
        continue
      }
      this.normalizedLineHeightEls.add(target.el)
      applied.push(this.applyTemporaryStyles(target.el, target.updates, owner))
    }

    return applied.length > 0 ? { kind: "unlocked", snapshot: applied } : { kind: "none-needed" }
  }

  inspectAndUnlock(
    anchor: Element,
    inspectOptions: ClampInspectOptions = {},
    owner?: Element,
  ): ClampInspectResult {
    return this.applyPlan(this.inspect(anchor, inspectOptions), owner ?? anchor)
  }

  /** Pure read phase for post-render overflow checks before applying unlock writes. */
  collectOverflowUnlockTargets(anchor: Element): ClampUnlockCandidate[] {
    const targets: ClampUnlockCandidate[] = []
    let curr: Element | null = anchor
    let depth = 0

    while (curr && depth < MAX_INSPECT_DEPTH) {
      if (curr.tagName === "BODY" || curr.tagName === "HTML") break
      if (curr instanceof HTMLElement) {
        const style = globalThis.getComputedStyle(curr)
        if (style.position === "fixed" || style.position === "sticky") break
        if (isVerticallyClipped(curr, style, 10)) {
          targets.push({
            el: curr,
            props: ["height", "max-height", "overflow"],
            display: style.display,
          })
        }
      }
      curr = curr.parentElement
      depth += 1
    }
    return targets
  }

  applyOverflowUnlockTargets(targets: readonly ClampUnlockCandidate[], owner?: Element): void {
    for (const target of targets) {
      this.unlockElementProps(target.el, target.props, target.display, owner)
    }
  }

  /**
   * Checks rendered ancestors right after inserting `.st-bilingual-wrapper` and releases
   * tight fixed-height clipping (`height` + `overflow: hidden/clip`) that only overflows
   * once translation lines are mounted.
   */
  unlockOverflowAfterRender(anchor: Element, owner?: Element): void {
    this.applyOverflowUnlockTargets(this.collectOverflowUnlockTargets(anchor), owner ?? anchor)
  }

  private unlockElementProps(
    el: HTMLElement,
    propNames: readonly string[],
    computedDisplay: string,
    owner?: Element,
  ): ClampStyleEntry {
    const updates: Array<[string, string]> = []
    for (const name of expandUnlockPropNames(propNames)) {
      const unlockedValue =
        name === "display"
          ? computedDisplay === "-webkit-inline-box"
            ? "inline-block"
            : "block"
          : UNLOCK_PROP_VALUES[name]
      if (unlockedValue !== undefined) {
        updates.push([name, unlockedValue])
      }
    }
    return this.applyTemporaryStyles(el, updates, owner)
  }

  private applyTemporaryStyles(
    el: HTMLElement,
    updates: ReadonlyArray<readonly [string, string]>,
    owner?: Element,
  ): ClampStyleEntry {
    let entry = this.entries.get(el)
    if (!entry) {
      entry = {
        element: el,
        props: [],
        owners: new Set<Element>(),
        initialStyleAttr: el.getAttribute("style"),
        lastWrittenStyleAttr: null,
        externallyMutated: false,
      }
      this.entries.set(el, entry)
    } else if (
      entry.externallyMutated ||
      el.getAttribute("style") !== entry.lastWrittenStyleAttr
    ) {
      entry.externallyMutated = true
    }
    entry.owners.add(owner ?? el)

    // Snapshot all unsaved inline properties BEFORE mutating any style property:
    // setting shorthand "overflow" immediately overwrites "overflow-x"/"overflow-y" in browser CSSOM.
    for (const [name] of updates) {
      if (entry.props.some((saved) => saved.name === name)) continue
      entry.props.push({
        name,
        value: el.style.getPropertyValue(name),
        priority: el.style.getPropertyPriority(name),
      })
    }

    for (const [name, value] of updates) {
      el.style.setProperty(name, value, "important")
    }

    entry.lastWrittenStyleAttr = entry.externallyMutated ? null : el.getAttribute("style")
    el.setAttribute(LOCK_ATTR, "1")
    return entry
  }

  private restoreEntry(entry: ClampStyleEntry): void {
    const el = entry.element
    const styleUnchangedSinceUnlock =
      !entry.externallyMutated &&
      entry.lastWrittenStyleAttr !== null &&
      el.getAttribute("style") === entry.lastWrittenStyleAttr

    for (const prop of entry.props) {
      if (prop.value === "") {
        el.style.removeProperty(prop.name)
      } else {
        el.style.setProperty(prop.name, prop.value, prop.priority)
      }
    }

    if (styleUnchangedSinceUnlock) {
      if (entry.initialStyleAttr === null) {
        if (el.hasAttribute("style")) el.removeAttribute("style")
      } else if (el.getAttribute("style") !== entry.initialStyleAttr) {
        el.setAttribute("style", entry.initialStyleAttr)
      }
    } else if (el.getAttribute("style") === "") {
      el.removeAttribute("style")
    }

    el.removeAttribute(LOCK_ATTR)
  }

  releaseOwner(owner: Element): void {
    for (const [el, entry] of Array.from(this.entries.entries())) {
      if (!entry.owners.delete(owner)) continue
      if (entry.owners.size > 0) continue
      this.restoreEntry(entry)
      this.entries.delete(el)
      this.normalizedLineHeightEls.delete(el)
    }
  }

  restoreAll(): void {
    for (const entry of this.entries.values()) {
      this.restoreEntry(entry)
    }
    this.entries.clear()
    this.normalizedLineHeightEls.clear()
  }

  get trackedCount(): number {
    return this.entries.size
  }
}
