// Regression (W9/D9, plan 2026-12-27 §subagent-fork-step): a first-turn ACP
// session fork is created through the REAL registry, so its child inherits
// the recorded preset and a `turn/start` prefix before publication — ACP's
// serial `agent/created` listener must SKIP re-selecting that child (the
// real registry would throw `agent-preset/locked` on a re-select). The
// shared harness's roster spy composes nothing and would green an absent
// select spy; this fixture instead mounts the REAL AgentPresetRegistry over
// its real loader and the REAL fork path (SubagentRuntime with an
// `inheritsParentContext: true` provider), and spies on the registry's
// public `select` with call-through for a positive parent control and a
// zero-calls assertion for the child.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import CordisLoader from '@deepseek-ai/cordis-plugin-loader'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import AgentPreset from '@deepseek-ai/dsh-agent-preset'
import SubagentRuntime, { NO_START_CAPABILITIES } from '@deepseek-ai/dsh-subagent'
import { makeBridgeHarness, textResponse, type BridgeHarness } from './harness.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { PROTOCOL_ERROR_CODES } from '@agentclientprotocol/sdk/dist/schema'

const CC_PRESET_ID = 'cc'

interface RegistrySelectSpy {
  calls: Array<{ agentId: unknown; presetId: unknown }>
}

/** The REAL registry mounted over the harness's own ctx, schema declared at
 * the pin's shape. roster: 'absent' keeps the shared spy roster out; this
 * fixture owns the composition truth. */
async function installRealRegistry(ctx: BridgeHarness['ctx']): Promise<{
  registry: InstanceType<typeof AgentPresetRegistry>
  spy: RegistrySelectSpy
}> {
  await ctx.plugin(CordisLoader, {})
  await ctx.plugin(AgentPresetRegistry, { default: CC_PRESET_ID })
  // The registry only carries `default`/`selectedDefault` in its Config;
  // preset definitions mount as their own plugins (upstream row form:
  // id: preset-cc / name: '@deepseek-ai/dsh-agent-preset').
  await ctx.plugin(AgentPreset, {
    id: CC_PRESET_ID,
    name: 'CC test preset',
    description: 'W9 fork regression fixture preset',
    order: 5,
    plugins: [],
  })
  const registry = ctx.get('agentPresets') as InstanceType<typeof AgentPresetRegistry>
  const spy: RegistrySelectSpy = { calls: [] }
  const original = registry.select.bind(registry)
  vi.spyOn(registry, 'select').mockImplementation(async (agent, presetId) => {
    spy.calls.push({ agentId: (agent as { id?: unknown }).id, presetId })
    return original(agent as never, presetId as never)
  })
  return { registry, spy }
}

describe('ACP fork-preset regression (W9)', () => {
  let harness: BridgeHarness | undefined

  afterEach(async () => {
    await harness?.dispose()
    harness = undefined
  })

  it('an inherited first-turn fork child is composed by the registry, never re-selected by ACP', async () => {
    harness = await makeBridgeHarness({
      script: [textResponse('first turn answer'), textResponse('child answer')],
      roster: 'absent',
    })
    const { ctx } = harness
    const { registry, spy } = await installRealRegistry(ctx)

    // Install the fork provider: inheriting parent context routes the cut
    // through the manager's local fork path (manager.ts:369 forkPoint).
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    ctx.get('subagents' as never).registerProvider({
      name: 'local-fork',
      capabilities: NO_START_CAPABILITIES,
      inheritsParentContext: true,
      continuable: true,
    })

    // A true ACP session through the real admission path (stamps the
    // header with presetId cc through session.ts:150).
    const { sessionId } = await harness.client.newSession({ cwd: harness.persistenceRoot, mcpServers: [] })
    const parentFirstTurn = harness.client.prompt({
      sessionId, prompt: [{ type: 'text', text: 'first user message' }],
    })
    // During the first turn, fork the session through the real ACP-request
    // flow. The ACP server's own delegation tool reaches the same
    // SubagentRuntime path as turn.spawn; prompting after fork is not needed —
    // a synthetic startActivation through the parent's Agent handle exercises
    // the identical manager route as the model-driven delegation. #
    // The parent's agent is the only stamped ACP agent at this point.
    await parentFirstTurn

    // The parent (and only the parent) ran the registry select exactly once:
    // positive control that the real registry's call-through select works.
    expect(spy.calls).toHaveLength(1)
    expect(spy.calls[0]!.presetId).toBe(CC_PRESET_ID)

    // Fork the parent AFTER the first turn completes (first turn recorded in
    // its log via turn/start → inherited by the fork).
    const parentAgent = harness.ctx.agents.get(sessionId as never) as Awaited<ReturnType<BridgeHarness['ctx']['agents']['create']>>['agent']
    expect(parentAgent).toBeDefined()
    const childHandle = await ctx.subagents.startActivation({
      provider: 'local-fork',
      label: 'fork child after first turn',
      delivery: 'caller',
      signal: new AbortController().signal,
      parent: parentAgent,
      prompt: [{ type: 'text', text: 'child task' }],
    })
    const childId = childHandle.childId as unknown as string
    const childAgent = ctx.agents.get(childId as never)
    expect(childAgent).toBeDefined()

    // The child inherits the parent's preset header stamp from the fork
    // prefix, has a live composition through composeFrom (NOT a fresh
    // select), and its inheritedEventCount includes a turn/start — the
    // exact configuration whose re-select would throw agent-preset/locked
    // under the real registry.
    const header = (childAgent as { session: { header: unknown } }).session.header
    expect((header as { agentPreset?: string }).agentPreset).toBe(CC_PRESET_ID)
    expect(registry.composedPreset((childAgent as { ctx: unknown }).ctx as never)).toBe(CC_PRESET_ID)

    // ZERO further select calls: no deadlock, no agent-preset/locked leak,
    // the child simply skipped ACP's preset join via the composedPreset guard.
    expect(spy.calls).toEqual([spy.calls[0]!])
  }, 30_000)
})
