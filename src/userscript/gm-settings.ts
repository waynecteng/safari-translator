import { z } from "zod"
import {
  DEFAULT_SETTINGS,
  parseStoredSettings,
  STORAGE_SETTINGS_KEY,
} from "@/shared/config"
import type { AppSettings } from "@/shared/schema"
import type { GmBridge } from "./gm-api"

export const STORAGE_UI_PREFS_KEY = "safari_translator_userscript_ui_v1"

export const UserscriptUiPrefsSchema = z.object({
  topPx: z.number().min(12).max(4000),
  capsuleHidden: z.boolean(),
})
export type UserscriptUiPrefs = z.infer<typeof UserscriptUiPrefsSchema>

export const DEFAULT_UI_PREFS: UserscriptUiPrefs = {
  topPx: 180,
  capsuleHidden: false,
}

export function parseStoredUiPrefs(raw: unknown): UserscriptUiPrefs {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw)
    } catch {
      return DEFAULT_UI_PREFS
    }
  }
  const parsed = UserscriptUiPrefsSchema.safeParse(raw)
  return parsed.success ? parsed.data : DEFAULT_UI_PREFS
}

async function readStorageValue(gm: GmBridge, key: string): Promise<unknown> {
  if (gm.getValue) {
    try {
      return await gm.getValue(key, undefined)
    } catch {
      // Fallback to localStorage below
    }
  }
  try {
    const raw = globalThis.localStorage?.getItem(key)
    return raw ? JSON.parse(raw) : undefined
  } catch {
    return undefined
  }
}

async function writeStorageValue(gm: GmBridge, key: string, value: unknown): Promise<void> {
  if (gm.setValue) {
    try {
      await gm.setValue(key, value)
      return
    } catch {
      // Fallback to localStorage below
    }
  }
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore private-mode storage quotas
  }
}

export class UserscriptSettingsStore {
  private settings: AppSettings = DEFAULT_SETTINGS
  private uiPrefs: UserscriptUiPrefs = DEFAULT_UI_PREFS
  private loaded = false
  private settingsWriteSeq = 0
  private uiPrefsWriteSeq = 0
  private readonly listeners = new Set<() => void>()

  constructor(private readonly gm: GmBridge) {}

  isLoaded(): boolean {
    return this.loaded
  }

  async load(): Promise<{ settings: AppSettings; uiPrefs: UserscriptUiPrefs }> {
    const startSettingsSeq = this.settingsWriteSeq
    const startUiPrefsSeq = this.uiPrefsWriteSeq
    const [rawSettings, rawPrefs] = await Promise.all([
      readStorageValue(this.gm, STORAGE_SETTINGS_KEY),
      readStorageValue(this.gm, STORAGE_UI_PREFS_KEY),
    ])
    if (this.settingsWriteSeq === startSettingsSeq) {
      this.settings = parseStoredSettings(rawSettings)
    }
    if (this.uiPrefsWriteSeq === startUiPrefsSeq) {
      this.uiPrefs = parseStoredUiPrefs(rawPrefs)
    }
    this.loaded = true
    this.emit()
    return { settings: this.settings, uiPrefs: this.uiPrefs }
  }

  getSettingsSync(): AppSettings {
    return this.settings
  }

  async getSettings(): Promise<AppSettings> {
    if (!this.loaded) {
      await this.load()
    }
    return this.settings
  }

  getUiPrefsSync(): UserscriptUiPrefs {
    return this.uiPrefs
  }

  async saveSettings(next: AppSettings): Promise<AppSettings> {
    this.settingsWriteSeq += 1
    const validated = parseStoredSettings(next)
    this.settings = validated
    this.loaded = true
    await writeStorageValue(this.gm, STORAGE_SETTINGS_KEY, validated)
    this.emit()
    return validated
  }

  async updateSettings(updater: (prev: AppSettings) => AppSettings): Promise<AppSettings> {
    const current = await this.getSettings()
    return this.saveSettings(updater(current))
  }

  async saveUiPrefs(partial: Partial<UserscriptUiPrefs>): Promise<UserscriptUiPrefs> {
    this.uiPrefsWriteSeq += 1
    const next = parseStoredUiPrefs({ ...this.uiPrefs, ...partial })
    this.uiPrefs = next
    await writeStorageValue(this.gm, STORAGE_UI_PREFS_KEY, next)
    this.emit()
    return next
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener()
    }
  }
}
