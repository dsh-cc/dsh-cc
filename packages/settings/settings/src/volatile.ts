/**
 * Volatile plugin-overlay machinery of the settings seam (design
 * docs/plans/2026-12-20-web-cc-plugin-layer.md § Component fixes 1).
 *
 * A CC plugin's allowlisted settings mount as a VOLATILE overlay namespace
 * (`plugin-<sanitized name>`) that lives outside the durable document and
 * its shadow: it is readable through `describe()`/`get()`, write-protected,
 * and stacked reference-counted per manifest identity so concurrent owners
 * never lose each other's overlays in either unload order. Foreign owners
 * (a different manifest identity, a durable section, or an in-flight durable
 * write) force deterministic `-2`/`-3` suffix allocation.
 *
 * This module carries no provider state of its own beyond the per-provider
 * store the provider holds as a field; every read of durable occupancy is
 * delegated back through {@link VolatileDeps} so the cascade can apply the
 * scope-aware predicate (user/flag/policy layers plus the raw-user occupancy
 * set — never the merged document's project/local layers).
 *
 * @module @dsh-cc/settings/volatile
 */

import z from '@deepseek-ai/schemastery'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { parseSettingsNamespace } from './namespace.ts'
import { cloneJsonShaped, isPlainObject } from './contract.ts'
import { commit } from './events.ts'
import type { CommitDeps, SettingsRegistration, VolatileContribution, VolatileStack } from './events.ts'
import type { SettingsNamespace } from './types.ts'

/** Options for one volatile overlay acquisition. */
export interface VolatileOptions {
  /** Discovery scope the overlay stack retains; v1 supports 'user' only. */
  readonly scope?: 'user'
}

/**
 * Provider-side seam the volatile machinery reads and mutates. Implemented
 * by {@link SettingsProvider} (with the cascade overriding the durable-layer
 * occupancy hook); declared here so the module graph stays acyclic.
 */
export interface VolatileDeps {
  /** The provider's live namespace registrations (durable and volatile). */
  readonly registrations: Map<SettingsNamespace, SettingsRegistration>
  /** Whether a durable write to `key` is in flight (reserved until settle). */
  hasWriteReservation(key: SettingsNamespace): boolean
  /**
   * The single scope-aware occupancy predicate: user-file + flag + policy
   * layers, the raw-user occupancy set — never project or local layers.
   * Live registrations and write reservations are checked separately by the
   * caller so a same-identity stack can be recognized first.
   */
  occupiesDurable(key: SettingsNamespace): boolean
  /** Warn channel for late-collision declarations (silent data hiding is the failure mode). */
  warn(message: string, ...args: unknown[]): void
  /** Commit machinery deps for emitting visible-value changes. */
  commitDeps(): CommitDeps
}

/** Per-provider overlay state: live stacks keyed by raw manifest identity. */
export interface VolatileStore {
  readonly byIdentity: Map<string, VolatileStack>
}

/** Empty per-provider overlay store. */
export function createVolatileStore(): VolatileStore {
  return { byIdentity: new Map() }
}

/**
 * The rejection reason for durable ownership or writes against a live overlay
 * key. Single author of the string: the central read-only checks in
 * `register()`, the write paths, and `editUserSection()` all throw it, and
 * `isDuplicateRegistration` deliberately does NOT match it (a live overlay is
 * not a durable duplicate — safe helpers graft their own warn-skip behavior).
 */
export function volatileNamespaceMessage(ns: string): string {
  return `settings namespace "${ns}" is a volatile plugin overlay (read-only)`
}

/**
 * Key one plugin manifest name into its overlay namespace base: `plugin-`
 * plus the name lowercased with every non-`[a-z0-9]` run collapsed to `-`,
 * always matching the namespace grammar. The RAW name stays the stacking
 * identity: distinct names normalizing to the same key are foreign owners
 * and suffix apart.
 */
export function volatileBaseNamespace(name: string): SettingsNamespace {
  const sanitized = name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  return parseSettingsNamespace(`plugin-${sanitized}`)
}

/** Passthrough schema carried by overlay descriptors (their value is verbatim). */
const OVERLAY_SCHEMA: z<unknown> = z.any()

/** Detach, validate (JSON-shaped only), and freeze one contribution value. */
function freezeValue(name: string, value: Record<string, unknown>): Record<string, unknown> {
  return deepFreeze(cloneJsonShaped(value, (label, path) =>
    new TypeError(`settings overlay for "${name}" must contain only JSON-compatible data (found ${label} at ${path})`)))
}

/**
 * First free overlay key from the sanitized base: the base itself, then the
 * deterministic `-2`, `-3`, … scan. Free means: no live registration
 * (durable or volatile — a same-identity stack was already stacked onto, so
 * any volatile registration here is foreign-owned), no in-flight write
 * reservation, and no durable-layer occupancy per the scope-aware predicate.
 * `exclude` lets relocation ignore the stack's current key.
 */
function firstFreeKey(deps: VolatileDeps, base: SettingsNamespace, exclude?: SettingsNamespace): SettingsNamespace {
  for (let suffix = 1; ; suffix += 1) {
    const candidate = (suffix === 1 ? base : `${base}-${suffix}`) as SettingsNamespace
    if (candidate === exclude) continue
    if (deps.registrations.has(candidate)) continue
    if (deps.hasWriteReservation(candidate)) continue
    if (deps.occupiesDurable(candidate)) continue
    return candidate
  }
}

/** Re-publish a live stack's visible value after churn (deep-equal gated by commit). */
function composeVisible(deps: VolatileDeps, stack: VolatileStack): void {
  const registration = deps.registrations.get(stack.key)
  if (registration === undefined || registration.volatile !== stack) return
  const visible = stack.contributions.at(-1)
  if (visible === undefined) return
  commit(deps.commitDeps(), registration, visible.value, 'provider')
}

/**
 * Acquire one volatile overlay ownership, synchronously. A live stack of the
 * same manifest identity gains this contribution under its stable key (the
 * visible value moves to the newest); otherwise the first free key from the
 * sanitized base allocates a fresh stack. Returns the identity-checked
 * disposer: it removes only its own contribution (a stale disposer is a
 * no-op), frees the namespace when the count reaches zero, and never throws.
 */
export function acquireVolatile(
  deps: VolatileDeps,
  store: VolatileStore,
  name: string,
  value: Record<string, unknown>,
  options?: VolatileOptions,
): () => void {
  if (!isPlainObject(value)) {
    throw new TypeError('settings overlay value must be a plain object of keys')
  }
  const contribution: VolatileContribution = { token: {}, value: freezeValue(name, value) }
  const existing = store.byIdentity.get(name)
  if (existing === undefined) {
    const stack: VolatileStack = {
      identity: name,
      scope: options?.scope ?? 'user',
      key: firstFreeKey(deps, volatileBaseNamespace(name)),
      contributions: [contribution],
    }
    const registration: SettingsRegistration = {
      ns: stack.key,
      schema: OVERLAY_SCHEMA,
      base: undefined,
      applies: 'live',
      resolved: contribution.value,
      revision: 0,
      watchers: new Set(),
      volatile: stack,
    }
    deps.registrations.set(stack.key, registration)
    store.byIdentity.set(name, stack)
    return volatileDisposer(deps, store, stack, contribution)
  }
  existing.contributions.push(contribution)
  composeVisible(deps, existing)
  return volatileDisposer(deps, store, existing, contribution)
}

/**
 * Relocate every live stack whose key a freshly observed durable section now
 * occupies (a hand-edited user file can introduce one where API writes were
 * refused). The WHOLE stack moves atomically to the next free suffix —
 * value, watchers, and identity-based disposers preserved — and each move is
 * declared by a warning, before any observable state of the containing
 * publication commits. Suffix stickiness rule: never reclaims a freed base
 * key while any contribution survives.
 */
export function relocateCollidedVolatile(
  deps: VolatileDeps,
  store: VolatileStore,
  collides: (key: SettingsNamespace) => boolean,
): void {
  for (const stack of [...store.byIdentity.values()]) {
    if (!collides(stack.key)) continue
    const registration = deps.registrations.get(stack.key)
    if (registration === undefined || registration.volatile !== stack) continue
    const target = firstFreeKey(deps, volatileBaseNamespace(stack.identity), stack.key)
    deps.warn(
      'settings: durable section "%s" collides with a live plugin overlay; relocating the overlay stack to "%s"',
      String(stack.key), String(target),
    )
    deps.registrations.delete(stack.key)
    stack.key = target
    registration.ns = target
    deps.registrations.set(target, registration)
  }
}

/** The identity-checked synchronous release for one contribution. */
function volatileDisposer(
  deps: VolatileDeps,
  store: VolatileStore,
  stack: VolatileStack,
  contribution: VolatileContribution,
): () => void {
  let released = false
  return () => {
    if (released) return
    released = true
    const index = stack.contributions.indexOf(contribution)
    if (index < 0) return
    stack.contributions.splice(index, 1)
    if (stack.contributions.length > 0) {
      composeVisible(deps, stack)
      return
    }
    // Last owner gone: free the namespace and the identity slot. The guard
    // keeps a stale disposer from wiping a re-acquired stack's registration.
    if (deps.registrations.get(stack.key)?.volatile === stack) deps.registrations.delete(stack.key)
    if (store.byIdentity.get(stack.identity) === stack) store.byIdentity.delete(stack.identity)
  }
}
