/**
 * Acceptance judge + escalation tests — UNIT layer (design §3.3/§3.4/§3.5,
 * §8 rows): eligibility gate (both turn kinds, ceiling, masterplan), act vs
 * shadow, accept path, in-flight reservation, stale-result guard (genuine
 * user message, /model change with switch-back, fork), followup provenance.
 *
 * Driven through the production judge listener with a fake agent/session
 * (scripted session events) and a canned System One `fetchImpl`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readJsonl } from '@dsh-cc/sidecar-io'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { ResolvedRoute } from '@dsh-cc/model-aliases'
import { createAcceptanceJudge, type JudgeDeps } from '../src/judge.ts'
import { ArmingMachine, DEFAULT_MOA_SETTINGS, SessionEscalationBookkeeping, type EscalationBookkeeping, type MoaCore, type MoaSettings } from '../src/index.ts'
import { captureClaimed, getCapturedOpening, resetRuntimeCore } from '../src/runtime-state.ts'
import { escalationOpening, GAUGE_ROUTE, routes as tierRoutes, userOpening } from './rig.ts'

/**
 * Ledger write latency knob: delays the FIRST `judge` row append by
 * `firstJudgeMs` (0 = pass-through), so a test can pin the slow-write side
 * of a race instead of hoping the filesystem loses it.
 */
const ledgerDelay = vi.hoisted(() => ({ firstJudgeMs: 0, delayed: false }))
vi.mock('@dsh-cc/sidecar-io', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dsh-cc/sidecar-io')>()
  return {
    ...actual,
    appendJsonl: async (...args: Parameters<typeof actual.appendJsonl>) => {
      const row = args[1] as { type?: string }
      if (ledgerDelay.firstJudgeMs > 0 && !ledgerDelay.delayed && row?.type === 'judge') {
        ledgerDelay.delayed = true
        await new Promise((resolve) => setTimeout(resolve, ledgerDelay.firstJudgeMs))
      }
      return actual.appendJsonl(...args)
    },
  }
})

const dirs: string[] = []
afterEach(() => {
  ledgerDelay.firstJudgeMs = 0
  ledgerDelay.delayed = false
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  resetRuntimeCore()
})
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'moa-judge-'))
  dirs.push(dir)
  return dir
}

/** Scriptable session-log view (id mutable for the fork guard). */
interface FakeSession {
  events: { seq: number; type: string; data: Record<string, unknown> }[]
  id: string
  seq: number
}

interface UnitRig {
  judge: ReturnType<typeof createAcceptanceJudge>
  session: FakeSession
  arming: ArmingMachine
  followed: { text: string; source: unknown }[]
  selectLog: { kind: 'select' | 'followup'; detail: unknown }[]
  acceptStates: string[]
  deferred: { resolve: () => void } | undefined
  routingLedger: string
  acceptanceLedger: string
  bookkeeping: EscalationBookkeeping
  /** Seed the pre-step capture for a turn. */
  seed: (turn: number, messages: unknown[]) => Promise<void>
  /** Fire the turn-stopping listener for a turn. */
  stop: (turn: number) => void
}

interface UnitOptions {
  acceptanceEnabled?: boolean
  shadow?: boolean
  tau?: number
  maxEscalations?: number
  /**
   * P(acceptable) the canned judge returns (default 0.6 = reject: below the
   * 0.7 tau). A legal Choice envelope pins `acceptable` at the probability
   * maximum, so a rejecting fixture sits at 0.6 over `unacceptable` 0.4.
   */
  pAccept?: number
  /** The tier the judged turn ran on (router's tierFor). */
  tier?: number
  /** Arming-time ladder snapshot (§3.2.4); absent → live re-resolution. */
  ladder?: ResolvedRoute[]
  /** Hold the first judge call until `deferred.resolve()` (stale-guard tests). */
  holdJudge?: boolean
  /** Per-turn tier (router's tierFor); overrides `tier`. */
  tierFor?: (turn: number) => number
  /** Runs synchronously inside the agent's followup (start the retry turn). */
  onFollowup?: (source: unknown) => void
}

function makeUnitRig(options: UnitOptions = {}): UnitRig {
  const settings: MoaSettings = {
    ...DEFAULT_MOA_SETTINGS,
    enabled: true,
    acceptance: {
      enabled: options.acceptanceEnabled ?? true,
      shadow: options.shadow ?? false,
      tau: options.tau ?? 0.7,
    },
    maxEscalations: options.maxEscalations ?? 1,
  }
  const arming = new ArmingMachine(() => settings.enabled)
  arming.arm()
  const core: MoaCore = { arming, bookkeeping: new SessionEscalationBookkeeping(), warnedReasons: new Set<string>() }
  const bookkeeping = core.bookkeeping.forSession('session-1')
  resetRuntimeCore()
  const session: FakeSession = { events: [], id: 'session-1', seq: 0 }
  const followed: { text: string; source: unknown }[] = []
  const acceptStates: string[] = []
  let deferred: UnitRig['deferred']
  let held: Promise<void> | undefined
  const routingLedger = join(tempDir(), 'routing.jsonl')
  const acceptanceLedger = join(tempDir(), 'acceptance.jsonl')

  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown>; state: string }
    if (!('accept' in body.questions)) {
      return new Response(JSON.stringify({ model: 'x', answers: {}, usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 })
    }
    acceptStates.push((body as { state: string }).state)
    if (options.holdJudge === true) {
      if (held === undefined) {
        let resolve!: () => void
        held = new Promise<void>((r) => (resolve = r))
        deferred = { resolve }
      }
      await held
    }
    const p = options.pAccept ?? 0.6
    return new Response(
      JSON.stringify({
        model: GAUGE_ROUTE.model,
        answers: { accept: { type: 'choice', choice: 'acceptable', probabilities: { acceptable: p, unacceptable: 1 - p } } },
        usage: { input_tokens: 100, output_tokens: 5 },
      }),
      { status: 200 },
    )
  }
  const deps: JudgeDeps = {
    readSettings: () => settings,
    getCapturedOpening: (sessionId, turnId) => getCapturedOpening(sessionId, turnId),
    tierFor: (_sessionId, turn) => options.tierFor?.(turn) ?? options.tier ?? 1,
    routes: () => tierRoutes() as never,
    resolveBackend: () => ({ baseURL: 'http://127.0.0.1:9' }),
    fetchImpl,
    routingLedgerPath: () => routingLedger,
    acceptanceLedgerPath: () => acceptanceLedger,
  }
  const judge = createAcceptanceJudge(core, { validation: { ok: true, ladder: options.ladder }, deps })
  // D3.2: the escalation path selects BEFORE the followup; the in-memory
  // recorded selection and the followup share one event log so the test can
  // assert the select-then-followup ORDER.
  const selectLog: { kind: 'select' | 'followup'; detail: unknown }[] = []
  const fakeAgent = {
    session: {
      snapshotEvents: () => session.events,
      get seq() {
        return session.seq
      },
      get id() {
        return session.id
      },
    },
    model: {
      current: () => undefined,
      select: (selection: unknown) => {
        selectLog.push({ kind: 'select', detail: selection })
      },
    },
    followup: (message: { content: { type: string; text?: string }[]; source?: unknown }) => {
      selectLog.push({ kind: 'followup', detail: message.source })
      followed.push({ text: (message.content ?? []).map((b) => b.text ?? '').join(''), source: message.source })
      options.onFollowup?.(message.source)
    },
  }
  return {
    judge,
    session,
    arming,
    followed,
    selectLog,
    acceptStates,
    get deferred() {
      return deferred
    },
    routingLedger,
    acceptanceLedger,
    bookkeeping,
    seed: async (turn, messages) => {
      // The claimed emit is per-message; the LAST claimed message wins (§5.3).
      for (const message of messages) captureClaimed({ session: { id: 'session-1' } }, message as UserMessage, turn)
    },
    stop: (turn) => {
      judge.listener({ agent: fakeAgent, turn, signal: new AbortController().signal } as never)
    },
  }
}

/** Seed a completed turn's events: genuine user message + final answer. */
function seedTurn(rig: UnitRig, turn: number, text = 'go', answer = 'const d = 1') {
  const base = rig.session.events.length
  rig.session.events.push(
    { seq: base, type: 'user/message', data: { content: [{ type: 'text', text }], source: { kind: 'user' } } },
    { seq: base + 1, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text: answer }] } } },
  )
  rig.session.seq = rig.session.events.length
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** Poll a JSONL ledger until it has `count` rows (async fs write race). */
async function readRows<T>(path: string, count: number): Promise<T[]> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const rows = await readJsonl<T>(path)
    if (rows.length >= count) return rows
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return readJsonl<T>(path)
}

describe('moa acceptance judge — unit', () => {
  it('act reject: below tau → typed followup (originSeq/fromTier/toTier, form notice) + bookkeeping + ledger rows', async () => {
    const rig = makeUnitRig()
    await rig.seed(1, [userOpening('write a debounce function')])
    seedTurn(rig, 1, 'write a debounce function')
    rig.stop(1)
    await flush()
    expect(rig.followed).toHaveLength(1)
    expect(rig.followed[0].source).toMatchObject({
      kind: 'moa-escalation',
      originSeq: 0,
      fromTier: 1,
      toTier: 2,
      form: 'notice',
    })
    expect(rig.followed[0].text).toBe('moa: draft → blueprint, first answer rejected by judge')
    expect(rig.bookkeeping.stateFor(0)).toEqual({ tierFloor: 2, retriesUsed: 1 })
    // D3.2 RetryTurn: the escalated tier is SELECTED (durable) before the
    // retry followup — the retry turn's freeze reads the escalated pair even
    // after a crash in between; the select is recorded as moa's own write
    // (noteMoaSelection — the machine never disarms).
    expect(rig.selectLog).toEqual([
      { kind: 'select', detail: { provider: 'mock', model: 'tier-blueprint' } },
      { kind: 'followup', detail: expect.objectContaining({ kind: 'moa-escalation' }) },
    ])
    expect(rig.arming.isArmed()).toBe(true)
    const judgeRows = await readRows<{ type: string; acted: boolean; pAcceptable: number; eligible: boolean; shadow: boolean; originSeq: number }>(rig.acceptanceLedger, 1)
    expect(judgeRows).toEqual([
      expect.objectContaining({ type: 'judge', acted: true, pAcceptable: 0.6, eligible: true, shadow: false, originSeq: 0 }),
    ])
    const escalateRows = await readRows<{ type: string; originSeq: number; fromTier: number; toTier: number }>(rig.routingLedger, 1)
    expect(escalateRows).toEqual([expect.objectContaining({ type: 'escalate', originSeq: 0, fromTier: 1, toTier: 2 })])
  }, 30_000)

  it('escalation matrix (§3.2): a duplicated rung is skipped — next distinct model, two-rung jump, never the same model', async () => {
    const ladder: ResolvedRoute[] = [
      { provider: 'mock', model: 'tier-sketch' },
      { provider: 'mock', model: 'tier-sketch' },
      { provider: 'mock', model: 'tier-blueprint' },
      { provider: 'mock', model: 'tier-masterplan' },
    ]
    // from sketch (index 0): the duplicated draft rung is skipped entirely.
    const fromRunStart = makeUnitRig({ tier: 0, ladder })
    await fromRunStart.seed(1, [userOpening('write a debounce function')])
    seedTurn(fromRunStart, 1, 'write a debounce function')
    fromRunStart.stop(1)
    await flush()
    expect(fromRunStart.followed[0].source).toMatchObject({ originSeq: 0, fromTier: 0, toTier: 2 })
    expect(fromRunStart.followed[0].text).toBe('moa: escalate → blueprint')
    expect(fromRunStart.bookkeeping.stateFor(0)).toEqual({ tierFloor: 2, retriesUsed: 1 })

    // from the second copy (index 1): never the same model twice in a row.
    const fromRunEnd = makeUnitRig({ tier: 1, ladder })
    await fromRunEnd.seed(1, [userOpening('write a debounce function')])
    seedTurn(fromRunEnd, 1, 'write a debounce function')
    fromRunEnd.stop(1)
    await flush()
    expect(fromRunEnd.followed[0].source).toMatchObject({ fromTier: 1, toTier: 2 })
  }, 30_000)

  it('top-of-ladder with no distinct tier above → no judge call, no retry (§3.2)', async () => {
    const ladder: ResolvedRoute[] = [
      { provider: 'mock', model: 'tier-sketch' },
      { provider: 'mock', model: 'tier-draft' },
      { provider: 'mock', model: 'tier-blueprint' },
      { provider: 'mock', model: 'tier-blueprint' },
    ]
    const rig = makeUnitRig({ tier: 2, ladder })
    await rig.seed(1, [userOpening('plan it')])
    seedTurn(rig, 1, 'plan it')
    rig.stop(1)
    await flush()
    expect(rig.acceptStates).toHaveLength(0) // no wasted judge spend
    expect(rig.followed).toHaveLength(0)
  }, 30_000)

  it('origin identity (§3.3.5): an escalation retry judges the ORIGINAL request and inherits its origin seq', async () => {
    const rig = makeUnitRig({ tier: 2 })
    const row = 'moa: draft → blueprint, first answer rejected by judge'
    rig.session.events.push(
      { seq: 0, type: 'user/message', data: { content: [{ type: 'text', text: 'write a debounce function' }], source: { kind: 'user' } } },
      { seq: 1, type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'first answer' }] } } },
      { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: row }], source: { kind: 'moa-escalation', originSeq: 0, fromTier: 1, toTier: 2 } } },
      { seq: 3, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'retry answer' }] } } },
    )
    rig.session.seq = 4
    await rig.seed(2, [escalationOpening(row, 0, 1, 2)])
    rig.stop(2)
    await flush()
    expect(rig.acceptStates[0]).toContain('write a debounce function') // original request, not the status row
    expect(rig.acceptStates[0]).not.toContain('first answer rejected')
    expect(rig.followed[0].source).toMatchObject({ originSeq: 0, fromTier: 2, toTier: 3 })
    expect(rig.bookkeeping.stateFor(0)).toEqual({ tierFloor: 3, retriesUsed: 1 }) // one entry, not the retry's own seq
    expect(rig.bookkeeping.stateFor(2)).toBeUndefined()
  }, 30_000)

  it('automatic chain (§3.3.5): a retry judged before the first escalation rows land still ledgers in chain order', async () => {
    // The followup starts the retry turn, and that turn's judge can finish
    // before the first escalation's ledger writes do. Resume rehydration reads
    // the LAST routing.jsonl row, so the rows must keep chain order.
    ledgerDelay.firstJudgeMs = 50 // the first escalation's ledger write is slow
    const row = 'moa: draft → blueprint, first answer rejected by judge'
    const rig: UnitRig = makeUnitRig({
      maxEscalations: 2,
      tierFor: (turn) => turn, // turn 1 ran on draft, the retry turn 2 on blueprint
      onFollowup: (source) => {
        if ((source as { fromTier?: number }).fromTier !== 1) return
        rig.session.events.push(
          { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: row }], source: source as Record<string, unknown> } },
          { seq: 3, type: 'assistant/message', data: { turn: 2, message: { content: [{ type: 'text', text: 'retry answer' }] } } },
        )
        rig.session.seq = 4
        void rig.seed(2, [escalationOpening(row, 0, 1, 2)])
        rig.stop(2) // the retry turn ends inside the followup
      },
    })
    await rig.seed(1, [userOpening('write a debounce function')])
    seedTurn(rig, 1, 'write a debounce function')
    rig.stop(1)
    const rows = await readRows<{ type: string; originSeq: number; fromTier: number; toTier: number }>(rig.routingLedger, 2)
    expect(rig.followed.map((followed) => followed.source)).toEqual([
      expect.objectContaining({ originSeq: 0, fromTier: 1, toTier: 2 }),
      expect.objectContaining({ originSeq: 0, fromTier: 2, toTier: 3 }),
    ])
    expect(rows.map((entry) => [entry.fromTier, entry.toTier])).toEqual([
      [1, 2],
      [2, 3],
    ])
    const judgeRows = await readRows<{ tier: string; acted: boolean }>(rig.acceptanceLedger, 2)
    expect(judgeRows.map((entry) => [entry.tier, entry.acted])).toEqual([
      ['draft', true],
      ['blueprint', true],
    ])
  }, 30_000)

  it('accept: P(acceptable) >= tau → no followup, judge row acted:false, NO escalate row', async () => {
    const rig = makeUnitRig({ pAccept: 0.9 })
    await rig.seed(1, [userOpening('go')])
    seedTurn(rig, 1)
    rig.stop(1)
    await flush()
    expect(rig.followed).toHaveLength(0)
    const judgeRows = await readRows<{ acted: boolean }>(rig.acceptanceLedger, 1)
    expect(judgeRows[0].acted).toBe(false)
    const escalateRows = await readRows<unknown>(rig.routingLedger, 0)
    expect(escalateRows).toHaveLength(0)
  }, 30_000)

  it('eligibility (act): tool turn → judge never called; retries exhausted → no call; masterplan tier → no call', async () => {
    const toolTurn = makeUnitRig()
    await toolTurn.seed(1, [userOpening('edit files')])
    seedTurn(toolTurn, 1, 'edit files')
    toolTurn.session.events.push({ seq: toolTurn.session.events.length, type: 'tool/call', data: { turn: 1, name: 'edit', arguments: '{}' } })
    toolTurn.session.seq = toolTurn.session.events.length
    toolTurn.stop(1)
    await flush()
    expect(toolTurn.acceptStates).toHaveLength(0) // §3.3 wasted-spend gate

    const exhausted = makeUnitRig()
    await exhausted.seed(1, [userOpening('go')])
    seedTurn(exhausted, 1)
    exhausted.bookkeeping.recordRetryUsed(0, 1, 2)
    exhausted.stop(1)
    await flush()
    expect(exhausted.acceptStates).toHaveLength(0)

    const ceiling = makeUnitRig({ tier: 3 })
    await ceiling.seed(1, [userOpening('plan it')])
    seedTurn(ceiling, 1, 'plan it')
    ceiling.stop(1)
    await flush()
    expect(ceiling.acceptStates).toHaveLength(0) // hard ceiling: masterplan
  }, 30_000)

  it('shadow: judge called on TOOL turns too (eligible:false) and on effect-free turns (eligible:true); never acts', async () => {
    const toolTurn = makeUnitRig({ acceptanceEnabled: false, shadow: true })
    await toolTurn.seed(1, [userOpening('edit files')])
    seedTurn(toolTurn, 1, 'edit files')
    toolTurn.session.events.push({ seq: toolTurn.session.events.length, type: 'tool/call', data: { turn: 1, name: 'edit', arguments: '{}' } })
    toolTurn.session.seq = toolTurn.session.events.length
    toolTurn.stop(1)
    await flush()
    expect(toolTurn.acceptStates).toHaveLength(1)
    expect(toolTurn.followed).toHaveLength(0)

    const free = makeUnitRig({ acceptanceEnabled: false, shadow: true })
    await free.seed(1, [userOpening('go')])
    seedTurn(free, 1)
    free.stop(1)
    await flush()
    expect(free.acceptStates).toHaveLength(1)
    const rows = await readRows<{ eligible: boolean; acted: boolean; shadow: boolean }>(free.acceptanceLedger, 1)
    expect(rows[0]).toMatchObject({ eligible: true, acted: false, shadow: true })
  }, 30_000)

  it('in-flight reservation: a second turn-end while the judge is pending dispatches no second call', async () => {
    const rig = makeUnitRig({ holdJudge: true })
    await rig.seed(1, [userOpening('go')])
    seedTurn(rig, 1)
    rig.stop(1)
    rig.stop(2) // second turn ends while the verdict is in flight
    await flush()
    expect(rig.acceptStates).toHaveLength(1)
    rig.deferred?.resolve()
  }, 30_000)

  it('stale guard (a): a new GENUINE user message during the judge call discards the verdict', async () => {
    const rig = makeUnitRig({ holdJudge: true })
    await rig.seed(1, [userOpening('go')])
    seedTurn(rig, 1)
    rig.stop(1)
    rig.session.events.push({ seq: rig.session.events.length, type: 'user/message', data: { content: [{ type: 'text', text: 'actually stop' }], source: { kind: 'user' } } })
    rig.session.seq = rig.session.events.length
    rig.deferred?.resolve()
    await flush()
    expect(rig.followed).toHaveLength(0)
  }, 30_000)

  it('stale guard (b): a /model change discards the verdict even after switching back to boot default (critic r2)', async () => {
    const rig = makeUnitRig({ holdJudge: true })
    await rig.seed(1, [userOpening('go')])
    seedTurn(rig, 1)
    rig.stop(1)
    // /model away…
    rig.session.events.push({ seq: rig.session.events.length, type: 'request/header', data: { reason: 'change', header: { config: { provider: 'mock', model: 'custom' } } } })
    // …and back to the boot default: the 'change' events STAY in the log.
    rig.session.events.push({ seq: rig.session.events.length, type: 'request/header', data: { reason: 'change', header: { config: { provider: 'mock', model: 'mock' } } } })
    rig.session.seq = rig.session.events.length
    rig.deferred?.resolve()
    await flush()
    expect(rig.followed).toHaveLength(0)
  }, 30_000)

  it('stale guard (b2): a durable model/selection event (bare /model, no request) discards the verdict (0.2.2 form)', async () => {
    const rig = makeUnitRig({ holdJudge: true })
    await rig.seed(1, [userOpening('go')])
    seedTurn(rig, 1)
    rig.stop(1)
    // A /model write under 0.2.2 appends a durable model/selection event —
    // possibly with NO request in between (a bare /model never opens a turn).
    rig.session.events.push({ seq: rig.session.events.length, type: 'model/selection', data: { provider: 'mock', model: 'custom' } })
    rig.session.seq = rig.session.events.length
    rig.deferred?.resolve()
    await flush()
    expect(rig.followed).toHaveLength(0)
  }, 30_000)

  it('stale guard (c): a session fork (session identity change) discards the verdict', async () => {
    const rig = makeUnitRig({ holdJudge: true })
    await rig.seed(1, [userOpening('go')])
    seedTurn(rig, 1)
    rig.stop(1)
    rig.session.id = 'session-2-forked'
    rig.deferred?.resolve()
    await flush()
    expect(rig.followed).toHaveLength(0)
  }, 30_000)
})
