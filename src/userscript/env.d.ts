declare module "*.css?raw" {
  const css: string
  export default css
}

interface ImportMeta {
  readonly env?: {
    readonly MODE?: string
  }
}

interface GmXhrProgress {
  lengthComputable?: boolean
  loaded?: number
  total?: number
}

interface GmXhrResponse {
  status: number
  statusText: string
  responseText: string
  response?: unknown
  responseHeaders?: string
  responseURL?: string
}

interface GmXhrDetails {
  method?: string
  url: string
  headers?: Record<string, string>
  data?: string
  timeout?: number
  responseType?: string
  onload?: (res: GmXhrResponse) => void
  onerror?: (res: Partial<GmXhrResponse>) => void
  ontimeout?: (res: Partial<GmXhrResponse>) => void
  onabort?: (res: Partial<GmXhrResponse>) => void
  onprogress?: (ev: GmXhrProgress) => void
}

interface GmXhrControl {
  abort?: () => void
  then?: (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) => unknown
  catch?: (onRejected?: (reason: unknown) => unknown) => unknown
}

type GmXmlHttpRequestFn = (details: GmXhrDetails) => GmXhrControl

interface UserscriptGmObject {
  getValue?: (key: string, defaultValue?: unknown) => Promise<unknown>
  setValue?: (key: string, value: unknown) => Promise<void>
  addStyle?: (css: string) => Promise<unknown> | unknown
  xmlHttpRequest?: GmXmlHttpRequestFn
}

declare const GM: UserscriptGmObject | undefined
declare const GM_xmlhttpRequest: GmXmlHttpRequestFn | undefined
declare const GM_getValue: ((key: string, defaultValue?: unknown) => unknown) | undefined
declare const GM_setValue: ((key: string, value: unknown) => void) | undefined
declare const GM_addStyle: ((css: string) => unknown) | undefined
declare const GM_registerMenuCommand: ((caption: string, onClick: () => void) => unknown) | undefined
