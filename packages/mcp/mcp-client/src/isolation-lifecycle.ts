/**
 * The §3a acquisition state machine for the workspace-isolated pool
 * (docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md §3a rules 1–4):
 * single-flight per key, tombstone queuing, the synchronous capacity/victim
 * steps, no-victim queuing on pin-release/quarantine-exit, identity-checked
 * retire into quarantine with the key's tombstone — all inside one end-to-end
 * `acquireTimeoutMs` budget plus the caller signal. The owning entries map is
 * held here so the pool's teardown can retire everything and discard it
 * wholesale (§3a.7).
 *
 * @module
 */

import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { IsolationAccountingRecord } from './isolation-accounting.ts'
import { notifyChange, releaseCapacity, reserveCapacity, retireChild, waitForChange } from './isolation-accounting.ts'
import {
  type ResolvedIsolationConfig,
  PoolAcquireError,
  PoolReconnectingError,
  PoolReplacedError,
} from './isolation-config.ts'

/** Entry lifecycle states (§3a): tombstones + quarantine ride the accounting owner. */
export type EntryState = 'connecting' | 'ready' | 'retiring' | 'closed'

/** One pool entry: one workspace key, one child, one transport-only supervisor. */
export interface PoolEntry {
  /** Reservation identity; keys quarantine/tombstones. */
  readonly id: symbol
  /** Canonical workspace key. */
  readonly key: string
  /** Log/error prefix naming server + workspace. */
  readonly label: string
  state: EntryState
  /** The accounting generation this entry belongs to (captured at creation, §3a.8). */
  readonly generation: number
  /** Single-flight: settles when spawn+handshake+list+proof complete, with the creation error otherwise. */
  readonly readyDeferred: PromiseWithResolvers<PoolEntry>
  /** §3a.8 cancellation for the shared creation continuation. */
  cancelled: boolean
  /** In-flight routed calls (bounded drain counts these). */
  pins: number
  /** Live client when a process exists. */
  client: Client | undefined
  /** Child pid (kill-ladder target). */
  pid: number | null
  /** Live-process reservation still held by this entry. */
  reservationHeld: boolean
  /** Retired into quarantine (exit bookkeeping routes to confirmChildExit). */
  quarantined: boolean
  /** The child's process-exit event has been observed. */
  exitObserved: boolean
  /** Raw tool names from the last completed tools/list. */
  toolNames: Set<string>
  /** Per-tool fingerprints from the last completed tools/list (§5.3). */
  fingerprints: Map<string, string> | undefined
  /** A tools/listChanged re-list in flight (§3a.6 dispatch suspension). */
  refresh: Promise<void> | undefined
  /** Supervisor-down reconnect window: routed calls fail fast (§3a.6). */
  down: boolean
  /** Crash-loop terminal state text (§6: this workspace errors; other keys unaffected). */
  closedError: string | undefined
  /** Consecutive failed reconnect attempts in the current outage (a child stable past maxDelayMs closes the outage). */
  attempts: number
  /** When the current child generation came up; resets the outage budget after the stability window. */
  stableAt: number | undefined
  /** Last ready-use time (LRU victim order + idle TTL). */
  lastUsed: number
  /** Per-entry backoff timers (cleared by the §3a.8 teardown's synchronous step). */
  timers: NodeJS.Timeout[]
  /** Per-call abort controllers for drain-deadline force-retire (§2). */
  inFlight: Set<AbortController>
  /** Teardown force-aborted this entry's in-flight calls. */
  forceAborted: boolean
  /** Kill-ladder timers while quarantined (non-fiber, re-armed on remount). */
  ladder: NodeJS.Timeout[]
}

/** Engine dependencies (pool-captured). */
export interface AcquisitionEngineDeps {
  record: IsolationAccountingRecord
  iso: ResolvedIsolationConfig
  /** `mcp-client(<serverName>)` label for error text. */
  label: string
  /** Whether the owning pool is beyond reclamation (fiber disposal). */
  isDisposed(): boolean
  /** Kick the §3a.8a creation continuation for a freshly-registered connecting entry. */
  startCreate(entry: PoolEntry): void
  /** Re-arm the idle reaper (§3a.5) on pin/unpin transitions. */
  armReaper(): void
}

/**
 * The acquisition engine: owns the entries map and every admission decision
 * around it. All reservation/capacity/victim steps are synchronous.
 */
export class AcquisitionEngine {
  /** This generation's entries; whittled to nothing on teardown (§3a.7). */
  readonly entries = new Map<string, PoolEntry>()

  constructor(private readonly deps: AcquisitionEngineDeps) {}

  private get record(): IsolationAccountingRecord {
    return this.deps.record
  }

  private get iso(): ResolvedIsolationConfig {
    return this.deps.iso
  }

  private get label(): string {
    return this.deps.label
  }

  /**
   * Acquire one pinned entry for `wsKey` (§3a.1–4), one end-to-end
   * `acquireTimeoutMs` budget plus the caller signal covering tombstone
   * waits, victim-close waits, no-victim queuing, child start, the MCP
   * handshake, and the binding proof. Single-flight per key shares the
   * connecting entry; §3a.8 fences re-check the captured generation on wake.
   */
  async acquirePinned(wsKey: string, signal: AbortSignal): Promise<{ entry: PoolEntry; release: () => void }> {
    if (this.deps.isDisposed()) {
      throw new PoolAcquireError(`${this.label}: pool is disposed — the server was unmounted`)
    }
    const g = this.record.generation
    if (!this.record.admissionOpen) {
      throw new PoolAcquireError(`${this.label}: isolated server admission is closed (disconnected) — /mcp reconnect re-arms it`)
    }
    const deadline = Date.now() + this.iso.acquireTimeoutMs
    for (;;) {
      // §3a.8: waiters queued at the increment wake into this fence.
      if (this.record.generation !== g || !this.record.admissionOpen) {
        throw new PoolReplacedError(`${this.label}: pool replaced while waiting — acquisition cancelled by the generation fence (§3a.8)`)
      }
      if (signal.aborted) throw new PoolAcquireError(this.acquireBudgetText(wsKey, 'the caller signal aborted'))
      if (deadline - Date.now() <= 0) {
        throw new PoolAcquireError(this.acquireBudgetText(wsKey, `the ${this.iso.acquireTimeoutMs}ms acquisition budget expired`))
      }

      const existing = this.entries.get(wsKey)
      if (existing !== undefined) {
        if (existing.state === 'closed') {
          throw new PoolAcquireError(existing.closedError ?? this.acquireBudgetText(wsKey, 'the entry is closed'))
        }
        if (existing.state === 'retiring') {
          // Retire removes the entry by identity in the same synchronous
          // step, so a lingering 'retiring' read is unreachable in practice;
          // if it ever happened, the safe semantics equal the tombstone wait.
          await waitForChange(this.record, signal, deadline)
          continue
        }
        if (existing.down) {
          // §3a.6: reconnect windows fail immediately with a retryable error.
          throw new PoolReconnectingError(`${existing.label}: workspace "${wsKey}" reconnecting — retry the call`)
        }
        if (existing.state === 'connecting') {
          // §3a.1: single-flight per key — share the in-flight creation.
          const entry = await this.shareEntry(existing, signal, deadline)
          if (entry.state === 'ready' && !entry.down) return this.pin(entry)
          continue
        }
        if (existing.state === 'ready') {
          return this.pin(existing)
        }
      } else {
        if (this.record.tombstones.has(wsKey)) {
          // §3a.1: never a second child for one key while another is
          // alive-but-unconfirmed — queue behind the tombstone.
          await waitForChange(this.record, signal, deadline)
          continue
        }
        if (!reserveCapacity(this.record, this.iso.maxChildren)) {
          // §3a.2 victim step (ready + pin==0 + LRU); no victim ⇒ queue on
          // pin-release/quarantine-exit under the same budget (§3a.1, §3a.3:
          // a timeout never frees a reservation).
          const victim = this.pickVictim()
          if (victim !== undefined) this.retireEntry(victim)
          await waitForChange(this.record, signal, deadline)
          continue
        }
        // Reserved: create the connecting entry synchronously (single-flight
        // anchor), kick its creation, and share it via the loop.
        const entry = this.createEntry(wsKey, g)
        this.entries.set(wsKey, entry)
        this.deps.startCreate(entry)
      }
    }
  }

  /** Synchronous pin + LRU stamp (§3a.1); release notifies capacity waiters and re-arms the reaper. */
  private pin(entry: PoolEntry): { entry: PoolEntry; release: () => void } {
    entry.pins += 1
    entry.lastUsed = Date.now()
    this.deps.armReaper()
    let released = false
    return {
      entry,
      release: () => {
        if (released) return
        released = true
        entry.pins -= 1
        entry.lastUsed = Date.now()
        notifyChange(this.record)
        this.deps.armReaper()
      },
    }
  }

  /** Share a connecting entry's creation under budget + caller signal (§3a.1, §3a.4). */
  private async shareEntry(entry: PoolEntry, signal: AbortSignal, deadline: number): Promise<PoolEntry> {
    return await new Promise<PoolEntry>((resolvePromise, rejectPromise) => {
      let settled = false
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        fn()
      }
      const onAbort = (): void => finish(() => rejectPromise(new PoolAcquireError(this.acquireBudgetText(entry.key, 'the caller signal aborted'))))
      const timer = setTimeout(
        () => finish(() => rejectPromise(new PoolAcquireError(this.acquireBudgetText(entry.key, `the ${this.iso.acquireTimeoutMs}ms acquisition budget expired`)))),
        Math.max(deadline - Date.now(), 0),
      )
      timer.unref()
      signal.addEventListener('abort', onAbort, { once: true })
      entry.readyDeferred.promise.then(
        resolved => finish(() => resolvePromise(resolved)),
        error => finish(() => rejectPromise(error)),
      )
    })
  }

  private acquireBudgetText(wsKey: string, reason: string): string {
    return `${this.label}: cannot acquire a child for workspace "${wsKey}" — ${reason}`
  }

  /** §3a.2 victim selection: ready entries with pin==0, LRU order (refresh/down entries skipped). */
  private pickVictim(): PoolEntry | undefined {
    let victim: PoolEntry | undefined
    for (const entry of this.entries.values()) {
      if (entry.state !== 'ready' || entry.pins > 0 || entry.down || entry.refresh !== undefined) continue
      if (victim === undefined || entry.lastUsed < victim.lastUsed) victim = entry
    }
    return victim
  }

  /**
   * §3a.2 retire: mark retiring, remove from the map by identity, insert into
   * quarantine, and lay the key's tombstone — all in one synchronous step.
   * Entries whose exit was already observed have no reservation to account:
   * they discard without a tombstone (the child is confirmed gone, §3a.3).
   */
  retireEntry(entry: PoolEntry): void {
    if (entry.state === 'retiring') return
    if (entry.state === 'closed') {
      // Exhausted entries carry no reservation: discard-only.
      if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
      return
    }
    const wasConnecting = entry.state === 'connecting'
    entry.state = 'retiring'
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
    if (wasConnecting) {
      entry.cancelled = true
      entry.readyDeferred.reject(new PoolReplacedError(`${entry.label}: acquisition ended — the entry retired before becoming ready (§3a.2)`))
    }
    if (!entry.reservationHeld) return
    if (entry.client === undefined && entry.pid === null) {
      // Pre-spawn (no process to observe — mid-preparation or a fenced
      // spawn): release the reservation synchronously and lay NO tombstone
      // (creation class 9c semantics, §3a.9 — confirmed-close accounting has
      // nothing to observe).
      entry.reservationHeld = false
      releaseCapacity(this.record)
      notifyChange(this.record)
      return
    }
    entry.quarantined = true
    retireChild(this.record, {
      id: entry.id,
      key: entry.key,
      label: entry.label,
      pid: entry.pid,
      close: () => { if (entry.client !== undefined) void entry.client.close().catch(() => {}) },
      exited: entry.exitObserved,
      timers: entry.ladder,
    })
    notifyChange(this.record)
  }

  /** §3a.8 same-step waiter cancellation: reject every connecting entry's single-flight promise. */
  cancelConnectingWaiters(): void {
    for (const entry of this.entries.values()) {
      if (entry.state === 'connecting') {
        entry.cancelled = true
        entry.readyDeferred.reject(new PoolReplacedError(`${entry.label}: pool replaced — acquisition cancelled by the generation fence (§3a.8)`))
      }
    }
  }

  /** Retire every entry per §3a.2–3 and discard the entries map (§3a.7). */
  retireAllAndClear(): void {
    for (const entry of [...this.entries.values()]) this.retireEntry(entry)
    this.entries.clear()
  }

  /** Fail an entry's connecting waiters and remove it by identity (§3a.9a/9c bookkeeping tail). */
  removeEntryByIdentity(entry: PoolEntry): void {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
  }

  private createEntry(wsKey: string, g: number): PoolEntry {
    const readyDeferred = Promise.withResolvers<PoolEntry>()
    // Baseline consumer: the deferred is the single-flight channel, and a
    // rejection with no waiter attached yet must never surface as an
    // unhandled rejection (later waiters still receive it).
    readyDeferred.promise.catch(() => {})
    return {
      id: Symbol(wsKey),
      key: wsKey,
      label: `${this.label} ws=${wsKey}`,
      state: 'connecting',
      generation: g,
      readyDeferred,
      cancelled: false,
      pins: 0,
      client: undefined,
      pid: null,
      reservationHeld: true,
      quarantined: false,
      exitObserved: false,
      toolNames: new Set(),
      fingerprints: undefined,
      refresh: undefined,
      down: false,
      closedError: undefined,
      attempts: 0,
      stableAt: undefined,
      lastUsed: Date.now(),
      timers: [],
      inFlight: new Set(),
      forceAborted: false,
      ladder: [],
    }
  }
}
