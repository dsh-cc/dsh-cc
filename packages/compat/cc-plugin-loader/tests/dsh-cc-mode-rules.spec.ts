/**
 * The REAL `packages/plugin/dsh-cc-mode` plugin's rules mounted through
 * `mountCcPlugin` — the "edit-tools-only" rule ships as a shipping plugin
 * asset and must be loaded for any cc-preset session where the plugin is
 * enabled (plan: dsh-cc-mode-edit-tools-rule §4.5).
 *
 * - manifest parses `rules: "rules"` (explicit declaration is required for
 *   cc-flavor plugins: `manifest.ts:67` infers the default dir only for
 *   cursor-flavor);
 * - `mountRules` delivers exactly one rule entry into the rules seam (tally
 *   loaded=1) with `alwaysApply: true` and the expected body substring;
 * - the entry carries NO trigger / triggerOn / repeat / repeatGap fields: the
 *   turn-rules engine is cursor-only (`interaction/turn-rules/src/discovery.ts:61`)
 *   so trigger fields would be dead config on a cc-flavor plugin.
 */
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { mountCcPlugin } from '../src/index.ts'
import type { RuleEntry } from '../src/types.ts'
import type { RulesSeam } from '../src/seams.ts'

/** The real plugin dir, resolved from this test file to the repo root. */
const REAL_PLUGIN_DIR = resolve(import.meta.dirname, '../../../plugin/dsh-cc-mode')

describe('mountCcPlugin on the real dsh-cc-mode plugin: rules component', () => {
  it('delivers one alwaysApply rule entry to the rules seam with no trigger fields', async () => {
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const captured: { name: string; entries: readonly RuleEntry[] }[] = []
    const rulesSeam: RulesSeam = {
      mergePluginRules(pluginName, entries) {
        captured.push({ name: pluginName, entries })
        return () => {}
      },
    }
    const mount = await mountCcPlugin(ctx, {
      root: REAL_PLUGIN_DIR,
      seams: { rules: rulesSeam as never, subagents: { registerProvider: () => () => {}, getProvider: () => undefined } as never },
    })
    try {
      expect(mount.report.name).toBe('dsh-cc-mode')
      const rulesComponents = mount.report.components.filter((component) => component.kind === 'rules')
      expect(rulesComponents.length).toBe(1)
      expect(rulesComponents[0]!.loaded).toBe(1)
      expect(rulesComponents[0]!.skipped).toBe(0)

      expect(captured.length).toBe(1)
      const { name, entries } = captured[0]!
      expect(name).toBe('dsh-cc-mode')
      expect(entries.length).toBe(1)
      const rule = entries[0]!
      expect(rule.alwaysApply).toBe(true)
      expect(rule.body).toContain('Source file modifications must use the dedicated edit tools')
      expect(rule.body).toContain("python3 - <<'EOF'")
      expect(rule.body).toContain('Exception: mechanical renames/deletions')
      expect(rule.description).toContain('Source-editing tool policy')
      // Trigger fields are dead on cc-flavor plugins (see plan §4.5) — they must
      // not be present on the shipped entry.
      expect(rule.path.endsWith('edit-tools-only.mdc')).toBe(true)
      expect((rule as { trigger?: unknown }).trigger).toBeUndefined()
      expect((rule as { triggerOn?: unknown }).triggerOn).toBeUndefined()
      expect((rule as { repeat?: unknown }).repeat).toBeUndefined()
      expect((rule as { repeatGap?: unknown }).repeatGap).toBeUndefined()
    } finally {
      mount.dispose()
    }
  })
})
