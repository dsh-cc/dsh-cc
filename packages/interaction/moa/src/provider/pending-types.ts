/**
 * Shared types and pure helpers of the provider-form state machine
 * (`provider/pending.ts`, `provider/recovery.ts`, `provider/serve.ts`) —
 * split out of `pending.ts` for the repo file-size gate. No behaviour lives
 * here beyond the §4.5 rung walk and small structural guards.
 *
 * @module
 */

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { EscalationBookkeeping } from '../state.ts'
import { TIER_COUNT } from '../tiers.ts'
import { textOf } from '../router-tiers.ts'

/** The record's provenance kind (§4.3). */
export type ProviderRecordKind = 'classify' | 'floor' | 'passthrough' | 'refusal'

/** The record's consumption disposition (§4.3). */
export type ProviderDisposition = 'open' | 'consumed-published' | 'consumed-silent' | 'suppressed'

/** Route-row fallback reasons (§4.5/§4.9 closed enum). */
export type ProviderFallbackReason =
  | 'classify-failed'
  | 'classify-timeout'
  | 'unarmed'
  | 'tier-unresolvable'
  | 'no-claim'

/** Serve-row reasons (fallback reasons plus the auxiliary purpose-gated path). */
export type ProviderServeReason = ProviderFallbackReason | 'auxiliary'

/** The three named terminal failures (§4.5). */
export type ProviderTerminalFailure = 'MOA_FLOOR_UNRESTORABLE' | 'MOA_SELF_ROUTE' | 'MOA_NO_SERVABLE_RUNG'

/** A resolved tier route (`provider`/`model`). */
export interface TierRoute {
  provider: string
  model: string
}

/**
 * The record's decision carrier: the classification/floor tier before the
 * first serve; the frozen outcome `{turn, tier, servedRoute, cacheSource}`
 * after the publish transition; and the `{originSeq, floorTier}` late-binding
 * write on a frozen record (prior publication preserved verbatim).
 */
export interface ProviderTurnDecision {
  turn?: number
  tier: number
  servedRoute?: TierRoute
  cacheSource?: 'claim' | 'floor'
  fallbackReason?: ProviderFallbackReason
  originSeq?: number
  floorTier?: number
}

/** One per-turn provider-form record (§4.3). */
export interface ProviderTurnRecord {
  kind: ProviderRecordKind
  disposition: ProviderDisposition
  token?: number
  claimText?: string
  promise?: Promise<void>
  decision?: ProviderTurnDecision
  failure?: string
  origin?: 'transition'
  originSeq?: number
  claimMessageId?: string
  /** Internal: the transition record's composite verdict was consulted. */
  recoveryConsulted?: boolean
}

/** Diagnostic `lastClaim` slot (never stale: rule 1's write order). */
export interface ProviderLastClaim {
  turn: number
  text: string
  kind: string
  at: number
}

/** One route publication row handed to the injectable sink (S4 writes it). */
export interface ProviderRouteRow {
  type: 'route'
  sessionId: string
  via: 'provider'
  originTurnId: number
  servedTier?: number
  servedProvider?: string
  servedModel?: string
  effectiveEffort?: string
  cache: 'claim' | 'floor'
  bindOk: boolean
  fallbackReason?: ProviderFallbackReason
  failure?: 'MOA_FLOOR_UNRESTORABLE'
  scope?: 'child'
}

/** One status row handed to the injectable sink (the later pre-step splices it). */
export interface ProviderStatusRow {
  kind: 'moa'
  via: 'provider'
  /** The target session's own status queue (per-session splice, §4.11). */
  sessionId: string
  originTurnId: number
  tier?: number
  model?: string
  text: string
}

/** One serve row handed to the injectable sink (per forwarded request). */
export interface ProviderServeRow {
  type: 'serve'
  sessionId?: string
  turnId: number
  tier: number
  provider: string
  model: string
  effectiveEffort?: string
  bindOk: boolean
  reason?: ProviderServeReason
  cache?: 'claim' | 'floor'
  originSeq?: number
  scope?: 'child'
}

/** The publication sink seam (S4 owns the ledger/status writer implementation). */
export interface ProviderPublishSink {
  routeRow(row: ProviderRouteRow): void
  statusRow?(row: ProviderStatusRow): void
  serveRow?(row: ProviderServeRow): void
}

/** One durable route-row publication, as the strict recovery reader returns it. */
export interface RecoveryRouteEvidence {
  originTurnId: number
  servedTier?: number
  servedProvider?: string
  servedModel?: string
  failure?: string
}

/** One durable status-row publication, as the strict recovery reader returns it. */
export interface RecoveryStatusEvidence {
  originTurnId: number
  tier?: number
  model?: string
}

/**
 * One durable serve-row, as the strict recovery reader returns it
 * (§4.4-2(c)(iv) serve-row origin identity): only `tier` and `originSeq`
 * feed the restart-floor fold.
 */
export interface RecoveryServeEvidence {
  tier?: number
  originSeq?: number
}

/** Strict reader outcome: `ok`/`empty` are readable, `error` is NEVER an empty read. */
export type AuthorityRead<T> =
  | { status: 'ok'; rows: readonly T[] }
  | { status: 'empty' }
  | { status: 'error' }

/** The two durable publication authorities (§4.4-2(b)). */
export interface ProviderAuthorityReaders {
  readRouteRows(sessionId: string): Promise<AuthorityRead<RecoveryRouteEvidence>>
  readStatusRows(sessionId: string): Promise<AuthorityRead<RecoveryStatusEvidence>>
  /**
   * Optional strict serve-row reader for the §4.4-2(c)(iv) floor fold.
   * Absence = no serve-row evidence (the fold degrades to the chain max).
   */
  readServeRows?(sessionId: string): Promise<AuthorityRead<RecoveryServeEvidence>>
}

/** The claim-time classification outcome (extracted classifier's shape). */
export interface OpeningClassificationOutcome {
  tier: number | undefined
  failure?: string
}

/** Injected seams of the provider-form state machine. */
export interface ProviderPendingDeps {
  /** The shared opening classifier (`classify.ts`) for claim-time classification. */
  classify(signal: AbortSignal, opening: UserMessage): Promise<OpeningClassificationOutcome>
  /** One rung's route from the adapter's resolved ladder; undefined = unresolvable. */
  resolveTier(tier: number): TierRoute | undefined
  /** The fallback tier index (§4.5, `moa.provider.fallback-tier`, default blueprint). */
  fallbackTier(): number
  /** Consume-side wait budget for a pending classification (`call-budget-ms`). */
  consumeBudgetMs?(): number
  /** Warn sink (warn-once dedup lives in the state machine). */
  warn?(message: string): void
  /** Publication sink; absence = in-memory only (tests without a ledger). */
  publish?: ProviderPublishSink | undefined
  /** Recovery authority readers; absence = both authorities readable empty. */
  authorities?: ProviderAuthorityReaders | undefined
  /** Clock for `lastClaim.at`. */
  now?(): number
}

/** Recovery verdict (`refusal > any error > decision match > status-only > clean`). */
export type AuthorityVerdict =
  | { kind: 'refusal' }
  | { kind: 'authority-error' }
  | { kind: 'decision'; tier: number; servedRoute: TierRoute }
  | { kind: 'status-only' }
  | { kind: 'clean' }

/** The memoized recovery outcome (one authority read per state lifetime). */
export interface ProviderRecoveryState {
  /** The binding claim's turn (the window anchor). */
  turn: number
  route: AuthorityRead<RecoveryRouteEvidence>
  status: AuthorityRead<RecoveryStatusEvidence>
  /** Memoized serve-row evidence for the §4.4-2(c)(iv) floor fold. */
  serve: AuthorityRead<RecoveryServeEvidence>
}

/** One session's provider-form state. */
export interface ProviderSessionState {
  readonly sessionId: string
  generation: number
  lastSeenTurn: number | undefined
  lastClaim: ProviderLastClaim | undefined
  readonly records: Map<number, ProviderTurnRecord>
  /** Publish-once guard (bounded to the same recent-turns window as records). */
  readonly postedTurns: Set<number>
  /** `tierFor(sessionId, turn)` — the effective tier for a provider-marked turn. */
  readonly tiers: Map<number, number>
  recoveryDone: boolean
  recovery: ProviderRecoveryState | undefined
  agent: unknown
  claiming: Promise<void> | undefined
  readonly warned: Set<string>
  /** Per-session escalation bookkeeping (session-keyed migration is S3's store work). */
  readonly bookkeeping: EscalationBookkeeping
  tokenCounter: number
}

/** One route resolution handed to the adapter (or a named terminal failure). */
export interface ProviderRouteResolution {
  kind: 'route'
  tier: number
  route: TierRoute
  turnId: number
  bindOk: boolean
  reason?: ProviderServeReason
  cache?: 'claim' | 'floor'
  originSeq?: number
  /** Additive subagent marker (`scope?: 'child'`, absent ⇒ root) (§4.9). */
  scope?: 'child'
  silent: boolean
}

export type ProviderServeResolution =
  | ProviderRouteResolution
  | { kind: 'terminal'; failure: ProviderTerminalFailure; turnId?: number }

/** Outcome of the §4.5 walk. */
export type RungWalkResult =
  | { ok: true; tier: number; route: TierRoute }
  | { ok: false; failure: 'MOA_NO_SERVABLE_RUNG' | 'MOA_SELF_ROUTE' }

/** Clamp one tier index into the ladder range. */
function clampTier(tier: number): number {
  if (!Number.isFinite(tier)) return 0
  return Math.min(Math.max(Math.trunc(tier), 0), TIER_COUNT - 1)
}

/**
 * §4.5 WALK ORDER: the search descends from the decision tier to the LIVE
 * FLOOR inclusive (first resolvable rung wins); if NO resolvable rung exists
 * in that descending span it then checks the floor and ABOVE the floor upward
 * (to the masterplan ceiling) for the lowest resolvable floor-permitting
 * rung. A rung resolving to provider `moa` is the named MOA_SELF_ROUTE
 * terminal; exhausting both sides is MOA_NO_SERVABLE_RUNG.
 */
export function walkServableRung(
  decisionTier: number,
  floorTier: number,
  resolveTier: (tier: number) => TierRoute | undefined,
): RungWalkResult {
  const floor = clampTier(floorTier)
  const start = clampTier(Math.max(decisionTier, floorTier))
  const pick = (tier: number, route: TierRoute): RungWalkResult =>
    route.provider === 'moa' ? { ok: false, failure: 'MOA_SELF_ROUTE' } : { ok: true, tier, route }
  // Descend decision → floor inclusive.
  for (let tier = start; tier >= floor; tier--) {
    const route = resolveTier(tier)
    if (route !== undefined) return pick(tier, route)
  }
  // No resolvable rung in the span: floor and ABOVE the floor (up to the ceiling).
  for (let tier = start + 1; tier < TIER_COUNT; tier++) {
    const route = resolveTier(tier)
    if (route !== undefined) return pick(tier, route)
  }
  return { ok: false, failure: 'MOA_NO_SERVABLE_RUNG' }
}

/** Source kind of a claimed message (raw diagnostic string). */
export function sourceKindOf(message: UserMessage): string {
  const kind = (message.source as { kind?: unknown } | undefined)?.kind
  return typeof kind === 'string' ? kind : 'unknown'
}

/** Session identity off an agent-like face. */
export function sessionIdOf(agent: unknown): string | undefined {
  const session = (agent as { session?: { id?: unknown } } | undefined)?.session
  if (session === undefined || session === null || session.id === undefined || session.id === null) return undefined
  return String(session.id)
}

/** The provider-form gate: `agent.model.current()?.provider === 'moa'`. */
export function isMoaSelection(agent: unknown): boolean {
  const model = (agent as { model?: { current?: () => unknown } } | undefined)?.model
  if (typeof model?.current !== 'function') return false
  try {
    return (model.current() as { provider?: unknown } | undefined)?.provider === 'moa'
  } catch {
    return false
  }
}

/** A record whose disposition has left `open` carries a frozen outcome. */
export function isFrozenRecord(record: ProviderTurnRecord): boolean {
  return record.disposition !== 'open'
}

export type ProvenanceClass = 'passthrough' | 'classify' | 'escalation'

export const CLASS_RANK: Record<ProvenanceClass, number> = { passthrough: 0, classify: 1, escalation: 2 }

/** The provenance class a message would create (escalation-class claims are handled by the carve). */
export function provenanceClassOf(message: UserMessage): ProvenanceClass {
  if ((message.source as { kind?: unknown } | undefined)?.kind !== 'user') return 'passthrough'
  return textOf(message).trim().length === 0 ? 'passthrough' : 'classify'
}

/** The provenance class a live record already carries. */
export function recordClassOf(record: ProviderTurnRecord): ProvenanceClass {
  if (record.kind === 'floor' || record.kind === 'refusal') return 'escalation'
  return record.kind === 'classify' ? 'classify' : 'passthrough'
}

/** Create an empty per-session provider-form state. */
export function createSessionState(sessionId: string, bookkeeping: EscalationBookkeeping): ProviderSessionState {
  return {
    sessionId,
    generation: 0,
    lastSeenTurn: undefined,
    lastClaim: undefined,
    records: new Map<number, ProviderTurnRecord>(),
    postedTurns: new Set<number>(),
    tiers: new Map<number, number>(),
    recoveryDone: false,
    recovery: undefined,
    agent: undefined,
    claiming: undefined,
    warned: new Set<string>(),
    bookkeeping,
    tokenCounter: 0,
  }
}
