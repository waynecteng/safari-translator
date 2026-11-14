// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import { DEFAULT_SETTINGS } from "@/shared/config"
import { extractInlineAtomPayload } from "@/content/dom/atoms"
import { ClampManager } from "@/content/dom/clamp"
import { BILINGUAL_WRAPPER_CLASS, createStyleCache, DYNAMIC_SKIP_ATTR } from "@/content/dom/filter"
import {
  DynamicDomObserver,
  HiddenRegionObserver,
  MAX_REPEAT_TRANSLATIONS,
  StableWindowTracker,
  STABLE_WINDOW_MS,
} from "@/content/dom/observers"
import { RenderManager } from "@/content/dom/render"
import type { TranslationUnit } from "@/content/dom/traversal"
import { bootstrapContent, PageTranslatorSession } from "@/content/index"

describe("clamp relaxation and restoration", () => {
  it("unlocks clamped ancestors cleanly and restores exact inline styles on revert", () => {
    document.body.innerHTML = `
      <div id="card" style="overflow: hidden; max-height: 40px; white-space: nowrap; text-overflow: ellipsis">
        <p id="para">A long summary card text clipped tightly.</p>
      </div>
    `
    const card = document.getElementById("card")!
    const para = document.getElementById("para")!

    const manager = new ClampManager()
    const res = manager.inspectAndUnlock(para)
    expect(res.kind).toBe("unlocked")
    expect(card.style.getPropertyValue("max-height")).toBe("none")
    expect(card.style.getPropertyValue("white-space")).toBe("normal")
    expect(card.style.getPropertyValue("overflow")).toBe("visible")

    manager.restoreAll()
    expect(card.style.getPropertyValue("max-height")).toBe("40px")
    expect(card.style.getPropertyValue("white-space")).toBe("nowrap")
    expect(card.style.getPropertyValue("overflow")).toBe("hidden")
    expect(manager.trackedCount).toBe(0)
  })

  it("unlocks fixed height, overflow:clip, line-clamp, and -webkit-box containers on overflow after render", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    try {
      document.body.innerHTML = `
        <div id="clip-box" style="height: 44px; overflow: clip">
          <p id="clip-para">We require a Farm Assistant who is keen to progress.</p>
        </div>
        <div id="webkit-clamp-box" style="display: -webkit-box; overflow: hidden; -webkit-line-clamp: 2; line-clamp: 2">
          We are seeking a reliable milk harvester.
        </div>
      `
      const clipBox = document.getElementById("clip-box")!
      const clipPara = document.getElementById("clip-para")!
      const webkitBox = document.getElementById("webkit-clamp-box")!

      // Simulate CSS fixed height clipping: fits source lines (44px === 44px) until bilingual wrapper appends
      Object.defineProperty(clipBox, "clientHeight", { configurable: true, get: () => 44 })
      Object.defineProperty(clipBox, "scrollHeight", {
        configurable: true,
        get: () => (clipBox.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`) ? 96 : 44),
      })

      const renderManager = new RenderManager()
      const styles = createStyleCache()
      const unit1: TranslationUnit = {
        id: "u-clip",
        container: clipPara,
        nodes: [clipPara.firstChild as Text],
        isInlineContainer: false,
        preserveLineBreaks: false,
        anchorNode: clipPara.firstChild as Text,
      }
      renderManager.commitBilingual({
        unit: unit1,
        translatedText: "我们需要一名有上进心的农场助手。",
        payload: extractInlineAtomPayload(unit1.nodes, DEFAULT_SETTINGS.skipRules),
        styleCache: styles,
      })

      expect(clipBox.style.getPropertyValue("height")).toBe("auto")
      expect(clipBox.style.getPropertyValue("overflow")).toBe("visible")
      expect(clipPara.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe(
        "我们需要一名有上进心的农场助手。",
      )

      const unit2: TranslationUnit = {
        id: "u-wk",
        container: webkitBox,
        nodes: [webkitBox.firstChild as Text],
        isInlineContainer: false,
        preserveLineBreaks: false,
        anchorNode: webkitBox.firstChild as Text,
      }
      renderManager.commitBilingual({
        unit: unit2,
        translatedText: "我们正在寻找一名可靠的挤奶工。",
        payload: extractInlineAtomPayload(unit2.nodes, DEFAULT_SETTINGS.skipRules),
        styleCache: styles,
      })

      expect(webkitBox.style.getPropertyValue("-webkit-line-clamp")).toBe("none")
      expect(webkitBox.style.getPropertyValue("display")).toBe("block")
      expect(webkitBox.style.getPropertyValue("overflow")).toBe("visible")

      renderManager.revertAll("bilingual")
      expect(clipBox.style.getPropertyValue("height")).toBe("44px")
      expect(clipBox.style.getPropertyValue("overflow")).toBe("clip")
      expect(webkitBox.style.getPropertyValue("display")).toBe("-webkit-box")
      expect(webkitBox.style.getPropertyValue("-webkit-line-clamp")).toBe("2")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("refuses unlocking fixed chrome bars and returns unreleasable", () => {
    document.body.innerHTML = `
      <header style="position: fixed; overflow: hidden; white-space: nowrap">
        <span id="nav">Fixed header link</span>
      </header>
    `
    const manager = new ClampManager()
    const res = manager.inspectAndUnlock(document.getElementById("nav")!)
    expect(res).toEqual({ kind: "unreleasable", reason: "fixed-ancestor:fixed" })
  })
})

describe("streaming DOM stable window and loop breaker", () => {
  it("defers rapid streaming updates by STABLE_WINDOW_MS and trips circuit breaker after max repeats", () => {
    document.body.innerHTML = `<div id="stream">Hello</div>`
    const el = document.getElementById("stream")!
    const tracker = new StableWindowTracker()

    const t0 = 10_000
    expect(tracker.recordMutation(el, 5, t0).allowNow).toBe(true)
    expect(tracker.recordMutation(el, 12, t0 + 200).allowNow).toBe(true)

    const third = tracker.recordMutation(el, 25, t0 + 400)
    expect(third.allowNow).toBe(false)
    expect(third.deferUntilMs).toBe(t0 + 400 + STABLE_WINDOW_MS)

    for (let i = 0; i < MAX_REPEAT_TRANSLATIONS; i += 1) {
      tracker.markTranslated(el)
    }

    const tripped = tracker.recordMutation(el, 30, t0 + 3000)
    expect(tripped.permanentlySkipped).toBe(true)
    expect(el.getAttribute(DYNAMIC_SKIP_ATTR)).toBe("stable-window")
  })
})

describe("render manager bilingual mount and clean revert", () => {
  it("mounts bilingual wrapper preserving inline atoms and fully cleans up on revert", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    document.body.innerHTML = `
      <div id="box" style="overflow: hidden; max-height: 36px">
        <p id="target">Run <code>vitest</code> before commit.</p>
      </div>
    `
    const box = document.getElementById("box")!
    const p = document.getElementById("target")!
    const nodes = Array.from(p.childNodes).filter(
      (n): n is Text | Element => n.nodeType === 1 || n.nodeType === 3,
    )
    const unit: TranslationUnit = {
      id: "u-render",
      container: p,
      nodes: [nodes[0]!, ...nodes.slice(1)],
      isInlineContainer: false,
      preserveLineBreaks: false,
      anchorNode: nodes[nodes.length - 1]!,
    }
    const payload = extractInlineAtomPayload(unit.nodes, DEFAULT_SETTINGS.skipRules)

    const manager = new RenderManager()
    manager.commitBilingual({
      unit,
      translatedText: "提交前运行 {{0}}。",
      payload,
      styleCache: createStyleCache(),
    })

    const wrapper = p.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)
    expect(wrapper).not.toBeNull()
    expect(wrapper?.textContent).toBe("提交前运行 vitest。")
    expect(wrapper?.querySelector("code")?.textContent).toBe("vitest")
    expect(box.style.getPropertyValue("max-height")).toBe("none")

    manager.revertAll("bilingual")
    expect(p.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
    expect(box.style.getPropertyValue("max-height")).toBe("36px")

    vi.unstubAllGlobals()
  })

  it("never hides offscreen bilingual wrappers with display-blocking data-st-deferred", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    document.body.innerHTML = `<p id="offscreen">Offscreen README paragraph stays revealable.</p>`
    const p = document.getElementById("offscreen")!
    p.getBoundingClientRect = () =>
      ({ top: 3800, bottom: 3860, left: 0, right: 600, width: 600, height: 60, x: 0, y: 3800, toJSON: () => ({}) }) as DOMRect

    const unit: TranslationUnit = {
      id: "u-offscreen",
      container: p,
      nodes: [p.firstChild as Text],
      isInlineContainer: false,
      preserveLineBreaks: false,
      anchorNode: p.firstChild as Text,
    }

    const manager = new RenderManager()
    manager.commitBilingual({
      unit,
      translatedText: "首屏外段落直接可显示。",
      payload: extractInlineAtomPayload(unit.nodes, DEFAULT_SETTINGS.skipRules),
      styleCache: createStyleCache(),
    })

    const wrapper = p.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)
    expect(wrapper).not.toBeNull()
    expect(wrapper?.hasAttribute("data-st-deferred")).toBe(false)
    vi.unstubAllGlobals()
  })

  it("deduplicates same-frame and repeat commitBilingual calls while preserving sibling runs", () => {
    const rafQueue: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    })

    try {
      document.body.innerHTML = `<p id="multi">First segment<br>Second segment</p>`
      const p = document.getElementById("multi")!
      const firstText = p.childNodes[0] as Text
      const secondText = p.childNodes[2] as Text

      const unit1: TranslationUnit = {
        id: "u-1",
        container: p,
        nodes: [firstText],
        isInlineContainer: false,
        preserveLineBreaks: false,
        anchorNode: firstText,
      }
      const unit2: TranslationUnit = {
        id: "u-2",
        container: p,
        nodes: [secondText],
        isInlineContainer: false,
        preserveLineBreaks: false,
        anchorNode: secondText,
      }
      const payload1 = extractInlineAtomPayload(unit1.nodes, DEFAULT_SETTINGS.skipRules)
      const payload2 = extractInlineAtomPayload(unit2.nodes, DEFAULT_SETTINGS.skipRules)
      const styles = createStyleCache()

      const manager = new RenderManager()
      expect(
        manager.commitBilingual({ unit: unit1, translatedText: "第一段", payload: payload1, styleCache: styles }),
      ).toBe(true)
      // Same-frame duplicate before rAF flush must be ignored
      expect(
        manager.commitBilingual({ unit: unit1, translatedText: "第一段", payload: payload1, styleCache: styles }),
      ).toBe(false)
      // Independent unit in same container separated by <br> still mounts
      expect(
        manager.commitBilingual({ unit: unit2, translatedText: "第二段", payload: payload2, styleCache: styles }),
      ).toBe(true)

      while (rafQueue.length > 0) {
        rafQueue.shift()!(0)
      }

      // Cross-frame repeat commit on same anchor (even if text node ref was recreated) must be ignored
      const replacementText = document.createTextNode("First segment")
      p.replaceChild(replacementText, firstText)
      const replacedUnit: TranslationUnit = { ...unit1, nodes: [replacementText], anchorNode: replacementText }
      expect(
        manager.commitBilingual({
          unit: replacedUnit,
          translatedText: "第一段",
          payload: extractInlineAtomPayload(replacedUnit.nodes, DEFAULT_SETTINGS.skipRules),
          styleCache: styles,
        }),
      ).toBe(false)

      const wrappers = Array.from(p.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`))
      expect(wrappers.map((el) => el.textContent)).toEqual(["第一段", "第二段"])

      manager.revertAll("bilingual")
      expect(p.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("serializes concurrent translateSubtrees passes and skips blocks already holding a wrapper", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    const batchCalls: string[][] = []
    vi.stubGlobal("chrome", {
      runtime: {
        sendMessage: (
          message: { type: string; items?: Array<{ text: string }> },
          cb?: (res: unknown) => void,
        ) => {
          const respond = (val: unknown) => {
            cb?.(val)
          }
          if (message.type === "GET_SETTINGS") {
            respond({ ...DEFAULT_SETTINGS, mainContentOnly: true })
          } else if (message.type === "TRANSLATE_BATCH") {
            const texts = (message.items ?? []).map((it) => it.text)
            batchCalls.push(texts)
            respond({
              ok: true,
              translations: texts.map((t) => `ZH:${t}`),
              fromCacheCount: 0,
            })
          } else if (message.type === "CANCEL_SCOPE") {
            respond({ cancelled: 0 })
          } else {
            respond({ ok: true })
          }
        },
      },
    })

    try {
      document.body.innerHTML = `
        <article id="art">
          <h1 id="h1">REA: Reverse Engineer Anything</h1>
          <p id="p1">Website · Guides · Showcases</p>
        </article>
      `
      const art = document.getElementById("art")!
      const h1 = document.getElementById("h1")!
      const p1 = document.getElementById("p1")!

      const session = new PageTranslatorSession()
      await session.toggle()
      // Overlapping re-scan triggered concurrently before first pass commits must not duplicate units
      await session.translateSubtrees([art])
      await new Promise((resolve) => setTimeout(resolve, 25))

      expect(h1.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(1)
      expect(p1.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(1)
      const submittedCount = batchCalls.reduce((sum, items) => sum + items.length, 0)
      expect(submittedCount).toBe(2)

      // Even if a framework swaps the source text node inside an already-translated block, skip re-translation
      h1.replaceChild(document.createTextNode("REA: Reverse Engineer Anything"), h1.firstChild!)
      await session.translateSubtrees([h1])
      expect(h1.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(1)
      expect(batchCalls.reduce((sum, items) => sum + items.length, 0)).toBe(2)

      await session.revert()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("keeps hidden-ancestor elements suppressed in HiddenRegionObserver until the ancestor becomes visible", async () => {
    const revealedBatches: Element[][] = []
    const createdObservers: FakeResizeObserver[] = []
    class FakeResizeObserver implements ResizeObserver {
      constructor(private readonly cb: ResizeObserverCallback) {
        createdObservers.push(this)
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      trigger(): void {
        this.cb([], this)
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver)

    try {
      document.body.innerHTML = `
        <div id="narrow" style="display: none">
          <div>
            <p id="desc">Reverse engineer anything with agents.</p>
          </div>
        </div>
      `
      const narrow = document.getElementById("narrow")!
      const desc = document.getElementById("desc")!

      const observer = new HiddenRegionObserver((els) => {
        revealedBatches.push(els)
      })
      observer.watch([desc])

      // Fire ResizeObserver while #narrow ancestor is still display:none
      createdObservers[0]?.trigger()
      await new Promise((resolve) => setTimeout(resolve, 110))
      expect(revealedBatches).toHaveLength(0)

      // Reveal ancestor via style change -> observer should wake and reveal desc
      narrow.style.display = "block"
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(revealedBatches).toEqual([[desc]])

      observer.disconnect()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("defers streaming text updates until stable and clears prior translation to re-translate full text", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    const batchCalls: string[][] = []
    vi.stubGlobal("chrome", {
      runtime: {
        sendMessage: (
          message: { type: string; items?: Array<{ text: string }> },
          cb?: (res: unknown) => void,
        ) => {
          if (message.type === "GET_SETTINGS") {
            cb?.({ ...DEFAULT_SETTINGS, autoTranslateDynamic: true, mainContentOnly: false })
          } else if (message.type === "TRANSLATE_BATCH") {
            const texts = (message.items ?? []).map((it) => it.text)
            batchCalls.push(texts)
            cb?.({
              ok: true,
              translations: texts.map((t) => `ZH:${t}`),
              fromCacheCount: 0,
            })
          } else if (message.type === "CANCEL_SCOPE") {
            cb?.({ cancelled: 0 })
          } else {
            cb?.({ ok: true })
          }
        },
      },
    })

    try {
      document.body.innerHTML = `<main><p id="stream">Hello</p></main>`
      const p = document.getElementById("stream")!

      const session = new PageTranslatorSession()
      await session.toggle()
      await vi.advanceTimersByTimeAsync(25)

      expect(batchCalls).toEqual([["Hello"]])
      expect(
        Array.from(p.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).map((el) => el.textContent),
      ).toEqual(["ZH:Hello"])

      // Simulate streaming tokens appending while text is still unstable
      p.firstChild!.nodeValue = "Hello streaming"
      await vi.advanceTimersByTimeAsync(120)
      expect(batchCalls).toHaveLength(1)

      p.firstChild!.nodeValue = "Hello streaming full response."
      await vi.advanceTimersByTimeAsync(600)
      // Must still hold off before STABLE_WINDOW_MS completes
      expect(batchCalls).toHaveLength(1)

      // Once quiet past STABLE_WINDOW_MS, old wrapper is cleared and full paragraph is re-translated
      await vi.advanceTimersByTimeAsync(700)
      expect(batchCalls).toEqual([["Hello"], ["Hello streaming full response."]])
      expect(
        Array.from(p.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).map((el) => el.textContent),
      ).toEqual(["ZH:Hello streaming full response."])

      await session.revert()
      expect(p.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(0)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it("ignores internal characterData writes from swap updates while detecting external edits", async () => {
    vi.useFakeTimers()
    try {
      document.body.innerHTML = `<main><p id="swap-p">Original text</p></main>`
      const main = document.querySelector("main")!
      const p = document.getElementById("swap-p")!
      const textNode = p.firstChild as Text

      const triggered: Element[][] = []
      const tracker = new StableWindowTracker()
      const observer = new DynamicDomObserver(tracker, (els) => {
        triggered.push(els)
      })
      observer.observe([main])

      // Synchronous swap write wrapped in withIgnoredCharacterData must not emit any dynamic update
      observer.withIgnoredCharacterData([textNode], () => {
        textNode.nodeValue = "已翻译文本"
      })
      await vi.advanceTimersByTimeAsync(150)
      expect(triggered).toHaveLength(0)

      // Real external characterData change without ignore wrapper must still be observed
      textNode.nodeValue = "External update from site script"
      await vi.advanceTimersByTimeAsync(100)
      expect(triggered).toEqual([[p]])

      observer.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it("re-binds message listener and cleans prior state on content script re-injection", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    document.body.innerHTML = `<main><p id="reinject-p">Original copy</p></main>`
    Reflect.set(globalThis, "__stContentBootstrapped", true)

    type ListenerFn = (
      raw: unknown,
      sender: chrome.runtime.MessageSender,
      sendResponse: (res?: unknown) => void,
    ) => boolean | undefined

    const createMockRuntime = (throwOnRemove: boolean) => {
      const listeners = new Set<ListenerFn>()
      return {
        listeners,
        runtime: {
          onMessage: {
            addListener: (fn: ListenerFn) => {
              listeners.add(fn)
            },
            removeListener: (fn: ListenerFn) => {
              if (throwOnRemove) {
                throw new Error("Extension context invalidated")
              }
              listeners.delete(fn)
            },
          },
          sendMessage: async (msg: { type: string }) => {
            if (msg.type === "GET_SETTINGS") {
              return { ...DEFAULT_SETTINGS, autoTranslateDynamic: false, mainContentOnly: false }
            }
            if (msg.type === "TRANSLATE_BATCH") {
              return { ok: true, translations: ["重注后的译文"], fromCacheCount: 0 }
            }
            return null
          },
        },
      }
    }

    const first = createMockRuntime(true)
    let cleanup: (() => void) | undefined
    try {
      vi.stubGlobal("browser", { runtime: first.runtime })
      cleanup = bootstrapContent()
      expect(Reflect.has(globalThis, "__stContentBootstrapped")).toBe(false)
      expect(first.listeners.size).toBe(1)

      const firstListener = Array.from(first.listeners)[0]!
      await new Promise<void>((resolve) => {
        const keepOpen = firstListener(
          { type: "CMD_TOGGLE_TRANSLATE" },
          {} as chrome.runtime.MessageSender,
          () => resolve(),
        )
        expect(keepOpen).toBe(true)
      })
      await vi.advanceTimersByTimeAsync(25)
      expect(document.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBeGreaterThan(0)

      // Simulate extension reload/re-injection into same isolated world where previous removeListener throws
      const second = createMockRuntime(false)
      vi.stubGlobal("browser", { runtime: second.runtime })
      cleanup = bootstrapContent()
      expect(document.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(0)
      expect(second.listeners.size).toBe(1)

      // Calling bootstrapContent again on a healthy runtime cleanly swaps out the second listener
      cleanup = bootstrapContent()
      expect(second.listeners.size).toBe(1)

      const activeListener = Array.from(second.listeners)[0]!
      const secondSnap = await new Promise<Record<string, unknown>>((resolve) => {
        activeListener(
          { type: "CMD_TOGGLE_TRANSLATE" },
          {} as chrome.runtime.MessageSender,
          (res) => resolve(res as Record<string, unknown>),
        )
      })
      expect(["translating", "translated"]).toContain(secondSnap.status)
      await vi.advanceTimersByTimeAsync(25)
      expect(
        Array.from(document.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).map(
          (el) => el.textContent,
        ),
      ).toEqual(["重注后的译文"])
    } finally {
      cleanup?.()
      Reflect.deleteProperty(globalThis, "__stContentBootstrapped")
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it("recovers transient batch failures via retry and single-item fallback instead of silently dropping blocks", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    const submittedBatches: string[][] = []
    let failedMultiOnce = false

    vi.stubGlobal("chrome", {
      runtime: {
        sendMessage: async (message: { type: string; items?: Array<{ text: string }> }) => {
          if (message.type === "GET_SETTINGS") {
            return { ...DEFAULT_SETTINGS, autoTranslateDynamic: false, mainContentOnly: false }
          }
          if (message.type === "TRANSLATE_BATCH") {
            const texts = (message.items ?? []).map((it) => it.text)
            submittedBatches.push(texts)
            // First batch with >=2 items hits a transient failure twice so single-item fallback must salvage healthy items
            if (texts.length > 1 && texts.some((t) => t.includes("Second")) && !failedMultiOnce) {
              return { ok: false, error: "HTTP 429 Too Many Requests", aborted: false }
            }
            if (texts.length === 1 && texts[0]?.includes("Second")) {
              failedMultiOnce = true
            }
            return {
              ok: true,
              translations: texts.map((t) => `ZH:${t}`),
              fromCacheCount: 0,
            }
          }
          if (message.type === "CANCEL_SCOPE") {
            return { cancelled: 0 }
          }
          return { ok: true }
        },
      },
    })

    try {
      document.body.innerHTML = `
        <main>
          <p id="p1">First paragraph</p>
          <p id="p2">Second paragraph</p>
          <p id="p3">Third paragraph</p>
          <p id="p4">Fourth paragraph</p>
        </main>
      `
      const session = new PageTranslatorSession()
      await session.toggle()
      await new Promise((resolve) => setTimeout(resolve, 350))

      const snap = session.getSnapshot()
      expect(snap.status).toBe("translated")
      expect(snap.lastError).toBeNull()
      expect(document.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(4)
      expect(submittedBatches.some((b) => b.length === 1 && b[0] === "Second paragraph")).toBe(true)

      await session.revert()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
