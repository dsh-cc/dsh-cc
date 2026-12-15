import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createLiveSession, createUnpublishedSession, MemorySessionDataService, mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import * as commandBranch from '@dsh-cc/command-branch'
import { formatBranchError, formatBranchSuccess } from '@dsh-cc/command-branch/branch'

/** A minimal agent whose session is whatever object we pass. */
function fakeAgent(session: { id: SessionId }): Agent {
  return {
    id: session.id,
    options: {},
    session: session as unknown as Agent['session'],
    inbox: null as never,
    ctx: new Context(),
    model: undefined,
    get status(): 'idle' { return 'idle' },
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel: () => {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  } as unknown as Agent
}

/**
 * Harness 0.3.0: the projection registry injects sessionData, so a plain
 * in-memory provider must precede it or the systemPrompt chain (and every
 * service behind it) never activates.
 */
async function mountBase(): Promise<Context> {
  const ctx = new Context()
  // The full loop dependency stack: createLiveSession needs the store and a
  // sessionData provider, and ctx.agents.create (the fork publication path)
  // needs the loop's registered agent factory.
  await mountAgentLoopTestDependencies(ctx, {})
  await ctx.plugin(AgentLoop, {})
  return ctx
}

/** A one-turn seed log so /branch has a started turn to cut from. */
const turnSeed: readonly SessionEvent[] = [
  { type: 'turn/start', seq: SessionSeq(0), time: 0, data: { turn: 1 } },
]

describe('/branch human command', () => {
  it('registers the branch command', async () => {
    const ctx = await mountBase()
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(commandBranch)
    const session = await createLiveSession(ctx, { id: SessionId(`command-branch-reg-${Math.random()}`) })
    const agent = fakeAgent(session)
    await ctx.agents.register(agent)
    expect(ctx.commands.find(agent, 'branch')).toBeDefined()
  })

  it('degrades gracefully when no session store is mounted', async () => {
    // Bare composition on purpose: projections + a sessionData provider so
    // AgentRegistry can mount, but NO session store — the degrade path.
    const ctx = new Context()
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(commandBranch)
    // A real (unpublished) Session: commands.execute appends lifecycle
    // events, so a bare {id} stub cannot ride this path.
    const session = await createUnpublishedSession(ctx, { id: SessionId(`command-branch-nostore-${Math.random()}`) })
    const agent = fakeAgent(session)
    await ctx.agents.register(agent)
    const execution = await ctx.commands.execute(agent, '/branch', [], new AbortController().signal)
    expect(execution?.result.kind).toBe('success')
    expect((execution?.result as { text: string }).text).toContain('No session store is mounted')
  })

  it('forks the current session and reports the child id', async () => {
    const ctx = await mountBase()
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(commandBranch)
    const parent = await createLiveSession(ctx, { id: SessionId(`command-branch-${Math.random()}`), seed: turnSeed })
    const agent = fakeAgent(parent)
    await ctx.agents.register(agent)
    const before = ctx.sessions.get(parent.id)
    expect(before).toBeDefined()
    const execution = await ctx.commands.execute(agent, '/branch', [], new AbortController().signal)
    const text = (execution?.result as { text: string }).text
    const match = /Forked new session: (.*)/u.exec(text)
    expect(match).toBeTruthy()
    const childId = match![1]
    expect(childId).not.toBe(parent.id)
    expect(text).toContain(`dsh --resume ${childId}`)
  })

  it('forks with an optional note rendered back', async () => {
    const ctx = await mountBase()
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(commandBranch)
    const parent = await createLiveSession(ctx, { id: SessionId(`command-branch-note-${Math.random()}`), seed: turnSeed })
    const agent = fakeAgent(parent)
    await ctx.agents.register(agent)
    const execution = await ctx.commands.execute(agent, '/branch refactor-core', [], new AbortController().signal)
    expect((execution?.result as { text: string }).text).toContain('Branch "refactor-core" forked')
  })

  it('reports a fork failure as a friendly error', async () => {
    const ctx = await mountBase()
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(commandBranch)
    // A live session in a DIFFERENT context's store: the client face's fork
    // rejects unknown sources with a structured error.
    const other = await mountBase()
    const foreign = await createLiveSession(other, { id: SessionId(`command-branch-foreign-${Math.random()}`) })
    const agent = fakeAgent(foreign)
    await ctx.agents.register(agent)
    const execution = await ctx.commands.execute(agent, '/branch', [], new AbortController().signal)
    expect(execution?.result.kind).toBe('success')
    expect((execution?.result as { text: string }).text).toContain('Could not fork the current session')
  })
})

describe('/branch help interception', () => {
  it('answers a trailing help argument with formatted help text', async () => {
    const ctx = await mountBase()
    await ctx.plugin(CommandRuntime)
    await ctx.plugin(commandBranch)
    const session = await createLiveSession(ctx, { id: SessionId(`command-branch-help-${Math.random()}`) })
    const agent = fakeAgent(session)
    await ctx.agents.register(agent)
    const execution = await ctx.commands.execute(agent, '/branch help', [], new AbortController().signal)
    expect(execution?.result.kind).toBe('success')
    const text = (execution?.result as { text: string }).text
    expect(text).toContain('/branch')
    expect(text).toContain('Usage:')
    expect(text).toContain('[note]')
  })
})

describe('branch formatting', () => {
  it('renders the fork success text with the child id', () => {
    expect(formatBranchSuccess('child-1', '')).toContain('Forked new session: child-1')
    expect(formatBranchSuccess('child-1', '')).toContain('dsh --resume child-1')
    expect(formatBranchSuccess('child-1', 'refactor-core')).toContain('Branch "refactor-core" forked: child-1')
    expect(formatBranchError('SESSION_ALREADY_EXISTS')).toContain('Could not fork the current session')
  })
})
