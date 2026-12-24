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
      snapshotEvents(): readonly unknown[]
    }
  }
  /** The durable session log the restore pass reads. */
  events: unknown[]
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
  const publish: ProviderPublishSink = {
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
      let current: { provider: string; model: string } = {
        provider: initialProvider,
        model: initialProvider === 'moa' ? 'moa' : 'mock',
      }
      const agent = {
        id: sessionId,
        model: {
          current: () => ({ ...current }),
          select: (selection: { provider: string; model: string }) => {
            current = { provider: selection.provider, model: selection.model }
          },
        },
        session: {
          id: sessionId,
          snapshotEvents: () => events,
        },
      }
      return {
        agent,
        events,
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
