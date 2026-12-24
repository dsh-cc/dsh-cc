/**
 * §3a pool lifecycle contract as executable specs (Design verification row 2):
 * single-flight, victim selection with identity-checked quarantine+tombstone,
 * tombstone-held confirmed-close accounting, waiters/budgets, TTL reaper,
 * reconnect windows + supervisor exhaustion, generation-fence traces (incl.
 * teardown-during-build), and the three creation-failure classes — all against
 * REAL fixture children (tests/isolation-fixture-server.ts).
 */

import { existsSync, createWriteStream, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { resolveReconnectPolicy } from '../src/connection.ts'
import {
  IsolationPool,
} from '../src/isolation-pool.ts'
import {
  PoolAcquireError,
  PoolReconnectingError,
  PoolReplacedError,
  UnknownIsoToolError,
  WorkspaceResolutionError,
  WriteIndeterminateError,
  bindIsolationArgv,
  resolveIsolationConfig,
} from '../src/isolation-config.ts'
import type { IsolationAccountingRecord } from '../src/isolation-accounting.ts'
import {
  claimIsolationAccounting,
  releaseIsolationAccounting,
} from '../src/isolation-accounting.ts'
import { BindingProofError } from '../src/isolation-binding.ts'
import {
  fixtureStdioConfig,
  isoStanza,
  makeAgent,
  makeFifo,
  mountRegistry,
  subdir,
  tempDir,
  useDshHome,
} from './isolation-rig.ts'
import { isolationHomeKey, isolationHomeRoot } from '../src/isolation-home.ts'

interface Rig {
  ctx: Context
  record: IsolationAccountingRecord
  pool: IsolationPool
  config: ReturnType<typeof fixtureStdioConfig>
}

async function makePool(env: Record<string, string> = {}, isoOverrides: Parameters<typeof isoStanza>[0] = {}, configOverrides: Record<string, unknown> = {}): Promise<Rig> {
  const ctx = await mountRegistry()
  const config = fixtureStdioConfig(env, isoOverrides, configOverrides)
  const iso = resolveIsolationConfig(config, 'test')!
  const args = bindIsolationArgv(config, 'test')
  const root = ctx[Context.root]
  const record = claimIsolationAccounting(root, config.serverName)
  record.logger = ctx.logger
  record.admissionOpen = true
  const reconnect = resolveReconnectPolicy(config.reconnect, 'test')
  const pool = new IsolationPool({ ctx, config, iso, record, root, reconnect, args })
  return { ctx, record, pool, config }
}

const rootOf = (rig: Rig): Context => rig.ctx[Context.root]

async function teardownRig(rig: Rig | undefined): Promise<void> {
  if (rig === undefined) return
  await rig.pool.teardownDisposed()
  releaseIsolationAccounting(rootOf(rig), rig.record)
  await rig.ctx.fiber.dispose()
}

/** Wait until the record holds neither reservations, quarantine, nor tombstones. */
async function recordSettles(record: IsolationAccountingRecord, timeout = 12_000): Promise<void> {
  await vi.waitFor(() => {
    expect(`${record.liveReservations}|${record.quarantine.size}|${record.tombstones.size}`).toBe('0|0|0')
  }, { timeout, interval: 25 })
}

/** An agent face whose live projection reads `workspace` (mid-flight moves followed). */
function agentAt(workspace: string): ReturnType<typeof makeAgent> {
  return makeAgent({
    workingDirectory: {},
    sessionProjections: { stateOf: (): unknown => workspace },
  }, '/committed/unused-header')
}

function signal(): AbortSignal {
  return new AbortController().signal
}

/** Parse the whoami JSON text from a routed call result. */
async function whoami(rig: Rig, agent: ReturnType<typeof makeAgent>): Promise<{ pid: number; cwd: string }> {
  const result = await rig.pool.routeCall('whoami', {}, { agent, signal: signal() })
  const text = (result.content as Array<{ text: string }>)[0]!.text
  return JSON.parse(text) as { pid: number; cwd: string }
}

let dsh: ReturnType<typeof useDshHome> | undefined
let rig: Rig | undefined

afterEach(async () => {
  await teardownRig(rig)
  rig = undefined
  dsh?.restore()
  dsh = undefined
})

describe('§3a.1 single-flight + §3a.4 shared-creation resilience', () => {
  it('two concurrent acquires share exactly one child (single-flight per key)', async () => {
    dsh = useDshHome()
    rig = await makePool()
    const ws = tempDir('dsh-iso-wsA-')
    const signalA = signal()
    const signalB = signal()
    const [a, b] = await Promise.all([
      rig.pool.acquirePinned(ws, signalA),
      rig.pool.acquirePinned(ws, signalB),
    ])
    expect(a.entry).toBe(b.entry)
    expect(a.entry.pid).toBeTypeOf('number')
    a.release()
    b.release()
    expect(rig.record.liveReservations).toBe(1)
    // A third acquire after release reuses the ready child (no respawn).
    const c = await rig.pool.acquirePinned(ws, signal())
    expect(c.entry.pid).toBe(a.entry.pid)
    c.release()
  })

  it('an aborted first caller leaves the shared creation serving later acquirers', async () => {
    dsh = useDshHome()
    rig = await makePool()
    const ws = tempDir('dsh-iso-wsAbort-')
    const controller = new AbortController()
    const first = rig.pool.acquirePinned(ws, controller.signal)
    controller.abort()
    await expect(first).rejects.toThrow(/caller signal aborted|pool replaced/)
    // The creation outlives its first aborted waiter (single-flight per key).
    const second = await rig.pool.acquirePinned(ws, signal())
    expect(second.entry.pid).toBeTypeOf('number')
    second.release()
  }, 15_000)
})

describe('§3a.2 victim selection + identity-checked quarantine/tombstone', () => {
  it('retires the LRU ready/pin-0 entry in one synchronous step and frees capacity on exit', async () => {
    dsh = useDshHome()
    rig = await makePool({}, { maxChildren: 2 })
    const wsA = tempDir('dsh-iso-victimA-')
    const wsB = tempDir('dsh-iso-victimB-')
    const wsC = tempDir('dsh-iso-victimC-')
    const a = await rig.pool.acquirePinned(wsA, signal())
    const pidA = a.entry.pid
    a.release()
    const b = await rig.pool.acquirePinned(wsB, signal())
    b.release()
    // A is the older ready/pin-0 entry ⇒ the LRU victim once C arrives.
    const c = await rig.pool.acquirePinned(wsC, signal())
    expect(c.entry.pid).not.toBe(pidA)
    // The victim's child exited; its tombstone lifted; nothing was double-freed.
    await vi.waitFor(() => expect(`${rig.record.liveReservations}|${rig.record.quarantine.size}|${rig.record.tombstones.size}`).toBe('2|0|0'))
    // B was untouched by the eviction.
    const bAgain = await rig.pool.acquirePinned(wsB, signal())
    expect(bAgain.entry.pid).toBe(b.entry.pid)
    bAgain.release()
    c.release()
    // A respawns fresh on demand (it was evicted, not poisoned).
    const a2 = await rig.pool.acquirePinned(wsA, signal())
    expect(a2.entry.pid).not.toBe(pidA)
    a2.release()
  }, 20_000)

  it('skips pinned entries (no victim): waiters queue on pin release under the same budget', async () => {
    dsh = useDshHome()
    rig = await makePool({}, { maxChildren: 1 })
    const wsA = tempDir('dsh-iso-pinA-')
    const wsB = tempdirB()
    const held = await rig.pool.acquirePinned(wsA, signal())
    const bPromise = rig.pool.acquirePinned(wsB, signal())
    // Queued behind the pinned entry: nothing resolves while the pin holds.
    let resolved = false
    void bPromise.then(() => { resolved = true }, () => { resolved = true })
    await new Promise(done => setTimeout(done, 150))
    expect(resolved).toBe(false)
    held.release()
    const b = await bPromise
    expect(b.entry.pid).toBeTypeOf('number')
    b.release()
  }, 20_000)

  it('cap-full-no-victim waiters error naming the workspace when the budget dies', async () => {
    dsh = useDshHome()
    // Budget calibration: the fixture spawn itself can cost >400 ms under a
    // loaded CI host (subprocess-test-vitest-timeout-budget rule) — 3 s is the
    // standard ceiling that keeps this from being a spawn-latency flake while
    // the spec's meaning (a no-victim acquire ERRORS naming its workspace when
    // its budget dies) stays intact. wsB's attempt then dies on its own
    // 3 s budget — a phased determination, not the immediate form.
    rig = await makePool({}, { maxChildren: 1, acquireTimeoutMs: 3_000 })
    const wsA = tempDir('dsh-iso-capA-')
    const wsB = tempdirB()
    const held = await rig.pool.acquirePinned(wsA, signal())
    await expect(rig.pool.acquirePinned(wsB, signal())).rejects.toThrow(new RegExp(wsB.replaceAll('/', '\\/')))
    const error = await rig.pool.acquirePinned(wsB, signal()).catch(e => e)
    expect(error).toBeInstanceOf(PoolAcquireError)
    held.release()
  }, 20_000)
})

function tempdirB(): string {
  return tempDir('dsh-iso-wsB-')
}

describe('§3a.3 confirmed-close accounting (tombstone ↔ process-exit)', () => {
  it('holds the tombstone through the kill ladder until the exit event; never frees on timeout', async () => {
    dsh = useDshHome()
    // Cooperative child, but we hang its close through SIGTERM-ignore+stay-alive.
    // The acquisition budget must outlive the ~10 s kill-ladder window.
    rig = await makePool({ FIXTURE_STAY_ALIVE: '1', FIXTURE_IGNORE_SIGTERM: '1' }, { maxChildren: 1, acquireTimeoutMs: 20_000 })
    const wsA = tempDir('dsh-iso-hangA-')
    const wsB = tempdirB()
    const a = await rig.pool.acquirePinned(wsA, signal())
    const pidA = a.entry.pid!
    a.release()
    const bPromise = rig.pool.acquirePinned(wsB, signal()) // victimizes A
    await vi.waitFor(() => expect(rig.record.tombstones.has(wsA)).toBe(true))
    await vi.waitFor(() => expect(rig.record.quarantine.size).toBe(1))
    // Still alive past grace (SIGTERM ignored): the zombie reservation and
    // its tombstone hold — B reserves only AFTER the exit frees capacity.
    expect(() => process.kill(pidA, 0)).not.toThrow()
    expect(rig.record.liveReservations).toBe(1)
    // SIGKILL (ladder escalation) finally confirms the exit: tombstone lifts,
    // capacity frees, and the queued B acquisition proceeds.
    await vi.waitFor(() => expect(rig.record.tombstones.has(wsA)).toBe(false), { timeout: 20_000, interval: 50 })
    await vi.waitFor(() => expect(() => process.kill(pidA, 0)).toThrow(), { timeout: 2_000, interval: 25 })
    const b = await bPromise
    expect(b.entry.pid).toBeTypeOf('number')
    b.release()
  }, 40_000)
})

describe('§3a.5 idle reaper', () => {
  it('retires ready/pin-0 idle entries through the confirmed path; the next use respawns fresh', async () => {
    dsh = useDshHome()
    rig = await makePool({}, { idleTtlMs: 80 })
    const ws = tempDir('dsh-iso-idle-')
    const first = await rig.pool.acquirePinned(ws, signal())
    const pid1 = first.entry.pid!
    first.release()
    // The tombstone appears and lifts in milliseconds for a cooperative
    // child (below any poll cadence), so the wait is a wall-clock one: the
    // observable rule outcome is the fresh pid after the TTL walk.
    await new Promise(done => setTimeout(done, 400))
    const second = await rig.pool.acquirePinned(ws, signal())
    expect(second.entry.pid).not.toBe(pid1)
    second.release()
  }, 20_000)
})

describe('§3a.6 reconnect windows + §6 crash loop (per-key transport-only supervisors)', () => {
  const fastReconnect = { initialDelayMs: 40, maxDelayMs: 80, maxAttempts: 3 } as const

  it('fails calls immediately (retryable) during a reconnect window, then recovers on the same key', async () => {
    dsh = useDshHome()
    rig = await makePool({}, {}, { reconnect: { ...fastReconnect } })
    const ws = tempDir('dsh-iso-die-')
    const agent = agentAt(ws)
    const first = await whoami(rig, agent)
    await rig.pool.routeCall('kill_self', {}, { agent, signal: signal() })
    // The child exits(7); until the supervisor respawns, routed calls error retryably.
    const windowError = await vi.waitFor(async () => {
      const error = await rig.pool.routeCall('whoami', {}, { agent, signal: signal() }).catch(e => e)
      expect(error).toBeInstanceOf(PoolReconnectingError)
      return error as PoolReconnectingError
    }, { timeout: 3_000, interval: 20 })
    expect(windowError.retryable).toBe(true)
    expect(String(windowError.message)).toContain(ws)
    expect(String(windowError.message)).toContain('reconnecting')
    // The supervisor respawns the child on the SAME key; service recovers.
    const recovered = await vi.waitFor(async () => {
      return await rig.pool.routeCall('whoami', {}, { agent, signal: signal() })
    }, { timeout: 5_000, interval: 50 })
    const text = (recovered.content as Array<{ text: string }>)[0]!.text
    expect(JSON.parse(text).pid).not.toBe(first.pid)
  }, 20_000)

  it('exhausts into a closed entry naming the workspace; other keys are unaffected', async () => {
    dsh = useDshHome()
    // Attempt budget 1, stability window >> the test duration — the outage
    // budget must persist across quick kill/respawn cycles for this test
    // (production resets it only after maxDelayMs of stable uptime).
    rig = await makePool({}, {}, { reconnect: { initialDelayMs: 30, maxDelayMs: 10_000, maxAttempts: 1 } })
    const wsA = tempDir('dsh-iso-crashloop-')
    const agentA = agentAt(wsA)
    await whoami(rig, agentA)
    // Attempt budget 1: kill once → respawn succeeds; kill twice → exhaustion.
    await rig.pool.routeCall('kill_self', {}, { agent: agentA, signal: signal() })
    // Force the deterministic down-window first (a success before the exit
    // event race would poison attempts accounting in this probe).
    await vi.waitFor(async () => {
      const error = await rig.pool.routeCall('whoami', {}, { agent: agentA, signal: signal() }).catch(e => e)
      expect(error).toBeInstanceOf(PoolReconnectingError)
    }, { timeout: 3_000, interval: 20 })
    await expect.poll(async () => {
      return await rig.pool.routeCall('whoami', {}, { agent: agentA, signal: signal() }).then(() => true, () => false)
    }, { timeout: 4_000, interval: 30 }).toBe(true)
    await rig.pool.routeCall('kill_self', {}, { agent: agentA, signal: signal() })
    await vi.waitFor(async () => {
      const error = await rig.pool.routeCall('whoami', {}, { agent: agentA, signal: signal() }).catch(e => e)
      expect(error).toBeInstanceOf(PoolAcquireError)
      expect(String((error as Error).message)).toContain('supervisor exhausted')
      expect(String((error as Error).message)).toContain(wsA)
    }, { timeout: 4_000, interval: 30 })
    // Other keys keep their own supervisor (unaffected, §6 crash-loop row).
    const wsB = tempdirB()
    expect((await whoami(rig, agentAt(wsB))).pid).toBeTypeOf('number')
  }, 20_000)
})

describe('§3a.9 creation-failure classes', () => {
  it('9a: spawn-throws releases synchronously, lays no tombstone, and the next attempt retries', async () => {
    dsh = useDshHome()
    rig = await makePool({}, {}, { command: join(tempDir('dsh-iso-nobin-'), 'no-such-binary') })
    const ws = tempDir('dsh-iso-nine-a-')
    const firstError = await rig.pool.acquirePinned(ws, signal()).catch(e => e)
    expect(firstError).not.toBeInstanceOf(PoolReplacedError)
    // Fail-closed cleanup: nothing reserved, no tombstone, no quarantine.
    expect(`${rig.record.liveReservations}|${rig.record.quarantine.size}|${rig.record.tombstones.size}`).toBe('0|0|0')
    const secondError = await rig.pool.acquirePinned(ws, signal()).catch(e => e)
    expect(secondError).not.toBeInstanceOf(PoolReplacedError)
    expect(`${rig.record.liveReservations}|${rig.record.quarantine.size}|${rig.record.tombstones.size}`).toBe('0|0|0')
  }, 20_000)

  it('9b: binding-proof failure retires with a tombstone until the exit confirms (waiters error)', async () => {
    dsh = useDshHome()
    // STAY_ALIVE (without SIGTERM-ignore) widens the confirmation window to
    // ~2 s (the SDK's own close ladder), so tombstone asserts are race-free.
    rig = await makePool({ FIXTURE_PROOF_MISMATCH_BASENAME: 'proofbad', FIXTURE_STAY_ALIVE: '1' })
    const wsGood = subdir(tempDir('dsh-iso-good-'), 'ws-fine')
    const ok = await rig.pool.acquirePinned(wsGood, signal())
    ok.release()
    const wsBad = subdir(tempDir('dsh-iso-bad-'), 'ws-proofbad')
    const badError = await rig.pool.acquirePinned(wsBad, signal()).catch(e => e)
    expect(badError).toBeInstanceOf(BindingProofError)
    expect((badError as BindingProofError).kind).toBe('proof mismatch')
    // 9b semantics: the entry retired per rules 2–3 — tombstone holds until exit.
    await vi.waitFor(() => expect(rig.record.tombstones.has(wsBad)).toBe(true), { timeout: 500, interval: 10 })
    await vi.waitFor(() => expect(rig.record.tombstones.has(wsBad)).toBe(false), { timeout: 6_000, interval: 25 })
    // A same-key retry attempts a fresh child and fails the same way — never poisoned.
    const retryError = await rig.pool.acquirePinned(wsBad, signal()).catch(e => e)
    expect(retryError).toBeInstanceOf(BindingProofError)
    // Accounting converges to either mid-confirmed (good key alive + retry
    // dying → 2|1|1) or settled (good key alive alone → 1|0|0) — never a
    // leak, never a phantom reservation after exit.
    expect(`${rig.record.liveReservations}|${rig.record.quarantine.size}|${rig.record.tombstones.size}`)
      .toMatch(/^(2\|1\|1|1\|0\|0)$/)
  }, 20_000)
})

describe('§3a.8/8a generation fence — teardown-during-build trace (FIFO seam)', () => {
  it('cancels the waiter with "pool replaced", commits nothing, releases the reservation', async () => {
    dsh = useDshHome()
    const dir = tempDir('dsh-iso-fifo-')
    const fifo = makeFifo(dir, 'operator-config.yml')
    rig = await makePool({}, { configSource: fifo, configName: 'serena_config.yml' })
    const ws = subdir(dir, 'ws')
    const acquisition = rig.pool.acquirePinned(ws, signal())
    // Let the build park inside the FIFO read (preparation phase, §3a.8a).
    await new Promise(done => setTimeout(done, 200))
    const teardown = rig.pool.teardown()
    await expect(acquisition).rejects.toThrow(/pool replaced/)
    await teardown
    // Release the parked FIFO read: the stream-open's O_WRONLY lives on a
    // libuv thread and handshakes with the reader (main-thread openSync would
    // deadlock if the build had not yet reached the read).
    const writer = createWriteStream(fifo)
    writer.end()
    await new Promise(done => setTimeout(done, 150))
    // §3a.8a: the fenced build never touched the home (no committed config,
    // no staging leftovers), and 9c released the reservation with no tombstone.
    const home = join(isolationHomeRoot('isosrv'), isolationHomeKey(ws))
    expect(existsSync(join(home, 'serena_config.yml'))).toBe(false)
    expect(existsSync(home)).toBe(true)
    expect(`${rig.record.liveReservations}|${rig.record.quarantine.size}|${rig.record.tombstones.size}`).toBe('0|0|0')
  }, 20_000)
})

describe('Layer C fail-closed routing classes (§2) + argv binding (§1)', () => {
  it('fails closed with no agent; routes via header fallback and the live projection; canonicalize fails named', async () => {
    dsh = useDshHome()
    rig = await makePool()
    await expect(rig.pool.routeCall('whoami', {}, { agent: undefined, signal: signal() })).rejects.toThrow(WorkspaceResolutionError)
    // Genuinely-absent projection (null) fails closed even with a header present.
    const absentAgent = makeAgent({
      workingDirectory: {},
      sessionProjections: { stateOf: (): unknown => null },
    }, '/committed/header')
    await expect(rig.pool.routeCall('whoami', {}, { agent: absentAgent, signal: signal() })).rejects.toThrow(/genuinely absent/)
    // Committed-header fallback (service/key absent ⇒ header, #504 Goal 0).
    const headerWs = tempDir('dsh-iso-header-')
    const headerAgent = makeAgent({}, headerWs)
    expect((await whoami(rig, headerAgent)).cwd).toBe(headerWs)
    // The live projection wins over the committed header (mid-flight moves).
    const liveWs = tempDir('dsh-iso-live-')
    const moved = makeAgent({
      workingDirectory: {},
      sessionProjections: { stateOf: (): unknown => liveWs },
    }, headerWs)
    expect((await whoami(rig, moved)).cwd).toBe(liveWs)
    // Deleted workspace: canonicalize failure names the workspace, fail-closed.
    const gone = join(tempDir('dsh-iso-gone-'), 'deleted')
    await expect(rig.pool.routeCall('whoami', {}, { agent: agentAt(gone), signal: signal() }))
      .rejects.toThrow(new RegExp(gone.replaceAll('/', '\\/')))
    // The deny trio errors BEFORE any acquisition (the hard filter binds this path).
    await expect(rig.pool.routeCall('serena_repl', {}, { agent: agentAt(liveWs), signal: signal() })).rejects.toThrow(UnknownIsoToolError)
  }, 25_000)

  it('appends pinArgs LAST with ${workspace} expanded; --project-from-cwd is stripped', async () => {
    dsh = useDshHome()
    rig = await makePool({}, { pinArgs: ['--project', '${workspace}', '--tail'] }, { args: ['--context', 'claude-code', '--project-from-cwd'] })
    const ws = tempDir('dsh-iso-argv-')
    const pinned = await rig.pool.acquirePinned(ws, signal())
    const result = await rig.pool.routeCall('whoami', {}, { agent: agentAt(ws), signal: signal() })
    const self = JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { argv: string[] }
    expect(self.argv.slice(-3)).toEqual(['--project', ws, '--tail'])
    expect(self.argv).not.toContain('--project-from-cwd')
    expect(self.argv.slice(0, 2)).toEqual(['--context', 'claude-code'])
    pinned.release()
  }, 15_000)
})

describe('§2 disconnect/reconnect semantics', () => {
  it('drains bounded, then force-retires hold-outs with the write-indeterminate wording', async () => {
    dsh = useDshHome()
    rig = await makePool({ FIXTURE_SLOW_MS: '1500' }, { drainTimeoutMs: 150 })
    const ws = tempDir('dsh-iso-drain-')
    const agent = agentAt(ws)
    // Pre-warm the child so the slow call is genuinely in flight (pinned).
    await whoami(rig, agent)
    const inflight = rig.pool.routeCall('slow_op', {}, { agent, signal: signal() })
    await new Promise(done => setTimeout(done, 100))
    const teardownStart = Date.now()
    await rig.pool.teardown()
    // The bounded drain held the teardown for ~drainTimeoutMs, then force-retire.
    expect(Date.now() - teardownStart).toBeGreaterThanOrEqual(100)
    const error = await inflight.catch(e => e)
    expect(error).toBeInstanceOf(WriteIndeterminateError)
    expect(String((error as Error).message)).toContain('the underlying write may be absent, partial, or fully applied; re-read the target before retrying')
    // Every entry retired; the surface/accounting layers stay consistent.
    await recordSettles(rig.record)
  }, 20_000)

  it('closes admission at teardown and reopens it after a full reconnect cycle', async () => {
    dsh = useDshHome()
    rig = await makePool()
    const ws = tempDir('dsh-iso-recycle-')
    const agent = agentAt(ws)
    const pidBefore = (await whoami(rig, agent)).pid
    const g0 = rig.record.generation
    const outcome = await rig.pool.reconnectCycle()
    expect(outcome.error).toBeUndefined()
    expect(rig.record.generation).toBe(g0 + 1)
    const pidAfter = (await whoami(rig, agent)).pid
    expect(pidAfter).not.toBe(pidBefore)
    await rig.pool.teardown()
    await expect(whoami(rig, agent)).rejects.toThrow(/admission is closed/)
  }, 25_000)
})

describe('§3a.6 tools/listChanged dispatch suspension + fingerprint refresh', () => {
  it('suspends nothing when quiet and refreshes per-tool fingerprints after a bursted change', async () => {
    dsh = useDshHome()
    const dir = tempDir('dsh-iso-burst-')
    const schemaPath = join(dir, 'schema.json')
    writeFileSync(schemaPath, JSON.stringify({ units: 'm' }))
    rig = await makePool({ FIXTURE_SCHEMA_FILE: schemaPath })
    const ws = tempDir('dsh-iso-burst-ws-')
    const agent = agentAt(ws)
    const entries = (): Map<string, { fingerprints: Map<string, string> | undefined }> =>
      (rig!.pool as unknown as { engine: { entries: Map<string, { fingerprints: Map<string, string> | undefined }> } }).engine.entries
    await whoami(rig, agent)
    const fpBefore = entries().get(ws)!.fingerprints!.get('find_symbol')
    // Flip the downstream schema and burst the notification; concurrent calls
    // ride the suspension rather than comparing against a half-refreshed list.
    writeFileSync(schemaPath, JSON.stringify({ units: 'ft' }))
    await Promise.all([
      rig.pool.routeCall('trigger_list_changed', {}, { agent, signal: signal() }),
      rig.pool.routeCall('find_symbol', { query: 'a', unit: 'm' }, { agent, signal: signal() }).catch(() => {}),
      rig.pool.routeCall('find_symbol', { query: 'b', unit: 'm' }, { agent, signal: signal() }).catch(() => {}),
    ])
    await vi.waitFor(() => {
      const fpNow = entries().get(ws)!.fingerprints!.get('find_symbol')
      expect(fpNow).not.toBe(fpBefore)
    }, { timeout: 3_000, interval: 25 })
    // Refresh settled: dispatch works normally (no deadlock, accounting clean).
    const ok = await rig.pool.routeCall('find_symbol', { query: 'c', unit: 'ft' }, { agent, signal: signal() })
    expect((ok.content as Array<{ text: string }>)[0]!.text).toContain('unit=ft')
  }, 20_000)
})
