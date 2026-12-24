/**
 * Provider-form catalog specs (§4.2/§4.10, §8 S2 assignments): the
 * `providerInfo`/`listModels` posture, the session-independent
 * `resolveModel` answers (context min, efforts UNION, input-modalities
 * ladder-wide UNION, toolUpdate 'in-history', omission of uncomputable
 * dimensions), per-route failure tolerance, the SELF-ROUTE check before any
 * metadata lookup (no moa/moa recursion), the invalidation wiring (settings
 * namespaces + model-aliases + tier namespaces; llm/models-updated from tier
 * providers excluding moa; recompute emission without livelock) and the
 * G-catalog degenerate-mode split at the real llm runtime (provider entry
 * stays in listProviders() while listModels('moa') is EMPTY).
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  ReasoningEffortId,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ModelRoutes } from '@dsh-cc/model-aliases'
import { DEFAULT_MOA_SETTINGS } from '../src/settings.ts'
import { TIER_ALIASES } from '../src/tiers.ts'
import { createMoaProviderAdapter } from '../src/provider/adapter.ts'
import {
  catalogLadderHash,
  individuallyResolvableRoutes,
  isTierProvider,
  MoaCatalog,
  moaListModels,
  MOA_MODEL_ALIASES_NAMESPACE,
  MOA_MODEL_DISPLAY_NAME,
  MOA_MODEL_ID,
  MOA_PROVIDER_ID,
  MOA_PROVIDER_INFO,
  MOA_TOOL_UPDATE,
  tierSettingsNamespaces,
  wireMoaCatalogInvalidation,
  type MoaCatalogDeps,
  type MoaProviderDirectoryEntry,
} from '../src/provider/catalog.ts'

type RouteMap = Record<string, { provider: string; model: string } | undefined>

/** A fake `ModelRoutes` over an explicit alias map (absent = unresolvable). */
function routeMap(routes: RouteMap | undefined): ModelRoutes | undefined {
  if (routes === undefined) return undefined
  return {
    resolve: (alias?: string) => (alias === undefined ? undefined : routes[alias]),
  } as unknown as ModelRoutes
}

/** The standard four-distinct-tier ladder (provider `p1`). */
function ladderRoutes(): RouteMap {
  const out: RouteMap = {}
  for (const alias of TIER_ALIASES) out[alias] = { provider: 'p1', model: `${alias}-model` }
  return out
}

type Modality = 'text' | 'image'

interface InfoSpec {
  contextWindow?: number
  efforts?: string[]
  modalities?: readonly Modality[]
}

/** Build a resolved-model-info fixture for one model. */
function modelInfo(provider: string, model: string, spec: InfoSpec): LlmResolvedModelInfo {
  return {
    provider,
    id: model,
    name: model,
    ...(spec.contextWindow === undefined ? {} : { context: { contextWindow: spec.contextWindow } }),
    ...(spec.efforts === undefined || spec.efforts.length === 0
      ? {}
      : { reasoning: { efforts: spec.efforts.map((effort) => ({ id: ReasoningEffortId(effort), name: effort })) } }),
    ...(spec.modalities === undefined ? {} : { inputModalities: [...spec.modalities] }),
  }
}

interface CatalogRig {
  catalog: MoaCatalog
  calls: [string, string][]
  emits: number
  warnings: string[]
  setInfo(provider: string, model: string, spec: InfoSpec | 'error'): void
}

/** Build a catalog over a mutable per-route metadata map. */
function makeCatalog(
  routes: RouteMap | undefined,
  initial: Record<string, InfoSpec | 'error'> = {},
  onEmit?: () => void,
): CatalogRig {
  const infos = new Map<string, InfoSpec | 'error'>(Object.entries(initial))
  const calls: [string, string][] = []
  const warnings: string[] = []
  const rig = {
    calls,
    emits: 0,
    warnings,
    setInfo: (provider: string, model: string, spec: InfoSpec | 'error'): void => {
      infos.set(`${provider}/${model}`, spec)
    },
  } as CatalogRig
  const deps: MoaCatalogDeps = {
    routes: () => routeMap(routes),
    resolveModelInfo: async (provider: string, model: string): Promise<LlmResolvedModelInfo> => {
      const key = `${provider}/${model}`
      calls.push([provider, model])
      const spec = infos.get(key)
      if (spec === 'error' || spec === undefined) throw new Error(`unresolvable route ${key}`)
      return modelInfo(provider, model, spec)
    },
    emitModelsUpdated: () => {
      rig.emits += 1
      onEmit?.()
    },
    warn: (message: string) => warnings.push(message),
  }
  rig.catalog = new MoaCatalog(deps)
  return rig
}

const FULL_INFO: Record<string, InfoSpec> = {
  'p1/sketch-model': { contextWindow: 100_000, efforts: ['low', 'medium'], modalities: ['text'] },
  'p1/draft-model': { contextWindow: 64_000, efforts: ['medium', 'high'], modalities: ['text', 'image'] },
  'p1/blueprint-model': { contextWindow: 128_000, efforts: ['high', 'max'], modalities: ['text'] },
  'p1/masterplan-model': 'error',
}

describe('provider catalog answers (§4.2/§4.10)', () => {
  it('providerInfo(moa) names the tiered-routing provider', () => {
    const rig = makeCatalog(ladderRoutes())
    expect(rig.catalog.providerInfo('moa')).toEqual({ id: 'moa', name: 'moa (tiered routing)' })
    expect(MOA_PROVIDER_INFO).toEqual({ id: MOA_PROVIDER_ID, name: MOA_MODEL_DISPLAY_NAME })
    expect(rig.catalog.providerInfo('other')).toEqual({ id: 'other', name: 'other' })
  })

  it('listModels posture: one entry when a resolvable ladder exists, EMPTY in a degenerate configuration', () => {
    const resolvable = makeCatalog(ladderRoutes())
    const models = resolvable.catalog.listModels('moa')
    expect(models).toEqual([{ provider: 'moa', id: 'moa', name: 'moa (tiered routing)' }])
    expect(models).toHaveLength(1)

    // Every alias same model -> collective ladder validation fails (degenerate).
    const same: RouteMap = {}
    for (const alias of TIER_ALIASES) same[alias] = { provider: 'p1', model: 'same' }
    expect(makeCatalog(same).catalog.listModels('moa')).toEqual([])
    // Unconfigured aliases (inherit) -> no concrete route.
    expect(makeCatalog({}).catalog.listModels('moa')).toEqual([])
    // Partial ladder (one alias missing) -> no resolvable ladder.
    const partial = ladderRoutes()
    partial.masterplan = undefined
    expect(makeCatalog(partial).catalog.listModels('moa')).toEqual([])
    // Missing service.
    expect(makeCatalog(undefined).catalog.listModels('moa')).toEqual([])
    // moaListModels is the pure form of the same posture.
    expect(moaListModels(routeMap(ladderRoutes()))).toHaveLength(1)
    expect(moaListModels(undefined)).toEqual([])
    // A foreign provider name answers empty.
    expect(resolvable.catalog.listModels('other')).toEqual([])
  })

  it('resolveModel answers: context window MIN over individually resolvable routes, efforts UNION, modalities ladder-wide UNION, toolUpdate in-history', async () => {
    const rig = makeCatalog(ladderRoutes(), FULL_INFO)
    const resolved = await rig.catalog.resolveModel('moa', 'moa')
    expect(resolved.provider).toBe('moa')
    expect(resolved.id).toBe('moa')
    expect(resolved.name).toBe('moa (tiered routing)')
    // masterplan errored -> omitted from the metadata aggregation.
    expect(resolved.context).toEqual({ contextWindow: 64_000 })
    expect(resolved.reasoning?.efforts.map((effort) => String(effort.id))).toEqual(['low', 'medium', 'high', 'max'])
    expect(resolved.reasoning?.defaultEffort).toBeUndefined()
    expect(resolved.inputModalities).toEqual(['text', 'image'])
    expect(resolved.toolUpdate).toBe(MOA_TOOL_UPDATE)
    expect(resolved.toolUpdate).toBe('in-history')
    // One exact lookup per individually resolvable route (masterplan attempted once).
    expect(rig.calls).toEqual([
      ['p1', 'sketch-model'],
      ['p1', 'draft-model'],
      ['p1', 'blueprint-model'],
      ['p1', 'masterplan-model'],
    ])
  })

  it('resolveModel omissions: uncomputable dimensions are omitted (no context / reasoning / modalities when nothing resolves)', async () => {
    const bare = await makeCatalog(ladderRoutes()).catalog.resolveModel('moa', 'moa')
    expect(bare).toEqual({
      provider: 'moa',
      id: 'moa',
      name: 'moa (tiered routing)',
      toolUpdate: 'in-history',
    })
    expect(bare.context).toBeUndefined()
    expect(bare.reasoning).toBeUndefined()
    expect(bare.inputModalities).toBeUndefined()

    // Empty efforts advertised by every route -> reasoning omitted (never an
    // empty efforts array, which the harness rejects).
    const emptyEfforts = await makeCatalog(ladderRoutes(), {
      'p1/sketch-model': { efforts: [] },
      'p1/draft-model': { efforts: [] },
      'p1/blueprint-model': { efforts: [] },
      'p1/masterplan-model': { efforts: [] },
    }).catalog.resolveModel('moa', 'moa')
    expect(emptyEfforts.reasoning).toBeUndefined()
    expect(emptyEfforts.context).toBeUndefined()
    expect(emptyEfforts.inputModalities).toBeUndefined()
  })

  it('resolveModel is session-independent and cache-backed: repeat reads do not re-resolve, invalidation recomputes and emits', async () => {
    const rig = makeCatalog(ladderRoutes(), FULL_INFO)
    const first = await rig.catalog.resolveModel('moa', 'moa')
    expect(rig.calls).toHaveLength(4)
    const second = await rig.catalog.resolveModel('moa', 'moa')
    expect(second).toEqual(first)
    expect(rig.calls).toHaveLength(4)
    expect(rig.emits).toBe(0)

    // Capability-only edit (the metadata map changes; routes unchanged): the
    // explicit invalidation is the only signal. Invalidation itself starts one
    // recompute and one emission.
    rig.setInfo('p1/sketch-model', { contextWindow: 200_000, efforts: ['low'], modalities: ['text', 'image'] })
    rig.catalog.invalidate()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rig.emits).toBe(1)
    const after = await rig.catalog.resolveModel('moa', 'moa')
    expect(after.inputModalities).toEqual(['text', 'image'])
    expect(after.context?.contextWindow).toBe(64_000)
    expect(rig.emits).toBe(1)
  })

  it('resolveModel tolerates per-route resolution failures and non-moa model ids', async () => {
    const rig = makeCatalog(ladderRoutes(), {
      'p1/sketch-model': 'error',
      'p1/draft-model': { contextWindow: 32_000, efforts: ['medium'], modalities: ['text'] },
      'p1/blueprint-model': 'error',
      'p1/masterplan-model': 'error',
    })
    const resolved = await rig.catalog.resolveModel('moa', 'moa')
    expect(resolved.context).toEqual({ contextWindow: 32_000 })
    expect(resolved.reasoning?.efforts.map((effort) => String(effort.id))).toEqual(['medium'])
    expect(resolved.inputModalities).toEqual(['text'])

    // A non-moa model id keeps the default identity answer (no ladder walk).
    const calls = rig.calls.length
    const identity = await rig.catalog.resolveModel('moa', 'other-model')
    expect(identity).toEqual({ provider: 'moa', id: 'other-model', name: 'other-model' })
    expect(rig.calls).toHaveLength(calls)
  })

  it('SELF-ROUTE check runs before any catalog metadata lookup: a moa/<any> rung is skipped (no moa/moa recursion)', async () => {
    const routes = ladderRoutes()
    routes.draft = { provider: 'moa', model: 'moa' }
    const rig = makeCatalog(routes, {
      'p1/sketch-model': { contextWindow: 100_000, efforts: ['low'], modalities: ['text'] },
      'p1/blueprint-model': { contextWindow: 50_000, efforts: ['high'], modalities: ['text'] },
      'p1/masterplan-model': { contextWindow: 200_000, efforts: ['max'], modalities: ['text'] },
    })
    const resolved = await rig.catalog.resolveModel('moa', 'moa')
    // resolveModelInfo was NEVER called with moa/moa (no self-recursion).
    expect(rig.calls.some(([provider]) => provider === 'moa')).toBe(false)
    expect(resolved.context).toEqual({ contextWindow: 50_000 })
    expect(resolved.reasoning?.efforts.map((effort) => String(effort.id))).toEqual(['low', 'high', 'max'])
    // The catalog build does NOT reject the self-referential rung.
    expect(rig.catalog.listModels('moa')).toHaveLength(1)
  })

  it('individuallyResolvableRoutes/individual route list tolerates an absent service and partial aliases', () => {
    expect(individuallyResolvableRoutes(undefined)).toEqual([])
    const partial: RouteMap = { sketch: { provider: 'p', model: 'm' }, draft: undefined }
    expect(individuallyResolvableRoutes(routeMap(partial))).toEqual([{ alias: 'sketch', provider: 'p', model: 'm' }])
  })
})

describe('catalog invalidation wiring (§4.10)', () => {
  interface Bus {
    on(event: string, listener: (arg: string) => void): () => void
    fire(event: string, arg: string): void
  }
  function makeBus(): Bus {
    const listeners = new Map<string, Set<(arg: string) => void>>()
    return {
      on: (event, listener) => {
        let set = listeners.get(event)
        if (set === undefined) listeners.set(event, (set = new Set()))
        set.add(listener)
        return () => set!.delete(listener)
      },
      fire: (event, arg) => {
        for (const listener of [...(listeners.get(event) ?? [])]) listener(arg)
      },
    }
  }

  const directory: MoaProviderDirectoryEntry[] = [
    { provider: 'p1', settingsNs: 'llm-pi-ai-row' },
    { provider: 'other-provider', settingsNs: 'other-ns' },
  ]

  it('settings/updated invalidates for the moa namespaces, model-aliases and every tier provider namespace only', () => {
    const bus = makeBus()
    let invalidations = 0
    const off = wireMoaCatalogInvalidation({
      routes: () => routeMap(ladderRoutes()),
      directory: () => directory,
      invalidate: () => { invalidations += 1 },
      on: (event, listener) => bus.on(event, listener),
    })
    bus.fire('settings/updated', 'moa')
    expect(invalidations).toBe(1)
    bus.fire('settings/updated', MOA_MODEL_ALIASES_NAMESPACE)
    expect(invalidations).toBe(2)
    expect(MOA_MODEL_ALIASES_NAMESPACE).toBe('model-aliases')
    // The tier provider's own settings namespace (a capability-only edit).
    bus.fire('settings/updated', 'llm-pi-ai-row')
    expect(invalidations).toBe(3)
    // A non-tier provider's namespace never invalidates the union.
    bus.fire('settings/updated', 'other-ns')
    expect(invalidations).toBe(3)
    bus.fire('settings/updated', 'unrelated')
    expect(invalidations).toBe(3)
    off()
    bus.fire('settings/updated', 'moa')
    expect(invalidations).toBe(3)
  })

  it('llm/models-updated invalidates ONLY for a tier provider and NEVER for provider moa (no livelock)', async () => {
    const bus = makeBus()
    const routes = ladderRoutes()
    // Wire the real catalog: recompute emits llm/models-updated('moa') on the
    // same bus the listener hears.
    const rig = makeCatalog(routes, FULL_INFO, () => bus.fire('llm/models-updated', 'moa'))
    wireMoaCatalogInvalidation({
      routes: () => routeMap(routes),
      directory: () => directory,
      invalidate: () => rig.catalog.invalidate(),
      on: (event, listener) => bus.on(event, listener),
    })
    // A tier provider's models-updated recomputes and emits exactly once;
    // the emitted ('moa') event is excluded and cannot loop.
    bus.fire('llm/models-updated', 'p1')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rig.emits).toBe(1)
    // moa's OWN emit you hear is excluded.
    bus.fire('llm/models-updated', 'moa')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rig.emits).toBe(1)
    // A non-tier provider is ignored.
    bus.fire('llm/models-updated', 'other-provider')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rig.emits).toBe(1)
  })

  it('tierSettingsNamespaces/isTierProvider map only the ladder providers (never moa itself)', () => {
    const routes = ladderRoutes()
    routes.masterplan = { provider: 'moa', model: 'moa' }
    expect([...tierSettingsNamespaces(routeMap(routes), directory)]).toEqual(['llm-pi-ai-row'])
    expect(isTierProvider('p1', routeMap(routes))).toBe(true)
    expect(isTierProvider('moa', routeMap(routes))).toBe(false)
    expect(isTierProvider('other-provider', routeMap(routes))).toBe(false)
    expect(catalogLadderHash(routeMap(routes))).toContain('masterplan=moa/moa')
    expect(catalogLadderHash(undefined)).toContain('sketch=')
  })
})

describe('G-catalog posture at the harness llm runtime', () => {
  function adapterFor(routes: ModelRoutes | undefined) {
    return createMoaProviderAdapter({
      readSettings: () => DEFAULT_MOA_SETTINGS,
      routes: () => routes,
      stream: (): AsyncIterable<StreamChunk> => (async function* () {
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
      })(),
      resolveModelInfo: async (provider, model) => ({
        provider,
        id: model,
        name: model,
        reasoning: { efforts: [{ id: ReasoningEffortId('high'), name: 'high' }] },
      }),
    })
  }

  it('degenerate mode: provider entry REMAINS in listProviders() while listModels(moa) is EMPTY', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    try {
      const adapter = adapterFor(routeMap({}))
      ctx.llm.registerAdapter(['moa'], adapter)
      const providers = ctx.llm.listProviders()
      expect(providers.some((entry) => entry.id === 'moa')).toBe(true)
      expect(providers.find((entry) => entry.id === 'moa')).toEqual({ id: 'moa', name: 'moa (tiered routing)' })
      expect(await ctx.llm.listModels('moa')).toEqual([])
      // The provider's exact-model metadata still answers from the union.
      const resolved = await ctx.llm.resolveModelInfo('moa', 'moa')
      expect(resolved.provider).toBe('moa')
      expect(resolved.toolUpdate).toBe('in-history')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('resolvable mode: listModels(moa) advertises exactly the one tiered-routing entry', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    try {
      const adapter = adapterFor(routeMap(ladderRoutes()))
      ctx.llm.registerAdapter(['moa'], adapter)
      const models: LlmModelInfo[] = await ctx.llm.listModels('moa')
      expect(models).toEqual([{ provider: 'moa', id: MOA_MODEL_ID, name: 'moa (tiered routing)' }])
      const resolved = await ctx.llm.resolveModelInfo('moa', 'moa')
      expect(resolved.reasoning?.efforts.map((effort) => String(effort.id))).toEqual(['high'])
      expect(resolved.context).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
