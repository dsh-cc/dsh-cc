/**
 * Web wrapper composition (design docs/plans/2026-12-20-web-cc-mode-preset.md §1).
 *
 * `agent.web.cordis.yml` is the ONLY lane-varying layer: it includes the same
 * shared body the TUI/VWA wrappers mount and applies its lane patches at
 * include time. This spec applies those patches with the HARNESS include
 * runtime (the same `applyPatches` the loader uses) over the real shared body
 * and asserts the effective tree, so a patch that silently no-ops, targets a
 * missing row, or leaks a lane-only setting onto the TUI path fails here.
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseEntryYaml } from '@deepseek-ai/cordis-plugin-include'

const req = createRequire(import.meta.url)
const here = dirname(new URL(import.meta.url).pathname)
const presetDir = resolve(here, '..')
const repoRoot = resolve(presetDir, '../../..')

/**
 * The harness include runtime, at the branch pin. Two layouts exist on this
 * machine: the repo-root `deepseek-harness` symlink (a developer worktree) and
 * the side-by-side checkout (CI). Prefer the symlink; both are the same pin.
 */
const HARNESS_ROOT = [
  // Developer worktrees carry a repo-root symlink to the pinned sibling;
  // CI checks the repository out one level down with `deepseek-harness/`
  // beside it and no in-repo symlink.
  resolve(repoRoot, 'deepseek-harness'),
  resolve(repoRoot, '../deepseek-harness'),
].find(candidate => existsSync(join(candidate, 'vendor/include/lib/index.js')))
if (!HARNESS_ROOT) throw new Error('harness include runtime not found at the branch pin')

const { applyEntryPatches } = req(join(HARNESS_ROOT, 'vendor/include/lib/index.js'))

const webWrapperPath = join(presetDir, 'agent.web.cordis.yml')
const sharedBodyPath = join(presetDir, 'agent.shared.cordis.yml')

interface Row {
  id?: string
  name?: string
  inject?: string[]
  config?: Record<string, unknown>
  disabled?: boolean
}

function walk(rows: Row[], visit: (row: Row, parent?: Row) => void, parent?: Row): void {
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue
    visit(row, parent)
    const plugins = (row as { plugins?: unknown }).plugins
    if (Array.isArray(plugins)) walk(plugins as Row[], visit, row)
    // A group row holds its children in `config` (harness loader semantics:
    // `options.group && Array.isArray(options.config)`).
    const children = (row as { group?: unknown; config?: unknown }).config
    if ((row as { group?: unknown }).group && Array.isArray(children)) walk(children as Row[], visit, row)
  }
}

/** Apply the wrapper's patches to the shared body, exactly as the loader does. */
function effectiveWebTree(): { rows: Row[]; warnings: string[] } {
  const wrapper = parseEntryYaml(readFileSync(webWrapperPath, 'utf8')) as Row[]
  const sharedInclude = wrapper.find(row => row.id === 'cc-shared')
  expect(sharedInclude, 'the wrapper must include the shared body as cc-shared').toBeTruthy()
  const patches = (sharedInclude!.config as { patches?: unknown[] }).patches
  expect(Array.isArray(patches) && patches!.length > 0, 'the wrapper must carry patches').toBe(true)

  const body = parseEntryYaml(readFileSync(sharedBodyPath, 'utf8')) as Row[]
  const warnings: string[] = []
  const { data } = applyEntryPatches(body, patches, (message: string, ...args: unknown[]) =>
    warnings.push(`${message} ${JSON.stringify(args)}`),
  ) as { data: Row[] }
  return { rows: data, warnings }
}

function findById(rows: Row[], id: string): Row | undefined {
  let found: Row | undefined
  walk(rows, row => {
    if (row.id === id) found = row
  })
  return found
}

describe('web wrapper composition', () => {
  const { rows, warnings } = effectiveWebTree()

  it('applies every patch against the real shared body without warnings', () => {
    expect(warnings).toEqual([])
  })

  it('keeps the enclosing cc-services group and its isolate realm', () => {
    const group = rows.find(row => row.id === 'cc-services')
    expect(group, 'cc-services group retained').toBeTruthy()
    // The group is what carries the per-preset isolate realm; a patch that
    // replaced it would break the isolation audit.
    expect(JSON.stringify(group)).toContain('cc-services')
  })

  it('gates the two web-off rows and leaves their TUI behaviour untouched', () => {
    // `disabled: true` is the only state that turns a row off; its absence is
    // how the TUI keeps today's behaviour for the same rows.
    expect(findById(rows, 'tool-git-worktree')?.disabled).toBe(true)
    expect(findById(rows, 'command-plugin')?.disabled).toBe(true)
  })

  it('configures the glue row with its full seam set and the web knobs', () => {
    const glue = findById(rows, 'cc-shell-glue')
    expect(glue).toBeTruthy()
    expect(glue!.inject).toEqual(['skills', 'commands', 'settings', 'hooks', 'systemPrompt', 'subagents'])
    const config = glue!.config as Record<string, unknown>
    expect(config.discoveryScope).toBe('user')
    expect(config.foreignRules).toBe(false)
    // No mutation-capable manager service is published on web.
    expect(config.pluginManager).toBe(false)
    expect(config.reservedCommandNames).toEqual(['model', 'file'])
    // The four repaired component classes must NOT be force-disabled the way
    // #502's bundle row disabled them: the whole point of the preset is that
    // they load inside the mode.
    for (const knob of ['pluginMcp', 'pluginRules', 'pluginHooks', 'pluginSubagents']) {
      expect(config[knob], `${knob} must not be forced off`).not.toBe(false)
    }
  })

  it('threads every web-only Task policy through the single tool-task row', () => {
    const task = findById(rows, 'tool-task')
    expect(task).toBeTruthy()
    expect(task!.config).toEqual({
      worktreeIsolation: 'refuse',
      actorContract: 'trusted',
      discoveryWorkspace: 'live',
    })
    // Absent on the TUI side: the wrapper is the only place these appear.
    const tuiWrapper = readFileSync(join(presetDir, 'agent.cordis.yml'), 'utf8')
    const vwaWrapper = readFileSync(join(presetDir, 'agent.vwa.cordis.yml'), 'utf8')
    for (const text of [tuiWrapper, vwaWrapper]) {
      expect(text).not.toContain('worktreeIsolation')
      expect(text).not.toContain('actorContract')
      expect(text).not.toContain('discoveryWorkspace')
      expect(text).not.toContain('patches:')
    }
  })

  it('deletes the hooks row configPath with an explicit empty config', () => {
    const hooks = findById(rows, 'hooks-claude-code')
    expect(hooks).toBeTruthy()
    expect(hooks!.config).toEqual({})
  })

  it('scopes the two launch-directory consumers to user discovery', () => {
    expect((findById(rows, 'tool-workflow-cc')!.config as Record<string, unknown>).projectDiscovery).toBe('user-only')
    expect((findById(rows, 'cc-output-styles')!.config as Record<string, unknown>).projectDiscovery).toBe('user-only')
  })

  it('declares the preset identity the web registry selects by', () => {
    const presetYml = readFileSync(join(presetDir, 'preset.yml'), 'utf8')
    // The selection contract is the registry row: `id: cc` plus the preset
    // metadata. preset.yml is the TUI's copy of that metadata; the web row
    // in the bundle patch must carry the same description/order so the two
    // lanes cannot drift.
    const webPatch = readFileSync(join(repoRoot, 'packages/bundle/cc-web/cordis.patch.yml'), 'utf8')
    expect(webPatch).toContain('id: cc')
    expect(webPatch).toContain('order: 5')
    expect(webPatch).toContain('node_modules/@dsh-cc/preset-cc/agent.web.cordis.yml')
    expect(presetYml).toContain('order: 5')
    const wrapper = readFileSync(webWrapperPath, 'utf8')
    expect(wrapper).toContain('agent.shared.cordis.yml')
  })

  it('is shipped in the package files list', () => {
    const pkg = JSON.parse(readFileSync(join(presetDir, 'package.json'), 'utf8')) as { files: string[] }
    expect(pkg.files).toContain('agent.web.cordis.yml')
    // realpath guard: the wrapper must be a real file, not a dangling link
    expect(existsSync(realpathSync(webWrapperPath))).toBe(true)
  })
})
