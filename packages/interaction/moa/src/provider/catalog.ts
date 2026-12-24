/**
 * Provider-form catalog answers (§4.2/§4.10 of
 * docs/plans/2026-12-22-moa-provider-form.md):
 *
 * - `providerInfo('moa')` → `{id:'moa', name:'moa (tiered routing)'}`;
 * - `listModels('moa')` posture: EMPTY whenever no resolvable ladder exists
 *   (the adapter contract's own off switch, so the route is invisible in
 *   pickers in a degenerate configuration), one entry otherwise;
 * - `resolveModel('moa', 'moa')` — SESSION-INDEPENDENT by design: context
 *   window = minimum over individually resolvable ladder routes (omitted
 *   when none resolve); reasoning efforts = the UNION of advertised efforts
 *   across every individually resolvable ladder route (computed from the
 *   alias chain one route at a time — meaningful even when collective ladder
 *   validation fails); `inputModalities` = ladder-wide UNION; `toolUpdate` =
 *   `'in-history'`; uncomputable dimensions omitted;
 * - invalidation wiring: recompute on `settings/updated` for the moa
 *   namespaces, `model-aliases`, and every TIER provider's own settings
 *   namespaces; on `llm/models-updated` from any tier provider EXCLUDING
 *   `provider === 'moa'` itself (never hear moa's own recompute emit); every
 *   recompute emits `llm/models-updated` so pickers re-render.
 *
 * The SELF-ROUTE CHECK runs BEFORE any catalog metadata lookup, so
 * `resolveModel('moa','moa')` never recurses through `moa/moa` (§4.10); the
 * ladder arming rejection lives on the arming validation path, never here.
 *
 * @module
 */

import type {
  LlmModelInfo,
  LlmModelReasoningInfo,
  LlmProviderInfo,
  LlmReasoningEffortInfo,
  LlmResolvedModelInfo,
  ModelModality,
} from '@deepseek-ai/dsh-llm'
import { MODEL_ALIASES_NAMESPACE, type ModelRoutes } from '@dsh-cc/model-aliases'
import { SETTINGS_NAMESPACE } from '../settings.ts'
import { resolveTiers, TIER_ALIASES } from '../tiers.ts'

/** The registered provider route id. */
export const MOA_PROVIDER_ID = 'moa'

/** The single advertised model id under the provider route. */
export const MOA_MODEL_ID = 'moa'

/** The advertised model/provider display name. */
export const MOA_MODEL_DISPLAY_NAME = 'moa (tiered routing)'

/**
 * The moa catalog entry's tool-update mode (§4.10, codex-r42): the maximally
 * preserving mode — the outer pass keeps developer messages and update message
 * IDs so the inner tier's own projection reproduces the direct wire.
 */
export const MOA_TOOL_UPDATE = 'in-history' as const

/** `providerInfo('moa')` (§4.10). */
export const MOA_PROVIDER_INFO: LlmProviderInfo = { id: MOA_PROVIDER_ID, name: MOA_MODEL_DISPLAY_NAME }

/** The `llm/models-updated` provider argument of a moa recompute emit. */
export const MOA_MODELS_UPDATED_PROVIDER = MOA_PROVIDER_ID

/** The `settings/updated` namespaces that belong to the moa plugin itself. */
export const MOA_CATALOG_SETTINGS_NAMESPACES: readonly string[] = [String(SETTINGS_NAMESPACE)]

/** The alias-overlay namespace (a first-class invalidation trigger, §4.10). */
export const MOA_MODEL_ALIASES_NAMESPACE = String(MODEL_ALIASES_NAMESPACE)

/** One individually resolvable concrete ladder route (provider+model known). */
export interface MoaTierRoute {
  alias: string
  provider: string
  model: string
}

/** One entry of the configurable-provider directory (settings-namespace map). */
export interface MoaProviderDirectoryEntry {
  provider: string
  settingsNs: string
}

/** Injected seams of the catalog answers. */
export interface MoaCatalogDeps {
  /** The `ccModelRoutes` accessor (the ladder is re-read per use). */
  routes(): ModelRoutes | undefined
  /** Exact model metadata for one concrete tier route (per-route lookup). */
  resolveModelInfo?: ((provider: string, model: string, signal?: AbortSignal) => Promise<LlmResolvedModelInfo>) | undefined
  /** `llm/models-updated` emission seam (pickers re-render). */
  emitModelsUpdated?: (() => void) | undefined
  /** Warn sink (recompute failures). */
  warn?: ((message: string) => void) | undefined
}

/**
 * The individually resolvable ladder routes, one alias at a time: a tier
 * alias whose resolution lacks a provider or model is skipped (never a
 * collective ladder validation — a degenerate configuration still answers
 * the per-route union honestly).
 */
export function individuallyResolvableRoutes(routes: ModelRoutes | undefined): MoaTierRoute[] {
  if (routes === undefined) return []
  const resolved: MoaTierRoute[] = []
  for (const alias of TIER_ALIASES) {
    let route: { provider?: string | undefined; model?: string | undefined } | undefined
    try {
      route = routes.resolve(alias)
    } catch {
      route = undefined
    }
    if (route === undefined || route.provider === undefined || route.model === undefined) continue
    resolved.push({ alias, provider: route.provider, model: route.model })
  }
  return resolved
}

/**
 * The `listModels('moa')` posture (§4.2): the EMPTY list whenever no
 * resolvable ladder exists (degenerate configuration — the route stays
 * registered but invisible in pickers), one entry otherwise.
 */
export function moaListModels(routes: ModelRoutes | undefined): LlmModelInfo[] {
  if (routes === undefined) return []
  const ladder = resolveTiers(routes)
  if (!ladder.ok) return []
  return [{ provider: MOA_PROVIDER_ID, id: MOA_MODEL_ID, name: MOA_MODEL_DISPLAY_NAME }]
}

/** Shallow detached copy of one resolved model answer (the cache is ours). */
function cloneResolved(info: LlmResolvedModelInfo): LlmResolvedModelInfo {
  const reasoning: LlmModelReasoningInfo | undefined = info.reasoning === undefined
    ? undefined
    : {
        efforts: info.reasoning.efforts.map((effort) => ({
          id: effort.id,
          name: effort.name,
          ...(effort.description === undefined ? {} : { description: effort.description }),
        })),
        ...(info.reasoning.defaultEffort === undefined ? {} : { defaultEffort: info.reasoning.defaultEffort }),
      }
  return {
    provider: info.provider,
    id: info.id,
    name: info.name,
    ...(info.description === undefined ? {} : { description: info.description }),
    ...(info.inputModalities === undefined ? {} : { inputModalities: [...info.inputModalities] }),
    ...(info.context === undefined ? {} : { context: { contextWindow: info.context.contextWindow } }),
    ...(info.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: info.defaultMaxTokens }),
    ...(info.systemPromptUpdate === undefined ? {} : { systemPromptUpdate: info.systemPromptUpdate }),
    ...(info.toolUpdate === undefined ? {} : { toolUpdate: info.toolUpdate }),
    ...(reasoning === undefined ? {} : { reasoning }),
  }
}

/**
 * Compute the session-independent `resolveModel('moa','moa')` answer from the
 * LIVE ladder: context window minimum, reasoning-efforts union,
 * input-modalities ladder-wide UNION, `toolUpdate: 'in-history'`.
 */
export async function computeMoaResolvedModel(
  deps: MoaCatalogDeps,
  signal?: AbortSignal,
): Promise<LlmResolvedModelInfo> {
  const infos: LlmResolvedModelInfo[] = []
  const resolveInfo = deps.resolveModelInfo
  if (resolveInfo !== undefined) {
    for (const route of individuallyResolvableRoutes(deps.routes())) {
      // SELF-ROUTE CHECK BEFORE ANY CATALOG METADATA LOOKUP (§4.10): never
      // recurse through the moa/moa entry whose metadata we are computing.
      if (route.provider === MOA_PROVIDER_ID) continue
      signal?.throwIfAborted()
      try {
        infos.push(await resolveInfo(route.provider, route.model, signal))
      } catch (error) {
        if (signal?.aborted === true) throw error
        // An individually unresolvable route contributes nothing — the
        // forward walk skips it too.
      }
    }
  }
  let contextWindow: number | undefined
  const efforts = new Map<string, LlmReasoningEffortInfo>()
  const modalities = new Set<ModelModality>()
  for (const info of infos) {
    const window = info.context?.contextWindow
    if (typeof window === 'number' && Number.isInteger(window) && window > 0) {
      contextWindow = contextWindow === undefined ? window : Math.min(contextWindow, window)
    }
    for (const effort of info.reasoning?.efforts ?? []) {
      const key = String(effort.id)
      if (efforts.has(key)) continue
      efforts.set(key, {
        id: effort.id,
        name: effort.name,
        ...(effort.description === undefined ? {} : { description: effort.description }),
      })
    }
    if (info.inputModalities !== undefined) {
      for (const modality of info.inputModalities) modalities.add(modality)
    }
  }
  return {
    provider: MOA_PROVIDER_ID,
    id: MOA_MODEL_ID,
    name: MOA_MODEL_DISPLAY_NAME,
    toolUpdate: MOA_TOOL_UPDATE,
    ...(contextWindow === undefined ? {} : { context: { contextWindow } }),
    ...(efforts.size === 0 ? {} : { reasoning: { efforts: [...efforts.values()] } }),
    ...(modalities.size === 0 ? {} : { inputModalities: [...modalities] }),
  }
}

/**
 * The cached catalog provider: `providerInfo`, `listModels` posture and the
 * memoized `resolveModel` answer, invalidated + recomputed + re-announced on
 * the §4.10 triggers.
 */
export class MoaCatalog {
  private snapshot: LlmResolvedModelInfo | undefined
  private snapshotRevision = -1
  private revision = 0
  private pending = false
  private recomputing: Promise<void> | undefined

  constructor(private readonly deps: MoaCatalogDeps) {}

  /** `providerInfo(provider)` (§4.10). */
  providerInfo(provider: string): LlmProviderInfo {
    if (provider === MOA_PROVIDER_ID) return { ...MOA_PROVIDER_INFO }
    return { id: provider, name: provider }
  }

  /** `listModels(provider)` — the §4.2 picker posture. */
  listModels(provider: string): LlmModelInfo[] {
    if (provider !== MOA_PROVIDER_ID) return []
    return moaListModels(this.deps.routes())
  }

  /** `resolveModel('moa','moa')` — cached until the next invalidation. */
  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (provider !== MOA_PROVIDER_ID || model !== MOA_MODEL_ID) return { provider, id: model, name: model }
    if (this.snapshot !== undefined && this.snapshotRevision === this.revision) {
      return cloneResolved(this.snapshot)
    }
    if (this.recomputing !== undefined) {
      try {
        await this.recomputing
      } catch {
        // The recompute path warns; the inline compute below is the fallback.
      }
      if (this.snapshot !== undefined && this.snapshotRevision === this.revision) {
        return cloneResolved(this.snapshot)
      }
    }
    const revision = this.revision
    const computed = await computeMoaResolvedModel(this.deps, signal)
    if (revision === this.revision) {
      this.snapshot = computed
      this.snapshotRevision = revision
    }
    return cloneResolved(computed)
  }

  /** Invalidation entry (§4.10): drop the cache, recompute, re-emit. */
  invalidate(): void {
    this.revision += 1
    void this.recompute()
  }

  /**
   * Recompute the metadata answer now (coalesced) and emit
   * `llm/models-updated` so pickers re-render (§4.10).
   */
  recompute(): Promise<void> {
    this.pending = true
    if (this.recomputing === undefined) this.recomputing = this.drain()
    return this.recomputing
  }

  private async drain(): Promise<void> {
    try {
      do {
        this.pending = false
        const revision = this.revision
        let computed: LlmResolvedModelInfo
        try {
          computed = await computeMoaResolvedModel(this.deps)
        } catch (error) {
          this.deps.warn?.(`moa: catalog recompute failed (${error instanceof Error ? error.message : String(error)})`)
          return
        }
        if (revision === this.revision) {
          this.snapshot = computed
          this.snapshotRevision = revision
        }
        try {
          this.deps.emitModelsUpdated?.()
        } catch (error) {
          this.deps.warn?.(`moa: catalog recompute emit failed (${error instanceof Error ? error.message : String(error)})`)
        }
      } while (this.pending)
    } finally {
      this.recomputing = undefined
    }
  }
}

/** Whether `provider` is one of the ladder's tier providers (never moa). */
export function isTierProvider(provider: string, routes: ModelRoutes | undefined): boolean {
  if (provider === MOA_PROVIDER_ID) return false
  return individuallyResolvableRoutes(routes).some((route) => route.provider === provider)
}

/**
 * The settings namespaces that belong to the ladder's TIER providers: the
 * configurable-provider directory maps each provider route to its own
 * settings namespace (e.g. a pi-ai row's entry id), which is the only signal
 * a capability-only edit (a `modelOverrides` input change) gives the union.
 */
export function tierSettingsNamespaces(
  routes: ModelRoutes | undefined,
  directory: readonly MoaProviderDirectoryEntry[],
): Set<string> {
  const providers = new Set(
    individuallyResolvableRoutes(routes)
      .map((route) => route.provider)
      .filter((provider) => provider !== MOA_PROVIDER_ID),
  )
  const namespaces = new Set<string>()
  for (const entry of directory) {
    if (entry === undefined || entry === null) continue
    if (typeof entry.settingsNs !== 'string' || entry.settingsNs.length === 0) continue
    if (providers.has(entry.provider)) namespaces.add(entry.settingsNs)
  }
  return namespaces
}

/** A stable hash of the resolved ladder (all four aliases, unresolvable spelled out). */
export function catalogLadderHash(routes: ModelRoutes | undefined): string {
  const parts: string[] = []
  for (const alias of TIER_ALIASES) {
    let route: { provider?: string | undefined; model?: string | undefined } | undefined
    try {
      route = routes?.resolve(alias)
    } catch {
      route = undefined
    }
    parts.push(`${alias}=${route?.provider ?? ''}/${route?.model ?? ''}`)
  }
  return parts.join('|')
}

/** Injected event seam of the invalidation wiring (cordis `ctx.on` shape). */
export interface MoaCatalogInvalidationDeps {
  routes(): ModelRoutes | undefined
  directory(): readonly MoaProviderDirectoryEntry[]
  invalidate(): void
  on(event: 'settings/updated' | 'llm/models-updated', listener: (arg: string) => void): unknown
}

/**
 * Wire the §4.10 invalidation triggers: `settings/updated` for the moa
 * namespaces, the alias namespace and every tier provider's own settings
 * namespaces; `llm/models-updated` from any tier provider EXCLUDING
 * `provider === 'moa'` itself (a self-referential ladder would otherwise
 * livelock recompute/emit before the forward-time MOA_SELF_ROUTE guard is
 * ever reached).
 *
 * @returns disposer removing both listeners.
 */
export function wireMoaCatalogInvalidation(deps: MoaCatalogInvalidationDeps): () => void {
  const disposers: unknown[] = [
    deps.on('settings/updated', (ns) => {
      if (typeof ns !== 'string') return
      if (MOA_CATALOG_SETTINGS_NAMESPACES.includes(ns)) {
        deps.invalidate()
        return
      }
      if (ns === MOA_MODEL_ALIASES_NAMESPACE) {
        deps.invalidate()
        return
      }
      if (tierSettingsNamespaces(deps.routes(), deps.directory()).has(ns)) deps.invalidate()
    }),
    deps.on('llm/models-updated', (provider) => {
      if (typeof provider !== 'string') return
      // NEVER hear moa's own recompute emit (§4.10).
      if (provider === MOA_PROVIDER_ID) return
      if (isTierProvider(provider, deps.routes())) deps.invalidate()
    }),
  ]
  return () => {
    for (const dispose of disposers) {
      if (typeof dispose === 'function') {
        try {
          ;(dispose as () => unknown)()
        } catch {
          // A listener already removed with its fiber: nothing to undo.
        }
      }
    }
  }
}
