/**
 * D3.6 upstream-behavior pin (the S4 probe, kept green): WITHOUT the routes
 * service mounted, a fork-seed child whose parent carries an explicit durable
 * effort reports the RESTORED header effort under `AgentModel.current()` —
 * the options stamp is shadowed by the seeded log prefix. This is the probe
 * that killed the "options-effort survives by itself" hypothesis and forced
 * the spawn-path select in service.ts (covered end-to-end by
 * integration.spec.ts). If a future harness makes options win, this spec
 * turns red and the spawn-path select becomes redundant (delete it then).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { MockAdapter, textResponse } from '@dsh-cc/agent-loop-mock'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LlmModelReasoningInfo } from '@deepseek-ai/dsh-llm'
import { createTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const signal = new AbortController().signal

interface SubagentsSeam {
  startActivation(spec: {
    provider: string
    label: string
    prompt: readonly { type: 'text'; text: string }[]
    parent: Agent
    agentOptions?: Record<string, string>
    maxDepth?: number
    signal: AbortSignal
    delivery: 'parent' | 'caller'
  }): Promise<{ childId: string; result: Promise<{ stopReason: string }>; dispose(): Promise<void> }>
}

/** The bare agent-loop stack — deliberately NO routes service (probe surface). */
async function setup(script: ConstructorParameters<typeof MockAdapter>[0]): Promise<{
  ctx: Context
  adapter: MockAdapter
  parent: Agent
  subagents: SubagentsSeam
}> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  const root = mkdtempSync(join(tmpdir(), 'dsh-alias-probe-'))
  roots.push(root)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(AgentLoop)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  const reasoning: LlmModelReasoningInfo = {
    efforts: [
      { id: 'off', name: 'off' },
      { id: 'high', name: 'high' },
      { id: 'max', name: 'max' },
    ],
  }
  const adapter = new MockAdapter(script, reasoning)
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await createTestAgent(ctx, SessionId('parent'), { provider: 'mock', model: 'mock' })
  return { ctx, adapter, parent, subagents: ctx.get('subagents') as SubagentsSeam }
}

describe('fork-seed effort restoration (D3.6 probe surface)', () => {
  it('a fork-seed child reports the options-stamped effort: alpha.3 persists the resolved selection over the seed', async () => {
    const { ctx, adapter, parent, subagents } = await setup([textResponse('parent turn')])
    parent.model.select({ provider: 'mock', model: 'mock', reasoningEffort: ReasoningEffortId('high') })
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    expect(adapter.requests[0]).toMatchObject({ model: 'mock', reasoningEffort: 'high' })

    const run = await subagents.startActivation({
      provider: 'fork',
      label: 'fork-child',
      prompt: [{ type: 'text', text: 'inherited work' }],
      parent,
      agentOptions: { provider: 'mock', model: 'mock', reasoningEffort: 'max' },
      maxDepth: 3,
      signal,
      delivery: 'caller',
    })
    const child = ctx.agents.get(SessionId(run.childId))
    // 0.2.3-alpha.3 (harness 04a735f556 "persist model choices outside
    // descriptors"): a fresh creation appends an explicit model/selection
    // event carrying the RESOLVED agentOptions AFTER the seed replay, so the
    // stamped options effort ('max') now wins over the seeded request/header
    // ('high'). The rc.5 probe finding (seeded header wins) is superseded —
    // the child's selection is deterministic from the spawn options, which is
    // the D3.6 restoration goal achieved upstream.
    expect(child?.model.current()).toMatchObject({ provider: 'mock', model: 'mock', reasoningEffort: 'max' })
    await run.dispose().catch(() => {})
  })

  it('a plain spawn child keeps the options stamp (options honored with no recorded selection)', async () => {
    const { ctx, parent, subagents } = await setup([])
    const run = await subagents.startActivation({
      provider: 'spawn',
      label: 'spawn-child',
      prompt: [{ type: 'text', text: 'fresh work' }],
      parent,
      agentOptions: { provider: 'mock', model: 'mock', reasoningEffort: 'max' },
      maxDepth: 3,
      signal,
      delivery: 'caller',
    })
    const child = ctx.agents.get(SessionId(run.childId))
    expect(child?.model.current()).toMatchObject({ provider: 'mock', model: 'mock', reasoningEffort: 'max' })
    await run.dispose().catch(() => {})
  })
})
