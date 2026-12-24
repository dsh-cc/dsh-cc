/**
 * G-account probe (§4.8, §8 S4): one physical provider-form request through
 * the REAL harness `LlmRuntime` waterfall (outer moa request + inner
 * `moa-forward` forward) ⇒ each §4.8 consumer's counter advances by EXACTLY
 * one (the outer request only; the purpose-gated inner forward is skipped),
 * and the durable token-usage projection advances once (the single usage
 * chunk reaches the outer stream unchanged).
 *
 * The consumers are exercised through their own record-site entry points:
 * - context-crusher: `shouldCountRequest` + `wrapStreamWithCounting` (the
 *   defer counter's exact guard/count path, with the fixture owning the
 *   defer session id);
 * - cache-health: `observeRequest` (its record site);
 * - reasoning-fold: the REAL plugin mounted on the same context (its
 *   `llm/stream` listener + ledger append);
 * - input-ledger: `createObservers(...).request` (its observer record site).
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { shouldCountRequest, wrapStreamWithCounting } from '../../../context/context-crusher/src/defer/counter.ts'
import { observeRequest } from '../../../observability/cache-health/src/index.ts'
import { PrefixTracker } from '../../../observability/cache-health/src/tracker.ts'
import { createObservers } from '../../../observability/input-ledger/src/observe.ts'
import { DEFAULT_INPUT_LEDGER_SETTINGS } from '../../../observability/input-ledger/src/settings.ts'
import * as reasoningFold from '../../../llm-tuning/reasoning-fold/src/index.ts'
import { bootProviderForm, type BootRig } from './provider-boot-rig.ts'

const rigs: BootRig[] = []
const dirs: string[] = []
afterEach(() => {
  for (const rig of rigs.splice(0)) rig.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('G-account: one physical request ⇒ each §4.8 consumer +1 exactly', () => {
  it('crusher defer counter, cache-health, reasoning-fold and input-ledger each record the outer request once; inner moa-forward skipped', async () => {
    const rig = await bootProviderForm({ classify: () => ({ tier: 1 }) })
    rigs.push(rig)
    const home = mkdtempSync(join(tmpdir(), 'moa-account-home-'))
    dirs.push(home)
    ;(rig.ctx as unknown as { dshHomePath: (...segments: string[]) => string }).dshHomePath =
      (...segments: string[]) => join(home, ...segments)

    // The fixture owns the defer state's session id (crusher's `table.sessionIds()`).
    const ownedSessions = new Set(['sess-account'])
    let crusherCount = 0
    const cacheRows: { projectKey: string; sessionId: string; row: unknown }[] = []
    const inputRows: { type?: unknown }[] = []
    const observedPurposes: (string | undefined)[] = []

    const sessionStub = {
      id: 'sess-account',
      header: { cwd: '/tmp/moa-account-project' },
      snapshotEvents: () => [] as unknown[],
    }
    const cacheTracker = new PrefixTracker()
    const inputObservers = createObservers({
      readSettings: () => DEFAULT_INPUT_LEDGER_SETTINGS,
      emit: (row) => { inputRows.push(row as { type?: unknown }) },
      debug: () => undefined,
      gen: 'probe-gen',
    })

    // Agent attribution for the input-ledger request row (pre-step observer).
    await inputObservers.preStep(
      {
        agent: { session: { id: 'sess-account', header: { cwd: '/tmp/moa-account-project' } } },
        turn: 1,
        step: 1,
        messages: [],
      },
      async () => undefined,
    )

    // Consumer listeners registered the way their plugins register them
    // (global + prepend on the llm/stream waterfall).
    rig.ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<never>) => {
      observedPurposes.push(options.purpose as string | undefined)
      return wrapStreamWithCounting(options, next() as never, (opts) => {
        if (shouldCountRequest(opts, ownedSessions)) crusherCount += 1
      }) as never
    }, { global: true, prepend: true })
    rig.ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<never>) => {
      observeRequest({
        sessions: { get: () => sessionStub },
        ledger: {
          append: (projectKey: string, sessionId: string, row: unknown) => {
            cacheRows.push({ projectKey, sessionId, row })
          },
        } as never,
        tracker: cacheTracker,
        warn: () => undefined,
      } as never, options)
      return next() as never
    }, { global: true, prepend: true })
    rig.ctx.on('llm/stream', (options: GenerateOptions, next: () => AsyncIterable<never>) => {
      return inputObservers.request(options as never, next as never) as never
    }, { global: true, prepend: true })

    // reasoning-fold: the real plugin mounted on this same context.
    rig.ctx.provide('settings', { register: () => ({ get: () => ({ probe: true }) }) } as never)
    reasoningFold.apply(rig.ctx)

    const probe = rig.agent('sess-account')
    const opening = createUserMessage({ content: [{ type: 'text', text: 'account me' }], source: { kind: 'user' } })
    await rig.moa.noteClaimed(probe.agent, opening, 1)

    const chunks = await rig.run('sess-account', { messages: [opening] })

    // The waterfall saw exactly two requests: the outer (purposeless) moa
    // request and the inner moa-forward.
    expect(observedPurposes).toEqual([undefined, 'moa-forward'])
    expect(rig.tier.requests).toHaveLength(1)

    // Each consumer counter advanced EXACTLY once.
    expect(crusherCount).toBe(1)
    expect(cacheRows).toHaveLength(1)
    expect(cacheRows[0]?.sessionId).toBe('sess-account')
    expect((cacheRows[0]?.row as { provider?: string }).provider).toBe('moa')
    expect(inputRows.filter((row) => row.type === 'request')).toHaveLength(1)
    const reasoningFile = join(home, 'reasoning-fold', 'sess-account.jsonl')
    await new Promise((resolve) => setTimeout(resolve, 30))
    const foldRows = readFileSync(reasoningFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { provider?: string; purpose?: unknown })
    expect(foldRows).toHaveLength(1)
    expect(foldRows[0]).toMatchObject({ provider: 'moa', model: 'moa', purpose: null })

    // Durable token-usage projection: the ONE usage chunk reaches the outer
    // stream unchanged (the inner forward does not duplicate it).
    const usage = chunks.filter((chunk) => chunk.type === 'usage')
    expect(usage).toHaveLength(1)
    expect(usage[0]).toMatchObject({ usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14 } })
  })
})
