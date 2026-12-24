/**
 * Provider-form durable ledger writer + strict authority readers (§4.9,
 * §4.4-2(b) of docs/plans/2026-12-22-moa-provider-form.md).
 *
 * Writer (the injectable `ProviderPublishSink` bound to the routing.jsonl
 * sidecar): exactly ONE best-effort `appendJsonl` enqueue per document point,
 * fire-and-forget — persistence is NEVER awaited before forwarding, a write
 * failure warns once and never blocks or alters the serve (§4.9 WRITE
 * BOUNDARY). Status rows are not JSONL: this design's own queued status rows
 * are `kind:'moa'` notice payloads carrying `{via:'provider', tier?, model?,
 * originTurnId}` and land in the session transcript via the pre-step splice.
 * The reader-side authority conjunct is `{via:'provider'}` AND a well-formed
 * numeric `originTurnId` (an unmarked/malformed row never enters the match).
 *
 * Readers (the strict authority readers for recovery, §4.4-2(b)): the routing
 * ledger reader distinguishes `ok | empty | error` (an error is NEVER an empty
 * read); route rows are restricted to `via: 'provider'` and the caller's
 * `sessionId` by strict string equality (`null` sessionless rows and other
 * sessions' rows are excluded by construction); malformed/torn rows are
 * skipped PER ROW without aborting the scan; the status reader reads the
 * session's durable event snapshot for `user/message` events whose source
 * carries the provider marker conjunct.
 *
 * @module
 */

import { readFile } from 'node:fs/promises'
import { appendJsonl } from '@dsh-cc/sidecar-io'
import type {
  AuthorityRead,
  ProviderAuthorityReaders,
  ProviderPublishSink,
  ProviderRouteRow,
  ProviderServeRow,
  ProviderStatusRow,
  RecoveryRouteEvidence,
  RecoveryServeEvidence,
  RecoveryStatusEvidence,
} from './pending-types.ts'

/** Resolve the profile-level routing ledger path (`undefined` = no ledger). */
export type RoutingLedgerPath = () => string | undefined

/** Options of the provider-form publish sink. */
export interface ProviderPublishSinkOptions {
  routingLedgerPath: RoutingLedgerPath
  /** Queue one status row for the next pre-step splice (the §4.9 marker site). */
  queueStatusRow?: ((row: ProviderStatusRow) => void) | undefined
  /** Warn-once sink for write failures. */
  warn?: ((message: string) => void) | undefined
}

/** One logically-typed JSONL record as read back from disk. */
type LedgerRecord = Record<string, unknown>

/** Whether a value is a well-formed numeric turn id (the marker conjunct). */
export function isWellFormedTurnId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/**
 * The provider-form publish sink (§4.9 WRITE BOUNDARY): one best-effort
 * `appendJsonl` enqueue per document point, never awaited; the status row
 * handler only queues (the pre-step splice publishes it into the transcript).
 */
export function createProviderPublishSink(opts: ProviderPublishSinkOptions): ProviderPublishSink {
  let warned = false
  const warnOnce = (): void => {
    if (warned) return
    warned = true
    opts.warn?.('moa: provider-form ledger write failed; serve unaffected')
  }
  const append = (row: Record<string, unknown>): void => {
    const path = opts.routingLedgerPath()
    if (path === undefined) return
    // FIRE-AND-FORGET: §4.9 — persistence is not awaited before forwarding.
    void appendJsonl(path, row, { onError: warnOnce })
  }
  return {
    routeRow(row: ProviderRouteRow): void {
      append({ ts: new Date().toISOString(), ...row })
    },
    serveRow(row: ProviderServeRow): void {
      // `sessionId` is a JSON string, or the literal null for sessionless
      // diagnostic calls — never another session's identity (§4.9, F6 fold).
      append({
        ts: new Date().toISOString(),
        ...row,
        sessionId: row.sessionId === undefined ? null : row.sessionId,
      })
    },
    statusRow(row: ProviderStatusRow): void {
      opts.queueStatusRow?.(row)
    },
  }
}

/** The durable status authority's event snapshot read outcome. */
export type ProviderStatusEventsRead =
  | { status: 'ok'; events: readonly unknown[] }
  | { status: 'empty' }
  | { status: 'error' }

/** Options of the provider-form authority readers (§4.4-2(b)). */
export interface ProviderAuthorityReaderOptions {
  routingLedgerPath: RoutingLedgerPath
  /** The session's durable event snapshot (status rows are session events). */
  statusEvents(sessionId: string): ProviderStatusEventsRead
}

/** Read one JSONL file strictly: ENOENT is `empty`; any other read failure is `error`. */
async function readLedgerStrict(path: string | undefined): Promise<AuthorityRead<LedgerRecord>> {
  if (path === undefined) return { status: 'empty' }
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return { status: 'empty' }
    return { status: 'error' }
  }
  const rows: LedgerRecord[] = []
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      // Torn tail / malformed line: skipped per-row, never fatal (§4.4-2(b)).
      continue
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    rows.push(parsed as LedgerRecord)
  }
  return rows.length === 0 ? { status: 'empty' } : { status: 'ok', rows }
}

/** The strict route-row reader: `via:'provider'` + strict sessionId equality. */
async function readRouteRows(
  path: string | undefined,
  sessionId: string,
): Promise<AuthorityRead<RecoveryRouteEvidence>> {
  const read = await readLedgerStrict(path)
  if (read.status !== 'ok') return read
  const rows: RecoveryRouteEvidence[] = []
  for (const row of read.rows) {
    if (row.type !== 'route' || row.via !== 'provider') continue
    if (typeof row.sessionId !== 'string' || row.sessionId !== sessionId) continue
    if (!isWellFormedTurnId(row.originTurnId)) continue
    const evidence: RecoveryRouteEvidence = { originTurnId: row.originTurnId }
    if (typeof row.servedTier === 'number' && Number.isFinite(row.servedTier)) evidence.servedTier = row.servedTier
    if (typeof row.servedProvider === 'string') evidence.servedProvider = row.servedProvider
    if (typeof row.servedModel === 'string') evidence.servedModel = row.servedModel
    if (typeof row.failure === 'string') evidence.failure = row.failure
    rows.push(evidence)
  }
  return { status: 'ok', rows }
}

/** The strict serve-row reader: strict sessionId equality, tier/originSeq evidence. */
async function readServeRows(
  path: string | undefined,
  sessionId: string,
): Promise<AuthorityRead<RecoveryServeEvidence>> {
  const read = await readLedgerStrict(path)
  if (read.status !== 'ok') return read
  const rows: RecoveryServeEvidence[] = []
  for (const row of read.rows) {
    if (row.type !== 'serve') continue
    if (typeof row.sessionId !== 'string' || row.sessionId !== sessionId) continue
    if (typeof row.tier !== 'number' || !Number.isFinite(row.tier)) continue
    const evidence: RecoveryServeEvidence = { tier: row.tier }
    if (typeof row.originSeq === 'number' && Number.isFinite(row.originSeq)) evidence.originSeq = row.originSeq
    rows.push(evidence)
  }
  return { status: 'ok', rows }
}

/** The strict status-row reader: the marker conjunct over session events. */
export function readStatusRowsFromEvents(
  events: readonly unknown[],
): AuthorityRead<RecoveryStatusEvidence> {
  const rows: RecoveryStatusEvidence[] = []
  for (const raw of events) {
    const event = raw as { type?: unknown; data?: { source?: unknown } } | undefined
    if (event?.type !== 'user/message') continue
    const source = event.data?.source as Record<string, unknown> | undefined
    if (source === undefined || source === null) continue
    if (source.kind !== 'moa') continue
    // THE FULL CONJUNCT (§4.4-2(b)/§4.9): via:'provider' AND a well-formed
    // numeric originTurnId. Anything else never enters the authority match.
    if (source.via !== 'provider') continue
    if (!isWellFormedTurnId(source.originTurnId)) continue
    const evidence: RecoveryStatusEvidence = { originTurnId: source.originTurnId }
    if (typeof source.tier === 'number' && Number.isFinite(source.tier)) evidence.tier = source.tier
    if (typeof source.model === 'string') evidence.model = source.model
    rows.push(evidence)
  }
  return { status: 'ok', rows }
}

/** Create the strict recovery authority readers (§4.4-2(b)); absence = clean. */
export function createProviderAuthorityReaders(opts: ProviderAuthorityReaderOptions): ProviderAuthorityReaders {
  return {
    readRouteRows: (sessionId) => readRouteRows(opts.routingLedgerPath(), sessionId),
    readServeRows: (sessionId) => readServeRows(opts.routingLedgerPath(), sessionId),
    readStatusRows: async (sessionId) => {
      const read = opts.statusEvents(sessionId)
      if (read.status !== 'ok') return read
      return readStatusRowsFromEvents(read.events)
    },
  }
}
