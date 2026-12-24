/**
 * App-scoped accounting owner for workspace-isolated MCP servers
 * (docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md §3a owner rule):
 * one record per `(app root, serverName)`, keyed off `ctx[Context.root]` — the
 * same ownership pattern as the namespace reservations
 * (`src/index.ts:41-45`). Quarantined children, per-key tombstones, capacity
 * counters, and the generation counter live here so a same-name remount
 * (plugin rescan disposes the instance fiber) inherits them and an
 * unconfirmed child is never orphaned across remounts.
 *
 * Exit observation and kill-ladder continuations are registered as NON-FIBER
 * handles on this record: the process-exit listener is a plain `onclose`
 * assignment on the child client, and the grace → SIGTERM → SIGKILL timers are
 * plain (unref'd) timeouts on the quarantine entry — cordis fiber disposal
 * can never cancel them (round-9 critic P1). A remounting instance re-arms
 * the ladder for every inherited quarantine entry at claim time.
 *
 * Instances release the record only when the name has no live claim AND the
 * record is empty (no quarantine, no tombstones); claim and release are both
 * one synchronous step on the record, so a release never interleaves an
 * in-flight claim. Invariant: `liveReservations ≤ maxChildren`, evaluated in
 * each synchronous reservation step; the `_bootstrap` reservation counts as
 * one. Exit bookkeeping is deliberately NOT generation-fenced (§3a.8): exits
 * always release capacity and lift tombstones.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'

/** Grace after `close()` before the kill ladder escalates to SIGTERM (the SDK's two 2s periods + event budget, §3a.3). */
export const ISOLATION_CLOSE_GRACE_MS = 5_000
/** Grace after SIGTERM before the kill ladder escalates to SIGKILL. */
export const ISOLATION_TERM_GRACE_MS = 5_000

/** Logger face the record uses for ladder/tombstone diagnostics. */
export interface IsolationLog {
  debug(message: string): void
  warn(message: string): void
  error(message: string): void
}

/**
 * One retired-but-unconfirmed child held on the accounting owner. All handles
 * (`close` initiation, exit observation, ladder timers) are fiber-free.
 */
export interface QuarantinedChild {
  /** Reservation identity (per acquisition); also keys the tombstone. */
  readonly id: symbol
  /** Pool key the tombstone blocks (`wsKey`, or `_bootstrap`). */
  readonly key: string
  /** Log/error prefix naming the server (and workspace). */
  readonly label: string
  /** Child pid when the spawn was observed; `null` when not yet known. */
  pid: number | null
  /**
   * Initiate a graceful close of the child's client (idempotent — a no-op
   * after the first call). Retire/re-arm both use it.
   */
  close: () => void
  /** Whether the child's process-exit event has been observed. */
  exited: boolean
  /** Pending kill-ladder timers (non-fiber, unref'd). */
  timers: NodeJS.Timeout[]
}

/** App-scoped accounting record for one isolated server name. */
export interface IsolationAccountingRecord {
  readonly serverName: string
  /**
   * Monotonic generation counter (§3a.8). Capture it at admission; compare
   * before any continuation that mutates pool state (the accounting
   * bookkeeping on this record is the named exemption).
   */
  generation: number
  /** Whether new `acquire` admissions are accepted (§3a.8 fence). */
  admissionOpen: boolean
  /**
   * Live process reservations — entries (connecting/ready) plus quarantined
   * (alive-but-unconfirmed) children plus the `_bootstrap` reservation.
   * Evaluated against `maxChildren` in the synchronous reservation step.
   */
  liveReservations: number
  /** Retired-but-unconfirmed children, by reservation id. */
  readonly quarantine: Map<symbol, QuarantinedChild>
  /** Per-key tombstones blocking a duplicate child, by pool key. */
  readonly tombstones: Map<string, symbol>
  /** Live instance claims (mounts); released only when 0 AND empty. */
  claims: number
  /** Latest claimant's logger (re-armed per mount). */
  logger: IsolationLog | undefined
  /** Change waiters (pin exits, capacity frees, tombstone lifts). */
  readonly waiters: Set<() => void>
}

/** Records per app, keyed off the app root context (like namespace reservations). */
const accountingOwners = new WeakMap<Context, Map<string, IsolationAccountingRecord>>()

/**
 * Claim the app-scoped accounting record for `serverName`, creating it on
 * first mount. Synchronous with the release check (mirroring the
 * `ctx.effect` namespace-reservation pattern) so a release never interleaves
 * an in-flight claim. A remounting instance inherits counters, tombstones,
 * and quarantine as-is, and MUST call {@link rearmQuarantinedChildren} to
 * re-arm inherited kill ladders.
 * @param root - the app root context (`ctx[Context.root]`).
 * @param serverName - the isolated server namespace.
 * @returns the live record.
 */
export function claimIsolationAccounting(root: Context, serverName: string): IsolationAccountingRecord {
  let byName = accountingOwners.get(root)
  if (byName === undefined) {
    byName = new Map()
    accountingOwners.set(root, byName)
  }
  let record = byName.get(serverName)
  if (record === undefined) {
    record = {
      serverName,
      generation: 0,
      admissionOpen: false,
      liveReservations: 0,
      quarantine: new Map(),
      tombstones: new Map(),
      claims: 0,
      logger: undefined,
      waiters: new Set(),
    }
    byName.set(serverName, record)
  }
  record.claims += 1
  return record
}

/** The record's owning map entry, for the release path. */
function ownerMap(root: Context): Map<string, IsolationAccountingRecord> | undefined {
  return accountingOwners.get(root)
}

/**
 * Drop one instance claim. The record is released only when no claim remains
 * AND the record is empty (no quarantine, no tombstones) — an unconfirmed
 * child keeps the record alive past fiber disposal (§3a owner rule). One
 * synchronous step; never interleaves a claim.
 * @param root - the app root context the record was claimed from.
 */
export function releaseIsolationAccounting(root: Context, record: IsolationAccountingRecord): void {
  record.claims -= 1
  maybeRelease(root, record)
}

/** Delete the record when it holds neither claims nor unconfirmed children. */
function maybeRelease(root: Context, record: IsolationAccountingRecord): void {
  if (record.claims > 0) return
  if (record.quarantine.size > 0 || record.tombstones.size > 0) return
  ownerMap(root)?.delete(record.serverName)
}

/**
 * Test/diagnostic peek: the claim-free read of one app-scoped record, or
 * `undefined` when none is live (released or never mounted).
 */
export function peekIsolationAccounting(root: Context, serverName: string): IsolationAccountingRecord | undefined {
  return ownerMap(root)?.get(serverName)
}

/** Re-arm inherited quarantine kill ladders at a same-name remount (§3a owner rule, one synchronous step after claim). */
export function rearmInheritedQuarantine(record: IsolationAccountingRecord): void {
  for (const child of record.quarantine.values()) {
    if (!child.exited) armKillLadder(record, child)
  }
}

/**
 * Begin a teardown: synchronously bump the generation and close admission
 * (§3a.8). Every pool-state continuation captured on an earlier generation
 * aborts on mismatch; only this record's exit bookkeeping stays unfenced.
 * @returns the new generation.
 */
export function beginIsolationTeardown(record: IsolationAccountingRecord): number {
  record.generation += 1
  record.admissionOpen = false
  return record.generation
}

/**
 * One synchronous capacity step (§3a.1): reserve a live-process slot iff the
 * invariant `liveReservations ≤ maxChildren` still holds after taking it.
 * @param record - the app-scoped record.
 * @param maxChildren - the configured cap (defaults 8).
 * @returns whether the reservation was taken.
 */
export function reserveCapacity(record: IsolationAccountingRecord, maxChildren: number): boolean {
  if (record.liveReservations >= maxChildren) return false
  record.liveReservations += 1
  return true
}

/**
 * Release a reservation that never produced a process (creation classes 9a
 * and 9c: spawn-throws / prep-cancelled — synchronous, no tombstone).
 */
export function releaseCapacity(record: IsolationAccountingRecord): void {
  record.liveReservations -= 1
  notifyChange(record)
}

/**
 * Retire one child into quarantine and lay its key's tombstone — one
 * synchronous step with the pool's identity-checked map removal (§3a.2). The
 * tombstone blocks a duplicate child for the key until the process-exit
 * event confirms the old one gone (§3a.3). Arms the exit watch and the
 * kill ladder as non-fiber handles on the record.
 * @param root - the app root context (owns the record past remounts).
 * @param record - the app-scoped record.
 * @param child - the retired child's fiber-free handles.
 */
export function retireChild(record: IsolationAccountingRecord, child: QuarantinedChild): void {
  record.quarantine.set(child.id, child)
  record.tombstones.set(child.key, child.id)
  child.close()
  armKillLadder(record, child)
}

/**
 * Arm (or re-arm) the exit watch and the grace → SIGTERM → SIGKILL ladder for
 * one quarantined child. Called at retire time AND by a remounting instance
 * for every inherited quarantine entry (§3a owner rule) — timers are
 * cancelled and rescheduled, never stranded mid-ladder. Exit observation
 * itself rides the `onclose` closure assigned at spawn (which calls
 * {@link confirmChildExit}); it survives fiber disposal untouched.
 */
export function armKillLadder(record: IsolationAccountingRecord, child: QuarantinedChild): void {
  for (const timer of child.timers) clearTimeout(timer)
  child.timers = []
  if (child.exited) return
  const warn = (message: string): void => record.logger?.warn(message)
  const sendSignal = (signal: 'SIGTERM' | 'SIGKILL', reason: string): void => {
    if (child.pid === null) return
    try {
      process.kill(child.pid, signal)
      warn(`${child.label}: ${signal} sent to ${reason} child pid ${child.pid} (reservation key "${child.key}")`)
    } catch {
      // ESRCH/EPERM: process gone or unsignalable — the exit event (or its
      // absence) decides; a timeout never frees a reservation (§3a.3).
    }
  }
  // Non-fiber, unref'd ladder steps: close grace → SIGTERM → grace → SIGKILL;
  // after SIGKILL nothing schedules — the reservation holds until a real
  // exit event (§3a.3: a timeout never frees a reservation).
  schedule(child, ISOLATION_CLOSE_GRACE_MS, () => {
    if (child.exited) return
    sendSignal('SIGTERM', 'unresponsive')
    schedule(child, ISOLATION_TERM_GRACE_MS, () => {
      if (child.exited) return
      sendSignal('SIGKILL', 'SIGTERM-ignoring')
    })
  })
}

/** A pending ladder step that must never hold the process open on its own. */
function schedule(child: QuarantinedChild, delayMs: number, run: () => void): void {
  const timer = setTimeout(run, delayMs)
  timer.unref()
  child.timers.push(timer)
}

/**
 * Confirmed-close accounting (§3a.3): invoked from the child's process-exit
 * observation (a plain, fiber-free closure). Deliberately NOT generation
 * fenced (§3a.8 exemption): old-generation exits always free capacity, lift
 * tombstones, and clear the ladder — fencing would strand reservations.
 * @param root - the app root context the record lives on.
 * @param id - the retiring reservation identity.
 */
export function confirmChildExit(root: Context, record: IsolationAccountingRecord, id: symbol): void {
  const child = record.quarantine.get(id)
  if (child === undefined || child.exited) return
  child.exited = true
  for (const timer of child.timers) clearTimeout(timer)
  child.timers = []
  record.quarantine.delete(id)
  if (record.tombstones.get(child.key) === id) record.tombstones.delete(child.key)
  record.liveReservations -= 1
  record.logger?.debug(`${child.label}: exit observed for quarantined child (reservation key "${child.key}") — capacity freed, tombstone lifted`)
  notifyChange(record)
  maybeRelease(root, record)
}

/** Wake every queued acquisition waiter (capacity freed / tombstone lifted / pin released). */
export function notifyChange(record: IsolationAccountingRecord): void {
  if (record.waiters.size === 0) return
  const waiters = [...record.waiters]
  record.waiters.clear()
  for (const wake of waiters) wake()
}

/**
 * Wait for the next accounting change or the deadline — whichever first.
 * Used by §3a.1 no-victim queuing and tombstone waits. `signal` aborting
 * resolves early so the caller can re-check its own budget.
 */
export function waitForChange(record: IsolationAccountingRecord, signal: AbortSignal, deadlineMs: number): Promise<void> {
  return new Promise((resolveReady) => {
    const remaining = deadlineMs - Date.now()
    if (remaining <= 0 || signal.aborted) {
      resolveReady()
      return
    }
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      record.waiters.delete(wake)
      signal.removeEventListener('abort', onAbort)
      clearTimeout(timer)
      resolveReady()
    }
    const wake = (): void => finish()
    const onAbort = (): void => finish()
    const timer = setTimeout(finish, remaining)
    timer.unref()
    record.waiters.add(wake)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
