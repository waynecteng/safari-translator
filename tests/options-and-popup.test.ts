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
})
