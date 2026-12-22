/**
 * The one-time settings.json → profile-patch model-config migration
 * (design docs/plans/2026-12-16-unify-model-config-source.md D5, r9):
 * copies the legacy `llm-pi-ai` / `agent-default-model` user sections into
 * the profile patch entry configs through the migration entrypoints of
 * `@dsh-cc/settings/entry-config` (the three-way rule, per-provider rows
 * and the pair-unit + effort-row contract, all inside the serialized
 * chain), then retires settings.json as a model-configuration source.
 *
 * Plain cordis plugin (handoff-store pattern: publishes no Service, needs
 * no isolate realm), standing-mounted in the cc preset so every profile
 * composition — headless included — runs it at boot.
 *
 * Guarantees (each pinned by tests/migration.spec.ts):
 * - **Readiness before completion**: a pass may write its marker only when
 *   the editor was present, both namespaces were registered by this pass's
 *   own registration step, and each namespace's read returned a terminal
 *   read result (well-formed | explicitly-absent | malformed). An empty
 *   read can never freeze as success (the r4 vacuous-completion hole).
 * - **Per-row durable markers**: `<patchPath>.llm-config-migration.json`
 *   records, per namespace, the terminal outcome of every row (a provider
 *   row; the default-model pair row and effort row). Rows with terminal
 *   outcomes are never re-evaluated — no resurrection of post-migration
 *   deletions; non-terminal rows retry next boot. Marker-write failure ⇒
 *   re-run, which is idempotent (sans-models deep-equal ⇒ copied, no
 *   rewrite). A corrupt/unreadable marker is treated as absent (the same
 *   idempotence makes that safe, modulo the documented one-re-import
 *   residual).
 * - **Malformed is terminal-with-diagnostic**: a malformed section never
 *   blocks the other namespace (the gate is per-namespace); its rows are
 *   never copied (junk is not laundered into the trusted file); it warns
 *   once per boot for the first three boots; and it SELF-HEALS — a later
 *   boot whose read returns well-formed re-evaluates the namespace.
 * - **Single-flight**: the inject re-fires on re-provide, so `run` guards
 *   itself per process; the cc/vwa double-include of the shared preset
 *   makes a double mount benign under the same guard.
 * - **Source read face**: the user-layer settings FILE's own section
 *   (`readRawUserSection`, design
 *   docs/plans/2026-12-22-web-model-config-entry-routing.md D3) — never the
 *   provider's `describe()` face, which entry routing repoints at the
 *   destination override; flag/policy rows are deliberately NOT migrated (the
 *   design's flag/policy disposition).
 *
 * @module @dsh-cc/llm-config-migration
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { AnySchema, readRawUserSection } from '@dsh-cc/settings/ns'
import {
  PROVIDER_ENTRY_ID,
  migrateEntryDefaultModel,
  migrateEntryProvider,
  type MigrationOutcome,
} from '@dsh-cc/settings/entry-config'

/** The two migrated namespaces. */
export const MIGRATED_NAMESPACES = ['llm-pi-ai', 'agent-default-model'] as const

/** One namespace's marker entry: per-row terminals or the malformed side-car. */
export interface NamespaceMarker {
  rows?: Record<string, MigrationOutcome['status']>
  /** Namespace-level side-car: the last read was malformed. Never erases
   *  another namespace's rows; a later well-formed read re-evaluates. */
  malformed?: boolean
  /** Boots since the malformed state was first seen (drives the 3-boot warn). */
  malformedBoots?: number
}

/** The whole marker document. */
export interface MigrationMarker {
  namespaces: Record<string, NamespaceMarker>
}

/** Terminal statuses a row can be skipped on. */
const TERMINAL = new Set(['copied', 'conflict'])

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The well-formed predicate (D5.2): a plain object whose `providers` value,
 *  when present, is a plain object. Anything else is `malformed`. */
export function isWellFormed(section: unknown, namespace: string): boolean {
  if (!isPlainObject(section)) return false
  if (namespace !== PROVIDER_ENTRY_ID) return true
  const providers = section.providers
  return providers === undefined || isPlainObject(providers)
}

/** Marker path: beside the profile patch (same trust boundary; not inside
 *  the configEditor-managed document). Returns undefined when the editor
 *  face exposes no path (tests may inject their own). */
export function markerPathFor(patchPath: string | undefined): string | undefined {
  return patchPath === undefined ? undefined : `${patchPath}.llm-config-migration.json`
}

/** Read the marker; an absent or corrupt file is treated as absent. */
export function readMarker(path: string | undefined): MigrationMarker {
  if (path === undefined || !existsSync(path)) return { namespaces: {} }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (isPlainObject(parsed) && isPlainObject(parsed.namespaces)) {
      return parsed as unknown as MigrationMarker
    }
  } catch {
    // Corrupt marker: treated as absent (idempotent re-run; documented residual).
  }
  return { namespaces: {} }
}

/** Write the marker atomically (tmp + rename). */
function writeMarker(path: string, marker: MigrationMarker): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = join(dirname(path), `.${Math.random().toString(36).slice(2)}.llm-config-migration.tmp`)
  writeFileSync(tmp, `${JSON.stringify(marker, null, 2)}\n`)
  renameSync(tmp, path)
}

/** Register both namespaces on the settings cascade, tolerant of an
 *  earlier registration (the double-include case). */
function registerNamespaces(settings: { register?: (ns: string, schema: unknown) => unknown }): boolean {
  let registered = true
  for (const ns of MIGRATED_NAMESPACES) {
    try {
      if (typeof settings.register === 'function') settings.register(ns, AnySchema)
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('already registered'))) {
        registered = false
      }
    }
  }
  return registered
}

/** One namespace's migration pass: returns its updated marker entry. */
async function migrateNamespace(
  ctx: Context,
  namespace: string,
  section: Record<string, unknown> | undefined,
  entry: NamespaceMarker,
): Promise<NamespaceMarker> {
  if (namespace === PROVIDER_ENTRY_ID) {
    const providers = isPlainObject(section?.providers) ? section!.providers! : {}
    const rows: Record<string, MigrationOutcome['status']> = { ...(entry.rows ?? {}) }
    for (const [provider, record] of Object.entries(providers)) {
      if (TERMINAL.has(rows[provider] ?? '')) continue
      if (!isPlainObject(record)) continue
      const outcome = await migrateEntryProvider(ctx, PROVIDER_ENTRY_ID, provider, record)
      rows[provider] = outcome.status
    }
    return { rows }
  }
  // agent-default-model: the pair row and the effort row.
  const rows: Record<string, MigrationOutcome['status']> = { ...(entry.rows ?? {}) }
  if (!TERMINAL.has(rows.pair ?? '')) {
    const outcome = await migrateEntryDefaultModel(ctx, section ?? {})
    rows.pair = outcome.pair.status
    if (outcome.effort !== undefined && !TERMINAL.has(rows.effort ?? '')) {
      rows.effort = outcome.effort.status
    }
  }
  return { rows }
}

/** The in-flight guard: one pass per process across inject re-fires. */
let inFlight: Promise<void> | undefined

/**
 * One migration pass. Exported for the wiring tests. Never throws — every
 * failure degrades to a retry next boot (no marker written).
 */
export async function runMigration(ctx: Context): Promise<void> {
  const optional = <T>(key: string): T | undefined => {
    try {
      return (ctx as unknown as { get(k: string): unknown }).get(key) as T | undefined
    } catch {
      return undefined
    }
  }
  const settings = optional<{ register?: (ns: string, schema: unknown) => unknown }>('settings')
  const editor = optional<{ documentPath?: string }>('configEditor')
  if (settings === undefined || editor === undefined) return
  const markerPath = markerPathFor(editor.documentPath)
  if (markerPath === undefined) return
  const logger = ctx.logger
  const warn = (message: string): void => { logger.warn(message) }

  const registered = registerNamespaces(settings)
  if (!registered) return // retry next boot; never a terminal state

  const marker = readMarker(markerPath)
  const nextMarker: MigrationMarker = { namespaces: { ...marker.namespaces } }
  let complete = true

  for (const namespace of MIGRATED_NAMESPACES) {
    // Legacy source read: the user-layer settings FILE's own section, never
    // `describe()` — under entry routing `describe().user` is the destination
    // override, so a descriptor read would read the migration's own output.
    const read = readRawUserSection(settings as never, namespace)
    const entry = marker.namespaces[namespace] ?? {}
    // Self-healing: a malformed-marked namespace whose read now returns
    // well-formed is re-evaluated (the latch clears itself).
    const wellFormed = read.status === 'explicitly-absent'
      || (read.status === 'well-formed' && isWellFormed(read.section, namespace))
    if (!wellFormed) {
      // Terminal-with-diagnostic: no rows copied (junk is not laundered);
      // warn once per boot for the first three boots; other namespaces
      // unaffected (the gate is per-namespace).
      const boots = (entry.malformedBoots ?? 0) + 1
      nextMarker.namespaces[namespace] = { ...entry, malformed: true, malformedBoots: boots }
      if (boots <= 3) {
        const cause = read.status === 'malformed' ? ` (${read.reason})` : ''
        warn(`llm-config-migration: settings.json section "${namespace}" is malformed${cause}; its rows are not migrated (fix or delete the section, or remove ${markerPath} to retry)`)
      }
      continue
    }
    if (read.status === 'explicitly-absent') {
      // Explicitly-absent registered namespace: terminal with zero rows
      // (a previously-malformed namespace the user deleted repairs itself
      // into this state; the rows it never had stay absent).
      nextMarker.namespaces[namespace] = { rows: entry.rows ?? {} }
      continue
    }
    const section = read.section
    const updated = await migrateNamespace(ctx, namespace, section, entry)
    if (entry.malformed === true) delete updated.malformed
    nextMarker.namespaces[namespace] = updated
    const allTerminal = Object.values(updated.rows ?? {}).every(status => TERMINAL.has(status))
    if (!allTerminal) complete = false
  }

  if (complete) writeMarker(markerPath, nextMarker)
}

/** Plugin entry: deferred fire when both services are present; single-flight. */
export function apply(ctx: Context): void {
  try {
    ctx.inject(['settings', 'configEditor'], () => {
      if (inFlight !== undefined) return
      inFlight = runMigration(ctx).finally(() => { inFlight = undefined })
    })
  } catch {
    // Caller fiber already unloading: the next boot's pass covers it.
  }
}

export default { apply }
