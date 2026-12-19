/**
 * web-probe-plugin.mjs — the §D5 Boot-B in-process probe
 * (docs/plans/2026-12-18-web-single-plugin-bundle.md, D5 "Boot B").
 *
 * Mounted by scripts/smoke-web-boot.mjs through the Boot-B `patchFiles`
 * overlay. It contributes NO substitute production services: its only job is
 * to interrogate the live, fully-installed web profile from inside the
 * settled root context and stage every assertion's outcome as structured
 * JSON to `config.resultFile` (rewritten after each step, so a watchdog kill
 * still leaves the latest stage on disk for the orchestrator to print).
 *
 * Overlay config (written by the orchestrator):
 *   resultFile   absolute path of the staged JSON output
 *   mode         'full'   → §D5 Boot-B steps 1-4 (inventory, session, both
 *                           prompt assemblies, concrete permission denial)
 *                'sqlite' → step 5 (the DSH_CC_SQLITE_STORE=sqlite opt-in
 *                           flip: sqlite persistence active, jsonl not)
 *   cliBin       harness CLI entry used to resolve `@deepseek-ai/dsh-tools`
 *                through the SAME install anchor the booted tree resolved
 *                against (module-identity-safe ToolStep capture)
 *   workspace    pre-created directory used as the cwd of the test session
 *   tupleDeadlineMs / serviceDeadlineMs   per-wait upper bounds
 *   stubCollision  when true, step 1 still runs but the stage is recorded
 *                  for evidence even though include:session-controller is
 *                  expected to be failed (the orchestrator owns the verdict)
 *
 * The apply() throws when any assertion failed, so the boot log carries the
 * failure too; the structured file remains the orchestrator's source of
 * truth either way.
 */

const DEFAULT_TUPLE_DEADLINE_MS = 60_000
const DEFAULT_SERVICE_DEADLINE_MS = 60_000
const POLL_MS = 300

/** The six §D5 Boot-B tuple expectations: include-prefixed entry id → module name. */
const INVENTORY_TUPLES = [
  ['include:settings-cc', '@dsh-cc/settings/cascade'],
  ['include:permission-rules', '@dsh-cc/permission-rules'],
  ['include:command-permissions', '@dsh-cc/command-permissions'],
  ['include:tools-cc', '@dsh-cc/tools'],
  ['include:schedule', '@deepseek-ai/dsh-schedule'],
  ['include:session-controller', '@deepseek-ai/dsh-api-session-controller'],
]

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function getService(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/** Poll for a service that plugin load order has not promised yet at apply() time. */
async function waitService(ctx, name, deadlineMs) {
  const deadline = Date.now() + deadlineMs
  for (;;) {
    const service = getService(ctx, name)
    if (service !== undefined) return service
    if (Date.now() >= deadline) throw new Error(`service "${name}" was not available within ${deadlineMs}ms`)
    await sleep(POLL_MS)
  }
}

/** Evaluate the six §D5 tuples against one inventory snapshot; an array of per-tuple verdicts. */
function evaluateTuples(snapshot) {
  const entries = snapshot?.entries ?? []
  return INVENTORY_TUPLES.map(([entryId, moduleName]) => {
    const matches = entries.filter(entry => entry.entryId === entryId)
    if (matches.length !== 1) {
      return { entryId, moduleName, pass: false, reason: `expected EXACTLY ONE loader entry with id ${entryId}, found ${String(matches.length)}` }
    }
    const [entry] = matches
    if (entry.enabled !== true) return { entryId, moduleName, pass: false, reason: 'entry is not enabled', entry }
    if (entry.fiberPhase !== 'active') return { entryId, moduleName, pass: false, reason: `fiberPhase is ${String(entry.fiberPhase)}, expected 'active'`, entry }
    if (entry.moduleName !== moduleName) {
      return { entryId, moduleName, pass: false, reason: `moduleName is ${String(entry.moduleName)}, expected ${moduleName}`, entry }
    }
    return { entryId, moduleName, pass: true }
  })
}

/** Poll the inventory until every tuple passes or the deadline stamps the last verdict. */
async function assertInventory(ctx, config) {
  const gateway = await waitService(ctx, 'pluginInventory', config.serviceDeadlineMs)
  const deadline = Date.now() + config.tupleDeadlineMs
  let verdicts = []
  let snapshot
  for (;;) {
    snapshot = await gateway.list()
    verdicts = evaluateTuples(snapshot)
    if (verdicts.every(verdict => verdict.pass)) {
      return { pass: true, verdicts, entryCount: snapshot.entries.length }
    }
    if (Date.now() >= deadline) {
      const entries = (snapshot.entries ?? []).map(entry => ({
        entryId: entry.entryId,
        moduleName: entry.moduleName,
        enabled: entry.enabled,
        fiberPhase: entry.fiberPhase,
        ...(entry.diagnostic === undefined ? {} : { diagnostic: entry.diagnostic }),
      }))
      return { pass: false, verdicts, entries }
    }
    await sleep(POLL_MS)
  }
}

/** Step 1 projection used by the sqlite opt-in boot (§D5 Boot-B step 5). */
async function assertSqliteFlip(ctx, config) {
  const gateway = await waitService(ctx, 'pluginInventory', config.serviceDeadlineMs)
  const deadline = Date.now() + config.tupleDeadlineMs
  let snapshot
  const read = () => {
    const entries = snapshot?.entries ?? []
    const sqlite = entries.filter(entry => entry.entryId === 'include:session-persistence-sqlite')
    const jsonl = entries.filter(entry => entry.entryId === 'include:session-persistence-jsonl')
    return {
      sqliteActive: sqlite.length === 1 && sqlite[0].enabled === true && sqlite[0].fiberPhase === 'active',
      jsonlActive: jsonl.some(entry => entry.enabled === true && entry.fiberPhase === 'active'),
      sqlite: sqlite.map(({ entryId, moduleName, enabled, fiberPhase }) => ({ entryId, moduleName, enabled, fiberPhase })),
      jsonl: jsonl.map(({ entryId, moduleName, enabled, fiberPhase }) => ({ entryId, moduleName, enabled, fiberPhase })),
    }
  }
  for (;;) {
    snapshot = await gateway.list()
    const state = read()
    if (state.sqliteActive && !state.jsonlActive) return { pass: true, ...state }
    if (Date.now() >= deadline) return { pass: false, ...state }
    await sleep(POLL_MS)
  }
}

/** Resolve the SAME `@deepseek-ai/dsh-tools/pipeline` instance the booted tree used. */
async function importToolStep(cliBin) {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const requireFromCli = createRequire(pathToFileURL(cliBin).href)
  const pipelinePath = requireFromCli.resolve('@deepseek-ai/dsh-tools/pipeline')
  const pipeline = await import(pathToFileURL(pipelinePath).href)
  if (typeof pipeline.ToolStep?.capture !== 'function') {
    throw new Error(`@deepseek-ai/dsh-tools/pipeline resolved at ${pipelinePath} does not export ToolStep.capture`)
  }
  return pipeline.ToolStep
}

/**
 * §D5 Boot-B steps 2-4 on the settled root context. Steps run in order and
 * every step's recorded outcome is staged before the next starts.
 */
export default async function webProbe(ctx, config) {
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { dirname } = await import('node:path')

  const tupleDeadlineMs = config.tupleDeadlineMs ?? DEFAULT_TUPLE_DEADLINE_MS
  const serviceDeadlineMs = config.serviceDeadlineMs ?? DEFAULT_SERVICE_DEADLINE_MS
  const result = {
    probe: 'web-probe',
    mode: config.mode,
    startedAt: new Date().toISOString(),
    steps: {},
    failures: [],
    ok: false,
  }
  const stage = () => {
    mkdirSync(dirname(config.resultFile), { recursive: true })
    writeFileSync(config.resultFile, JSON.stringify(result, null, 2) + '\n')
  }
  const record = (step, outcome) => {
    result.steps[step] = outcome
    if (!outcome.pass) result.failures.push({ step, reason: outcome.reason ?? outcome.error ?? 'assertion failed' })
    stage()
  }

  try {
    if (config.mode === 'sqlite') {
      const state = await assertSqliteFlip(ctx, { tupleDeadlineMs, serviceDeadlineMs })
      record('sqlite', {
        ...state,
        ...(state.pass ? {} : {
          reason: 'DSH_CC_SESSION_STORE=sqlite boot must activate include:session-persistence-sqlite and must NOT activate include:session-persistence-jsonl',
        }),
      })
    } else if (config.mode === 'full') {
      // step 1 — plugin inventory tuples.
      const inventory = await assertInventory(ctx, { tupleDeadlineMs, serviceDeadlineMs })
      record('inventory', {
        ...inventory,
        ...(inventory.pass ? {} : { reason: 'one or more §D5 include tuples are missing or not active' }),
      })
      if (!inventory.pass) throw new Error('probe aborted after step 1 (inventory assertions failed)')

      // step 2 — session creation on the real controller.
      try {
        const controller = await waitService(ctx, 'sessionController', serviceDeadlineMs)
        const created = await controller.create({ cwd: config.workspace })
        record('session', { pass: typeof created?.sessionId === 'string' && created.sessionId.length > 0, sessionId: created?.sessionId })
      } catch (error) {
        record('session', { pass: false, error: String(error instanceof Error ? error.message : error) })
        throw error
      }

      // step 3 — prompt assembly on the standard AND minimal preset scopes.
      // This plugin carries no static `inject` list, so cordis's reflect proxy
      // rejects BARE property dereferences (`ctx.agentPresets`, `ctx.settings`)
      // with `cannot get property "<name>" without inject` — that guard is
      // inject-declaration-based, not realm-based. `ctx.get(name)` is the
      // unchecked read and is what every step here uses; the services are
      // mounted concurrently with this entry, so each read is wrapped in
      // waitService.
      const assemble = { pass: true, presets: {} }
      try {
        const ToolStep = await importToolStep(config.cliBin)
        const agents = await waitService(ctx, 'agents', serviceDeadlineMs)
        const presets = await waitService(ctx, 'agentPresets', serviceDeadlineMs)
        const systemPrompt = await waitService(ctx, 'systemPrompt', serviceDeadlineMs)
        for (const preset of ['standard', 'minimal']) {
          try {
            const handle = await agents.create({
              sessionId: `web-probe-${preset}`,
              setup: agentCtx => presets.mount(agentCtx, preset).then(() => undefined),
            })
            try {
              const tools = ctx.get('tools')
              const assembly = await systemPrompt.assemble({
                scope: handle.agent,
                agent: handle.agent,
                toolStep: ToolStep.capture(tools, handle.agent),
              })
              assemble.presets[preset] = {
                pass: true,
                ...(Array.isArray(assembly?.sections) ? { sections: assembly.sections.length } : {}),
              }
            } finally {
              await handle.dispose?.()
            }
          } catch (error) {
            assemble.pass = false
            assemble.presets[preset] = { pass: false, error: String(error instanceof Error ? error.message : error) }
          }
        }
      } catch (error) {
        assemble.pass = false
        assemble.error = String(error instanceof Error ? error.message : error)
      }
      record('assemble', assemble)

      // step 4 — the concrete permission denial through the real waterfall.
      try {
        const settings = await waitService(ctx, 'settings', serviceDeadlineMs)
        await settings.update('permissions', { deny: ['Bash'] })
        let nextCalled = false
        const exec = {
          name: 'Bash',
          arguments: { command: 'ls' },
          callId: 'c1',
          signal: new AbortController().signal,
        }
        const decision = await ctx.waterfall('tools/pre-execute', exec, async () => {
          nextCalled = true
          return { kind: 'allow' }
        })
        record('deny', {
          pass: decision?.kind === 'deny' && !nextCalled,
          kind: decision?.kind,
          nextCalled,
          reason: decision?.kind === 'deny'
            ? String(decision.reason ?? '')
            : `expected kind 'deny' with next uncalled, got ${JSON.stringify(decision?.kind)} (next ${nextCalled ? 'WAS' : 'was not'} called)`,
        })
      } catch (error) {
        record('deny', { pass: false, error: String(error instanceof Error ? error.message : error) })
      }
    } else {
      record('config', { pass: false, reason: `unknown probe mode ${JSON.stringify(config.mode)}` })
    }
  } catch (error) {
    result.failures.push({ step: 'abort', reason: String(error instanceof Error ? error.message : error) })
    stage()
  }

  result.ok = result.failures.length === 0
  result.finishedAt = new Date().toISOString()
  stage()
  if (!result.ok) {
    throw new Error(`web-probe failed: ${result.failures.map(failure => `${failure.step}: ${failure.reason}`).join('; ')}`)
  }
}
