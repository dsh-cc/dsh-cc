/**
 * Namespace registration machinery lifted out of {@link SettingsProvider}
 * (the same move ./write.ts and ./describe.ts made: the provider file stays
 * under the 500-line gate). Semantics are the provider's verbatim, plus the
 * entry-routed namespace contract (design
 * docs/plans/2026-12-22-web-model-config-entry-routing.md D1):
 *
 * - registering a ROUTED namespace SUCCEEDS — callers such as
 *   `llm-config-migration` classify a non-"already registered" registration
 *   throw as a hard failure that disables the whole pass — while the returned
 *   scope throws on every method USE and the registration stays inert: no
 *   user-layer section resolution (a routed namespace's stored section must
 *   never fail the registration), no durable re-resolution, no revision bump,
 *   no `settings/updated` emission;
 * - `installSection` on a routed namespace treats it as unregistered: no
 *   durable attach, the consumer keeps its composition entry as the source.
 *
 * @module @dsh-cc/settings/register
 */

import type { Context } from '@deepseek-ai/cordis'
import type z from '@deepseek-ai/schemastery'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { duplicateRegistrationMessage, parseSettingsNamespace } from './namespace.ts'
import type { SettingsNamespaceInput } from './namespace.ts'
import { isUnloading, resolveValue } from './contract.ts'
import type { SettingsRegisterOptions, SettingsScope, SettingsSectionHooks } from './contract.ts'
import type { SettingsRegistration, SettingsWatcher } from './events.ts'
import type { SettingsNamespace } from './types.ts'
import { volatileNamespaceMessage } from './volatile.ts'

/** Provider state the registration machinery reads and mutates. */
export interface RegisterDeps {
  /** Provider context whose fiber carries the registration effect. */
  readonly ctx: Context
  /** Live registration table. */
  readonly registrations: Map<SettingsNamespace, SettingsRegistration>
  /** Whether `ns` is served by an entry route (the base hook; default false). */
  isEntryRouted(ns: SettingsNamespace): boolean
  /** Read one namespace's raw user section, rejecting non-object sections. */
  section(ns: SettingsNamespace): Record<string, unknown> | undefined
  /** Merge a patch into one namespace's user section (the owner scope's write). */
  update(ns: SettingsNamespace, patch: object): Promise<void>
  /** Replace one namespace's user section (the owner scope's reset). */
  replace(ns: SettingsNamespace, section: object): Promise<void>
}

/** Provider state {@link installSectionOn} needs. */
export interface SectionInstallDeps {
  /** Provider context whose fiber carries the attach effect. */
  readonly ctx: Context
  /** Whether `ns` is served by an entry route. */
  isEntryRouted(ns: SettingsNamespace): boolean
  /** The provider's registration entry (returns the owner scope). */
  register<T>(ns: SettingsNamespace, schema: z<T>, options?: SettingsRegisterOptions<T>): SettingsScope<T>
}

/** The single author of the routed-scope refusal message. */
export function entryRoutedScopeMessage(ns: string): string {
  return `settings namespace "${ns}" is entry-routed: its registration scope is inert and throws on use`
}

/** The inert scope a routed namespace's registration returns: every method throws on use. */
function routedScope<T>(ns: SettingsNamespace): SettingsScope<T> {
  const refuse = (): never => { throw new Error(entryRoutedScopeMessage(ns)) }
  return { get: refuse, watch: refuse, update: refuse, replace: refuse }
}

/**
 * Register a namespace schema and receive its owner scope. The registration
 * is an effect on the calling plugin's fiber: disposing that fiber removes
 * the namespace and its observers. An invalid stored section fails the
 * registration itself — the earliest point where the schema can judge it —
 * except for an entry-routed namespace, whose registration is inert.
 * @param deps - the owning provider's registration state.
 * @param ns - unique namespace; duplicate registration fails loud.
 * @param schema - schemastery schema resolving this namespace's value.
 * @param options - composition `base` layer and effect timing.
 * @returns the owner scope for reads, observation, and updates.
 * @throws {TypeError} when `ns` is not a lowercase hyphenated identifier.
 */
export function registerNamespace<const Namespace extends string, T>(
  deps: RegisterDeps,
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
  const existing = deps.registrations.get(parsedNs)
  if (existing !== undefined) {
    // A live overlay key is not a durable duplicate: the distinct read-only
    // rejection keeps safe helpers from degrading this into a live read.
    throw new Error(existing.volatile === undefined ? duplicateRegistrationMessage(parsedNs) : volatileNamespaceMessage(parsedNs))
  }
  if (deps.isEntryRouted(parsedNs)) {
    // Routed namespace: the registration succeeds (callers treat a
    // non-duplicate registration throw as a hard failure) but stays inert.
    // Nothing enters the durable registration table — the routed faces serve
    // this namespace, and an inert row there would add a second, valueless
    // descriptor beside the routed one — so no stored-section resolution can
    // fail the registration, no publish re-resolves it, and the returned
    // scope throws on every method use.
    return routedScope<T>(parsedNs)
  }
  const registration: SettingsRegistration = {
    ns: parsedNs,
    schema: schema as z<unknown>,
    base: options?.base,
    applies: options?.applies ?? 'live',
    ...options?.validate === undefined
      ? {}
      : { validate: options.validate as (value: unknown) => void },
    resolved: deepFreeze(resolveValue(schema, options?.base, deps.section(parsedNs), options?.validate)),
    revision: 0,
    watchers: new Set(),
  }
  deps.ctx.effect(() => {
    deps.registrations.set(parsedNs, registration)
    // TODO(settings-registration-quiescence): Deactivate every watcher and await
    // its tail on disposal so callbacks cannot outlive the registrant fiber.
    return () => deps.registrations.delete(parsedNs)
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
    update: patch => deps.update(parsedNs, patch),
    replace: section => deps.replace(parsedNs, section),
  }
}

/**
 * Attach one optional-settings consumer to the provider. The consumer
 * registers its composition entry as the base layer while this provider is
 * present, then falls back to that entry if the provider detaches. A routed
 * namespace is treated as unregistered: the consumer serves its composition
 * entry directly and no durable attach happens (the routed namespace's scope
 * throws on use).
 * @param deps - the owning provider's registration state.
 * @param owner - consumer context whose unload suppresses fallback work.
 * @param ns - consumer-owned settings namespace.
 * @param schema - schema resolving the namespace.
 * @param entry - composition entry used as the base and fallback value.
 * @param hooks - source sink, change notification, and optional validation.
 */
export function installSectionOn<T>(
  deps: SectionInstallDeps,
  owner: Context,
  ns: SettingsNamespace,
  schema: z<T>,
  entry: T,
  hooks: SettingsSectionHooks<T>,
): void {
  if (deps.isEntryRouted(ns)) {
    hooks.setSource(() => entry)
    hooks.onChange()
    return
  }
  const scope = deps.register<T>(ns, schema, {
    base: entry,
    ...hooks.validate === undefined ? {} : { validate: hooks.validate },
  })
  hooks.setSource(() => scope.get())
  deps.ctx.effect(() => () => {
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
