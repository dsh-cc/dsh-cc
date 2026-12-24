/**
 * Layer A surface owner for workspace-isolated MCP servers (Design §3 Layer
 * A): at activation, the ONE home builder builds the scratch home, one
 * bootstrap child pins the scratch project dir, `tools/list` runs, the
 * `expectTools ⊆ filtered-surface` liveness gate and the `denyTools` hard
 * filter apply, the binding proof holds against the scratch root, the one
 * static tool generation registers, and the bootstrap child is killed inside
 * 60 s (budget BUDGET_MS) with the `_bootstrap` reservation on the accounting
 * owner. The surface rebuilds only on dispose/HMR/reconnect — never per
 * workspace. A failed bootstrap disposes any partial generation (no partial
 * surface).
 *
 * @module
 */

import { existsSync, mkdirSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { StdioConfig } from './index.ts'
import { canonicalizeWorkspaceKey, captureToolFingerprints } from './isolation-binding.ts'
import type { IsolationAccountingRecord, QuarantinedChild } from './isolation-accounting.ts'
import { confirmChildExit, releaseCapacity, reserveCapacity, retireChild, waitForChange } from './isolation-accounting.ts'
import { BOOTSTRAP_KILL_BUDGET_MS } from './isolation-config.ts'
import type { ResolvedIsolationConfig } from './isolation-config.ts'
import {
  ISOLATION_BOOTSTRAP_KEY,
  type StagedHomeBuild,
  commitStagedHome,
  discardStagedHome,
  expandSentinels,
  isolationBootstrapProjectDir,
  prepareStagedHome,
} from './isolation-home.ts'
import { assertGeneration, expandHomeLinks, rawToolNames, spawnIsolatedChild } from './isolation-spawn.ts'
import type { SpawnTrack } from './isolation-spawn.ts'
import { emptyToolGeneration, syncTools } from './tools.ts'
import type { ToolBridgeOptions, ToolGeneration } from './tools.ts'

/** Dependencies for one Layer A run (pool-captured). */
export interface BootstrapDeps {
  ctx: Context
  config: StdioConfig
  iso: ResolvedIsolationConfig
  record: IsolationAccountingRecord
  root: Context
  /** Sanitized base args (already `--project-from-cwd`-stripped). */
  args: string[]
  label: string
}

/** The live Layer A surface plus the identity data Layer C compares against. */
export interface IsolationSurface {
  surface: ToolGeneration
  names: Set<string>
  fingerprints: Map<string, string>
}

/**
 * Run the Layer A bootstrap for the CURRENT accounting generation. Throws on
 * every mount-failure class (skip-with-warn semantics upstream decides);
 * never leaves a partial surface or a stranded reservation (creation-class
 * 9c semantics on prep errors, §3a.2–3 retirement on process-present errors).
 * @param deps - pool-captured dependencies.
 * @param executorFactory - the routing executor factory the surface builds with.
 * @returns the registered surface and its post-filter identity data.
 */
export async function runLayerABootstrap(
  deps: BootstrapDeps,
  executorFactory: NonNullable<ToolBridgeOptions['executorFactory']>,
): Promise<IsolationSurface> {
  const { ctx, config, iso, record, root, args, label } = deps
  const g = record.generation
  const scratchDir = isolationBootstrapProjectDir(config.serverName)
  mkdirSync(scratchDir, { recursive: true })
  const wsKey = await canonicalizeWorkspaceKey(scratchDir)
  assertGeneration(record, g, label)

  // `_bootstrap` reservation, single-flight per key: a stale tombstone of a
  // wedged earlier bootstrap blocks this mount until its exit confirms; the
  // reservation counts against maxChildren (§3 Layer A).
  const bootstrapDeadline = Date.now() + iso.acquireTimeoutMs
  await waitTombstoneClear(record, ISOLATION_BOOTSTRAP_KEY, bootstrapDeadline)
  while (!reserveCapacity(record, iso.maxChildren)) {
    await waitForChange(record, new AbortController().signal, bootstrapDeadline)
    if (Date.now() >= bootstrapDeadline) {
      throw new Error(`${label}: Layer A bootstrap capacity exhausted (${iso.maxChildren} live children) — a wedged quarantine holds every slot`)
    }
  }

  // The scratch home comes from the ONE home builder (§3 Layer A): staged
  // build, generation-fenced single-synchronous-step commit (§3a.8a).
  const expandedSource = iso.configSource === undefined ? undefined : expandSentinels(iso.configSource)
  let build: StagedHomeBuild | undefined
  try {
    build = await prepareStagedHome({
      serverName: config.serverName,
      key: ISOLATION_BOOTSTRAP_KEY,
      generation: g,
      ...(expandedSource !== undefined && existsSync(expandedSource) ? { configSource: expandedSource } : {}),
      ...(iso.configName !== undefined ? { configName: iso.configName } : {}),
      homeLinks: expandHomeLinks(iso.homeLinks),
    })
    assertGeneration(record, g, label)
    commitStagedHome(build)
  } catch (error) {
    // Prep failure / fence: cancel the build (staging cleanup) and release
    // the `_bootstrap` reservation synchronously — no process ever existed
    // for it (creation class 9c semantics applied to Layer A).
    if (build !== undefined) discardStagedHome(build)
    releaseCapacity(record)
    throw error
  }

  const id = Symbol(ISOLATION_BOOTSTRAP_KEY)
  const track: SpawnTrack = { client: undefined, pid: null }
  // Exit closure wired BEFORE spawn (non-fiber): tolerate an exit racing the
  // retire step (confirmed immediately at quarantine time).
  const exitState = { observed: false, quarantined: false }
  const wiring = {
    onExit: (): void => {
      exitState.observed = true
      if (exitState.quarantined) confirmChildExit(root, record, id)
    },
  }
  let surface: ToolGeneration | undefined
  try {
    // The bootstrap child pins the SCRATCH PROJECT dir as its workspace key
    // and lives in the `_bootstrap` home (never a workspace key's home).
    const listed = await spawnIsolatedChild({ ctx, config, iso, args, label }, wsKey, track, wiring, ISOLATION_BOOTSTRAP_KEY)
    assertGeneration(record, g, label)

    const names = rawToolNames(listed)
    const surfaceNames = new Set([...names].filter(name => !iso.denyTools.has(name)))
    // expectTools ⊆ surface: the hard liveness gate (REPL-collapse probe).
    for (const expected of iso.expectTools) {
      if (!surfaceNames.has(expected)) {
        throw new Error(
          `${label}: expectTools gate failed at mount — "${expected}" is absent from the filtered surface (${[...surfaceNames].join(', ') || '(empty)'}) — the server likely collapsed to a REPL-only surface; mount fails loudly (skip-with-warn, Design §6)`,
        )
      }
    }
    const surfaceFingerprints = new Map([...captureToolFingerprints(config.serverName, listed)].filter(([name]) => surfaceNames.has(name)))
    // Register the one static tool generation (§3 Layer A; tools.ts:261,270)
    // with the denyTools hard filter and Layer-C-routing executors.
    const opts: ToolBridgeOptions = {
      registrationFailure: config.failOnStartupError ? 'throw' : 'contain',
      serverName: config.serverName,
      toolCallTimeoutMs: config.toolCallTimeoutMs,
      executorFactory,
      rawToolFilter: tool => !iso.denyTools.has((tool as { name?: unknown }).name as string),
    }
    surface = await syncTools(track.client!, ctx, opts, emptyToolGeneration())
    // §3a.8: a teardown that fired mid-registration takes precedence; the
    // just-built generation is disposed below rather than leaked.
    assertGeneration(record, g, label)
    ctx.logger.debug(`${label}: isolation surface registered — ${surfaceNames.size} tools after the deny filter; resources/prompts bridging intentionally skipped for isolated servers (Design §3 Layer B)`)

    // Kill the bootstrap child (budget 60 s; failure ⇒ skip-with-warn mount
    // failure with the reservation held in quarantine until exit confirms).
    retireBootstrapChild(deps, id, track, exitState)
    const killDeadline = Date.now() + BOOTSTRAP_KILL_BUDGET_MS
    while (!exitState.observed) {
      if (Date.now() >= killDeadline) {
        throw new Error(`${label}: bootstrap child did not exit within ${BOOTSTRAP_KILL_BUDGET_MS}ms — mount fails (skip-with-warn); the _bootstrap reservation stays quarantined until its exit confirms`)
      }
      await waitForChange(record, new AbortController().signal, killDeadline)
    }
    return { surface, names: surfaceNames, fingerprints: surfaceFingerprints }
  } catch (error) {
    if (surface !== undefined) for (const dispose of surface.disposers.values()) dispose()
    if (track.client !== undefined && track.pid !== null) {
      // Process-present failure ⇒ the `_bootstrap` reservation retires per
      // §3a.2–3 with its tombstone (Design §6 bootstrap row).
      retireBootstrapChild(deps, id, track, exitState)
    } else {
      if (track.client !== undefined) void track.client.close().catch(() => {})
      releaseCapacity(record)
    }
    throw error
  }
}

/** Retire the bootstrap child into quarantine under its `_bootstrap` tombstone, confirming a pre-observed exit immediately. */
function retireBootstrapChild(deps: BootstrapDeps, id: symbol, track: SpawnTrack, exitState: { observed: boolean; quarantined: boolean }): void {
  exitState.quarantined = true
  const client = track.client!
  const child: QuarantinedChild = {
    id,
    key: ISOLATION_BOOTSTRAP_KEY,
    label: `${deps.label} _bootstrap`,
    pid: track.pid,
    close: () => { void client.close().catch(() => {}) },
    exited: exitState.observed,
    timers: [],
  }
  retireChild(deps.record, child)
  if (exitState.observed) confirmChildExit(deps.root, deps.record, id)
}

/** Tombstone wait for the bootstrap's own keyed reservation. */
async function waitTombstoneClear(record: IsolationAccountingRecord, key: string, deadline: number): Promise<void> {
  while (record.tombstones.has(key) && Date.now() < deadline) {
    await waitForChange(record, new AbortController().signal, deadline)
  }
}
