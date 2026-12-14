import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it } from 'vitest'
import { realpathSync } from 'node:fs'
import { SessionId } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { getSessionCwd, resolveSessionCwd } from '../src/api.ts'
import { WORKTREE_ENTERED_EVENT } from '../src/events.ts'
import { serviceRig, tempDir } from './rig.ts'

/** Fake agent over a real Session, with an explicit header cwd. */
async function fakeAgent(headerCwd?: string): Promise<Agent> {
  const ctx = new Context()
  await ctx.plugin(MemorySessionDataService)
  const session = await createUnpublishedSession(ctx, { id: SessionId(`api-${Math.random()}`) })
  const face = {
    session: {
      id: session.id,
      seq: 0 as number,
      snapshotEvents: (): readonly unknown[] => session.snapshotEvents(),
      eventAt: (i: number): unknown => session.eventAt(i),
      append: session.append.bind(session),
      header: headerCwd === undefined ? {} : { cwd: headerCwd },
    },
  }
  return face as unknown as Agent
}

/** Append a legacy cwd event through the widened wire face (no writer API). */
function appendEntered(agent: Agent, path: string): void {
  ;(agent.session.append as unknown as (type: string, payload: { path: string }) => void)(WORKTREE_ENTERED_EVENT, { path })
}

/** A fake agent whose ctx resolves the given services by name. */
async function agentWithCtx(services: Record<string, unknown>, headerCwd?: string): Promise<Agent> {
  const agent = await fakeAgent(headerCwd)
  ;(agent as unknown as { ctx: unknown }).ctx = {
    get: (name: string): unknown => services[name],
  }
  return agent
}

describe('legacy fallback (service absent)', () => {
  it('folds worktree/entered over the header cwd', async () => {
    const agent = await fakeAgent('/tmp/header')
    appendEntered(agent, '/tmp/worktree')
    expect(resolveSessionCwd(agent)).toBe('/tmp/worktree')
  })

  it('falls back to the header cwd for an empty log', async () => {
    expect(resolveSessionCwd(await fakeAgent('/tmp/header'))).toBe('/tmp/header')
  })

  it('returns undefined when nothing records a cwd', async () => {
    expect(resolveSessionCwd(await fakeAgent())).toBeUndefined()
  })

  it('never throws for an agent without a ctx', async () => {
    const agent = await fakeAgent()
    expect(() => resolveSessionCwd(agent)).not.toThrow()
  })

  it('falls back to the caller fallback, then the process cwd', async () => {
    const agent = await fakeAgent()
    expect(getSessionCwd(agent, { fallback: '/tmp/fallback' })).toBe('/tmp/fallback')
    expect(getSessionCwd(agent)).toBe(process.cwd())
  })
})

describe('service-backed resolution (unit faces)', () => {
  it('treats a registered projection state as authoritative over the legacy fold', async () => {
    const agent = await agentWithCtx({
      workingDirectory: {},
      sessionProjections: { stateOf: (): unknown => null },
    }, '/tmp/header')
    appendEntered(agent, '/tmp/worktree')
    expect(resolveSessionCwd(agent)).toBeUndefined()
  })

  it('reads the projected string state', async () => {
    const agent = await agentWithCtx({
      workingDirectory: {},
      sessionProjections: { stateOf: (): unknown => '/tmp/projected' },
    })
    appendEntered(agent, '/tmp/worktree')
    expect(resolveSessionCwd(agent)).toBe('/tmp/projected')
  })

  it('falls back to the legacy fold when the projection key is unregistered', async () => {
    const agent = await agentWithCtx({
      workingDirectory: {},
      sessionProjections: { stateOf: (): unknown => undefined },
    })
    appendEntered(agent, '/tmp/worktree')
    expect(resolveSessionCwd(agent)).toBe('/tmp/worktree')
  })
})

describe('service-backed resolution (real rig)', () => {
  it('reports the header cwd for a fresh session', async () => {
    const rig = await serviceRig()
    const ws = tempDir()
    const session = await rig.session(ws)
    const agent = rig.agent(session)
    expect(resolveSessionCwd(agent)).toBe(ws)
    expect(getSessionCwd(agent)).toBe(ws)
    expect(rig.service.get(session)).toBe(ws)
  })

  it('reports the canonical path after a committed set and logs the native event', async () => {
    const rig = await serviceRig()
    const ws = tempDir('session-cwd-ws-')
    const target = tempDir('session-cwd-moved-')
    const session = await rig.session(ws)
    const agent = rig.agent(session)
    const committed = await rig.service.set(agent, target)
    const canonical = realpathSync(target)
    expect(committed).toBe(canonical)
    expect(resolveSessionCwd(agent)).toBe(canonical)
    expect(getSessionCwd(agent)).toBe(canonical)
    const events = session.snapshotEvents() as unknown as { type: string; data?: { cwd?: string } }[]
    expect(events.filter(event => event.type === 'workspace-root/change').at(-1)?.data?.cwd).toBe(canonical)
  })

  it('treats a registered null state as authoritative over a legacy fold', async () => {
    const rig = await serviceRig()
    const session = await rig.session()
    appendEntered(rig.agent(session), '/tmp/legacy-worktree')
    expect(resolveSessionCwd(rig.agent(session))).toBeUndefined()
  })
})
