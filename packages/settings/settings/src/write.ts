/**
 * The write surface (`update` / `replace` / `mutate` and their serialized
 * write queue) lifted out of the provider class into module functions — the
 * same move ./events.ts made for the commit machinery, so the provider file
 * stays under the 500-line gate. Semantics are the provider's verbatim,
 * plus the volatile plugin-overlay rules (design
 * docs/plans/2026-12-20-web-cc-plugin-layer.md § Component fixes 1):
 *
 * - a live overlay namespace rejects every durable write mode with the
 *   single read-only reason (the Remote `mutate` path classifies the plain
 *   Error — not a `SettingsConflictError` — as `settings/rejected`);
 * - a durable write whose persistence has started reserves its namespace
 *   key until the write settles (assignment OR rejection), so an overlay
 *   acquired mid-flight suffixes away from the soon-to-persist section.
 *
 * @module @dsh-cc/settings/write
 */

import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import {
  SettingsConflictError,
  applyPathOp,
  cloneJsonShaped,
  isPlainObject,
  mergeLayers,
  resolveValue,
} from './contract.ts'
import type { SettingsPathOp } from './contract.ts'
import { bumpRevision, commit } from './events.ts'
import type { CommitDeps, SettingsRegistration } from './events.ts'
import { parseSettingsNamespace } from './namespace.ts'
import type { SettingsNamespace } from './types.ts'
import { volatileNamespaceMessage } from './volatile.ts'

/** Provider state the write pipeline needs, passed by the owning class. */
export interface WriteDeps {
  /** Live registration table (durable and volatile). */
  readonly registrations: Map<SettingsNamespace, SettingsRegistration>
  /** Per-namespace write chains; settled tails, so a failure never poisons the queue. */
  readonly writeQueues: Map<SettingsNamespace, Promise<unknown>>
  /** Namespace keys reserved by an in-flight durable write until it settles. */
  readonly writeReservations: Set<SettingsNamespace>
  /** Whether the provider may persist writes. */
  readonly writable: boolean
  /** Opaque read of the provider's stopped flag. */
  isStopped(): boolean
  /** Read one namespace's raw user section, rejecting non-object sections. */
  section(ns: SettingsNamespace): Record<string, unknown> | undefined
  /** Durably store one namespace's merged user section. */
  persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void>
  /**
   * Commit a persisted section into the published raw document. Runs AFTER
   * `persist` resolves and bypasses `publish()` by design; the write
   * reservation above is what keeps a live overlay off the key in flight.
   */
  assignDocument(ns: SettingsNamespace, section: Record<string, unknown>): void
  /** The commit machinery's view of provider state. */
  commitDeps(): CommitDeps
}

/**
 * Merge a patch into one registered namespace's user layer, validate the
 * resolved candidate, persist through the provider, then commit and emit.
 * A validation failure rejects before anything is persisted. Writes to one
 * namespace are serialized: concurrent updates apply in call order, each
 * merging over the previous write's committed section.
 * @param deps - the owning provider's write state.
 * @param ns - the registered namespace to update.
 * @param patch - plain-object patch over the user section.
 * @param expectedRevision - the descriptor `revision` the caller read; a
 *   namespace that moved past it rejects with {@link SettingsConflictError}.
 * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
 */
export async function updateSettings(
  deps: WriteDeps,
  ns: string,
  patch: object,
  expectedRevision?: number,
): Promise<void> {
  return writeNamespace(deps, parseSettingsNamespace(ns), patch, 'merge', expectedRevision)
}

/**
 * Replace one registered namespace's user section wholesale, validate,
 * persist, then commit and emit. Keys absent from `section` fall back to the
 * composition `base` and schema defaults — this is the removal/reset path a
 * merge-only patch cannot express (`replace({})` re-inherits everything).
 * @param deps - the owning provider's write state.
 * @param ns - the registered namespace to replace.
 * @param section - the complete next user section.
 * @param expectedRevision - the descriptor `revision` the caller read; a
 *   namespace that moved past it rejects with {@link SettingsConflictError}.
 * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
 */
export async function replaceSettings(
  deps: WriteDeps,
  ns: string,
  section: object,
  expectedRevision?: number,
): Promise<void> {
  return writeNamespace(deps, parseSettingsNamespace(ns), section, 'replace', expectedRevision)
}

/**
 * Apply path-addressed edits to one registered namespace's user section,
 * validate, persist, then commit and emit. The ops are applied to the
 * section as it stands when the write reaches the front of the queue, so a
 * caller never has to restate fields it did not touch — and, crucially,
 * cannot delete fields it never saw. This is the write path for any caller
 * holding a redacted view; `replace` remains the wholesale reset.
 * @param deps - the owning provider's write state.
 * @param ns - the registered namespace to edit.
 * @param ops - ordered path edits; later ops observe earlier ones.
 * @param expectedRevision - the descriptor `revision` the caller read; a
 *   namespace that moved past it rejects with {@link SettingsConflictError}.
 * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
 */
export async function mutateSettings(
  deps: WriteDeps,
  ns: string,
  ops: readonly SettingsPathOp[],
  expectedRevision?: number,
): Promise<void> {
  const parsedNs = parseSettingsNamespace(ns)
  if (!Array.isArray(ops)) throw new TypeError(`settings mutate for "${parsedNs}" must be an array of path ops`)
  for (const op of ops) {
    if (!isPlainObject(op) || (op['op'] !== 'set' && op['op'] !== 'unset')) {
      throw new TypeError(`settings mutate for "${parsedNs}" ops must be {op:'set'|'unset', path}`)
    }
    if (!Array.isArray(op['path']) || (op['path'] as unknown[]).some(part => typeof part !== 'string')) {
      throw new TypeError(`settings mutate for "${parsedNs}" op paths must be arrays of strings`)
    }
  }
  return writeNamespace(deps, parsedNs, ops, 'mutate', expectedRevision)
}

/**
 * Validate a write, then queue it on the namespace's serialized write chain.
 * The volatile read-only check runs at CALL time — ahead of the queue — so a
 * mutation against a live overlay is attributed to overlay protection even
 * when its expected revision is current. Each queued run reserves the
 * namespace from persistence start until settle (assignment or rejection):
 * an overlay acquired while the owner is already gone still suffixes away
 * from a key the deferred persistence is about to land on.
 */
function writeNamespace(
  deps: WriteDeps,
  ns: SettingsNamespace,
  input: object,
  mode: 'merge' | 'replace' | 'mutate',
  expectedRevision?: number,
): Promise<void> {
  const verb = mode === 'merge' ? 'update' : mode === 'replace' ? 'replace' : 'mutate'
  const registration = deps.registrations.get(ns)
  if (registration === undefined) {
    throw new Error(`settings namespace "${ns}" is not registered`)
  }
  if (registration.volatile !== undefined) {
    throw new Error(volatileNamespaceMessage(ns))
  }
  if (deps.isStopped()) {
    throw new Error(`settings service is disposed: "${ns}" cannot be written`)
  }
  if (!deps.writable) {
    throw new Error(`settings provider is read-only: "${ns}" cannot be updated in-process`)
  }
  // A mutate's ops array is wrapped so one JSON-shape walk covers both
  // shapes; merge/replace carry the section itself.
  let payload: Record<string, unknown>
  if (mode === 'mutate') {
    payload = { ops: input }
  } else {
    if (!isPlainObject(input)) throw new TypeError(`settings ${verb} for "${ns}" must be a plain object`)
    payload = input
  }
  // Snapshot at call time: the queue must never read a caller-owned object
  // the caller may keep mutating while the write waits its turn. The same
  // walk rejects values that JSON cannot preserve (see cloneJsonShaped).
  const snapshot = cloneJsonShaped(payload, (label, path) =>
    new TypeError(`settings ${verb} for "${ns}" must contain only JSON-compatible data (found ${label} at ${path})`))
  const previous = deps.writeQueues.get(ns) ?? Promise.resolve()
  // Chain past a failed predecessor: one rejected write must not poison the
  // namespace queue for every later caller.
  const run = previous.catch(() => undefined).then(async () => {
    // Reserve the key for exactly this run's span: per-namespace chains
    // serialize, so a plain Set never refcounts and settle always releases.
    deps.writeReservations.add(ns)
    try {
      if (deps.isStopped()) {
        throw new Error(`settings service was disposed before the queued "${ns}" ${verb} ran`)
      }
      if (deps.registrations.get(ns) !== registration) {
        throw new Error(`settings namespace "${ns}" registration was disposed before the queued ${verb} ran`)
      }
      // Every mode derives from the section as it stands NOW, at the front of
      // the queue — never from whatever the caller last saw.
      const current = deps.section(ns) ?? {}
      // The revision check belongs HERE, not at call time: the queue orders
      // writes but cannot tell a fresh writer from one holding a snapshot
      // that a predecessor already superseded.
      if (expectedRevision !== undefined && expectedRevision !== registration.revision) {
        throw new SettingsConflictError(ns, expectedRevision, registration.revision)
      }
      const section = mode === 'merge'
        ? mergeLayers(current, snapshot) as Record<string, unknown>
        : mode === 'replace'
          ? snapshot
          : (snapshot['ops'] as SettingsPathOp[]).reduce(applyPathOp, current)
      const next = deepFreeze(resolveValue(registration.schema, registration.base, section, registration.validate))
      await deps.persist(ns, section)
      // The write reached storage either way; the cache must say so. Commit
      // only when this registration is still the namespace owner — a fiber
      // disposed (or replaced) mid-persist must not receive the notification.
      deps.assignDocument(ns, section)
      // TODO(settings-replacement-resync): Re-resolve any replacement registration
      // from this persisted section so an old in-flight write cannot leave it stale.
      if (deps.registrations.get(ns) === registration && !deps.isStopped()) {
        bumpRevision(deps.commitDeps(), registration, current, section)
        commit(deps.commitDeps(), registration, next, 'update')
      }
    } finally {
      deps.writeReservations.delete(ns)
    }
  })
  deps.writeQueues.set(ns, run)
  return run
}
