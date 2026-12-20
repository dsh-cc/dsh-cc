/**
 * `SettingsProvider.describe()` lifted into a module function (same move as
 * ./events.ts: the provider file stays under the 500-line gate). Semantics
 * are unchanged for durable registrations; volatile plugin-overlay
 * registrations produce pared descriptors that never attach durable-file
 * data.
 *
 * @module @dsh-cc/settings/describe
 */

import type z from '@deepseek-ai/schemastery'
import { redactSecrets } from './redact.ts'
import type { SettingsDescribeOptions, SettingsDescriptor } from './contract.ts'
import type { SettingsRegistration } from './events.ts'
import type { SettingsNamespace } from './types.ts'

/**
 * Describe every registered namespace for configuration surfaces, including
 * the composition `base` and raw user layers so a form can mark which fields
 * the user overrode (presence in `user`) and what a reset returns to.
 *
 * Volatile overlay namespaces carry their passthrough schema and their
 * overlay value only: a volatile registration never attaches stored data, so
 * user-file layers can neither override nor hide a plugin overlay within its
 * namespace, and the overlay cannot shadow user data outside it.
 *
 * @param registrations - the provider's live registration table.
 * @param section - raw user-section reader (durable registrations only).
 * @param options - redaction switch; wire surfaces must redact.
 * @returns one descriptor per registered namespace, in registration order.
 */
export function describeRegistrations(
  registrations: ReadonlyMap<SettingsNamespace, SettingsRegistration>,
  section: (ns: SettingsNamespace) => Record<string, unknown> | undefined,
  options?: SettingsDescribeOptions,
): SettingsDescriptor[] {
  return [...registrations.values()].map((registration) => {
    if (registration.volatile !== undefined) {
      const overlay: SettingsDescriptor = {
        ns: registration.ns,
        schema: registration.schema.toJSON(),
        value: registration.resolved,
        revision: registration.revision,
        applies: registration.applies,
      }
      if (options?.redactSecrets !== true) return overlay
      const overlaySchema = registration.schema as z<never>
      const overlayRedacted = redactSecrets(overlaySchema, registration.resolved)
      return { ...overlay, value: overlayRedacted.value, secrets: overlayRedacted.secrets }
    }
    let user: Record<string, unknown> | undefined
    try {
      user = section(registration.ns)
    } catch {
      // A malformed stored section already warned at publish and kept the
      // last good resolved value; only that malformed shape can throw here,
      // and describing it as "no user layer" keeps this read total.
      user = undefined
    }
    const base = registration.base === undefined ? undefined : structuredClone(registration.base)
    const detachedUser = user === undefined ? undefined : structuredClone(user)
    const descriptor: SettingsDescriptor = {
      ns: registration.ns,
      schema: registration.schema.toJSON(),
      value: registration.resolved,
      revision: registration.revision,
      ...base === undefined ? {} : { base },
      ...detachedUser === undefined ? {} : { user: detachedUser },
      applies: registration.applies,
    }
    if (options?.redactSecrets !== true) return descriptor
    const schema = registration.schema as z<never>
    const redacted = redactSecrets(schema, registration.resolved)
    return {
      ...descriptor,
      value: redacted.value,
      ...base === undefined ? {} : { base: redactSecrets(schema, base).value },
      ...detachedUser === undefined ? {} : { user: redactSecrets(schema, detachedUser).value },
      secrets: redacted.secrets,
    }
  })
}
