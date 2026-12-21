/**
 * Mount a Claude Code plugin's sub-agent definitions.
 *
 * Loads `AgentDefinition`s from the plugin's standard `agents/` directory and
 * any inline manifest `agents` paths via the claude-code-agents loader, then
 * records each into the root-realm `ccPluginAgents` registry under its scoped
 * `plugin:agent` id. That registry is THE publication: the Task tool reads it
 * as a definition source and dispatches through one harness-owned local
 * activation per delegation (definition path).
 *
 * No subagent providers are registered. The removed `AgentProvider` wrapped a
 * nested `startActivation({ provider: 'spawn' })` inside the outer activation's
 * external-run materialization: the inner activation made the child resident
 * before `start` returned, so the manager's `assertChildIdAvailable(run.id)`
 * rejected every plugin-agent start with DUPLICATE_CHILD (design
 * 2026-12-20-web-cc-mode-preset §3). The definition path has the exact
 * single-lifecycle semantics; the provider surface never had a working
 * consumer on either lane.
 *
 * Catalog invalidation (same design): the loader emits `system-prompt/change`
 * whenever a `ccPluginAgents` record is added or removed, so mounting or
 * unmounting a plugin invalidates the subagent catalog section (the harness's
 * one-shot `subagent/provider-*` events are gone with the provider face).
 *
 * Registration is effect-scoped so unmounting the plugin removes its own
 * records.
 *
 * @module
 */

import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { loadAgentsDir } from '@dsh-cc/claude-code-agents'
import type { AgentDefinition } from '@dsh-cc/claude-code-agents'
import type { CcPluginManifest } from './types.ts'
import { ComponentTally } from './seams.ts'
import { globPathKind } from './manifest.ts'

/**
 * Resolve a frontmatter `model` into a dsh `{provider, model, reasoningEffort?}`
 * route at spawn time. Returns `undefined` meaning "no override" (the child
 * inherits the parent's route).
 *
 * @deprecated the provider face that consumed this is removed (design §3); the
 * type remains exported for external consumers compiled against the previous
 * surface (e.g. cc-shell's resolve trampoline) and is a no-op input today.
 */
export type ResolveModel = (model: string | undefined) => {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly reasoningEffort?: string | undefined
} | undefined

/**
 * The subagent seam face the loader consumes: PRESENCE ONLY. Mounting plugin
 * agents now means recording definitions into the root `ccPluginAgents`
 * publication (the Task tool's definition source); the harness subagents
 * service only gates whether agents mount at all. The previous
 * `registerProvider`/`startActivation` faces are gone with the provider class
 * (design §3), so the loader's dependency edge on the seam shape is just this
 * marker.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface SubagentsSeam {}

/** Agents live under this directory in a plugin root, when present. */
export const STANDARD_AGENTS_DIR = 'agents'

/**
 * Build a scoped catalog id for one agent type.
 *
 * The prefix is sanitized (colons and whitespace stripped so it never carries
 * its own separator); the result is ALWAYS `` `${prefix}:${agentType}` `` —
 * there is no verbatim rule. An `agentType` that already contains a `:` is
 * rejected by `mountAgents` before this function is reached, so it can never
 * leave the plugin namespace.
 * @param prefix - the plugin manifest-name prefix.
 * @param agentType - the bare agent type.
 * @returns `` `${prefix}:${agentType}` ``.
 */
export function scopedType(prefix: string, agentType: string): string {
  const clean = prefix.replace(/[:\s]/g, '')
  return `${clean}:${agentType}`
}

/**
 * The root-realm `ccPluginAgents` service face: the authoritative snapshot of
 * the scoped (`plugin:agent`) ids this loader has recorded, written inside
 * `mountAgents` at registration time. The task package's `PluginAgentIndex`
 * reads it lazily on every call — it needs no read-side guard because the
 * loader itself writes it.
 */
export interface CcPluginAgentsService {
  /** The currently recorded scoped plugin-agent ids. */
  knownIds(): readonly string[]
  /** The agent definition recorded under one scoped id. */
  get(id: string): AgentDefinition | undefined
}

/** A codified marker embedded in the local refusal reason for a genuine catalog conflict (design §3 owner-specific handles). */
export const CATALOG_CONFLICT_MARKER = 'cc-plugin-agents:catalog-conflict'

/**
 * The outcome of one owner's claim on one catalog id.
 * - `recorded`: a new visible entry was created (its first owner).
 * - `shared`: the claim is canonically equal to the incumbent's definition —
 *   adopted silently, the owner holds its own handle on the SAME entry. No
 *   new record became visible.
 * - `conflict`: a GENUINELY CONFLICTING definition — refused locally; the
 *   incumbent entry is untouched and the mount stays healthy.
 */
export type CatalogClaim =
  | { readonly kind: 'recorded' }
  | { readonly kind: 'shared' }
  | { readonly kind: 'conflict'; readonly reason: string }

/**
 * Canonical equality for two plugin agent definitions (design §3,
 * round-9/10 codex): the PARSED definition compared over every
 * execution-relevant field the Task tool consumes (agentType, systemPrompt,
 * model, toolRestriction, effort, background, ephemeral, ephemeralTtlMs,
 * autoReleaseMs, isolation) plus provenance (the source layer and the
 * definition's baseDir — inside the contributing plugin's install root), never
 * a hand-picked subset: two identical prompts with different isolation are NOT
 * equivalent. Non-semantic metadata (description/whenToUse, filename) is
 * excluded by design. Tool lists compare canonically (order-free); an absent
 * list and an empty list are different allowances.
 */
export function pluginAgentDefinitionsCanonicallyEqual(a: AgentDefinition, b: AgentDefinition): boolean {
  if (a.agentType !== b.agentType) return false
  if (a.systemPrompt !== b.systemPrompt) return false
  if (a.model !== b.model) return false
  if (a.effort !== b.effort) return false
  if (a.background !== b.background) return false
  if (a.ephemeral !== b.ephemeral) return false
  if (a.ephemeralTtlMs !== b.ephemeralTtlMs) return false
  if (a.autoReleaseMs !== b.autoReleaseMs) return false
  if (a.isolation !== b.isolation) return false
  if (!toolRestrictionCanonicallyEqual(a.toolRestriction, b.toolRestriction)) return false
  return a.source === b.source && a.baseDir === b.baseDir
}

function toolRestrictionCanonicallyEqual(
  a: AgentDefinition['toolRestriction'],
  b: AgentDefinition['toolRestriction'],
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return canonicalNameListEqual(a.allow, b.allow) && canonicalNameListEqual(a.deny, b.deny)
}

function canonicalNameListEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  const sortedA = [...a].sort()
  const sortedB = [...b].sort()
  return sortedA.length === sortedB.length && sortedA.every((name, index) => name === sortedB[index])
}

/** One catalog entry: the visible definition plus the owner handles keeping it alive. */
interface CatalogEntry {
  readonly definition: AgentDefinition
  /** Per-mount owner tokens; the entry lives while any owner is mounted. */
  readonly owners: Set<object>
}

/**
 * The mutable registry behind the root publication. One instance per root
 * context, adopted by every later `mountAgents` call. Claims are
 * owner-specific: with the provider surface's `getProvider()` preflight gone,
 * this is the only duplicate detector — a canonically-equal co-mounted
 * definition (the CC and VWA presets standing-mount together) is shared
 * silently, while either owner's disposal never erases the survivor
 * (identity-checked removal).
 */
class CcPluginAgentsRegistry implements CcPluginAgentsService {
  private readonly entries = new Map<string, CatalogEntry>()

  knownIds(): readonly string[] {
    return [...this.entries.keys()]
  }

  get(id: string): AgentDefinition | undefined {
    return this.entries.get(id)?.definition
  }

  /**
   * Claim one scoped id for `owner`. Equivalent contributions are shared
   * (never refused); only a genuine conflict is refused, untouched.
   * @param id - the scoped `plugin:agent` id.
   * @param definition - the parsed definition to record.
   * @param owner - the per-mount identity token (disposal is identity-checked).
   */
  record(id: string, definition: AgentDefinition, owner: object): CatalogClaim {
    const existing = this.entries.get(id)
    if (existing === undefined) {
      this.entries.set(id, { definition, owners: new Set([owner]) })
      return { kind: 'recorded' }
    }
    if (!pluginAgentDefinitionsCanonicallyEqual(existing.definition, definition)) {
      return {
        kind: 'conflict',
        reason: `scoped id "${id}" conflicts with the incumbent definition recorded by another mount`,
      }
    }
    existing.owners.add(owner)
    return { kind: 'shared' }
  }

  /**
   * Release `owner`'s handle on one id. Identity-checked: one owner's
   * disposer never removes another's entry.
   * @returns true when the visible entry was REMOVED (its last owner left);
   *   false when nothing happened or other owners still keep it alive.
   */
  remove(id: string, owner: object): boolean {
    const existing = this.entries.get(id)
    if (existing === undefined) return false
    if (!existing.owners.delete(owner)) return false
    if (existing.owners.size === 0) {
      this.entries.delete(id)
      return true
    }
    return false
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
   * Any context on the host tree. Required for the mount to record the scoped
   * ids into the root-realm `ccPluginAgents` registry; its disposers remove
   * them again, and a visible add/remove emits `system-prompt/change`.
   */
  readonly ctx?: Context
  /** Optional plugin manifest-name prefix applied to each agent type. */
  readonly namespacePrefix?: string
}

/**
 * Load and record a plugin's sub-agent definitions into the `ccPluginAgents`
 * catalog (the Task tool's definition source; NO providers are registered).
 * @param options - plugin root, manifest, the subagent seam, and the host ctx.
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
  const prefix = options.namespacePrefix
  // The authoritative plugin-agent snapshot rides the ROOT realm from whatever
  // fiber mounts plugin agents (the glue's mountCcPlugin, exactly like
  // CcPluginsService / mcpConnections) so a realm-interior PluginAgentIndex
  // resolves it. The registry records ONLY scoped (`prefix:agent`) ids — a
  // prefix-less (or ctx-less) mount is undiscoverable by Task by construction,
  // so nothing records and nothing pretends to be mounted.
  if (options.ctx === undefined || prefix === undefined) {
    for (const definition of definitions) {
      tally.addSkipped(
        `skipped agent "${definition.agentType}": no ccPluginAgents publication context or namespace prefix (the agent would be undiscoverable)`,
      )
    }
    return { disposers, tally, warnings: globWarnings }
  }
  const ctx = options.ctx
  const root = ctx[Context.root] as unknown as {
    get(key: string, optional?: boolean): unknown
    set(key: string, value: unknown): void
  }
  const service = publishCcPluginAgents(ctx)
  // One identity token per mount call: the claim/disposal pair is keyed on it,
  // so two standing mounts (CC and VWA contributing the same scoped ids)
  // dispose their own handles without erasing each other.
  const owner = {}
  const emitChange = (): void => {
    ;(ctx as unknown as { emit(event: string): void }).emit('system-prompt/change')
  }
  try {
    for (const definition of definitions) {
      // Colon guard (mirrors the file-registry guard in discovery): a colon
      // agentType would escape the plugin's scoped-id namespace, so it is
      // warned and skipped — never recorded verbatim.
      if (definition.agentType.includes(':')) {
        console.warn(`cc-plugin-loader: skipping agent "${definition.agentType}" from ${options.pluginRoot}: agent file names must be bare (a colon agent type would shadow plugin scoped ids)`)
        tally.addSkipped(`skipped agent "${definition.agentType}": agent type contains ":" and would escape the plugin namespace`)
        continue
      }
      const scopedName = scopedType(prefix, definition.agentType)
      const claim = service.record(scopedName, definition, owner)
      if (claim.kind === 'conflict') {
        // Local refusal: the incumbent entry is untouched, the reason is a
        // named tally entry, and the mount itself stays loaded.
        console.warn(`cc-plugin-loader: ${claim.reason} (agent "${definition.agentType}" from ${options.pluginRoot}; the conflicting definition was NOT recorded)`)
        tally.addSkipped(`skipped agent "${definition.agentType}": ${claim.reason} [${CATALOG_CONFLICT_MARKER}]`)
        continue
      }
      // Both outcomes survive unload identically: the owner handle is released
      // and only a visible REMOVAL (last owner gone) clears the publication.
      // When the registry runs empty the root slot is cleared so consumers
      // degrade to undefined instead of holding a dead registry (CcPlugins
      // clear-on-unload idiom). A shared claim adds no new record, so it
      // emits nothing; a fresh record is announced below.
      disposers.push(() => {
        const removed = service.remove(scopedName, owner)
        if (removed) {
          emitChange()
          if (service.size === 0 && root.get('ccPluginAgents', false) === service) {
            root.set('ccPluginAgents', undefined)
          }
        }
      })
      if (claim.kind === 'recorded') {
        // Catalog invalidation (design §3): a record became visible.
        emitChange()
      }
      tally.addLoaded()
    }
  } catch (error) {
    // Transactional: release every handle THIS call already recorded before
    // propagating, so a mid-mount throw leaks no partial mount. Identity
    // checking makes the rollback exact (entries shared with other owners
    // survive untouched).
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
