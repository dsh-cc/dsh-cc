/**
 * Model/effort frontmatter on plugin agents (design
 * 2026-12-20-web-cc-mode-preset §3).
 *
 * The previous suite pinned `AgentProvider`'s spawn-time `resolveModel`
 * trampoline and `def.effort` fold; the provider is REMOVED, so the loader's
 * remaining obligation is exactly one: the parsed definition lands in the
 * `ccPluginAgents` catalog carrying `model`/`effort` VERBATIM, for the Task
 * tool's dispatch fold to consume. The spawn-time fold itself (alias routes,
 * route-effort precedence, inherit elision) is owned — and covered — by the
 * Task tool (`packages/subagent/task/tests/tool.spec.ts`: "stamps the
 * alias-resolved reasoningEffort onto agentOptions", "inherit still omits
 * agentOptions entirely", "def.effort spawn fold").
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { parsePluginManifest } from '../src/manifest.ts'
import { mountAgents } from '../src/agents.ts'
import { tempPluginRoot, writeFileAt } from './helpers.ts'

/** The live catalog view a mount publishes on this context. */
function catalog(ctx: Context): { get(id: string): Record<string, unknown> | undefined } {
  return ctx.get('ccPluginAgents') as never
}

describe('plugin-agent model/effort frontmatter reaches the catalog verbatim', () => {
  it('model + effort from frontmatter are recorded unchanged on the catalog definition', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/pro.md', '---\ndescription: pro\nmodel: glm-4.7\neffort: high\n---\nYou are the pro.')
      const ctx = new Context()
      await mountAgents({ ctx, pluginRoot: root, manifest: parsePluginManifest({ name: 'p' }, 'p'), namespacePrefix: 'p', subagents: {} })
      const definition = catalog(ctx).get('p:pro')!
      expect(definition!['model']).toBe('glm-4.7')
      expect(definition!['effort']).toBe('high')
    } finally {
      await dispose()
    }
  })

  it('a model-less definition carries no model key (inherit reads as absent at dispatch)', async () => {
    const { root, dispose } = await tempPluginRoot()
    try {
      await writeFileAt(root, 'agents/plain.md', '---\ndescription: plain\n---\nYou are plain.')
      const ctx = new Context()
      await mountAgents({ ctx, pluginRoot: root, manifest: parsePluginManifest({ name: 'p' }, 'p'), namespacePrefix: 'p', subagents: {} })
      const definition = catalog(ctx).get('p:plain')!
      expect('model' in definition!).toBe(false)
      expect('effort' in definition!).toBe(false)
    } finally {
      await dispose()
    }
  })
})
