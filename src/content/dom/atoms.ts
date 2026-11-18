import type { SkipRules } from "@/shared/schema"
import { FORBIDDEN_INLINE_ATOM_TAGS, isInlineAtomElement, type StyleCache } from "./filter"
import type { UnitNode } from "./traversal"

// Object Replacement Character used only during single-pass extraction
const ATOM_SENTINEL = "\uFFFC"
const ATOM_SENTINEL_RE = /\uFFFC/g
const TOKEN_SCAN_RE = /\{\{(\d+)\}\}/g
const PROSE_LETTER_RE = /\p{L}/u

export interface ExtractedUnitPayload {
  filterText: string
  requestText: string
  atoms: Element[]
  baseIndex: number
  hasProse: boolean
}

export type AtomRestoreOutcome =
  | { ok: true; parts: Array<{ kind: "text"; value: string } | { kind: "atom"; element: Element }> }
  | { ok: false; reason: string; fallbackText: string }

function nextFreeAtomIndex(text: string): number {
  let max = -1
  TOKEN_SCAN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = TOKEN_SCAN_RE.exec(text)) !== null) {
    const idx = Number.parseInt(match[1] ?? "0", 10)
    if (Number.isFinite(idx) && idx > max) max = idx
  }
  return max + 1
}

export function isRenderableAtom(el: Element): boolean {
  return el.firstElementChild !== null || (el.textContent ?? "").trim() !== "" || el.tagName === "IMG"
}

export function extractInlineAtomPayload(
  nodes: readonly UnitNode[],
  rules: SkipRules,
  styleCache?: StyleCache,
): ExtractedUnitPayload {
  const atoms: Element[] = []

  const extractNode = (node: UnitNode): string => {
    if (node.nodeType === 3 /* TEXT_NODE */) {
      return node.textContent ?? ""
    }
    const el = node as Element
    if (isInlineAtomElement(el, rules, styleCache)) {
      if (!isRenderableAtom(el)) return ""
      atoms.push(el)
      return ATOM_SENTINEL
    }
    let out = ""
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 3 || child.nodeType === 1) {
        out += extractNode(child as UnitNode)
      }
    }
    return out
  }

  const raw = nodes.map(extractNode).join("")
  if (atoms.length === 0) {
    return {
      filterText: raw,
      requestText: raw,
      atoms: [],
      baseIndex: 0,
      hasProse: PROSE_LETTER_RE.test(raw),
    }
  }

  // Guard against pages whose raw text legitimately contains U+FFFC
  const sentinelCount = raw.split(ATOM_SENTINEL).length - 1
  if (sentinelCount !== atoms.length) {
    const plain = nodes.map((n) => n.textContent ?? "").join("")
    return {
      filterText: plain,
      requestText: plain,
      atoms: [],
      baseIndex: 0,
      hasProse: PROSE_LETTER_RE.test(plain),
    }
  }

  const filterText = raw.replace(ATOM_SENTINEL_RE, "")
  const baseIndex = nextFreeAtomIndex(filterText)
  let nextIdx = baseIndex
  const requestText = raw.replace(ATOM_SENTINEL_RE, () => `{{${nextIdx++}}}`)

  return {
    filterText,
    requestText,
    atoms,
    baseIndex,
    hasProse: PROSE_LETTER_RE.test(filterText),
  }
}

const URL_BEARING_ATTRS = new Set(["href", "xlink:href", "src", "action", "formaction"])
// eslint-disable-next-line no-control-regex
const ASCII_CONTROL_OR_SPACE_RE = /[\u0000-\u0020]+/g
const UNSAFE_URL_SCHEME_RE = /^(?:javascript:|vbscript:|data:text\/html)/i

const UNSAFE_ATOM_DESCENDANT_SELECTOR =
  "script, style, noscript, template, textarea, input, select, option, iframe, object, embed, canvas, video, audio, annotation, .katex-mathml"

export function sanitizeAtomClone(source: Element): Element {
  if (FORBIDDEN_INLINE_ATOM_TAGS.has(source.tagName.toUpperCase())) {
    const doc = source.ownerDocument ?? document
    return doc.createElement("span")
  }
  const clone = source.cloneNode(true) as Element
  for (const unsafe of Array.from(clone.querySelectorAll(UNSAFE_ATOM_DESCENDANT_SELECTOR))) {
    unsafe.remove()
  }
  for (const el of [clone, ...Array.from(clone.querySelectorAll("*"))]) {
    for (const attr of Array.from(el.attributes)) {
      const lower = attr.name.toLowerCase()
      if (lower === "id" || lower === "srcdoc" || lower.startsWith("on")) {
        el.removeAttribute(attr.name)
        continue
      }
      if (
        URL_BEARING_ATTRS.has(lower) &&
        UNSAFE_URL_SCHEME_RE.test(attr.value.replace(ASCII_CONTROL_OR_SPACE_RE, ""))
      ) {
        el.removeAttribute(attr.name)
      }
    }
  }
  return clone
}

/**
 * Validates that every generated `{{n}}` placeholder survives translation cleanly
 * with zero missing or duplicated slots before mounting clones into live DOM.
 */
export function restoreInlineAtoms(
  translatedText: string,
  payload: Pick<ExtractedUnitPayload, "atoms" | "baseIndex">,
): AtomRestoreOutcome {
  if (payload.atoms.length === 0) {
    return { ok: true, parts: [{ kind: "text", value: translatedText }] }
  }

  const expectedCount = payload.atoms.length
  const minIdx = payload.baseIndex
  const maxIdx = payload.baseIndex + expectedCount - 1
  const seen = new Set<number>()
  const parts: Array<{ kind: "text"; value: string } | { kind: "atom"; element: Element }> = []

  TOKEN_SCAN_RE.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null

  while ((match = TOKEN_SCAN_RE.exec(translatedText)) !== null) {
    const num = Number.parseInt(match[1] ?? "-1", 10)
    if (num < minIdx || num > maxIdx) continue

    if (seen.has(num)) {
      return {
        ok: false,
        reason: `duplicate-atom-token:{{${num}}}`,
        fallbackText: stripIssuedTokens(translatedText, minIdx, maxIdx),
      }
    }
    seen.add(num)

    if (match.index > cursor) {
      parts.push({ kind: "text", value: translatedText.slice(cursor, match.index) })
    }
    const atomEl = payload.atoms[num - minIdx]
    if (!atomEl) {
      return {
        ok: false,
        reason: `missing-atom-source:${num}`,
        fallbackText: stripIssuedTokens(translatedText, minIdx, maxIdx),
      }
    }
    parts.push({ kind: "atom", element: sanitizeAtomClone(atomEl) })
    cursor = match.index + match[0].length
  }

  if (seen.size !== expectedCount) {
    return {
      ok: false,
      reason: `missing-atom-token:expected=${expectedCount}:got=${seen.size}`,
      fallbackText: stripIssuedTokens(translatedText, minIdx, maxIdx),
    }
  }

  if (cursor < translatedText.length) {
    parts.push({ kind: "text", value: translatedText.slice(cursor) })
  }

  return { ok: true, parts }
}

function stripIssuedTokens(text: string, minIdx: number, maxIdx: number): string {
  return text.replace(TOKEN_SCAN_RE, (full, rawIdx: string) => {
    const idx = Number.parseInt(rawIdx, 10)
    return idx >= minIdx && idx <= maxIdx ? "" : full
  })
}
