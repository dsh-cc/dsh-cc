/**
 * Web default mount of the plugin rules component (design
 * docs/plans/2026-12-20-web-cc-mode-preset.md §5): the `cc-rules-seam` child
 * plugin AND the `cc:plugin-rules` prompt section mount when `pluginRules` is
 * ABSENT — the web wrapper's config (`packages/preset/cc/agent.web.cordis.yml`
 * sets no `pluginRules`). Plugin rules live inside plugin roots, so the
 * rendered section text is workspace-independent: two sessions bound to
 * different cwds render identical rule text. `pluginRules: false` still skips
 * BOTH the child plugin and the section (#502 behavior, preserved for the
 * bundle row that still sets it).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { MockAdapter, textResponse } from '@dsh-cc/agent-loop-mock'
import { apply, type Config } from '../src/index.ts'
import { RULES_SECTION_NAME } from '../src/rulesSeam.ts'

/** Rule body rendered verbatim into the section (alwaysApply entry). */
const RULE_BODY = 'Use two-space indentation in JavaScript files.'

const disposers: (() => Promise<void> | void)[] = []
let tmp: string | undefined

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  if (tmp !== undefined) {
    rmSync(tmp, { recursive: true, force: true })
    tmp = undefined
  }
})

/** Write a plugin declaring `rules/` with one alwaysApply `.mdc` file. */
function writeRulesPlugin(parent: string, name = 'ruled'): string {
  const root = join(parent, name)
  mkdirSync(join(root, 'rules'), { recursive: true })
  writeFileSync(join(root, 'plugin.json'), JSON.stringify({ name, version: '0.1.0', rules: 'rules' }, null, 2))
  writeFileSync(join(root, 'rules', 'style.mdc'), `---\ndescription: House style\nalwaysApply: true\n---\n${RULE_BODY}\n`)
  return root
}

/**
 * Mount the real cc-shell-glue through the real agent-loop test dependencies
 * (same harness shape as rules-seam.spec.ts). The base config mirrors the web
 * wrapper's `cc-shell-glue` row — `pluginRules` is deliberately ABSENT.
 */
async function mountGlue(pluginDirs: string[], config: Partial<Config> = {}): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
  await ctx.plugin({ name: 'cc-shell-glue', apply }, {
    pluginDirs,
    mcpConfigFiles: [],
    foreignRules: false,
    pluginManager: false,
    reservedCommandNames: ['model', 'file'],
    ...config,
  })
  ctx.llm.registerAdapter(['mock'], new MockAdapter([textResponse('done')]))
  disposers.push(() => ctx.fiber.dispose())
  return ctx
}

/** The resolved text of the `cc:plugin-rules` section, or undefined when absent. */
async function rulesSection(ctx: Context, agent?: Agent): Promise<string | undefined> {
  const assembly = await ctx.systemPrompt.assemble(agent === undefined ? {} : { scope: agent })
  return assembly.sections.find(section => section.name === RULES_SECTION_NAME)?.text
}

describe('web default: cc:plugin-rules mounts with pluginRules absent', () => {
  it('the web wrapper leaves pluginRules unset (the absent default under test)', () => {
    const wrapper = readFileSync(join(import.meta.dirname, '../../../preset/cc/agent.web.cordis.yml'), 'utf8')
    const nonComment = wrapper.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n')
    // Guard the premise: the glue row exists and none of its config sets the knob.
    expect(nonComment).toContain('cc-shell-glue')
    expect(nonComment).not.toContain('pluginRules')
  })

  it('mounts the seam AND renders the plugin rules/ markdown into the assembled prompt', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'cc-web-plugin-rules-'))
    const pluginRoot = writeRulesPlugin(tmp)
    const ctx = await mountGlue([pluginRoot])

    // The rules seam child plugin mounted (pluginRules absent → default mount).
    expect(ctx.get('rules')).toBeDefined()

    // The plugin's rules/ file mounted through the loader into the seam.
    const summary = ctx.ccPlugins.list().find(entry => entry.name === 'ruled')
    expect(summary).toBeDefined()
    expect(summary?.components.find(component => component.kind === 'rules')?.loaded).toBe(1)

    // The cc:plugin-rules section renders the plugin's rule markdown.
    const section = await rulesSection(ctx)
    expect(section).toBeDefined()
    expect(section).toContain('Rules from plugin ruled')
    expect(section).toContain(RULE_BODY)
    // ...and the rendered web-style prompt carries that section text.
    const prompt = renderPrompt(await ctx.systemPrompt.assemble({}))
    expect(prompt).toContain('Rules from plugin ruled')
    expect(prompt).toContain(RULE_BODY)
  })

  it('renders identical rule text for sessions bound to different workspaces', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'cc-web-plugin-rules-cwd-'))
    const pluginRoot = writeRulesPlugin(tmp)
    // Two distinct workspace directories; each also carries a cwd-based foreign
    // rule file that must NOT leak into cc:plugin-rules (or the prompt: web
    // sets foreignRules:false).
    const workspaceA = join(tmp, 'workspace-a')
    const workspaceB = join(tmp, 'workspace-b')
    mkdirSync(workspaceA, { recursive: true })
    mkdirSync(workspaceB, { recursive: true })
    writeFileSync(join(workspaceA, '.clinerules'), 'WORKSPACE_A_POISON\n')
    writeFileSync(join(workspaceB, '.windsurfrules'), 'WORKSPACE_B_POISON\n')

    const ctx = await mountGlue([pluginRoot])
    const agentA = (await ctx.agents.create({ sessionId: SessionId('ws-a'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: workspaceA } })).agent
    const agentB = (await ctx.agents.create({ sessionId: SessionId('ws-b'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: workspaceB } })).agent
    // Non-vacuity: the two sessions really do resolve DIFFERENT workspaces.
    const workingDirectory = ctx.get('workingDirectory') as { ensure(agent: Agent): Promise<string> }
    expect(await workingDirectory.ensure(agentA)).toBe(workspaceA)
    expect(await workingDirectory.ensure(agentB)).toBe(workspaceB)

    const sectionA = await rulesSection(ctx, agentA)
    const sectionB = await rulesSection(ctx, agentB)
    expect(sectionA).toBeDefined()
    expect(sectionA).toContain(RULE_BODY)
    // Workspace-independent: identical rendered rule text, no workspace paths
    // and no cwd-discovered foreign rule content.
    expect(sectionB).toBe(sectionA)
    expect(sectionA).not.toContain(workspaceA)
    expect(sectionA).not.toContain(workspaceB)
    expect(sectionA).not.toContain('WORKSPACE_A_POISON')
    expect(sectionA).not.toContain('WORKSPACE_B_POISON')
  })

  it('pluginRules:false skips BOTH the rules seam child plugin and the cc:plugin-rules section', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'cc-web-plugin-rules-off-'))
    const pluginRoot = writeRulesPlugin(tmp)
    const ctx = await mountGlue([pluginRoot], { pluginRules: false })

    // Child plugin skipped: no `rules` seam service.
    expect(ctx.get('rules')).toBeUndefined()
    // Prompt section skipped: no cc:plugin-rules row, no rendered rule text.
    expect(await rulesSection(ctx)).toBeUndefined()
    const prompt = renderPrompt(await ctx.systemPrompt.assemble({}))
    expect(prompt).not.toContain('Rules from plugin ruled')
    expect(prompt).not.toContain(RULE_BODY)
    // The loader force-skipped the rules component with the attributable reason.
    const summary = ctx.ccPlugins.list().find(entry => entry.name === 'ruled')
    const tally = summary?.components.find(component => component.kind === 'rules')
    expect(tally?.loaded).toBe(0)
    expect(tally?.reasons.some(reason => reason.includes('disabledComponents.rules'))).toBe(true)
  })
})
