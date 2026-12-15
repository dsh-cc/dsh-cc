/**
 * Execution hosts (harness 0.3.0-alpha.1 exec-host port, #468).
 *
 * Pins the host-facing contract the drift gate cannot see: `setHosts` selects
 * a per-scope host registry that answers lookups ahead of the selected root,
 * a non-`bound` tool on a targeted host fails as `HOST_UNSUPPORTED`, a
 * parented call inherits the enclosing execution's host, `resolveHost`
 * receives the snapshotted arguments, and a definition swapped between
 * preparation and dispatch fails as `UNKNOWN_TOOL` (capturedDefinition).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import ToolRuntime, { HostUnsupportedError } from '@dsh-cc/tools'
import type { ToolDefinition, ToolHostId, ToolHostTarget, ToolRegistry, ToolRunContext } from '@dsh-cc/tools'
import { executeToolInvocation } from './executor-fixture.ts'

const testToolSignal = new AbortController().signal
const remote: ToolHostTarget = { id: brandString<ToolHostId>('build-host'), cwd: '/srv/app' }
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/** A host registry that binds every entry of the roots it includes to `target()`. */
class BindingHostRegistry implements ToolRegistry {
  private readonly bound = new WeakMap<ToolDefinition, ToolDefinition>()
  private roots: Pick<ToolRegistry, 'get' | 'getAll'> = { get: () => undefined, getAll: () => [] }
  constructor(private readonly target: () => ToolHostTarget | undefined) {}
  register(): () => void { throw new Error('a host registry has no tools of its own') }
  include(roots: Pick<ToolRegistry, 'get' | 'getAll'>): () => void {
    this.roots = roots
    return () => { this.roots = { get: () => undefined, getAll: () => [] } }
  }
  get(name: string, scope?: ScopeKey): ToolDefinition | undefined {
    const definition = this.roots.get(name, scope)
    return definition && this.wrap(definition)
  }
  getAll(scope?: ScopeKey): readonly ToolDefinition[] { return this.roots.getAll(scope).map(definition => this.wrap(definition)) }
  private wrap(definition: ToolDefinition): ToolDefinition {
    let wrapped = this.bound.get(definition)
    if (wrapped === undefined) {
      wrapped = { ...definition, origin: definition, resolveHost: () => this.target() }
      this.bound.set(definition, wrapped)
    }
    return wrapped
  }
}

/** A minimal native-style root: its own entries plus whatever it includes. */
class TestRoot implements ToolRegistry {
  private readonly entries = new Map<string, ToolDefinition>()
  private readonly sources: Array<Pick<ToolRegistry, 'get' | 'getAll'>> = []
  register(item: ToolDefinition): () => void {
    this.entries.set(item.name, item)
    return () => { this.entries.delete(item.name) }
  }
  include(source: Pick<ToolRegistry, 'get' | 'getAll'>): () => void {
    this.sources.push(source)
    return () => { this.sources.splice(this.sources.indexOf(source), 1) }
  }
  get(name: string, scope?: ScopeKey): ToolDefinition | undefined {
    const own = this.entries.get(name)
    if (own !== undefined) return own
    for (const source of this.sources) {
      const found = source.get(name, scope)
      if (found !== undefined) return found
    }
    return undefined
  }
  getAll(scope?: ScopeKey): readonly ToolDefinition[] {
    const all = new Map<string, ToolDefinition>()
    for (const item of this.entries.values()) all.set(item.name, item)
    for (const source of this.sources) for (const item of source.getAll(scope)) all.set(item.name, item)
    return [...all.values()]
  }
}

async function mount(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
  if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  return ctx
}

function hostTool(name: string, host: ToolDefinition['host']): ToolDefinition & { seen: (ToolHostTarget | undefined)[] } {
  const seen: (ToolHostTarget | undefined)[] = []
  return {
    name,
    description: `tool ${name}`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] },
    host,
    execute: (_args: unknown, exec: ToolRunContext): Promise<string> => {
      seen.push(exec.host)
      return Promise.resolve(name)
    },
    get seenHosts(): (ToolHostTarget | undefined)[] { return seen },
  } as ToolDefinition & { seen: (ToolHostTarget | undefined)[] }
}

/** Mount a root, register one tool on it, and select a host registry targeting `target()`. */
async function mountHosted(target: () => ToolHostTarget | undefined, tool: ToolDefinition): Promise<{ ctx: Context; preparedHosts: (ToolHostTarget | undefined)[] }> {
  const ctx = await mount()
  const root = new TestRoot()
  root.register(tool)
  ctx.tools.setRoot(root)
  ctx.tools.setHosts(new BindingHostRegistry(target))
  const preparedHosts: (ToolHostTarget | undefined)[] = []
  ctx.on('tools/pre-execute', (exec, next) => {
    preparedHosts.push(exec.host)
    return next()
  })
  return { ctx, preparedHosts }
}

describe('execution hosts', () => {
  it('answers lookups through the host registry ahead of the root', async () => {
    const bound = hostTool('bound', 'bound')
    const { ctx } = await mountHosted(() => remote, bound)
    expect(ctx.tools.get('bound')?.host).toBe('bound')
    // The host registry wraps the root's entry: the copy resolves with origin.
    const resolved = ctx.tools.get('bound')
    expect(resolved?.origin).toBe(bound)
    expect(ctx.tools.getAll().map(definition => definition.name)).toEqual(['bound'])
  })

  it('admits exactly one host registry per scope', async () => {
    const ctx = await mount()
    ctx.tools.setRoot(new TestRoot())
    ctx.tools.setHosts(new BindingHostRegistry(() => remote))
    expect(() => ctx.tools.setHosts(new BindingHostRegistry(() => remote)))
      .toThrow(/Only one tool host registry may be set in each scope/)
  })

  it('unset restores the root as the answering registry and emits tools/change', async () => {
    const bound = hostTool('bound', 'bound')
    const ctx = await mount()
    const root = new TestRoot()
    root.register(bound)
    ctx.tools.setRoot(root)
    const onChange = vi.fn()
    ctx.on('tools/change', onChange)
    const unset = ctx.tools.setHosts(new BindingHostRegistry(() => remote))
    expect(ctx.tools.get('bound')?.origin).toBe(bound)
    unset()
    // After unset, the root answers again: no origin-wrapped copy.
    expect(ctx.tools.get('bound')?.origin).toBeUndefined()
    expect(onChange).toHaveBeenCalled()
  })

  it('binds a bound tool to the targeted host and hands the target to execute', async () => {
    const bound = hostTool('bound', 'bound')
    const { ctx, preparedHosts } = await mountHosted(() => remote, bound)
    const result = await executeToolInvocation(ctx, { signal: testToolSignal, callId: crypto.randomUUID() as never, name: 'bound', arguments: {} })
    expect(result.isError).toBe(false)
    expect(preparedHosts).toEqual([remote])
  })

  it('fails a non-bound tool that targets a host as HOST_UNSUPPORTED before policy', async () => {
    const local = hostTool('local', undefined)
    const { ctx, preparedHosts } = await mountHosted(() => remote, local)
    const result = await executeToolInvocation(ctx, { signal: testToolSignal, callId: crypto.randomUUID() as never, name: 'local', arguments: {} })
    expect(result.isError).toBe(true)
    expect(result.error?.info).toMatchObject({ name: 'HostUnsupportedError', code: 'HOST_UNSUPPORTED' })
    // Refused before policy: the pre-execute observer never saw the call.
    expect(preparedHosts).toEqual([])
    expect(new HostUnsupportedError('local', remote.id).message).toContain('runs only on the local host')
  })

  it('runs an explicit or independent tool without a host even under host selection', async () => {
    const explicit = hostTool('explicit', 'explicit')
    const { ctx, preparedHosts } = await mountHosted(() => remote, explicit)
    const result = await executeToolInvocation(ctx, { signal: testToolSignal, callId: crypto.randomUUID() as never, name: 'explicit', arguments: {} })
    expect(result.isError).toBe(false)
    expect(preparedHosts).toEqual([undefined])
  })

  it('inherits the enclosing execution host on a parented call', async () => {
    const seen: (ToolHostTarget | undefined)[] = []
    const ctx = await mount()
    const root = new TestRoot()
    root.register({
      name: 'outer',
      description: 'outer',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [] },
      host: 'bound',
      resolveHost: () => remote,
      execute: (_args: unknown, exec: ToolRunContext): Promise<string> => {
        seen.push(exec.host)
        const nested = executeToolInvocation(ctx, {
          signal: exec.signal, callId: crypto.randomUUID() as never, name: 'inner', arguments: {},
          parent: { token: exec.token, host: exec.host },
        })
        return nested.then(outcome => outcome.isError ? 'nested failed' : 'outer done')
      },
    })
    root.register({
      name: 'inner',
      description: 'inner',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [] },
      host: 'bound',
      execute: (_args: unknown, exec: ToolRunContext): Promise<string> => {
        seen.push(exec.parent?.host)
        return Promise.resolve('inner')
      },
    })
    ctx.tools.setRoot(root)
    const result = await executeToolInvocation(ctx, { signal: testToolSignal, callId: crypto.randomUUID() as never, name: 'outer', arguments: {} })
    expect(result.isError).toBe(false)
    // The outer call resolved the host; the nested call inherited the same target.
    expect(seen).toEqual([remote, remote])
  })

  it('receives the snapshotted arguments in resolveHost', async () => {
    let received: unknown
    const ctx = await mount()
    const root = new TestRoot()
    root.register({
      name: 'args',
      description: 'args',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: () => [] },
      host: 'bound',
      resolveHost: (args: unknown): ToolHostTarget | undefined => {
        received = args
        return remote
      },
      execute: () => Promise.resolve('args'),
    })
    ctx.tools.setRoot(root)
    const result = await executeToolInvocation(ctx, { signal: testToolSignal, callId: crypto.randomUUID() as never, name: 'args', arguments: { a: 1 } })
    expect(result.isError).toBe(false)
    expect(received).toEqual({ a: 1 })
    expect(Object.isFrozen(received)).toBe(true)
  })

  it('fails a definition swapped between preparation and dispatch as UNKNOWN_TOOL', async () => {
    const ctx = await mount()
    const root = new TestRoot()
    const first = hostTool('swapped', 'bound')
    root.register(first)
    ctx.tools.setRoot(root)
    ctx.on('tools/pre-execute', (_exec, next) => {
      root.register({ ...first, execute: () => Promise.resolve('replaced') })
      return next()
    })
    const result = await executeToolInvocation(ctx, { signal: testToolSignal, callId: crypto.randomUUID() as never, name: 'swapped', arguments: {} })
    expect(result.isError).toBe(true)
    expect(result.error?.info).toMatchObject({ name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' })
  })

  it('keeps a conditional host copy conditional through the origin-aware admission gate', async () => {
    // A `when`-conditional registration whose root entry the host registry copies:
    // the copy must stay unavailable outside a resolved step (origin identity).
    const ctx = await mount()
    const root = new TestRoot()
    let enabled = false
    const conditional = hostTool('conditional', 'bound')
    ctx.tools.register(conditional, { when: () => enabled })
    ctx.tools.setRoot(root)
    ctx.tools.setHosts(new BindingHostRegistry(() => remote))
    const agent = { id: 'conditional-agent' } as never
    const selection = { provider: 'test', model: 'test' } as const
    // Condition unmet: the host copy is not admitted.
    let toolSet = await ctx.tools.resolve({ agent, modelSelection: selection, signal: testToolSignal })
    expect(toolSet.view(agent).get('conditional')).toBeUndefined()
    toolSet.dispose()
    enabled = true
    // Condition met: the host copy is admitted through the origin-aware gate.
    toolSet = await ctx.tools.resolve({ agent, modelSelection: selection, signal: testToolSignal })
    expect(toolSet.view(agent).get('conditional')?.origin).toBe(conditional)
    toolSet.dispose()
  })

  it('settles an unserializable-arguments call as a per-call error result', async () => {
    const bound = hostTool('bound', 'bound')
    const { ctx } = await mountHosted(() => remote, bound)
    const result = await executeToolInvocation(ctx, { signal: testToolSignal, callId: crypto.randomUUID() as never, name: 'bound', arguments: { invalid: () => undefined } })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.type === 'text' && result.content[0].text).toContain('losslessly JSON-serializable')
  })

  it('renders a messageless abort reason as the canonical abort result, split by bodyInvoked', async () => {
    const bound = hostTool('bound', 'bound')
    const { ctx } = await mountHosted(() => remote, bound)
    const controller = new AbortController()
    // An object reason without a string `message`: the canonical-abort path.
    controller.abort({ cause: 'cancelled' })
    const result = await executeToolInvocation(ctx, {
      signal: controller.signal, callId: crypto.randomUUID() as never, name: 'bound', arguments: {},
      parent: { token: Symbol('outer') as never, host: undefined },
    })
    expect(result.isError).toBe(true)
    expect(result.error?.info).toMatchObject({ name: 'AbortError', code: 'ABORTED_BEFORE_DISPATCH' })
    expect(result.content[0]?.type === 'text' && result.content[0].text).toBe('Error: tool call aborted before dispatch')
  })
})
