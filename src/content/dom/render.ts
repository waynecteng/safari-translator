import contentShadowCss from "../style.css?raw"
import { restoreInlineAtoms, type ExtractedUnitPayload } from "./atoms"
import {
  ClampManager,
  type ClampInspectionPlan,
  type ClampUnlockCandidate,
} from "./clamp"
import {
  BILINGUAL_WRAPPER_CLASS,
  isShadowIncludingInclusiveDescendant,
  queryAllShadowIncluding,
  TRANSLATED_ATTR,
  type StyleCache,
} from "./filter"
import {
  extractFallbackBilingualInput,
  restoreSwapPlan,
  type AppliedSwap,
} from "./swap"
import type { TranslationUnit } from "./traversal"

const FLOAT_WRAP_ATTR = "data-st-float-wrap"
const SHADOW_CSS_ATTR = "data-st-shadow-css"
const LARGE_FLOAT_MIN_PX = 120

interface TrackedSwap {
  container: Element
  applied: AppliedSwap
}

export interface PrecomputedBilingualLayout {
  clampPlan: ClampInspectionPlan
  floatWrap: boolean
}

export class DOMBatcher {
  private pending: Array<() => void> = []
  private scheduled = false
  private rafId: number | null = null
  private timerId: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly onAfterFlush?: () => void) {}

  enqueue(task: () => void): void {
    this.pending.push(task)
    if (!this.scheduled) {
      this.scheduled = true
      if (typeof globalThis.requestAnimationFrame === "function") {
        this.rafId = globalThis.requestAnimationFrame(() => this.flush())
      } else {
        this.timerId = setTimeout(() => this.flush(), 0)
      }
    }
  }

  flush(): void {
    this.scheduled = false
    this.rafId = null
    this.timerId = null
    const tasks = this.pending
    this.pending = []
    for (const task of tasks) {
      task()
    }
    this.onAfterFlush?.()
  }

  clear(): void {
    this.pending = []
    this.scheduled = false
    if (this.rafId !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(this.rafId)
    }
    if (this.timerId !== null) {
      clearTimeout(this.timerId)
    }
    this.rafId = null
    this.timerId = null
  }
}

function isElementNode(node: ChildNode): node is Element {
  return node.nodeType === 1
}

export function hasAttachedBilingualWrapper(anchor: ChildNode, container: Element): boolean {
  if (anchor.isConnected && anchor.parentNode) {
    let sibling: ChildNode | null = anchor.nextSibling
    while (sibling) {
      if (isElementNode(sibling)) {
        return sibling.classList.contains(BILINGUAL_WRAPPER_CLASS)
      }
      if (sibling.nodeType === 3 && (sibling.textContent ?? "").trim().length > 0) {
        return false
      }
      sibling = sibling.nextSibling
    }
    return false
  }
  return container.lastElementChild?.classList.contains(BILINGUAL_WRAPPER_CLASS) ?? false
}

export class RenderManager {
  private readonly wrappers = new Set<HTMLElement>()
  private readonly appliedSwaps: TrackedSwap[] = []
  private readonly clampManager = new ClampManager()
  private readonly markedContainers = new Set<Element>()
  private readonly activeContainers = new Set<Element>()
  private readonly pendingPostRenderChecks: Array<{ checkEl: Element; owner: Element }> = []
  private styledShadowRoots = new WeakSet<ShadowRoot>()
  private readonly shadowStyleElements = new Set<HTMLStyleElement>()
  private commitEpoch = 0
  private nextCommitId = 1
  private anchorVersions = new WeakMap<Node, number>()
  private containerAnchors = new WeakMap<Element, Set<ChildNode>>()
  private containerWrappers = new WeakMap<Element, Set<HTMLElement>>()
  private readonly batcher = new DOMBatcher(() => this.flushPostRenderOverflows())

  hasActiveChanges(): boolean {
    return (
      this.wrappers.size > 0 ||
      this.appliedSwaps.length > 0 ||
      this.clampManager.trackedCount > 0 ||
      this.activeContainers.size > 0
    )
  }

  private flushPostRenderOverflows(): void {
    if (this.pendingPostRenderChecks.length === 0) return
    const items = this.pendingPostRenderChecks.slice()
    this.pendingPostRenderChecks.length = 0
    // Read all newly rendered container heights first, then write unlock styles in one pass
    const batches: Array<{ owner: Element; targets: ClampUnlockCandidate[] }> = []
    const seenPairs = new Set<Element>()
    for (const item of items) {
      if (!item.checkEl.isConnected || !item.owner.isConnected) continue
      if (seenPairs.has(item.checkEl) && batches.some((b) => b.owner === item.owner)) continue
      seenPairs.add(item.checkEl)
      const targets = this.clampManager.collectOverflowUnlockTargets(item.checkEl)
      if (targets.length > 0) {
        batches.push({ owner: item.owner, targets })
      }
    }
    for (const batch of batches) {
      this.clampManager.applyOverflowUnlockTargets(batch.targets, batch.owner)
    }
  }

  private ensureShadowStylesForNode(node: Node): void {
    if (!contentShadowCss.trim()) return
    const root = typeof node.getRootNode === "function" ? node.getRootNode() : null
    if (typeof ShadowRoot === "undefined" || !(root instanceof ShadowRoot)) return
    if (this.styledShadowRoots.has(root)) return
    this.styledShadowRoots.add(root)

    const existing = root.querySelector(`style[${SHADOW_CSS_ATTR}="true"]`)
    if (existing instanceof HTMLStyleElement) {
      this.shadowStyleElements.add(existing)
      return
    }

    const styleEl = document.createElement("style")
    styleEl.setAttribute(SHADOW_CSS_ATTR, "true")
    styleEl.setAttribute("data-st-ignore", "true")
    styleEl.textContent = contentShadowCss
    root.insertBefore(styleEl, root.firstChild)
    this.shadowStyleElements.add(styleEl)
  }

  private hasLargeSiblingFloat(container: Element, styleCache: StyleCache): boolean {
    let sibling = container.previousElementSibling
    for (let i = 0; i < 3 && sibling; i += 1) {
      const style = styleCache.get(sibling)
      if (style.float && style.float !== "none") {
        const rect = sibling.getBoundingClientRect?.()
        if (rect && rect.width >= LARGE_FLOAT_MIN_PX && rect.height >= LARGE_FLOAT_MIN_PX) {
          return true
        }
      }
      sibling = sibling.previousElementSibling
    }
    return false
  }

  /** Pure read helper to pre-inspect clamp and float layout across an entire batch before style writes. */
  precomputeBilingualLayout(
    unit: TranslationUnit,
    styleCache: StyleCache,
  ): PrecomputedBilingualLayout {
    const clampPlan = this.clampManager.inspect(unit.container, {
      compactLineHeightPadding: !unit.isInlineContainer,
    })
    const shouldRenderInline = unit.isInlineContainer || clampPlan.kind === "unreleasable"
    const floatWrap = !shouldRenderInline && this.hasLargeSiblingFloat(unit.container, styleCache)
    return { clampPlan, floatWrap }
  }

  commitBilingual(options: {
    unit: TranslationUnit
    translatedText: string
    payload: ExtractedUnitPayload
    styleCache: StyleCache
    precomputedLayout?: PrecomputedBilingualLayout | undefined
  }): boolean {
    const { unit, translatedText, payload, styleCache, precomputedLayout } = options
    if (!unit.container.isConnected) return false
    if (
      this.anchorVersions.has(unit.anchorNode) ||
      hasAttachedBilingualWrapper(unit.anchorNode, unit.container)
    ) {
      return false
    }

    const commitId = this.nextCommitId++
    const epoch = this.commitEpoch
    this.anchorVersions.set(unit.anchorNode, commitId)
    this.activeContainers.add(unit.container)

    let anchors = this.containerAnchors.get(unit.container)
    if (!anchors) {
      anchors = new Set()
      this.containerAnchors.set(unit.container, anchors)
    }
    anchors.add(unit.anchorNode)

    const restoreOutcome = restoreInlineAtoms(translatedText, payload)
    const layout = precomputedLayout ?? this.precomputeBilingualLayout(unit, styleCache)
    const clampStatus = this.clampManager.applyPlan(layout.clampPlan, unit.container)
    const shouldRenderInline = unit.isInlineContainer || clampStatus.kind === "unreleasable"
    const floatWrap = layout.floatWrap

    this.batcher.enqueue(() => {
      if (this.commitEpoch !== epoch) return
      if (!unit.container.isConnected) return
      if (this.anchorVersions.get(unit.anchorNode) !== commitId) return
      if (hasAttachedBilingualWrapper(unit.anchorNode, unit.container)) return

      const wrapper = document.createElement("span")
      wrapper.className = BILINGUAL_WRAPPER_CLASS
      wrapper.setAttribute(TRANSLATED_ATTR, "1")
      if (shouldRenderInline) {
        wrapper.setAttribute("data-st-inline", "true")
      }
      if (floatWrap) {
        wrapper.setAttribute(FLOAT_WRAP_ATTR, "true")
      }

      if (restoreOutcome.ok) {
        for (const part of restoreOutcome.parts) {
          if (part.kind === "text") {
            wrapper.appendChild(document.createTextNode(part.value))
          } else {
            wrapper.appendChild(part.element)
          }
        }
      } else {
        wrapper.textContent = restoreOutcome.fallbackText
      }

      const anchor = unit.anchorNode
      const mountTarget = anchor.isConnected && anchor.parentNode ? anchor : unit.container
      this.ensureShadowStylesForNode(mountTarget)

      if (anchor.isConnected && anchor.parentNode) {
        anchor.parentNode.insertBefore(wrapper, anchor.nextSibling)
      } else {
        unit.container.appendChild(wrapper)
      }
      if (clampStatus.kind !== "unreleasable") {
        this.pendingPostRenderChecks.push({
          checkEl: wrapper.parentElement ?? unit.container,
          owner: unit.container,
        })
      }

      this.wrappers.add(wrapper)
      let containerWrappers = this.containerWrappers.get(unit.container)
      if (!containerWrappers) {
        containerWrappers = new Set()
        this.containerWrappers.set(unit.container, containerWrappers)
      }
      containerWrappers.add(wrapper)
      unit.container.setAttribute(TRANSLATED_ATTR, "1")
      this.markedContainers.add(unit.container)
    })
    return true
  }

  commitSwap(options: {
    unit: TranslationUnit
    apply: () => { ok: true; applied: AppliedSwap } | { ok: false; reason: string }
    fallbackPayload: ExtractedUnitPayload
    translatedFallbackText: string
    styleCache: StyleCache
  }): { rendered: boolean; usedFallbackBilingual: boolean } {
    if (!options.unit.container.isConnected) {
      return { rendered: false, usedFallbackBilingual: false }
    }
    const res = options.apply()
    if (res.ok) {
      this.appliedSwaps.push({ container: options.unit.container, applied: res.applied })
      options.unit.container.setAttribute(TRANSLATED_ATTR, "1")
      this.markedContainers.add(options.unit.container)
      this.activeContainers.add(options.unit.container)
      return { rendered: true, usedFallbackBilingual: false }
    }
    if (res.reason === "stale-slot") {
      return { rendered: false, usedFallbackBilingual: false }
    }

    // Normalize swap HTML back into plain text / placeholders before bilingual fallback
    const fallback = extractFallbackBilingualInput(
      options.translatedFallbackText,
      options.fallbackPayload,
    )
    if (!fallback.text.trim()) {
      return { rendered: false, usedFallbackBilingual: true }
    }
    const scheduled = this.commitBilingual({
      unit: options.unit,
      translatedText: fallback.text,
      payload: fallback.payload,
      styleCache: options.styleCache,
    })
    return { rendered: scheduled, usedFallbackBilingual: true }
  }

  private isSwapInContainer(entry: TrackedSwap, container: Element): boolean {
    return (
      isShadowIncludingInclusiveDescendant(container, entry.container) ||
      entry.applied.slots.some((slot) =>
        isShadowIncludingInclusiveDescendant(container, slot.textNode),
      )
    )
  }

  getSwapNodesForContainer(container: Element): Text[] {
    const nodes: Text[] = []
    for (const entry of this.appliedSwaps) {
      if (this.isSwapInContainer(entry, container)) {
        for (const slot of entry.applied.slots) {
          nodes.push(slot.textNode)
        }
      }
    }
    return nodes
  }

  /**
   * Clears wrappers, anchors, and swaps for `container` AND any nested child containers
   * (including inside open `ShadowRoot`s), returning every affected container so
   * `PageTranslatorSession` releases their `claimedNodes` and signature caches in lockstep.
   */
  clearContainer(container: Element): Element[] {
    const affected = new Set<Element>([container])
    for (const el of this.activeContainers) {
      if (isShadowIncludingInclusiveDescendant(container, el)) {
        affected.add(el)
      }
    }
    for (const el of this.markedContainers) {
      if (isShadowIncludingInclusiveDescendant(container, el)) {
        affected.add(el)
      }
    }

    for (const target of affected) {
      const trackedWrappers = this.containerWrappers.get(target)
      if (trackedWrappers) {
        for (const wrapper of trackedWrappers) {
          wrapper.remove()
          this.wrappers.delete(wrapper)
        }
        this.containerWrappers.delete(target)
      }

      const anchors = this.containerAnchors.get(target)
      if (anchors) {
        for (const anchor of anchors) {
          this.anchorVersions.delete(anchor)
        }
        this.containerAnchors.delete(target)
      }

      target.removeAttribute(TRANSLATED_ATTR)
      this.markedContainers.delete(target)
      this.activeContainers.delete(target)
    }

    for (const wrapper of Array.from(this.wrappers)) {
      if (isShadowIncludingInclusiveDescendant(container, wrapper)) {
        wrapper.remove()
        this.wrappers.delete(wrapper)
      }
    }

    for (const orphanWrapper of queryAllShadowIncluding(container, `.${BILINGUAL_WRAPPER_CLASS}`)) {
      orphanWrapper.remove()
    }

    for (let i = this.pendingPostRenderChecks.length - 1; i >= 0; i -= 1) {
      const pending = this.pendingPostRenderChecks[i]
      if (pending && affected.has(pending.owner)) {
        this.pendingPostRenderChecks.splice(i, 1)
      }
    }

    for (let i = this.appliedSwaps.length - 1; i >= 0; i -= 1) {
      const entry = this.appliedSwaps[i]!
      if (this.isSwapInContainer(entry, container)) {
        affected.add(entry.container)
        restoreSwapPlan(entry.applied)
        this.appliedSwaps.splice(i, 1)
      }
    }

    for (const target of affected) {
      this.clampManager.releaseOwner(target)
    }

    return Array.from(affected)
  }

  revertAll(): void {
    this.commitEpoch += 1
    this.pendingPostRenderChecks.length = 0
    this.batcher.clear()

    for (const wrapper of this.wrappers) {
      wrapper.remove()
    }
    this.wrappers.clear()

    for (const styleEl of this.shadowStyleElements) {
      styleEl.remove()
    }
    this.shadowStyleElements.clear()
    this.styledShadowRoots = new WeakSet<ShadowRoot>()

    for (let i = this.appliedSwaps.length - 1; i >= 0; i -= 1) {
      restoreSwapPlan(this.appliedSwaps[i]!.applied)
    }
    this.appliedSwaps.length = 0

    this.clampManager.restoreAll()

    for (const el of this.markedContainers) {
      el.removeAttribute(TRANSLATED_ATTR)
    }
    this.markedContainers.clear()
    this.activeContainers.clear()
    this.anchorVersions = new WeakMap<Node, number>()
    this.containerAnchors = new WeakMap<Element, Set<ChildNode>>()
    this.containerWrappers = new WeakMap<Element, Set<HTMLElement>>()
  }
}
