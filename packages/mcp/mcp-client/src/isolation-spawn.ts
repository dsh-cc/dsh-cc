/**
 * Child spawn for workspace-isolated MCP servers (Design §3 Layer B/C):
 * build the per-child stdio config (pinArgs LAST with `${workspace}`
 * expanded, `homeEnv` from the home builder, `cwd = wsKey`), create the
 * transport/client with non-fiber exit observation, connect, list uncached,
 * and run the mandatory binding proof before `ready`. Small helpers shared
 * by the pool layers live here too.
 *
 * @module
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Context } from '@deepseek-ai/cordis'
import type { StdioConfig } from './index.ts'
import type { ResolvedIsolationConfig } from './isolation-config.ts'
import { PoolReplacedError } from './isolation-config.ts'
import type { IsolationAccountingRecord } from './isolation-accounting.ts'
import { verifyBindingProof } from './isolation-binding.ts'
import { expandSentinels, isolationChildHomeDir } from './isolation-home.ts'
import { createTransport } from './transport.ts'
import { callToolUncached, listToolsUncached } from './tools.ts'

/** The mutable half-built child a spawn attempt reports on (pid decides 9a vs 9b). */
export interface SpawnTrack {
  client: Client | undefined
  pid: number | null
}

/** Spawn wiring: non-fiber observation hooks owned by the caller (never the fiber). */
export interface SpawnWiring {
  onExit: () => void
  onListChanged?: () => void
}

/** The spawn context captured once per pool/bootstrap. */
export interface SpawnDeps {
  ctx: Context
  config: StdioConfig
  iso: ResolvedIsolationConfig
  /** Sanitized base args (already `--project-from-cwd`-stripped). */
  args: string[]
  /** Log label prefix (`mcp-client(<serverName>)`). */
  label: string
}

/**
 * Spawn + connect + list + prove one isolated child. The caller checked the
 * generation fence in the same synchronous step before invoking this (commit
 * initiation, §3a.8a). `track` receives the half-built client/pid exactly as
 * they progress (pid decides 9a vs 9b on failure); `homeKey` is the home to
 * inject (`wsKey` for workspace children, `_bootstrap` for the Layer A child).
 */
export async function spawnIsolatedChild(
  deps: SpawnDeps,
  wsKey: string,
  track: SpawnTrack,
  wiring: SpawnWiring,
  homeKey: string = wsKey,
): Promise<unknown[]> {
  const { config, iso } = deps
  const childConfig: StdioConfig = {
    ...config,
    args: [...deps.args, ...iso.pinArgs.map(arg => expandSentinels(arg, wsKey))],
    env: { ...config.env, [iso.homeEnv]: isolationChildHomeDir(config.serverName, homeKey) },
    cwd: wsKey,
  }
  const transport = createTransport(childConfig, { ctx: deps.ctx })
  const client = new Client({ name: 'dsh-mcp-client', version: '0.0.1' }, { capabilities: {} })
  track.client = client
  // Exit observation is non-fiber (§3a.3) and its accounting bookkeeping is
  // deliberately NOT generation-fenced (§3a.8 exemption).
  client.onclose = () => { wiring.onExit() }
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { wiring.onListChanged?.() })
  await client.connect(transport)
  // Structural pid read (never instanceof): the pnpm store can host dual SDK
  // copies, and the transport's own class identity must never gate lifecycle
  // accounting. Non-stdio transports have no pid (null).
  track.pid = (transport as { pid?: number | null }).pid ?? null
  const listed: unknown[] = []
  let cursor: string | undefined
  do {
    const response = await listToolsUncached(client, cursor)
    listed.push(...response.tools)
    cursor = response.nextCursor
  } while (cursor)
  // §3 Layer B: the mandatory affirmative binding proof before ready.
  await verifyBindingProof(
    async () => {
      const result = await callToolUncached(client, 'initial_instructions', {}, new AbortController().signal, iso.acquireTimeoutMs)
      if (result.isError === true) {
        throw new Error(resultText(result as Record<string, unknown>) || '"initial_instructions" returned an MCP error')
      }
      return resultText(result as Record<string, unknown>)
    },
    rawToolNames(listed),
    `${deps.label} ws=${wsKey}`,
    wsKey,
  )
  return listed
}

/** Raw tool names from one tools/list payload. */
export function rawToolNames(listed: readonly unknown[]): Set<string> {
  return new Set(
    listed
      .map(tool => (tool as { name?: unknown } | null)?.name)
      .filter((name): name is string => typeof name === 'string'),
  )
}

/** The fence: compares a captured generation to the record's current one (§3a.8). */
export function assertGeneration(record: IsolationAccountingRecord, generation: number, label: string): void {
  if (record.generation !== generation) {
    throw new PoolReplacedError(`${label}: pool replaced while work was in flight — retry after the new generation opens (generation fence, §3a.8)`)
  }
}

/** Extract the text blocks of one MCP result record (trust boundary, same idiom as connection.ts). */
export function resultText(result: Record<string, unknown>): string {
  const content = Array.isArray(result.content) ? result.content : []
  return content
    .map(block => (typeof block === 'object' && block !== null && (block as { type?: string }).type === 'text' ? String((block as { text?: unknown }).text ?? '') : ''))
    .filter(text => text.length > 0)
    .join('\n')
}

/** Whether a settled error came from a local timeout/abort (§6 indeterminate wording applies). */
export function isAbortOrTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || /timed?\s*out/i.test(error.message))
}

/** Await a promise under a caller signal, rejecting promptly when the signal fires. */
export function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal, makeAbort: () => Error): Promise<T> {
  if (signal.aborted) return Promise.reject(makeAbort())
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => {
      signal.removeEventListener('abort', onAbort)
      rejectPromise(makeAbort())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolvePromise(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        rejectPromise(error)
      },
    )
  })
}

/** Expand homeLinks sentinels (`${USER_HOME}`/`${DSH_HOME}` only — `${workspace}` was rejected at resolve). */
export function expandHomeLinks(homeLinks: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(homeLinks)) out[key] = expandSentinels(value)
  return out
}
