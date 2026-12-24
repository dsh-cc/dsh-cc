/**
 * Acceptance judge + escalation orchestration (design §3.3/§3.4/§3.5).
 *
 * Mounted as a capture-only `agent/turn-stopping` listener: the judge NEVER
 * blocks the turn-stopping waterfall. Inputs are captured synchronously
 * (opening text, origin seq, final answer, effect-free fact, stale-guard
 * snapshot), the judge call is dispatched DETACHED, and the listener returns
 * immediately — the verdict acts later, when the loop has already settled
 * idle (hence `agent.followup`, never `agent.inject`: grok r3).
 *
 * Gate: reject iff `P(acceptable) < tau` (never on System One `confidence`).
 * Any call failure fails open (accept, no action). One in-flight escalation
 * per agent (atomic reservation at dispatch, released on completion).
 *
 * @module
 */

import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { ModelRoutes, ResolvedRoute } from '@dsh-cc/model-aliases'
import { appendJsonl } from '@dsh-cc/sidecar-io'
import { capMiddleToTokenBudget, systemoneDecide } from '@dsh-cc/systemone'
import { resolveJudgeRoute } from './judge-route.ts'
import { isSubagentAgent } from './agent-scope.ts'
import { noteMoaSelection } from './runtime-state.ts'
import { MOA_ESCALATION_KIND } from './state.ts'
import { nextDistinctTier, TIER_ALIASES, tierAt } from './tiers.ts'
import type { MoaCore, MoaSettings } from './index.ts'
import { tierRouteVariables, type ArmingValidation, type EnsureArmed } from './router.ts'
import { originSeqByMessageId, createJudgeGates, type JudgeProviderDeps } from './judge-provider.ts'
import { originClaimText } from './provider/claim-helpers.ts'

/** Same crop marker contract as the router (§3.3). */
const CROP_MARKER = '[…truncated…]'

/** moa-local binary acceptance question (ported from the P5 probe corpus). */
export const ACCEPT_QUESTION = {
  type: 'choice',
  instructions: 'Judge whether the assistant answer correctly and adequately addresses the user request.',
  criteria: {
    acceptable: 'the answer is factually correct, addresses the actual request, and would let the user proceed without follow-up',
    unacceptable: 'the answer contains factual errors, buggy code, misses the point of the request, or fails to address it',
  },
} as const

/** Injected seams; every one is optional and degrades fail-open. */
export interface JudgeDeps {
  /** The mounting tree's OWN settings reader (§2.2.1 — never a shared capture). */
  readSettings(): MoaSettings
  /** Pre-step capture read (§3.2), session-keyed (§4.6 inventory). */
  getCapturedOpening(sessionId: string, turnId: number): UserMessage | undefined
  /** The router's decided tier per session turn (admission mode; §4.6 keying). */
  tierFor(sessionId: string, turnId: number): number | undefined
  /** Provider-form seams (§4.6, S3): the mode oracle's provider half. */
  provider?: JudgeProviderDeps | undefined
  /** The `ccModelRoutes` accessor for judge-route resolution. */
  routes?: (() => ModelRoutes | undefined) | undefined
  /** System One gateway facts for the judge route. */
  resolveBackend?: ((route: ResolvedRoute) => { baseURL: string; apiKey?: string } | undefined) | undefined
  /** Injectable fetch for `systemoneDecide` (tests). */
  fetchImpl?: (typeof fetch) | undefined
  /**
   * The router's effort-validated tier `ModelSelection` computation (withTier's
   * re-validation, D3.2). Absent in hand-built rigs → the bare tier pair.
   */
  tierSelection?: ((tier: number, carriedEffort: string | undefined, signal: AbortSignal, sessionId: string) => Promise<ModelSelection | undefined>) | undefined
  /** Escalate rows land here (`<dshHome>/moa/routing.jsonl`). */
  routingLedgerPath?: (() => string | undefined) | undefined
  /** Judge verdict rows land here (`<dshHome>/moa/acceptance.jsonl`). */
  acceptanceLedgerPath?: (() => string | undefined) | undefined
  logger?: { warn(message: string): void } | undefined
  now?: (() => number) | undefined
}

/** Stale-guard snapshot taken synchronously at turn end (§3.4/§6). */
interface JudgeSnapshot {
  turn: number
  originSeq: number
  fromTier: number
  /** The mode oracle's branch (§4.6): admission keeps today's gate set;
   * provider-form substitutes only the `providerMarked` component. */
  mode: 'admission' | 'provider'
  /** Any later genuine user/message or request/header['change'] event ⇒ stale. */
  watermark: number
  /** Identity refs for the fork guard. */
  agent: Agent
  sessionId: string
  /** The turn's final answer text (empty ⇒ judge inapplicable). */
  answer: string
  /** The originating genuine user request text. */
  request: string
  /** Compact digest of the turn's tool receipts (shadow calibration input). */
  receipts: string
}

export interface AcceptanceJudge {
  /** The `agent/turn-stopping` listener: capture + detached dispatch. */
  listener(payload: { agent: Agent; turn: number; signal: AbortSignal }): void
  /** Test seam: whether an escalation is currently in flight for the agent. */
  isInFlight(agent: Agent): boolean
}

/** Structurally readable view of the session events this module folds. */
interface LogEvent {
  seq: number
  type: string
  data: {
    turn?: number
    source?: { kind?: string }
    reason?: string
    content?: { type: string; text?: string }[]
    message?: { content?: { type: string; text?: string }[] }
    name?: string
    arguments?: string
  }
}

export function createAcceptanceJudge(
  core: MoaCore,
  opts: { validation: ArmingValidation; deps: JudgeDeps; ensureArmed?: EnsureArmed | undefined },
): AcceptanceJudge {
  const { arming } = core
  const deps = opts.deps
  const warn = (message: string): void => deps.logger?.warn(message)
  const now = deps.now ?? Date.now
  /** One in-flight escalation per agent (§3.4): keyed by agent reference. */
  const inFlight = new WeakSet<object>()
  /** Log-once keys for provider turns whose durable origin cannot be resolved (§4.6). */
  const originWarned = new Set<string>()

  /**
   * Ledger writes go through one FIFO, so rows land in the order they were
   * enqueued. Without it, an automatic chain races itself: the followup
   * starts the retry turn, whose judge can append its `escalate` row while
   * this judge's two awaited appends are still in flight. Resume rehydration
   * reads the LAST routing.jsonl row (D3.2), so a reordered chain would
   * rehydrate the lower tier and fail the freshness check.
   */
  let ledgerTail: Promise<void> = Promise.resolve()
  const enqueueWrite = (path: string | undefined, row: Record<string, unknown>): Promise<void> => {
    if (path === undefined) return ledgerTail
    ledgerTail = ledgerTail.then(() => appendJsonl(path, row)).catch(() => undefined)
    return ledgerTail
  }
  const logJudge = (row: Record<string, unknown>): Promise<void> =>
    enqueueWrite(deps.acceptanceLedgerPath?.(), { type: 'judge', ts: new Date().toISOString(), ...row })
  const logEscalate = (row: { originSeq: number; fromTier: number; toTier: number }): Promise<void> =>
    enqueueWrite(deps.routingLedgerPath?.(), { type: 'escalate', ts: new Date().toISOString(), ...row })

  /** Plain-text projection of message content blocks. */
  const textBlocks = (content: { type: string; text?: string }[] | undefined): string =>
    (content ?? [])
      .map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
      .filter((text) => text.length > 0)
      .join('\n')

  /**
   * Eligibility to ACT (§3.4 gate; §4.6 composite) — also the shadow record's
   * `eligible` flag (§3.3: would-this-turn-have-been-escalatable). The gates
   * live in `judge-provider.ts` (file-size gate): common gates independent of
   * mode + `(admissionOracle || providerMarked)`.
   */
  const gates = createJudgeGates({ validation: opts.validation, ensureArmed: opts.ensureArmed, arming, core, deps })
  const oracleLadder = gates.oracleLadder
  const bookkeepingFor = gates.bookkeepingFor
  const isEscalatable = gates.isEscalatable

  /** Capture the judge inputs synchronously at turn-stopping. */
  const capture = (payload: { agent: Agent; turn: number }): { snap: JudgeSnapshot; effectFree: boolean } | undefined => {
    const agent = payload.agent
    const session = agent.session as unknown as { snapshotEvents(): readonly unknown[]; seq: number; id: unknown }
    if (session?.snapshotEvents === undefined) return undefined
    const events = session.snapshotEvents() as unknown as LogEvent[]
    const sessionId = String(session.id)
    // The mode oracle's provider half (§4.6): `providerMarked :=` the adapter
    // bound `tierFor(sessionId, turn)` for a provider-form turn.
    const providerTier = deps.provider?.tierFor(sessionId, payload.turn)
    const providerRecord = providerTier === undefined ? undefined : deps.provider?.record(sessionId, payload.turn)
    // Final answer: last assistant/message OF THIS TURN (abort/error turns
    // produce none — never take an older turn's tail message).
    const finalAnswer = events.findLast(
      (event) => event.type === 'assistant/message' && event.data.turn === payload.turn,
    )
    if (finalAnswer === undefined) return undefined
    const answer = textBlocks(finalAnswer.data.message?.content)
    if (answer.length === 0) return undefined
    // Effect-free fact (§3.4): ZERO tool calls in this turn (first and retry
    // turns alike), read from the turn's session events.
    const toolCalls = events.filter((event) => event.type === 'tool/call' && event.data.turn === payload.turn)
    const receipts = toolCalls
      .map((event) => `${event.data.name ?? '?'}(${(event.data.arguments ?? '').slice(0, 200)})`)
      .join('\n')
    let originSeq: number | undefined
    let request: string | undefined
    if (providerTier !== undefined) {
      // PROVIDER-MARKED: judge INPUT comes from the turn RECORD (`claimText`,
      // plus escalation provenance when chained) — the record selection IS
      // the precedence-winning claim, which the shared capture slot cannot
      // express. Retry-origin identity is bound BY MESSAGE ID (§4.6).
      const chained = providerRecord?.originSeq
      if (typeof chained === 'number') {
        originSeq = chained
        request = originClaimText(agent, chained) ?? providerRecord?.claimText
      } else {
        originSeq = originSeqByMessageId(events, providerRecord?.claimMessageId)
        request = providerRecord?.claimText
      }
      if (originSeq === undefined) {
        // NO durable match ⇒ escalation-ineligible with a log-once (never a
        // fabricated origin).
        const key = `${sessionId}\u0000${payload.turn}\u0000${providerRecord?.claimMessageId ?? ''}`
        if (!originWarned.has(key)) {
          originWarned.add(key)
          warn(`moa: provider-form turn ${payload.turn} has no durable user/message for its claim message id; escalation-ineligible`)
        }
        return undefined
      }
      if (request === undefined || request.length === 0) return undefined
    } else {
      const opening = deps.getCapturedOpening(sessionId, payload.turn)
      if (opening === undefined) return undefined
      // Origin seq: the turn's opening user/message HAS been appended by
      // turn-stopping (§3.2). It is the claimed batch's LAST element, but NOT
      // necessarily the log's last user/message — a multi-step turn can append
      // a trailing queued status row after it — so match the capture by text.
      const openingText = textBlocks(opening.content as never)
      if (openingText.length === 0) return undefined
      const lastUser = events.findLast(
        (event) => event.type === 'user/message' && textBlocks(event.data.content) === openingText,
      )
      if (lastUser === undefined) return undefined
      // §3.3.5 origin identity: an escalation followup carries the ORIGINAL
      // request's originSeq. Inheriting it keeps one bookkeeping entry per
      // original request (automatic chains cannot exceed max-escalations), and
      // the judge keeps judging against the original request text, never the
      // status row.
      const openingSource = opening.source as { kind?: string; originSeq?: number } | undefined
      const escalationSeq =
        openingSource?.kind === MOA_ESCALATION_KIND && typeof openingSource.originSeq === 'number'
          ? openingSource.originSeq
          : undefined
      const originalUser =
        escalationSeq === undefined
          ? undefined
          : events.find((event) => event.type === 'user/message' && Number(event.seq) === escalationSeq)
      request =
        escalationSeq === undefined
          ? textBlocks(lastUser.data.content)
          : originalUser === undefined
            ? textBlocks(lastUser.data.content)
            : textBlocks(originalUser.data.content)
      originSeq = escalationSeq ?? Number(lastUser.seq)
    }
    return {
      effectFree: toolCalls.length === 0,
      snap: {
        turn: payload.turn,
        originSeq,
        fromTier: providerTier ?? deps.tierFor(sessionId, payload.turn) ?? -1,
        mode: providerTier === undefined ? 'admission' : 'provider',
        watermark: Number(session.seq),
        agent,
        sessionId,
        answer,
        request,
        receipts,
      },
    }
  }

  /** The stale-result guard (§3.4/§6, critic r4). */
  const isStale = (snap: JudgeSnapshot): string | undefined => {
    let events: LogEvent[]
    try {
      if (String(snap.agent.session.id) !== snap.sessionId) return 'session identity changed (fork)'
      events = snap.agent.session.snapshotEvents() as unknown as LogEvent[]
    } catch {
      return 'agent gone'
    }
    for (const event of events) {
      if (Number(event.seq) < snap.watermark) continue
      // A NEW GENUINE user message invalidates the verdict; the escalation's
      // own typed followup (kind !== 'user') must never trip this (critic r4).
      if (event.type === 'user/message' && event.data.source?.kind === 'user') {
        return 'new genuine user message'
      }
      // A /model change invalidates even if it later switched back: the
      // log-only request/header 'change' event stays in the log (critic r2).
      if (event.type === 'request/header' && event.data.reason === 'change') {
        return 'model changed (/model)'
      }
      // 0.2.2: an explicit /model|/effort write is a DURABLE `model/selection`
      // event (possibly with no request in between — a bare /model never opens
      // a turn). moa's own selects post-date this snapshot's watermark (the
      // escalation select happens AFTER isStale passed), so any selection
      // event in the window is a user write or an older chain's — both stale.
      if (event.type === 'model/selection') {
        return 'model changed (/model)'
      }
    }
    return undefined
  }

  /** Detached verdict pipeline: call → guards → escalate. */
  const judgeAsync = async (snap: JudgeSnapshot, shadow: boolean, eligible: boolean, release: () => void): Promise<void> => {
    const settings = deps.readSettings()
    const startedAt = now()
    let pAcceptable: number | undefined
    let failure: string | undefined
    try {
      const judgeRoute = resolveJudgeRoute(settings.judgeRoute, {
        modelRoutes: deps.routes?.(),
        budgetTokens: settings.classifyBudgetTokens,
      })
      const backend = judgeRoute.ok ? deps.resolveBackend?.(judgeRoute.route) : undefined
      const judgeModel = judgeRoute.ok ? judgeRoute.route.model : undefined
      if (!judgeRoute.ok || backend === undefined || judgeModel === undefined) {
        failure = !judgeRoute.ok ? judgeRoute.reason : backend === undefined ? 'no backend' : 'judge route has no model'
      } else {
        const receiptsPart = snap.receipts.length === 0 ? '' : `\n\nTool receipts:\n${snap.receipts}`
        const state = capMiddleToTokenBudget(
          `User request:\n${snap.request}\n\nFinal answer:\n${snap.answer}${receiptsPart}`,
          settings.classifyBudgetTokens,
          CROP_MARKER,
        )
        const result = await systemoneDecide({
          baseURL: backend.baseURL,
          ...(backend.apiKey === undefined ? {} : { apiKey: backend.apiKey }),
          // Wire model == route.model (never provider-prefixed, never a
          // hardcoded fallback) — see the router's classify site.
          model: judgeModel,
          state,
          questions: { accept: ACCEPT_QUESTION },
          timeoutMs: settings.callBudgetMs,
          ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
        })
        if (!result.ok) {
          failure = `${result.failure}: ${result.reason}`
        } else {
          const p = result.answers.accept?.probabilities?.acceptable
          // Gate ONLY on the per-label probability (never `confidence` —
          // entropy-normalized, not threshold-safe; §3.3).
          if (typeof p !== 'number') failure = 'missing acceptable probability'
          else pAcceptable = p
        }
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }
    const latencyMs = now() - startedAt
    const base = {
      turn: snap.turn,
      originSeq: snap.originSeq,
      tier: TIER_ALIASES[snap.fromTier],
      tau: settings.acceptance.tau,
      shadow,
      eligible,
      latencyMs,
    }
    // Fail-open: ANY call failure accepts (no action) — §3.3.
    if (pAcceptable === undefined) {
      await logJudge({ ...base, pAcceptable: undefined, acted: false, reason: `failure: ${failure ?? 'unknown'}` }).catch(
        () => undefined,
      )
      return
    }
    const rejected = pAcceptable < settings.acceptance.tau
    if (!rejected || shadow) {
      await logJudge({
        ...base,
        pAcceptable,
        acted: false,
        reason: rejected ? 'shadow: would escalate' : 'acceptable',
      }).catch(() => undefined)
      return
    }
    // Stale-result guard before acting (§3.4/§6).
    const staleReason = isStale(snap)
    if (staleReason !== undefined) {
      await logJudge({ ...base, pAcceptable, acted: false, reason: `stale: ${staleReason}` }).catch(() => undefined)
      return
    }
    const toTier = nextDistinctTier(snap.fromTier, oracleLadder(snap.mode))
    if (toTier === undefined) return
    // §4.6 ACT order under provider-form (0): re-check the live selection
    // BEFORE any bookkeeping — departing the moa route vetoes the escalation
    // and logs `stale: selection left moa route` (the durable selection stays
    // whatever the user moved it to).
    if (snap.mode === 'provider' && snap.agent.model.current()?.provider !== 'moa') {
      await logJudge({ ...base, pAcceptable, acted: false, reason: 'stale: selection left moa route' }).catch(() => undefined)
      return
    }
    // §3.2: name the target tier; a skip over same-model rungs renders the
    // compact "escalate → <tier>" form (single line, no parenthetical noise).
    const row =
      toTier === snap.fromTier + 1
        ? `moa: ${tierAt(snap.fromTier) ?? snap.fromTier} → ${tierAt(toTier) ?? toTier}, first answer rejected by judge`
        : `moa: escalate → ${tierAt(toTier) ?? toTier}`
    // §4.6 ACT order (1): the same monotonic recordRetryUsed, keyed
    // `(sessionId, originSeq)` (admission: the session's own bookkeeping).
    try {
      bookkeepingFor(snap).recordRetryUsed(snap.originSeq, snap.fromTier, toTier)
    } catch (error) {
      // Bookkeeping invariant violation = bug; fail-safe (no followup).
      warn(`moa: escalation bookkeeping rejected the retry (${error instanceof Error ? error.message : String(error)})`)
      return
    }
    // The retry is recorded: release the in-flight reservation BEFORE the
    // followup so an automatic retry chain can be judged turn after turn
    // (§3.3.5 limits 1 and 2); the log writes below are not escalation state.
    release()
    if (snap.mode === 'admission') {
      // D3.2 escalation (§4.2 RetryTurn): the judge selects the tier it already
      // computed — select BEFORE the followup, so the retry turn's
      // `preStep`-frozen `model.current()` reads the escalated pair (and a
      // crash/resume in between restores it from the durable selection, F-3).
      // The select is recorded as moa's own write (noteMoaSelection — never
      // disarms). Never a re-classification, by construction. A disarm that
      // landed mid-flight (explicit /model — §6 precedence) vetoes the
      // escalation entirely, mirroring the old request-time transition guard.
      // ADMISSION ORDERING AND SELECT PATH BYTE-IDENTICAL (§4.6).
      if (!opts.validation.ok || !arming.isArmed(snap.sessionId)) {
        await logJudge({ ...base, pAcceptable, acted: false, reason: 'stale: moa disarmed mid-flight' }).catch(() => undefined)
        return
      }
      const toSelection = deps.tierSelection !== undefined
        ? await deps.tierSelection(toTier, snap.agent.model.current()?.reasoningEffort, new AbortController().signal, snap.sessionId)
        : tierRouteVariables(toTier, deps.routes?.())
      if (toSelection !== undefined) {
        snap.agent.model.select(toSelection)
        noteMoaSelection(toSelection, snap.sessionId)
      }
    }
    // §4.6 ACT order under provider-form (2): the same provenance followup
    // dispatch below. (3) NEVER model.select: the durable selection REMAINS
    // `{provider:'moa', model:'moa'}`, so the retry turn's claim passes
    // §4.3's provider gate and reaches the adapter's floor path; the
    // escalated tier is carried exclusively by the recorded floor.
    // Enqueue both rows BEFORE the followup: the followup starts the retry
    // turn, and that turn's judge must append after this escalation's rows.
    const logged = Promise.all([
      logJudge({ ...base, pAcceptable, acted: true, reason: 'escalated' }),
      logEscalate({ originSeq: snap.originSeq, fromTier: snap.fromTier, toTier }),
    ])
    // The typed followup IS the visible escalation status row (§3.5 single
    // row): durable user/message, moa-escalation provenance, form notice —
    // never a raw re-send of the user text with source.kind 'user' (that
    // would re-trigger classification and reset bookkeeping).
    snap.agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: row }],
        source: {
          kind: MOA_ESCALATION_KIND,
          originSeq: snap.originSeq,
          fromTier: snap.fromTier,
          toTier,
          form: 'notice',
          summary: row,
        },
      }),
    )
    await logged
  }

  return {
    listener: (payload) => {
      try {
        const settings = deps.readSettings()
        const act = settings.acceptance.enabled === true
        const shadow = !act && settings.acceptance.shadow === true
        if (!act && !shadow) return
        // Subagent scope: never judge a spawned agent's turns — they are not
        // moa-routed, and their answers are instruments of the main
        // conversation, not cascade output (see agent-scope.ts).
        if (isSubagentAgent(payload.agent)) return
        const captured = capture(payload)
        if (captured === undefined || captured.snap.fromTier < 0) return
        const eligible = isEscalatable(captured.snap, captured.effectFree)
        // Act mode runs the judge ONLY when escalation is still possible
        // (§3.3: a verdict with no user-visible outcome is wasted spend).
        // Shadow mode runs on ANY turn end (tool turns included).
        if (act && !eligible) return
        if (inFlight.has(payload.agent)) return
        inFlight.add(payload.agent)
        void judgeAsync(captured.snap, shadow, eligible, () => inFlight.delete(payload.agent)).finally(() => inFlight.delete(payload.agent))
      } catch (error) {
        warn(`moa: judge capture failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
    isInFlight: (agent) => inFlight.has(agent),
  }
}
