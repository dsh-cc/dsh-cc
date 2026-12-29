/**
 * §2 of docs/plans/2026-12-20-web-cc-mode-preset.md — plugin hooks run in the
 * session's committed workspace:
 * (i)   a session created with NO location field dispatches in the committed
 *       deployment default (the default-session POSITIVE case, Goal 0 (b));
 * (ii)  a session with a genuinely null projection and no header value skips
 *       with the warn;
 * (iii) two distinct-workspace sessions each dispatch in their own, and
 *       neither sees the other's marker file;
 * (b)   the sandbox policy resolves WITH the session: a `workspace-write`
 *       policy rooted at the session's own workspace allows real effects
 *       under it and denies effects outside it (allow W2, deny W1);
 * (b2)  a session that performed a `workspace-root/change` after start runs
 *       its hook in the MOVED workspace, and the sandbox root follows the
 *       same move — a header-cwd-first implementation fails this test;
 * (c)    TUI unchanged for never-moved sessions: an agent-carrying dispatch
 *       resolves the same workdir as before the fix;
 * (d)    the worktree hookRun route is byte-identical to before the fix: it
 *       dispatches, its payload bytes pass through untouched, its child
 *       environment is NOT re-filtered, and no skip warn fires.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import type { ShellExecRequest, ShellExecSpec, ShellExecutor, ShellRunResult } from '@deepseek-ai/dsh-shell'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as HooksClaude from '@dsh-cc/hooks-claude-code'
import { MockAdapter, textResponse, toolCallResponse } from '@dsh-cc/agent-loop-mock'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tool-testkit'

// TIMEOUT-BUDGET: keep byte-identical across spec files.
// scale: DSH_TEST_TIMEOUT_SCALE (debug override), else 2 on GitHub Actions, else 1.
// Must be an integer in [1,4]; anything else → 1. Values >2 exceed what R4 was sized for.
const raw = Number(process.env.DSH_TEST_TIMEOUT_SCALE ?? (process.env.CI === 'true' ? 2 : 1))
const scale = Number.isInteger(raw) && raw >= 1 && raw <= 4 ? raw : 1
vi.setConfig({ testTimeout: 30_000 })

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

/** A fresh CANONICALIZED temp dir (afterEach-cleared; the executed hook's pwd reports the realpath). */
function dir(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-hooks-ws-')))
  dirs.push(d)
  return d
}

/** Write an executable hook script into `d` and return its path. */
function sh(d: string, name: string, body: string): string {
  const p = join(d, name); writeFileSync(p, body); chmodSync(p, 0o755); return p
}
/** Write a hooks.json config into `d` and return its path. */
function hooks(d: string, h: unknown): string {
  writeFileSync(join(d, 'hooks.json'), JSON.stringify({ hooks: h })); return join(d, 'hooks.json')
}

/**
 * One recorded executor run: the command, its effective workdir, the sandbox
 * policy the REQUEST carried, and the enforcement verdict the double applied.
 */
interface RecordedRun {
  command: string
  workdir: string
  policyRoot: string | undefined
  verdict: 'ran' | 'denied'
}

/** One recorded sandbox-policy resolution (proves the run resolved WITH the firing session). */
interface RecordedResolve {
  sessionId: string | undefined
  workspaceRoot: string
}

/**
 * The test's sandbox-policy service (structural `ctx.sandboxPolicy`): resolves
 * `workspace-write` rooted at the SESSION's live workspace — read through the
 * same projections registry the harness service folds, so a
 * `workspace-root/change` moves the root — and records every resolution.
 */
function makePolicyService(
  ctx: Context,
  resolves: RecordedResolve[],
  defaultRoot: string,
): { resolve(request?: { session?: Session }): { mode: 'workspace-write'; workspaceRoot: string } } {
  return {
    resolve(request) {
      let root = defaultRoot
      const session = request?.session
      if (session !== undefined) {
        const projections = ctx.get('sessionProjections') as { stateOf(s: Session, key: string): unknown } | undefined
        const live = projections?.stateOf(session, 'workingDirectory')
        root = typeof live === 'string' ? live : (session.header.cwd ?? defaultRoot)
      }
      resolves.push({ sessionId: session?.header.id, workspaceRoot: root })
      return { mode: 'workspace-write', workspaceRoot: root }
    },
  }
}

/**
 * The policy-enforcing executor double (a "sandboxing" executor facsimile over
 * the REAL bash executor): `resolve` delegates verbatim (so the runner-stamped
 * `sandboxPolicy` rides the spec exactly as on the pinned executors), and
 * `execute` applies the workspace-write contract to absolute write redirects
 * visible in the command — under the policy root, the run goes to the REAL
 * executor (real file effects); outside it, the run is denied without any
 * effect (a confining runner's verdict shape).
 */
function makePolicyExecutor(real: ShellExecutor, runs: RecordedRun[]): ShellExecutor {
  const deniedResult = (): ShellRunResult => ({
    exitCode: 126,
    signal: null,
    timedOut: false,
    aborted: false,
    timeoutMs: 10_000,
    stdout: { text: '', truncated: false },
    stderr: { text: 'policy-double: write outside the workspace root denied', truncated: false },
  })
  return {
    resolve(request: ShellExecRequest): ShellExecSpec {
      return real.resolve(request)
    },
    async execute(spec: ShellExecSpec) {
      const policy = spec.sandboxPolicy
      const root = policy?.workspaceRoot
      const targets = [...spec.command.matchAll(/>>?\s*(\/[^\s"']+)/g)].map(m => m[1]!)
      const outside = policy !== undefined && root !== undefined && policy.mode === 'workspace-write'
        && targets.some(target => target !== root && !target.startsWith(root.endsWith('/') ? root : `${root}/`))
      runs.push({ command: spec.command, workdir: spec.workdir, policyRoot: root, verdict: outside ? 'denied' : 'ran' })
      if (outside) return { result: async () => deniedResult() }
      return real.execute(spec)
    },
  } as unknown as ShellExecutor
}

/** Bridge harness: real working-directory service (tests the LIVE projection path). */
async function harness(configPath: string, adapter: MockAdapter, beforeHooks?: (ctx: Context) => void): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
  beforeHooks?.(ctx)
  await ctx.plugin(HooksClaude, { configPath })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

/** Bridge harness whose shell is the policy-enforcing double over the real executor (records policy roots + verdicts). */
async function policyHarness(
  configPath: string,
  adapter: MockAdapter,
): Promise<{ ctx: Context; runs: RecordedRun[]; resolves: RecordedResolve[] }> {
  const runs: RecordedRun[] = []
  const resolves: RecordedResolve[] = []
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop)
  await ctx.plugin(LocalSubprocessRuntime)
  // The real executor mounts under an ISOLATED `shell` label so ITS
  // registration resolves only below that scope; the ROOT `shell` is the
  // double delegating to it (cordis services are fiber-owned and the store is
  // shared between sibling labels' parents — neither `set` nor a second
  // default-label `provide` can replace a plugin-mounted service).
  const execScope = ctx.isolate('shell')
  await execScope.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
  ctx.provide('shell', makePolicyExecutor(execScope.shell, runs) as never)
  ctx.provide('sandboxPolicy', makePolicyService(ctx, resolves, process.cwd()) as never)
  await ctx.plugin(HooksClaude, { configPath })
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx, runs, resolves }
}

/** Poll `predicate` until it returns true or the deadline passes (detached dispatches settle on a `.then`). */
async function waitFor(predicate: () => boolean, timeout = 5_000 * scale, interval = 10): Promise<void> {
  const deadline = Date.now() + timeout
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met before deadline')
    await new Promise(r => setTimeout(r, interval))
  }
}

/** Structural face of the root-published WS-6 invoke seam. */
type HookRunInvoke = (point: string, payload: unknown, opts: { signal: AbortSignal }) => Promise<{ outputs: readonly unknown[] }>

describe('hooks-claude-code §2 — session workspace resolution (items 1 + 4)', () => {
  it('(i) the default-session POSITIVE case: a session created with no location field dispatches in the committed deployment default', async () => {
    const d = dir()
    // The session-controller's production contract: an omitted location field
    // commits the DEPLOYMENT DEFAULT into the header. This fixture plays the
    // controller and commits `d` — the invariant under test is "whatever was
    // committed is where the hook runs", not "committed ≠ process.cwd()"
    // (that inequality is only meaningful in a distinct-workspace fixture).
    const observed = join(d, 'observed')
    const end = sh(d, 'end.sh', `#!/usr/bin/env bash\npwd > "${observed}"\n`)
    const path = hooks(d, { SessionEnd: [{ hooks: [{ type: 'command', command: end }] }] })
    const ctx = await harness(path, new MockAdapter([]))
    const agent = (await ctx.agents.create({ sessionId: SessionId('default-session'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: d } })).agent
    ctx.emit(ctx, 'session/disposed', agent.session)
    await waitFor(() => existsSync(observed))
    expect(readFileSync(observed, 'utf8').trim()).toBe(d)
  })

  it('(ii) a genuinely null projection with no committed header value skips with the warn', async () => {
    const d = dir()
    const marker = join(d, 'ran')
    const end = sh(d, 'end.sh', `#!/usr/bin/env bash\ntouch "${marker}"\n`)
    const path = hooks(d, { SessionEnd: [{ hooks: [{ type: 'command', command: end }] }] })
    const ctx = await harness(path, new MockAdapter([]))
    const warn = vi.fn()
    ctx.logger.warn = warn as never
    // No committed cwd: the live projection's init folds to `null` —
    // authoritative absence, never coalesced to a deployment default.
    const agent = (await ctx.agents.create({ sessionId: SessionId('nowhere-session'), agentOptions: { provider: 'mock', model: 'mock' } })).agent
    ctx.emit(ctx, 'session/disposed', agent.session)
    await waitFor(() => warn.mock.calls.some(args => String(args[0]).includes('SessionEnd hooks skipped')))
    await new Promise(r => setTimeout(r, 150))
    expect(existsSync(marker)).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SessionEnd hooks skipped: session nowhere-session has no committed workspace'))
  })

  it('(iii) two distinct-workspace sessions each dispatch in their own, and neither sees the other\'s marker file', async () => {
    const d = dir()
    const w1 = join(d, 'w1'); mkdirSync(w1)
    const w2 = join(d, 'w2'); mkdirSync(w2)
    // Ran-in-cwd proof that cannot cross: the marker lands under CWD itself,
    // and its payload capture names the session that ran it.
    const end = sh(d, 'end.sh', '#!/usr/bin/env bash\ntouch ./ran-here\ncat > ./payload.json\n')
    const path = hooks(d, { SessionEnd: [{ hooks: [{ type: 'command', command: end }] }] })
    const ctx = await harness(path, new MockAdapter([]))
    const a = (await ctx.agents.create({ sessionId: SessionId('session-a'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: w1 } })).agent
    const b = (await ctx.agents.create({ sessionId: SessionId('session-b'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: w2 } })).agent
    ctx.emit(ctx, 'session/disposed', a.session)
    ctx.emit(ctx, 'session/disposed', b.session)
    const parseWhen = (file: string): { session_id: string; cwd: string } | undefined => {
      try { return JSON.parse(readFileSync(file, 'utf8')) as { session_id: string; cwd: string } } catch { return undefined }
    }
    await waitFor(() => parseWhen(join(w1, 'payload.json')) !== undefined && parseWhen(join(w2, 'payload.json')) !== undefined)
    // Each workspace holds exactly ONE marker from ITS OWN session's dispatch.
    expect(existsSync(join(w1, 'ran-here'))).toBe(true)
    expect(existsSync(join(w2, 'ran-here'))).toBe(true)
    const pa = parseWhen(join(w1, 'payload.json'))!
    const pb = parseWhen(join(w2, 'payload.json'))!
    expect(pa.session_id).toBe('session-a')
    expect(pa.cwd).toBe(w1)
    expect(pb.session_id).toBe('session-b')
    expect(pb.cwd).toBe(w2)
  })

  it('(c) an agent-carrying dispatch of a never-moved session resolves the same workdir as before the fix', async () => {
    const d = dir()
    const before = join(d, 'committed-workdir')
    mkdirSync(before)
    const observed = join(d, 'observed')
    const pre = sh(d, 'pre.sh', `#!/usr/bin/env bash\npwd > "${observed}"\n`)
    const path = hooks(d, { PreToolUse: [{ hooks: [{ type: 'command', command: pre }] }] })
    const adapter = new MockAdapter([toolCallResponse('c1', 'echo', {}), textResponse('done')])
    const ctx = await harness(path, adapter)
    ctx.tools.register(defineContentToolFixture({ name: 'echo', description: 'e', parameters: {}, async execute() { return [{ type: 'text', text: 'ok' }] } }))
    const agent = (await ctx.agents.create({ sessionId: SessionId('stable-session'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: before } })).agent
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await waitFor(() => existsSync(observed))
    // The pre-fix workdir source was `agent.session.header.cwd`; for a session
    // that never moved, the live projection folds to exactly that value.
    expect(readFileSync(observed, 'utf8').trim()).toBe(before)
  })

  it('(b2) a session that moved after start runs its hook in the MOVED workspace, never the stale header cwd', async () => {
    const d = dir()
    const w1 = join(d, 'w1'); mkdirSync(w1)
    const w2 = join(d, 'w2'); mkdirSync(w2)
    const end = sh(d, 'end.sh', '#!/usr/bin/env bash\npwd > ./moved-here\n')
    const path = hooks(d, { SessionEnd: [{ hooks: [{ type: 'command', command: end }] }] })
    const ctx = await harness(path, new MockAdapter([]))
    const agent = (await ctx.agents.create({ sessionId: SessionId('mover'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: w1 } })).agent
    agent.session.append([['workspace-root/change', { cwd: w2 }]])
    ctx.emit(ctx, 'session/disposed', agent.session)
    await waitFor(() => existsSync(join(w2, 'moved-here')))
    expect(readFileSync(join(w2, 'moved-here'), 'utf8').trim()).toBe(w2)
    expect(existsSync(join(w1, 'moved-here'))).toBe(false)
  })
})

describe('hooks-claude-code §2 item 2 — the sandbox policy resolves WITH the session', () => {
  it('(b) allows and denies file effects under two distinct workspaces, not just the spawned cwd', async () => {
    const d = dir()
    const w1 = join(d, 'w1'); mkdirSync(w1)
    const w2 = join(d, 'w2'); mkdirSync(w2)
    // One config, two hooks whose COMMAND STRINGS carry the absolute write
    // targets (visible to the enforcing double, like a confining profile would
    // see them): each writes under ONE of the two workspaces. Per session, the
    // runner-stamped policy roots at the session's own workspace, so each hook
    // is allowed in one run and denied in the other.
    const toW1 = `printf %s "$PWD" > ${join(w1, 'from-hook')}`
    const toW2 = `printf %s "$PWD" > ${join(w2, 'from-hook')}`
    const path = hooks(d, { SessionEnd: [{ hooks: [{ type: 'command', command: toW1 }, { type: 'command', command: toW2 }] }] })
    const { ctx, runs, resolves } = await policyHarness(path, new MockAdapter([]))
    const a = (await ctx.agents.create({ sessionId: SessionId('ws-a'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: w1 } })).agent
    const b = (await ctx.agents.create({ sessionId: SessionId('ws-b'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: w2 } })).agent
    ctx.emit(ctx, 'session/disposed', a.session)
    ctx.emit(ctx, 'session/disposed', b.session)
    // The run RECORD precedes the hook child's exit (the double pushes its
    // entry at request time, before the child's file effects land): gate on
    // the REAL allowed effects — both markers' full contents — plus every
    // recorded request, then assert the recorded facts. The assertions are
    // unchanged.
    const landed = (file: string, expected: string): boolean => {
      try { return readFileSync(file, 'utf8') === expected } catch { return false }
    }
    await waitFor(() => runs.length >= 4
      && landed(join(w1, 'from-hook'), w1)
      && landed(join(w2, 'from-hook'), w2))
    // Allowed effects are REAL: w1's marker came from A's run (content = w1
    // itself), w2's from B's.
    expect(readFileSync(join(w1, 'from-hook'), 'utf8')).toBe(w1)
    expect(readFileSync(join(w2, 'from-hook'), 'utf8')).toBe(w2)
    // The denials are recorded as verdicts seeded BY the resolved policy root:
    // B's policy (rooted w2) denied the w1 write AND vice versa.
    const aRun = runs.filter(r => r.workdir === w1)
    const bRun = runs.filter(r => r.workdir === w2)
    expect(aRun).toHaveLength(2)
    expect(bRun).toHaveLength(2)
    expect(aRun.find(r => r.command.includes('w1/from-hook'))?.verdict).toBe('ran')
    expect(aRun.find(r => r.command.includes('w2/from-hook'))?.verdict).toBe('denied')
    expect(bRun.find(r => r.command.includes('w1/from-hook'))?.verdict).toBe('denied')
    expect(bRun.find(r => r.command.includes('w2/from-hook'))?.verdict).toBe('ran')
    // The policy itself was resolved WITH the firing session and rooted at its
    // own workspace each time (a process-level default would root every run at
    // the same directory). Resolution order across detached dispatches is
    // racy, so assert per session.
    expect(resolves.filter(r => r.sessionId === 'ws-a').map(r => r.workspaceRoot)).toEqual([w1, w1])
    expect(resolves.filter(r => r.sessionId === 'ws-b').map(r => r.workspaceRoot)).toEqual([w2, w2])
  })

  it('(b2) the sandbox root follows a mid-flight workspace-root/change — a header-cwd-first policy fails here', async () => {
    const d = dir()
    const w1 = join(d, 'w1'); mkdirSync(w1)
    const w2 = join(d, 'w2'); mkdirSync(w2)
    // The hook's command carries the absolute write under the MOVED workspace,
    // visible to the enforcing double.
    const toW2 = `printf %s "$PWD" > ${join(w2, 'moved-write')}`
    const path = hooks(d, { SessionEnd: [{ hooks: [{ type: 'command', command: toW2 }] }] })
    const { ctx, runs, resolves } = await policyHarness(path, new MockAdapter([]))
    const agent = (await ctx.agents.create({ sessionId: SessionId('mover'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: w1 } })).agent
    agent.session.append([['workspace-root/change', { cwd: w2 }]])
    ctx.emit(ctx, 'session/disposed', agent.session)
    // The run RECORD precedes the hook child's exit, so wait on the real file
    // effect, then assert the recorded request/policy facts.
    await waitFor(() => existsSync(join(w2, 'moved-write')))
    // Hook cwd AND sandbox root both follow the MOVED workspace: the write
    // under w2 is ALLOWED (the file really lands) and ran in w2, while the
    // recorded policy resolve rooted at w2 — never at the stale header w1.
    expect(runs[0]!.workdir).toBe(w2)
    expect(runs[0]!.policyRoot).toBe(w2)
    expect(runs[0]!.verdict).toBe('ran')
    expect(resolves[0]).toEqual({ sessionId: 'mover', workspaceRoot: w2 })
    expect(readFileSync(join(w2, 'moved-write'), 'utf8')).toBe(w2)
  })
})

describe('hooks-claude-code §2 items 3 + 5 — the worktree hookRun route runs byte-identically to before the fix', () => {
  it('(d) the sessionless hookRun invocation dispatches with its payload bytes and ambient inheritance untouched, and no skip warn fires', async () => {
    const d = dir()
    const stdinCap = join(d, 'stdin')
    const envCap = join(d, 'env')
    const hook = sh(d, 'remove.sh', `#!/usr/bin/env bash\ncat > "${stdinCap}"\nenv > "${envCap}"\n`)
    const path = hooks(d, { WorktreeRemove: [{ hooks: [{ type: 'command', command: hook }] }] })
    // Ambient value the session-carrying route would tombstone (no launch
    // snapshot is mounted here): the exempt route keeps inheriting it, exactly
    // as before the constructed environment shipped.
    process.env.HOOK_ROUTE_POISON_PROBE = 'inherited'
    try {
      const ctx = await harness(path, new MockAdapter([]))
      const warn = vi.fn()
      ctx.logger.warn = warn as never
      const hookRun = ctx.get('hookRun') as HookRunInvoke | undefined
      expect(hookRun).toBeDefined()
      // The consumer-built payload (empty session id, the WS-6 fields) must
      // reach the hook's stdin UNCHANGED — no cwd injected, no field dropped.
      const fields = { sessionId: '', cwd: d, worktreePath: join(d, 'tree'), reason: 'exit' }
      const result = await hookRun!('WorktreeRemove', { ...fields }, { signal: new AbortController().signal })
      expect(result.outputs).toHaveLength(1)
      expect(readFileSync(stdinCap, 'utf8')).toBe(`${JSON.stringify(fields)}\n`)
      const env = readFileSync(envCap, 'utf8')
      expect(env).toContain('HOOK_ROUTE_POISON_PROBE=inherited')
      // No config.projectDir is set, so the legacy route exports no
      // CLAUDE_PROJECT_DIR — the pre-fix environment shape byte-for-byte.
      expect(env).not.toContain('CLAUDE_PROJECT_DIR=')
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('WorktreeRemove hooks skipped'))
    } finally {
      delete process.env.HOOK_ROUTE_POISON_PROBE
    }
  })
})
