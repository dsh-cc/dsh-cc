/**
 * Claim-path helpers of the provider-form state machine (restore pass,
 * silent-resume record construction, original-claim text reading) — split
 * out of `pending.ts` for the repo file-size gate.
 *
 * @module
 */

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { restoreEscalationFloor, type OpeningSource } from '../escalation-restore.ts'
import { isMoaEscalationMessage } from '../state.ts'
import type {
  ProviderPendingDeps,
  ProviderSessionState,
  ProviderTurnDecision,
  ProviderTurnRecord,
  TierRoute,
} from './pending-types.ts'

/** Run the session-scoped restore pass for an escalation-class claim (provider mode). */
export function restoreForClaim(
  state: ProviderSessionState,
  agent: unknown,
  message: UserMessage,
  deps: ProviderPendingDeps,
): number | undefined {
  const source = message.source
  if (!isMoaEscalationMessage(source)) return undefined
  const opening = source as unknown as OpeningSource
  // §4.4-2(c)(iv) RESTART FLOOR PRESERVATION: the restore pass folds this
  // origin's durable decision serve rows (recovery's memoized read; the
  // originSeq strict-equality filter lives in the helper).
  const recovery = state.recovery
  const serveRows = recovery?.serve.status === 'ok' ? recovery.serve.rows : undefined
  return restoreEscalationFloor(
    state.bookkeeping,
    agent,
    opening,
    (text) => deps.warn?.(text),
    'monotonic',
    serveRows,
  )
}

/** A silent-resume/silent-fallback record born directly at `consumed-silent`. */
export function buildSilentResume(
  state: ProviderSessionState,
  agent: unknown,
  message: UserMessage,
  tier: number | undefined,
  route: TierRoute | undefined,
  deps: ProviderPendingDeps,
): ProviderTurnRecord {
  const escalation = isMoaEscalationMessage(message.source)
  const originSeq = escalation ? (message.source as unknown as OpeningSource).originSeq : undefined
  const floor = escalation ? restoreForClaim(state, agent, message, deps) : undefined
  const decision: ProviderTurnDecision = tier === undefined
    ? { tier: deps.fallbackTier(), fallbackReason: 'no-claim' }
    : { tier, ...(route === undefined ? {} : { servedRoute: route }) }
  if (floor !== undefined && originSeq !== undefined) {
    decision.originSeq = originSeq
    decision.floorTier = floor
  }
  return {
    kind: 'passthrough',
    disposition: 'consumed-silent',
    decision,
    ...(originSeq === undefined ? {} : { originSeq }),
  }
}

/** The original user text of an escalation origin (judge input reading). */
export function originClaimText(agent: unknown, originSeq: number): string | undefined {
  const session = (agent as { session?: { snapshotEvents?: () => readonly unknown[] } } | undefined)?.session
  if (typeof session?.snapshotEvents !== 'function') return undefined
  let events: readonly unknown[]
  try {
    events = session.snapshotEvents()
  } catch {
    return undefined
  }
  for (const event of events) {
    const candidate = event as {
      seq?: unknown
      type?: unknown
      data?: { id?: unknown; content?: unknown; source?: { kind?: unknown } }
    }
    if (candidate.type !== 'user/message' || candidate.seq !== originSeq) continue
    if (candidate.data?.source?.kind !== 'user') continue
    const content = candidate.data.content
    if (!Array.isArray(content)) continue
    const text = content
      .map((block) => {
        const shape = block as { type?: unknown; text?: unknown }
        return shape.type === 'text' && typeof shape.text === 'string' ? shape.text : ''
      })
      .filter((part) => part.length > 0)
      .join('\n')
    if (text.length > 0) return text
  }
  return undefined
}
