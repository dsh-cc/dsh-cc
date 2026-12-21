/**
 * The plugin MCP seam host: bridges CC plugin `mcpServers` entries into
 * `@dsh-cc/mcp-client` instances through the loader's `McpSeam` guest
 * contract. Provided by the cc-shell-glue composition via a child plugin
 * (a direct provide on the LOADING glue fiber is invisible to strict
 * `ctx.get`), so the loader's `mountMcpServers` finds it under the `mcp` key.
 *
 * Registration behavior (docs/plans/2026-09-07-plugin-mcp-seam.md §3.1):
 * - config errors SKIP the server with a warn (D1) — never throw;
 * - `deferStartupConnect: true` so plugin servers never block boot (D5);
 * - a pending-release ledger keyed on dispose-settle promises serializes
 *   same-name (re)registrations (D8), and a deferred attach carries a
 *   cancellation flag so dispose-before-attach never leaks a zombie fiber.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import * as CcMcpClient from '@dsh-cc/mcp-client'
import { buildRegistrations, type Config } from '@dsh-cc/mcp-config'
import type { McpSeam } from '@dsh-cc/plugin-loader'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The plugin MCP seam, when cc-shell-glue is composed. */
    mcp: McpSeam
  }
}

/**
 * The launcher-provided launch-environment snapshot, typed structurally: this
 * bundle does not declare a dependency on `@deepseek-ai/dsh-launch-environment`
 * (declaring one rides the lockfile), so the snapshot is read from its
 * documented context key under this local shape. Semantics mirror the
 * harness's `launchEnvironmentOf(ctx)`: the launcher-provided snapshot when
 * present, otherwise the inherited process environment as the sole layer.
 */
export interface LaunchEnvironmentEntryLike {
  value: string
  source: 'process' | 'project-env' | 'user-env'
  path?: string
}

/** Structural view of the harness `LaunchEnvironmentSnapshot`. */
export interface LaunchEnvironmentSnapshotLike {
  getFrom(name: string, sources: readonly ('process' | 'project-env' | 'user-env')[]): LaunchEnvironmentEntryLike | undefined
}

/** The context key the harness launcher provides its snapshot under (mirrors `DSH_LAUNCH_ENVIRONMENT_KEY`). */
export const LAUNCH_ENVIRONMENT_KEY = 'launchEnvironment'

/** Layers trusted for MCP session values (design 2026-12-20-web-cc-mode-preset §4): inherited process env and the user-home `.env`. The launch-directory `.env` is excluded. */
const MCP_ENV_SOURCES = ['process', 'user-env'] as const

/**
 * The ONE provenance-aware per-name env lookup for the MCP path (design §4):
 * wraps `launchEnvironmentOf(ctx)` restricted to `['process', 'user-env']`,
 * so a launch-directory `.env` value never expands into a session-facing MCP
 * config. `get` resolves one name; `record()` is the Record-shaped view for
 * the call sites that consume `Record<string, string | undefined>` per name —
 * a lookup-backed Proxy, never an enumerable copy.
 */
export interface ProvenancedEnvLookup {
  get(name: string): string | undefined
  record(): Record<string, string | undefined>
}

/** Build the provenance-filtered env lookup for one mounting context. */
export function createProvenancedEnvLookup(ctx: Context): ProvenancedEnvLookup {
  const snapshot = ctx.get(LAUNCH_ENVIRONMENT_KEY) as LaunchEnvironmentSnapshotLike | undefined
  const get = (name: string): string | undefined => {
    if (snapshot === undefined) return process.env[name]
    return snapshot.getFrom(name, MCP_ENV_SOURCES)?.value
  }
  return {
    get,
    record: () => new Proxy<Record<string, string | undefined>>({}, {
      get: (_target, key) => (typeof key === 'string' ? get(key) : undefined),
    }),
  }
}

/** Options for `createPluginMcpSeam`. */
export interface PluginMcpSeamOptions {
  /** Injectable plugin reference for tests; default: CcMcpClient. */
  plugin?: unknown
  /** Injectable env lookup for expansion tests; default: the provenance-filtered launch lookup. */
  env?: Record<string, string | undefined>
  /**
   * The one provenance lookup for this composition (design §4), shared by the
   * glue so every MCP-surface env read in one `apply` uses the same object.
   * Default: built from this seam's own `ctx` at creation.
   */
  envLookup?: ProvenancedEnvLookup
  /** Boot pending-notice feed: called with the normalized serverName. */
  onRegistered?: (serverName: string) => void
}

/** The dispose-carrying shape cordis's `ctx.plugin` returns. */
interface PluginFiber {
  dispose(): unknown
}

export function createPluginMcpSeam(ctx: Context, opts: PluginMcpSeamOptions = {}): McpSeam {
  const plugin = opts.plugin ?? CcMcpClient
  // The one provenance lookup for this seam (design §4): created from this
  // ctx unless the glue shares its own. It feeds BOTH the seam-side config
  // expansion below and the loader's pre-seam cursor interpolation (the `env`
  // resolver carried on the returned seam object).
  const lookup = opts.envLookup ?? createProvenancedEnvLookup(ctx)
  const resolveEnv = (name: string): string | undefined => (opts.env !== undefined ? opts.env[name] : lookup.get(name))
  // Pending-release ledger (D8): serverName → the promise whose settle makes
  // the name free again. Attach writes the activation-settle entry; the
  // DISPOSER overwrites it with the dispose-settle promise BEFORE disposing
  // (that side is the one that guards the async `_unload` namespace release a
  // remount would otherwise race). Entries are deleted on every settle branch
  // — the map holds pending-only.
  const ledger = new Map<string, Promise<void>>()
  const release = (serverName: string, pending: Promise<void>): void => {
    ledger.set(serverName, pending)
    void pending.then(() => {
      if (ledger.get(serverName) === pending) ledger.delete(serverName)
    })
  }
  const mount = (p: unknown, config: unknown): PluginFiber =>
    (ctx.plugin as (p: unknown, c: unknown) => PluginFiber)(p, config)

  const seam: McpSeam & { env(name: string): string | undefined } = {
    // Design §4: the loader's cursor-dialect `${VAR}` interpolation runs
    // BEFORE the seam, so the lookup rides the seam object to reach it.
    env: resolveEnv,
    registerServer(name: string, rawConfig: Record<string, unknown>): () => void {
      let registrations: Config[]
      try {
        registrations = buildRegistrations(
          { mcpServers: { [name]: rawConfig } },
          { env: opts.env ?? lookup.record(), deferStartupConnect: true },
        )
      } catch (cause) {
        ctx.logger.warn(`cc-shell-glue: skipped plugin MCP server "${name}": ${String(cause)}`)
        return () => {}
      }
      if (registrations.length !== 1) {
        ctx.logger.warn(`cc-shell-glue: skipped plugin MCP server "${name}": dropped by config policy`)
        return () => {}
      }
      const config = registrations[0]!
      const serverName = config.serverName

      const registry = ctx.get('mcpConnections') as { entries(): { name: string }[] } | undefined

      const attach = (): (() => void) => {
        const fiber = mount(plugin, config)
        // The activation thenable is always consumed: settle on success, warn
        // on rejection (e.g. a duplicate-namespace reservation), so no
        // unhandled rejection ever escapes the seam.
        const active = Promise.resolve(fiber as unknown as PromiseLike<void>).then(
          () => {},
          error => {
            ctx.logger.warn(`cc-shell-glue: MCP server ${serverName} failed to activate: ${String(error)}`)
          },
        )
        release(serverName, active)
        opts.onRegistered?.(serverName)
        return () => {
          const disposed = Promise.resolve(fiber.dispose()).then(
            () => {},
            error => {
              ctx.logger.warn(`cc-shell-glue: MCP server ${serverName} teardown failed: ${String(error)}`)
            },
          )
          // Written BEFORE disposing: a same-name remount chains behind this
          // dispose-settle promise, not behind the (long-settled) activation.
          release(serverName, disposed)
          void fiber.dispose()
        }
      }

      // Pre-flight collision check (docs/plans/2026-10-23-mcp-mount-singleton.md
      // §C): a name already in the shared root registry is a no-op, never a
      // second process. Round-10: this check runs INSIDE the pending-release
      // deferral below — a rescan rediscovers while the old generation's
      // unregistration is still in flight, and a preflight that ran before the
      // settle would see a phantom entry and skip the fresh registration
      // ("already registered", final registered servers []).
      // BOOT-ORDER CAVEAT: the glue runs plugins.mountAll() (this seam) BEFORE
      // the .mcp.json loop, so on the FIRST preset tree a same-name config
      // server is not registered yet and this check misses it — that collision
      // is still caught by mcp-client's serverName reservation plus the ledger
      // below. This pre-flight mainly covers the SECOND tree's plugin servers
      // and post-boot `/reload-plugins`.
      const mountAfterCollisionCheck = (): (() => void) => {
        if (registry !== undefined && registry.entries().some(entry => entry.name === serverName)) {
          ctx.logger.warn(`cc-shell-glue: skipped plugin MCP server "${serverName}": already registered`)
          return () => {}
        }
        return attach()
      }

      const pending = ledger.get(serverName)
      if (pending === undefined) return mountAfterCollisionCheck()

      // Same-name attach while a previous release is pending: defer behind it
      // (the SAME-OWNER release settles before the collision preflight runs),
      // carrying a cancellation flag their disposer sets — dispose-before-attach
      // disposes the freshly created fiber immediately instead of leaking it.
      let cancelled = false
      let attached: (() => void) | undefined
      void pending.then(() => {
        try {
          if (cancelled) {
            mountAfterCollisionCheck()()
            return
          }
          attached = mountAfterCollisionCheck()
        } catch (error) {
          // Failures PROPAGATE to the log, never a discarded unhandled
          // rejection (round-10): this deferred mount can outlive a teardown
          // that already defeated the owner fiber (a late rescan dispose).
          ctx.logger.warn(`cc-shell-glue: MCP server ${serverName} deferred attach failed: ${String(error)}`)
        }
      })
      return () => {
        if (attached !== undefined) {
          attached()
          return
        }
        cancelled = true
      }
    },
  }
  return seam
}
