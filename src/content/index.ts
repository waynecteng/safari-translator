import "./style.css"
import { registerRuntimeMessageHandler } from "@/shared/ext"
import type { RuntimeMessage } from "@/shared/schema"
import {
  buildPrioritizedBatches,
  isUnchangedTranslation,
  PageTranslatorSession,
  resolveSubmissionProfile,
  type SessionTransport,
} from "./session"

export {
  buildPrioritizedBatches,
  isUnchangedTranslation,
  PageTranslatorSession,
  resolveSubmissionProfile,
  type SessionTransport,
}

const BOOTSTRAP_CLEANUP_KEY = "__stContentCleanup"
const LEGACY_BOOTSTRAP_GLOBAL_KEY = "__stContentBootstrapped"

function runSafely(fn: () => void): void {
  try {
    fn()
  } catch {
    // Previous extension runtime may already be invalidated after reload
  }
}

/**
 * Mounts the top-frame translator session and replaces any stale instance
 * left in this isolated world after extension reload or re-injection.
 */
export function bootstrapContent(): (() => void) | undefined {
  if (typeof document === "undefined" || typeof window === "undefined") return undefined
  if (window !== window.top) return undefined

  const prevCleanup = Reflect.get(globalThis, BOOTSTRAP_CLEANUP_KEY)
  if (typeof prevCleanup === "function") {
    runSafely(prevCleanup as () => void)
  }
  Reflect.deleteProperty(globalThis, LEGACY_BOOTSTRAP_GLOBAL_KEY)

  const session = new PageTranslatorSession()

  const unlistenMessages = registerRuntimeMessageHandler(async (message: RuntimeMessage) => {
    switch (message.type) {
      case "CMD_TOGGLE_TRANSLATE":
        return session.toggle()
      case "CMD_SET_DISPLAY_MODE":
        return session.setDisplayMode(message.mode)
      case "CMD_SET_MAIN_CONTENT_ONLY":
        return session.setMainContentOnly(message.mainContentOnly)
      case "CMD_SET_ENGINE":
        return session.setEngine()
      case "CMD_REVERT_PAGE":
        await session.revert()
        return session.getSnapshot()
      case "CMD_GET_PAGE_STATE":
        return session.getSnapshot()
      default:
        return undefined
    }
  })

  const onPageHide = (): void => {
    void session.revert()
  }
  const onPopState = (): void => {
    session.handleRouteChange(globalThis.location?.href ?? "")
  }
  const onTurboLoad = (): void => {
    session.handleRouteChange(globalThis.location?.href ?? "")
  }

  window.addEventListener("pagehide", onPageHide)
  window.addEventListener("popstate", onPopState)
  document.addEventListener("turbo:load", onTurboLoad)

  const cleanup = (): void => {
    if (Reflect.get(globalThis, BOOTSTRAP_CLEANUP_KEY) === cleanup) {
      Reflect.deleteProperty(globalThis, BOOTSTRAP_CLEANUP_KEY)
    }
    runSafely(unlistenMessages)
    runSafely(() => window.removeEventListener("pagehide", onPageHide))
    runSafely(() => window.removeEventListener("popstate", onPopState))
    runSafely(() => document.removeEventListener("turbo:load", onTurboLoad))
    runSafely(() => session.dispose())
  }

  Reflect.set(globalThis, BOOTSTRAP_CLEANUP_KEY, cleanup)
  return cleanup
}

bootstrapContent()
