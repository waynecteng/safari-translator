export interface GmBridge {
  getValue?: (key: string, defaultValue?: unknown) => Promise<unknown>
  setValue?: (key: string, value: unknown) => Promise<void>
  addStyle?: (css: string) => Promise<unknown>
  xmlHttpRequest?: GmXmlHttpRequestFn
  registerMenuCommand?: (caption: string, onClick: () => void) => void
}

function readLexical<T>(getter: () => T | undefined): T | undefined {
  try {
    return getter()
  } catch {
    return undefined
  }
}

function readGlobalProp<K extends string>(key: K): unknown {
  return Reflect.get(globalThis, key)
}

/**
 * Resolves Greasemonkey / Userscripts APIs from lexical scope first (required by
 * quoid/userscripts, which injects APIs as Function parameters rather than window globals),
 * falling back to globalThis for Tampermonkey/test harnesses.
 */
export function resolveGmBridge(): GmBridge {
  const lexicalGm = readLexical(() => (typeof GM !== "undefined" ? GM : undefined))
  const globalGm = readGlobalProp("GM") as UserscriptGmObject | undefined
  const gmObj = lexicalGm ?? globalGm

  const lexicalXhr = readLexical(() =>
    typeof GM_xmlhttpRequest !== "undefined" ? GM_xmlhttpRequest : undefined,
  )
  const globalXhr = readGlobalProp("GM_xmlhttpRequest") as GmXmlHttpRequestFn | undefined
  const gmXhr = gmObj?.xmlHttpRequest
  const boundGmXhr: GmXmlHttpRequestFn | undefined =
    typeof gmXhr === "function" ? (details) => gmXhr.call(gmObj, details) : undefined
  const xhrFn = boundGmXhr ?? lexicalXhr ?? globalXhr

  const lexicalGet = readLexical(() => (typeof GM_getValue !== "undefined" ? GM_getValue : undefined))
  const globalGet = readGlobalProp("GM_getValue") as typeof GM_getValue
  const legacyGet = lexicalGet ?? globalGet

  const lexicalSet = readLexical(() => (typeof GM_setValue !== "undefined" ? GM_setValue : undefined))
  const globalSet = readGlobalProp("GM_setValue") as typeof GM_setValue
  const legacySet = lexicalSet ?? globalSet

  const lexicalAddStyle = readLexical(() =>
    typeof GM_addStyle !== "undefined" ? GM_addStyle : undefined,
  )
  const globalAddStyle = readGlobalProp("GM_addStyle") as typeof GM_addStyle
  const legacyAddStyle = lexicalAddStyle ?? globalAddStyle

  const lexicalMenu = readLexical(() =>
    typeof GM_registerMenuCommand !== "undefined" ? GM_registerMenuCommand : undefined,
  )
  const globalMenu = readGlobalProp("GM_registerMenuCommand") as typeof GM_registerMenuCommand
  const menuFn = lexicalMenu ?? globalMenu

  const bridge: GmBridge = {}

  const gmGet = gmObj?.getValue
  if (typeof gmGet === "function") {
    bridge.getValue = (key, def) => Promise.resolve(gmGet.call(gmObj, key, def))
  } else if (typeof legacyGet === "function") {
    bridge.getValue = (key, def) => Promise.resolve(legacyGet(key, def))
  }

  const gmSet = gmObj?.setValue
  if (typeof gmSet === "function") {
    bridge.setValue = (key, value) => Promise.resolve(gmSet.call(gmObj, key, value))
  } else if (typeof legacySet === "function") {
    bridge.setValue = (key, value) => Promise.resolve(legacySet(key, value))
  }

  const gmAddStyle = gmObj?.addStyle
  if (typeof gmAddStyle === "function") {
    bridge.addStyle = (css) => Promise.resolve(gmAddStyle.call(gmObj, css))
  } else if (typeof legacyAddStyle === "function") {
    bridge.addStyle = (css) => Promise.resolve(legacyAddStyle(css))
  }

  if (typeof xhrFn === "function") {
    bridge.xmlHttpRequest = xhrFn
  }

  if (typeof menuFn === "function") {
    bridge.registerMenuCommand = (caption, onClick) => {
      try {
        menuFn(caption, onClick)
      } catch {
        // Ignore unsupported hosts
      }
    }
  }

  return bridge
}

const INJECTED_STYLE_ATTR = "data-st-userscript-content-css"

/**
 * Injects translation wrapper CSS once, preferring `GM.addStyle` (browser.tabs.insertCSS
 * in Userscripts, which bypasses page CSP `style-src`) and falling back to a `<style>` tag.
 */
export async function injectPageContentCss(cssText: string, gm: GmBridge): Promise<void> {
  if (!cssText.trim()) return

  if (gm.addStyle) {
    try {
      await gm.addStyle(cssText)
      return
    } catch {
      // Fall back to DOM style element if extension insertCSS rejects
    }
  }

  if (typeof document === "undefined") return
  const existing = document.querySelector(`style[${INJECTED_STYLE_ATTR}="true"]`)
  if (existing) {
    existing.textContent = cssText
    return
  }
  const styleEl = document.createElement("style")
  styleEl.setAttribute(INJECTED_STYLE_ATTR, "true")
  styleEl.textContent = cssText
  ;(document.head ?? document.documentElement)?.appendChild(styleEl)
}
