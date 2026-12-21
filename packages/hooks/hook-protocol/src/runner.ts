/**
 * Execute command hooks through `ctx.shell`, using its credential scrub,
 * process-group cancellation, and timeout machinery. The bridge supplies the
 * trusted stdin payload and dialect environment, then this module decodes the
 * captured outcome.
 * @module @dsh-cc/hook-protocol/runner
 */

import type { ShellExecutor } from '@deepseek-ai/dsh-shell'
import type { Session } from '@deepseek-ai/dsh-session'
import { parseHookOutput } from './codec.ts'
import type { CommandHook, HookOutput } from './types.ts'

/**
 * The constructed hook-child environment: provenance-filtered values plus
 * explicit `undefined` tombstones. The bridge constructs the record; this seam
 * carries it. See {@link shellRequestEnv} for how the tombstones cross the
 * pinned shell contract.
 */
export type HookChildEnv = Record<string, string | undefined>

/**
 * Structural face of the harness `ctx.sandboxPolicy` home
 * (`dsh-sandbox-policy` — a peer of this library's runtime hosts, not a
 * dependency): the bridge forwards the service handle, and the runner's
 * executor resolution calls {@link SandboxPolicyLike.resolve} per hook run so
 * a hook whose cwd is the session's workspace also receives a workspace-write
 * policy rooted there — never the deployment default rooted at the launch
 * directory (docs/plans/2026-12-20-web-cc-mode-preset.md §2 item 2).
 */
export interface SandboxPolicyLike {
  /**
   * Resolve the complete policy for one capability call.
   * @param request - optional calling session; its live workspace roots the workspace-write boundary.
   * @returns the fully resolved per-call mode and absolute workspace root.
   */
  resolve(request: { session?: Session }): {
    mode: 'read-only' | 'workspace-write' | 'danger-full-access'
    workspaceRoot: string
    additionalWritableRoots?: readonly string[]
  }
}

/**
 * The typed shell/subprocess-boundary adapter for tombstone env records (§2
 * item 8): the pinned shell contract spells `env` as `Record<string, string>`,
 * which cannot SPELL a tombstone — while the subprocess layer the spec feeds is
 * `NodeJS.ProcessEnv`-typed and drops explicit `undefined` entries at
 * materialization (`bash-local` spawnSpec merge → `childEnv()` →
 * `targetEnvironment`). This one locus holds the narrow so call sites stay
 * cast-free; at runtime the tombstones flow verbatim into the merged map.
 */
function shellRequestEnv(env: HookChildEnv): Record<string, string> {
  return env as Record<string, string>
}

/**
 * The reference default per-hook timeout, in ms (10 minutes) — the value both
 * Claude Code and Codex apply to a hook whose config sets no `timeout`. It
 * lives here, once, as the protocol's default; the bridges' `defaultTimeoutMs`
 * config defaults to it, and a per-hook {@link CommandHook.timeoutSec} is the
 * override API.
 */
export const DEFAULT_HOOK_TIMEOUT_MS = 600_000

/** Everything a single hook invocation needs beyond its command line. */
export interface RunHookOptions {
  /** The JSON payload object written to the hook's stdin (the bridge builds it). */
  payload: unknown
  /** Extra env vars for the hook process (`CLAUDE_PROJECT_DIR`, …); the bridge builds these. An explicit `undefined` entry is a tombstone REMOVING that ambient name from the spawned child (see {@link HookChildEnv}). */
  env?: HookChildEnv
  /** Working directory for the hook (defaults to the executor's own default when omitted). */
  cwd?: string
  /**
   * The firing session. Forwarded with {@link sandboxPolicy} so the run's
   * workspace-write policy roots at the session's live workspace, matching the
   * hook's cwd; absent on sessionless routes, which resolve the deployment
   * policy exactly as before.
   */
  session?: Session
  /**
   * The deployment sandbox-policy home (`ctx.sandboxPolicy`) when mounted.
   * Present ⇒ the request carries the policy resolved through it (with
   * {@link session} when held); absent ⇒ no policy is stamped and the executor
   * applies its own default, as before.
   */
  sandboxPolicy?: SandboxPolicyLike
  /** Explicit owning-operation signal; firing it cancels the hook run. */
  readonly signal: AbortSignal
  /** Whether to append a trailing newline to the stdin payload (CC yes, Codex no). */
  trailingNewline: boolean
  /**
   * Timeout applied when the hook's config sets no `timeout` of its own. The
   * bridge owns the default (its `defaultTimeoutMs` config, reference default
   * {@link DEFAULT_HOOK_TIMEOUT_MS}) and passes it in explicitly.
   */
  defaultTimeoutMs: number
  /**
   * The event this hook is firing for (e.g. `'PreToolUse'`). When set, a
   * structured `hookSpecificOutput` block whose `hookEventName` names a DIFFERENT
   * event is treated as malformed and its event-scoped fields are discarded (see
   * {@link parseHookOutput}). Omit it to apply any block as-is.
   */
  expectedEventName?: string
}

/** The {@link HookOutput} plus the wall-clock duration of the run (for `hook/result`). */
export interface RunHookResult {
  output: HookOutput
  /** Wall-clock duration of the run, from `now` — durable on the `hook/result` event. */
  durationMs: number
}

/**
 * Run `hook` with serialized stdin and decode its outcome. A hook-specific
 * timeout in seconds overrides the default; trusted environment entries merge
 * after the executor scrub. Infrastructure rejection becomes an outcome with
 * no exit code, so this function never throws or crashes the calling turn.
 * @param bash - The executor service the command runs through.
 * @param hook - the configured command; its `timeoutSec` (wire unit: seconds) overrides the default timeout.
 * @param options - the invocation's payload, env, cwd, signal, stdin framing, and default timeout.
 * @param now - millisecond clock used for the reported duration.
 * @returns the decoded output plus the run's wall-clock duration.
 */
export async function runHook(
  bash: ShellExecutor,
  hook: CommandHook,
  options: RunHookOptions,
  now: () => number,
): Promise<RunHookResult> {
  const started = now()
  const timeoutMs = hook.timeoutSec !== undefined ? hook.timeoutSec * 1000 : options.defaultTimeoutMs
  const stdin = JSON.stringify(options.payload) + (options.trailingNewline ? '\n' : '')

  const request = {
    command: hook.command,
    timeoutMs,
    stdin,
    signal: options.signal,
    ...options.cwd !== undefined ? { workdir: options.cwd } : {},
    ...options.env !== undefined ? { env: shellRequestEnv(options.env) } : {},
    // The per-call policy rides the request (tool-bash precedent): resolved
    // WITH the firing session when held, so the workspace-write boundary
    // follows the same live workspace as the hook's cwd.
    ...options.sandboxPolicy !== undefined
      ? { sandboxPolicy: options.sandboxPolicy.resolve(options.session !== undefined ? { session: options.session } : {}) }
      : {},
  }

  try {
    const execution = await bash.execute(bash.resolve(request))
    const result = await execution.result()
    // ShellRunResult.exitCode is `number | null` (null = died by signal); the
    // protocol's exit-code contract is numeric, so a signal death maps to
    // `undefined` (a non-blocking error — no clean exit code to act on).
    const exitCode = result.exitCode ?? undefined
    const output = parseHookOutput(exitCode, result.stdout.text, result.stderr.text, options.expectedEventName)
    // Thread the executor's timeout verdict onto the output so a bridge can
    // surface a hook that was killed by its budget (see the safety-loop plan
    // F5). Populated ONLY when true; the executor-fault path leaves it unset.
    if (result.timedOut) output.timedOut = true
    return { output, durationMs: now() - started }
  } catch (error: unknown) {
    // The executor rejects only on infrastructure faults (unusable workdir,
    // missing shell). A hook that cannot run is a non-blocking error: no exit
    // code, the failure on stderr for the record. The turn proceeds.
    const message = error instanceof Error ? error.message : String(error)
    return {
      output: parseHookOutput(undefined, '', message),
      durationMs: now() - started,
    }
  }
}
