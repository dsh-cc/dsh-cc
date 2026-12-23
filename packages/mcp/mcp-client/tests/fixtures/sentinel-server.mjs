/**
 * W4 integration fixture: an echo-pid/cwd stdio MCP server for the
 * workspace-isolation design (2026-12-22-web-cc-serena-workspace-isolation)
 * verification row 4. Distinct from W2's unit fixture
 * (`tests/isolation-fixture-server.ts`).
 *
 * Surface (env-selected):
 * - `initial_instructions`: the binding-proof receipt, with the realpath'd
 *   child cwd inside `<active-project>… at <path> is activated. …</active-project>`.
 * - `find_symbol`: the `expectTools` liveness tool; its `unit` enum reads
 *   `SENTINEL_SCHEMA_FILE` (`{"units":"m"|"ft"}`, default `m`) at process
 *   start — the m/ft surface-variant knob for the schema-drift row.
 * - `whoami`: JSON `{ pid, cwd }` — the one callable tool reporting the child
 *   pid and its canonical cwd.
 * - `home_config`: JSON `{ pid, home, configName, content }` — what this child
 *   sees in its per-key home's copied config (`SENTINEL_HOME_ENV`, default
 *   `FIXTURE_HOME`; `SENTINEL_CONFIG_NAME`, default `serena_config.yml`).
 * - `slow_op`: sleeps `args.ms` / `SENTINEL_SLOW_MS` (default 4000), ignoring
 *   cancellation — the deliberately slow call (write-indeterminacy + request
 *   budget).
 * - `restart_self`: replies, then exits(7) — the supervisor-restart exercise
 *   for surface stability across child restarts.
 *
 * Startup / lifetime knobs:
 * - `SENTINEL_START_DELAY_MS`: delay before `server.connect` (a deliberately
 *   slow handshake for the acquisition-budget attribution).
 * - `SENTINEL_STAY_ALIVE=1` + `SENTINEL_IGNORE_SIGTERM=1`: wedge the process
 *   past `close()` so only SIGKILL frees it (same-name remount accounting).
 */

import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const env = process.env

function envOn(name) {
  return env[name] === '1'
}

function currentUnits() {
  const file = env.SENTINEL_SCHEMA_FILE
  if (file !== undefined && file !== '') {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof parsed.units === 'string') return parsed.units
    } catch {
      // Fall through to the default on a missing/malformed schema file.
    }
  }
  return 'm'
}

const server = new McpServer(
  { name: 'sentinel-server', version: '1.0.0' },
  { capabilities: { tools: { listChanged: true } } },
)

server.registerTool('initial_instructions', {
  description: 'Returns activation instructions ending in the <active-project> receipt.',
  inputSchema: {},
}, async () => {
  const cwd = realpathSync(process.cwd())
  return {
    content: [{
      type: 'text',
      text: `Full instructions…\n<active-project>The project with name 'sentinel-ws' at ${cwd} is activated. Active language servers: typescript.</active-project>\n`,
    }],
  }
})

server.registerTool('find_symbol', {
  description: 'Finds a symbol (sentinel fixture; schema-variant knob).',
  inputSchema: {
    query: z.string().describe('Symbol query'),
    unit: z.enum([currentUnits()]).describe('Measurement unit (schema-drift knob)'),
  },
}, async args => ({
  content: [{ type: 'text', text: `found ${args.query} unit=${args.unit} pid=${process.pid} cwd=${realpathSync(process.cwd())}` }],
}))

server.registerTool('whoami', {
  description: 'Reports this child identity (pid + canonical cwd).',
  inputSchema: {},
}, async () => ({
  content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, cwd: realpathSync(process.cwd()) }) }],
}))

const HOME_ENV = env.SENTINEL_HOME_ENV || 'FIXTURE_HOME'
const CONFIG_NAME = env.SENTINEL_CONFIG_NAME || 'serena_config.yml'

server.registerTool('home_config', {
  description: 'Reports the pid, the per-key home path, and the copied config content this child sees.',
  inputSchema: {},
}, async () => {
  const home = env[HOME_ENV] ?? ''
  let content = null
  try {
    content = readFileSync(join(home, CONFIG_NAME), 'utf8')
  } catch {
    // Missing config is reported as null (never a hard failure).
  }
  return { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, home, configName: CONFIG_NAME, content }) }] }
})

server.registerTool('slow_op', {
  description: 'Sleeps args.ms / SENTINEL_SLOW_MS, ignoring cancellation (write-indeterminacy fixture).',
  inputSchema: { ms: z.number().optional() },
}, async args => {
  const ms = args.ms ?? Number(env.SENTINEL_SLOW_MS ?? 4000)
  await new Promise(resolve => setTimeout(resolve, ms))
  return { content: [{ type: 'text', text: `slow_op done after ${ms}ms pid=${process.pid}` }] }
})

server.registerTool('restart_self', {
  description: 'Replies, then exits(7) — supervisor-restart exercise.',
  inputSchema: {},
}, async () => {
  setTimeout(() => process.exit(7), 25)
  return { content: [{ type: 'text', text: 'restarting now' }] }
})

if (envOn('SENTINEL_IGNORE_SIGTERM')) {
  process.on('SIGTERM', () => { /* ignored: only SIGKILL frees this child */ })
}
if (envOn('SENTINEL_STAY_ALIVE')) {
  // Keep the event loop alive past the SDK's close so close() cannot finish
  // the child; combined with SENTINEL_IGNORE_SIGTERM only SIGKILL frees it.
  setInterval(() => {}, 60_000)
}

const startDelay = Number(env.SENTINEL_START_DELAY_MS ?? 0)
if (Number.isFinite(startDelay) && startDelay > 0) {
  await new Promise(resolve => setTimeout(resolve, startDelay))
}

const transport = new StdioServerTransport()
await server.connect(transport)
