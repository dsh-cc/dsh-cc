/**
 * Scoped root registry contract (harness 0.2.3-alpha.3 scoped tool registries).
 *
 * The fork keeps its externally-owned executor but adopts upstream's registry
 * composition: a scope selects ONE root registry, that root includes the
 * registrations each viewing scope sees, other plugins offer entries through
 * `include()`, and an unloaded root keeps its selection as unavailable so calls
 * cannot silently fall through to a different registry.
 *
 * These pin the paths the rest of the suite cannot reach: a root-only entry
 * surviving admission revalidation, the root lifecycle, inclusion conflicts,
 * and the conditional-registration guard behind root delegation.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import ToolRuntime, { ToolCompositionError, ToolRegistryUnavailableError } from '@dsh-cc/tools'
import type { ToolDefinition, ToolRegistry } from '@dsh-cc/tools'

const testToolSignal = new AbortController().signal

/** Mount the registry (with the services it injects) on a fresh context. */
async function mount(): Promise<Context> {
  const ctx = new Context()
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(PersistedSessionDataService)
  if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  return ctx
}

function tool(name: string): ToolDefinition {
  return {
    name,
    description: `tool ${name}`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] },
    execute: () => Promise.resolve(name),
  }
}

/** A minimal native-style root: its own entries plus whatever it includes. */
class TestRoot implements ToolRegistry {
  private readonly entries = new Map<string, ToolDefinition>()
  private readonly sources: Array<Pick<ToolRegistry, 'get' | 'getAll'>> = []
  private readonly included = new Set<Pick<ToolRegistry, 'get' | 'getAll'>>()
  /** Set to make the root read `ctx.tools` during the selection probe (the cycle case). */
  readServiceDuringProbe: (() => unknown) | undefined

  register(item: ToolDefinition): () => void {
    this.entries.set(item.name, item)
    return () => { this.entries.delete(item.name) }
  }

  include(source: Pick<ToolRegistry, 'get' | 'getAll'>): () => void {
    this.sources.push(source)
    this.included.add(source)
    return () => { this.included.delete(source); this.sources.splice(this.sources.indexOf(source), 1) }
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

function agentOf(id: string): Agent {
  return { id: id as SessionId } as Agent
}

const selection = { provider: 'test', model: 'test' } as const

describe('scoped root registry', () => {
  it('keeps a root-only entry through admission revalidation on every read', async () => {
    const ctx = await mount()
    const agent = agentOf('root-only')
    const root = new TestRoot()
    // An entry known ONLY to the root — no layer registration behind it.
    root.register(tool('root_only'))
    ctx.tools.setRoot(root)

    const toolSet = await ctx.tools.resolve({ agent, modelSelection: selection, signal: testToolSignal })
    // Both reads must see it: the layer-derived compare would have dropped it.
    expect([...toolSet.view(agent).keys()]).toContain('root_only')
    expect([...toolSet.view(agent).keys()]).toContain('root_only')
    toolSet.dispose()
    await ctx.fiber.dispose()
  })

  it('admits exactly one root per scope', async () => {
    const ctx = await mount()
    ctx.tools.setRoot(new TestRoot())
    expect(() => ctx.tools.setRoot(new TestRoot()))
      .toThrow(/Only one root tool registry may be installed in each scope/)
    await ctx.fiber.dispose()
  })

  it('keeps an unloaded root selected and fails loudly instead of falling through', async () => {
    const ctx = await mount()
    const dispose = ctx.tools.setRoot(new TestRoot())
    dispose()
    expect(() => ctx.tools.getAll()).toThrow(ToolRegistryUnavailableError)
    await ctx.fiber.dispose()
  })

  it('restores the earlier selection when a tools/change observer throws', async () => {
    const ctx = await mount()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const boom = new Error('observer failed')
    let armed = false
    ctx.on('tools/change' as never, (() => { if (armed) throw boom }) as never)
    armed = true
    expect(() => ctx.tools.setRoot(new TestRoot())).toThrow()
    armed = false
    // The failed selection must not leave a live root behind.
    expect(() => ctx.tools.getAll()).not.toThrow(ToolRegistryUnavailableError)
    expect(ctx.tools.getAll()).toEqual([])
    warn.mockRestore()
    await ctx.fiber.dispose()
  })

  it('rejects an inclusion that clashes with a registered name', async () => {
    const ctx = await mount()
    ctx.tools.register(tool('clash'))
    const source: Pick<ToolRegistry, 'get' | 'getAll'> = {
      get: name => name === 'clash' ? tool('clash') : undefined,
      getAll: () => [tool('clash')],
    }
    expect(() => ctx.tools.include(source)).toThrow(ToolCompositionError)
    await ctx.fiber.dispose()
  })

  it('refuses a conditional registration outside a resolved set even when a root lists it', async () => {
    const ctx = await mount()
    const conditional = tool('conditional')
    ctx.tools.register(conditional, { when: () => false })
    const root = new TestRoot()
    ctx.tools.setRoot(root)
    // The root reaches the registration through the service's own inclusion, so
    // the definition it lists IS the conditional one — and stays unavailable
    // outside a step's resolved set.
    expect(ctx.tools.executable('conditional')).toBeUndefined()
    await ctx.fiber.dispose()
  })
})
