import type { DisplayMode } from "@/shared/schema"
import { restoreInlineAtoms, type ExtractedUnitPayload } from "./atoms"
import { ClampManager } from "./clamp"
import { BILINGUAL_WRAPPER_CLASS, TRANSLATED_ATTR, type StyleCache } from "./filter"
import { applySwapPlan, restoreSwapPlan, type AppliedSwap } from "./swap"
import type { TranslationUnit } from "./traversal"

const FLOAT_WRAP_ATTR = "data-st-float-wrap"
const LARGE_FLOAT_MIN_PX = 120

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
  private readonly appliedSwaps: AppliedSwap[] = []
  private readonly clampManager = new ClampManager()
  private readonly markedContainers = new Set<Element>()
  private committedAnchors = new WeakSet<Node>()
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

    const restoreOutcome = restoreInlineAtoms(translatedText, payload)
    const clampStatus = this.clampManager.inspectAndUnlock(unit.container)
    const shouldRenderInline = unit.isInlineContainer || clampStatus.kind === "unreleasable"
    const floatWrap = !shouldRenderInline && this.hasLargeSiblingFloat(unit.container, styleCache)

    this.batcher.enqueue(() => {
      if (!unit.container.isConnected) return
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

      this.wrappers.add(wrapper)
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
      this.appliedSwaps.push(res.applied)
      options.unit.container.setAttribute(TRANSLATED_ATTR, "1")
      this.markedContainers.add(options.unit.container)
      return { usedFallbackBilingual: false }
    }

    // Fall back safely to bilingual wrapper if strict slot swap verification rejects output
    this.commitBilingual({
      unit: options.unit,
      translatedText: options.translatedFallbackText,
      payload: options.fallbackPayload,
      styleCache: options.styleCache,
    })
    return { usedFallbackBilingual: true }
  }

  revertAll(_mode?: DisplayMode): void {
    this.batcher.clear()

    for (const wrapper of this.wrappers) {
      wrapper.remove()
    }
    this.wrappers.clear()

    for (let i = this.appliedSwaps.length - 1; i >= 0; i -= 1) {
      restoreSwapPlan(this.appliedSwaps[i]!)
    }
    this.appliedSwaps.length = 0

    this.clampManager.restoreAll()

    for (const el of this.markedContainers) {
      el.removeAttribute(TRANSLATED_ATTR)
    }
    this.markedContainers.clear()
    this.committedAnchors = new WeakSet<Node>()
  }
}
