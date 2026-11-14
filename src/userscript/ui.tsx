import { render } from "preact"
import { useEffect, useRef, useState } from "preact/hooks"
import { resolveActiveEngineConfig } from "@/shared/config"
import {
  AppSettingsSchema,
  type AppSettings,
  type CacheStatsResponse,
  type DisplayMode,
  type EngineKind,
  type PageSessionSnapshot,
} from "@/shared/schema"
import type { UserscriptSettingsStore } from "./gm-settings"
import panelCss from "./ui.css?raw"

const CAPSULE_MIN_TOP_PX = 12
const CAPSULE_HEIGHT_RESERVE_PX = 56
const PANEL_MIN_HEIGHT_RESERVE_PX = 320
const PANEL_SETTINGS_HEIGHT_RESERVE_PX = 560
const DRAG_THRESHOLD_PX = 4
const KEYBOARD_STEP_PX = 16
const SUPPORTS_NATIVE_SWITCH =
  typeof HTMLInputElement !== "undefined" && "switch" in HTMLInputElement.prototype

export interface UserscriptUiActions {
  getSnapshot: () => PageSessionSnapshot
  toggleTranslate: () => Promise<PageSessionSnapshot>
  setDisplayMode: (mode: DisplayMode) => Promise<PageSessionSnapshot>
  setMainContentOnly: (mainContentOnly: boolean) => Promise<PageSessionSnapshot>
  setEngine: () => Promise<PageSessionSnapshot>
  testEngine: (settings: AppSettings) => Promise<{
    ok: boolean
    translated?: string
    error?: string
    latencyMs: number
  }>
  getCacheStats: () => Promise<CacheStatsResponse>
  clearCache: () => Promise<CacheStatsResponse>
}

export function clampCapsuleTop(topPx: number, viewportHeight = globalThis.innerHeight || 800): number {
  const maxTop = Math.max(CAPSULE_MIN_TOP_PX, viewportHeight - CAPSULE_HEIGHT_RESERVE_PX)
  return Math.round(Math.max(CAPSULE_MIN_TOP_PX, Math.min(topPx, maxTop)))
}

export function clampPanelTop(
  topPx: number,
  viewportHeight = globalThis.innerHeight || 800,
  reserveHeight = PANEL_MIN_HEIGHT_RESERVE_PX,
): number {
  const maxTop = Math.max(CAPSULE_MIN_TOP_PX, viewportHeight - reserveHeight)
  return Math.round(Math.max(CAPSULE_MIN_TOP_PX, Math.min(topPx, maxTop)))
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false
  const el = target as Element
  if (el.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']")) {
    return true
  }
  return Boolean((el as HTMLElement).isContentEditable)
}

function describeSkippedReason(reason: string): string {
  if (reason === "blocked-host" || reason === "user-disabled-host" || reason.startsWith("user-disabled:")) {
    return "当前域名已配置跳过翻译。"
  }
  if (reason.startsWith("blocked-auth-host:")) {
    return "当前站点属于登录或鉴权域名，已自动跳过。"
  }
  switch (reason) {
    case "unsupported-protocol":
      return "当前页面协议不支持翻译。"
    case "challenge-page":
      return "当前页面为人机验证页，已自动跳过。"
    case "non-prose-document":
      return "当前页面主要是纯代码/数据视图，已自动跳过。"
    case "empty-document":
      return "当前页面未检测到可翻译的正文区块。"
    default:
      return `已跳过翻译 (${reason})`
  }
}

function formatCapsuleTitle(snapshot: PageSessionSnapshot): string {
  switch (snapshot.status) {
    case "translating":
      return `正在翻译（已译 ${snapshot.translatedCount} / 待译 ${snapshot.pendingCount}）`
    case "translated":
      return `已翻译 ${snapshot.translatedCount} 段（点击还原原文 · 右键或 Option+P 打开设置）`
    case "error":
      return `${snapshot.lastError ?? "翻译失败"}（点击打开面板查看）`
    case "idle":
      if (snapshot.skippedReason) {
        return `${describeSkippedReason(snapshot.skippedReason)}（点击打开面板查看）`
      }
      return "点击一键翻译当前页面（右键浮标或 Option+P 打开设置）"
  }
}

function TranslateGlyph({ spinning }: { spinning: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      class={spinning ? "st-spin" : undefined}
    >
      {spinning ? (
        <path d="M21 12a9 9 0 1 1-6.22-8.56" />
      ) : (
        <>
          <path d="M5 8l6 6" />
          <path d="M4 14l6-6 2-3" />
          <path d="M2 5h12" />
          <path d="M7 2h1" />
          <path d="M22 22l-5-10-5 10" />
          <path d="M14 18h6" />
        </>
      )}
    </svg>
  )
}

function EyeOffGlyph() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
      <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
      <path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
      <line x1="2" y1="2" x2="22" y2="22" />
    </svg>
  )
}

function CloseGlyph() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  )
}

function SwitchInput({
  checked,
  label,
  onChange,
}: {
  checked: boolean
  label: string
  onChange: (next: boolean) => void
}) {
  return (
    <label class="st-switch-row">
      <span>{label}</span>
      <input
        ref={(el) => {
          if (el && SUPPORTS_NATIVE_SWITCH && !el.hasAttribute("switch")) {
            el.setAttribute("switch", "")
          }
        }}
        type="checkbox"
        class="st-switch"
        data-st-switch-fallback={SUPPORTS_NATIVE_SWITCH ? undefined : "true"}
        checked={checked}
        onChange={(e) => onChange(e.currentTarget.checked)}
      />
    </label>
  )
}

interface DraggableCapsuleProps {
  topPx: number
  snapshot: PageSessionSnapshot
  busy: boolean
  onTopChange: (nextTop: number, persist: boolean, announce?: string) => void
  onPrimaryClick: () => void
  onOpenPanel: () => void
}

function DraggableCapsule({
  topPx,
  snapshot,
  busy,
  onTopChange,
  onPrimaryClick,
  onOpenPanel,
}: DraggableCapsuleProps) {
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const [dragging, setDragging] = useState(false)
  const latestTopRef = useRef(topPx)
  latestTopRef.current = topPx
  const onTopChangeRef = useRef(onTopChange)
  onTopChangeRef.current = onTopChange
  const onPrimaryClickRef = useRef(onPrimaryClick)
  onPrimaryClickRef.current = onPrimaryClick
  const onOpenPanelRef = useRef(onOpenPanel)
  onOpenPanelRef.current = onOpenPanel
  const lastDragEndAtRef = useRef(0)

  useEffect(() => {
    const btn = buttonRef.current
    if (!btn) return

    let dragState: { moved: boolean; startY: number; startTop: number } | null = null

    const onPointerDown = (event: Event) => {
      if (!("button" in event) || event.button !== 0) return
      const clientY = "clientY" in event && typeof event.clientY === "number" ? event.clientY : 0
      const pointerId = "pointerId" in event && typeof event.pointerId === "number" ? event.pointerId : 1
      dragState = {
        moved: false,
        startY: clientY,
        startTop: latestTopRef.current,
      }
      try {
        btn.setPointerCapture?.(pointerId)
      } catch {
        // Fallback when synthetic events omit pointer registry entries
      }
    }

    const onPointerMove = (event: Event) => {
      if (!dragState) return
      const clientY = "clientY" in event && typeof event.clientY === "number" ? event.clientY : 0
      const deltaY = clientY - dragState.startY
      if (!dragState.moved && Math.abs(deltaY) > DRAG_THRESHOLD_PX) {
        dragState.moved = true
        setDragging(true)
      }
      if (dragState.moved) {
        onTopChangeRef.current(clampCapsuleTop(dragState.startTop + deltaY), false)
      }
    }

    const onPointerFinish = (event: Event) => {
      if (!dragState) return
      const didMove = dragState.moved
      const clientY = "clientY" in event && typeof event.clientY === "number" ? event.clientY : dragState.startY
      const nextTop = clampCapsuleTop(dragState.startTop + (clientY - dragState.startY))
      const pointerId = "pointerId" in event && typeof event.pointerId === "number" ? event.pointerId : 1
      dragState = null
      setDragging(false)
      try {
        if (btn.hasPointerCapture?.(pointerId)) {
          btn.releasePointerCapture(pointerId)
        }
      } catch {
        // Ignore if capture already lost
      }
      if (didMove) {
        lastDragEndAtRef.current = Date.now()
        onTopChangeRef.current(nextTop, true)
      }
    }

    const onPointerCancel = () => {
      dragState = null
      setDragging(false)
    }

    btn.addEventListener("pointerdown", onPointerDown)
    btn.addEventListener("pointermove", onPointerMove)
    btn.addEventListener("pointerup", onPointerFinish)
    btn.addEventListener("pointercancel", onPointerCancel)
    return () => {
      btn.removeEventListener("pointerdown", onPointerDown)
      btn.removeEventListener("pointermove", onPointerMove)
      btn.removeEventListener("pointerup", onPointerFinish)
      btn.removeEventListener("pointercancel", onPointerCancel)
    }
  }, [])

  const capsuleTitle = formatCapsuleTitle(snapshot)

  return (
    <div class="st-capsule-wrap" style={{ top: `${topPx}px` }}>
      <button
        ref={buttonRef}
        type="button"
        class={`st-capsule${dragging ? " dragging" : ""}`}
        data-status={snapshot.status}
        data-busy={busy ? "true" : undefined}
        aria-busy={busy || undefined}
        title={capsuleTitle}
        aria-label={`Safari 网页翻译一键开关，${capsuleTitle}，按回车翻译或还原，按上下方向键微调位置`}
        onClick={() => {
          if (Date.now() - lastDragEndAtRef.current < 150) return
          onPrimaryClickRef.current()
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          onOpenPanelRef.current()
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault()
            const delta = e.key === "ArrowUp" ? -KEYBOARD_STEP_PX : KEYBOARD_STEP_PX
            onTopChangeRef.current(
              clampCapsuleTop(latestTopRef.current + delta),
              true,
              `浮标已${e.key === "ArrowUp" ? "上" : "下"}移`,
            )
          }
        }}
      >
        <TranslateGlyph spinning={snapshot.status === "translating"} />
      </button>
    </div>
  )
}

interface UserscriptAppProps {
  store: UserscriptSettingsStore
  actions: UserscriptUiActions
  controllerRef: { current: { notifySnapshot: (s: PageSessionSnapshot) => void; togglePanel: () => void } | null }
}

function UserscriptApp({ store, actions, controllerRef }: UserscriptAppProps) {
  const [settings, setSettings] = useState<AppSettings>(() => store.getSettingsSync())
  const [draft, setDraft] = useState<AppSettings>(() => store.getSettingsSync())
  const [uiPrefs, setUiPrefs] = useState(() => store.getUiPrefsSync())
  const [topPx, setTopPx] = useState(() => clampCapsuleTop(store.getUiPrefsSync().topPx))
  const [panelOpen, setPanelOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [snapshot, setSnapshot] = useState<PageSessionSnapshot>(() => actions.getSnapshot())
  const [busy, setBusy] = useState(false)
  const [liveMsg, setLiveMsg] = useState("")
  const [cacheStats, setCacheStats] = useState<CacheStatsResponse>({ entryCount: 0, approxBytes: 0 })
  const [saveNotice, setSaveNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [testing, setTesting] = useState(false)

  const settingsDirtyRef = useRef(false)
  const busyRef = useRef(false)

  controllerRef.current = {
    notifySnapshot: (next) => setSnapshot(next),
    togglePanel: () => setPanelOpen((prev) => !prev),
  }

  useEffect(() => {
    const unsub = store.subscribe(() => {
      const nextSettings = store.getSettingsSync()
      const nextPrefs = store.getUiPrefsSync()
      setSettings(nextSettings)
      if (!settingsDirtyRef.current) {
        setDraft(nextSettings)
      }
      setUiPrefs(nextPrefs)
      setTopPx(clampCapsuleTop(nextPrefs.topPx))
    })

    const onResize = () => {
      setTopPx((prev) => clampCapsuleTop(prev))
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return
      if (event.key === "Escape" && panelOpen) {
        setPanelOpen(false)
        return
      }
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (isEditableEventTarget(event.target)) return

      if (event.code === "KeyT") {
        event.preventDefault()
        void handleToggleTranslate()
      } else if (event.code === "KeyM") {
        event.preventDefault()
        const currentMode = snapshot.displayMode ?? settings.displayMode
        const nextMode: DisplayMode = currentMode === "bilingual" ? "translation-only" : "bilingual"
        void handleModeChange(nextMode)
      } else if (event.code === "KeyP") {
        event.preventDefault()
        setPanelOpen((prev) => !prev)
      }
    }

    window.addEventListener("resize", onResize)
    window.addEventListener("keydown", onKeyDown)
    return () => {
      unsub()
      window.removeEventListener("resize", onResize)
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [panelOpen, snapshot.displayMode, settings.displayMode])

  useEffect(() => {
    if (!settingsOpen) return
    void actions.getCacheStats().then(setCacheStats).catch(() => undefined)
  }, [settingsOpen])

  async function handleToggleTranslate(): Promise<PageSessionSnapshot | undefined> {
    if (busyRef.current) return undefined
    busyRef.current = true
    setBusy(true)
    try {
      const next = await actions.toggleTranslate()
      setSnapshot(next)
      return next
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  async function handleCapsulePrimaryClick(): Promise<void> {
    if (snapshot.status === "error" || Boolean(snapshot.skippedReason)) {
      setPanelOpen(true)
      return
    }
    const next = await handleToggleTranslate()
    if (next && (next.status === "error" || Boolean(next.skippedReason))) {
      setPanelOpen(true)
    }
  }

  async function handleModeChange(mode: DisplayMode): Promise<void> {
    const nextSettings = await store.updateSettings((prev) => ({ ...prev, displayMode: mode }))
    setSettings(nextSettings)
    setDraft((prev) => ({ ...prev, displayMode: mode }))
    const nextSnap = await actions.setDisplayMode(mode)
    setSnapshot(nextSnap)
  }

  async function handleEngineChange(engine: EngineKind): Promise<void> {
    const nextSettings = await store.updateSettings((prev) => ({ ...prev, activeEngine: engine }))
    setSettings(nextSettings)
    setDraft((prev) => ({ ...prev, activeEngine: engine }))
    const nextSnap = await actions.setEngine()
    setSnapshot(nextSnap)
  }

  async function handleMainContentToggle(nextVal: boolean): Promise<void> {
    const nextSettings = await store.updateSettings((prev) => ({
      ...prev,
      mainContentOnly: nextVal,
    }))
    setSettings(nextSettings)
    setDraft((prev) => ({ ...prev, mainContentOnly: nextVal }))
    const nextSnap = await actions.setMainContentOnly(nextVal)
    setSnapshot(nextSnap)
  }

  function updateDraft<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void {
    settingsDirtyRef.current = true
    setDraft((prev) => ({ ...prev, [key]: value }))
  }

  async function handleSaveSettings(): Promise<void> {
    const validated = AppSettingsSchema.safeParse(draft)
    if (!validated.success) {
      setSaveNotice({
        ok: false,
        text: "请填写非空的源/目标语言、Base URL 与模型名称后再保存。",
      })
      return
    }
    const saved = await store.saveSettings(validated.data)
    settingsDirtyRef.current = false
    setSettings(saved)
    setDraft(saved)
    setSaveNotice({ ok: true, text: "设置已跨站保存" })
    setTimeout(() => setSaveNotice(null), 2000)
    if (snapshot.status === "translated" || snapshot.status === "translating") {
      const nextSnap = await actions.setEngine()
      setSnapshot(nextSnap)
    }
  }

  async function handleTestEngine(): Promise<void> {
    setTesting(true)
    setTestResult({ ok: true, text: "正在发送测试请求..." })
    try {
      const res = await actions.testEngine(draft)
      if (res.ok) {
        setTestResult({ ok: true, text: `成功 (${res.latencyMs}ms): ${res.translated ?? ""}` })
      } else {
        setTestResult({ ok: false, text: `失败 (${res.latencyMs}ms): ${res.error ?? "未知错误"}` })
      }
    } catch (err) {
      setTestResult({
        ok: false,
        text: `异常: ${err instanceof Error ? err.message : String(err)}`,
      })
    } finally {
      setTesting(false)
    }
  }

  async function handleClearCache(): Promise<void> {
    const stats = await actions.clearCache()
    setCacheStats(stats)
  }

  async function handleHideCapsule(): Promise<void> {
    await store.saveUiPrefs({ capsuleHidden: true })
    setLiveMsg("浮标已隐藏，可按 Alt+P 呼出面板")
    setTimeout(() => setLiveMsg(""), 1200)
  }

  function handleTopChange(nextTop: number, persist: boolean, announce?: string): void {
    setTopPx(nextTop)
    if (persist) {
      void store.saveUiPrefs({ topPx: nextTop })
    }
    if (announce) {
      setLiveMsg(announce)
      setTimeout(() => setLiveMsg(""), 1000)
    }
  }

  const active = snapshot.status === "translated" || snapshot.status === "translating"
  const mode = snapshot.displayMode ?? settings.displayMode
  const openaiModel = resolveActiveEngineConfig(settings).kind === "openai-compatible"
    ? settings.openai.model
    : settings.openai.model || "OpenAI / 本地"

  return (
    <>
      <div class="sr-only" aria-live="polite">
        {liveMsg}
      </div>

      {!uiPrefs.capsuleHidden && !panelOpen && (
        <DraggableCapsule
          topPx={topPx}
          snapshot={snapshot}
          busy={busy}
          onTopChange={handleTopChange}
          onPrimaryClick={() => void handleCapsulePrimaryClick()}
          onOpenPanel={() => setPanelOpen(true)}
        />
      )}

      {panelOpen && (
        <section
          class="st-panel"
          role="dialog"
          aria-label="Safari 网页翻译面板"
          style={{
            "--st-panel-top": `${clampPanelTop(
              topPx,
              globalThis.innerHeight || 800,
              settingsOpen ? PANEL_SETTINGS_HEIGHT_RESERVE_PX : PANEL_MIN_HEIGHT_RESERVE_PX,
            )}px`,
          }}
        >
          <div class="st-header">
            <div class="st-title-wrap">
              <h2 class="st-title">Safari 网页翻译</h2>
              <div class="st-subtitle">
                {snapshot.host || "当前页面"}
                {snapshot.status === "translating"
                  ? ` · 翻译中 ${snapshot.translatedCount}/${snapshot.translatedCount + snapshot.pendingCount}`
                  : snapshot.status === "translated"
                    ? ` · 已译 ${snapshot.translatedCount} 段`
                    : ""}
              </div>
            </div>
            <div class="st-header-actions">
              {!uiPrefs.capsuleHidden && (
                <button
                  type="button"
                  class="st-icon-btn"
                  title="隐藏右侧浮标（之后可按 Alt+P 呼出）"
                  aria-label="隐藏右侧浮标"
                  onClick={() => void handleHideCapsule()}
                >
                  <EyeOffGlyph />
                </button>
              )}
              <button
                type="button"
                class="st-btn"
                aria-expanded={settingsOpen}
                onClick={() => {
                  setSettingsOpen((prev) => {
                    if (!prev) {
                      settingsDirtyRef.current = false
                      setDraft(store.getSettingsSync())
                    }
                    return !prev
                  })
                }}
              >
                设置
              </button>
              <button
                type="button"
                class="st-icon-btn"
                title="收起面板 (Esc)"
                aria-label="收起面板"
                onClick={() => setPanelOpen(false)}
              >
                <CloseGlyph />
              </button>
            </div>
          </div>

          <button
            type="button"
            class="st-cta"
            data-active={active ? "true" : "false"}
            disabled={busy || Boolean(snapshot.skippedReason)}
            onClick={() => void handleToggleTranslate()}
          >
            {snapshot.status === "translating"
              ? "正在翻译 · 点击还原原文"
              : active
                ? "还原当前页面原文"
                : "翻译当前页面"}
          </button>

          {snapshot.skippedReason && (
            <div class="st-notice">{describeSkippedReason(snapshot.skippedReason)}</div>
          )}

          {snapshot.lastError && (
            <div class="st-notice" data-tone="error">
              {snapshot.lastError}
            </div>
          )}

          <div>
            <div class="st-label-row">显示模式</div>
            <div class="st-seg-grid">
              {(
                [
                  ["bilingual", "双语对照"],
                  ["translation-only", "仅显示译文"],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  class="st-seg-btn"
                  aria-pressed={mode === val}
                  onClick={() => void handleModeChange(val)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div class="st-label-row">翻译引擎</div>
            <div class="st-seg-grid">
              {(
                [
                  ["google-free", "Google 免费"],
                  ["openai-compatible", openaiModel],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  class="st-seg-btn"
                  aria-pressed={settings.activeEngine === val}
                  onClick={() => void handleEngineChange(val)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <SwitchInput
            label="仅翻译主体正文"
            checked={snapshot.mainContentOnly ?? settings.mainContentOnly}
            onChange={(nextVal) => void handleMainContentToggle(nextVal)}
          />

          {settingsOpen && (
            <div class="st-settings">
              <div class="st-grid-2">
                <label>
                  <span class="st-field-label">源语言</span>
                  <input
                    class="st-input"
                    value={draft.sourceLang}
                    onInput={(e) => updateDraft("sourceLang", e.currentTarget.value)}
                  />
                </label>
                <label>
                  <span class="st-field-label">目标语言</span>
                  <input
                    class="st-input"
                    value={draft.targetLang}
                    onInput={(e) => updateDraft("targetLang", e.currentTarget.value)}
                  />
                </label>
              </div>

              <label>
                <span class="st-field-label">OpenAI / 本地 Ollama 地址</span>
                <input
                  class="st-input"
                  value={draft.openai.baseUrl}
                  onInput={(e) =>
                    updateDraft("openai", { ...draft.openai, baseUrl: e.currentTarget.value })
                  }
                />
              </label>

              <div class="st-grid-2">
                <label>
                  <span class="st-field-label">模型名称</span>
                  <input
                    class="st-input"
                    value={draft.openai.model}
                    onInput={(e) =>
                      updateDraft("openai", { ...draft.openai, model: e.currentTarget.value })
                    }
                  />
                </label>
                <label>
                  <span class="st-field-label">API Key</span>
                  <input
                    type="password"
                    class="st-input"
                    value={draft.openai.apiKey}
                    onInput={(e) =>
                      updateDraft("openai", { ...draft.openai, apiKey: e.currentTarget.value })
                    }
                  />
                </label>
              </div>

              <SwitchInput
                label="禁用思考模式 (think: false)"
                checked={draft.openai.disableThinking}
                onChange={(checked) =>
                  updateDraft("openai", { ...draft.openai, disableThinking: checked })
                }
              />

              <SwitchInput
                label="自动翻译动态新增/展开内容"
                checked={draft.autoTranslateDynamic}
                onChange={(checked) => updateDraft("autoTranslateDynamic", checked)}
              />

              <SwitchInput
                label="启用站点 IndexedDB 缓存"
                checked={draft.enableCache}
                onChange={(checked) => updateDraft("enableCache", checked)}
              />

              <SwitchInput
                label="隐藏右侧浮标（仅按 Alt+P 呼出）"
                checked={uiPrefs.capsuleHidden}
                onChange={(checked) => void store.saveUiPrefs({ capsuleHidden: checked })}
              />

              <label>
                <span class="st-field-label">永不翻译域名（每行一个）</span>
                <textarea
                  class="st-textarea"
                  value={draft.skipRules.disabledHosts.join("\n")}
                  onInput={(e) =>
                    updateDraft("skipRules", {
                      ...draft.skipRules,
                      disabledHosts: e.currentTarget.value
                        .split("\n")
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                />
              </label>

              <div class="st-row-between">
                <span class="st-field-label" style={{ margin: 0 }}>
                  本站缓存: {cacheStats.entryCount} 条 / {(cacheStats.approxBytes / 1024).toFixed(1)} KB
                </span>
                <button type="button" class="st-btn st-btn-danger" onClick={() => void handleClearCache()}>
                  清空缓存
                </button>
              </div>

              {testResult && (
                <div class="st-notice" data-tone={testResult.ok ? "ok" : "error"}>
                  {testResult.text}
                </div>
              )}

              {saveNotice && !saveNotice.ok && (
                <div class="st-notice" data-tone="error">
                  {saveNotice.text}
                </div>
              )}

              <div class="st-row-between">
                <button
                  type="button"
                  class="st-btn"
                  disabled={testing}
                  onClick={() => void handleTestEngine()}
                >
                  {testing ? "测试中..." : "测试当前引擎"}
                </button>
                <button
                  type="button"
                  class="st-btn st-btn-primary"
                  onClick={() => void handleSaveSettings()}
                >
                  {saveNotice?.ok ? saveNotice.text : "保存配置"}
                </button>
              </div>
            </div>
          )}

          <div class="st-footer-hint">单点浮标直译/还原 · 右键浮标或 Alt+P 打开面板</div>
        </section>
      )}
    </>
  )
}

export interface MountedUserscriptUi {
  hostElement: HTMLElement
  shadowRoot: ShadowRoot
  notifySnapshot: (snapshot: PageSessionSnapshot) => void
  togglePanel: () => void
  destroy: () => void
}

let cachedSheet: CSSStyleSheet | null = null

function attachShadowStyles(shadowRoot: ShadowRoot, cssText: string): void {
  if (typeof CSSStyleSheet !== "undefined" && "adoptedStyleSheets" in shadowRoot) {
    try {
      if (!cachedSheet) {
        const sheet = new CSSStyleSheet()
        sheet.replaceSync(cssText)
        cachedSheet = sheet
      }
      shadowRoot.adoptedStyleSheets = [cachedSheet]
      return
    } catch {
      // Fallback below for environments with read-only adoptedStyleSheets
    }
  }
  const styleEl = document.createElement("style")
  styleEl.textContent = cssText
  shadowRoot.appendChild(styleEl)
}

/** Mounts the Shadow DOM control capsule and panel isolated from page styles and DOM traversal. */
export function mountUserscriptUi(options: {
  store: UserscriptSettingsStore
  actions: UserscriptUiActions
}): MountedUserscriptUi {
  const existing = document.getElementById("st-userscript-root")
  existing?.remove()

  const host = document.createElement("div")
  host.id = "st-userscript-root"
  host.setAttribute("data-st-ignore", "true")

  const shadowRoot = host.attachShadow({ mode: "open", delegatesFocus: true })
  attachShadowStyles(shadowRoot, panelCss)

  const mountPoint = document.createElement("div")
  shadowRoot.appendChild(mountPoint)
  ;(document.documentElement ?? document.body).appendChild(host)

  const controllerRef: UserscriptAppProps["controllerRef"] = { current: null }

  render(
    <UserscriptApp
      store={options.store}
      actions={options.actions}
      controllerRef={controllerRef}
    />,
    mountPoint,
  )

  return {
    hostElement: host,
    shadowRoot,
    notifySnapshot: (snapshot) => controllerRef.current?.notifySnapshot(snapshot),
    togglePanel: () => controllerRef.current?.togglePanel(),
    destroy: () => {
      render(null, mountPoint)
      host.remove()
    },
  }
}
