/**
 * Entry-backed namespace routing for the settings cascade (design
 * docs/plans/2026-12-22-web-model-config-entry-routing.md D1/D2/D3).
 *
 * A route (`{ns, entryId}` config row) turns one settings namespace into a
 * profile-patch entry-config view instead of a user-layer-document section:
 *
 * - `get(ns)` serves the entry's composed config projected onto the namespace
 *   form (the same face the TUI writes and the decision lane reads);
 * - `describe()` serves the FULL wire view the configuration page diffs
 *   against — `value` (composed projection), `user` (override projection),
 *   `base` (inherited projection), the schema-derived form, `secrets`
 *   redaction view, and the revision mirrored verbatim from the harness
 *   derivation (hash of `[fiber.uid, schema.toJSON(), entry.options.config ?? {}]`).
 *   Every field is computed fresh from `configEditor.entries()` /
 *   `configuration()` on EACH pass (no value caches; the only retained state
 *   is the revision-previous map), so an external patch edit is visible on
 *   the next read;
 * - `update` / `replace` / `mutate(ns)` run as ONE `configEditor.edit`
 *   transaction with the revision fence INSIDE the callback, path ops
 *   reduced against the OVERRIDE record (never the composed face — the
 *   PR #486 no-inherited-promotion invariant), volatile-only path validation,
 *   and the final-config reset rule that lets the editor delete the override
 *   row natively.
 *
 * A routed namespace never touches the user-layer document, its watcher, or
 * the cascade's shadow: the base provider skips its registration in `publish`
 * through the `isEntryRouted` hook.
 *
 * @module @dsh-cc/settings/cascade/entry-routes
 */

import type { Context } from '@deepseek-ai/cordis'
import { resolveConfig } from '@deepseek-ai/cordis'
import type z from '@deepseek-ai/schemastery'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { SettingsDescribeOptions, SettingsDescriptor, SettingsPathOp } from '../contract.ts'
import { SettingsConflictError, cloneJsonShaped, isPlainObject } from '../contract.ts'
import { emitDocumentUpdated } from '../events.ts'
import type { CommitDeps } from '../events.ts'
import { withEntryEditChain } from '../entry-config.ts'
import { parseSettingsNamespace } from '../namespace.ts'
import { redactSecrets } from '../redact.ts'
import type { SettingsNamespace } from '../types.ts'
import { plainConfig, projectForm, volatileForm } from './entry-projection.ts'
import { assertVolatileNext, change, finalConfig, prepareWriteInput, type WriteMode } from './entry-write.ts'
import type { EntryRouteConfig } from './spec.ts'

/** Value mirror of cordis `FiberState.ACTIVE` (a const enum has no runtime object). */
const FIBER_ACTIVE = 2

/** One resolved route: the namespace and the entry whose config serves it. */
interface Route {
  readonly ns: SettingsNamespace
  readonly entryId: string
}

/** Revision-previous mirror entry (the harness derivation state). */
interface RouteRevision {
  readonly raw: string | undefined
  readonly revision: number
}

/** Duck-typed configEditor entry row (`entries()` view; real shape is cordis `Entry`). */
interface RoutedEntryRow {
  options: { id?: unknown; name?: unknown; config?: Record<string, unknown> }
  fiber?: {
    uid?: number | null
    state?: number
    runtime?: { Config?: unknown } | null
    effectiveConfig?: unknown
  }
}

/** Duck-typed configEditor row (`configuration()` view). */
interface RoutedConfigurationRow {
  entry?: { options?: { id?: unknown } }
  inherited?: Record<string, unknown>
  override?: Record<string, unknown>
}

/** Duck-typed configEditor face the routing engine reads and edits through. */
interface RoutedEditorFace {
  entries?(): RoutedEntryRow[]
  configuration?(): RoutedConfigurationRow[]
  edit?(entry: object, change: (current: Record<string, unknown>, base: Record<string, unknown>) => Record<string, unknown>): Promise<void>
}

/** One route resolved against the live loader entries. */
interface ResolvedRoute {
  readonly entry: RoutedEntryRow
  readonly schema: z
  /** The plain form schema (volatile projection); undefined when no field is live. */
  readonly form: z | undefined
}

/** Services the routing engine reads (the owning cascade provides them). */
export interface EntryRouteDeps {
  /** Provider context: resolves `configEditor` and carries the event bus. */
  readonly ctx: Context
  /** Contained event fan-out deps for `settings/document-updated` (read fresh per emit). */
  commitDeps(): CommitDeps
  /** Whether the provider is disposed (suppresses deferred refresh work). */
  readonly isClosed: () => boolean
}

/**
 * The entry-routed faces of one cascade: the route table, the revision
 * mirror, and the five-face interception. Constructed once from the cascade's
 * `Config.entryRoutes`; an empty table compiles to no interception at all.
 */
export class EntryRoutes {
  private readonly routes = new Map<SettingsNamespace, Route>()
  private readonly revisions = new Map<SettingsNamespace, RouteRevision>()

  /**
   * @param deps - the owning provider's context, event fan-out, and closed guard.
   * @param routes - the configured `{ns, entryId}` rows (later rows win on a duplicate ns).
   * @throws {TypeError} when a route namespace is not a lowercase hyphenated identifier.
   */
  constructor(private readonly deps: EntryRouteDeps, routes: readonly EntryRouteConfig[]) {
    for (const route of routes) {
      const ns = parseSettingsNamespace(route.ns)
      this.routes.set(ns, { ns, entryId: route.entryId })
    }
  }

  /** Number of configured routes. */
  get size(): number {
    return this.routes.size
  }

  /** Whether `ns` is served by a route. */
  has(ns: SettingsNamespace): boolean {
    return this.routes.has(ns)
  }

  /**
   * The entry's composed config projected onto the namespace form (fresh per
   * call). `undefined` while no live entry/schema resolves.
   * @param ns - the routed namespace.
   * @returns the projected composed value, frozen.
   */
  get(ns: SettingsNamespace): unknown {
    const route = this.routes.get(ns)
    if (route === undefined) return undefined
    const editor = routedEditor(this.deps.ctx)
    if (editor === undefined) return undefined
    const resolved = resolveRouted(editor, route.entryId)
    if (resolved === undefined || resolved.form === undefined) return undefined
    return deepFreeze(projectForm(resolved.form, plainConfig(resolved.entry.fiber?.effectiveConfig)))
  }

  /**
   * Describe every routable route for configuration surfaces, computed fresh
   * on every pass. Routes whose entry is absent/inactive are omitted and,
   * when previously described, announced as removed once.
   * @param options - redaction switch; wire surfaces must redact.
   * @returns one descriptor per resolvable route, in route-table order.
   */
  describe(options?: SettingsDescribeOptions): SettingsDescriptor[] {
    const editor = routedEditor(this.deps.ctx)
    const descriptors: SettingsDescriptor[] = []
    const active = new Set<SettingsNamespace>()
    for (const route of this.routes.values()) {
      if (editor === undefined) break
      const descriptor = this.describeRoute(editor, route, options)
      if (descriptor === undefined) continue
      active.add(route.ns)
      descriptors.push(descriptor)
    }
    // Removed entries: one notification per observed disappearance.
    for (const [ns, previous] of this.revisions) {
      if (active.has(ns) || previous.raw === undefined) continue
      const revision = previous.revision + 1
      this.revisions.set(ns, { raw: undefined, revision })
      emitDocumentUpdated(this.deps.commitDeps(), ns, revision)
    }
    return descriptors
  }

  /**
   * Re-describe after an observed profile reload so changed/removed routed
   * namespaces notify (D1). The refresh runs on a MACROTASK: the reload
   * event fires from inside the HMR exclusive operation, and a microtask
   * would re-enter the editor/loader mid-operation and deadlock the
   * exclusive queue (live-probed on the web composition — every editor edit
   * hung). A timer lands after the operation completes.
   */
  scheduleRefresh(): void {
    const timer = setTimeout(() => {
      if (this.deps.isClosed()) return
      try {
        this.describe()
      } catch (error) {
        this.deps.ctx.logger.warn('settings-cascade: routed namespace refresh after config reload failed')
        this.deps.ctx.logger.warn(error)
      }
    }, 0)
    timer.unref?.()
  }

  /** Merge `patch` onto the override record in one edit transaction. */
  update(ns: SettingsNamespace, patch: object, expectedRevision?: number): Promise<void> {
    return this.write(ns, 'merge', patch, expectedRevision)
  }

  /** Replace the override record wholesale (`replace({})` re-inherits everything). */
  replace(ns: SettingsNamespace, section: object, expectedRevision?: number): Promise<void> {
    return this.write(ns, 'replace', section, expectedRevision)
  }

  /** Apply path-addressed edits to the override record in one edit transaction. */
  mutate(ns: SettingsNamespace, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void> {
    return this.write(ns, 'mutate', ops, expectedRevision)
  }

  /**
   * Validate one routed write at CALL time (shape, JSON compatibility,
   * volatile-only paths — all before the editor takes its locks), then commit
   * it inside the per-entry serialization chain.
   */
  private async write(
    ns: SettingsNamespace,
    mode: WriteMode,
    input: object | readonly SettingsPathOp[],
    expectedRevision: number | undefined,
  ): Promise<void> {
    const route = this.routes.get(ns)
    if (route === undefined) throw new Error(`settings namespace "${ns}" is not entry-routed`)
    const editor = routedEditor(this.deps.ctx)
    if (editor === undefined || typeof editor.edit !== 'function') {
      throw new Error(`settings namespace "${ns}" is entry-routed but no configEditor service is available`)
    }
    const resolved = resolveRouted(editor, route.entryId)
    if (resolved === undefined) throw new Error(`No configurable plugin entry "${ns}"`)
    if (resolved.form === undefined) throw new Error(`Plugin entry "${ns}" has no volatile fields`)
    const snapshot = prepareWriteInput(ns, mode, input, resolved.schema)
    return withEntryEditChain(route.entryId, () => this.commitWrite(editor, route, mode, snapshot, expectedRevision))
  }

  /** One synchronized `configEditor.edit` transaction with the revision fence inside the callback. */
  private async commitWrite(
    editor: RoutedEditorFace,
    route: Route,
    mode: WriteMode,
    snapshot: Record<string, unknown>,
    expectedRevision: number | undefined,
  ): Promise<void> {
    const resolved = resolveRouted(editor, route.entryId)
    if (resolved === undefined) throw new Error(`No configurable plugin entry "${route.ns}"`)
    const { entry, schema, form } = resolved
    if (form === undefined) throw new Error(`Plugin entry "${route.ns}" has no volatile fields`)
    const edit = editor.edit
    if (typeof edit !== 'function') throw new Error(`settings namespace "${route.ns}" is entry-routed but the configEditor exposes no edit()`)
    await edit.call(editor, entry, (raw, inherited) => {
      // The composed face (`raw`) is deliberately never a write base (D2):
      // spreading it would promote untouched inherited keys into the patch.
      void raw
      const revision = this.revisionOf(editor, route)
      if (revision === undefined) throw new Error(`Plugin entry "${route.ns}" is no longer configurable`)
      if (expectedRevision !== undefined && revision !== expectedRevision) {
        throw new SettingsConflictError(route.ns, expectedRevision, revision)
      }
      const row = configurationRow(editor, route.entryId)
      const override = projectForm(form, row?.override ?? {}) as Record<string, unknown>
      const base = projectForm(form, plainConfig(inheritedResolved(entry.fiber?.runtime, inherited))) as Record<string, unknown>
      const next = cloneJsonShaped(
        change(mode, override, base, snapshot, schema),
        (label, path) => new TypeError(`Config ${path} contains ${label}`),
      )
      assertVolatileNext(next, schema, form)
      return finalConfig(next, inherited)
    })
    this.describeRoute(editor, route)
  }

  /** Derive the route's revision (fresh), announce a change, and return it. */
  private revisionOf(editor: RoutedEditorFace, route: Route): number | undefined {
    const resolved = resolveRouted(editor, route.entryId)
    if (resolved === undefined || resolved.form === undefined) return undefined
    return this.refreshRevision(route, resolved)
  }

  /** One routed descriptor for `route`, or `undefined` when its entry is not describable. */
  private describeRoute(editor: RoutedEditorFace, route: Route, options?: SettingsDescribeOptions): SettingsDescriptor | undefined {
    const resolved = resolveRouted(editor, route.entryId)
    if (resolved === undefined || resolved.form === undefined) return undefined
    const { entry, form } = resolved
    const revision = this.refreshRevision(route, resolved)
    const row = configurationRow(editor, route.entryId)
    const schema = form as z<never>
    const value = projectForm(form, plainConfig(entry.fiber?.effectiveConfig))
    const base = projectForm(form, plainConfig(inheritedResolved(entry.fiber?.runtime, row?.inherited)))
    const user = projectForm(form, row?.override ?? {})
    if (options?.redactSecrets !== true) {
      return { ns: route.ns, schema: form.toJSON(), value, revision, base, user, applies: 'live' }
    }
    const redacted = redactSecrets(schema, value)
    return {
      ns: route.ns,
      schema: form.toJSON(),
      value: redacted.value,
      revision,
      base: redactSecrets(schema, base).value,
      user: redactSecrets(schema, user).value,
      applies: 'live',
      secrets: redacted.secrets,
    }
  }

  /**
   * Mirror the harness revision derivation verbatim: hash
   * `[fiber.uid, schema.toJSON(), entry.options.config ?? {}]`, compare with
   * the previous pass, and announce `settings/document-updated` on change.
   */
  private refreshRevision(route: Route, resolved: ResolvedRoute): number {
    const raw = JSON.stringify([resolved.entry.fiber?.uid, resolved.schema.toJSON(), resolved.entry.options.config ?? {}])
    const previous = this.revisions.get(route.ns)
    const revision = previous === undefined ? 0 : previous.revision + Number(previous.raw !== raw)
    this.revisions.set(route.ns, { raw, revision })
    if (previous?.raw !== raw) emitDocumentUpdated(this.deps.commitDeps(), route.ns, revision)
    return revision
  }
}

/** Resolve the duck-typed `configEditor` off the provider context. */
function routedEditor(ctx: { get(key: string): unknown }): RoutedEditorFace | undefined {
  const editor = ctx.get('configEditor')
  return editor === null || editor === undefined ? undefined : editor as RoutedEditorFace
}

/**
 * Resolve one route against the live entries (at first use — deferred past
 * fiber activation). An inactive fiber, absent entry, or entry without a
 * schema `toJSON` is not resolvable.
 */
function resolveRouted(editor: RoutedEditorFace, entryId: string): ResolvedRoute | undefined {
  let entry: RoutedEntryRow | undefined
  try {
    entry = (editor.entries?.() ?? []).find(candidate => String(candidate.options?.id) === entryId)
  } catch {
    return undefined
  }
  const fiber = entry?.fiber
  if (entry === undefined || fiber === undefined || fiber.runtime === undefined || fiber.runtime === null) return undefined
  if (fiber.state !== FIBER_ACTIVE) return undefined
  const schema = fiber.runtime.Config as z | undefined
  if (schema === undefined || typeof schema.toJSON !== 'function') return undefined
  return { entry, schema, form: volatileForm(schema) }
}

/** The layered-view row for `entryId` (inherited + override faces), detached. */
function configurationRow(editor: RoutedEditorFace, entryId: string): { inherited: Record<string, unknown>; override: Record<string, unknown> } | undefined {
  try {
    const row = editor.configuration?.().find(candidate => String(candidate.entry?.options?.id) === entryId)
    if (row === undefined) return undefined
    return {
      inherited: isPlainObject(row.inherited) ? row.inherited : {},
      override: isPlainObject(row.override) ? row.override : {},
    }
  } catch {
    return undefined
  }
}

/**
 * Resolve an inherited layer through the entry's schema defaults, keeping the
 * raw layer when the schema rejects it (the harness `inheritedConfig` shape:
 * a profile override may supply fields the inherited layers lack).
 */
function inheritedResolved(runtime: unknown, inherited: unknown): unknown {
  const config = inherited ?? {}
  if (runtime === undefined || runtime === null) return config
  try {
    return resolveConfig(runtime as Parameters<typeof resolveConfig>[0], config)
  } catch {
    return config
  }
}

