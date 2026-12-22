/**
 * Pure write-side helpers for entry-routed settings namespaces (design
 * docs/plans/2026-12-22-web-model-config-entry-routing.md D2), lifted out of
 * ./entry-routes.ts so both modules stay within the file-size budget.
 *
 * Every rule here is the design's D2 contract:
 * - volatile-only validation (the harness rule verbatim): a write input's
 *   leaves and the final config's keys must lie beneath a volatile schema
 *   node, checked BEFORE the editor takes its locks;
 * - the reduction base is the per-provider OVERRIDE record — never the
 *   composed face, so untouched inherited keys never reach the patch;
 * - `unset` with a non-array parent falls back to the INHERITED value as an
 *   explicit override (the one inherited-face consultation);
 * - the final-config reset rule: an emptied override record hands the editor
 *   the inherited config so the override row is deleted natively.
 *
 * @module @dsh-cc/settings/cascade/entry-write
 */

import type z from '@deepseek-ai/schemastery'
import { cloneJsonShaped, isPlainObject, mergeLayers } from '../contract.ts'
import type { SettingsPathOp } from '../contract.ts'
import { isVolatilePath } from './entry-projection.ts'

/** Write mode of one routed call. */
export type WriteMode = 'merge' | 'replace' | 'mutate'

/**
 * Validate one routed write input at call time and return its JSON-shaped
 * snapshot.
 * @param ns - the routed namespace (named in diagnostics).
 * @param mode - the write mode.
 * @param input - the caller's patch, section, or path ops.
 * @param schema - the entry's live `Config` schema (volatile nodes allowed).
 * @returns the detached JSON-shaped payload.
 */
export function prepareWriteInput(
  ns: string,
  mode: WriteMode,
  input: object | readonly SettingsPathOp[],
  schema: z,
): Record<string, unknown> {
  const verb = mode === 'merge' ? 'update' : mode === 'replace' ? 'replace' : 'mutate'
  let payload: Record<string, unknown>
  if (mode === 'mutate') {
    if (!Array.isArray(input)) throw new TypeError(`settings mutate for "${ns}" must be an array of path ops`)
    for (const op of input as readonly unknown[]) {
      if (!isPlainObject(op) || (op['op'] !== 'set' && op['op'] !== 'unset')) {
        throw new TypeError(`settings mutate for "${ns}" ops must be {op:'set'|'unset', path}`)
      }
      if (!Array.isArray(op['path']) || (op['path'] as unknown[]).some(part => typeof part !== 'string')) {
        throw new TypeError(`settings mutate for "${ns}" op paths must be arrays of strings`)
      }
    }
    for (const op of input as readonly SettingsPathOp[]) {
      if (op.path.length > 0 && !isVolatilePath(schema, op.path)) throw nonVolatilePath(op.path)
    }
    payload = { ops: input }
  } else {
    if (!isPlainObject(input)) throw new TypeError(`settings ${verb} for "${ns}" must be a plain object`)
    assertVolatileLeaves(input, [], schema)
    payload = input
  }
  return cloneJsonShaped(payload, (label, path) => new TypeError(`Config ${path} contains ${label}`))
}

/** Reject any leaf of a write input that has no volatile ancestor. */
function assertVolatileLeaves(value: Record<string, unknown>, base: readonly string[], schema: z): void {
  for (const [key, child] of Object.entries(value)) {
    const path = [...base, key]
    if (isVolatilePath(schema, path)) continue
    if (isPlainObject(child) && Object.keys(child).length > 0) {
      assertVolatileLeaves(child, path, schema)
      continue
    }
    throw nonVolatilePath(path)
  }
}

/**
 * Reject any key of the final config that has no volatile ancestor (harness
 * `validatePaths`).
 * @param value - the final config handed to the editor.
 * @param schema - the entry's live `Config` schema.
 * @param node - the form-schema node matching `value`'s container.
 * @param path - the accumulated field path.
 */
export function assertVolatileNext(value: Record<string, unknown>, schema: z, node: z, path: string[] = []): void {
  for (const [key, child] of Object.entries(value)) {
    const target = [...path, key]
    if (isVolatilePath(schema, target)) continue
    const fields = (node.dict ?? {}) as Record<string, z>
    const field = Object.hasOwn(fields, key) ? fields[key] : undefined
    if (isPlainObject(child) && field !== undefined) assertVolatileNext(child, schema, field, target)
    else throw nonVolatilePath(target)
  }
}

/** The single author of the non-volatile field refusal. */
function nonVolatilePath(path: readonly string[]): Error {
  return new Error(`Config field "${path.join('.')}" is not volatile`)
}

/**
 * Apply the mode's reduction onto the OVERRIDE record (never the composed
 * face).
 * @param mode - the write mode.
 * @param override - the current override projection.
 * @param base - the inherited projection (consulted only by `unset`).
 * @param snapshot - the prepared write input.
 * @param schema - the entry's live `Config` schema.
 * @returns the reduced next override record.
 */
export function change(
  mode: WriteMode,
  override: Record<string, unknown>,
  base: Record<string, unknown>,
  snapshot: Record<string, unknown>,
  schema: z,
): Record<string, unknown> {
  if (mode === 'merge') return mergeLayers(override, snapshot) as Record<string, unknown>
  if (mode === 'replace') return snapshot
  return (snapshot['ops'] as SettingsPathOp[]).reduce(
    (value, op) => applyRoutedOp(value, op, schema, base),
    override,
  )
}

/**
 * Reduce one path op against the override record, with the harness `unset`
 * rule: unsetting inside an array removes the element; unsetting with a
 * non-array parent falls back to the INHERITED value as an explicit override
 * (the one place the inherited face is consulted, and only to make the unset
 * observable).
 */
function applyRoutedOp(value: Record<string, unknown>, op: SettingsPathOp, schema: z, base: Record<string, unknown>): Record<string, unknown> {
  if (op.op === 'set') return applySchemaPathOp(value, op, schema)
  const parent = op.path.slice(0, -1).reduce<unknown>((node, key) => member(node, key), value)
  if (Array.isArray(parent)) return applySchemaPathOp(value, op, schema)
  const inherited = op.path.reduce<unknown>((node, key) => member(node, key, true), base)
  return applySchemaPathOp(value, inherited === undefined ? op : { op: 'set', path: op.path, value: inherited }, schema)
}

/** Read one member of a plain object or array; `own` limits the read to own properties. */
function member(node: unknown, key: string, own = false): unknown {
  if (!(isPlainObject(node) || Array.isArray(node)) || (own && !Object.hasOwn(node, key))) return undefined
  return Reflect.get(node, key)
}

/** Apply one path op to a detached section with schema-aware container creation (harness `applyPathOp` mirrored). */
function applySchemaPathOp(section: Record<string, unknown>, op: SettingsPathOp, schema: z): Record<string, unknown> {
  const edit = (input: unknown, path: readonly string[], node?: z): unknown => {
    const [head, ...rest] = path
    if (head === undefined) return op.op === 'set' ? op.value : undefined
    const value: unknown = input === undefined ? node?.meta.default : input
    if (Array.isArray(value)) {
      const index = Number(head)
      if (!/^(0|[1-9][0-9]*)$/.test(head) || (index > value.length || (index === value.length && (rest.length > 0 || op.op === 'unset')))) {
        throw new TypeError(`Config array index "${head}" is out of range`)
      }
      const result: unknown[] = [...value]
      if (rest.length === 0 && op.op === 'unset') result.splice(index, 1)
      else result[index] = edit(value[index], rest, node?.inner)
      return result
    }
    const result = isPlainObject(value) ? { ...value } : {}
    const child = edit(Object.hasOwn(result, head) ? result[head] : undefined, rest, node?.dict?.[head] ?? node?.inner)
    if (child === undefined) Reflect.deleteProperty(result, head)
    else Object.defineProperty(result, head, { value: child, enumerable: true, writable: true, configurable: true })
    return result
  }
  const result = edit(section, op.path, schema)
  if (!isPlainObject(result)) throw new TypeError('Config root must be a plain object')
  return result
}

/**
 * The final-config reset rule (D2): when the reduction leaves the override
 * record empty — the last provider removed, or a wholesale `replace({})` —
 * hand the editor the INHERITED config so `next` deep-equals its own base and
 * the override row is deleted natively (the PR #486 entry-config shape).
 * Returning `{}` would write an empty override that shadows the inherited
 * table away.
 * @param next - the reduced override record.
 * @param inherited - the inherited config layer as the editor reported it.
 * @returns the config handed to `configEditor.edit`.
 */
export function finalConfig(next: Record<string, unknown>, inherited: Record<string, unknown>): Record<string, unknown> {
  return overrideEmpty(next) ? structuredClone(inherited) : next
}

/** Whether the reduced override record carries no content (the routed ns's record is its `providers` map). */
function overrideEmpty(next: Record<string, unknown>): boolean {
  const keys = Object.keys(next)
  if (keys.length === 0) return true
  if (keys.length !== 1 || keys[0] !== 'providers') return false
  const providers = next['providers']
  return providers === undefined || (isPlainObject(providers) && Object.keys(providers).length === 0)
}
