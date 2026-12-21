/**
 * The web-only Task policies (design docs/plans/2026-12-20-web-cc-mode-preset
 * §1/§5), threaded from `TaskPluginConfig` onto the registered tool.
 *
 * Every field is optional and ABSENT means today's behavior, which is what
 * keeps the TUI and VWA lanes unchanged by construction: the web wrapper is
 * the only place that sets them.
 *
 * @module @dsh-cc/subagent-task/lane-policy
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AgentDefinition } from '@dsh-cc/claude-code-agents'
import { WORKTREE_ISOLATION_REFUSED } from './ephemeral-dispatch.ts'
import { resolveLiveDiscoveryWorkspace, type DiscoveryWorkspaceMode } from './discovery-workspace.ts'

export interface TaskArgs {
  /** The CC agent type to dispatch to; omit for a plain spawn. */
  subagent_type?: string
  /** A short (3-5 word) task label, persisted with the child run. */
  description: string
  /** The task text delivered as the child's first user message. */
  prompt: string
  /**
   * Start the child as a durable background agent and return immediately with
   * its agent id; the child's report/finish notice arrives as a waking message.
   * Default false (foreground, wait for the final text).
   */
  run_in_background?: boolean
}

/** The lane policies a registered Task tool carries. */
export interface TaskToolOptions {
  /**
   * `'refuse'`: ANY resolved definition declaring `isolation: worktree` —
   * plugin, project and user sources alike — is refused at dispatch BEFORE
   * tool preloading or any Git activity. The ephemeral rejection is separate
   * and stays as-is on both lanes.
   */
  readonly worktreeIsolation?: 'refuse'
  /**
   * `'live'`: definition discovery, the catalog and the resume-pin capture
   * resolve ONE non-coalescing live workspace (the session's committed
   * working-directory projection), never `header.cwd ?? process.cwd()`; a
   * session with no committed workspace suppresses the file layer entirely.
   */
  readonly discoveryWorkspace?: DiscoveryWorkspaceMode
}

/**
 * Enforce the lane's worktree refusal for one resolved definition.
 * @param options - the registered tool's lane policies.
 * @param definition - the definition about to be dispatched.
 */
export function assertWorktreeIsolationAllowed(
  options: TaskToolOptions,
  definition: AgentDefinition,
): void {
  if (options.worktreeIsolation === 'refuse' && definition.isolation === 'worktree') {
    throw new Error(WORKTREE_ISOLATION_REFUSED)
  }
}

/** The lane-policy half of `TaskPluginConfig` (the web wrapper sets these). */
export interface TaskLaneConfig {
  /** Refuse `isolation: worktree` for EVERY resolved definition at dispatch. */
  readonly worktreeIsolation?: 'refuse'
  /**
   * Trusted-only actor contract: the gate reads `trustedSection('actor-contract')`
   * and installs NO settings section, so a launch-cwd project/local pattern
   * cannot influence the child persona. Absent = today's merged reader.
   */
  readonly actorContract?: 'trusted'
  /** Resolve ONE live workspace for discovery, the catalog and the resume pin. */
  readonly discoveryWorkspace?: 'live'
}

/** One dispatch's lane resolution: the discovery root and the pin's workspace marker. */
export interface DispatchWorkspace {
  /** Resolved live workspace, or `undefined` when none is committed. */
  readonly cwd: string | undefined
  /** Threaded into the pin capture; `null` marks genuinely-absent. */
  readonly captureWorkspace: string | null | undefined
}

/**
 * Resolve this dispatch's workspace once (design §5 `discoveryWorkspace: live`).
 * @param ctx - host context.
 * @param agent - the calling agent.
 * @param options - the registered tool's lane policies.
 */
export function dispatchWorkspace(
  ctx: Context,
  agent: Agent,
  options: TaskToolOptions,
): DispatchWorkspace {
  const live = options.discoveryWorkspace === 'live'
  const workspace = resolveLiveDiscoveryWorkspace(ctx, agent, live)
  return {
    cwd: workspace.cwd,
    captureWorkspace: live ? workspace.cwd ?? null : undefined,
  }
}
