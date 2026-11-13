import { describe, expect, it } from "vitest"
import {
  DEFAULT_SETTINGS,
  isLocalOpenAIEndpoint,
  parseStoredSettings,
  resolveActiveEngineConfig,
} from "@/shared/config"
import { RuntimeErrorResponseSchema, RuntimeMessageSchema } from "@/shared/schema"

describe("config and boundary schema validation", () => {
  it("falls back cleanly on null or corrupt stored settings", () => {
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
})
