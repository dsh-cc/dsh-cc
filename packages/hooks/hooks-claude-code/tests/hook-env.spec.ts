/**
 * §2 items 7+8 of docs/plans/2026-12-20-web-cc-mode-preset.md — the bridge's
 * ambient environment trust boundary:
 * (7) the behavioral env reads (stop/continuation/error caps) resolve through
 *     the SAME provenance-filtered lookup: a launch-`.env` (project-env
 *     provenance) value materialized into the ambient environment CANNOT steer
 *     the loop, while a `user-env`-provenance value can;
 * (8) the executed hook's child environment is CONSTRUCTED from the same
 *    lookup with explicit tombstones: a poisoned launch-`.env` variable does
 *     NOT reach the hook child's observed environment — through BOTH the
 *     normal and the sandboxed execution paths — while `process`/`user-env`
 *     provenance values do, CLAUDE_PROJECT_DIR follows the session workspace,
 *     and credential-shaped variables stay excluded.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ShellExecRequest, ShellExecSpec, ShellExecutor, ShellRunResult } from '@deepseek-ai/dsh-shell'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as HooksClaude from '@dsh-cc/hooks-claude-code'
import { MockAdapter, textResponse } from '@dsh-cc/agent-loop-mock'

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
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-hooks-env-')))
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

/** Poll `predicate` until it returns true or the deadline passes (detached dispatches settle on a `.then`). */
async function waitFor(predicate: () => boolean, timeout = 5_000 * scale, interval = 10): Promise<void> {
  const deadline = Date.now() + timeout
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met before deadline')
    await new Promise(r => setTimeout(r, interval))
  }
}

/**
 * The launch-environment snapshot double (`ctx.launchEnvironment`, structural
 * face of `createLaunchEnvironmentSnapshot`): `getFrom` searches the given
 * layers in the canonical trust order, restricted to the allowed sources —
 * exactly the snapshot contract the bridge's filtered lookup consumes. A name
 * whose ONLY layer is `project-env` (the launch `.env`) is unreachable through
 * `['process', 'user-env']`.
 */
function launchEnvironmentFake(layers: Partial<Record<'process' | 'project-env' | 'user-env', Record<string, string>>>): { getFrom(name: string, sources: readonly string[]): { value: string; source: string } | undefined } {
  return {
    getFrom(name, sources) {
      for (const source of ['process', 'project-env', 'user-env'] as const) {
        if (!sources.includes(source)) continue
        const value = layers[source]?.[name]
        if (value !== undefined) return { value, source }
      }
      return undefined
    },
  }
}

/** Bridge harness: real working-directory service, real bash executor, real bridge; only the model is mocked. */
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

/** The policy-enforcing executor double, mirrored from session-workspace.spec.ts: workspace-write policy rooted at the firing session's live workspace; in-root runs go to the REAL executor. */
function makePolicyService(ctx: Context, defaultRoot: string): { resolve(request?: { session?: Session }): { mode: 'workspace-write'; workspaceRoot: string } } {
  return {
    resolve(request) {
      let root = defaultRoot
      const session = request?.session
      if (session !== undefined) {
        const projections = ctx.get('sessionProjections') as { stateOf(s: Session, key: string): unknown } | undefined
        const live = projections?.stateOf(session, 'workingDirectory')
        root = typeof live === 'string' ? live : (session.header.cwd ?? defaultRoot)
      }
      return { mode: 'workspace-write', workspaceRoot: root }
    },
  }
}
function makePolicyExecutor(real: ShellExecutor): ShellExecutor {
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
      if (outside) return { result: async () => deniedResult() }
      return real.execute(spec)
    },
  } as unknown as ShellExecutor
}

/** Bridge harness whose shell is the policy-enforcing double over the real executor, with the sandbox-policy home mounted. */
async function policyHarness(configPath: string, adapter: MockAdapter, beforeHooks?: (ctx: Context) => void): Promise<Context> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop)
  await ctx.plugin(LocalSubprocessRuntime)
  const execScope = ctx.isolate('shell')
  await execScope.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
  ctx.provide('shell', makePolicyExecutor(execScope.shell) as never)
  ctx.provide('sandboxPolicy', makePolicyService(ctx, process.cwd()) as never)
  beforeHooks?.(ctx)
  await ctx.plugin(HooksClaude, { configPath })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

/**
 * The constructed-environment fixture, shared by both execution paths: the
 * AMBIENT environment holds all four names (what the launcher's
 * materialization left behind), while the launch snapshot remembers their
 * TRUE provenance — the poison came from the project `.env`, the ingredients
 * from `process`/`user-env`, and the credential is credential-shaped wherever
 * it came from. Returns the env file's parsed map when settled.
 */
async function runConstructedEnvDispatch(mount: (configPath: string, adapter: MockAdapter, beforeHooks?: (ctx: Context) => void) => Promise<Context>, d: string, cap: string): Promise<string> {
  process.env.LAUNCH_DOTENV_POISON = 'poison-value'
  process.env.TRUSTED_PROCESS_INGREDIENT = 'proc-ingredient'
  process.env.TRUSTED_USER_INGREDIENT = 'user-ingredient'
  process.env.HOOK_ENV_SECRET_TOKEN = 'secret-credential'
  try {
    const path = hooks(d, { SessionEnd: [{ hooks: [{ type: 'command', command: `env > "${cap}" && touch "${cap}.done"` }] }] })
    const ctx = await mount(path, new MockAdapter([]), (ctx) => {
      ctx.provide('launchEnvironment', launchEnvironmentFake({
        process: { PATH: process.env.PATH ?? '', TRUSTED_PROCESS_INGREDIENT: 'proc-ingredient' },
        'user-env': { TRUSTED_USER_INGREDIENT: 'user-ingredient' },
        'project-env': { LAUNCH_DOTENV_POISON: 'poison-value' },
      }) as never)
    })
    const agent = (await ctx.agents.create({ sessionId: SessionId('env-session'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: d } })).agent
    ctx.emit(ctx, 'session/disposed', agent.session)
    // File EXISTENCE is not content readiness (the redirect truncates before
    // the child writes): the `.done` sentinel lands only after `env` exited,
    // so the capture is complete when it fires.
    await waitFor(() => existsSync(`${cap}.done`))
    // The poison fixture precondition, asserted while the ambient still holds
    // it: plain inheritance WOULD have carried the value into the child.
    expect(process.env.LAUNCH_DOTENV_POISON).toBe('poison-value')
    return readFileSync(cap, 'utf8')
  } finally {
    delete process.env.LAUNCH_DOTENV_POISON
    delete process.env.TRUSTED_PROCESS_INGREDIENT
    delete process.env.TRUSTED_USER_INGREDIENT
    delete process.env.HOOK_ENV_SECRET_TOKEN
  }
}

/** The constructed-environment assertions (identical on both paths). */
function expectConstructedChildEnv(env: string, workspace: string): void {
  // The launch-`.env` poison's ambient value is tombstoned: the child observes
  // neither the name nor the value, although the plain parent process has both.
  expect(env).not.toContain('LAUNCH_DOTENV_POISON')
  // Provenance-admitted values ride the constructed record verbatim.
  expect(env).toContain('TRUSTED_PROCESS_INGREDIENT=proc-ingredient')
  expect(env).toContain('TRUSTED_USER_INGREDIENT=user-ingredient')
  // CLAUDE_PROJECT_DIR follows the session workspace (no explicit config).
  expect(env).toContain(`CLAUDE_PROJECT_DIR=${workspace}`)
  // Credential-shaped names stay excluded.
  expect(env).not.toContain('HOOK_ENV_SECRET_TOKEN')
}

describe('hooks-claude-code §2 item 8 — the hook child environment is CONSTRUCTED from the filtered lookup', () => {
  it('normal path: a launch-.env poison never reaches the child; process/user-env values and CLAUDE_PROJECT_DIR do; credentials stay excluded', async () => {
    const d = dir()
    const cap = join(d, 'env')
    const env = await runConstructedEnvDispatch(harness, d, cap)
    expectConstructedChildEnv(env, d)
  })

  it('sandboxed path: the same constructed environment holds under the policy-enforcing executor', async () => {
    const d = dir()
    const cap = join(d, 'env')
    const env = await runConstructedEnvDispatch(policyHarness, d, cap)
    expectConstructedChildEnv(env, d)
  })
})

/** A Stop hook that blocks every run, recording each payload's stop_hook_active into `flags` (safety-loop idiom). */
function alwaysBlockStop(d: string): { flags: string; command: string } {
  const flags = join(d, 'flags')
  const command = sh(d, 'stop.sh', `#!/usr/bin/env bash
payload=$(cat)
echo "$payload" | grep -o '"stop_hook_active":[a-z]*' >> "${flags}"
echo "block" >&2
exit 2
`)
  return { flags, command }
}

/** The stop_hook_active values recorded by {@link alwaysBlockStop}, in run order. */
function stopHookFlags(flags: string): boolean[] {
  return existsSync(flags)
    ? readFileSync(flags, 'utf8').split('\n').filter(Boolean).map(line => line.endsWith('true'))
    : []
}

describe('hooks-claude-code §2 item 7 — behavioral env reads resolve through the filtered lookup (poison regression)', () => {
  it('a launch-.env-provenance stop cap CANNOT steer the loop even when its value sits in the ambient environment', async () => {
    const d = dir()
    const { flags, command } = alwaysBlockStop(d)
    // The poison: ambient carries '1' (the launcher materialized the project
    // .env), and the snapshot remembers its project-env provenance. A raw
    // process.env read would cap the chain at 1 block (2 model requests); the
    // filtered lookup excludes it, so the reference cap of 8 applies.
    process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP = '1'
    try {
      const path = hooks(d, { Stop: [{ hooks: [{ type: 'command', command }] }] })
      const adapter = new MockAdapter(Array.from({ length: 12 }, (_, i) => textResponse(`r${i}`)))
      const ctx = await harness(path, adapter, (ctx) => {
        ctx.provide('launchEnvironment', launchEnvironmentFake({
          process: { PATH: process.env.PATH ?? '' },
          'project-env': { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: '1' },
        }) as never)
      })
      const agent = (await ctx.agents.create({ sessionId: SessionId('poison-cap'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: d } })).agent
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      // Reference cap behavior: 8 steered continuations, then the override.
      expect(adapter.requests).toHaveLength(9)
      expect(stopHookFlags(flags)).toEqual([false, true, true, true, true, true, true, true, true])
    } finally {
      delete process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP
    }
  })

  it('a user-env-provenance stop cap DOES steer the loop (the filtered lookup admits it)', async () => {
    const d = dir()
    const { flags, command } = alwaysBlockStop(d)
    // Admitted provenance: the cap lives ONLY in the user-env layer (nothing
    // materialized into the ambient). The filtered lookup resolves it and the
    // chain overrides after 2 blocks.
    const path = hooks(d, { Stop: [{ hooks: [{ type: 'command', command }] }] })
    const adapter = new MockAdapter(Array.from({ length: 12 }, (_, i) => textResponse(`r${i}`)))
    const ctx = await harness(path, adapter, (ctx) => {
      ctx.provide('launchEnvironment', launchEnvironmentFake({
        process: { PATH: process.env.PATH ?? '' },
        'user-env': { CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: '2' },
      }) as never)
    })
    const agent = (await ctx.agents.create({ sessionId: SessionId('trusted-cap'), agentOptions: { provider: 'mock', model: 'mock' }, meta: { cwd: d } })).agent
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(3)
    expect(stopHookFlags(flags)).toEqual([false, true, true])
  })
})
