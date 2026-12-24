/**
 * Session-workspace resolution for the workspace-isolation pool
 * (docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md §2): the calling
 * agent's committed workspace resolves the pool key for every routed call.
 *
 * DESIGN-NOTE AMENDMENT (pre-authorized, implementation plan hazard 2): the
 * converged design names `@dsh-cc/session-cwd` as the resolution path, but a
 * new runtime workspace dependency for `mcp-client` rides the lockfile
 * importer, which purges module dirs in this environment. This module takes
 * the STRUCTURAL REACH instead — no `@dsh-cc/session-cwd` package dependency —
 * mirroring `packages/hooks/hooks-claude-code/src/session-workspace.ts`
 * semantics EXACTLY, agent-shaped (that module's own contract: same registry,
 * same key, same null-vs-undefined distinction, same header fallback; it is
 * deliberately not a second resolution path):
 *
 * - the harness `workingDirectory` service is present in the realm and the
 *   `workingDirectory` projection key is registered → the live projection
 *   value wins: a string is the live workspace (the header's INITIAL value, or
 *   a later `workspace-root/change` move — the header can mask the move, which
 *   is why the projection resolves FIRST; Design §2 "mid-flight moves
 *   followed");
 * - the registered projection state is `null` → genuinely absent (fail
 *   closed): `absent: true` — the header and the process cwd must NOT
 *   supersede it;
 * - the projection read is `undefined` (key unregistered in this realm), no
 *   `workingDirectory` service is mounted, or service access throws → the
 *   committed session header cwd, exactly as before (#504 Goal 0: a
 *   no-explicit-location web session is not fail-closed — the harness
 *   committed the deployment default as its header cwd and routes there);
 * - NEVER `process.cwd()`.
 *
 * Duplication + drift risk is acknowledged by the amendment: the reach is
 * semantically identical but structurally second.
 *
 * @module
 */

/** Structural face of the upstream `sessionProjections` registry (the reach). */
interface SessionProjectionsLike {
  /** Sync, undefined-able cold read of one projection unit. */
  stateOf(session: unknown, key: 'workingDirectory'): unknown
}

/**
 * Structural face of the harness `Agent` the pool resolves against. The full
 * type lives behind `@deepseek-ai/dsh-agent`; the resolver only touches
 * `ctx` and `session.header.cwd`, exactly like the hooks bridge.
 */
export interface IsolationAgentLike {
  readonly ctx: {
    get(name: 'workingDirectory' | 'sessionProjections'): unknown
  }
  readonly session: {
    readonly header: { cwd?: string }
  }
}

/** The resolution outcome for one routed call (Design §2). */
export interface IsolationWorkspaceResolution {
  /** The resolved committed workspace, or `undefined` when unresolvable. */
  workspace: string | undefined
  /**
   * Whether the session's workspace is genuinely ABSENT (registered live
   * projection state `null`). Fail-closed callers must NOT supersede it with
   * the header or the process cwd.
   */
  absent: boolean
}

/**
 * Resolve the calling agent's committed workspace, projection-first
 * (never `process.cwd()`). Never throws: every cordis access is guarded, so a
 * bare/TUI-class agent face degrades to the committed header cwd.
 * @param agent - the calling agent (execution identity).
 * @returns the resolution outcome.
 */
export function resolveIsolationWorkspace(agent: IsolationAgentLike): IsolationWorkspaceResolution {
  try {
    const service = agent.ctx.get('workingDirectory')
    if (service !== undefined) {
      const projections = agent.ctx.get('sessionProjections') as SessionProjectionsLike | undefined
      const value = projections?.stateOf(agent.session, 'workingDirectory')
      if (value !== undefined) {
        // A registered projection whose state is `null` is authoritative
        // absence; the header and process cwd must not supersede it.
        return typeof value === 'string'
          ? { workspace: value, absent: false }
          : { workspace: undefined, absent: true }
      }
    }
  } catch {
    // Un-injected service access throws; degrade to the committed header value.
  }
  return { workspace: agent.session.header.cwd, absent: false }
}
