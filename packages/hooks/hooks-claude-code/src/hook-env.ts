/**
 * The bridge's provenance-filtered environment lookup and the CONSTRUCTED hook
 * child environment (docs/plans/2026-12-20-web-cc-mode-preset.md §2 items 7+8):
 * on a web server the ambient environment includes launch-`.env` values the
 * operator never intended as session trust, so every ambient read — the
 * behavioral cap reads AND the spawned hook's environment — resolves through
 * one lookup restricted to `['process', 'user-env']` provenance (the §4
 * contract), and the hook child's environment is constructed from that lookup
 * with explicit tombstones, never inherited raw.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'

/**
 * Structural face of the harness launch-environment snapshot
 * (`util/launch-environment` — not a dependency of this package; the
 * `ctx.launchEnvironment` slot it fills at boot is read positionally). The
 * snapshot records which layer supplied each value at LAUNCH, so a later
 * materialized or mutated ambient value cannot change provenance.
 */
interface LaunchEnvironmentLike {
  /**
   * Resolve one name only from the allowed sources, canonical trust order.
   * @param name - the variable name.
   * @param sources - the layers allowed.
   * @returns the winning entry, or `undefined` when no allowed layer supplies it.
   */
  getFrom(name: string, sources: readonly string[]): { value: string; source: string } | undefined
}

/**
 * The per-name provenance-filtered lookup: `get` answers only from the
 * `['process', 'user-env']` layers — a launch-directory `.env` provenance is
 * excluded. Mirrors §4's single lookup object; the bridge owns one instance,
 * built in apply().
 */
export interface FilteredEnvLookup {
  /**
   * @param name - the variable name.
   * @returns the filtered value, or `undefined` when the allowed layers do not
   * supply it (including a poisoned launch-`.env` value).
   */
  get(name: string): string | undefined
}

/** The layers the bridge's filtered lookup admits (§4 contract). */
const ALLOWED_SOURCES: readonly string[] = ['process', 'user-env']

/**
 * Build the bridge's provenance-filtered lookup over the launcher's
 * `launchEnvironment` snapshot. When no launcher provided one (bare/test
 * contexts), the fallback mirrors `launchEnvironmentOf`'s own: the ambient
 * environment as the sole `'process'` layer — equivalent to today's direct
 * read on a snapshot-less lane, so TUI-local behavior is unchanged.
 * @param ctx - the bridge's mount context.
 * @returns the filtered lookup shared by every ambient read below.
 */
export function createFilteredEnvLookup(ctx: Context): FilteredEnvLookup {
  let snapshot: LaunchEnvironmentLike | undefined
  try {
    snapshot = ctx.get('launchEnvironment') as LaunchEnvironmentLike | undefined
  } catch {
    snapshot = undefined
  }
  return {
    get(name: string): string | undefined {
      if (snapshot?.getFrom !== undefined) return snapshot.getFrom(name, ALLOWED_SOURCES)?.value
      return process.env[name]
    },
  }
}

/**
 * Credential-shaped names — mirrors the harness subprocess scrub
 * (`SENSITIVE_ENV_PATTERN` in `dsh-subprocess`), whose exclusion the
 * constructed env must NOT undo: forwarding one after the scrub would re-add
 * it. Skipped names are neither forwarded nor tombstoned; the harness scrub
 * owns their absence, and a deliberate explicit opt-in keeps its door.
 */
const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i

/** Managed-namespace prefix the harness `dshEnv` layer owns; the adapter never tombstones (or forwards) a managed name it does not understand — ambient `DSH_*` entries are already discarded by the scrub. */
const DSH_ENV_PREFIX = 'DSH_'

/**
 * The constructed hook child environment: provenance-filtered values,
 * deliberate assignments (`CLAUDE_PROJECT_DIR`, …), and explicit `undefined`
 * tombstones. The record rides `spec.env` through hook-protocol's typed
 * shell-boundary adapter; the subprocess layer's env type
 * (`NodeJS.ProcessEnv`) admits the tombstones and drops them at
 * materialization.
 */
import type { HookChildEnv } from '@dsh-cc/hook-protocol'
export type { HookChildEnv } from '@dsh-cc/hook-protocol'

/**
 * Construct — never inherit — the executed hook's child environment (§2 item
 * 8): every ambient name resolves through the filtered lookup; a HIT forwards
 * the launch-time provenance value, a MISS leaves an explicit `undefined`
 * tombstone (spawn.ts `childEnv()` overlays caller entries on the scrubbed
 * parent base, so a merely omitted name would survive from the ambient parent
 * — only a tombstone removes it). Credential-shaped names and managed `DSH_*`
 * names are skipped untouched: the harness's own scrub retains its exclusion
 * policy, and the `dshEnv` layer — which merges after this record — keeps its
 * ownership. The resolved assignments (e.g. `CLAUDE_PROJECT_DIR`) land last.
 * @param lookup - the bridge's provenance-filtered lookup.
 * @param assignments - deliberate per-dispatch env entries.
 * @returns the child env record for the hook runner's `options.env`.
 */
export function buildHookChildEnv(lookup: FilteredEnvLookup, assignments: HookChildEnv): HookChildEnv {
  const env: HookChildEnv = {}
  for (const name of Object.keys(process.env)) {
    if (name.toUpperCase().startsWith(DSH_ENV_PREFIX)) continue
    if (SENSITIVE_ENV_PATTERN.test(name)) continue
    env[name] = lookup.get(name)
  }
  return { ...env, ...assignments }
}
