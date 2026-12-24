/**
 * The REAL first-party plugin (`packages/plugin/dsh-cc-agents`) mounted
 * through `mountCcPlugin` — end-to-end pinning of the official
 * critic/executor distribution (plan
 * docs/plans/2026-09-07-official-agents-plugin.md §5.1, updated for design
 * 2026-12-20-web-cc-mode-preset §3 — no providers, catalog records only):
 *
 * - agents record under scoped `dsh-cc-agents:*` ids into the root
 *   `ccPluginAgents` catalog (NO subagent provider is registered anywhere);
 * - the background pin folds for critic only (executor ships none);
 * - the shipped `tools:` lists degrade by host: on a built-in-only host
 *   the named MCP tools drop with warnings and the agents run on the
 *   built-ins alone; on a host mounting those servers the full list
 *   survives verbatim and the sanitize step auto-injects ToolSearch;
 * - the design-review contract stays in the RAW critic persona the catalog
 *   delivers to the Task tool's dispatch gate;
 * - the skills component LOADS (not skipped) and the skill is visible in a
 *   REAL skill registry (`@deepseek-ai/dsh-skill`) with model invocation on.
 */
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import type { AgentDefinition } from '@dsh-cc/claude-code-agents'
import { sanitizeToolFilter } from '../../../subagent/task/src/sanitize-filter.ts'
import { applyActorContract, gateCandidates, DEFAULT_ACTOR_CONTRACT_MODELS } from '@dsh-cc/claude-code-agents'
import { mountCcPlugin } from '../src/index.ts'
import type { CcPluginAgentsService } from '../src/index.ts'

/** The real plugin dir, resolved from this test file to the repo root. */
const REAL_PLUGIN_DIR = resolve(import.meta.dirname, '../../../plugin/dsh-cc-agents')

const BUILTIN_KNOWN_NAMES = new Set([
  // The harness-side names the shipped CC names translate into
  // (@dsh-cc/tools CC_TO_HARNESS_TOOLS) — a minimal built-in-only set.
  'bash', 'read', 'read_image', 'grep', 'glob', 'write', 'edit',
  'job_output', 'job_kill', 'todo_write', 'NotebookEdit',
  // dsh-cc plugin-registered tools (handoff-store, plan
  // docs/plans/2026-09-10-subagent-handoff-store.md): present on any host
  // mounting the cc preset, so the whitelist keeps them.
  'handoff_put', 'handoff_get',
])

/** Mount the real plugin with a presence-only subagents seam double. */
async function mountReal(
  ctx: Context,
  subagents: Record<string, unknown> = {},
): Promise<Awaited<ReturnType<typeof mountCcPlugin>>> {
  // The interface the loader consumes is presence-only (design §3): an empty
  // object passes. Tests that need to assert NO provider resolves for a
  // plugin-agent id pass a getProvider-carrying double themselves.
  return await mountCcPlugin(ctx, { root: REAL_PLUGIN_DIR, seams: { subagents } })
}

/**
 * The catalog-view helper the Task tool consumes verbatim: knownIds + get,
 * with the definitions keyed to their scoped ids and bare agentTypes.
 */
function catalogView(ctx: Context): CcPluginAgentsService {
  return ctx.get('ccPluginAgents') as CcPluginAgentsService
}

describe('mountCcPlugin on the real dsh-cc-agents plugin', () => {
  it('records the shipped agents under scoped dsh-cc-agents ids with NO provider registration (the §3 invariant)', async () => {
    const ctx = new Context()
    const subagents = {
      getProvider: (name: string) => (name === 'spawn' ? { name: 'spawn', continuable: true as const } : undefined),
    }
    const mount = await mountReal(ctx, subagents)
    try {
      expect(mount.report.name).toBe('dsh-cc-agents')
      const agents = mount.report.components.find(c => c.kind === 'agents')
      expect(agents?.loaded).toBe(3)
      expect(agents?.failed).toBe(0)
      // The catalog IS the definition source: every scoped id resolves there.
      const catalog = catalogView(ctx)
      expect([...catalog.knownIds()].sort()).toEqual([
        'dsh-cc-agents:critic',
        'dsh-cc-agents:executor',
        'dsh-cc-agents:marathon',
      ])
      for (const id of catalog.knownIds()) {
        const definition = catalog.get(id)! as AgentDefinition
        // The definition stays bare; only the catalog id is scoped.
        expect(definition.agentType).not.toContain(':')
        expect(definition.systemPrompt.length).toBeGreaterThan(0)
      }
      expect([...catalog.knownIds()].map(id => catalog.get(id)!.agentType).sort()).toEqual(['critic', 'executor', 'marathon'])
      // §3 test (b) — the new invariant: NO subagent provider resolves for any
      // plugin-agent scoped id while the catalog keeps every definition.
      for (const id of ['dsh-cc-agents:critic', 'dsh-cc-agents:executor', 'dsh-cc-agents:marathon']) {
        expect(subagents.getProvider(id)).toBeUndefined()
        expect(catalog.get(id)).toBeDefined()
      }
    } finally {
      mount.dispose()
    }
  })

  it('emits system-prompt/change when the plugin mounts and unmounts (catalog invalidation, design §3)', async () => {
    const ctx = new Context()
    const emissions: string[] = []
    ;(ctx as unknown as { on(event: string, fn: () => void): void }).on('system-prompt/change', () => { emissions.push('change') })
    const mount = await mountReal(ctx)
    // Three fresh records — one emission per recorded definition.
    expect(emissions).toHaveLength(3)
    mount.dispose()
    // The last-owner removals fire once per dropped record, and the drained
    // root slot is cleared.
    expect(emissions).toHaveLength(6)
    expect(ctx.get('ccPluginAgents', false as never)).toBeUndefined()
  })

  it('pins background: true on critic only; executor and marathon carry no pin', async () => {
    const ctx = new Context()
    const mount = await mountReal(ctx)
    try {
      const catalog = catalogView(ctx)
      const byAgent = new Map([...catalog.knownIds()].map(id => [catalog.get(id)!.agentType, catalog.get(id)!] as const))
      expect(byName(byAgent, 'critic').background).toBe(true)
      expect('background' in byName(byAgent, 'executor')).toBe(false)
      expect('background' in byName(byAgent, 'marathon')).toBe(false)
    } finally {
      mount.dispose()
    }
  })

  it('drops the shipped MCP names with warnings on a built-in-only host (graceful degradation)', async () => {
    const ctx = new Context()
    const mount = await mountReal(ctx)
    try {
      const warnings: string[] = []
      const warn = (message: string) => { warnings.push(message) }
      const catalog = catalogView(ctx)
      for (const id of catalog.knownIds()) {
        const definition = catalog.get(id)!
        const raw = definition.toolRestriction
        expect(raw, `${id} ships a tools list`).toBeDefined()
        const mcpNames = raw!.allow!.filter(name => name.startsWith('mcp__'))
        expect(mcpNames.length, `${id} ships MCP tool names`).toBeGreaterThan(0)
        const sanitized = sanitizeToolFilter(raw!, warn, BUILTIN_KNOWN_NAMES)
        // Every MCP name dropped; every built-in survived, order preserved.
        expect(sanitized.allow).toEqual(raw!.allow!.filter(name => !name.startsWith('mcp__')))
      }
      expect(warnings.length).toBeGreaterThan(0)
      expect(warnings.every(message => message.includes('dropping unknown tool name "mcp__'))).toBe(true)
    } finally {
      mount.dispose()
    }
  })

  it('keeps the full shipped list and auto-injects ToolSearch when the named servers are mounted', async () => {
    const ctx = new Context()
    const mount = await mountReal(ctx)
    try {
      const warnings: string[] = []
      const warn = (message: string) => { warnings.push(message) }
      const catalog = catalogView(ctx)
      for (const id of catalog.knownIds()) {
        const raw = catalog.get(id)!.toolRestriction!
        // Every shipped MCP name must be an exact non-wildcard name, so the
        // spawn-time preload seam (subagent/task preload-tools) pre-activates
        // it instead of skipping it as a wildcard form.
        for (const name of raw.allow!.filter(n => n.startsWith('mcp__'))) {
          const rest = name.slice('mcp__'.length)
          expect(rest.includes('__') && !rest.endsWith('__*'), `${name} is an exact MCP name`).toBe(true)
        }
        const equipped = new Set([...BUILTIN_KNOWN_NAMES, ...raw.allow!, 'ToolSearch'])
        const sanitized = sanitizeToolFilter(raw, warn, equipped)
        // Nothing dropped, and ToolSearch is appended for the mid-run reload
        // path once the allow-list holds MCP names.
        expect(sanitized.allow).toEqual([...raw.allow!, 'ToolSearch'])
      }
      expect(warnings).toEqual([])
    } finally {
      mount.dispose()
    }
  })

  it('the catalog critic definition matches what dispatch would gate: the design-review contract survives a non-glm route, glm keeps its whole raw persona', async () => {
    const ctx = new Context()
    const mount = await mountReal(ctx)
    try {
      const critic = catalogView(ctx).get('dsh-cc-agents:critic')!
      // What the Task tool actually does at dispatch: gate the raw catalog
      // persona with the definition's model candidates under the gate's
      // own patterns. The strip/keep rule below is the shared
      // applyActorContract — the load-bearing persona content is pinned RAW
      // here so the catalog definition still ships the contract to a
      // non-gated route.
      const routed = applyActorContract(
        critic.systemPrompt,
        gateCandidates('sonnet', { model: 'claude-sonnet-4-20250514' }),
        DEFAULT_ACTOR_CONTRACT_MODELS,
      )
      // Phrase-presence smoke pin, not a semantic contract check: it fails if
      // the review contract stops reaching non-gated models, and it names the
      // load-bearing clauses (BLOCKED + its version precondition, self-read,
      // anchor rule, malformed-GO rule) so a wholesale rewrite trips it.
      expect(routed).toContain('## Design review mode')
      expect(routed).toContain('GO-WITH-CHANGES')
      expect(routed).toContain('P0|P1|P2')
      expect(routed).toContain('BLOCKED')
      expect(routed).toContain('never review from memory')
      expect(routed).toContain('Read the material yourself')
      expect(routed).toContain('Anchor every finding')
      expect(routed).toContain('Missing specification is a defect')
      // The severity ladder must stay meaningful: the malformed-GO rule is
      // what stops a seat returning GO alongside open P0/P1 findings.
      expect(routed).toContain('A GO with an open P0/P1 finding is a malformed review')
      // ...and the contract must sit OUTSIDE the marked block: content placed
      // inside vanishes for the default routed critic.
      expect(routed).not.toContain('actor-contract:')
    } finally {
      mount.dispose()
    }
  })

  it('the skills component LOADS (not skipped) and the skill is visible in a real registry', async () => {
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const mount = await mountReal(ctx)
    try {
      const skills = mount.report.components.find(c => c.kind === 'skills')
      expect(skills?.loaded).toBe(5)
      expect(skills?.skipped).toBe(0)
      expect(skills?.failed).toBe(0)
      // Real-registry visibility (a tally alone cannot prove it — a duplicate
      // name would register as a silent no-op).
      const listed = await ctx.skills.list()
      expect(listed.map(s => s.name).sort()).toEqual([
        'data-analysis', 'dsh-cc-agents-orchestration', 'formal-design', 'vwa-batch', 'vwa-writing',
      ])
      const loaded = await ctx.skills.get('dsh-cc-agents-orchestration')
      expect(loaded).toBeDefined()
      expect(loaded?.invocation.modelInvocable).toBe(true)
      const dataAnalysis = await ctx.skills.get('data-analysis')
      expect(dataAnalysis).toBeDefined()
      expect(dataAnalysis?.invocation.modelInvocable).toBe(true)
      const writing = await ctx.skills.get('vwa-writing')
      expect(writing).toBeDefined()
      expect(writing?.invocation.modelInvocable).toBe(true)
      expect(writing?.invocation.userInvocable).toBe(true)
      expect(writing?.resourceBase).toEqual({ kind: 'directory', path: resolve(REAL_PLUGIN_DIR, 'skills/vwa-writing') })
      expect(writing?.content).toContain('references/tool-contract.md')
      expect(writing?.content).toContain('scripts/preflight.mjs')
      const formal = await ctx.skills.get('formal-design')
      expect(formal).toMatchObject({
        invocation: { modelInvocable: true, userInvocable: true },
        resourceBase: { kind: 'directory', path: resolve(REAL_PLUGIN_DIR, 'skills/formal-design') },
        path: resolve(REAL_PLUGIN_DIR, 'skills/formal-design/SKILL.md'),
      })
      for (const command of ['preflight', 'check', 'check-evidence']) {
        expect(formal?.content).toContain('${CLAUDE_SKILL_DIR}/scripts/' + command + '.mjs')
      }
      expect(formal?.content).toContain('references/modeling-guide.md')
      expect(formal?.content).toContain('references/review-contract.md')
    } finally {
      mount.dispose()
    }
  })
})

function byName(
  byAgent: Map<string, AgentDefinition>,
  agentType: string,
): AgentDefinition & { background?: boolean } {
  const def = byAgent.get(agentType)
  expect(def, `agent "${agentType}" mounted`).toBeDefined()
  return def as AgentDefinition & { background?: boolean }
}
