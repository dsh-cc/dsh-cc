/**
 * Settings-document source I/O helpers of the cascade, lifted out of
 * {@link SettingsCascadeProvider} (the same move ./spec.ts and ./persist.ts
 * made so the provider module stays within the file-size budget; the public
 * surface is unchanged).
 *
 * `readOptionalSource`, `parseSettingsDocument`, `resolveFlagLayer`,
 * `resolvePolicyLayer`, and `coerceEnvSection` are the cascade's file layer:
 * absent sources contribute nothing, an invalid document fails load loud, and
 * a hoisted local file behind a denied directory is treated as absent.
 *
 * @module @dsh-cc/settings/cascade/document
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isAccessDenied, isENOENT, isPlainObject } from './shared-guards.ts'
import { coerceEnv, type EnvSettings } from './env.ts'
import { mergeSettingsSection } from './merge.ts'
import type { ResolvedSpec } from './spec.ts'

/**
 * Materialize the user-editable document for a native editor. The parent
 * directory is created and an absent document is seeded with an empty
 * namespace map. It intentionally does NOT call `SettingsProvider.publish`:
 * the cascade document is the five-layer merge, and publishing `{}` here
 * would clobber project/local/flag/policy contributions in-process (the
 * stock file provider publishes `{}` only because its document is the user
 * file one-to-one).
 * @param path - the absolute user-settings document path.
 * @returns the absolute local document path after materialization.
 */
export async function prepareCascadeDocument(path: string): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, '{}\n', { flag: 'wx', mode: 0o600 }).catch(error => {
    if (error?.code !== 'EEXIST') throw error
  })
  return path
}

/**
 * Read a source file into raw settings, skipping absence and failing loud on
 * invalidity.
 * @param path - source file path, or `undefined` when the source is unset.
 * @param local - when true, a denied directory read (EACCES/EPERM) is treated as absent.
 * @returns the parsed settings document (empty when absent).
 */
export async function readOptionalSource(
  path: string | undefined,
  local = false,
): Promise<Record<string, unknown>> {
  if (path === undefined) return {}
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    // The hoisted local file may sit in a main checkout whose `.claude`
    // denies us mid-session (EACCES/EPERM); treat that as absent so a
    // cross-boundary read cannot crash boot. Other sources stay loud.
    if (isENOENT(error) || (local && isAccessDenied(error))) return {}
    throw error
  }
  return parseSettingsDocument(path, text)
}

/**
 * Parse one settings document, throwing loud on a non-object root or invalid JSON.
 * @param path - source path named in the diagnostic.
 * @param text - the raw file text.
 * @returns the parsed top-level namespace map.
 */
export function parseSettingsDocument(path: string, text: string): Record<string, unknown> {
  let root: unknown
  try {
    root = text.trim().length === 0 ? {} : JSON.parse(text)
  } catch (error) {
    throw new Error(`settings-cascade: invalid settings document at ${path}: ${(error as Error).message}`, { cause: error })
  }
  if (!isPlainObject(root)) {
    throw new TypeError(`settings-cascade: ${path} must be a JSON object of namespace sections`)
  }
  return root
}

/**
 * Merge the flag file and inline content, inline last (highest within the flag layer).
 * @param spec - the resolved provider spec.
 * @returns the flag layer document.
 */
export async function resolveFlagLayer(spec: ResolvedSpec): Promise<Record<string, unknown>> {
  const file = await readOptionalSource(spec.sources.flagSettings)
  if (!isPlainObject(spec.flagSettingsInline)) return file
  return mergeSettingsSection(file, spec.flagSettingsInline)
}

/**
 * Resolve policy by first-source-wins: remote, then system file, then user file.
 * @param spec - the resolved provider spec.
 * @returns the policy layer document.
 */
export async function resolvePolicyLayer(spec: ResolvedSpec): Promise<Record<string, unknown>> {
  const { remoteSettings, systemPath, userPath } = spec.policy
  if (isPlainObject(remoteSettings) && Object.keys(remoteSettings).length > 0) {
    return remoteSettings
  }
  for (const path of [systemPath, userPath]) {
    if (path === undefined) continue
    const settings = await readOptionalSource(path)
    if (Object.keys(settings).length > 0) return settings
  }
  return {}
}

/**
 * Coerce every `env` value to its string process-environment form.
 * @param value - the raw `env` section.
 * @returns the coerced env section.
 */
export function coerceEnvSection(value: unknown): EnvSettings {
  if (!isPlainObject(value)) return {}
  const out: EnvSettings = {}
  for (const [name, raw] of Object.entries(value)) {
    out[name] = coerceEnv(raw)
  }
  return out
}
