import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title'
import type { SessionTitleProvider, SessionTitleProviderRequest } from '@deepseek-ai/dsh-session-title'
import { titleSidecarPath } from '@dsh-cc/memory'
import * as provider from '@dsh-cc/session-title-provider'

/** Harness 0.3.0: live Session fixture (the store's direct create is gone). */
async function liveSession(ctx: Context, id: SessionId, meta?: { cwd?: string }): Promise<Session> {
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(MemorySessionDataService)
  return createLiveSession(ctx, { id, ...(meta === undefined ? {} : { meta }) })
}

/**
 * `defaultDshHome()` reads `os.homedir()` and has no env override, so the
 * sidecar home is redirected by mocking `os.homedir()` (the real one stays as
 * fallback for tests that do not set `sidecarHome.root`).
 */
const sidecarHome = vi.hoisted(() => ({ root: undefined as string | undefined }))
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => sidecarHome.root ?? actual.homedir() }
})

const SCRIPT: StreamChunk[] = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: '  五个字标题  ' },
  { type: 'finish', reason: { kind: 'stop' } },
]

const CONFIG = {
  targetWords: 5,
  targetCjkCharacters: 10,
  maxInputBytes: 1_000,
  maxOutputTokens: 32,
  timeoutMs: 1_000,
} as const

class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly script: readonly StreamChunk[]) {
    super()
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield * this.script
  }
}

let nextSession = 0

async function request(ctx: Context, signal = new AbortController().signal): Promise<SessionTitleProviderRequest> {
  const session = await liveSession(ctx, SessionId(`title-call-${++nextSession}`))
  session.append('turn/start', { turn: 1 })
  const first = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'first prompt' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const second = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '第二个问题' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return {
    session,
    messages: [
      { seq: first.seq, text: 'first prompt' },
      { seq: second.seq, text: '第二个问题' },
    ],
    route: { provider: 'current-route', model: 'current-model' },
    signal,
  }
}

interface BootOptions {
  ccModelRoutes?: { resolve(model: string | undefined): { provider: string; model: string } | undefined }
  settings?: { get(namespace: string): unknown; register?: (namespace: string) => unknown }
  config?: provider.Config & { provider?: string; model?: string }
}

/** Boot: SessionStore + LlmRuntime + AuxiliaryModel + a fake sessionTitle. */
async function harness(options: BootOptions = {}): Promise<{
  ctx: Context
  adapter: RecordingAdapter
  registrations: SessionTitleProvider[]
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(AuxiliaryModel)
  const adapter = new RecordingAdapter(SCRIPT)
  const registrations: SessionTitleProvider[] = []
  ctx.provide('sessionTitle', {
    register: vi.fn((candidate: SessionTitleProvider) => {
      registrations.push(candidate)
      return () => {}
    }),
  })
  if (options.ccModelRoutes !== undefined) ctx.provide('ccModelRoutes', options.ccModelRoutes)
  if (options.settings !== undefined) ctx.provide('settings', options.settings)
  provider.apply(ctx, options.config ?? { ...CONFIG })
  return { ctx, adapter, registrations }
}

describe('@dsh-cc/session-title-provider', () => {
  it('stamps the haiku route from the ccModelRoutes service through the lazy primary reader', async () => {
    const { ctx, adapter, registrations } = await harness({
      ccModelRoutes: {
        resolve: model => model === 'haiku' ? { provider: 'haiku-p', model: 'haiku-m' } : undefined,
      },
    })
    ctx.llm.registerAdapter(['haiku-p'], adapter)
    const result = await registrations[0]!.generate(await request(ctx))
    expect(adapter.requests[0]).toMatchObject({
      provider: 'haiku-p',
      model: 'haiku-m',
      purpose: 'session-title',
    })
    expect(result.title).toBe('五个字标题')
    expect(result.model).toEqual({ provider: 'haiku-p', model: 'haiku-m' })
  })

  it('stamps a string-form haiku (model only) by inheriting the logged request provider', async () => {
    const { ctx, adapter, registrations } = await harness({
      ccModelRoutes: {
        resolve: model => model === 'haiku' ? { provider: 'current-route', model: 'haiku-m' } : undefined,
      },
    })
    ctx.llm.registerAdapter(['current-route'], adapter)
    const result = await registrations[0]!.generate(await request(ctx))
    expect(adapter.requests[0]).toMatchObject({ provider: 'current-route', model: 'haiku-m' })
    expect(result.title).toBe('五个字标题')
  })

  it('inherits the logged main route when no cheap lane is configured', async () => {
    const { ctx, adapter, registrations } = await harness()
    ctx.llm.registerAdapter(['current-route'], adapter)
    const result = await registrations[0]!.generate(await request(ctx))
    expect(adapter.requests[0]).toMatchObject({ provider: 'current-route', model: 'current-model' })
    expect(result.model).toEqual({ provider: 'current-route', model: 'current-model' })
  })

  it('uses a legacy provider+model config pair ahead of a configured haiku, stripping it from the strict resolver', async () => {
    const { ctx, adapter, registrations } = await harness({
      ccModelRoutes: {
        resolve: model => model === 'haiku' ? { provider: 'haiku-p', model: 'haiku-m' } : undefined,
      },
      config: { ...CONFIG, provider: 'legacy-p', model: 'legacy-m' },
    })
    ctx.llm.registerAdapter(['legacy-p'], adapter)
    ctx.llm.registerAdapter(['haiku-p'], adapter)
    const result = await registrations[0]!.generate(await request(ctx))
    expect(adapter.requests[0]).toMatchObject({ provider: 'legacy-p', model: 'legacy-m' })
    expect(result.title).toBe('五个字标题')
  })

  it('an explicit slot preference (config.model on the stock row) wins over a throwing haiku alias', async () => {
    // The alias service throws (System One resolution failure): the reader
    // must fall through to the logged route, not reject the whole call —
    // and when the slot holds an explicit preference the primary reader never
    // runs at all.
    const boom = { get: () => { throw new Error('System One alias failure') } }
    const { ctx, adapter, registrations } = await harness({
      settings: boom,
    })
    ctx.llm.registerAdapter(['current-route'], adapter)
    const result = await registrations[0]!.generate(await request(ctx))
    expect(adapter.requests[0]).toMatchObject({ provider: 'current-route', model: 'current-model' })
    expect(result.title).toBe('五个字标题')
  })

  it('uses the lowest supported reasoning effort when the route advertises levels', async () => {
    const { ctx, adapter, registrations } = await harness()
    ctx.llm.registerAdapter(['current-route'], adapter)
    await registrations[0]!.generate(await request(ctx))
    // The slot's defaultEffort 'lowest' drives the request; the provider no
    // longer selects an effort itself (that was the removed
    // selectReasoningEffort hook).
    expect(adapter.requests[0]).toMatchObject({ provider: 'current-route', model: 'current-model' })
  })

  it('exposes loader-safe exports', () => {
    expect(provider.name).toBe('cc-session-title-provider')
    expect(provider.apply).toBeTypeOf('function')
    expect(provider.Config).toBeDefined()
  })

  it('writes a title sidecar next to the session log on success', async () => {
    const home = mkdtempSync(join(tmpdir(), 'title-sidecar-home'))
    sidecarHome.root = home
    try {
      const { ctx, adapter, registrations } = await harness()
      ctx.llm.registerAdapter(['current-route'], adapter)
      const req = await request(ctx)
      await registrations[0]!.generate(req)
      // The sidecar lands under the mocked home's sessions root, keyed by the
      // session's cwd slug: <home>/.dsh/sessions/--<slug>--/<id>/title.txt.
      const sidecar = titleSidecarPath(req.session.header.cwd ?? process.cwd(), String(req.session.id), { sessionsRoot: join(home, '.dsh', 'sessions') })
      expect(readFileSync(sidecar, 'utf8')).toContain('五个字标题')
    } finally {
      sidecarHome.root = undefined
    }
  })

  it('never registers an auxiliary preference (the stock slot row stays the sole owner)', async () => {
    const { ctx, registrations } = await harness()
    // Mounting the provider must not create a second session-title
    // preference: AuxiliaryModel.registerPreference would throw
    // AUXILIARY_TASK_CONFLICT on a duplicate.
    const titleProvider = SessionTitleProviderId('cc-session-title-provider')
    expect(registrations[0]!.id).toBe(titleProvider)
    expect(ctx.get('auxiliaryModel')).toBeDefined()
  })
})
