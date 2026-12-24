/**
 * G-stamp probe (§8 S5, §4.7/§4.9): the provider-form `moa` route stamps the
 * outer surface literally `{provider:'moa', model:'moa'}` while the real wire
 * route is the resolved tier pair, and the inner tier's `replayState` never
 * reaches the outer finish.
 *
 * Two halves:
 * - REPLAY STRIP (§4.7 withdrawal): an inner canned fixture EMITS
 *   `replayState` on its terminal finish; the moa outer finish asserts it
 *   ABSENT (the harness agent loop then stamps no replayState on the
 *   assistant message). A direct call to the same canned tier is the positive
 *   control: the envelope passes through when moa is not in the middle.
 * - ROUTE STAMP (§4.9/§8 G-stamp): through the REAL agent loop the assistant
 *   message's model source carries the literal outer route
 *   `{provider:'moa', model:'moa'}`, while the canned server's request log
 *   proves the physical request went to the resolved tier route.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ModelRoutes } from '@dsh-cc/model-aliases'
import { DEFAULT_MOA_SETTINGS, type MoaSettings } from '../src/settings.ts'
import { createMoaProviderAdapter } from '../src/provider/adapter.ts'
import { resetRuntimeCore } from '../src/runtime-state.ts'
import { CANNED_CHUNKS, CannedTierAdapter, bootProviderForm, probeUserOpening, type BootRig } from './provider-boot-rig.ts'

const REPLAY_ENVELOPE = { response: { id: 'inner-response' }, blocks: [{ marker: 'inner-block' }] }

/** The canned inner tier stream: text + usage + stop, finish carrying `replayState`. */
const REPLAY_CHUNKS: StreamChunk[] = [
  ...CANNED_CHUNKS.slice(0, -1),
  { type: 'finish', reason: { kind: 'stop' }, replayState: REPLAY_ENVELOPE },
]

const contexts: Context[] = []
const rigs: BootRig[] = []
afterEach(() => {
  for (const ctx of contexts.splice(0)) void ctx.fiber.dispose()
  for (const rig of rigs.splice(0)) rig.close()
  resetRuntimeCore()
})

function routesOf(): ModelRoutes {
  const byAlias: Record<string, { provider: string; model: string }> = {}
  for (const alias of ['sketch', 'draft', 'blueprint', 'masterplan']) {
    byAlias[alias] = { provider: 'mock', model: `tier-${alias}` }
  }
  return { resolve: (alias?: string) => (alias === undefined ? undefined : byAlias[alias]) } as unknown as ModelRoutes
}

interface StampRig {
  ctx: Context
  tier: CannedTierAdapter
  agent: Awaited<ReturnType<Awaited<ReturnType<typeof mountAgentLoopTestHarness>>['create']>>
}

/** Real agent loop + harness LlmRuntime; the moa provider adapter + a canned tier adapter. */
async function bootStampRig(): Promise<StampRig> {
  resetRuntimeCore()
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const routes = routesOf()
  const settings: MoaSettings = { ...DEFAULT_MOA_SETTINGS, enabled: true, callBudgetMs: 2000 }
  const tier = new CannedTierAdapter(() => ({}), REPLAY_CHUNKS)
  ctx.llm.registerAdapter(['mock'], tier)
  const moa = createMoaProviderAdapter({
    readSettings: () => settings,
    routes: () => routes,
    resolveModelInfo: (provider: string, model: string, signal?: AbortSignal) => ctx.llm.resolveModelInfo(provider, model, signal),
    stream: (forwarded: GenerateOptions): AsyncIterable<StreamChunk> => ctx.llm.stream(forwarded),
    classify: async () => ({ tier: 1 }),
    warn: () => undefined,
    now: () => 1_700_000_000_000,
  })
  ctx.llm.registerAdapter(['moa'], moa)
  const agent = await harness.create(SessionId('moa-stamp'), { provider: 'moa', model: 'moa' })
  // The provider-form claim seam (production wiring: the tree's `moa` row
  // forwards every claim to the slot-owner adapter).
  agent.ctx.on('agent/inbox/claimed', ({ agent: claimed, message, turn }: { agent?: unknown; message: Parameters<typeof moa.noteClaimed>[1]; turn: number }) => {
    void moa.noteClaimed(claimed, message, turn)
  })
  return { ctx, tier, agent }
}

describe('G-stamp REPLAY STRIP: inner finish.replayState is absent from the outer finish (§4.7)', () => {
  it('the canned fixture really emits replayState — a DIRECT call to the tier carries it through', async () => {
    const rig = await bootStampRig()
    const chunks: StreamChunk[] = []
    for await (const chunk of rig.ctx.llm.stream({ provider: 'mock', model: 'tier-draft', messages: [] })) {
      chunks.push(chunk)
    }
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    expect(finish?.type).toBe('finish')
    expect(finish?.type === 'finish' ? finish.replayState : undefined).toEqual(REPLAY_ENVELOPE)
  })

  it('the moa outer finish CHUNK carries no replayState even though the inner tier emitted one', async () => {
    const rig = await bootProviderForm({ classify: () => ({ tier: 1 }), chunks: REPLAY_CHUNKS })
    rigs.push(rig)
    const probe = rig.agent('sess-strip')
    const opening = probeUserOpening('strip the replay state')
    await rig.moa.noteClaimed(probe.agent, opening, 1)
    const chunks = await rig.run('sess-strip', { messages: [opening] })
    const finish = chunks.find((chunk) => chunk.type === 'finish')
    expect(finish?.type).toBe('finish')
    expect(finish !== undefined && 'replayState' in finish).toBe(false)
    // Exactly one physical request reached the canned tier.
    expect(rig.tier.requests).toHaveLength(1)
    expect(rig.tier.requests[0]).toMatchObject({ provider: 'mock', model: 'tier-draft', purpose: 'moa-forward' })
  })

  it('the moa outer finish carries NO replayState — and the assistant message stamp carries none either', async () => {
    const rig = await bootStampRig()
    const opening = createUserMessage({ content: [{ type: 'text', text: 'stamp me' }], source: { kind: 'user' } })
    rig.agent.followup(opening)
    await rig.agent.whenIdle()

    // The physical request went to the resolved tier route, one request only.
    expect(rig.tier.requests).toHaveLength(1)
    expect(rig.tier.requests[0]).toMatchObject({ provider: 'mock', model: 'tier-draft', purpose: 'moa-forward' })

    // The durable assistant message stamps the literal OUTER route and carries
    // no replayState (the §4.7 strip — the inner envelope never escapes).
    const assistant = rig.agent.session.snapshotEvents().find((event) => event.type === 'assistant/message')
    expect(assistant?.type).toBe('assistant/message')
    const source = assistant?.type === 'assistant/message'
      ? (assistant.data as { message: { source: Record<string, unknown> } }).message.source
      : undefined
    expect(source?.provider).toBe('moa')
    expect(source?.model).toBe('moa')
    expect(source).not.toHaveProperty('replayState')
    expect('replayState' in (source ?? {})).toBe(false)
  }, 30_000)
})

describe('G-stamp ROUTE STAMP: literal outer {provider:"moa", model:"moa"}; canned request log proves the wire route', () => {
  it('the outer stream request is the moa route; the physical inner request is the resolved tier pair', async () => {
    const rig = await bootStampRig()
    const seen: { provider: string; model: string; purpose?: string }[] = []
    rig.ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<StreamChunk>) => {
      seen.push({ provider: options.provider, model: options.model, ...(options.purpose === undefined ? {} : { purpose: String(options.purpose) }) })
      return next()
    }, { global: true, prepend: true })
    const opening = createUserMessage({ content: [{ type: 'text', text: 'which route?' }], source: { kind: 'user' } })
    rig.agent.followup(opening)
    await rig.agent.whenIdle()

    // The waterfall saw the outer moa route first and the inner tier route second.
    expect(seen).toEqual([
      { provider: 'moa', model: 'moa' },
      { provider: 'mock', model: 'tier-draft', purpose: 'moa-forward' },
    ])
    // The canned server's request log proves the real wire route.
    expect(rig.tier.requests.map((request) => ({ provider: request.provider, model: request.model }))).toEqual([
      { provider: 'mock', model: 'tier-draft' },
    ])

    // The transcript carries the canned answer from the inner tier.
    const assistant = rig.agent.session.snapshotEvents().find((event) => event.type === 'assistant/message')
    const content = assistant?.type === 'assistant/message'
      ? (assistant.data as { message: { content: { type: string; text?: string }[] } }).message.content
      : []
    expect(content.filter((block) => block.type === 'text').map((block) => block.text).join('')).toBe('canned answer')
  }, 30_000)
})
