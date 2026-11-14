import type { DisplayMode } from "@/shared/schema"
import { restoreInlineAtoms, type ExtractedUnitPayload } from "./atoms"
import { ClampManager } from "./clamp"
import { BILINGUAL_WRAPPER_CLASS, TRANSLATED_ATTR, type StyleCache } from "./filter"
import {
  applySwapPlan,
  extractFallbackBilingualInput,
  restoreSwapPlan,
  type AppliedSwap,
} from "./swap"
import type { TranslationUnit } from "./traversal"

const FLOAT_WRAP_ATTR = "data-st-float-wrap"
const LARGE_FLOAT_MIN_PX = 120

interface TrackedSwap {
  container: Element
  applied: AppliedSwap
}

export class DOMBatcher {
  private pending: Array<() => void> = []
  private scheduled = false

  enqueue(task: () => void): void {
    this.pending.push(task)
    if (!this.scheduled) {
      this.scheduled = true
      const schedule = globalThis.requestAnimationFrame ?? ((cb: () => void) => setTimeout(cb, 0))
      schedule(() => this.flush())
    }
  }

  flush(): void {
    this.scheduled = false
    const tasks = this.pending
    this.pending = []
    for (const task of tasks) {
      task()
    }
  }

  clear(): void {
    this.pending = []
    this.scheduled = false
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
  private committedAnchors = new WeakSet<Node>()
  private containerAnchors = new WeakMap<Element, Set<ChildNode>>()
  private containerWrappers = new WeakMap<Element, Set<HTMLElement>>()
  private readonly batcher = new DOMBatcher()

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

  commitBilingual(options: {
    unit: TranslationUnit
    translatedText: string
    payload: ExtractedUnitPayload
    styleCache: StyleCache
  }): boolean {
    const { unit, translatedText, payload, styleCache } = options
    if (!unit.container.isConnected) return false
    if (
      this.committedAnchors.has(unit.anchorNode) ||
      hasAttachedBilingualWrapper(unit.anchorNode, unit.container)
    ) {
      return false
    }
    this.committedAnchors.add(unit.anchorNode)
    let anchors = this.containerAnchors.get(unit.container)
    if (!anchors) {
      anchors = new Set()
      this.containerAnchors.set(unit.container, anchors)
    }
    anchors.add(unit.anchorNode)

    const restoreOutcome = restoreInlineAtoms(translatedText, payload)
    const clampStatus = this.clampManager.inspectAndUnlock(unit.container, {
      compactLineHeightPadding: !unit.isInlineContainer,
    })
    const shouldRenderInline = unit.isInlineContainer || clampStatus.kind === "unreleasable"
    const floatWrap = !shouldRenderInline && this.hasLargeSiblingFloat(unit.container, styleCache)

    this.batcher.enqueue(() => {
      if (!unit.container.isConnected || !this.committedAnchors.has(unit.anchorNode)) return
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
      if (anchor.isConnected && anchor.parentNode) {
        anchor.parentNode.insertBefore(wrapper, anchor.nextSibling)
      } else {
        unit.container.appendChild(wrapper)
      }
      if (clampStatus.kind !== "unreleasable") {
        this.clampManager.unlockOverflowAfterRender(wrapper.parentElement ?? unit.container)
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
  }): { usedFallbackBilingual: boolean } {
    const res = options.apply()
    if (res.ok) {
      this.appliedSwaps.push({ container: options.unit.container, applied: res.applied })
      options.unit.container.setAttribute(TRANSLATED_ATTR, "1")
      this.markedContainers.add(options.unit.container)
      return { usedFallbackBilingual: false }
    }

    // Normalize swap HTML back into plain text / placeholders before bilingual fallback
    const fallback = extractFallbackBilingualInput(
      options.translatedFallbackText,
      options.fallbackPayload,
    )
    this.commitBilingual({
      unit: options.unit,
      translatedText: fallback.text,
      payload: fallback.payload,
      styleCache: options.styleCache,
    })
    return { usedFallbackBilingual: true }
  }

  private isSwapInContainer(entry: TrackedSwap, container: Element): boolean {
    return (
      entry.container === container ||
      container.contains(entry.container) ||
      entry.applied.slots.some((slot) => container.contains(slot.textNode))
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

  clearContainer(container: Element): void {
    const trackedWrappers = this.containerWrappers.get(container)
    if (trackedWrappers) {
      for (const wrapper of trackedWrappers) {
        wrapper.remove()
        this.wrappers.delete(wrapper)
      }
      this.containerWrappers.delete(container)
    }

    for (const wrapper of Array.from(this.wrappers)) {
      if (container.contains(wrapper)) {
        wrapper.remove()
        this.wrappers.delete(wrapper)
      }
    }

    for (const orphanWrapper of Array.from(container.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`))) {
      orphanWrapper.remove()
    }

    const anchors = this.containerAnchors.get(container)
    if (anchors) {
      for (const anchor of anchors) {
        this.committedAnchors.delete(anchor)
      }
      this.containerAnchors.delete(container)
    }

    for (let i = this.appliedSwaps.length - 1; i >= 0; i -= 1) {
      const entry = this.appliedSwaps[i]!
      if (this.isSwapInContainer(entry, container)) {
        restoreSwapPlan(entry.applied)
        this.appliedSwaps.splice(i, 1)
      }
    }

    container.removeAttribute(TRANSLATED_ATTR)
    this.markedContainers.delete(container)
  }

  revertAll(_mode?: DisplayMode): void {
    this.batcher.clear()

    for (const wrapper of this.wrappers) {
      wrapper.remove()
    }
    this.wrappers.clear()

    for (let i = this.appliedSwaps.length - 1; i >= 0; i -= 1) {
      restoreSwapPlan(this.appliedSwaps[i]!.applied)
    }
    this.appliedSwaps.length = 0

    this.clampManager.restoreAll()

    for (const el of this.markedContainers) {
      el.removeAttribute(TRANSLATED_ATTR)
    }
    this.markedContainers.clear()
    this.committedAnchors = new WeakSet<Node>()
    this.containerAnchors = new WeakMap<Element, Set<ChildNode>>()
    this.containerWrappers = new WeakMap<Element, Set<HTMLElement>>()
  }
}
