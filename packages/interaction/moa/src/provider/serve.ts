/**
 * The consume half of the provider-form state machine (§4.4 record lookup,
 * §4.3-7 publish transition, §4.5 walk/terminals, §4.4-2(c) FORWARD-FLOOR):
 * `resolveServe`, the transition-verdict consultation, the per-kind consume
 * paths, publish-once and the silent fallbacks. Split out of `pending.ts` for
 * the repo file-size gate.
 *
 * @module
 */

import { EscalationBookkeeping } from '../state.ts'
import { isSubagentAgent } from '../agent-scope.ts'
import { TIER_ALIASES } from '../tiers.ts'
import { authorityVerdict, runRecovery } from './recovery.ts'
import {
  createSessionState,
  walkServableRung,
  type ProviderFallbackReason,
  type ProviderPendingDeps,
  type ProviderRecordKind,
  type ProviderRouteResolution,
  type ProviderRouteRow,
  type ProviderServeReason,
  type ProviderServeResolution,
  type ProviderSessionState,
  type ProviderTerminalFailure,
  type ProviderTurnDecision,
  type ProviderTurnRecord,
  type TierRoute,
} from './pending-types.ts'

/** The shared host handed to the serve engine by `ProviderPendingState`. */
export interface ProviderServeHost {
  readonly sessions: Map<string, ProviderSessionState>
  readonly controllers: WeakMap<ProviderTurnRecord, AbortController>
  readonly deps: ProviderPendingDeps
  warn(message: string): void
  warnOnce(state: ProviderSessionState, key: string, message: string): void
}

/** Warn-once per process for the self-route terminal (§4.5). */
let selfRouteWarned = false

export class ProviderServeEngine {
  constructor(private readonly host: ProviderServeHost) {}

  private get sessions(): Map<string, ProviderSessionState> {
    return this.host.sessions
  }

  private get deps(): ProviderPendingDeps {
    return this.host.deps
  }

  /**
   * Resolve one stream request into the tier to forward (or a named terminal).
   * Purpose-gated auxiliary requests and sessionless calls never reach here.
   */
  async resolveServe(sessionId: string | undefined): Promise<ProviderServeResolution> {
    if (sessionId === undefined) return this.fallbackResolution(-1, false, 'no-claim')
    let state = this.sessions.get(sessionId)
    if (state === undefined) {
      // Stream-first state: the unknown-T rule applies until the first claim
      // binds T (recovery is deferred to the binding claim).
      state = createSessionState(sessionId, new EscalationBookkeeping())
      this.sessions.set(sessionId, state)
    }
    if (state.claiming !== undefined) {
      await state.claiming
      const current = this.sessions.get(sessionId)
      if (current === undefined) {
        state = createSessionState(sessionId, new EscalationBookkeeping())
        this.sessions.set(sessionId, state)
      } else {
        state = current
      }
    }
    // Observer-created states run recovery at the earlier of first claim / first consume.
    if (!state.recoveryDone && state.lastSeenTurn !== undefined) {
      await runRecovery(state, state.lastSeenTurn, this.deps)
    }
    const turn = state.lastSeenTurn
    if (turn === undefined) return this.fallbackResolution(-1, false, 'no-claim')
    let record = state.records.get(turn)
    if (record === undefined) return this.fallbackResolution(-1, false, 'no-claim')
    if (record.origin === 'transition' && record.disposition === 'open' && record.recoveryConsulted !== true) {
      // An observer-origin record is NEVER fast-pathed blind: the composite
      // verdict is consulted BEFORE its first forward.
      record.recoveryConsulted = true
      record = this.consultTransitionVerdict(state, turn, record)
    }
    return this.serveRecord(state, record, turn)
  }

  /** Composite verdict application before a transition record's first forward. */
  private consultTransitionVerdict(
    state: ProviderSessionState,
    turn: number,
    record: ProviderTurnRecord,
  ): ProviderTurnRecord {
    const verdict = authorityVerdict(state, turn)
    if (verdict.kind === 'clean') return record
    let replacement: ProviderTurnRecord
    if (verdict.kind === 'refusal') {
      this.host.warnOnce(state, 'authority-refusal', `moa: durable refusal for turn ${turn}; replaying MOA_FLOOR_UNRESTORABLE with no new rows`)
      replacement = { kind: 'refusal', disposition: 'open', failure: 'MOA_FLOOR_UNRESTORABLE' }
    } else if (verdict.kind === 'authority-error') {
      this.host.warnOnce(state, 'authority-error', `moa: publication authority unreadable for turn ${turn}; serving the silent fallback`)
      replacement = { kind: 'passthrough', disposition: 'consumed-silent' }
    } else if (verdict.kind === 'decision') {
      replacement = { kind: 'passthrough', disposition: 'consumed-silent', decision: { tier: verdict.tier, servedRoute: verdict.servedRoute } }
    } else {
      this.host.warnOnce(state, 'status-only', `moa: status-row-only authority for turn ${turn}; serving the silent fallback`)
      replacement = { kind: 'passthrough', disposition: 'consumed-silent', decision: { tier: this.deps.fallbackTier(), fallbackReason: 'no-claim' } }
    }
    record.disposition = 'suppressed'
    this.host.controllers.get(record)?.abort()
    state.records.set(turn, replacement)
    return replacement
  }

  private async serveRecord(
    state: ProviderSessionState,
    record: ProviderTurnRecord,
    turn: number,
  ): Promise<ProviderServeResolution> {
    const kind: ProviderRecordKind = record.kind
    switch (kind) {
      case 'refusal':
        return this.consumeRefusal(state, record, turn)
      case 'classify':
        return this.consumeClassify(state, record, turn)
      case 'floor':
        return this.consumeFloor(state, record, turn)
      case 'passthrough':
        return this.consumePassthrough(state, record, turn)
    }
  }

  /** The live floor: max(frozen route, bound floor, bookkeeping floor), never below 0. */
  private liveFloorFor(state: ProviderSessionState, record: ProviderTurnRecord): number {
    const decision = record.decision
    const originSeq = record.originSeq ?? decision?.originSeq
    const bookkeepingFloor = originSeq === undefined ? undefined : state.bookkeeping.floorFor(originSeq)
    let floor = 0
    if (decision?.servedRoute !== undefined) floor = Math.max(floor, decision.tier)
    if (decision?.floorTier !== undefined) floor = Math.max(floor, decision.floorTier)
    if (bookkeepingFloor !== undefined) floor = Math.max(floor, bookkeepingFloor)
    return floor
  }

  /**
   * FORWARD-FLOOR (§4.4-2(c)): every decision forward records the rung it
   * actually served into escalation bookkeeping (`recordFloor(originSeq,
   * servedTier)` — monotonic, preserves retriesUsed) and re-settles
   * `tierFor(sessionId, turn)` to that same rung (published retry-chain turns;
   * a silent resume stays unmarked).
   */
  private forwardFloorUpdate(state: ProviderSessionState, record: ProviderTurnRecord, turn: number, servedTier: number): void {
    const originSeq = record.originSeq ?? record.decision?.originSeq
    if (originSeq !== undefined) state.bookkeeping.recordFloor(originSeq, servedTier)
    if ((record.kind === 'classify' || record.kind === 'floor') && record.disposition === 'consumed-published') {
      state.tiers.set(turn, servedTier)
    }
  }

  /** Silent turns never mark tierFor; a bound origin still records the live floor. */
  private forwardSilentFloorUpdate(state: ProviderSessionState, record: ProviderTurnRecord, servedTier: number): void {
    const originSeq = record.originSeq ?? record.decision?.originSeq
    if (originSeq !== undefined) state.bookkeeping.recordFloor(originSeq, servedTier)
  }

  /**
   * The publish transition (§4.3-7), exactly once per turn in one synchronous
   * section, guarded by `postedTurns`: freeze the served outcome, write
   * tierFor, queue the status row, append the route row, mark consumed-published.
   */
  private publishOnce(
    state: ProviderSessionState,
    record: ProviderTurnRecord,
    turn: number,
    outcome: { tier: number; route: TierRoute; cacheSource: 'claim' | 'floor'; fallbackReason?: ProviderFallbackReason },
  ): boolean {
    if (state.postedTurns.has(turn)) {
      this.host.warnOnce(state, `publish-repeat:${turn}`, `moa: duplicate publish attempt for turn ${turn} suppressed`)
      if (record.disposition === 'open') record.disposition = 'consumed-silent'
      return false
    }
    const decision: ProviderTurnDecision = {
      turn,
      tier: outcome.tier,
      servedRoute: outcome.route,
      cacheSource: outcome.cacheSource,
    }
    if (outcome.fallbackReason !== undefined) decision.fallbackReason = outcome.fallbackReason
    record.decision = decision
    record.disposition = 'consumed-published'
    state.postedTurns.add(turn)
    state.tiers.set(turn, outcome.tier)
    const scope = isSubagentAgent(state.agent) ? 'child' : undefined
    this.deps.publish?.statusRow?.({
      kind: 'moa',
      via: 'provider',
      sessionId: state.sessionId,
      originTurnId: turn,
      tier: outcome.tier,
      model: outcome.route.model,
      text: `moa: routed → ${TIER_ALIASES[outcome.tier] ?? outcome.tier} (${outcome.route.model})`,
    })
    const row: ProviderRouteRow = {
      type: 'route',
      sessionId: state.sessionId,
      via: 'provider',
      originTurnId: turn,
      servedTier: outcome.tier,
      servedProvider: outcome.route.provider,
      servedModel: outcome.route.model,
      cache: outcome.cacheSource,
      bindOk: true,
    }
    if (outcome.fallbackReason !== undefined) row.fallbackReason = outcome.fallbackReason
    if (scope !== undefined) row.scope = scope
    this.deps.publish?.routeRow?.(row)
    return true
  }

  /** Await a pending classification within the consume budget (timeout freezes the fallback). */
  private async awaitClassification(record: ProviderTurnRecord, budgetMs: number): Promise<void> {
    const promise = record.promise
    if (promise === undefined) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), Math.max(0, budgetMs))
    })
    const outcome = await Promise.race([promise.then(() => 'settled' as const), timeout])
    if (timer !== undefined) clearTimeout(timer)
    if (outcome === 'timeout' && record.disposition === 'open') {
      // A deadline crossing freezes the fallback as the classification's decision.
      this.host.controllers.get(record)?.abort()
      record.decision = { tier: this.deps.fallbackTier(), fallbackReason: 'classify-timeout' }
    }
  }

  private routeResolution(
    state: ProviderSessionState,
    record: ProviderTurnRecord,
    turn: number,
    walk: { tier: number; route: TierRoute },
    silent: boolean,
  ): ProviderRouteResolution {
    const decision = record.decision
    const resolution: ProviderRouteResolution = {
      kind: 'route',
      tier: walk.tier,
      route: walk.route,
      turnId: turn,
      bindOk: true,
      silent,
    }
    if (decision?.cacheSource !== undefined) resolution.cache = decision.cacheSource
    if (decision?.fallbackReason !== undefined) resolution.reason = decision.fallbackReason
    const originSeq = record.originSeq ?? decision?.originSeq
    if (originSeq !== undefined) resolution.originSeq = originSeq
    if (isSubagentAgent(state.agent)) resolution.scope = 'child'
    return resolution
  }

  private terminalResolution(failure: ProviderTerminalFailure): ProviderServeResolution {
    if (failure === 'MOA_SELF_ROUTE' && !selfRouteWarned) {
      selfRouteWarned = true
      this.host.warn('moa: resolved tier names provider "moa" (self-route); refusing to forward')
    }
    return { kind: 'terminal', failure }
  }

  /** The silent no-claim/auxiliary fallback: §4.5 fallback tier, no record, no floor. */
  private fallbackResolution(turnId: number, bindOk: boolean, reason: ProviderFallbackReason): ProviderServeResolution {
    const walk = walkServableRung(this.deps.fallbackTier(), 0, (tier) => this.deps.resolveTier(tier))
    if (!walk.ok) return this.terminalResolution(walk.failure)
    return {
      kind: 'route',
      tier: walk.tier,
      route: walk.route,
      turnId,
      bindOk,
      reason,
      silent: true,
    }
  }

  /**
   * Purpose-gated auxiliary requests: served by the §4.5 fallback tier,
   * silently — AUXILIARY PATHS ARE EXEMPT FROM THE FLOOR RULE — never
   * classified, never touching records/postedTurns/status rows even when a
   * valid sessionId is present.
   */
  resolveAuxiliary(): ProviderServeResolution {
    const walk = walkServableRung(this.deps.fallbackTier(), 0, (tier) => this.deps.resolveTier(tier))
    if (!walk.ok) return this.terminalResolution(walk.failure)
    return {
      kind: 'route',
      tier: walk.tier,
      route: walk.route,
      turnId: -1,
      bindOk: false,
      reason: 'auxiliary',
      silent: true,
    }
  }

  private consumeRefusal(
    state: ProviderSessionState,
    record: ProviderTurnRecord,
    turn: number,
  ): ProviderServeResolution {
    if (record.disposition === 'open') {
      if (state.postedTurns.has(turn)) {
        // An authority refusal-shaped match: the route row already exists in
        // the ledger; zero new rows (postedTurns was rebuilt from it).
        this.host.warnOnce(state, `refusal-repeat:${turn}`, `moa: refusal replay for turn ${turn} writes no new route row`)
      } else {
        state.postedTurns.add(turn)
        const refusalRow: ProviderRouteRow = {
          type: 'route',
          sessionId: state.sessionId,
          via: 'provider',
          originTurnId: turn,
          cache: 'floor',
          bindOk: false,
          failure: 'MOA_FLOOR_UNRESTORABLE',
        }
        if (isSubagentAgent(state.agent)) refusalRow.scope = 'child'
        this.deps.publish?.routeRow?.(refusalRow)
      }
      record.disposition = 'consumed-silent'
    }
    return { kind: 'terminal', failure: 'MOA_FLOOR_UNRESTORABLE', turnId: turn }
  }

  private async consumeClassify(
    state: ProviderSessionState,
    record: ProviderTurnRecord,
    turn: number,
  ): Promise<ProviderServeResolution> {
    if (record.disposition === 'suppressed' || record.disposition === 'consumed-silent') {
      return this.silentServe(state, record, turn, record.decision?.fallbackReason ?? 'no-claim')
    }
    if (record.disposition === 'open') {
      await this.awaitClassification(record, this.deps.consumeBudgetMs?.() ?? 8000)
      // Post-await revalidation (§4.3-7): the state object must still be the
      // live one and the record must still be the map's open record.
      if (this.sessions.get(state.sessionId) !== state) return this.resolveServe(state.sessionId)
      if (state.records.get(turn) !== record || record.disposition !== 'open') return this.resolveServe(state.sessionId)
      if (record.decision === undefined) {
        record.decision = { tier: this.deps.fallbackTier(), fallbackReason: 'classify-failed' }
      }
      const decision = record.decision
      const liveFloor = this.liveFloorFor(state, record)
      const walk = walkServableRung(decision.tier, liveFloor, (tier) => this.deps.resolveTier(tier))
      if (!walk.ok) return this.terminalResolution(walk.failure)
      const published = this.publishOnce(state, record, turn, {
        tier: walk.tier,
        route: walk.route,
        cacheSource: 'claim',
        ...(decision.fallbackReason === undefined ? {} : { fallbackReason: decision.fallbackReason }),
      })
      if (!published) return this.silentServe(state, record, turn, decision.fallbackReason ?? 'no-claim')
      this.forwardFloorUpdate(state, record, turn, walk.tier)
      return this.routeResolution(state, record, turn, walk, false)
    }
    // consumed-published: a later-step serve (possibly raised by a late binding).
    const decision = record.decision
    if (decision === undefined) return this.silentServe(state, record, turn, 'classify-failed')
    const liveFloor = this.liveFloorFor(state, record)
    const walk = walkServableRung(decision.tier, liveFloor, (tier) => this.deps.resolveTier(tier))
    if (!walk.ok) return this.terminalResolution(walk.failure)
    this.forwardFloorUpdate(state, record, turn, walk.tier)
    return this.routeResolution(state, record, turn, walk, false)
  }

  private consumeFloor(
    state: ProviderSessionState,
    record: ProviderTurnRecord,
    turn: number,
  ): ProviderServeResolution {
    if (record.disposition === 'suppressed' || record.disposition === 'consumed-silent') {
      return this.silentServe(state, record, turn, record.decision?.fallbackReason ?? 'no-claim')
    }
    const decision = record.decision
    if (decision === undefined) return this.silentServe(state, record, turn, 'no-claim')
    const liveFloor = this.liveFloorFor(state, record)
    if (record.disposition === 'open') {
      const walk = walkServableRung(decision.tier, liveFloor, (tier) => this.deps.resolveTier(tier))
      if (!walk.ok) return this.terminalResolution(walk.failure)
      const published = this.publishOnce(state, record, turn, {
        tier: walk.tier,
        route: walk.route,
        cacheSource: 'floor',
      })
      if (!published) return this.silentServe(state, record, turn, 'no-claim')
      this.forwardFloorUpdate(state, record, turn, walk.tier)
      return this.routeResolution(state, record, turn, walk, false)
    }
    // consumed-published later step: raise to the walk-resolved rung from the LIVE FLOOR.
    const walk = walkServableRung(decision.tier, liveFloor, (tier) => this.deps.resolveTier(tier))
    if (!walk.ok) return this.terminalResolution(walk.failure)
    this.forwardFloorUpdate(state, record, turn, walk.tier)
    return this.routeResolution(state, record, turn, walk, false)
  }

  private consumePassthrough(
    state: ProviderSessionState,
    record: ProviderTurnRecord,
    turn: number,
  ): ProviderServeResolution {
    const suppressed = record.disposition === 'suppressed'
    if (suppressed || record.disposition === 'open' || record.decision === undefined) {
      // The SILENT decision is computed exactly once — the §4.5 fallback tier
      // with reason `no-claim`, FLOOR-SUBJECT like every claim-class serve.
      const fallback = this.deps.fallbackTier()
      const liveFloor = this.liveFloorFor(state, record)
      const walk = walkServableRung(fallback, liveFloor, (tier) => this.deps.resolveTier(tier))
      if (!walk.ok) return this.terminalResolution(walk.failure)
      const bound = record.decision
      const decision: ProviderTurnDecision = {
        turn,
        tier: walk.tier,
        servedRoute: walk.route,
        fallbackReason: bound?.fallbackReason ?? 'no-claim',
      }
      if (bound?.originSeq !== undefined) decision.originSeq = bound.originSeq
      if (bound?.floorTier !== undefined) decision.floorTier = bound.floorTier
      record.decision = decision
      if (!suppressed) record.disposition = 'consumed-silent'
      this.forwardSilentFloorUpdate(state, record, walk.tier)
      return this.routeResolution(state, record, turn, walk, true)
    }
    // Frozen silent decision: later steps RAISE to the LIVE FLOOR (a bound
    // floor after LATE-ESCALATION PROVENANCE BINDING).
    const decision = record.decision
    const liveFloor = this.liveFloorFor(state, record)
    const walk = walkServableRung(decision.tier, liveFloor, (tier) => this.deps.resolveTier(tier))
    if (!walk.ok) return this.terminalResolution(walk.failure)
    this.forwardSilentFloorUpdate(state, record, walk.tier)
    return this.routeResolution(state, record, turn, walk, true)
  }

  /** Suppressed / silent-resume records that are not passthroughs: fallback silently. */
  private silentServe(
    state: ProviderSessionState,
    record: ProviderTurnRecord,
    turn: number,
    reason: ProviderServeReason,
  ): ProviderServeResolution {
    const fallback = this.deps.fallbackTier()
    const liveFloor = this.liveFloorFor(state, record)
    const walk = walkServableRung(fallback, liveFloor, (tier) => this.deps.resolveTier(tier))
    if (!walk.ok) return this.terminalResolution(walk.failure)
    const resolution: ProviderRouteResolution = {
      kind: 'route',
      tier: walk.tier,
      route: walk.route,
      turnId: turn,
      bindOk: true,
      reason,
      silent: true,
    }
    if (isSubagentAgent(state.agent)) resolution.scope = 'child'
    return resolution
  }
}
