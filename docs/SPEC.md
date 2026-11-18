# Safari Translator Architecture & Spec

## 1. 目标与非目标

### 目标
面向 macOS Safari 日常阅读的轻量整页双语翻译工具，同一套 TypeScript + Preact 代码同时构建为两种产物：
1. **零签名 Userscript 单文件版**（`dist/userscript/safari-translator.user.js`，配合 Mac App Store 开源宿主 `Userscripts` 运行，免开发者签名重置）。
2. **原生 Safari Web Extension（MV2）**（`dist/` + Xcode 宿主工程 `safari-host/`）。

### 明确非目标
- 不包含划词悬浮翻译框、Side Panel、图片 OCR、本地 WASM/ONNX 模型、视频字幕、TTS、账号体系与遥测埋点。
- 不内置微软 Edge 免费翻译通道（实测 `html` 模式会将 `<code id="0">` 属性引号损坏为中文全角引号）。

---

## 2. 系统总体架构

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Content / DOM Pipeline (Shared by MV2 Extension & Userscript)           │
│  SkipGate -> Traversal (1x getComputedStyle + WeakMap) -> InlineAtom    │
│      │                                                        │         │
│      ▼                                                        ▼         │
│  Observers (MutationObserver 50ms + StableWindow + Hidden Resize)       │
│      │                                                        │         │
│      ▼                                                        ▼         │
│  Render (视口分级优先批次 + Clamp 批量读后解锁 + SwapPlan 反乱序回填)   │
└──────────────────▲────────────────────────────────────▲─────────────────┘
                   │ chrome.runtime IPC                 │ Direct in-sandbox call
┌──────────────────┴──────────────────┐  ┌──────────────┴─────────────────┐
│ MV2 Background (non-persistent IIFE)│  │ Userscript Runtime (IIFE)      │
│  proxy-fetch + IndexedDB Cache      │  │  GM.xmlHttpRequest + Shadow UI │
│  Queue -> GoogleFree / OpenAI/Ollama│  │  Queue -> GoogleFree / OpenAI  │
└─────────────────────────────────────┘  └────────────────────────────────┘
```

---

## 3. 核心模块职责与设计边界

### 3.1 `src/shared/` 契约与跨环境适配
- **`schema.ts`**：Zod 领域类型与边界运行时校验（`DisplayMode`、`EngineKind`、`OpenAIConfig`、`AppSettings`、`PageSessionStatus`、`PageSessionSnapshot`、`RuntimeMessage` 等），在存储读取、IPC 消息与接口返回边界完成解析，内部逻辑不做盲目 `any` 强转。
- **`config.ts`**：默认配置（目标语言 `zh-CN`、默认屏蔽登录/支付域名、站点选择器预设、`GoogleFree` 与 `OpenAICompatible` 默认参数）。
- **`ext.ts`**：WebExtension MV2/MV3 兼容封装（`storageGet`/`storageSet`、`sendRuntimeMessage`、`sendTabMessage`、动态补注入 `injectTabContentScript`，以及基于 `sendResponse` 回调防通道提前关闭的 `registerRuntimeMessageHandler`）。
- **`ui.css`**：Popup 与 Options 共用的基础界面样式变量。

### 3.2 `src/background/` 调度、缓存与引擎适配
- **`proxy-fetch.ts`**：扩展形态下所有翻译请求统一经 Background `fetch` 发起以避开页面 CSP 与 CORS，内置 `AbortController` 超时控制。
- **`queue.ts`**：
  - `DispatchGate`：控制最大并发数与最小请求间隔（本地模型串行保护）；
  - `CancelScope`：页面切换、导航或关闭翻译时取消在途批处理；
  - 合批与自动拆单：按字符上限与条数上限合批，遇返回条数不匹配（`BatchCountMismatchError`）自动降级逐条重试；
  - `InflightDedup`：同源、同引擎、同语言、同格式的在途请求复用同一 Promise。
- **`cache.ts`**：IndexedDB 按 `(host, engineId, sourceLang, targetLang, format, preserveLineBreaks, text)` 的 64 位 FNV-1a 哈希键存储译文（不含 Display Mode），支持容量上限驱逐与按站点清理。
- **`engines/google.ts`**：调用 `translate-pa.googleapis.com/v1/translateHtml`，保留 `white-space: pre-wrap` 换行标记并在输出前还原。
- **`engines/openai.ts`**：双分支协议路由（`buildEndpointUrl`）：
  - **本地 Ollama 原生分支**：识别 `:11434` 端口（无论填写根地址、`/v1` 或 `/v1/chat/completions`）自动改写至原生 `/api/chat`，附带 `think: false` 与 `keep_alive: "10m"`，消除 Ollama `/v1` 忽略关闭思考参数导致的空转延迟；
  - **通用 OpenAI 兼容分支**：请求 `/chat/completions`，开启禁用思考时注入 `reasoning_effort: "none"`；若严格网关返回 HTTP `400` 拒绝未知字段，自动剥离该字段重试一次，并清理输出中残留的 `<think>...</think>` 与代码块围栏。

### 3.3 `src/content/` 提取、防抖与回填
- **`dom/filter.ts`**：按低开销到高开销顺序过滤（标签黑名单 -> `[translate=no]` / `.notranslate` -> 站点排除/包含选择器 -> 纯数字/日期/`@handle` -> 每元素仅调 1 次 `getComputedStyle` 缓存在 `WeakMap`）；识别同父级 `>=3` 个高重复短卡片或纯指标列跳过翻译；严禁在遍历路径调用 `document.cloneNode(true)` 或逐节点 `getBoundingClientRect()`。
- **`dom/traversal.ts`**：时间片 `TreeWalker`（每片 `<= 12ms`），切分块级节点、多文章容器与 `<br>`，支持开放 `shadowRoot`，不污染 `documentElement`。
- **`dom/atoms.ts`**：单遍扫描以 `\uFFFC` 暂存 `InlineAtom`（`<code>`、`<kbd>`、`<svg>`、KaTeX/MathJax 公式），再按正文已有最大索引生成 `{{n}}` 占位符防冲突；返回后校验占位符完整无错位，异常则拒绝写入缓存并安全回退。
- **`dom/clamp.ts`**：`bilingual` 模式下检测祖先 `-webkit-line-clamp`、`max-height` 裁剪、窄盒宽度或 `white-space: nowrap`，向上最多解锁 5 层安全祖先并记录 `ClampSnapshot`；还原时按快照无损恢复。
- **`dom/observers.ts`**：`MutationObserver` `50ms` 合批采集新增节点；`StableWindow` 对流式增长文本延迟 `1100ms` 待稳定后提交，超改写阈值自动熔断；对初始隐藏容器挂 `ResizeObserver` / 属性监听实现展开补翻。
- **`dom/swap.ts`**：`translation-only` 模式下按叶节点位置映射（`SwapPlan`）原地改写 `Text.nodeValue`，拦截模型乱序合并与非白名单标签注入，还原时写回原值。
- **`dom/render.ts`**：由 `session.ts` 按视口分级优先入队（首屏优先、屏下其次、屏上最后），先批量读取裁剪与大浮动图片布局再统一写样式，DOM 写入统一经 `requestAnimationFrame`（`DOMBatcher` 递增代数核验）合批提交，并在开放 `shadowRoot` 中自动注入隔离样式。

### 3.4 `src/userscript/` 零签名油猴单文件运行时
- **`gm-api.ts` & `gm-settings.ts`**：优先读取词法作用域注入的 `GM` / `GM_*` 绑定（兼容 Safari `Userscripts` 不挂载 `window.GM` 的沙箱实现），读写脚本配置。
- **`gm-transport.ts`**：通过 `GM.xmlHttpRequest` 执行跨域请求，直接复用 `queue.ts` 与 `engines/*`。
- **`ui.tsx` & `ui.css`**：基于闭合样式隔离的 Shadow DOM 渲染右侧可拖拽单图标胶囊（单击一键翻译/还原，右键或 `Alt+P` 唤起设置面板，`Alt+T` 切换翻译，`Alt+M` 切换显示模式）。

### 3.5 构建与编码约束
- `scripts/build.mjs` 将 `background.js`、`content.js` 与 `userscript/safari-translator.user.js` 各自打包为独立单文件 IIFE，无跨 chunk 动态 `import`。
- `scripts/ascii-only.ts` 在构建阶段将所有非 ASCII 字符转为 `.js` 的 `\uXXXX`（完整处理 UTF-16 代理对）与 `.css` 的十六进制转义，保证产物 `.js` 与 `.css` 字节全部落在 `0x00`-`0x7F`，防止 Safari MV2 无 `charset` 页面触发 `Code=7` 解码崩溃。
- `scripts/safari-convert.mjs`（`npm run safari:convert`）在调用 `xcrun safari-web-extension-converter` 生成 `safari-host/` 期间，临时将 `dist/userscript/` 移出 `dist/`，防止单文件 Userscript 混入原生 `.appex` 资源包。
- `scripts/generate-icons.mjs`（`npm run generate:icons`）使用 Node 内置 `zlib` 零外部依赖生成 `public/icons/` 下的 `16`、`48`、`128` 尺寸 PNG 图标。

---

## 4. 验收门禁
1. `npm run typecheck` 零报错。
2. `npm test` 全部 79 项单测通过（共 8 个测试文件，覆盖 `schema`、`atoms/swap`、`filter/traversal`、`clamp/observers`、`queue/engines`、`options-and-popup`、`userscript` 与纯 ASCII 构建校验）。
3. `npm run build` 成功生成 `dist/` 与 `dist/userscript/safari-translator.user.js`，全部 `.js` 与 `.css`（`content.css`）字节严格处于 `0x00`-`0x7F`。
