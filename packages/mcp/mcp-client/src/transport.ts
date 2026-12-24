/**
 * Transport factory: creates the appropriate MCP transport based on the
 * plugin's resolved config. Stdio spawns a child process (with credential
 * scrubbing); Streamable HTTP and SSE connect to a URL, optionally through the
 * credentials-backed OAuth provider.
 *
 * @module
 */

import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import type { Context } from '@deepseek-ai/cordis'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import type { Config } from './index.ts'
import { CredentialsOAuthClientProvider } from './auth.ts'
import type { OAuthConfig } from './auth.ts'
import { attachStdioStderrDrain } from './stdio-stderr.ts'

/**
 * The launcher-provided launch-environment snapshot, typed structurally: this
 * package does not declare a dependency on `@deepseek-ai/dsh-launch-environment`
 * (declaring one rides the lockfile), so the snapshot is read from its
 * documented context key under this local shape. Semantics mirror the
 * harness's `launchEnvironmentOf(ctx)`: the launcher-provided snapshot when
 * present, otherwise the inherited process environment as the sole layer.
 */
interface LaunchEnvironmentSnapshotLike {
  getFrom(name: string, sources: readonly ('process' | 'project-env' | 'user-env')[]): { value: string } | undefined
}

/** Layers trusted for MCP session values (design 2026-12-20-web-cc-mode-preset §4): inherited process env and the user-home `.env`; the launch-directory `.env` is excluded. */
const MCP_ENV_SOURCES = ['process', 'user-env'] as const

/**
 * The provenance-filtered per-name env lookup for the stdio child base env
 * (design §4): a launch-directory `.env` value never reaches an MCP child's
 * environment.
 */
function provenancedGet(ctx: Context | undefined): (name: string) => string | undefined {
  const snapshot = ctx?.get('launchEnvironment') as LaunchEnvironmentSnapshotLike | undefined
  if (snapshot === undefined) return name => process.env[name]
  return name => snapshot.getFrom(name, MCP_ENV_SOURCES)?.value
}

/**
 * The subprocess seam's scrubbed parent env (credential-shaped and stale
 * `DSH_*` names dropped), plus the spec's explicit env, plus one EXPLICIT
 * override per SDK default-inherited name (design 2026-12-20-web-cc-mode-preset
 * §4): the MCP SDK owns the spawn and merges its own `getDefaultEnvironment()`
 * — which reads `process.env` directly — under this record, so every
 * default-inherited name is pinned here from the provenance-filtered lookup
 * (a launch-`.env` value can never re-enter); a lookup miss pins the EMPTY
 * string with a debug log rather than leaving the merge to the SDK.
 * `PATH`-class names must resolve in the allowed layers BEFORE any spawn —
 * never an empty `PATH`.
 */
function buildChildEnv(ctx: Context | undefined, extra: Record<string, string>): Record<string, string> {
  const fromAllowed = provenancedGet(ctx)
  for (const name of DEFAULT_INHERITED_ENV_VARS) {
    if (name !== 'PATH') continue
    if (fromAllowed(name) === undefined || fromAllowed(name) === '') {
      throw new Error(`mcp-client: refusing to spawn an MCP stdio child — "${name}" is unavailable in the allowed launch-environment layers`)
    }
  }
  const env = { ...scrubbedParentEnv(), ...extra }
  for (const name of DEFAULT_INHERITED_ENV_VARS) {
    if (name in extra) continue // an explicit config value always wins
    const value = fromAllowed(name)
    if (value === undefined) {
      env[name] = ''
      ctx?.logger.debug(`mcp-client: launch-environment miss for SDK-inherited "${name}" — pinning the empty string so no ambient value re-enters`)
    } else {
      env[name] = value
    }
  }
  return env
}

/**
 * Build the credentials-backed OAuth provider for a network transport.
 * @param ctx - Cordis context carrying the `credentials` service.
 * @param serverName - server namespace used to derive credential references.
 * @param oauth - resolved OAuth configuration.
 * @returns the MCP SDK `OAuthClientProvider` implementation.
 */
export function buildAuthProvider(ctx: Context, serverName: string, oauth: OAuthConfig): CredentialsOAuthClientProvider {
  return new CredentialsOAuthClientProvider(ctx, serverName, oauth)
}

/** Optional transport construction inputs. */
export interface TransportContext {
  /** Cordis context used to build the credentials-backed OAuth provider. */
  ctx?: Context
  /** A pre-built OAuth provider; takes precedence over `ctx` for network configs. */
  authProvider?: CredentialsOAuthClientProvider
  /**
   * Directory for captured stdio stderr (`<serverName>.log`). Tests inject a
   * tmpdir so e2e cannot touch the developer's `$DSH_HOME`. Omission uses
   * `$DSH_HOME/mcp-logs` (or `~/.dsh/mcp-logs`).
   */
  logDir?: string
  /**
   * Size cap in bytes for stdio stderr log rotation (one `.log.1` backup).
   * Tests inject a small cap so rotation is observable; `<= 0` disables
   * rotation. Omission uses `STDIO_LOG_MAX_BYTES` (4 MiB).
   */
  maxBytes?: number
}

/**
 * Create an MCP transport from the resolved plugin config.
 *
 * @param config - Resolved plugin config discriminated on `transport`.
 * @param transportCtx - Optional context, pre-built OAuth provider, and
 *   stdio log directory; omit to skip OAuth and use the default log dir.
 * @returns A connected-ready MCP Transport (stdio, Streamable HTTP, or SSE).
 */
export function createTransport(config: Config, transportCtx?: TransportContext): Transport {
  switch (config.transport) {
    case 'stdio': {
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        env: buildChildEnv(transportCtx?.ctx, config.env),
        cwd: config.cwd,
        stderr: 'pipe',
      })
      attachStdioStderrDrain(transport, config.serverName, transportCtx?.logDir, transportCtx?.maxBytes)
      return transport
    }
    case 'streamable-http':
      return new StreamableHTTPClientTransport(
        new URL(config.url),
        transportOptions(config, transportCtx),
      ) as Transport
    case 'sse':
      /* oxlint-disable-next-line no-deprecated -- SSE support is a required
         Claude Code parity surface; the SDK deprecates it only because
         Streamable HTTP is preferred for new servers. */
      return new SSEClientTransport(
        new URL(config.url),
        transportOptions(config, transportCtx),
      )
  }
}

/** Build the SDK transport options, wiring OAuth when configured. */
function transportOptions(config: Extract<Config, { transport: 'streamable-http' | 'sse' }>, transportCtx: TransportContext | undefined) {
  const opts: { requestInit: RequestInit; authProvider?: OAuthClientProvider } = {
    requestInit: { headers: config.headers },
  }
  if (config.oauth !== undefined) {
    const provider = transportCtx?.authProvider
      ?? (transportCtx?.ctx !== undefined ? buildAuthProvider(transportCtx.ctx, config.serverName, config.oauth) : undefined)
    if (provider === undefined) {
      throw new Error(`mcp-client(${config.serverName}): oauth requires the credentials service to be available`)
    }
    opts.authProvider = provider
  }
  return opts
}
