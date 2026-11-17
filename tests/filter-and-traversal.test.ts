// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest"
import {
  DEFAULT_SETTINGS,
  resolveEffectiveSkipRules,
  resolveSupplementaryMainTargets,
} from "@/shared/config"
import {
  BILINGUAL_WRAPPER_CLASS,
  buildStructuralSkipSet,
  createStyleCache,
  evaluateElement,
  findHiddenAncestor,
  getPageSkipReason,
  isNonTranslatableText,
  selectContentRoots,
} from "@/content/dom/filter"
import { extractInlineAtomPayload } from "@/content/dom/atoms"
import { RenderManager } from "@/content/dom/render"
import { buildSwapPlan } from "@/content/dom/swap"
import { collectTranslationUnits, type TranslationUnit } from "@/content/dom/traversal"
import { buildPrioritizedBatches, isUnchangedTranslation } from "@/content/index"

describe("page and element filter pipeline", () => {
  it("blocks auth/challenge/disabled hosts and 1x1 hidden tracking iframes", () => {
    const rules = {
      ...DEFAULT_SETTINGS.skipRules,
      disabledHosts: ["github.com"],
    }

    expect(
      getPageSkipReason({ hostname: "login.dingtalk.com", href: "https://login.dingtalk.com/" }, rules),
    ).toBe("blocked-auth-host:login.dingtalk.com")

    expect(
      getPageSkipReason(
        { hostname: "sub.example.com", href: "https://sub.example.com/cdn-cgi/challenge-platform/x" },
        rules,
      ),
    ).toBe("challenge-page")

    expect(
      getPageSkipReason({ hostname: "gist.github.com", href: "https://gist.github.com/a" }, rules),
    ).toBe("user-disabled:github.com")

    expect(
      getPageSkipReason(
        { hostname: "tracker.com", href: "https://tracker.com/pixel" },
        rules,
        { innerWidth: 1, innerHeight: 1, self: {}, top: {} },
      ),
    ).toBe("hidden-tracking-iframe")
  })

  it("filters numeric metrics, handles, relative dates, and code tokens", () => {
    expect(isNonTranslatableText("12,345.67")).toBe(true)
    expect(isNonTranslatableText("42ms")).toBe(true)
    expect(isNonTranslatableText("@wayne_dev · 2h")).toBe(true)
    expect(isNonTranslatableText("12d ago")).toBe(true)
    expect(isNonTranslatableText("user.config.timeoutMs")).toBe(true)
    expect(isNonTranslatableText("https://example.com/docs")).toBe(true)
    expect(isNonTranslatableText("Safari 18 breaking changes")).toBe(false)
  })

  it("caches getComputedStyle once per element, exempts body notranslate, and separates hidden blocks", () => {
    document.body.className = "notranslate"
    document.body.innerHTML = `
      <div id="visible" style="display: block">Hello visible world</div>
      <div id="hidden" style="display: none">Hidden tab content</div>
      <span id="nested-no" translate="no">Skip me</span>
    `
    const spy = vi.spyOn(globalThis, "getComputedStyle")
    const cache = createStyleCache()

    expect(evaluateElement(document.body, DEFAULT_SETTINGS.skipRules, cache).kind).toBe("allow")
    const visible = document.getElementById("visible")!
    expect(evaluateElement(visible, DEFAULT_SETTINGS.skipRules, cache).kind).toBe("allow")
    expect(evaluateElement(visible, DEFAULT_SETTINGS.skipRules, cache).kind).toBe("allow")

    expect(evaluateElement(document.getElementById("hidden")!, DEFAULT_SETTINGS.skipRules, cache).kind).toBe(
      "skip-hidden",
    )
    expect(evaluateElement(document.getElementById("nested-no")!, DEFAULT_SETTINGS.skipRules, cache).kind).toBe(
      "skip-permanent",
    )

    // cached second check on #visible did NOT call getComputedStyle twice
    expect(spy).toHaveBeenCalledTimes(3)
    spy.mockRestore()
  })

  it("skips numeric table columns structurally while keeping prose columns and handles claimed nodes", async () => {
    document.body.innerHTML = `
      <main id="root">
        <table>
          <tr><th>Metric</th><th>Description</th></tr>
          <tr><td id="n1">120ms</td><td id="p1">First paint duration in Safari WebKit</td></tr>
          <tr><td id="n2">99.4%</td><td id="p2">Cache hit ratio across local sessions</td></tr>
          <tr><td id="n3">48KB</td><td id="p3">Total gzipped content script payload</td></tr>
        </table>
        <div id="feed">
          <p id="old">Previously translated sentence stays untouched.</p>
          <p id="fresh">Newly appended sentence inside same container.</p>
        </div>
      </main>
    `
    const root = document.getElementById("root")!
    const structural = buildStructuralSkipSet(root)
    expect(structural.has(document.getElementById("n1")!)).toBe(true)
    expect(structural.has(document.getElementById("p1")!)).toBe(false)

    const claimed = new WeakSet<Node>()
    claimed.add(document.getElementById("old")!.firstChild!)

    const res = await collectTranslationUnits({
      root,
      rules: DEFAULT_SETTINGS.skipRules,
      claimedNodes: claimed,
    })

    const texts = res.units.map((u) => u.nodes.map((n) => n.textContent).join(""))
    expect(texts).not.toContain("120ms")
    expect(texts).not.toContain("Previously translated sentence stays untouched.")
    expect(texts).toContain("First paint duration in Safari WebKit")
    expect(texts).toContain("Newly appended sentence inside same container.")
  })

  it("skips GitHub filenames and sr-only elements, lifts link anchors, and prioritizes viewport batches", async () => {
    expect(isNonTranslatableText("turbo.json")).toBe(true)
    expect(isNonTranslatableText("vitest.reverse-tools-semantics.config.ts")).toBe(true)
    expect(isNonTranslatableText("docs/getting-started/installation.md")).toBe(true)
    expect(isNonTranslatableText("Node.js")).toBe(false)
    expect(isNonTranslatableText("MIT license")).toBe(false)

    document.body.innerHTML = `
      <main id="github-like">
        <h2 class="sr-only">Navigation Menu</h2>
        <p id="off-top">Top banner paragraph</p>
        <p id="link-tail">Visit <a id="doc-link" href="#docs">the documentation</a></p>
        <p id="visible-readme">See a feature you like right in viewport.</p>
      </main>
    `

    const offTop = document.getElementById("off-top")!
    const linkTail = document.getElementById("link-tail")!
    const visibleReadme = document.getElementById("visible-readme")!
    const docLink = document.getElementById("doc-link")!

    offTop.getBoundingClientRect = () =>
      ({ top: -500, bottom: -460, left: 0, right: 600, width: 600, height: 40, x: 0, y: -500, toJSON: () => ({}) }) as DOMRect
    linkTail.getBoundingClientRect = () =>
      ({ top: 1800, bottom: 1840, left: 0, right: 600, width: 600, height: 40, x: 0, y: 1800, toJSON: () => ({}) }) as DOMRect
    visibleReadme.getBoundingClientRect = () =>
      ({ top: 180, bottom: 220, left: 0, right: 600, width: 600, height: 40, x: 0, y: 180, toJSON: () => ({}) }) as DOMRect

    const out = await collectTranslationUnits({
      root: document.getElementById("github-like")!,
      rules: DEFAULT_SETTINGS.skipRules,
    })

    const collectedTexts = out.units.map((u) => u.nodes.map((n) => n.textContent).join(""))
    expect(collectedTexts).not.toContain("Navigation Menu")

    const linkUnit = out.units.find((u) => u.container === linkTail)
    expect(linkUnit?.anchorNode).toBe(docLink)

    const batches = buildPrioritizedBatches(
      out.units.map((unit) => ({
        mode: "bilingual" as const,
        unit,
        bilingualPayload: {
          filterText: "",
          requestText: "",
          atoms: [],
          baseIndex: 0,
          hasProse: true,
        },
        item: {
          key: unit.id,
          text: unit.nodes.map((n) => n.textContent).join(""),
          format: "text" as const,
          preserveLineBreaks: false,
        },
      })),
      2,
    )

    expect(batches[0]?.map((entry) => entry.item.key)).toEqual([
      out.units.find((u) => u.container === visibleReadme)?.id,
    ])
  })

  it("filters GitHub chrome, dotfiles, host tokens, commit SHAs, non-article headers, and unchanged outputs", async () => {
    expect(isNonTranslatableText(".husky")).toBe(true)
    expect(isNonTranslatableText("rea.tools")).toBe(true)
    expect(isNonTranslatableText("cdc4541")).toBe(true)
    expect(isNonTranslatableText("decided")).toBe(false)
    expect(isNonTranslatableText("MIT license")).toBe(false)

    expect(isUnchangedTranslation("typescript", "TypeScript")).toBe(true)
    expect(isUnchangedTranslation("cli", " cli ")).toBe(true)
    expect(isUnchangedTranslation("About", "关于")).toBe(false)

    const githubRules = resolveEffectiveSkipRules("github.com", DEFAULT_SETTINGS.skipRules)
    expect(githubRules.excludeSelectors).toContain(".react-directory-filename-cell")
    expect(githubRules.excludeSelectors).toContain("[class*='prc-TopicTag']")
    expect(githubRules.excludeSelectors).toContain("#repo-title-component")
    expect(resolveEffectiveSkipRules("example.com", DEFAULT_SETTINGS.skipRules)).toBe(
      DEFAULT_SETTINGS.skipRules,
    )

    document.body.innerHTML = `
      <header id="site-chrome">Global site navigation bar</header>
      <main id="js-repo-pjax-container">
        <div id="repo-title-component"><a href="/morluto/rea">rea</a></div>
        <table>
          <tr class="react-directory-row">
            <td class="react-directory-filename-cell"><a href="/tree/assets">assets</a></td>
            <td><div data-testid="latest-commit-details"><a href="/commit/cdc4541">fix(plugins): align listing metadata with REA branding</a></div></td>
            <td><relative-time datetime="2026-10-28">yesterday</relative-time></td>
          </tr>
        </table>
        <article class="markdown-body">
          <header id="article-header"><h2>Overview</h2></header>
          <p>${"Reverse engineer native and web binaries with reproducible runtime evidence. ".repeat(4)}</p>
        </article>
      </main>
    `

    const styleCache = createStyleCache()
    expect(evaluateElement(document.getElementById("site-chrome")!, githubRules, styleCache).kind).toBe(
      "skip-permanent",
    )
    expect(evaluateElement(document.getElementById("article-header")!, githubRules, styleCache).kind).toBe(
      "allow",
    )

    const selectedMain = selectContentRoots(document, true)[0]
    expect(selectedMain?.tagName).toBe("ARTICLE")

    const collected = await collectTranslationUnits({
      root: document.body,
      rules: githubRules,
      styleCache,
      claimedNodes: new WeakSet<Node>(),
    })
    const texts = collected.units.map((u) => u.nodes.map((n) => n.textContent).join("").trim())
    expect(texts).not.toContain("Global site navigation bar")
    expect(texts).not.toContain("rea")
    expect(texts).not.toContain("assets")
    expect(texts).not.toContain("yesterday")
    expect(texts.some((t) => t.includes("Reverse engineer native and web binaries"))).toBe(true)
    expect(texts.some((t) => t.includes("Overview"))).toBe(true)
  })

  it("includes visible GitHub About heading and description as supplementary roots while keeping sidebar links and hidden responsive copies out", async () => {
    expect(resolveSupplementaryMainTargets("github.com").length).toBeGreaterThan(0)
    expect(resolveSupplementaryMainTargets("example.com")).toEqual([])

    document.body.innerHTML = `
      <main id="js-repo-pjax-container">
        <div class="NarrowOnly__KfauzV" style="display: none">
          <div class="sidebarSection__oqw6Y8">
            <h2 id="narrow-about-h" class="sectionHeading__4n11uG"><span>About</span></h2>
            <p id="narrow-about-p" class="description__ej4leF">Reverse engineer anything with agents, from app behavior down to native binaries.</p>
            <div class="mt-2"><a href="#readme"><span>Readme</span></a></div>
          </div>
        </div>
        <table>
          <tr><td class="react-directory-filename-cell"><a href="/tree/src">src</a></td></tr>
        </table>
        <article class="markdown-body">
          <h1>REA</h1>
          <p>${"One MCP for reverse engineering across binaries and runtime behavior. ".repeat(4)}</p>
        </article>
        <div class="borderGrid__VCnF9i">
          <div class="sidebarSection__oqw6Y8 HideWhenNarrow__nfGOuR">
            <h2 id="wide-about-h" class="sectionHeading__4n11uG"><span>About</span></h2>
            <p id="wide-about-p" class="description__ej4leF">Reverse engineer anything with agents, from app behavior down to native binaries.</p>
            <div class="websiteRow__c4vvco"><a href="https://rea.tools">rea.tools</a></div>
            <div class="prc-TopicTag-TopicTagGroup-CPva9">
              <a class="prc-TopicTag-TopicTag-LS-jX" href="/topics/agent-skills">agent-skills</a>
            </div>
            <div class="mt-2"><a href="#readme-ov-file"><span>Readme</span></a></div>
            <div class="mt-2"><a href="#MIT-1-ov-file"><span>MIT license</span></a></div>
            <div class="insightItem__0CLkke"><span><strong>457.0k</strong> stars</span></div>
            <div class="mt-2"><a href="/contact/report-content"><span>Report repository</span></a></div>
          </div>
          <div class="sidebarSection__oqw6Y8">
            <h2 class="sectionHeading__4n11uG"><span>Releases</span></h2>
          </div>
        </div>
      </main>
    `

    expect(selectContentRoots(document, true, "example.com").map((el) => el.tagName)).toEqual([
      "ARTICLE",
    ])

    const roots = selectContentRoots(document, true, "github.com")
    expect(roots.map((el) => el.id || el.tagName)).toEqual([
      "ARTICLE",
      "narrow-about-h",
      "narrow-about-p",
      "wide-about-h",
      "wide-about-p",
    ])

    const rules = resolveEffectiveSkipRules("github.com", DEFAULT_SETTINGS.skipRules)
    const styleCache = createStyleCache()
    const collectedUnits: string[] = []
    const hiddenCandidates: Element[] = []

    for (const root of roots) {
      const res = await collectTranslationUnits({
        root,
        rules,
        styleCache,
        claimedNodes: new WeakSet<Node>(),
      })
      hiddenCandidates.push(...res.hiddenCandidates)
      for (const u of res.units) {
        collectedUnits.push(u.nodes.map((n) => n.textContent ?? "").join("").trim())
      }
    }

    expect(collectedUnits).toContain("About")
    expect(collectedUnits).toContain(
      "Reverse engineer anything with agents, from app behavior down to native binaries.",
    )
    expect(collectedUnits.some((t) => t.includes("One MCP for reverse engineering"))).toBe(true)
    expect(collectedUnits.filter((t) => t === "About")).toHaveLength(1)
    expect(collectedUnits.filter((t) => t.startsWith("Reverse engineer anything"))).toHaveLength(1)
    expect(collectedUnits).not.toContain("Readme")
    expect(collectedUnits).not.toContain("MIT license")
    expect(collectedUnits).not.toContain("Report repository")
    expect(collectedUnits).not.toContain("Releases")
    expect(collectedUnits).not.toContain("agent-skills")
    expect(collectedUnits.some((t) => t.includes("stars"))).toBe(false)
    expect(hiddenCandidates.map((el) => el.id)).toEqual(["narrow-about-h", "narrow-about-p"])

    // When no single <article> qualifies and <main> is chosen, supplementary roots inside <main> deduplicate cleanly
    document.querySelector("article")!.remove()
    const mainRoots = selectContentRoots(document, true, "github.com")
    expect(mainRoots.map((el) => el.tagName)).toEqual(["MAIN"])
  })

  it("matches authenticated GitHub ui-service SidebarSection-module About markup and keeps About heading flex layout intact", async () => {
    document.body.innerHTML = `
      <main id="js-repo-pjax-container">
        <div class="CodeViewHeader-module_TJmh5a_NarrowOnly" style="display: none">
          <div class="SidebarSection-module_TOhNLG_sidebarSection border-0">
            <h2 id="auth-narrow-about-h" class="SidebarSection-module_TOhNLG_sectionHeading prc-Heading-Heading-MtWFE">
              <span>
                <span class="SidebarAbout-module_eqNI3a_aboutHeading" style="display: flex; justify-content: space-between; width: 100%">
                  <span>About</span>
                  <button type="button" class="SidebarAbout-module_eqNI3a_editButton" style="display: flex" aria-label="Edit repository metadata"><svg></svg></button>
                </span>
              </span>
            </h2>
            <p id="auth-narrow-about-p" class="SidebarAbout-module_eqNI3a_description prc-Text-Text-9mHv3">Lightweight Safari translation extension with bilingual and in-place modes.</p>
          </div>
        </div>
        <article class="markdown-body">
          <h1>Safari Translator</h1>
          <p>${"A lightweight local-first Safari web extension for webpage translation. ".repeat(4)}</p>
        </article>
        <div class="CodeViewSidebar-module_6TmlqG_borderGrid">
          <div class="SidebarSection-module_TOhNLG_sidebarSection OverviewSidebar-module_PLu75W_HideWhenNarrow border-0">
            <h2 id="auth-wide-about-h" class="SidebarSection-module_TOhNLG_sectionHeading prc-Heading-Heading-MtWFE">
              <span>
                <span id="auth-about-flex" class="SidebarAbout-module_eqNI3a_aboutHeading" style="display: flex; justify-content: space-between; width: 100%">
                  <span id="auth-about-label">About</span>
                  <button type="button" class="SidebarAbout-module_eqNI3a_editButton" style="display: flex" aria-label="Edit repository metadata"><svg></svg></button>
                </span>
              </span>
            </h2>
            <p id="auth-wide-about-p" class="SidebarAbout-module_eqNI3a_description prc-Text-Text-9mHv3">Lightweight Safari translation extension with bilingual and in-place modes, powered by local LLMs (Ollama) and Google Translate.</p>
            <div class="mt-2"><a href="#readme-ov-file"><span>Readme</span></a></div>
            <div class="mt-2"><a href="/contact/report-content"><span>Report repository</span></a></div>
          </div>
          <div class="SidebarSection-module_TOhNLG_sidebarSection">
            <h2 class="SidebarSection-module_TOhNLG_sectionHeading"><span>Releases</span></h2>
          </div>
        </div>
      </main>
    `

    const roots = selectContentRoots(document, true, "github.com")
    expect(roots.map((el) => el.id || el.tagName)).toEqual([
      "ARTICLE",
      "auth-narrow-about-h",
      "auth-narrow-about-p",
      "auth-wide-about-h",
      "auth-wide-about-p",
    ])

    const rules = resolveEffectiveSkipRules("github.com", DEFAULT_SETTINGS.skipRules)
    const styleCache = createStyleCache()
    const units: TranslationUnit[] = []
    const hiddenCandidates: Element[] = []

    for (const root of roots) {
      const res = await collectTranslationUnits({
        root,
        rules,
        styleCache,
        claimedNodes: new WeakSet<Node>(),
      })
      units.push(...res.units)
      hiddenCandidates.push(...res.hiddenCandidates)
    }

    const texts = units.map((u) => u.nodes.map((n) => n.textContent ?? "").join("").trim())
    expect(texts.filter((t) => t === "About")).toHaveLength(1)
    expect(
      texts.filter((t) => t.startsWith("Lightweight Safari translation extension")),
    ).toHaveLength(1)
    expect(texts).not.toContain("Readme")
    expect(texts).not.toContain("Report repository")
    expect(texts).not.toContain("Releases")
    expect(hiddenCandidates.map((el) => el.id)).toEqual(["auth-narrow-about-h", "auth-narrow-about-p"])

    const aboutUnit = units.find(
      (u) => u.nodes.map((n) => n.textContent ?? "").join("").trim() === "About",
    )!
    const aboutFlex = document.getElementById("auth-about-flex")!
    const aboutLabel = document.getElementById("auth-about-label")!
    expect(aboutUnit.container).toBe(aboutFlex)
    expect(aboutUnit.isInlineContainer).toBe(true)
    expect(aboutUnit.anchorNode).toBe(aboutLabel.firstChild)

    const renderManager = new RenderManager()
    const scheduled = renderManager.commitBilingual({
      unit: aboutUnit,
      translatedText: "关于",
      payload: extractInlineAtomPayload(aboutUnit.nodes, rules),
      styleCache,
    })
    expect(scheduled).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 40))

    // Translation wrapper stays inside `#auth-about-label` so `#auth-about-flex` preserves its 2-item `space-between` layout
    expect(aboutFlex.children).toHaveLength(2)
    const wrapper = aboutLabel.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)
    expect(wrapper?.textContent).toBe("关于")
    expect(wrapper?.getAttribute("data-st-inline")).toBe("true")
  })

  it("never collapses multi-article job/feed listings to the first article and treats -webkit-box as block", async () => {
    document.body.innerHTML = `
      <header id="site-top-nav">Site Global Navigation Bar</header>
      <div class="job-board-layout">
        <aside id="facets">
          <h2>Refine by Region</h2>
          <ul><li>Waikato Region (62)</li></ul>
        </aside>
        <section id="job-results">
          <article id="card-1">
            <h2>Farm Assistant</h2>
            <p class="snippet" style="display: -webkit-box; -webkit-line-clamp: 2">We require a Farm Assistant for our dairy farm.</p>
          </article>
          <article id="card-2">
            <h2>Milk Harvester</h2>
            <p class="snippet" style="display: -webkit-box; -webkit-line-clamp: 2">We are seeking a reliable milk harvester to join our team.</p>
          </article>
          <article id="card-3">
            <h2>System 4 - Contract Milking</h2>
          </article>
        </section>
      </div>
    `

    const rootsNoMain = selectContentRoots(document, true, "jobs.nzfarmsource.co.nz")
    expect(rootsNoMain.map((el) => el.tagName)).toEqual(["BODY"])

    const rules = resolveEffectiveSkipRules("jobs.nzfarmsource.co.nz", DEFAULT_SETTINGS.skipRules)
    const res = await collectTranslationUnits({
      root: rootsNoMain[0]!,
      rules,
      styleCache: createStyleCache(),
    })
    const texts = res.units.map((u) => u.nodes.map((n) => n.textContent ?? "").join("").trim())
    expect(texts).not.toContain("Site Global Navigation Bar")
    expect(texts).toContain("Refine by Region")
    expect(texts).toContain("Farm Assistant")
    expect(texts).toContain("Milk Harvester")
    expect(texts).toContain("System 4 - Contract Milking")

    const snippet1 = document.querySelector("#card-1 .snippet")!
    expect(evaluateElement(snippet1, rules, createStyleCache())).toMatchObject({
      kind: "allow",
      isBlock: true,
    })

    // When a hidden responsive <article> precedes one visible long <article>, ignore the hidden one
    document.body.innerHTML = `
      <article id="hidden-mobile" style="display: none">${"Hidden duplicate article copy. ".repeat(10)}</article>
      <article id="desktop-article">${"Visible long article body content for translation. ".repeat(6)}</article>
    `
    expect(selectContentRoots(document, true, "example.com").map((el) => el.id)).toEqual([
      "desktop-article",
    ])

    // When multiple <article> cards sit alongside or outside <main>, prefer visible <main> over article[0]
    document.body.innerHTML = `
      <article id="featured">${"Featured summary card outside main. ".repeat(4)}</article>
      <main id="real-main">${"Main content region holding all primary cards and listings. ".repeat(4)}</main>
      <article id="card-two">Second card text</article>
    `
    expect(selectContentRoots(document, true, "example.com").map((el) => el.id)).toEqual([
      "real-main",
    ])
  })

  it("mounts translations inside bordered/backgrounded pills and chips while keeping prose highlights unified", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    try {
      document.body.innerHTML = `
        <main id="pill-root">
          <div id="card-meta">
            <div>Closing date for Applications:</div>
            <a id="pill-link" href="#fa" style="display: inline-block; border: 1px solid rgb(153, 153, 153); border-radius: 9999px">Farm Assistant</a>
            <span id="role-label">Category:</span>
            <span id="pill-inline" style="display: inline; border: 1px solid rgb(153, 153, 153); border-radius: 9999px">Dairy Cattle</span>
            <div id="adjacent-pills">
              <span id="chip-a" style="display: inline-flex; background-color: rgb(34, 34, 34)">Full Time</span>
              <span id="chip-b" style="display: inline-flex; background-color: rgb(34, 34, 34)">Canterbury</span>
            </div>
          </div>
          <p id="prose-p">We require an <mark style="background-color: yellow">Farm Assistant</mark> today.</p>
          <p id="span-p"><span>Click </span><a style="background-color: rgb(238, 238, 238)">here</a><span> to apply</span></p>
        </main>
      `

      const rules = DEFAULT_SETTINGS.skipRules
      const styleCache = createStyleCache()
      const res = await collectTranslationUnits({
        root: document.getElementById("pill-root")!,
        rules,
        styleCache,
      })

      const pillLink = document.getElementById("pill-link")!
      const pillInline = document.getElementById("pill-inline")!
      const chipA = document.getElementById("chip-a")!
      const chipB = document.getElementById("chip-b")!
      const cardMeta = document.getElementById("card-meta")!
      const proseP = document.getElementById("prose-p")!
      const spanP = document.getElementById("span-p")!

      const pillLinkUnit = res.units.find((u) => u.container === pillLink)
      const pillInlineUnit = res.units.find((u) => u.container === pillInline)
      const chipAUnit = res.units.find((u) => u.container === chipA)
      const chipBUnit = res.units.find((u) => u.container === chipB)

      expect(pillLinkUnit?.isInlineContainer).toBe(true)
      expect(pillInlineUnit?.isInlineContainer).toBe(true)
      expect(chipAUnit?.nodes.map((n) => n.textContent).join("").trim()).toBe("Full Time")
      expect(chipBUnit?.nodes.map((n) => n.textContent).join("").trim()).toBe("Canterbury")

      const renderManager = new RenderManager()
      for (const [unit, zh] of [
        [pillLinkUnit!, "农场助手"],
        [pillInlineUnit!, "奶牛场"],
        [chipAUnit!, "全职"],
        [chipBUnit!, "坎特伯雷"],
      ] as const) {
        renderManager.commitBilingual({
          unit,
          translatedText: zh,
          payload: extractInlineAtomPayload(unit.nodes, rules),
          styleCache,
        })
      }

      // Translations live INSIDE each bordered/backgrounded box, never as external siblings after them
      expect(pillLink.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe("农场助手")
      expect(
        pillLink.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.getAttribute("data-st-inline"),
      ).toBe("true")
      expect(pillInline.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe("奶牛场")
      expect(chipA.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe("全职")
      expect(chipB.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe("坎特伯雷")
      expect(pillLink.nextElementSibling?.classList.contains(BILINGUAL_WRAPPER_CLASS)).toBe(false)
      expect(cardMeta.children.length).toBe(5)

      // Highlighted inline prose stays unified in its enclosing <p> instead of splitting
      expect(res.units.filter((u) => u.container === proseP)).toHaveLength(1)
      expect(res.units.filter((u) => u.container === spanP)).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("isolates offset/inline-box headers, keeps translations out of colored count spans, avoids duplicating trailing counts, and stacks unboxed block facet links", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    try {
      document.body.innerHTML = `
        <main id="jobs-page">
          <section id="search-shell" style="position: relative; font-size: 14px; color: rgb(204, 204, 204)">
            <aside id="facets-sidebar" style="position: absolute; left: 0; top: 0; width: 200px">
              <a id="facet-block-1" href="#fa" style="display: block; font-size: 14px; line-height: 40px; color: rgb(224, 224, 224)">
                Farm Assistant
                <span id="count-1" class="count" style="color: rgb(116, 184, 118)">(88)</span>
              </a>
              <a id="facet-block-2" href="#am" style="display: block; font-size: 14px; line-height: 40px; color: rgb(224, 224, 224)"><span>Assistant Manager (2IC)</span> <span id="count-2" class="count" style="color: rgb(116, 184, 118)">(34)</span>
              </a>
              <a id="facet-inline-box" href="#hm" style="display: inline-block; font-size: 14px; line-height: 40px; color: rgb(224, 224, 224)">Herd Manager <span id="count-3" class="count" style="color: rgb(116, 184, 118)">(56)</span></a>
              <a id="facet-more" href="#more" style="color: rgb(116, 184, 118)">More</a>
              <div id="role-facet-group">
                <a id="facet-toggle-aria" href="#role" aria-expanded="true" style="display: block; font-size: 15px; line-height: 28px">
                  <span class="caret" aria-hidden="true"></span>
                  Refine by Role
                </a>
                <ul>
                  <li id="facet-li" style="line-height: 40px; color: rgb(224, 224, 224)">
                    <a id="facet-li-link" href="#cm">Contract Milker <span id="count-4" class="count" style="color: rgb(116, 184, 118)">(33)</span>
                    </a>
                  </li>
                </ul>
              </div>
              <div id="region-facet-group">
                <a id="facet-toggle-solo" href="#region" style="display: block; font-size: 15px; line-height: 28px">Refine by Region</a>
                <ul>
                  <li>
                    <a id="facet-region-item" href="#wk" style="display: block; font-size: 14px; line-height: 40px">
                      Waikato Region
                      <span id="count-5" class="count" style="color: rgb(116, 184, 118)">(62)</span>
                    </a>
                  </li>
                </ul>
              </div>
              <div id="flat-facet-group">
                <a id="facet-toggle-heading-font" href="#city" style="display: block; font-size: 16px">Refine by City/Town</a>
                <a id="facet-flat-item" href="#ash" style="display: block; font-size: 14px">
                  Ashburton
                  <span id="count-6" class="count" style="color: rgb(116, 184, 118)">(9)</span>
                </a>
              </div>
              <div id="solo-row-list">
                <div class="facet-row">
                  <a id="facet-solo-row" href="#sr" style="display: block; font-size: 14px">
                    Southland Region
                    <span id="count-7" class="count" style="color: rgb(116, 184, 118)">(31)</span>
                  </a>
                </div>
                <div class="facet-row">
                  <a id="facet-solo-uncountered" href="#so" style="display: block; font-size: 14px">Account Settings</a>
                </div>
              </div>
            </aside>
            <span id="jobs-total-shifted" style="display: inline; margin-left: 260px; font-size: 20px; font-weight: 700; color: rgb(255, 255, 255)">293 jobs found</span>
            <div id="header-wrap" style="font-size: 14px; color: rgb(204, 204, 204)">
              <span id="jobs-total-inline-box" style="display: inline-block; font-size: 20px; font-weight: 700; color: rgb(255, 255, 255)">293 jobs found</span>
            </div>
            <div id="cards">
              <p id="prose-year">Founded in <span id="yr">2020</span>.</p>
              <p id="prose-after-link">See <a href="#docs">Docs <span>(2)</span></a> for details.</p>
              <a id="win-link" href="#win" style="display: block">Windows <span>11</span></a>
            </div>
          </section>
        </main>
      `

      const rules = DEFAULT_SETTINGS.skipRules
      const styleCache = createStyleCache()
      const res = await collectTranslationUnits({
        root: document.getElementById("jobs-page")!,
        rules,
        styleCache,
      })

      const searchShell = document.getElementById("search-shell")!
      const headerWrap = document.getElementById("header-wrap")!
      const totalShifted = document.getElementById("jobs-total-shifted")!
      const totalInlineBox = document.getElementById("jobs-total-inline-box")!
      const facetBlock1 = document.getElementById("facet-block-1")!
      const facetBlock2 = document.getElementById("facet-block-2")!
      const facetInlineBox = document.getElementById("facet-inline-box")!
      const facetLi = document.getElementById("facet-li")!
      const facetLiLink = document.getElementById("facet-li-link")!
      const toggleAria = document.getElementById("facet-toggle-aria")!
      const toggleSolo = document.getElementById("facet-toggle-solo")!
      const toggleHeadingFont = document.getElementById("facet-toggle-heading-font")!
      const facetRegionItem = document.getElementById("facet-region-item")!
      const facetFlatItem = document.getElementById("facet-flat-item")!
      const facetSoloRow = document.getElementById("facet-solo-row")!
      const facetSoloUncountered = document.getElementById("facet-solo-uncountered")!
      const count1 = document.getElementById("count-1")!
      const count2 = document.getElementById("count-2")!
      const count3 = document.getElementById("count-3")!
      const count4 = document.getElementById("count-4")!
      const count5 = document.getElementById("count-5")!
      const count6 = document.getElementById("count-6")!
      const count7 = document.getElementById("count-7")!
      const proseYear = document.getElementById("prose-year")!
      const proseAfterLink = document.getElementById("prose-after-link")!
      const winLink = document.getElementById("win-link")!

      const unitText = (u: TranslationUnit) => u.nodes.map((n) => n.textContent ?? "").join("").trim()

      // Bug 1: Total job headers keep their own styled containers instead of leaking into outer layout wrappers
      expect(res.units.filter((u) => u.container === searchShell)).toHaveLength(0)
      expect(res.units.filter((u) => u.container === headerWrap)).toHaveLength(0)
      const totalShiftedUnit = res.units.find((u) => u.container === totalShifted)
      const totalInlineBoxUnit = res.units.find((u) => u.container === totalInlineBox)
      expect(totalShiftedUnit).toBeDefined()
      expect(totalInlineBoxUnit).toBeDefined()
      expect(unitText(totalShiftedUnit!)).toBe("293 jobs found")

      // Bug 3: Trailing bracketed pure-numeric count badges are excluded, while alphanumeric (2IC) and prose/version numbers remain intact
      const facet1Unit = res.units.find((u) => u.container === facetBlock1)
      const facet2Unit = res.units.find((u) => u.container === facetBlock2)
      const facetInlineUnit = res.units.find((u) => u.container === facetInlineBox)
      const facetLiUnit = res.units.find((u) => u.container === facetLi)
      const toggleAriaUnit = res.units.find((u) => u.container === toggleAria)
      const toggleSoloUnit = res.units.find((u) => u.container === toggleSolo)
      const toggleHeadingFontUnit = res.units.find((u) => u.container === toggleHeadingFont)
      const facetRegionUnit = res.units.find((u) => u.container === facetRegionItem)
      const facetFlatUnit = res.units.find((u) => u.container === facetFlatItem)
      const facetSoloRowUnit = res.units.find((u) => u.container === facetSoloRow)
      const facetSoloUncounteredUnit = res.units.find((u) => u.container === facetSoloUncountered)
      expect(unitText(facet1Unit!)).toBe("Farm Assistant")
      expect(unitText(facet2Unit!)).toBe("Assistant Manager (2IC)")
      expect(unitText(facetInlineUnit!)).toBe("Herd Manager")
      expect(unitText(facetLiUnit!)).toBe("Contract Milker")
      expect(unitText(toggleAriaUnit!)).toBe("Refine by Role")
      expect(unitText(toggleSoloUnit!)).toBe("Refine by Region")
      expect(unitText(toggleHeadingFontUnit!)).toBe("Refine by City/Town")
      expect(unitText(facetRegionUnit!)).toBe("Waikato Region")
      expect(unitText(facetFlatUnit!)).toBe("Ashburton")
      expect(unitText(facetSoloRowUnit!)).toBe("Southland Region")
      expect(unitText(res.units.find((u) => u.container === proseYear)!)).toBe("Founded in 2020.")
      expect(unitText(res.units.find((u) => u.container === proseAfterLink)!)).toBe(
        "See Docs (2) for details.",
      )
      expect(unitText(res.units.find((u) => u.container === winLink)!)).toBe("Windows 11")

      // Bug 4 + compact headers: sidebar facet links stack below Line 1 (even with trailing whitespace after counts),
      // repeated row wrappers stack, and compact section toggles stay inline
      expect(facet1Unit?.isInlineContainer).toBe(false)
      expect(facet2Unit?.isInlineContainer).toBe(false)
      expect(facetRegionUnit?.isInlineContainer).toBe(false)
      expect(facetFlatUnit?.isInlineContainer).toBe(false)
      expect(facetSoloRowUnit?.isInlineContainer).toBe(false)
      expect(facetSoloUncounteredUnit?.isInlineContainer).toBe(false)
      expect(facetInlineUnit?.isInlineContainer).toBe(true)
      expect(toggleAriaUnit?.isInlineContainer).toBe(true)
      expect(toggleSoloUnit?.isInlineContainer).toBe(true)
      expect(toggleHeadingFontUnit?.isInlineContainer).toBe(true)

      const renderManager = new RenderManager()
      const translations = new Map<TranslationUnit, string>([
        [totalShiftedUnit!, "找到 293 个职位"],
        [totalInlineBoxUnit!, "找到 293 个职位"],
        [facet1Unit!, "农场助理"],
        [facet2Unit!, "助理经理 (2IC)"],
        [facetInlineUnit!, "牧群管理员"],
        [facetLiUnit!, "合同挤奶工"],
        [toggleAriaUnit!, "按角色筛选"],
        [toggleSoloUnit!, "按地区筛选"],
        [toggleHeadingFontUnit!, "按城市/城镇筛选"],
        [facetRegionUnit!, "怀卡托地区"],
        [facetFlatUnit!, "阿什伯顿"],
        [facetSoloRowUnit!, "南地地区"],
      ])
      for (const [unit, zh] of translations) {
        renderManager.commitBilingual({
          unit,
          translatedText: zh,
          payload: extractInlineAtomPayload(unit.nodes, rules),
          styleCache,
        })
      }

      // Bug 1 check in rendered DOM
      expect(totalShifted.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe("找到 293 个职位")
      expect(totalInlineBox.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe(
        "找到 293 个职位",
      )
      expect(searchShell.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()

      // Bug 2 + 3 + 4 + trailing whitespace check in rendered DOM
      expect(count1.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
      expect(count2.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
      expect(count3.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
      expect(count4.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
      expect(count5.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
      expect(count6.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
      expect(count7.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()

      const facet1Wrapper = facetBlock1.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)
      const facet2Wrapper = facetBlock2.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)
      const facetRegionWrapper = facetRegionItem.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)
      const facetFlatWrapper = facetFlatItem.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)
      const facetSoloWrapper = facetSoloRow.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)
      expect(facet1Wrapper?.textContent).toBe("农场助理")
      expect(facet1Wrapper?.getAttribute("data-st-inline")).toBeNull()
      // Stacked block translation sits AFTER (88)/(34)/(62)/(9)/(31) even when HTML has trailing whitespace
      expect(count1.nextElementSibling).toBe(facet1Wrapper)
      expect(count2.nextElementSibling).toBe(facet2Wrapper)
      expect(count5.nextElementSibling).toBe(facetRegionWrapper)
      expect(count6.nextElementSibling).toBe(facetFlatWrapper)
      expect(count7.nextElementSibling).toBe(facetSoloWrapper)
      expect(facet1BlockPadding(facetBlock1)).toBeLessThanOrEqual(5)

      const toggleAriaWrapper = toggleAria.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)
      const toggleSoloWrapper = toggleSolo.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)
      const toggleFontWrapper = toggleHeadingFont.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)
      expect(toggleAriaWrapper?.getAttribute("data-st-inline")).toBe("true")
      expect(toggleSoloWrapper?.getAttribute("data-st-inline")).toBe("true")
      expect(toggleFontWrapper?.getAttribute("data-st-inline")).toBe("true")

      const facetInlineWrapper = facetInlineBox.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)
      expect(facetInlineWrapper?.textContent).toBe("牧群管理员")
      expect(facetInlineWrapper?.getAttribute("data-st-inline")).toBe("true")
      // Inline translation sits cleanly BEFORE green (56) badge: "Herd Manager 牧群管理员 (56)"
      expect(facetInlineWrapper?.nextElementSibling).toBe(count3)

      const facetLiWrapper = facetLi.querySelector(`:scope > .${BILINGUAL_WRAPPER_CLASS}`)
      expect(facetLiWrapper?.textContent).toBe("合同挤奶工")
      expect(facetLiLink.nextElementSibling).toBe(facetLiWrapper)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("skips boolean and plaintext-only contenteditable editors, splits around block .notranslate, and styles open Shadow DOM", async () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    try {
      document.body.innerHTML = `
        <main id="mixed-root">
          <div id="ce-empty" contenteditable="">Editable rich draft must stay untouched</div>
          <div id="ce-plain" contenteditable="plaintext-only">Plaintext editor draft must stay untouched</div>
          <div id="ce-false" contenteditable="false">Read-only banner inside contenteditable=false</div>
          <div id="mixed-block">
            Step 1: install dependencies
            <pre id="block-notranslate" class="notranslate">const secretToken = "do-not-clone-or-upload";</pre>
            Step 2: verify build output
          </div>
          <div id="hidden-shadow-wrap" style="display: none">
            <span id="hidden-host"></span>
          </div>
          <span id="visible-host"></span>
        </main>
      `

      const hiddenHost = document.getElementById("hidden-host")!
      const hiddenShadow = hiddenHost.attachShadow({ mode: "open" })
      const hiddenShadowP = document.createElement("p")
      hiddenShadowP.textContent = "Hidden shadow paragraph"
      hiddenShadow.appendChild(hiddenShadowP)

      const visibleHost = document.getElementById("visible-host")!
      const visibleShadow = visibleHost.attachShadow({ mode: "open" })
      const visibleShadowP = document.createElement("p")
      visibleShadowP.textContent = "Open shadow component paragraph"
      visibleShadow.appendChild(visibleShadowP)

      const rules = DEFAULT_SETTINGS.skipRules
      const styleCache = createStyleCache()

      expect(findHiddenAncestor(hiddenShadowP, styleCache)).toBe(
        document.getElementById("hidden-shadow-wrap"),
      )

      const res = await collectTranslationUnits({
        root: document.getElementById("mixed-root")!,
        rules,
        styleCache,
      })

      const texts = res.units.map((u) => u.nodes.map((n) => n.textContent ?? "").join("").trim())
      expect(texts).not.toContain("Editable rich draft must stay untouched")
      expect(texts).not.toContain("Plaintext editor draft must stay untouched")
      expect(texts).toContain("Read-only banner inside contenteditable=false")
      expect(texts).not.toContain("Hidden shadow paragraph")
      expect(texts).toContain("Open shadow component paragraph")

      // Block <pre class="notranslate"> splits adjacent runs instead of being absorbed as an InlineAtom
      expect(texts).toContain("Step 1: install dependencies")
      expect(texts).toContain("Step 2: verify build output")
      for (const unit of res.units) {
        const payload = extractInlineAtomPayload(unit.nodes, rules, styleCache)
        expect(payload.atoms).toHaveLength(0)
        expect(payload.requestText).not.toContain("secretToken")
        const swap = buildSwapPlan(unit, rules, styleCache)
        expect(swap.requestText).not.toContain("secretToken")
      }

      // Open Shadow DOM receives isolated .st-bilingual-wrapper styles and cleans them up on revertAll
      const shadowUnit = res.units.find((u) => u.container === visibleShadowP)!
      const renderManager = new RenderManager()
      renderManager.commitBilingual({
        unit: shadowUnit,
        translatedText: "开放 Shadow 组件段落",
        payload: extractInlineAtomPayload(shadowUnit.nodes, rules, styleCache),
        styleCache,
      })

      expect(visibleShadow.querySelector('style[data-st-shadow-css="true"]')).not.toBeNull()
      expect(visibleShadowP.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe(
        "开放 Shadow 组件段落",
      )

      renderManager.revertAll()
      expect(visibleShadow.querySelector('style[data-st-shadow-css="true"]')).toBeNull()
      expect(visibleShadowP.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

function facet1BlockPadding(el: HTMLElement): number {
  return Number.parseFloat(el.style.getPropertyValue("padding-top")) || 0
}
