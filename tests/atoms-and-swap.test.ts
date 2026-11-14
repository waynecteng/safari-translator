// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import { DEFAULT_SETTINGS } from "@/shared/config"
import { extractInlineAtomPayload, restoreInlineAtoms } from "@/content/dom/atoms"
import { BILINGUAL_WRAPPER_CLASS, createStyleCache } from "@/content/dom/filter"
import { RenderManager } from "@/content/dom/render"
import {
  applySwapPlan,
  buildSwapPlan,
  extractFallbackBilingualInput,
  restoreSwapPlan,
} from "@/content/dom/swap"
import type { TranslationUnit } from "@/content/dom/traversal"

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
})
