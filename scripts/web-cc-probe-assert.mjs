/**
 * web-cc-probe-assert.mjs — the CC-mode-preset design's § Verification 3/5/7
 * in-process probe (docs/plans/2026-12-20-web-cc-mode-preset.md), mounted as a
 * web-composition row by scripts/web-cc-layer-probe.mjs.
 *
 * RETARGETED from the #502 glue-row probe: the CC plugin layer is no longer a
 * bundle-level glue row mounted for every web session with five component
 * classes force-disabled. It is now the SELECTABLE agent preset `cc`
 * (web-additions.cordis.yml), so this probe:
 *
 *   1. asserts the `cc` preset is PRESENT and NOT BROKEN after the web tree
 *      settles, that the web default stays `standard`, and that a session
 *      COMMITS the selection — through the session Remote endpoint
 *      (`sessionController.create` readback) and through `@Remote('select')`
 *      (`agentPresets.select` + the session projection), never a bare registry
 *      read;
 *   2. asserts the fixture plugin's components are EXPECTED LOADED under the
 *      committed preset — skills, commands, settings overlay, plugin agents
 *      (Task catalog), hooks, MCP, rules — with NO forced-skip expectations;
 *   3. asserts the glue row is NOT PENDING (the six-seam inject satisfied);
 *   4. asserts the wrapper patches: no worktree tool in the CC session's
 *      schema, `isolation: worktree` agents REFUSED with the named error, and
 *      no manager-contributed `/plugin` command entry;
 *   5. asserts the three-legged MCP boundary with distinct sentinel names
 *      (standard admission sees no CC-scoped surfaces; plugin-inline servers
 *      visible+executable only under `cc`; launch-dir `.mcp.json` visible and
 *      executable under BOTH admissions; a workspace `.mcp.json` never mounts);
 *   6. asserts two sessions with DIFFERENT explicit workspaces on one server:
 *      hooks run in their own session workspace, and Task discovery + resume
 *      pins resolve each session's own workspace;
 *   7. asserts the agent-preset default CHANGES through the settings service
 *      (`docs/plans/2026-12-22-web-agent-preset-settings-ns.md` Verification 2):
 *      `settings.update('agent-preset-registry', { selectedDefault: 'cc' })`
 *      resolves, the registry's `defaultId` follows after the bridge's debounce,
 *      the profile patch's registry row carries `config.selectedDefault: cc`,
 *      a second identical update changes nothing, and removing the section
 *      restores the composition default (`standard`);
 *   8. asserts the `llm-pi-ai` settings namespace is ENTRY-ROUTED on the web
 *      composition (`docs/plans/2026-12-22-web-model-config-entry-routing.md`
 *      Verification 4): `settings.mutate('llm-pi-ai', [{ op: 'set', path:
 *      ['providers', 'probe-route'], value: <provider record> }])` resolves
 *      and persists into the probe home's profile patch `llm-pi-ai` row
 *      (`config.providers.probe-route.baseURL`); the user-layer settings.json
 *      gains NO `llm-pi-ai` section (the negative artifact); a fresh
 *      `settings.describe()` reports the provider on its `value` (composed)
 *      and `user` (override) faces; and the decision-lane
 *      `configEditor.configuration()` override row carries the same `baseURL`
 *      (#486 D2). Runs LAST: it leaves the probe-route provider in the patch.
 *
 * Import discipline: this file imports ONLY node builtins. Anything it needs
 * from the tree it reads through `ctx.get(...)`, so it can be mounted from any
 * path without creating a second module instance of a host package.
 *
 * The apply returns immediately: the interrogation runs in a detached async
 * task because `agentPresets.list()`/`compositionInventory()` re-audit rows
 * through the Host Loader settlement — a read issued while this row's own
 * activation is in flight would wait on itself. Every step's outcome is staged
 * to `config.resultFile` (rewritten after each step, so a watchdog kill still
 * leaves the latest stage for the driver).
 *
 * Overlay config:
 *   resultFile      absolute path of the staged JSON output
 *   fixtureName     the main fixture manifest name (skills/commands/settings/
 *                   hooks/agents/rules — NO mcpServers by design, leg 5a)
 *   fixtureSkill    kebab-case skill name the main fixture ships
 *   mcpFixtureName  the inline-MCP fixture manifest name (mcpServers only)
 *   sentinel        { inlineTool, inlineToken, fileTool, fileToken, w1Tool }
 *                   distinct sentinel tool names/tokens per MCP leg
 *   workspaces      { launch, w1, w2, w3 } absolute workspace paths
 *   pinsRoot        resume-pin store root ($DSH_HOME/sessions/resume-pins)
 *   modeSkill       optional shipped mode skill name (presence-gated leg)
 *   deadlineMs      per-wait upper bound
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const POLL_MS = 250
/** Numeric FiberState from @deepseek-ai/cordis (PENDING, LOADING, ACTIVE, …). */
const FIBER_ACTIVE = 2
const FIBER_PENDING = 0

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function getService(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

async function waitService(ctx, name, deadlineMs) {
  const deadline = Date.now() + deadlineMs
  for (;;) {
    const service = getService(ctx, name)
    if (service !== undefined) return service
    if (Date.now() >= deadline) throw new Error(`service "${name}" was not available within ${deadlineMs}ms`)
    await sleep(POLL_MS)
  }
}

/** Bounded poll until `probe()` returns a truthy value (returned), else undefined. */
async function until(probe, deadlineMs) {
  const deadline = Date.now() + deadlineMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() >= deadline) return undefined
    await sleep(POLL_MS)
  }
}

/** Reject `promise` with a bounded timeout so a stuck Remote call fails the step, not the boot. */
function withTimeout(promise, label, timeoutMs = 60_000) {
  return Promise.race([
    promise,
    sleep(timeoutMs).then(() => {
      throw new Error(`${label} did not settle within ${timeoutMs}ms`)
    }),
  ])
}

/** Flatten tool-result content blocks into one text string. */
function textOf(result) {
  if (result === undefined || result === null) return ''
  const blocks = Array.isArray(result.content) ? result.content : []
  return blocks.map(block => (block?.type === 'text' ? String(block.text ?? '') : '')).join('\n')
}

/** Canonicalize a path for comparison (macOS /private symlinks). */
function canon(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * The raw text of one top-level row of a profile patch file, or undefined.
 * Deliberately YAML-library-free: this probe imports node builtins only, and the
 * rows configEditor writes are simple block mappings.
 */
function patchRowText(text, id) {
  if (typeof text !== 'string') return undefined
  const blocks = []
  let block = []
  for (const line of text.split('\n')) {
    if (/^-(\s|$)/.test(line)) {
      if (block.length > 0) blocks.push(block.join('\n'))
      block = [line]
    } else if (block.length > 0) {
      block.push(line)
    }
  }
  if (block.length > 0) blocks.push(block.join('\n'))
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const rowId = new RegExp(`(^|\\n)\\s*(?:-\\s+)?id:\\s*['"]?${escaped}['"]?\\s*(\\n|$)`)
  return blocks.find(row => rowId.test(row))
}

/** Whether a patch row carries `selectedDefault: <value>` in its config. */
function rowCarriesSelectedDefault(row, value) {
  if (row === undefined) return false
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`selectedDefault:\\s*['"]?${escaped}['"]?\\s*(\\n|$)`).test(row)
}

/**
 * The `baseURL` of one provider record inside a patch row's
 * `config.providers.<provider>` block, or undefined. Indentation-aware over
 * the row's block mapping — YAML-library-free for the same reason as
 * {@link patchRowText}.
 */
function rowProviderBaseUrl(row, provider) {
  if (typeof row !== 'string') return undefined
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const keyLine = key => new RegExp(`^['"]?${escape(key)}['"]?\\s*:`)
  const valueOf = content => content.replace(/^[^:]*:\s*/, '').trim().replace(/^(['"])(.*)\1$/, '$2')
  let configIndent
  let providersIndent
  let providerIndent
  for (const line of row.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    const content = trimmed.replace(/^-\s+/, '')
    if (configIndent === undefined) {
      if (keyLine('config').test(content)) configIndent = indent
      continue
    }
    if (indent <= configIndent) return undefined
    if (providersIndent === undefined) {
      if (keyLine('providers').test(content)) providersIndent = indent
      continue
    }
    if (indent <= providersIndent) return undefined
    if (providerIndent === undefined) {
      if (keyLine(provider).test(content)) providerIndent = indent
      continue
    }
    if (indent <= providerIndent) return undefined
    if (keyLine('baseURL').test(content)) return valueOf(content)
  }
  return undefined
}

export async function apply(ctx, config) {
  const task = run(ctx, config).catch((error) => {
    try {
      ctx.logger.error(`web-cc-layer probe failed: ${String(error instanceof Error ? error.message : error)}`)
    } catch {
      /* logger unavailable — the staged result still carries the failure */
    }
  })
  // Never block this row's own activation: registry diagnostics re-audit rows
  // through the Host Loader settlement, which this fiber is part of.
  void task
  return undefined
}

async function run(ctx, config) {
  const deadlineMs = config.deadlineMs ?? 120_000
  const fixtureName = config.fixtureName
  const mcpFixtureName = config.mcpFixtureName
  const overlayNs = `plugin-${fixtureName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
  const sentinel = config.sentinel
  const workspaces = config.workspaces
  const result = { ok: false, steps: {}, failures: [], startedAt: new Date().toISOString(), env: {} }
  const stage = () => writeFileSync(config.resultFile, JSON.stringify(result, null, 2))
  const record = (step, verdict) => {
    result.steps[step] = verdict
    if (verdict.pass !== true) result.failures.push({ step, reason: verdict.reason ?? 'failed' })
    stage()
  }

  result.env = {
    home: process.env.HOME,
    dshHome: process.env.DSH_HOME,
    claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
    cwd: process.cwd(),
  }
  stage()

  /** Execute one tool call in the given session's agent scope; never throws. */
  const executeTool = async (tools, agent, name, args, timeoutMs = 30_000) => {
    try {
      const signal = AbortSignal.timeout(timeoutMs)
      const batch = await tools.execute({
        calls: [{ type: 'tool-call', id: `probe-${Date.now()}-${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(args) }],
        signal,
        agent,
      })
      const outcome = batch?.results?.[0]?.result
      if (outcome === undefined) return { isError: true, errorMessage: 'ctx.tools.execute returned no result for the call' }
      return {
        isError: outcome.isError === true,
        text: textOf(outcome),
        errorMessage: outcome.error?.message,
      }
    } catch (error) {
      return { isError: true, errorMessage: String(error instanceof Error ? error.message : error) }
    }
  }

  try {
    // ---- 0. the services every leg needs ---------------------------------
    const agentPresets = await waitService(ctx, 'agentPresets', deadlineMs)
    const sessions = await waitService(ctx, 'sessionController', deadlineMs)
    const agents = await waitService(ctx, 'agents', deadlineMs)
    const tools = await waitService(ctx, 'tools', deadlineMs)
    const ccPlugins = await waitService(ctx, 'ccPlugins', deadlineMs)
    const settings = await waitService(ctx, 'settings', deadlineMs)
    const skillCatalog = await waitService(ctx, 'sessionSkillCatalog', deadlineMs)
    const commandsRegistry = await waitService(ctx, 'commands', deadlineMs)
    const mcpConnections = await waitService(ctx, 'mcpConnections', deadlineMs)

    // ---- 1a. the cc preset is present, ordered, and NOT broken -----------
    const roster = await agentPresets.list()
    const ccRow = roster.find(row => row.id === 'cc')
    const standardRow = roster.find(row => row.id === 'standard')
    record('preset_row_present_not_broken', {
      pass: ccRow !== undefined
        && ccRow.broken === undefined
        && ccRow.order === 5
        && standardRow !== undefined
        && standardRow.broken === undefined,
      roster: roster.map(row => ({ id: row.id, order: row.order, broken: row.broken })),
      reason: ccRow === undefined
        ? `agentPresets.list() lacks "cc": ${JSON.stringify(roster.map(row => row.id))}`
        : ccRow.broken !== undefined
          ? `the cc preset is broken: ${ccRow.broken}`
          : ccRow.order !== 5
            ? `cc order is ${String(ccRow.order)} (expected 5)`
            : standardRow === undefined
              ? 'the roster lacks "standard"'
              : standardRow.broken !== undefined
                ? `the standard preset is broken: ${standardRow.broken}`
                : undefined,
    })

    // ---- 1b. the web default stays `standard` ----------------------------
    const defaults = await agentPresets.remoteExportList()
    record('web_default_stays_standard', {
      pass: defaults.presets.find(row => row.id === 'standard')?.isDefault === true
        && defaults.presets.find(row => row.id === 'cc')?.isDefault !== true,
      defaults: defaults.presets.filter(row => row.isDefault === true).map(row => row.id),
      reason: defaults.presets.find(row => row.id === 'standard')?.isDefault === true
        ? defaults.presets.find(row => row.id === 'cc')?.isDefault === true
          ? 'the cc preset is marked default — the web default must stay standard'
          : undefined
        : `default preset is not standard: ${JSON.stringify(defaults.presets.map(row => [row.id, row.isDefault]))}`,
    })

    // ---- 3. the glue row is ACTIVE (every inject seam satisfied) ---------
    // Entry ids are prefixed per nested include tree (cc-composition:cc-shared:…).
    const inventory = await agentPresets.compositionInventory()
    const ccComposition = inventory.find(row => row.id === 'cc')
    const rows = ccComposition?.rows ?? []
    const byRowId = wanted => rows.find(row => row.entryId === wanted || String(row.entryId).endsWith(`:${wanted}`))
    const glueRow = byRowId('cc-shell-glue')
    const unsettled = rows.filter(row => row.enabled === true
      && row.fiberState !== FIBER_ACTIVE)
    const worktreeRow = byRowId('tool-git-worktree')
    const managerRow = byRowId('command-plugin')
    record('glue_row_not_pending', {
      pass: ccComposition !== undefined
        && ccComposition.broken === undefined
        && glueRow !== undefined
        && glueRow.enabled === true
        && glueRow.fiberState === FIBER_ACTIVE
        && unsettled.length === 0,
      glueRow: glueRow === undefined ? undefined : { enabled: glueRow.enabled, fiberState: glueRow.fiberState },
      pendingOrFailedRows: unsettled.map(row => ({ id: row.entryId, state: row.fiberState })),
      seams: ['skills', 'commands', 'settings', 'hooks', 'systemPrompt', 'subagents'],
      reason: ccComposition === undefined
        ? 'compositionInventory() lacks the cc preset'
        : ccComposition.broken !== undefined
          ? `cc composition broken: ${ccComposition.broken}`
          : glueRow === undefined
            ? `composition rows lack cc-shell-glue: ${JSON.stringify(rows.map(row => row.entryId))}`
            : glueRow.enabled !== true || glueRow.fiberState !== FIBER_ACTIVE
              ? `cc-shell-glue is ${glueRow.enabled !== true ? 'disabled' : glueRow.fiberState === FIBER_PENDING ? 'PENDING (an inject seam is unsatisfied)' : `state ${String(glueRow.fiberState)}`}`
              : unsettled.length > 0
                ? `unsettled rows: ${unsettled.map(row => `${String(row.entryId)}=${String(row.fiberState)}`).join(',')}`
                : undefined,
    })
    // The wrapper-disabled rows ride here (they belong to the same settled tree).
    record('wrapper_disabled_rows', {
      pass: worktreeRow?.enabled === false && managerRow?.enabled === false,
      worktreeRow: worktreeRow === undefined ? 'absent' : { enabled: worktreeRow.enabled, state: worktreeRow.fiberState },
      managerRow: managerRow === undefined ? 'absent' : { enabled: managerRow.enabled, state: managerRow.fiberState },
      reason: worktreeRow?.enabled === false
        ? managerRow?.enabled === false
          ? undefined
          : `command-plugin enabled=${String(managerRow?.enabled)} (the web wrapper must disable it)`
        : `tool-git-worktree enabled=${String(worktreeRow?.enabled)} (the web wrapper must disable it)`,
    })

    // ---- 1c. sessions COMMIT the selection -------------------------------
    // A: the cc preset committed at creation, read back through the session
    // Remote endpoint (round-9 codex P2: never a bare registry read).
    const createdA = await withTimeout(sessions.create({ cwd: workspaces.w1, agentPreset: 'cc' }), 'session create (cc)')
    const createdS = await withTimeout(sessions.create({ cwd: workspaces.w3, agentPreset: 'standard' }), 'session create (standard)')
    const agentA = await until(() => {
      try { return agents.get(createdA.sessionId) } catch { return undefined }
    }, deadlineMs)
    const agentS = await until(() => {
      try { return agents.get(createdS.sessionId) } catch { return undefined }
    }, deadlineMs)
    const committedA = agentA === undefined ? undefined : agentPresets.presetForSession(agentA.session)
    record('session_commit_create_remote', {
      pass: createdA.agentPreset === 'cc'
        && createdS.agentPreset === 'standard'
        && agentA !== undefined
        && agentS !== undefined
        && committedA === 'cc',
      createReadback: { cc: createdA.agentPreset, standard: createdS.agentPreset },
      projectionReadback: committedA,
      reason: createdA.agentPreset !== 'cc'
        ? `session Remote endpoint read back agentPreset=${String(createdA.agentPreset)} for the cc request`
        : createdS.agentPreset !== 'standard'
          ? `standard request read back ${String(createdS.agentPreset)}`
          : agentA === undefined || agentS === undefined
            ? 'a created session never published its agent'
            : committedA !== 'cc'
              ? `the cc session's log projection records ${String(committedA)}, not "cc"`
              : undefined,
    })

    // B: created WITHOUT a preset (reads back the standard default), then
    // switched to cc through the Remote `select` while blank.
    const createdB = await withTimeout(sessions.create({ cwd: workspaces.w2 }), 'session create (default)')
    const agentB = await until(() => {
      try { return agents.get(createdB.sessionId) } catch { return undefined }
    }, deadlineMs)
    let selectCommit = null
    if (agentB !== undefined) {
      try {
        const selected = await withTimeout(agentPresets.select(agentB, 'cc'), 'agentPresets.select')
        const after = agentPresets.presetForSession(agentB.session)
        const composed = await agentPresets.remoteComposedPreset(agentB)
        selectCommit = { selected, projection: after, composed }
      } catch (error) {
        selectCommit = { error: String(error instanceof Error ? error.message : error) }
      }
    }
    record('session_commit_select_remote', {
      pass: createdB.agentPreset === 'standard'
        && agentB !== undefined
        && selectCommit !== null
        && selectCommit.selected === 'cc'
        && selectCommit.projection === 'cc'
        && selectCommit.composed === 'cc',
      defaultReadback: createdB.agentPreset,
      select: selectCommit,
      reason: createdB.agentPreset !== 'standard'
        ? `a preset-less create read back ${String(createdB.agentPreset)} (expected the standard default)`
        : agentB === undefined
          ? 'the blank session never published its agent'
          : selectCommit === null
            ? undefined
            : selectCommit.error !== undefined
              ? `agentPresets.select(cc) threw: ${selectCommit.error}`
              : selectCommit.selected !== 'cc' || selectCommit.projection !== 'cc' || selectCommit.composed !== 'cc'
                ? `the committed selection did not read back as cc: ${JSON.stringify(selectCommit)}`
                : undefined,
    })

    const sessionIds = {
      cc: createdA.sessionId,
      standard: createdS.sessionId,
      switched: createdB.sessionId,
    }

    // ---- 2. fixture components are EXPECTED LOADED -----------------------
    const listed = ccPlugins.list()
    const fixture = listed.find(entry => entry.name === fixtureName)
    const mcpFixture = listed.find(entry => entry.name === mcpFixtureName)
    const tallyOf = (summary, kind) => summary?.components.find(entry => entry.kind === kind)
    const mainKinds = ['skills', 'commands', 'settings', 'hooks', 'agents', 'rules']
    const tallies = {}
    let componentsPass = fixture !== undefined && mcpFixture !== undefined
    for (const kind of mainKinds) {
      const component = tallyOf(fixture, kind)
      const pass = component !== undefined
        && component.loaded > 0
        && component.failed === 0
        && (kind === 'commands' ? component.skipped === 1 : component.skipped === 0)
      tallies[kind] = {
        present: component !== undefined,
        loaded: component?.loaded ?? 0,
        skipped: component?.skipped ?? 0,
        failed: component?.failed ?? 0,
        reasons: component?.reasons ?? [],
        pass,
      }
      if (!pass) componentsPass = false
    }
    const mcpComponent = tallyOf(mcpFixture, 'mcpServers')
    const mcpTallyPass = mcpComponent !== undefined && mcpComponent.loaded > 0 && mcpComponent.failed === 0 && mcpComponent.skipped === 0
    record('components_expected_loaded', {
      pass: componentsPass && mcpTallyPass,
      listed: listed.map(entry => entry.name),
      fixture: tallies,
      inlineMcp: {
        present: mcpComponent !== undefined,
        loaded: mcpComponent?.loaded ?? 0,
        skipped: mcpComponent?.skipped ?? 0,
        failed: mcpComponent?.failed ?? 0,
        reasons: mcpComponent?.reasons ?? [],
      },
      reason: fixture === undefined
        ? `ccPlugins.list() lacks "${fixtureName}"`
        : mcpFixture === undefined
          ? `ccPlugins.list() lacks "${mcpFixtureName}"`
          : [
            ...Object.entries(tallies).filter(([, entry]) => entry.pass !== true).map(([kind]) => kind),
            ...(mcpTallyPass ? [] : ['mcpServers(inline fixture)']),
          ].map(kind => `${kind} not clean-loaded`).join('; ') || undefined,
    })

    // ---- 2a. settings overlay: readable, pared, never a durable user -----
    const descriptors = settings.describe()
    const overlayDescriptor = descriptors.find(entry => entry.ns === overlayNs)
    const resolved = settings.get(overlayNs)
    record('settings_overlay_loaded', {
      pass: overlayDescriptor !== undefined
        && typeof resolved === 'object' && resolved !== null && resolved.agent !== undefined
        && overlayDescriptor.user === undefined,
      namespace: overlayNs,
      hasUserField: overlayDescriptor === undefined ? undefined : overlayDescriptor.user !== undefined,
      resolved,
      reason: overlayDescriptor === undefined
        ? `describe() lacks ${overlayNs}`
        : resolved?.agent === undefined
          ? `get(${overlayNs}) carries no agent value: ${JSON.stringify(resolved)}`
          : overlayDescriptor.user !== undefined
            ? `overlay descriptor carries a durable user field: ${JSON.stringify(overlayDescriptor.user)}`
            : undefined,
    })

    // ---- 2b. trusted actor-contract threading stays off the surface ------
    const actorContract = descriptors.find(entry => entry.ns === 'actor-contract')
    record('actor_contract_trusted_absent', {
      pass: actorContract === undefined,
      reason: actorContract === undefined
        ? undefined
        : 'actor-contract is a web-visible namespace (with actorContract: trusted the gate must NOT install a section)',
    })

    // ---- 2c. the plugin manager service is not mounted (web re-scope) ----
    record('plugin_manager_absent', {
      pass: getService(ctx, 'ccPluginManager') === undefined,
      reason: getService(ctx, 'ccPluginManager') === undefined ? undefined : 'ccPluginManager is mounted',
    })

    // ---- 2d. the fixture skill is in the CC session catalog --------------
    // Provider attribution needs the viewing scope: a bare root-registry read
    // sees only the global layer, whereas plugin skills register on the preset
    // scope the committed agent descended from.
    const scopedSkills = agentPresets.serviceFor(agentA, 'skills') ?? getService(ctx, 'skills')
    const ccSkillList = await skillCatalog.list({ sessionId: sessionIds.cc }, AbortSignal.timeout(deadlineMs))
    const skillHit = ccSkillList.skills.find(entry => entry.name === config.fixtureSkill)
    let skillProvider
    let skillGetError
    try {
      const definition = await scopedSkills?.get?.(config.fixtureSkill, { cwd: workspaces.w1, scope: agentA })
      skillProvider = definition?.provider
    } catch (error) {
      skillGetError = String(error instanceof Error ? error.message : error)
    }
    record('cc_skill_catalog', {
      pass: skillHit !== undefined
        && typeof skillProvider === 'string' && skillProvider.includes('cc-plugin-loader'),
      skill: config.fixtureSkill,
      catalogHit: skillHit !== undefined,
      provider: skillProvider,
      skillGetError,
      reason: skillHit === undefined
        ? `the cc session's skill catalog lacks "${config.fixtureSkill}": ${JSON.stringify(ccSkillList.skills.map(entry => entry.name))}`
        : String(skillProvider).includes('cc-plugin-loader') !== true
          ? `skill provider is ${String(skillProvider)} (expected cc-plugin-loader)`
          : undefined,
    })

    // ---- 2e. plugin commands surface in the CC session; reserved stays ---
    const pluginCommands = ccPlugins.listPluginCommands()
    const commandNames = pluginCommands.map(entry => entry.name)
    const ccCommandList = commandsRegistry.list(agentA).map(entry => entry.name)
    const reservedSkip = (tallyOf(fixture, 'commands')?.reasons ?? []).find(reason => /reserved/i.test(reason))
    const hostModel = ccCommandList.includes('model')
    record('cc_commands_surface', {
      pass: commandNames.some(name => name.endsWith(':hello'))
        && commandNames.some(name => name.endsWith(':args'))
        && !commandNames.some(name => name.endsWith(':model'))
        && ccCommandList.includes('hello')
        && ccCommandList.includes('args')
        && reservedSkip !== undefined,
      pluginInventory: commandNames,
      sessionCommands: ccCommandList,
      hostModelCommand: hostModel,
      reservedSkip,
      reason: !commandNames.some(name => name.endsWith(':hello')) || !ccCommandList.includes('hello')
        ? 'the bare fixture command did not reach the CC session registry'
        : !commandNames.some(name => name.endsWith(':args')) || !ccCommandList.includes('args')
          ? 'the no-hint $ARGUMENTS command did not register'
          : commandNames.some(name => name.endsWith(':model'))
            ? 'the reserved "model" command registered despite reservedCommandNames'
            : reservedSkip === undefined
              ? 'no reserved-name skip reason in the commands tally'
              : undefined,
    })

    // ---- 2f. plugin agents reach the Task catalog ------------------------
    const pluginAgents = await waitService(ctx, 'ccPluginAgents', deadlineMs)
    const agentIds = [...pluginAgents.knownIds()]
    record('plugin_agents_task_catalog', {
      pass: agentIds.includes(`${fixtureName}:helper`) && agentIds.includes(`${fixtureName}:worktree-helper`),
      knownIds: agentIds,
      reason: agentIds.includes(`${fixtureName}:helper`)
        ? agentIds.includes(`${fixtureName}:worktree-helper`)
          ? undefined
          : `ccPluginAgents lacks ${fixtureName}:worktree-helper`
        : `ccPluginAgents lacks ${fixtureName}:helper`,
    })

    // ---- 2g. plugin rules render into the CC session prompt --------------
    const systemPrompt = await waitService(ctx, 'systemPrompt', deadlineMs)
    const assembleFor = async agent => {
      try {
        const assembly = await systemPrompt.assemble({ scope: agent })
        return { sections: (assembly.sections ?? []).map(section => ({ name: section.name, text: String(section.text ?? '') })) }
      } catch (error) {
        return { error: String(error instanceof Error ? error.message : error) }
      }
    }
    const assemblyA = await assembleFor(agentA)
    const rulesSection = assemblyA.sections?.find(section => section.name === 'cc:plugin-rules')
    const assemblyS = await assembleFor(agentS)
    const standardRules = assemblyS.sections?.find(section => section.name === 'cc:plugin-rules')
    record('rules_section_rendered', {
      pass: rulesSection !== undefined
        && rulesSection.text.includes(sentinel.rulesMarker)
        && (standardRules === undefined || !standardRules.text.includes(sentinel.rulesMarker)),
      ccSection: rulesSection === undefined ? undefined : { name: rulesSection.name, chars: rulesSection.text.length, hasMarker: rulesSection.text.includes(sentinel.rulesMarker) },
      standardSectionHasMarker: standardRules?.text.includes(sentinel.rulesMarker) ?? false,
      assembleError: assemblyA.error ?? assemblyS.error,
      reason: assemblyA.error !== undefined || assemblyS.error !== undefined
        ? `systemPrompt.assemble failed: ${String(assemblyA.error ?? assemblyS.error)}`
        : rulesSection === undefined
          ? `the cc session prompt has no cc:plugin-rules section: ${JSON.stringify(assemblyA.sections?.map(section => section.name))}`
          : !rulesSection.text.includes(sentinel.rulesMarker)
            ? 'the rules section carries no fixture rule marker'
            : standardRules !== undefined && standardRules.text.includes(sentinel.rulesMarker)
              ? 'the fixture rules section leaked into the standard admission'
              : undefined,
    })

    // ---- 2h. foreign rules stay OFF on web (the one surviving knob) ------
    const foreignSection = assemblyA.sections?.find(section => section.name === 'cc:foreign-rules')
    const foreignLeak = [foreignSection, ...assemblyA.sections ?? []].some(section => section?.text.includes(sentinel.foreignMarker))
    record('foreign_rules_absent', {
      pass: foreignSection === undefined && !foreignLeak,
      sectionPresent: foreignSection !== undefined,
      markerLeaked: foreignLeak,
      reason: foreignSection !== undefined
        ? 'the cc:foreign-rules section is mounted (foreignRules: false must leave it out)'
        : foreignLeak
          ? `the launch-dir foreign marker leaked into the cc session prompt: ${sentinel.foreignMarker}`
          : undefined,
    })

    // ---- 4a. no worktree tool in the CC session's tool schema ------------
    const schemasAwaited = await until(() => {
      const names = tools.schemas(agentA).map(schema => schema.name)
      return names.length > 0 ? names : undefined
    }, deadlineMs)
    const worktreeNames = (schemasAwaited ?? []).filter(name => /worktree/i.test(name))
    record('worktree_tool_absent', {
      pass: schemasAwaited !== undefined && worktreeNames.length === 0,
      worktreeNames,
      schemaCount: schemasAwaited?.length,
      reason: schemasAwaited === undefined
        ? 'the CC session never produced a tool schema'
        : worktreeNames.length > 0
          ? `worktree tools visible in the CC session: ${worktreeNames.join(',')}`
          : undefined,
    })

    // ---- 4c. no manager-contributed /plugin entry in the command list ----
    record('plugin_command_entry_absent', {
      pass: !ccCommandList.includes('plugin'),
      sessionCommands: ccCommandList,
      reason: ccCommandList.includes('plugin')
        ? 'the command list carries a "plugin" entry (command-plugin must be disabled on web)'
        : undefined,
    })

    // ---- 4b. isolation: worktree fixture agent is REFUSED ----------------
    const refusal = await executeTool(tools, agentA, 'subagent_fork', {
      subagent_type: `${fixtureName}:worktree-helper`,
      description: 'probe worktree refusal',
      prompt: 'probe',
    })
    const refusalText = `${refusal.text ?? ''}\n${refusal.errorMessage ?? ''}`
    const namedRefusal = refusalText.includes('agents cannot use `isolation: worktree` on this host')
      && refusalText.includes('worktreeIsolation: refuse')
    record('worktree_agent_refused_named', {
      pass: refusal.isError === true && namedRefusal,
      isError: refusal.isError,
      text: refusalText.slice(0, 400),
      reason: refusal.isError !== true
        ? `dispatching ${fixtureName}:worktree-helper was NOT refused: ${refusalText.slice(0, 200)}`
        : namedRefusal
          ? undefined
          : `the refusal text is not the named worktreeIsolation: refuse error: ${refusalText.slice(0, 300)}`,
    })

    // ---- 5a. the standard admission sees no CC-plugin scoped surfaces ----
    const standardSkillList = await skillCatalog.list({ sessionId: sessionIds.standard }, AbortSignal.timeout(deadlineMs))
    const standardCommands = commandsRegistry.list(agentS).map(entry => entry.name)
    const standardSchemas = tools.schemas(agentS).map(schema => schema.name)
    const inlinePublic = `mcp__probe-ink__${sentinel.inlineTool}`
    const filePublic = `mcp__probe-file__${sentinel.fileTool}`
    const w1Public = `mcp__probe-w1__${sentinel.w1Tool}`
    const standardLeak = {
      skills: standardSkillList.skills.filter(entry => entry.name === config.fixtureSkill).map(entry => entry.name),
      commands: standardCommands.filter(name => ['hello', 'args', 'plugin'].includes(name)),
      inlineTools: standardSchemas.filter(name => name === inlinePublic || name.startsWith('mcp__probe-ink__')),
    }
    record('mcp_boundary_standard_admission', {
      pass: standardLeak.skills.length === 0 && standardLeak.commands.length === 0 && standardLeak.inlineTools.length === 0,
      standardSkillNames: standardSkillList.skills.map(entry => entry.name),
      leak: standardLeak,
      reason: [
        standardLeak.skills.length > 0 ? `fixture skill visible: ${standardLeak.skills.join(',')}` : undefined,
        standardLeak.commands.length > 0 ? `fixture commands visible: ${standardLeak.commands.join(',')}` : undefined,
        standardLeak.inlineTools.length > 0 ? `inline MCP tools visible: ${standardLeak.inlineTools.join(',')}` : undefined,
      ].filter(Boolean).join('; ') || undefined,
    })

    // ---- 5b. plugin-inline mcpServers: CC-visible+executable, standard-404
    const readConnection = name => mcpConnections.entries().find(candidate => candidate.name === name)
    const inlineReady = await until(() => readConnection('probe-ink')?.state === 'ready', deadlineMs)
    const inlineReadyEntry = readConnection('probe-ink')
    const ccSchemas = await until(() => {
      const names = tools.schemas(agentA).map(schema => schema.name)
      return names.includes(inlinePublic) ? names : undefined
    }, deadlineMs)
    const inlineExec = await executeTool(tools, agentA, inlinePublic, {})
    const inlineStandard = await executeTool(tools, agentS, inlinePublic, {})
    const inlineExecutedText = `${inlineExec.text ?? ''}`
    const inlineStandardText = `${inlineStandard.text ?? ''}\n${inlineStandard.errorMessage ?? ''}`
    record('mcp_inline_dual_admission', {
      pass: inlineReady === true
        && ccSchemas !== undefined
        && inlineExec.isError !== true
        && inlineExecutedText.includes(sentinel.inlineToken)
        && inlineStandard.isError === true
        && inlineStandardText.includes(`unknown tool "${inlinePublic}"`),
      connection: inlineReadyEntry,
      ccSchemaHasTool: ccSchemas !== undefined,
      ccExecution: { isError: inlineExec.isError, text: inlineExecutedText.slice(0, 200) },
      standardExecution: { isError: inlineStandard.isError, text: inlineStandardText.slice(0, 200) },
      reason: inlineReady !== true
        ? `probe-ink connection is not ready: ${JSON.stringify(inlineReadyEntry)}`
        : ccSchemas === undefined
          ? `${inlinePublic} never appeared in the CC session schema`
          : inlineExec.isError === true || !inlineExecutedText.includes(sentinel.inlineToken)
            ? `the CC session could not execute the inline tool: ${JSON.stringify(inlineExec).slice(0, 300)}`
            : inlineStandard.isError !== true || !inlineStandardText.includes(`unknown tool "${inlinePublic}"`)
              ? `the standard session did not report ${inlinePublic} as an unknown tool: ${inlineStandardText.slice(0, 200)}`
              : undefined,
    })

    // ---- 5c. the launch-dir .mcp.json server runs under BOTH admissions --
    const fileReady = await until(() => readConnection('probe-file')?.state === 'ready', deadlineMs)
    const fileReadyEntry = readConnection('probe-file')
    const fileExecA = await executeTool(tools, agentA, filePublic, {})
    const fileExecS = await executeTool(tools, agentS, filePublic, {})
    record('mcp_file_both_admissions', {
      pass: fileReady === true
        && fileExecA.isError !== true
        && `${fileExecA.text ?? ''}`.includes(sentinel.fileToken)
        && fileExecS.isError !== true
        && `${fileExecS.text ?? ''}`.includes(sentinel.fileToken),
      connection: fileReadyEntry,
      ccExecution: { isError: fileExecA.isError, text: `${fileExecA.text ?? ''}`.slice(0, 200) },
      standardExecution: { isError: fileExecS.isError, text: `${fileExecS.text ?? ''}`.slice(0, 200) },
      reason: fileReady !== true
        ? `probe-file connection is not ready: ${JSON.stringify(fileReadyEntry)}`
        : fileExecA.isError === true || !`${fileExecA.text ?? ''}`.includes(sentinel.fileToken)
          ? `the CC session could not execute the file tool: ${JSON.stringify(fileExecA).slice(0, 300)}`
          : fileExecS.isError === true || !`${fileExecS.text ?? ''}`.includes(sentinel.fileToken)
            ? `the standard session could not execute the file tool (root-mounted residue must stay server-wide): ${JSON.stringify(fileExecS).slice(0, 300)}`
            : undefined,
    })

    // ---- 5d. a session-workspace .mcp.json never mounts ------------------
    const w1Entry = mcpConnections.entries().find(candidate => candidate.name === 'probe-w1')
    const w1Visible = {
      cc: tools.schemas(agentA).some(schema => schema.name.startsWith('mcp__probe-w1__')),
      standard: tools.schemas(agentS).some(schema => schema.name.startsWith('mcp__probe-w1__')),
      switched: tools.schemas(agentB).some(schema => schema.name.startsWith('mcp__probe-w1__')),
    }
    record('mcp_workspace_file_ignored', {
      pass: w1Entry === undefined && !w1Visible.cc && !w1Visible.standard && !w1Visible.switched,
      connection: w1Entry,
      visible: w1Visible,
      reason: w1Entry !== undefined
        ? `a session-workspace .mcp.json server connected: ${JSON.stringify(w1Entry)} (launch-dir only)`
        : Object.entries(w1Visible).filter(([, seen]) => seen).map(([scope]) => `${w1Public} visible in the ${scope} admission`).join('; ') || undefined,
    })

    // ---- 5e. the permission surface matches the TUI ----------------------
    // Design 2026-12-22-web-permission-ui-tui-parity: the harness permission
    // chip (ui-permission) is disabled at composition level for the whole web
    // profile, and /permissions stays the single entry point for both
    // admissions (command-permissions retires /permission profile-wide).
    const pluginInventory = await waitService(ctx, 'pluginInventory', deadlineMs)
    const permissionSnapshot = await withTimeout(pluginInventory.list(), 'pluginInventory.list')
    const permissionRows = (permissionSnapshot.entries ?? []).filter(entry => String(entry.entryId).endsWith('ui-permission'))
    const permissionCatalog = {
      cc: { permissions: ccCommandList.includes('permissions'), permission: ccCommandList.includes('permission') },
      standard: { permissions: standardCommands.includes('permissions'), permission: standardCommands.includes('permission') },
    }
    const catalogOk = name => permissionCatalog[name].permissions && !permissionCatalog[name].permission
    const chipRow = permissionRows[0]
    record('permission_surface_parity', {
      pass: catalogOk('cc')
        && catalogOk('standard')
        && permissionRows.length === 1
        && chipRow?.moduleName === '@deepseek-ai/dsh-client-ui-permission-presets'
        && chipRow?.enabled === false,
      catalogs: permissionCatalog,
      inventory: permissionRows.map(row => ({ entryId: row.entryId, moduleName: row.moduleName, enabled: row.enabled })),
      reason: !catalogOk('cc')
        ? `the CC session catalog lacks the /permissions shape: permissions=${permissionCatalog.cc.permissions} permission=${permissionCatalog.cc.permission}`
        : !catalogOk('standard')
          ? `the standard session catalog lacks the /permissions shape: permissions=${permissionCatalog.standard.permissions} permission=${permissionCatalog.standard.permission}`
          : permissionRows.length !== 1
            ? `pluginInventory expected exactly one ui-permission entry, found ${permissionRows.length}: ${JSON.stringify(permissionRows.map(row => row.entryId))}`
            : chipRow?.moduleName !== '@deepseek-ai/dsh-client-ui-permission-presets'
              ? `the ui-permission entry module is ${String(chipRow?.moduleName)} (expected @deepseek-ai/dsh-client-ui-permission-presets)`
              : chipRow?.enabled !== false
                ? `the ui-permission entry is enabled=${String(chipRow?.enabled)} (the patch row must disable it)`
                : undefined,
    })

    // ---- 6a. hooks run in each session's OWN workspace --------------------
    const bashName = (ccSchemas ?? []).includes('bash') ? 'bash' : (ccSchemas ?? []).includes('Bash') ? 'Bash' : undefined
    const hookRuns = []
    if (bashName !== undefined) {
      const runA = await executeTool(tools, agentA, bashName, { command: `echo ${sentinel.hookMarkA}` })
      const runB = await executeTool(tools, agentB, bashName, { command: `echo ${sentinel.hookMarkB}` })
      hookRuns.push({ session: 'cc(A)', run: { isError: runA.isError, text: `${runA.text ?? runA.errorMessage ?? ''}`.slice(0, 160) } })
      hookRuns.push({ session: 'switched(B)', run: { isError: runB.isError, text: `${runB.text ?? runB.errorMessage ?? ''}`.slice(0, 160) } })
    }
    const hookFileA = await until(() => {
      const file = `${workspaces.w1}/probe-pre-hook.json`
      return existsSync(file) ? readFileSync(file, 'utf8') : undefined
    }, Math.min(deadlineMs, 20_000))
    const hookFileB = await until(() => {
      const file = `${workspaces.w2}/probe-pre-hook.json`
      return existsSync(file) ? readFileSync(file, 'utf8') : undefined
    }, Math.min(deadlineMs, 20_000))
    const hookAOk = hookFileA !== undefined
      && hookFileA.includes(sentinel.hookMarkA)
      && !hookFileA.includes(sentinel.hookMarkB)
      && hookFileA.includes(canon(workspaces.w1))
    const hookBOk = hookFileB !== undefined
      && hookFileB.includes(sentinel.hookMarkB)
      && !hookFileB.includes(sentinel.hookMarkA)
      && hookFileB.includes(canon(workspaces.w2))
    record('hooks_session_workdir', {
      pass: bashName !== undefined && hookAOk && hookBOk,
      bash: bashName,
      runs: hookRuns,
      w1Hook: hookFileA === undefined ? 'not written' : { hasOwnMark: hookFileA.includes(sentinel.hookMarkA), hasOtherMark: hookFileA.includes(sentinel.hookMarkB), cwdIsW1: hookFileA.includes(canon(workspaces.w1)) },
      w2Hook: hookFileB === undefined ? 'not written' : { hasOwnMark: hookFileB.includes(sentinel.hookMarkB), hasOtherMark: hookFileB.includes(sentinel.hookMarkA), cwdIsW2: hookFileB.includes(canon(workspaces.w2)) },
      reason: bashName === undefined
        ? 'no bash tool in the CC session schema (hook trigger unavailable)'
        : !hookAOk
          ? hookFileA === undefined
            ? 'the PreToolUse hook never wrote into session A\'s workspace'
            : 'the W1 hook payload does not prove session A\'s own workspace'
          : !hookBOk
            ? hookFileB === undefined
              ? 'the PreToolUse hook never wrote into session B\'s workspace'
              : 'the W2 hook payload does not prove session B\'s own workspace'
            : undefined,
    })

    // ---- 6b. Task discovery resolves each session's own workspace --------
    const discoveryProbe = async (agent, missingType) => {
      const outcome = await executeTool(tools, agent, 'subagent_fork', {
        subagent_type: missingType,
        description: 'probe discovery workspace',
        prompt: 'probe',
      })
      const text = `${outcome.text ?? ''}\n${outcome.errorMessage ?? ''}`
      const marker = 'available in this workspace: '
      const at = text.indexOf(marker)
      // Only the first line of the availability fragment is the workspace
      // roster; the error message duplicates the full text after a newline.
      return {
        isError: outcome.isError,
        unknownNamed: text.includes(`unknown subagent_type "${missingType}"`),
        available: at >= 0 ? text.slice(at + marker.length).split('\n', 1)[0] : undefined,
        text: text.slice(0, 400),
      }
    }
    const probeOnA = await discoveryProbe(agentA, 'w2beta')
    const probeOnB = await discoveryProbe(agentB, 'w1alpha')
    const discoveryAOk = probeOnA.isError === true
      && probeOnA.unknownNamed === true
      && typeof probeOnA.available === 'string'
      && probeOnA.available.includes('w1alpha')
      && !probeOnA.available.includes('w2beta')
    const discoveryBOk = probeOnB.isError === true
      && probeOnB.unknownNamed === true
      && typeof probeOnB.available === 'string'
      && probeOnB.available.includes('w2beta')
      && !probeOnB.available.includes('w1alpha')
    record('task_discovery_workspace', {
      pass: discoveryAOk && discoveryBOk,
      sessionA: { unknownNamed: probeOnA.unknownNamed, available: probeOnA.available },
      sessionB: { unknownNamed: probeOnB.unknownNamed, available: probeOnB.available },
      reason: !discoveryAOk
        ? `session A did not resolve its own workspace (expected available=w1alpha, no w2beta): ${probeOnA.text.slice(0, 300)}`
        : !discoveryBOk
          ? `session B did not resolve its own workspace (expected available=w2beta, no w1alpha): ${probeOnB.text.slice(0, 300)}`
          : undefined,
    })

    // ---- 6c. resume pins resolve each session's own workspace ------------
    const readPins = () => {
      try {
        return readdirSync(config.pinsRoot)
          .filter(name => name.endsWith('.json'))
          .map(name => {
            try { return JSON.parse(readFileSync(`${config.pinsRoot}/${name}`, 'utf8')) } catch { return undefined }
          })
          .filter(pin => pin !== undefined)
      } catch {
        return []
      }
    }
    const pinDispatch = async agent => {
      try {
        return await executeTool(tools, agent, 'subagent_fork', {
          subagent_type: `${fixtureName}:helper`,
          description: 'probe pin capture',
          prompt: 'probe',
          run_in_background: true,
        }, 45_000)
      } catch (error) {
        return { isError: true, errorMessage: String(error instanceof Error ? error.message : error) }
      }
    }
    const dispatchA = await pinDispatch(agentA)
    const dispatchB = await pinDispatch(agentB)
    await sleep(500)
    const pins = await until(() => {
      const found = readPins()
      const w1Hit = found.some(pin => canon(String(pin.workspace?.cwd ?? '')) === canon(workspaces.w1))
      const w2Hit = found.some(pin => canon(String(pin.workspace?.cwd ?? '')) === canon(workspaces.w2))
      return w1Hit && w2Hit ? found : undefined
    }, Math.min(deadlineMs, 30_000))
    const pinsNow = pins ?? readPins()
    const launchPin = pinsNow.some(pin => canon(String(pin.workspace?.cwd ?? '')) === canon(workspaces.launch))
    record('resume_pins_workspace', {
      pass: pins !== undefined && !launchPin,
      dispatch: {
        sessionA: { isError: dispatchA.isError, text: `${dispatchA.text ?? dispatchA.errorMessage ?? ''}`.slice(0, 200) },
        sessionB: { isError: dispatchB.isError, text: `${dispatchB.text ?? dispatchB.errorMessage ?? ''}`.slice(0, 200) },
      },
      pins: pinsNow.map(pin => ({ childId: pin.childId, cwd: pin.workspace?.cwd })),
      reason: pins === undefined
        ? `no pin pair settled with workspace.cwd W1 and W2 (pins seen: ${JSON.stringify(pinsNow.map(pin => pin.workspace?.cwd))})`
        : launchPin
          ? 'a resume pin recorded the launch directory (the live workspace resolution must feed the capture)'
          : undefined,
    })

    // ---- 6d. the launch-dir project-scope enabledPlugins stays inert -----
    record('project_scope_inert', {
      pass: !ccPlugins.list().some(entry => entry.name === 'project-only'),
      listed: ccPlugins.list().map(entry => entry.name),
      reason: ccPlugins.list().some(entry => entry.name === 'project-only')
        ? 'a project-scope enabledPlugins entry reached the user-scope web lane'
        : undefined,
    })

    // ---- R1. the shipped /dsh-cc-mode skill resolves through the loader --
    const modeSkill = config.modeSkill
    if (modeSkill !== undefined) {
      const modeHit = ccSkillList.skills.find(entry => entry.name === modeSkill)
      let modeDefinition
      let modeError
      try {
        modeDefinition = await scopedSkills?.get?.(modeSkill, { cwd: workspaces.w1, scope: agentA })
      } catch (error) {
        modeError = String(error instanceof Error ? error.message : error)
      }
      const modeProvider = modeDefinition?.provider
      const modePath = modeDefinition?.path ?? modeHit?.path
      record('mode_skill_loaded', {
        pass: modeHit !== undefined
          && String(modeProvider).includes('cc-plugin-loader')
          && typeof modePath === 'string' && modePath.includes('dsh-cc-mode'),
        skill: modeSkill,
        catalogHit: modeHit !== undefined,
        provider: modeProvider,
        path: modePath,
        modeError,
        reason: modeHit === undefined
          ? `${String(modeSkill)} missing from the CC session skill catalog`
          : String(modeProvider).includes('cc-plugin-loader') !== true
            ? `mode skill provider is ${String(modeProvider)}`
            : typeof modePath !== 'string' || !modePath.includes('dsh-cc-mode')
              ? `mode skill path is ${String(modePath)} (expected inside the dsh-cc-mode installation)`
              : undefined,
      })
    }

    // ---- 8. the agent-preset default settings namespace round-trips ------
    // The browser's default-preset switch writes `agent-preset-registry` through
    // `settings.update`. On the cc cascade that namespace is registered by
    // `web-settings-bridge`, which mirrors `selectedDefault` into the registry
    // entry with `configEditor.edit` — and unsets it when the section goes away.
    // Runs LAST: it changes the live default, and restores the composition
    // default by removing the section again.
    const presetNs = 'agent-preset-registry'
    const dshHome = process.env.DSH_HOME
    const settingsFile = dshHome === undefined ? undefined : join(dshHome, 'settings.json')
    const profileContext = getService(ctx, 'profileContext')
    const profilePatch = typeof profileContext?.patchPath === 'string'
      ? profileContext.patchPath
      : dshHome === undefined ? undefined : join(dshHome, 'profiles', 'web', 'cordis.patch.yml')
    // The bridge debounces its reconcile 200ms after a file or document event; wait
    // well past that so a slow edit+reload cannot be read as "the mirror never ran".
    // The mirror additionally gates on the launcher's appReady, which commits only
    // after the loader settles — on a source checkout the cua-macos entry runs a
    // native build first (cold ~46s, warm ~6s, pre-existing), so the poll must
    // tolerate a slow boot instead of reading it as "the mirror never ran".
    const bridgeSettleMs = 600
    const waitForDefault = async (expected, budgetMs) => {
      const deadline = Date.now() + budgetMs
      while (Date.now() < deadline) {
        if (agentPresets.defaultId === expected) return true
        await sleep(250)
      }
      return agentPresets.defaultId === expected
    }
    const readPatch = () => {
      if (profilePatch === undefined) return undefined
      try { return readFileSync(profilePatch, 'utf8') } catch { return undefined }
    }
    const patchMtime = () => {
      if (profilePatch === undefined) return undefined
      try { return statSync(profilePatch).mtimeMs } catch { return undefined }
    }

    let setError
    try {
      await withTimeout(
        settings.update(presetNs, { selectedDefault: 'cc' }),
        'settings.update(agent-preset-registry)',
        30_000,
      )
    } catch (error) {
      setError = String(error instanceof Error ? error.message : error)
    }
    const convergedAfterSet = await waitForDefault('cc', 100_000)
    await sleep(bridgeSettleMs)
    const defaultAfterSet = agentPresets.defaultId
    const rowAfterSet = patchRowText(readPatch(), presetNs)
    const persistedArtifact = rowCarriesSelectedDefault(rowAfterSet, 'cc')

    // Idempotence: a second identical update must not rewrite the profile patch — the
    // mirror's no-op short-circuit is what stops it.
    const mtimeBeforeSecond = patchMtime()
    const patchBeforeSecond = readPatch()
    let secondError
    try {
      await withTimeout(
        settings.update(presetNs, { selectedDefault: 'cc' }),
        'settings.update(agent-preset-registry) #2',
        30_000,
      )
    } catch (error) {
      secondError = String(error instanceof Error ? error.message : error)
    }
    await sleep(bridgeSettleMs)
    const idempotent = secondError === undefined
      && agentPresets.defaultId === 'cc'
      && patchMtime() === mtimeBeforeSecond
      && readPatch() === patchBeforeSecond

    // The unset branch: removing the section from the settings file must drop the
    // mirrored config key and let the composition default win again.
    let unsetError
    let sectionWasPresent = false
    if (settingsFile === undefined) {
      unsetError = 'DSH_HOME is unset, so the user settings file is unreachable'
    } else {
      try {
        const doc = JSON.parse(readFileSync(settingsFile, 'utf8'))
        sectionWasPresent = doc !== null && typeof doc === 'object' && Object.hasOwn(doc, presetNs)
        delete doc[presetNs]
        writeFileSync(settingsFile, `${JSON.stringify(doc, null, 2)}\n`)
      } catch (error) {
        unsetError = String(error instanceof Error ? error.message : error)
      }
    }
    await sleep(bridgeSettleMs)
    const defaultAfterUnset = agentPresets.defaultId
    const rowAfterUnset = patchRowText(readPatch(), presetNs)

    record('preset_default_settings', {
      pass: setError === undefined
        && defaultAfterSet === 'cc'
        && persistedArtifact
        && idempotent
        && unsetError === undefined
        && defaultAfterUnset === 'standard',
      setResolves: setError === undefined,
      defaultAfterSet,
      persistedArtifact,
      profilePatchRow: rowAfterSet,
      idempotent,
      secondUpdateError: secondError,
      sectionWasPresent,
      unsetError,
      defaultAfterUnset,
      profilePatchRowAfterUnset: rowAfterUnset,
      settingsFile,
      profilePatch,
      reason: setError !== undefined
        ? `settings.update('${presetNs}', { selectedDefault: 'cc' }) did not resolve: ${setError}`
        : defaultAfterSet !== 'cc'
          ? `agentPresets.defaultId is ${String(defaultAfterSet)} ${bridgeSettleMs}ms after the update`
          : !persistedArtifact
            ? `the profile patch (${String(profilePatch)}) has no ${presetNs} row carrying config.selectedDefault: cc (row: ${String(rowAfterSet)})`
            : !idempotent
              ? `a second identical update changed the state (defaultId ${String(agentPresets.defaultId)}, secondUpdateError ${String(secondError)})`
              : unsetError !== undefined
                ? `cannot remove the ${presetNs} section from the settings file: ${unsetError}`
                : defaultAfterUnset !== 'standard'
                  ? `removing the section left defaultId at ${String(defaultAfterUnset)} (expected standard)`
                  : undefined,
    })

    // ---- 9. the llm-pi-ai namespace routes to the profile patch ----------
    // Design 2026-12-22-web-model-config-entry-routing.md Verification 4: on
    // the web composition the `llm-pi-ai` namespace is entry-routed, so a
    // `settings.mutate` edits the profile patch's `llm-pi-ai` row through
    // `configEditor.edit` and never touches the user-layer settings.json.
    // Runs LAST: it leaves the `probe-route` provider in the probe profile.
    const routeNs = 'llm-pi-ai'
    const routeProvider = 'probe-route'
    const routeBaseURL = 'https://probe-routing.example'
    // The harness llm-pi-ai profile schema requires no field by itself, but the
    // write-time serviceability check (`assertServiceable` → `resolveProfiles`
    // → `resolveRouteModels`, strict on writes) refuses a route the installed
    // pi-ai catalog does not ship unless it declares its wire protocol AND its
    // models list outright: `probe-route` is not a catalog provider, so the
    // minimal record must carry `api`, `baseURL`, and at least one model id.
    const routeRecord = {
      api: 'openai-completions',
      baseURL: routeBaseURL,
      models: [{ id: 'probe-model' }],
    }
    let routeWriteError
    try {
      await withTimeout(
        settings.mutate(routeNs, [{ op: 'set', path: ['providers', routeProvider], value: routeRecord }]),
        `settings.mutate(${routeNs})`,
        30_000,
      )
    } catch (error) {
      routeWriteError = String(error instanceof Error ? error.message : error)
    }
    // The write commits the profile patch synchronously inside configEditor.edit
    // (the editor resolves after reconciliation); the settle lets a reload pass.
    await sleep(500)

    // (2) persisted artifact: the profile patch's llm-pi-ai row carries the provider.
    const routePatchRow = patchRowText(readPatch(), routeNs)
    const persistedBaseURL = rowProviderBaseUrl(routePatchRow, routeProvider)
    const persistedRoute = persistedBaseURL === routeBaseURL

    // (3) negative artifact: the user-layer settings.json gains no llm-pi-ai section.
    let settingsFileExists = false
    let userSectionPresent
    let userSectionError
    if (settingsFile === undefined) {
      userSectionError = 'DSH_HOME is unset, so the user settings file is unreachable'
    } else if (!existsSync(settingsFile)) {
      userSectionPresent = false
    } else {
      settingsFileExists = true
      try {
        const doc = JSON.parse(readFileSync(settingsFile, 'utf8'))
        userSectionPresent = doc !== null && typeof doc === 'object' && Object.hasOwn(doc, routeNs)
      } catch (error) {
        userSectionError = String(error instanceof Error ? error.message : error)
      }
    }
    const noUserSection = userSectionPresent === false

    // (4) describe round trip: the fresh descriptor's composed (`value`) and
    // override (`user`) faces both expose the probe-route provider.
    let routeDescriptor
    let describeError
    try {
      const descriptors = settings.describe()
      routeDescriptor = (descriptors ?? []).find(entry => String(entry?.ns) === routeNs)
    } catch (error) {
      describeError = String(error instanceof Error ? error.message : error)
    }
    const describeValueBaseURL = routeDescriptor?.value?.providers?.[routeProvider]?.baseURL
    const describeUserBaseURL = routeDescriptor?.user?.providers?.[routeProvider]?.baseURL
    const roundTripOk = describeValueBaseURL === routeBaseURL && describeUserBaseURL === routeBaseURL

    // (5) decision-lane agreement (#486 D2): the override view configEditor
    // serves carries the same provider record.
    const configEditor = getService(ctx, 'configEditor')
    let editorRowFound = false
    let editorOverrideBaseURL
    let editorError
    try {
      const rows = typeof configEditor?.configuration === 'function' ? configEditor.configuration() : []
      const routeEditorRow = (rows ?? []).find(candidate => String(candidate?.entry?.options?.id) === routeNs)
      editorRowFound = routeEditorRow !== undefined
      editorOverrideBaseURL = routeEditorRow?.override?.providers?.[routeProvider]?.baseURL
    } catch (error) {
      editorError = String(error instanceof Error ? error.message : error)
    }
    const decisionLaneOk = editorError === undefined && editorRowFound && editorOverrideBaseURL === routeBaseURL

    record('model_config_routing', {
      pass: routeWriteError === undefined
        && persistedRoute
        && noUserSection
        && describeError === undefined
        && roundTripOk
        && decisionLaneOk,
      writeResolves: routeWriteError === undefined,
      writeError: routeWriteError,
      providerRecord: routeRecord,
      persistedArtifact: {
        profilePatch,
        row: routePatchRow,
        baseURL: persistedBaseURL,
        ok: persistedRoute,
      },
      negativeArtifact: {
        settingsFile,
        exists: settingsFileExists,
        llmPiAiSectionPresent: userSectionPresent,
        error: userSectionError,
      },
      describe: {
        found: routeDescriptor !== undefined,
        valueBaseURL: describeValueBaseURL,
        userBaseURL: describeUserBaseURL,
        baseHasProbeRoute: routeDescriptor?.base?.providers?.[routeProvider] !== undefined,
        error: describeError,
      },
      decisionLane: {
        editorRowFound,
        overrideBaseURL: editorOverrideBaseURL,
        error: editorError,
      },
      reason: routeWriteError !== undefined
        ? `settings.mutate('${routeNs}') did not resolve: ${routeWriteError}`
        : !persistedRoute
          ? routePatchRow === undefined
            ? `the profile patch (${String(profilePatch)}) has no ${routeNs} row after the routed mutate`
            : `the profile patch ${routeNs} row lacks config.providers.${routeProvider}.baseURL === ${routeBaseURL} (read: ${String(persistedBaseURL)})`
          : !noUserSection
            ? userSectionError !== undefined
              ? `cannot read the user settings file (${String(settingsFile)}) to assert the negative artifact: ${userSectionError}`
              : `the user settings file (${String(settingsFile)}) carries an ${routeNs} section after the routed write`
            : describeError !== undefined
              ? `settings.describe() threw: ${describeError}`
              : !roundTripOk
                ? routeDescriptor === undefined
                  ? `settings.describe() has no ${routeNs} descriptor`
                  : `settings.describe() faces lack ${routeProvider}.baseURL === ${routeBaseURL} (value: ${String(describeValueBaseURL)}, user: ${String(describeUserBaseURL)})`
                : !decisionLaneOk
                  ? editorError !== undefined
                    ? `configEditor.configuration() threw: ${editorError}`
                    : editorRowFound
                      ? `configEditor.configuration() override.providers['${routeProvider}'].baseURL is ${String(editorOverrideBaseURL)} (expected ${routeBaseURL})`
                      : `configEditor.configuration() has no ${routeNs} row`
                  : undefined,
    })
  } catch (error) {
    result.failures.push({ step: 'abort', reason: String(error instanceof Error ? error.message : error) })
  }

  result.ok = result.failures.length === 0
  result.finishedAt = new Date().toISOString()
  stage()
  if (!result.ok) {
    // Log-only: the driver reads the staged result; throwing here would not
    // reach it (apply() already returned).
    throw new Error(`web-cc-layer probe failed: ${result.failures.map(failure => `${failure.step}: ${String(failure.reason)}`).join('; ')}`)
  }
}
