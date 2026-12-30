/**
 * Glue plugin for the cc-shell bundle: mounts the things cordis patch rows
 * cannot express statically — Claude Code plugin directories on disk and MCP
 * server configs from `.mcp.json`. Base CC-agent discovery moved to the
 * subagent/task package (per-workspace), and the `model-aliases` namespace is
 * owned by the `@dsh-cc/model-aliases` routes service. Discovery is
 * best-effort: every absent path simply mounts nothing.
 *
 * MCP config discovery is source-separated: dsh-native config
 * (`<cwd>/.mcp.json` and `$DSH_HOME/.mcp.json`) takes precedence — when a
 * dsh-native file declares at least one server, the Claude Code files
 * (`$CLAUDE_CONFIG_DIR/.mcp.json` / `~/.claude/.mcp.json` and
 * `~/.claude.json`) are NOT loaded, and a notice points at `/mcp migrate`
 * (which imports them into `$DSH_HOME/.mcp.json`; a session restart makes the
 * import effective). The `mcpLoadClaudeFiles: true` knob restores the old
 * all-merge behavior, and an explicit `mcpConfigFiles` list is always honored
 * verbatim with no gating and no notice.
 *
 * @module @dsh-cc/bundle-shell
 */

import { existsSync, readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'

/** Message-source kind for the cc-shell-glue producer (own named kind; no converter same-name entry). */
declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'cc-shell-glue': { readonly kind: 'cc-shell-glue' } & ContextFormed
  }
}
import {
  buildRegistrations,
  claudeOnlyServers,
  readMcpServerNames,
  resolveDefaultMcpPaths,
  type ClaudeOnlySource,
  type McpConfigFile,
  type ResolvedMcpPaths,
} from '@dsh-cc/mcp-config'
import { mountForeignRulesSection } from './foreign-rules.ts'
import { mountMcpReadyNotice } from './mcpReadyNotice.ts'
import * as CcMcpClient from '@dsh-cc/mcp-client'
import { CcPluginManagerService } from './ccPluginManager.ts'
import { CcPluginsService } from './ccPlugins.ts'
import { createPluginMcpSeam, createProvenancedEnvLookup } from './mcpSeam.ts'
import { ensureMcpConnections, markGatingNoticeFired, markNoticeFired, mountMcpServerOnce } from './mcpSingleton.ts'
import { createPluginRulesSeam, RULES_SECTION_NAME, RULES_SECTION_ORDER } from './rulesSeam.ts'

/** Plugin config: which on-disk CC surfaces to mount. */
export interface Config {
  /**
   * Directories that each carry a plugin.json (or `.claude-plugin/plugin.json`).
   * Absent → installed ∩ enabled under `$CLAUDE_CONFIG_DIR` / `~/.claude`;
   * explicit [] or null disables.
   */
  pluginDirs?: string[] | null
  /** `.mcp.json` documents whose accepted servers become mcp-client instances. Absent → discovery defaults; explicit [] or null disables. */
  mcpConfigFiles?: string[] | null
  /**
   * Restore the old all-merge MCP discovery: `true` loads the dsh files AND
   * the Claude Code files together with no gating and no notice. Absent,
   * `null`, or `false` keeps the new gated discovery — dsh-native config
   * declaring ≥ 1 server takes precedence and Claude Code files are skipped
   * with a notice pointing at `/mcp migrate`. Ignored when `mcpConfigFiles`
   * is set explicitly.
   */
  mcpLoadClaudeFiles?: boolean | null
  /**
   * Discovery scope (design 2026-12-20-web-cc-plugin-layer § Trust boundary 3).
   * `'user'` (web lane): user-scope-only discovery — enabledPlugins read from
   * the two user legs only, homes deterministic (`dshHomePath()` service value
   * and the `os.homedir()/.claude` literal, no env overrides consulted),
   * installation records scope-filtered per record. Absent keeps today's
   * launch-cwd-aware discovery (TUI unchanged).
   */
  discoveryScope?: 'user' | null
  /** `false` skips the foreign-rules prompt section (cline/windsurf/copilot import). Absent mounts it. */
  foreignRules?: boolean | null
  /**
   * `false` skips the plugin MCP surface wholesale, BEFORE any plugin mount
   * (§ Trust boundary 2, one knob five sites): the `mcpConnections` bootstrap,
   * the `cc-mcp-seam` child plugin, the `.mcp.json` discovery-and-mount loop,
   * and both MCP notice paths. Plugin-inline `mcpServers` are additionally
   * force-skipped via disabledComponents. Absent = today's behavior.
   */
  pluginMcp?: boolean | null
  /** `false` skips the `cc-rules-seam` child plugin and the `cc:plugin-rules` prompt section. Absent mounts both. */
  pluginRules?: boolean | null
  /** `false` skips constructing `CcPluginManagerService` (the `/plugin` manager). Absent mounts it. */
  pluginManager?: boolean | null
  /** `false` force-skips plugin hook components (disabledComponents hook). Absent probes the seam. */
  pluginHooks?: boolean | null
  /**
   * `false` force-skips plugin subagent components (disabledComponents
   * subagents) AND disarms the actor-contract gate per mount (a plain default
   * gate is returned instead). Absent probes the seam.
   */
  pluginSubagents?: boolean | null
  /** Host-reserved bare command names, threaded to every mounted plugin's command mounter. */
  reservedCommandNames?: string[] | null
}

/** Runtime config schema (all fields optional; discovery prefers explicit lists). */
export const Config: z<Config> = z.object({
  // union with null: bare z.array() gets an implicit [] default from schemastery,
  // which would defeat the absent → discovery-fallback semantics below.
  pluginDirs: z.union([z.array(z.string()), z.const(null)]),
  mcpConfigFiles: z.union([z.array(z.string()), z.const(null)]),
  mcpLoadClaudeFiles: z.union([z.boolean(), z.const(null)]),
  discoveryScope: z.union([z.const('user'), z.const(null)]),
  foreignRules: z.union([z.boolean(), z.const(null)]),
  pluginMcp: z.union([z.boolean(), z.const(null)]),
  pluginRules: z.union([z.boolean(), z.const(null)]),
  pluginManager: z.union([z.boolean(), z.const(null)]),
  pluginHooks: z.union([z.boolean(), z.const(null)]),
  pluginSubagents: z.union([z.boolean(), z.const(null)]),
  reservedCommandNames: z.union([z.array(z.string()), z.const(null)]),
})

/** Cordis plugin id. */
export const name = 'cc-shell-glue'

/**
 * Mount the discovered CC surfaces. Each piece is effect-scoped where the
 * underlying loader supports it.
 * @param ctx - the plug context.
 * @param config - discovery configuration.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const results: string[] = []

  // Scope-cut gates (design 2026-12-20-web-cc-plugin-layer): absent = today's
  // behavior on the TUI; the web row sets them to false explicitly.
  const pluginMcp = config.pluginMcp !== false

  // The registry must outlive any single mcp-client instance: when an instance with
  // failOnStartupError fails at startup, cordis rolls that fiber back and would
  // dispose a lazily instance-provided registry with it. Provide it from the ROOT
  // fiber (register-if-absent) so every preset standing-mounted tree shares the one
  // instance, and so it is ACTIVE before any instance mounts.
  // pluginMcp:false skips the bootstrap entirely (site 1 of 5).
  const mcpConnections = pluginMcp ? await ensureMcpConnections(ctx[Context.root]) : undefined

  // The ONE provenance-filtered env lookup for every MCP-surface env read in
  // this apply (design 2026-12-20-web-cc-mode-preset §4): restricted to the
  // launch-process and user-home provenance layers, so a launch-directory
  // `.env` value never expands into MCP session config — not into
  // plugin-inline servers (the seam below and the loader's pre-seam
  // interpolation), not into the launch-dir `.mcp.json` loop, and not into
  // default config-path resolution.
  const envLookup = createProvenancedEnvLookup(ctx)

  // 1. Claude Code plugins. Absent pluginDirs uses installed ∩ enabled;
  //    explicit []/null disables; a non-empty list flattens those dirs.
  //    The plugin-state manager (install/uninstall/enable/disable/update,
  //    marketplaces) publishes alongside the registry so `/plugin` manage
  //    subcommands can reach it; mutations land in the same on-disk state
  //    the registry's discovery reads. pluginManager:false skips the manager.
  if (config.pluginManager !== false && ctx.get('ccPluginManager') === undefined) {
    await ctx.plugin({
      name: 'cc-plugin-manager',
      apply(c: Context) {
        new CcPluginManagerService(c)
      },
    })
  }
  // The plugin MCP seam must exist BEFORE CcPluginsService's mountAll runs:
  // CC plugins mount first (below) and consult `ctx.get('mcp')` for their
  // inline `mcpServers`. A direct provide here would be invisible (this fiber
  // is LOADING and ctx.get is strict) — use the same child-plugin idiom as
  // the registry above. onRegistered feeds deferredNames so the boot one-shot
  // pending notice (section 3 below) covers plugin-declared servers too.
  // pluginMcp:false never creates or provides the seam (site 2 of 5).
  const deferredNames: string[] = []
  if (pluginMcp && ctx.get('mcp') === undefined) {
    const seam = createPluginMcpSeam(ctx, { onRegistered: n => deferredNames.push(n), envLookup })
    await ctx.plugin({
      name: 'cc-mcp-seam',
      apply(c: Context) {
        c.provide('mcp', seam)
      },
    })
  }
  // The plugin rules seam (plan docs/plans/2026-09-15-cursor-plugin-dialect.md
  // §3.3): same LOADING-fiber constraint as the mcp seam above — provide via
  // an awaited child plugin so `mountRules` finds it, and register the
  // `cc:plugin-rules` prompt section the merged entries render into.
  // pluginRules:false skips the child plugin AND the prompt section.
  if (config.pluginRules !== false && ctx.get('rules') === undefined) {
    const host = createPluginRulesSeam(ctx)
    await ctx.plugin({
      name: 'cc-rules-seam',
      apply(c: Context) {
        c.provide('rules', host.seam)
        // Renders '' while no plugin contributes rules — no stray header.
        const systemPrompt = c.get('systemPrompt') as { section(s: { name: string; order: number; text: () => string }): void } | undefined
        systemPrompt?.section({ name: RULES_SECTION_NAME, order: RULES_SECTION_ORDER, text: () => host.sectionText() })
      },
    })
  }
  // Foreign rules import (plan docs/plans/2026-09-23-small-picks-batch.md
  // §C7): cline/windsurf/copilot rule files from the session cwd render into
  // a `cc:foreign-rules` section (order 107); lazily discovered per spawn.
  // foreignRules:false skips it (the launch directory must not govern web sessions).
  if (config.foreignRules !== false) mountForeignRulesSection(ctx)
  const disabledComponents = {
    ...config.pluginMcp === false ? { mcp: true } : {},
    ...config.pluginHooks === false ? { hooks: true } : {},
    ...config.pluginSubagents === false ? { subagents: true } : {},
    ...config.pluginRules === false ? { rules: true } : {},
  }
  const plugins = new CcPluginsService(ctx, {
    ...config.pluginDirs !== undefined ? { pluginDirs: config.pluginDirs } : {},
    ...config.discoveryScope === 'user' ? { discoveryScope: 'user' } : {},
    ...config.reservedCommandNames != null ? { reservedCommandNames: config.reservedCommandNames } : {},
    ...Object.keys(disabledComponents).length > 0 ? { disabledComponents } : {},
  })
  await plugins.mountAll()
  for (const summary of plugins.list()) {
    const tallies = summary.components
    const loaded = tallies.reduce((n, c) => n + c.loaded, 0)
    const skipped = tallies.reduce((n, c) => n + c.skipped, 0)
    results.push(`cc-plugin ${summary.name}: ${loaded} loaded/${skipped} skipped`)
  }

  if (pluginMcp) {
    // 2. `.mcp.json` documents → per-server @dsh-cc/mcp-client instances.
    //    An explicit `mcpConfigFiles` list is honored verbatim — no gating, no
    //    notice. Discovery mode resolves the default paths and gates the Claude
    //    Code files behind a non-empty dsh-native config (≥ 1 declared server):
    //    the dsh config then takes sole effect and skipped Claude Code servers
    //    surface as a notice pointing at `/mcp migrate`.
    //
    //    Mounts are deferred (`deferStartupConnect`): each plugin instance
    //    activates without awaiting its MCP handshake, so the first frame is
    //    not blocked on spawned servers; the handshakes still overlap because
    //    the serial mounts each spawn their child synchronously.
    let files: string[]
    let gatedPaths: ResolvedMcpPaths | undefined
    let noticeSources: ClaudeOnlySource[] = []
    if (config.mcpConfigFiles !== undefined) {
      // Explicit list honored verbatim; []/null disables MCP config mounts.
      files = config.mcpConfigFiles ?? []
    } else {
      // Default config-path resolution reads the FILTERED lookup (design §4):
      // a launch-`.env` `CLAUDE_CONFIG_DIR`/`DSH_HOME` never redirects which
      // config files load. The launch dir itself (process.cwd()) stays — the
      // launch-directory `.mcp.json` is documented as the server operator's
      // surface.
      const paths = resolveDefaultMcpPaths({ env: envLookup.record() })
      let dshServerCount = 0
      for (const file of paths.dsh) {
        const names = readMcpServerNames(file)
        if (names.kind === 'ok') dshServerCount += names.names.length
      }
      const gated = dshServerCount > 0 && config.mcpLoadClaudeFiles !== true
      files = gated ? paths.dsh : [...paths.dsh, ...paths.claude]
      if (gated) {
        noticeSources = claudeOnlyServers(paths)
        if (noticeSources.length > 0) gatedPaths = paths
      }
    }

    for (const file of files) {
      if (!existsSync(file)) continue
      try {
        const body = JSON.parse(readFileSync(file, 'utf8')) as McpConfigFile
        // `${VAR}` expansion resolves through the filtered lookup only
        // (design §4) — the file-backed launch-dir surface stays the
        // operator's, but their secrets stay out of session config.
        const registrations = buildRegistrations(body, { env: envLookup.record(), deferStartupConnect: true })
        for (const server of registrations) {
          try {
            // Idempotent per serverName: a second preset tree's mount is a no-op.
            await mountMcpServerOnce(ctx[Context.root], CcMcpClient, server)
            deferredNames.push(server.serverName)
            results.push(`mcp server ${server.serverName} mounted from ${file}`)
          } catch (error) {
            ctx.logger.warn(`cc-shell-glue: failed to mount MCP server ${server.serverName} from ${file}: ${String(error)}`)
          }
        }
      } catch (error) {
        ctx.logger.warn(`cc-shell-glue: failed to mount MCP config ${file}: ${String(error)}`)
      }
    }

    // 3. Deferred-connect visibility window: prompts submitted while a deferred
    //    server is still handshaking cannot see its `mcp__*` tools. When any
    //    deferred server was mounted, register a one-shot `agent/created` hook
    //    (same pattern as the gating notice below; rc.2 folds the old
    //    `agent/session-start` into agent creation, `source` on the payload)
    //    that lists the servers
    //    still `connecting` at that moment, then mounts a settle follow-up: a
    //    one-shot `agent/pre-step` listener that appends a "servers ready /
    //    unavailable" summary to the first matching enter decision once every
    //    announced server has stopped handshaking (see mcpReadyNotice.ts).
    //    The pending set is evaluated at fire time — fast handshakes settle
    //    right after the mount loop, so a boot where everything is ready by the
    //    first prompt injects nothing.
    if (deferredNames.length > 0 && mcpConnections !== undefined) {
      let fired = false
      ctx.on('agent/created', ({ agent }: { agent: { inject(message: unknown): void; session?: { id?: unknown } } }) => {
        // One shot per process, consumed even when suppressed. The registry
        // announces `agent/created` for every created agent (main + subagent
        // fan-out), so the closure flag still picks the first announcement.
        if (fired) return
        fired = true
        // Runtime-scoped too: the other preset tree's handler sees this mark and
        // no-ops, so the notice is injected / mcpReadyNotice mounted only once.
        if (!markNoticeFired(mcpConnections)) return
        const pending = mcpConnections.entries()
          .filter(entry => deferredNames.includes(entry.name) && entry.state === 'connecting')
          .map(entry => entry.name)
        if (pending.length === 0) return
        const text = `MCP: still connecting — ${pending.join(', ')}. Tools from these servers become available once ready.`
        agent.inject(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'cc-shell-glue', form: 'notice', summary: text } }))
        const sid = agent.session?.id
        mountMcpReadyNotice(ctx, mcpConnections, pending, typeof sid === 'string' ? sid : undefined)
      })
    }

    // 4. Gating notice: warn immediately, then inject once on the first
    //    `agent/created` (the TUI cannot see logger.warn). The closure
    //    flag makes it fire exactly once per process even when subagent/resume
    //    fan-out creates further agents, each announced.
    if (gatedPaths !== undefined && noticeSources.length > 0 && mcpConnections !== undefined) {
      const skipped = noticeSources.map(source => `${source.path} (${source.names.length} servers)`).join(', ')
      const text = `MCP: dsh config takes precedence — skipped Claude Code MCP config: ${skipped}. Run /mcp migrate to import them into ${gatedPaths.target}, then restart the session.`
      ctx.logger.warn(`cc-shell-glue: ${text}`)
      let fired = false
      ctx.on('agent/created', ({ agent }: { agent: { inject(message: unknown): void } }) => {
        if (fired) return
        fired = true
        // Shared with the other preset tree's handler (design §D): one gating
        // notice per runtime, not per tree.
        if (!markGatingNoticeFired(mcpConnections)) return
        agent.inject(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'cc-shell-glue', form: 'notice', summary: text } }))
      })
    }
  }

  if (results.length > 0) ctx.logger.info(`cc-shell-glue: mounted — ${results.join('; ')}`)
}
