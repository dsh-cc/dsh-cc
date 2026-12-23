/**
 * Layer C executors for workspace-isolated MCP servers (Design §2, §3 Layer
 * C, §5.3): every routed call resolves the calling agent's committed
 * workspace, acquires the pinned child, awaits any `tools/listChanged`
 * refresh, fingerprint-checks, and calls with `toolCallTimeoutMs`. Two
 * caller classes share it: bridged tool bodies (agent from the fork's
 * execution-identity async-local) and the registry control (explicit
 * `{ agent }`; contextless calls fail closed). The `denyTools` hard filter
 * binds both paths — it is the security boundary for the deny trio.
 *
 * @module
 */

import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { currentToolExecution } from '@dsh-cc/tools'
import type { ToolDefinition } from '@dsh-cc/tools'
import type { StdioConfig } from './index.ts'
import { callToolUncached } from './tools.ts'
import { mcpResultToToolResult } from './tool-result.ts'
import type { ToolBridgeOptions } from './tools.ts'
import { canonicalizeWorkspaceKey } from './isolation-binding.ts'
import {
  type ResolvedIsolationConfig,
  FingerprintMismatchError,
  PoolAcquireError,
  PoolReconnectingError,
  UnknownIsoToolError,
  WorkspaceResolutionError,
  WriteIndeterminateError,
} from './isolation-config.ts'
import { isAbortOrTimeout, resultText, waitWithSignal } from './isolation-spawn.ts'
import { resolveIsolationWorkspace } from './isolation-session-workspace.ts'
import type { IsolationAgentLike } from './isolation-session-workspace.ts'

/** The structural face of a pinned pool entry the router drives (a PoolEntry satisfies it). */
export interface RoutableEntry {
  readonly key: string
  readonly label: string
  down: boolean
  client: Client | undefined
  fingerprints: Map<string, string> | undefined
  refresh: Promise<void> | undefined
  inFlight: Set<AbortController>
  forceAborted: boolean
}

/** Acquired entry + its pin release. */
export interface PinnedRoutable {
  entry: RoutableEntry
  release: () => void
}

/** Deferred lookups into the pool's Layer A surface identity data. */
export interface RouterSurfaceAccessor {
  surfaceNames(): Set<string>
  surfaceFingerprints(): Map<string, string>
}

/** Router dependencies: pool-captured data + the acquire channel. */
export interface IsolationRouterDeps extends RouterSurfaceAccessor {
  config: StdioConfig
  iso: ResolvedIsolationConfig
  label: string
  /** Layer B acquisition (§3a.1–4), bound to the pool. */
  acquirePinned(wsKey: string, signal: AbortSignal): Promise<PinnedRoutable>
}

/**
 * The Layer C router for one mounted isolated server. Purely procedural: it
 * holds no mutable state of its own (all state lives on the pool/record).
 */
export class IsolationRouter {
  constructor(private readonly deps: IsolationRouterDeps) {}

  private get label(): string {
    return this.deps.label
  }

  /**
   * The Layer A executor factory (tools.ts seam): each surface tool's body
   * resolves the caller's execution identity and routes through this pool.
   * Result mapping shares `mcpResultToToolResult` with the classic bridge.
   */
  createRoutingExecutor(rawName: string, taskRequired: boolean, opts: ToolBridgeOptions): ToolDefinition['execute'] {
    return async (args, exec) => {
      if (taskRequired) {
        throw new Error(`Tool "${rawName}" requires task-based execution, which this bridge does not support`)
      }
      // Bridged tool bodies ride the fork's execution-identity async-local
      // (§2): the agent loop supplies `agent` on every batch input.
      const agent = currentToolExecution()?.agent
      const argsObj = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>
      const result = await this.routeCall(rawName, argsObj, {
        agent,
        signal: exec.signal,
        timeoutMs: opts.toolCallTimeoutMs,
      })
      return mcpResultToToolResult(result, rawName)
    }
  }

  /**
   * The registry-path control (§2): the denyTools hard filter and surface
   * membership bind here too (the filter is the security boundary). An
   * isolated registry call requires the caller `{ agent }` context.
   */
  async registryCallTool(
    rawName: string,
    args: Record<string, unknown>,
    options: { agent?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Record<string, unknown>> {
    if (!this.deps.surfaceNames().has(rawName)) {
      const reason = this.deps.iso.denyTools.has(rawName)
        ? 'hard-filtered by isolation.denyTools (§1: the filter is the security boundary and binds this path too)'
        : 'not on the Layer A surface'
      throw new UnknownIsoToolError(`${this.label}: unknown tool "${rawName}" on isolated server "${this.deps.config.serverName}" — ${reason}`)
    }
    if (options.agent === undefined) {
      throw new WorkspaceResolutionError(`${this.label}: registry callTool on an isolated server requires the caller agent context ({ agent }) — fail closed (Design §2)`)
    }
    return await this.routeCall(rawName, args, {
      agent: options.agent,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    })
  }

  /**
   * Route one call to the calling session's committed-workspace child
   * (§2/§3 Layer C): resolve (fail-closed classes) → canonicalize → acquire
   * → refresh-wait (dispatch suspension, §3a.6) → fingerprint-check (§5.3) →
   * call with `toolCallTimeoutMs`. The denyTools hard filter binds this path.
   */
  async routeCall(
    rawName: string,
    argsObj: Record<string, unknown>,
    options: { agent: unknown; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    if (this.deps.iso.denyTools.has(rawName)) {
      throw new UnknownIsoToolError(`${this.label}: unknown tool "${rawName}" on isolated server "${this.deps.config.serverName}" — hard-filtered by isolation.denyTools`)
    }
    const workspace = this.resolveCall(options.agent)
    const wsKey = await this.canonicalizeCallWorkspace(workspace)
    const signal = options.signal ?? new AbortController().signal
    const pinned = await this.deps.acquirePinned(wsKey, signal)
    const entry = pinned.entry
    try {
      // §3a.6: dispatch suspends on a tools/listChanged refresh.
      if (entry.refresh !== undefined) {
        await waitWithSignal(entry.refresh, signal, () => new PoolAcquireError(`${entry.label}: caller signal aborted while waiting for a tools/listChanged refresh`))
      }
      if (entry.down || entry.client === undefined) {
        throw new PoolReconnectingError(`${entry.label}: server "${this.deps.config.serverName}" workspace "${wsKey}" reconnecting — retry the call`)
      }
      this.checkFingerprint(entry, rawName, wsKey)
      const controller = new AbortController()
      entry.inFlight.add(controller)
      const onAbort = (): void => { controller.abort(signal.reason) }
      signal.addEventListener('abort', onAbort, { once: true })
      try {
        const result = await callToolUncached(entry.client, rawName, argsObj, controller.signal, options.timeoutMs ?? this.deps.config.toolCallTimeoutMs)
        if (result.isError === true) {
          const text = resultText(result as Record<string, unknown>)
          throw new Error(text || `mcp tool "${rawName}" failed`)
        }
        return result as Record<string, unknown>
      } catch (error) {
        if (entry.forceAborted || isAbortOrTimeout(error)) {
          // §2/§6: write indeterminacy is stated, not hidden.
          throw new WriteIndeterminateError(
            `${entry.label}: the call to "${rawName}" on workspace "${wsKey}" ended without a confirmed result (${entry.forceAborted ? 'pool teardown force-retired the entry' : String(error)}) — the underlying write may be absent, partial, or fully applied; re-read the target before retrying`,
          )
        }
        throw error
      } finally {
        signal.removeEventListener('abort', onAbort)
        entry.inFlight.delete(controller)
      }
    } finally {
      pinned.release()
    }
  }

  /** §5.3: same-name changed schema rejects before forwarding (mismatch ⇒ closed error with the reconnect hint). */
  private checkFingerprint(entry: RoutableEntry, rawName: string, wsKey: string): void {
    const surface = this.deps.surfaceFingerprints().get(rawName)
    const child = entry.fingerprints?.get(rawName)
    // A removed downstream tool (child fingerprint absent) falls through and
    // fails at the child with its own unknown-tool error (§5.2).
    if (surface === undefined || child === undefined) return
    if (surface !== child) {
      throw new FingerprintMismatchError(
        `${this.label}: tool "${rawName}" on workspace "${wsKey}": surface snapshot differs from the child's schema — /mcp reconnect refreshes (§5.3 fingerprint guard)`,
      )
    }
  }

  /** §2 fail-closed resolution classes (never process.cwd()). */
  private resolveCall(agent: unknown): string {
    if (agent === undefined || agent === null) {
      throw new WorkspaceResolutionError(`${this.label}: an isolated server call requires the calling agent's execution identity — fail closed (no agent on this call)`)
    }
    const resolution = resolveIsolationWorkspace(agent as IsolationAgentLike)
    if (resolution.absent) {
      throw new WorkspaceResolutionError(`${this.label}: the calling session's workspace is genuinely absent (workingDirectory projection is null) — fail closed`)
    }
    if (resolution.workspace === undefined) {
      throw new WorkspaceResolutionError(`${this.label}: the calling session's committed workspace cannot be resolved (no projection, no header cwd) — fail closed`)
    }
    return resolution.workspace
  }

  private async canonicalizeCallWorkspace(workspace: string): Promise<string> {
    try {
      return await canonicalizeWorkspaceKey(workspace)
    } catch (error) {
      throw new WorkspaceResolutionError(`${this.label}: workspace "${workspace}" cannot be canonicalized (realpath failed) — fail closed`, { cause: error })
    }
  }
}
