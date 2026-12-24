/**
 * `worktreeIsolation: 'refuse'` (design 2026-12-20-web-cc-mode-preset §
 * "The boundary covers Task's worktree isolation for EVERY resolved
 * definition", the `tool-task` row config): ANY resolved definition
 * declaring `isolation: worktree` — PLUGIN, PROJECT and USER sources alike,
 * with `ephemeral: false` — is refused at dispatch BEFORE tool preloading or
 * any Git activity: zero creation, zero hook dispatch, zero cleanup calls.
 * Absent config, the TUI keeps today's isolated dispatch for the same three.
 */
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ShellExecRequest, ShellExecSpec, ShellRunResult } from '@deepseek-ai/dsh-shell'
import { ShellExecutor } from '@deepseek-ai/dsh-shell'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@dsh-cc/tools'
import type { AgentDefinition } from '@dsh-cc/claude-code-agents'
import { AgentRegistry } from '../src/registry.ts'
import { registerTaskTool, TASK_TOOL, WORKTREE_ISOLATION_REFUSED, type TaskToolOptions } from '../src/tool.ts'
import * as CcToolExecutor from '@dsh-cc/tools/executor'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import type { CcPluginAgentsLike } from '../src/plugin-agents.ts'

const tmpRoots: string[] = []
afterEach(() => {
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const COMPLETED = { stopReason: 'completed', output: [{ type: 'text', text: 'done' }] } as const

type ShellExecutionLike = { result(): Promise<ShellRunResult> }

/** Scripted shell executor (worktree-isolation.spec pattern) — counts every git request. */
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

  execute(spec: ShellExecSpec): Promise<ShellExecutionLike> {
    this.requests.push({ command: spec.command, workdir: spec.workdir })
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
    return Promise.resolve({
      result: () => Promise.resolve({
        ...base,
        ...hit?.result,
        stdout: { ...base.stdout, ...hit?.result?.stdout },
        stderr: { ...base.stderr, ...hit?.result?.stderr },
      }),
    })
  }

  start(_spec: ShellExecSpec): never {
    throw new Error('no background shells in this fixture')
  }
}

/** The scripted git outcomes for one isolated dispatch against workspace root `ws`. */
function creationScript(ws: string): Array<{ match: RegExp; result?: Partial<ShellRunResult> }> {
  return [
    { match: /rev-parse --git-common-dir/, result: { stdout: { text: `${ws}/.git`, truncated: false } } },
    { match: /config --local --list/, result: { stdout: { text: '', truncated: false } } },
    { match: /rev-parse HEAD/, result: { stdout: { text: 'abc123def456', truncated: false } } },
    { match: /worktree add/, result: {} },
    { match: /worktree lock/, result: {} },
    // Cleanup lane: settle/remove + branch delete (counted for zero-cleanup).
    { match: /worktree remove/, result: {} },
    { match: /branch -D/, result: {} },
  ]
}

/** Frontmatter for one `ephemeral: false` + `isolation: worktree` definition that WOULD pre-activate an MCP name. */
function worktreeAgent(name: string): string {
  return `---\nname: ${name}\ndescription: ${name}\nephemeral: false\nisolation: worktree\ntools:\n  - mcp__srv__lookup\n  - Read\n---\nISOLATED PERSONA (${name})\n`
}

/** The agent whose dispatches run here. */
function agentAt(cwd: string): Agent {
  return { id: 'refuse-parent', session: { header: { cwd } } } as unknown as Agent
}

interface Mount {
  ctx: Context
  ws: string
  shell: ScriptedShell
  continuableStarts(): Record<string, unknown>[]
  lifecycleEvents(): string[]
  preloadedNames(): string[]
}

/**
 * Mount the real Task tool over a scripted shell, a counting lifecycle bus
 * and counting ToolSearch preloader. Project defs live in `ws`; the user
 * layer and the plugin layer are provided per test.
 */
async function mount(opts: {
  options?: TaskToolOptions
  userDir?: string
  pluginAgents?: Record<string, AgentDefinition>
} = {}): Promise<Mount> {
  const ws = mkdtempSync(join(tmpdir(), 'task-worktree-refuse-'))
  tmpRoots.push(ws)
  mkdirSync(join(ws, '.claude', 'agents'), { recursive: true })

  const ctx = new Context()
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(PersistedSessionDataService)
  if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(CcToolExecutor)
  await ctx.plugin(ScriptedShell)
  const shell = ctx.shell as unknown as ScriptedShell
  shell.script = creationScript(ws)

  const lifecycle: string[] = []
  const originalEmit = ctx.emit.bind(ctx)
  ;(ctx as unknown as { emit(event: string, info?: unknown): boolean }).emit = (event: string, info?: unknown) => {
    if (event === 'subagent/start' || event === 'subagent/end') lifecycle.push(event)
    return originalEmit(event as never, info as never, undefined as never)
  }

  const preloaded: string[] = []
  ctx.provide('toolSearch' as never, { activate: (name: string) => { preloaded.push(name) } } as never)

  const continuableStarts: Record<string, unknown>[] = []
  ctx.provide('subagents', {
    async startActivation(spec: Record<string, unknown>) {
      const childId = (spec['childId'] as string | undefined) ?? 'child-refuse-1'
      const {
        provider: _ep, label: _el, signal: _es, delivery: _ed, childId: _ec, name: _en,
        ...request
      } = spec
      continuableStarts.push(request)
      const emitNow = (ctx as unknown as { emit(e: string, i: unknown): boolean })
      emitNow.emit('subagent/start', { runId: 'run-1', provider: 'spawn', id: childId, local: true })
      emitNow.emit('subagent/end', {
        runId: 'run-1', provider: 'spawn', id: childId, local: true,
        stopReason: COMPLETED.stopReason, lastAssistantMessage: COMPLETED.output,
      })
      return {
        childId,
        messageId: 'm-1',
        result: Promise.resolve(COMPLETED),
        dispose: () => Promise.resolve(),
      }
    },
    getProvider: () => ({ continuable: true as const }),
  })

  if (opts.pluginAgents !== undefined) {
    const byId = new Map(Object.entries(opts.pluginAgents))
    const service: CcPluginAgentsLike = {
      knownIds: () => [...byId.keys()],
      get: (id: string) => byId.get(id),
    }
    ctx.provide('ccPluginAgents', service)
  }

  const registry = new AgentRegistry(opts.userDir !== undefined ? { userDir: opts.userDir } : {})
  registerTaskTool(ctx, registry, undefined, undefined, undefined, opts.options ?? {})
  return {
    ctx,
    ws,
    shell,
    continuableStarts: () => continuableStarts,
    lifecycleEvents: () => lifecycle,
    preloadedNames: () => preloaded,
  }
}

function writeUserAgent(userHome: string, name: string): string {
  const userDir = join(userHome, '.claude', 'agents')
  mkdirSync(userDir, { recursive: true })
  writeFileSync(join(userDir, `${name}.md`), worktreeAgent(name), 'utf8')
  return userDir
}

let callCounter = 0
async function call(ctx: Context, args: Record<string, unknown>, agent: Agent) {
  return (await executeModelToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: `call-${++callCounter}` as never,
    name: TASK_TOOL,
    arguments: args,
    agent,
  })) as { isError: boolean; content: { type: string; text: string }[] }
}

const textOf = (result: { content: { type: string; text: string }[] }): string =>
  result.content.map(block => block.text).join('')

describe("worktreeIsolation: 'refuse' (web lane) — every definition source refused", () => {
  function pluginWorktreeDefinition(): AgentDefinition {
    return {
      agentType: 'isolated-plug',
      whenToUse: 'isolated plugin worker',
      systemPrompt: 'ISOLATED PERSONA (plugin)',
      source: 'project',
      baseDir: '/plugins/p/agents',
      filename: 'isolated-plug',
      ephemeral: false,
      isolation: 'worktree',
      toolRestriction: { allow: ['mcp__srv__lookup', 'read'] },
    } as AgentDefinition
  }

  async function assertZeroActivity(m: Mount): Promise<void> {
    // zero creation: not ONE git request ran (not even the probes).
    expect(m.shell.requests).toEqual([])
    // zero hook dispatch: no subagent lifecycle event fired at all.
    expect(m.lifecycleEvents()).toEqual([])
    // zero starts — nothing downstream of the refusal ever ran.
    expect(m.continuableStarts()).toEqual([])
    // zero tool preloading (the deferred MCP name on the allow list was
    // never pre-activated).
    expect(m.preloadedNames()).toEqual([])
  }

  it('PROJECT definition with ephemeral: false + isolation: worktree is refused — zero creation / hook dispatch / cleanup / preload', async () => {
    const m = await mount({ options: { worktreeIsolation: 'refuse' } })
    writeFileSync(join(m.ws, '.claude', 'agents', 'isolated.md'), worktreeAgent('isolated'), 'utf8')
    const result = await call(m.ctx, {
      subagent_type: 'isolated', description: 'work', prompt: 'body',
    }, agentAt(m.ws))
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(`Error: ${WORKTREE_ISOLATION_REFUSED}`)
    await assertZeroActivity(m)
  })

  it('USER definition with ephemeral: false + isolation: worktree is refused — same zero-activity contract', async () => {
    const userHome = mkdtempSync(join(tmpdir(), 'task-worktree-refuse-user-'))
    tmpRoots.push(userHome)
    const userDir = writeUserAgent(userHome, 'isolated-user')
    const m = await mount({ options: { worktreeIsolation: 'refuse' }, userDir })
    const result = await call(m.ctx, {
      subagent_type: 'isolated-user', description: 'work', prompt: 'body',
    }, agentAt(m.ws))
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(`Error: ${WORKTREE_ISOLATION_REFUSED}`)
    await assertZeroActivity(m)
  })

  it('PLUGIN definition with ephemeral: false + isolation: worktree is refused — same zero-activity contract', async () => {
    const m = await mount({
      options: { worktreeIsolation: 'refuse' },
      pluginAgents: { 'p:isolated-plug': pluginWorktreeDefinition() },
    })
    const result = await call(m.ctx, {
      subagent_type: 'p:isolated-plug', description: 'work', prompt: 'body',
    }, agentAt(m.ws))
    expect(result.isError).toBe(true)
    expect(textOf(result)).toBe(`Error: ${WORKTREE_ISOLATION_REFUSED}`)
    await assertZeroActivity(m)
  })
})

describe('TUI control: absent config, the same three sources dispatch through the isolated lane', () => {
  it('project, user and plugin worktree definitions all reach worktree creation', async () => {
    // PROJECT source.
    {
      const m = await mount()
      writeFileSync(join(m.ws, '.claude', 'agents', 'isolated.md'), worktreeAgent('isolated'), 'utf8')
      const result = await call(m.ctx, {
        subagent_type: 'isolated', description: 'work', prompt: 'body',
      }, agentAt(m.ws))
      expect(result.isError).toBe(false)
      expect(m.shell.requests.some(r => r.command.includes('worktree add'))).toBe(true)
      expect(m.continuableStarts()).toHaveLength(1)
      await m.ctx.fiber.dispose()
    }
    // USER source.
    {
      const userHome = mkdtempSync(join(tmpdir(), 'task-worktree-tui-user-'))
      tmpRoots.push(userHome)
      const userDir = writeUserAgent(userHome, 'isolated-user')
      const m = await mount({ userDir })
      const result = await call(m.ctx, {
        subagent_type: 'isolated-user', description: 'work', prompt: 'body',
      }, agentAt(m.ws))
      expect(result.isError).toBe(false)
      expect(m.shell.requests.some(r => r.command.includes('worktree add'))).toBe(true)
      expect(m.continuableStarts()).toHaveLength(1)
      await m.ctx.fiber.dispose()
    }
    // PLUGIN source.
    {
      const m = await mount({
        pluginAgents: {
          'p:isolated-plug': {
            agentType: 'isolated-plug',
            whenToUse: 'isolated plugin worker',
            systemPrompt: 'ISOLATED PERSONA (plugin)',
            source: 'project',
            baseDir: '/plugins/p/agents',
            filename: 'isolated-plug',
            ephemeral: false,
            isolation: 'worktree',
            toolRestriction: { allow: ['mcp__srv__lookup', 'read'] },
          } as AgentDefinition,
        },
      })
      const result = await call(m.ctx, {
        subagent_type: 'p:isolated-plug', description: 'work', prompt: 'body',
      }, agentAt(m.ws))
      expect(result.isError).toBe(false)
      expect(m.shell.requests.some(r => r.command.includes('worktree add'))).toBe(true)
      expect(m.continuableStarts()).toHaveLength(1)
      await m.ctx.fiber.dispose()
    }
  })
})
