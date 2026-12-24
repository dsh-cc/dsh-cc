/**
 * W4 integration matrix: Design verification row 4 one-to-one
 * (docs/plans/2026-12-22-web-cc-serena-workspace-isolation.md §Verification 4)
 * against the W4 sentinel fixture (`tests/fixtures/sentinel-server.mjs`) and
 * the W2 rig (`tests/isolation-rig.ts`):
 *
 * 1. two agent-shaped in-memory sessions with different committed workspaces —
 *    each routed call lands on its own child (pid/cwd proof);
 * 2. workspace move (workingDirectory projection flip) re-routes the NEXT call;
 * 3. child restart keeps the composition surface stable;
 * 4. operator config edit between spawns lands on the next child (normalized
 *    copy content), never touching a live entry;
 * 5. m/ft schema drift is rejected at the call with the reconnect-hinted error;
 * 6. `/mcp reconnect` during a pinned in-flight call drains/errors with the
 *    write-indeterminate wording asserted verbatim;
 * 7. same-name remount with an unconfirmed child keeps accounting (exit
 *    observed via the app-scoped listener, tombstone lifts, record empties);
 * 8. deliberately slow backend — acquire covers spawn+handshake+proof while the
 *    request budget covers the call (attribution proven by timeouts).
 */

import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { apply, inject, name as pluginName } from '../src/index.ts'
import type { StdioConfig } from '../src/index.ts'
import type { McpConnectionsService } from '../src/registry.ts'
import { peekIsolationAccounting } from '../src/isolation-accounting.ts'
import {
  FingerprintMismatchError,
  PoolAcquireError,
  WriteIndeterminateError,
} from '../src/isolation-config.ts'
import { isolationChildHomeDir } from '../src/isolation-home.ts'
import {
  agentAtHeader,
  fixtureStdioConfig,
  isoStanza,
  makeAgent,
  mountRegistry,
  schemaFile,
  setSchemaUnits,
  subdir,
  tempDir,
  useDshHome,
} from './isolation-rig.ts'
import type { IsolationAgentLike } from '../src/isolation-session-workspace.ts'

/** W4's echo-pid/cwd sentinel server (plain node; .mjs needs no type stripping). */
const SENTINEL = fileURLToPath(new URL('./fixtures/sentinel-server.mjs', import.meta.url))

/** W2 rig's spawn config re-pointed at the W4 sentinel fixture (args replace the W2 fixture path). */
function sentinelConfig(
  env: Record<string, string> = {},
  iso: Parameters<typeof isoStanza>[0] = {},
  overrides: Partial<StdioConfig> = {},
): StdioConfig {
  return { ...fixtureStdioConfig(env, iso), args: [SENTINEL], ...overrides }
}

function registryOf(ctx: Context): McpConnectionsService {
  return ctx.get('mcpConnections') as McpConnectionsService
}

function entryState(ctx: Context, name: string): string | undefined {
  return registryOf(ctx).entries().find(entry => entry.name === name)?.state
}

function toolNames(ctx: Context): string[] {
  return ctx.tools.schemas().map(schema => schema.name)
}

/** The composition-owned surface for this server (name + description + input schema, in registration order). */
function mcpSurface(ctx: Context): string[] {
  return ctx.tools.schemas()
    .filter(schema => schema.name.startsWith('mcp__isosrv__'))
    .map(schema => JSON.stringify(schema))
    .sort()
}

function signal(): AbortSignal {
  return new AbortController().signal
}

function wsAgent(workspace: string): IsolationAgentLike {
  return agentAtHeader(workspace)
}

function parseText(result: Record<string, unknown>): string {
  const content = (result as { content: Array<{ type: string; text: string }> }).content
  return content[0]!.text
}

async function whoami(ctx: Context, agent: IsolationAgentLike): Promise<{ pid: number; cwd: string }> {
  const result = await registryOf(ctx).callTool('isosrv', 'whoami', {}, { agent, signal: signal() })
  return JSON.parse(parseText(result)) as { pid: number; cwd: string }
}

async function homeConfig(ctx: Context, agent: IsolationAgentLike): Promise<{ pid: number; home: string; configName: string; content: string | null }> {
  const result = await registryOf(ctx).callTool('isosrv', 'home_config', {}, { agent, signal: signal() })
  return JSON.parse(parseText(result)) as { pid: number; home: string; configName: string; content: string | null }
}

let bridgeCallSeq = 0

/** A routed call through the real bridged model-tool pipeline (agent carried in execution identity). */
async function whoamiViaBridge(ctx: Context, agent: IsolationAgentLike): Promise<{ pid: number; cwd: string }> {
  const result = await executeModelToolFixture(ctx, {
    callId: `w4-call-${++bridgeCallSeq}`,
    name: 'mcp__isosrv__whoami',
    arguments: {},
    signal: signal(),
    agent: agent as never,
  })
  expect(result.isError).toBe(false)
  const text = (result.content[0] as { type: string; text: string }).text
  return JSON.parse(text) as { pid: number; cwd: string }
}

/** A serena-shaped operator config: non-normalized values the home builder must rewrite. */
function writeOperatorConfig(path: string, revision: string): void {
  writeFileSync(path, [
    '# operator serena config (fixture)',
    `operator_revision: ${revision}`,
    'projects:',
    '  - /shared/other-workspace',
    "trusted_project_path_patterns: ['**']",
    'language_backend: JetBrains',
    'project_serena_folder_location: ~/.serena/projects/${project_name}',
    '',
  ].join('\n'))
}

const WRITE_INDETERMINATE_WORDING = 'the underlying write may be absent, partial, or fully applied; re-read the target before retrying'

let dsh: ReturnType<typeof useDshHome> | undefined
let ctx: Context | undefined

afterEach(async () => {
  if (ctx !== undefined) {
    try {
      await ctx.fiber.dispose()
    } catch {
      // Teardown failures surface in their own tests.
    }
    ctx = undefined
  }
  dsh?.restore()
  dsh = undefined
})

describe('row 4.1 — two in-memory sessions with different committed workspaces', () => {
  it('routes each session\'s calls to its own child (pid/cwd proof from the child itself)', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, sentinelConfig())
    const wsA = tempDir('dsh-iso-sessA-')
    const wsB = tempDir('dsh-iso-sessB-')
    const sessionA = agentAtHeader(wsA)
    const sessionB = agentAtHeader(wsB)

    const a1 = await whoamiViaBridge(ctx, sessionA)
    const b1 = await whoamiViaBridge(ctx, sessionB)
    expect(a1.cwd).toBe(wsA)
    expect(b1.cwd).toBe(wsB)
    expect(a1.pid).not.toBe(b1.pid)

    // Interleaved follow-ups keep landing on the same per-workspace child.
    expect(await whoamiViaBridge(ctx, sessionB)).toEqual(b1)
    expect(await whoamiViaBridge(ctx, sessionA)).toEqual(a1)
  }, 20_000)
})

describe('row 4.2 — workspace move re-routes the next call', () => {
  it('follows a workingDirectory projection flip on the very next routed call', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, sentinelConfig())
    const wsA = tempDir('dsh-iso-moveA-')
    const wsB = tempDir('dsh-iso-moveB-')
    let live = wsA
    // Header stays wsA: the live projection must win over the committed header.
    const session = makeAgent({
      workingDirectory: {},
      sessionProjections: { stateOf: (): unknown => live },
    }, wsA)

    const first = await whoamiViaBridge(ctx, session)
    expect(first.cwd).toBe(wsA)
    expect(first.pid).toBeTypeOf('number')

    live = wsB
    const second = await whoamiViaBridge(ctx, session)
    expect(second.cwd).toBe(wsB)
    expect(second.pid).not.toBe(first.pid)

    live = wsA
    const third = await whoamiViaBridge(ctx, session)
    expect(third).toEqual(first)
  }, 20_000)
})

describe('row 4.3 — child restart keeps the composition surface stable', () => {
  it('a crashed child is restarted by its supervisor under the identical registered surface', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, sentinelConfig({}, {}, { reconnect: { initialDelayMs: 40, maxDelayMs: 80, maxAttempts: 6 } }))
    const ws = tempDir('dsh-iso-restart-')
    const agent = wsAgent(ws)
    const before = await whoami(ctx, agent)
    const surfaceBefore = mcpSurface(ctx)
    expect(surfaceBefore.length).toBeGreaterThan(0)

    await registryOf(ctx).callTool('isosrv', 'restart_self', {}, { agent, signal: signal() })
    // During the reconnect window calls error retryably; wait for a fresh pid.
    const after = await vi.waitFor(async () => {
      const self = await whoami(ctx!, agent)
      expect(self.pid).not.toBe(before.pid)
      return self
    }, { timeout: 5_000, interval: 30 })
    expect(after.cwd).toBe(ws)
    // The composition surface was never rebuilt: same names, descriptions, schemas.
    expect(mcpSurface(ctx)).toEqual(surfaceBefore)
  }, 20_000)
})

describe('row 4.4 — operator config edit lands on the next child spawn, never a live entry', () => {
  it('copies the normalized operator config per key; an edit updates the next child only', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    const opDir = tempDir('dsh-iso-op-')
    const opPath = join(opDir, 'operator-serena.yml')
    writeOperatorConfig(opPath, 'one')
    await apply(ctx, sentinelConfig(
      { SENTINEL_CONFIG_NAME: 'serena_config.yml' },
      { configSource: opPath, configName: 'serena_config.yml' },
    ))
    const ws1 = tempDir('dsh-iso-op-ws1-')
    const ws2 = tempDir('dsh-iso-op-ws2-')
    const agent1 = wsAgent(ws1)

    const child1 = await homeConfig(ctx, agent1)
    expect(child1.home).toBe(isolationChildHomeDir('isosrv', ws1))
    expect(child1.configName).toBe('serena_config.yml')
    expect(typeof child1.content).toBe('string')
    const content1 = child1.content!
    // Normalized copy content (§4 rules 1, 3, 4 + metadata folder pin).
    expect(content1).toContain('operator_revision: one')
    expect(content1).toContain('projects: []')
    expect(content1).toContain('trusted_project_path_patterns: []')
    expect(content1).toContain('language_backend: LSP')
    expect(content1).toContain('project_serena_folder_location: $projectDir/.serena')
    expect(content1).not.toContain('/shared/other-workspace')
    expect(content1).not.toContain('JetBrains')
    expect(content1).not.toContain("['**']")
    // Copy-not-symlink: the in-home config is a regular file.
    const homeCopy = join(child1.home, child1.configName)
    expect(lstatSync(homeCopy).isFile()).toBe(true)
    expect(lstatSync(homeCopy).isSymbolicLink()).toBe(false)

    // Operator edits the source config between spawns.
    writeOperatorConfig(opPath, 'two')
    expect(readFileSync(opPath, 'utf8')).toContain("trusted_project_path_patterns: ['**']")

    // The live child's copy is untouched (the spawn-time copy is not re-read).
    const stillLive = await homeConfig(ctx, agent1)
    expect(stillLive.pid).toBe(child1.pid)
    expect(stillLive.content).toContain('operator_revision: one')
    expect(stillLive.content).not.toContain('operator_revision: two')

    // The next child spawned (another workspace) sees the edited config, normalized.
    const child2 = await homeConfig(ctx, wsAgent(ws2))
    expect(child2.pid).not.toBe(child1.pid)
    expect(child2.home).toBe(isolationChildHomeDir('isosrv', ws2))
    expect(child2.content).toContain('operator_revision: two')
    expect(child2.content).toContain('trusted_project_path_patterns: []')
    expect(child2.content).not.toContain("['**']")

    // The next child for the SAME workspace after /mcp reconnect also refreshes.
    await registryOf(ctx).reconnect('isosrv')
    const refreshed = await homeConfig(ctx, agent1)
    expect(refreshed.pid).not.toBe(child1.pid)
    expect(refreshed.content).toContain('operator_revision: two')
    expect(refreshed.content).toContain('projects: []')
  }, 30_000)
})

describe('row 4.5 — m/ft schema drift is rejected at the call', () => {
  it('closes the same-name changed schema with the reconnect-hinted error text', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    const dir = tempDir('dsh-iso-drift-')
    const schema = schemaFile(dir, 'm')
    await apply(ctx, sentinelConfig({ SENTINEL_SCHEMA_FILE: schema }))
    // Surface snapshot captured at mount (find_symbol schema: unit m). The
    // backend schema flips before this workspace's first child spawns (ft).
    setSchemaUnits(schema, 'ft')
    const ws = subdir(dir, 'ws')

    const error = await registryOf(ctx).callTool('isosrv', 'find_symbol', { query: 'q', unit: 'm' }, { agent: wsAgent(ws), signal: signal() }).catch(e => e)
    expect(error).toBeInstanceOf(FingerprintMismatchError)
    const message = String((error as Error).message)
    expect(message).toContain('find_symbol')
    expect(message).toContain(ws)
    expect(message).toContain("surface snapshot differs from the child's schema — /mcp reconnect refreshes")

    // The hint is actionable: /mcp reconnect re-snapshots against the ft backend.
    await registryOf(ctx).reconnect('isosrv')
    const ok = await registryOf(ctx).callTool('isosrv', 'find_symbol', { query: 'q', unit: 'ft' }, { agent: wsAgent(ws), signal: signal() })
    const text = parseText(ok)
    expect(text).toContain('unit=ft')
    expect(text).toContain(`cwd=${ws}`)
  }, 25_000)
})

describe('row 4.6 — /mcp reconnect during a pinned in-flight call', () => {
  it('drains bounded, errors the hold-out with the write-indeterminate wording verbatim, and re-bootstraps', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, sentinelConfig({ SENTINEL_SLOW_MS: '1500' }, { drainTimeoutMs: 150 }))
    const ws = tempDir('dsh-iso-drain-')
    const agent = wsAgent(ws)
    const warm = await whoami(ctx, agent)

    // Attach the rejection handler before replay so the drain-window error is never unhandled.
    const inFlight = registryOf(ctx).callTool('isosrv', 'slow_op', { ms: 1500 }, { agent, signal: signal() }).catch(e => e)
    await new Promise(done => setTimeout(done, 100))
    const started = Date.now()
    await registryOf(ctx).reconnect('isosrv')
    // The bounded drain held the reconnect for the drain window.
    expect(Date.now() - started).toBeGreaterThanOrEqual(100)

    const error = await inFlight
    expect(error).toBeInstanceOf(WriteIndeterminateError)
    expect(String((error as Error).message)).toContain(WRITE_INDETERMINATE_WORDING)

    // The reconnect re-owned the surface and serves a fresh child for the key.
    expect(toolNames(ctx)).toContain('mcp__isosrv__find_symbol')
    const fresh = await whoami(ctx, agent)
    expect(fresh.pid).not.toBe(warm.pid)
    expect(fresh.cwd).toBe(ws)
  }, 25_000)
})

describe('row 4.7 — same-name remount with an unconfirmed child keeps accounting', () => {
  it('the app-scoped record survives fiber disposal, the exit is observed on the remount, the tombstone lifts and the record empties', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    const env = { SENTINEL_STAY_ALIVE: '1', SENTINEL_IGNORE_SIGTERM: '1' }
    const config = sentinelConfig(env, { acquireTimeoutMs: 20_000, drainTimeoutMs: 100 })
    const fiber1 = ctx.plugin({ name: pluginName, inject, apply }, config)
    await fiber1
    expect(entryState(ctx, 'isosrv')).toBe('ready')
    const ws = tempDir('dsh-iso-remount-')
    const agent = wsAgent(ws)
    const child = await whoami(ctx, agent)
    const pid1 = child.pid

    await fiber1.dispose()
    // Registry entry removed on dispose; the app-scoped accounting record
    // SURVIVES (quarantine + tombstone held past the fiber, mid-ladder).
    await vi.waitFor(() => {
      const record = peekIsolationAccounting(ctx![Context.root], 'isosrv')
      expect(record).toBeDefined()
      expect(record!.claims).toBe(0)
      expect(`${record!.quarantine.size}|${record!.tombstones.size}`).toBe('1|1')
      expect(() => process.kill(pid1, 0)).not.toThrow() // SIGTERM ignored; the child is wedged
    }, { timeout: 2_000, interval: 25 })

    // Same-name remount: the new fiber inherits counters/tombstones, re-arms
    // the app-scoped exit observation/kill ladder, and serves a fresh child.
    const fiber2 = ctx.plugin({ name: pluginName, inject, apply }, config)
    await fiber2
    expect(entryState(ctx, 'isosrv')).toBe('ready')
    await vi.waitFor(() => {
      expect(() => process.kill(pid1, 0)).toThrow()
      const record = peekIsolationAccounting(ctx![Context.root], 'isosrv')
      expect(`${record!.quarantine.size}|${record!.tombstones.size}`).toBe('0|0')
    }, { timeout: 20_000, interval: 50 })

    const pid2 = (await whoami(ctx, agent)).pid
    expect(pid2).not.toBe(pid1)
    await fiber2.dispose()
    // The record releases only when the name has no live reservation and is empty.
    await vi.waitFor(() => {
      expect(peekIsolationAccounting(ctx![Context.root], 'isosrv')).toBeUndefined()
    }, { timeout: 25_000, interval: 50 })
  }, 60_000)
})

describe('row 4.8 — deliberately slow backend: acquire vs request budget attribution', () => {
  it('acquireTimeoutMs bounds spawn+handshake+proof while toolCallTimeoutMs is much larger (attribution by elapsed time)', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    // Slow handshake (1500ms) vs acquisition budget 300ms vs request budget 5000ms.
    await apply(ctx, sentinelConfig({ SENTINEL_START_DELAY_MS: '1500' }, { acquireTimeoutMs: 300 }, { toolCallTimeoutMs: 5_000 }))
    const ws = tempDir('dsh-iso-slow-acquire-')
    const started = Date.now()
    const error = await whoami(ctx, wsAgent(ws)).catch(e => e)
    const elapsed = Date.now() - started
    expect(error).toBeInstanceOf(PoolAcquireError)
    expect(String((error as Error).message)).toContain('acquisition budget expired')
    // ~300ms: past the acquisition budget, far below the 1500ms handshake and
    // the 5000ms request budget — the acquisition timer fired first.
    expect(elapsed).toBeGreaterThanOrEqual(250)
    expect(elapsed).toBeLessThan(1_000)
  }, 20_000)

  it('toolCallTimeoutMs bounds the call while acquireTimeoutMs is much larger (attribution by elapsed time)', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    // Slow call (1500ms) vs request budget 250ms vs acquisition budget 5000ms.
    await apply(ctx, sentinelConfig({ SENTINEL_SLOW_MS: '1500' }, { acquireTimeoutMs: 5_000 }, { toolCallTimeoutMs: 250 }))
    const ws = tempDir('dsh-iso-slow-call-')
    const agent = wsAgent(ws)
    await whoami(ctx, agent) // warm: acquisition already paid and ready
    const started = Date.now()
    const error = await registryOf(ctx).callTool('isosrv', 'slow_op', {}, { agent, signal: signal() }).catch(e => e)
    const elapsed = Date.now() - started
    expect(error).toBeInstanceOf(WriteIndeterminateError)
    expect(String((error as Error).message)).toContain(WRITE_INDETERMINATE_WORDING)
    // ~250ms: past the request budget, far below the 1500ms backend delay and
    // the 5000ms acquisition budget — the request timer fired first.
    expect(elapsed).toBeGreaterThanOrEqual(200)
    expect(elapsed).toBeLessThan(1_000)
  }, 20_000)
})
