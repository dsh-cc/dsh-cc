/**
 * The one home builder for workspace-isolated MCP servers
 * (docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md §3): used for
 * the bootstrap home and every per-key home alike.
 *
 * 1. `mkdir -p` the home (`$DSH_HOME/mcp-homes/<serverName>/<hash(wsKey)>/`,
 *    bootstrap key `_bootstrap`); homes PERSIST across sessions for memories
 *    and logs;
 * 2. the new `configName` content is built in a generation-named staging file
 *    (`<home>/.staging-<generation>`) and atomically renamed into place at
 *    the generation-fenced commit point (§3a.8a; the caller owns the fence);
 *    stale staging files are GC'd by prefix at every build;
 * 3. `configSource` is COPIED with §4 normalization — never a symlink
 *    (serena's `os.replace` would destroy it, anchor 13);
 * 4. `homeLinks` create read-only-extra symlinks (`contexts` is a mount-time
 *    error, enforced by config resolution);
 * 5. the caller passes `homeEnv=<home>` in the child env.
 *
 * §4 normalization rules on the copied config (mandatory):
 * - `projects: []` (round-4 foreign-load-and-rewrite channel);
 * - `trusted_project_path_patterns: []` (round-8 P1-2: workspace-authored
 *   activation commands are never trusted);
 * - `language_backend: LSP` (round-8 P1-3b JetBrains escape; 2.1.0's default
 *   for claude-code is already LSP — a pin, not a behavior change);
 * - `project_serena_folder_location: $projectDir/.serena` (round-5 metadata
 *   template aliasing — identical basenames cannot alias).
 *
 * Sentinels (Design §1): `pinArgs`/`configSource`/`homeLinks` values bypass
 * load-time `expandEnv`; the pool expands `${USER_HOME}` and `${DSH_HOME}`
 * everywhere, and `${workspace}` only inside `pinArgs` (confinement enforced
 * by config resolution).
 *
 * The normalization is text surgery on top-level YAML keys rather than a
 * parse round-trip: the `yaml` package is not a dependency of this package
 * and adding one rides the lockfile (implementation plan hazard 2 — a
 * lockfile mutation is a delegated Blocker). Serena writes single-document
 * configs with plain top-level scalars/sequences; comments are preserved.
 *
 * @module
 */

import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

/** The staging-file prefix; GC matches stale staging files by prefix (§3/§3a.8a). */
export const STAGING_PREFIX = '.staging-'

/** Pool key of the Layer A bootstrap reservation (Design §3 Layer A). */
export const ISOLATION_BOOTSTRAP_KEY = '_bootstrap'

/** The deployment-scoped home root (`$DSH_HOME`, default `~/.dsh`). */
export function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

/** The home root for one isolated server. */
export function isolationHomeRoot(serverName: string): string {
  return join(dshHome(), 'mcp-homes', serverName)
}

/** The scratch project dir the Layer A bootstrap child pins into. */
export function isolationBootstrapProjectDir(serverName: string): string {
  return join(dshHome(), 'mcp-bootstrap', serverName)
}

/**
 * The per-key home subdirectory: `_bootstrap` verbatim for the Layer A
 * bootstrap home, otherwise a sha256 hash of the canonical workspace key
 * (`<serverName>/<hash(wsKey)>/`, §3).
 */
export function isolationHomeKey(wsKey: string): string {
  if (wsKey === ISOLATION_BOOTSTRAP_KEY) return ISOLATION_BOOTSTRAP_KEY
  return createHash('sha256').update(wsKey).digest('hex').slice(0, 16)
}

/** The per-child home directory for one pool key (`<homeRoot>/<hash(wsKey)>/`, `_bootstrap` verbatim). */
export function isolationChildHomeDir(serverName: string, wsKey: string): string {
  return join(isolationHomeRoot(serverName), isolationHomeKey(wsKey))
}

/** Expand the spawn-time sentinels the pool owns everywhere (Design §1). */
export function expandSentinels(value: string, workspace?: string): string {
  let out = value
  out = out.replaceAll('${USER_HOME}', homedir())
  out = out.replaceAll('${DSH_HOME}', dshHome())
  if (workspace !== undefined) out = out.replaceAll('${workspace}', workspace)
  return out
}

/** Every normalized top-level key and its pinned replacement line (§4 rules 1, 3–4 + metadata folder pin). */
const NORMALIZED_KEYS: ReadonlyMap<string, string> = new Map([
  ['projects', 'projects: []'],
  ['project_serena_folder_location', 'project_serena_folder_location: $projectDir/.serena'],
  ['trusted_project_path_patterns', 'trusted_project_path_patterns: []'],
  ['language_backend', 'language_backend: LSP'],
])

/** A top-level scalar/sequence key in serena's machine-written YAML (`name:` at column 0). */
const TOP_LEVEL_KEY = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*:/

/**
 * Apply the mandatory §4 normalization to a copied serena config.
 *
 * Each normalized key is rewritten in place when present — its inline value
 * AND its block span (an indented block or a column-0 `- ` sequence up to
 * the next top-level key, column-0 comment, or document marker) — and pinned
 * present when absent (`trusted_project_path_patterns` defaults to `['**']`
 * in serena 2.1.0, `serena_config.py:943`, so a file missing the key still
 * needs the pin). All other keys/values/comments are preserved verbatim.
 *
 * Known envelope: single-document configs without top-level block scalars
 * (`|`, `>`) — the shape serena itself writes and reads back; an operator
 * hand-writing a top-level block scalar whose lines all sit below the last
 * key could see an appended pin inside it.
 * @param text - the operator config, read as UTF-8.
 * @returns the normalized config content to stage.
 */
export function normalizeIsolatedConfigText(text: string): string {
  const lines = text.split('\n')
  const out: string[] = []
  const seen = new Set<string>()
  let i = 0
  while (i < lines.length) {
    const match = TOP_LEVEL_KEY.exec(lines[i]!)
    const pinned = match === null ? undefined : NORMALIZED_KEYS.get(match[1]!)
    if (pinned === undefined) {
      out.push(lines[i]!)
      i += 1
      continue
    }
    seen.add(match![1]!)
    out.push(pinned)
    i += 1
    // Consume the replaced key's block span: an inline value on the same line
    // is already gone (whole line replaced); continuation lines belong to the
    // value while they are indented, are column-0 sequence entries, or are
    // blank — the span ends at the next top-level key, a column-0 comment
    // (which documents the NEXT key), or a document marker.
    while (i < lines.length) {
      const line = lines[i]!
      if (TOP_LEVEL_KEY.test(line) || line.startsWith('#') || line.startsWith('---') || line.startsWith('...')) break
      i += 1
    }
  }
  for (const [key, pinned] of NORMALIZED_KEYS) {
    if (seen.has(key)) continue
    if (out.length > 0 && out[out.length - 1] !== '') out.push('')
    out.push(pinned)
  }
  return out.join('\n')
}

/** Inputs for one staged home build (all sentinel-expanded by the caller). */
export interface StagedHomePlan {
  /** The isolated server namespace (home root owner). */
  serverName: string
  /** The pool key (wsKey or `_bootstrap`) the home belongs to. */
  key: string
  /** The current accounting generation (names the staging file, §3a.8a). */
  generation: number
  /** `configSource` sentinel-expanded, when the operator declared one. */
  configSource?: string
  /** Target name inside the home; defaults to `basename(configSource)`. */
  configName?: string
  /** `homeLinks` sentinel-expanded (read-only extras only; `contexts` rejected upstream). */
  homeLinks?: Record<string, string>
}

/** The prepared build: staging artifact plus the names the commit step renames. */
export interface StagedHomeBuild {
  /** The created home directory (kept across sessions for memories/logs). */
  readonly homeDir: string
  /** The staging path of the new config content, or `undefined` when no config staged. */
  readonly stagingPath: string | undefined
  /** The in-home config filename the commit step renames into place. */
  readonly configName: string | undefined
}

/**
 * Prepare one staged home build — everything BEFORE the fenced commit points
 * (§3a.8a shares the reservation identity): `mkdir -p`, stale-staging GC by
 * prefix, normalized config copy into `<home>/.staging-<generation>`, and the
 * read-only `homeLinks` symlinks. Config-copy failures propagate: the caller
 * cleans the staging dir and rejects creation with class 9c.
 * @param plan - the sentinel-expanded build plan.
 * @returns the prepared staging artifact.
 */
export async function prepareStagedHome(plan: StagedHomePlan): Promise<StagedHomeBuild> {
  const homeDir = join(isolationHomeRoot(plan.serverName), isolationHomeKey(plan.key))
  mkdirSync(homeDir, { recursive: true })
  // Stale staging GC by prefix: a torn generation never leaves garbage behind.
  for (const entry of readdirSync(homeDir)) {
    if (entry.startsWith(STAGING_PREFIX)) rmSync(join(homeDir, entry), { recursive: true, force: true })
  }
  if (plan.homeLinks !== undefined) {
    for (const [name, target] of Object.entries(plan.homeLinks)) {
      const link = join(homeDir, name)
      // lstat (never follows): an existing entry of ANY kind — including a
      // dangling symlink from a previous generation — is left alone.
      if (lstatStatus(link) !== 'absent') continue
      try {
        symlinkSync(target, link, 'dir')
      } catch {
        // Pre-existing/unsupported links degrade to the operator default;
        // the binding proof gates the effective context either way (§4 rule 3).
      }
    }
  }
  const configName = plan.configName ?? (plan.configSource === undefined ? undefined : basename(plan.configSource))
  if (plan.configSource === undefined || configName === undefined) {
    return { homeDir, stagingPath: undefined, configName: undefined }
  }
  const raw = await readFile(plan.configSource, 'utf8')
  const stagingPath = join(homeDir, `${STAGING_PREFIX}${plan.generation}`)
  writeFileSync(stagingPath, normalizeIsolatedConfigText(raw), 'utf8')
  return { homeDir, stagingPath, configName }
}

/**
 * The home commit point (§3a.8a): the caller performs the generation fence
 * and the initiation of this commit as ONE synchronous step, then this
 * synchronous rename can never interleave a fence. A fence hit cancels the
 * build and removes the staging dir (see {@link discardStagedHome}).
 */
export function commitStagedHome(build: StagedHomeBuild): void {
  if (build.stagingPath === undefined || build.configName === undefined) return
  renameSync(build.stagingPath, join(build.homeDir, build.configName))
}

/** Cancel a build (creation class 9c): remove the staged artifact. */
export function discardStagedHome(build: StagedHomeBuild): void {
  if (build.stagingPath !== undefined) rmSync(build.stagingPath, { force: true })
}

/** lstat that reports symlink-or-file presence without following mounts. */
function lstatStatus(path: string): 'present' | 'absent' {
  try {
    lstatSync(path)
    return 'present'
  } catch {
    return 'absent'
  }
}
