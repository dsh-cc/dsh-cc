/**
 * Provider-form per-session state machine (§4.3–§4.4 of the moa-provider-form
 * design, docs/plans/2026-12-22-moa-provider-form.md): the claim-time half —
 * claim-time gate, turn-open latching with turn records, stale-claim
 * rejection, the provenance-class latch, the recovery precedence carve, the
 * late-escalation provenance binding and the transition-turn observer — plus
 * the shared state accessors. The consume half lives in `serve.ts`, the
 * recovery readers glue in `recovery.ts`, and the types/pure helpers in
 * `pending-types.ts` (file-size gate split; `pending.ts` remains the entry
 * point importers use). Nothing here reaches admission-mode runtime state.
 *
 * @module
 */

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { OpeningSource } from '../escalation-restore.ts'
import { EscalationBookkeeping, isMoaEscalationMessage } from '../state.ts'
import { textOf } from '../router-tiers.ts'
import { buildSilentResume, originClaimText, restoreForClaim } from './claim-helpers.ts'
import { authorityVerdict, runRecovery } from './recovery.ts'
import { ProviderServeEngine } from './serve.ts'
import {
  CLASS_RANK,
  createSessionState,
  isFrozenRecord,
  isMoaSelection,
  provenanceClassOf,
  recordClassOf,
  sessionIdOf,
  sourceKindOf,
  type ProviderPendingDeps,
  type ProviderServeResolution,
  type ProviderSessionState,
  type ProviderTurnRecord,
} from './pending-types.ts'

export type {
  AuthorityRead,
  AuthorityVerdict,
  OpeningClassificationOutcome,
  ProviderAuthorityReaders,
  ProviderDisposition,
  ProviderFallbackReason,
  ProviderLastClaim,
  ProviderPendingDeps,
  ProviderPublishSink,
  ProviderRecordKind,
  ProviderRecoveryState,
  ProviderRouteResolution,
  ProviderRouteRow,
  ProviderServeReason,
  ProviderServeResolution,
  ProviderServeRow,
  ProviderSessionState,
  ProviderStatusRow,
  ProviderTerminalFailure,
  ProviderTurnDecision,
  ProviderTurnRecord,
  RecoveryRouteEvidence,
  RecoveryServeEvidence,
  RecoveryStatusEvidence,
  RungWalkResult,
  TierRoute,
} from './pending-types.ts'
export { walkServableRung } from './pending-types.ts'

/**
 * The per-session provider-form state machine. One instance serves every
 * session; each session's state is keyed by its session id (§4.4's
 * turn-anchored lookup).
 */
export class ProviderPendingState {
  private readonly sessions = new Map<string, ProviderSessionState>()
  private readonly controllers = new WeakMap<ProviderTurnRecord, AbortController>()
  /** Last observed provider per session (live selection observer). */
  private readonly observedSelections = new Map<string, string>()
  /** `selectionChangeToMoaTurn` marker, LAST-wins on repeated changes. */
  private readonly transitionMarkers = new Map<string, number>()
  private readonly serve: ProviderServeEngine

  constructor(private readonly deps: ProviderPendingDeps) {
    this.serve = new ProviderServeEngine({
      sessions: this.sessions,
      controllers: this.controllers,
      deps,
      warn: (message) => this.warn(message),
      warnOnce: (state, key, message) => this.warnOnce(state, key, message),
    })
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private warn(message: string): void {
    this.deps.warn?.(message)
  }

  private warnOnce(state: ProviderSessionState, key: string, message: string): void {
    if (state.warned.has(key)) return
    state.warned.add(key)
    this.warn(message)
  }

  /** The live provider-form state for a session (observability/tests). */
  stateFor(sessionId: string): ProviderSessionState | undefined {
    return this.sessions.get(sessionId)
  }

  /** One turn's live record (observability/tests). */
  recordFor(sessionId: string, turn: number): ProviderTurnRecord | undefined {
    return this.sessions.get(sessionId)?.records.get(turn)
  }

  /** `tierFor(sessionId, turn)` — the effective tier for a provider-marked turn. */
  tierFor(sessionId: string, turn: number): number | undefined {
    return this.sessions.get(sessionId)?.tiers.get(turn)
  }

  /** The session's escalation bookkeeping (FORWARD-FLOOR target). */
  bookkeeping(sessionId: string): EscalationBookkeeping | undefined {
    return this.sessions.get(sessionId)?.bookkeeping
  }

  /** The live `selectionChangeToMoaTurn` marker for a session, when recorded. */
  selectionChangeToMoaTurn(sessionId: string): number | undefined {
    return this.transitionMarkers.get(sessionId)
  }

  /**
   * The `agent/inbox/claimed` handler for the provider gate. Admission-mode
   * sessions never reach here (their current pair is not the moa route).
   */
  noteClaimed(agent: unknown, message: UserMessage, turn: number): Promise<void> {
    const task = this.handleClaim(agent, message, turn).catch((error: unknown) => {
      this.warn(`moa: provider-form claim handling failed (${error instanceof Error ? error.message : String(error)})`)
    })
    const sessionId = sessionIdOf(agent)
    if (sessionId !== undefined) {
      const state = this.sessions.get(sessionId)
      if (state !== undefined) {
        state.claiming = task
        const clear = (): void => {
          if (state.claiming === task) state.claiming = undefined
        }
        void task.then(clear, clear)
      }
    }
    return task
  }

  private async handleClaim(agent: unknown, message: UserMessage, turn: number): Promise<void> {
    const sessionId = sessionIdOf(agent)
    if (sessionId === undefined) return
    if (!isMoaSelection(agent)) {
      // The live selection is not the moa route: admission/other routes are
      // untouched; any provider-form state from an earlier leg is dropped.
      this.dropSession(sessionId)
      return
    }
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      state = this.newState(sessionId)
      this.sessions.set(sessionId, state)
    }
    state.agent = agent
    // Stale-claim rejection BEFORE any write (§4.3-2, rule 1's write order):
    // a turn < lastSeenTurn claim never mutates state — lastClaim included.
    if (state.lastSeenTurn !== undefined && turn < state.lastSeenTurn) return
    state.lastClaim = { turn, text: textOf(message), kind: sourceKindOf(message), at: this.now() }
    // Turn-open latching: turn > lastSeenTurn (or the first claim of a state).
    const turnOpening = state.lastSeenTurn === undefined || turn > state.lastSeenTurn
    if (turnOpening) {
      if (state.lastSeenTurn !== undefined) this.retire(state, turn)
      state.lastSeenTurn = turn
    }
    // Recovery (a)+(b): exactly once per state lifetime, at the binding claim
    // and BEFORE any record creation on the claim-created path (§4.4-2).
    if (!state.recoveryDone) await runRecovery(state, turn, this.deps)
    if (turnOpening) {
      if (this.applyClaimRecovery(state, agent, message, turn)) return
      this.createByProvenance(state, agent, message, turn)
      return
    }
    this.handleSameTurnClaim(state, agent, message, turn)
  }

  private newState(sessionId: string): ProviderSessionState {
    return createSessionState(sessionId, new EscalationBookkeeping())
  }

  /** Retire turns below the live+previous window and abort superseded work. */
  private retire(state: ProviderSessionState, newTurn: number): void {
    const keepFrom = newTurn - 1
    for (const [turn, record] of [...state.records]) {
      if (turn < keepFrom) {
        if (record.disposition === 'open') this.suppressRecord(record)
        state.records.delete(turn)
      } else if (turn < newTurn && record.disposition === 'open') {
        // The previous turn's entry is kept for conclusion-tail readers, but
        // an open classification is superseded by the new latch.
        this.suppressRecord(record)
      }
    }
    for (const turn of [...state.postedTurns]) if (turn < keepFrom) state.postedTurns.delete(turn)
    for (const turn of [...state.tiers.keys()]) if (turn < keepFrom) state.tiers.delete(turn)
  }

  private suppressRecord(record: ProviderTurnRecord): void {
    record.disposition = 'suppressed'
    this.controllers.get(record)?.abort()
  }

  /** Switch-away/dispose purge: the session's provider-form state is dropped whole. */
  dropSession(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return
    for (const record of state.records.values()) this.suppressRecord(record)
    state.generation += 1
    this.sessions.delete(sessionId)
  }

  /** `session/disposed` abort: every open record becomes suppressed (state kept). */
  suppressSession(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (state === undefined) return
    for (const record of state.records.values()) {
      if (record.disposition === 'open') this.suppressRecord(record)
    }
  }

  /**
   * The live selection observer entry: a live change INTO the moa route at an
   * ACTIVE turn creates the transition `passthrough` record and seeds
   * `lastSeenTurn`; an IDLE selection only records the marker (no record);
   * leaving the moa route drops the session's state entirely.
   */
  observeSelection(
    agent: unknown,
    selection: { provider?: string | undefined; model?: string | undefined } | undefined,
    opts: { turn?: number | undefined; active?: boolean | undefined } = {},
  ): void {
    const sessionId = sessionIdOf(agent)
    if (sessionId === undefined) return
    const provider = selection?.provider
    const previous = this.observedSelections.get(sessionId)
    if (provider === 'moa') {
      if (previous !== undefined && previous !== 'moa') {
        if (opts.turn !== undefined) this.transitionMarkers.set(sessionId, opts.turn)
        if (opts.active === true && opts.turn !== undefined) this.openTransitionTurn(sessionId, agent, opts.turn)
      }
      this.observedSelections.set(sessionId, provider)
      return
    }
    if (previous === 'moa') {
      this.dropSession(sessionId)
      this.transitionMarkers.delete(sessionId)
    }
    if (provider === undefined) this.observedSelections.delete(sessionId)
    else this.observedSelections.set(sessionId, provider)
  }

  private openTransitionTurn(sessionId: string, agent: unknown, turn: number): void {
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      state = this.newState(sessionId)
      this.sessions.set(sessionId, state)
    }
    if (state.lastSeenTurn === undefined || turn > state.lastSeenTurn) {
      if (state.lastSeenTurn !== undefined) this.retire(state, turn)
      state.lastSeenTurn = turn
      if (!state.records.has(turn)) {
        state.records.set(turn, { kind: 'passthrough', disposition: 'open', origin: 'transition' })
      }
    }
    if (state.agent === undefined) state.agent = agent
  }

  /** Apply the recovery verdict at a turn-opening claim; true = record created. */
  private applyClaimRecovery(state: ProviderSessionState, agent: unknown, message: UserMessage, turn: number): boolean {
    const verdict = authorityVerdict(state, turn)
    if (verdict.kind === 'refusal') {
      this.warnOnce(state, 'authority-refusal', `moa: durable refusal for turn ${turn}; replaying MOA_FLOOR_UNRESTORABLE with no new rows`)
      state.records.set(turn, { kind: 'refusal', disposition: 'open', failure: 'MOA_FLOOR_UNRESTORABLE' })
      return true
    }
    if (verdict.kind === 'authority-error') {
      this.warnOnce(state, 'authority-error', `moa: publication authority unreadable for turn ${turn}; serving the silent fallback`)
      state.records.set(turn, { kind: 'passthrough', disposition: 'consumed-silent' })
      return true
    }
    if (verdict.kind === 'decision') {
      state.records.set(turn, buildSilentResume(state, agent, message, verdict.tier, verdict.servedRoute, this.deps))
      return true
    }
    if (verdict.kind === 'status-only') {
      this.warnOnce(state, 'status-only', `moa: status-row-only authority for turn ${turn}; serving the silent fallback`)
      state.records.set(turn, buildSilentResume(state, agent, message, undefined, undefined, this.deps))
      return true
    }
    return false
  }

  /** Provenance-class record creation at a turn-opening claim (§4.3-3). */
  private createByProvenance(state: ProviderSessionState, agent: unknown, message: UserMessage, turn: number): void {
    const source = message.source
    if (isMoaEscalationMessage(source)) {
      const opening = source as unknown as OpeningSource
      const floor = restoreForClaim(state, agent, message, this.deps)
      if (floor === undefined) {
        // Empty floor: the refusal birth (publishes exactly one route row on consume).
        state.records.set(turn, { kind: 'refusal', disposition: 'open', failure: 'MOA_FLOOR_UNRESTORABLE' })
        return
      }
      state.records.set(turn, {
        kind: 'floor',
        disposition: 'open',
        decision: { tier: floor },
        originSeq: opening.originSeq,
        claimText: originClaimText(agent, opening.originSeq) ?? textOf(message),
      })
      return
    }
    if ((source as { kind?: unknown } | undefined)?.kind !== 'user') {
      state.records.set(turn, { kind: 'passthrough', disposition: 'open' })
      return
    }
    const text = textOf(message)
    if (text.trim().length === 0) {
      // Image-only (empty canonical text) opening: nothing to classify.
      state.records.set(turn, { kind: 'passthrough', disposition: 'open' })
      return
    }
    const record: ProviderTurnRecord = {
      kind: 'classify',
      disposition: 'open',
      claimText: text,
      claimMessageId: String(message.id),
    }
    const token = ++state.tokenCounter
    record.token = token
    state.records.set(turn, record)
    this.startClassification(record, message)
  }

  /** Start the detached budgeted classification for a classify record. */
  private startClassification(record: ProviderTurnRecord, message: UserMessage): void {
    const controller = new AbortController()
    this.controllers.set(record, controller)
    const token = record.token
    const promise = (async (): Promise<void> => {
      let outcome: { tier: number | undefined; failure?: string }
      try {
        outcome = await this.deps.classify(controller.signal, message)
      } catch {
        outcome = { tier: undefined, failure: 'error' }
      }
      // Survivorship (§4.3-8): settle into the record only while the token
      // matches and the disposition is still open; any other settle is dropped
      // entirely and its controller is aborted.
      if (record.token !== token || record.disposition !== 'open') {
        controller.abort()
        return
      }
      if (outcome.tier === undefined) {
        record.decision = {
          tier: this.deps.fallbackTier(),
          ...(outcome.failure === 'timeout' ? { fallbackReason: 'classify-timeout' as const } : { fallbackReason: 'classify-failed' as const }),
        }
      } else {
        record.decision = { tier: outcome.tier }
      }
    })()
    record.promise = promise
  }

  /** Same-turn claims: precedence replacement or the escalation carve. */
  private handleSameTurnClaim(state: ProviderSessionState, agent: unknown, message: UserMessage, turn: number): void {
    const existing = state.records.get(turn)
    if (isMoaEscalationMessage(message.source)) {
      this.lateEscalationClaim(state, agent, message, turn, existing)
      return
    }
    if (existing === undefined) {
      // A seeded turn with no record (defensive): plain provenance latch.
      this.createByProvenance(state, agent, message, turn)
      return
    }
    // Transition-origin records are immune to textual replacement; a record
    // whose disposition left `open` is never reopened or replaced.
    if (existing.origin === 'transition') return
    if (existing.disposition !== 'open') return
    const candidate = provenanceClassOf(message)
    const live = recordClassOf(existing)
    const replaces = (candidate === 'classify' && live === 'classify')
      || CLASS_RANK[candidate] > CLASS_RANK[live]
    if (!replaces) return
    // Any pending classification of the replaced record is aborted.
    this.suppressRecord(existing)
    this.createByProvenance(state, agent, message, turn)
  }

  /**
   * The escalation provenance carve, in freeze-state order and restore-checked
   * (§4.3-3/§4.4-2(c)): frozen ⇒ raise-and-keep (restorable) or
   * frozen-continue (unrestorable); nothing frozen ⇒ the composite verdict
   * first, and only a publish-capable outcome produces a fresh floor/refusal.
   */
  private lateEscalationClaim(
    state: ProviderSessionState,
    agent: unknown,
    message: UserMessage,
    turn: number,
    existing: ProviderTurnRecord | undefined,
  ): void {
    if (existing === undefined) {
      this.createByProvenance(state, agent, message, turn)
      return
    }
    const opening = message.source as unknown as OpeningSource
    if (isFrozenRecord(existing)) {
      // On ANY frozen record the claim NEXT runs the restore check. A
      // successful restore performs the LATE-ESCALATION PROVENANCE BINDING
      // write (the record's kind/origin/publication preserved verbatim); a
      // failed restore performs NOTHING (frozen-continue).
      const floor = restoreForClaim(state, agent, message, this.deps)
      if (floor === undefined) {
        // Frozen-continue: the frozen outcome keeps serving (log + warn-once).
        this.warnOnce(state, `frozen-unrestorable:${turn}`, `moa: escalation floor unrestorable on frozen turn ${turn}; the frozen outcome continues`)
        return
      }
      const prior = existing.decision ?? { tier: floor }
      existing.decision = { ...prior, originSeq: opening.originSeq, floorTier: floor }
      existing.originSeq = opening.originSeq
      return
    }
    // Nothing frozen: the per-turn composite verdict decides.
    const verdict = authorityVerdict(state, turn)
    if (verdict.kind === 'refusal') {
      this.warnOnce(state, 'authority-refusal', `moa: durable refusal for turn ${turn}; replaying MOA_FLOOR_UNRESTORABLE with no new rows`)
      this.replaceRecord(state, existing, { kind: 'refusal', disposition: 'open', failure: 'MOA_FLOOR_UNRESTORABLE' }, turn)
      return
    }
    if (verdict.kind === 'authority-error') {
      this.warnOnce(state, 'authority-error', `moa: publication authority unreadable for turn ${turn}; serving the silent fallback`)
      this.replaceRecord(state, existing, { kind: 'passthrough', disposition: 'consumed-silent' }, turn)
      return
    }
    if (verdict.kind === 'decision') {
      this.replaceRecord(state, existing, buildSilentResume(state, agent, message, verdict.tier, verdict.servedRoute, this.deps), turn)
      return
    }
    if (verdict.kind === 'status-only') {
      this.warnOnce(state, 'status-only', `moa: status-row-only authority for turn ${turn}; serving the silent fallback`)
      this.replaceRecord(state, existing, buildSilentResume(state, agent, message, undefined, undefined, this.deps), turn)
      return
    }
    // clean or restored-floor serve (publish-capable): the provenance class
    // below produces a fresh floor/refusal record — never against an open
    // escalation-class record (equal precedence: no replacement).
    if (CLASS_RANK[recordClassOf(existing)] >= CLASS_RANK.escalation) return
    const floor = restoreForClaim(state, agent, message, this.deps)
    if (floor === undefined) {
      this.replaceRecord(state, existing, { kind: 'refusal', disposition: 'open', failure: 'MOA_FLOOR_UNRESTORABLE' }, turn)
      return
    }
    this.replaceRecord(state, existing, {
      kind: 'floor',
      disposition: 'open',
      decision: { tier: floor },
      originSeq: opening.originSeq,
      claimText: originClaimText(agent, opening.originSeq) ?? textOf(message),
    }, turn)
  }

  private replaceRecord(
    state: ProviderSessionState,
    existing: ProviderTurnRecord,
    replacement: ProviderTurnRecord,
    turn: number,
  ): void {
    if (existing !== replacement) this.suppressRecord(existing)
    state.records.set(turn, replacement)
  }

  /** Resolve one stream request into the tier to forward (or a named terminal). */
  resolveServe(sessionId: string | undefined): Promise<ProviderServeResolution> {
    return this.serve.resolveServe(sessionId)
  }

  /** Purpose-gated auxiliary requests: §4.5 fallback tier, silent, no record interaction. */
  resolveAuxiliary(): ProviderServeResolution {
    return this.serve.resolveAuxiliary()
  }
}

/** Create the per-session provider-form state machine. */
export function createProviderPendingState(deps: ProviderPendingDeps): ProviderPendingState {
  return new ProviderPendingState(deps)
}
