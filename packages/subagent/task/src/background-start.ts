/**
 * The Task tool's background/collect start mechanics: env kill-switch parsing,
 * the §3.6 capacity guard, capability probes, request preparation (pin
 * preallocation), and the two dispatch paths — `startBackground` (durable
 * continuable child, returns immediately) and `collectForeground` (inline
 * first-epoch collection through the epoch collector, promotable via Ctrl+B).
 *
 * Pure mechanics shared by the tool definition in `./tool.ts`; no behavior
 * here beyond what `tool.ts` already performed — this module is a structural
 * split of that file.
 *
 * @module @dsh-cc/subagent-task/background-start
 */

import { acquireLiveCapacity, LIVE_CAPACITY_REFUSAL, MAX_LIVE_CONTINUABLE_CHILDREN, capacityErrorRefusal } from './live-capacity.ts'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { outcomeToResult, promotedResult } from './collect-copy.ts'
import type { AgentDefinition, ToolRestriction } from '@dsh-cc/claude-code-agents'
import { cwdOf } from '@dsh-cc/memory'
import type { DetailedRoute, ModelRoutes } from '@dsh-cc/model-aliases'
import { collectFirstEpoch, type EpochEventBus } from './epoch-collector.ts'
import { planComposition, type ChildComposition } from './composition-plan.ts'
import { promoteGraceTier, recordGraceEntry } from './grace-window.ts'
import { SpawnPinCapture } from './resume-capture.ts'
import type { CcContinuableDisposalsLike } from './continuable-disposals.ts'

/** Fresh-child provider: no parent conversation (CC Task default). */
export const PROVIDER_SPAWN = 'spawn'

// The capacity cap, its refusal literal, and the admission lease live in live-capacity.ts.
export { acquireLiveCapacity, LIVE_CAPACITY_REFUSAL, MAX_LIVE_CONTINUABLE_CHILDREN, capacityErrorRefusal }

/**
 * The env kill switch (UX plan §3.4): a non-empty value other than
 * case-insensitive `0`/`false` disables backgrounding-by-default.
 */
export const CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS'

/** A structural subset of the subagents seam the tool dispatches through. */
export interface ActivationLike {
  /** Durable id of the accepted child (its session id for local children). */
  childId: string
  /** Accepted inbox message id (local children). */
  messageId?: string
  /** Terminal outcome after teardown settles; rejects on infrastructure faults. */
  result: Promise<{ stopReason: string; output?: readonly { type: string; text?: string }[] }>
  /** Stop and release this exact activation; idempotent. */
  dispose(): Promise<void>
}

export interface SubagentsLike {
  /**
   * Duck-typed activation entry (harness `ctx.subagents.startActivation`):
   * establishes a child under a registered provider and returns its
   * identities, result, and disposal. `delivery: 'parent'` wakes the parent at
   * settlement (the continuable/background lanes); `'caller'` only resolves
   * the returned result (the one-shot lanes). The spec `signal` covers
   * cancellation before publication only; later abort goes through
   * `dispose()`.
   */
  startActivation(spec: {
    provider: string
    label: string
    /** Caller-reserved durable id (becomes the child's session id; local backends only). */
    childId?: string
    prompt: readonly { type: 'text'; text: string }[]
    parent: Agent
    agentOptions?: Record<string, string>
    maxDepth?: number
    /** Child working directory; the harness manager resolves and applies it. */
    cwd?: string
    signal: AbortSignal
    delivery: 'parent' | 'caller'
  }): Promise<ActivationLike>
  getProvider(name: string): unknown
  /**
   * Duck-typed interrupt (harness `ctx.subagents.interrupt`): cancels a live
   * child's current turn; admission is synchronous and an absent/settled
   * target is an accepted no-op. Used by the epoch collector's abort path.
   * Absent → abort degrades to a prompt resolve without interrupting.
   */
  interrupt?(childId: string, authority: { kind: 'ancestor'; agent: Agent }): void
}

/**
 * The background request shape: everything `startActivation` forwards except
 * the provider/label envelope and the signal, which live at the spec level.
 * Persona and tool restriction no longer travel on the start request — the
 * composition slice applies them to the child (plan C5).
 */
export type BackgroundRequest = {
  label: string
  prompt: readonly { type: 'text'; text: string }[]
  parent: Agent
  signal: AbortSignal
  maxDepth?: number
  agentOptions?: Record<string, string>
  /**
   * Caller-reserved durable child id — preallocated by the capture flow so
   * the pin can be written before the child exists (plan §4.5 step 1).
   */
  childId?: string
  /**
   * Child working directory (absolute or parent-relative): forwarded to the
   * seam, whose manager canonicalizes and commits it before the child's first
   * step. A writer here would be too early — the child does not exist yet.
   */
  cwd?: string
  /** Capture-only metadata (never forwarded to the seam): definition. */
  captureDefinition?: AgentDefinition
  /** Capture-only metadata: the atomic model-selector resolution. */
  captureSelector?: DetailedRoute
  /**
   * R9: the definition's `autoReleaseMs` override ONLY (resolved at the
   * tool.ts dispatch site, independent of pin capture) — never a resolved
   * default. `0` disables arming; identity-checked, never truthy-tested.
   */
  autoReleaseMs?: number
  /**
   * rc.5 composition bridge: persona + sanitized filter applied at
   * `agent/created` (never forwarded to the seam).
   */
  composition?: ChildComposition
  /**
   * Capture-only metadata (never forwarded to the seam): the live
   * discovery-workspace the dispatch resolved (`discoveryWorkspace: live`,
   * design 2026-12-20-web-cc-mode-preset §5) so the recorded pin agrees with
   * the spawn workspace. `null` is the genuinely-absent marker: no committed
   * workspace exists, so pin capture is SKIPPED with an explicit warning (a
   * pin must never record the launch directory). Field ABSENT = today's
   * `cwdOf(parent)` fallback.
   */
  captureWorkspace?: string | null
  /**
   * The definition's RAW tool filter for pin capture. The pin records what the
   * definition asked for (not the sanitized live set), so the resume gate can
   * still detect a pinned tool that disappeared from the composition.
   */
  captureToolFilter?: ToolRestriction
}

/**
 * Parse `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` (UX plan §3.4): a non-empty
 * value other than a case-insensitive `0`/`false` disables the kill switch's
 * targets (backgrounding-by-default pins and, from Slice 3, promotion).
 * Explicit `run_in_background` arguments stay honored both ways — declared
 * as a partial-parity deviation because upstream's exact precedence is
 * unverified.
 * @param env - the environment to read; defaults to `process.env`.
 */
export function backgroundTasksDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[CLAUDE_CODE_DISABLE_BACKGROUND_TASKS]
  if (raw === undefined || raw === '') return false
  const lower = raw.toLowerCase()
  return lower !== '0' && lower !== 'false'
}

/**
 * Precedence for the background decision: explicit `run_in_background` always wins
 * (true and false alike), otherwise the definition's `background: true` pin applies,
 * otherwise foreground. A `true`-string pin cannot reach this check — the agents
 * parser rejects a non-boolean `background` at load time. With the
 * `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` kill switch armed, the pin path is
 * disabled (omissions collect in foreground); explicit arguments still win.
 */
export function wantsBackground(
  args: { run_in_background?: boolean },
  definition: { background?: boolean } | undefined,
  disabled: boolean,
): boolean {
  if (args.run_in_background === true) return true
  if (args.run_in_background === false) return false
  if (disabled) return false
  return definition?.background === true
}

/**
 * Thread the preallocated childId and the capture metadata into a background
 * request. Without capture (no `resumePins` config) the request is returned
 * unchanged — zero behavior difference.
 */
export function preparedBackground(
  request: BackgroundRequest,
  capture: SpawnPinCapture | undefined,
  definition?: AgentDefinition,
  routes?: ModelRoutes,
): BackgroundRequest {
  if (capture === undefined) return request
  return {
    ...request,
    childId: capture.preallocateChildId(),
    ...(definition !== undefined ? { captureDefinition: definition } : {}),
    captureSelector: routes !== undefined
      ? routes.resolveDetailed(definition?.model)
      : SpawnPinCapture.inheritSelector(definition?.model),
  }
}

/** Capability checks shared by `startBackground` and the collect path. */
export function assertContinuableCapable(seam: SubagentsLike): void {
  if (typeof seam.startActivation !== 'function') {
    throw new Error(
      'background subagents are unavailable: the subagents seam does not expose '
      + 'startActivation. Background subagents require a subagent service with the '
      + 'continuable-creation capability (continuable on the provider) and a '
      + 'session-persistence backend.',
    )
  }
  // 0.3.0 declares continuable children as a literal `true`; the 0.2.x `prepareContinuable` factory is gone.
  const provider = seam.getProvider(PROVIDER_SPAWN) as { continuable?: unknown } | undefined
  if (provider !== undefined && provider !== null && provider.continuable !== true) {
    throw new Error(
      `background subagents are unavailable: provider "${PROVIDER_SPAWN}" does not support `
      + 'continuable children (UNSUPPORTED_CAPABILITY: continuable is not declared). Background '
      + 'subagents require a provider that implements the continuable-creation capability '
      + 'and a session-persistence backend.',
    )
  }
}

/** The capability-gap throw shapes the dispatch lanes remap to actionable copy (harness `SubagentError` carries the code off-message; legacy seams inline it). */
function isContinuableCapabilityError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if ((error as { code?: unknown }).code === 'UNSUPPORTED_CAPABILITY') return true
  const message = String((error as { message?: unknown }).message ?? error)
  return message.includes('UNSUPPORTED_CAPABILITY') || message.includes('does not support continuable')
    || message.includes('reserved child ids require a local backend')
}

/**
 * Route a continuable start through the `ccContinuableDisposals` receipt
 * registry when published (§3.4.4: the release valve releases by retained
 * receipt, so every tracked lane must register one). An absent service (a
 * hermetic composition without the task plugin's publication) falls back to
 * the plain seam — such a child is then honestly `no-receipt` at release.
 */
function startTrackedOrPlain(
  disposals: CcContinuableDisposalsLike | undefined,
  seam: SubagentsLike,
  spec: Parameters<SubagentsLike['startActivation']>[0],
): Promise<ActivationLike> {
  if (disposals !== undefined && typeof disposals.startTracked === 'function') {
    return disposals.startTracked(seam, spec)
  }
  return seam.startActivation(spec)
}

/** Resolve the published receipt registry (undefined when unpublished). */
export function continuableDisposalsOf(ctx: Context): CcContinuableDisposalsLike | undefined {
  // Hermetic callers hand partial ctx ducks (the epoch-collector tests pass a
  // bare event bus) — resolve defensively like every other service read here.
  const getService = (ctx as { get?: unknown }).get
  if (typeof getService !== 'function') return undefined
  const service = (getService as (key: string) => unknown).call(ctx, 'ccContinuableDisposals') as CcContinuableDisposalsLike | undefined
  return service !== undefined && typeof service.startTracked === 'function' ? service : undefined
}


/**
 * The pin's workspace for one spawn (design §5 resume-pin fold): the explicit
 * request cwd (an isolated worktree), else the live-resolution field the
 * dispatcher threaded (`captureWorkspace`), else today's `cwdOf(parent)`
 * fallback — field ABSENT = legacy behavior byte-for-byte. Returns
 * `undefined` ONLY for the genuinely-absent live workspace (`null` marker):
 * capture must then be SKIPPED with an explicit warning rather than record
 * the launch directory.
 */
function pinWorkspaceOf(request: BackgroundRequest, parent: Agent): string | undefined {
  if (request.cwd !== undefined) return request.cwd
  const live = request.captureWorkspace
  if (live === null) return undefined
  return live ?? cwdOf(parent)
}

/** The explicit capture-warning when a genuinely-absent workspace skips the pin (never a silent legacy-semantics launch). */
const PIN_NO_WORKSPACE_SKIP =
  'skipped: no committed session workspace (the pin must not record the launch directory)'

/**
 * Dispatch a FOREGROUND non-fork call by collecting the child's first epoch
 * inline through the epoch collector (`docs/plans/2026-09-05-epoch-collector-dsh-cc.md`).
 * Performs the same pin preallocation, pre-start pin write, and
 * tombstone-on-throw as `startBackground` — a foreground-launched child is
 * pinnable/resumable exactly like a background one. The child's settlement
 * notice is suppressed (pop-once) because the epoch is consumed here.
 */
export async function collectForeground(
  ctx: Context,
  seam: SubagentsLike,
  request: BackgroundRequest,
  capture: SpawnPinCapture | undefined,
  exec: { agent?: Agent; signal: AbortSignal; token?: unknown },
): Promise<{ text: string; status: 'completed' } | { text: string; status: 'async_launched'; agentId: string; backgroundedByUser: true }> {
  const agent = exec.agent
  if (agent === undefined) {
    throw new Error('subagent_fork requires a calling agent (exec.agent was undefined)')
  }
  // §3.4.4: the foreground collect starts a continuable (releasable) child —
  // route its start through the receipt registry when published.
  const disposals = continuableDisposalsOf(ctx)
  const lease = await acquireLiveCapacity(agent, exec.signal)
  // F-1: held until the creation call settles (the `start` callback below), or
  // until any earlier failure unwinds; idempotent.
  try {
    assertContinuableCapable(seam)
  } catch (error) {
    lease()
    throw error
  }
  try {
    const { label, prompt, parent, signal, childId, captureDefinition, captureSelector, ...rest } = request
    // The watch map keys on the durable child id, so the collect path ALWAYS
    // preallocates one — via the capture flow when pins are armed, otherwise a
    // fresh id (the child's session id, exactly as the harness would mint it).
    const durableChildId = childId ?? randomUUID()
    if (request.composition !== undefined) planComposition(durableChildId, request.composition)
    // §4.5 step 2 (parity with startBackground): the pin is written BEFORE the
    // creation call; capture trouble becomes an explicit captureWarning line.
    let captureWarning: string | undefined
    if (capture !== undefined && childId !== undefined && captureSelector !== undefined) {
      // The legacy `cwdOf(parent)` fallback evaluates ONLY here (capture
      // armed): hermetic dispatches without capture never touch it.
      const pinCwd = pinWorkspaceOf(request, parent)
      captureWarning = pinCwd === undefined
        ? PIN_NO_WORKSPACE_SKIP
        : await capture.write({
          parentSessionId: parent.id,
          label,
          childId,
          definition: captureDefinition,
          selector: captureSelector,
          parentRoute: { ...parent.options, ...(parent.model?.current?.() ?? {}) },
          ...(rest.captureToolFilter !== undefined ? { toolFilter: rest.captureToolFilter } : {}),
          ...(rest.composition?.persona !== undefined ? { persona: rest.composition.persona } : {}),
          cwd: pinCwd,
          dispatchTier: 'foreground',
          ...(request.autoReleaseMs !== undefined ? { autoReleaseMs: request.autoReleaseMs } : {}),
        })
    }
    // R9 grace-window membership: recorded BEFORE the collect await — the
    // foreground collect's first `subagent/end` fires during that await. Tier
    // stamped INSIDE this entry point; kill-switched `background: true` pins run
    // here and stamp foreground for free. `overrideMs` carries the definition
    // override ONLY (identity check — 0 survives as the disable value).
    recordGraceEntry({
      childId: durableChildId,
      parentId: agent.id,
      tier: 'foreground',
      ...(request.autoReleaseMs !== undefined ? { overrideMs: request.autoReleaseMs } : {}),
    })
    let startFailed = false
    try {
      const outcome = await collectFirstEpoch({
        bus: ctx as unknown as EpochEventBus,
        childId: durableChildId,
        agent,
        signal,
        subagents: seam,
        // The promotion-registry key (§6): parent session + this call's
        // registry token, so the TUI busy-branch Ctrl+B can find (and promote
        // or abort) every armed foreground collect of this session.
        parentSessionId: agent.id,
        toolCallToken: exec.token !== undefined ? String(exec.token) : randomUUID(),
        // R9 promotion re-tier: invoked synchronously inside promote() —
        // cancel-and-replace the pending foreground timer with the background
        // window, and persist `dispatchTier: 'background'` on the pin (a failed
        // or skipped update is retention-safe in-process only and logged).
        onPromoted: () => {
          promoteGraceTier(durableChildId)
          if (capture !== undefined && childId !== undefined) {
            void capture.updateDispatchTier(childId, 'background')
          }
        },
        start: async () => {
          try {
            // Continuable child: stays resident after settle for send_message
            // — never disposed here (dispose policy: one-shot lanes only).
            await startTrackedOrPlain(disposals, seam, {
              provider: PROVIDER_SPAWN,
              label,
              childId: durableChildId,
              prompt,
              parent,
              ...('agentOptions' in rest ? { agentOptions: rest.agentOptions } : {}),
              ...('maxDepth' in rest ? { maxDepth: rest.maxDepth } : {}),
              ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
              signal,
              delivery: 'parent',
            })
          } catch (error) {
            startFailed = true
            throw error
          } finally {
            // F-1: creation settled (child registered, or failed) — the next
            // admission may now observe it. NOT held for the epoch.
            lease()
          }
        },
      })
      if (outcome.kind === 'promoted') return promotedResult(durableChildId, captureWarning)
      return outcomeToResult(durableChildId, outcome, captureWarning)
    } catch (error) {
      // §4.5 step 4 (parity with startBackground): a start that rolled back the
      // creation must not leave the pin behind — tombstone, then rethrow. A
      // non-`completed` epoch terminal or an abort keeps the child (it is
      // resumable), so no tombstone on those.
      if (startFailed && capture !== undefined && childId !== undefined) await capture.tombstone(childId)
      if (startFailed) {
        const capacity = capacityErrorRefusal(error)
        if (capacity !== undefined) throw capacity
      }
      const message = (error as Error).message ?? String(error)
      if (startFailed && isContinuableCapabilityError(error)) {
        throw new Error(
          `background subagents are unavailable: ${message}. Background subagents require a `
          + 'provider that implements the continuable-creation capability (continuable) '
          + 'and a session-persistence backend.',
        )
      }
      throw error
    }
  } finally {
    // Every pre-start failure path (capture write, watcher setup) unwinds here; idempotent.
    lease()
  }
}

/**
 * Dispatch a background call as a durable continuable child on the `spawn`
 * provider. The definition fold (alias-resolved agentOptions, maxDepth — the
 * composition slice owns persona/toolFilter) happened before this call — cold
 * resume never re-captures the parent's policy, so the creation input must
 * already be final. Resolves once the child accepted its initial prompt.
 * Capability gaps (seam without `startActivation`, provider without
 * `continuable`) and a full harness residency pool
 * (ACTIVATION_LIMIT_REACHED) surface as actionable tool errors naming the cause.
 */
export async function startBackground(
  seam: SubagentsLike,
  request: BackgroundRequest,
  capture?: SpawnPinCapture,
  /**
   * The published `ccContinuableDisposals` receipt registry, threaded from
   * the caller's ctx (`startBackground` has no ctx of its own, §3.4.4).
   * Absent → the plain seam (the child is then honestly `no-receipt` at
   * release, e.g. in a hermetic composition).
   */
  disposals?: CcContinuableDisposalsLike | undefined,
): Promise<{ text: string; status: 'async_launched'; agentId: string }> {
  assertContinuableCapable(seam)
  const { label, prompt, parent, signal, childId, captureDefinition, captureSelector, ...rest } = request
  // F-1: admission + creation are ONE critical section per parent; the lease
  // is released as soon as the creation call settled (not at child end). The
  // capacity refusal itself comes from the harness pool throwing
  // ACTIVATION_LIMIT_REACHED inside startActivation (mapped below).
  const lease = await acquireLiveCapacity(parent, signal)
  // Reserve an id even without pin capture: the composition plan must be keyed
  // before the agent is announced (and the resumed descriptor carries no
  // composition of its own).
  const durableChildId = childId ?? randomUUID()
  let started: ActivationLike
  let captureWarning: string | undefined
  // R9 grace-window membership, tier stamped INSIDE this entry point. With a
  // preallocated id this lands BEFORE the creation await; without one the id
  // only exists once `startActivation` resolves (and no `subagent/end` can
  // fire before that — startBackground has no collect race).
  const recordTier = (childId: string): void => {
    recordGraceEntry({
      childId,
      parentId: parent.id,
      tier: 'background',
      ...(request.autoReleaseMs !== undefined ? { overrideMs: request.autoReleaseMs } : {}),
    })
  }
  try {
    // §4.5 step 2: the pin is written BEFORE the creation call (crash
    // consistency). A failed capture keeps the spawn alive but must never be
    // silent: the returned reason becomes an explicit captureWarning line in
    // the tool result ("this child will resume with legacy semantics").
    if (capture !== undefined && childId !== undefined && captureSelector !== undefined) {
      // The legacy `cwdOf(parent)` fallback evaluates ONLY here (capture
      // armed): hermetic dispatches without capture never touch it.
      const pinCwd = pinWorkspaceOf(request, parent)
      captureWarning = pinCwd === undefined
        ? PIN_NO_WORKSPACE_SKIP
        : await capture.write({
          parentSessionId: parent.id,
          label,
          childId,
          definition: captureDefinition,
          selector: captureSelector,
          parentRoute: { ...parent.options, ...(parent.model?.current?.() ?? {}) },
          ...(rest.captureToolFilter !== undefined ? { toolFilter: rest.captureToolFilter } : {}),
          ...(rest.composition?.persona !== undefined ? { persona: rest.composition.persona } : {}),
          cwd: pinCwd,
          dispatchTier: 'background',
          ...(request.autoReleaseMs !== undefined ? { autoReleaseMs: request.autoReleaseMs } : {}),
        })
    }
    if (rest.composition !== undefined) planComposition(durableChildId, rest.composition)
    recordTier(durableChildId)
    try {
      // Continuable child: stays resident after settle for send_message —
      // never disposed here (dispose policy: one-shot lanes only). §3.4.4:
      // retain its dispose receipt for the release valve when the registry
      // is published.
      started = await startTrackedOrPlain(disposals, seam, {
        provider: PROVIDER_SPAWN,
        label,
        childId: durableChildId,
        prompt,
        parent,
        ...('agentOptions' in rest ? { agentOptions: rest.agentOptions } : {}),
        ...('maxDepth' in rest ? { maxDepth: rest.maxDepth } : {}),
        ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
        signal,
        delivery: 'parent',
      })
    } catch (error) {
      // §4.5 step 4: the creation rolled back fully (no child id), so the pin
      // must not survive it — tombstone, then rethrow the error unchanged.
      if (capture !== undefined && childId !== undefined) await capture.tombstone(childId)
      const capacity = capacityErrorRefusal(error)
      if (capacity !== undefined) throw capacity
      const message = (error as Error).message ?? String(error)
      if (isContinuableCapabilityError(error)) {
        throw new Error(
          `background subagents are unavailable: ${message}. Background subagents require a `
          + 'provider that implements the continuable-creation capability (continuable) '
          + 'and a session-persistence backend.',
        )
      }
      throw error
    }
  } finally {
    lease()
  }
  return {
    text:
      `Background subagent started (agentId: ${started.childId}). It is running in the `
      + 'background; its report or finish notice will arrive as a waking message. Control it '
      + 'by that id: `list_agents` for status, `send_message` to continue that same '
      + 'assignment (a new task needs a fresh `subagent_fork`), `interrupt_agent` to stop its '
      + 'current turn.'
      + (captureWarning !== undefined
        ? `\nresume pin capture failed: ${captureWarning}; this child will resume with legacy semantics`
        : ''),
    status: 'async_launched',
    agentId: started.childId,
  }
}
