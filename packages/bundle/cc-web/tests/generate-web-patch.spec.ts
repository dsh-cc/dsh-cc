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
/** The harness entry-YAML dialect, resolved the same way the generator resolves it. */
const include = await loadInclude()
const { applyEntryPatches, parseEntryYaml, stringifyEntryYaml } = include

type Row = { id?: unknown; name?: unknown; insert?: unknown }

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

const harnessUrl = (path: string): URL => new URL(`../../../../../deepseek-harness/${path}`, import.meta.url)

describe('generate-web-patch (T-C2)', () => {
  const sources = parseSources(parseEntryYaml)

  it('(a) each of the six exclusions matches exactly one row in the sources', () => {
    expect(EXCLUSIONS).toHaveLength(6)
    for (const exclusion of EXCLUSIONS) {
      const rows = sources[exclusion.source]
      expect(rows, `${exclusion.source} source rows`).toBeDefined()
      expect(matchExclusion(rows, exclusion), `${exclusion.source}/${exclusion.container}/${exclusion.id}`).toHaveLength(1)
    }
  })

  it('(b) keeps every !!js expression of the sources verbatim in the emitted text', () => {
    const rows = buildWebPatch(sources)
    const text = renderWebPatch(rows, stringifyEntryYaml)
    const expressions = [...jsExpressions(sources.permissions), ...jsExpressions(sources.shell)]
    expect(expressions.length).toBeGreaterThan(0)
    for (const expression of expressions) {
      expect(text, `!!js ${expression}`).toContain(`!!js ${expression}`)
    }
    // the emitted text must re-parse to the same expression set (no mangling)
    expect(new Set(jsExpressions(parseEntryYaml(text)))).toEqual(new Set(expressions))
  })

  it('(c) composes to 241 distinct entries with zero warnings', () => {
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
    // Line fact: the alpha harness (0.3.0-alpha.1) web-app bundle carries no
    // CUA rows — `ui-cua` and `cua-runtime` landed upstream after alpha.1 —
    // so this composition is two entries smaller than main's 241.
    expect(data).toHaveLength(239)
    const ids = data.map((row) => row.id).filter((id): id is string => typeof id === 'string')
    expect(ids).toHaveLength(239)
    expect(new Set(ids).size).toBe(239)
    // the web-app native schedule row stands; the shell mount is gone
    expect(data.find((row) => row.id === 'schedule')?.name).toBe('@deepseek-ai/dsh-schedule')
    expect(insertChildren(data).some((row: Row) => row?.name === '@dsh-cc/bundle-shell/schedule-mount')).toBe(false)
    expect(JSON.stringify(data)).not.toContain('bundle-shell/schedule-mount')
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
    expect(Object.keys(SOURCES).sort()).toEqual(['permissions', 'shell'])
  })
})
