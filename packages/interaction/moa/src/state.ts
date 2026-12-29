/**
 * Escalation bookkeeping (design §4 + §3.4): in-memory per-session map keyed
 * by the origin user-message seq, value `{ tierFloor, retriesUsed }` with
 * monotonic invariants.
 *
 * - Survives compaction: the origin seq is stable in the log (compaction
 *   replaces ranges; seqs are not renumbered).
 * - Resets empty on session resume, but the escalation chain is NOT lost with
 *   it (F-3): every escalation dispatch is a typed `moa-escalation` followup
 *   whose `{ originSeq, fromTier, toTier }` provenance is durable in the
 *   session log, so a retry turn whose entry is gone restores floor and
 *   retries from that record ({@link EscalationBookkeeping.restoreFromEscalations}).
 * - Invariant violations THROW — they are bugs, not runtime conditions.
 *
 * @module
 */

import type { MessageSource } from '@deepseek-ai/dsh-llm'
import { TIER_COUNT } from './tiers.ts'

/** Typed provenance kind for escalation followups (§3.4). */
export const MOA_ESCALATION_KIND = 'moa-escalation' as const

/** Module augmentation for the typed followup source (registry.ts precedent). */
declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    moaEscalation: {
      kind: 'moa-escalation'
      originSeq: number
      fromTier: number
      toTier: number
      /** TUI visibility (§3.5): rendered as a notice row, not human input. */
      form?: 'notice'
      summary?: string
    }
  }
}

/** Structural guard for the typed escalation source. */
export function isMoaEscalationMessage(source: MessageSource | undefined | null): boolean {
  if (source === undefined || source === null || typeof source !== 'object') return false
  const s = source as { kind?: unknown; originSeq?: unknown; fromTier?: unknown; toTier?: unknown }
  if (s.kind !== MOA_ESCALATION_KIND) return false
  return typeof s.originSeq === 'number' && typeof s.fromTier === 'number' && typeof s.toTier === 'number'
}

/**
 * Chain validation mode for {@link EscalationBookkeeping.restoreFromEscalations}.
 * `strict`: admission mode — each row's `fromTier` must EQUAL the previous
 * row's `toTier` (byte-identical to the pre-provider-form contract).
 * `monotonic`: provider mode — `fromTier` may equal OR EXCEED the previous
 * row's `toTier` (a climb-above-max serve makes the next escalation's fromTier
 * strictly greater; design §4.4-2(c)(ii)).
 */
export type EscalationChainMode = 'strict' | 'monotonic'

/** Per-origin-seq escalation state (§3.4 guards). */
export interface EscalationState {
  tierFloor: number
  retriesUsed: number
}

/**
 * Session-keyed holder of escalation bookkeeping (§4.6 session-keying
 * inventory, S3): the singleton stores migrate to `(sessionId, originSeq)`
 * keys. Each session owns its own {@link EscalationBookkeeping}; origin seqs
 * are per-session log positions, so two sessions sharing a seq number can
 * never collide. A provider-form session state already carries its own
 * per-session instance (created with the state); the admission path reads
 * through this holder.
 */
export class SessionEscalationBookkeeping {
  private readonly sessions = new Map<string, EscalationBookkeeping>()

  /** The bookkeeping of one session (lazily created). */
  forSession(sessionId: string): EscalationBookkeeping {
    let bookkeeping = this.sessions.get(sessionId)
    if (bookkeeping === undefined) {
      bookkeeping = new EscalationBookkeeping()
      this.sessions.set(sessionId, bookkeeping)
    }
    return bookkeeping
  }

  /** Every session that already holds bookkeeping (diagnostics/tests). */
  sessionIds(): string[] {
    return [...this.sessions.keys()]
  }
}

function fail(message: string): never {
  throw new Error(`moa escalation bookkeeping invariant violated: ${message}`)
}

/**
 * Monotonic bookkeeping for one session. Pure data structure; the wiring
 * slice owns the instance lifetime (per session, reset on resume).
 */
export class EscalationBookkeeping {
  private readonly states = new Map<number, EscalationState>()

  /** `floorFor(seq)` — the tier floor, or undefined when unrecorded. */
  floorFor(seq: number): number | undefined {
    return this.states.get(seq)?.tierFloor
  }

  /** The live state entry (or undefined). */
  stateFor(seq: number): EscalationState | undefined {
    const state = this.states.get(seq)
    return state === undefined ? undefined : { ...state }
  }

  /**
   * The escalation chain count of one origin (§4.6 common gates: the retry
   * budget is READ from the booking state per origin, never assumed).
   */
  chainCount(seq: number): number {
    return this.states.get(seq)?.retriesUsed ?? 0
  }

  /**
   * Record the tier floor for an origin seq (classify on the first request,
   * or a higher-tier retry). Never decreases; retriesUsed never decreases.
   */
  recordFloor(seq: number, tier: number): void {
    if (!Number.isInteger(seq) || seq < 0) fail(`invalid origin seq ${seq}`)
    if (!Number.isInteger(tier) || tier < 0) fail(`invalid tier ${tier}`)
    const existing = this.states.get(seq)
    if (existing !== undefined && tier < existing.tierFloor) {
      fail(`tier floor for seq ${seq} would decrease (${existing.tierFloor} → ${tier})`)
    }
    this.states.set(seq, { tierFloor: tier, retriesUsed: existing?.retriesUsed ?? 0 })
  }

  /**
   * Record one escalation retry: the turn moves from the live floor to a
   * HIGHER tier (§3.2 — same-model rungs may be skipped, so the jump is not
   * necessarily one rung), advancing the floor and the retry counter.
   */
  recordRetryUsed(seq: number, fromTier: number, toTier: number): void {
    if (!Number.isInteger(seq) || seq < 0) fail(`invalid origin seq ${seq}`)
    if (!Number.isInteger(fromTier) || !Number.isInteger(toTier)) {
      fail(`non-integer tier (${fromTier} → ${toTier}) for seq ${seq}`)
    }
    if (fromTier < 0 || fromTier >= TIER_COUNT || toTier < 0 || toTier >= TIER_COUNT) {
      fail(`tier out of range (${fromTier} → ${toTier}) for seq ${seq}`)
    }
    const existing = this.states.get(seq)
    const floor = existing?.tierFloor ?? fromTier
    if (fromTier !== floor) fail(`fromTier ${fromTier} ≠ live floor ${floor} for seq ${seq}`)
    if (toTier <= floor) fail(`toTier ${toTier} does not exceed the live floor ${floor} for seq ${seq}`)
    const retriesUsed = (existing?.retriesUsed ?? 0) + 1
    this.states.set(seq, { tierFloor: toTier, retriesUsed })
  }

  /**
   * F-3: rebuild one origin's entry from durable `moa-escalation` followups
   * (the in-memory entry is lost on crash/resume; the followups are not).
   * Floor = highest `toTier` recorded, retries = number of escalations
   * (at least one: the caller is serving a retry turn). Idempotent and
   * monotonic: never lowers a live floor or a live retry count. Throws on a
   * malformed record (tier non-integer or outside the ladder) — the caller
   * must refuse to apply it rather than fall back to the launch selection.
   */
  restoreFromEscalations(
    seq: number,
    escalations: readonly { fromTier: number; toTier: number }[],
    mode: EscalationChainMode = 'strict',
  ): void {
    if (!Number.isInteger(seq) || seq < 0) fail(`invalid origin seq ${seq}`)
    if (escalations.length === 0) fail(`no escalation records to restore for seq ${seq}`)
    let floor = -1
    let previousTo: number | undefined
    for (const { fromTier, toTier } of escalations) {
      if (!Number.isInteger(fromTier) || !Number.isInteger(toTier)
        || fromTier < 0 || toTier < 0 || fromTier >= TIER_COUNT || toTier >= TIER_COUNT || toTier <= fromTier) {
        fail(`malformed escalation record (${fromTier} → ${toTier}) for seq ${seq}`)
      }
      if (previousTo !== undefined) {
        // Provider mode (design §4.4-2(c)(ii)) accepts a NON-DECREASING chain
        // (`fromTier` may equal or exceed the previous `toTier`); admission
        // mode keeps the strict adjacency check verbatim.
        const inconsistent = mode === 'monotonic' ? fromTier < previousTo : fromTier !== previousTo
        if (inconsistent) fail(`inconsistent escalation chain (${previousTo} → ${fromTier}) for seq ${seq}`)
      }
      previousTo = toTier
      floor = Math.max(floor, toTier)
    }
    const existing = this.states.get(seq)
    this.states.set(seq, {
      tierFloor: Math.max(floor, existing?.tierFloor ?? 0),
      retriesUsed: Math.max(escalations.length, existing?.retriesUsed ?? 0),
    })
  }
}
