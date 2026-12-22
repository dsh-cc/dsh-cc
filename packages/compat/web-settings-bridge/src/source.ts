/**
 * Read the RAW user settings file and classify its `<ns>.<sourceKey>` value.
 *
 * The cascade publishes the five-layer MERGE and never the raw user layer, so
 * the merged document cannot tell a masked user-layer edit apart from no edit
 * at all. The file itself is the only faithful source.
 * @module @dsh-cc/web-settings-bridge/source
 */

import { readFile } from 'node:fs/promises'

/** What one read of the settings file concluded. */
export type SourceRead =
  /** A usable value: `undefined` means the key is absent, which unselects. */
  | { readonly kind: 'value'; readonly value: string | undefined }
  /**
   * The file is present but unusable (unparseable, or a shape the schema would
   * reject). The mirror keeps its previous selection: a broken file must never
   * erase a working configuration.
   */
  | { readonly kind: 'no-change'; readonly reason: string }

/** Which settings key to read: the namespace and the key inside it. */
export interface SourceSelector {
  /** Top-level settings namespace, e.g. `web`. */
  readonly ns: string
  /** Key inside that namespace's section, e.g. `searchProvider`. */
  readonly sourceKey: string
}

/** The settings key this bridge was originally built to mirror. */
export const WEB_SETTINGS_NAMESPACE = 'web'

/** The one key inside that namespace that selects a search provider. */
export const SEARCH_PROVIDER_KEY = 'searchProvider'

/** The default selector: `web.searchProvider`. */
export const WEB_SOURCE: SourceSelector = { ns: WEB_SETTINGS_NAMESPACE, sourceKey: SEARCH_PROVIDER_KEY }

/** Delays before concluding that an absent file was really deleted, in milliseconds. */
export const ENOENT_CONFIRMATION_DELAYS = [250, 1_000] as const

/**
 * Read the settings file at `path` and classify its `<selector.ns>.<selector.sourceKey>`.
 *
 * ENOENT is ambiguous on its own: the cascade persists by temp+rename, so a
 * reader can catch the file between the unlink and the rename, and a fresh
 * install has no file at all. Retrying briefly separates a permanent deletion
 * from a write hole; anything else is reported unchanged.
 * @param path - absolute path of `$DSH_HOME/settings.json`.
 * @param readFileImpl - injection point for tests.
 * @param wait - injection point for tests; resolves after the given delay.
 * @param selector - the namespace and key to read; defaults to `web.searchProvider`.
 * @returns a value to mirror, or a reason to leave the selection alone.
 */
export async function readSource(
  path: string,
  readFileImpl: (file: string) => Promise<string> = file => readFile(file, 'utf8'),
  wait: (ms: number) => Promise<void> = delay,
  selector: SourceSelector = WEB_SOURCE,
): Promise<SourceRead> {
  let absent = false
  let text: string | undefined
  for (let attempt = 0; ; attempt++) {
    try {
      text = await readFileImpl(path)
      break
    } catch (error) {
      if (!isEnoent(error)) {
        return { kind: 'no-change', reason: `settings file unreadable: ${describe(error)}` }
      }
      absent = true
      const delayMs = ENOENT_CONFIRMATION_DELAYS[attempt]
      // A confirmed deletion is a legitimate "no key" state; it must converge.
      if (delayMs === undefined) return { kind: 'value', value: undefined }
      await wait(delayMs)
    }
  }
  if (absent && text === undefined) return { kind: 'value', value: undefined }
  return classify(text!, path, selector)
}

/**
 * Classify parsed-file text without touching the filesystem.
 * @param text - raw JSON text of the settings file.
 * @param path - the file the text came from, for the diagnostic.
 * @param selector - the namespace and key to read; defaults to `web.searchProvider`.
 * @returns the mirrored value, or the reason the mirror must not move.
 */
export function classify(text: string, path: string, selector: SourceSelector = WEB_SOURCE): SourceRead {
  const { ns, sourceKey } = selector
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { kind: 'no-change', reason: `${path} is not valid JSON: ${describe(error)}` }
  }
  if (!isPlainObject(parsed)) {
    return { kind: 'no-change', reason: `${path} does not hold a JSON object at the root` }
  }
  if (!Object.hasOwn(parsed, ns)) return { kind: 'value', value: undefined }
  const section = parsed[ns]
  // `{"web": null}` is a broken section, not a request to unset: absence is the unset path.
  if (!isPlainObject(section)) {
    return { kind: 'no-change', reason: `${path}: ${ns} is not a JSON object` }
  }
  if (!Object.hasOwn(section, sourceKey)) return { kind: 'value', value: undefined }
  const value = section[sourceKey]
  if (typeof value !== 'string') {
    return { kind: 'no-change', reason: `${path}: ${ns}.${sourceKey} is not a string` }
  }
  return { kind: 'value', value: value.length === 0 ? undefined : value }
}

/** True for a JSON object as opposed to null, an array, or a scalar. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** True for a missing-file error. */
function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
}

/** Render a caught value for a diagnostic. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Sleep for a delay. */
function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
