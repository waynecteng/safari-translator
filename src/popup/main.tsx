import "../shared/ui.css"
import { render } from "preact"
import { useEffect, useRef, useState } from "preact/hooks"
import {
  DEFAULT_SETTINGS,
  describeSkippedReason,
  isSessionActiveOrRevertable,
  parseStoredSettings,
} from "@/shared/config"
import { openOptionsPage, sendRuntimeMessage } from "@/shared/ext"
import {
  PageSessionSnapshotSchema,
  RuntimeErrorResponseSchema,
  type AppSettings,
  type DisplayMode,
  type EngineKind,
  type PageSessionSnapshot,
} from "@/shared/schema"

export function PopupApp() {
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [snapshot, setSnapshot] = useState<PageSessionSnapshot | null>(null)
  const [busy, setBusy] = useState(false)
  const [uiError, setUiError] = useState<string | null>(null)
  const actionEpochRef = useRef(0)

  useEffect(() => {
    void loadInitialState()
  }, [])

  useEffect(() => {
    if (snapshot?.status !== "translating") return
    const timer = setInterval(() => {
      void loadInitialState()
    }, 800)
    return () => clearInterval(timer)
  }, [snapshot?.status])

  function applySnapshotResponse(raw: unknown, reportUnexpected: boolean): void {
    const parsedSnap = PageSessionSnapshotSchema.safeParse(raw)
    if (parsedSnap.success) {
      setSnapshot(parsedSnap.data)
      return
    }
    const parsedErr = RuntimeErrorResponseSchema.safeParse(raw)
    if (parsedErr.success) {
      setUiError(parsedErr.data.error)
      return
    }
    if (reportUnexpected) {
      setUiError("扩展未收到页面响应，请刷新当前标签页后再试")
    }
  }

  async function loadInitialState(): Promise<void> {
    const epochAtStart = actionEpochRef.current
    try {
      const [rawSettings, rawTabState] = await Promise.all([
        sendRuntimeMessage<unknown>({ type: "GET_SETTINGS" }),
        sendRuntimeMessage<unknown>({ type: "UI_GET_ACTIVE_TAB_STATE" }),
      ])
      if (epochAtStart !== actionEpochRef.current) return
      setSettings(parseStoredSettings(rawSettings))
      applySnapshotResponse(rawTabState, false)
    } catch (err) {
      if (epochAtStart !== actionEpochRef.current) return
      setUiError(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleToggleTranslate(): Promise<void> {
    actionEpochRef.current += 1
    setBusy(true)
    setUiError(null)
    try {
      const raw = await sendRuntimeMessage<unknown>({ type: "UI_TOGGLE_ACTIVE_TAB" })
      applySnapshotResponse(raw, true)
    } catch (err) {
      setUiError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleModeChange(mode: DisplayMode): Promise<void> {
    if (!settings) return
    actionEpochRef.current += 1
    setSettings({ ...settings, displayMode: mode })
    try {
      const raw = await sendRuntimeMessage<unknown>({ type: "UI_SET_ACTIVE_DISPLAY_MODE", mode })
      applySnapshotResponse(raw, false)
    } catch (err) {
      setUiError(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleEngineChange(engine: EngineKind): Promise<void> {
    if (!settings) return
    actionEpochRef.current += 1
    const next: AppSettings = { ...settings, activeEngine: engine }
    setSettings(next)
    setUiError(null)
    try {
      const raw = await sendRuntimeMessage<unknown>({ type: "UI_SET_ACTIVE_ENGINE", engine })
      applySnapshotResponse(raw, false)
    } catch (err) {
      setUiError(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleMainContentToggle(): Promise<void> {
    if (!settings) return
    actionEpochRef.current += 1
    const nextVal = !settings.mainContentOnly
    setSettings({ ...settings, mainContentOnly: nextVal })
    try {
      const raw = await sendRuntimeMessage<unknown>({
        type: "UI_SET_MAIN_CONTENT_ONLY",
        mainContentOnly: nextVal,
      })
      applySnapshotResponse(raw, false)
    } catch (err) {
      setUiError(err instanceof Error ? err.message : String(err))
    }
  }

  const active = isSessionActiveOrRevertable(snapshot)
  const mode = snapshot?.displayMode ?? settings?.displayMode ?? "bilingual"

  return (
    <div style={{ width: "312px", padding: "14px", display: "flex", flexDirection: "column", gap: "12px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div>
          <div style={{ fontWeight: 600, fontSize: "14px" }}>Safari 网页翻译</div>
          <div style={{ fontSize: "11px", color: "var(--muted)" }}>
            {snapshot?.host ? snapshot.host : "当前标签页"}
          </div>
        </div>
        <button
          type="button"
          onClick={() => openOptionsPage()}
          style={{
            border: "1px solid var(--border)",
            background: "var(--surface)",
            color: "var(--text)",
            borderRadius: "6px",
            padding: "4px 8px",
            fontSize: "12px",
            cursor: "pointer",
          }}
        >
          设置
        </button>
      </div>

      <button
        type="button"
        disabled={busy || Boolean(snapshot?.skippedReason)}
        onClick={() => void handleToggleTranslate()}
        style={{
          width: "100%",
          padding: "9px 12px",
          borderRadius: "8px",
          border: "none",
          background: active ? "var(--surface)" : "var(--accent)",
          color: active ? "var(--text)" : "var(--accent-text)",
          fontWeight: 600,
          fontSize: "13px",
          cursor: busy ? "wait" : "pointer",
          opacity: snapshot?.skippedReason ? 0.5 : 1,
        }}
      >
        {snapshot?.status === "translating"
          ? "正在翻译 · 点击还原原文"
          : active
            ? "还原当前页面原文"
            : "翻译当前页面"}
      </button>

      <div>
        <div style={{ fontSize: "11px", color: "var(--muted)", marginBottom: "5px" }}>显示模式</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px" }}>
          {(
            [
              ["bilingual", "双语对照"],
              ["translation-only", "仅显示译文"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              onClick={() => void handleModeChange(val)}
              style={{
                padding: "6px 8px",
                borderRadius: "6px",
                border: mode === val ? "1px solid var(--accent)" : "1px solid var(--border)",
                background: mode === val ? "var(--surface-hover)" : "var(--surface)",
                color: "var(--text)",
                fontWeight: mode === val ? 600 : 400,
                cursor: "pointer",
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div>
        <div style={{ fontSize: "11px", color: "var(--muted)", marginBottom: "5px" }}>翻译引擎</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px" }}>
          {(
            [
              ["google-free", "Google 免费"],
              ["openai-compatible", settings?.openai.model || "OpenAI / 本地"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              onClick={() => void handleEngineChange(val)}
              style={{
                padding: "6px 8px",
                borderRadius: "6px",
                border:
                  settings?.activeEngine === val
                    ? "1px solid var(--accent)"
                    : "1px solid var(--border)",
                background:
                  settings?.activeEngine === val ? "var(--surface-hover)" : "var(--surface)",
                color: "var(--text)",
                fontWeight: settings?.activeEngine === val ? 600 : 400,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                cursor: "pointer",
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", cursor: "pointer" }}>
        <span>仅翻译主体正文</span>
        <input
          type="checkbox"
          checked={snapshot?.mainContentOnly ?? settings?.mainContentOnly ?? DEFAULT_SETTINGS.mainContentOnly}
          onChange={() => void handleMainContentToggle()}
        />
      </label>

      {(snapshot?.status === "translating" ||
        snapshot?.translatedCount ||
        snapshot?.skippedReason ||
        snapshot?.lastError ||
        uiError) && (
        <div
          style={{
            padding: "8px 10px",
            borderRadius: "6px",
            background: "var(--surface)",
            fontSize: "11.5px",
            color: snapshot?.lastError || uiError ? "var(--danger)" : "var(--muted)",
          }}
        >
          {uiError ??
            snapshot?.lastError ??
            (snapshot?.skippedReason
              ? describeSkippedReason(snapshot.skippedReason)
              : snapshot?.status === "translating"
                ? `正在翻译（已译 ${snapshot.translatedCount} 段，队列中 ${snapshot.pendingCount} 段）`
                : `已翻译 ${snapshot?.translatedCount ?? 0} 段`)}
        </div>
      )}
    </div>
  )
}

if (typeof document !== "undefined") {
  const mount = document.getElementById("app")
  if (mount) {
    render(<PopupApp />, mount)
  }
}
