import "../shared/ui.css"
import { render } from "preact"
import { useEffect, useRef, useState } from "preact/hooks"
import {
  DEFAULT_SETTINGS,
  parseLineList,
  parseStoredSettings,
  resolveActiveEngineConfig,
  STORAGE_SETTINGS_KEY,
  validateSettingsDraft,
} from "@/shared/config"
import { addStorageChangeListener, sendRuntimeMessage } from "@/shared/ext"
import { CacheStatsResponseSchema, type AppSettings, type CacheStatsResponse } from "@/shared/schema"

export function mergeSettingsUpdates(
  base: AppSettings,
  local: AppSettings,
  dirtyKeys: ReadonlySet<keyof AppSettings>,
  dirtyOpenaiKeys?: ReadonlySet<keyof AppSettings["openai"]>,
  dirtySkipKeys?: ReadonlySet<"disabledHosts" | "excludeSelectors">,
): AppSettings {
  const mergedOpenai: AppSettings["openai"] = !dirtyKeys.has("openai")
    ? base.openai
    : dirtyOpenaiKeys && dirtyOpenaiKeys.size > 0
      ? {
          baseUrl: dirtyOpenaiKeys.has("baseUrl") ? local.openai.baseUrl : base.openai.baseUrl,
          apiKey: dirtyOpenaiKeys.has("apiKey") ? local.openai.apiKey : base.openai.apiKey,
          model: dirtyOpenaiKeys.has("model") ? local.openai.model : base.openai.model,
          temperature: dirtyOpenaiKeys.has("temperature")
            ? local.openai.temperature
            : base.openai.temperature,
          disableThinking: dirtyOpenaiKeys.has("disableThinking")
            ? local.openai.disableThinking
            : base.openai.disableThinking,
        }
      : local.openai

  const mergedSkipRules: AppSettings["skipRules"] = !dirtyKeys.has("skipRules")
    ? base.skipRules
    : dirtySkipKeys && dirtySkipKeys.size > 0
      ? {
          ...base.skipRules,
          disabledHosts: dirtySkipKeys.has("disabledHosts")
            ? local.skipRules.disabledHosts
            : base.skipRules.disabledHosts,
          excludeSelectors: dirtySkipKeys.has("excludeSelectors")
            ? local.skipRules.excludeSelectors
            : base.skipRules.excludeSelectors,
        }
      : local.skipRules

  return {
    version: dirtyKeys.has("version") ? local.version : base.version,
    activeEngine: dirtyKeys.has("activeEngine") ? local.activeEngine : base.activeEngine,
    displayMode: dirtyKeys.has("displayMode") ? local.displayMode : base.displayMode,
    sourceLang: dirtyKeys.has("sourceLang") ? local.sourceLang : base.sourceLang,
    targetLang: dirtyKeys.has("targetLang") ? local.targetLang : base.targetLang,
    autoTranslateDynamic: dirtyKeys.has("autoTranslateDynamic")
      ? local.autoTranslateDynamic
      : base.autoTranslateDynamic,
    mainContentOnly: dirtyKeys.has("mainContentOnly")
      ? local.mainContentOnly
      : base.mainContentOnly,
    enableCache: dirtyKeys.has("enableCache") ? local.enableCache : base.enableCache,
    openai: mergedOpenai,
    skipRules: mergedSkipRules,
  }
}

const cardStyle = {
  background: "var(--surface)",
  border: "1px solid var(--border)",
  borderRadius: "10px",
  padding: "16px",
  display: "flex",
  flexDirection: "column" as const,
  gap: "12px",
}

const inputStyle = {
  width: "100%",
  padding: "7px 10px",
  borderRadius: "6px",
  border: "1px solid var(--border)",
  background: "var(--bg)",
  color: "var(--text)",
  fontSize: "13px",
}

export function OptionsApp() {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS)
  const [disabledHostsText, setDisabledHostsText] = useState(() =>
    DEFAULT_SETTINGS.skipRules.disabledHosts.join("\n"),
  )
  const [excludeSelectorsText, setExcludeSelectorsText] = useState(() =>
    DEFAULT_SETTINGS.skipRules.excludeSelectors.join("\n"),
  )
  const [cacheStats, setCacheStats] = useState<CacheStatsResponse>({ entryCount: 0, approxBytes: 0 })
  const [saveNotice, setSaveNotice] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)
  const dirtyKeysRef = useRef<Set<keyof AppSettings>>(new Set())
  const dirtyOpenaiKeysRef = useRef<Set<keyof AppSettings["openai"]>>(new Set())
  const dirtySkipKeysRef = useRef<Set<"disabledHosts" | "excludeSelectors">>(new Set())
  const disabledHostsTextRef = useRef(disabledHostsText)
  const excludeSelectorsTextRef = useRef(excludeSelectorsText)

  function syncSkipTextDrafts(next: AppSettings, respectDirty = false): void {
    const syncHosts =
      !respectDirty ||
      (!dirtySkipKeysRef.current.has("disabledHosts") && !dirtyKeysRef.current.has("skipRules")) ||
      (dirtyKeysRef.current.has("skipRules") &&
        dirtySkipKeysRef.current.size > 0 &&
        !dirtySkipKeysRef.current.has("disabledHosts"))
    const syncExcl =
      !respectDirty ||
      (!dirtySkipKeysRef.current.has("excludeSelectors") &&
        !dirtyKeysRef.current.has("skipRules")) ||
      (dirtyKeysRef.current.has("skipRules") &&
        dirtySkipKeysRef.current.size > 0 &&
        !dirtySkipKeysRef.current.has("excludeSelectors"))

    if (syncHosts) {
      const hostsRaw = next.skipRules.disabledHosts.join("\n")
      disabledHostsTextRef.current = hostsRaw
      setDisabledHostsText(hostsRaw)
    }
    if (syncExcl) {
      const exclRaw = next.skipRules.excludeSelectors.join("\n")
      excludeSelectorsTextRef.current = exclRaw
      setExcludeSelectorsText(exclRaw)
    }
  }

  function updateField<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void {
    dirtyKeysRef.current.add(key)
    setSaveError(null)
    setSettings((prev) => ({ ...prev, [key]: value }))
  }

  function modifyOpenaiField<K extends keyof AppSettings["openai"]>(
    subKey: K,
    value: AppSettings["openai"][K],
  ): void {
    dirtyKeysRef.current.add("openai")
    dirtyOpenaiKeysRef.current.add(subKey)
    setSaveError(null)
    setSettings((prev) => ({ ...prev, openai: { ...prev.openai, [subKey]: value } }))
  }

  function modifySkipField(
    subKey: "disabledHosts" | "excludeSelectors",
    value: string[],
  ): void {
    dirtyKeysRef.current.add("skipRules")
    dirtySkipKeysRef.current.add(subKey)
    setSaveError(null)
    setSettings((prev) => ({ ...prev, skipRules: { ...prev.skipRules, [subKey]: value } }))
  }

  useEffect(() => {
    void loadAll()
    return addStorageChangeListener(STORAGE_SETTINGS_KEY, (nextRaw) => {
      const incoming = parseStoredSettings(nextRaw)
      syncSkipTextDrafts(incoming, true)
      setSettings((prev) =>
        mergeSettingsUpdates(
          incoming,
          prev,
          dirtyKeysRef.current,
          dirtyOpenaiKeysRef.current,
          dirtySkipKeysRef.current,
        ),
      )
    })
  }, [])

  async function loadAll(): Promise<void> {
    const [rawSettings, rawStats] = await Promise.all([
      sendRuntimeMessage<unknown>({ type: "GET_SETTINGS" }),
      sendRuntimeMessage<unknown>({ type: "UI_GET_CACHE_STATS" }),
    ])
    const parsedSettings = parseStoredSettings(rawSettings)
    syncSkipTextDrafts(parsedSettings, true)
    setSettings((prev) =>
      mergeSettingsUpdates(
        parsedSettings,
        prev,
        dirtyKeysRef.current,
        dirtyOpenaiKeysRef.current,
        dirtySkipKeysRef.current,
      ),
    )
    const parsedStats = CacheStatsResponseSchema.safeParse(rawStats)
    if (parsedStats.success) setCacheStats(parsedStats.data)
  }

  function buildNormalizedDraft(base: AppSettings): AppSettings {
    if (!dirtyKeysRef.current.has("skipRules")) return base
    const useHosts =
      dirtySkipKeysRef.current.size === 0 || dirtySkipKeysRef.current.has("disabledHosts")
    const useExcl =
      dirtySkipKeysRef.current.size === 0 || dirtySkipKeysRef.current.has("excludeSelectors")
    return {
      ...base,
      skipRules: {
        ...base.skipRules,
        disabledHosts: useHosts
          ? parseLineList(disabledHostsTextRef.current)
          : base.skipRules.disabledHosts,
        excludeSelectors: useExcl
          ? parseLineList(excludeSelectorsTextRef.current)
          : base.skipRules.excludeSelectors,
      },
    }
  }

  async function handleSave(): Promise<void> {
    setSaveError(null)
    const precheck = validateSettingsDraft(buildNormalizedDraft(settings))
    if (!precheck.ok) {
      setSaveError(precheck.error)
      return
    }
    const latestRaw = await sendRuntimeMessage<unknown>({ type: "GET_SETTINGS" })
    const latest = parseStoredSettings(latestRaw)
    const merged = mergeSettingsUpdates(
      latest,
      precheck.data,
      dirtyKeysRef.current,
      dirtyOpenaiKeysRef.current,
      dirtySkipKeysRef.current,
    )
    const validated = validateSettingsDraft(merged)
    if (!validated.ok) {
      setSaveError(validated.error)
      return
    }
    const res = await sendRuntimeMessage<unknown>({
      type: "SAVE_SETTINGS",
      settings: validated.data,
    })
    if (!res || typeof res !== "object" || (res as { ok?: unknown }).ok !== true) {
      setSaveError(
        res && typeof res === "object" && typeof (res as { error?: unknown }).error === "string"
          ? (res as { error: string }).error
          : "设置保存失败，请检查配置项后重试。",
      )
      return
    }
    dirtyKeysRef.current.clear()
    dirtyOpenaiKeysRef.current.clear()
    dirtySkipKeysRef.current.clear()
    setSettings(validated.data)
    syncSkipTextDrafts(validated.data, false)
    setSaveNotice("设置已保存")
    setTimeout(() => setSaveNotice(null), 2000)
  }

  async function handleTestEngine(): Promise<void> {
    const validated = validateSettingsDraft(buildNormalizedDraft(settings))
    if (!validated.ok) {
      setTestResult(`失败: ${validated.error}`)
      return
    }
    setTesting(true)
    setTestResult("正在发送测试请求...")
    try {
      const res = await sendRuntimeMessage<
        | {
            ok: boolean
            translated?: string
            error?: string
            latencyMs: number
          }
        | undefined
      >({
        type: "UI_TEST_ENGINE",
        engine: resolveActiveEngineConfig(validated.data),
        sampleText: "Streaming responses lower perceived latency for users reading long articles.",
        sourceLang: validated.data.sourceLang,
        targetLang: validated.data.targetLang,
      })
      if (!res || typeof res !== "object" || typeof res.ok !== "boolean") {
        setTestResult("失败: 扩展后台未返回响应，请检查配置后重试")
        return
      }
      if (res.ok) {
        setTestResult(`成功 (${res.latencyMs}ms): ${res.translated ?? ""}`)
      } else {
        setTestResult(`失败 (${res.latencyMs}ms): ${res.error ?? "未知错误"}`)
      }
    } catch (err) {
      setTestResult(`异常: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setTesting(false)
    }
  }

  async function handleClearCache(): Promise<void> {
    const raw = await sendRuntimeMessage<unknown>({ type: "UI_CLEAR_CACHE" })
    const parsed = CacheStatsResponseSchema.safeParse(raw)
    if (parsed.success) setCacheStats(parsed.data)
  }

  return (
    <div style={{ maxWidth: "680px", margin: "28px auto", padding: "0 18px 48px", display: "flex", flexDirection: "column", gap: "16px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: "20px" }}>Safari Translator 设置</h1>
          <div style={{ fontSize: "12px", color: "var(--muted)" }}>
            轻量自用整页翻译 · Safari MV2 纯净版
          </div>
        </div>
        <button
          type="button"
          onClick={() => void handleSave()}
          style={{
            padding: "8px 16px",
            borderRadius: "8px",
            border: "none",
            background: "var(--accent)",
            color: "var(--accent-text)",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          {saveNotice ?? "保存配置"}
        </button>
      </div>

      {saveError && (
        <div
          role="alert"
          style={{
            padding: "9px 12px",
            borderRadius: "8px",
            border: "1px solid var(--danger)",
            background: "var(--surface)",
            color: "var(--danger)",
            fontSize: "12.5px",
          }}
        >
          {saveError}
        </div>
      )}

      <section style={cardStyle}>
        <h2 style={{ margin: 0, fontSize: "15px" }}>基础与显示</h2>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
          <label>
            <div style={{ fontSize: "12px", marginBottom: "4px" }}>当前引擎</div>
            <select
              style={inputStyle}
              value={settings.activeEngine}
              onChange={(e) =>
                updateField(
                  "activeEngine",
                  e.currentTarget.value === "openai-compatible" ? "openai-compatible" : "google-free",
                )
              }
            >
              <option value="google-free">Google 免费 (translate-pa)</option>
              <option value="openai-compatible">OpenAI 兼容 / 本地 Ollama</option>
            </select>
          </label>
          <label>
            <div style={{ fontSize: "12px", marginBottom: "4px" }}>默认显示模式</div>
            <select
              style={inputStyle}
              value={settings.displayMode}
              onChange={(e) =>
                updateField(
                  "displayMode",
                  e.currentTarget.value === "translation-only" ? "translation-only" : "bilingual",
                )
              }
            >
              <option value="bilingual">双语对照</option>
              <option value="translation-only">仅译文（原位替换）</option>
            </select>
          </label>
          <label>
            <div style={{ fontSize: "12px", marginBottom: "4px" }}>源语言</div>
            <input
              style={inputStyle}
              value={settings.sourceLang}
              onInput={(e) => updateField("sourceLang", e.currentTarget.value)}
            />
          </label>
          <label>
            <div style={{ fontSize: "12px", marginBottom: "4px" }}>目标语言</div>
            <input
              style={inputStyle}
              value={settings.targetLang}
              onInput={(e) => updateField("targetLang", e.currentTarget.value)}
            />
          </label>
        </div>

        <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <input
            type="checkbox"
            checked={settings.mainContentOnly}
            onChange={(e) => updateField("mainContentOnly", e.currentTarget.checked)}
          />
          <span>仅翻译主体正文</span>
        </label>

        <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <input
            type="checkbox"
            checked={settings.autoTranslateDynamic}
            onChange={(e) => updateField("autoTranslateDynamic", e.currentTarget.checked)}
          />
          <span>自动监听动态增量内容与折叠区域展开</span>
        </label>

        <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <input
            type="checkbox"
            checked={settings.enableCache}
            onChange={(e) => updateField("enableCache", e.currentTarget.checked)}
          />
          <span>启用本地 IndexedDB 段落缓存</span>
        </label>
      </section>

      <section style={cardStyle}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h2 style={{ margin: 0, fontSize: "15px" }}>OpenAI 兼容 / 本地 Ollama 接口</h2>
          <button
            type="button"
            disabled={testing}
            onClick={() => void handleTestEngine()}
            style={{
              padding: "5px 10px",
              borderRadius: "6px",
              border: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text)",
              cursor: testing ? "wait" : "pointer",
            }}
          >
            {testing ? "测试中..." : "测试当前引擎"}
          </button>
        </div>

        <label>
          <div style={{ fontSize: "12px", marginBottom: "4px" }}>Base URL (支持 `/v1` 或 Ollama `/api/chat`)</div>
          <input
            style={inputStyle}
            value={settings.openai.baseUrl}
            onInput={(e) => {
              modifyOpenaiField("baseUrl", e.currentTarget.value)
            }}
          />
        </label>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
          <label>
            <div style={{ fontSize: "12px", marginBottom: "4px" }}>模型名称</div>
            <input
              style={inputStyle}
              value={settings.openai.model}
              onInput={(e) => {
                modifyOpenaiField("model", e.currentTarget.value)
              }}
            />
          </label>
          <label>
            <div style={{ fontSize: "12px", marginBottom: "4px" }}>API Key</div>
            <input
              type="password"
              style={inputStyle}
              value={settings.openai.apiKey}
              onInput={(e) => {
                modifyOpenaiField("apiKey", e.currentTarget.value)
              }}
            />
          </label>
        </div>

        <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <input
            type="checkbox"
            checked={settings.openai.disableThinking}
            onChange={(e) => {
              modifyOpenaiField("disableThinking", e.currentTarget.checked)
            }}
          />
          <span>禁用模型思考模式 (think: false，避免长耗时超时)</span>
        </label>

        {testResult && (
          <div style={{ fontSize: "12px", padding: "8px", borderRadius: "6px", background: "var(--bg)" }}>
            {testResult}
          </div>
        )}
      </section>

      <section style={cardStyle}>
        <h2 style={{ margin: 0, fontSize: "15px" }}>域名跳过与排除选择器</h2>
        <label>
          <div style={{ fontSize: "12px", marginBottom: "4px" }}>永不翻译域名（每行一个，如 github.com）</div>
          <textarea
            rows={3}
            style={inputStyle}
            value={disabledHostsText}
            onInput={(e) => {
              const raw = e.currentTarget.value
              disabledHostsTextRef.current = raw
              setDisabledHostsText(raw)
              modifySkipField("disabledHosts", parseLineList(raw))
            }}
            onBlur={() => {
              const normalized = parseLineList(disabledHostsTextRef.current).join("\n")
              disabledHostsTextRef.current = normalized
              setDisabledHostsText(normalized)
            }}
          />
        </label>
        <label>
          <div style={{ fontSize: "12px", marginBottom: "4px" }}>排除 CSS 选择器（每行一个）</div>
          <textarea
            rows={4}
            style={inputStyle}
            value={excludeSelectorsText}
            onInput={(e) => {
              const raw = e.currentTarget.value
              excludeSelectorsTextRef.current = raw
              setExcludeSelectorsText(raw)
              modifySkipField("excludeSelectors", parseLineList(raw))
            }}
            onBlur={() => {
              const normalized = parseLineList(excludeSelectorsTextRef.current).join("\n")
              excludeSelectorsTextRef.current = normalized
              setExcludeSelectorsText(normalized)
            }}
          />
        </label>
      </section>

      <section style={cardStyle}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h2 style={{ margin: 0, fontSize: "15px" }}>本地翻译缓存</h2>
            <div style={{ fontSize: "12px", color: "var(--muted)" }}>
              已缓存 {cacheStats.entryCount} 条段落，约 {(cacheStats.approxBytes / 1024).toFixed(1)} KB
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleClearCache()}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--danger)",
              cursor: "pointer",
            }}
          >
            清空缓存
          </button>
        </div>
      </section>
    </div>
  )
}

if (typeof document !== "undefined") {
  const mount = document.getElementById("app")
  if (mount) {
    render(<OptionsApp />, mount)
  }
}
