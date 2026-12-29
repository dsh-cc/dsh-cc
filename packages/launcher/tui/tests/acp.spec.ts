import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ACP_APP_PIN,
  ACP_BUNDLES,
  ACP_PROFILE,
  BOOTSTRAP_STAMP,
  acpBundleSpec,
  bootstrapCommand,
  runStoreHeal,
  runStoreRestore,
} from '../bootstrap.mjs'

let root: string | null = null
afterEach(() => {
  if (root !== null) rmSync(root, { recursive: true, force: true })
  root = null
})

function tmp(): string {
  root ??= mkdtempSync(join(tmpdir(), 'dsh-cc-acp-'))
  return root
}

describe('ACP floor constants', () => {
  it('targets the cc-acp profile with the design floor list', () => {
    expect(ACP_PROFILE).toBe('cc-acp')
    expect(ACP_BUNDLES).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-acp-app',
      '@dsh-cc/bundle-permissions',
      '@dsh-cc/bundle-shell',
      '@dsh-cc/bundle-acp',
    ])
    expect(ACP_APP_PIN).toBe('0.4.0-alpha.3')
  })

  it('builds install specifiers: dsh-base bare, dsh-acp-app pinned, @dsh-cc at launcher version', () => {
    expect(acpBundleSpec('@deepseek-ai/dsh-base', '9.9.9')).toBe('@deepseek-ai/dsh-base')
    expect(acpBundleSpec('@deepseek-ai/dsh-acp-app', '9.9.9')).toBe(`@deepseek-ai/dsh-acp-app@${ACP_APP_PIN}`)
    expect(acpBundleSpec('@dsh-cc/bundle-acp', '9.9.9')).toBe('@dsh-cc/bundle-acp@9.9.9')
  })

  it('builds the ACP plugin-add argv (and leaves the TUI default alone)', () => {
    const specFor = (name: string) => acpBundleSpec(name, '1.2.3')
    const add = bootstrapCommand(false, '1.2.3', { profile: ACP_PROFILE, bundles: ACP_BUNDLES, specFor })
    expect(add).toEqual([
      'plugin', '--profile', 'cc-acp', 'add',
      '@deepseek-ai/dsh-base',
      `@deepseek-ai/dsh-acp-app@${ACP_APP_PIN}`,
      '@dsh-cc/bundle-permissions@1.2.3',
      '@dsh-cc/bundle-shell@1.2.3',
      '@dsh-cc/bundle-acp@1.2.3',
    ])
    expect(bootstrapCommand(true, '1.2.3', { profile: ACP_PROFILE, bundles: ACP_BUNDLES, specFor })).toBeUndefined()
    // tui path unchanged
    expect(bootstrapCommand(false, '1.2.3')).toEqual([
      'plugin', '--profile', 'tui', 'add',
      '@dsh-cc/bundle-permissions@1.2.3', '@dsh-cc/bundle-shell@1.2.3', '@dsh-cc/bundle-tui@1.2.3',
    ])
  })

  it('heal and restore honor the ACP floor list and specifiers', () => {
    const home = tmp()
    const profileDir = join(home, 'profiles', 'cc-acp')
    mkdirSync(profileDir, { recursive: true })
    const calls: string[][] = []
    const specFor = (name: string) => acpBundleSpec(name, '2.0.0')
    const opts = { spawnSyncImpl: (_c: string, argv: string[]) => { calls.push(argv); return { status: 0 } }, bundles: ACP_BUNDLES, specFor }
    runStoreHeal(profileDir, '2.0.0', { from: '1.0.0', ...opts })
    runStoreRestore(profileDir, '2.0.0', opts)
    for (const argv of calls) {
      expect(argv).toEqual(['plugin', '--profile', 'cc-acp', 'add', ...ACP_BUNDLES.map(specFor)])
    }
  })
})

// --- subprocess tests: the real bin with a fake `dsh` on PATH ----------------

const bin = fileURLToPath(new URL('../bin/dsh-cc.js', import.meta.url))

/** Fake `dsh`: appends each invocation's argv (and the DSH_CC_* env leak set) to $ACP_FAKE_DSH_LOG.
 * On `--version` it prints the configurable version DSH_FAKE_VERSION and —
 * after verifying the profile filesystem is untouched — appends the dedicated
 * probe-clean marker (the version gate reads stdout and ignores the fake's
 * exit status, so the marker is the only assertable probe-ordering signal). */
const FAKE_DSH = `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'dsh %s
' "\${DSH_FAKE_VERSION:-0.4.0-alpha.3}"
  if [ -n "$DSH_FAKE_PROBE_ROOT" ] &&      [ ! -e "$DSH_FAKE_PROBE_ROOT/.dsh-cc-restore.lock" ] &&      [ ! -e "$DSH_FAKE_PROBE_ROOT/.dsh-cc-heal.lock" ] &&      [ ! -e "$DSH_FAKE_PROBE_ROOT/.dsh-cc-backup" ]; then
    echo "MARKER probe-clean" >> "$ACP_FAKE_DSH_LOG"
  fi
fi
{
  echo "argv: $*"
  echo "env-resume: \${DSH_CC_RESUME_SESSION-unset}"
  echo "env-auto: \${DSH_CC_AUTO_RESUME-unset}"
  echo "env-continue: \${DSH_CC_CONTINUE-unset}"
} >> "$ACP_FAKE_DSH_LOG"
`

function makeFakeDshEnv(home: string, options: { version?: string, probeRoot?: string } = {}): { binDir: string, logPath: string, env: NodeJS.ProcessEnv } {
  const binDir = join(home, 'bin')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(binDir, 'dsh'), FAKE_DSH, { mode: 0o755 })
  const logPath = join(home, 'dsh-calls.log')
  writeFileSync(logPath, '')
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${binDir}:/usr/bin:/bin`, DSH_HOME: home, ACP_FAKE_DSH_LOG: logPath }
  if (options.version !== undefined) env.DSH_FAKE_VERSION = options.version
  if (options.probeRoot !== undefined) env.DSH_FAKE_PROBE_ROOT = options.probeRoot
  return { binDir, logPath, env }
}

function runBin(env: NodeJS.ProcessEnv, extraArgs: string[] = []) {
  return spawnSync(process.execPath, [bin, 'acp', ...extraArgs], { encoding: 'utf8', env })
}

function readCalls(logPath: string): string[] {
  return readFileSync(logPath, 'utf8').split('\n').filter(line => line.startsWith('argv: '))
}

const OWN_VERSION = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version as string
const EXPECTED_SPECS = ACP_BUNDLES.map(name => acpBundleSpec(name, OWN_VERSION))

describe('dsh-cc acp subprocess (fake dsh on PATH)', () => {
  it('fresh floor: installs the ACP bundle set, logs to stderr, keeps stdout pure, forwards args', () => {
    const home = tmp()
    const { logPath, env } = makeFakeDshEnv(home)
    const r = runBin(env, ['--verbose', 'x'])
    expect(r.status).toBe(0)
    const calls = readCalls(logPath)
    expect(calls.find(c => c.includes('plugin'))).toBe(`argv: plugin --profile cc-acp add ${EXPECTED_SPECS.join(' ')}`)
    expect(calls.at(-1)).toBe('argv: --profile cc-acp --verbose x')
    // protocol stdout purity: nothing from bootstrap or the fake child
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain(`initializing profile "${ACP_PROFILE}"`)
  })

  it('warm floor: converged profile runs dsh directly, no install call', () => {
    const home = tmp()
    const profileDir = join(home, 'profiles', 'cc-acp')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"name":"cc-acp"}')
    writeFileSync(join(profileDir, BOOTSTRAP_STAMP), JSON.stringify({ launcherVersion: OWN_VERSION }))
    const { logPath, env } = makeFakeDshEnv(home)
    const r = runBin(env)
    expect(r.status).toBe(0)
    expect(readCalls(logPath)).toEqual(['argv: --profile cc-acp'])
    expect(r.stdout).toBe('')
    expect(r.stderr).not.toContain('initializing')
  })

  it('upgrade: launcher version change heals (re-installs) the ACP floor', () => {
    const home = tmp()
    const profileDir = join(home, 'profiles', 'cc-acp')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"name":"cc-acp"}')
    writeFileSync(join(profileDir, BOOTSTRAP_STAMP), JSON.stringify({ launcherVersion: '0.0.1' }))
    const { logPath, env } = makeFakeDshEnv(home)
    const r = runBin(env)
    expect(r.status).toBe(0)
    const calls = readCalls(logPath)
    expect(calls.find(c => c.includes('plugin'))).toBe(`argv: plugin --profile cc-acp add ${EXPECTED_SPECS.join(' ')}`)
    expect(calls.at(-1)).toBe('argv: --profile cc-acp')
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('re-installed store bundles')
  })

  it('heal: missing stamp on an existing profile re-installs store bundles', () => {
    const home = tmp()
    const profileDir = join(home, 'profiles', 'cc-acp')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"name":"cc-acp"}')
    const { logPath, env } = makeFakeDshEnv(home)
    const r = runBin(env)
    expect(r.status).toBe(0)
    // Probe-first order holds; the launcher's final `dsh --profile` spawn is
    // intercepted by the fake too on this fixture (protocol uses the same PATH).
    expect(readCalls(logPath).slice(0, 2)).toEqual([
      'argv: --version',
      `argv: plugin --profile cc-acp add ${EXPECTED_SPECS.join(' ')}`,
    ])
    expect(r.stdout).toBe('')
    // the heal re-stamped the profile with this launcher's version
    expect(JSON.parse(readFileSync(join(profileDir, BOOTSTRAP_STAMP), 'utf8')).launcherVersion).toBe(OWN_VERSION)
  })

  it('below-floor restore: refuses before ANY mutation with exactly one probe and the marker', () => {
    const home = tmp()
    const profileDir = join(home, 'profiles', 'cc-acp')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"name":"cc-acp"}')
    const scope = join(profileDir, 'node_modules', '@dsh-cc')
    mkdirSync(scope, { recursive: true })
    mkdirSync(join(scope, 'bundle-acp'))
    writeFileSync(join(scope, 'bundle-acp', 'sentinel'), 'dev')
    const stampPayload = JSON.stringify({ channel: 'dev', version: '0.0.1', commit: 'abc12345678', dirty: false, launcherVersion: '0.0.1' })
    writeFileSync(join(scope, 'dsh-cc-build.json'), stampPayload)
    const { logPath, env } = makeFakeDshEnv(home, { version: '0.4.0-alpha.2', probeRoot: profileDir })
    const r = runBin(env)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('0.4.0-alpha.2')
    expect(r.stderr).toContain('0.4.0-alpha.3')
    // Exactly one probe; the fake's DEDICATED MARKER proves the gate ran
    // before ANY profile mutation (not merely that no mutation survived).
    expect(readCalls(logPath)).toEqual(['argv: --version'])
    expect(readFileSync(logPath, 'utf8').split('\n').filter(l => l === 'MARKER probe-clean')).toHaveLength(1)
    // Filesystem untouched: manifest, dev sentinel, and dev stamp preserved
    // byte-for-byte; no restore lock, heal lock, backup, or new bootstrap stamp.
    expect(readFileSync(join(profileDir, 'package.json'), 'utf8')).toBe('{"name":"cc-acp"}')
    expect(readFileSync(join(scope, 'bundle-acp', 'sentinel'), 'utf8')).toBe('dev')
    expect(readFileSync(join(scope, 'dsh-cc-build.json'), 'utf8')).toBe(stampPayload)
    expect(existsSync(join(profileDir, '.dsh-cc-restore.lock'))).toBe(false)
    expect(existsSync(join(profileDir, '.dsh-cc-heal.lock'))).toBe(false)
    expect(existsSync(join(profileDir, '.dsh-cc-backup'))).toBe(false)
    expect(existsSync(join(profileDir, BOOTSTRAP_STAMP))).toBe(false)
  })

  it('below-floor heal: refuses before ANY mutation with exactly one probe and the marker', () => {
    const home = tmp()
    const profileDir = join(home, 'profiles', 'cc-acp')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"name":"cc-acp"}')
    const stampPayload = JSON.stringify({ launcherVersion: '0.0.1' })
    writeFileSync(join(profileDir, BOOTSTRAP_STAMP), stampPayload)
    const { logPath, env } = makeFakeDshEnv(home, { version: '0.4.0-alpha.2', probeRoot: profileDir })
    const r = runBin(env)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('0.4.0-alpha.2')
    expect(r.stderr).toContain('0.4.0-alpha.3')
    expect(readCalls(logPath)).toEqual(['argv: --version'])
    expect(readFileSync(logPath, 'utf8').split('\n').filter(l => l === 'MARKER probe-clean')).toHaveLength(1)
    // The pre-existing stale stamp itself matches its initial bytes — a heal
    // fixture cannot carry the dev stamp (healDecision suppresses dev-synced
    // profiles), so byte preservation is checked HERE, not at the dev file.
    expect(readFileSync(join(profileDir, BOOTSTRAP_STAMP), 'utf8')).toBe(stampPayload)
    expect(existsSync(join(profileDir, '.dsh-cc-heal.lock'))).toBe(false)
    expect(existsSync(join(profileDir, '.dsh-cc-restore.lock'))).toBe(false)
    expect(existsSync(join(profileDir, '.dsh-cc-backup'))).toBe(false)
  })

  it('unchanged floor: converged profile performs ZERO `dsh --version` probes', () => {
    const home = tmp()
    const profileDir = join(home, 'profiles', 'cc-acp')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"name":"cc-acp"}')
    writeFileSync(join(profileDir, BOOTSTRAP_STAMP), JSON.stringify({ launcherVersion: OWN_VERSION }))
    const { logPath, env } = makeFakeDshEnv(home)
    const r = runBin(env)
    expect(r.status).toBe(0)
    expect(readCalls(logPath).filter(c => c === 'argv: --version')).toHaveLength(0)
  })

  it('at-floor bootstrap+restore: exactly ONE probe for the whole sequence', () => {
    const home = tmp()
    const profileDir = join(home, 'profiles', 'cc-acp')
    const scope = join(profileDir, 'node_modules', '@dsh-cc')
    mkdirSync(scope, { recursive: true })
    mkdirSync(join(scope, 'bundle-acp'))
    writeFileSync(join(scope, 'bundle-acp', 'sentinel'), 'dev')
    writeFileSync(join(scope, 'dsh-cc-build.json'), JSON.stringify({ channel: 'dev', version: '0.0.1', commit: 'abc12345678', dirty: false, launcherVersion: '0.0.1' }))
    const { logPath, env } = makeFakeDshEnv(home, { version: '0.4.0-alpha.3' })
    const r = runBin(env)
    expect(r.status).toBe(0)
    // Bootstrap install then dev-restore in ONE launch probes exactly once
    // (invocation-scoped memoized gate), and the sequence still completes.
    expect(readCalls(logPath).filter(c => c === 'argv: --version')).toHaveLength(1)
    // Bootstrap install (add) then dev-restore (which also re-adds store
    // bundles on the same profile): both plugin calls occur; the probe IS
    // still exactly one (the memoized gate, not the mutation count).
    expect(readCalls(logPath).filter(c => c.includes('plugin'))).toHaveLength(2)
    expect(existsSync(join(scope, 'bundle-acp', 'sentinel'))).toBe(false)
    expect(JSON.parse(readFileSync(join(profileDir, BOOTSTRAP_STAMP), 'utf8')).launcherVersion).toBe(OWN_VERSION)
  })

  it('restore: dev-synced profile with an old launcher stamp restores store bundles', () => {
    const home = tmp()
    const profileDir = join(home, 'profiles', 'cc-acp')
    const scope = join(profileDir, 'node_modules', '@dsh-cc')
    mkdirSync(scope, { recursive: true })
    mkdirSync(join(scope, 'bundle-acp'))
    writeFileSync(join(scope, 'bundle-acp', 'sentinel'), 'dev')
    writeFileSync(join(scope, 'dsh-cc-build.json'), JSON.stringify({ channel: 'dev', version: '0.0.1', commit: 'abc12345678', dirty: false, launcherVersion: '0.0.1' }))
    const { logPath, env } = makeFakeDshEnv(home)
    const r = runBin(env)
    expect(r.status).toBe(0)
    const calls = readCalls(logPath)
    expect(calls.find(c => c.includes('plugin'))).toBe(`argv: plugin --profile cc-acp add ${EXPECTED_SPECS.join(' ')}`)
    // restore committed: the dev scope and its build stamp are gone (the
    // fake dsh performs no real re-materialize), the profile is re-stamped
    expect(existsSync(join(scope, 'bundle-acp', 'sentinel'))).toBe(false)
    expect(existsSync(join(scope, 'dsh-cc-build.json'))).toBe(false)
    expect(JSON.parse(readFileSync(join(profileDir, BOOTSTRAP_STAMP), 'utf8')).launcherVersion).toBe(OWN_VERSION)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('restored store bundles')
  })

  it('never runs TUI arg processing: resume flags pass through and leaked DSH_CC_* env is stripped', () => {
    const home = tmp()
    const profileDir = join(home, 'profiles', 'cc-acp')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"name":"cc-acp"}')
    writeFileSync(join(profileDir, BOOTSTRAP_STAMP), JSON.stringify({ launcherVersion: OWN_VERSION }))
    const { logPath, env } = makeFakeDshEnv(home)
    const r = runBin(env, ['--resume', 'abc'])
    expect(r.status).toBe(0)
    // --resume was NOT intercepted (a TUI run would strip it and set env)
    expect(readCalls(logPath).at(-1)).toBe('argv: --profile cc-acp --resume abc')
    const envDump = readFileSync(logPath, 'utf8')
    expect(envDump).toContain('env-resume: unset')
    expect(envDump).toContain('env-auto: unset')
    expect(envDump).toContain('env-continue: unset')
    expect(r.stdout).toBe('')
  })
})
