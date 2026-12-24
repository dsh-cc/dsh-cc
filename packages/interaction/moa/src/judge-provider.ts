/**
 * Provider-form judge seams (§4.6 of docs/plans/2026-12-22-moa-provider-form.md,
 * S3): the provider half of the mode oracle — the adapter's bound
 * `tierFor(sessionId, turn)` (the `providerMarked` flag), the turn RECORD as
 * judge input (`claimText` + escalation provenance), the adapter's RESOLVED
 * ladder (its own generation — never `validation.ladder`) and the
 * session-keyed retry bookkeeping. Everything here is a pure read over the
 * provider-form state or the durable session log; no admission state is
 * touched.
 *
 * @module
 */

import type { EscalationBookkeeping } from './state.ts'
import type { ArmingMachine } from './arming.ts'
import { ladderSnapshot, nextDistinctTier, type TierLadder } from './tiers.ts'
import type { JudgeDeps } from './judge.ts'
import type { MoaCore } from './index.ts'
import type { ArmingValidation, EnsureArmed } from './router-arming.ts'

/** The turn-record fields the judge reads (the precedence-winning claim + provenance). */
export interface ProviderJudgeRecord {
  /** `classify` | `floor` | `passthrough` | `refusal` (diagnostic only). */
  kind?: string
  /** The winning claim's text — judge input for provider-marked turns. */
  claimText?: string
  /** Escalation provenance (chained retry turns carry it on the record). */
  originSeq?: number
  /** The claimed `UserMessage`'s own id (retry-origin identity BY MESSAGE ID). */
  claimMessageId?: string
}

/**
 * The provider-form seams of the judge. Absent `provider` (a hand-built rig,
 * a deployment without the `moa-provider` row) degrades to admission-mode
 * only: `providerMarked` is false for every turn.
 */
export interface JudgeProviderDeps {
  /** The adapter bound `tierFor(sessionId, turn)` — the provider-marked oracle. */
  tierFor(sessionId: string, turn: number): number | undefined
  /** The turn RECORD (claimText + escalation provenance) for judge input. */
  record(sessionId: string, turn: number): ProviderJudgeRecord | undefined
  /** The adapter's RESOLVED ladder (its own generation), never `validation.ladder`. */
  ladder(): TierLadder | undefined
  /** The session's provider-form retry bookkeeping (monotonic, keyed by origin seq). */
  bookkeeping(sessionId: string): EscalationBookkeeping | undefined
}

/**
 * Retry-origin identity BY MESSAGE ID (§4.6): `originSeq` is derived as the
 * seq of the durable `source.kind === 'user'` event whose `data.id` equals the
 * record's `claimMessageId`. Identical TEXT repeated within a turn (steered or
 * resubmitted) can never steal the retry origin, and a same-text notice never
 * counts. `undefined` = no durable match: the turn is escalation-ineligible
 * with a log-once — never a fabricated origin.
 */
export function originSeqByMessageId(
  events: readonly unknown[],
  claimMessageId: string | undefined,
): number | undefined {
  if (typeof claimMessageId !== 'string' || claimMessageId.length === 0) return undefined
  for (const raw of events) {
    const event = raw as {
      seq?: unknown
      type?: unknown
      data?: { id?: unknown; source?: { kind?: string } }
    }
    if (event.type !== 'user/message') continue
    if (event.data?.source?.kind !== 'user') continue
    if (event.data?.id === undefined || event.data?.id === null) continue
    if (String(event.data.id) !== claimMessageId) continue
    const seq = Number(event.seq)
    if (Number.isInteger(seq) && seq >= 0) return seq
  }
  return undefined
}

/** The structural snapshot fields the mode gates read. */
export interface JudgeGateSnapshot {
  turn: number
  originSeq: number
  fromTier: number
  /** The mode oracle's branch (§4.6). */
  mode: 'admission' | 'provider'
  sessionId: string
}

/** The §4.6 eligibility composite, factored out of the judge closure. */
export interface JudgeGates {
  /** The mode's ladder oracle: admission snapshot, provider's own resolved ladder. */
  oracleLadder(mode: JudgeGateSnapshot['mode']): TierLadder | undefined
  /** The retry bookkeeping of the snapshot's origin (session-keyed). */
  bookkeepingFor(snap: JudgeGateSnapshot): EscalationBookkeeping
  /** `commonGates && (admissionOracle || providerMarked)` — the eligible column. */
  isEscalatable(snap: JudgeGateSnapshot, effectFree: boolean): boolean
}

/**
 * Build the §4.6 gates:
 * `eligible = commonGates && (admissionOracle || providerMarked)`.
 * - COMMON GATES (independent of mode): root scope (the listener's
 *   `isSubagentAgent` guard), effect-free, a routed turn (`fromTier >= 0`),
 *   a resolved origin (`originSeq >= 0`), a distinct next rung on the MODE's
 *   ladder oracle, and retry budget remaining for the origin (READ from the
 *   booking state per origin — `chainCount(origin) < max-escalations`).
 * - ADMISSION ORACLE: today's full gate set (`validation.ok && arming.isArmed`).
 * - PROVIDER-MARKED: the adapter bound `tierFor(sessionId, turn)` for a
 *   provider-form turn, with the ladder oracle taken from the adapter's
 *   RESOLVED ladder (its own generation), never `validation.ladder`.
 * `acceptance.enabled` stays the caller's `act` gate (the shadow row's
 * `eligible` column keeps its mode-independent meaning).
 */
export function createJudgeGates(args: {
  validation: ArmingValidation
  ensureArmed?: EnsureArmed | undefined
  arming: ArmingMachine
  core: MoaCore
  deps: JudgeDeps
}): JudgeGates {
  const { validation, arming, deps } = args
  const isValidated = (): boolean => {
    // Late-settling services: retry the arm pass before gating (no-op once armed).
    if (!validation.ok) args.ensureArmed?.()
    return validation.ok
  }
  const oracleLadder = (mode: JudgeGateSnapshot['mode']): TierLadder | undefined =>
    mode === 'provider' ? deps.provider?.ladder() : ladderSnapshot(validation.ladder, deps.routes?.())
  const bookkeepingFor = (snap: JudgeGateSnapshot): EscalationBookkeeping => snap.mode === 'provider'
    ? deps.provider?.bookkeeping(snap.sessionId) ?? args.core.bookkeeping.forSession(snap.sessionId)
    : args.core.bookkeeping.forSession(snap.sessionId)
  const admissionOracle = (snap: JudgeGateSnapshot): boolean => isValidated() && arming.isArmed(snap.sessionId)
  const providerMarked = (snap: JudgeGateSnapshot): boolean => snap.mode === 'provider'
  return {
    oracleLadder,
    bookkeepingFor,
    isEscalatable: (snap, effectFree) =>
      snap.fromTier >= 0 && // the turn ran under moa routing
      snap.originSeq >= 0 && // a durable origin was resolved (never fabricated)
      effectFree &&
      // §3.2: a distinct tier must exist above on the mode's ladder (a
      // duplicated top rung makes the turn ineligible BEFORE the judge call).
      nextDistinctTier(snap.fromTier, oracleLadder(snap.mode)) !== undefined &&
      bookkeepingFor(snap).chainCount(snap.originSeq) < Math.min(deps.readSettings().maxEscalations, 3) &&
      (admissionOracle(snap) || providerMarked(snap)),
  }
}
