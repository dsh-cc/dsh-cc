/**
 * The per-agent "Available subagents" system-prompt section.
 *
 * A single global section (mount once on the root context) serves every
 * agent: the text callback receives the assembling agent through
 * `AssembleContext.scope` (the agent loop passes `scope: agent`) and renders
 * that agent's workspace `.claude/agents` definitions. Because `text()` is a
 * synchronous callback it cannot `await` discovery, so the section renders
 * from a snapshot cache that a fire-and-forget `registry.ensure(cwd)` populates
 * in the background. An `system-prompt/assemble` waterfall listener
 * reconciles the placeholder in the same assembly: for a scope whose
 * snapshot has not landed it joins the in-flight discovery (bounded), stores
 * the snapshot, and re-renders the section with the same render function, so
 * the FIRST assembly already carries the real catalog and no later request
 * sees a different prefix; on timeout the placeholder ships — but the
 * placeholder itself is seeded with the bundled agents (they need no fs
 * scan), so the in-package catalog is never missing — and the
 * `system-prompt/change` path lands the full catalog on a later assembly. When a
 * workspace defines no agents of its own (or there is no agent to scope to)
 * the section still lists the bundled agents, or renders an empty string when
 * there is nothing to scope to.
 *
 * @module @dsh-cc/subagent-task/catalog
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { discoverBundledAgents, type AgentDefinition } from '@dsh-cc/claude-code-agents'
import type { AgentRegistry } from './registry.ts'
import { PluginAgentIndex } from './plugin-agents.ts'
import { renderCatalogBudgeted } from './catalog-budget.ts'
import type { SubagentCatalogSettings } from './catalog-budget.ts'
import {
  DEFAULT_SUBAGENT_CATALOG_SETTINGS,
  registerSubagentCatalogSettings,
} from './catalog-settings.ts'
import type { SubagentCatalogSettingsReader } from './catalog-settings.ts'
import { resolveLiveDiscoveryWorkspace, type DiscoveryWorkspaceMode } from './discovery-workspace.ts'

/** Default order slot for the catalog section (tool guidance owns 100–199). */
export const CATALOG_SECTION_ORDER = 110

/** The section's unique name. */
export const CATALOG_SECTION_NAME = 'cc:subagent-catalog'

/**
 * How long the assemble waterfall may wait for a workspace's in-flight
 * discovery before giving up and shipping the placeholder. Bounded so a slow
 * or wedged scan delays the first request by at most this much; the
 * background `system-prompt/change` path remains the fallback.
 */
const READINESS_BUDGET_MS = 500

/**
 * Join `promise`, but reject after `ms` milliseconds either way. The loser
 * keeps running in the background (its eventual rejection is contained); the
 * caller gets a rejection to degrade on.
 */
function withinBudget<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`readiness budget of ${ms}ms expired`)), ms)
  })
  budget.catch(() => {})
  return Promise.race([promise, budget]).finally(() => clearTimeout(timer))
}

/**
 * Extract the assembling agent from an `AssembleContext`. The agent loop
 * assembles with `scope: agent` (a runtime contract; `ScopeKey` is opaque),
 * so the scope IS the agent whenever a session drives the assembly.
 */
function agentFromScope(scope: unknown): Agent | undefined {
  if (typeof scope === 'object' && scope !== null && 'session' in scope) {
    return scope as Agent
  }
  return undefined
}

/** Options threading the web-only discovery-workspace policy into the catalog. */
export interface AgentCatalogOptions {
  /**
   * `discoveryWorkspace: 'live'` (design 2026-12-20-web-cc-mode-preset §5):
   * the per-scope workspace resolution reads the session's committed
   * `workingDirectory` projection (never `header.cwd ?? process.cwd()`), and
   * a scope with NO assigned workspace suppresses the file layer entirely
   * (the section renders bundled + plugin agents only). Absent = today's
   * `cwdOf(agent)` (TUI unchanged).
   */
  readonly discoveryWorkspace?: DiscoveryWorkspaceMode
}

/**
 * Owner of the cached catalog section text. Holds one sorted definition list
 * per workspace root so the synchronous section provider can compose the text,
 * and fills each root's snapshot from a background `registry.ensure`.
 */
export class AgentCatalogSection {
  /** Sorted definitions per workspace root, populated once discovery lands. */
  private readonly snapshot = new Map<string, readonly AgentDefinition[]>()
  /**
   * The in-package bundled definitions. They need no filesystem scan, so the
   * per-root placeholder is seeded with them synchronously: the very first
   * assembly already lists `explore`/`dsh-cc-guide` instead of dropping the
   * whole file layer to nothing until discovery lands. Only the shadowing
   * question (does a user/project agent override a bundled namesake?) waits
   * on the real scan.
   */
  private readonly bundled: readonly AgentDefinition[] = discoverBundledAgents()
  /** Roots whose background discovery has already been kicked off. */
  private readonly seen = new Set<string>()

  /**
   * Create a catalog cache holder bound to a registry.
   * @param ctx - the host context whose `system-prompt` seam and
   *   `system-prompt/change` channel drive refresh.
   * @param registry - the per-workspace definition cache to load from.
   * @param pluginIndex - the live plugin agent view (defaults to a fresh
   *   index over this context).
   * @param settings - the live catalog budget reader (defaults to the design
   *   defaults, so a section constructed without a settings plane renders the
   *   same bytes an empty user section would).
   * @param options - the web-only policy threading (absent = today).
   */
  constructor(
    private readonly ctx: Context,
    private readonly registry: AgentRegistry,
    private readonly pluginIndex: PluginAgentIndex = new PluginAgentIndex(ctx),
    private readonly settings: SubagentCatalogSettingsReader = () => DEFAULT_SUBAGENT_CATALOG_SETTINGS,
    private readonly options: AgentCatalogOptions = {},
  ) {}

  /** Register the catalog section plus its assemble-waterfall reconciliation.
   *
   * The seam is fetched with `ctx.get` rather than the `ctx.systemPrompt`
   * property: cordis strict mode rejects property access for services the
   * plugin never declared via `inject`, and a throw here fails the whole
   * preset mount (every session in the preset dies at creation).
   *
   * The waterfall listener removes the first-assembly placeholder jitter:
   * `systemPrompt.assemble()` runs BEFORE the agent pre-step, so the section
   * text callback cannot await discovery — but the waterfall can. After the
   * base assembly, a scope whose snapshot has not landed yet joins the
   * in-flight `registry.ensure` (bounded by {@linkcode READINESS_BUDGET_MS}),
   * stores the snapshot itself, and re-renders the section with the same
   * render function the section callback uses, so the first assembly already
   * carries the real catalog and request 2 of the first turn keeps its
   * prefix. Timeout or failure keeps the placeholder (the background
   * `system-prompt/change` path still lands it on a later assembly).
   * @returns the exact Cordis effect disposer for the section and listener. */
  start(): () => void {
    const seam = this.ctx.get('systemPrompt') as {
      section(def: { name: string; order: number; text: (context: { scope?: unknown }) => string }): () => void
    } | undefined
    const disposeSection = seam === undefined
      ? () => {}
      : seam.section({
        name: CATALOG_SECTION_NAME,
        order: CATALOG_SECTION_ORDER,
        text: (context: { scope?: unknown }): string => this.render(context.scope),
      })
    const disposeListener = this.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const result = await next()
      const agent = agentFromScope(context.scope)
      if (agent === undefined) return result
      const root = this.rootOf(agent)
      // No assigned workspace (live mode, genuinely absent): nothing to join —
      // the placeholder fall-through already renders the suppressed state.
      if (root === undefined || this.snapshot.has(root)) return result
      try {
        const defs = await withinBudget(this.registry.ensure(root), READINESS_BUDGET_MS)
        this.snapshot.set(
          root,
          [...defs.values()].sort((a, b) => a.agentType.localeCompare(b.agentType)),
        )
      } catch (error) {
        this.ctx.logger.warn(
          `subagent catalog: discovery for ${root} did not land within ${READINESS_BUDGET_MS}ms of the first assembly: ${String(error)}; keeping the placeholder`,
        )
        return result
      }
      return {
        ...result,
        sections: result.sections.map(section => section.name === CATALOG_SECTION_NAME
          ? { ...section, text: this.render(agent) }
          : section),
      }
    })
    // Catalog invalidation (design 2026-12-20-web-cc-mode-preset §3): with no
    // providers registered, the harness's one-shot `subagent/provider-*`
    // events have no producers, and the listener pair is gone. The LOADER
    // emits `system-prompt/change` whenever a `ccPluginAgents` record is
    // added or removed (mount/unmount), which re-assembles the prompt; this
    // section re-reads the live `ccPluginAgents` snapshot on every render,
    // so no provider-lifecycle subscription remains here.
    return () => {
      disposeListener()
      disposeSection()
    }
  }

  /**
   * Resolve the workspace root for one scope. Under `discoveryWorkspace:
   * live'` ONE non-coalescing live workspace (the session's committed
   * working-directory projection) resolves; `undefined` is the genuinely-
   * absent signal (the file layer is suppressed). Absent config:
   * `cwdOf(agent)` — today, byte-for-byte.
   */
  private rootOf(agent: Agent): string | undefined {
    return resolveLiveDiscoveryWorkspace(this.ctx, agent, this.options.discoveryWorkspace === 'live').cwd
  }

  /**
   * Compose the catalog text for the agent behind an assemble scope.
   * Kicks the root's background discovery on first sight; renders from the
   * snapshot until it lands, seeded with the bundled agents so the
   * placeholder is never empty. Returns '' (section drops out) when there is
   * no agent to scope to.
   */
  private render(scope: unknown): string {
    const agent = agentFromScope(scope)
    if (agent === undefined) return ''
    const root = this.rootOf(agent)
    // No assigned workspace (live mode): the file layer is SUPPRESSED — no
    // discovery, no snapshot; the section still renders the bundled seed and
    // the plugin layer (neither is workspace state).
    if (root !== undefined) this.ensureDefs(root)
    // Synchronous live scan, no caching: plugin mounts are effect-scoped and
    // may appear or disappear between renders. SIDE-EFFECT-FREE (plan §9.3):
    // invalidation rides the harness `system-prompt/change` channel (the
    // loader emits there on record add/remove), so render only reads current
    // state.
    const pluginEntries = this.pluginIndex.list()
    const merged = [
      // Before discovery lands the snapshot is absent: render the bundled
      // seed so the placeholder still lists the in-package agents.
      ...(root === undefined ? this.bundled : this.snapshot.get(root) ?? this.bundled),
      ...pluginEntries.map(entry => ({
        // Plugin entries render under their scoped id (`plugin:agent`), with
        // the definition's whenToUse as the guide line.
        agentType: entry.id,
        whenToUse: entry.definition.whenToUse,
      } as AgentDefinition)),
    ].sort((a, b) => a.agentType.localeCompare(b.agentType))
    // The budget settings are read HERE, per render: the ordinary path, the
    // readiness re-render and the `system-prompt/change` re-render all call
    // this method, so a settings write lands on the next assembly of all three.
    return renderCatalog(merged, this.settings())
  }

  /**
   * Kick background discovery for one workspace root exactly once. When it
   * lands, the snapshot is populated and `system-prompt/change` fires so the
   * next assembly renders the catalog. Failures are swallowed: a missing or
   * unreadable agents directory simply leaves the bundled-seeded placeholder
   * in place, and the registry drops rejected scans, so every later assembly
   * re-attempts the join through the waterfall listener.
   * @param root - the workspace root.
   */
  private ensureDefs(root: string): void {
    if (this.seen.has(root)) return
    this.seen.add(root)
    void this.registry.ensure(root).then(
      defs => {
        this.snapshot.set(
          root,
          [...defs.values()].sort((a, b) => a.agentType.localeCompare(b.agentType)),
        )
        this.ctx.emit('system-prompt/change')
      },
      () => {},
    )
  }
}

/**
 * Mount the single global catalog section.
 * @param ctx - the plug context carrying the `systemPrompt` seam.
 * @param registry - the per-workspace definition cache.
 * @param pluginIndex - the live plugin agent view (defaults to a fresh index
 *   over this context).
 * @param options - the web-only policy threading (absent = today).
 * @returns the exact Cordis effect disposer, or undefined when the seam is absent.
 */
export function mountAgentCatalog(
  ctx: Context,
  registry: AgentRegistry,
  pluginIndex?: PluginAgentIndex,
  options: AgentCatalogOptions = {},
): (() => void) | undefined {
  if (ctx.get('systemPrompt') === undefined) return undefined
  // The `cc-subagent-catalog` namespace is registered once here; the reader is
  // re-read on every render, so budget edits apply to the next assembly.
  const settings = registerSubagentCatalogSettings(ctx)
  return new AgentCatalogSection(ctx, registry, pluginIndex, settings, options).start()
}

/**
 * Compose the section text from the sorted definitions. Pure: the same
 * `(defs, settings)` always renders the same bytes, and nothing is cached.
 *
 * The byte budget itself lives in `./catalog-budget.ts` (design § "B.
 * Subagent catalog budget"); this entry point keeps the module's public
 * name and makes the settings parameter optional, so the existing
 * one-argument call form stays source-compatible and means "design
 * defaults" (`truncate: true`, `max-bytes: 8192`, `min-entry-bytes: 40`).
 * @param defs - the sorted definitions to list.
 * @param settings - the live budget settings (defaults when omitted).
 * @returns the rendered catalog, or '' when no definitions are available.
 */
export function renderCatalog(
  defs: readonly AgentDefinition[],
  settings: SubagentCatalogSettings = DEFAULT_SUBAGENT_CATALOG_SETTINGS,
): string {
  return renderCatalogBudgeted(defs, settings)
}