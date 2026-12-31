/**
 * Normalize a persisted tool restriction by dropping names that the current
 * harness line REMOVED (no reserve, no registry row — never admitted again).
 *
 * The 0.3.0 → 0.4.0-rc.1 migration removed the entire workflow/Ralph engine:
 * `@dsh-cc/tool-ralph` and `@dsh-cc/tool-workflow` no longer exist, so pins
 * captured before the migration can carry `allow: ['workflow']` /
 * `deny: ['workflow']` /
 * `allow: ['ralph']`.
 *
 * Semantics (codex r1 #5, frozen here):
 * - Removing a name from an ALLOW list shrinks capability only. An emptied
 *   `allow` is pinned explicitly as `{ allow: [] }` (deny-all) — silently
 *   widening would violate the pin's intent.
 * - Removing a name from a DENY list *widens* permissions for survivors
 *   only. A DENY-only-'workflow' mask normalizes to `{}` (omitted), because
 *   the previous catch-all was guarding a tool that no longer exists.
 * - Any other unavailable name keeps cold-resume fail-closed
 *   (`PINNED_TOOL_UNAVAILABLE`) — only these retired ids get silent-drop.
 *
 * Why strict here, lenient at task-spawn: a persisted pin is trusted
 * evidence that a real subagent once ran with this filter; dropping silently
 * records the robot surgery honestly. A raw `restrict()` caller (coordinator
 * masks, harness child-composition seams) is out of scope — config authors
 * fix their input at the source.
 *
 * @module @dsh-cc/subagent-resume-pins/normalize-tool-filter
 */

import type { ToolRestriction } from '@dsh-cc/claude-code-agents'

/** Names whose tools were REMOVED by the harness — never registrable again. */
export const REMOVED_TOOL_NAMES: readonly string[] = ['workflow', 'ralph'] as const

const REMOVED = new Set(REMOVED_TOOL_NAMES)

/**
 * Normalize one persisted pin's filter for gate evaluation and resumed
 * restrict-mask restoration. See the module docstring for the empty-allow /
 * empty-deny semantics.
 */
export function normalizeRemovedToolNames(filter: ToolRestriction): ToolRestriction {
  const clean = (names: readonly string[] | undefined): readonly string[] | undefined => {
    if (names === undefined) return undefined
    return names.filter(name => !REMOVED.has(name))
  }
  const allow = clean(filter.allow)
  const deny = clean(filter.deny)
  return {
    ...(allow !== undefined ? { allow } : {}),
    ...(deny !== undefined && deny.length > 0 ? { deny } : {}),
  }
}
