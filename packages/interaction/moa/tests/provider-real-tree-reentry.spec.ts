/**
 * Provider registration on a real cordis scope: same-tree re-entry skips
 * (identity match) — the tree owns ONE adapter instance, ONE registration
 * and ONE deposited deps resolver for the lifetime of its context.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { ModelRoutes } from '@dsh-cc/model-aliases'
import {
  apply,
  depositedTreeTags,
  moaProviderSlot,
  resetMoaProviderRegistration,
  treeTagOf,
} from '../src/provider/registration.ts'

const ROUTES = {
  sketch: { provider: 'p1', model: 'sketch' },
  draft: { provider: 'p1', model: 'draft' },
  blueprint: { provider: 'p1', model: 'blueprint' },
  masterplan: { provider: 'p1', model: 'masterplan' },
}

function routesOf(): ModelRoutes {
  return { resolve: (alias?: string) => (alias === undefined ? undefined : ROUTES[alias as keyof typeof ROUTES]) } as unknown as ModelRoutes
}

/** The settings-ns contract double (the moa namespace absent ⇒ ship defaults). */
function fakeSettingsService(): unknown {
  return { get: () => undefined, register: () => ({ get: () => undefined }), describe: () => [] }
}

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  resetMoaProviderRegistration()
})

describe('provider registration real-tree re-entry (§4.12)', () => {
  it('applying twice on the same tree context keeps one adapter, one registration and one deposit', async () => {
    resetMoaProviderRegistration()
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LlmRuntime)
    ctx.provide('settings', fakeSettingsService() as never)
    const scope = createScope(ctx, { preset: 'cc' })
    const treeCtx = scope.ctx.isolate('ccModelRoutes')
    treeCtx.provide('ccModelRoutes', routesOf() as never)

    apply(treeCtx)
    const first = moaProviderSlot()
    expect(first).toBeDefined()
    expect(ctx.llm.listProviders().filter((entry) => entry.id === 'moa')).toHaveLength(1)

    // Same tree context again: the identity-matched re-entry is a no-op.
    apply(treeCtx)
    const second = moaProviderSlot()
    expect(second?.adapterInstance).toBe(first?.adapterInstance)
    expect(second?.ownerTreeTag).toBe(first?.ownerTreeTag)
    expect(second?.ownerTreeTag).toBe(treeTagOf(treeCtx))
    expect(depositedTreeTags()).toEqual([treeTagOf(treeCtx)])
  })
})
