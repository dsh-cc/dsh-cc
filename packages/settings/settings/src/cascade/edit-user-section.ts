/**
 * Raw user-layer edit seam for the settings cascade. Unlike `persist()`, which
 * diffs a MERGED section against the shadow, this seam edits the user settings
 * file's OWN section for a namespace — the only safe path for removals, since
 * applying a merged section would smear higher-layer (project/local/flag/
 * policy) contributions into `~/.dsh/settings.json`. Writes are atomic with
 * optimistic re-read retry, mirroring `persistSection`; the edit callback is
 * re-applied to the freshly re-read root on retry because edits may be
 * non-idempotent. The caller republishes the re-merged document afterwards.
 * @module @dsh-cc/settings/cascade/edit-user-section
 */

import type { SettingsNamespace } from '../index.ts'
import { volatileNamespaceMessage } from '../volatile.ts'
import { readUserText, writeJsonAtomic } from './persist.ts'

/**
 * Replace-or-skip edit over the raw user section. Receives the user file's own
 * section for the namespace (detached clone, `{}` when absent or non-object);
 * returns the replacement section, or `undefined` to skip the write entirely.
 */
export type UserSectionEdit = (rawSection: Record<string, unknown>) => Record<string, unknown> | undefined

/** Cascade state the guarded edit entry needs (private-surface closures). */
export interface CascadeEditDeps {
  /** Build the atomic edit seams — called inside the queued task so misconfiguration rejects (never throws synchronously). */
  run(): UserSectionEditDeps
  /** Serial queue every durable file operation runs behind. */
  enqueue<T>(operation: () => Promise<T>): Promise<T>
  /** Volatile-overlay marker read (the read-only central check). */
  hasVolatileRegistration(ns: SettingsNamespace): boolean
  /** In-flight durable-write reservation against volatile allocation. */
  reserveDurableWrite(ns: SettingsNamespace): () => void
}

/**
 * The cascade's `editUserSection` entry point — the volatile guard, the
 * in-flight reservation, and the partial-success occupancy mark wrapped
 * around {@link runUserSectionEdit}. Semantics live with the class's
 * private state through the delegated closures; lifted out so the cascade
 * file stays under the 500-line gate (design 2026-12-20 § Component fixes 1).
 */
export function editCascadeUserSection(deps: CascadeEditDeps, ns: SettingsNamespace, edit: UserSectionEdit): Promise<void> {
  // A live overlay namespace is read-only to every durable write path;
  // rejected here so the caller's promise rejects, matching the write modes.
  if (deps.hasVolatileRegistration(ns)) {
    return Promise.reject(new Error(volatileNamespaceMessage(ns)))
  }
  return deps.enqueue(() => {
    // Same in-flight reservation the provider's write path takes: an overlay
    // acquired while this edit persists must suffix away from the user
    // section the edit is about to land.
    const release = deps.reserveDurableWrite(ns)
    return runUserSectionEdit(deps.run(), ns, edit).finally(release)
  })
}

/** Provider-provided seams: file location, loud parse, closed guard, republish. */
export interface UserSectionEditDeps {
  /** Absolute path of the user settings file. */
  path: string
  /** Parse a settings document, throwing loud on invalid JSON or a non-object root. */
  parse: (path: string, text: string) => Record<string, unknown>
  /** Closed guard: a queued edit after dispose is a no-op. */
  isClosed: () => boolean
  /** Republish the re-merged document after a successful write. */
  reload: () => Promise<void>
  /**
   * Fires once the atomic write durably succeeded and BEFORE the reload runs:
   * the caller's raw-user occupancy bookkeeping must reflect the write even
   * when the reload below then rejects with the section already on disk
   * (partial-success case, design 2026-12-20 § Component fixes 1).
   */
  onWritten?: (ns: SettingsNamespace) => void
}

/** Optimistic-retry bound, mirroring the persist path. */
const MAX_EDIT_ATTEMPTS = 5

/** Whether a value is a plain data object (not an array, null, or instance). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Run one raw user-section edit with optimistic concurrency: the user-file
 * bytes are re-read immediately before the atomic rename, and when an external
 * writer changed them since the round's read, the whole round restarts from a
 * fresh read — re-applying the edit callback, which may be non-idempotent.
 * Bounded, then loud. `undefined` edits are no-ops; the reload runs only after
 * the write has durably succeeded.
 */
export async function runUserSectionEdit(
  deps: UserSectionEditDeps,
  ns: SettingsNamespace,
  edit: UserSectionEdit,
): Promise<void> {
  if (deps.isClosed()) return
  let lastError: unknown
  for (let attempt = 0; attempt < MAX_EDIT_ATTEMPTS; attempt++) {
    const before = await readUserText(deps.path)
    const root = deps.parse(deps.path, before ?? '')
    const raw = isPlainObject(root[ns]) ? root[ns] : {}
    const next = edit(structuredClone(raw))
    if (next === undefined) return
    if ((await readUserText(deps.path)) !== before) {
      lastError = new Error(`settings-cascade: user settings file at ${deps.path} changed concurrently during edit`)
      continue
    }
    await writeJsonAtomic(deps.path, { ...root, [ns]: next })
    deps.onWritten?.(ns)
    await deps.reload()
    return
  }
  throw lastError ?? new Error(`settings-cascade: user-section edit at ${deps.path} exhausted ${MAX_EDIT_ATTEMPTS} optimistic-retry attempts`)
}
