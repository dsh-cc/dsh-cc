/**
 * Provider-form recovery readers glue (§4.4-2(b)/(c)): the once-per-state
 * authority read, the windowed `postedTurns` rebuild and the composite
 * verdict `refusal-shaped match > ANY authority error > decision match >
 * status-only > clean`. Shared by the claim path (`pending.ts`) and the
 * consume path (`serve.ts`).
 *
 * @module
 */

import type {
  AuthorityRead,
  AuthorityVerdict,
  ProviderPendingDeps,
  ProviderRecoveryState,
  ProviderSessionState,
  RecoveryRouteEvidence,
  RecoveryServeEvidence,
  RecoveryStatusEvidence,
} from './pending-types.ts'

/**
 * Recovery (a)+(b), exactly once per state lifetime: restore is collected per
 * escalation claim; the publication-authority rebuild reads both durable
 * authorities at the binding turn, rebuilds `postedTurns` for the recent
 * window and memoizes the evidence for the verdict.
 */
export async function runRecovery(
  state: ProviderSessionState,
  bindingTurn: number,
  deps: ProviderPendingDeps,
): Promise<void> {
  if (state.recoveryDone) return
  state.recoveryDone = true
  let route: AuthorityRead<RecoveryRouteEvidence> = { status: 'empty' }
  let status: AuthorityRead<RecoveryStatusEvidence> = { status: 'empty' }
  let serve: AuthorityRead<RecoveryServeEvidence> = { status: 'empty' }
  const readers = deps.authorities
  if (readers !== undefined) {
    try {
      route = await readers.readRouteRows(state.sessionId)
    } catch {
      route = { status: 'error' }
    }
    try {
      status = await readers.readStatusRows(state.sessionId)
    } catch {
      status = { status: 'error' }
    }
    if (readers.readServeRows !== undefined) {
      try {
        serve = await readers.readServeRows(state.sessionId)
      } catch {
        serve = { status: 'error' }
      }
    }
  }
  const windowFloor = bindingTurn - 1
  const add = (turn: unknown): void => {
    if (typeof turn === 'number' && Number.isInteger(turn) && turn >= windowFloor && turn <= bindingTurn) {
      state.postedTurns.add(turn)
    }
  }
  if (route.status === 'ok') for (const row of route.rows) add(row.originTurnId)
  if (status.status === 'ok') for (const row of status.rows) add(row.originTurnId)
  const recovery: ProviderRecoveryState = { turn: bindingTurn, route, status, serve }
  state.recovery = recovery
}

/** The composite verdict for one turn from the memoized authority evidence. */
export function authorityVerdict(state: ProviderSessionState, turn: number): AuthorityVerdict {
  const recovery = state.recovery
  if (recovery === undefined || recovery.turn !== turn) return { kind: 'clean' }
  const routeRows = recovery.route.status === 'ok' ? recovery.route.rows.filter((row) => row.originTurnId === turn) : []
  const statusRows = recovery.status.status === 'ok' ? recovery.status.rows.filter((row) => row.originTurnId === turn) : []
  if (routeRows.some((row) => row.failure === 'MOA_FLOOR_UNRESTORABLE')) return { kind: 'refusal' }
  if (recovery.route.status === 'error' || recovery.status.status === 'error') return { kind: 'authority-error' }
  const decision = routeRows.find(
    (row) => row.servedTier !== undefined && row.servedProvider !== undefined && row.servedModel !== undefined,
  )
  if (decision !== undefined) {
    return {
      kind: 'decision',
      tier: decision.servedTier as number,
      servedRoute: { provider: decision.servedProvider as string, model: decision.servedModel as string },
    }
  }
  if (statusRows.length > 0) return { kind: 'status-only' }
  return { kind: 'clean' }
}
