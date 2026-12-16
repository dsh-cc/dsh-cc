import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Contract tests for `scripts/sync-plugin-cache.mjs` (plan
 * docs/plans/2026-12-15-rc2-features-adoption.md §4.2 File 3, cases (a)-(r)).
 *
 * Every case builds a throwaway repo tree + dsh home, runs the real script in
 * a child process, and asserts on the printed line, the cache bytes and the
 * `installed_plugins.json` state. Timestamps are never faked: the winner bump
 * is `Math.max(prev, Date.now())`, so the assertions only require monotonicity.
 */

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'sync-plugin-cache.mjs')
const MARKETPLACE = 'dsh'
const OLD_STAMP_TIME = '2026-01-01T00:00:00.000Z'
const STAMP_FILE = '.dsh-cc-plugin-fingerprint'

// ---------------------------------------------------------------- fixtures

function makePaths() {
  const root = fs.mkdtempSync(join(tmpdir(), 'sync-plugin-cache-'))
  const repo = join(root, 'repo')
  const home = join(root, 'home')
  const stateDir = join(home, 'plugins')
  fs.mkdirSync(repo, { recursive: true })
  return {
    root,
    repo,
    home,
    stateDir,
    cacheDir: join(stateDir, 'cache'),
    installedFile: join(stateDir, 'installed_plugins.json'),
    knownFile: join(stateDir, 'known_marketplaces.json'),
  }
}

function makeTree(dir, files) {
  for (const [relative, content] of Object.entries(files)) {
    const full = join(dir, relative)
    fs.mkdirSync(dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
}

function writeJson(file, value) {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/** Content+dirent snapshot (symlinks recorded by target) for byte-identity claims. */
function snapshot(dir) {
  const entries = {}
  const walk = (current, prefix) => {
    for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`
      const full = join(current, dirent.name)
      const stat = fs.lstatSync(full)
      if (stat.isSymbolicLink()) {
        entries[relative] = `symlink:${fs.readlinkSync(full)}`
      } else if (stat.isDirectory()) {
        entries[relative] = 'dir'
        walk(full, relative)
      } else {
        entries[relative] = fs.readFileSync(full, 'utf8')
      }
    }
  }
  walk(dir, '')
  return entries
}

/** A plugin source tree under `<repo>/packages/plugin/<name>`. */
function addPluginSource(paths, name, version, files = {}) {
  const dir = join(paths.repo, 'packages', 'plugin', name)
  writeJson(join(dir, '.claude-plugin', 'plugin.json'), { name, version })
  makeTree(dir, { 'skill.md': `# ${name} ${version}\n`, ...files })
  return dir
}

/** The cache dir the plugin manager's own layout would use for this name/version. */
function cachePath(paths, name, version, marketplace = MARKETPLACE) {
  return join(paths.cacheDir, marketplace, name, version)
}

function addMarketplace(paths, installLocation, name = MARKETPLACE) {
  fs.mkdirSync(installLocation, { recursive: true })
  writeJson(paths.knownFile, {
    [name]: {
      source: { source: 'directory', path: installLocation },
      installLocation,
      lastUpdated: OLD_STAMP_TIME,
    },
  })
}

function entry(installPath, options = {}) {
  return {
    scope: 'user',
    installPath,
    version: options.version ?? '1',
    installedAt: OLD_STAMP_TIME,
    lastUpdated: options.lastUpdated ?? OLD_STAMP_TIME,
  }
}

function writeInstalled(paths, plugins) {
  writeJson(paths.installedFile, { version: 2, plugins })
}

function installedEntries(paths, key = `x@${MARKETPLACE}`) {
  return readJson(paths.installedFile).plugins[key]
}

function run(paths, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, '--home', paths.home, '--repo', paths.repo], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

/** A pid that is provably dead: the pid of an already-exited child. */
function deadPid() {
  const result = spawnSync(process.execPath, ['-e', ''])
  assert.equal(result.status, 0)
  assert.equal(typeof result.pid, 'number')
  return result.pid
}

/**
 * The loader's own selection rule (`cc-plugin-loader/src/discovery.ts:279-292`),
 * mirrored here so every selection case asserts the COMPUTED winner, not just
 * the timestamps the script wrote.
 */
function pickInstallPath(raw) {
  let best
  for (const [index, item] of raw.entries()) {
    if (item === null || typeof item !== 'object' || typeof item.installPath !== 'string') continue
    const parsed = typeof item.lastUpdated === 'string' ? Date.parse(item.lastUpdated) : Number.NaN
    const time = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
    const candidate = { path: item.installPath, time, index }
    if (best === undefined || candidate.time > best.time || (candidate.time === best.time && candidate.index > best.index)) {
      best = candidate
    }
  }
  return best?.path
}

/** Standard one-plugin fixture: repo source + marketplace at the repo root + a stale cache dir. */
function basicFixture(options = {}) {
  const paths = makePaths()
  const name = options.name ?? 'x'
  const version = options.version ?? '1'
  addPluginSource(paths, name, version, { 'a.md': 'NEW A\n', 'b.md': 'NEW B\n' })
  addMarketplace(paths, options.installLocation ?? paths.repo)
  const installPath = cachePath(paths, name, version)
  makeTree(installPath, { 'a.md': 'OLD A\n', 'gone.md': 'SHOULD VANISH\n', [STAMP_FILE]: 'stale\n' })
  writeInstalled(paths, { [`${name}@${MARKETPLACE}`]: [entry(installPath, { version })] })
  return { paths, name, version, installPath, key: `${name}@${MARKETPLACE}` }
}

// ------------------------------------------------------------------ (a)/(b)

test('(a) stale cache: full replace, stamp written, lastUpdated bumped, version unchanged', () => {
  const { paths, installPath } = basicFixture()
  try {
    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^refreshed x \(\d+ files\)$/m)

    assert.equal(fs.readFileSync(join(installPath, 'a.md'), 'utf8'), 'NEW A\n')
    assert.equal(fs.readFileSync(join(installPath, 'b.md'), 'utf8'), 'NEW B\n')
    assert.equal(fs.existsSync(join(installPath, 'gone.md')), false, 'a source-deleted file must be GONE from the cache')
    assert.match(fs.readFileSync(join(installPath, STAMP_FILE), 'utf8').trim(), /^[0-9a-f]{64}$/)

    const after = installedEntries(paths)[0]
    assert.equal(after.version, '1', 'same-version refresh must not touch the version')
    assert.equal(after.installedAt, OLD_STAMP_TIME, 'installedAt is not part of the refresh')
    assert.ok(Date.parse(after.lastUpdated) > Date.parse(OLD_STAMP_TIME), 'lastUpdated must move forward')

    // The publish leaves exactly one trash dir (swept later, not here) and no staging.
    const siblings = fs.readdirSync(join(paths.cacheDir, MARKETPLACE, 'x'))
    assert.equal(siblings.filter(name => name.startsWith('.staging-')).length, 0)
    assert.equal(siblings.filter(name => /^\.trash-x-1-\d+-\d+$/.test(name)).length, 1)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

test('(b) fresh stamp: untouched, lastUpdated byte-identical', () => {
  const { paths, installPath } = basicFixture()
  try {
    assert.equal(run(paths).status, 0)
    const first = installedEntries(paths)[0].lastUpdated
    const before = snapshot(installPath)

    const second = run(paths)
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /^unchanged x$/m)
    assert.equal(installedEntries(paths)[0].lastUpdated, first)
    assert.deepEqual(snapshot(installPath), before)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (c)

test('(c) non-cache installPath (claude-owned): skipped and never mutated', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1')
    addMarketplace(paths, paths.repo)
    // The dsh cache root exists (so this is not the degenerate-home no-op); the
    // recorded entry simply points at a claude-owned tree.
    fs.mkdirSync(join(paths.cacheDir, MARKETPLACE), { recursive: true })
    const installPath = join(paths.root, 'claude', 'plugins', 'cache', MARKETPLACE, 'x', '1')
    makeTree(installPath, { 'a.md': 'CLAUDE OWNED\n' })
    writeInstalled(paths, { [`x@${MARKETPLACE}`]: [entry(installPath)] })
    const before = snapshot(installPath)

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^skipped x \(/m)
    assert.deepEqual(snapshot(installPath), before)
    assert.equal(installedEntries(paths)[0].lastUpdated, OLD_STAMP_TIME)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (d)

test('(d/root) installLocation at the repo root exactly (equality arm): accepted', () => {
  const { paths } = basicFixture({ installLocation: undefined })
  try {
    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^refreshed x/m)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

test('(d/nested) installLocation nested under the repo: accepted', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1')
    addMarketplace(paths, join(paths.repo, 'packages'))
    const installPath = cachePath(paths, 'x', '1')
    makeTree(installPath, { 'a.md': 'OLD A\n' })
    writeInstalled(paths, { [`x@${MARKETPLACE}`]: [entry(installPath)] })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^refreshed x/m)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

test('(d/clone) git-clone marketplace inside the home: skipped with the clone notice', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1')
    addMarketplace(paths, join(paths.stateDir, 'marketplaces', MARKETPLACE))
    const installPath = cachePath(paths, 'x', '1')
    makeTree(installPath, { 'a.md': 'OLD A\n' })
    writeInstalled(paths, { [`x@${MARKETPLACE}`]: [entry(installPath)] })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^skipped x \(marketplace is a git clone, not this repo\)$/m)
    assert.equal(fs.readFileSync(join(installPath, 'a.md'), 'utf8'), 'OLD A\n')
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

test('(d/unrelated) unrelated marketplace: skipped with the plain notice', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1')
    addMarketplace(paths, join(paths.root, 'elsewhere'))
    const installPath = cachePath(paths, 'x', '1')
    makeTree(installPath, { 'a.md': 'OLD A\n' })
    writeInstalled(paths, { [`x@${MARKETPLACE}`]: [entry(installPath)] })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^skipped x \(marketplace is not this repo\)$/m)
    assert.doesNotMatch(result.stdout, /git clone/)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (e)

test('(e) crash recovery: a leaf-matched trash sibling is renamed back, then refreshed', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1', { 'a.md': 'NEW A\n' })
    addMarketplace(paths, paths.repo)
    const installPath = cachePath(paths, 'x', '1')
    const trash = join(paths.cacheDir, MARKETPLACE, 'x', `.trash-x-1-${deadPid()}-${Date.now() - 5_000}`)
    makeTree(trash, { 'a.md': 'RESTORED OLD\n' })
    writeInstalled(paths, { [`x@${MARKETPLACE}`]: [entry(installPath)] })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^recovered x$/m)
    assert.match(result.stdout, /^refreshed x \(\d+ files\)$/m)
    assert.equal(fs.readFileSync(join(installPath, 'a.md'), 'utf8'), 'NEW A\n')
    assert.equal(fs.existsSync(trash), false, 'the restored trash dir is gone (renamed back)')
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (f)

test('(f) interrupted staging: a dead-pid .staging- dir is swept and the run succeeds', () => {
  const { paths, installPath } = basicFixture()
  try {
    assert.equal(run(paths).status, 0)
    const staging = join(paths.cacheDir, MARKETPLACE, 'x', `.staging-x-1-${deadPid()}-${Date.now()}`)
    makeTree(staging, { 'half-copied.md': 'PARTIAL\n' })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^unchanged x$/m)
    assert.equal(fs.existsSync(staging), false, 'the orphaned staging dir is reclaimed')
    assert.equal(fs.existsSync(installPath), true)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (g)

test('(g) boundary: a missing leaf whose parent is OUTSIDE the cache is never recovered', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1')
    addMarketplace(paths, paths.repo)
    fs.mkdirSync(join(paths.cacheDir, MARKETPLACE), { recursive: true }) // a real home's cache root, entry pointing outside it
    const externalParent = join(paths.root, 'external', MARKETPLACE, 'x')
    fs.mkdirSync(externalParent, { recursive: true })
    const installPath = join(externalParent, '1') // deliberately missing
    const trash = join(externalParent, `.trash-x-1-${deadPid()}-${Date.now() - 5_000}`)
    makeTree(trash, { 'a.md': 'ONLY COPY\n' })
    writeInstalled(paths, { [`x@${MARKETPLACE}`]: [entry(installPath)] })
    const before = snapshot(join(paths.root, 'external'))

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^skipped x \(/m)
    assert.equal(fs.existsSync(installPath), false, 'nothing outside the cache is renamed into place')
    assert.deepEqual(snapshot(join(paths.root, 'external')), before, 'the external tree is byte-identical')
    assert.equal(installedEntries(paths)[0].lastUpdated, OLD_STAMP_TIME)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (h)

test('(h/i) future winner: its timestamp never decreases and it stays the winner', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1', { 'a.md': 'NEW A\n' })
    addMarketplace(paths, paths.repo)
    const loserPath = cachePath(paths, 'x', 'loser')
    const winnerPath = cachePath(paths, 'x', 'winner')
    makeTree(loserPath, { 'a.md': 'LOSER\n' })
    makeTree(winnerPath, { 'a.md': 'WINNER OLD\n' })
    const future = '2030-01-01T00:00:00.000Z'
    writeInstalled(paths, {
      [`x@${MARKETPLACE}`]: [
        entry(loserPath, { lastUpdated: '2020-01-01T00:00:00.000Z' }),
        entry(winnerPath, { lastUpdated: future }),
      ],
    })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^refreshed x \(\d+ files\)$/m)
    assert.match(result.stdout, /^skipped x \(not the active installation\)$/m)

    const entries = installedEntries(paths)
    assert.equal(pickInstallPath(entries), winnerPath, 'the winner must remain pickInstallPath’s result')
    assert.ok(Date.parse(entries[1].lastUpdated) >= Date.parse(future), 'a future timestamp is never pulled backwards')
    assert.equal(entries[0].lastUpdated, '2020-01-01T00:00:00.000Z', 'non-winners are never bumped')
    assert.equal(fs.readFileSync(join(loserPath, 'a.md'), 'utf8'), 'LOSER\n', 'non-winners are never refreshed')
    assert.equal(fs.readFileSync(join(winnerPath, 'a.md'), 'utf8'), 'NEW A\n')
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

test('(h/ii) shared timestamp: the later array index wins before and after the refresh', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1', { 'a.md': 'NEW A\n' })
    addMarketplace(paths, paths.repo)
    const first = cachePath(paths, 'x', 'first')
    const second = cachePath(paths, 'x', 'second')
    makeTree(first, { 'a.md': 'FIRST\n' })
    makeTree(second, { 'a.md': 'SECOND OLD\n' })
    writeInstalled(paths, {
      [`x@${MARKETPLACE}`]: [entry(first, { lastUpdated: OLD_STAMP_TIME }), entry(second, { lastUpdated: OLD_STAMP_TIME })],
    })
    assert.equal(pickInstallPath(installedEntries(paths)), second, 'precondition: index 1 wins the tie')

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^refreshed x \(\d+ files\)$/m)

    const entries = installedEntries(paths)
    assert.equal(pickInstallPath(entries), second, 'the refreshed winner is still the winner')
    assert.equal(entries[0].lastUpdated, OLD_STAMP_TIME)
    assert.equal(fs.readFileSync(join(first, 'a.md'), 'utf8'), 'FIRST\n')
    assert.equal(fs.readFileSync(join(second, 'a.md'), 'utf8'), 'NEW A\n')
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

test('(h/iii) absent/invalid lastUpdated (-Infinity): the refresh keeps the same winner', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1', { 'a.md': 'NEW A\n' })
    addMarketplace(paths, paths.repo)
    const first = cachePath(paths, 'x', 'first')
    const second = cachePath(paths, 'x', 'second')
    makeTree(first, { 'a.md': 'FIRST\n' })
    makeTree(second, { 'a.md': 'SECOND OLD\n' })
    writeInstalled(paths, {
      [`x@${MARKETPLACE}`]: [
        { scope: 'user', installPath: first, version: '1', installedAt: OLD_STAMP_TIME },
        entry(second, { lastUpdated: 'not-a-date' }),
      ],
    })
    assert.equal(pickInstallPath(installedEntries(paths)), second, 'precondition: the later index wins at -Infinity')

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^refreshed x \(\d+ files\)$/m)

    const entries = installedEntries(paths)
    assert.equal(pickInstallPath(entries), second)
    assert.equal('lastUpdated' in entries[0], false, 'the non-winner gains no timestamp')
    assert.ok(!Number.isNaN(Date.parse(entries[1].lastUpdated)))
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (i)

test('(i) two entries on the winning installPath: both lastUpdated move to the same value', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1', { 'a.md': 'NEW A\n' })
    addMarketplace(paths, paths.repo)
    const installPath = cachePath(paths, 'x', '1')
    makeTree(installPath, { 'a.md': 'OLD A\n' })
    writeInstalled(paths, {
      [`x@${MARKETPLACE}`]: [entry(installPath, { scope: 'user' }), entry(installPath, { scope: 'project' })],
    })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^refreshed x \(\d+ files\)$/m)

    const entries = installedEntries(paths)
    assert.equal(entries[0].lastUpdated, entries[1].lastUpdated)
    assert.ok(Date.parse(entries[0].lastUpdated) > Date.parse(OLD_STAMP_TIME))
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (j)

test('(j) absent leaf with no trash sibling: skipped, no throw, the other plugin still refreshes', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1')
    addPluginSource(paths, 'y', '1', { 'a.md': 'NEW Y\n' })
    addMarketplace(paths, paths.repo)
    const missingLeaf = cachePath(paths, 'x', '1')
    fs.mkdirSync(dirname(missingLeaf), { recursive: true }) // parent exists, leaf does not
    const staleY = cachePath(paths, 'y', '1')
    makeTree(staleY, { 'a.md': 'OLD Y\n' })
    writeInstalled(paths, {
      [`x@${MARKETPLACE}`]: [entry(missingLeaf)],
      [`y@${MARKETPLACE}`]: [entry(staleY)],
    })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^skipped x \(cache directory missing\)$/m)
    assert.match(result.stdout, /^refreshed y \(\d+ files\)$/m)
    assert.equal(fs.readFileSync(join(staleY, 'a.md'), 'utf8'), 'NEW Y\n')
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (k)

test('(k) unconditional sweep: dead-pid staging and a >1h trash are reclaimed with no refresh at all', () => {
  const { paths, installPath } = basicFixture()
  try {
    assert.equal(run(paths).status, 0)
    const staleStaging = join(paths.cacheDir, MARKETPLACE, 'x', `.staging-x-1-${deadPid()}-${Date.now()}`)
    const staleTrash = join(paths.cacheDir, MARKETPLACE, 'x', `.trash-x-1-${deadPid()}-${Date.now() - 2 * 60 * 60 * 1000}`)
    makeTree(staleStaging, { 'half.md': 'PARTIAL\n' })
    makeTree(staleTrash, { 'a.md': 'OLD A\n' })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^unchanged x$/m)
    assert.equal(fs.existsSync(staleStaging), false, 'the dead-pid staging dir is reclaimed')
    assert.equal(fs.existsSync(staleTrash), false, 'the >1h trash dir is reclaimed')
    assert.equal(fs.existsSync(installPath), true)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (l)

test('(l) degenerate marketplaces are skips, not errors, and never block other plugins', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'a', '1')
    addPluginSource(paths, 'b', '1')
    addPluginSource(paths, 'c', '1', { 'a.md': 'NEW C\n' })
    // `ghost` is not in the file at all; `broken` is known but its
    // installLocation does not exist (never created); `dsh` is healthy.
    const missingLocation = join(paths.root, 'gone')
    writeJson(paths.knownFile, {
      [MARKETPLACE]: {
        source: { source: 'directory', path: paths.repo },
        installLocation: paths.repo,
        lastUpdated: OLD_STAMP_TIME,
      },
      broken: {
        source: { source: 'directory', path: missingLocation },
        installLocation: missingLocation,
        lastUpdated: OLD_STAMP_TIME,
      },
    })
    const ghostCache = cachePath(paths, 'a', '1')
    const bCache = cachePath(paths, 'b', '1')
    const cCache = cachePath(paths, 'c', '1')
    makeTree(ghostCache, { 'a.md': 'OLD A\n' })
    makeTree(bCache, { 'a.md': 'OLD B\n' })
    makeTree(cCache, { 'a.md': 'OLD C\n' })
    writeInstalled(paths, {
      'a@ghost': [entry(ghostCache)],
      'b@broken': [entry(bCache)],
      [`c@${MARKETPLACE}`]: [entry(cCache)],
    })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^skipped a \(marketplace unavailable\)$/m)
    assert.match(result.stdout, /^skipped b \(marketplace unavailable\)$/m)
    assert.match(result.stdout, /^refreshed c \(\d+ files\)$/m)
    assert.equal(fs.readFileSync(join(ghostCache, 'a.md'), 'utf8'), 'OLD A\n')
    assert.equal(fs.readFileSync(join(cCache, 'a.md'), 'utf8'), 'NEW C\n')
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (m)

test('(m1) empty home (no plugins/): clean no-op, nothing created', () => {
  const paths = makePaths()
  try {
    fs.mkdirSync(paths.home, { recursive: true })
    const before = snapshot(paths.home)
    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^nothing to do \(no plugin state under .*\)$/m)
    assert.deepEqual(snapshot(paths.home), before)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

test('(m2) plugins/ without installed_plugins.json: clean no-op', () => {
  const paths = makePaths()
  try {
    fs.mkdirSync(paths.cacheDir, { recursive: true })
    const before = snapshot(paths.home)
    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^nothing to do \(no plugin state under .*\)$/m)
    assert.deepEqual(snapshot(paths.home), before)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

test('(m3) state files present but plugins/cache/ removed: clean no-op, state untouched', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1')
    addMarketplace(paths, paths.repo)
    writeInstalled(paths, { [`x@${MARKETPLACE}`]: [entry(cachePath(paths, 'x', '1'))] })
    const stateBefore = fs.readFileSync(paths.installedFile, 'utf8')

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^nothing to do \(no plugin state under .*\)$/m)
    assert.equal(fs.readFileSync(paths.installedFile, 'utf8'), stateBefore)
    assert.equal(fs.existsSync(paths.cacheDir), false, 'the missing cache root is not re-created')
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (n)

test('(n) symlink escape: contained parent, canonical target outside ⇒ cache boundary, no mutation', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1')
    addMarketplace(paths, paths.repo)
    const external = join(paths.root, 'outside', 'target')
    makeTree(external, { 'a.md': 'EXTERNAL\n' })
    const parent = join(paths.cacheDir, MARKETPLACE, 'x')
    fs.mkdirSync(parent, { recursive: true })
    const installPath = join(parent, '1')
    fs.symlinkSync(external, installPath, 'dir')
    writeInstalled(paths, { [`x@${MARKETPLACE}`]: [entry(installPath)] })
    const externalBefore = snapshot(external)

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^skipped x \(cache boundary\)$/m)
    assert.deepEqual(snapshot(external), externalBefore, 'the external tree is byte-identical')
    assert.deepEqual(fs.readdirSync(parent), ['1'], 'no staging/trash dir was ever created')
    assert.equal(fs.lstatSync(installPath).isSymbolicLink(), true)
    assert.equal(installedEntries(paths)[0].lastUpdated, OLD_STAMP_TIME)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (o)

test('(o) missing cache subtree: per-key skip, no throw, the other plugin still refreshes', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '1')
    addPluginSource(paths, 'y', '1', { 'a.md': 'NEW Y\n' })
    addMarketplace(paths, paths.repo)
    const staleY = cachePath(paths, 'y', '1')
    makeTree(staleY, { 'a.md': 'OLD Y\n' })
    writeInstalled(paths, {
      [`x@${MARKETPLACE}`]: [entry(cachePath(paths, 'x', '1'))], // whole subtree deleted
      [`y@${MARKETPLACE}`]: [entry(staleY)],
    })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^skipped x \(cache subtree missing\)$/m)
    assert.match(result.stdout, /^refreshed y \(\d+ files\)$/m)
    assert.equal(fs.readFileSync(join(staleY, 'a.md'), 'utf8'), 'NEW Y\n')
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (p)

test('(p) leaf-matched trash: recovery restores only the leaf the winner names', () => {
  const paths = makePaths()
  try {
    addPluginSource(paths, 'x', '2', { 'a.md': 'NEW A\n' })
    addMarketplace(paths, paths.repo)
    const olderLeaf = cachePath(paths, 'x', '1') // non-winner, missing, no trash
    const winnerLeaf = cachePath(paths, 'x', '2') // winner, missing, crashed copy beside it
    const crashed = join(paths.cacheDir, MARKETPLACE, 'x', `.trash-x-2-${deadPid()}-${Date.now() - 5_000}`)
    makeTree(crashed, { 'a.md': 'CRASHED COPY\n' })
    writeInstalled(paths, {
      [`x@${MARKETPLACE}`]: [
        entry(olderLeaf, { version: '1', lastUpdated: '2025-01-01T00:00:00.000Z' }),
        entry(winnerLeaf, { version: '2', lastUpdated: '2026-06-01T00:00:00.000Z' }),
      ],
    })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^recovered x$/m)
    assert.match(result.stdout, /^refreshed x \(\d+ files\)$/m)
    assert.equal(fs.readFileSync(join(winnerLeaf, 'a.md'), 'utf8'), 'NEW A\n')
    assert.equal(fs.existsSync(olderLeaf), false, 'the older missing version must not consume the winner’s trash')
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (q)

test('(q) sweep exemption: a >1h trash for a still-missing non-winning leaf survives (hyphenated name + version)', () => {
  const paths = makePaths()
  try {
    const name = 'dsh-cc-agents'
    const winnerVersion = '0.9.9'
    const missingVersion = '0.3.0-rc.2'
    // (q)(i) both the plugin name and the version are hyphenated: a
    // name-splitting implementation mis-derives the leaf here.
    addPluginSource(paths, name, winnerVersion, { 'a.md': 'NEW A\n' })
    addMarketplace(paths, paths.repo)
    const winnerLeaf = cachePath(paths, name, winnerVersion)
    const missingLeaf = cachePath(paths, name, missingVersion)
    makeTree(winnerLeaf, { 'a.md': 'OLD A\n' })
    writeInstalled(paths, {
      [`${name}@${MARKETPLACE}`]: [entry(missingLeaf, { version: missingVersion, lastUpdated: '2025-01-01T00:00:00.000Z' }), entry(winnerLeaf, { version: winnerVersion, lastUpdated: '2026-06-01T00:00:00.000Z' })],
    })
    // First run: the winner is refreshed, the non-winner stays skipped.
    assert.equal(run(paths).status, 0)

    // (q)(ii) the trash belongs to the MISSING NON-WINNING leaf, beside the
    // intact winner: recovery cannot rescue it, so the sweep must exempt it.
    const survivor = join(paths.cacheDir, MARKETPLACE, name, `.trash-${name}-${missingVersion}-${deadPid()}-${Date.now() - 2 * 60 * 60 * 1000}`)
    makeTree(survivor, { 'a.md': 'ONLY COPY\n' })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /^unchanged dsh-cc-agents$/m)
    assert.equal(fs.existsSync(survivor), true, 'a trash dir whose leaf is still missing is the only recovery copy')
    assert.equal(fs.readFileSync(join(survivor, 'a.md'), 'utf8'), 'ONLY COPY\n')
    assert.equal(fs.existsSync(missingLeaf), false)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (r)

test('(r) real publish interruption: the intermediate state is a leaf-bearing trash, and the next run recovers it', () => {
  const { paths, installPath } = basicFixture()
  try {
    const interrupted = run(paths, { DSH_CC_PLUGIN_CACHE_FAULT: 'after-first-rename' })
    assert.notEqual(interrupted.status, 0, 'the fault hook must abort the publication')

    // The INTERMEDIATE state, asserted first: the installPath is gone and a
    // leaf-bearing trash sibling holds the previous copy.
    assert.equal(fs.existsSync(installPath), false, 'the publish stopped between its two renames')
    const parent = dirname(installPath)
    const trashNames = fs.readdirSync(parent).filter(name => name.startsWith('.trash-'))
    assert.equal(trashNames.length, 1)
    assert.match(trashNames[0], /^\.trash-x-1-\d+-\d+$/, 'the trash name encodes name + leaf + pid + ts')
    assert.equal(fs.readFileSync(join(parent, trashNames[0], 'a.md'), 'utf8'), 'OLD A\n')
    assert.equal(
      fs.readFileSync(paths.installedFile, 'utf8').includes('"lastUpdated": "2026-01-01T00:00:00.000Z"'),
      true,
      'the interruption writes no state',
    )

    const second = run(paths)
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /^recovered x$/m)
    assert.match(second.stdout, /^refreshed x \(\d+ files\)$/m)
    assert.equal(fs.readFileSync(join(installPath, 'a.md'), 'utf8'), 'NEW A\n')
    assert.equal(pickInstallPath(installedEntries(paths)), installPath, 'discovery still resolves the restored path')
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

// --------------------------------------------------------------------- (s)

test('(s) version-prefix collision: a trash for 1.0.0-rc.1 is never taken as the 1.0.0 leaf’s recovery copy', () => {
  const paths = makePaths()
  try {
    // `1.0.0` is a STRING prefix of `1.0.0-rc.1`, so a bare startsWith matcher
    // would treat the rc trash as the winner's own recovery copy: it would
    // rename another version's bytes onto the winner's installPath and destroy
    // that version's only copy. The strict `<pid>-<ts>` tail check forbids it.
    addPluginSource(paths, 'x', '1.0.0', { 'a.md': 'NEW A\n' })
    addMarketplace(paths, paths.repo)
    const winnerLeaf = cachePath(paths, 'x', '1.0.0') // winner, missing, NO trash of its own
    const longerLeaf = cachePath(paths, 'x', '1.0.0-rc.1')
    const foreignTrash = join(
      paths.cacheDir, MARKETPLACE, 'x',
      `.trash-x-1.0.0-rc.1-${deadPid()}-${Date.now() - 5_000}`,
    )
    makeTree(foreignTrash, { 'a.md': 'RC ONLY COPY\n' })
    writeInstalled(paths, {
      [`x@${MARKETPLACE}`]: [entry(winnerLeaf, { version: '1.0.0', lastUpdated: '2026-06-01T00:00:00.000Z' })],
    })

    const result = run(paths)
    assert.equal(result.status, 0, result.stderr)
    // The rc trash must survive untouched and must NOT be renamed to the winner.
    assert.equal(fs.existsSync(foreignTrash), true, 'another version’s trash is not this leaf’s recovery copy')
    assert.equal(fs.readFileSync(join(foreignTrash, 'a.md'), 'utf8'), 'RC ONLY COPY\n')
    assert.match(result.stdout, /^skipped x \(cache directory missing\)$/m)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})
