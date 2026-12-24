/**
 * Session-keying migration specs (§4.6 session-keying inventory, §8 S3):
 * the singleton stores are keyed `(sessionId, …)` — escalation bookkeeping
 * `(sessionId, originSeq)`, `tierFor(sessionId, turn)` (all readers),
 * `lastClaimedTurn`, capture, pending-admission, the row queue and the arming
 * machine's live fields. Turn numbers restart per session, so two concurrent
 * sessions with the SAME turn numbers (and the same origin seq) must never
 * collide. Plus the grep-pinned READER ENUMERATION (§4.9: provider rows are
 * never treated as user writes; per-session readers select by sessionId).
 */

import { describe, expect, it, afterEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ArmingMachine } from '../src/arming.ts'
import { SessionEscalationBookkeeping } from '../src/state.ts'
import {
  captureClaimed,
  clearMoaRows,
  currentClaimedTurn,
  getCapturedOpening,
  getTurnTier,
  noteClaimedTurn,
  queueMoaRow,
  resetRuntimeCore,
  setTurnTier,
  spliceMoaRows,
  tierFor,
} from '../src/runtime-state.ts'
import {
  appendDurableAnswer,
  appendDurableUser,
  makeProviderJudge,
  makeProviderRig,
  providerUserOpening,
} from './provider-rig.ts'
import { userOpening } from './rig.ts'

afterEach(() => {
  resetRuntimeCore()
})

const agentOf = (sessionId: string): { session: { id: string } } => ({ session: { id: sessionId } })

describe('session-keyed admission stores (§4.6 inventory)', () => {
  it('capture: (sessionId, turn) — same turn numbers in two sessions never overwrite each other', () => {
    resetRuntimeCore()
    const a = userOpening('session A turn 1')
    const b = userOpening('session B turn 1')
    captureClaimed(agentOf('session-a'), a, 1)
    captureClaimed(agentOf('session-b'), b, 1)
    expect(getCapturedOpening('session-a', 1)).toBe(a)
    expect(getCapturedOpening('session-b', 1)).toBe(b)
    expect(getCapturedOpening('session-c', 1)).toBeUndefined()
  })

  it('turnTier / tierFor(sessionId, turn): sticky writes and the judge read are keyed by session', () => {
    resetRuntimeCore()
    setTurnTier('session-a', { turn: 1, tier: 2 })
    setTurnTier('session-b', { turn: 1, tier: 0 })
    expect(getTurnTier('session-a')).toEqual({ turn: 1, tier: 2 })
    expect(getTurnTier('session-b')).toEqual({ turn: 1, tier: 0 })
    expect(tierFor('session-a', 1)).toBe(2)
    expect(tierFor('session-b', 1)).toBe(0)
    expect(tierFor('session-a', 2)).toBeUndefined()
    expect(tierFor('session-c', 1)).toBeUndefined()
  })

  it('lastClaimedTurn: keyed by session', () => {
    resetRuntimeCore()
    noteClaimedTurn(agentOf('session-a'), 7)
    expect(currentClaimedTurn('session-a')).toBe(7)
    expect(currentClaimedTurn('session-b')).toBeUndefined()
    noteClaimedTurn(agentOf('session-b'), 7)
    expect(currentClaimedTurn('session-b')).toBe(7)
  })

  it('row queue: a session splices only its own rows; clearMoaRows clears every session', () => {
    resetRuntimeCore()
    queueMoaRow('session-a', 'moa: routed → draft', 1, 'tier-draft')
    queueMoaRow('session-b', 'moa: routed → blueprint', 2, 'tier-blueprint')
    expect(spliceMoaRows('session-a')).toEqual([{ text: 'moa: routed → draft', tier: 1, model: 'tier-draft' }])
    expect(spliceMoaRows('session-b')).toEqual([{ text: 'moa: routed → blueprint', tier: 2, model: 'tier-blueprint' }])
    expect(spliceMoaRows('session-a')).toEqual([])
    queueMoaRow('session-a', 'row A')
    queueMoaRow('session-b', 'row B')
    clearMoaRows()
    expect(spliceMoaRows('session-a')).toEqual([])
    expect(spliceMoaRows('session-b')).toEqual([])
  })
})

describe('session-keyed escalation bookkeeping: (sessionId, originSeq)', () => {
  it('two sessions sharing an origin seq never share a floor or a retry count', () => {
    const store = new SessionEscalationBookkeeping()
    store.forSession('session-a').recordFloor(0, 2)
    expect(store.forSession('session-a').floorFor(0)).toBe(2)
    expect(store.forSession('session-b').floorFor(0)).toBeUndefined()
    store.forSession('session-b').recordFloor(0, 0)
    expect(store.forSession('session-a').floorFor(0)).toBe(2)
    expect(store.forSession('session-b').floorFor(0)).toBe(0)
    expect(store.forSession('session-a')).not.toBe(store.forSession('session-b'))
    expect(store.forSession('session-a')).toBe(store.forSession('session-a'))
  })
})

describe('session-keyed arming live fields (§4.6 inventory)', () => {
  it('a session-scoped /model write disarms only its session; the boot pair stays process-global', () => {
    const arming = new ArmingMachine(() => true)
    arming.arm()
    arming.noteBootPair({ provider: 'mock', model: 'mock' })
    expect(arming.isArmed('session-a')).toBe(true)
    expect(arming.isArmed('session-b')).toBe(true)
    arming.noteUserSelection({ provider: 'mock', model: 'custom' }, 'session-a')
    expect(arming.isArmed('session-a')).toBe(false)
    expect(arming.disarmReason('session-a')).toBe('explicit-model-switch')
    expect(arming.isArmed('session-b')).toBe(true)
    // Back to the boot pair re-arms that session only.
    arming.noteUserSelection({ provider: 'mock', model: 'mock' }, 'session-a')
    expect(arming.isArmed('session-a')).toBe(true)
    expect(arming.getBootDefaultModel()).toEqual({ provider: 'mock', model: 'mock' })
  })

  it('the sessionless explicit user write is the process-wide write (default + every session bucket)', () => {
    const arming = new ArmingMachine(() => true)
    arming.arm()
    arming.noteBootPair({ provider: 'mock', model: 'mock' })
    arming.noteUserSelection({ provider: 'mock', model: 'custom' }, 'session-a')
    arming.noteMoaSelection({ provider: 'mock', model: 'tier-draft' }, 'session-a')
    expect(arming.isArmed('session-b')).toBe(true)
    // The external /model signal (no session identity) disarms every live bucket.
    arming.noteUserSelection({ provider: 'mock', model: 'custom2' })
    expect(arming.isArmed('session-a')).toBe(false)
    expect(arming.isArmed('session-b')).toBe(false)
    expect(arming.isArmed()).toBe(false)
    arming.noteUserSelection({ provider: 'mock', model: 'mock' })
    expect(arming.isArmed('session-a')).toBe(true)
    expect(arming.isArmed('session-b')).toBe(true)
    // lastMoa is session-scoped: only session-a recorded moa's own write.
    expect(arming.lastMoaSelection('session-a')).toEqual({ provider: 'mock', model: 'tier-draft' })
    expect(arming.lastMoaSelection('session-b')).toBeUndefined()
  })

  it('userBaseSelection is per session (FailOpenServe restores THIS session\'s user base)', () => {
    const arming = new ArmingMachine(() => true)
    arming.arm()
    arming.noteBootPair({ provider: 'mock', model: 'mock' })
    arming.noteUserSelection({ provider: 'mock', model: 'custom-a' }, 'session-a')
    expect(arming.userBaseSelection('session-a')).toMatchObject({ provider: 'mock', model: 'custom-a' })
    expect(arming.userBaseSelection('session-b')).toMatchObject({ provider: 'mock', model: 'mock' })
  })
})

describe('session-keyed provider-form state: concurrent sessions with the SAME turn numbers', () => {
  it('tierFor(sessionId, turn), route rows and bookkeeping stay per session', async () => {
    const rig = makeProviderRig({
      classifyTier: (opening) => Promise.resolve({ tier: opening.content[0]?.type === 'text' && opening.content[0].text === 'big' ? 2 : 0 }),
    })
    const a = rig.agent('session-a')
    const b = rig.agent('session-b')
    await rig.adapter.noteClaimed(a.agent, providerUserOpening('small'), 1)
    await rig.adapter.noteClaimed(b.agent, providerUserOpening('big'), 1)
    await rig.consume('session-a')
    await rig.consume('session-b')
    // Same bare turn number 1, different sessions: no collision in tierFor.
    expect(rig.adapter.tierFor('session-a', 1)).toBe(0)
    expect(rig.adapter.tierFor('session-b', 1)).toBe(2)
    expect(rig.routeRows.map((row) => [row.sessionId, row.servedTier])).toEqual([
      ['session-a', 0],
      ['session-b', 2],
    ])
    expect(rig.adapter.pending.stateFor('session-a')).not.toBe(rig.adapter.pending.stateFor('session-b'))
  })

  it('the judge\'s retry bookkeeping is keyed (sessionId, originSeq): A\'s escalation does not exhaust B', async () => {
    const rig = makeProviderRig({ classifyTier: 1 })
    const judge = makeProviderJudge(rig, { maxEscalations: 1 })
    const a = rig.agent('session-a')
    const b = rig.agent('session-b')
    for (const [session, fake] of [['session-a', a], ['session-b', b]] as const) {
      const opening = providerUserOpening(`${session} request`)
      await rig.adapter.noteClaimed(fake.agent, opening, 1)
      await rig.consume(session)
      appendDurableUser(fake.events, opening)
      appendDurableAnswer(fake.events, 1)
    }
    judge.stop(a.agent, 1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(a.followups).toHaveLength(1)
    expect(rig.adapter.pending.bookkeeping('session-a')?.stateFor(0)).toEqual({ tierFloor: 2, retriesUsed: 1 })
    // Session B has the SAME origin seq 0 but its own bookkeeping is untouched
    // and its turn is still escalation-eligible (budget 0 < 1).
    expect(rig.adapter.pending.bookkeeping('session-b')?.stateFor(0)).toBeUndefined()
    judge.stop(b.agent, 1)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(b.followups).toHaveLength(1)
    expect(b.followups[0]?.source).toMatchObject({ kind: 'moa-escalation', originSeq: 0, fromTier: 1, toTier: 2 })
  })
})

describe('reader enumeration pin (§4.9: grep-pinned in S3)', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const moaRoot = join(here, '..')
  const repoRoot = join(here, '..', '..', '..', '..')

  function sourceFiles(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'lib', 'dist', '.git', 'tests', 'eval', '.scratch'].includes(entry.name)) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) sourceFiles(path, out)
      else if (/\.(ts|tsx|mts|mjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(path)
    }
    return out
  }
  const rel = (path: string): string => path.slice(repoRoot.length + 1).split('\\').join('/')
  const text = (path: string): string => readFileSync(path, 'utf8')
  const moaFiles = sourceFiles(join(moaRoot, 'src'))
  const repoSourceFiles = sourceFiles(join(repoRoot, 'packages')).filter((path) => !path.includes('/node_modules/'))

  it('the moa routing ledger readers are enumerated: the admission baseline rehydration + the S4 strict authority readers', () => {
    const readers = moaFiles.filter((path) => /\breadJsonl\s*[<(]/.test(text(path))).map(rel).sort()
    expect(readers).toEqual(['packages/interaction/moa/src/router.ts'])
    // S4's strict authority readers read the same profile-level ledger directly.
    const strictReaders = moaFiles.filter((path) => /\breadFile\s*\(/.test(text(path))).map(rel).sort()
    expect(strictReaders).toEqual(['packages/interaction/moa/src/provider/ledger.ts'])
    // No other package reads the flat profile-level routing ledger.
    const outside = repoSourceFiles
      .filter((path) => !path.startsWith(join(moaRoot, 'src')))
      .filter((path) => text(path).includes('routing.jsonl'))
      .map(rel)
      .sort()
    expect(outside).toEqual([])
  })

  it('the reader is a USER-selection baseline: provider rows are skipped (via !== \'provider\')', () => {
    const router = text(join(moaRoot, 'src', 'router.ts'))
    expect(router).toContain('via?: unknown')
    expect(router).toContain("rows.filter((row) => row.via !== 'provider')")
  })

  it('every moa appendJsonl writer is enumerated (route / escalate / user-select rows + the S4 provider ledger sink)', () => {
    const writers = moaFiles.filter((path) => /\bappendJsonl\s*\(/.test(text(path))).map(rel).sort()
    expect(writers).toEqual([
      'packages/interaction/moa/src/judge.ts',
      'packages/interaction/moa/src/provider/ledger.ts',
      'packages/interaction/moa/src/router.ts',
      'packages/interaction/moa/src/runtime-state.ts',
    ])
  })

  it('provider-form row emitters are enumerated (the sink seams + the S4 ledger/queue writers)', () => {
    const emitters = moaFiles
      .filter((path) => text(path).includes("via: 'provider'"))
      .map(rel)
      .sort()
    expect(emitters).toEqual([
      'packages/interaction/moa/src/provenance.ts',
      'packages/interaction/moa/src/provider/ledger.ts',
      'packages/interaction/moa/src/provider/pending-types.ts',
      'packages/interaction/moa/src/provider/serve.ts',
      'packages/interaction/moa/src/router.ts',
      'packages/interaction/moa/src/runtime-state.ts',
    ])
    // The row shapes carry the sessionId authority and the originSeq identity.
    const types = text(join(moaRoot, 'src', 'provider', 'pending-types.ts'))
    expect(types).toContain('sessionId: string')
    expect(types).toContain('originSeq?: number')
  })
})
