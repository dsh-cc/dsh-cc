/**
 * Projection helpers for entry-routed settings namespaces (design
 * docs/plans/2026-12-22-web-model-config-entry-routing.md D1/D2/D3): the
 * harness `@deepseek-ai/dsh-settings` form projection mirrored locally, so an
 * entry-routed descriptor serves the same wire view the harness settings
 * service serves for the same tree.
 *
 * The mirror is deliberate (recorded in the design's pinned shape test):
 * - `plainConfig` unwraps cosmokit volatile config references — identified by
 *   the shared `Symbol.for('cosmokit.volatile.write')` protocol, so ESM/CJS
 *   copies of cosmokit agree without importing the package (this package
 *   does not depend on it);
 * - `volatileForm` / `isVolatilePath` select the live-editable fields of a
 *   plugin's `Config` schema (the nearest volatile ancestor makes a field
 *   editable without remounting);
 * - `projectForm` filters a raw or resolved value down to the form's fields,
 *   keeping unevaluated `!!js` expressions whole.
 *
 * @module @dsh-cc/settings/cascade/entry-projection
 */

import z from '@deepseek-ai/schemastery'
import { redactSecrets } from '../redact.ts'

/** Shared volatile-reference protocol key (cosmokit `isVolatile`). */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** Whether a value is a cosmokit volatile config reference. */
function isVolatile(value: unknown): value is { get(): unknown } {
  return typeof value === 'object' && value !== null && VOLATILE_WRITE in value
}

/**
 * Remove runtime references from a configuration snapshot (harness
 * `plainConfig`): volatile references unwrap to their current value, arrays
 * and plain objects recurse. The result is detached plain data.
 * @param value - parsed (possibly volatile) config value.
 * @returns the detached plain value.
 */
export function plainConfig(value: unknown): unknown {
  if (isVolatile(value)) return plainConfig(value.get())
  if (Array.isArray(value)) return value.map(plainConfig)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plainConfig(child)]))
  }
  return value
}

/** Strip volatile markers, secret defaults, and secret defaults' values from a schema clone. */
function plainSchema(schema: z): z {
  const result = new z(schema.toJSON())
  const walk = (node: z): void => {
    delete node.meta.volatile
    if (node.meta.role === 'secret') {
      delete node.meta.default
      delete node.meta.required
    } else if (node.meta.default !== undefined) {
      node.meta.default = redactSecrets(node as z<never>, node.meta.default).value as typeof node.meta.default
    }
    for (const child of Object.values(node.dict ?? {})) walk(child)
    if (node.inner !== undefined) walk(node.inner)
    for (const child of node.list ?? []) walk(child)
  }
  walk(result)
  return result
}

/**
 * Select the fields whose nearest volatile ancestor makes them editable
 * without remounting (harness `volatileForm`).
 * @param schema - the plugin's live `Config` schema.
 * @returns the plain form schema, or `undefined` when no field is live.
 */
export function volatileForm(schema: z): z | undefined {
  if (schema.meta.volatile === true) return plainSchema(schema)
  if (schema.type === 'object') {
    const dict = Object.fromEntries(Object.entries(schema.dict ?? {}).flatMap(([key, child]) => {
      const field = volatileForm(child)
      return field === undefined ? [] : [[key, field]]
    }))
    return Object.keys(dict).length === 0 ? undefined : z.object(dict)
  }
  return undefined
}

/** Whether a raw config node is an unevaluated `!!js` expression, kept whole rather than projected. */
function isExpression(value: object): boolean {
  return Object.keys(value).length === 1 && typeof Reflect.get(value, '__jsExpr') === 'string'
}

/**
 * Project only schema-declared fields, excluding ordinary configuration
 * (harness `projectForm`).
 * @param schema - the filtered form schema.
 * @param value - plain raw or resolved config.
 * @returns the fields visible to this form.
 */
export function projectForm(schema: z, value: unknown): unknown {
  if (schema.type === 'object' && value !== null && typeof value === 'object' && !isExpression(value)) {
    return Object.fromEntries(Object.entries(schema.dict ?? {}).flatMap(([key, child]) => {
      const field: unknown = Reflect.get(value, key)
      return field === undefined ? [] : [[key, projectForm(child, field)]]
    }))
  }
  return value
}

/**
 * Check that a field path lies beneath a declared volatile node (harness
 * `isVolatilePath`).
 * @param schema - the complete plugin `Config` schema.
 * @param path - the field path addressed by a form edit.
 * @returns whether the path can be edited live.
 */
export function isVolatilePath(schema: z, path: readonly string[]): boolean {
  if (schema.meta.volatile === true) return true
  const [key, ...rest] = path
  const child = key === undefined ? undefined : schema.dict?.[key]
  return child !== undefined && isVolatilePath(child, rest)
}
