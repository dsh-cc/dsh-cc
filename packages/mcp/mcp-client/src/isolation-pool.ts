/**
 * Layer B of workspace-isolated MCP servers
 * (docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md §3/§3a): the
 * pool facade — teardown/reconnect semantics, child creation with the
 * §3a.8a commit points and §3a.9 failure classes, the per-entry
 * transport-only supervisor, listChanged dispatch suspension, and the idle
 * reaper. The §3a.1–4 acquisition state machine lives in
 * isolation-lifecycle.ts, accounting on the app-scoped owner in
 * isolation-accounting.ts, spawn + binding proof in isolation-spawn.ts, the
 * Layer A driver in isolation-bootstrap.ts, dispatch in isolation-routing.ts.
 *
 * @module
 */

import { existsSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { ResolvedReconnectPolicy } from './connection.ts'
import type { StdioConfig } from './index.ts'
import { captureToolFingerprints } from './isolation-binding.ts'
import type { IsolationAccountingRecord } from './isolation-accounting.ts'
import {
  beginIsolationTeardown,
  confirmChildExit,
  notifyChange,
  releaseCapacity,
  reserveCapacity,
  waitForChange,
} from './isolation-accounting.ts'
import {
  type IsolationOutcome,
  type ResolvedIsolationConfig,
  PoolAcquireError,
  PoolReplacedError,
} from './isolation-config.ts'
import { runLayerABootstrap } from './isolation-bootstrap.ts'
import type { IsolationSurface } from './isolation-bootstrap.ts'
import { IsolationRouter } from './isolation-routing.ts'
import { AcquisitionEngine } from './isolation-lifecycle.ts'
import type { PoolEntry } from './isolation-lifecycle.ts'
import { assertGeneration, expandHomeLinks, rawToolNames, spawnIsolatedChild } from './isolation-spawn.ts'
import type { ToolBridgeOptions } from './tools.ts'
import { emptyToolGeneration, listToolsUncached } from './tools.ts'
import type { StagedHomeBuild } from './isolation-home.ts'
import { commitStagedHome, discardStagedHome, expandSentinels, prepareStagedHome } from './isolation-home.ts'

/** Pool dependencies captured once per mount. */
export interface IsolationPoolDeps {
  ctx: Context
  config: StdioConfig
  iso: ResolvedIsolationConfig
  record: IsolationAccountingRecord
  root: Context
  reconnect: ResolvedReconnectPolicy
  /** Args after `bindIsolationArgv` sanitization (`--project-from-cwd` removed). */
  args: string[]
}

/**
 * The workspace-isolated pool for one mounted server: Layer B lifecycle
 * glue plus the Layer A surface shell. Instances are disposable per mount;
 * quarantine, tombstones, and counters outlive them on the app-scoped
 * accounting record.
 */
export class IsolationPool {
  private readonly ctx: Context
  private readonly config: StdioConfig
  private readonly iso: ResolvedIsolationConfig
  private readonly record: IsolationAccountingRecord
  private readonly root: Context
  private readonly reconnectPolicy: ResolvedReconnectPolicy
  private readonly args: string[]
  private readonly label: string
  /** The §3a.1–4 acquisition state machine and this generation's entries map. */
  private readonly engine: AcquisitionEngine
  /** The Layer A static surface (post-`denyTools`); rebuilt only on mount/reconnect. */
  private isolated: IsolationSurface = { surface: emptyToolGeneration(), names: new Set(), fingerprints: new Map() }
  /** The Layer C router (binds bridged + registry paths). */
  private readonly router: IsolationRouter
  /** Permanently torn down (fiber disposal); nothing re-arms after this. */
  private disposed = false
  /** Idle reaper arming (§3a.5). */
  private reaperTimer: NodeJS.Timeout | undefined

  constructor(deps: IsolationPoolDeps) {
    this.ctx = deps.ctx
    this.config = deps.config
    this.iso = deps.iso
    this.record = deps.record
    this.root = deps.root
    this.reconnectPolicy = deps.reconnect
    this.args = deps.args
    this.label = `mcp-client(${this.config.serverName})`
    this.engine = new AcquisitionEngine({
      record: this.record,
      iso: this.iso,
      label: this.label,
      isDisposed: () => this.disposed,
      startCreate: entry => { void this.createChild(entry) },
      armReaper: () => { this.armReaper() },
    })
    this.router = new IsolationRouter({
      config: this.config,
      iso: this.iso,
      label: this.label,
      acquirePinned: (wsKey, signal) => this.acquirePinned(wsKey, signal),
      surfaceNames: () => this.isolated.names,
      surfaceFingerprints: () => this.isolated.fingerprints,
    })
  }

  // ====================================================================
  // Layer A bootstrap orchestration (driver in isolation-bootstrap.ts)
  // ====================================================================

  /** Bootstrap + surface registration attempt; never rejects (mirrors ConnectionOutcome). */
  async bootstrap(): Promise<IsolationOutcome> {
    try {
      this.isolated = await runLayerABootstrap(this.bootstrapDeps(), this.executorFactoryOf())
      return {}
    } catch (error) {
      return { error }
    }
  }

  private bootstrapDeps(): Parameters<typeof runLayerABootstrap>[0] {
    return { ctx: this.ctx, config: this.config, iso: this.iso, record: this.record, root: this.root, args: this.args, label: this.label }
  }

  /** The routing executor factory the surface builds with (tools.ts seam). */
  private executorFactoryOf(): NonNullable<ToolBridgeOptions['executorFactory']> {
    return (_client, rawName, taskRequired, opts) => this.router.createRoutingExecutor(rawName, taskRequired, opts)
  }

  // ====================================================================
  // Teardown / reconnect (§2)
  // ====================================================================

  /**
   * `disconnect()` semantics (Design §2): synchronously fence the generation
   * and close admission, cancel waiters + timers + in-flight builds in the
   * same step (§3a.8), bounded pin drain (`drainTimeoutMs`), force-retire
   * hold-outs with the write-indeterminate error, retire every entry per
   * §3a.2–3 (tombstones/quarantine/counters persist on the owner), dispose
   * the Layer A surface generation.
   */
  async teardown(): Promise<void> {
    if (this.disposed) return
    beginIsolationTeardown(this.record)
    if (this.reaperTimer !== undefined) {
      clearTimeout(this.reaperTimer)
      this.reaperTimer = undefined
    }
    for (const entry of this.engine.entries.values()) {
      for (const timer of entry.timers) clearTimeout(timer)
      entry.timers = []
    }
    this.engine.cancelConnectingWaiters()
    notifyChange(this.record) // waiters wake and re-check into the fence

    // Bounded drain (§2): in-flight calls finish or the deadline passes.
    const drainDeadline = Date.now() + this.iso.drainTimeoutMs
    while ([...this.engine.entries.values()].some(entry => entry.pins > 0 || entry.inFlight.size > 0) && Date.now() < drainDeadline) {
      await waitForChange(this.record, new AbortController().signal, drainDeadline)
    }

    // Hold-outs at the drain deadline: error in-flight calls with the
    // write-indeterminate wording and force-retire — no call is silently
    // re-routed (§2).
    for (const entry of this.engine.entries.values()) {
      if (entry.pins > 0 || entry.inFlight.size > 0) {
        entry.forceAborted = true
        for (const controller of entry.inFlight) controller.abort(new Error('pool teardown'))
      }
    }
    this.engine.retireAllAndClear()

    // Dispose the Layer A generation (occupied names release before any re-register).
    for (const dispose of this.isolated.surface.disposers.values()) dispose()
    this.isolated = { surface: emptyToolGeneration(), names: new Set(), fingerprints: new Map() }
  }

  /** Fiber-teardown flavor: after this, nothing re-arms the pool. */
  async teardownDisposed(): Promise<void> {
    await this.teardown()
    this.disposed = true
  }

  /**
   * `reconnect()` semantics (Design §2): full disconnect semantics first —
   * admission stops, pins drain, hold-outs error and force-retire, the old
   * Layer A generation disposes BEFORE re-registering — then the bootstrap
   * re-runs against the (now empty) entries map. Quarantine/tombstones/
   * counters/generation are inherited from the accounting owner unchanged.
   */
  async reconnectCycle(): Promise<IsolationOutcome> {
    if (this.disposed) {
      return { error: new Error(`${this.label}: pool is disposed — /mcp reconnect is unavailable after unmount`) }
    }
    await this.teardown()
    this.record.admissionOpen = true
    return await this.bootstrap()
  }

  // ====================================================================
  // Acquisition + child creation (§3a lifecycle, engine in isolation-lifecycle.ts)
  // ====================================================================

  /** Acquire one pinned entry (§3a.1–4); the router binds this channel. */
  async acquirePinned(wsKey: string, signal: AbortSignal): Promise<{ entry: PoolEntry; release: () => void }> {
    return await this.engine.acquirePinned(wsKey, signal)
  }

  /**
   * The §3a.8a creation continuation: preparation (staging dir, normalized
   * config copy, homeLinks) shares the entry's reservation identity; fences
   * sit at the two commit points — the config rename and the spawn
   * initiation — each as one synchronous step with the generation check. A
   * fence hit cancels the build (9c); spawn-throws is 9a; process-present
   * startup failure is 9b (retire per rules 2–3).
   */
  private async createChild(entry: PoolEntry): Promise<void> {
    let build: StagedHomeBuild | undefined
    try {
      const wsKey = entry.key
      const expandedSource = this.iso.configSource === undefined ? undefined : expandSentinels(this.iso.configSource)
      if (expandedSource !== undefined && !existsSync(expandedSource)) {
        this.ctx.logger.debug(`${this.label}: configSource declared but unresolved at spawn — child starts with serena defaults (the mount-time warn fired at activation; Design §6)`)
      }
      // Preparation: no fence mid-build (§3a.8a).
      build = await prepareStagedHome({
        serverName: this.config.serverName,
        key: wsKey,
        generation: entry.generation,
        ...(expandedSource !== undefined && existsSync(expandedSource) ? { configSource: expandedSource } : {}),
        ...(this.iso.configName !== undefined ? { configName: this.iso.configName } : {}),
        homeLinks: expandHomeLinks(this.iso.homeLinks),
      })

      // COMMIT POINT 1 (one synchronous step with the fence, §3a.8a).
      this.fenceEntry(entry)
      commitStagedHome(build)

      // COMMIT POINT 2 (one synchronous step with the fence, §3a.8a): the
      // generation check and the spawn initiation — connect()'s first
      // synchronous effect is the child-process spawn. The entry carries the
      // half-built child (SpawnTrack) so retire/classify paths see the live
      // client/pid exactly as they progress.
      this.fenceEntry(entry)
      const deadline = Date.now() + this.iso.acquireTimeoutMs
      const listed = await spawnIsolatedChild(this.spawnDeps(), wsKey, entry, {
        onExit: () => { this.onChildExit(entry) },
        onListChanged: () => { this.onToolListChanged(entry) },
      })
      if (Date.now() > deadline) {
        throw new PoolAcquireError(`${entry.label}: the ${this.iso.acquireTimeoutMs}ms acquisition budget expired during handshake/proof`)
      }

      // READY-PUBLISH fence (one synchronous step, §3a.8); the last
      // completed list pins the fingerprints Layer C compares against (§5.3).
      this.fenceEntry(entry)
      entry.toolNames = rawToolNames(listed)
      entry.fingerprints = captureToolFingerprints(this.config.serverName, listed)
      entry.state = 'ready'
      entry.stableAt = Date.now()
      entry.readyDeferred.resolve(entry)
      this.armReaper()
    } catch (error) {
      this.failCreation(entry, build, error)
    }
  }

  private spawnDeps(): Parameters<typeof spawnIsolatedChild>[0] {
    return { ctx: this.ctx, config: this.config, iso: this.iso, args: this.args, label: this.label }
  }

  /** The entry-local fence: generation match AND no local cancellation. */
  private fenceEntry(entry: PoolEntry): void {
    if (entry.cancelled) {
      throw new PoolReplacedError(`${entry.label}: pool replaced while work was in flight — retry after the new generation opens (generation fence, §3a.8)`)
    }
    assertGeneration(this.record, entry.generation, entry.label)
  }

  /** §3a.9 creation-failure cleanup, three classes. */
  private failCreation(entry: PoolEntry, build: StagedHomeBuild | undefined, error: unknown): void {
    discardStagedHome(build ?? { homeDir: '', stagingPath: undefined, configName: undefined })
    entry.readyDeferred.reject(error instanceof Error ? error : new Error(String(error)))
    if (entry.state !== 'connecting') return // the teardown retire path owns it
    if (entry.pid !== null) {
      // 9b: process created, startup failed (handshake timeout, pin-activation
      // failure, binding-proof failure, early crash) — retire per rules 2–3;
      // the tombstone holds until the process-exit event.
      this.engine.retireEntry(entry)
    } else {
      // 9a/9c: no process (spawn-throws / prep-cancelled) — release the
      // reservation synchronously, remove the entry by identity, NO
      // tombstone (an earlier same-key tombstone is untouched).
      if (entry.client !== undefined) void entry.client.close().catch(() => {})
      if (entry.reservationHeld) {
        entry.reservationHeld = false
        releaseCapacity(this.record)
      }
      this.engine.removeEntryByIdentity(entry)
    }
    notifyChange(this.record)
  }

  // ====================================================================
  // Exit observation + the per-entry transport-only supervisor
  // ====================================================================

  /**
   * Child process-exit routing (§3a.3). Accounting bookkeeping is NEVER
   * fenced: exits of any generation free capacity, lift tombstones, and
   * clear the ladder (§3a.8 exemption). The supervisor part IS fenced.
   */
  private onChildExit(entry: PoolEntry): void {
    if (entry.exitObserved) return
    entry.exitObserved = true
    if (entry.reservationHeld) {
      entry.reservationHeld = false
      if (entry.quarantined) {
        confirmChildExit(this.root, this.record, entry.id)
      } else {
        releaseCapacity(this.record)
      }
      notifyChange(this.record)
    }
    // Supervisor part: fenced, transport-only (never touches shared registries).
    if (this.disposed || entry.generation !== this.record.generation) return
    if (entry.state !== 'ready' || entry.down) return
    entry.down = true
    entry.fingerprints = undefined
    entry.client = undefined
    this.scheduleEntryReconnect(entry)
  }

  /** Bounded-exponential supervisor reconnect for one down entry (the configured policy applies; the stability window closes the outage). */
  private scheduleEntryReconnect(entry: PoolEntry): void {
    const policy = this.reconnectPolicy
    // A child that stayed up past the stability window (maxDelayMs) closed
    // the previous outage: start a fresh attempt budget.
    if (entry.stableAt !== undefined && Date.now() - entry.stableAt >= policy.maxDelayMs) entry.attempts = 0
    entry.attempts += 1
    if (!policy.enabled || entry.attempts > policy.maxAttempts) {
      entry.state = 'closed'
      entry.closedError = `${entry.label}: supervisor exhausted after reconnect attempts — this workspace's calls error until /mcp reconnect; other keys are unaffected (§6 crash-loop row)`
      this.ctx.logger.error(entry.closedError)
      if (this.engine.entries.get(entry.key) !== entry) this.engine.entries.set(entry.key, entry)
      notifyChange(this.record)
      return
    }
    const attempt = entry.attempts
    const delay = Math.min(policy.maxDelayMs, policy.initialDelayMs * 2 ** (attempt - 1))
    const timer = setTimeout(() => {
      entry.timers = entry.timers.filter(t => t !== timer)
      void this.reconnectEntry(entry)
    }, delay)
    timer.unref()
    entry.timers.push(timer)
  }

  /** One reconnect attempt for a down entry (fenced; capacity-competitive). */
  private async reconnectEntry(entry: PoolEntry): Promise<void> {
    try {
      assertGeneration(this.record, entry.generation, entry.label)
      if (this.disposed || entry.state !== 'ready' || !entry.down) return
      if (!reserveCapacity(this.record, this.iso.maxChildren)) {
        // Capacity competition treats "full" as a failed attempt (backoff
        // continues toward exhaustion, §6 crash-loop row).
        this.scheduleEntryReconnect(entry)
        return
      }
      entry.reservationHeld = true
      // Spawn directly into the entry (SpawnTrack): every observer — retire,
      // classify — sees the live client/pid exactly as they progress.
      entry.client = undefined
      entry.pid = null
      const listed = await spawnIsolatedChild(this.spawnDeps(), entry.key, entry, {
        onExit: () => { this.onChildExit(entry) },
        onListChanged: () => { this.onToolListChanged(entry) },
      })
      assertGeneration(this.record, entry.generation, entry.label)
      entry.exitObserved = false
      entry.toolNames = rawToolNames(listed)
      entry.fingerprints = captureToolFingerprints(this.config.serverName, listed)
      entry.down = false
      entry.stableAt = Date.now()
      this.ctx.logger.info(`${entry.label}: reconnected after a supervisor outage`)
      notifyChange(this.record)
      this.armReaper()
    } catch (error) {
      if (entry.generation !== this.record.generation || this.disposed) return
      if (entry.pid !== null && entry.client !== undefined) {
        // A process escaped into the world: close it through the SDK's own
        // ladder; its exit event frees the reservation via onChildExit.
        void entry.client.close().catch(() => {})
      } else if (entry.reservationHeld && entry.client === undefined) {
        entry.reservationHeld = false
        releaseCapacity(this.record)
      }
      this.ctx.logger.warn(`${entry.label}: reconnect attempt failed: ${String(error)}`)
      if (entry.state === 'ready' && entry.down) this.scheduleEntryReconnect(entry)
    }
  }

  /** §3a.6: a tools/listChanged suspends dispatch on the entry until re-list + fingerprint refresh completes. */
  private onToolListChanged(entry: PoolEntry): void {
    if (this.disposed || entry.generation !== this.record.generation) return
    if (entry.state !== 'ready' || entry.down || entry.client === undefined) return
    if (entry.refresh !== undefined) return
    const client = entry.client
    entry.refresh = (async () => {
      try {
        const listed: unknown[] = []
        let cursor: string | undefined
        do {
          const response = await listToolsUncached(client, cursor)
          listed.push(...response.tools)
          cursor = response.nextCursor
        } while (cursor)
        if (entry.generation !== this.record.generation) return
        entry.toolNames = rawToolNames(listed)
        entry.fingerprints = captureToolFingerprints(this.config.serverName, listed)
      } catch (error) {
        // The §5 guard covers the last completed re-list: keep serving it.
        this.ctx.logger.warn(`${entry.label}: tools/listChanged refresh failed — keeping last good fingerprints: ${String(error)}`)
      } finally {
        entry.refresh = undefined
        this.armReaper()
      }
    })()
  }

  // ====================================================================
  // Idle reaper (§3a.5)
  // ====================================================================

  /** Arm the reaper (fenced continuation: it compares its captured generation before walking, §3a.8). */
  private armReaper(): void {
    if (this.reaperTimer !== undefined || this.disposed) return
    const g = this.record.generation
    const timer = setTimeout(() => {
      this.reaperTimer = undefined
      this.reap(g)
    }, Math.min(this.iso.idleTtlMs, MAX_TIMER_DELAY_MS))
    timer.unref()
    this.reaperTimer = timer
  }

  /** §3a.5: the reaper walks ready/pin-0/idle entries through the same retire path. */
  private reap(g: number): void {
    if (this.disposed || this.record.generation !== g) return
    const now = Date.now()
    let nextWake = Number.POSITIVE_INFINITY
    for (const entry of this.engine.entries.values()) {
      if (entry.state !== 'ready' || entry.pins > 0 || entry.down || entry.refresh !== undefined) continue
      const expiry = entry.lastUsed + this.iso.idleTtlMs
      if (expiry <= now) {
        this.engine.retireEntry(entry)
      } else {
        nextWake = Math.min(nextWake, expiry - now)
      }
    }
    if (Number.isFinite(nextWake)) {
      const timer = setTimeout(() => {
        this.reaperTimer = undefined
        this.reap(g)
      }, Math.min(nextWake, MAX_TIMER_DELAY_MS))
      timer.unref()
      this.reaperTimer = timer
    }
    notifyChange(this.record)
  }

  // ====================================================================
  // Layer C bridging + mount-time introspection
  // ====================================================================

  /** Layer C routed call (bridged executors and the registry path share this). */
  async routeCall(rawName: string, argsObj: Record<string, unknown>, options: { agent: unknown; signal?: AbortSignal; timeoutMs?: number }): Promise<Record<string, unknown>> {
    return await this.router.routeCall(rawName, argsObj, options)
  }

  /** The registry control surface (§2): deny filter + surface membership, then route. */
  registryCallTool(rawName: string, args: Record<string, unknown>, options: { agent?: unknown; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    return this.router.registryCallTool(rawName, args, options)
  }

  /** Eager/deferred counts of the live surface. */
  toolBreakdown(): { eager: number; deferred: number } {
    return { eager: this.isolated.surface.eagerCount, deferred: this.isolated.surface.deferredCount }
  }

  /** Registered surface size (0 before a completed bootstrap). */
  get surfaceSize(): number {
    return this.isolated.surface.disposers.size
  }
}
