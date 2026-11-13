# ADR-0001: Safari MV2 Target with Single-File IIFE & Full-ASCII Escaping

Status: accepted

## Context
Safari runs Web Extensions via WebKit with two sharp runtime quirks observed in prior work: (1) auto-generated MV2 background pages lack an explicit charset header and decode UTF-8 bundles using the host OS locale encoding, turning multi-byte strings or template literals into syntax errors (`Code=7`); (2) MV2 background and content scripts cannot reliably execute multi-chunk ESM outputs across strict page CSPs, while Safari MV3 Service Workers have shorter idle lifetimes and fragile cross-origin streaming tolerance.

## Decision
Target **Safari Manifest V2 (`persistent: false` background script)** built via Vite with independent self-contained **IIFE** outputs for `background.js` and `content.js`, and run a mandatory `generateBundle` pass that escapes every non-ASCII code point in emitted JS bundles into pure 7-bit ASCII `\uXXXX` sequences.

## Consequences
- Every emitted `.js` file stays strictly within `0x00–0x7F`, preventing encoding-related `Code=7` failures regardless of macOS system locale.
- `popup` and `options` HTML pages can still share small Preact chunks normally without pulling React/Preact into `content.js`.
- Migrating to MV3 later only touches manifest generation and `browser.action` / `scripting` shims, leaving domain modules untouched.
