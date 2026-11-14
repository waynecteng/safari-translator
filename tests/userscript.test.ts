// @vitest-environment jsdom
import fs from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TranslationCache } from "@/background/cache"
import { ProxyFetchError, setProxyJsonTransport } from "@/background/proxy-fetch"
import { BILINGUAL_WRAPPER_CLASS } from "@/content/dom/filter"
import { DEFAULT_SETTINGS } from "@/shared/config"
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
  })

  it("mounts Shadow DOM capsule, opens panel, translates bilingual and reverts via Alt+T", async () => {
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

    // Dragging > 4px moves the capsule cleanly without popping open the panel
    capsule!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, clientY: 180 }))
    capsule!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, button: 0, clientY: 260 }))
    capsule!.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientY: 260 }))
    capsule!.click()
    await flushAsync(4)
    expect(shadow.querySelector(".st-panel")).toBeNull()
    expect(shadow.querySelector<HTMLElement>(".st-capsule-wrap")?.style.top).toBe("260px")

    // Wait out drag-click suppression window, then click capsule to open panel
    await new Promise((resolve) => setTimeout(resolve, 170))
    capsule!.click()
    await flushAsync(4)

    const panel = shadow.querySelector<HTMLElement>(".st-panel")
    expect(panel).not.toBeNull()
    expect(panel?.style.getPropertyValue("--st-panel-top")).toBe("260px")

    const cta = shadow.querySelector<HTMLButtonElement>(".st-cta")
    expect(cta?.textContent).toContain("翻译当前页面")
    cta!.click()
    await flushAsync(8)

    const wrappers = document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`)
    expect(wrappers.length).toBe(1)
    expect(wrappers[0]?.textContent).toContain("流式响应降低了长文章阅读时的感知延迟。")
    expect(shadow.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(0)

    // Keyboard shortcut Alt+T (using e.code to match macOS Option key) should revert page
    window.dispatchEvent(
      new KeyboardEvent("keydown", { altKey: true, code: "KeyT", key: "†", bubbles: true }),
    )
    await flushAsync(4)
    expect(document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(0)

    // Shortcuts must NOT fire while focused inside an input inside Shadow DOM or page
    const input = document.createElement("input")
    document.body.appendChild(input)
    input.focus()
    input.dispatchEvent(
      new KeyboardEvent("keydown", { altKey: true, code: "KeyT", key: "†", bubbles: true }),
    )
    await flushAsync(4)
    expect(document.body.querySelectorAll(`.${BILINGUAL_WRAPPER_CLASS}`).length).toBe(0)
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
})
