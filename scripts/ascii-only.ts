import type { Plugin } from "vite"

interface EmittedAssetOrChunk {
  type: "chunk" | "asset"
  fileName: string
  code?: string
  source?: string | Uint8Array
}

const NON_ASCII_RE = /[^\x00-\x7f]/gu

/**
 * Escapes every non-ASCII code point in emitted JavaScript bundles to `\uXXXX`
 * (or UTF-16 surrogate escapes) so Safari MV2 background/content parsers never
 * break when decoding UTF-8 scripts under a non-UTF-8 system locale (Code=7).
 */
export function escapeAllNonAsciiToUnicodeEscapes(code: string): string {
  return code.replace(NON_ASCII_RE, (char) => {
    const units: string[] = []
    for (let i = 0; i < char.length; i += 1) {
      units.push(`\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`)
    }
    return units.join("")
  })
}

export function escapeCssNonAscii(css: string): string {
  return css.replace(NON_ASCII_RE, (char) => {
    const cp = char.codePointAt(0) ?? 0
    return `\\${cp.toString(16)} `
  })
}

export function assertPureAscii(code: string, label: string): void {
  for (let i = 0; i < code.length; i += 1) {
    const codeUnit = code.charCodeAt(i)
    if (codeUnit > 0x7f) {
      throw new Error(
        `Non-ASCII code unit 0x${codeUnit.toString(16)} found in ${label} at offset ${i}`,
      )
    }
  }
}

export function asciiOnlyPlugin(): Plugin {
  return {
    name: "safari-translator:ascii-only",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle as Record<string, EmittedAssetOrChunk>)) {
        if (output.type === "chunk" && typeof output.code === "string") {
          const escaped = escapeAllNonAsciiToUnicodeEscapes(output.code)
          assertPureAscii(escaped, output.fileName)
          output.code = escaped
        } else if (
          output.type === "asset" &&
          output.fileName.endsWith(".css") &&
          (typeof output.source === "string" || output.source instanceof Uint8Array)
        ) {
          const rawCss =
            typeof output.source === "string"
              ? output.source
              : new TextDecoder("utf-8").decode(output.source)
          const escapedCss = escapeCssNonAscii(rawCss)
          assertPureAscii(escapedCss, output.fileName)
          output.source = escapedCss
        }
      }
    },
  }
}
