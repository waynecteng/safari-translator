import { describe, expect, it, vi } from "vitest"
import {
  DEFAULT_SETTINGS,
  isLocalOpenAIEndpoint,
  parseStoredSettings,
  resolveActiveEngineConfig,
} from "@/shared/config"
import {
  addStorageChangeListener,
  injectTabContentScript,
  queryActiveTab,
  sendRuntimeMessage,
  sendTabMessage,
  storageGet,
  storageSet,
} from "@/shared/ext"
import { RuntimeErrorResponseSchema, RuntimeMessageSchema } from "@/shared/schema"

describe("config and boundary schema validation", () => {
  it("falls back cleanly on null or corrupt stored settings", () => {
    expect(DEFAULT_SETTINGS.mainContentOnly).toBe(true)
    expect(parseStoredSettings({}).mainContentOnly).toBe(true)
    expect(parseStoredSettings(null)).toEqual(DEFAULT_SETTINGS)
    expect(parseStoredSettings("invalid")).toEqual(DEFAULT_SETTINGS)
    expect(parseStoredSettings({ version: 999, activeEngine: "bad" })).toEqual(DEFAULT_SETTINGS)
  })

  it("merges partial nested user overrides onto defaults", () => {
    const parsed = parseStoredSettings({
      activeEngine: "openai-compatible",
      displayMode: "translation-only",
      openai: {
        model: "qwen3.5:9b",
        disableThinking: true,
      },
      skipRules: {
        disabledHosts: ["example.com"],
      },
    })

    expect(parsed.activeEngine).toBe("openai-compatible")
    expect(parsed.displayMode).toBe("translation-only")
    expect(parsed.openai.baseUrl).toBe(DEFAULT_SETTINGS.openai.baseUrl)
    expect(parsed.openai.model).toBe("qwen3.5:9b")
    expect(parsed.skipRules.disabledHosts).toEqual(["example.com"])
    expect(parsed.skipRules.excludeSelectors.length).toBeGreaterThan(5)
  })

  it("resolves discriminated engine config from settings", () => {
    const google = resolveActiveEngineConfig(DEFAULT_SETTINGS)
    expect(google).toEqual({ kind: "google-free" })

    const openai = resolveActiveEngineConfig({
      ...DEFAULT_SETTINGS,
      activeEngine: "openai-compatible",
    })
    expect(openai.kind).toBe("openai-compatible")
    if (openai.kind === "openai-compatible") {
      expect(openai.disableThinking).toBe(true)
      expect(openai.model).toBe("qwen3.5:9b")
    }
  })

  it("rejects malformed runtime IPC messages at boundary", () => {
    expect(
      RuntimeMessageSchema.safeParse({ type: "TRANSLATE_BATCH", items: [] }).success,
    ).toBe(false)
    expect(
      RuntimeMessageSchema.safeParse({ type: "CMD_SET_DISPLAY_MODE", mode: "invalid" }).success,
    ).toBe(false)
    expect(
      RuntimeMessageSchema.safeParse({ type: "CMD_SET_DISPLAY_MODE", mode: "bilingual" }).success,
    ).toBe(true)
    expect(
      RuntimeMessageSchema.safeParse({ type: "UI_SET_ACTIVE_ENGINE", engine: "openai-compatible" })
        .success,
    ).toBe(true)
    expect(
      RuntimeMessageSchema.safeParse({ type: "CMD_SET_ENGINE", engine: "google-free" }).success,
    ).toBe(true)

    expect(isLocalOpenAIEndpoint("http://127.0.0.1:11434/v1")).toBe(true)
    expect(isLocalOpenAIEndpoint("http://localhost:11434/api/chat")).toBe(true)
    expect(isLocalOpenAIEndpoint("https://api.openai.com/v1")).toBe(false)
    expect(
      RuntimeErrorResponseSchema.safeParse({ ok: false, error: "Receiving end does not exist" })
        .success,
    ).toBe(true)
  })

  it("calls WebExtension browser.* APIs without trailing callback and uses callbacks on chrome.*", async () => {
    const browserCalls: Array<{ name: string; argCount: number }> = []
    type StorageChangeFn = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) => void
    const changeListeners = new Set<StorageChangeFn>()

    const browserTabs = {
      sendMessage: async (...args: unknown[]) => {
        browserCalls.push({ name: "tabs.sendMessage", argCount: args.length })
        return { pong: true }
      },
      query: async (...args: unknown[]) => {
        browserCalls.push({ name: "tabs.query", argCount: args.length })
        return [{ id: 9 }]
      },
      insertCSS: async function (this: unknown, ...args: unknown[]) {
        expect(this).toBe(browserTabs)
        browserCalls.push({ name: "tabs.insertCSS", argCount: args.length })
      },
      executeScript: async function (this: unknown, ...args: unknown[]) {
        expect(this).toBe(browserTabs)
        browserCalls.push({ name: "tabs.executeScript", argCount: args.length })
        return []
      },
    }

    vi.stubGlobal("browser", {
      storage: {
        local: {
          get: async (...args: unknown[]) => {
            browserCalls.push({ name: "storage.get", argCount: args.length })
            return { k: "v" }
          },
          set: async (...args: unknown[]) => {
            browserCalls.push({ name: "storage.set", argCount: args.length })
          },
        },
        onChanged: {
          addListener: (fn: StorageChangeFn) => {
            changeListeners.add(fn)
          },
          removeListener: (fn: StorageChangeFn) => {
            changeListeners.delete(fn)
          },
        },
      },
      runtime: {
        sendMessage: async (...args: unknown[]) => {
          browserCalls.push({ name: "runtime.sendMessage", argCount: args.length })
          return { ok: true }
        },
      },
      tabs: browserTabs,
    })

    try {
      expect(await storageGet("k")).toBe("v")
      await storageSet("k", "next")
      expect(await sendRuntimeMessage({ type: "GET_SETTINGS" })).toEqual({ ok: true })
      expect(await sendTabMessage(9, { type: "CMD_GET_PAGE_STATE" })).toEqual({ pong: true })
      expect(await queryActiveTab()).toEqual({ id: 9 })
      await injectTabContentScript(9)

      // Must pass standard Promise argument counts (no extra trailing callback argument)
      expect(browserCalls).toEqual([
        { name: "storage.get", argCount: 1 },
        { name: "storage.set", argCount: 1 },
        { name: "runtime.sendMessage", argCount: 1 },
        { name: "tabs.sendMessage", argCount: 3 },
        { name: "tabs.query", argCount: 1 },
        { name: "tabs.insertCSS", argCount: 2 },
        { name: "tabs.executeScript", argCount: 2 },
      ])

      const received: unknown[] = []
      const unlisten = addStorageChangeListener("k", (next) => received.push(next))
      for (const fn of changeListeners) {
        fn({ k: { newValue: "updated" } }, "local")
        fn({ k: { newValue: "ignored" } }, "sync")
      }
      unlisten()
      expect(changeListeners.size).toBe(0)
      expect(received).toEqual(["updated"])
    } finally {
      vi.unstubAllGlobals()
    }

    // Fallback chrome.* callback root must invoke callbacks and honor runtime.lastError
    vi.stubGlobal("chrome", {
      runtime: {
        lastError: { message: "Chrome runtime failure" },
        sendMessage: (_msg: unknown, cb: (res?: unknown) => void) => cb(undefined),
      },
    })
    try {
      await expect(sendRuntimeMessage({ type: "GET_SETTINGS" })).rejects.toThrow(
        "Chrome runtime failure",
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
