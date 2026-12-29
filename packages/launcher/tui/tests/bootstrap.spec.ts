import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { bootstrapCommand, dshUnavailableMessage, interceptResume, PROFILE, sanitizeInheritedEnv, spawnEnv } from '../bootstrap.mjs'

const OWN_VERSION = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version as string

describe('dsh-cc launcher bootstrap', () => {
  it('targets the tui profile, not cc', () => {
    expect(PROFILE).toBe('tui')
    const command = bootstrapCommand(false, '0.1.0')
    expect(command).toEqual([
      'plugin',
      '--profile',
      'tui',
      'add',
      '@dsh-cc/bundle-permissions@0.1.0',
      '@dsh-cc/bundle-shell@0.1.0',
      '@dsh-cc/bundle-tui@0.1.0',
    ])
  })

  it('skips install when the profile already exists', () => {
    expect(bootstrapCommand(true, '0.1.0')).toBeUndefined()
  })
})

describe('interceptResume env contract', () => {
  it('no flags → AUTO_RESUME and no RESUME_SESSION', () => {
    const { env, args } = interceptResume(undefined, ['--verbose'], { KEEP: '1' })
    expect(env.DSH_CC_RESUME_SESSION).toBeUndefined()
    expect(env.DSH_CC_AUTO_RESUME).toBe('1')
    expect(env.DSH_CC_CONTINUE).toBeUndefined()
    expect(env.KEEP).toBe('1')
    expect(args).toEqual(['--verbose'])
  })

  it('lifts --resume into RESUME_SESSION and suppresses AUTO_RESUME', () => {
    const { env, args } = interceptResume(undefined, ['--resume', 'abc', '--verbose'], { KEEP: '1' })
    expect(env.DSH_CC_RESUME_SESSION).toBe('abc')
    expect(env.DSH_CC_AUTO_RESUME).toBeUndefined()
    expect(env.DSH_CC_CONTINUE).toBeUndefined()
    expect(env.KEEP).toBe('1')
    expect(args).toEqual(['--verbose'])
  })

  it('lifts --resume=x into RESUME_SESSION and suppresses AUTO_RESUME', () => {
    const { env, args } = interceptResume(undefined, ['--resume=x'], {})
    expect(env.DSH_CC_RESUME_SESSION).toBe('x')
    expect(env.DSH_CC_AUTO_RESUME).toBeUndefined()
    expect(args).toEqual([])
  })

  it('maps --new to the empty fresh sentinel and sets no AUTO_RESUME', () => {
    const { env, args } = interceptResume(undefined, ['--new'], { KEEP: '1' })
    expect(env.DSH_CC_RESUME_SESSION).toBe('')
    expect(env.DSH_CC_AUTO_RESUME).toBeUndefined()
    expect(args).toEqual([])
  })

  it('maps -n to the empty fresh sentinel with no AUTO_RESUME', () => {
    const { env, args } = interceptResume(undefined, ['-n'], {})
    expect(env.DSH_CC_RESUME_SESSION).toBe('')
    expect(env.DSH_CC_AUTO_RESUME).toBeUndefined()
    expect(args).toEqual([])
  })

  it('accepts the resumeFlag first-arg path (no AUTO_RESUME)', () => {
    const { env, args, continueRequested } = interceptResume('abc', ['--verbose'], {})
    expect(env.DSH_CC_RESUME_SESSION).toBe('abc')
    expect(env.DSH_CC_AUTO_RESUME).toBeUndefined()
    expect(env.DSH_CC_CONTINUE).toBeUndefined()
    expect(continueRequested).toBe(false)
    expect(args).toEqual(['--verbose'])
  })

  it('sets CONTINUE and AUTO_RESUME for -c, leaving RESUME_SESSION undefined', () => {
    const { env, args, continueRequested } = interceptResume(undefined, ['-c', '--verbose'], { KEEP: '1' })
    expect(env.DSH_CC_CONTINUE).toBe('1')
    expect(env.DSH_CC_AUTO_RESUME).toBe('1')
    expect(env.DSH_CC_RESUME_SESSION).toBeUndefined()
    expect(continueRequested).toBe(true)
    expect(env.KEEP).toBe('1')
    expect(args).toEqual(['--verbose'])
  })

  it('sets CONTINUE and AUTO_RESUME for --continue', () => {
    const { env, args, continueRequested } = interceptResume(undefined, ['--continue'], {})
    expect(env.DSH_CC_CONTINUE).toBe('1')
    expect(env.DSH_CC_AUTO_RESUME).toBe('1')
    expect(env.DSH_CC_RESUME_SESSION).toBeUndefined()
    expect(continueRequested).toBe(true)
    expect(args).toEqual([])
  })

  it('lets --resume win over --new regardless of order (no AUTO_RESUME)', () => {
    for (const rest of [['--resume', 'abc', '--new'], ['--new', '--resume', 'abc']]) {
      const { env, args } = interceptResume(undefined, rest, {})
      expect(env.DSH_CC_RESUME_SESSION).toBe('abc')
      expect(env.DSH_CC_AUTO_RESUME).toBeUndefined()
      expect(args).toEqual([])
    }
  })

  it('lets --new win over -c regardless of order (sets no AUTO_RESUME)', () => {
    for (const rest of [['-c', '--new'], ['--new', '-c']]) {
      const { env, args } = interceptResume(undefined, rest, {})
      expect(env.DSH_CC_RESUME_SESSION).toBe('')
      expect(env.DSH_CC_AUTO_RESUME).toBeUndefined()
      expect(env.DSH_CC_CONTINUE).toBe('1')
      expect(args).toEqual([])
    }
  })

  it('strips every resume-mode flag while passing the rest through', () => {
    const { env, args } = interceptResume(
      undefined,
      ['--continue', '--patch', 'demo', '-n', '-c', '--resume=x'],
      {},
    )
    expect(args).toEqual(['--patch', 'demo'])
    expect(env.DSH_CC_RESUME_SESSION).toBe('x')
    expect(env.DSH_CC_AUTO_RESUME).toBeUndefined()
    expect(env.DSH_CC_CONTINUE).toBe('1')
  })

  it('reports whether -c/--continue was requested', () => {
    expect(interceptResume(undefined, ['-c'], {}).continueRequested).toBe(true)
    expect(interceptResume(undefined, ['--continue', 'x'], {}).continueRequested).toBe(true)
    expect(interceptResume(undefined, ['--new', '-n'], {}).continueRequested).toBe(false)
  })

  it('passes unrelated incoming env through untouched', () => {
    const incoming = { KEEP: '1', OTHER: '2', DSH_CC_RESUME_SESSION: 'leaked' }
    const { env } = interceptResume(undefined, ['--verbose'], incoming)
    expect(env.KEEP).toBe('1')
    expect(env.OTHER).toBe('2')
  })
})

describe('sanitizeInheritedEnv', () => {
  it('removes exactly the three launcher-owned DSH_CC_* vars when present', () => {
    const env = {
      DSH_CC_RESUME_SESSION: 'abc',
      DSH_CC_AUTO_RESUME: '1',
      DSH_CC_CONTINUE: '1',
      KEEP: '1',
      PATH: '/bin',
    }
    const out = sanitizeInheritedEnv(env)
    expect(out).toEqual({ KEEP: '1', PATH: '/bin' })
  })

  it('returns a new object and does not mutate the input', () => {
    const env = { DSH_CC_AUTO_RESUME: '1', KEEP: '1' }
    const out = sanitizeInheritedEnv(env)
    expect(out).not.toBe(env)
    expect(env).toEqual({ DSH_CC_AUTO_RESUME: '1', KEEP: '1' })
  })

  it('preserves unrelated variables and is a no-op when the vars are absent', () => {
    const env = { KEEP: '1', DSH_CC_WORKTREE: '{}' }
    expect(sanitizeInheritedEnv(env)).toEqual({ KEEP: '1', DSH_CC_WORKTREE: '{}' })
  })
})

describe('dshUnavailableMessage', () => {
  it('contains both guidance lines', () => {
    const message = dshUnavailableMessage()
    expect(message).toContain('dsh-cc: the `dsh` CLI is not on PATH.')
    expect(message).toContain('npm install -g @deepseek-ai/dsh')
    expect(message.split('\n').length).toBeGreaterThanOrEqual(2)
  })
})

describe('spawnEnv NODE_COMPILE_CACHE contract', () => {
  it('injects the default cache dir under dshHome when unset', () => {
    const out = spawnEnv({ PATH: '/bin' }, '/home/x/.dsh')
    expect(out.NODE_COMPILE_CACHE).toBe(join('/home/x/.dsh', '.cache', 'node-compile-cache'))
  })

  it('preserves a user-set NODE_COMPILE_CACHE verbatim', () => {
    const out = spawnEnv({ NODE_COMPILE_CACHE: '/custom/cache' }, '/home/x/.dsh')
    expect(out.NODE_COMPILE_CACHE).toBe('/custom/cache')
  })

  it('never mutates its input', () => {
    const env = { PATH: '/bin' }
    const out = spawnEnv(env, '/home/x/.dsh')
    expect(out).not.toBe(env)
    expect(env.NODE_COMPILE_CACHE).toBeUndefined()
  })
})

describe('missing-dsh integration (spawned bin, dsh-free PATH)', () => {
  const GUIDANCE_1 = 'dsh-cc: the `dsh` CLI is not on PATH.'
  const GUIDANCE_2 = 'Install deepseek-harness first, e.g.:  npm install -g @deepseek-ai/dsh'
  const binPath = join(import.meta.dirname, '..', 'bin', 'dsh-cc.js')
  let tmpDir
  let emptyBin

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dsh-cc-missing-dsh-'))
    emptyBin = join(tmpDir, 'bin')
    mkdirSync(emptyBin)
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function runBin(extraEnv) {
    return spawnSync(process.execPath, [binPath], {
      encoding: 'utf8',
      env: { ...process.env, PATH: emptyBin, DSH_HOME: tmpDir, ...extraEnv },
    })
  }

  it('exits 1 with guidance on the first-run bootstrap-install path', () => {
    const result = runBin({})
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(GUIDANCE_1)
    expect(result.stderr).toContain(GUIDANCE_2)
    expect(result.stderr).not.toContain('plugin install failed')
  })

  it('exits 1 with guidance on the hand-off path when the profile already exists', () => {
    mkdirSync(join(tmpDir, 'profiles', 'tui'), { recursive: true })
    writeFileSync(join(tmpDir, 'profiles', 'tui', 'package.json'), '{"name":"tui"}')
    const result = runBin({})
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(GUIDANCE_1)
    expect(result.stderr).toContain(GUIDANCE_2)
  })
})

describe('W10/D10 minimum-version gate on heal/restore (spawned bin, fake dsh)', () => {
  const binPath = join(import.meta.dirname, '..', 'bin', 'dsh-cc.js')
  let tmpDir: string
  let callsLog: string

  const FAKE_DSH = `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf 'dsh %s\n' "\${DSH_FAKE_VERSION:-0.4.0-alpha.3}"
  if [ -n "$DSH_FAKE_PROBE_ROOT" ] && \
     [ ! -e "$DSH_FAKE_PROBE_ROOT/.dsh-cc-restore.lock" ] && \
     [ ! -e "$DSH_FAKE_PROBE_ROOT/.dsh-cc-heal.lock" ] && \
     [ ! -e "$DSH_FAKE_PROBE_ROOT/.dsh-cc-backup" ]; then
    echo "MARKER probe-clean" >> "$DSH_FAKE_DSH_LOG"
  fi
fi
echo "argv: $*" >> "$DSH_FAKE_DSH_LOG"
`

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dsh-cc-floor-gate-'))
    const binDir = join(tmpDir, 'bin')
    mkdirSync(binDir, { recursive: true })
    writeFileSync(join(binDir, 'dsh'), FAKE_DSH, { mode: 0o755 })
    callsLog = join(tmpDir, 'calls.log')
    writeFileSync(callsLog, '')
  })

  afterEach(() => { rmSync(tmpDir, { recursive: true, force: true }) })

  function runBin(): { status: number | null, stdout: string, stderr: string } {
    return spawnSync(process.execPath, [binPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: join(tmpDir, 'bin') + ':/usr/bin:/bin',
        DSH_HOME: tmpDir,
        DSH_FAKE_DSH_LOG: callsLog,
        DSH_FAKE_VERSION: process.env.DSH_FAKE_VERSION_FOR_TEST,
        DSH_FAKE_PROBE_ROOT: process.env.DSH_FAKE_PROBE_ROOT_FOR_TEST,
      },
    })
  }

  function readCalls(): string[] {
    return (existsSync(callsLog) ? readFileSync(callsLog, 'utf8') : '')
      .split('\n')
      .filter(line => line.startsWith('argv: '))
  }

  it('below-floor existing profile requiring heal: refuses with exactly one probe and the marker', () => {
    const profileDir = join(tmpDir, 'profiles', 'tui')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"name":"tui"}')
    const stampPayload = JSON.stringify({ launcherVersion: '0.0.1' })
    writeFileSync(join(profileDir, '.dsh-cc-bootstrap.json'), stampPayload)
    process.env.DSH_FAKE_VERSION_FOR_TEST = '0.4.0-alpha.2'
    process.env.DSH_FAKE_PROBE_ROOT_FOR_TEST = profileDir
    const r = runBin()
    delete process.env.DSH_FAKE_VERSION_FOR_TEST
    delete process.env.DSH_FAKE_PROBE_ROOT_FOR_TEST
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('0.4.0-alpha.2')
    expect(r.stderr).toContain('0.4.0-alpha.3')
    expect(readCalls()).toEqual(['argv: --version'])
    expect(readFileSync(callsLog, 'utf8').split('\n').filter(l => l === 'MARKER probe-clean')).toHaveLength(1)
    expect(readFileSync(join(profileDir, '.dsh-cc-bootstrap.json'), 'utf8')).toBe(stampPayload)
    expect(existsSync(join(profileDir, '.dsh-cc-heal.lock'))).toBe(false)
    expect(existsSync(join(profileDir, '.dsh-cc-restore.lock'))).toBe(false)
    expect(existsSync(join(profileDir, '.dsh-cc-backup'))).toBe(false)
  })

  it('unchanged profile at floor: ZERO `dsh --version` probes (cold-start law preserved)', () => {
    const profileDir = join(tmpDir, 'profiles', 'tui')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(join(profileDir, 'package.json'), '{"name":"tui"}')
    writeFileSync(join(profileDir, '.dsh-cc-bootstrap.json'), JSON.stringify({ launcherVersion: OWN_VERSION }))
    process.env.DSH_FAKE_VERSION_FOR_TEST = '0.4.0-alpha.3'
    const r = runBin()
    delete process.env.DSH_FAKE_VERSION_FOR_TEST
    expect(r.status).toBe(0)
    expect(readCalls().filter(c => c === 'argv: --version')).toHaveLength(0)
  })
})

