# Safari Translator

A lightweight, local-first Safari web extension for webpage translation. Supports bilingual side-by-side and in-place replacement modes with Google Translate and local OpenAI-compatible LLMs (such as Ollama running Qwen 3.5).

---

## Features

- **Dual Display Modes**:
  - **Bilingual (`双语对照`)**: Renders inline translated text directly below or beside original paragraphs.
  - **Translation-only (`仅显示译文`)**: Replaces text in place while keeping layout and tags intact.
- **Pluggable Engines**:
  - **Google Translate**: Fast, zero-config web endpoint for daily browsing.
  - **Local LLMs / OpenAI-compatible API**: Connects to Ollama (`http://127.0.0.1:11434`), LM Studio, or remote OpenAI endpoints with custom model and concurrency profiles.
- **Smart DOM Extraction & Filtering**:
  - **Viewport-first Prioritization**: Translates above-the-fold content first, queueing the rest as you scroll.
  - **Main Content Filter (`仅翻译主体正文`)**: Excludes code trees, navbars, and sidebar noise while retaining essential repo info like GitHub's `About` description.
  - **Inline Atom Preservation**: Preserves `<code>`, `<kbd>`, `<svg>`, math formulas, and code paths without syntax corruption.
  - **Layout Protection**: Unlocks CSS text clamps (`-webkit-line-clamp`) during translation and restores original styles upon reverting.

---

## Project Structure

```
safari-translator/
├── src/
│   ├── background/       # Background service worker (queue, cache, engine proxies)
│   ├── content/          # Content scripts (DOM walker, bilingual renderer, observers)
│   ├── userscript/       # Single-file Safari Userscript entry, GM transport & Shadow DOM UI
│   ├── popup/            # Extension toolbar popup UI (Preact)
│   ├── options/          # Extension settings page (Preact)
│   └── shared/           # Schemas, IPC types, config defaults, and browser polyfills
├── safari-host/          # Xcode native App Extension host project
├── scripts/              # Build scripts (pure ASCII IIFE bundling)
├── public/               # Extension manifest (MV2) and icons
└── tests/                # Vitest unit test suite
```

---

## Development & Build

### Prerequisites

- Node.js >= 18
- macOS with Xcode 15+ and Safari (for running the extension host)

### Setup

```bash
npm install
```

### Run Tests & Typecheck

```bash
# Run unit tests
npm test

# Run TypeScript typecheck
npm run typecheck
```

### Build Web Extension Bundles

```bash
npm run build
```

The compiled extension assets will be generated in `dist/`, and the standalone Userscript bundle will be generated at `dist/userscript/safari-translator.user.js`.

---

## Running via Safari Userscripts (Recommended · Zero Signing)

To avoid Safari's 24-hour / restart reset on **Allow Unsigned Extensions** without a paid Apple Developer account, run the single-file script through open-source Mac App Store host **Userscripts**:

1. Install **Userscripts** (by Justin Wasack, free & open-source) from the Mac App Store.
2. Open Safari → **Settings** (`⌘,`) → **Extensions** → enable **Userscripts** and grant **All Websites** access.
3. Click the **Userscripts** toolbar icon → **Open Save Location** (or open the **Userscripts** app) and point the script folder to `dist/userscript/`.
4. Rebuilding with `npm run build` automatically updates `dist/userscript/safari-translator.user.js` without re-installing.
5. In-page controls: single-click the right-edge draggable capsule to translate/revert directly; right-click the capsule or use **`Alt+P`** to open the settings panel (**`Alt+T`** translate/revert, **`Alt+M`** toggle bilingual/translation-only).

---

## Running as Native Safari Web Extension (Xcode)

1. **Enable Developer Menu**:
   Open **Safari** → **Settings** (`⌘,`) → **Advanced** → Check **Show features for web developers** (or **Show Develop menu in menu bar**).
2. **Allow Unsigned Extensions**:
   In Safari's **Develop** menu, check **Allow Unsigned Extensions**.
3. **Build and Run Xcode Host**:
   Open `safari-host/Safari Translator/Safari Translator.xcodeproj` in Xcode, select the **Safari Translator (macOS)** scheme, and press **Run** (`⌘R`).
4. **Enable Extension in Safari**:
   Open **Safari** → **Settings** → **Extensions**, check **Safari Translator**, and grant website permissions.

---

## License

MIT License.
