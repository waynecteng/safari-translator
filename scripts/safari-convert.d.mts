export interface SafariConvertOptions {
  rootDir?: string | undefined
  execConverter?: ((args: string[]) => void) | undefined
}

export function patchXcodeMarketingVersion(content: string, version: string): string
export function runSafariConvert(options?: SafariConvertOptions): void
