#!/usr/bin/env node
/**
 * generate-web-patch.mjs — generate packages/bundle/cc-web/cordis.patch.yml.
 *
 * The aggregate web bundle (`@dsh-cc/bundle-web`) is pure composition: its
 * patch file is the FILTERED UNION of the cc-permissions and cc-shell patch
 * sources, in the profile's own application order (permissions → shell),
 * plus the hand-written, reviewed `web-additions.cordis.yml` appended after
 * the filtered union — before the duplicate-ID scan (design
 * docs/plans/2026-12-20-web-cc-plugin-layer.md: the CC plugin layer row).
 * A literal concatenation would ship boot-green landmines (see
 * docs/plans/2026-12-18-web-single-plugin-bundle.md §D3), so this generator
 * drops an explicit, checked exclusion list and fails loudly when the sources
 * no longer look like the shape the list was written against.
 *
 * Round-tripping goes through the harness's own entry-YAML dialect functions
 * (`parseEntryYaml` / `stringifyEntryYaml`), resolved at generation time from
 * the repo-root `deepseek-harness` symlink (the branch pin — a plain YAML
 * reparse would silently drop or mangle the `!!js` expression rows the
 * sources carry. Source comments are not carried into the generated file;
 * the rows themselves are copied verbatim).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Expected harness entry-YAML dialect module, at the branch pin.
 *
 * Two layouts exist and both must work: a developer worktree carries a
 * repo-root `deepseek-harness` SYMLINK to the pinned sibling, while CI checks
 * the repository out one level down (`dsh-cc/`) with `deepseek-harness/`
 * beside it — there is no repo-root symlink there. Prefer the in-repo
 * symlink, fall back to the side-by-side checkout.
 */
const HARNESS_ROOT = ['deepseek-harness', '../deepseek-harness']
  .map(relative => resolve(ROOT, relative))
  .find(candidate => existsSync(join(candidate, 'vendor/include/lib/index.js')))

/** The resolved dialect module path (throws at use time with both candidates when absent). */
export const INCLUDE_PATH = join(
  HARNESS_ROOT ?? resolve(ROOT, 'deepseek-harness'),
  'vendor/include/lib/index.js',
)

/** Patch sources, in the order they are composed for the web profile. */
export const SOURCES = {
  permissions: join(ROOT, 'packages/bundle/cc-permissions/cordis.patch.yml'),
  shell: join(ROOT, 'packages/bundle/cc-shell/cordis.patch.yml'),
  // Design 2026-12-20-web-cc-plugin-layer: the hand-written, reviewed web
  // additions (CC plugin layer at user scope), appended AFTER the filtered
  // union of the two patch sources — before the duplicate-ID scan — with the
  // same entry-YAML round-trip and shape checks. It carries no exclusions
  // and no `!!js` expressions (the tests pin both properties).
  additions: join(ROOT, 'packages/bundle/cc-web/web-additions.cordis.yml'),
}

/** Generated artifact path. */
export const OUTPUT = join(ROOT, 'packages/bundle/cc-web/cordis.patch.yml')

/** The upstream schedule module the cc-shell row mounts; the web composition
 * must use web-app's own `schedule` row, so any leftover shell copy naming this
 * module is a generation error. */
export const SCHEDULE_MOUNT_NAME = '@deepseek-ai/dsh-schedule'

/**
 * The exclusion list. Match key: source file + container (`top-level` row vs
 * child of an `- insert:` list) + id + name (an absent `name` asserts the row
 * carries none). Every exclusion must match EXACTLY ONE source row.
 */
export const EXCLUSIONS = [
  // CC personaPrefix + frozen CC toolOrder: the web presets never register the
  // whole catalog, so orderTools() throws at prompt assembly; it would also
  // replace web-app's own personaPrefix.
  { source: 'shell', container: 'top-level', id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
  // Web-app already inserts `schedule → @deepseek-ai/dsh-schedule`; the shell
  // stub mount must not come along.
  { source: 'shell', container: 'insert', id: 'schedule', name: SCHEDULE_MOUNT_NAME },
  // The base bundle already inserts the auxiliary-model-session-title slot;
  // the shell's config restate (model: 'primary') is TUI/ACP-lane only.
  { source: 'shell', container: 'insert', id: 'auxiliary-model-session-title' },
  // Two stale top-level disable rows whose targets do not exist on the pinned
  // floor: they would be warn-skipped no-ops.
  { source: 'shell', container: 'top-level', id: 'tool-executor-native' },
  { source: 'shell', container: 'top-level', id: 'tool-str-replace-editor' },
]

/** A source that no longer matches the exclusion list the generator was written against. */
export class PatchGenerationError extends Error {
  name = 'PatchGenerationError'
}

/**
 * Resolve the harness entry-YAML dialect functions. Fails loudly with the
 * exact path it expected when the sibling harness checkout is absent.
 */
export async function loadInclude(includePath = INCLUDE_PATH) {
  if (!existsSync(includePath)) {
    throw new PatchGenerationError(
      `harness entry-YAML dialect module not found: expected ${includePath} ` +
        '(the sibling deepseek-harness checkout is required to generate the web patch)',
    )
  }
  const mod = await import(pathToFileURL(includePath).href)
  for (const fn of ['parseEntryYaml', 'stringifyEntryYaml']) {
    if (typeof mod[fn] !== 'function') {
      throw new PatchGenerationError(`harness entry-YAML dialect module ${includePath} does not export ${fn}()`)
    }
  }
  return mod
}

/** Children of every `- insert:` list, in document order (one level, as the dialect nests them). */
export function insertChildren(rows) {
  const out = []
  for (const row of rows) {
    if (Array.isArray(row?.insert)) out.push(...row.insert)
  }
  return out
}

/** The rows an exclusion can match in its container. */
export function containerRows(rows, container) {
  if (container === 'top-level') return rows
  if (container === 'insert') return insertChildren(rows)
  throw new PatchGenerationError(`unknown exclusion container: ${String(container)}`)
}

/**
 * Every source row an exclusion matches: same id in the same container, and
 * the same `name` (an exclusion without a `name` asserts the row has none).
 */
export function matchExclusion(rows, exclusion) {
  return containerRows(rows, exclusion.container).filter(
    row => row?.id === exclusion.id && row?.name === exclusion.name,
  )
}

/** All six exclusions must match exactly one source row each. */
export function assertExclusionsMatch(sources, exclusions = EXCLUSIONS) {
  const matched = []
  for (const exclusion of exclusions) {
    const rows = sources[exclusion.source]
    if (!Array.isArray(rows)) {
      throw new PatchGenerationError(`exclusion ${exclusion.source}/${exclusion.container}/${exclusion.id}: unknown source`)
    }
    const matches = matchExclusion(rows, exclusion)
    const label = `${exclusion.source}/${exclusion.container}/${exclusion.id}` +
      (exclusion.name === undefined ? '' : ` (${exclusion.name})`)
    if (matches.length === 0) {
      throw new PatchGenerationError(
        `obsolete or missing exclusion: ${label} matched no source row — the sources changed; ` +
          'update EXCLUSIONS in scripts/generate-web-patch.mjs',
      )
    }
    if (matches.length > 1) {
      throw new PatchGenerationError(
        `unexpected duplicate: ${label} matched ${matches.length} source rows (expected exactly one)`,
      )
    }
    // A row that carries the excluded id in the other container is not a
    // duplicate of this exclusion — it is an unexpected second row.
    const siblings = containerRows(rows, exclusion.container === 'top-level' ? 'insert' : 'top-level')
    if (siblings.some(row => row?.id === exclusion.id && row?.name === exclusion.name)) {
      throw new PatchGenerationError(
        `unexpected duplicate: ${label} also appears in the other container — ` +
          'an exclusion must name the single row it removes',
      )
    }
    matched.push({ exclusion, rows: matches })
  }
  return matched
}

/** Copy `rows` without the excluded rows; everything else is kept as parsed. */
export function filterRows(rows, source, exclusions) {
  const topLevel = new Set(
    exclusions
      .filter(e => e.source === source && e.container === 'top-level')
      .map(e => e.id),
  )
  const insert = new Set(
    exclusions
      .filter(e => e.source === source && e.container === 'insert')
      .map(e => e.id),
  )
  const out = []
  for (const row of rows) {
    if (Array.isArray(row?.insert)) {
      const children = row.insert.filter(child => !(typeof child?.id === 'string' && insert.has(child.id)))
      out.push({ ...row, insert: children })
      continue
    }
    if (typeof row?.id === 'string' && topLevel.has(row.id)) continue
    out.push(row)
  }
  return out
}

/**
 * The key set a web-additions OVERRIDE row may carry (design
 * docs/plans/2026-12-22-web-model-config-entry-routing.md D3): `id` and
 * `config` required, `name` optional, no `insert` and no other keys. The
 * include-runtime patch compositor applies such a NON-INSERT row over an
 * existing entry — matching `patch.id === entry.options.id`,
 * `patch.insert === undefined`, and `patch.name` when present (an absent
 * `name` is a wildcard).
 */
export const OVERRIDE_ROW_KEYS = ['config', 'id', 'name']

/** True when `row` has the contained-in override shape (id + config, no other keys). */
export function isOverrideRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return false
  const keys = Object.keys(row)
  if (keys.some(key => !OVERRIDE_ROW_KEYS.includes(key))) return false
  return typeof row.id === 'string' && keys.includes('config')
}

/**
 * The filtered union plus the additions: an array of patch rows.
 * Fails on any exclusion that no longer matches, any duplicate row id in the
 * union, any additions override row whose (id, name) matches no union row,
 * and any leftover schedule-mount row.
 */
export function buildWebPatch(sources, exclusions = EXCLUSIONS) {
  assertExclusionsMatch(sources, exclusions)
  const union = [
    ...filterRows(sources.permissions, 'permissions', exclusions),
    ...filterRows(sources.shell, 'shell', exclusions),
  ]
  const additions = sources.additions ?? []

  // A web-additions row with keys CONTAINED IN {id, name, config} (id and
  // config required, name optional, no insert) targeting an id already in
  // the union is a NON-INSERT OVERRIDE row, not a duplicate (design
  // 2026-12-22 D3). The compositor SILENTLY skips an override whose name
  // mismatches the union row — converting that silent no-op into a
  // generation-time error here keeps a route from vanishing.
  const unionById = new Map()
  for (const row of [...union, ...insertChildren(union)]) {
    if (typeof row?.id !== 'string') continue
    const matches = unionById.get(row.id) ?? []
    matches.push(row)
    unionById.set(row.id, matches)
  }
  const overrideRows = new Set()
  for (const row of additions) {
    if (!isOverrideRow(row)) continue
    const label = `web-additions override row ${row.id}` +
      (row.name === undefined ? '' : ` (${String(row.name)})`)
    const matches = unionById.get(row.id) ?? []
    if (matches.length === 0) {
      throw new PatchGenerationError(
        `${label} matches no union row: no cc-permissions/cc-shell row carries that id — ` +
          'the patch compositor would silently skip it; fix packages/bundle/cc-web/web-additions.cordis.yml',
      )
    }
    if (row.name !== undefined && !matches.some(match => match?.name === row.name)) {
      throw new PatchGenerationError(
        `${label} matches no union row: the union row(s) with id ${row.id} are named ` +
          `${matches.map(match => JSON.stringify(match?.name)).join(', ')} — the patch compositor would ` +
          'silently skip the override; fix packages/bundle/cc-web/web-additions.cordis.yml',
      )
    }
    overrideRows.add(row)
  }

  // The additions append AFTER the filtered union, before the duplicate-ID
  // scan below — the same scan and the same schedule-mount guard apply.
  const rows = [...union, ...additions]

  const seen = new Set()
  for (const row of [...union, ...insertChildren(union)]) {
    if (typeof row?.id !== 'string') continue
    if (seen.has(row.id)) {
      throw new PatchGenerationError(`unexpected duplicate id in the composed patch: ${row.id}`)
    }
    seen.add(row.id)
    if (row.name === SCHEDULE_MOUNT_NAME) {
      throw new PatchGenerationError(
        `leftover row ${row.id} still names ${SCHEDULE_MOUNT_NAME} — the web composition must use web-app's own schedule row`,
      )
    }
  }
  // Additions rows are checked against the union ids and against each other.
  // An override row may reuse a UNION id — that is its target — but never
  // another addition's id; anything else duplicating an id still rejects.
  const additionsSeen = new Set()
  for (const row of [...additions, ...insertChildren(additions)]) {
    if (typeof row?.id !== 'string') continue
    const collides = additionsSeen.has(row.id) || (!overrideRows.has(row) && seen.has(row.id))
    if (collides) {
      throw new PatchGenerationError(`unexpected duplicate id in the composed patch: ${row.id}`)
    }
    additionsSeen.add(row.id)
    if (row.name === SCHEDULE_MOUNT_NAME) {
      throw new PatchGenerationError(
        `leftover row ${row.id} still names ${SCHEDULE_MOUNT_NAME} — the web composition must use web-app's own schedule row`,
      )
    }
  }
  return rows
}

export const HEADER =
  '# Generated by scripts/generate-web-patch.mjs — do not edit by hand.\n' +
  '# Filtered union of packages/bundle/cc-permissions/cordis.patch.yml and\n' +
  '# packages/bundle/cc-shell/cordis.patch.yml, plus the hand-written\n' +
  '# packages/bundle/cc-web/web-additions.cordis.yml (see\n' +
  '# docs/plans/2026-12-18-web-single-plugin-bundle.md §D3 and\n' +
  '# docs/plans/2026-12-20-web-cc-plugin-layer.md); regenerate with\n' +
  '# `node scripts/generate-web-patch.mjs`.\n'

/** Render the filtered union through the harness entry-YAML dialect. */
export function renderWebPatch(rows, stringifyEntryYaml) {
  return `${HEADER}${stringifyEntryYaml(rows)}`
}

/** Parse the two sources with the harness dialect, failing loudly on parse errors. */
export function parseSources(parseEntryYaml, sources = SOURCES) {
  const parsed = {}
  for (const [name, file] of Object.entries(sources)) {
    const text = readFileSync(file, 'utf8')
    let rows
    try {
      rows = parseEntryYaml(text)
    } catch (error) {
      throw new PatchGenerationError(`failed to parse ${file}: ${String(error)}`)
    }
    if (rows === undefined) rows = []
    if (!Array.isArray(rows)) {
      throw new PatchGenerationError(`${file} must be a top-level YAML array of patch entries`)
    }
    parsed[name] = rows
  }
  return parsed
}

/** Generate the patch text from the sources (no write). */
export async function renderGeneratedPatch() {
  const { parseEntryYaml, stringifyEntryYaml } = await loadInclude()
  const rows = buildWebPatch(parseSources(parseEntryYaml))
  return renderWebPatch(rows, stringifyEntryYaml)
}

/** Generate and write the patch file. */
export async function generate({ output = OUTPUT } = {}) {
  const text = await renderGeneratedPatch()
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(output, text)
  return { output, text }
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  generate().then(
    ({ output }) => {
      process.stdout.write(`wrote ${output}\n`)
    },
    error => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    },
  )
}
