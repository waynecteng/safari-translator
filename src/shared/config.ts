import {
  AppSettingsSchema,
  type AppSettings,
  type EngineConfig,
  type PageSessionSnapshot,
  type SkipRules,
} from "./schema"

export const STORAGE_SETTINGS_KEY = "safari_translator_settings_v1"

export const DEFAULT_BLOCKED_HOST_SUFFIXES = [
  "login.dingtalk.com",
  "open.weixin.qq.com",
  "challenges.cloudflare.com",
  "accounts.google.com",
  "appleid.apple.com",
  "checkout.stripe.com",
] as const

export const DEFAULT_EXCLUDE_SELECTORS = [
  "pre",
  "code",
  "kbd",
  "samp",
  "var",
  "script",
  "style",
  "noscript",
  "template",
  "textarea",
  "input",
  "select",
  "option",
  "svg",
  "canvas",
  "video",
  "audio",
  "math",
  "mjx-container",
  ".katex",
  ".MathJax",
  "[contenteditable]:not([contenteditable='false'])",
  "[data-st-ignore]",
  "[data-nosnippet]",
  "[translate='no']",
  ".notranslate",
  ".sr-only",
  ".visually-hidden",
  "[class*='visuallyHidden']",
  ".CodeMirror",
  ".monaco-editor",
  ".ace_editor",
  "relative-time",
  "time-ago",
] as const

export interface SupplementaryMainTarget {
  readonly selector: string
  readonly includePrecedingHeading?: boolean
}

interface SitePreset {
  readonly hostSuffixes: readonly string[]
  readonly excludeSelectors?: readonly string[]
  readonly supplementaryMainTargets?: readonly SupplementaryMainTarget[]
}

const SITE_PRESETS: readonly SitePreset[] = [
  {
    hostSuffixes: ["github.com", "gist.github.com"],
    excludeSelectors: [
      "#repo-title-component",
      "[class*='prc-Breadcrumbs']",
      "[data-testid='fork-button']",
      "[data-testid='star-button']",
      "[data-testid='watch-button']",
      "[class*='RefSelector']",
      "[class*='prc-Button']",
      "[class*='prc-TopicTag']",
      "a[href^='/topics/']",
      ".react-directory-filename-column",
      ".react-directory-filename-cell",
      "[data-testid='latest-commit-details'] a[href*='/commit/']",
      "a[data-testid='commit-row-author']",
    ],
    supplementaryMainTargets: [
      {
        selector:
          "[class*='sidebarSection__'] p[class*='description__'], [class*='SidebarSection-module_'][class*='_sidebarSection'] p[class*='SidebarAbout-module_'][class*='_description']",
        includePrecedingHeading: true,
      },
      {
        selector: ".BorderGrid-cell p.f4",
        includePrecedingHeading: true,
      },
    ],
  },
]

function matchesSitePresets(hostname: string): SitePreset[] {
  const host = hostname.trim().toLowerCase()
  if (!host) return []
  return SITE_PRESETS.filter((preset) =>
    preset.hostSuffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`)),
  )
}

export function resolveEffectiveSkipRules(hostname: string, base: SkipRules): SkipRules {
  const extraSelectors = matchesSitePresets(hostname).flatMap(
    (preset) => preset.excludeSelectors ?? [],
  )
  if (extraSelectors.length === 0) return base

  return {
    ...base,
    excludeSelectors: Array.from(new Set([...base.excludeSelectors, ...extraSelectors])),
  }
}

/**
 * Returns site-specific supplementary main-content targets (e.g. GitHub's repository
 * `About` description block) that sit outside a page's primary `<article>` node.
 */
export function resolveSupplementaryMainTargets(
  hostname: string,
): readonly SupplementaryMainTarget[] {
  return matchesSitePresets(hostname).flatMap(
    (preset) => preset.supplementaryMainTargets ?? [],
  )
}

export const DEFAULT_INCLUDE_SELECTORS = [
  "article",
  "main",
  "[role='main']",
] as const

export const DEFAULT_INLINE_ATOM_SELECTORS = [
  "code",
  "kbd",
  "samp",
  "var",
  "math",
  "mjx-container",
  ".katex",
  ".MathJax",
  "img",
  "svg",
  "time",
  "[translate='no']",
  ".notranslate",
] as const

export const DEFAULT_SETTINGS: AppSettings = {
  version: 1,
  activeEngine: "google-free",
  displayMode: "bilingual",
  sourceLang: "auto",
  targetLang: "zh-CN",
  autoTranslateDynamic: true,
  mainContentOnly: true,
  enableCache: true,
  openai: {
    baseUrl: "http://127.0.0.1:11434/v1",
    apiKey: "ollama",
    model: "qwen3.5:9b",
    temperature: 0.2,
    disableThinking: true,
  },
  skipRules: {
    disabledHosts: [],
    excludeSelectors: [...DEFAULT_EXCLUDE_SELECTORS],
    includeSelectors: [...DEFAULT_INCLUDE_SELECTORS],
    inlineAtomSelectors: [...DEFAULT_INLINE_ATOM_SELECTORS],
  },
}

export function isLocalOpenAIEndpoint(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".local")
    )
  } catch {
    return false
  }
}

export function resolveActiveEngineConfig(settings: AppSettings): EngineConfig {
  switch (settings.activeEngine) {
    case "google-free":
      return { kind: "google-free" }
    case "openai-compatible":
      return {
        kind: "openai-compatible",
        baseUrl: settings.openai.baseUrl,
        apiKey: settings.openai.apiKey,
        model: settings.openai.model,
        temperature: settings.openai.temperature,
        disableThinking: settings.openai.disableThinking,
      }
    default: {
      const _exhaustive: never = settings.activeEngine
      return _exhaustive
    }
  }
}

export function parseStoredSettings(raw: unknown): AppSettings {
  if (raw === undefined || raw === null) {
    return DEFAULT_SETTINGS
  }
  const merged =
    typeof raw === "object"
      ? {
          ...DEFAULT_SETTINGS,
          ...raw,
          openai: {
            ...DEFAULT_SETTINGS.openai,
            ...("openai" in raw && typeof raw.openai === "object" && raw.openai !== null
              ? raw.openai
              : {}),
          },
          skipRules: {
            ...DEFAULT_SETTINGS.skipRules,
            ...("skipRules" in raw && typeof raw.skipRules === "object" && raw.skipRules !== null
              ? raw.skipRules
              : {}),
          },
        }
      : raw

  const parsed = AppSettingsSchema.safeParse(merged)
  return parsed.success ? parsed.data : DEFAULT_SETTINGS
}

export function parseLineList(raw: string): string[] {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
}

export type SettingsValidationResult =
  | { ok: true; data: AppSettings }
  | { ok: false; error: string }

export function validateSettingsDraft(draft: unknown): SettingsValidationResult {
  const parsed = AppSettingsSchema.safeParse(draft)
  if (parsed.success) {
    return { ok: true, data: parsed.data }
  }
  return {
    ok: false,
    error: "请填写非空的源/目标语言、以 http:// 或 https:// 开头的完整 Base URL 与模型名称后再操作。",
  }
}

export function isSessionActiveOrRevertable(
  snapshot: Pick<PageSessionSnapshot, "status" | "translatedCount"> | null | undefined,
): boolean {
  if (!snapshot) return false
  if (snapshot.status === "translating" || snapshot.status === "translated") return true
  return snapshot.status === "error" && snapshot.translatedCount > 0
}

export function describeSkippedReason(reason: string): string {
  if (reason.startsWith("user-disabled:")) {
    return "当前域名已配置跳过翻译。"
  }
  if (reason.startsWith("blocked-auth-host:")) {
    return "当前站点属于登录或鉴权域名，已自动跳过。"
  }
  switch (reason) {
    case "restricted-page":
    case "unsupported-protocol":
      return "当前页面协议不支持翻译。"
    case "challenge-page":
      return "当前页面为人机验证页，已自动跳过。"
    case "empty-document":
      return "当前页面未检测到可翻译的正文区块。"
    case "hidden-tracking-iframe":
      return "当前隐藏内嵌框架已自动跳过。"
    default:
      return `已跳过翻译 (${reason})`
  }
}
