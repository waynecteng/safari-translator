// @vitest-environment jsdom
import fs from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TranslationCache } from "@/background/cache"
import { ProxyFetchError, setProxyJsonTransport } from "@/background/proxy-fetch"
import { BILINGUAL_WRAPPER_CLASS } from "@/content/dom/filter"
import { bootstrapContent } from "@/content/index"
import { DEFAULT_SETTINGS, STORAGE_SETTINGS_KEY } from "@/shared/config"
import type { GmBridge } from "@/userscript/gm-api"
import { UserscriptSettingsStore } from "@/userscript/gm-settings"
import { createGmJsonTransport } from "@/userscript/gm-transport"
import { bootstrapUserscript } from "@/userscript/index"

function createMemoryGmBridge(
  xhrResponder?: (details: Parameters<GmXmlHttpRequestFn>[0]) => GmXhrControl,
): { gm: GmBridge; storage: Map<string, unknown>; styles: string[] } {
  const storage = new Map<string, unknown>()
  const styles: string[] = []
  const gm: GmBridge = {
    getValue: async (key, defaultValue) =>
      storage.has(key) ? storage.get(key) : defaultValue,
    setValue: async (key, value) => {
      storage.set(key, value)
    },
    addStyle: async (css) => {
      styles.push(css)
    },
  }
  if (xhrResponder) {
    gm.xmlHttpRequest = xhrResponder
  }
  return { gm, storage, styles }
}

async function flushAsync(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe("Userscript GM transport and settings store", () => {
  afterEach(() => {
    setProxyJsonTransport(null)
  })

  it("maps HTTP errors, timeouts, network errors, and aborts cleanly via GM_xmlhttpRequest", async () => {
    let abortCalled = 0
    const transport = createGmJsonTransport((details) => {
      if (details.url.includes("ok")) {
        queueMicrotask(() =>
          details.onload?.({
            status: 200,
            statusText: "OK",
            responseText: JSON.stringify({ ok: true }),
          }),
        )
        return { abort: () => undefined }
      }
      if (details.url.includes("rate-limit")) {
        queueMicrotask(() =>
          details.onload?.({
            status: 429,
            statusText: "Too Many Requests",
            responseText: "slow down",
          }),
        )
        return { abort: () => undefined }
      }
      if (details.url.includes("timeout")) {
        queueMicrotask(() => details.ontimeout?.({}))
        return { abort: () => undefined }
      }
      if (details.url.includes("net-err")) {
        queueMicrotask(() => details.onerror?.({ statusText: "ECONNREFUSED" }))
        return { abort: () => undefined }
      }
      // Hang until aborted; also simulate quoid/userscripts augmented Promise rejecting on abort
      const p = Promise.resolve().then(() => {
        throw new Error("aborted promise noise")
      })
      return Object.assign(p, {
        abort: () => {
          abortCalled += 1
          details.onabort?.({})
        },
      })
    })

    await expect(transport("https://api.example/ok", { method: "POST" })).resolves.toEqual({
      ok: true,
    })

    await expect(
      transport("https://api.example/rate-limit", { method: "POST" }),
    ).rejects.toMatchObject({
      name: "ProxyFetchError",
      kind: "http",
      statusCode: 429,
      retryable: true,
    } satisfies Partial<ProxyFetchError>)

    await expect(
      transport("https://api.example/timeout", { method: "POST" }),
    ).rejects.toMatchObject({
      kind: "timeout",
      retryable: true,
    })

    await expect(
      transport("https://api.example/net-err", { method: "POST" }),
    ).rejects.toMatchObject({
      kind: "network",
      retryable: true,
    })

    const controller = new AbortController()
    const inflight = transport("https://api.example/hang", {
      method: "POST",
      signal: controller.signal,
    })
    controller.abort()
    await expect(inflight).rejects.toMatchObject({
      kind: "aborted",
      retryable: false,
    })
    expect(abortCalled).toBe(1)
  })

  it("persists AppSettings and UI prefs via GM storage and notifies subscribers", async () => {
    const { gm, storage } = createMemoryGmBridge()
    const storeA = new UserscriptSettingsStore(gm)
    const onChange = vi.fn()
    storeA.subscribe(onChange)

    await storeA.load()
    expect(storeA.getSettingsSync().mainContentOnly).toBe(true)

    await storeA.saveSettings({
      ...DEFAULT_SETTINGS,
      activeEngine: "openai-compatible",
      targetLang: "ja",
    })
    await storeA.saveUiPrefs({ topPx: 320, capsuleHidden: true })

    expect(onChange).toHaveBeenCalled()
    expect(storage.size).toBe(2)

    const storeB = new UserscriptSettingsStore(gm)
    const loaded = await storeB.load()
    expect(loaded.settings.activeEngine).toBe("openai-compatible")
    expect(loaded.settings.targetLang).toBe("ja")
    expect(loaded.uiPrefs).toEqual({ topPx: 320, capsuleHidden: true })
  })
})

describe("Userscript UI, Shadow DOM isolation, and translation flow", () => {
  let teardown: (() => void) | undefined

  beforeEach(() => {
    document.head.innerHTML = ""
    document.body.innerHTML = ""
  })

  afterEach(() => {
    teardown?.()
    teardown = undefined
    setProxyJsonTransport(null)
    document.getElementById("st-userscript-root")?.remove()
    document.documentElement.removeAttribute("data-st-active-runtime")
  })

  it("one-click translates/reverts via capsule without opening panel, opens panel via right-click/Alt+P, and guards inputs", async () => {
    document.body.innerHTML = `
      <main>
        <article>
          <p id="p1">Streaming responses lower perceived latency for users reading long articles.</p>
        </article>
      </main>
    `
    const { gm, styles } = createMemoryGmBridge((details) => {
      queueMicrotask(() =>
        details.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify([["流式响应降低了长文章阅读时的感知延迟。"], "en"]),
        }),
      )
      return { abort: () => undefined }
    })

    teardown = bootstrapUserscript({ gm, cache: new TranslationCache() })
    await flushAsync(2)

    expect(styles.some((s) => s.includes(BILINGUAL_WRAPPER_CLASS))).toBe(true)

    const host = document.getElementById("st-userscript-root")
    expect(host).not.toBeNull()
    expect(host?.getAttribute("data-st-ignore")).toBe("true")

    const shadow = host!.shadowRoot!
    const capsule = shadow.querySelector<HTMLButtonElement>(".st-capsule")
    expect(capsule).not.toBeNull()
    expect(shadow.querySelector(".st-capsule-gear")).toBeNull()
    expect(shadow.querySelector(".st-capsule-badge")).toBeNull()

    // Dragging > 4px moves the capsule cleanly without translating or opening the panel
    capsule!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientY: 180 }))
    capsule!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, button: 0, clientY: 260 }))
    capsule!.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientY: 260 }))
    capsule!.click()
    await flushAsync(4)
    expect(shadow.querySelector(".st-panel")).toBeNull()
    expect(document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(0)
    expect(shadow.querySelector<HTMLElement>(".st-capsule-wrap")?.style.top).toBe("260px")

    // Single click translates directly without opening the panel
    await new Promise((resolve) => setTimeout(resolve, 170))
    capsule!.click()
    await flushAsync(8)

    expect(shadow.querySelector(".st-panel")).toBeNull()
    const wrappers = document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)
    expect(wrappers.length).toBe(1)
    expect(wrappers[0]?.textContent).toContain("流式响应降低了长文章阅读时的感知延迟。")
    expect(shadow.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(0)

    // Second click reverts directly without opening the panel
    capsule!.click()
    await flushAsync(4)
    expect(shadow.querySelector(".st-panel")).toBeNull()
    expect(document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(0)

    // Right-clicking capsule opens the secondary panel at the capsule height
    capsule!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))
    await flushAsync(3)
    const panel = shadow.querySelector<HTMLElement>(".st-panel")
    expect(panel).not.toBeNull()
    expect(panel?.style.getPropertyValue("--st-panel-top")).toBe("260px")

    // Esc closes panel; Alt+P reopens panel cleanly
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    await flushAsync(2)
    expect(shadow.querySelector(".st-panel")).toBeNull()

    window.dispatchEvent(
      new KeyboardEvent("keydown", { altKey: true, code: "KeyP", key: "π", bubbles: true }),
    )
    await flushAsync(2)
    expect(shadow.querySelector(".st-panel")).not.toBeNull()

    // CTA inside panel translates and Alt+T reverts
    const cta = shadow.querySelector<HTMLButtonElement>(".st-cta")
    expect(cta?.textContent).toContain("翻译当前页面")
    cta!.click()
    await flushAsync(8)
    expect(document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(1)

    // Keyboard shortcut Alt+T (using e.code to match macOS Option key) should revert page
    window.dispatchEvent(
      new KeyboardEvent("keydown", { altKey: true, code: "KeyT", key: "†", bubbles: true }),
    )
    await flushAsync(4)
    expect(document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(0)

    // Shortcuts must NOT fire while focused inside an input inside Shadow DOM (retargeted event.target) or light DOM
    const panelSettingsBtn = Array.from(shadow.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "设置",
    )!
    panelSettingsBtn.click()
    await flushAsync(2)

    const shadowInput = shadow.querySelector<HTMLInputElement>("input.st-input")!
    expect(shadowInput).not.toBeNull()
    shadowInput.focus()
    shadowInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        altKey: true,
        code: "KeyT",
        key: "†",
        bubbles: true,
        composed: true,
      }),
    )
    shadowInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        altKey: true,
        code: "KeyP",
        key: "π",
        bubbles: true,
        composed: true,
      }),
    )
    await flushAsync(4)
    expect(shadow.querySelector(".st-panel")).not.toBeNull()
    expect(document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(0)

    const webComp = document.createElement("div")
    const webCompShadow = webComp.attachShadow({ mode: "open" })
    const webCompInput = document.createElement("input")
    webCompShadow.appendChild(webCompInput)
    document.body.appendChild(webComp)
    webCompInput.focus()
    webCompInput.dispatchEvent(
      new KeyboardEvent("keydown", {
        altKey: true,
        code: "KeyT",
        key: "†",
        bubbles: true,
        composed: true,
      }),
    )
    await flushAsync(4)
    expect(document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(0)
  })

  it("opens panel automatically when clicking capsule hits a skipped host or error badge", async () => {
    document.body.innerHTML = `<main><article><p>Skipped host paragraph for panel fallback test.</p></article></main>`
    const { gm: skipGm, storage } = createMemoryGmBridge()
    storage.set(STORAGE_SETTINGS_KEY, {
      ...DEFAULT_SETTINGS,
      skipRules: {
        ...DEFAULT_SETTINGS.skipRules,
        disabledHosts: [globalThis.location?.hostname || "localhost"],
      },
    })

    teardown = bootstrapUserscript({ gm: skipGm, cache: new TranslationCache() })
    await flushAsync(3)

    const skipShadow = document.getElementById("st-userscript-root")!.shadowRoot!
    skipShadow.querySelector<HTMLButtonElement>(".st-capsule")!.click()
    await flushAsync(4)

    expect(skipShadow.querySelector<HTMLElement>(".st-panel")).not.toBeNull()
    expect(skipShadow.querySelector(".st-notice")?.textContent).toContain("当前域名已配置跳过翻译")

    teardown?.()
    teardown = undefined

    // Now test network error -> red error badge (!) -> click opens panel with error notice
    document.body.innerHTML = `<main><article><p>Network failure triggers error badge and panel inspection.</p></article></main>`
    const { gm: errGm } = createMemoryGmBridge((details) => {
      queueMicrotask(() => details.onerror?.({ statusText: "ECONNREFUSED" }))
      return { abort: () => undefined }
    })

    teardown = bootstrapUserscript({ gm: errGm, cache: new TranslationCache() })
    await flushAsync(2)

    const errShadow = document.getElementById("st-userscript-root")!.shadowRoot!
    const errCapsule = errShadow.querySelector<HTMLButtonElement>(".st-capsule")!
    errCapsule.click()
    await flushAsync(10)

    expect(errCapsule.getAttribute("data-status")).toBe("error")
    expect(errShadow.querySelector(".st-capsule-badge")).toBeNull()

    errCapsule.click()
    await flushAsync(3)
    expect(errShadow.querySelector<HTMLElement>(".st-panel")).not.toBeNull()
    expect(errShadow.querySelector('.st-notice[data-tone="error"]')?.textContent).toBeTruthy()
  })

  it("executes built safari-translator.user.js inside quoid/userscripts lexical Function sandbox", async () => {
    const builtPath = path.resolve(
      import.meta.dirname,
      "../dist/userscript/safari-translator.user.js",
    )
    expect(fs.existsSync(builtPath)).toBe(true)
    const builtCode = fs.readFileSync(builtPath, "utf8")

    document.body.innerHTML = `<article><p>Userscripts sandbox check paragraph text.</p></article>`

    const { gm, styles } = createMemoryGmBridge((details) => {
      queueMicrotask(() =>
        details.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify([["Userscripts 沙盒检测段落文本。"], "en"]),
        }),
      )
      return { abort: () => undefined }
    })

    // Mirror quoid/userscripts entry-userscripts.js: inject APIs ONLY as Function parameters, not on window
    const apis = {
      GM: {
        getValue: gm.getValue,
        setValue: gm.setValue,
        addStyle: gm.addStyle,
        xmlHttpRequest: gm.xmlHttpRequest,
        info: { scriptHandler: "Userscripts", version: "4.0.0" },
      },
      GM_info: { scriptHandler: "Userscripts", version: "4.0.0" },
      GM_xmlhttpRequest: gm.xmlHttpRequest,
    }

    const runner = new Function(`{${Object.keys(apis).join(",")}}`, builtCode)
    runner(apis)
    await flushAsync(3)

    const host = document.getElementById("st-userscript-root")
    expect(host).not.toBeNull()
    expect(styles.some((s) => s.includes(BILINGUAL_WRAPPER_CLASS))).toBe(true)

    // Invoke cleanup exposed by bundle so global listeners stay clean
    const cleanup = Reflect.get(globalThis, "__stUserscriptCleanup")
    expect(typeof cleanup).toBe("function")
    teardown = cleanup as () => void
  })

  it("binds this on GM.xmlHttpRequest, never flashes hidden capsule on load, and unlocks CTA after removing disabledHost", async () => {
    // 1) Verify resolveGmBridge preserves `this === GM` when calling GM.xmlHttpRequest
    let observedThis: unknown = null
    const gmObj = {
      tag: "gm-host-instance",
      xmlHttpRequest(this: unknown, details: Parameters<GmXmlHttpRequestFn>[0]) {
        observedThis = this
        queueMicrotask(() =>
          details.onload?.({
            status: 200,
            statusText: "OK",
            responseText: JSON.stringify([["已绑定上下文译文"], "en"]),
          }),
        )
        return { abort: () => undefined }
      },
    }
    vi.stubGlobal("GM", gmObj)
    try {
      const { resolveGmBridge } = await import("@/userscript/gm-api")
      const resolved = resolveGmBridge()
      expect(typeof resolved.xmlHttpRequest).toBe("function")
      resolved.xmlHttpRequest!({ url: "https://example.com" })
      expect(observedThis).toBe(gmObj)
    } finally {
      vi.unstubAllGlobals()
    }

    // 2) capsuleHidden: true in storage must never render .st-capsule on startup
    document.body.innerHTML = `<main><article><p>Paragraph on page with hidden capsule preference.</p></article></main>`
    const { gm: hiddenGm, storage: hiddenStore } = createMemoryGmBridge((details) => {
      queueMicrotask(() =>
        details.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify([["译文内容"], "en"]),
        }),
      )
      return { abort: () => undefined }
    })
    hiddenStore.set("safari_translator_userscript_ui_v1", { topPx: 240, capsuleHidden: true })
    hiddenStore.set(STORAGE_SETTINGS_KEY, {
      ...DEFAULT_SETTINGS,
      skipRules: {
        ...DEFAULT_SETTINGS.skipRules,
        disabledHosts: [globalThis.location?.hostname || "localhost"],
      },
    })

    teardown = bootstrapUserscript({ gm: hiddenGm, cache: new TranslationCache() })
    // Neither immediately nor after storage load should .st-capsule appear
    expect(document.getElementById("st-userscript-root")).toBeNull()
    await flushAsync(3)
    const shadow = document.getElementById("st-userscript-root")!.shadowRoot!
    expect(shadow.querySelector(".st-capsule")).toBeNull()

    // 3) Trigger skipped host via Alt+T, then remove disabledHosts in settings -> CTA unlocks immediately without reload
    window.dispatchEvent(
      new KeyboardEvent("keydown", { altKey: true, code: "KeyT", bubbles: true }),
    )
    window.dispatchEvent(
      new KeyboardEvent("keydown", { altKey: true, code: "KeyP", bubbles: true }),
    )
    await flushAsync(4)

    const ctaBefore = shadow.querySelector<HTMLButtonElement>(".st-cta")!
    expect(ctaBefore.disabled).toBe(true)

    const settingsBtn = Array.from(shadow.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "设置",
    )!
    settingsBtn.click()
    await flushAsync(2)

    const disabledHostsArea = shadow.querySelectorAll<HTMLTextAreaElement>("textarea.st-textarea")[0]!
    disabledHostsArea.value = ""
    disabledHostsArea.dispatchEvent(new Event("input", { bubbles: true }))
    await flushAsync(2)

    const saveBtn = Array.from(shadow.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("保存配置"),
    )!
    saveBtn.click()
    await flushAsync(4)

    expect(ctaBefore.disabled).toBe(false)
    ctaBefore.click()
    await flushAsync(8)
    expect(document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(1)
  })

  it("preserves textarea newlines/spaces, blocks unvalidated/relative baseUrl test leaks, and clears error badge on settings save", async () => {
    document.body.innerHTML = `<main><article><p>${"Long article paragraph for error recovery and draft validation testing. ".repeat(3)}</p></article></main>`
    const xhrCalls: Array<{ url: string; auth: string | undefined }> = []
    let failTranslation = true

    const { gm } = createMemoryGmBridge((details) => {
      xhrCalls.push({ url: details.url, auth: details.headers?.Authorization })
      queueMicrotask(() => {
        if (failTranslation) {
          details.onload?.({ status: 401, statusText: "Unauthorized", responseText: "bad key" })
          return
        }
        details.onload?.({
          status: 200,
          statusText: "OK",
          responseText: JSON.stringify({
            choices: [{ message: { content: "修复配置后的一键译文。" } }],
          }),
        })
      })
      return { abort: () => undefined }
    })

    teardown = bootstrapUserscript({ gm, cache: new TranslationCache() })
    await flushAsync(3)

    const shadow = document.getElementById("st-userscript-root")!.shadowRoot!
    const capsule = shadow.querySelector<HTMLButtonElement>(".st-capsule")!
    capsule.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))
    await flushAsync(2)

    // Switch activeEngine to OpenAI and trigger 401 error
    Array.from(shadow.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("qwen"))!
      .click()
    await flushAsync(2)
    shadow.querySelector<HTMLButtonElement>(".st-cta")!.click()
    await flushAsync(5)
    expect(shadow.querySelector('.st-notice[data-tone="error"]')?.textContent).toContain("401")

    // Open settings
    Array.from(shadow.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "设置")!
      .click()
    await flushAsync(2)

    // 1) Textarea preserves Enter and Space while typing
    const areas = shadow.querySelectorAll<HTMLTextAreaElement>("textarea.st-textarea")
    areas[0]!.value = "example.org\n"
    areas[0]!.dispatchEvent(new Event("input", { bubbles: true }))
    areas[1]!.value = ".sidebar "
    areas[1]!.dispatchEvent(new Event("input", { bubbles: true }))
    await flushAsync(2)
    expect(areas[0]!.value).toBe("example.org\n")
    expect(areas[1]!.value).toBe(".sidebar ")

    // 2) Blank or relative baseUrl in handleTestEngine MUST NOT send Authorization Bearer over XHR
    const inputs = shadow.querySelectorAll<HTMLInputElement>("input.st-input")
    const baseUrlInput = inputs[2]!
    const apiKeyInput = inputs[4]!

    xhrCalls.length = 0
    baseUrlInput.value = "/relative-trap"
    baseUrlInput.dispatchEvent(new Event("input", { bubbles: true }))
    apiKeyInput.value = "sk-DO-NOT-LEAK"
    apiKeyInput.dispatchEvent(new Event("input", { bubbles: true }))
    await flushAsync(2)

    const testBtn = Array.from(shadow.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("测试当前引擎"),
    )!
    testBtn.click()
    await flushAsync(3)
    expect(xhrCalls).toHaveLength(0)
    expect(shadow.textContent).toContain("失败:")

    // 3) Same-tick autofill of valid https baseUrl + apiKey, then Save clears error state so capsule translates on 1 click
    failTranslation = false
    baseUrlInput.value = "https://api.example.com/v1"
    baseUrlInput.dispatchEvent(new Event("input", { bubbles: true }))
    apiKeyInput.value = "sk-VALID-KEY"
    apiKeyInput.dispatchEvent(new Event("input", { bubbles: true }))
    await flushAsync(2)

    Array.from(shadow.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("保存配置"))!
      .click()
    await flushAsync(4)

    // Close panel -> capsule must be idle (not stuck in red error state) and 1 click translates immediately
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    await flushAsync(2)
    const restoredCapsule = shadow.querySelector<HTMLButtonElement>(".st-capsule")!
    expect(restoredCapsule.getAttribute("data-status")).toBe("idle")

    restoredCapsule.click()
    await flushAsync(8)
    expect(shadow.querySelector(".st-panel")).toBeNull()
    expect(document.body.querySelector(`.${BILINGUAL_WRAPPER_CLASS}`)?.textContent).toBe(
      "修复配置后的一键译文。",
    )
    expect(xhrCalls[xhrCalls.length - 1]).toEqual({
      url: "https://api.example.com/v1/chat/completions",
      auth: "Bearer sk-VALID-KEY",
    })
  })

  it("enforces mutual exclusion via data-st-active-runtime between extension content script and userscript", async () => {
    document.body.innerHTML = `<main><article><p>Mutual exclusion check paragraph.</p></article></main>`
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const { gm } = createMemoryGmBridge()

    try {
      // 1) Extension mounts first -> blocks userscript from double-mounting UI/session
      const cleanupContent = bootstrapContent()
      expect(typeof cleanupContent).toBe("function")
      expect(document.documentElement.dataset.stActiveRuntime).toBe("extension")

      const skippedUserscript = bootstrapUserscript({ gm, cache: new TranslationCache() })
      expect(skippedUserscript).toBeUndefined()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      await flushAsync(2)
      expect(document.getElementById("st-userscript-root")).toBeNull()

      // Teardown extension -> releases lock so userscript can mount cleanly
      cleanupContent?.()
      expect(document.documentElement.dataset.stActiveRuntime).toBeUndefined()

      teardown = bootstrapUserscript({ gm, cache: new TranslationCache() })
      expect(typeof teardown).toBe("function")
      expect(document.documentElement.dataset.stActiveRuntime).toBe("userscript")
      await flushAsync(2)
      expect(document.getElementById("st-userscript-root")).not.toBeNull()

      // 2) Userscript active -> blocks extension content script from mounting a second session
      const skippedContent = bootstrapContent()
      expect(skippedContent).toBeUndefined()
      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(document.documentElement.dataset.stActiveRuntime).toBe("userscript")

      // Teardown userscript -> releases lock cleanly
      teardown?.()
      teardown = undefined
      expect(document.documentElement.dataset.stActiveRuntime).toBeUndefined()
    } finally {
      warnSpy.mockRestore()
    }
  })
})
