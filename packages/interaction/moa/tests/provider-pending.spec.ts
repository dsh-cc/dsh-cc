/**
 * Provider-form state-machine specs (§8 S1 fixtures): stale-claim
 * no-mutation, entry-path claim-first, publish-once, the late-binding raise,
 * the FORWARD-FLOOR pair on ordinary and late forwards, MOA_NO_SERVABLE_RUNG's
 * above-floor case, and the unknown-T no-claim silent fallback.
 */

import { describe, expect, it } from 'vitest'
import { makeProviderRig, providerEscalationOpening, providerUserOpening } from './provider-rig.ts'

describe('provider-form pending state machine (§4.3-4.4)', () => {
  it('stale-claim no-mutation: a turn < lastSeenTurn claim never mutates state', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const fake = rig.agent('s1')
    await rig.adapter.noteClaimed(fake.agent, providerUserOpening('first request'), 5)
    const state = rig.adapter.pending.stateFor('s1')
    expect(state).toBeDefined()
    const recordBefore = state!.records.get(5)
    const lastClaimBefore = { ...state!.lastClaim }
    const lastSeenBefore = state!.lastSeenTurn
    expect(lastSeenBefore).toBe(5)
    expect(recordBefore?.kind).toBe('classify')
    expect(rig.classifyOpenings).toHaveLength(1)

    // The stale claim (turn 3 < 5) is dropped BEFORE the lastClaim write.
    await rig.adapter.noteClaimed(fake.agent, providerUserOpening('stale request'), 3)

    expect(state!.lastSeenTurn).toBe(lastSeenBefore)
    expect(state!.lastClaim).toEqual(lastClaimBefore)
    expect(state!.lastClaim?.turn).toBe(5)
    expect(state!.lastClaim?.text).toBe('first request')
    expect([...state!.records.keys()]).toEqual([5])
    expect(state!.records.get(5)).toBe(recordBefore)
    expect(state!.records.has(3)).toBe(false)
    expect(rig.classifyOpenings).toHaveLength(1)
    expect(rig.routeRows).toHaveLength(0)
    expect(rig.serveRows).toHaveLength(0)
  })

  it('entry-path claim-first: the claim creates the state, runs recovery before any record, then classifies', async () => {
    const observedDuringRecovery: number[] = []
    let rig: ReturnType<typeof makeProviderRig>
    rig = makeProviderRig({
      classifyTier: 1,
      authorities: {
        readRouteRows: async (sessionId: string) => {
          observedDuringRecovery.push(rig.adapter.pending.stateFor(sessionId)?.records.size ?? -1)
          return { status: 'empty' }
        },
        readStatusRows: async () => ({ status: 'empty' }),
      },
    })
    const fake = rig.agent('s2')
    await rig.adapter.noteClaimed(fake.agent, providerUserOpening('hello world'), 1)

    // Recovery (the authority read) ran BEFORE any record was created.
    expect(observedDuringRecovery).toEqual([0])
    const state = rig.adapter.pending.stateFor('s2')
    expect(state?.lastSeenTurn).toBe(1)
    expect(state?.recoveryDone).toBe(true)
    expect(state?.records.get(1)?.kind).toBe('classify')
    expect(state?.records.get(1)?.claimText).toBe('hello world')
    expect(rig.classifyOpenings).toHaveLength(1)

    await rig.consume('s2')
    expect(rig.forwards).toHaveLength(1)
    expect(rig.forwards[0]?.provider).toBe('mock')
    expect(rig.forwards[0]?.model).toBe('tier-draft')
    expect(rig.forwards[0]?.purpose).toBe('moa-forward')
    expect(rig.routeRows).toEqual([
      expect.objectContaining({
        via: 'provider',
        originTurnId: 1,
        cache: 'claim',
        servedTier: 1,
        servedProvider: 'mock',
        servedModel: 'tier-draft',
        bindOk: true,
      }),
    ])
  })

  it('publish-once: repeated consumes of the same turn forward again but publish exactly once', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const fake = rig.agent('s3')
    await rig.adapter.noteClaimed(fake.agent, providerUserOpening('hello'), 1)
    await rig.consume('s3')
    await rig.consume('s3')

    expect(rig.forwards).toHaveLength(2)
    expect(rig.forwards[0]?.model).toBe('tier-draft')
    expect(rig.forwards[1]?.model).toBe('tier-draft')
    expect(rig.routeRows).toHaveLength(1)
    expect(rig.statusRows).toHaveLength(1)
    expect(rig.serveRows).toHaveLength(2)
    expect(rig.serveRows[0]).toMatchObject({ turnId: 1, tier: 1, bindOk: true, cache: 'claim' })
    expect(rig.serveRows[1]).toMatchObject({ turnId: 1, tier: 1, bindOk: true, cache: 'claim' })
    expect(rig.adapter.pending.tierFor('s3', 1)).toBe(1)
    const state = rig.adapter.pending.stateFor('s3')
    expect(state?.postedTurns.has(1)).toBe(true)
    expect(state?.records.get(1)?.disposition).toBe('consumed-published')
  })

  it('late-binding raise: a late escalation claim binds {originSeq, floorTier} into the frozen record and the next forward raises', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const fake = rig.agent('s4')
    await rig.adapter.noteClaimed(fake.agent, providerUserOpening('hello'), 1)
    await rig.consume('s4')
    expect(rig.routeRows).toHaveLength(1)
    expect(rig.statusRows).toHaveLength(1)
    const record = rig.adapter.pending.recordFor('s4', 1)
    expect(record?.kind).toBe('classify')
    expect(record?.disposition).toBe('consumed-published')
    expect(record?.decision).toMatchObject({
      tier: 1,
      cacheSource: 'claim',
      servedRoute: { provider: 'mock', model: 'tier-draft' },
    })

    // A same-turn escalation-class claim on the frozen turn: successful restore.
    const escalation = providerEscalationOpening('retry', 42, 1, 3)
    await rig.adapter.noteClaimed(fake.agent, escalation, 1)

    // Record-level binding write: kind, origin, claim and prior publication preserved.
    expect(rig.adapter.pending.recordFor('s4', 1)).toBe(record)
    expect(record?.kind).toBe('classify')
    expect(record?.origin).toBeUndefined()
    expect(record?.disposition).toBe('consumed-published')
    expect(record?.claimText).toBe('hello')
    expect(record?.decision).toMatchObject({
      tier: 1,
      cacheSource: 'claim',
      servedRoute: { provider: 'mock', model: 'tier-draft' },
      originSeq: 42,
      floorTier: 3,
    })
    // No new route/status rows for the late event.
    expect(rig.routeRows).toHaveLength(1)
    expect(rig.statusRows).toHaveLength(1)
    expect(rig.adapter.pending.bookkeeping('s4')?.floorFor(42)).toBe(3)

    // The next forward raises to the walk-resolved rung from the LIVE FLOOR.
    await rig.consume('s4')
    expect(rig.forwards).toHaveLength(2)
    expect(rig.forwards[1]).toMatchObject({ provider: 'mock', model: 'tier-masterplan' })
    expect(rig.serveRows.at(-1)).toMatchObject({ turnId: 1, tier: 3, cache: 'claim', bindOk: true, originSeq: 42 })
    expect(rig.routeRows).toHaveLength(1)
    expect(rig.statusRows).toHaveLength(1)
    // FORWARD-FLOOR on the late forward: the pair moves together.
    expect(rig.adapter.pending.bookkeeping('s4')?.floorFor(42)).toBe(3)
    expect(rig.adapter.pending.tierFor('s4', 1)).toBe(3)
  })

  it('FORWARD-FLOOR pair on an ordinary (fresh floor record) forward, including a climb above the max', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const fake = rig.agent('s5')
    const escalation = providerEscalationOpening('retry', 9, 1, 2)
    await rig.adapter.noteClaimed(fake.agent, escalation, 1)
    const record = rig.adapter.pending.recordFor('s5', 1)
    expect(record?.kind).toBe('floor')
    expect(record?.decision).toMatchObject({ tier: 2 })

    await rig.consume('s5')
    expect(rig.forwards[0]).toMatchObject({ provider: 'mock', model: 'tier-blueprint' })
    expect(rig.routeRows[0]).toMatchObject({ cache: 'floor', servedTier: 2, originTurnId: 1, bindOk: true })
    // Ordinary forward: recordFloor + tierFor := servedRung (2).
    expect(rig.adapter.pending.bookkeeping('s5')?.floorFor(9)).toBe(2)
    expect(rig.adapter.pending.tierFor('s5', 1)).toBe(2)

    // The blueprint rung becomes unresolvable: the walk climbs above the max
    // and the FORWARD-FLOOR pair follows the learned rung together.
    rig.setTier(2, undefined)
    await rig.consume('s5')
    expect(rig.forwards[1]).toMatchObject({ provider: 'mock', model: 'tier-masterplan' })
    expect(rig.adapter.pending.bookkeeping('s5')?.floorFor(9)).toBe(3)
    expect(rig.adapter.pending.tierFor('s5', 1)).toBe(3)
    expect(rig.routeRows).toHaveLength(1)
    expect(rig.statusRows).toHaveLength(1)
  })

  it('MOA_NO_SERVABLE_RUNG above-floor case: an unresolvable blueprint floor with a usable masterplan serves masterplan', async () => {
    const rig = makeProviderRig({ classifyTier: 1, tierRoutes: { 2: undefined } })
    const fake = rig.agent('s6')
    const escalation = providerEscalationOpening('retry', 5, 1, 2)
    await rig.adapter.noteClaimed(fake.agent, escalation, 1)

    const chunks = await rig.consume('s6')
    expect(chunks.every((chunk) => chunk.type !== 'finish' || chunk.reason.kind !== 'error')).toBe(true)
    expect(rig.forwards).toHaveLength(1)
    expect(rig.forwards[0]).toMatchObject({ provider: 'mock', model: 'tier-masterplan' })
    expect(rig.routeRows[0]).toMatchObject({ cache: 'floor', servedTier: 3, originTurnId: 1 })
    expect(rig.adapter.pending.tierFor('s6', 1)).toBe(3)
  })

  it('unknown-T no-claim silent fallback: a stream-first state serves the fallback silently with no record until a claim binds T', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const fake = rig.agent('s7')

    const first = await rig.consume('s7')
    expect(first.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(rig.forwards).toHaveLength(1)
    expect(rig.forwards[0]).toMatchObject({ provider: 'mock', model: 'tier-blueprint' })
    expect(rig.routeRows).toHaveLength(0)
    expect(rig.statusRows).toHaveLength(0)
    expect(rig.serveRows).toHaveLength(1)
    expect(rig.serveRows[0]).toMatchObject({ turnId: -1, bindOk: false, reason: 'no-claim' })
    expect(rig.serveRows[0]?.cache).toBeUndefined()
    const state = rig.adapter.pending.stateFor('s7')
    expect(state?.records.size).toBe(0)
    expect(state?.lastSeenTurn).toBeUndefined()
    expect(rig.classifyOpenings).toHaveLength(0)

    // Per-call oracle until the first claim binds T.
    await rig.consume('s7')
    expect(rig.forwards).toHaveLength(2)
    expect(rig.routeRows).toHaveLength(0)
    expect(rig.adapter.pending.stateFor('s7')?.records.size).toBe(0)

    // The first claim binds T and classification serves normally.
    await rig.adapter.noteClaimed(fake.agent, providerUserOpening('hello'), 1)
    await rig.consume('s7')
    expect(rig.forwards.at(-1)).toMatchObject({ provider: 'mock', model: 'tier-draft' })
    expect(rig.routeRows).toHaveLength(1)
    expect(rig.routeRows[0]).toMatchObject({ cache: 'claim', originTurnId: 1, servedTier: 1 })
  })
})
