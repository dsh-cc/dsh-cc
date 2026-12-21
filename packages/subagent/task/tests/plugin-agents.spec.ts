/**
 * Tests for the PluginAgentIndex: live enumeration of plugin agent
 * definitions through the root-realm `ccPluginAgents` registry (the loader-
 * written snapshot is the ONLY source — design 2026-12-20-web-cc-mode-preset
 * §3 removed every subagent provider surface: no `subagent/provider-*`
 * consumers remain, and the catalog's invalidation rides the loader's
 * `system-prompt/change` emission on record add/remove). The index reads the
 * service lazily on every call and resolves by exact scoped id.
 */
import { describe, expect, it, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountCcPlugin } from '@dsh-cc/plugin-loader'
import type { CcPluginAgentsService } from '@dsh-cc/plugin-loader'
import { loadAgentsDir } from '@dsh-cc/claude-code-agents'
import type { AgentDefinition } from '@dsh-cc/claude-code-agents'
import { PluginAgentIndex } from '../src/plugin-agents.ts'
import { registerTaskTool } from '../src/tool.ts'
import { AgentRegistry } from '../src/registry.ts'
import { renderCatalog } from '../src/catalog.ts'
import { compositionOf, clearComposition } from '../src/composition-plan.ts'

const tmpRoots: string[] = []

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempPluginRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'plugin-agent-index-'))
  tmpRoots.push(root)
  return root
}

/**
 * A mutable fake `ccPluginAgents` service (the registry mountAgents publishes
 * in production) with direct record/remove levers.
 */
function fakeRegistry(): {
  service: CcPluginAgentsService
  record: (id: string, definition: AgentDefinition) => void
  remove: (id: string) => void
} {
  const byId = new Map<string, AgentDefinition>()
  return {
    service: {
      knownIds: () => [...byId.keys()],
      get: id => byId.get(id),
    },
    record: (id, definition) => { byId.set(id, definition) },
    remove: id => { byId.delete(id) },
  }
}

/** A ctx duck whose only service is the fake registry. */
function ctxOver(service: CcPluginAgentsService | undefined): Context {
  return { get: (key: string) => key === 'ccPluginAgents' ? service : undefined } as unknown as Context
}

function pluginDef(agentType: string, systemPrompt = `You are the ${agentType}.`): AgentDefinition {
  return {
    agentType,
    whenToUse: `${agentType} does things`,
    systemPrompt,
    source: 'project',
    baseDir: '/plugins/p/agents',
    filename: agentType,
  } as AgentDefinition
}

describe('PluginAgentIndex over the ccPluginAgents service', () => {
  it('lists real definitions with their scoped ids', async () => {
    const root = tempPluginRoot()
    mkdirSync(join(root, 'agents'), { recursive: true })
    writeFileSync(
      join(root, 'agents', 'researcher.md'),
      '---\ndescription: researcher agent\n---\nYou are the researcher.',
      'utf8',
    )
    const defs = await loadAgentsDir(join(root, 'agents'), 'project')
    expect(defs).toHaveLength(1)
    const registry = fakeRegistry()
    // Exactly what mountAgents records under a namespacePrefix.
    registry.record(`p:${defs[0]!.agentType}`, defs[0]!)
    const index = new PluginAgentIndex(ctxOver(registry.service))
    expect(index.list()).toEqual([
      { id: 'p:researcher', definition: defs[0] },
    ])
    expect(index.resolve('p:researcher')).toBe(defs[0])
    expect(index.resolve('researcher')).toBeUndefined()
    expect(index.resolve('p:nope')).toBeUndefined()
    expect(index.knownIds()).toEqual(['p:researcher'])
  })

  it('sorts the listing deterministically by scoped id', () => {
    const registry = fakeRegistry()
    registry.record('z:omega', pluginDef('omega'))
    registry.record('a:alpha', pluginDef('alpha'))
    registry.record('m:middle', pluginDef('middle'))
    const index = new PluginAgentIndex(ctxOver(registry.service))
    expect(index.knownIds()).toEqual(['a:alpha', 'm:middle', 'z:omega'])
  })

  it('reads the service lazily: ids recorded AFTER index construction are seen (the pre-registration scenario)', () => {
    // The service is published and the index constructed BEFORE any plugin
    // registers (production mounts cc-shell-glue before subagent-task).
    const registry = fakeRegistry()
    const index = new PluginAgentIndex(ctxOver(registry.service))
    expect(index.list()).toEqual([])
    registry.record('p:researcher', pluginDef('researcher'))
    expect(index.list()).toHaveLength(1)
    expect(index.resolve('p:researcher')).toBeDefined()
    // …and a removal is seen too (live every call, no caching).
    registry.remove('p:researcher')
    expect(index.list()).toEqual([])
  })

  it('an absent service (no plugin loader mounted) reads as no plugin agents', () => {
    const index = new PluginAgentIndex(ctxOver(undefined))
    expect(index.list()).toEqual([])
    expect(index.knownIds()).toEqual([])
    expect(index.resolve('p:anything')).toBeUndefined()
  })

  it('the seamOverride substitutes the service for hermetic tests', () => {
    let service: CcPluginAgentsService | undefined
    const index = new PluginAgentIndex(ctxOver(undefined), { seam: () => service })
    expect(index.list()).toEqual([])
    const registry = fakeRegistry()
    registry.record('p:late', pluginDef('late'))
    service = registry.service
    expect(index.knownIds()).toEqual(['p:late'])
  })
})

/**
 * End-to-end Task dispatch of the REAL first-party plugin's agents
 * (docs/plans/2026-09-07-official-agents-plugin.md §5.2): the actual
 * `packages/plugin/dsh-cc-agents` dir mounted through the loader's
 * `mountAgents` (the exact production mount path), dispatched through the
 * real Task tool over a scripted continuable seam.
 */
describe('Task dispatch of the real dsh-cc-agents plugin (mounted from the repo)', () => {
  const REAL_PLUGIN_DIR = resolve(import.meta.dirname, '../../../plugin/dsh-cc-agents')

  /** A minimal agent facade the Task tool reads `cwd` from. */
  function agentAt(cwd: string): unknown {
    return { id: 'plugin-dispatch-parent', session: { header: { cwd } } }
  }

  /**
   * A dispatch-capable subagents seam: a continuable-capable `spawn` provider
   * plus the presence faces (`getProvider`) — deliberately WITHOUT any
   * enumeration and without ever receiving a plugin-agent provider (design
   * §3: `mountAgents` records the catalog only; the Task tool's definition
   * path dispatches through the plain `spawn` provider). `startActivation`
   * mirrors the harness: it emits `subagent/start`, records the folded
   * request, and settles the epoch.
   */
  function dispatchSeam(emit: (event: string, info: Record<string, unknown>) => void) {
    const providers = new Map<string, unknown>()
    providers.set('spawn', {
      name: 'spawn',
      continuable: true as const,
      start: async () => ({ result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'REASONED OUTPUT' }] }) }),
    })
    const continuable: Array<Record<string, unknown>> = []
    const childIds: string[] = []
    const paramSpecs: Array<Record<string, unknown>> = []
    const seam: Record<string, unknown> = {
      async startActivation(spec: Record<string, unknown>) {
        const providerName = spec['provider'] as string
        if (providers.get(providerName) === undefined) throw new Error(`unknown provider "${providerName}"`)
        paramSpecs.push(spec)
        const childId = (spec['childId'] as string | undefined) ?? `child-${continuable.length + 1}`
        childIds.push(childId)
        const runId = `run-${continuable.length + 1}`
        emit('subagent/start', { runId, provider: providerName, id: childId, local: true })
        // rc.5 flat spec: strip the envelope; the rest is the folded request.
        const {
          provider: _ep, label: _el, signal: _es, delivery: _ed, childId: _ec, name: _en,
          ...request
        } = spec
        continuable.push(request)
        void (async () => {
          emit('subagent/end', {
            runId, provider: providerName, id: childId, local: true,
            stopReason: 'completed',
            lastAssistantMessage: [{ type: 'text', text: 'REASONED OUTPUT' }],
          })
        })()
        return {
          childId,
          messageId: 'm-1',
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'REASONED OUTPUT' }] }),
          dispose: () => Promise.resolve(),
        }
      },
      getProvider: (name: string) => providers.get(name),
      registerProvider: (provider: unknown) => {
        providers.set((provider as { name: string }).name, provider)
        return () => { providers.delete((provider as { name: string }).name) }
      },
    }
    return { seam, continuable, childIds, paramSpecs }
  }

  /** Mount the real plugin's agents exactly as cc-shell-glue does, plus the Task tool. */
  async function setup() {
    const ctx = new Context()
    const emit = (event: string, info: Record<string, unknown>): void => {
      ;(ctx as unknown as { emit(event: string, info: unknown): void }).emit(event, info)
    }
    const { seam, continuable, childIds, paramSpecs } = dispatchSeam(emit)
    ctx.provide('subagents', seam)
    // Minimal built-in known-names set plus the dsh-cc names the shipped
    // lists translate into (read at dispatch through `restrictableNames`).
    const knownNames = new Set([
      'bash', 'read', 'read_image', 'grep', 'glob', 'write', 'edit',
      'job_output', 'job_kill', 'todo_write', 'NotebookEdit',
      'handoff_put', 'handoff_get',
    ])
    let taskDef: { execute(a: unknown, e: unknown): Promise<{ text: string; status?: string }> } | undefined
    ctx.provide('tools', {
      register: (def: never) => { taskDef = def as never; return () => {} },
      reserve: () => () => {},
      get: () => undefined,
      restrictableNames: () => knownNames,
    })
    // The exact production mount path (ccPlugins.ts): the loader reads the
    // nested `.claude-plugin/plugin.json` (name `dsh-cc-agents`) and scopes
    // the catalog ids with the manifest name.
    const mount = await mountCcPlugin(ctx, { root: REAL_PLUGIN_DIR })
    void mount // stays mounted: the catalog records must remain live for the dispatch
    const workspace = mkdtempSync(join(tmpdir(), 'plugin-agent-dispatch-'))
    tmpRoots.push(workspace)
    registerTaskTool(ctx, new AgentRegistry())
    expect(taskDef, 'Task tool registered').toBeDefined()
    return { ctx, continuable, childIds, paramSpecs, seam, workspace, taskDef: taskDef! }
  }

  it('mountAgents publishes the ccPluginAgents snapshot (and its disposers maintain it)', async () => {
    const ctx = new Context()
    const { seam } = dispatchSeam(() => {})
    ctx.provide('subagents', seam)
    const serviceBefore = ctx.get('ccPluginAgents') as CcPluginAgentsService | undefined
    expect(serviceBefore).toBeUndefined()
    const first = await mountCcPlugin(ctx, { root: REAL_PLUGIN_DIR })
    const service = ctx.get('ccPluginAgents') as CcPluginAgentsService | undefined
    expect(service).toBeDefined()
    expect([...service!.knownIds()].sort()).toEqual([
      'dsh-cc-agents:critic',
      'dsh-cc-agents:executor',
      'dsh-cc-agents:marathon',
    ])
    // Unmount: the plugin's own disposers drop its entries, and with the
    // registry empty the root slot itself is cleared (no dead registry).
    first.dispose()
    expect(ctx[Context.root].get('ccPluginAgents', false)).toBeUndefined()
    // A remount re-provides from the cleared (stale) slot, entries and all.
    const second = await mountCcPlugin(ctx, { root: REAL_PLUGIN_DIR })
    const republished = ctx.get('ccPluginAgents') as CcPluginAgentsService | undefined
    expect(republished).toBeDefined()
    expect([...republished!.knownIds()].sort()).toEqual([
      'dsh-cc-agents:critic',
      'dsh-cc-agents:executor',
      'dsh-cc-agents:marathon',
    ])
    second.dispose()
    expect(ctx[Context.root].get('ccPluginAgents', false)).toBeUndefined()
  })

  it('two coexisting plugin mounts share one registry; each unmount removes only its own entries', async () => {
    const mkPlugin = (name: string, agentType: string): string => {
      const root = tempPluginRoot()
      mkdirSync(join(root, '.claude-plugin'), { recursive: true })
      writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }), 'utf8')
      mkdirSync(join(root, 'agents'), { recursive: true })
      writeFileSync(join(root, 'agents', `${agentType}.md`), `---\ndescription: ${agentType}\n---\nBody.\n`, 'utf8')
      return root
    }
    const ctx = new Context()
    const { seam } = dispatchSeam(() => {})
    ctx.provide('subagents', seam)
    const a = await mountCcPlugin(ctx, { root: mkPlugin('plug-a', 'alpha') })
    const b = await mountCcPlugin(ctx, { root: mkPlugin('plug-b', 'beta') })
    const service = ctx.get('ccPluginAgents') as CcPluginAgentsService
    expect([...service.knownIds()].sort()).toEqual(['plug-a:alpha', 'plug-b:beta'])
    a.dispose()
    expect([...service.knownIds()]).toEqual(['plug-b:beta'])
    expect(ctx.get('ccPluginAgents')).toBeDefined()
    b.dispose()
    expect(ctx[Context.root].get('ccPluginAgents', false)).toBeUndefined()
  })

  it('§3 test (b): getProvider(scopedId) === undefined while ccPluginAgents.get(scopedId) keeps the definition', async () => {
    const { seam, ctx } = await setup()
    const service = ctx.get('ccPluginAgents') as CcPluginAgentsService
    const getProvider = (seam as Record<string, unknown>)['getProvider'] as (name: string) => unknown
    for (const id of service.knownIds()) {
      // The harness-owned lifecycle: NO provider is ever addressed by a
      // plugin-agent scoped id; the catalog is the sole definition source.
      expect(getProvider(id)).toBeUndefined()
      expect(service.get(id)).toBeDefined()
    }
    // The spawn provider Task dispatches through DOES resolve — the two
    // addresses are distinct by construction.
    expect(getProvider('spawn')).toBeDefined()
  })

  it('§3 test (a): one dispatch spawns ONE child with the task prompt as its first message; the gated persona and the sanitized restriction ride the composition', async () => {
    const { continuable, childIds, workspace, taskDef } = await setup()
    const result = await taskDef.execute(
      { subagent_type: 'dsh-cc-agents:critic', description: 'reason', prompt: 'think hard', run_in_background: false },
      { agent: agentAt(workspace), signal: new AbortController().signal, token: 'tok-1' },
    )
    expect(result.status).toBe('completed')
    expect(result.text).toMatch(/^REASONED OUTPUT \(auto-released after 30 minutes of inactivity, expires \d{2}:\d{2}\)$/)

    // ONE harness-owned child for the whole delegation — the definition path
    // never nests an inner activation (the removed provider did exactly that,
    // and the manager rejected it with DUPLICATE_CHILD).
    expect(continuable).toHaveLength(1)
    const request = continuable[0]!
    // One dispatch, one spawn provider, and the TASK prompt (never the
    // persona) is the child's first user message.
    expect(request['prompt']).toEqual([{ type: 'text', text: 'think hard' }])
    // rc.5: persona/toolFilter no longer ride the start request — the
    // composition slice applies the definition's prompt and restriction.
    expect(request['persona']).toBeUndefined()
    expect(request['toolFilter']).toBeUndefined()
    // No routes service: the opus alias is unconfigured → no agentOptions.
    expect(request['agentOptions']).toBeUndefined()

    // The composition captured for this one child carries the GATED persona
    // (the actor-contract strip honored: 'opus' matches no glm-* pattern,
    // so the marked block is stripped) and the sanitized tool restriction.
    expect(childIds).toHaveLength(1)
    const planned = compositionOf(childIds[0]!)
    expect(planned).toBeDefined()
    expect(planned!.persona).toBeDefined()
    expect(planned!.persona).toContain('You are a Staff Engineer')
    expect(planned!.persona).toContain('## Your strengths')
    // The actor-contract block is stripped by the gate (markers gone with it).
    expect(planned!.persona).not.toContain('actor-contract:')
    expect(planned!.persona).not.toContain('read-only tool set')
    // ...and the shipped restriction is applied, sanitized to the host's
    // known names (the shipped mcp__ names drop on this built-in-only host).
    expect(planned!.toolFilter).toBeDefined()
    expect(planned!.toolFilter!.allow).toBeDefined()
    expect(planned!.toolFilter!.allow!.some(name => name.startsWith('mcp__'))).toBe(false)
    expect(planned!.toolFilter!.allow!).toEqual(
      expect.arrayContaining(['bash', 'read', 'grep', 'glob', 'handoff_put', 'handoff_get']),
    )
    clearComposition(childIds[0]!)
  })

  it('the catalog lists all scoped ids', async () => {
    const { ctx } = await setup()
    const index = new PluginAgentIndex(ctx)
    expect(index.knownIds().sort()).toEqual([
      'dsh-cc-agents:critic',
      'dsh-cc-agents:executor',
      'dsh-cc-agents:marathon',
    ])
    const catalog = renderCatalog(
      index.list().map(entry => ({
        agentType: entry.id,
        whenToUse: entry.definition.whenToUse,
      }) as AgentDefinition),
    )
    expect(catalog).toContain('dsh-cc-agents:critic')
    expect(catalog).toContain('dsh-cc-agents:executor')
    expect(catalog).toContain('dsh-cc-agents:marathon')
    expect(catalog).toContain('## Available subagents')
  })
})
