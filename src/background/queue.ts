import { isLocalOpenAIEndpoint } from "@/shared/config"
import type { EngineConfig, TranslateItem } from "@/shared/schema"
import { hashTranslationKey, TranslationCache } from "./cache"
import { BatchCountMismatchError, translateWithGoogle } from "./engines/google"
import { translateWithOpenAI } from "./engines/openai"
import { ProxyFetchError } from "./proxy-fetch"

export const MAX_ITEMS_PER_BATCH = 4
export const MAX_CHARS_PER_BATCH = 1000
const MIN_DISPATCH_INTERVAL_MS = 120

export interface BatchTranslateInput {
  scopeKey: string
  host: string
  sourceLang: string
  targetLang: string
  engine: EngineConfig
  enableCache: boolean
  items: readonly TranslateItem[]
}

export interface BatchTranslateOutput {
  translations: string[]
  fromCacheCount: number
}

export class CancelScopeManager {
  private readonly scopes = new Map<string, Set<AbortController>>()
  private readonly tabScopes = new Map<number, Set<string>>()

  bindTab(tabId: number | undefined, scopeKey: string): void {
    if (tabId === undefined) return
    let keys = this.tabScopes.get(tabId)
    if (!keys) {
      keys = new Set()
      this.tabScopes.set(tabId, keys)
    }
    keys.add(scopeKey)
  }

  register(scopeKey: string): AbortController {
    const controller = new AbortController()
    let set = this.scopes.get(scopeKey)
    if (!set) {
      set = new Set()
      this.scopes.set(scopeKey, set)
    }
    set.add(controller)
    return controller
  }

  release(scopeKey: string, controller: AbortController): void {
    const set = this.scopes.get(scopeKey)
    if (!set) return
    set.delete(controller)
    if (set.size === 0) this.scopes.delete(scopeKey)
  }

  cancel(scopeKey: string): number {
    const set = this.scopes.get(scopeKey)
    this.scopes.delete(scopeKey)
    for (const [tabId, keys] of this.tabScopes) {
      if (keys.delete(scopeKey) && keys.size === 0) {
        this.tabScopes.delete(tabId)
      }
    }
    if (!set) return 0
    const count = set.size
    for (const controller of set) {
      controller.abort(new Error(`Scope ${scopeKey} cancelled`))
    }
    return count
  }

  cancelTab(tabId: number): number {
    const keys = this.tabScopes.get(tabId)
    if (!keys) return 0
    this.tabScopes.delete(tabId)
    let total = 0
    for (const scopeKey of keys) {
      total += this.cancel(scopeKey)
    }
    return total
  }
}

export class DispatchGate {
  private activeCount = 0
  private lastDispatchAt = 0
  private readonly waiters: Array<() => void> = []

  constructor(
    private readonly maxConcurrent = 4,
    private readonly minIntervalMs = MIN_DISPATCH_INTERVAL_MS,
  ) {}

  async run<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    await this.acquire(signal)
    try {
      return await fn()
    } finally {
      this.release()
    }
  }

  private async acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false)
    }

    while (this.activeCount >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(wake)
          if (idx >= 0) this.waiters.splice(idx, 1)
          reject(new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false))
        }
        const wake = () => {
          signal.removeEventListener("abort", onAbort)
          resolve()
        }
        signal.addEventListener("abort", onAbort, { once: true })
        this.waiters.push(wake)
      })
    }

    const elapsed = Date.now() - this.lastDispatchAt
    if (elapsed < this.minIntervalMs) {
      const waitMs = this.minIntervalMs - elapsed
      await delayAbortable(waitMs, signal)
    }

    this.activeCount += 1
    this.lastDispatchAt = Date.now()
  }

  private release(): void {
    this.activeCount = Math.max(0, this.activeCount - 1)
    const next = this.waiters.shift()
    if (next) next()
  }
}

async function delayAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

export type EngineCall = (params: {
  engine: EngineConfig
  items: readonly TranslateItem[]
  sourceLang: string
  targetLang: string
  signal: AbortSignal
  timeoutMs: number
}) => Promise<string[]>

function describeEngineIdentity(engine: EngineConfig): string {
  switch (engine.kind) {
    case "google-free":
      return "google-free"
    case "openai-compatible":
      return `openai:${engine.baseUrl}:${engine.model}:${engine.disableThinking ? "nt" : "th"}`
    default: {
      const _exhaustive: never = engine
      return _exhaustive
    }
  }
}

export async function defaultCallEngine(params: {
  engine: EngineConfig
  items: readonly TranslateItem[]
  sourceLang: string
  targetLang: string
  signal: AbortSignal
  timeoutMs: number
}): Promise<string[]> {
  switch (params.engine.kind) {
    case "google-free":
      return translateWithGoogle({
        items: params.items,
        sourceLang: params.sourceLang,
        targetLang: params.targetLang,
        signal: params.signal,
        timeoutMs: params.timeoutMs,
      })
    case "openai-compatible":
      return translateWithOpenAI({
        config: params.engine,
        items: params.items,
        sourceLang: params.sourceLang,
        targetLang: params.targetLang,
        signal: params.signal,
        timeoutMs: params.timeoutMs,
      })
    default: {
      const _exhaustive: never = params.engine
      return _exhaustive
    }
  }
}

export function getBatchLimits(engine?: EngineConfig): { maxItems: number; maxChars: number } {
  if (!engine || engine.kind === "google-free") {
    return { maxItems: MAX_ITEMS_PER_BATCH, maxChars: MAX_CHARS_PER_BATCH }
  }
  return isLocalOpenAIEndpoint(engine.baseUrl)
    ? { maxItems: 2, maxChars: 600 }
    : { maxItems: 3, maxChars: 800 }
}

export function chunkTranslateItems(
  items: readonly TranslateItem[],
  limits: { maxItems: number; maxChars: number } = {
    maxItems: MAX_ITEMS_PER_BATCH,
    maxChars: MAX_CHARS_PER_BATCH,
  },
): TranslateItem[][] {
  const chunks: TranslateItem[][] = []
  let current: TranslateItem[] = []
  let currentChars = 0

  for (const item of items) {
    const len = item.text.length
    const wouldExceedCount = current.length >= limits.maxItems
    const wouldExceedChars = current.length > 0 && currentChars + len > limits.maxChars
    if (wouldExceedCount || wouldExceedChars) {
      chunks.push(current)
      current = []
      currentChars = 0
    }
    current.push(item)
    currentChars += len
  }

  if (current.length > 0) chunks.push(current)
  return chunks
}

export function computeBatchTimeoutMs(items: readonly TranslateItem[], engine: EngineConfig): number {
  const totalChars = items.reduce((acc, it) => acc + it.text.length, 0)
  const base = engine.kind === "openai-compatible" ? 45_000 : 20_000
  const perChar = engine.kind === "openai-compatible" ? 30 : 25
  return Math.min(120_000, base + totalChars * perChar)
}

export class TranslationQueue {
  private readonly inflightSingle = new Map<string, Promise<string>>()
  readonly cancelScopes = new CancelScopeManager()
  private readonly googleGate: DispatchGate
  private readonly localLlmGate: DispatchGate
  private readonly remoteLlmGate: DispatchGate

  constructor(
    private readonly cache: TranslationCache,
    private readonly callEngine: EngineCall = defaultCallEngine,
    maxConcurrent = 4,
  ) {
    this.googleGate = new DispatchGate(maxConcurrent)
    // Serialize local single-GPU LLM requests so they neither bloat KV memory nor time out waiting in Ollama's queue
    this.localLlmGate = new DispatchGate(1, 50)
    this.remoteLlmGate = new DispatchGate(Math.max(1, Math.min(maxConcurrent, 2)), 100)
  }

  private selectGate(engine: EngineConfig): DispatchGate {
    switch (engine.kind) {
      case "google-free":
        return this.googleGate
      case "openai-compatible":
        return isLocalOpenAIEndpoint(engine.baseUrl) ? this.localLlmGate : this.remoteLlmGate
      default: {
        const _exhaustive: never = engine
        return _exhaustive
      }
    }
  }

  async translateBatch(input: BatchTranslateInput): Promise<BatchTranslateOutput> {
    const results = new Array<string>(input.items.length)
    const misses: Array<{ index: number; item: TranslateItem; cacheKey: string }> = []
    let fromCacheCount = 0
    const engineId = describeEngineIdentity(input.engine)

    for (let i = 0; i < input.items.length; i += 1) {
      const item = input.items[i]
      if (!item) continue
      const cacheKey = hashTranslationKey([
        input.host,
        engineId,
        input.sourceLang,
        input.targetLang,
        item.format,
        item.preserveLineBreaks ? "1" : "0",
        item.text,
      ])

      if (input.enableCache) {
        const cached = await this.cache.get(cacheKey)
        if (cached !== null) {
          results[i] = cached
          fromCacheCount += 1
          continue
        }
      }
      misses.push({ index: i, item, cacheKey })
    }

    if (misses.length === 0) {
      return { translations: results, fromCacheCount }
    }

    interface DeferredSlot {
      promise: Promise<string>
      resolve: (value: string) => void
      reject: (reason: unknown) => void
    }

    const remaining: typeof misses = []
    const awaitingInflight: Array<{ index: number; promise: Promise<string> }> = []
    const ownedDeferred = new Map<string, DeferredSlot>()

    for (const miss of misses) {
      const existing = this.inflightSingle.get(miss.cacheKey)
      if (existing) {
        awaitingInflight.push({ index: miss.index, promise: existing })
        continue
      }
      let resolve!: (value: string) => void
      let reject!: (reason: unknown) => void
      const promise = new Promise<string>((res, rej) => {
        resolve = res
        reject = rej
      })
      // Avoid unhandled rejection warnings if owner throws before awaiter runs
      promise.catch(() => undefined)
      this.inflightSingle.set(miss.cacheKey, promise)
      ownedDeferred.set(miss.cacheKey, { promise, resolve, reject })
      remaining.push(miss)
    }

    try {
      const chunks = chunkTranslateItems(
        remaining.map((m) => m.item),
        getBatchLimits(input.engine),
      )
      let cursor = 0

      for (const chunk of chunks) {
        const slice = remaining.slice(cursor, cursor + chunk.length)
        cursor += chunk.length
        const translatedChunk = await this.translateChunkWithFallback(input, chunk)

        for (let i = 0; i < slice.length; i += 1) {
          const target = slice[i]
          if (!target) continue
          const translated = translatedChunk[i] ?? ""
          results[target.index] = translated
          if (input.enableCache && translated.length > 0) {
            await this.cache.set(target.cacheKey, input.host, translated)
          }
          ownedDeferred.get(target.cacheKey)?.resolve(translated)
          this.inflightSingle.delete(target.cacheKey)
          ownedDeferred.delete(target.cacheKey)
        }
      }
    } catch (err) {
      for (const [key, slot] of ownedDeferred.entries()) {
        slot.reject(err)
        this.inflightSingle.delete(key)
      }
      ownedDeferred.clear()
      throw err
    }

    for (const pending of awaitingInflight) {
      results[pending.index] = await pending.promise
    }

    return { translations: results, fromCacheCount }
  }

  private async translateChunkWithFallback(
    input: BatchTranslateInput,
    chunk: readonly TranslateItem[],
  ): Promise<string[]> {
    const gate = this.selectGate(input.engine)
    const controller = this.cancelScopes.register(input.scopeKey)
    try {
      const timeoutMs = computeBatchTimeoutMs(chunk, input.engine)
      return await gate.run(controller.signal, () =>
        this.callEngine({
          engine: input.engine,
          items: chunk,
          sourceLang: input.sourceLang,
          targetLang: input.targetLang,
          signal: controller.signal,
          timeoutMs,
        }),
      )
    } catch (err) {
      if (!(err instanceof BatchCountMismatchError) || chunk.length <= 1) {
        throw err
      }
      // Split mismatched batch down to individual items cleanly
      const out: string[] = []
      for (const item of chunk) {
        const subController = this.cancelScopes.register(input.scopeKey)
        try {
          const singleTimeout = computeBatchTimeoutMs([item], input.engine)
          const singleRes = await gate.run(subController.signal, () =>
            this.callEngine({
              engine: input.engine,
              items: [item],
              sourceLang: input.sourceLang,
              targetLang: input.targetLang,
              signal: subController.signal,
              timeoutMs: singleTimeout,
            }),
          )
          out.push(singleRes[0] ?? "")
        } finally {
          this.cancelScopes.release(input.scopeKey, subController)
        }
      }
      return out
    } finally {
      this.cancelScopes.release(input.scopeKey, controller)
    }
  }
}
