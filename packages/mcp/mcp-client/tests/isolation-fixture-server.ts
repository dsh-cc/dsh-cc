/**
 * W2's isolation fixture server: an MCP server over stdio that emulates the
 * serena-shaped surface the workspace-isolation design probes (Design doc
 * 2026-12-22-web-cc-serena-workspace-isolation, implementation plan W2).
 * Distinct from W4's integration fixture (`tests/fixtures/sentinel-server.mjs`).
 *
 * Behaviors (env-selected):
 * - `initial_instructions` returns the anchor-17 receipt text with
 *   `<active-project>… at <realpath(cwd)> is activated. …</active-project>`;
 *   `FIXTURE_NO_PROOF_TOOL` drops the tool (proof-tool-excluded class);
 *   `FIXTURE_PROOF_NO_TAG` returns text without the tag (proof failed);
 *   `FIXTURE_PROOF_WRONG_PATH` reports the parent dir (proof mismatch).
 * - `find_symbol` schema carries `unit: enum([units])` where `units` reads
 *   `FIXTURE_SCHEMA_FILE` (`{"units":"m"|"ft"}`) or defaults to `m` —
 *   the m/ft schema-drift fixture (Design §5.3).
 * - `trigger_list_changed` re-reads the schema file, applies drift via
 *   `RegisteredTool.update`, and fires tools/listChanged (§3a.6 suspension).
 * - `whoami` returns pid+cwd JSON (routing/child-identity assertions).
 * - `slow_op` sleeps `FIXTURE_SLOW_MS` (default 4000 ms), ignoring aborts
 *   (write-indeterminacy realism, §6); `kill_self` replies then exits(7)
 *   (supervisor reconnect exercise).
 * - Optional `query_project`/`list_queryable_projects`/`serena_repl` (the
 *   deny trio, Design §1/§4 rule 2).
 * - `FIXTURE_REPL_COLLAPSE` shrinks the surface to the REPL-only collapse
 *   (probe 1 shape; expectTools gate failure).
 * - `FIXTURE_STAY_ALIVE` + `FIXTURE_IGNORE_SIGTERM` hang the process past
 *   `close()` so only SIGKILL frees it (kill-ladder exercise, §3a.3).
 */

import { readFileSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

const env = process.env

function envOn(name: string): boolean {
  return env[name] === '1'
}

function currentUnits(): string {
  const file = env.FIXTURE_SCHEMA_FILE
  if (file !== undefined && file !== '') {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { units?: unknown }
      if (typeof parsed.units === 'string') return parsed.units
    } catch {
      // Fall through to the default on a missing/malformed schema file.
    }
  }
  return 'm'
}

const server = new McpServer(
  { name: 'isolation-fixture', version: '1.0.0' },
  { capabilities: { tools: { listChanged: true } } },
)

const replCollapse = envOn('FIXTURE_REPL_COLLAPSE')

if (!envOn('FIXTURE_NO_PROOF_TOOL')) {
  server.registerTool('initial_instructions', {
    description: 'Returns activation instructions ending in the <active-project> receipt.',
    inputSchema: {},
  }, async () => {
    const cwd = realpathSync(process.cwd())
    if (envOn('FIXTURE_PROOF_NO_TAG')) {
      return { content: [{ type: 'text', text: 'These are the initial instructions. No project activation receipt follows.' }] }
    }
    const mismatchMarker = env.FIXTURE_PROOF_MISMATCH_BASENAME ?? ''
    const mismatched = envOn('FIXTURE_PROOF_WRONG_PATH')
      || (mismatchMarker !== '' && cwd.includes(`${mismatchMarker}`))
    const reported = mismatched ? dirname(cwd) : cwd
    return {
      content: [{
        type: 'text',
        text: `Full instructions…\n<active-project>The project with name 'fixture-ws' at ${reported} is activated. Active language servers: typescript.</active-project>\n`,
      }],
    }
  })
}

if (!replCollapse) {
  const symbolParams = (): { query: z.ZodString; unit: z.ZodEnum<[string]> } => ({
    query: z.string().describe('Symbol query'),
    unit: z.enum([currentUnits()]).describe('Measurement unit (schema-drift knob)'),
  })
  const findSymbol = server.registerTool('find_symbol', {
    description: 'Finds a symbol (fixture).',
    inputSchema: symbolParams(),
  }, async args => ({
    content: [{ type: 'text', text: `found ${args.query} unit=${args.unit} pid=${process.pid} cwd=${realpathSync(process.cwd())}` }],
  }))

  server.registerTool('whoami', {
    description: 'Reports this child identity (pid + canonical cwd + argv tail binding).',
    inputSchema: {},
  }, async () => ({
    content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, cwd: realpathSync(process.cwd()), argv: process.argv.slice(2) }) }],
  }))

  server.registerTool('slow_op', {
    description: 'Sleeps FIXTURE_SLOW_MS (or args.ms), ignoring cancellation (write-indeterminacy fixture).',
    inputSchema: { ms: z.number().optional() },
  }, async args => {
    const ms = args.ms ?? Number(env.FIXTURE_SLOW_MS ?? 4000)
    await new Promise(resolve => setTimeout(resolve, ms))
    return { content: [{ type: 'text', text: `slow_op done after ${ms}ms pid=${process.pid}` }] }
  })

  server.registerTool('kill_self', {
    description: 'Replies, then exits(7) — supervisor-reconnect exercise.',
    inputSchema: {},
  }, async () => {
    setTimeout(() => process.exit(7), 25)
    return { content: [{ type: 'text', text: 'dying now' }] }
  })

  server.registerTool('trigger_list_changed', {
    description: 'Re-reads the schema file, applies drift to find_symbol, fires tools/listChanged.',
    inputSchema: {},
  }, async () => {
    const units = currentUnits()
    findSymbol.update({ paramsSchema: symbolParams() })
    server.sendToolListChanged()
    server.sendToolListChanged() // burst: the dispatch suspension must collapse duplicates
    return { content: [{ type: 'text', text: `list changed; units now ${units}` }] }
  })

  server.registerTool('query_project', { description: 'Deny-trio tool 1.', inputSchema: { query: z.string() } }, async () => ({
    content: [{ type: 'text', text: 'queried' }],
  }))
  server.registerTool('list_queryable_projects', { description: 'Deny-trio tool 2.', inputSchema: {} }, async () => ({
    content: [{ type: 'text', text: '[]' }],
  }))
  server.registerTool('serena_repl', { description: 'Deny-trio tool 3 (arbitrary Python).', inputSchema: { code: z.string() } }, async () => ({
    content: [{ type: 'text', text: 'repl result' }],
  }))
} else {
  server.registerTool('serena_repl', { description: 'REPL-only collapse surface.', inputSchema: { code: z.string() } }, async () => ({
    content: [{ type: 'text', text: 'repl result' }],
  }))
}

if (envOn('FIXTURE_IGNORE_SIGTERM')) {
  process.on('SIGTERM', () => { /* ignored: the kill ladder must escalate to SIGKILL */ })
}
if (envOn('FIXTURE_STAY_ALIVE')) {
  // Keep the event loop alive after stdin ends so close() cannot finish the
  // child; combined with FIXTURE_IGNORE_SIGTERM only SIGKILL frees it.
  setInterval(() => {}, 60_000)
}

const transport = new StdioServerTransport()
await server.connect(transport)
