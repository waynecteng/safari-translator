# Safari Translator — Architecture & MVP Spec (P0)

## 1. 目标与非目标

### 目标
为个人日常阅读打造轻量、低冷启动开销、对抗复杂现代网页排版的高可靠 **Safari Web Extension（MV2）**，专注于「整页翻译」核心链路。

### P0 明确非目标
- 不包含划词悬浮翻译框（留待 P1）。
- 不包含 Side Panel、图片 OCR、本地 WASM/ONNX/NER 模型、视频字幕、TTS、账号订阅与任何遥测埋点。
- 不内置微软 Edge 免费翻译通道（已在实测中确认 `html` 模式会损坏 `<code id=“0”>` 等属性引号）。

---

## 2. 系统总体架构

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Content Script (IIFE, <120 KB, Pure ASCII)                              │
│  SkipGate ─▶ Traversal (1× getComputedStyle + WeakMap) ─▶ InlineAtom    │
│      │                                                        │         │
│      ▼                                                        ▼         │
│  Observers (MutationObserver 50ms + StableWindow + Hidden Resize)       │
│      │                                                        │         │
│      ▼                                                        ▼         │
│  Render (IntersectionObserver 懒显 + Clamp 解锁 + SwapPlan 反乱序回填)    │
└───────────────────────────────▲───────────────────────┬─────────────────┘
                                │ chrome.runtime / tabs │
┌───────────────────────────────┴───────────────────────▼─────────────────┐
│ Background (MV2 non-persistent, IIFE, Pure ASCII)                       │
│  In-flight Dedup Map ─▶ TranslationCache (IndexedDB) ─▶ Queue (Gate)    │
│      │                                                        │         │
│      ▼                                                        ▼         │
│  Engine Router ──▶ GoogleFree (translate-pa) / OpenAICompatible (Ollama)│
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 3. 核心模块职责与设计边界

### 3.1 `src/shared/` — 契约与边界校验
- **`types.ts`**：强类型领域模型（Branded `EngineId`、`DisplayMode`、`PageSessionState`、`TranslationUnit`、`SwapPlan`、`Result` 判别联合）。
- **`schema.ts`**：对外部输入（`storage` 读取、Popup/Content/Background IPC 消息、Engine JSON 响应）在边界做严格运行时校验，内部调用链不再重复防御性 `any` 强转。
- **`config.ts`**：默认配置（默认目标语言 `zh-CN`、排除选择器、禁止翻译词/正则默认值、`GoogleFree` 与 `OpenAICompatible` 配置结构）。

### 3.2 `src/background/` — 调度、缓存、网络代理
- **`proxy-fetch.ts`**：所有翻译请求一律通过 Background 发起，彻底绕开目标网页 CSP 与页面 CORS；带显式 `AbortController` 超时。
- **`queue.ts`**：
  - `DispatchGate`：控制最大并发数与最小请求间隔；
  - `CancelScope`：页面切换/导航/关闭翻译时立刻取消在途批处理；
  - 批处理与自动拆单：按字符上限（默认 `1000`）与条数上限（默认 `4`）合批；遇条数不匹配（`BatchCountMismatchError`）自动降级逐条重试；
  - `InflightDedup`：同源、同引擎、同语言、同格式的在途请求复用同一 Promise。
- **`cache.ts`**：IndexedDB 分库按 `(host, engineId, targetLang, mode, sourceHash)` 存储，内置容量上限与最久未使用驱逐。
- **`engines/google.ts`**：`translate-pa.googleapis.com/v1/translateHtml`（`wt_lib` 风格），保留 `white-space: pre-wrap` 场景换行标记，输出前还原。
- **`engines/openai.ts`**：支持任意 OpenAI Compatible `/v1/chat/completions`（含本地 Ollama `qwen3.5:9b`）。**强制在请求体禁用思考模式**（如 `think: false` / 兼容字段 `chat_template_kwargs: { enable_thinking: false }` 可配置），按标记分段并校验数量一致。

### 3.3 `src/content/` — 提取、防抖与安全回填
- **`dom/filter.ts`**：
  - 按廉价到昂贵顺序过滤：标签黑名单 -> `[translate=no]` / `.notranslate`（豁免 `html`/`body`）-> 站点排除/包含选择器 -> 空文本/纯数字/日期/指标/`@handle` -> **仅每元素调用 1 次 `getComputedStyle`** 并写 WeakMap；
  - **结构性重复跳过**：参考 IMT `hX` 思路，识别同父级下 `>=3` 个高重复短卡片或纯粹数字指标表格列，避免无意义翻译消耗。
  - **严格禁止**在遍历热路径上执行 `document.cloneNode(true)` 或逐元素 `getBoundingClientRect()`。
- **`dom/traversal.ts`**：时间片 `TreeWalker`（每片 `<= 12ms`），切分块级节点与 `<br>`，抽取 `TranslationUnit`，支持 `shadowRoot` 开放子树，绝不标记 `documentElement`。
- **`dom/atoms.ts`**：单遍扫描以 `\uFFFC` 临时占用 `InlineAtom`，再按正文已有最大索引推高 `{{n}}` 下标避免与 LaTeX/代码文本冲突；翻译返回后先校验标记数量完整且无错位，否则拒绝进缓存并安全回退纯文本。
- **`dom/clamp.ts`**：仅在 `Bilingual` 模式即将插入译文且祖先存在 `-webkit-line-clamp`、`max-height` 裁剪或 `white-space: nowrap` 时，向上最多巡检 `5` 层可解锁祖先临时放松（记录为 `ClampSnapshot`）；若无法安全解锁（如 `position: fixed` 头部栏），自动对该单元降级为不撑破布局的行内紧凑展示或仅译文；关闭翻译时逐一还原。
- **`dom/observers.ts`**：
  - `MutationObserver` 以 `50ms` 合批采集新增节点并忽略自身包装类名；
  - `StableWindow`：追踪动态容器文本长度变动速度，连续增长中先延迟 `1100ms` 待稳定再提交，超过重复改写阈值自动标记跳过防死循环；
  - 隐藏区域重激活：仅对因 `display: none` / `opacity: 0` 跳过的潜在可译容器挂载轻量 `ResizeObserver` / 类名监听，折叠区或 Tab 展开即自动补翻。
- **`dom/swap.ts`**：`TranslationOnly` 模式下按 `tag|eidx|tidx` 快照原地修改叶 `Text.nodeValue` 保留绑定事件，附加**反乱序位置校验**（防止译文被模型合并或颠倒槽位时写错位）并清理模型幻觉多出的非白名单 HTML 标签；还原时直接写回原始 `nodeValue`。
- **`dom/render.ts`**：首屏节点立即渲染，视口外译文包装节点通过 `IntersectionObserver` 懒显以减少大页重排；检测大浮动图片避免译文换行错位；用 `requestAnimationFrame` 合批提交 DOM 写入。

### 3.4 Safari MV2 构建与兼容约束
- `scripts/ascii-only.ts` 在 Vite `generateBundle` 后把输出 JS 中的全部非 ASCII 字符转为 `\uXXXX`（代理对与 BMP 完整安全处理），彻底避免 Safari 无 `charset` 声明背景页按系统编码读 UTF-8 引发 `Code=7`。
- `content.js` 与 `background.js` 各自打包为独立 **IIFE 单文件**，无跨 chunk ESM `import`，避免 Safari MV2 content script 动态加载受阻。
- `public/icons/` 包含真实对应尺寸 PNG（`16/48/128`），与 `manifest.json` 严格一致。

---

## 4. 验收标准
1. **静态与类型检查**：`npm run typecheck` 零报错，全仓严格 TypeScript，边界外输入均走 `schema.ts` 解析，核心域逻辑无 `any` / 盲目 `as`。
2. **单元测试（Vitest）**：覆盖 `schema` 校验、`InlineAtom` 编码审计、`SwapPlan` 反乱序与还原、`Filter` 过滤与重复跳过、`ClampSnapshot` 放松与还原、`StableWindow` 稳定窗口防抖、`Queue` 拆单重试与取消、以及构建产物纯 ASCII 检测。
3. **构建与产物审计**：`npm run build` 生成 `dist/`，验证所有 `.js` 字节全在 `0x00–0x7F`、`content.js` 压缩前控制在轻量量级、`manifest.json` 合法且所有引用图标/页面真实存在。
4. **Safari 宿主转换就绪**：可通过 `xcrun safari-web-extension-converter` 生成 Xcode 宿主工程进行本机实装验收。
