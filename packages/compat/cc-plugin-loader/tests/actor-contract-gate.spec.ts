/**
 * Slice 2b: the `actor-contract` settings gate in the plugin loader
 * (docs/plans/2026-09-21-subagent-actor-contract-prompts.md §3.1/§3.2).
 *
 * This package duplicates the `@dsh-cc/subagent-task` gate module's SCHEMA and
 * DEFAULTS (KEEP IN SYNC by design — either mount order wins via
 * installSectionSafe's multi-owner semantics) but publishes NO cordis service:
 * the task package owns `ccActorContractGate`; this module only installs the
 * settings section and exposes a local live reader that `AgentProvider.start`
 * reads at spawn time.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SettingsCascadeProvider } from '@dsh-cc/settings/cascade'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ACTOR_CONTRACT_NAMESPACE,
  DEFAULT_ACTOR_CONTRACT_MODELS,
  actorContractSettingsSchema,
  gateCandidates,
  mountActorContractGate,
} from '../src/actor-contract-gate.ts'
import { mountAgents } from '../src/agents.ts'
import { mountCcPlugin } from '../src/index.ts'
import { tempPluginRoot, writeFileAt, makeContext } from './helpers.ts'
import type { ActorContractGate } from '../src/actor-contract-gate.ts'

/** A marked definition body; the sentinel identifies the gated block content. */
const markedBody = (model: string | null): string => {
  const modelLine = model === null ? '' : `model: ${model}\n`
  return '---\ndescription: test agent\n' + modelLine + '---\n'
    + 'INTRO\n\n'
    + '<!-- actor-contract:start -->\n'
    + '## Actor and evidence contract\n'
    + 'NO-USER-IDENTITY-SENTINEL\n'
    + '<!-- actor-contract:end -->\n\n'
    + 'AFTER\n'
}

/** A capture-only seam whose `fork` backend echoes the delegation request. */
function fakeSeam(): {
  registerProvider: (p: unknown) => () => void
  getProvider: (name: string) => unknown
  startActivation: (spec: Record<string, unknown>) => Promise<unknown>
  specs: Array<Record<string, unknown>>
  providers: Array<{ name: string; start: (r: unknown) => Promise<unknown> }>
} {
  const providers: Array<{ name: string; start: (r: unknown) => Promise<unknown> }> = []
  const specs: Array<Record<string, unknown>> = []
  return {
    providers,
    specs,
    registerProvider: (p) => { providers.push(p as never); return () => {} },
    getProvider: (name) => (name === 'spawn' ? { name: 'spawn' } : undefined),
    // rc.5: the provider routes through startActivation (delivery 'caller');
    // the fake records the spec and returns activation material.
    startActivation: async (spec: Record<string, unknown>) => {
      specs.push(spec)
      return { childId: 'fake-child', messageId: 'fake-m', result: Promise.resolve(), dispose: () => Promise.resolve() }
    },
  }
}

/** The prompt the child receives, read off the fake seam's recorded activation spec (rc.5 flat spec). */
function promptOf(specs: Array<Record<string, unknown>>, index = 0): string {
  return (specs[index]!['prompt'] as readonly { text: string }[])[0]!.text
}

/** Mount one agent over the seam, with the gate patterns threaded live. */
async function mountOne(
  body: string,
  resolveModel?: (model: string | undefined) => { provider?: string; model?: string } | undefined,
  gate?: ActorContractGate,
): Promise<{ start(r: unknown): Promise<unknown>; specs: Array<Record<string, unknown>> }> {
  const { root, dispose } = await tempPluginRoot()
  await writeFileAt(root, 'agents/test.md', body)
  const seam = fakeSeam()
  await mountAgents({
    pluginRoot: root,
    manifest: { name: 'p', agents: [] } as never,
    subagents: { registerProvider: seam.registerProvider, getProvider: seam.getProvider, startActivation: seam.startActivation },
    ...(resolveModel !== undefined ? { resolveModel: resolveModel as never } : {}),
    ...(gate !== undefined ? { gatePatterns: () => gate.patterns() } : {}),
  })
  await dispose()
  return { start: r => seam.providers[0]!.start(r), specs: seam.specs }
}

describe('actor-contract gate reader (loader-local duplicate)', () => {
  it('defaults to ["glm-*"] when no settings provider exists', () => {
    const gate = mountActorContractGate(new Context())
    expect(ACTOR_CONTRACT_NAMESPACE).toBe('actor-contract')
    expect(DEFAULT_ACTOR_CONTRACT_MODELS).toEqual(['glm-*'])
    expect(gate.patterns()).toEqual(['glm-*'])
    // Schema resolves the default for a stored partial section.
    expect(actorContractSettingsSchema()({}) as { models: string[] }).toEqual({ models: ['glm-*'] })
  })

  it('explicit [] closes the gate for glm; ["*"] opens everything', () => {
    const gate = mountActorContractGate(new Context())
    gate.setSource(() => ({ models: [] }))
    gate.onChange()
    expect(gate.patterns()).toEqual([])
    gate.setSource(() => ({ models: ['*'] }))
    gate.onChange()
    expect(gate.patterns()).toEqual(['*'])
  })
})

describe('gate candidate selection (mirror of the task seam)', () => {
  it('undefined model → no candidates (fail closed); no resolution → raw token only; resolved leads, raw joins', () => {
    expect(gateCandidates(undefined, { provider: 'glm', model: 'glm-4.7' })).toEqual([])
    expect(gateCandidates('glm-4.7', undefined)).toEqual(['glm-4.7'])
    expect(gateCandidates('sonnet', { provider: 'glm', model: 'glm-4.7' })).toEqual(['glm-4.7', 'sonnet'])
    expect(gateCandidates('glm-4.7', { model: 'glm-4.7' })).toEqual(['glm-4.7'])
  })
})

describe('AgentProvider.start persona gate', () => {
  it('gate OPEN by default: sonnet resolves to glm-4.7 → block kept, markers gone', async () => {
    const provider = await mountOne(
      markedBody('sonnet'),
      (m) => m === 'sonnet' ? { provider: 'glm', model: 'glm-4.7' } : undefined,
      mountActorContractGate(new Context()),
    )
    await provider.start({})
    const persona = promptOf(provider.specs)
    expect(persona).toContain('NO-USER-IDENTITY-SENTINEL')
    expect(persona).toContain('AFTER')
    expect(persona).not.toContain('actor-contract:')
  })

  it('sonnet resolves to a non-glm model → stripped; unmarked definition byte-identical', async () => {
    const gate = mountActorContractGate(new Context())
    const gated = await mountOne(
      markedBody('sonnet'),
      (m) => m === 'sonnet' ? { model: 'claude-sonnet-4-20250514' } : undefined,
      gate,
    )
    const plain = await mountOne('---\ndescription: p\n---\nPlain.\n', undefined, gate)
    await gated.start({})
    const persona = promptOf(gated.specs)
    expect(persona).not.toContain('NO-USER-IDENTITY-SENTINEL')
    expect(persona).not.toContain('actor-contract:')
    await plain.start({})
    expect(promptOf(plain.specs)).toBe('Plain.')
  })

  it('no resolver + literal glm-4.7 frontmatter → block present (raw-token fallback)', async () => {
    const provider = await mountOne(markedBody('glm-4.7'), undefined, mountActorContractGate(new Context()))
    await provider.start({})
    expect(promptOf(provider.specs)).toContain('NO-USER-IDENTITY-SENTINEL')
  })

  it('model undefined (inherit) → stripped regardless of resolver', async () => {
    const provider = await mountOne(
      markedBody(null),
      () => ({ model: 'glm-4.7' }),
      mountActorContractGate(new Context()),
    )
    await provider.start({})
    const persona = promptOf(provider.specs)
    expect(persona).not.toContain('NO-USER-IDENTITY-SENTINEL')
    expect(persona).not.toContain('actor-contract:')
  })
})

describe('mountCcPlugin wiring', () => {
  it('installs the section and threads the live gate: raw glm-4.7 frontmatter keeps the block by default', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'plugin.json', JSON.stringify({ name: 'p' }))
      await writeFileAt(root, 'agents/gated.md', markedBody('glm-4.7'))
      const ctx = new Context()
      const seam = fakeSeam()
      const mount = await mountCcPlugin(ctx, {
        root,
        seams: {
          subagents: {
            registerProvider: seam.registerProvider,
            getProvider: seam.getProvider,
            startActivation: seam.startActivation,
          },
        },
      })
      expect(seam.providers).toHaveLength(1)
      await seam.providers[0]!.start({})
      expect(promptOf(seam.specs)).toContain('NO-USER-IDENTITY-SENTINEL')
      mount.dispose()
    } finally {
      await dispose()
    }
  })

  it('live pattern flip via the gate hooks (setSource/onChange): closed before, ["*"] open after', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'plugin.json', JSON.stringify({ name: 'p' }))
      await writeFileAt(root, 'agents/gated.md', markedBody('sonnet'))
      const ctx = new Context()
      const seam = fakeSeam()
      const mount = await mountCcPlugin(ctx, {
        root,
        seams: {
          subagents: {
            registerProvider: seam.registerProvider,
            getProvider: seam.getProvider,
            startActivation: seam.startActivation,
          },
        },
      })
      await seam.providers[0]!.start({})
      expect(promptOf(seam.specs)).not.toContain('NO-USER-IDENTITY-SENTINEL')
      // Hot-reload path without a full settings provider, per the Slice-2a
      // test precedent: drive the gate hooks directly.
      mount.gate.setSource(() => ({ models: ['*'] }))
      mount.gate.onChange()
      await seam.providers[0]!.start({})
      expect(promptOf(seam.specs, 1)).toContain('NO-USER-IDENTITY-SENTINEL')
      mount.dispose()
    } finally {
      await dispose()
    }
  })
})

/**
 * Trusted-reader branch of the gate (design 2026-12-20-web-cc-plugin-layer §
 * Trust boundary 4 and verification plan item 4): with `discoveryScope: 'user'`
 * the gate reads `trustedSection('actor-contract')` (or the fixed trusted
 * defaults) and installs NO settings section; the regular merged reader stays
 * for scope-free (TUI) mounts.
 */
describe('mountActorContractGate discoveryScope (web plugin layer)', () => {
  async function bootCascadeWithLayers(docs: { user?: unknown; project?: unknown }): Promise<{ ctx: Context; provider: SettingsCascadeProvider; dispose(): Promise<void> }> {
    const dir = await mkdtemp(join(tmpdir(), 'actor-gate-cascade-'))
    const write = async (name: string, doc: unknown): Promise<string> => {
      const path = join(dir, name)
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, JSON.stringify(doc ?? {}))
      return path
    }
    const missing = (name: string) => join(dir, `missing-${name}.json`)
    const ctx = makeContext()
    const fiber = ctx.plugin(SettingsCascadeProvider, {
      projectDir: dir,
      dshHome: dir,
      userSettingsPath: docs.user === undefined ? missing('user') : await write('user.json', docs.user),
      projectSettingsPath: docs.project === undefined ? missing('project') : await write('project.json', docs.project),
      localSettingsPath: missing('local'),
      flagSettingsPath: missing('flag'),
      flagSettingsInline: null,
      policy: { remoteSettings: {}, systemPath: missing('policy-system'), userPath: missing('policy-user') },
      watch: { stabilityThresholdMs: 10000, pollIntervalMs: 10000 },
    })
    await fiber
    return {
      ctx,
      provider: ctx.get('settings') as SettingsCascadeProvider,
      dispose: async () => {
        await fiber.dispose()
        await rm(dir, { recursive: true, force: true })
      },
    }
  }

  it("scope 'user': conflicting launch-project patterns lose to the trusted user value; no section is installed", async () => {
    const { ctx, provider, dispose } = await bootCascadeWithLayers({
      user: { 'actor-contract': { models: ['user-model-*'] } },
      project: { 'actor-contract': { models: ['project-poison-*'] } },
    })
    try {
      const gate = mountActorContractGate(ctx, { discoveryScope: 'user' })
      await new Promise(resolvePromise => setTimeout(resolvePromise, 10))
      expect(gate.patterns()).toEqual(['user-model-*'])
      // The web lane promise: no actor-contract namespace appears at all.
      expect(provider.describe().some(entry => entry.ns === ACTOR_CONTRACT_NAMESPACE)).toBe(false)
    } finally {
      await dispose()
    }
  })

  it("scope 'user' falls back to the fixed trusted defaults when no trusted layer carries the key", async () => {
    const { ctx, provider, dispose } = await bootCascadeWithLayers({
      user: {},
      project: { 'actor-contract': { models: ['project-poison-*'] } },
    })
    try {
      const gate = mountActorContractGate(ctx, { discoveryScope: 'user' })
      await new Promise(resolvePromise => setTimeout(resolvePromise, 10))
      expect(gate.patterns()).toEqual(DEFAULT_ACTOR_CONTRACT_MODELS)
      expect(provider.describe().some(entry => entry.ns === ACTOR_CONTRACT_NAMESPACE)).toBe(false)
    } finally {
      await dispose()
    }
  })

  it("scope 'user' on a provider without a trusted reader resolves the fixed defaults", async () => {
    const ctx = makeContext()
    const gate = mountActorContractGate(ctx, { discoveryScope: 'user' })
    await new Promise(resolvePromise => setTimeout(resolvePromise, 10))
    expect(gate.patterns()).toEqual(DEFAULT_ACTOR_CONTRACT_MODELS)
  })

  it('TUI control: the regular merged reader still sees the launch-project value', async () => {
    const { ctx, provider, dispose } = await bootCascadeWithLayers({
      user: { 'actor-contract': { models: ['user-model-*'] } },
      project: { 'actor-contract': { models: ['project-poison-*'] } },
    })
    try {
      const gate = mountActorContractGate(ctx)
      await new Promise(resolvePromise => setTimeout(resolvePromise, 20))
      // The merged cascade resolves project over user (read-side layer merge).
      expect(gate.patterns()).toEqual(['project-poison-*'])
      // ...and on the TUI lane the namespace IS installed.
      expect(provider.describe().some(entry => entry.ns === ACTOR_CONTRACT_NAMESPACE)).toBe(true)
    } finally {
      await dispose()
    }
  })
})
