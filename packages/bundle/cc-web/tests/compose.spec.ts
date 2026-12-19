import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  EXCLUSIONS,
  OUTPUT,
  loadInclude,
  matchExclusion,
  parseSources,
  renderGeneratedPatch,
} from '../../../../scripts/generate-web-patch.mjs'
/** The harness entry-YAML dialect, resolved the same way the generator resolves it. */
const { parseEntryYaml } = await loadInclude()

/**
 * P2.2 ambient `@deepseek-ai/*` name set: the harness packages the two
 * composition bundles (and their transitive `@dsh-cc` closure) value-import.
 * Validated against the running installation's resolution graph, not against
 * the bundles' direct dependency lists.
 */
const AMBIENT_DEEPSEEK_AI = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-credentials',
  '@deepseek-ai/dsh-home-paths',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-schedule',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-skill',
  '@deepseek-ai/dsh-subprocess',
  '@deepseek-ai/dsh-timeout',
  '@deepseek-ai/dsh-util-values',
  '@deepseek-ai/schemastery',
]

const harnessUrl = (path: string): URL => new URL(`../../../../../deepseek-harness/${path}`, import.meta.url)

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

describe('@dsh-cc/bundle-web composed patch (T-C3)', () => {
  const sources = parseSources(parseEntryYaml)
  const emitted = readFileSync(OUTPUT, 'utf8')

  it('(a) each exclusion matches exactly one row of the rule sources', () => {
    expect(EXCLUSIONS).toHaveLength(6)
    for (const exclusion of EXCLUSIONS) {
      const matches = matchExclusion(sources[exclusion.source], exclusion)
      expect(matches, `${exclusion.source}/${exclusion.container}/${exclusion.id}`).toHaveLength(1)
      expect(matches[0]?.name, `${exclusion.id} name`).toBe(exclusion.name)
    }
    // none of the excluded rows came along into the emitted patch
    const emittedRows = parseEntryYaml(emitted) as Row[]
    const emittedIds = new Set<string>()
    const walk = (rows: Row[]): void => {
      for (const row of rows) {
        if (typeof row.id === 'string') emittedIds.add(row.id)
        if (Array.isArray(row.insert)) walk(row.insert as Row[])
      }
    }
    walk(emittedRows)
    for (const exclusion of EXCLUSIONS) {
      if (exclusion.container === 'insert') expect(emittedIds.has(exclusion.id), exclusion.id).toBe(false)
    }
    expect(emitted).not.toContain('bundle-shell/schedule-mount')
  })

  it('(b) every !!js expression row of the two sources appears verbatim in the emitted file', () => {
    const expressions = [...jsExpressions(sources.permissions), ...jsExpressions(sources.shell)]
    expect(expressions.length).toBeGreaterThan(0)
    for (const expression of expressions) {
      expect(emitted, `!!js ${expression}`).toContain(`!!js ${expression}`)
    }
  })

  it('(c) every P2.2 ambient @deepseek-ai name resolves in the CLI runtime resolution', async () => {
    expect(AMBIENT_DEEPSEEK_AI.length).toBeGreaterThan(0)
    const appBoot = (await import(/* @vite-ignore */ harnessUrl('packages/boot/app-boot/lib/index.js').href)) as {
      createRuntimeResolution: (options: {
        installAnchor: string
        home: string
      }) => Promise<{ entries: Array<{ name: string }> }>
    }
    const resolution = await appBoot.createRuntimeResolution({
      installAnchor: harnessUrl('apps/cli/package.json').pathname,
      home: mkdtempSync(join(tmpdir(), 'cc-web-resolution-')),
    })
    const packageSet = new Set(resolution.entries.map((entry) => entry.name))
    expect(packageSet.size).toBeGreaterThan(0)
    for (const name of AMBIENT_DEEPSEEK_AI) {
      expect(packageSet.has(name), `${name} missing from the runtime resolution package set`).toBe(true)
    }
  })

  it('(d) the committed patch file equals a fresh generation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-web-patch-'))
    const regenerated = await renderGeneratedPatch()
    const regeneratedPath = join(dir, 'cordis.patch.yml')
    writeFileSync(regeneratedPath, regenerated)
    expect(readFileSync(regeneratedPath, 'utf8')).toBe(emitted)
  })
})
