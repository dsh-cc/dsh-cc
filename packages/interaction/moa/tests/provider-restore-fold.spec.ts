/**
 * Provider-form restore-fold fixtures (§4.4-2(c)(iv) RESTART FLOOR
 * PRESERVATION; §8 S3): the serve-row fold (originSeq strict-equality max),
 * TWO-ORIGINS (bidirectional), DEGRADE-PATH (the higher serve row lost), the
 * UNINTERRUPTED-RETRY live chain, the G-retry barrier (rebuild from durable
 * records alone after the in-memory owner dies, with the reconciled-chain /
 * climb-above-max leg restoring under the monotonic read) and the
 * LADDER-CHANGE single-resolution pairing of tierFor with the forward.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { originServeFloor } from '../src/escalation-restore.ts'
import { resetRuntimeCore } from '../src/runtime-state.ts'
import type { ProviderAuthorityReaders, RecoveryServeEvidence } from '../src/provider/pending.ts'
import {
  appendDurableAnswer,
  appendDurableUser,
  makeProviderJudge,
  makeProviderRig,
  providerEscalationOpening,
  providerUserOpening,
} from './provider-rig.ts'
import type { UserMessage } from '@deepseek-ai/dsh-llm'

afterEach(() => {
  resetRuntimeCore()
})

/** The two publication authorities (always readable empty) + a serve-row reader. */
function authoritiesWith(serveRows: RecoveryServeEvidence[] | undefined): ProviderAuthorityReaders {
  return {
    readRouteRows: async () => ({ status: 'empty' }),
    readStatusRows: async () => ({ status: 'empty' }),
    ...(serveRows === undefined ? {} : { readServeRows: async () => ({ status: 'ok' as const, rows: serveRows }) }),
  }
}

/** A durable session log with a user/message at an explicit seq and padding elsewhere. */
function logWithUsers(entries: { seq: number; message: UserMessage }[]): unknown[] {
  const events: unknown[] = []
  for (let seq = 0; seq <= Math.max(...entries.map((e) => e.seq)); seq++) {
    events.push({ seq, type: 'assistant/message', data: { turn: 0, message: { content: [{ type: 'text', text: 'pad' }] } } })
  }
  for (const { seq, message } of entries) {
    events[seq] = { seq, type: 'user/message', data: message }
  }
  return events
}

/** Append one durable escalation followup row to a log. */
function appendEscalationRow(events: unknown[], originSeq: number, fromTier: number, toTier: number): void {
  const seq = events.length
  events.push({
    seq,
    type: 'user/message',
    data: providerEscalationOpening('moa: escalate', originSeq, fromTier, toTier),
  })
}

describe('serve-row fold: originServeFloor (§4.4-2(c)(iv) SERVE-ROW ORIGIN IDENTITY)', () => {
  it('filters by originSeq STRICT EQUALITY alone: no reason/cache layer, absence of originSeq excluded', () => {
    const rows = [
      { tier: 2 }, // auxiliary serve: no originSeq — never feeds the max
      { originSeq: 5, tier: 1 },
      { originSeq: 5, tier: 3 }, // a fallback-reasoned / no-cache serve still counts
      { originSeq: '5', tier: 3 }, // strict equality: a string is not the origin
      { originSeq: 6, tier: 3 }, // another origin
    ]
    expect(originServeFloor(rows, 5)).toBe(3)
    expect(originServeFloor(rows, 6)).toBe(3)
    expect(originServeFloor(rows, 9)).toBeUndefined()
    expect(originServeFloor(undefined, 5)).toBeUndefined()
  })
})

describe('RESTART FLOOR PRESERVATION: the claim-time restore folds the origin serve rows', () => {
  it('DEGRADE-PATH unit fixture: the higher serve row absent ⇒ floor and forwarded tier are the chain-max rung', async () => {
    // The climb-above serve row was lost (append lost / crash-unflushed); the
    // escalation chain sits at the lower toTier and the chain-max rung is
    // resolvable after the restart.
    const rig = makeProviderRig({ classifyTier: 1, authorities: authoritiesWith([]) })
    const fake = rig.agent('d1')
    appendDurableUser(fake.events, providerUserOpening('original request'))
    appendEscalationRow(fake.events, 0, 0, 1)
    const opening = providerEscalationOpening('moa: escalate', 0, 0, 1)
    await rig.adapter.noteClaimed(fake.agent, opening, 2)
    await rig.consume('d1')
    expect(rig.adapter.pending.bookkeeping('d1')?.floorFor(0)).toBe(1)
    expect(rig.adapter.pending.tierFor('d1', 2)).toBe(1)
    expect(rig.forwards[0]?.model).toBe('tier-draft')
    expect(rig.routeRows[0]).toMatchObject({ originTurnId: 2, servedTier: 1, cache: 'floor' })
  })

  it('the higher serve row present lifts the recovered floor above the chain max', async () => {
    const rig = makeProviderRig({ classifyTier: 1, authorities: authoritiesWith([{ originSeq: 0, tier: 3 }]) })
    const fake = rig.agent('d2')
    appendDurableUser(fake.events, providerUserOpening('original request'))
    const opening = providerEscalationOpening('moa: escalate', 0, 0, 1)
    await rig.adapter.noteClaimed(fake.agent, opening, 2)
    await rig.consume('d2')
    // chain max is 1; the origin's serve row at 3 raises the recovered floor.
    expect(rig.adapter.pending.bookkeeping('d2')?.floorFor(0)).toBe(3)
    expect(rig.adapter.pending.tierFor('d2', 2)).toBe(3)
    expect(rig.forwards[0]?.model).toBe('tier-masterplan')
  })

  it('TWO-ORIGINS: B restores to its own higher rung from its fallback-reasoned no-cache status-only resume serve; A stays at its floor', async () => {
    // Origin B's ONLY higher evidence is a fallback-reasoned, no-cache,
    // status-only resume serve (the strictest flavor on BOTH retired filter
    // axes: dropping no-cache rows or reason-bearing rows fails this cell).
    const serveRows: RecoveryServeEvidence[] = [{ originSeq: 7, tier: 3 }]
    const rig = makeProviderRig({ classifyTier: 1, authorities: authoritiesWith(serveRows) })
    const fake = rig.agent('t1')
    fake.events.push(...logWithUsers([
      { seq: 3, message: providerUserOpening('origin A request') },
      { seq: 7, message: providerUserOpening('origin B request') },
    ]))
    // A's durable chain: sketch → draft. B's durable chain: draft → blueprint.
    appendEscalationRow(fake.events, 3, 0, 1)
    appendEscalationRow(fake.events, 7, 1, 2)

    // B's retry claim: floor = max(chain 2, B's serve row 3) = 3.
    await rig.adapter.noteClaimed(fake.agent, providerEscalationOpening('retry B', 7, 1, 2), 2)
    await rig.consume('t1')
    expect(rig.adapter.pending.bookkeeping('t1')?.floorFor(7)).toBe(3)
    expect(rig.forwards[0]?.model).toBe('tier-masterplan')

    // A's retry claim: B's higher serve row must NOT lift A; A restores to its own floor 1.
    await rig.adapter.noteClaimed(fake.agent, providerEscalationOpening('retry A', 3, 0, 1), 3)
    await rig.consume('t1')
    expect(rig.adapter.pending.bookkeeping('t1')?.floorFor(3)).toBe(1)
    expect(rig.forwards[1]?.model).toBe('tier-draft')
    // …and B's restored floor is untouched by A's claim.
    expect(rig.adapter.pending.bookkeeping('t1')?.floorFor(7)).toBe(3)
  })

  it('TWO-ORIGINS reverse direction: A restores to its own higher serve row while B keeps its higher rung', async () => {
    const serveRows: RecoveryServeEvidence[] = [{ originSeq: 3, tier: 2 }, { originSeq: 7, tier: 3 }]
    const rig = makeProviderRig({ classifyTier: 1, authorities: authoritiesWith(serveRows) })
    const fake = rig.agent('t2')
    fake.events.push(...logWithUsers([
      { seq: 3, message: providerUserOpening('origin A request') },
      { seq: 7, message: providerUserOpening('origin B request') },
    ]))
    await rig.adapter.noteClaimed(fake.agent, providerEscalationOpening('retry A', 3, 0, 1), 2)
    await rig.consume('t2')
    expect(rig.adapter.pending.bookkeeping('t2')?.floorFor(3)).toBe(2)
    expect(rig.forwards[0]?.model).toBe('tier-blueprint')
    await rig.adapter.noteClaimed(fake.agent, providerEscalationOpening('retry B', 7, 1, 2), 3)
    await rig.consume('t2')
    expect(rig.adapter.pending.bookkeeping('t2')?.floorFor(7)).toBe(3)
    expect(rig.forwards[1]?.model).toBe('tier-masterplan')
  })
})

describe('UNINTERRUPTED-RETRY: the live chain (state predates the escalation)', () => {
  it('claim-time restore establishes the (a)-mark; fresh floor publication succeeds with exactly one new route row', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const judge = makeProviderJudge(rig, { maxEscalations: 1 })
    const fake = rig.agent('u1')
    const opening = providerUserOpening('write a debounce function')
    await rig.adapter.noteClaimed(fake.agent, opening, 1)
    await rig.consume('u1')
    appendDurableUser(fake.events, opening)
    appendDurableAnswer(fake.events, 1)
    // State initialized BEFORE any escalation existed (recovery (a)+(b) ran
    // on the claim-created path with no escalation evidence).
    expect(rig.adapter.pending.stateFor('u1')?.recoveryDone).toBe(true)
    expect(rig.routeRows).toHaveLength(1)
    judge.stop(fake.agent, 1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const followup = fake.followups[0]
    expect(followup).toBeDefined()
    // The retry turn claims in the SAME process: the claim-time restore
    // (provenance-equivalent to the state-creation-time restore) is the (a)-mark.
    appendDurableUser(fake.events, followup!)
    await rig.adapter.noteClaimed(fake.agent, followup!, 2)
    await rig.consume('u1')
    // The fresh floor publication succeeded: exactly ONE new route row.
    expect(rig.routeRows).toHaveLength(2)
    expect(rig.routeRows[1]).toMatchObject({ originTurnId: 2, via: 'provider', servedTier: 2, cache: 'floor', bindOk: true })
    expect(rig.routeRows[1]?.servedModel).toBe('tier-blueprint')
    expect(rig.adapter.pending.recordFor('u1', 2)?.kind).toBe('floor')
    expect(rig.adapter.pending.recordFor('u1', 2)?.disposition).toBe('consumed-published')
    expect(rig.adapter.pending.tierFor('u1', 2)).toBe(2)
    expect(rig.forwards[1]?.model).toBe('tier-blueprint')
  })
})

describe('G-retry barrier (unit/integration): rebuild from durable records alone', () => {
  it('restart after a SECOND dispatch on a reconciled chain: floor served, retry count preserved, monotonic restore', async () => {
    // ---- process A (the bookkeeping owner; killed below) ----
    const rigA = makeProviderRig({ classifyTier: 0 })
    const judgeA = makeProviderJudge(rigA, { maxEscalations: 2 })
    const fakeA = rigA.agent('g')
    const opening = providerUserOpening('original request')
    await rigA.adapter.noteClaimed(fakeA.agent, opening, 1)
    await rigA.consume('g') // serves sketch
    appendDurableUser(fakeA.events, opening)
    appendDurableAnswer(fakeA.events, 1)
    expect(rigA.adapter.tierFor('g', 1)).toBe(0)

    // First reject → dispatch 1 ({0→1}); the followup lands in the log at
    // claim-time only, so the durable row below is the claimed followup.
    judgeA.stop(fakeA.agent, 1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const followupA = fakeA.followups[0]
    expect(followupA?.source).toMatchObject({ originSeq: 0, fromTier: 0, toTier: 1 })
    expect(rigA.adapter.pending.bookkeeping('g')?.stateFor(0)).toEqual({ tierFloor: 1, retriesUsed: 1 })

    // The marked retry turn forwards and CLIMBS: draft becomes unresolvable,
    // so the walk serves blueprint (2) above the recorded floor (1) — a
    // climb-above-max serve that writes NO durable escalation row.
    rigA.setTier(1, undefined)
    appendDurableUser(fakeA.events, followupA!)
    await rigA.adapter.noteClaimed(fakeA.agent, followupA!, 2)
    await rigA.consume('g')
    appendDurableAnswer(fakeA.events, 2)
    expect(rigA.forwards[1]?.model).toBe('tier-blueprint')
    expect(rigA.adapter.tierFor('g', 2)).toBe(2)
    expect(rigA.adapter.pending.bookkeeping('g')?.stateFor(0)).toEqual({ tierFloor: 2, retriesUsed: 1 })

    // The transient rung resolves again before the second dispatch (a fully
    // resolved ladder is the provider-form judge oracle, §4.6).
    rigA.setTier(1, { provider: 'mock', model: 'tier-draft' })
    // SECOND escalation dispatch from the still-eligible MARKED turn (fromTier
    // = the climbed rung 2 > the previous toTier 1 — a reconciled chain).
    judgeA.stop(fakeA.agent, 2)
    await new Promise((resolve) => setTimeout(resolve, 5))
    const followupB = fakeA.followups[1]
    expect(followupB?.source).toMatchObject({ originSeq: 0, fromTier: 2, toTier: 3 })
    expect(rigA.adapter.pending.bookkeeping('g')?.stateFor(0)).toEqual({ tierFloor: 3, retriesUsed: 2 })
    // The second followup is claimed only after the kill: its user/message is
    // NOT in the durable log yet (the pre-claim hold).
    const durableLog = fakeA.events.slice()

    // ---- SIGKILL: the in-memory owner (state + bookkeeping) dies ----
    // ---- process B: same session id, durable log only, fresh adapter ----
    const rigB = makeProviderRig({ classifyTier: 0 })
    const fakeB = rigB.agent('g')
    fakeB.events.push(...durableLog)
    await rigB.adapter.noteClaimed(fakeB.agent, followupB!, 3)
    // The reconciled chain [{0→1},{2→3}] restores under the MONOTONIC read
    // (strict adjacency would refuse fromTier 2 ≠ previous toTier 1).
    expect(rigB.adapter.pending.bookkeeping('g')?.stateFor(0)).toEqual({ tierFloor: 3, retriesUsed: 2 })
    expect(rigB.warnings).toEqual([])
    await rigB.consume('g')
    expect(rigB.forwards[0]?.model).toBe('tier-masterplan')
    expect(rigB.adapter.tierFor('g', 3)).toBe(3)
    expect(rigB.routeRows[0]).toMatchObject({ originTurnId: 3, servedTier: 3, cache: 'floor' })
  })

  it('restart recovery fixture: floor served and retry count preserved with no in-memory bookkeeping', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const fake = rig.agent('r1')
    appendDurableUser(fake.events, providerUserOpening('original request'))
    appendEscalationRow(fake.events, 0, 1, 2)
    const opening = providerEscalationOpening('moa: draft → blueprint, first answer rejected by judge', 0, 1, 2)
    await rig.adapter.noteClaimed(fake.agent, opening, 2)
    expect(rig.adapter.pending.bookkeeping('r1')?.stateFor(0)).toEqual({ tierFloor: 2, retriesUsed: 1 })
    await rig.consume('r1')
    expect(rig.forwards[0]?.model).toBe('tier-blueprint')
    expect(rig.adapter.tierFor('r1', 2)).toBe(2)
  })
})

describe('LADDER-CHANGE: the tierFor companion and the forward share ONE resolution', () => {
  it('a rung newly unresolvable before the forward: served rung and recorded tierFor both follow the walk', async () => {
    const rig = makeProviderRig({ classifyTier: 2 }) // blueprint decision
    const fake = rig.agent('l1')
    const opening = providerUserOpening('plan it')
    await rig.adapter.noteClaimed(fake.agent, opening, 1)
    // Ladder update between the claim and the forward: blueprint unresolvable.
    rig.setTier(2, undefined)
    await rig.consume('l1')
    // The walk descends decision → floor: blueprint gone, draft resolvable.
    expect(rig.forwards[0]?.model).toBe('tier-draft')
    expect(rig.adapter.pending.tierFor('l1', 1)).toBe(1)
    expect(rig.routeRows[0]).toMatchObject({ servedTier: 1, servedModel: 'tier-draft' })
  })

  it('a SECOND forward of a raised turn after a mid-turn ladder change asserts the pairing on the latest rung', async () => {
    const rig = makeProviderRig({ classifyTier: 0 })
    const fake = rig.agent('l2')
    const opening = providerUserOpening('plan it')
    await rig.adapter.noteClaimed(fake.agent, opening, 1)
    await rig.consume('l2') // publishes sketch (tier 0)
    expect(rig.adapter.pending.tierFor('l2', 1)).toBe(0)
    // Late-binding raise: {originSeq: 5, floorTier: 1} bound into the frozen record.
    await rig.adapter.noteClaimed(fake.agent, providerEscalationOpening('late', 5, 0, 1), 1)
    // Ladder change between the claim and the forward: draft (the bound floor) is unresolvable.
    rig.setTier(1, undefined)
    await rig.consume('l2')
    // Live floor 1, walk climbs to blueprint (2): tierFor follows the SAME rung.
    expect(rig.forwards[1]?.model).toBe('tier-blueprint')
    expect(rig.adapter.pending.tierFor('l2', 1)).toBe(2)
    expect(rig.adapter.pending.bookkeeping('l2')?.floorFor(5)).toBe(2)
    // A third forward after the rung resolves again: the live floor (2)
    // constrains the walk — both values stay paired at the latest rung.
    rig.setTier(1, { provider: 'mock', model: 'tier-draft' })
    await rig.consume('l2')
    expect(rig.forwards[2]?.model).toBe('tier-blueprint')
    expect(rig.adapter.pending.tierFor('l2', 1)).toBe(2)
  })
})
