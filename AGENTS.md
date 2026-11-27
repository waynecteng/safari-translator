# safari-translator agent rules

Dual-output Safari webpage translator (zero-signing single-file Userscript + native Safari MV2 Web Extension) built with TypeScript, Preact, Zod, Vite, and Vitest.

## Verification commands

Run `typecheck`, `test`, and `build` before claiming any change is complete (use the last two scripts when updating `safari-host/` or icons):

```bash
npm run check           # Runs typecheck (tsc --noEmit) + Vitest suite (82 unit tests across 9 files)
npm run typecheck       # tsc --noEmit (strict TypeScript)
npm test                # Vitest suite (82 unit tests across 9 files)
npm run build           # Builds dist/ (MV2 extension) + dist/userscript/safari-translator.user.js
npm run safari:convert  # Regenerates safari-host/ via safari-web-extension-converter without bundling dist/userscript/
npm run generate:icons  # Regenerates 16/48/128 PNG icons in public/icons/
```

## Directory layout

- `src/shared/`: Zod boundary schemas (`schema.ts`), defaults (`config.ts`), MV2/MV3 browser API adapter (`ext.ts`), shared styles (`ui.css`).
- `src/background/`: queue, IndexedDB cache, `proxy-fetch.ts`, and engine adapters (`google.ts`, `openai.ts`).
- `src/content/`: DOM skip gate (`filter.ts`), time-sliced walker (`traversal.ts`), `InlineAtom` guard (`atoms.ts`), clamp unlock (`clamp.ts`), `StableWindow` observers (`observers.ts`), `SwapPlan` (`swap.ts`), and renderer (`render.ts`).
- `src/userscript/`: lexical `GM` bridge (`gm-api.ts`), storage (`gm-settings.ts`), `GM.xmlHttpRequest` transport (`gm-transport.ts`), and Shadow DOM UI (`ui.tsx`).
- `scripts/`: Vite build pipeline (`build.mjs`), mandatory 7-bit ASCII escaper (`ascii-only.ts`), Xcode converter wrapper (`safari-convert.mjs`), and PNG icon generator (`generate-icons.mjs`).

## Engineering invariants

1. **Pure 7-bit ASCII bundles (`0x00`-`0x7F`)**: every emitted `.js` and `.css` file in `dist/` must pass `scripts/ascii-only.ts` (`\uXXXX` / CSS hex escaping) so Safari MV2 pages without a `charset` header never fail with `Code=7`.
2. **Safari Userscripts lexical `GM`**: always resolve `typeof GM !== "undefined" ? GM : undefined` first in `src/userscript/gm-api.ts`; Safari Userscripts injects `GM` as a script-scoped lexical binding rather than a `window` property.
3. **Ollama vs OpenAI thinking suppression**: `src/background/engines/openai.ts` routes `:11434` to native `/api/chat` (`think: false`, `keep_alive: "10m"`) and sends `reasoning_effort: "none"` (with HTTP `400` strip-and-retry fallback) to generic `/chat/completions` gateways.
4. **DOM hot-path discipline**: never call `document.cloneNode(true)` or per-element `getBoundingClientRect()` during traversal; cache `getComputedStyle` once per element in a `WeakMap`.
5. **Runtime mutual exclusion**: never enable the Userscript and the native Xcode extension on the same tab simultaneously; both entrypoints enforce a DOM-level `data-st-active-runtime` (`document.documentElement.dataset.stActiveRuntime`) lock to skip double-mounting.
