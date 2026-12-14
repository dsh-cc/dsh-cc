import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime, {
  CommandDefinitionId,
  type CommandResult,
} from '@deepseek-ai/dsh-commands'
import { builtinCommandName, resolveCommand } from '@deepseek-ai/dsh-commands/builtin'
import {
  CompactionId,
  CompactionEngine,
  ManualCompactionError,
  type CompactionAgentContext,
  type CompactionResult,
  type CompactionTrigger,
  type ManualCompactAgentContext,
} from '@deepseek-ai/dsh-compaction'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as commandCompact from '@dsh-cc/command-compact'
import { setCompactHint, takeCompactHint } from '@dsh-cc/compaction-basic'

const COMPACTION_ID = CompactionId('command-compact-test')

const RESULT: CompactionResult = {
  compactionId: COMPACTION_ID,
  startSeq: 1,
  summarySeq: 2,
  endSeq: 3,
  summary: [{ type: 'text', text: 'summary' }],
  shadowedRange: { start: 1, end: 7 },
  shadowedSeqs: [1, 3, 7],
  shadowedTokenCount: 42,
}

/**
 * Stub engine that records the hint parked on the agent at compactNow entry
 * (proving the command set it BEFORE dispatching) and appends the durable
 * compaction marker trio like the real engine does.
 */
class StubCompactionEngine extends CompactionEngine {
  result: CompactionResult | null = RESULT
  failure: unknown
  operation: (() => Promise<CompactionResult | null>) | undefined
  calls: { agent: ManualCompactAgentContext; signal: AbortSignal }[] = []
  hintsAtCall: (string | undefined)[] = []

  override compactIfNeeded(
    _agent: CompactionAgentContext,
    _trigger: CompactionTrigger,
    _signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    return Promise.resolve(null)
  }

  override compactRegion(): Promise<CompactionResult> {
    return Promise.resolve(RESULT)
  }

  override compactNow(
    agent: ManualCompactAgentContext,
    signal: AbortSignal,
    sourceCommandId?: Parameters<CompactionEngine['compactNow']>[2],
  ): Promise<CompactionResult | null> {
    this.calls.push({ agent, signal })
    const hint = takeCompactHint(agent)
    this.hintsAtCall.push(hint === undefined ? undefined : hint)
    if (this.operation !== undefined) return this.operation()
    return this.failure === undefined
      ? Promise.resolve(this.result === null ? null : this.appendResult(agent, this.result, sourceCommandId))
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- exercise arbitrary backend rejection values.
      : Promise.reject(this.failure)
  }

  private appendResult(
    agent: ManualCompactAgentContext,
    result: CompactionResult,
    sourceCommandId: Parameters<CompactionEngine['compactNow']>[2],
  ): CompactionResult {
    const provenance = {
      compactionId: result.compactionId,
      ...sourceCommandId === undefined ? {} : { sourceCommandId },
    }
    agent.session.append('compaction/start', { ...provenance, turn: null })
    agent.session.append('compaction/summary', {
      ...provenance,
      summary: result.summary,
      shadowedRange: result.shadowedRange,
      shadowedSeqs: result.shadowedSeqs,
      shadowedTokenCount: result.shadowedTokenCount,
      provider: 'command-test',
      model: 'command-test',
    })
    agent.session.append('compaction/end', { ...provenance, turn: null })
    return { ...result, ...provenance }
  }
}

interface Harness {
  readonly ctx: Context
  readonly compact: StubCompactionEngine
  readonly agent: Agent
  readonly plugin: Awaited<ReturnType<Context['plugin']>>
}

async function harness(): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(CommandRuntime)
  const compact = new StubCompactionEngine(ctx)
  const plugin = await ctx.plugin(commandCompact)
  const dataCtx = new Context()
  await dataCtx.plugin(MemorySessionDataService)
  const session = await createUnpublishedSession(dataCtx, { id: SessionId('command-compact') })
  const agent = {
    session,
    status: 'idle',
    options: {},
    reserveTurnAdmission: () => () => undefined,
  } as unknown as Agent
  return { ctx, compact, agent, plugin }
}

async function run(
  test: Harness,
  suffix = '',
  controller = new AbortController(),
): Promise<NonNullable<Awaited<ReturnType<CommandRuntime['execute']>>>> {
  const execution = await test.ctx.commands.execute(test.agent, `/compact${suffix}`, [], controller.signal)
  if (execution === undefined) throw new Error('compact command was not registered')
  return execution
}

describe('@dsh-cc/command-compact registration', () => {
  it('registers one hint-taking command with Loader-safe exports and disposes it', async () => {
    const test = await harness()
    expect(commandCompact.name).toBe('command-compact')
    expect(commandCompact.inject).toEqual(['commands', 'compaction'])
    expect('default' in commandCompact).toBe(false)
    const loader = Object.create(Loader.prototype) as Loader
    expect(loader.unwrapExports(commandCompact)).toBe(commandCompact)
    expect(test.ctx.commands.list(test.agent)).toContainEqual({
      definitionId: CommandDefinitionId('@deepseek-ai/dsh-command-compact'),
      name: 'compact',
      description: 'Compact older conversation history',
      input: { hint: '[instructions]' },
    })

    await test.plugin.dispose()
    expect(test.ctx.commands.find(test.agent, 'compact')).toBeUndefined()
  })

  it('carries the first-party identity so zh aliases and localization resolve', async () => {
    const test = await harness()
    const catalog = test.ctx.commands.list(test.agent)
    const descriptor = catalog.find(entry => entry.name === 'compact')
    // The identity must survive `helpable()` — it copies the descriptor, so a
    // dropped `definitionId` silently disables both paths below.
    expect(builtinCommandName(descriptor!)).toBe('compact')
    // The zh token 压缩 only resolves through the definitionId match.
    expect(resolveCommand('压缩', catalog)?.name).toBe('compact')
    // ...and the English spelling resolves by exact name, not by identity.
    expect(resolveCommand('compact', catalog)?.name).toBe('compact')
  })
})

describe('/compact human command', () => {
  it('reports success with useful accounting and forwards the exact target and signal', async () => {
    const test = await harness()
    const controller = new AbortController()
    const execution = await run(test, '', controller)
    expect(execution.result).toEqual({
      kind: 'success',
      text: 'Compacted 3 history items (~42 tokens).',
      sourceEventSeq: RESULT.summarySeq,
    })
    expect(test.compact.calls).toEqual([{ agent: test.agent, signal: controller.signal }])
    // No hint parked: the finally-block take cleared any remainder.
    expect(takeCompactHint(test.agent)).toBeUndefined()
  })

  it('forwards a non-empty argument as the preservation hint and clears it afterwards', async () => {
    const test = await harness()
    const execution = await run(test, ' keep the migration plan')
    expect(execution.result).toEqual({
      kind: 'success',
      text: 'Compacted 3 history items (~42 tokens).',
      sourceEventSeq: RESULT.summarySeq,
    })
    // The hint was parked BEFORE compactNow ran (the stub read it there).
    expect(test.compact.hintsAtCall).toEqual(['keep the migration plan'])
    // The finally-block take consumed the remainder.
    expect(takeCompactHint(test.agent)).toBeUndefined()
  })

  it('returns a direct no-history result and clears a parked hint even then', async () => {
    const test = await harness()
    test.compact.result = null
    const empty = await run(test, ' keep something')
    expect(empty.result).toEqual({
      kind: 'success',
      text: 'No compactable history yet.',
    })
    expect(test.compact.hintsAtCall).toEqual(['keep something'])
    expect(takeCompactHint(test.agent)).toBeUndefined()
  })

  it.each([
    ['busy', 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.'],
    ['cancelled', 'Compaction cancelled.'],
    ['changed', 'The history selected for compaction changed before it could be replaced. The conversation is unchanged; the attempt is recorded in the session log.'],
    ['summary', 'Compaction could not produce a useful summary. The conversation is unchanged; the attempt is recorded in the session log.'],
    ['commit', 'Compaction did not finish cleanly; some session history may have changed. Inspect the current session state before retrying.'],
    ['persistence', 'Compaction finished, but the session could not be saved.'],
  ] as const)('maps expected %s failures to direct errors', async (code, text) => {
    const test = await harness()
    test.compact.failure = new ManualCompactionError(code, 'backend detail')
    const execution = await run(test)
    expect(execution.result).toEqual({ kind: 'error', text })
  })

  it('clears a parked hint even when the backend throws an unexpected error', async () => {
    const test = await harness()
    const bug = new Error('unexpected backend bug')
    test.compact.failure = bug
    await expect(run(test, ' keep this')).rejects.toBe(bug)
    // The finally-block take ran despite the rejection.
    expect(takeCompactHint(test.agent)).toBeUndefined()
  })

  it('preserves cancellation as a direct error result', async () => {
    const test = await harness()
    const controller = new AbortController()
    const abort = new Error('operator cancelled')
    test.compact.operation = () => {
      controller.abort(abort)
      return Promise.reject(new ManualCompactionError('summary', 'late failure'))
    }
    await expect(run(test, '', controller)).rejects.toBe(abort)
  })

  it('drains an in-flight handler before plugin disposal settles', async () => {
    const test = await harness()
    const controller = new AbortController()
    const abort = new Error('operator cancelled')
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    test.compact.operation = async () => {
      started.resolve(undefined)
      await release.promise
      throw abort
    }

    const execution = run(test, '', controller)
    await started.promise
    controller.abort(abort)
    await expect(execution).rejects.toBe(abort)

    let disposed = false
    const disposal = test.plugin.dispose()
    void disposal.then(() => { disposed = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(test.ctx.commands.find(test.agent, 'compact')).toBeUndefined()
    expect(disposed).toBe(false)

    release.resolve(undefined)
    await disposal
    expect(disposed).toBe(true)
  })
})

describe('hint store interaction', () => {
  it('setCompactHint parks per agent; the command lifecycle consumes it', () => {
    const a = { id: 'a' }
    const b = { id: 'b' }
    setCompactHint(a, 'only a')
    expect(takeCompactHint(b)).toBeUndefined()
    expect(takeCompactHint(a)).toBe('only a')
  })
})

describe('/compact help interception', () => {
  it('answers a trailing help argument with formatted help text', async () => {
    const test = await harness()
    const execution = await test.ctx.commands.execute(test.agent, '/compact help', [], new AbortController().signal)
    expect(execution?.result.kind).toBe('success')
    const text = execution?.result.text ?? ''
    expect(text).toContain('/compact')
    expect(text).toContain('Usage:')
    expect(text).toContain('[instructions]')
  })
})
