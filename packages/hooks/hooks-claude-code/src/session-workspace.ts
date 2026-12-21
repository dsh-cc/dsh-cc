/**
 * Session-workspace resolution for hook dispatch
 * (docs/plans/2026-12-20-web-cc-mode-preset.md §2 items 1+4): the LIVE
 * working-directory projection first, mirroring the non-coalescing idiom of
 * `@dsh-cc/session-cwd/api.ts:47-62` read-for-read — but session-shaped against
 * the bridge's own mount context. The facade is agent-shaped
 * (`resolveSessionCwd(agent)` needs an Agent for realm context) while the
 * agentless dispatch sites hold a `Session`; the underlying
 * `stateOf(session, key)` is session-shaped, so this module reaches the same
 * projections registry through the bridge ctx and reads the same state. It is
 * deliberately NOT a second resolution path: same registry, same key, same
 * null-vs-undefined distinction, same header fallback.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'

/**
 * Structural face of the upstream `sessionProjections` registry, copied from
 * `@dsh-cc/session-cwd/api.ts` so the bridge reads the identical state without
 * taking a new package dependency.
 */
interface SessionProjectionsLike {
  /** Sync, undefined-able cold read of one projection unit. */
  stateOf(session: Session, key: 'workingDirectory'): unknown
}

/**
 * The resolution outcome for one dispatch (§2 item 4). `absent` is true ONLY
 * for the genuinely-absent state — a registered live projection whose state is
 * `null` — and is the run point's skip signal. An unresolvable legacy path (no
 * `workingDirectory` service, an unregistered key, an uncommitted header)
 * yields `absent: false` with an undefined `workspace`: that realm keeps its
 * established behavior (the executor's own default workdir), never a skip.
 */
export interface HookWorkspaceResolution {
  /** The resolved session workspace, or `undefined` when unresolvable. */
  workspace: string | undefined
  /** Whether the session's workspace is genuinely ABSENT (null live projection). */
  absent: boolean
}

/**
 * Resolve the hook's session workspace without coalescing (the non-coalescing
 * idiom of `@dsh-cc/session-cwd/api.ts:47-62`):
 * - the harness `workingDirectory` service is present in the realm → the live
 *   `workingDirectory` projection: a string is the live workspace (the header's
 *   INITIAL value, or a later `workspace-root/change` move — the header can
 *   mask the move, which is why the projection resolves FIRST);
 * - the projection's state is `null` → authoritative absence (no committed
 *   workspace): `absent: true` — the header and the process cwd must NOT
 *   supersede it;
 * - the projection read is `undefined` (key unregistered in this realm), or no
 *   `workingDirectory` service is mounted at all → the committed session
 *   header cwd, exactly as before this fix (bare/TUI-class realms keep their
 *   established behavior).
 *
 * Never throws: an un-injected service access throws on the property read, so
 * the whole reach is guarded like the facade's. No process-level fallback ever
 * enters.
 * @param ctx - the bridge's own mount context.
 * @param session - the session whose workspace resolves the hook's cwd.
 * @returns the resolution outcome.
 */
export function resolveHookWorkspace(ctx: Context, session: Session): HookWorkspaceResolution {
  try {
    const service = ctx.get('workingDirectory')
    if (service !== undefined) {
      const projections = ctx.get('sessionProjections') as SessionProjectionsLike | undefined
      const value = projections?.stateOf(session, 'workingDirectory')
      if (value !== undefined) {
        return typeof value === 'string'
          ? { workspace: value, absent: false }
          : { workspace: undefined, absent: true }
      }
    }
  } catch {
    // Un-injected service access throws; degrade to the committed header value.
  }
  return { workspace: session.header.cwd, absent: false }
}
