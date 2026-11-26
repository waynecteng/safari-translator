import { TranslationCache } from "@/background/cache"
import { setProxyJsonTransport } from "@/background/proxy-fetch"
import {
  executeEngineTest,
  executeTranslateBatchResponse,
  TranslationQueue,
} from "@/background/queue"
import contentCss from "@/content/style.css?raw"
import {
  bindSessionNavigationLifecycle,
  PageTranslatorSession,
  type SessionTransport,
} from "@/content/session"
import { resolveActiveEngineConfig } from "@/shared/config"
import type { AppSettings, DisplayMode, RuntimeMessage } from "@/shared/schema"
import { injectPageContentCss, resolveGmBridge, type GmBridge } from "./gm-api"
import { UserscriptSettingsStore } from "./gm-settings"
import { installGmTransport } from "./gm-transport"
import { mountUserscriptUi, type MountedUserscriptUi } from "./ui"

const DEFAULT_TEST_SAMPLE =
  "Streaming responses lower perceived latency for users reading long articles."
const CLEANUP_GLOBAL_KEY = "__stUserscriptCleanup"
const ACTIVE_RUNTIME_ATTR = "data-st-active-runtime"
const USERSCRIPT_RUNTIME_ID = "userscript"

function runSafely(fn: () => void): void {
  try {
    fn()
  } catch {
    // Ignore teardown failures on navigating or stale runtime
  }
}

export interface UserscriptBootstrapOptions {
  gm?: GmBridge | undefined
  cache?: TranslationCache | undefined
}

export function bootstrapUserscript(
  options: UserscriptBootstrapOptions = {},
): (() => void) | undefined {
  if (typeof document === "undefined" || typeof window === "undefined") return undefined
  if (window !== window.top) return undefined

  const prevCleanup = Reflect.get(globalThis, CLEANUP_GLOBAL_KEY)
  if (typeof prevCleanup === "function") {
    runSafely(prevCleanup as () => void)
  }

  const activeRuntime = document.documentElement?.getAttribute(ACTIVE_RUNTIME_ATTR)
  if (activeRuntime && activeRuntime !== USERSCRIPT_RUNTIME_ID) {
    console.warn(
      `[Safari Translator] Skipping userscript bootstrap because ${activeRuntime} runtime is already active on this page.`,
    )
    return undefined
  }
  document.documentElement?.setAttribute(ACTIVE_RUNTIME_ATTR, USERSCRIPT_RUNTIME_ID)

  const gm = options.gm ?? resolveGmBridge()
  installGmTransport(gm)
  void injectPageContentCss(contentCss, gm)

  const cache = options.cache ?? new TranslationCache()
  const queue = new TranslationQueue(cache)
  const store = new UserscriptSettingsStore(gm)

  let ui: MountedUserscriptUi | null = null
  let disposed = false
  let pendingPanelToggle = false

  const transport: SessionTransport = {
    onSnapshotChange: (snapshot) => {
      ui?.notifySnapshot(snapshot)
    },
    sendMessage: async <T = unknown>(message: RuntimeMessage): Promise<T> => {
      switch (message.type) {
        case "GET_SETTINGS":
          return (await store.getSettings()) as T
        case "SAVE_SETTINGS":
          await store.saveSettings(message.settings)
          return { ok: true } as T
        case "TRANSLATE_BATCH":
          return (await executeTranslateBatchResponse(queue, {
            scopeKey: message.scopeKey,
            host: message.host,
            sourceLang: message.sourceLang,
            targetLang: message.targetLang,
            engine: message.engine,
            enableCache: message.enableCache,
            items: message.items,
          })) as T
        case "CANCEL_SCOPE":
          return { cancelled: queue.cancelScopes.cancel(message.scopeKey) } as T
        case "PAGE_STATE_NOTIFY":
          ui?.notifySnapshot(message.snapshot)
          return { ok: true } as T
        default:
          return undefined as T
      }
    },
  }

  const session = new PageTranslatorSession(transport)

  const unsubStore = store.subscribe(() => {
    session.onSettingsUpdated()
  })

  // Load persisted UI preferences & settings BEFORE mounting the floating capsule so
  // capsuleHidden:true never flashes on screen and custom topPx renders on frame 1.
  void store.load().then(() => {
    if (disposed) return
    ui = mountUserscriptUi({
      store,
      actions: {
        getSnapshot: () => session.getSnapshot(),
        toggleTranslate: () => session.toggle(),
        setDisplayMode: (mode: DisplayMode) => session.setDisplayMode(mode),
        setMainContentOnly: (mainContentOnly: boolean) =>
          session.setMainContentOnly(mainContentOnly),
        setEngine: () => session.setEngine(),
        testEngine: (settings: AppSettings) =>
          executeEngineTest({
            engine: resolveActiveEngineConfig(settings),
            sampleText: DEFAULT_TEST_SAMPLE,
            sourceLang: settings.sourceLang,
            targetLang: settings.targetLang,
          }),
        getCacheStats: () => cache.getStats(),
        clearCache: async () => {
          await cache.clear()
          return cache.getStats()
        },
      },
    })
    if (pendingPanelToggle) {
      pendingPanelToggle = false
      ui.togglePanel()
    }
  })

  gm.registerMenuCommand?.("翻译 / 还原当前页面 (Alt+T)", () => {
    void session.toggle()
  })
  gm.registerMenuCommand?.("打开翻译控制台 (Alt+P)", () => {
    if (ui) {
      ui.togglePanel()
    } else {
      pendingPanelToggle = !pendingPanelToggle
    }
  })

  const unbindNavigation = bindSessionNavigationLifecycle(session)

  const cleanup = (): void => {
    disposed = true
    if (Reflect.get(globalThis, CLEANUP_GLOBAL_KEY) === cleanup) {
      Reflect.deleteProperty(globalThis, CLEANUP_GLOBAL_KEY)
    }
    if (document.documentElement?.getAttribute(ACTIVE_RUNTIME_ATTR) === USERSCRIPT_RUNTIME_ID) {
      document.documentElement.removeAttribute(ACTIVE_RUNTIME_ATTR)
    }
    runSafely(unsubStore)
    runSafely(unbindNavigation)
    runSafely(() => session.dispose())
    runSafely(() => ui?.destroy())
    ui = null
    setProxyJsonTransport(null)
  }

  Reflect.set(globalThis, CLEANUP_GLOBAL_KEY, cleanup)
  return cleanup
}

if (import.meta.env?.MODE !== "test") {
  bootstrapUserscript()
}
