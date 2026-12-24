/**
 * Provider-form judge/escalation integration specs (§4.6, §8 S3): the mode
 * oracle's composite `acceptance.enabled && commonGates && (admissionOracle
 * || providerMarked)`, judge input from the turn RECORD (`claimText` +
 * escalation provenance), retry-origin identity BY MESSAGE ID, and the
 * provider-form ACT order — (0) selection re-check, (1) monotonic
 * `recordRetryUsed` keyed `(sessionId, originSeq)`, (2) provenance followup,
 * (3) NEVER `model.select`. Admission-mode ordering/select parity stays the
 * existing judge spec suite's no-diff gate.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readJsonl } from '@dsh-cc/sidecar-io'
import { captureClaimed, resetRuntimeCore } from '../src/runtime-state.ts'
import {
  appendDurableAnswer,
  appendDurableUser,
  makeProviderJudge,
  makeProviderRig,
  providerEscalationOpening,
  providerUserOpening,
  type ProviderRig,
} from './provider-rig.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  resetRuntimeCore()
})

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 5))
}

/** Claim + publish one provider-form turn and seed its durable events. */
async function publishTurn(
  rig: ProviderRig,
  sessionId: string,
  text: string,
  options: { classifyTier?: number; turn?: number } = {},
): Promise<{ fake: ReturnType<ProviderRig['agent']>; opening: ReturnType<typeof providerUserOpening>; seq: number }> {
  const fake = rig.agent(sessionId)
  const opening = providerUserOpening(text)
  const turn = options.turn ?? 1
  await rig.adapter.noteClaimed(fake.agent, opening, turn)
  await rig.consume(sessionId)
  const seq = appendDurableUser(fake.events, opening)
  appendDurableAnswer(fake.events, turn)
  return { fake, opening, seq }
}

describe('provider-form judge: the §4.6 composite and ACT order', () => {
  it('act reject under provider-form: record input, message-ID origin, monotonic bookkeeping, followup, NEVER select', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const judge = makeProviderJudge(rig)
    const { fake, opening } = await publishTurn(rig, 's1', 'write a debounce function')
    expect(rig.adapter.tierFor('s1', 1)).toBe(1)

    judge.stop(fake.agent, 1)
    await flush()

    expect(judge.acceptStates).toHaveLength(1)
    expect(judge.acceptStates[0]).toContain('write a debounce function')
    expect(fake.followups).toHaveLength(1)
    expect(fake.followups[0]?.source).toMatchObject({
      kind: 'moa-escalation',
      originSeq: 0,
      fromTier: 1,
      toTier: 2,
      form: 'notice',
    })
    // (1) the same monotonic recordRetryUsed, keyed (sessionId, originSeq).
    expect(rig.adapter.pending.bookkeeping('s1')?.stateFor(0)).toEqual({ tierFloor: 2, retriesUsed: 1 })
    // (3) NEVER model.select: the durable selection stays {provider:'moa', model:'moa'}.
    expect(fake.selects).toEqual([])
    expect(fake.agent.model.current()).toEqual({ provider: 'moa', model: 'moa' })
    // The judge wrote no provider route/status row of its own.
    expect(rig.routeRows).toHaveLength(1)
    expect(rig.statusRows).toHaveLength(1)
    expect(rig.serveRows).toHaveLength(1)
    expect(opening.id).toBeDefined()
  })

  it('(0) selection re-check BEFORE any bookkeeping: leaving the moa route vetoes and logs `stale: selection left moa route`', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moa-provider-judge-'))
    dirs.push(dir)
    const rig = makeProviderRig({ classifyTier: 1 })
    const judge = makeProviderJudge(rig, { ledgerDir: dir })
    const { fake } = await publishTurn(rig, 's2', 'write it')
    fake.setProvider('mock')
    judge.stop(fake.agent, 1)
    await flush()
    expect(fake.followups).toHaveLength(0)
    expect(rig.adapter.pending.bookkeeping('s2')?.floorFor(0)).toBeUndefined()
    const rows = await readJsonl<{ type: string; reason?: string; acted?: boolean }>(join(dir, 'acceptance.jsonl'))
    expect(rows).toEqual([
      expect.objectContaining({ type: 'judge', acted: false, reason: 'stale: selection left moa route' }),
    ])
  })

  it('common gates are mode-independent: tool turn, exhausted budget, top rung, unmarked turn all fail', async () => {
    // Tool turn: an executed tool call in the turn.
    const toolRig = makeProviderRig({ classifyTier: 1 })
    const toolJudge = makeProviderJudge(toolRig)
    const tool = await publishTurn(toolRig, 's3', 'edit files')
    tool.fake.events.push({ seq: tool.fake.events.length, type: 'tool/call', data: { turn: 1, name: 'edit', arguments: '{}' } })
    toolJudge.stop(tool.fake.agent, 1)
    await flush()
    expect(toolJudge.acceptStates).toHaveLength(0)

    // Budget exhausted: chainCount(origin) == maxEscalations.
    const budgetRig = makeProviderRig({ classifyTier: 1 })
    const budgetJudge = makeProviderJudge(budgetRig, { maxEscalations: 1 })
    const budget = await publishTurn(budgetRig, 's4', 'try again')
    budgetRig.adapter.pending.bookkeeping('s4')?.recordRetryUsed(0, 1, 2)
    budgetJudge.stop(budget.fake.agent, 1)
    await flush()
    expect(budgetJudge.acceptStates).toHaveLength(0)

    // Top rung: no distinct next rung on the adapter's resolved ladder.
    const topRig = makeProviderRig({ classifyTier: 3 })
    const topJudge = makeProviderJudge(topRig)
    const top = await publishTurn(topRig, 's5', 'plan it')
    topJudge.stop(top.fake.agent, 1)
    await flush()
    expect(topJudge.acceptStates).toHaveLength(0)

    // Unmarked turn: no adapter-bound tier (never published), admission inert.
    const unmarkedRig = makeProviderRig({ classifyTier: 1 })
    const unmarkedJudge = makeProviderJudge(unmarkedRig)
    const unmarked = unmarkedRig.agent('s6')
    const opening = providerUserOpening('never published')
    await unmarkedRig.adapter.noteClaimed(unmarked.agent, opening, 1)
    appendDurableUser(unmarked.events, opening)
    appendDurableAnswer(unmarked.events, 1)
    unmarkedJudge.stop(unmarked.agent, 1)
    await flush()
    expect(unmarkedJudge.acceptStates).toHaveLength(0)
    expect(unmarked.followups).toHaveLength(0)
  })

  it('acceptance.enabled is the act gate: disabled ⇒ no judge call at all', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const judge = makeProviderJudge(rig, { acceptanceEnabled: false })
    const { fake } = await publishTurn(rig, 's7', 'write it')
    judge.stop(fake.agent, 1)
    await flush()
    expect(judge.acceptStates).toHaveLength(0)
    expect(fake.followups).toHaveLength(0)
  })

  it('judge INPUT comes from the turn RECORD, never the shared capture slot', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const judge = makeProviderJudge(rig)
    const { fake } = await publishTurn(rig, 's8', 'the winning claimed request')
    // Poison the admission-mode capture slot for the same session/turn: the
    // provider-form judge must not read it.
    captureClaimed({ session: { id: 's8' } }, providerUserOpening('a losing same-turn sibling'), 1)
    judge.stop(fake.agent, 1)
    await flush()
    expect(judge.acceptStates).toHaveLength(1)
    expect(judge.acceptStates[0]).toContain('the winning claimed request')
    expect(judge.acceptStates[0]).not.toContain('a losing same-turn sibling')
  })

  it('retry-origin identity BY MESSAGE ID: identical text repeated within the turn can never steal the origin', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const judge = makeProviderJudge(rig)
    const { fake, opening } = await publishTurn(rig, 's9', 'same text')
    // A second durable genuine user message with IDENTICAL text but a
    // different id, at a later seq (steered / resubmitted).
    const steered = providerUserOpening('same text')
    appendDurableUser(fake.events, steered)
    judge.stop(fake.agent, 1)
    await flush()
    expect(fake.followups).toHaveLength(1)
    // The origin is the seq of the event whose data.id === claimMessageId.
    expect(fake.followups[0]?.source).toMatchObject({ originSeq: 0 })
    expect(String(opening.id)).not.toBe(String(steered.id))
  })

  it('NO durable match for the claim message id ⇒ escalation-ineligible with a log-once, never a fabricated origin', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const judge = makeProviderJudge(rig)
    const fake = rig.agent('s10')
    const opening = providerUserOpening('no durable id here')
    await rig.adapter.noteClaimed(fake.agent, opening, 1)
    await rig.consume('s10')
    // A same-text durable message with a DIFFERENT id is not the origin.
    appendDurableUser(fake.events, providerUserOpening('no durable id here'))
    appendDurableAnswer(fake.events, 1)
    judge.stop(fake.agent, 1)
    judge.stop(fake.agent, 1)
    await flush()
    expect(judge.acceptStates).toHaveLength(0)
    expect(fake.followups).toHaveLength(0)
    expect(judge.warnings.filter((w) => w.includes('no durable user/message'))).toHaveLength(1)
    expect(rig.adapter.pending.bookkeeping('s10')?.floorFor(0)).toBeUndefined()
  })

  it('escalation-chained retry: the judge reads the chained originSeq and the ORIGINAL request text', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const judge = makeProviderJudge(rig, { maxEscalations: 2 })
    const { fake } = await publishTurn(rig, 's11', 'original request text')
    judge.stop(fake.agent, 1)
    await flush()
    const followup = fake.followups[0]
    expect(followup).toBeDefined()
    // The retry turn's claim: the escalation followup is a genuine claim of
    // turn 2 → floor record → floor publication binds tierFor.
    appendDurableUser(fake.events, followup!)
    await rig.adapter.noteClaimed(fake.agent, followup!, 2)
    await rig.consume('s11')
    appendDurableAnswer(fake.events, 2, 'the retry answer')
    expect(rig.adapter.tierFor('s11', 2)).toBe(2)
    judge.stop(fake.agent, 2)
    await flush()
    expect(fake.followups).toHaveLength(2)
    expect(fake.followups[1]?.source).toMatchObject({ kind: 'moa-escalation', originSeq: 0, fromTier: 2, toTier: 3 })
    expect(judge.acceptStates[1]).toContain('original request text')
    expect(judge.acceptStates[1]).not.toContain('first answer rejected')
    expect(rig.adapter.pending.bookkeeping('s11')?.stateFor(0)).toEqual({ tierFloor: 3, retriesUsed: 2 })
  })

  it('a PUBLISHED raise promotes the effective tier the judge reads (forward-floor pair)', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const judge = makeProviderJudge(rig, { maxEscalations: 2 })
    const { fake } = await publishTurn(rig, 's12', 'hello')
    expect(rig.adapter.tierFor('s12', 1)).toBe(1)
    // A same-turn escalation claim binds {originSeq, floorTier} into the
    // frozen record; the next forward raises to the walk-resolved rung and
    // re-settles tierFor to that same rung.
    const late = providerEscalationOpening('late escalation', 42, 1, 2)
    await rig.adapter.noteClaimed(fake.agent, late, 1)
    await rig.consume('s12')
    expect(rig.adapter.tierFor('s12', 1)).toBe(2)
    judge.stop(fake.agent, 1)
    await flush()
    expect(fake.followups).toHaveLength(1)
    expect(fake.followups[0]?.source).toMatchObject({ originSeq: 42, fromTier: 2, toTier: 3 })
    expect(judge.acceptStates[0]).toContain('hello')
  })

  it('a raised SILENT-RESUME turn stays unmarked: tierFor stays unbound and the judge never acts', async () => {
    const rig = makeProviderRig({
      classifyTier: 1,
      authorities: {
        readRouteRows: async () => ({ status: 'empty' }),
        readStatusRows: async () => ({ status: 'ok', rows: [{ originTurnId: 1, tier: 2 }] }),
      },
    })
    const judge = makeProviderJudge(rig)
    const fake = rig.agent('s13')
    const opening = providerUserOpening('status-only resume')
    await rig.adapter.noteClaimed(fake.agent, opening, 1)
    await rig.consume('s13')
    expect(rig.adapter.tierFor('s13', 1)).toBeUndefined()
    expect(rig.adapter.pending.recordFor('s13', 1)?.disposition).toBe('consumed-silent')
    appendDurableUser(fake.events, opening)
    appendDurableAnswer(fake.events, 1)
    judge.stop(fake.agent, 1)
    await flush()
    expect(judge.acceptStates).toHaveLength(0)
    expect(fake.followups).toHaveLength(0)
  })
})
