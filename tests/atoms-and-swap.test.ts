// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { DEFAULT_SETTINGS } from "@/shared/config"
import { extractInlineAtomPayload, restoreInlineAtoms } from "@/content/dom/atoms"
import { applySwapPlan, buildSwapPlan, restoreSwapPlan } from "@/content/dom/swap"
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
})
