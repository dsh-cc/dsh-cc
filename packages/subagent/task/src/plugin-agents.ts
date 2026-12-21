/**
 * Live enumeration of plugin agent definitions through the root-realm
 * `ccPluginAgents` registry.
 *
 * The CC Task tool treats recorded plugin agents purely as a DEFINITION
 * source: `cc-plugin-loader`'s `mountAgents` records one parsed
 * `AgentDefinition` per plugin agent under the scoped id
 * `` `${pluginName}:${agentType}` `` (the `namespacePrefix` mechanism). No subagent providers are
 * registered anywhere (design 2026-12-20-web-cc-mode-preset §3: the nested-
 * activation `AgentProvider` was incompatible with the harness's one-child-
 * per-run lifecycle contract), so the registry the loader writes is the sole
 * read side and needs NO read-side guard — the loader itself owns the writes,
 * and the catalog's invalidation rides the loader's `system-prompt/change`
 * emission on record add/remove. This index reads the service lazily on EVERY
 * call — plugin mounts are effect-scoped Cordis contexts that may appear (or
 * disappear) after this plugin's `apply()`, so nothing is cached.
 *
 * @module @dsh-cc/subagent-task/plugin-agents
 */

import type { Context } from '@deepseek-ai/cordis'
import type { AgentDefinition } from '@dsh-cc/claude-code-agents'

/**
 * The root-realm `ccPluginAgents` service face this index consumes (duck
 * typed locally so a hermetic test can substitute it without cordis).
 */
export interface CcPluginAgentsLike {
  /** The currently recorded scoped plugin-agent ids. */
  knownIds(): readonly string[]
  /** The agent definition recorded under one scoped id. */
  get(id: string): AgentDefinition | undefined
}

/** Options for the index, mostly injectable seams for tests. */
export interface PluginAgentIndexOptions {
  /**
   * Override the `ccPluginAgents` service lookup (hermetic tests). Defaults
   * to `ctx.get('ccPluginAgents')`, re-read on every call.
   */
  seam?: () => CcPluginAgentsLike | undefined
}

/**
 * A live view over the `ccPluginAgents` registry's plugin agents. All methods
 * read the service lazily on EVERY call so effect-scoped plugin mounts that
 * appear after `apply()` are still discovered.
 */
export class PluginAgentIndex {
  private readonly ctx: Context
  private readonly seamOverride: (() => CcPluginAgentsLike | undefined) | undefined

  constructor(ctx: Context, options: PluginAgentIndexOptions = {}) {
    this.ctx = ctx
    this.seamOverride = options.seam
  }

  /** The service, re-read on every call (lazy: mounts may appear after apply). */
  private getSeam(): CcPluginAgentsLike | undefined {
    if (this.seamOverride !== undefined) return this.seamOverride()
    return this.ctx.get('ccPluginAgents') as CcPluginAgentsLike | undefined
  }

  /**
   * List every plugin agent currently recorded, as `{ id, definition }`
   * pairs, from the `ccPluginAgents` snapshot. The scan is synchronous and
   * uncached; an absent service (no plugin loader mounted) reads as "no
   * plugin agents", never a crash.
   */
  list(): { id: string; definition: AgentDefinition }[] {
    const service = this.getSeam()
    if (service === undefined) return []
    const entries: { id: string; definition: AgentDefinition }[] = []
    for (const id of service.knownIds()) {
      const definition = service.get(id)
      if (definition !== undefined) entries.push({ id, definition })
    }
    return entries.sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * Resolve one plugin agent by its exact scoped id (`plugin:agent`).
   * Bare plugin agent names are NOT addressable — matching CC, where plugin
   * agents are addressed only by scoped id.
   */
  resolve(type: string): AgentDefinition | undefined {
    return this.list().find(entry => entry.id === type)?.definition
  }

  /** A snapshot of the currently known scoped ids (for catalog diffing). */
  knownIds(): string[] {
    return this.list().map(entry => entry.id)
  }
}
