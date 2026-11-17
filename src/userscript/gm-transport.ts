import {
  buildHttpProxyError,
  ProxyFetchError,
  setProxyJsonTransport,
  type ProxyFetchOptions,
  type ProxyJsonTransport,
} from "@/background/proxy-fetch"

function extractResponseText(response: GmXhrResponse): string {
  if (typeof response.responseText === "string") {
    return response.responseText
  }
  if (typeof response.response === "string") {
    return response.response
  }
  return ""
}

/**
 * Builds a `ProxyJsonTransport` backed by `GM.xmlHttpRequest` / `GM_xmlhttpRequest`
 * so Google and OpenAI/Ollama requests run in the userscript extension background context.
 */
export function createGmJsonTransport(xhrFn: GmXmlHttpRequestFn): ProxyJsonTransport {
  return (url: string, options: ProxyFetchOptions): Promise<unknown> => {
    if (options.signal?.aborted) {
      return Promise.reject(
        new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false),
      )
    }

    const timeoutMs = options.timeoutMs ?? 30_000

    return new Promise<unknown>((resolve, reject) => {
      let settled = false
      let control: GmXhrControl | undefined

      const cleanup = () => {
        clearTimeout(fallbackTimer)
        options.signal?.removeEventListener("abort", onParentAbort)
      }

      const fail = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }

      const succeed = (value: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }

      const onParentAbort = () => {
        try {
          control?.abort?.()
        } catch {
          // Ignore abort errors on already-finished handles
        }
        fail(new ProxyFetchError("aborted", "Translation request was cancelled", undefined, false))
      }

      options.signal?.addEventListener("abort", onParentAbort, { once: true })

      const fallbackTimer = setTimeout(() => {
        try {
          control?.abort?.()
        } catch {
          // Ignore abort errors
        }
        fail(
          new ProxyFetchError(
            "timeout",
            `Request timed out after ${timeoutMs}ms`,
            undefined,
            true,
          ),
        )
      }, timeoutMs + 500)

      const details: GmXhrDetails = {
        method: options.method ?? "POST",
        url,
        timeout: timeoutMs,
        responseType: "text",
        onload: (response) => {
          const status = typeof response.status === "number" ? response.status : 0
          const bodyText = extractResponseText(response)
          if (status === 0) {
            fail(new ProxyFetchError("network", "Network error: HTTP status 0", undefined, true))
            return
          }
          if (status < 200 || status >= 300) {
            fail(buildHttpProxyError(status, response.statusText ?? "", bodyText))
            return
          }
          try {
            succeed(JSON.parse(bodyText))
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err)
            fail(
              new ProxyFetchError(
                "network",
                `Invalid JSON response (${detail})`,
                status,
                false,
              ),
            )
          }
        },
        onerror: (response) => {
          if (options.signal?.aborted) {
            fail(
              new ProxyFetchError(
                "aborted",
                "Translation request was cancelled",
                undefined,
                false,
              ),
            )
            return
          }
          const detail = response.statusText || "GM_xmlhttpRequest failed"
          fail(new ProxyFetchError("network", `Network error: ${detail}`, undefined, true))
        },
        ontimeout: () => {
          fail(
            new ProxyFetchError(
              "timeout",
              `Request timed out after ${timeoutMs}ms`,
              undefined,
              true,
            ),
          )
        },
        onabort: () => {
          fail(
            new ProxyFetchError(
              "aborted",
              "Translation request was cancelled",
              undefined,
              false,
            ),
          )
        },
      }

      if (options.headers !== undefined) {
        details.headers = options.headers
      }
      if (options.body !== undefined) {
        details.data = options.body
      }

      try {
        control = xhrFn(details)
        // Userscripts `GM.xmlHttpRequest` returns an augmented Promise: attach noop catch to avoid unhandled rejection duplicates
        if (control && typeof control.catch === "function") {
          control.catch((err) => {
            if (!settled) {
              const detail = err instanceof Error ? err.message : String(err)
              fail(new ProxyFetchError("network", `Network error: ${detail}`, undefined, true))
            }
          })
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        fail(new ProxyFetchError("network", `Network error: ${detail}`, undefined, true))
      }
    })
  }
}

/** Installs the GM transport globally inside the userscript bundle when available. */
export function installGmTransport(gm: { xmlHttpRequest?: GmXmlHttpRequestFn }): boolean {
  if (!gm.xmlHttpRequest) {
    setProxyJsonTransport(null)
    return false
  }
  setProxyJsonTransport(createGmJsonTransport(gm.xmlHttpRequest))
  return true
}
