import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import { describe, expect, it } from "vitest"
import {
  assertPureAscii,
  escapeAllNonAsciiToUnicodeEscapes,
  escapeCssNonAscii,
} from "../scripts/ascii-only"

describe("Safari MV2 ASCII build safeguard", () => {
  it("escapes BMP and astral Unicode characters into valid pure-ASCII JS", () => {
    const sample = `const msg = "中文提示 ✅ 与 ￼ 哨兵";`
    const escaped = escapeAllNonAsciiToUnicodeEscapes(sample)

    assertPureAscii(escaped, "sample")
    expect(escaped).not.toContain("中文")
    expect(escaped).toContain("\\u4e2d\\u6587")

    const fn = new Function(`${escaped} return msg;`)
    expect(fn()).toBe("中文提示 ✅ 与 ￼ 哨兵")

    const cssEscaped = escapeCssNonAscii(`.badge::after { content: "译"; }`)
    assertPureAscii(cssEscaped, "sample.css")
    expect(cssEscaped).toContain("\\8bd1 ")
  })

  it("verifies built dist scripts and stylesheets exist, are pure ASCII, and parse cleanly", () => {
    const distDir = path.resolve(import.meta.dirname, "../dist")
    expect(fs.existsSync(distDir)).toBe(true)

    for (const rel of [
      "content.js",
      "background.js",
      "userscript/safari-translator.user.js",
    ]) {
      const full = path.join(distDir, rel)
      expect(fs.existsSync(full)).toBe(true)
      const code = fs.readFileSync(full, "utf8")
      assertPureAscii(code, rel)
      expect(() => new vm.Script(code, { filename: rel })).not.toThrow()
    }

    for (const cssRel of ["content.css"]) {
      const fullCss = path.join(distDir, cssRel)
      expect(fs.existsSync(fullCss)).toBe(true)
      assertPureAscii(fs.readFileSync(fullCss, "utf8"), cssRel)
    }

    const userscriptCode = fs.readFileSync(
      path.join(distDir, "userscript/safari-translator.user.js"),
      "utf8",
    )
    expect(userscriptCode.startsWith("// ==UserScript==\n")).toBe(true)
    expect(userscriptCode).toContain("// @inject-into        content")
    expect(userscriptCode).toContain("// @noframes")
    expect(userscriptCode).toContain("// @grant              GM.xmlHttpRequest")
    expect(userscriptCode).toContain("// @grant              GM_addStyle")
    expect(userscriptCode).toContain("// ==/UserScript==")
  })
})
