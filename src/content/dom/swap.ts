import type { SkipRules } from "@/shared/schema"
import { isRenderableAtom, sanitizeAtomClone, type ExtractedUnitPayload } from "./atoms"
import {
  isInlineAtomElement,
  isShadowIncludingInclusiveDescendant,
  type StyleCache,
} from "./filter"
import type { TranslationUnit } from "./traversal"

export interface SwapSlot {
  index: number
  textNode: Text
  originalValue: string
}

export type SwapSequenceToken =
  | { kind: "slot"; index: number }
  | { kind: "atom"; index: number }

export interface SwapPlan {
  unitId: string
  slots: SwapSlot[]
  container?: Element
  wasConnected?: boolean
  atomCount?: number
  expectedSequence?: readonly SwapSequenceToken[]
  requestText: string
  format: "html" | "text"
}

export type AppliedSwap = {
  slots: SwapSlot[]
}

const NON_PROSE_DROP_SELECTOR = "script, style, noscript, template, iframe, object, embed"

const ALLOWED_INLINE_TAGS = new Set([
  "SPAN",
  "A",
  "STRONG",
  "EM",
  "B",
  "I",
  "U",
  "SUB",
  "SUP",
  "RUBY",
  "RT",
  "RP",
  "CODE",
])

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

/**
 * Extracts a positional `SwapPlan` covering every editable leaf `Text` node
 * in `unit.nodes` (skipping text inside non-translatable `InlineAtom` subtrees)
 * so event listeners, links, and React/Vue component state stay intact.
 */
export function buildSwapPlan(
  unit: TranslationUnit,
  rules: SkipRules,
  styleCache?: StyleCache,
): SwapPlan {
  const slots: SwapSlot[] = []
  const expectedSequence: SwapSequenceToken[] = []
  let atomCount = 0
  const htmlParts: string[] = []

  const collect = (node: Node): void => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      const textNode = node as Text
      const value = textNode.nodeValue ?? ""
      if (value.trim().length === 0) {
        htmlParts.push(escapeHtml(value))
        return
      }
      const idx = slots.length
      slots.push({ index: idx, textNode, originalValue: value })
      expectedSequence.push({ kind: "slot", index: idx })
      htmlParts.push(`<span data-st-s="${idx}">${escapeHtml(value)}</span>`)
      return
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) return
    const el = node as Element
    if (isInlineAtomElement(el, rules, styleCache)) {
      if (!isRenderableAtom(el)) return
      atomCount += 1
      expectedSequence.push({ kind: "atom", index: atomCount })
      const rawAtom = (sanitizeAtomClone(el).textContent ?? "").trim()
      htmlParts.push(`<code translate="no" data-st-a="${atomCount}">${escapeHtml(rawAtom)}</code>`)
      return
    }
    for (const child of Array.from(el.childNodes)) {
      collect(child)
    }
  }

  for (const node of unit.nodes) {
    collect(node)
  }

  // Fast plain-text path when a paragraph has a single text node and no inline atoms
  if (slots.length === 1 && atomCount === 0) {
    return {
      unitId: unit.id,
      slots,
      container: unit.container,
      wasConnected: unit.container.isConnected,
      atomCount: 0,
      expectedSequence,
      requestText: slots[0]!.originalValue,
      format: "text",
    }
  }

  return {
    unitId: unit.id,
    slots,
    container: unit.container,
    wasConnected: unit.container.isConnected,
    atomCount,
    expectedSequence,
    requestText: htmlParts.join(""),
    format: "html",
  }
}

export type SwapApplyResult =
  | { ok: true; applied: AppliedSwap }
  | { ok: false; reason: string }

function hasStaleSwapSlots(plan: SwapPlan): boolean {
  const checkConnected = plan.wasConnected ?? plan.container === undefined
  for (const slot of plan.slots) {
    if (slot.textNode.nodeValue !== slot.originalValue) return true
    if (checkConnected && !slot.textNode.isConnected) return true
    if (
      plan.container &&
      !isShadowIncludingInclusiveDescendant(plan.container, slot.textNode)
    ) {
      return true
    }
  }
  return false
}

/**
 * Parses engine HTML output in an inert document (`DOMParser`), rejects missing/duplicate
 * slot indices or collapsed translations (`Cqe`-style sanity check), strips hallucinated tags,
 * and writes only `Text.nodeValue` mutations.
 */
export function applySwapPlan(plan: SwapPlan, translatedOutput: string): SwapApplyResult {
  if (plan.slots.length === 0) {
    return { ok: false, reason: "empty-swap-plan" }
  }

  if (hasStaleSwapSlots(plan)) {
    return { ok: false, reason: "stale-slot" }
  }

  if (plan.format === "text" && plan.slots.length === 1) {
    const slot = plan.slots[0]!
    slot.textNode.nodeValue = preserveLeadingTrailingSpace(slot.originalValue, translatedOutput)
    return { ok: true, applied: { slots: plan.slots } }
  }

  if (typeof DOMParser === "undefined") {
    return { ok: false, reason: "missing-dom-parser" }
  }

  const parser = new DOMParser()
  const doc = parser.parseFromString(`<div>${translatedOutput}</div>`, "text/html")
  const container = doc.body.firstElementChild
  if (!container) {
    return { ok: false, reason: "malformed-html-output" }
  }

  // Remove non-prose executable/style blocks completely, then unwrap other hallucinated inline tags
  for (const drop of Array.from(container.querySelectorAll(NON_PROSE_DROP_SELECTOR))) {
    drop.remove()
  }
  for (const el of Array.from(container.querySelectorAll("*"))) {
    if (el.hasAttribute("data-st-s") || el.hasAttribute("data-st-a")) continue
    if (!ALLOWED_INLINE_TAGS.has(el.tagName)) {
      const parent = el.parentNode
      if (parent) {
        while (el.firstChild) parent.insertBefore(el.firstChild, el)
        el.remove()
      }
    }
  }

  const slotNodes = Array.from(container.querySelectorAll("[data-st-s]"))
  const mapped = new Map<number, string>()
  const slotOrder: number[] = []

  for (const node of slotNodes) {
    const rawIdx = node.getAttribute("data-st-s")
    if (rawIdx === null) continue
    const idx = Number.parseInt(rawIdx, 10)
    if (!Number.isFinite(idx) || idx < 0 || idx >= plan.slots.length) {
      return { ok: false, reason: `unknown-slot-index:${rawIdx}` }
    }
    if (mapped.has(idx)) {
      return { ok: false, reason: `duplicate-slot-index:${idx}` }
    }
    slotOrder.push(idx)
    mapped.set(idx, node.textContent ?? "")
  }

  if (mapped.size !== plan.slots.length) {
    return {
      ok: false,
      reason: `slot-count-mismatch:expected=${plan.slots.length}:got=${mapped.size}`,
    }
  }

  // Positional inversion & stray prose guard: slots and atoms must stay in monotonic DOM order
  for (let i = 0; i < slotOrder.length; i += 1) {
    if (slotOrder[i] !== i) {
      return { ok: false, reason: "reordered-slots" }
    }
  }

  const encounteredSequence: SwapSequenceToken[] = []
  let hasStrayOutsideText = false

  const inspectDomOrder = (node: Node, insideMarker: boolean): void => {
    if (hasStrayOutsideText) return
    if (node.nodeType === 3) {
      if (!insideMarker && (node.nodeValue ?? "").trim().length > 0) {
        hasStrayOutsideText = true
      }
      return
    }
    if (node.nodeType !== 1) return
    const el = node as Element
    if (el.hasAttribute("data-st-s")) {
      const idx = Number.parseInt(el.getAttribute("data-st-s") ?? "-1", 10)
      encounteredSequence.push({ kind: "slot", index: idx })
      return
    }
    if (el.hasAttribute("data-st-a")) {
      const idx = Number.parseInt(el.getAttribute("data-st-a") ?? "-1", 10)
      encounteredSequence.push({ kind: "atom", index: idx })
      return
    }
    for (const child of Array.from(el.childNodes)) {
      inspectDomOrder(child, insideMarker)
    }
  }

  for (const child of Array.from(container.childNodes)) {
    inspectDomOrder(child, false)
  }

  if (hasStrayOutsideText) {
    return { ok: false, reason: "reordered-slots" }
  }

  if (plan.expectedSequence) {
    if (encounteredSequence.length !== plan.expectedSequence.length) {
      return { ok: false, reason: "reordered-slots" }
    }
    for (let i = 0; i < plan.expectedSequence.length; i += 1) {
      const exp = plan.expectedSequence[i]!
      const got = encounteredSequence[i]!
      if (exp.kind !== got.kind || exp.index !== got.index) {
        return { ok: false, reason: "reordered-slots" }
      }
    }
  }

  // Sanity guard: reject severe collapse where multi-word slots turned empty while others absorbed them
  for (const slot of plan.slots) {
    const trans = (mapped.get(slot.index) ?? "").trim()
    if (slot.originalValue.trim().length >= 15 && trans.length === 0) {
      return { ok: false, reason: `collapsed-slot:${slot.index}` }
    }
  }

  for (const slot of plan.slots) {
    const nextText = mapped.get(slot.index) ?? slot.originalValue
    slot.textNode.nodeValue = preserveLeadingTrailingSpace(slot.originalValue, nextText)
  }

  return { ok: true, applied: { slots: plan.slots } }
}

export function restoreSwapPlan(applied: AppliedSwap): void {
  for (const slot of applied.slots) {
    if (slot.textNode.nodeValue !== slot.originalValue) {
      slot.textNode.nodeValue = slot.originalValue
    }
  }
}

function preserveLeadingTrailingSpace(source: string, translated: string): string {
  const lead = /^\s*/.exec(source)?.[0] ?? ""
  const trail = /\s*$/.exec(source)?.[0] ?? ""
  return `${lead}${translated.trim()}${trail}`
}

/**
 * Converts swap-mode HTML (`<span data-st-s>` / `<code data-st-a>`) back into
 * plain text with `{{n}}` placeholders before falling back to bilingual rendering.
 */
export function extractFallbackBilingualInput(
  rawOutput: string,
  payload: ExtractedUnitPayload,
): { text: string; payload: ExtractedUnitPayload } {
  if (typeof DOMParser === "undefined" || !/<\/?[a-z]/i.test(rawOutput)) {
    return { text: rawOutput.trim(), payload: { ...payload, atoms: [] } }
  }

  const doc = new DOMParser().parseFromString(`<div>${rawOutput}</div>`, "text/html")
  const container = doc.body.firstElementChild
  if (!container) {
    return { text: rawOutput, payload: { ...payload, atoms: [] } }
  }

  for (const drop of Array.from(container.querySelectorAll(NON_PROSE_DROP_SELECTOR))) {
    drop.remove()
  }

  const atomNodes = Array.from(container.querySelectorAll("[data-st-a]"))
  if (payload.atoms.length > 0 && atomNodes.length === payload.atoms.length) {
    const parsedOneBased = atomNodes.map((node) =>
      Number.parseInt(node.getAttribute("data-st-a") ?? "-1", 10),
    )
    const uniqueIndices = new Set(parsedOneBased)
    const hasValidOneBasedPermutation =
      uniqueIndices.size === payload.atoms.length &&
      parsedOneBased.every((idx) => Number.isFinite(idx) && idx >= 1 && idx <= payload.atoms.length)

    atomNodes.forEach((node, index) => {
      const offset = hasValidOneBasedPermutation ? parsedOneBased[index]! - 1 : index
      node.replaceWith(doc.createTextNode(`{{${payload.baseIndex + offset}}}`))
    })
    return { text: (container.textContent ?? "").trim(), payload }
  }

  // Strip tags and clear atoms on mismatch so raw markup or dangling {{n}} tokens never render
  return {
    text: (container.textContent ?? "").trim(),
    payload: { ...payload, atoms: [] },
  }
}
