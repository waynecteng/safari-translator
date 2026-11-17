import { z } from "zod"
import { isHttpBaseUrl, type OpenAIConfig, type TranslateItem } from "@/shared/schema"
import { ProxyFetchError, proxyFetchJson } from "../proxy-fetch"
import { BatchCountMismatchError } from "./google"

const BATCH_SEPARATOR = "\n\n%%\n\n"
const BATCH_SPLIT_RE = /(?:^|\r?\n)[ \t]*%%[ \t]*(?=\r?\n|$)/
const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi
const THINK_ORPHAN_CLOSE_RE = /^[\s\S]*?<\/think>/i
const THINK_UNCLOSED_TAIL_RE = /<think>[\s\S]*$/i
const FENCE_OPEN_RE = /^```[a-z0-9_-]*[ \t]*\r?\n?/i
const FENCE_CLOSE_RE = /\r?\n?```[ \t]*$/i

const OpenAIChoiceSchema = z.object({
  message: z.object({
    content: z.string().nullable().optional(),
  }),
})

const OpenAIChatResponseSchema = z.object({
  choices: z.array(OpenAIChoiceSchema).min(1),
})

const OllamaNativeResponseSchema = z.object({
  message: z.object({
    content: z.string(),
  }),
})

export function buildEndpointUrl(baseUrl: string): { url: string; isOllamaNative: boolean } {
  const trimmed = baseUrl.trim().replace(/\/+$/, "")
  if (!isHttpBaseUrl(trimmed)) {
    throw new Error("Invalid OpenAI Base URL: must be an absolute http:// or https:// URL")
  }
  const parsed = new URL(trimmed)

  const cleanPath = parsed.pathname.replace(/\/+$/, "")
  if (cleanPath.endsWith("/api/chat")) {
    return { url: `${parsed.origin}${cleanPath}${parsed.search}`, isOllamaNative: true }
  }
  // Ollama default port 11434 serves /api/chat directly with native `think: false` and `keep_alive`
  if (
    parsed.port === "11434" &&
    (cleanPath === "" || cleanPath === "/v1" || cleanPath === "/v1/chat/completions")
  ) {
    return { url: `${parsed.origin}/api/chat`, isOllamaNative: true }
  }
  if (cleanPath.endsWith("/chat/completions")) {
    return { url: `${parsed.origin}${cleanPath}${parsed.search}`, isOllamaNative: false }
  }
  return {
    url: `${parsed.origin}${cleanPath}/chat/completions${parsed.search}`,
    isOllamaNative: false,
  }
}

function buildSystemPrompt(options: {
  sourceLang: string
  targetLang: string
  isBatch: boolean
  hasHtml: boolean
  hasTextPlaceholders: boolean
  hasPreserveLineBreaks: boolean
}): string {
  const formatRules: string[] = []
  if (options.hasHtml) {
    formatRules.push(
      "Preserve every HTML tag and its attributes verbatim; only translate visible prose inside or between tags.",
    )
  }
  if (!options.hasHtml || options.hasTextPlaceholders) {
    formatRules.push(
      "Preserve every placeholder token formatted like {{0}}, {{1}}, etc. verbatim and do not wrap the output in markdown.",
    )
  }
  if (options.hasPreserveLineBreaks) {
    formatRules.push("Preserve internal line breaks (\\n) and leading line indentation.")
  }
  const batchRule = options.isBatch
    ? "You will receive multiple segments separated strictly by a line containing %%. Return ONLY the translated segments separated by %% on its own line in the exact same order and count."
    : "Return ONLY the translated text with zero explanations or preamble."
  const sourceDesc = options.sourceLang === "auto" ? "the detected source language" : options.sourceLang
  return `You are a precise translation engine translating from ${sourceDesc} into ${options.targetLang}. ${formatRules.join(" ")} ${batchRule}`
}

function stripThinkingAndFences(raw: string, preserveLeadingSpaces = false): string {
  const withoutThink = raw
    .replace(THINK_BLOCK_RE, "")
    .replace(THINK_ORPHAN_CLOSE_RE, "")
    .replace(THINK_UNCLOSED_TAIL_RE, "")
  const trimmedOuterLines = withoutThink.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "")
  const unfenced = trimmedOuterLines
    .replace(FENCE_OPEN_RE, "")
    .replace(FENCE_CLOSE_RE, "")
  return preserveLeadingSpaces
    ? unfenced.replace(/^\r?\n+|\r?\n+$/g, "")
    : unfenced.trim()
}

function finalizeTranslatedSegment(item: TranslateItem, rawPart: string): string {
  if (!item.preserveLineBreaks || item.format === "html") {
    return rawPart.trim()
  }
  const clean = rawPart.replace(/^\r?\n+|\r?\n+$/g, "").replace(/[ \t]+$/gm, "")
  const leadIndent = /^[ \t]+/.exec(item.text)?.[0] ?? ""
  if (leadIndent && !/^[ \t]/.test(clean)) {
    return `${leadIndent}${clean}`
  }
  return clean
}

export async function translateWithOpenAI(options: {
  config: OpenAIConfig
  items: readonly TranslateItem[]
  sourceLang: string
  targetLang: string
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
}): Promise<string[]> {
  if (options.items.length === 0) return []

  const isBatch = options.items.length > 1
  const hasHtml = options.items.some((it) => it.format === "html")
  const hasTextPlaceholders = options.items.some(
    (it) => it.format === "text" && /\{\{\d+\}\}/.test(it.text),
  )
  const hasPreserveLineBreaks = options.items.some((it) => it.preserveLineBreaks)
  const userContent = isBatch
    ? options.items.map((it) => it.text).join(BATCH_SEPARATOR)
    : options.items[0]!.text

  const systemPrompt = buildSystemPrompt({
    sourceLang: options.sourceLang,
    targetLang: options.targetLang,
    isBatch,
    hasHtml,
    hasTextPlaceholders,
    hasPreserveLineBreaks,
  })

  const { url, isOllamaNative } = buildEndpointUrl(options.config.baseUrl)
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  }
  if (options.config.apiKey.trim().length > 0) {
    headers["Authorization"] = `Bearer ${options.config.apiKey.trim()}`
  }

  const baseBody = isOllamaNative
    ? {
        model: options.config.model,
        stream: false,
        keep_alive: "10m",
        options: { temperature: options.config.temperature },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContent },
        ],
      }
    : {
        model: options.config.model,
        stream: false,
        temperature: options.config.temperature,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContent },
        ],
      }

  const bodyWithNoThink = !options.config.disableThinking
    ? baseBody
    : isOllamaNative
      ? { ...baseBody, think: false }
      : { ...baseBody, reasoning_effort: "none" }

  const timeoutMs = options.timeoutMs ?? 60_000
  let rawJson: unknown
  try {
    rawJson = await proxyFetchJson(url, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyWithNoThink),
      timeoutMs,
      signal: options.signal,
    })
  } catch (err) {
    // Some strict OpenAI-compatible gateways reject extra reasoning_effort/think keys with 400
    const isRejectedThinkField =
      options.config.disableThinking &&
      err instanceof ProxyFetchError &&
      err.kind === "http" &&
      err.statusCode === 400 &&
      /think|reasoning|unrecognized|extra|unknown|unsupported/i.test(err.message)

    if (!isRejectedThinkField) throw err

    rawJson = await proxyFetchJson(url, {
      method: "POST",
      headers,
      body: JSON.stringify(baseBody),
      timeoutMs,
      signal: options.signal,
    })
  }

  const content = extractResponseText(rawJson, isOllamaNative)
  const cleaned = stripThinkingAndFences(content, hasPreserveLineBreaks)

  if (!isBatch) {
    return [finalizeTranslatedSegment(options.items[0]!, cleaned)]
  }

  const parts = cleaned.split(BATCH_SPLIT_RE)
  if (parts.length !== options.items.length) {
    throw new BatchCountMismatchError(options.items.length, parts.length)
  }
  return parts.map((part, idx) => finalizeTranslatedSegment(options.items[idx]!, part))
}

function extractResponseText(rawJson: unknown, isOllamaNative: boolean): string {
  if (isOllamaNative) {
    const parsed = OllamaNativeResponseSchema.safeParse(rawJson)
    if (parsed.success) return parsed.data.message.content
  }
  const openAi = OpenAIChatResponseSchema.safeParse(rawJson)
  if (openAi.success) {
    const text = openAi.data.choices[0]?.message.content
    if (typeof text === "string") return text
  }
  const ollamaFallback = OllamaNativeResponseSchema.safeParse(rawJson)
  if (ollamaFallback.success) {
    return ollamaFallback.data.message.content
  }
  throw new Error("Unexpected response payload from OpenAI-compatible engine")
}
