/**
 * Slice 2b: the `actor-contract` settings gate in the plugin loader
 * (docs/plans/2026-09-21-subagent-actor-contract-prompts.md §3.1/§3.2).
 *
 * This package duplicates the `@dsh-cc/subagent-task` gate module's SCHEMA and
 * DEFAULTS (KEEP IN SYNC by design — either mount order wins via
 * installSectionSafe's multi-owner semantics) but publishes NO cordis service:
 * the task package owns `ccActorContractGate`; this module only installs the
 * settings section and exposes a local live reader.
 *
 * Design 2026-12-20-web-cc-mode-preset §3: the provider face (`AgentProvider`)
 * that consumed the loader-side patterns at `start` time is REMOVED — plugin
 * agents execute through the Task tool's definition path, whose OWN gate
 * (same namespace) does the spawn-time read. What remains here is the
 * loader-side contract: the section mount, the local reader, and the
 * catalog's raw-definition recording.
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
import { mountCcPlugin } from '../src/index.ts'
import { tempPluginRoot, writeFileAt, makeContext } from './helpers.ts'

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

describe('mountCcPlugin wiring', () => {
  it('the mount returns a live local gate reader (setSource/onChange flips patterns) and records the RAW definition into the catalog', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'plugin.json', JSON.stringify({ name: 'p' }))
      await writeFileAt(
        root,
        'agents/gated.md',
        '---\ndescription: gating test\nmodel: glm-4.7\n---\n'
          + 'INTRO\n\n'
          + '<!-- actor-contract:start -->\nNO-USER-IDENTITY-SENTINEL\n<!-- actor-contract:end -->\n\nAFTER\n',
      )
      const ctx = makeContext()
      const mount = await mountCcPlugin(ctx, {
        root,
        // Presence-only (design §3): the catalog records the definition
        // UNGATED — the spawn-time strip belongs to the Task tool's own gate,
        // read from the same namespace at dispatch.
        seams: { subagents: {} },
      })
      try {
        // No settings provider: the mount's gate keeps the dispatch defaults.
        expect(mount.gate.patterns()).toEqual([...DEFAULT_ACTOR_CONTRACT_MODELS])
        mount.gate.setSource(() => ({ models: ['*'] }))
        mount.gate.onChange()
        expect(mount.gate.patterns()).toEqual(['*'])
        mount.gate.setSource(() => ({ models: [] }))
        mount.gate.onChange()
        expect(mount.gate.patterns()).toEqual([])
        // The catalog definition is the RAW parsed prompt — markers intact;
        // Task's dispatch gate decides what survives.
        const catalog = ctx.get('ccPluginAgents') as { knownIds(): readonly string[]; get(id: string): { systemPrompt: string } | undefined }
        expect([...catalog.knownIds()]).toEqual(['p:gated'])
        expect(catalog.get('p:gated')!.systemPrompt).toContain('NO-USER-IDENTITY-SENTINEL')
        expect(catalog.get('p:gated')!.systemPrompt).toContain('actor-contract:start')
      } finally {
        mount.dispose()
      }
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

