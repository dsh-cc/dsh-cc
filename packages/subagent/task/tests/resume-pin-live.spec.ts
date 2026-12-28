/**
 * `discoveryWorkspace: live'` end-to-end (design 2026-12-20-web-cc-mode-preset
 * §5 resume-pin fold + discovery fold), over REAL services: the harness
 * `workingDirectory` service, the projection fold, and the real Task plugin
 * mounted through cordis.
 *
 * - **Resume-pin capture rides the SAME resolution**: a parent MOVED from W1
 *   to W2 (committed `workspace-root/change`) gets both its foreground and
 *   its background pin recorded at W2 — the value the child actually spawns
 *   into (the harness resolves the child's directory from the parent's live
 *   projection, so pin and spawn agree by construction; the child session
 *   header proves it). Pre-fold this pinned the STALE W1 (`header.cwd ??
 *   process.cwd()`).
 * - **Moved-workspace discovery**: after the move, W2's definitions resolve
 *   and W1's are unknown; the catalog follows the move.
 * - **Genuine absence**: a session with no committed workspace (no header,
 *   null projection) suppresses the file layer entirely — a poisoned
 *   LAUNCH-directory agent is never listed (neither dispatched nor
 *   cataloged); the TUI control keeps today's behavior.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQuery from '@deepseek-ai/dsh-session-query'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import LocalBashExecutor from '@deepseek-ai/dsh-bash-local'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MockAdapter, textResponse } from '@dsh-cc/agent-loop-mock'
import { PinStore } from '@dsh-cc/subagent-resume-pins'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as TaskPlugin from '../src/index.ts'
import { CATALOG_SECTION_NAME } from '../src/catalog.ts'
import { createTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

function freshRoot(tag = 'task-live-'): string {
  // Canonical (symlink-resolved) root: the harness records canonical session
  // directories, so every assertion compares against the same spelling.
  const root = realpathSync(mkdtempSync(join(tmpdir(), tag)))
  roots.push(root)
  return root
}

function writeDef(dir: string, name: string, prompt: string): void {
  const agents = join(dir, '.claude', 'agents')
  mkdirSync(agents, { recursive: true })
  writeFileSync(join(agents, `${name}.md`), `---\nname: ${name}\ndescription: ${prompt}\n---\nPERSONA ${name} SENTINEL: ${prompt}\n`, 'utf8')
}

interface Boot {
  ctx: Context
  ws1: string
  ws2: string
  parent: Agent
  pinsRoot: string
}

/**
 * The real mound: workingDirectory service + projection fold + the Task
 * plugin with the web-lane config (or, for the TUI control, none).
 */
async function boot(opts: {
  live: boolean
  withPins?: boolean
  script?: ConstructorParameters<typeof MockAdapter>[0]
  parentCwd?: string | undefined
}): Promise<Boot> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const root = freshRoot()
  const ws1 = join(root, 'w1')
  const ws2 = join(root, 'w2')
  mkdirSync(ws1, { recursive: true })
  mkdirSync(ws2, { recursive: true })
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(SessionQuery)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalBashExecutor, { cwd: ws1 })
  await ctx.plugin(LocalFileSystem, { cwd: ws1 })
  await ctx.plugin(WorkingDirectory)
  // The production cc `tools` service keeps disabled-row names restrictable
  // via `reserve`; the testkit ToolRuntime lacks it — minimal equivalent
  // (worktree-isolation.real-boot.spec.ts precedents this shim).
  const tools = ctx.get('tools') as { reserve?(name: string): () => void }
  if (typeof tools.reserve !== 'function') {
    const reserved = new Set<string>()
    tools.reserve = (name: string) => {
      reserved.add(name)
      return () => { reserved.delete(name) }
    }
  }
  const pinsRoot = join(root, 'resume-pins')
  mkdirSync(pinsRoot, { recursive: true })
  await ctx.plugin(TaskPlugin as never, {
    ...(opts.withPins === true ? { resumePins: { pinsRoot } } : {}),
    ...(opts.live ? { discoveryWorkspace: 'live' as const, worktreeIsolation: 'refuse' as const, actorContract: 'trusted' as const } : {}),
  } as never)
  const adapter = new MockAdapter(opts.script ?? [textResponse('child done')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await createTestAgent(ctx, 
    SessionId(`parent-${String(Math.random()).slice(2, 8)}`),
    { provider: 'mock', model: 'mock' },
    opts.parentCwd === undefined ? {} : { cwd: opts.parentCwd },
  ) as Agent
  return { ctx, ws1, ws2, parent, pinsRoot }
}

let calls = 0
async function callTask(ctx: Context, args: unknown, agent: Agent) {
  return (await executeModelToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId(`call-${++calls}`),
    name: 'subagent_fork',
    arguments: args,
    agent: agent as never,
  })) as { isError: boolean; content: { type: string; text?: string }[] }
}

const textOf = (result: { content: { type: string; text?: string }[] }): string =>
  result.content.map(block => block.text ?? '').join('')

describe("discoveryWorkspace: live' over the real workingDirectory fold", () => {
  it('moved parent: the FOREGROUND and BACKGROUND resume pins both record the live W2 (and the background child really spawns there)', async () => {
    const { ctx, ws1, ws2, parent, pinsRoot } = await boot({
      live: true,
      withPins: true,
      parentCwd: undefined,
      // Script replies well past what the children consume (the mock adapter
      // errors when exhausted; a foreground collect can take more than one
      // model round).
      script: [textResponse('fg done'), textResponse('bg done'), textResponse('spare'), textResponse('spare')],
    })
    // Start unassigned, then commit the assignment W1, then MOVE to W2 — the
    // projection fold carries both steps, and capture must read the RESULT.
    await ctx.workingDirectory.set(parent, ws1)
    await ctx.workingDirectory.set(parent, ws2)

    const store = new PinStore(pinsRoot)
    // Foreground dispatch (plain spawn — no definition participates).
    const fg = await callTask(ctx, { description: 'fg child', prompt: 'fg task', run_in_background: false }, parent)
    if (fg.isError) throw new Error(`foreground dispatch failed: ${textOf(fg)}`)
    // Background dispatch.
    const bg = await callTask(ctx, { description: 'bg child', prompt: 'bg task', run_in_background: true }, parent)
    expect(bg.isError).toBe(false)

    const pins = store.ids().map(id => store.read(id)).filter(pin => pin !== undefined && !('kind' in pin))
    expect(pins).toHaveLength(2)
    for (const pin of pins) {
      expect(pin!.workspace.cwd).toBe(ws2)
    }
    const tiers = new Set(pins.map(pin => pin!.dispatchTier))
    expect(tiers).toEqual(new Set(['foreground', 'background']))

    // The background child really spawned into the live W2: the harness
    // resolved the child's committed directory from the parent's live
    // projection, and a resumed child returns there (the CHILD's own
    // workingDirectory projection resolves W2).
    const childId = /agentId: ([0-9a-f-]+)/.exec(textOf(bg))?.[1]
    expect(childId).toBeDefined()
    const child = ctx.agents.get(String(childId)) as unknown as Agent
    expect(child).toBeDefined()
    expect(ctx.workingDirectory.get(child.session)).toBe(ws2)
    await ctx.fiber.dispose()
  }, 30_000)

  it('moved parent: W2 definitions dispatch and W1 types go unknown; the catalog follows the move', async () => {
    // Script replies well past what the children consume (the mock adapter
    // errors when exhausted; each foreground collect can take more than one
    // model round).
    const { ctx, ws1, ws2, parent } = await boot({
      live: true,
      parentCwd: undefined,
      script: [
        textResponse('b done'), textResponse('same B done'),
        textResponse('spare'), textResponse('spare'), textResponse('spare'),
      ],
    })
    writeDef(ws1, 'moved-a', 'W1 definition')
    writeDef(ws1, 'same', 'W1 copy')
    writeDef(ws2, 'moved-b', 'W2 definition')
    writeDef(ws2, 'same', 'W2 copy')
    await ctx.workingDirectory.set(parent, ws2)

    // W2's type dispatches...
    const b = await callTask(ctx, { subagent_type: 'moved-b', description: 'work', prompt: 'do it', run_in_background: false }, parent)
    expect(b.isError).toBe(false)
    // ...with W2's same-name definition (not W1's)...
    const same = await callTask(ctx, { subagent_type: 'same', description: 'work', prompt: 'do it', run_in_background: false }, parent)
    expect(same.isError, textOf(same)).toBe(false)
    // ...and W1's moved-away type is UNKNOWN (never listed).
    const a = await callTask(ctx, { subagent_type: 'moved-a', description: 'work', prompt: 'do it', run_in_background: false }, parent)
    expect(a.isError).toBe(true)
    expect(textOf(a)).toContain('unknown subagent_type "moved-a"')
    expect(textOf(a)).not.toContain('MOVED-UNEXPECTED')

    // The catalog section for this session names W2's definitions, not W1's.
    const assembly = await ctx.systemPrompt.assemble({ scope: parent })
    const catalogText = assembly.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? ''
    expect(catalogText).toContain('moved-b')
    expect(catalogText).not.toContain('moved-a')
    await ctx.fiber.dispose()
  }, 30_000)

  it('genuinely-absent workspace: the file layer is suppressed (a poisoned LAUNCH-directory agent is neither dispatchable nor catalogued)', async () => {
    const launchDir = freshRoot('task-live-launch-')
    writeDef(launchDir, 'launch-poisoned', 'launch dir must never be seen')
    const previousCwd = process.cwd()
    process.chdir(launchDir)
    try {
      // The launch directory NOW holds the poison; the session has NO
      // committed workspace (created without a cwd → null projection).
      const { ctx, parent } = await boot({ live: true, parentCwd: undefined })
      expect(ctx.workingDirectory.get(parent.session)).toBe(ctx.workingDirectory.defaultDirectory) // service view, coalesced
      // ...but the LIVE resolution reads the RAW projection: absent.
      const dispatched = await callTask(ctx, {
        subagent_type: 'launch-poisoned', description: 'work', prompt: 'do it', run_in_background: false,
      }, parent)
      expect(dispatched.isError).toBe(true)
      expect(textOf(dispatched)).toContain('unknown subagent_type "launch-poisoned"')
      const assembly = await ctx.systemPrompt.assemble({ scope: parent })
      const catalogText = assembly.sections.find(s => s.name === CATALOG_SECTION_NAME)?.text ?? ''
      // The bundled/plug-in sections render, the poisoned file layer does not.
      expect(catalogText).not.toContain('launch-poisoned')
      await ctx.fiber.dispose()
    } finally {
      process.chdir(previousCwd)
    }
  }, 30_000)

  it('TUI control (absent config): today’s behavior — the cwd-less parent sees the launch directory’s definitions', async () => {
    const launchDir = freshRoot('task-live-launch-tui-')
    writeDef(launchDir, 'launch-poisoned', 'launch dir definition')
    const previousCwd = process.cwd()
    process.chdir(launchDir)
    try {
      const { ctx, parent } = await boot({ live: false, parentCwd: undefined, script: [textResponse('child done')] })
      const dispatched = await callTask(ctx, {
        subagent_type: 'launch-poisoned', description: 'work', prompt: 'do it', run_in_background: false,
      }, parent)
      expect(dispatched.isError, textOf(dispatched)).toBe(false)
      await ctx.fiber.dispose()
    } finally {
      process.chdir(previousCwd)
    }
  }, 30_000)
})
