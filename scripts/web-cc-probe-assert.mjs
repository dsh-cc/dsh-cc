/**
 * web-cc-probe-assert.mjs — the design's § Verification 3/7 in-process probe
 * (docs/plans/2026-12-20-web-cc-plugin-layer.md), mounted as a web-composition
 * row by scripts/web-cc-layer-probe.mjs.
 *
 * It contributes NOTHING to production services: it interrogates the live,
 * fully-composed web tree from inside the settled root context and stages every
 * assertion's outcome as JSON to `config.resultFile` (rewritten after each
 * step, so a watchdog kill still leaves the latest stage for the driver).
 *
 * Import discipline: this file imports ONLY node builtins. Anything it needs
 * from the tree it reads through `ctx.get(...)`, so it can be mounted from any
 * path without creating a second module instance of a host package.
 *
 * Overlay config:
 *   resultFile   absolute path of the staged JSON output
 *   fixtureName  the fixture manifest name (its overlay namespace is plugin-<name>)
 *   fixtureSkill kebab-case skill name the fixture ships
 *   deadlineMs   per-wait upper bound
 */

import { writeFileSync } from 'node:fs'

const POLL_MS = 250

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

/** Every component kind the web v1 surface must skip, with the reason fragment. */
const FORCED_SKIPS = ['mcpServers', 'hooks', 'agents', 'rules']

export async function apply(ctx, config) {
  const deadlineMs = config.deadlineMs ?? 60_000
  const fixtureName = config.fixtureName
  const overlayNs = `plugin-${fixtureName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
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

  try {
    // ---- 1. the plugin layer mounted the fixture -------------------------
    const ccPlugins = await waitService(ctx, 'ccPlugins', deadlineMs)
    const listed = ccPlugins.list()
    const fixture = listed.find(entry => entry.name === fixtureName)
    record('fixture_mounted', {
      pass: fixture !== undefined,
      listed: listed.map(entry => entry.name),
      reason: fixture === undefined ? `ccPlugins.list() lacks "${fixtureName}"` : undefined,
    })

    // ---- 2. the four forced skips carry the explicit disabled reason -----
    const skips = {}
    if (fixture !== undefined) {
      for (const kind of FORCED_SKIPS) {
        const component = fixture.components.find(entry => entry.kind === kind)
        const reasons = component?.reasons ?? []
        const disabledReason = reasons.find(reason => /disabled/i.test(reason))
        skips[kind] = {
          present: component !== undefined,
          skipped: component?.skipped ?? 0,
          loaded: component?.loaded ?? 0,
          reasons,
          pass: component !== undefined && component.loaded === 0 && component.failed === 0 && disabledReason !== undefined,
          reason: component === undefined
            ? `no ${kind} component result`
            : component.loaded > 0
              ? `${kind} loaded ${String(component.loaded)} despite the forced skip`
              : component.failed > 0
                ? `${kind} failed instead of being skipped`
                : disabledReason === undefined
                  ? `${kind} skipped without a "disabled" reason: ${JSON.stringify(reasons)}`
                  : undefined,
        }
      }
    }
    record('forced_skips', {
      pass: FORCED_SKIPS.every(kind => skips[kind]?.pass === true),
      components: skips,
      reason: FORCED_SKIPS.filter(kind => skips[kind]?.pass !== true).join(','),
    })

    // ---- 3. the overlay namespace: readable, pared, never a durable user --
    const settings = await waitService(ctx, 'settings', deadlineMs)
    const descriptors = settings.describe()
    const overlayDescriptor = descriptors.find(entry => entry.ns === overlayNs)
    const resolved = settings.get(overlayNs)
    record('settings_overlay', {
      pass: overlayDescriptor !== undefined
        && typeof resolved === 'object' && resolved !== null && resolved.agent !== undefined
        && overlayDescriptor.user === undefined,
      namespace: overlayNs,
      descriptorPresent: overlayDescriptor !== undefined,
      descriptorKeys: overlayDescriptor === undefined ? undefined : Object.keys(overlayDescriptor),
      hasUserField: overlayDescriptor === undefined ? undefined : overlayDescriptor.user !== undefined,
      resolved,
      allNamespaces: descriptors.map(entry => String(entry.ns)),
      settingsComponent: fixture?.components.find(entry => entry.kind === 'settings'),
      reason: overlayDescriptor === undefined
        ? `describe() lacks ${overlayNs}`
        : resolved?.agent === undefined
          ? `get(${overlayNs}) carries no agent value: ${JSON.stringify(resolved)}`
          : overlayDescriptor.user !== undefined
            ? `overlay descriptor carries a durable user field: ${JSON.stringify(overlayDescriptor.user)}`
            : undefined,
    })

    // ---- 4. actor-contract stays unregistered (subagents off) ------------
    const actorContract = descriptors.find(entry => entry.ns === 'actor-contract')
    record('actor_contract_absent', {
      pass: actorContract === undefined,
      namespaces: descriptors.map(entry => String(entry.ns)),
      reason: actorContract === undefined ? undefined : 'actor-contract is registered on the web lane',
    })

    // ---- 5. the plugin manager service is not mounted --------------------
    record('plugin_manager_absent', {
      pass: getService(ctx, 'ccPluginManager') === undefined,
      reason: getService(ctx, 'ccPluginManager') === undefined ? undefined : 'ccPluginManager is mounted',
    })

    // ---- 6. the fixture skill is in the session catalog with provenance --
    const skills = await waitService(ctx, 'skills', deadlineMs)
    const catalog = await skills.list({ cwd: process.cwd() })
    const skillNames = catalog.map(summary => summary.name)
    const fixtureSkill = config.fixtureSkill
    const summary = catalog.find(entry => entry.name === fixtureSkill)
    let skill = undefined
    let skillError
    try {
      skill = await skills.get(fixtureSkill, { cwd: process.cwd() })
    } catch (error) {
      skillError = String(error instanceof Error ? error.message : error)
    }
    const provider = skill?.provider ?? summary?.provider
    record('skill_catalog', {
      pass: summary !== undefined && typeof provider === 'string' && provider.includes('cc-plugin-loader'),
      fixtureSkill,
      catalogHasSkill: summary !== undefined,
      provider,
      path: skill?.path ?? summary?.path,
      skillError,
      reason: summary === undefined
        ? `skill catalog lacks "${fixtureSkill}"`
        : provider === undefined || !String(provider).includes('cc-plugin-loader')
          ? `skill provider is ${String(provider)} (expected cc-plugin-loader)`
          : undefined,
    })

    // ---- 6b. the shipped /dsh-cc-mode skill resolves through the loader ---
    const modeSkill = config.modeSkill
    if (modeSkill !== undefined) {
      const modeSummary = catalog.find(entry => entry.name === modeSkill)
      let modeDefinition = undefined
      let modeError
      try {
        modeDefinition = await skills.get(modeSkill, { cwd: process.cwd() })
      } catch (error) {
        modeError = String(error instanceof Error ? error.message : error)
      }
      const modeProvider = modeDefinition?.provider ?? modeSummary?.provider
      const modePath = modeDefinition?.path ?? modeSummary?.path
      record('mode_skill', {
        pass: modeSummary !== undefined
          && String(modeProvider).includes('cc-plugin-loader')
          && typeof modePath === 'string' && modePath.includes('dsh-cc-mode'),
        skill: modeSkill,
        catalogHasSkill: modeSummary !== undefined,
        provider: modeProvider,
        path: modePath,
        modeError,
        reason: modeSummary === undefined
          ? `${String(modeSkill)} missing from the session skill catalog`
          : String(modeProvider).includes('cc-plugin-loader') !== true
            ? `mode skill provider is ${String(modeProvider)}`
            : typeof modePath !== 'string' || !modePath.includes('dsh-cc-mode')
              ? `mode skill path is ${String(modePath)} (expected inside the dsh-cc-mode installation)`
              : undefined,
      })
    }

    // ---- 6c. the launch-dir project-scope enabledPlugins is inert --------
    record('project_scope_inert', {
      pass: !ccPlugins.list().some(entry => entry.name === 'project-only'),
      listed: ccPlugins.list().map(entry => entry.name),
      reason: ccPlugins.list().some(entry => entry.name === 'project-only')
        ? 'a project-scope enabledPlugins entry reached the user-scope web lane'
        : undefined,
    })

    // ---- 7. commands: registered, reserved ones skipped with a reason ----
    const commands = ccPlugins.listPluginCommands()
    const commandNames = commands.map(entry => entry.name)
    const reservedSkip = fixture === undefined
      ? undefined
      : (fixture.components.find(entry => entry.kind === 'commands')?.reasons ?? [])
        .find(reason => /reserved/i.test(reason))
    record('commands', {
      pass: commandNames.some(name => name.endsWith(':hello'))
        && commandNames.some(name => name.endsWith(':args'))
        && !commandNames.some(name => name.endsWith(':model'))
        && reservedSkip !== undefined,
      commandNames,
      reservedSkip,
      reason: !commandNames.some(name => name.endsWith(':hello'))
        ? 'the bare command did not register'
        : !commandNames.some(name => name.endsWith(':args'))
          ? 'the no-hint $ARGUMENTS command did not register'
          : commandNames.some(name => name.endsWith(':model'))
            ? 'the reserved "model" command registered despite reservedCommandNames'
            : reservedSkip === undefined
              ? 'no reserved-name skip reason in the commands tally'
              : undefined,
    })

    // ---- 8. no MCP connection was opened for the fixture -----------------
    const connections = getService(ctx, 'mcpConnections')
    const entries = connections !== undefined && typeof connections.entries === 'function'
      ? Array.from(connections.entries()).map(entry => String(entry?.[0] ?? entry?.name ?? entry))
      : []
    record('mcp_connections', {
      pass: !entries.some(name => name.includes('fixture-mcp')),
      connectionService: connections !== undefined,
      entries,
      reason: entries.some(name => name.includes('fixture-mcp'))
        ? `a fixture MCP connection was opened: ${JSON.stringify(entries)}`
        : undefined,
    })
  } catch (error) {
    result.failures.push({ step: 'abort', reason: String(error instanceof Error ? error.message : error) })
  }

  result.ok = result.failures.length === 0
  result.finishedAt = new Date().toISOString()
  stage()
  if (!result.ok) {
    throw new Error(`web-cc-layer probe failed: ${result.failures.map(failure => `${failure.step}: ${String(failure.reason)}`).join('; ')}`)
  }
}
