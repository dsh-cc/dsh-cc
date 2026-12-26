import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  EXCLUSIONS,
  OUTPUT,
  SOURCES,
  buildWebPatch,
  insertChildren,
  loadInclude,
  matchExclusion,
  parseSources,
  renderWebPatch,
  PatchGenerationError,
} from '../../../../scripts/generate-web-patch.mjs'
import { HARNESS_PIN, HARNESS_VERSION, harnessUrl } from './harness-root.ts'
/** The harness entry-YAML dialect, resolved the same way the generator resolves it. */
const include = await loadInclude()
const { applyEntryPatches, parseEntryYaml, stringifyEntryYaml } = include

type Row = { id?: unknown; name?: unknown; insert?: unknown; inject?: unknown; config?: unknown; disabled?: unknown }

/** Collect every `!!js` expression string carried by a parsed entry list. */
function jsExpressions(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) jsExpressions(item, out)
  } else if (value !== null && typeof value === 'object') {
    const node = value as Record<string, unknown>
    if (typeof node.__jsExpr === 'string') out.push(node.__jsExpr)
    else for (const child of Object.values(node)) jsExpressions(child, out)
  }
  return out
}

/** The expected `!!js` expression set, derived from ALL THREE sources. */
function sourceExpressions(sources: Record<string, unknown[]>): string[] {
  return [...jsExpressions(sources.permissions), ...jsExpressions(sources.shell), ...jsExpressions(sources.additions ?? [])]
}

describe('generate-web-patch (T-C2)', () => {
  const sources = parseSources(parseEntryYaml)

  it('drives generation against the pinned harness root', () => {
    expect(HARNESS_VERSION).toBe(HARNESS_PIN)
  })

  it('(a) each of the four exclusions matches exactly one row in the sources', () => {
    expect(EXCLUSIONS).toHaveLength(4)
    for (const exclusion of EXCLUSIONS) {
      const rows = sources[exclusion.source]
      expect(rows, `${exclusion.source} source rows`).toBeDefined()
      expect(matchExclusion(rows, exclusion), `${exclusion.source}/${exclusion.container}/${exclusion.id}`).toHaveLength(1)
    }
  })

  it('(b) keeps every !!js expression of the sources verbatim in the emitted text', () => {
    const rows = buildWebPatch(sources)
    const text = renderWebPatch(rows, stringifyEntryYaml)
    // The expression set derives from all three sources; the additions file
    // carries none (design 2026-12-20: reviewed plain rows only).
    expect(jsExpressions(sources.additions)).toEqual([])
    const expressions = sourceExpressions(sources)
    expect(expressions.length).toBeGreaterThan(0)
    for (const expression of expressions) {
      expect(text, `!!js ${expression}`).toContain(`!!js ${expression}`)
    }
    // the emitted text must re-parse to the same expression set (no mangling)
    expect(new Set(jsExpressions(parseEntryYaml(text)))).toEqual(new Set(expressions))
  })

  it('(c) composes to 246 distinct entries with zero warnings and carries the plugin-layer row', () => {
    const rows = buildWebPatch(sources)
    const base = parseEntryYaml(readFileSync(harnessUrl('packages/bundle/base/cordis.patch.yml'), 'utf8')) as unknown[]
    const webAppManifest = JSON.parse(readFileSync(harnessUrl('packages/bundle/web-app/package.json'), 'utf8')) as {
      dsh: { bundle: { patch: string | string[] } }
    }
    const patchPaths = webAppManifest.dsh.bundle.patch
    const webApp = (Array.isArray(patchPaths) ? patchPaths : [patchPaths]).flatMap(
      (patchPath) =>
        parseEntryYaml(
          readFileSync(harnessUrl(`packages/bundle/web-app/${patchPath.replace(/^\.\//, '')}`), 'utf8'),
        ) as unknown[],
    )

    const warnings: string[] = []
    const { data } = applyEntryPatches(
      [],
      structuredClone([...base, ...webApp, ...rows]) as never[],
      (message: string, ...args: unknown[]) => warnings.push(`${message} ${JSON.stringify(args)}`),
    ) as { data: Row[] }

    expect(warnings).toEqual([])
    expect(data).toHaveLength(246)
    const ids = data.map((row) => row.id).filter((id): id is string => typeof id === 'string')
    expect(ids).toHaveLength(246)
    expect(new Set(ids).size).toBe(246)
    // the web-app native schedule row stands; the shell mount is gone
    expect(data.find((row) => row.id === 'schedule')?.name).toBe('@deepseek-ai/dsh-schedule')
    expect(insertChildren(data).some((row: Row) => row?.name === '@dsh-cc/bundle-shell/schedule-mount')).toBe(false)
    expect(JSON.stringify(data)).not.toContain('bundle-shell/schedule-mount')
    // The CC mode preset row landed once; the plugin layer is no longer a
    // bundle-level glue row — it lives inside the preset body.
    const presetRows = data.filter((row) => row.id === 'preset-cc')
    expect(presetRows).toHaveLength(1)
    expect(presetRows[0]!.name).toBe('@deepseek-ai/dsh-agent-preset')
    // The settings-cc entry-route override lands on the existing union entry
    // without adding an entry (design 2026-12-22 D3).
    const settingsCascade = data.find((row) => row.id === 'settings-cc')
    expect(settingsCascade?.name).toBe('@dsh-cc/settings/cascade')
    expect((settingsCascade?.config as { entryRoutes?: unknown } | undefined)?.entryRoutes).toEqual([
      { ns: 'llm-pi-ai', entryId: 'llm-pi-ai' },
    ])
    // Static double-mount guard: the patch-row duplicate scan CANNOT see
    // preset-body rows, so this assertion is the guard — the bundle patch
    // must never carry a `cc-shell-glue` id once the row moved into the body
    // (a stale bundle row plus the body row would collide at mount).
    expect(data.some((row) => row.id === 'cc-shell-glue')).toBe(false)
    expect(JSON.stringify(data)).not.toContain('cc-shell-glue')
  })

  it('(h) carries the ui-permission disable patch row (design 2026-12-22)', () => {
    const rows = buildWebPatch(sources)
    const text = renderWebPatch(rows, stringifyEntryYaml)
    // Walk the parsed rows: top-level rows plus every `- insert:` child.
    const parsed = parseEntryYaml(text) as Row[]
    const all: Row[] = [...parsed, ...(insertChildren(parsed) as Row[])]
    const permissionRows = all.filter(row => row?.id === 'ui-permission')
    expect(permissionRows).toHaveLength(1)
    expect(permissionRows[0]!.name).toBe('@deepseek-ai/dsh-client-ui-permission-presets')
    expect(permissionRows[0]!.disabled).toBe(true)
  })

  it('(i) composes the settings-cc entry-route override row (design 2026-12-22 D3)', () => {
    const rows = buildWebPatch(sources)
    const text = renderWebPatch(rows, stringifyEntryYaml)
    // Walk the parsed rows: the override is a TOP-LEVEL non-insert row after
    // the filtered union (the union row itself lives inside the permissions
    // insert list).
    const parsed = parseEntryYaml(text) as Row[]
    const overrides = parsed.filter((row) => row?.id === 'settings-cc')
    expect(overrides).toHaveLength(1)
    expect(overrides[0]!.name).toBe('@dsh-cc/settings/cascade')
    expect(overrides[0]!.insert).toBeUndefined()
    expect((overrides[0]!.config as { entryRoutes?: unknown }).entryRoutes).toEqual([
      { ns: 'llm-pi-ai', entryId: 'llm-pi-ai' },
    ])
  })

  it('(j) rejects a contained-in additions row whose (id, name) matches no union row', () => {
    // name mismatch: the compositor would silently skip the override and the
    // route would vanish — the generator must fail instead.
    const mismatchedName = {
      ...sources,
      additions: [
        ...sources.additions,
        { id: 'settings-cc', name: '@dsh-cc/settings/typo', config: { entryRoutes: [] } },
      ],
    }
    expect(() => buildWebPatch(mismatchedName)).toThrow(PatchGenerationError)
    expect(() => buildWebPatch(mismatchedName)).toThrow(/settings-cc.*matches no union row/)
    // id absent from the union: same silent-skip hazard.
    const unknownId = {
      ...sources,
      additions: [...sources.additions, { id: 'no-such-union-row', name: 'x', config: {} }],
    }
    expect(() => buildWebPatch(unknownId)).toThrow(PatchGenerationError)
    expect(() => buildWebPatch(unknownId)).toThrow(/no-such-union-row.*matches no union row/)
  })

  it('(k) keeps rejecting additions rows that duplicate a union id without the override shape', () => {
    // a key outside {id, name, config} is not the override allowance
    const withExtraKey = {
      ...sources,
      additions: [
        ...sources.additions,
        { id: 'settings-cc', name: '@dsh-cc/settings/cascade', config: {}, disabled: true },
      ],
    }
    expect(() => buildWebPatch(withExtraKey)).toThrow(/unexpected duplicate id in the composed patch: settings-cc/)
    // an insert row duplicating a union id is still a duplicate
    const withInsert = {
      ...sources,
      additions: [
        ...sources.additions,
        { insert: [{ id: 'settings-cc', name: '@dsh-cc/settings/cascade' }] },
      ],
    }
    expect(() => buildWebPatch(withInsert)).toThrow(/unexpected duplicate id in the composed patch: settings-cc/)
    // contained-in keys but missing the required `config`
    const missingConfig = {
      ...sources,
      additions: [...sources.additions, { id: 'settings-cc', name: '@dsh-cc/settings/cascade' }],
    }
    expect(() => buildWebPatch(missingConfig)).toThrow(/unexpected duplicate id in the composed patch: settings-cc/)
  })

  it('(d) fails loudly on a missing source row and on a duplicate id', () => {
    // obsolete exclusion: an exclusion that no longer matches anything
    expect(() =>
      buildWebPatch(sources, [...EXCLUSIONS, { source: 'shell', container: 'top-level', id: 'no-such-row' }]),
    ).toThrow(/obsolete or missing exclusion/)

    // unexpected duplicate id across the two sources
    const duplicated = { ...sources, shell: [...sources.shell, { id: 'settings', disabled: true }] }
    expect(() => buildWebPatch(duplicated)).toThrow(/unexpected duplicate/)
  })

  it('(e) refuses to run when the harness dialect module is absent', async () => {
    await expect(loadInclude('/nonexistent/harness/vendor/include/lib/index.js')).rejects.toBeInstanceOf(
      PatchGenerationError,
    )
  })

  it('(f) the committed patch file is the generated one', () => {
    const rows = buildWebPatch(sources)
    const text = renderWebPatch(rows, stringifyEntryYaml)
    expect(readFileSync(OUTPUT, 'utf8')).toBe(text)
  })

  it('(g) names the sources of generation', () => {
    expect(Object.keys(SOURCES).sort()).toEqual(['additions', 'permissions', 'shell'])
  })
})
