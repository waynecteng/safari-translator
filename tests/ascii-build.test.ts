import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import vm from "node:vm"
import { describe, expect, it } from "vitest"
import {
  asciiOnlyPlugin,
  assertPureAscii,
  escapeAllNonAsciiToUnicodeEscapes,
  escapeCssNonAscii,
} from "../scripts/ascii-only"
import { patchXcodeMarketingVersion, runSafariConvert } from "../scripts/safari-convert.mjs"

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

    // Uint8Array CSS assets emitted by Vite plugins must also be escaped to pure 7-bit ASCII
    const plugin = asciiOnlyPlugin()
    const bundle: Record<string, { type: "asset"; fileName: string; source: Uint8Array | string }> = {
      "style.css": {
        type: "asset",
        fileName: "style.css",
        source: new TextEncoder().encode(`.pill::before { content: "双语"; }`),
      },
    }
    const genHook =
      typeof plugin.generateBundle === "function"
        ? plugin.generateBundle
        : plugin.generateBundle?.handler
    genHook?.call({} as never, {} as never, bundle as never, false)
    const outCss =
      typeof bundle["style.css"]!.source === "string"
        ? bundle["style.css"]!.source
        : new TextDecoder().decode(bundle["style.css"]!.source)
    assertPureAscii(outCss, "Uint8Array style.css")
    expect(outCss).toContain("\\53cc ")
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

  it("preserves ViewController.swift, patches MARKETING_VERSION, and stashes userscript on same volume in safari:convert", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "st-convert-unit-"))
    const cleanDir = (dir: string): void => {
      if (!fs.existsSync(dir)) return
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) cleanDir(full)
        else fs.unlinkSync(full)
      }
      fs.rmdirSync(dir)
    }

    try {
      fs.writeFileSync(path.join(tmpRoot, "package.json"), JSON.stringify({ version: "0.1.0" }))
      fs.mkdirSync(path.join(tmpRoot, "dist/userscript"), { recursive: true })
      fs.writeFileSync(path.join(tmpRoot, "dist/manifest.json"), "{}")
      fs.writeFileSync(
        path.join(tmpRoot, "dist/userscript/safari-translator.user.js"),
        "// userscript",
      )

      const vcPath = path.join(
        tmpRoot,
        "safari-host/Safari Translator/Shared (App)/ViewController.swift",
      )
      const xcprojPath = path.join(
        tmpRoot,
        "safari-host/Safari Translator/Safari Translator.xcodeproj/project.xcproj",
      )
      fs.mkdirSync(path.dirname(vcPath), { recursive: true })
      fs.mkdirSync(path.dirname(xcprojPath), { recursive: true })

      const customSwift = "// WeakScriptMessageHandler custom fix\nclass ViewController {}\n"
      fs.writeFileSync(vcPath, customSwift, "utf8")
      fs.writeFileSync(xcprojPath, `{\n  "MARKETING_VERSION": "0.1.0"\n}\n`, "utf8")

      let userscriptVisibleDuringConvert = true
      runSafariConvert({
        rootDir: tmpRoot,
        execConverter: () => {
          userscriptVisibleDuringConvert = fs.existsSync(path.join(tmpRoot, "dist/userscript"))
          // Simulate xcrun safari-web-extension-converter --force overwriting host files with boilerplate
          fs.writeFileSync(vcPath, "// Boilerplate leak self\n", "utf8")
          fs.writeFileSync(
            xcprojPath,
            `{\n  "MARKETING_VERSION": "1.0",\n  "NEW_REF": "ok"\n}\n`,
            "utf8",
          )
        },
      })

      expect(userscriptVisibleDuringConvert).toBe(false)
      expect(
        fs.existsSync(path.join(tmpRoot, "dist/userscript/safari-translator.user.js")),
      ).toBe(true)
      expect(fs.readFileSync(vcPath, "utf8")).toBe(customSwift)
      const finalXcproj = fs.readFileSync(xcprojPath, "utf8")
      expect(finalXcproj).toContain(`"MARKETING_VERSION": "0.1.0"`)
      expect(finalXcproj).toContain(`"NEW_REF": "ok"`)
      expect(patchXcodeMarketingVersion("MARKETING_VERSION = 1.0;", "0.1.0")).toBe(
        "MARKETING_VERSION = 0.1.0;",
      )
    } finally {
      cleanDir(tmpRoot)
    }
  })
})
