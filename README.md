# Safari Translator

A lightweight, local-first Safari webpage translator built from one TypeScript + Preact codebase into both a zero-signing single-file Userscript and a native Safari MV2 Web Extension. Supports bilingual side-by-side (`bilingual`) and in-place replacement (`translation-only`) modes with Google Translate and local OpenAI-compatible LLMs (such as Ollama running `qwen3.5:9b`).

---

## Features

- **Dual Display Modes**:
  - **Bilingual (`双语对照`)**: Renders inline translated text directly below or beside original paragraphs.
  - **Translation-only (`仅显示译文`)**: Replaces text in place while keeping layout and tags intact.
- **Pluggable Engines**:
  - **Google Translate**: Fast, zero-config web endpoint for daily browsing.
  - **Local LLMs / OpenAI-compatible API**: Connects natively to local Ollama (`http://127.0.0.1:11434` via `/api/chat` with `think: false`), LM Studio, or remote `/chat/completions` endpoints.
- **Smart DOM Extraction & Filtering**:
  - **Viewport-first Prioritization**: Translates above-the-fold content first, queueing offscreen paragraphs as you scroll.
  - **Main Content Filter (`仅翻译主体正文`)**: Excludes code trees, navbars, and sidebar noise while retaining essential repo info like GitHub's `About` description.
  - **Inline Atom Preservation**: Preserves `<code>`, `<kbd>`, `<svg>`, math formulas, and code paths without syntax corruption.
  - **Layout Protection**: Unlocks CSS text clamps (`-webkit-line-clamp`) during translation and restores original styles upon reverting.

---

## Project Structure

```
safari-translator/
├── src/
│   ├── background/       # MV2 non-persistent background script (queue, cache, engine proxies)
│   ├── content/          # Content scripts (DOM walker, bilingual renderer, observers)
│   ├── userscript/       # Single-file Safari Userscript entry, GM transport & Shadow DOM UI
│   ├── popup/            # Extension toolbar popup UI (Preact)
│   ├── options/          # Extension settings page (Preact)
│   └── shared/           # Zod schemas, IPC types, config defaults, and browser polyfills
├── safari-host/          # Xcode native App Extension host project
├── scripts/              # Build, 7-bit ASCII escaper, safari-convert wrapper & icon generator
├── public/               # Extension manifest (MV2) and icons
└── tests/                # Vitest unit test suite (82 tests across 9 files)
```

---

## Development & Build

### Prerequisites

- Node.js >= 24
- macOS with Safari (plus Xcode 15+ only if building the native App Extension host)

### Setup & Verification

```bash
npm install
npm run check           # Run strict TypeScript check + all 82 Vitest unit tests (9 test files)
npm test                # Run 82 Vitest unit tests (9 test files)
npm run typecheck       # Run strict TypeScript check
npm run build           # Build dist/ (MV2 extension) and dist/userscript/safari-translator.user.js
npm run safari:convert  # Sync dist/ into safari-host/ while stashing dist/userscript/ out of .appex
npm run generate:icons  # Regenerate 16/48/128 PNG icons in public/icons/
```

> **Important**: Choose **one** deployment mode below rather than enabling both the Userscript and the native Safari Web Extension simultaneously (a DOM-level `data-st-active-runtime` guard automatically skips the second runtime if both are active on the same tab).

---

## Option 1: Running via Safari Userscripts (Recommended · Zero Signing)

To avoid Safari's restart / 24-hour reset on **Allow Unsigned Extensions** without a paid Apple Developer account, run the single-file bundle through the free open-source Mac App Store host **Userscripts**:

1. Install **Userscripts** (by Justin Wasack) from the Mac App Store.
2. Open Safari -> **Settings** (`⌘,`) -> **Extensions** -> enable **Userscripts** and grant **All Websites** access.
3. Click the **Userscripts** toolbar icon -> **Open Save Location** and point the script folder to `dist/userscript/`.
4. Rebuilding with `npm run build` updates `dist/userscript/safari-translator.user.js` in place without reinstalling.
5. **Shortcuts & Controls**: single-click the right-edge draggable capsule to translate/revert; right-click the capsule or press **`Alt+P`** to open settings (**`Alt+T`** translate/revert, **`Alt+M`** switch bilingual/translation-only).

---

## Option 2: Running as Native Safari Web Extension (Xcode)

1. **Disable the Userscript** in `Userscripts` first so both modes never run on the same tab.
2. Open **Safari** -> **Settings** (`⌘,`) -> **Advanced** -> check **Show features for web developers**, then check **Develop** -> **Allow Unsigned Extensions**.
3. If regenerating the Xcode wrapper from `dist/`, run `npm run safari:convert` (`scripts/safari-convert.mjs` temporarily stashes `dist/userscript/` outside `dist/` so the standalone Userscript never gets bundled into `.appex`). Then open `safari-host/Safari Translator/Safari Translator.xcodeproj` in Xcode, select the **Safari Translator (macOS)** scheme, and press **Run** (`⌘R`).
4. Enable **Safari Translator** in **Safari** -> **Settings** -> **Extensions** and grant website permissions.
5. **Default Shortcuts**: **`Alt+Shift+T`** toggles page translation; **`Alt+Shift+M`** switches between bilingual and translation-only modes.

---

## License

MIT License.
