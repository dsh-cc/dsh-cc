/**
 * Mount a Claude Code plugin's sub-agent definitions.
 *
 * Loads `AgentDefinition`s from the plugin's standard `agents/` directory and
 * any inline manifest `agents` paths via the claude-code-agents loader, then
 * registers each as a named subagent provider. The provider's `start` routes
 * the delegation through the spawn backend's `startActivation`
 * (`delivery: 'caller'`), overlaying the agent's gated system prompt and
 * model; tool restriction no longer rides the request (the composition seam
 * applies it). Registration is effect-scoped so unmounting the plugin removes
 * every agent.
 *
 * @module
 */

import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { loadAgentsDir, applyActorContract } from '@dsh-cc/claude-code-agents'
import type { AgentDefinition } from '@dsh-cc/claude-code-agents'
import { resolveSpawnEffort, toAgentOptions } from '@dsh-cc/model-aliases'
import { gateCandidates, DEFAULT_ACTOR_CONTRACT_MODELS } from './actor-contract-gate.ts'
import type { CcPluginManifest } from './types.ts'
import { ComponentTally } from './seams.ts'
import { globPathKind } from './manifest.ts'

/**
 * Resolve a frontmatter `model` into a dsh `{provider, model, reasoningEffort?}`
 * route at spawn time. Returns `undefined` meaning "no override" (the child
 * inherits the parent's route). When the function is absent, providers keep the
 * historical byte-identical behavior of overlaying the literal model id. The
 * optional fields admit explicit `undefined` (per-field inheritance), matching
 * the `ResolvedRoute` shape from `@dsh-cc/model-aliases`.
 */
export type ResolveModel = (model: string | undefined) => {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly reasoningEffort?: string | undefined
} | undefined

/** The subagent seam: a named-provider registry with the activation entry. */
export interface SubagentsSeam {
  /**
   * Register a named execution provider.
   * @param provider - the provider to register.
   * @returns the exact disposer that removes the provider.
   */
  registerProvider(provider: unknown): () => void
  /** Look up a provider by name, for backend resolution at `start`. */
  getProvider(name: string): unknown | undefined
  /** Establish a managed child (rc.5 flat spec); the plugin provider's execution path. */
  startActivation(spec: {
    provider: string
    label: string
    signal: AbortSignal
    delivery: 'parent' | 'caller'
  } & Record<string, unknown>): Promise<{
    childId: string
    result: Promise<unknown>
    dispose(): Promise<void>
  }>
}

/**
 * Brand key stamped on every `AgentProvider` this loader creates. The task
 * package's `PluginAgentIndex` requires it (besides the structural checks)
 * so a foreign provider cannot be adopted as a plugin agent.
 */
export const PLUGIN_AGENT_PROVIDER_BRAND: unique symbol = Symbol.for('dsh-cc.plugin-agent-provider')

/** Whether a value was created by this loader as a plugin agent provider. */
export function isPluginAgentProvider(value: unknown): boolean {
  return typeof value === 'object' && value !== null
    && (value as Record<symbol, unknown>)[PLUGIN_AGENT_PROVIDER_BRAND] === true
}

/** The manager-facing start contract a CC agent provider satisfies (called on the external routing of `startActivation` for the scoped plugin provider). */
export interface SubagentBackend {
  /** Start a one-shot child run against a delegation request. */
  start(request: unknown): Promise<unknown>
}

/** A thin forwarder provider: overlays an AgentDefinition and routes through the spawn backend's activation. Exported for the cc-shell bundle's base-agent glue. */
export class AgentProvider implements SubagentBackend {
  /** Loader brand (see `PLUGIN_AGENT_PROVIDER_BRAND`); read via `isPluginAgentProvider`. */
  readonly [PLUGIN_AGENT_PROVIDER_BRAND] = true

  private readonly backendName = 'spawn'

  constructor(
    private readonly agentDefinition: AgentDefinition,
    private readonly subagents: SubagentsSeam,
    private readonly resolveModel?: ResolveModel,
    private readonly registeredName?: string,
    private readonly gatePatterns?: () => readonly string[],
  ) {}

  /** Register-time provider name; `start` forwards to the backend. */
  get name(): string {
    return this.registeredName ?? this.agentDefinition.agentType
  }

  /** The agent definition this provider overlays — unchanged, bare `agentType`. */
  get definition(): AgentDefinition {
    return this.agentDefinition
  }

  /** The start-time features this agent forwards (rc.5 capability vocabulary: toolFilter/persona are gone; the composition seam owns them). */
  get capabilities(): { agentOptions: boolean; agentPreset: boolean; outputSchema: boolean; depthLimit: boolean } {
    return {
      agentOptions: true,
      agentPreset: false,
      outputSchema: false,
      depthLimit: false,
    }
  }

  /** Whether the child sees the parent's completed-turn prefix (spawn: fresh child). */
  get inheritsParentContext(): boolean {
    return false
  }

  /**
   * Delegate a delegation request to the resolved backend, overlaying the
   * agent's system prompt, model, and tool restriction.
   * @param request - the delegating request forwarded from the seam.
   * @returns the backend's run handle.
   * @throws when no backend is resolvable (execution depends on the host).
   */
  async start(request: unknown): Promise<unknown> {
    // rc.5: the fork backend's `start` is gone; plugin agents execute through
    // the spawn provider's activation (delivery 'caller'). The refusal stays
    // when no spawn backend is resolvable.
    if (this.subagents.getProvider(this.backendName) === undefined) {
      throw new Error(`cc-plugin-loader: no "${this.backendName}" subagent backend is registered to run agent "${this.agentDefinition.agentType}"`)
    }
    const delegation = request as Record<string, unknown>
    const modelOverride = this.resolveModelOverride()
    // Actor-contract gate (§3.1): strip/keep the marked block per the
    // configured model patterns, read live at spawn time. Inherit model →
    // no candidates → fail-closed strip. Candidates reuse the same model
    // resolution the agentOptions overlay uses: resolved route id leads, the
    // raw frontmatter token is the sole candidate when no route resolves.
    const gatedPrompt = applyActorContract(
      this.agentDefinition.systemPrompt,
      gateCandidates(this.agentDefinition.model, modelOverride),
      this.gatePatterns?.() ?? DEFAULT_ACTOR_CONTRACT_MODELS,
    )
    // label/signal live at the activation-spec level; toolFilter/persona are
    // gone from the request (the composition seam applies them). `rest` can
    // never carry label/signal (destructured out above) — rc.5 flat spec.
    const { label, signal, ...rest } = delegation
    const activation = await this.subagents.startActivation({
      provider: this.backendName,
      label: typeof label === 'string' ? label : this.name,
      ...rest,
      prompt: [{ type: 'text', text: gatedPrompt }],
      ...(modelOverride !== undefined
        ? { agentOptions: { ...delegation['agentOptions'] as object, ...modelOverride } }
        : {}),
      signal: signal as AbortSignal,
      delivery: 'caller',
    })
    return {
      id: activation.childId,
      result: activation.result,
      dispose: () => activation.dispose(),
    }
  }

  /**
   * Compute the `agentOptions` model override for one spawn.
   *
   * With no resolver injected this is byte-identical to the historical
   * behaviour: overlay the literal frontmatter `model` id. With a resolver
   * injected, the resolver's return is honored directly — a route overlays its
   * defined fields (per-field inheritance preserved by dropping `undefined`),
   * and `undefined` means "no override", so `inherit`/unconfigured-builtin
   * resolve to inheriting the parent route rather than re-overlaying the
   * literal model.
   * @returns the model/provider override, or `undefined` for no override.
   */
  private resolveModelOverride(): Record<string, string> | undefined {
    const model = this.agentDefinition.model
    const resolver = this.resolveModel
    // Precedence: resolver-resolved effort ($level suffix / alias target) wins
    // over frontmatter def.effort (resolveSpawnEffort, shared with task tool).
    const route = resolver === undefined || model === undefined ? undefined : resolver(model)
    const effort = resolveSpawnEffort(route, this.agentDefinition.effort)
    const override = resolver === undefined ? (model !== undefined ? { model } : undefined) : toAgentOptions(route)
    return effort === undefined ? override : { ...override, reasoningEffort: effort }
  }
}

/** Agents live under this directory in a plugin root, when present. */
export const STANDARD_AGENTS_DIR = 'agents'

/**
 * Build a scoped seam-registration name for one agent type.
 *
 * The prefix is sanitized (colons and whitespace stripped so it never carries
 * its own separator); the result is ALWAYS `` `${prefix}:${agentType}` `` —
 * there is no verbatim rule. An `agentType` that already contains a `:` is
 * rejected by `mountAgents` before this function is reached, so it can never
 * escape the plugin namespace.
 * @param prefix - the plugin manifest-name prefix.
 * @param agentType - the bare agent type.
 * @returns `` `${prefix}:${agentType}` ``.
 */
export function scopedType(prefix: string, agentType: string): string {
  const clean = prefix.replace(/[:\s]/g, '')
  return `${clean}:${agentType}`
}

/**
 * The root-realm `ccPluginAgents` service face (design §3.4.1, harness rc.5
 * removed the subagents service's provider enumeration): the authoritative
 * snapshot of the scoped (`plugin:agent`) ids this loader has registered,
 * written inside `mountAgents` at registration time. The task package's
 * `PluginAgentIndex` reads it lazily on every call; the harness's one-shot,
 * no-replay `subagent/provider-added` events then only invalidate the catalog.
 */
export interface CcPluginAgentsService {
  /** The currently registered scoped plugin-agent ids. */
  knownIds(): readonly string[]
  /** The agent definition registered under one scoped id. */
  get(id: string): AgentDefinition | undefined
}

/**
 * The mutable registry behind the root publication. One instance per root
 * context, adopted by every later `mountAgents` call (entries from concurrent
 * plugin mounts coexist; each mount removes its own entries on unload).
 */
class CcPluginAgentsRegistry implements CcPluginAgentsService {
  private readonly entries = new Map<string, AgentDefinition>()

  knownIds(): readonly string[] {
    return [...this.entries.keys()]
  }

  get(id: string): AgentDefinition | undefined {
    return this.entries.get(id)
  }

  /** Record one registered scoped id (registration time, mountAgents only). */
  record(id: string, definition: AgentDefinition): void {
    this.entries.set(id, definition)
  }

  /** Drop one entry (the provider's own disposer rides along). */
  remove(id: string): void {
    this.entries.delete(id)
  }

  /** Live entry count (slot-clear-on-empty check). */
  get size(): number {
    return this.entries.size
  }
}

/**
 * Provide-or-adopt the root-realm `ccPluginAgents` registry, following the
 * CcPluginsService publication idiom (`bundle/cc-shell/src/ccPlugins.ts`):
 * first publication `root.provide`s; a reclaim after an unload cleared the
 * slot (or a stale sibling slot) takes the publication back via `root.set`
 * with the SAME registry, so every mount writes into one shared snapshot.
 * @param ctx - any context on the tree; publication always targets its root.
 * @returns the shared live registry.
 */
function publishCcPluginAgents(ctx: Context): CcPluginAgentsRegistry {
  const root = ctx[Context.root]
  // The CcPluginsService idiom verbatim (bundle/cc-shell/src/ccPlugins.ts):
  // inspect the isolate slot, provide on first publication, take the slot
  // back via set after an unload cleared it (or a stale sibling held it).
  const rootKey = root[Context.isolate]['ccPluginAgents']
  const existing = rootKey === undefined ? undefined : root.reflect.store[rootKey]
  const adopted = existing === undefined ? undefined : existing.value
  if (adopted !== undefined && adopted !== null
    && typeof (adopted as CcPluginAgentsService).knownIds === 'function'
    && typeof (adopted as Record<string, unknown>)['record'] === 'function') {
    return adopted as CcPluginAgentsRegistry
  }
  const registry = new CcPluginAgentsRegistry()
  if (existing === undefined) {
    root.provide('ccPluginAgents', registry)
  } else {
    root.set('ccPluginAgents', registry)
  }
  return registry
}

/** Options for mounting one plugin's agents. */
export interface MountAgentsOptions {
  /** The plugin root directory; standard `agents/` resolves against it. */
  readonly pluginRoot: string
  /** The parsed manifest, whose `agents` paths add extra agent files. */
  readonly manifest: CcPluginManifest
  /** The subagent seam (probed; `undefined` to skip agents). */
  readonly subagents: SubagentsSeam | undefined
  /**
   * Any context on the host tree. When present, the mount publishes the
   * scoped ids it registers into the root-realm `ccPluginAgents` registry
   * (the rc.5 PluginAgentIndex snapshot); its disposers remove them again.
   */
  readonly ctx?: Context
  /** Optional plugin manifest-name prefix applied to each agent type. */
  readonly namespacePrefix?: string
  /** Optional spawn-time model resolver threaded into every provider. */
  readonly resolveModel?: ResolveModel
  /** Live gate patterns for the actor-contract block (read at spawn time). */
  readonly gatePatterns?: () => readonly string[]
}

/**
 * Load and register a plugin's sub-agent definitions.
 * @param options - plugin root, manifest, and the subagent seam.
 * @returns mounted disposers and per-component counts.
 */
export async function mountAgents(options: MountAgentsOptions): Promise<{ disposers: (() => void)[]; tally: ComponentTally; warnings: string[] }> {
  const tally = new ComponentTally('agents')
  const disposers: (() => void)[] = []
  const globWarnings: string[] = []
  if (options.subagents === undefined) {
    tally.addSkipped('subagent seam "subagents" is not mounted')
    return { disposers, tally, warnings: globWarnings }
  }
  const definitions = await loadAgentDefinitions(options.pluginRoot, options.manifest, globWarnings)
  if (definitions.length === 0) {
    tally.addSkipped('plugin ships no agents directory or manifest agents paths')
    return { disposers, tally, warnings: globWarnings }
  }
  const subagents = options.subagents
  const prefix = options.namespacePrefix
  // rc.5 (design §3.4.1): the authoritative plugin-agent snapshot. Published
  // on the ROOT realm from whatever fiber mounts plugin agents (the glue's
  // mountCcPlugin, exactly like CcPluginsService / mcpConnections) so a
  // realm-interior PluginAgentIndex resolves it. The registry records ONLY
  // scoped (`prefix:agent`) registrations — a prefix-less mount stays
  // undiscoverable by Task, matching the historical colon guard.
  const registry = options.ctx !== undefined && prefix !== undefined
    ? {
      root: options.ctx[Context.root] as unknown as {
        get(key: string, optional?: boolean): unknown
        set(key: string, value: unknown): void
      },
      service: publishCcPluginAgents(options.ctx),
    }
    : undefined
  try {
    for (const definition of definitions) {
      // Colon guard (mirrors the file-registry guard in discovery): a colon
      // agentType would escape the plugin's scoped-id namespace, so it is
      // warned and skipped — never registered verbatim.
      if (definition.agentType.includes(':')) {
        console.warn(`cc-plugin-loader: skipping agent "${definition.agentType}" from ${options.pluginRoot}: agent file names must be bare (a colon agent type would shadow plugin scoped ids)`)
        tally.addSkipped(`skipped agent "${definition.agentType}": agent type contains ":" and would escape the plugin namespace`)
        continue
      }
      const scopedName = prefix !== undefined ? scopedType(prefix, definition.agentType) : definition.agentType
      // Duplicate preflight: the harness seam throws on duplicate names, so
      // record the collision and skip rather than leaking a partial mount.
      if (subagents.getProvider(scopedName) !== undefined) {
        tally.addSkipped(`skipped agent "${definition.agentType}": duplicate provider name "${scopedName}" is already registered`)
        continue
      }
      const provider = new AgentProvider(
        definition,
        subagents,
        options.resolveModel,
        ...prefix !== undefined ? [scopedName] : [],
        options.gatePatterns,
      )
      const unregister = subagents.registerProvider(provider)
      // Snapshot bookkeeping rides the provider's own disposer, so unmounting
      // the plugin (or the transactional rollback below) drops the entry too;
      // when the registry runs empty the root slot is cleared so consumers
      // degrade to undefined instead of holding a dead registry (CcPlugins
      // clear-on-unload idiom).
      if (registry !== undefined) {
        registry.service.record(scopedName, definition)
        const { root, service } = registry
        disposers.push(() => {
          unregister()
          service.remove(scopedName)
          if (service.size === 0 && root.get('ccPluginAgents', false) === service) {
            root.set('ccPluginAgents', undefined)
          }
        })
      } else {
        disposers.push(unregister)
      }
      tally.addLoaded()
    }
  } catch (error) {
    // Transactional: dispose every provider THIS call already registered
    // before propagating, so a mid-mount throw leaks no partial mount.
    for (const dispose of disposers) dispose()
    throw error
  }
  return { disposers, tally, warnings: globWarnings }
}

/** Load agent definitions from the standard `agents/` dir and manifest paths. */
async function loadAgentDefinitions(pluginRoot: string, manifest: CcPluginManifest, globWarnings: string[]): Promise<AgentDefinition[]> {
  const dirs: string[] = [join(pluginRoot, STANDARD_AGENTS_DIR)]
  for (const path of manifest.agents) {
    // Glob policy (plan §3.4): `agents/**` walks recursively; any other glob
    // metacharacter is skipped with a warning, never expanded.
    const kind = globPathKind(path)
    if (kind === 'unsupported') {
      const reason = `skipped agents entry "${path}": glob patterns other than a trailing "/**" are not expanded`
      globWarnings.push(reason)
      continue
    }
    const recursive = kind === 'recursive'
    const expanded = recursive ? path.slice(0, -3) : path
    const resolved = resolve(pluginRoot, expanded)
    // An inline path may name one `.md`/`.json` file; load its parent dir.
    const dir = /\.(md|json)$/.test(resolved) ? dirname(resolved) : resolved
    if (recursive) {
      dirs.push(...await collectAgentDirs(dir))
    } else {
      dirs.push(dir)
    }
  }
  const byName = new Map<string, AgentDefinition>()
  for (const dir of dirs) {
    for (const agent of await loadAgentsDir(dir, 'project')) {
      byName.set(agent.agentType, agent)
    }
  }
  return Array.from(byName.values())
}

/** The dir itself plus every subdirectory, recursively (plan §3.4 cheap `/**` expansion). */
async function collectAgentDirs(dir: string): Promise<string[]> {
  const found: string[] = [dir]
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    found.push(...await collectAgentDirs(join(dir, entry.name)))
  }
  return found
}

function dirname(path: string): string {
  const index = path.lastIndexOf('/')
  return index === -1 ? '.' : path.slice(0, index)
}
