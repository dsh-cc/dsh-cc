import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MessageId } from '@deepseek-ai/dsh-llm'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { SettingsProvider, type SettingsNamespace } from '@dsh-cc/settings'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as SkillCc from '@dsh-cc/skill-loader'
import { canonicalMemoryRoot, projectSlug } from '@dsh-cc/memory'
import * as commandLearn from '@dsh-cc/command-learn'
import { LEARN_SETTINGS_NAMESPACE, applyLearnings, parseLearn, renderBlock, resolveOptions, sessionsProjectKey } from '@dsh-cc/command-learn'
import type { ForensicsResult } from '@dsh-cc/session-forensics'

/** Harness 0.3.0: live Session fixture (the store's direct create is gone). */
async function liveSession(ctx: Context, id: SessionId, meta?: { cwd?: string }): Promise<Session> {
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
  return createLiveSession(ctx, { id, ...(meta === undefined ? {} : { meta }) })
}


// --- fixture helpers -------------------------------------------------------

const HAS_ZSTD = (() => {
  try {
    execFileSync('zstd', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

let homeDir: string

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), 'command-learn-'))
  process.env.DSH_HOME = homeDir
})

afterAll(async () => {
  delete process.env.DSH_HOME
  if (homeDir) rmSync(homeDir, { recursive: true, force: true })
})

/** One session stream: a failed read then a corrected read (path-correlation fuel). */
function findingLines(): string {
  const call = (callId: string, path: string) => JSON.stringify({
    type: 'tool/call',
    data: { turn: 1, step: 1, callId, name: 'read', arguments: JSON.stringify({ file_path: path }) },
  })
  const result = (callId: string, text: string, isError: boolean) => JSON.stringify({
    type: 'tool/result',
    data: { message: { source: { callId }, content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text }], isError }] } },
  })
  return [
    JSON.stringify({ type: 'session', ts: Date.now(), data: { origin: 'user', delegationDepth: 0 } }),
    call('c1', '/a/config.json'), result('c1', 'ENOENT: no such file or directory', true),
    call('c2', '/b/config.json'), result('c2', `read /b/config.json ok`, false),
  ].join('\n')
}

/** Seed a fixture project session (zstd-compressed real JSONL) and return its dir. */
function seedSession(project: string, id: string, lines: string, filename = 'session.jsonl.zstd'): string {
  const dir = join(homeDir, 'sessions', project, id)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, filename)
  if (HAS_ZSTD) execFileSync('zstd', ['-f', '-o', file], { input: lines })
  else writeFileSync(file, lines)
  return dir
}

class MemorySettings extends SettingsProvider {
  readonly doc: Record<string, unknown> = {}
  readonly writable = true
  protected load(): Promise<Record<string, unknown>> {
    return Promise.resolve(structuredClone(this.doc))
  }
  protected persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void> {
    this.doc[ns] = structuredClone(section)
    return Promise.resolve()
  }
}

async function harness(
  withSettings = false,
  options: { cwd?: string; skillProvider?: boolean } = {},
): Promise<{ ctx: Context; agent: Agent }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(LocalFileSystem)
  await ctx.plugin(CommandRuntime)
    if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
    if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SkillRegistry)
  // The Claude Code skill provider is the seam `/learn` promotion collides
  // against: it turns `<cwd>/.claude/skills/<name>/SKILL.md` into a claimant.
  if (options.skillProvider === true) await ctx.plugin(SkillCc, { dshHome: homeDir })
  if (withSettings) await ctx.plugin(MemorySettings)
  await ctx.plugin(commandLearn)
  const session = await liveSession(
    ctx,
    SessionId(`command-learn-${Math.random()}`),
    options.cwd === undefined ? undefined : { cwd: options.cwd },
  )
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    inbox: null as never,
    ctx: new Context(),
    get status(): 'idle' { return 'idle' },
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel: () => {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  await ctx.agents.register(agent)
  return { ctx, agent }
}

async function run(test: Awaited<ReturnType<typeof harness>>, suffix = ''): Promise<string> {
  const execution = await test.ctx.commands.execute(test.agent, `/learn${suffix}`, [], new AbortController().signal)
  if (execution === undefined) throw new Error('learn command was not registered')
  const result = execution.result
  expect(result.kind).toBe('success')
  return result.text ?? ''
}

/** Like `run`, but returns the raw result so promotion failures are assertable. */
async function runRaw(test: Awaited<ReturnType<typeof harness>>, suffix = ''): Promise<{ kind: string; text: string }> {
  const execution = await test.ctx.commands.execute(test.agent, `/learn${suffix}`, [], new AbortController().signal)
  if (execution === undefined) throw new Error('learn command was not registered')
  return { kind: execution.result.kind, text: execution.result.text ?? '' }
}

// Two sessions in the current project, one elsewhere, all with the same
// corrected-path pattern → 2 aggregate occurrences (meets default threshold).
const PROJECT = sessionsProjectKey(process.cwd())

describe('@dsh-cc/command-learn registration', () => {
  it('registers one global command with Loader-safe exports', async () => {
    expect(commandLearn.name).toBe('command-learn')
    expect(commandLearn.inject).toEqual(['commands', 'fs', 'skills'])
    const loader = Object.create(Loader.prototype) as Loader
    expect(loader.unwrapExports(commandLearn)).toBe(commandLearn)
    const test = await harness()
    expect(test.ctx.commands.find(test.agent, 'learn')).toBeDefined()
  })
  it('answers /learn help without running forensics', async () => {
    const test = await harness()
    const text = await run(test, ' help')
    expect(text).toContain('/learn')
    expect(text).toContain('apply')
    expect(existsSync(join(homeDir, 'sessions'))).toBe(false)
  })
})

describe('/learn argument parsing', () => {
  it('parses bare as dry-run, current project only', () => {
    expect(parseLearn('')).toEqual({ apply: false, all: false, days: undefined, invalid: undefined })
  })
  it('parses apply / all / days=N and flags unknown tokens', () => {
    expect(parseLearn('apply all days=30')).toEqual({ apply: true, all: true, days: 30, invalid: undefined })
    expect(parseLearn('bogus')).toEqual({ apply: false, all: false, days: undefined, invalid: 'bogus' })
    expect(parseLearn('days=x').invalid).toBe('days=x')
  })
  it('derives the harness project key with the --slug-- wrapper', () => {
    expect(sessionsProjectKey('/a/b')).toMatch(/^--.+--$/)
  })
})

describe('/learn promote parsing', () => {
  it('parses a valid promote token', () => {
    expect(parseLearn('promote=repo-release-dance')).toEqual({
      apply: false, all: false, days: undefined, promote: 'repo-release-dance', invalid: undefined,
    })
    expect(parseLearn('apply promote=x9')).toEqual({
      apply: true, all: false, days: undefined, promote: 'x9', invalid: undefined,
    })
  })
  it('lands malformed promote tokens in invalid', () => {
    expect(parseLearn('promote=').invalid).toBe('promote=')
    expect(parseLearn('promote=Big').invalid).toBe('promote=Big')
    expect(parseLearn('promote=-x').invalid).toBe('promote=-x')
    expect(parseLearn(`promote=${'a'.repeat(65)}`).invalid).toBe(`promote=${'a'.repeat(65)}`)
  })
  it('last promote token wins (mirrors days=)', () => {
    expect(parseLearn('promote=first promote=second').promote).toBe('second')
    expect(parseLearn('days=1 days=2').days).toBe(2)
  })
})

describe('/learn dry-run', () => {
  it('renders ranked findings and the proposed block, writing nothing', async () => {
    const project = PROJECT
    seedSession(project, 's1', findingLines())
    seedSession(project, 's2', findingLines())
    const test = await harness()
    const text = await run(test)
    expect(text).toContain('1 finding(s)')
    expect(text).toContain('prefer /b/ over /a for config.json (2 occurrences)')
    expect(text).toContain('<!-- dsh-cc:learn:start -->')
    expect(text).toContain('Proposed session-learnings.md block')
    expect(existsSync(join(homeDir, 'memory'))).toBe(false)
  })
  it('finds content in a session.v3.jsonl.zstd stream (0.1.5+ writer layout)', { skip: !HAS_ZSTD }, async () => {
    // One v3 + one v1 stream with the same pattern: hitting the 2-occurrence
    // threshold proves the v3 stream was read and parsed.
    seedSession(PROJECT, 's1', findingLines(), 'session.v3.jsonl.zstd')
    seedSession(PROJECT, 's2', findingLines())
    const test = await harness()
    const text = await run(test)
    expect(text).toContain('Scanned 2 session(s)')
    expect(text).toContain('1 finding(s)')
    expect(text).toContain('prefer /b/ over /a for config.json (2 occurrences)')
  })
  it('reports an empty store cleanly', async () => {
    const test = await harness()
    const text = await run(test)
    expect(text).toContain('0 session(s)')
  })
})

describe('/learn apply', () => {
  it('writes the topic file and MEMORY.md pointer through the real writeback path', async () => {
    const project = PROJECT
    seedSession(project, 's1', findingLines())
    seedSession(project, 's2', findingLines())
    const test = await harness()
    const text = await run(test, ' apply')
    expect(text).toContain('Wrote 1 learning(s)')
    // The memory directory is keyed by the canonical GIT root slug (worktree
    // collapse), not the sessions-store project key.
    const memoryDir = join(homeDir, 'memory', 'projects', projectSlug(canonicalMemoryRoot(process.cwd())))
    const topic = readFileSync(join(memoryDir, 'session-learnings.md'), 'utf8')
    expect(topic).toContain('name: session-learnings')
    expect(topic).toContain('<!-- dsh-cc:learn:start -->')
    expect(topic).toContain('prefer /b/ over /a for config.json')
    const pointer = readFileSync(join(memoryDir, 'MEMORY.md'), 'utf8')
    expect(pointer).toContain('[session-learnings](session-learnings.md)')
  })
  it('no-ops (writes nothing) when findings are empty', async () => {
    seedSession(PROJECT, 's1', findingLines())
    const test = await harness()
    const text = await run(test, ' apply')
    expect(text).toContain('no findings — existing session-learnings.md left untouched')
    expect(existsSync(join(homeDir, 'memory'))).toBe(false)
  })
  it('`all` scans other projects too; default filter excludes them', async () => {
    seedSession(PROJECT, 's1', findingLines())
    seedSession('--elsewhere--', 's1', findingLines())
    const test = await harness()
    expect(await run(test, ' apply')).toContain('no findings')
    const text = await run(test, ' apply all')
    expect(text).toContain('Wrote 1 learning(s)')
  })
})

describe('/learn apply under concurrent index writers', () => {
  const RESULT: ForensicsResult = {
    findings: [{
      kind: 'path-correlation',
      title: 'prefer /b/ over /a for config.json',
      detail: 'read /b/config.json instead',
      occurrences: 2,
      evidence: ['session:s1#turn=1'],
    }],
    stats: { sessionsScanned: 2, linesParsed: 10, corruptLinesSkipped: 0, truncatedTails: 0, sessionsNoStream: 0, sessionsUnreadable: 0, sessionsByPolicyNever: 0 },
  }

  /** The memory dir apply targets, keyed by the canonical git root slug. */
  function memoryDir(): string {
    return join(homeDir, 'memory', 'projects', projectSlug(canonicalMemoryRoot(process.cwd())))
  }

  async function localFs() {
    const ctx = new Context()
    await ctx.plugin(LocalFileSystem)
    return ctx.fs
  }

  it('rebases onto a foreign pointer: BOTH pointers stay durable', async () => {
    const fs = await localFs()
    const dir = memoryDir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'MEMORY.md'), '- [base](base.md) — b\n')
    const original = fs.writeText.bind(fs)
    let indexWrites = 0
    vi.spyOn(fs, 'writeText').mockImplementation(async (...args) => {
      const outcome = await original(...args)
      if (String(args[0].targetKey).endsWith('/MEMORY.md')) {
        indexWrites++
        if (indexWrites === 1) {
          // A foreign writer commits between our index write and its read-back.
          const now = readFileSync(join(dir, 'MEMORY.md'), 'utf8')
          await original(args[0], `${now.trimEnd()}\n- [foreign](foreign.md) — f\n`, undefined, undefined, args[4])
        }
      }
      return outcome
    })

    const outcome = await applyLearnings(fs, join(homeDir, 'memory'), process.cwd(), RESULT)

    expect(outcome.wrote).toBe(true)
    expect(indexWrites).toBe(2)
    const index = readFileSync(join(dir, 'MEMORY.md'), 'utf8')
    expect(index).toContain('[foreign](foreign.md)')
    expect(index).toContain('[session-learnings](session-learnings.md)')
  })

  it('surfaces an exhausted commit as a retryable command error', async () => {
    seedSession(PROJECT, 's1', findingLines())
    seedSession(PROJECT, 's2', findingLines())
    const test = await harness()
    const original = test.ctx.fs.writeText.bind(test.ctx.fs)
    vi.spyOn(test.ctx.fs, 'writeText').mockImplementation(async (...args) => {
      const outcome = await original(...args)
      if (String(args[0].targetKey).endsWith('/MEMORY.md')) {
        await original(args[0], '- [foreign](foreign.md) — f\n', undefined, undefined, args[4])
      }
      return outcome
    })

    const outcome = await runRaw(test, ' apply')

    expect(outcome.kind).toBe('error')
    expect(outcome.text).toContain('concurrent memory writes raced /learn; retry')
  })
})

/** Seed one bash env-fact pattern: failing command then succeeding variant (same first token). */
function bashLines(failedCmd: string, failure: string, success: string, successCmd = `${failedCmd.split(/\s+/)[0]} --fix`): string {
  const call = (callId: string, cmd: string) => JSON.stringify({
    type: 'tool/call',
    data: { turn: 1, step: 1, callId, name: 'bash', arguments: JSON.stringify({ command: cmd }) },
  })
  const result = (callId: string, text: string, isError: boolean) => JSON.stringify({
    type: 'tool/result',
    data: { message: { source: { callId }, content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text }], isError }] } },
  })
  return [
    JSON.stringify({ type: 'session', ts: Date.now(), data: { origin: 'user', delegationDepth: 0 } }),
    call('c1', failedCmd), result('c1', failure, true),
    call('c2', successCmd), result('c2', success, false),
  ].join('\n')
}

const TODAY = new Date().toISOString().slice(0, 10)

describe('/learn promote', () => {
  it('promote implies apply (memory written without the apply token)', async () => {
    seedSession(PROJECT, 's1', findingLines())
    seedSession(PROJECT, 's2', findingLines())
    const test = await harness()
    const text = await run(test, ' promote=prefer-b-config')
    expect(text).toContain('Wrote 1 learning(s)')
    expect(existsSync(join(homeDir, 'memory'))).toBe(true)
  })

  it('extends the zero-finding no-op text with "— nothing to promote"', async () => {
    seedSession(PROJECT, 's1', findingLines()) // 1 occurrence < threshold 2
    const test = await harness()
    const text = await run(test, ' promote=x')
    expect(text).toContain('no findings — existing session-learnings.md left untouched — nothing to promote')
  })

  it('refuses multi-finding promotion, naming every title, memory stands', async () => {
    seedSession(PROJECT, 's1', findingLines())
    seedSession(PROJECT, 's2', findingLines())
    seedSession(PROJECT, 's3', bashLines('pnpm build', 'boom', 'built ok'))
    seedSession(PROJECT, 's4', bashLines('pnpm build', 'boom', 'built ok'))
    const test = await harness()
    const outcome = await runRaw(test, ' promote=only-one')
    expect(outcome.kind).toBe('error')
    expect(outcome.text).toContain('Promotion refused')
    expect(outcome.text).toContain('prefer /b/ over /a for config.json')
    expect(outcome.text).toContain('use `pnpm --fix` instead of plain `pnpm`')
    expect(outcome.text).toContain('memory write')
    expect(existsSync(join(homeDir, 'learned-skills'))).toBe(false)
  })

  it('promotes the single finding with exact frontmatter and reports both paths', async () => {
    seedSession(PROJECT, 's1', findingLines())
    seedSession(PROJECT, 's2', findingLines())
    const test = await harness()
    const events: string[] = []
    test.ctx.on('skills/learned-changed', () => { events.push('changed') })
    const text = await run(test, ' promote=prefer-b-config')
    const skillPath = join(homeDir, 'learned-skills', 'prefer-b-config', 'SKILL.md')
    expect(text).toContain('Wrote 1 learning(s)')
    expect(text).toContain(skillPath)
    const skill = readFileSync(skillPath, 'utf8')
    const lines = skill.split('\n')
    expect(lines.slice(0, 6)).toEqual([
      '---',
      'name: prefer-b-config',
      'description: prefer /b/ over /a for config.json',
      `learnedFrom: /learn ${TODAY}`,
      '---',
      '',
    ])
    expect(skill).toContain('- **prefer /b/ over /a for config.json** (2 occurrences)')
    expect(skill).toContain('  read failed on /a/config.json, succeeded on /b/config.json.')
    expect(skill).toMatch(/  evidence: session:.+/)
    expect(events).toEqual(['changed'])
  })

  it('refuses a shadowed name (authored claimant) without emitting the event', async () => {
    seedSession(PROJECT, 's1', findingLines())
    seedSession(PROJECT, 's2', findingLines())
    const test = await harness()
    test.ctx.skills.register({ name: 'taken-name', description: 'claimed', content: 'body', source: 'runtime' })
    const events: string[] = []
    test.ctx.on('skills/learned-changed', () => { events.push('changed') })
    const outcome = await runRaw(test, ' promote=taken-name')
    expect(outcome.kind).toBe('error')
    expect(outcome.text).toContain('claim stage')
    expect(outcome.text).toContain('authored skill provided by runtime (source runtime)')
    expect(outcome.text).toContain('memory write')
    expect(events).toEqual([])
    expect(existsSync(join(homeDir, 'learned-skills'))).toBe(false)
  })

  it('refuses an already-existing learned file (already_exists) without emitting the event', async () => {
    seedSession(PROJECT, 's1', findingLines())
    seedSession(PROJECT, 's2', findingLines())
    const test = await harness()
    const skillDir = join(homeDir, 'learned-skills', 'prefer-b-config')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: prefer-b-config\ndescription: existing\n---\n\nbody\n')
    const events: string[] = []
    test.ctx.on('skills/learned-changed', () => { events.push('changed') })
    const outcome = await runRaw(test, ' promote=prefer-b-config')
    expect(outcome.kind).toBe('error')
    expect(outcome.text).toContain('collision stage')
    expect(outcome.text).toContain('already exists')
    expect(outcome.text).toContain('memory write')
    expect(events).toEqual([])
  })

  it('refuses at the size stage when the serialized skill exceeds the cap', async () => {
    // Huge failure command → huge finding detail → skill body over the
    // 64_000-byte cap, while the memory topic (huge text once, short title)
    // stays under its 64KiB writeback cap.
    const huge = `pnpm ${'x'.repeat(64_300)}`
    seedSession(PROJECT, 's1', bashLines(huge, 'boom', 'built ok'))
    seedSession(PROJECT, 's2', bashLines(huge, 'boom', 'built ok'))
    const test = await harness()
    const outcome = await runRaw(test, ' promote=huge-skill')
    expect(outcome.kind).toBe('error')
    expect(outcome.text).toContain('size stage')
    expect(outcome.text).toContain('memory write')
    expect(existsSync(join(homeDir, 'learned-skills'))).toBe(false)
  })

  it('memory write stands even when a later promotion stage fails', async () => {
    seedSession(PROJECT, 's1', findingLines())
    seedSession(PROJECT, 's2', findingLines())
    const test = await harness()
    await runRaw(test, ' promote=prefer-b-config')
    const memoryDir = join(homeDir, 'memory', 'projects', projectSlug(canonicalMemoryRoot(process.cwd())))
    expect(existsSync(join(memoryDir, 'session-learnings.md'))).toBe(true)
    // Second promotion of the same name hits the collision stage; memory untouched.
    const outcome = await runRaw(test, ' promote=prefer-b-config')
    expect(outcome.kind).toBe('error')
    expect(existsSync(join(memoryDir, 'session-learnings.md'))).toBe(true)
  })
})

describe('/learn binds to the invoking session workspace', () => {
  /**
   * A launch directory and a session workspace: two trees that both look like
   * projects (a `.git` marker pins each skill/memory project root to itself).
   * The launch directory is what `process.cwd()` reports; the workspace is
   * what the session header records.
   */
  async function twoLegs(): Promise<{ launch: string; workspace: string }> {
    // Real paths: `process.chdir` reports the physical path, and the session
    // project key is textual, so a `mkdtemp` symlink path would key differently.
    const launch = realpathSync(await mkdtemp(join(tmpdir(), 'learn-launch-')))
    const workspace = realpathSync(await mkdtemp(join(tmpdir(), 'learn-workspace-')))
    for (const root of [launch, workspace]) mkdirSync(join(root, '.git'), { recursive: true })
    return { launch, workspace }
  }

  /** Claim `name` with a project-level Claude Code skill under `root`. */
  function seedSkill(root: string, name: string): void {
    const dir = join(root, '.claude', 'skills', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: claimed under ${basename(root)}\n---\n\nBody.\n`)
  }

  /** The memory directory `/learn apply` targets for `root`. */
  function memoryDir(root: string): string {
    return join(homeDir, 'memory', 'projects', projectSlug(canonicalMemoryRoot(root)))
  }

  /** Run `fn` with `process.cwd()` pointed at the launch directory. */
  async function atLaunch<T>(launch: string, fn: () => Promise<T>): Promise<T> {
    const previous = process.cwd()
    process.chdir(launch)
    try {
      return await fn()
    } finally {
      process.chdir(previous)
    }
  }

  it('promotes a name claimed in the launch directory but not in the workspace', async () => {
    const { launch, workspace } = await twoLegs()
    seedSkill(launch, 'shared-name')
    // Sessions live under BOTH projects, so the launch directory has findings
    // too: only the claimant leg can differ.
    seedSession(sessionsProjectKey(launch), 's1', findingLines())
    seedSession(sessionsProjectKey(launch), 's2', findingLines())
    seedSession(sessionsProjectKey(workspace), 's1', findingLines())
    seedSession(sessionsProjectKey(workspace), 's2', findingLines())
    const test = await harness(false, { cwd: workspace, skillProvider: true })
    const outcome = await atLaunch(launch, () => runRaw(test, ' promote=shared-name'))
    expect(outcome.kind).toBe('success')
    expect(outcome.text).toContain('Promoted finding')
    expect(existsSync(join(homeDir, 'learned-skills', 'shared-name', 'SKILL.md'))).toBe(true)
    // The memory write landed in the WORKSPACE bucket, not the launch one.
    expect(existsSync(join(memoryDir(workspace), 'session-learnings.md'))).toBe(true)
    expect(existsSync(memoryDir(launch))).toBe(false)
  })

  it('refuses when the workspace — not the launch directory — claims the name (mirrored case)', async () => {
    const { launch, workspace } = await twoLegs()
    seedSkill(workspace, 'shared-name')
    seedSession(sessionsProjectKey(workspace), 's1', findingLines())
    seedSession(sessionsProjectKey(workspace), 's2', findingLines())
    const test = await harness(false, { cwd: workspace, skillProvider: true })
    const outcome = await atLaunch(launch, () => runRaw(test, ' promote=shared-name'))
    expect(outcome.kind).toBe('error')
    expect(outcome.text).toContain('claim stage')
    // The claimant is the WORKSPACE's project skill, not anything in the launch directory.
    expect(outcome.text).toContain('source project-dsh')
    expect(existsSync(join(homeDir, 'learned-skills'))).toBe(false)
  })

  it('selects history and writes memory for the invoking session workspace', async () => {
    const { launch, workspace } = await twoLegs()
    // Only the workspace has findings: a process.cwd()-bound command sees none.
    seedSession(sessionsProjectKey(workspace), 's1', findingLines())
    seedSession(sessionsProjectKey(workspace), 's2', findingLines())
    const test = await harness(false, { cwd: workspace })
    const text = await atLaunch(launch, () => run(test, ' apply'))
    expect(text).toContain('Wrote 1 learning(s)')
    expect(text).toContain(join(memoryDir(workspace), 'session-learnings.md'))
    expect(existsSync(memoryDir(launch))).toBe(false)
  })
})

describe('settings integration (cc-learn)', () => {
  it('respects enabled=false with a notice and no write', async () => {
    seedSession(PROJECT, 's1', findingLines())
    seedSession(PROJECT, 's2', findingLines())
    const test = await harness(true)
    await test.ctx.settings.update(LEARN_SETTINGS_NAMESPACE, { enabled: false })
    const text = await run(test, ' apply')
    expect(text).toContain('disabled')
    expect(existsSync(join(homeDir, 'memory'))).toBe(false)
  })
  it('applies min-occurrences from settings (3 hides 2-occurrence findings, 1 shows 1)', async () => {
    seedSession(PROJECT, 's1', findingLines())
    seedSession(PROJECT, 's2', findingLines())
    const test = await harness(true)
    await test.ctx.settings.update(LEARN_SETTINGS_NAMESPACE, { 'min-occurrences': 5 })
    expect(await run(test, ' apply')).toContain('no findings')
    await test.ctx.settings.update(LEARN_SETTINGS_NAMESPACE, { 'min-occurrences': 1 })
    expect(await run(test, ' apply')).toContain('Wrote 1 learning(s)')
  })
})

describe('block renderer', () => {
  const result: ForensicsResult = {
    findings: [{
      kind: 'path-correlation',
      title: 'prefer /b/ over /a for config.json',
      detail: 'read /b/config.json instead',
      occurrences: 3,
      evidence: ['session:s1#turn=2'],
    }],
    stats: { sessionsScanned: 2, linesParsed: 10, corruptLinesSkipped: 0, truncatedTails: 0, sessionsNoStream: 0, sessionsUnreadable: 0, sessionsByPolicyNever: 0 },
  }
  it('is deterministic and keeps the description stable (no count/date churn)', async () => {
    const one = renderBlock(result, '2026-09-10')
    expect(one).toBe(renderBlock(result, '2026-09-10'))
    expect(one).toContain('_Last run: 2026-09-10 — 2 session(s) scanned._')
    expect(one).toContain('- **prefer /b/ over /a for config.json** (3 occurrences)')
    const { LEARNING_DESCRIPTION } = await import('@dsh-cc/command-learn')
    expect(LEARNING_DESCRIPTION).not.toMatch(/\d/)
  })
  it('resolves options with CLI override winning over settings', () => {
    expect(resolveOptions(undefined, parseLearn(''))).toEqual({ days: 14, minOccurrences: 2 })
    expect(resolveOptions({ days: 7 }, parseLearn(''))).toEqual({ days: 7, minOccurrences: 2 })
    expect(resolveOptions({ days: 7, 'min-occurrences': 3 }, parseLearn('days=30')))
      .toEqual({ days: 30, minOccurrences: 3 })
  })
})
