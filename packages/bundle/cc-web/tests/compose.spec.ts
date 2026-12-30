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
import { harnessUrl } from './harness-root.ts'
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

/**
 * The harness client files whose `commandUi.register` calls own the
 * browser-side command contributions. The plugin-layer row's
 * `reservedCommandNames` must equal the union these sites declare — the
 * harness pin staleness check (design 2026-12-20 § Command-name collisions).
 */
const CONTRIBUTION_SOURCES = [
  'packages/client/ui-model-selection/src/client/index.ts',
  'packages/client/ui-conversation/src/client/apply.ts',
] as const

/** Re-derive the reserved bare names from the pinned harness checkout. */
function pinnedHarnessContributionNames(): string[] {
  const names: string[] = []
  for (const file of CONTRIBUTION_SOURCES) {
    const text = readFileSync(harnessUrl(file), 'utf8')
    // Anchor on the commandUi seam receivers (plain `.register` also belongs
    // to UI slots, which never collide with host commands). Two forms exist
    // at the 0.4.0-alpha.3 pin: the direct `scope.commandUi.register({…})`
    // call and an aliased receiver `const command = scope.commandUi` whose
    // `command.register({…})` registers the same way — both must derive.
    const aliases = [...text.matchAll(/const (\w+) = \w+\.commandUi\b/g)].map(match => match[1]!)
    const receiverPattern = ['\\bcommandUi', ...aliases.map(alias => `\\b${alias}`)].join('|')
    const register = new RegExp(`(?:${receiverPattern})\\s*\\.\\s*register\\s*\\(\\s*\\{\\s*name:\\s*'([a-z0-9-]+)'`, 'g')
    for (const match of text.matchAll(register)) names.push(match[1]!)
  }
  if (names.length === 0) {
    throw new Error('harness contribution derivation found no register() names — the pin moved; update CONTRIBUTION_SOURCES')
  }
  return [...new Set(names)].sort()
}

type Row = { id?: unknown; name?: unknown; insert?: unknown; config?: unknown }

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
    expect(EXCLUSIONS).toHaveLength(5)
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

  it('(b) every !!js expression row of the sources appears verbatim in the emitted file', () => {
    const expressions = [...jsExpressions(sources.permissions), ...jsExpressions(sources.shell), ...jsExpressions(sources.additions ?? [])]
    expect(expressions.length).toBeGreaterThan(0)
    for (const expression of expressions) {
      expect(emitted, `!!js ${expression}`).toContain(`!!js ${expression}`)
    }
  })

  it('(b2) the CC mode preset row is the bundle-level contribution, and no glue row rides along', () => {
    const emittedRows = parseEntryYaml(emitted) as Row[]
    const inserted = emittedRows.flatMap(row => (Array.isArray(row.insert) ? row.insert as Row[] : []))
    // Design 2026-12-20-web-cc-mode-preset §1: the plugin layer moved INTO the
    // preset body, so the bundle patch contributes only the selectable row.
    const preset = inserted.find(row => row.id === 'preset-cc')
    expect(preset).toBeDefined()
    expect(preset!.name).toBe('@deepseek-ai/dsh-agent-preset')
    const config = preset!.config as Record<string, unknown>
    expect(config.id).toBe('cc')
    expect(config.order).toBe(5)
    const plugins = config.plugins as Array<{ id: string; config: { path: string } }>
    expect(plugins[0]!.id).toBe('cc-composition')
    expect(plugins[0]!.config.path).toBe('node_modules/@dsh-cc/preset-cc/agent.web.cordis.yml')
    // Static double-mount guard: a stale glue row here plus the preset body's
    // own row would collide at mount, and the patch-row duplicate scan cannot
    // see preset-body rows.
    expect(inserted.some(row => row.id === 'cc-shell-glue')).toBe(false)
  })

  it('(b3) the web wrapper reserves the command names the pinned harness claims', () => {
    const derived = pinnedHarnessContributionNames()
    // Independent pin FIRST: the derivation is asserted on its own, so a broken
    // alias form cannot silently pass by deleting `model` from the yml below.
    expect(derived).toEqual(['file', 'model'])
    // The list moved from the bundle row to the preset-body patch (§1); read it
    // from the wrapper, whose `reservedCommandNames` must track the harness.
    const wrapper = readFileSync(new URL('../../../preset/cc/agent.web.cordis.yml', import.meta.url), 'utf8')
    const match = /reservedCommandNames:\s*\[([^\]]*)\]/.exec(wrapper)
    expect(match, 'the wrapper declares reservedCommandNames').toBeTruthy()
    const reserved = match![1]!.split(',').map(name => name.trim()).sort()
    expect(reserved).toEqual(derived)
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
