import { RuntimeMessageSchema, type RuntimeMessage } from "./schema"

interface BrowserScriptingLike {
  insertCSS?: (details: { target: { tabId: number }; files: string[] }) => Promise<void>
  executeScript?: (details: { target: { tabId: number }; files: string[] }) => Promise<unknown>
}

interface BrowserLike {
  runtime?: typeof chrome.runtime
  storage?: typeof chrome.storage
  tabs?: typeof chrome.tabs
  scripting?: BrowserScriptingLike
  browserAction?: typeof chrome.browserAction
  action?: typeof chrome.action
  contextMenus?: typeof chrome.contextMenus
  commands?: typeof chrome.commands
}

function getExtensionRoot(): BrowserLike {
  const g = globalThis as { browser?: BrowserLike; chrome?: BrowserLike }
  return g.browser ?? g.chrome ?? {}
}

export async function storageGet(key: string): Promise<unknown> {
  const root = getExtensionRoot()
  const area = root.storage?.local
  if (!area) return undefined

  return new Promise<unknown>((resolve, reject) => {
    try {
      const maybePromise = (
        area.get as (keys: string, cb?: (items: Record<string, unknown>) => void) => Promise<Record<string, unknown>> | void
      )(key, (items) => {
        const err = root.runtime?.lastError
        if (err) reject(new Error(err.message))
        else resolve(items?.[key])
      })
      if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
        void (maybePromise as Promise<Record<string, unknown>>).then(
          (items) => resolve(items?.[key]),
          reject,
        )
      }
    } catch (err) {
      reject(err)
    }
  })
}

export async function storageSet(key: string, value: unknown): Promise<void> {
  const root = getExtensionRoot()
  const area = root.storage?.local
  if (!area) return

  return new Promise<void>((resolve, reject) => {
    try {
      const maybePromise = (
        area.set as (items: Record<string, unknown>, cb?: () => void) => Promise<void> | void
      )({ [key]: value }, () => {
        const err = root.runtime?.lastError
        if (err) reject(new Error(err.message))
        else resolve()
      })
      if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
        void (maybePromise as Promise<void>).then(resolve, reject)
      }
    } catch (err) {
      reject(err)
    }
  })
}

export async function sendRuntimeMessage<T = unknown>(message: RuntimeMessage): Promise<T> {
  const root = getExtensionRoot()
  if (!root.runtime?.sendMessage) {
    throw new Error("Extension runtime messaging is unavailable")
  }

  return new Promise<T>((resolve, reject) => {
    try {
      const maybePromise = (
        root.runtime!.sendMessage as (msg: RuntimeMessage, cb?: (res: T) => void) => Promise<T> | void
      )(message, (response) => {
        const err = root.runtime?.lastError
        if (err) reject(new Error(err.message))
        else resolve(response)
      })
      if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
        void (maybePromise as Promise<T>).then(resolve, reject)
      }
    } catch (err) {
      reject(err)
    }
  })
}

export async function sendTabMessage<T = unknown>(tabId: number, message: RuntimeMessage): Promise<T> {
  const root = getExtensionRoot()
  if (!root.tabs?.sendMessage) {
    throw new Error("Extension tabs messaging is unavailable")
  }

  return new Promise<T>((resolve, reject) => {
    try {
      const maybePromise = (
        root.tabs!.sendMessage as (
          id: number,
          msg: RuntimeMessage,
          optionsOrCb?: unknown,
          cb?: (res: T) => void,
        ) => Promise<T> | void
      )(tabId, message, { frameId: 0 }, (response) => {
        const err = root.runtime?.lastError
        if (err) reject(new Error(err.message))
        else resolve(response)
      })
      if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
        void (maybePromise as Promise<T>).then(resolve, reject)
      }
    } catch (err) {
      reject(err)
    }
  })
}

export async function injectTabContentScript(tabId: number): Promise<void> {
  const g = globalThis as { browser?: BrowserLike; chrome?: BrowserLike }
  const root = getExtensionRoot()

  if (root.tabs?.executeScript) {
    const runMv2 = (
      fn:
        | ((
            id: number,
            details: chrome.tabs.InjectDetails,
            cb?: (res?: unknown) => void,
          ) => Promise<unknown> | void)
        | undefined,
      file: string,
    ): Promise<void> => {
      if (!fn) return Promise.resolve()
      return new Promise<void>((resolve, reject) => {
        try {
          if (g.browser && root === g.browser) {
            const maybePromise = fn(tabId, { file })
            if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
              void (maybePromise as Promise<unknown>).then(() => resolve(), reject)
              return
            }
          }
          const maybePromise = fn(tabId, { file }, () => {
            const err = root.runtime?.lastError
            if (err) reject(new Error(err.message))
            else resolve()
          })
          if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
            void (maybePromise as Promise<unknown>).then(() => resolve(), reject)
          }
        } catch (err) {
          reject(err)
        }
      })
    }

    try {
      await runMv2(
        root.tabs.insertCSS as (
          id: number,
          details: chrome.tabs.InjectDetails,
          cb?: (res?: unknown) => void,
        ) => Promise<unknown> | void,
        "content.css",
      )
    } catch {
      // Best-effort CSS injection; do not block script recovery if styles already exist
    }
    await runMv2(
      root.tabs.executeScript as (
        id: number,
        details: chrome.tabs.InjectDetails,
        cb?: (res?: unknown) => void,
      ) => Promise<unknown> | void,
      "content.js",
    )
    return
  }

  if (root.scripting?.executeScript) {
    try {
      await root.scripting.insertCSS?.({ target: { tabId }, files: ["content.css"] })
    } catch {
      // Best-effort CSS injection
    }
    await root.scripting.executeScript({ target: { tabId }, files: ["content.js"] })
    return
  }

  throw new Error("Extension tab script injection API is unavailable")
}

export async function queryActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  const root = getExtensionRoot()
  if (!root.tabs?.query) return undefined

  return new Promise<chrome.tabs.Tab | undefined>((resolve, reject) => {
    try {
      const maybePromise = (
        root.tabs!.query as (
          q: chrome.tabs.QueryInfo,
          cb?: (tabs: chrome.tabs.Tab[]) => void,
        ) => Promise<chrome.tabs.Tab[]> | void
      )({ active: true, currentWindow: true }, (tabs) => {
        const err = root.runtime?.lastError
        if (err) reject(new Error(err.message))
        else resolve(tabs?.[0])
      })
      if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
        void (maybePromise as Promise<chrome.tabs.Tab[]>).then((tabs) => resolve(tabs?.[0]), reject)
      }
    } catch (err) {
      reject(err)
    }
  })
}

export async function setBadgeTextForTab(tabId: number, text: string): Promise<void> {
  const root = getExtensionRoot()
  const actionApi = root.browserAction ?? root.action
  if (!actionApi?.setBadgeText) return
  try {
    await actionApi.setBadgeText({ tabId, text })
  } catch {
    // Ignore closed tabs or unsupported badge contexts
  }
}

export function openOptionsPage(): void {
  const root = getExtensionRoot()
  const openFallbackTab = () => {
    const url = root.runtime?.getURL?.("options/index.html")
    if (url && root.tabs?.create) {
      void root.tabs.create({ url })
    }
  }
  if (root.runtime?.openOptionsPage) {
    try {
      const maybePromise = (root.runtime.openOptionsPage as () => Promise<void> | void)()
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        void (maybePromise as Promise<void>).catch(() => openFallbackTab())
      }
      return
    } catch {
      openFallbackTab()
      return
    }
  }
  openFallbackTab()
}

export type RuntimeMessageHandler = (
  message: RuntimeMessage,
  sender: chrome.runtime.MessageSender,
) => Promise<unknown> | unknown

/**
 * Registers a runtime message listener validated once against `RuntimeMessageSchema`.
 * Uses callback-style `sendResponse` + `return true` only for handled messages so both
 * Safari MV2 and Chrome MV2/MV3 channels stay open deterministically without mixing Promises.
 */
export function registerRuntimeMessageHandler(handler: RuntimeMessageHandler): () => void {
  const root = getExtensionRoot()
  const onMessage = root.runtime?.onMessage
  if (!onMessage) return () => {}

  const listener = (
    raw: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void,
  ): boolean | undefined => {
    const parsed = RuntimeMessageSchema.safeParse(raw)
    if (!parsed.success) return undefined

    let settled = false
    void (async () => {
      try {
        const result = await handler(parsed.data, sender)
        if (!settled) {
          settled = true
          sendResponse(result)
        }
      } catch (err) {
        if (!settled) {
          settled = true
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    })()

    return true
  }

  onMessage.addListener(listener)
  return () => onMessage.removeListener(listener)
}

export function getExtensionRootUnsafe(): BrowserLike {
  return getExtensionRoot()
}
