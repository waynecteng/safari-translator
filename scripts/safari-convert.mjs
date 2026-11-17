import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const DEFAULT_ROOT_DIR = path.resolve(import.meta.dirname, "..")

const MANAGED_VERBATIM_HOST_FILES = [
  "Safari Translator/Shared (App)/ViewController.swift",
  "Safari Translator/Shared (Extension)/SafariWebExtensionHandler.swift",
]

export function patchXcodeMarketingVersion(content, version) {
  return content
    .replace(/"MARKETING_VERSION":\s*"[^"]*"/g, `"MARKETING_VERSION": "${version}"`)
    .replace(/MARKETING_VERSION\s*=\s*[^;]+;/g, `MARKETING_VERSION = ${version};`)
}

function removeDirectoryRecursive(dirPath) {
  if (!fs.existsSync(dirPath)) return
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      removeDirectoryRecursive(full)
    } else {
      fs.unlinkSync(full)
    }
  }
  fs.rmdirSync(dirPath)
}

function moveDirectorySafe(src, dst) {
  try {
    fs.renameSync(src, dst)
  } catch (err) {
    if (!err || typeof err !== "object" || err.code !== "EXDEV") {
      throw err
    }
    fs.cpSync(src, dst, { recursive: true })
    removeDirectoryRecursive(src)
  }
}

export function runSafariConvert(options = {}) {
  const rootDir = options.rootDir ?? DEFAULT_ROOT_DIR
  const distDir = path.join(rootDir, "dist")
  const userscriptDir = path.join(distDir, "userscript")
  const safariHostDir = path.join(rootDir, "safari-host")

  if (!fs.existsSync(path.join(distDir, "manifest.json"))) {
    throw new Error("Missing dist/manifest.json. Run `npm run build` before `npm run safari:convert`.")
  }

  const pkgJsonPath = path.join(rootDir, "package.json")
  const pkgVersion = fs.existsSync(pkgJsonPath)
    ? String(JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")).version || "0.1.0")
    : "0.1.0"

  // Snapshot repo-maintained Swift sources & Xcode project metadata before `--force` runs so
  // converter boilerplate regeneration never wipes WeakScriptMessageHandler or MARKETING_VERSION.
  const verbatimSnapshots = new Map()
  for (const rel of MANAGED_VERBATIM_HOST_FILES) {
    const full = path.join(safariHostDir, rel)
    if (fs.existsSync(full)) {
      verbatimSnapshots.set(full, fs.readFileSync(full))
    }
  }

  const projectFiles = [
    path.join(safariHostDir, "Safari Translator/Safari Translator.xcodeproj/project.xcproj"),
    path.join(safariHostDir, "Safari Translator/Safari Translator.xcodeproj/project.pbxproj"),
  ]
  const projectSnapshots = new Map()
  for (const projPath of projectFiles) {
    if (fs.existsSync(projPath)) {
      projectSnapshots.set(projPath, fs.readFileSync(projPath, "utf8"))
    }
  }

  // Stash dist/userscript inside the same parent directory (same filesystem volume as dist/)
  // so standalone Userscript artifacts are excluded from .appex without cross-device EXDEV errors.
  let stashParent = null
  let stashedUserscriptDir = null
  let stashed = false
  let conversionSucceeded = false

  const invokeConverter =
    options.execConverter ??
    ((args) => {
      execFileSync("xcrun", args, { stdio: "inherit" })
    })

  try {
    if (fs.existsSync(userscriptDir)) {
      stashParent = fs.mkdtempSync(path.join(rootDir, ".st-userscript-stash-"))
      stashedUserscriptDir = path.join(stashParent, "userscript")
      moveDirectorySafe(userscriptDir, stashedUserscriptDir)
      stashed = true
    }

    invokeConverter([
      "safari-web-extension-converter",
      "--project-location",
      safariHostDir,
      "--app-name",
      "Safari Translator",
      "--bundle-identifier",
      "com.hi5a2.safari-translator",
      "--no-open",
      "--no-prompt",
      "--force",
      distDir,
    ])
    conversionSucceeded = true
  } finally {
    for (const [fullPath, originalBytes] of verbatimSnapshots) {
      fs.mkdirSync(path.dirname(fullPath), { recursive: true })
      fs.writeFileSync(fullPath, originalBytes)
    }

    if (conversionSucceeded) {
      for (const projPath of projectFiles) {
        if (fs.existsSync(projPath)) {
          const current = fs.readFileSync(projPath, "utf8")
          fs.writeFileSync(projPath, patchXcodeMarketingVersion(current, pkgVersion), "utf8")
        }
      }
    } else {
      for (const [projPath, originalText] of projectSnapshots) {
        fs.mkdirSync(path.dirname(projPath), { recursive: true })
        fs.writeFileSync(projPath, originalText, "utf8")
      }
    }

    if (stashed && stashedUserscriptDir && fs.existsSync(stashedUserscriptDir)) {
      moveDirectorySafe(stashedUserscriptDir, userscriptDir)
    }
    if (stashParent) {
      try {
        removeDirectoryRecursive(stashParent)
      } catch {
        // Ignore already-cleaned temp directory
      }
    }
  }
}

const isCliEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)
if (isCliEntry) {
  runSafariConvert()
}
