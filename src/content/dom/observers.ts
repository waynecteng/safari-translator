import {
  BILINGUAL_WRAPPER_CLASS,
  createStyleCache,
  DYNAMIC_SKIP_ATTR,
  getParentOrShadowHost,
  isBlockBoundaryElement,
  isElementHidden,
  TRANSLATED_ATTR,
} from "./filter"

export const MUTATION_BATCH_MS = 50
export const STABLE_WINDOW_MS = 1100
export const RAPID_GROWTH_WINDOW_MS = 900
export const MAX_REPEAT_TRANSLATIONS = 5

interface StabilityRecord {
  lastLength: number
  lastSignature?: string | undefined
  lastMutatedAt: number
  rapidStreak: number
  translationCount: number
}

export interface ContainerTextMeasurement {
  length: number
  signature: string
}

/**
 * Tracks container text-length and content-hash history (adapted from IMT `vO` / `rge`):
 * delays streaming/typing updates until quiet for `STABLE_WINDOW_MS`, and trips
 * a circuit breaker after repeated churn to stop translation request loops.
 */
export class StableWindowTracker {
  private records = new WeakMap<Element, StabilityRecord>()
  private readonly skippedElements = new Set<Element>()

  recordMutation(
    container: Element,
    currentLength: number,
    now = Date.now(),
    currentSignature?: string,
  ): {
    allowNow: boolean
    deferUntilMs: number
    permanentlySkipped: boolean
  } {
    if (container.hasAttribute(DYNAMIC_SKIP_ATTR)) {
      return { allowNow: false, deferUntilMs: 0, permanentlySkipped: true }
    }

    const prev = this.records.get(container)
    if (!prev) {
      this.records.set(container, {
        lastLength: currentLength,
        lastSignature: currentSignature,
        lastMutatedAt: now,
        rapidStreak: 0,
        translationCount: 0,
      })
      return { allowNow: true, deferUntilMs: now, permanentlySkipped: false }
    }

    const delta = Math.abs(currentLength - prev.lastLength)
    const contentChanged =
      currentSignature !== undefined && prev.lastSignature !== undefined
        ? currentSignature !== prev.lastSignature
        : delta > 0
    const elapsed = now - prev.lastMutatedAt
    const rapidStreak = contentChanged
      ? elapsed < RAPID_GROWTH_WINDOW_MS
        ? prev.rapidStreak + 1
        : 0
      : elapsed < RAPID_GROWTH_WINDOW_MS
        ? prev.rapidStreak
        : 0

    prev.lastLength = currentLength
    if (currentSignature !== undefined) {
      prev.lastSignature = currentSignature
    }
    if (contentChanged) {
      prev.lastMutatedAt = now
    }
    prev.rapidStreak = rapidStreak

    if (prev.translationCount >= MAX_REPEAT_TRANSLATIONS) {
      container.setAttribute(DYNAMIC_SKIP_ATTR, "stable-window")
      this.skippedElements.add(container)
      return { allowNow: false, deferUntilMs: 0, permanentlySkipped: true }
    }

    if (rapidStreak >= 2) {
      return {
        allowNow: false,
        deferUntilMs: now + STABLE_WINDOW_MS,
        permanentlySkipped: false,
      }
    }

    return { allowNow: true, deferUntilMs: now, permanentlySkipped: false }
  }

  markTranslated(container: Element): void {
    const rec = this.records.get(container)
    if (!rec) {
      const measured = measureContainerTextSignature(container)
      this.records.set(container, {
        lastLength: measured.length,
        lastSignature: measured.signature,
        lastMutatedAt: Date.now(),
        rapidStreak: 0,
        translationCount: 1,
      })
      return
    }
    rec.translationCount += 1
  }

  syncLength(container: Element, currentLength: number, currentSignature?: string): void {
    const rec = this.records.get(container)
    if (rec) {
      rec.lastLength = currentLength
      if (currentSignature !== undefined) {
        rec.lastSignature = currentSignature
      }
    }
  }

  reset(): void {
    for (const el of this.skippedElements) {
      el.removeAttribute(DYNAMIC_SKIP_ATTR)
    }
    this.skippedElements.clear()
    this.records = new WeakMap<Element, StabilityRecord>()
  }
}

/**
 * Computes source text length and 32-bit FNV-1a content signature inside `el`
 * (including open `ShadowRoot`s while excluding injected bilingual wrappers and
 * `[data-st-ignore]` subtrees) so equal-length edits ("Running" -> "Stopped")
 * and Web Component updates are detected without cloning DOM.
 */
export function measureContainerTextSignature(el: Element): ContainerTextMeasurement {
  let length = 0
  let h = 0x811c9dc5
  const visitedShadows = new WeakSet<ShadowRoot>()

  const walk = (node: Node): void => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      const val = node.nodeValue ?? ""
      length += val.length
      for (let i = 0; i < val.length; i += 1) {
        h ^= val.charCodeAt(i)
        h = Math.imul(h, 0x01000193)
      }
      return
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) return
    const elem = node as Element
    if (
      elem.classList?.contains(BILINGUAL_WRAPPER_CLASS) ||
      elem.hasAttribute?.("data-st-ignore")
    ) {
      return
    }
    for (let child = elem.firstChild; child; child = child.nextSibling) {
      walk(child)
    }
    if (elem.shadowRoot && !visitedShadows.has(elem.shadowRoot)) {
      visitedShadows.add(elem.shadowRoot)
      for (let sc = elem.shadowRoot.firstChild; sc; sc = sc.nextSibling) {
        walk(sc)
      }
    }
  }

  walk(el)
  return { length, signature: `${length}:${(h >>> 0).toString(16)}` }
}

/**
 * Measures source text length inside `el` excluding injected bilingual wrappers
 * so rendering translations does not trigger false dynamic-growth updates.
 */
export function measureContainerTextLength(el: Element): number {
  return measureContainerTextSignature(el).length
}

function isElementArray(value: Element | readonly Element[]): value is readonly Element[] {
  return Array.isArray(value)
}

export class DynamicDomObserver {
  private observer: MutationObserver | null = null
  private pendingTargets = new Set<Element>()
  private deferredTimers = new Map<Element, ReturnType<typeof setTimeout>>()
  private lastSeenSignature = new WeakMap<Element, string>()
  private readonly ignoredTextNodes = new WeakSet<Node>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly tracker: StableWindowTracker,
    private readonly onStableContainers: (containers: Element[]) => void,
    private readonly shouldIgnoreElement?: ((el: Element) => boolean) | undefined,
    private readonly resolveContainer?: ((el: Element) => Element | null) | undefined,
    private readonly shouldBubbleIgnoredAddition?:
      | ((addedEl: Element, parentEl: Element) => boolean)
      | undefined,
  ) {}

  private normalizeTargetContainer(el: Element): Element {
    if (this.resolveContainer) {
      return this.resolveContainer(el) ?? el
    }
    let cur: Element | null = el
    while (cur && cur.tagName !== "BODY" && cur.tagName !== "HTML") {
      if (cur.hasAttribute(TRANSLATED_ATTR)) return cur
      if (isBlockBoundaryElement(cur)) return cur
      cur = getParentOrShadowHost(cur)
    }
    return el
  }

  private isInternalNode(node: Node): boolean {
    if (node.nodeType !== 1) return false
    const el = node as Element
    return (
      el.classList.contains(BILINGUAL_WRAPPER_CLASS) ||
      el.hasAttribute("data-st-ignore") ||
      el.hasAttribute("data-st-shadow-css")
    )
  }

  withIgnoredCharacterData<T>(nodes: Iterable<Node>, fn: () => T): T {
    const captured = Array.from(nodes)
    for (const node of captured) {
      this.ignoredTextNodes.add(node)
    }
    try {
      return fn()
    } finally {
      // Queue cleanup AFTER synchronous writes inside `fn()` so it executes after the
      // browser's MutationObserver delivery microtask.
      const schedule =
        typeof queueMicrotask === "function"
          ? queueMicrotask
          : (cb: () => void) => {
              void Promise.resolve().then(cb)
            }
      schedule(() => {
        for (const node of captured) {
          this.ignoredTextNodes.delete(node)
        }
      })
    }
  }

  recordSettledLength(container: Element, length?: number, signature?: string): void {
    const measured =
      length !== undefined && signature !== undefined
        ? { length, signature }
        : measureContainerTextSignature(container)
    this.lastSeenSignature.set(container, measured.signature)
    this.tracker.syncLength(container, measured.length, measured.signature)
  }

  observe(rootOrRoots: Element | readonly Element[]): void {
    this.disconnect()
    if (typeof MutationObserver === "undefined") return
    const roots = isElementArray(rootOrRoots) ? rootOrRoots : [rootOrRoots]
    const activeRoots = roots.filter((el) => el.isConnected)
    if (activeRoots.length === 0) return

    this.observer = new MutationObserver((records) => {
      for (const rec of records) {
        if (rec.type === "characterData" && this.ignoredTextNodes.has(rec.target)) {
          continue
        }
        if (rec.type === "attributes") {
          const name = rec.attributeName
          if (
            name === TRANSLATED_ATTR ||
            name === DYNAMIC_SKIP_ATTR ||
            name === "data-st-clamp-unlocked"
          ) {
            continue
          }
        }
        const targetEl =
          rec.target.nodeType === 1
            ? (rec.target as Element)
            : rec.target.parentElement
        if (
          !targetEl ||
          targetEl.closest(`.${BILINGUAL_WRAPPER_CLASS}`) ||
          targetEl.closest("[data-st-ignore]") ||
          this.shouldIgnoreElement?.(targetEl)
        ) {
          continue
        }
        for (const added of Array.from(rec.addedNodes)) {
          if (added.nodeType === 1) {
            const addedEl = added as Element
            if (this.isInternalNode(addedEl)) {
              continue
            }
            if (this.shouldIgnoreElement?.(addedEl)) {
              if (this.shouldBubbleIgnoredAddition?.(addedEl, targetEl)) {
                this.pendingTargets.add(this.normalizeTargetContainer(targetEl))
              }
              continue
            }
            this.pendingTargets.add(this.normalizeTargetContainer(addedEl))
          } else {
            this.pendingTargets.add(this.normalizeTargetContainer(targetEl))
          }
        }
        if (rec.removedNodes.length > 0 && targetEl.isConnected) {
          let hasExternalRemoval = false
          for (const removed of Array.from(rec.removedNodes)) {
            if (removed.nodeType === 3 && this.ignoredTextNodes.has(removed)) continue
            if (this.isInternalNode(removed)) continue
            if (
              removed.nodeType === 1 ||
              (removed.nodeType === 3 && (removed.nodeValue ?? "").trim().length > 0)
            ) {
              hasExternalRemoval = true
              break
            }
          }
          if (hasExternalRemoval) {
            this.pendingTargets.add(this.normalizeTargetContainer(targetEl))
          }
        }
        if (rec.type === "characterData") {
          this.pendingTargets.add(this.normalizeTargetContainer(targetEl))
        }
      }
      if (this.pendingTargets.size > 0 && this.flushTimer === null) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null
          this.flushBatch()
        }, MUTATION_BATCH_MS)
      }
    })

    for (const root of activeRoots) {
      this.observer.observe(root, {
        childList: true,
        subtree: true,
        characterData: true,
      })
    }
  }

  disconnect(): void {
    this.observer?.disconnect()
    this.observer = null
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    for (const timer of this.deferredTimers.values()) {
      clearTimeout(timer)
    }
    this.deferredTimers.clear()
    this.pendingTargets.clear()
    this.lastSeenSignature = new WeakMap<Element, string>()
  }

  private flushBatch(): void {
    const normalizedCandidates = new Set<Element>()
    for (const rawEl of this.pendingTargets) {
      if (!rawEl.isConnected || this.shouldIgnoreElement?.(rawEl)) continue
      const target = this.normalizeTargetContainer(rawEl)
      if (target.isConnected && !this.shouldIgnoreElement?.(target)) {
        normalizedCandidates.add(target)
      }
    }
    this.pendingTargets.clear()

    const readyNow: Element[] = []
    const now = Date.now()

    for (const el of normalizedCandidates) {
      const { length, signature } = measureContainerTextSignature(el)
      const prevSig = this.lastSeenSignature.get(el)
      const hasActiveDeferred = this.deferredTimers.has(el)
      this.lastSeenSignature.set(el, signature)

      if (
        (prevSig !== undefined && prevSig !== signature) ||
        (prevSig === undefined && el.hasAttribute(TRANSLATED_ATTR))
      ) {
        const verdict = this.tracker.recordMutation(el, length, now, signature)
        if (verdict.permanentlySkipped) {
          const existing = this.deferredTimers.get(el)
          if (existing !== undefined) {
            clearTimeout(existing)
            this.deferredTimers.delete(el)
          }
          continue
        }
        this.scheduleDeferredCheck(el, STABLE_WINDOW_MS)
        continue
      }

      if (hasActiveDeferred) {
        // Keep waiting on the active STABLE_WINDOW_MS timer when signature already settled into it
        continue
      }

      const verdict = this.tracker.recordMutation(el, length, now, signature)
      if (verdict.permanentlySkipped) continue
      if (verdict.allowNow) {
        readyNow.push(el)
      } else {
        this.scheduleDeferredCheck(el, Math.max(50, verdict.deferUntilMs - now))
      }
    }

    if (readyNow.length > 0) {
      this.onStableContainers(readyNow)
    }
  }

  private scheduleDeferredCheck(el: Element, waitMs: number): void {
    const existing = this.deferredTimers.get(el)
    if (existing !== undefined) clearTimeout(existing)

    const timer = setTimeout(() => {
      this.deferredTimers.delete(el)
      if (!el.isConnected || this.shouldIgnoreElement?.(el)) return
      const target = this.normalizeTargetContainer(el)
      if (!target.isConnected || this.shouldIgnoreElement?.(target)) return
      const now = Date.now()
      const { length, signature } = measureContainerTextSignature(target)
      const prevSig = this.lastSeenSignature.get(target)
      this.lastSeenSignature.set(target, signature)
      const verdict = this.tracker.recordMutation(target, length, now, signature)
      if (verdict.permanentlySkipped) return
      if (prevSig !== undefined && prevSig !== signature) {
        this.scheduleDeferredCheck(target, STABLE_WINDOW_MS)
        return
      }
      if (verdict.allowNow) {
        this.onStableContainers([target])
      } else {
        this.scheduleDeferredCheck(target, Math.max(100, verdict.deferUntilMs - now))
      }
    }, waitMs)

    this.deferredTimers.set(el, timer)
  }
}

/**
 * Watches hidden elements (`display: none` / `opacity: 0`) and up to 2 ancestor levels
 * via `ResizeObserver` and attribute mutations so collapsible panels and hidden tabs
 * auto-translate once revealed.
 */
export class HiddenRegionObserver {
  private resizeObserver: ResizeObserver | null = null
  private attrObserver: MutationObserver | null = null
  private watched = new Set<Element>()
  private checkQueued = false

  constructor(private readonly onReveal: (revealed: Element[]) => void) {}

  watch(elements: readonly Element[]): void {
    if (elements.length === 0) return

    if (!this.resizeObserver && typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.scheduleRecheck())
    }
    if (!this.attrObserver && typeof MutationObserver !== "undefined") {
      this.attrObserver = new MutationObserver(() => this.scheduleRecheck())
    }

    for (const el of elements) {
      if (this.watched.has(el) || !el.isConnected) continue
      this.watched.add(el)

      let ancestor: Element | null = el
      for (let depth = 0; depth < 3 && ancestor; depth += 1) {
        if (ancestor.tagName === "BODY" || ancestor.tagName === "HTML") break
        this.resizeObserver?.observe(ancestor)
        this.attrObserver?.observe(ancestor, {
          attributes: true,
          attributeFilter: ["style", "class", "hidden", "aria-hidden"],
        })
        ancestor = ancestor.parentElement
      }
    }
  }

  disconnect(): void {
    this.resizeObserver?.disconnect()
    this.resizeObserver = null
    this.attrObserver?.disconnect()
    this.attrObserver = null
    this.watched.clear()
  }

  private scheduleRecheck(): void {
    if (this.checkQueued || this.watched.size === 0) return
    this.checkQueued = true
    setTimeout(() => {
      this.checkQueued = false
      const revealed: Element[] = []
      const styleCache = createStyleCache()
      for (const el of Array.from(this.watched)) {
        if (!el.isConnected) {
          this.watched.delete(el)
          continue
        }
        if (!isElementHidden(el, styleCache)) {
          this.watched.delete(el)
          revealed.push(el)
        }
      }
      if (revealed.length > 0) {
        this.onReveal(revealed)
      }
    }, 80)
  }
}
