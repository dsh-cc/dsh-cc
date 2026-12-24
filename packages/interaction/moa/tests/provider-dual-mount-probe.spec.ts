/**
 * G-dual-mount probe (§8 S5, §4.12): the cc + vwa preset trees mount the
 * provider-form `moa` row simultaneously on ONE shared `llm` service and
 * share the process-level registration slot:
 * - both trees mount (one registration; the first owner holds the slot; both
 *   deposit their per-tree deps resolver);
 * - the entry survives EITHER unmount — the non-owner's removal leaves the
 *   route untouched, and the owner's removal re-elects the surviving tree
 *   (its OWN adapter instance re-registers) so `moa` stays listed;
 * - a FOREIGN instance already holding the `moa` id fails mount LOUD.
 *
 * Tree shape: the real preset-tree shape (`createScope(root, key)` — the
 * standing-mount composition both `agent.cordis.yml` and `agent.vwa.cordis.yml`
 * inherit through `agent.shared.cordis.yml`, whose `cc-services` group carries
 * the `moa-provider` row).
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, type LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import type { ModelRoutes } from '@dsh-cc/model-aliases'
import {
  apply,
  depositedTreeTags,
  moaProviderSlot,
  resetMoaProviderRegistration,
  treeDepsFor,
  treeTagOf,
} from '../src/provider/registration.ts'

const ROUTES_CC = {
  sketch: { provider: 'p1', model: 'cc-sketch' },
  draft: { provider: 'p1', model: 'cc-draft' },
  blueprint: { provider: 'p1', model: 'cc-blueprint' },
  masterplan: { provider: 'p1', model: 'cc-masterplan' },
}
const ROUTES_VWA = {
  sketch: { provider: 'p2', model: 'vwa-sketch' },
  draft: { provider: 'p2', model: 'vwa-draft' },
  blueprint: { provider: 'p2', model: 'vwa-blueprint' },
  masterplan: { provider: 'p2', model: 'vwa-masterplan' },
}

function routesOf(map: Record<string, { provider: string; model: string }>): ModelRoutes {
  return { resolve: (alias?: string) => (alias === undefined ? undefined : map[alias]) } as unknown as ModelRoutes
}

/** The settings-ns contract double (the moa namespace absent ⇒ ship defaults). */
function fakeSettingsService(): unknown {
  return { get: () => undefined, register: () => ({ get: () => undefined }), describe: () => [] }
}

interface Tree {
  label: string
  scope: Scope
  /** The plugin fiber's tag (the tree identity the registration slot records). */
  tag: string
  dispose(): Promise<void>
}

interface DualRig {
  ctx: Context
  cc: Tree
  vwa: Tree
}

/** A tree: a real preset scope with its OWN `ccModelRoutes` and the provider row mounted. */
async function mountTree(root: Context, label: 'cc' | 'vwa', routes: ModelRoutes): Promise<Tree> {
  const scope = createScope(root, { preset: label })
  // Per-tree service scope: each preset tree resolves its OWN ccModelRoutes.
  const treeCtx = scope.ctx.isolate('ccModelRoutes')
  treeCtx.provide('ccModelRoutes', routes as never)
  const fiber = await treeCtx.plugin({
    name: `cc-moa-provider-${label}`,
    inject: ['llm', 'settings', 'ccModelRoutes'],
    apply,
  })
  return {
    label,
    scope,
    tag: treeTagOf(fiber.ctx),
    dispose: async () => {
      await fiber.dispose()
      await scope.dispose()
    },
  }
}

async function mountDual(): Promise<DualRig> {
  resetMoaProviderRegistration()
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  ctx.provide('settings', fakeSettingsService() as never)
  const cc = await mountTree(ctx, 'cc', routesOf(ROUTES_CC))
  const vwa = await mountTree(ctx, 'vwa', routesOf(ROUTES_VWA))
  return { ctx, cc, vwa }
}

let rigs: Context[] = []
afterEach(async () => {
  for (const ctx of rigs.splice(0)) await ctx.fiber.dispose()
  resetMoaProviderRegistration()
})

describe('G-dual-mount: cc + vwa trees share the moa registration slot (§4.12)', () => {
  it('both trees mount on one llm service: one registration, both deps resolvers deposited, owner is cc', async () => {
    const { ctx, cc, vwa } = await mountDual()
    rigs.push(ctx)

    // The route is listed once on the shared service.
    expect(ctx.llm.listProviders().filter((entry) => entry.id === 'moa')).toHaveLength(1)
    expect(await ctx.llm.listModels('moa')).toEqual([{ provider: 'moa', id: 'moa', name: 'moa (tiered routing)' }])

    // The first tree owns the slot and its adapter is the registered one.
    const slot = moaProviderSlot()
    expect(slot?.ownerTreeTag).toBe(cc.tag)
    expect(slot?.ownerTreeTag).not.toBe(vwa.tag)
    expect(depositedTreeTags()).toEqual([cc.tag, vwa.tag])
    // Both trees deposited a per-tree deps resolver — the winner's adapter can
    // resolve either tree's session dependencies.
    expect(treeDepsFor(cc.tag)).toBeDefined()
    expect(treeDepsFor(vwa.tag)).toBeDefined()
  })

  it('entry survives the NON-owner unmount: the vwa tree goes, cc still serves the moa route', async () => {
    const { ctx, cc, vwa } = await mountDual()
    rigs.push(ctx)
    const ownerAdapter = moaProviderSlot()?.adapterInstance

    await vwa.dispose()

    expect(moaProviderSlot()?.ownerTreeTag).toBe(cc.tag)
    expect(moaProviderSlot()?.adapterInstance).toBe(ownerAdapter)
    expect(ctx.llm.listProviders().some((entry) => entry.id === 'moa')).toBe(true)
    // The non-owner's deposit is gone; the owner's stays.
    expect(depositedTreeTags()).toEqual([cc.tag])
  })

  it('entry survives the OWNER unmount: the surviving vwa tree re-elects its OWN adapter (route stays listed)', async () => {
    const { ctx, cc, vwa } = await mountDual()
    rigs.push(ctx)
    const ccAdapter = moaProviderSlot()?.adapterInstance
    const ccTag = cc.tag

    await cc.dispose()

    // The owner's fiber disposal removed its registration; the surviving tree
    // re-registered its own adapter and took the slot.
    const slot = moaProviderSlot()
    expect(slot?.ownerTreeTag).toBe(vwa.tag)
    expect(slot?.ownerTreeTag).not.toBe(ccTag)
    expect(slot?.adapterInstance).not.toBe(ccAdapter)
    expect(ctx.llm.listProviders().some((entry) => entry.id === 'moa')).toBe(true)
    expect(await ctx.llm.listModels('moa')).toEqual([{ provider: 'moa', id: 'moa', name: 'moa (tiered routing)' }])
    // The unmounted tree's deposit is gone; the survivor's stays.
    expect(depositedTreeTags()).toEqual([vwa.tag])
  })

  it('a FOREIGN instance holding the moa id fails our mount LOUD (duplicate package copy)', async () => {
    resetMoaProviderRegistration()
    const ctx = new Context()
    rigs.push(ctx)
    await ctx.plugin(LlmRuntime)
    ctx.provide('settings', fakeSettingsService() as never)

    // A foreign adapter (another copy of the provider) already holds `moa`.
    class ForeignMoaAdapter extends LlmAdapter {
      override providerInfo(provider: string): { id: string; name: string } {
        return { id: provider, name: 'foreign moa' }
      }
      override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
        return Promise.resolve({ provider, id: model, name: model })
      }
    }
    ctx.llm.registerAdapter(['moa'], new ForeignMoaAdapter())

    const scope = createScope(ctx, { preset: 'cc' })
    const treeCtx = scope.ctx.isolate('ccModelRoutes')
    treeCtx.provide('ccModelRoutes', routesOf(ROUTES_CC) as never)
    // A failed mount is LOUD: the cordis fiber reports the registration error
    // on the logger (never swallowed as a silent skip).
    const logged: string[] = []
    const spy = vi.spyOn(ctx.logger, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map((arg) => String((arg as { message?: unknown })?.message ?? arg)).join(' '))
      return ctx.logger
    })
    const fiber = await treeCtx.plugin({
      name: 'cc-moa-provider-cc',
      inject: ['llm', 'settings', 'ccModelRoutes'],
      apply,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    spy.mockRestore()
    expect(logged.join('\n')).toMatch(/already registered/)
    // The failed fiber is not active; the foreign holder is untouched and no
    // module slot was written.
    expect(fiber.state).not.toBe(2)
    expect(moaProviderSlot()).toBeUndefined()
    expect(ctx.llm.listProviders().filter((entry) => entry.id === 'moa')).toHaveLength(1)
    expect(ctx.llm.listProviders().find((entry) => entry.id === 'moa')?.name).toBe('foreign moa')
  })
})
