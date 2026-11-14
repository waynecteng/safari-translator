import { describe, expect, it, vi } from "vitest"
import { TranslationCache } from "@/background/cache"
import { BatchCountMismatchError, translateWithGoogle } from "@/background/engines/google"
import { buildEndpointUrl, translateWithOpenAI } from "@/background/engines/openai"
import { handleMessage, sendTabCommand } from "@/background/index"
import { ProxyFetchError } from "@/background/proxy-fetch"
import { CancelScopeManager, getBatchLimits, TranslationQueue } from "@/background/queue"
import { resolveSubmissionProfile } from "@/content/index"
import type { EngineConfig, TranslateItem } from "@/shared/schema"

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
})
