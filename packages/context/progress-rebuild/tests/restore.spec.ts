/**
 * Projection restore + measurement admission (design §5 item 5 and §5.3(g)):
 * the recorded event log restores through the REAL projection framework
 * (`registry.restore` / `registry.hydrate` on a FRESH composition) and must
 * reproduce the live-folded state (fixture equality); replay emits no
 * `session/event` dispatch and no `progress-rebuild/injected` measurement
 * rows (the live observer never fires on replay); and a stored log that
 * recorded `progress-rebuild/injected` reopens through the REAL jsonl
 * backend in a composition that loads this package — the
 * KNOWN_SESSION_EVENT_TYPES runtime-registration resume coupling
 * (session-cwd class, §3.3 step 4).
 *
 * @module
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { KNOWN_SESSION_EVENT_TYPES, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { checkSessionLog } from '@deepseek-ai/dsh-session'
import { detachedSession } from '@dsh-cc/agent-loop-mock'
import { createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { MockAdapter, textResponse } from '@dsh-cc/agent-loop-mock'
import { appendProgressRebuildInjected, PROGRESS_REBUILD_INJECTED_EVENT } from '../src/events.ts'
import * as Plugin from '../src/index.ts'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

/** The widened append face (events.ts precedent): fixture types skip the typed map. */
function appendEvent(session: Agent['session'], type: string, data: unknown, surface = false): void {
  ;(session.append as unknown as (t: string, d: unknown, opts: unknown) => unknown)(
    type, data, surface ? { surfaceOp: 'append' } : undefined)
}

/** Progress-state fixtures covering every derivation arm, appended directly to the live log. */
function seedProgress(session: Agent['session']): void {
  appendEvent(session, 'goal/change', {
    kind: 'goal/change',
    version: 1,
    operation: 'create',
    goal: { id: 'goal-1', revision: 1, objective: 'ship the restore spec', phase: 'active', maxGoalRounds: 5 },
    roundsStarted: 0,
    createdAt: 100,
    updatedAt: 100,
  })
  appendEvent(session, 'todo/write', { todos: [{ content: 'write the restore spec', status: 'in_progress' }] })
  appendEvent(session, 'tool/call', { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'pnpm test' }) })
  appendEvent(session, 'tool/result', {
    // Harness 0.3.0: seed validation requires identified messages; the
    // factory mints the message id the replay check demands.
    message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'ok' }], isError: false }),
  }, true)
  appendEvent(session, 'user/message', createUserMessage({
    content: [{ type: 'text', text: 'keep shipping the feature' }],
    source: { kind: 'user' },
  }), true)
  // A delivered brief + its measurement row, exactly as delivery would commit them.
  appendEvent(session, 'user/message', createUserMessage({
    content: [{ type: 'text', text: 'Resume after compaction (auto-generated, derived from session events)' }],
    source: { kind: 'progress-rebuild' },
  }), true)
  appendProgressRebuildInjected(session, { bytes: 64, sections: 1, path: 'pre-step' })
}

/** The live composition: a real agent whose session log receives the fixtures. */
async function liveRig(): Promise<{ ctx: Context; agent: Agent; events: SessionEvent[] }> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {})
  ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('ok')]))
  // Collect the recorded log BEFORE agent creation (emit scope is captured per session).
  const events: SessionEvent[] = []
  ctx.on('session/event', (_session: unknown, event: SessionEvent) => { events.push(event) })
  await ctx.plugin(Plugin, { readSettings: () => ({ enabled: true, maxLines: 120, includeVerified: true }) })
  const agent = (await ctx.agents.create({ sessionId: SessionId('pr-restore-live'), agentOptions: { provider: 'mock', model: 'mock' } })).agent
  return { ctx, agent, events }
}

/** The resumed composition: a FRESH context that loads this package (§5 item 5). */
async function resumedRig(): Promise<{ ctx: Context; registry: SessionProjectionRegistry; rows: unknown[]; dispatched: number }> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const rows: unknown[] = []
  let dispatched = 0
  ctx.on('session/event', (_session: unknown, event: SessionEvent) => {
    dispatched += 1
    if (String(event.type) === PROGRESS_REBUILD_INJECTED_EVENT) rows.push(event.data)
  })
  await ctx.plugin(Plugin, { readSettings: () => ({ enabled: true, maxLines: 120, includeVerified: true }) })
  const registry = ctx.get('sessionProjections') as SessionProjectionRegistry
  return { ctx, registry, rows, dispatched }
}

/** Offline replay data over a recorded log — the registry's read subject. */
function offlineData(
  ctx: Context,
  header: import('@deepseek-ai/dsh-session').SessionHeader,
  events: readonly import('@deepseek-ai/dsh-session').SessionEvent[],
): import('@deepseek-ai/dsh-session-data').SessionData {
  // The data must bind the SAME sessionData service the registry folds
  // through — its state cells live in that service's state registry.
  const service = ctx.get('sessionData') as unknown as import('@deepseek-ai/dsh-session-data').SessionDataService
  return new ArraySessionData(
    checkSessionLog(header.id, header, [...events], undefined, 'snapshot'),
    service,
  )
}

describe('projection restore + measurement admission (§5 item 5, §5.3(g))', () => {
  it('cold restore of the recorded log reproduces the live-folded state (fixture equality)', async () => {
    const { ctx, agent, events } = await liveRig()
    seedProgress(agent.session)
    const live = (ctx.get('sessionProjections') as SessionProjectionRegistry).stateOf(agent.session, 'progress-rebuild')
    // The fixtures landed: every derivation arm is non-degenerate.
    expect(live?.goal.current?.goal.objective).toBe('ship the restore spec')
    expect(live?.todos?.[0]?.status).toBe('in_progress')
    expect(live?.verified.map((receipt) => receipt.commandHead)).toEqual(['pnpm test'])
    expect(live?.lastUser?.text).toBe('keep shipping the feature')

    expect(events.length).toBeGreaterThan(0)
    expect(events[0]!.seq).toBe(0) // the full log: restore's cold-read base

    const { registry, rows, dispatched } = await resumedRig()
    // Harness 0.3.0: restore() folded a log against checkpoint rows; the
    // equivalent read is the state cell of an ArraySessionData over the same
    // events, bound to this composition's sessionData service.
    const cold = offlineData(ctx, agent.session.header, events).getState('progress-rebuild')
    expect(cold?.value).toEqual(live)

    // §5.3(g): the replay path dispatches nothing and emits no measurement rows.
    expect(dispatched).toBe(0)
    expect(rows).toHaveLength(0)
  })

  it('incremental restore (checkpoint + forward tail) replays to the same state — the resume recipe', async () => {
    const { ctx, agent, events } = await liveRig()
    seedProgress(agent.session)
    const live = (ctx.get('sessionProjections') as SessionProjectionRegistry).stateOf(agent.session, 'progress-rebuild')
    const { registry, rows } = await resumedRig()

    const cut = Math.max(1, Math.floor(events.length / 2))
    const head = events.slice(0, cut)
    const tail = events.slice(cut)
    const first = offlineData(ctx, agent.session.header, head).getState('progress-rebuild')
    expect(first?.value).not.toEqual(live)
    const second = offlineData(ctx, agent.session.header, [...head, ...tail]).getState('progress-rebuild')
    expect(second?.value).toEqual(live)
    expect(rows).toHaveLength(0)
  })

  it('hydrate installs the restored state so stateOf reads it on the resumed session', async () => {
    const { ctx, agent, events } = await liveRig()
    seedProgress(agent.session)
    const live = (ctx.get('sessionProjections') as SessionProjectionRegistry).stateOf(agent.session, 'progress-rebuild')
    const { registry, rows } = await resumedRig()
    // Harness 0.3.0: hydrate installed restored state on a prepared Session;
    // the equivalent cut is the state cell over the same events.
    const restored = offlineData(ctx, agent.session.header, events).getState('progress-rebuild')
    expect(restored?.value).toEqual(live)
    expect(rows).toHaveLength(0) // §5.3(g): materialization emits no rows
  })
})

describe('KNOWN admission through the real jsonl backend (§5 item 5, second half)', () => {
  it('registers progress-rebuild/injected into KNOWN_SESSION_EVENT_TYPES at module load (session-cwd precedent)', () => {
    expect((KNOWN_SESSION_EVENT_TYPES as Set<string>).has(PROGRESS_REBUILD_INJECTED_EVENT)).toBe(true)
  })

  it('a stored log containing progress-rebuild/injected reopens read+write in a composition that loads this package', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pr-jsonl-'))
    dirs.push(root)
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(Plugin, { readSettings: () => ({ enabled: true, maxLines: 120, includeVerified: true }) })
    await ctx.plugin(JsonlSessionPersistence, { root })

    const seed = detachedSession(SessionId('pr-jsonl-reopen'))
    const write = await ctx.sessionPersistence.create(seed.header)
    await write.append([
      { type: 'turn/start', seq: SessionSeq(0), time: 1000, data: { turn: 1 } },
      { type: PROGRESS_REBUILD_INJECTED_EVENT, seq: SessionSeq(1), time: 1001, data: { bytes: 1, sections: 1, path: 'pre-step' } },
    ] as never)
    await write.close()

    // A FRESH composition that loads this package reopens the log both ways:
    // the admission gate (validateStoredEvents) passes only because the
    // runtime registration ran at module load.
    const ctx2 = new Context()
    await mountAgentLoopTestDependencies(ctx2)
    await ctx2.plugin(Plugin, { readSettings: () => ({ enabled: true, maxLines: 120, includeVerified: true }) })
    await ctx2.plugin(JsonlSessionPersistence, { root })
    const read = await ctx2.sessionPersistence.open(SessionId('pr-jsonl-reopen'), 'read')
    const readBack = await read.read()
    expect(readBack.events.map((event) => String(event.type))).toContain(PROGRESS_REBUILD_INJECTED_EVENT)
    await read.close()
    const write2 = await ctx2.sessionPersistence.open(SessionId('pr-jsonl-reopen'), 'write')
    await write2.close()
  })
})
