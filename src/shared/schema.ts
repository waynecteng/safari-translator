import { z } from "zod"

export const DisplayModeSchema = z.enum(["bilingual", "translation-only"])
export type DisplayMode = z.infer<typeof DisplayModeSchema>

export const EngineKindSchema = z.enum(["google-free", "openai-compatible"])
export type EngineKind = z.infer<typeof EngineKindSchema>

const HTTP_AUTHORITY_PREFIX_RE = /^https?:\/\/[^/\s\\?#]/i

export function isHttpBaseUrl(value: string): boolean {
  const trimmed = value.trim()
  if (!HTTP_AUTHORITY_PREFIX_RE.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
  } catch {
    return false
  }
}

export const OpenAIConfigSchema = z.object({
  baseUrl: z.string().trim().min(1).refine(isHttpBaseUrl, {
    message: "Base URL must be an absolute http:// or https:// URL",
  }),
  apiKey: z.string(),
  model: z.string().trim().min(1),
  temperature: z.number().min(0).max(2),
  disableThinking: z.boolean(),
})
export type OpenAIConfig = z.infer<typeof OpenAIConfigSchema>

export const EngineConfigSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("google-free") }),
  OpenAIConfigSchema.extend({ kind: z.literal("openai-compatible") }),
])
export type EngineConfig = z.infer<typeof EngineConfigSchema>

export const SkipRulesSchema = z.object({
  disabledHosts: z.array(z.string()),
  excludeSelectors: z.array(z.string()),
  includeSelectors: z.array(z.string()),
  inlineAtomSelectors: z.array(z.string()),
})
export type SkipRules = z.infer<typeof SkipRulesSchema>

export const AppSettingsSchema = z.object({
  version: z.literal(1),
  activeEngine: EngineKindSchema,
  displayMode: DisplayModeSchema,
  sourceLang: z.string().trim().min(1),
  targetLang: z.string().trim().min(1),
  autoTranslateDynamic: z.boolean(),
  mainContentOnly: z.boolean(),
  enableCache: z.boolean(),
  openai: OpenAIConfigSchema,
  skipRules: SkipRulesSchema,
})
export type AppSettings = z.infer<typeof AppSettingsSchema>

export const PageSessionStatusSchema = z.enum([
  "idle",
  "translating",
  "translated",
  "error",
])
export type PageSessionStatus = z.infer<typeof PageSessionStatusSchema>

export const PageSessionSnapshotSchema = z.object({
  status: PageSessionStatusSchema,
  displayMode: DisplayModeSchema,
  mainContentOnly: z.boolean(),
  translatedCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  skippedReason: z.string().nullable(),
  lastError: z.string().nullable(),
  host: z.string(),
})
export type PageSessionSnapshot = z.infer<typeof PageSessionSnapshotSchema>

export const TranslateItemSchema = z.object({
  key: z.string().min(1),
  text: z.string(),
  format: z.enum(["html", "text"]),
  preserveLineBreaks: z.boolean(),
})
export type TranslateItem = z.infer<typeof TranslateItemSchema>

export const RuntimeMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("TRANSLATE_BATCH"),
    scopeKey: z.string().min(1),
    host: z.string(),
    sourceLang: z.string().min(1),
    targetLang: z.string().min(1),
    engine: EngineConfigSchema,
    enableCache: z.boolean(),
    items: z.array(TranslateItemSchema).min(1),
  }),
  z.object({
    type: z.literal("CANCEL_SCOPE"),
    scopeKey: z.string().min(1),
  }),
  z.object({
    type: z.literal("GET_SETTINGS"),
  }),
  z.object({
    type: z.literal("SAVE_SETTINGS"),
    settings: AppSettingsSchema,
  }),
  z.object({
    type: z.literal("CMD_TOGGLE_TRANSLATE"),
  }),
  z.object({
    type: z.literal("CMD_SET_DISPLAY_MODE"),
    mode: DisplayModeSchema,
  }),
  z.object({
    type: z.literal("CMD_SET_MAIN_CONTENT_ONLY"),
    mainContentOnly: z.boolean(),
  }),
  z.object({
    type: z.literal("CMD_SET_ENGINE"),
    engine: EngineKindSchema,
  }),
  z.object({
    type: z.literal("CMD_REVERT_PAGE"),
  }),
  z.object({
    type: z.literal("CMD_GET_PAGE_STATE"),
  }),
  z.object({
    type: z.literal("PAGE_STATE_NOTIFY"),
    snapshot: PageSessionSnapshotSchema,
  }),
  z.object({
    type: z.literal("UI_GET_ACTIVE_TAB_STATE"),
  }),
  z.object({
    type: z.literal("UI_TOGGLE_ACTIVE_TAB"),
  }),
  z.object({
    type: z.literal("UI_SET_ACTIVE_DISPLAY_MODE"),
    mode: DisplayModeSchema,
  }),
  z.object({
    type: z.literal("UI_SET_MAIN_CONTENT_ONLY"),
    mainContentOnly: z.boolean(),
  }),
  z.object({
    type: z.literal("UI_SET_ACTIVE_ENGINE"),
    engine: EngineKindSchema,
  }),
  z.object({
    type: z.literal("UI_TEST_ENGINE"),
    engine: EngineConfigSchema,
    sampleText: z.string().min(1),
    sourceLang: z.string().min(1),
    targetLang: z.string().min(1),
  }),
  z.object({
    type: z.literal("UI_GET_CACHE_STATS"),
  }),
  z.object({
    type: z.literal("UI_CLEAR_CACHE"),
    host: z.string().optional(),
  }),
])
export type RuntimeMessage = z.infer<typeof RuntimeMessageSchema>

export const ProxyErrorKindSchema = z.enum(["aborted", "timeout", "http", "network", "other"])
export type ProxyErrorKind = z.infer<typeof ProxyErrorKindSchema>

export const TranslateBatchResponseSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    translations: z.array(z.string()),
    fromCacheCount: z.number().int().nonnegative(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
    aborted: z.boolean(),
    retryable: z.boolean().optional(),
    errorKind: ProxyErrorKindSchema.optional(),
  }),
])
export type TranslateBatchResponse = z.infer<typeof TranslateBatchResponseSchema>

export const CacheStatsResponseSchema = z.object({
  entryCount: z.number().int().nonnegative(),
  approxBytes: z.number().int().nonnegative(),
})
export type CacheStatsResponse = z.infer<typeof CacheStatsResponseSchema>

export const RuntimeErrorResponseSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
})
export type RuntimeErrorResponse = z.infer<typeof RuntimeErrorResponseSchema>

export type NonEmpty<T> = [T, ...T[]]

export function isNonEmpty<T>(items: readonly T[]): items is NonEmpty<T> {
  return items.length > 0
}
