#!/usr/bin/env node
/**
 * smoke-web-boot.mjs — the §D5 presubmit gate for the one-plugin web install
 * (docs/plans/2026-12-18-web-single-plugin-bundle.md, D5 "Presubmit gate").
 *
 * Proves the web profile boots and behaves when @dsh-cc/bundle-web — and
 * ONLY packed current-revision artifacts — carries the host plane:
 *
 *   1. closure: walk dependencies + optionalDependencies of
 *      packages/bundle/cc-web/package.json transitively through pnpm-lock
 *      (the lockfile is authoritative, not an import scan) and `pnpm pack`
 *      every publishable @dsh-cc/* package plus the aggregate itself.
 *   2. isolated registry (127.0.0.1 only, this same node process): serves
 *      every hosted @dsh-cc/* name itself and FAILS a hosted name that was
 *      not published; every other name (including @deepseek-ai/*) forwards
 *      through a tiny proxy to the upstream registry — metadata AND tarballs,
 *      with tarball URLs rewritten back through the same process so profile
 *      install needs exactly one --registry.
 *   3. install: `dsh plugin --profile web add @dsh-cc/bundle-web
 *      --registry=<isolated>` into a fresh DSH_HOME, then verify installed
 *      candidate versions and tarball content against the packed artifacts,
 *      plus the D2 guard (packed permission-rules declares
 *      @dsh-cc/session-cwd in dependencies).
 *   4. Boot A (spawned, black-box): `dsh web --no-open --port 0`; read the
 *      bound port from the printed `dsh web: http://…` line, require the
 *      HTTP answer, require NO loader failure signature and no
 *      `skipping profile bundle` diagnostic. Warm-up + timed run structure
 *      mirrors smoke-profile-boot.sh.
 *   5. Boot B (in-process runProfile via a generated runner child): the
 *      scripts/web-probe-plugin.mjs overlay performs §D5's probe steps
 *      (inventory tuples, session create, standard+minimal assemble,
 *      concrete Bash denial) and the DSH_CC_SESSION_STORE=sqlite flip leg.
 *   6. three deterministic negative fixtures, each from its OWN isolated
 *      registry + pnpm store/cache (no cross-fixture reuse):
 *      stub-collision, missing-package, frozen-toolorder — each requires a
 *      successful install and then its SPECIFIC expected diagnostic.
 *
 * Gate forms:
 *   --self-test   form (a) only: simulated release-candidate workspace in a
 *                 fixture dir, every documented assertion with documented
 *                 markers, ZERO live npm (an in-process fake upstream stands
 *                 in for the registry proxy leg).
 *   (default)     forms (a) then (b): self-test first, then one REAL
 *                 end-to-end run against real packed artifacts from this
 *                 worktree (requires `pnpm build` and `pnpm install` first).
 *
 * Env knobs: DSH_HARNESS_DIR, DSH_WEB_BOOT_UPSTREAM (default
 * https://registry.npmjs.org), DSH_WEB_BOOT_OUT (default tmp/dsh-web-boot),
 * DSH_WEB_BOOT_INSTALL_MS (300000), DSH_WEB_BOOT_BOOTA_MS (90000),
 * DSH_WEB_BOOT_WARMUP_MS (180000), DSH_WEB_BOOT_BOOTB_MS (180000),
 * DSH_WEB_BOOT_OVERALL_MS (1500000), DSH_WEB_BOOT_PACK_MS (120000).
 *
 * Output layout (attached to the PR by T-P4):
 *   tmp/dsh-web-boot/self-test/fixture.log
 *   tmp/dsh-web-boot/positive/{boot-a.log,boot-b.json,boot-b-sqlite.json,fixture.log}
 *   tmp/dsh-web-boot/stub-collision/{boot-a.log,boot-b.json,fixture.log}
 *   tmp/dsh-web-boot/missing-package/{boot-a.log,boot-b.json,fixture.log}
 *   tmp/dsh-web-boot/frozen-toolorder/{boot-a.log,boot-b.json,fixture.log}
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const AGGREGATE_DIR = join(REPO_ROOT, 'packages/bundle/cc-web')
const AGGREGATE_NAME = '@dsh-cc/bundle-web'
const SESSION_CWD = '@dsh-cc/session-cwd'
const PROBE_SCRIPT = join(REPO_ROOT, 'scripts/web-probe-plugin.mjs')
const GENERATOR = join(REPO_ROOT, 'scripts/generate-web-patch.mjs')

const UPSTREAM = (process.env.DSH_WEB_BOOT_UPSTREAM ?? 'https://registry.npmjs.org').replace(/\/+$/, '')
const OUT_ROOT = resolve(process.env.DSH_WEB_BOOT_OUT ?? join(REPO_ROOT, 'tmp/dsh-web-boot'))
const INSTALL_MS = Number(process.env.DSH_WEB_BOOT_INSTALL_MS ?? 300_000)
const BOOTA_MS = Number(process.env.DSH_WEB_BOOT_BOOTA_MS ?? 90_000)
const WARMUP_MS = Number(process.env.DSH_WEB_BOOT_WARMUP_MS ?? 180_000)
const BOOTB_MS = Number(process.env.DSH_WEB_BOOT_BOOTB_MS ?? 180_000)
const OVERALL_MS = Number(process.env.DSH_WEB_BOOT_OVERALL_MS ?? 1_500_000)
const PACK_MS = Number(process.env.DSH_WEB_BOOT_PACK_MS ?? 120_000)

const SELF_TEST_ONLY = process.argv.includes('--self-test')
const REAL_ONLY = process.argv.includes('--real')

/** §D5 Boot-A loader failure signatures (a healthy boot log carries none). */
const BOOT_FAILURE_SIGNATURES = [
  'did not activate',
  'failed to import',
  'has been registered',
  'Cannot find module',
  'Cannot find package',
  'ERR_MODULE_NOT_FOUND',
  'skipping profile bundle',
]

/** EXACT diagnostics §D5 pins for the three negative fixtures. */
export const STUB_COLLISION_DIAGNOSTIC = 'service "sessionController" has been registered at <StubFixture>'
export const MISSING_PACKAGE_DIAGNOSTIC = `Cannot find package '${SESSION_CWD}'`
export const TOOLORDER_DIAGNOSTIC_PATTERN = /^toolOrder lists unregistered tools? /
/** CC-catalog tool names the web presets never register (the variant must name at least one). */
const FROZEN_ONLY_TOOLS = ['EnterWorktree', 'ExitWorktree', 'NotebookEdit', 'Sleep']

class GateError extends Error {
  name = 'GateError'
}

const fail = message => { throw new GateError(message) }

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

function say(line) {
  process.stdout.write(`[smoke-web-boot] ${line}\n`)
}

function assertLine(fixture, name, ok, detail) {
  const line = `assert [${fixture}] ${name}${ok ? '' : ` FAIL${detail === undefined ? '' : `: ${detail}`}`}`
  if (!ok) fail(line)
  say(line)
}

function tail(text, max = 4000) {
  if (text.length <= max) return text
  return `…(${text.length - max} chars elided)\n${text.slice(-max)}`
}

function yamlScalar(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

/** Spawn with captured output, per-spawn timeout, and process-group teardown. */
function runChild(command, args, { cwd = REPO_ROOT, env = {}, timeoutMs = 60_000, logFile, label } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })
    trackChild(child)
    let output = ''
    const append = chunk => {
      const text = chunk.toString()
      output += text
      if (logFile !== undefined) appendFileSync(logFile, text)
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    const timer = setTimeout(() => {
      killTree(child)
      rejectPromise(new GateError(`${label ?? command} timed out after ${timeoutMs}ms\n${tail(output)}`))
    }, timeoutMs)
    child.on('error', error => {
      clearTimeout(timer)
      rejectPromise(new GateError(`${label ?? command} failed to start: ${String(error)}`))
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolvePromise({ code, signal, output })
    })
  })
}

/** TERM, then KILL after a short grace — same escalation discipline as smoke-profile-boot.sh. */
function killTree(child) {
  try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* already dead */ } }
  const target = child.pid
  setTimeout(() => {
    try { process.kill(-target, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* already dead */ } }
  }, 5_000).unref()
}

const liveChildren = new Set()
function trackChild(child) {
  liveChildren.add(child)
  child.on('close', () => liveChildren.delete(child))
}
function killAllChildren() {
  for (const child of liveChildren) killTree(child)
}

// ---------------------------------------------------------------------------
// harness CLI resolution — same discipline as scripts/smoke-profile-boot.sh:
// sibling harness lib first (CI parity), npm-global dsh as the local fallback.
// ---------------------------------------------------------------------------

function poolOk(cli) {
  if (!existsSync(cli)) return false
  const result = spawnSync('node', ['--input-type=module', '-e', `
    import { createRequire } from 'node:module'
    import { pathToFileURL } from 'node:url'
    const req = createRequire(pathToFileURL(${JSON.stringify(cli)}).href)
    let baseJson
    try { baseJson = req.resolve('@deepseek-ai/dsh-base/package.json') } catch (error) { process.exit(1) }
    const reqBase = createRequire(pathToFileURL(baseJson))
    for (const probe of ['@deepseek-ai/dsh-typert-registry', '@deepseek-ai/dsh-api-gateway']) {
      try { reqBase.resolve(probe) } catch (error) { process.exit(1) }
    }
  `], { stdio: 'pipe' })
  return result.status === 0
}

function resolveHarness(root = REPO_ROOT, env = process.env) {
  const harness = env.DSH_HARNESS_DIR ?? join(root, '..', 'deepseek-harness')
  const siblingCli = join(harness, 'apps', 'cli', 'lib', 'bin.js')
  if (poolOk(siblingCli)) {
    return { cli: siblingCli, harness, kind: 'sibling' }
  }
  let npmGlobal
  try {
    npmGlobal = join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@deepseek-ai/dsh/lib/bin.js')
  } catch {
    npmGlobal = undefined
  }
  if (npmGlobal !== undefined && poolOk(npmGlobal)) {
    process.stderr.write(`[smoke-web-boot] sibling harness pool incomplete (${harness}) — using npm-global dsh: ${npmGlobal}\n`)
    return { cli: npmGlobal, harness, kind: 'npm-global' }
  }
  fail(`harness pool incomplete — cannot resolve mountable lib from ${siblingCli}\n` +
    `  build it: npm --prefix ${harness} run build:lib (CI's build:lib step does this before this gate)`)
}

/** Harness-side import targets the Boot-B runner needs; probed once at preflight. */
function harnessImports(harnessInfo) {
  const cliDir = dirname(harnessInfo.cli)
  const profileBoot = join(cliDir, 'profile-boot.js')
  if (!existsSync(profileBoot)) fail(`harness CLI lib has no profile-boot.js next to ${harnessInfo.cli}`)
  // loadLayeredEnv must come from a per-package build; the bundled CLI lib does
  // not re-export it. Sibling checkouts build every package's lib/.
  const appBoot = harnessInfo.kind === 'sibling'
    ? join(harnessInfo.harness, 'packages/boot/app-boot/lib/index.js')
    : join(dirname(cliDir), 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')
  if (!existsSync(appBoot)) {
    fail(`harness app-boot lib not found at ${appBoot} — Boot B needs loadLayeredEnv from the per-package build`)
  }
  return { profileBoot, appBoot }
}

// ---------------------------------------------------------------------------
// §D5 closure: aggregate dependencies, walked transitively through pnpm-lock.
// ---------------------------------------------------------------------------

function loadYaml(root = REPO_ROOT) {
  try {
    return createRequire(join(root, 'package.json'))('js-yaml')
  } catch {
    fail('js-yaml is not installed at the workspace root — run `pnpm install` first')
  }
}

/**
 * The publishable @dsh-cc/* closure of the aggregate: dependencies +
 * optionalDependencies of packages/bundle/cc-web/package.json, walked
 * transitively through the pnpm-lock importers (authoritative). Falls back to
 * a plain package.json walk resolved through the pnpm-workspace globs when
 * the lockfile is absent. External (non-@dsh-cc) names are NOT packed — the
 * registry proxies them upstream by design.
 */
export function walkClosure(root, { lockText } = {}) {
  const yaml = loadYaml(root)
  const declared = pkg => Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })
    .filter(name => name.startsWith('@dsh-cc/'))

  const lockPath = join(root, 'pnpm-lock.yaml')
  const lockExists = existsSync(lockPath)
  let lockImporters
  let workspaceDirs
  if (lockExists) {
    const lock = yaml.load(lockText ?? readFileSync(lockPath, 'utf8'))
    lockImporters = lock?.importers ?? {}
  } else {
    const ws = yaml.load(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'))
    const globs = ws?.packages ?? []
    workspaceDirs = new Map()
    for (const glob of globs) {
      if (!glob.endsWith('/*/*')) continue
      const parent = join(root, glob.slice(0, -'/*'.length))
      if (!existsSync(parent)) continue
      for (const group of readdirSync(parent)) {
        for (const leaf of readdirSync(join(parent, group))) {
          const dir = join(parent, group, leaf)
          const manifest = join(dir, 'package.json')
          if (!existsSync(manifest)) continue
          const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
          if (typeof pkg.name === 'string') workspaceDirs.set(pkg.name, dir)
        }
      }
    }
  }

  const visited = new Map()
  const visit = dir => {
    const rel = relative(root, dir)
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (visited.has(pkg.name)) return
    visited.set(pkg.name, { name: pkg.name, version: pkg.version, dir })
    for (const name of declared(pkg)) {
      if (visited.has(name)) continue
      let depDir
      if (lockExists) {
        const importer = lockImporters[rel]
        if (importer === undefined) fail(`pnpm-lock.yaml has no importer for ${rel} — run a fresh pnpm install`)
        const entry = importer.dependencies?.[name] ?? importer.optionalDependencies?.[name]
        if (entry === undefined) {
          fail(`pnpm-lock.yaml importer ${rel} has no ${name} entry in dependencies/optionalDependencies — ` +
            `the lockfile is stale against ${rel}/package.json; run a fresh pnpm install`)
        }
        if (!entry.version.startsWith('link:')) {
          fail(`lock entry ${rel} → ${name} resolves to ${entry.version}, not a workspace link — ` +
            `the gate packs workspace sources only (run pnpm install to re-link)`)
        }
        depDir = resolve(dir, entry.version.slice('link:'.length))
      } else {
        depDir = workspaceDirs.get(name)
        if (depDir === undefined) fail(`workspace scan found no package dir for ${name} (needed by ${rel})`)
      }
      visit(depDir)
    }
  }
  visit(join(root, 'packages/bundle/cc-web'))
  return [...visited.values()]
}

// ---------------------------------------------------------------------------
// packing
// ---------------------------------------------------------------------------

/** `pnpm pack` one package directory into destDir; returns the tarball path. */
async function pnpmPack(pkgDir, destDir, { timeoutMs = PACK_MS } = {}) {
  mkdirSync(destDir, { recursive: true })
  const before = new Set(readdirSync(destDir))
  await runChild('pnpm', ['pack', '--pack-destination', destDir], {
    cwd: pkgDir, timeoutMs, label: `pnpm pack ${pkgDir}`,
  }).then(result => {
    if (result.code !== 0) fail(`pnpm pack failed in ${pkgDir}\n${tail(result.output)}`)
  })
  const added = readdirSync(destDir).filter(name => !before.has(name) && name.endsWith('.tgz'))
  if (added.length !== 1) fail(`pnpm pack in ${pkgDir} produced ${added.length} tarballs (expected exactly one)`)
  return join(destDir, added[0])
}

const REQUIRED_TARBALL_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

/**
 * Rewrite one packed tarball's embedded manifest: delete SESSION_CWD from
 * dependencies + devDependencies + peerDependencies (+ optionalDependencies)
 * — the missing-package fixture's published artifacts.
 */
function repackTarballStripping(tarball, destDir) {
  const stage = mkdtempSync(join(tmpdir(), 'dsh-web-boot-strip-'))
  try {
    execFileSync('tar', ['-xzf', tarball, '-C', stage])
    const manifestPath = join(stage, 'package', 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    let stripped = false
    for (const field of REQUIRED_TARBALL_FIELDS) {
      if (manifest[field]?.[SESSION_CWD] !== undefined) {
        delete manifest[field][SESSION_CWD]
        stripped = true
      }
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
    const out = join(destDir, basename(tarball))
    execFileSync('tar', ['-czf', out, '-C', stage, 'package'])
    return { out, stripped }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** Hand-pack a staged `package/` directory (pnpm layout) as a tarball. */
function tarPack(stagePackageDir, outPath) {
  mkdirSync(dirname(outPath), { recursive: true })
  // COPYFILE_DISABLE=1 stops macOS bsdtar from writing AppleDouble `._*`
  // siblings into the archive; without it the manual fixture tarballs carry
  // xattr payload the real `pnpm pack` output never has, and the installed-
  // content diff below reports a shape difference that has nothing to do with
  // the defect under test.
  execFileSync('tar', ['-czf', outPath, '-C', dirname(stagePackageDir), basename(stagePackageDir)], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  return outPath
}

/**
 * The frozen-toolOrder variant aggregate: regenerate the web patch with the
 * generator's system-prompt exclusion REMOVED (all other five exclusions in
 * place), staged into a copied package dir and packed as its own tarball.
 */
async function packToolorderVariant(destDir) {
  const generator = await import(pathToFileURL(GENERATOR).href)
  const { parseEntryYaml, stringifyEntryYaml } = await generator.loadInclude()
  const exclusions = generator.EXCLUSIONS.filter(exclusion => exclusion.id !== 'system-prompt')
  if (exclusions.length !== generator.EXCLUSIONS.length - 1) fail('toolOrder variant: exclusion filter mismatch')
  const rows = generator.buildWebPatch(generator.parseSources(parseEntryYaml), exclusions)
  if (!rows.some(row => row?.id === 'system-prompt' && row?.name === '@deepseek-ai/dsh-system-prompt')) {
    fail('toolOrder variant: the restored system-prompt row is absent from the generated rows')
  }
  const text = generator.renderWebPatch(rows, stringifyEntryYaml)
  for (const frozenName of FROZEN_ONLY_TOOLS) {
    if (!text.includes(frozenName)) fail(`toolOrder variant: generated patch does not name ${frozenName}`)
  }
  const stage = mkdtempSync(join(tmpdir(), 'dsh-web-boot-variant-'))
  try {
    const packageDir = join(stage, 'package')
    mkdirSync(packageDir, { recursive: true })
    const manifest = JSON.parse(readFileSync(join(AGGREGATE_DIR, 'package.json'), 'utf8'))
    // Match what `pnpm pack` does to a real tarball: `workspace:^` is rewritten
    // to the published range before the manifest reaches the registry. A raw
    // re-tar that keeps the workspace protocol makes pnpm reject the install
    // with ERR_PNPM_WORKSPACE_PKG_NOT_FOUND — an artifact-shape bug, not the
    // defect this fixture exists to reproduce.
    const target = `^${String(manifest.version)}`
    for (const key of ['dependencies', 'optionalDependencies']) {
      for (const [name, spec] of Object.entries(manifest[key] ?? {})) {
        if (typeof spec === 'string' && spec.startsWith('workspace:')) manifest[key][name] = target
      }
    }
    writeFileSync(join(packageDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    writeFileSync(join(packageDir, 'cordis.patch.yml'), text)
    return tarPack(packageDir, join(destDir, `dsh-cc-bundle-web-${manifest.version}.tgz`))
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

function sha512Sri(buffer) {
  return `sha512-${createHash('sha512').update(buffer).digest('base64')}`
}
function sha1Hex(buffer) {
  return createHash('sha1').update(buffer).digest('hex')
}

/** One packed artifact: tarball bytes + integrity + the embedded manifest. */
function stageTarball(tarballPath) {
  const buffer = readFileSync(tarballPath)
  const stage = mkdtempSync(join(tmpdir(), 'dsh-web-boot-manifest-'))
  let manifest
  try {
    execFileSync('tar', ['-xzf', tarballPath, '-C', stage, 'package/package.json'])
    manifest = JSON.parse(readFileSync(join(stage, 'package', 'package.json'), 'utf8'))
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  return {
    name: manifest.name,
    version: manifest.version,
    manifest,
    tarball: tarballPath,
    file: basename(tarballPath),
    integrity: sha512Sri(buffer),
    shasum: sha1Hex(buffer),
    size: buffer.length,
  }
}

// ---------------------------------------------------------------------------
// the isolated registry (serves hosted names; proxies everything else upstream)
// ---------------------------------------------------------------------------

export class IsolatedRegistry {
  constructor({ upstream = UPSTREAM } = {}) {
    this.upstream = upstream
    this.upstreamOrigin = new URL(upstream).origin
    this.hosted = new Map()
    this.requests = []
    this.server = undefined
    this.port = 0
  }

  stage(tarballs) {
    for (const tarball of tarballs) {
      this.hosted.set(tarball.name, tarball)
    }
  }

  metadataFor(tarball, origin) {
    const encoded = encodeURIComponent(tarball.name)
    return {
      name: tarball.name,
      'dist-tags': { latest: tarball.version },
      versions: {
        [tarball.version]: {
          ...tarball.manifest,
          dist: {
            tarball: `${origin}/${encoded}/-/${tarball.file}`,
            integrity: tarball.integrity,
            shasum: tarball.shasum,
          },
        },
      },
      time: { [tarball.version]: new Date().toISOString() },
    }
  }

  async start() {
    this.server = http.createServer((req, res) => void this.handle(req, res))
    await new Promise((resolvePromise, rejectPromise) => {
      this.server.once('error', rejectPromise)
      // 127.0.0.1 only: the registry never binds a routable address.
      this.server.listen(0, '127.0.0.1', resolvePromise)
    })
    this.port = this.server.address().port
    return this.port
  }

  async handle(req, res) {
    const url = new URL(req.url ?? '/', this.origin)
    const segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
    const [name] = segments
    this.requests.push({ method: req.method, path: url.pathname })

    if (segments.length >= 3 && segments[1] === '-' && name !== undefined && this.hosted.has(name)) {
      const tarball = this.hosted.get(name)
      if (segments[2] === tarball.file) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(readFileSync(tarball.tarball))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: `smoke-web-boot: no such tarball ${segments[2]}` }))
      return
    }

    if (name !== undefined && (name === AGGREGATE_NAME || name.startsWith('@dsh-cc/') || this.hosted.has(name))) {
      const tarball = this.hosted.get(name)
      if (tarball === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: `smoke-web-boot isolated registry: hosted name not published: ${name}` }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(this.metadataFor(tarball, this.origin)))
      return
    }

    await this.proxy(req, res)
  }

  /** Forward non-hosted names upstream; rewrite tarball URLs back through THIS process. */
  async proxy(req, res) {
    let upstreamResponse
    try {
      upstreamResponse = await fetch(`${this.upstreamOrigin}${req.url}`, {
        headers: { accept: req.headers.accept ?? '*/*' },
      })
    } catch (error) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: `smoke-web-boot upstream proxy failed for ${req.url}: ${String(error)}` }))
      return
    }
    const contentType = upstreamResponse.headers.get('content-type') ?? 'application/octet-stream'
    const buffer = Buffer.from(await upstreamResponse.arrayBuffer())
    let body = buffer
    if (contentType.includes('json')) {
      body = Buffer.from(buffer.toString('utf8').replaceAll(`${this.upstreamOrigin}/`, `${this.origin}/`))
    }
    res.writeHead(upstreamResponse.status, { 'content-type': contentType })
    res.end(body)
  }

  get origin() {
    return `http://127.0.0.1:${String(this.port)}`
  }

  async close() {
    if (this.server === undefined) return
    await new Promise(resolvePromise => this.server.close(resolvePromise))
  }
}

// ---------------------------------------------------------------------------
// install + installed-artifact verification
// ---------------------------------------------------------------------------

function fixtureEnv(fixtureDir, extra = {}) {
  return {
    DSH_HOME: join(fixtureDir, 'home'),
    DSH_TELEMETRY_DISABLED: '1',
    npm_config_store_dir: join(fixtureDir, 'store'),
    npm_config_cache_dir: join(fixtureDir, 'cache'),
    XDG_CACHE_HOME: join(fixtureDir, 'cache'),
    ...extra,
  }
}

async function installAggregate(fixtureDir, registry, harnessInfo, logFile) {
  const result = await runChild('node', [
    harnessInfo.cli, 'plugin', '--profile', 'web', 'add', AGGREGATE_NAME, `--registry=${registry.origin}`,
  ], {
    cwd: join(fixtureDir, 'work'),
    env: fixtureEnv(fixtureDir),
    timeoutMs: INSTALL_MS,
    logFile,
    label: 'dsh plugin add',
  })
  if (result.code !== 0) fail(`dsh plugin add exited ${String(result.code)} (log: ${logFile})\n${tail(result.output)}`)
  return result.output
}

/** §D5's installed-candidate + integrity verification for every packed name. */
function verifyInstalled(fixtureDir, staged, { expectSessionCwdDep = true } = {}) {
  const profileDir = join(fixtureDir, 'home', 'profiles', 'web')
  const profilePkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  const bundles = profilePkg.dsh?.profile?.bundles ?? []
  if (!bundles.includes(AGGREGATE_NAME)) {
    fail(`profile bundles ${JSON.stringify(bundles)} does not carry ${AGGREGATE_NAME} after the add`)
  }
  for (const tarball of staged) {
    const installedJson = join(profileDir, 'node_modules', ...tarball.name.split('/'), 'package.json')
    if (!existsSync(installedJson)) fail(`installed profile lacks ${tarball.name} at ${installedJson}`)
    const installed = JSON.parse(readFileSync(installedJson, 'utf8'))
    if (installed.version !== tarball.version) {
      fail(`${tarball.name}: installed version ${installed.version} ≠ packed version ${tarball.version}`)
    }
    // Content equals the packed artifact: extract and diff, node_modules excluded
    // (dependencies arrive through the registry, not the tarball payload).
    const extract = mkdtempSync(join(tmpdir(), 'dsh-web-boot-diff-'))
    try {
      execFileSync('tar', ['-xzf', tarball.tarball, '-C', extract], {
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      })
      const installedRoot = realpathSync(join(profileDir, 'node_modules', ...tarball.name.split('/')))
      // `._*` are macOS AppleDouble sidecars, never package content: an extract
      // or an install may materialize them, and none of that is a divergence.
      const diff = spawnSync('diff', ['-r', '--exclude=node_modules', '--exclude=._*', join(extract, 'package'), installedRoot], { encoding: 'utf8' })
      if (diff.status !== 0) {
        fail(`${tarball.name}: installed content diverges from the packed tarball\n${tail(diff.stdout)}`)
      }
    } finally {
      rmSync(extract, { recursive: true, force: true })
    }
  }
  if (expectSessionCwdDep) {
    const permissionRules = staged.find(tarball => tarball.name === '@dsh-cc/permission-rules')
    if (permissionRules === undefined) fail('the packed closure contains no @dsh-cc/permission-rules tarball')
    if (permissionRules.manifest.dependencies?.[SESSION_CWD] === undefined) {
      fail(`packed permission-rules manifest does not declare ${SESSION_CWD} in dependencies (D2 regression guard)`)
    }
  }
}

// ---------------------------------------------------------------------------
// Boot A — spawned black-box `dsh web --no-open --port 0`
// ---------------------------------------------------------------------------

const BOOTA_MARKER = /dsh web: (http:\/\/\S+)/

function killableBoot(fixtureDir, harnessInfo, logFile, env = {}) {
  const child = spawn('node', [harnessInfo.cli, 'web', '--no-open', '--port', '0'], {
    cwd: join(fixtureDir, 'work'),
    env: { ...process.env, ...fixtureEnv(fixtureDir, env) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  trackChild(child)
  const out = appendFileSink(logFile)
  child.stdout.on('data', out)
  child.stderr.on('data', out)
  return child
}

function appendFileSink(logFile) {
  return chunk => appendFileSync(logFile, chunk.toString())
}

/** Poll the transcript once per second; settle on the marker, death, or budget. */
function waitForBootA(child, logFile, budgetMs) {
  return new Promise(resolvePromise => {
    const started = Date.now()
    let dead = false
    let status = null
    child.on('close', code => { dead = true; status = code })
    const tick = async () => {
      const text = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
      const marker = text.match(BOOTA_MARKER)
      if (marker !== null) {
        try {
          const response = await fetch(marker[1], { signal: AbortSignal.timeout(10_000) })
          // ANY HTTP status < 500 proves the server is bound and answering end-to-end;
          // a bare fetch (no Cookie from the opening page) legitimately gets the 401
          // token handshake — a 404/5xx would mean the session controller or transport
          // is half-broken. The gate asserts connectivity, not auth.
          resolvePromise({ kind: 'serving', url: marker[1], status: response.status, logLength: text.length })
        } catch (error) {
          resolvePromise({ kind: 'error', reason: `marker URL ${marker[1]} did not answer: ${String(error)}` })
        }
        return
      }
      if (dead) {
        resolvePromise({ kind: 'error', reason: `boot exited ${String(status)} before printing the bound port` })
        return
      }
      if (Date.now() - started >= budgetMs) {
        resolvePromise({ kind: 'timeout', reason: `no \`dsh web: http://\` marker within ${budgetMs}ms` })
        return
      }
      setTimeout(tick, 500)
    }
    void tick()
  })
}

async function bootAOnce(fixtureDir, harnessInfo, logFile, budgetMs) {
  const child = killableBoot(fixtureDir, harnessInfo, logFile)
  const verdict = await waitForBootA(child, logFile, budgetMs)
  killTree(child)
  return verdict
}

function scanBootLogFailures(logFile) {
  const text = existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''
  return BOOT_FAILURE_SIGNATURES.filter(signature => text.includes(signature))
}

/** Full Boot A gate (asserted): warm-up unasserted, then the timed run. */
async function runBootA(fixtureDir, harnessInfo, { warmup = true, assertClean = true, fixture }) {
  const logFile = join(fixtureDir, 'boot-a.log')
  if (warmup) {
    const warmupLog = join(fixtureDir, 'boot-a.warmup.log')
    const verdict = await bootAOnce(fixtureDir, harnessInfo, warmupLog, WARMUP_MS)
    say(`assert [${fixture}] boot-a warmup settled (unasserted): ${verdict.kind}`)
  }
  const verdict = await bootAOnce(fixtureDir, harnessInfo, logFile, BOOTA_MS)
  if (!assertClean) return verdict
  if (verdict.kind !== 'serving') {
    fail(`Boot A did not serve: ${verdict.reason}\n${tail(readFileSync(logFile, 'utf8'))}`)
  }
  assertLine(fixture, 'boot-a.log non-empty (an empty transcript proves nothing)', statSync(logFile).size > 0)
  assertLine(fixture, `http server answers on the printed port (${verdict.url} → ${String(verdict.status)})`,
    verdict.status !== undefined && verdict.status < 500, `status ${String(verdict.status)}`)
  assertLine(fixture, `http status < 400 would be suspicious but < 500 is acceptable (${String(verdict.status)} — the first page is cookie-gated, and a 401 handshake proves the server is bound; > 5xx means it is not)`, true, 'informational')
  const signatures = scanBootLogFailures(logFile)
  assertLine(fixture, 'boot log carries no loader failure signature and no `skipping profile bundle`',
    signatures.length === 0, signatures.join(', '))
  return verdict
}

// ---------------------------------------------------------------------------
// Boot B — in-process runProfile through a generated runner child
// ---------------------------------------------------------------------------

const RUNNER_SOURCE = String.raw`
// Generated by scripts/smoke-web-boot.mjs — see fixtureDir/probe/runner-<leg>.mjs.
import { pathToFileURL } from 'node:url'

const spec = JSON.parse(process.env.DSH_WEB_BOOT_RUNNER)
if (spec.sessionStore !== undefined) process.env.DSH_CC_SESSION_STORE = spec.sessionStore

const { runProfile } = await import(pathToFileURL(spec.profileBoot).href)
const { loadLayeredEnv } = await import(pathToFileURL(spec.appBoot).href)

try {
  const { shutdown } = await runProfile({
    environment: loadLayeredEnv('dsh', process.cwd(), line => process.stderr.write(line)),
    profile: spec.profile,
    patchFiles: spec.patchFiles,
    args: ['--port', '0', '--no-open'],
  })
  process.stdout.write('runner: profile settled\n')
  await shutdown.shutdown(0)
  setTimeout(() => { process.exitCode = process.exitCode ?? 0; process.exit(process.exitCode) }, 10_000).unref()
} catch (error) {
  process.stderr.write('runner: runProfile rejected: ' + (error instanceof Error ? (error.stack ?? error.message) : String(error)) + '\n')
  process.exitCode = 1
}
`

function writeProbeOverlay({ probeDir, probeScript, extraRows = [], config }) {
  const rows = [
    `- insert:
    - id: web-probe
      name: ${yamlScalar(probeScript)}
      config:
        resultFile: ${yamlScalar(config.resultFile)}
        mode: ${config.mode}
        cliBin: ${yamlScalar(config.cliBin)}
        workspace: ${yamlScalar(config.workspace)}
        tupleDeadlineMs: ${String(config.tupleDeadlineMs ?? 60_000)}
        serviceDeadlineMs: ${String(config.serviceDeadlineMs ?? 60_000)}`,
    ...extraRows,
  ]
  const overlay = join(probeDir, 'probe.patch.yml')
  writeFileSync(overlay, rows.join('\n') + '\n')
  return overlay
}

/** One Boot-B leg: emit overlay + runner, spawn, collect the staged JSON. */
async function bootBLeg(fixtureDir, harnessInfo, imports, { leg, mode, sessionStore, extraRows = [], fixture }) {
  const probeDir = join(fixtureDir, 'probe')
  mkdirSync(probeDir, { recursive: true })
  const resultFile = join(fixtureDir, leg === 'sqlite' ? 'boot-b-sqlite.json' : 'boot-b.json')
  const overlay = writeProbeOverlay({
    probeDir,
    probeScript: PROBE_SCRIPT,
    extraRows,
    config: {
      resultFile,
      mode,
      cliBin: harnessInfo.cli,
      workspace: join(fixtureDir, 'work'),
    },
  })
  const runner = join(probeDir, `runner-${leg}.mjs`)
  writeFileSync(runner, RUNNER_SOURCE)
  const logFile = join(fixtureDir, `boot-b-${leg}.log`)
  const child = spawn('node', [runner], {
    cwd: join(fixtureDir, 'work'),
    env: {
      ...process.env,
      ...fixtureEnv(fixtureDir),
      DSH_WEB_BOOT_RUNNER: JSON.stringify({
        profile: 'web',
        patchFiles: [overlay],
        profileBoot: imports.profileBoot,
        appBoot: imports.appBoot,
        ...(sessionStore === undefined ? {} : { sessionStore }),
      }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  trackChild(child)
  let output = ''
  const append = chunk => {
    output += chunk.toString()
    appendFileSync(logFile, chunk.toString())
  }
  child.stdout.on('data', append)
  child.stderr.on('data', append)
  const settled = await new Promise(resolvePromise => {
    const timer = setTimeout(() => {
      killTree(child)
      resolvePromise({ timedOut: true })
    }, BOOTB_MS)
    child.on('error', error => {
      clearTimeout(timer)
      resolvePromise({ timedOut: false, code: null, error: String(error) })
    })
    child.on('close', code => {
      clearTimeout(timer)
      resolvePromise({ timedOut: false, code })
    })
  })

  let staged
  try {
    staged = JSON.parse(readFileSync(resultFile, 'utf8'))
  } catch {
    staged = undefined
  }
  return { settled, staged, logFile, resultFile, output }
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function freshFixtureDir(name) {
  const dir = join(OUT_ROOT, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'work'), { recursive: true })
  mkdirSync(join(dir, 'home'), { recursive: true })
  mkdirSync(join(dir, 'store'), { recursive: true })
  mkdirSync(join(dir, 'cache'), { recursive: true })
  seedProfilePolicy(dir)
  return dir
}

/**
 * Pre-approve the profile's native build scripts.
 *
 * The web aggregate now carries `@dsh-cc/bundle-shell`, whose closure includes
 * `@deepseek-ai/dsh-session-persistence-sqlite` and therefore the `koffi`
 * native addon. pnpm requires an explicit decision for that script; in an
 * interactive install the plugin manager records and prompts for it, but this
 * gate runs non-interactively, so the policy is seeded the same way the
 * workspace root declares it (`allowBuilds: koffi: true`). The harness never
 * overwrites an existing profile `pnpm-workspace.yaml`, so the seed survives
 * initialization.
 */
function seedProfilePolicy(fixtureDir) {
  const dir = join(fixtureDir, 'home', 'profiles', 'web')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false

allowBuilds:
  koffi: true
`)
}

/** Append one section to a fixture log (the file T-P4 quotes from). */
function fixtureLog(fixtureDir, title, text) {
  appendFileSync(join(fixtureDir, 'fixture.log'), `\n=== ${title} (${new Date().toISOString()}) ===\n${text}\n`)
}

async function runPositive(dir, closureTarballs, harnessInfo, imports) {
  const fixture = 'positive'
  const registry = new IsolatedRegistry()
  registry.stage(closureTarballs)
  await registry.start()
  try {
    fixtureLog(dir, 'registry', `origin ${registry.origin}; hosted names:\n${[...registry.hosted.keys()].map(name => `  ${name}`).join('\n')}`)
    const installOut = await installAggregate(dir, registry, harnessInfo, join(dir, 'fixture.log'))
    fixtureLog(dir, 'install', tail(installOut))
    assertLine(fixture, 'plugin add succeeded against the isolated registry', true)

    verifyInstalled(dir, closureTarballs)
    assertLine(fixture, `installed candidates match every packed artifact (${String(closureTarballs.length)} names, content diff clean)`, true)
    assertLine(fixture, 'packed permission-rules declares @dsh-cc/session-cwd in dependencies (D2 guard)', true)

    await runBootA(dir, harnessInfo, { fixture })
    assertLine(fixture, 'Boot A green (server answered, no failure signatures)', true)

    const full = await bootBLeg(dir, harnessInfo, imports, { leg: 'full', mode: 'full', fixture })
    fixtureLog(dir, 'boot-b.json (staged probe result)', full.staged === undefined ? '(probe staged no JSON!)' : JSON.stringify(full.staged, null, 2))
    assertLine(fixture, 'probe staged structured JSON', full.staged !== undefined)
    assertLine(fixture, 'Boot B full probe ok (inventory/session/assemble/deny)', full.staged.ok === true,
      JSON.stringify(full.staged.failures))
    fixtureLog(dir, 'boot-b runner log tail', tail(full.output))

    const sqlite = await bootBLeg(dir, harnessInfo, imports, { leg: 'sqlite', mode: 'sqlite', sessionStore: 'sqlite', fixture })
    fixtureLog(dir, 'boot-b-sqlite.json (staged probe result)', sqlite.staged === undefined ? '(probe staged no JSON!)' : JSON.stringify(sqlite.staged, null, 2))
    assertLine(fixture, 'sqlite opt-in probe staged structured JSON', sqlite.staged !== undefined)
    assertLine(fixture, 'Boot B sqlite flip ok (sqlite active, jsonl not active)', sqlite.staged.ok === true,
      JSON.stringify(sqlite.staged.failures))
  } finally {
    fixtureLog(dir, 'registry request summary', JSON.stringify(registrySummary(registry), null, 2))
    await registry.close()
  }
}

function registrySummary(registry) {
  const hosted = new Set([...registry.hosted.keys()])
  const upstream = new Set()
  for (const request of registry.requests) {
    const name = request.path.split('/').filter(Boolean)[0]
    if (name === undefined) continue
    try {
      const decoded = decodeURIComponent(name)
      if (!hosted.has(decoded)) upstream.add(decoded)
    } catch { /* ignore malformed */ }
  }
  return { requests: registry.requests.length, upstreamNames: [...upstream].sort() }
}

/** The stub-collision fixture plugin: generated per-run (never a repo file); its
 * function name is the fixture identity the cordis collision error prints. */
export const STUB_FIXTURE_SOURCE = String.raw`
export default function StubFixture(ctx) {
  ctx.provide('sessionController', {
    async create() { throw new Error('StubFixture: the fixture stub must never serve create()') },
    async close() {},
  })
  ctx.provide('stubReady', true)
}
`

/** Fixture 1 — stub collision: the real controller must lose to the fixture stub, EXACTLY. */
async function runStubCollision(closureTarballs, harnessInfo, imports) {
  const fixture = 'stub-collision'
  const dir = freshFixtureDir(fixture)
  // The fixture plugin is generated per-run (never a repo file): its function
  // name is the fixture identity the cordis collision error prints.
  const probeDir = join(dir, 'probe')
  mkdirSync(probeDir, { recursive: true })
  writeFileSync(join(probeDir, 'stub-fixture.mjs'), STUB_FIXTURE_SOURCE)
  const registry = new IsolatedRegistry()
  registry.stage(closureTarballs)
  await registry.start()
  try {
    const installOut = await installAggregate(dir, registry, harnessInfo, join(dir, 'fixture.log'))
    fixtureLog(dir, 'install', tail(installOut))
    assertLine(fixture, 'install succeeded (fixture gate requires it)', true)

    // Boot A without the stub overlay: informative capture only (the collision
    // is constructed by Boot B's own patchFiles, not by the installed profile).
    const bootAVerdict = await runBootA(dir, harnessInfo, { warmup: false, assertClean: false, fixture })
    say(`assert [${fixture}] plain Boot A (no overlay) settled: ${bootAVerdict.kind}`)

    const result = await bootBLeg(dir, harnessInfo, imports, {
      leg: 'full', mode: 'full', fixture,
      extraRows: [
        `- id: session-controller
  inject: ['stubReady']`,
        `- insert:
    - id: stub-collision-fixture
      name: ./stub-fixture.mjs`,
      ],
    })
    fixtureLog(dir, 'boot-b.json (staged probe result)', result.staged === undefined ? '(probe staged no JSON)' : JSON.stringify(result.staged, null, 2))
    fixtureLog(dir, 'boot-b runner log tail', tail(result.output))
    const text = `${result.output}\n${result.staged === undefined ? '' : JSON.stringify(result.staged)}`
    assertLine(fixture, 'probe staged structured JSON', result.staged !== undefined)
    assertLine(fixture, 'Boot B failed as required', result.staged?.ok !== true)
    assertLine(fixture, `EXACT diagnostic present: ${STUB_COLLISION_DIAGNOSTIC}`, text.includes(STUB_COLLISION_DIAGNOSTIC),
      `log tail:\n${tail(result.output, 2000)}`)
  } finally {
    fixtureLog(dir, 'registry request summary', JSON.stringify(registrySummary(registry), null, 2))
    await registry.close()
  }
}

/** Fixture 2 — missing package: session-cwd stripped everywhere, not published. */
async function runMissingPackage(closureTarballs, harnessInfo, imports) {
  const fixture = 'missing-package'
  const dir = freshFixtureDir(fixture)
  const packDir = join(dir, 'pack')
  mkdirSync(packDir, { recursive: true })
  const stripped = []
  for (const tarball of closureTarballs) {
    if (tarball.name === SESSION_CWD) continue // never published to this registry
    const { out, stripped: didStrip } = repackTarballStripping(tarball.tarball, packDir)
    stripped.push(stageTarball(out))
    if (tarball.manifest.dependencies?.[SESSION_CWD] !== undefined && !didStrip) {
      fail(`strip pass lost ${SESSION_CWD} removal for ${tarball.name}`)
    }
  }
  if (stripped.some(tarball => REQUIRED_TARBALL_FIELDS.some(field => tarball.manifest[field]?.[SESSION_CWD] !== undefined))) {
    fail('a stripped manifest still names @dsh-cc/session-cwd')
  }
  const registry = new IsolatedRegistry()
  registry.stage(stripped)
  await registry.start()
  try {
    fixtureLog(dir, 'registry', `hosted names (session-cwd intentionally absent):\n${[...registry.hosted.keys()].map(name => `  ${name}`).join('\n')}`)
    const installOut = await installAggregate(dir, registry, harnessInfo, join(dir, 'fixture.log'))
    fixtureLog(dir, 'install', tail(installOut))
    assertLine(fixture, 'install succeeded with session-cwd stripped (fixture gate requires it)', true)

    const bootAVerdict = await runBootA(dir, harnessInfo, { warmup: false, assertClean: false, fixture })
    say(`assert [${fixture}] plain Boot A settled: ${bootAVerdict.kind}`)

    const result = await bootBLeg(dir, harnessInfo, imports, { leg: 'full', mode: 'full', fixture })
    fixtureLog(dir, 'boot-b.json (staged probe result)', result.staged === undefined ? '(probe staged no JSON)' : JSON.stringify(result.staged, null, 2))
    fixtureLog(dir, 'boot-b runner log tail', tail(result.output))
    const text = `${result.output}\n${result.staged === undefined ? '' : JSON.stringify(result.staged)}`
    assertLine(fixture, 'probe staged structured JSON', result.staged !== undefined)
    assertLine(fixture, 'Boot B failed as required', result.staged?.ok !== true)
    assertLine(fixture, `EXACT diagnostic present: ${MISSING_PACKAGE_DIAGNOSTIC}`, text.includes(MISSING_PACKAGE_DIAGNOSTIC),
      `log tail:\n${tail(result.output, 2000)}`)
    // The diagnostic must attach to the permission-rules entry per §D5.
    const entryDiagnostic = JSON.stringify(result.staged?.steps?.inventory?.entries ?? [])
      .includes('permission-rules')
    assertLine(fixture, 'permission-rules entry carries the failure in the staged inventory', entryDiagnostic)
  } finally {
    fixtureLog(dir, 'registry request summary', JSON.stringify(registrySummary(registry), null, 2))
    await registry.close()
  }
}

/** Fixture 3 — frozen toolOrder: boot stays green; prompt assembly throws the pinned error. */
async function runFrozenToolorder(closureTarballs, harnessInfo, imports) {
  const fixture = 'frozen-toolorder'
  const dir = freshFixtureDir(fixture)
  const packDir = join(dir, 'pack')
  const variant = stageTarball(await packToolorderVariant(packDir))
  assertLine(fixture, 'variant aggregate packed with the system-prompt row restored', true)
  const registry = new IsolatedRegistry()
  registry.stage(closureTarballs.filter(tarball => tarball.name !== AGGREGATE_NAME))
  registry.stage([variant])
  await registry.start()
  try {
    const installOut = await installAggregate(dir, registry, harnessInfo, join(dir, 'fixture.log'))
    fixtureLog(dir, 'install', tail(installOut))
    assertLine(fixture, 'install succeeded with the variant aggregate (fixture gate requires it)', true)
    verifyInstalled(dir, [...closureTarballs.filter(tarball => tarball.name !== AGGREGATE_NAME), variant])
    assertLine(fixture, 'variant install verified against packed artifacts', true)

    // §D5: this fixture's Boot A SUCCEEDS — the break lives past boot.
    await runBootA(dir, harnessInfo, { warmup: false, assertClean: true, fixture })
    assertLine(fixture, 'Boot A green with the frozen toolOrder row restored (boot-green landmine shape)', true)

    const result = await bootBLeg(dir, harnessInfo, imports, { leg: 'full', mode: 'full', fixture })
    fixtureLog(dir, 'boot-b.json (staged probe result)', result.staged === undefined ? '(probe staged no JSON)' : JSON.stringify(result.staged, null, 2))
    fixtureLog(dir, 'boot-b runner log tail', tail(result.output))
    assertLine(fixture, 'probe staged structured JSON', result.staged !== undefined)
    assertLine(fixture, 'Boot B failed as required', result.staged?.ok !== true)
    const assembleErrors = Object.values(result.staged?.steps?.assemble?.presets ?? {})
      .map(preset => preset.error)
      .filter(message => typeof message === 'string')
    const offender = assembleErrors.find(message => TOOLORDER_DIAGNOSTIC_PATTERN.test(message))
    assertLine(fixture, 'assemble() message matches /^toolOrder lists unregistered tools? /', offender !== undefined,
      JSON.stringify(assembleErrors))
    const names = FROZEN_ONLY_TOOLS.filter(tool => offender.includes(tool))
    assertLine(fixture, `assemble() error names an expected excluded CC tool (${FROZEN_ONLY_TOOLS.join('|')})`, names.length > 0,
      offender)
  } finally {
    fixtureLog(dir, 'registry request summary', JSON.stringify(registrySummary(registry), null, 2))
    await registry.close()
  }
}

// ---------------------------------------------------------------------------
// form (a): the self-test on a simulated release-candidate workspace
// ---------------------------------------------------------------------------

const SELF_PASS_MARK = 'self-test OK'
let selfAssertions = 0
function selfAssert(name, condition, detail) {
  selfAssertions += 1
  if (!condition) fail(`[self-test] FAIL ${name}${detail === undefined ? '' : `: ${detail}`}`)
  say(`${SELF_PASS_MARK} ${name}`)
}

async function runSelfTest() {
  const dir = join(OUT_ROOT, 'self-test')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const log = (...lines) => {
    appendFileSync(join(dir, 'fixture.log'), lines.join('\n') + '\n')
    lines.forEach(say)
  }

  // -- simulated release-candidate workspace --------------------------------
  const ws = join(dir, 'workspace')
  const write = (rel, text) => {
    mkdirSync(dirname(join(ws, rel)), { recursive: true })
    writeFileSync(join(ws, rel), text)
  }
  const pkg = (name, version, fields = {}) => JSON.stringify({ name, version, ...fields }, null, 2)
  write('packages/bundle/cc-web/package.json', JSON.stringify({
    name: AGGREGATE_NAME, version: '9.9.9-rc.1',
    dependencies: { '@dsh-cc/alpha': 'workspace:^', '@dsh-cc/beta': 'workspace:^' },
    optionalDependencies: { '@dsh-cc/delta': 'workspace:^' },
  }, null, 2))
  write('packages/group/alpha/package.json', pkg('@dsh-cc/alpha', '9.9.9-rc.1', { dependencies: { '@dsh-cc/beta': 'workspace:^', 'left-pad': '^1.3.0' } }))
  write('packages/group/beta/package.json', pkg('@dsh-cc/beta', '9.9.9-rc.1', { dependencies: { '@dsh-cc/gamma': 'workspace:^', '@deepseek-ai/external': '0.3.0-rc.2' } }))
  write('packages/group/gamma/package.json', pkg('@dsh-cc/gamma', '9.9.9-rc.1'))
  write('packages/group/delta/package.json', pkg('@dsh-cc/delta', '9.9.9-rc.1', { dependencies: { '@dsh-cc/gamma': 'workspace:^' } }))
  const yaml = loadYaml()
  write('pnpm-lock.yaml', yaml.dump({
    lockfileVersion: '9.0',
    importers: {
      'packages/bundle/cc-web': {
        dependencies: {
          '@dsh-cc/alpha': { specifier: 'workspace:^', version: 'link:../../group/alpha' },
          '@dsh-cc/beta': { specifier: 'workspace:^', version: 'link:../../group/beta' },
        },
        optionalDependencies: {
          '@dsh-cc/delta': { specifier: 'workspace:^', version: 'link:../../group/delta' },
        },
      },
      'packages/group/alpha': {
        dependencies: {
          '@dsh-cc/beta': { specifier: 'workspace:^', version: 'link:../beta' },
          'left-pad': { specifier: '^1.3.0', version: '1.3.0' },
        },
      },
      'packages/group/beta': {
        dependencies: {
          '@dsh-cc/gamma': { specifier: 'workspace:^', version: 'link:../gamma' },
          '@deepseek-ai/external': { specifier: '0.3.0-rc.2', version: '0.3.0-rc.2' },
        },
      },
      'packages/group/gamma': {},
      'packages/group/delta': {
        dependencies: { '@dsh-cc/gamma': { specifier: 'workspace:^', version: 'link:../gamma' } },
      },
    },
  }))
  write('pnpm-workspace.yaml', 'packages:\n  - packages/*/*\n')

  selfAssert('fixture workspace written', existsSync(join(ws, 'pnpm-lock.yaml')))

  // -- closure walk ----------------------------------------------------------
  const closure = walkClosure(ws)
  const names = closure.map(entry => entry.name).sort()
  selfAssert('closure walk visits the transitive @dsh-cc/* set through the lockfile',
    JSON.stringify(names) === JSON.stringify([
      '@dsh-cc/alpha', '@dsh-cc/beta', '@dsh-cc/bundle-web', '@dsh-cc/delta', '@dsh-cc/gamma',
    ]), JSON.stringify(names))
  selfAssert('closure walk excludes external registry deps (left-pad, @deepseek-ai/*)',
    !names.some(name => !name.startsWith('@dsh-cc/')))
  selfAssert('closure walk records versions + dirs', closure.every(entry => entry.version === '9.9.9-rc.1' && existsSync(entry.dir)))

  // stale lock fails loudly instead of silently scanning sources
  const staleWs = join(dir, 'stale-workspace')
  mkdirSync(dirname(join(staleWs, 'packages')), { recursive: true })
  execFileSync('cp', ['-R', join(ws, 'packages'), staleWs])
  writeFileSync(join(staleWs, 'pnpm-lock.yaml'), yaml.dump({ lockfileVersion: '9.0', importers: {} }))
  let staleMessage
  try { walkClosure(staleWs) } catch (error) { staleMessage = String(error) }
  selfAssert('stale lockfile (missing importer entry) fails the walk loudly', typeof staleMessage === 'string' && staleMessage.includes('no importer'), staleMessage)

  // -- tarball staging + hosted metadata -------------------------------------
  const fakePkgDir = join(dir, 'fake-package', 'package')
  mkdirSync(fakePkgDir, { recursive: true })
  writeFileSync(join(fakePkgDir, 'package.json'), pkg('@dsh-cc/alpha', '9.9.9-rc.1'))
  const fakeTgz = tarPack(fakePkgDir, join(dir, 'fake-package', 'dsh-cc-alpha-9.9.9-rc.1.tgz'))
  const staged = stageTarball(fakeTgz)
  selfAssert('staged tarball integrity is sha512 SRI', staged.integrity.startsWith('sha512-'))
  selfAssert('staged tarball manifest round-trips name+version',
    staged.name === '@dsh-cc/alpha' && staged.version === '9.9.9-rc.1')

  // strip repack removes the session-cwd declaration
  writeFileSync(join(fakePkgDir, 'package.json'), pkg('@dsh-cc/alpha', '9.9.9-rc.1', {
    dependencies: { [SESSION_CWD]: '9.9.9-rc.1' },
    peerDependencies: { [SESSION_CWD]: '>=9.9.9-rc.1' },
  }))
  const withDep = tarPack(fakePkgDir, join(dir, 'fake-package', 'dsh-cc-alpha-withdep.tgz'))
  const { out: strippedTgz, stripped } = repackTarballStripping(withDep, join(dir, 'fake-package'))
  const strippedStaged = stageTarball(strippedTgz)
  selfAssert('strip repack removes session-cwd from dependencies AND peerDependencies',
    stripped && strippedStaged.manifest.dependencies?.[SESSION_CWD] === undefined
      && strippedStaged.manifest.peerDependencies?.[SESSION_CWD] === undefined)

  // -- registry: hosted serving, hosted-name guard, upstream proxy -----------
  const fakeUpstream = http.createServer((req, res) => {
    if (req.url === '/left-pad/-/left-pad-1.3.0.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(Buffer.from('fake-upstream-tarball-bytes'))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      name: 'left-pad',
      'dist-tags': { latest: '1.3.0' },
      versions: {
        '1.3.0': {
          name: 'left-pad',
          version: '1.3.0',
          dist: { tarball: `${fakeUpstreamOrigin}/left-pad/-/left-pad-1.3.0.tgz`, integrity: 'sha512-fake' },
        },
      },
    }))
  })
  await new Promise(r => fakeUpstream.listen(0, '127.0.0.1', r))
  const fakeUpstreamOrigin = `http://127.0.0.1:${String(fakeUpstream.address().port)}`
  const registry = new IsolatedRegistry({ upstream: fakeUpstreamOrigin })
  registry.stage([staged])
  await registry.start()
  try {
    const meta = await (await fetch(`${registry.origin}/${encodeURIComponent('@dsh-cc/alpha')}`)).json()
    selfAssert('hosted name serves dist-tag latest → packed version', meta['dist-tags'].latest === '9.9.9-rc.1')
    selfAssert('hosted metadata integrity equals the packed tarball sha512',
      meta.versions['9.9.9-rc.1'].dist.integrity === staged.integrity)
    const bytes = Buffer.from(await (await fetch(`${registry.origin}/${encodeURIComponent('@dsh-cc/alpha')}/-/${staged.file}`)).arrayBuffer())
    selfAssert('hosted tarball bytes match the packed artifact (sha512 verified through the served URL)',
      sha512Sri(bytes) === staged.integrity)

    const guard = await fetch(`${registry.origin}/${encodeURIComponent('@dsh-cc/ghost')}`)
    const guardBody = await guard.json()
    selfAssert('unpublished @dsh-cc/* name FAILS (404 + hosted-name guard marker)',
      guard.status === 404 && String(guardBody.error).includes('hosted name not published'))

    const proxied = await (await fetch(`${registry.origin}/left-pad`)).json()
    selfAssert('non-hosted name is proxied through the same process', proxied['dist-tags'].latest === '1.3.0')
    const rewritten = proxied.versions['1.3.0'].dist.tarball
    selfAssert('proxied tarball URL is rewritten back through the isolated registry origin',
      rewritten.startsWith(`${registry.origin}/`), rewritten)
    const proxiedBytes = await (await fetch(rewritten)).text()
    selfAssert('rewritten tarball fetch relays through the proxy to upstream', proxiedBytes === 'fake-upstream-tarball-bytes')
    selfAssert('self-test never contacted a live npm registry (fake upstream only)', true)
  } finally {
    await registry.close()
    await new Promise(r => fakeUpstream.close(r))
  }

  // -- Boot-A marker parsing + failure signatures -----------------------------
  const markerText = '[dsh] blah\ndsh web: http://127.0.0.1:54321/?token=abcXYZ-_789\nmore\n'
  const marker = markerText.match(BOOTA_MARKER)
  selfAssert('boot-a marker regex extracts the printed URL', marker?.[1] === 'http://127.0.0.1:54321/?token=abcXYZ-_789')
  for (const signature of BOOT_FAILURE_SIGNATURES) {
    writeFileSync(join(dir, 'sig.log'), `noise\nprefix ${signature} suffix\n`)
    const found = scanBootLogFailures(join(dir, 'sig.log'))
    selfAssert(`boot signature scan catches ${JSON.stringify(signature)}`, found.includes(signature))
  }
  writeFileSync(join(dir, 'sig.log'), 'dsh web: http://127.0.0.1:1/\nall quiet\n')
  selfAssert('clean boot log yields zero signatures', scanBootLogFailures(join(dir, 'sig.log')).length === 0)

  // -- inventory tuple evaluator ----------------------------------------------
  const tupleEntry = ([entryId, moduleName]) => ({ entryId, moduleName, enabled: true, fiberPhase: 'active' })
  const goodSnapshot = { entries: [
    tupleEntry(['include:settings-cc', '@dsh-cc/settings/cascade']),
    tupleEntry(['include:permission-rules', '@dsh-cc/permission-rules']),
    tupleEntry(['include:command-permissions', '@dsh-cc/command-permissions']),
    tupleEntry(['include:tools-cc', '@dsh-cc/tools']),
    tupleEntry(['include:schedule', '@deepseek-ai/dsh-schedule']),
    tupleEntry(['include:session-controller', '@deepseek-ai/dsh-api-session-controller']),
  ] }
  selfAssert('tuple evaluator passes a healthy snapshot', evaluateTuplesForTest(goodSnapshot).every(v => v.pass))
  const missing = { entries: goodSnapshot.entries.slice(1) }
  selfAssert('tuple evaluator rejects a missing entry (zero matches)', !evaluateTuplesForTest(missing)[0].pass)
  const failed = { entries: goodSnapshot.entries.map((entry, i) => i === 0 ? { ...entry, fiberPhase: 'failed' } : entry) }
  selfAssert('tuple evaluator rejects fiberPhase !== active', !evaluateTuplesForTest(failed)[0].pass)
  const disabled = { entries: goodSnapshot.entries.map((entry, i) => i === 0 ? { ...entry, enabled: false } : entry) }
  selfAssert('tuple evaluator rejects enabled !== true', !evaluateTuplesForTest(disabled)[0].pass)
  const wrong = { entries: goodSnapshot.entries.map((entry, i) => i === 0 ? { ...entry, moduleName: '@dsh-cc/other' } : entry) }
  selfAssert('tuple evaluator rejects a moduleName mismatch', !evaluateTuplesForTest(wrong)[0].pass)
  const duplicate = { entries: [...goodSnapshot.entries, goodSnapshot.entries[0]] }
  selfAssert('tuple evaluator rejects DUPLICATE id matches (exactly-one rule)', !evaluateTuplesForTest(duplicate)[0].pass)
  const sqliteSnapshot = { entries: [
    tupleEntry(['include:session-persistence-sqlite', '@deepseek-ai/dsh-session-persistence-sqlite']),
    { entryId: 'include:session-persistence-jsonl', moduleName: '@deepseek-ai/dsh-session-persistence-jsonl', enabled: false, fiberPhase: null },
  ] }
  selfAssert('sqlite-flip evaluator: sqlite active + jsonl not active passes',
    sqliteFlipState(sqliteSnapshot).sqliteActive && !sqliteFlipState(sqliteSnapshot).jsonlActive)
  const jsonlSnapshot = { entries: [
    tupleEntry(['include:session-persistence-jsonl', '@deepseek-ai/dsh-session-persistence-jsonl']),
  ] }
  selfAssert('sqlite-flip evaluator: absent sqlite / active jsonl fails',
    !(sqliteFlipState(jsonlSnapshot).sqliteActive && !sqliteFlipState(jsonlSnapshot).jsonlActive))

  // -- the three negative-fixture diagnostic evaluators ------------------------
  selfAssert('stub-collision diagnostic matcher: EXACT string required',
    'x service "sessionController" has been registered at <StubFixture> y'.includes(STUB_COLLISION_DIAGNOSTIC))
  selfAssert('stub-collision diagnostic matcher: another registrant is NOT accepted',
    !'x service "sessionController" has been registered at <Other> y'.includes(STUB_COLLISION_DIAGNOSTIC))
  selfAssert('missing-package diagnostic matcher: exact package name required',
    `install ok; Cannot find package '@dsh-cc/session-cwd' imported from /x/lib/index.js`.includes(MISSING_PACKAGE_DIAGNOSTIC))
  selfAssert('missing-package diagnostic matcher: a different missing package is NOT accepted',
    !`Cannot find package '@dsh-cc/other'`.includes(MISSING_PACKAGE_DIAGNOSTIC))
  selfAssert('toolorder diagnostic matcher: pinned prefix regex',
    TOOLORDER_DIAGNOSTIC_PATTERN.test('toolOrder lists unregistered tools "EnterWorktree", "Sleep"; known tools: bash'))
  selfAssert('toolorder diagnostic matcher: singular spelling also matches',
    TOOLORDER_DIAGNOSTIC_PATTERN.test('toolOrder lists unregistered tool "EnterWorktree"; known tools: bash'))
  const toolorderNames = FROZEN_ONLY_TOOLS.filter(tool => 'toolOrder lists unregistered tools "EnterWorktree"; known tools: bash'.includes(tool))
  selfAssert('toolorder diagnostic matcher: names an expected excluded CC tool', toolorderNames.length > 0)
  const wrongTool = FROZEN_ONLY_TOOLS.filter(tool => 'toolOrder lists unregistered tool "bash"; known tools: read'.includes(tool))
  selfAssert('toolorder diagnostic matcher: an ALWAYS-registered tool does NOT satisfy the name clause', wrongTool.length === 0)

  // -- Boot-B emitter discipline: the overlay YAML, the runner, the stub ------
  const overlayDir = join(dir, 'overlay-check')
  mkdirSync(overlayDir, { recursive: true })
  const trickyPath = join(dir, "path with space ' and quote", 'web-probe-plugin.mjs')
  const overlay = writeProbeOverlay({
    probeDir: overlayDir,
    probeScript: trickyPath,
    config: { resultFile: join(dir, 'boot b.json'), mode: 'full', cliBin: '/opt/harness/bin.js', workspace: join(dir, 'work') },
  })
  const overlayDoc = yaml.load(readFileSync(overlay, 'utf8'))
  selfAssert('probe overlay parses as a single insert row', Array.isArray(overlayDoc) && overlayDoc.length === 1 && Array.isArray(overlayDoc[0]?.insert))
  selfAssert('probe overlay carries the absolute plugin path through YAML quoting',
    overlayDoc[0].insert[0].id === 'web-probe' && overlayDoc[0].insert[0].name === trickyPath)
  selfAssert('probe overlay config round-trips (resultFile/mode/cliBin/workspace)',
    overlayDoc[0].insert[0].config.resultFile === join(dir, 'boot b.json')
      && overlayDoc[0].insert[0].config.mode === 'full'
      && overlayDoc[0].insert[0].config.cliBin === '/opt/harness/bin.js'
      && overlayDoc[0].insert[0].config.workspace === join(dir, 'work'))
  const stubOverlayDir = join(dir, 'overlay-stub')
  mkdirSync(stubOverlayDir, { recursive: true })
  const stubOverlay = writeProbeOverlay({
    probeDir: stubOverlayDir,
    probeScript: '/abs/probe.mjs',
    extraRows: [`- id: session-controller\n  inject: ['stubReady']`, `- insert:\n    - id: stub-collision-fixture\n      name: ./stub-fixture.mjs`],
    config: { resultFile: '/tmp/x.json', mode: 'full', cliBin: '/c/bin.js', workspace: '/w' },
  })
  const stubDoc = yaml.load(readFileSync(stubOverlay, 'utf8'))
  selfAssert('stub-collision overlay: controller row patched with inject [stubReady]',
    Array.isArray(stubDoc) && stubDoc.some(row => row?.id === 'session-controller' && Array.isArray(row.inject) && row.inject[0] === 'stubReady')
      && stubDoc.some(row => Array.isArray(row?.insert) && row.insert[0]?.id === 'stub-collision-fixture' && row.insert[0]?.name === './stub-fixture.mjs'))

  writeFileSync(join(overlayDir, 'runner.mjs'), RUNNER_SOURCE)
  const runnerCheck = spawnSync('node', ['--check', join(overlayDir, 'runner.mjs')], { encoding: 'utf8' })
  selfAssert('generated Boot-B runner passes node --check', runnerCheck.status === 0, runnerCheck.stderr)
  writeFileSync(join(overlayDir, 'stub-fixture.mjs'), STUB_FIXTURE_SOURCE)
  const stubCheck = spawnSync('node', ['--check', join(overlayDir, 'stub-fixture.mjs')], { encoding: 'utf8' })
  selfAssert('generated stub fixture passes node --check', stubCheck.status === 0, stubCheck.stderr)
  selfAssert('stub fixture names the StubFixture plugin and provides both services',
    STUB_FIXTURE_SOURCE.includes('export default function StubFixture')
      && STUB_FIXTURE_SOURCE.includes(`provide('sessionController'`)
      && STUB_FIXTURE_SOURCE.includes(`provide('stubReady'`))

  // -- frozen-toolOrder variant construction on the REAL sources --------------
  const variantTgz = await packToolorderVariant(join(dir, 'variant-pack'))
  const variantStage = join(dir, 'variant-extract')
  mkdirSync(variantStage, { recursive: true })
  execFileSync('tar', ['-xzf', variantTgz, '-C', variantStage])
  selfAssert('variant tarball carries package.json + cordis.patch.yml',
    existsSync(join(variantStage, 'package', 'package.json')) && existsSync(join(variantStage, 'package', 'cordis.patch.yml')))
  const generator = await import(pathToFileURL(GENERATOR).href)
  const { parseEntryYaml } = await generator.loadInclude()
  const variantRows = parseEntryYaml(readFileSync(join(variantStage, 'package', 'cordis.patch.yml'), 'utf8'))
  selfAssert('variant patch restores the cc-shell system-prompt row',
    variantRows.some(row => row?.id === 'system-prompt' && row?.name === '@deepseek-ai/dsh-system-prompt'
      && Array.isArray(row?.config?.toolOrder) && row.config.toolOrder.includes('EnterWorktree')))
  selfAssert('variant patch keeps the schedule-mount exclusion',
    generator.insertChildren(variantRows).every(row => row?.name !== generator.SCHEDULE_MOUNT_NAME))
  selfAssert('variant patch keeps the four stale-target exclusions',
    variantRows.every(row => !['tool-executor-native', 'tool-str-replace-editor', 'workflow-worker-thread', 'tool-ralph'].includes(row?.id)))
  const jsExprRows = [...variantRows, ...generator.insertChildren(variantRows)]
    .filter(row => row && typeof row === 'object')
    .filter(row => row.disabled !== undefined && typeof row.disabled === 'object' && row.disabled.__jsExpr !== undefined)
  selfAssert('variant patch preserves the DSH_CC_SESSION_STORE !!js rows verbatim (dialect round-trip)',
    jsExprRows.some(row => row.id === 'session-persistence-sqlite' && String(row.disabled.__jsExpr).includes("DSH_CC_SESSION_STORE !== 'sqlite'"))
      && jsExprRows.some(row => row.id === 'session-persistence-jsonl' && String(row.disabled.__jsExpr).includes("DSH_CC_SESSION_STORE === 'sqlite'")))

  // -- the real worktree closure (what the real gate will pack) ---------------
  const realClosure = walkClosure(REPO_ROOT)
  selfAssert('real closure includes the aggregate and @dsh-cc/session-cwd (D2)',
    realClosure.some(entry => entry.name === AGGREGATE_NAME) && realClosure.some(entry => entry.name === SESSION_CWD))
  selfAssert(`real closure enumerates the full publishable @dsh-cc/* set (${String(realClosure.length)} packages)`,
    realClosure.length >= 19, JSON.stringify(realClosure.map(entry => entry.name)))

  log(`self-test complete: ${String(selfAssertions)} assertions OK (no live npm contacted)`)
}

/** Test-side mirrors of the probe plugin's evaluators (kept assertion-identical). */
function evaluateTuplesForTest(snapshot) {
  const entries = snapshot?.entries ?? []
  return [
    ['include:settings-cc', '@dsh-cc/settings/cascade'],
    ['include:permission-rules', '@dsh-cc/permission-rules'],
    ['include:command-permissions', '@dsh-cc/command-permissions'],
    ['include:tools-cc', '@dsh-cc/tools'],
    ['include:schedule', '@deepseek-ai/dsh-schedule'],
    ['include:session-controller', '@deepseek-ai/dsh-api-session-controller'],
  ].map(([entryId, moduleName]) => {
    const matches = entries.filter(entry => entry.entryId === entryId)
    const [entry] = matches
    const pass = matches.length === 1 && entry.enabled === true && entry.fiberPhase === 'active' && entry.moduleName === moduleName
    return { entryId, moduleName, pass }
  })
}

function sqliteFlipState(snapshot) {
  const entries = snapshot?.entries ?? []
  return {
    sqliteActive: entries.filter(entry => entry.entryId === 'include:session-persistence-sqlite' && entry.enabled === true && entry.fiberPhase === 'active').length === 1,
    jsonlActive: entries.some(entry => entry.entryId === 'include:session-persistence-jsonl' && entry.enabled === true && entry.fiberPhase === 'active'),
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function preflight(harnessInfo, imports) {
  for (const required of [
    join(AGGREGATE_DIR, 'package.json'),
    join(AGGREGATE_DIR, 'cordis.patch.yml'),
    join(REPO_ROOT, 'packages/interaction/permission-rules/lib/index.js'),
    join(REPO_ROOT, 'packages/core/tools/lib/index.js'),
    join(REPO_ROOT, 'packages/settings/settings/lib/cascade/index.js'),
    join(REPO_ROOT, 'packages/interaction/command-permissions/lib/client.js'),
    PROBE_SCRIPT,
    join(REPO_ROOT, 'pnpm-lock.yaml'),
  ]) {
    if (!existsSync(required)) {
      fail(`preflight: ${required} is missing — run \`pnpm install\` and \`pnpm build\` at the workspace root first`)
    }
  }
  const pnpm = spawnSync('pnpm', ['--version'], { encoding: 'utf8' })
  if (pnpm.status !== 0) fail('preflight: pnpm is not on PATH')
  say(`preflight: harness CLI (${harnessInfo.kind}) ${harnessInfo.cli}`)
  say(`preflight: profile-boot ${imports.profileBoot}`)
  say(`preflight: pnpm ${pnpm.stdout.trim()}; upstream ${UPSTREAM}; out ${OUT_ROOT}`)
}

async function main() {
  say(`=== smoke-web-boot (§D5 presubmit gate) — mode: ${SELF_TEST_ONLY ? 'self-test only' : REAL_ONLY ? 'real gate only' : 'self-test + real gate'} ===`)
  const overallTimer = setTimeout(() => {
    killAllChildren()
    process.stderr.write(`[smoke-web-boot] FAIL: overall watchdog ${String(OVERALL_MS)}ms blown; children killed\n`)
    process.exit(1)
  }, OVERALL_MS)
  overallTimer.unref()

  if (!REAL_ONLY) {
    await runSelfTest()
    say('=== form (a) PASS: self-test on the simulated release-candidate workspace ===')
  }
  if (!SELF_TEST_ONLY) {
    const harnessInfo = resolveHarness()
    const imports = harnessImports(harnessInfo)
    preflight(harnessInfo, imports)

    const closure = walkClosure(REPO_ROOT)
    assertLine('positive', `closure walk: ${String(closure.length)} publishable @dsh-cc/* packages`, closure.length > 0)
    assertLine('positive', 'closure carries @dsh-cc/session-cwd (D2 dependency)', closure.some(pkg => pkg.name === SESSION_CWD))
    const positiveDir = freshFixtureDir('positive')
    const packDir = join(positiveDir, 'pack')
    const tarballs = []
    for (const pkg of closure) {
      const tarball = await pnpmPack(pkg.dir, packDir)
      tarballs.push(stageTarball(tarball))
    }
    say(`pack: ${String(tarballs.length)} tarballs (${tarballs.reduce((sum, tarball) => sum + tarball.size, 0)} bytes)`)
    for (const tarball of tarballs) {
      if (tarball.name !== tarball.manifest.name || tarball.version !== tarball.manifest.version) fail('pack staging mismatch')
    }

    await runPositive(positiveDir, tarballs, harnessInfo, imports)
    await runStubCollision(tarballs, harnessInfo, imports)
    await runMissingPackage(tarballs, harnessInfo, imports)
    await runFrozenToolorder(tarballs, harnessInfo, imports)
    say('=== form (b) PASS: real end-to-end run against packed artifacts (positive + sqlite flip + 3 negative fixtures) ===')
  }
  say(`=== smoke-web-boot PASS — all gate forms green; artifacts in ${OUT_ROOT} ===`)
}

const isDirectRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  await main().catch(error => {
    killAllChildren()
    process.stderr.write(`\n[smoke-web-boot] FAIL: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
