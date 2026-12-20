/**
 * Abstract settings service for the user-settings seam: providers implement
 * raw-document storage (`load`/`persist`) and push external changes through
 * {@link SettingsProvider.publish}; the base class owns namespace registration,
 * resolution, validation, change detection, and `settings/updated`.
 *
 * **Provenance: a fork, not a vendored copy.** Started from harness
 * `@deepseek-ai/dsh-settings` at pin `1ef9c1fa9a` (0.1.5-rc.1) and drifted both
 * ways since: the write surface (`mutate` / `SettingsPathOp`) is the 0.1.7-rc.2
 * shape (PR #172), while `configure()` is a deliberate no-op here, `register()`
 * carries a schema hardening, and `redactSecrets` is a local port.
 *
 * "Upgrade" is not an option: upstream replaced this class with `SettingsForms`
 * (`601d6761e4`, 2026-09-21, #4587), deleting the half this package exists for.
 * Full account: README "Provenance".
 *
 * @module @dsh-cc/settings/provider
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import type z from '@deepseek-ai/schemastery'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { SettingsNamespace, SettingsUpdateSource } from './types.ts'
import { duplicateRegistrationMessage, parseSettingsNamespace } from './namespace.ts'
import type { SettingsNamespaceInput } from './namespace.ts'
import { isPlainObject, isUnloading } from './contract.ts'
import { resolveValue } from './contract.ts'
import { describeRegistrations } from './describe.ts'
import { mutateSettings, replaceSettings, updateSettings, type WriteDeps } from './write.ts'
import {
  acquireVolatile,
  createVolatileStore,
  relocateCollidedVolatile,
  volatileNamespaceMessage,
} from './volatile.ts'
import type { VolatileDeps, VolatileOptions, VolatileStore } from './volatile.ts'
import type { SettingsDescribeOptions, SettingsDescriptor, SettingsRegisterOptions, SettingsScope, SettingsSectionHooks } from './contract.ts'
import type { SettingsPathOp } from './contract.ts'
import { bumpRevision, commit } from './events.ts'
import type { CommitDeps, SettingsRegistration, SettingsWatcher } from './events.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    settings: SettingsProvider
  }
}

/**
 * One-shot debug flag for the {@link SettingsProvider.configure} facade: the
 * semantic-gap note is logged once per process, not once per caller boot.
 */
let configureNoted = false

export abstract class SettingsProvider extends Service {
  private readonly registrations = new Map<SettingsNamespace, SettingsRegistration>()
  /** Latest published raw document; empty until the provider's first publish. */
  private document: Record<string, unknown> = {}
  /** Per-namespace write chains; settled tails, so a failure never poisons the queue. */
  private readonly writeQueues = new Map<SettingsNamespace, Promise<unknown>>()
  /** In-flight watcher invocation segments, drained by the dispose teardown. */
  private readonly pendingTails = new Set<Promise<void>>()
  /** Set at service dispose: refuse new writes while queued ones drain. */
  private stopped = false
  /** Volatile plugin-overlay stacks (stored outside the durable document). */
  private readonly volatileStore: VolatileStore = createVolatileStore()
  /**
   * Namespace keys reserved by an in-flight durable write (start → settle):
   * volatile allocation suffixes away, so a persist that outlives its owner
   * cannot land a durable section on a key an overlay just claimed. Writes on
   * a namespace serialize, so membership never refcounts.
   */
  private readonly writeReservations = new Set<SettingsNamespace>()

  /** Opaque read of {@link stopped}: control flow cannot narrow it across awaits. */
  private isStopped(): boolean {
    return this.stopped
  }

  constructor(ctx: Context) {
    super(ctx, 'settings')
  }

  /**
   * Load the provider's document once and publish it before the service
   * becomes injectable, and register the write-drain teardown. Providers with
   * their own init (watchers, connections) delegate here first via
   * `yield* super[Service.init]()`; their disposers then run before the drain.
   */
  async* [Service.init](): AsyncGenerator<() => Promise<void> | void, void, void> {
    yield async () => {
      // Teardown: refuse new writes and new watcher starts, then wait until
      // every queued write chain and every started watcher invocation settles
      // so disposal completes only once storage and observers are quiescent.
      // Invocations queued but not yet started skip via the stopped check.
      this.stopped = true
      await Promise.allSettled([...this.writeQueues.values(), ...this.pendingTails])
    }
    this.publish(await this.load())
  }

  /** Whether {@link update} may persist through this provider. */
  abstract readonly writable: boolean

  /**
   * Absolute path of the provider's user-editable document, when its storage
   * is one local file. Configuration surfaces use this only as availability
   * metadata; the guarded open operation resolves the path again Host-side.
   * Non-file providers leave it undefined and expose no open-document affordance.
   * @returns the absolute local document path, or undefined for non-file storage.
   */
  get documentPath(): string | undefined {
    return undefined
  }

  /**
   * Prepare the provider's user-editable document for a native editor. File
   * providers may materialize an absent document before returning its path;
   * non-file providers return undefined.
   * @returns the absolute local document path, or undefined for non-file storage.
   */
  prepareDocument(): Promise<string | undefined> {
    return Promise.resolve(this.documentPath)
  }

  /**
   * Read the provider's current raw document (namespace to raw section).
   * @returns the detached raw document.
   */
  protected abstract load(): Promise<Record<string, unknown>>

  /**
   * Durably store one namespace's merged user section.
   * @param ns - the namespace being written.
   * @param section - the complete merged user section to store.
   */
  protected abstract persist(ns: SettingsNamespace, section: Record<string, unknown>): Promise<void>

  /**
   * NO-OP COMPATIBILITY FACADE (Q3 step 4 / G16 — the one deliberate addition
   * to the vendored surface). Signature-compatible with the rc.2 harness
   * `SettingsForms.configure(presentation, owner)` so the harness base rows
   * that call `ctx.settings.configure({ auto }, fiber)` at boot
   * (`agent-default-model`, `permission-presets`, `agent-preset-registry`)
   * mount unchanged. INTENTIONAL SEMANTIC GAP: dsh-cc settings are the Claude
   * Code JSON cascade, not rc.2 profile-patch forms — there are no
   * auto-generated form pages, so a "presentation policy" has nothing to
   * attach to. The facade accepts and ignores both arguments, returns a
   * disposer, and logs once at debug. A harness surface needing the fuller
   * `SettingsForms` API is a flagged integration item (plan Q3 step 6).
   * @param presentation - rc.2 presentation policy; accepted and ignored.
   * @param owner - fiber the policy would belong to; accepted and ignored.
   * @returns a disposer (no-op), matching the rc.2 return shape.
   */
  configure(presentation: { auto?: boolean }, owner: Fiber = this.ctx.fiber): () => void {
    void owner
    if (!configureNoted) {
      configureNoted = true
      this.ctx.logger.debug(
        'settings: configure({ auto: %s }) is a no-op — dsh-cc settings are the CC JSON cascade, not profile-patch forms',
        String(presentation?.auto ?? true),
      )
    }
    return () => undefined
  }

  /**
   * Register a namespace schema and receive its owner scope. The registration
   * is an effect on the calling plugin's fiber: disposing that fiber removes
   * the namespace and its observers. An invalid stored section fails the
   * registration itself — the earliest point where the schema can judge it.
   * @param ns - unique namespace; duplicate registration fails loud.
   * @param schema - schemastery schema resolving this namespace's value.
   * @param options - composition `base` layer and effect timing.
   * @returns the owner scope for reads, observation, and updates.
   * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
   */
  register<const Namespace extends string, T>(
    ns: Namespace & SettingsNamespaceInput<Namespace>,
    schema: z<T>,
    options?: SettingsRegisterOptions<T>,
  ): SettingsScope<T> {
    const parsedNs = parseSettingsNamespace(ns)
    if (typeof schema !== 'function') {
      // dsh-cc hardening (not upstream-verbatim): duck-typed callers once
      // passed a toJSON-only impostor here; fail readably instead of surfacing
      // "schema is not a function" from inside resolveValue.
      throw new TypeError('settings.register: schema must be a callable schemastery Schema')
    }
    const existing = this.registrations.get(parsedNs)
    if (existing !== undefined) {
      // A live overlay key is not a durable duplicate: the distinct read-only
      // rejection keeps safe helpers from degrading this into a live read.
      throw new Error(existing.volatile === undefined ? duplicateRegistrationMessage(parsedNs) : volatileNamespaceMessage(parsedNs))
    }
    const registration: SettingsRegistration = {
      ns: parsedNs,
      schema: schema as z<unknown>,
      base: options?.base,
      applies: options?.applies ?? 'live',
      ...options?.validate === undefined
        ? {}
        : { validate: options.validate as (value: unknown) => void },
      resolved: deepFreeze(resolveValue(schema, options?.base, this.section(parsedNs), options?.validate)),
      revision: 0,
      watchers: new Set(),
    }
    this.ctx.effect(() => {
      this.registrations.set(parsedNs, registration)
      // TODO(settings-registration-quiescence): Deactivate every watcher and await
      // its tail on disposal so callbacks cannot outlive the registrant fiber.
      return () => this.registrations.delete(parsedNs)
    }, `settings.register(${JSON.stringify(String(parsedNs))})`)
    return {
      get: () => registration.resolved as T,
      watch: (callback) => {
        const watcher: SettingsWatcher = { callback: callback, tail: Promise.resolve(), active: true }
        registration.watchers.add(watcher)
        return () => {
          watcher.active = false
          registration.watchers.delete(watcher)
        }
      },
      update: patch => this.update(parsedNs, patch),
      replace: section => this.replace(parsedNs, section),
    }
  }

  /**
   * Attach one optional-settings consumer to this provider. The consumer
   * registers its composition entry as the base layer while this provider is
   * present, then falls back to that entry if the provider detaches.
   * @param owner - consumer context whose unload suppresses fallback work.
   * @param ns - consumer-owned settings namespace.
   * @param schema - schema resolving the namespace.
   * @param entry - composition entry used as the base and fallback value.
   * @param hooks - source sink, change notification, and optional validation.
   * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
   */
  installSection<const Namespace extends string, T>(
    owner: Context,
    ns: Namespace & SettingsNamespaceInput<Namespace>,
    schema: z<T>,
    entry: T,
    hooks: SettingsSectionHooks<T>,
  ): void {
    const scope = this.register<Namespace, T>(ns, schema, {
      base: entry,
      ...hooks.validate === undefined ? {} : { validate: hooks.validate },
    })
    hooks.setSource(() => scope.get())
    this.ctx.effect(() => () => {
      // Losing the provider leaves the consumer running; unloading the
      // consumer does not, so only the former needs fallback work.
      if (isUnloading(owner)) return
      hooks.setSource(() => entry)
      hooks.onChange()
    })
    hooks.onChange()
    scope.watch(() => {
      if (isUnloading(owner)) return
      hooks.onChange()
    })
  }

  /**
   * Describe every registered namespace for configuration surfaces, including
   * the composition `base` and raw user layers so a form can mark which fields
   * the user overrode (presence in `user`) and what a reset returns to.
   * Volatile overlay namespaces describe with their passthrough schema and
   * overlay value only — never durable-file data.
   * @param options - redaction switch; wire surfaces must redact.
   * @returns one descriptor per registered namespace, in registration order.
   */
  describe(options?: SettingsDescribeOptions): SettingsDescriptor[] {
    return describeRegistrations(this.registrations, ns => this.section(ns), options)
  }

  /**
   * Read one registered namespace's resolved value.
   * @param ns - the namespace to read.
   * @returns the resolved value, or `undefined` while unregistered.
   * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
   */
  get<const Namespace extends string>(ns: Namespace & SettingsNamespaceInput<Namespace>): unknown {
    return this.registrations.get(parseSettingsNamespace(ns))?.resolved
  }

  /**
   * Durable-only read sibling of {@link get}: the resolved value of a
   * DURABLE registration, skipping volatile plugin-overlay registrations.
   * Every durable consumer read (memoized readers, fallback sources,
   * reacquisition) resolves through this lookup so a surviving reader never
   * adopts an overlay's value after its owner died.
   * @param ns - the namespace to read.
   * @returns the durable resolved value, or `undefined`.
   * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
   */
  getDurable<const Namespace extends string>(ns: Namespace & SettingsNamespaceInput<Namespace>): unknown {
    const registration = this.registrations.get(parseSettingsNamespace(ns))
    return registration === undefined || registration.volatile !== undefined ? undefined : registration.resolved
  }

  /**
   * Whether a live volatile plugin-overlay registration holds `ns` (the
   * explicit volatile marker, so durable consumers can treat the key as
   * unowned and never throw on a hot read path).
   * @param ns - the namespace to test.
   * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
   */
  hasVolatileRegistration<const Namespace extends string>(ns: Namespace & SettingsNamespaceInput<Namespace>): boolean {
    return this.registrations.get(parseSettingsNamespace(ns))?.volatile !== undefined
  }

  /**
   * Acquire one volatile plugin-overlay ownership, synchronously (design
   * docs/plans/2026-12-20-web-cc-plugin-layer.md § Component fixes 1). The
   * bare plugin name keys to `plugin-<sanitized>`; ownership stacks
   * reference-counted per identity, foreign owners (another identity, a
   * durable section, an in-flight durable write) suffix deterministically
   * (`-2`, `-3`, … first free). Overlay data lives outside the durable
   * document: readable through `describe()`/`get()`, write-rejected, absent
   * from the cascade's trusted view, and excluded from durable re-resolution.
   * @returns the identity-checked synchronous disposer removing only this
   *   contribution; a stale disposer is a no-op.
   */
  set(name: string, value: Record<string, unknown>, options?: VolatileOptions): () => void {
    return acquireVolatile(this.volatileDeps(), this.volatileStore, name, value, options)
  }

  /**
   * Merge a patch into one registered namespace's user layer, validate the
   * resolved candidate, persist through the provider, then commit and emit.
   * A validation failure rejects before anything is persisted. Writes to one
   * namespace are serialized: concurrent updates apply in call order, each
   * merging over the previous write's committed section. A live plugin
   * overlay namespace rejects every write mode with the read-only reason.
   * @param ns - the registered namespace to update.
   * @param patch - plain-object patch over the user section.
   * @param expectedRevision - the descriptor `revision` the caller read; a
   *   namespace that moved past it rejects with {@link SettingsConflictError}.
   * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
   */
  async update<const Namespace extends string>(
    ns: Namespace & SettingsNamespaceInput<Namespace>,
    patch: object,
    expectedRevision?: number,
  ): Promise<void> {
    return updateSettings(this.writeDeps(), ns, patch, expectedRevision)
  }

  /**
   * Replace one registered namespace's user section wholesale, validate,
   * persist, then commit and emit. Keys absent from `section` fall back to the
   * composition `base` and schema defaults — this is the removal/reset path a
   * merge-only patch cannot express (`replace({})` re-inherits everything).
   * @param ns - the registered namespace to replace.
   * @param section - the complete next user section.
   * @param expectedRevision - the descriptor `revision` the caller read; a
   *   namespace that moved past it rejects with {@link SettingsConflictError}.
   * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
   */
  async replace<const Namespace extends string>(
    ns: Namespace & SettingsNamespaceInput<Namespace>,
    section: object,
    expectedRevision?: number,
  ): Promise<void> {
    return replaceSettings(this.writeDeps(), ns, section, expectedRevision)
  }

  /**
   * Apply path-addressed edits to one registered namespace's user section,
   * validate, persist, then commit and emit. The ops are applied to the
   * section as it stands when the write reaches the front of the queue, so a
   * caller never has to restate fields it did not touch — and, crucially,
   * cannot delete fields it never saw. This is the write path for any caller
   * holding a redacted view; `replace` remains the wholesale reset.
   * @param ns - the registered namespace to edit.
   * @param ops - ordered path edits; later ops observe earlier ones.
   * @param expectedRevision - the descriptor `revision` the caller read; a
   *   namespace that moved past it rejects with {@link SettingsConflictError}.
   * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
   */
  async mutate<const Namespace extends string>(
    ns: Namespace & SettingsNamespaceInput<Namespace>,
    ops: readonly SettingsPathOp[],
    expectedRevision?: number,
  ): Promise<void> {
    return mutateSettings(this.writeDeps(), ns, ops, expectedRevision)
  }

  /**
   * Provider hook: commit a complete raw document observed in storage. Each
   * registered namespace re-resolves; an invalid section keeps that
   * namespace's last good value and warns, other namespaces still commit.
   * Volatile overlay registrations are excluded from durable re-resolution:
   * any live stack whose key the incoming document durably occupies relocates
   * atomically (whole stack, with a warning) BEFORE any observable state
   * commits — on this queue turn, never in a post-pass.
   * @param doc - the detached raw document (unregistered sections preserved).
   * @param source - change origin; defaults to `provider`.
   */
  protected publish(doc: Record<string, unknown>, source: SettingsUpdateSource = 'provider'): void {
    relocateCollidedVolatile(this.volatileDeps(), this.volatileStore, key => this.volatileLateCollision(doc, key))
    // Read every raw section BEFORE swapping the document, so the revision
    // bump below compares what was stored with what now is — an external edit
    // moves the revision exactly like an in-process write.
    const before = new Map<SettingsNamespace, unknown>()
    for (const registration of this.registrations.values()) {
      if (registration.volatile !== undefined) continue
      try {
        before.set(registration.ns, this.section(registration.ns))
      } catch {
        // A malformed stored section is not a readable "before"; treating it
        // as absent still bumps against any well-formed replacement.
        before.set(registration.ns, undefined)
      }
    }
    this.document = doc
    for (const registration of this.registrations.values()) {
      if (registration.volatile !== undefined) continue
      let next: unknown
      try {
        next = deepFreeze(resolveValue(registration.schema, registration.base, this.section(registration.ns), registration.validate))
      } catch (error) {
        this.ctx.logger.warn('settings: keeping last good "%s" after invalid stored section', registration.ns)
        this.ctx.logger.warn(error)
        continue
      }
      bumpRevision(this.commitDeps(), registration, before.get(registration.ns), this.section(registration.ns))
      commit(this.commitDeps(), registration, next, source)
    }
  }

  /** Read one namespace's raw user section, rejecting non-object sections. */
  private section(ns: SettingsNamespace): Record<string, unknown> | undefined {
    const section = this.document[ns]
    if (section === undefined) return undefined
    if (!isPlainObject(section)) {
      throw new TypeError(`settings section "${ns}" must be an object of keys`)
    }
    return section
  }

  /**
   * Scope-external occupancy of a key for volatile allocation and relocation:
   * the flat provider's durable layer IS the whole raw document. The cascade
   * overrides this with the single scope-aware predicate — user-file + flag +
   * policy layers plus the raw-user occupancy set, never project/local layers.
   */
  protected volatileOccupied(key: SettingsNamespace): boolean {
    return Object.hasOwn(this.document, key)
  }

  /**
   * Whether the ABOUT-TO-BE-PUBLISHED document durably occupies a live
   * overlay's key (late durable collision). The flat provider checks the
   * incoming document; the cascade overrides to judge the freshly loaded
   * trusted layers through {@link volatileOccupied}.
   */
  protected volatileLateCollision(doc: Record<string, unknown>, key: SettingsNamespace): boolean {
    return Object.hasOwn(doc, key)
  }

  /** The volatile machinery's view of this provider's private state. */
  private volatileDeps(): VolatileDeps {
    return {
      registrations: this.registrations,
      hasWriteReservation: key => this.writeReservations.has(key),
      occupiesDurable: key => this.volatileOccupied(key),
      warn: (message, ...args) => this.ctx.logger.warn(message, ...args),
      commitDeps: () => this.commitDeps(),
    }
  }

  /** The write pipeline's view of this provider's private state. */
  private writeDeps(): WriteDeps {
    return {
      registrations: this.registrations,
      writeQueues: this.writeQueues,
      writeReservations: this.writeReservations,
      writable: this.writable,
      isStopped: () => this.isStopped(),
      section: ns => this.section(ns),
      persist: (ns, section) => this.persist(ns, section),
      assignDocument: (ns, section) => { this.document[ns] = section },
      commitDeps: () => this.commitDeps(),
    }
  }

  /**
   * Reserve a namespace against volatile allocation for the span of one
   * in-flight durable write; the returned release is idempotent. The
   * provider's own write path reserves on the same set (see ./write.ts).
   */
  protected reserveDurableWrite(ns: SettingsNamespace): () => void {
    this.writeReservations.add(ns)
    let released = false
    return () => {
      if (released) return
      released = true
      this.writeReservations.delete(ns)
    }
  }

  /** The commit machinery's view of this provider's private state. */
  private commitDeps(): CommitDeps {
    return { ctx: this.ctx, isStopped: () => this.isStopped(), pendingTails: this.pendingTails }
  }
}

export default SettingsProvider
