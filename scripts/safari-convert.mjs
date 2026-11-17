import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const ROOT_DIR = path.resolve(import.meta.dirname, "..")
const DIST_DIR = path.join(ROOT_DIR, "dist")
const USERSCRIPT_DIR = path.join(DIST_DIR, "userscript")

if (!fs.existsSync(path.join(DIST_DIR, "manifest.json"))) {
  throw new Error("Missing dist/manifest.json. Run `npm run build` before `npm run safari:convert`.")
}

// Temporarily relocate dist/userscript outside dist/ during Xcode conversion so the standalone
// Userscript bundle is never packaged inside the Safari Web Extension .appex resources.
const stashParent = fs.mkdtempSync(path.join(os.tmpdir(), "st-userscript-stash-"))
const stashedUserscriptDir = path.join(stashParent, "userscript")
let stashed = false

try {
  if (fs.existsSync(USERSCRIPT_DIR)) {
    fs.renameSync(USERSCRIPT_DIR, stashedUserscriptDir)
    stashed = true
  }

  execFileSync(
    "xcrun",
    [
      "safari-web-extension-converter",
      "--project-location",
      path.join(ROOT_DIR, "safari-host"),
      "--app-name",
      "Safari Translator",
      "--bundle-identifier",
      "com.hi5a2.safari-translator",
      "--no-open",
      "--no-prompt",
      "--force",
      DIST_DIR,
    ],
    { stdio: "inherit" },
  )
} finally {
  if (stashed && fs.existsSync(stashedUserscriptDir)) {
    fs.renameSync(stashedUserscriptDir, USERSCRIPT_DIR)
  }
  try {
    fs.rmdirSync(stashParent)
  } catch {
    // Temp directory already cleaned or non-empty
  }
}
