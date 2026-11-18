// @vitest-environment jsdom
import { h, render } from "preact"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { OptionsApp } from "@/options/main"
import { PopupApp } from "@/popup/main"
import { DEFAULT_SETTINGS } from "@/shared/config"
import type { AppSettings } from "@/shared/schema"

async function flushUi(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe("OptionsApp and PopupApp boundary validation and error state recovery", () => {
  let host: HTMLDivElement

  beforeEach(() => {
    document.body.innerHTML = ""
    host = document.createElement("div")
    document.body.appendChild(host)
  })

  afterEach(() => {
    render(null, host)
    vi.unstubAllGlobals()
  })

  it("blocks invalid OptionsApp saves, surfaces dropped background saves, and guards undefined test responses", async () => {
    const savedPayloads: AppSettings[] = []
    let dropSaveSilently = false

    vi.stubGlobal("browser", {
      storage: {
        onChanged: {
          addListener: () => undefined,
          removeListener: () => undefined,
        },
      },
      runtime: {
        sendMessage: async (msg: { type: string; settings?: AppSettings }) => {
          if (msg.type === "GET_SETTINGS") {
            return savedPayloads[savedPayloads.length - 1] ?? DEFAULT_SETTINGS
          }
          if (msg.type === "UI_GET_CACHE_STATS") {
            return { entryCount: 3, approxBytes: 2048 }
          }
          if (msg.type === "SAVE_SETTINGS") {
            if (dropSaveSilently) return undefined
            if (msg.settings) savedPayloads.push(msg.settings)
            return { ok: true }
          }
          if (msg.type === "UI_TEST_ENGINE") {
            return undefined
          }
          return { ok: true }
        },
      },
    })

    render(h(OptionsApp, null), host)
    await flushUi(4)

    const inputs = Array.from(host.querySelectorAll("input")).filter(
      (el) => el.type !== "checkbox" && el.type !== "password",
    )
    // Source lang, Target lang, Base URL, Model name
    const modelInput = inputs[3]!
    expect(modelInput.value).toBe("qwen3.5:9b")

    // Clear required model field -> Save must NOT claim "设置已保存" and must show alert
    modelInput.value = "   "
    modelInput.dispatchEvent(new Event("input", { bubbles: true }))
    await flushUi(2)

    const buttons = Array.from(host.querySelectorAll("button"))
    const saveBtn = buttons.find((b) => b.textContent?.includes("保存配置"))!
    const testBtn = buttons.find((b) => b.textContent?.includes("测试当前引擎"))!

    saveBtn.click()
    await flushUi(3)
    expect(savedPayloads).toHaveLength(0)
    expect(saveBtn.textContent).toBe("保存配置")
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("请填写非空")

    // Clicking Test Engine with invalid settings fails cleanly without TypeError
    testBtn.click()
    await flushUi(2)
    expect(host.textContent).toContain("失败:")

    // Restore valid model, simulate silent undefined response from background -> must show failure alert
    modelInput.value = "qwen3.5:9b"
    modelInput.dispatchEvent(new Event("input", { bubbles: true }))
    await flushUi(2)

    dropSaveSilently = true
    saveBtn.click()
    await flushUi(3)
    expect(saveBtn.textContent).toBe("保存配置")
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("保存失败")

    // Test Engine receiving undefined response handles gracefully without TypeError
    testBtn.click()
    await flushUi(3)
    expect(host.textContent).toContain("扩展后台未返回响应")

    // Healthy save persists settings and shows "设置已保存"
    dropSaveSilently = false
    saveBtn.click()
    await flushUi(3)
    expect(savedPayloads[0]?.openai.model).toBe("qwen3.5:9b")
    expect(saveBtn.textContent).toBe("设置已保存")

    // Textarea raw draft preserves Enter newlines and Space characters in CSS descendant selectors,
    // rejects relative baseUrl, and preserves same-tick multi-field autofill
    const textareas = Array.from(host.querySelectorAll("textarea"))
    const hostsArea = textareas[0]!
    const exclArea = textareas[1]!

    hostsArea.value = "github.com\n"
    hostsArea.dispatchEvent(new Event("input", { bubbles: true }))
    exclArea.value = ".card "
    exclArea.dispatchEvent(new Event("input", { bubbles: true }))
    await flushUi(2)
    // Must NOT swallow trailing newline or trailing space while typing
    expect(hostsArea.value).toBe("github.com\n")
    expect(exclArea.value).toBe(".card ")

    hostsArea.value = "github.com\n  gitlab.com  \n"
    hostsArea.dispatchEvent(new Event("input", { bubbles: true }))
    hostsArea.dispatchEvent(new Event("blur", { bubbles: true }))
    exclArea.value = ".card .badge\n"
    exclArea.dispatchEvent(new Event("input", { bubbles: true }))
    exclArea.dispatchEvent(new Event("blur", { bubbles: true }))
    await flushUi(2)
    expect(hostsArea.value).toBe("github.com\ngitlab.com")
    expect(exclArea.value).toBe(".card .badge")

    // Relative / scheme-less baseUrl must be rejected before saving or testing
    const baseUrlInput = inputs[2]!
    const passInput = host.querySelector<HTMLInputElement>('input[type="password"]')!
    baseUrlInput.value = "/relative/v1"
    baseUrlInput.dispatchEvent(new Event("input", { bubbles: true }))
    await flushUi(2)
    saveBtn.click()
    await flushUi(2)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("http://")

    // Same-tick multi-field autofill preserves both baseUrl and apiKey
    baseUrlInput.value = "https://api.example.com/v1"
    baseUrlInput.dispatchEvent(new Event("input", { bubbles: true }))
    passInput.value = "sk-autofill-key"
    passInput.dispatchEvent(new Event("input", { bubbles: true }))
    await flushUi(2)

    saveBtn.click()
    await flushUi(3)
    const lastSaved = savedPayloads[savedPayloads.length - 1]!
    expect(lastSaved.openai.baseUrl).toBe("https://api.example.com/v1")
    expect(lastSaved.openai.apiKey).toBe("sk-autofill-key")
    expect(lastSaved.skipRules.disabledHosts).toEqual(["github.com", "gitlab.com"])
    expect(lastSaved.skipRules.excludeSelectors).toEqual([".card .badge"])
  })

  it("allows one-click revert in PopupApp when status is error with partial translations", async () => {
    let currentStatus: "error" | "idle" = "error"
    let currentTranslatedCount = 4

    vi.stubGlobal("browser", {
      runtime: {
        sendMessage: async (msg: { type: string }) => {
          if (msg.type === "GET_SETTINGS") {
            return DEFAULT_SETTINGS
          }
          if (msg.type === "UI_GET_ACTIVE_TAB_STATE") {
            return {
              status: currentStatus,
              displayMode: "bilingual",
              mainContentOnly: true,
              translatedCount: currentTranslatedCount,
              pendingCount: 0,
              skippedReason: null,
              lastError: currentStatus === "error" ? "HTTP 500 Internal Server Error" : null,
              host: "example.com",
            }
          }
          if (msg.type === "UI_TOGGLE_ACTIVE_TAB") {
            currentStatus = "idle"
            currentTranslatedCount = 0
            return {
              status: "idle",
              displayMode: "bilingual",
              mainContentOnly: true,
              translatedCount: 0,
              pendingCount: 0,
              skippedReason: null,
              lastError: null,
              host: "example.com",
            }
          }
          return { ok: true }
        },
      },
    })

    render(h(PopupApp, null), host)
    await flushUi(4)

    const toggleBtn = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("还原当前页面原文") || b.textContent?.includes("翻译当前页面"),
    )!
    // Partial translation in error state must offer "还原当前页面原文"
    expect(toggleBtn.textContent).toBe("还原当前页面原文")

    toggleBtn.click()
    await flushUi(3)
    expect(toggleBtn.textContent).toBe("翻译当前页面")
  })

  it("preserves user edits made in OptionsApp before slow initial loadAll() resolves", async () => {
    let releaseInitialGet!: (val: AppSettings) => void
    let initialLoadPending = true
    const saved: AppSettings[] = []

    const storedSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      openai: {
        ...DEFAULT_SETTINGS.openai,
        baseUrl: "https://stored.example.com/v1",
        apiKey: "sk-stored",
        model: "gpt-4o-mini",
      },
      skipRules: {
        ...DEFAULT_SETTINGS.skipRules,
        disabledHosts: ["stored.org"],
        excludeSelectors: [".stored-banner"],
      },
    }

    vi.stubGlobal("browser", {
      storage: {
        onChanged: {
          addListener: () => undefined,
          removeListener: () => undefined,
        },
      },
      runtime: {
        sendMessage: async (msg: { type: string; settings?: AppSettings }) => {
          if (msg.type === "GET_SETTINGS") {
            if (initialLoadPending) {
              initialLoadPending = false
              return new Promise<AppSettings>((resolve) => {
                releaseInitialGet = resolve
              })
            }
            return saved[saved.length - 1] ?? storedSettings
          }
          if (msg.type === "UI_GET_CACHE_STATS") {
            return { entryCount: 12, approxBytes: 4096 }
          }
          if (msg.type === "SAVE_SETTINGS") {
            if (msg.settings) saved.push(msg.settings)
            return { ok: true }
          }
          return { ok: true }
        },
      },
    })

    render(h(OptionsApp, null), host)
    await flushUi(1)

    // User edits disabledHosts textarea and password API key BEFORE initial loadAll() resolves
    const [hostsArea, exclArea] = Array.from(host.querySelectorAll("textarea"))
    const passInput = host.querySelector<HTMLInputElement>('input[type="password"]')!
    hostsArea!.value = "early-typed.dev\n"
    hostsArea!.dispatchEvent(new Event("input", { bubbles: true }))
    passInput.value = "sk-early-autofill"
    passInput.dispatchEvent(new Event("input", { bubbles: true }))
    await flushUi(1)

    // Now async loadAll() finishes -> dirty fields stay intact while untouched fields hydrate from storage
    releaseInitialGet(storedSettings)
    await flushUi(3)

    expect(hostsArea!.value).toBe("early-typed.dev\n")
    expect(exclArea!.value).toBe(".stored-banner")
    expect(passInput.value).toBe("sk-early-autofill")

    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("保存配置"),
    )!
    saveBtn.click()
    await flushUi(3)

    expect(saved).toHaveLength(1)
    expect(saved[0]?.openai.apiKey).toBe("sk-early-autofill")
    expect(saved[0]?.openai.baseUrl).toBe("https://stored.example.com/v1")
    expect(saved[0]?.skipRules.disabledHosts).toEqual(["early-typed.dev"])
    expect(saved[0]?.skipRules.excludeSelectors).toEqual([".stored-banner"])
  })
})
