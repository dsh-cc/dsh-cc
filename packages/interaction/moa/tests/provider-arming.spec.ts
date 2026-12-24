/**
 * SELF-ROUTE ladder fixture (§4.10/§6, §8 S2): a ladder with one rung
 * resolving to `moa/<any>` and otherwise valid routes FAILS LOUD at ladder
 * arming (never at catalog build, never left only to the forward-time
 * backstop). The forward-time `MOA_SELF_ROUTE` terminal in the adapter stays
 * as the last line of defense (pinned in tests/provider-adapter.spec.ts).
 */

import { describe, expect, it } from 'vitest'
import type { ResolvedRoute } from '@dsh-cc/model-aliases'
import { DEFAULT_MOA_SETTINGS, type MoaSettings } from '../src/settings.ts'
import { validateArming } from '../src/router.ts'
import { apply, getMoaCore, resetMoaCore } from '../src/index.ts'
import { TIER_ALIASES } from '../src/tiers.ts'
import { createMoaProviderAdapter } from '../src/provider/adapter.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

interface FixtureRoutes {
  resolve(alias: string | undefined): ResolvedRoute | undefined
}

/** The valid System One gauge lane the judge route resolves through. */
const GAUGE: ResolvedRoute = { provider: 'gw', model: 'gw/judge-model', protocol: 'systemone' }

/** Four otherwise-valid distinct tier routes plus the gauge lane. */
function healthyRoutes(): Record<string, ResolvedRoute> {
  return {
    sketch: { provider: 'p', model: 'm1' },
    draft: { provider: 'p', model: 'm2' },
    blueprint: { provider: 'p', model: 'm3' },
    masterplan: { provider: 'p', model: 'm4' },
    gauge: GAUGE,
  }
}

function routesOf(map: Record<string, ResolvedRoute>): FixtureRoutes {
  return { resolve: (alias) => (alias === undefined ? undefined : map[alias]) }
}

const SETTINGS: MoaSettings = { ...DEFAULT_MOA_SETTINGS, enabled: true }

describe('SELF-ROUTE ladder arming rejection (§4.10/§6)', () => {
  it('control: the otherwise valid ladder arms', () => {
    const result = validateArming({ settings: SETTINGS, routes: routesOf(healthyRoutes()) as never })
    expect(result.ok).toBe(true)
    expect(result.ladder).toHaveLength(4)
  })

  it('a rung resolving to moa/<any> fails LOUD at ladder arming', () => {
    const ladder = healthyRoutes()
    ladder.draft = { provider: 'moa', model: 'moa' }
    const result = validateArming({ settings: SETTINGS, routes: routesOf(ladder) as never })
    expect(result.ok).toBe(false)
    expect(result.reason).toContain('MOA_SELF_ROUTE')
    expect(result.reason).toContain('self-route')
    expect(result.reason).toContain('draft')
    expect(result.ladder).toBeUndefined()
    // Any moa/<any> rung is refused, not only the model id 'moa'.
    const other = healthyRoutes()
    other.masterplan = { provider: 'moa', model: 'anything' }
    const second = validateArming({ settings: SETTINGS, routes: routesOf(other) as never })
    expect(second.ok).toBe(false)
    expect(second.reason).toContain('MOA_SELF_ROUTE')
    expect(second.reason).toContain('masterplan')
  })

  it('the arming path warns LOUD once and leaves the feature unarmed (apply-level)', () => {
    resetMoaCore()
    const ladder = healthyRoutes()
    ladder.blueprint = { provider: 'moa', model: 'moa' }
    const warnings: string[] = []
    const services = new Map<string, unknown>([
      ['settings', {
        get: (ns: string) => (ns === 'moa' ? { enabled: true } : undefined),
        register: () => ({ get: () => undefined }),
        describe: () => [],
      }],
      ['ccModelRoutes', routesOf(ladder)],
    ])
    const ctx = {
      on: () => () => true,
      inject: (_names: string[], cb: () => void) => { cb() },
      get: (name: string) => services.get(name),
      logger: { warn: (message: string) => warnings.push(message) },
      effect: () => () => {},
    }
    apply(ctx as never)
    const validation = getMoaCore().armingValidation
    expect(validation?.ok).toBe(false)
    expect(validation?.reason).toContain('MOA_SELF_ROUTE')
    expect(getMoaCore().arming.isArmed()).toBe(false)
    expect(warnings.filter((warning) => warning.includes('MOA_SELF_ROUTE'))).toHaveLength(1)
    expect(warnings.some((warning) => warning.includes('not armed'))).toBe(true)
    resetMoaCore()
  })

  it('never at catalog build: the same ladder answers the catalog without rejecting or recursing', async () => {
    const ladder = healthyRoutes()
    ladder.draft = { provider: 'moa', model: 'moa' }
    const calls: [string, string][] = []
    const adapter = createMoaProviderAdapter({
      readSettings: () => DEFAULT_MOA_SETTINGS,
      routes: () => routesOf(ladder) as never,
      resolveModelInfo: async (provider, model) => {
        calls.push([provider, model])
        return { provider, id: model, name: model }
      },
      stream: (): AsyncIterable<StreamChunk> => (async function* () {
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
      })(),
    })
    // listModels does NOT reject the self-referential rung (catalog build is
    // not the arming gate); it still advertises the route.
    expect(await adapter.listModels('moa')).toHaveLength(1)
    // resolveModel skips the moa rung before any metadata lookup (no recursion).
    const resolved = await adapter.resolveModel('moa', 'moa')
    expect(resolved.provider).toBe('moa')
    expect(resolved.toolUpdate).toBe('in-history')
    expect(calls.some(([provider]) => provider === 'moa')).toBe(false)
    // Every non-self tier alias was consulted (TIER_ALIASES minus draft).
    expect(calls.map(([, model]) => model).sort()).toEqual(
      TIER_ALIASES.filter((alias) => alias !== 'draft').map((alias) => healthyRoutes()[alias]!.model as string).sort(),
    )
  })
})
