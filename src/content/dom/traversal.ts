import type { SkipRules } from "@/shared/schema"
import {
  buildStructuralSkipSet,
  createStyleCache,
  evaluateElement,
  findHiddenAncestor,
  hasSignificantFontScale,
  hasTextLetters,
  isInlineAtomElement,
  isNonTranslatableText,
  isStandaloneNumericBadge,
  isWithinExcludedSubtree,
  type ElementFilterDecision,
  type StyleCache,
} from "./filter"

export type UnitNode = Text | Element

type AllowDecision = Extract<ElementFilterDecision, { kind: "allow" }>

interface WalkContainerOptions {
  preserveLineBreaks: boolean
  preferInlineWrapper: boolean
  isHorizontalFlex: boolean
}

const PROSE_COUNTER_EXEMPT_TAGS = new Set(["P", "BLOCKQUOTE", "FIGCAPTION"])

function toWalkOptions(decision: AllowDecision): WalkContainerOptions {
  return {
    preserveLineBreaks: decision.preserveWhitespace,
    preferInlineWrapper: decision.preferInlineWrapper,
    isHorizontalFlex: decision.isHorizontalFlex,
  }
}

export interface TranslationUnit {
  id: string
  container: Element
  nodes: [UnitNode, ...UnitNode[]]
  isInlineContainer: boolean
  preserveLineBreaks: boolean
  anchorNode: ChildNode
}

export interface TraversalResult {
  units: TranslationUnit[]
  hiddenCandidates: Element[]
}

const CHUNK_BUDGET_MS = 12

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

let unitSeq = 0
function nextUnitId(): string {
  unitSeq += 1
  return `st-u-${unitSeq}`
}

function hasDirectProseText(el: Element): boolean {
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3 && (child.textContent ?? "").trim().length > 0) {
      return true
    }
  }
  return false
}

/**
 * Walks an element subtree without cloning the document or reading layout rects,
 * grouping contiguous inline nodes into logical `TranslationUnit` paragraphs and
 * collecting hidden candidates for lazy re-translation on reveal.
 */
export async function collectTranslationUnits(options: {
  root: Element
  rules: SkipRules
  styleCache?: StyleCache
  claimedNodes?: WeakSet<Node>
  shouldAbort?: () => boolean
}): Promise<TraversalResult> {
  const styleCache = options.styleCache ?? createStyleCache()
  const claimedNodes = options.claimedNodes ?? new WeakSet<Node>()
  const units: TranslationUnit[] = []
  const hiddenCandidates: Element[] = []
  if (isWithinExcludedSubtree(options.root, options.rules)) {
    return { units, hiddenCandidates }
  }
  const structuralSkips = buildStructuralSkipSet(options.root)
  const visitedShadowRoots = new WeakSet<ShadowRoot>()
  let sliceStart = performance.now()

  const traverseOpenShadowRoot = async (host: Element): Promise<void> => {
    const shadow = host.shadowRoot
    if (!shadow || visitedShadowRoots.has(shadow)) return
    visitedShadowRoots.add(shadow)
    for (const shadowChild of Array.from(shadow.children)) {
      if (options.shouldAbort?.()) return
      const shadowDecision = evaluateElement(shadowChild, options.rules, styleCache)
      if (shadowDecision.kind === "allow") {
        await walkBlockContainer(shadowChild, toWalkOptions(shadowDecision))
      } else if (shadowDecision.kind === "skip-hidden") {
        hiddenCandidates.push(shadowChild)
      }
    }
  }

  const walkBlockContainer = async (
    container: Element,
    walkOpts: WalkContainerOptions,
  ): Promise<void> => {
    if (options.shouldAbort?.()) return
    if (structuralSkips.has(container)) return

    if (performance.now() - sliceStart >= CHUNK_BUDGET_MS) {
      await yieldToMainThread()
      sliceStart = performance.now()
      if (options.shouldAbort?.()) return
    }

    let currentRun: UnitNode[] = []
    let trailingCounterAnchor: Element | null = null

    const flushRun = () => {
      if (currentRun.length === 0) {
        trailingCounterAnchor = null
        return
      }
      const run = currentRun
      const counterAnchor = trailingCounterAnchor
      currentRun = []
      trailingCounterAnchor = null
      const combinedText = run.map((n) => n.textContent ?? "").join("")
      if (isNonTranslatableText(combinedText)) return
      const first = run[0]
      if (!first) return
      let resolvedAnchor: ChildNode = run[run.length - 1] ?? first
      // Stacked block wrappers mount after a skipped trailing count badge so "(88)" stays on Line 1;
      // inline wrappers mount right before the badge so counts stay at the trailing edge.
      if (!walkOpts.preferInlineWrapper && counterAnchor) {
        resolvedAnchor = counterAnchor
      } else {
        // Ignore trailing whitespace-only Text nodes (e.g. indentation between flex siblings) when picking the insertion anchor
        for (let i = run.length - 1; i >= 0; i -= 1) {
          const candidate = run[i]!
          if (candidate.nodeType !== 3 || (candidate.textContent ?? "").trim().length > 0) {
            resolvedAnchor = candidate
            break
          }
        }
      }
      // Keep the anchor at direct-child level of `container` so bilingual wrappers are not buried inside <a>/<strong>,
      // except preserve a direct-child `<span>` flex item in horizontal flex headers so justify-between layouts stay intact.
      while (
        resolvedAnchor.parentElement &&
        resolvedAnchor.parentElement !== container &&
        container.contains(resolvedAnchor.parentElement)
      ) {
        if (
          walkOpts.isHorizontalFlex &&
          resolvedAnchor.parentElement.parentElement === container &&
          resolvedAnchor.parentElement.tagName === "SPAN"
        ) {
          break
        }
        resolvedAnchor = resolvedAnchor.parentElement
      }
      units.push({
        id: nextUnitId(),
        container,
        nodes: [first, ...run.slice(1)],
        isInlineContainer: walkOpts.preferInlineWrapper,
        preserveLineBreaks: walkOpts.preserveLineBreaks,
        anchorNode: resolvedAnchor,
      })
    }

    const hasTrailingSegmentContent = (nodes: readonly ChildNode[], fromIndex: number): boolean => {
      for (let j = fromIndex + 1; j < nodes.length; j += 1) {
        const sib = nodes[j]!
        if (sib.nodeType === 3) {
          if ((sib.textContent ?? "").trim().length > 0) return true
          continue
        }
        if (sib.nodeType !== 1) continue
        const sibEl = sib as Element
        if (sibEl.tagName === "BR" || sibEl.tagName === "HR" || structuralSkips.has(sibEl)) {
          return false
        }
        const sibDecision = evaluateElement(sibEl, options.rules, styleCache)
        if (sibDecision.kind === "skip-hidden") continue
        if (sibDecision.kind === "skip-permanent") {
          return isInlineAtomElement(sibEl, options.rules, styleCache)
        }
        if (sibDecision.isBlock) return false
        if ((sibEl.textContent ?? "").trim().length > 0) return true
      }
      return false
    }

    const inspectChildren = async (
      parent: Element,
      outerHasTrailingInline = false,
    ): Promise<void> => {
      let directProseChecked = false
      let parentHasDirectProse = false
      let unboxedInlineCount = -1
      let soleUnboxedInlineChild: Element | null = null
      const parentStyle = styleCache.get(parent)

      const hasParentDirectProse = (): boolean => {
        if (!directProseChecked) {
          directProseChecked = true
          parentHasDirectProse = hasDirectProseText(parent)
        }
        return parentHasDirectProse
      }

      const hasOtherUnboxedInlineText = (excludeEl: Element): boolean => {
        if (unboxedInlineCount === -1) {
          unboxedInlineCount = 0
          for (const sib of Array.from(parent.children)) {
            if (structuralSkips.has(sib)) continue
            const sibDecision = evaluateElement(sib, options.rules, styleCache)
            if (sibDecision.kind !== "allow" || sibDecision.isBlock || sibDecision.isVisualBox) {
              continue
            }
            if (
              isInlineAtomElement(sib, options.rules, styleCache) ||
              (sib.textContent ?? "").trim().length > 0
            ) {
              unboxedInlineCount += 1
              soleUnboxedInlineChild = sib
              if (unboxedInlineCount >= 2) break
            }
          }
        }
        if (unboxedInlineCount === 0) return false
        if (unboxedInlineCount === 1) return soleUnboxedInlineChild !== excludeEl
        return true
      }

      const shouldIsolateInlineElement = (decision: AllowDecision, el: Element): boolean => {
        if (hasParentDirectProse()) return false
        if (decision.isVisualBox) {
          return decision.isInlineBox || decision.hasBorder || !hasOtherUnboxedInlineText(el)
        }
        if (decision.isHeading || decision.hasLayoutDisplacement) return true
        if (
          decision.isInlineBox &&
          (decision.isInteractiveTag || hasSignificantFontScale(decision.style, parentStyle))
        ) {
          return true
        }
        return (
          (decision.isInlineBox || hasSignificantFontScale(decision.style, parentStyle)) &&
          !hasOtherUnboxedInlineText(el)
        )
      }

      const childNodes = Array.from(parent.childNodes)
      for (let idx = 0; idx < childNodes.length; idx += 1) {
        const child = childNodes[idx]!
        if (options.shouldAbort?.()) return
        if (claimedNodes.has(child)) {
          flushRun()
          continue
        }
        if (child.nodeType === 3 /* TEXT_NODE */) {
          const textNode = child as Text
          const hasNonWhitespace = (textNode.textContent ?? "").trim().length > 0
          if (hasNonWhitespace) {
            currentRun.push(textNode)
            trailingCounterAnchor = null
          } else if (currentRun.length > 0 && !trailingCounterAnchor) {
            currentRun.push(textNode)
          }
          continue
        }

        if (child.nodeType !== 1 /* ELEMENT_NODE */) continue
        const childEl = child as Element

        if (childEl.tagName === "BR" || childEl.tagName === "HR") {
          flushRun()
          continue
        }

        if (structuralSkips.has(childEl)) {
          flushRun()
          continue
        }

        const decision = evaluateElement(childEl, options.rules, styleCache)
        if (decision.kind === "skip-hidden") {
          hiddenCandidates.push(childEl)
          continue
        }
        if (decision.kind === "skip-permanent") {
          if (isInlineAtomElement(childEl, options.rules, styleCache)) {
            currentRun.push(childEl)
            trailingCounterAnchor = null
          } else {
            flushRun()
          }
          continue
        }

        if (decision.isBlock) {
          flushRun()
          await walkBlockContainer(childEl, toWalkOptions(decision))
        } else if (isInlineAtomElement(childEl, options.rules, styleCache)) {
          currentRun.push(childEl)
          trailingCounterAnchor = null
        } else if (
          !PROSE_COUNTER_EXEMPT_TAGS.has(container.tagName) &&
          !outerHasTrailingInline &&
          currentRun.some((n) => hasTextLetters(n.textContent ?? "")) &&
          !hasTrailingSegmentContent(childNodes, idx) &&
          isStandaloneNumericBadge(childEl, decision.style, parentStyle)
        ) {
          trailingCounterAnchor = childEl
          continue
        } else if (shouldIsolateInlineElement(decision, childEl)) {
          // Keep pills, inline-box controls, and offset/scaled header tags in their own styled box
          flushRun()
          await walkBlockContainer(childEl, toWalkOptions(decision))
        } else {
          // Inline element (a, span, strong, em, custom web component): inspect light DOM and any open shadowRoot
          const nextOuterTrailing = outerHasTrailingInline || hasTrailingSegmentContent(childNodes, idx)
          await inspectChildren(childEl, nextOuterTrailing)
          if (childEl.shadowRoot) {
            flushRun()
            await traverseOpenShadowRoot(childEl)
          }
        }
      }
    }

    await inspectChildren(container)
    flushRun()

    // Traverse open Shadow DOM roots inside the element if present
    await traverseOpenShadowRoot(container)
  }

  const rootDecision = evaluateElement(options.root, options.rules, styleCache)
  if (rootDecision.kind === "allow") {
    if (findHiddenAncestor(options.root, styleCache)) {
      hiddenCandidates.push(options.root)
    } else {
      await walkBlockContainer(options.root, toWalkOptions(rootDecision))
    }
  } else if (rootDecision.kind === "skip-hidden") {
    hiddenCandidates.push(options.root)
  }

  return { units, hiddenCandidates }
}
