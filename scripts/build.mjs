import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import preact from "@preact/preset-vite"
import { build } from "vite"
import { asciiOnlyPlugin, assertPureAscii } from "./ascii-only.ts"

const ROOT_DIR = path.resolve(import.meta.dirname, "..")
const DIST_DIR = path.join(ROOT_DIR, "dist")
const SRC_DIR = path.join(ROOT_DIR, "src")

const ALIAS = {
  "@": SRC_DIR,
}

async function runBuild() {
  // Pass 1: UI HTML pages (popup + options) and public/ static files (manifest, icons)
  await build({
    configFile: false,
    root: SRC_DIR,
    base: "./",
    publicDir: path.join(ROOT_DIR, "public"),
    resolve: { alias: ALIAS },
    plugins: [preact(), asciiOnlyPlugin()],
    build: {
      outDir: DIST_DIR,
      emptyOutDir: true,
      minify: "esbuild",
      rollupOptions: {
        input: {
          popup: path.join(SRC_DIR, "popup/index.html"),
          options: path.join(SRC_DIR, "options/index.html"),
        },
      },
    },
  })

  // Pass 2: Content script as self-contained classic IIFE + content.css
  await build({
    configFile: false,
    root: ROOT_DIR,
    publicDir: false,
    resolve: { alias: ALIAS },
    plugins: [asciiOnlyPlugin()],
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
    },
    build: {
      outDir: DIST_DIR,
      emptyOutDir: false,
      minify: "esbuild",
      cssCodeSplit: false,
      lib: {
        entry: path.join(SRC_DIR, "content/index.ts"),
        name: "SafariTranslatorContent",
        formats: ["iife"],
        fileName: () => "content.js",
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
          assetFileNames: (assetInfo) =>
            assetInfo.name?.endsWith(".css") ? "content.css" : "assets/[name][extname]",
        },
      },
    },
  })

  // Pass 3: Background script as self-contained classic IIFE
  await build({
    configFile: false,
    root: ROOT_DIR,
    publicDir: false,
    resolve: { alias: ALIAS },
    plugins: [asciiOnlyPlugin()],
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
    },
    build: {
      outDir: DIST_DIR,
      emptyOutDir: false,
      minify: "esbuild",
      lib: {
        entry: path.join(SRC_DIR, "background/index.ts"),
        name: "SafariTranslatorBackground",
        formats: ["iife"],
        fileName: () => "background.js",
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  })

  verifyDistArtifacts()
}

function walkFiles(dir) {
  const results = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkFiles(full))
    } else {
      results.push(full)
    }
  }
  return results
}

function verifyDistArtifacts() {
  const allFiles = walkFiles(DIST_DIR)
  let totalBytes = 0

  for (const file of allFiles) {
    const stat = fs.statSync(file)
    totalBytes += stat.size
    if (file.endsWith(".js")) {
      const code = fs.readFileSync(file, "utf8")
      assertPureAscii(code, path.relative(DIST_DIR, file))
      if (file === path.join(DIST_DIR, "content.js") || file === path.join(DIST_DIR, "background.js")) {
        // Prove WebKit MV2 classic-script syntax parses without ESM import/export or Code=7 errors
        new vm.Script(code, { filename: path.basename(file) })
      }
    }
    if (file.endsWith(".html")) {
      const html = fs.readFileSync(file, "utf8")
      for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
        const ref = match[1]
        if (!ref || ref.startsWith("http")) continue
        const resolved = path.resolve(path.dirname(file), ref)
        if (!fs.existsSync(resolved)) {
          throw new Error(`Broken HTML reference ${ref} in ${path.relative(DIST_DIR, file)}`)
        }
      }
    }
  }

  const manifestPath = path.join(DIST_DIR, "manifest.json")
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  const requiredFiles = [
    ...Object.values(manifest.icons ?? {}),
    ...Object.values(manifest.browser_action?.default_icon ?? {}),
    manifest.browser_action?.default_popup,
    manifest.options_ui?.page,
    ...(manifest.background?.scripts ?? []),
    ...(manifest.content_scripts ?? []).flatMap((cs) => [
      ...(cs.js ?? []),
      ...(cs.css ?? []),
    ]),
  ].filter(Boolean)

  for (const rel of requiredFiles) {
    const full = path.join(DIST_DIR, rel)
    if (!fs.existsSync(full)) {
      throw new Error(`Manifest references missing file: ${rel}`)
    }
  }

  const contentBytes = fs.statSync(path.join(DIST_DIR, "content.js")).size
  const bgBytes = fs.statSync(path.join(DIST_DIR, "background.js")).size
  console.log(
    `Build verified: total=${totalBytes}B (${allFiles.length} files), content.js=${contentBytes}B, background.js=${bgBytes}B, ASCII=OK`,
  )
}

runBuild().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
