import {
  BILINGUAL_WRAPPER_CLASS,
  createStyleCache,
  DYNAMIC_SKIP_ATTR,
  isElementHidden,
  TRANSLATED_ATTR,
} from "./filter"

export const MUTATION_BATCH_MS = 50
export const STABLE_WINDOW_MS = 1100
export const RAPID_GROWTH_WINDOW_MS = 900
export const MAX_REPEAT_TRANSLATIONS = 5

interface StabilityRecord {
  lastLength: number
  lastMutatedAt: number
  rapidStreak: number
  translationCount: number
}

/**
 * Tracks container text-length delta history (adapted from IMT `vO` / `rge`):
 * delays streaming/typing updates until quiet for `STABLE_WINDOW_MS`, and trips
 * a circuit breaker after repeated churn to stop translation request loops.
 */
export class StableWindowTracker {
  private records = new WeakMap<Element, StabilityRecord>()
  private readonly skippedElements = new Set<Element>()

  recordMutation(container: Element, currentLength: number, now = Date.now()): {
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
        lastMutatedAt: now,
        rapidStreak: 0,
        translationCount: 0,
      })
      return { allowNow: true, deferUntilMs: now, permanentlySkipped: false }
    }

    const delta = Math.abs(currentLength - prev.lastLength)
    const elapsed = now - prev.lastMutatedAt
    const rapidStreak =
      delta > 0 && elapsed < RAPID_GROWTH_WINDOW_MS ? prev.rapidStreak + 1 : 0

    prev.lastLength = currentLength
    prev.lastMutatedAt = now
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
      this.records.set(container, {
        lastLength: (container.textContent ?? "").length,
        lastMutatedAt: Date.now(),
        rapidStreak: 0,
        translationCount: 1,
      })
      return
    }
    rec.translationCount += 1
  }

  syncLength(container: Element, currentLength: number): void {
    const rec = this.records.get(container)
    if (rec) {
      rec.lastLength = currentLength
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
 * Measures source text length inside `el` excluding injected bilingual wrappers
 * so rendering translations does not trigger false dynamic-growth updates.
 */
export function measureContainerTextLength(el: Element): number {
  const total = (el.textContent ?? "").length
  const wrappers = el.querySelectorAll?.(`.${BILINGUAL_WRAPPER_CLASS}`)
  if (!wrappers || wrappers.length === 0) return total
  let wrapperLen = 0
  for (const wrapper of Array.from(wrappers)) {
    wrapperLen += (wrapper.textContent ?? "").length
  }
  return Math.max(0, total - wrapperLen)
}

function isElementArray(value: Element | readonly Element[]): value is readonly Element[] {
  return Array.isArray(value)
}

export class DynamicDomObserver {
  private observer: MutationObserver | null = null
  private pendingTargets = new Set<Element>()
  private deferredTimers = new Map<Element, ReturnType<typeof setTimeout>>()
  private lastSeenLength = new Map<Element, number>()
  private readonly ignoredTextNodes = new WeakSet<Node>()
  private flushTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly tracker: StableWindowTracker,
    private readonly onStableContainers: (containers: Element[]) => void,
    private readonly shouldIgnoreElement?: ((el: Element) => boolean) | undefined,
  ) {}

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

  recordSettledLength(container: Element, length = measureContainerTextLength(container)): void {
    this.lastSeenLength.set(container, length)
    this.tracker.syncLength(container, length)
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
            if (
              addedEl.classList.contains(BILINGUAL_WRAPPER_CLASS) ||
              addedEl.hasAttribute("data-st-ignore") ||
              this.shouldIgnoreElement?.(addedEl)
            ) {
              continue
            }
          }
          if (added.nodeType === 1) {
            this.pendingTargets.add(targetEl.hasAttribute(TRANSLATED_ATTR) ? targetEl : (added as Element))
          } else if (targetEl) {
            this.pendingTargets.add(targetEl)
          }
        }
        if (rec.type === "characterData" && targetEl) {
          this.pendingTargets.add(targetEl)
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
    this.lastSeenLength.clear()
  }

  private flushBatch(): void {
    const candidates = Array.from(this.pendingTargets).filter(
      (el) => el.isConnected && !this.shouldIgnoreElement?.(el),
    )
    this.pendingTargets.clear()

    const readyNow: Element[] = []
    const now = Date.now()

    for (const el of candidates) {
      const len = measureContainerTextLength(el)
      const prevLen = this.lastSeenLength.get(el)
      this.lastSeenLength.set(el, len)
      const verdict = this.tracker.recordMutation(el, len, now)
      if (verdict.permanentlySkipped) continue
      if (
        (prevLen !== undefined && prevLen !== len) ||
        (prevLen === undefined && el.hasAttribute(TRANSLATED_ATTR))
      ) {
        this.scheduleDeferredCheck(el, STABLE_WINDOW_MS)
        continue
      }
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
      const now = Date.now()
      const len = measureContainerTextLength(el)
      const prevLen = this.lastSeenLength.get(el)
      this.lastSeenLength.set(el, len)
      const verdict = this.tracker.recordMutation(el, len, now)
      if (verdict.permanentlySkipped) return
      if (prevLen !== undefined && prevLen !== len) {
        this.scheduleDeferredCheck(el, STABLE_WINDOW_MS)
        return
      }
      if (verdict.allowNow) {
        this.onStableContainers([el])
      } else {
        this.scheduleDeferredCheck(el, Math.max(100, verdict.deferUntilMs - now))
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
