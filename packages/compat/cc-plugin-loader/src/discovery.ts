/**
 * Discover Claude Code plugin roots the way Claude Code actually installs them.
 *
 * Default (no `pluginDirs`): the intersection of `enabledPlugins` across the
 * user/project/local settings cascade and `installed_plugins.json`. Explicit
 * `pluginDirs` keeps the historical flatten (a root, or its one-level
 * children, that hold `plugin.json` or `.claude-plugin/plugin.json`). Empty
 * or null `pluginDirs` disables discovery. Best-effort: unreadable files and
 * missing install paths skip rather than throw.
 *
 * @module
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { extractEnabledPluginKeys } from './enabled-plugins.ts'
import { resolveLocalSettingsDir } from '@dsh-cc/settings/cascade/local-root'

/** One discovered plugin root plus the name used to match marketplace overlays. */
export interface DiscoveredCcPlugin {
  /** Absolute plugin root (the directory that holds the manifest / components). */
  readonly root: string
  /** Plugin name without `@marketplace`, used as a marketplace-entry hint. */
  readonly nameHint: string
}

/** Options for one discovery pass. */
export interface DiscoverCcPluginRootsOptions {
  /**
   * Explicit discovery roots. `undefined` (absent) uses installed ∩ enabled;
   * `[]` or `null` disables discovery; a non-empty list flattens those dirs.
   */
  readonly pluginDirs?: readonly string[] | null
  /** Claude config home; defaults to `$CLAUDE_CONFIG_DIR` or `~/.claude`. Passing only this keeps legacy single-root behavior. */
  readonly claudeHome?: string
  /**
   * dsh write home (plan §3.1). Resolution chain: explicit `dshHome` →
   * explicit `claudeHome` (legacy single-root) → `resolveDshHome()`
   * (`$DSH_HOME` → `~/.dsh`). State merges per key with dsh winning.
   */
  readonly dshHome?: string
  /** Workspace used for project/local `enabledPlugins`; defaults to `process.cwd()`. */
  readonly cwd?: string
  /** Optional logger for project-scope cwd and skipped bare enablement keys. */
  readonly log?: { info(message: string): void; warn(message: string): void }
  /**
   * Provenance-filtered per-name env lookup for the `CLAUDE_CONFIG_DIR` home
   * default (design 2026-12-20-web-cc-mode-preset §4's discovery-home leg): a
   * launch-directory `.env` value must not redirect which plugins load, hence
   * the whole mounted surface. Absent falls back to the ambient `process.env`
   * (today's behavior).
   */
  readonly env?: (name: string) => string | undefined
  /**
   * Discovery scope (design 2026-12-20-web-cc-plugin-layer § Trust boundary 3).
   * `'user'` = web-lane user-scope-only mode: the enabled-keys merge reads
   * ONLY the user legs (no project/local settings, no local-root git probe),
   * homes are the deterministic pair the caller passes, installation records
   * are scope-filtered per record (eligible: `scope === 'user'` or absent)
   * BEFORE the `lastUpdated` selection, relative `installPath` records are
   * skipped with a warn, and a home whose non-empty entry list filters to
   * zero eligible records does NOT act as the empty-list tombstone —
   * selection falls through to the other home. Absent = today's behavior.
   */
  readonly scope?: 'user'
}

/** Nested Claude Code manifest path, preferred over a top-level `plugin.json`. */
export const NESTED_MANIFEST = join('.claude-plugin', 'plugin.json')

/** Cursor dialect nested manifest path (plan §3.1), between cc-nested and legacy top-level. */
export const CURSOR_MANIFEST = join('.cursor-plugin', 'plugin.json')

/** Legacy / fixture manifest path at the plugin root. */
export const TOP_LEVEL_MANIFEST = 'plugin.json'

/**
 * Ordered manifest candidate dirs (plan §3.1): first existing hit wins.
 * CC dialect first so existing behavior is stable when both dialects exist.
 */
export const MANIFEST_CANDIDATE_DIRS: readonly string[] = ['.claude-plugin', '.cursor-plugin']

/** Ordered marketplace overlay files (plan §3.1), symmetric with the manifest dirs. */
export const MARKETPLACE_CANDIDATE_FILES: readonly string[] = [
  join('.claude-plugin', 'marketplace.json'),
  join('.cursor-plugin', 'marketplace.json'),
]

/** Ordered absolute manifest candidate paths for one plugin root (first hit wins). */
export function findPluginManifestPaths(root: string): string[] {
  const candidates = MANIFEST_CANDIDATE_DIRS.map(dir => join(root, dir, TOP_LEVEL_MANIFEST))
  candidates.push(join(root, TOP_LEVEL_MANIFEST))
  return candidates.filter(path => existsSync(path))
}

/** First-hit winning manifest path for one plugin root, if the root is a plugin. */
export function findPluginManifestPath(root: string): string | undefined {
  return findPluginManifestPaths(root)[0]
}

/**
 * First-hit marketplace manifest path for a marketplace repo root (plan §3.1
 * symmetric overlay: claude first, then cursor), or undefined when neither
 * exists. Shared by the loader overlay and the plugin-manager reads so the
 * dialect selection lives in exactly one place.
 */
export function findMarketplaceManifestPath(root: string): string | undefined {
  for (const file of MARKETPLACE_CANDIDATE_FILES) {
    const path = join(root, file)
    if (existsSync(path)) return path
  }
  return undefined
}

/**
 * Discover plugin roots for the glue to mount.
 * @param options - explicit dirs or the Claude-home / cwd pair for the default path.
 * @returns unique `{ root, nameHint }` entries, in discovery order.
 */
export function discoverCcPluginRoots(options: DiscoverCcPluginRootsOptions = {}): DiscoveredCcPlugin[] {
  if (options.pluginDirs === null || isEmptyList(options.pluginDirs)) return []
  if (options.pluginDirs !== undefined) return flattenPluginDirs(options.pluginDirs)
  const claudeHome = resolveClaudeHome(options.claudeHome, options.env)
  // Option-level resolution (plan §3.1): explicit dsh → explicit claude
  // (legacy single-root) → resolveDshHome() ($DSH_HOME → ~/.dsh).
  const dshHome = options.dshHome ?? options.claudeHome ?? resolveDshHome()
  // User-scope discovery is cwd-free by design (design Goal 0, round-13): the
  // project legs contribute nothing, so `process.cwd()` must not even be
  // EVALUATED — pass an explicit `undefined` in user mode; the cascade below
  // reads only the two user legs and never touches it.
  const cwd = options.scope === 'user' ? undefined : options.cwd ?? process.cwd()
  return discoverInstalledEnabled(claudeHome, dshHome, cwd, options.log, options.scope === 'user')
}

/** True when both homes point at the same directory: realpath when both exist, resolve-only fallback (§3.1). */
export function sameHome(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true
  try {
    return existsSync(a) && existsSync(b) && realpathSync.native(a) === realpathSync.native(b)
  } catch {
    return false
  }
}

/** True when an explicit `pluginDirs` list is present and empty. */
function isEmptyList(value: readonly string[] | undefined): boolean {
  return value !== undefined && value.length === 0
}

/** `$CLAUDE_CONFIG_DIR` if set, otherwise `~/.claude`. */
export function resolveClaudeHome(explicit?: string, env?: (name: string) => string | undefined): string {
  if (explicit !== undefined) return explicit
  const fromEnv = (env ?? ((name: string) => process.env[name]))('CLAUDE_CONFIG_DIR')
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  return join(homedir(), '.claude')
}

/** Flatten configured dirs: the dir itself, or one-level children that look like plugin roots. */
function flattenPluginDirs(dirs: readonly string[]): DiscoveredCcPlugin[] {
  const found: DiscoveredCcPlugin[] = []
  const seen = new Set<string>()
  for (const dir of dirs) {
    const hint = nameHintFromRoot(dir)
    if (hint !== undefined) {
      pushUnique(found, seen, dir, hint)
      continue
    }
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const child = join(dir, entry.name)
        const childHint = nameHintFromRoot(child)
        if (childHint !== undefined) pushUnique(found, seen, child, childHint)
      }
    } catch {
      // Best-effort: an unreadable discovery root contributes nothing.
    }
  }
  return found
}

/**
 * Manifest `name` when a nested or top-level plugin.json is present.
 * Missing files are not a plugin root; unreadable/invalid JSON still is (basename fallback).
 */
function nameHintFromRoot(dir: string): string | undefined {
  for (const file of [NESTED_MANIFEST, CURSOR_MANIFEST, TOP_LEVEL_MANIFEST]) {
    const text = readText(join(dir, file))
    if (text === undefined) continue
    const parsed = parseJson(text)
    if (isRecord(parsed) && typeof parsed['name'] === 'string' && parsed['name'].length > 0) return parsed['name']
    return basename(resolve(dir))
  }
  return undefined
}

/**
 * Default path: enabledPlugins cascade ∩ merged installed_plugins.json
 * (plan §3.3/§3.4). Single-root (homes canonicalize equal) reads each file
 * exactly once — byte-identical to the historical behavior.
 */
function discoverInstalledEnabled(
  claudeHome: string,
  dshHome: string,
  cwd: string | undefined,
  log?: { info(message: string): void; warn(message: string): void },
  userScopeOnly = false,
): DiscoveredCcPlugin[] {
  const singleRoot = sameHome(claudeHome, dshHome)
  const enabled = enabledKeys(claudeHome, dshHome, cwd, log, userScopeOnly)
  const installed = userScopeOnly
    ? readMergedUserScopeInstalled(claudeHome, dshHome, singleRoot, log)
    : readMergedInstalled(claudeHome, dshHome, singleRoot)
  const found: DiscoveredCcPlugin[] = []
  const seen = new Set<string>()
  for (const key of enabled) {
    const picked = installed[key]
    if (picked === undefined || !isDirectory(picked)) continue
    pushUnique(found, seen, picked, key.slice(0, key.indexOf('@')))
  }
  return found
}

/**
 * Merged installed paths (§3.4): per id, a dsh entry list — including an
 * empty one — shadows the claude list; ids only in claude pass through.
 */
function readMergedInstalled(claudeHome: string, dshHome: string, singleRoot: boolean): Record<string, string> {
  const dsh = readInstalledPaths(join(dshHome, 'plugins', 'installed_plugins.json'))
  if (singleRoot) return compact(dsh)
  const merged: Record<string, string | undefined> = {
    ...readInstalledPaths(join(claudeHome, 'plugins', 'installed_plugins.json')),
    ...dsh,
  }
  return compact(merged)
}

/**
 * Merged installed paths in USER-SCOPE mode (design 2026-12-20 § Trust
 * boundary 3): per home, installation records are filtered to eligible
 * (`scope === 'user'` or absent) records BEFORE the `lastUpdated` selection,
 * and relative `installPath` records are skipped with a warn. Dual-home
 * precedence is preserved for eligible records: a literal EMPTY dsh entry
 * list still shadows the claude list (the tombstone is the literal empty
 * list only), but a dsh list that survives record-level filtering with ZERO
 * eligible records does NOT tombstone — selection falls through to the
 * claude home's eligible records.
 */
function readMergedUserScopeInstalled(
  claudeHome: string,
  dshHome: string,
  singleRoot: boolean,
  log?: { info(message: string): void; warn(message: string): void },
): Record<string, string> {
  const dsh = readUserScopeInstalledPaths(join(dshHome, 'plugins', 'installed_plugins.json'), log)
  if (singleRoot) return compact(dsh)
  // Omitted-key vs undefined-valued-key discrimination: only a present dsh
  // key may overwrite — eligible pick wins, tombstone shadows — while a dsh
  // key that filtered to zero eligible records stays OMITTED so the claude
  // home's eligible record survives.
  const merged: Record<string, string | undefined> = {
    ...readUserScopeInstalledPaths(join(claudeHome, 'plugins', 'installed_plugins.json'), log),
  }
  for (const [key, path] of Object.entries(dsh)) {
    merged[key] = path
  }
  return compact(merged)
}

/**
 * User-scope winning `installPath` per `name@marketplace`. Returns a sparse
 * record: keys ABSENT unless the home participates — a literal empty list
 * maps to `undefined` (the tombstone), an unfiltered list with no eligible
 * record to nothing at all.
 */
function readUserScopeInstalledPaths(
  path: string,
  log?: { info(message: string): void; warn(message: string): void },
): Record<string, string | undefined> {
  const parsed = readJson(path)
  if (!isRecord(parsed)) return {}
  const plugins = parsed['plugins']
  if (!isRecord(plugins)) return {}
  const out: Record<string, string | undefined> = {}
  for (const [key, raw] of Object.entries(plugins)) {
    if (!Array.isArray(raw)) continue
    if (raw.length === 0) {
      // The tombstone is ONLY the literal empty entry list.
      out[key] = undefined
      continue
    }
    const eligible = raw.filter(item => isEligibleUserScopeRecord(key, item, log))
    if (eligible.length === 0) continue
    out[key] = pickInstallPath(eligible)
  }
  return out
}

/**
 * User-scope record eligibility: `scope === 'user'` (absent scope treated as
 * user — the cc-plugin-manager vocabulary is `'user' | 'project' | 'local'`)
 * and an absolute `installPath`; relative paths are skipped with a warn.
 */
function isEligibleUserScopeRecord(
  key: string,
  item: unknown,
  log?: { info(message: string): void; warn(message: string): void },
): boolean {
  if (!isRecord(item) || typeof item['installPath'] !== 'string') return false
  const scope = item['scope']
  if (scope !== undefined && scope !== 'user') return false
  if (!isAbsolute(item['installPath'])) {
    log?.warn(`cc-plugin-loader: skipping relative installPath "${item['installPath']}" for "${key}" (user-scope discovery requires absolute paths)`)
    return false
  }
  return true
}

/** Drop keys whose picked installPath is undefined (empty/shadowed entry lists). */
function compact(map: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, path] of Object.entries(map)) {
    if (path !== undefined) out[key] = path
  }
  return out
}

/** Keys whose cascaded `enabledPlugins` value is JSON `true`, in first-seen order. */
function enabledKeys(
  claudeHome: string,
  dshHome: string,
  cwd: string | undefined,
  log?: { info(message: string): void; warn(message: string): void },
  userScopeOnly = false,
): string[] {
  // Cascade (plan §3.3): [claude-user, dsh-user, project, local] with later
  // files overriding per key — equivalent to the doc's
  // local → project → dsh-user → claude-user first-defined-wins order.
  // User-scope mode reads ONLY the two user legs: the launch cwd's project
  // settings and the git-root local settings never run (no cwd, no git probe)
  // — `process.cwd()` is never evaluated on that path (design Goal 0).
  const projectCwd = userScopeOnly ? undefined : cwd ?? process.cwd()
  const cascade: { path: string; scope: 'user' | 'project' }[] = [
    { path: join(claudeHome, 'settings.json'), scope: 'user' },
    ...(sameHome(claudeHome, dshHome) ? [] : [{ path: join(dshHome, 'settings.json'), scope: 'user' as const }]),
    ...(projectCwd === undefined ? [] : [
      { path: join(projectCwd, '.claude', 'settings.json'), scope: 'project' as const },
      {
        // Claude Code-parity: the *local* settings file is read from the git
        // main checkout root (linked worktree) or git toplevel (subdirectory
        // start); the project settings above stay at the launch cwd.
        path: join(resolveLocalSettingsDir(projectCwd), '.claude', 'settings.local.json'),
        scope: 'project' as const,
      },
    ]),
  ]
  const state: Record<string, boolean> = {}
  let projectScoped = false
  for (const file of cascade) {
    const parsed = readJson(file.path)
    if (!isRecord(parsed)) continue
    const block = parsed['enabledPlugins']
    if (!isRecord(block)) continue
    if (file.scope === 'project' && Object.keys(block).length > 0) projectScoped = true
    extractEnabledPluginKeys(state, parsed)
  }
  if (projectScoped) log?.info(`cc-plugin-loader: project-scope enabledPlugins read from cwd ${projectCwd}`)
  const enabled: string[] = []
  for (const key of Object.keys(state)) {
    if (state[key] !== true) continue
    if (!key.includes('@')) {
      log?.warn(`cc-plugin-loader: skipping bare enabledPlugins key "${key}" (expected name@marketplace)`)
      continue
    }
    enabled.push(key)
  }
  return enabled
}

/**
 * Winning `installPath` per `name@marketplace` (latest lastUpdated, then later
 * array element). An id with an empty/invalid entry list maps to `undefined`
 * so the dsh layer can shadow it (§3.4); callers compact the merged map.
 */
function readInstalledPaths(path: string): Record<string, string | undefined> {
  const parsed = readJson(path)
  if (!isRecord(parsed)) return {}
  const plugins = parsed['plugins']
  if (!isRecord(plugins)) return {}
  const out: Record<string, string | undefined> = {}
  for (const [key, raw] of Object.entries(plugins)) {
    if (!Array.isArray(raw)) continue
    out[key] = pickInstallPath(raw)
  }
  return out
}

function pickInstallPath(raw: unknown[]): string | undefined {
  let best: { path: string; time: number; index: number } | undefined
  for (const [index, item] of raw.entries()) {
    if (!isRecord(item) || typeof item['installPath'] !== 'string') continue
    const candidate = { path: item['installPath'], time: parseTime(item['lastUpdated']), index }
    if (best === undefined || candidate.time > best.time || (candidate.time === best.time && candidate.index > best.index)) {
      best = candidate
    }
  }
  return best?.path
}

function parseTime(value: unknown): number {
  if (typeof value !== 'string') return Number.NEGATIVE_INFINITY
  const time = Date.parse(value)
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time
}

function pushUnique(found: DiscoveredCcPlugin[], seen: Set<string>, root: string, nameHint: string): void {
  const resolved = resolve(root)
  if (seen.has(resolved)) return
  seen.add(resolved)
  found.push({ root: resolved, nameHint })
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function readJson(path: string): unknown {
  const text = readText(path)
  return text === undefined ? undefined : parseJson(text)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
