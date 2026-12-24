/**
 * The bridge's hook runner: run every hook configured for a Claude Code point
 * whose matcher selects the event, fold the outputs, and persist the
 * `hook/invoked`/`hook/result` pair. Split from index.ts for the line budget;
 * apply() builds it once via {@link createRunPoint} with the resolved config
 * dependencies (the runner itself stays a pure function of those deps).
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { ccToolAliases } from '@dsh-cc/tools'
import {
  appendHookInvoked,
  appendHookResult,
  matchesMatcher,
  mergeHookOutputs,
  type HookChildEnv,
  type HookIssue,
  type HookOutput,
  type HookRunResult,
  type MatcherGroup,
} from '@dsh-cc/hook-protocol'
import type { ClaudeCodeHookConfig } from './config.ts'
import { dispatchHook } from './dispatch.ts'
import { buildHookChildEnv, type FilteredEnvLookup } from './hook-env.ts'
import { resolveHookWorkspace } from './session-workspace.ts'

/** A stable per-handler id so an invoked/result pair correlates in the log. */
let handlerCounter = 0
function nextHandlerId(point: string): string {
  return `claude-code:${point}:${++handlerCounter}`
}

/** Per-skip-reason warn dedup: a repeated skipped dispatch must not spam the log (the dispatch.ts precedent). */
const warnedSkips = new Set<string>()
function warnOnce(ctx: Context, message: string): void {
  if (warnedSkips.has(message)) return
  warnedSkips.add(message)
  ctx.logger.warn(message)
}

/** The bridge-config fields the runner reads (structural subset of `Config`). */
interface RunPointConfig {
  projectDir?: string
  allowedHttpHookUrls?: string[]
  httpAllowedEnvVars?: string[]
  enablePromptHooks?: boolean
  enableAgentHooks?: boolean
}

/** Everything the runner closes over, resolved once by apply(). */
export interface RunPointDeps {
  ctx: Context
  /** Parsed CC hook config: point → matcher groups. */
  parsed: ClaudeCodeHookConfig
  config: RunPointConfig
  defaultTimeoutMs: number
  stderrSummaryMaxChars: number
  /** The http-hook header interpolation policy (a deployment's fixed allowlist). */
  httpAllowedEnvVars: () => ReadonlySet<string>
  /** The bridge's provenance-filtered env lookup (§2 items 7+8), built once in apply(). */
  filteredEnv: FilteredEnvLookup
  /**
   * Best-effort sink for hook issues (safety-loop F5) — timeout, spawn failure,
   * non-0/2 exit, JSON parse failure. Optional (absent when no dsh-home path is
   * available); the appender itself never throws.
   */
  recordIssue?: (issue: HookIssue) => void
}

/**
 * The per-invocation facts a dispatch site passes. `agent` and `session` are
 * what the site HOLDS (§2 item 3): agent-carrying sites pass the agent (as
 * today); the session-carrying agentless sites (the firehose observer and
 * `session/disposed`) pass the session. An explicit `session: null` ATTESTS a
 * site that holds neither (tool interception without an agent, an unavailable
 * subagent, TaskCreated): configured hooks are then skipped with a warn
 * instead of running in the process launch dir. Omitting both fields is the
 * EXTERNAL WS-6 hookRun route (the worktree invocations), explicitly exempt —
 * it dispatches exactly as today.
 */
export interface RunPointInvocation {
  agent?: Agent
  session?: Session | null
  turn?: number
  readonly signal: AbortSignal
}

/**
 * Build the runner. See index.ts for the per-point call sites; the returned
 * function's contract is unchanged from the pre-split in-apply closure except
 * for the §2 session/workspace handling documented on {@link RunPointInvocation}.
 */
export function createRunPoint(deps: RunPointDeps): (point: string, matchQuery: string, payload: unknown, opts: RunPointInvocation) => Promise<HookRunResult> {
  const { ctx, parsed, config, defaultTimeoutMs, stderrSummaryMaxChars, httpAllowedEnvVars, filteredEnv, recordIssue } = deps
  /**
   * Run every hook configured for `point` whose matcher selects
   * `matchQuery`, with the per-event `payload` on stdin, and fold the results.
   * Writes a `hook/invoked`/`hook/result` pair per hook when `opts.turn` names
   * an open turn. Detached lifecycle points omit the pair. Returns the merged outcome (a neutral,
   * already-most-restrictive view) for the caller to map onto its extension point
   * decision. `matchQuery` is the event's matcher subject (tool name, session
   * source, …), tested against every CC alias of the subject; `''` for events
   * that ignore matchers.
   */
  return async function runPoint(
    point: string,
    matchQuery: string,
    payload: unknown,
    opts: RunPointInvocation,
  ): Promise<HookRunResult> {
    const groups: MatcherGroup[] = parsed[point] ?? []
    const outputs: HookOutput[] = []
    const neutral = (): HookRunResult => ({ ...mergeHookOutputs(outputs), outputs })
    // A string matcher subject (tool name, session source, …) may be a harness
    // tool name the CC config spells differently. Match against every CC alias
    // (e.g. harness `read` also answers to `Read`, `read_image` to `Read`) so a
    // CC-written matcher like `Read|Write` or `Bash` fires for the harness
    // execution. A non-tool subject (a source tag, '' for matcher-less events)
    // has no aliases and collapses to the input itself.
    const matchQueries = ccToolAliases(matchQuery)
    const selected = groups.filter(group => matchQueries.some(query => matchesMatcher(group.matcher, query, 'claude-code')))
    if (selected.length === 0) return neutral()
    // At least one configured hook would fire. The workspace contract (§2
    // items 1, 3, 4): session- and agent-carrying dispatches run in the
    // SESSION's committed workspace, resolved live-projection-first with no
    // process-level fallback; a site that attests no session (`session: null`)
    // skips its configured hooks with a warn rather than firing them in the
    // process launch dir; the external WS-6 hookRun route (neither field) is
    // explicitly exempt and dispatches exactly as today.
    const session = opts.session === null ? null : (opts.session ?? opts.agent?.session)
    let workdir: string | undefined
    let policySession: Session | undefined
    let hookEnv: HookChildEnv | undefined
    if (session === null) {
      warnOnce(ctx, `hooks-claude-code: ${point} hooks skipped: the dispatch holds no session for a workspace to resolve against`)
      return neutral()
    }
    if (session !== undefined) {
      const resolution = resolveHookWorkspace(ctx, session)
      // Genuinely-absent state (a null live projection with no committed
      // header value): skip with a warn. An unresolvable legacy path (bare
      // realm, unregistered key, uncommitted header) is NOT absent — it keeps
      // the established executor-default behavior. A session whose committed
      // workspace is the deployment default RESOLVES here and runs — absence
      // is not treated as "unassigned".
      if (resolution.absent) {
        warnOnce(ctx, `hooks-claude-code: ${point} hooks skipped: session ${session.header.id} has no committed workspace (null projection, no header cwd)`)
        return neutral()
      }
      workdir = resolution.workspace
      // CLAUDE_PROJECT_DIR: an explicit config value wins; otherwise default it to
      // the session workspace (the same dir the hook runs in). The child
      // environment is CONSTRUCTED on the provenance-filtered lookup (§2 item
      // 8) — never a raw ambient inheritance.
      const projectDir = config.projectDir ?? workdir
      hookEnv = buildHookChildEnv(filteredEnv, projectDir !== undefined ? { CLAUDE_PROJECT_DIR: projectDir } : {})
      policySession = session
    } else {
      // The sessionless external route: keep the pre-fix environment shape
      // byte-identically (the constructed filtered environment applies to
      // session-carrying dispatches only).
      if (config.projectDir !== undefined) hookEnv = { CLAUDE_PROJECT_DIR: config.projectDir }
    }
    for (const group of selected) {
      for (const hook of group.hooks) {
        const handlerId = nextHandlerId(point)
        const persistSession = opts.agent?.session
        if (persistSession && opts.turn !== undefined) {
          appendHookInvoked(persistSession, {
            turn: opts.turn, point, dialect: 'claude-code', handlerId,
            ...group.matcher !== undefined ? { matcher: group.matcher } : {},
          })
        }
        const { output, durationMs } = await dispatchHook(ctx, hook, {
          payload,
          defaultTimeoutMs,
          ...hookEnv !== undefined ? { env: hookEnv } : {},
          ...workdir !== undefined ? { cwd: workdir } : {},
          signal: opts.signal,
          ...policySession !== undefined ? { session: policySession } : {},
          ...opts.agent !== undefined ? { agent: opts.agent } : {},
          // Discard a `hookSpecificOutput` block whose `hookEventName` names a
          // different event than the one firing (the schemas key it by event).
          expectedEventName: point,
          ...config.allowedHttpHookUrls !== undefined ? { allowedHttpHookUrls: config.allowedHttpHookUrls } : {},
          httpAllowedEnvVars: httpAllowedEnvVars(),
          enablePromptHooks: config.enablePromptHooks ?? false,
          enableAgentHooks: config.enableAgentHooks ?? false,
        })
        outputs.push(output)
        if (output.updatedInput !== undefined) {
          ctx.logger.warn(`hooks-claude-code: ${point} hook requested updatedInput, which is not yet honored (ignored)`)
        }
        if (recordIssue !== undefined) recordHookIssues(recordIssue, point, handlerId, output, effectiveTimeoutMs(hook, defaultTimeoutMs))
        if (persistSession && opts.turn !== undefined) {
          appendHookResult(persistSession, { turn: opts.turn, point, handlerId, output, stderrSummaryMaxChars, durationMs })
        }
      }
    }
    // WS-6 invoke seam: the raw outputs ride along so event hooks (e.g.
    // WorktreeCreate) that communicate through plain stdout stay decodable.
    return { ...mergeHookOutputs(outputs), outputs }
  }
}

/** The effective timeout budget of one hook in ms (its per-hook value or the default). */
function effectiveTimeoutMs(hook: { timeoutSec?: number }, defaultTimeoutMs: number): number {
  return hook.timeoutSec !== undefined ? hook.timeoutSec * 1000 : defaultTimeoutMs
}

/**
 * Record the diagnostics-visible issues of one finished hook run (F5 detector
 * table): timeout, spawn failure (no exit code and not a timeout), a non-0/2
 * exit (2 is an intentional block, not an error), and a JSON parse failure.
 */
function recordHookIssues(record: (issue: HookIssue) => void, point: string, handlerId: string, output: HookOutput, timeoutMs: number): void {
  const base = { dialect: 'claude-code' as const, point, handlerId }
  if (output.timedOut) {
    record({ ...base, ts: new Date().toISOString(), kind: 'timeout', detail: `timed out after ${timeoutMs} ms` })
    return
  }
  if (output.exitCode === undefined) {
    record({ ...base, ts: new Date().toISOString(), kind: 'spawn-failure', detail: 'hook could not be spawned (no exit code)' })
    return
  }
  if (output.exitCode !== 0 && output.exitCode !== 2) {
    record({ ...base, ts: new Date().toISOString(), kind: 'exit-code', detail: `exit ${output.exitCode}: ${output.stderr}` })
  }
  if (output.parseFailure) {
    record({ ...base, ts: new Date().toISOString(), kind: 'parse-failure', detail: `exit 0 stdout looked like JSON but failed to decode: ${output.stdout}` })
  }
}
