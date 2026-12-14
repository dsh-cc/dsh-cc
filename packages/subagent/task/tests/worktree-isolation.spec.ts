/**
 * WS-3 unit coverage: `isolation: worktree` dispatch over the REAL Task tool
 * with a scripted fake shell (docs/plans/2026-09-14-cc-worktree-parity.md §6
 * flow 1–4, §8 WS-3 row). Pins the creation argv (filter neutralization),
 * the persona/prompt contract, the child cwd forwarded on the start request,
 * the dispatch-time sandbox refusal, old-git lock tolerance, and the
 * clean→remove vs dirty→keep end cleanup (with the remove-notify line).
 */
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ShellExecutor } from '@deepseek-ai/dsh-shell'
import type { ShellExecRequest, ShellExecSpec, ShellProcess, ShellRunResult } from '@deepseek-ai/dsh-shell'

/** Minimal foreground-handle face for the scripted executor. */
type ShellExecutionLike = { result(): Promise<ShellRunResult> }
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@dsh-cc/tools'
import { AgentRegistry } from '../src/registry.ts'
import { registerTaskTool, TASK_TOOL } from '../src/tool.ts'
import { mountActorContractGate, ActorContractGate } from '../src/actor-contract-gate.ts'
import * as CcToolExecutor from '@dsh-cc/tools/executor'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'

const signal = new AbortController().signal

/** Scripted shell executor (same shape as tool-git-worktree's tools.spec). */
class ScriptedShell extends ShellExecutor {
  requests: ShellExecRequest[] = []
  script: Array<{ match: RegExp; result?: Partial<ShellRunResult> }> = []

  resolve(request: ShellExecRequest): ShellExecSpec {
    return {
      command: request.command,
      workdir: request.workdir ?? process.cwd(),
      timeoutMs: request.timeoutMs ?? 1000,
      stdoutMaxBytes: request.stdoutMaxBytes ?? 64_000,
      sandboxPolicy: undefined,
      ...(request.signal ? { signal: request.signal } : {}),
    }
  }

  private outcome(spec: ShellExecSpec): ShellRunResult {
    const hit = this.script.find(entry => entry.match.test(spec.command))
    const base: ShellRunResult = {
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: spec.timeoutMs,
      stdout: { text: '', truncated: false },
      stderr: { text: '', truncated: false },
    }
    return {
      ...base,
      ...hit?.result,
      stdout: { ...base.stdout, ...hit?.result?.stdout },
      stderr: { ...base.stderr, ...hit?.result?.stderr },
    }
  }

  execute(spec: ShellExecSpec): Promise<ShellExecutionLike> {
    this.requests.push({ command: spec.command, workdir: spec.workdir })
    const outcome = this.outcome(spec)
    return Promise.resolve({ result: () => Promise.resolve(outcome) })
  }

  start(_spec: ShellExecSpec): ShellProcess {
    throw new Error('isolation never starts background shells')
  }
}

/** Fake lifecycle agent for the adopt probe: records appended session events. */
function fakeChildAgent(id: string): Agent & { appended: { type: string; data?: unknown }[] } {
  const appended: { type: string; data?: unknown }[] = []
  return {
    session: {
      id,
      header: { cwd: '/child-header-cwd' },
      append: (type: string, data: unknown) => { appended.push({ type, data }) },
      snapshotEvents: () => appended,
    },
    appended,
  } as never
}

const COMPLETED = { stopReason: 'completed', output: [{ type: 'text', text: 'done' }] } as const

/**
 * The scripted git outcomes for one isolated dispatch against workspace root
 * `ws`. `filters` feeds the local-config scan; extra entries override.
 */
function creationScript(ws: string): Array<{ match: RegExp; result?: Partial<ShellRunResult> }> {
  const configEntries = ['core.bare=false', 'filter.lfs.smudge=git lfs smudge %f'].join('\0')
  return [
    { match: /rev-parse --git-common-dir/, result: { stdout: { text: `${ws}/.git`, truncated: false } } },
    { match: /config --local --list/, result: { stdout: { text: `${configEntries}\0`, truncated: false } } },
    { match: /rev-parse HEAD/, result: { stdout: { text: 'abc123def456', truncated: false } } },
    { match: /worktree add/, result: {} },
    { match: /worktree lock/, result: {} },
  ]
}

interface Mount {
  ctx: Context
  requests(): ShellExecRequest[]
  setScript(entries: Array<{ match: RegExp; result?: Partial<ShellRunResult> }>): void
  emit(event: string, info: Record<string, unknown>): void
  continuableStarts(): Record<string, unknown>[]
  childAgent: Agent & { appended: { type: string; data?: unknown }[] }
  agent: Agent
  gate: ActorContractGate
}

const tmpRoots: string[] = []
afterEach(() => {
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function mount(opts: { parentCwdInSubdir?: boolean; definitionBody?: string } = {}): Promise<Mount> {
  const ws = mkdtempSync(join(tmpdir(), 'task-isolation-'))
  tmpRoots.push(ws)
  mkdirSync(join(ws, '.claude', 'agents'), { recursive: true })
  writeFileSync(
    join(ws, '.claude', 'agents', 'isolated.md'),
    opts.definitionBody
      ?? '---\nname: isolated\ndescription: isolated worker\nisolation: worktree\n---\nISOLATED PERSONA MARKER\n',
  )
  const parentCwd = opts.parentCwdInSubdir === true ? join(ws, 'packages', 'app') : ws

  const ctx = new Context()
    if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
    if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  // Upstream split execution into pluggable executors: a composition that
  // assembles tools must select one (the fork executor's native mode).
  await ctx.plugin(CcToolExecutor)
  await ctx.plugin(ScriptedShell)
  const shell = ctx.shell as ScriptedShell
  shell.script = creationScript(ws)
  const childAgent = fakeChildAgent('child-iso-1')

  // Fake agents registry: the adopt listener resolves the child by id.
  ctx.provide('agents', { get: () => childAgent })

  // Fake subagents seam: continuable-capable; records the request and emits
  // the lifecycle events like the in-process runtime (tool.spec pattern).
  const continuableStarts: Record<string, unknown>[] = []
  const emit = (event: string, info: Record<string, unknown>): void => {
    ;(ctx as unknown as { emit(event: string, info: unknown): void }).emit(event, info)
  }
  ctx.provide('subagents', {
    async startActivation(spec: Record<string, unknown>) {
      const childId = (spec['childId'] as string | undefined) ?? 'child-iso-1'
      emit('subagent/start', { runId: 'run-1', provider: spec['provider'], id: childId, local: true })
      // rc.5 flat spec: strip the envelope; the rest is the recorded request.
      const {
        provider: _ep, label: _el, signal: _es, delivery: _ed, childId: _ec, name: _en,
        ...request
      } = spec
      continuableStarts.push(request)
      emit('subagent/end', {
        runId: 'run-1', provider: 'spawn', id: childId, local: true,
        stopReason: COMPLETED.stopReason, lastAssistantMessage: COMPLETED.output,
      })
      return {
        childId,
        messageId: 'm-1',
        result: Promise.resolve({ stopReason: 'completed' }),
        dispose: () => Promise.resolve(),
      }
    },
    getProvider: () => ({ prepareContinuable: async () => ({}) }),
    list: () => ['spawn'],
  })

  const registry = new AgentRegistry()
  registerTaskTool(ctx, registry)

  const agent = { session: { header: { cwd: parentCwd } } } as unknown as Agent
  const gate = mountActorContractGate(ctx)
  return {
    ctx,
    gate,
    requests: () => shell.requests,
    setScript: overrides => { shell.script = [...overrides, ...creationScript(ws)] },
    emit,
    continuableStarts: () => continuableStarts,
    childAgent,
    agent,
  }
}

let callCounter = 0
async function call(ctx: Context, args: Record<string, unknown>, agent: Agent) {
  return (await executeModelToolFixture(ctx, {
    signal,
    callId: `call-${++callCounter}` as never,
    name: TASK_TOOL,
    arguments: args,
    agent,
  })) as { isError: boolean; content: { type: string; text: string }[] }
}

const text = (result: { content: { type: string; text: string }[] }): string =>
  result.content.map(block => block.text).join('')

describe('WS-3 subagent isolation: worktree (fake shell)', () => {
  it('creates a neutralized worktree, folds the contract, adopts the child cwd', async () => {
    const m = await mount()
    const result = await call(m.ctx, {
      subagent_type: 'isolated', description: 'work', prompt: 'task body',
    }, m.agent)
    expect(result.isError).toBe(false)

    const reqs = m.requests()
    // Creation went through the WS-1 hardened path: local-config scan first,
    // then `worktree add` with every local filter neutralized.
    expect(reqs.some(r => r.command.includes('config --local --list'))).toBe(true)
    const add = reqs.find(r => r.command.includes('worktree add'))
    expect(add).toBeDefined()
    for (const key of ['command', 'smudge', 'clean', 'process']) {
      expect(add!.command).toContain(`'-c' 'filter.lfs.${key}='`)
    }
    expect(add!.command).toContain("'filter.lfs.required=false'")
    expect(add!.command).toMatch(/worktree add -B 'worktree-subagent-[0-9a-f-]+' '[^']+' HEAD/)
    // Lock carries the WS-4 sweep reason.
    const lock = reqs.find(r => r.command.includes('worktree lock'))
    expect(lock!.command).toMatch(/lock --reason='dsh-cc subagent [0-9a-f-]+'/)

    // rc.5: persona no longer rides the start request — the composition
    // slice re-applies the definition prompt and the worktree contract to
    // the child; the dispatch request carries only the first-line note.
    expect(m.continuableStarts()[0]!['persona']).toBeUndefined()
    // Prompt: first-line worktree note.
    const prompt = m.continuableStarts()[0]!['prompt'] as { type: string; text: string }[]
    expect(prompt[0]!.text.startsWith('Working directory: ')).toBe(true)
    expect(prompt[0]!.text).toContain('parent checkout off-limits')
    expect(prompt[0]!.text).toContain('\ntask body')

    // F-1: the isolated worktree path rides the start request, so the harness
    // manager commits the child's cwd before its first step. Nothing is
    // appended to the child log by this package.
    const addPath = /worktree add -B '[^']+' '([^']+)' HEAD/.exec(add!.command)![1]!
    expect(m.continuableStarts()[0]!['cwd']).toBe(addPath)
    expect(addPath).toMatch(/\.claude\/worktrees\/subagent-/)
    // The parent's header cwd is untouched.
    expect((m.agent as { session: { header: { cwd: string } } }).session.header.cwd).not.toContain('.claude/worktrees')
  })

  it('removes the worktree + branch on a clean end and stays silent about leftovers', async () => {
    const m = await mount()
    m.setScript([
      { match: /git status --porcelain/, result: {} },
      { match: /rev-list --count/, result: { stdout: { text: '0', truncated: false } } },
      { match: /worktree unlock/, result: {} },
      { match: /worktree remove/, result: {} },
      { match: /branch -D/, result: {} },
    ])
    const result = await call(m.ctx, { subagent_type: 'isolated', description: 'w', prompt: 't' }, m.agent)
    expect(result.isError).toBe(false)
    const reqs = m.requests()
    expect(reqs.some(r => r.command.includes('worktree remove --force'))).toBe(true)
    expect(reqs.some(r => r.command.includes("branch -D 'worktree-subagent-"))).toBe(true)
    expect(reqs.some(r => r.command.includes('worktree unlock'))).toBe(true)
    expect(text(result)).not.toContain('left on disk')
  })

  it('keeps a dirty tree on disk and says so in the final text', async () => {
    const m = await mount()
    m.setScript([
      { match: /git status --porcelain/, result: { stdout: { text: ' M file.txt\n', truncated: false } } },
    ])
    const result = await call(m.ctx, { subagent_type: 'isolated', description: 'w', prompt: 't' }, m.agent)
    expect(result.isError).toBe(false)
    expect(m.requests().some(r => r.command.includes('worktree remove'))).toBe(false)
    expect(m.requests().some(r => r.command.includes('branch -D'))).toBe(false)
    expect(text(result)).toContain('LEFT on disk')
  })

  it('tolerates pre-2.15 git ("unknown option" lock failure) as a no-op', async () => {
    const m = await mount()
    m.setScript([
      { match: /worktree lock/, result: { exitCode: 129, stderr: { text: 'error: unknown option `reason\'', truncated: false } } },
      { match: /git status --porcelain/, result: {} },
      { match: /rev-list --count/, result: { stdout: { text: '0', truncated: false } } },
      { match: /worktree unlock/, result: { exitCode: 129, stderr: { text: "error: unknown option", truncated: false } } },
      { match: /worktree remove/, result: {} },
      { match: /branch -D/, result: {} },
    ])
    const result = await call(m.ctx, { subagent_type: 'isolated', description: 'w', prompt: 't' }, m.agent)
    expect(result.isError).toBe(false)
    expect(m.requests().some(r => r.command.includes('worktree remove --force'))).toBe(true)
  })

  it('refuses the dispatch when the worktree path falls outside the parent sandbox root', async () => {
    const m = await mount({ parentCwdInSubdir: true })
    const result = await call(m.ctx, { subagent_type: 'isolated', description: 'w', prompt: 't' }, m.agent)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('falls outside the parent session')
    expect(m.requests().some(r => r.command.includes('worktree add'))).toBe(false)
  })

  it('fails the dispatch when worktree creation fails (never falls back silently)', async () => {
    const m = await mount()
    m.setScript([
      { match: /worktree add/, result: { exitCode: 128, stderr: { text: 'fatal: bad object HEAD', truncated: false } } },
    ])
    const result = await call(m.ctx, { subagent_type: 'isolated', description: 'w', prompt: 't' }, m.agent)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('worktree isolation for subagent')
  })
})

const ISOLATED_BODY = (model: string | null): string =>
  '---\nname: isolated\ndescription: isolated worker\nisolation: worktree\n'
  + (model === null ? '' : `model: ${model}\n`)
  + '---\nISOLATED MARKER\n\n'
  + '<!-- actor-contract:start -->\n'
  + '## Actor and evidence contract\n'
  + 'NO-USER-IDENTITY-SENTINEL\n'
  + '<!-- actor-contract:end -->\n'

describe('WS-3 + actor-contract gate (§3.1 worktree seam)', () => {
  // rc.5: the isolated persona fold (gate + worktree contract append) moved
  // to the composition slice; the dispatch request itself never carries a
  // persona. These two pins keep the worktree branch's prompt-note and the
  // no-persona invariant for both gate states (the gate's strip/keep matrix
  // itself is pinned in actor-contract-gate.spec).
  it('gate open (raw glm-4.7 token): no persona on the request; prompt note carries the worktree', async () => {
    const m = await mount({ definitionBody: ISOLATED_BODY('glm-4.7') })
    const result = await call(m.ctx, { subagent_type: 'isolated', description: 'w', prompt: 't' }, m.agent)
    expect(result.isError).toBe(false)
    expect(m.continuableStarts()[0]!['persona']).toBeUndefined()
    const prompt = m.continuableStarts()[0]!['prompt'] as { type: string; text: string }[]
    expect(prompt[0]!.text).toContain('isolated git worktree')
  })

  it('gate closed: no persona on the request regardless of gate state', async () => {
    const m = await mount({ definitionBody: ISOLATED_BODY('sonnet') })
    m.gate.setSource(() => ({ models: [] }))
    m.gate.onChange()
    const result = await call(m.ctx, { subagent_type: 'isolated', description: 'w', prompt: 't' }, m.agent)
    expect(result.isError).toBe(false)
    expect(m.continuableStarts()[0]!['persona']).toBeUndefined()
  })
})
