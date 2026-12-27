/** Tool definitions and scoped dispatch to plugin-owned executors. @module */
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { AnonymousEntries, NamedEntries, ScopedLayers, scopeOf, scopeChainOf } from '@deepseek-ai/dsh-scope'
import type { ScopeKey, ScopeLayer } from '@deepseek-ai/dsh-scope'
import { ToolExecutorUnavailableError } from './executor.ts'
import type { ToolExecutor, ToolBatchInput, ToolBatchResult } from './executor.ts'
import './events.ts'
// FORK DRIFT: side-effectful load registers the Code Mode dispatch session
// event types into KNOWN_SESSION_EVENT_TYPES (see types.ts).
import './types.ts'
import { instrumentToolExecution } from './current-execution.ts'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { projectToolSchema } from './schema.ts'
import { assertSupportedJsonSchema } from './json-schema.ts'
import { RUN_CODE_NAME, ToolActivationError, ToolCompositionError } from './contracts.ts'
import {
  findIncluded, inclusionCycle, mergeCandidate, resolveCandidate, resolveToolList,
  ToolRegistryUnavailableError,
} from './registry.ts'
import type { ToolRegistry, ToolSource } from './registry.ts'
import type {
  ToolDefinition, ToolRestriction, ToolExecution, ToolGuard, ToolGuardDenial,
  ResolvedToolSet, ToolActivationContext, ToolRegistrationOptions,
} from './contracts.ts'

declare module '@deepseek-ai/dsh-system-prompt' {
  interface AssembleContext {
    /** Step-owned tool selection; absent when inspecting registered definitions. */
    toolSet?: ResolvedToolSet
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Tool availability changes supplied by the tool registry. */
    'tool-registry': { kind: 'tool-registry' }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tools: ToolsService
  }
}

/** One name's candidate in a place: one definition, or every conflicting definition. */
type Candidate = ToolDefinition | ToolDefinition[]

/** One name's candidate in a place, with the registration behind it when one exists. */
interface PlacedCandidate {
  readonly candidate: Candidate
  readonly registration: ToolRegistration | undefined
}

/** A root selected in one scope; an unloaded root stays selected as unavailable. */
interface RootSelection {
  registry: ToolRegistry | undefined
}

/** One restriction compiled at registration for repeated live-global lookup. */
interface CompiledToolRestriction {
  readonly allow?: ReadonlySet<string>
  readonly deny?: ReadonlySet<string>
}

/** One registered definition and its step-time activation condition. */
interface ToolRegistration {
  readonly definition: ToolDefinition
  readonly when: ToolRegistrationOptions['when']
}

/** One scope's complete registry view, derived in a single layer traversal. */
interface ToolView {
  /** Visible definitions after restrictions, scoped shadowing, and inherited restrictions. */
  readonly visible: ReadonlyMap<string, ToolDefinition>
  /** Registrations behind {@link visible}, keyed by the same names. */
  readonly registrations: ReadonlyMap<string, ToolRegistration>
  /** Pre-restriction capability names used by prompt-order validation. */
  readonly knownNames: ReadonlySet<string>
  /** Current global names that a scoped restriction may name. */
  readonly restrictableNames: ReadonlySet<string>
}

/** One scope's complete tool-registry contribution. */
class ToolLayer implements ScopeLayer {
  readonly tools: NamedEntries<ToolRegistration>
  /** FORK DRIFT: capability names made known without a visible definition. */
  readonly reserved: NamedEntries<undefined>
  /** Registries whose entries this layer offers alongside its own registrations. */
  readonly includes = new AnonymousEntries<ToolSource>()
  readonly restrictions = new AnonymousEntries<CompiledToolRestriction>()

  constructor(scope: ScopeKey | undefined) {
    this.tools = new NamedEntries(name => new Error(scope === undefined
      ? `tool "${name}" is already registered (for a per-agent variant, register through that agent's \`agent.ctx\` instead)`
      : `tool "${name}" is already registered in this scope`))
    this.reserved = new NamedEntries(name => new Error(scope === undefined
      ? `tool name "${name}" is already reserved`
      : `tool name "${name}" is already reserved in this scope`))
  }

  /** Whether every contribution table in this aggregate layer is empty. */
  isEmpty(): boolean {
    return this.tools.isEmpty() && this.reserved.isEmpty() && this.includes.isEmpty() && this.restrictions.isEmpty()
  }

  /** Whether every compiled restriction in this layer admits a global tool name. */
  admits(name: string): boolean {
    for (const filter of this.restrictions.values()) {
      if ((filter.allow !== undefined && !filter.allow.has(name))
        || (filter.deny !== undefined && filter.deny.has(name))) return false
    }
    return true
  }

}

interface Registration {
  executor: ToolExecutor | undefined
}

class GuardLayer {
  readonly guards = new AnonymousEntries<ToolGuard>()
  isEmpty(): boolean { return this.guards.isEmpty() }
}

/** Concrete tool registry and scoped executor dispatcher. */
export class ToolsService extends Service {
  static inject = ['systemPrompt']
  static Config = z.object({
    mode: z.never().description('Removed. Mount a native or PTC tool executor instead.'),
    maxParallelSubCalls: z.never().description('Moved to the PTC tool executor configuration.'),
  })

  private readonly layers = new ScopedLayers(scope => new ToolLayer(scope), () => { this.ctx.emit('tools/change') })
  private readonly scoped = new WeakMap<ScopeKey, Registration>()
  private root: Registration | undefined
  private readonly guards = new ScopedLayers(() => new GuardLayer(), () => {})
  /** The root each scope selects; an unloaded root stays selected as unavailable. */
  private readonly roots = new WeakMap<object, RootSelection>()
  /** The `roots` key of the unscoped selection, which serves every scope without its own. */
  private readonly unscoped = {}
  /** Host registries by scope key, keyed like `roots`. */
  private readonly hosts = new WeakMap<object, ToolRegistry>()
  /** Roots that already include the registrations, which serve every scope that selects them. */
  private readonly includedRoots = new WeakSet<ToolRegistry>()
  /** Whether a layer read is walking inclusions (re-entry through one is a cycle). */
  private viewing = false
  /** Whether `ctx.tools` is calling into a root, which must not read `ctx.tools`. */
  private callingRoot = false
  /** The registrations each scope sees, which every selected root includes. */
  private readonly registrations: ToolSource = {
    get: (name, scope) => this.getRegistration(name, scope),
    getAll: scope => [...this.view(scope).visible.values()],
  }
  /** Emit `tools/change` from this service's own context, which outlives a caller that unloads. */
  private readonly notifyChange = (): void => { this.ctx.emit('tools/change') }

  constructor(ctx: Context) {
    super(ctx, 'tools')
    // FORK DRIFT: execution-identity instrumentation (current-execution.ts).
    // Registered here, so this listener is the OUTERMOST `tools/execute`
    // wrapper and snapshots the call identity before any plugin wrapper can
    // touch the mutable dispatch object. It enters the async-local context
    // around the delegated body dispatch only — the prepare() guards
    // (tools/pre-execute, checkGuards) run outside it.
    ctx.on('tools/execute', (exec, next) => instrumentToolExecution(exec, next))
    ctx.systemPrompt.tools(({ scope, toolSet }) => {
      const executor = this.selectExecutor(scope)
      const description = executor.describe(this.definitions(scope, toolSet))
      return { ...description, knownNames: description.knownNames ?? [...this.view(scope).knownNames] }
    })
  }


  /**
   * Register globally or in the calling agent scope. Scoped tools shadow
   * globals; duplicates within one layer and the reserved `run_code` name fail.
   * @param definition - tool schema, execution, and optional finalization/presentation callbacks.
   * @param options - optional step-time activation condition.
   * @returns the exact disposer that unregisters the tool.
   */
  register(definition: ToolDefinition, options: ToolRegistrationOptions = {}): () => void {
    const name = definition.name
    const output = (definition as Partial<ToolDefinition>).output
    if (output === undefined || typeof output !== 'object'
      || typeof output.render !== 'function'
      || (output.presentationMeta !== undefined && typeof output.presentationMeta !== 'function')) {
      throw new TypeError(`tool "${name}" must declare output { schema, render, presentationMeta? }`)
    }
    assertSupportedJsonSchema(output.schema)
    // FORK DRIFT (CI schema gate, test-mode arm): warn-only tripwire — a flat
    // parameter spec (the repo DSL) or an external schema outside the enforced
    // subset would otherwise degrade silently to a model-facing {}. Undefined/
    // null is skipped: external MCP tools may omit inputSchema.
    if (definition.parameters !== undefined && definition.parameters !== null) {
      try {
        assertSupportedJsonSchema(definition.parameters)
      } catch (error) {
        // In vitest an unsupported parameters schema must hard-fail instead of
        // degrading silently.
        if (process.env.VITEST !== undefined) {
          throw new Error(
            `tool "${name}" parameters is not a supported JSON Schema (${String(error)}); fix the schema or route the tool through defineTool`,
          )
        }
        this.ctx.logger.warn(
          `tool "${name}" parameters is not a supported JSON Schema; the model-facing schema may degrade (${String(error)})`,
        )
      }
    }
    const timeoutMs = definition.timeoutMs
    if (timeoutMs !== undefined
      && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new TypeError(`tool "${name}" timeoutMs must be a positive finite number`)
    }
    // Reserved unconditionally: any agent may select a code mode for itself,
    // so a name free to take under the deployment default would become a
    // collision the moment a preset mounted.
    if (name === RUN_CODE_NAME) {
      throw new Error(`tool name "${RUN_CODE_NAME}" is reserved for the PTC mode presentation transport and cannot be registered or shadowed`)
    }
    return this.layers.effect(
      this.ctx,
      layer => layer.tools.insert(name, { definition, when: options.when }),
      { label: 'tools.register()' },
    )
  }

  /**
   * FORK DRIFT: reserve a capability NAME in the calling layer without
   * registering a visible definition. A reserved name joins the
   * known/restrictable universe — a scope may later `restrict()` it away, and
   * `toolOrder` may list it — but it never reaches the model-facing schema
   * until a real `register()` supplies the definition. This is how a
   * deferred-tool registry seeds the names a composition may gate before their
   * heavy definitions load.
   *
   * The name stays out of {@link ToolsService.get} and
   * {@link ToolsService.schemas} (only registered definitions are visible).
   * Duplicate reservations within one layer fail, matching the duplicate-name
   * rule for {@link ToolsService.register}.
   * @param name - the capability name to make known without presenting.
   * @returns the exact disposer that clears the reservation.
   */
  reserve(name: string): () => void {
    if (name === RUN_CODE_NAME) {
      throw new Error(`tool name "${RUN_CODE_NAME}" is reserved for the Code Mode presentation transport and cannot be registered or shadowed`)
    }
    return this.layers.effect(
      this.ctx,
      layer => layer.reserved.insert(name, undefined),
      { label: 'tools.reserve()' },
    )
  }

  /**
   * FORK DRIFT: whether a global tool name passes every scoped restriction on
   * the viewing scope's chain. The answer ignores registration: a reserved or
   * not-yet-loaded name is admitted if no `allow`/`deny` on the chain masks it,
   * so a caller can gate whether a deferred capability may load for one agent.
   * A name masked by an `allow` list it is absent from, or present in a `deny`
   * list, is not admitted. When a name has multiple restrictions, they
   * intersect, matching registration visibility.
   * @param name - the capability name to test.
   * @param scope - the viewing scope (the agent); omitted for the global view, which has no restrictions.
   * @returns whether the name may load for that scope.
   */
  isAdmitted(name: string, scope?: ScopeKey): boolean {
    return this.layers.chainLayers(scope).every(layer => layer.admits(name))
  }

  /**
   * FORK DRIFT: the pre-restriction global/ancestor capability names a scoped
   * restriction may name (upstream's `view()` is private). Reserved names are
   * included, so a caller can gate a deferred capability before it loads.
   * @param scope - the viewing scope (the agent); omitted for the global view.
   * @returns the restrictable capability names for that scope.
   */
  restrictableNames(scope?: ScopeKey): ReadonlySet<string> {
    return this.view(scope).restrictableNames
  }

  /**
   * Restrict global tools for the calling agent scope. Empty filters, unknown
   * names, scope-local names, and reserved transport names fail. Restrictions
   * intersect; scoped registrations remain visible.
   * @param filter - global-tool mask: `allow` (keep only) and/or `deny` (remove).
   * @returns the exact disposer that lifts this restriction.
   */
  restrict(filter: ToolRestriction): () => void {
    const scope = scopeOf(this.ctx)
    if (scope === undefined) {
      throw new Error('tools.restrict() requires a scoped context (agent.ctx): a context-global restriction would mask every agent — deny the tool for the intended agent instead')
    }
    const allow = filter.allow
    const deny = filter.deny
    if (allow === undefined && deny === undefined) {
      throw new Error('tools.restrict({}) is a no-op: pass `allow` and/or `deny` (an empty filter is almost always a materialized-empty-config bug)')
    }
    const compiled: CompiledToolRestriction = {
      ...allow !== undefined ? { allow: new Set(allow) } : {},
      ...deny !== undefined ? { deny: new Set(deny) } : {},
    }
    if ([...allow ?? [], ...deny ?? []].includes(RUN_CODE_NAME)) {
      throw new Error(`tools.restrict() cannot name reserved PTC mode presentation transport "${RUN_CODE_NAME}"; restrict end-capability tools instead`)
    }
    const known = this.view(scope).restrictableNames
    const unknown = [...allow ?? [], ...deny ?? []].filter(name => !known.has(name))
    if (unknown.length > 0) {
      throw new Error(`tools.restrict() names unknown global tool${unknown.length > 1 ? 's' : ''} ${unknown.map(n => `"${n}"`).join(', ')}; known global tools: ${[...known].sort().join(', ') || '(none)'}`)
    }
    return this.layers.effect(
      this.ctx,
      layer => layer.restrictions.append(compiled),
      { label: 'tools.restrict()' },
    )
  }

  /**
   * Resolve visible tools and pre-restriction names. Restrictions across the
   * scope chain intersect over inherited global and ancestor tools; the viewing
   * scope's own registrations remain exempt. Nearer registrations shadow
   * farther ones. Pre-restriction names support restriction and prompt-order validation.
   * @param scope - the viewing scope (the agent), or undefined for the global view.
   * @returns the complete derived view for that scope.
   */
  private view(scope?: ScopeKey): ToolView {
    return this.read(() => this.deriveView(scope))
  }

  /** One layer traversal: registrations plus each inclusion's live entries. */
  private deriveView(scope?: ScopeKey): ToolView {
    const layers = this.layers.chainLayers(scope)
    const own = this.layers.peek(scope)
    const inheritedLayers = [this.layers.global, ...layers.filter(layer => layer !== own)]
    /** Every name a layer can offer: registrations plus each inclusion's unscoped entries. */
    const namesOf = (layer: ToolLayer): string[] => [
      ...layer.tools.keys(),
      ...[...layer.includes.values()].flatMap(source => source.getAll().map(tool => tool.name)),
    ]
    /** One place's candidates: its registrations, then each inclusion's entries for this scope. */
    const candidatesOf = (layer: ToolLayer | undefined): Map<string, PlacedCandidate> => {
      const byName = new Map<string, PlacedCandidate>()
      if (layer === undefined) return byName
      const place = (name: string, definition: ToolDefinition, registration: ToolRegistration | undefined): void => {
        const existing = byName.get(name)
        byName.set(name, existing === undefined
          ? { candidate: definition, registration }
          : { candidate: mergeCandidate(existing.candidate, definition), registration: existing.registration ?? registration })
      }
      for (const [name, registration] of layer.tools.entries()) place(name, registration.definition, registration)
      for (const source of layer.includes.values()) {
        for (const definition of source.getAll(scope)) place(definition.name, definition, undefined)
      }
      return byName
    }
    const visible = new Map<string, ToolDefinition>()
    const registrations = new Map<string, ToolRegistration>()
    const knownNames = new Set<string>()
    const restrictableNames = new Set<string>()
    for (const layer of inheritedLayers) {
      for (const name of namesOf(layer)) {
        knownNames.add(name)
        restrictableNames.add(name)
      }
    }
    const inherited = new Map<string, PlacedCandidate>()
    for (const layer of inheritedLayers) {
      for (const [name, placed] of candidatesOf(layer)) {
        const existing = inherited.get(name)
        inherited.set(name, existing === undefined ? placed : {
          candidate: mergeCandidate(existing.candidate, resolveCandidate(name, placed.candidate)!),
          registration: existing.registration ?? placed.registration,
        })
      }
    }
    for (const [name, placed] of inherited) {
      if (layers.every(layer => layer.admits(name))) {
        const definition = resolveCandidate(name, placed.candidate)!
        visible.set(name, definition)
        registrations.set(name, placed.registration ?? { definition, when: undefined })
      }
    }
    if (own !== undefined) {
      for (const name of namesOf(own)) knownNames.add(name)
      for (const [name, placed] of candidatesOf(own)) {
        const definition = resolveCandidate(name, placed.candidate)!
        visible.set(name, definition)
        registrations.set(name, placed.registration ?? { definition, when: undefined })
      }
    }
    // FORK DRIFT: reserved names are known and restrictable but never visible:
    // they enter the inherited universe (so a scope may gate them before load)
    // without a definition to present. Chain + global, same inheritance shape
    // as tools.
    for (const { reserved } of [this.layers.global, ...layers]) {
      for (const name of reserved.keys()) {
        knownNames.add(name)
        restrictableNames.add(name)
      }
    }
    return { visible, registrations, knownNames, restrictableNames }
  }

  /**
   * Look up a tool as one scope sees it (scoped
   * shadows global; a restricted-away global reads as absent). Presenters pass
   * the calling agent so the rendered card matches the definition that
   * actually executed.
   * @param name - the tool name as registered.
   * @param scope - the viewing scope (the agent); omitted = the global view.
   * @param toolSet - step admission; omit only to inspect registered definitions.
   * @returns the definition the scope resolves, or undefined when none is visible.
   */
  /**
   * Resolve the deciding candidate a scope sees, by name only (upstream's
   * single-name resolution — the fork's whole-view enumeration stays inside
   * `deriveView`): own-layer candidate first, then every chain restriction's
   * `admits` gate, then ancestors nearest-first, then the global layer. A
   * candidate merge across layers is NOT performed: the deciding layer's
   * candidate wins exactly as upstream's walk does.
   * @param name - tool name to resolve.
   * @param scope - the viewing scope; omitted reads the unscoped view.
   * @returns the deciding candidate, or undefined when a restriction denies
   *   the name or no layer offers it.
   */
  getRegistration(name: string, scope?: ScopeKey): ToolDefinition | undefined {
    return resolveCandidate(name, this.candidateOf(name, scope))
  }

  /**
   * Resolve ONE name's candidate across the layer chain, without the
   * whole-view enumeration (upstream's single-name walk): own-layer candidate
   * first, then every chain restriction's `admits` gate, then ancestors
   * nearest-first, then the global layer.
   * @param name - tool name to resolve.
   * @param scope - the viewing scope; omitted reads the unscoped view.
   * @returns the deciding candidate, or undefined when a restriction denies
   *   the name or no layer offers it.
   */
  private candidateOf(name: string, scope?: ScopeKey): ToolDefinition | undefined {
    const layers = this.layers.chainLayers(scope)
    const own = this.layers.peek(scope)
    const owned = this.candidateInLayer(name, own, scope)
    if (owned !== undefined) return owned
    if (!layers.every(layer => layer.admits(name))) return undefined
    for (const layer of layers.toReversed()) {
      if (layer === own) continue
      const inherited = this.candidateInLayer(name, layer, scope)
      if (inherited !== undefined) return inherited
    }
    return this.candidateInLayer(name, this.layers.global, scope)
  }

  /** One name's candidate in one layer: its registrations, then each inclusion's entries for this scope. */
  private candidateInLayer(name: string, layer: ToolLayer | undefined, scope?: ScopeKey): ToolDefinition | undefined {
    if (layer === undefined) return undefined
    const registered = layer.tools.get(name)
    if (registered !== undefined) return registered.definition
    for (const source of layer.includes.values()) {
      const found = source.getAll(scope).find(definition => definition.name === name)
      if (found !== undefined) return found
    }
    return undefined
  }

  get(name: string, scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolDefinition | undefined {
    if (toolSet !== undefined) return toolSet.view(scope).get(name)
    const root = this.rootFor(scope)
    return root === undefined ? this.view(scope).visible.get(name) : this.callRoot(() => this.selectRoot(scope).get(name, scope))
  }

  /**
   * Resolve the definition a call may execute. With a step's admitted set, the
   * set decides; without one, conditional registrations are unavailable.
   * @param name - the tool name as registered.
   * @param scope - the calling agent; omitted = the global view.
   * @param toolSet - step admission, or omitted for a call outside a model step.
   * @returns the executable definition, or undefined when the call must fail as `UNKNOWN_TOOL`.
   */
  executable(name: string, scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolDefinition | undefined {
    if (toolSet !== undefined) return toolSet.view(scope).get(name)
    const view = this.view(scope)
    const root = this.rootFor(scope)
    if (root === undefined) {
      return view.registrations.get(name)?.when === undefined ? view.visible.get(name) : undefined
    }
    const definition = this.callRoot(() => this.selectRoot(scope).get(name, scope))
    if (definition === undefined) return undefined
    const registration = view.registrations.get(name)
    // A conditional registration stays unavailable outside a resolved set even
    // when a root lists it; the identity match decides, measured at admission.
    return registration !== undefined && registration.definition === (definition.origin ?? definition) && registration.when !== undefined
      ? undefined
      : definition
  }

  /**
   * Resolve conditions once for this step without changing shared registrations.
   * Cancellation or a rejected condition publishes no partial selection. Removed
   * registrations cannot be restored by a late condition result.
   * @param context - preparing agent, captured model selection, and cancellation.
   * @returns the complete selection; the caller disposes it after its tool batch settles.
   */
  async resolve(context: ToolActivationContext): Promise<ResolvedToolSet> {
    const { agent, signal } = context
    signal.throwIfAborted()
    const view = this.view(agent)
    const source = this.currentSource(agent)
    const admitted = new Map<string, ToolDefinition>()
    for (const [name, definition] of source) {
      const registration = view.registrations.get(name)
      const when = registration !== undefined && registration.definition === (definition.origin ?? definition) ? registration.when : undefined
      let enabled: boolean
      try {
        enabled = when === undefined || await when(context)
      } catch (cause: unknown) {
        signal.throwIfAborted()
        throw new ToolActivationError(name, cause)
      }
      signal.throwIfAborted()
      if (enabled) admitted.set(name, definition)
    }
    let closed = false
    return Object.freeze({
      dispose: () => { closed = true },
      view: (scope: ScopeKey | undefined): ReadonlyMap<string, ToolDefinition> => {
        const visible = new Map<string, ToolDefinition>()
        if (closed || scope !== agent) return visible
        const current = this.currentSource(agent)
        for (const [name, definition] of admitted) {
          if (current.get(name) === definition) visible.set(name, definition)
        }
        return visible
      },
    })
  }

  /**
   * Read the visible capability definitions for descriptions and program bindings.
   * @param scope - viewing Agent or preset; omitted selects the global view.
   * @param toolSet - step admission; omit only to inspect registered definitions.
   * @returns definitions after scoped shadowing and restrictions, limited to the step's admission when given.
   */
  definitions(scope?: ScopeKey, toolSet?: ResolvedToolSet): readonly ToolDefinition[] {
    if (toolSet !== undefined) return [...toolSet.view(scope).values()]
    const root = this.rootFor(scope)
    return root === undefined ? [...this.view(scope).visible.values()] : this.callRoot(() => [...this.selectRoot(scope).getAll(scope)])
  }

  /**
   * Project visible definitions onto the allowlisted model-facing schema fields,
   * excluding execution and presentation callbacks.
   * @param scope - the viewing scope (the agent); omitted = the global view.
   * @param toolSet - step admission, or omitted for registered-definition inspection.
   * @returns one deep-cloned schema per visible tool.
   */
  schemas(scope?: ScopeKey, toolSet?: ResolvedToolSet): ToolSchema[] {
    return this.definitions(scope, toolSet).map(definition => projectToolSchema(definition, true))
  }
  /** The definitions a scope's callers resolve: a selected root's listing, or the layers. */
  private currentSource(scope?: ScopeKey): ReadonlyMap<string, ToolDefinition> {
    const root = this.rootFor(scope)
    if (root === undefined) return this.view(scope).visible
    return new Map(this.callRoot(() => resolveToolList(this.selectRoot(scope).getAll(scope))).map(definition => [definition.name, definition]))
  }

  /**
   * List the entries a scope sees. With a root selected the root's listing
   * decides (several definitions under one name fail); otherwise the layers.
   * @param scope - viewing Agent or preset; omitted selects the global view.
   * @returns entries in registration order.
   */
  getAll(scope?: ScopeKey): readonly ToolDefinition[] {
    const root = this.rootFor(scope)
    return root === undefined ? [...this.view(scope).visible.values()] : this.callRoot(() => resolveToolList(this.selectRoot(scope).getAll(scope)))
  }

  /**
   * Include another registry's entries in the calling scope; they reach roots as
   * registrations do. Each query reads the source live for the viewing scope.
   * Descendant scopes inherit the entries, so their restrictions apply; the
   * including scope's own restrictions do not.
   * @param registry - source that keeps ownership of its definitions.
   * @returns the exact disposer that removes this inclusion.
   * @throws ToolCompositionError when the scope already offers another definition under one of the source's names.
   */
  include(registry: ToolSource): () => void {
    this.read(() => {
      const layer = this.ownLayer()
      const sources = [...layer?.includes.values() ?? [], registry]
      for (const name of new Set(registry.getAll().map(definition => definition.name))) {
        resolveCandidate(name, findIncluded(name, layer?.tools.get(name)?.definition, sources, undefined))
      }
    })
    return this.layers.effect(this.ctx, layer => layer.includes.append(registry), { label: 'tools.include()' })
  }

  /**
   * Select a root registry in the calling scope. The root receives the
   * registrations its scope sees and answers the lookups and dispatch of every
   * scope that selects it (nearest scope first, then the unscoped selection).
   * @param registry - initialized root owned by the contributing plugin.
   * @returns the effect disposer. Unloading leaves the selection unavailable until it is replaced.
   * @throws Error when the calling scope already has a live root.
   * @throws ToolCompositionError when the root reads ctx.tools during the selection probe.
   */
  setRoot(registry: ToolRegistry): () => void {
    const scope = scopeOf(this.ctx)
    const key = scope ?? this.unscoped
    const existing = this.roots.get(key)
    if (existing?.registry !== undefined) throw new Error('Only one root tool registry may be installed in each scope')
    const record: RootSelection = { registry }
    const select = (selection: RootSelection | undefined): void => {
      if (selection === undefined) this.roots.delete(key)
      else this.roots.set(key, selection)
    }
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup; preserve the Cordis disposer identity
    return this.ctx.effect(function* (this: ToolsService) {
      const undo = this.callRoot(() => {
        const removeInclusion = this.includedRoots.has(registry) ? undefined : registry.include(this.registrations)
        try {
          resolveToolList(registry.getAll(scope))
        } catch (error: unknown) {
          removeInclusion?.()
          throw error
        }
        return removeInclusion
      })
      select(record)
      let committed = false
      yield () => {
        // Keep an unloaded selection so calls cannot fall through to a different root.
        if (committed) record.registry = undefined
        else {
          // A throwing tools/change observer failed the selection: restore the earlier state.
          select(existing)
          undo?.()
        }
        this.notifyChange()
      }
      this.notifyChange()
      committed = true
      this.includedRoots.add(registry)
    }.bind(this), 'tools.setRoot()')
  }

  /** The calling scope's existing layer; the global layer for an unscoped context. */
  private ownLayer(): ToolLayer | undefined {
    const scope = scopeOf(this.ctx)
    return scope === undefined ? this.layers.global : this.layers.peek(scope)
  }

  /** Run one read of contributions, rejecting a read that re-enters through an inclusion. */
  private read<T>(read: () => T): T {
    if (this.viewing) throw inclusionCycle()
    this.viewing = true
    try {
      return read()
    } finally {
      this.viewing = false
    }
  }

  /** Run one call into a root registry, rejecting a root that reads ctx.tools. */
  private callRoot<T>(call: () => T): T {
    if (this.viewing) throw inclusionCycle()
    if (this.callingRoot) {
      throw new ToolCompositionError('a root tool registry must not include or read ctx.tools; ctx.tools.setRoot() gives the root the registrations each scope sees')
    }
    this.callingRoot = true
    try {
      return call()
    } finally {
      this.callingRoot = false
    }
  }

  /**
   * The root the scope selects, or undefined when no root is selected on its chain.
   * @throws ToolRegistryUnavailableError when a selection exists but was unloaded.
   */
  private rootFor(scope?: ScopeKey): ToolRegistry | undefined {
    const keys: object[] = [...scopeChainOf(scope), this.unscoped]
    const record = keys.map(key => this.roots.get(key)).find(found => found !== undefined)
    if (record === undefined) return undefined
    if (record.registry === undefined) throw new ToolRegistryUnavailableError()
    return record.registry
  }

  /**
   * Resolve the nearest root selected along the scope chain, ending with the unscoped selection.
   * @param scope - Agent or preset scope; omitted reads only the unscoped selection.
   * @returns the selected root; throws when it is missing or unloaded.
   */
  private selectBaseRoot(scope?: ScopeKey): ToolRegistry {
    const record = [...scopeChainOf(scope), this.unscoped].map(key => this.roots.get(key)).find(found => found !== undefined)
    if (record?.registry === undefined) throw new ToolRegistryUnavailableError()
    return record.registry
  }

  /**
   * The registry that answers a scope's lookups: the nearest host
   * registry, which reads the scope's root, else the root itself.
   * @param scope - Agent or preset scope; omitted reads only the unscoped selections.
   * @throws ToolRegistryUnavailableError when the scope's root is missing or unloaded.
   */
  private selectRoot(scope?: ScopeKey): ToolSource {
    const root = this.selectBaseRoot(scope)
    return [...scopeChainOf(scope), this.unscoped].map(key => this.hosts.get(key)).find(found => found !== undefined) ?? root
  }

  /**
   * Select the execution host registry for the calling scope and the scopes
   * below it without their own. `ctx.tools` includes the root each viewing
   * scope selects in it, resolved at every query, so it stays above any root
   * the scope selects, including one that loads later or reloads; lookups,
   * declarations, and calls then go through it. It offers the root's entries
   * on execution hosts, such as copies with `resolveHost` whose
   * `origin` names the root's definition, and must not read `ctx.tools`.
   * Selecting or removing it emits `tools/change`.
   * @param registry - the execution host registry; its `include()` receives, once, a view of the root each scope selects.
   * @returns the effect disposer that removes the registry and its inclusion.
   * @throws Error when the calling scope already has a host registry.
   * @throws ToolCompositionError when the registry reads `ctx.tools` or offers conflicting entries for the calling scope's root.
   */
  setHosts(registry: ToolRegistry): () => void {
    const scope = scopeOf(this.ctx)
    const key = scope ?? this.unscoped
    if (this.hosts.has(key)) throw new Error('Only one tool host registry may be set in each scope')
    // oxlint-disable-next-line typescript/no-misused_promises -- synchronous cleanup; preserve the Cordis disposer identity
    return this.ctx.effect(function* (this: ToolsService) {
      // Each lookup resolves the requesting scope's current root, so a root that loads later or reloads is seen.
      const removeInclusion = this.callRoot(() => registry.include({
        get: (name, viewer) => this.selectBaseRoot(viewer).get(name, viewer),
        getAll: viewer => this.selectBaseRoot(viewer).getAll(viewer),
      }))
      this.hosts.set(key, registry)
      yield () => {
        this.hosts.delete(key)
        removeInclusion()
        this.notifyChange()
      }
      const record = [...scopeChainOf(scope), this.unscoped].map(found => this.roots.get(found)).find(found => found !== undefined)
      // A registry that cannot offer the root's entries fails here instead of at the first model step.
      if (record?.registry !== undefined) this.callRoot(() => resolveToolList(registry.getAll(scope)))
      this.notifyChange()
    }.bind(this), 'tools.setHosts()')
  }

  /**
   * Provide the executor for the calling scope; an unscoped contribution is the deployment default.
   * Rendering any executor-owned section requires the viewing scope's selection to remain available.
   * @param executor - initialized provider owned by the contributing plugin.
   * @returns the effect disposer. Unloading leaves the selection unavailable until it is replaced.
   */
  setExecutor(executor: ToolExecutor): () => void {
    const scope = scopeOf(this.ctx)
    const existing = scope === undefined ? this.root : this.scoped.get(scope)
    if (existing?.executor !== undefined) throw new Error('Only one tool executor may be registered in each scope')
    const record: Registration = { executor }
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup; preserve the Cordis disposer identity
    return this.ctx.effect(function* (this: ToolsService) {
      for (const section of executor.sections ?? []) {
        yield this.ctx.systemPrompt.section({
          name: section.name,
          order: section.order,
          ...section.interpolate === undefined ? {} : { interpolate: section.interpolate },
          text: ({ scope, toolSet }) => {
            if (this.selectExecutor(scope) !== executor) return ''
            return typeof section.text === 'function' ? section.text(this.definitions(scope, toolSet)) : section.text
          },
        })
      }
      if (scope === undefined) this.root = record
      else this.scoped.set(scope, record)
      yield () => {
        // Keep an unavailable selection so a program cannot fall through to a different executor.
        record.executor = undefined
      }
    }.bind(this), 'tools.setExecutor()')
  }

  /**
   * Resolve the nearest scoped provider, or the deployment default.
   * @param scope - Agent or preset scope; omitted selects only the root contribution.
   * @returns the selected executor; throws when it is missing or unloaded.
   */
  private selectExecutor(scope?: ScopeKey): ToolExecutor {
    let record: Registration | undefined
    for (const key of scopeChainOf(scope)) {
      record = this.scoped.get(key)
      if (record !== undefined) break
    }
    record ??= this.root
    const executor = record?.executor
    if (executor === undefined) throw new ToolExecutorUnavailableError()
    return executor
  }

  /**
   * Delegate a raw call batch to its Agent's provider or the deployment default.
   * Select at dispatch; accepted batches settle through that provider even if it unloads.
   * @param input - original calls, optional owning Agent, and optional logging step.
   * @returns the selected executor's settled batch; unavailable selections reject.
   */
  async execute(input: ToolBatchInput): Promise<ToolBatchResult> {
    return this.selectExecutor(input.agent).execute(input)
  }

  /**
   * Register a monotonic denial in the calling scope.
   * @param guard - evaluated after extensible pre-execute policy by the shared pipeline.
   * @returns the effect disposer that removes this guard.
   */
  guard(guard: ToolGuard): () => void {
    return this.guards.effect(this.ctx, layer => layer.guards.append(guard), { label: 'tools.guard()' })
  }

  /**
   * Check global and inherited guards after pre-execute policy and approval resolve.
   * @param exec - invocation whose guards are checked before dispatch.
   * @returns the first denial with its optional structured identity, or undefined when no guard denies.
   */
  checkGuards(exec: ToolExecution): ToolGuardDenial | undefined {
    for (const layer of [this.guards.global, ...this.guards.chainLayers(exec.agent)]) {
      for (const guard of layer.guards.values()) {
        const denial = guard(exec)
        if (denial !== undefined) return typeof denial === 'string' ? { reason: denial } : denial
      }
    }
    return undefined
  }

}

export default ToolsService

export * from './contracts.ts'
export * from './registry.ts'
export * from './executor.ts'
export * from './schema.ts'
export * from './json-schema.ts'
export * from './presentation.ts'
export { ToolsService as ToolRuntime }

// FORK DRIFT deltas re-exported from the package barrel.
export { currentToolExecution } from './current-execution.ts'
export { CodeRunFailedError } from './cc-executor.ts'
export type { ToolPresentationMode } from './cc-executor.ts'
export { CODE_DISPATCH_EVENT, CODE_DISPATCH_START_EVENT } from './types.ts'
export type { CodeDispatchEventData, CodeDispatchStartEventData } from './types.ts'
export {
  CC_TO_HARNESS_TOOLS,
  KNOWN_HARNESS_TOOLS,
  translateToolNames,
  ccToolAliases,
  ccCanonicalToolName,
  type ToolNameTranslationPolicy,
} from './cc-names.ts'
export type { JsonValue } from '@deepseek-ai/dsh-util-values'
