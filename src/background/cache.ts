import { z } from "zod"

const DB_NAME = "safari_translator_cache_v1"
const DB_VERSION = 1
const STORE_NAME = "translations"
const DEFAULT_MAX_ENTRIES = 3000
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

const CacheRecordSchema = z.object({
  key: z.string(),
  host: z.string(),
  translation: z.string(),
  byteSize: z.number().int().nonnegative(),
  lastAccessedAt: z.number().nonnegative(),
})
type CacheRecord = z.infer<typeof CacheRecordSchema>

export interface CacheStats {
  entryCount: number
  approxBytes: number
}

export function hashTranslationKey(parts: readonly string[]): string {
  // 64-bit dual-lane FNV-1a encoded as 16-char hex so both halves mix every byte even on ASCII
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (const part of parts) {
    for (let i = 0; i < part.length; i += 1) {
      const ch = part.charCodeAt(i)
      const lo = ch & 0xff
      const hi = (ch >>> 8) & 0xff
      h1 ^= lo
      h1 = Math.imul(h1, 0x01000193)
      h1 ^= hi
      h1 = Math.imul(h1, 0x01000193)

      h2 ^= (ch ^ ((i + 1) * 31)) & 0xff
      h2 = Math.imul(h2, 0x01000193)
      h2 ^= hi
      h2 = Math.imul(h2, 0x01000193)
    }
    h1 ^= 0x1f
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= 0x1f
    h2 = Math.imul(h2, 0x01000193)
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`
}

export class TranslationCache {
  private dbPromise: Promise<IDBDatabase | null> | null = null
  private dbStats: CacheStats | null = null
  private dbStatsPromise: Promise<CacheStats> | null = null
  private readonly memoryFallback = new Map<string, CacheRecord>()

  constructor(
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly maxBytes = DEFAULT_MAX_BYTES,
  ) {}

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") {
      return Promise.resolve(null)
    }
    if (this.dbPromise) return this.dbPromise

    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: "key" })
            store.createIndex("host", "host", { unique: false })
            store.createIndex("lastAccessedAt", "lastAccessedAt", { unique: false })
          }
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
    return this.dbPromise
  }

  async get(key: string): Promise<string | null> {
    const db = await this.openDb()
    if (!db) {
      const hit = this.memoryFallback.get(key)
      if (!hit) return null
      hit.lastAccessedAt = Date.now()
      return hit.translation
    }

    return new Promise<string | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite")
        const store = tx.objectStore(STORE_NAME)
        const req = store.get(key)
        req.onsuccess = () => {
          const parsed = CacheRecordSchema.safeParse(req.result)
          if (!parsed.success) {
            resolve(null)
            return
          }
          const updated: CacheRecord = { ...parsed.data, lastAccessedAt: Date.now() }
          try {
            store.put(updated)
          } catch {
            // Non-fatal if LRU timestamp update fails
          }
          resolve(updated.translation)
        }
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  }

  async set(key: string, host: string, translation: string): Promise<void> {
    const record: CacheRecord = {
      key,
      host,
      translation,
      byteSize: key.length * 2 + translation.length * 2 + host.length * 2,
      lastAccessedAt: Date.now(),
    }

    const db = await this.openDb()
    if (!db) {
      this.memoryFallback.set(key, record)
      this.evictMemoryIfNeeded()
      return
    }

    const stats = await this.ensureStats(db)
    let isNew = true
    let oldByteSize = 0
    let writeSucceeded = false

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite")
        const store = tx.objectStore(STORE_NAME)
        const existingReq = store.get(key)
        existingReq.onsuccess = () => {
          const parsed = CacheRecordSchema.safeParse(existingReq.result)
          if (parsed.success) {
            isNew = false
            oldByteSize = parsed.data.byteSize
          }
          store.put(record)
        }
        existingReq.onerror = () => {
          store.put(record)
        }
        tx.oncomplete = () => {
          writeSucceeded = true
          resolve()
        }
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })

    if (writeSucceeded) {
      if (isNew) {
        stats.entryCount += 1
      }
      stats.approxBytes = Math.max(0, stats.approxBytes - oldByteSize + record.byteSize)
    }

    if (stats.entryCount > this.maxEntries || stats.approxBytes > this.maxBytes) {
      await this.evictDbIfNeeded(db)
    }
  }

  private async ensureStats(db: IDBDatabase): Promise<CacheStats> {
    if (this.dbStats) return this.dbStats
    if (!this.dbStatsPromise) {
      this.dbStatsPromise = this.readFullStatsFromDb(db).then((stats) => {
        this.dbStats = stats
        this.dbStatsPromise = null
        return stats
      })
    }
    return this.dbStatsPromise
  }

  private readFullStatsFromDb(db: IDBDatabase): Promise<CacheStats> {
    return new Promise<CacheStats>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly")
        const store = tx.objectStore(STORE_NAME)
        const req = store.getAll()
        req.onsuccess = () => {
          let entryCount = 0
          let approxBytes = 0
          if (Array.isArray(req.result)) {
            for (const row of req.result) {
              const parsed = CacheRecordSchema.safeParse(row)
              if (parsed.success) {
                entryCount += 1
                approxBytes += parsed.data.byteSize
              }
            }
          }
          resolve({ entryCount, approxBytes })
        }
        req.onerror = () => resolve({ entryCount: 0, approxBytes: 0 })
      } catch {
        resolve({ entryCount: 0, approxBytes: 0 })
      }
    })
  }

  async getStats(): Promise<CacheStats> {
    const db = await this.openDb()
    if (!db) {
      let approxBytes = 0
      for (const rec of this.memoryFallback.values()) {
        approxBytes += rec.byteSize
      }
      return { entryCount: this.memoryFallback.size, approxBytes }
    }

    const stats = await this.ensureStats(db)
    return { ...stats }
  }

  async clear(host?: string): Promise<void> {
    const db = await this.openDb()
    if (!db) {
      if (!host) {
        this.memoryFallback.clear()
        return
      }
      for (const [k, rec] of this.memoryFallback.entries()) {
        if (rec.host === host) this.memoryFallback.delete(k)
      }
      return
    }

    if (this.dbStatsPromise) {
      await this.dbStatsPromise
    }

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite")
        const store = tx.objectStore(STORE_NAME)
        if (!host) {
          store.clear()
          tx.oncomplete = () => {
            this.dbStats = { entryCount: 0, approxBytes: 0 }
            resolve()
          }
          tx.onerror = () => resolve()
          return
        }
        let deletedCount = 0
        let deletedBytes = 0
        const index = store.index("host")
        const req = index.openCursor(IDBKeyRange.only(host))
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) return
          const parsed = CacheRecordSchema.safeParse(cursor.value)
          deletedCount += 1
          deletedBytes += parsed.success ? parsed.data.byteSize : 0
          cursor.delete()
          cursor.continue()
        }
        tx.oncomplete = () => {
          if (this.dbStats) {
            this.dbStats.entryCount = Math.max(0, this.dbStats.entryCount - deletedCount)
            this.dbStats.approxBytes = Math.max(0, this.dbStats.approxBytes - deletedBytes)
          }
          resolve()
        }
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  }

  private evictMemoryIfNeeded(): void {
    if (this.memoryFallback.size <= this.maxEntries && this.computeMemoryBytes() <= this.maxBytes) {
      return
    }
    const sorted = [...this.memoryFallback.values()].sort(
      (a, b) => a.lastAccessedAt - b.lastAccessedAt,
    )
    let totalBytes = this.computeMemoryBytes()
    for (const rec of sorted) {
      if (this.memoryFallback.size <= this.maxEntries && totalBytes <= this.maxBytes) break
      this.memoryFallback.delete(rec.key)
      totalBytes -= rec.byteSize
    }
  }

  private computeMemoryBytes(): number {
    let total = 0
    for (const rec of this.memoryFallback.values()) total += rec.byteSize
    return total
  }

  private async evictDbIfNeeded(db: IDBDatabase): Promise<void> {
    const stats = await this.ensureStats(db)
    if (stats.entryCount <= this.maxEntries && stats.approxBytes <= this.maxBytes) return

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite")
        const store = tx.objectStore(STORE_NAME)
        const index = store.index("lastAccessedAt")
        const req = index.openCursor()
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor || (stats.entryCount <= this.maxEntries && stats.approxBytes <= this.maxBytes)) {
            return
          }
          const parsed = CacheRecordSchema.safeParse(cursor.value)
          stats.entryCount = Math.max(0, stats.entryCount - 1)
          stats.approxBytes = Math.max(
            0,
            stats.approxBytes - (parsed.success ? parsed.data.byteSize : 256),
          )
          cursor.delete()
          cursor.continue()
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  }
}
