import { isLocalOpenAIEndpoint } from "@/shared/config"
import type {
  EngineConfig,
  ProxyErrorKind,
  TranslateBatchResponse,
  TranslateItem,
} from "@/shared/schema"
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
  private nextAllowedAt = 0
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
        if (signal.aborted) {
          reject(new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false))
          return
        }
        const onAbort = () => {
          const idx = this.waiters.indexOf(wake)
          if (idx >= 0) this.waiters.splice(idx, 1)
          reject(new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false))
        }
        const wake = () => {
          signal.removeEventListener("abort", onAbort)
          if (signal.aborted) {
            const next = this.waiters.shift()
            if (next) next()
            reject(
              new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false),
            )
            return
          }
          resolve()
        }
        signal.addEventListener("abort", onAbort, { once: true })
        this.waiters.push(wake)
      })
    }

    if (signal.aborted) {
      const next = this.waiters.shift()
      if (next) next()
      throw createAbortError()
    }

    // Reserve concurrency slot and staggered dispatch window atomically before awaiting interval
    this.activeCount += 1
    const now = Date.now()
    const scheduledAt = Math.max(now, this.nextAllowedAt)
    const reservedNextAt = scheduledAt + this.minIntervalMs
    this.nextAllowedAt = reservedNextAt
    const waitMs = scheduledAt - now

    if (waitMs > 0) {
      try {
        await delayAbortable(waitMs, signal)
      } catch (err) {
        if (this.nextAllowedAt === reservedNextAt) {
          this.nextAllowedAt = scheduledAt
        }
        this.release()
        throw err
      }
    }
  }

  private release(): void {
    this.activeCount = Math.max(0, this.activeCount - 1)
    const next = this.waiters.shift()
    if (next) next()
  }
}

async function delayAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw createAbortError()
  }
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(createAbortError())
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAbortError())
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

interface InflightEntry {
  cacheKey: string
  promise: Promise<string>
  resolve: (value: string) => void
  reject: (reason: unknown) => void
  waiters: Set<AbortSignal>
  aborted: boolean
  checkChunkAbort: () => void
}

function createAbortError(): ProxyFetchError {
  return new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false)
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(createAbortError())
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError())
    }
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener("abort", onAbort)
        reject(err)
      },
    )
  })
}

export class TranslationQueue {
  private readonly inflightSingle = new Map<string, InflightEntry>()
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

    const batchController = this.cancelScopes.register(input.scopeKey)
    const waiterCleanups: Array<() => void> = []

    const attachWaiter = (entry: InflightEntry): void => {
      if (batchController.signal.aborted || entry.waiters.has(batchController.signal)) return
      entry.waiters.add(batchController.signal)
      const onAbort = () => {
        entry.waiters.delete(batchController.signal)
        entry.checkChunkAbort()
      }
      batchController.signal.addEventListener("abort", onAbort, { once: true })
      waiterCleanups.push(() => {
        entry.waiters.delete(batchController.signal)
        batchController.signal.removeEventListener("abort", onAbort)
      })
    }

    try {
      if (batchController.signal.aborted) {
        throw createAbortError()
      }

      const remaining: Array<{ miss: (typeof misses)[number]; entry: InflightEntry }> = []
      const itemBindings: Array<{ index: number; entry: InflightEntry }> = []

      const deleteInflightIfCurrent = (entry: InflightEntry): void => {
        if (this.inflightSingle.get(entry.cacheKey) === entry) {
          this.inflightSingle.delete(entry.cacheKey)
        }
      }

      for (const miss of misses) {
        const existing = this.inflightSingle.get(miss.cacheKey)
        if (existing && !existing.aborted) {
          attachWaiter(existing)
          itemBindings.push({ index: miss.index, entry: existing })
          continue
        }
        let resolve!: (value: string) => void
        let reject!: (reason: unknown) => void
        const promise = new Promise<string>((res, rej) => {
          resolve = res
          reject = rej
        })
        // Avoid unhandled rejection warnings when all callers abort or fail independently
        promise.catch(() => undefined)
        const entry: InflightEntry = {
          cacheKey: miss.cacheKey,
          promise,
          resolve,
          reject,
          waiters: new Set<AbortSignal>(),
          aborted: false,
          checkChunkAbort: () => undefined,
        }
        attachWaiter(entry)
        this.inflightSingle.set(miss.cacheKey, entry)
        remaining.push({ miss, entry })
        itemBindings.push({ index: miss.index, entry })
      }

      const chunks = chunkTranslateItems(
        remaining.map((r) => r.miss.item),
        getBatchLimits(input.engine),
      )
      let cursor = 0
      const chunkPlans = chunks.map((chunk) => {
        const slice = remaining.slice(cursor, cursor + chunk.length)
        cursor += chunk.length
        const chunkController = new AbortController()
        const checkChunkAbort = () => {
          if (chunkController.signal.aborted) return
          if (slice.every((item) => item.entry.waiters.size === 0)) {
            for (const item of slice) {
              item.entry.aborted = true
              deleteInflightIfCurrent(item.entry)
            }
            chunkController.abort(createAbortError())
          }
        }
        for (const item of slice) {
          item.entry.checkChunkAbort = checkChunkAbort
        }
        checkChunkAbort()
        return { chunk, slice, chunkController }
      })

      const runOwnerWork = async (): Promise<void> => {
        for (const plan of chunkPlans) {
          if (
            plan.chunkController.signal.aborted ||
            plan.slice.every((item) => item.entry.waiters.size === 0)
          ) {
            for (const item of plan.slice) {
              item.entry.aborted = true
              deleteInflightIfCurrent(item.entry)
              item.entry.reject(createAbortError())
            }
            continue
          }

          try {
            const translatedChunk = await this.translateChunkWithFallback(
              input,
              plan.chunk,
              plan.chunkController.signal,
            )

            for (let i = 0; i < plan.slice.length; i += 1) {
              const target = plan.slice[i]
              if (!target) continue
              const translated = translatedChunk[i] ?? ""
              if (input.enableCache && translated.length > 0) {
                await this.cache.set(target.miss.cacheKey, input.host, translated)
              }
              deleteInflightIfCurrent(target.entry)
              target.entry.resolve(translated)
            }
          } catch (err) {
            // Isolate failure/abort to this chunk's entries so subsequent chunks with active waiters continue
            for (const item of plan.slice) {
              deleteInflightIfCurrent(item.entry)
              item.entry.reject(err)
            }
          }
        }
      }

      const ownerWorkPromise = remaining.length > 0 ? runOwnerWork() : Promise.resolve()

      await Promise.all(
        itemBindings.map(async (binding) => {
          results[binding.index] = await awaitWithAbort(binding.entry.promise, batchController.signal)
        }),
      )
      await ownerWorkPromise

      return { translations: results, fromCacheCount }
    } finally {
      for (const cleanup of waiterCleanups) {
        cleanup()
      }
      this.cancelScopes.release(input.scopeKey, batchController)
    }
  }

  private async translateChunkWithFallback(
    input: BatchTranslateInput,
    chunk: readonly TranslateItem[],
    signal: AbortSignal,
  ): Promise<string[]> {
    const gate = this.selectGate(input.engine)
    try {
      const timeoutMs = computeBatchTimeoutMs(chunk, input.engine)
      return await gate.run(signal, () =>
        this.callEngine({
          engine: input.engine,
          items: chunk,
          sourceLang: input.sourceLang,
          targetLang: input.targetLang,
          signal,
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
        const singleTimeout = computeBatchTimeoutMs([item], input.engine)
        const singleRes = await gate.run(signal, () =>
          this.callEngine({
            engine: input.engine,
            items: [item],
            sourceLang: input.sourceLang,
            targetLang: input.targetLang,
            signal,
            timeoutMs: singleTimeout,
          }),
        )
        out.push(singleRes[0] ?? "")
      }
      return out
    }
  }
}

/** Runs `queue.translateBatch` and normalizes exceptions into `TranslateBatchResponse`. */
export async function executeTranslateBatchResponse(
  queue: TranslationQueue,
  input: BatchTranslateInput,
): Promise<TranslateBatchResponse> {
  try {
    const res = await queue.translateBatch(input)
    return {
      ok: true,
      translations: res.translations,
      fromCacheCount: res.fromCacheCount,
    }
  } catch (err) {
    const isProxyErr = err instanceof ProxyFetchError
    const aborted = isProxyErr && err.kind === "aborted"
    const errorKind: ProxyErrorKind = isProxyErr ? err.kind : "other"
    const retryable = isProxyErr ? err.retryable : err instanceof BatchCountMismatchError
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      aborted,
      retryable,
      errorKind,
    }
  }
}

/** Sends a single diagnostic probe translation using `defaultCallEngine` with latency telemetry. */
export async function executeEngineTest(options: {
  engine: EngineConfig
  sampleText: string
  sourceLang: string
  targetLang: string
  callEngine?: typeof defaultCallEngine | undefined
}): Promise<{ ok: boolean; translated?: string; error?: string; latencyMs: number }> {
  const controller = new AbortController()
  const start = Date.now()
  const caller = options.callEngine ?? defaultCallEngine
  try {
    const out = await caller({
      engine: options.engine,
      items: [
        {
          key: "test-1",
          text: options.sampleText,
          format: "text",
          preserveLineBreaks: false,
        },
      ],
      sourceLang: options.sourceLang,
      targetLang: options.targetLang,
      signal: controller.signal,
      timeoutMs: 45_000,
    })
    return { ok: true, translated: out[0] ?? "", latencyMs: Date.now() - start }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - start,
    }
  }
}
