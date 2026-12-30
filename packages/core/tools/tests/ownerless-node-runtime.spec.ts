/**
 * Live-gate (W8/D8, plan 2026-12-27 §D8): the REAL Node PTC runtime — the
 * upstream scoped-repl-mode fixture's two pinned literals (program format
 * and its full instruction text) plus the fork's ownerless schema surface
 * against it. Both Node `disableNodeApi` configurations of the ownerless
 * tail, the function-body verbatim pass-through, and two live `run_code`
 * calls through the same agent + executor proving ownerless per-call
 * isolation (`typeof` the first call's binding is `undefined`).
 *
 * NEVER run under the parallel-file default — the worker spawn is a real
 * subprocess with its own temp paths; use `pool: 'forks'` in vitest if this
 * flaps.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import SessionStore from '@deepseek-ai/dsh-session-store'
import FileSystem from '@deepseek-ai/dsh-fs-local'
import Subprocess from '@deepseek-ai/dsh-subprocess-local'
import Sandbox from '@deepseek-ai/dsh-sandbox-local'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import NodePtcRuntime from '@deepseek-ai/dsh-ptc-runtime-node'

import { ownerlessInstructions } from '../src/run-code-flavor.ts'

const ENABLED_MODULE_SENTENCE = "Use await import(...) for modules; require and module are unavailable. Relative import specifiers resolve from the working directory of this environment's first program, while process.cwd() and relative file paths follow each program's working directory. Direct filesystem access follows the environment's launch-time sandbox policy; process.env starts empty."
const DISABLED_MODULE_SENTENCE = 'Module loading (import, require, and module), WebAssembly, Web/network APIs (including fetch), and Node APIs (including process and Buffer) are unavailable.'
const RETENTION_SENTENCE = 'Variables, functions, and imported modules remain in memory for this Agent across calls.'
const SYNTAX_SENTENCE = 'The program contains TypeScript REPL statements; only erasable syntax is accepted, with no enum or namespaces. Type annotations are advisory.'
const INSPECT_SENTENCE = 'Use inspect(...values) to display output. Do not use console.'
const FRESH_ENV_SENTENCE = 'Each call runs in its own environment; variables, functions, and imports do NOT persist across calls. File and tool effects persist.'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

interface Mounted {
  ctx: Context
  runtime: NodePtcRuntime
  workspaceRoot: string
}

/** Mount the real Node runtime with the four injected services, mirroring the
 * upstream scoped-repl-mode fixture but against a REAL temp workspace. */
async function mountNodeRuntime(config: { disableNodeApi?: boolean } = {}): Promise<Mounted> {
  const ctx = new Context()
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'dsh-cc-ownerless-'))
  dirs.push(workspaceRoot)
  if (!ctx.get('sessions')) await ctx.plugin(SessionStore)
  if (!ctx.get('sessionData')) await ctx.plugin(PersistedSessionDataService)
  if (!ctx.get('sessionProjections')) await ctx.plugin(SessionProjections)
  await ctx.plugin(FileSystem)
  await ctx.plugin(Subprocess)
  await ctx.plugin(Sandbox)
  await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access', workspaceRoot })
  await ctx.plugin(NodePtcRuntime, config)
  const runtime = ctx.ptcRuntime as NodePtcRuntime
  return { ctx, runtime, workspaceRoot }
}

describe('W8 ownerless run_code schema against the real Node runtime', () => {
  it('the dial Node runtime reports scoped-repl with the pinned instruction text (upstream parity anchor)', async () => {
    const { runtime } = await mountNodeRuntime()
    expect(runtime.programFormat).toBe('scoped-repl')
    expect(runtime.retainsState).toBe(true)
    expect(runtime.executionInstructions).toContain(RETENTION_SENTENCE)
    expect(runtime.executionInstructions).toContain(ENABLED_MODULE_SENTENCE)
  }, 30_000)

  it('ownerless tail (module loading enabled): exact provider sentence verbatim, retention sentence gone', async () => {
    const { runtime } = await mountNodeRuntime({ disableNodeApi: false })
    const tail = ownerlessInstructions(runtime)
    expect(tail).toContain(SYNTAX_SENTENCE)
    expect(tail).toContain(ENABLED_MODULE_SENTENCE)
    expect(tail).toContain(INSPECT_SENTENCE)
    expect(tail).toContain(FRESH_ENV_SENTENCE)
    expect(tail).not.toContain(RETENTION_SENTENCE)
    expect(tail).not.toContain(DISABLED_MODULE_SENTENCE)
  }, 30_000)

  it('ownerless tail (disableNodeApi): the disabled sentence verbatim, never the enabled one', async () => {
    const { runtime } = await mountNodeRuntime({ disableNodeApi: true })
    const tail = ownerlessInstructions(runtime)
    expect(tail).toContain(DISABLED_MODULE_SENTENCE)
    expect(tail).not.toContain(ENABLED_MODULE_SENTENCE)
    expect(tail).not.toContain(RETENTION_SENTENCE)
  }, 30_000)

  it('ownerless tail (unrecognized provider copy): drops module guidance instead of paraphrasing', () => {
    const runtime = {
      programFormat: 'scoped-repl',
      executionInstructions: 'provider-specific prose without either literal',
      language: 'typescript',
    } as unknown as NodePtcRuntime
    const tail = ownerlessInstructions(runtime)
    // Module guidance absent: the disabled literal is substituted with nothing
    // (not yet a textual paraphrase).
    expect(tail).not.toContain('Module loading')
    expect(tail).not.toContain('for modules')
    expect(tail).toContain(FRESH_ENV_SENTENCE)
  })

  it('function-body runtimes keep their instructions verbatim (no tail surgery)', () => {
    const runtime = {
      programFormat: 'function-body',
      executionInstructions: 'custom provider instructions with own guidance',
      language: 'typescript',
    } as unknown as NodePtcRuntime
    expect(ownerlessInstructions(runtime)).toBe('custom provider instructions with own guidance')
  })

  it('TWO live ownerless calls through the real runtime: no cross-call binding state', async () => {
    const { runtime } = await mountNodeRuntime()
    const first = await runtime.run(runtime.resolve({
      program: 'const probeUnique123 = 41; inspect(typeof probeUnique123)',
      bindings: [],
      discardCompletion: true,
    }))
    expect(first.error).toBeUndefined()
    expect(first.output.some(block => block.type === 'text' && block.text.includes("'number'") || block.type === 'text' && block.text.includes('number'))).toBe(true)
    const second = await runtime.run(runtime.resolve({
      program: 'inspect(typeof probeUnique123)',
      bindings: [],
      discardCompletion: true,
    }))
    expect(second.error).toBeUndefined()
    expect(second.output.some(block => block.type === 'text' && block.text.includes('undefined'))).toBe(true)
  }, 60_000)
})
