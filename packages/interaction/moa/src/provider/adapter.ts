/**
 * The provider-form `LlmAdapter` for the `moa` route (§4.3-4.4/§4.5/§4.7 of
 * docs/plans/2026-12-22-moa-provider-form.md).
 *
 * `stream()` is thin on purpose: the purpose gate first, the per-session
 * state resolution (`provider/pending.ts` — claim-time latching, recovery,
 * publish-once, the §4.5 walk), then the forward through the harness LLM
 * runtime (`ctx.llm.stream` via the injected `stream` seam) with the resolved
 * tier's provider/model, `purpose: 'moa-forward'` and the per-tier re-clamped
 * reasoning effort. Inner `replayState` is stripped from the terminal finish
 * (§4.7). Named terminal failures are finish-chunk failures; the outer retry
 * policy is the fully-resolved zero-retry policy (§4.3-6).
 *
 * @module
 */

import {
  LlmAdapter,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type ResolvedRetryPolicy,
  type StreamChunk,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ModelRoutes, ResolvedRoute } from '@dsh-cc/model-aliases'
import { createOpeningClassifier } from '../classify.ts'
import { tierRouteVariables } from '../router-tiers.ts'
import { ladderSnapshot, TIER_ALIASES, type TierLadder } from '../tiers.ts'
import type { MoaRouteBackend } from '../router-arming.ts'
import type { MoaSettings } from '../settings.ts'
import { MoaCatalog } from './catalog.ts'
import {
  createProviderPendingState,
  type OpeningClassificationOutcome,
  type ProviderAuthorityReaders,
  type ProviderPendingDeps,
  type ProviderPendingState,
  type ProviderPublishSink,
  type ProviderRouteResolution,
  type ProviderServeRow,
  type ProviderTerminalFailure,
  type TierRoute,
} from './pending.ts'

/**
 * Purpose augmentation: the inner tier forward's declared purpose. The
 * declaration moves with the forward (§9-S1, codex-r40), same pattern as
 * moa's `MessageSourceMap` kinds.
 */
declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'moa-forward': true
  }
}

/** Default `moa.provider.fallback-tier`: `blueprint` (§4.5/§5). */
export const MOA_PROVIDER_FALLBACK_TIER = TIER_ALIASES.indexOf('blueprint')

/**
 * The outer retry policy (§4.3-6): a FULLY RESOLVED zero-retry
 * `ResolvedRetryPolicy` (resolved through the harness resolver, never a
 * partial literal and never `undefined` — the harness default is 5 retries).
 */
export const MOA_PROVIDER_RETRY_POLICY: ResolvedRetryPolicy = resolveRetryPolicy(
  { mode: 'normal', maxRetries: 0 },
  'moa.provider',
)

/** Injected host seams of the provider adapter (one instance per mounted tree). */
export interface MoaProviderAdapterDeps {
  /** The mounting tree's OWN settings reader (budgets, judge route). */
  readSettings(): MoaSettings
  /** The `ccModelRoutes` accessor (per-forward tier ladder resolution). */
  routes(): ModelRoutes | undefined
  /** System One gateway facts for the classifier's judge route. */
  resolveBackend?: ((route: ResolvedRoute) => MoaRouteBackend | undefined) | undefined
  /** Injectable fetch for tests. */
  fetchImpl?: (typeof fetch) | undefined
  /** Advertised model metadata for a concrete tier route (effort re-clamp). */
  resolveModelInfo?: ((provider: string, model: string, signal?: AbortSignal) => Promise<LlmResolvedModelInfo>) | undefined
  /** `llm/models-updated` emission seam for the catalog's recomputes (§4.10). */
  emitModelsUpdated?: (() => void) | undefined
  /** Forward one request through the harness LLM runtime (`ctx.llm.stream`). */
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  /** Publication sink (ledger/status rows; absent = in-memory only). */
  publish?: ProviderPublishSink | undefined
  /** Recovery authority readers (strict sidecar readers; absent = clean). */
  authorities?: ProviderAuthorityReaders | undefined
  /** Fallback tier index override (`moa.provider.fallback-tier` wiring, S2/S3). */
  fallbackTier?: number | (() => number) | undefined
  /** Classification seam override (tests); default = the extracted classifier. */
  classify?: ((signal: AbortSignal, opening: UserMessage) => Promise<OpeningClassificationOutcome>) | undefined
  /** Clock. */
  now?: (() => number) | undefined
  /** Warn sink. */
  warn?: ((message: string) => void) | undefined
}

/** Build the detached claim-time classifier from the adapter deps. */
function createAdapterClassifier(
  deps: MoaProviderAdapterDeps,
): (signal: AbortSignal, opening: UserMessage) => Promise<OpeningClassificationOutcome> {
  const classifier = createOpeningClassifier({
    readSettings: () => deps.readSettings(),
    routes: () => deps.routes(),
    ladder: () => ladderSnapshot(undefined, deps.routes()),
    ...(deps.resolveBackend === undefined ? {} : { resolveBackend: deps.resolveBackend }),
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    now: deps.now ?? Date.now,
    warn: deps.warn ?? ((): void => undefined),
  })
  return async (signal: AbortSignal, opening: UserMessage): Promise<OpeningClassificationOutcome> => {
    const result = await classifier(signal, opening)
    return result.row.failure === undefined
      ? { tier: result.tier }
      : { tier: result.tier, failure: result.row.failure }
  }
}

/** The named terminal failure as a finish-chunk failure (§4.5). */
function terminalChunk(failure: ProviderTerminalFailure): StreamChunk {
  const message = failure === 'MOA_FLOOR_UNRESTORABLE'
    ? 'moa: escalation floor unrestorable'
    : failure === 'MOA_SELF_ROUTE'
      ? 'moa: resolved tier names provider "moa" (self-route)'
      : 'moa: no servable rung at or above the live floor'
  return { type: 'finish', reason: { kind: 'error', failure: { message, code: failure } } }
}

/**
 * The provider-form `moa` adapter. `stream()` is the LlmAdapter contract;
 * `noteClaimed`/`observeSelection` are the claim-time and live-selection
 * seams the plugin wiring (S2/S3) drives.
 */
export class MoaProviderAdapter extends LlmAdapter {
  /** The per-session provider-form state machine (observability/tests). */
  readonly pending: ProviderPendingState
  /** The catalog answers (`providerInfo`/`listModels`/`resolveModel`, §4.10). */
  readonly catalog: MoaCatalog

  constructor(private readonly deps: MoaProviderAdapterDeps) {
    super()
    this.catalog = new MoaCatalog({
      routes: () => deps.routes(),
      resolveModelInfo: deps.resolveModelInfo,
      emitModelsUpdated: deps.emitModelsUpdated,
      warn: deps.warn,
    })
    const fallback = deps.fallbackTier
    const classify = deps.classify ?? createAdapterClassifier(deps)
    const pendingDeps: ProviderPendingDeps = {
      classify: (signal, opening) => classify(signal, opening),
      resolveTier: (tier) => tierRouteVariables(tier, deps.routes()),
      fallbackTier: () => (typeof fallback === 'function' ? fallback() : fallback ?? MOA_PROVIDER_FALLBACK_TIER),
      consumeBudgetMs: () => deps.readSettings().callBudgetMs,
    }
    if (deps.warn !== undefined) pendingDeps.warn = deps.warn
    if (deps.publish !== undefined) pendingDeps.publish = deps.publish
    if (deps.authorities !== undefined) pendingDeps.authorities = deps.authorities
    if (deps.now !== undefined) pendingDeps.now = deps.now
    this.pending = createProviderPendingState(pendingDeps)
  }

  /**
   * The outer retry policy (§4.3-6): an outer fully-resolved zero-retry
   * policy — the retry plugin executes the OUTER provider's prepared policy
   * at step recovery, and the moa adapter declares no retry of its own.
   */
  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return MOA_PROVIDER_RETRY_POLICY
  }

  /** Catalog answers (§4.2/§4.10): the provider display entry. */
  override providerInfo(provider: string): LlmProviderInfo {
    return this.catalog.providerInfo(provider)
  }

  /** Picker posture (§4.2): empty when no resolvable ladder exists, one entry otherwise. */
  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.catalog.listModels(provider))
  }

  /** Session-independent exact model metadata (§4.10). */
  override resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return this.catalog.resolveModel(provider, model, _signal)
  }

  /** The `agent/inbox/claimed` seam for the provider gate (detached classification). */
  noteClaimed(agent: unknown, message: UserMessage, turn: number): Promise<void> {
    return this.pending.noteClaimed(agent, message, turn)
  }

  /** The live selection observer seam (transition-turn doctrine / switch-away purge). */
  observeSelection(
    agent: unknown,
    selection: { provider?: string | undefined; model?: string | undefined } | undefined,
    opts: { turn?: number | undefined; active?: boolean | undefined } = {},
  ): void {
    this.pending.observeSelection(agent, selection, opts)
  }

  /** `tierFor(sessionId, turn)` (judge `fromTier`/eligibility reads, S3). */
  tierFor(sessionId: string, turn: number): number | undefined {
    return this.pending.tierFor(sessionId, turn)
  }

  /**
   * The adapter's RESOLVED ladder (its own generation) for the judge's mode
   * oracle (§4.6: never `validation.ladder`): resolved from THIS adapter's
   * routes accessor at read time, exactly like a forward-time tier lookup.
   */
  judgeLadder(): TierLadder | undefined {
    return ladderSnapshot(undefined, this.deps.routes())
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.signal?.aborted === true) {
      // An aborted adapter call: no serve, no publication, no forward.
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { message: 'moa: request aborted before dispatch', code: 'ABORTED' } },
      } as StreamChunk
      return
    }
    const sessionId = options.sessionId === undefined ? undefined : String(options.sessionId)
    if (options.purpose !== undefined) {
      // PURPOSE GATE FIRST (§4.3-4): auxiliary requests bypass the record
      // store entirely — fallback tier, silent, exempt from the floor rule.
      const auxiliary = this.pending.resolveAuxiliary()
      if (auxiliary.kind === 'terminal') {
        yield terminalChunk(auxiliary.failure)
        return
      }
      yield* this.forward(auxiliary, options, sessionId)
      return
    }
    const resolution = await this.pending.resolveServe(sessionId)
    if (resolution.kind === 'terminal') {
      yield terminalChunk(resolution.failure)
      return
    }
    yield* this.forward(resolution, options, sessionId)
  }

  /** Forward one resolved tier request, stripping inner replayState and emitting the serve row. */
  private async * forward(
    resolution: ProviderRouteResolution,
    options: GenerateOptions,
    sessionId: string | undefined,
  ): AsyncIterable<StreamChunk> {
    const carried = options.reasoningEffort
    const effectiveEffort = await this.clampEffort(resolution.route, carried, options.signal)
    // Per-tier re-clamp at the forward boundary: a carried effort absent from
    // the tier's OWN advertised efforts is REMOVED from the inner options.
    const { reasoningEffort: _carried, ...rest } = options
    const forwarded: GenerateOptions = {
      ...rest,
      provider: resolution.route.provider,
      model: resolution.route.model,
      purpose: 'moa-forward',
    }
    if (effectiveEffort !== undefined) forwarded.reasoningEffort = effectiveEffort
    this.emitServeRow(resolution, effectiveEffort, sessionId)
    for await (const chunk of this.deps.stream(forwarded)) {
      if (chunk.type === 'finish' && chunk.replayState !== undefined) {
        // §4.7: the moa adapter never yields inner replayState outward.
        const { replayState: _inner, ...finish } = chunk
        yield finish
      } else {
        yield chunk
      }
    }
  }

  /** Re-clamp the carried effort against the tier's own advertised effort ids. */
  private async clampEffort(
    route: TierRoute,
    carried: ReasoningEffortId | undefined,
    signal: AbortSignal | undefined,
  ): Promise<ReasoningEffortId | undefined> {
    if (carried === undefined) return undefined
    const resolve = this.deps.resolveModelInfo
    if (resolve === undefined) return undefined
    try {
      const info = await resolve(route.provider, route.model, signal)
      const efforts = info.reasoning?.efforts ?? []
      return efforts.some((effort) => String(effort.id) === String(carried)) ? carried : undefined
    } catch {
      return undefined
    }
  }

  /** One serve row per forwarded request (§4.9). */
  private emitServeRow(
    resolution: ProviderRouteResolution,
    effectiveEffort: ReasoningEffortId | undefined,
    sessionId: string | undefined,
  ): void {
    const sink = this.deps.publish
    if (sink?.serveRow === undefined) return
    const row: ProviderServeRow = {
      type: 'serve',
      turnId: resolution.turnId,
      tier: resolution.tier,
      provider: resolution.route.provider,
      model: resolution.route.model,
      bindOk: resolution.bindOk,
    }
    if (sessionId !== undefined) row.sessionId = sessionId
    if (effectiveEffort !== undefined) row.effectiveEffort = String(effectiveEffort)
    if (resolution.reason !== undefined) row.reason = resolution.reason
    if (resolution.cache !== undefined) row.cache = resolution.cache
    if (resolution.originSeq !== undefined) row.originSeq = resolution.originSeq
    if (resolution.scope !== undefined) row.scope = resolution.scope
    sink.serveRow(row)
  }
}

/** Create the provider-form adapter for one mounted tree. */
export function createMoaProviderAdapter(deps: MoaProviderAdapterDeps): MoaProviderAdapter {
  return new MoaProviderAdapter(deps)
}
