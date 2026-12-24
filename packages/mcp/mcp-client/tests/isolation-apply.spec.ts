/**
 * Layer A mount/apply behavior for workspace-isolated servers (Design
 * verification row 3 + hazard-1's remount trace): bootstrap gates, the deny
 * filter on the surface AND the registry path, m/ft fingerprint drift
 * classes, disconnect/reconnect semantics, deferred bootstrap, the
 * `_bootstrap` reservation, and the remount-mid-ladder accounting trace.
 */

import { createWriteStream } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { apply, inject, name as pluginName } from '../src/index.ts'
import type { StdioConfig } from '../src/index.ts'
import type { McpConnectionsService } from '../src/registry.ts'
import { peekIsolationAccounting } from '../src/isolation-accounting.ts'
import { FingerprintMismatchError, UnknownIsoToolError, WorkspaceResolutionError } from '../src/isolation-config.ts'
import { BindingProofError } from '../src/isolation-binding.ts'
import {
  agentAtHeader,
  fixtureStdioConfig,
  isoStanza,
  makeAgent,
  makeFifo,
  mountRegistry,
  schemaFile,
  setSchemaUnits,
  subdir,
  tempDir,
  useDshHome,
} from './isolation-rig.ts'
import type { IsolationAgentLike } from '../src/isolation-session-workspace.ts'

const BOOTSTRAP_READY_POLL = { timeout: 6_000, interval: 25 } as const

function registryOf(ctx: Context): McpConnectionsService {
  return ctx.get('mcpConnections') as McpConnectionsService
}

function entryState(ctx: Context, name: string): string | undefined {
  return registryOf(ctx).entries().find(entry => entry.name === name)?.state
}

function toolNames(ctx: Context): string[] {
  return ctx.tools.schemas().map(schema => schema.name)
}

/** The denial trio as they would appear on the bridge surface (post-deny ⇒ absent). */
const DENIED_PUBLIC = ['mcp__isosrv__query_project', 'mcp__isosrv__list_queryable_projects', 'mcp__isosrv__serena_repl']

function signal(): AbortSignal {
  return new AbortController().signal
}

async function whoami(ctx: Context, agent: IsolationAgentLike): Promise<{ pid: number; cwd: string }> {
  const result = await registryOf(ctx).callTool('isosrv', 'whoami', {}, { agent, signal: signal() })
  const text = ((result as Record<string, unknown>).content as Array<{ text: string }>)[0]!.text
  return JSON.parse(text) as { pid: number; cwd: string }
}

function wsAgent(workspace: string): IsolationAgentLike {
  return agentAtHeader(workspace)
}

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

describe('Layer A mount (happy path + surface shape)', () => {
  it('mounts, filters the deny trio from the registered surface, and routes registry { agent } calls', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, fixtureStdioConfig({}))
    expect(entryState(ctx, 'isosrv')).toBe('ready')
    const names = toolNames(ctx)
    expect(names).toContain('mcp__isosrv__find_symbol')
    expect(names).toContain('mcp__isosrv__initial_instructions')
    // denyTools removes names even when the bootstrap child lists them (§1/§4).
    for (const denied of DENIED_PUBLIC) expect(names).not.toContain(denied)
    // Routing proof: the workspace-keyed child ran inside THAT workspace.
    const ws = tempDir('dsh-iso-mount-')
    const self = await whoami(ctx, wsAgent(ws))
    expect(self.cwd).toBe(ws)
    // Resources/prompts bridging is skipped for isolated servers (§3 Layer B).
    expect(names).not.toContain('mcp__isosrv__list_mcp_resources')
    expect(names).not.toContain('mcp__isosrv__read_mcp_resource')
  }, 20_000)

  it('routes the bridged executor through the execution-identity async-local', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, fixtureStdioConfig({}))
    const ws = tempDir('dsh-iso-bridged-')
    const result = await executeModelToolFixture(ctx, {
      callId: 'call-1',
      name: 'mcp__isosrv__whoami',
      arguments: {},
      signal: signal(),
      agent: wsAgent(ws) as never,
    })
    expect(result.isError).toBe(false)
    const text = (result.content[0] as { type: string; text: string }).text
    expect(JSON.parse(text).cwd).toBe(ws)
  }, 20_000)

  it('fails closed on a bridged call without execution identity (no fallback spawn)', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, fixtureStdioConfig({}))
    const definition = ctx.tools.get('mcp__isosrv__whoami')!
    await expect(definition.execute({}, { signal: signal() } as never)).rejects.toThrow(WorkspaceResolutionError)
  }, 20_000)
})

describe('Layer A bootstrap gates (§3 Layer A, §6 failure rows)', () => {
  it('expectTools gate: a collapsed (REPL-only) surface fails the mount loudly with no partial surface', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, fixtureStdioConfig({ FIXTURE_REPL_COLLAPSE: '1' }))
    const state = entryState(ctx, 'isosrv')
    expect(state).toBe('error')
    const error = registryOf(ctx).entries().find(entry => entry.name === 'isosrv')?.error
    expect(error).toContain('expectTools gate failed')
    expect(error).toContain('find_symbol')
    expect(toolNames(ctx)).not.toContain('mcp__isosrv__serena_repl')
  }, 20_000)

  it('expectTools gate throws the fiber when failOnStartupError is set', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await expect(apply(ctx, fixtureStdioConfig({ FIXTURE_REPL_COLLAPSE: '1' }, {}, { failOnStartupError: true })))
      .rejects.toThrow(/initial connection or tool synchronization failed/)
  }, 20_000)

  it('proof tool excluded: dropping initial_instructions fails the mount with the distinct class', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, fixtureStdioConfig({ FIXTURE_NO_PROOF_TOOL: '1' }, { expectTools: ['initial_instructions'] }))
    const error = registryOf(ctx).entries().find(entry => entry.name === 'isosrv')?.error
    // The mandatory per-child proof runs at spawn (before the expectTools
    // gate); the distinct "proof tool excluded" class fires either way.
    expect(error).toContain('proof tool excluded')
  }, 20_000)

  it('proof tool excluded (proof-stage): surface fine, gate passes, proof fails the mount', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    // keep expectTools satisfiable from the REPL-gate list, but proof must fail
    await apply(ctx, fixtureStdioConfig({ FIXTURE_NO_PROOF_TOOL: '1' }, { expectTools: ['find_symbol'] }))
    const error = registryOf(ctx).entries().find(entry => entry.name === 'isosrv')?.error
    expect(error).toContain('proof tool excluded')
  }, 20_000)

  it('proof failed: a receipt-less reply fails the mount with the distinct class', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, fixtureStdioConfig({ FIXTURE_PROOF_NO_TAG: '1' }))
    const error = registryOf(ctx).entries().find(entry => entry.name === 'isosrv')?.error
    expect(error).toContain('<active-project>')
    expect(error?.length).toBeGreaterThan(20)
  }, 20_000)

  it('a declared-but-unresolved configSource warns and still mounts (expectTools + proof remain the gates)', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    const warns: string[] = []
    const rootCtx = ctx[Context.root]
    const baseWarn = rootCtx.logger.warn.bind(rootCtx.logger)
    rootCtx.logger.warn = (message: string): void => { warns.push(message); baseWarn(message) }
    await apply(ctx, fixtureStdioConfig({}, { configSource: join(tempDir('dsh-iso-nowhere-'), 'missing.yml') }))
    expect(entryState(ctx, 'isosrv')).toBe('ready')
    expect(warns.some(message => message.includes('configSource') && message.includes('unresolved'))).toBe(true)
  }, 20_000)

  it('the `_bootstrap` reservation counts against maxChildren while the bootstrap runs (FIFO trace)', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    const fifoRoot = tempDir('dsh-iso-bootfifo-')
    const fifo = makeFifo(fifoRoot, 'serena_config.yml')
    const config = fixtureStdioConfig({}, { configSource: fifo, maxChildren: 4 })
    const mounted = apply(ctx, config)
    await vi.waitFor(() => {
      const record = peekIsolationAccounting(ctx![Context.root], 'isosrv')
      expect(record).toBeDefined()
      expect(record!.liveReservations).toBe(1)
      expect(record!.claims).toBe(1)
    }, BOOTSTRAP_READY_POLL)
    // Release the FIFO: a stream-open's O_WRONLY runs on a libuv thread and
    // handshakes with the parked reader; main-thread openSync would deadlock
    // if there were no reader.
    const writer = createWriteStream(fifo)
    writer.end()
    await mounted
    expect(entryState(ctx, 'isosrv')).toBe('ready')
    const record = peekIsolationAccounting(ctx[Context.root], 'isosrv')!
    expect(record.liveReservations).toBe(0) // bootstrap child killed and confirmed
    expect(record.tombstones.has('_bootstrap')).toBe(false)
  }, 20_000)

  it('deferStartupConnect returns before the surface exists; the background bootstrap publishes it later', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, fixtureStdioConfig({}, {}, { deferStartupConnect: true }))
    expect(entryState(ctx, 'isosrv')).toBe('connecting')
    await vi.waitFor(() => expect(entryState(ctx, 'isosrv')).toBe('ready'), BOOTSTRAP_READY_POLL)
    expect(toolNames(ctx)).toContain('mcp__isosrv__find_symbol')
  }, 20_000)
})

describe('§5.3 fingerprint drift classes (m/ft codex fixture)', () => {
  it('spawn-drift: a child reading Cn ≠ C0 is closed with the reconnect hint', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    const dir = tempDir('dsh-iso-driftA-')
    const schema = schemaFile(dir, 'm')
    await apply(ctx, fixtureStdioConfig({ FIXTURE_SCHEMA_FILE: schema }))
    // The child has not spawned for this workspace yet; the operator flips
    // the schema now, so the connect-time capture diverges from the surface.
    setSchemaUnits(schema, 'ft')
    const ws = subdir(dir, 'ws')
    const error = await registryOf(ctx).callTool('isosrv', 'find_symbol', { query: 'q', unit: 'ft' }, { agent: wsAgent(ws), signal: signal() }).catch(e => e)
    expect(error).toBeInstanceOf(FingerprintMismatchError)
    expect(String((error as Error).message)).toContain('find_symbol')
    expect(String((error as Error).message)).toContain(ws)
    expect(String((error as Error).message)).toContain('/mcp reconnect')
  }, 20_000)

  it('refresh-drift: tools/listChanged refresh arms the guard on a live entry', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    const dir = tempDir('dsh-iso-driftB-')
    const schema = schemaFile(dir, 'm')
    await apply(ctx, fixtureStdioConfig({ FIXTURE_SCHEMA_FILE: schema }))
    const ws = subdir(dir, 'ws')
    const agent = wsAgent(ws)
    const ok = await registryOf(ctx).callTool('isosrv', 'find_symbol', { query: 'q', unit: 'm' }, { agent, signal: signal() })
    expect(ok).toBeDefined()
    setSchemaUnits(schema, 'ft')
    await registryOf(ctx).callTool('isosrv', 'trigger_list_changed', {}, { agent, signal: signal() })
    // The refresh completes (dispatch suspension) and the NEXT call is closed.
    await vi.waitFor(async () => {
      const error = await registryOf(ctx).callTool('isosrv', 'find_symbol', { query: 'q', unit: 'ft' }, { agent, signal: signal() }).catch(e => e)
      expect(error).toBeInstanceOf(FingerprintMismatchError)
    }, { timeout: 4_000, interval: 30 })
  }, 20_000)

  it('the deny filter and unknown-tool class bind the registry path too (§2)', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, fixtureStdioConfig({}))
    await expect(registryOf(ctx).callTool('isosrv', 'query_project', { query: 'x' }, { agent: wsAgent(tempDir()), signal: signal() }))
      .rejects.toThrow(UnknownIsoToolError)
    await expect(registryOf(ctx).callTool('isosrv', 'not_a_tool', {}, { agent: wsAgent(tempDir()), signal: signal() }))
      .rejects.toThrow(/unknown tool "not_a_tool"/)
    // Contextless calls fail closed on an isolated server (§2).
    await expect(registryOf(ctx).callTool('isosrv', 'whoami', {}, { signal: signal() })).rejects.toThrow(/requires the caller agent context/)
  }, 20_000)
})

describe('§2 disconnect/reconnect (composition control surface)', () => {
  it('disconnect stops admission and reports; reconnect re-bootstraps and serves fresh children', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await apply(ctx, fixtureStdioConfig({}, { drainTimeoutMs: 800 }))
    const ws = tempDir('dsh-iso-cycle-')
    const agent = wsAgent(ws)
    const before = await whoami(ctx, agent)
    await registryOf(ctx).disconnect('isosrv')
    expect(entryState(ctx, 'isosrv')).toBe('disconnected')
    expect(toolNames(ctx)).not.toContain('mcp__isosrv__find_symbol')
    await expect(whoami(ctx, agent)).rejects.toThrow()
    await registryOf(ctx).reconnect('isosrv')
    expect(entryState(ctx, 'isosrv')).toBe('ready')
    expect(toolNames(ctx)).toContain('mcp__isosrv__find_symbol')
    const after = await whoami(ctx, agent)
    expect(after.pid).not.toBe(before.pid)
  }, 25_000)
})

describe('remount-mid-ladder accounting trace (hazard 1; §3a owner rule)', () => {
  it('a rescan disposing the fiber mid-kill-ladder keeps exit observation; the remount re-arms the ladder and the record empties and releases', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    const env = { FIXTURE_STAY_ALIVE: '1', FIXTURE_IGNORE_SIGTERM: '1' }
    const config = fixtureStdioConfig(env, { acquireTimeoutMs: 20_000, drainTimeoutMs: 100 })
    const fiber1 = ctx.plugin({ name: pluginName, inject, apply }, config)
    await fiber1
    expect(entryState(ctx, 'isosrv')).toBe('ready')
    const ws = tempDir('dsh-iso-remount-')
    const agent = wsAgent(ws)
    const child = await whoami(ctx, agent)
    const pid1 = child.pid

    await fiber1.dispose()
    // Registry entry removed on dispose; the accounting record SURVIVES
    // (quarantine + tombstone held past the fiber, mid-ladder).
    await vi.waitFor(() => {
      const record = peekIsolationAccounting(ctx![Context.root], 'isosrv')
      expect(record).toBeDefined()
      expect(record!.claims).toBe(0)
      expect(`${record!.quarantine.size}|${record!.tombstones.size}`).toBe('1|1')
      expect(() => process.kill(pid1, 0)).not.toThrow() // SIGTERM ignored; the child is wedged
    }, { timeout: 2_000, interval: 25 })

    // Same-name remount: the new fiber inherits counters/tombstones and
    // re-arms the kill ladder; SIGKILL escalation confirms the wedged child.
    const fiber2 = ctx.plugin({ name: pluginName, inject, apply }, config)
    await fiber2
    expect(entryState(ctx, 'isosrv')).toBe('ready')
    await vi.waitFor(() => {
      expect(() => process.kill(pid1, 0)).toThrow()
      const record = peekIsolationAccounting(ctx![Context.root], 'isosrv')
      expect(`${record!.quarantine.size}|${record!.tombstones.size}`).toBe('0|0')
    }, { timeout: 20_000, interval: 50 })

    // The remount routes to a fresh child; disposal then RELEASES the record.
    const pid2 = (await whoami(ctx, agent)).pid
    expect(pid2).not.toBe(pid1)
    await fiber2.dispose()
    await vi.waitFor(() => {
      expect(peekIsolationAccounting(ctx![Context.root], 'isosrv')).toBeUndefined()
    }, { timeout: 25_000, interval: 50 })
  }, 60_000)
})

describe('apply-level validation (§1)', () => {
  it('rejects isolation on a network transport before any effect', async () => {
    dsh = useDshHome()
    ctx = await mountRegistry()
    await expect(apply(ctx, {
      transport: 'streamable-http',
      serverName: 'websrv',
      url: 'http://127.0.0.1:9/mcp',
      headers: {},
      toolCallTimeoutMs: 1_000,
      failOnStartupError: false,
      isolation: isoStanza(),
    } as never)).rejects.toThrow(/only valid on stdio/)
    // Rejected before ANY effect: no reservation, no registry service created.
    expect(ctx.get('mcpConnections')).toBeUndefined()
  })
})
