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

function isPromiseBrowserRoot(root: BrowserLike): boolean {
  const g = globalThis as { browser?: BrowserLike }
  return Boolean(g.browser && root === g.browser)
}

async function callExtensionAsync<T>(
  root: BrowserLike,
  callPromise: () => Promise<T>,
  callWithCallback: (cb: (result: T) => void) => Promise<T> | void,
): Promise<T> {
  if (isPromiseBrowserRoot(root)) {
    return callPromise()
  }
  return new Promise<T>((resolve, reject) => {
    try {
      const maybePromise = callWithCallback((result) => {
        const err = root.runtime?.lastError
        if (err) reject(new Error(err.message))
        else resolve(result)
      })
      if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
        void maybePromise.then(resolve, reject)
      }
    } catch (err) {
      reject(err)
    }
  })
}

export async function storageGet(key: string): Promise<unknown> {
  const root = getExtensionRoot()
  const area = root.storage?.local
  if (!area) return undefined

  const items = await callExtensionAsync<Record<string, unknown>>(
    root,
    () => (area.get as (keys: string) => Promise<Record<string, unknown>>)(key),
    (cb) =>
      (
        area.get as (
          keys: string,
          cb: (items: Record<string, unknown>) => void,
        ) => Promise<Record<string, unknown>> | void
      )(key, cb),
  )
  return items?.[key]
}

export async function storageSet(key: string, value: unknown): Promise<void> {
  const root = getExtensionRoot()
  const area = root.storage?.local
  if (!area) return

  await callExtensionAsync<void>(
    root,
    () => (area.set as (items: Record<string, unknown>) => Promise<void>)({ [key]: value }),
    (cb) =>
      (
        area.set as (items: Record<string, unknown>, cb: () => void) => Promise<void> | void
      )({ [key]: value }, cb),
  )
}

export async function sendRuntimeMessage<T = unknown>(message: RuntimeMessage): Promise<T> {
  const root = getExtensionRoot()
  if (!root.runtime?.sendMessage) {
    throw new Error("Extension runtime messaging is unavailable")
  }

  return callExtensionAsync<T>(
    root,
    () => (root.runtime!.sendMessage as (msg: RuntimeMessage) => Promise<T>)(message),
    (cb) =>
      (
        root.runtime!.sendMessage as (
          msg: RuntimeMessage,
          cb: (res: T) => void,
        ) => Promise<T> | void
      )(message, cb),
  )
}

export async function sendTabMessage<T = unknown>(tabId: number, message: RuntimeMessage): Promise<T> {
  const root = getExtensionRoot()
  if (!root.tabs?.sendMessage) {
    throw new Error("Extension tabs messaging is unavailable")
  }

  return callExtensionAsync<T>(
    root,
    () =>
      (
        root.tabs!.sendMessage as (
          id: number,
          msg: RuntimeMessage,
          options: { frameId: number },
        ) => Promise<T>
      )(tabId, message, { frameId: 0 }),
    (cb) =>
      (
        root.tabs!.sendMessage as (
          id: number,
          msg: RuntimeMessage,
          options: { frameId: number },
          cb: (res: T) => void,
        ) => Promise<T> | void
      )(tabId, message, { frameId: 0 }, cb),
  )
}

export async function injectTabContentScript(tabId: number): Promise<void> {
  const root = getExtensionRoot()

  if (root.tabs?.executeScript) {
    const runMv2 = async (
      fn:
        | ((
            id: number,
            details: chrome.tabs.InjectDetails,
            cb?: (res?: unknown) => void,
          ) => Promise<unknown> | void)
        | undefined,
      file: string,
    ): Promise<void> => {
      if (!fn) return
      await callExtensionAsync<unknown>(
        root,
        () => fn.call(root.tabs, tabId, { file }) as Promise<unknown>,
        (cb) => fn.call(root.tabs, tabId, { file }, cb),
      )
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

  const tabs = await callExtensionAsync<chrome.tabs.Tab[]>(
    root,
    () =>
      (root.tabs!.query as (q: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>)({
        active: true,
        currentWindow: true,
      }),
    (cb) =>
      (
        root.tabs!.query as (
          q: chrome.tabs.QueryInfo,
          cb: (tabs: chrome.tabs.Tab[]) => void,
        ) => Promise<chrome.tabs.Tab[]> | void
      )({ active: true, currentWindow: true }, cb),
  )
  return tabs?.[0]
}

export function addStorageChangeListener(
  key: string,
  onChange: (newValue: unknown) => void,
): () => void {
  const root = getExtensionRoot()
  const onChanged = root.storage?.onChanged
  if (!onChanged) return () => {}

  const listener = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ): void => {
    if (areaName !== "local" || !(key in changes)) return
    onChange(changes[key]?.newValue)
  }

  onChanged.addListener(listener)
  return () => onChanged.removeListener(listener)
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
