import type { SkipRules } from "@/shared/schema"
import {
  buildStructuralSkipSet,
  createStyleCache,
  evaluateElement,
  findHiddenAncestor,
  isInlineAtomElement,
  isNonTranslatableText,
  type StyleCache,
} from "./filter"

export type UnitNode = Text | Element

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
  const structuralSkips = buildStructuralSkipSet(options.root)
  const units: TranslationUnit[] = []
  const hiddenCandidates: Element[] = []
  let sliceStart = performance.now()

  const walkBlockContainer = async (
    container: Element,
    preserveLineBreaks: boolean,
    preferInlineWrapper: boolean,
  ): Promise<void> => {
    if (options.shouldAbort?.()) return
    if (structuralSkips.has(container)) return

    if (performance.now() - sliceStart >= CHUNK_BUDGET_MS) {
      await yieldToMainThread()
      sliceStart = performance.now()
      if (options.shouldAbort?.()) return
    }

    let currentRun: UnitNode[] = []

    const flushRun = () => {
      if (currentRun.length === 0) return
      const run = currentRun
      currentRun = []
      const combinedText = run.map((n) => n.textContent ?? "").join("")
      if (isNonTranslatableText(combinedText)) return
      const first = run[0]
      if (!first) return
      let resolvedAnchor: ChildNode = run[run.length - 1] ?? first
      // Ignore trailing whitespace-only Text nodes (e.g. indentation between flex siblings) when picking the insertion anchor
      for (let i = run.length - 1; i >= 0; i -= 1) {
        const candidate = run[i]!
        if (candidate.nodeType !== 3 || (candidate.textContent ?? "").trim().length > 0) {
          resolvedAnchor = candidate
          break
        }
      }
      // Keep the anchor at direct-child level of `container` so bilingual wrappers are not buried inside <a>/<strong>,
      // except preserve a direct-child `<span>` flex item in inline containers so justify-between header layouts stay intact.
      while (
        resolvedAnchor.parentElement &&
        resolvedAnchor.parentElement !== container &&
        container.contains(resolvedAnchor.parentElement)
      ) {
        if (
          preferInlineWrapper &&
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
        isInlineContainer: preferInlineWrapper,
        preserveLineBreaks,
        anchorNode: resolvedAnchor,
      })
    }

    const inspectChildren = async (parent: Element): Promise<void> => {
      for (const child of Array.from(parent.childNodes)) {
        if (options.shouldAbort?.()) return
        if (claimedNodes.has(child)) {
          flushRun()
          continue
        }
        if (child.nodeType === 3 /* TEXT_NODE */) {
          const textNode = child as Text
          if ((textNode.textContent ?? "").trim().length > 0 || currentRun.length > 0) {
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
          if (isInlineAtomElement(childEl, options.rules)) {
            currentRun.push(childEl)
          } else {
            flushRun()
          }
          continue
        }

        if (decision.isBlock) {
          flushRun()
          await walkBlockContainer(
            childEl,
            decision.preserveWhitespace,
            decision.preferInlineWrapper,
          )
        } else if (isInlineAtomElement(childEl, options.rules)) {
          currentRun.push(childEl)
        } else {
          // Inline element (a, span, strong, em): inspect inside so inline block splits still work
          await inspectChildren(childEl)
        }
      }
    }

    await inspectChildren(container)
    flushRun()

    // Traverse open Shadow DOM roots inside the element if present
    if (container.shadowRoot) {
      for (const shadowChild of Array.from(container.shadowRoot.children)) {
        const shadowDecision = evaluateElement(shadowChild, options.rules, styleCache)
        if (shadowDecision.kind === "allow") {
          await walkBlockContainer(
            shadowChild,
            shadowDecision.preserveWhitespace,
            shadowDecision.preferInlineWrapper,
          )
        } else if (shadowDecision.kind === "skip-hidden") {
          hiddenCandidates.push(shadowChild)
        }
      }
    }
  }

  const rootDecision = evaluateElement(options.root, options.rules, styleCache)
  if (rootDecision.kind === "allow") {
    if (findHiddenAncestor(options.root, styleCache)) {
      hiddenCandidates.push(options.root)
    } else {
      await walkBlockContainer(
        options.root,
        rootDecision.preserveWhitespace,
        rootDecision.preferInlineWrapper,
      )
    }
  } else if (rootDecision.kind === "skip-hidden") {
    hiddenCandidates.push(options.root)
  }

  return { units, hiddenCandidates }
}
