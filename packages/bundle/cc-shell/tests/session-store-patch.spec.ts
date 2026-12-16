import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { applyEntryPatches, parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import { evaluate, isJsExpr } from '@deepseek-ai/cordis-plugin-loader'

/**
 * Session-store swap: the jsonl backend is vacated by a TOP-LEVEL same-id
 * override (it only carries `disabled`, so `name`/`config` stay dsh-base's)
 * and the sqlite backend is a NEW row that must live inside cc-shell's
 * `- insert:` list. A new-id row at top level is warned and SKIPPED by the
 * patch compositor, which would leave NO persistence backend under the
 * opt-in — so this spec composes the real stack instead of matching yml text,
 * and fails on that warning.
 */
const nodeRequire = createRequire(import.meta.url)
const BASE_PATCH = nodeRequire.resolve('@deepseek-ai/dsh-base/cordis.patch.yml')
const SHELL_PATCH = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))

const JSONL_ID = 'session-persistence-jsonl'
const SQLITE_ID = 'session-persistence-sqlite'

interface Composition {
  byId: Map<string, any>
  /** Effective disabled state of the two session-store rows, resolved inside the env bracket. */
  disabled: Map<string, boolean>
  warnings: string[]
}

function parse(path: string): any[] {
  return parseEntryYaml(readFileSync(path, 'utf8')) as any[]
}

/** Base layer first, then cc-shell's — the loader's own layer order. */
function compose(): Composition {
  const warnings: string[] = []
  const warn = (format: string, ...args: unknown[]) => {
    warnings.push(`${format} ${args.join(' ')}`)
  }
  const base = applyEntryPatches([], parse(BASE_PATCH), warn)
  const { data } = applyEntryPatches(base.data, parse(SHELL_PATCH), warn)
  const rows = (data as any[]).filter(row => row.id)
  const byId = new Map(rows.map(row => [row.id as string, row] as const))
  return {
    byId,
    disabled: new Map<string, boolean>(
      [JSONL_ID, SQLITE_ID].map(id => [id, effectivelyDisabled(byId.get(id))] as const),
    ),
    warnings,
  }
}

/**
 * The loader's expression evaluator, against the only identifiers the patch
 * uses: `process.env` plus the loader-context global `dshHomePath`.
 */
const CONTEXT = { process, dshHomePath: (subpath?: string) => join('/dsh-home', subpath ?? '') }

/** The loader's "effective disabled state": `!!js` evaluates, plain booleans pass through. */
function effectivelyDisabled(row: any): boolean {
  const value = row?.disabled
  return isJsExpr(value) ? Boolean(evaluate(CONTEXT, value.__jsExpr)) : Boolean(value)
}

/** The expressions read the env at evaluation time, so bracket every case. */
function withStore<T>(value: string | undefined, body: () => T): T {
  const saved = process.env.DSH_CC_SESSION_STORE
  try {
    if (value === undefined) delete process.env.DSH_CC_SESSION_STORE
    else process.env.DSH_CC_SESSION_STORE = value
    return body()
  } finally {
    if (saved === undefined) delete process.env.DSH_CC_SESSION_STORE
    else process.env.DSH_CC_SESSION_STORE = saved
  }
}

/** The compositor's skip signal for a row it could not place. */
function notFoundWarnings(warnings: string[], id: string): string[] {
  return warnings.filter(warning => warning.includes('not found') && warning.includes(id))
}

describe('cc-shell session-store patch', () => {
  it('mounts the jsonl row by default and keeps the sqlite row disabled', () => {
    const { byId, disabled, warnings } = withStore(undefined, compose)
    const jsonl = byId.get(JSONL_ID)
    const sqlite = byId.get(SQLITE_ID)

    expect(disabled.get(JSONL_ID), JSONL_ID).toBe(false)
    expect(sqlite, SQLITE_ID).toBeDefined()
    expect(disabled.get(SQLITE_ID), SQLITE_ID).toBe(true)
    // The override carries only `disabled`: the base row keeps its identity.
    expect(jsonl?.name).toBe('@deepseek-ai/dsh-session-persistence-jsonl')
    expect(sqlite?.name).toBe('@deepseek-ai/dsh-session-persistence-sqlite')
    expect(notFoundWarnings(warnings, SQLITE_ID)).toEqual([])
  })

  it('swaps to the sqlite row under DSH_CC_SESSION_STORE=sqlite', () => {
    const { byId, disabled, warnings } = withStore('sqlite', compose)
    const sqlite = byId.get(SQLITE_ID)

    expect(disabled.get(JSONL_ID), JSONL_ID).toBe(true)
    expect(disabled.get(SQLITE_ID), SQLITE_ID).toBe(false)
    expect(sqlite?.config?.compression).toBe('zstd')
    expect(notFoundWarnings(warnings, SQLITE_ID)).toEqual([])
  })
})
