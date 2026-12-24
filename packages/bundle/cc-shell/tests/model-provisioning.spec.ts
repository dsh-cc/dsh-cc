/**
 * cc-shell model-alias provisioning, post plugin-subagent rework (design
 * docs/plans/2026-12-20-web-cc-mode-preset.md §3: ONE harness-owned child
 * lifecycle).
 *
 * The glue no longer registers a subagent PROVIDER per plugin agent, and it no
 * longer resolves the model at mount time: a plugin agent becomes a catalog
 * entry (`ccPluginAgents`, the Task tool's definition source) with its model
 * recorded verbatim, and the `ccModelRoutes` alias resolution happens at Task
 * DISPATCH (`subagent/task/src/tool.ts` — `routes.resolve(definition.model)`),
 * covered by that package's specs. What this file pins is the glue's half:
 * the definition is catalogued, the model is NOT pre-resolved, and no provider
 * is registered on the subagents seam — the surface whose removal is the fix.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SettingsCascadeProvider } from '@dsh-cc/settings/cascade'
import { apply as applyModelRoutes } from '@dsh-cc/model-aliases'
import type { AliasTarget } from '@dsh-cc/model-aliases'
import { apply, type Config } from '../src/index.ts'

interface FakeBackend {
  last: unknown
  start(request: unknown): Promise<unknown>
}

interface ProviderRecord {
  name: string
  start(request: unknown): Promise<unknown>
}

/** A subagents seam that captures plugin-shipped agent providers. */
function makeSubagentsSeam(): { seam: { registerProvider: (p: unknown) => () => void; getProvider: (name: string) => unknown; startActivation(spec: Record<string, unknown>): Promise<unknown> }; providers: ProviderRecord[]; backend: FakeBackend } {
  const backend: FakeBackend = {
    last: undefined,
    start: async (request) => { backend.last = request; return { forwarded: request } },
  }
  const providers: ProviderRecord[] = []
  return {
    backend,
    providers,
    seam: {
      registerProvider: (p) => { providers.push(p as never); return () => {} },
      // Only the 'spawn' backend name resolves — a wildcard answer reads as a
      // duplicate under mountAgents' duplicate preflight and skips every agent.
      getProvider: (name: string) => (name === 'spawn' ? backend : undefined),
      // rc.5: the provider routes through spawn's activation; the fake records
      // the flat activation spec minus the envelope (same record the old fork
      // echo captured as the request).
      startActivation: async (spec: Record<string, unknown>) => {
        const {
          provider: _ep, label: _el, signal: _es, delivery: _ed, childId: _ec, name: _en,
          ...request
        } = spec
        backend.last = request as never
        return { childId: 'fake-child', messageId: 'fake-m', result: Promise.resolve(), dispose: () => Promise.resolve() }
      },
    },
  }
}

/**
 * Boot the routes service (model-aliases), an optional settings provider
 * backing the `model-aliases` overlay, and cc-shell glue over this context.
 * When `mountRoutes` is false the routes service is left out, exercising the
 * glue resolver's unmounted trampoline path.
 */
async function bootWith({
  userDoc,
  config,
  routes,
  mountRoutes = true,
  subagents,
}: {
  userDoc: Record<string, unknown> | undefined
  config: Config
  routes?: { modelAliases?: Record<string, AliasTarget> }
  mountRoutes?: boolean
  subagents: { registerProvider: (p: unknown) => () => void; getProvider: (name: string) => unknown }
}): Promise<Context> {
  const settingsDir = tempDir('settings')
  const userPath = join(settingsDir, 'user.json')
  if (userDoc !== undefined) writeFileSync(userPath, JSON.stringify(userDoc))
  const ctx = new Context()
  ctx.provide('subagents', subagents)
  await ctx.plugin(SettingsCascadeProvider, { userSettingsPath: userPath })
  if (mountRoutes) applyModelRoutes(ctx, routes ?? {})
  await apply(ctx, config)
  return ctx
}

let tmp: string
let cleanupDirs: string[]

beforeEach(() => {
  cleanupDirs = []
  tmp = mkdtempSync(join(tmpdir(), 'cc-shell-aliases-'))
  cleanupDirs.push(tmp)
})

afterEach(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true })
})

function tempDir(...parts: string[]): string {
  const dir = join(tmp, ...parts)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Write a CC plugin root with one agent file. */
function writeAgentPlugin(root: string, model: string): void {
  mkdirSync(root, { recursive: true })
  mkdirSync(join(root, 'agents'), { recursive: true })
  writeFileSync(join(root, 'plugin.json'), JSON.stringify({ name: 'typed', version: '0.1.0' }, null, 2))
  writeFileSync(join(root, 'agents', 'doc.md'),
    `---\ndescription: doc agent\nmodel: ${JSON.stringify(model)}\n---\nDoc contents.`, 'utf8')
}

describe('cc-shell model alias provisioning', () => {
  it('catalogues a plugin-shipped agent and registers NO provider', async () => {
    const discovery = tempDir('discovery')
    writeAgentPlugin(join(discovery, 'typed'), 'opus')
    const { seam, providers } = makeSubagentsSeam()
    const ctx = await bootWith({
      userDoc: undefined,
      subagents: seam,
      routes: { modelAliases: { opus: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } } },
      config: { pluginDirs: [discovery] },
    })

    // The definition is the Task tool's definition source…
    const catalog = ctx.get('ccPluginAgents') as { get(id: string): { model?: string } | undefined } | undefined
    expect(catalog, 'the catalog registry is published').toBeTruthy()
    const definition = catalog!.get('typed:doc')
    expect(definition, 'the plugin agent is catalogued under its scoped id').toBeTruthy()
    // …with the model recorded VERBATIM: alias resolution belongs to Task
    // dispatch, which reads `ccModelRoutes` per spawn.
    expect(definition!.model).toBe('opus')
    // The provider surface — the thing whose removal is the §3 fix — is gone.
    expect(providers).toHaveLength(0)
    expect(ctx.ccPlugins.list()).toHaveLength(1)
  })

  it('registers no provider under a settings overlay either', async () => {
    const discovery = tempDir('discovery')
    writeAgentPlugin(join(discovery, 'typed'), 'sonnet')
    const { seam, providers } = makeSubagentsSeam()
    const ctx = await bootWith({
      userDoc: { 'model-aliases': { sonnet: { provider: 'anthropic', model: 'claude-sonnet' } } },
      subagents: seam,
      routes: { modelAliases: { sonnet: 'cfg-value' } },
      config: { pluginDirs: [discovery] },
    })

    expect(providers).toHaveLength(0)
    const catalog = ctx.get('ccPluginAgents') as { get(id: string): { model?: string } | undefined } | undefined
    expect(catalog!.get('typed:doc')?.model).toBe('sonnet')
  })

  it('catalogues the same way with no routes service mounted', async () => {
    const discovery = tempDir('discovery')
    writeAgentPlugin(join(discovery, 'typed'), 'opus')
    const { seam, providers } = makeSubagentsSeam()
    const ctx = await bootWith({
      userDoc: undefined,
      subagents: seam,
      mountRoutes: false,
      config: { pluginDirs: [discovery] },
    })

    // No `ccModelRoutes`: nothing to resolve at mount, and nothing was
    // resolved — the definition is identical to the routed case.
    expect(ctx.get('ccModelRoutes')).toBeUndefined()
    expect(providers).toHaveLength(0)
    const catalog = ctx.get('ccPluginAgents') as { get(id: string): { model?: string } | undefined } | undefined
    expect(catalog!.get('typed:doc')?.model).toBe('opus')
  })

  it('mounts without property-accessing ctx.settings (cordis inject enforcement)', async () => {
    // Regression for the production mount failure "cannot get property
    // \"settings\" without inject": the loader-scoped context proxy in a real
    // boot throws on property access for any service the entry does not inject
    // (the glue injects nothing), while direct `apply()` over a root Context
    // never enforces it — letting `ctx.settings?.…` ship. Guard the contract:
    // a property read of `settings` fails here; only `ctx.get('settings')` is
    // allowed.
    const settingsDir = tempDir('settings')
    const userPath = join(settingsDir, 'user.json')
    const { seam, providers } = makeSubagentsSeam()
    const real = new Context()
    real.provide('subagents', seam)
    await real.plugin(SettingsCascadeProvider, { userSettingsPath: userPath })
    const guarded = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'settings') {
          throw new Error('cannot get property "settings" without inject')
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    await apply(guarded, { pluginDirs: [tempDir('empty-discovery')] })
    expect(providers).toHaveLength(0)
  })
})
