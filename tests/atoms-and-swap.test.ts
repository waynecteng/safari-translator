// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import { DEFAULT_SETTINGS } from "@/shared/config"
import {
  extractInlineAtomPayload,
  restoreInlineAtoms,
  sanitizeAtomClone,
} from "@/content/dom/atoms"
import {
  BILINGUAL_WRAPPER_CLASS,
  createStyleCache,
  isInlineAtomElement,
} from "@/content/dom/filter"
import { RenderManager } from "@/content/dom/render"
import {
  applySwapPlan,
  buildSwapPlan,
  extractFallbackBilingualInput,
  restoreSwapPlan,
} from "@/content/dom/swap"
import { collectTranslationUnits, type TranslationUnit } from "@/content/dom/traversal"

function buildUnit(html: string): { p: HTMLElement; unit: TranslationUnit } {
  const host = document.createElement("div")
  host.innerHTML = `<p>${html}</p>`
  const p = host.firstElementChild as HTMLElement
  const nodes = Array.from(p.childNodes).filter(
    (n): n is Text | Element => n.nodeType === 1 || n.nodeType === 3,
  )
  const first = nodes[0]!
  return {
    p,
    unit: {
      id: "u-1",
      container: p,
      nodes: [first, ...nodes.slice(1)],
      isInlineContainer: false,
      preserveLineBreaks: false,
      anchorNode: nodes[nodes.length - 1]!,
    },
  }
}

describe("inline atoms extraction and audit", () => {
  it("avoids literal {{n}} token collisions in source text", () => {
    const { unit } = buildUnit("Use {{1}} syntax and run <code>git status</code> today.")
    const payload = extractInlineAtomPayload(unit.nodes, DEFAULT_SETTINGS.skipRules)

    expect(payload.baseIndex).toBe(2)
    expect(payload.requestText).toBe("Use {{1}} syntax and run {{2}} today.")
    expect(payload.filterText).toBe("Use {{1}} syntax and run  today.")
    expect(payload.atoms).toHaveLength(1)

    const restored = restoreInlineAtoms("使用 {{1}} 语法并运行 {{2}}。", payload)
    expect(restored.ok).toBe(true)
    if (restored.ok) {
      expect(restored.parts).toEqual([
        { kind: "text", value: "使用 {{1}} 语法并运行 " },
        { kind: "atom", element: expect.any(Element) },
        { kind: "text", value: "。" },
      ])
    }
  })

  it("rejects duplicated or dropped atom markers and strips unsafe descendants", () => {
    const { unit } = buildUnit(
      'Formula <span class="katex"><span class="katex-mathml">hidden</span>x^2<script>bad()</script></span> ends.',
    )
    const payload = extractInlineAtomPayload(unit.nodes, DEFAULT_SETTINGS.skipRules)

    const missing = restoreInlineAtoms("公式结束。", payload)
    expect(missing.ok).toBe(false)

    const dup = restoreInlineAtoms("公式 {{0}} 和 {{0}}。", payload)
    expect(dup.ok).toBe(false)

    const valid = restoreInlineAtoms("公式 {{0}} 结束。", payload)
    expect(valid.ok).toBe(true)
    if (valid.ok && valid.parts[1]?.kind === "atom") {
      expect(valid.parts[1].element.querySelector("script")).toBeNull()
      expect(valid.parts[1].element.querySelector(".katex-mathml")).toBeNull()
    }
  })

  it("falls back cleanly if page source literally contains U+FFFC", () => {
    const { unit } = buildUnit("Literal \uFFFC sentinel and <code>npm test</code> here.")
    const payload = extractInlineAtomPayload(unit.nodes, DEFAULT_SETTINGS.skipRules)
    expect(payload.atoms).toEqual([])
    expect(payload.requestText).toContain("npm test")
  })

  it("strips id, inline on* handlers, and dangerous javascript:/data:text/html URLs from cloned atoms", () => {
    const { unit } = buildUnit(
      'Click <span class="notranslate" id="badge-1" onclick="evil()"><a href=" \tJaVaScRiPt:alert(1)" xlink:href="vbscript:msgbox(1)">bad</a><a href="https://example.com/docs">safe</a><svg><use href="javascript:xss()" xlink:href="data:text/html,<script>1</script>"></use></svg><img id="logo-1" src="x.png" onload="track()" onerror="fail()"></span> now.',
    )
    const payload = extractInlineAtomPayload(unit.nodes, DEFAULT_SETTINGS.skipRules)
    const restored = restoreInlineAtoms("现在点击 {{0}}。", payload)
    expect(restored.ok).toBe(true)
    if (restored.ok && restored.parts[1]?.kind === "atom") {
      const clone = restored.parts[1].element
      expect(clone.hasAttribute("id")).toBe(false)
      expect(clone.hasAttribute("onclick")).toBe(false)
      const anchors = clone.querySelectorAll("a")
      expect(anchors[0]?.hasAttribute("href")).toBe(false)
      expect(anchors[0]?.hasAttribute("xlink:href")).toBe(false)
      expect(anchors[1]?.getAttribute("href")).toBe("https://example.com/docs")
      const useEl = clone.querySelector("use")!
      expect(useEl.hasAttribute("href")).toBe(false)
      expect(useEl.hasAttribute("xlink:href")).toBe(false)
      const img = clone.querySelector("img")!
      expect(img.hasAttribute("id")).toBe(false)
      expect(img.hasAttribute("onload")).toBe(false)
      expect(img.hasAttribute("onerror")).toBe(false)
    }
  })

  it("strips dangerous URLs obfuscated with embedded tabs, CR/LF newlines, or control characters per WHATWG URL rules", () => {
    const { unit } = buildUnit(
      'Open <span class="notranslate"><a href="java\tscript:alert(1)" xlink:href="vb\nscript:msgbox(1)">a1</a><a href="java\r\nscript:evil()" formaction=" \tdata:\ntext/html;base64,PHNjcmlwdD4xPC9zY3JpcHQ+">a2</a><a href="https://example.com/safe">ok</a></span> here.',
    )
    const payload = extractInlineAtomPayload(unit.nodes, DEFAULT_SETTINGS.skipRules)
    const restored = restoreInlineAtoms("打开 {{0}}。", payload)
    expect(restored.ok).toBe(true)
    if (restored.ok && restored.parts[1]?.kind === "atom") {
      const clone = restored.parts[1].element
      const anchors = clone.querySelectorAll("a")
      expect(anchors[0]?.hasAttribute("href")).toBe(false)
      expect(anchors[0]?.hasAttribute("xlink:href")).toBe(false)
      expect(anchors[1]?.hasAttribute("href")).toBe(false)
      expect(anchors[1]?.hasAttribute("formaction")).toBe(false)
      expect(anchors[2]?.getAttribute("href")).toBe("https://example.com/safe")
    }
  })

  it("blocks script/style/textarea/form/media notranslate tags from InlineAtom extraction while preserving svg/math/mjx-container", async () => {
    const host = document.createElement("div")
    host.innerHTML = `
      <div id="mixed">
        Read carefully
        <script translate="no">window.__SECRET = "s3cr3t";</script>
        <style class="notranslate">.leak { color: red; }</style>
        <textarea translate="no">Private draft note</textarea>
        <input class="notranslate" value="secret-input" />
        <iframe class="notranslate" src="https://example.com/frame"></iframe>
        with <svg id="ic" viewBox="0 0 10 10"><path d="M0 0L5 5"/></svg>
        and <math id="m1"><mi>x</mi></math>
        plus <mjx-container id="mjx"><mi>y</mi></mjx-container>
        today.
      </div>
    `
    const mixed = host.querySelector("#mixed")!
    const rules = DEFAULT_SETTINGS.skipRules

    expect(isInlineAtomElement(mixed.querySelector("script")!, rules)).toBe(false)
    expect(isInlineAtomElement(mixed.querySelector("style")!, rules)).toBe(false)
    expect(isInlineAtomElement(mixed.querySelector("textarea")!, rules)).toBe(false)
    expect(isInlineAtomElement(mixed.querySelector("input")!, rules)).toBe(false)
    expect(isInlineAtomElement(mixed.querySelector("iframe")!, rules)).toBe(false)
    expect(isInlineAtomElement(mixed.querySelector("#ic")!, rules)).toBe(true)
    expect(isInlineAtomElement(mixed.querySelector("#m1")!, rules)).toBe(true)
    expect(isInlineAtomElement(mixed.querySelector("#mjx")!, rules)).toBe(true)

    expect(sanitizeAtomClone(mixed.querySelector("script")!).tagName).toBe("SPAN")
    expect(sanitizeAtomClone(mixed.querySelector("textarea")!).textContent).toBe("")

    const collected = await collectTranslationUnits({ root: mixed, rules })
    for (const unit of collected.units) {
      const payload = extractInlineAtomPayload(unit.nodes, rules)
      expect(payload.atoms.map((a) => a.tagName)).not.toContain("SCRIPT")
      expect(payload.atoms.map((a) => a.tagName)).not.toContain("STYLE")
      expect(payload.atoms.map((a) => a.tagName)).not.toContain("TEXTAREA")
      const swap = buildSwapPlan(unit, rules)
      expect(swap.requestText).not.toContain("s3cr3t")
      expect(swap.requestText).not.toContain("Private draft note")
      expect(swap.requestText).not.toContain(".leak")
    }
    const allAtoms = collected.units.flatMap(
      (u) => extractInlineAtomPayload(u.nodes, rules).atoms.map((a) => a.tagName.toUpperCase()),
    )
    expect(allAtoms).toEqual(["SVG", "MATH", "MJX-CONTAINER"])
  })
})

describe("in-place swap plan verification and revert", () => {
  it("preserves DOM identity and event listeners across translation-only swap and revert", () => {
    const { p, unit } = buildUnit(
      'Before pushing, run <code>git status</code> and check the <a href="#notes">WebKit <strong>release</strong> notes</a>.',
    )
    const link = p.querySelector("a")!
    let clicks = 0
    link.addEventListener("click", () => {
      clicks += 1
    })

    const plan = buildSwapPlan(unit, DEFAULT_SETTINGS.skipRules)
    expect(plan.format).toBe("html")
    expect(plan.slots).toHaveLength(6)

    const badHtml =
      '<span data-st-s="0">在推送之前，请运行</span><code translate="no" data-st-a="1">git status</code><span data-st-s="1"> 并查看 </span><span data-st-s="2">WebKit </span><custom-hallucination><span data-st-s="3">发行</span></custom-hallucination><span data-st-s="4">说明</span><span data-st-s="5">.</span><span data-st-s="6"></span>'

    // Out-of-range slot index (data-st-s="6") should be rejected cleanly without mutating DOM
    const badRes = applySwapPlan(plan, badHtml)
    expect(badRes.ok).toBe(false)
    expect(p.textContent).toContain("Before pushing")

    const validHtml =
      '<span data-st-s="0">推送前请运行 </span><code translate="no" data-st-a="1">git status</code><span data-st-s="1"> 并查看 </span><span data-st-s="2">WebKit </span><blink><span data-st-s="3">发行</span></blink><span data-st-s="4">说明</span><span data-st-s="5">。</span>'
    const goodRes = applySwapPlan(plan, validHtml)
    expect(goodRes.ok).toBe(true)
    expect(p.textContent).toContain("推送前请运行")
    expect(p.textContent).toContain("git status")
    expect(p.textContent).toContain("发行 说明。")

    link.click()
    expect(clicks).toBe(1)

    if (goodRes.ok) {
      restoreSwapPlan(goodRes.applied)
    }
    expect(p.textContent).toBe(
      "Before pushing, run git status and check the WebKit release notes.",
    )
  })

  it("strips swap HTML and restores atoms cleanly when commitSwap falls back to bilingual mode", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    try {
      // Case 1: matching atom count restores inline atom elements instead of exposing <span data-st-s>
      const { p, unit } = buildUnit("Run <code>npm test</code> to verify.")
      document.body.innerHTML = ""
      document.body.appendChild(p)
      const payload = extractInlineAtomPayload(unit.nodes, DEFAULT_SETTINGS.skipRules)

      const swapHtml =
        '<span data-st-s="0">运行 </span><code translate="no" data-st-a="1">npm test</code><span data-st-s="1"> 进行验证。</span>'
      const normalized = extractFallbackBilingualInput(swapHtml, payload)
      expect(normalized.text).toBe("运行 {{0}} 进行验证。")
      expect(normalized.payload.atoms).toHaveLength(1)

      const manager = new RenderManager()
      const outcome = manager.commitSwap({
        unit,
        apply: () => ({ ok: false, reason: "simulated slot mismatch" }),
        fallbackPayload: payload,
        translatedFallbackText: swapHtml,
        styleCache: createStyleCache(),
      })

      expect(outcome.usedFallbackBilingual).toBe(true)
      const wrapper = p.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)
      expect(wrapper).not.toBeNull()
      expect(wrapper?.innerHTML).not.toContain("data-st-s")
      expect(wrapper?.innerHTML).not.toContain("<span")
      expect(wrapper?.querySelector("code")?.textContent).toBe("npm test")
      expect(wrapper?.textContent).toBe("运行 npm test 进行验证。")

      // Case 2: corrupted/missing atom markers drop raw tags and avoid dangling {{n}} tokens
      const broken = extractFallbackBilingualInput(
        '<span data-st-s="0">运行测试进行验证。</span>',
        payload,
      )
      expect(broken.text).toBe("运行测试进行验证。")
      expect(broken.payload.atoms).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("rejects inverted slot order, swapped atoms, and stray outside prose so reordered translations fall back to bilingual", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    try {
      // 1) Inverted English -> Chinese slot order ("Documentation for Safari" -> s2 "Safari" + s1 " 的 " + s0 "文档")
      const { p: linkP, unit: linkUnit } = buildUnit(
        '<a href="/docs">Documentation</a> for <a href="/safari">Safari</a>',
      )
      document.body.innerHTML = ""
      document.body.appendChild(linkP)
      const linkPlan = buildSwapPlan(linkUnit, DEFAULT_SETTINGS.skipRules)
      const invertedHtml =
        '<span data-st-s="2">Safari</span><span data-st-s="1"> 的 </span><span data-st-s="0">文档</span>'

      const invertedRes = applySwapPlan(linkPlan, invertedHtml)
      expect(invertedRes).toEqual({ ok: false, reason: "reordered-slots" })
      // Original English nodes remain untouched when rejected
      expect(linkP.textContent).toBe("Documentation for Safari")

      // RenderManager.commitSwap cleanly falls back to natural-order bilingual output instead of "文档 的 Safari"
      const manager = new RenderManager()
      const linkPayload = extractInlineAtomPayload(linkUnit.nodes, DEFAULT_SETTINGS.skipRules)
      const fallbackOutcome = manager.commitSwap({
        unit: linkUnit,
        apply: () => applySwapPlan(linkPlan, invertedHtml),
        fallbackPayload: linkPayload,
        translatedFallbackText: invertedHtml,
        styleCache: createStyleCache(),
      })
      expect(fallbackOutcome.usedFallbackBilingual).toBe(true)
      expect(linkP.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe("Safari 的 文档")

      // 2) Two inline atoms reordered in target language (`data-st-a="2"` before `data-st-a="1"`)
      const { p: atomP, unit: atomUnit } = buildUnit(
        "Copy <code>src.ts</code> into <code>dist.js</code>.",
      )
      document.body.appendChild(atomP)
      const atomPlan = buildSwapPlan(atomUnit, DEFAULT_SETTINGS.skipRules)
      expect(atomPlan.requestText).toContain('data-st-a="1"')
      expect(atomPlan.requestText).toContain('data-st-a="2"')

      const reorderedAtomsHtml =
        '<span data-st-s="0">向 </span><code translate="no" data-st-a="2">dist.js</code><span data-st-s="1"> 拷入 </span><code translate="no" data-st-a="1">src.ts</code><span data-st-s="2">。</span>'
      expect(applySwapPlan(atomPlan, reorderedAtomsHtml)).toEqual({
        ok: false,
        reason: "reordered-slots",
      })

      const atomPayload = extractInlineAtomPayload(atomUnit.nodes, DEFAULT_SETTINGS.skipRules)
      const manager2 = new RenderManager()
      manager2.commitSwap({
        unit: atomUnit,
        apply: () => applySwapPlan(atomPlan, reorderedAtomsHtml),
        fallbackPayload: atomPayload,
        translatedFallbackText: reorderedAtomsHtml,
        styleCache: createStyleCache(),
      })
      // Fallback bilingual wrapper preserves reordered target-language atom identities (dist.js first, src.ts second)
      expect(atomP.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe(
        "向 dist.js 拷入 src.ts。",
      )

      // 3) Stray translated words outside [data-st-s] and hallucinated <script>/<style> blocks
      const strayHtml =
        '前置词 <span data-st-s="0">复制 </span><code translate="no" data-st-a="1">src.ts</code><span data-st-s="1"> 到 </span><code translate="no" data-st-a="2">dist.js</code><span data-st-s="2">。</span>'
      expect(applySwapPlan(atomPlan, strayHtml)).toEqual({
        ok: false,
        reason: "reordered-slots",
      })

      const withHallucinatedScript =
        '<span data-st-s="0">复制 <script>evil()</script><style>.x{}</style></span><code translate="no" data-st-a="1">src.ts</code><span data-st-s="1"> 到 </span><code translate="no" data-st-a="2">dist.js</code><span data-st-s="2">。</span>'
      const cleanRes = applySwapPlan(atomPlan, withHallucinatedScript)
      expect(cleanRes.ok).toBe(true)
      expect(atomP.textContent).not.toContain("evil()")
      expect(atomP.textContent).not.toContain(".x{}")

      // 4) Reordered fallback to bilingual ALSO strips hallucinated <script>/<style>/<template>/<noscript>
      const reorderedWithScriptAndStyle =
        '<style>.leak{color:red}</style><script>alert(1)</script><noscript>nojs</noscript><template>tpl</template><span data-st-s="2">Safari</span><span data-st-s="1"> 的 </span><span data-st-s="0">文档</span>'
      expect(applySwapPlan(linkPlan, reorderedWithScriptAndStyle)).toEqual({
        ok: false,
        reason: "reordered-slots",
      })
      const cleanFallback = extractFallbackBilingualInput(reorderedWithScriptAndStyle, linkPayload)
      expect(cleanFallback.text).toBe("Safari 的 文档")
      expect(cleanFallback.text).not.toContain(".leak")
      expect(cleanFallback.text).not.toContain("alert(1)")

      // 5) Stale-slot guard: mutated or detached text nodes return reason "stale-slot" and NEVER mount stale bilingual fallback
      const { p: staleP, unit: staleUnit } = buildUnit("Hello")
      document.body.appendChild(staleP)
      const stalePlan = buildSwapPlan(staleUnit, DEFAULT_SETTINGS.skipRules)
      staleP.firstChild!.nodeValue = "Hello world, complete streamed sentence."
      expect(applySwapPlan(stalePlan, "你好")).toEqual({ ok: false, reason: "stale-slot" })
      const staleManager = new RenderManager()
      const staleCommit = staleManager.commitSwap({
        unit: staleUnit,
        apply: () => applySwapPlan(stalePlan, "你好"),
        fallbackPayload: extractInlineAtomPayload(staleUnit.nodes, DEFAULT_SETTINGS.skipRules),
        translatedFallbackText: "你好",
        styleCache: createStyleCache(),
      })
      expect(staleCommit).toEqual({ rendered: false, usedFallbackBilingual: false })
      expect(staleP.textContent).toBe("Hello world, complete streamed sentence.")
      expect(staleP.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
