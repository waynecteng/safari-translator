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

const BLOCK_DISPLAY_VALUES = new Set([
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

const PRESERVE_WHITESPACE_VALUES = new Set(["pre", "pre-wrap", "pre-line", "break-spaces"])

const LETTER_RE = /\p{L}/u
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
      preserveWhitespace: boolean
      preferInlineWrapper: boolean
    }
  | { kind: "skip-hidden" }
  | { kind: "skip-permanent" }

export interface StyleCache {
  get(el: Element): CSSStyleDeclaration
}

export function createStyleCache(): StyleCache {
  const map = new WeakMap<Element, CSSStyleDeclaration>()
  return {
    get(el: Element): CSSStyleDeclaration {
      let cached = map.get(el)
      if (!cached) {
        cached = globalThis.getComputedStyle(el)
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

export function isInlineAtomElement(el: Element, rules: SkipRules): boolean {
  return matchesAnySelector(el, rules.inlineAtomSelectors)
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
  let current: Element | null = el.parentElement
  while (current && current.tagName !== "HTML") {
    if (isStyleHidden(styleCache.get(current))) {
      return current
    }
    current = current.parentElement
  }
  return null
}

export function isElementHidden(el: Element, styleCache: StyleCache): boolean {
  return isStyleHidden(styleCache.get(el)) || findHiddenAncestor(el, styleCache) !== null
}

export function evaluateElement(
  el: Element,
  rules: SkipRules,
  styleCache: StyleCache,
): ElementFilterDecision {
  const tag = el.tagName.toUpperCase()
  if (HARD_SKIP_TAGS.has(tag)) {
    return { kind: "skip-permanent" }
  }
  if (
    el.classList.contains(BILINGUAL_WRAPPER_CLASS) ||
    el.hasAttribute("data-st-ignore") ||
    el.hasAttribute(DYNAMIC_SKIP_ATTR)
  ) {
    return { kind: "skip-permanent" }
  }
  if (tag !== "HTML" && tag !== "BODY") {
    if (
      el.getAttribute("translate") === "no" ||
      el.classList.contains("notranslate") ||
      el.classList.contains("sr-only") ||
      el.classList.contains("visually-hidden")
    ) {
      return { kind: "skip-permanent" }
    }
    if (el.getAttribute("aria-hidden") === "true") {
      return { kind: "skip-permanent" }
    }
    if (tag === "HEADER" && !el.closest("article") && !matchesAnySelector(el, rules.includeSelectors)) {
      return { kind: "skip-permanent" }
    }
    const excluded = matchesAnySelector(el, rules.excludeSelectors)
    if (excluded && !matchesAnySelector(el, rules.includeSelectors)) {
      return { kind: "skip-permanent" }
    }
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
  const preserveWhitespace = PRESERVE_WHITESPACE_VALUES.has(style.whiteSpace)
  const isHorizontalFlex =
    (display === "flex" || display === "inline-flex") &&
    !style.flexDirection.startsWith("column")
  const preferInlineWrapper =
    isHorizontalFlex ||
    tag === "A" ||
    tag === "BUTTON" ||
    tag === "LABEL" ||
    tag === "SUMMARY"

  return { kind: "allow", style, isBlock, preserveWhitespace, preferInlineWrapper }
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

export function selectContentRoot(
  doc: Document,
  mainContentOnly: boolean,
  styleCache = createStyleCache(),
): Element | null {
  return selectPrimaryContentRoot(doc, mainContentOnly, styleCache)
}
