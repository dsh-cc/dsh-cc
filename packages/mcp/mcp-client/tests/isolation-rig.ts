/**
 * Shared rig for the workspace-isolation suites (Design verification rows 2–3):
 * TUI-parity tool composition, deterministic isolation knobs, real temp
 * workspaces (realpath'd — macOS `/tmp` is `/private/tmp`), and the W2
 * fixture spawn config. No test here ever touches the developer's $DSH_HOME:
 * every spec that mounts isolation sets DSH_HOME to a per-suite tmpdir.
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, realpathSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@dsh-cc/tools'
import * as CcToolExecutor from '@dsh-cc/tools/executor'
import type { StdioConfig } from '../src/index.ts'
import type { McpIsolationConfig } from '../src/isolation-config.ts'
import type { IsolationAgentLike } from '../src/isolation-session-workspace.ts'

/** The W2 fixture server path (spawned with plain node, which strips types). */
export const ISOLATION_FIXTURE = fileURLToPath(new URL('./isolation-fixture-server.ts', import.meta.url))

/**
 * Mount the same tool composition the existing suites use. The service chain
 * pends silently when the session services are absent (ToolsService injects
 * systemPrompt; SystemPrompt injects sessionProjections), so the two session
 * services come first — mirroring apply.spec exactly.
 */
export async function mountRegistry(): Promise<Context> {
  const ctx = new Context()
  if (ctx.get('sessionData', false) === undefined) await ctx.plugin(PersistedSessionDataService)
  if (ctx.get('sessionProjections', false) === undefined) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  // Upstream split execution into pluggable executors: a composition that
  // assembles tools must select one (the fork executor's native mode).
  await ctx.plugin(CcToolExecutor)
  return ctx
}

/** A fresh real tmpdir (canonical spelling: realpath'd). */
export function tempDir(prefix = 'dsh-iso-test-'): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)))
}

/** A fresh mkdir inside root (no realpath — root is canonical already). */
export function subdir(root: string, name: string): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** A fixture `schema file` for the m/ft drift knob. */
export function schemaFile(dir: string, units: 'm' | 'ft'): string {
  const path = join(dir, 'schema.json')
  writeFileSync(path, JSON.stringify({ units }))
  return path
}

export function setSchemaUnits(path: string, units: 'm' | 'ft'): void {
  writeFileSync(path, JSON.stringify({ units }))
}

/** Deterministic small knobs; design defaults stay in production resolves. */
export function isoStanza(overrides: Partial<McpIsolationConfig> = {}): McpIsolationConfig {
  return {
    mode: 'workspace',
    homeEnv: 'FIXTURE_HOME',
    expectTools: ['find_symbol'],
    maxChildren: 4,
    idleTtlMs: 60_000,
    acquireTimeoutMs: 4_000,
    drainTimeoutMs: 600,
    pinArgs: ['--project', '${workspace}'],
    denyTools: ['query_project', 'list_queryable_projects', 'serena_repl'],
    homeLinks: {},
    ...overrides,
  }
}

/** The stdio config that spawns the isolation fixture (env extras merged; configOverrides.args APPEND after the fixture path). */
export function fixtureStdioConfig(env: Record<string, string>, isoOverrides: Partial<McpIsolationConfig> = {}, configOverrides: Partial<StdioConfig> = {}): StdioConfig {
  const { args: extraArgs, ...rest } = configOverrides
  return {
    transport: 'stdio',
    serverName: 'isosrv',
    command: process.execPath,
    args: [ISOLATION_FIXTURE, ...(extraArgs ?? [])],
    env,
    cwd: '',
    toolCallTimeoutMs: 2_000,
    failOnStartupError: false,
    isolation: isoStanza(isoOverrides),
    ...rest,
  }
}

/** An agent face over the given named services and committed header cwd (never reaches process.cwd()). */
export function makeAgent(services: Record<string, unknown>, headerCwd?: string): IsolationAgentLike {
  return {
    ctx: {
      get: (name: string): unknown => services[name],
    },
    session: { header: headerCwd === undefined ? {} : { cwd: headerCwd } },
  } as IsolationAgentLike
}

/** An agent face whose committed HEADER cwd is the workspace (service/key absent ⇒ header fallback, #504 Goal 0). */
export function agentAtHeader(headerCwd: string): IsolationAgentLike {
  return makeAgent({}, headerCwd)
}

/** A FIFO for the staged-build fence trace (Design §3a.8a): a read blocks until a writer opens. */
export function makeFifo(dir: string, name: string): string {
  const path = join(dir, name)
  execFileSync('mkfifo', [path])
  return path
}

/** Install a per-suite DSH_HOME and return the restore disposer. */
export function useDshHome(): { home: string; restore: () => void } {
  const home = tempDir('dsh-iso-home-')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  return {
    home,
    restore: () => {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      rmSync(home, { recursive: true, force: true })
    },
  }
}

/** Dispose a context's root fiber quietly (teardown warnings stay contained). */
export async function disposeQuiet(ctx: Context): Promise<void> {
  try {
    await ctx.fiber.dispose()
  } catch {
    // Disposal errors are surfaced by their own assertions when relevant.
  }
}

export { dirname, join }
