/**
 * Provider registration ownership + surviving-owner re-election specs
 * (§4.10/§4.12, §8 S2): per-tree adapter instances, the process-level module
 * slot guarding the `moa` id, first-apply registration, same-tree re-entry
 * skip (identity match), surviving-owner re-election on owner disposal
 * (entry survives either unmount), the DUPLICATE_ADAPTER reconciliation
 * ("another tree won — adopt the slot"), deposit ordering (the per-tree deps
 * resolver is deposited BEFORE any registration attempt), foreign-instance
 * loud failure, the slot-owner catalog scope, the ladder-divergence warn and
 * the invalidation wiring driven through the plugin's own events.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  ReasoningEffortId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ModelRoutes } from '@dsh-cc/model-aliases'
import {
  catalogLadderHash,
  type MoaProviderDirectoryEntry,
} from '../src/provider/catalog.ts'
import {
  apply,
  depositedTreeTags,
  moaProviderSlot,
  resetMoaProviderRegistration,
  treeDepsFor,
  treeTagOf,
} from '../src/provider/registration.ts'

const ROUTES_A = {
  sketch: { provider: 'p1', model: 'a-sketch' },
  draft: { provider: 'p1', model: 'a-draft' },
  blueprint: { provider: 'p1', model: 'a-blueprint' },
  masterplan: { provider: 'p1', model: 'a-masterplan' },
}
const ROUTES_B = {
  sketch: { provider: 'p2', model: 'b-sketch' },
  draft: { provider: 'p2', model: 'b-draft' },
  blueprint: { provider: 'p2', model: 'b-blueprint' },
  masterplan: { provider: 'p2', model: 'b-masterplan' },
}
/** Unconfigured aliases (all inherit) — the degenerate ladder. */
const ROUTES_DEGENERATE = {}

const DIRECTORY: MoaProviderDirectoryEntry[] = [
  { provider: 'p1', settingsNs: 'llm-pi-ai-row' },
  { provider: 'p2', settingsNs: 'other-row' },
]

function routesOf(map: Record<string, { provider: string; model: string }>): ModelRoutes {
  return { resolve: (alias?: string) => (alias === undefined ? undefined : map[alias]) } as unknown as ModelRoutes
}

/** A fake settings provider double (settings-ns contract shape). */
function fakeSettingsService(): {
  get(ns: string): unknown
  register(): { get(): undefined }
  describe(): never[]
} {
  return { get: () => undefined, register: () => ({ get: () => undefined }), describe: () => [] }
}

interface Bus {
  on(event: string, listener: (...args: any[]) => void): () => void
  emit(event: string, ...args: any[]): void
}

function makeBus(): Bus {
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  return {
    on: (event, listener) => {
      let set = listeners.get(event)
      if (set === undefined) listeners.set(event, (set = new Set()))
      set.add(listener)
      return () => { set!.delete(listener) }
    },
    emit: (event, ...args) => {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
    },
  }
}

interface FakeLlm {
  service: {
    stream(options: GenerateOptions): AsyncIterable<StreamChunk>
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>
    listProviders(): readonly { id: string; name: string }[]
    listConfigurableProviders(): readonly MoaProviderDirectoryEntry[]
    registerAdapter(providers: string[], adapter: unknown): () => void
  }
  adapters: Map<string, any>
  registerCalls: { providers: string[]; deposited: string[] }[]
  resolveInfoCalls: [string, string][]
  /** When set, the next registerAdapter call acts as a same-module winner then throws DUPLICATE_ADAPTER. */
  duplicateAfterSet: boolean
  unregister(adapter: unknown): void
}

function makeFakeLlm(bus: Bus): FakeLlm {
  const adapters = new Map<string, any>()
  const fake: FakeLlm = {
    adapters,
    registerCalls: [],
    resolveInfoCalls: [],
    duplicateAfterSet: false,
    unregister: (adapter: unknown) => {
      for (const [id, registered] of [...adapters]) {
        if (registered !== adapter) continue
        adapters.delete(id)
        bus.emit('llm/adapters-updated')
      }
    },
    service: {
      stream: (): AsyncIterable<StreamChunk> => (async function* () {
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
      })(),
      resolveModelInfo: async (provider, model) => {
        fake.resolveInfoCalls.push([provider, model])
        return {
          provider,
          id: model,
          name: model,
          reasoning: { efforts: [{ id: ReasoningEffortId('high'), name: 'high' }] },
        }
      },
      listProviders: () => [...adapters.keys()].map((id) => ({ id, name: adapters.get(id).providerInfo(id).name })),
      listConfigurableProviders: () => DIRECTORY,
      registerAdapter: (providers, adapter) => {
        fake.registerCalls.push({ providers: [...providers], deposited: depositedTreeTags() })
        for (const provider of providers) {
          if (adapters.has(provider)) {
            if (fake.duplicateAfterSet) {
              fake.duplicateAfterSet = false
              adapters.set(provider, adapter)
              bus.emit('llm/adapters-updated')
              throw Object.assign(new Error(`an adapter for provider "${provider}" is already registered`), { code: 'DUPLICATE_ADAPTER' })
            }
            throw Object.assign(new Error(`an adapter for provider "${provider}" is already registered`), { code: 'DUPLICATE_ADAPTER' })
          }
        }
        for (const provider of providers) adapters.set(provider, adapter)
        bus.emit('llm/adapters-updated')
        return () => {
          for (const provider of providers) if (adapters.get(provider) === adapter) adapters.delete(provider)
          bus.emit('llm/adapters-updated')
        }
      },
    },
  }
  return fake
}

let nextUid = 0

interface FakeTree {
  ctx: any
  warnings: string[]
  fiber: { uid: number | null; state: number }
  dispose(): void
}

/** A fake cordis context for one preset tree (shared bus; per-tree services). */
function makeTree(bus: Bus, services: Record<string, unknown>): FakeTree {
  const warnings: string[] = []
  const disposers: (() => void)[] = []
  const fiber = { uid: ++nextUid, state: 2 }
  const map = new Map(Object.entries(services))
  const ctx = {
    fiber,
    logger: { warn: (message: string) => warnings.push(message) },
    get: (name: string) => map.get(name),
    on: (event: string, listener: (...args: any[]) => void) => {
      const off = bus.on(event, listener)
      disposers.push(off)
      return off
    },
    emit: (event: string, ...args: any[]) => bus.emit(event, ...args),
    effect: (fn: () => () => void) => {
      const cleanup = fn()
      disposers.push(cleanup)
      return () => { cleanup() }
    },
    inject: (_names: string[], cb: () => void) => { cb() },
  }
  let disposed = false
  return {
    ctx,
    warnings,
    fiber,
    dispose: () => {
      if (disposed) return
      disposed = true
      fiber.uid = null
      fiber.state = 5
      for (const cleanup of disposers.splice(0).reverse()) cleanup()
    },
  }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  resetMoaProviderRegistration()
})

describe('provider registration ownership (§4.12)', () => {
  it('first apply registers the moa id, writes the slot and deposits its deps resolver BEFORE registering', async () => {
    resetMoaProviderRegistration()
    const bus = makeBus()
    const fake = makeFakeLlm(bus)
    const tree = makeTree(bus, {
      llm: fake.service,
      settings: fakeSettingsService(),
      ccModelRoutes: routesOf(ROUTES_A),
    })
    const emits: string[] = []
    bus.on('llm/models-updated', (provider: string) => emits.push(provider))

    apply(tree.ctx)

    const tag = treeTagOf(tree.ctx)
    expect(fake.registerCalls).toHaveLength(1)
    expect(fake.registerCalls[0]?.providers).toEqual(['moa'])
    // DEPOSIT ORDERING: the tree's deps resolver was already in the registry
    // when registerAdapter ran.
    expect(fake.registerCalls[0]?.deposited).toContain(tag)
    expect(treeDepsFor(tag)).toBeDefined()
    expect(depositedTreeTags()).toEqual([tag])

    const slot = moaProviderSlot()
    expect(slot?.provider).toBe('moa')
    expect(slot?.ownerTreeTag).toBe(tag)
    expect(slot?.adapterInstance).toBe(fake.adapters.get('moa'))
    expect(slot?.ladderHash).toBe(catalogLadderHash(routesOf(ROUTES_A)))

    // Ownership acquisition recomputes + emits llm/models-updated('moa').
    await flush()
    expect(emits).toEqual(['moa'])
    const adapter = fake.adapters.get('moa')
    expect(await adapter.listModels('moa')).toEqual([{ provider: 'moa', id: 'moa', name: 'moa (tiered routing)' }])
    expect(tree.warnings).toEqual([])
  })

  it('later same-tree re-entry skips (identity match): one adapter, one registration, one deposit', () => {
    resetMoaProviderRegistration()
    const bus = makeBus()
    const fake = makeFakeLlm(bus)
    const tree = makeTree(bus, {
      llm: fake.service,
      settings: fakeSettingsService(),
      ccModelRoutes: routesOf(ROUTES_A),
    })
    apply(tree.ctx)
    const first = moaProviderSlot()
    apply(tree.ctx)
    expect(fake.registerCalls).toHaveLength(1)
    expect(depositedTreeTags()).toHaveLength(1)
    expect(moaProviderSlot()?.adapterInstance).toBe(first?.adapterInstance)
    expect(moaProviderSlot()?.ownerTreeTag).toBe(first?.ownerTreeTag)
  })

  it('dual tree: the second tree stays a candidate; entry survives the non-owner unmount', () => {
    resetMoaProviderRegistration()
    const bus = makeBus()
    const fake = makeFakeLlm(bus)
    const treeA = makeTree(bus, { llm: fake.service, settings: fakeSettingsService(), ccModelRoutes: routesOf(ROUTES_A) })
    const treeB = makeTree(bus, { llm: fake.service, settings: fakeSettingsService(), ccModelRoutes: routesOf(ROUTES_B) })
    apply(treeA.ctx)
    apply(treeB.ctx)
    expect(fake.registerCalls).toHaveLength(1)
    expect(depositedTreeTags()).toEqual([treeTagOf(treeA.ctx), treeTagOf(treeB.ctx)])
    expect(moaProviderSlot()?.ownerTreeTag).toBe(treeTagOf(treeA.ctx))
    const ownerAdapter = fake.adapters.get('moa')
    expect(ownerAdapter).toBe(moaProviderSlot()?.adapterInstance)

    // Non-owner unmount: the entry survives untouched.
    treeB.dispose()
    expect(fake.adapters.get('moa')).toBe(ownerAdapter)
    expect(moaProviderSlot()?.ownerTreeTag).toBe(treeTagOf(treeA.ctx))
    expect(fake.service.listProviders().some((entry) => entry.id === 'moa')).toBe(true)
    expect(depositedTreeTags()).toEqual([treeTagOf(treeA.ctx)])
  })

  it('owner unmount: a surviving tree re-elects, registers its OWN adapter and takes the slot (slot-owner catalog scope follows)', async () => {
    resetMoaProviderRegistration()
    const bus = makeBus()
    const fake = makeFakeLlm(bus)
    const treeA = makeTree(bus, { llm: fake.service, settings: fakeSettingsService(), ccModelRoutes: routesOf(ROUTES_A) })
    const treeB = makeTree(bus, { llm: fake.service, settings: fakeSettingsService(), ccModelRoutes: routesOf(ROUTES_DEGENERATE) })
    apply(treeA.ctx)
    apply(treeB.ctx)
    await flush()
    const adapterA = fake.adapters.get('moa')
    // Slot owner A's ladder: resolvable -> one advertised model.
    expect(await adapterA.listModels('moa')).toHaveLength(1)

    const emits: string[] = []
    bus.on('llm/models-updated', (provider: string) => emits.push(provider))
    // Owner fiber disposal: our cleanup removes the deposit/listeners, the
    // harness registerAdapter effect removes the id and emits adapters-updated.
    treeA.dispose()
    fake.unregister(adapterA)
    await flush()

    const slot = moaProviderSlot()
    expect(slot?.ownerTreeTag).toBe(treeTagOf(treeB.ctx))
    expect(slot?.adapterInstance).not.toBe(adapterA)
    expect(fake.adapters.get('moa')).toBe(slot?.adapterInstance)
    expect(fake.registerCalls).toHaveLength(2)
    expect(depositedTreeTags()).toEqual([treeTagOf(treeB.ctx)])
    // The slot owner's ladder now scopes the catalog: B's ladder is degenerate.
    expect(await fake.adapters.get('moa').listModels('moa')).toEqual([])
    // Re-election recomputed + re-emitted llm/models-updated. The ladders
    // differ (A resolvable vs B degenerate) — the §4.10 divergence warn fires.
    expect(emits).toContain('moa')
    expect(treeB.warnings.filter((warning) => warning.includes('divergent'))).toHaveLength(1)
  })

  it('re-election ladder divergence warns once and recomputes + re-emits (§4.10 tree scope)', async () => {
    resetMoaProviderRegistration()
    const bus = makeBus()
    const fake = makeFakeLlm(bus)
    const treeA = makeTree(bus, { llm: fake.service, settings: fakeSettingsService(), ccModelRoutes: routesOf(ROUTES_A) })
    const treeB = makeTree(bus, { llm: fake.service, settings: fakeSettingsService(), ccModelRoutes: routesOf(ROUTES_B) })
    apply(treeA.ctx)
    apply(treeB.ctx)
    await flush()
    const adapterA = fake.adapters.get('moa')
    const emits: string[] = []
    bus.on('llm/models-updated', (provider: string) => emits.push(provider))

    treeA.dispose()
    fake.unregister(adapterA)
    await flush()

    expect(treeB.warnings.filter((warning) => warning.includes('divergent'))).toHaveLength(1)
    expect(treeB.warnings.some((warning) => warning.includes('divergent'))).toBe(true)
    expect(moaProviderSlot()?.ladderHash).toBe(catalogLadderHash(routesOf(ROUTES_B)))
    expect(emits).toContain('moa')
  })

  it('DUPLICATE_ADAPTER during re-election with a live slot is reconciled (another tree won — adopt the slot), no warn, stays mounted', async () => {
    resetMoaProviderRegistration()
    const bus = makeBus()
    const fake = makeFakeLlm(bus)
    const treeA = makeTree(bus, { llm: fake.service, settings: fakeSettingsService(), ccModelRoutes: routesOf(ROUTES_A) })
    const treeB = makeTree(bus, { llm: fake.service, settings: fakeSettingsService(), ccModelRoutes: routesOf(ROUTES_B) })
    apply(treeA.ctx)
    apply(treeB.ctx)
    await flush()
    // Simulate an external loss of the registry entry while the module slot
    // is still live; the next re-registration loses to a same-module winner
    // (the fake sets the provider then throws DUPLICATE_ADAPTER).
    fake.adapters.delete('moa')
    fake.duplicateAfterSet = true
    bus.emit('llm/adapters-updated')
    await flush()
    expect(treeA.warnings).toEqual([])
    expect(treeB.warnings).toEqual([])
    expect(moaProviderSlot()?.ownerTreeTag).toBe(treeTagOf(treeA.ctx))
    expect(fake.adapters.has('moa')).toBe(true)
  })

  it('a foreign instance (duplicate package copy / HMR-doubled copy) fails mount LOUD', () => {
    resetMoaProviderRegistration()
    const bus = makeBus()
    const fake = makeFakeLlm(bus)
    fake.adapters.set('moa', { foreign: true })
    const tree = makeTree(bus, { llm: fake.service, settings: fakeSettingsService(), ccModelRoutes: routesOf(ROUTES_A) })
    expect(() => apply(tree.ctx)).toThrow(/already registered/)
    expect(moaProviderSlot()).toBeUndefined()
    expect(fake.adapters.get('moa')).toEqual({ foreign: true })
  })

  it('invalidation wiring through the plugin: alias/tier settings + tier models-updated recompute and emit; moa self-emits never livelock', async () => {
    resetMoaProviderRegistration()
    const bus = makeBus()
    const fake = makeFakeLlm(bus)
    const tree = makeTree(bus, { llm: fake.service, settings: fakeSettingsService(), ccModelRoutes: routesOf(ROUTES_A) })
    const emits: string[] = []
    bus.on('llm/models-updated', (provider: string) => emits.push(provider))
    apply(tree.ctx)
    await flush()
    expect(emits).toEqual(['moa'])
    const callsAtStart = fake.resolveInfoCalls.length
    expect(callsAtStart).toBe(4)

    // Alias overlay edit: recompute + emit.
    bus.emit('settings/updated', 'model-aliases')
    await flush()
    expect(emits).toEqual(['moa', 'moa'])
    expect(fake.resolveInfoCalls.length).toBeGreaterThan(callsAtStart)

    // Tier provider's own settings namespace (capability-only edit).
    const beforeTier = emits.length
    bus.emit('settings/updated', 'llm-pi-ai-row')
    await flush()
    expect(emits.length).toBe(beforeTier + 1)

    // A non-tier provider's namespace is ignored.
    bus.emit('settings/updated', 'other-row')
    await flush()
    expect(emits.length).toBe(beforeTier + 1)

    // moa's OWN emitted llm/models-updated is excluded (no livelock): the
    // injection itself is heard by our counting listener, but NO recompute
    // runs and NO further emit is produced.
    const callsBeforeSelf = fake.resolveInfoCalls.length
    const emitsBeforeSelf = emits.length
    bus.emit('llm/models-updated', 'moa')
    await flush()
    expect(fake.resolveInfoCalls.length).toBe(callsBeforeSelf)
    expect(emits.length).toBe(emitsBeforeSelf + 1)

    // A tier provider's llm/models-updated triggers one recompute + emit.
    const moaEmitsBeforeTier = emits.filter((provider) => provider === 'moa').length
    bus.emit('llm/models-updated', 'p1')
    await flush()
    expect(fake.resolveInfoCalls.length).toBeGreaterThan(callsBeforeSelf)
    // The recompute emitted exactly one more ('moa'); the injected 'p1' event
    // is also observed by the counting listener.
    expect(emits.filter((provider) => provider === 'moa').length).toBe(moaEmitsBeforeTier + 1)
    expect(emits.filter((provider) => provider === 'p1')).toHaveLength(1)
    expect(tree.warnings).toEqual([])
  })
})

describe('provider plugin on a real cordis context', () => {
  it('registers the moa route on mount and releases the id on fiber disposal', async () => {
    resetMoaProviderRegistration()
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    try {
      ctx.provide('settings', fakeSettingsService())
      ctx.provide('ccModelRoutes', routesOf(ROUTES_A))
      const fiber = await ctx.plugin({
        name: 'cc-moa-provider',
        inject: ['llm', 'settings', 'ccModelRoutes'],
        apply,
      })
      expect(ctx.llm.listProviders().some((entry) => entry.id === 'moa')).toBe(true)
      const models: LlmModelInfo[] = await ctx.llm.listModels('moa')
      expect(models).toEqual([{ provider: 'moa', id: 'moa', name: 'moa (tiered routing)' }])
      expect(moaProviderSlot()).toBeDefined()
      await fiber.dispose()
      expect(ctx.llm.listProviders().some((entry) => entry.id === 'moa')).toBe(false)
      expect(moaProviderSlot()).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
