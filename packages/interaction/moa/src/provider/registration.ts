/**
 * Registration ownership + surviving-owner re-election for the provider-form
 * `moa` route (§4.12 of docs/plans/2026-12-22-moa-provider-form.md).
 *
 * This module is the preset plugin entry (`@dsh-cc/moa/provider`): the
 * `moa-provider` row in `packages/preset/cc/agent.shared.cordis.yml` injects
 * `llm`, `settings` and `ccModelRoutes` and mounts it once per preset tree.
 *
 * Ownership model (§4.12):
 * - Each mounted tree builds its OWN adapter instance + deps resolver (the
 *   settings reader, routes, forward stream). Sibling contexts are not
 *   interchangeable.
 * - A process-level module slot `{provider, ownerTreeTag, adapterInstance,
 *   ladderHash}` guards the `moa` id. The first apply registers and writes the
 *   slot; later same-tree re-entry skips (identity match); a foreign instance
 *   (duplicate package copies — including an HMR-doubled copy) fails mount LOUD.
 * - Owner fiber disposal removes the id (the harness `registerAdapter` effect
 *   is bound to THIS tree's fiber through the service call site) and emits
 *   `llm/adapters-updated`; each surviving tree re-checks on that event and
 *   the first to observe the absence re-registers its OWN adapter and takes
 *   the slot. A loser's `DUPLICATE_ADAPTER`-class throw is reconciled as
 *   "another tree won — adopt the slot" and proceeds mounted.
 * - DEPOSIT ORDERING: every tree's per-tree deps resolver is written into the
 *   process-level registry at apply time, BEFORE any registration attempt, so
 *   the winner's adapter can always resolve a loser-tree session's
 *   dependencies (a tree that never deposited degrades to `tier-unresolvable`,
 *   never a sibling's settings).
 * - Tree scope (§4.10): the catalog answers come from the SLOT OWNER tree's
 *   ladder. On a re-election the new owner compares its resolved ladder hash
 *   against the previous owner's: divergence warns once and recomputes +
 *   re-emits `llm/models-updated`.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ModelRoutes, ResolvedRoute } from '@dsh-cc/model-aliases'
import { readOverrideProviderRecord } from '@dsh-cc/settings/entry-config'
import { dshHomeFn } from '@dsh-cc/sidecar-io'
import { queueProviderStatusRow } from '../runtime-state.ts'
import { registerSettings } from '../settings.ts'
import {
  createMoaProviderAdapter,
  type MoaProviderAdapter,
  type MoaProviderAdapterDeps,
} from './adapter.ts'
import {
  catalogLadderHash,
  MOA_PROVIDER_ID,
  wireMoaCatalogInvalidation,
  type MoaProviderDirectoryEntry,
} from './catalog.ts'
import {
  createProviderAuthorityReaders,
  createProviderPublishSink,
  type ProviderStatusEventsRead,
} from './ledger.ts'

/** Cordis plugin id of the provider-form row. */
export const name = 'cc-moa-provider'

/** The preset row declares the same injects; the module export keeps a bare mount equivalent. */
export const inject = ['llm', 'settings', 'ccModelRoutes']

/** The `llm` service face this module consumes (the harness `LlmRuntime`). */
interface MoaProviderLlmService {
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>
  listProviders(): readonly { id: string; name: string }[]
  listConfigurableProviders?(): readonly MoaProviderDirectoryEntry[]
  registerAdapter(providers: string[], adapter: MoaProviderAdapter): () => void
}

/** The process-level ownership slot guarding the `moa` id (§4.12). */
export interface MoaProviderSlot {
  provider: 'moa'
  ownerTreeTag: string
  adapterInstance: MoaProviderAdapter
  /** The owner's resolved-ladder hash (re-election divergence signal, §4.10). */
  ladderHash: string
}

/** One mounted tree's provider wiring. */
interface MoaProviderTree {
  treeTag: string
  adapter: MoaProviderAdapter
  deps: MoaProviderAdapterDeps
  disposeInvalidation?: (() => void) | undefined
}

/** Process-level tree tags (identity of the mounting fiber/context). */
let treeTags = new WeakMap<object, string>()
/** Monotonic tree-tag counter (diagnostics/tests). */
let nextTreeTag = 0
/** Mounted trees by tag (their own adapter instances). */
const trees = new Map<string, MoaProviderTree>()
/** Deposited per-tree deps resolvers (written BEFORE any registration attempt). */
const deposits = new Map<string, MoaProviderAdapterDeps>()
/** The process-level module slot guarding the `moa` id. */
let slot: MoaProviderSlot | undefined
/** The previous ownership's ladder hash (re-election divergence comparison). */
let lastOwnerLadderHash: string | undefined
/** Warn-once guard for the ladder divergence warning. */
let ladderDivergenceWarned = false

/** Stable per-mounting-tree tag (the fiber identity, or the context itself). */
export function treeTagOf(ctx: unknown): string {
  const fiber = (ctx as { fiber?: unknown } | undefined)?.fiber
  const key = (typeof fiber === 'object' && fiber !== null ? fiber : ctx) as object
  let tag = treeTags.get(key)
  if (tag === undefined) {
    tag = `moa-tree-${++nextTreeTag}`
    treeTags.set(key, tag)
  }
  return tag
}

/** The current module-slot view (observability/tests). */
export function moaProviderSlot(): MoaProviderSlot | undefined {
  return slot === undefined ? undefined : { ...slot }
}

/** The deposited per-tree deps resolver for a tag (S3 session→tree resolution reads this). */
export function treeDepsFor(treeTag: string): MoaProviderAdapterDeps | undefined {
  return deposits.get(treeTag)
}

/** Every currently deposited tree tag (diagnostics/tests). */
export function depositedTreeTags(): string[] {
  return [...deposits.keys()]
}

/** Test seam: drop the module slot + mounted-tree registry (between tests / on HMR). */
export function resetMoaProviderRegistration(): void {
  slot = undefined
  trees.clear()
  deposits.clear()
  treeTags = new WeakMap<object, string>()
  nextTreeTag = 0
  lastOwnerLadderHash = undefined
  ladderDivergenceWarned = false
}

/** A cordis context whose fiber is still live (a disposing fiber's uid is null). */
function isContextLive(ctx: Context): boolean {
  const fiber = (ctx as unknown as { fiber?: { uid?: unknown } }).fiber
  if (fiber === undefined) return true
  return fiber.uid !== null && fiber.uid !== undefined
}

/** The `llm` service, read defensively (never throw into a mount/hot path). */
function llmServiceOf(ctx: Context): MoaProviderLlmService | undefined {
  try {
    return ctx.get('llm') as MoaProviderLlmService | undefined
  } catch {
    return undefined
  }
}

/** The `ccModelRoutes` service, read defensively. */
function optionalRoutes(ctx: Context): ModelRoutes | undefined {
  try {
    return ctx.get('ccModelRoutes') as ModelRoutes | undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve a System One backend (baseURL) for `route` from the profile patch
 * entry config's OVERRIDE face (the `resolveSystemOneBackend` contract of the
 * admission wiring).
 */
function resolveProviderBackend(
  ctx: Context,
  route: { provider?: string | undefined },
): { baseURL: string } | undefined {
  if (route.provider === undefined || route.provider.length === 0) return undefined
  const record = readOverrideProviderRecord(ctx, route.provider)
  const baseURL = typeof record?.baseURL === 'string' && record.baseURL.length > 0 ? record.baseURL : undefined
  return baseURL === undefined ? undefined : { baseURL }
}

/** Whether the `moa` id is currently registered on the service. */
function providerRegistered(service: MoaProviderLlmService): boolean {
  try {
    return service.listProviders().some((entry) => entry.id === MOA_PROVIDER_ID)
  } catch {
    return false
  }
}

/** The harness `DUPLICATE_ADAPTER` error shape. */
function isDuplicateAdapterError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code === 'DUPLICATE_ADAPTER') return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && message.includes('already registered')
}

/** The configurable-provider directory (tier settings namespaces, §4.10). */
function directoryOf(service: MoaProviderLlmService | undefined): readonly MoaProviderDirectoryEntry[] {
  if (service === undefined) return []
  try {
    return service.listConfigurableProviders?.() ?? []
  } catch {
    return []
  }
}

/** Take ownership of the slot on `record`'s tree; recompute + emit always. */
function takeOwnership(record: MoaProviderTree, warn: (message: string) => void): void {
  const hash = catalogLadderHash(record.deps.routes())
  if (lastOwnerLadderHash !== undefined && lastOwnerLadderHash !== hash && !ladderDivergenceWarned) {
    ladderDivergenceWarned = true
    warn(
      `moa: provider-owner re-election resolved a divergent ladder (previous ${lastOwnerLadderHash}, current ${hash}); recomputing the catalog`,
    )
  }
  lastOwnerLadderHash = hash
  slot = {
    provider: MOA_PROVIDER_ID,
    ownerTreeTag: record.treeTag,
    adapterInstance: record.adapter,
    ladderHash: hash,
  }
  // Every ownership acquisition recomputes the catalog and emits
  // `llm/models-updated` so pickers re-render from the owner's ladder (§4.10).
  void record.adapter.catalog.recompute()
}

/** First apply: register when the id is free; a foreign holder fails LOUD. */
function acquireOwnership(
  ctx: Context,
  record: MoaProviderTree,
  warn: (message: string) => void,
): void {
  if (slot !== undefined) {
    // Another tree already owns the id: this tree is a surviving candidate and
    // re-checks on `llm/adapters-updated` when that owner's fiber disposes.
    return
  }
  const service = llmServiceOf(ctx)
  if (service === undefined) return
  try {
    service.registerAdapter([MOA_PROVIDER_ID], record.adapter)
    takeOwnership(record, warn)
  } catch (error) {
    if (isDuplicateAdapterError(error)) {
      // A loser's DUPLICATE_ADAPTER: when this module's slot exists another
      // same-module tree won the race — adopt the slot and proceed mounted.
      if (slot !== undefined) return
      // No slot: a FOREIGN instance holds the id (duplicate package copy /
      // HMR-doubled copy) — fail mount LOUD.
      throw error
    }
    throw error
  }
}

/** `llm/adapters-updated` re-check: first surviving tree to see the absence re-registers. */
function recheckOwnership(
  ctx: Context,
  record: MoaProviderTree,
  warn: (message: string) => void,
): void {
  if (trees.get(record.treeTag) !== record) return
  if (!isContextLive(ctx)) return
  const service = llmServiceOf(ctx)
  if (service === undefined) return
  if (providerRegistered(service)) return
  try {
    service.registerAdapter([MOA_PROVIDER_ID], record.adapter)
    takeOwnership(record, warn)
  } catch (error) {
    if (isDuplicateAdapterError(error) && slot !== undefined) {
      // Another same-module tree won the race — adopt the slot, proceed mounted.
      return
    }
    warn(
      `moa: provider re-registration after owner disposal failed (${error instanceof Error ? error.message : String(error)})`,
    )
  }
}

/**
 * The session's durable event snapshot for the status-authority reader: a
 * miss is `empty`, an unavailable/unreadable session store is `error` (an
 * error is NEVER an empty read, §4.4-2(b) — the recovery then serves silently).
 */
function readStatusEvents(ctx: Context, sessionId: string): ProviderStatusEventsRead {
  try {
    const sessions = ctx.get('sessions') as
      | { get(id: unknown): { snapshotEvents(): readonly unknown[] } | undefined }
      | undefined
    if (sessions === undefined) return { status: 'error' }
    const session = sessions.get(sessionId as never)
    if (session === undefined) return { status: 'empty' }
    return { status: 'ok', events: session.snapshotEvents() }
  } catch {
    return { status: 'error' }
  }
}

/** The routing ledger path under `<dshHome>/moa/routing.jsonl` (lazy). */
function routingLedgerPathOf(ctx: Context): (() => string | undefined) {
  return () => {
    const home = dshHomeFn(ctx)
    return home === undefined ? undefined : home('moa', 'routing.jsonl')
  }
}

/**
 * Mount the provider-form `moa` route on THIS tree: build the tree's own
 * adapter + deps resolver, deposit it, wire catalog invalidation and
 * re-election, then take (or defer on) the process-level slot.
 */
export function apply(ctx: Context): void {
  const treeTag = treeTagOf(ctx)
  // Later same-tree re-entry skips (identity match): the tree's adapter
  // instance and listeners already exist on this same fiber.
  if (trees.has(treeTag)) return

  const read = registerSettings(ctx)
  const warn = (message: string): void => {
    try {
      ctx.logger.warn(message)
    } catch {
      // Logging must never break a mount or an event listener.
    }
  }
  const routingLedgerPath = routingLedgerPathOf(ctx)
  const deps: MoaProviderAdapterDeps = {
    readSettings: read,
    routes: () => optionalRoutes(ctx),
    resolveBackend: (route: ResolvedRoute) => resolveProviderBackend(ctx, route),
    resolveModelInfo: (provider: string, model: string, signal?: AbortSignal) => {
      const service = llmServiceOf(ctx)
      if (service === undefined) return Promise.reject(new Error('moa: llm service unavailable'))
      return service.resolveModelInfo(provider, model, signal)
    },
    stream: (options: GenerateOptions): AsyncIterable<StreamChunk> => {
      const service = llmServiceOf(ctx)
      if (service === undefined) {
        return (async function* unavailable(): AsyncIterable<StreamChunk> {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { message: 'moa: llm service unavailable', code: 'NO_ADAPTER' } },
          }
        })()
      }
      return service.stream(options)
    },
    // §4.9 ledger writer + strict authority readers (S4): the routing.jsonl
    // sink fires one best-effort appendJsonl per document point; status rows
    // queue with the `{via:'provider', originTurnId}` marker; the readers are
    // the strict ok/empty/error tri-state over the same ledger + session log.
    publish: createProviderPublishSink({
      routingLedgerPath,
      queueStatusRow: (row) => queueProviderStatusRow(row.sessionId, row),
      warn,
    }),
    authorities: createProviderAuthorityReaders({
      routingLedgerPath,
      statusEvents: (sessionId) => readStatusEvents(ctx, sessionId),
    }),
    warn,
    emitModelsUpdated: () => {
      try {
        ctx.emit('llm/models-updated', MOA_PROVIDER_ID)
      } catch {
        // Listener containment belongs to the events service.
      }
    },
  }
  const adapter = createMoaProviderAdapter(deps)
  const record: MoaProviderTree = { treeTag, adapter, deps }
  // DEPOSIT ORDERING (§4.12): write the per-tree deps resolver into the
  // process-level registry BEFORE any registration attempt, so a winning
  // sibling's adapter can always resolve this tree's session dependencies.
  trees.set(treeTag, record)
  deposits.set(treeTag, deps)

  // §4.10 invalidation triggers: settings/updated (moa namespaces, alias
  // namespace, every tier provider's own settings namespace) and
  // llm/models-updated from any tier provider EXCLUDING moa itself.
  record.disposeInvalidation = wireMoaCatalogInvalidation({
    routes: () => deps.routes(),
    directory: () => directoryOf(llmServiceOf(ctx)),
    invalidate: () => {
      adapter.catalog.invalidate()
    },
    on: (event, listener) => (
      ctx.on as unknown as (event: string, listener: (arg: string) => void) => unknown
    )(event, listener),
  })

  // Surviving-owner re-election listener (§4.12).
  ;(
    ctx.on as unknown as (event: string, listener: () => void) => unknown
  )('llm/adapters-updated', () => {
    recheckOwnership(ctx, record, warn)
  })

  // Fiber disposal removes this tree's deposit + slot claim; the harness
  // registerAdapter effect removes the id and emits llm/adapters-updated.
  try {
    ctx.effect(() => () => {
      record.disposeInvalidation?.()
      if (deposits.get(treeTag) === deps) deposits.delete(treeTag)
      trees.delete(treeTag)
      if (slot !== undefined && slot.ownerTreeTag === treeTag) slot = undefined
    }, 'moa: provider registration ownership')
  } catch {
    // Caller fiber already unloading: nothing to own.
  }

  acquireOwnership(ctx, record, warn)
}
