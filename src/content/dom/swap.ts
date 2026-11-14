import type { SkipRules } from "@/shared/schema"
import type { ExtractedUnitPayload } from "./atoms"
import { isInlineAtomElement } from "./filter"
import type { TranslationUnit } from "./traversal"

export interface SwapSlot {
  index: number
  textNode: Text
  originalValue: string
}

export interface SwapPlan {
  unitId: string
  slots: SwapSlot[]
  requestText: string
  format: "html" | "text"
}

export type AppliedSwap = {
  slots: SwapSlot[]
}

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
export function buildSwapPlan(unit: TranslationUnit, rules: SkipRules): SwapPlan {
  const slots: SwapSlot[] = []
  let hasAtoms = false
  let htmlParts: string[] = []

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
      htmlParts.push(`<span data-st-s="${idx}">${escapeHtml(value)}</span>`)
      return
    }
    if (node.nodeType !== 1 /* ELEMENT_NODE */) return
    const el = node as Element
    if (isInlineAtomElement(el, rules)) {
      hasAtoms = true
      const rawAtom = (el.textContent ?? "").trim()
      htmlParts.push(`<code translate="no" data-st-a="1">${escapeHtml(rawAtom)}</code>`)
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
  if (slots.length === 1 && !hasAtoms) {
    return {
      unitId: unit.id,
      slots,
      requestText: slots[0]!.originalValue,
      format: "text",
    }
  }

  return {
    unitId: unit.id,
    slots,
    requestText: htmlParts.join(""),
    format: "html",
  }
}

export type SwapApplyResult =
  | { ok: true; applied: AppliedSwap }
  | { ok: false; reason: string }

/**
 * Parses engine HTML output in an inert document (`DOMParser`), rejects missing/duplicate
 * slot indices or collapsed translations (`Cqe`-style sanity check), strips hallucinated tags,
 * and writes only `Text.nodeValue` mutations.
 */
export function applySwapPlan(plan: SwapPlan, translatedOutput: string): SwapApplyResult {
  if (plan.slots.length === 0) {
    return { ok: false, reason: "empty-swap-plan" }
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

  // Strip non-allowlisted hallucinated tags while preserving text content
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
    mapped.set(idx, node.textContent ?? "")
  }

  if (mapped.size !== plan.slots.length) {
    return {
      ok: false,
      reason: `slot-count-mismatch:expected=${plan.slots.length}:got=${mapped.size}`,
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
    return { text: rawOutput, payload }
  }

  const doc = new DOMParser().parseFromString(`<div>${rawOutput}</div>`, "text/html")
  const container = doc.body.firstElementChild
  if (!container) {
    return { text: rawOutput, payload: { ...payload, atoms: [] } }
  }

  const atomNodes = Array.from(container.querySelectorAll("[data-st-a]"))
  if (payload.atoms.length > 0 && atomNodes.length === payload.atoms.length) {
    atomNodes.forEach((node, index) => {
      node.replaceWith(doc.createTextNode(`{{${payload.baseIndex + index}}}`))
    })
    return { text: (container.textContent ?? "").trim(), payload }
  }

  // Strip tags and clear atoms on mismatch so raw markup or dangling {{n}} tokens never render
  return {
    text: (container.textContent ?? "").trim(),
    payload: { ...payload, atoms: [] },
  }
}
