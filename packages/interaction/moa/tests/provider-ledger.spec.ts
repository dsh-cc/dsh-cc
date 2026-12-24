/**
 * Provider-form durable ledger schema specs (§4.9, §4.4-2(b); S4): the
 * route/serve/status row writers (exact schema + write-boundary discipline),
 * the strict route/serve/status authority readers (ok/empty/error, strict
 * sessionId equality, via:'provider' filtering, per-row malformed tolerance)
 * and the status-row marker conjunct `{via:'provider', originTurnId}`.
 */

import { mkdtempSync, promises as fsp, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createProviderAuthorityReaders,
  createProviderPublishSink,
  readStatusRowsFromEvents,
} from '../src/provider/ledger.ts'
import type {
  ProviderRouteRow,
  ProviderServeRow,
  ProviderStatusRow,
} from '../src/provider/pending.ts'
import { moaNoticeSource } from '../src/provenance.ts'
import {
  clearMoaRows,
  moaOverlayActive,
  queueMoaRow,
  queueProviderStatusRow,
  resetRuntimeCore,
  setRuntimeCore,
  spliceMoaRows,
} from '../src/runtime-state.ts'
import { ArmingMachine } from '../src/arming.ts'

const dirs: string[] = []
afterEach(() => {
  resetRuntimeCore()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempLedger(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'moa-provider-ledger-'))
  dirs.push(dir)
  return { dir, path: join(dir, 'routing.jsonl') }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30))

const ROUTE: ProviderRouteRow = {
  type: 'route',
  sessionId: 'sess-1',
  via: 'provider',
  originTurnId: 3,
  servedTier: 1,
  servedProvider: 'mock',
  servedModel: 'tier-draft',
  cache: 'claim',
  bindOk: true,
}

const STATUS: ProviderStatusRow = {
  kind: 'moa',
  via: 'provider',
  sessionId: 'sess-1',
  originTurnId: 3,
  tier: 1,
  model: 'tier-draft',
  text: 'moa: routed → draft (tier-draft)',
}

const STATUS_EVENT = (overrides: { via?: unknown; originTurnId?: unknown } = {}) => ({
  seq: 0,
  type: 'user/message',
  data: {
    source: {
      kind: 'moa',
      form: 'notice',
      summary: 'moa: routed → draft',
      tier: 1,
      model: 'tier-draft',
      ...('via' in overrides ? { via: overrides.via } : { via: 'provider' }),
      ...('originTurnId' in overrides ? { originTurnId: overrides.originTurnId } : { originTurnId: 3 }),
    },
  },
})

describe('route/serve row writers (§4.9 schema + write boundary)', () => {
  it('appends EXACTLY ONE row per document point with the schema fields and an additive ts', async () => {
    const { path } = tempLedger()
    const sink = createProviderPublishSink({ routingLedgerPath: () => path })
    sink.routeRow(ROUTE)
    sink.routeRow({ ...ROUTE, servedTier: undefined, servedProvider: undefined, servedModel: undefined, cache: 'floor', bindOk: false, failure: 'MOA_FLOOR_UNRESTORABLE' })
    await tick()
    const lines = (await fsp.readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(lines).toHaveLength(2)
    const decision = lines.find((row) => row.servedTier !== undefined)
    const refusal = lines.find((row) => row.failure !== undefined)
    expect(decision).toMatchObject({ type: 'route', sessionId: 'sess-1', via: 'provider', originTurnId: 3, servedTier: 1, servedProvider: 'mock', servedModel: 'tier-draft', cache: 'claim', bindOk: true })
    expect(typeof decision?.ts).toBe('string')
    // A refusal row: no served* fields, failure set.
    expect(refusal).toMatchObject({ type: 'route', cache: 'floor', bindOk: false, failure: 'MOA_FLOOR_UNRESTORABLE' })
    expect(refusal?.servedTier).toBeUndefined()
    expect(refusal?.servedProvider).toBeUndefined()
    expect(refusal?.servedModel).toBeUndefined()
  })

  it('serve rows carry the full schema; a sessionless serve row writes the literal null sessionId', async () => {
    const { path } = tempLedger()
    const sink = createProviderPublishSink({ routingLedgerPath: () => path })
    const serve: ProviderServeRow = {
      type: 'serve',
      sessionId: 'sess-1',
      turnId: 3,
      tier: 1,
      provider: 'mock',
      model: 'tier-draft',
      effectiveEffort: 'high',
      bindOk: true,
      cache: 'claim',
      originSeq: 0,
    }
    sink.serveRow(serve)
    sink.serveRow({ type: 'serve', turnId: -1, tier: 2, provider: 'mock', model: 'tier-blueprint', bindOk: false, reason: 'auxiliary' })
    await tick()
    const rows = (await fsp.readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    // Fire-and-forget appends are unordered: match each row by its identity.
    const sessionRow = rows.find((row) => row.sessionId === 'sess-1')
    const sessionlessRow = rows.find((row) => row.sessionId === null)
    expect(sessionRow).toMatchObject({ type: 'serve', sessionId: 'sess-1', turnId: 3, tier: 1, provider: 'mock', model: 'tier-draft', effectiveEffort: 'high', bindOk: true, cache: 'claim', originSeq: 0 })
    expect(sessionlessRow).toMatchObject({ type: 'serve', sessionId: null, turnId: -1, tier: 2, provider: 'mock', model: 'tier-blueprint', bindOk: false, reason: 'auxiliary' })
  })

  it('write failure warns once, never throws, and never blocks the serve (fire-and-forget)', async () => {
    const { dir } = tempLedger()
    const warnings: string[] = []
    // A directory as the ledger path: appendJsonl's appendFile fails (EISDIR).
    const sink = createProviderPublishSink({
      routingLedgerPath: () => dir,
      warn: (message) => warnings.push(message),
    })
    expect(() => sink.routeRow(ROUTE)).not.toThrow()
    expect(() => sink.serveRow({ type: 'serve', turnId: 1, tier: 0, provider: 'mock', model: 'm', bindOk: true })).not.toThrow()
    expect(() => sink.routeRow(ROUTE)).not.toThrow()
    await tick()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('provider-form ledger write failed')
  })

  it('a status row queues with the marker; the notice source carries {via, originTurnId, tier, model}; admission rows never do', () => {
    const sink = createProviderPublishSink({
      routingLedgerPath: () => undefined,
      queueStatusRow: (row) => queueProviderStatusRow(row.sessionId, row),
    })
    sink.statusRow(STATUS)
    const rows = spliceMoaRows('sess-1')
    expect(rows).toEqual([
      { text: STATUS.text, tier: 1, model: 'tier-draft', via: 'provider', originTurnId: 3 },
    ])
    const source = moaNoticeSource(rows[0]!.text, rows[0]!.tier, rows[0]!.model, { via: 'provider', originTurnId: 3 })
    expect(source).toMatchObject({ kind: 'moa', form: 'notice', via: 'provider', originTurnId: 3, tier: 1, model: 'tier-draft' })
    // Admission-mode rows keep their pre-existing shape (no marker).
    queueMoaRow('sess-1', 'moa: routed → draft', 1, 'tier-draft')
    const admission = spliceMoaRows('sess-1')
    expect(admission).toEqual([{ text: 'moa: routed → draft', tier: 1, model: 'tier-draft' }])
    expect(admission[0]?.via).toBeUndefined()
    expect(moaNoticeSource(admission[0]!.text, admission[0]!.tier, admission[0]!.model)).toMatchObject({ kind: 'moa', form: 'notice' })
    clearMoaRows()
    expect(spliceMoaRows('sess-1')).toEqual([])
  })

  it('statusline activation oracle (§4.11) renders for a provider-marked session OR an admission overlay', () => {
    // No plugin core, no marking: nothing renders.
    expect(moaOverlayActive()).toBe(false)
    expect(moaOverlayActive('sess-marked')).toBe(false)

    // Provider branch (additive): the session's queued provider status row
    // marks it — no admission overlay required (`moa.enabled` gates admission
    // mode only).
    queueProviderStatusRow('sess-marked', { text: STATUS.text, tier: 1, model: 'tier-draft', originTurnId: 3 })
    expect(moaOverlayActive('sess-marked')).toBe(true)
    expect(moaOverlayActive('sess-other')).toBe(false)
    expect(moaOverlayActive()).toBe(false)

    // An admission-mode row is NOT a provider marking.
    queueMoaRow('sess-admission', 'moa: routed → draft', 1, 'tier-draft')
    expect(moaOverlayActive('sess-admission')).toBe(false)

    // Admission branch: an armed, validated overlay renders for every session.
    const arming = new ArmingMachine(() => true)
    arming.arm()
    setRuntimeCore({ arming, validation: { ok: true } })
    expect(moaOverlayActive()).toBe(true)
    expect(moaOverlayActive('sess-other')).toBe(true)

    // Provider marking survives an unarmed admission validation (the two
    // branches are independent ORs).
    resetRuntimeCore()
    setRuntimeCore({ arming: new ArmingMachine(() => true), validation: { ok: false, reason: 'moa unarmed' } })
    expect(moaOverlayActive('sess-marked')).toBe(false)
    queueProviderStatusRow('sess-marked', { text: STATUS.text, tier: 1, model: 'tier-draft', originTurnId: 3 })
    expect(moaOverlayActive('sess-marked')).toBe(true)
    expect(moaOverlayActive('sess-other')).toBe(false)

    // Reset drops every marking (test seam / hot reload).
    resetRuntimeCore()
    expect(moaOverlayActive('sess-marked')).toBe(false)
  })
})

describe('strict authority readers (§4.4-2(b)): ok | empty | error, per-session + via filtering', () => {
  it('missing file is empty; unreadable path is error (an error is NEVER an empty read)', async () => {
    const { path, dir } = tempLedger()
    const readers = createProviderAuthorityReaders({ routingLedgerPath: () => path, statusEvents: () => ({ status: 'empty' }) })
    expect(await readers.readRouteRows('sess-1')).toEqual({ status: 'empty' })
    expect(await readers.readServeRows('sess-1')).toEqual({ status: 'empty' })
    const erroring = createProviderAuthorityReaders({ routingLedgerPath: () => dir, statusEvents: () => ({ status: 'error' }) })
    expect(await erroring.readRouteRows('sess-1')).toEqual({ status: 'error' })
    expect(await erroring.readServeRows('sess-1')).toEqual({ status: 'error' })
    expect(await erroring.readStatusRows('sess-1')).toEqual({ status: 'error' })
    // No ledger configured: empty, not error.
    const unconfigured = createProviderAuthorityReaders({ routingLedgerPath: () => undefined, statusEvents: () => ({ status: 'empty' }) })
    expect(await unconfigured.readRouteRows('sess-1')).toEqual({ status: 'empty' })
  })

  it('route rows restrict to via:provider + strict sessionId equality; null rows and other sessions excluded', async () => {
    const { path } = tempLedger()
    const rows = [
      ROUTE,
      { ...ROUTE, sessionId: 'sess-2', servedTier: 3 },
      { ...ROUTE, via: 'admission', servedTier: 2 },
      { ...ROUTE, sessionId: null, servedTier: 2 },
      { ...ROUTE, originTurnId: '3' },
    ]
    await fsp.writeFile(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
    const readers = createProviderAuthorityReaders({ routingLedgerPath: () => path, statusEvents: () => ({ status: 'empty' }) })
    const read = await readers.readRouteRows('sess-1')
    expect(read).toEqual({ status: 'ok', rows: [{ originTurnId: 3, servedTier: 1, servedProvider: 'mock', servedModel: 'tier-draft' }] })
  })

  it('malformed rows are skipped PER ROW; a valid refusal after a malformed line is still retained', async () => {
    const { path } = tempLedger()
    await fsp.writeFile(path, [
      'not-json',
      JSON.stringify({ type: 'route', sessionId: 'sess-1', via: 'provider', originTurnId: 1, cache: 'floor', bindOk: false, failure: 'MOA_FLOOR_UNRESTORABLE' }),
      '[1,2,3]',
      JSON.stringify({ type: 'route', sessionId: 'sess-1', via: 'provider', originTurnId: 2, servedTier: 2, servedProvider: 'mock', servedModel: 'tier-blueprint' }),
    ].join('\n') + '\n')
    const readers = createProviderAuthorityReaders({ routingLedgerPath: () => path, statusEvents: () => ({ status: 'empty' }) })
    const read = await readers.readRouteRows('sess-1')
    expect(read).toEqual({
      status: 'ok',
      rows: [
        { originTurnId: 1, failure: 'MOA_FLOOR_UNRESTORABLE' },
        { originTurnId: 2, servedTier: 2, servedProvider: 'mock', servedModel: 'tier-blueprint' },
      ],
    })
    // The refusal verdict outranks a decision match on the same turn.
    const { authorityVerdict } = await import('../src/provider/recovery.ts')
    const state = {
      sessionId: 'sess-1',
      recovery: { turn: 1, route: read, status: { status: 'empty' as const }, serve: { status: 'empty' as const } },
    } as never
    expect(authorityVerdict(state, 1)).toEqual({ kind: 'refusal' })
  })

  it('serve rows restrict to the session and keep tier/originSeq evidence', async () => {
    const { path } = tempLedger()
    const serve = (sessionId: string | null, tier: number, originSeq?: number) => ({ type: 'serve', sessionId, turnId: 1, tier, provider: 'mock', model: 'm', bindOk: true, ...(originSeq === undefined ? {} : { originSeq }) })
    await fsp.writeFile(path, [
      serve('sess-1', 1, 0),
      serve('sess-2', 3, 0),
      serve(null, 3, 0),
      serve('sess-1', 2, 0),
      { type: 'serve', sessionId: 'sess-1', tier: 'x' },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n')
    const readers = createProviderAuthorityReaders({ routingLedgerPath: () => path, statusEvents: () => ({ status: 'empty' }) })
    const read = await readers.readServeRows('sess-1')
    expect(read).toEqual({ status: 'ok', rows: [{ tier: 1, originSeq: 0 }, { tier: 2, originSeq: 0 }] })
  })

  it('status rows require BOTH via:provider AND a well-formed numeric originTurnId (missing/malformed/unmarked excluded)', () => {
    const events = [
      STATUS_EVENT(),
      STATUS_EVENT({ via: undefined }), // unmarked
      STATUS_EVENT({ originTurnId: undefined }), // marked, missing ID
      STATUS_EVENT({ originTurnId: '3' }), // marked, malformed ID (string)
      STATUS_EVENT({ originTurnId: 3.5 }), // malformed
      STATUS_EVENT({ via: 'admission' }), // wrong marker value
      { seq: 6, type: 'user/message', data: { source: { kind: 'user' } } },
    ]
    expect(readStatusRowsFromEvents(events)).toEqual({
      status: 'ok',
      rows: [{ originTurnId: 3, tier: 1, model: 'tier-draft' }],
    })
  })
})
