import { z } from "zod"
import type { TranslateItem } from "@/shared/schema"
import { proxyFetchJson } from "../proxy-fetch"

const GOOGLE_TRANSLATE_HTML_URL = "https://translate-pa.googleapis.com/v1/translateHtml"
const GOOGLE_TRANSLATE_API_KEY = "AIzaSyATBXajvzQLTDHEQbcpq0Ihe0vWDHmO520"
const GOOGLE_TRANSLATE_CLIENT = "wt_lib"

const LINE_BREAK_MARKER = '<br data-st-lb="1">'
const LINE_BREAK_MARKER_PAIR = LINE_BREAK_MARKER.repeat(2)
const LINE_BREAK_SPLIT_RE = /[^\S\r\n]*(?:<br data-st-lb="1"\s*\/?>[^\S\r\n]*){2}/
const LINE_SPLIT_RE = /\r\n?|\n/
const HTML_TAG_SPLIT_RE = /(<(?:[^>"]|"[^"]*")*>)/
const LINE_INDENT_RE = /^[ \t]*/
const LINE_BULLET_RE = /^[-–—•·▪◦‣⁃*][ \t]+/
const OUTPUT_BULLET_RE = /^[ \t]*(?:[-–—•·▪◦‣⁃*](?:[ \t]+|$))?[ \t]*/

const PUNCT_RUN_RE = /([ \t]*)(?:([-=_*~#])\2{2,}|\.{4,})([ \t]*)/g
const PUNCT_PLACEHOLDER_RE = /[ \t]*<span data-st-run="(\d+)"\s*(?:\/>|>\s*<\/span>)[ \t]*/g

const GoogleResponseSchema = z.tuple([z.array(z.string())]).rest(z.unknown())

export class BatchCountMismatchError extends Error {
  constructor(expected: number, actual: number) {
    super(`Expected ${expected} translations, received ${actual}`)
    this.name = "BatchCountMismatchError"
  }
}

export function escapeHtmlText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  bull: "•",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
  times: "×",
  divide: "÷",
  minus: "−",
  deg: "°",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
  zwnj: "\u200c",
  zwj: "\u200d",
}

function safeFromCodePoint(cp: number, fallback: string): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return fallback
  }
  return String.fromCodePoint(cp)
}

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const cp = Number.parseInt(body.slice(2), 16)
      return safeFromCodePoint(cp, full)
    }
    if (body.startsWith("#")) {
      const cp = Number.parseInt(body.slice(1), 10)
      return safeFromCodePoint(cp, full)
    }
    return NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()] ?? full
  })
}

interface PreservedLine {
  prefix: string
  content: string
}

function splitPreservedLines(input: string): PreservedLine[] {
  const rawLines = input.split(LINE_SPLIT_RE)
  return rawLines.map((line) => {
    const indent = LINE_INDENT_RE.exec(line)?.[0] ?? ""
    const rest = line.slice(indent.length)
    const bullet = LINE_BULLET_RE.exec(rest)?.[0] ?? ""
    return { prefix: indent + bullet, content: rest }
  })
}

function protectPunctuationRuns(htmlText: string): { text: string; runs: string[] } {
  const runs: string[] = []
  const text = htmlText
    .split(HTML_TAG_SPLIT_RE)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(PUNCT_RUN_RE, (full, lead: string, _ch: string, trail: string) => {
            runs.push(full)
            return `${lead}<span data-st-run="${runs.length - 1}"></span>${trail}`
          }),
    )
    .join("")
  return { text, runs }
}

function restorePunctuationRuns(output: string, runs: readonly string[]): string {
  if (runs.length === 0) return output
  return output.replace(PUNCT_PLACEHOLDER_RE, (_m, idx: string) => runs[Number(idx)] ?? " ")
}

function prepareGoogleItem(item: TranslateItem): {
  encodedText: string
  preservedLines?: PreservedLine[]
  runs: string[]
} {
  const isHtml = item.format === "html"
  if (item.preserveLineBreaks && !isHtml) {
    const preservedLines = splitPreservedLines(item.text)
    const joined = preservedLines
      .map((line) => escapeHtmlText(line.content))
      .join(LINE_BREAK_MARKER_PAIR)
    const protectedRuns = protectPunctuationRuns(joined)
    return { encodedText: protectedRuns.text, preservedLines, runs: protectedRuns.runs }
  }
  const base = isHtml ? item.text : escapeHtmlText(item.text)
  const protectedRuns = protectPunctuationRuns(base)
  return { encodedText: protectedRuns.text, runs: protectedRuns.runs }
}

function restoreGoogleOutput(
  rawOutput: string,
  item: TranslateItem,
  prep: ReturnType<typeof prepareGoogleItem>,
): string {
  let text = restorePunctuationRuns(rawOutput, prep.runs)
  if (prep.preservedLines && prep.preservedLines.length > 0) {
    const segments = text.split(LINE_BREAK_SPLIT_RE)
    if (segments.length === prep.preservedLines.length) {
      text = prep.preservedLines
        .map((line, i) => line.prefix + (segments[i] ?? "").replace(OUTPUT_BULLET_RE, ""))
        .join("\n")
    }
  }
  return item.format === "html" ? text : decodeHtmlEntities(text)
}

export async function translateWithGoogle(options: {
  items: readonly TranslateItem[]
  sourceLang: string
  targetLang: string
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
}): Promise<string[]> {
  if (options.items.length === 0) return []

  const prepared = options.items.map(prepareGoogleItem)
  const payload = [
    [prepared.map((p) => p.encodedText), options.sourceLang, options.targetLang],
    GOOGLE_TRANSLATE_CLIENT,
  ]

  const rawJson = await proxyFetchJson(GOOGLE_TRANSLATE_HTML_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json+protobuf",
      "X-Goog-API-Key": GOOGLE_TRANSLATE_API_KEY,
    },
    body: JSON.stringify(payload),
    timeoutMs: options.timeoutMs ?? 25_000,
    signal: options.signal,
  })

  const parsed = GoogleResponseSchema.safeParse(rawJson)
  if (!parsed.success) {
    throw new Error("Unexpected JSON response shape from Google translateHtml")
  }

  const translations = parsed.data[0]
  if (translations.length !== options.items.length) {
    throw new BatchCountMismatchError(options.items.length, translations.length)
  }

  return translations.map((out, index) =>
    restoreGoogleOutput(out, options.items[index]!, prepared[index]!),
  )
}
