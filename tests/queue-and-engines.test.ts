import { describe, expect, it, vi } from "vitest"
import { hashTranslationKey, TranslationCache } from "@/background/cache"
import {
  BatchCountMismatchError,
  decodeHtmlEntities,
  translateWithGoogle,
} from "@/background/engines/google"
import { buildEndpointUrl, translateWithOpenAI } from "@/background/engines/openai"
import { cycleDisplayModeOnTab, handleMessage, sendTabCommand } from "@/background/index"
import { ProxyFetchError, proxyFetchJson } from "@/background/proxy-fetch"
import {
  CancelScopeManager,
  DispatchGate,
  executeTranslateBatchResponse,
  getBatchLimits,
  TranslationQueue,
} from "@/background/queue"
import { resolveSubmissionProfile } from "@/content/index"
import { OpenAIConfigSchema, type EngineConfig, type TranslateItem } from "@/shared/schema"

const SAMPLE_ENGINE: EngineConfig = { kind: "google-free" }

function makeItem(key: string, text: string, format: "text" | "html" = "text"): TranslateItem {
  return { key, text, format, preserveLineBreaks: false }
}

describe("cache, dedup queue, and engine adapters", () => {
  it("deduplicates concurrent identical requests, splits on batch mismatch, and hits cache", async () => {
    const cache = new TranslationCache(10, 4096)
    let calls = 0

    const queue = new TranslationQueue(cache, async ({ items }) => {
      calls += 1
      await new Promise((r) => setTimeout(r, 15))
      if (items.length > 1 && items[0]?.key === "mismatch") {
        throw new BatchCountMismatchError(items.length, 1)
      }
      return items.map((it) => `ZH:${it.text}`)
    })

    const [a, b] = await Promise.all([
      queue.translateBatch({
        scopeKey: "s1",
        host: "example.com",
        sourceLang: "en",
        targetLang: "zh-CN",
        engine: SAMPLE_ENGINE,
        enableCache: true,
        items: [makeItem("k1", "Hello world")],
      }),
      queue.translateBatch({
        scopeKey: "s2",
        host: "example.com",
        sourceLang: "en",
        targetLang: "zh-CN",
        engine: SAMPLE_ENGINE,
        enableCache: true,
        items: [makeItem("k1", "Hello world")],
      }),
    ])

    expect(calls).toBe(1)
    expect(a.translations).toEqual(["ZH:Hello world"])
    expect(b.translations).toEqual(["ZH:Hello world"])

    const cachedHit = await queue.translateBatch({
      scopeKey: "s3",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: true,
      items: [makeItem("k1", "Hello world")],
    })
    expect(cachedHit.fromCacheCount).toBe(1)
    expect(calls).toBe(1)

    const splitRes = await queue.translateBatch({
      scopeKey: "s4",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: false,
      items: [makeItem("mismatch", "First"), makeItem("k2", "Second")],
    })
    expect(splitRes.translations).toEqual(["ZH:First", "ZH:Second"])
  })

  it("evicts least recently accessed entries when exceeding maxEntries or maxBytes", async () => {
    const cache = new TranslationCache(2, 10_000)
    await cache.set("k1", "a.com", "one")
    await new Promise((r) => setTimeout(r, 5))
    await cache.set("k2", "b.com", "two")
    await new Promise((r) => setTimeout(r, 5))
    expect(await cache.get("k1")).toBe("one")
    await new Promise((r) => setTimeout(r, 5))
    await cache.set("k3", "a.com", "three")

    // k2 was oldest untouched, so k2 is evicted while k1 and k3 survive
    expect(await cache.get("k2")).toBeNull()
    expect(await cache.get("k1")).toBe("one")
    expect(await cache.get("k3")).toBe("three")

    await cache.clear("a.com")
    expect(await cache.getStats()).toEqual({ entryCount: 0, approxBytes: 0 })
  })

  it("cancels queued batches cleanly when CancelScope aborts", async () => {
    const cache = new TranslationCache()
    const queue = new TranslationQueue(cache, async ({ signal }) => {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () =>
          reject(new ProxyFetchError("aborted", "aborted")),
        )
      })
    })

    const promise = queue.translateBatch({
      scopeKey: "tab-42",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: false,
      items: [makeItem("1", "Long article paragraph")],
    })
    setTimeout(() => queue.cancelScopes.cancel("tab-42"), 10)

    await expect(promise).rejects.toMatchObject({ kind: "aborted" })
  })

  it("preserves entities, line breaks, and punctuation runs in Google adapter", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify([
          [
            '项目 &amp; 符号 &lt;ok&gt;<span data-st-run="0"></span><br data-st-lb="1"><br data-st-lb="1">- 第二行说明',
          ],
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )

    const out = await translateWithGoogle({
      items: [
        {
          key: "g1",
          text: "- Item & symbol <ok> ----\n  - Second line note",
          format: "text",
          preserveLineBreaks: true,
        },
      ],
      sourceLang: "en",
      targetLang: "zh-CN",
    })

    expect(out[0]).toBe("- 项目 & 符号 <ok> ----\n  - 第二行说明")
    fetchSpy.mockRestore()
  })

  it("sends reasoning_effort:none on /v1 endpoints and falls back cleanly on strict gateway 400", async () => {
    const payloads: Array<Record<string, unknown>> = []
    const urls: string[] = []
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      urls.push(String(input))
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      payloads.push(body)
      if ("reasoning_effort" in body) {
        return new Response("Unrecognized request argument supplied: reasoning_effort", {
          status: 400,
        })
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "<think>hidden chain</think>\n第一段\n\n%%\n\n第二段",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    })

    const out = await translateWithOpenAI({
      config: {
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-test",
        model: "qwen3.5:9b",
        temperature: 0.2,
        disableThinking: true,
      },
      items: [makeItem("o1", "First paragraph"), makeItem("o2", "Second paragraph")],
      sourceLang: "en",
      targetLang: "zh-CN",
    })

    expect(urls).toEqual([
      "https://api.example.com/v1/chat/completions",
      "https://api.example.com/v1/chat/completions",
    ])
    expect(payloads).toHaveLength(2)
    expect(payloads[0]?.reasoning_effort).toBe("none")
    expect("reasoning_effort" in (payloads[1] ?? {})).toBe(false)
    expect(out).toEqual(["第一段", "第二段"])
    fetchSpy.mockRestore()
  })

  it("routes Ollama :11434/v1 to native /api/chat with think:false and serializes local LLM queue calls", async () => {
    expect(buildEndpointUrl("http://127.0.0.1:11434/v1")).toEqual({
      url: "http://127.0.0.1:11434/api/chat",
      isOllamaNative: true,
    })
    expect(buildEndpointUrl("http://localhost:11434/v1/chat/completions")).toEqual({
      url: "http://localhost:11434/api/chat",
      isOllamaNative: true,
    })

    const captured: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      captured.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      })
      return new Response(
        JSON.stringify({ message: { content: "本地极速译文" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    })

    const localEngine: EngineConfig = {
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "ollama",
      model: "qwen3.5:9b",
      temperature: 0.2,
      disableThinking: true,
    }

    const res = await translateWithOpenAI({
      config: localEngine,
      items: [makeItem("l1", "Fast local inference")],
      sourceLang: "en",
      targetLang: "zh-CN",
    })

    expect(res).toEqual(["本地极速译文"])
    expect(captured[0]?.url).toBe("http://127.0.0.1:11434/api/chat")
    expect(captured[0]?.body.think).toBe(false)
    expect(captured[0]?.body.keep_alive).toBe("10m")
    fetchSpy.mockRestore()

    expect(getBatchLimits(SAMPLE_ENGINE)).toEqual({ maxItems: 4, maxChars: 1000 })
    expect(getBatchLimits(localEngine)).toEqual({ maxItems: 2, maxChars: 600 })
    expect(resolveSubmissionProfile(SAMPLE_ENGINE)).toEqual({ chunkSize: 4, maxConcurrentBatches: 3 })
    expect(resolveSubmissionProfile(localEngine)).toEqual({ chunkSize: 2, maxConcurrentBatches: 1 })

    let inFlight = 0
    let maxInFlight = 0
    const cache = new TranslationCache()
    const queue = new TranslationQueue(cache, async ({ items }) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((r) => setTimeout(r, 15))
      inFlight -= 1
      return items.map((it) => `ZH:${it.text}`)
    })

    const batches = await Promise.all([
      queue.translateBatch({
        scopeKey: "local-1",
        host: "github.com",
        sourceLang: "en",
        targetLang: "zh-CN",
        engine: localEngine,
        enableCache: false,
        items: [makeItem("a", "First"), makeItem("b", "Second")],
      }),
      queue.translateBatch({
        scopeKey: "local-1",
        host: "github.com",
        sourceLang: "en",
        targetLang: "zh-CN",
        engine: localEngine,
        enableCache: false,
        items: [makeItem("c", "Third"), makeItem("d", "Fourth")],
      }),
    ])

    expect(maxInFlight).toBe(1)
    expect(batches.map((b) => b.translations)).toEqual([
      ["ZH:First", "ZH:Second"],
      ["ZH:Third", "ZH:Fourth"],
    ])
  })

  it("auto-injects content.css and content.js and retries when initial tab messaging misses", async () => {
    const injectedFiles: string[] = []
    let injectedDone = false

    vi.stubGlobal("browser", {
      tabs: {
        sendMessage: vi.fn(async (_tabId: number, msg: { type: string }) => {
          if (!injectedDone) {
            throw new Error("Could not establish connection. Receiving end does not exist.")
          }
          expect(msg.type).toBe("CMD_TOGGLE_TRANSLATE")
          return {
            status: "translating",
            displayMode: "bilingual",
            mainContentOnly: true,
            translatedCount: 0,
            pendingCount: 2,
            skippedReason: null,
            lastError: null,
            host: "github.com",
          }
        }),
        insertCSS: vi.fn(async (_tabId: number, details: { file?: string }) => {
          if (details.file) injectedFiles.push(details.file)
        }),
        executeScript: vi.fn(async (_tabId: number, details: { file?: string }) => {
          if (details.file) injectedFiles.push(details.file)
          injectedDone = true
          return []
        }),
      },
    })

    try {
      const snap = await sendTabCommand(
        42,
        { type: "CMD_TOGGLE_TRANSLATE" },
        "https://github.com/morluto/rea",
      )
      expect(injectedFiles).toEqual(["content.css", "content.js"])
      expect(snap.status).toBe("translating")
      expect(snap.host).toBe("github.com")

      injectedDone = false
      await expect(
        sendTabCommand(99, { type: "CMD_TOGGLE_TRANSLATE" }, "favorites://"),
      ).rejects.toThrow("Receiving end does not exist")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("binds random page scopeKeys to tabIds for tab-close cancellation and ignores child-frame badge resets", async () => {
    const scopes = new CancelScopeManager()
    const ctrlA = scopes.register("page-a1b2c3d4")
    const ctrlB = scopes.register("page-other999")
    scopes.bindTab(42, "page-a1b2c3d4")
    scopes.bindTab(99, "page-other999")

    // Closing tab 42 must abort page-a1b2c3d4 even though the scopeKey is random, without touching tab 99
    expect(scopes.cancelTab(42)).toBe(1)
    expect(ctrlA.signal.aborted).toBe(true)
    expect(ctrlB.signal.aborted).toBe(false)
    expect(scopes.cancelTab(42)).toBe(0)

    // Cancelling by scopeKey also removes its tab binding
    scopes.bindTab(100, "page-clean12")
    const ctrlC = scopes.register("page-clean12")
    expect(scopes.cancel("page-clean12")).toBe(1)
    expect(ctrlC.signal.aborted).toBe(true)
    expect(scopes.cancelTab(100)).toBe(0)

    const setBadgeText = vi.fn(async () => undefined)
    const setBadgeBackgroundColor = vi.fn(async () => undefined)
    vi.stubGlobal("chrome", {
      action: { setBadgeText, setBadgeBackgroundColor },
    })

    try {
      const idleSnapshot = {
        status: "idle" as const,
        displayMode: "bilingual" as const,
        mainContentOnly: true,
        translatedCount: 0,
        pendingCount: 0,
        skippedReason: null,
        lastError: null,
        host: "example.com",
      }

      // Child iframe (frameId > 0) pagehide/idle notifications must not overwrite top-level tab badge
      await handleMessage(
        { type: "PAGE_STATE_NOTIFY", snapshot: idleSnapshot },
        { tab: { id: 7 }, frameId: 2 } as chrome.runtime.MessageSender,
      )
      expect(setBadgeText).not.toHaveBeenCalled()

      // Top-level frame (frameId === 0) updates the tab badge normally
      await handleMessage(
        { type: "PAGE_STATE_NOTIFY", snapshot: { ...idleSnapshot, status: "translated", translatedCount: 3 } },
        { tab: { id: 7 }, frameId: 0 } as chrome.runtime.MessageSender,
      )
      expect(setBadgeText).toHaveBeenCalledWith({ tabId: 7, text: "双" })

      // Child iframe cannot clear an existing translated badge either
      setBadgeText.mockClear()
      await handleMessage(
        { type: "PAGE_STATE_NOTIFY", snapshot: idleSnapshot },
        { tab: { id: 7 }, frameId: 1 } as chrome.runtime.MessageSender,
      )
      expect(setBadgeText).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("mixes full 64-bit hash lanes on ASCII keys and avoids repeat IndexedDB getAll scans", async () => {
    const hashA = hashTranslationKey(["example.com", "en", "hello"])
    const hashB = hashTranslationKey(["example.com", "en", "hellp"])
    expect(hashA).toHaveLength(16)
    expect(hashB).toHaveLength(16)
    // Both upper 32-bit lane (h1) and lower 32-bit lane (h2) must diverge on pure ASCII input
    expect(hashA.slice(0, 8)).not.toBe(hashB.slice(0, 8))
    expect(hashA.slice(8)).not.toBe(hashB.slice(8))

    let getAllCalls = 0
    const rows = new Map<string, { key: string; host: string; translation: string; byteSize: number; lastAccessedAt: number }>()

    const makeReq = <T,>(run: () => T) => {
      const req: { result?: T; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
        onsuccess: null,
        onerror: null,
      }
      queueMicrotask(() => {
        req.result = run()
        req.onsuccess?.()
      })
      return req
    }

    const fakeDb = {
      transaction: () => {
        const tx: { oncomplete: (() => void) | null; onerror: (() => void) | null; objectStore: () => unknown } = {
          oncomplete: null,
          onerror: null,
          objectStore: () => ({
            get: (key: string) => makeReq(() => rows.get(key)),
            put: (rec: { key: string; host: string; translation: string; byteSize: number; lastAccessedAt: number }) => {
              rows.set(rec.key, rec)
            },
            clear: () => {
              rows.clear()
            },
            getAll: () => {
              getAllCalls += 1
              return makeReq(() => Array.from(rows.values()))
            },
            index: (name: string) => ({
              openCursor: (range?: { onlyValue?: string }) => {
                const items = Array.from(rows.values())
                  .filter((r) => (name === "host" && range?.onlyValue ? r.host === range.onlyValue : true))
                  .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)
                let idx = 0
                const req: { result: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
                  result: null,
                  onsuccess: null,
                  onerror: null,
                }
                const emit = () => {
                  queueMicrotask(() => {
                    const current = items[idx]
                    if (!current) {
                      req.result = null
                      req.onsuccess?.()
                      return
                    }
                    req.result = {
                      value: current,
                      delete: () => {
                        rows.delete(current.key)
                      },
                      continue: () => {
                        idx += 1
                        emit()
                      },
                    }
                    req.onsuccess?.()
                  })
                }
                emit()
                return req
              },
            }),
          }),
        }
        queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()))
        return tx
      },
    }

    vi.stubGlobal("IDBKeyRange", { only: (onlyValue: string) => ({ onlyValue }) })
    vi.stubGlobal("indexedDB", {
      open: () => {
        const req: { result: unknown; onupgradeneeded: (() => void) | null; onsuccess: (() => void) | null; onerror: (() => void) | null } = {
          result: fakeDb,
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
        }
        queueMicrotask(() => req.onsuccess?.())
        return req
      },
    })

    try {
      const dbCache = new TranslationCache(2, 10_000)
      await dbCache.set("k1", "a.com", "one")
      await new Promise((r) => setTimeout(r, 3))
      await dbCache.set("k1", "a.com", "updated-one")
      await new Promise((r) => setTimeout(r, 3))
      await dbCache.set("k2", "b.com", "two")
      await new Promise((r) => setTimeout(r, 3))
      await dbCache.set("k3", "a.com", "three")

      // Cold-start scan happens at most once across writes, overwrites, and evictions
      expect(getAllCalls).toBe(1)
      const statsAfterEvict = await dbCache.getStats()
      expect(statsAfterEvict.entryCount).toBe(2)

      await dbCache.clear("b.com")
      const statsAfterHostClear = await dbCache.getStats()
      expect(statsAfterHostClear.entryCount).toBe(1)
      expect(getAllCalls).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("keeps OpenAI inline %% intact and stops injecting <br data-st-lb> into Google HTML slots", async () => {
    const openAiBodies: Array<Record<string, unknown>> = []
    const googleBodies: unknown[] = []
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input)
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      if (url.includes("translate-pa.googleapis.com")) {
        googleBodies.push(parsed)
        return new Response(
          JSON.stringify([['<span data-st-s="0">第一行\n第二行</span>']]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }
      openAiBodies.push(parsed)
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '在 C 中使用 printf("%%") 与 %%time 调试。\n\n%%\n\n第二段结束。',
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    })

    try {
      const openAiOut = await translateWithOpenAI({
        config: {
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-test",
          model: "gpt-test",
          temperature: 0.2,
          disableThinking: false,
        },
        items: [
          makeItem("p1", 'Use printf("%%") and %%time to inspect.'),
          makeItem("p2", "Second paragraph."),
        ],
        sourceLang: "en",
        targetLang: "zh-CN",
      })
      expect(openAiOut).toEqual(['在 C 中使用 printf("%%") 与 %%time 调试。', "第二段结束。"])
      const sysMsg = (openAiBodies[0]?.messages as Array<{ role: string; content: string }>)[0]?.content ?? ""
      expect(sysMsg).not.toContain("numbered")

      const googleOut = await translateWithGoogle({
        items: [
          {
            key: "h1",
            text: '<span data-st-s="0">Line one\nLine two</span>',
            format: "html",
            preserveLineBreaks: true,
          },
        ],
        sourceLang: "en",
        targetLang: "zh-CN",
      })
      expect(googleOut).toEqual(['<span data-st-s="0">第一行\n第二行</span>'])
      expect(JSON.stringify(googleBodies[0])).not.toContain("data-st-lb")
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("isolates inflightSingle dedup cancellations across independent scopeKeys", async () => {
    const cache = new TranslationCache()
    const capturedSignals: AbortSignal[] = []
    let resolveEngine!: (value: string[]) => void

    const queue = new TranslationQueue(cache, async ({ signal }) => {
      capturedSignals.push(signal)
      return new Promise<string[]>((resolve, reject) => {
        resolveEngine = resolve
        signal.addEventListener("abort", () => {
          reject(new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false))
        })
      })
    })

    const reqA = queue.translateBatch({
      scopeKey: "scope-owner",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: false,
      items: [makeItem("k1", "Shared text")],
    })
    const reqB = queue.translateBatch({
      scopeKey: "scope-waiter",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: false,
      items: [makeItem("k1", "Shared text")],
    })

    await new Promise((r) => setTimeout(r, 15))
    expect(capturedSignals).toHaveLength(1)

    // Cancelling the owner rejects only scope-owner without aborting the shared engine call needed by scope-waiter
    expect(queue.cancelScopes.cancel("scope-owner")).toBe(1)
    await expect(reqA).rejects.toMatchObject({ kind: "aborted" })
    expect(capturedSignals[0]?.aborted).toBe(false)

    resolveEngine(["ZH:Shared text"])
    await expect(reqB).resolves.toEqual({ translations: ["ZH:Shared text"], fromCacheCount: 0 })

    // When ALL waiting scopes cancel, the underlying engine signal must abort promptly
    const cache2 = new TranslationCache()
    const allSignals: AbortSignal[] = []
    const queue2 = new TranslationQueue(cache2, async ({ signal }) => {
      allSignals.push(signal)
      return new Promise<string[]>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false))
        })
      })
    })

    const p1 = queue2.translateBatch({
      scopeKey: "s1",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: false,
      items: [makeItem("k2", "Both cancelled")],
    })
    const p2 = queue2.translateBatch({
      scopeKey: "s2",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: false,
      items: [makeItem("k2", "Both cancelled")],
    })
    await new Promise((r) => setTimeout(r, 15))

    queue2.cancelScopes.cancel("s2")
    await expect(p2).rejects.toMatchObject({ kind: "aborted" })
    expect(allSignals[0]?.aborted).toBe(false)

    queue2.cancelScopes.cancel("s1")
    await expect(p1).rejects.toMatchObject({ kind: "aborted" })
    expect(allSignals[0]?.aborted).toBe(true)
  })

  it("auto-injects scripts and updates badge when cycling display mode on an unloaded tab", async () => {
    const store: Record<string, unknown> = {}
    const injectedFiles: string[] = []
    const setBadgeText = vi.fn(async () => undefined)
    let injected = false

    vi.stubGlobal("browser", {
      storage: {
        local: {
          get: async (key: string) => ({ [key]: store[key] }),
          set: async (items: Record<string, unknown>) => {
            Object.assign(store, items)
          },
        },
      },
      action: { setBadgeText },
      tabs: {
        sendMessage: async (_tabId: number, msg: { type: string; mode?: string }) => {
          if (!injected) {
            throw new Error("Could not establish connection. Receiving end does not exist.")
          }
          expect(msg).toEqual({ type: "CMD_SET_DISPLAY_MODE", mode: "translation-only" })
          return {
            status: "translated",
            displayMode: "translation-only",
            mainContentOnly: false,
            translatedCount: 4,
            pendingCount: 0,
            skippedReason: null,
            lastError: null,
            host: "github.com",
          }
        },
        insertCSS: async (_tabId: number, details: { file?: string }) => {
          if (details.file) injectedFiles.push(details.file)
        },
        executeScript: async (_tabId: number, details: { file?: string }) => {
          if (details.file) injectedFiles.push(details.file)
          injected = true
          return []
        },
      },
    })

    try {
      await cycleDisplayModeOnTab(42, "https://github.com/morluto/rea")
      expect(injectedFiles).toEqual(["content.css", "content.js"])
      expect(setBadgeText).toHaveBeenCalledWith({ tabId: 42, text: "译" })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("enforces DispatchGate maxConcurrent=1 across interval sleeps and wakes queued waiters when an interval waiter aborts", async () => {
    const gate = new DispatchGate(1, 50)
    let active = 0
    let maxActive = 0

    // Run 1 finishes quickly (<50ms), then Run 2 and Run 3 arrive concurrently while interval window is still active
    const c1 = new AbortController()
    await gate.run(c1.signal, async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((r) => setTimeout(r, 5))
      active -= 1
    })

    const c2 = new AbortController()
    const c3 = new AbortController()
    const [r2, r3] = await Promise.all([
      gate.run(c2.signal, async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 10))
        active -= 1
        return "r2"
      }),
      gate.run(c3.signal, async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 10))
        active -= 1
        return "r3"
      }),
    ])
    expect(maxActive).toBe(1)
    expect([r2, r3]).toEqual(["r2", "r3"])

    // Deadlock regression: waiterA is woken after fast task, then aborts during its 50ms interval sleep; waiterB MUST still wake and complete
    const gate2 = new DispatchGate(1, 60)
    const ca = new AbortController()
    const cb = new AbortController()
    const cc = new AbortController()

    const p1 = gate2.run(ca.signal, async () => {
      await new Promise((r) => setTimeout(r, 10))
      return "done-1"
    })
    const pAbortDuringInterval = gate2.run(cb.signal, async () => "should-not-run")
    const pQueuedBehind = gate2.run(cc.signal, async () => "done-3")

    // p1 finishes at ~10ms, waking pAbortDuringInterval into its ~50ms delayAbortable; abort cb at 25ms
    setTimeout(() => cb.abort(), 25)

    await expect(p1).resolves.toBe("done-1")
    await expect(pAbortDuringInterval).rejects.toMatchObject({ kind: "aborted" })
    await expect(pQueuedBehind).resolves.toBe("done-3")
  })

  it("isolates multi-chunk cancellation so aborting chunk 1 never rejects independent scopes waiting on chunk 2", async () => {
    const cache = new TranslationCache()
    const queue = new TranslationQueue(cache, async ({ items, signal }) => {
      return new Promise<string[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(items.map((it) => `ZH:${it.text}`))
        }, 25)
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer)
            reject(new ProxyFetchError("aborted", "cancelled", undefined, false))
          },
          { once: true },
        )
      })
    })

    // 5 items with Google engine (maxItems=4) -> chunk 1 has k1..k4, chunk 2 has k5
    const reqOwner = queue.translateBatch({
      scopeKey: "s-multi-owner",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: false,
      items: [
        makeItem("k1", "One"),
        makeItem("k2", "Two"),
        makeItem("k3", "Three"),
        makeItem("k4", "Four"),
        makeItem("k5", "Five shared"),
      ],
    })

    const reqSharedChunk2 = queue.translateBatch({
      scopeKey: "s-chunk2-waiter",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: false,
      items: [makeItem("k5", "Five shared")],
    })

    await new Promise((r) => setTimeout(r, 8))
    // Cancel owner while chunk 1 is running -> chunk 1 aborts, chunk 2 MUST still resolve for s-chunk2-waiter
    queue.cancelScopes.cancel("s-multi-owner")

    await expect(reqOwner).rejects.toMatchObject({ kind: "aborted" })
    await expect(reqSharedChunk2).resolves.toEqual({
      translations: ["ZH:Five shared"],
      fromCacheCount: 0,
    })
  })

  it("handles OpenAI orphan </think>, preserveLineBreaks indentation, mixed format prompts, Google entities, and restricted tab snapshots", async () => {
    // 1) Google entity decoding & safe code point bounds
    expect(decodeHtmlEntities(" Safari &mdash; fast &rsquo;ok&ldquo; &hellip; ")).toBe(
      " Safari — fast ’ok“ … ",
    )
    expect(decodeHtmlEntities("Out of range &#x110000; &#99999999; &#xd800;")).toBe(
      "Out of range &#x110000; &#99999999; &#xd800;",
    )

    // 2) OpenAI orphan </think>, custom fence tag, mixed html + {{0}} prompt, and preserveLineBreaks indentation
    const capturedPrompts: string[] = []
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ role: string; content: string }>
      }
      capturedPrompts.push(body.messages?.[0]?.content ?? "")
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  "prefilled chain without open tag\n</think>\n```plaintext\n<span data-st-s=\"0\">你好</span>\n\n%%\n\n  - 第一行 {{0}}\n    - 第二行\n```",
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    })

    try {
      const out = await translateWithOpenAI({
        config: {
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-test",
          model: "qwen3.5:9b",
          temperature: 0.2,
          disableThinking: true,
        },
        items: [
          { key: "m1", text: '<span data-st-s="0">Hello</span>', format: "html", preserveLineBreaks: false },
          {
            key: "m2",
            text: "  - First line {{0}}\n    - Second line",
            format: "text",
            preserveLineBreaks: true,
          },
        ],
        sourceLang: "en",
        targetLang: "zh-CN",
      })
      expect(capturedPrompts[0]).toContain("HTML tag")
      expect(capturedPrompts[0]).toContain("{{0}}")
      expect(capturedPrompts[0]).toContain("line breaks")
      expect(out).toEqual(['<span data-st-s="0">你好</span>', "  - 第一行 {{0}}\n    - 第二行"])
    } finally {
      fetchSpy.mockRestore()
    }

    // 3) Restricted tab fallback snapshot keeps peer settings and restricted-page skip guard
    const store: Record<string, unknown> = {}
    vi.stubGlobal("browser", {
      storage: {
        local: {
          get: async (k: string) => ({ [k]: store[k] }),
          set: async (items: Record<string, unknown>) => Object.assign(store, items),
        },
      },
      tabs: {
        query: async () => [{ id: 5, url: "favorites://" }],
        sendMessage: async () => {
          throw new Error("Restricted page")
        },
      },
    })

    try {
      await handleMessage(
        { type: "UI_SET_ACTIVE_DISPLAY_MODE", mode: "translation-only" },
        {} as chrome.runtime.MessageSender,
      )
      const snap = await handleMessage(
        { type: "UI_SET_MAIN_CONTENT_ONLY", mainContentOnly: false },
        {} as chrome.runtime.MessageSender,
      )
      expect(snap).toMatchObject({
        displayMode: "translation-only",
        mainContentOnly: false,
        skippedReason: "restricted-page",
      })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("evicts aborted inflightSingle entries synchronously, guards DispatchGate wake-abort microtasks, and rejects non-http baseUrls", async () => {
    // 1) Reject empty, relative, scheme-less, triple-slash, backslash, and non-HTTP OpenAI base URLs at both schema and adapter boundaries
    for (const badUrl of [
      "",
      "   ",
      "/v1",
      "/chat/completions",
      "127.0.0.1:11434/v1",
      "http:///v1",
      "https:///chat/completions",
      "http://\\evil.com/v1",
      "ftp://example.com/v1",
    ]) {
      expect(
        OpenAIConfigSchema.safeParse({
          baseUrl: badUrl,
          apiKey: "sk-test",
          model: "qwen3.5:9b",
          temperature: 0.2,
          disableThinking: true,
        }).success,
      ).toBe(false)
      expect(() => buildEndpointUrl(badUrl)).toThrow(/http/i)
    }

    // 2) Synchronous inflightSingle eviction: cancelling scope-A while plan0 is writing IndexedDB must NOT poison scope-B on plan1
    const cache = new TranslationCache()
    const origSet = cache.set.bind(cache)
    cache.set = async (k: string, h: string, t: string) => {
      await new Promise((r) => setTimeout(r, 20))
      return origSet(k, h, t)
    }

    const queue = new TranslationQueue(cache, async ({ items }) => {
      await new Promise((r) => setTimeout(r, 10))
      return items.map((it) => `ZH:${it.text.slice(0, 8)}`)
    })

    const item1 = makeItem("k1", "A".repeat(600))
    const item2 = makeItem("k2", "B".repeat(600))

    const pA = executeTranslateBatchResponse(queue, {
      scopeKey: "scope-A",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: true,
      items: [item1, item2],
    })

    // At 16ms: plan0 finished callEngine (10ms) and is inside cache.set (20ms). Cancel scope-A!
    setTimeout(() => queue.cancelScopes.cancel("scope-A"), 16)
    await new Promise((r) => setTimeout(r, 20))

    // Independent scope-B (never cancelled!) requests item2 right after scope-A aborted
    const resB = await executeTranslateBatchResponse(queue, {
      scopeKey: "scope-B",
      host: "example.com",
      sourceLang: "en",
      targetLang: "zh-CN",
      engine: SAMPLE_ENGINE,
      enableCache: true,
      items: [item2],
    })
    const resA = await pA

    expect(resA).toMatchObject({ ok: false, aborted: true })
    expect(resB).toEqual({
      ok: true,
      translations: ["ZH:BBBBBBBB"],
      fromCacheCount: 0,
    })

    // 3) DispatchGate wake-abort microtask window: aborting c2 right when c1 releases must not run fn2 or deadlock c3
    const gate = new DispatchGate(1, 80)
    const c1 = new AbortController()
    const c2 = new AbortController()
    const c3 = new AbortController()
    let fn2Executed = false

    const g1 = gate.run(c1.signal, async () => {
      await new Promise((r) => setTimeout(r, 5))
      return "g1"
    })
    const g2 = gate.run(c2.signal, async () => {
      fn2Executed = true
      return "g2"
    })
    const g3 = gate.run(c3.signal, async () => "g3")

    void g1.then(() => {
      c2.abort()
    })

    await expect(g1).resolves.toBe("g1")
    await expect(g2).rejects.toMatchObject({ kind: "aborted" })
    expect(fn2Executed).toBe(false)
    await expect(g3).resolves.toBe("g3")
  })

  it("maps mid-body response.json() aborts, timeouts, and non-JSON 200 payloads into ProxyFetchError", async () => {
    // 1) Signal abort while awaiting response.json()
    const abortCtrl = new AbortController()
    const abortSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_input, init) => {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: () =>
          new Promise((_res, rej) => {
            init?.signal?.addEventListener("abort", () => {
              rej(new DOMException("The operation was aborted.", "AbortError"))
            })
            setTimeout(() => abortCtrl.abort(), 10)
          }),
      } as Response
    })
    await expect(
      proxyFetchJson("https://api.example.com/v1/chat/completions", { signal: abortCtrl.signal }),
    ).rejects.toMatchObject({
      name: "ProxyFetchError",
      kind: "aborted",
      retryable: false,
    })
    abortSpy.mockRestore()

    // 2) Timeout expiring while streaming response.json()
    const timeoutSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_input, init) => {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        json: () =>
          new Promise((_res, rej) => {
            init?.signal?.addEventListener("abort", () => {
              rej(new DOMException("Timed out reading body", "AbortError"))
            })
          }),
      } as Response
    })
    await expect(
      proxyFetchJson("https://api.example.com/v1/chat/completions", { timeoutMs: 25 }),
    ).rejects.toMatchObject({
      name: "ProxyFetchError",
      kind: "timeout",
      retryable: true,
    })
    timeoutSpy.mockRestore()

    // 3) Malformed HTML on HTTP 200 throws non-retryable ProxyFetchError
    const badJsonSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("<html><body>Gateway Challenge</body></html>", { status: 200 }),
    )
    await expect(
      proxyFetchJson("https://api.example.com/v1/chat/completions", {}),
    ).rejects.toMatchObject({
      name: "ProxyFetchError",
      kind: "network",
      statusCode: 200,
      retryable: false,
    })
    badJsonSpy.mockRestore()
  })
})
