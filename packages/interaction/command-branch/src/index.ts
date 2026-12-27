/**
 * Human-facing `/branch [note]` command: fork the current session into a new
 * child branch and report the child id. Session switching is host-owned, so
 * the command lists the resume entry point (`dsh --resume <childId>`) but does
 * not switch. Accepts an optional note rendered back to the user; the note is
 * not persisted by this command.
 * @module @dsh-cc/command-branch
 */

import { Context } from '@deepseek-ai/cordis'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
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

/** Execute `/branch [note]`: fork the current session. */
async function executeBranch(ctx: Context, invocation: CommandInvocation): Promise<CommandResult> {
  const sessions = store(ctx)
  if (sessions === undefined) {
    return { kind: 'success', text: 'No session store is mounted in this composition.' }
  }
  let childId: SessionId
  try {
    // Harness 0.4.0: fork rides the session-data view. The source must belong
    // to THIS store (the composition primitive, not a foreign session object),
    // and the cut is taken at a stored turn boundary so the child inherits a
    // durable prefix only.
    const source = invocation.agent.session
    if (sessions.get(source.id) !== source) {
      return { kind: 'success', text: formatBranchError('source session not found in this store') }
    }
    const view = source.readonlyView()
    // Persisted backends report the durable prefix; in-memory data (tests)
    // has no persisted cut and flush is a no-op — bound to the whole log.
    const bound = view.persistedEventCount ?? view.seq
    await sessions.flush(source)
    const events = await view.readEvents(SessionLogOffset(0), bound)
    let boundary: (typeof events)[number]['seq'] | undefined
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]!.type === 'turn/start') { boundary = events[i]!.seq; break }
    }
    if (boundary === undefined) {
      return { kind: 'success', text: formatBranchError('SESSION_EMPTY') }
    }
    childId = `branch-${crypto.randomUUID()}` as SessionId
    const data = await view.fork(childId, {
      at: boundary,
      meta: {
        ...(source.header.cwd === undefined ? {} : { cwd: source.header.cwd }),
        parentSession: source.id,
      },
      signal: invocation.signal,
    })
    const handle = await ctx.agents.createFromData(data, { signal: invocation.signal })
    handle.dispose().catch(() => {})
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
