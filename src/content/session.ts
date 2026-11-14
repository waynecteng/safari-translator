import {
  DEFAULT_SETTINGS,
  isLocalOpenAIEndpoint,
  parseStoredSettings,
  resolveActiveEngineConfig,
  resolveEffectiveSkipRules,
} from "@/shared/config"
import { sendRuntimeMessage } from "@/shared/ext"
import {
  TranslateBatchResponseSchema,
  type AppSettings,
  type DisplayMode,
  type EngineConfig,
  type PageSessionSnapshot,
  type PageSessionStatus,
  type RuntimeMessage,
  type TranslateItem,
} from "@/shared/schema"
import { extractInlineAtomPayload, type ExtractedUnitPayload } from "./dom/atoms"
import {
  createStyleCache,
  getPageSkipReason,
  selectContentRoots,
} from "./dom/filter"
import {
  DynamicDomObserver,
  HiddenRegionObserver,
  measureContainerTextLength,
  StableWindowTracker,
} from "./dom/observers"
import { hasAttachedBilingualWrapper, RenderManager } from "./dom/render"
import { applySwapPlan, buildSwapPlan, type SwapPlan } from "./dom/swap"
import { collectTranslationUnits, type TranslationUnit } from "./dom/traversal"

const CHUNK_SUBMIT_SIZE = 4
const MAX_CONCURRENT_BATCHES = 3

export interface SessionTransport {
  sendMessage<T = unknown>(message: RuntimeMessage): Promise<T>
  onSnapshotChange?: ((snapshot: PageSessionSnapshot) => void) | undefined
}

const DEFAULT_SESSION_TRANSPORT: SessionTransport = {
  sendMessage: sendRuntimeMessage,
}

/**
 * Picks submission chunk size and worker concurrency matched to the active engine,
 * preventing parallel flooding against local single-GPU runtimes like Ollama.
 */
export function resolveSubmissionProfile(engine: EngineConfig): {
  chunkSize: number
  maxConcurrentBatches: number
} {
  if (engine.kind === "google-free") {
    return { chunkSize: CHUNK_SUBMIT_SIZE, maxConcurrentBatches: MAX_CONCURRENT_BATCHES }
  }
  return isLocalOpenAIEndpoint(engine.baseUrl)
    ? { chunkSize: 2, maxConcurrentBatches: 1 }
    : { chunkSize: 3, maxConcurrentBatches: 2 }
}

type PreparedUnit =
  | {
      mode: "swap"
      unit: TranslationUnit
      item: TranslateItem
      bilingualPayload: ExtractedUnitPayload
      swapPlan: SwapPlan
      containerVersion?: number
    }
  | {
      mode: "bilingual"
      unit: TranslationUnit
      item: TranslateItem
      bilingualPayload: ExtractedUnitPayload
      containerVersion?: number
    }

const normalizeComparable = (value: string): string => value.replace(/\s+/g, " ").trim().toLowerCase()

/**
 * Returns true when translation adds no new information beyond whitespace or casing
 * differences (e.g. "cli" -> "cli", "TypeScript" -> "typescript").
 */
export function isUnchangedTranslation(source: string, translated: string): boolean {
  const normSource = normalizeComparable(source)
  return normSource.length === 0 || normSource === normalizeComparable(translated)
}

/**
 * Splits prepared units into viewport-visible batches first, followed by below-fold
 * batches and finally above-fold batches, performing one read-only rect pass.
 */
export function buildPrioritizedBatches(
  prepared: readonly PreparedUnit[],
  chunkSize = CHUNK_SUBMIT_SIZE,
): PreparedUnit[][] {
  if (prepared.length === 0) return []
  const winH = globalThis.innerHeight || 900
  const metrics = new Map<Element, { tier: 0 | 1 | 2; top: number }>()

  for (const entry of prepared) {
    const el = entry.unit.container
    if (metrics.has(el)) continue
    if (typeof el.getBoundingClientRect !== "function") {
      metrics.set(el, { tier: 0, top: 0 })
      continue
    }
    const rect = el.getBoundingClientRect()
    const isZero = rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0
    if (isZero) {
      metrics.set(el, { tier: 1, top: winH + 1 })
      continue
    }
    if (rect.bottom >= -120 && rect.top <= winH + 240) {
      metrics.set(el, { tier: 0, top: rect.top })
    } else if (rect.top > winH + 240) {
      metrics.set(el, { tier: 1, top: rect.top })
    } else {
      metrics.set(el, { tier: 2, top: rect.top })
    }
  }

  const tiers: [PreparedUnit[], PreparedUnit[], PreparedUnit[]] = [[], [], []]
  for (const entry of prepared) {
    const info = metrics.get(entry.unit.container) ?? { tier: 1 as const, top: 0 }
    tiers[info.tier].push(entry)
  }

  for (const tierList of tiers) {
    tierList.sort((a, b) => {
      const topA = metrics.get(a.unit.container)?.top ?? 0
      const topB = metrics.get(b.unit.container)?.top ?? 0
      return topA - topB
    })
  }

  const batches: PreparedUnit[][] = []
  for (const tierList of tiers) {
    for (let i = 0; i < tierList.length; i += chunkSize) {
      batches.push(tierList.slice(i, i + chunkSize))
    }
  }
  return batches
}

export class PageTranslatorSession {
  private status: PageSessionStatus = "idle"
  private displayMode: DisplayMode = DEFAULT_SETTINGS.displayMode
  private mainContentOnly = DEFAULT_SETTINGS.mainContentOnly
  private translatedCount = 0
  private pendingCount = 0
  private skippedReason: string | null = null
  private lastError: string | null = null
  private abortedByError = false
  private runToken = 0
  private lifecycleChain: Promise<void> = Promise.resolve()
  private collectionChain: Promise<void> = Promise.resolve()
  private lastHref = globalThis.location?.href ?? ""
  private readonly scopeKey = `page-${Math.random().toString(36).slice(2, 10)}`

  private styleCache = createStyleCache()
  private claimedNodes = new WeakSet<Node>()
  private containerNodes = new WeakMap<Element, Set<Node>>()
  private containerLengths = new WeakMap<Element, number>()
  private containerVersions = new WeakMap<Element, number>()
  private readonly renderManager = new RenderManager()
  private readonly stabilityTracker = new StableWindowTracker()
  private readonly hiddenObserver = new HiddenRegionObserver((revealed) => {
    void this.translateSubtrees(revealed)
  })
  private readonly dynamicObserver = new DynamicDomObserver(
    this.stabilityTracker,
    (containers) => {
      void this.handleDynamicContainers(containers)
    },
  )

  private activeSettings: AppSettings | null = null

  constructor(private readonly transport: SessionTransport = DEFAULT_SESSION_TRANSPORT) {}

  private enqueueLifecycle<T>(op: () => Promise<T>): Promise<T> {
    const run = this.lifecycleChain.then(op, op)
    this.lifecycleChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private enqueueCollection<T>(op: () => Promise<T>): Promise<T> {
    const run = this.collectionChain.then(op, op)
    this.collectionChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  getSnapshot(): PageSessionSnapshot {
    return {
      status: this.status,
      displayMode: this.displayMode,
      mainContentOnly: this.mainContentOnly,
      translatedCount: this.translatedCount,
      pendingCount: this.pendingCount,
      skippedReason: this.skippedReason,
      lastError: this.lastError,
      host: globalThis.location?.hostname ?? "",
    }
  }

  toggle(): Promise<PageSessionSnapshot> {
    return this.enqueueLifecycle(async () => {
      if (this.status === "translating" || this.status === "translated") {
        await this.revertInternal()
        return this.getSnapshot()
      }
      await this.startInternal()
      return this.getSnapshot()
    })
  }

  setDisplayMode(mode: DisplayMode): Promise<PageSessionSnapshot> {
    return this.enqueueLifecycle(async () => {
      const changed = this.displayMode !== mode
      this.displayMode = mode
      if (changed && (this.status === "translated" || this.status === "translating")) {
        await this.revertInternal()
        await this.startInternal(mode)
      } else {
        this.notifyBackgroundState()
      }
      return this.getSnapshot()
    })
  }

  setMainContentOnly(mainContentOnly: boolean): Promise<PageSessionSnapshot> {
    return this.enqueueLifecycle(async () => {
      const changed = this.mainContentOnly !== mainContentOnly
      this.mainContentOnly = mainContentOnly
      if (changed && (this.status === "translated" || this.status === "translating")) {
        await this.revertInternal()
        await this.startInternal(this.displayMode, mainContentOnly)
      } else {
        this.notifyBackgroundState()
      }
      return this.getSnapshot()
    })
  }

  setEngine(): Promise<PageSessionSnapshot> {
    return this.enqueueLifecycle(async () => {
      if (this.status === "translated" || this.status === "translating") {
        await this.revertInternal()
        await this.startInternal(this.displayMode, this.mainContentOnly)
      } else if (this.status === "error" || this.lastError !== null) {
        this.lastError = null
        this.abortedByError = false
        this.status = "idle"
        this.notifyBackgroundState()
      }
      return this.getSnapshot()
    })
  }

  revert(): Promise<void> {
    return this.enqueueLifecycle(() => this.revertInternal())
  }

  /** Synchronously tears down observers and rendered DOM during re-injection cleanup. */
  dispose(): void {
    const hadPending = this.pendingCount > 0
    this.resetLocalState()
    if (hadPending) {
      void this.transport
        .sendMessage({ type: "CANCEL_SCOPE", scopeKey: this.scopeKey })
        .catch(() => undefined)
    }
  }

  private resetLocalState(): void {
    this.runToken += 1
    this.abortedByError = false
    this.dynamicObserver.disconnect()
    this.hiddenObserver.disconnect()
    this.renderManager.revertAll(this.displayMode)
    this.claimedNodes = new WeakSet<Node>()
    this.containerNodes = new WeakMap<Element, Set<Node>>()
    this.containerLengths = new WeakMap<Element, number>()
    this.containerVersions = new WeakMap<Element, number>()
    this.styleCache = createStyleCache()
    this.pendingCount = 0
    this.translatedCount = 0
    this.lastError = null
    this.status = "idle"
    this.lastHref = globalThis.location?.href ?? this.lastHref
  }

  private async revertInternal(): Promise<void> {
    this.resetLocalState()
    try {
      await this.transport.sendMessage({ type: "CANCEL_SCOPE", scopeKey: this.scopeKey })
    } catch {
      // Best-effort cancellation on revert
    }
    this.notifyBackgroundState()
  }

  start(overrideMode?: DisplayMode, overrideMainContentOnly?: boolean): Promise<void> {
    return this.enqueueLifecycle(() => this.startInternal(overrideMode, overrideMainContentOnly))
  }

  private async startInternal(
    overrideMode?: DisplayMode,
    overrideMainContentOnly?: boolean,
  ): Promise<void> {
    const token = ++this.runToken
    const rawSettings = await this.transport.sendMessage<unknown>({ type: "GET_SETTINGS" })
    if (token !== this.runToken) return

    const settings = parseStoredSettings(rawSettings)
    this.activeSettings = settings
    this.displayMode = overrideMode ?? settings.displayMode
    this.mainContentOnly = overrideMainContentOnly ?? settings.mainContentOnly
    this.lastHref = globalThis.location?.href ?? ""

    const skip = getPageSkipReason(globalThis.location, settings.skipRules)
    if (skip) {
      this.skippedReason = skip
      this.status = "idle"
      this.notifyBackgroundState()
      return
    }

    const roots = selectContentRoots(
      document,
      this.mainContentOnly,
      globalThis.location?.hostname ?? "",
      this.styleCache,
    )
    if (roots.length === 0) {
      this.skippedReason = "empty-document"
      this.status = "idle"
      this.notifyBackgroundState()
      return
    }

    this.skippedReason = null
    this.lastError = null
    this.abortedByError = false
    this.translatedCount = 0
    this.pendingCount = 0
    this.status = "translating"
    this.notifyBackgroundState()

    void this.runTranslationPass(roots, settings, token)
  }

  private notifyBackgroundState(): void {
    const snapshot = this.getSnapshot()
    this.transport.onSnapshotChange?.(snapshot)
    void this.transport
      .sendMessage({
        type: "PAGE_STATE_NOTIFY",
        snapshot,
      })
      .catch(() => undefined)
  }

  handleRouteChange(nextHref: string): void {
    if (!nextHref || nextHref === this.lastHref) return
    this.lastHref = nextHref
    if (this.status !== "idle") {
      this.runToken += 1
      void this.revert()
    }
  }

  private async runTranslationPass(
    roots: Element[],
    settings: AppSettings,
    token: number,
  ): Promise<void> {
    await this.translateSubtrees(roots, token)

    if (token !== this.runToken) return
    if (this.abortedByError) {
      this.pendingCount = 0
      this.status = "error"
      this.notifyBackgroundState()
      return
    }
    if (settings.autoTranslateDynamic) {
      this.dynamicObserver.observe(roots)
    }
    this.status = this.lastError && this.translatedCount === 0 ? "error" : "translated"
    this.notifyBackgroundState()
  }

  private findTrackedContainer(el: Element): Element | null {
    let cur: Element | null = el
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (this.containerLengths.has(cur)) return cur
      cur = cur.parentElement
    }
    return null
  }

  private recordClaimedContainer(container: Element, nodes: readonly Node[]): void {
    let tracked = this.containerNodes.get(container)
    if (!tracked) {
      tracked = new Set<Node>()
      this.containerNodes.set(container, tracked)
    }
    for (const node of nodes) {
      this.claimedNodes.add(node)
      tracked.add(node)
    }
    this.containerLengths.set(container, measureContainerTextLength(container))
  }

  private async handleDynamicContainers(containers: Element[]): Promise<void> {
    const refreshTargets: Element[] = []
    const seen = new Set<Element>()

    for (const rawEl of containers) {
      if (!rawEl.isConnected) continue
      const target = this.findTrackedContainer(rawEl) ?? rawEl
      if (seen.has(target)) continue
      seen.add(target)

      const prevLen = this.containerLengths.get(target)
      if (prevLen !== undefined) {
        const currentLen = measureContainerTextLength(target)
        if (currentLen !== prevLen) {
          const oldNodes = this.containerNodes.get(target)
          if (oldNodes) {
            for (const node of oldNodes) {
              this.claimedNodes.delete(node)
            }
            this.containerNodes.delete(target)
          }
          for (const child of Array.from(target.childNodes)) {
            this.claimedNodes.delete(child)
          }
          this.containerLengths.delete(target)
          this.containerVersions.set(target, (this.containerVersions.get(target) ?? 0) + 1)
          const swapNodes = this.renderManager.getSwapNodesForContainer(target)
          this.dynamicObserver.withIgnoredCharacterData(swapNodes, () => {
            this.renderManager.clearContainer(target)
          })
        }
      }
      refreshTargets.push(target)
    }

    if (refreshTargets.length > 0) {
      await this.translateSubtrees(refreshTargets)
    }
  }

  async translateSubtrees(roots: Element[], explicitToken?: number): Promise<void> {
    const token = explicitToken ?? this.runToken
    const collectionResult = await this.enqueueCollection(async () => {
      const settings = this.activeSettings
      if (!settings || this.status === "idle" || token !== this.runToken || this.abortedByError) {
        return null
      }
      const currentHref = globalThis.location?.href ?? ""
      if (currentHref && this.lastHref && currentHref !== this.lastHref) {
        this.handleRouteChange(currentHref)
        return null
      }

      const effectiveRules = resolveEffectiveSkipRules(
        globalThis.location?.hostname ?? "",
        settings.skipRules,
      )
      const collectedUnits: TranslationUnit[] = []
      const hiddenCandidates: Element[] = []

      for (const root of roots) {
        if (!root.isConnected || token !== this.runToken) continue
        const res = await collectTranslationUnits({
          root,
          rules: effectiveRules,
          styleCache: this.styleCache,
          claimedNodes: this.claimedNodes,
          shouldAbort: () => token !== this.runToken,
        })
        collectedUnits.push(...res.units)
        hiddenCandidates.push(...res.hiddenCandidates)
      }

      if (token !== this.runToken || this.abortedByError) return null
      if (settings.autoTranslateDynamic && hiddenCandidates.length > 0) {
        this.hiddenObserver.watch(hiddenCandidates)
      }
      if (collectedUnits.length === 0) return null

      const prepared: PreparedUnit[] = []
      for (const unit of collectedUnits) {
        if (
          this.displayMode === "bilingual" &&
          hasAttachedBilingualWrapper(unit.anchorNode, unit.container)
        ) {
          this.recordClaimedContainer(unit.container, unit.nodes)
          continue
        }

        const bilingualPayload = extractInlineAtomPayload(unit.nodes, effectiveRules)
        if (!bilingualPayload.hasProse) continue

        this.recordClaimedContainer(unit.container, unit.nodes)
        const containerVersion = this.containerVersions.get(unit.container) ?? 0

        if (this.displayMode === "translation-only") {
          const swapPlan = buildSwapPlan(unit, effectiveRules)
          if (swapPlan.slots.length === 0) continue
          prepared.push({
            mode: "swap",
            unit,
            bilingualPayload,
            swapPlan,
            containerVersion,
            item: {
              key: unit.id,
              text: swapPlan.requestText,
              format: swapPlan.format,
              preserveLineBreaks: unit.preserveLineBreaks,
            },
          })
        } else {
          prepared.push({
            mode: "bilingual",
            unit,
            bilingualPayload,
            containerVersion,
            item: {
              key: unit.id,
              text: bilingualPayload.requestText,
              format: "text",
              preserveLineBreaks: unit.preserveLineBreaks,
            },
          })
        }
      }

      return { settings, prepared }
    })

    if (!collectionResult || collectionResult.prepared.length === 0) return
    if (token !== this.runToken || this.abortedByError) return

    const { settings, prepared } = collectionResult

    const engine = resolveActiveEngineConfig(settings)
    const profile = resolveSubmissionProfile(engine)
    const batches = buildPrioritizedBatches(prepared, profile.chunkSize)
    this.pendingCount += prepared.length
    this.notifyBackgroundState()
    let nextBatchIndex = 0
    let consecutiveErrors = 0
    let stickyPartialError: string | null = null

    const isFatalError = (message: string): boolean =>
      /HTTP 401|HTTP 403|HTTP 404|Network error:/i.test(message)

    const recordFailure = (message: string): void => {
      stickyPartialError = message
      this.lastError = message
      consecutiveErrors += 1
      this.notifyBackgroundState()
      const maxConsecutive = profile.maxConcurrentBatches === 1 ? 1 : 2
      if (isFatalError(message) || consecutiveErrors >= maxConsecutive) {
        this.abortedByError = true
        this.pendingCount = 0
        void this.transport
          .sendMessage({ type: "CANCEL_SCOPE", scopeKey: this.scopeKey })
          .catch(() => undefined)
      }
    }

    type BatchOutcome =
      | { ok: true; translations: string[]; partialError: string | null }
      | { ok: false; aborted: boolean; error: string }

    const sendBatchRequest = async (items: TranslateItem[]): Promise<BatchOutcome> => {
      try {
        const rawRes = await this.transport.sendMessage<unknown>({
          type: "TRANSLATE_BATCH",
          scopeKey: this.scopeKey,
          host: globalThis.location.hostname,
          sourceLang: settings.sourceLang,
          targetLang: settings.targetLang,
          engine,
          enableCache: settings.enableCache,
          items,
        })
        if (token !== this.runToken || this.abortedByError) {
          return { ok: false, aborted: true, error: "" }
        }
        const parsed = TranslateBatchResponseSchema.safeParse(rawRes)
        if (!parsed.success) {
          return { ok: false, aborted: false, error: "Malformed translation response from background" }
        }
        if (!parsed.data.ok) {
          return { ok: false, aborted: parsed.data.aborted, error: parsed.data.error }
        }
        return { ok: true, translations: parsed.data.translations, partialError: null }
      } catch (err) {
        return {
          ok: false,
          aborted: false,
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }

    const executeBatchWithRecovery = async (batch: PreparedUnit[]): Promise<BatchOutcome> => {
      const items = batch.map((b) => b.item)
      let res = await sendBatchRequest(items)
      if (res.ok || res.aborted || token !== this.runToken || this.abortedByError || isFatalError(res.error)) {
        return res
      }

      // Transient 429/5xx/timeout: brief backoff retry once before splitting
      await new Promise((resolve) => setTimeout(resolve, 120))
      if (token !== this.runToken || this.abortedByError) {
        return { ok: false, aborted: true, error: "" }
      }
      res = await sendBatchRequest(items)
      if (res.ok || res.aborted || batch.length <= 1 || isFatalError(res.error)) {
        return res
      }

      // Isolate failing items inside multi-item batches so neighboring paragraphs still translate
      const recovered = new Array<string>(batch.length).fill("")
      let recoveredCount = 0
      let singleError: string | null = null

      for (let k = 0; k < batch.length; k += 1) {
        if (token !== this.runToken || this.abortedByError) {
          return { ok: false, aborted: true, error: "" }
        }
        const singleRes = await sendBatchRequest([batch[k]!.item])
        if (singleRes.ok) {
          recovered[k] = singleRes.translations[0] ?? ""
          recoveredCount += 1
        } else {
          if (singleRes.aborted) {
            return { ok: false, aborted: true, error: "" }
          }
          singleError = singleRes.error
          if (isFatalError(singleRes.error)) {
            return singleRes
          }
        }
      }

      return recoveredCount > 0
        ? { ok: true, translations: recovered, partialError: singleError }
        : res
    }

    const runWorker = async (): Promise<void> => {
      while (token === this.runToken && !this.abortedByError) {
        const idx = nextBatchIndex
        nextBatchIndex += 1
        const batch = batches[idx]
        if (!batch) break

        try {
          const outcome = await executeBatchWithRecovery(batch)
          if (token !== this.runToken || this.abortedByError) break

          if (!outcome.ok) {
            if (!outcome.aborted) {
              recordFailure(outcome.error)
            }
            continue
          }

          consecutiveErrors = 0
          if (outcome.partialError) {
            stickyPartialError = outcome.partialError
          }
          this.lastError = stickyPartialError

          const translations = outcome.translations
          for (let j = 0; j < batch.length; j += 1) {
            const entry = batch[j]
            if (!entry) continue
            const out = translations[j]
            if (typeof out !== "string" || out.trim().length === 0) continue
            if (
              entry.containerVersion !== undefined &&
              (this.containerVersions.get(entry.unit.container) ?? 0) !== entry.containerVersion
            ) {
              continue
            }

            if (entry.mode === "swap") {
              const swapOutcome = this.dynamicObserver.withIgnoredCharacterData(
                entry.swapPlan.slots.map((slot) => slot.textNode),
                () =>
                  this.renderManager.commitSwap({
                    unit: entry.unit,
                    apply: () => applySwapPlan(entry.swapPlan, out),
                    fallbackPayload: entry.bilingualPayload,
                    translatedFallbackText: out,
                    styleCache: this.styleCache,
                  }),
              )
              if (!swapOutcome.usedFallbackBilingual) {
                const postSwapLen = measureContainerTextLength(entry.unit.container)
                this.containerLengths.set(entry.unit.container, postSwapLen)
                this.dynamicObserver.recordSettledLength(entry.unit.container, postSwapLen)
              }
            } else {
              if (isUnchangedTranslation(entry.item.text, out)) {
                this.stabilityTracker.markTranslated(entry.unit.container)
                continue
              }
              const scheduled = this.renderManager.commitBilingual({
                unit: entry.unit,
                translatedText: out,
                payload: entry.bilingualPayload,
                styleCache: this.styleCache,
              })
              if (!scheduled) continue
            }
            this.stabilityTracker.markTranslated(entry.unit.container)
            this.translatedCount += 1
          }
        } catch (err) {
          if (token === this.runToken && !this.abortedByError) {
            recordFailure(err instanceof Error ? err.message : String(err))
          }
        } finally {
          if (token === this.runToken) {
            this.pendingCount = this.abortedByError
              ? 0
              : Math.max(0, this.pendingCount - batch.length)
            this.notifyBackgroundState()
          }
        }
      }
    }

    const workerCount = Math.min(profile.maxConcurrentBatches, batches.length)
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
    if (token === this.runToken && this.abortedByError) {
      this.pendingCount = 0
      this.status = "error"
      this.notifyBackgroundState()
    }
  }
}
