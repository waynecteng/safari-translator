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
import { TranslationCache } from "@/background/cache"
import { executeTranslateBatchResponse, TranslationQueue } from "@/background/queue"
import { bootstrapContent, PageTranslatorSession } from "@/content/index"
import type { RuntimeMessage } from "@/shared/schema"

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

  it("normalizes bloated single-line row line-height into vertical padding while skipping multi-block wrappers and restores on revert", () => {
    document.body.innerHTML = `
      <div id="outer-list" style="display: block; font-size: 14px; line-height: 40px">
        <a id="tall-facet" href="#hm" style="display: block; font-size: 14px; line-height: 40px">Herd Manager (56)</a>
        <p id="other-row">Another item</p>
      </div>
    `
    const outerList = document.getElementById("outer-list")!
    const tallFacet = document.getElementById("tall-facet")!

    const manager = new ClampManager()
    const res = manager.inspectAndUnlock(tallFacet)
    expect(res.kind).toBe("unlocked")

    // Multi-block parent container MUST remain untouched
    expect(outerList.style.getPropertyValue("line-height")).toBe("40px")
    expect(outerList.style.getPropertyValue("padding-top")).toBe("")

    // Single-line tall row converts excess line-height into symmetric vertical padding
    expect(tallFacet.style.getPropertyValue("line-height")).toBe("1.45")
    const padTop = Number.parseFloat(tallFacet.style.getPropertyValue("padding-top"))
    const padBottom = Number.parseFloat(tallFacet.style.getPropertyValue("padding-bottom"))
    expect(padTop).toBeGreaterThan(8)
    expect(padBottom).toBeGreaterThan(8)
    expect(padTop).toBeCloseTo(padBottom, 1)

    // Repeated inspection does not double-add padding
    manager.inspectAndUnlock(tallFacet)
    expect(Number.parseFloat(tallFacet.style.getPropertyValue("padding-top"))).toBeCloseTo(padTop, 1)

    // Compact mode for multi-line stacked containers caps added padding so adjacent 2-line rows stay crisp
    const compactFacet = document.createElement("a")
    compactFacet.style.cssText = "display: block; font-size: 14px; line-height: 40px"
    compactFacet.textContent = "Farm Assistant (88)"
    outerList.appendChild(compactFacet)
    const compactRes = manager.inspectAndUnlock(compactFacet, { compactLineHeightPadding: true })
    expect(compactRes.kind).toBe("unlocked")
    expect(compactFacet.style.getPropertyValue("line-height")).toBe("1.45")
    expect(Number.parseFloat(compactFacet.style.getPropertyValue("padding-top"))).toBeLessThanOrEqual(5)
    expect(Number.parseFloat(compactFacet.style.getPropertyValue("padding-bottom"))).toBeLessThanOrEqual(5)

    // Revert restores exact original line-height and removes added padding/height overrides
    manager.restoreAll()
    expect(tallFacet.style.getPropertyValue("line-height")).toBe("40px")
    expect(tallFacet.style.getPropertyValue("padding-top")).toBe("")
    expect(tallFacet.style.getPropertyValue("padding-bottom")).toBe("")
    expect(tallFacet.style.getPropertyValue("height")).toBe("")
    expect(compactFacet.style.cssText).toBe("display: block; font-size: 14px; line-height: 40px;")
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

      renderManager.revertAll()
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

  it("re-unlocks stylesheet-clamped summaries after revert -> re-translate under browser CSSOM shorthand coupling", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    // Simulate real browser CSSOM shorthand<->longhand coupling (overflow <-> overflow-x/overflow-y)
    // and CSS Overflow 3 coercion (overflow-x: hidden + overflow-y: visible -> overflowY: auto),
    // which jsdom's cssstyle leaves uncoupled.
    function installBrowserOverflowCssom(el: HTMLElement): void {
      const sheet = { overflowX: "hidden", overflowY: "hidden", maxHeight: "40px" }
      const inlineState: Record<string, { value: string; priority: string }> = {}
      const styleProxy = {
        get cssText() {
          return Object.entries(inlineState)
            .map(([k, v]) => `${k}: ${v.value}${v.priority ? ` !${v.priority}` : ""}`)
            .join("; ")
        },
        getPropertyValue(name: string): string {
          if (name === "overflow") {
            const x = inlineState["overflow-x"]
            const y = inlineState["overflow-y"]
            if (x && y && x.value === y.value && x.priority === y.priority) return x.value
            return ""
          }
          return inlineState[name]?.value ?? ""
        },
        getPropertyPriority(name: string): string {
          if (name === "overflow") {
            const x = inlineState["overflow-x"]
            const y = inlineState["overflow-y"]
            if (x && y && x.value === y.value && x.priority === y.priority) return x.priority
            return ""
          }
          return inlineState[name]?.priority ?? ""
        },
        setProperty(name: string, value: string, priority = "") {
          if (name === "overflow") {
            inlineState["overflow-x"] = { value, priority }
            inlineState["overflow-y"] = { value, priority }
            return
          }
          inlineState[name] = { value, priority }
        },
        removeProperty(name: string): string {
          if (name === "overflow") {
            delete inlineState["overflow-x"]
            delete inlineState["overflow-y"]
            return ""
          }
          const prev = inlineState[name]?.value ?? ""
          delete inlineState[name]
          return prev
        },
      }
      Object.defineProperty(el, "style", { configurable: true, get: () => styleProxy })

      const origGetComputedStyle = globalThis.getComputedStyle.bind(globalThis)
      vi.stubGlobal("getComputedStyle", (target: Element) => {
        if (target !== el) return origGetComputedStyle(target)
        const base = origGetComputedStyle(target)
        const rawX = inlineState["overflow-x"]?.value || sheet.overflowX
        const rawY = inlineState["overflow-y"]?.value || sheet.overflowY
        const effY = rawX !== "visible" && rawY === "visible" ? "auto" : rawY
        const effX = rawY !== "visible" && rawX === "visible" ? "auto" : rawX
        const effOverflow = effX === effY ? effX : `${effX} ${effY}`
        const effMaxHeight = inlineState["max-height"]?.value || sheet.maxHeight
        return new Proxy(base, {
          get(obj, prop) {
            if (prop === "overflow") return effOverflow
            if (prop === "overflowX") return effX
            if (prop === "overflowY") return effY
            if (prop === "maxHeight") return effMaxHeight
            if (prop === "getPropertyValue") {
              return (name: string) => {
                if (name === "overflow") return effOverflow
                if (name === "overflow-x") return effX
                if (name === "overflow-y") return effY
                if (name === "max-height") return effMaxHeight
                return obj.getPropertyValue(name)
              }
            }
            const val = Reflect.get(obj, prop)
            return typeof val === "function" ? val.bind(obj) : val
          },
        })
      })

      Object.defineProperty(el, "clientHeight", {
        configurable: true,
        get: () => {
          const cs = globalThis.getComputedStyle(el)
          return cs.maxHeight === "none" ? 120 : 40
        },
      })
      Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => 120 })
    }

    document.body.innerHTML = `
      <main>
        <h2>Farm Assistant</h2>
        <p id="job-summary">We require a Farm Assistant who is keen to progress on our dairy farm.</p>
      </main>
    `
    const summary = document.getElementById("job-summary") as HTMLElement
    installBrowserOverflowCssom(summary)

    const cache = new TranslationCache()
    let engineCalls = 0
    const queue = new TranslationQueue(cache, async ({ items }) => {
      engineCalls += 1
      return items.map((it) => `译文:${it.text}`)
    })

    const cacheHits: number[] = []
    const session = new PageTranslatorSession({
      sendMessage: async <T = unknown>(message: RuntimeMessage): Promise<T> => {
        if (message.type === "GET_SETTINGS") {
          return {
            ...DEFAULT_SETTINGS,
            autoTranslateDynamic: false,
            mainContentOnly: false,
            enableCache: true,
          } as T
        }
        if (message.type === "TRANSLATE_BATCH") {
          const res = await executeTranslateBatchResponse(queue, {
            scopeKey: message.scopeKey,
            host: message.host,
            sourceLang: message.sourceLang,
            targetLang: message.targetLang,
            engine: message.engine,
            enableCache: message.enableCache,
            items: message.items,
          })
          if (res.ok) cacheHits.push(res.fromCacheCount)
          return res as T
        }
        if (message.type === "CANCEL_SCOPE") {
          return { cancelled: queue.cancelScopes.cancel(message.scopeKey) } as T
        }
        return { ok: true } as T
      },
    })

    const waitUntilIdleOrTranslated = async (expected: string) => {
      for (let i = 0; i < 40; i += 1) {
        if (session.getSnapshot().status === expected) return
        await new Promise((r) => setTimeout(r, 10))
      }
    }

    try {
      // Pass 1: fresh translate unlocks summary & mounts bilingual wrapper
      await session.toggle()
      await waitUntilIdleOrTranslated("translated")
      expect(summary.style.getPropertyValue("max-height")).toBe("none")
      expect(summary.clientHeight).toBe(120)
      expect(summary.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toContain("译文:")
      expect(engineCalls).toBe(1)

      // Revert: restores exact clean inline styles (must NOT leave overflow-y: visible !important)
      await session.toggle()
      await waitUntilIdleOrTranslated("idle")
      expect(summary.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
      expect(summary.style.cssText).toBe("")
      expect(globalThis.getComputedStyle(summary).overflowY).toBe("hidden")

      // Pass 2 (cache hit): MUST unlock summary again and render bilingual wrapper
      await session.toggle()
      await waitUntilIdleOrTranslated("translated")
      expect(cacheHits.some((n) => n > 0)).toBe(true)
      expect(engineCalls).toBe(1)
      expect(summary.style.getPropertyValue("max-height")).toBe("none")
      expect(summary.clientHeight).toBe(120)
      expect(summary.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toContain("译文:")
    } finally {
      await session.revert()
      vi.unstubAllGlobals()
    }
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

    manager.revertAll()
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

      manager.revertAll()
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

  it("blocks dynamic mutations inside excluded ancestors (<pre><code>, contenteditable, .monaco-editor, translate=no)", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    const submittedTexts: string[] = []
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
            submittedTexts.push(...texts)
            cb?.({
              ok: true,
              translations: texts.map((t) => `ZH:${t}`),
              fromCacheCount: 0,
            })
          } else {
            cb?.({ ok: true })
          }
        },
      },
    })

    try {
      document.body.innerHTML = `
        <main>
          <p id="normal-p">Initial prose paragraph.</p>
          <pre><code id="stream-code"></code></pre>
          <div id="rich-editor" contenteditable="plaintext-only"></div>
          <div class="monaco-editor" id="monaco"></div>
          <div id="no-trans" translate="no"></div>
        </main>
      `
      const session = new PageTranslatorSession()
      await session.toggle()
      await vi.advanceTimersByTimeAsync(30)
      expect(submittedTexts).toEqual(["Initial prose paragraph."])

      // Simulate streaming code tokens, user typing in contenteditable, Monaco line mount, and translate=no child mount
      const codeSpan = document.createElement("span")
      codeSpan.textContent = "Initialize connection pool before serving requests"
      document.getElementById("stream-code")!.appendChild(codeSpan)

      const draftP = document.createElement("p")
      draftP.textContent = "User typing draft sentence inside plaintext-only editor"
      document.getElementById("rich-editor")!.appendChild(draftP)

      const monacoLine = document.createElement("div")
      monacoLine.textContent = "export async function runPipeline() { return true }"
      document.getElementById("monaco")!.appendChild(monacoLine)

      const skippedChild = document.createElement("p")
      skippedChild.textContent = "Protected widget sentence inside translate=no"
      document.getElementById("no-trans")!.appendChild(skippedChild)

      await vi.advanceTimersByTimeAsync(1500)
      expect(submittedTexts).toEqual(["Initial prose paragraph."])
      expect(document.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(1)

      await session.revert()
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it("preserves translations on #hash anchor jumps while resetting on pushState or root unmount", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    vi.stubGlobal("chrome", {
      storage: {
        onChanged: {
          addListener: () => undefined,
          removeListener: () => undefined,
        },
      },
      runtime: {
        onMessage: {
          addListener: () => undefined,
          removeListener: () => undefined,
        },
        sendMessage: async (message: { type: string; items?: Array<{ text: string }> }) => {
          if (message.type === "GET_SETTINGS") {
            return { ...DEFAULT_SETTINGS, autoTranslateDynamic: true, mainContentOnly: true }
          }
          if (message.type === "TRANSLATE_BATCH") {
            const texts = (message.items ?? []).map((it) => it.text)
            return {
              ok: true,
              translations: texts.map((t) => `ZH:${t}`),
              fromCacheCount: 0,
            }
          }
          return { ok: true }
        },
      },
    })

    const origHref = window.location.href
    try {
      window.history.replaceState(null, "", "/docs/guide")
      document.body.innerHTML = `
        <main>
          <article id="doc-art">
            <p>${"Comprehensive documentation guide paragraph for Safari WebKit extensions. ".repeat(3)}</p>
          </article>
        </main>
      `
      const session = new PageTranslatorSession()
      const unbind = (await import("@/content/session")).bindSessionNavigationLifecycle(session)
      try {
        await session.toggle()
        await new Promise((r) => setTimeout(r, 30))
        expect(session.getSnapshot().status).toBe("translated")
        expect(document.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(1)

        // Clicking TOC #anchor fires popstate/hashchange -> MUST NOT wipe page translations
        window.history.pushState(null, "", "/docs/guide#installation")
        window.dispatchEvent(new PopStateEvent("popstate"))
        await new Promise((r) => setTimeout(r, 20))
        expect(session.getSnapshot().status).toBe("translated")
        expect(document.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(1)

        // Real SPA route navigation via history.pushState -> MUST revert and reset status to idle
        window.history.pushState(null, "", "/docs/api-reference")
        await new Promise((r) => setTimeout(r, 30))
        expect(session.getSnapshot().status).toBe("idle")
        expect(document.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(0)

        // Translate again, then unmount <article> without calling isolated-world pushState -> root guard resets to idle
        await session.toggle()
        await new Promise((r) => setTimeout(r, 30))
        expect(session.getSnapshot().status).toBe("translated")
        document.getElementById("doc-art")!.remove()
        const nextArt = document.createElement("article")
        nextArt.innerHTML = `<p>${"Fresh SPA page article content after main-world swap. ".repeat(3)}</p>`
        document.querySelector("main")!.appendChild(nextArt)
        await new Promise((r) => setTimeout(r, 30))
        expect(session.getSnapshot().status).toBe("idle")
      } finally {
        unbind()
      }
    } finally {
      window.history.replaceState(null, "", origHref)
      vi.unstubAllGlobals()
    }
  })

  it("keeps nested child translations alive on parent dynamic append and prevents stale background-tab rAF overwrites", async () => {
    vi.useFakeTimers()
    const rafQueue: FrameRequestCallback[] = []
    let holdRaf = false
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      if (holdRaf) {
        rafQueue.push(cb)
        return rafQueue.length
      }
      cb(0)
      return 1
    })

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
            cb?.({
              ok: true,
              translations: texts.map((t) => `ZH:${t}`),
              fromCacheCount: 0,
            })
          } else {
            cb?.({ ok: true })
          }
        },
      },
    })

    try {
      // Part 1: Nested <li> dynamic append must NOT orphan existing child translations
      document.body.innerHTML = `
        <ul id="tree">
          <li id="parent-li">
            Parent task overview
            <ul id="sublist">
              <li id="child-1">First subtask item</li>
            </ul>
          </li>
        </ul>
      `
      const session = new PageTranslatorSession()
      await session.toggle()
      await vi.advanceTimersByTimeAsync(40)

      const child1 = document.getElementById("child-1")!
      expect(child1.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe(
        "ZH:First subtask item",
      )

      const child2 = document.createElement("li")
      child2.id = "child-2"
      child2.textContent = "Second subtask item"
      document.getElementById("sublist")!.appendChild(child2)

      await vi.advanceTimersByTimeAsync(1300)
      expect(child1.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe(
        "ZH:First subtask item",
      )
      expect(child2.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe(
        "ZH:Second subtask item",
      )
      await session.revert()

      // Part 2: Paused background-tab rAF must discard superseded commit on same Text node
      holdRaf = true
      document.body.innerHTML = `<p id="bg-stream">Partial sentence</p>`
      const bgP = document.getElementById("bg-stream")!
      const textNode = bgP.firstChild as Text
      const rm = new RenderManager()
      const styles = createStyleCache()

      const makeUnit = (): TranslationUnit => ({
        id: "u-bg",
        container: bgP,
        nodes: [textNode],
        isInlineContainer: false,
        preserveLineBreaks: false,
        anchorNode: textNode,
      })

      rm.commitBilingual({
        unit: makeUnit(),
        translatedText: "半截旧译文",
        payload: extractInlineAtomPayload([textNode], DEFAULT_SETTINGS.skipRules),
        styleCache: styles,
      })
      expect(rafQueue).toHaveLength(1)

      // Stream finishes in background before rAF fires -> clearContainer + re-commit on same Text node
      textNode.nodeValue = "Partial sentence now complete."
      rm.clearContainer(bgP)
      rm.commitBilingual({
        unit: makeUnit(),
        translatedText: "完整新译文。",
        payload: extractInlineAtomPayload([textNode], DEFAULT_SETTINGS.skipRules),
        styleCache: styles,
      })

      while (rafQueue.length > 0) {
        rafQueue.shift()!(0)
      }
      expect(
        Array.from(bgP.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).map((el) => el.textContent),
      ).toEqual(["完整新译文。"])
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it("reverts partial translations on toggle() from error state, skips split storm on HTTP 400, and clears dynamic-skip on revert", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    let batchCallCount = 0
    let failMode: "partial-500" | "http-400" = "http-400"

    const session = new PageTranslatorSession({
      sendMessage: async <T = unknown>(msg: RuntimeMessage): Promise<T> => {
        if (msg.type === "GET_SETTINGS") {
          return { ...DEFAULT_SETTINGS, autoTranslateDynamic: false, mainContentOnly: false } as T
        }
        if (msg.type === "TRANSLATE_BATCH") {
          batchCallCount += 1
          if (failMode === "http-400") {
            return {
              ok: false,
              error: "HTTP 400 Bad Request: invalid model parameter",
              aborted: false,
              retryable: false,
              errorKind: "http",
            } as T
          }
          if (batchCallCount === 1) {
            return {
              ok: true,
              translations: msg.items.map((it) => `ZH:${it.text}`),
              fromCacheCount: 0,
            } as T
          }
          return {
            ok: false,
            error: "Network error: connection dropped mid-page",
            aborted: false,
            retryable: true,
            errorKind: "network",
          } as T
        }
        return { ok: true } as T
      },
    })

    try {
      // 1) Non-retryable HTTP 400 fails in exactly 1 request without 120ms retry or 4x single-item split
      document.body.innerHTML = `
        <main>
          <p>First paragraph</p>
          <p>Second paragraph</p>
          <p>Third paragraph</p>
        </main>
      `
      await session.toggle()
      await new Promise((r) => setTimeout(r, 40))
      expect(batchCallCount).toBe(1)
      expect(session.getSnapshot().status).toBe("error")

      // 2) Partial translation followed by fatal error -> toggle() reverts rendered paragraphs cleanly
      failMode = "partial-500"
      batchCallCount = 0
      document.body.innerHTML = `
        <main>
          <p>Paragraph 1</p><p>Paragraph 2</p><p>Paragraph 3</p><p>Paragraph 4</p>
          <p>Paragraph 5</p><p>Paragraph 6</p>
        </main>
      `
      await session.toggle()
      await new Promise((r) => setTimeout(r, 60))
      expect(session.getSnapshot().status).toBe("error")
      expect(session.getSnapshot().translatedCount).toBe(4)
      expect(document.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(4)

      const revertedSnap = await session.toggle()
      expect(revertedSnap.status).toBe("idle")
      expect(document.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(0)

      // 3) StableWindowTracker.reset() clears data-st-dynamic-skip attribute
      const tracker = new StableWindowTracker()
      const noisy = document.querySelector("p")!
      for (let i = 0; i < MAX_REPEAT_TRANSLATIONS; i += 1) {
        tracker.markTranslated(noisy)
      }
      tracker.recordMutation(noisy, 20, 1000)
      tracker.recordMutation(noisy, 25, 2000)
      expect(noisy.hasAttribute(DYNAMIC_SKIP_ATTR)).toBe(true)
      tracker.reset()
      expect(noisy.hasAttribute(DYNAMIC_SKIP_ATTR)).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("enforces MAX_REPEAT_TRANSLATIONS on nested inline mutations, re-translates equal-length and removed-node edits, and keeps translatedCount exact", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    const batchTexts: string[] = []
    const session = new PageTranslatorSession({
      sendMessage: async <T = unknown>(msg: RuntimeMessage): Promise<T> => {
        if (msg.type === "GET_SETTINGS") {
          return { ...DEFAULT_SETTINGS, autoTranslateDynamic: true, mainContentOnly: false } as T
        }
        if (msg.type === "TRANSLATE_BATCH") {
          const texts = msg.items.map((it) => it.text)
          batchTexts.push(...texts)
          return {
            ok: true,
            translations: texts.map((t) => `ZH:${t}`),
            fromCacheCount: 0,
          } as T
        }
        return { ok: true } as T
      },
    })

    try {
      document.body.innerHTML = `<main><p id="status-p">Status: <span id="status-val">Running</span><span id="extra-clause"> now</span></p></main>`
      const p = document.getElementById("status-p")!
      const valSpan = document.getElementById("status-val")!
      const extraSpan = document.getElementById("extra-clause")!

      await session.toggle()
      await vi.advanceTimersByTimeAsync(30)
      expect(p.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe("ZH:Status: Running now")
      expect(session.getSnapshot().translatedCount).toBe(1)

      // 1) Equal-length text replacement ("Running" -> "Stopped", both 7 chars) MUST clear old wrapper and re-translate
      valSpan.firstChild!.nodeValue = "Stopped"
      await vi.advanceTimersByTimeAsync(1300)
      expect(p.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe("ZH:Status: Stopped now")
      expect(session.getSnapshot().translatedCount).toBe(1)

      // 2) Pure child node removal (`removedNodes` with empty `addedNodes`) MUST re-translate and keep translatedCount === 1
      extraSpan.remove()
      await vi.advanceTimersByTimeAsync(1300)
      expect(p.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe("ZH:Status: Stopped")
      expect(session.getSnapshot().translatedCount).toBe(1)

      // 3) Repeated nested <span> updates beyond MAX_REPEAT_TRANSLATIONS (5) MUST trip data-st-dynamic-skip on <p>
      for (let i = 1; i <= 6; i += 1) {
        valSpan.firstChild!.nodeValue = `Tick ${"x".repeat(i)}`
        await vi.advanceTimersByTimeAsync(1300)
      }
      expect(p.getAttribute(DYNAMIC_SKIP_ATTR)).toBe("stable-window")
      expect(batchTexts.length).toBeLessThanOrEqual(MAX_REPEAT_TRANSLATIONS)

      await session.revert()
      expect(p.hasAttribute(DYNAMIC_SKIP_ATTR)).toBe(false)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it("isolates nested block appends from ancestor translated containers and guards deferredTimer/flushBatch streaming races", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    const batchTexts: string[] = []
    const session = new PageTranslatorSession({
      sendMessage: async <T = unknown>(msg: RuntimeMessage): Promise<T> => {
        if (msg.type === "GET_SETTINGS") {
          return { ...DEFAULT_SETTINGS, autoTranslateDynamic: true, mainContentOnly: false } as T
        }
        if (msg.type === "TRANSLATE_BATCH") {
          const texts = msg.items.map((it) => it.text)
          batchTexts.push(...texts)
          return {
            ok: true,
            translations: texts.map((t) => `ZH:${t}`),
            fromCacheCount: 0,
          } as T
        }
        return { ok: true } as T
      },
    })

    try {
      // 1) Appending 6 child <li> blocks inside a translated parent <li> must NOT re-translate parent/siblings or trip MAX_REPEAT_TRANSLATIONS
      document.body.innerHTML = `
        <ul id="comment-tree">
          <li id="root-comment">
            Root thread discussion starter
            <ul id="reply-list">
              <li id="reply-1">Reply item one</li>
            </ul>
          </li>
        </ul>
      `
      const rootComment = document.getElementById("root-comment")!
      const replyList = document.getElementById("reply-list")!

      await session.toggle()
      await vi.advanceTimersByTimeAsync(40)
      expect(batchTexts.map((t) => t.trim())).toEqual([
        "Root thread discussion starter",
        "Reply item one",
      ])

      for (let i = 2; i <= 7; i += 1) {
        const li = document.createElement("li")
        li.id = `reply-${i}`
        li.textContent = `Reply item number ${i}`
        replyList.appendChild(li)
        await vi.advanceTimersByTimeAsync(120)
      }

      expect(rootComment.hasAttribute(DYNAMIC_SKIP_ATTR)).toBe(false)
      expect(batchTexts.filter((t) => t.trim() === "Root thread discussion starter")).toHaveLength(1)
      expect(batchTexts.filter((t) => t.trim() === "Reply item one")).toHaveLength(1)
      expect(document.getElementById("reply-7")?.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe(
        "ZH:Reply item number 7",
      )
      expect(session.getSnapshot().translatedCount).toBe(8)

      await session.revert()

      // 2) Streaming token arriving 30ms before deferredTimer fires must NOT prematurely flush in flushBatch 20ms later
      batchTexts.length = 0
      document.body.innerHTML = `<main><p id="race-stream">Initial sentence</p></main>`
      const streamP = document.getElementById("race-stream")!

      await session.toggle()
      await vi.advanceTimersByTimeAsync(30)
      expect(batchTexts).toEqual(["Initial sentence"])

      streamP.firstChild!.nodeValue = "Initial sentence chunk one"
      await vi.advanceTimersByTimeAsync(50) // flushBatch runs -> schedules deferredTimer for +1100ms

      await vi.advanceTimersByTimeAsync(1070) // 30ms before deferredTimer fires!
      streamP.firstChild!.nodeValue = "Initial sentence chunk one chunk two"
      // Advance 60ms so deferredTimer (+30ms) AND flushBatch (+50ms) both run while stream is still warm
      await vi.advanceTimersByTimeAsync(60)
      expect(batchTexts).toEqual(["Initial sentence"])

      // After full quiet STABLE_WINDOW_MS, it translates exactly once
      await vi.advanceTimersByTimeAsync(1150)
      expect(batchTexts).toEqual(["Initial sentence", "Initial sentence chunk one chunk two"])

      await session.revert()
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it("resets on isolated-world body.replaceWith and skip-page SPA transitions, holds translating during concurrent passes, and clears open Shadow DOM", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    let delaySlowBatch = false
    const slowGate: { release: (() => void) | null } = { release: null }

    const session = new PageTranslatorSession({
      sendMessage: async <T = unknown>(msg: RuntimeMessage): Promise<T> => {
        if (msg.type === "GET_SETTINGS") {
          return { ...DEFAULT_SETTINGS, autoTranslateDynamic: false, mainContentOnly: true } as T
        }
        if (msg.type === "TRANSLATE_BATCH") {
          if (delaySlowBatch) {
            await new Promise<void>((r) => {
              slowGate.release = r
            })
          }
          return {
            ok: true,
            translations: msg.items.map((it) => `ZH:${it.text.slice(0, 20)}`),
            fromCacheCount: 0,
          } as T
        }
        return { ok: true } as T
      },
    })

    const origHref = window.location.href
    try {
      // 1) Empty/skipped page early return still watches documentElement and clears skippedReason on SPA route change
      window.history.replaceState(null, "", "/spa-empty")
      const detachedBody = document.body
      detachedBody.remove()
      await session.toggle()
      expect(session.getSnapshot().skippedReason).toBe("empty-document")

      document.documentElement.appendChild(detachedBody)
      detachedBody.innerHTML = `<main><article><p>${"Valid article prose after SPA navigation from empty shell. ".repeat(4)}</p></article></main>`
      // Simulate main-world URL change without calling wrapped history.pushState (use replaceState before bindSessionNavigationLifecycle)
      window.history.replaceState(null, "", "/spa-page-1")
      document.title = "SPA Page 1"
      await new Promise((r) => setTimeout(r, 25))
      expect(session.getSnapshot().skippedReason).toBeNull()

      // 2) Astro/HTMX-style document.body.replaceWith(newBody) + main-world URL change resets status to idle
      await session.toggle()
      await new Promise((r) => setTimeout(r, 30))
      expect(session.getSnapshot().status).toBe("translated")

      window.history.replaceState(null, "", "/spa-page-2")
      const nextBody = document.createElement("body")
      nextBody.innerHTML = `<main><article><p id="p2">${"Second page article after full body swap in isolated world. ".repeat(4)}</p></article></main>`
      document.body.replaceWith(nextBody)
      await new Promise((r) => setTimeout(r, 25))
      expect(session.getSnapshot().status).toBe("idle")

      // 3) Concurrent translateSubtrees pass keeps status === "translating" until all pending batches settle
      await session.toggle()
      await new Promise((r) => setTimeout(r, 25))
      await session.revert()

      document.body.innerHTML = `
        <main>
          <article>
            <p id="fast-p">${"Primary fast paragraph inside main article container. ".repeat(4)}</p>
          </article>
          <div id="extra-sub"><p>Concurrent revealed subtree paragraph</p></div>
        </main>
      `
      const startPromise = session.toggle()
      delaySlowBatch = true
      const concurrentSub = session.translateSubtrees([document.getElementById("extra-sub")!])
      await startPromise
      await new Promise((r) => setTimeout(r, 30))
      // Initial pass finished, but concurrentSub is still awaiting releaseSlowBatch -> status MUST remain "translating"
      expect(session.getSnapshot().status).toBe("translating")
      delaySlowBatch = false
      slowGate.release?.()
      await concurrentSub
      await new Promise((r) => setTimeout(r, 20))
      expect(session.getSnapshot().status).toBe("translated")
      await session.revert()

      // 4) RenderManager.clearContainer penetrates open ShadowRoot boundaries
      document.body.innerHTML = `<div id="outer-card"><span id="shadow-host"></span></div>`
      const outerCard = document.getElementById("outer-card")!
      const shadowHost = document.getElementById("shadow-host")!
      const sr = shadowHost.attachShadow({ mode: "open" })
      const shadowP = document.createElement("p")
      shadowP.textContent = "Paragraph inside open ShadowRoot"
      sr.appendChild(shadowP)

      const { collectTranslationUnits } = await import("@/content/dom/traversal")
      const styles = createStyleCache()
      const collected = await collectTranslationUnits({
        root: outerCard,
        rules: DEFAULT_SETTINGS.skipRules,
        styleCache: styles,
      })
      const rm = new RenderManager()
      for (const u of collected.units) {
        rm.commitBilingual({
          unit: u,
          translatedText: "Shadow 内部译文",
          payload: extractInlineAtomPayload(u.nodes, DEFAULT_SETTINGS.skipRules, styles),
          styleCache: styles,
        })
      }
      expect(sr.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe("Shadow 内部译文")
      const clearedEls = rm.clearContainer(outerCard)
      expect(clearedEls).toContain(shadowP)
      expect(sr.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()

      // 5) Preserves CSS custom property shorthands (`padding: var(--card-pad)`) and releases clamp locks on clearContainer
      const rawCardStyle =
        "padding: var(--card-pad); -webkit-line-clamp: 2; display: -webkit-box; overflow: hidden;"
      const rawLine1Style = "font-size: 14px; line-height: 36px; padding: var(--row-pad);"
      document.body.innerHTML = `
        <div id="var-card" style="${rawCardStyle}">
          <p id="var-p1" style="${rawLine1Style}">First clamped row</p>
          <p id="var-p2">Second clamped row</p>
        </div>
      `
      const varCard = document.getElementById("var-card")!
      const varP1 = document.getElementById("var-p1")!
      const varP2 = document.getElementById("var-p2")!
      const rmVar = new RenderManager()
      const varStyles = createStyleCache()
      const u1: TranslationUnit = {
        id: "var-u1",
        container: varP1,
        nodes: [varP1.firstChild as Text],
        isInlineContainer: false,
        preserveLineBreaks: false,
        anchorNode: varP1.firstChild as Text,
      }
      const u2: TranslationUnit = {
        id: "var-u2",
        container: varP2,
        nodes: [varP2.firstChild as Text],
        isInlineContainer: false,
        preserveLineBreaks: false,
        anchorNode: varP2.firstChild as Text,
      }

      rmVar.commitBilingual({
        unit: u1,
        translatedText: "第一行译文",
        payload: extractInlineAtomPayload(u1.nodes, DEFAULT_SETTINGS.skipRules, varStyles),
        styleCache: varStyles,
      })
      rmVar.commitBilingual({
        unit: u2,
        translatedText: "第二行译文",
        payload: extractInlineAtomPayload(u2.nodes, DEFAULT_SETTINGS.skipRules, varStyles),
        styleCache: varStyles,
      })
      expect(varCard.getAttribute("data-st-clamp-unlocked")).toBe("1")
      expect(varP1.getAttribute("data-st-clamp-unlocked")).toBe("1")

      // Clearing p1 restores p1's `padding: var(--row-pad)` immediately while keeping shared ancestor unlocked for p2
      rmVar.clearContainer(varP1)
      expect(varP1.hasAttribute("data-st-clamp-unlocked")).toBe(false)
      expect(varP1.getAttribute("style")).toBe(rawLine1Style)
      expect(varCard.getAttribute("data-st-clamp-unlocked")).toBe("1")

      // Clearing p2 releases the last owner on varCard and restores `padding: var(--card-pad)` verbatim
      rmVar.clearContainer(varP2)
      expect(varCard.hasAttribute("data-st-clamp-unlocked")).toBe(false)
      expect(varCard.getAttribute("style")).toBe(rawCardStyle)
      expect(rmVar.hasActiveChanges()).toBe(false)
    } finally {
      session.dispose()
      window.history.replaceState(null, "", origHref)
      vi.unstubAllGlobals()
    }
  })

  it("preserves streamed text across in-flight translation-only swaps, coalesces empty-block inline streams + code atoms, protects host inline style edits, and keeps idle observer count at zero", async () => {
    vi.useFakeTimers()
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    // 1) ClampManager secondary unlock preserves host-page inline style mutations made after initial unlock
    document.body.innerHTML = `<div id="anim-card" style="opacity: 0.2; overflow: hidden; max-height: 36px"><p id="ap1">Row one</p><p id="ap2">Row two</p></div>`
    const animCard = document.getElementById("anim-card")!
    const ap1 = document.getElementById("ap1")!
    const ap2 = document.getElementById("ap2")!
    const cm = new ClampManager()
    const plan1 = cm.inspect(ap1)
    const plan2 = cm.inspect(ap2)
    cm.applyPlan(plan1, ap1)
    animCard.style.opacity = "1"
    cm.applyPlan(plan2, ap2)
    cm.restoreAll()
    expect(animCard.style.opacity).toBe("1")
    expect(animCard.style.overflow).toBe("hidden")
    expect(animCard.style.maxHeight).toBe("36px")

    // 2) Zero idle documentElement MutationObservers at startup and after revert; single observer while active
    const OrigMO = globalThis.MutationObserver
    const activeDocObservers = new Set<MutationObserver>()
    class CountingMO extends OrigMO {
      override observe(target: Node, options?: MutationObserverInit): void {
        if (target === document.documentElement) activeDocObservers.add(this)
        super.observe(target, options)
      }
      override disconnect(): void {
        activeDocObservers.delete(this)
        super.disconnect()
      }
    }
    vi.stubGlobal("MutationObserver", CountingMO)

    try {
      // 3) translation-only mode: in-flight response never clobbers streamed text or loses tail on revert
      document.body.innerHTML = `<main><p id="swap-stream">Hello</p></main>`
      const swapStreamP = document.getElementById("swap-stream")!
      const swapSession = new PageTranslatorSession({
        sendMessage: async <T = unknown>(msg: RuntimeMessage): Promise<T> => {
          if (msg.type === "GET_SETTINGS") {
            return {
              ...DEFAULT_SETTINGS,
              displayMode: "translation-only",
              autoTranslateDynamic: true,
              mainContentOnly: false,
            } as T
          }
          if (msg.type === "TRANSLATE_BATCH") {
            await new Promise((r) => setTimeout(r, 150))
            return {
              ok: true,
              translations: msg.items.map((it) => `ZH(${it.text})`),
              fromCacheCount: 0,
            } as T
          }
          return { ok: true } as T
        },
      })
      const unbindNav = (await import("@/content/session")).bindSessionNavigationLifecycle(
        swapSession,
      )
      expect(activeDocObservers.size).toBe(0)

      await swapSession.toggle()
      expect(activeDocObservers.size).toBe(1)

      await vi.advanceTimersByTimeAsync(50)
      swapStreamP.firstChild!.nodeValue = "Hello world, full streamed sentence."

      // At +150ms stale "ZH(Hello)" arrives -> must be dropped without clobbering live text
      await vi.advanceTimersByTimeAsync(120)
      expect(swapStreamP.textContent).toBe("Hello world, full streamed sentence.")

      // After StableWindow settles, full streamed sentence translates cleanly
      await vi.advanceTimersByTimeAsync(1350)
      expect(swapStreamP.textContent).toBe("ZH(Hello world, full streamed sentence.)")

      // Reverting restores the full streamed English sentence with zero lost words, and disconnects route observer
      await swapSession.revert()
      expect(swapStreamP.textContent).toBe("Hello world, full streamed sentence.")
      expect(activeDocObservers.size).toBe(0)
      unbindNav()

      // 4) Dynamic empty <p> inline element streaming + appending <code> atom to already-translated <p>
      const bilingualBatches: string[][] = []
      document.body.innerHTML = `<main><div id="chat-box"></div><p id="cmd-p">Please run the command </p></main>`
      const biSession = new PageTranslatorSession({
        sendMessage: async <T = unknown>(msg: RuntimeMessage): Promise<T> => {
          if (msg.type === "GET_SETTINGS") {
            return {
              ...DEFAULT_SETTINGS,
              displayMode: "bilingual",
              autoTranslateDynamic: true,
              mainContentOnly: false,
            } as T
          }
          if (msg.type === "TRANSLATE_BATCH") {
            const texts = msg.items.map((it) => it.text)
            bilingualBatches.push(texts)
            return {
              ok: true,
              translations: texts.map((t) => `ZH[${t}]`),
              fromCacheCount: 0,
            } as T
          }
          return { ok: true } as T
        },
      })

      await biSession.toggle()
      await vi.advanceTimersByTimeAsync(40)

      const dynP = document.createElement("p")
      document.getElementById("chat-box")!.appendChild(dynP)
      await vi.advanceTimersByTimeAsync(60)
      for (const [tag, txt] of [
        ["span", "First part "],
        ["strong", "important"],
        ["span", " conclusion."],
      ] as const) {
        const el = document.createElement(tag)
        el.textContent = txt
        dynP.appendChild(el)
        await vi.advanceTimersByTimeAsync(70)
      }

      const cmdP = document.getElementById("cmd-p")!
      const codeAtom = document.createElement("code")
      codeAtom.textContent = "npm test"
      cmdP.appendChild(codeAtom)

      await vi.advanceTimersByTimeAsync(1300)

      // dynP has ONE unified wrapper on <p> (no per-span wrappers inside <span>/<strong>)
      expect(dynP.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(1)
      expect(dynP.querySelector("span")?.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
      expect(dynP.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe(
        "ZH[First part important conclusion.]",
      )

      // cmdP re-translated with inline <code> atom restored inside wrapper and mounted at the end of <p>
      expect(cmdP.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)).toHaveLength(1)
      expect(cmdP.lastElementChild?.classList.contains(BILINGUAL_WRAPPER_CLASS)).toBe(true)
      expect(cmdP.querySelector(`.${BILINGUAL_WRAPPER_CLASS} code`)?.textContent).toBe("npm test")
      expect(bilingualBatches.flat()).toContain("Please run the command {{0}}")

      await biSession.revert()
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})
