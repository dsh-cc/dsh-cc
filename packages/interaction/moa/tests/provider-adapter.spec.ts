/**
 * Provider-form adapter specs (§4.3-5/-6, §4.5, §4.7): the replay strip, the
 * fully resolved zero-retry outer policy, the purpose gate (auxiliary exempt
 * from the floor rule), the per-tier effort re-clamp at the forward boundary,
 * and the named terminal finish-chunk failures.
 */

import { describe, expect, it } from 'vitest'
import { ReasoningEffortId, resolveRetryPolicy, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { makeProviderRig, providerEscalationOpening, providerUserOpening } from './provider-rig.ts'

function finishOf(chunks: StreamChunk[]): Extract<StreamChunk, { type: 'finish' }> | undefined {
  const finish = chunks.find((chunk) => chunk.type === 'finish')
  return finish === undefined ? undefined : finish as Extract<StreamChunk, { type: 'finish' }>
}

describe('provider-form adapter (§4.3-5/-6, §4.5, §4.7)', () => {
  it('replay strip: inner replayState is never yielded outward on the finish chunk', async () => {
    const rig = makeProviderRig({
      classifyTier: 1,
      innerChunks: [
        { type: 'block-start', index: 0, blockType: 'text' },
        { type: 'block-end', index: 0, block: { type: 'text', text: 'hi' } },
        { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { id: 'r1' }, blocks: [{ opaque: true }] } },
      ],
    })
    const fake = rig.agent('a1')
    await rig.adapter.noteClaimed(fake.agent, providerUserOpening('hello'), 1)
    const chunks = await rig.consume('a1')
    const finish = finishOf(chunks)
    expect(finish).toBeDefined()
    expect(finish?.reason).toEqual({ kind: 'stop' })
    expect(Object.prototype.hasOwnProperty.call(finish ?? {}, 'replayState')).toBe(false)
    // The non-terminal chunks are yielded verbatim.
    expect(chunks.filter((chunk) => chunk.type !== 'finish')).toHaveLength(2)
  })

  it('providerRetryPolicy returns the fully-resolved zero-retry ResolvedRetryPolicy (never a partial literal, never undefined)', () => {
    const rig = makeProviderRig()
    const policy = rig.adapter.providerRetryPolicy('moa')
    expect(policy).toBeDefined()
    expect(policy.mode).toBe('normal')
    expect(policy.maxRetries).toBe(0)
    expect(policy).toEqual(resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'moa.provider'))
    expect(Array.isArray(policy.retryableCodes)).toBe(true)
    expect(policy.retryableCodes.length).toBeGreaterThan(0)
  })

  it('purpose gate: an auxiliary request bypasses the record store and the floor rule entirely', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const fake = rig.agent('a2')
    // A pending classify record (tier 1) AND a restored floor record (tier 3).
    await rig.adapter.noteClaimed(fake.agent, providerEscalationOpening('retry', 77, 1, 3), 1)
    const state = rig.adapter.pending.stateFor('a2')
    const floorRecord = state?.records.get(1)
    expect(floorRecord?.kind).toBe('floor')

    const chunks = await rig.consume('a2', { purpose: 'compaction' as never })
    expect(finishOf(chunks)?.reason.kind).toBe('stop')
    // The auxiliary path serves the fallback tier (blueprint), NOT the floor (masterplan).
    expect(rig.forwards.at(-1)).toMatchObject({ provider: 'mock', model: 'tier-blueprint' })
    expect(rig.forwards.at(-1)?.purpose).toBe('moa-forward')
    expect(rig.routeRows).toHaveLength(0)
    expect(rig.statusRows).toHaveLength(0)
    expect(rig.serveRows.at(-1)).toMatchObject({ turnId: -1, bindOk: false, reason: 'auxiliary' })
    expect(rig.serveRows.at(-1)?.cache).toBeUndefined()
    // Zero record interaction: the floor record is untouched.
    expect(state?.records.get(1)).toBe(floorRecord)
    expect(floorRecord?.disposition).toBe('open')
    expect(state?.postedTurns.size).toBe(0)

    // The ordinary main-conversation consume then serves per the floor record.
    await rig.consume('a2')
    expect(rig.forwards.at(-1)).toMatchObject({ provider: 'mock', model: 'tier-masterplan' })
    expect(rig.routeRows).toHaveLength(1)
  })

  it('forward effort re-clamp: a carried effort absent from the tier own efforts is removed from the inner options', async () => {
    const tierOffersLow = makeProviderRig({
      classifyTier: 1,
      resolveModelInfo: async (provider, model) => ({
        provider,
        id: model,
        name: model,
        reasoning: { efforts: [{ id: ReasoningEffortId('low'), name: 'low' }] },
      }),
    })
    const unsupported = tierOffersLow.agent('a3')
    await tierOffersLow.adapter.noteClaimed(unsupported.agent, providerUserOpening('hello'), 1)
    await tierOffersLow.consume('a3', { reasoningEffort: ReasoningEffortId('high') })
    expect(tierOffersLow.forwards[0]?.reasoningEffort).toBeUndefined()
    expect(tierOffersLow.serveRows.at(-1)?.effectiveEffort).toBeUndefined()

    const tierOffersHigh = makeProviderRig({ classifyTier: 1 })
    const supported = tierOffersHigh.agent('a4')
    await tierOffersHigh.adapter.noteClaimed(supported.agent, providerUserOpening('hello'), 1)
    await tierOffersHigh.consume('a4', { reasoningEffort: ReasoningEffortId('high') })
    expect(tierOffersHigh.forwards[0]?.reasoningEffort).toBe(ReasoningEffortId('high'))
    expect(tierOffersHigh.serveRows.at(-1)?.effectiveEffort).toBe('high')
  })

  it('MOA_SELF_ROUTE: a resolved tier naming provider moa fails loud as a finish chunk, once per process', async () => {
    const rig = makeProviderRig({ classifyTier: 1, tierRoutes: { 1: { provider: 'moa', model: 'moa' } } })
    const fake = rig.agent('a5')
    await rig.adapter.noteClaimed(fake.agent, providerUserOpening('hello'), 1)
    const chunks = await rig.consume('a5')
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('MOA_SELF_ROUTE')
    expect(rig.forwards).toHaveLength(0)
    expect(rig.routeRows).toHaveLength(0)
    expect(rig.serveRows).toHaveLength(0)
    expect(rig.warnings.filter((warning) => warning.includes('self-route'))).toHaveLength(1)
    // A second call does not re-warn (once per process).
    await rig.consume('a5')
    expect(rig.warnings.filter((warning) => warning.includes('self-route'))).toHaveLength(1)
  })

  it('MOA_NO_SERVABLE_RUNG: exhausted on both sides of the floor is a named terminal finish chunk with zero forwards', async () => {
    const rig = makeProviderRig({ classifyTier: 1, tierRoutes: { 2: undefined, 3: undefined } })
    const fake = rig.agent('a6')
    await rig.adapter.noteClaimed(fake.agent, providerEscalationOpening('retry', 8, 1, 2), 1)
    const chunks = await rig.consume('a6')
    const finish = finishOf(chunks)
    expect(finish?.reason.kind).toBe('error')
    if (finish?.reason.kind === 'error') expect(finish.reason.failure.code).toBe('MOA_NO_SERVABLE_RUNG')
    expect(rig.forwards).toHaveLength(0)
    expect(rig.routeRows).toHaveLength(0)
    expect(rig.serveRows).toHaveLength(0)
  })

  it('no sessionId in options: silent no-claim fallback with rows turnId -1, bindOk false (no global slot)', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const chunks = await rig.consume(undefined)
    expect(finishOf(chunks)?.reason.kind).toBe('stop')
    expect(rig.forwards).toHaveLength(1)
    expect(rig.forwards[0]).toMatchObject({ provider: 'mock', model: 'tier-blueprint' })
    expect(rig.serveRows).toEqual([expect.objectContaining({ turnId: -1, bindOk: false, reason: 'no-claim' })])
    expect(rig.routeRows).toHaveLength(0)
  })
})
