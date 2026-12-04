/**
 * Composable tool registries: the root a scope selects, the entries an
 * inclusion offers, and the failures a composition reports.
 *
 * FORK DRIFT (harness 0.2.3-alpha.3, scoped tool registries): upstream
 * `74cf97c265` moved model-facing execution INTO the registry, so
 * `ctx.tools.setExecutor` no longer exists upstream. This fork keeps its
 * externally-owned executor (see `./cc-executor.ts`) and adopts only the
 * registry-composition half: a root registry a scope selects, and inclusions.
 *
 * @module @dsh-cc/tools/registry
 */
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type { ToolDefinition } from './contracts.ts'

/**
 * A set of directly callable entries. A native root offers its entries as
 * model-callable tools; a PTC root binds every registered tool in programs.
 * Registrations and inclusions return their exact disposers.
 */
export interface ToolRegistry {
  /**
   * Add one entry. A registry without scopes ignores the caller's scope.
   * @param tool - validated definition; duplicate names in the same place fail.
   * @returns the disposer that removes exactly this registration.
   */
  register(tool: ToolDefinition): () => void
  /**
   * Read another registry's entries at every query. The source keeps ownership
   * of its definitions; its later additions and removals appear in the next query.
   * @param registry - source whose `get()` and `getAll()` entries this registry includes.
   * @returns the disposer that removes exactly this inclusion.
   */
  include(registry: Pick<ToolRegistry, 'get' | 'getAll'>): () => void
  /**
   * Resolve one entry as a scope sees it.
   * @param name - entry name.
   * @param scope - viewing Agent or preset; omission selects the unscoped view.
   * @returns the entry, or undefined when the scope has none with that name.
   * @throws ToolCompositionError when the deciding place offers several definitions for the name.
   */
  get(name: string, scope?: ScopeKey): ToolDefinition | undefined
  /**
   * List the entries a scope sees. A registry lists every definition of a name
   * that has several, so a registry that includes it decides that name in its
   * own place.
   * @param scope - viewing Agent or preset; omission selects the unscoped view.
   * @returns entries in registration order.
   */
  getAll(scope?: ScopeKey): readonly ToolDefinition[]
}

/** The minimal shape an inclusion reads from its source. */
export type ToolSource = Pick<ToolRegistry, 'get' | 'getAll'>

/** The candidate under one name: one definition, or every conflicting definition. */
type Candidate = ToolDefinition | ToolDefinition[]

/**
 * A tool name resolves to more than one definition in the place that decides
 * it, or a registry inclusion reaches the registry being queried.
 */
export class ToolCompositionError extends HarnessError {
  /** @param message - names the ambiguous tool or the inclusion cycle. */
  constructor(message: string) {
    super(message, 'INVALID_TOOL_COMPOSITION')
    this.name = 'ToolCompositionError'
  }
}

/** The selected root registry is missing or unloaded; another registry must not take its calls. */
export class ToolRegistryUnavailableError extends HarnessError {
  constructor() {
    super('The selected tool registry is unavailable. Load a native or PTC tool registry in this composition before running the agent.', 'TOOL_REGISTRY_UNAVAILABLE')
    this.name = 'ToolRegistryUnavailableError'
  }
}

/** The failure of a read that re-enters `ctx.tools` through an included registry. */
export function inclusionCycle(): ToolCompositionError {
  return new ToolCompositionError('tool registry inclusion cycle reaches ctx.tools')
}

/** The first line of a definition's description, for ambiguity diagnostics. */
function summaryLine(description: string): string {
  return description.split('\n')[0] ?? ''
}

/** Build the failure for a name with several definitions in the deciding place. */
export function ambiguousTool(name: string, definitions: readonly ToolDefinition[]): ToolCompositionError {
  const described = definitions.map(definition => JSON.stringify(summaryLine(definition.description))).join(', ')
  return new ToolCompositionError(`tool "${name}" has several definitions in the place that decides it: ${described}`)
}

/** Fold one definition onto a candidate: the same definition stays one, another conflicts. */
export function mergeCandidate(existing: Candidate | undefined, definition: ToolDefinition): Candidate {
  if (existing === undefined) return definition
  if (Array.isArray(existing)) {
    if (!existing.includes(definition)) existing.push(definition)
    return existing
  }
  return existing === definition ? existing : [existing, definition]
}

/** Resolve one deciding candidate. @throws ToolCompositionError when it holds several definitions. */
export function resolveCandidate(name: string, candidate: Candidate | undefined): ToolDefinition | undefined {
  if (candidate === undefined) return undefined
  if (Array.isArray(candidate)) throw ambiguousTool(name, candidate)
  return candidate
}

/**
 * Find one name among a place's own definition and its included registries.
 * @param own - the place's own definition for the name, if any.
 * @param sources - registries included in the place.
 * @param name - entry name to find.
 * @param scope - viewing scope passed to every included registry.
 * @returns the definition, the conflicting definitions when several differ, or undefined.
 */
export function findIncluded(name: string, own: ToolDefinition | undefined, sources: Iterable<ToolSource>, scope: ScopeKey | undefined): Candidate | undefined {
  let found: Candidate | undefined = own
  for (const source of sources) {
    const definition = source.get(name, scope)
    if (definition !== undefined) found = mergeCandidate(found, definition)
  }
  return found
}

/**
 * Resolve a registry listing to one definition per name.
 * @param definitions - a registry's `getAll()` result.
 * @returns definitions in first-seen order.
 * @throws ToolCompositionError when the listing offers several definitions under one name.
 */
export function resolveToolList(definitions: readonly ToolDefinition[]): ToolDefinition[] {
  const byName = new Map<string, Candidate>()
  for (const definition of definitions) byName.set(definition.name, mergeCandidate(byName.get(definition.name), definition))
  return [...byName].map(([name, candidate]) => resolveCandidate(name, candidate)!)
}
