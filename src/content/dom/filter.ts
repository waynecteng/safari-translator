import {
  DEFAULT_BLOCKED_HOST_SUFFIXES,
  resolveSupplementaryMainTargets,
} from "@/shared/config"
import type { SkipRules } from "@/shared/schema"

export const BILINGUAL_WRAPPER_CLASS = "st-bilingual-wrapper"
export const TRANSLATED_ATTR = "data-st-translated"
export const DYNAMIC_SKIP_ATTR = "data-st-dynamic-skip"

const HARD_SKIP_TAGS = new Set([
  "HEAD",
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "TEXTAREA",
  "INPUT",
  "SELECT",
  "OPTION",
  "SVG",
  "CANVAS",
  "VIDEO",
  "AUDIO",
  "MATH",
  "MJX-CONTAINER",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "BR",
  "HR",
  "WBR",
  "IMG",
  "PICTURE",
  "SOURCE",
  "MAP",
  "RELATIVE-TIME",
  "TIME-AGO",
])

export const BLOCK_DISPLAY_VALUES = new Set([
  "block",
  "flow-root",
  "list-item",
  "flex",
  "grid",
  "-webkit-box",
  "table",
  "table-row",
  "table-cell",
  "table-caption",
  "table-header-group",
  "table-footer-group",
  "table-row-group",
])

export const INLINE_BOX_DISPLAY_VALUES = new Set([
  "inline-block",
  "inline-flex",
  "inline-grid",
  "-webkit-inline-box",
])

const PRESERVE_WHITESPACE_VALUES = new Set(["pre", "pre-wrap", "pre-line", "break-spaces"])

const INTERACTIVE_INLINE_TAGS = new Set(["A", "BUTTON", "LABEL", "SUMMARY"])
const COMPACT_TRIGGER_MAX_CHARS = 28
const HEADING_OR_TOGGLE_ANCESTOR_SELECTOR = "h1, h2, h3, h4, h5, h6, [role='heading'], summary"
const DISCLOSURE_ATTRS = ["aria-expanded", "aria-controls", "data-toggle", "data-bs-toggle"] as const
const TRAILING_PAREN_COUNT_RE = /\(\s*\d[\d,.+\s]*\)$/
const LETTER_RE = /\p{L}/u
const BRACKETED_COUNTER_RE = /^[([【{]\s*\d[\d,.+\s]*[)\]】}]$/
const PURE_INTEGER_BADGE_RE = /^\d[\d,.+]*$/
const HORIZONTAL_DISPLACEMENT_PX = 12
const FONT_SCALE_UPPER_RATIO = 1.15
const FONT_SCALE_LOWER_RATIO = 0.85
const PURE_METRIC_RE =
  /^[+\-−]?\d+(?:[.,:/\s]\d+)*(?:\s*(?:%|px|em|rem|ms|s|m|h|d|kb|mb|gb|tb|k|m|b|x))?$/i
const HANDLE_OR_HANDLE_TIME_RE = /^@[A-Za-z0-9_.-]+(?:\s*[·•|]\s*\S+)?$/
const RELATIVE_TIME_RE = /^\d+\s*(?:s|sec|secs|m|min|mins|h|hr|hrs|d|day|days|w|wk|wks|mo|yr|yrs)(?:\s+ago)?$/i
const EMAIL_OR_URL_RE = /^(?:https?:\/\/\S+|[^\s@]+@[^\s@]+\.[^\s@]+)$/i
const DOTFILE_RE = /^\.[A-Za-z0-9_.-]+$/
const HOST_TOKEN_RE = /^(?:[a-z0-9-]+\.)+[a-z]{2,12}$/
const COMMIT_SHA_RE = /^(?=.*\d)(?=.*[a-f])[0-9a-f]{7,40}$/
const CODE_TOKEN_RE = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*){2,}$/
const CODE_PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/
const CODE_FILE_RE =
  /^(?:[a-z0-9_-]+|[A-Z0-9_-]+)\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|yml|yaml|toml|lock|css|scss|less|html|htm|py|go|rs|sh|zsh|bash|swift|kt|java|c|cpp|h|hpp|wasm)$/

export type ElementFilterDecision =
  | {
      kind: "allow"
      style: CSSStyleDeclaration
      isBlock: boolean
      isInlineBox: boolean
      isVisualBox: boolean
      hasBorder: boolean
      isHorizontalFlex: boolean
      isHeading: boolean
      isInteractiveTag: boolean
      hasLayoutDisplacement: boolean
      preserveWhitespace: boolean
      preferInlineWrapper: boolean
    }
  | { kind: "skip-hidden" }
  | { kind: "skip-permanent" }

export interface StyleCache {
  get(el: Element): CSSStyleDeclaration
}

function safeGetComputedStyle(el: Element): CSSStyleDeclaration | undefined {
  if (typeof globalThis.getComputedStyle !== "function") return undefined
  try {
    return globalThis.getComputedStyle(el)
  } catch {
    return undefined
  }
}

const FALLBACK_COMPUTED_STYLE = {
  display: "",
  visibility: "",
  opacity: "1",
  position: "",
  width: "",
  height: "",
  overflow: "",
  overflowX: "",
  overflowY: "",
  clip: "",
  fontFamily: "",
  fontSize: "",
  fontWeight: "",
  color: "",
  backgroundColor: "",
  backgroundImage: "",
  boxShadow: "",
  borderTopWidth: "",
  borderRightWidth: "",
  borderBottomWidth: "",
  borderLeftWidth: "",
  borderTopStyle: "",
  borderRightStyle: "",
  borderBottomStyle: "",
  borderLeftStyle: "",
  whiteSpace: "",
  flexDirection: "",
  float: "",
  transform: "",
  top: "",
  right: "",
  bottom: "",
  left: "",
  marginLeft: "",
  marginRight: "",
  paddingLeft: "",
  paddingRight: "",
  paddingTop: "",
  paddingBottom: "",
  maxHeight: "",
  lineHeight: "",
  textOverflow: "",
  getPropertyValue: () => "",
} as unknown as CSSStyleDeclaration

export function createStyleCache(): StyleCache {
  const map = new WeakMap<Element, CSSStyleDeclaration>()
  return {
    get(el: Element): CSSStyleDeclaration {
      let cached = map.get(el)
      if (!cached) {
        cached = safeGetComputedStyle(el) ?? FALLBACK_COMPUTED_STYLE
        map.set(el, cached)
      }
      return cached
    },
  }
}

export function getPageSkipReason(
  loc: { hostname: string; href: string },
  rules: SkipRules,
  win: { innerWidth: number; innerHeight: number; self?: unknown; top?: unknown } = globalThis,
): string | null {
  const host = loc.hostname.toLowerCase()
  if (
    !loc.href.startsWith("http://") &&
    !loc.href.startsWith("https://") &&
    !loc.href.startsWith("file://")
  ) {
    return "unsupported-protocol"
  }
  if (loc.href.includes("/cdn-cgi/challenge-platform/")) {
    return "challenge-page"
  }
  for (const suffix of DEFAULT_BLOCKED_HOST_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) {
      return `blocked-auth-host:${suffix}`
    }
  }
  for (const disabled of rules.disabledHosts) {
    const clean = disabled.trim().toLowerCase()
    if (clean && (host === clean || host.endsWith(`.${clean}`))) {
      return `user-disabled:${clean}`
    }
  }
  if (win.self !== win.top && (win.innerWidth <= 1 || win.innerHeight <= 1)) {
    return "hidden-tracking-iframe"
  }
  return null
}

function matchesAnySelector(el: Element, selectors: readonly string[]): boolean {
  for (const sel of selectors) {
    if (!sel) continue
    try {
      if (el.matches(sel)) return true
    } catch {
      // Ignore invalid user-configured selectors
    }
  }
  return false
}

const NON_INLINE_ATOM_TAGS = new Set([
  "HTML",
  "BODY",
  "MAIN",
  "ARTICLE",
  "SECTION",
  "ASIDE",
  "NAV",
  "HEADER",
  "FOOTER",
  "DIV",
  "P",
  "PRE",
  "BLOCKQUOTE",
  "UL",
  "OL",
  "LI",
  "DL",
  "DT",
  "DD",
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
  "TD",
  "TH",
  "CAPTION",
  "FORM",
  "FIELDSET",
  "DETAILS",
  "DIALOG",
  "FIGURE",
  "FIGCAPTION",
  "ADDRESS",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
])

export function getParentOrShadowHost(el: Element): Element | null {
  if (el.parentElement) return el.parentElement
  const root = typeof el.getRootNode === "function" ? el.getRootNode() : null
  if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot) {
    return root.host
  }
  return null
}

/**
 * Matches `traversal.ts` block-container boundaries (`BLOCK_DISPLAY_VALUES` or list/definition
 * items) so dynamic mutations inside nested block containers never bubble up to wipe an ancestor's
 * inline prose translation.
 */
export function isBlockBoundaryElement(el: Element, styleCache?: StyleCache): boolean {
  const tag = el.tagName.toUpperCase()
  if (tag === "LI" || tag === "DT" || tag === "DD") return true
  const style = styleCache ? styleCache.get(el) : safeGetComputedStyle(el)
  if (style && style.display !== "") {
    return BLOCK_DISPLAY_VALUES.has(style.display)
  }
  return NON_INLINE_ATOM_TAGS.has(tag)
}

/**
 * Returns true if `node` is `ancestor` itself or a descendant of `ancestor`
 * across both light DOM trees and ShadowRoot.host boundaries.
 */
export function isShadowIncludingInclusiveDescendant(ancestor: Element, node: Node): boolean {
  if (ancestor === node || ancestor.contains(node)) return true
  let cur: Element | null = node.nodeType === 1 ? (node as Element) : node.parentElement
  if (!cur) {
    const root = typeof node.getRootNode === "function" ? node.getRootNode() : null
    cur = typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot ? root.host : null
  }
  while (cur) {
    if (cur === ancestor || ancestor.contains(cur)) return true
    cur = getParentOrShadowHost(cur)
  }
  return false
}

export function queryAllShadowIncluding(root: Element, selector: string): Element[] {
  const results: Element[] = []
  const visitedShadows = new WeakSet<ShadowRoot>()
  const visit = (scope: Element | ShadowRoot): void => {
    for (const matched of Array.from(scope.querySelectorAll(selector))) {
      results.push(matched)
    }
    if (scope instanceof Element && scope.shadowRoot && !visitedShadows.has(scope.shadowRoot)) {
      visitedShadows.add(scope.shadowRoot)
      visit(scope.shadowRoot)
    }
    for (const el of Array.from(scope.querySelectorAll("*"))) {
      if (el.shadowRoot && !visitedShadows.has(el.shadowRoot)) {
        visitedShadows.add(el.shadowRoot)
        visit(el.shadowRoot)
      }
    }
  }
  visit(root)
  return results
}

export function isEditableElement(el: Element): boolean {
  if (el.ownerDocument?.designMode?.toLowerCase() === "on") return true
  if ((el as HTMLElement).isContentEditable === true) return true
  const raw = el.getAttribute("contenteditable")
  if (raw !== null) {
    const normalized = raw.trim().toLowerCase()
    if (normalized !== "false" && normalized !== "inherit") return true
  }
  return false
}

export const FORBIDDEN_INLINE_ATOM_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "TEXTAREA",
  "INPUT",
  "SELECT",
  "OPTION",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "CANVAS",
  "VIDEO",
  "AUDIO",
])

export function isInlineAtomElement(
  el: Element,
  rules: SkipRules,
  styleCache?: StyleCache,
): boolean {
  const tag = el.tagName.toUpperCase()
  if (NON_INLINE_ATOM_TAGS.has(tag) || FORBIDDEN_INLINE_ATOM_TAGS.has(tag)) return false
  if (tag === "MJX-CONTAINER" && el.getAttribute("display") === "true") return false
  if (!matchesAnySelector(el, rules.inlineAtomSelectors)) return false
  const style = styleCache ? styleCache.get(el) : safeGetComputedStyle(el)
  if (style && BLOCK_DISPLAY_VALUES.has(style.display)) return false
  return true
}

export function isNonTranslatableText(raw: string): boolean {
  const text = raw.trim()
  if (text.length === 0) return true
  if (!LETTER_RE.test(text)) return true
  if (PURE_METRIC_RE.test(text)) return true
  if (HANDLE_OR_HANDLE_TIME_RE.test(text)) return true
  if (RELATIVE_TIME_RE.test(text)) return true
  if (EMAIL_OR_URL_RE.test(text)) return true
  if (DOTFILE_RE.test(text)) return true
  if (HOST_TOKEN_RE.test(text)) return true
  if (COMMIT_SHA_RE.test(text)) return true
  if (CODE_TOKEN_RE.test(text)) return true
  if (CODE_PATH_RE.test(text)) return true
  if (CODE_FILE_RE.test(text)) return true
  return false
}

export function isStyleHidden(style: CSSStyleDeclaration): boolean {
  return (
    style.display === "none" ||
    style.visibility === "hidden" ||
    Number.parseFloat(style.opacity || "1") === 0
  )
}

/**
 * Walks ancestor elements up to `<html>` to detect CSS hiding such as `display: none`
 * on responsive wrappers whose descendants still compute `display: block`.
 */
export function findHiddenAncestor(el: Element, styleCache: StyleCache): Element | null {
  let current: Element | null = getParentOrShadowHost(el)
  while (current && current.tagName !== "HTML") {
    if (isStyleHidden(styleCache.get(current))) {
      return current
    }
    current = getParentOrShadowHost(current)
  }
  return null
}

function hasSideBorder(width: string, borderStyle: string): boolean {
  if (!borderStyle || borderStyle === "none" || borderStyle === "hidden") return false
  const px = Number.parseFloat(width)
  return Number.isFinite(px) && px > 0
}

function isTransparentColor(color: string): boolean {
  const clean = color.trim().toLowerCase()
  return (
    clean === "" ||
    clean === "transparent" ||
    clean === "rgba(0, 0, 0, 0)" ||
    /^rgba?\([^)]*\/\s*0(?:\.0+)?\)$/.test(clean)
  )
}

function hasBorderChrome(style: CSSStyleDeclaration): boolean {
  return (
    hasSideBorder(style.borderTopWidth, style.borderTopStyle) ||
    hasSideBorder(style.borderRightWidth, style.borderRightStyle) ||
    hasSideBorder(style.borderBottomWidth, style.borderBottomStyle) ||
    hasSideBorder(style.borderLeftWidth, style.borderLeftStyle)
  )
}

/**
 * Returns true when an element draws a visible box (border, fill, image, or shadow),
 * used to keep pill/chip translations inside the box instead of mounting after it.
 */
export function hasVisibleBoxChrome(style: CSSStyleDeclaration): boolean {
  if (hasBorderChrome(style)) return true
  if (!isTransparentColor(style.backgroundColor)) return true
  if (style.backgroundImage && style.backgroundImage !== "none") return true
  if (style.boxShadow && style.boxShadow !== "none") return true
  return false
}

export function hasTextLetters(text: string): boolean {
  return LETTER_RE.test(text)
}

function hasNonZeroOffset(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === "" || trimmed === "auto" || trimmed === "none") return false
  const parsed = Number.parseFloat(trimmed)
  return Number.isFinite(parsed) && parsed !== 0
}

function hasSignificantHorizontalSpacing(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === "" || trimmed === "auto" || trimmed === "none") return false
  const parsed = Number.parseFloat(trimmed)
  if (!Number.isFinite(parsed)) return false
  if (trimmed.endsWith("%")) return Math.abs(parsed) >= 5
  const px = trimmed.endsWith("rem") || trimmed.endsWith("em") ? parsed * 16 : parsed
  return Math.abs(px) >= HORIZONTAL_DISPLACEMENT_PX
}

function hasStandaloneInlineDisplacement(style: CSSStyleDeclaration): boolean {
  if (
    style.position !== "" &&
    style.position !== "static" &&
    (hasNonZeroOffset(style.top) ||
      hasNonZeroOffset(style.right) ||
      hasNonZeroOffset(style.bottom) ||
      hasNonZeroOffset(style.left))
  ) {
    return true
  }
  if (style.transform && style.transform !== "none") return true
  return (
    hasSignificantHorizontalSpacing(style.marginLeft) ||
    hasSignificantHorizontalSpacing(style.marginRight) ||
    hasSignificantHorizontalSpacing(style.paddingLeft) ||
    hasSignificantHorizontalSpacing(style.paddingRight)
  )
}

/**
 * Returns true when an inline child shifts font scale significantly relative to its parent container,
 * indicating a standalone heading or metric label rather than an inline phrase fragment.
 */
export function hasSignificantFontScale(
  childStyle: CSSStyleDeclaration,
  parentStyle: CSSStyleDeclaration,
): boolean {
  const childSize = Number.parseFloat(childStyle.fontSize)
  const parentSize = Number.parseFloat(parentStyle.fontSize)
  if (!Number.isFinite(childSize) || !Number.isFinite(parentSize) || childSize <= 0 || parentSize <= 0) {
    return false
  }
  const ratio = childSize / parentSize
  return ratio >= FONT_SCALE_UPPER_RATIO || ratio <= FONT_SCALE_LOWER_RATIO
}

/**
 * Detects trailing pure-numeric facet counters/badges like `(88)` or styled `<span>88</span>`
 * while keeping alphanumeric codes `(2IC)` and unstyled sentence numbers (`Windows 11`) intact.
 */
export function isStandaloneNumericBadge(
  el: Element,
  childStyle: CSSStyleDeclaration,
  parentStyle: CSSStyleDeclaration,
): boolean {
  const trimmed = (el.textContent ?? "").trim()
  if (trimmed.length === 0 || LETTER_RE.test(trimmed)) return false
  if (BRACKETED_COUNTER_RE.test(trimmed)) return true
  if (!PURE_INTEGER_BADGE_RE.test(trimmed)) return false
  return (
    hasVisibleBoxChrome(childStyle) ||
    (childStyle.color !== "" && parentStyle.color !== "" && childStyle.color !== parentStyle.color)
  )
}

function hasRepeatedRowWrapperSiblings(el: Element): boolean {
  const parent = el.parentElement
  const grandParent = parent?.parentElement
  if (!parent || !grandParent || parent.children.length !== 1) return false
  let matchingWrappers = 0
  for (const uncle of Array.from(grandParent.children)) {
    if (
      uncle.tagName === parent.tagName &&
      uncle.children.length === 1 &&
      uncle.children[0]?.tagName === el.tagName
    ) {
      matchingWrappers += 1
      if (matchingWrappers >= 2) return true
    }
  }
  return false
}

/**
 * Returns true for short uncounted unboxed block triggers/section toggles (e.g. accordion headings)
 * so they stay inline while unboxed facet rows, list items, and counted links stack below.
 */
function isCompactInlineBlockTrigger(
  el: Element,
  style: CSSStyleDeclaration,
  styleCache: StyleCache,
): boolean {
  if (el.closest("li, nav") !== null) return false
  const normalizedText = (el.textContent ?? "").replace(/\s+/g, " ").trim()
  if (normalizedText.length === 0 || normalizedText.length > COMPACT_TRIGGER_MAX_CHARS) {
    return false
  }
  if (TRAILING_PAREN_COUNT_RE.test(normalizedText)) return false
  for (const child of Array.from(el.children)) {
    if (isStandaloneNumericBadge(child, styleCache.get(child), style)) return false
  }
  if (
    el.closest(HEADING_OR_TOGGLE_ANCESTOR_SELECTOR) !== null ||
    DISCLOSURE_ATTRS.some((attr) => el.hasAttribute(attr))
  ) {
    return true
  }
  const parent = el.parentElement
  if (!parent) return false
  const sameTagSiblings = Array.from(parent.children).filter((child) => child.tagName === el.tagName)
  if (sameTagSiblings.length <= 1) {
    return !hasRepeatedRowWrapperSiblings(el)
  }
  const selfFontSize = Number.parseFloat(style.fontSize) || 0
  const selfFontWeight =
    Number.parseFloat(style.fontWeight) || (style.fontWeight === "bold" ? 700 : 400)
  return sameTagSiblings.some((sib) => {
    if (sib === el) return false
    const sibStyle = styleCache.get(sib)
    const sibSize = Number.parseFloat(sibStyle.fontSize) || 0
    const sibWeight =
      Number.parseFloat(sibStyle.fontWeight) || (sibStyle.fontWeight === "bold" ? 700 : 400)
    return (
      (selfFontSize > 0 && sibSize > 0 && selfFontSize >= sibSize + 1) ||
      (selfFontWeight >= 600 && selfFontWeight >= sibWeight + 100)
    )
  })
}

export function isElementHidden(el: Element, styleCache: StyleCache): boolean {
  return isStyleHidden(styleCache.get(el)) || findHiddenAncestor(el, styleCache) !== null
}

function isElementHardExcluded(el: Element, rules: SkipRules): boolean {
  const tag = el.tagName.toUpperCase()
  if (HARD_SKIP_TAGS.has(tag)) {
    return true
  }
  if (
    el.classList.contains(BILINGUAL_WRAPPER_CLASS) ||
    el.hasAttribute("data-st-ignore") ||
    el.hasAttribute(DYNAMIC_SKIP_ATTR) ||
    isEditableElement(el)
  ) {
    return true
  }
  if (tag !== "HTML" && tag !== "BODY") {
    const translateAttr = el.getAttribute("translate")?.trim().toLowerCase()
    if (
      translateAttr === "no" ||
      el.classList.contains("notranslate") ||
      el.classList.contains("sr-only") ||
      el.classList.contains("visually-hidden") ||
      el.getAttribute("aria-hidden") === "true"
    ) {
      return true
    }
    if (tag === "HEADER" && !el.closest("article") && !matchesAnySelector(el, rules.includeSelectors)) {
      return true
    }
    const excluded = matchesAnySelector(el, rules.excludeSelectors)
    if (excluded && !matchesAnySelector(el, rules.includeSelectors)) {
      return true
    }
  }
  return false
}

export function isWithinExcludedSubtree(el: Element, rules: SkipRules): boolean {
  let cur: Element | null = el
  while (cur) {
    if (isElementHardExcluded(cur, rules)) return true
    const tag = cur.tagName.toUpperCase()
    if (tag === "BODY" || tag === "HTML") break
    cur = getParentOrShadowHost(cur)
  }
  return false
}

export function evaluateElement(
  el: Element,
  rules: SkipRules,
  styleCache: StyleCache,
): ElementFilterDecision {
  const tag = el.tagName.toUpperCase()
  if (isElementHardExcluded(el, rules)) {
    return { kind: "skip-permanent" }
  }

  // Single getComputedStyle read per element (avoid getBoundingClientRect here)
  const style = styleCache.get(el)
  if (isStyleHidden(style)) {
    return { kind: "skip-hidden" }
  }
  if (
    (style.position === "absolute" || style.position === "fixed") &&
    style.width === "1px" &&
    style.height === "1px" &&
    (style.overflow === "hidden" || style.clip.includes("0px"))
  ) {
    return { kind: "skip-permanent" }
  }

  // Heuristic check for icon fonts (Material Symbols / FontAwesome) without reading layout
  const ff = style.fontFamily.toLowerCase()
  if (
    ff.includes("fontawesome") ||
    ff.includes("material icons") ||
    ff.includes("material symbols") ||
    ff.includes("icomoon") ||
    ff.includes("glyphicon")
  ) {
    return { kind: "skip-permanent" }
  }

  const display = style.display
  const isBlock = BLOCK_DISPLAY_VALUES.has(display) || tag === "LI" || tag === "DT" || tag === "DD"
  const isInlineBox = INLINE_BOX_DISPLAY_VALUES.has(display)
  const hasBorder = hasBorderChrome(style)
  const isVisualBox = hasBorder || hasVisibleBoxChrome(style)
  const preserveWhitespace = PRESERVE_WHITESPACE_VALUES.has(style.whiteSpace)
  const isColumnFlex = style.flexDirection.startsWith("column")
  const isHorizontalFlex = (display === "flex" || display === "inline-flex") && !isColumnFlex
  const isVerticalInlineFlex = display === "inline-flex" && isColumnFlex
  const isHeading = HEADING_TAG_RE.test(tag)
  const isInteractiveTag = INTERACTIVE_INLINE_TAGS.has(tag)
  const hasLayoutDisplacement = !isBlock && hasStandaloneInlineDisplacement(style)
  // Full-width unboxed block links/labels in sidebars stack cleanly below rather than cramming inline,
  // while concise section-header toggles stay inline.
  const isUnboxedFullBlockLink =
    display === "block" &&
    !isVisualBox &&
    (tag === "A" || tag === "LABEL") &&
    !isCompactInlineBlockTrigger(el, style, styleCache)
  const preferInlineWrapper =
    isHorizontalFlex ||
    display === "inline" ||
    (isInlineBox && !isVerticalInlineFlex) ||
    (isInteractiveTag && !isUnboxedFullBlockLink)

  return {
    kind: "allow",
    style,
    isBlock,
    isInlineBox,
    isVisualBox,
    hasBorder,
    isHorizontalFlex,
    isHeading,
    isInteractiveTag,
    hasLayoutDisplacement,
    preserveWhitespace,
    preferInlineWrapper,
  }
}

/**
 * Lightweight structural repetition filter inspired by IMT `hX`:
 * detects data-only table columns (>=70% numeric/short cells) and repeated
 * non-prose sibling badges (>=3 identical compact metric tokens) without XPath cost.
 */
export function buildStructuralSkipSet(root: Element): WeakSet<Element> {
  const skipped = new WeakSet<Element>()

  for (const table of root.querySelectorAll("table")) {
    const rows = Array.from(table.querySelectorAll("tr"))
    if (rows.length < 3) continue
    const colSamples = new Map<number, { total: number; nonTranslatable: number; cells: Element[] }>()

    for (const row of rows) {
      const cells = Array.from(row.children)
      for (let col = 0; col < cells.length; col += 1) {
        const cell = cells[col]
        if (!cell) continue
        let stat = colSamples.get(col)
        if (!stat) {
          stat = { total: 0, nonTranslatable: 0, cells: [] }
          colSamples.set(col, stat)
        }
        stat.total += 1
        stat.cells.push(cell)
        const text = (cell.textContent ?? "").trim()
        if (text.length === 0 || isNonTranslatableText(text)) {
          stat.nonTranslatable += 1
        }
      }
    }

    for (const stat of colSamples.values()) {
      if (stat.total >= 3 && stat.nonTranslatable / stat.total >= 0.7) {
        for (const cell of stat.cells) {
          if (cell.tagName !== "TH") skipped.add(cell)
        }
      }
    }
  }

  return skipped
}

const HEADING_TAG_RE = /^H[1-6]$/

function selectPrimaryContentRoot(
  doc: Document,
  mainContentOnly: boolean,
  styleCache: StyleCache,
): Element | null {
  const body = doc.body
  if (!body) return null
  if (!mainContentOnly) return body

  const visibleArticles = Array.from(doc.querySelectorAll("article")).filter(
    (el) => !isElementHidden(el, styleCache),
  )
  if (visibleArticles.length === 1) {
    const onlyArticle = visibleArticles[0]
    if (onlyArticle && (onlyArticle.textContent ?? "").trim().length >= 160) {
      return onlyArticle
    }
  }

  for (const candidate of Array.from(doc.querySelectorAll("main, [role='main']"))) {
    if (isElementHidden(candidate, styleCache)) continue
    if ((candidate.textContent ?? "").trim().length >= 80) {
      return candidate
    }
  }
  return body
}

/**
 * Resolves one primary content root plus any site-specific supplementary main blocks
 * (e.g. GitHub repository `About` descriptions beside a single README `<article>`),
 * deduplicating nodes already contained by a selected root.
 */
export function selectContentRoots(
  doc: Document,
  mainContentOnly: boolean,
  hostname = "",
  styleCache = createStyleCache(),
): Element[] {
  const primary = selectPrimaryContentRoot(doc, mainContentOnly, styleCache)
  if (!primary) return []
  if (!mainContentOnly) return [primary]

  const roots: Element[] = [primary]
  const appendUnique = (candidate: Element | null) => {
    if (!candidate) return
    if (roots.some((existing) => existing === candidate || existing.contains(candidate))) {
      return
    }
    roots.push(candidate)
  }

  for (const target of resolveSupplementaryMainTargets(hostname)) {
    try {
      for (const matched of doc.querySelectorAll(target.selector)) {
        if (target.includePrecedingHeading) {
          const prev = matched.previousElementSibling
          if (prev && HEADING_TAG_RE.test(prev.tagName)) {
            appendUnique(prev)
          }
        }
        appendUnique(matched)
      }
    } catch {
      // Ignore invalid selectors
    }
  }

  return roots
}
