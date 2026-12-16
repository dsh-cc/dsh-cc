#!/usr/bin/env node
/**
 * Refresh the dsh plugin cache for plugins installed from THIS repo —
 * same-version, fingerprint-aware, crash-safe. This is the missing half of
 * `scripts/sync-local-profile.sh`: the lib pool is copied flat into a profile,
 * but the plugin cache is version-keyed and `updatePlugin` deliberately no-ops
 * on an equal version (`packages/compat/cc-plugin-manager/src/update.ts:57-59`),
 * so a dev who syncs libs without touching the cache keeps running the OLD
 * plugin code (the "merged ≠ live" gap). Contract: docs/plans/
 * 2026-12-15-rc2-features-adoption.md §4.2.
 *
 * Scope, deliberately narrow: repo-sourced plugins installed into the DSH home.
 * Only `<home>/plugins/installed_plugins.json` is read and written — entries
 * recorded solely in a claude home are out of scope (the merged claude
 * read-root is a read-only surface here), the version field is never changed,
 * and there is no network access and no git write.
 *
 * Crash safety is a staged replace, serialized: copy the source into a sibling
 * `.staging-<name>-<leaf>-<pid>-<ts>` dir, then publish with two renames —
 * `<installPath>` → `.trash-<name>-<leaf>-<pid>-<ts>`, staging → `<installPath>`
 * — and roll the trash back if the second rename fails. A real interruption
 * between the renames leaves exactly that trash dir, which the next run
 * restores (`recovered <name>`); the sweep afterwards reclaims only staging
 * dirs of dead pids and trash dirs older than an hour whose leaf is not
 * missing. The one naming triple is shared by staging, trash, recovery and the
 * sweep, and the sweep never parses `<leaf>` out of a name — plugin names and
 * versions both contain hyphens (`dsh-cc-agents`, `0.3.0-rc.2`), so it matches
 * a prefix set built from known values instead.
 *
 * `DSH_CC_PLUGIN_CACHE_FAULT=after-first-rename` is a test-only hook that
 * simulates a kill between the publish renames (it bypasses the in-process
 * rollback). Inert unless set.
 *
 * @module sync-plugin-cache
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parsePluginId } from '../packages/compat/cc-plugin-manager/lib/index.js'

/** Fingerprint stamp written into a cache dir; absent ⇒ stale. */
const STAMP_FILE = '.dsh-cc-plugin-fingerprint'
/** File/dir classes excluded from both the fingerprint and the copy. */
const SKIP_DIR_NAMES = new Set(['node_modules', 'lib', '.git'])
const SKIP_FILE_SUFFIX = '.log'
/** The one naming triple (see the module doc): prefix + `<name>-<leaf>-<pid>-<ts>`. */
const STAGING_PREFIX = '.staging-'
const TRASH_PREFIX = '.trash-'
/** A trash dir older than this may be swept — unless its leaf is still missing. */
const TRASH_MAX_AGE_MS = 60 * 60 * 1000
/** Test-only publish-interruption hook (see the module doc). */
const FAULT_ENV = 'DSH_CC_PLUGIN_CACHE_FAULT'
const FAULT_AFTER_FIRST_RENAME = 'after-first-rename'

const HELP = `Usage: node scripts/sync-plugin-cache.mjs [--home <dsh-home>] [--repo <repo-root>]

Refresh the plugin cache for repo-sourced plugins installed into the dsh home:
same-version staged re-materialize, gated on a source fingerprint stamp so an
unchanged plugin is left alone.

  --home <path>   dsh home holding plugins/ (default: $DSH_HOME or ~/.dsh)
  --repo <path>   this repository's root (default: the parent of scripts/);
                  a marketplace whose installLocation is this tree — or a
                  directory inside it — is in scope
  -h, --help      this text

Only <home>/plugins/installed_plugins.json is read and written. Entries
recorded solely in a claude home (~/.claude/plugins/installed_plugins.json) are
out of scope: the merged claude read-root is a read-only surface for this tool.
No network access, no git writes. Exits 0 when there is nothing to do; exits 1
only on IO errors.`

/** Compact one-line JSON error message (exit 1 path). */
function fail(error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`sync-plugin-cache: ${message}`)
  return 1
}

function say(line) {
  console.log(line)
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isDir(candidate) {
  try {
    return fs.statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

function isFile(candidate) {
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** Atomic state write: temp file beside the target, then rename (keeps key order). */
function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
}

/** `<child>` is `<root>` or lives inside it (both already canonical). */
function contains(root, child) {
  return child === root || child.startsWith(root + path.sep)
}

/** Canonicalize an existing path, or `null` when it is gone (ENOENT is a skip, never a throw). */
function realpathOrNull(candidate) {
  try {
    return fs.realpathSync(candidate)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

/** Read a small text file, or `null` when absent. */
function readTextOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}

/** The fingerprint/copy exclusion rule (§4.2 step 6, first bullet) — one predicate, two callers. */
function isExcludedEntry(name, isDirectory) {
  if (isDirectory) return SKIP_DIR_NAMES.has(name)
  return name.endsWith(SKIP_FILE_SUFFIX)
}

/**
 * SHA-256 over the sorted relative paths + contents of `dir`, plus the number
 * of files that walk accepted (the copy's file count). `node_modules`, `lib`,
 * `.git` and `*.log` are excluded — this is §4.2's own rule, NOT
 * `write-build-fingerprints.mjs`'s (`src/` + `package.json`) one.
 */
function fingerprintSource(dir) {
  const relatives = []
  const walk = (current, prefix) => {
    for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
      const isDirectory = dirent.isDirectory()
      if (isExcludedEntry(dirent.name, isDirectory)) continue
      const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`
      if (isDirectory) walk(path.join(current, dirent.name), relative)
      else relatives.push(relative)
    }
  }
  walk(dir, '')
  relatives.sort()
  const hash = createHash('sha256')
  for (const relative of relatives) {
    const contentHash = createHash('sha256').update(fs.readFileSync(path.join(dir, relative))).digest('hex')
    hash.update(relative)
    hash.update('\0')
    hash.update(contentHash)
    hash.update('\0')
  }
  return { fingerprint: hash.digest('hex'), fileCount: relatives.length }
}

/** Full copy of `src` → `dest` minus the fingerprint-excluded classes; returns the file count. */
function copySource(src, dest) {
  let files = 0
  fs.cpSync(src, dest, {
    recursive: true,
    filter: (entry) => {
      const name = path.basename(entry)
      const isDirectory = isDir(entry)
      if (isExcludedEntry(name, isDirectory)) return false
      if (!isDirectory) files += 1
      return true
    },
  })
  return files
}

/** Liveness probe for the sweep's `<pid>` component: ESRCH means dead, EPERM means alive. */
function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/** `pickInstallPath` semantics (`cc-plugin-loader/src/discovery.ts:279-292`): latest lastUpdated, then later index. */
function pickWinnerIndex(entries) {
  let best = -1
  let bestTime = Number.NEGATIVE_INFINITY
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (!isRecord(entry) || typeof entry.installPath !== 'string') continue
    const time = typeof entry.lastUpdated === 'string' ? Date.parse(entry.lastUpdated) : Number.NaN
    const parsed = Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time
    if (best === -1 || parsed > bestTime || (parsed === bestTime && index > best)) {
      best = index
      bestTime = parsed
    }
  }
  return best
}

/** Plugin `name` → source dir, discovered from `packages/plugin/<dir>/.claude-plugin/plugin.json`. */
function discoverPluginSources(repoRoot) {
  const sources = new Map()
  const pluginRoot = path.join(repoRoot, 'packages', 'plugin')
  let dirents
  try {
    dirents = fs.readdirSync(pluginRoot, { withFileTypes: true })
  } catch {
    return sources
  }
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    const dir = path.join(pluginRoot, dirent.name)
    const manifest = path.join(dir, '.claude-plugin', 'plugin.json')
    if (!isFile(manifest)) continue
    let parsed
    try {
      parsed = readJsonFile(manifest)
    } catch {
      continue
    }
    if (!isRecord(parsed) || typeof parsed.name !== 'string' || parsed.name.length === 0) continue
    sources.set(parsed.name, dir)
  }
  return sources
}

/**
 * Does `name` carry exactly the `<pid>-<ts>` tail after `prefix`?
 *
 * A bare `startsWith(prefix)` is NOT sufficient for leaf matching: versions are
 * string prefixes of one another (`1.0.0` prefixes `1.0.0-rc.1`), so a trash
 * minted for `1.0.0-rc.1` also starts with the `1.0.0` prefix. Matching that
 * would let recovery install another version's bytes and destroy its only
 * copy. Both tail components are numeric by construction, which makes this
 * check exact.
 */
function hasPidTsTail(name, prefix) {
  if (!name.startsWith(prefix)) return false
  const parts = name.slice(prefix.length).split('-')
  if (parts.length !== 2) return false
  return /^\d+$/.test(parts[0] ?? '') && /^\d+$/.test(parts[1] ?? '')
}

/**
 * Recovery for one selected winner (§4.2 step 5c): restore the NEWEST
 * leaf-matched trash dir beside `parentReal` back to `parentReal/<leaf>`.
 * `<ts>` (the last name component) is authoritative, not mtime.
 */
function recoverLeaf(parentReal, name, leaf) {
  const prefix = `${TRASH_PREFIX}${name}-${leaf}-`
  let dirents
  try {
    dirents = fs.readdirSync(parentReal, { withFileTypes: true })
  } catch {
    return false
  }
  let newestName = null
  let newestTs = Number.NEGATIVE_INFINITY
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || !hasPidTsTail(dirent.name, prefix)) continue
    const ts = dirent.name.slice(prefix.length).split('-')[1]
    if (Number(ts) > newestTs) {
      newestTs = Number(ts)
      newestName = dirent.name
    }
  }
  if (newestName === null) return false
  fs.renameSync(path.join(parentReal, newestName), path.join(parentReal, leaf))
  return true
}

/**
 * Once-per-run reclaim (§4.2 step 5e), best effort, only inside parents that
 * passed the containment gate. `.staging-*` needs a dead pid; `.trash-*` needs
 * a `<ts>` older than an hour AND a leaf that is not currently missing (that
 * dir may be the only recovery copy). `<leaf>` is never parsed out of the name:
 * the exemption matches the known-value prefix set instead.
 */
function sweep(parents, exemptions) {
  for (const parent of parents) {
    let dirents
    try {
      dirents = fs.readdirSync(parent, { withFileTypes: true })
    } catch {
      continue
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue
      const full = path.join(parent, dirent.name)
      if (dirent.name.startsWith(STAGING_PREFIX)) {
        const parts = dirent.name.split('-')
        const ts = parts[parts.length - 1] ?? ''
        const pid = parts[parts.length - 2] ?? ''
        if (!/^\d+$/.test(pid) || !/^\d+$/.test(ts)) continue
        if (isPidAlive(Number(pid))) continue
        try {
          fs.rmSync(full, { recursive: true, force: true })
        } catch {
          // best effort: a failed reclaim must not abort the run
        }
        continue
      }
      if (!dirent.name.startsWith(TRASH_PREFIX)) continue
      const parts = dirent.name.split('-')
      const ts = parts[parts.length - 1] ?? ''
      if (!/^\d+$/.test(ts)) continue
      if (Date.now() - Number(ts) <= TRASH_MAX_AGE_MS) continue
      const stillNeeded = exemptions.some(
        (exemption) => hasPidTsTail(dirent.name, exemption.prefix) && !fs.existsSync(exemption.installPath),
      )
      if (stillNeeded) continue
      try {
        fs.rmSync(full, { recursive: true, force: true })
      } catch {
        // best effort
      }
    }
  }
}

/** `--home` / `--repo` / `--help` (long forms with space or `=`). */
function parseArgs(argv) {
  const parsed = { help: false, home: process.env['DSH_HOME'] ?? path.join(os.homedir(), '.dsh'), repo: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '-h' || arg === '--help') {
      parsed.help = true
      continue
    }
    const flag = arg.startsWith('--home') ? 'home' : arg.startsWith('--repo') ? 'repo' : null
    if (flag === null) throw new Error(`unknown argument: ${arg} (see --help)`)
    const inline = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : null
    const value = inline ?? argv[++index]
    if (typeof value !== 'string' || value.length === 0) throw new Error(`${arg}: missing value`)
    parsed[flag] = value
  }
  return parsed
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(HELP)
    return 0
  }
  const home = path.resolve(args.home)
  const repo = path.resolve(args.repo)
  const stateDir = path.join(home, 'plugins')
  const cacheDir = path.join(stateDir, 'cache')
  const installedFile = path.join(stateDir, 'installed_plugins.json')
  const knownFile = path.join(stateDir, 'known_marketplaces.json')

  // §4.2 step 1: a missing plugins/, cache/, installed_plugins.json or
  // known_marketplaces.json is a legitimate state (the plugin manager's own
  // loader defaults both files to {}), and this script runs under
  // `set -euo pipefail` — an unguarded ENOENT would abort the whole dev sync.
  // Step 5b unifies the missing-cache-root case into this same clean no-op.
  if (!isDir(stateDir) || !isDir(cacheDir) || !isFile(installedFile) || !isFile(knownFile)) {
    say(`nothing to do (no plugin state under ${home})`)
    return 0
  }
  const cacheReal = realpathOrNull(cacheDir)
  if (cacheReal === null) {
    say(`nothing to do (no plugin state under ${home})`)
    return 0
  }
  const repoReal = realpathOrNull(repo)
  if (repoReal === null) {
    say(`nothing to do (no plugin sources under ${repo})`)
    return 0
  }

  const installed = readJsonFile(installedFile)
  const known = readJsonFile(knownFile)
  const pluginEntries = isRecord(installed) && isRecord(installed['plugins']) ? installed['plugins'] : {}
  const knownMarketplaces = isRecord(known) ? known : {}
  const sources = discoverPluginSources(repoReal)
  const marketplacesReal = realpathOrNull(path.join(stateDir, 'marketplaces'))

  // §4.2 step 5e: the prefix set is built up front from the KNOWN values of
  // every key/entry — `<name>` from the key's name part, `<leaf>` from the
  // entry's own installPath basename — so no name is ever split.
  const sweepExemptions = []
  const sweepParents = new Set()

  for (const [key, rawEntries] of Object.entries(pluginEntries)) {
    if (!Array.isArray(rawEntries)) continue
    const { name, marketplace } = parsePluginId(key)
    for (const entry of rawEntries) {
      if (!isRecord(entry) || typeof entry.installPath !== 'string') continue
      sweepExemptions.push({
        prefix: `${TRASH_PREFIX}${name}-${path.basename(entry.installPath)}-`,
        installPath: entry.installPath,
      })
    }

    // (a) Select: only the winning entry is ever refreshed or mutated; the
    // losers stay put, which is also what keeps discovery selection stable.
    const winnerIndex = pickWinnerIndex(rawEntries)
    if (winnerIndex === -1) {
      say(`skipped ${name} (no installation recorded)`)
      continue
    }
    for (let index = 0; index < rawEntries.length; index += 1) {
      if (index === winnerIndex) continue
      const entry = rawEntries[index]
      if (!isRecord(entry) || typeof entry.installPath !== 'string') continue
      say(`skipped ${name} (not the active installation)`)
    }
    const winner = rawEntries[winnerIndex]
    const rawInstallPath = winner['installPath']
    const leaf = path.basename(rawInstallPath)
    if (leaf === '' || leaf === '.' || leaf === '..') {
      say(`skipped ${name} (cache directory missing)`)
      continue
    }

    const source = sources.get(name)
    if (source === undefined) {
      say(`skipped ${name} (no plugin source in this repo)`)
      continue
    }

    // (step 4) Source ownership: only a marketplace rooted at this repo — the
    // repo itself (the common `marketplace add <repo-root>` setup) or a
    // directory inside it — is in scope. A git-sourced clone has no
    // filesystem identity with the repo and is skipped with its own notice.
    const marketplaceEntry = marketplace === undefined ? undefined : knownMarketplaces[marketplace]
    const installLocation = isRecord(marketplaceEntry) ? marketplaceEntry['installLocation'] : undefined
    const installReal = typeof installLocation === 'string' ? realpathOrNull(installLocation) : null
    if (installReal === null) {
      say(`skipped ${name} (marketplace unavailable)`)
      continue
    }
    if (!contains(repoReal, installReal)) {
      const isClone = marketplacesReal !== null && contains(marketplacesReal, installReal)
      say(`skipped ${name} (${isClone ? 'marketplace is a git clone, not this repo' : 'marketplace is not this repo'})`)
      continue
    }

    // (b) Parent containment — BEFORE recovery, so a recorded external path can
    // never trigger an external rename. ENOENT here is a per-key skip.
    const parent = path.dirname(rawInstallPath)
    const parentReal = realpathOrNull(parent)
    if (parentReal === null) {
      say(`skipped ${name} (cache subtree missing)`)
      continue
    }
    if (!contains(cacheReal, parentReal)) {
      say(`skipped ${name} (outside the plugin cache)`)
      continue
    }
    sweepParents.add(parentReal)
    // Every later mutation path derives from the validated parent with the leaf
    // as a plain name.
    const installPath = path.join(parentReal, leaf)

    // (c) Recovery, selected winner only, leaf-matched.
    if (!fs.existsSync(installPath) && recoverLeaf(parentReal, name, leaf)) {
      say(`recovered ${name}`)
    }

    // (d) Target canonicalization with a containment re-check: a symlink can
    // have a contained parent while its canonical target resolves outside.
    const targetReal = realpathOrNull(installPath)
    if (targetReal === null) {
      say(`skipped ${name} (cache directory missing)`)
      continue
    }
    if (!contains(cacheReal, targetReal)) {
      say(`skipped ${name} (cache boundary)`)
      continue
    }

    // (step 6) Fingerprint-aware refresh.
    const { fingerprint } = fingerprintSource(source)
    const recorded = readTextOrNull(path.join(installPath, STAMP_FILE))
    if (recorded !== null && recorded.trim() === fingerprint) {
      say(`unchanged ${name}`)
      continue
    }

    // Staged replace, serialized: one publication at a time, two renames are
    // not one atomic replacement, so a crash leaves exactly one trash dir.
    const suffix = `${name}-${leaf}-${process.pid}-${Date.now()}`
    const stagingPath = path.join(parentReal, `${STAGING_PREFIX}${suffix}`)
    const trashPath = path.join(parentReal, `${TRASH_PREFIX}${suffix}`)
    const fileCount = copySource(source, stagingPath)
    fs.writeFileSync(path.join(stagingPath, STAMP_FILE), fingerprint + '\n', 'utf8')
    fs.renameSync(installPath, trashPath)
    if (process.env[FAULT_ENV] === FAULT_AFTER_FIRST_RENAME) {
      // Simulated kill between the renames: no rollback runs, the intermediate
      // state stays exactly as a crash leaves it (test hook, inert otherwise).
      throw new Error(`publish interrupted after the first rename for ${name} (${FAULT_ENV} fault hook)`)
    }
    try {
      fs.renameSync(stagingPath, installPath)
    } catch (error) {
      fs.renameSync(trashPath, installPath)
      throw error
    }
    say(`refreshed ${name} (${fileCount} files)`)

    // Monotonic, winner-preserving `lastUpdated` bump — RAW-path equality only
    // (realpath matching would bump aliases and let array order decide), and
    // `Math.max` so a future/imported timestamp can never lose precedence.
    const parsedPrev = typeof winner['lastUpdated'] === 'string' ? Date.parse(winner['lastUpdated']) : Number.NaN
    const prev = Number.isNaN(parsedPrev) ? Number.NEGATIVE_INFINITY : parsedPrev
    const stamp = new Date(Math.max(prev, Date.now())).toISOString()
    for (const entry of rawEntries) {
      if (!isRecord(entry) || entry['installPath'] !== rawInstallPath) continue
      entry['lastUpdated'] = stamp
    }
    writeJsonAtomic(installedFile, installed)
  }

  // (e) Unconditional sweep, once per run.
  sweep(sweepParents, sweepExemptions)
  return 0
}

try {
  process.exitCode = main()
} catch (error) {
  process.exitCode = fail(error)
}
