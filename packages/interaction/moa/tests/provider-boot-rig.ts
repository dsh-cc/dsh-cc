/**
 * Shared integration boot rig for the S4 probes (G-route / G-fallback /
 * G-account / G-capability-edit): a REAL harness `LlmRuntime` over a cordis
 * Context, the provider-form `moa` adapter registered under `moa`, and a
 * canned inner tier adapter registered under `mock` whose model metadata is
 * per-test configurable (modalities, toolUpdate, reasoning efforts).
 *
 * The provider adapter is built with the S4 ledger wiring (the routing.jsonl
 * publish sink + the strict authority readers) so the probe assertions read
 * the real durable artifacts rather than an in-memory capture.
 *
 * @module
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  LlmAdapter,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DEFAULT_MOA_SETTINGS, type MoaSettings } from '../src/settings.ts'
import { TIER_ALIASES } from '../src/tiers.ts'
import { createMoaProviderAdapter, type MoaProviderAdapter } from '../src/provider/adapter.ts'
import { createProviderAuthorityReaders, createProviderPublishSink, type ProviderStatusEventsRead } from '../src/provider/ledger.ts'
import type { OpeningClassificationOutcome } from '../src/provider/pending.ts'
import type { ModelRoutes } from '@dsh-cc/model-aliases'
import { queueProviderStatusRow, resetRuntimeCore } from '../src/runtime-state.ts'

/** Default canned inner stream: text + usage + stop (one physical request). */
export const CANNED_CHUNKS: StreamChunk[] = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: 'canned ' },
  { type: 'text-delta', index: 0, text: 'answer' },
  { type: 'block-end', index: 0, block: { type: 'text', text: 'canned answer' } },
  { type: 'usage', usage: { inputTokens: 11, outputTokens: 3, totalTokens: 14 } },
  { type: 'finish', reason: { kind: 'stop' } },
]

/** Inner-tier metadata override (`undefined` fields stay undeclared). */
export type TierInfoOverride = Partial<LlmResolvedModelInfo>

/** The canned inner tier adapter (`mock`): records every post-projection request. */
export class CannedTierAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  constructor(
    private readonly info: (provider: string, model: string) => TierInfoOverride = () => ({}),
    private readonly chunks: readonly StreamChunk[] = CANNED_CHUNKS,
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, ...this.info(provider, model) })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    for (const chunk of this.chunks) yield chunk
  }
}

/** One provider-form probe agent face (claim seam input). */
export interface ProbeAgent {
  agent: {
    id: string
    model: { current(): { provider: string; model: string } }
    session: { id: string; snapshotEvents(): readonly unknown[] }
  }
  /** Durable session log (status-row authority evidence lives here). */
  events: unknown[]
}

export interface BootRigOptions {
  /** Claim-time classification seam (omit = the adapter's own extracted classifier). */
  classify?: (signal: AbortSignal, opening: UserMessage) => Promise<OpeningClassificationOutcome>
  /** System One gateway facts for the classifier's judge route (G-fallback). */
  resolveBackend?: (route: { provider?: string; model?: string }) => { baseURL: string } | undefined
  /** Per-tier route overrides (`undefined` = unresolvable rung). */
  tierRoutes?: Record<number, { provider: string; model: string } | undefined>
  /** Inner-tier model metadata (modalities / toolUpdate / reasoning). */
  tierInfo?: (provider: string, model: string) => TierInfoOverride
  /** Inner canned chunks (default CANNED_CHUNKS). */
  chunks?: readonly StreamChunk[]
  /** Settings overrides (`readSettings` returns this object). */
  settings?: Partial<MoaSettings>
  /** Explicit routing ledger path (default: temp dir + routing.jsonl). */
  routingLedgerPath?: string
  /** Status authority event source (default: the rig agent's durable log). */
  statusEvents?: (sessionId: string) => ProviderStatusEventsRead
}

export interface BootRig {
  ctx: Context
  moa: MoaProviderAdapter
  tier: CannedTierAdapter
  routes: ModelRoutes
  settings: MoaSettings
  ledgerPath: string
  dir: string
  warnings: string[]
  /** Every emitted `llm/models-updated` provider id (the catalog recompute emit). */
  modelsUpdated: string[]
  agent(sessionId: string): ProbeAgent
  /** Drive one outer moa stream request (drains chunks). */
  run(sessionId: string | undefined, extra?: Partial<GenerateOptions>): Promise<StreamChunk[]>
  /** Read the durable routing.jsonl rows (JSON records). */
  ledgerRows(): Promise<Record<string, unknown>[]>
  /** Code-point-free interval to let fire-and-forget appends land. */
  flush(): Promise<void>
  close(): void
}

/** Build the integration boot rig for the S4 probes. */
export async function bootProviderForm(options: BootRigOptions = {}): Promise<BootRig> {
  resetRuntimeCore()
  const dir = mkdtempSync(join(tmpdir(), 'moa-provider-probe-'))
  const ledgerPath = options.routingLedgerPath ?? join(dir, 'routing.jsonl')
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)

  const byAlias: Record<string, { provider: string; model: string } | undefined> = {}
  for (const alias of TIER_ALIASES) byAlias[alias] = { provider: 'mock', model: `tier-${alias}` }
  for (const [key, route] of Object.entries(options.tierRoutes ?? {})) {
    const alias = TIER_ALIASES[Number(key)]
    if (alias !== undefined) byAlias[alias] = route
  }
  const routes = { resolve: (alias?: string) => (alias === undefined ? undefined : byAlias[alias]) } as unknown as ModelRoutes

  const settings: MoaSettings = { ...DEFAULT_MOA_SETTINGS, enabled: true, callBudgetMs: 2000, ...(options.settings ?? {}) }
  const warnings: string[] = []
  const modelsUpdated: string[] = []
  const tier = new CannedTierAdapter(options.tierInfo, options.chunks)
  ctx.llm.registerAdapter(['mock'], tier)

  const ledgerPathFn = (): string => ledgerPath
  const agents = new Map<string, ProbeAgent>()
  const agent = (sessionId: string): ProbeAgent => {
    const existing = agents.get(sessionId)
    if (existing !== undefined) return existing
    const events: unknown[] = []
    const created: ProbeAgent = {
      agent: {
        id: sessionId,
        model: { current: () => ({ provider: 'moa', model: 'moa' }) },
        session: {
          id: sessionId,
          snapshotEvents: () => events,
        },
      },
      events,
    }
    agents.set(sessionId, created)
    return created
  }
  const statusEvents = options.statusEvents ?? ((sessionId: string): ProviderStatusEventsRead => {
    const probe = agents.get(sessionId)
    return probe === undefined ? { status: 'empty' } : { status: 'ok', events: probe.events }
  })

  const moa = createMoaProviderAdapter({
    readSettings: () => settings,
    routes: () => routes,
    resolveModelInfo: (provider: string, model: string, signal?: AbortSignal) => ctx.llm.resolveModelInfo(provider, model, signal),
    stream: (forwarded: GenerateOptions): AsyncIterable<StreamChunk> => ctx.llm.stream(forwarded),
    publish: createProviderPublishSink({
      routingLedgerPath: ledgerPathFn,
      queueStatusRow: (row) => queueProviderStatusRow(row.sessionId, row),
      warn: (message) => warnings.push(message),
    }),
    authorities: createProviderAuthorityReaders({ routingLedgerPath: ledgerPathFn, statusEvents }),
    ...(options.classify === undefined ? {} : { classify: options.classify }),
    ...(options.resolveBackend === undefined ? {} : { resolveBackend: options.resolveBackend }),
    emitModelsUpdated: () => {
      modelsUpdated.push('moa')
      try {
        ctx.emit('llm/models-updated', 'moa')
      } catch {
        // Listener containment belongs to the events service.
      }
    },
    warn: (message) => warnings.push(message),
    now: () => 1_700_000_000_000,
  })
  ctx.llm.registerAdapter(['moa'], moa)

  const run = async (sessionId: string | undefined, extra: Partial<GenerateOptions> = {}): Promise<StreamChunk[]> => {
    const chunks: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({
      provider: 'moa',
      model: 'moa',
      messages: [],
      ...(sessionId === undefined ? {} : { sessionId: SessionId(sessionId) }),
      ...extra,
    })) {
      chunks.push(chunk)
    }
    return chunks
  }

  return {
    ctx,
    moa,
    tier,
    routes,
    settings,
    ledgerPath,
    dir,
    warnings,
    modelsUpdated,
    agent,
    run,
    ledgerRows: async () => {
      const { readFile } = await import('node:fs/promises')
      try {
        const raw = await readFile(ledgerPath, 'utf8')
        return raw.split('\n').filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as Record<string, unknown>)
      } catch {
        return []
      }
    },
    flush: async () => {
      // Append enqueues are fire-and-forget: two macrotask turns let the
      // appendFile land before assertions read the file.
      await new Promise((resolve) => setTimeout(resolve, 30))
    },
    close: () => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}

/** A genuine user opening message. */
export function probeUserOpening(text: string): UserMessage {
  return {
    id: 'msg-opening' as never,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  } as UserMessage
}

/** The reasoning-effort id helper for effort fixtures. */
export function probeEffort(id: string): ReturnType<typeof ReasoningEffortId> {
  return ReasoningEffortId(id)
}
