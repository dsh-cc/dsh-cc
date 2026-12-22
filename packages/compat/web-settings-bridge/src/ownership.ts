/**
 * Decide whether the shared home patch owns an entry's config.
 *
 * A home-patch config row on an entry does NOT make `configEditor.edit` throw:
 * the editor selects the HOME layer as its write target and rewrites the file
 * every profile shares. Detecting that ownership before editing is the only
 * thing keeping this bridge out of `~/.dsh/cordis.patch.yml`.
 * @module @dsh-cc/web-settings-bridge/ownership
 */

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/** File name of the home patch layer, relative to the home directory. */
export const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

/** Loader id of the row the original mirror configures; the default entry id. */
export const WEB_ENTRY_ID = 'web'

/** A patch row as this module reads it; every field is untrusted input. */
interface PatchRow extends Record<string, unknown> {}

/**
 * Absolute path of the home patch the EDITOR writes. The editor joins
 * `profileContext.home` with the file name and only defaults that field to the
 * harness home, so the bridge must read the same value it would write.
 * @param profileContextHome - `profileContext.home` from the live service, when present.
 * @returns the absolute path the editor would touch.
 */
export function homePatchPath(profileContextHome: unknown): string {
  const home = typeof profileContextHome === 'string' && profileContextHome.length > 0
    ? profileContextHome
    : resolveDshHome()
  return join(home, PROFILE_PATCH_FILENAME)
}

/**
 * Does any top-level row of this patch file own the given entry's config?
 *
 * The loader decides with TRUTHINESS, not `undefined` checks: it takes the
 * insert branch only `if (insert)` and applies a config override only when
 * `!name || name === target.name`, where `target.name` is the COMPOSED entry's
 * live name. Mirroring that exactly matters in both directions — a falsy
 * spelling missed here rewrites the shared file, and an over-broad match
 * disables a bridge that would have worked.
 *
 * `insert` lists are NOT walked: a child there re-declares the entry rather
 * than overriding its config, so the editor throws `overridden` before it
 * writes anything and this bridge's bounded-inert path covers it.
 * @param rows - the parsed top-level patch array.
 * @param liveName - `name` of the live composed entry.
 * @param entryId - loader id of the entry this mirror configures; defaults to `web`.
 * @returns true when a row makes the home layer the editor's write target.
 */
export function ownsWebConfig(rows: unknown, liveName: string | undefined, entryId: string = WEB_ENTRY_ID): boolean {
  if (!Array.isArray(rows)) return true
  return rows.some(row => isOwner(row, liveName, entryId))
}

/**
 * Read and decide in one step.
 *
 * A file that exists but cannot be read or parsed is treated as OWNED: the
 * editor's own `load()` would fail the same way, and failing safe here means
 * never attempting the write.
 * @param path - absolute path of the home patch.
 * @param liveName - `name` of the live composed entry.
 * @param readFileImpl - injection point for tests.
 * @param entryId - loader id of the entry this mirror configures; defaults to `web`.
 * @returns true when this bridge must not edit.
 */
export async function homeOwnsWebConfig(
  path: string,
  liveName: string | undefined,
  readFileImpl: (file: string) => Promise<string> = file => readFile(file, 'utf8'),
  entryId: string = WEB_ENTRY_ID,
): Promise<boolean> {
  let text: string
  try {
    text = await readFileImpl(path)
  } catch (error) {
    // No patch file is the ordinary case: nothing owns the row.
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false
    return true
  }
  let rows: unknown
  try {
    rows = parseEntryYaml(text)
  } catch {
    // Include's dialect (!!js, aliases) rejects anything a stock YAML parse would; a file the
    // loader could not read is a file this bridge must not write beside.
    return true
  }
  return ownsWebConfig(rows, liveName, entryId)
}

/** One row's verdict under the loader's own truthiness rules. */
function isOwner(row: unknown, liveName: string | undefined, entryId: string): boolean {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return false
  const patch = row as PatchRow
  if (patch.id !== entryId) return false
  // Truthiness, not absence: `insert: null`, `false`, `''`, and `0` all fall through to the
  // override branch in the loader, while `insert: []` is truthy and takes the insert branch.
  if (patch.insert) return false
  // Truthiness again: a falsy name passes the loader's mismatch check; a non-falsy one must
  // equal the LIVE name, which a profile patch can change from the shipped default.
  if (patch.name && patch.name !== liveName) return false
  return Object.hasOwn(patch, 'config')
}

/**
 * Synchronous twin of {@link homeOwnsWebConfig}, for the editor's change
 * callback. That callback runs AFTER the editor has taken its locks and reloaded
 * the patch layers, so re-reading here is what closes the race between the
 * preflight and the write. A synchronous read is required because the callback
 * is synchronous; the file is a small operator-authored patch list.
 * @param path - absolute path of the home patch.
 * @param liveName - `name` of the live composed entry.
 * @param entryId - loader id of the entry this mirror configures; defaults to `web`.
 * @returns true when this bridge must not edit.
 */
export function homeOwnsWebConfigSync(
  path: string,
  liveName: string | undefined,
  entryId: string = WEB_ENTRY_ID,
): boolean {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return false
    return true
  }
  let rows: unknown
  try {
    rows = parseEntryYaml(text)
  } catch {
    return true
  }
  return ownsWebConfig(rows, liveName, entryId)
}
