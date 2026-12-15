/**
 * The load-bearing spike (resume-journal design DoD item 1): the REAL
 * worker-thread workflow engine over the real SubagentRuntime, with the
 * journal provider mounted over a fake `spawn` delegate. Asserts:
 * (a) provider arrival order == invocation order;
 * (b) durable agent-start seq == provider arrival index, per record;
 * (c) an all-hit resume performs zero spawns, replays the results into the
 *     script's return value, and marks the durable rows `cached: true`;
 * (d) editing one middle prompt reruns exactly the suffix (first-miss
 *     freezing), with the captured spawn prompts as proof.
 *
 * Idiom mirrors the harness workflow-worker-thread tests (StubProvider over
 * the real registry, real worker thread, fake parent).
 */

import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { ResolvedSubagentStartRequest, SubagentCapabilities, SubagentProvider, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import type { WorkflowResult, WorkflowRun } from '@deepseek-ai/dsh-workflow'
import PtcWorkflowEngine from '@deepseek-ai/dsh-workflow-ptc'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import FileSystem from '@deepseek-ai/dsh-fs-local'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import { mountCcWorkflowRunRegistry, parseJournal } from '@dsh-cc/tool-workflow'
import { CcWorkflowJournalProvider } from '../src/provider.ts'
import AgentRegistryService from '@deepseek-ai/dsh-agent'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'

// Real worker-thread startup on contended runners (the harness idiom).
vi.setConfig({ testTimeout: 60_000 })

const FAN = 4
const PIPE_ITEMS = 3
const TOTAL = FAN + PIPE_ITEMS * 2

const SCRIPT = `
const fan = await parallel(args.fans.map(prompt => () => agent(prompt)))
const pipe = await pipeline(args.items,
  (prev, item) => agent('stage1 ' + item),
  (prev, item) => agent(prev + ' stage2 ' + item),
)
return { fan, pipe }
`

/** Fake 'spawn' delegate: deterministic text after a small delay, records arrivals. */
class FakeSpawnProvider implements SubagentProvider {
  readonly name = 'spawn'
  readonly capabilities: SubagentCapabilities = {
    agentOptions: true,
    agentPreset: false,
    outputSchema: false,
    depthLimit: true,
  }
  readonly inheritsParentContext = false
  /** Arrival-ordered prompts across ALL runs (arrival index = position + 1). */
  readonly arrivals: { promptText: string; signal: AbortSignal }[] = []

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    this.arrivals.push({
      promptText: (request.prompt as readonly { text?: string }[]).map(block => block.text ?? '').join(''),
      signal: request.signal,
    })
    const index = this.arrivals.length - 1
    const result: SubagentResult = {
      output: [{ type: 'text', text: `answer-${index}` }],
      stopReason: 'completed',
    }
    const run: SubagentRun = {
      id: `spawn-child-${index}` as never,
      result: new Promise<SubagentResult>(resolve => setTimeout(() => resolve(result), 5)),
      dispose: () => Promise.resolve(),
    }
    return run
  }
}

interface DurableRecord { runId: string; type: string; data: Record<string, unknown> }

async function setup() {
  const scratch = mkdtempSync(join(process.cwd(), '.scratch', 'spike-'))
  const home = join(scratch, 'home')
  mkdirSync(home, { recursive: true })
  const realHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const records: DurableRecord[] = []
  const ctx = new Context()
  // SandboxPolicy.resolve walks the session projection registry, so the
  // projection registry AND a real SessionStore (real sessions only) must be
  // mounted BEFORE it — a fabricated session leaves the projection cursor
  // NaN and SandboxPolicy throws `SessionSeq must be a non-negative safe
  // integer` (the upstream workflow-ptc tests/setup.ts fakeParent idiom).
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(PersistedSessionDataService)
  if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SessionStore)
  // rc.5: SubagentRuntime injects `workingDirectory` (which itself injects
  // fs/sessionProjections/systemPrompt — all must activate first), and
  // startActivation requires the parent to be the exact LIVE agent in the
  // agents registry — both mounted/registered below.
  await ctx.plugin(FileSystem)
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(PersistedSessionDataService)
  if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(AgentRegistryService)
  await ctx.plugin(WorkingDirectory)
  await ctx.plugin(SubagentRuntime)
  const spawnProvider = new FakeSpawnProvider()
  ctx.subagents.registerProvider(spawnProvider)
  mountCcWorkflowRunRegistry(ctx)
  const journalProvider = new CcWorkflowJournalProvider(ctx.subagents, ctx.ccWorkflowRunRegistry, {
    maxJournalBytes: 8_388_608,
    warn: message => { throw new Error(`unexpected journal warning: ${message}`) },
  })
  ctx.subagents.registerProvider(journalProvider)
  // Harness 0.1.7: the worker-thread engine was replaced by the sandboxed
  // Node PTC executor (`workflow-ptc`). Its runtime prerequisites come from
  // the upstream tests/setup.ts idiom: fs/subprocess/sandbox must exist
  // BEFORE NodePtcRuntime, whose inject list parks the fiber when they are
  // missing (cordis does not throw — the plugin just never activates).
  // (fs already mounted above for the working-directory inject.)
  await ctx.plugin(Subprocess)
  await ctx.plugin(Sandbox)
  await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access', workspaceRoot: scratch })
  await ctx.plugin(NodePtcRuntime, { graceMs: 50 })
  await ctx.plugin(PtcWorkflowEngine, { provider: 'cc-workflow-journal', maxConcurrentAgents: 8 })
  // Real parent session + agent through the store, REGISTERED in the agents
  // registry (rc.5 exact-live-parent requirement; the upstream
  // externalTestParent idiom, with an inlined in-memory inbox stub). 0.3.0
  // removed `SessionStore.create`: publication goes through the testkit
  // fixture, which prepares the store-owned Session over the mounted
  // `sessionData` provider and announces it.
  const session = await createLiveSession(ctx, { id: SessionId('spike-parent'), meta: { cwd: scratch } })
  const inbox = {
    nextTurn: [] as unknown[],
    nextStep: [] as unknown[],
    clear() { this.nextStep.splice(0); this.nextTurn.splice(0) },
    append(target: 'next-turn' | 'next-step', message: unknown) { (target === 'next-turn' ? this.nextTurn : this.nextStep).push(message) },
    prepend(target: 'next-turn' | 'next-step', message: unknown) { (target === 'next-turn' ? this.nextTurn : this.nextStep).unshift(message) },
    replace: () => false,
    remove: () => false,
    splice: (target: 'next-turn' | 'next-step', start: number, deleteCount: number, ...inserted: unknown[]) =>
      (target === 'next-turn' ? inbox.nextTurn : inbox.nextStep).splice(start, deleteCount, ...inserted),
  }
  const parent = {
    id: session.id,
    session,
    ctx,
    options: {},
    status: 'idle',
    inbox,
    send: (message: unknown, target: 'next-turn' | 'next-step') => inbox.append(target, message),
    followup: (message: unknown) => inbox.append('next-turn', message),
    steer: (message: unknown) => inbox.append('next-step', message),
    inject: (message: unknown) => inbox.append('next-step', message),
    cancel: (_cause: unknown, options?: { keepInbox?: boolean }) => { if (options?.keepInbox !== true) inbox.clear() },
    whenIdle: () => Promise.resolve(),
    runMaintenance: (task: (signal: AbortSignal) => unknown) => task(new AbortController().signal),
  } as unknown as Agent
  ctx.agents.register(parent)
  // Records-capture seam (2 lines): side-band capture of the real session's
  // durable appends — the same stream the run registry writes its rows to.
  const append = session.append.bind(session) as (t: string, d: Record<string, unknown>) => unknown
  session.append = ((type: string, data: Record<string, unknown>) => {
    records.push({ runId: (data as { runId?: string }).runId ?? '', type, data })
    return append(type, data)
  }) as never
  const callerAgent = parent
  return {
    ctx,
    spawnProvider,
    journalProvider,
    parent,
    session,
    callerAgent,
    records,
    engine: ctx.workflowEngine,
    registry: ctx.ccWorkflowRunRegistry,
    cleanup: async () => {
      await journalProvider.disposeAllJournals()
      await ctx.fiber.dispose()
      if (realHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = realHome
      rmSync(scratch, { recursive: true, force: true })
    },
  }
}

/** Start one run through the real engine, registering it with the registry. */
function launch(
  fixture: Awaited<ReturnType<typeof setup>>,
  options: { resumeOf?: string; journalText?: string; args?: unknown } = {},
): { runId: string; run: WorkflowRun } {
  const args = options.args ?? { fans: ['fan 0', 'fan 1', 'fan 2', 'fan 3'], items: ['a', 'b', 'c'] }
  const run = fixture.engine.start({ meta: { name: 'spike', description: 'spike script' }, script: SCRIPT, args, parent: fixture.parent })
  fixture.registry.register({
    run,
    meta: { name: 'spike', description: 'spike script' },
    args,
    scriptText: SCRIPT,
    source: 'tool' as never,
    startedAt: Date.now(),
    session: fixture.session as never,
    agent: fixture.callerAgent as never,
    maxResultChars: 50_000,
    record: true,
    ...(options.resumeOf !== undefined ? { resumeOf: options.resumeOf as never } : {}),
    ...(options.journalText !== undefined ? { journalText: options.journalText } : {}),
  } as never)
  return { runId: run.id, run }
}
/** Wait until the registry's settled map publishes the run (drain-gated). */
async function waitSettled(fixture: Awaited<ReturnType<typeof setup>>, runId: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    try {
      fixture.registry.validateResume(runId)
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  throw new Error(`run ${runId} never published its settled projection`)
}

function journalPath(fixture: Awaited<ReturnType<typeof setup>>, runId: string): string {
  return join(process.env.DSH_HOME!, 'workflows', 'runs', String(fixture.session.header.id), `${runId}.jsonl`)
}

describe('workflow resume journal spike (real worker-thread engine)', () => {
  it('preserves arrival order == seq, replays an all-hit resume with zero spawns, and reruns exactly the edited suffix', async () => {
    const fixture = await setup()
    try {
      // --- Run 1: parallel(4) + pipeline(3 x 2 stages) -----------------
      const first = launch(fixture)
      const result1: WorkflowResult = await first.run.result
      expect(result1.error).toBeUndefined()
      expect(result1.stopReason).toBe('completed')
      expect(result1.agentsStarted).toBe(TOTAL)

      // (a) arrival order at the fake provider == invocation order 1..n.
      expect(fixture.spawnProvider.arrivals).toHaveLength(TOTAL)
      // (b) durable agent-start seq == provider arrival index, per record.
      const durableStarts = fixture.records.filter(record => record.type === 'tool-workflow/agent-start')
      expect(durableStarts).toHaveLength(TOTAL)
      durableStarts.forEach((record, position) => {
        expect(record.data.seq).toBe(position + 1)
        expect(record.data.runId).toBe(first.runId)
        expect(record.data.cached).toBeUndefined() // live rows are not cached
      })
      // The provider's arrival order matches the scripted invocation order:
      // the fan prompts in 0..3 order, and each pipeline item's stage1
      // before its stage2 (cross-item interleaving is engine-owned).
      const prompts = fixture.spawnProvider.arrivals.map(arrival => arrival.promptText)
      expect(prompts.filter(prompt => prompt.startsWith('fan '))).toEqual(['fan 0', 'fan 1', 'fan 2', 'fan 3'])
      for (const item of ['a', 'b', 'c']) {
        const firstStage = prompts.indexOf(`stage1 ${item}`)
        const secondStage = prompts.findIndex(prompt => prompt.endsWith(`stage2 ${item}`) && prompt.includes('answer-'))
        expect(firstStage).toBeGreaterThanOrEqual(0)
        expect(secondStage).toBeGreaterThan(firstStage)
      }
      void existsSync
      void readFileSync

      // --- Run 2: full resume of run 1 --------------------------------
      await waitSettled(fixture, first.runId)
      const journalText = readFileSync(journalPath(fixture, first.runId), 'utf8')
      const parsed = parseJournal(journalText)
      expect(parsed.corrupt).toBe(false)
      expect(parsed.lines).toHaveLength(TOTAL)
      const spawnsBefore = fixture.spawnProvider.arrivals.length
      const second = launch(fixture, { resumeOf: first.runId, journalText })
      const result2: WorkflowResult = await second.run.result
      // (c) zero fake-provider spawns in run 2; identical return value.
      expect(fixture.spawnProvider.arrivals.length).toBe(spawnsBefore)
      expect(result2.stopReason).toBe('completed')
      expect(result2.agentsStarted).toBe(TOTAL)
      expect(result2.value).toEqual(result1.value)
      // Durable rows of run 2 carry cached: true; run 1's do not.
      const secondStarts = fixture.records.filter(record => record.type === 'tool-workflow/agent-start' && record.data.runId === second.runId)
      expect(secondStarts).toHaveLength(TOTAL)
      for (const record of secondStarts) expect(record.data.cached).toBe(true)

      // --- Run 3: edit ONE middle prompt ('fan 2' -> 'fan EDITED') ----
      await waitSettled(fixture, second.runId)
      const journal2 = readFileSync(journalPath(fixture, second.runId), 'utf8')
      const editedArgs = { fans: ['fan 0', 'fan 1', 'fan EDITED', 'fan 3'], items: ['a', 'b', 'c'] }
      const run3 = fixture.engine.start({ meta: { name: 'spike', description: 'spike script' }, script: SCRIPT, args: editedArgs, parent: fixture.parent })
      fixture.registry.register({
        run: run3,
        meta: { name: 'spike', description: 'spike script' },
        args: editedArgs,
        scriptText: SCRIPT,
        source: 'tool' as never,
        startedAt: Date.now(),
        session: fixture.session as never,
        agent: fixture.callerAgent as never,
        maxResultChars: 50_000,
        record: true,
        resumeOf: second.runId as never,
        journalText: journal2,
      } as never)
      const result3: WorkflowResult = await run3.result
      expect(result3.stopReason).toBe('completed')
      // (d) first-miss freezing: exactly the suffix after 'fan 2' reran live.
      // Cross-item pipeline interleaving and inter-fan arrival order inside
      // one parallel() block are engine-owned, so run 3 is asserted on the
      // guarantees only — not on run 1's exact arrival order.
      const run3Prompts = fixture.spawnProvider.arrivals.slice(spawnsBefore).map(arrival => arrival.promptText)
      // Stage2 prompts embed the live stage1 answer, whose index differs per
      // run — normalize it before comparing against run 1's suffix.
      const normalized = (prompt: string): string => prompt.replace(/^answer-\d+ /, 'answer-* ')
      const expectedSuffix = [...prompts.slice(2)].map(prompt => normalized(prompt === 'fan 2' ? 'fan EDITED' : prompt))
      // (1) Normalized multiset equality: exact prompt set modulo the
      // answer-\d+ token, with 'fan 2' → 'fan EDITED' substituted. Order-
      // insensitive, so a wrong/missing/duplicate prompt is rejected.
      expect([...run3Prompts.map(normalized)].sort()).toEqual([...expectedSuffix].sort())
      // (2) Freeze boundary: the first two live prompts are exactly the set
      // {fan EDITED, fan 3} — no pipeline prompt precedes them (fan-before-
      // pipeline phase order is script-guaranteed), but fan-internal arrival
      // order within the parallel block is engine-owned and not asserted.
      expect([...run3Prompts.slice(0, 2)].sort()).toEqual(['fan 3', 'fan EDITED'].sort())
      // (3) Per-item stage order (same predicate family as run 1 above):
      // each pipeline item's stage1 precedes its stage2 in the live suffix.
      for (const item of ['a', 'b', 'c']) {
        const firstStage = run3Prompts.indexOf(`stage1 ${item}`)
        const secondStage = run3Prompts.findIndex(prompt => prompt.endsWith(`stage2 ${item}`) && prompt.includes('answer-'))
        expect(firstStage).toBeGreaterThanOrEqual(0)
        expect(secondStage).toBeGreaterThan(firstStage)
      }
      expect(run3Prompts).toHaveLength(TOTAL - 2)
      expect(run3Prompts).not.toContain('fan 0')
      expect(run3Prompts).not.toContain('fan 1')
      // (5) Records level, run-3 rows only: exactly ten agent-start rows for
      // this runId, seqs strictly +1 contiguous (the engine's seq counter is
      // per-run — WorkflowExecution.started resets — so only relative
      // contiguity is asserted, not a session-global offset), the two cached
      // prefix rows carry cached: true, and the live suffix rows carry none.
      const run3Starts = fixture.records.filter(record => record.type === 'tool-workflow/agent-start' && record.data.runId === run3.id)
      expect(run3Starts).toHaveLength(TOTAL)
      for (let i = 1; i < run3Starts.length; i++) {
        expect(run3Starts[i]!.data.seq).toBe((run3Starts[i - 1]!.data.seq as number) + 1)
      }
      expect(run3Starts.slice(0, 2).map(record => record.data.cached)).toEqual([true, true])
      for (const record of run3Starts.slice(2)) expect(record.data.cached).toBeUndefined()
    } finally {
      await fixture.cleanup()
    }
  })
})
