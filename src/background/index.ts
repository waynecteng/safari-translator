import {
  DEFAULT_SETTINGS,
  parseStoredSettings,
  STORAGE_SETTINGS_KEY,
} from "@/shared/config"
import {
  getExtensionRootUnsafe,
  injectTabContentScript,
  queryActiveTab,
  registerRuntimeMessageHandler,
  sendTabMessage,
  setBadgeTextForTab,
  storageGet,
  storageSet,
} from "@/shared/ext"
import {
  PageSessionSnapshotSchema,
  type AppSettings,
  type DisplayMode,
  type PageSessionSnapshot,
  type RuntimeMessage,
  type TranslateBatchResponse,
} from "@/shared/schema"
import { TranslationCache } from "./cache"
import { ProxyFetchError } from "./proxy-fetch"
import { defaultCallEngine, TranslationQueue } from "./queue"

const MENU_TOGGLE_PAGE_ID = "st-toggle-page-translation"
const MENU_SWITCH_MODE_ID = "st-switch-display-mode"

const cache = new TranslationCache()
const queue = new TranslationQueue(cache)

async function loadSettings(): Promise<AppSettings> {
  const raw = await storageGet(STORAGE_SETTINGS_KEY)
  return parseStoredSettings(raw)
}

function buildFallbackSnapshot(host = ""): PageSessionSnapshot {
  return {
    status: "idle",
    displayMode: DEFAULT_SETTINGS.displayMode,
    mainContentOnly: DEFAULT_SETTINGS.mainContentOnly,
    translatedCount: 0,
    pendingCount: 0,
    skippedReason: null,
    lastError: null,
    host,
  }
}

async function queryTabSnapshot(tabId: number): Promise<PageSessionSnapshot | null> {
  try {
    const raw = await sendTabMessage<unknown>(tabId, { type: "CMD_GET_PAGE_STATE" })
    const parsed = PageSessionSnapshotSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export async function sendTabCommand(
  tabId: number,
  message: RuntimeMessage,
  tabUrl?: string,
): Promise<PageSessionSnapshot> {
  const trySend = async (): Promise<PageSessionSnapshot | null> => {
    const res = await sendTabMessage<unknown>(tabId, message)
    const parsed = PageSessionSnapshotSchema.safeParse(res)
    return parsed.success ? parsed.data : null
  }

  let firstError: unknown = null
  try {
    const snapshot = await trySend()
    if (snapshot) return snapshot
  } catch (err) {
    firstError = err
  }

  if (tabUrl && !isTranslatableUrl(tabUrl)) {
    throw firstError instanceof Error
      ? firstError
      : new Error("当前页面不支持注入翻译脚本")
  }

  await injectTabContentScript(tabId)
  const retrySnapshot = await trySend()
  if (retrySnapshot) return retrySnapshot

  throw firstError instanceof Error
    ? firstError
    : new Error("当前页面未响应翻译指令，请刷新当前标签页后再试")
}

async function updateTabBadge(tabId: number, snapshot: PageSessionSnapshot | null): Promise<void> {
  if (!snapshot) {
    await setBadgeTextForTab(tabId, "")
    return
  }
  switch (snapshot.status) {
    case "translating":
      await setBadgeTextForTab(tabId, "...")
      break
    case "translated":
      await setBadgeTextForTab(
        tabId,
        snapshot.displayMode === "translation-only" ? "译" : "双",
      )
      break
    case "error":
      await setBadgeTextForTab(tabId, "!")
      break
    case "idle":
      await setBadgeTextForTab(tabId, "")
      break
    default: {
      const _exhaustive: never = snapshot.status
      void _exhaustive
    }
  }
}

export async function handleMessage(
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> {
  switch (message.type) {
    case "GET_SETTINGS": {
      return loadSettings()
    }
    case "SAVE_SETTINGS": {
      await storageSet(STORAGE_SETTINGS_KEY, message.settings)
      return { ok: true }
    }
    case "TRANSLATE_BATCH": {
      queue.cancelScopes.bindTab(sender.tab?.id, message.scopeKey)
      try {
        const res = await queue.translateBatch({
          scopeKey: message.scopeKey,
          host: message.host,
          sourceLang: message.sourceLang,
          targetLang: message.targetLang,
          engine: message.engine,
          enableCache: message.enableCache,
          items: message.items,
        })
        const out: TranslateBatchResponse = {
          ok: true,
          translations: res.translations,
          fromCacheCount: res.fromCacheCount,
        }
        return out
      } catch (err) {
        const aborted = err instanceof ProxyFetchError && err.kind === "aborted"
        const out: TranslateBatchResponse = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          aborted,
        }
        return out
      }
    }
    case "CANCEL_SCOPE": {
      const cancelled = queue.cancelScopes.cancel(message.scopeKey)
      return { cancelled }
    }
    case "UI_GET_ACTIVE_TAB_STATE": {
      const tab = await queryActiveTab()
      if (!tab?.id) return buildFallbackSnapshot("")
      const snapshot = await queryTabSnapshot(tab.id)
      const settings = await loadSettings()
      if (snapshot) {
        await updateTabBadge(tab.id, snapshot)
        return snapshot
      }
      const host = safeExtractHost(tab.url)
      return {
        ...buildFallbackSnapshot(host),
        displayMode: settings.displayMode,
        mainContentOnly: settings.mainContentOnly,
        skippedReason: tab.url && !isTranslatableUrl(tab.url) ? "restricted-page" : null,
      } satisfies PageSessionSnapshot
    }
    case "UI_TOGGLE_ACTIVE_TAB": {
      const tab = await queryActiveTab()
      if (!tab?.id) {
        throw new Error("未找到当前激活标签页")
      }
      const snapshot = await sendTabCommand(
        tab.id,
        { type: "CMD_TOGGLE_TRANSLATE" },
        tab.url,
      )
      await updateTabBadge(tab.id, snapshot)
      return snapshot
    }
    case "UI_SET_ACTIVE_DISPLAY_MODE": {
      const settings = await loadSettings()
      const next: AppSettings = { ...settings, displayMode: message.mode }
      await storageSet(STORAGE_SETTINGS_KEY, next)
      const tab = await queryActiveTab()
      if (!tab?.id) return buildFallbackSnapshot("")
      try {
        const snapshot = await sendTabCommand(
          tab.id,
          { type: "CMD_SET_DISPLAY_MODE", mode: message.mode },
          tab.url,
        )
        await updateTabBadge(tab.id, snapshot)
        return snapshot
      } catch {
        // Tab may not have content script loaded (e.g. blank tab)
      }
      return { ...buildFallbackSnapshot(safeExtractHost(tab.url)), displayMode: message.mode }
    }
    case "UI_SET_MAIN_CONTENT_ONLY": {
      const settings = await loadSettings()
      const next: AppSettings = { ...settings, mainContentOnly: message.mainContentOnly }
      await storageSet(STORAGE_SETTINGS_KEY, next)
      const tab = await queryActiveTab()
      if (!tab?.id) return buildFallbackSnapshot("")
      try {
        const snapshot = await sendTabCommand(
          tab.id,
          { type: "CMD_SET_MAIN_CONTENT_ONLY", mainContentOnly: message.mainContentOnly },
          tab.url,
        )
        await updateTabBadge(tab.id, snapshot)
        return snapshot
      } catch {
        // Ignore restricted tabs
      }
      return {
        ...buildFallbackSnapshot(safeExtractHost(tab.url)),
        mainContentOnly: message.mainContentOnly,
      }
    }
    case "UI_SET_ACTIVE_ENGINE": {
      const settings = await loadSettings()
      const next: AppSettings = { ...settings, activeEngine: message.engine }
      await storageSet(STORAGE_SETTINGS_KEY, next)
      const tab = await queryActiveTab()
      if (!tab?.id) return buildFallbackSnapshot("")
      try {
        const snapshot = await sendTabCommand(
          tab.id,
          { type: "CMD_SET_ENGINE", engine: message.engine },
          tab.url,
        )
        await updateTabBadge(tab.id, snapshot)
        return snapshot
      } catch {
        // Ignore restricted or unloaded tabs
      }
      return {
        ...buildFallbackSnapshot(safeExtractHost(tab.url)),
        displayMode: settings.displayMode,
        mainContentOnly: settings.mainContentOnly,
      }
    }
    case "UI_TEST_ENGINE": {
      const controller = new AbortController()
      const start = Date.now()
      try {
        const out = await defaultCallEngine({
          engine: message.engine,
          items: [
            {
              key: "test-1",
              text: message.sampleText,
              format: "text",
              preserveLineBreaks: false,
            },
          ],
          sourceLang: message.sourceLang,
          targetLang: message.targetLang,
          signal: controller.signal,
          timeoutMs: 45_000,
        })
        return { ok: true, translated: out[0] ?? "", latencyMs: Date.now() - start }
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          latencyMs: Date.now() - start,
        }
      }
    }
    case "UI_GET_CACHE_STATS": {
      return cache.getStats()
    }
    case "UI_CLEAR_CACHE": {
      await cache.clear(message.host)
      return cache.getStats()
    }
    case "PAGE_STATE_NOTIFY": {
      const tabId = sender.tab?.id
      if (tabId !== undefined && (sender.frameId === undefined || sender.frameId === 0)) {
        await updateTabBadge(tabId, message.snapshot)
      }
      return { ok: true }
    }
    case "CMD_TOGGLE_TRANSLATE":
    case "CMD_SET_DISPLAY_MODE":
    case "CMD_SET_MAIN_CONTENT_ONLY":
    case "CMD_SET_ENGINE":
    case "CMD_REVERT_PAGE":
    case "CMD_GET_PAGE_STATE":
      void sender
      return null
    default: {
      const _exhaustive: never = message
      return _exhaustive
    }
  }
}

function safeExtractHost(url: string | undefined): string {
  if (!url) return ""
  try {
    return new URL(url).hostname
  } catch {
    return ""
  }
}

function isTranslatableUrl(url: string): boolean {
  return url.startsWith("http://") || url.startsWith("https://") || url.startsWith("file://")
}

async function cycleDisplayModeOnTab(tabId: number): Promise<void> {
  const settings = await loadSettings()
  const nextMode: DisplayMode =
    settings.displayMode === "bilingual" ? "translation-only" : "bilingual"
  await storageSet(STORAGE_SETTINGS_KEY, { ...settings, displayMode: nextMode })
  try {
    const res = await sendTabMessage<unknown>(tabId, {
      type: "CMD_SET_DISPLAY_MODE",
      mode: nextMode,
    })
    const parsed = PageSessionSnapshotSchema.safeParse(res)
    if (parsed.success) await updateTabBadge(tabId, parsed.data)
  } catch {
    // Ignore tabs without content script
  }
}

function setupLifecycle(): void {
  registerRuntimeMessageHandler(handleMessage)

  const root = getExtensionRootUnsafe()
  if (root.contextMenus) {
    try {
      root.contextMenus.removeAll(() => {
        root.contextMenus?.create({
          id: MENU_TOGGLE_PAGE_ID,
          title: "Translate / Revert This Page",
          contexts: ["page"],
        })
        root.contextMenus?.create({
          id: MENU_SWITCH_MODE_ID,
          title: "Switch Bilingual / Translation-Only",
          contexts: ["page"],
        })
      })
      root.contextMenus.onClicked.addListener((info, tab) => {
        const tabId = tab?.id
        if (!tabId) return
        void (async () => {
          try {
            if (info.menuItemId === MENU_TOGGLE_PAGE_ID) {
              const snapshot = await sendTabCommand(
                tabId,
                { type: "CMD_TOGGLE_TRANSLATE" },
                tab.url,
              )
              await updateTabBadge(tabId, snapshot)
            } else if (info.menuItemId === MENU_SWITCH_MODE_ID) {
              await cycleDisplayModeOnTab(tabId)
            }
          } catch {
            // Ignore restricted or unloaded tabs
          }
        })()
      })
    } catch {
      // Context menus may be restricted on some frames/platforms
    }
  }

  root.commands?.onCommand?.addListener((command) => {
    void (async () => {
      const tab = await queryActiveTab()
      if (!tab?.id) return
      if (command === "toggle-page-translation") {
        try {
          const snapshot = await sendTabCommand(
            tab.id,
            { type: "CMD_TOGGLE_TRANSLATE" },
            tab.url,
          )
          await updateTabBadge(tab.id, snapshot)
        } catch {
          // Ignore non-injectable pages
        }
      } else if (command === "toggle-display-mode") {
        await cycleDisplayModeOnTab(tab.id)
      }
    })()
  })

  root.tabs?.onRemoved?.addListener((tabId) => {
    queue.cancelScopes.cancelTab(tabId)
  })
}

setupLifecycle()
