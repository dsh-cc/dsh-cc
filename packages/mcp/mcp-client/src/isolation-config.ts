/**
 * The isolation stanza contract and validation for workspace-isolated MCP
 * servers (docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md §1):
 * the plain-object shape mcp-client shares with `@dsh-cc/mcp-config`, its
 * resolve (re-judged at apply like `resolveReconnectPolicy`), argv binding,
 * `${workspace}` sentinel confinement, and every error class the layers
 * throw.
 *
 * @module
 */

import { existsSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { StdioConfig } from './index.ts'
import { expandSentinels } from './isolation-home.ts'

/** The operator-facing isolation stanza (Design §1; plain-object contract shared with `@dsh-cc/mcp-config`). */
export interface McpIsolationConfig {
  /** Isolation mode; only `workspace` exists. */
  mode: 'workspace'
  /** REQUIRED — the per-key home env var name children receive. */
  homeEnv: string
  /** REQUIRED non-empty — the Layer A bootstrap liveness gate. */
  expectTools: string[]
  /** Live processes cap: entries + quarantine + `_bootstrap` (default 8). */
  maxChildren?: number
  /** Idle reaping delay (default 30 min). */
  idleTtlMs?: number
  /** End-to-end workspace acquisition budget incl. spawn+handshake+proof (default 120 s). */
  acquireTimeoutMs?: number
  /** Bounded pin drain for disconnect/reconnect (default 30 s). */
  drainTimeoutMs?: number
  /** Appended LAST per child; `${workspace}` expands to the workspace key. */
  pinArgs?: string[]
  /** Operator config to copy per home (`${USER_HOME}`/`${DSH_HOME}` expand). */
  configSource?: string
  /** Target name inside each home; default: basename of `configSource`. */
  configName?: string
  /** Hard surface filter applied to the surface AND every routed call. */
  denyTools?: string[]
  /** Read-only extras symlinked into each home; `contexts` forbidden (§4 rule 3). */
  homeLinks?: Record<string, string>
}

/** The fully-resolved isolation stanza (defaults materialized, frozen). */
export interface ResolvedIsolationConfig {
  readonly homeEnv: string
  readonly expectTools: readonly string[]
  readonly maxChildren: number
  readonly idleTtlMs: number
  readonly acquireTimeoutMs: number
  readonly drainTimeoutMs: number
  readonly pinArgs: readonly string[]
  readonly configSource: string | undefined
  readonly configName: string | undefined
  /** Names removed from the surface AND hard-erroring when routed. */
  readonly denyTools: ReadonlySet<string>
  readonly homeLinks: Readonly<Record<string, string>>
}

/** The outcome of one mount/reconnect attempt (mirrors ConnectionOutcome). */
export interface IsolationOutcome {
  error?: unknown
}

/** Kill budget for the Layer A bootstrap child after the surface is captured (Design §3 Layer A). */
export const BOOTSTRAP_KILL_BUDGET_MS = 60_000

/**
 * Resolve the isolation stanza of one plugin config, mirroring
 * `resolveReconnectPolicy`'s contract: programmatic construction may bypass
 * Schemastery, so every default and bound is re-judged here and
 * misconfiguration fails THIS instance at load (Design §1). Stdio-only;
 * absent ⇒ `undefined` (today's behavior, bit for bit).
 * @param config - the full plugin config (any transport).
 * @param path - diagnostic prefix naming the config location.
 * @returns the frozen resolved stanza, or `undefined` for non-isolated configs.
 * @throws on every §1 validation error (non-stdio + isolation, non-object,
 *   missing requireds, `expectTools ∩ denyTools`, argv selectors,
 *   `${workspace}` outside `pinArgs`, `contexts`/config-shadow home links).
 */
export function resolveIsolationConfig(config: { transport: string; isolation?: unknown }, path: string): ResolvedIsolationConfig | undefined {
  if (config.transport !== 'stdio') {
    if (config.isolation !== undefined) {
      throw new Error(`${path}: isolation is only valid on stdio transports — a network transport with isolation fails config validation (Design §1)`)
    }
    return undefined
  }
  const raw = config.isolation
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${path}.isolation must be an object form — no string shorthand (Design §1)`)
  }
  const stanza = raw as McpIsolationConfig & Record<string, unknown>
  for (const key of Object.keys(stanza)) {
    if (!['mode', 'homeEnv', 'expectTools', 'maxChildren', 'idleTtlMs', 'acquireTimeoutMs', 'drainTimeoutMs', 'pinArgs', 'configSource', 'configName', 'denyTools', 'homeLinks'].includes(key)) {
      throw new Error(`${path}.isolation.${key} is not an isolation option (Design §1)`)
    }
  }
  if (stanza.mode !== 'workspace') {
    throw new Error(`${path}.isolation.mode must be "workspace" (the only isolation mode, Design §1)`)
  }
  if (typeof stanza.homeEnv !== 'string' || stanza.homeEnv === '') {
    throw new Error(`${path}.isolation.homeEnv is required — without it every child shares one server home and persists activations into the shared registry concurrently (Design §1)`)
  }
  if (!Array.isArray(stanza.expectTools) || stanza.expectTools.length === 0 || stanza.expectTools.some(t => typeof t !== 'string' || t === '')) {
    throw new Error(`${path}.isolation.expectTools is required non-empty — the hard liveness gate against a collapsed (REPL-only) surface (Design §1)`)
  }
  const denyTools = new Set(Array.isArray(stanza.denyTools) ? stanza.denyTools : [])
  for (const denied of denyTools) {
    if (typeof denied !== 'string' || denied === '') {
      throw new Error(`${path}.isolation.denyTools must be a list of non-empty raw tool names`)
    }
    if (stanza.expectTools.includes(denied)) {
      throw new Error(`${path}.isolation: expectTools ∩ denyTools ≠ ∅ ("${denied}") is a mount-time config error (Design §1)`)
    }
  }
  const num = (name: string, value: number | undefined, fallback: number, min: number): number => {
    const resolved = value ?? fallback
    if (!Number.isFinite(resolved) || !Number.isInteger(resolved) || resolved < min) {
      throw new Error(`${path}.isolation.${name} must be an integer ≥ ${min} (got ${String(value)})`)
    }
    return resolved
  }
  const maxChildren = num('maxChildren', stanza.maxChildren, 8, 1)
  const idleTtlMs = num('idleTtlMs', stanza.idleTtlMs, 1_800_000, 1)
  const acquireTimeoutMs = num('acquireTimeoutMs', stanza.acquireTimeoutMs, 120_000, 1)
  const drainTimeoutMs = num('drainTimeoutMs', stanza.drainTimeoutMs, 30_000, 0)
  if (stanza.pinArgs !== undefined && (!Array.isArray(stanza.pinArgs) || stanza.pinArgs.some(a => typeof a !== 'string'))) {
    throw new Error(`${path}.isolation.pinArgs must be a list of strings`)
  }
  if (stanza.configSource !== undefined && typeof stanza.configSource !== 'string') {
    throw new Error(`${path}.isolation.configSource must be a path string`)
  }
  if (stanza.configName !== undefined && (typeof stanza.configName !== 'string' || stanza.configName === '')) {
    throw new Error(`${path}.isolation.configName must be a non-empty filename`)
  }
  const homeLinks: Record<string, string> = {}
  if (stanza.homeLinks !== undefined) {
    if (typeof stanza.homeLinks !== 'object' || stanza.homeLinks === null || Array.isArray(stanza.homeLinks)) {
      throw new Error(`${path}.isolation.homeLinks must be a map of symlink name → target path`)
    }
    for (const [name, target] of Object.entries(stanza.homeLinks)) {
      if (name === 'contexts') {
        throw new Error(`${path}.isolation.homeLinks: "contexts" is forbidden — a user "claude-code.yml" would override the built-in context and could drop single-project mode, defeating the tool-surface guarantee (Design §1, §4 rule 3)`)
      }
      if (stanza.configName !== undefined && name === stanza.configName) {
        throw new Error(`${path}.isolation.homeLinks: "${name}" would shadow the copied config file — homeLinks maps read-only extras only (Design §1)`)
      }
      if (typeof target !== 'string' || target === '') {
        throw new Error(`${path}.isolation.homeLinks."${name}" must be a non-empty target path`)
      }
      homeLinks[name] = target
    }
  }
  return Object.freeze({
    homeEnv: stanza.homeEnv,
    expectTools: Object.freeze([...stanza.expectTools]),
    maxChildren,
    idleTtlMs,
    acquireTimeoutMs,
    drainTimeoutMs,
    pinArgs: Object.freeze([...(stanza.pinArgs ?? [])]),
    configSource: stanza.configSource,
    configName: stanza.configName,
    denyTools,
    homeLinks: Object.freeze(homeLinks),
  })
}

/**
 * Bind an isolated stdio config's argv (Design §1): a declared project
 * selector anywhere in `command`/`args` (`--project` token or `--project=*`)
 * is a mount-time error; a standalone `--project-from-cwd` is stripped (the
 * per-child pin replaces it — sentinel rule respected by construction).
 * @returns the sanitized args list.
 */
export function bindIsolationArgv(config: StdioConfig, path: string): string[] {
  for (const token of [config.command, ...config.args]) {
    if (token === '--project' || token.startsWith('--project=')) {
      throw new Error(
        `${path}: a declared project selector ("${token}") anywhere in command/args is a mount-time error — isolation.pinArgs own the project binding; last-wins precedence would silently defeat the pin (Design §1)`,
      )
    }
  }
  return config.args.filter(arg => arg !== '--project-from-cwd')
}

/** Assert `${workspace}` stays confined to `isolation.pinArgs` (Design §1 sentinel rule). */
export function assertWorkspaceSentinelConfined(config: StdioConfig, iso: ResolvedIsolationConfig, path: string): void {
  const fields: Array<[string, string | undefined]> = [
    ['command', config.command],
    ['cwd', config.cwd],
    ...config.args.map((arg, i): [string, string] => [`args[${i}]`, arg]),
    ...Object.entries(config.env).map(([key, value]): [string, string] => [`env.${key}`, value]),
    ['isolation.configSource', iso.configSource],
    ['isolation.configName', iso.configName],
    ...Object.entries(iso.homeLinks).map(([name, target]): [string, string] => [`isolation.homeLinks.${name}`, target]),
  ]
  for (const [field, value] of fields) {
    if (value !== undefined && value.includes('${workspace}')) {
      throw new Error(`${path}: \${workspace} in ${field} is a mount-time error — the sentinel expands only inside isolation.pinArgs (Design §1)`)
    }
  }
}

/** Mount-time warn for a declared-but-unresolved configSource (Design §6 missing-configuration row). */
export function warnUnresolvedConfigSource(ctx: Context, iso: ResolvedIsolationConfig, label: string): void {
  if (iso.configSource === undefined) return
  if (!existsSync(expandSentinels(iso.configSource))) {
    ctx.logger.warn(`${label}: isolation.configSource "${iso.configSource}" is declared but unresolved — children start with the server's own defaults; expectTools and the binding proof remain the gates (Design §6)`)
  }
}

// ---- Error classes (distinct, test-asserted discriminators) ----

/** Waiters/continuations cancelled by the §3a.8 generation fence. */
export class PoolReplacedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PoolReplacedError'
  }
}

/** §3a.6: routed call during a supervisor reconnect window (retryable). */
export class PoolReconnectingError extends Error {
  readonly retryable = true
  constructor(message: string) {
    super(message)
    this.name = 'PoolReconnectingError'
  }
}

/** §3a.1/4: the whole-acquisition budget (or its signal) died. */
export class PoolAcquireError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PoolAcquireError'
  }
}

/** §5.3: same-name schema drift between the surface generation and the child. */
export class FingerprintMismatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FingerprintMismatchError'
  }
}

/** A denied or unknown raw tool name on an isolated server (§1/§2 hard filter, registry path bound too). */
export class UnknownIsoToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnknownIsoToolError'
  }
}

/** Fail-closed workspace resolution (Design §2): no agent / absent / unresolvable / uncanonicalizable. */
export class WorkspaceResolutionError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'WorkspaceResolutionError'
  }
}

/** An in-flight call ended without a confirmed outcome (Design §2/§6 indeterminate wording). */
export class WriteIndeterminateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WriteIndeterminateError'
  }
}
