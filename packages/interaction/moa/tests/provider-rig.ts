/**
 * Shared rig for the provider-form specs (§8 `tests/provider-*.spec.ts`): a
 * fake agent face (`model.current()`/`select()` + a session log), a
 * four-rung fake `ccModelRoutes` resolver with per-tier overrides, an
 * injectable claim-time classifier seam, a fake forward stream that records
 * every forwarded request, and an in-memory publication sink capturing route
 * rows, status rows and serve rows.
 * @module
 */

import {
  ReasoningEffortId,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DEFAULT_MOA_SETTINGS, type MoaSettings } from '../src/settings.ts'
import { TIER_ALIASES } from '../src/tiers.ts'
import { createAcceptanceJudge, type AcceptanceJudge, type JudgeDeps } from '../src/judge.ts'
import { ArmingMachine, SessionEscalationBookkeeping, type MoaCore } from '../src/index.ts'
import { routes as tierRoutes } from './rig.ts'
import {
  createMoaProviderAdapter,
  type MoaProviderAdapter,
  type MoaProviderAdapterDeps,
} from '../src/provider/adapter.ts'
import type {
  OpeningClassificationOutcome,
  ProviderAuthorityReaders,
  ProviderPublishSink,
  ProviderRouteRow,
  ProviderServeRow,
  ProviderStatusRow,
} from '../src/provider/pending.ts'

/** One concrete tier route (`provider`/`model`). */
export interface TierPair {
  provider: string
  model: string
}

/** A fake agent face for the provider-form seams. */
export interface FakeProviderAgent {
  agent: {
    id: string
    model: {
      current(): { provider: string; model: string } | undefined
      select(selection: { provider: string; model: string }): void
    }
    session: {
      id: string
      readonly seq: number
      snapshotEvents(): readonly unknown[]
    }
    /** The judge's provenance followup dispatch (typed moa-escalation notice). */
    followup(message: UserMessage): void
  }
  /** The durable session log the restore pass reads. */
  events: unknown[]
  /** Every durable select the judge issued through this agent (admission only). */
  selects: { provider: string; model: string }[]
  /** Every followup message the judge dispatched. */
  followups: UserMessage[]
  setProvider(provider: string): void
}

export interface ProviderRigOptions {
  /** Classification seam: a fixed tier, or a per-opening async outcome. */
  classifyTier?: number | ((opening: UserMessage) => Promise<OpeningClassificationOutcome>)
  fallbackTier?: number
  callBudgetMs?: number
  authorities?: ProviderAuthorityReaders
  /** Per-tier overrides (`undefined` = the rung is unresolvable). */
  tierRoutes?: Record<number, TierPair | undefined>
  innerChunks?: StreamChunk[]
  resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<LlmResolvedModelInfo>
  /** Publication sink override (S4 probes inject the REAL ledger sink). */
  publish?: ProviderPublishSink
}

export interface ProviderRig {
  adapter: MoaProviderAdapter
  forwards: GenerateOptions[]
  routeRows: ProviderRouteRow[]
  statusRows: ProviderStatusRow[]
  serveRows: ProviderServeRow[]
  warnings: string[]
  classifyOpenings: UserMessage[]
  agent(sessionId: string, initialProvider?: string): FakeProviderAgent
  setTier(tier: number, route: TierPair | undefined): void
  options(sessionId: string | undefined, extra?: Partial<GenerateOptions>): GenerateOptions
  consume(sessionId: string | undefined, extra?: Partial<GenerateOptions>): Promise<StreamChunk[]>
}

/** The default four-rung fake ladder (every rung resolvable). */
function defaultRoutes(): Record<string, TierPair | undefined> {
  const out: Record<string, TierPair | undefined> = {}
  for (const alias of TIER_ALIASES) out[alias] = { provider: 'mock', model: `tier-${alias}` }
  return out
}

export function makeProviderRig(options: ProviderRigOptions = {}): ProviderRig {
  const forwards: GenerateOptions[] = []
  const routeRows: ProviderRouteRow[] = []
  const statusRows: ProviderStatusRow[] = []
  const serveRows: ProviderServeRow[] = []
  const warnings: string[] = []
  const classifyOpenings: UserMessage[] = []
  const byAlias = defaultRoutes()
  for (const [key, route] of Object.entries(options.tierRoutes ?? {})) {
    const alias = TIER_ALIASES[Number(key)]
    if (alias !== undefined) byAlias[alias] = route
  }
  const settings: MoaSettings = {
    ...DEFAULT_MOA_SETTINGS,
    enabled: true,
    callBudgetMs: options.callBudgetMs ?? 500,
  }
  const publish: ProviderPublishSink = options.publish ?? {
    routeRow: (row) => routeRows.push(row),
    statusRow: (row) => statusRows.push(row),
    serveRow: (row) => serveRows.push(row),
  }
  const innerChunks: StreamChunk[] = options.innerChunks ?? [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const classify = options.classifyTier
  const deps: MoaProviderAdapterDeps = {
    readSettings: () => settings,
    routes: () => ({ resolve: (alias?: string) => (alias === undefined ? undefined : byAlias[alias]) }) as never,
    classify: async (signal: AbortSignal, opening: UserMessage): Promise<OpeningClassificationOutcome> => {
      classifyOpenings.push(opening)
      if (typeof classify === 'function') return classify(opening)
      return { tier: classify === undefined ? 1 : classify }
    },
    resolveModelInfo: async (provider: string, model: string, signal?: AbortSignal) =>
      options.resolveModelInfo?.(provider, model, signal)
      ?? {
        provider,
        id: model,
        name: model,
        reasoning: { efforts: [{ id: ReasoningEffortId('high'), name: 'high' }] },
      },
    stream: (forwarded: GenerateOptions) => (async function* (): AsyncIterable<StreamChunk> {
      forwards.push(forwarded)
      for (const chunk of innerChunks) yield chunk
    })(),
    publish,
    ...(options.fallbackTier === undefined ? {} : { fallbackTier: options.fallbackTier }),
    ...(options.authorities === undefined ? {} : { authorities: options.authorities }),
    warn: (message: string) => warnings.push(message),
    now: () => 1_700_000_000_000,
  }
  const adapter = createMoaProviderAdapter(deps)
  return {
    adapter,
    forwards,
    routeRows,
    statusRows,
    serveRows,
    warnings,
    classifyOpenings,
    agent: (sessionId, initialProvider = 'moa') => {
      const events: unknown[] = []
      const selects: { provider: string; model: string }[] = []
      const followups: UserMessage[] = []
      let current: { provider: string; model: string } = {
        provider: initialProvider,
        model: initialProvider === 'moa' ? 'moa' : 'mock',
      }
      const agent = {
        id: sessionId,
        model: {
          current: () => ({ ...current }),
          select: (selection: { provider: string; model: string }) => {
            selects.push({ provider: selection.provider, model: selection.model })
            current = { provider: selection.provider, model: selection.model }
          },
        },
        session: {
          id: sessionId,
          get seq() {
            return events.length
          },
          snapshotEvents: () => events,
        },
        followup: (message: UserMessage) => {
          followups.push(message)
        },
      }
      return {
        agent,
        events,
        selects,
        followups,
        setProvider: (provider: string) => {
          current = { provider, model: provider === 'moa' ? 'moa' : 'mock' }
        },
      }
    },
    setTier: (tier: number, route: TierPair | undefined) => {
      const alias = TIER_ALIASES[tier]
      if (alias !== undefined) byAlias[alias] = route
    },
    options: (sessionId, extra = {}) => ({
      provider: 'moa',
      model: 'moa',
      messages: [],
      ...(sessionId === undefined ? {} : { sessionId: SessionId(sessionId) }),
      ...extra,
    }),
    consume: async (sessionId, extra = {}) => {
      const chunks: StreamChunk[] = []
      for await (const chunk of adapter.stream({
        provider: 'moa',
        model: 'moa',
        messages: [],
        ...(sessionId === undefined ? {} : { sessionId: SessionId(sessionId) }),
        ...extra,
      })) {
        chunks.push(chunk)
      }
      return chunks
    },
  }
}

/** A genuine user opening message with the given text. */
export function providerUserOpening(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** A typed moa-escalation followup message (§3.4 frozen provenance). */
export function providerEscalationOpening(
  text: string,
  originSeq: number,
  fromTier: number,
  toTier: number,
): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'moa-escalation', originSeq, fromTier, toTier },
  })
}

/** Options of the provider-form judge harness. */
export interface ProviderJudgeOptions {
  acceptanceEnabled?: boolean
  maxEscalations?: number
  /** Arming machine state (admission oracle only; provider turns ignore it). */
  armed?: boolean
  /** Directory for the routing/acceptance ledgers (absent = no ledger writes). */
  ledgerDir?: string
  /** Canned P(acceptable) (default 0.6 = reject below tau 0.7). */
  acceptP?: number
}

/** The judge harness wired to a provider-form rig's adapter state. */
export interface ProviderJudgeHarness {
  judge: AcceptanceJudge
  core: MoaCore
  settings: MoaSettings
  warnings: string[]
  /** Every judge request state sent to the canned System One face. */
  acceptStates: string[]
  stop(agent: unknown, turn: number): void
}

/**
 * A provider-form acceptance judge wired like `apply()` does it: the mode
 * oracle's provider half reads the rig's adapter (`tierFor` / turn RECORD /
 * ladder / bookkeeping), the admission half stays inert (no admission
 * capture, no admission tier) so every test turn is provider-marked only.
 */
export function makeProviderJudge(rig: ProviderRig, options: ProviderJudgeOptions = {}): ProviderJudgeHarness {
  const settings: MoaSettings = {
    ...DEFAULT_MOA_SETTINGS,
    enabled: true,
    acceptance: { enabled: options.acceptanceEnabled ?? true, shadow: false, tau: 0.7 },
    maxEscalations: options.maxEscalations ?? 1,
  }
  const arming = new ArmingMachine(() => settings.enabled)
  if (options.armed !== false) arming.arm()
  const core: MoaCore = { arming, bookkeeping: new SessionEscalationBookkeeping(), warnedReasons: new Set<string>() }
  const warnings: string[] = []
  const acceptStates: string[] = []
  const acceptP = options.acceptP ?? 0.6
  const fetchImpl: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown>; state: string }
    if (!('accept' in body.questions)) {
      return new Response(JSON.stringify({ model: 'x', answers: {}, usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200 })
    }
    acceptStates.push(body.state)
    return new Response(
      JSON.stringify({
        model: 'gw/judge-model',
        answers: { accept: { type: 'choice', choice: 'acceptable', probabilities: { acceptable: acceptP, unacceptable: 1 - acceptP } } },
        usage: { input_tokens: 100, output_tokens: 5 },
      }),
      { status: 200 },
    )
  }
  const routingLedger = options.ledgerDir === undefined ? undefined : `${options.ledgerDir}/routing.jsonl`
  const acceptanceLedger = options.ledgerDir === undefined ? undefined : `${options.ledgerDir}/acceptance.jsonl`
  const deps: JudgeDeps = {
    readSettings: () => settings,
    // Admission half stays inert: every turn in these fixtures is provider-marked.
    getCapturedOpening: () => undefined,
    tierFor: () => undefined,
    provider: {
      tierFor: (sessionId, turn) => rig.adapter.tierFor(sessionId, turn),
      record: (sessionId, turn) => rig.adapter.pending.recordFor(sessionId, turn),
      ladder: () => rig.adapter.judgeLadder(),
      bookkeeping: (sessionId) => rig.adapter.pending.bookkeeping(sessionId),
    },
    routes: () => tierRoutes() as never,
    resolveBackend: () => ({ baseURL: 'http://127.0.0.1:9' }),
    fetchImpl,
    ...(routingLedger === undefined ? {} : { routingLedgerPath: () => routingLedger }),
    ...(acceptanceLedger === undefined ? {} : { acceptanceLedgerPath: () => acceptanceLedger }),
    logger: { warn: (message: string) => warnings.push(message) },
  }
  const judge = createAcceptanceJudge(core, { validation: { ok: true }, deps })
  return {
    judge,
    core,
    settings,
    warnings,
    acceptStates,
    stop: (agent, turn) => judge.listener({ agent, turn, signal: new AbortController().signal } as never),
  }
}

/** Append one durable user/message event carrying its UserMessage id (§4.6 origin). */
export function appendDurableUser(
  events: unknown[],
  message: UserMessage,
  options: { seq?: number } = {},
): number {
  const seq = options.seq ?? events.length
  events.push({ seq, type: 'user/message', data: message })
  return seq
}

/** Append one durable assistant/message event of a turn. */
export function appendDurableAnswer(events: unknown[], turn: number, text = 'the final answer'): number {
  const seq = events.length
  events.push({ seq, type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } })
  return seq
}
