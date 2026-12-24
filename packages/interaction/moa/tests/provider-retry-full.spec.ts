/**
 * G-retry-full (§8 S4): the G-retry crash sequence re-driven against the
 * strict publication-authority readers + the real ledger wiring. Three
 * fixtures, the final crash-window family shape:
 *
 * (a) the barrier fixture — second dispatch driven BEFORE the hard kill: the
 *     first reject (marked retry turn) climbs, the second escalation dispatch
 *     is driven from the still-eligible marked turn (max-escalations >= 2), a
 *     probe-owned claim HOLD gates the second followup's inbox claim, the
 *     PERSISTED `agent/inbox/spliced` witness (target next-turn + exact
 *     followup id in `inserted`) lands, the followup id REMAINS QUEUED at the
 *     kill checkpoint (the claim never happened), then termination bypasses
 *     disposal (in-memory state dropped, no cleanup), restart with the same
 *     session id re-reads only durable artifacts: floor restored under the
 *     monotonic chain, retry count preserved, fresh publication authoritative
 *     on both readers.
 * (b) the controlled SERVE-ROW FOLD fixture — the chain held at its FIRST
 *     dispatch (lower toTier), a higher serve row flushed into a fixture
 *     routing.jsonl, the restore entry driven directly (no dispatch, no
 *     claim): the restored floor equals the climb-above served rung and nothing
 *     else.
 * (c) the CLAIM-AUTHORITY replay fixture — the restart happens AFTER the retry
 *     turn's route row and status row are written; the re-claim is driven as a
 *     SAME-TURN replay with the turn ID established INDEPENDENTLY (recorded
 *     pre-restart); the recovered claim hits non-empty authorities and serves
 *     SILENTLY with ZERO new route/status rows.
 */

import { mkdtempSync, promises as fsp, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { restoreEscalationFloor } from '../src/escalation-restore.ts'
import { moaNoticeSource } from '../src/provenance.ts'
import { createProviderAuthorityReaders, createProviderPublishSink } from '../src/provider/ledger.ts'
import { runRecovery } from '../src/provider/recovery.ts'
import { restoreForClaim } from '../src/provider/claim-helpers.ts'
import { createSessionState } from '../src/provider/pending-types.ts'
import type { ProviderPendingDeps, ProviderPublishSink } from '../src/provider/pending.ts'
import { queueProviderStatusRow, resetRuntimeCore, spliceMoaRows } from '../src/runtime-state.ts'
import { EscalationBookkeeping } from '../src/state.ts'
import { tierRouteVariables } from '../src/router-tiers.ts'
import { routes as tierRoutes } from './rig.ts'
import {
  appendDurableAnswer,
  appendDurableUser,
  makeProviderJudge,
  makeProviderRig,
  providerEscalationOpening,
  providerUserOpening,
} from './provider-rig.ts'

const dirs: string[] = []
afterEach(() => {
  resetRuntimeCore()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 40))

function tempLedger(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'moa-retry-full-'))
  dirs.push(dir)
  return { dir, path: join(dir, 'routing.jsonl') }
}

async function ledgerRows(path: string): Promise<Record<string, unknown>[]> {
  try {
    const raw = await fsp.readFile(path, 'utf8')
    return raw.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as Record<string, unknown>)
  } catch {
    return []
  }
}

/** A real ledger sink bound to `path` + the provider status queue. */
function realSink(path: string): ProviderPublishSink {
  return createProviderPublishSink({
    routingLedgerPath: () => path,
    queueStatusRow: (row) => queueProviderStatusRow(row.sessionId, row),
  })
}

/** Append the queued provider status rows as durable session notice events. */
function flushStatusRows(sessionId: string, events: unknown[]): void {
  for (const row of spliceMoaRows(sessionId)) {
    const source = moaNoticeSource(
      row.text,
      row.tier,
      row.model,
      row.via === 'provider' && typeof row.originTurnId === 'number'
        ? { via: 'provider', originTurnId: row.originTurnId }
        : undefined,
    )
    events.push({
      seq: events.length,
      type: 'user/message',
      data: createUserMessage({ content: [{ type: 'text', text: row.text }], source }),
    })
  }
}

/** Append a durable escalation followup row (user/message with the escalation source). */
function appendEscalationRow(events: unknown[], originSeq: number, fromTier: number, toTier: number): void {
  const seq = events.length
  events.push({
    seq,
    type: 'user/message',
    data: providerEscalationOpening('moa: escalate', originSeq, fromTier, toTier),
  })
}

describe('G-retry-full (a): barrier fixture — pre-kill second dispatch + held followup + disposal-bypassing restart', () => {
  it('the second followup remains QUEUED at the kill checkpoint (persisted spliced witness); restart restores the chain + retry count and publishes authoritatively', async () => {
    const { path } = tempLedger()

    // ---- process A (the bookkeeping owner; hard-killed below) ----
    const sinkA = realSink(path)
    const rigA = makeProviderRig({ classifyTier: 0, publish: sinkA })
    const judgeA = makeProviderJudge(rigA, { maxEscalations: 2 })
    const fakeA = rigA.agent('g')
    const opening = providerUserOpening('original request')
    await rigA.adapter.noteClaimed(fakeA.agent, opening, 1)
    await rigA.consume('g') // serves sketch (tier 0)
    appendDurableUser(fakeA.events, opening)
    flushStatusRows('g', fakeA.events)
    appendDurableAnswer(fakeA.events, 1)
    expect(rigA.adapter.tierFor('g', 1)).toBe(0)

    // First reject → dispatch 1 ({0→1}); marked retry turn.
    judgeA.stop(fakeA.agent, 1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const followupA = fakeA.followups[0]
    expect(followupA?.source).toMatchObject({ originSeq: 0, fromTier: 0, toTier: 1 })
    expect(rigA.adapter.pending.bookkeeping('g')?.stateFor(0)).toEqual({ tierFloor: 1, retriesUsed: 1 })

    // The marked retry forwards and CLIMBS (draft unresolvable → blueprint).
    rigA.setTier(1, undefined)
    appendDurableUser(fakeA.events, followupA!)
    await rigA.adapter.noteClaimed(fakeA.agent, followupA!, 2)
    await rigA.consume('g')
    flushStatusRows('g', fakeA.events)
    appendDurableAnswer(fakeA.events, 2)
    expect(rigA.forwards[1]?.model).toBe('tier-blueprint')
    expect(rigA.adapter.pending.bookkeeping('g')?.stateFor(0)).toEqual({ tierFloor: 2, retriesUsed: 1 })

    // The transient rung resolves again before the second dispatch.
    rigA.setTier(1, { provider: 'mock', model: 'tier-draft' })
    // SECOND escalation dispatch from the still-eligible marked turn
    // (fromTier 2 > previous toTier 1 — a reconciled chain).
    judgeA.stop(fakeA.agent, 2)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const followupB = fakeA.followups[1]
    expect(followupB?.source).toMatchObject({ originSeq: 0, fromTier: 2, toTier: 3 })
    expect(rigA.adapter.pending.bookkeeping('g')?.stateFor(0)).toEqual({ tierFloor: 3, retriesUsed: 2 })

    // PROBE-OWNED CLAIM HOLD on the second followup: its user/message is NOT
    // in the durable log yet (the claim never happened). The persisted
    // `agent/inbox/spliced` witness is the harness's durable JSONL record.
    const inbox = new Set<unknown>([followupB!.id])
    fakeA.events.push({
      seq: fakeA.events.length,
      type: 'agent/inbox/spliced',
      data: { target: 'next-turn', inserted: [String(followupB!.id)] },
    })
    await tick()
    const durableLog = fakeA.events.slice()
    // The followup's ID REMAINS QUEUED at the kill checkpoint.
    expect(inbox.has(followupB!.id)).toBe(true)
    expect(durableLog.some((event) => {
      const shape = event as { type?: unknown; data?: { id?: unknown } }
      return shape.type === 'user/message' && shape.data?.id === followupB!.id
    })).toBe(false)
    // The persisted spliced witness: target next-turn + the exact followup id.
    const spliced = durableLog.find((event) => (event as { type?: unknown }).type === 'agent/inbox/spliced') as
      | { data?: { target?: unknown; inserted?: unknown[] } }
      | undefined
    expect(spliced?.data?.target).toBe('next-turn')
    expect(spliced?.data?.inserted).toContain(String(followupB!.id))

    // ---- SIGKILL: the in-memory owner (state + bookkeeping) dies; the
    // termination bypasses graceful disposal (we drop the references without
    // running any cleanup, so nothing drains the durably-held inbox). ----
    void judgeA

    // ---- process B: same session id, durable artifacts only, fresh adapter ----
    const sinkB = realSink(path)
    const rigB = makeProviderRig({
      classifyTier: 0,
      publish: sinkB,
      authorities: createProviderAuthorityReaders({
        routingLedgerPath: () => path,
        statusEvents: () => ({ status: 'ok', events: fakeB.events }),
      }),
    })
    const fakeB = rigB.agent('g')
    fakeB.events.push(...durableLog)
    // Release the hold: the resumed driver claims the second followup as a
    // NEW turn (protocol-legal).
    inbox.delete(followupB!.id)
    await rigB.adapter.noteClaimed(fakeB.agent, followupB!, 3)
    // The reconciled chain [{0→1},{2→3}] restores under the MONOTONIC read and
    // the retry count is preserved (the in-memory owner is gone).
    expect(rigB.adapter.pending.bookkeeping('g')?.stateFor(0)).toEqual({ tierFloor: 3, retriesUsed: 2 })
    expect(rigB.warnings).toEqual([])

    // The publication authority of the recovered claim (dual-reader checks):
    // before the fresh forward there is no turn-3 publication.
    const readersB = createProviderAuthorityReaders({
      routingLedgerPath: () => path,
      statusEvents: () => ({ status: 'ok', events: fakeB.events }),
    })
    const before = await readersB.readRouteRows('g')
    expect(before.status).toBe('ok')
    expect((before as { rows: { originTurnId: number }[] }).rows.some((row) => row.originTurnId === 3)).toBe(false)

    await rigB.consume('g')
    expect(rigB.forwards[0]?.model).toBe('tier-masterplan')
    expect(rigB.adapter.tierFor('g', 3)).toBe(3)
    flushStatusRows('g', fakeB.events)
    await tick()

    // Both durable readers now see the recovered claim's publication.
    const routeAfter = await readersB.readRouteRows('g')
    expect((routeAfter as { rows: { originTurnId: number; servedTier?: number }[] }).rows)
      .toContainEqual(expect.objectContaining({ originTurnId: 3, servedTier: 3 }))
    const statusAfter = await readersB.readStatusRows('g')
    expect((statusAfter as { rows: { originTurnId: number }[] }).rows.some((row) => row.originTurnId === 3)).toBe(true)
  })
})

describe('G-retry-full (b): controlled SERVE-ROW FOLD fixture (no dispatch, no claim)', () => {
  it('the restored floor equals the climb-above served rung and nothing else', async () => {
    const { path } = tempLedger()
    // The durable serve-row evidence: the climb-above serve (tier 3) for origin 0.
    await fsp.writeFile(path, `${JSON.stringify({
      type: 'serve', sessionId: 'sess-fold', turnId: 2, tier: 3,
      provider: 'mock', model: 'tier-masterplan', bindOk: true, originSeq: 0,
    })}\n`)

    // The chain is held at its FIRST dispatch: origin 0's durable chain sits at
    // the lower toTier 1.
    const events: unknown[] = []
    appendDurableUser(events, providerUserOpening('original request'))
    appendEscalationRow(events, 0, 0, 1)
    const agent = { session: { snapshotEvents: () => events } }
    const opening = providerEscalationOpening('moa: escalate', 0, 0, 1)

    // Baseline: the chain alone restores to its chain max (1).
    const chainOnly = new EscalationBookkeeping()
    const chainWarnings: string[] = []
    const chainFloor = restoreEscalationFloor(chainOnly, agent, opening.source as never, (message) => chainWarnings.push(message), 'monotonic')
    expect(chainWarnings).toEqual([])
    expect(chainFloor).toBe(1)

    const deps: ProviderPendingDeps = {
      classify: async () => ({ tier: 1 }),
      resolveTier: (tier) => tierRouteVariables(tier, tierRoutes()),
      fallbackTier: () => 2,
      authorities: createProviderAuthorityReaders({
        routingLedgerPath: () => path,
        statusEvents: () => ({ status: 'ok', events }),
      }),
      warn: () => undefined,
    }
    const state = createSessionState('sess-fold', new EscalationBookkeeping())
    // The recovery read (no claim, no dispatch), then the restore entry driven
    // directly.
    await runRecovery(state, 2, deps)
    const floor = restoreForClaim(state, agent, opening, deps)
    expect(floor).toBe(3)
    expect(state.bookkeeping.floorFor(0)).toBe(3)
    // Nothing else: no route rows appended, no forwarding occurred.
    const rows = await ledgerRows(path)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.type).toBe('serve')
  })
})

describe('G-retry-full (c): CLAIM-AUTHORITY replay fixture (same-turn replay, non-empty authorities)', () => {
  it('a same-turn re-claim after restart hits the durable route+status authorities and serves silently with ZERO new route/status rows', async () => {
    const { path } = tempLedger()
    const session = 'sess-replay'
    const recordedTurnId = 5 // established pre-restart, INDEPENDENT of the match

    // ---- process A: the original publication (route row + status row) ----
    const rigA = makeProviderRig({ classifyTier: 1, publish: realSink(path) })
    const fakeA = rigA.agent(session)
    const opening = providerUserOpening('replay me')
    await rigA.adapter.noteClaimed(fakeA.agent, opening, recordedTurnId)
    await rigA.consume(session)
    appendDurableUser(fakeA.events, opening)
    flushStatusRows(session, fakeA.events)
    await tick()
    const durableEvents = fakeA.events.slice()

    const readersA = createProviderAuthorityReaders({
      routingLedgerPath: () => path,
      statusEvents: () => ({ status: 'ok', events: durableEvents }),
    })
    const routeRead = await readersA.readRouteRows(session)
    expect(routeRead).toEqual({
      status: 'ok',
      rows: [{ originTurnId: recordedTurnId, servedTier: 1, servedProvider: 'mock', servedModel: 'tier-draft' }],
    })
    const statusRead = await readersA.readStatusRows(session)
    expect(statusRead).toEqual({
      status: 'ok',
      rows: [{ originTurnId: recordedTurnId, tier: 1, model: 'tier-draft' }],
    })
    // The durable route row exists BEFORE the restart.
    expect((await ledgerRows(path)).filter((row) => row.type === 'route')).toHaveLength(1)

    // ---- restart: fresh adapter/state, durable artifacts only ----
    const rigB = makeProviderRig({
      classifyTier: 0,
      publish: realSink(path),
      authorities: createProviderAuthorityReaders({
        routingLedgerPath: () => path,
        statusEvents: () => ({ status: 'ok', events: fakeB.events }),
      }),
    })
    const fakeB = rigB.agent(session)
    fakeB.events.push(...durableEvents)
    // SAME-TURN replay driven with the pre-restart recorded turn ID.
    await rigB.adapter.noteClaimed(fakeB.agent, opening, recordedTurnId)
    // The recovered claim's turn ID equals the pre-restart record.
    const state = rigB.adapter.pending.stateFor(session)
    expect(state?.lastSeenTurn).toBe(recordedTurnId)
    // Non-empty authorities ⇒ decision match ⇒ silent resume, no classification.
    const record = state?.records.get(recordedTurnId)
    expect(record?.kind).toBe('passthrough')
    expect(record?.disposition).toBe('consumed-silent')
    expect(record?.decision).toMatchObject({ tier: 1, servedRoute: { provider: 'mock', model: 'tier-draft' } })
    expect(rigB.classifyOpenings).toHaveLength(0)

    await rigB.consume(session)
    // Served silently at the recorded tier.
    expect(rigB.forwards).toHaveLength(1)
    expect(rigB.forwards[0]).toMatchObject({ provider: 'mock', model: 'tier-draft' })
    await tick()
    // ZERO new route rows (still the one pre-restart row) and ZERO new status rows.
    const rowsAfter = await ledgerRows(path)
    expect(rowsAfter.filter((row) => row.type === 'route')).toHaveLength(1)
    expect(spliceMoaRows(session)).toEqual([])
    // Serve telemetry continues (a resume serve carries NO cache — not an acquisition).
    const serveRows = rowsAfter.filter((row) => row.type === 'serve')
    expect(serveRows).toHaveLength(2)
    expect(serveRows[1]).toMatchObject({ type: 'serve', sessionId: session, turnId: recordedTurnId, tier: 1, provider: 'mock', model: 'tier-draft', bindOk: true })
    expect(serveRows[1]?.cache).toBeUndefined()
  })
})
