/**
 * The Task tool's discovery-workspace resolution (design
 * docs/plans/2026-12-20-web-cc-mode-preset §5, `discoveryWorkspace: live`):
 * definition discovery, catalog generation and the background-start resume-pin
 * capture resolve ONE non-coalescing live workspace — the session's committed
 * `workingDirectory` projection — instead of `cwdOf(agent)`
 * (`header.cwd ?? process.cwd()`), so a moved session's definitions follow the
 * move and an unassigned session never inherits the LAUNCH directory's agents.
 *
 * The resolution idiom is the non-coalescing one of
 * `hooks-claude-code/src/session-workspace.ts` read-for-read (same registry,
 * same key, same null-vs-undefined distinction, same header fallback — the
 * header is the projection's INITIAL value): the harness `workingDirectory`
 * service present in the realm → the live `workingDirectory` projection; a
 * `null` state is AUTHORITATIVE absence (no committed workspace — the header
 * and the process cwd must not supersede it); an unregistered key (or no
 * service at all) degrades to the committed header cwd. No process-level
 * fallback ever enters: absent config keeps today's behavior untouched.
 *
 * @module @dsh-cc/subagent-task/discovery-workspace
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** The pin's workspace for one spawn (design §5 resume-pin fold). */
export function pinWorkspaceOf(
  request: { readonly cwd?: string; readonly captureWorkspace?: string | null },
  parent: Agent,
  legacyCwdOf: (agent: Agent) => string,
): string | undefined {
  if (request.cwd !== undefined) return request.cwd
  const live = request.captureWorkspace
  if (live === null) return undefined
  return live ?? legacyCwdOf(parent)
}

/** The explicit capture-warning when a genuinely-absent workspace skips the pin. */
export const PIN_NO_WORKSPACE_SKIP =
  'skipped: no committed session workspace (the pin must not record the launch directory)'

/** Structural face of the upstream `sessionProjections` registry. */
interface SessionProjectionsLike {
  /** Sync, undefined-able cold read of one projection unit. */
  stateOf(session: unknown, key: 'workingDirectory'): unknown
}

/** The config value (`TaskPluginConfig.discoveryWorkspace`) that arms the live resolution. */
export type DiscoveryWorkspaceMode = 'live'

/**
 * One dispatch's discovery-workspace resolution.
 * - `cwd` is the resolved absolute workspace;
 * - `absent === true` is the GENUINELY-ABSENT case (`cwd` is undefined): a
 *   live-mode resolution found no committed workspace at all (null projection,
 *   no header value). Under Goal 0 a session whose committed workspace IS the
 *   deployment default carries that directory in the projection, so absence
 *   never keys on the path — it keys on the state being unassigned.
 */
export interface DiscoveryWorkspaceResolution {
  /** The resolved workspace (undefined exactly when `absent`). */
  readonly cwd: string | undefined
  /** Whether the session's workspace is genuinely ABSENT (live mode only). */
  readonly absent: boolean
}

/**
 * Resolve the session workspace for one dispatch.
 * @param ctx - the Task plugin's context (service reads are guarded).
 * @param agent - the calling agent.
 * @param live - whether `discoveryWorkspace: 'live'` is configured.
 * @returns the resolution outcome; `absent: true` is the suppression signal
 *   (the project leg of discovery stops entirely — a server session never
 *   inherits a DIFFERENT workspace's agents).
 *
 * Never throws: an un-injected service access throws on the property read, so
 * the whole reach is guarded; the TUI lane (legacy realms without the
 * `workingDirectory` service) resolves the committed header cwd exactly as
 * before.
 */
export function resolveLiveDiscoveryWorkspace(
  ctx: Context,
  agent: Agent,
  live: boolean,
): DiscoveryWorkspaceResolution {
  if (!live) return { cwd: legacyHeaderOrProcess(agent), absent: false }
  try {
    const service = ctx.get('workingDirectory')
    if (service !== undefined) {
      const projections = ctx.get('sessionProjections') as SessionProjectionsLike | undefined
      const value = projections?.stateOf(agent.session, 'workingDirectory')
      // A registered projection whose state is `null` is authoritative absence
      // (no committed workspace): the header must NOT supersede it (the
      // suppression target is the launch directory read under `cwdOf`'s
      // process-cwd fallback). `undefined` means the key is unregistered in
      // this realm — only then does the resolution fall through to the header.
      if (value !== undefined) {
        return typeof value === 'string' ? { cwd: value, absent: false } : { cwd: undefined, absent: true }
      }
    }
  } catch {
    // Un-injected service access throws; degrade to the committed header value.
  }
  const header = agent.session.header.cwd
  return header === undefined ? { cwd: undefined, absent: true } : { cwd: header, absent: false }
}

/**
 * Today's resolution, verbatim (`upstream memory/src/paths.ts:206-208`: the
 * session's bound cwd, falling back to the process cwd when the header carries
 * none). Kept local so the live-mode fall-through can never accidentally pick
 * it up: legacy mode ONLY.
 */
function legacyHeaderOrProcess(agent: Agent): string {
  return agent.session.header.cwd ?? process.cwd()
}
