export type ProxyFetchErrorKind = "aborted" | "timeout" | "http" | "network"

export class ProxyFetchError extends Error {
  constructor(
    public readonly kind: ProxyFetchErrorKind,
    message: string,
    public readonly statusCode?: number,
    public readonly retryable = false,
  ) {
    super(message)
    this.name = "ProxyFetchError"
  }
}

export interface ProxyFetchOptions {
  method?: "GET" | "POST" | undefined
  headers?: Record<string, string> | undefined
  body?: string | undefined
  timeoutMs?: number | undefined
  signal?: AbortSignal | undefined
}

export type ProxyJsonTransport = (
  url: string,
  options: ProxyFetchOptions,
) => Promise<unknown>

/** Creates a structured HTTP ProxyFetchError with consistent retryable status classification. */
export function buildHttpProxyError(
  status: number,
  statusText: string,
  errorBody: string,
): ProxyFetchError {
  const retryable = status === 429 || status >= 500
  return new ProxyFetchError(
    "http",
    `HTTP ${status} ${statusText}${errorBody ? `: ${errorBody.slice(0, 300)}` : ""}`,
    status,
    retryable,
  )
}

async function defaultFetchProxyJson(
  url: string,
  options: ProxyFetchOptions,
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? 30_000
  const controller = new AbortController()
  let timedOut = false

  const onParentAbort = () => controller.abort(options.signal?.reason)
  if (options.signal) {
    if (options.signal.aborted) {
      throw new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false)
    }
    options.signal.addEventListener("abort", onParentAbort, { once: true })
  }

  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`))
  }, timeoutMs)

  try {
    const requestInit: RequestInit = {
      method: options.method ?? "POST",
      signal: controller.signal,
    }
    if (options.headers !== undefined) requestInit.headers = options.headers
    if (options.body !== undefined) requestInit.body = options.body

    const response = await fetch(url, requestInit).catch((err: unknown) => {
      if (timedOut) {
        throw new ProxyFetchError("timeout", `Request timed out after ${timeoutMs}ms`, undefined, true)
      }
      if (options.signal?.aborted) {
        throw new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false)
      }
      const detail = err instanceof Error ? err.message : String(err)
      throw new ProxyFetchError("network", `Network error: ${detail}`, undefined, true)
    })

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "")
      throw buildHttpProxyError(response.status, response.statusText, errorBody)
    }

    return await response.json()
  } finally {
    clearTimeout(timer)
    if (options.signal) {
      options.signal.removeEventListener("abort", onParentAbort)
    }
  }
}

let activeTransport: ProxyJsonTransport = defaultFetchProxyJson

/** Replaces the JSON request transport (e.g. GM.xmlHttpRequest in userscript builds); pass null to restore default fetch. */
export function setProxyJsonTransport(transport: ProxyJsonTransport | null): void {
  activeTransport = transport ?? defaultFetchProxyJson
}

export async function proxyFetchJson(
  url: string,
  options: ProxyFetchOptions,
): Promise<unknown> {
  return activeTransport(url, options)
}
