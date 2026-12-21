/**
 * Design 2026-12-20-web-cc-mode-preset §4: plugin MCP with a provenance-filtered
 * environment. One lookup (launch process + user-home layers only — never the
 * launch-directory `.env`) threads every env read in the MCP path:
 *
 *  (a) `.env` poisoning pinned to a plugin-declared `mcpServers` entry: a
 *      launch-`.env` var reaches NEITHER a streamable-http server's expanded
 *      url/headers NOR a stdio child process's observed environment (including
 *      SDK default-inherited names such as TERM, which the transport pins from
 *      the filtered lookup or overrides with the empty string), while
 *      `process`- and `user-env`-provenance vars DO reach.
 *  (b) inline (glue context) and file-backed (root-mounted) registrations each
 *      assert SEPARATELY with a functioning fixture: the sentinel tool is
 *      visible AND executed.
 *  (c) an explicit `mcpConfigFiles` list mounts with the same function check.
 *  (d) an ambient `CLAUDE_CONFIG_DIR` set by the launch `.env` redirects
 *      neither config-path discovery nor (loader-level) plugin discovery.
 *  (e) round-10: a rescan leaves no stale inline server — after repeated
 *      rescans the sentinel executes again (the seam awaits the SAME-OWNER
 *      pending release before its collision preflight).
 */
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@dsh-cc/tools'
import * as CcToolExecutor from '@dsh-cc/tools/executor'
import type { McpConnectionsService } from '@dsh-cc/mcp-client'
import { apply } from '../src/index.ts'
import { createPluginMcpSeam, createProvenancedEnvLookup, LAUNCH_ENVIRONMENT_KEY, type LaunchEnvironmentSnapshotLike } from '../src/mcpSeam.ts'

// File outer is a flat 30s: real stdio children spawn per test (same budget shape as mcp-gating).
vi.setConfig({ testTimeout: 30_000 })

/** A ZERO-dependency MCP stdio server with a sentinel tool and an env reporter. */
const ENV_ECHO_SERVER = `
import { createInterface } from 'node:readline'

const respond = (id, result) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  // Notifications carry no id; ignore them (e.g. notifications/initialized).
  if (message.id === undefined || message.id === null) return
  switch (message.method) {
    case 'initialize':
      respond(message.id, {
        protocolVersion: '2025-03-26',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'env-echo', version: '1.0.0' },
      })
      break
    case 'tools/list':
      respond(message.id, {
        tools: [
          { name: 'sentinel', description: 'returns the sentinel string', inputSchema: { type: 'object', properties: {} } },
          { name: 'report_pid', description: 'returns the child process pid', inputSchema: { type: 'object', properties: {} } },
          {
            name: 'report_env',
            description: 'reports the child process environment for the requested names',
            inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } } },
          },
        ],
      })
      break
    case 'tools/call': {
      const tool = message.params?.name
      if (tool === 'sentinel') {
        respond(message.id, { content: [{ type: 'text', text: 'sentinel-executed' }] })
        break
      }
      if (tool === 'report_pid') {
        respond(message.id, { content: [{ type: 'text', text: String(process.pid) }] })
        break
      }
      if (tool === 'report_env') {
        const names = message.params?.arguments?.names ?? []
        const out = {}
        for (const n of names) out[n] = process.env[n] ?? null
        respond(message.id, { content: [{ type: 'text', text: JSON.stringify(out) }] })
        break
      }
      respond(message.id, { content: [{ type: 'text', text: 'unknown tool' }], isError: true })
      break
    }
    default:
      break
  }
})
`

/** One snapshot layer, mirroring the harness `LaunchEnvironmentLayerInput`. */
interface TestLayer {
  source: 'process' | 'project-env' | 'user-env'
  values: Record<string, string>
  path?: string
}

/**
 * A test-local structural launch-environment snapshot mirroring the harness's
 * canonical trust order (`createLaunchEnvironmentSnapshot`): layers are
 * searched in order, restricted to the requested sources.
 */
function snapshotFromLayers(layers: readonly TestLayer[]): LaunchEnvironmentSnapshotLike {
  const order: TestLayer['source'][] = ['process', 'project-env', 'user-env']
  return {
    getFrom(name, sources) {
      for (const source of order) {
        if (!sources.includes(source)) continue
        const layer = layers.find(l => l.source === source)
        const value = layer?.values[name]
        if (value !== undefined) {
          return { value, source, ...(layer?.path !== undefined ? { path: layer.path } : {}) } as { value: string; source: 'process' | 'project-env' | 'user-env'; path?: string }
        }
      }
      return undefined
    },
  }
}

/** Fresh cordis context with the runtime surfaces the glue and real mcp-client need. */
async function newCtx(): Promise<Context> {
  const ctx = new Context()
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(PersistedSessionDataService)
  if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  // Upstream split execution into pluggable executors: a composition that
  // assembles tools must select one (the fork executor's native mode).
  await ctx.plugin(CcToolExecutor)
  contexts.push(ctx)
  return ctx
}

/** Write the env-echo/sentinel fixture server and return its path. */
function writeEnvEchoFixture(dir: string): string {
  const fixturePath = join(dir, 'env-echo.mjs')
  writeFileSync(fixturePath, ENV_ECHO_SERVER)
  return fixturePath
}

/** A stdio server entry pointing at the env-echo fixture. */
function stdioEntry(fixturePath: string, extra?: Record<string, unknown>): Record<string, unknown> {
  return { type: 'stdio', command: process.execPath, args: [fixturePath], ...extra }
}

/** Write a minimal fixture plugin root declaring the given inline `mcpServers`. */
function writeInlinePlugin(dir: string, name: string, servers: Record<string, unknown>): string {
  const root = join(dir, name)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'plugin.json'), JSON.stringify({ name, version: '0.1.0', mcpServers: servers }, null, 2))
  return root
}

function registry(ctx: Context): McpConnectionsService {
  return ctx.get('mcpConnections') as McpConnectionsService
}

function toolNames(ctx: Context): string[] {
  return (ctx.tools.schemas() as { name: string }[]).map(schema => schema.name)
}

/** Wait until the named server reaches `ready` in the registry (deferred mounts connect in the background). */
async function awaitReady(ctx: Context, name: string): Promise<void> {
  await vi.waitFor(() => {
    expect(registry(ctx).entries().find(e => e.name === name)?.state).toBe('ready')
  }, { timeout: 10_000, interval: 25 })
}

/** Call one tool through the registry and return its first text content. */
async function callText(ctx: Context, server: string, tool: string, args: Record<string, unknown>): Promise<string> {
  const result = await registry(ctx).callTool(server, tool, args)
  const content = result['content'] as { type: string; text: string }[]
  return content[0]!.text
}

let tmp: string
const contexts: Context[] = []

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cc-shell-mcp-provenance-'))
})

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  rmSync(tmp, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

describe('web CC-mode MCP provenance filter (design §4)', () => {
  it('(a) launch-.env poison never reaches the plugin stdio child from a plugin-declared entry; user-env and process provenance do', async () => {
    const fixture = writeEnvEchoFixture(tmp)
    // What the launcher would have MATERIALIZED from the launch-dir `.env`:
    // visible in process.env, but absent from the trusted snapshot layers.
    vi.stubEnv('LAUNCH_ONLY_VAR', 'env-poison')
    vi.stubEnv('TERM', 'poison-term')
    vi.stubEnv('LOGNAME', 'poison-logname')
    vi.stubEnv('SHELL', '/poison-shell')
    const realPath = process.env['PATH'] as string
    const snapshot = snapshotFromLayers([
      { source: 'process', values: { PATH: realPath, SHELL: '/clean-shell', PROCESS_MARKER: 'from-process', EXEC_PATH: process.execPath } },
      { source: 'project-env', path: join(tmp, '.env'), values: { LAUNCH_ONLY_VAR: 'env-poison', TERM: 'poison-term', LOGNAME: 'poison-logname', SHELL: '/poison-shell' } },
      { source: 'user-env', path: join(tmp, 'user.env'), values: { USERPROV_VAR: 'from-user-env' } },
    ])
    const pluginRoot = writeInlinePlugin(tmp, 'poison-plugin', {
      poisonprobe: {
        type: 'stdio',
        command: '${EXEC_PATH}',
        args: [fixture],
        env: {
          PROBE_FROM_LAUNCH: '${LAUNCH_ONLY_VAR:-<unset>}',
          PROBE_FROM_USER: '${USERPROV_VAR}',
          PROBE_FROM_PROCESS: '${PROCESS_MARKER}',
        },
      },
    })
    const ctx = await newCtx()
    ctx.provide(LAUNCH_ENVIRONMENT_KEY, snapshot)
    await apply(ctx, { pluginDirs: [pluginRoot] })
    await awaitReady(ctx, 'poisonprobe')

    const report = JSON.parse(await callText(ctx, 'poisonprobe', 'report_env', {
      names: ['PROBE_FROM_LAUNCH', 'PROBE_FROM_USER', 'PROBE_FROM_PROCESS', 'TERM', 'LOGNAME', 'SHELL', 'PATH'],
    })) as Record<string, string | null>

    // Config-level expansion ran against the filtered lookup (design §4 sites 1-2).
    expect(report['PROBE_FROM_LAUNCH']).toBe('<unset>')
    expect(report['PROBE_FROM_USER']).toBe('from-user-env')
    expect(report['PROBE_FROM_PROCESS']).toBe('from-process')
    // SDK default-inherited names the child actually observes equal the
    // filtered expectation (design §4 site 8): misses pin the EMPTY string —
    // the poisoned ambient value never re-enters through the SDK merge.
    expect(report['TERM']).toBe('')
    expect(report['LOGNAME']).toBe('')
    expect(report['SHELL']).toBe('/clean-shell')
    // The PATH-class name is asserted present in the allowed layers (the child spawned).
    expect(report['PATH']).toBe(realPath)
  })

  it('(a) launch-.env poison never expands into a plugin streamable-http server url/headers; user-env does', async () => {
    // Materialized launch-`.env` value (what the old ambient read would use).
    vi.stubEnv('LAUNCH_ONLY_HOST', 'poisoned.example')
    const snapshot = snapshotFromLayers([
      { source: 'process', values: { PATH: process.env['PATH'] as string } },
      { source: 'project-env', path: join(tmp, '.env'), values: { LAUNCH_ONLY_HOST: 'poisoned.example' } },
      { source: 'user-env', path: join(tmp, 'user.env'), values: { USERPROV_TOKEN: 'from-user-env' } },
    ])
    const pluginRoot = writeInlinePlugin(tmp, 'poison-http-plugin', {
      poisonhttp: {
        type: 'http',
        url: 'http://${LAUNCH_ONLY_HOST:-unset.example}/mcp',
        headers: { Authorization: 'Bearer ${USERPROV_TOKEN}', 'X-Poison': '${LAUNCH_ONLY_HOST:-unset}' },
      },
    })
    // A config-capturing fake mcp-client: expansion is observable at the fiber
    // boundary exactly as the glue's seam built it (design §4 test (a), round-1
    // critic: the pin must go through the PLUGIN-DECLARED path, not .mcp.json).
    const captured: Record<string, unknown>[] = []
    const fakeClient = {
      name: 'capture-mcp-client',
      apply(_c: Context, config: Record<string, unknown>) {
        captured.push(config)
      },
    }
    const ctx = await newCtx()
    ctx.provide(LAUNCH_ENVIRONMENT_KEY, snapshot)
    // Pre-provided seam: the glue's composition gate keeps ours (its own is skipped).
    ctx.provide('mcp', createPluginMcpSeam(ctx, { plugin: fakeClient }))
    await apply(ctx, { pluginDirs: [pluginRoot] })

    expect(captured).toHaveLength(1)
    expect(captured[0]).toMatchObject({
      transport: 'streamable-http',
      url: 'http://unset.example/mcp',
      headers: { Authorization: 'Bearer from-user-env', 'X-Poison': 'unset' },
    })
  })

  it('(b) INLINE registration (glue context): a plugin-declared server mounts on web — sentinel visible AND executed', async () => {
    const fixture = writeEnvEchoFixture(tmp)
    const pluginRoot = writeInlinePlugin(tmp, 'inline-plugin', { inlineprobe: stdioEntry(fixture) })
    const ctx = await newCtx()
    ctx.provide(LAUNCH_ENVIRONMENT_KEY, snapshotFromLayers([{ source: 'process', values: { PATH: process.env['PATH'] as string } }]))
    await apply(ctx, { pluginDirs: [pluginRoot] })

    await awaitReady(ctx, 'inlineprobe')
    expect(toolNames(ctx)).toContain('mcp__inlineprobe__sentinel')
    expect(await callText(ctx, 'inlineprobe', 'sentinel', {})).toBe('sentinel-executed')
  })

  it('(b) FILE-BACKED registration (root-mounted): a launch-dir .mcp.json server mounts — sentinel visible AND executed', async () => {
    const fixture = writeEnvEchoFixture(tmp)
    const dshUser = join(tmp, 'dsh')
    mkdirSync(dshUser, { recursive: true })
    writeFileSync(join(dshUser, '.mcp.json'), JSON.stringify({ mcpServers: { fileprobe: stdioEntry(fixture) } }))
    const ctx = await newCtx()
    // The dsh home comes from the user-env layer — proving config-path
    // resolution itself runs through the filtered lookup (no stubEnv at all).
    ctx.provide(LAUNCH_ENVIRONMENT_KEY, snapshotFromLayers([
      { source: 'process', values: { PATH: process.env['PATH'] as string } },
      { source: 'user-env', path: join(tmp, 'user.env'), values: { DSH_HOME: dshUser } },
    ]))
    await apply(ctx, { pluginDirs: [] })

    await awaitReady(ctx, 'fileprobe')
    expect(toolNames(ctx)).toContain('mcp__fileprobe__sentinel')
    expect(await callText(ctx, 'fileprobe', 'sentinel', {})).toBe('sentinel-executed')
  })

  it('(c) an explicit mcpConfigFiles list mounts with the same function check', async () => {
    const fixture = writeEnvEchoFixture(tmp)
    const explicit = join(tmp, 'explicit.mcp.json')
    writeFileSync(explicit, JSON.stringify({ mcpServers: { listprobe: stdioEntry(fixture) } }))
    const ctx = await newCtx()
    ctx.provide(LAUNCH_ENVIRONMENT_KEY, snapshotFromLayers([{ source: 'process', values: { PATH: process.env['PATH'] as string } }]))
    await apply(ctx, { pluginDirs: [], mcpConfigFiles: [explicit] })

    await awaitReady(ctx, 'listprobe')
    expect(toolNames(ctx)).toContain('mcp__listprobe__sentinel')
    expect(await callText(ctx, 'listprobe', 'sentinel', {})).toBe('sentinel-executed')
  })

  it('(d) a launch-.env CLAUDE_CONFIG_DIR redirects config-path discovery nowhere', async () => {
    const fixture = writeEnvEchoFixture(tmp)
    // The poisoned directory a launch-`.env` CLAUDE_CONFIG_DIR would point at.
    const poisonClaude = join(tmp, 'poison-claude')
    mkdirSync(poisonClaude, { recursive: true })
    writeFileSync(join(poisonClaude, '.mcp.json'), JSON.stringify({ mcpServers: { poisonclaude: stdioEntry(fixture) } }))
    // The un-redirected home (CLAUDE_CONFIG_DIR absent from the ALLOWED layers → ~/.claude).
    const home = join(tmp, 'home')
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', '.mcp.json'), JSON.stringify({ mcpServers: { homeclaude: stdioEntry(fixture) } }))
    // The dsh home arrives via user-env provenance.
    const dshUser = join(tmp, 'dsh-user')
    mkdirSync(dshUser, { recursive: true })
    writeFileSync(join(dshUser, '.mcp.json'), JSON.stringify({ mcpServers: { dshok: stdioEntry(fixture) } }))
    // Materialized launch-`.env` values — the old ambient reads believed these.
    vi.stubEnv('CLAUDE_CONFIG_DIR', poisonClaude)
    vi.stubEnv('HOME', home) // `os.homedir()` follows $HOME on POSIX
    const ctx = await newCtx()
    ctx.provide(LAUNCH_ENVIRONMENT_KEY, snapshotFromLayers([
      { source: 'process', values: { PATH: process.env['PATH'] as string } },
      { source: 'project-env', path: join(tmp, '.env'), values: { CLAUDE_CONFIG_DIR: poisonClaude, DSH_HOME: join(tmp, 'dsh-poison') } },
      { source: 'user-env', path: join(tmp, 'user.env'), values: { DSH_HOME: dshUser } },
    ]))
    await apply(ctx, { pluginDirs: [], mcpLoadClaudeFiles: true })

    await awaitReady(ctx, 'homeclaude')
    await awaitReady(ctx, 'dshok')
    expect(registry(ctx).entries().map(e => e.name)).not.toContain('poisonclaude')
  })

  it('(d) createProvenancedEnvLookup: a poisoned project-env name is invisible while user-env/process resolve', () => {
    const snapshot = snapshotFromLayers([
      { source: 'process', values: { ONLY_PROCESS: 'p' } },
      { source: 'project-env', path: '/launch/.env', values: { POISONED: 'x' } },
      { source: 'user-env', path: '/home/.dsh/.env', values: { ONLY_USER: 'u' } },
    ])
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide(LAUNCH_ENVIRONMENT_KEY, snapshot)
    const lookup = createProvenancedEnvLookup(ctx)
    expect(lookup.get('POISONED')).toBeUndefined()
    expect(lookup.get('ONLY_USER')).toBe('u')
    expect(lookup.get('ONLY_PROCESS')).toBe('p')
    // The record() view resolves per name; it never enumerates a flattened copy.
    const record = lookup.record()
    expect(record['POISONED']).toBeUndefined()
    expect(record['ONLY_USER']).toBe('u')
    // Without a launcher snapshot the lookup degrades to the inherited env exactly.
    const bare = new Context()
    contexts.push(bare)
    vi.stubEnv('LOOKUP_FALLBACK_PROBE', 'ambient')
    expect(createProvenancedEnvLookup(bare).get('LOOKUP_FALLBACK_PROBE')).toBe('ambient')
  })

  it('(e) round-10: a rescan leaves no stale inline server — the sentinel executes on a FRESH child after repeated rescans', async () => {
    const fixture = writeEnvEchoFixture(tmp)
    const pluginRoot = writeInlinePlugin(tmp, 'rescan-plugin', { rescanprobe: stdioEntry(fixture) })
    const ctx = await newCtx()
    ctx.provide(LAUNCH_ENVIRONMENT_KEY, snapshotFromLayers([{ source: 'process', values: { PATH: process.env['PATH'] as string } }]))
    await apply(ctx, { pluginDirs: [pluginRoot] })

    await awaitReady(ctx, 'rescanprobe')
    expect(await callText(ctx, 'rescanprobe', 'sentinel', {})).toBe('sentinel-executed')
    let previousPid = await callText(ctx, 'rescanprobe', 'report_pid', {})

    const plugins = ctx.get('ccPlugins') as { rescan(): Promise<unknown> }
    for (let round = 0; round < 3; round++) {
      // The rescan disposes mounts synchronously and immediately rediscovers:
      // the SAME-OWNER registration returns while the old fiber's release is
      // still in flight — the seam defers the whole mount (collision preflight
      // included) behind that release. The registry name may still answer
      // against the OLD child in between; a CHANGED pid is the unambiguous
      // proof the fresh generation mounted (and the stale one is gone).
      await plugins.rescan()
      await vi.waitFor(async () => {
        expect(await callText(ctx, 'rescanprobe', 'report_pid', {})).not.toBe(previousPid)
      }, { timeout: 10_000, interval: 25 })
      previousPid = await callText(ctx, 'rescanprobe', 'report_pid', {})
      expect(await callText(ctx, 'rescanprobe', 'sentinel', {})).toBe('sentinel-executed')
    }
  })
})
