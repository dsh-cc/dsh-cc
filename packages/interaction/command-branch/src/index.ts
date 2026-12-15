/**
 * Human-facing `/branch [note]` command: fork the current session into a new
 * child branch and report the child id. Session switching is host-owned, so
 * the command lists the resume entry point (`dsh --resume <childId>`) but does
 * not switch. Accepts an optional note rendered back to the user; the note is
 * not persisted by this command.
 * @module @dsh-cc/command-branch
 */

import { Context } from '@deepseek-ai/cordis'
import { buildForkSeed, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId, SessionSeq as SessionSeqType } from '@deepseek-ai/dsh-session'
import type { SessionStore } from '@deepseek-ai/dsh-session-store'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { helpable } from '@dsh-cc/command-usage'
import { formatBranchError, formatBranchSuccess } from './branch.ts'

export const name = 'command-branch'
export const inject = ['commands', 'agents']

/** Resolve the session store, or undefined when not composed. */
function store(ctx: Context): SessionStore | undefined {
  return ctx.get('sessions') as SessionStore | undefined
}

/**
 * The inclusive event seq of the last started turn boundary, matching the
 * harness fork cut: `buildForkSeed` closes whatever turn was in flight.
 */
function latestTurnBoundary(events: readonly SessionEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]!.type === 'turn/start') return i
  }
  return undefined
}

/** Execute `/branch [note]`: fork the current session. */
async function executeBranch(ctx: Context, invocation: CommandInvocation): Promise<CommandResult> {
  const sessions = store(ctx)
  if (sessions === undefined) {
    return { kind: 'success', text: 'No session store is mounted in this composition.' }
  }
  let childId: SessionId
  try {
    // Harness 0.3.0: the in-memory store no longer exposes fork. The in-process
    // composition is the same primitive the sidechat fork uses — seed events
    // cut at the latest turn boundary, published through the agent factory.
    const source = invocation.agent.session
    const events = source.snapshotEvents()
    const boundary = latestTurnBoundary(events)
    if (boundary === undefined) {
      return { kind: 'success', text: formatBranchError('SESSION_EMPTY') }
    }
    const seed = buildForkSeed(events, boundary as SessionSeqType)
    childId = `branch-${crypto.randomUUID()}` as SessionId
    await ctx.agents.create({
      sessionId: childId,
      seed,
      parentSource: { sessionId: source.id, endSeq: SessionLogOffset(boundary + 1) },
      inheritedEventCount: SessionLogOffset(boundary + 1),
      meta: {
        ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),
        isSeeded: true,
        parentSession: source.id,
      },
    })
  } catch (error) {
    return { kind: 'success', text: formatBranchError(String(error)) }
  }
  const note = invocation.rawInput.trim()
  return { kind: 'success', text: formatBranchSuccess(String(childId), note) }
}

/**
 * Register the `/branch` command for every composed command adapter.
 * @param ctx - context carrying the command registry.
 */
export function apply(ctx: Context): void {
  ctx.commands.register(helpable({
    name: 'branch',
    description: 'fork the current session into a new child branch',
    input: { hint: '[note]' },
    handler: (invocation: CommandInvocation) => executeBranch(ctx, invocation),
  }))
}
