import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseEntryYaml, stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'

const req = createRequire(import.meta.url)
const includePkg = req.resolve('@deepseek-ai/cordis-plugin-include/package.json')

const agentCordisPath = new URL('../agent.cordis.yml', import.meta.url).pathname
const sharedCordisPath = new URL('../agent.shared.cordis.yml', import.meta.url).pathname
const vwaCordisPath = new URL('../agent.vwa.cordis.yml', import.meta.url).pathname
const presetYmlPath = new URL('../preset.yml', import.meta.url).pathname
const pkgJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

// The shared row body (VWA split, docs/plans/2026-10-12-verifiable-workspace-agent.md
// §3.1): the vendored-from header, the baseline rows, and the cc rows all live
// here; agent.cordis.yml / agent.vwa.cordis.yml are thin wrappers adding only
// their persona row via an include. yamlText below is the shared file — the
// drift gate and the raw-text tripwires read its segments.
const yamlText = readFileSync(sharedCordisPath, 'utf8')

/**
 * Expand the include closure of a preset composition file into ONE row list:
 * include rows (name '@deepseek-ai/cordis-plugin-include') are replaced by the
 * rows of the referenced file, whose `config.path` resolves relative to the
 * INCLUDING file's directory (co-located files use `./`). Nested includes
 * recurse, cycle-guarded; only explicitly referenced files are read.
 */
function expandIncludes(file: string, seen = new Set<string>()): any[] {
  const real = realpathSync(file)
  if (seen.has(real)) throw new Error(`include cycle at ${file}`)
  seen.add(real)
  const rows = parseEntryYaml(readFileSync(file, 'utf8')) as any[]
  const out: any[] = []
  for (const row of rows) {
    if (row.name === '@deepseek-ai/cordis-plugin-include' && typeof row.config?.path === 'string') {
      out.push(...expandIncludes(join(dirname(file), row.config.path), seen))
    } else {
      out.push(row)
    }
  }
  return out
}

// The cc surface, unchanged: wrapper rows (persona) plus the shared closure.
const doc = expandIncludes(agentCordisPath)

/**
 * Every row id in one expanded closure, including group-nested rows (a group
 * row's nested entries live in its `config` array).
 */
function flattenIds(rows: any[]): string[] {
  return rows.flatMap((row) => [
    row.id,
    ...(Array.isArray(row.config) ? flattenIds(row.config as any[]) : []),
  ])
}

const BASE_IDS = [
  'persona', 'agent-instructions', 'tool-bash', 'tool-pwsh', 'tool-fs',
  'tool-fs-search', 'tool-jobs', 'skill-filesystem', 'tool-skill', 'tool-goal',
  'planning', 'compaction', 'delegation', 'tool-ask-user', 'tool-todo', 'tool-web',
]

// The standard-preset anchor for the drift gate, re-pointed for harness
// 0.1.7-rc.2 (G15): the old `apps/cli/config/agent-presets/standard/` tree is
// deleted. The live upstream composition is now the web-app bundle's
// declaration row: `packages/bundle/web-app/presets/standard.patch.yml` — a
// patch (an `insert` list) holding one `@deepseek-ai/dsh-agent-preset` row
// whose `config.plugins` IS the standard entry list. We align with whichever
// upstream is CURRENTLY linked/installed rather than pinning a version, so
// the gate tracks the real upstream. A missing anchor is a hard failure: the
// old silent skip disabled the safety check it existed for.
interface AnchorPreset {
  /** Absolute path to the upstream `standard.patch.yml` declaration. */
  file: string
  /** Human-readable origin, used in gate failure messages. */
  source: string
}

// tier-1: the linked upstream checkout. `@deepseek-ai/cordis-plugin-include` is
// symlinked (via node_modules) into the deepseek-harness repo's vendor/include/,
// so walking up from its package.json — never a relative path, which breaks in
// a worktree layout — finds the standard preset declaration in that checkout.
function resolveLinkedAnchor(): AnchorPreset | undefined {
  try {
    const real = realpathSync(includePkg)
    let cur = dirname(real)
    for (let i = 0; i < 4; i++) {
      const cand = join(cur, 'packages', 'bundle', 'web-app', 'presets', 'standard.patch.yml')
      if (existsSync(cand)) {
        return { file: cand, source: `linked upstream checkout (${cur})` }
      }
      cur = dirname(cur)
    }
  } catch {
    // no linked checkout; fall through to tier-2
  }
  return undefined
}

// tier-2: an installed deployment at or above the vendored floor. Newest-mtime
// first across `~/.npm/_npx` npx-install dirs and the `~/.dsh/profiles` install.
// The web-app bundle ships its preset declarations (`presets/*.patch.yml`).
function resolveInstalledAnchor(): AnchorPreset | undefined {
  const floor = parseVendoredFloor(yamlText)
  const candidates: string[] = []
  const npxRoot = join(process.env.HOME ?? '', '.npm', '_npx')
  for (const entry of safeReaddir(npxRoot)) {
    const p = join(npxRoot, entry, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
    if (existsSync(p)) candidates.push(p)
  }
  const profilePkg = join(
    process.env.DSH_HOME ?? join(process.env.HOME ?? '', '.dsh'),
    'profiles', 'node_modules', '@deepseek-ai', 'dsh', 'package.json',
  )
  if (existsSync(profilePkg)) candidates.push(profilePkg)

  candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  for (const p of candidates) {
    try {
      const version = JSON.parse(readFileSync(p, 'utf8')).version
      if (cmpVersion(version, floor) >= 0) {
        // A qualifying install whose layout lacks the declaration (or a future
        // rename) must fall through to the next candidate, not turn the
        // should-skip case into a readFileSync failure inside the test.
        const file = join(dirname(p), '..', 'dsh-web-app', 'presets', 'standard.patch.yml')
        if (!existsSync(file)) continue
        return {
          file,
          source: `deployment install (${p})`,
        }
      }
    } catch {
      // unreadable/invalid package.json; skip
    }
  }
  return undefined
}

/** Resolve the vendored floor from the header's `vendored from @deepseek-ai/dsh@X.Y.Z-rc.N`. */
function parseVendoredFloor(text: string): string | undefined {
  const m = text.match(/vendored from @deepseek-ai\/dsh@([\w.\-]+)/)
  return m ? m[1] : undefined
}

/** Compare semver `X.Y.Z-rc.N` as numeric tuples; malformed versions never match. */
function cmpVersion(a: string | undefined, b: string | undefined): number {
  const pa = parseVer(a)
  const pb = parseVer(b)
  if (!pa || !pb) return -1
  for (let i = 0; i < pa.length; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

const VER_RE = /^(\d+)\.(\d+)\.(\d+)-rc\.(\d+)$/
function parseVer(v: string | undefined): number[] | undefined {
  if (!v) return undefined
  const m = v.match(VER_RE)
  if (!m) return undefined
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir).filter((e) => statSync(join(dir, e)).isDirectory())
  } catch {
    return []
  }
}

const anchor = resolveLinkedAnchor() ?? resolveInstalledAnchor()
if (!anchor) {
  // Hard failure, not a skip: with the anchor gone the gate protects nothing
  // and a silent skip would let baseline drift ship unnoticed (G15).
  throw new Error(
    '[composition] drift gate: no upstream standard-preset anchor found '
      + '(tier-1 linked checkout packages/bundle/web-app/presets/standard.patch.yml, '
      + 'tier-2 installed dsh-web-app); cannot verify the cc baseline',
  )
}

/** Repo packages by name, for gates that must read a manifest they do not own. */
let repoPackages: Map<string, any> | undefined

/**
 * Read a repo package's manifest by name (cached).
 * @param name - package name.
 * @returns the parsed manifest.
 */
function repoPackage(name: string): any {
  if (repoPackages === undefined) {
    repoPackages = new Map()
    const repoRoot = join(dirname(agentCordisPath), '..', '..', '..')
    for (const group of readdirSync(join(repoRoot, 'packages'))) {
      const groupDir = join(repoRoot, 'packages', group)
      if (!statSync(groupDir).isDirectory()) continue
      for (const pkg of readdirSync(groupDir)) {
        const manifestPath = join(groupDir, pkg, 'package.json')
        if (!existsSync(manifestPath)) continue
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        repoPackages.set(manifest.name, { ...manifest, __dir: join(groupDir, pkg) })
      }
    }
  }
  const manifest = repoPackages.get(name)
  if (manifest === undefined) throw new Error(`no repo package named ${name}`)
  return manifest
}

/**
 * Row specifiers may carry a subpath (`@dsh-cc/prompt-extras/serena-first`), a
 * form `package.json` dependencies cannot hold — only the package part is a
 * legal dependency key. These two gates therefore compare the PACKAGE part, and
 * separately prove the subpath is really exported so the row cannot name an
 * entry point the package never published.
 */
function splitSpecifier(specifier: string): { pkg: string, subpath: string | undefined } {
  const parts = specifier.split('/')
  const pkg = parts.slice(0, 2).join('/')
  const rest = parts.slice(2).join('/')
  return { pkg, subpath: rest.length > 0 ? `./${rest}` : undefined }
}

describe('agent.cordis.yml composition', () => {
  it('parses with the entryListSchema and carries string ids/names', () => {
    expect(Array.isArray(doc)).toBe(true)
    expect(doc.length).toBeGreaterThan(0)
    for (const row of doc) {
      expect(typeof row.id).toBe('string')
      expect(typeof row.name).toBe('string')
    }
    for (const row of doc) {
      if (row.name === 'cordis:group') {
        expect(row.group).toBe(true)
        expect(Array.isArray(row.config)).toBe(true)
      }
    }
  })

  it('has no duplicate top-level ids and keeps the 16 baseline rows', () => {
    const ids = doc.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const baseId of BASE_IDS) {
      expect(ids).toContain(baseId)
    }
  })

  it('ships a well-formed starter price table for command-cost', () => {
    const row = doc.find((r) => r.id === 'command-cost')!
    const table = (row.config as { modelTable: any[] }).modelTable
    expect(Array.isArray(table)).toBe(true)
    expect(table.length).toBeGreaterThan(0)
    const models = new Set<string>()
    for (const entry of table) {
      expect(typeof entry.model).toBe('string')
      expect(entry.model.length).toBeGreaterThan(0)
      expect(entry.model).not.toBe('*')
      expect(entry.provider).toBeUndefined()
      for (const key of ['inputPerMTok', 'outputPerMTok', 'cacheReadPerMTok', 'cacheWritePerMTok']) {
        expect(typeof entry[key]).toBe('number')
        expect(entry[key]).toBeGreaterThanOrEqual(0)
      }
      // First exact match wins, so a duplicate model id would silently shadow
      // one of the columns.
      expect(models.has(entry.model)).toBe(false)
      models.add(entry.model)
    }
  })

  it('mounts cache-health as a plain command row with no preset config', () => {
    const row = doc.find((r) => r.id === 'cache-health')!
    expect(row.name).toBe('@dsh-cc/cache-health')
    // The plugin's default config (enabled: true) is all the preset needs; any
    // tuning belongs to deployments, not the preset row.
    expect(row.config).toBeUndefined()
  })

  it('mounts the skill-recommender row top level beside tool-skill (dark, no isolate key)', () => {
    // S1-06 skill recommendation (design
    // docs/plans/2026-11-02-systemone-06-skill-recommendation.md): the plugin
    // registers only a tool plus the `cc-skill-recommendation` settings
    // namespace — no Service — so it takes no isolate key and must NOT sit
    // inside the isolate cc-services group. It is a DARK mount: `mode` defaults
    // to `off`, so the row adds the tool while every call answers the off result
    // and no runner runs; `shadow`/`active` stay a deployment settings change.
    const ids = flattenIds(expandIncludes(sharedCordisPath))
    const row = doc.find((r) => r.id === 'skill-recommender')!
    expect(row.name).toBe('@dsh-cc/skill-recommender')
    expect(row.config).toBeUndefined()
    expect(row.disabled).toBeUndefined()
    // Tool ordering: `recommend_skill` is deliberately NOT in the frozen
    // cc-tool-order fixture — an unlisted tool renders in the
    // `<unlisted-tools>` rest bucket of tests/tool-order-catalog.spec.ts, which
    // keeps that fixture pinned to the always-registered pre-existing catalog.
    const group = doc.find((r) => r.id === 'cc-services')!
    expect((group.config as any[]).map((r) => r.id)).not.toContain('skill-recommender')
    expect(Object.keys(group.isolate as Record<string, unknown>)).not.toContain('skillRecommender')
    // Sits in the skills cluster: straight after tool-skill, before tool-goal.
    expect(ids.indexOf('skill-recommender')).toBe(ids.indexOf('tool-skill') + 1)
    // The vwa wrapper includes the shared body, so the row reaches BOTH closures.
    expect(expandIncludes(vwaCordisPath).map((r) => r.id)).toContain('skill-recommender')
  })

  it('mounts the input-ledger row top level beside cache-health (no isolate key, no group realm)', () => {
    // The input ledger (design
    // docs/plans/2026-11-12-per-step-input-ledger.md §"Package") publishes no
    // Service — plain plugin, progress-rebuild precedent — so it needs no
    // isolate key and must NOT sit inside the isolate cc-services group: a
    // grouped mount would inherit a realm it never uses.
    const row = doc.find((r) => r.id === 'input-ledger')!
    expect(row.name).toBe('@dsh-cc/input-ledger')
    expect(row.config).toBeUndefined()
    expect(row.disabled).toBeUndefined()
    const group = doc.find((r) => r.id === 'cc-services')!
    expect((group.config as any[]).map((r) => r.id)).not.toContain('input-ledger')
    expect(Object.keys(group.isolate as Record<string, unknown>)).not.toContain('inputLedger')
    // The vwa wrapper includes the shared body, so the row composes into BOTH
    // preset closures — and the reference-counted root mount (src/mount.ts)
    // keeps the double include at ONE listener set (unit-pinned in
    // packages/observability/input-ledger/tests/mount.spec.ts).
    expect(expandIncludes(vwaCordisPath).map((r) => r.id)).toContain('input-ledger')
    // ORDER TRIPWIRE: top level in the observability neighbourhood, the row
    // immediately before the slash-command rows and therefore immediately
    // above cache-health — the two llm/stream wire-view observers stay
    // physically adjacent so their composition is reviewable together.
    const ids = doc.map((r) => r.id)
    expect(ids.indexOf('input-ledger')).toBe(ids.indexOf('cache-health') - 1)
    const rowIdx = yamlText.indexOf('- id: input-ledger')
    expect(rowIdx).toBeGreaterThan(yamlText.indexOf('- id: tool-structured-output'))
    expect(rowIdx).toBeLessThan(yamlText.indexOf('- id: cache-health'))
  })

  it('mounts the input-budget governor after every preset-mounted prepend pre-step rewriter', () => {
    // The governor (design
    // docs/plans/2026-11-12-per-step-input-budget-governor.md §"Package & seam")
    // publishes no Service — plain plugin, progress-rebuild precedent — so it
    // needs no isolate key.
    const group = doc.find((r) => r.id === 'cc-services')!
    const row = (group.config as any[]).find((r) => r.id === 'input-budget')!
    expect(row.name).toBe('@dsh-cc/input-budget')
    expect(row.config).toBeUndefined()
    expect(row.disabled).toBeUndefined()
    expect(Object.keys(group.isolate as Record<string, unknown>)).not.toContain('inputBudget')
    const configIds = (group.config as any[]).map((r) => r.id)
    const topIds = doc.map((r) => r.id)
    // It lives INSIDE the group, in the pre-step rewriter neighbourhood the row
    // it must wrap (context-crusher / turn-rules) and the producers it guards
    // (memory, compaction-micro, advisor-watchdog, progress-rebuild) occupy.
    expect(configIds).toContain('input-budget')
    expect(topIds).not.toContain('input-budget')
    expect(configIds.indexOf('input-budget')).toBeGreaterThan(configIds.indexOf('context-crusher'))
    // ORDER TRIPWIRE: prepend unshifts, so the LATER-registered prepended
    // listener is OUTERMOST. The only preset-mounted prepended `agent/pre-step`
    // REWRITERS are the subagent strip-instructions + settled-notice suppression
    // pair registered by the `tool-task` row, so the governor row must sort AFTER
    // it to arbitrate the batch the model actually receives. Everything else is
    // plain (hooks-claude-code's pre-step bridge, the cc-shell-glue mcp-ready
    // notice, progress-rebuild's splice) and therefore always inside.
    expect(configIds.indexOf('input-budget')).toBeGreaterThan(configIds.indexOf('tool-task'))
    expect(configIds.indexOf('input-budget')).toBe(configIds.indexOf('tool-task') + 1)
    // The vwa wrapper includes the shared body, so the row composes into BOTH
    // preset closures; each tree gates its own agents with its own per-session
    // clocks and defer backlogs.
    expect(flattenIds(expandIncludes(vwaCordisPath))).toContain('input-budget')
    // Raw-text tripwire: the row sits immediately after tool-task, and every
    // pre-step rewriter it must wrap precedes it. PLAIN producers (memory
    // recall, turn-rules, progress-rebuild, the hook bridge, the mcp-ready
    // notice) are inside the gate by construction whatever their row order, so
    // their position is deliberately not pinned here.
    const governorIdx = yamlText.indexOf('- id: input-budget')
    expect(governorIdx).toBeGreaterThan(yamlText.indexOf('- id: tool-task'))
    expect(governorIdx).toBeLessThan(yamlText.indexOf('- id: command-agents'))
    for (const rewriter of ['context-crusher', 'compaction-micro', 'retry-attendant']) {
      expect(governorIdx, rewriter).toBeGreaterThan(yamlText.indexOf(`- id: ${rewriter}`))
    }
  })

  it('mounts the preset-scoped tool-schedule row right after tool-jobs', () => {
    // Harness 0.2.1-rc.5 moved the reminder tools out of the host-plane
    // `@deepseek-ai/dsh-schedule` service into this preset-scoped package, so
    // the row is the ONLY thing that gives cc agents schedule_create/list/
    // update/delete. Position matches the upstream standard preset (directly
    // after tool-jobs, before the skills rows) and carries no config and no
    // `toolFilter.deny`: a delegated child is refused at execute time
    // (`subagent_session`), never by a mounting-level deny list.
    const ids = doc.map((r) => r.id)
    const row = doc.find((r) => r.id === 'tool-schedule')!
    expect(row.name).toBe('@deepseek-ai/dsh-tool-schedule')
    expect(row.disabled).toBeUndefined()
    expect(row.config).toBeUndefined()
    expect(row.toolFilter).toBeUndefined()
    expect(ids.indexOf('tool-schedule')).toBe(ids.indexOf('tool-jobs') + 1)
  })

  it('isolates exactly the ten cc-services services, hosting the commands and the ccModelRoutes consumers', () => {
    const group = doc.find((r) => r.id === 'cc-services')!
    expect(group.name).toBe('cordis:group')
    // Tripwire: the `tool-search` row must NOT live in any preset body. A
    // preset-row provide of a non-isolated name trips the preset
    // leakedServices gate ("Preset services require isolate realms:
    // toolSearch", the smoke:profile-boot failure that followed the isolate
    // removal). The row lives in the cc-tui patch layer instead.
    expect(yamlText).not.toContain('- id: tool-search')
    // `toolSearch` and `mcpConnections` are deliberately absent: both are
    // runtime-scoped singletons published from the root fiber by the cc-shell
    // glue (mcpSingleton.ts), shared by every preset tree in the runtime.
    expect(group.isolate).toEqual({
      microcompactor: true,
      ccModelRoutes: true,
      resumePinStore: true,
      hookBridgeStatus: true,
      mcp: true,
      hooks: true,
      rules: true,
      contextCrusher: true,
      ccActorContractGate: true,
      systemoneDecisions: true,
    })
    const configIds = (group.config as any[]).map((r) => r.id)
    const topIds = doc.map((r) => r.id)
    // The decision-usage row (design
    // docs/plans/2026-11-02-systemone-02-decision-runtime-metering.md S1-02)
    // publishes the `systemoneDecisions` service, so it sits INSIDE the group
    // with its own isolate key (ccActorContractGate rule: an un-isolated
    // preset-row provide trips the mount guard). It carries no config — every
    // quota/capability bound is trusted-settings — and mounting enables no
    // business, so it must never gain a row that turns a feature on. ORDER:
    // a provider, so it must precede every consumer (memory / moa families in
    // the later S1-03..S1-12 slices); it is placed right after cc-model-routes,
    // whose alias map it resolves capability routes through.
    expect(configIds).toContain('decision-usage')
    expect(topIds).not.toContain('decision-usage')
    const decisionUsage = (group.config as any[]).find((r) => r.id === 'decision-usage')!
    expect(decisionUsage.name).toBe('@dsh-cc/decision-usage')
    expect(decisionUsage.config).toBeUndefined()
    expect(configIds.indexOf('decision-usage')).toBe(configIds.indexOf('cc-model-routes') + 1)
    expect(configIds.indexOf('decision-usage')).toBeLessThan(configIds.indexOf('memory'))
    expect(configIds.indexOf('decision-usage')).toBeLessThan(configIds.indexOf('moa'))
    // The handoff-store row (plan docs/plans/2026-09-10-subagent-handoff-store.md)
    // publishes no Service and sits inside the group, last among the tool rows
    // (after tool-web-fetch), with NO new isolate key (plain plugin, memory pattern).
    expect(configIds).toContain('handoff-store')
    expect(topIds).not.toContain('handoff-store')
    expect(configIds.indexOf('handoff-store')).toBeGreaterThan(configIds.indexOf('tool-web-fetch'))
    // The post-edit-verify row (plan docs/plans/2026-09-20-post-edit-auto-verify.md)
    // publishes no Service (plain plugin) and sits inside the group right after
    // tool-use-summary, with NO new isolate key; its post-execute listener is
    // registered WITHOUT prepend so context-crusher stays outermost.
    expect(configIds).toContain('post-edit-verify')
    expect(topIds).not.toContain('post-edit-verify')
    expect(configIds.indexOf('post-edit-verify')).toBeGreaterThan(configIds.indexOf('tool-use-summary'))
    // The turn-rules row (plan docs/plans/2026-09-23-turn-rules.md) publishes
    // no Service (plain plugin) and sits inside the group after
    // post-edit-verify (which now hosts the merged edit-recovery-hint
    // feature), with NO new isolate key. ORDER TRIPWIRE: it must
    // sort after the context-crusher row — CCR outermost, turn-rules composed
    // after it, so tool-result matching sees the post-crush text.
    expect(configIds).toContain('turn-rules')
    expect(topIds).not.toContain('turn-rules')
    expect(configIds.indexOf('turn-rules')).toBeGreaterThan(configIds.indexOf('context-crusher'))
    // The advisor-watchdog row (plan docs/plans/2026-09-23-advisor-watchdog.md)
    // publishes no Service (plain plugin) and sits inside the group at the
    // cc-services tail, after prompt-suggest, with NO new isolate key.
    // ORDER TRIPWIRE: it must sort after the turn-rules row — turn-rules'
    // prompt matcher must see the un-advised prompt.
    expect(configIds).toContain('advisor-watchdog')
    expect(topIds).not.toContain('advisor-watchdog')
    expect(configIds.indexOf('advisor-watchdog')).toBeGreaterThan(configIds.indexOf('turn-rules'))
    // The completion-gate row (plan docs/plans/2026-10-09-runtime-verified-completion.md)
    // publishes no Service (plain plugin) and sits inside the group at the
    // cc-services tail, after advisor-watchdog, with NO new isolate key.
    // DEFAULT ON since 2026-11-11 (cc-completion-gate.enabled=true).
    expect(configIds).toContain('completion-gate')
    expect(topIds).not.toContain('completion-gate')
    expect(configIds.indexOf('completion-gate')).toBeGreaterThan(configIds.indexOf('advisor-watchdog'))
    // The completion-gate row (plan docs/plans/2026-10-09-runtime-verified-completion.md)
    // publishes no Service (plain plugin) and sits inside the group at the
    // cc-services tail, after advisor-watchdog, with NO new isolate key.
    // DEFAULT ON since 2026-11-11 (cc-completion-gate.enabled=true).
    expect(configIds).toContain('completion-gate')
    expect(topIds).not.toContain('completion-gate')
    expect(configIds.indexOf('completion-gate')).toBeGreaterThan(configIds.indexOf('advisor-watchdog'))
    // The retry-attendant row (plan docs/plans/2026-10-09-verify-before-retry.md)
    // publishes no Service (plain plugin, advisor-watchdog pattern) and sits
    // inside the group between context-crusher and hooks-claude-code, with NO
    // new isolate key. ORDER TRIPWIRE: its pre-execute listener is registered
    // with prepend:true and cordis prepend unshifts (later-registered prepend
    // listener = OUTERMOST), so it must sort BEFORE the hooks-claude-code row —
    // hooks' later prepend lands outside retry-attendant so a user PreToolUse
    // hook allow/ask can override the attendant's ask.
    expect(configIds).toContain('retry-attendant')
    expect(topIds).not.toContain('retry-attendant')
    expect(configIds.indexOf('retry-attendant')).toBeGreaterThan(configIds.indexOf('context-crusher'))
    expect(configIds.indexOf('retry-attendant')).toBeLessThan(configIds.indexOf('hooks-claude-code'))
    // The progress-rebuild row (design
    // docs/plans/2026-10-09-structured-progress-and-post-compact-rebuild.md)
    // publishes no Service (plain plugin) and sits inside the group at the
    // cc-services tail, after advisor-watchdog, with NO new isolate key.
    expect(configIds).toContain('progress-rebuild')
    expect(topIds).not.toContain('progress-rebuild')
    expect(configIds.indexOf('progress-rebuild')).toBeGreaterThan(configIds.indexOf('advisor-watchdog'))
    // The skill-usage row (plan docs/plans/2026-10-09-skill-lifecycle-usage-gates.md §3.1)
    // publishes no Service (plain plugin) and sits inside the group at the
    // cc-services tail, after progress-rebuild, with NO new isolate key.
    // ORDER TRIPWIRE: tail placement keeps the emit-seam composition
    // reviewable (the row only observes `tools/result`/`session/event`).
    expect(configIds).toContain('skill-usage')
    expect(topIds).not.toContain('skill-usage')
    expect(configIds.indexOf('skill-usage')).toBeGreaterThan(configIds.indexOf('advisor-watchdog'))
    // The moa row (plan docs/plans/2026-10-09-moa-tiered-cascade-routing.md)
    // publishes no Service (plain plugin, turn-rules/advisor-watchdog
    // pattern) and sits inside the group after skill-usage, with NO new
    // isolate key. ORDER TRIPWIRE: last of the interaction overlays — no
    // functional coupling with advisor-watchdog/completion-gate, but the row
    // order keeps the composition reviewable and puts moa's status rows
    // after advisor verdicts in the same turn-stopping window.
    expect(configIds).toContain('moa')
    expect(topIds).not.toContain('moa')
    expect(configIds.indexOf('moa')).toBeGreaterThan(configIds.indexOf('skill-usage'))
    // The lsp-on-write row (plan docs/plans/2026-09-23-lsp-diagnostics-on-write.md)
    // publishes no Service (plain plugin) and sits inside the group directly
    // after post-edit-verify (merged edit-recovery-hint host), with NO new
    // isolate key. Its post-execute
    // listener is registered WITHOUT prepend so it composes inside the
    // context-crusher's outermost listener (same family as post-edit-verify).
    expect(configIds).toContain('lsp-on-write')
    expect(topIds).not.toContain('lsp-on-write')
    expect(configIds.indexOf('lsp-on-write')).toBe(configIds.indexOf('post-edit-verify') + 1)
    expect(configIds).toContain('command-plugin')
    expect(configIds).toContain('command-mcp')
    // The serena-first steering row consumes the shared, root-published
    // `mcpConnections` registry and must sit inside the group, right after
    // command-mcp (plan docs/plans/2026-09-04-serena-first-prompt-sections.md).
    expect(configIds).toContain('serena-first')
    expect(topIds).not.toContain('serena-first')
    expect(configIds.indexOf('serena-first')).toBeGreaterThan(configIds.indexOf('command-mcp'))
    // The resume-pins plugin row publishes the `resumePinStore` service and
    // must sit inside the group, between cc-model-routes and tool-task (§4.10).
    expect(configIds.indexOf('cc-resume-pins')).toBeGreaterThan(configIds.indexOf('cc-model-routes'))
    expect(configIds.indexOf('cc-resume-pins')).toBeLessThan(configIds.indexOf('tool-task'))
    // The three commands live inside the group, not duplicated at top level.
    expect(topIds).not.toContain('command-plugin')
    expect(topIds).not.toContain('command-mcp')
    expect(configIds).toContain('command-doctor')
    expect(topIds).not.toContain('command-doctor')
    // memory + hooks-claude-code consume ctx.get('ccModelRoutes') and must
    // share the group realm; memory-consolidation stays outside (inherit).
    expect(configIds).toContain('memory')
    expect(configIds).toContain('hooks-claude-code')
    expect(configIds).toContain('tool-web-fetch')
    expect(topIds).not.toContain('memory')
    expect(topIds).not.toContain('hooks-claude-code')
    expect(topIds).not.toContain('tool-web-fetch')
    expect(topIds).toContain('memory-consolidation')

    // The config-snapshot row (plan docs/plans/2026-10-09-session-config-snapshot-event.md)
    // publishes no Service (plain plugin, handoff-store pattern) and sits
    // inside the group at the cc-services tail, after advisor-watchdog, with
    // NO new isolate key.
    expect(configIds).toContain('config-snapshot')
    expect(topIds).not.toContain('config-snapshot')
    expect(configIds.indexOf('config-snapshot')).toBeGreaterThan(configIds.indexOf('advisor-watchdog'))

    // tool-web row: fetch is disabled here — web_fetch comes from the
    // cc-services tool-web-fetch row instead.
    const toolWeb = doc.find((r) => r.id === 'tool-web')!
    expect(toolWeb.config).toMatchObject({ fetch: false })
  })

  it('mounts the moa-provider row inside cc-services with the llm/settings/ccModelRoutes inject', () => {
    // Moa provider-form slice S2 (design
    // docs/plans/2026-12-22-moa-provider-form.md §4.1/§4.12): the provider
    // route is a SEPARATE row from the admission-mode `moa` row (it mounts
    // the `@dsh-cc/moa/provider` subpath: the token registration plugin, not
    // a second apply of the admission wiring). It publishes no Service
    // (plain plugin) and sits inside the cc-services group so its
    // `ccModelRoutes` inject resolves in the group's isolate realm; `llm`
    // and `settings` are host-plane. The inject list holds the fiber until
    // those services settle — registration ownership + re-election needs
    // them present at apply (provider/registration.ts).
    const group = doc.find((r) => r.id === 'cc-services')!
    const configIds = (group.config as any[]).map((r) => r.id)
    const topIds = doc.map((r) => r.id)
    expect(configIds).toContain('moa-provider')
    expect(topIds).not.toContain('moa-provider')
    const row = (group.config as any[]).find((r) => r.id === 'moa-provider')!
    expect(row.name).toBe('@dsh-cc/moa/provider')
    expect(row.inject).toEqual(['llm', 'settings', 'ccModelRoutes'])
    expect(row.config).toBeUndefined()
    expect(row.disabled).toBeUndefined()
    // No new isolate key (plain plugin — nothing provided).
    expect(Object.keys(group.isolate as Record<string, unknown>)).not.toContain('moaProvider')
    // ORDER: immediately after the admission `moa` row at the group tail.
    expect(configIds.indexOf('moa-provider')).toBe(configIds.indexOf('moa') + 1)
    // The vwa wrapper includes the shared body, so the row reaches BOTH closures.
    expect(flattenIds(expandIncludes(vwaCordisPath))).toContain('moa-provider')
    // Raw-text tripwire: the row body carries the inject list (column-indented
    // inside the cc-services group, never a top-level entry).
    expect(yamlText).toContain("- id: moa-provider\n      name: '@dsh-cc/moa/provider'\n      inject: [llm, settings, ccModelRoutes]")
    expect(yamlText.indexOf('\n- id: moa-provider')).toBe(-1)
  })

  it('mounts the cost-gate row inside the compaction group and isolates it there', () => {
    // The gate reads the compaction engine through the guarded `ctx.compaction`
    // accessor, and a scoped get() cannot cross an isolate boundary — a
    // sibling-realm mount (the old cc-services placement) yields a permanently
    // inert gate. The row MUST share the compaction realm, same rule as
    // toolResultPrune (plan docs/plans/2026-09-20-cost-gated-plan-step-compaction.md,
    // mechanism correction 2026-11).
    const group = doc.find((r) => r.id === 'compaction')!
    expect(group.name).toBe('cordis:group')
    expect(group.isolate).toEqual({
      compaction: true,
      toolResultPruner: true,
      compactionCostGate: true,
    })
    // Parsed-yml membership pin (not just raw text): the row must sit inside
    // the compaction group's config, immediately after compaction-basic.
    const compactionConfigIds = (group.config as any[]).map((r) => r.id)
    expect(compactionConfigIds).toContain('compaction-cost-gate')
    expect(compactionConfigIds.indexOf('compaction-cost-gate')).toBeGreaterThan(
      compactionConfigIds.indexOf('compaction-basic'),
    )
    // Raw-text tripwire mirroring the group-membership order checks above:
    // the `- id: compaction-cost-gate` row must sit inside the compaction
    // group's config — after compaction-basic (engine+gate adjacency) and
    // before the next group (cc-services).
    const compactionGroupIdx = yamlText.indexOf('- id: compaction\n')
    expect(compactionGroupIdx).toBeGreaterThan(-1)
    const compactionBasicIdx = yamlText.indexOf('- id: compaction-basic')
    const gateIdx = yamlText.indexOf('- id: compaction-cost-gate')
    expect(gateIdx).toBeGreaterThan(compactionBasicIdx)
    expect(gateIdx).toBeGreaterThan(compactionGroupIdx)
    expect(gateIdx).toBeLessThan(yamlText.indexOf('- id: cc-services'))
  })

  it('mounts the compaction-pinning row OUTSIDE the compaction realm', () => {
    // Governed-message pinning (design
    // docs/plans/2026-11-12-compaction-governed-pinning.md): a NON-isolate
    // plain plugin. It publishes no Service and resolves nothing from the
    // compaction realm — it only observes `session/event` and appends at the
    // pre-step drain — so it must NOT sit inside the `compaction` group; the
    // realm above exists for the rows that read compaction/toolResultPruner
    // through a scoped get().
    const group = doc.find((r) => r.id === 'compaction')!
    const compactionConfigIds = (group.config as any[]).map((r) => r.id)
    expect(compactionConfigIds).not.toContain('compaction-pinning')
    const topIds = doc.map((r) => r.id)
    expect(topIds).toContain('compaction-pinning')
    const row = doc.find((r) => r.id === 'compaction-pinning')!
    expect(row.name).toBe('@dsh-cc/compaction-pinning')
    // Plain plugin: no isolate key, no group, no config of its own (every
    // knob is the user-layer `cc-compaction-pinning` settings namespace).
    expect(row.isolate).toBeUndefined()
    expect(row.group).toBeUndefined()
    expect(row.config).toBeUndefined()
    // ORDER: immediately after the compaction group — the row is the restore
    // half of what compaction removes, so it lives in that neighbourhood.
    expect(topIds.indexOf('compaction-pinning')).toBe(topIds.indexOf('compaction') + 1)
    // Raw-text tripwire: a TOP-LEVEL entry (column 0), so a future re-indent
    // cannot silently fold it into the group's config list.
    expect(yamlText.indexOf('\n- id: compaction-pinning\n')).toBeGreaterThan(
      yamlText.indexOf('- id: compaction\n'),
    )
    expect(yamlText.indexOf('\n- id: compaction-pinning\n')).toBeLessThan(
      yamlText.indexOf('# ── delegation and workflows'),
    )
  })

  it('swaps the harness tool-workflow row for @dsh-cc/tool-workflow in the delegation group', () => {
    // (plan docs/plans/2026-09-22-workflow-cc-parity-core.md §3.1) Both tools
    // register the `workflow` tool name and the harness tools registry throws
    // "already registered" on duplicates, so the harness adapter row is
    // disabled and our @dsh-cc/tool-workflow row mounts in its place, between
    // the disabled harness row and tool-ralph. The tool publishes the
    // ccWorkflowRunRegistry preset service, so the group's isolate map must
    // carry it alongside workflowEngine (smoke:profile-boot refuses a preset
    // service outside an isolate realm — verified first-hand on this swap).
    const group = doc.find((r) => r.id === 'delegation')!
    expect(group.isolate).toEqual({ workflowEngine: true, ccWorkflowRunRegistry: true })
    const configIds = (group.config as any[]).map((r) => r.id)
    const harness = group.config.find((r: any) => r.id === 'tool-workflow')!
    expect(harness.name).toBe('@deepseek-ai/dsh-tool-workflow')
    expect(harness.disabled).toBe(true)
    const ours = group.config.find((r: any) => r.id === 'tool-workflow-cc')!
    expect(ours.name).toBe('@dsh-cc/tool-workflow')
    expect(ours.disabled).toBeUndefined()
    expect(configIds.indexOf('tool-workflow-cc'))
      .toBeGreaterThan(configIds.indexOf('tool-workflow'))
    expect(configIds.indexOf('tool-workflow-cc'))
      .toBeLessThan(configIds.indexOf('tool-ralph'))
    // The journal provider row mounts before the engine row; the engine's
    // provider flips from `spawn` to the wrapping journal provider (resume
    // slice: frozen-until-first-miss same-session replay). 0.1.7-rc.2: the
    // worker-thread engine package was deleted upstream; the preset row is
    // the sandboxed PTC engine (workflow-ptc).
    const journal = group.config.find((r: any) => r.id === 'subagent-workflow-journal')!
    expect(journal.name).toBe('@dsh-cc/workflow-journal')
    expect(journal.disabled).toBeUndefined()
    expect(configIds.indexOf('subagent-workflow-journal'))
      .toBeLessThan(configIds.indexOf('workflow-ptc'))
    const engine = group.config.find((r: any) => r.id === 'workflow-ptc')!
    expect(engine.name).toBe('@deepseek-ai/dsh-workflow-ptc')
    expect(engine.config).toMatchObject({ provider: 'cc-workflow-journal' })
  })

  it('declares every @dsh-cc row name as a dependency (top level and group-nested, cc AND vwa closures)', () => {
    const deps = Object.keys(pkgJson.dependencies ?? {})
    const rows: any[] = []
    for (const row of [...doc, ...expandIncludes(vwaCordisPath)]) {
      if (row.name === 'cordis:group' && Array.isArray(row.config)) {
        rows.push(...row.config)
      } else {
        rows.push(row)
      }
    }
    const dshCcRows = rows.filter((r) => r.name && r.name.startsWith('@dsh-cc/'))
    for (const row of dshCcRows) {
      const { pkg, subpath } = splitSpecifier(row.name)
      expect(deps, `${row.id} -> ${row.name}`).toContain(pkg)
      if (subpath !== undefined) {
        // A subpath row resolves only if the package actually exports it.
        expect(
          Object.keys(repoPackage(pkg).exports ?? {}),
          `${row.id} -> ${row.name}: ${pkg} does not export ${subpath}`,
        ).toContain(subpath)
      }
    }
  })

  it('every @dsh-cc row is installed by the release path: reachable via runtime deps from the launcher bundles, through publishable packages only', () => {
    // The launcher bootstraps a profile with `dsh plugin add` of the three
    // bundles; preset rows resolve from the profile's node_modules. A row that
    // no published package depends on resolves nowhere on a store install —
    // the exact defect that shipped from v0.5.0 through v0.7.0. This gate
    // walks the repo package graph exactly as publish would (workspace:^
    // converts 1:1 to semver) and fails the moment a row loses install
    // reachability.
    const repoRoot = join(dirname(agentCordisPath), '..', '..', '..')
    const manifest = new Map<string, { dependencies: Record<string, string>, peerDependencies: Record<string, string>, isPrivate: boolean }>()
    for (const group of readdirSync(join(repoRoot, 'packages'))) {
      const groupDir = join(join(repoRoot, 'packages'), group)
      if (!statSync(groupDir).isDirectory()) continue
      for (const pkg of readdirSync(groupDir)) {
        const pkgJsonPath = join(groupDir, pkg, 'package.json')
        if (!existsSync(pkgJsonPath)) continue
        const m = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
        manifest.set(m.name, { dependencies: m.dependencies ?? {}, peerDependencies: m.peerDependencies ?? {}, isPrivate: m.private === true })
      }
    }

    const LAUNCHER_BUNDLES = ['@dsh-cc/bundle-permissions', '@dsh-cc/bundle-shell', '@dsh-cc/bundle-tui']
    // BFS over runtime dependencies from the bootstrap set.
    const reachable = new Set<string>()
    const queue = [...LAUNCHER_BUNDLES]
    while (queue.length > 0) {
      const name = queue.shift()!
      if (reachable.has(name)) continue
      const m = manifest.get(name)
      // Non-@dsh-cc / out-of-repo deps end the walk: they are upstream
      // packages the registry resolves on its own.
      if (m === undefined) continue
      reachable.add(name)
      for (const dep of Object.keys(m.dependencies)) {
        if (dep.startsWith('@dsh-cc/')) queue.push(dep)
      }
    }
    // Every package on the walked path must actually be published, or its
    // published dependents point at a package that does not exist.
    const privatePackages = [...reachable].filter((name) => manifest.get(name)!.isPrivate)
    expect(
      privatePackages,
      `reachable but private: ${privatePackages.join(', ')}`,
    ).toEqual([])

    const rows: any[] = []
    for (const row of doc) {
      if (row.name === 'cordis:group' && Array.isArray(row.config)) {
        rows.push(...row.config)
      } else {
        rows.push(row)
      }
    }
    const dshCcRows = rows.filter((r) => r.name && r.name.startsWith('@dsh-cc/'))
    expect(dshCcRows.length).toBeGreaterThan(0)
    for (const row of dshCcRows) {
      const { pkg } = splitSpecifier(row.name)
      expect(
        reachable,
        `${row.id} -> ${row.name} is not installed by any package in the launcher bootstrap closure; `
        + 'add it to @dsh-cc/preset-cc dependencies and ensure @dsh-cc/tui depends on preset-cc',
      ).toContain(pkg)
    }

    // Peers must be provided by the closure too: an @dsh-cc peer is resolved
    // from the profile's node_modules like any bare import, and pnpm does not
    // auto-install it there — an uncovered peer is an ERR_MODULE_NOT_FOUND at
    // boot (@dsh-cc/hook-protocol shipped that way in 0.7.1-rc.2).
    const peerNames = new Set<string>()
    for (const name of reachable) {
      for (const peer of Object.keys(manifest.get(name)!.peerDependencies)) {
        if (peer.startsWith('@dsh-cc/')) peerNames.add(peer)
      }
    }
    for (const peer of peerNames) {
      expect(
        reachable,
        `${peer} is a peer of packages in the launcher bootstrap closure but nothing in the closure provides it; `
        + 'add it as a runtime dependency of the host-plane provider (bundle-shell)',
      ).toContain(peer)
    }
  })

  it('every @dsh-cc loader entry in the launcher bundles is a runtime dependency of its bundle', () => {
    // Loader entries mounted by a bundle's cordis.patch.yml are imported at
    // profile boot — they must be runtime deps of that bundle, not devDeps
    // (the now-removed @dsh-cc/settings-migrations shipped this way and broke 0.7.1-rc.1's
    // first scratch boot: present in the yml, absent from node_modules).
    const repoRoot = join(dirname(agentCordisPath), '..', '..', '..')
    for (const group of readdirSync(join(repoRoot, 'packages', 'bundle'))) {
      const bundleDir = join(join(repoRoot, 'packages', 'bundle'), group)
      if (!statSync(bundleDir).isDirectory()) continue
      for (const file of readdirSync(bundleDir)) {
        if (!file.startsWith('cordis') || !file.endsWith('.yml')) continue
        const text = readFileSync(join(bundleDir, file), 'utf8')
        const manifest = JSON.parse(readFileSync(join(bundleDir, 'package.json'), 'utf8'))
        const deps = new Set(Object.keys(manifest.dependencies ?? {}))
        for (const match of text.matchAll(/name: '(@dsh-cc\/[a-z-]+)'/g)) {
          const name = match[1]!
          expect(
            deps,
            `${manifest.name}/${file} mounts ${name} but it is not a runtime dependency — a devDep loader entry is never installed on a store profile`,
          ).toContain(name)
        }
      }
    }
  })

  it('resolves every @deepseek-ai row name against an installed deployment', () => {
    const rows = doc.filter((r) => r.name && r.name.startsWith('@deepseek-ai/'))
    const seen = new Set<string>()
    const names: string[] = []
    for (const row of rows) {
      const name = row.name.startsWith('@deepseek-ai/dsh-tool-subagent-control')
        ? '@deepseek-ai/dsh-tool-subagent-control'
        : row.name
      if (seen.has(name)) continue
      seen.add(name)
      names.push(name)
    }

    // Anchor to installed deployments (where @deepseek-ai/* actually lives at
    // runtime) — NOT the repo, which never installs upstream packages. Order:
    // profile install, then npx-cache installs (newest mtime first).
    const anchors: string[] = []
    // NEW: pinned checkout's packages tree as an ADDITIONAL anchor tier (critic round-7 P2).
    // Deployments are stale by definition in a pre-release pinning flow; the app's row guarantees
    // are against the pinned harness, so the pinned packages directory belongs in the same lookup.
    const harnessAnchors = [
      join(new URL('../../..', import.meta.url).pathname, 'deepseek-harness'),
      join(new URL('../../..', import.meta.url).pathname, '..', 'deepseek-harness'),
    ].map((d) => join(d, 'packages'))
    for (const d of harnessAnchors) if (existsSync(d)) anchors.push(d)
    const profileRoot = join(
      process.env.DSH_HOME ?? join(process.env.HOME ?? '', '.dsh'),
      'profiles', 'node_modules', '@deepseek-ai',
    )
    if (existsSync(join(profileRoot, 'dsh', 'package.json'))) anchors.push(profileRoot)
    const npxRoot = join(process.env.HOME ?? '', '.npm', '_npx')
    const npxDirs = safeReaddir(npxRoot)
      .map((d) => join(npxRoot, d, 'node_modules', '@deepseek-ai'))
      .filter((d) => existsSync(join(d, 'dsh', 'package.json')))
    npxDirs.sort(
      (a, b) =>
        statSync(join(b, 'dsh', 'package.json')).mtimeMs -
        statSync(join(a, 'dsh', 'package.json')).mtimeMs,
    )
    anchors.push(...npxDirs)

    if (anchors.length === 0) {
      // No dsh install on this machine — nothing to resolve against.
      console.warn(
        '[composition] no dsh deployment found; skipping @deepseek-ai resolution check',
      )
      return
    }

    const missing: string[] = []
    for (const name of names) {
      const ok = anchors.some((a) => existsSync(join(a, name.slice('@deepseek-ai/'.length), 'package.json')))
      if (!ok && (name === '@deepseek-ai/dsh-schedule' || name === '@deepseek-ai/dsh-tool-schedule')) {
        // dsh-schedule moved: alpha.3 re-ships both packages/schedule/tool-schedule (still @deepseek-ai/dsh-tool-schedule)
        // and packages/schedule/schedule (as @deepseek-ai/dsh-schedule). The anchor tier above resolves them.
      } else if (!ok) missing.push(name)
    }
    expect(
      missing,
      `@deepseek-ai rows missing from every installed deployment:\n${missing.join('\n')}`,
    ).toEqual([])
  })

  it(
    'curated baseline matches the upstream standard preset (drift gate)',
    () => {
      // Both sides are canonicalized through load→dump and compared ROW BY
      // ROW (recursively through cordis:group configs): the upstream side is
      // now a nested patch row (indented under preset-standard's plugins),
      // the dsh-cc side is the flat agent.cordis.yml base slice, and raw
      // line-diffing would report indentation and comment noise instead of
      // real drift. Each divergent row id must appear in DRIFT_ALLOWANCE
      // with its reason — an unlisted divergence, or an upstream change to a
      // whitelisted row that cc has not deliberately mirrored, fails here.
      const upstreamPatch = parseEntryYaml(readFileSync(anchor!.file, 'utf8'))
      const standard = flattenInserts(upstreamPatch).find((r: any) => r.id === 'preset-standard')
      if (standard === undefined) {
        throw new Error(`no preset-standard declaration in ${anchor!.file}`)
      }
      const endToken = '# END dsh-cc header'
      const ccToken = '# ── cc rows ──'
      const start = yamlText.indexOf(endToken) + endToken.length + 1
      const end = yamlText.indexOf(ccToken)
      const mine = rowMap(parseEntryYaml(yamlText.slice(start, end)))
      const upstream = rowMap(standard.config.plugins)

      const diffs: { id: string; text: string }[] = []
      for (const id of new Set([...mine.keys(), ...upstream.keys()])) {
        const a = mine.get(id)
        const b = upstream.get(id)
        if (a === undefined) {
          diffs.push({ id, text: `upstream-only row ${id}:\n${canonical(b)}` })
        } else if (b === undefined) {
          diffs.push({ id, text: `cc-only row ${id}:\n${canonical(a)}` })
        } else if (canonical(a) !== canonical(b)) {
          diffs.push({ id, text: `row ${id} diverged:\n--- cc ---\n${canonical(a)}\n--- upstream ---\n${canonical(b)}` })
        }
      }
      const unexpected = diffs.filter(({ id }) => DRIFT_ALLOWANCE[id] === undefined)
      expect(
        unexpected.map(({ text }) => text),
        `baseline drifted from the upstream standard preset (${anchor!.source}); ` +
          `${unexpected.length} unlisted divergence(s) — fold in upstream changes or ` +
          `document the deliberate delta in DRIFT_ALLOWANCE`,
      ).toEqual([])
    },
  )
})

describe('cc declaration row (packages/bundle/cc-tui/cordis.patch.yml)', () => {
  // The declaration row IS the roster under the 0.1.7-rc.2 registry
  // architecture (G15): pin its identity, its carried composition (by
  // reference — the file-backed include row), and its metadata against
  // preset.yml so the two never drift.
  const patch = parseEntryYaml(
    readFileSync(new URL('../../../bundle/cc-tui/cordis.patch.yml', import.meta.url), 'utf8'),
  ) as any[]

  it('declares cc with the include-carried composition and preset.yml metadata', () => {
    const rows = flattenInserts(patch)
    const registry = rows.find((r) => r.id === 'agent-preset-registry')
    expect(registry?.name).toBe('@deepseek-ai/dsh-agent-preset-registry')
    expect(registry?.config?.default).toBe('cc')
    const row = rows.find((r) => r.id === 'preset-cc')
    expect(row?.name).toBe('@deepseek-ai/dsh-agent-preset')
    expect(row?.config?.id).toBe('cc')
    const preset = parseEntryYaml(readFileSync(presetYmlPath, 'utf8')) as any
    expect(row?.config?.name).toBe(preset.name)
    expect(row?.config?.description).toBe(preset.description)
    expect(row?.config?.order).toBe(preset.order)
    // Composition by reference: profile node_modules is the resolution base
    // of the declaring loader, and @dsh-cc/preset-cc ships agent.cordis.yml.
    expect(row?.config?.plugins).toEqual([
      {
        id: 'cc-composition',
        name: '@deepseek-ai/cordis-plugin-include',
        config: { path: 'node_modules/@dsh-cc/preset-cc/agent.cordis.yml' },
      },
    ])
  })
})

describe('command-preset row (VWA plan §3.2, double-write)', () => {
  // The /preset row is double-written into BOTH thin wrappers and never the
  // shared body: each preset carries its own switch-back surface, and the
  // capability-manifest I10 anchor reads the cc file's include closure.
  it('is present in the cc closure and the vwa closure, and absent from the shared body', () => {
    expect(doc.some((r) => r.id === 'command-preset' && r.name === '@dsh-cc/command-preset')).toBe(true)
    const vwaDoc = expandIncludes(vwaCordisPath)
    expect(vwaDoc.some((r) => r.id === 'command-preset' && r.name === '@dsh-cc/command-preset')).toBe(true)
    const sharedDoc = expandIncludes(sharedCordisPath)
    expect(sharedDoc.some((r) => r.id === 'command-preset')).toBe(false)
  })
})

describe('agent.vwa.cordis.yml composition', () => {  const vwaDoc = expandIncludes(vwaCordisPath)

  it('expands the include closure to the shared body plus exactly one persona row', () => {
    // The include row is replaced by the shared body; the only VWA-local row
    // is the persona (a second persona row in one scope fails section
    // registration, so the shared body carries none).
    expect(vwaDoc.filter((r) => r.id === 'persona').length).toBe(1)
    expect(vwaDoc.some((r) => r.name === '@deepseek-ai/cordis-plugin-include')).toBe(false)
    for (const baseId of BASE_IDS) {
      expect(vwaDoc.map((r) => r.id)).toContain(baseId)
    }
    const ids = vwaDoc.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('carries the verifiable-deliverable persona prefix', () => {
    const persona = vwaDoc.find((r) => r.id === 'persona')!
    const prefix = (persona.config as { prefix: string }).prefix
    expect(prefix).toContain('{{model}}')
    expect(prefix).toContain('{{cwd}}')
    expect(prefix).toContain('verifiable workspace deliverables')
    expect(prefix).toContain('〔src:ws:<path>#La-Lb〕')
  })

  /** Rows of a closure with cordis:group children flattened in. */
  const flat = (rows: any[]): any[] => rows.flatMap((r) => (r.name === 'cordis:group' && Array.isArray(r.config) ? [r, ...r.config] : [r]))

  it('carries the vwa-evidence row ONLY in the vwa closure (VWA plan §4.4/§4.5)', () => {
    // The turn-stopping evaluator mounts only in VWA mode: the cc closure and
    // the shared body deliberately lack the row, so cc sessions stay
    // untouched. It sits in the vwa-lanes group so its scoped read of the
    // vwa-argument service stays inside that service's isolate realm.
    expect(flat(vwaDoc).some((r) => r.id === 'vwa-evidence' && r.name === '@dsh-cc/vwa-evidence')).toBe(true)
    expect(flat(doc).some((r) => r.id === 'vwa-evidence')).toBe(false)
    expect(flat(expandIncludes(sharedCordisPath)).some((r) => r.id === 'vwa-evidence')).toBe(false)
  })

  it('carries the vwa-argument row ONLY in the vwa closure (VWA split plan §23)', () => {
    // The argument-review plugin mounts only in VWA mode, inside the
    // vwa-lanes group whose isolate realm covers its `vwa-argument` service
    // (default-off settings keep it inert until enabled, §13).
    expect(flat(vwaDoc).some((r) => r.id === 'vwa-argument' && r.name === '@dsh-cc/vwa-argument')).toBe(true)
    expect(flat(doc).some((r) => r.id === 'vwa-argument')).toBe(false)
    expect(flat(expandIncludes(sharedCordisPath)).some((r) => r.id === 'vwa-argument')).toBe(false)
  })
})

describe('vwa declaration row (packages/bundle/cc-tui/cordis.patch.yml)', () => {
  const patch = parseEntryYaml(
    readFileSync(new URL('../../../bundle/cc-tui/cordis.patch.yml', import.meta.url), 'utf8'),
  ) as any[]

  it('declares vwa right after preset-cc with order 6 and the vwa composition include', () => {
    const rows = flattenInserts(patch)
    const ids = rows.map((r) => r.id)
    // Hard rule: a new row must never restate an existing id — duplicate ids
    // silently collapse last-wins with no error.
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.indexOf('preset-vwa')).toBe(ids.indexOf('preset-cc') + 1)
    const row = rows.find((r) => r.id === 'preset-vwa')
    expect(row?.name).toBe('@deepseek-ai/dsh-agent-preset')
    expect(row?.config?.id).toBe('vwa')
    expect(row?.config?.name).toBe('VWA mode')
    expect(row?.config?.order).toBe(6)
    expect(row?.config?.plugins).toEqual([
      {
        id: 'vwa-composition',
        name: '@deepseek-ai/cordis-plugin-include',
        config: { path: 'node_modules/@dsh-cc/preset-cc/agent.vwa.cordis.yml' },
      },
    ])
  })
})

describe('version comparison (drift-gate floor binding)', () => {
  it('orders rc releases numerically, not lexicographically', () => {
    expect(cmpVersion('0.1.0-rc.10', '0.1.0-rc.2')).toBeGreaterThan(0)
  })

  it('ranks a newer upstream release above an older one', () => {
    expect(cmpVersion('0.1.1-rc.2', '0.1.0-rc.8')).toBeGreaterThan(0)
  })

  it('rejects malformed versions as unsatisfying any floor', () => {
    expect(cmpVersion('0.1.0', '0.1.0-rc.2')).toBeLessThan(0)
    expect(cmpVersion('garbage', '0.1.0-rc.2')).toBeLessThan(0)
    expect(cmpVersion(undefined, '0.1.0-rc.2')).toBeLessThan(0)
  })
})

/** Flatten nested `insert` patch lists into one row list (document order). */
function flattenInserts(rows: unknown): any[] {
  const out: any[] = []
  for (const row of Array.isArray(rows) ? rows : []) {
    out.push(row)
    if (Array.isArray((row as any)?.insert)) out.push(...flattenInserts((row as any).insert))
  }
  return out
}

/**
 * Deliberate divergences of the cc baseline from the upstream standard
 * preset, keyed by row id. Anything not listed must match upstream exactly.
 */
const DRIFT_ALLOWANCE: Record<string, string> = {
  // The persona row left the shared body in the VWA split: it now lives only
  // in the per-preset wrappers (agent.cordis.yml / agent.vwa.cordis.yml),
  // since a second persona row in one scope fails section registration.
  // Upstream renders the working-directory clause as a separate `suffix`;
  // cc folds both clauses into one `prefix` (same rendered text).
  persona: 'wrapper-only row (suffix folded into prefix)',
  // The /goal command stays host-plane in cc (the tool row is mounted here).
  'command-goal': 'host-plane row, not part of the agent composition',
  // Upstream-only surfaces cc does not ship.
  present: 'upstream-only surface',
  'tool-plugin-manager': 'upstream-only (disabled) surface',
  // rc.5 additions cc deliberately does not mount: the upstream plugin-market
  // tool is `disabled: true` there (cc ships its own CC-marketplace manager),
  // and the time-context row is a web-app preset surface with no CC parity
  // meaning — mounting it would change the rendered system prompt.
  'tool-plugin-market': 'upstream-only (disabled) surface',
  'time-context': 'upstream-only surface without CC parity',
  // rc.5: upstream's standard preset mounts @deepseek-ai/dsh-tool-office; CC
  // deliberately does not — there is no office tool surface in the CC factorization.
  'tool-office': 'CC has no office tool surface',
  // alpha.3 made `applyPatch` flag-only (no schema default) and resolves it as
  // `applyPatch ?? config.edit` with `edit` defaulting true. Falling back to
  // that default would add `apply_patch` to the CC catalog — a user-visible
  // surface change — so CC keeps pinning `applyPatch: false` as a deliberate
  // product choice (design 2026-12-03-alpha-harness-adaptation §W12B-1).
  'tool-fs': 'deliberate CC product choice: applyPatch stays false in this preset',
  // alpha.3 additions to the upstream standard preset that CC keeps out:
  // dsh-cc maintains its own cc-plugin-loader, so the cordis plugin-authoring
  // tool surface has no CC parity, and the document tool sits outside the CC
  // tool scope (design 2026-12-03-alpha-harness-adaptation §W12B-2/3).
  'tool-cordis': 'upstream-only surface (cc-plugin-loader replaces it)',
  'tool-document': 'upstream-only surface outside the CC tool scope',
  // rc.5: upstream's skill-filesystem row gained a customSkillDirs !!js config
  // resolving the agent-preset skills dir; CC owns its skill mounts, so the
  // upstream row config deliberately diverges here.
  'skill-filesystem': 'CC mounts its own skill filesystem rows',
  // cc keeps its own plan-mode wording (the section text is a prompt contract
  // pinned by composition tests), so an upstream wording change is expected.
  planning: 'cc-authored plan-mode section wording',
  // Deliberate name swaps, ids unchanged: the CC engine subclass folds a
  // /compact hint into the summarizer; the CC command forwards the argument.
  compaction: '@dsh-cc/compaction-basic + @dsh-cc/command-compact replace the upstream rows',
  // Governed-message pinning (design
  // docs/plans/2026-11-12-compaction-governed-pinning.md) is a cc-only row:
  // upstream has no post-compaction pin restore, and the row deliberately sits
  // OUTSIDE the compaction group (plain, non-isolate).
  'compaction-pinning': 'cc-only row (no upstream counterpart), top-level plain row',
  // Advisory skill recommendation (design
  // docs/plans/2026-11-02-systemone-06-skill-recommendation.md) is a cc-only
  // row: upstream has no recommendation tool. It is a DARK mount — the row adds
  // the tool while `cc-skill-recommendation.mode` stays `off` by default.
  'skill-recommender': 'cc-only row (no upstream counterpart), dark mount beside tool-skill',
  // CC workflow surface: the journal provider + @dsh-cc/tool-workflow replace
  // workflow-ptc; the harness tool-workflow adapter stays disabled (duplicate
  // `workflow` registration) and tool-ralph stays enabled; the harness
  // subagent tools stay disabled (replaced by cc-services `tool-task`).
  delegation: 'journal + @dsh-cc/tool-workflow swap, tool-ralph enabled, subagent tools disabled',
  // fetch: false — cc-services tool-web-fetch owns the model-facing tool.
  'tool-web': 'fetch disabled, searchTimeoutMs carried forward',
}

/** Index rows by id. Group rows are kept atomic: their canonical form
 * includes the nested children, so one allowance entry covers a whole
 * deliberately-diverged group. */
function rowMap(rows: unknown): Map<string, any> {
  const map = new Map<string, any>()
  for (const row of flattenInserts(rows)) {
    if (!map.has(row.id)) map.set(row.id, row)
  }
  return map
}

/** Canonical YAML rendering: one shape for both sides of the drift diff. */
function canonical(value: unknown): string {
  return stringifyEntryYaml(value, { lineWidth: -1 }).trimEnd()
}

describe('preset.yml metadata', () => {
  it('has non-empty name/description and order 5', () => {
    const preset = parseEntryYaml(readFileSync(presetYmlPath, 'utf8')) as any
    expect(typeof preset.name).toBe('string')
    expect(preset.name.trim().length).toBeGreaterThan(0)
    expect(typeof preset.description).toBe('string')
    expect(preset.description.trim().length).toBeGreaterThan(0)
    expect(typeof preset.order).toBe('number')
    expect(Number.isFinite(preset.order)).toBe(true)
    expect(preset.order).toBe(5)
  })
})

describe('tracked hooks.json (serena code-intelligence plan, Phase 0)', () => {
  const hooksJsonPath = new URL('../../../../hooks.json', import.meta.url).pathname

  it('wires the hooks-claude-code row to the tracked hooks.json', () => {
    const rows: any[] = []
    for (const row of doc) {
      if (row.name === 'cordis:group' && Array.isArray(row.config)) rows.push(...row.config)
      else rows.push(row)
    }
    const hooksRow = rows.find((r) => r.id === 'hooks-claude-code')
    expect(hooksRow).toBeDefined()
    // Relative configPath resolves against the process launch cwd — the
    // worktree root when `dsh cc-tui` starts there — so a tracked root-level
    // file loads in worktree sessions by construction (plan fact 5).
    expect(hooksRow.config).toMatchObject({ configPath: 'hooks.json' })
    expect(existsSync(hooksJsonPath)).toBe(true)
  })

  it('hooks.json parses and every matcher either is a literal token set or compiles as a regex', () => {
    // A malformed matcher regex rejects the ENTIRE hooks config warn-only
    // (plan fact 7), so every matcher must be validated here.
    const parsed = JSON.parse(readFileSync(hooksJsonPath, 'utf8'))
    expect(parsed).toBeTypeOf('object')
    expect(parsed.hooks).toBeTypeOf('object')
    for (const [event, entries] of Object.entries(parsed.hooks) as [string, any[]][]) {
      expect(Array.isArray(entries), `${event} entries`).toBe(true)
      for (const entry of entries) {
        expect(Array.isArray(entry.hooks), `${event} entry hooks`).toBe(true)
        if (typeof entry.matcher !== 'string') continue
        if (/^[A-Za-z0-9_|]+$/.test(entry.matcher)) continue // literal-token dialect
        expect(() => new RegExp(entry.matcher), `matcher ${entry.matcher}`).not.toThrow()
        expect(entry.matcher.startsWith('^'), `matcher ${entry.matcher} must be anchored (unanchored regexes substring-match)`).toBe(true)
      }
    }
  })
})
