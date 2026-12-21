/**
 * disabledComponents forced skips (design 2026-12-20-web-cc-plugin-layer §
 * disabledComponents and § Component fixes 4/§ Trust boundary 4):
 *
 * - the four flags (mcp/hooks/subagents/rules) force tally-skips with the
 *   explicit `disabledComponents.<knob>` reason BEFORE seam probing — a live
 *   sentinel seam must record ZERO registrations;
 * - with subagents disabled the actor-contract gate is NOT installed at all
 *   (`mount.gate` is a plain default gate; no `actor-contract` namespace
 *   reaches the settings provider);
 * - manifest declarations of disabled components are not validated — a
 *   usable skill plus an unsupported-shape disabled declaration still mounts.
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SettingsProvider } from '@dsh-cc/settings'
import { mountCcPlugin } from '../src/index.ts'
import { parsePluginManifest } from '../src/manifest.ts'
import { DEFAULT_ACTOR_CONTRACT_MODELS } from '../src/actor-contract-gate.ts'
import { tempPluginRoot, writeFileAt, writeSkill, makeContext } from './helpers.ts'

/** Live recording seams (sentinels: every registration must stay at zero). */
function sentinelSeams(): {
  live: Record<'mcp' | 'hooks' | 'rules' | 'subagents', unknown[]>
  seams: Record<'mcp' | 'hooks' | 'rules' | 'subagents', unknown>
} {
  const live: Record<'mcp' | 'hooks' | 'rules' | 'subagents', unknown[]> = { mcp: [], hooks: [], rules: [], subagents: [] }
  const record = (kind: keyof typeof live) => (...args: unknown[]) => {
    live[kind].push(args)
    return () => {}
  }
  return {
    live,
    seams: {
      mcp: { registerServer: record('mcp') },
      hooks: { mergePluginHooks: record('hooks') },
      rules: { mergePluginRules: record('rules') },
      subagents: { registerProvider: record('subagents'), getProvider: () => undefined },
    },
  }
}

async function featurePluginRoot(): Promise<{ root: string; dispose: () => Promise<void> }> {
  const root = await tempPluginRoot()
  try {
    await writeFileAt(root.root, 'plugin.json', JSON.stringify({
      name: 'feature-plugin',
      commands: { hello: { description: 'hi', content: 'body' } },
      settings: { agent: 'x' },
      hooks: { SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo hi' }] }] },
      mcpServers: { srv: { command: 'echo-mcp' } },
      agents: ['agents'],
    }))
    await writeFileAt(root.root, 'agents/helper.md', '---\ndescription: helper\n---\npersona\n')
    await writeSkill(root.root, 'mode-skill', { name: 'mode-skill', description: 'mode' })
    return root
  } catch (error) {
    await root.dispose()
    throw error
  }
}

/** The settings tally key for one component kind, or undefined. */
function byKind(report: { components: readonly { kind: string; skipped: number; loaded: number; reasons: readonly string[] }[] }, kind: string) {
  return report.components.find(component => component.kind === kind)
}

class MemorySettings extends SettingsProvider {
  readonly writable = false
  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve({})
  }
  protected persist(): Promise<void> {
    return Promise.resolve()
  }
}

describe('disabledComponents forced skips', () => {
  it('all four flags force tally-skips with explicit disabled reasons; sentinel seams record zero registrations', async () => {
    const { root, dispose } = await featurePluginRoot()
    try {
      const sentinels = sentinelSeams()
      const ctx = makeContext()
      const mount = await mountCcPlugin(ctx, {
        root,
        seams: {
          // live seams for every disabled component: the skip must not rely on absence
          ...(sentinels.seams as never),
          settings: { set: () => () => {} },
          skills: { register: (d: unknown) => () => {} },
          commands: { register: () => () => {} } as never,
        },
        disabledComponents: { mcp: true, hooks: true, subagents: true, rules: true },
      })
      const report = mount.report
      for (const [kind, knob] of [['mcpServers', 'mcp'], ['hooks', 'hooks'], ['agents', 'subagents']] as const) {
        const component = byKind(report, kind)
        expect(component?.loaded).toBe(0)
        expect(component?.skipped).toBe(1)
        expect(component?.reasons.some(reason => reason.includes(`disabledComponents.${knob}`))).toBe(true)
      }
      // Enabled components still mount through the same path.
      expect(byKind(report, 'skills')?.loaded).toBe(1)
      expect(byKind(report, 'commands')?.loaded).toBe(1)
      expect(byKind(report, 'settings')?.loaded).toBe(1)
      // Sentinel proof: despite declarations being on disk, zero registrations.
      expect(sentinels.live.mcp).toEqual([])
      expect(sentinels.live.hooks).toEqual([])
      expect(sentinels.live.rules).toEqual([])
      expect(sentinels.live.subagents).toEqual([])
    } finally {
      await dispose()
    }
  })

  it('rules-declaring manifests tally the disabled rules skip (undeclared keeps the zero-change shape)', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'plugin.json', JSON.stringify({
        name: 'cursor-plugin',
        commands: { hello: { description: 'hi', content: 'body' } },
        rules: ['rules'],
      }))
      await writeFileAt(root, 'rules/r1.mdc', '---\ndescription: r1\nalwaysApply: true\n---\nrule body\n')
      const ctx = makeContext()
      const mount = await mountCcPlugin(ctx, {
        root,
        nameHint: 'cursor-plugin',
        seams: { commands: { register: () => () => {} } as never, rules: { mergePluginRules: () => () => {} } as never },
        disabledComponents: { rules: true },
      })
      const rules = byKind(mount.report, 'rules')
      expect(rules?.skipped).toBe(1)
      expect(rules?.reasons.some(reason => reason.includes('disabledComponents.rules'))).toBe(true)
      // Undeclared rules + disabled flag: no rules component at all (unchanged shape).
      const { root: plainRoot, dispose: disposePlain } = await tempPluginRoot()
      try {
        await writeFileAt(plainRoot, 'plugin.json', JSON.stringify({ name: 'plain', commands: { hi: { content: 'b' } } }))
        const plain = await mountCcPlugin(makeContext(), {
          root: plainRoot,
          seams: { commands: { register: () => () => {} } as never },
          disabledComponents: { rules: true },
        })
        expect(byKind(plain.report, 'rules')).toBeUndefined()
      } finally {
        await disposePlain()
      }
    } finally {
      await dispose()
    }
  })

  it('subagents disabled: no actor-contract namespace is installed and the plain default gate survives', async () => {
    const { root, dispose } = await featurePluginRoot()
    try {
      const ctx = makeContext()
      await ctx.plugin(MemorySettings)
      const mount = await mountCcPlugin(ctx, {
        root,
        seams: { skills: { register: (d: unknown) => () => {} }, commands: { register: () => () => {} } as never },
        disabledComponents: { subagents: true },
      })
      expect(mount.gate.patterns()).toEqual(DEFAULT_ACTOR_CONTRACT_MODELS)
      // The settings provider holds no actor-contract namespace from this mount.
      await new Promise(resolvePromise => setTimeout(resolvePromise, 0))
      const settings = ctx.get('settings')!
      expect(settings.describe().some(entry => entry.ns === 'actor-contract')).toBe(false)
    } finally {
      await dispose()
    }
  })

  it('a malformed disabled declaration is tolerated; valid enabled components still mount', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'plugin.json', JSON.stringify({
        name: 'mixed-plugin',
        skills: [],
        // Unsupported shape for a DISABLED component: numeric, not a path list.
        agents: 42,
        hooks: 42,
        mcpServers: 42,
      }))
      await writeSkill(root, 'usable-skill', { name: 'usable-skill', description: 'still loads' })
      const manifest = parsePluginManifest(
        JSON.parse(JSON.stringify({ name: 'mixed-plugin', skills: [], agents: 42, hooks: 42, mcpServers: 42 })),
        'mixed-plugin',
        { disabledComponents: { subagents: true, hooks: true, mcp: true } },
      )
      expect(manifest.agents).toEqual([])
      expect(manifest.mcpServers).toEqual({})
      expect(manifest.warnings.some(warning => warning.includes('agents') && warning.includes('ignored'))).toBe(true)
      const ctx = makeContext()
      const mount = await mountCcPlugin(ctx, {
        root,
        seams: { skills: { register: (d: unknown) => () => {} }, commands: { register: () => () => {} } as never },
        disabledComponents: { subagents: true, hooks: true, mcp: true },
      })
      expect(byKind(mount.report, 'skills')?.loaded).toBe(1)
      expect(byKind(mount.report, 'agents')?.reasons.some(reason => reason.includes('disabledComponents.subagents'))).toBe(true)
    } finally {
      await dispose()
    }
  })

  it('a malformed ENABLED declaration still fails the manifest (control)', () => {
    expect(() => parsePluginManifest({ name: 'strict-plugin', agents: 42 }, 'strict-plugin'))
      .toThrow(/agents/)
  })
})
