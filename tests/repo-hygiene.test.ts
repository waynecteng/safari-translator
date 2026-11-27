import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

const REPO_ROOT = path.resolve(import.meta.dirname, "..")

const SKIPPED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "DerivedData",
  "xcuserdata",
])

const SKIPPED_FILES = new Set(["package-lock.json"])

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".ico",
  ".icns",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".pdf",
  ".zip",
  ".gz",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
])

interface LeakRule {
  readonly id: string
  readonly pattern: RegExp
}

interface LeakFinding {
  readonly file: string
  readonly line: number
  readonly rule: string
  readonly excerpt: string
}

const LEAK_RULES: readonly LeakRule[] = [
  {
    id: "private-key-header",
    pattern: /BEGIN [A-Z0-9 ]*PRIVATE KEY/,
  },
  {
    id: "google-api-key",
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/,
  },
  {
    id: "openai-or-anthropic-key",
    pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    id: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  },
  {
    id: "notion-token",
    pattern: /\b(?:ntn|secret)_[A-Za-z0-9]{20,}\b/,
  },
  {
    id: "aws-access-key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    id: "telegram-bot-token",
    pattern: /(?<![0-9])\d{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])/,
  },
  {
    id: "slack-token",
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  },
  {
    id: "macos-home-path",
    pattern: /(?<![A-Za-z0-9_])\/Users\/[A-Za-z0-9._-]+\//,
  },
  {
    id: "linux-home-path",
    pattern: /(?<![A-Za-z0-9_])\/home\/[A-Za-z0-9._-]+\//,
  },
  {
    id: "windows-home-path",
    pattern: /(?<![A-Za-z0-9_])[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/,
  },
]

function isAllowedKnownPublicClientKey(
  relPath: string,
  fullContent: string,
  lineText: string,
  ruleId: string,
): boolean {
  if (ruleId !== "google-api-key") return false
  if (relPath !== "src/background/engines/google.ts") return false
  if (!fullContent.includes('GOOGLE_TRANSLATE_CLIENT = "wt_lib"')) return false
  return /^\s*const\s+GOOGLE_TRANSLATE_API_KEY\s*=\s*"AIza[0-9A-Za-z_-]{30,}"\s*$/.test(lineText)
}

function findSensitiveLeaks(relPath: string, content: string): LeakFinding[] {
  const findings: LeakFinding[] = []
  const lines = content.split(/\r?\n/)

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i] ?? ""
    for (const rule of LEAK_RULES) {
      const match = rule.pattern.exec(lineText)
      if (!match) continue
      if (isAllowedKnownPublicClientKey(relPath, content, lineText, rule.id)) {
        continue
      }
      findings.push({
        file: relPath,
        line: i + 1,
        rule: rule.id,
        excerpt: match[0].slice(0, 24),
      })
    }
  }

  return findings
}

function collectRepoTextFiles(rootDir: string): string[] {
  const files: string[] = []

  const walk = (currentDir: string): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name) || entry.name.startsWith(".st-userscript-stash-")) {
          continue
        }
        walk(path.join(currentDir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      if (SKIPPED_FILES.has(entry.name)) continue
      const ext = path.extname(entry.name).toLowerCase()
      if (BINARY_EXTENSIONS.has(ext)) continue
      files.push(path.join(currentDir, entry.name))
    }
  }

  walk(rootDir)
  files.sort()
  return files
}

describe("Public repository leak guard", () => {
  it("contains no private key headers, leaked API tokens, or hardcoded local home paths", () => {
    const files = collectRepoTextFiles(REPO_ROOT)
    expect(files.length).toBeGreaterThan(20)

    const findings: LeakFinding[] = []
    for (const fullPath of files) {
      const relPath = path.relative(REPO_ROOT, fullPath).split(path.sep).join("/")
      const content = fs.readFileSync(fullPath, "utf8")
      findings.push(...findSensitiveLeaks(relPath, content))
    }

    expect(findings).toEqual([])
  })

  it("flags synthetic secrets and local home paths while exempting only the known wt_lib public client key", () => {
    const fakeKeyHeader = `-----${"BEGIN"} RSA ${"PRIVATE KEY"}-----`
    const fakeGoogleKey = `const k = "${"AIza"}Sy${"0123456789abcdef0123456789abcdef0"}"`
    const fakeOpenAiKey = `const token = "${"sk-proj-"}${"a1b2c3d4e5f6g7h8i9j0k1l2"}"`
    const fakeGitHubToken = `const gh = "${"ghp_"}${"AbCdEf0123456789AbCdEf012345"}"`
    const fakeMacPath = `const p = "${"/Us"}ers/example/workspace/file.ts"`
    const fakeLinuxPath = `const p = "${"/ho"}me/example/workspace/file.ts"`

    expect(findSensitiveLeaks("src/sample.ts", fakeKeyHeader).map((f) => f.rule)).toEqual([
      "private-key-header",
    ])
    expect(findSensitiveLeaks("src/sample.ts", fakeGoogleKey).map((f) => f.rule)).toEqual([
      "google-api-key",
    ])
    expect(findSensitiveLeaks("src/sample.ts", fakeOpenAiKey).map((f) => f.rule)).toEqual([
      "openai-or-anthropic-key",
    ])
    expect(findSensitiveLeaks("src/sample.ts", fakeGitHubToken).map((f) => f.rule)).toEqual([
      "github-token",
    ])
    expect(findSensitiveLeaks("src/sample.ts", fakeMacPath).map((f) => f.rule)).toEqual([
      "macos-home-path",
    ])
    expect(findSensitiveLeaks("src/sample.ts", fakeLinuxPath).map((f) => f.rule)).toEqual([
      "linux-home-path",
    ])

    const allowedGoogleFixture = [
      `const GOOGLE_TRANSLATE_API_KEY = "${"AIza"}Sy${"0123456789abcdef0123456789abcdef0"}"`,
      'const GOOGLE_TRANSLATE_CLIENT = "wt_lib"',
    ].join("\n")
    expect(findSensitiveLeaks("src/background/engines/google.ts", allowedGoogleFixture)).toEqual([])

    const leakedExtraKeyInGoogle = [
      allowedGoogleFixture,
      `const PERSONAL_KEY = "${"AIza"}Sy${"zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"}"`,
    ].join("\n")
    expect(
      findSensitiveLeaks("src/background/engines/google.ts", leakedExtraKeyInGoogle).map(
        (f) => f.rule,
      ),
    ).toEqual(["google-api-key"])
  })
})
